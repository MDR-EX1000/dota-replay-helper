# -*- coding: utf-8 -*-
"""
生成对黑分组动态网页：docs/index.html

七个 Tab:
    1. 数据统计   —— 玩家汇总表（胜率 / KDA / GPM / XPM / 伤害经济比等）
    2. 玩家资料   —— 个人概览、英雄、比赛、队友与对手
    3. 英雄统计   —— 英雄出场、胜率、人柱力、克制关系与对局记录
    4. 比赛明细   —— 单场经济、战斗、装备与事件
    5. Roll 阵容  —— 勾选 10 人，一次 roll 出 3 套阵容，每套附规则审计
    6. 上传录像   —— 网页上传 .dem，云端解析并自动发布
    7. 规则说明   —— 评分口径、roll 规则、英雄口径与数据来源

数据来自 balance.build_ratings() + stats.aggregate() + hero_stats.summarize()。
每次解析新比赛后重新运行本脚本即可刷新页面。
"""

import argparse
import json
import os
import re
import shutil
from datetime import datetime, timedelta, timezone
from web_safety import script_json

import balance
import hero_stats
import make_match_data
import stats
import steam_profiles

REPLAY_ROOT = os.path.dirname(os.path.abspath(__file__))
DOCS_DIR = os.path.join(REPLAY_ROOT, "docs")
PROFILE_ASSETS = ("player_profiles.js", "player_profiles.css")
APP_ASSETS = ("app.css", "roll_engine.js", "app.js")


def collect_players(matches=None):
    matches = matches if matches is not None else stats.load_matches(stats.DEFAULT_MATCHES_DIR)
    ratings = balance.build_ratings(matches)
    rows = stats.aggregate(matches)
    by_id = {r["_id"]: r for r in rows}
    profiles = steam_profiles.read_cache()

    out = []
    for name, p in ratings.items():
        s = by_id.get(p["id"], {})
        out.append({
            "id": p["id"],
            "identity_status": p["identity_status"],
            "avatar": steam_profiles.avatar_for(p["id"], profiles),
            "samples": p["samples"],
            "name": p["name"],
            "rating": p["rating"],
            "elo": p["elo"],
            "perf": p["perf"],
            "rel": p.get("rel"),
            "role": p["role"],
            "roleDisplay": s.get("定位展示", p["role"]),
            "flex": str(s.get("定位展示", "")).startswith("全能"),
            "coreRateNum": s.get("_core_rate"),
            "provisional": p.get("provisional", False),
            "games": s.get("场次", p["games"]),
            "wins": s.get("胜", 0),
            "losses": s.get("负", 0),
            "winRate": 100 * p["win_rate"] if p["samples"]["results"] else None,
            "coreRate": s.get("核心率", "-"),
            "rankAll": s.get("全场经济平均排名", 0),
            "rankTeam": s.get("队内经济平均排名", 0),
            "kda": s.get("KDA", p["kda"]),
            "kd": s.get("平均K/D/A", p["kd"]),
            "gpm": s.get("平均GPM", p["gpm"]),
            "xpm": s.get("平均XPM", p["xpm"]),
            "nwK": s.get("平均净资产(K)", 0),
            "dmgK": s.get("造成英雄伤害(K)", 0),
            "dmgTakenK": s.get("承受英雄伤害(K)", 0),
            "dmgGold": s.get("伤害/经济", 0),
            "takenGold": s.get("承伤/经济", 0),
            "mmr": s.get("MMR", "-"),
            "mmrNum": s.get("_mmr"),
            "heroes": s.get("常用英雄", ""),
        })
    out.sort(key=lambda x: (-(x["winRate"] or 0), -x["rating"]))
    return out, len(matches)


