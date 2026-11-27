import copy
import json
import math
import re
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import balance
import make_match_data
import make_web
import stats
from player_data import IdentityResolver, STEAM_BASE, metric, steam_id
from web_safety import script_json


def match(mid="1234567890"):
    players = []
    for i in range(10):
        players.append(dict(player_id=i, steamid=str(STEAM_BASE+100+i), name="player-%s" % i,
            team="radiant" if i < 5 else "dire", hero="hero%s" % i,
            level=20, kills=i+1, deaths=2, assists=i+2, net_worth=1000+i*100,
            gold_per_min=300, xp_per_min=400, last_hits=100, denies=i+1,
            hero_damage=10000+i*100, hero_damage_taken=5000, tower_damage=100+i,
            hero_healing=0, stuns=0, observer_sentry_wards=2, wards_destroyed=1,
            items=[], abilities=[]))
    return dict(match_id=mid, start_time=1, duration=600, radiant_win=True, players=players,
        kills=[], purchases=[], objectives=[dict(t=100, kind="tower", target="npc_dota_badguys_tower1_top",
            killer="hero4", team="radiant")])


class Features(unittest.TestCase):
    def setUp(self):
        self.patches = [patch.object(stats, "load_aliases", return_value={}),
                        patch.object(balance, "load_aliases", return_value={}),
                        patch.object(stats, "load_legacy_identities", return_value={}),
                        patch.object(stats, "load_role_overrides", return_value={}),
                        patch.object(stats, "MMR", {}), patch.object(make_match_data, "ALIASES", {})]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)

    def test_account_rename_does_not_split(self):
        a, b = match(), match("1234567891")
        b["start_time"] = 2
        b["players"][0]["name"] = "renamed"
        rows = stats.aggregate([a, b])
        self.assertEqual(len(rows), 10)
        self.assertEqual(len(balance.build_ratings([a, b])), 10)
        self.assertEqual(next(r for r in rows if r["玩家"] == "renamed")["场次"], 2)
        self.assertEqual(IdentityResolver([a]).describe(a["players"][0], a)[1],
                         IdentityResolver([b]).describe(b["players"][0], b)[1])

    def test_homonyms_stay_separate_and_display_labels_are_unique(self):
        m = match()
        m["players"][1]["name"] = m["players"][0]["name"]
        rows = stats.aggregate([m])
        self.assertEqual(len(rows), 10)
        self.assertEqual(len({r["玩家"] for r in rows}), 10)
        public, count = make_web.collect_players([m])
        self.assertEqual((len(public), count), (10, 1))
        self.assertEqual(len({p["id"] for p in public}), 10)

    def test_explicit_account_groups_merge_but_nickname_aliases_do_not(self):
        a, b = match(), match("1234567891")
        old = a["players"][0]["steamid"]
        new = str(STEAM_BASE+500)
        b["players"][0]["steamid"] = new
        resolver = IdentityResolver([a, b], {old:"group", new:"group"})
        self.assertEqual(resolver.resolve(a["players"][0], a)[0], resolver.resolve(b["players"][0], b)[0])
        resolver = IdentityResolver([a, b], {"player-0":"nickname-only"})
        self.assertNotEqual(resolver.resolve(a["players"][0], a)[0], resolver.resolve(b["players"][0], b)[0])

    def test_legacy_names_require_explicit_mapping(self):
        a, b = match(), match("1234567891")
        del b["players"][0]["steamid"]
        rows = stats.aggregate([a, b])
        self.assertEqual(len(rows), 11)
        self.assertEqual(sum(r["_identity_status"] == "unresolved" for r in rows), 1)
        resolver = IdentityResolver([a, b], legacy={"player-0":a["players"][0]["steamid"]})
        self.assertEqual(resolver.resolve(a["players"][0], a)[0], resolver.resolve(b["players"][0], b)[0])

    def test_invalid_ids_do_not_merge_anonymous_players(self):
        m = match()
        for p in m["players"]:
            p["steamid"] = "0"
            p["name"] = "same"
        self.assertEqual(len(stats.aggregate([m])), 10)
        self.assertEqual(steam_id("0"), "")

    def test_missing_invalid_and_real_zero_are_distinct(self):
        self.assertEqual(metric({"v":0}, "v"), 0)
        for value in (None, True, -1, math.nan, math.inf, "0"):
            self.assertIsNone(metric({"v":value}, "v"))
        self.assertIsNone(metric({"v":0, "data_quality":{"missing_fields":["v"]}}, "v"))

    def test_incomplete_statistics_use_valid_samples_without_provisional_rating(self):
        a, b = match(), match("1234567891")
        b["players"][0]["gold_per_min"] = None
        row = next(r for r in stats.aggregate([a, b]) if r["玩家"] == "player-0")
        self.assertEqual(row["平均GPM"], 300)
        self.assertEqual(row["_samples"]["gold_per_min"], 1)
        rating = next(p for p in balance.build_ratings([a, b]).values() if p["name"] == "player-0")
        self.assertFalse(rating["provisional"])
        self.assertGreater(rating["rating"], 0)

    def test_assign_flex_fill_rules(self):
        af = balance.assign_flex
        # 固定核心一致：全能全部当酱油
        self.assertEqual(af(3, 2, 3, 1), (3, 3, 0, 0, True))
        # A 少 1 核且有全能：补成一致，优先补核的是谁由 fill_players 决定
        self.assertEqual(af(2, 2, 3, 1), (3, 3, 1, 0, True))
        # B 少 2 核：B 补 2 个补平；A 的全能不动
        self.assertEqual(af(4, 3, 2, 2), (4, 4, 0, 2, True))
        # 没有全能时保持原规则：差 ≤1 合格，差 2 不合格
        self.assertEqual(af(3, 0, 3, 0), (3, 3, 0, 0, True))
        self.assertEqual(af(2, 0, 3, 0), (2, 3, 0, 0, True))
        self.assertEqual(af(2, 0, 4, 0)[4], False)
        # 全能不够补平：允许保留 1 个差距；仍差 2 才淘汰
        self.assertEqual(af(1, 2, 4, 0), (3, 4, 2, 0, True))
        self.assertEqual(af(1, 1, 4, 3), (2, 4, 1, 0, False))
        self.assertEqual(af(5, 0, 1, 2), (5, 3, 0, 2, False))
        # 全能足够时补平
        self.assertEqual(af(5, 0, 2, 3), (5, 5, 0, 3, True))

    def test_fill_players_prefers_highest_core_rate(self):
        team = [
            {"name": "固定核心", "role": "核心", "rating": 1100},
            {"name": "低核心率", "role": "酱油", "flex": True, "core_rate": .42, "rating": 1200},
            {"name": "高核心率", "role": "核心", "flex": True, "core_rate": .58, "rating": 1000},
            {"name": "中核心率", "role": "核心", "flex": True, "core_rate": .50, "rating": 1050},
        ]
        self.assertEqual(balance.fill_players(team, 1), ["高核心率"])
        self.assertEqual(balance.fill_players(team, 2), ["高核心率", "中核心率"])
        self.assertEqual(balance.fill_players(team, 0), [])
        self.assertEqual(balance.fill_players(team, 5), ["高核心率", "中核心率", "低核心率"])

    def test_role_label_swing_band(self):
        from player_data import role_label
        self.assertEqual(role_label(None), ("未定", "未定"))
        self.assertEqual(role_label(0.7), ("核心", "核心"))
        self.assertEqual(role_label(0.3), ("酱油", "酱油"))
        self.assertEqual(role_label(0.61), ("核心", "核心"))
        self.assertEqual(role_label(0.39), ("酱油", "酱油"))
        self.assertEqual(role_label(0.6), ("核心", "全能(偏核心)"))
        self.assertEqual(role_label(0.5), ("核心", "全能"))
        self.assertEqual(role_label(0.4), ("酱油", "全能(偏酱油)"))

    def test_role_uses_last_hits_not_net_worth(self):
        m = match()
        #  radiant 队内净资产递增，但补刀完全反转：player-0 净资产最低、补刀最高
        for i in range(5):
            m["players"][i]["last_hits"] = 1000 - i * 100
        row = next(r for r in stats.aggregate([m]) if r["玩家"] == "player-0")
        self.assertEqual(row["核心率"], "100%")
        self.assertEqual(row["定位"], "核心")
        self.assertEqual(row["定位展示"], "核心")
        # 队内经济排名仍按净资产展示（player-0 净资产最低 = 第 5）
        self.assertEqual(row["队内经济平均排名"], 5.0)

    def test_missing_last_hits_suspends_role(self):
        m = match()
        del m["players"][0]["last_hits"]
        self.assertTrue(all(r["定位"] == "未定" for r in stats.aggregate([m])))

    def test_relative_perf_scores_strength_and_shrinkage(self):
        from player_data import IdentityResolver
        m = match()
        # player-9 全面最强，player-0 全面最弱
        m["players"][9].update(kills=30, deaths=0, assists=20, gold_per_min=900,
                               xp_per_min=1200, hero_damage=60000, net_worth=20000, last_hits=500)
        m["players"][0].update(kills=0, deaths=15, assists=1, gold_per_min=150,
                               xp_per_min=200, hero_damage=2000, net_worth=6000, last_hits=20)
        resolver = IdentityResolver([m], {}, {})
        scores = balance.relative_perf_scores([m], resolver)
        key9 = resolver.resolve(m["players"][9], m, 9)[0]
        key0 = resolver.resolve(m["players"][0], m, 0)[0]
        self.assertGreater(scores[key9][0], scores[key0][0])
        self.assertGreater(scores[key9][0], 1000)
        self.assertLess(scores[key0][0], 1000)
        # 截断范围
        for vals in scores.values():
            for v in vals:
                self.assertTrue(500 <= v <= 1500)

    def test_three_mode_rating_mmr_prior_and_perf(self):
        m = match()
        base = balance.build_ratings([m])
        from unittest.mock import patch as _patch
        with _patch.object(stats, "MMR", {"player-0": 4500}):
            high = balance.build_ratings([m])
        key = next(k for k, p in base.items() if p["name"] == "player-0")
        # All three modes must exist and higher MMR must lift ratings
        for mode_key in ("balanced", "inhouse", "ladder"):
            self.assertIn(mode_key, high[key]["modes"])
        self.assertGreater(high[key]["modes"]["balanced"]["rating"] - base[key]["modes"]["balanced"]["rating"], 100.0)
        self.assertGreater(high[key]["modes"]["inhouse"]["rating"] - base[key]["modes"]["inhouse"]["rating"], 80.0)
        self.assertGreater(high[key]["modes"]["ladder"]["rating"] - base[key]["modes"]["ladder"]["rating"], 140.0)
        for p in high.values():
            b = p["modes"]["balanced"]
            ih = p["modes"]["inhouse"]
            ld = p["modes"]["ladder"]
            self.assertAlmostEqual(b["rating"], 0.75 * b["bt"] + 0.25 * b["perf"], delta=0.15)
            self.assertAlmostEqual(ih["rating"], 0.65 * ih["bt"] + 0.35 * ih["perf"], delta=0.15)
            self.assertAlmostEqual(ld["rating"], 0.90 * ld["bt"] + 0.10 * ld["perf"], delta=0.15)
        # Unified S=64 across all modes; speed of adaptation: inhouse (lam=0.40) > balanced (lam=1.20) > ladder (lam=3.00)
        for spec in balance.RATING_MODES.values():
            self.assertEqual(spec["scale_s"], 64.0)
        self.assertGreater(abs(base[key]["modes"]["inhouse"]["bt_delta"]), abs(base[key]["modes"]["balanced"]["bt_delta"]))
        self.assertGreater(abs(base[key]["modes"]["balanced"]["bt_delta"]), abs(base[key]["modes"]["ladder"]["bt_delta"]))
        ladder_mode = balance.build_ratings([m], mode="ladder")
        self.assertEqual(ladder_mode[key]["rating"], base[key]["modes"]["ladder"]["rating"])

    def test_missing_net_worth_does_not_create_false_role_rank(self):
        m = match()
        del m["players"][0]["net_worth"]
        self.assertTrue(all(r["定位"] == "未定" for r in stats.aggregate([m])))

    def test_five_objective_titles_and_single_mvp_per_side(self):
        public = make_match_data.transform_match(match())
        keys = [t["key"] for p in public["players"] for t in p["titles"]]
        self.assertEqual(set(keys), {"wealth", "kills", "towers", "support", "denies"})
        titles = [p["title"] for p in public["players"] if p.get("title")]
        self.assertEqual(sorted(titles), ["MVP", "SVP"])
        self.assertEqual(next(p for p in public["players"] if p["title"] == "MVP")["team"], "radiant")
        self.assertEqual(next(p for p in public["players"] if p["title"] == "SVP")["team"], "dire")

    def test_public_title_rules_match_current_rating_implementation(self):
        rules = make_match_data.transform_match(match())["awards"]["rules"]
        text = "\n".join(rules)
        self.assertNotIn("30% KDA", text)
        self.assertNotIn("各指标除以全场最高值", text)
        self.assertNotIn("英魂", text)
        self.assertTrue(any("核心权重：输出30%、参战25%、经济15%、推塔10%" in r for r in rules))
        self.assertTrue(any("辅助权重：输出10%、参战35%、承伤5%" in r for r in rules))
        self.assertTrue(any("单局分 = 6 + (加权比值−1)×8.75" in r for r in rules))

    def test_unknown_result_has_no_score_or_honor(self):
        m = match()
        m["radiant_win"] = None
        public = make_match_data.transform_match(m)
        self.assertIsNone(public["winner"])
        self.assertTrue(all(p["score"] is None for p in public["players"]))
        self.assertFalse(any(p.get("honor") for p in public["players"]))

    def test_tower_and_combined_ward_titles(self):
        m = match()
        for p in m["players"]:
            p["observer_wards_placed"] = 0
            p["sentry_wards_placed"] = 0
        m["players"][0].update(tower_damage=9000, observer_wards_placed=16,
                               sentry_wards_placed=2, wards_destroyed=12)
        m["objectives"] = [dict(kind="tower", killer="hero0", team="radiant")
                           for _ in range(3)]
        public = make_match_data.transform_match(m)
        self.assertIn("敌塔师", public["players"][0]["tags"])
        self.assertIn("光明使者", public["players"][0]["tags"])

    def test_missing_metric_excludes_player_from_rating_but_keeps_others(self):
        m = match()
        del m["players"][0]["hero_damage"]
        public = make_match_data.transform_match(m)
        self.assertIsNone(public["players"][0]["hero_damage"])
        self.assertIsNone(public["players"][0]["score"])
        self.assertEqual(public["players"][0]["title"], "")
        self.assertTrue(any(t["key"] == "wealth" for p in public["players"] for t in p["titles"]))

    def test_support_without_healing_is_not_penalized_by_teammate_healing(self):
        import rating
        self.assertAlmostEqual(sum(rating.W_CORE.values()), 1.0)
        self.assertAlmostEqual(sum(rating.W_SUP.values()), 1.0)
        quiet = match()
        healed = match()
        for p in quiet["players"] + healed["players"]:
            p["hero_healing"] = 0
        # player-0 是本队补刀/净资产排名后的辅助；队友治疗不应改变他的辅助功能得分。
        healed["players"][4]["hero_healing"] = 1000
        a = make_match_data.transform_match(quiet)["players"][0]
        b = make_match_data.transform_match(healed)["players"][0]
        self.assertAlmostEqual(a["score"], b["score"])
        # 治疗贡献必须单调：从 0 变成少量治疗，不能把分数反而降低。
        slightly_healed = copy.deepcopy(healed)
        slightly_healed["players"][0]["hero_healing"] = 1
        c = make_match_data.transform_match(slightly_healed)["players"][0]
        self.assertGreaterEqual(c["score"], b["score"])

    def test_missing_winner_kill_prevents_false_kill_title_and_score(self):
        m = match()
        m["players"][0]["kills"] = None
        public = make_match_data.transform_match(m)
        self.assertIsNone(public["score"]["radiant"])
        self.assertIn("kills", {t["key"] for t in public["awards"]["unavailable"]})

    def test_basic_ties_award_both_and_zero_does_not_award(self):
        m = match()
        m["players"][8]["net_worth"] = m["players"][9]["net_worth"]
        for p in m["players"]:
            p["denies"] = 0
        public = make_match_data.transform_match(m)
        self.assertEqual(sum(t["key"] == "wealth" for p in public["players"] for t in p["titles"]), 2)
        self.assertFalse(any(t["key"] == "denies" for p in public["players"] for t in p["titles"]))

    def test_mvp_ties_are_deterministic_without_rounding(self):
        m = match()
        for p in m["players"]:
            p["net_worth"] = 1000
            for key in ("kills", "deaths", "assists", "hero_damage", "tower_damage", "stuns", "hero_healing", "observer_sentry_wards", "wards_destroyed"):
                p[key] = 1
        public = make_match_data.transform_match(m)
        # 评分按核心/辅助两套基线，数据全相同时同定位分数相同、不同定位可能不同；
        # 这里验证：同分并列时依次比 KDA、击杀+助攻，仍并列取最小 pid，结果可复现
        for team, title in (("radiant", "MVP"), ("dire", "SVP")):
            ps = [p for p in public["players"] if p["team"] == team]
            top = max(p["score"] for p in ps)
            tied = [p for p in ps if p["score"] == top]
            expect = max(tied, key=lambda p: ((p["kills"] + p["assists"]) / max(p["deaths"], 1),
                                              p["kills"] + p["assists"], -p["pid"]))["pid"]
            self.assertEqual([p["pid"] for p in ps if p["title"] == title], [expect])

    def test_summon_tower_attribution_and_creep_exclusion(self):
        m = match()
        m["players"][4]["hero"] = "shadowshaman"
        m["objectives"][0]["killer"] = "npcdotashadowshamanward1"
        m["objectives"].append(dict(kind="tower", killer="npcdotacreepgoodguysmelee", team="radiant"))
        public = make_match_data.transform_match(m)
        self.assertEqual(public["players"][4]["tower_kills"], 1)
        self.assertEqual(sum(p["tower_kills"] for p in public["players"]), 1)

    def test_unknown_tower_owner_suspends_tower_award(self):
        m = match()
        m["objectives"][0]["killer"] = "unknown-summon"
        public = make_match_data.transform_match(m)
        self.assertTrue(all(p["tower_kills"] is None for p in public["players"]))
        self.assertIn("towers", {t["key"] for t in public["awards"]["unavailable"]})

    def test_denied_tower_not_counted(self):
        m = match()
        m["objectives"][0]["denied"] = True
        public = make_match_data.transform_match(m)
        self.assertEqual(sum(p["tower_kills"] for p in public["players"]), 0)

    def test_short_or_unknown_result_match_has_no_titles(self):
        for update in ({"duration":180}, {"radiant_win":None}):
            m = match()
            m.update(update)
            public = make_match_data.transform_match(m)
            self.assertFalse(public["awards"]["eligible"])
            self.assertFalse(any(p["titles"] for p in public["players"]))

    def test_unknown_result_is_not_displayed_as_zero_win_rate(self):
        m = match()
        m["radiant_win"] = None
        players, _ = make_web.collect_players([m])
        self.assertTrue(all(p["winRate"] is None for p in players))
        self.assertTrue(all(not p["provisional"] for p in players))

    def test_mvp_weights_keep_zero_components_zero(self):
        m = match()
        for p in m["players"]:
            for field in ("kills", "deaths", "assists", "hero_damage", "tower_damage", "hero_healing", "stuns", "observer_sentry_wards", "wards_destroyed"):
                p[field] = 0
        m["players"][0]["kills"] = 100
        m["players"][5]["kills"] = 10
        public = make_match_data.transform_match(m)
        self.assertEqual(public["players"][0]["title_score"], 30)
        self.assertEqual(public["players"][5]["title_score"], 3)

    def test_equal_positive_tower_counts_do_not_award(self):
        m = match()
        m["objectives"] = [dict(kind="tower", killer=p["hero"], team=p["team"]) for p in m["players"]]
        public = make_match_data.transform_match(m)
        self.assertTrue(all(p["tower_kills"] == 1 for p in public["players"]))
        self.assertFalse(any(t["key"] == "towers" for p in public["players"] for t in p["titles"]))

    def test_cli_name_resolution_uses_display_labels(self):
        import roll
        players = balance.build_ratings([match()])
        key = roll.resolve("player-0", players)
        self.assertIsNotNone(key)
        self.assertEqual(players[key]["name"], "player-0")

    def test_safe_serialization_and_nickname_rendering(self):
        name = '\"></script><script>alert(1)</script>&\u2028\u2029'
        encoded = script_json({"name":name})
        self.assertNotIn("<", encoded)
        self.assertNotIn("\u2028", encoded)
        self.assertEqual(json.loads(encoded)["name"], name)
        self.assertNotIn("escJs", make_web.TEMPLATE)
        self.assertNotIn('onchange="toggle', make_web.TEMPLATE)
        self.assertIn("data-player-id", make_web.TEMPLATE)

    def test_template_tokens_in_names_stay_literal(self):
        players = [{"name": '__AI_ENDPOINT__ __TIME__ </script> " &'}]
        html = make_web.render_page(players, 1, "", "", "local", "123")
        self.assertIn("const PLAYERS = " + script_json(players) + ";", html)
        self.assertEqual(len(re.findall(r"<script>(.*?)</script>", html, re.S)), 1)

    def test_public_output_has_no_raw_account_ids(self):
        m = match()
        public = make_match_data.transform_match(m)
        data = script_json(public)
        for player in m["players"]:
            self.assertNotIn(player["steamid"], data)
        self.assertNotIn('"steamid"', data)

    def test_missing_economy_samples_are_not_zero(self):
        m = match()
        m["economy"] = {"times":[0,60], "net_worth":[[None,1000] for _ in range(10)], "xp":[[None,100] for _ in range(10)]}
        public = make_match_data.transform_match(m)
        self.assertEqual(public["economy"]["team"]["radiant"]["gold"], [None,5000])

    def test_empty_input_does_not_overwrite_existing_output(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp)/"matches.js"
            target.write_text("keep me", encoding="utf-8")
            with self.assertRaises(ValueError):
                make_match_data.build(temp, str(target))
            self.assertEqual(target.read_text(encoding="utf-8"), "keep me")

    def test_missing_statistics_can_render_local_html(self):
        m = match()
        for field in ("hero_damage", "hero_damage_taken", "net_worth", "gold_per_min", "xp_per_min", "kills"):
            m["players"][0].pop(field)
        with tempfile.TemporaryDirectory() as temp:
            path = str(Path(temp)/"stats.html")
            stats.write_html(stats.aggregate([m]), [m], path)
            self.assertIn("暂无数据", Path(path).read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
