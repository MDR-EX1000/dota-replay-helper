# Dota 2 对黑助手

本地解析 Dota 2 重放（`.dem`），统计玩家数据、计算评分，并按规则生成 5v5 对黑阵容。
也可以在网页上直接上传 `.dem`，由云端自动解析并发布。

已加入玩家个人资料、英雄统计、账号身份修正、缺失数据处理、单场称号和 Steam 头像。完整变更、数据口径和验收方式见 [本轮改动说明](CHANGELOG.md)。当前版本为 v0.1.1。

本机工具支持项目内安装，未安装时自动回退全局 tcb/npm；交接内容、只读预检和正式发布前的顺序见 [发布准备与交接](PREPARE_RELEASE.md)。运行 `python release_preflight.py --local-only` 可查看就绪状态，不会登录或发布。

也可运行 `python -B -m unittest discover -s tests` 和 `node --test tests/player_profiles.test.cjs tests/roll_engine.test.cjs tests/roll_ai.test.cjs`（或 `node --test tests/*.test.cjs`）跑测试，不会连接腾讯云或刷新 Steam 头像。

## 数据流

```
dem/*.dem
   │  manta 本地解析
   ▼
json/match_*.json          （本地，含 SteamID，git 忽略）
   │
   ├── stats.py      → player_stats.csv / .html（本地，git 忽略）
   ├── balance.py    → 每人评分与分队建议
   ├── roll.py       → 规则化 roll，终端输出
   └── make_web.py   → docs/index.html（公开网页）
                            │
                            ▼
                     腾讯云 CloudBase
                            │
              浏览器 AI 对话 → CloudBase 云函数 roll-ai
                            │
                            ▼
                 DeepSeek（deepseek-flash）

网页「上传录像」→ 云托管 dota-upload（分片上传 + Linux 解析器）
                            │
                            ├── state/（比赛数据持久化，含 SteamID）
                            └── 重建 docs/ → 自动发布静态托管
```

## 目录

以下结构以仓库根目录为基准；本地路径可以自行选择。

```
replay/
├── stats.py / balance.py / roll.py / make_web.py / make_match_data.py / hero_stats.py
├── player_data.py             # 共享身份识别与缺失感知统计
├── match_titles.py / web_safety.py  # 单场称号与页面序列化
├── steam_profiles.py          # 随录像变化刷新头像，公开缓存
├── steam.secret.example.json  # Steam Key 配置模板，真实配置忽略
├── legacy_identities.json     # 人工确认旧昵称对应的账号
├── CHANGELOG.md               # 历次改动说明与验收记录
├── tests/                     # 回归测试（Python unittest + player_profiles / roll_engine / roll_ai .test.cjs）
├── PREPARE_RELEASE.md / release_preflight.py  # 交接清单与离线发布预检
├── tcb.cmd / npm.cmd / tools/ # 项目内工具入口（未安装时回退全局）
├── reparse_known.py           # 安全重解析已有比赛
├── make_name_maps.py          # 中文装备/技能名映射
├── item_names_zh.json / item_aliases.json / item_ids.json / item_costs.json / ability_names_zh.json
├── deploy_tcb.py              # 腾讯云静态发布（发布前自动扫描新录像）
├── scan_new.py                # 扫描 dem/ 和 Dota 客户端重放目录，解析新增练习赛
├── check_dem.py               # 检查已解析比赛是否都有本地录像
├── deploy_ai.py               # 部署 AI 云函数
├── build_cloudrun.py          # 组装并部署上传/解析服务（云托管）
├── sync_cloud.py              # 把网页上传的比赛同步回本地（不发布）
├── upload_service/            # 上传/解析服务源码（Node + Dockerfile）
├── state/                     # 云端解析服务持久化（含 SteamID，公开可读，git 忽略）
├── cloudfunctions/roll-ai/    # DeepSeek 代理云函数
├── cloudbaserc.example.json   # 云函数配置模板（真实配置不入库）
├── cloudbase.json             # 环境 ID、访问域名、AI 端点
├── aliases.json               # 多账号合并（名字与 SteamID 映射）
├── baselines.json             # 核心/酱油表现分基准
├── hero_names_zh.json         # 英雄英文 key → 中文名
├── mmr.json                   # 玩家 MMR 登记（默认空 = 未登记）
├── docs/index.html            # 公开网页入口（七 Tab，内联注入公开数据）
├── docs/app.css               # 主界面样式表
├── docs/roll_engine.js        # 对黑分队、全能补位与规则审计核心逻辑（UMD）
├── docs/app.js                # 主界面交互、英雄统计、比赛明细、AI 对话与上传逻辑
├── docs/player_profiles.js / .css  # 玩家资料页源码与样式（UMD）
├── docs/hero_portraits.json / item_icons.json  # 在线图片地址映射
├── docs/vendor/               # marked + DOMPurify（本地托管）
├── docs/data/matches.js       # 比赛明细数据（公开，无 SteamID）
├── mantatool/                 # Go 解析器源码与 parse.exe
├── dem/                       # .dem 重放（git 忽略）
├── json/                      # 解析结果（含 SteamID，git 忽略）
├── player_stats.csv / .html   # 本地汇总表（git 忽略）
├── manta/                     # 上游解析库（git 忽略）
└── 两个一键 bat
```