TEMPLATE = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dota 2 对黑数据统计</title>
<link rel="stylesheet" href="app.css?v=__APP_VER__">
<link rel="stylesheet" href="player_profiles.css?v=__PROFILE_VER__">
<script src="vendor/marked.umd.js"></script>
<script src="vendor/purify.min.js"></script>
</head>
<body>
<div class="app-shell">
<header class="site-header">
  <div class="brand-lockup">
    <svg class="brand-mark" viewBox="0 0 36 36" aria-hidden="true">
      <defs>
        <linearGradient id="radiantG" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#6ce59b"/>
          <stop offset="100%" stop-color="#2fa86a"/>
        </linearGradient>
        <linearGradient id="direG" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#ff7a70"/>
          <stop offset="100%" stop-color="#c9433a"/>
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="32" height="32" rx="9" fill="#121721" stroke="#344056" stroke-width="1.2"/>
      <path d="M8 26 L8 10 L24 10 Z" fill="url(#radiantG)" opacity=".92"/>
      <path d="M28 10 L28 26 L12 26 Z" fill="url(#direG)" opacity=".88"/>
      <path d="M9 27 L27 9" stroke="#0d1016" stroke-width="2.2" stroke-linecap="round"/>
      <circle cx="18" cy="18" r="2.2" fill="#edf0f7"/>
    </svg>
    <div class="brand-copy">
      <h1>Dota 2 对黑数据统计</h1>
      <div class="sub">
        <span class="sub-pill">共 <b id="matchCount"></b> 场比赛</span>
        <span class="sub-pill">选手 <b id="playerCount"></b> 人</span>
        <span class="sub-pill">数据更新于 __TIME__</span>
      </div>
    </div>
  </div>
  <button type="button" class="header-cta" id="headerRollBtn" onclick="navigateTab('roll')">去 Roll 阵容 →</button>
</header>

<nav class="tabs" aria-label="主导航">
  <button class="tab active" data-tab="stats">数据统计</button>
  <button class="tab" data-tab="profile">玩家资料</button>
  <button class="tab" data-tab="hero">英雄统计</button>
  <button class="tab" data-tab="match">比赛明细</button>
  <button class="tab" data-tab="roll">Roll 阵容</button>
  <button class="tab" data-tab="upload">上传录像</button>
  <button class="tab" data-tab="rules">规则说明</button>
</nav>

<section id="pane-stats" class="pane active">
  <h2>玩家数据汇总（默认按胜率降序，点击表头切换排序）</h2>
  <div class="stats-kpis" id="statsKpis"></div>
  <div class="stats-toolbar">
    <div class="search-box">
      <input id="statsSearch" type="search" placeholder="搜索玩家昵称或常用英雄…" autocomplete="off" aria-label="搜索玩家昵称或常用英雄">
    </div>
    <div class="role-pills" id="statsRoleFilters" role="group" aria-label="定位筛选">
      <button type="button" class="role-pill active" data-role="all">全部</button>
      <button type="button" class="role-pill" data-role="核心">核心</button>
      <button type="button" class="role-pill" data-role="全能">全能</button>
      <button type="button" class="role-pill" data-role="酱油">酱油</button>
    </div>
  </div>
  <div class="table-wrap">
    <table class="stats-table">
      <thead id="statsHead"></thead>
      <tbody id="statsBody"></tbody>
    </table>
  </div>
</section>

<section id="pane-hero" class="pane">
  <div id="heroList">
    <h2>英雄出场与胜率（共 <span id="heroTotal"></span> 场比赛，点击表头排序，点击英雄查看详情）</h2>
    <div class="hero-filter">
      <label>最少出场场次 <input id="heroMin" type="number" min="1" step="1" value="3"></label>
      <span id="heroShown" class="hero-shown"></span>
    </div>
    <div class="table-wrap">
      <table class="hero-table">
        <thead id="heroHead"></thead>
        <tbody id="heroBody"></tbody>
      </table>
    </div>
  </div>
  <div id="heroDetail" hidden></div>
</section>

<section id="pane-profile" class="pane"><div id="profileRoot"></div></section>

