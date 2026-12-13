# FreeHand 吸收分析（零新增 LLM 请求版）

> ✅ 范围：`../FreeHand`（Microsoft FreeHand）为特性源，`../freehand-pi` 为参照；对照对象为本仓库当前 `src/` 代码。本文件是 [`plans/freehand-absorption-analysis.md`](plans/freehand-absorption-analysis.md:1) 的增量筛选，不推翻旧计划，只用“不增加 LLM 请求数量”重新切分剩余候选。
> 结论先行：**P0/P1 已落地的不要重做；剩余可吸收项几乎全部是确定性外围（信号回喂、安全回查、统计、只读 Web、命名连接）。FreeHand 凡是靠“再调一次小模型”实现的功能（自动标题、下一问建议、连接检查），全部拒绝或改用启发式替代。**
> 状态（2026-12-13 第二轮）：已按第 7 节顺序实施并通过测试——Y 组全项（Z-4 类型化 400/422 图片净化重发、Z-5 配对补齐、Z-6 信任文件不覆盖、Z-7 大小写重命名锁定测试、Z-8 doctor 脱敏与磁盘）、Z 组全项（Z-2 目录价格贯通到 meter 行、Z-3 模型切换告知、Z-1 进度提示默认关）、X 组部分（Z-9 `anu stats`、Z-12 斜杠建议与 `/diff`）。经审计已存在、无需新建：Z-10 启发式标题（会话列表首行回退）、Z-11 长回合铃声（`ANU_BELL`）、Z-16 环境策略（`ANU_SHELL_SCRUB` 可经 settings 的 env 项配置）、Z-17 MCP `${VAR}` 展开与长连接。未实施：Z-13 命名连接（需先确认多端点需求）、Z-14 只读 Web 查看器（需单独设计评审）、Z-15 快照跳过（跳大文件会削弱字节级恢复保证，现有 git 基线变更检测已避开忽略文件，不做）、Z-12 的 `/diff all`（现 `/diff` 为最后一回合变更）。G-1 双摘要与 G-2 净化重发按第 4 节口径保留。

## 1. “不增加请求”的计数口径（先定死，否则后面的分类没有意义）

| 层级 | 定义 | 本约束的判定 |
|---|---|---|
| 逻辑请求 | run 内对模型的一次 completion 调用：主循环每轮一次，压缩摘要一次，标题/建议/检查各算一次 | **平均每任务逻辑请求数不得增加**，以 eval 实测为准，不以“有没有新增调用点”为准 |
| 物理重试 | 同一逻辑请求在传输失败、被服务端拒绝后重发 | 不计入逻辑请求，但必须保留次数上限与总等待预算，不得借重试之名新增逻辑轮次 |
| 搭载信号 | 把确定性状态写进下一次主请求的 harness 上下文（如 meter 行） | 次数不变，只增加 token；token 增幅必须进 eval 门槛 |
| 用户触发 | 用户显式输入的命令展开成一条普通消息（如 `/review`） | 该消息本身就是用户发起的一轮，不算“新增后台请求”；但不得自动预生成 |
| 间接增轮 | 某特性使小模型多绕几轮工具调用才完成任务 | 等价于增加请求，必须用 eval 拦截——这正是 FreeHand 单工具极简核心在弱模型上被证伪的机制 |

```mermaid
flowchart TD
    A[FreeHand 特性] --> B{需要新的一次模型调用?}
    B -->|是 且在主流程外| R1[拒绝或改启发式]
    B -->|否| C{只是同一逻辑请求的失败重发?}
    C -->|是| G1[灰区 限次限时 可吸收]
    C -->|否| D{搭载在既有请求上或纯本地?}
    D -->|是| P1[候选吸收 eval 门槛把关]
    D -->|否 会增加 loop 轮数| R2[拒绝]
```

## 2. 已经吸收、不要重复立项（按当前代码核实）

