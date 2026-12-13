# FreeHand 特性吸收分析：哪些值得进入 parmanu，哪些必须拒绝

> ✅ 分析范围：`../FreeHand`（Microsoft FreeHand，Python，本体）为主源，`../freehand-pi`（其在 pi SDK 上的 TS 重表达）为参照；对照对象为本仓库的 [`README.md`](README.md:19)、[`CONTEXT.md`](CONTEXT.md:1) 与 `src/` 实际代码。
> 结论先行：**不要吸收 FreeHand 的核心哲学，要吸收它的外围工程与信号设计。** FreeHand 的极简核心恰好与 parmanu 的定位相反，而它的外围（交互、安全、恢复、模型目录、ACP）有数项低成本高收益、可直接移植的部件。
> 状态（2026-12-13）：用户已确认按本路线执行；P0 第一批六项已落地（meter 行、bash 的 `timeout_s`/`description`、shell 环境策略、compaction 防护、截断回查确认已有实现、auth 目录收紧）。P1 已实施：P1-2 模型目录（离线快照 + `anu models --sync`，手动值优先、本地窗口仍由探测决定）、P1-1 ACP（`anu acp`，权限走既有规则裁决后再问编辑器）、P1-3（`schema: 1` 与退出码表含 130）、P1-4（重试助手：指数退避带抖动、尊重 Retry-After、等待总时长独立预算、本地拒绝最多三次）、P1-6（两条路径的索引本就一行式，本次补 `disable-model-invocation`）、P1-7（`anu gc` 默认只预演、移入回收站）。P1-5 惰性发现已实现为默认关的实验开关（`ANU_MCP_LAZY=1`），待 polyglot 9B + held-out A/B 通过后才考虑默认开启。P2 尚未实施，仍按第 9 节顺序推进。追加筛选（2026-12-13）：P2 与剩余回查项已按“不增加 LLM 请求数量”重新切分，见 [`plans/freehand-absorption-zero-extra-llm.md`](plans/freehand-absorption-zero-extra-llm.md:1)，其中 G-1 压缩双摘要与 G-2 净化重试的计数口径待用户确认。

## 1. 根本判断：两个 harness 的定位正好相反

| 维度 | FreeHand | parmanu |
|---|---|---|
| 目标模型 | 前沿模型（GPT-6-astra、Claude Opus 5.5、Gemini 4 Carbon） | 小型本地模型（Qwen3.5 4B/9B/27B） |
| 系统提示 | 约 200 词、7 行，纯描述、无规则，见 [`../FreeHand/src/freehand/prompt.md`](../FreeHand/src/freehand/prompt.md:1) | 分节组装的长提示：身份、权限、方法、规则、check/finish 纪律，见 [`src/agent/prompt.ts`](src/agent/prompt.ts:60) 与 [`src/agent/fullprompt.ts`](src/agent/fullprompt.ts:275) |
| 工具面 | 恰好 1 个 `bash` 工具，超时由模型自定，见 [`../FreeHand/src/freehand/runtime/agent.py`](../FreeHand/src/freehand/runtime/agent.py:298) | 固定工具集 + 检查工具，模式化选择，见 [`src/agent/schemas.ts`](src/agent/schemas.ts:13) |
| 上下文管理 | 模型自己编辑 [`transcript.json()`](../FreeHand/src/freehand/runtime/agent.py:1002) | harness 自动压缩为交接笔记，见 [`src/agent/compaction.ts`](src/agent/compaction.ts:45) |
| 权限 | 无沙箱、无审批，靠容器/VM 画边界，见 [`../FreeHand/docs/security.md`](../FreeHand/docs/security.md:3) | 四档权限模式 + 破坏性命令审批 + 规则，见 [`README.md`](README.md:142) |
| 子代理/计划/todo | 明文禁止加入，见 [`../FreeHand/AGENTS.md`](../FreeHand/AGENTS.md:46) | subagent、todo、plan 模式均为一等公民，见 [`README.md`](README.md:149) |

关键证据是 FreeHand 自己的结果：弱模型上顺序反转——GPT-6 Sol、Claude Sonnet 5.5、DeepSeek V4.1 Flash 在官方 harness 下得分高于 FreeHand，见 [`../FreeHand/README.md`](../FreeHand/README.md:182)。也就是说 **FreeHand 的极简核心在小模型上已被其作者证明为负收益**。parmanu 的存在理由（9B 模型在 [`README.md`](README.md:19) 的 benchmark 上靠脚手架拿下 41/45）与这条结论完全一致。因此筛选标准只有三条：