<section id="pane-match" class="pane">
  <div class="m-layout">
    <aside class="m-side">
      <div class="m-side-head">比赛列表 <span id="mMatchCount"></span></div>
      <div id="matchList" class="match-list"></div>
    </aside>
    <main id="matchDetail" class="m-main">
      <div class="empty">选择一场比赛查看明细</div>
    </main>
  </div>
</section>

<section id="pane-roll" class="pane">
  <h2>1. 选择上场玩家 <span id="hint" class="roll-hint"></span></h2>
  <div class="grid" id="players" data-player-id=""></div>

  <h2 style="margin-top:26px">2. 结果</h2>
  <div id="results"><div class="empty">默认已全选，请反选到 10 人后点击下方 Roll。</div></div>

  <div id="aiAction" class="ai-action">
    <button class="primary" id="aiOpen">交互式匹配改进</button>
    <span class="ai-hint" id="aiHint"></span>
  </div>

  <div class="bar">
    <div class="count">已选 <b id="cnt">0</b> / 10</div>
    <div class="bar-actions">
      <button class="ghost" id="clear">清空</button>
      <button class="ghost" id="top10">选前 10</button>
      <button class="primary" id="roll" disabled>Roll</button>
    </div>
  </div>
</section>

<section id="pane-upload" class="pane">
  <h2>上传录像（.dem）</h2>
  <div class="upload-box">
    <p class="upload-hint">
      从 Dota 2 客户端「观看 → 已下载的重放」找到比赛，文件名就是比赛 ID（例如
      <code>9061520546.dem</code>）。上传后会自动解析、更新统计并重新发布本页，无需再动本地脚本。
    </p>

    <div class="up-service" id="upService">正在检查服务状态…</div>

    <div class="upload-field">
      <span>上传口令</span>
      <input id="upCode" type="password" placeholder="输入口令" autocomplete="off">
      <label class="up-remember"><input id="upRemember" type="checkbox"> 记住</label>
    </div>
    <div class="upload-hint-line" id="upCodeHint"></div>
    <label class="up-force"><input id="upForce" type="checkbox">
      重新解析已存在的比赛（会覆盖旧数据，解析器更新后使用）</label>

    <label class="upload-drop" id="upDrop">
      <input id="upFile" type="file" accept=".dem">
      <svg class="up-drop-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
        <polyline points="17 8 12 3 7 8"/>
        <line x1="12" y1="3" x2="12" y2="15"/>
      </svg>
      <span id="upFileName">点击选择，或把 .dem 文件拖到这里</span>
    </label>

    <div class="up-actions">
      <button class="primary" id="upStart" disabled>开始上传并解析</button>
      <button class="ghost" id="upCancel" hidden>取消</button>
      <span class="up-note">解析约 1–2 分钟，成功后本页数据即可查看</span>
    </div>

    <div class="up-progress" id="upBarWrap" hidden><div class="up-bar" id="upBar"></div></div>
    <div class="up-status" id="upStatus"></div>
    <div class="up-result" id="upResult" hidden></div>
    <ol class="up-log" id="upLog"></ol>
  </div>
</section>

