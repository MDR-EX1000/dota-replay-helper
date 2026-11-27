# -*- coding: utf-8 -*-
"""
对黑 roll 点脚本（规则版）：支持统一 S=64 三评分模式（标准均衡 / 对黑实战 / 天梯主导）与核心对位保护。

规则 R1-R6:
    R1 名单结构   建议 6 核 + 4 辅，但不作为硬门槛（不满足记 WARN）
    R2 每队结构   两队核心数差 ≤ 1；全能默认当酱油，核心少的一边用核心率最高的全能补核心
    R3 均分差     两队综合分均值差 ≤ 12（与 S=64 下的 45%–55% 胜率区间精确对齐）
    R4 预测胜率   45% ≤ 胜率 ≤ 55%（按统一 5v5 逻辑回归标度 S=64 计算）
    R5 不堆叠     综合分前 2 名不同队，且核心位前 2 名不同队
    R6 后2名分开  综合分最低的 2 名不同队（非严格：优先满足，不足时补齐并记 WARN）
    核心对位     合格方案排序综合考量总均分差与两队有效核心均分差（diff + 0.35 × core_diff）

若没有任何方案同时满足严格 R1-R5，按顺序逐级放宽并在结果中注明：
    1. 放宽综合前2（保留双强核不同队）
    2. 放宽全部 R5
    3. 放宽 R3 到 18（胜率 43%–57%）
    4. 放宽 R4 到 40%–60%（R3 到 25）

用法:
    python roll.py "玩家1" ... "玩家10"
    python roll.py --mode inhouse "玩家1" ... "玩家10"
    python roll.py --mode ladder  "玩家1" ... "玩家10"
"""

import sys
from datetime import datetime
from itertools import combinations

import balance


ROLL_LEVELS = [
    ("严格规则 R1-R5（含双强核分开）", {"diff": 12, "lo": 0.45, "hi": 0.55, "stack": True, "core_stack": True}),
    ("放宽综合前2（保留双强核分开）", {"diff": 12, "lo": 0.45, "hi": 0.55, "stack": False, "core_stack": True}),
    ("放宽 R5（允许前2同队）", {"diff": 12, "lo": 0.45, "hi": 0.55, "stack": False, "core_stack": False}),
    ("再放宽 R3 到 18", {"diff": 18, "lo": 0.43, "hi": 0.57, "stack": False, "core_stack": False}),
    ("再放宽 R4 到 40%–60%", {"diff": 25, "lo": 0.40, "hi": 0.60, "stack": False, "core_stack": False}),
]


def norm(s):
    return "".join(
        ch for ch in s
        if not (0xE000 <= ord(ch) <= 0xF8FF) and not ch.isspace()
    ).lower()


def resolve(name, players):
    if name in players:
        return name
    key = norm(name)
    cands = [n for n in players if key == norm(players[n]["name"]) or key in norm(players[n]["name"]) or norm(players[n]["name"]) in key]
    return cands[0] if len(cands) == 1 else None


def parse_args():
    # --top / --seed 保留参数仅兼容旧命令
    names, top_n, seed, mode = [], 5, None, balance.DEFAULT_RATING_MODE
    raw = sys.argv[1:]
    i = 0
    while i < len(raw):
        a = raw[i]
        if a == "--top" and i + 1 < len(raw):
            top_n = int(raw[i + 1]); i += 2; continue
        if a.startswith("--top="):
            top_n = int(a.split("=", 1)[1]); i += 1; continue
        if a == "--seed" and i + 1 < len(raw):
            seed = int(raw[i + 1]); i += 2; continue
        if a.startswith("--seed="):
            seed = int(a.split("=", 1)[1]); i += 1; continue
        if a == "--mode" and i + 1 < len(raw):
            mode = raw[i + 1]; i += 2; continue
        if a.startswith("--mode="):
            mode = a.split("=", 1)[1]; i += 1; continue
        names.append(a); i += 1
    return names, top_n, seed, mode


