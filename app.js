// ==============================
// SAPIX理科 v2
// ==============================

// --- 状態管理 ---
let currentUser = null;
let categoriesList = [];
let currentCategory = null;
let unitsList = [];
let currentUnit = null;
let quizData = null;
let activePages = [];
let currentPageIndex = 0;
let currentRegionIndex = 0;
let sessionResults = {};
let answerRevealed = false;
let imageCache = {};
let currentMode = "all";
let pendingAnswers = {};
let idleTimer = null;
const IDLE_TIMEOUT = 10000;

// 閲覧モード
let readingPages = [];
let readingIndex = 0;
let currentReadingSection = null;

// セクション
let currentSection = null;

// クイズ対象セクション（kakunin/hatten はPhase 2で小問セル単位のクイズ化）
const QUIZ_TYPES = new Set(["pointcheck", "dailystep", "kakunin", "hatten", "weekly", "coreplus"]);
// セクション表示順
const SECTION_ORDER = ["description", "kakunin", "hatten", "pointcheck", "dailystep", "weekly", "coreplus"];

const SECTION_META = {
  description: { label: "説明文", icon: "📝" },
  kakunin: { label: "確認問題", icon: "✏️" },
  hatten: { label: "発展問題", icon: "🚀" },
  pointcheck: { label: "ポイントチェック", icon: "✨" },
  dailystep: { label: "デイリーステップ", icon: "📋" },
  weekly: { label: "知識の総完成", icon: "📘" },
  coreplus: { label: "コアプラス", icon: "📗" },
  reading: { label: "説明文＆ポイントチェック", icon: "📝" },  // ★2026-08-24 DS単元の閲覧ブロック（quiz-data.reading・見開き）
};
// 旧コードとの互換性
const SECTION_LABELS = Object.fromEntries(
  Object.entries(SECTION_META).map(([k, v]) => [k, v.label])
);

// weekly(知識の総完成)はユニットごとに1ページ目タイトル(「知識の総完成 第N回 …」)が異なる。
// units.json の title は「(テーマ) / 知識の総完成 第N回 …」形式なので "/" 以降を採用する。
function weeklyKnowledgeLabel() {
  const t = (currentUnit && currentUnit.title) || "";
  const i = t.indexOf("/");
  if (i >= 0) return t.slice(i + 1).trim();
  return SECTION_META.weekly.label;
}
// セクションの表示名（weekly は単元固有の知識タイトルを使う）
function sectionDisplayLabel(sec) {
  if (sec === "weekly") return weeklyKnowledgeLabel();
  return (SECTION_META[sec] && SECTION_META[sec].label) || sec;
}

// Google Sheets バックアップ用（v2は別キーで管理）
let SHEETS_API_URL = localStorage.getItem("science-v2-sheets-api-url") || "https://script.google.com/macros/s/AKfycbyRkTnCNsqMFnmjgbql4WCaFmb5Kr6YC2NCAgou9cmMEofZOp5GyBm8Cun6Cc0AgvLo/exec";

// --- トラッキングデータ ---
function getTracking() {
  const key = `tracking-v2-${currentUser}`;
  try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; }
}

function setTracking(data) {
  localStorage.setItem(`tracking-v2-${currentUser}`, JSON.stringify(data));
}

function getRegionTracking(unitId, pageId, regionIdx) {
  const tracking = getTracking();
  const unitData = tracking[unitId] || {};
  return unitData[`${pageId}-${regionIdx}`] || { attempts: 0, correct: 0 };
}

function recordAnswer(unitId, pageId, regionIdx, isCorrect) {
  const tracking = getTracking();
  if (!tracking[unitId]) tracking[unitId] = {};
  const key = `${pageId}-${regionIdx}`;
  if (!tracking[unitId][key]) tracking[unitId][key] = { attempts: 0, correct: 0 };
  tracking[unitId][key].attempts++;
  if (isCorrect) tracking[unitId][key].correct++;
  setTracking(tracking);
  appendEvent({ unitId, key, date: new Date().toISOString(), correct: isCorrect ? 1 : 0 });
  flushSyncQueue();
}

function getAccuracy(unitId, pageId, regionIdx) {
  const t = getRegionTracking(unitId, pageId, regionIdx);
  if (t.attempts === 0) return null;
  return t.correct / t.attempts;
}

function getUnitStats(unitId) {
  const tracking = getTracking();
  const unitData = tracking[unitId] || {};
  let totalAttempts = 0, totalCorrect = 0, totalQuestions = 0;
  for (const key in unitData) {
    if (key.startsWith("xyz-")) continue; // X/Y/Z問題は知識の集計に含めない
    totalQuestions++;
    totalAttempts += unitData[key].attempts;
    totalCorrect += unitData[key].correct;
  }
  return { totalQuestions, totalAttempts, totalCorrect };
}

// 単元カード用: 「解いた問数 / 対象問数」の達成率。
// デイリーチェックは 確認問題＋発展＋デイリーステップ のみを分母にし、ポイントチェックは外す。
// 対象セクションが無いカテゴリ（Weekly・コアプラス等）は従来通り全問数（totalRegions）。
// 「解いた」= 正誤表に1度でもチェックが入っている（attempts > 0）。
// セクション情報は units.json の sectionRegions / sectionPages（無い単元は自動で全問数へフォールバック）
const UNIT_CARD_SECTIONS = ["kakunin", "hatten", "dailystep"];
const GOOD_RATE = 0.5;   // ★単元カードの緑=小問の正答率50%以上（2026-10-05 ユーザー確定 50%に変更（旧0.6=2026-08-23）・全アプリ共通）

// 記録キーが現行の問題に実在するか。過去の region 再検出や同期キーの日付化け復元で
// localStorage に残った「孤児キー」を集計から外す（孤児を数えると attempted/good が
// 分母超過 → クランプで「解けば全緑」になり単元詳細と緑/黄がずれる。社会v2と同修正）。
// pageRegionCounts が無い単元（未移行・新規追加直後）は従来通り全キー集計にフォールバック。
function makeLiveKeyCheck(unit) {
  const prc = unit.pageRegionCounts || null;
  const furi = unit.furiganaKeys && unit.furiganaKeys.length ? new Set(unit.furiganaKeys) : null;
  return (key) => {
    if (furi && furi.has(key)) return false;
    if (!prc) return true;
    const i = key.lastIndexOf("-");
    if (i < 0) return false;
    const idx = Number(key.slice(i + 1));
    return Number.isInteger(idx) && idx >= 0 && idx < prc[key.slice(0, i)];
  };
}

function getUnitProgress(unit) {
  const sr = unit.sectionRegions || null;
  const filtered = !!(sr && UNIT_CARD_SECTIONS.some(s => sr[s] > 0));
  const total = filtered
    ? UNIT_CARD_SECTIONS.reduce((a, s) => a + (sr[s] || 0), 0)
    : (unit.totalRegions || 0);
  // xyz(正誤表)のみの単元（夏期デイリートレーニング等）: xyz 進捗で表示
  if (total === 0 && unit.xyzCount > 0) {
    const unitData = getTracking()[unit.id] || {};
    let att = 0, goodX = 0;
    for (const key in unitData) {
      const t0 = unitData[key];
      if (key.startsWith("xyz-") && t0 && t0.attempts > 0) { att++; if (t0.correct / t0.attempts >= GOOD_RATE) goodX++; }
    }
    return { total: unit.xyzCount, attempted: Math.min(att, unit.xyzCount), good: goodX };
  }
  const pageSections = unit.sectionPages || {};
  const unitData = getTracking()[unit.id] || {};
  let attempted = 0, good = 0;
  const isLiveKey = makeLiveKeyCheck(unit);
  for (const key in unitData) {
    if (key.startsWith("xyz-")) continue; // X/Y/Z問題は単元一覧の進捗に含めない
    const t = unitData[key];
    if (!t || !(t.attempts > 0)) continue;
    if (!isLiveKey(key)) continue;
    if (filtered) {
      const pageId = key.slice(0, key.lastIndexOf("-"));
      if (UNIT_CARD_SECTIONS.indexOf(pageSections[pageId]) < 0) continue;
    }
    attempted++;
    if (t.correct / t.attempts >= GOOD_RATE) good++;
  }
  const quizProg = { total, attempted: Math.min(attempted, total), good };
  // ★正誤表(xyz)が併設された単元（2026-08-23〜 通常DS/WSへ横展開・追加型）: クイズ進捗と正誤表進捗の高い方を表示
  if (unit.xyzCount > 0) {
    let att = 0, goodX = 0;
    for (const key in unitData) {
      const t0 = unitData[key];
      if (key.startsWith("xyz-") && t0 && t0.attempts > 0) { att++; if (t0.correct / t0.attempts >= GOOD_RATE) goodX++; }
    }
    const xyzProg = { total: unit.xyzCount, attempted: Math.min(att, unit.xyzCount), good: goodX };
    const rq = quizProg.total ? quizProg.attempted / quizProg.total : 0;
    const rx = xyzProg.total ? xyzProg.attempted / xyzProg.total : 0;
    if (rx > rq) return xyzProg;
  }
  return quizProg;
}

// 正誤表(xyz)のみの単元か（夏期集中志望校錬成特訓・夏期デイリートレーニング等）。
// units.json の totalRegions=0 かつ xyzCount>0 で判定（quiz-data.json を読まずに単元一覧で使う）
function isXyzOnlyUnit(unit) {
  // viewOnly: 正誤チップの無い閲覧専用の単元（コアプラス rcp-27 巻末解説・2026-10-04）
  return !(unit.totalRegions > 0) && (unit.xyzCount > 0 || !!unit.viewOnly);
}

// 正誤表(xyz)のみ単元の単元カード用統計
// 戻り値: { total, attempted(解いた), good(正答率50%以上), low(解いたが50%未満), unanswered }
function getXyzUnitStats(unit) {
  if (unit.srcs) return Soshiage.unitStats(unit);   // 総仕上げ問題: 引用元と共通の記録（soshiage.js）
  const total = unit.xyzCount || 0;
  const unitData = getTracking()[unit.id] || {};
  let attempted = 0, good = 0;
  for (const key in unitData) {
    if (!key.startsWith("xyz-")) continue;
    const t = unitData[key];
    if (!t || !(t.attempts > 0)) continue;
    attempted++;
    if (t.correct / t.attempts >= GOOD_RATE) good++;
  }
  attempted = Math.min(attempted, total);
  good = Math.min(good, attempted);
  return { total, attempted, good, low: attempted - good, unanswered: total - attempted };
}

// --- イベントログ方式バックアップ（社会v2と同じ堅牢方式：オフラインキュー＋起動時自動復元マージ）---
function eventsKey() { return `science-events-v2-${currentUser}`; }
function cursorKey() { return `science-cursor-v2-${currentUser}`; }
function migratedKey() { return `science-migrated-v2-${currentUser}`; }

function getEvents() {
  try { return JSON.parse(localStorage.getItem(eventsKey())) || []; } catch { return []; }
}
function setEvents(evs) { localStorage.setItem(eventsKey(), JSON.stringify(evs)); }
function getCursor() { return parseInt(localStorage.getItem(cursorKey()) || "0", 10); }
function setCursor(i) { localStorage.setItem(cursorKey(), String(i)); }

function appendEvent(ev) {
  const evs = getEvents();
  evs.push(ev);
  // 上限5000件。GAS側には送信済みなので古いものから削除（メモリ保護）
  if (evs.length > 5000) evs.splice(0, evs.length - 5000);
  setEvents(evs);
}

// 既存 tracking → events 1回限りマイグレーション（既存ユーザーのデータをGASにバックアップ可能化）
function migrateLegacyTrackingToEvents() {
  if (!currentUser) return;
  if (localStorage.getItem(migratedKey()) === "1") return;
  const tracking = getTracking();
  const synthetic = [];
  let ts = new Date("2026-01-01T00:00:00Z").getTime();
  for (const u in tracking) {
    for (const k in tracking[u]) {
      const t = tracking[u][k] || { attempts: 0, correct: 0 };
      for (let i = 0; i < t.attempts; i++) {
        synthetic.push({
          unitId: u, key: k,
          date: new Date(ts).toISOString(),
          correct: i < t.correct ? 1 : 0,
        });
        ts += 1000;
      }
    }
  }
  if (synthetic.length > 0) {
    const existing = getEvents();
    setEvents([...synthetic, ...existing]);
    setCursor(0);  // 全件未送信扱い
  }
  localStorage.setItem(migratedKey(), "1");
}

// Sheets のセル自動変換対策: "1-1" 等のキーは日付として保存されてしまうため
// 送信時は "k:" を付けてテキスト化し、受信時は旧形式（素のキー／日付に化けた値）も復元する
function encodeSyncKey(k) { return "k:" + k; }
function decodeSyncKey(raw) {
  const s = String(raw);
  if (s.startsWith("k:")) return s.slice(2);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) || /GMT[+-]\d{4}/.test(s)) {
    const d = new Date(s);
    if (!isNaN(d)) {
      const jst = new Date(d.getTime() + 9 * 3600 * 1000);
      return (jst.getUTCMonth() + 1) + "-" + jst.getUTCDate();
    }
  }
  return s;
}

// オフライン時は失敗を無視しcursorを進めない → 次回送信時に未送信分まとめて送る
async function flushSyncQueue() {
  if (!SHEETS_API_URL || !currentUser) return;
  const evs = getEvents();
  const cur = getCursor();
  if (cur >= evs.length) return;
  const batch = evs.slice(cur);
  try {
    const res = await fetch(SHEETS_API_URL, {
      method: "POST",
      mode: "cors",
      headers: { "Content-Type": "text/plain" },  // GASはpreflight回避のためtext/plainで受ける
      body: JSON.stringify({ user: currentUser, entries: batch.map((ev) => ({ ...ev, key: encodeSyncKey(ev.key) })) }),
    });
    // no-cors fallback: レスポンスが opaque な場合は楽観的にカーソル進行
    if (res.type === "opaque" || res.ok) {
      setCursor(evs.length);
    } else {
      const json = await res.json().catch(() => null);
      if (json && json.status === "ok") setCursor(evs.length);
    }
  } catch (e) {
    console.warn("flushSyncQueue failed (will retry):", e.message);
  }
}


// ★2026-10-04 コアプラス本体（rcp-01〜27）を本の目次どおりに切り直した（scripts/coreplus_resplit.py）。
//   ○×の記録は tracking[unitId] に入るので、旧い切り方で記録した unitId（GAS に残る・端末の localStorage に残る）を
//   問題番号（xyz-{番号}-…・番号は本全体で一意）で新しい単元へ引き直す。GAS は追記専用なので書き換えず、読むときに直す
const CP_NUM_UNITS = [[1,15,"rcp-01"],[16,30,"rcp-02"],[31,45,"rcp-03"],[46,60,"rcp-04"],[61,75,"rcp-05"],[76,90,"rcp-06"],[91,105,"rcp-07"],[106,120,"rcp-08"],[121,135,"rcp-09"],[136,150,"rcp-10"],[151,176,"rcp-11"],[177,206,"rcp-12"],[207,231,"rcp-13"],[232,287,"rcp-14"],[288,317,"rcp-15"],[318,355,"rcp-16"],[356,394,"rcp-17"],[395,421,"rcp-18"],[422,453,"rcp-19"],[454,494,"rcp-20"],[495,544,"rcp-21"],[545,588,"rcp-22"],[589,597,"rcp-23"],[598,601,"rcp-24"],[602,620,"rcp-25"],[621,625,"rcp-26"]];
function cpCanonicalUnit(unitId, key) {
  if (!/^rcp-\d\d$/.test(String(unitId))) return unitId;
  const m = /^xyz-(\d+)/.exec(String(key));
  if (!m) return unitId;
  const n = Number(m[1]);
  for (const [lo, hi, u] of CP_NUM_UNITS) if (n >= lo && n <= hi) return u;
  return unitId;
}
function cpResplitMigratedKey() { return `science-cp-resplit-20261004-${currentUser}`; }
// 端末に残る tracking／未送信イベントの unitId を一度だけ引き直す（記録の中身は変えない）
function migrateCoreplusResplit() {
  if (!currentUser) return;
  try {
    if (localStorage.getItem(cpResplitMigratedKey()) === "1") return;
    const tr = getTracking(); let changed = false;
    for (const u of Object.keys(tr)) {
      if (!/^rcp-\d\d$/.test(u)) continue;
      for (const k of Object.keys(tr[u])) {
        const nu = cpCanonicalUnit(u, k);
        if (nu === u) continue;
        const src = tr[u][k]; const dst = (tr[nu] = tr[nu] || {})[k];
        // 同じ小問が両方にあれば attempts の多い方（autoSyncFromSheets と同じ決め方）
        if (!dst || (src && src.attempts > dst.attempts)) tr[nu][k] = src;
        delete tr[u][k]; changed = true;
      }
    }
    if (changed) setTracking(tr);
    const evs = getEvents(); let evChanged = false;
    for (const ev of evs) {
      const nu = cpCanonicalUnit(ev.unitId, ev.key);
      if (nu !== ev.unitId) { ev.unitId = nu; evChanged = true; }
    }
    if (evChanged) setEvents(evs);
    localStorage.setItem(cpResplitMigratedKey(), "1");
  } catch (e) { console.warn("migrateCoreplusResplit failed:", e.message); }
}

// 起動時自動復元: 未送信分をflush → GASから全件GET → イベント再構築でカウンタ更新
async function autoSyncFromSheets() {
  if (!SHEETS_API_URL || !currentUser) return;
  await flushSyncQueue();
  try {
    const url = SHEETS_API_URL + "?user=" + encodeURIComponent(currentUser);
    const res = await fetch(url, { method: "GET", mode: "cors" });
    if (!res.ok) return;
    const json = await res.json();
    if (json.status !== "ok" || !Array.isArray(json.entries)) return;
    // リモートイベント → tracking 再構築
    const remote = {};
    for (const e of json.entries) {
      const k = decodeSyncKey(e.key);
      const uid = cpCanonicalUnit(e.unitId, k);   // コアプラス本体の旧い切り方の unitId を引き直す（2026-10-04）
      if (!remote[uid]) remote[uid] = {};
      if (!remote[uid][k]) remote[uid][k] = { attempts: 0, correct: 0 };
      remote[uid][k].attempts++;
      if (e.correct) remote[uid][k].correct++;
    }
    // マージ: キーごとにattemptsの多い方を採用（多端末対応）
    const local = getTracking();
    let changed = false;
    for (const u in remote) {
      if (!local[u]) local[u] = {};
      for (const k in remote[u]) {
        const rem = remote[u][k];
        const loc = local[u][k] || { attempts: 0, correct: 0 };
        if (rem.attempts > loc.attempts) {
          local[u][k] = rem;
          changed = true;
        }
      }
    }
    if (changed) {
      setTracking(local);
      if (currentCategory) renderUnits();
    }
  } catch (e) {
    console.warn("autoSyncFromSheets failed:", e.message);
  }
}

// ネットワーク復帰時の自動再送
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") flushSyncQueue();
});
window.addEventListener("online", () => flushSyncQueue());

// --- 手動復元ボタン用ラッパ ---
async function restoreFromSheets() {
  if (!SHEETS_API_URL) { alert("URLが設定されていません"); return; }
  if (!confirm("スプレッドシートから最新データを取得してマージしますか？\n（attempts数が多い側を優先）")) return;
  await autoSyncFromSheets();
  alert("復元しました");
  if (currentCategory) renderUnits();
}

function openSettings() {
  document.getElementById("settings-url").value = SHEETS_API_URL;
  showScreen("screen-settings");
}

function saveSettings() {
  const url = document.getElementById("settings-url").value.trim();
  SHEETS_API_URL = url;
  localStorage.setItem("science-v2-sheets-api-url", url);
  alert("保存しました");
}