| 路径 | 说明 |
|---|---|
| `stats.py` | 汇总玩家数据（胜率、定位/全能、KDA、GPM/XPM、伤害/经济等） |
| `balance.py` | 计算 Elo + 表现分 + 对局相对表现分 + MMR 分，枚举并排序 5v5 分法 |
| `roll.py` | 规则化分队（R1–R6 与全能补位），确定性排序输出最佳方案与合格池明细 |
| `hero_stats.py` | 聚合英雄出场、出场率、原始胜率、阵营胜率、谁最爱玩、人柱力及克制/被克榜 |
| `make_web.py` | 生成数据统计、玩家资料、英雄统计、比赛明细、Roll 阵容、上传录像、规则说明七 Tab 网页到 `docs/index.html` |
| `docs/app.css` | 主界面样式表（统计表、英雄统计、比赛明细、Roll 卡片、AI 抽屉、上传区） |
| `docs/roll_engine.js` | 5v5 分队枚举、全能补位、R1–R6 审计与 AI 阵容校验引擎（UMD，供网页与 Node 测试共用） |
| `docs/app.js` | 主界面前端交互、路由、图表渲染、AI 流式对话与分片上传逻辑 |
| `docs/player_profiles.js` / `.css` | 玩家资料页组件与样式（UMD） |
| `tests/player_profiles.test.cjs` / `roll_engine.test.cjs` / `roll_ai.test.cjs` | 玩家资料、分队引擎与 AI 云函数 Node 单元测试 |
| `sync_cloud.py` | 补回网页上传的比赛到本地 `json/`，不发布 |
| `make_match_data.py` | 从比赛 JSON 生成 `docs/data/matches.js` |
| `reparse_known.py` | 只重解析已有比赛，补齐事件/经济/装备时间线 |
| `make_name_maps.py` | 从本地 VPK 生成中文装备/技能名 |
| `deploy_tcb.py` | 扫描新录像 → 生成 → 上传到腾讯云 CloudBase |
| `scan_new.py` | 扫描 `dem/` 和 Dota 客户端重放目录，解析新增练习赛并写入 `json/` |
| `check_dem.py` | 检查已解析比赛是否都有本地 `.dem`，可报告并复制 D 盘可找回的录像 |
| `deploy_ai.py` | 部署 `roll-ai` 云函数，写入 AI 端点并重新发布网页 |
| `cloudfunctions/roll-ai/` | DeepSeek 代理：对话、工具调用、限流 |
| `cloudbase.json` | 环境 ID、访问域名、AI/上传端点，可选 `upload_service_name` |
| `aliases.json` | 同一玩家多账号合并配置 |
| `baselines.json` | 核心 / 酱油的表现分基准值，可分别调整 |
| `mmr.json` | 玩家 MMR 登记；未登记按默认 2000 显示 |
| `mantatool/parse.go` | 重放解析器（Go + manta），输出 JSON |
| `一键打开网页.bat` | 重新生成并打开网页 |
| `一键发布到腾讯云.bat` | 生成网页并上传到腾讯云 CloudBase |