def make_split(sel, combo, scale_s=None):
    team_a = [sel[0]] + list(combo)
    team_b = [p for p in sel if p not in team_a]
    ra = sum(p["rating"] for p in team_a) / 5
    rb = sum(p["rating"] for p in team_b) / 5
    pa = balance.expected(ra, rb, scale_s)
    fixed_a, flex_a = balance.team_structure(team_a)
    fixed_b, flex_b = balance.team_structure(team_b)
    ca, cb, fill_a, fill_b, r2ok = balance.assign_flex(fixed_a, flex_a, fixed_b, flex_b)
    fill_who_a = balance.fill_players(team_a, fill_a)
    fill_who_b = balance.fill_players(team_b, fill_b)
    core_ra, core_rb, core_diff = balance.core_matchup(team_a, fill_a, team_b, fill_b, ra, rb)
    return {
        "team_a": team_a, "team_b": team_b,
        "ra": ra, "rb": rb, "pa": pa,
        "diff": abs(ra - rb),
        "core_ra": core_ra, "core_rb": core_rb, "core_diff": core_diff,
        "score": 100 * (1 - 2 * abs(pa - 0.5)),
        "ca": ca, "cb": cb, "fill_a": fill_a, "fill_b": fill_b, "r2ok": r2ok,
        "fill_who_a": fill_who_a, "fill_who_b": fill_who_b,
    }


def rule_rows(r, top2, limits, bot2=None, core_top2=None):
    """返回 [(规则, 要求, 实际, 是否通过)]，供现场核对。None 表示 WARN。"""
    a_names = {p["name"] for p in r["team_a"]}
    b_names = {p["name"] for p in r["team_b"]}
    top2_a = len(top2 & a_names)
    top2_b = len(top2 & b_names)
    top2_stacked = (top2_a == 2 or top2_b == 2)

    core_top2 = core_top2 or set()
    core_distinct = bool(core_top2) and core_top2 != top2
    core_a = len(core_top2 & a_names)
    core_b = len(core_top2 & b_names)
    core_stacked = bool(core_top2) and (core_a == 2 or core_b == 2)

    if not top2_stacked and not core_stacked:
        r5_ok = True
    elif (top2_stacked and limits.get("stack", True)) or (core_stacked and limits.get("core_stack", False)):
        r5_ok = False
    else:
        r5_ok = None

    r5_actual = f"前2名 A{top2_a}/B{top2_b}" + (f" · 核心前2 A{core_a}/B{core_b}" if core_distinct else "")
    r5_req = "前2名及核心前2不同队" if core_distinct else "前 2 名不同队"

    rows = [
        ("R2 每队结构", "两队核心数差 ≤ 1（全能补位）",
         f"A {r['ca']}核{5-r['ca']}辅 / B {r['cb']}核{5-r['cb']}辅"
         + (f"（A 由 {'、'.join(r.get('fill_who_a', []))} 补核）" if r.get("fill_a") else "")
         + (f"（B 由 {'、'.join(r.get('fill_who_b', []))} 补核）" if r.get("fill_b") else ""),
         r.get("r2ok", True)),
        ("R3 均分差", f"≤ {limits['diff']}", f"{r['diff']:.1f}",
         r["diff"] <= limits["diff"]),
        ("R4 预测胜率", f"{limits['lo']*100:.0f}%–{limits['hi']*100:.0f}%",
         f"{r['pa']*100:.1f}% / {(1-r['pa'])*100:.1f}%",
         limits["lo"] <= r["pa"] <= limits["hi"]),
        ("R5 不堆叠", r5_req, r5_actual, r5_ok),
    ]
    if bot2:
        bot_a = len(bot2 & a_names)
        bot_b = len(bot2 & b_names)
        rows.append(("R6 后2名分开", "后2名不同队（非严格）",
                     f"后2名分布 A{bot_a} / B{bot_b}", True if bot_a == 1 else None))
    rows.append(("核心对位", "两队有效核心均分接近（排序参考）",
                 f"{r['core_ra']:.1f} vs {r['core_rb']:.1f}（差 {r['core_diff']:.1f}）",
                 True if r["core_diff"] <= 25 else None))
    return rows