function closeSettings() {
  renderCategories();
  showScreen("screen-categories");
}

// --- 画面切り替え ---
// ==============================
// 戻るボタンで前の画面へ戻るとき、離れたときのスクロール位置に復元する
// （display:none になった要素はスクロール位置が 0 に戻るため、離れる直前に覚えておく。
//   一覧から単元を開くなど「進む」ときは従来どおり最上部から）
// ==============================
const _screenScrollMemo = {};
function _rememberScreenScroll(screenEl) {
  if (!screenEl) return;
  const memo = [];
  if (window.scrollY > 0) memo.push({ win: true, top: window.scrollY });
  if (screenEl.scrollTop > 0) memo.push({ path: [], top: screenEl.scrollTop });
  screenEl.querySelectorAll('*').forEach(el => {
    if (el.scrollTop > 0) {
      const path = [];
      for (let n = el; n !== screenEl; n = n.parentElement) path.unshift(Array.prototype.indexOf.call(n.parentElement.children, n));
      memo.push({ path, top: el.scrollTop });
    }
  });
  _screenScrollMemo[screenEl.id] = memo;
}
function _restoreScreenScroll(screenEl) {
  const memo = screenEl && _screenScrollMemo[screenEl.id];
  if (!memo || !memo.length) return;
  const apply = () => memo.forEach(m => {
    if (m.win) { window.scrollTo(0, m.top); return; }
    let el = screenEl;
    for (const i of m.path) el = el && el.children[i];
    if (el) el.scrollTop = m.top;
  });
  apply();
  requestAnimationFrame(apply);   // 画像の読み込みなどで高さが後から伸びた場合の再適用
}

function _resetScreenScroll(screenEl) {
  // 「進む」ときは最上部から（Chrome は display:none でもスクロール位置を保つため明示的に戻す）
  window.scrollTo(0, 0);
  if (!screenEl) return;
  screenEl.scrollTop = 0;
  screenEl.querySelectorAll('*').forEach(el => { if (el.scrollTop > 0) el.scrollTop = 0; });
}

function showScreen(id, restoreScroll) {
  const _prevScreen = document.querySelector(".screen.active");
  _rememberScreenScroll(_prevScreen);
  document.querySelectorAll(".screen").forEach(s => s.classList.remove("active"));
  document.getElementById(id).classList.add("active");
  if (restoreScroll) _restoreScreenScroll(document.getElementById(id));
  else if (_prevScreen !== document.getElementById(id)) _resetScreenScroll(document.getElementById(id));
}

// ==============================
// ユーザー選択
// ==============================
function selectUser(user) {
  currentUser = user;
  sessionStorage.setItem("current-user-v2", user);
  try { localStorage.setItem('study-user', user); } catch(e) {}
  document.getElementById("header-user-name").textContent = user;
  migrateLegacyTrackingToEvents();
  migrateCoreplusResplit();
  loadCategories();
  autoSyncFromSheets();  // バックグラウンドで最新データ取得＋マージ
}

// ==============================
// カテゴリ一覧
// ==============================
async function loadCategories() {
  const res = await fetch("categories.json");
  categoriesList = await res.json();
  renderCategories();
  showScreen("screen-categories");
}

function renderCategories() {
  const list = document.getElementById("category-list");
  list.innerHTML = "";
  categoriesList.forEach(cat => {
    const card = document.createElement("div");
    card.className = "unit-card";
    card.innerHTML = `
      <div class="unit-card-info">
        <div class="unit-card-title">${cat.icon} ${cat.name}</div>
        <div class="unit-card-subtitle">${cat.description}</div>
      </div>`;
    card.addEventListener("click", () => openCategory(cat));
    list.appendChild(card);
  });
}

async function openCategory(cat) {
  currentCategory = cat;
  document.getElementById("units-header-title").textContent = cat.name;
  const res = await fetch(`categories/${cat.id}/units.json`, { cache: "no-cache" });  // 単元追加・進捗仕様変更が即反映されるよう再検証付き
  unitsList = await res.json();
  renderUnits();
  showScreen("screen-units");
  if (cat.id === Soshiage.CAT) Soshiage.pull();   // 過去問・模試の○×（過去問アプリの記録）を取りこむ
}

// ==============================
// 単元一覧
// ==============================
// 単元カード共通: 緑=正答率50%以上 / 黄=50%未満 / 灰=未回答 の棒グラフ＋凡例＋完了%（全アプリ共通デザイン）
function unitBarStats(unit) {
  // ★xyzPrimary（2026-08-24〜 理科DS: 単元詳細が「正誤表＋説明文&PC」の2カードになった単元）は単元カードも正誤表の進捗で表示
  if (isXyzOnlyUnit(unit) || unit.xyzPrimary) return getXyzUnitStats(unit);
  const p = getUnitProgress(unit);
  const good = Math.min(p.good || 0, p.attempted);
  return { total: p.total, attempted: p.attempted, good, low: p.attempted - good, unanswered: p.total - p.attempted };
}
function unitBarHTML(st) {
  const pct = (n) => st.total > 0 ? (n / st.total * 100) : 0;
  return `
        <div class="unit-card-bar" title="緑=正答率50%以上 / 黄=50%未満 / 灰=未回答">
          <div class="unit-card-bar-good" style="width:${pct(st.good)}%"></div>
          <div class="unit-card-bar-low" style="width:${pct(st.low)}%"></div>
        </div>
        <div class="unit-card-legend">
          <span class="lg-good">○ ${st.good}</span>
          <span class="lg-low">△ ${st.low}</span>
          <span class="lg-none">未 ${st.unanswered}</span>
        </div>`;
}

function unitCardElement(unit) {
  const card = document.createElement("div");
  card.className = "unit-card";
  if (isXyzOnlyUnit(unit)) card.classList.add("unit-card-xyz");   // 正誤表のみ単元（クリックでモード選択へ直行）
  const st = unitBarStats(unit);
  const donePct = st.total > 0 ? Math.round(st.attempted / st.total * 100) + "%" : "---";
  card.innerHTML = `
      <div class="unit-card-info">
        <div class="unit-card-title">${unit.id} ${unit.title}</div>
        <div class="unit-card-subtitle">${unit.subject} ・ 全${st.total}問</div>${unitBarHTML(st)}
      </div>
      <div class="unit-card-stats">
        <div class="unit-card-accuracy">${donePct}</div>
        <div class="unit-card-detail">完了 ${st.attempted}/${st.total}</div>
      </div>`;
  card.addEventListener("click", () => openUnit(unit));
  return card;
}

// ★2026-10-03 ユーザー要望: コアプラスは単元をずらっと並べず「第I部／第II部（章ごと）／第III部…／コアプラス＋ 第1部・第2部」
//   のグループに折りたたみ、見出しにそのグループ全体の ○／△／未・棒グラフ・完了% を単元カードと同じ形で出す
//   （国語アプリの漢字の要／言葉ナビと同じ型）。グループ名は units.json のタイトル先頭から取る。開閉は端末ごとに記憶（表示の都合だけ）。
function unitGroupOf(unit) {
  if (!currentCategory || currentCategory.id !== "coreplus") return null;
  const t = String(unit.title || "");
  let m = t.match(/^(コアプラス＋ 第\d+部)(?: (第\d+章 [^ ]+))?/);
  if (m) return { part: m[1], chapter: null };                       // コアプラス＋は部だけ（章は1単元ずつなので分けない）
  m = t.match(/^(第[IVX]+部(?: [^第 ][^ ]*)?)(?: (第\d+章 [^ ]+))?/);
  if (m) return { part: m[1], chapter: m[2] || null };
  if (t.startsWith("巻末解説")) return { part: "巻末解説", chapter: null };   // 本の目次どおり第III部の後ろに1つ（2026-10-04）
  return { part: "その他", chapter: null };
}
function groupOpenKey() { return `science-unit-groups-open-${currentCategory.id}`; }
function groupOpenSet() {
  try { return new Set(JSON.parse(localStorage.getItem(groupOpenKey())) || []); } catch { return new Set(); }
}
function saveGroupOpenSet(set) { try { localStorage.setItem(groupOpenKey(), JSON.stringify([...set])); } catch {} }

function groupSumStats(units) {
  return units.reduce((a, u) => {
    const st = unitBarStats(u);
    a.total += st.total; a.attempted += st.attempted; a.good += st.good; a.low += st.low; a.unanswered += st.unanswered; return a;
  }, { total: 0, attempted: 0, good: 0, low: 0, unanswered: 0 });
}

function groupSectionElement(key, name, units, level, bodyNodes, openSet) {
  const st = groupSumStats(units);
  const donePct = st.total > 0 ? Math.round(st.attempted / st.total * 100) + "%" : "---";
  const sec = document.createElement("section");
  sec.className = "unit-group" + (openSet.has(key) ? "" : " collapsed");
  const head = document.createElement("div");
  head.className = `grp-head grp-lv${level}`;
  head.innerHTML = `
      <div class="unit-card-info">
        <div class="grp-row"><span class="grp-caret">▸</span><span class="grp-name">${name}</span><span class="grp-count">${units.length}単元 ・ 全${st.total}問</span></div>${unitBarHTML(st)}
      </div>
      <div class="unit-card-stats">
        <div class="unit-card-accuracy">${donePct}</div>
        <div class="unit-card-detail">完了 ${st.attempted}/${st.total}</div>
      </div>`;
  head.addEventListener("click", () => {
    const open = sec.classList.toggle("collapsed") === false;
    const set = groupOpenSet();
    if (open) set.add(key); else set.delete(key);
    saveGroupOpenSet(set);
  });
  const body = document.createElement("div");
  body.className = "grp-body";
  bodyNodes.forEach(n => body.appendChild(n));
  sec.appendChild(head); sec.appendChild(body);
  return sec;
}

function renderUnits() {
  const list = document.getElementById("unit-list");
  list.innerHTML = "";
  if (!unitsList.length || !unitGroupOf(unitsList[0])) {
    unitsList.forEach(unit => list.appendChild(unitCardElement(unit)));
    return;
  }
  const parts = [];   // [{name, units, chapters:[{name, units}]}]
  for (const unit of unitsList) {
    const g = unitGroupOf(unit);
    let p = parts.find(x => x.name === g.part);
    if (!p) { p = { name: g.part, units: [], chapters: [] }; parts.push(p); }
    p.units.push(unit);
    const cname = g.chapter || "";
    let c = p.chapters[p.chapters.length - 1];
    if (!c || c.name !== cname) { c = { name: cname, units: [] }; p.chapters.push(c); }
    c.units.push(unit);
  }
  const openSet = groupOpenSet();
  for (const p of parts) {
    // 章が複数あり、どれかの章に2単元以上あるときだけ第2階層（章）を作る。1単元ずつの章は並べるだけ
    const useChapters = p.chapters.length > 1 && p.chapters.every(c => c.name) && p.chapters.some(c => c.units.length > 1);
    const body = useChapters
      ? p.chapters.map(c => groupSectionElement(`${p.name}｜${c.name}`, c.name, c.units, 2, c.units.map(unitCardElement), openSet))
      : p.units.map(unitCardElement);
    list.appendChild(groupSectionElement(p.name, p.name, p.units, 1, body, openSet));
  }
}

// ==============================
// 単元詳細
// ==============================
async function openUnit(unit) {
  currentUnit = unit;
  document.getElementById("unit-detail-title").textContent = `${unit.id} ${unit.title}`;
  // ★2026-09-18 単元データも毎回サーバーに更新確認する（no-cache＝ETag再検証。変わっていなければ転送なし）。
  //   既定のキャッシュだと GitHub Pages の max-age=600 の間、修正後も古い単元データで表示・印刷されてしまう
  const res = await fetch(`categories/${currentCategory.id}/units/${unit.id}/quiz-data.json`, { cache: "no-cache" });
  quizData = await res.json();
  // 正誤表(xyz)のみの単元は単元詳細（カード1枚）を飛ばしてモード選択へ直行
  //（wsmブロックが複数ある単元＝WS-20コアプラス確認テスト併設等は単元詳細でカード選択）
  const blocks = wsmBlockList();
  const xyzOnly = (!quizData.pages || quizData.pages.length === 0) && blocks.length === 1;
  wsmDirect = !!xyzOnly;
  if (xyzOnly) { wsmBlockKey = blocks[0]; openWsMode(); return; }
  renderUnitDetail();
  showScreen("screen-unit-detail");
}

// セクションごとのページ集合（containsSections も考慮）
function getSectionPages(section) {
  // ★「説明文＆ポイントチェック」（quiz-data.reading）: 閲覧専用の疑似ページ列（説明文見開き → ポイントチェック見開き・答え全表示）
  if (section === "reading") {
    const r = quizData.reading;
    if (!r || !Array.isArray(r.pages)) return [];
    return r.pages.map((pg, i) => ({ id: i + 1, type: "reading", image: pg.image, label: pg.label,
                                    width: pg.width || 2, height: pg.height || 1, regions: [] }));
  }
  return quizData.pages.filter(p =>
    p.type === section || (p.containsSections && p.containsSections.includes(section)));
}

// セクションの統計情報
// 戻り値: { totalPages, totalRegions, attempted, perfectCount, goodCount(50%以上達成), accuracyAvg }
function getSectionStats(section) {
  const pages = getSectionPages(section);
  let totalRegions = 0, attempted = 0, totalCorrect = 0, totalAttempts = 0;
  let goodCount = 0; // 50%以上（GOOD_RATE）の正答率を達成した問数
  pages.forEach(p => {
    p.regions.forEach((_, ri) => {
      totalRegions++;
      const t = getRegionTracking(currentUnit.id, p.id, ri);
      if (t.attempts > 0) {
        attempted++;
        totalAttempts += t.attempts;
        totalCorrect += t.correct;
        if (t.correct / t.attempts >= GOOD_RATE) goodCount++;
      }
    });
  });
  return { totalPages: pages.length, totalRegions, attempted, goodCount, totalAttempts, totalCorrect };
}

function renderUnitDetail() {
  const list = document.getElementById("section-card-list");
  list.innerHTML = "";

  // 正誤表セグメントカード（X・Y・Z問題／コアプラス確認テスト。quiz-data.json にあれば先頭に表示）
  wsmBlockList().forEach(bk => {
    const xyz = quizData[bk];
    const meta = WSM_BLOCK_META[bk] || WSM_BLOCK_META.xyz;
    let good = 0, total = 0, attempted = 0;
    xyz.daimons.forEach(dm => dm.questions.forEach(q => {
      total++;
      const t = getXyzTracking(currentUnit.id, q.id);
      if (t.attempts > 0) { attempted++; if (t.correct / t.attempts >= GOOD_RATE) good++; }
    }));
    const progress = total > 0 ? Math.round(good / total * 100) : 0;
    const xyzBar = unitBarHTML({ total, attempted, good, low: attempted - good, unanswered: total - attempted });
    const card = document.createElement("div");
    card.className = "section-card";
    card.innerHTML = `
      <div class="section-card-icon">${meta.icon}</div>
      <div class="section-card-body">
        <div class="section-card-title">${xyz.label || meta.defaultLabel}</div>
        <div class="section-card-meta">問題${xyz.questionPages.length}ページ ・ 全${total}問</div>${xyzBar}
      </div>
      <div class="section-card-stats">
        <div class="section-card-stats-main">${good}/${total}</div>
        <div class="section-card-stats-sub">50%↑ 達成 (${progress}%)</div>
      </div>`;
    card.addEventListener("click", () => { wsmBlockKey = bk; openWsMode(); });
    list.appendChild(card);
  });

  // ★2026-08-24 ユーザー確定: DS単元（quiz-data.reading あり）は「正誤表」＋「説明文＆ポイントチェック」の2カードだけ。
  //   確認/発展/ポイントチェック/DSの独立カード（旧クイズ方式）は表示しない（データ・コードは残す＝旧○×はAI提案の材料、WS/コアプラスは従来通り）
  if (quizData.reading && Array.isArray(quizData.reading.pages) && quizData.reading.pages.length > 0) {
    const pages = getSectionPages("reading");
    const card = document.createElement("div");
    card.className = "section-card section-reading-only";
    card.innerHTML = `
      <div class="section-card-icon">${SECTION_META.reading.icon}</div>
      <div class="section-card-body">
        <div class="section-card-title">${quizData.reading.label || SECTION_META.reading.label}<span class="section-card-badge">閲覧のみ</span></div>
        <div class="section-card-meta">${pages.length}ページ（見開き）</div>
      </div>
      <div class="section-card-stats">
        <div class="section-card-stats-main" style="color:#86868b">${pages.length}p</div>
        <div class="section-card-stats-sub">ページ</div>
      </div>`;
    card.addEventListener("click", () => startReading("reading", true));
    list.appendChild(card);
    return;
  }

  SECTION_ORDER.forEach(sec => {
    const pages = getSectionPages(sec);
    if (pages.length === 0) return;
    const meta = SECTION_META[sec];
    const stats = getSectionStats(sec);
    const isQuizable = QUIZ_TYPES.has(sec) && stats.totalRegions > 0;
    const progress = stats.totalRegions > 0
      ? Math.round((stats.goodCount / stats.totalRegions) * 100)
      : 0;

    const card = document.createElement("div");
    card.className = "section-card";
    if (!isQuizable) card.classList.add("section-reading-only");

    const badge = isQuizable
      ? ""
      : `<span class="section-card-badge">閲覧のみ</span>`;
    const statsHTML = isQuizable
      ? `<div class="section-card-stats">
           <div class="section-card-stats-main">${stats.goodCount}/${stats.totalRegions}</div>
           <div class="section-card-stats-sub">50%↑ 達成 (${progress}%)</div>
         </div>`
      : `<div class="section-card-stats">
           <div class="section-card-stats-main" style="color:#86868b">${pages.length}p</div>
           <div class="section-card-stats-sub">ページ</div>
         </div>`;

    card.innerHTML = `
      <div class="section-card-icon">${meta.icon}</div>
      <div class="section-card-body">
        <div class="section-card-title">${sectionDisplayLabel(sec)}${badge}</div>
        <div class="section-card-meta">${pages.length}ページ${isQuizable ? ` ・ 全${stats.totalRegions}問` : ""}</div>
        ${isQuizable ? unitBarHTML({ total: stats.totalRegions, attempted: stats.attempted, good: stats.goodCount, low: stats.attempted - stats.goodCount, unanswered: stats.totalRegions - stats.attempted }) : ""}
      </div>
      ${statsHTML}
    `;

    // ★2026-08-24 算数デイリーサポート方式: カードを選んだ瞬間にページ表示（モードは画面上部の1行）。閲覧のみは閲覧画面へ直行
    card.addEventListener("click", () => {
      if (isQuizable) { currentSection = sec; quizDirect = true; startWithMode("all"); }
      else startReading(sec, true);
    });
    list.appendChild(card);
  });
}

function openSection(section) {
  currentSection = section;
  quizDirect = false;
  const meta = SECTION_META[section];
  document.getElementById("section-detail-title").textContent =
    `${meta.icon} ${sectionDisplayLabel(section)}`;
  renderSectionDetail();
  showScreen("screen-section-detail");
}