| 项 | 落地证据 | 计数影响 |
|---|---|---|
| 每轮 meter 行：上下文 token/窗口占比、已用时长 | [`turnFacts()`](src/agent/facts.ts:51) 第 65 行 | 搭载信号，零新增 |
| bash 的 `timeout_s` 钳制与可选 `description` | [`src/tools/bash.ts`](src/tools/bash.ts:55) 与钳制逻辑 [`src/tools/bash.ts`](src/tools/bash.ts:76) | 参数随既有工具调用走，零新增 |
| shell 环境变量策略：内置密钥名 + `ANU_SHELL_SCRUB` glob 追加 | [`scrubPatterns()`](src/tools/shell.ts:15)、[`cleanEnv()`](src/tools/shell.ts:29) | 纯本地过滤，零新增（注：现为环境变量配置，未进 settings 文件，见第 3 节 Z-16） |
| 工具结果中间截断 head+tail | [`src/capsule/trim.ts`](src/capsule/trim.ts:10)、会话阶梯裁剪 [`src/agent/session.ts`](src/agent/session.ts:219) | 零新增，且减少 token |
| 压缩防护：不缩减则放弃、工具调用/空/超长摘要被拒、并发改动作废 | [`compact()`](src/agent/compaction.ts:157)、不缩减判定 [`src/agent/compaction.ts`](src/agent/compaction.ts:211) | 沿用既有压缩调用，次数不变 |
| 保留近期原文尾部、覆盖范围声明 | [`src/agent/compaction.ts`](src/agent/compaction.ts:119)、覆盖声明 [`src/agent/compaction.ts`](src/agent/compaction.ts:196) | 零新增，尾部原文减少摘要依赖 |
| 传输重试：指数退避±10%抖动、尊重 Retry-After、独立等待预算、本地拒连限次 | [`RetryWaiter`](src/llm/transport.ts:56)、[`retryAfterMs()`](src/llm/transport.ts:39)，两客户端共用（[`src/llm/client.ts`](src/llm/client.ts:4)、[`src/llm/anthropic.ts`](src/llm/anthropic.ts:4)） | 仅失败时物理重发 |
| ACP 适配 `anu acp`、模型离线目录 `anu models --sync`、`anu gc`、headless `schema: 1` 与退出码 130 | [`src/acp/`](src/acp/acp.ts)、[`modelsCmd()`](src/modes/models-cmd.ts:31)、[`gcCmd()`](src/modes/sessions-cmd.ts:62) | 均为本地/协议层，零新增 |
| skills 一行清单 + `disable-model-invocation`、MCP 惰性发现实验开关 | [`src/resources/skills.ts`](src/resources/skills.ts:13)、[`src/mcp/manager.ts`](src/mcp/manager.ts:24)（默认关，待 A/B） | 减少首请求 token |
| TUI 高度同构：Ctrl+G 编辑输入、Ctrl+X 复制答复、Ctrl+F/R 搜索、steer/followUp 双队列 | [`src/tui/command-defs.ts`](src/tui/command-defs.ts:56) | 纯本地交互，零新增 |

## 3. 剩余可吸收项（零逻辑新增）

按收益排序组内，组间先易后难。每条标注计数类型：`搭载`=只加 token；`本地`=纯本地；`重发`=同一逻辑请求失败重发。

### Z 组：确定性信号搭载到既有请求（先做，改动最小，必须过 eval）

- **Z-1 进度提示搭载版（搭载）**：FreeHand 在“连续 5 次工具调用无文本或 60 秒无更新、每轮至多 3 次”时提醒模型（见 [`../FreeHand/docs/config.md`](../FreeHand/docs/config.md:196)）。吸收形态：不新增任何消息生成方式，只在 [`turnFacts()`](src/agent/facts.ts:51) 达到阈值时追加一行确定性状态（已跑 X 秒、最近 N 轮无文本输出）。默认关，开启后用 eval 验证不增轮。
- **Z-2 已知价格才显示费用（搭载）**：FreeHand 只对价格表已知的模型显示费用，未知宁可不显示（见 [`../FreeHand/docs/usage.md`](../FreeHand/docs/usage.md:354)）。离线目录已落地后，把目录价格合并进 meter 行与 TUI footer；未知模型一行都不显示，避免小模型被错误数字误导。零调用。
- **Z-3 模型切换告知（搭载）**：会话中途切换模型/端点时，在下一轮 harness 上下文写明“模型已切换，推理字段已剥离，历史保持不变”，图片/reasoning 被目标端点拒绝时按 Z-7 净化。纯确定性变换，零调用。

### Y 组：恢复与安全回查（零调用，修的是 FreeHand 用真实故障换来的坑）

