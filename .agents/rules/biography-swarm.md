---
trigger: model_decision
description: "Antigravity /swarm orchestration for batch updating Dota 2 inhouse player biographies (《人物传记》) and calibrated_mmr using the dota-inhouse-biography skill."
---

# Dota 2 《人物传记》Antigravity `/swarm` 批量编排规则

> **适用边界**：本规则仅在 **Antigravity** 环境且用户显式调用 `/swarm`（或明确要求开启蜂群并行）执行**多人/全群《人物传记》与 `calibrated_mmr` 批量更新**时生效。单人随口分析或非 `/swarm` 场景请直接按 `.agents/skills/dota-inhouse-biography/SKILL.md` 单 Agent 执行。

## 1. 角色与模型分工（两段式并发 Review 架构）

拉起 worker 前先用 `swarm(action="models")` 核对当前账号下精确的模型标识，按以下分工分配角色：

| 角色 | 推荐模型 | 工作区 (`workspace`) | 核心职责 |
| :--- | :--- | :--- | :--- |
| **Coordinator**（统筹与落盘） | 当前主会话模型（建议 **Gemini 4 Neon (High)**） | `inherit` | 运行 `probe.py overview` 与增量筛查；切分任务派发给写作与并发事实核查节点；最终汇总校验并统一写入静态 JSON 文件（禁止多 worker 同写仓库文件）。 |
| **Writers**（并行深挖，`bio-worker-1..k`） | **Gemini 4 Hydrogen (High)** | `inherit`（只读查询） | 按 `SKILL.md` 规范调用 `probe.py` 深挖分片内的 1~3 名玩家，将严格合法的 JSON 分片写入 scratch 目录（正文稳健复盘，`biography` 拉满网感与刀圈梗）。 |
| **Fact-Reviewers**（并发事实与护栏审查，`fact-reviewer-1..k`） | **Gemini 4 Hydrogen (High)** | `inherit`（只读审查） | **与各分片一一对应并发执行（随完随审）**：逐场核对 Match ID、数据口径、伪核心误伤（Guardrail #3）、文风（阿拉伯数字、去分片词、网感）与 JSON 契约，直接产出修订后的分片。 |
| **Global Calibrator**（单点轻量全局校准，`mmr-calibrator`） | **Gemini 4 Neon (High)** | `inherit`（只读审查） | **批量更新 ≥ 3 名玩家时启用**：不重读整包长文，只看全群摘要表 + `probe.py overview/peers`，按一以贯之的统一口径（以当前登记分对应的 `BalEq`/`Post800` 为主轴，结合 `IhEq` 与近期状态微调，禁止按历史改分双标）对齐全群 `calibrated_mmr` 梯队。 |

## 2. 执行流程

1. **前置筛查（Coordinator）**
   - 运行 `python .agents/skills/dota-inhouse-biography/scripts/probe.py overview`、`peers --role core`、`peers --role support`。
   - 对照历史落盘数据（若存在）与最新 Match ID，按 `SKILL.md` 的 Guardrails 分类：
     - 有效总场次 `< 10` 场：直接由 Coordinator 输出 `content` / `biography` / `calibrated_mmr` 为 `null`，不派发 worker。
     - 增量更新新增场次 `< 4` 场：保留上一版结果，跳过重算。
     - 其余待更新玩家：按每组 1~3 人切分 `tasks` 列表（如需极致低延迟可按 1 人/组切分），派发并行 `bio-worker`。
2. **并行深挖与撰写（Writers）**
   - 每个 worker 必读 `.agents/skills/dota-inhouse-biography/SKILL.md`，只调用 `probe.py` 获取精确数据，禁止手写临时统计脚本；产出写入独立 scratch 文件。
3. **两段式验收（并发 Fact-Check + 单点 Global Calibration）**
   - **并发事实审查**：每个分片完成后立即交由对应 `fact-reviewer` 并发核验逐场明细、伪核心真伪、数据准确度、阿拉伯数字规范与 JSON 合法性。
   - **单点轻量校准**：全部事实核查完成后，由 `mmr-calibrator` 仅基于全群摘要表与 `overview`/`peers` 统一拍板 `calibrated_mmr`；若某位玩家分数有微调，由 Coordinator 同步更新其 `content` 校准结论与 `calibrated_mmr` 保持完全一致。
4. **统一落盘与收尾（Coordinator）**
   - 合并全部通过验收的条目写入目标静态 JSON（如 `docs/data/biographies.json`），运行脚本校验 JSON 合法性、全部 `id/name` 规范匹配与 Guardrails 断言。
   - 清理已结束的 workers，并向用户汇报更新名单、跳过名单及全群 `calibrated_mmr` 汇总表。
