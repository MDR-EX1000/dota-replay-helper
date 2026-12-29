/* Main browser UI logic for Dota 2 practice-match statistics, Roll, AI assistant, and replay upload. */
function loadSavedRatingMode() {
  try {
    const saved = localStorage.getItem("ratingMode");
    if (saved && ReplayRoll.RATING_MODES[saved]) return saved;
  } catch (_) {}
  return ReplayRoll.DEFAULT_RATING_MODE;
}
const state = {
  ratingMode: loadSavedRatingMode(),
  selected: new Set(PLAYERS.map(p => p.id)),
  results: [],
  resultsHtml: "",
  rollPool: [],
  rollTop2: [],
  rollBot2: [],
  rollCoreTop2: [],
  adopted: null,
  ai: { messages: [], busy: false, open: false, cards: {} },
};
ReplayRoll.applyRatingMode(PLAYERS, state.ratingMode);
const $ = (id) => document.getElementById(id);

function activeRatingMode() {
  return ReplayRoll.getRatingMode(state.ratingMode);
}
function ratingBreakdownTip(p) {
  if (!p || !p.modes || !p.modes.balanced || !p.modes.inhouse || !p.modes.ladder) return "";
  const b = p.modes.balanced, ih = p.modes.inhouse, ld = p.modes.ladder;
  const fmtSigned = v => (Number(v) >= 0 ? "+" : "") + Number(v).toFixed(1);
  const avgSc = b.avg_match_score == null ? "-" : Number(b.avg_match_score).toFixed(2);
  return `标准均衡 ${b.rating.toFixed(1)}（MMR底 ${b.mmr_prior.toFixed(1)} · 胜负修正 ${fmtSigned(b.bt_delta)} · 多维表现 ${b.perf.toFixed(1)} / 单局均 ${avgSc}）\n`
    + `对黑实战 ${ih.rating.toFixed(1)}（MMR底 ${ih.mmr_prior.toFixed(1)} · 胜负修正 ${fmtSigned(ih.bt_delta)} · 多维表现 ${ih.perf.toFixed(1)}）\n`
    + `天梯主导 ${ld.rating.toFixed(1)}（MMR底 ${ld.mmr_prior.toFixed(1)} · 胜负修正 ${fmtSigned(ld.bt_delta)} · 多维表现 ${ld.perf.toFixed(1)}）`;
}
function syncRatingModeUI() {
  const mode = activeRatingMode();
  document.querySelectorAll("[data-rating-mode]").forEach(btn => {
    const active = btn.dataset.ratingMode === mode.key;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  });
  const barHtml = `<span class="mode-tag ${mode.key}">${esc(mode.label)}</span>` +
    `<span class="mode-desc">${esc(mode.desc)} · ${esc(mode.hint)}</span>`;
  if ($("statsModeBar")) $("statsModeBar").innerHTML = barHtml;
  if ($("rollModeBar")) $("rollModeBar").innerHTML = barHtml;
}
function setRatingMode(modeKey) {
  const mode = ReplayRoll.applyRatingMode(PLAYERS, modeKey);
  state.ratingMode = mode.key;
  try { localStorage.setItem("ratingMode", mode.key); } catch (_) {}
  syncRatingModeUI();
  renderStats();
  renderBioWall();
  renderPlayers();
  if (typeof profileUI !== "undefined" && profileUI && typeof profileUI.refresh === "function") {
    profileUI.refresh();
  }
  if (state.results.length && state.selected.size === 10) {
    roll();
  }
}

