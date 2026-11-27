# -*- coding: utf-8 -*-
"""
一键统计：读取 matches 目录下的 match_*.json，按玩家汇总胜率 / GPM / XPM / 定位。

定位（核心 / 酱油 / 全能）判定：
    每场按「终局净资产」做全场/队内经济排名（仅用于展示排名列）。
    定位另按「队内补刀排名」判定：补刀前 3 记为一场「核心」，后 2 记为「酱油」，补刀相同用净资产打破平局。
    多场比赛中核心占比 >60% 判「核心」，<40% 判「酱油」，40%~60% 为「全能」并按偏向显示 全能(偏核心/偏酱油)。
    二值定位（核心率 >=50% 为核心）保留给 Roll 分队使用。

可选：在脚本同目录新建 roles.json 手动指定定位，优先级高于自动判定，例如：
    {
      "76561198101454308": {"role": "核心"},
      "76561198096873883": {"role": "酱油"}
    }

用法:
    python stats.py                # 默认读取 桌面\\replay\\json
    python stats.py D:\\some\\dir   # 指定比赛 JSON 目录

输出（写在 JSON 目录的上一级，即 replay 根目录）:
    player_stats.csv   (Excel 可直接打开)
    player_stats.html  (浏览器查看)
"""

import csv
import glob
import html
import json
import os
import sys
from collections import defaultdict

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_MATCHES_DIR = os.path.join(SCRIPT_DIR, "json")


def load_hero_names():
    path = os.path.join(SCRIPT_DIR, "hero_names_zh.json")
    try:
        with open(path, encoding="utf-8") as fp:
            return json.load(fp)
    except (OSError, json.JSONDecodeError):
        return {}


HERO_ZH = load_hero_names()


def load_mmr():
    """读取 mmr.json：{玩家名或SteamID: MMR}，缺失表示未登记。"""
    path = os.path.join(SCRIPT_DIR, "mmr.json")
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, encoding="utf-8") as fp:
            return {str(k): v for k, v in json.load(fp).items()}
    except (OSError, json.JSONDecodeError):
        return {}


MMR = load_mmr()


def load_matches(matches_dir):
    files = sorted(
        f for f in glob.glob(os.path.join(matches_dir, "match_*.json"))
        if not f.endswith("_raw.json")
    )
    matches = []
    for path in files:
        try:
            with open(path, encoding="utf-8") as fp:
                data = json.load(fp)
        except (OSError, json.JSONDecodeError) as exc:
            print(f"[跳过] {os.path.basename(path)}: {exc}")
            continue
        if len(data.get("players", [])) != 10 or data.get("duration", 0) <= 0:
            print(f"[跳过] {os.path.basename(path)}: 数据不完整")
            continue
        matches.append(data)
    return matches


def load_aliases():
    """读取 aliases.json，把多个账号/改名合并到同一显示名。

    格式（key 可以是玩家名或 SteamID，value 为合并后的显示名）：
        {"old zhu": "young zhu", "76561198087342825": "young zhu"}
    """
    path = os.path.join(SCRIPT_DIR, "aliases.json")
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, encoding="utf-8") as fp:
            data = json.load(fp)
        return {str(k): str(v) for k, v in data.items()}
    except (OSError, json.JSONDecodeError, AttributeError) as exc:
        print(f"[警告] aliases.json 读取失败，忽略: {exc}")
        return {}


def load_role_overrides():
    path = os.path.join(SCRIPT_DIR, "roles.json")
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, encoding="utf-8") as fp:
            data = json.load(fp)
        return {str(k): v for k, v in data.items()}
    except (OSError, json.JSONDecodeError, AttributeError) as exc:
        print(f"[警告] roles.json 读取失败，忽略: {exc}")
        return {}


def load_legacy_identities():
    try:
        with open(os.path.join(SCRIPT_DIR, "legacy_identities.json"), encoding="utf-8") as fp:
            return json.load(fp)
    except (OSError, ValueError):
        return {}


def aggregate(matches):
    from player_data import aggregate_players
    return aggregate_players(matches, load_aliases(), load_role_overrides(), MMR, HERO_ZH, load_legacy_identities())


def write_csv(rows, path):
    cols = ["玩家", "SteamID", "场次", "胜", "负", "胜率", "定位", "核心率",
            "全场经济平均排名", "队内经济平均排名",
            "平均GPM", "平均XPM", "KDA", "平均K/D/A", "场均击杀", "场均死亡", "场均助攻", "平均补刀",
            "平均净资产(K)", "造成英雄伤害(K)", "承受英雄伤害(K)", "伤害/经济", "承伤/经济",
            "英雄池", "MMR", "常用英雄"]
    with open(path, "w", encoding="utf-8-sig", newline="") as fp:
        w = csv.DictWriter(fp, fieldnames=cols, extrasaction="ignore")
        w.writeheader()
        for r in rows:
            w.writerow({k: r[k] for k in cols})