1. **小模型适配**：该特性在 9B 级模型上是帮助而非负担（需用 eval A/B 验证，见第 6 节）。
2. **不新增运行时依赖**：遵守 [`AGENTS.md`](AGENTS.md:1) 的硬约束——`bun.lock` 权威、构建自己的部件。
3. **不破坏 parmanu 既有不变量**：提示缓存前缀稳定、harness 上下文只请求不落盘（[`CONTEXT.md`](CONTEXT.md:30)）、会话 v2 增量记录（[`CONTEXT.md`](CONTEXT.md:66)）。

```mermaid
flowchart TD
    A[FreeHand 特性] --> B{parmanu 已有等价物?}
    B -->|有且更强| R1[拒绝 仅摘其 bugfix]
    B -->|部分有| C{缺口在小模型上有收益?}
    B -->|没有| C
    C -->|需 eval A/B| P2[P1/P2 实验后定级]
    C -->|低风险直接收益| P0[P0 吸收]
    C -->|与小模型定位冲突| R2[拒绝]
    P0 --> D[补测试与文档 同一变更]
    P2 --> D
```

## 2. parmanu 已有等价物：不要重造，只审计它漏掉的 bugfix

下表是「FreeHand 有、parmanu 已有更强版本」的部分。结论是**不吸收功能本身**，但 FreeHand 迭代中踩过的坑（其 [`../FreeHand/CHANGELOG.md`](../FreeHand/CHANGELOG.md:9)）值得逐条回查 parmanu 是否有同类问题。