/* ---------- Tabs ---------- */
document.querySelectorAll(".tab").forEach(btn => {
  btn.onclick = () => navigateTab(btn.dataset.tab);
});
function showTab(name) {
  document.querySelectorAll(".tab").forEach(b => {
    const active = b.dataset.tab === name;
    b.classList.toggle("active", active);
    if (active && typeof b.scrollIntoView === "function") {
      try { b.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" }); }
      catch (_) { b.scrollIntoView({ block: "nearest", inline: "center" }); }
    }
  });
  document.querySelectorAll(".pane").forEach(p => p.classList.toggle("active", p.id === "pane-" + name));
  if (name === "match" && MATCHES.length && !matchState.initialized) initMatchTab();
  if (name === "upload") warmUpUpload();
}

function navigateTab(name) {
  if (name === "profile") {
    location.hash = "player=" + encodeURIComponent(profileUI.id || (PLAYERS[0] && PLAYERS[0].id) || "") + "&view=overview";
  } else if (name === "match" && MATCHES.length) {
    location.hash = "match=" + encodeURIComponent(matchState.id || MATCHES[0].id) + "&sub=" + matchState.sub;
  } else {
    location.hash = "tab=" + name;
  }
}
function playerLink(p) {
  return `<a class="player-link player-identity" href="#player=${encodeURIComponent(p.id)}&view=overview">${playerAvatar(p)}<span>${esc(p.name)}</span></a>`;
}

/* ---------- 数据统计 ---------- */
function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
function playerAvatar(p) {
  const url = String(p.avatar || "");
  const safe = /^https:\/\/(?:[a-z0-9-]+\.)*steamstatic\.com\//i.test(url) || /^https:\/\/steamcdn-a\.akamaihd\.net\//i.test(url);
  const initial = Array.from(String(p.name || "?").trim())[0] || "?";
  return `<span class="player-avatar" aria-hidden="true"><span>${esc(initial)}</span>${safe ? `<img data-steam-avatar src="${esc(url)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ""}</span>`;
}
function gameImage(url, kind = "item") {
  if (!/^https:\/\/(?:[a-z0-9-]+\.)*steamstatic\.com\//i.test(url || "")) return "";
  return `<img ${kind === "hero" ? "data-hero-image" : "data-item-image"} class="${kind === "hero" ? "match-hero-image" : "item-icon"}" src="${esc(url)}" alt="" loading="lazy">`;
}
document.addEventListener("error", event => {
  if (event.target.matches && event.target.matches("img[data-steam-avatar], img[data-hero-image], img[data-item-image]")) event.target.remove();
}, true);
const BIO_MAP = new Map(
  (typeof BIOGRAPHIES !== "undefined" && Array.isArray(BIOGRAPHIES) ? BIOGRAPHIES : [])
    .filter(x => x && x.id)
    .map(x => [x.id, x])
);
function calibratedMmrOf(p) {
  const entry = p && BIO_MAP.get(p.id);
  const v = entry && entry.calibrated_mmr;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function bioBgOf(playerId) {
  if (!playerId || typeof BIO_BG_MAP !== "object" || !BIO_BG_MAP) return "";
  const url = BIO_BG_MAP[playerId];
  return (typeof url === "string" && /^assets\/bio-bg\/p_[a-f0-9]{24}\.webp(?:\?v=\d+)?$/.test(url)) ? url : "";
}
function calMmrTip(p) {
  const cal = calibratedMmrOf(p);
  if (cal == null) return "样本不足或暂未校准（满 10 场解锁）";
  const reg = p.mmrNum;
  if (reg == null) return `内战校准 MMR ${cal} · 点击查看《对黑人物志》`;
  const diff = cal - reg;
  const dStr = diff > 0 ? `+${diff}` : diff < 0 ? String(diff) : "持平";
  return `天梯登记 ${reg} → 内战校准 ${cal}（${dStr}）· 点击查看《对黑人物志》`;
}

const STAT_COLUMNS = [
  { key: "name", label: "玩家", type: "str", cls: "name", fmt: p => playerLink(p) + (p.identity_status === "unresolved" ? ' <span class="badge prov">身份待确认</span>' : "") },
  { key: "rating", label: "综合", type: "num", fmt: p => p.rating.toFixed(1) },
  { key: "games", label: "场次", type: "num", fmt: p => p.games },
  { key: "wins", label: "胜-负", type: "num", fmt: p => `${p.wins}-${p.losses}`, get: p => p.wins },
  { key: "winRate", label: "胜率", type: "num", fmt: p => {
    if (p.winRate == null) return "暂无数据";
    const text = nfmt(p.winRate, 1) + "%";
    if (p.winRate >= 55) return `<span class="wr-high">${text}</span>`;
    if (p.winRate <= 45) return `<span class="wr-low">${text}</span>`;
    return text;
  } },
  { key: "role", label: "定位", type: "str", fmt: p => p.roleDisplay || p.role,
    clsFn: p => (p.roleDisplay || p.role).startsWith("全能") ? "role-swing" : p.role === "核心" ? "role-core" : "role-sup" },
  { key: "coreRate", label: "核心率", type: "num", get: p => parseFloat(p.coreRate), fmt: p => p.coreRate },
  { key: "rankAll", label: "全场排名", type: "num", fmt: p => nfmt(p.rankAll, 2) },
  { key: "rankTeam", label: "队内排名", type: "num", fmt: p => nfmt(p.rankTeam, 2) },
  { key: "kda", label: "KDA", type: "num", fmt: p => nfmt(p.kda, 2) },
  { key: "kd", label: "平均K/D/A", type: "num", get: p => p.kda, fmt: p => esc(p.kd) },
  { key: "gpm", label: "GPM", type: "num", fmt: p => nfmt(p.gpm, 1) },
  { key: "xpm", label: "XPM", type: "num", fmt: p => nfmt(p.xpm, 1) },
  { key: "nwK", label: "净资产(K)", type: "num", fmt: p => nfmt(p.nwK, 1) },
  { key: "dmgK", label: "造成伤害(K)", type: "num", fmt: p => nfmt(p.dmgK, 1) },
  { key: "dmgTakenK", label: "承受伤害(K)", type: "num", fmt: p => nfmt(p.dmgTakenK, 1) },
  { key: "dmgGold", label: "伤害/经济", type: "num", fmt: p => nfmt(p.dmgGold, 2) },
  { key: "takenGold", label: "承伤/经济", type: "num", fmt: p => nfmt(p.takenGold, 2) },
  { key: "mmr", label: "MMR", type: "num", get: p => p.mmrNum, fmt: p => p.mmr },
  { key: "calMmr", label: "校准MMR", type: "num", cls: "cal-mmr-col",
    get: p => calibratedMmrOf(p),
    fmt: p => {
      const cal = calibratedMmrOf(p);
      if (cal == null) return '<span class="cal-mmr-empty">-</span>';
      return `<a class="cal-mmr-link" href="#bio=${encodeURIComponent(p.id)}">${cal}</a>`;
    } },
  { key: "heroes", label: "常用英雄", type: "str", cls: "heroes",
    fmt: p => `<span title="${esc(p.heroes)}">${esc(p.heroes)}</span>` },
];
const statsSort = { key: "winRate", dir: -1 };
const statsFilter = { query: "", role: "all" };

function fmtHeroWinRate(wr) {
  if (wr == null) return "暂无数据";
  const text = nfmt(wr, 1) + "%";
  if (wr >= 55) return `<span class="wr-high">${text}</span>`;
  if (wr <= 45) return `<span class="wr-low">${text}</span>`;
  return text;
}

/* ---------- 英雄统计 ---------- */
const HERO_COLUMNS = [
  { key: "name", label: "英雄", type: "str", left: true,
    fmt: h => `<a class="hero-link hero-name" href="#hero=${encodeURIComponent(h.key)}">${gameImage(h.image, "hero")}${esc(h.name)}</a>` },
  { key: "games", label: "出场", type: "num", fmt: h => h.games },
  { key: "pick_rate", label: "出场率", type: "num", fmt: h => nfmt(h.pick_rate, 1) + "%" },
  { key: "wins", label: "胜-负", type: "num", fmt: h => `${h.wins}-${h.losses}` },
  { key: "win_rate", label: "胜率", type: "num", fmt: h => fmtHeroWinRate(h.win_rate) },
  { key: "user_count", label: "使用人数", type: "num", fmt: h => h.user_count },
  { key: "top_user", label: "谁最爱玩", type: "str", left: true,
    get: h => h.users[0] ? h.users[0].name : "",
    fmt: h => h.users[0] ? heroUserHtml(h.users[0], `${h.users[0].games} 场`) : "-" },
  { key: "mainstay", label: "人柱力", type: "num", left: true,
    get: h => h.mainstay ? h.mainstay.win_rate : null,
    fmt: h => h.mainstay ? heroUserHtml(h.mainstay, `${nfmt(h.mainstay.win_rate, 1)}% · ${h.mainstay.games} 场`) : `<span class="hero-vacant">虚位以待</span>` },
];
function heroUserHtml(user, note) {
  return `<span class="hero-user">${playerAvatar(user)}<span>${esc(user.name)}</span><span class="top-user-n">${esc(note)}</span></span>`;
}
const heroSort = { key: "games", dir: -1 };

function heroMinGames() {
  const n = parseInt($("heroMin").value, 10);
  return Number.isFinite(n) && n > 0 ? n : 1;
}
function sortHeroes(key) {
  const col = HERO_COLUMNS.find(c => c.key === key);
  if (heroSort.key === key) heroSort.dir *= -1;
  else { heroSort.key = key; heroSort.dir = col.type === "num" ? -1 : 1; }
  renderHeroes();
}
function renderHeroes() {
  $("heroTotal").textContent = HERO_STATS.total;
  $("heroHead").innerHTML = "<tr>" + HERO_COLUMNS.map(c => {
    const active = heroSort.key === c.key;
    const arrow = active ? (heroSort.dir < 0 ? " ▼" : " ▲") : "";
    const cls = [c.left ? "left" : "", active ? "sort-active" : ""].filter(Boolean).join(" ");
    return `<th class="${cls}" onclick="sortHeroes('${c.key}')">${c.label}${arrow}</th>`;
  }).join("") + "</tr>";
  const min = heroMinGames();
  const col = HERO_COLUMNS.find(c => c.key === heroSort.key);
  const all = HERO_STATS.heroes;
  const rows = all.filter(h => h.games >= min).sort((a, b) => {
    const va = col.get ? col.get(a) : a[col.key], vb = col.get ? col.get(b) : b[col.key];
    let r;
    if (col.type === "num") {
      const am = va == null, bm = vb == null;
      if (am || bm) return am && bm ? 0 : am ? 1 : -1;
      r = (va - vb) * heroSort.dir;
    } else r = String(va).localeCompare(String(vb), "zh") * heroSort.dir;
    return r || b.games - a.games || a.key.localeCompare(b.key);
  });
  $("heroShown").textContent = `显示 ${rows.length} / ${all.length} 个英雄`;
  $("heroBody").innerHTML = rows.length
    ? rows.map(h => "<tr>" + HERO_COLUMNS.map(c => `<td class="${c.left ? "left" : "num"}">${c.fmt(h)}</td>`).join("") + "</tr>").join("")
    : `<tr><td colspan="${HERO_COLUMNS.length}" class="empty">没有出场不少于 ${min} 场的英雄，调低上方的最少出场场次试试</td></tr>`;
}
function heroSideCard(label, row, sideCls) {
  return `<div class="hero-kpi ${sideCls || ""}"><div class="k">${label}</div><div class="v">${row.win_rate == null ? "暂无" : nfmt(row.win_rate, 1) + "%"}</div>
    <div class="hero-shown">${row.games} 场 · ${row.wins}-${row.losses}</div></div>`;
}
function heroMatchupTable(title, rows, emptyText) {
  return `<div><h3 class="hero-sub">${title}</h3>
    <div class="table-wrap"><table>
      <thead><tr><th class="left">对手英雄</th><th>交手</th><th>胜-负</th><th>胜率</th></tr></thead>
      <tbody>${rows.length ? rows.map(r => `<tr>
        <td class="left"><a class="hero-link hero-name" href="#hero=${encodeURIComponent(r.key)}">${gameImage(r.image, "hero")}${esc(r.name)}</a></td>
        <td>${r.games}</td><td>${r.wins}-${r.losses}</td><td>${fmtHeroWinRate(r.win_rate)}</td></tr>`).join("")
        : `<tr><td colspan="4" class="empty">${emptyText}</td></tr>`}</tbody>
    </table></div></div>`;
}
function renderHeroDetail(key) {
  const h = HERO_STATS.heroes.find(x => x.key === key);
  const box = $("heroDetail");
  if (!h) { showHeroList(); return; }
  $("heroList").hidden = true;
  box.hidden = false;
  box.innerHTML = `
    <a class="hero-back" href="#tab=hero">&larr; 返回英雄列表</a>
    <div class="hero-detail-banner">
      <h2><span class="hero-name">${gameImage(h.image, "hero")}${esc(h.name)}</span></h2>
      <div class="sub">
        <span class="sub-pill">总出场 <b>${h.games}</b> 场</span>
        <span class="sub-pill">出场率 <b>${nfmt(h.pick_rate, 1)}%</b></span>
        <span class="sub-pill">使用者 <b>${h.user_count}</b> 人</span>
      </div>
    </div>
    <div class="hero-kpis">
      <div class="hero-kpi"><div class="k">出场</div><div class="v">${h.games}</div></div>
      <div class="hero-kpi"><div class="k">出场率</div><div class="v">${nfmt(h.pick_rate, 1)}%</div></div>
      <div class="hero-kpi"><div class="k">胜-负</div><div class="v">${h.wins}-${h.losses}</div></div>
      <div class="hero-kpi"><div class="k">胜率</div><div class="v">${fmtHeroWinRate(h.win_rate)}</div></div>
      ${heroSideCard('天辉胜率', h.sides.radiant, 'side-radiant')}
      ${heroSideCard('夜魇胜率', h.sides.dire, 'side-dire')}
    </div>
    <div class="hero-matchups">
      ${heroMatchupTable('克制榜 <span class="hero-shown">至少交手 3 场，胜率 ≥60%</span>', h.counters, '暂无显著克制关系')}
      ${heroMatchupTable('被克榜 <span class="hero-shown">至少交手 3 场，胜率 ≤40%</span>', h.countered_by, '暂无显著被克关系')}
    </div>
    <h3 class="hero-sub">谁在玩</h3>
    <div class="table-wrap"><table class="hero-table hero-users">
      <thead><tr><th class="left">玩家</th><th>出场</th><th>胜-负</th><th>胜率</th></tr></thead>
      <tbody>${h.users.map(u => `<tr>
        <td class="left">${u.id ? `<a class="player-link" href="#player=${encodeURIComponent(u.id)}&view=overview">${playerAvatar(u)}${esc(u.name)}</a>` : heroUserHtml(u, "")}</td>
        <td>${u.games}</td><td>${u.wins}-${u.losses}</td>
        <td>${u.win_rate == null ? "暂无数据" : nfmt(u.win_rate, 1) + "%"}</td></tr>`).join("")}</tbody>
    </table></div>
    <h3 class="hero-sub">对局记录（最新在前）</h3>
    <div class="table-wrap"><table class="hero-table hero-records">
      <thead><tr><th class="left">日期</th><th class="left">玩家</th><th>阵营</th><th>结果</th><th>比赛</th></tr></thead>
      <tbody>${h.records.map(r => `<tr>
        <td class="left date">${esc(r.date)}</td><td class="left"><span class="hero-user">${playerAvatar({name:r.player,avatar:r.avatar})}<span>${esc(r.player)}</span></span></td>
        <td>${r.team === "radiant" ? "天辉" : r.team === "dire" ? "夜魇" : "-"}</td>
        <td>${r.win === true ? "胜" : r.win === false ? "负" : "-"}</td>
        <td><a href="#match=${encodeURIComponent(r.match)}&sub=overview">查看</a></td></tr>`).join("")}</tbody>
    </table></div>`;
}
function showHeroList() {
  $("heroDetail").hidden = true;
  $("heroList").hidden = false;
}
$("heroMin").addEventListener("input", renderHeroes);

function sortStats(key) {
  const col = STAT_COLUMNS.find(c => c.key === key);
  if (statsSort.key === key) statsSort.dir *= -1;
  else { statsSort.key = key; statsSort.dir = col.type === "num" ? -1 : 1; }
  renderStats();
}

function renderStatsKpis() {
  const host = $("statsKpis");
  if (!host) return;
  const mode = activeRatingMode();
  const withWr = PLAYERS.filter(p => p.winRate != null);
  const bestWr = withWr.length ? [...withWr].sort((a, b) => (b.winRate - a.winRate) || (b.games - a.games))[0] : null;
  const topRated = PLAYERS.length ? [...PLAYERS].sort((a, b) => b.rating - a.rating)[0] : null;
  host.innerHTML = `
    <div class="stats-kpi"><div class="k">录入场次</div><div class="v">${MATCH_COUNT}</div><div class="s">对黑有效对局</div></div>
    <div class="stats-kpi"><div class="k">活跃选手</div><div class="v">${PLAYERS.length}</div><div class="s">已统计档案</div></div>
    <div class="stats-kpi accent"><div class="k">最高胜率</div><div class="v">${bestWr ? nfmt(bestWr.winRate, 1) + "%" : "暂无"}</div><div class="s">${bestWr ? esc(bestWr.name) + " · " + bestWr.wins + "-" + bestWr.losses : "暂无胜负数据"}</div></div>
    <div class="stats-kpi gold"><div class="k">榜首综合分 · ${esc(mode.short)}</div><div class="v">${topRated ? topRated.rating.toFixed(1) : "暂无"}</div><div class="s">${topRated ? esc(topRated.name) + " · " + esc(topRated.roleDisplay || topRated.role) : "暂无评分"}</div></div>`;
}

function matchesStatsRole(p, role) {
  if (role === "all") return true;
  const disp = p.roleDisplay || p.role;
  const isFlex = !!p.flex || disp.startsWith("全能");
  if (role === "全能") return isFlex;
  if (role === "核心") return !isFlex && p.role === "核心";
  if (role === "酱油") return !isFlex && p.role === "酱油";
  return disp === role;
}

function renderStats() {
  if ($("matchCount")) $("matchCount").textContent = MATCH_COUNT;
  if ($("playerCount")) $("playerCount").textContent = PLAYERS.length;
  renderStatsKpis();

  $("statsHead").innerHTML = "<tr>" + STAT_COLUMNS.map(c => {
    const active = statsSort.key === c.key;
    const arrow = active ? (statsSort.dir < 0 ? " ▼" : " ▲") : "";
    const align = (c.cls === "name" || c.cls === "heroes") ? "left" : "";
    const cls = [align, active ? "sort-active" : ""].filter(Boolean).join(" ");
    return `<th class="${cls}" onclick="sortStats('${c.key}')">${c.label}${arrow}</th>`;
  }).join("") + "</tr>";

  const col = STAT_COLUMNS.find(c => c.key === statsSort.key) || STAT_COLUMNS[4];
  const q = statsFilter.query.trim().toLowerCase();
  const filtered = PLAYERS.filter(p => {
    if (!matchesStatsRole(p, statsFilter.role)) return false;
    if (!q) return true;
    return String(p.name || "").toLowerCase().includes(q) || String(p.heroes || "").toLowerCase().includes(q);
  });
  const rows = [...filtered].sort((a, b) => {
    let va = col.get ? col.get(a) : a[col.key];
    let vb = col.get ? col.get(b) : b[col.key];
    if (col.type === "num") {
      const aMissing = va === null || va === undefined || va === "" || Number.isNaN(Number(va));
      const bMissing = vb === null || vb === undefined || vb === "" || Number.isNaN(Number(vb));
      if (aMissing && bMissing) return 0;
      if (aMissing) return 1;
      if (bMissing) return -1;
      return (Number(va) - Number(vb)) * statsSort.dir;
    }
    return String(va).localeCompare(String(vb), "zh") * statsSort.dir;
  });

  $("statsBody").innerHTML = rows.length ? rows.map(p => "<tr>" + STAT_COLUMNS.map(c => {
    const cls = c.clsFn ? c.clsFn(p) : (c.cls || "");
    const sampleFields = {gpm:"gold_per_min", xpm:"xp_per_min", kda:"kda", dmgGold:"dmg_gold"};
    const sample = p.samples && p.samples[sampleFields[c.key]];
    const note = c.key === "rating"
      ? ratingBreakdownTip(p)
      : c.key === "calMmr"
        ? calMmrTip(p)
        : (sample === undefined ? "" : `有效样本 ${sample}/${p.games} 场`);
    return `<td class="${cls}" title="${esc(note)}">${c.fmt(p)}</td>`;
  }).join("") + "</tr>").join("") : `<tr><td colspan="${STAT_COLUMNS.length}" class="empty">没有符合筛选条件的玩家</td></tr>`;
}

if ($("statsSearch")) {
  $("statsSearch").addEventListener("input", e => {
    statsFilter.query = e.target.value || "";
    renderStats();
  });
}
document.querySelectorAll("#statsRoleFilters .role-pill").forEach(btn => {
  btn.addEventListener("click", () => {
    statsFilter.role = btn.dataset.role || "all";
    document.querySelectorAll("#statsRoleFilters .role-pill").forEach(b => b.classList.toggle("active", b === btn));
    renderStats();
  });
});

/* ---------- 对黑人物志（独立专栏与详情页） ---------- */
const bioWallState = { query: "", role: "all", sort: "calMmr" };
const bioSpotlightState = { offset: 0, revealed: false };
function bioOrderedUnlocked() {
  return PLAYERS.map(p => {
    const entry = BIO_MAP.get(p.id) || null;
    const bio = entry && entry.biography && entry.biography.text ? entry.biography : null;
    const cal = calibratedMmrOf(p);
    return { p, entry, bio, cal };
  }).filter(x => x.bio).sort((a, b) => ((b.cal || 0) - (a.cal || 0)) || (b.p.rating - a.p.rating));
}
function bioDailyPool() {
  // Deterministic non-ranked order by id hash so daily rotation never highlights MMR rank
  const hashStr = s => {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  };
  return bioOrderedUnlocked().sort((a, b) => hashStr(a.p.id) - hashStr(b.p.id));
}
function bioMysteryTitle(bio, playerName) {
  let t = String((bio && bio.title) || "").replace(/\s*[·•]\s*[^·•]+传\s*$/, "").trim();
  if (!t) t = "猜猜这是哪位群友的专属传记？";
  if (playerName) {
    const escaped = playerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    t = t.replace(new RegExp(escaped, "gi"), "TA");
  }
  return t;
}
function bioMysteryTag(tag, playerName) {
  let s = String(tag || "");
  if (playerName) {
    const escaped = playerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    s = s.replace(new RegExp(escaped, "gi"), "TA");
  }
  return s;
}
function renderBioSpotlight() {
  const host = $("bioSpotlight");
  if (!host) return;
  const pool = bioDailyPool();
  if (!pool.length) { host.hidden = true; return; }
  host.hidden = false;
  // Use UTC+8 calendar day so everyone in the group sees the same daily spotlight
  const dayNum = Math.floor((Date.now() + 8 * 3600 * 1000) / 86400000);
  const idx = ((dayNum + bioSpotlightState.offset) % pool.length + pool.length) % pool.length;
  const { p, bio, cal } = pool[idx];
  const mysteryTitle = bioMysteryTitle(bio, p.name);
  const tags = (Array.isArray(bio.tags) ? bio.tags : []).slice(0, 3);
  const tagHtml = tags.map(t => `<span class="bs-tag">${esc(bioSpotlightState.revealed ? t : bioMysteryTag(t, p.name))}</span>`).join("");
  const isToday = bioSpotlightState.offset === 0;
  const roleCls = (p.roleDisplay || p.role).startsWith("全能") ? "swing" : p.role === "核心" ? "core" : "sup";

  if (!bioSpotlightState.revealed) {
    host.classList.remove("revealed", "has-art");
    host.style.removeProperty("--bs-art");
    host.innerHTML = `
      <div class="bs-compact">
        <div class="bs-left">
          <div class="bs-meta-row">
            <span class="bs-eyebrow"><span class="cta-spark" aria-hidden="true">✦</span> ${isToday ? "今日对黑人物志 · 猜猜是谁" : "随机盲盒 · 猜猜是谁"}</span>
            <button type="button" class="bs-shuffle" id="bsShuffleBtn" title="换一位群友猜猜看">换一位 ↻</button>
          </div>
          <h3 class="bs-clue-title">「${esc(mysteryTitle)}」</h3>
          <div class="bs-tags">${tagHtml}</div>
        </div>
        <div class="bs-actions">
          <button type="button" class="bs-cta" id="bsRevealBtn">揭晓 TA 是谁</button>
          <a class="bs-all-link" href="#tab=bio">全部列传 (${pool.length}) →</a>
        </div>
      </div>`;
  } else {
    host.classList.add("revealed");
    const bgUrl = bioBgOf(p.id);
    if (bgUrl) {
      host.classList.add("has-art");
      host.style.setProperty("--bs-art", `url("${bgUrl}")`);
    } else {
      host.classList.remove("has-art");
      host.style.removeProperty("--bs-art");
    }
    const excerpt = String(bio.text || "").split(/[。！？]/)[0] + "。";
    host.innerHTML = `
      <div class="bs-compact">
        <div class="bs-left">
          <div class="bs-meta-row">
            <span class="bs-eyebrow"><span class="cta-spark" aria-hidden="true">✦</span> ${isToday ? "今日对黑人物志 · 已揭晓" : "盲盒人物 · 已揭晓"}</span>
            <button type="button" class="bs-shuffle" id="bsShuffleBtn" title="再抽一位群友">再抽一位 ↻</button>
          </div>
          <div class="bs-reveal-person">
            ${playerAvatar(p)}
            <div class="bs-reveal-copy">
              <div class="bs-reveal-name">
                <b>${esc(p.name)}</b>
                <span class="badge ${roleCls}">${esc(p.roleDisplay || p.role)}</span>
                ${cal != null ? `<span class="bs-reveal-mmr">校准 MMR ${cal}</span>` : ""}
              </div>
              <div class="bs-reveal-title">${esc(bio.title || p.name + " 传")}</div>
            </div>
          </div>
          <p class="bs-excerpt">${esc(excerpt)}</p>
        </div>
        <div class="bs-actions">
          <a class="bs-cta" href="#bio=${encodeURIComponent(p.id)}">读 TA 的人物志 →</a>
          <a class="bs-all-link" href="#tab=bio">全部列传 (${pool.length}) →</a>
        </div>
      </div>`;
  }

  const revealBtn = $("bsRevealBtn");
  if (revealBtn) {
    revealBtn.onclick = () => {
      bioSpotlightState.revealed = true;
      renderBioSpotlight();
    };
  }
  const shuffleBtn = $("bsShuffleBtn");
  if (shuffleBtn) {
    shuffleBtn.onclick = () => {
      bioSpotlightState.offset += 1;
      bioSpotlightState.revealed = false;
      renderBioSpotlight();
    };
  }
}
function renderBioWall() {
  const host = $("bioGrid");
  if (!host) return;
  const unlockedCount = PLAYERS.filter(p => {
    const e = BIO_MAP.get(p.id);
    return e && e.biography && e.biography.text;
  }).length;
  if ($("bioWallSub")) {
    $("bioWallSub").textContent = `已解锁 ${unlockedCount} / ${PLAYERS.length} 位群友传记 · 满 10 场自动收录，点击任意卡片进入独立人物志详情页`;
  }
  const q = bioWallState.query.trim().toLowerCase();
  const rows = PLAYERS.map(p => {
    const entry = BIO_MAP.get(p.id) || null;
    const bio = entry && entry.biography && entry.biography.text ? entry.biography : null;
    const cal = calibratedMmrOf(p);
    const delta = (cal != null && p.mmrNum != null) ? cal - p.mmrNum : null;
    return { p, entry, bio, cal, delta };
  }).filter(item => {
    if (!matchesStatsRole(item.p, bioWallState.role)) return false;
    if (!q) return true;
    const hay = [
      item.p.name,
      item.bio ? item.bio.title : "",
      item.bio && Array.isArray(item.bio.tags) ? item.bio.tags.join(" ") : "",
      item.bio ? item.bio.text : "",
    ].join(" ").toLowerCase();
    return hay.includes(q);
  });

  rows.sort((a, b) => {
    if (!!a.bio !== !!b.bio) return a.bio ? -1 : 1;
    if (bioWallState.sort === "delta") {
      const da = a.delta == null ? -1e9 : a.delta;
      const db = b.delta == null ? -1e9 : b.delta;
      return (db - da) || ((b.cal || 0) - (a.cal || 0));
    }
    if (bioWallState.sort === "winRate") {
      return ((b.p.winRate ?? -1) - (a.p.winRate ?? -1)) || (b.p.games - a.p.games);
    }
    if (bioWallState.sort === "games") {
      return (b.p.games - a.p.games) || ((b.cal || 0) - (a.cal || 0));
    }
    const ca = a.cal == null ? -1 : a.cal;
    const cb = b.cal == null ? -1 : b.cal;
    return (cb - ca) || (b.p.rating - a.p.rating);
  });

  if (!rows.length) {
    host.innerHTML = '<div class="empty">没有匹配的人物传记</div>';
    return;
  }

  host.innerHTML = rows.map(({ p, bio, cal, delta }) => {
    const roleCls = (p.roleDisplay || p.role).startsWith("全能") ? "swing" : p.role === "核心" ? "core" : "sup";
    const wrStr = p.winRate == null ? "暂无胜率" : `${nfmt(p.winRate, 1)}% 胜率`;
    if (!bio) {
      return `<article class="bio-wall-card locked">
        <div class="bw-top">
          <a class="bw-person player-link" href="#bio=${encodeURIComponent(p.id)}">
            ${playerAvatar(p)}
            <div class="bw-person-copy">
              <div class="bw-name"><b>${esc(p.name)}</b><span class="badge ${roleCls}">${esc(p.roleDisplay || p.role)}</span></div>
              <div class="bw-meta">${p.games} 场 · ${wrStr} · 登记 MMR ${p.mmrNum == null ? "-" : p.mmrNum}</div>
            </div>
          </a>
          <span class="bw-lock-pill">${p.games < 10 ? `待解锁 ${p.games}/10 场` : "待生成"}</span>
        </div>
        <p class="bw-locked-msg">${p.games < 10 ? `当前仅录入 ${p.games} 场比赛，满 10 场后自动解锁专属《人物传记》与内战校准 MMR。` : "暂未生成该玩家的人物传记。"}</p>
      </article>`;
    }
    const deltaHtml = delta == null ? "" : `<span class="rp-bio-delta ${delta > 0 ? "up" : delta < 0 ? "down" : "flat"}">${delta > 0 ? "+" + delta : delta < 0 ? delta : "持平"}</span>`;
    const tagsHtml = (Array.isArray(bio.tags) ? bio.tags : []).map(t => `<span class="rp-bio-tag">${esc(t)}</span>`).join("");
    const bgUrl = bioBgOf(p.id);
    if (bgUrl) {
      return `<article class="bio-wall-card has-art">
        <div class="bw-art-stage">
          <img class="bw-art-img" src="${esc(bgUrl)}" alt="" loading="lazy">
          <div class="bw-art-scrim" aria-hidden="true"></div>
          <div class="bw-art-overlay">
            <a class="bw-person player-link" href="#bio=${encodeURIComponent(p.id)}">
              ${playerAvatar(p)}
              <div class="bw-person-copy">
                <div class="bw-name"><b>${esc(p.name)}</b><span class="badge ${roleCls}">${esc(p.roleDisplay || p.role)}</span></div>
                <div class="bw-meta">${p.games} 场 · ${wrStr} · 综合 ${p.rating.toFixed(1)}</div>
              </div>
            </a>
            <h3 class="bw-title"><a href="#bio=${encodeURIComponent(p.id)}">${esc(bio.title || p.name + " 传")}</a></h3>
            ${cal != null ? `<div class="bw-mmr-pill" title="${esc(calMmrTip(p))}"><span>登记 ${p.mmrNum == null ? "-" : p.mmrNum} → 校准</span><strong>${cal}</strong>${deltaHtml}</div>` : ""}
          </div>
        </div>
        <div class="bw-body">
          ${tagsHtml ? `<div class="rp-bio-tags">${tagsHtml}</div>` : ""}
          <p class="bw-text">${esc(bio.text)}</p>
          <div class="bw-foot">
            <a class="bw-primary-link" href="#bio=${encodeURIComponent(p.id)}">阅读人物志全文 →</a>
            <a class="bw-sub-link" href="#player=${encodeURIComponent(p.id)}&view=overview">玩家档案 ↗</a>
          </div>
        </div>
      </article>`;
    }
    return `<article class="bio-wall-card">
      <div class="bw-top">
        <a class="bw-person player-link" href="#bio=${encodeURIComponent(p.id)}">
          ${playerAvatar(p)}
          <div class="bw-person-copy">
            <div class="bw-name"><b>${esc(p.name)}</b><span class="badge ${roleCls}">${esc(p.roleDisplay || p.role)}</span></div>
            <div class="bw-meta">${p.games} 场 · ${wrStr} · 综合 ${p.rating.toFixed(1)}</div>
          </div>
        </a>
        ${cal != null ? `<div class="bw-mmr-box" title="${esc(calMmrTip(p))}">
          <small>登记 ${p.mmrNum == null ? "-" : p.mmrNum} → 校准</small>
          <div class="bw-mmr-val"><strong>${cal}</strong>${deltaHtml}</div>
        </div>` : ""}
      </div>
      <h3 class="bw-title"><a href="#bio=${encodeURIComponent(p.id)}">${esc(bio.title || p.name + " 传")}</a></h3>
      ${tagsHtml ? `<div class="rp-bio-tags">${tagsHtml}</div>` : ""}
      <p class="bw-text">${esc(bio.text)}</p>
      <div class="bw-foot">
        <a class="bw-primary-link" href="#bio=${encodeURIComponent(p.id)}">阅读人物志全文 →</a>
        <a class="bw-sub-link" href="#player=${encodeURIComponent(p.id)}&view=overview">玩家档案 ↗</a>
      </div>
    </article>`;
  }).join("");
}
function showBioList() {
  if ($("bioDetail")) $("bioDetail").hidden = true;
  if ($("bioList")) $("bioList").hidden = false;
}
function renderBioDetail(playerId) {
  const host = $("bioDetail");
  if (!host) return;
  const p = PLAYERS.find(x => x.id === playerId);
  if ($("bioList")) $("bioList").hidden = true;
  host.hidden = false;
  if (!p) {
    host.innerHTML = `<div class="bd-topbar"><a class="hero-back" href="#tab=bio">&larr; 返回对黑人物志</a></div><div class="empty">找不到该玩家的人物志记录。</div>`;
    return;
  }
  const entry = BIO_MAP.get(p.id) || null;
  const bio = entry && entry.biography && entry.biography.text ? entry.biography : null;
  const cal = calibratedMmrOf(p);
  const delta = (cal != null && p.mmrNum != null) ? cal - p.mmrNum : null;
  const roleCls = (p.roleDisplay || p.role).startsWith("全能") ? "swing" : p.role === "核心" ? "core" : "sup";
  const wrStr = p.winRate == null ? "暂无胜率" : `${nfmt(p.winRate, 1)}% 胜率`;
  const deltaHtml = delta == null ? "" : `<span class="rp-bio-delta ${delta > 0 ? "up" : delta < 0 ? "down" : "flat"}">${delta > 0 ? "+" + delta : delta < 0 ? delta : "持平"}</span>`;

  const unlocked = bioOrderedUnlocked();
  const idx = unlocked.findIndex(x => x.p.id === p.id);
  const prev = idx > 0 ? unlocked[idx - 1] : null;
  const next = idx >= 0 && idx + 1 < unlocked.length ? unlocked[idx + 1] : null;
  const pager = (prev || next) ? `<nav class="bd-pager" aria-label="人物志翻页">
    ${prev ? `<a class="bd-page-btn" href="#bio=${encodeURIComponent(prev.p.id)}">← 上一位：<b>${esc(prev.p.name)}</b></a>` : "<span></span>"}
    ${next ? `<a class="bd-page-btn" href="#bio=${encodeURIComponent(next.p.id)}">下一位：<b>${esc(next.p.name)}</b> →</a>` : "<span></span>"}
  </nav>` : "";

  if (!bio) {
    host.innerHTML = `
      <div class="bd-topbar">
        <a class="hero-back" href="#tab=bio">&larr; 返回对黑人物志</a>
        <a class="bd-profile-link" href="#player=${encodeURIComponent(p.id)}&view=overview">查看玩家数据档案 ↗</a>
      </div>
      <section class="rp-card rp-bio-card rp-bio-locked">
        <div class="bd-hero-top">
          <div class="bw-person">${playerAvatar(p)}<div class="bw-person-copy"><div class="bw-name"><b>${esc(p.name)}</b><span class="badge ${roleCls}">${esc(p.roleDisplay || p.role)}</span></div><div class="bw-meta">${p.games} 场 · ${wrStr} · 登记 MMR ${p.mmrNum == null ? "-" : p.mmrNum}</div></div></div>
          <span class="bw-lock-pill">${p.games < 10 ? `待解锁 ${p.games}/10 场` : "待生成"}</span>
        </div>
        <p class="bw-locked-msg" style="margin-top:12px">${p.games < 10 ? `当前仅录入 ${p.games} 场比赛，满 10 场后自动解锁专属《人物传记》、深度复盘与内战校准 MMR。` : "暂未生成该玩家的人物传记。"}</p>
      </section>`;
    window.scrollTo({ top: 0, behavior: "instant" });
    return;
  }

  const tagsHtml = (Array.isArray(bio.tags) ? bio.tags : []).map(t => `<span class="rp-bio-tag">${esc(t)}</span>`).join("");
  const bgUrl = bioBgOf(p.id);
  const mdHtml = (entry && entry.content && window.ReplayProfiles && typeof window.ReplayProfiles.renderMarkdown === "function")
    ? window.ReplayProfiles.renderMarkdown(entry.content)
    : "";

  const heroHtml = bgUrl ? `
      <header class="bd-hero has-art">
        <div class="bd-art-stage">
          <img class="bd-art-img" src="${esc(bgUrl)}" alt="" loading="eager">
          <div class="bd-art-scrim" aria-hidden="true"></div>
          <div class="bd-art-overlay">
            <div class="bd-person">
              ${playerAvatar(p)}
              <div class="bd-person-copy">
                <div class="bio-wall-eyebrow">INHOUSE CHRONICLES · 对黑人物志</div>
                <div class="bd-name-row">
                  <h2>${esc(p.name)}</h2>
                  <span class="badge ${roleCls}">${esc(p.roleDisplay || p.role)}</span>
                </div>
                <div class="bw-meta">${p.games} 场 · ${p.wins} 胜 ${p.losses} 负 · ${wrStr} · 综合 ${p.rating.toFixed(1)}</div>
              </div>
            </div>
            <h3 class="bd-title">${esc(bio.title || p.name + " 传")}</h3>
            ${tagsHtml ? `<div class="rp-bio-tags">${tagsHtml}</div>` : ""}
            ${cal != null ? `<div class="bd-mmr-panel">
              <div><small>天梯登记 MMR</small><strong>${p.mmrNum == null ? "未登记" : p.mmrNum}</strong></div>
              <div class="rp-bio-arrow" aria-hidden="true">→</div>
              <div><small>内战校准 MMR</small><strong class="gold">${cal}</strong>${deltaHtml}</div>
            </div>` : ""}
          </div>
        </div>
        <div class="bd-hero-body">
          <p class="bd-lead">${esc(bio.text)}</p>
        </div>
      </header>` : `
      <header class="bd-hero">
        <div class="bd-hero-top">
          <div class="bd-person">
            ${playerAvatar(p)}
            <div class="bd-person-copy">
              <div class="bio-wall-eyebrow">INHOUSE CHRONICLES · 对黑人物志</div>
              <div class="bd-name-row">
                <h2>${esc(p.name)}</h2>
                <span class="badge ${roleCls}">${esc(p.roleDisplay || p.role)}</span>
              </div>
              <div class="bw-meta">${p.games} 场 · ${p.wins} 胜 ${p.losses} 负 · ${wrStr} · 综合 ${p.rating.toFixed(1)}</div>
            </div>
          </div>
          ${cal != null ? `<div class="bd-mmr-panel">
            <div><small>天梯登记 MMR</small><strong>${p.mmrNum == null ? "未登记" : p.mmrNum}</strong></div>
            <div class="rp-bio-arrow" aria-hidden="true">→</div>
            <div><small>内战校准 MMR</small><strong class="gold">${cal}</strong>${deltaHtml}</div>
          </div>` : ""}
        </div>
        <h3 class="bd-title">${esc(bio.title || p.name + " 传")}</h3>
        ${tagsHtml ? `<div class="rp-bio-tags">${tagsHtml}</div>` : ""}
        <p class="bd-lead">${esc(bio.text)}</p>
      </header>`;

  host.innerHTML = `
    <div class="bd-topbar">
      <a class="hero-back" href="#tab=bio">&larr; 返回对黑人物志</a>
      <a class="bd-profile-link" href="#player=${encodeURIComponent(p.id)}&view=overview">查看玩家数据档案 ↗</a>
    </div>
    <article class="bd-article">
      ${heroHtml}
      ${mdHtml ? `<section class="rp-card rp-analysis-card bd-analysis">
        <div class="rp-section-head"><h3>深度战力剖析</h3><span>基于已录入对黑数据与同位置横评</span></div>
        <div class="rp-md">${mdHtml}</div>
      </section>` : ""}
      ${pager}
    </article>`;
  window.scrollTo({ top: 0, behavior: "instant" });
}
if ($("bioSearch")) {
  $("bioSearch").addEventListener("input", e => {
    bioWallState.query = e.target.value || "";
    renderBioWall();
  });
}
document.querySelectorAll("#bioRoleFilters .role-pill").forEach(btn => {
  btn.addEventListener("click", () => {
    bioWallState.role = btn.dataset.role || "all";
    document.querySelectorAll("#bioRoleFilters .role-pill").forEach(b => b.classList.toggle("active", b === btn));
    renderBioWall();
  });
});
if ($("bioSort")) {
  $("bioSort").addEventListener("change", e => {
    bioWallState.sort = e.target.value || "calMmr";
    renderBioWall();
  });
}

/* ---------- 比赛明细 ---------- */
const matchState = { initialized: false, id: null, sub: "overview", eventFilter: "all", hideConsumables: false, onlyFinished: false };
const MATCH_SUBS = [
  ["overview", "总览"], ["economy", "经济"], ["combat", "战斗"],
  ["items", "装备"], ["events", "事件"]
];
const CONSUMABLES = new Set(["tango", "flask", "clarity", "dust", "smoke_of_deceit", "ward_observer", "ward_sentry", "ward_dispenser", "tpscroll", "teleport_scroll", "energy_booster", "bottle", "magic_stick", "magic_wand"]);

function fmtClock(sec) {
  const neg = sec < 0;
  let s = Math.abs(Math.round(sec));
  const m = Math.floor(s / 60);
  s = s % 60;
  return (neg ? "-" : "") + m + ":" + String(s).padStart(2, "0");
}
function fmtDuration(sec) { return fmtClock(sec); }
function nfmt(n, digits = 0) { return n === null || n === undefined ? "暂无数据" : Number(n).toFixed(digits); }
function kfmt(n) {
  if (n === null || n === undefined) return "暂无数据";
  n = Number(n) || 0;
  if (Math.abs(n) >= 10000) return (n / 1000).toFixed(1) + "K";
  return String(Math.round(n));
}
function teamZh(t) { return t === "radiant" ? "天辉" : "夜魇"; }
function matchById(id) { return MATCHES.find(m => m.id === id) || null; }

function initMatchTab() {
  if (matchState.initialized) { if (matchState.id) renderMatchDetail(matchById(matchState.id)); return; }
  matchState.initialized = true;
  const q = new URLSearchParams((location.hash || "").replace(/^#/, ""));
  const hashId = q.get("match");
  const hashSub = q.get("sub");
  if (hashSub && MATCH_SUBS.some(x => x[0] === hashSub)) matchState.sub = hashSub;
  $("mMatchCount").textContent = MATCHES.length + " 场";
  renderMatchList();
  const first = hashId && matchById(hashId) ? hashId : (MATCHES[0] && MATCHES[0].id);
  if (first) selectMatch(first, false);
}

function renderMatchList() {
  $("matchList").innerHTML = MATCHES.map(m => {
    const wi = ReplayRoll.winnerInfo(m.winner);
    return `<button class="m-item ${m.id === matchState.id ? "active" : ""}" data-id="${esc(m.id)}">
      <div class="mi-top"><span class="${wi.cls}">${wi.short}</span>
        <span>${nfmt(m.score.radiant)} - ${nfmt(m.score.dire)}</span></div>
      <div class="mi-sub">${esc(m.date)} · ${fmtDuration(m.duration)} · ${esc(m.mode)}</div>
    </button>`;
  }).join("");
  document.querySelectorAll("#matchList .m-item").forEach(btn => {
    btn.onclick = () => selectMatch(btn.dataset.id, true);
  });
  const activeItem = $("matchList").querySelector(".m-item.active");
  if (activeItem && typeof activeItem.scrollIntoView === "function") {
    try { activeItem.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" }); }
    catch (_) { activeItem.scrollIntoView({ block: "nearest", inline: "center" }); }
  }
}

function selectMatch(id, updateHash) {
  if (!matchById(id)) return;
  matchState.id = id;
  matchState.eventFilter = "all";
  renderMatchList();
  renderMatchDetail(matchById(id));
  if (updateHash) {
    try { history.replaceState(null, "", "#match=" + id + "&sub=" + matchState.sub); }
    catch (e) { location.hash = "match=" + id + "&sub=" + matchState.sub; }
  }
}

function renderMatchDetail(m) {
  if (!m) return;
  const wi = ReplayRoll.winnerInfo(m.winner);
  const kpi = (side, label) => {
    const t = m.teams[side];
    return `<div class="m-team-kpis ${side}">
      <div class="sb-head ${side === "radiant" ? "sb-radiant" : "sb-dire"}"><span>${label}</span><span>${nfmt(t.kills)} 杀</span></div>
      <div class="kpis">
        <div class="kpi"><div class="k">击杀</div><div class="v">${nfmt(t.kills)}</div></div>
        <div class="kpi"><div class="k">死亡</div><div class="v">${nfmt(t.deaths)}</div></div>
        <div class="kpi"><div class="k">助攻</div><div class="v">${nfmt(t.assists)}</div></div>
        <div class="kpi"><div class="k">净资产</div><div class="v">${kfmt(t.net_worth)}</div></div>
        <div class="kpi"><div class="k">英雄伤害</div><div class="v">${kfmt(t.hero_damage)}</div></div>
        <div class="kpi"><div class="k">推塔伤害</div><div class="v">${kfmt(t.tower_damage)}</div></div>
      </div>
    </div>`;
  };
  $("matchDetail").innerHTML = `
    <div class="m-head">
      <div class="m-h2h-top">
        <div class="m-side-tag radiant">天辉 RADIANT</div>
        <div class="m-score-block">
          <div class="m-score"><span class="sb-radiant">${nfmt(m.score.radiant)}</span><span class="m-vs">:</span><span class="sb-dire">${nfmt(m.score.dire)}</span></div>
          <div><span class="m-winner-pill ${wi.cls}">${wi.long}</span></div>
        </div>
        <div class="m-side-tag dire">夜魇 DIRE</div>
      </div>
      <div class="m-meta-pills">
        <span class="meta-pill">${esc(m.date)}</span>
        <span class="meta-pill">时长 ${fmtDuration(m.duration)}</span>
        ${m.mode ? `<span class="meta-pill">${esc(m.mode)}</span>` : ""}
        <span class="meta-pill">#${esc(m.id)}</span>
      </div>
      <div class="m-kpi-compare">${kpi("radiant", "天辉")}${kpi("dire", "夜魇")}</div>
    </div>
    <div class="subtabs" id="mSubtabs">${MATCH_SUBS.map(([k, label]) =>
      `<button class="subtab ${k === matchState.sub ? "active" : ""}" data-sub="${k}">${label}</button>`).join("")}</div>
    <div id="mSub"></div>`;
  document.querySelectorAll("#mSubtabs .subtab").forEach(btn => {
    btn.onclick = () => {
      matchState.sub = btn.dataset.sub;
      document.querySelectorAll("#mSubtabs .subtab").forEach(b => b.classList.toggle("active", b === btn));
      renderSub(m);
      try { history.replaceState(null, "", "#match=" + m.id + "&sub=" + matchState.sub); } catch (e) {}
    };
  });
  renderSub(m);
}

function renderSub(m) {
  const host = $("mSub");
  if (!host) return;
  host.innerHTML = `<div class="subpane active" id="mSubPane"></div>`;
  const pane = $("mSubPane");
  if (matchState.sub === "economy") renderEconomy(pane, m);
  else if (matchState.sub === "combat") renderCombat(pane, m);
  else if (matchState.sub === "items") renderItems(pane, m);
  else if (matchState.sub === "events") renderEvents(pane, m);
  else renderOverview(pane, m);
}

function titleBadge(p) {
  if (p.score == null) return "";
  const t = p.title ? `<span class="badge ${p.title === "MVP" ? "mvp" : "svp"}">${p.title}</span>` : "";
  const kdaCls = { "秀": "kda-1", "天秀": "kda-2", "天之上": "kda-3" };
  const wing = '<svg class="wing" viewBox="0 0 22 16" aria-hidden="true"><path d="M21 14 C17 14 12 12 8 7 C6 5 4 3 1 2 C5 1 9 2 12 5 C14 7 16 10 21 12 Z"/><path d="M21 15 C18 15 14 15 10 12 C8 10 5 9 2 9 C6 7 10 8 13 10 C15 12 18 13 21 13 Z" opacity=".85"/><path d="M21 13 C18 12 15 9 13 5 C12 3 11 1 10 0 C13 1 16 3 17 6 C18 8 19 10 21 11 Z" opacity=".95"/></svg>';
  const flip = w => w.replace('class="wing"', 'class="wing flip"');
  const eye = '<svg class="orn" viewBox="0 0 20 14" aria-hidden="true"><path d="M1 7 Q10 -2 19 7 Q10 16 1 7 Z" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="10" cy="7" r="3.2" fill="currentColor"/><circle cx="11" cy="6" r="1" fill="#fff" opacity=".8"/></svg>';
  const laurel = '<svg class="orn" viewBox="0 0 16 20" aria-hidden="true"><path d="M12 19 C5 17 3 9 6 1" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><g fill="currentColor"><path d="M5.2 14.5 C2 14 1 11.5 1.2 9.5 C4 9.8 5.5 11.8 5.2 14.5Z"/><path d="M4.4 9.2 C1.5 8.2 1 5.5 1.6 3.8 C4 4.6 5.2 6.5 4.4 9.2Z"/><path d="M9 15 C11.5 12.5 13.5 12.2 14.8 12.8 C14.2 15 12 16 9 15Z"/><path d="M7.4 9.4 C9.6 7 11.5 6.6 12.8 7.2 C12.2 9.3 10.2 10.2 7.4 9.4Z"/><path d="M6.2 4 C7.6 2.2 9 1.8 10 2.2 C9.6 3.8 8.2 4.6 6.2 4Z"/></g></svg>';
  const h = p.honor ? `<span class="badge kda honor">${laurel}虽败犹荣${laurel.replace('class="orn"', 'class="orn flip"')}</span>` : "";
  const k = p.kda_title ? (p.kda_title === "秀"
    ? `<span class="badge kda ${kdaCls[p.kda_title]}">秀</span>`
    : `<span class="badge kda ${kdaCls[p.kda_title]}">${wing}${p.kda_title}${flip(wing)}</span>`) : "";
  const tagCls = { "僵": "tag-jiang", "硬": "tag-ying", "瘤": "tag-liu", "莽": "tag-mang", "搞子": "tag-gao", "躺了": "tag-tang",
    "敌塔师": "tag-tower", "光明左使": "tag-ward", "光明右使": "tag-ward", "光明使者": "tag-ward2" };
  const g = (p.tags || []).map(x => x === "光明使者"
    ? `<span class="badge kda tag-ward2">${eye}${x}${eye}</span>`
    : `<span class="badge tag ${tagCls[x]}">${x}</span>`).join("");
  return `<b>${p.score.toFixed(1)}</b>${t}${h}${k}${g}`;
}

function scoreboardTable(team, m) {
  const players = m.players.filter(p => p.team === team).sort((a, b) => b.net_worth - a.net_worth);
  return `<div class="sb-head ${team === "radiant" ? "sb-radiant" : "sb-dire"}">${teamZh(team)}</div>
  <div class="table-wrap scoreboard"><table class="m-table">
    <thead><tr><th>英雄</th><th>玩家</th><th>评分 / 称号</th><th>等级</th><th>K/D/A</th><th>净资产</th><th>GPM/XPM</th><th>正/反</th><th>装备</th></tr></thead>
    <tbody>${players.map(p => `<tr>
      <td class="hero-cell">${gameImage(p.hero_image, "hero")}${esc(p.hero_zh)}<span><br>${esc(p.hero)}</span></td>
      <td>${playerLink(p)}${p.identity_status === "unresolved" ? '<small class="why"> · 身份待确认</small>' : ""}</td>
      <td class="title-cell">${titleBadge(p)}${titleBadges(p)}</td>
      <td>${nfmt(p.level)}</td><td>${nfmt(p.kills)}/${nfmt(p.deaths)}/${nfmt(p.assists)}</td>
      <td>${kfmt(p.net_worth)}</td><td>${nfmt(p.gpm)}/${nfmt(p.xpm)}</td><td>${nfmt(p.last_hits)}/${nfmt(p.denies)}</td>
      <td><div class="item-chips">${p.items.map(i => `<span class="item-chip" title="${esc(i.key)}">${gameImage(i.image)}${esc(i.zh)}</span>`).join("")}</div></td>
    </tr>`).join("")}</tbody></table></div>`;
}

function awardBanner(m) {
  if (m.winner !== "radiant" && m.winner !== "dire") return "";
  const find = (t) => m.players.filter(p => p.team === t && p.title)[0];
  const mvp = find(m.winner), svp = find(m.winner === "radiant" ? "dire" : "radiant");
  if (!mvp && !svp) return "";
  const chip = (p, cls) => p ? `<div class="award ${cls}">
      <span class="badge ${cls.toLowerCase()}">${p.title}</span>
      <b>${esc(p.name)}</b><span class="award-hero">${esc(p.hero_zh)}</span>
      <span class="award-score">${p.score.toFixed(1)}</span></div>` : "";
  return `<div class="award-row">${chip(mvp, "MVP")}${chip(svp, "SVP")}</div>`;
}

function titleBadges(p) {
  return (p.titles || []).map(t => `<button type="button" class="title-badge"
    title="${esc(t.name + "：" + t.reason)}" aria-label="${esc(t.name + "：" + t.reason)}" data-title-reason="${esc(p.name + " · " + t.name + "：" + t.reason)}">${esc(t.short)}</button>`).join("") || "";
}
function renderOverview(host, m) {
  const awards = m.awards || { rules: [], unavailable: [] };
  host.innerHTML = awardBanner(m) +
    `<div class="why">点击称号查看获奖依据 · 单场称号使用项目自拟规则 v1</div>` +
    `<div id="awardExplanation" class="award-explanation" role="status" aria-live="polite" hidden></div>` +
    scoreboardTable("radiant", m) + scoreboardTable("dire", m) +
    `<details class="rules-box title-rules"><summary>称号规则与数据说明</summary>
      <ol>${awards.rules.map(rule => `<li>${esc(rule)}</li>`).join("")}</ol>
      ${awards.unavailable.length ? `<p>本场未颁发：${awards.unavailable.map(x => esc(x.name + "（" + x.reason + "）")).join("；")}</p>` : ""}
      <p>暂无数据表示未获得可靠统计，0 表示记录为零。旧解析结果需重解析才能核实字段来源。</p></details>`;
  host.querySelectorAll("[data-title-reason]").forEach(button => {
    button.onclick = () => {
      const explanation = $("awardExplanation");
      explanation.textContent = button.dataset.titleReason;
      explanation.hidden = false;
    };
  });
}

function svgEl(tag, attrs) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const k in attrs || {}) el.setAttribute(k, attrs[k]);
  return el;
}

function drawLineChart(host, times, series, opts) {
  host.innerHTML = "";
  if (!times || !times.length || !series || !series.length) {
    host.innerHTML = '<div class="empty">暂无数据</div>';
    return;
  }
  const W = Math.max(320, host.clientWidth || 720);
  const H = opts.height || 210;
  const pad = { l: 52, r: 18, t: 12, b: 24 };
  const pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
  let vals = [];
  series.forEach(s => s.values.forEach(v => { if (v != null && Number.isFinite(Number(v))) vals.push(Number(v)); }));
  if (!vals.length) { host.innerHTML = '<div class="empty">暂无数据</div>'; return; }
  let min = Math.min(...vals), max = Math.max(...vals);
  if (opts.zero) { min = Math.min(min, 0); max = Math.max(max, 0); }
  if (min === max) { min -= 1; max += 1; }
  const padY = (max - min) * 0.08;
  min -= padY; max += padY;
  const x = i => pad.l + (times.length <= 1 ? 0 : i / (times.length - 1) * pw);
  const y = v => pad.t + (max - v) / (max - min) * ph;
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": opts.title || "折线图" });
  for (let i = 0; i <= 4; i++) {
    const v = min + (max - min) * i / 4;
    svg.appendChild(svgEl("line", { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), stroke: "#252d3d", "stroke-width": 1 }));
    const t = svgEl("text", { x: pad.l - 6, y: y(v) + 3, fill: "#8691a6", "font-size": 10, "text-anchor": "end" });
    t.textContent = kfmt(v); svg.appendChild(t);
  }
  if (opts.zero) {
    svg.appendChild(svgEl("line", { x1: pad.l, x2: W - pad.r, y1: y(0), y2: y(0), stroke: "#344056", "stroke-width": 1 }));
  }
  const labels = [0, Math.floor((times.length - 1) / 2), times.length - 1];
  labels.forEach(i => {
    const t = svgEl("text", { x: x(i), y: H - 6, fill: "#8691a6", "font-size": 10,
      "text-anchor": i === 0 ? "start" : (i === times.length - 1 ? "end" : "middle") });
    t.textContent = fmtClock(times[i]); svg.appendChild(t);
  });
  const colors = opts.colors || ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181"];
  series.forEach((s, si) => {
    let segment = [];
    const flush = () => {
      if (segment.length) svg.appendChild(svgEl("polyline", { points: segment.join(" "), fill: "none",
        stroke: s.color || colors[si % colors.length], "stroke-width": 2, "stroke-linejoin": "round" }));
      segment = [];
    };
    s.values.forEach((v, i) => { if (v == null) flush(); else segment.push(`${x(i)},${y(Number(v))}`); });
    flush();
  });
  host.appendChild(svg);
  if (series.length > 1 || opts.legend) {
    const lg = document.createElement("div");
    lg.className = "chart-legend";
    lg.innerHTML = series.map((s, si) => `<span><i style="background:${s.color || colors[si % colors.length]}"></i>${esc(s.name)}</span>`).join("");
    host.appendChild(lg);
  }
  const tip = document.createElement("div");
  tip.className = "chart-tooltip";
  host.appendChild(tip);
  const line = svgEl("line", { x1: 0, x2: 0, y1: pad.t, y2: pad.t + ph, stroke: "#8691a6", "stroke-width": 1, "stroke-dasharray": "3 3", opacity: 0 });
  svg.appendChild(line);
  const showTipAt = (clientX) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const px = (clientX - rect.left) * (W / rect.width);
    let idx = Math.round((px - pad.l) / pw * (times.length - 1));
    idx = Math.max(0, Math.min(times.length - 1, idx));
    line.setAttribute("x1", x(idx)); line.setAttribute("x2", x(idx)); line.setAttribute("opacity", 1);
    tip.style.display = "block";
    tip.style.left = Math.max(8, Math.min(W - 172, x(idx) + 10)) + "px";
    tip.style.top = "6px";
    tip.innerHTML = `<b>${fmtClock(times[idx])}</b><br>` +
      series.map((s, si) => `<span style="color:${s.color || colors[si % colors.length]}">●</span> ${esc(s.name)}: ${kfmt(s.values[idx])}`).join("<br>");
  };
  const hideTip = () => { line.setAttribute("opacity", 0); tip.style.display = "none"; };
  svg.addEventListener("mousemove", ev => showTipAt(ev.clientX));
  svg.addEventListener("pointermove", ev => showTipAt(ev.clientX));
  svg.addEventListener("touchstart", ev => { if (ev.touches && ev.touches[0]) showTipAt(ev.touches[0].clientX); }, { passive: true });
  svg.addEventListener("touchmove", ev => { if (ev.touches && ev.touches[0]) showTipAt(ev.touches[0].clientX); }, { passive: true });
  svg.addEventListener("mouseleave", hideTip);
  svg.addEventListener("pointerleave", hideTip);
}

function renderEconomy(host, m) {
  const ec = m.economy;
  if (!ec || !ec.times || !ec.times.length) {
    host.innerHTML = '<div class="empty">该场比赛没有经济曲线数据（可能未重新解析）。</div>';
    return;
  }
  const diff = (a, b) => a.map((v, i) => v == null || b[i] == null ? null : Number(v) - Number(b[i]));
  const goldDiff = diff(ec.team.radiant.gold, ec.team.dire.gold);
  const xpDiff = diff(ec.team.radiant.xp, ec.team.dire.xp);
  host.innerHTML = `
    <div class="chart-card"><div class="chart-title">团队经济差（天辉 − 夜魇）</div><div class="chart-host" id="chartGold"></div></div>
    <div class="chart-card"><div class="chart-title">团队经验差（天辉 − 夜魇）</div><div class="chart-host" id="chartXp"></div></div>
    <div class="chart-card"><div class="chart-title">天辉玩家净资产</div><div class="chart-host" id="chartNwR"></div></div>
    <div class="chart-card"><div class="chart-title">夜魇玩家净资产</div><div class="chart-host" id="chartNwD"></div></div>
    <div class="why">数据来源：${ec.source === "snapshot" ? "每游戏分钟采样" : "由金钱/经验日志估算"}${ec.approx ? "（近似）" : ""}</div>`;
  drawLineChart($("chartGold"), ec.times, [{ name: "经济差", values: goldDiff, color: "#199e70" }], { zero: true, legend: false, title: "团队经济差" });
  drawLineChart($("chartXp"), ec.times, [{ name: "经验差", values: xpDiff, color: "#3987e5" }], { zero: true, legend: false, title: "团队经验差" });
  const playerSeries = (team, colors) => m.players.filter(p => p.team === team).map((p, i) => {
    const ep = (ec.players || []).find(x => x.pid === p.pid);
    return { name: p.hero_zh || p.hero, values: ep ? ep.net_worth : [], color: colors[i % colors.length] };
  });
  const colors = ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181"];
  drawLineChart($("chartNwR"), ec.times, playerSeries("radiant", colors), { height: 200, legend: true, title: "天辉玩家净资产" });
  drawLineChart($("chartNwD"), ec.times, playerSeries("dire", colors), { height: 200, legend: true, title: "夜魇玩家净资产" });
}

function damageBar(p, key) {
  if (!p.damage || !p.damage[key]) return '<div class="why">暂无伤害构成</div>';
  const d = p.damage[key];
  const vals = [["physical", "物理", "#3987e5"], ["magical", "魔法", "#d95926"], ["pure", "纯粹", "#199e70"], ["other", "其他", "#898781"]];
  const total = vals.reduce((s, v) => s + (Number(d[v[0]]) || 0), 0) || 1;
  return `<div class="dmg-bar">${vals.map(v => {
    const pct = (Number(d[v[0]]) || 0) / total * 100;
    return pct > 0 ? `<i style="width:${pct}%;background:${v[2]}" title="${v[1]} ${kfmt(d[v[0]])}"></i>` : "";
  }).join("")}</div><div class="dmg-legend">${vals.map(v => `${v[1]} ${kfmt(d[v[0]])}`).join(" · ")}</div>`;
}

function renderCombat(host, m) {
  const table = (team) => {
    const ps = m.players.filter(p => p.team === team).sort((a, b) => b.hero_damage - a.hero_damage);
    return `<div class="sb-head ${team === "radiant" ? "sb-radiant" : "sb-dire"}">${teamZh(team)}</div>
    <div class="table-wrap"><table class="m-table combat-table">
      <thead><tr><th>英雄</th><th>造成伤害</th><th>承受伤害</th><th>推塔伤害</th><th>眩晕</th><th>治疗</th><th>插眼/反眼</th></tr></thead>
      <tbody>${ps.map(p => `<tr><td class="hero-cell">${gameImage(p.hero_image, "hero")}${esc(p.hero_zh)}<span><br>${playerLink(p)}</span></td>
        <td>${kfmt(p.hero_damage)}${damageBar(p, "dealt")}</td>
        <td>${kfmt(p.hero_damage_taken)}${damageBar(p, "taken")}</td>
        <td>${kfmt(p.tower_damage)}</td><td>${p.stuns == null ? "暂无数据" : nfmt(p.stuns, 1) + "s"}</td>
        <td>${kfmt(p.healing)}</td><td>${nfmt(p.wards_placed)}/${nfmt(p.wards_destroyed)}</td></tr>`).join("")}</tbody>
    </table></div>`;
  };
  host.innerHTML = table("radiant") + table("dire");
}

function renderItems(host, m) {
  const cards = m.players.map(p => {
    let rows = (m.purchases || []).filter(x => x.pid === p.pid);
    if (matchState.hideConsumables) rows = rows.filter(x => !CONSUMABLES.has(x.item));
    if (matchState.onlyFinished) rows = rows.filter(x => !x.recipe && x.cost >= 2000);
    rows.sort((a, b) => a.t - b.t);
    return `<div class="purchase-card">
      <div class="purchase-head"><span>${gameImage(p.hero_image, "hero")}${esc(p.hero_zh)} · ${playerLink(p)}</span>
        <span class="item-chips">${p.items.map(i => `<span class="item-chip">${gameImage(i.image)}${esc(i.zh)}</span>`).join("")}</span></div>
      <div class="purchase-list">${rows.map(x => `<span class="purchase-chip" title="${esc(x.item)}">${gameImage(x.item_image)}[${fmtClock(x.t)}] ${esc(x.item_zh)} ${x.cost || ""}</span>`).join("") || '<span class="why">没有购买记录</span>'}</div>
    </div>`;
  }).join("");
  host.innerHTML = `<div class="filter-row">
    <label class="chip"><input type="checkbox" id="hideCons" ${matchState.hideConsumables ? "checked" : ""}> 隐藏消耗品</label>
    <label class="chip"><input type="checkbox" id="onlyFin" ${matchState.onlyFinished ? "checked" : ""}> 只看成装</label>
  </div>${cards}`;
  $("hideCons").onchange = e => { matchState.hideConsumables = e.target.checked; renderItems(host, m); };
  $("onlyFin").onchange = e => { matchState.onlyFinished = e.target.checked; renderItems(host, m); };
}

function renderEvents(host, m) {
  const items = [];
  (m.kills || []).forEach(k => items.push({ t: k.t, kind: "kill", d: k }));
  (m.objectives || []).forEach(o => items.push({ t: o.t, kind: "objective", d: o }));
  items.sort((a, b) => a.t - b.t);
  const filters = [["all", "全部"], ["kill", "击杀"], ["tower", "防御塔"], ["rax", "兵营"], ["roshan", "肉山"], ["aegis", "不朽盾"], ["other", "其他"]];
  const filtered = items.filter(x => matchState.eventFilter === "all" ||
    (matchState.eventFilter === "kill" ? x.kind === "kill" : (x.kind === "objective" && x.d.kind === matchState.eventFilter)));
  const rows = filtered.map(x => {
    if (x.kind === "kill") {
      const k = x.d;
      const team = k.team === "radiant" ? "ev-radiant" : "ev-kill";
      return `<div class="event-row"><span class="ev-time">${fmtClock(k.t)}</span>
        <span class="ev-team ${team}">${teamZh(k.team)}</span>
        <span class="ev-desc">${k.first_blood ? '<b style="color:#ffcc66">一血</b> ' : ""}${esc(k.killer_zh)} → ${esc(k.victim_zh)}
        ${k.assists.length ? `<small>助攻：${k.assists.map(a => esc(a.zh)).join("、")}</small>` : ""}</span></div>`;
    }
    const o = x.d;
    return `<div class="event-row"><span class="ev-time">${fmtClock(o.t)}</span>
      <span class="ev-team ${o.team === "radiant" ? "ev-radiant" : "ev-kill"}">${teamZh(o.team)}</span>
      <span class="ev-desc">${esc(o.label)}${o.killer_zh ? ` <small>${esc(o.killer_zh)}</small>` : ""}</span></div>`;
  }).join("");
  host.innerHTML = `<div class="filter-row">${filters.map(([k, label]) =>
    `<button class="chip ${matchState.eventFilter === k ? "active" : ""}" data-filter="${k}">${label}</button>`).join("")}</div>
    <div class="event-list">${rows || '<div class="empty">没有事件</div>'}</div>`;
  document.querySelectorAll("#mSubPane .filter-row .chip").forEach(btn => {
    btn.onclick = () => { matchState.eventFilter = btn.dataset.filter; renderEvents(host, m); };
  });
}

/* ---------- 选人 ---------- */
function renderPlayers() {
  $("players").innerHTML = PLAYERS.map(p => `
    <label class="player ${state.selected.has(p.id) ? "on" : ""}">
      <input type="checkbox" ${state.selected.has(p.id) ? "checked" : ""} data-player-id="${esc(p.id)}">
      <div class="p-main">
        <div class="p-name">${playerAvatar(p)}<span class="p-name-text">${esc(p.name)}</span>
          <span class="badge ${(p.roleDisplay || p.role).startsWith("全能") ? "swing" : p.role === "核心" ? "core" : "sup"}">${p.roleDisplay || p.role}</span>
          ${p.provisional ? '<span class="badge prov">暂定</span>' : ""}
        </div>
        <div class="p-meta">${p.games} 场 · 胜率 ${p.winRate == null ? "暂无数据" : nfmt(p.winRate, 1) + "%"} · KDA ${nfmt(p.kda, 2)} · GPM ${nfmt(p.gpm)}</div>
      </div>
      <div class="p-right">
        <div class="p-rating" title="${esc(ratingBreakdownTip(p))}">${Math.round(p.rating)}</div>
        <a class="rp-roll-link player-link" href="#player=${encodeURIComponent(p.id)}&view=overview" aria-label="${esc('查看 ' + p.name + ' 的玩家资料')}">资料 ↗</a>
      </div>
    </label>`).join("");
  document.querySelectorAll("#players input[data-player-id]").forEach(input => {
    input.onchange = () => toggle(input.dataset.playerId);
  });
  document.querySelectorAll("#players .rp-roll-link").forEach(link => {
    link.addEventListener("click", e => e.stopPropagation());
  });
  updateBar();
}
function clearRollResults() {
  if (state.results.length) {
    state.results = [];
    state.resultsHtml = "";
    state.adopted = null;
    resetAI();
    $("results").innerHTML = '<div class="empty">名单已变更，请重新 Roll。</div>';
    updateAIAction();
  }
}
function toggle(name) {
  if (state.selected.has(name)) state.selected.delete(name);
  else state.selected.add(name);
  clearRollResults();
  renderPlayers();
}
function updateBar() {
  const selectedPlayers = [...state.selected].map(x => PLAYERS.find(p => p.id === x)).filter(Boolean);
  const n = state.selected.size;
  $("cnt").textContent = n;
  const countPill = $("cnt").closest(".count");
  if (countPill) countPill.classList.toggle("ready", n === 10);
  $("roll").disabled = n !== 10;
  $("hint").textContent = selectedPlayers.length === n
    ? ReplayRoll.formatSelectionHint(selectedPlayers)
    : (n > 10 ? `（已选 ${n} 人，请反选掉 ${n - 10} 人）` : `（还差 ${10 - n} 人）`);
}
$("clear").onclick = () => { state.selected.clear(); clearRollResults(); renderPlayers(); };
$("top10").onclick = () => {
  state.selected = new Set(PLAYERS.slice(0, 10).map(p => p.id));
  clearRollResults();
  renderPlayers();
};

/* ---------- Roll ---------- */
function roll() {
  const sel = PLAYERS.filter(p => state.selected.has(p.id));
  if (sel.length !== 10) return;
  const mode = activeRatingMode();
  const res = ReplayRoll.selectRollLineups(sel, { scaleS: mode.scaleS });
  const { all, valid, preferred, pool, picks, top2, bot2, coreTop2, cores, flexCount, chosenLevel } = res;
  if (!valid.length || !chosenLevel) {
    $("results").innerHTML = `<div class="empty">没有满足最低规则的方案。当前名单是 ${cores} 核 + ${10 - cores - flexCount} 辅 + ${flexCount} 全能，请调整名单或检查数据。</div>`;
    state.results = [];
    updateAIAction();
    return;
  }

  state.results = picks;
  state.rollPool = sel.map(p => p.id);
  state.rollTop2 = [...top2];
  state.rollBot2 = [...bot2];
  state.rollCoreTop2 = [...coreTop2];
  state.rollLevel = chosenLevel;
  state.adopted = null;
  resetAI();

  const probs = pool.map(x => x.pa);
  const basis = `<div class="why" style="margin-bottom:12px">
    <span class="mode-tag ${mode.key}" style="margin-right:6px">${esc(mode.label)}</span>
    本次共 ${all.length} 种分法；在【${chosenLevel.label}】下合格 ${valid.length} 种；
    其中满足 R6（后 2 名不同队）${preferred.length} 种；
    展示综合均分差与核心对位最均衡的前 3 套（优先满足 R6${preferred.length < 3 ? `；满足 R6 的仅 ${preferred.length} 种，不足部分按平衡度从高到低补上` : ""}），
    全部合格方案胜率 ${(Math.min(...probs) * 100).toFixed(1)}%–${(Math.max(...probs) * 100).toFixed(1)}%。
  </div>`;

  $("results").innerHTML = basis + picks.map((r, i) => card(r, i + 1, top2, chosenLevel, bot2, cores, flexCount, coreTop2)).join("");
  state.resultsHtml = $("results").innerHTML;
  updateAIAction();
}
function memberHtml(p) {
  return `<span class="member" title="${esc(ratingBreakdownTip(p))}"><b>${esc(p.name)}</b><span>${Math.round(p.rating)}</span></span>`;
}
function winProbBarHtml(pa) {
  const pctA = Math.max(0, Math.min(100, (Number(pa) || 0.5) * 100));
  const pctB = 100 - pctA;
  return `<div class="prob-tug">
    <div class="prob-tug-labels">
      <span class="prob-a">队伍 A ${pctA.toFixed(1)}%</span>
      <span class="prob-b">队伍 B ${pctB.toFixed(1)}%</span>
    </div>
    <div class="prob-tug-track">
      <div class="prob-tug-fill-a" style="width:${pctA.toFixed(2)}%"></div>
      <div class="prob-tug-fill-b" style="width:${pctB.toFixed(2)}%"></div>
    </div>
  </div>`;
}
function auditRows(r, top2, lv, bot2, cores, flexCount, coreTop2) {
  const rows = ReplayRoll.computeAuditRows(r, top2, lv, bot2, cores, flexCount, coreTop2);
  return rows.map(([n, req, act, st]) =>
    `<div class="audit-row"><span>${esc(n)} · ${esc(req)}</span><span class="audit-act"><span>${esc(act)}</span><span class="${st === "PASS" ? "ok" : st === "WARN" ? "warn" : "no"}">${esc(st)}</span></span></div>`
  ).join("");
}
function card(r, idx, top2, lv, bot2, cores, flexCount, coreTop2) {
  const coreText = typeof r.coreDiff === "number"
    ? ` · 核心 ${r.coreRa.toFixed(1)} vs ${r.coreRb.toFixed(1)}（差 ${r.coreDiff.toFixed(1)}）`
    : "";
  return `<div class="card">
    <div class="card-head">
      <div class="card-title">方案 ${idx}</div>
      <div><span class="score">平衡分 ${r.score.toFixed(1)}</span>
        <div class="prob">预测 ${(r.pa * 100).toFixed(1)}% / ${((1 - r.pa) * 100).toFixed(1)}% · 均分 ${r.ra.toFixed(1)} vs ${r.rb.toFixed(1)}${coreText}</div>
      </div>
    </div>
    ${winProbBarHtml(r.pa)}
    <div class="team team-a">
      <div class="team-label">队伍 A · 核心 ${r.ca} / 酱油 ${5 - r.ca}${r.fillA ? `（含 ${r.fillA} 全能补核）` : ""}</div>
      <div class="members">${[...r.a].sort((x, y) => y.rating - x.rating).map(memberHtml).join("")}</div>
    </div>
    <div class="team team-b">
      <div class="team-label">队伍 B · 核心 ${r.cb} / 酱油 ${5 - r.cb}${r.fillB ? `（含 ${r.fillB} 全能补核）` : ""}</div>
      <div class="members">${[...r.b].sort((x, y) => y.rating - x.rating).map(memberHtml).join("")}</div>
    </div>
    <div class="audit">
      <div class="team-label" style="margin-bottom:6px">规则审计</div>
      ${auditRows(r, top2, lv, bot2, cores, flexCount, coreTop2)}
    </div>
    <div class="why">依据：综合考量总均分差与有效核心对位均分差排序；各项规则及放宽情况见本卡片审计结果。</div>
  </div>`;
}

/* ---------- AI 匹配助手 ---------- */
function normName(s) {
  return ReplayRoll.normName(s);
}
function playerByName(raw) {
  return ReplayRoll.playerByName(raw, PLAYERS);
}
function aiContext() {
  const mode = activeRatingMode();
  const pool = state.rollPool.map(n => PLAYERS.find(p => p.id === n)).filter(Boolean);
  return {
    ratingMode: {
      key: mode.key, label: mode.label, desc: mode.desc,
      scaleS: mode.scaleS, lambda: mode.lambda, wPerf: mode.wPerf
    },
    players: pool.map(p => ({
      name: p.name, rating: p.rating, role: p.role,
      roleDisplay: p.roleDisplay || p.role, flex: !!p.flex, coreRate: p.coreRate,
      bt: p.bt, btDelta: p.btDelta, mmrPrior: p.mmrPrior,
      perf: p.perf, avgMatchScore: p.avgMatchScore,
      elo: p.elo, rel: p.rel,
      gpm: p.gpm, xpm: p.xpm, kda: p.kda, mmr: p.mmr
    })),
    lineups: state.results.map(r => ({
      team_a: r.a.map(p => p.name),
      team_b: r.b.map(p => p.name),
      pa: r.pa,
      score: r.score,
      core_diff: r.coreDiff
    })),
    adopted: state.adopted ? {
      team_a: state.adopted.a.map(p => p.name),
      team_b: state.adopted.b.map(p => p.name)
    } : null
  };
}
function updateAIAction() {
  const box = $("aiAction");
  if (!box) return;
  if (!state.results.length) { box.style.display = "none"; return; }
  box.style.display = "flex";
  const btn = $("aiOpen");
  if (!AI_ENDPOINT) {
    btn.disabled = true;
    $("aiHint").textContent = "AI 助手尚未部署，请先运行一键部署 AI";
  } else if (location.protocol === "file:") {
    btn.disabled = true;
    $("aiHint").textContent = "本地文件模式无法使用 AI，请打开线上地址";
  } else {
    btn.disabled = false;
    $("aiHint").textContent = "在已 roll 的结果上和 AI 讨论、微调";
  }
}
function resetAI() {
  state.ai.messages = [];
  state.ai.cards = {};
  state.ai.busy = false;
  const box = $("aiMessages");
  if (box) box.innerHTML = "";
  closeAI();
}
function openAI() {
  if (!AI_ENDPOINT) { alert("AI 助手尚未部署"); return; }
  state.ai.open = true;
  $("aiOverlay").classList.add("on");
  $("aiDrawer").classList.add("on");
  $("aiDrawer").setAttribute("aria-hidden", "false");
  if (!state.ai.messages.length) seedAI();
  setTimeout(() => $("aiInput").focus(), 200);
}
function closeAI() {
  state.ai.open = false;
  const ov = $("aiOverlay"), dr = $("aiDrawer");
  if (ov) ov.classList.remove("on");
  if (dr) { dr.classList.remove("on"); dr.setAttribute("aria-hidden", "true"); }
}
function addMsg(role, html, extra) {
  const d = document.createElement("div");
  d.className = "msg " + role + (extra ? " " + extra : "");
  d.innerHTML = html;
  $("aiMessages").appendChild(d);
  $("aiMessages").scrollTop = $("aiMessages").scrollHeight;
  return d;
}
function seedAI() {
  const mode = activeRatingMode();
  const summary = state.results.map((r, i) =>
    `方案${i + 1}：平衡分 ${r.score.toFixed(1)}，预测 ${(r.pa * 100).toFixed(1)}%`
  ).join("；");
  addMsg("assistant",
    `已加载当前 10 人和 3 套方案（模式：${esc(mode.label)}；${summary}）。想怎么调整？可以直接说“更平衡”“避免某某同队”等。`);
}
function setAIBusy(busy) {
  state.ai.busy = busy;
  $("aiSend").disabled = busy;
  $("aiInput").disabled = busy;
  let tip = $("aiTyping");
  if (busy && !tip) {
    tip = document.createElement("div");
    tip.id = "aiTyping";
    tip.className = "typing";
    tip.textContent = "AI 正在思考…";
    $("aiMessages").appendChild(tip);
    $("aiMessages").scrollTop = $("aiMessages").scrollHeight;
  } else if (!busy && tip) {
    tip.remove();
  }
}
async function sendAI(text) {
  text = (text || "").trim();
  if (!text || state.ai.busy || !AI_ENDPOINT) return;
  addMsg("user", esc(text).replace(/\n/g, "<br>"));
  state.ai.messages.push({ role: "user", content: text });
  $("aiInput").value = "";
  await runAILoop();
}
function md(text) {
  if (window.marked) {
    const html = window.marked.parse(text, { breaks: true, gfm: true });
    return window.DOMPurify ? window.DOMPurify.sanitize(html) : html;
  }
  return esc(text).replace(/\n/g, "<br>");
}
function newStreamBubble() {
  const tip = $("aiTyping");
  if (tip) tip.remove();
  const d = document.createElement("div");
  d.className = "msg assistant streaming";
  $("aiMessages").appendChild(d);
  return d;
}
function scheduleRender(el, text) {
  if (!el || el._timer) return;
  el._timer = setTimeout(() => {
    el._timer = null;
    el.innerHTML = md(text);
    $("aiMessages").scrollTop = $("aiMessages").scrollHeight;
  }, 60);
}
async function consumeSSE(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const blocks = [];
  const bubbles = {};

  const handle = (raw) => {
    let event = "message", data = "";
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (!data) return;
    let obj;
    try { obj = JSON.parse(data); } catch (_) { return; }
    const type = obj.type || event;
    if (type === "error") {
      addMsg("assistant", `<span class="err">${esc((obj.error && obj.error.message) || "AI 流式错误")}</span>`);
      return;
    }
    if (type === "content_block_start") {
      const b = obj.content_block || {};
      const idx = obj.index;
      if (b.type === "text") {
        blocks[idx] = { type: "text", text: "" };
        bubbles[idx] = newStreamBubble();
      } else if (b.type === "tool_use") {
        blocks[idx] = { type: "tool_use", id: b.id, name: b.name, inputJson: "" };
      } else {
        blocks[idx] = { type: b.type, ignored: true };
      }
    } else if (type === "content_block_delta") {
      const b = blocks[obj.index];
      if (!b) return;
      const d = obj.delta || {};
      if (d.type === "text_delta" && b.type === "text") {
        b.text += d.text || "";
        scheduleRender(bubbles[obj.index], b.text);
      } else if (d.type === "input_json_delta" && b.type === "tool_use") {
        b.inputJson += d.partial_json || "";
      }
    } else if (type === "content_block_stop") {
      const b = blocks[obj.index];
      if (b && b.type === "text" && bubbles[obj.index]) {
        clearTimeout(bubbles[obj.index]._timer);
        bubbles[obj.index].innerHTML = md(b.text);
        bubbles[obj.index].classList.remove("streaming");
      }
      if (b && b.type === "tool_use") {
        try { b.input = JSON.parse(b.inputJson || "{}"); } catch (_) { b.input = {}; }
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let m;
    while ((m = buffer.match(/\r?\n\r?\n/))) {
      const raw = buffer.slice(0, m.index);
      buffer = buffer.slice(m.index + m[0].length);
      handle(raw);
    }
  }
  if (buffer.trim()) handle(buffer);
  Object.values(bubbles).forEach(el => el.classList.remove("streaming"));

  return blocks.filter(b => b && !b.ignored).map(b => {
    if (b.type === "text") return { type: "text", text: b.text };
    if (b.type === "tool_use") {
      if (!b.input) {
        try { b.input = JSON.parse(b.inputJson || "{}"); } catch (_) { b.input = {}; }
      }
      return { type: "tool_use", id: b.id, name: b.name, input: b.input };
    }
    return null;
  }).filter(Boolean);
}
async function runAILoop() {
  setAIBusy(true);
  try {
    let rounds = 0;
    while (rounds++ < 3) {
      const res = await fetch(AI_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: state.ai.messages, context: aiContext(), stream: true })
      });
      const ct = (res.headers.get("content-type") || "").toLowerCase();
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        addMsg("assistant", `<span class="err">${esc(data.error || ("请求失败 " + res.status))}</span>`);
        break;
      }

      let blocks;
      if (ct.includes("text/event-stream")) {
        blocks = await consumeSSE(res);
      } else {
        const data = await res.json().catch(() => ({}));
        blocks = (data.content || []).filter(b => b.type === "text" || b.type === "tool_use");
        for (const b of blocks) {
          if (b.type === "text" && b.text && b.text.trim()) addMsg("assistant", md(b.text));
        }
      }

      const history = blocks.filter(b => b.type === "text" ? b.text.trim() : true);
      if (history.length) state.ai.messages.push({ role: "assistant", content: history });

      const tools = blocks.filter(b => b.type === "tool_use" && b.name === "display_match");
      if (!tools.length) break;

      const results = [];
      for (const t of tools) {
        const out = handleDisplayMatch(t);
        results.push({
          type: "tool_result",
          tool_use_id: t.id,
          content: out.ok ? "已展示阵容卡片。" : ("错误：" + out.error)
        });
      }
      state.ai.messages.push({ role: "user", content: results });
    }
  } catch (e) {
    addMsg("assistant", '<span class="err">网络错误，请稍后重试。</span>');
  } finally {
    setAIBusy(false);
  }
}
function rollPoolRoleCounts() {
  if (!state.rollPool.length) return { cores: undefined, flexCount: 0 };
  const poolPlayers = state.rollPool.map(n => PLAYERS.find(p => p.id === n)).filter(Boolean);
  const rc = ReplayRoll.roleCounts(poolPlayers);
  return { cores: rc.cores, flexCount: rc.flexCount };
}
function handleDisplayMatch(tool) {
  const inp = (tool && tool.input) || {};
  const mode = activeRatingMode();
  const check = ReplayRoll.validateDisplayMatch(inp, PLAYERS, state.rollPool, { scaleS: mode.scaleS });
  if (!check.ok) return check;
  const r = check.split;
  const id = "m" + Date.now() + "_" + Object.keys(state.ai.cards).length;
  state.ai.cards[id] = r;
  const top2 = new Set(state.rollTop2 || []);
  const bot2 = new Set(state.rollBot2 || []);
  const coreTop2 = new Set(state.rollCoreTop2 || []);
  const lv = state.rollLevel || { diff: 12, lo: .45, hi: .55, stack: true, coreStack: true };
  addMsg("assistant", matchCardHtml(r, id, inp.reason || "", top2, lv, bot2, coreTop2), "match-wrap");
  return { ok: true };
}
function matchCardHtml(r, id, reason, top2, lv, bot2, coreTop2) {
  const { cores, flexCount } = rollPoolRoleCounts();
  const coreText = typeof r.coreDiff === "number"
    ? ` · 核心差 ${r.coreDiff.toFixed(1)}`
    : "";
  return `<div class="match-card">
    <div class="mc-head">
      <div class="mc-title">AI 建议阵容</div>
      <div class="mc-prob">预测 ${(r.pa * 100).toFixed(1)}% / ${((1 - r.pa) * 100).toFixed(1)}%<br>
        平衡分 ${r.score.toFixed(1)} · 均分 ${r.ra.toFixed(1)} vs ${r.rb.toFixed(1)}${coreText}</div>
    </div>
    ${winProbBarHtml(r.pa)}
    <div class="mc-team team-a">
      <div class="team-label">队伍 A · 核心 ${r.ca} / 酱油 ${5 - r.ca}${r.fillA ? `（含 ${r.fillA} 全能补核）` : ""}</div>
      <div class="members">${[...r.a].sort((x, y) => y.rating - x.rating).map(memberHtml).join("")}</div>
    </div>
    <div class="mc-team team-b">
      <div class="team-label">队伍 B · 核心 ${r.cb} / 酱油 ${5 - r.cb}${r.fillB ? `（含 ${r.fillB} 全能补核）` : ""}</div>
      <div class="members">${[...r.b].sort((x, y) => y.rating - x.rating).map(memberHtml).join("")}</div>
    </div>
    <div class="audit">${auditRows(r, top2, lv, bot2, cores, flexCount, coreTop2)}</div>
    ${reason ? `<div class="mc-reason">${esc(reason)}</div>` : ""}
    <div class="mc-actions">
      <button class="primary" onclick="adoptLineup('${id}')">采用此阵容</button>
    </div>
  </div>`;
}
function adoptLineup(id) {
  const r = state.ai.cards[id];
  if (!r) return;
  state.adopted = r;
  const top2 = new Set(state.rollTop2 || []);
  const bot2 = new Set(state.rollBot2 || []);
  const coreTop2 = new Set(state.rollCoreTop2 || []);
  const lv = state.rollLevel || { diff: 12, lo: .45, hi: .55, stack: true, coreStack: true };
  const { cores, flexCount } = rollPoolRoleCounts();
  $("results").innerHTML =
    '<div class="adopted-banner">已采用 AI 建议阵容</div>' +
    card(r, "AI", top2, lv, bot2, cores, flexCount, coreTop2) + state.resultsHtml;
  addMsg("assistant", "已采用这套阵容，主结果区已更新。");
}

