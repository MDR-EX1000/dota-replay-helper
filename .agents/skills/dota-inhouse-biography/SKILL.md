---
name: dota-inhouse-biography
description: >-
  Use this skill when analyzing player strength, hero diversity ("英雄勺" vs "英雄海"),
  calibrated MMR estimates, peer comparisons, or writing 《人物传记》 (player biographies)
  for a Dota 2 inhouse replay repository built with dota-replay-helper (containing
  docs/data/matches.js and docs/index.html).
---

# Dota 2 对黑战力侦探与《人物传记》

本 Skill 封装了一套「**工具查询 + 自由侦探深挖 + 轻结构交付**」的分析方法。目标是像懂 Dota 的老朋友复盘一样，顺着数据里最有戏、最反差的线索往下挖，而不是机械填表。

## 数据查询工具箱

使用 [probe.py](./scripts/probe.py)（纯 Python 标准库）按需拉取精确数据，避免手写脚本引入口径偏差（在仓库根目录运行，默认 `--repo .`）：

```bash
# 全群总览（英雄多样性、胜率、单局分、登记 MMR、balanced/inhouse 等价与贝叶斯估值）
python3 .agents/skills/dota-inhouse-biography/scripts/probe.py overview

# 同位置横向对比表（核心组 / 酱油组照妖镜）
python3 .agents/skills/dota-inhouse-biography/scripts/probe.py peers --role core
python3 .agents/skills/dota-inhouse-biography/scripts/probe.py peers --role support

# 单人完整侦探快照（支持别名和子串；增量更新时可传 --since-match 或 --recent）
python3 .agents/skills/dota-inhouse-biography/scripts/probe.py player "<玩家名>" [--since-match <上次最新比赛ID>] [--recent 10]

# 按特定英雄或位置深挖逐场明细（含装备、队友、眼位、控制、塔伤）
python3 .agents/skills/dota-inhouse-biography/scripts/probe.py matches "<玩家名>" --heroes "上古巨神,昆卡"
```

## 避坑清单（Guardrails）

1. **MMR 永远优先读 `docs/index.html` 的 `PLAYERS`**：`mmr.json` 里部分玩家是按 SteamID 登记的，直接按昵称查 `mmr.json` 会误回退成 2000 分（`probe.py` 已自动处理）。
2. **别拿裸胜率直接当水平**：群内有 Roll 平衡分队系统（`balance.py` / `roll.py`），会把每局胜率往 50% 拉。必须结合 **队友 vs 对手平均 MMR**、**单局评分 `score`** 和 **BT 胜负拟合** 一起看。
3. **防“补刀前三判核心”机制误伤**：脚本按队内补刀排名划核心/酱油。遇到低分 `核心#3` 局（如 `probe.py` 标记的 `Suspected support-as-core#3`），先核对眼位、辅助分与伤害，区分“后期不小心刷了兵的真酱油”和“真去客串三号位核心翻车”。
4. **防“赢了才再选”的幸存者偏差**：评价熟手 vs 新英雄时，始终看 `probe.py` 按比赛时间严格排序的 **开打前先验次数（Debut vs Repeat）**，不用整季事后总场次直接分组。
5. **最小样本门槛（`< 10` 场空缺）**：若某玩家有效总场次 `< 10` 场，样本不足以可靠画像与校准 MMR，**禁止硬编**；JSON 输出中直接将 `content`、`biography`、`calibrated_mmr` 全部置为 `null`（批量导出时仍保留 `id` 与 `name`）。
6. **增量更新约束（`< 4` 场跳过 + 隐式侧重近期）**：
   - 在已有上一版传记的基础上做**增量式更新**时（可通过 `probe.py player ... --since-match <上次最新比赛ID>` 或对比上次场次检查增量 $\Delta N$）：
     - **若该玩家新增场次 `< 4` 场**：建议**跳过本次更新**，保留上一版 `content` / `biography` / `calibrated_mmr`，避免因 1~3 场短期波动频繁改写人设或乱调分；
     - **若新增场次 `>= 4` 场**：触发更新。不要对近期场次硬套机械倍率公式，而是在**综合研判、叙事与 `calibrated_mmr` 定夺时，隐式地更看重增量/近期表现（如最近 10 场）**——对照「上一版传记与校准分」以及 `probe.py` 提供的**近期队友/对手 MMR 差、近期核/酱变化和本轮新增逐场明细**，检验老判断还成不成立，并在文字与校准分中自然向近期真实状态倾斜（例如状态回暖、转型成功、练出新绝活或近期连续坐牢）。
7. **全群校准尺度一以贯之**：批量定分时，所有玩家必须使用同一套基于当前 `docs/index.html` 登记 MMR 与 `probe.py` 指标（以 `BalEq` / `Post800` 为主轴、辅以 `IhEq` 与近期状态适度微调）的统一尺子；**禁止因为某玩家近期改过初始分就对其单独套用旧先验或额外打折**，避免出现双标。

## 自由侦探线索库（Anomaly Hooks — 反模板化核心）

不要把所有指标平均摊成八股文！跑完 `player` 和对应的 `peers` 表后，优先顺着**此人数据里反差最大**的 2~3 条线索深挖（必要时立刻用 `matches` 子命令钻进去看逐场细节）：