## 一键发布到腾讯云

双击：

```
一键发布到腾讯云.bat
```

它会：

1. 扫描 Dota `replays` 目录最近 7 天的新 `.dem`
2. 只解析新增的练习赛；**已经解析过的会跳过**
   - `scan_state.json` 记录文件大小/修改时间
   - 即使状态文件丢失，只要 `json/match_*.json` 已存在也不会重复解析
3. 重新生成统计和网页
4. 上传到 CloudBase 静态托管

发布前默认扫描两个重放目录：

1. `C:/Users/admin/Desktop/replay/dem`：长期维护的本地录像
2. Dota 客户端的 `game/dota/replays`（D 盘）：自动发现客户端新下载的录像

只扫描 `dem/`：`python scan_new.py --no-d`；用环境变量 `DOTA_REPLAY_DIR` 可覆盖为自定义目录（多个用 `;` 分隔）。

检查录像完整性：

```
python check_dem.py
python check_dem.py --copy-from-d   # 把 D 盘能找回的缺失录像复制到 dem/
```

前置条件：

- 已执行过 `tcb login`，或配置了 `cloudbase.secret.json` 自动登录
- CloudBase 环境已开通静态网站托管
- `cloudbase.json` 中的 `env_id` 对应环境

当前访问地址：

```
https://unhappy-grouse-d3gsbs7inb2cb10d6-1514393073.tcloudbaseapp.com/
```

默认域名不需要备案；绑定自己的域名需要 ICP 备案。

## 比赛明细

「比赛明细」提供单场详情：

- 比赛列表 + 详情：胜负、比分、时长、模式
- 总览：双方 KPI、记分板、英雄中文名、KDA、净资产、GPM/XPM、正反补、装备
- 经济：团队经济差/经验差、双方玩家净资产曲线
- 战斗：造成/承受伤害、伤害类型构成、推塔、眩晕、治疗、眼位
- 装备：终局装备 + 购买时间线，可过滤消耗品/只看成装
- 事件：击杀、推塔、兵营、肉山、不朽盾时间线

数据由 `make_match_data.py` 生成到 `docs/data/matches.js`，发布时自动上传。页面只包含公开字段，**不包含 SteamID**。

扩展解析器或修改事件口径后，可重解析已有比赛：

```bash
python reparse_known.py --all-known
```

## 玩家资料

在“玩家资料”搜索昵称并选择玩家，或点击统计表、对局记分板中的玩家名进入。选人区的“资料”链接不会改变已选名单。

资料页分为五个栏目：

| 栏目 | 内容 |
|---|---|
| 概览 | Steam 头像、最新录像昵称/固定别名、定位、登记 MMR、综合分、胜负、KDA、GPM/XPM、伤害、近期状态、常用英雄、称号累计 |
| 比赛记录 | 按英雄及结果筛选，每页 10 场，展示终局装备和称号，可进入比赛详情 |
| 英雄统计 | 出场次数、胜率、KDA、GPM/XPM、最近使用时间 |
| 队友 | 同队场次、胜负、同队胜率、最近同队时间（满足样本与胜率差条件时标记好基友/冤家），可进入队友资料 |
| 对手 | 交手场次、胜负、对抗胜率、最近交手时间（满足样本与胜率差条件时标记安全带/克星），可进入对手资料 |

队友和对手的胜负均以当前资料页玩家为视角；未知结果不计入胜率分母，阵营缺失时不推断队友/对手关系。缺失数值不当成 0，平均值附有效样本数。所有数据仅覆盖本项目录入的练习赛，不代表完整天梯战绩。

MMR 仍通过 `mmr.json` 手动登记。本轮没有加入段位查询或自动估计 MMR；评分权重维持原有规则。

资料链接格式为 `#player=p_…&view=overview`，其余栏目为 `matches`、`heroes`、`peers`、`opponents`。链接使用公开玩家标识，支持直接打开和浏览器返回。