function renderSectionDetail() {
  // モードボタンの有効/無効
  const isQuizable = QUIZ_TYPES.has(currentSection);
  const pages = getSectionPages(currentSection);
  const stats = getSectionStats(currentSection);

  // モード行の表示: 非クイズ(説明文等)はクイズ系を隠し「順番に読む」だけ表示
  document.querySelectorAll('.mode-row').forEach(row => {
    const m = row.dataset.modeRow;
    row.classList.toggle('hidden', m !== 'reading' && !isQuizable);
  });

  // 「順番に読む」とその印刷は常に有効（ページがあれば）
  const readingOk = pages.length > 0;
  document.querySelector('[data-section-mode="reading"]').disabled = !readingOk;
  document.querySelector('[data-print-mode="reading"]').disabled = !readingOk;

  // クイズ系モード件数
  let countUnanswered = 0, countBelow50 = 0, countBelow50u = 0, countBelow67 = 0, totalAll = 0;
  pages.forEach(page => {
    page.regions.forEach((_, ri) => {
      totalAll++;
      const acc = getAccuracy(currentUnit.id, page.id, ri);
      if (acc === null) countUnanswered++;
      if (acc !== null && acc < 0.5) countBelow50++;
      if (acc === null || acc < 0.5) countBelow50u++;
      if (acc !== null && acc < 0.66) countBelow67++;
    });
  });
  const setBtn = (mode, count) => {
    const btn = document.querySelector(`[data-section-mode="${mode}"]`);
    const pbtn = document.querySelector(`[data-print-mode="${mode}"]`);
    if (btn) {
      const baseLabel = btn.textContent.replace(/\s*\(.*\)$/, "");
      btn.textContent = `${baseLabel} (${count}問)`;
      btn.disabled = !isQuizable || count === 0;
    }
    if (pbtn) pbtn.disabled = !isQuizable || count === 0;
  };
  setBtn("continue", countUnanswered);
  setBtn("all", totalAll);
  setBtn("below50", countBelow50);
  setBtn("below50u", countBelow50u);
  setBtn("below67", countBelow67);
  setBtn("unanswered", countUnanswered);

  // ページ一覧
  const list = document.getElementById("section-page-list");
  list.innerHTML = "";
  pages.forEach((page) => {
    const card = document.createElement("div");
    card.className = "page-card";
    const regionCount = page.regions.length;
    let attempted = 0, correctCount = 0;
    page.regions.forEach((_, ri) => {
      const t = getRegionTracking(currentUnit.id, page.id, ri);
      if (t.attempts > 0) {
        attempted++;
        if (t.correct / t.attempts >= 1) correctCount++;
      }
    });
    let badge = "";
    if (regionCount === 0) {
      badge = `<span class="badge badge-new">閲覧</span>`;
    } else if (attempted === 0) {
      badge = `<span class="badge badge-new">未回答</span>`;
    } else if (correctCount === regionCount) {
      badge = `<span class="badge badge-perfect">全問正解</span>`;
    } else {
      badge = `<span class="badge badge-in-progress">${Math.round(correctCount/regionCount*100)}%</span>`;
    }
    const label = getPageLabel(page);
    const imgPath = unitImagesBase() + (page.imageMasked || page.image);
    card.innerHTML = `
      <div class="page-card-thumb"><img src="${imgPath}" loading="lazy" alt="${label}"></div>
      <div class="page-card-title">${label}</div>
      <div class="page-card-info">${regionCount > 0 ? regionCount + "問" : "閲覧"}</div>
      ${badge}`;
    card.addEventListener("click", () => {
      if (regionCount > 0 && isQuizable) {
        currentMode = "all";
        activePages = pages.filter(p => p.regions.length > 0);
        const idx = activePages.indexOf(page);
        if (idx >= 0) startQuiz(idx);
      } else {
        // 閲覧モード
        readingPages = pages;
        readingIndex = pages.indexOf(page);
        currentReadingSection = currentSection;
        showScreen("screen-reading");
        renderReading();
      }
    });
    list.appendChild(card);
  });

  // 正答率テーブル（クイズ可セクションのみ表示）
  const accWrapper = document.getElementById("section-accuracy-wrapper");
  if (!isQuizable || stats.totalRegions === 0) {
    accWrapper.innerHTML = `<p style="color:#86868b;font-size:13px;">このセクションは閲覧のみです</p>`;
  } else {
    let rows = "";
    let qNum = 0;
    pages.forEach(page => {
      page.regions.forEach((_, ri) => {
        qNum++;
        const t = getRegionTracking(currentUnit.id, page.id, ri);
        let accText, accClass;
        if (t.attempts === 0) { accText = "未回答"; accClass = "acc-none"; }
        else {
          const pct = Math.round((t.correct / t.attempts) * 100);
          accText = `${t.correct}/${t.attempts} (${pct}%)`;
          if (pct === 100) accClass = "acc-perfect";
          else if (pct >= 50) accClass = "acc-good";  // 2026-10-05 67→50（○△の境目を全アプリ50%に統一）
          else if (pct > 0) accClass = "acc-bad";
          else accClass = "acc-zero";
        }
        rows += `<tr><td>${qNum}</td><td>${getPageLabel(page)}</td><td class="${accClass}">${accText}</td></tr>`;
      });
    });
    accWrapper.innerHTML = `<table class="accuracy-table"><thead><tr><th>#</th><th>ページ</th><th>正答率</th></tr></thead><tbody>${rows}</tbody></table>`;
  }
}

function getPageLabel(page) {
  if (page.label) return page.label;
  const sec = SECTION_LABELS[page.type] || page.type;
  return `${sec} p${page.id}`;
}

// ==============================
// X・Y・Z問題（デイリーサポート方式: 問題/解答タブ + 正誤表 + 印刷）
// ==============================
let wsmShowingAnswer = false;
let wsmShowingKaisetsu = false; // ★2026-09-20 解説タブ（問題／解答／解説の横並び。解説中は wsmShowingAnswer も true）
let pendingXyz = {};       // {subId: "correct"|"wrong"} 仮選択
let xyzIdleTimer = null;
let wsmDirect = false; // 単元一覧からモード選択へ直行した（戻るは単元一覧へ）
// ★2026-09-03 wsmブロック一般化: 1単元に複数の正誤表セグメントを持てる
//   （WS-20〜: X・Y・Z問題 + コアプラス確認テスト）。quiz-data.json のキー名で識別
// ★2026-09-18 dctest = デイリーチェック（授業内テスト）の正誤表。630-23〜（解いて採点済みのDCが入稿されたら付ける）
//   kijutsu = 理科確認テスト「記述の総復習◯」（その回が入稿された単元の別カード。scripts/process_kijutsu_fukushu.py）
// ★2026-09-25 wctest = Weekly（土特）のウィークリーチェック（前週の復習・授業内テスト）／chishiki20 = 知識の20題確認テスト（次の土曜に実施）。
//   WS-19〜 の遡及＋WS-24〜。dctest と同じ扱い（正誤表・解いた用紙・kaisetsu）
const WSM_BLOCK_KEYS = ["chishiki", "xyz", "ds", "dctest", "wctest", "chishiki20", "cptest", "kijutsu"];
const WSM_BLOCK_META = {
  chishiki: { icon: "📙", defaultLabel: "知識の総完成＆基礎演習" },
  xyz:    { icon: "🧪", defaultLabel: "X・Y・Z問題" },
  ds:     { icon: "📘", defaultLabel: "デイリーステップ" },
  dctest: { icon: "📒", defaultLabel: "デイリーチェック" },
  wctest: { icon: "📝", defaultLabel: "ウィークリーチェック" },
  chishiki20: { icon: "📒", defaultLabel: "知識の20題確認テスト" },
  cptest: { icon: "📗", defaultLabel: "コアプラス確認テスト" },
  kijutsu: { icon: "✍️", defaultLabel: "記述の総復習" },
};
let wsmBlockKey = "xyz";   // 現在開いているブロック
function wsmBlock() { return quizData ? quizData[wsmBlockKey] : null; }
function wsmBlockList() {
  if (!quizData) return [];
  // 大問が0でも問題ページがあれば閲覧専用ブロックとして出す（コアプラス rcp-27 巻末解説・2026-10-04）
  return WSM_BLOCK_KEYS.filter(k =>
    quizData[k] && Array.isArray(quizData[k].daimons) &&
    (quizData[k].daimons.length > 0 || (Array.isArray(quizData[k].questionPages) && quizData[k].questionPages.length > 0)));
}
// ★2026-09-06 モード再編: below50/below67=解答済みのみ（未解答を除外）、
//   below50u=50%未満＋未解答（従来の below50 相当）。below99(80%未満)は廃止
let wsmFilter = "all";     // all | below50 | below50u | below67 | unanswered
let wsmFilteredIds = null; // Set of target 小問id（all のとき null）

const WS_MODE_LABELS = {
  all: "全問", below50: "正答率50%未満", below50u: "50%未満＆未解答",
  below67: "正答率66%未満", unanswered: "未解答",
};
const WS_MODE_BASE = {
  all: "全問を解く", below50: "正答率 50% 未満を解く", below50u: "50% 未満＆未解答を解く",
  below67: "正答率 66% 未満を解く", unanswered: "未解答問題を解く",
};

function getXyzTracking(unitId, subId) {
  const ss = Soshiage.tracking(wsmBlock(), unitId, subId);
  if (ss) return ss;   // 総仕上げ問題: 引用元と共通の記録（soshiage.js）
  const t = getTracking()[unitId] || {};
  return t[`xyz-${subId}`] || { attempts: 0, correct: 0 };
}

function recordXyzAnswer(unitId, subId, isCorrect) {
  if (Soshiage.record(wsmBlock(), unitId, subId, isCorrect)) return;   // 総仕上げ問題: 引用元と共通の記録（soshiage.js）
  const tracking = getTracking();
  if (!tracking[unitId]) tracking[unitId] = {};
  const key = `xyz-${subId}`;
  if (!tracking[unitId][key]) tracking[unitId][key] = { attempts: 0, correct: 0 };
  tracking[unitId][key].attempts++;
  if (isCorrect) tracking[unitId][key].correct++;
  setTracking(tracking);
  appendEvent({ unitId, key, date: new Date().toISOString(), correct: isCorrect ? 1 : 0 });
  flushSyncQueue();
}

// 各小問が指定モードの対象か
function xyzSubMatchesMode(subId, mode) {
  const t = getXyzTracking(currentUnit.id, subId);
  const pct = t.attempts ? Math.round(t.correct / t.attempts * 100) : null;
  if (mode === "unanswered") return t.attempts === 0;
  if (mode === "below50") return pct !== null && pct < 50;
  if (mode === "below50u") return pct === null || pct < 50;
  if (mode === "below67") return pct !== null && pct < 66;
  return true; // all
}

function computeWsFilterIds(mode) {
  if (mode === "all") return null;
  const ids = new Set();
  wsmBlock().daimons.forEach(dm => dm.questions.forEach(q => {
    if (xyzSubMatchesMode(q.id, mode)) ids.add(q.id);
  }));
  return ids;
}

// ----- モード選択画面 -----
// ★2026-08-24 ユーザー確定（全アプリ共通の階層構造＝算数デイリーサポート方式）:
//   項目を選んだ瞬間に問題ページを表示し、「全ての問題／正答率XX%未満／未解答」は画面上部の1行（モードバー）で切替。
//   旧「学習モード選択ページ（screen-wsmode）」は廃止
function openWsMode() {
  commitXyz();
  startWsMode("all");
}

function wsModeCounts() {
  const counts = { all: 0, below50: 0, below50u: 0, below67: 0, unanswered: 0 };
  wsmBlock().daimons.forEach(dm => dm.questions.forEach(q => {
    for (const m of Object.keys(counts)) if (xyzSubMatchesMode(q.id, m)) counts[m]++;
  }));
  return counts;
}
const WS_MODE_SHORT = { all: "全ての問題", below50: "正答率50%未満", below50u: "50%未満＆未解答", below67: "正答率66%未満", unanswered: "未解答問題" };
function updateWsModeBar() {
  const counts = wsModeCounts();
  document.querySelectorAll("#wsm-modebar [data-wsm-mode]").forEach(btn => {
    const m = btn.dataset.wsmMode;
    btn.textContent = `${WS_MODE_SHORT[m]} (${counts[m]})`;
    btn.classList.toggle("active", m === wsmFilter);
    btn.disabled = counts[m] === 0 && m !== "all";
  });
}
function setWsFilter(mode) {
  commitXyz();
  wsmFilter = mode;
  wsmFilteredIds = computeWsFilterIds(mode);
  renderXyzTable();
  updateWsTargetBanners();
  updateWsModeBar();
  applyKaisetsuFilterMarks();
}

function wsmLabel() {
  const b = wsmBlock();
  const meta = WSM_BLOCK_META[wsmBlockKey] || WSM_BLOCK_META.xyz;
  return (b && b.label) || meta.defaultLabel;
}


// ----- 問題画面（タブ + 正誤表 + ページ）-----
function startWsMode(mode) {
  wsmFilter = mode;
  wsmFilteredIds = computeWsFilterIds(mode);
  wsmShowingAnswer = false;
  wsmShowingKaisetsu = false;
  pendingXyz = {};
  document.getElementById("wsmondai-title").textContent =
    wsmDirect && currentUnit.title ? `${currentUnit.id} ${currentUnit.title}` : `${currentUnit.id} ${wsmLabel()}`;
  renderXyzTable();
  updateWsModeBar();
  restoreWsmTableHeight();
  loadXyzProposals();   // AI正誤提案バナー
  renderWsPages();
  updateWsTabUI();
  showScreen("screen-wsmondai");
  document.getElementById("wsm-pages").scrollTop = 0;
  loadWsSubRects().then(r => { if (r) updateWsTargetBoxes(); });
}