- **队友极弱但胜率极高**（负重带飞型，如 Old Zhu）：追查他怎么终结比赛（拆塔/破军、击杀/破敌、逆风扛压英雄）。
- **队友占优但胜率偏低**（吃红利仍输型，如 WW）：拆分核/酱定位，看是不是被赶去打不擅长的位置拖了后腿。
- **均分极高但胜率一般**（高分空砍型，如大超哥、dota亡部分英雄）：看他是不是拿了一堆 SVP/富豪/补王，或者开新坑太多拉低了胜率。
- **均分很低但胜率意外高**（肉盾工具人核，如肛客）：看是不是三号位冲脸吃伤害、出团队装，不靠刷钱评分赢。
- **核 / 酱分化明显**（胜率差 > 15% 或均分差 > 1.2）：明确对比双位置战绩，顺手指出有没有“伪核心误伤局”。
- **随机征召 vs 单一征召大落差 / 首秀 vs 熟手大落差**：揪出“绝活哥一离舒适区就掉档”或“英雄海太爱开新坑”。
- **同一人高频英雄极端两极分化**（如 WW 的大牛 vs 船长）：用 `matches --heroes` 拉出逐场明细表做专题对照，通常最有节目效果。
- **同位置横评断层长板**：放进 `peers` 表里点出他相对同位置群体最离谱的 2~3 项（例如纯酱油的伤害+治疗+眼位，纯核心的反补/塔伤/超低死亡）。
- **群友化学反应**：若最佳拍档/天敌胜率差极明显（样本 $\ge 6$ 场），顺手点一笔。

## 轻结构交付契约（JSON 可解析输出）

探索过程与正文写法完全自由，不强制八股段落顺序；但当需要结构化输出（或落盘/批量生成）时，**JSON 固定保留 3 个核心字段**：

- 单人输出：
```json
{
  "content": "深度战力剖析正文（Markdown，自由发挥）",
  "biography": {
    "title": "八次 SVP 的悲情英雄海 · 大超哥传",
    "tags": ["全群第一空砍王", "单一征召战神", "瘟疫法师魔咒"],
    "text": "200~300 字带画面感的人物小传正文"
  },
  "calibrated_mmr": 4250
}
```
- 多人/全群批量输出时，用数组包装并仅附加最小定位键（`id`、`name`），载荷依然只有 `content`、`biography` 与 `calibrated_mmr`：
```json
[
  {
    "id": "p_54295064cb065bbe6289c004",
    "name": "大超哥",
    "content": "深度战力剖析正文（Markdown）",
    "biography": {
      "title": "八次 SVP 的悲情英雄海 · 大超哥传",
      "tags": ["全群第一空砍王", "单一征召战神", "瘟疫法师魔咒"],
      "text": "200~300 字带画面感的人物小传正文"
    },
    "calibrated_mmr": 4250
  }
]
```

### 字段约定与文风分层
1. **`content`**（string，Markdown）：深度战力剖析正文，**稳住硬核复盘本色**——数据严谨、逻辑清晰，自然顺口别太书面官话即可，不强求密集玩梗：
   - 尽量覆盖我们关心的高价值维度：英雄池深度（勺/海、RD vs SD、首秀 vs 熟手）、真实身价与队友/对手含金量、同位置横向对比表、核/酱位置分化（含伪核心误伤排查）、称号与出装风格、群友化学反应；
   - **MMR 校准的详细分析与依据文本（登记值、`balanced`/`inhouse` 参考、贝叶斯收缩、限定条件等）直接写在 `content` 正文里**，不额外拆分 JSON 字段；
   - **遇到突出亮点或喜剧翻车点（如单英雄极端反差、0 死屠杀局、赢了却拿「瘤」、插满眼却被误判核心）时，用 `matches` 拉出具体 Match ID 与逐场细节适当展开**。
2. **`biography`**（object）：独立的人物小传结构，方便前端直接渲染卡片标题、标签徽章与简介，**这里是全篇最该拉满“网感 + 刀圈梗 + 群友嘴替感”的地方**：
   - `title`（string）：有画面感和记忆点的带梗标题（不带多余 Markdown `#` 或书名号，如 `"绿杖焊死在手上，泉水才是舒适区 · K2 传"`）；
   - `tags`（string[]）：2~3 个群友外号式标签（纯短语，不带 `#` 号；优先鲜活人设与名场面，如 `["空砍群群主", "绿杖野生代言人", "全群第一工具人"]`，避免“全群第二高助攻”这类纯报表词）；
   - `text`（string）：200~300 字人物小传正文——
     - **文风**：像刀圈老哥在群里锐评复盘，短句有节奏、懂反差会抖包袱，**损中带夸**（有节目效果但全群发出来大家都笑得出来，不搞人身攻击）；
     - **数字与开头**：统一用**阿拉伯数字**（写 `48 场`、`8.8 死`、`78 分钟`，禁用“四十八场”“八点八次”这种播音腔）；避免多人重复“顶着 XX 分身价，打了 XX 场……”的同质化开头。
3. **`calibrated_mmr`**（integer，放最后）：结合前述分析给出的整数校准 MMR 建议值（如 `3450`、`4250`、`5000`，通常取 50 为步长）。
   - 如用户只是在聊天里随口问某人，直接正常输出深度剖析与人物小传，并在末尾明确给出 `calibrated_mmr`；如用户要求结构化/JSON 输出或批量落盘，则严格输出合法 JSON（`content`、`biography`、`calibrated_mmr` 顺序，双引号与换行正确转义，无多余字段）。
