# -*- coding: utf-8 -*-
"""
5v5 对黑评分与分队器：统一标度 S=64，支持「标准均衡」「对黑实战」「天梯主导」三评分模式。

用法:
    python balance.py                                        # 显示当前默认模式评分（标准均衡）
    python balance.py --mode inhouse                         # 显示对黑实战版评分
    python balance.py --mode ladder                          # 显示天梯主导版评分
    python balance.py "玩家A" "玩家B" ... (10个)              # 生成分队方案
    python balance.py --mode balanced --top 10 "玩家A" ...    # 指定模式与前 N 套方案

评分（统一 S = 64 三模式）:
    MMR先验底子 : 1000 + (MMR − 3000) / 15（未登记默认按 2000 → 933.3 计算）
    胜负拟合(BT): 5v5 全局正则逻辑回归（Bradley-Terry，统一 S = 64），L2 正则项 λ 拉向各自 MMR 底子，
                 消除比赛顺序依赖并自动扣除队友与对手强弱。
                 （5v5 每场均势对局提供约 0.01 信息量，故 λ=0.40 对应约 40 场对半，
                   λ=1.20 对应约 120 场对半，λ=3.00 对应约 300 场对半。）
    多维表现分  : 复用 rating.py 逐场单局分（去除败方 9.9 封顶差），减去当场同位置（核心/辅助）
                 均值后求场均并按 n/(n+5) 收缩，映射到 1000 + 55 × 收缩均差。
                 彻底消除 50% 核心率悬崖，且与胜负解耦。

    模式 1（默认 · balanced / 标准均衡）:
        S = 64, λ = 1.20, 综合分 = 0.75 × BT胜负分 + 0.25 × 多维表现分（约 120 场对半，均衡稳健）
    模式 2（inhouse / 对黑实战）:
        S = 64, λ = 0.40, 综合分 = 0.65 × BT胜负分 + 0.35 × 多维表现分（约 40 场对半，强战绩与高表现易反转跨档）
    模式 3（ladder / 天梯主导）:
        S = 64, λ = 3.00, 综合分 = 0.90 × BT胜负分 + 0.10 × 多维表现分（约 300 场对半，守住天梯梯队 + 10% 轻表现破平）
"""

import glob
import json
import math
import os
import sys
from collections import defaultdict
from itertools import combinations

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
MATCHES_DIR = os.path.join(SCRIPT_DIR, "json")

BASE = 1000.0
DEFAULT_MMR = 2000
MMR_CENTER = 3000.0
DEFAULT_SCALE_S = 64.0
DEFAULT_RATING_MODE = "balanced"

RATING_MODES = {
    "balanced": {
        "key": "balanced",
        "label": "标准均衡",
        "short": "标准均衡",
        "desc": "75% 胜负拟合(约120场对半) + 25% 多维单局表现",
        "mmr_div": 15.0,
        "scale_s": 64.0,
        "reg_lambda": 1.20,
        "w_perf": 0.25,
        "perf_scale": 55.0,
    },
    "inhouse": {
        "key": "inhouse",
        "label": "对黑实战",
        "short": "对黑实战",
        "desc": "65% 胜负拟合(约40场对半) + 35% 多维单局表现",
        "mmr_div": 15.0,
        "scale_s": 64.0,
        "reg_lambda": 0.40,
        "w_perf": 0.35,
        "perf_scale": 55.0,
    },
    "ladder": {
        "key": "ladder",
        "label": "天梯主导",
        "short": "天梯主导",
        "desc": "90% 胜负拟合(约300场对半) + 10% 多维单局表现",
        "mmr_div": 15.0,
        "scale_s": 64.0,
        "reg_lambda": 3.00,
        "w_perf": 0.10,
        "perf_scale": 55.0,
    },
}

DEFAULT_BASELINES = {
    "核心": {"kda": 3.7, "gpm": 540.0, "xpm": 720.0, "dmg_gold": 1.59},
    "酱油": {"kda": 2.4, "gpm": 335.0, "xpm": 490.0, "dmg_gold": 1.40},
}


