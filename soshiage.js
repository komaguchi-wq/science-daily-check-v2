// 総仕上げ問題 — 正誤を「引用元」と共通にする部品（理科v2・社会v2 共通。原本: scripts/machigai_mondai/js/soshiage.js）
// 単元（category="soshiage"）は○×を自分では持たない。小問の src（配列・1つ目が正）が引用元の記録を指す。
//   "SS-04|xyz-A7-(8)"            → 同じアプリの tracking["SS-04"]["xyz-A7-(8)"]（GAS へのイベントも引用元の単元名で送る）
//   "kk|hiroo:2024-1:shakai|3 問6" → 過去問アプリの記録 kakomon:hiroo:2024-1:shakai の redo["3 問6"]（1〜3回目の列は触らない）
// 過去問アプリは家族共有（ユーザーの区別なし）なので、読み書きするのは「さと」のときだけ。ほかのユーザーは単元の中に記録する。
const Soshiage = (() => {
  "use strict";
  const CAT = "soshiage";
  const KK_URL = localStorage.getItem("grade-sync-url") || "https://script.google.com/macros/s/AKfycbwvfaMQjYIL56_EodEPWsTU27IRHz4FIkkU9GKt2wwSI1bRNEcK5M1tia3VGGwEQVmy/exec";
  const KK_META = "kakomon-sync-t", KK_DIRTY = "soshiage-kk-dirty";
  const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) || d; } catch (e) { return d; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { console.warn("soshiage save failed", e); } };

  function parse(s) {
    if (s.startsWith("kk|")) { const [, key, q] = s.split("|"); return { kk: true, key: "kakomon:" + key, q }; }
    const i = s.indexOf("|"); return { kk: false, unit: s.slice(0, i), key: s.slice(i + 1) };
  }
  const usable = (p) => !p.kk || currentUser === "さと";
  function isUnit(b) { return !!(b && b.daimons && b.daimons[0] && b.daimons[0].questions[0] && b.daimons[0].questions[0].src); }
  function question(block, subId) {
    if (!isUnit(block)) return null;
    for (const dm of block.daimons) for (const q of dm.questions) if (q.id === String(subId)) return q;
    return null;
  }

  // 過去問の1問の記録（1〜3回目の○×＋解き直し）
  function kkCount(g, q) {
    const r = { attempts: 0, correct: 0 };
    const add = (v) => { if (v === "o" || v === "x") { r.attempts++; if (v === "o") r.correct++; } };
    ((g && g.attempts) || []).forEach(a => add(a && a.marks && a.marks[q]));
    ((g && g.redo && g.redo[q]) || []).forEach(e => add(e.r));
    return r;
  }
  function count(s, tracking, cache) {
    const p = parse(s);
    if (!p.kk) return ((tracking[p.unit] || {})[p.key]) || { attempts: 0, correct: 0 };
    if (!(p.key in cache)) cache[p.key] = load(p.key, null);
    return kkCount(cache[p.key], p.q);
  }

  // 小問の正答（引用元の記録）。総仕上げの小問でなければ null
  function tracking(block, unitId, subId) {
    const q = question(block, subId);
    if (!q || !usable(parse(q.src[0]))) return null;
    return count(q.src[0], getTracking(), {});
  }
  // ○×を引用元へ記録。総仕上げの小問でなければ false
  function record(block, unitId, subId, isCorrect) {
    const q = question(block, subId);
    if (!q || !usable(parse(q.src[0]))) return false;
    const now = new Date().toISOString();
    for (const s of q.src) {
      const p = parse(s);
      if (p.kk) {
        const g = load(p.key, null) || { attempts: [0, 1, 2].map(() => ({ marks: {}, score: "", date: "" })) };
        g.redo = g.redo || {};
        (g.redo[p.q] = g.redo[p.q] || []).push({ d: now, r: isCorrect ? "o" : "x" });
        save(p.key, g);
        const m = load(KK_META, {}); m[p.key] = Date.now(); save(KK_META, m);
        const d = load(KK_DIRTY, []); if (!d.includes(p.key)) { d.push(p.key); save(KK_DIRTY, d); }
      } else {
        const t = getTracking(); const u = t[p.unit] = t[p.unit] || {}; const c = u[p.key] = u[p.key] || { attempts: 0, correct: 0 };
        c.attempts++; if (isCorrect) c.correct++;
        setTracking(t);
        appendEvent({ unitId: p.unit, key: p.key, date: now, correct: isCorrect ? 1 : 0 });
      }
    }
    flushSyncQueue(); schedulePush();
    return true;
  }
  // 単元カード用の集計（units.json の srcs = 番号順の引用元）
  function unitStats(unit) {
    const t = getTracking(), own = t[unit.id] || {}, cache = {}; let attempted = 0, good = 0;
    unit.srcs.forEach((s, i) => {
      const r = usable(parse(s)) ? count(s, t, cache) : (own[`xyz-${i + 1}`] || { attempts: 0, correct: 0 });
      if (r.attempts > 0) { attempted++; if (r.correct / r.attempts >= GOOD_RATE) good++; }
    });
    const total = unit.srcs.length;
    return { total, attempted, good, low: attempted - good, unanswered: total - attempted };
  }
  // 対象だけを印刷するとき、そのページが要るか（対象の問か、その問のリード文があるページ）
  function pageNeeded(block, idx, ids) {
    if (!ids || !isUnit(block)) return true;
    return block.daimons.some(dm => dm.questions.some(q => ids.has(q.id) && (dm.qpage === idx || q.leadPage === idx)));
  }

  // ---- 過去問アプリの記録との同期（grade-sync.gs・キーごとに新しい方。解き直しは両方を合わせる）----
  function mergeRedo(a, b) {
    const out = {};
    for (const src of [a, b]) for (const q in (src || {})) {
      const l = out[q] = out[q] || [];
      src[q].forEach(e => { if (!l.some(x => x.d === e.d)) l.push(e); });
      l.sort((x, y) => (x.d < y.d ? -1 : 1));
    }
    return out;
  }
  let pushTimer = null, pulling = false;
  function schedulePush() { clearTimeout(pushTimer); pushTimer = setTimeout(push, 800); }
  async function push() {
    const keys = load(KK_DIRTY, []);
    if (!keys.length || currentUser !== "さと") return;
    const m = load(KK_META, {}), entries = {};
    keys.forEach(k => { const v = localStorage.getItem(k); if (v != null) entries[k] = { v, t: m[k] || Date.now() }; });
    try {
      const res = await fetch(KK_URL, { method: "POST", mode: "cors", headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ app: "kakomon", entries }) });
      if (!res.ok) return;
      const m2 = load(KK_META, {});   // 送っている間に新しい○×が入ったキーは残す
      save(KK_DIRTY, load(KK_DIRTY, []).filter(k => !entries[k] || (m2[k] || 0) > entries[k].t));
    } catch (e) { console.warn("soshiage push failed (will retry):", e.message); }
  }
  async function pull() {
    if (pulling || currentUser !== "さと") return;
    pulling = true;
    try {
      const json = await (await fetch(KK_URL + "?app=kakomon", { mode: "cors" })).json();
      if (json.status !== "ok" || !json.entries) return;
      const m = load(KK_META, {}), dirty = load(KK_DIRTY, []); let changed = false;
      for (const k in json.entries) {
        const e = json.entries[k];
        if (!k.startsWith("kakomon:") || !e || typeof e.v !== "string") continue;
        if (localStorage.getItem(k) != null && !((e.t || 0) > (m[k] || 0))) continue;
        let v = e.v;
        if (dirty.includes(k)) {   // まだ送っていない解き直しを消さない
          try { const g = JSON.parse(v); g.redo = mergeRedo(g.redo, (load(k, {}) || {}).redo); v = JSON.stringify(g); } catch (err) {}
          m[k] = Date.now();
        } else m[k] = e.t || 0;
        localStorage.setItem(k, v); changed = true;
      }
      if (changed) { save(KK_META, m); refresh(); }
    } catch (e) { console.warn("soshiage pull failed:", e.message); }
    finally { pulling = false; push(); }
  }
  function refresh() {
    if (!currentCategory || currentCategory.id !== CAT) return;
    const on = (id) => { const e = document.getElementById(id); return e && e.classList.contains("active"); };
    if (on("screen-units")) renderUnits();
    else if (on("screen-wsmondai")) { renderXyzTable(); updateWsModeBar(); }
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && currentUser) { if (currentCategory && currentCategory.id === CAT) pull(); else push(); }
  });
  window.addEventListener("online", () => { if (currentUser) push(); });
  return { CAT, isUnit, tracking, record, unitStats, pageNeeded, pull, push, mergeRedo, kkCount };
})();