function renderXyzTable() {
  const xyz = wsmBlock();
  const el = document.getElementById("wsm-table");
  if (!xyz) { el.innerHTML = ""; return; }
  const prevScroll = el.scrollTop;
  el.innerHTML = xyz.daimons.map(dm => {
    const subs = dm.questions.map(q => {
      const t = getXyzTracking(currentUnit.id, q.id);
      const pend = pendingXyz[q.id];
      let tint = "";
      if (t.attempts > 0) {
        const acc = t.correct / t.attempts;
        tint = acc >= 0.999 ? "sub-perfect" : acc >= 0.5 ? "sub-mid" : "sub-low";
      }
      const dim = wsmFilteredIds && !wsmFilteredIds.has(q.id) ? "ws-dim" : "";
      const idEsc = q.id.replace(/'/g, "\\'");
      const cnt = t.attempts > 0 ? `${t.correct}/${t.attempts}` : "";
      return `<span class="wsm-sub ${tint} ${dim}" data-qid="${q.id}">
        <span class="wsm-sub-label">${q.label}</span>
        <button class="wsm-qc-btn ok ${pend === "correct" ? "selected" : ""}" onclick="markXyz('${idEsc}', true)">○</button>
        <button class="wsm-qc-btn ng ${pend === "wrong" ? "selected" : ""}" onclick="markXyz('${idEsc}', false)">✕</button>
        <span class="wsm-sub-count">${cnt}</span>
      </span>`;
    }).join("");
    return `<div class="wsm-daimon">
      <div class="wsm-daimon-head">${dm.label || dm.id}</div>
      <div class="wsm-sub-row">${subs}</div>
    </div>`;
  }).join("");
  el.scrollTop = prevScroll;
}

// ==============================
// AI正誤提案（categories/{cat}/units/{unit}/proposed.json）
// 採点済み原本の赤ペンを読み取った提案を「仮入力」→ユーザーが直して「確定」する
// ==============================
let proposalReviewMode = false;   // true の間は自動確定（10秒・画面離脱）しない
let currentProposalDoneKey = null;   // 確定済み判定用（retry提案の再提示防止）
let currentProposalClosedKey = null; // 「閉じる」済み判定用（明示的に閉じた提案は再提示しない）
let currentProposalRetry = false;
let currentProposals = null;      // {subId: bool} 未入力トグルのみ
const dismissedProposalUnits = new Set();

async function loadXyzProposals() {
  const banner = document.getElementById("wsm-proposal-banner");
  if (!banner) return;
  banner.style.display = "none";
  banner.innerHTML = "";
  proposalReviewMode = false;
  currentProposals = null;
  if (!currentCategory || !currentUnit || !quizData || !wsmBlock()) return;
  const unitKey = `${currentCategory.id}/${currentUnit.id}`;
  if (dismissedProposalUnits.has(unitKey)) return;
  let prop = null;
  try {
    const r = await fetch(`categories/${currentCategory.id}/units/${encodeURIComponent(currentUnit.id)}/proposed.json`, { cache: "no-cache" });
    if (!r.ok) return;
    prop = await r.json();
  } catch (e) { return; }
  if (!currentUnit || unitKey !== `${currentCategory.id}/${currentUnit.id}`) return;
  if (!prop || !prop.grades) return;
  // 解き直し（retry）提案: 入力済みでも「新しい回」として仮入力する。retryは確定後・通常は「閉じる」後のみ再提示しない
  // （通常提案は確定後も、未入力で残った分があれば次回また提示される。ブラウザを閉じただけでは消えない）
  const retry = !!prop.retry;
  currentProposalDoneKey = `proposal-done:${currentUser}:${unitKey}:${prop.id || prop.created || ''}:${Object.keys(prop.grades).length}`   // id=提案バッチ固有（同日2枚目でも別扱い）;
  currentProposalClosedKey = currentProposalDoneKey.replace('proposal-done:', 'proposal-closed:');
  try {
    if (localStorage.getItem(currentProposalClosedKey) === "1") return;
    if (retry && localStorage.getItem(currentProposalDoneKey) === "1") return;
  } catch (e) {}
  const validIds = new Set();
  wsmBlock().daimons.forEach(dm => dm.questions.forEach(q => validIds.add(q.id)));
  const applicable = {};
  for (const qid of Object.keys(prop.grades)) {
    if (!validIds.has(qid)) continue;
    const v = prop.grades[qid];
    if (v !== true && v !== false) continue;
    if (!retry && getXyzTracking(currentUnit.id, qid).attempts > 0) continue;   // 入力済みは提案しない（解き直し提案は除く）
    applicable[qid] = v;
  }
  currentProposalRetry = retry;
  if (Object.keys(applicable).length === 0) return;
  currentProposals = applicable;
  renderProposalBanner("idle");
}

function renderProposalBanner(state) {
  const banner = document.getElementById("wsm-proposal-banner");
  if (!banner || !currentProposals) { if (banner) banner.style.display = "none"; return; }
  const vals = Object.values(currentProposals);
  const nOk = vals.filter(v => v).length;
  const nNg = vals.length - nOk;
  if (state === "idle") {
    banner.innerHTML = `
      <span class="pb-text">🤖 採点用紙から読み取った正誤提案があります${currentProposalRetry ? "（解き直し分＝新しい回として記録）" : ""}（${currentProposalRetry ? "解き直し" : "未入力"} ${vals.length}件: ○${nOk} ×${nNg}）</span>
      <span class="pb-btns">
        <button class="btn btn-primary pb-btn" onclick="applyProposals()">仮入力する</button>
        <button class="btn btn-secondary pb-btn" onclick="dismissProposals()">閉じる</button>
      </span>`;
  } else {
    banner.innerHTML = `
      <span class="pb-text">✏️ 提案を仮入力しました。違うものは○✕をタップして直し、最後に「確定」を押してください（確定まで保存されません）</span>
      <span class="pb-btns">
        <button class="btn btn-primary pb-btn" onclick="confirmProposalReview()">確定</button>
        <button class="btn btn-secondary pb-btn" onclick="discardProposalReview()">取り消し</button>
      </span>`;
  }
  banner.style.display = "flex";
}

function applyProposals() {
  if (!currentProposals) return;
  if (xyzIdleTimer) { clearTimeout(xyzIdleTimer); xyzIdleTimer = null; }
  proposalReviewMode = true;
  for (const qid of Object.keys(currentProposals)) {
    pendingXyz[qid] = currentProposals[qid] ? "correct" : "wrong";
  }
  renderXyzTable();
  // 正誤表を広げて全体を見えるようにする
  setWsmTableHeight(wsmTableMaxH(), false);
  renderProposalBanner("review");
}

function markProposalDone() {
  try { if (currentProposalDoneKey) localStorage.setItem(currentProposalDoneKey, "1"); } catch (e) {}
}
function markProposalClosed() {
  try { if (currentProposalClosedKey) localStorage.setItem(currentProposalClosedKey, "1"); } catch (e) {}
}
function confirmProposalReview() {
  proposalReviewMode = false;
  commitXyz();
  if (currentProposalRetry) markProposalDone();   // 通常提案はフラグを立てず、未入力で残った分を次回も提示
  currentProposals = null;
  const banner = document.getElementById("wsm-proposal-banner");
  if (banner) banner.style.display = "none";
}

function discardProposalReview() {
  proposalReviewMode = false;
  pendingXyz = {};
  renderXyzTable();
  renderProposalBanner("idle");
}

function dismissProposals() {
  markProposalClosed();
  if (currentCategory && currentUnit) dismissedProposalUnits.add(`${currentCategory.id}/${currentUnit.id}`);
  currentProposals = null;
  const banner = document.getElementById("wsm-proposal-banner");
  if (banner) banner.style.display = "none";
}

// ==============================
// 正誤表の高さ: ドラッグバーで可変（最小〜画面の半分）＋「広げる」は半分まで
// ==============================
const WSM_TABLE_MIN_H = 34;
function wsmTableMaxH() { return Math.max(200, Math.round(window.innerHeight * 0.5)); }   // 画面の半分（非表示時のガード200px）
function wsmTableDefaultH() { return 64; }
function getWsmTableEl() { return document.getElementById("wsm-table"); }
function setWsmTableHeight(h, persist) {
  const t = getWsmTableEl();
  if (!t) return;
  h = Math.max(WSM_TABLE_MIN_H, Math.min(wsmTableMaxH(), Math.round(h)));
  t.style.maxHeight = h + "px";
  t.style.height = h + "px";
  const chev = document.querySelector("#wsm-table-toggle .wsm-table-chev");
  const big = h >= wsmTableMaxH() - 2;
  t.classList.toggle("expanded", big);
  if (chev) chev.textContent = big ? "△ 閉じる" : "▽ 広げる";
  if (persist) { try { localStorage.setItem("wsm-table-h", String(h)); } catch (e) {} }
}
function restoreWsmTableHeight() {
  let h = wsmTableDefaultH();
  try { const s = parseInt(localStorage.getItem("wsm-table-h") || "", 10); if (s > 0) h = s; } catch (e) {}
  setWsmTableHeight(h, false);
}
function toggleWsmTableHeight() {
  const t = getWsmTableEl();
  if (!t) return;
  const cur = t.getBoundingClientRect().height;
  if (cur >= wsmTableMaxH() - 2) setWsmTableHeight(wsmTableDefaultH(), true);
  else setWsmTableHeight(wsmTableMaxH(), true);
}
function initWsmDivider() {
  const bar = document.getElementById("wsm-divider");
  const t = getWsmTableEl();
  if (!bar || !t || bar._init) return;
  bar._init = true;
  let startY = 0, startH = 0, dragging = false;
  const onMove = ev => {
    if (!dragging) return;
    ev.preventDefault();
    setWsmTableHeight(startH + (ev.clientY - startY), false);
  };
  const onUp = ev => {
    if (!dragging) return;
    dragging = false;
    bar.classList.remove("dragging");
    setWsmTableHeight(t.getBoundingClientRect().height, true);
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
  };
  bar.addEventListener("pointerdown", ev => {
    ev.preventDefault();
    dragging = true;
    startY = ev.clientY;
    startH = t.getBoundingClientRect().height;
    bar.classList.add("dragging");
    try { bar.setPointerCapture(ev.pointerId); } catch (e) {}
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  });
}

function markXyz(subId, isCorrect) {
  pendingXyz[subId] = isCorrect ? "correct" : "wrong";
  renderXyzTable();
  resetXyzIdle();
}

function resetXyzIdle() {
  if (xyzIdleTimer) clearTimeout(xyzIdleTimer);
  if (proposalReviewMode) return;   // 提案レビュー中は「確定」ボタンでのみ保存
  if (Object.keys(pendingXyz).length > 0) xyzIdleTimer = setTimeout(commitXyz, IDLE_TIMEOUT);
}

function commitXyz() {
  if (xyzIdleTimer) { clearTimeout(xyzIdleTimer); xyzIdleTimer = null; }
  if (proposalReviewMode) return;   // レビュー中は仮入力を保持（確定/取り消しはバナーから）
  const ids = Object.keys(pendingXyz);
  if (ids.length === 0) return;
  for (const id of ids) {
    recordXyzAnswer(currentUnit.id, id, pendingXyz[id] === "correct");
    delete pendingXyz[id];
  }
  const scr = document.getElementById("screen-wsmondai");
  if (scr && scr.classList.contains("active")) renderXyzTable();
}

function wsmPageHTML(pt, file, i, total, base) {
  const lbl = pt === "q" ? "問題" : "解答";
  const banner = pt === "q" ? `<div class="wsm-target-banner" style="display:none"></div>` : "";
  // ★2026-09-23 問題ページは .wsm-imgwrap で包み、対象小問の解答らんを赤枠で囲むレイヤー（.wsm-tboxes）を重ねる
  const img = `<img src="${base}${file}" loading="lazy" alt="${lbl}${i + 1}">`;
  // ★2026-10-03 解答ページにも印のレイヤー（qpos.json の answerSame=true＝コアプラスのように問題と解答が同じ紙面のとき青丸）
  const body = `<div class="wsm-imgwrap">${img}<div class="wsm-tboxes" data-idx="${i}" data-pt="${pt}"></div></div>`;
  return `<div class="wsm-page" data-pt="${pt}" data-idx="${i}"${pt === "a" ? ' style="display:none"' : ""}>
       <div class="wsm-page-label">${lbl} ${i + 1} / ${total}</div>${banner}
       ${body}
     </div>`;
}

// ★2026-11-16 解答タブの1枚目＝表紙（○△×＝解く優先順位）。デイリーは解答冊子の表紙裏（印刷の○△×）、
//   Weekly は問題冊子の表紙裏（先生の指示で書く○△×）。xyz.answerCoverPages（画像は answerCoverBase か unitImagesBase）。
//   添字は "c0" のように数字でないので、小問の印（.wsm-tboxes）や解答→問題の対応（answerPages の添字）には関わらない
function wsmCoverFiles(xyz) {
  const files = (xyz && Array.isArray(xyz.answerCoverPages)) ? xyz.answerCoverPages : [];
  const base = (xyz && xyz.answerCoverBase) || unitImagesBase();
  return files.map(f => base + f);
}
function wsmCoverPagesHTML(xyz) {
  const urls = wsmCoverFiles(xyz);
  return urls.map((u, i) => `<div class="wsm-page wsm-cover-page" data-pt="a" data-idx="c${i}" style="display:none">
       <div class="wsm-page-label">表紙 ${i + 1} / ${urls.length}　○△× ＝ 解く優先順位（○必ず・△時間があれば・×解かなくてよい）</div>
       <div class="wsm-imgwrap"><img src="${u}" loading="lazy" alt="表紙${i + 1}"></div>
     </div>`).join("");
}
// 印刷用: 表紙（縦長）を他のページと同じ横長の紙に白地で置く（先頭画像の向きで用紙が決まるため）
async function wsmCoverPrintDataURLs(xyz, pad) {
  const out = [];
  for (const u of wsmCoverFiles(xyz)) {
    let img;
    try { img = await loadImage(u); } catch (e) { continue; }
    const cc = document.createElement("canvas");
    if (pad && img.naturalHeight > img.naturalWidth) {
      cc.width = Math.round(img.naturalHeight * 1.414); cc.height = img.naturalHeight;
      const ctx = cc.getContext("2d");
      ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, cc.width, cc.height);
      ctx.drawImage(img, Math.round((cc.width - img.naturalWidth) / 2), 0);
    } else {
      cc.width = img.naturalWidth; cc.height = img.naturalHeight;
      cc.getContext("2d").drawImage(img, 0, 0);
    }
    out.push(cc.toDataURL("image/jpeg", 0.92));
  }
  return out;
}

function renderWsPages() {
  const xyz = wsmBlock();
  const base = unitImagesBase();
  const el = document.getElementById("wsm-pages-inner");
  const cover = wsmCoverPagesHTML(xyz);
  if (xyz.spread) {
    // ★コアプラス等: 2ページを左右見開きで表示（印刷もB4横2面）
    const rows = [];
    for (const pt of ["q", "a"]) {
      const files = pt === "q" ? xyz.questionPages : xyz.answerPages;
      for (const grp of wsSpreadGroups(xyz, pt)) {
        const inner = grp.map(i => wsmPageHTML(pt, files[i], i, files.length, base)).join("");
        rows.push(`<div class="wsm-spread${grp.length === 1 ? " wsm-spread-single" : ""}" data-pt="${pt}"${pt === "a" ? ' style="display:none"' : ""}>${inner}</div>`);
      }
      if (pt === "q") rows.push(cover);   // 表紙は解答の先頭
    }
    el.innerHTML = rows.join("");
  } else {
    const q = xyz.questionPages.map((p, i) => wsmPageHTML("q", p, i, xyz.questionPages.length, base)).join("");
    const a = xyz.answerPages.map((p, i) => wsmPageHTML("a", p, i, xyz.answerPages.length, base)).join("");
    el.innerHTML = q + cover + a;
  }
  // ★2026-09-14 解説（HTML断片 kaisetsu.html）: 解答タブの末尾に付ける（SS特訓 社会から）
  if (xyz.kaisetsu) {
    el.insertAdjacentHTML("beforeend",
      `<div class="wsm-page wsm-kaisetsu-wrap" data-pt="k" id="wsm-kaisetsu" style="display:none">
         <div class="wsm-page-label">解説</div>
         <div class="kaisetsu-toolbar">
           <span class="kaisetsu-toolbar-title">解説。右上の「🖨 印刷」で解説を印刷（上の問題選択で絞った小問だけ・B4横）</span>
         </div>
         <div class="kaisetsu-target-note" id="wsm-kaisetsu-note" style="display:none"></div>
         <div class="kaisetsu" id="wsm-kaisetsu-body"><p class="kaisetsu-loading">解説を読み込み中…</p></div>
       </div>`);
    loadWsKaisetsu();
  }
  applyWsTabVisibility();
  updateWsTargetBanners();
}