def get_mode_spec(mode=None):
    key = mode if mode in RATING_MODES else DEFAULT_RATING_MODE
    return RATING_MODES[key]


def load_baselines():
    """读取 baselines.json；缺失或格式错误时使用默认值（保留兼容）。"""
    path = os.path.join(SCRIPT_DIR, "baselines.json")
    if not os.path.isfile(path):
        return DEFAULT_BASELINES
    try:
        with open(path, encoding="utf-8") as fp:
            data = json.load(fp)
        result = {}
        for role, default in DEFAULT_BASELINES.items():
            row = data.get(role, {})
            result[role] = {}
            for key, dv in default.items():
                v = row.get(key, dv)
                result[role][key] = float(v) if float(v) > 0 else dv
        return result
    except (OSError, json.JSONDecodeError, ValueError, TypeError) as exc:
        print(f"[警告] baselines.json 读取失败，使用默认基准: {exc}")
        return DEFAULT_BASELINES


def load_mmr():
    path = os.path.join(SCRIPT_DIR, "mmr.json")
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, encoding="utf-8") as fp:
            return {str(k): v for k, v in json.load(fp).items()}
    except (OSError, json.JSONDecodeError):
        return {}


def load_aliases():
    path = os.path.join(SCRIPT_DIR, "aliases.json")
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, encoding="utf-8") as fp:
            return {str(k): str(v) for k, v in json.load(fp).items()}
    except (OSError, json.JSONDecodeError):
        return {}


def load_matches():
    matches = []
    for p in glob.glob(os.path.join(MATCHES_DIR, "match_*.json")):
        if p.endswith("_raw.json"):
            continue
        try:
            with open(p, encoding="utf-8") as fp:
                d = json.load(fp)
        except (OSError, json.JSONDecodeError):
            continue
        if len(d.get("players", [])) == 10 and d.get("duration", 0) > 0:
            matches.append(d)
    matches.sort(key=lambda d: d.get("start_time", 0))
    return matches


def relative_perf_scores(matches, resolver):
    """旧版对局相对表现分（保留兼容，供旧单测或回溯对照使用）。"""
    from player_data import metric
    out = defaultdict(list)
    for match in matches:
        players = match.get("players", [])
        groups = {"core": [], "sup": []}
        for team in ("radiant", "dire"):
            members = [(i, p) for i, p in enumerate(players) if p.get("team") == team]
            if any(metric(p, "last_hits") is None or metric(p, "net_worth") is None for _, p in members):
                members = []
            members.sort(key=lambda ip: (-metric(ip[1], "last_hits"), -metric(ip[1], "net_worth"), ip[0]))
            for rank, (i, p) in enumerate(members, 1):
                groups["core" if rank <= 3 else "sup"].append((i, p))
        for members in groups.values():
            values = {}
            for i, p in members:
                k, d, a = (metric(p, f) for f in ("kills", "deaths", "assists"))
                gpm, xpm = metric(p, "gold_per_min"), metric(p, "xp_per_min")
                dmg, nw = metric(p, "hero_damage"), metric(p, "net_worth")
                if None in (k, d, a, gpm, xpm, dmg, nw) or nw <= 0:
                    continue
                values[i] = {"kda": (k + a) / max(d, 1), "gpm": gpm, "xpm": xpm, "dmg_gold": dmg / nw}
            if len(values) < 2:
                continue
            means = {f: sum(v[f] for v in values.values()) / len(values) for f in ("kda", "gpm", "xpm", "dmg_gold")}
            for i, v in values.items():
                ratio = sum(w * (v[f] / means[f] if means[f] > 0 else 1.0)
                            for f, w in (("kda", .40), ("gpm", .15), ("xpm", .15), ("dmg_gold", .30)))
                key = resolver.resolve(players[i], match, i)[0]
                out[key].append(max(BASE - 500, min(BASE + 500, BASE + 500 * (ratio - 1))))
    return out