$("roll").onclick = roll;
$("aiOpen").onclick = openAI;
$("aiSend").onclick = () => sendAI($("aiInput").value);
$("aiInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendAI($("aiInput").value);
  }
});
document.querySelectorAll(".chips .chip").forEach(c => {
  c.onclick = () => sendAI(c.dataset.prompt);
});

/* ---------- 上传录像 ---------- */
const UP_CHUNK = 4 * 1024 * 1024;
const UP_MAX_RETRY = 3;
const upState = {
  file: null, busy: false, abort: null, uploadId: null,
  cancelled: false, startedAt: 0,
};

function upLog(text, cls) {
  const li = document.createElement("li");
  if (cls) li.className = cls;
  li.textContent = text;
  $("upLog").appendChild(li);
}

function upSetProgress(pct) {
  $("upBarWrap").hidden = false;
  $("upBar").style.width = Math.max(0, Math.min(100, pct)) + "%";
}

function upStatus(text) { $("upStatus").textContent = text; }

function upResult(html) {
  const el = $("upResult");
  if (!html) { el.hidden = true; el.innerHTML = ""; return; }
  el.hidden = false;
  el.innerHTML = html;
}

function upCode() { return $("upCode").value.trim(); }

function upStore(key, val) {
  try {
    if (val === null) localStorage.removeItem(key);
    else localStorage.setItem(key, val);
  } catch (_) { /* 隐私模式忽略 */ }
}