def write_html(rows, matches, path):
    def fmt(value, digits=1, suffix=""):
        return "暂无数据" if value is None or isinstance(value, str) else ("%.*f" % (digits, value)) + suffix

    best_gpm = max((r["平均GPM"] or 0 for r in rows), default=0)
    best_wr = max((r["_winrate"] for r in rows), default=0)

    def cls(row, key):
        if key == "gpm" and row["平均GPM"] == best_gpm:
            return "best"
        if key == "wr" and row["_winrate"] == best_wr:
            return "best"
        return ""

    body = []
    for i, r in enumerate(rows, 1):
        r = {k: ("暂无数据" if v is None else v) for k, v in r.items()}
        role_text = r.get("定位展示", r["定位"])
        role_cls = "swing" if role_text.startswith("全能") else ("core" if r["定位"] == "核心" else "support")
        body.append(f"""<tr>
<td class="rank">{i}</td><td class="name">{html.escape(r['玩家'])}</td>
<td>{r['场次']}</td><td>{r['胜']}-{r['负']}</td>
<td class="{cls(r,'wr')}">{r['胜率']}</td>
<td class="role {role_cls}">{role_text}</td>
<td class="rate">{r['核心率']}</td>
<td>{r['全场经济平均排名']}</td><td>{r['队内经济平均排名']}</td>
<td class="{cls(r,'gpm')}">{r['平均GPM']}</td>
<td>{r['平均XPM']}</td>
<td>{r['KDA']}</td>
<td>{r['场均击杀']}/{r['场均死亡']}/{r['场均助攻']}</td>
<td>{r['平均补刀']}</td>
<td>{fmt(r['平均净资产(K)'], 1, 'K')}</td>
<td>{fmt(r['造成英雄伤害(K)'], 1, 'K')}</td>
<td>{fmt(r['承受英雄伤害(K)'], 1, 'K')}</td>
<td>{fmt(r['伤害/经济'], 2, '')}</td>
<td>{fmt(r['承伤/经济'], 2, '')}</td>
<td>{r['MMR']}</td>
<td class="heroes">{html.escape(r['常用英雄'])}</td>
</tr>""")

    doc = f"""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Dota 2 对黑数据统计</title>
<style>
  :root {{
    color-scheme: dark;
    --bg: #0d1016; --bg-elevated: #121721; --panel: #161b26;
    --panel-2: #1c2230; --panel-hover: #202838; --line: #252d3d;
    --line-strong: #344056; --text: #edf0f7; --text-2: #c5ccd9;
    --muted: #8691a6; --accent: #6ce59b; --bad: #ff7a70;
    --gold: #eab965; --purple: #c4a1ff;
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0;
    background:
      radial-gradient(900px 420px at 8% -10%, rgba(108, 229, 155, .07), transparent 65%),
      radial-gradient(760px 380px at 94% -12%, rgba(255, 122, 112, .05), transparent 65%),
      var(--bg);
    color: var(--text);
    font-family: "Inter", "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif;
  }}
  .shell {{ max-width: 1440px; margin: 0 auto; padding: 28px clamp(12px, 2.6vw, 32px) 48px; }}
  h1 {{ font-size: 22px; font-weight: 700; margin: 0 0 6px; letter-spacing: -.01em; }}
  .sub {{ color: var(--muted); font-size: 13px; margin-bottom: 20px; line-height: 1.6; }}
  .cards {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 20px; }}
  .card {{
    background: var(--panel); border: 1px solid var(--line); border-radius: 12px;
    padding: 13px 16px; font-variant-numeric: tabular-nums;
    box-shadow: 0 4px 14px rgba(0, 0, 0, .2);
  }}
  .card .k {{ color: var(--muted); font-size: 12px; }}
  .card .v {{ font-size: 22px; font-weight: 700; margin-top: 5px; color: var(--text); }}
  .table-wrap {{
    overflow-x: auto; -webkit-overflow-scrolling: touch;
    border: 1px solid var(--line); border-radius: 12px;
    background: var(--panel); box-shadow: 0 8px 24px rgba(0, 0, 0, .28);
  }}
  table {{ border-collapse: collapse; width: 100%; font-size: 13px; font-variant-numeric: tabular-nums; }}
  th, td {{
    padding: 10px 12px; text-align: right; white-space: nowrap;
    border-bottom: 1px solid var(--line); vertical-align: middle;
  }}
  thead th {{
    color: var(--muted); font-weight: 600; position: sticky; top: 0; z-index: 2;
    background: var(--bg-elevated); font-size: 12px;
  }}
  th:nth-child(1), td.rank {{
    width: 44px; min-width: 44px; max-width: 44px; padding: 10px 6px;
    text-align: center; position: sticky; left: 0; z-index: 2;
  }}
  th:nth-child(2), td.name {{
    text-align: left; font-weight: 600; position: sticky; left: 44px; z-index: 2;
    box-shadow: inset -1px 0 0 var(--line);
  }}
  thead th:nth-child(1), thead th:nth-child(2) {{ z-index: 3; background: var(--bg-elevated); }}
  tbody td.rank {{ color: var(--muted); background: var(--panel); }}
  tbody td.name {{ color: var(--text); background: var(--panel); }}
  tbody tr:hover td {{ background: var(--panel-hover); }}
  tbody tr:hover td.rank, tbody tr:hover td.name {{ background: var(--panel-hover); }}
  tbody tr:last-child td {{ border-bottom: 0; }}
  td.role {{ font-weight: 700; }}
  td.role.core {{ color: var(--accent); }}
  td.role.support {{ color: var(--purple); }}
  td.role.swing {{ color: var(--gold); }}
  td.rate {{ color: var(--muted); font-size: 12px; }}
  td.heroes {{
    text-align: left; color: var(--text-2); max-width: 300px;
    overflow: hidden; text-overflow: ellipsis;
  }}
  td.best {{ color: var(--accent); font-weight: 700; }}
  @media (max-width: 640px) {{
    .shell {{ padding: 16px 12px 36px; }}
    h1 {{ font-size: 19px; }}
    .cards {{ grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }}
    .card {{ padding: 10px 12px; }}
    .card .v {{ font-size: 19px; }}
  }}
</style></head><body>
<div class="shell">
<h1>Dota 2 对黑数据统计</h1>
<div class="sub">共 {len(matches)} 场比赛 · 按胜率降序 · 定位依据：队内补刀排名 1–3 为核心，4–5 为酱油；核心率 40%~60% 为全能</div>
<div class="cards">
  <div class="card"><div class="k">比赛场次</div><div class="v">{len(matches)}</div></div>
  <div class="card"><div class="k">玩家数</div><div class="v">{len(rows)}</div></div>
  <div class="card"><div class="k">最高胜率</div><div class="v">{best_wr*100:.1f}%</div></div>
  <div class="card"><div class="k">最高平均 GPM</div><div class="v">{best_gpm}</div></div>
</div>
<div class="table-wrap">
<table>
<thead><tr>
<th>#</th><th>玩家</th><th>场次</th><th>胜-负</th><th>胜率</th>
<th>定位</th><th>核心率</th><th>全场排名</th><th>队内排名</th>
<th>GPM</th><th>XPM</th><th>KDA</th><th>平均K/D/A</th><th>补刀</th>
<th>净资产(K)</th><th>造成英雄伤害(K)</th><th>承受英雄伤害(K)</th><th>伤害/经济</th><th>承伤/经济</th><th>MMR</th><th>常用英雄</th>
</tr></thead>
<tbody>
{''.join(body)}
</tbody></table>
</div>
</div>
</body></html>"""
    with open(path, "w", encoding="utf-8") as fp:
        fp.write(doc)