<section id="pane-rules" class="pane">
  <div class="rules-box">
    <h3 style="margin-top:0">一、评分口径</h3>
    <p><code>综合分 = 0.4 × Elo + 0.25 × 表现分 + 0.1 × 对局相对表现分 + 0.25 × MMR分</code></p>
    <p><code>MMR分 = 1000 + (MMR − 3000) / 30</code>：3000 MMR 对应 1000 分，每 1000 MMR 差 33.3 分；未登记 MMR 按 2000 计算（966.7 分）。</p>
    <p><code>对局相对表现分</code>：每场按补刀分核心组（6 人）/ 酱油组（4 人），组内 KDA、GPM、XPM、伤害经济比分别除以组均值，按表现分同权重合成，单场 = 1000 + 500 ×(比值−1)，再按场次 n/(n+5) 收缩。</p>
    <p class="rules-note">Elo 本身已经包含胜负信息，所以不再单独加胜率分，避免重复计算；胜率只在数据表中展示。</p>
    <p><b>Elo</b>：初始 1000，K=32。每场按队伍平均分计算期望胜率，再给 5 人同步加减。</p>
    <p><b>表现分</b>：绝对数值 + 位置基准（不做百分位排名），权重统一：</p>
    <div class="table-wrap">
      <table>
        <tr><th>指标</th><th>权重</th><th>基准（核心 / 酱油）</th></tr>
        <tr><td>KDA</td><td>40%</td><td>3.7 / 2.4</td></tr>
        <tr><td>GPM</td><td>15%</td><td>540 / 335</td></tr>
        <tr><td>XPM</td><td>15%</td><td>720 / 490</td></tr>
        <tr><td>伤害/经济</td><td>30%</td><td>1.59 / 1.40</td></tr>
      </table>
    </div>
    <p><code>原始表现 = 1000 + 500 × Σ[权重 × (实际值/基准值 − 1)]</code><br>
       再按场次收缩：<code>1000 + (原始表现−1000) × n/(n+5)</code>。</p>
  </div>

  <div class="rules-box">
    <h3 style="margin-top:0">二、Roll 规则</h3>
    <div class="table-wrap">
      <table>
        <tr><th>规则</th><th>要求</th><th>说明</th></tr>
        <tr><td>R1 名单结构</td><td>建议 6 核 + 4 辅</td><td>非硬门槛；全能可计入核心数；不满足记 WARN，仍可正常 roll</td></tr>
        <tr><td>R2 每队结构</td><td>两队核心数差 ≤ 1</td><td>与无全能时相同。全能（核心率 40%~60%）当补位：默认算酱油；核心少的一边用全能补核心，核心率最高者优先，能补平就补平，补不齐允许保留 1 个差距，差 &gt;1 才淘汰</td></tr>
        <tr><td>R3 均分差</td><td>两队综合均分差 ≤ 10</td><td>强度接近</td></tr>
        <tr><td>R4 预测胜率</td><td>45% – 55%</td><td>按 Elo 公式计算</td></tr>
        <tr><td>R5 不堆叠</td><td>综合分前 2 名不同队</td><td>避免双强同队</td></tr>
        <tr><td>R6 后 2 名分开</td><td>综合分最低的 2 名不同队</td><td><b>不严格规则</b>：优先满足；满足的方案不足时用其他合格方案补齐，审计记 WARN，不会因此 roll 失败</td></tr>
      </table>
    </div>
    <p>若没有方案同时满足 R1–R5，按固定顺序放宽并在结果中注明：<br>
       1. 放宽 R5 → 2. 把 R3 放宽到 15 → 3. 把 R4 放宽到 40%–60%。</p>
  </div>

  <div class="rules-box">
    <h3 style="margin-top:0">三、为什么这样 roll 没问题</h3>
    <ol>
      <li><b>结构约束</b>：只保留两队核心数差 ≤1 的分法；全能默认当酱油，核心少的一边用核心率最高的全能补核心。</li>
      <li><b>强度硬约束</b>：均分差和预测胜率必须在线内，不达标不进池。</li>
      <li><b>不抽签、直接排序</b>：合格方案按平衡分从高到低排序，展示前 3 套；优先满足 R6，不足时用平衡分最高的非 R6 方案依次补上。</li>
      <li><b>规则审计</b>：每套结果都会列出 R1–R6 的实际值和 PASS / WARN / FAIL，现场可核对。</li>
      <li><b>可复现</b>：同一名单每次得到相同的结果（不抽签）；网页版每次 roll 的方案、合格数量都可见。</li>
    </ol>
  </div>

  <div class="rules-box">
    <h3 style="margin-top:0">四、英雄统计口径</h3>
    <p><b>出场</b>：英雄在多少场比赛里出现过，一场里同一英雄最多算一次。<b>出场率</b> = 出场场次 / 总场次。</p>
    <p><b>胜率</b> = 该英雄所在队伍获胜的场次 / 出场场次，使用原始值，不做平滑；出场很少时胜率波动大，列表默认只显示出场不少于 3 场的英雄，可在页面上调整。</p>
    <p><b>谁最爱玩</b>：出场最多的玩家。<b>人柱力</b>：使用该英雄至少 3 场且原始胜率 &gt; 50% 的玩家中，胜率最高者；同胜率依次比较胜场和出场场次，旁边显示胜率与场次；无人满足条件时显示“虚位以待”。</p>
    <p>点击英雄可查看天辉/夜魇阵营胜率、使用者的出场与胜率，以及逐场记录。<b>克制榜 / 被克榜</b>：与同一对手英雄至少交手 3 场，胜率 ≥60% 进入克制榜，≤40% 进入被克榜；各最多 10 个，按胜率和交手场次排序，不符合条件的数量不补齐。</p>
  </div>

  <div class="rules-box">
    <h3 style="margin-top:0">五、数据来源</h3>
    <p>比赛重放（.dem）在本地用 manta 解析成 JSON，存于 <code>Desktop\replay\json</code>；
       汇总表和本页面由脚本从同一批 JSON 重新计算，不依赖第三方 API。</p>
    <p><b>伤害口径</b>：造成英雄伤害 = 对敌方英雄造成的伤害（<code>m_flHeroDamage</code>）；
       承受英雄伤害 = 战斗日志中敌方英雄对你造成的伤害。两者都不含小兵和防御塔。</p>
  </div>