| FreeHand 特性 | parmanu 等价物 | 备注 |
|---|---|---|
| 每轮快照 + `/undo` 三方恢复 | checkpoint + green checkpoint + `/rewind` 与 `/tree` 三方撤销，见 [`CONTEXT.md`](CONTEXT.md:23) | parmanu 的 checkpoint 按 git base 字节级保存，还区分 end checkpoint 与 refused 恢复，强于 FreeHand |
| 会话 fork/branch、resume | `/fork`、`/clone`、`/tree` 分支为独立 session，见 [`README.md`](README.md:104) | FreeHand 的「第二进程打开运行中的会话不许写空 transcript」教训（[#287](../FreeHand/CHANGELOG.md:85)）应回查 [`src/ide/lock.ts`](src/ide/lock.ts:1) 的覆盖面 |
| HTML 导出 | `anu export --html/--jsonl` 与 `/export`、`/import`，见 [`src/cli.ts`](src/cli.ts:365) | 已有 |
| `/doctor` 离线自检 | `doctor()` 检查安装、git、bash、settings、模型服务器、MCP，见 [`src/tui/doctor.ts`](src/tui/doctor.ts:37) | FreeHand 的代理凭据脱敏（[#271](../FreeHand/CHANGELOG.md:60)）需回查 parmanu 是否打印含密码的代理 URL |
| 终端逃逸清洗 | [`src/tui/clean.ts`](src/tui/clean.ts:21) 的 [`clean()`](src/tui/clean.ts:21) 与流式 [`Cleaner`](src/tui/clean.ts:49) | parmanu 已实现 FreeHand 在 [#420](../FreeHand/CHANGELOG.md:17) 才补的安全修复，且处理了跨分片逃逸序列 |
| 运行中转向 follow-up | `steer`/`followUp` 双队列，见 [`src/runtime/chat.ts`](src/runtime/chat.ts:378) 与 [`src/sdk.ts`](src/sdk.ts:67) | FreeHand 的 WebSocket 实时转向依赖 Responses API 专有能力，本地服务器不支持，见拒绝清单 |
| 自动压缩 + 手动聚焦 | [`maybeCompact()`](src/agent/compaction.ts:115) 的 soft/hard 两级 + `/compact [focus]`，见 [`src/runtime/chat.ts`](src/runtime/chat.ts:1078) | parmanu 默认自动压缩且已有交接笔记携带逻辑，强于 FreeHand 的默认关闭 |
| 后台命令 | `bash_background`/`bash_output`/`bash_kill` 工具与 `/bashes`，见 [`src/tools/background.ts`](src/tools/background.ts:108) | 比 FreeHand 的「nohup 到日志文件」更结构化 |
| hooks | Claude Code 兼容 hooks + TS 扩展，见 [`README.md`](README.md:186) | 面更宽 |
| skills/提示模板 | skills + prompt templates + packages + learn，见 [`README.md`](README.md:135) | 唯「一句话清单」细节见 P1-6 |
| MCP 工具注入 | 工具直接进模型工具面、prompt 变命令、@server 资源，见 [`README.md`](README.md:153) | 与 FreeHand 的 bash 桥相反，取舍见 P1-5 |
| headless + JSON 流 | `-p --output-format json/stream-json`、RPC、SDK，见 [`README.md`](README.md:180) | 缺口仅在事件词汇与 schema 版本纪律，见 P1-3 |
| 恢复策略 | thrash、looped episodes、restart-smart、design switch、race，见 [`CONTEXT.md`](CONTEXT.md:35) | parmanu 已有五种小模型专属策略，无需 FreeHand 的任何对应物 |
| eval | [`src/eval/`](src/eval/run.ts:1) + polyglot Docker 对照 | 见第 6 节验证流程 |
| 信任门 | `anu trust` 后才读项目级 [`models.json()`](src/models/registry.ts:13) 与规则 | 与 FreeHand 的文件夹信任同构 |

## 3. P0：低风险、直接收益，建议优先吸收

### P0-1 每轮 meter 补全：给模型看「上下文用了多少、时间花了多少」
- **FreeHand 做法**：每轮后向模型追加一行状态，含轮次、上下文 token 与窗口、输入/缓存/输出 token、费用、已用分钟，见 [`../FreeHand/src/freehand/runtime/agent.py`](../FreeHand/src/freehand/runtime/agent.py:1602) 的 [`status_line()`](../FreeHand/src/freehand/runtime/agent.py:1602)。
- **parmanu 现状**：[`turnFacts()`](src/agent/facts.ts:51) 只给轮次、剩余秒数、check、green checkpoint、触碰文件、失败编辑、todo——有「时间」缺「空间」。请求级 token 记账已存在（[`src/agent/request.ts`](src/agent/request.ts:46) 的 [`requestMetadata()`](src/agent/request.ts:46)），只是没回喂模型。
- **吸收方式**：在 [`turnFacts()`](src/agent/facts.ts:51) 追加一行：`context ~Nk / window ~Mk (P%)` 与已用时长。用上次请求的真实用量而非每轮重算估计，避免成本。小模型不会主动算上下文余量，这行信号直接支撑它「该收尾了/该调用压缩了」的判断。
- **约束**：仍走请求级 harness 上下文追加、不落盘（[`CONTEXT.md`](CONTEXT.md:30)），不触碰稳定前缀，否则破坏提示缓存。
- **验证**：单元测试断言该行出现且数字随用量变化；在 polyglot 9B 配置上跑一轮 A/B 确认不回退。

### P0-2 bash 工具：模型自定超时 + 必填人类可读 description
- **FreeHand 做法**：`bash` 工具参数含 `timeout_s`（模型自定、缺省用配置）与必填 `description`（一句话、主动语态、不复述命令本身），见 [`../FreeHand/src/freehand/runtime/agent.py`](../FreeHand/src/freehand/runtime/agent.py:273) 的 [`tool_specs()`](../FreeHand/src/freehand/runtime/agent.py:273)。
- **parmanu 现状**：[`src/tools/bash.ts`](src/tools/bash.ts:50) 只有 `cmd` 参数，超时是上下文固定的 [`shellTimeoutMs`](src/tools/bash.ts:62)；活动行只能显示命令原文或猜测。
- **吸收方式**：给 [`bashTool`](src/tools/bash.ts:47) 加可选 `timeout_s`（harness 钳制在下限与上限之间并记 ledger）与可选 `description`。对小模型先不强制必填——用 description 优化 TUI 活动行与会话回放可读性，后续用 eval 数据决定是否升级为必填。工具描述中注明后台长任务应走 `bash_background`（已有）。
- **验证**：[`validateArgs()`](src/agent/schemas.ts:43) 已支持类型与必填校验，无需新校验器；补钳制与超限回退测试。

### P0-3 命令环境变量策略通用化
- **FreeHand 做法**：`shell_environment_policy` 可配置继承范围、排除名单、仅包含名单与覆写值，且可一键剔除所有 `*KEY*`/`*SECRET*`/`*TOKEN*` 变量，见 [`../FreeHand/docs/config.md`](../FreeHand/docs/config.md:354)。
- **parmanu 现状**：[`cleanEnv()`](src/tools/shell.ts:11) 硬编码只剔除两个自有变量（[`src/tools/shell.ts`](src/tools/shell.ts:9)）。用户在托管模型场景下把 `OPENAI_API_KEY` 等放入环境时，会随每条命令进入子进程且可能被打印进会话。
- **吸收方式**：把硬编码集合扩为「内置策略 + 设置文件可调」：默认剔除自有密钥变量，设置项支持 `scrub` 正则追加与 `inherit/core/none` 三档。落在 [`src/tools/shell.ts`](src/tools/shell.ts:11) 与 [`src/config/settings.ts`](src/config/settings.ts:1)，与权限规则同源。
- **验证**：测试断言默认剔除、配置追加剔除、`none` 档不带任何环境变量；文档同步 [`docs/permissions.md`](docs/permissions.md:1)。

### P0-4 压缩的防护细节回查（不是新功能，是补齐边界）
FreeHand 的自动压缩有三条 parmanu 未明确声明的防护，见 [`../FreeHand/src/freehand/runtime/agent.py`](../FreeHand/src/freehand/runtime/agent.py:1410) 与 [`../FreeHand/docs/config.md`](../FreeHand/docs/config.md:301)：
1. 摘要不缩减上下文则放弃替换（non-shrinking）；
2. 摘要请求失败/拒绝/含工具调用则保留原文，错误不进模型上下文；
3. 摘要前归档原始 transcript，且压缩期间若模型并发改动了上下文，改动优先、摘要作废。
parmanu 的 [`compact()`](src/agent/compaction.ts:45) 已有工具结果阶梯 shrink（[`src/agent/compaction.ts`](src/agent/compaction.ts:77)）、无笔记时回退旧笔记（[`src/agent/compaction.ts`](src/agent/compaction.ts:97)）、15% 窗口保留整轮（[`src/agent/compaction.ts`](src/agent/compaction.ts:111)）。建议在 `src/agent/compaction.ts` 补第 1 条的明确判定与 ledger 记录，并核对语言服务器报错（overflow）触发压缩后的单次重试上限，避免无笔记降级路径重复消耗。

### P0-5 工具结果中间截断（head+tail）回查
- **FreeHand 做法**：超长工具结果在中间截断，保留首尾，完整文本写文件并告知模型路径，见 [`../FreeHand/src/freehand/runtime/agent.py`](../FreeHand/src/freehand/runtime/agent.py:248) 的 `tool_output_max_chars` 说明。
- **parmanu 现状**：stub 在 [`src/capsule/trim.ts`](src/capsule/trim.ts:1) 有估计与裁剪逻辑，但 bash 输出进模型前是否中间截断需核查 [`src/agent/checks.ts`](src/agent/checks.ts:1) 的调用链。
- **价值**：构建日志的关键错误通常在尾部、命令回显在头部，纯头部截断会把小模型最需要的错误信息切掉。核查后若缺失，改 [`src/tools/shell.ts`](src/tools/shell.ts:54) 的结果组装为 head+tail 截断并落盘完整输出。
- **验证**：构造超长输出断言尾部错误行保留且截断标记可被模型理解。

### P0-6 私密文件与会话目录权限回查
- **FreeHand 做法**：主目录 0700、凭据文件 0600，旧版本开过权限的目录首次使用时收紧，见 [`../FreeHand/CHANGELOG.md`](../FreeHand/CHANGELOG.md:20)（[#412](../FreeHand/CHANGELOG.md:20)）。
- **parmanu 现状**：会话在仓库内 `.anu/runs/<id>/`（[`README.md`](README.md:99)），凭据在 `~/.anu/auth.json`。需回查 auth 文件是否显式 0600、含会话的 runs 目录在共享机器上是否可读。建议在 [`src/config/settings.ts`](src/config/settings.ts:1) 的写入路径加权限断言与首次收紧，成本极低。

## 4. P1：有明确收益，但需要设计或依赖实验结论

### P1-1 ACP 适配（`anu acp`）—— 最大的外部集成增量
- **FreeHand 做法**：[`freehand acp`](case) 走 ACP v1 over stdio：`session/new`、`session/prompt`（流式文本/推理/工具事件）、`session/cancel`、`session/load`（按 ID 重放不重执行）；客户端可注入会话级 MCP 服务器（仅内存、断开即失效、与全局服务器同名冲突则拒绝）；明确不支持权限请求与远程传输，见 [`../FreeHand/docs/acp.md`](../FreeHand/docs/acp.md:81)。
- **parmanu 现状**：已有自有 RPC（[`src/headless/rpc.ts`](src/headless/rpc.ts:74)）与 [`src/sdk.ts`](src/sdk.ts:1)，但无 ACP；Zed、JetBrains 等编辑器无法直接接入。
- **关键改造点（不能照抄）**：FreeHand 公开声明 ACP 客户端的审批 UI 不是安全边界（[`../FreeHand/docs/security.md`](../FreeHand/docs/security.md:33)）。parmanu 应反其道：在 `plan`/`default` 权限模式下把 ACP 权限请求映射到既有权限规则，或直接拒绝执行；这样 ACP 成为 parmanu 权限体系的一个前端，而不是绕过它。
- **接缝**：新建 `src/acp/` 适配层，复用 [`ChatRuntime`](src/runtime/chat.ts:378) 的 steer/cancel 与会话加载，不动 agent loop。
- **验证**：离线子进程测试（假模型 + 假 MCP），对应 FreeHand 的做法（[`../FreeHand/docs/acp.md`](../FreeHand/docs/acp.md:147)）；另测权限映射与会话隔离。

### P1-2 模型目录离线快照（models.dev）
- **FreeHand 做法**：内置一份 models.dev 快照，选模型时离线回填 context window、输出上限、能力与定价；冲突取最小值；手动覆写永远优先；`freehand models --sync` 显式刷新、绝不自动下载，见 [`../FreeHand/docs/config.md`](../FreeHand/docs/config.md:84)。
- **parmanu 现状**：窗口靠 [`src/agent/window.ts`](src/agent/window.ts:51) 探测 llama.cpp `/props`，或 [`src/models/registry.ts`](src/models/registry.ts:13) 的手动 `contextWindow`；未知托管模型回落默认窗口，直接影响压缩预算与请求记账。
- **吸收方式**：在构建期生成一份裁剪版目录（只保留 parmanu 关心的字段），经脚本写入 `src/models/catalog.json` 并随二进制分发；手动 `models.json` 始终优先；`anu models --sync` 显式刷新需用户确认联网。注意体积：FreeHand 的原始目录约 1.4 MB，裁剪后应小一个量级。
- **验证**：目录过期不改变已存手动值；未知模型 ID 仍可直接使用（与 FreeHand 一致）。

### P1-3 headless JSON 事件词汇与 schema 版本纪律
- **FreeHand 做法**：`--json` 每行一个事件，首行带 `schema: 1` 与会话元数据，随后 `model_call`/`text`/`reasoning`/`tool_start`/`tool_end`/`context_edit`/`compaction*`/`retry`/`result`；新字段不升版本、语义变化才升版本；退出码分 0/1/2/130，见 [`../FreeHand/docs/usage.md`](../FreeHand/docs/usage.md:291)。
- **parmanu 现状**：`-p --output-format json/stream-json` 已存在（[`README.md`](README.md:182)），缺口是 `retry` 与 `context_edit` 类事件、显式 schema 版本承诺、退出码语义表。
- **吸收方式**：纯增量对齐，不改现有字段语义；文档在 [`docs/headless.md`](docs/headless.md:1) 固化版本纪律。

### P1-4 传输层重试策略补强
- **FreeHand 做法**：指数退避 ±10% 抖动、尊重 `Retry-After`、等待总时长可设上限（与轮次预算分离）、远端连不上默认无限重试但本地拒连只试三次、流式失败的半截文本整块丢弃再重试、最终错误保留服务端细节，见 [`../FreeHand/docs/config.md`](../FreeHand/docs/config.md:170)。
- **parmanu 现状**：[`src/llm/errors.ts`](src/llm/errors.ts:2) 已分类 overflow/rate-limit，恢复策略偏向模型循环而非传输。需回查 [`src/llm/transport.ts`](src/llm/transport.ts:1) 与 [`src/llm/client.ts`](src/llm/client.ts:72) 的重试实现 against 上述清单。
- **吸收优先级**：本地 refused 只试三次（避免用户改配置时空转）与「重试等待预算独立于 turn 预算」两条最适合 parmanu 的本地服务器场景。

### P1-5 MCP 工具面惰性发现（借鉴原则，不借鉴形态）
- **FreeHand 做法**：MCP 工具永不进模型工具面，模型用 bash 调 `freehand mcp tools/call` 按需发现，见 [`../FreeHand/docs/usage.md`](../FreeHand/docs/usage.md:154)。其论据是省 token——不预先描述就不用付上下文。
- **parmanu 现状**：MCP 工具直接注入工具面（[`README.md`](README.md:155)）。对小上下文小模型，一个大 MCP 服务器的全部 schema 可能吃掉可观窗口。
- **吸收方式（形态相反、原则相同）**：不学 bash 调用（小模型拼 JSON 调 CLI 的成功率明显更差），改为「工具面只放一个 MCP 发现工具，内部按服务器列出/取单个 schema 后再暴露」，或按服务器分组的惰性展开。必须用 eval A/B 决定默认形态，这是技能性变更里风险最高的一项。
- **验证**：构造多 MCP 服务器场景测首请求 token 与任务成功率双指标。

### P1-6 skills 一句话清单 + 按需读取
- **FreeHand 做法**：模型只看到每个 skill 的 name、description、path 一行，需要时自己读文件；`disable-model-invocation: true` 的 skill 不向模型列出、仅保留为斜杠命令，见 [`../FreeHand/docs/usage.md`](../FreeHand/docs/usage.md:128) 与 [`../FreeHand/CHANGELOG.md`](../FreeHand/CHANGELOG.md:102)。
- **parmanu 现状**：[`src/context/files.ts`](src/context/files.ts:1) 有 `loadSkills` 与按关键词选取的逻辑，聊天模式的注入粒度需核查。若小模型对每个 skill 都被灌全文，窗口浪费显著。
- **吸收方式**：统一为「一行清单 + 模型用 read 工具按需读取全文 + 斜杠直达」，`disable-model-invocation` 标志直接采纳。

### P1-7 存储回收（gc）
- **FreeHand 做法**：`freehand gc [--days N] [--dry-run]` 回收主目录空间，保留 trash 中可恢复项、尊重缺失项目目录的保留期，见 [`../FreeHand/docs/usage.md`](../FreeHand/docs/usage.md:27) 与 [`../FreeHand/CHANGELOG.md`](../FreeHand/CHANGELOG.md:148)。
- **parmanu 现状**：`.anu/runs/` 里 checkpoint 按字节存整文件内容（[`CONTEXT.md`](CONTEXT.md:23)），长期使用仓库内会持续膨胀（仓库内存储而非主目录是 parmanu 的不同取舍，gc 必须更克制）。
- **吸收方式**：只读预演的 `anu gc --dry-run` 先行，删除对象限于过期 runs/checkpoints，回收站语义与既有 `rm` 一致。

## 5. P2：战略级或锦上添花，先做 spike 再定级

| 候选 | 说明 | 前置条件 |
|---|---|---|
| Web 界面（只读会话查看器） | FreeHand 有完整 web + Electron 桌面端，token 走请求头不走 cookie、图片用短期只读票据，见 [`../FreeHand/docs/usage.md`](../FreeHand/docs/usage.md:267)。parmanu 目前只有 TUI + 静态导出页 | 先评估「只读查看器复用导出 HTML」而非全双工 web；桌面端涉及签名公证，近期不做 |
| 命名连接（同名模型多端点） | FreeHand 的 connections 允许同 model ID 在多个连接各存默认模型/覆写/自有列表，见 [`../FreeHand/docs/config.md`](../FreeHand/docs/config.md:49)。parmanu 是单默认 `[baseUrl](src/config/settings.ts:1)` 模型 | 与 P1-2 目录合并设计；多服务器用户（llama.cpp + LlamaForge + 托管）受益面待确认 |
| 进度更新（opt-in） | FreeHand 默认开：首个工具前一句话、连续 5 次无文本或 60 秒无更新时提醒、每轮至多 3 次，见 [`../FreeHand/docs/config.md`](../FreeHand/docs/config.md:196) | 对小模型应反转为默认关；与 P0-2 的 description 复用同一信号 |
| 网关模型名路由与跨格式切换 | 按模型名含 `claude-`/`gemini-` 分流 API、切换时转换 transcript 并告知模型、剥离 reasoning，见 [`../FreeHand/docs/gateway.md`](../FreeHand/docs/gateway.md:11) | parmanu 内部统一 `Message[]` 表示，转换近乎免费；只需吸收「切换时告知模型 + 学习/推理剥离」这一条 |
| 跨 harness 用量统计 | `freehand stats` 汇总 Codex/Claude Code 本地日志对比，见 [`../FreeHand/src/freehand/stats.py`](../FreeHand/src/freehand/stats.py:103) | 读他人工具日志涉隐私，核心价值低；可只做 parmanu 自身 ledger 的 `anu stats` |
| 会话自动标题/长回合通知 | 小额调用自动命名会话、超 30 秒回合鸣铃/系统通知，见 [`../FreeHand/docs/config.md`](../FreeHand/docs/config.md:377) | 自动标题可用启发式（首行）零成本实现；通知接 [`src/tui/dialog.ts`](src/tui/dialog.ts:153) 既有 notify |
| 命令与会话体验小件 | `/copy` 复制回复、`/review` 审未提交改动、`/diff` 自上条消息以来变更、斜杠误输入给最近命令建议，见 [`../FreeHand/docs/usage.md`](../FreeHand/docs/usage.md:90) | 先盘点 [`src/tui/commands.ts`](src/tui/commands.ts:49) 现有命令，缺失项逐个小步补 |
| 无项目工作区 | 无仓库时在主目录开持久工作区会话，见 [`../FreeHand/docs/usage.md`](../FreeHand/docs/usage.md:188) | 与 parmanu「在项目目录工作」的前提冲突，仅当出现明确需求再议 |

## 6. 明确拒绝清单（及理由）

| 拒绝项 | 理由 |
|---|---|
| 砍提示/砍工具/无权限/无计划模式/无子代理/无自动压缩 | 与小模型定位直接冲突；FreeHand 自己的弱模型数据已经证伪，见 [`../FreeHand/README.md`](../FreeHand/README.md:182) |
| 模型直接编辑 JSON 形式的会话文件 | 小模型改 JSON 的错误率与 API 拒绝回退成本过高；parmanu 会话是 v2 增量记录（[`CONTEXT.md`](CONTEXT.md:66)），也不是模型面表示。对应的人类编辑诉求用 `/context` 只读视图 + 既有 rebase 记录满足即可 |
| 无沙箱默认（命令裸奔） | parmanu 的权限模式与破坏性审批是差异化安全面，不应为对齐 FreeHand 而拆除 |
| ChatGPT 订阅登录、Copilot SDK 登录 | 订阅转 API 的合规风险 + 新增 SDK 依赖违反 [`AGENTS.md`](AGENTS.md:1) 约束；parmanu 已有 Bedrock/Azure（[`docs/cloud.md`](docs/cloud.md:1)）等托管接入 |
| 桌面 Electron 应用（近期） | 签名/公证/更新分发成本与 Bun 单二进制发行策略冲突；先做只读 web 查看器验证需求 |
| 下一问句建议（next-question） | 每轮额外一次推理、本地小模型建议质量低、且明确不走主对话缓存，见 [`../FreeHand/docs/config.md`](../FreeHand/docs/config.md:229) |
| WebSocket 流内转向 | 仅 Responses API 专有能力，本地 OpenAI 兼容服务器不支持（[`../FreeHand/docs/usage.md`](../FreeHand/docs/usage.md:362)） |
| 把 MCP 改成纯 bash 调用 | 对前沿模型成立、对小模型是能力倒退；只吸收其惰性发现原则（P1-5） |
| 运行时代码复制进任务容器（Python 方案本身） | parmanu 的 `ANU_EXEC` 前缀机制（[`src/tools/shell.ts`](src/tools/shell.ts:21)）已实现等价能力，无需再学 |

## 7. 从 FreeHand 的 bugfix 里回查 parmanu（第 2 节的行动清单）

这些不是功能，是 FreeHand 用真实用户问题换来的教训，在 parmanu 应做针对性核查：

1. **并行工具调用结果合并方式**：Anthropic 兼容端点要求多路结果同消息返回，否则后续请求 400 且「卡死后升级可恢复」，见 [`../FreeHand/CHANGELOG.md`](../FreeHand/CHANGELOG.md:82)（[#298](../FreeHand/CHANGELOG.md:82)）。回查 [`src/llm/anthropic.ts`](src/llm/anthropic.ts:71) 的序列化。
2. **工具结果以字符串发送**：部分网关要求字符串内容而非结构化块，见 [`../FreeHand/CHANGELOG.md`](../FreeHand/CHANGELOG.md:152)（[#99](../FreeHand/CHANGELOG.md:152)）。回查 OpenAI 兼容客户端。
3. **被拒编辑的回退链**：API 拒绝编辑后的 transcript（400/422）→ 回退到 last-good；图片被拒 → 剥离全部图片并告知模型；reasoning 被拒 → 剥离并告知，见 [`../FreeHand/src/freehand/runtime/agent.py`](../FreeHand/src/freehand/runtime/agent.py:1752)。parmanu 在导入会话、切换模型、跨端点续跑时应有同类「净化后重试一次并留痕」逻辑，核查 [`src/agent/recovery.ts`](src/agent/recovery.ts:1) 是否覆盖 400 类错误（目前恢复策略主要处理溢出与模型循环）。
4. **快照锁污染恢复**：残留 `index.lock` 不应让 undo 对整个会话失效，见 [`../FreeHand/CHANGELOG.md`](../FreeHand/CHANGELOG.md:35)（[#439](../FreeHand/CHANGELOG.md:35)）。回查 parmanu 的 checkpoint 写入失败是否会永久降级。
5. **大小写重命名在大小写不敏感卷上的 undo**，见 [`../FreeHand/CHANGELOG.md`](../FreeHand/CHANGELOG.md:32)（[#425](../FreeHand/CHANGELOG.md:32)）。parmanu 在 Windows/macOS 上必然遇到，对照 [`src/agent/checkpoint.ts`](src/agent/checkpoint.ts:1) 的恢复逻辑补 case-only rename 测试。
6. **被中断回合的工具配对修复**：中断后未配对的工具调用要补齐结果保持 transcript 合法，见 [`../FreeHand/src/freehand/runtime/agent.py`](../FreeHand/src/freehand/runtime/agent.py:975)。回查 parmanu 的 `truncate` 悬垂回复处理（[`CONTEXT.md`](CONTEXT.md:17)）是否覆盖全部 provider 形态。
7. **配置解析失败不覆盖文件**：非法 JSON 报错并停机，绝不用默认值覆盖原文件，见 [`../FreeHand/docs/config.md`](../FreeHand/docs/config.md:21)。回查 [`src/config/settings.ts`](src/config/settings.ts:1) 的读写路径。

## 8. 关于 `../freehand-pi` 的一句话

`../freehand-pi` 是 FreeHand 在 pi SDK 上的 TS 重表达，已移植提示词、单工具契约、每轮状态行、skills/MCP bash 桥、rewind 等（[`../freehand-pi/README.md`](../freehand-pi/README.md:12)），未移植可编辑 transcript、web/桌面/ACP 与快照对象存储。它对 parmanu 的价值不在代码（引入 pi 依赖违反约束），在两份设计文档：[`../freehand-pi/docs/divergences.md`](../freehand-pi/docs/divergences.md:1) 记录了每一处与原版的刻意差异，[`../freehand-pi/docs/s6-editable-transcript.md`](../freehand-pi/docs/s6-editable-transcript.md:1) 是可编辑 transcript 的可行性设计——若日后重议该特性，先读这两份。

## 9. 建议的吸收顺序（路线图）

```mermaid
flowchart LR
    S1[P0-1 meter 补全] --> S2[P0-2 bash 超时与描述]
    S2 --> S3[P0-3 环境策略]
    S3 --> S4[P0-4 与 P0-5 边界回查]
    S4 --> S5[P0-6 权限回查]
    S5 --> S6[P1-2 模型目录]
    S6 --> S7[P1-1 ACP]
    S7 --> S8[P1-3 与 P1-4]
    S8 --> S9[P1-5 与 P1-6 实验]
    S9 --> S10[P1-7 gc 与 P2]
```

- **第一批（P0）**：相互独立、可并行；每项一个小变更，含失败测试先行与文档同步（[`AGENTS.md`](AGENTS.md:1) 的硬性要求）。
- **eval 门槛**：凡触及提示文本、工具面或 skills 注入粒度的变更（P0-1、P0-2、P1-5、P1-6 及进度更新），必须在 polyglot 9B 现行配置与 held-out 集上做 A/B，分数不回退才合入——这是 parmanu 既有的验证资产，FreeHand 没有同等规模的弱模型对照，应放大使用。
- **第二批（P1）**：P1-2 目录与 P1-1 ACP 是两个独立子项目，各自需要先出设计再动代码；P1-3/P1-4 是增量对齐，穿插进行。
- **第三批（P2）**：web 查看器、命名连接、统计等先做需求 spike，有真实用户信号再立项。

## 10. 需要你拍板的问题

1. 吸收范围确认：是否同意「核心哲学拒绝、外围与信号吸收」这条总路线？
2. P0-2 的 bash `description` 字段：先做可选（建议），还是直接必填并用 eval 一次性验证？
3. ACP（P1-1）是否进入近期路线，还是先把 P1-2 的模型目录做完再议？
4. Web 界面：是否连只读查看器 spike 一起推后，还是你已有明确用户需求？