def match_perf_scores(matches, resolver):
    """复用 rating.py 逐场多维单局评分（去除败方 9.9 封顶差）并按当场位置中心化。

    每队按当场补刀排名前 3 为核心、后 2 为辅助（同补刀比净资产），字段缺失的队伍跳过。
    返回 (records, role_means)：
      records: {玩家key: [(role_name, raw_score_0_to_10), ...]}
      role_means: {"core": float, "sup": float}
    """
    import rating as match_rating
    from player_data import metric

    records = defaultdict(list)
    role_scores = {"core": [], "sup": []}

    for match in matches:
        players_raw = match.get("players", [])
        if len(players_raw) != 10:
            continue
        adapted = []
        idx_to_key = {}
        for i, p in enumerate(players_raw):
            idx_to_key[i] = resolver.resolve(p, match, i)[0]
            adapted.append({
                "pid": i,
                "team": p.get("team", ""),
                "last_hits": metric(p, "last_hits"),
                "kills": metric(p, "kills"),
                "deaths": metric(p, "deaths"),
                "assists": metric(p, "assists"),
                "net_worth": metric(p, "net_worth"),
                "hero_damage": metric(p, "hero_damage"),
                "tower_damage": metric(p, "tower_damage"),
                "hero_damage_taken": metric(p, "hero_damage_taken"),
                "stuns": metric(p, "stuns"),
                "healing": metric(p, "hero_healing"),
                "wards_placed": metric(p, "observer_sentry_wards"),
                "wards_destroyed": metric(p, "wards_destroyed"),
            })
        for team in ("radiant", "dire"):
            ps = [p for p in adapted if p["team"] == team and match_rating._complete(p)
                  and p["last_hits"] is not None]
            if len(ps) != 5:
                continue
            ps.sort(key=lambda p: (-p["last_hits"], -p["net_worth"], p["pid"]))
            totals = {
                k: sum(p[k] for p in ps)
                for k in ("hero_damage", "kills", "assists", "net_worth", "tower_damage",
                          "hero_damage_taken", "stuns", "wards_placed", "wards_destroyed",
                          "healing", "deaths")
            }
            for rank, p in enumerate(ps):
                role_idx = 0 if rank < 3 else 1
                role_name = "core" if role_idx == 0 else "sup"
                r = lambda key, v, tot: match_rating._ratio(v, tot, match_rating.BASE[key][role_idx])
                dmg = r("dmg", p["hero_damage"], totals["hero_damage"])
                aw = 0.7 if role_idx == 0 else 1.0
                part = r("part", p["kills"] + aw * p["assists"],
                         totals["kills"] + aw * totals["assists"])
                eco = r("eco", p["net_worth"], totals["net_worth"])
                tower = r("tower", p["tower_damage"], totals["tower_damage"])
                tank = r("tank", p["hero_damage_taken"], totals["hero_damage_taken"])
                stun = r("stun", p["stuns"], totals["stuns"])
                ward = r("ward", p["wards_placed"] + p["wards_destroyed"],
                         totals["wards_placed"] + totals["wards_destroyed"])
                heal = r("heal", p["healing"], totals["healing"]) if totals["healing"] > 0 else 0.0
                suputil = max(ward, 0.5 * heal + 0.5 * ward)
                live = 2.0 - r("death", p["deaths"], totals["deaths"]) if totals["deaths"] else 1.0
                W = match_rating.W_CORE if role_idx == 0 else match_rating.W_SUP
                raw = (W["dmg"] * dmg + W["part"] * part + W["eco"] * eco
                       + W["tower"] * tower + W["tank"] * tank
                       + W["stun"] * stun + W["suputil"] * suputil
                       + W["live"] * live)
                score = max(0.0, min(10.0, 6.0 + (raw - 1.0) * match_rating.SCALE * 2.5))
                key = idx_to_key[p["pid"]]
                records[key].append((role_name, score))
                role_scores[role_name].append(score)

    role_means = {
        rn: (sum(vals) / len(vals) if vals else 6.0)
        for rn, vals in role_scores.items()
    }
    return records, role_means