// 解説断片の取得（単元ごとに1回だけ fetch してキャッシュ）
let _kaisetsuCache = {};
function wsKaisetsuURL() {
  const xyz = wsmBlock();
  if (!xyz || !xyz.kaisetsu) return null;
  return `categories/${currentCategory.id}/units/${currentUnit.id}/${xyz.kaisetsu}`;
}
async function loadWsKaisetsu() {
  const url = wsKaisetsuURL();
  const body = document.getElementById("wsm-kaisetsu-body");
  if (!url || !body) return;
  try {
    if (!_kaisetsuCache[url]) {
      const res = await fetch(url, { cache: "no-cache" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      _kaisetsuCache[url] = await res.text();
    }
    if (document.getElementById("wsm-kaisetsu-body") === body) {
      body.innerHTML = _kaisetsuCache[url];
      // 目次リンク(#A1 等)は location.hash（画面ルーティング）を変えずにブロック内スクロール
      body.querySelectorAll(".toc a[href^='#']").forEach(a => a.addEventListener("click", ev => {
        ev.preventDefault();
        const target = body.querySelector(`[id="${a.getAttribute("href").slice(1)}"]`);
        const pages = document.getElementById("wsm-pages");
        if (target && pages) pages.scrollTop = pages.scrollTop + target.getBoundingClientRect().top - pages.getBoundingClientRect().top - 6;
      }));
      applyKaisetsuFilterMarks();
    }
  } catch (e) {
    body.innerHTML = `<p class="kaisetsu-loading">解説を読み込めませんでした（${e.message}）</p>`;
  }
}
// ★2026-09-20 解説の対象絞り込み（kaisetsu_filter.js・全アプリ共通）: 正誤表の小問 → {id, dm, dmLabel, group, label}
function wsKaisetsuQuestions() {
  const b = wsmBlock();
  const out = [];
  ((b && b.daimons) || []).forEach(dm => (dm.questions || []).forEach(q =>
    out.push({ id: q.id, dm: dm.id, dmLabel: dm.label || "", group: q.group || "", label: q.label || "" })));
  return out;
}
// 画面の解説: 問題選択（全問以外）のときは対象外カードを薄くし、上に件数を出す
function applyKaisetsuFilterMarks() {
  const body = document.getElementById("wsm-kaisetsu-body");
  const note = document.getElementById("wsm-kaisetsu-note");
  if (!body || !window.KaisetsuFilter || !body.querySelector(".card")) return;
  const r = KaisetsuFilter.markCards(body, wsKaisetsuQuestions(), wsmFilteredIds);
  if (!note) return;
  if (!wsmFilteredIds) { note.style.display = "none"; note.textContent = ""; return; }
  note.style.display = "";
  note.textContent = `${WS_MODE_SHORT[wsmFilter] || wsmFilter}: 対象の解説 ${r.kept} / ${r.total} 問（薄いカードは対象外。印刷は対象の問だけ・全体像は含む）`;
}
// 「解説」タブ: 問題／解答／解説の3タブ目（2026-09-20・旧「解説へ▼」ジャンプは廃止）
function setWsTabKaisetsu() {
  if (wsmShowingKaisetsu) return;
  wsmShowingAnswer = true;
  wsmShowingKaisetsu = true;
  applyWsTabVisibility();
  updateWsTabUI();
  document.getElementById("wsm-pages").scrollTop = 0;
}
// 解説の印刷: B4横・2段組（別紙と同じ紙）。画面の読みやすさ（カード単位・余白）を保ち、カードは段の途中で割らない
async function printWsKaisetsu() {
  const url = wsKaisetsuURL();
  if (!url) return;
  if (!_kaisetsuCache[url]) await loadWsKaisetsu();
  const html = _kaisetsuCache[url];
  if (!html) { alert("解説がまだ読み込めていません"); return; }
  const ov = document.getElementById("print-overlay");
  const body = document.getElementById("print-overlay-body");
  if (!ov || !body) return;
  _resetPrintOverlay();
  // ★2026-09-20 上の問題選択（全問以外）なら対象の小問のカードだけ残す（大問見出し・全体像・まとめは残す）
  let printHTML = html, sub = "";
  if (wsmFilteredIds && window.KaisetsuFilter) {
    const r = KaisetsuFilter.filterHTML(html, wsKaisetsuQuestions(), wsmFilteredIds);
    if (r.kept === 0) { alert("いまの問題選択に対象の解説はありません（「全ての問題」に戻すか、別の選択にしてください）"); return; }
    printHTML = r.html;
    sub = `${WS_MODE_SHORT[wsmFilter] || wsmFilter}の解説（${r.kept} / ${r.total} 問）`;
  }
  const title = `${currentUnit.id} ${currentUnit.title || ""} 解説`;
  // ★2026-12-26 ユーザー指摘「印刷がB4横前提になっている。A4でもB4でも縦を前提にしたい」→ 総仕上げ問題（大問の箱 .daimon が無く1段で流れる図つきカード）は縦向き・カードは途中で割らない
  const tate = !!(currentCategory && currentCategory.id === "soshiage");
  body.innerHTML = `<div class="kp${tate ? " kp-tate" : ""}"><div class="kp-title">${title}</div>${sub ? `<div class="kp-sub">${sub}</div>` : ""}<div class="kaisetsu kaisetsu-print">${printHTML}</div></div>`;
  let style = document.getElementById("dynamic-print-page");
  if (!style) { style = document.createElement("style"); style.id = "dynamic-print-page"; document.head.appendChild(style); }
  style.textContent = tate ? `@page { size: portrait; margin: 10mm; }` : `@page { size: B4 landscape; margin: 12mm 12mm 12mm 12mm; }`;
  requestAnimationFrame(() => { try { window.print(); } catch (e) { console.warn("print err", e); } });
}

// 指定ページ(idx)の対象問題を短い1行テキストに。
// 同じ大問はまとめて "X2-(1),(2),(3)" と省略。複数大問は "　/　" 区切り。
// 対象バナーの小問ラベル: 親番号(group)を落とさず、同じgroupの小問はまとめる
//   例: (2),(5),(6)①②,(9)  /  (1)1・2・3 / (7)あ・い（囲み文字以外は「・」区切りで誤読防止）
function wsTargetLabels(subs) {
  const runs = [];
  subs.forEach(q => {
    const g = q.group || "";
    const s = (g && q.label.startsWith(g)) ? q.label.slice(g.length) : q.label;
    const last = runs[runs.length - 1];
    if (g && last && last.g === g) last.items.push(s);
    else runs.push({ g, items: [s] });
  });
  return runs.map(r => {
    if (!r.g) return r.items.join(",");
    const compact = r.items.every(s => /^[\u2460-\u24FF\u3251-\u32BF]$/.test(s));   // ①②…㊿ の囲み文字だけ詰める
    return r.g + r.items.join(compact ? "" : "・");
  }).join(",");
}

function wsTargetTextForPage(idx, idsSet) {
  if (!idsSet) return "";
  const parts = [];
  wsmBlock().daimons.forEach(dm => {
    if (dm.qpage !== idx) return;
    const subs = dm.questions.filter(q => idsSet.has(q.id));
    if (!subs.length) return;
    parts.push(dm.id === "問" ? `問${wsTargetLabels(subs)}` : `${dm.id}-${wsTargetLabels(subs)}`);
  });
  return parts.length ? "対象 " + parts.join("　/　") : "";
}

// ★2026-09-23 対象小問の「解答らん」を赤枠で囲む（デイリーサピックス daily-check の xyz＝確認・発展のみ）。
//   位置は seigohyo_map.json（regionToSub: "{pageId}-{regionIdx}" → 小問id）と quiz-data.pages[].regions（px）から。
//   位置データが無いブロック（DS・DC・CP+・記述・SS特訓・Weekly など）は従来どおり上のバナーだけ（誤った場所を囲まない）。
let _subRectsCache = {};
function wsSubRectsKey() {
  return currentCategory && currentUnit ? `${currentCategory.id}/${currentUnit.id}/${wsmBlockKey}` : "";
}
async function loadWsSubRects() {
  const key = wsSubRectsKey();
  if (!key || !currentCategory || !currentUnit) return null;
  if (key in _subRectsCache) return _subRectsCache[key];
  _subRectsCache[key] = null;
  const rects = {};
  const xyz = quizData && quizData[wsmBlockKey];
  const unitPath = `categories/${currentCategory.id}/units/${currentUnit.id}`;
  // (1) 解答らんの赤枠（デイリーサピックス daily-check の xyz＝確認・発展のみ・seigohyo_map.json）
  if (wsmBlockKey === "xyz" && currentCategory.id === "daily-check" && xyz) {
    try {
      const res = await fetch(`${unitPath}/seigohyo_map.json`, { cache: "no-cache" });
      const m = res.ok ? await res.json() : null;
      if (m && m.regionToSub) {
        // 問題ページの添字 ← ページid（ファイル名 page_08_qmasked.jpg の 08）
        const idxOfPage = {};
        (xyz.questionPages || []).forEach((f, i) => { const mm = /page_(\d+)/.exec(f || ""); if (mm) idxOfPage[parseInt(mm[1], 10)] = i; });
        const pageById = {};
        (quizData.pages || []).forEach(p => { pageById[p.id] = p; });
        for (const [rk, sub] of Object.entries(m.regionToSub)) {
          const mm = /^(\d+)-(\d+)$/.exec(rk);
          if (!mm) continue;
          const pid = parseInt(mm[1], 10), ri = parseInt(mm[2], 10);
          const pg = pageById[pid], qi = idxOfPage[pid];
          if (!pg || qi == null || !pg.regions || !pg.regions[ri]) continue;
          const r = pg.regions[ri];
          (rects[sub] = rects[sub] || []).push({ qpage: qi, x: r.x, y: r.y, w: r.w, h: r.h, W: pg.width, H: pg.height });
        }
      }
    } catch (e) { console.warn("seigohyo_map 読み込み失敗", e); }
  }
  // (2) ★2026-09-24 小問ラベル「(1)」「①」の位置に赤い丸（qpos.json＝scripts/daily_print/detect_qpos.py が OCR で作る。
  //     SS特訓・Weekly など位置データが無かった教材。番号列が読み順でそろった大問だけ入っている。
  //     小問の位置が無く大問見出し（X1 等）だけあるときは見出しに丸＝算数の「大問の番号」と同じ）
  try {
    // ★2026-12-12 ブロック別の qpos_{block}.json（知識の確認テスト chishiki20・コアプラス確認テスト cptest・記述の総復習 kijutsu など。
    //   detect_qpos.py --per-block・社会v2／印刷束と同じ探し方）があればそれを優先
    let res = wsmBlockKey && wsmBlockKey !== "xyz" ? await fetch(`${unitPath}/qpos_${wsmBlockKey}.json`, { cache: "no-cache" }) : null;
    if (!res || !res.ok) res = await fetch(`${unitPath}/qpos.json`, { cache: "no-cache" });
    if (res.ok && xyz) {
      const j = await res.json();
      if (j && j.subs && (j.block || "xyz") === wsmBlockKey) {
        const pageWH = {};
        (j.pages || []).forEach(p => { pageWH[p.i] = p; });
        (xyz.daimons || []).forEach(dm => (dm.questions || []).forEach(q => {
          if (rects[q.id]) return;   // 解答らんの枠がある小問はそのまま
          const s = j.subs[q.id];
          const p = s || (j.daimons && j.daimons[String(dm.id)]);
          const list = [];
          if (p) {
            const wh = pageWH[p.page] || {};
            // ★2026-10-03 コアプラス: 記号の丸は番号のすぐ右で詰まっているので左にずらさない（shift:0）
            list.push({ qpage: p.page, ring: true, sub: !!s, shift: j.answerSame ? 0 : undefined, cx: p.x, cy: p.y, W: wh.W || 1000, H: wh.H || 700 });
          }
          // ★2026-10-03 本文側の問題番号（☒ 235・qpos.dmq）: その問のどれかが対象なら番号にも丸（コアプラス）
          const dq = j.dmq && j.dmq[String(dm.id)];
          if (dq) {
            const wh = pageWH[dq.page] || {};
            list.push({ qpage: dq.page, ring: true, sub: false, dmKey: String(dm.id), cx: dq.x, cy: dq.y, W: wh.W || 1000, H: wh.H || 700 });
          }
          if (list.length) rects[q.id] = list;
        }));
        if (j.answerSame) Object.defineProperty(rects, "__answerSame", { value: true, enumerable: false });
        if (j.answerMap) Object.defineProperty(rects, "__answerMap", { value: j.answerMap, enumerable: false });   // ★2026-10-04 解答ページ添字→同じ紙面の問題ページ添字（qpos_answer_map.py）
        // ★2026-10-04 解答ページ自体を OCR した位置（qpos.answer・detect_qpos.py）: 解答冊子は問題と紙面が違うので、こちらを優先する
        if (j.answer && j.answer.subs) {
          const arects = {}, apWH = {};
          (j.answer.pages || []).forEach(p => { apWH[p.i] = p; });
          (xyz.daimons || []).forEach(dm => (dm.questions || []).forEach(q => {
            const s = j.answer.subs[q.id];
            const p = s || (j.answer.daimons && j.answer.daimons[String(dm.id)]);
            if (!p) return;
            const wh = apWH[p.page] || {};
            arects[q.id] = [{ qpage: p.page, ring: true, sub: !!s, shift: 0, cx: p.x, cy: p.y, W: wh.W || 1000, H: wh.H || 700 }];
          }));
          if (Object.keys(arects).length) Object.defineProperty(rects, "__a", { value: arects, enumerable: false });
        }
      }
    }
  } catch (e) { console.warn("qpos 読み込み失敗", e); }
  _subRectsCache[key] = Object.keys(rects).length ? rects : null;
  return _subRectsCache[key];
}
// ★2026-10-04 解答ページの添字 → 同じ紙面の問題ページの添字（daily-check 確認・発展: page_08_answer.jpg ↔ page_08_qmasked.jpg）。
//   見つからなければ null（解答が別の紙面＝DC/CP+/記述/解いた用紙など）
function wsAnswerToQuestionIdx(aIdx) {
  const xyz = wsmBlock();
  if (!xyz) return null;
  const af = (xyz.answerPages || [])[aIdx] || "";
  const m = /page_(\d+)_answer\.jpg$/.exec(af);
  if (!m) return null;
  const qi = (xyz.questionPages || []).findIndex(f => new RegExp(`page_${m[1]}_qmasked\\.jpg$`).test(f || ""));
  return qi >= 0 ? qi : null;
}
function wsTargetRectsForPage(idx, idsSet, pt) {
  const rects = _subRectsCache[wsSubRectsKey()];
  if (!rects || !idsSet) return [];
  if (pt === "a" && rects.__a) {   // ★2026-10-04 解答ページ自体の位置（qpos.answer）があればそれを使う
    const out = [];
    idsSet.forEach(id => (rects.__a[id] || []).forEach(r => { if (r.qpage === idx) out.push(r); }));
    return out;
  }
  if (pt === "a" && !rects.__answerSame) {
    // ★2026-10-04 解答ページにも印（青）: 問題と同じ紙面の解答ページ（確認・発展の page_NN_answer）だけ。別紙面なら何も描かない
    const m = rects.__answerMap;
    const qi = (m && m[String(idx)] != null) ? m[String(idx)] : wsAnswerToQuestionIdx(idx);
    if (qi == null) return [];
    idx = qi;
  }
  const out = [], seen = new Set();
  idsSet.forEach(id => (rects[id] || []).forEach(r => {
    if (r.qpage !== idx) return;
    if (r.dmKey) { const k = "dm:" + r.dmKey; if (seen.has(k)) return; seen.add(k); }   // 同じ問の番号の丸は1つだけ
    out.push(r);
  }));
  return out;
}
function updateWsTargetBoxes() {
  document.querySelectorAll('#wsm-pages .wsm-tboxes').forEach(layer => {
    const idx = parseInt(layer.dataset.idx);
    const pt = layer.dataset.pt || "q";
    const rs = wsTargetRectsForPage(idx, wsmFilteredIds, pt);
    const cls = pt === "a" ? " wsm-tring-a" : "";   // 解答ページは青（赤い下敷きで隠しても見える）
    layer.innerHTML = rs.map(r => {
      if (r.ring) {   // 小問ラベルの赤丸（小問=少し左・少し小さめ／大問見出し=そのまま。算数 drawTargetRings と同じ寸法）
        // ★2026-10-04 丸の中心はラベルの中心のまま（左に W×0.6% 寄せるのは算数だけ。理社は「(1)」が丸の右に寄って見えた＝ユーザー指摘）
        const sh = r.shift != null ? r.shift : 0;
        const w = 0.033 * (r.sub ? 0.92 : 1.15), h = 0.033 * r.W / r.H, cx = r.cx - sh;
        return `<span class="wsm-tring${cls}" style="left:${((cx - w / 2) * 100).toFixed(2)}%;top:${((r.cy - h / 2) * 100).toFixed(2)}%;width:${(w * 100).toFixed(2)}%;height:${(h * 100).toFixed(2)}%"></span>`;
      }
      const pad = Math.max(6, r.h * 0.12);
      const l = ((r.x - pad) / r.W * 100).toFixed(2), t = ((r.y - pad) / r.H * 100).toFixed(2);
      const w = ((r.w + pad * 2) / r.W * 100).toFixed(2), h = ((r.h + pad * 2) / r.H * 100).toFixed(2);
      return `<span class="wsm-tbox${pt === "a" ? " wsm-tbox-a" : ""}" style="left:${l}%;top:${t}%;width:${w}%;height:${h}%"></span>`;   // 解答ページは青
    }).join("");
  });
}
// 印刷用: 対象小問の解答らんの赤枠を canvas に焼き込む
function drawWsTargetBoxes(ctx, idx, idsSet, W, H, pt) {
  const rs = wsTargetRectsForPage(idx, idsSet, pt || "q");
  if (!rs.length) return;
  ctx.save();
  ctx.strokeStyle = pt === "a" ? "#0a5fd6" : "#ff3b30";   // 解答ページは青（赤い下敷き対策）
  ctx.lineWidth = Math.max(6, Math.round(W * 0.0022));
  rs.forEach(r => {
    if (r.ring) {
      const rr = Math.max(9, W * 0.0165);
      const sh = r.shift != null ? r.shift : 0;   // ★2026-10-04 左寄せ廃止（理社）
      ctx.beginPath();
      ctx.ellipse((r.cx - sh) * W, r.cy * H, rr * (r.sub ? 0.92 : 1.15), rr, 0, 0, Math.PI * 2);
      ctx.stroke();
      return;
    }
    const sx = W / r.W, sy = H / r.H, pad = Math.max(6, r.h * 0.12);
    ctx.strokeRect((r.x - pad) * sx, (r.y - pad) * sy, (r.w + pad * 2) * sx, (r.h + pad * 2) * sy);
  });
  ctx.restore();
}

function updateWsTargetBanners() {
  document.querySelectorAll('#wsm-pages .wsm-page[data-pt="q"]').forEach(pageEl => {
    const idx = parseInt(pageEl.dataset.idx);
    const banner = pageEl.querySelector(".wsm-target-banner");
    if (!banner) return;
    const txt = wsTargetTextForPage(idx, wsmFilteredIds);
    if (txt) { banner.textContent = txt; banner.style.display = ""; }
    else { banner.style.display = "none"; banner.textContent = ""; }
  });
  updateWsTargetBoxes();
}

function applyWsTabVisibility() {
  const showA = wsmShowingAnswer && !wsmShowingKaisetsu, showQ = !wsmShowingAnswer && !wsmShowingKaisetsu;
  document.querySelectorAll('#wsm-pages .wsm-page[data-pt="q"]').forEach(e => e.style.display = showQ ? "" : "none");
  document.querySelectorAll('#wsm-pages .wsm-page[data-pt="a"]').forEach(e => e.style.display = showA ? "" : "none");
  document.querySelectorAll('#wsm-pages .wsm-spread[data-pt="q"]').forEach(e => e.style.display = showQ ? "flex" : "none");
  document.querySelectorAll('#wsm-pages .wsm-spread[data-pt="a"]').forEach(e => e.style.display = showA ? "flex" : "none");
  document.querySelectorAll('#wsm-pages .wsm-page[data-pt="k"]').forEach(e => e.style.display = wsmShowingKaisetsu ? "" : "none");
}

function updateWsTabUI() {
  document.getElementById("wsm-tab-q").classList.toggle("active", !wsmShowingAnswer && !wsmShowingKaisetsu);
  document.getElementById("wsm-tab-a").classList.toggle("active", wsmShowingAnswer && !wsmShowingKaisetsu);
  const tk = document.getElementById("wsm-tab-k");
  if (tk) {
    tk.style.display = (wsmBlock() && wsmBlock().kaisetsu) ? "" : "none";
    tk.classList.toggle("active", wsmShowingKaisetsu);
  }
}

function setWsTab(showAnswer) {
  if (wsmShowingAnswer === showAnswer && !wsmShowingKaisetsu) return;
  wsmShowingAnswer = showAnswer;
  wsmShowingKaisetsu = false;
  applyWsTabVisibility();
  updateWsTabUI();
  document.getElementById("wsm-pages").scrollTop = 0;
}

// 対象問題テキストを赤文字でページ上部に焼き込む（印刷用）。必ず1行（収まらなければ縮小）。
function drawWsTargetText(ctx, text, W, H) {
  if (!text) return;
  let fontSize = Math.round(W * 0.012);
  const minFont = Math.round(W * 0.007);
  const maxTextW = W * 0.94;
  ctx.font = `bold ${fontSize}px sans-serif`;
  while (ctx.measureText(text).width > maxTextW && fontSize > minFont) {
    fontSize -= 2;
    ctx.font = `bold ${fontSize}px sans-serif`;
  }
  const padding = fontSize * 0.45;
  const boxH = fontSize * 1.25 + padding * 2;
  const boxW = Math.min(W * 0.96, ctx.measureText(text).width + padding * 2);
  const x = W * 0.02, y = H * 0.006;
  ctx.fillStyle = "rgba(255,255,255,0.92)";
  ctx.fillRect(x, y, boxW, boxH);
  ctx.strokeStyle = "#ff3b30"; ctx.lineWidth = 2;
  ctx.strokeRect(x, y, boxW, boxH);
  ctx.fillStyle = "#ff3b30"; ctx.textBaseline = "top";
  ctx.fillText(text, x + padding, y + padding);
}

// 見開き(2-up)用: 2ページを1枚のB4横キャンバスに合成
// ★2026-09-18 見開きの組（どのページを1枚に並べるか）。既定は先頭から2ページずつ。
//   ブロックに spreadGroups: {q:[[0,1],[2]], a:[[0,1],[2],[3,4],[5]]} があればそれに従う
//   （コアプラス+確認テスト: L・M は B4横1枚に左右、H面は元々 B4横1枚なので単独）
function wsSpreadGroups(xyz, pt) {
  const files = pt === "q" ? xyz.questionPages : xyz.answerPages;
  const g = xyz.spreadGroups && xyz.spreadGroups[pt];
  if (Array.isArray(g) && g.length) return g.map(a => a.filter(i => i >= 0 && i < files.length)).filter(a => a.length);
  const out = [];
  for (let i = 0; i < files.length; i += 2) out.push(i + 1 < files.length ? [i, i + 1] : [i]);
  return out;
}

async function composeSpreadDataURLs(files, base, perPageDraw, groups) {
  const urls = [];
  const explicit = Array.isArray(groups);
  if (!explicit) { groups = []; for (let i = 0; i < files.length; i += 2) groups.push(i + 1 < files.length ? [i, i + 1] : [i]); }
  for (const grp of groups) {
    const i = grp[0];
    let img1, img2 = null;
    try { img1 = await loadImage(base + files[i]); } catch (e) { continue; }
    if (grp.length > 1) {
      try { img2 = await loadImage(base + files[grp[1]]); } catch (e) { img2 = null; }
    }
    // 組を明示したブロックは、元の1枚の紙面を左右に切り分けた画像なので、すき間なしで元どおりにつなぐ
    const gap = explicit ? 0 : Math.round(img1.width * 0.015);
    // 組を明示した単独ページ（元々B4横1枚の紙面など）は、右半分を空けずにそのまま1枚にする
    const W = (explicit && grp.length === 1) ? img1.width : img1.width + gap + (img2 ? img2.width : img1.width);
    const H = Math.max(img1.height, img2 ? img2.height : 0);
    const cc = document.createElement("canvas");
    cc.width = W; cc.height = H;
    const ctx = cc.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, H);
    ctx.drawImage(img1, 0, 0);
    if (perPageDraw) { ctx.save(); perPageDraw(ctx, i, img1.width, img1.height); ctx.restore(); }
    if (img2) {
      ctx.save(); ctx.translate(img1.width + gap, 0);
      ctx.drawImage(img2, 0, 0);
      if (perPageDraw) perPageDraw(ctx, grp[1], img2.width, img2.height);
      ctx.restore();
    }
    urls.push(cc.toDataURL("image/jpeg", 0.9));
  }
  return urls;
}

// ★2026-10-02 ユーザー要望: コアプラスは B4 横の見開き印刷だと字が小さい → 印刷だけ 1ページずつ A4 縦にする
//   （画面の見開き表示はそのまま。縦長の画像は _setPrintPageGeometry が A4 縦にする）
function wsmPrintAsSpread(xyz) {
  return !!(xyz && xyz.spread) && !(currentCategory && currentCategory.id === "coreplus");
}
// ★2026-10-30 ユーザー指摘「理科コアプラスを B4 縦で印刷しても A4 サイズにしかならない」（社会v2は 2026-10-19 に同じ修正済み）
//   原因: 1ページ印刷の高さ上限が A4 縦(285mm)固定で、用紙を B4 にしても画像が A4 の高さで止まっていた。
//   → コアプラスの1ページ印刷は B4 縦（@page B4 portrait・高さ上限 350mm）。ページ画像は縦横比 1.41＝B4 と同じなので
//     余白 5mm でちょうど紙いっぱいになる（A4 に印刷しても幅 100% で収まる）。
function wsmSinglePagePaper() {
  return (currentCategory && currentCategory.id === "coreplus") ? "B4 portrait" : undefined;
}

// ★2026-12-31 白紙の解答用紙（ブロックの answerSheet: ["xyz_sheet_01.jpg",…]）を、問題印刷の後ろに付ける
//   （Weekly SapiX WS-02／03＝スキャンに X・Y・Z の解答用紙が無い回のため新しく組んだもの。A4縦の用紙を90°右に回した横向きの画像＝
//     問題ページと同じ横の紙にいっぱいに出る・紙を回して使う。解答の印刷には付けない＝算数DCと同じ決まり）
async function wsAnswerSheetDataURLs(xyz, base) {
  const out = [];
  for (const f of (xyz && Array.isArray(xyz.answerSheet) ? xyz.answerSheet : [])) {
    let img;
    try { img = await loadImage(base + f); } catch (e) { continue; }
    const cc = document.createElement("canvas");
    cc.width = img.width; cc.height = img.height;
    const ctx = cc.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, cc.width, cc.height);
    ctx.drawImage(img, 0, 0);
    out.push(cc.toDataURL("image/jpeg", 0.92));
  }
  return out;
}

// モード別に問題ページを印刷（対象小問を赤文字で焼き込む）
async function printWsMode(mode) {
  commitXyz();
  const xyz = wsmBlock();
  if (!xyz) return;
  const ids = computeWsFilterIds(mode);
  const base = unitImagesBase();
  if (ids) await loadWsSubRects();
  if (wsmPrintAsSpread(xyz)) {
    const urls = await composeSpreadDataURLs(xyz.questionPages, base, (ctx, idx, W2, H2) => {
      if (ids) drawWsTargetText(ctx, wsTargetTextForPage(idx, ids), W2, H2);
    }, xyz.spreadGroups ? wsSpreadGroups(xyz, "q") : undefined);
    if (urls.length === 0) { alert("画像の読み込みに失敗しました"); return; }
    _openPrintOverlay(`${currentUnit.id} ${wsmLabel()}（${WS_MODE_LABELS[mode]}）`, urls.concat(await wsAnswerSheetDataURLs(xyz, base)));
    return;
  }
  const dataURLs = [];
  for (let i = 0; i < xyz.questionPages.length; i++) {
    if (!Soshiage.pageNeeded(xyz, i, ids)) continue;   // 総仕上げ問題: 対象の問があるページだけ
    let img;
    try { img = await loadImage(base + xyz.questionPages[i]); } catch (e) { continue; }
    const cc = document.createElement("canvas");
    cc.width = img.width; cc.height = img.height;
    const ctx = cc.getContext("2d");
    ctx.drawImage(img, 0, 0);
    if (ids) { drawWsTargetText(ctx, wsTargetTextForPage(i, ids), cc.width, cc.height); drawWsTargetBoxes(ctx, i, ids, cc.width, cc.height); }
    dataURLs.push(cc.toDataURL("image/jpeg", 0.92));
  }
  if (dataURLs.length === 0) { alert("画像の読み込みに失敗しました"); return; }
  _openPrintOverlay(`${currentUnit.id} ${wsmLabel()}（${WS_MODE_LABELS[mode]}）`, dataURLs.concat(await wsAnswerSheetDataURLs(xyz, base)), wsmSinglePagePaper());
}