英雄和物品图片来自 Steam CDN，本地只保存地址映射（`docs/hero_portraits.json`、`docs/item_icons.json`），不下载图片文件。图片加载失败时保留文字或占位。人物头像、英雄及物品图片分别处理，后两者不需要 Steam API Key。界面结构参考及实现细节见 [本轮改动说明](CHANGELOG.md)。

## 英雄统计

「英雄统计」Tab 由 `hero_stats.py` 直接聚合公开比赛明细（`docs/data/matches.js` 中的 `matches` 列表），由 `make_web.py` 生成页面时注入，不读取或暴露原始 SteamID：

- **基础口径与筛选**：
  - **出场场次**：该英雄在多少场有效比赛中出现过（同一场内同一英雄最多计 1 次；缺少英雄标识的玩家记录直接跳过）。
  - **出场率** = 出场场次 / 总场次。
  - **原始胜率** = 所在队伍获胜场次 / 已分出胜负的出场场次（不做平滑或场次收缩；未知胜负不计入分母）。
  - 列表默认按出场降序，默认过滤**最少出场 `>= 3` 场**（前端输入框可随时调整，点击表头可切换排序）。
- **谁最爱玩与人柱力**：
  - **谁最爱玩**：使用该英雄场次最多的玩家（同场次依次比较胜场、玩家名）。
  - **人柱力**：使用该英雄 **`>= 3` 场**且**原始胜率 `> 50%`** 的玩家中胜率最高者（同胜率依次比较胜场、出场场次、玩家名）；无人达标时显示**“虚位以待”**。
- **英雄详情页（`#hero=<key>`）**：
  - 展示该英雄的总出场、出场率、胜负、原始胜率，以及**天辉胜率 / 夜魇胜率**（各阵营出场场次、胜负与原始胜率）。
  - **克制榜 / 被克榜**：按双方不同阵营的有向交手统计（仅计胜负已知场次），与同一对手英雄**交手 `>= 3` 场**时，胜率 **`>= 60%`** 进入克制榜、**`<= 40%`** 进入被克榜；按胜率与交手场次排序，各**最多展示 10 个**，不足不凑数。
  - **谁在玩**（全部使用者的出场、胜负与胜率，可跳转玩家资料）与**对局记录**（最新在前，可跳转单场明细）。

## 本地身份修正与单场称号（v1）

内部按有效 SteamID 识别账号，昵称只用于展示。同账号改名会合并；重名的不同账号分别统计，并以公开标识后缀区分。公开页面只输出散列后的玩家标识，不输出 SteamID；该标识用于关联记录，不承诺匿名性。

`aliases.json` 中的昵称映射只修改显示名；需要合并多个账号时，为这些 **SteamID** 配置相同的名称。只有昵称的历史数据会标记“身份待确认”，不会凭重名自动归并。人工确认后可在 `legacy_identities.json` 写入 `{"旧昵称": "SteamID64"}`；这个配置会作用于所有同名旧记录，存在重名时应先逐场核实。

Go 解析器输出 schema 3：未读到的数值保留 `null`，并记录 `data_quality.missing_fields`；真实零值保留为 0。旧版结果的字段来源无法凭输出核实，建议重解析。统计使用每项指标的有效场次，网页悬停 GPM/XPM/KDA/伤害经济比可查看样本数。评分核心指标不完整时不会用缺失值充当零分，综合分仍按有效数据计算，不再统一标为暂定。

比赛总览的称号分三类：