def main():
    names, top_n, seed, mode = parse_args()
    if mode not in balance.RATING_MODES:
        print(f"未知评分模式: {mode}（可选: {', '.join(balance.RATING_MODES)}）")
        return 1
    spec = balance.get_mode_spec(mode)
    players = balance.build_ratings(balance.load_matches(), mode=mode)

    if len(names) != 10:
        print(f"需要正好 10 个玩家，当前 {len(names)} 个。")
        print("可用玩家:", "、".join(sorted(p["name"] for p in players.values())))
        return 1

    resolved, missing = [], []
    for n in names:
        r = resolve(n, players)
        (resolved if r else missing).append(r or n)
    if missing:
        print(f"找不到: {', '.join(missing)}")
        print("可用玩家:", "、".join(sorted(p["name"] for p in players.values())))
        return 1

    if len(set(resolved)) != 10:
        print("名单中包含重复账号，请选择 10 个不同玩家。")
        return 1
    sel = [players[n] for n in resolved]
    flex_n = sum(1 for p in sel if p.get("flex"))
    cores = sum(1 for p in sel if p["role"] == "核心" and not p.get("flex"))
    supports = 10 - cores - flex_n
    ranked = sorted(sel, key=lambda x: (-x["rating"], x["name"]))
    top2 = {p["name"] for p in ranked[:2]}
    bot2 = {p["name"] for p in ranked[-2:]}
    core_ranked = sorted([p for p in sel if p["role"] == "核心"], key=lambda x: (-x["rating"], x["name"]))
    core_top2 = {p["name"] for p in core_ranked[:2]} if len(core_ranked) >= 2 else set()

    all_splits = [make_split(sel, c, spec["scale_s"]) for c in combinations(sel[1:], 4)]

    chosen_level, pool, qualified, ok6 = None, [], 0, []
    for label, lim in ROLL_LEVELS:
        rows = []
        for r in all_splits:
            if not r.get("r2ok", True):
                continue
            if r["diff"] > lim["diff"]:
                continue
            if not (lim["lo"] <= r["pa"] <= lim["hi"]):
                continue
            a_names = {p["name"] for p in r["team_a"]}
            if lim["stack"] and len(top2 & a_names) in (0, 2):
                continue
            if lim["core_stack"] and core_top2 and len(core_top2 & a_names) in (0, 2):
                continue
            rows.append(r)
        if rows:
            chosen_level, qualified = label, len(rows)
            rows.sort(key=lambda x: (x["diff"] + 0.35 * x["core_diff"], x["diff"], x["core_diff"]))
            ok6 = [r for r in rows if len(bot2 & {p["name"] for p in r["team_a"]}) == 1]
            rest = [r for r in rows if r not in ok6]
            pool = ok6 + rest
            break

    if not pool:
        print("没有任何方案满足最低规则，请检查名单和评分数据。")
        return 1

    chosen = pool[0]
    pa = chosen["pa"]
    limits = next(l for name, l in ROLL_LEVELS if name == chosen_level)

    verdict = ("优秀，推荐开打" if chosen["score"] >= 95 and chosen["diff"] <= 12
               else "合理，可以开打" if chosen["score"] >= 90
               else "勉强，建议重 roll" if chosen["score"] >= 80
               else "不平衡，建议重 roll")

    L = []
    L.append("=" * 72)
    L.append(f"对黑 roll 结果 [{spec['label']}]    {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    L.append(f"名单: {cores} 核 + {supports} 辅 + {flex_n} 全能    {len(all_splits)} 种分法，"
             f"满足【{chosen_level}】的 {qualified} 种，其中满足 R6 的 {len(ok6)} 种")
    L.append("取法: 不抽签，优先满足 R6，再综合总均分差与核心对位均分差排序取第一套")
    L.append("=" * 72)

    L.append("")
    L.append(f"【评分口径：{spec['label']}（{spec['desc']}）】")
    L.append(f"  MMR先验底子 = 1000 + (MMR − 3000) / {spec['mmr_div']:g}（未登记默认 2000）")
    L.append(f"  胜负拟合(BT): 5v5 正则逻辑回归（S={spec['scale_s']:g}, λ={spec['reg_lambda']:g}）")
    if spec["w_perf"] > 0:
        L.append("  多维表现分  : rating.py 逐场单局分按当场位置中心化，场均按 n/(n+5) 收缩")
    L.append("")
    L.append(f"{'玩家':<14}{'综合':>7}{'MMR底':>7}{'胜负BT':>7}{'表现':>7}{'场次':>5}{'胜率':>8}{'定位':>6}")
    for p in sorted(sel, key=lambda x: -x["rating"]):
        L.append(f"{p['name'][:12]:<14}{p['rating']:>7.1f}{p['mmr_prior']:>7.1f}{p['bt']:>7.1f}"
                 f"{p['perf']:>7.1f}{p['games']:>5}{p['win_rate']*100:>7.1f}%{p['role']:>6}")

    L.append("")
    L.append(f"【roll 中】平衡分 {chosen['score']:.1f} | "
             f"预测胜率 {pa*100:.1f}% / {(1-pa)*100:.1f}% | "
             f"均分 {chosen['ra']:.1f} vs {chosen['rb']:.1f}（差 {chosen['diff']:.1f}） | "
             f"核心均分 {chosen['core_ra']:.1f} vs {chosen['core_rb']:.1f}（差 {chosen['core_diff']:.1f}）")
    L.append(f"判定: {verdict}")
    for label, team in (("队伍A", chosen["team_a"]), ("队伍B", chosen["team_b"])):
        members = "、".join(f"{p['name']}({p['rating']:.0f})"
                           for p in sorted(team, key=lambda x: -x["rating"]))
        c = chosen["ca"] if label == "队伍A" else chosen["cb"]
        fill_n = chosen.get("fill_a" if label == "队伍A" else "fill_b", 0)
        who = chosen.get("fill_who_a" if label == "队伍A" else "fill_who_b", [])
        fill = f"，含{'、'.join(who)}补核" if fill_n else ""
        L.append(f"  {label} [核心{c}/酱油{5-c}{fill}]: {members}")

    L.append("")
    L.append("【规则审计】")
    L.append(f"{'规则':<12}{'要求':<22}{'本次实际':<28}{'结果':<8}")
    roster_text = f"{cores} 核 + {supports} 辅" + (f" + {flex_n} 全能" if flex_n else "")
    L.append(f"{'R1 名单结构':<12}{'建议 6核4辅（非硬性）':<22}{roster_text:<28}"
             f"{'PASS' if cores <= 6 <= cores + flex_n else 'WARN':<8}")
    for rule, req, actual, ok in rule_rows(chosen, top2, limits, bot2, core_top2):
        status = "WARN" if ok is None else ("PASS" if ok else "FAIL")
        L.append(f"{rule:<12}{req:<22}{actual:<28}{status:<8}")
    if chosen_level != ROLL_LEVELS[0][0]:
        L.append(f"  注: 当前已放宽为「{chosen_level}」，原因是没有方案同时满足严格规则。")

    L.append("")
    L.append(f"【合格方案明细（共 {len(pool)} 套，满足 R6 且核心对位更均衡者排前）】")
    for i, r in enumerate(pool[:15], 1):
        mark = "  <== 选中" if r is chosen else ""
        L.append(f"  {i}. 平衡 {r['score']:.1f} | 胜率 {r['pa']*100:.1f}%/{(1-r['pa'])*100:.1f}%"
                 f" | 均分 {r['ra']:.1f} vs {r['rb']:.1f} | 核心差 {r['core_diff']:.1f}{mark}")

    print("\n".join(L))
    return 0


if __name__ == "__main__":
    sys.exit(main())