function upReset() {
  upState.file = null;
  upState.uploadId = null;
  $("upFile").value = "";
  $("upFileName").textContent = "点击选择，或把 .dem 文件拖到这里";
  $("upStart").disabled = true;
  upResult("");
}

function upFinish() {
  upState.busy = false;
  upState.abort = null;
  $("upStart").disabled = !upState.file;
  $("upStart").hidden = false;
  $("upCancel").hidden = true;
}

function upFriendlyError(msg) {
  const m = String(msg || "");
  if (m.includes("口令错误")) return "口令错误，请检查后重试";
  if (m.includes("Failed to fetch") || m.includes("aborted")) return "网络中断，请重试";
  return m;
}

async function upFetch(url, opts, timeoutMs) {
  const ctrl = new AbortController();
  upState.abort = ctrl;
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 90000);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  } finally {
    clearTimeout(timer);
    upState.abort = null;
  }
}

let upWarmAt = 0;
async function checkService(force) {
  const el = $("upService");
  if (!UPLOAD_ENDPOINT) {
    el.className = "up-service err";
    el.textContent = "上传服务尚未部署，暂时不可用";
    return false;
  }
  if (!force && Date.now() - upWarmAt < 60000) return true;
  el.className = "up-service";
  el.textContent = "正在连接上传服务…";
  try {
    const res = await fetch(UPLOAD_ENDPOINT + "/health", { cache: "no-store" });
    const d = await res.json();
    if (!res.ok || !d.ok) throw new Error();
    upWarmAt = Date.now();
    el.className = "up-service ok";
    el.textContent = "服务就绪 · 已有 " + d.matches + " 场比赛 · 单文件上限 " +
      Math.round((d.maxBytes || 300 * 1024 * 1024) / 1024 / 1024) + "MB";
    return true;
  } catch (_) {
    el.className = "up-service err";
    el.textContent = "上传服务暂时不可用，请稍后重试。持续失败请联系群主。";
    return false;
  }
}