- **单局评分**：每队按补刀排名，前 3 为核心、后 2 为辅助（补刀相同比净资产）。本人占本队总量的份额除以位置典型份额，单项比值封顶 2。核心权重为输出 30%、参战 25%、经济 15%、推塔 10%、承伤 5%、控制 5%、存活 10%；辅助为输出 10%、参战 35%、承伤 5%、控制 10%、辅助功能 25%、存活 15%。核心参战 = 击杀+0.7×助攻，辅助参战 = 击杀+助攻。辅助功能以视野为基础，治疗只奖励高于典型水平的部分。单局分 = `6 + (加权比值−1)×8.75`，截断 0–10，败方封顶 9.9。
- **MVP / SVP**：胜方第一为 MVP、败方第一为 SVP，各一人；同分依次比较 KDA、击杀+助攻、较小比赛内编号。败方评分 ≥ 8.0 且 KDA ≥ 1.5 可获“虽败犹荣”，不限于 SVP。
- **客观称号**：富豪（全场净资产）、破敌（胜方击杀）、破军（敌方塔最后一击）、偏将（辅助分）、补王（反补）。辅助分 = 助攻 + 2×插眼 + 3×排眼。破军排除小兵击塔和反补；可唯一归属的蛇棒计给暗影萨满，无法归属时暂不评选；正补塔数全员相同不颁发。
- **表现称号**：秀系列按 K/D（秀 ≥ 10、天秀 ≥ 15、天之上需 K/D ≥ 15 且 0 死亡，互斥）；另有敌塔师、光明使者/左使/右使，以及瘤、莽、搞子、躺了、僵、硬。完整阈值由 `rating.rule_lines()` 生成并展示在页面“称号规则与数据说明”中。

点击徽章可查看本场依据，展开“称号规则与数据说明”可查看公式和停评原因。仅评选双方各 5 人、时长超过 3 分钟、胜负已知的比赛；一人可多称号；依赖数据不完整时暂停对应称号。称号名称参考 11 平台经典体系，具体公式为本项目自拟 v1；单场评分与对黑匹配综合分相互独立。

两份验证录像位于 `replay/` 时，只在本地解析与预览：

```powershell
.\mantatool\parse.exe --out .\json\feature_validation .\replay\9064327315.dem .\replay\9064411460.dem
python make_web.py --matches-dir json/feature_validation --output-dir cloudrun_test/preview --local-preview
python -m http.server 8765 --bind 127.0.0.1 --directory cloudrun_test/preview
```

浏览器访问 `http://127.0.0.1:8765/#match=9064411460`。`--local-preview` 清空云端上传和 AI 接口，仅生成本地静态文件；不会推送、发布，也不会覆盖已跟踪的 `docs/` 历史数据。无有效比赛时生成器会保留现有页面并退出。解析器需先按 `mantatool/go.mod` 的本地 manta 依赖完成构建。

验证命令：`python -B -m unittest discover -s tests -v`、`node --test tests/player_profiles.test.cjs tests/roll_engine.test.cjs tests/roll_ai.test.cjs`（或 `node --test tests/*.test.cjs`）；在 `mantatool/` 中运行 `go test .`。

## Steam 头像