def fit_bt_ratings(matches, resolver, mmr_prior, scale_s=DEFAULT_SCALE_S, reg_lambda=1.20):
    """5v5 全局正则 Bradley-Terry 胜负拟合（严格凸优化，纯 Python 牛顿法求解）。

    目标函数：
      L(x) = -Σ[y_m log p_m + (1-y_m) log(1-p_m)] + (λ/2) Σ(x_i - x0_i)^2
    其中 x_i = (r_i - 1000) / S，x0_i = (mmr_prior_i - 1000) / S，
    p_m = sigmoid((mean(x_rad) - mean(x_dire)))。
    """
    keys = sorted(mmr_prior.keys())
    n = len(keys)
    if n == 0:
        return {}
    idx = {k: i for i, k in enumerate(keys)}
    x0 = [(mmr_prior[k] - BASE) / scale_s for k in keys]
    x = list(x0)

    games = []
    for match in matches:
        if not isinstance(match.get("radiant_win"), bool):
            continue
        teams = {"radiant": [], "dire": []}
        for i, p in enumerate(match.get("players", [])):
            team = p.get("team")
            if team in teams:
                key = resolver.resolve(p, match, i)[0]
                if key in idx:
                    teams[team].append(idx[key])
        if (len(teams["radiant"]) == 5 and len(teams["dire"]) == 5
                and len(set(teams["radiant"] + teams["dire"])) == 10):
            games.append((teams["radiant"], teams["dire"], 1.0 if match["radiant_win"] else 0.0))

    if not games:
        return {k: mmr_prior[k] for k in keys}

    for _ in range(30):
        grad = [reg_lambda * (x[i] - x0[i]) for i in range(n)]
        hess = [[reg_lambda if i == j else 0.0 for j in range(n)] for i in range(n)]
        for rad, dire, y in games:
            diff = (sum(x[i] for i in rad) - sum(x[i] for i in dire)) / 5.0
            diff = max(-20.0, min(20.0, diff))
            p = 1.0 / (1.0 + math.exp(-diff))
            err = (p - y) / 5.0
            w = p * (1.0 - p) / 25.0
            for i in rad:
                grad[i] += err
            for i in dire:
                grad[i] -= err
            for i in rad:
                for j in rad:
                    hess[i][j] += w
                for j in dire:
                    hess[i][j] -= w
            for i in dire:
                for j in rad:
                    hess[i][j] -= w
                for j in dire:
                    hess[i][j] += w

        # 高斯消元（列主元）求解 hess * delta = grad
        aug = [hess[i][:] + [grad[i]] for i in range(n)]
        for col in range(n):
            piv = max(range(col, n), key=lambda r: abs(aug[r][col]))
            aug[col], aug[piv] = aug[piv], aug[col]
            if abs(aug[col][col]) < 1e-12:
                continue
            for r in range(col + 1, n):
                fac = aug[r][col] / aug[col][col]
                for c in range(col, n + 1):
                    aug[r][c] -= fac * aug[col][c]
        delta = [0.0] * n
        for i in range(n - 1, -1, -1):
            if abs(aug[i][i]) < 1e-12:
                continue
            rhs = aug[i][n] - sum(aug[i][j] * delta[j] for j in range(i + 1, n))
            delta[i] = rhs / aug[i][i]

        max_step = max(abs(d) for d in delta) if delta else 0.0
        # 阻尼保护，防止极端 MMR 测试样本一步跳太远
        step_scale = 1.0 if max_step <= 2.0 else 2.0 / max_step
        for i in range(n):
            x[i] -= step_scale * delta[i]
        if max_step < 1e-9:
            break

    return {keys[i]: BASE + x[i] * scale_s for i in range(n)}