</section>
</div>

<div id="aiOverlay" class="overlay" onclick="closeAI()"></div>
<aside id="aiDrawer" class="drawer" aria-hidden="true">
  <div class="drawer-head">
    <div>
      <div class="drawer-title">AI 匹配助手</div>
      <div class="drawer-sub">只会调整当前 10 人 · 由 DeepSeek 驱动</div>
    </div>
    <button class="ghost" onclick="closeAI()">关闭</button>
  </div>
  <div class="chat" id="aiMessages"></div>
  <div class="chips">
    <button class="chip" data-prompt="把现在这三套里最平衡的那套再优化一下，给出更合理的分队。">更平衡</button>
    <button class="chip" data-prompt="避免综合分前两名在同一队，重新给一套方案。">避免双强同队</button>
    <button class="chip" data-prompt="解释一下当前三套方案的优缺点。">解释当前方案</button>
    <button class="chip" data-prompt="重新给 3 套不同的阵容。">重新给 3 套</button>
  </div>
  <div class="chat-input">
    <textarea id="aiInput" rows="2" placeholder="例如：让两边核心数更均衡，或者把某人换到另一队…"></textarea>
    <button class="primary" id="aiSend">发送</button>
  </div>
</aside>

<script src="data/matches.js?v=__DATA_VER__"></script>
<script src="player_profiles.js?v=__PROFILE_VER__"></script>
<script src="roll_engine.js?v=__APP_VER__"></script>
<script>
const PLAYERS = __DATA__;
const HERO_STATS = __HEROES__;
const MATCH_COUNT = __MATCHES__;
const MATCHES = (window.MATCH_DATA && window.MATCH_DATA.matches) || [];
const AI_ENDPOINT = __AI_ENDPOINT__;
const UPLOAD_ENDPOINT = __UPLOAD_ENDPOINT__;
const UPLOAD_HINT = __UPLOAD_HINT__;
</script>
<script src="app.js?v=__APP_VER__"></script>
</body>
</html>
"""


def _asset_ver(names):
    mtimes = [
        os.path.getmtime(os.path.join(DOCS_DIR, name))
        for name in names
        if os.path.isfile(os.path.join(DOCS_DIR, name))
    ]
    return str(int(max(mtimes))) if mtimes else "0"


def load_hero_stats(data_path):
    """英雄统计与比赛明细同源：读取刚生成的 matches.js，避免两处口径不一致。"""
    try:
        with open(data_path, encoding="utf-8") as fp:
            text = fp.read()
        data = json.loads(text[text.index("{"):text.rindex("}") + 1])
    except (OSError, ValueError):
        return {"total": 0, "heroes": []}
    return hero_stats.summarize(data.get("matches") or [])


def render_page(players, match_count, ai_endpoint, upload_endpoint, upload_hint, data_ver, updated_at=None,
                hero_data=None):
    values = {
        "__DATA__": script_json(players), "__MATCHES__": str(match_count),
        "__HEROES__": script_json(hero_data if hero_data is not None else {"total": 0, "heroes": []}),
        "__TIME__": updated_at or datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d %H:%M"),
        "__AI_ENDPOINT__": script_json(ai_endpoint), "__UPLOAD_ENDPOINT__": script_json(upload_endpoint),
        "__UPLOAD_HINT__": script_json(upload_hint), "__DATA_VER__": str(data_ver),
        "__PROFILE_VER__": _asset_ver(PROFILE_ASSETS),
        "__APP_VER__": _asset_ver(APP_ASSETS),
    }
    # Substitute once: a nickname containing a placeholder must remain literal data.
    pattern = "|".join(re.escape(key) for key in values)
    return re.sub(pattern, lambda match: values[match.group(0)], TEMPLATE)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--matches-dir", default=stats.DEFAULT_MATCHES_DIR)
    ap.add_argument("--output-dir", default=DOCS_DIR)
    ap.add_argument("--local-preview", action="store_true", help="disable cloud upload and AI endpoints")
    ap.add_argument("--no-avatar-refresh", action="store_true", help="use cached avatars without contacting Steam")
    args = ap.parse_args()
    matches = stats.load_matches(args.matches_dir)
    if not matches:
        print("没有有效比赛，已保留现有网页。请指定 --matches-dir。")
        return 1
    if not args.no_avatar_refresh:
        sync = steam_profiles.refresh_profiles(matches)
        messages = {"no_key": "未配置 Steam Key，沿用缓存或默认头像", "unchanged": "录像数据未变化，使用缓存",
                    "updated": "已更新 %s 位选手头像" % sync["updated"], "partial": "部分头像未获取，保留原缓存",
                    "failed": "Steam 暂不可用，保留原缓存"}
        print("Steam头像：" + messages[sync["status"]])
    output_dir = os.path.abspath(args.output_dir)
    make_match_data.build(args.matches_dir, os.path.join(output_dir, "data", "matches.js"))
    players, match_count = collect_players(matches)
    ai_endpoint = ""
    upload_endpoint = ""
    upload_hint = "口令见群公告，或向群主索要。"
    try:
        with open(os.path.join(REPLAY_ROOT, "cloudbase.json"), encoding="utf-8") as fp:
            conf = json.load(fp)
        ai_endpoint = conf.get("ai_endpoint", "")
        upload_endpoint = conf.get("upload_endpoint", "")
        upload_hint = conf.get("upload_hint", upload_hint)
    except (OSError, json.JSONDecodeError):
        pass
    if args.local_preview:
        ai_endpoint = upload_endpoint = ""
        upload_hint = "本地预览：云端上传和 AI 接口已关闭。"
    data_path = os.path.join(output_dir, "data", "matches.js")
    data_ver = str(int(os.path.getmtime(data_path))) if os.path.isfile(data_path) else "0"

    html = render_page(players, match_count, ai_endpoint, upload_endpoint, upload_hint, data_ver,
                       hero_data=load_hero_stats(data_path))
    os.makedirs(output_dir, exist_ok=True)
    if output_dir != os.path.abspath(DOCS_DIR):
        shutil.copytree(os.path.join(DOCS_DIR, "vendor"), os.path.join(output_dir, "vendor"), dirs_exist_ok=True)
        for name in (*PROFILE_ASSETS, *APP_ASSETS):
            shutil.copy2(os.path.join(DOCS_DIR, name), os.path.join(output_dir, name))
    out = os.path.join(output_dir, "index.html")
    with open(out, "w", encoding="utf-8") as fp:
        fp.write(html)
    print(f"已生成: {out}")
    print(f"比赛数: {match_count}，玩家数: {len(players)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
