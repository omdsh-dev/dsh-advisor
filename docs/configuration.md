# 配置指南（advisor entry config）

`dsh-advisor` 的配置就是**插件自己 entry 的 config**——profile 补丁层（如 `profiles/web/cordis.patch.yml`）里 `id: advisor` 那一行的 `config` 字段。dsh ≥ 0.1.7-rc.1 起全部十二个字段都声明为 schema-volatile 的 **live 字段**：Loader 把编辑提交进运行中 fiber 的引用，**无需重挂载**（旧的全局 `$DSH_HOME/settings.yaml` user layer 已移除——dsh 首次启动时把该文件导入活跃 profile 并改名 `.imported`；`src/settings.ts` 的 bridge 读取的正是 entry config 的 live 引用）。三个并行的编辑路径读写同一份存储：

1. **插件行 config** —— 上面的补丁层字段本体，配置就存放在这里（`src/config.ts` 的 `Config` schema 即该 entry 的 Loader schema）。
2. **web「插件」页 —— dsh-advisor 组合包自己页面上的 Advisor 卡片**（bundle key `dsh-advisor`，经 `plugins.bundle.config` keyed slot 注册）—— 卡片把编辑结果写进**同一份 entry config**（经 `settings.update('advisor', …)` → config editor → Loader 落盘到 profile 补丁层）；保存后运行中的会话立即生效，无需重启（运行时 live 读取 entry 引用，见 [live 重应用](#live-重应用)）。
3. **dsh-tui `/settings` 屏幕**（dsh-tui ≥ v0.8.0，随 v0.8.0+ 组合包的 `dsh-tui-settings-sections` 行提供；旧版 dsh-tui 干净地 no-op）—— `/settings` 里的 **Advisor** 分节编辑同样的八个键（`modelMode` / `provider` / `model` / `immuneTurns` / `maxDeltaMessages` / `proseFallback` / `defaultEnabled` / `reasoningEffort`，各带中英文标签与提示；`modelMode` 默认 `auxiliary`（官方辅助模型）；`provider` / `model` / `reasoningEffort` 仅自定义模型生效；`reasoningEffort` 留空 = 自动——所选模型声明的最小思考档位，档位 id 由该模型 adapter 声明）。编辑先暂存，保存时经 revision 栅栏保护的 `settings.mutate` 写入同一份 entry config，live 重应用、无需重启。`systemPrompt` 不是 TUI 字段（TUI text 控件为单行；多行 prompt 会被截断）——经 web 卡片或 profile 补丁层编辑；仅 web 可用的 `nextPrompt` 同样不在 TUI 分节中。

三条路径对等（web 卡片、TUI `/settings`、profile 补丁层读写同一组键、同一份 entry config）。**保存行为差异（如实记录）**：web 卡片只在 `modelMode: custom` 时要求 `provider`/`model` 非空并**阻止保存**（辅助模型模式不需要 pair）；TUI seam 没有跨字段校验（上游行为），一次自定义模式保存可能把空 `provider`/`model` 写入——S4 显式模型门禁（spec §5.2）会把该配置解析为 disabled-with-reason，可见于 `/advisor status` 与 `/advisor config`（见 [模型来源与显式模型门禁](#模型来源与显式模型门禁s4)）。因此**完全清除已存储的 pair 无法从 web 卡片完成**（清空会标记未保存但保存被门禁拒绝）——走 TUI `/settings` 保存空值，或直接编辑 profile 补丁层；切换 `modelMode: auxiliary` 会保留已存 pair 但不再使用它。

> **破坏性变更（2026-09-26）：`enabled` 配置键已移除。** 宿主 UI 中插件行的启用/停用开关就是总开关——插件行在运行即启用，无需任何配置键。存量 profile 若仍携带 `enabled:` 行**继续正常工作**：该行会被**静默忽略**（接受但剥离，永不读取、永不回写——2026-09-27 裁决，无需手工删除）；该键已废弃，写入路径不再持久化它。

卡片对配置的读写**只**走官方 `GatewayService` RPC 通道：`/api/advisor/get` + `/api/advisor/set`（`src/gateway.ts` 的 `AdvisorConfigGateway`，由宿主 typertGateway 认领，与 dsh 内建 `goals` 服务同一机制）。该通道不受 settings 暴露白名单门控；进程内写入（`settings.update`，`ns` 即 profile entry id `advisor`——bundle 行 id，`cordis.patch.yml`）经 config editor 落入 Loader，由 Loader 提交 volatile 字段并派发 `loader/volatile-update`。没有 config editor 的组合（headless/集成环境）里 `get` 仍读 entry、`set` 干净报错（KD-G5）。**插件不做任何宿主补丁**。

第三个控制面 `/advisor` 指令是**会话级且临时**的（翻转的是按会话的启用 override、并可按会话钉住评审模型，从不修改持久化配置）——见 [消费者契约](consumer-api.md#advisor-指令面)、[会话级评审模型覆盖](#会话级评审模型覆盖运行时临时) 与 [用法](../README.zh.md#用法)。

## 配置字段

字段契约定义在 `src/config.ts`（`AdvisorConfig` 接口 + `Config` Loader schema）。`Config` 是 schemastery schema，由 cordis Loader 用来校验插件行并施加默认值与类型/边界（整数 ≥ 0）。

| 键 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `modelMode` | `'auxiliary' \| 'custom'`（可选） | 缺省时推断：有持久化 `provider`/`model` 键 → `custom`，都没有 → `auxiliary` | 模型来源：`auxiliary` = 官方 DSH 辅助模型（默认，每次调用由官方 `auxiliary-model` 服务解析路由与思考权重）；`custom` = 使用显式 `provider` + `model`。切到 `auxiliary` 保留已存 pair 供切回。 |
| `provider` | string（可选） | 未设置 | 供应商路由。**仅 `modelMode: custom` 时必填（非空）** —— 见 [模型来源与显式模型门禁](#模型来源与显式模型门禁s4)。 |
| `model` | string（可选） | 未设置 | 模型 id。**仅 `modelMode: custom` 时必填（非空）** —— 见 [模型来源与显式模型门禁](#模型来源与显式模型门禁s4)。 |
| `systemPrompt` | string | `""` | 覆盖内置评审 prompt（严重度定义 + JSON-frame 输出契约，`src/prompts.ts` `DEFAULT_ADVISOR_SYSTEM_PROMPT`）。`""` = 用内置。 |
| `immuneTurns` | number（整数 ≥ 0） | `3` | 冷却步数：实际 steer 过一次 concern/blocker 后，接下来 N 个完成的 stepped 主 turn 必须走完，另一条打断性 note 才可再次 steer；窗口内的 note 降级为 inject。 |
| `maxDeltaMessages` | number（整数 ≥ 0） | `60` | 有界的 advisor 输入窗口。超过 N 的 delta 以 `… <earlier messages omitted>` 标记截断；`0` = 无上限。 |
| `proseFallback` | boolean | `false` | Opt-in 散文容错（issue #102）：开启后，未产出有效 note（无可解析 JSON 帧，或帧的 note 为空/非法）但正文非空的回复经清理（trim → 剥外围 markdown 围栏 → `noteMaxChars` 截断，默认 768 码点）作为 `severity: 'nit'` 的 note 走正常 guard/投递管线。可用的帧 note 始终优先；默认关闭时同样回复仍被丢弃。 |
| `nextPrompt` | boolean | `true` | 下一提示预测开关（plan dsh-advisor-next-prompt-n12）：每个完成的 turn 后预测用户可能的下一提示，作为 composer 下方提示条显示。**仅 web 配置面**（web 卡片可编辑；`/advisor config` 回读与 TUI 分节不包含该键）。 |
| `nextPromptMaxChars` | number（整数 50–2000） | `120` | 存储的下一提示建议的字数上限（**码点**计数，GitHub issue #155）：**正整数，没有"无上限"档**——可以缩短或适度放宽，但不能取消上限。截断落在词边界并追加 `…` 标记（标记计入上限）；同一快照同时喂给该次预测的 prompt 预算（系统提示追加「Keep the reply within N characters」）与塑形步骤，一次预测内不会混用两个上限。该键**不**进 runtime 签名——每次预测实时读取。**仅 web 配置面**（web 卡片可编辑；`/advisor config` 回读，TUI 分节不含）。 |
| `noteMaxChars` | number（整数 128–4096） | `768` | 投递的 advisor 建议消息的字数上限（码点，GitHub issue #155）：**正整数，没有"无上限"档**——它是 `maxTokens` 移除后唯一剩下的输出边界，因此下限 128、上限 4096（约默认值的 5 倍）；`proseFallback` 的行文兜底共用同一上限。它是运行期**构造**常量，因此进 runtime 签名——修改会重建会话 runtime（与 `proseFallback` 同一路径）。 |
| `defaultEnabled` | boolean | `true` | 新会话默认开关（GitHub issue #124）：默认 `true` 时，没有显式会话 override 的会话在模式门禁通过后即开启（与旧行为逐字节一致）。设为 `false` 时，这类会话解析为 **disabled-by-default**（带 `disabled by default — enable it for this session with /advisor on` 原因），直到 `/advisor on` 写入该会话的显式 override。自定义模式下 S4 显式模型门禁仍然优先——缺 `provider`/`model` 时依旧报告门禁原因，辅助模型模式不受 pair 门禁限制；`/advisor model set|auxiliary|reset` 从不改变该开关。 |
| `reasoningEffort` | string（可选） | 未设置 | **仅自定义模型**：思考权重（reasoning effort）档位 id——取值是**所选模型 adapter 声明**的档位（2026-10-18 新增；spec §5.1）。**未设置或为空 = 自动**：运行时发送该模型声明的**最小**档位（`efforts[0]`，dsh-llm 按由小到大排序）；模型未声明任何推理元数据时该项整体不发送（不会用 `'off'` 硬编码兜底）。非空值裁剪后须与某个已声明档位精确匹配；未声明的 id（如换模型后的残留）回退到最小已声明档位，且**每个 runtime 只警告一次**——未声明的 id **绝不**发送（宿主会以 `UNSUPPORTED_REASONING_EFFORT` 拒绝）。官方辅助模型模式下思考权重由官方共享辅助模型 / `auxiliary-model-advisor` 任务设置解析。 |

> 默认值即 `Config` schema 的默认值（`z.string().default('')`、`z.number().step(1).min(0).default(3)` / `.default(60)`、`z.boolean().default(false)` 与 `z.boolean().default(true)`，`src/config.ts`）：`proseFallback` 默认 `false`，`nextPrompt` 与 `defaultEnabled` 默认 `true`。`modelMode` 在 schema 上没有默认值（`z.union(['auxiliary', 'custom']).volatile()`），缺省时由 `resolveAdvisorConfig` 推断（存在持久化 `provider`/`model` 键 → `custom`，否则 `auxiliary`）；`provider` / `model` 保持可选是为了让配置能通过 Loader 校验、再由解析器按模式决定是否 disabled-with-reason（而不是加载失败）。`enabled` 键已移除（2026-09-26）——宿主 UI 的插件行开关即总开关；存储值中残留的 `enabled:` 会被静默忽略（2026-09-27 裁决：接受但剥离，永不读取、永不回写）。**`maxTokens` 键已移除（2026-10-18 用户裁决）**：模型侧 token 预算整体取消——OpenAI 兼容 API 上 `max_tokens` 把 reasoning 与正文一并计入，思考型模型会间歇性把预算耗尽、正文为空（空回复 → `EMPTY_RESPONSE` → 被误判 transient → 静默丢 delta）。advisor 调用现在**不发送** `maxTokens`（adapter/模型默认生效）；存量 profile 里的 `maxTokens:` 行与 `enabled:` 同样被静默忽略。输出上限由抽取侧 `noteMaxChars`（默认 768 码点，可配置，范围 128–4096）承担，延迟由 60s 调用 deadline 承担。`proseFallback` 为 2026-09-29 新增（issue #102）。`reasoningEffort`（2026-10-18）同样**没有** schema 默认值——`z.string().volatile()`，缺省/空即自动（见上表），仅在自定义模式生效。`defaultEnabled` 为 2026-10-21 新增（GitHub issue #124）——新键，不在 `LEGACY_KEYS` 中，近似拼写（如 `defaultEnableds`）按未知键严格拒绝。`modelMode` 为 2026-12-29 新增——新键，不在 `LEGACY_KEYS` 中。

### 示例 YAML

```yaml
# profiles/web/cordis.patch.yml — profile 的 user patch layer
- id: advisor
  config:
    modelMode: auxiliary        # 可选；默认 auxiliary = 官方辅助模型；custom = 显式 provider + model
    provider: deepseek-official # 仅自定义模型：modelMode 为 custom 时必填（非空）
    model: deepseek-flash       # 仅自定义模型：modelMode 为 custom 时必填（非空）
    systemPrompt: ""            # 可选；"" = 内置评审 prompt
    immuneTurns: 3              # 整数 ≥ 0，默认 3 —— 打断性送达后的冷却步数
    maxDeltaMessages: 60        # 整数 ≥ 0，默认 60 —— delta 窗口；0 = 无上限
    proseFallback: false        # 布尔，默认 false —— 无有效 note（含帧 note 为空/非法）时将散文回复作为 nit note 投递（opt-in）
    nextPrompt: true            # 布尔，默认 true —— 下一提示预测（仅 web 卡片）
    nextPromptMaxChars: 120     # 整数 50–2000，默认 120 —— 建议消息上限（码点，仅 web 卡片）
    noteMaxChars: 768           # 整数 128–4096，默认 768 —— 投递的 advisor 建议字数上限（码点）
    defaultEnabled: true        # 布尔，默认 true —— 新会话默认开启；false = 按会话手动启用（/advisor on）
    reasoningEffort: ""         # 可选，仅自定义模型；"" = 自动（所选模型声明的最小档位）；值 = 该模型声明的档位 id
```

## 模型来源与显式模型门禁（S4）

`modelMode` 决定评审模型来源。**`auxiliary`（默认）** 沿用官方 DSH 辅助模型：advisor 通过 `AuxiliaryModel.bindSlot` 声明任务 `advisor`（默认 `auxiliary`、继承共享思考权重；`cordis.patch.yml` 同时提供 `auxiliary-model-advisor` 偏好行），每次调用时调用 `slot.resolve(primary, signal)` 并在 `llm.prepareCall` 中应用 `configure`——自动候选（默认 `deepseek-account/deepseek-flash` → `deepseek-official/deepseek-flash`）全部未命中时回退到当前会话的主模型；没有 `auxiliary-model` 服务的组合也回退到主模型。解析失败按 `AUXILIARY_MODEL_UNAVAILABLE` 处理（终止该会话 advisor 并报告原因）。模式不要求 `provider`/`model`。

**`custom`** 模式下 `provider` 或 `model` **缺失或为空（含全空白字符串）** 时，`resolveAdvisorConfig`（`src/config.ts`）把配置解析为 **disabled-with-reason**：`enabled: false` + `disabledReason`，**绝不发起任何模型调用**（硬门禁，不是警告）；两者齐全时解析为 `enabled: true`（post-gate 标志——不是配置键）。这是所有路径的 SSOT：

- 运行时每次读取都经过该解析器（`src/index.ts` `safeResolved` / `safeEffective`），因此配置编辑也永远无法绕过门禁发起模型调用；门禁在会话解析**之后**作用于有效路由（见 [会话级评审模型覆盖](#会话级评审模型覆盖运行时临时)）——全局缺 pair 可由完整会话对满足，非法全局配置不可绕过；
- `/advisor status` 与 `/advisor on` 的回复在门禁阻挡时展示原因（`src/commands.ts`）；
- Settings 卡片仅在自定义模式下于必填字段为空时阻止保存（TUI `/settings` seam 无此跨字段校验——保存行为差异见文档开头），但宿主侧硬门禁始终是最后防线。

**未知键严格拒绝**：`resolveAdvisorConfig` 显式拒绝未知键（`CONFIG_KEYS` 白名单，`src/config.ts`）与非对象输入；插件行加载时未知键抛错、拒绝该行（`src/index.ts` 构造期读取仍用抛错版 `resolved()`）。entry config 若携带解析器拒绝的值（如经非严格 schemastery object merge 混入的未知键），live 读取会解析为 disabled-with-reason 携带错误信息 —— 永不 wedge 热路径、永不启动模型调用（`src/index.ts` `safeFallback`；`src/gateway.ts` `readConfig` 同样包含该 containment）。

## 会话级评审模型覆盖（运行时，临时）

除上表十二个**持久化的全局默认值**键外，插件还支持一个**运行时、内存态、按会话**的评审模型覆盖：自定义对 `{ modelSource?: 'custom', provider, model, reasoningEffort? }`（`reasoningEffort` 可选，缺省 = 继承全局 `reasoningEffort`）或 `{ modelSource: 'auxiliary' }`。它**绝不**写入 entry config、绝不持久化（持久化 schema 冻结在上述十二键），由 `/advisor model` 指令面驱动：

| 指令 | 行为 |
|---|---|
| `/advisor model` | 显示有效评审模型（`provider/model` 或 `official auxiliary model`（解析后追加 `Resolved: provider/model`））、来源（`session` 覆盖或 `global` 默认）与生存期说明；会话钉住了 effort 时追加一行 `Effort: <id> (session pin — cleared by /advisor model reset)`（继承全局的会话不打印该行） |
| `/advisor model set <provider>/<model>[:<effort>]` | 仅为**发起调用的会话**钉住模型，可选同时钉住思考权重。**单个 token**：第一个 `/` 分隔 provider 与 model；**最后一个** `:` 一律是 effort 分隔符——因此含 `:` 的 model id 只有带上显式 `:<effort>` 后缀才能表达（如 `p/m:chat:high`）；`:` 后为空是用法拒绝，不是静默继承；显式 effort 必须由解析出的模型声明，否则提交前即被拒绝（`Not set: …` 并列出已声明 id）；旧的两参数 `<provider> <model>` 形式已退役，按用法错误拒绝；不接受任意 session-id 参数 |
| `/advisor model auxiliary` | 让**发起调用的会话**改用官方辅助模型（会话级覆盖）；不触碰启用开关 |
| `/advisor model reset` | 删除本会话覆盖（自定义模型对、官方辅助模型模式**与**钉住的 effort 一并清除），重新继承**当前**全局默认值；从不触碰启用开关 |

- **解析顺序（单一有效解析器）**：(1) 先校验全局配置形状（非法仍然失败关闭）；(2) 启用 = 会话启用 override（`/advisor on|off`）?? 持久化 `defaultEnabled`（默认 `true`；GitHub issue #124），**再与** post-gate `enabled` 取 AND——插件行在运行且模式门禁通过时，只有显式 `/advisor off` 或 `defaultEnabled: false`（且无该会话 override）会关闭会话；`defaultEnabled: false` 时 `/advisor on` 写入该会话的显式 override，只影响该会话，不改持久化配置；显式 `/advisor on|off` **总会记录**该会话的选择（即使与当前有效值相同），因此之后翻转 `defaultEnabled` 不会覆盖它；(3) 模型来源 = 会话覆盖（`auxiliary` 或完整自定义对）?? 组合后的全局 `modelMode`/pair——两级之间的**半个 pair 永不拼接**；(4) 全局组合保持 用户设置 → 插件行基础值 → schema 默认值。`/advisor model set|auxiliary|reset` 从不改变启用开关。
- **与 S4 门禁的关系**：显式 pair 门禁在会话解析**之后**仅对 `custom` 有效模式生效——全局自定义默认缺 pair 时，完整的会话自定义对可为该会话满足门禁，会话 `auxiliary` 覆盖也可绕过全局自定义缺 pair；但**非法的全局配置**（未知键、坏值）无法被任何会话覆盖绕过。`auxiliary` 模式本身不需要 pair。
- **对校验（自定义对）**：缺失即继承、reset 即删除；空白/不完整对、含空白的标识符、多余字段一律拒绝；外侧空白裁剪；大小写保留；`{ mode: 'auxiliary' }` 走辅助模型会话覆盖，不做 pair 校验。set/auxiliary/reset **从不**改变启用开关；`/advisor off` 保留会话对供之后 `/advisor on` 使用；钉住与今日全局默认相同的对仍然有效（保护会话免受日后默认值修改影响）。
- **校验提交**：提交前经 app 根 LLM 服务 `resolveModelInfo(provider, model, signal)` 解析（catalog 成员资格仅是参考——手填可路由 id 允许）；查找绑定 60 秒（与运行时调用 deadline 默认一致）、可取消、**无自动重试**；失败时先前选择与运行时保持不变。
- **按会话的思考权重（GitHub issue #142）**：`reasoningEffort` 可选，**缺省 = 继承全局 `reasoningEffort`**（全局未设置 = 自动：发送该模型声明的最小档位；模型不声明任何档位则整体不发送）。显式钉住的 id 在提交前与解析出的模型声明档位比对：未声明的 id 被拒绝（`Not set: …` 并列出已声明 id），模型不声明任何档位时任何显式 effort 都被拒绝，先前选择保持不动；从未声明的 id 永远不会被发送。它与模型对同属一条内存记录、同一生存期——`reset`、dispose、owner 卸载、冷恢复、重启一并清除，永不持久化；全局 `reasoningEffort` 的修改只影响继承该值的会话，不影响已钉住 effort 的会话。
- **生存期（KD-5）**：与启用 override 同一临时类别——同一 Agent 与 advisor owner 存活期间有效（导航/重连保持），agent/session dispose、owner 卸载、冷恢复、重启即清除；fork 的新会话继承全局默认值。状态是 O(活跃覆盖数)：reset 移除空条目，无历史 SessionId 堆积、无 TTL/GC。
- **路由变更生效**：有效对变化时中止该会话旧的 advisor 调用、丢弃 backlog、重新 seed 到当前会话 seq，在**下一个**新的可评审 delta 上生效；有效对不变则不重启运行时。全局默认值修改影响继承者，不影响已钉住的会话。
- **Web 会话控制面（B2）**：同一控制器经两个插件自有端点暴露给 web 客户端——`/api/advisor/getSession`（返回权威会话快照 `{ sessionId, enabled, modelOverride?, modelOverrideMode?, modelMode?, modelSource?, effectiveModel?, reasoningEffortOverride?, reasoningEffort?, disabledReason?, lifetime: 'live-session' }`，缺省键在 wire 上省略：其中 `modelOverride` **只**是自定义覆盖的 `{ provider, model }` 原子 pair，`modelOverrideMode` 是会话覆盖的模式（`custom` / `auxiliary`），`modelMode` 是当前生效模式；会话钉住的 effort 是独立的顶层字段 `reasoningEffortOverride`，`reasoningEffort` 是运行时记录的解析结果 `{ source, effective?, configured? }`，`auxiliary` 模式下 `effectiveModel` 是最近一次由官方辅助模型解析出的实际路由）与 `/api/advisor/setSessionModel`（`selection` 为 `{ provider, model, reasoningEffort? }`（自定义，可带 `mode: 'custom'`）、`{ mode: 'auxiliary' }` 或 `null`=reset，`reasoningEffort` 缺省 = 继承全局值），提交后返回同一快照。业务结果以插件域错误标签在返回数据中表达（如 `advisor/session-unknown` / `advisor/unavailable` / `advisor/rejected` / `advisor/failed`），不扩展 dsh 的失败词汇；未知/已销毁的会话目标直接拒绝且**不分配任何状态**；SessionId 不是授权——请求仍先经过 Connection 的 Host/Origin + 浏览器认证边界。web 界面是 `conversation.session.header.actions` 上的 **Advisor 动作**（非主模型插槽、非根卡片——全局卡片保持仅全局）：显示有效路由（自定义 pair 或官方辅助模型及其解析路由）/来源/生存期，渲染与 `/advisor status` **同一信息、同一来源结构**的一行 `Effort:`（英文界面字符串逐字一致；中文界面为对应译文）；**模型来源**选择为「跟随全局默认 / 官方辅助模型 / 自定义模型」，`provider`/`model` 与 effort 选择（`Inherit global` + 所选模型声明的档位；切换 provider/model 时回到继承、重新加载档位；查找进行中或无模型时不可选）只在自定义模型下显示，支持钉住、「使用官方辅助模型」与「Use global default」；打开时（及打开期间断连/聚焦时）刷新，无推送事件、无轮询；控制面不可用时不提供写入，也**绝不回退**到全局写通道。

### `/advisor status` 的 `Effort:` 行

`/advisor status` 只增加一行 `Effort:`，来源是运行时**实际发送**的解析结果，绝不臆造值：尚未解析（活跃运行时，包括辅助模型尚未解析出路由时，首次审阅调用之前）→ `Effort: pending — resolved on the first review call`；无运行时的会话不打印该行。五种已解析来源：

| 来源 | 输出 |
|---|---|
| configured | `Effort: medium (configured)` —— 配置/钉住的 id 已被该模型声明，按原值发送 |
| auto | `Effort: low (auto — smallest declared by <provider>/<model>)` —— 没有配置值，发送模型声明的最小档位 |
| fallback-undeclared | `Effort: low (fallback — "medium" is not declared by <provider>/<model>)` —— 配置值不在声明列表（如切换模型后的遗留值），改发最小声明档位并 warn 一次 |
| none | `Effort: not sent — <provider>/<model> declares no reasoning efforts` —— 模型无推理元数据，选项整体不发送 |
| auxiliary | `Effort: <id> (official auxiliary model)` —— 由官方辅助模型的任务设置 / `configure` 解析出的思考权重（无值时显示 `not sent`） |

```text
$ /advisor status
Advisor: enabled
Model: deepseek-official/deepseek-flash (global default)
Effort: medium (configured)
Runtime: running
Last activity: 2026-11-05T09:12:41.000Z
```

会话钉住 effort 后 `Model:` 行标注 `(session override)`，`Effort:` 行随之反映该模型下的解析结果；辅助模型模式下 `Model:` 行为 `Model: official auxiliary model (global default|session override)`，解析出路由后追加 `— resolved <provider>/<model>`。

### `/advisor status` 的 `Tokens:` 行

首次**已完成**的模型调用后增加一行 `Tokens:`，统计当前 runtime 的输入、输出、缓存读写 token 与调用次数。`total` 只累加 provider 报告的 `totalTokens`，并显示报告分母；没有报告 total 时明确显示 `total unknown (0 of N calls)`，绝不从输入输出与缓存推算。没有 `usage` chunk 的已完成调用计入 `(N unreported)`；超时、取消或流异常的未完成调用不计入。runtime 重建后计数清零。

```text
Tokens: in 150, out 30, cached 30 read / 4 write, total 214 (2 of 2 calls); calls 2
```

每次实际投递的 note 还会追加一条元数据 JSONL 到 `$DSH_HOME/state/advisor/journal/<base64url-session>.jsonl`（默认 `~/.dsh/state/advisor/journal/`）：包含时间、sessionId、severity、deliveryId、channel、provider/model 与该次调用 usage；**不写 note 正文或摘要**。写入失败只警告一次并停止 journal，不影响建议投递。

## 配置读取模型（composition）

只有一个存储：schema 默认值在 `Config` schema 上，值在插件 entry 的 config 里（`src/settings.ts`）：

```text
schema 默认值（.volatile() live 字段）→ entry config（插件行本体；web 卡片 / TUI `/settings` 经 settings.update/mutate 写入同一处）
```

- `AdvisorSettingsBridge.source()` 每次调用都解包 entry 的 volatile 引用快照——读到的就是当前提交值；
- 每次 Loader 提交（`loader/volatile-update`，仅派发给持有该 entry 的 fiber、且派发前值已提交）触发 `onChange`；
- **TUI `/settings` 与 web 卡片对等**（dsh-tui ≥ v0.8.0）：两者都写同一份 entry config。唯一的行为差异：web 卡片只在自定义模式下于 `provider`/`model` 缺失时阻止保存；TUI seam 没有跨字段校验（上游行为，如实记录），自定义模式保存可能写入空 `provider`/`model`——S4 门禁仍把该配置解析为 disabled-with-reason，运行时绝不发起模型调用（见 [模型来源与显式模型门禁](#模型来源与显式模型门禁s4)）。

## 行为要点

### 严重度与送达语义（spec §6）

每次评审至多发出一条 note，带严重度等级（`src/advisor-runtime.ts` `AdviceSeverity` = `'nit' | 'concern' | 'blocker'`）：

| 严重度 | 含义 | 送达通道 |
|---|---|---|
| `nit` | 轻微的风格 / 清晰度 / 质量建议，无需改变方向 | `agent.inject`（**非唤醒**，下一个 pre-step 边界消费） |
| `concern` | 值得在继续前权衡的重大风险或明显更优的方向 | `agent.steer`（**唤醒**），受 `immuneTurns` 冷却约束 |
| `blocker` | 继续下去明显浪费工作（与显式用户指令矛盾、原地打转、根本性不可行） | `agent.steer` |

送达消息是 user-role 消息，`source` 携带 advisor 自己的 producer kind（`src/kinds.ts` `ADVISOR_PLUGIN_ID`；`kind: 'advisor'`，dsh 0.1.7-rc.1 起经声明合并进入 `MessageSourceMap`）与自我描述内容 `[advisor:{severity}] {note}`（`src/delivery.ts` `buildAdvisorMessage`；`form: 'notice'`，summary 有界 120 字符）—— 这是主模型获得的唯一关于如何对待它的线索。advisor 消息被排除在此后的 advisor delta 之外（自审排除，含两种历史形状，见下）。

**`immuneTurns` 冷却**（`src/delivery.ts` `AdvisorDelivery`）：仅在一条 concern/blocker **实际 steer 送达**后武装冷却栅栏；接下来 `immuneTurns` 个完成的 stepped 主 turn 走完之前，新的打断性 note 降级为 inject；`onSteppedTurnEnd`（每个完成的 stepped 可评审 turn/end）驱动倒计时。compaction / surface 重写（KD-5）清空栅栏。缺 agent 时 note 丢弃并记日志 —— advisory only，永不 throw、永不 stall。

### 评审运行策略（`src/advisor-runtime.ts`）

- 每个会话一个 `AdvisorRuntime`；delta 进有界 FIFO 队列（默认 32，满时丢最新并记日志），串行异步 drain —— **主循环永不被 park**；
- 每次 `llm.stream` 调用：`{ provider, model, system, messages: [user delta], reasoningEffort? }`——**不发送 `maxTokens`**（2026-10-18 用户裁决，废除 KD-I1 预算链：OpenAI 兼容 API 上 `max_tokens` 把 reasoning 与正文一并计入，思考型模型会间歇性耗尽预算、正文为空；adapter/模型默认生效，输出由抽取侧 `noteMaxChars`（默认 768 码点）封顶，延迟由 60s deadline 约束；`purpose` 不设置，KD-5）。自定义模式下 `reasoningEffort` 取所配置的档位 id（该模型声明它时），否则取该模型声明的**最小**档位（`efforts[0]`）——模型未声明任何推理元数据时该项整体省略；因此最小档位恰好是 `'off'` 的模型（如 DeepSeek）行为与以往一致，而未声明的配置 id 绝不发送（`src/advisor-runtime.ts` `resolveModelInfo` 能力查询）；**官方辅助模型模式下每次调用前**经 `AuxiliaryModel.bindSlot` 的 `slot.resolve(primary, signal)` 取路由和 `configure`，再用 `llm.prepareCall` 应用后发送最终 provider/model/reasoningEffort（自动候选 → 会话主模型）；
- 每次调用有 60s 整调用 deadline（超时按 transient 处理，KD-5 retry → drop）；
- **failure policy（KD-5）**：transient → 1 次重试（1s backoff）→ drop；连续 3 次 drop → 冲刷积压 backlog（不 stall）；quota/rate-limit → `quota_exhausted` 暂停（批次保留，**无自动恢复定时器** —— `/advisor on` 手动恢复）；permanent（`invalid_request_error` / model-not-found / "is not supported when" / does not exist / `MODEL_UNSUPPORTED` / `CLIENT_UPGRADE_REQUIRED` / `AUXILIARY_MODEL_UNAVAILABLE` / `UNSUPPORTED_REASONING_EFFORT`）→ `halted`（原地终止；`/advisor on` 为该会话全新重建）；
- **KD-2 抽取**：解析回复中第一个平衡 JSON 帧（容忍 prose/fence）为 `{note, severity}`；`note` 非空否则 drop+log；`severity` 缺失/非法默认 `nit`；不做解析重试；note 文本有界（`noteMaxChars`，默认 768 码点，词边界 + `…` 截断）。开启 `proseFallback` 时，未产出有效 note——无可解析帧，或帧的 note 为空/非法——但正文非空的回复经 `extractProseFallbackNote` 清理后作为 `nit` note 投递（可用帧 note 优先不变）；丢弃按 empty / unparsed 分类计数 + 时间戳，非零时见 `/advisor status` 的 `Dropped:` 行（KD-I3，issue #102）；
- **T5 emission guard**（`src/emission-guard.ts`）：normalize（等价拼写归一到同一身份）、content-free 短语抑制（stop / done / complete / no issue continue / lgtm / nothing to add）、跨 update 去重（允许 nit → concern → blocker 升级）、每次 update 至多一条 note、FIFO 有界去重历史（默认 4096）；compaction / surface 重写清空历史与 latch。

### 思考型模型调优（issue #102）

**症状**：advisor 已启用、runtime 状态正常，但从不产出任何建议。根因通常是模型侧输出被静默丢弃（issue #102 实证的两类，此前仅 debug 日志可见）：

- **空回复（empty）**：模型返回完成但无正文的响应（历史主要诱因是模型侧 token 预算被 reasoning 耗尽——已随 2026-10-18 的 `maxTokens` 移除而消除；`EMPTY_RESPONSE` 失败同样计入此类且不再重试）；
- **散文回复（unparsed）**：模型无视 JSON 帧规约、以纯散文作答，严格帧解析失败，被丢弃。

**排查**：运行 `/advisor status`——任一计数非零时追加一行 `Dropped:`（按类计数 + 各类最近一次丢弃的 ISO 时间戳 + 修复提示）：

```text
Dropped: 3 empty (last 2026-09-29T08:15:42.000Z) — the model returned a completed response with no content; 12 unparsed (last 2026-09-29T08:51:17.000Z) — consider enabling the proseFallback setting
```

**处置**（与运行时 warn-once 日志的提示一致）：

- **empty 计数增长** → 模型返回了"完成但无正文"的响应（2026-10-18 裁决前最常见的诱因——模型侧 token 预算被 reasoning 耗尽——已随 `maxTokens` 的移除消除；`EMPTY_RESPONSE` 失败同样计入此类且不再重试）。若仍复现，检查模型/网关本身；输出上限与延迟分别由 `noteMaxChars`（默认 768 码点）与 60s 调用 deadline 承担，无需也不再有预算可调。
- **unparsed 计数增长** → 开启 `proseFallback`（默认关闭）：未产出有效 note（无可解析帧，或帧的 note 为空/非法）但正文非空的回复经清理（trim → 剥外围 markdown 围栏 → `noteMaxChars` 截断）后作为 `severity: 'nit'` 的 note 走正常 guard / `immuneTurns` / 投递管线。可用帧 note 始终优先；默认关闭时同样的回复仍被丢弃（opt-in 兼容层，默认行为不变）。

两类丢弃首次发生时各 warn 一次（带同样的修复提示），此后仅 debug 级记录。计数自 runtime 创建起累计；编辑 `proseFallback` 属运行时构造期常量，会触发 runtime 重建（见 [live 重应用](#live-重应用)）并清零计数。

### 双模式触发与自审排除（`src/transcript.ts`）

- **标准 stepped 会话**：每个正常结束（`reason.kind ∈ {completed, 'max-tokens', error}`）的 stepped 主 turn/end 之后评审增量 delta；跳过 `aborted` / `blocked` / `interrupted`（不评审被用户截断的 turn）；
- **agentic / harness 会话**（从不发出 `turn/end`）：每个完成的 agent 回复轮次后 —— 当新的用户输入（含 `agent/inbox/spliced` 拼接的用户输入）在未评审的 assistant 增量之后到达时评审；非用户 inbox 拼接（advisor 自己的 inject/steer 送达等）永不触发（C-1 自触发修复）；
- **自审排除**：带 advisor producer kind 的消息（`isAdvisorMessage`：`kind: 'advisor'`，或 0.1.6 时代 `{ kind: 'plugin', plugin: 'advisor' }` note 经 V3→V4 内存迁移后的 `kind: 'plugin:advisor'`）不被渲染进 advisor delta —— advisor 不会读回自己投递的建议。史前直接 `{ kind: 'advisor' }` 的 note 作为直接 kind 被迁移边原样保留，同样被重新匹配——身份迁移不再孤儿化任何一代已持久化的 note（dsh ≥ 0.1.7-rc.1 的 V4 写入侧直接拒绝裸 `plugin` kind）；
- `maxDeltaMessages` 有界窗口（`DeltaRenderer`）；compaction / surface replace / 指纹不匹配 → 重置游标、全量重放（KD-5）。

### Live 重应用

每次 Loader 提交的 volatile 编辑（`loader/volatile-update`）经 `bridge.onChange` 重派生（`src/index.ts`）：`immuneTurns` / `maxDeltaMessages` 原地更新（delivery / observer）；每个会话 runtime 仅在其「运行影响签名」（modelMode / provider / model / systemPrompt / proseFallback / noteMaxChars / reasoningEffort）变化时重建 —— 只改免疫/窗口的编辑不会中断在途调用或丢弃 backlog；改 `noteMaxChars` 与改 `proseFallback` 同类（它是抽取侧的构造常量），会重建 runtime、中止在途调用并丢弃 backlog，而 `nextPromptMaxChars` 不在签名内（预测路径每次尝试实时读取）。S4 门禁每次读取都经解析器重放，配置编辑永远无法启动被门禁阻挡的模型调用。

`defaultEnabled`（GitHub issue #124）**不是** runtime 构造常量、不进入运行影响签名：`onChange` 先按有效开关对候选会话做 reconcile——编辑后 `!effectiveEnabled(sessionId)` 的会话直接 `disposeRuntime`（live 切到 `false` 时，正在运行的会话立即停止评审）；切回 `true` 时，仍持有 override / runtime 的会话经候选循环恢复，而没有 runtime、也没有 override 的会话在**下一个事件**（`agent/created` 或下一条 delta）时重新创建 runtime。已写入的显式 `/advisor off` override 仍然优先于持久化默认值。

## Web 卡片行为（`src/client`）

Advisor 卡片（bundle key `dsh-advisor`，`src/client/index.ts` 注册进 `plugins.bundle.config` keyed slot）的行为契约（2026-09-26 起为**平铺**布局：无折叠框/头部/箭头/未保存 pill——页面标题与描述由 locale 元数据承担，字段直接平铺在其下方）：

- **模型来源选择**：`modelMode` 默认 `auxiliary`（官方辅助模型），选择 `custom`（自定义模型）才显示 provider/model 选择框与思考权重选择；`provider` / `model` / `reasoningEffort` 只在自定义模式下必填/生效，切回辅助模型时它们隐藏但已存值保留；
- **provider / model 选择框（仅自定义模型）**：只列出**已配置**的 provider（命名空间 + profile 均解析，KD-S2）；model 选项优先取 provider profile 的声明模型，否则回退 `llm.models` catalog；存储的 provider/model 不再可用时显示警告；join 为空时显示引导文案；自定义模式下 provider/model 缺失时以行内文案提示并阻止保存（KD-S4）；
- **systemPrompt** 文本框（placeholder 即内置评审 prompt——`src/prompts.ts` `DEFAULT_ADVISOR_SYSTEM_PROMPT`，下方 hint 提示「留空则使用默认」）、`immuneTurns` / `maxDeltaMessages` 数字输入并排（清空数字输入保持空、不强制为 0）、其下的 `nextPromptMaxChars` / `noteMaxChars` 数字输入（GitHub issue #155；hint 说明可调范围 50–2000 / 128–4096，清空表示不改，输入框下限即 schema 下限）、`proseFallback` / `nextPrompt` / `defaultEnabled` 三个 checkbox（`defaultEnabled` 决定没有会话 override 的新会话是否默认开启；关闭后改用 `/advisor on` 按会话启用）；
- **保存**经网关 `set`（`connection.rpc.call('/api', 'advisor/set', { patch })`）：只把相对上次读取的**变更键**作为 patch 发送；`set` 先经 `Config` schema 校验（未知键拒绝；已移除的 `enabled` 是唯一例外——接受但剥离，不回写）再写 entry config（经 config editor 落入 profile 补丁层的 advisor 行），返回新合成值；
- **降级态（平铺常显）**：网关不可达 → 卡片平铺显示 config-channel 提示且不提供 Save；加载失败 → 错误提示 + 可重试；settings provider 只读 → 只读提示并禁用写入；
- 卡片**没有** reset-to-defaults 动作（网关只暴露 `get` / `set` 两个端点）。

## 相关文档

- [消费者契约](consumer-api.md) — 包根导出、客户端入口、`/advisor` 指令面
- [验证记录](verification.md) — 测试矩阵与真实环境验证步骤
- [安装指南](install.zh.md) — 安装 / 验证 / 卸载
- [README（配置与用法）](../README.zh.md)
