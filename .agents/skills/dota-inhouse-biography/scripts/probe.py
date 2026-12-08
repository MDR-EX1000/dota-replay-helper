#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Swiss-army-knife data probe for dota-replay-helper repositories.
Reads docs/data/matches.js, docs/index.html (PLAYERS), hero_names_zh.json, aliases.json, mmr.json.
Pure Python stdlib; zero external dependencies.

Subcommands:
  overview                            All-player diversity, WR, score, and BT/Bayesian MMR overview
  peers --role core|support           Position-specific peer comparison table
  player <name_or_alias>              Full detective snapshot for one player
  matches <name_or_alias> [options]   Match-by-match drilldown (filter by --heroes / --role)
"""

import argparse
import json
import math
import pathlib
import re
import sys
from collections import Counter, defaultdict


def load_repo(repo_dir: pathlib.Path):
    matches_path = repo_dir / "docs" / "data" / "matches.js"
    html_path = repo_dir / "docs" / "index.html"
    if not matches_path.is_file():
        raise FileNotFoundError(f"Missing {matches_path}")

    raw_js = matches_path.read_text(encoding="utf-8")
    payload = json.loads(raw_js.split("window.MATCH_DATA = ", 1)[1].rstrip(";\n "))
    matches = sorted(
        payload.get("matches", []),
        key=lambda m: (m.get("start") or 0, str(m.get("id", ""))),
    )

    players_web = {}
    if html_path.is_file():
        html_text = html_path.read_text(encoding="utf-8")
        m = re.search(r"^\s*const PLAYERS\s*=\s*(\[.*\]);\s*$", html_text, re.MULTILINE)
        if not m:
            m = re.search(r"const PLAYERS\s*=\s*(\[.*?\]);", html_text)
        if m:
            for p in json.loads(m.group(1)):
                players_web[p["id"]] = p

    hero_zh = {}
    hz_path = repo_dir / "hero_names_zh.json"
    if hz_path.is_file():
        hero_zh = json.loads(hz_path.read_text(encoding="utf-8"))

    aliases = {}
    al_path = repo_dir / "aliases.json"
    if al_path.is_file():
        aliases = {k.lower(): v for k, v in json.loads(al_path.read_text(encoding="utf-8")).items()}

    mmr_file = {}
    mmr_path = repo_dir / "mmr.json"
    if mmr_path.is_file():
        mmr_file = json.loads(mmr_path.read_text(encoding="utf-8"))

    # Build canonical id -> name, mmr, rating map
    id_name = {}
    for m in matches:
        for p in m.get("players", []):
            id_name[p["id"]] = p.get("name", p["id"])

    def _parse_int(val):
        if val is None or isinstance(val, bool):
            return None
        try:
            return int(val)
        except (ValueError, TypeError):
            return None

    p_mmr = {}
    p_bal = {}
    for pid, name in id_name.items():
        web_p = players_web.get(pid, {})
        web_mmr = _parse_int(web_p.get("mmrNum"))
        if web_mmr is None:
            web_mmr = _parse_int(web_p.get("mmr"))
        if web_mmr is not None:
            p_mmr[pid] = web_mmr
        else:
            file_mmr = _parse_int(mmr_file.get(name))
            p_mmr[pid] = file_mmr if file_mmr is not None else 2000
        if "modes" in web_p and "balanced" in web_p["modes"]:
            p_bal[pid] = float(web_p["modes"]["balanced"]["rating"])
        else:
            p_bal[pid] = 1000.0 + (p_mmr[pid] - 3000.0) / 15.0

    return {
        "matches": matches,
        "players_web": players_web,
        "hero_zh": hero_zh,
        "aliases": aliases,
        "id_name": id_name,
        "p_mmr": p_mmr,
        "p_bal": p_bal,
    }


def norm_name(s: str) -> str:
    # Strip Dota private-use glyphs and whitespace, lowercase
    cleaned = "".join(ch for ch in s if not (0xE000 <= ord(ch) <= 0xF8FF))
    return re.sub(r"\s+", "", cleaned).lower()


def resolve_player(data, query: str) -> str:
    q = query.strip()
    q_low = q.lower()
    if q_low in data["aliases"]:
        q = data["aliases"][q_low]
        q_low = q.lower()
    q_norm = norm_name(q)

    # Exact id or exact name
    for pid, name in data["id_name"].items():
        if pid == q or name.lower() == q_low or norm_name(name) == q_norm:
            return pid

    # Substring match
    hits = [
        (pid, name)
        for pid, name in data["id_name"].items()
        if q_norm in norm_name(name) or q_low in name.lower()
    ]
    if len(hits) == 1:
        return hits[0][0]
    if len(hits) > 1:
        opts = ", ".join(f"{n} ({p[:10]})" for p, n in hits)
        raise SystemExit(f"Ambiguous player '{query}': {opts}")
    avail = ", ".join(sorted(data["id_name"].values()))
    raise SystemExit(f"Player '{query}' not found. Available: {avail}")


def expected_unique_k(counts, k=20):
    n = sum(counts)
    if n < k:
        return None
    total_comb = math.comb(n, k)
    return sum(
        1.0 - (math.comb(n - c, k) / total_comb if n - c >= k else 0.0)
        for c in counts
    )


def effective_heroes(counts):
    n = sum(counts)
    if not n:
        return 0.0
    return math.exp(-sum((c / n) * math.log(c / n) for c in counts if c > 0))


def norm_cdf(z: float) -> float:
    return 0.5 * (1.0 + math.erf(z / math.sqrt(2.0)))


def _sigmoid(x: float) -> float:
    x = max(-40.0, min(40.0, x))
    return 1.0 / (1.0 + math.exp(-x))


def _fit_bt_target(data, target_pid: str, lam_target: float, prior_r_target: float, lam_other: float = 1.20, S: float = 64.0):
    pids = sorted(data["id_name"].keys())
    p_prior = {pid: 1000.0 + (data["p_mmr"][pid] - 3000.0) / 15.0 for pid in pids}
    p_prior[target_pid] = prior_r_target
    r = dict(p_prior)
    hess = {}
    for _ in range(100):
        grad = {
            pid: -(lam_target if pid == target_pid else lam_other) * (r[pid] - p_prior[pid])
            for pid in pids
        }
        hess = {pid: (lam_target if pid == target_pid else lam_other) for pid in pids}
        for match in data["matches"]:
            w = match.get("winner")
            if w not in ("radiant", "dire"):
                continue
            rad = [p["id"] for p in match["players"] if p["team"] == "radiant"]
            dire = [p["id"] for p in match["players"] if p["team"] == "dire"]
            if not rad or not dire:
                continue
            n_rad = float(len(rad))
            n_dire = float(len(dire))
            diff = sum(r[x] for x in rad) / n_rad - sum(r[x] for x in dire) / n_dire
            prob = _sigmoid(diff / S)
            y = 1.0 if w == "radiant" else 0.0
            g_rad = (y - prob) / (n_rad * S)
            g_dire = (y - prob) / (n_dire * S)
            h_rad = prob * (1.0 - prob) / (n_rad * n_rad * S * S)
            h_dire = prob * (1.0 - prob) / (n_dire * n_dire * S * S)
            for x in rad:
                grad[x] += g_rad
                hess[x] += h_rad
            for x in dire:
                grad[x] -= g_dire
                hess[x] += h_dire
        max_upd = 0.0
        for pid in pids:
            if hess[pid] <= 1e-12:
                continue
            upd = grad[pid] / hess[pid]
            if upd > 100.0:
                upd = 100.0
            elif upd < -100.0:
                upd = -100.0
            r[pid] += upd
            max_upd = max(max_upd, abs(upd))
        if max_upd < 1e-6:
            break
    h_t = hess.get(target_pid, 0.0)
    se_r = 1.0 / math.sqrt(h_t) if h_t > 1e-12 else 999.0
    mmr_est = 3000.0 + (r[target_pid] - 1000.0) * 15.0
    mmr_se = se_r * 15.0
    return r[target_pid], se_r, mmr_est, mmr_se


def fit_bt_unpenalized_target(data, target_pid: str, lam_other: float = 1.20, S: float = 64.0):
    wins, known = 0, 0
    for match in data["matches"]:
        w = match.get("winner")
        if w not in ("radiant", "dire"):
            continue
        for p in match["players"]:
            if p["id"] == target_pid:
                known += 1
                if p["team"] == w:
                    wins += 1
                break
    # Complete separation (all wins, all losses, or zero known games): unpenalized MLE is unbounded
    if known == 0 or wins == 0 or wins == known:
        return None, None, None, None
    prior_r = 1000.0 + (data["p_mmr"][target_pid] - 3000.0) / 15.0
    bt_r, se_r, lik_mmr, lik_se = _fit_bt_target(data, target_pid, 0.0, prior_r, lam_other=lam_other, S=S)
    if abs(bt_r - prior_r) > 400.0 or se_r >= 500.0:
        return None, None, None, None
    return bt_r, se_r, lik_mmr, lik_se


def fit_bt_bayesian_target(data, target_pid: str, prior_mmr: float, prior_sd: float, lam_other: float = 1.20, S: float = 64.0):
    prior_r = 1000.0 + (prior_mmr - 3000.0) / 15.0
    prior_sd_r = prior_sd / 15.0
    lam_target = 1.0 / (prior_sd_r * prior_sd_r)
    _, _, post_mmr, post_se = _fit_bt_target(data, target_pid, lam_target, prior_r, lam_other=lam_other, S=S)
    return post_mmr, post_se


def bayesian_shrink(prior_mmr: float, prior_sd: float, lik_mmr: float, lik_sd: float):
    post_var = 1.0 / (1.0 / (prior_sd ** 2) + 1.0 / (lik_sd ** 2))
    post_sd = math.sqrt(post_var)
    post_mean = post_var * (prior_mmr / (prior_sd ** 2) + lik_mmr / (lik_sd ** 2))
    return post_mean, post_sd


def team_lh_ranks(players_in_match):
    ranks = {}
    by_team = defaultdict(list)
    for p in players_in_match:
        by_team[p["team"]].append(p)
    for plist in by_team.values():
        ordered = sorted(
            plist,
            key=lambda x: (-(x.get("last_hits") or 0), -(x.get("net_worth") or 0)),
        )
        for idx, p in enumerate(ordered, 1):
            ranks[p["id"]] = idx
    return ranks


def cmd_overview(data, args):
    p_heroes = defaultdict(Counter)
    p_rd_heroes = defaultdict(Counter)
    p_games = Counter()
    p_wins = Counter()
    p_known = Counter()
    p_scores = defaultdict(list)
    p_core = Counter()

    for m in data["matches"]:
        w = m.get("winner")
        mode = m.get("mode")
        ranks = team_lh_ranks(m["players"])
        for p in m["players"]:
            pid = p["id"]
            p_games[pid] += 1
            p_heroes[pid][p["hero"]] += 1
            if mode == "随机征召":
                p_rd_heroes[pid][p["hero"]] += 1
            if ranks[pid] <= 3:
                p_core[pid] += 1
            if w in ("radiant", "dire"):
                p_known[pid] += 1
                if p["team"] == w:
                    p_wins[pid] += 1
            if p.get("score") is not None:
                p_scores[pid].append(p["score"])

    rows = []
    for pid, n in p_games.items():
        counts = list(p_heroes[pid].values())
        eff = effective_heroes(counts)
        rd_eff = effective_heroes(list(p_rd_heroes[pid].values()))
        e20 = expected_unique_k(counts, 20)
        top3_pct = sum(sorted(counts, reverse=True)[:3]) / n * 100.0
        wr = p_wins[pid] / p_known[pid] * 100.0 if p_known[pid] else 0.0
        avg_sc = sum(p_scores[pid]) / len(p_scores[pid]) if p_scores[pid] else 0.0
        mmr = data["p_mmr"][pid]
        bal_eq = 3000 + (data["p_bal"][pid] - 1000.0) * 15.0
        ih_eq = bal_eq
        if pid in data["players_web"] and "modes" in data["players_web"][pid]:
            ih_eq = 3000 + (data["players_web"][pid]["modes"]["inhouse"]["rating"] - 1000.0) * 15.0
        _, _, lik_mmr, lik_se = fit_bt_unpenalized_target(data, pid)
        if lik_mmr is not None and lik_se is not None:
            post_m, _ = bayesian_shrink(mmr, 800.0, lik_mmr, lik_se)
        else:
            post_m, _ = fit_bt_bayesian_target(data, pid, mmr, 800.0)
        rows.append({
            "name": data["id_name"][pid], "N": n, "U": len(counts),
            "e20": e20 or 0.0, "eff": eff, "rd_eff": rd_eff, "top3": top3_pct,
            "core_pct": p_core[pid] / n * 100.0, "wr": wr, "score": avg_sc,
            "mmr": mmr, "bal_eq": bal_eq, "ih_eq": ih_eq, "post800": post_m,
        })

    rows.sort(key=lambda r: -r["post800"])
    print(f"Matches: {len(data['matches'])} | Players: {len(rows)}")
    print(f"{'Name':<16} {'N':>3} {'U':>3} {'EffU':>5} {'RDEff':>5} {'Top3':>5} {'Core':>5} {'WR':>6} {'Sc':>5} {'MMR':>4} {'BalEq':>5} {'IhEq':>5} {'Post800':>7}")
    for r in rows:
        print(
            f"{r['name']:<16} {r['N']:>3} {r['U']:>3} {r['eff']:>5.1f} {r['rd_eff']:>5.1f} "
            f"{r['top3']:>4.0f}% {r['core_pct']:>4.0f}% {r['wr']:>5.1f}% {r['score']:>5.2f} "
            f"{r['mmr']:>4d} {r['bal_eq']:>5.0f} {r['ih_eq']:>5.0f} {r['post800']:>7.0f}"
        )


def cmd_peers(data, args):
    role_want = args.role
    min_g = args.min_games
    metrics = defaultdict(lambda: defaultdict(list))
    gw = defaultdict(lambda: [0, 0])

    for m in data["matches"]:
        w = m.get("winner")
        ranks = team_lh_ranks(m["players"])
        for p in m["players"]:
            pid = p["id"]
            is_core = ranks[pid] <= 3
            if (role_want == "core" and not is_core) or (role_want == "support" and is_core):
                continue
            if w in ("radiant", "dire"):
                gw[pid][1] += 1
                if p["team"] == w:
                    gw[pid][0] += 1
            for k in [
                "kills", "deaths", "assists", "gpm", "xpm", "last_hits", "denies",
                "hero_damage", "tower_damage", "healing", "stuns",
                "obs_wards", "sen_wards", "wards_destroyed", "support_score", "score",
            ]:
                if p.get(k) is not None:
                    metrics[pid][k].append(p[k])

    avg = lambda pid, k: (sum(metrics[pid][k]) / len(metrics[pid][k])) if metrics[pid][k] else 0.0
    valid = [pid for pid, (_, n) in gw.items() if n >= min_g]
    valid.sort(key=lambda pid: -avg(pid, "score"))
    if role_want == "core":
        print(f"=== Core Peer Comparison (n >= {min_g}) ===")
        print(f"{'Name':<16} {'N':>3} {'WR':>6} {'K/D/A':>14} {'GPM':>4} {'LH/DN':>9} {'HD':>6} {'TD':>5} {'Score':>5}")
        for pid in valid:
            wins, n = gw[pid]
            kda = f"{avg(pid,'kills'):.1f}/{avg(pid,'deaths'):.1f}/{avg(pid,'assists'):.1f}"
            lhdn = f"{avg(pid,'last_hits'):.0f}/{avg(pid,'denies'):.1f}"
            print(
                f"{data['id_name'][pid]:<16} {n:>3} {wins/n:>5.1%} {kda:>14} "
                f"{avg(pid,'gpm'):>4.0f} {lhdn:>9} {avg(pid,'hero_damage'):>6.0f} "
                f"{avg(pid,'tower_damage'):>5.0f} {avg(pid,'score'):>5.2f}"
            )
    else:
        print(f"=== Support Peer Comparison (n >= {min_g}) ===")
        print(f"{'Name':<16} {'N':>3} {'WR':>6} {'K/D/A':>14} {'GPM':>4} {'HD':>6} {'Heal':>5} {'Stun':>5} {'Obs/Sen/Dew':>13} {'SupSc':>5} {'Score':>5}")
        for pid in valid:
            wins, n = gw[pid]
            kda = f"{avg(pid,'kills'):.1f}/{avg(pid,'deaths'):.1f}/{avg(pid,'assists'):.1f}"
            wards = f"{avg(pid,'obs_wards'):.1f}/{avg(pid,'sen_wards'):.1f}/{avg(pid,'wards_destroyed'):.1f}"
            print(
                f"{data['id_name'][pid]:<16} {n:>3} {wins/n:>5.1%} {kda:>14} "
                f"{avg(pid,'gpm'):>4.0f} {avg(pid,'hero_damage'):>6.0f} {avg(pid,'healing'):>5.0f} "
                f"{avg(pid,'stuns'):>4.1f}s {wards:>13} {avg(pid,'support_score'):>5.1f} {avg(pid,'score'):>5.2f}"
            )


def cmd_player(data, args):
    pid = resolve_player(data, args.player)
    name = data["id_name"][pid]
    mmr = data["p_mmr"][pid]
    web = data["players_web"].get(pid, {})

    tm_mmrs, opp_mmrs, tm_bal, opp_bal = [], [], [], []
    with_peer = defaultdict(lambda: [0, 0])
    vs_peer = defaultdict(lambda: [0, 0])
    core_gw, sup_gw = [0, 0], [0, 0]
    core_total = 0
    core_sc, sup_sc = [], []
    rd_gw, sd_gw = [0, 0], [0, 0]
    rd_sc, sd_sc = [], []
    deb_gw, rep_gw = [0, 0], [0, 0]
    deb_sc, rep_sc = [], []
    hero_cnt = defaultdict(lambda: [0, 0, 0, []])
    rd_heroes = Counter()
    prior = Counter()
    items_cnt = Counter()
    titles_cnt, tags_cnt = Counter(), Counter()
    game_rows = []
    suspected_fake_cores = []

    for m in data["matches"]:
        w = m.get("winner")
        mode = m.get("mode")
        ps = m["players"]
        row = next((p for p in ps if p["id"] == pid), None)
        if not row:
            continue
        ranks = team_lh_ranks(ps)
        lh_rank = ranks[pid]
        is_core = lh_rank <= 3
        known = w in ("radiant", "dire")
        won = 1 if (known and row["team"] == w) else 0

        tm_m, opp_m = [], []
        for p in ps:
            if p["id"] == pid:
                continue
            if p["team"] == row["team"]:
                tm_m.append(data["p_mmr"][p["id"]])
                tm_mmrs.append(data["p_mmr"][p["id"]])
                tm_bal.append(data["p_bal"][p["id"]])
                if known:
                    with_peer[p["id"]][0] += won
                    with_peer[p["id"]][1] += 1
            else:
                opp_m.append(data["p_mmr"][p["id"]])
                opp_mmrs.append(data["p_mmr"][p["id"]])
                opp_bal.append(data["p_bal"][p["id"]])
                if known:
                    vs_peer[p["id"]][0] += won
                    vs_peer[p["id"]][1] += 1

        h = row["hero"]
        sc = row.get("score")
        hero_cnt[h][0] += 1
        if known:
            hero_cnt[h][1] += won
            hero_cnt[h][2] += 1
        if sc is not None:
            hero_cnt[h][3].append(sc)
        if mode == "随机征召":
            rd_heroes[h] += 1
            if known:
                rd_gw[0] += won
                rd_gw[1] += 1
            if sc is not None:
                rd_sc.append(sc)
        elif mode == "单一征召":
            if known:
                sd_gw[0] += won
                sd_gw[1] += 1
            if sc is not None:
                sd_sc.append(sc)

        if is_core:
            core_total += 1
            if known:
                core_gw[0] += won
                core_gw[1] += 1
            if sc is not None:
                core_sc.append(sc)
            # Detect likely support misclassified as core due to late-game last hits
            obs = row.get("obs_wards") or 0
            sen = row.get("sen_wards") or 0
            sup_s = row.get("support_score") or 0
            if (obs + sen >= 12) or (sup_s >= 75):
                res_lbl = ("胜" if won else "负") if known else "未知"
                suspected_fake_cores.append(
                    f"{m['id']}({row.get('hero_zh', h)}, 核心#{lh_rank}, {res_lbl}, score={sc}, wards={obs}/{sen}, sup_sc={sup_s})"
                )
        else:
            if known:
                sup_gw[0] += won
                sup_gw[1] += 1
            if sc is not None:
                sup_sc.append(sc)

        if prior[h] == 0:
            if known:
                deb_gw[0] += won
                deb_gw[1] += 1
            if sc is not None:
                deb_sc.append(sc)
        else:
            if known:
                rep_gw[0] += won
                rep_gw[1] += 1
            if sc is not None:
                rep_sc.append(sc)
        prior[h] += 1

        for it in row.get("items", []):
            items_cnt[it["zh"]] += 1
        tlist = ([row["title"]] if row.get("title") else []) + [t["name"] for t in row.get("titles", [])]
        for t in tlist:
            titles_cnt[t] += 1
        for tg in row.get("tags", []):
            tags_cnt[tg] += 1

        game_rows.append({
            "date": m["date"], "id": m["id"], "mode": mode, "dur": m["duration"] // 60,
            "hero": row.get("hero_zh", h), "known": known,
            "won": ("胜" if won else "负") if known else "未知",
            "is_core": is_core,
            "role": f"{'核心' if is_core else '酱油'}#{lh_rank}",
            "tm_mmr": sum(tm_m) / len(tm_m) if tm_m else 0.0,
            "opp_mmr": sum(opp_m) / len(opp_m) if opp_m else 0.0,
            "kda": f"{row['kills']}/{row['deaths']}/{row['assists']}",
            "gpm": row["gpm"], "lh": row["last_hits"], "dn": row["denies"],
            "hd": row["hero_damage"], "td": row["tower_damage"],
            "heal": row["healing"], "stun": row["stuns"] or 0.0,
            "wards": f"{row.get('obs_wards',0)}/{row.get('sen_wards',0)}/{row.get('wards_destroyed',0)}",
            "score": sc,
            "titles": tlist + row.get("tags", []),
            "items": [it["zh"] for it in row.get("items", [])],
        })

    n_games = len(game_rows)
    if n_games == 0:
        print(f"================ {name} ({pid[:10]}) ================")
        print("No games found.")
        return
    counts = [v[0] for v in hero_cnt.values()]
    eff = effective_heroes(counts)
    rd_eff = effective_heroes(list(rd_heroes.values()))
    e20 = expected_unique_k(counts, 20)
    top1_pct = max(counts) / n_games * 100.0
    top3_pct = sum(sorted(counts, reverse=True)[:3]) / n_games * 100.0
    tot_w = core_gw[0] + sup_gw[0]
    tot_n = core_gw[1] + sup_gw[1]
    all_sc = core_sc + sup_sc
    avg_sc_str = f"{sum(all_sc)/len(all_sc):.2f}" if all_sc else "N/A"
    wr_str = f"{tot_w/tot_n:.1%}" if tot_n else "N/A"

    print(f"================ {name} ({pid[:10]}) ================")
    if n_games < 10:
        print(f"[INSUFFICIENT_SAMPLE] Games={n_games} (< 10): leave content, biography, and calibrated_mmr as null.")
    print(f"Games: {n_games} | Record: {tot_w}W-{tot_n-tot_w}L ({wr_str}) | AvgScore: {avg_sc_str} | Registered MMR: {mmr}")
    if tm_mmrs and opp_mmrs:
        tm_avg = sum(tm_mmrs) / len(tm_mmrs)
        opp_avg = sum(opp_mmrs) / len(opp_mmrs)
        print(f"Teammate Avg MMR: {tm_avg:.1f} vs Opponent Avg MMR: {opp_avg:.1f} (diff {tm_avg-opp_avg:+.1f})")
    if tm_bal and opp_bal:
        print(f"Teammate BalRtg : {sum(tm_bal)/len(tm_bal):.1f} vs Opponent BalRtg : {sum(opp_bal)/len(opp_bal):.1f}")

    if "modes" in web:
        print("\n[balance.py Models from docs/index.html]")
        for mk in ["balanced", "inhouse", "ladder"]:
            md = web["modes"][mk]
            print(f"  {mk:8s}: rating={md['rating']:.1f} (~{3000+(md['rating']-1000)*15:.0f} MMR) | bt={md['bt']:.1f} (d={md['bt_delta']:+.1f}, ~{3000+(md['bt']-1000)*15:.0f} MMR) | perf={md['perf']:.1f}")

    bt_r, se_r, lik_mmr, lik_se = fit_bt_unpenalized_target(data, pid)
    print("\n[Unpenalized 5v5 BT & Bayesian Shrinkage]")
    if lik_mmr is not None and lik_se is not None:
        print(f"  Pure-BT Likelihood (no prior): BT={bt_r:.1f}±{se_r:.1f} -> {lik_mmr:.0f} ± {lik_se:.0f} MMR | P(>{mmr})={1-norm_cdf((mmr-lik_mmr)/lik_se):.1%}")
    else:
        print(f"  Pure-BT Likelihood (no prior): unbounded (complete separation: {tot_w}W-{tot_n-tot_w}L)")
    for sd in [600.0, 800.0, 1000.0]:
        if lik_mmr is not None and lik_se is not None:
            pm, ps = bayesian_shrink(mmr, sd, lik_mmr, lik_se)
        else:
            pm, ps = fit_bt_bayesian_target(data, pid, mmr, sd)
        print(f"  Prior N({mmr}, {sd:.0f}^2) -> Post={pm:.0f} ± {ps:.0f} MMR | P(>{mmr})={1-norm_cdf((mmr-pm)/ps):.1%}")

    # Recent / Incremental window analysis
    recent_k = max(1, getattr(args, "recent", 10) or 10)
    since_match = getattr(args, "since_match", None)
    inc_rows = None
    if since_match:
        s_str = str(since_match)
        idx_found = next((i for i, g in enumerate(game_rows) if str(g["id"]) == s_str), None)
        if idx_found is not None:
            inc_rows = game_rows[idx_found + 1:]
        else:
            # Match ID wasn't played by this player; find its chronological timestamp in repo matches
            ref_m = next((m for m in data["matches"] if str(m.get("id")) == s_str), None)
            if ref_m:
                ref_key = (ref_m.get("start") or 0, s_str)
                after_ids = {
                    str(m.get("id"))
                    for m in data["matches"]
                    if (m.get("start") or 0, str(m.get("id", ""))) > ref_key
                }
                inc_rows = [g for g in game_rows if str(g["id"]) in after_ids]
            else:
                inc_rows = []

    rec_rows = game_rows[-recent_k:]

    print(f"\n[Recent / Incremental Window (latest {len(rec_rows)} games)]")
    if inc_rows is not None:
        dn = len(inc_rows)
        if dn < 4:
            print(f"  [SKIP_INCREMENTAL_UPDATE] New games since {since_match}: {dn} (< 4) -> recommend skipping update.")
        else:
            inc_known = [g for g in inc_rows if g["known"]]
            iw = sum(1 for g in inc_known if g["won"] == "胜")
            isc = [g["score"] for g in inc_rows if g["score"] is not None]
            iwr_str = f"{iw}/{len(inc_known)} ({iw/len(inc_known):.1%})" if inc_known else "N/A"
            isc_str = f"{sum(isc)/len(isc):.2f}" if isc else "N/A"
            print(f"  Incremental since {since_match}: +{dn} games | WR={iwr_str} | AvgScore={isc_str}")
    rec_known = [g for g in rec_rows if g["known"]]
    rw_wins = sum(1 for g in rec_known if g["won"] == "胜")
    rw_losses = len(rec_known) - rw_wins
    rw_scores = [g["score"] for g in rec_rows if g["score"] is not None]
    rw_heroes = Counter(g["hero"] for g in rec_rows)
    rw_titles = Counter(t for g in rec_rows for t in g["titles"])
    rw_tm = sum(g["tm_mmr"] for g in rec_rows) / len(rec_rows) if rec_rows else 0.0
    rw_opp = sum(g["opp_mmr"] for g in rec_rows) / len(rec_rows) if rec_rows else 0.0
    rw_core_pct = sum(1 for g in rec_rows if g["is_core"]) / len(rec_rows) * 100.0 if rec_rows else 0.0
    all_core_pct = core_total / n_games * 100.0 if n_games else 0.0
    all_wr = tot_w / tot_n if tot_n else 0.0
    all_sc_avg = sum(all_sc) / len(all_sc) if all_sc else 0.0
    rec_wr = rw_wins / len(rec_known) if rec_known else 0.0
    rec_sc = sum(rw_scores) / len(rw_scores) if rw_scores else 0.0
    print(f"  Latest {len(rec_rows)} games: {rw_wins}W-{rw_losses}L ({rec_wr:.1%}, vs all {rec_wr-all_wr:+.1%}) | AvgScore={rec_sc:.2f} (vs all {rec_sc-all_sc_avg:+.2f})")
    print(f"  Recent Context: Teammate MMR {rw_tm:.0f} vs Opponent MMR {rw_opp:.0f} (diff {rw_tm-rw_opp:+.0f}) | Core% {rw_core_pct:.0f}% (vs all {all_core_pct:.0f}%)")
    print("  Recent Heroes :", ", ".join(f"{h}({c})" for h, c in rw_heroes.most_common(6)))
    if rw_titles:
        print(f"  Recent Titles : {dict(rw_titles)}")
    detail_rows = inc_rows if (inc_rows is not None and len(inc_rows) >= 4) else rec_rows
    detail_label = f"Incremental {len(detail_rows)} matches" if (inc_rows is not None and len(inc_rows) >= 4) else f"Latest {len(detail_rows)} matches"
    print(f"  [{detail_label} (oldest -> newest)]")
    for g in detail_rows:
        sc_disp = g["score"] if g["score"] is not None else "N/A"
        print(f"    [{g['date']}] {g['id']} {g['mode']} | {g['hero']} ({g['won']}, {g['role']}) | KDA={g['kda']} GPM={g['gpm']} HD={g['hd']} Wards={g['wards']} | Sc={sc_disp} | {g['titles']}")

    fmt_sc = lambda xs: f"{sum(xs)/len(xs):.2f}" if xs else "N/A"
    print("\n[Role / Mode / Familiarity Split]")
    if core_gw[1]:
        print(f"  Core   : {core_gw[0]}/{core_gw[1]} ({core_gw[0]/core_gw[1]:.1%}), avg_sc={fmt_sc(core_sc)}")
    if sup_gw[1]:
        print(f"  Support: {sup_gw[0]}/{sup_gw[1]} ({sup_gw[0]/sup_gw[1]:.1%}), avg_sc={fmt_sc(sup_sc)}")
    if suspected_fake_cores:
        print(f"  *Suspected support-as-core ({len(suspected_fake_cores)}): {', '.join(suspected_fake_cores)}")
    if rd_gw[1]:
        print(f"  Random Draft : {rd_gw[0]}/{rd_gw[1]} ({rd_gw[0]/rd_gw[1]:.1%}), avg_sc={fmt_sc(rd_sc)}")
    if sd_gw[1]:
        print(f"  Single Draft : {sd_gw[0]}/{sd_gw[1]} ({sd_gw[0]/sd_gw[1]:.1%}), avg_sc={fmt_sc(sd_sc)}")
    if deb_gw[1]:
        print(f"  Debut (0)    : {deb_gw[0]}/{deb_gw[1]} ({deb_gw[0]/deb_gw[1]:.1%}), avg_sc={fmt_sc(deb_sc)}")
    if rep_gw[1]:
        print(f"  Repeat (>=1) : {rep_gw[0]}/{rep_gw[1]} ({rep_gw[0]/rep_gw[1]:.1%}), avg_sc={fmt_sc(rep_sc)}")

    print("\n[Hero Pool & Diversity]")
    e20_s = f"{e20:.2f}" if e20 is not None else "N/A"
    print(f"  Unique={len(counts)}/{n_games} | E20={e20_s} | EffU={eff:.2f} | RD_EffU={rd_eff:.2f} | Top1={top1_pct:.1f}% | Top3={top3_pct:.1f}%")
    for h, (g, w, kn, scs) in sorted(hero_cnt.items(), key=lambda x: (-x[1][0], -x[1][1]))[:8]:
        avg_s = sum(scs) / len(scs) if scs else 0.0
        h_wr = f"{w/kn:.1%}" if kn else "N/A"
        print(f"  {data['hero_zh'].get(h, h)} ({h}): {g}场 {w}胜 ({h_wr}), avg_sc={avg_s:.2f}")

    print("\n[Titles / Tags / Top Items]")
    print(f"  Titles: {dict(titles_cnt)}")
    print(f"  Tags  : {dict(tags_cnt)}")
    print("  Items :", ", ".join(f"{it}({c}/{c/n_games:.0%})" for it, c in items_cnt.most_common(10)))

    # Chemistry (min 6 games)
    mates = [(w / n, w, n, data["id_name"][op]) for op, (w, n) in with_peer.items() if n >= 6]
    opps = [(w / n, w, n, data["id_name"][op]) for op, (w, n) in vs_peer.items() if n >= 6]
    if mates:
        mates.sort(reverse=True)
        print("\n[Chemistry (n >= 6)]")
        print("  Best teammates :", ", ".join(f"{nm} {w}/{n}({r:.0%})" for r, w, n, nm in mates[:3]))
        print("  Worst teammates:", ", ".join(f"{nm} {w}/{n}({r:.0%})" for r, w, n, nm in mates[-3:]))
    if opps:
        opps.sort(reverse=True)
        print("  Best vs opps   :", ", ".join(f"{nm} {w}/{n}({r:.0%})" for r, w, n, nm in opps[:3]))
        print("  Worst vs opps  :", ", ".join(f"{nm} {w}/{n}({r:.0%})" for r, w, n, nm in opps[-3:]))

    scored_rows = [g for g in game_rows if g["score"] is not None]
    print("\n[Top 5 Highest Score Matches]")
    for g in sorted(scored_rows, key=lambda x: -x["score"])[:5]:
        print(f"  [{g['date']}] {g['id']} {g['mode']} {g['dur']}m | {g['hero']} ({g['won']}, {g['role']}) | KDA={g['kda']} GPM={g['gpm']} HD={g['hd']} TD={g['td']} Heal={g['heal']} Stun={g['stun']:.1f}s Wards={g['wards']} | Sc={g['score']} | {g['titles']}")

    print("\n[Bottom 5 Lowest Score Matches]")
    for g in sorted(scored_rows, key=lambda x: x["score"])[:5]:
        print(f"  [{g['date']}] {g['id']} {g['mode']} {g['dur']}m | {g['hero']} ({g['won']}, {g['role']}) | KDA={g['kda']} GPM={g['gpm']} HD={g['hd']} TD={g['td']} Heal={g['heal']} Stun={g['stun']:.1f}s Wards={g['wards']} | Sc={g['score']} | {g['titles']}")


def cmd_matches(data, args):
    pid = resolve_player(data, args.player)
    hero_filter = None
    if args.heroes:
        hero_filter = {x.strip().lower() for x in args.heroes.split(",") if x.strip()}

    shown = 0
    for m in data["matches"]:
        ps = m["players"]
        row = next((p for p in ps if p["id"] == pid), None)
        if not row:
            continue
        ranks = team_lh_ranks(ps)
        lh_rank = ranks[pid]
        is_core = lh_rank <= 3
        if args.role == "core" and not is_core:
            continue
        if args.role == "support" and is_core:
            continue
        h_key = row["hero"].lower()
        h_zh = row.get("hero_zh", h_key)
        if hero_filter and not (h_key in hero_filter or h_zh.lower() in hero_filter):
            continue

        w = m.get("winner")
        won = ("胜" if w == row["team"] else "负") if w in ("radiant", "dire") else "未知"
        tlist = ([row["title"]] if row.get("title") else []) + [t["name"] for t in row.get("titles", [])] + row.get("tags", [])
        items = ", ".join(it["zh"] for it in row.get("items", []))
        mates = ", ".join(f"{p['name']}({p.get('hero_zh', p['hero'])})" for p in ps if p["team"] == row["team"] and p["id"] != pid)
        print(
            f"[{m['date']}] {m['id']} {m['mode']} {m['duration']//60}m | {h_zh} ({won}, {'核心' if is_core else '酱油'}#{lh_rank}) | "
            f"KDA={row['kills']}/{row['deaths']}/{row['assists']} LH/DN={row['last_hits']}/{row['denies']} "
            f"GPM={row['gpm']} HD={row['hero_damage']} TD={row['tower_damage']} Heal={row['healing']} "
            f"Stun={row['stuns'] or 0:.1f}s Wards={row.get('obs_wards',0)}/{row.get('sen_wards',0)}/{row.get('wards_destroyed',0)} "
            f"| Sc={row['score']} | {tlist}"
        )
        print(f"    Items: {items}")
        print(f"    Mates: {mates}")
        shown += 1
        if args.limit and shown >= args.limit:
            break
    if shown == 0:
        print("No matching games found.")


def main():
    ap = argparse.ArgumentParser(description="Dota 2 inhouse detective data probe")
    ap.add_argument("--repo", default=".", help="Path to dota-replay-helper repository")
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("overview", help="All-player overview")

    p_peers = sub.add_parser("peers", help="Position peer comparison table")
    p_peers.add_argument("--role", choices=["core", "support"], required=True)
    p_peers.add_argument("--min-games", type=int, default=10)

    p_pl = sub.add_parser("player", help="Full single-player detective snapshot")
    p_pl.add_argument("player", help="Player name, substring, or alias")
    p_pl.add_argument("--since-match", help="Last processed match ID for incremental update check (<4 games -> skip)")
    p_pl.add_argument("--recent", type=int, default=10, help="Recent games window for up-weighted trend (default 10)")

    p_m = sub.add_parser("matches", help="Match-by-match drilldown")
    p_m.add_argument("player", help="Player name, substring, or alias")
    p_m.add_argument("--heroes", help="Comma-separated hero keys or Chinese names")
    p_m.add_argument("--role", choices=["core", "support"])
    p_m.add_argument("--limit", type=int, default=20)

    args = ap.parse_args()
    data = load_repo(pathlib.Path(args.repo).resolve())
    if args.cmd == "overview":
        cmd_overview(data, args)
    elif args.cmd == "peers":
        cmd_peers(data, args)
    elif args.cmd == "player":
        cmd_player(data, args)
    elif args.cmd == "matches":
        cmd_matches(data, args)


if __name__ == "__main__":
    main()
