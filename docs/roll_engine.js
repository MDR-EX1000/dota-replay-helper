/* Pure roll, split evaluation, AI lineup validation, and audit helpers. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ReplayRoll = factory();
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const ROLL_LEVELS = [
    { label: "严格规则 R1-R5", diff: 10, lo: 0.45, hi: 0.55, stack: true },
    { label: "放宽 R5（允许前2同队）", diff: 10, lo: 0.45, hi: 0.55, stack: false },
    { label: "再放宽 R3 到 15", diff: 15, lo: 0.45, hi: 0.55, stack: false },
    { label: "再放宽 R4 到 40%–60%", diff: 15, lo: 0.40, hi: 0.60, stack: false },
  ];

  function combinations(arr, k) {
    const out = [];
    if (!Array.isArray(arr) || k < 0 || k > arr.length) return out;
    (function rec(start, cur) {
      if (cur.length === k) {
        out.push(cur.slice());
        return;
      }
      for (let i = start; i < arr.length; i++) {
        cur.push(arr[i]);
        rec(i + 1, cur);
        cur.pop();
      }
    })(0, []);
    return out;
  }

  function expected(ra, rb) {
    return 1 / (1 + Math.pow(10, (rb - ra) / 400));
  }

  function coreRateValue(p) {
    if (typeof p.coreRateNum === "number" && Number.isFinite(p.coreRateNum)) return p.coreRateNum;
    if (typeof p.core_rate === "number" && Number.isFinite(p.core_rate)) return p.core_rate;
    if (typeof p.coreRate === "string") {
      const parsed = parseFloat(p.coreRate);
      if (Number.isFinite(parsed)) return parsed > 1 ? parsed / 100 : parsed;
    }
    return 0;
  }

  function roleCounts(players) {
    const list = Array.isArray(players) ? players.filter(Boolean) : [];
    const cores = list.filter(p => p.role === "核心" && !p.flex).length;
    const flexCount = list.filter(p => p.flex).length;
    const sups = list.length - cores - flexCount;
    return { total: list.length, cores, sups, flexCount };
  }

  function evaluateSplit(a, b) {
    const ra = a.reduce((s, p) => s + p.rating, 0) / (a.length || 5);
    const rb = b.reduce((s, p) => s + p.rating, 0) / (b.length || 5);
    const pa = expected(ra, rb);
    // R2 补位：全能默认当酱油，仅固定核心少的一边用全能补核心，补 min(差值, 本边全能数) 个
    const fixed = t => t.filter(p => p.role === "核心" && !p.flex).length;
    const flexN = t => t.filter(p => p.flex).length;
    const fa = fixed(a), fb = fixed(b), fla = flexN(a), flb = flexN(b);
    const need = fb - fa;
    const fillA = need > 0 ? Math.min(need, fla) : 0;
    const fillB = need < 0 ? Math.min(-need, flb) : 0;
    const ca = fa + fillA, cb = fb + fillB;
    const r2ok = Math.abs(ca - cb) <= 1;
    // 补核优先让核心率最高的全能来补（核心率相同看综合分，再按 id/name 保证可复现）
    const fillWho = (team, n) => team.filter(p => p.flex)
      .sort((x, y) =>
        coreRateValue(y) - coreRateValue(x) ||
        (y.rating - x.rating) ||
        String(x.id ?? x.name ?? "").localeCompare(String(y.id ?? y.name ?? ""))
      )
      .slice(0, n)
      .map(p => p.name);
    const diff = Math.abs(ra - rb);
    const score = 100 * (1 - 2 * Math.abs(pa - 0.5));
    return {
      a, b, ra, rb, pa, ca, cb, fillA, fillB, r2ok,
      fillWhoA: fillWho(a, fillA),
      fillWhoB: fillWho(b, fillB),
      diff,
      score,
    };
  }

  function buildSplits(sel) {
    if (!Array.isArray(sel) || sel.length !== 10) return [];
    const splits = [];
    for (const combo of combinations(sel.slice(1), 4)) {
      const a = [sel[0], ...combo];
      const aSet = new Set(a);
      const b = sel.filter(p => !aSet.has(p));
      splits.push(evaluateSplit(a, b));
    }
    return splits;
  }

  function selectRollLineups(sel) {
    const levels = ROLL_LEVELS.map(lv => ({ ...lv }));
    if (!Array.isArray(sel) || sel.length !== 10) {
      const rc = roleCounts(sel);
      return {
        all: [], valid: [], preferred: [], fallback: [], pool: [], picks: [],
        top2: new Set(), bot2: new Set(),
        cores: rc.cores, flexCount: rc.flexCount, sups: rc.sups,
        chosenLevel: null, levels,
      };
    }
    const { cores, flexCount, sups } = roleCounts(sel);
    const ranked = [...sel].sort((x, y) =>
      (y.rating - x.rating) || String(x.id ?? x.name ?? "").localeCompare(String(y.id ?? y.name ?? ""))
    );
    const top2 = new Set(ranked.slice(0, 2).map(p => p.id));
    const bot2 = new Set(ranked.slice(-2).map(p => p.id));
    const all = buildSplits(sel);

    let chosenLevel = null;
    let valid = [];
    for (const lv of levels) {
      const matched = all.filter(r => {
        if (!r.r2ok) return false;
        if (r.diff > lv.diff) return false;
        if (r.pa < lv.lo || r.pa > lv.hi) return false;
        const a2 = r.a.filter(p => top2.has(p.id)).length;
        const b2 = r.b.filter(p => top2.has(p.id)).length;
        if (lv.stack && (a2 === 2 || b2 === 2)) return false;
        return true;
      });
      if (matched.length) {
        chosenLevel = lv;
        valid = matched;
        break;
      }
    }

    if (!valid.length) {
      return {
        all, valid: [], preferred: [], fallback: [], pool: [], picks: [],
        top2, bot2, cores, flexCount, sups, chosenLevel: null, levels,
      };
    }

    // R6（不严格规则）：综合分最低的两名不同队。优先满足 R6，不足时按平衡分从高到低补齐
    const r6Ok = r => r.a.filter(p => bot2.has(p.id)).length === 1 && r.b.filter(p => bot2.has(p.id)).length === 1;
    const byScore = (x, y) => (y.score - x.score) || (x.diff - y.diff);
    const preferred = valid.filter(r6Ok).sort(byScore);
    const fallback = valid.filter(r => !r6Ok(r)).sort(byScore);
    const pool = [...preferred, ...fallback];
    const picks = pool.slice(0, 3);

    return {
      all, valid, preferred, fallback, pool, picks,
      top2, bot2, cores, flexCount, sups, chosenLevel, levels,
    };
  }

  function normName(s) {
    return String(s == null ? "" : s).replace(/[\uE000-\uF8FF\s]/g, "").toLowerCase();
  }

  function playerByName(raw, players) {
    const key = normName(raw);
    if (!key) return null;
    const list = Array.isArray(players) ? players : [];
    const candidates = list.filter(p => normName(p.name) === key);
    return candidates.length === 1 ? candidates[0] : null;
  }

  function validateDisplayMatch(inp, players, rollPoolIds) {
    const payload = inp || {};
    const aNames = Array.isArray(payload.team_a) ? payload.team_a : [];
    const bNames = Array.isArray(payload.team_b) ? payload.team_b : [];
    if (aNames.length !== 5 || bNames.length !== 5) {
      return { ok: false, error: "每队必须正好 5 人" };
    }
    const a = [], b = [];
    for (const n of aNames) {
      const p = playerByName(n, players);
      if (!p) return { ok: false, error: `未知玩家：${n}` };
      a.push(p);
    }
    for (const n of bNames) {
      const p = playerByName(n, players);
      if (!p) return { ok: false, error: `未知玩家：${n}` };
      b.push(p);
    }
    const all = [...a, ...b];
    if (new Set(all.map(p => p.id)).size !== 10) {
      return { ok: false, error: "10 个玩家必须互不重复" };
    }
    const pool = rollPoolIds instanceof Set ? rollPoolIds : new Set(rollPoolIds || []);
    if (all.some(p => !pool.has(p.id))) {
      return { ok: false, error: "只能使用当前已选的 10 人" };
    }
    return { ok: true, split: evaluateSplit(a, b) };
  }

  function toSet(v) {
    if (!v) return new Set();
    return v instanceof Set ? v : new Set(v);
  }

  function computeAuditRows(r, top2, lv, bot2, cores, flexCount) {
    const topSet = toSet(top2);
    const botSet = toSet(bot2);
    const level = lv || { diff: 10, lo: 0.45, hi: 0.55, stack: true };
    const cnt = (team, set) => team.filter(p => set.has(p.id)).length;
    const a2 = cnt(r.a, topSet), b2 = cnt(r.b, topSet);
    const rows = [];

    // R1 名单结构：非硬门槛，不满足记 WARN。cores 未提供时（旧调用）不显示这一行
    if (typeof cores === "number") {
      const fc = flexCount || 0;
      rows.push([
        "R1 名单结构",
        "建议 6 核 + 4 辅（非硬性）",
        `${cores} 核 + ${10 - cores - fc} 辅${fc ? ` + ${fc} 全能` : ""}`,
        cores <= 6 && cores + fc >= 6 ? "PASS" : "WARN",
      ]);
    }

    const fillWhoA = Array.isArray(r.fillWhoA) ? r.fillWhoA : [];
    const fillWhoB = Array.isArray(r.fillWhoB) ? r.fillWhoB : [];
    const stacked = a2 === 2 || b2 === 2;
    const r5Status = !stacked ? "PASS" : (level.stack === false ? "WARN" : "FAIL");

    rows.push(
      [
        "R2 每队结构",
        "两队核心数差 ≤ 1（全能补位）",
        `A ${r.ca}核${5 - r.ca}辅 / B ${r.cb}核${5 - r.cb}辅` +
          (r.fillA && fillWhoA.length ? `（A 由 ${fillWhoA.join("、")} 补核）` : "") +
          (r.fillB && fillWhoB.length ? `（B 由 ${fillWhoB.join("、")} 补核）` : ""),
        r.r2ok !== false ? "PASS" : "FAIL",
      ],
      [
        "R3 均分差",
        `≤ ${level.diff}`,
        `${r.diff.toFixed(1)}`,
        r.diff <= level.diff ? "PASS" : "FAIL",
      ],
      [
        "R4 预测胜率",
        `${(level.lo * 100).toFixed(0)}%–${(level.hi * 100).toFixed(0)}%`,
        `${(r.pa * 100).toFixed(1)}% / ${((1 - r.pa) * 100).toFixed(1)}%`,
        r.pa >= level.lo && r.pa <= level.hi ? "PASS" : "FAIL",
      ],
      [
        "R5 不堆叠",
        level.stack === false ? "前 2 名不同队（已放宽）" : "前 2 名不同队",
        `A${a2} / B${b2}`,
        r5Status,
      ]
    );

    // R6 后 2 名不同队：不严格规则，不满足记 WARN；bot2 缺失时不显示
    if (botSet.size) {
      const a6 = cnt(r.a, botSet), b6 = cnt(r.b, botSet);
      rows.push([
        "R6 后 2 名分开",
        "后 2 名不同队（非严格）",
        `A${a6} / B${b6}`,
        a6 === 1 && b6 === 1 ? "PASS" : "WARN",
      ]);
    }
    return rows;
  }

  function formatSelectionHint(selectedPlayers) {
    const list = Array.isArray(selectedPlayers) ? selectedPlayers.filter(Boolean) : [];
    const n = list.length;
    if (n > 10) return `（已选 ${n} 人，请反选掉 ${n - 10} 人）`;
    if (n < 10) return `（还差 ${10 - n} 人）`;
    const { cores, sups, flexCount } = roleCounts(list);
    return `（当前 ${cores} 核 + ${sups} 辅${flexCount ? ` + ${flexCount} 全能` : ""}）`;
  }

  function winnerInfo(winnerOrRadiantWin) {
    let w = winnerOrRadiantWin;
    if (w && typeof w === "object") {
      w = w.winner !== undefined ? w.winner : w.radiant_win;
    }
    if (w === "radiant" || w === true) {
      return { winner: "radiant", short: "天辉胜", long: "天辉胜利", cls: "mi-win" };
    }
    if (w === "dire" || w === false) {
      return { winner: "dire", short: "夜魇胜", long: "夜魇胜利", cls: "mi-loss" };
    }
    return { winner: null, short: "胜负未知", long: "胜负未知", cls: "mi-unknown" };
  }

  function pickDemoIds(players) {
    const list = Array.isArray(players) ? players : [];
    const cores = list.filter(p => p.role === "核心").slice(0, 6);
    const sups = list.filter(p => p.role === "酱油").slice(0, 4);
    const selected = new Set([...cores, ...sups].map(p => p.id));
    if (selected.size < 10 && list.length >= 10) {
      for (const p of list) {
        if (selected.size >= 10) break;
        selected.add(p.id);
      }
    }
    return [...selected];
  }

  return {
    ROLL_LEVELS,
    combinations,
    expected,
    roleCounts,
    evaluateSplit,
    buildSplits,
    selectRollLineups,
    normName,
    playerByName,
    validateDisplayMatch,
    computeAuditRows,
    formatSelectionHint,
    winnerInfo,
    pickDemoIds,
  };
});