// 問題画面ヘッダーの印刷: 表示中タブを印刷（問題タブは現フィルタの赤文字付き）
async function wsmPrint() {
  commitXyz();
  const xyz = wsmBlock();
  if (!xyz) return;
  if (wsmShowingKaisetsu) { return printWsKaisetsu(); }   // ★2026-09-20 解説タブ中の右上「印刷」＝解説（対象の問だけ）
  if (!wsmShowingAnswer) { return printWsMode(wsmFilter || "all"); }
  const base = unitImagesBase();
  // ★2026-10-03 解答の印刷にも対象の印（青丸）。問題と同じ紙面の教材（コアプラス）だけ付く
  const ids = wsmFilter && wsmFilter !== "all" ? computeWsFilterIds(wsmFilter) : null;
  if (ids) await loadWsSubRects();
  // ★2026-11-16 表紙（○△×）を解答の1枚目に。用紙は先頭画像で決まるので、横長の紙に合わせて白地で置く（1ページ印刷が縦の教材はそのまま）
  const coverURLs = await wsmCoverPrintDataURLs(xyz, !wsmSinglePagePaper());
  if (wsmPrintAsSpread(xyz)) {
    const urls = await composeSpreadDataURLs(xyz.answerPages, base, null, xyz.spreadGroups ? wsSpreadGroups(xyz, "a") : undefined);
    if (urls.length === 0) { alert("画像の読み込みに失敗しました"); return; }
    _openPrintOverlay(`${currentUnit.id} ${wsmLabel()} 解答`, coverURLs.concat(urls));
    return;
  }
  const dataURLs = coverURLs.slice();
  for (let i = 0; i < xyz.answerPages.length; i++) {
    let img;
    try { img = await loadImage(base + xyz.answerPages[i]); } catch (e) { continue; }
    const cc = document.createElement("canvas");
    cc.width = img.width; cc.height = img.height;
    const ctx = cc.getContext("2d");
    ctx.drawImage(img, 0, 0);
    if (ids) drawWsTargetBoxes(ctx, i, ids, cc.width, cc.height, "a");
    dataURLs.push(cc.toDataURL("image/jpeg", 0.92));
  }
  if (dataURLs.length === 0) { alert("画像の読み込みに失敗しました"); return; }
  _openPrintOverlay(`${currentUnit.id} ${wsmLabel()} 解答`, dataURLs, wsmSinglePagePaper());
}

// ==============================
// 閲覧モード
// ==============================
let readingDirect = false; // 単元詳細のカードから直接閲覧に入った（戻るは単元詳細へ）
function startReading(section, direct) {
  readingPages = getSectionPages(section);
  if (readingPages.length === 0) return;
  currentReadingSection = section;
  currentSection = section;   // 全ページ印刷（bulkPrint）用
  readingDirect = !!direct;
  readingIndex = 0;
  showScreen("screen-reading");
  renderReading();
}

function renderReading() {
  const page = readingPages[readingIndex];
  document.getElementById("reading-title").textContent =
    `${sectionDisplayLabel(currentReadingSection)} (${currentUnit.id} ${currentUnit.title})`;
  document.getElementById("reading-page-info").textContent = page.label || `p${page.id}`;
  document.getElementById("reading-indicator").textContent =
    `${readingIndex + 1} / ${readingPages.length}`;
  document.getElementById("btn-reading-prev").disabled = readingIndex === 0;
  document.getElementById("btn-reading-next").disabled = readingIndex === readingPages.length - 1;
  const img = document.getElementById("reading-image");
  img.src = unitImagesBase() + page.image;
  const hasExpl = Array.isArray(page.explanationImages) && page.explanationImages.length > 0;
  document.getElementById("btn-explain-reading").classList.toggle("hidden", !hasExpl);
}

function openExplanationReading() {
  const page = readingPages[readingIndex];
  if (!page || !Array.isArray(page.explanationImages) || page.explanationImages.length === 0) return;
  explainImages = page.explanationImages;
  explainIndex = 0;
  document.getElementById("explain-overlay").classList.remove("hidden");
  renderExplanation();
}

// ==============================
// クイズモード
// ==============================
function isTargetForMode(pageId, regionIdx, mode) {
  if (mode === "all") return true;
  const acc = getAccuracy(currentUnit.id, pageId, regionIdx);
  if (mode === "continue" || mode === "unanswered") return acc === null;
  if (mode === "below50") return acc !== null && acc < 0.5;
  if (mode === "below50u") return acc === null || acc < 0.5;
  if (mode === "below67") return acc !== null && acc < 0.66;
  return true;
}

function isTargetRegion(pageId, regionIdx) {
  return isTargetForMode(pageId, regionIdx, currentMode);
}

function startWithMode(mode) {
  if (mode === "reading") {
    startReading(currentSection);
    return;
  }
  currentMode = mode;
  // currentSection の pages のうち regions があるもの
  const allPages = getSectionPages(currentSection).filter(p => p.regions.length > 0);
  if (allPages.length === 0) return;
  if (mode === "all") {
    activePages = allPages; sessionResults = {}; startQuiz(0);
  } else if (mode === "continue") {
    activePages = allPages; sessionResults = {};
    let foundPage = 0, foundRegion = 0, found = false;
    for (let pi = 0; pi < activePages.length && !found; pi++) {
      for (let ri = 0; ri < activePages[pi].regions.length; ri++) {
        if (getAccuracy(currentUnit.id, activePages[pi].id, ri) === null) {
          foundPage = pi; foundRegion = ri; found = true; break;
        }
      }
    }
    currentRegionIndex = foundRegion;
    startQuiz(foundPage);
  } else {
    // unanswered / below50 / below50u / below67: 対象regionを1つ以上持つページ
    activePages = allPages.filter(p =>
      p.regions.some((_, ri) => isTargetForMode(p.id, ri, mode)));
    sessionResults = {};
    if (activePages.length > 0) startQuiz(0);
  }
}

let quizDirect = false; // 単元詳細のカードから直接クイズに入った（戻るは単元詳細へ）
const QUIZ_MODE_SHORT = { all: "全ての問題", below50: "正答率50%未満", below50u: "50%未満＆未解答", below67: "正答率66%未満", unanswered: "未解答問題" };
function quizModeCounts() {
  const pages = getSectionPages(currentSection).filter(p => p.regions.length > 0);
  const c = { all: 0, below50: 0, below50u: 0, below67: 0, unanswered: 0 };
  pages.forEach(p => p.regions.forEach((_, ri) => {
    c.all++;
    const acc = getAccuracy(currentUnit.id, p.id, ri);
    if (acc === null) c.unanswered++;
    if (acc !== null && acc < 0.5) c.below50++;
    if (acc === null || acc < 0.5) c.below50u++;
    if (acc !== null && acc < 0.66) c.below67++;
  }));
  return c;
}
function updateQuizModeBar() {
  const bar = document.getElementById("quiz-modebar");
  if (!bar) return;
  const c = quizModeCounts();
  bar.querySelectorAll("[data-quiz-mode]").forEach(btn => {
    const m = btn.dataset.quizMode;
    btn.textContent = `${QUIZ_MODE_SHORT[m]} (${c[m]})`;
    btn.classList.toggle("active", m === currentMode);
    btn.disabled = c[m] === 0 && m !== "all";
  });
}
function setQuizMode(mode) {
  commitAllPending();
  answerRevealed = false;
  currentRegionIndex = 0;
  startWithMode(mode);
}

function startQuiz(pageIdx) {
  currentPageIndex = pageIdx;
  if (currentRegionIndex === undefined || currentRegionIndex === 0) {
    currentRegionIndex = findFirstUnansweredInSession(activePages[pageIdx]);
  }
  answerRevealed = false;
  showScreen("screen-quiz");
  updateQuizModeBar();
  renderQuiz();
}

function isAnswered(key) {
  return sessionResults[key] || pendingAnswers[key];
}

function findFirstUnansweredInSession(page) {
  for (let i = 0; i < page.regions.length; i++) {
    if (!isAnswered(`${page.id}-${i}`) && isTargetRegion(page.id, i)) return i;
  }
  return 0;
}

function findNextUnansweredInSession(page, fromIndex) {
  for (let i = fromIndex + 1; i < page.regions.length; i++) {
    if (!isAnswered(`${page.id}-${i}`) && isTargetRegion(page.id, i)) return i;
  }
  for (let i = 0; i < fromIndex; i++) {
    if (!isAnswered(`${page.id}-${i}`) && isTargetRegion(page.id, i)) return i;
  }
  return -1;
}

async function renderQuiz() {
  const page = activePages[currentPageIndex];
  const canvas = document.getElementById("quiz-canvas");
  const ctx = canvas.getContext("2d");
  document.getElementById("quiz-title").textContent = getPageLabel(page);
  document.getElementById("quiz-page-info").textContent =
    `${currentRegionIndex + 1} / ${page.regions.length}問`;
  document.getElementById("page-indicator").textContent =
    `p${currentPageIndex + 1} / ${activePages.length}ページ`;
  document.getElementById("btn-prev-page").disabled = currentPageIndex === 0;
  document.getElementById("btn-next-page").disabled = currentPageIndex === activePages.length - 1;

  const targetCount = page.regions.filter((_, i) => isTargetRegion(page.id, i)).length;
  const answeredCount = page.regions.filter((_, i) =>
    isAnswered(`${page.id}-${i}`) && isTargetRegion(page.id, i)).length;
  document.getElementById("progress-fill").style.width =
    targetCount > 0 ? `${(answeredCount / targetCount) * 100}%` : "0%";

  const imgBase = unitImagesBase();
  const origImg = await loadImage(imgBase + page.image);
  const maskImg = await loadImage(imgBase + page.imageMasked);

  canvas.width = page.width;
  canvas.height = page.height;
  const wrapper = document.getElementById("canvas-wrapper");
  const scaleW = (wrapper.clientWidth - 8) / page.width;
  const scaleH = (wrapper.clientHeight - 8) / page.height;
  const scale = Math.min(scaleW, scaleH);
  canvas.style.width = Math.floor(page.width * scale) + "px";
  canvas.style.height = Math.floor(page.height * scale) + "px";

  ctx.drawImage(maskImg, 0, 0);

  page.regions.forEach((region, i) => {
    const key = `${page.id}-${i}`;
    const target = isTargetRegion(page.id, i);
    const committed = sessionResults[key];
    const pending = pendingAnswers[key];
    if (committed || pending || !target) {
      const pad = 4;
      const sx = Math.max(0, region.x - pad);
      const sy = Math.max(0, region.y - pad);
      const sw = Math.min(page.width - sx, region.w + pad * 2);
      const sh = Math.min(page.height - sy, region.h + pad * 2);
      ctx.drawImage(origImg, sx, sy, sw, sh, sx, sy, sw, sh);
      enhanceOrangeRegion(ctx, sx, sy, sw, sh);
      if (committed) drawResultMark(ctx, region, committed);
      else if (pending) drawPendingMark(ctx, region, pending);
    }
  });

  if (currentRegionIndex < page.regions.length) {
    const region = page.regions[currentRegionIndex];
    const key = `${page.id}-${currentRegionIndex}`;
    if (!isAnswered(key)) {
      const lw = markLineWidth(ctx);
      const pad = 6 + lw / 2;
      ctx.strokeStyle = "#e8a040";
      ctx.lineWidth = lw;
      ctx.strokeRect(region.x - pad, region.y - pad, region.w + pad * 2, region.h + pad * 2);
    }
  }

  updateControlVisibility();
}

// 画像は300DPI(横4000px超)で画面では約1/4に縮小されるため、線幅は画像幅に比例させる
function markLineWidth(ctx) {
  return Math.max(8, Math.round(ctx.canvas.width * 0.004));
}

function drawResultMark(ctx, region, result) {
  const lw = markLineWidth(ctx);
  const pad = 4 + lw / 2;
  ctx.strokeStyle = result === "correct" ? "rgba(52,199,89,0.85)" : "rgba(255,59,48,0.85)";
  ctx.lineWidth = lw;
  ctx.strokeRect(region.x - pad, region.y - pad, region.w + pad * 2, region.h + pad * 2);
}

function drawPendingMark(ctx, region, result) {
  const lw = markLineWidth(ctx);
  const pad = 4 + lw / 2;
  ctx.strokeStyle = result === "correct" ? "rgba(52,199,89,0.85)" : "rgba(255,59,48,0.85)";
  ctx.lineWidth = lw;
  ctx.setLineDash([lw * 2.5, lw * 1.5]);
  ctx.strokeRect(region.x - pad, region.y - pad, region.w + pad * 2, region.h + pad * 2);
  ctx.setLineDash([]);
}

function updateControlVisibility() {
  const page = activePages[currentPageIndex];
  const key = `${page.id}-${currentRegionIndex}`;
  const revealRow = document.getElementById("reveal-row");
  const judgeRow = document.getElementById("judge-row");
  revealRow.classList.add("hidden");
  judgeRow.classList.add("hidden");
  if (!isTargetRegion(page.id, currentRegionIndex)) revealRow.classList.remove("hidden");
  else if (pendingAnswers[key]) { judgeRow.classList.remove("hidden"); updatePendingVisual(); }
  else if (sessionResults[key]) revealRow.classList.remove("hidden");
  else if (answerRevealed) { judgeRow.classList.remove("hidden"); updatePendingVisual(); }
  else revealRow.classList.remove("hidden");

  // 解説ボタン: 当該ページに解説画像があれば両rowで表示
  const hasExpl = Array.isArray(page.explanationImages) && page.explanationImages.length > 0;
  document.getElementById("btn-explain-reveal").classList.toggle("hidden", !hasExpl);
  document.getElementById("btn-explain-judge").classList.toggle("hidden", !hasExpl);
}

// ==============================
// 解説オーバーレイ
// ==============================
let explainImages = [];
let explainIndex = 0;

function openExplanation() {
  const page = activePages[currentPageIndex];
  if (!page || !Array.isArray(page.explanationImages) || page.explanationImages.length === 0) return;
  explainImages = page.explanationImages;
  explainIndex = 0;
  document.getElementById("explain-overlay").classList.remove("hidden");
  renderExplanation();
}

function renderExplanation() {
  const base = unitImagesBase();
  const img = document.getElementById("explain-img");
  img.style.transform = "";
  img.src = base + explainImages[explainIndex];
  document.getElementById("explain-viewport").scrollTop = 0;
  const multi = explainImages.length > 1;
  document.getElementById("explain-nav").classList.toggle("hidden", !multi);
  document.getElementById("explain-indicator").textContent =
    multi ? `${explainIndex + 1} / ${explainImages.length}枚` : "";
  document.getElementById("explain-page-indicator").textContent =
    `${explainIndex + 1} / ${explainImages.length}`;
  document.getElementById("explain-prev").disabled = explainIndex === 0;
  document.getElementById("explain-next").disabled = explainIndex === explainImages.length - 1;
}

function closeExplanation() {
  document.getElementById("explain-overlay").classList.add("hidden");
}

function enhanceOrangeRegion(ctx, sx, sy, sw, sh) {
  const imageData = ctx.getImageData(sx, sy, sw, sh);
  const d = imageData.data;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i+1], b = d[i+2];
    if (r > g && g > b && (r - b) > 15) {
      d[i]   = Math.min(255, Math.round(r * 1.6 - (g + b) * 0.15));
      d[i+1] = Math.min(255, Math.round(g * 0.6));
      d[i+2] = Math.min(255, Math.round(b * 0.4));
    }
  }
  ctx.putImageData(imageData, sx, sy);
}

async function revealAnswer() {
  resetIdleTimer();
  const page = activePages[currentPageIndex];
  const region = page.regions[currentRegionIndex];
  const canvas = document.getElementById("quiz-canvas");
  const ctx = canvas.getContext("2d");
  const origImg = await loadImage(unitImagesBase() + page.image);
  const pad = 4;
  const sx = Math.max(0, region.x - pad);
  const sy = Math.max(0, region.y - pad);
  const sw = Math.min(page.width - sx, region.w + pad * 2);
  const sh = Math.min(page.height - sy, region.h + pad * 2);
  ctx.drawImage(origImg, sx, sy, sw, sh, sx, sy, sw, sh);
  enhanceOrangeRegion(ctx, sx, sy, sw, sh);
  const lw = markLineWidth(ctx);
  ctx.strokeStyle = "#e8a040";
  ctx.lineWidth = lw;
  ctx.strokeRect(sx - 2 - lw / 2, sy - 2 - lw / 2, sw + 4 + lw, sh + 4 + lw);
  answerRevealed = true;
  updateControlVisibility();
}

// 仮選択
function resetIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  if (Object.keys(pendingAnswers).length > 0)
    idleTimer = setTimeout(commitAllPending, IDLE_TIMEOUT);
}

function commitAllPending() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const keys = Object.keys(pendingAnswers);
  if (keys.length === 0) return;
  for (const key of keys) {
    const result = pendingAnswers[key];
    sessionResults[key] = result;
    const lastDash = key.lastIndexOf('-');
    const pageId = parseInt(key.substring(0, lastDash));
    const regionIndex = parseInt(key.substring(lastDash + 1));
    recordAnswer(currentUnit.id, pageId, regionIndex, result === "correct");
  }
  pendingAnswers = {};
  updatePendingVisual();
  renderQuiz();
}

function updatePendingVisual() {
  const page = activePages[currentPageIndex];
  const key = `${page.id}-${currentRegionIndex}`;
  const pending = pendingAnswers[key];
  const btnC = document.getElementById("btn-correct");
  const btnI = document.getElementById("btn-incorrect");
  if (pending) {
    const isCorrect = pending === "correct";
    btnC.classList.toggle("pending", isCorrect);
    btnI.classList.toggle("pending", !isCorrect);
    btnC.classList.toggle("pending-dim", !isCorrect);
    btnI.classList.toggle("pending-dim", isCorrect);
  } else {
    btnC.classList.remove("pending", "pending-dim");
    btnI.classList.remove("pending", "pending-dim");
  }
}

function judgeAnswer(isCorrect) {
  const page = activePages[currentPageIndex];
  const key = `${page.id}-${currentRegionIndex}`;
  pendingAnswers[key] = isCorrect ? "correct" : "wrong";
  updatePendingVisual();
  resetIdleTimer();
  answerRevealed = false;
  const nextIdx = findNextUnansweredInSession(page, currentRegionIndex);
  if (nextIdx !== -1) {
    currentRegionIndex = nextIdx;
    renderQuiz();
  } else {
    if (currentPageIndex < activePages.length - 1) {
      currentPageIndex++;
      currentRegionIndex = findFirstUnansweredInSession(activePages[currentPageIndex]);
      renderQuiz();
    } else {
      commitAllPending();
      showResults();
    }
  }
}

function showResults() {
  commitAllPending();
  let correct = 0, answered = 0;
  // 全アクティブページの集計
  activePages.forEach(page => {
    page.regions.forEach((_, i) => {
      if (!isTargetRegion(page.id, i)) return;
      const key = `${page.id}-${i}`;
      if (sessionResults[key]) {
        answered++;
        if (sessionResults[key] === "correct") correct++;
      }
    });
  });
  const percent = answered > 0 ? Math.round((correct / answered) * 100) : 0;
  document.getElementById("score-correct").textContent = correct;
  document.getElementById("score-total").textContent = answered;
  document.getElementById("score-percent").textContent = percent + "%";
  let emoji = "📚";
  if (percent === 100) emoji = "🎉";
  else if (percent >= 80) emoji = "👍";
  else if (percent >= 50) emoji = "💪";
  document.getElementById("score-emoji").textContent = emoji;
  const hasWrong = activePages.some(p => p.regions.some((_, i) =>
    sessionResults[`${p.id}-${i}`] === "wrong" && isTargetRegion(p.id, i)));
  document.getElementById("btn-retry-wrong").disabled = !hasWrong;
  showScreen("screen-results");
}