function warmUpUpload() { checkService(false); }

async function checkExists() {
  if (!upState.file || !upCode() || !UPLOAD_ENDPOINT) return;
  if ($("upForce").checked) return;
  const matchId = upState.file.name.replace(/\.dem$/i, "");
  try {
    const { res, data } = await upFetch(UPLOAD_ENDPOINT + "/check", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-upload-code": upCode() },
      body: JSON.stringify({ matchId }),
    }, 40000);
    if (res.status === 401) { upLog("口令错误，请检查后重试", "err"); return; }
    if (!res.ok) return;
    if (data.exists) {
      upLog("比赛 " + matchId + " 已存在（按 ID 去重），无需重复上传", "ok");
      upStatus("已存在，无需上传");
      $("upStart").disabled = true;
    } else if (!upState.busy) {
      upStatus("");
      $("upStart").disabled = false;
    }
  } catch (_) { /* 真正上传时还会再校验 */ }
}

function pickFile(f) {
  upResult("");
  if (!f) return;
  if (!/^\d{7,12}\.dem$/i.test(f.name)) {
    upLog("文件名必须是比赛 ID，例如 9061520546.dem", "err");
    upReset();
    return;
  }
  if (f.size > 300 * 1024 * 1024) {
    upLog("文件超过 300MB", "err");
    upReset();
    return;
  }
  upState.file = f;
  $("upFileName").textContent = f.name + " · " + (f.size / 1024 / 1024).toFixed(1) + " MB";
  $("upStart").disabled = false;
  if ($("upForce").checked) {
    upStatus("已选择（将覆盖同名比赛），点「开始上传并解析」");
  } else {
    upStatus("已选择，点「开始上传并解析」");
    checkExists();
  }
}