def build_ratings(matches, mode=DEFAULT_RATING_MODE):
    """计算玩家三模式评分（标准均衡 / 对黑实战 / 天梯主导），默认顶层字段采用 mode 对应值。"""
    import stats
    from player_data import IdentityResolver

    active_key = mode if mode in RATING_MODES else DEFAULT_RATING_MODE
    matches = sorted(matches, key=lambda m: (m.get("start_time", 0), str(m.get("match_id", ""))))
    rows = stats.aggregate(matches)
    resolver = IdentityResolver(matches, load_aliases(), stats.load_legacy_identities())

    records, role_means = match_perf_scores(matches, resolver)

    mmr_nums = {}
    for row in rows:
        key = row["_identity"]
        mmr_nums[key] = row["_mmr"] if row["_mmr"] is not None else DEFAULT_MMR

    mode_results = {}
    for mkey, spec in RATING_MODES.items():
        mmr_prior = {k: BASE + (mmr_nums[k] - MMR_CENTER) / spec["mmr_div"] for k in mmr_nums}
        bt_scores = fit_bt_ratings(
            matches, resolver, mmr_prior,
            scale_s=spec["scale_s"], reg_lambda=spec["reg_lambda"],
        )
        per_player = {}
        for row in rows:
            key = row["_identity"]
            recs = records.get(key, [])
            if recs:
                deltas = [sc - role_means[rn] for rn, sc in recs]
                mean_delta = sum(deltas) / len(deltas)
                avg_match_score = round(sum(sc for _, sc in recs) / len(recs), 2)
                n_perf = len(deltas)
                shrunk_delta = mean_delta * n_perf / (n_perf + 5.0)
                perf_val = max(BASE - 500.0, min(BASE + 500.0, BASE + spec["perf_scale"] * shrunk_delta))
            else:
                avg_match_score = None
                perf_val = BASE

            bt_val = bt_scores[key]
            prior_val = mmr_prior[key]
            w_perf = spec["w_perf"]
            final_val = (1.0 - w_perf) * bt_val + w_perf * perf_val
            per_player[key] = {
                "rating": round(final_val, 1),
                "bt": round(bt_val, 1),
                "bt_delta": round(bt_val - prior_val, 1),
                "mmr_prior": round(prior_val, 1),
                "perf": round(perf_val, 1),
                "avg_match_score": avg_match_score,
            }
        mode_results[mkey] = per_player

    players = {}
    for row in rows:
        key = row["_identity"]
        modes_payload = {mkey: mode_results[mkey][key] for mkey in RATING_MODES}
        active = modes_payload[active_key]
        mmr_num = mmr_nums[key]
        players[key] = {
            "id": row["_id"],
            "name": row["玩家"],
            "identity_status": row["_identity_status"],
            "rating_mode": active_key,
            "rating": active["rating"],
            "bt": active["bt"],
            "bt_delta": active["bt_delta"],
            "mmr_prior": active["mmr_prior"],
            "perf": active["perf"],
            "avg_match_score": active["avg_match_score"],
            # 保留旧字段别名以便兼容旧脚本/旧测试
            "elo": active["bt"],
            "rel": active["perf"],
            "mmr": mmr_num,
            "mmr_rating": active["mmr_prior"],
            "modes": modes_payload,
            "provisional": False,
            "role": row["定位"],
            "games": row["场次"],
            "flex": str(row.get("定位展示", "")).startswith("全能"),
            "core_rate": row.get("_core_rate"),
            "win_rate": row["_winrate"],
            "gpm": row["平均GPM"],
            "xpm": row["平均XPM"],
            "kda": row["KDA"],
            "kd": row["平均K/D/A"],
            "samples": row["_samples"],
        }
    return players


def team_structure(team):
    """返回 (固定核心数, 全能数)。全能（核心率 40%~60%）不固定占核心/酱油名额。"""
    fixed = sum(1 for p in team if p["role"] == "核心" and not p.get("flex"))
    flex = sum(1 for p in team if p.get("flex"))
    return fixed, flex


def assign_flex(fixed_a, flex_a, fixed_b, flex_b):
    """R2 每队结构：有效核心数差 ≤ 1，全能用来尽量抹平差距。

    全能默认当酱油；只有固定核心少的一边用全能补核心：
      差 d 个 -> 该边补 min(d, 本边全能数) 个，补后差仍 >1 才淘汰。
    返回 (A有效核心, B有效核心, A补核人数, B补核人数, 是否合格)。
    """
    need = fixed_b - fixed_a
    fill_a = min(need, flex_a) if need > 0 else 0
    fill_b = min(-need, flex_b) if need < 0 else 0
    ca, cb = fixed_a + fill_a, fixed_b + fill_b
    return ca, cb, fill_a, fill_b, abs(ca - cb) <= 1