// 印刷
// ★半ページ（見開きの左右分割で保存されているポイントチェック/デイリーステップ等）は、
//   隣の半ページと合わせて B4 見開き1枚で印刷する（2026-08-23 ユーザー要望）。
//   同じ種別の半ページ列の中で偶数番目=左・奇数番目=右とみなす（元スキャンの分割順）。
function _findSpreadPartner(page) {
  if (!quizData || !quizData.pages || !page || !page.width) return null;
  const maxW = Math.max(...quizData.pages.map(p => p.width || 0));
  if (!(page.width < 0.6 * maxW)) return null;
  const key = p => (p.type || "") + "|" + ((p.containsSections || []).join(","));
  const col = quizData.pages.filter(p => p.width && p.width < 0.6 * maxW && key(p) === key(page));
  const idx = col.findIndex(p => p.id === page.id);
  if (idx < 0) return null;
  const partner = (idx % 2 === 0) ? col[idx + 1] : col[idx - 1];
  if (!partner) return null;
  return (idx % 2 === 0) ? { left: page, right: partner } : { left: partner, right: page };
}

async function printCurrentPage() {
  if (!activePages || activePages.length === 0) return;
  const page = activePages[currentPageIndex];
  if (!page) return;
  const isFiltered = ["below50", "below50u", "below67"].includes(currentMode);
  const pair = _findSpreadPartner(page);
  if (pair) {
    // 見開き2-up: 左右それぞれ（フィルタ印刷なら対象強調）を横連結して B4 横1枚に
    let imgs;
    try {
      imgs = [];
      for (const pg of [pair.left, pair.right]) {
        const o = unitImagesBase() + pg.image, m = unitImagesBase() + pg.imageMasked;
        imgs.push(isFiltered ? await renderFilteredPrintCanvas(pg, o, m) : await loadImage(m));
      }
    } catch (e) { alert("画像の読み込みに失敗しました"); return; }
    const h = Math.max(imgs[0].height, imgs[1].height);
    const cc = document.createElement("canvas");
    cc.width = imgs[0].width + imgs[1].width; cc.height = h;
    const ctx = cc.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, cc.width, cc.height);
    ctx.drawImage(imgs[0], 0, 0); ctx.drawImage(imgs[1], imgs[0].width, 0);
    openPrintIframe(`${currentUnit.title} - ${getPageLabel(pair.left)}/${getPageLabel(pair.right)}`, "B4 landscape", cc.toDataURL("image/jpeg", 0.92));
    return;
  }
  const origPath = unitImagesBase() + page.image;
  const maskPath = unitImagesBase() + page.imageMasked;
  let baseImage;
  try {
    baseImage = isFiltered
      ? await renderFilteredPrintCanvas(page, origPath, maskPath)
      : await loadImage(maskPath);
  } catch (e) { alert("画像の読み込みに失敗しました"); return; }
  const crop = getVisibleSourceRegion(baseImage.width, baseImage.height);
  const cc = document.createElement("canvas");
  cc.width = crop.w; cc.height = crop.h;
  cc.getContext("2d").drawImage(baseImage, crop.x, crop.y, crop.w, crop.h, 0, 0, crop.w, crop.h);
  const dataURL = cc.toDataURL("image/png");
  const pageSize = crop.h > crop.w ? "A4 portrait" : "B4 landscape";
  openPrintIframe(`${currentUnit.title} - ${getPageLabel(page)}`, pageSize, dataURL);
}

// ===== プリントオーバーレイ方式（iPad対応・同期 print() ）=====
// iOS Safari の「自動プリント禁止」警告と hidden iframe 起因の白紙印刷を回避。
// 1. オーバーレイで画像を表示
// 2. ユーザーが「プリント」ボタンタップ → そのハンドラ内で window.print() を同期呼び出し
// 3. @media print でオーバーレイの画像のみ印刷、他要素は非表示
// 紙サイズ・向きは _setPrintPageGeometry が画像の向きから @page で指定する。
// ★高さ上限は必ず物理mm(vh禁止)。vh は iOS Safari の印刷で端末ごとに換算が狂い、
//   特定iPadで「次ページが前ページに食い込む」ドリフトの原因になる(算数アプリで発生)。

function _dataURLtoBlobURL(dataURL) {
  const [head, b64] = dataURL.split(",");
  const mime = (head.match(/data:([^;]+)/) || [, "image/png"])[1];
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([buf], { type: mime }));
}

let _printActiveBlobURLs = [];

function _resetPrintOverlay() {
  const body = document.getElementById("print-overlay-body");
  if (body) body.innerHTML = "";
  _printActiveBlobURLs.forEach(u => { try { URL.revokeObjectURL(u); } catch (e) {} });
  _printActiveBlobURLs = [];
}

function _closePrintOverlay() {
  const ov = document.getElementById("print-overlay");
  if (ov) ov.classList.remove("active");
  _resetPrintOverlay();
}

// 印刷用紙の向きと「1画像=1ページ」用の高さ上限を、先頭画像の向きから決める。
// ★高さ上限は vh(画面基準)ではなく物理mmで指定する。vh だと iOS Safari の印刷で
//   画面px→紙mm 換算が端末ごとに狂い、特定iPadで「次ページが前ページに食い込む」
//   ドリフトが出る(算数アプリで実際に発生→mm化で解消)。
function _setPrintPageGeometry(img, forced) {
  let portrait = !!(img && img.naturalHeight > img.naturalWidth);
  let pageSize = portrait ? "A4 portrait" : "B4 landscape";
  // 呼び出し側が用紙を指定できる（コアプラスの1ページ印刷・歴史人物まとめ＝B4縦）
  if (forced === "B4 portrait" || forced === "A4 portrait" || forced === "B4 landscape") { pageSize = forced; portrait = /portrait/.test(forced); }
  // ★2026-12-20 ユーザー指摘「用紙を B4 にしても A4 の大きさのまま」: 高さ上限の物理mm（縦=A4 の 285mm 固定）をやめ、
  //   ページ箱 .pg の縦横比（幅/高さ）だけを注入する。印刷可能領域（余白5mm）は 縦: A4 200×287・B4 247×354（高さ/幅 1.435/1.433）
  //   横: A4 287×200・B4 354×247（0.697/0.698）。箱の幅は用紙の印刷幅に追随するので、A4/B4 どちらを選んでも紙いっぱいになる。
  //   少し低め（縦 1.425・横 0.690）にして丸めで次ページへ落ちないようにする。画像は箱に contain（style.css .pg img）。
  //   @page の用紙は iPad では無視される（ダイアログの用紙が優先）＝PC での既定値。
  // ★2026-12-24 縦は 1425→1400: 印刷ダイアログの余白を「なし」にすると紙の比は 1.414 で、1.425 の箱は次ページへはみ出した
  //   （A4 は余白3mm＝このプリンターの「最小」でもはみ出した）。1.400 なら余白 0mm から収まる。横 0.690 は余白 0〜8mm で収まる
  // ★2026-12-29 縦 1400→1370・横 690→660: ダイアログで余白「最小」＋「ヘッダーとフッター」ありだと、Chrome は上下の余白だけ約5mm 足す
  //   （このプリンターで 左右3mm・上下8mm＝A4 縦の印刷範囲 204×281 比1.377／A4 横 291×194 比0.666）→ 1.400／0.690 の箱は次の紙へはみ出して白紙がはさまった
  const ratio = portrait ? "1000 / 1370" : "1000 / 660";
  let style = document.getElementById("dynamic-print-page");
  if (!style) {
    style = document.createElement("style");
    style.id = "dynamic-print-page";
    document.head.appendChild(style);
  }
  style.textContent =
    `@page { size: ${pageSize}; margin: 5mm; }\n` +
    `@media print { #print-overlay-body .pg { aspect-ratio: ${ratio} !important; } }`;
}

// ===== 印刷の濃度補正（2026-09-15 ユーザー要望: スキャン系プリントの印刷が薄くて読みにくい）=====
// 算数アプリ(math-quiz)の toMonoWhite と同じ式を、全印刷経路が通る _openPrintOverlay に共通適用する。
//  1. 画像ごとに紙の明るさ(輝度の90パーセンタイル)を測り、紙より cut 暗い所から先を文字とみなして
//     t^gamma で黒へ寄せる（薄い印字ほど強く濃くする。網掛け・図の灰色塗りは中間グレーのまま）
//     cut を大きくすると文字のまわりの薄いにじみ(ハロー)が白に飛んで輪郭が締まる（12=算数と同じ／30=締め気味）
//  2. bold>0 のとき 3x3 最小値フィルタを bold の割合だけ混ぜて芯を太らせる（太らせは読みにくいとユーザー判断→既定 0）
//  3. 彩度の高い画素（赤の対象文字・橙の枠や解答・赤ペン採点・青の罫線）は色をそのまま残す
//  4. 変換後は JPEG(q0.85) にして iPad の印刷準備を軽くする。失敗したページは元画像のまま印刷を止めない
// 切り分け・調整用 URL パラメータ（カンマ区切りで併用可）:
//   ?print=color        補正なし（元画像のまま印刷）
//   ?print=bold25       太らせ 25%（bold0=太らせ無し, bold50=半分）
//   ?print=cut30        輪郭締め量（cut12=算数と同じ, cut30=締め気味）
//   ?print=gamma65      薄い文字の持ち上げ（小さいほど濃い。既定 65）
const PRINT_DEFAULTS = { bold: 0, cut: 12, gamma: 0.65 };  // ★2026-09-15 ユーザー確定: 算数アプリと同じ式（太らせ無し・cut12）
const PRINT_OPTS = (() => {
  const o = { color: false, bold: PRINT_DEFAULTS.bold, cut: PRINT_DEFAULTS.cut, gamma: PRINT_DEFAULTS.gamma };
  const m = location.search.match(/[?&]print=([^&]*)/);
  if (!m) return o;
  for (const t of decodeURIComponent(m[1]).split(",")) {
    let mm;
    if (t === "color") o.color = true;
    else if ((mm = t.match(/^bold(\d+)$/))) o.bold = Math.min(100, +mm[1]) / 100;
    else if ((mm = t.match(/^cut(\d+)$/))) o.cut = +mm[1];
    else if ((mm = t.match(/^gamma(\d+)$/))) o.gamma = Math.max(10, +mm[1]) / 100;
  }
  return o;
})();
const PRINT_MONO = !PRINT_OPTS.color;
const PRINT_MONO_BLACK = 70;     // この輝度以下は完全な黒
const PRINT_MONO_KEEP_SAT = 80;  // max-min がこれ以上の画素は色付きとして無加工
function toMonoWhite(ctx, w, h) {
  const id = ctx.getImageData(0, 0, w, h);
  const d = id.data, n = w * h;
  const lum = new Uint8ClampedArray(n);
  const hist = new Uint32Array(256);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const v = (d[p] * 299 + d[p + 1] * 587 + d[p + 2] * 114) / 1000 | 0;
    lum[i] = v; hist[v]++;
  }
  let acc = 0, bg = 255;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.9) { bg = v; break; } }
  const hi = Math.max(bg - PRINT_OPTS.cut, PRINT_MONO_BLACK + 20);
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    let t = (hi - v) / (hi - PRINT_MONO_BLACK);
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    lut[v] = 255 * (1 - Math.pow(t, PRINT_OPTS.gamma));
  }
  // 太らせ: 3x3 最小値（横→縦の分離フィルタ）を bold の割合で混ぜる。bold=0 なら計算しない
  const b256 = Math.round(PRINT_OPTS.bold * 256);
  let mn = null;
  if (b256 > 0) {
    const tmp = new Uint8ClampedArray(n); mn = new Uint8ClampedArray(n);
    for (let y = 0; y < h; y++) {
      const o = y * w;
      for (let x = 0; x < w; x++) {
        let m = lum[o + x];
        if (x > 0 && lum[o + x - 1] < m) m = lum[o + x - 1];
        if (x < w - 1 && lum[o + x + 1] < m) m = lum[o + x + 1];
        tmp[o + x] = m;
      }
    }
    for (let y = 0; y < h; y++) {
      const o = y * w, up = o - w, dn = o + w;
      for (let x = 0; x < w; x++) {
        let m = tmp[o + x];
        if (y > 0 && tmp[up + x] < m) m = tmp[up + x];
        if (y < h - 1 && tmp[dn + x] < m) m = tmp[dn + x];
        mn[o + x] = m;
      }
    }
  }
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = d[p], g = d[p + 1], b = d[p + 2];
    const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const mi = r < g ? (r < b ? r : b) : (g < b ? g : b);
    if (mx - mi >= PRINT_MONO_KEEP_SAT) continue;   // 色付きはそのまま
    if (r === mx && mx - mi >= 25) continue;       // ★2026-10-04 赤文字のふちの薄い赤も残す（白黒補正で灰色に沈むと赤い下敷きごしに輪郭が透ける）
    const L = mn ? (lum[i] * (256 - b256) + mn[i] * b256) >> 8 : lum[i];
    const v = lut[L];
    d[p] = d[p + 1] = d[p + 2] = v;
  }
  ctx.putImageData(id, 0, 0);
}
function _loadPrintImage(u) {
  return new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = u; });
}
// dataURL の配列を1枚ずつ濃度補正して JPEG dataURL に置き換える（作業canvasは1枚を使い回し、
// 各ページの後で width=0 で即解放＝iOS の canvas メモリ枯渇対策。算数アプリと同じ）
async function _monoPrintDataURLs(urls) {
  if (!PRINT_MONO) return urls;
  const work = document.createElement("canvas");
  const out = [];
  for (const u of urls) {
    let r = u;
    try {
      const im = await _loadPrintImage(u);
      work.width = im.naturalWidth; work.height = im.naturalHeight;
      const ctx = work.getContext("2d");
      ctx.drawImage(im, 0, 0);
      toMonoWhite(ctx, work.width, work.height);
      const j = work.toDataURL("image/jpeg", 0.85);
      if (j && j.length > 1000) r = j;    // iOS は空の canvas から "data:," を返すことがある
    } catch (e) {
      console.warn("print mono failed, using original image", e);
    } finally {
      work.width = 0; work.height = 0;
    }
    out.push(r);
    await new Promise(r2 => setTimeout(r2, 0));   // 1ページごとに event loop へ戻す
  }
  return out;
}

async function _openPrintOverlay(titleText, dataURLs, pageSize) {
  const ov = document.getElementById("print-overlay");
  const body = document.getElementById("print-overlay-body");
  if (!ov || !body) return;
  _resetPrintOverlay();
  const urls = await _monoPrintDataURLs(Array.isArray(dataURLs) ? dataURLs : [dataURLs]);
  _printActiveBlobURLs = urls.map(_dataURLtoBlobURL);
  body.innerHTML = _printActiveBlobURLs
    .map(u => `<div class="pg"><img class="pi" src="${u}"></div>`).join("");
  // 画像が decode 完了したら自動で print() 呼び出し（オーバーレイUI不要）
  const imgs = Array.from(body.querySelectorAll("img.pi"));
  const waits = imgs.map(im => im.decode
    ? im.decode().catch(() => {})
    : new Promise(r => { im.onload = r; im.onerror = r; if (im.complete) r(); }));
  Promise.all(waits).then(() => {
    _setPrintPageGeometry(imgs[0], pageSize);  // 向き判定は先頭画像の実寸で（pageSize 指定があればそれを優先）
    requestAnimationFrame(() => {
      try { window.print(); } catch (e) { console.warn("print err", e); }
      // 印刷ダイアログ閉じた後の cleanup は次回印刷時 _resetPrintOverlay で自動
    });
  });
}

// 互換のため旧関数名は新方式へリダイレクト
function openPrintIframe(titleText, _pageSize, dataURL) {
  _openPrintOverlay(titleText, [dataURL]);
}

async function renderFilteredPrintCanvas(page, origPath, maskPath, mode = currentMode) {
  const off = document.createElement("canvas");
  off.width = page.width; off.height = page.height;
  const oCtx = off.getContext("2d");
  const origImg = await loadImage(origPath);
  const maskImg = await loadImage(maskPath);
  oCtx.drawImage(maskImg, 0, 0);
  for (let i = 0; i < page.regions.length; i++) {
    if (isTargetForMode(page.id, i, mode)) continue;
    const r = page.regions[i];
    const pad = 4;
    oCtx.drawImage(origImg, r.x - pad, r.y - pad, r.w + pad*2, r.h + pad*2,
                            r.x - pad, r.y - pad, r.w + pad*2, r.h + pad*2);
  }
  oCtx.strokeStyle = "#ff8c00"; oCtx.lineWidth = 5;
  for (let i = 0; i < page.regions.length; i++) {
    if (!isTargetForMode(page.id, i, mode)) continue;
    const r = page.regions[i];
    oCtx.strokeRect(r.x - 3, r.y - 3, r.w + 6, r.h + 6);
  }
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.src = off.toDataURL("image/png");
  });
}

// 閲覧ページ（説明文・表紙など）の印刷
async function printReadingPage() {
  const page = readingPages[readingIndex];
  if (!page) return;
  const imgPath = unitImagesBase() + page.image;
  let baseImage;
  try { baseImage = await loadImage(imgPath); }
  catch (e) { alert("画像の読み込みに失敗しました"); return; }
  const cc = document.createElement("canvas");
  cc.width = baseImage.width; cc.height = baseImage.height;
  cc.getContext("2d").drawImage(baseImage, 0, 0);
  const pageSize = baseImage.width > baseImage.height ? "B4 landscape" : "A4 portrait";
  openPrintIframe(`${currentUnit.title} - ${getPageLabel(page)}`, pageSize, cc.toDataURL("image/jpeg", 0.92));
}

// セクションの対象ページを一括印刷（モード別）
async function bulkPrint(mode) {
  const allPages = getSectionPages(currentSection);
  let targetPages, kind;
  if (mode === "reading") {
    targetPages = allPages;          // 全ページ（解答表示の image）
    kind = "image";
  } else {
    // 対象region（このモード）を1つ以上持つページ
    targetPages = allPages.filter(p => p.regions.length > 0 &&
      p.regions.some((_, ri) => isTargetForMode(p.id, ri, mode)));
    kind = ["below50", "below50u", "below67"].includes(mode) ? "filtered" : "masked";
  }
  if (targetPages.length === 0) { alert("対象ページがありません"); return; }

  const base = unitImagesBase();
  const dataURLs = [];
  for (const page of targetPages) {
    let img;
    if (kind === "image") {
      img = await loadImage(base + page.image);
    } else if (kind === "filtered") {
      img = await renderFilteredPrintCanvas(page, base + page.image, base + page.imageMasked, mode);
    } else {
      img = await loadImage(base + (page.imageMasked || page.image));
    }
    const cc = document.createElement("canvas");
    cc.width = img.width; cc.height = img.height;
    cc.getContext("2d").drawImage(img, 0, 0);
    dataURLs.push(cc.toDataURL("image/jpeg", 0.92));
  }
  const p0 = targetPages[0];
  const pageSize = p0.width > p0.height ? "B4 landscape" : "A4 portrait";
  const meta = SECTION_META[currentSection];
  openPrintIframeMulti(`${currentUnit.title} - ${meta.label}（${targetPages.length}枚）`, pageSize, dataURLs);
}

function openPrintIframeMulti(titleText, _pageSize, dataURLs) {
  _openPrintOverlay(titleText, dataURLs);
}