function initUploadTab() {
  const fileInput = $("upFile");
  const startBtn = $("upStart");
  const saved = localStorage.getItem("uploadCode") || sessionStorage.getItem("uploadCode");
  if (saved) {
    $("upCode").value = saved;
    $("upRemember").checked = !!localStorage.getItem("uploadCode");
  }
  $("upCodeHint").textContent = UPLOAD_HINT || "";

  if (!UPLOAD_ENDPOINT) {
    upStatus("上传服务尚未部署，暂时不可用。");
    startBtn.disabled = true;
    return;
  }

  $("upDrop").addEventListener("click", () => fileInput.click());
  ["dragenter", "dragover"].forEach((ev) => $("upDrop").addEventListener(ev, (e) => {
    e.preventDefault();
    $("upDrop").classList.add("dragover");
  }));
  ["dragleave", "drop"].forEach((ev) => $("upDrop").addEventListener(ev, (e) => {
    e.preventDefault();
    $("upDrop").classList.remove("dragover");
  }));
  $("upDrop").addEventListener("drop", (e) => {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) pickFile(f);
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());

  fileInput.addEventListener("change", () => {
    const f = fileInput.files && fileInput.files[0];
    if (f) pickFile(f);
  });

  $("upCode").addEventListener("blur", () => { if (upCode()) checkExists(); });

  $("upForce").addEventListener("change", () => {
    if ($("upForce").checked) {
      upStatus(upState.file ? "已选择（将覆盖同名比赛），点「开始上传并解析」" : "勾选后上传会覆盖同名比赛");
    } else if (upState.file) {
      checkExists();
    }
  });

  $("upStart").addEventListener("click", () => {
    if (upState.busy) return;
    const code = upCode();
    if (!code) { upLog("请先输入上传口令", "err"); $("upCode").focus(); return; }
    if (!upState.file) { upLog("请先选择 .dem 文件", "err"); return; }
    if ($("upRemember").checked) {
      upStore("uploadCode", code);
      sessionStorage.removeItem("uploadCode");
    } else {
      sessionStorage.setItem("uploadCode", code);
      upStore("uploadCode", null);
    }
    uploadAndParse(upState.file, code);
  });

  $("upCancel").addEventListener("click", async () => {
    if (!upState.busy) return;
    upState.cancelled = true;
    if (upState.abort) upState.abort.abort();
    if (upState.uploadId && upCode()) {
      fetch(UPLOAD_ENDPOINT + "/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-upload-code": upCode() },
        body: JSON.stringify({ uploadId: upState.uploadId }),
      }).catch(() => {});
    }
    upLog("已取消上传", "err");
    upStatus("已取消");
    upSetProgress(0);
    upFinish();
  });

  window.addEventListener("beforeunload", (e) => {
    if (upState.busy) { e.preventDefault(); e.returnValue = ""; }
  });
}