def fill_players(team, fill):
    """补核的是谁：本队全能中核心率最高者优先（核心率相同看综合分，再按名字保证可复现）。"""
    flex = [p for p in team if p.get("flex")]
    flex.sort(key=lambda p: (-(p.get("core_rate") or 0), -p.get("rating", 0), p["name"]))
    return [p["name"] for p in flex[:fill]]


def effective_cores(team, fill):
    """返回本队所有有效核心玩家列表（固定核心 + 补核全能）。"""
    fixed = [p for p in team if p["role"] == "核心" and not p.get("flex")]
    flex = [p for p in team if p.get("flex")]
    flex.sort(key=lambda p: (-(p.get("core_rate") or 0), -p.get("rating", 0), p["name"]))
    return fixed + flex[:fill]


def core_matchup(team_a, fill_a, team_b, fill_b, ra, rb):
    """返回 (A核心均分, B核心均分, 核心均分差)。若某队无核心则回退队伍均分。"""
    ca_list = effective_cores(team_a, fill_a)
    cb_list = effective_cores(team_b, fill_b)
    core_ra = sum(p["rating"] for p in ca_list) / len(ca_list) if ca_list else ra
    core_rb = sum(p["rating"] for p in cb_list) / len(cb_list) if cb_list else rb
    return core_ra, core_rb, abs(core_ra - core_rb)


def expected(a, b, scale_s=None):
    """按校准后的 5v5 逻辑回归标度计算 A 队期望胜率。"""
    s = float(scale_s) if scale_s else RATING_MODES[DEFAULT_RATING_MODE]["scale_s"]
    z = max(-20.0, min(20.0, (a - b) / s))
    return 1.0 / (1.0 + math.exp(-z))


def generate(players, top_n, mode=DEFAULT_RATING_MODE):
    """按核心数尽量均衡（两队差 ≤1）筛选，兼顾总均分与核心对位均分排序。"""
    spec = get_mode_spec(mode)
    names = sorted(players)
    first, rest = names[0], names[1:]
    results = []
    for combo in combinations(rest, 4):
        team_a = [players[first]] + [players[n] for n in combo]
        team_b = [players[n] for n in rest if n not in combo]
        fixed_a, flex_a = team_structure(team_a)
        fixed_b, flex_b = team_structure(team_b)
        cores_a, cores_b, fill_a, fill_b, ok = assign_flex(fixed_a, flex_a, fixed_b, flex_b)
        if not ok:
            continue
        ra = sum(p["rating"] for p in team_a) / 5
        rb = sum(p["rating"] for p in team_b) / 5
        pa = expected(ra, rb, spec["scale_s"])
        balance_score = 100 * (1 - 2 * abs(pa - 0.5))
        core_ra, core_rb, core_diff = core_matchup(team_a, fill_a, team_b, fill_b, ra, rb)
        diff = abs(ra - rb)
        results.append({
            "score": balance_score, "balance": balance_score, "penalty": 0,
            "team_a": team_a, "team_b": team_b, "ra": ra, "rb": rb, "pa": pa,
            "diff": diff, "cores_a": cores_a, "cores_b": cores_b,
            "core_ra": core_ra, "core_rb": core_rb, "core_diff": core_diff,
        })
    results.sort(key=lambda r: (r["diff"] + 0.35 * r["core_diff"], r["diff"], r["core_diff"]))
    return results[:top_n]


def print_ratings(players, mode=DEFAULT_RATING_MODE):
    spec = get_mode_spec(mode)
    print(f"【当前评分模式：{spec['label']}（{spec['desc']}）】")
    print(f"{'玩家':<18}{'综合':>7}{'MMR底':>7}{'胜负BT':>7}{'BT修正':>7}{'单局均':>7}{'表现':>7}{'MMR':>6}{'定位':>6}{'场次':>5}{'胜率':>8}")
    print("-" * 100)
    for p in sorted(players.values(), key=lambda x: -x["rating"]):
        avg_sc = "-" if p.get("avg_match_score") is None else f"{p['avg_match_score']:.2f}"
        print(f"{p['name'][:16]:<18}{p['rating']:>7.1f}{p['mmr_prior']:>7.1f}{p['bt']:>7.1f}"
              f"{p['bt_delta']:>+7.1f}{avg_sc:>7}{p['perf']:>7.1f}"
              f"{str(p['mmr']):>6}{p['role']:>6}{p['games']:>5}{p['win_rate']*100:>7.1f}%")