在 [Steam 官方页面](https://steamcommunity.com/dev/apikey)申请普通用户 Web API Key；域名填写本项目实际网站的主机名（不含 `https://` 和路径）。本地复制 `steam.secret.example.json` 为 `steam.secret.json`，将 Key 填入 `api_key`；也支持环境变量 `STEAM_WEB_API_KEY`，环境变量优先。`steam.secret.json` 已被 Git 忽略，Key 不会进入网页或头像缓存。

头像在成功录入新录像、或某场录像解析数据变化后的页面生成阶段更新，仅查询相关选手；普通页面重建使用缓存，不会按打开页面次数请求 Steam。Steam 昵称不覆盖录像昵称或人工别名。一个玩家有多个合并账号时，使用其比赛时间最新的账号查询头像。

`state/steam_profiles.json` 保存公开玩家标识、Steam CDN 头像 URL、同步时间和录像内容指纹，不保存 Key、SteamID 或 Steam 返回的其他个人资料。同步失败时保留原缓存，不阻断比赛处理；没有头像或图片加载失败时显示昵称首字。部分账号未返回头像时会保留已有头像，并在下次页面生成时重试未完成的同步。

本地与云端同步会保留头像缓存。将来部署上传服务时，可设置服务端环境变量 `STEAM_WEB_API_KEY`；现有构建脚本也支持从本地配置读取 Key 写入私有镜像的 `secrets.json`。当前只进行本地验证，不会自动部署。

如需在生成页面时禁止查询 Steam 头像 API，添加 `--no-avatar-refresh`；浏览器仍按需加载在线图片。`--local-preview` 关闭云端上传和 AI 接口，头像同步仍遵循录像变化规则。

## 对黑 Roll 与分队规则

10 名上场玩家共 `C(10,5)/2 = 126` 种 5v5 分法，按规则筛选并审计：

- **R1 名单结构**：建议 6 核 + 4 辅（非硬性门槛；全能可计入核心上限，不满足记 `WARN`）。
- **R2 每队结构**：两队有效核心数差 `≤ 1`。全能（核心率 40%–60%）默认按酱油计，仅固定核心较少的一边按核心率从高到低用本队全能补核心以缩小差距；补位后核心数差仍 `> 1` 的分法淘汰。
- **R3 均分差**：两队综合均分差 `≤ 12`（与统一标度 `S=64` 下的 `45%–55%` 胜率区间精确对齐）。
- **R4 预测胜率**：`45%–55%`（按统一校准后的 5v5 逻辑回归标度 `S=64` 计算，平衡分 = `100 × (1 − 2 × |胜率 − 50%|)`）。
- **R5 不堆叠**：综合分前 2 名不同队，且核心位前 2 名不同队。
- **R6 后 2 名分开（非严格）**：综合分最低的 2 名优先不同队；满足的方案排在前面，不足时按综合平衡度补齐并在审计中记 `WARN`。
- **核心对位**：在合格方案排序中联合考量 `总均分差 + 0.35 × 有效核心均分差`，避免“双强核+弱辅 vs 中核+强辅”导致的对线失衡，并在审计中展示两队核心均分与差值。

若没有任何分法同时满足严格 R1–R5，按顺序逐级放宽：`放宽综合前 2（保留双强核分开）` → `放宽全部 R5` → `放宽 R3 到 18（胜率 43%–57%）` → `放宽 R4 到 40%–60%（R3 到 25）`。

网页「Roll 阵容」Tab（`docs/roll_engine.js`）与命令行 `roll.py`（支持 `--mode balanced|inhouse|ladder`）均对合格分法做**确定性排序**（优先满足 R6，再按总均分差与核心均分差综合排序，不再随机抽签）：网页端右上角与 Roll 页可一键在「标准均衡」「对黑实战」「天梯主导」之间切换，实时刷新 3 套推荐阵容及审计明细。

## AI 匹配助手

Roll 出结果后，页面底部会出现「交互式匹配改进」。打开后可以：

- 和 DeepSeek 流式对话，回复逐字出现
- 助手回复按 Markdown 渲染（列表、粗体、代码块、表格），并用 DOMPurify 过滤 HTML
- AI 提出具体阵容时调用 `display_match`，聊天中弹出对局卡片（自动计算全能补位与 R1–R6 规则审计）
- 卡片上点「采用此阵容」可更新主结果区并保留完整规则审计

约束：

- 只调整当前已选的 10 人，不换人；系统提示词已同步玩家定位/全能与核心率、R2 全能补位规则及 R6 后两名分开规则
- 模型 `deepseek-flash`，通过 CloudBase 云函数 `roll-ai` 代理调用
- DeepSeek Key 只存在云函数环境变量，网页和 git 中都看不到
- 页面公开，任何人拿到链接都能使用；云函数有限流（**每 IP 每分钟 10 次**）、请求体上限 **64KB**、最多 **24 条消息**和单次回复 **3000 tokens** 上限

部署 / 更新 AI 后端：

```
python deploy_ai.py
```

它会从 `~/.claude/settings.json` 读取当前 DeepSeek Key，部署云函数，更新 `ai_endpoint` 并重新发布网页。真实配置写入本地的 `cloudbaserc.json`（已在 `.gitignore`）。

## 发布路径

两条路径都会更新同一份线上数据，可以混用：

| 路径 | 入口 | 做什么 |
|---|---|---|
| 本地发布 | `一键发布到腾讯云.bat`（`deploy_tcb.py`） | 扫描 `dem/` → 解析新练习赛 → 先从云端补回网页上传的比赛 → 生成统计/网页 → 上传 `state/` + `docs/` |
| 网页上传 | 网页「上传录像」Tab | 分片上传 → 云端解析 → 自动生成并发布，同时更新云端 `state/` |

- 网页上传过的比赛只存在云端 `state/`；本地发布前会自动把它们补回 `json/`（不覆盖本地原始文件），所以不会把线上数据覆盖丢。
- 改了 `make_web.py` / `stats.py` / `hero_stats.py` 或 `docs/` 前端样式脚本后，除了本地发布，还要执行 `python build_cloudrun.py --deploy`
  更新云托管镜像——网页上传是用镜像里的脚本重新生成页面的，否则会发布回旧逻辑。
- 改了 `mmr.json` / `aliases.json` / `baselines.json` / 英雄物品映射等配置也一样：本地发布后，
  云端会检测到配置哈希与镜像不一致，**拒绝网页上传发布**并提示先更新镜像。
  这是防止网页上传用旧配置覆盖你的修改；更新镜像后自动恢复。
- 两边发布前都会重新读取云端 `state/index.json`；如果对方刚发布了新比赛，会中止并要求重试，
  避免旧数据后写入覆盖新比赛。
- 本地发布和网页上传都只接收练习赛，并按比赛 ID 去重。
- 只生成不发布：`python stats.py` / `一键打开网页.bat`；只部署 AI：`python deploy_ai.py`（它最后也会走一次 `deploy_tcb.py`）。

### 本地同步

网页上传只写云端 `state/`。以下时机会自动补回本地 `json/`：

- `一键发布到腾讯云.bat`：发布前同步
- `一键打开网页.bat`：先生成统计，同步失败会跳过并继续
- 手动：`python sync_cloud.py`

同步只补本地缺失的比赛，不覆盖本地已有的原始 JSON，也不会自动发布。

## 上传录像（网页）

统计页顶部新增「上传录像」Tab：

1. 从 Dota 2 客户端下载重放，文件名为比赛 ID（如 `9061520546.dem`）
2. 输入上传口令（见群公告），可勾选「记住」下次自动填
3. 点击选择或把文件拖进上传区；选中后会先查重，已存在会直接提示
4. 分片上传（4MB/片，失败自动重试 3 次），可随时取消
5. 渲染完成后显示比赛卡片，可直接跳到本场明细

口令提示文字在 `cloudbase.json` 的 `upload_hint` 配置；默认只写「口令见群公告」，
不要直接把口令写进公开页面，否则口令就失去作用了。

构建上传服务前必须明确设置 `UPLOAD_CODE` 或填写本地 `upload_code.txt`，不再回退到默认口令。构建前也会核对完整原始数据，避免打包两场验证数据或其他电脑的旧目录。

限制与行为：

- 只接受练习赛（`lobby_type=1`、10 人、时长 > 0）
- 单文件上限 300MB，口令错误直接拒绝
- 解析成功后删除云端录像分片，只保留比赛数据（`state/`，含 SteamID）
- 失败不会写入统计，也不会发布

SteamID 说明：云端 state 和镜像现在都保留 SteamID。早期以脱敏版本入库的
`9064327315`、`9064411460` 缺少 SteamID；统计按昵称合并，结果不受影响。
要补齐这两场，重新上传（勾选「重新解析已存在的比赛」）或把对应 `.dem` 放进
`dem/` 后本地重新解析即可。

服务端代码在 `upload_service/server.js`，镜像由云端构建：

```bash
python build_cloudrun.py --deploy   # 组装 + 提交云端构建部署
```

首次启动时服务会把自己的公网域名写进 `cloudbase.json` 的 `upload_endpoint`，
`make_web.py` 生成页面时注入该地址。

安全说明：`cloudbase.apikey`、上传口令和密钥都在 `cloudrun_build/app/secrets.json`，
只进入私有镜像，不提交 git。若泄露，请重新生成 CloudBase API Key 后重新部署。

## 手动运行（调试用）

```bash
python stats.py          # 汇总统计
python make_web.py       # 生成 docs/index.html
python scan_new.py       # 手动扫描 dem/ 和 Dota 客户端重放目录
python scan_new.py --no-d  # 只扫描 dem/
python check_dem.py      # 检查录像完整性
python reparse_known.py --all-known  # 重解析已有比赛
python make_name_maps.py # 更新中文装备/技能名
python deploy_tcb.py     # 发布到腾讯云（会先自动扫描）
python deploy_ai.py      # 部署/更新 AI 云函数并重新发布
python roll.py "A" ... "J"
```

## 评分口径（统一 S=64 · 三版本可切换）

```
MMR先验底子   = 1000 + (MMR − 3000) / 15（未登记默认按 2000 → 933.3 计算）
胜负拟合(BT)  = 5v5 全局正则逻辑回归（Bradley-Terry，统一 S=64），L2 正则项 λ 拉向各自 MMR先验底子（5v5 每场均势对局提供约 0.01 信息量）
多维表现分    = 复用 rating.py 逐场单局分（去除败方 9.9 封顶差），减去当场同位置均值后场均并按 n/(n+5) 收缩，映射到 1000 + 55 × 收缩均差

版本 1（默认 · 标准均衡 balanced）：S=64, λ=1.20（约 120 场对半），综合分 = 0.75 × 胜负拟合(BT) + 0.25 × 多维表现分
版本 2（对黑实战 inhouse）        ：S=64, λ=0.40（约  40 场对半），综合分 = 0.65 × 胜负拟合(BT) + 0.35 × 多维表现分
版本 3（天梯主导 ladder）         ：S=64, λ=3.00（约 300 场对半），综合分 = 0.90 × 胜负拟合(BT) + 0.10 × 多维表现分
```

网页右上角与 Roll 页可一键切换三套评分口径，数据统计、玩家资料、Roll 分队与 AI 助手同步生效。胜率只展示，不与胜负拟合重复计算。

## 数据统计口径

- 统计表默认按**胜率降序**，点击任意表头可切换排序（再点一次反向）
- **造成英雄伤害** = `m_flHeroDamage`，对敌方英雄造成的伤害，不含小兵/建筑
- **承受英雄伤害** = 战斗日志中敌方英雄对你造成的伤害，不含小兵/建筑
- **伤害/经济**、**承伤/经济** = 对应伤害 ÷ 净资产
- **常用英雄**显示中文名，映射来自 `hero_names_zh.json`
- **MMR** 来自 `mmr.json`；未登记按默认 2000 显示和计算。登记格式：

```json
{
  "玩家名或SteamID": 4500
}
```

新增比赛时先解析重放：

```bash
mantatool\parse.exe "D:\...\replays\905xxxxxxx.dem"
```

然后双击 `一键发布到腾讯云.bat`（或先运行 `python stats.py`）。

## 为什么 `.dem` 不进 git

- 单个重放 30–140 MB，8 场就约 550 MB；100 场会到 8 GB 以上
- git 对二进制文件按完整副本存储，历史会迅速膨胀
- 重放可重新下载，不需要版本化

本仓库只跟踪代码、配置和公开网页。如需长期归档重放，建议单独备份到网盘/对象存储；确需纳入 git 时再改用 Git LFS（并准备支持 LFS 的远端）。

## 隐私与公开内容

即使仓库公开，以下内容也**不会进入 git**：

- `dem/`：比赛重放
- `json/`：解析结果，含 SteamID
- `player_stats.csv`：含 SteamID
- `manta/`：上游解析库
- `aliases.json` / `mmr.json` / `stats.py` 含少量 SteamID（多账号与 MMR 登记用）

公开可读的有三类：

- `docs/index.html`、`docs/data/matches.js`：玩家名、评分、比赛事件和统计，**不含 SteamID**
- `state/match_*.json`：云端解析服务的完整比赛数据，**含 SteamID**（按当前配置不脱敏）
- CloudBase 环境 ID 与公开接口地址

发布脚本会在上传前检查 `matches.js`，发现 SteamID 会终止发布；`state/` 不在该检查范围内。

AI 对话时，当前 10 人的玩家名、评分和统计会发送给 DeepSeek；不会发送 SteamID。DeepSeek Key 只保存在 CloudBase 云函数环境变量中，不进入页面和 git。

## 已知限制

- 样本较少时，评分、英雄胜率及对抗胜率仅供已录入练习赛内参考
- 位置（核心/酱油/全能）按每场补刀排名推断（前 3 核心、后 2 酱油，核心率 40%~60% 为全能），非人工标注
- 玩家名含特殊字符时，脚本支持模糊匹配