async function uploadAndParse(file, code) {
  upState.busy = true;
  upState.cancelled = false;
  upState.startedAt = Date.now();
  $("upStart").disabled = true;
  $("upStart").hidden = true;
  $("upCancel").hidden = false;
  $("upLog").innerHTML = "";
  upResult("");
  upSetProgress(0);
  checkService(false);

  try {
    const forceParse = $("upForce").checked;
    const uploadId = [...crypto.getRandomValues(new Uint8Array(16))]
      .map(b => b.toString(16).padStart(2, "0")).join("");
    upState.uploadId = uploadId;
    const total = Math.ceil(file.size / UP_CHUNK);
    upLog((forceParse ? "重新解析模式：" : "") + "开始上传 " + total + " 个分片…");

    for (let i = 0; i < total; i++) {
      if (upState.cancelled) return;
      const blob = file.slice(i * UP_CHUNK, Math.min(file.size, (i + 1) * UP_CHUNK));
      let lastErr = null;
      let ok = false;
      for (let attempt = 1; attempt <= UP_MAX_RETRY && !upState.cancelled; attempt++) {
        try {
          const chunkHeaders = {
            "Content-Type": "application/octet-stream",
            "x-upload-code": code,
            "x-upload-id": uploadId,
            "x-chunk-index": String(i),
            "x-chunk-total": String(total),
            "x-file-name": file.name,
          };
          if (forceParse) chunkHeaders["x-force"] = "1";
          const { res, data } = await upFetch(UPLOAD_ENDPOINT + "/upload", {
            method: "POST",
            headers: chunkHeaders,
            body: blob,
          }, 120000);
          if (res.status === 409 && data.code === "EXISTS") {
            upSetProgress(100);
            upLog(data.error, "ok");
            upStatus("已存在，跳过上传");
            upFinish();
            return;
          }
          if (res.status === 401) throw new Error("口令错误，请检查后重试");
          if (!res.ok) throw new Error(data.error || ("上传失败 HTTP " + res.status));
          ok = true;
          break;
        } catch (err) {
          if (upState.cancelled) return;
          lastErr = err;
          if (String(err.message || "").includes("口令错误")) throw err;
          if (attempt < UP_MAX_RETRY) {
            upLog("第 " + (i + 1) + " 片失败，重试 " + attempt + "/" + (UP_MAX_RETRY - 1) + "…", "err");
            await new Promise(r => setTimeout(r, 700 * attempt));
          }
        }
      }
      if (!ok) throw lastErr || new Error("上传失败");

      const pct = Math.round((i + 1) / total * 60);
      upSetProgress(pct);
      const elapsed = (Date.now() - upState.startedAt) / 1000;
      upStatus("上传中 " + (i + 1) + "/" + total + " · " + pct + "% · 已用 " + elapsed.toFixed(0) + "s");
    }

    upState.uploadId = null;
    upSetProgress(62);
    upStatus("上传完成，开始解析…");
    const start = await upFetch(UPLOAD_ENDPOINT + "/parse", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-upload-code": code },
      body: JSON.stringify({ uploadId, force: forceParse }),
    }, 60000);
    if (start.res.status === 401) throw new Error("口令错误，请检查后重试");
    if (!start.res.ok) throw new Error(start.data.error || "无法开始解析");
    $("upCancel").hidden = true;
    upLog("任务已创建：" + start.data.jobId);

    const jobId = start.data.jobId;
    let lastStage = "";
    while (true) {
      if (upState.cancelled) return;
      if (Date.now() - upState.startedAt > 15 * 60 * 1000) throw new Error("解析超时，请稍后重试");
      await new Promise(r => setTimeout(r, 1500));
      const { res, data } = await upFetch(
        UPLOAD_ENDPOINT + "/status?jobId=" + encodeURIComponent(jobId), {}, 40000);
      if (!res.ok) throw new Error(data.error || "查询状态失败");
      if (data.stage && data.stage !== lastStage) {
        lastStage = data.stage;
        upLog(data.stage);
      }
      const elapsed = ((Date.now() - upState.startedAt) / 1000).toFixed(0);
      upSetProgress(data.state === "done" ? 100 : Math.min(95, 62 + Number(elapsed) * 0.4));
      upStatus(data.state === "done" ? "完成" : (data.stage || "处理中") + " · 已用 " + elapsed + "s");
      if (data.state === "done") {
        const r = data.result || {};
        if (r.skipped) {
          upLog("比赛 " + r.matchId + " 已存在，未重复解析", "ok");
          upStatus("已存在，无需重复上传");
          upFinish();
          return;
        }
        upLog("比赛 " + r.matchId + " 解析成功，当前共 " + r.matchCount + " 场", "ok");
        upStatus("完成");
        const dur = Math.floor((r.duration || 0) / 60) + ":" +
          String((r.duration || 0) % 60).padStart(2, "0");
        const win = r.winner === "radiant" ? "天辉胜" : r.winner === "dire" ? "夜魇胜" : "胜负未知";
        const ver = Date.now();
        upResult(
          "<div><b>比赛 " + r.matchId + "</b> 解析完成 · " + dur + " · " + win +
          " · 当前共 " + r.matchCount + " 场</div>" +
          '<div style="margin-top:6px">' +
          '<a href="?v=' + ver + "#match=" + r.matchId + '">查看本场明细</a>' +
          ' · <a href="?v=' + ver + '">刷新主页</a></div>'
        );
        upFinish();
        return;
      }
      if (data.state === "error") throw new Error(data.message || "解析失败");
    }
  } catch (err) {
    if (!upState.cancelled) {
      upLog(upFriendlyError(err.message || err), "err");
      upStatus("失败");
    }
  } finally {
    if (!upState.cancelled) upFinish();
  }
}