- **Z-4 被拒 transcript 回退链（重发）**：服务端因图片/reasoning/结构问题返回 400/422 时，依次剥离图片、剥离 reasoning、回退到 last-good，每步留痕（ledger + 告知模型），每逻辑请求只允许净化重试一次。需回查 [`src/agent/recovery.ts`](src/agent/recovery.ts:1) 是否覆盖 400 类（现状恢复策略以溢出与模型循环为主）。
- **Z-5 中断回合工具配对修复（本地）**：中断后未配对的工具调用补齐结果，保持 transcript 对所有 provider 形态合法；回查悬垂回复截断逻辑是否覆盖 Anthropic 形态（对照 [`../FreeHand/src/freehand/runtime/agent.py`](../FreeHand/src/freehand/runtime/agent.py:975)）。
- **Z-6 配置解析失败不覆盖（本地）**：非法 JSON 报错停机，绝不用默认值覆盖原文件（见 [`../FreeHand/docs/config.md`](../FreeHand/docs/config.md:21)）；回查 [`src/config/settings.ts`](src/config/settings.ts:1) 读写路径。
- **Z-7 大小写重命名 undo + 锁污染恢复（本地）**：大小写不敏感卷上的 case-only rename 恢复、残留锁文件不使 undo 永久失效；对照 [`src/agent/checkpoint.ts`](src/agent/checkpoint.ts:1) 补测试。
- **Z-8 doctor 补两项（本地）**：磁盘用量分项（runs/checkpoints/目录缓存）与代理 URL 凭据脱敏回查，见 [`src/doctor/doctor.ts`](src/doctor/doctor.ts:1)。

### X 组：产品外围（零调用，主要是界面与管理命令）

- **Z-9 `anu stats` 只统计自身（本地）**：汇总本项目 ledger 的 token、轮次、压缩次数、重试次数、失败原因分布。拒绝 FreeHand“顺带读取 Codex/Claude Code 日志”的部分：隐私面不值，本项目数据才是决策依据。
- **Z-10 启发式会话标题（本地）**：首条用户消息截断或首个触碰文件命名，零调用。FreeHand 的 LLM 标题见拒绝清单 R-1。
- **Z-11 长回合通知（本地）**：超过 30 秒的用户回合结束鸣铃/系统通知，接 TUI 既有 notify 通道。纯计时器。
- **Z-12 斜杠命令小件补齐（本地）**：未知 `/xxx` 给最近命令建议（确定性编辑距离）；`/diff` 自上一条消息以来变更（由 checkpoint base 直接算）。`/copy` 已有 Ctrl+X，仅需考虑斜杠别名。`/review`、`/init` 属“用户触发”类：展开一条普通消息，不预生成、不自动跑，不计入新增。
- **Z-13 命名连接（本地）**：同一 model ID 在多个连接（本地 llama.cpp、LlamaForge、托管）各存默认模型与覆写；与已落地的模型目录合并设计，手动值永远优先。
- **Z-14 只读 Web 会话查看器（本地）**：复用既有 HTML 导出生成路径做只读浏览；token 走请求头不走 cookie，图片用短期票据（借鉴 [`../FreeHand/docs/usage.md`](../FreeHand/docs/usage.md:267) 的边界）。不做双工 Web、不做桌面端。
- **Z-15 快照存储优化（本地）**：FreeHand 快照在 git 仓库复用项目自身对象、跳过 `.gitignore` 排除与 1MB 以上大文件、快照与首次模型调用并行（见 [`../FreeHand/docs/usage.md`](../FreeHand/docs/usage.md:332)）。吸收后两者（跳过大文件/可重建目录、并行快照），但不得削弱 parmanu checkpoint 的字节级恢复保证：被跳过项必须与该会话声明一致并留痕。
- **Z-16 环境变量策略进 settings（本地）**：把已落地的 `ANU_SHELL_SCRUB`（[`scrubPatterns()`](src/tools/shell.ts:15)）同时暴露为 settings 项，与权限规则同源同文档。这是补齐已实现功能的配置面，零调用。
- **Z-17 MCP 持久连接与 `${VAR}` 展开（本地）**：长命 stdio 服务器复用连接、env/header 中的 `${NAME}` 每次调用时从环境展开，避免 token 落配置文件；与已落地的惰性开关叠加验证。