def main():
    args = []
    top_n = 5
    mode = DEFAULT_RATING_MODE
    raw = sys.argv[1:]
    i = 0
    while i < len(raw):
        a = raw[i]
        if a == "--top" and i + 1 < len(raw):
            try:
                top_n = int(raw[i + 1])
            except ValueError:
                pass
            i += 2
            continue
        if a.startswith("--top="):
            try:
                top_n = int(a.split("=", 1)[1])
            except ValueError:
                pass
            i += 1
            continue
        if a == "--mode" and i + 1 < len(raw):
            mode = raw[i + 1]
            i += 2
            continue
        if a.startswith("--mode="):
            mode = a.split("=", 1)[1]
            i += 1
            continue
        if a.startswith("--"):
            i += 1
            continue
        args.append(a)
        i += 1

    if mode not in RATING_MODES:
        print(f"未知评分模式: {mode}（可选: {', '.join(RATING_MODES)}）")
        return 1

    players = build_ratings(load_matches(), mode=mode)
    print_ratings(players, mode=mode)

    if not args:
        print("\n把要上场的 10 个玩家名作为参数传入即可生成分队，例如：")
        print('  python balance.py --mode balanced "玩家1" "玩家2" ... "玩家10"')
        return 0
    if len(args) != 10:
        print(f"\n需要正好 10 个玩家，当前给了 {len(args)} 个。")
        return 1

    def norm(s):
        return "".join(
            ch for ch in s
            if not (0xE000 <= ord(ch) <= 0xF8FF) and not ch.isspace()
        ).lower()

    resolved = []
    missing = []
    for name in args:
        if name in players:
            resolved.append(name)
            continue
        key = norm(name)
        candidates = [
            n for n in players
            if key == norm(players[n]["name"]) or key in norm(players[n]["name"]) or norm(players[n]["name"]) in key
        ]
        if len(candidates) == 1:
            resolved.append(candidates[0])
        else:
            missing.append(name)
    if missing:
        print(f"\n找不到这些玩家: {', '.join(missing)}")
        print("可用玩家:", ", ".join(sorted(p["name"] for p in players.values())))
        return 1

    if len(set(resolved)) != 10:
        print("名单中包含重复账号。")
        return 1
    args = resolved
    selected = {n: players[n] for n in args}
    core_count = sum(1 for p in selected.values() if p["role"] == "核心")
    support_count = len(args) - core_count
    print(f"\n{len(args)} 人分队，{core_count} 核 + {support_count} 辅，"
          f"按两队核心数差 ≤1 且兼顾核心对位均衡，前 {top_n} 套：")

    results = generate(selected, top_n, mode=mode)

    if results and results[0]["balance"] < 90:
        print("[警告] 最优方案平衡分 < 90（预测胜率超出 45%–55% 合格线），"
              "当前名单可能无法做到合格平衡。")

    for i, r in enumerate(results, 1):
        cores_a, cores_b = r["cores_a"], r["cores_b"]
        print(f"\n方案 {i}  平衡分 {r['score']:.1f}  "
              f"预测胜率 {r['pa']*100:.1f}% / {(1-r['pa'])*100:.1f}%  "
              f"队伍均分 {r['ra']:.1f} vs {r['rb']:.1f}  "
              f"核心均分 {r['core_ra']:.1f} vs {r['core_rb']:.1f}（差 {r['core_diff']:.1f}）")
        for label, team, cores, avg in (
            ("A", r["team_a"], cores_a, r["ra"]),
            ("B", r["team_b"], cores_b, r["rb"]),
        ):
            members = "、".join(f"{p['name']}({p['rating']:.0f})" for p in sorted(team, key=lambda x: -x["rating"]))
            print(f"  队伍{label} [{avg:.1f} | 核心{cores}/酱油{5-cores}]: {members}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