def main():
    matches_dir = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_MATCHES_DIR
    if not os.path.isdir(matches_dir):
        print(f"目录不存在: {matches_dir}")
        return 1
    out_dir = os.path.dirname(os.path.abspath(matches_dir))

    matches = load_matches(matches_dir)
    if not matches:
        print(f"没有找到有效的 match_*.json: {matches_dir}")
        return 1

    rows = aggregate(matches)
    csv_path = os.path.join(out_dir, "player_stats.csv")
    html_path = os.path.join(out_dir, "player_stats.html")
    write_csv(rows, csv_path)
    write_html(rows, matches, html_path)

    print(f"共 {len(matches)} 场比赛，{len(rows)} 名玩家\n")
    header = (f"{'玩家':<16}{'场次':>4}{'胜率':>8}{'定位':>6}{'核心率':>7}"
              f"{'全场排名':>8}{'队内排名':>8}{'GPM':>8}{'XPM':>8}{'KDA':>8}{'K/D/A':>18}{'伤害/经济':>10}")
    print(header)
    print("-" * len(header))
    for r in rows:
        r = {k: ("暂无数据" if v is None else v) for k, v in r.items()}
        print(f"{r['玩家'][:14]:<16}{r['场次']:>4}{r['胜率']:>8}{r['定位']:>6}{r['核心率']:>7}"
              f"{r['全场经济平均排名']:>8}{r['队内经济平均排名']:>8}"
              f"{r['平均GPM']:>8}{r['平均XPM']:>8}{r['KDA']:>8}{r['平均K/D/A']:>18}"
              f"{str(r['伤害/经济']):>10}")
    print(f"\n已生成:\n  {csv_path}\n  {html_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