document.querySelectorAll("[data-rating-mode]").forEach(btn => {
  btn.addEventListener("click", () => setRatingMode(btn.dataset.ratingMode));
});
syncRatingModeUI();
initUploadTab();
renderStats();
renderHeroes();
renderBioSpotlight();
renderBioWall();
renderPlayers();

const profileUI = window.ReplayProfiles.mount({root: $("profileRoot"), players: PLAYERS, matches: MATCHES, biographies: typeof BIOGRAPHIES !== "undefined" ? BIOGRAPHIES : [], bioBgMap: typeof BIO_BG_MAP !== "undefined" ? BIO_BG_MAP : {}, avatarHtml: playerAvatar});
// Only player profiles and match details need the full replay history.
let historyLoading = false;
function loadMatchHistory() {
  const status = $("matchLoading");
  if (historyLoading) return;
  historyLoading = true;
  const retry = status.querySelector("button");
  const label = status.querySelector("span");
  label.textContent = "正在加载比赛明细…";
  retry.hidden = true;
  const script = document.createElement("script");
  script.src = MATCH_DATA_URL;
  script.onerror = () => {
    historyLoading = false;
    script.remove();
    label.textContent = "比赛明细加载失败。";
    retry.hidden = false;
    retry.onclick = loadMatchHistory;
  };
  script.onload = () => {
    const rows = window.MATCH_DATA && window.MATCH_DATA.matches;
    if (!Array.isArray(rows) || !rows.length) return script.onerror();
    // The mounted profile component holds this same array reference.
    for (const row of rows) MATCHES.push(row);
    historyLoading = false;
    routeLocation();
  };
  document.head.appendChild(script);
}
function routeLocation() {
  const q = new URLSearchParams(location.hash.slice(1));
  const details = q.has("player") || q.has("match") || ["profile", "match"].includes(q.get("tab"));
  const loading = details && !MATCHES.length;
  $("matchLoading").hidden = !loading;
  if (loading) {
    showTab(q.has("player") || q.get("tab") === "profile" ? "profile" : "match");
    loadMatchHistory();
    return;
  }
  if (q.has("player")) {
    showTab("profile");
    profileUI.show(q.get("player"), q);
  } else if (q.has("bio")) {
    showTab("bio");
    renderBioDetail(q.get("bio"));
  } else if (q.has("hero")) {
    showTab("hero");
    renderHeroDetail(q.get("hero"));
  } else if (q.has("match")) {
    const sub = q.get("sub");
    if (sub && MATCH_SUBS.some(x => x[0] === sub)) matchState.sub = sub;
    showTab("match");
    if (matchById(q.get("match"))) selectMatch(q.get("match"), false);
  } else {
    const tab = q.get("tab");
    showTab(["stats","hero","profile","bio","match","roll","upload","rules"].includes(tab) ? tab : "stats");
    if (tab === "hero") showHeroList();
    if (tab === "bio") showBioList();
    if (tab === "profile") profileUI.show(profileUI.id || (PLAYERS[0] && PLAYERS[0].id));
  }
}
window.addEventListener("hashchange", routeLocation);

let mResizeTimer = null;
window.addEventListener("resize", () => {
  if (!$("pane-match").classList.contains("active") || !matchState.id) return;
  clearTimeout(mResizeTimer);
  mResizeTimer = setTimeout(() => renderSub(matchById(matchState.id)), 180);
});

routeLocation();

// 预览模式：index.html?demo=1 自动切到 Roll 并生成 3 套
if (new URLSearchParams(location.search).get("demo")) {
  showTab("roll");
  state.selected = new Set(ReplayRoll.pickDemoIds(PLAYERS));
  renderPlayers();
  roll();
}