## 4. 灰区：已发生或需用户拍板

- **G-1 压缩中途切分双摘要（已落地，但与严格口径有张力）**：当前切分落在进行中回合时，会对历史与回合前缀各发一次摘要（[`src/agent/compaction.ts`](src/agent/compaction.ts:133)）——这是相对单摘要的 +1 逻辑请求，仅在切分场景发生。保留与否需用户确认：保留则接受该场景 +1；严格零增则改单摘要并接受前缀信息串扰。不在本次擅自回退。
- **G-2 同一逻辑请求的净化重试（Z-4）**：失败才发生的物理重发。按第 1 节口径不计入逻辑请求，但会增加失败场景的物理次数；需确认可接受。
- **G-3 `_check` 类连接验证（拒绝默认，只许显式）**：FreeHand `freehand check` 发数次真实小请求（见 [`../FreeHand/docs/usage.md`](../FreeHand/docs/usage.md:16)）。默认拒绝；至多做成用户显式执行的诊断命令且明确告知会发请求，不进入任何自动路径。

## 5. 明确拒绝清单（及计数理由）

| 编号 | 拒绝项 | 理由 |
|---|---|---|
| R-1 | LLM 会话自动标题 | 原文即 “one small call to its own model”（[`../FreeHand/src/freehand/session.py`](../FreeHand/src/freehand/session.py:791)），每会话 +1；用 Z-10 启发式替代 |
| R-2 | 下一问建议 | 每回合经 `SummaryRequest` 再调一次模型（[`../FreeHand/src/freehand/suggestions.py`](../FreeHand/src/freehand/suggestions.py:114)），且不走主对话缓存；与约束直接冲突 |
| R-3 | 单 bash 工具 + 7 行提示 + 模型自编 transcript | 弱模型上官方 harness 反超自家结果（见 [`../FreeHand/docs/usage.md`](../FreeHand/docs/usage.md:47)）；轮数变多即请求数变多，不是“零新增调用点”能掩盖的 |
| R-4 | 人类/模型可编辑 JSON transcript | 零调用但小模型改 JSON 的拒绝-重试链会把失败变成额外物理请求；诉求用只读 `/context` 视图满足 |
| R-5 | WebSocket 流内转向 | 仅特定 Responses API 能力（见 [`../FreeHand/docs/usage.md`](../FreeHand/docs/usage.md:362)），本地 OpenAI 兼容端点不支持 |
| R-6 | ChatGPT 订阅/Copilot 登录、桌面 Electron | 合规、依赖与分发成本，不解决任何请求数问题 |
| R-7 | 跨 harness 日志统计 | 读他人工具日志涉隐私，价值低于 Z-9 只统计自身 |

## 6. 验收门槛（每条动到提示/工具面/信号的项都必须过）

1. **三指标 A/B**：polyglot 9B 现行配置 + held-out 集，对照组/实验组同时报：任务成功率、平均逻辑请求数、平均总 token。逻辑请求数上升即否决（G-1/G-2 除外，按用户确认口径单独报）。
2. **纯本地项**：补失败测试先行（按 [`AGENTS.md`](AGENTS.md:1) 约定），文档同变更更新。
3. **ledger 可见性**：凡新增确定性信号（Z-1/Z-2/Z-3），其触发与数值走既有 ledger 事件，不发明第二套记录。
4. **缓存前缀不破**：一切新信号只进请求级 harness 上下文，稳定前缀不动（沿用旧计划约束，见 [`CONTEXT.md`](CONTEXT.md:31)）。

## 7. 建议顺序（实现模式执行清单）

1. Y 组回查并修复：Z-4 → Z-5 → Z-6 → Z-7 → Z-8（零行为面变更，先把边界补齐）。
2. Z 组搭载信号：Z-2（费用）→ Z-3（切换告知）→ Z-1（进度提示，默认关，A/B 后定默认）。
3. X 组外围：Z-10 → Z-11 → Z-12 → Z-9 → Z-16 → Z-17 → Z-13 → Z-15 → Z-14（Web 查看器最后，需单独设计评审）。
4. 每个小项独立变更，含失败测试与文档同步；触及提示文本的项统一过第 6 节门槛。