function getVisibleSourceRegion(srcW, srcH) {
  const canvas = document.getElementById("quiz-canvas");
  const wrapper = document.getElementById("canvas-wrapper");
  if (!canvas || !wrapper) return { x: 0, y: 0, w: srcW, h: srcH };
  const cssW = canvas.offsetWidth || canvas.width;
  const cssH = canvas.offsetHeight || canvas.height;
  const scaleX = srcW / cssW;
  const scaleY = srcH / cssH;
  const cr = canvas.getBoundingClientRect();
  const wr = wrapper.getBoundingClientRect();
  const visL = Math.max(cr.left, wr.left);
  const visT = Math.max(cr.top, wr.top);
  const visR = Math.min(cr.right, wr.right);
  const visB = Math.min(cr.bottom, wr.bottom);
  if (visR <= visL || visB <= visT) return { x: 0, y: 0, w: srcW, h: srcH };
  return {
    x: Math.max(0, Math.round((visL - cr.left) * scaleX)),
    y: Math.max(0, Math.round((visT - cr.top) * scaleY)),
    w: Math.min(srcW, Math.round((visR - visL) * scaleX)),
    h: Math.min(srcH, Math.round((visB - visT) * scaleY)),
  };
}

function loadImage(src) {
  if (imageCache[src]) return Promise.resolve(imageCache[src]);
  return new Promise((resolve, reject) => {
    const img = new Image();
    // 画像repo分離(絶対URL)時もcanvasが汚染されないように（GitHub PagesはACAO:*を返す）
    if (/^https?:/.test(src)) img.crossOrigin = "anonymous";
    img.onload = () => { imageCache[src] = img; resolve(img); };
    img.onerror = reject;
    img.src = src;
  });
}

// 単元画像のベースURL。quizData.imageBase（画像repo分離時の絶対URL）があればそちらを使う
function unitImagesBase() {
  if (quizData && quizData.imageBase) return quizData.imageBase;
  return "categories/" + currentCategory.id + "/units/" + currentUnit.id + "/images/";
}

// ==============================
// イベントリスナー
// ==============================
function setupEventListeners() {
  document.querySelectorAll(".btn-user").forEach(btn =>
    btn.addEventListener("click", () => selectUser(btn.dataset.user)));
  document.getElementById("btn-switch-user").addEventListener("click", () => {
    currentUser = null;
    sessionStorage.removeItem("current-user-v2");
    try { localStorage.removeItem('study-user'); } catch(e) {}
    showScreen("screen-user");
  });
  document.getElementById("btn-settings").addEventListener("click", openSettings);
  document.getElementById("btn-save-settings").addEventListener("click", saveSettings);
  document.getElementById("btn-restore").addEventListener("click", restoreFromSheets);
  document.getElementById("btn-close-settings").addEventListener("click", closeSettings);
  // ※ プリントは _openPrintOverlay 内で画像 decode 後に自動 window.print() 呼び出し
  document.getElementById("btn-back-categories").addEventListener("click", () => {
    renderCategories(); showScreen("screen-categories", true);
  });
  document.getElementById("btn-back-units").addEventListener("click", () => {
    renderUnits(); showScreen("screen-units", true);
  });

  // セクション詳細から戻る
  document.getElementById("btn-back-section").addEventListener("click", () => {
    renderUnitDetail();
    showScreen("screen-unit-detail", true);
  });

  // X・Y・Z問題（デイリーサポート方式）
  // 問題画面（モードバーで切替・戻るは単元詳細／正誤表のみ単元は単元一覧）
  document.querySelectorAll("#wsm-modebar [data-wsm-mode]").forEach(btn =>
    btn.addEventListener("click", () => setWsFilter(btn.dataset.wsmMode)));
  document.getElementById("btn-back-wsmondai").addEventListener("click", () => {
    if (proposalReviewMode) discardProposalReview();   // 未確定の提案は捨てる
    commitXyz();
    if (wsmDirect) { renderUnits(); showScreen("screen-units", true); return; }
    renderUnitDetail();
    showScreen("screen-unit-detail", true);
  });
  document.getElementById("wsm-tab-q").addEventListener("click", () => setWsTab(false));
  document.getElementById("wsm-tab-a").addEventListener("click", () => setWsTab(true));
  const tk = document.getElementById("wsm-tab-k");
  if (tk) tk.addEventListener("click", setWsTabKaisetsu);
  document.getElementById("wsm-print-btn").addEventListener("click", wsmPrint);
  // 正誤表の縦幅トグル（まとめて入力したいとき広げる）
  const wsmToggle = document.getElementById("wsm-table-toggle");
  if (wsmToggle) wsmToggle.addEventListener("click", toggleWsmTableHeight);
  initWsmDivider();
  restoreWsmTableHeight();

  // 閲覧モード（ページめくり）
  document.getElementById("reading-print-all-btn").addEventListener("click", () => bulkPrint("reading"));
  document.getElementById("btn-back-reading").addEventListener("click", () => {
    if (readingDirect) { readingDirect = false; renderUnitDetail(); showScreen("screen-unit-detail", true); return; }
    if (currentSection) {
      renderSectionDetail();
      showScreen("screen-section-detail", true);
    } else {
      showScreen("screen-unit-detail", true);
    }
  });
  document.getElementById("btn-reading-prev").addEventListener("click", () => {
    if (readingIndex > 0) { readingIndex--; renderReading(); }
  });
  document.getElementById("btn-reading-next").addEventListener("click", () => {
    if (readingIndex < readingPages.length - 1) { readingIndex++; renderReading(); }
  });
  document.getElementById("btn-explain-reading").addEventListener("click", openExplanationReading);

  // セクション詳細のモード選択（reading + quiz modes）
  document.querySelectorAll("[data-section-mode]").forEach(btn =>
    btn.addEventListener("click", () => startWithMode(btn.dataset.sectionMode)));
  // セクション詳細の一括印刷
  document.querySelectorAll("[data-print-mode]").forEach(btn =>
    btn.addEventListener("click", () => bulkPrint(btn.dataset.printMode)));
  document.getElementById("reading-print-btn").addEventListener("click", printReadingPage);
  document.getElementById("btn-reveal").addEventListener("click", revealAnswer);
  document.getElementById("btn-correct").addEventListener("click", () => judgeAnswer(true));
  document.getElementById("btn-incorrect").addEventListener("click", () => judgeAnswer(false));
  document.getElementById("btn-explain-reveal").addEventListener("click", openExplanation);
  document.getElementById("btn-explain-judge").addEventListener("click", openExplanation);
  document.getElementById("explain-close").addEventListener("click", closeExplanation);
  document.getElementById("explain-prev").addEventListener("click", () => {
    if (explainIndex > 0) { explainIndex--; renderExplanation(); }
  });
  document.getElementById("explain-next").addEventListener("click", () => {
    if (explainIndex < explainImages.length - 1) { explainIndex++; renderExplanation(); }
  });
  document.getElementById("explain-overlay").addEventListener("click", (e) => {
    if (e.target.id === "explain-overlay") closeExplanation();
  });
  document.getElementById("btn-undo").addEventListener("click", () => {
    const pendingKeys = Object.keys(pendingAnswers);
    if (pendingKeys.length > 0) {
      const lastKey = pendingKeys[pendingKeys.length - 1];
      const dashIdx = lastKey.lastIndexOf("-");
      const targetPageId = lastKey.slice(0, dashIdx);
      const targetRegionIdx = parseInt(lastKey.slice(dashIdx + 1), 10);
      const targetPageIdx = activePages.findIndex(p => String(p.id) === targetPageId);
      if (targetPageIdx !== -1) {
        currentPageIndex = targetPageIdx;
        currentRegionIndex = targetRegionIdx;
      }
      delete pendingAnswers[lastKey];
      answerRevealed = false;
      updatePendingVisual();
      resetIdleTimer();
      renderQuiz();
      return;
    }
    if (currentRegionIndex > 0) {
      currentRegionIndex--;
      answerRevealed = false;
      renderQuiz();
    }
  });
  document.getElementById("btn-prev-page").addEventListener("click", () => {
    resetIdleTimer();
    if (currentPageIndex > 0) {
      currentPageIndex--;
      currentRegionIndex = findFirstUnansweredInSession(activePages[currentPageIndex]);
      answerRevealed = false;
      renderQuiz();
    }
  });
  document.getElementById("btn-next-page").addEventListener("click", () => {
    resetIdleTimer();
    if (currentPageIndex < activePages.length - 1) {
      currentPageIndex++;
      currentRegionIndex = findFirstUnansweredInSession(activePages[currentPageIndex]);
      answerRevealed = false;
      renderQuiz();
    }
  });
  document.getElementById("quiz-list-btn").addEventListener("click", () => {
    commitAllPending(); answerRevealed = false;
    openSection(currentSection);
  });
  document.querySelectorAll("#quiz-modebar [data-quiz-mode]").forEach(btn =>
    btn.addEventListener("click", () => setQuizMode(btn.dataset.quizMode)));
  document.getElementById("btn-back-detail").addEventListener("click", () => {
    commitAllPending();
    answerRevealed = false;
    if (quizDirect) { quizDirect = false; renderUnitDetail(); showScreen("screen-unit-detail", true); return; }
    if (currentSection) {
      renderSectionDetail();
      showScreen("screen-section-detail", true);
    } else {
      renderUnitDetail();
      showScreen("screen-unit-detail", true);
    }
  });
  document.getElementById("print-btn").addEventListener("click", printCurrentPage);

  document.addEventListener("visibilitychange", () => { if (document.hidden) { commitAllPending(); commitXyz(); } });
  window.addEventListener("beforeunload", () => { commitAllPending(); commitXyz(); });

  document.getElementById("btn-results").addEventListener("click", showResults);
  document.getElementById("btn-retry-wrong").addEventListener("click", () => {
    activePages.forEach(page => {
      page.regions.forEach((_, i) => {
        const key = `${page.id}-${i}`;
        if (sessionResults[key] === "wrong") delete sessionResults[key];
      });
    });
    currentPageIndex = 0;
    currentRegionIndex = findFirstUnansweredInSession(activePages[0]);
    answerRevealed = false;
    showScreen("screen-quiz");
    renderQuiz();
  });
  document.getElementById("btn-back-unit-detail").addEventListener("click", () => {
    if (quizDirect) { quizDirect = false; renderUnitDetail(); showScreen("screen-unit-detail", true); return; }
    if (currentSection) {
      renderSectionDetail();
      showScreen("screen-section-detail", true);
    } else {
      renderUnitDetail();
      showScreen("screen-unit-detail", true);
    }
  });
  document.getElementById("btn-back-from-results").addEventListener("click", () => {
    showScreen("screen-quiz"); renderQuiz();
  });
  document.getElementById("quiz-canvas").addEventListener("click", () => {
    const page = activePages[currentPageIndex];
    if (!answerRevealed && isTargetRegion(page.id, currentRegionIndex)) revealAnswer();
  });
}

// ==============================
// 起動
// ==============================
// ==============================
// ディープリンク（#user/category/unit）: 正誤提案の案内URLから直接その単元を開く
// ==============================
async function openFromHash() {
  const raw = decodeURIComponent(location.hash.replace(/^#/, ""));
  if (!raw) return false;
  const [user, catId, unitId] = raw.split("/");
  if (!user || !catId) return false;
  selectUser(user);
  await new Promise(r => setTimeout(r, 0));
  try {
    const res = await fetch("categories.json");
    categoriesList = await res.json();
  } catch (e) { return false; }
  const cat = categoriesList.find(c => c.id === catId);
  if (!cat) return false;
  await openCategory(cat);
  if (!unitId) return true;
  const unit = unitsList.find(u => u.id === unitId);
  if (!unit) return true;
  await openUnit(unit);
  return true;
}

function init() {
  setupEventListeners();
  if (location.hash && location.hash !== "#") { openFromHash(); return; }
  let savedUser = localStorage.getItem('study-user');
  if (savedUser !== 'さと' && savedUser !== 'ぱぱ') {
    savedUser = sessionStorage.getItem("current-user-v2");
  }
  if (savedUser) selectUser(savedUser);
}

init();

// ==============================
// Pinch-zoom for canvas-wrapper / reading-wrapper
// ==============================
function attachPinchZoom(wrapperId, contentSelector, fit = "media", minScale = 1, maxScale = 4) {
  const wrapper = document.getElementById(wrapperId);
  if (!wrapper) return;
  let scale = 1;
  let startDist = 0, startScale = 1;
  let isPinching = false;
  let baseWidth = 0;
  let panStartX = 0, panStartY = 0;
  let panScrollL = 0, panScrollT = 0;
  let isPanning = false;
  // ★慣性スクロール: 指を離した速度で滑らせ、減速して止まる（次のタッチで即停止）
  let velX = 0, velY = 0, lastMoveX = 0, lastMoveY = 0, lastMoveT = 0;
  let momentumId = null;
  function stopMomentum() {
    if (momentumId !== null) { cancelAnimationFrame(momentumId); momentumId = null; }
  }
  function startMomentum() {
    if (Math.hypot(velX, velY) < 0.25) return;   // ゆっくり離した時は滑らせない(px/ms)
    let vx = velX, vy = velY, prev = performance.now();
    const step = now => {
      const dt = Math.min(now - prev, 50); prev = now;
      const decay = Math.pow(0.94, dt / 16.7);
      vx *= decay; vy *= decay;
      const bL = wrapper.scrollLeft, bT = wrapper.scrollTop;
      wrapper.scrollLeft = bL + vx * dt;
      wrapper.scrollTop = bT + vy * dt;
      if (wrapper.scrollLeft === bL) vx = 0;   // 端に着いた軸は止める
      if (wrapper.scrollTop === bT) vy = 0;
      momentumId = Math.hypot(vx, vy) > 0.02 ? requestAnimationFrame(step) : null;
    };
    momentumId = requestAnimationFrame(step);
  }

  function getContent() {
    return wrapper.querySelector(contentSelector);
  }

  function getBaseWidth() {
    const cvs = getContent();
    if (!cvs) return 0;
    if (scale === 1) baseWidth = cvs.getBoundingClientRect().width;
    return baseWidth;
  }

  function applyZoom(midXClient, midYClient) {
    const cvs = getContent();
    if (!cvs) return;
    const bw = getBaseWidth() || wrapper.clientWidth;
    const newW = bw * scale;
    const prevScrollLeft = wrapper.scrollLeft;
    const prevScrollTop = wrapper.scrollTop;
    const wRect = wrapper.getBoundingClientRect();
    const canvasX = prevScrollLeft + midXClient - wRect.left;
    const canvasY = prevScrollTop + midYClient - wRect.top;
    const ratioX = canvasX / (cvs.offsetWidth || 1);
    const ratioY = canvasY / (cvs.offsetHeight || 1);
    cvs.style.width = newW + 'px';
    cvs.style.maxWidth = 'none';
    cvs.style.maxHeight = 'none';
    cvs.style.height = 'auto';
    if (fit === "container") { cvs.style.marginLeft = "auto"; cvs.style.marginRight = "auto"; }  // 50%縮小時は中央寄せ
    const newCanvasX = ratioX * cvs.offsetWidth;
    const newCanvasY = ratioY * cvs.offsetHeight;
    wrapper.scrollLeft = newCanvasX - (midXClient - wRect.left);
    wrapper.scrollTop = newCanvasY - (midYClient - wRect.top);
  }

  function resetZoom() {
    const cvs = getContent();
    if (!cvs) return;
    scale = 1;
    cvs.style.marginLeft = ""; cvs.style.marginRight = "";
    if (fit === "container") {
      // 複数画像を縦に積んだコンテナ: 幅100%にフィット（高さは内容なり）
      cvs.style.width = "100%";
      cvs.style.maxWidth = "none";
      cvs.style.maxHeight = "none";
      cvs.style.height = "auto";
      baseWidth = cvs.getBoundingClientRect().width || (wrapper.clientWidth - 20);
      return;
    }
    const wW = wrapper.clientWidth - 8;
    const wH = wrapper.clientHeight - 8;
    const cW = cvs.naturalWidth || cvs.width || 1;
    const cH = cvs.naturalHeight || cvs.height || 1;
    const fitScale = Math.min(wW / cW, wH / cH);
    const fitW = Math.floor(cW * fitScale);
    cvs.style.width = fitW + 'px';
    cvs.style.maxWidth = 'none';
    cvs.style.maxHeight = 'none';
    cvs.style.height = 'auto';
    baseWidth = fitW;
  }

  function getDist(t1, t2) {
    const dx = t1.clientX - t2.clientX, dy = t1.clientY - t2.clientY;
    return Math.sqrt(dx * dx + dy * dy);
  }

  wrapper.addEventListener('touchstart', e => {
    stopMomentum();
    if (e.touches.length === 2) {
      isPinching = true; isPanning = false;
      startDist = getDist(e.touches[0], e.touches[1]);
      startScale = scale;
      if (scale === 1) getBaseWidth();
    } else if (e.touches.length === 1) {
      isPanning = true;
      panStartX = e.touches[0].clientX;
      panStartY = e.touches[0].clientY;
      panScrollL = wrapper.scrollLeft;
      panScrollT = wrapper.scrollTop;
      velX = 0; velY = 0;
      lastMoveX = panStartX; lastMoveY = panStartY; lastMoveT = performance.now();
    }
  }, { passive: true });

  wrapper.addEventListener('touchmove', e => {
    if (isPinching && e.touches.length === 2) {
      e.preventDefault();
      const dist = getDist(e.touches[0], e.touches[1]);
      scale = Math.min(maxScale, Math.max(minScale, startScale * (dist / startDist)));
      const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      applyZoom(midX, midY);
    } else if (isPanning && e.touches.length === 1) {
      e.preventDefault();
      const dx = panStartX - e.touches[0].clientX;
      const dy = panStartY - e.touches[0].clientY;
      wrapper.scrollLeft = panScrollL + dx;
      wrapper.scrollTop = panScrollT + dy;
      const now = performance.now();
      const mdt = now - lastMoveT;
      if (mdt > 0) {
        const a = Math.min(1, mdt / 30);   // 速度は直近サンプル重視の移動平均
        velX = velX * (1 - a) + ((lastMoveX - e.touches[0].clientX) / mdt) * a;
        velY = velY * (1 - a) + ((lastMoveY - e.touches[0].clientY) / mdt) * a;
      }
      lastMoveX = e.touches[0].clientX; lastMoveY = e.touches[0].clientY; lastMoveT = now;
    }
  }, { passive: false });

  wrapper.addEventListener('touchend', e => {
    if (isPinching && e.touches.length < 2) {
      isPinching = false;
      if (scale > 0.95 && scale < 1.05) resetZoom();   // 100%付近はぴったり戻す（縮小はそのまま保持）
    }
    if (e.touches.length === 0) {
      if (isPanning && performance.now() - lastMoveT < 80) startMomentum();   // 止めてから離した時は滑らせない
      isPanning = false;
    }
  }, { passive: true });

  let lastTap = 0;
  wrapper.addEventListener('touchend', e => {
    if (e.touches.length > 0) return;
    const now = Date.now();
    if (now - lastTap < 300 && scale !== 1) {
      resetZoom();
      wrapper.scrollTop = 0;
    }
    lastTap = now;
  }, { passive: true });

  // ページ切替・画像変更時にリセット
  const cvs = getContent();
  if (cvs) {
    if (fit === "container") {
      // 子(ページ画像)が差し替わったらズームを戻す
      const observer = new MutationObserver(() => resetZoom());
      observer.observe(cvs, { childList: true });
    } else {
      const observer = new MutationObserver(() => { if (scale > 1) resetZoom(); });
      observer.observe(cvs, { attributes: true, attributeFilter: ['width', 'height', 'src'] });
    }
  }
}

attachPinchZoom('canvas-wrapper', '#quiz-canvas');
attachPinchZoom('reading-wrapper', '#reading-image');
attachPinchZoom('explain-viewport', '#explain-img');
attachPinchZoom('wsm-pages', '#wsm-pages-inner', 'container', 0.5, 2);   // 問題/解答ページは50%〜200%
