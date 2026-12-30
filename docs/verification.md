# 验证记录（测试矩阵与真实环境验证）

本文记录 `dsh-advisor` 已完成的验证证据（**本仓库 workspace 内可完成的**：单测 / 集成 / 客户端组件 / 网关 / 指令 / 发布工具链测试 + typecheck + build + CI 契约），以及**必须在用户真实 dsh 环境执行**的验证步骤与预期。

> **范围声明**：本仓库的验证环境受沙箱约束 —— **不能对运行中的 dsh 安装（真实 `$DSH_HOME`）做任何写入**，不能操作 web Settings GUI、不能发起真实模型调用、不能跨进程观察真实会话。因此下方「已验证」只覆盖 workspace 内可完成的证据（测试套件、typecheck、build、CI 工作流契约）；「待用户运行」如实列出真实环境步骤与预期，不夸大已验证范围。验证数据采集于分支 `docs/align-docs-triplet`（base `origin/main` @ `c07827e`），vitest 3.2.7。

> **修订（2026-12-29）**：模型来源新增 `modelMode`（默认 `auxiliary` = 官方 DSH 辅助模型，`custom` = 显式 provider/model）。下方「真实环境待验证步骤」已按新行为同步；「已验证」测试矩阵为历史基线记录（16 个文件 / 319 个用例），最新结果以本地 `pnpm test`（30 个文件 / 809 个用例）与 CI 输出为准。

## 已验证（workspace 内证据）

### 1. 测试矩阵（16 个文件 / 319 个用例，全部通过）

> **修订（2026-09-26）**：`enabled` 配置键移除（破坏性变更）+ Advisor 卡片平铺改版后，下表「覆盖契约」描述已同步修订；「用例数」为改版前基线（分支 `docs/align-docs-triplet`，base `origin/main` @ `c07827e`）的记录值——受影响文件（advisor-card.spec / advisor-store / commands / config / gateway / integration / settings / settings-live / session-model-override / tui-*）在改版分支上已按新契约重跑并通过，实时总数以 CI 的 `pnpm run test` 输出为准（本仓库约束禁止本地全量测试）。

`pnpm run test`（vitest run）输出：**Test Files 16 passed (16) / Tests 319 passed (319)**。逐文件用例数从该次运行的 verbose 输出统计（各文件 `describe` 块覆盖契约如下）：

| 测试文件 | 用例数 | 覆盖契约 |
|---|---|---|
| `advisor-card.spec.tsx` | 30 | Advisor 卡片：`plugins.bundle.config` 注册（key `dsh-advisor`；不污染 `settings.section`）；**平铺布局**（无折叠框/头部/checkbox，provider/model 无条件常显，placeholder = 内置评审 prompt）；网关通道读写（`advisor/get` 读配置、`advisor/set` 保存、wire 失败提示、重试）；无条件必填 provider/model 门禁文案；只列已配置 provider；存储值不再可用时的警告；read-only provider 提示；网关不可达时不提供 Save；zh/en 文案 |
| `advisor-runtime.test.ts` | 27 | 每 delta 一次 `llm.stream` 调用与选项；`extractAdviceNote` JSON-frame 解析（KD-2，容忍 prose/fence、severity 缺省 nit）；failure policy（KD-5：transient 1 次重试→drop、连续 3 次 drop 冲刷 backlog、quota→暂停保留批次、permanent→halt）；60s 调用 deadline 超时；dispose 中止在途调用；对真实 `LlmRuntime` + 注册 adapter 的选项下发；`reasoningEffort` 解析（未配置 → 模型声明的**最小**档位；已配置且该模型声明 → 该档位；未声明的配置 id 回退最小已声明档位 + 一次警告；模型未声明任何推理元数据 → 不发送该项） |
| `advisor-store.test.ts` | 51 | store：providers join（KD-S2 configured 判定）；model options（profile 优先、catalog 回退）；apply gate（KD-S4 pair 必填，无条件）；apply patch + seed（只写变更键、清空 pair 被 gate 拒绝、'' 覆盖仅用于 dirty 派生）；invalidations（`refreshIfLoaded`）；gateway availability（KD-G5 `advisorPresent`）；post-apply reload 失败保留反馈（qc3 N-1）；discard 回滚草稿；dirty 派生（KD-U2）；read-only apply guard（qc2 W-1）；卡片场景（load → edit → apply → discard 往返） |
| `client-build.test.ts` | 7 | 客户端 bundle 契约（`scripts/build-client.mjs`）：构建 `lib/client.js` + `lib/client.d.ts`；closure-factory load handoff；classic-script 安全（无 `import.meta` / 顶层 ESM）；`CLIENT_EXTERNALS` 纯度边界；automatic JSX runtime；CSS Modules 内联；`dsh.client` 声明 |
| `commands.test.ts` | 22 | `parseAdvisorCommand`（空 → toggle，on/off/status 精确匹配，其它 → usage）；`AdvisorSessionOverrides`（`override ?? true`——运行中的行即启用）；`registerAdvisorCommands` 注册形态（name/description/hint/handler + disposer）；handler toggle/on/off 翻转 runtime gate（含 already-on、S4 gate caveat 文案）；`advisorStatusText` 状态面；未知子命令 → usage 且不触碰 controller |
| `config.test.ts` | 19 | Loader schema 默认值（`Config({})` = 全默认）；显式模型门禁 S4（缺 pair → disabled-with-reason、全空白字符串视为空、两者齐全 → enabled）；未知键严格拒绝（legacy `enabled` 例外——接受并剥离） |
| `delivery.test.ts` | 17 | 严重度 → 通道路由（nit→inject 非唤醒、concern/blocker→steer 唤醒）；advisor 消息构造（user-role + advisor source kind + 自描述内容 + 有界 summary）；`immuneTurns` 冷却（窗口内降级 inject、倒计时耗尽再 steer、仅在真实 steer 后武装、`reset`/`unregisterAgent` 清栅栏）；缺 agent → drop + 日志（KD-4）；route 内 throw 被 containment（T4 F1）；`SessionTranscriptObserver` delivery hooks（每个 stepped 可评审 turn/end 触发一次、跳过 no-step 与 aborted） |
| `emission-guard.test.ts` | 20 | 归一化（等价拼写同一身份）；content-free 短语抑制（stop/done/complete/no issue continue/lgtm/nothing to add）；跨 update 去重；每次 update 至多一条 note；升级放行（nit→concern→blocker）；FIFO 有界历史（默认 4096）；`reset` 清状态；`createEmissionGuard` 工厂；runtime 接线（只对 accepted note 调 delivery 回调、被抑制的 note 继续 drain、throwing guard 被 containment） |
| `gateway.test.ts` | 22 | 无 settings service（entry fallback，`get` 可用，gateway 是已注册服务）；有 settings service（`set` 写 entry config、值 live 变化、`set` 返回新合成值、merge 语义、空/null patch 为 no-op）；`set` 校验（未知键在写入前被拒）；硬门禁回归（`resolveAdvisorConfig` 保持 SSOT）；typertGateway 端点认领 + payload 契约（`{ args }` 恰好一个 plain-object 字段、`/api` interceptor 分发、直接经 `ctx.typertGateway` 调用、bad entry config 的 get containment）；组合插件（apply wiring 后 dispatch 对 live 合成配置生效、多 fiber 去重） |
| `integration.test.ts` | 19 | 完整 advisor 循环（user → primary → turn/end → delta → advisor call → guard → steer，stub adapter，spec §7）；agentic reply-complete 门驱动循环（nit→inject / concern→steer、immuneTurns 栅栏衰减，KD-N4-5）；自送达不重触发评审门（C-1）；`/advisor` 指令条件激活（无 registry 全周期、组合后注册、off/on 重启 live runtime + KD-5 seed）；compact / surface-replace 重置组合 observer + guard（KD-5）；`/advisor` 恢复 + S4 gate 报告（quota 暂停手动恢复、halted 全新重建、pairless-gate-blocked 的 status/on 文案）；root-llm 从隔离子作用域解析（qc1 W-3）；单评审者守卫（n4 QC F-6：第二个 apply 不接第二个 reviewer、dispose 释放声明、被拒 config 不占声明） |
| `peer-deps.test.ts` | 6 | registry peer 契约：每个 `@deepseek-ai/*` 都是 peerDependency 且不出现在其它 dependency 字段、`dsh-*` peers 共享 package.json 中的同一 range、无 link farm（从 npm 解析） |
| `prepare-release.test.ts` | 20 | 发布准备脚本（`scripts/prepare-release.mjs`）：auto patch bump（正式版 / prerelease 线自增）、显式版本（含 prerelease）、非法版本拒绝、空版本范围拒绝、已有 tag 拒绝、`CHANGELOG.md` 小节写入（header 存在性 / 无尾换行 / 0 字节 / 纯空白 / 重复运行 no-op / 祖先 tag 范围） |
| `scaffold.test.ts` | 2 | bundle 清单契约（T1）：非 private 可打包、声明 `dsh.bundle` patch 与 advisor 行（`cordis.patch.yml`） |
| `settings-live.test.ts` | 8 | settings live 重应用：latched config + runtime rebuild（改 provider/model/systemPrompt 重建、immuneTurns 原地更新）；observer `maxDeltaMessages` 应用到已 live 的 per-session renderer；硬门禁穿透 live source（清空 pair 仍阻止 runtime 创建、提交 pair 后首个 turn 即运行）；条件 runtime rebuild（qc3 W-1 / qc1 W-2：只改 immuneTurns 不重建、backlog 与 emission guard 存活）；未知键 user layer containment（qc2 W-1：不 wedge、无模型调用、status 显示 disabled-with-reason）；attach ordering + detach fallback（qc1 S-1 / qc3 S-2） |
| `settings.test.ts` | 13 | 无 settings service（entry fallback，行为与今日一致）；命名空间注册（`describe` 暴露 ns / `Config` schema / base / live 值；多 fiber 去重只注册一次）；user-layer 写入（schema 默认 → base → user 合成、source thunk live 反映）；硬门禁回归（缺 pair 的 entry 仍解析 disabled-with-reason）；未知键严格拒绝不变 |
| `transcript.test.ts` | 36 | `DeltaRenderer`：append 游标推进；前缀重写检测（指纹不匹配 → 重置全量重放）；compact 事件重放（KD-5）；自审排除（advisor-source 消息不进 delta）；有界窗口（`maxDeltaMessages` 截断标记）；markdown 渲染（tool calls / tool results）；`seedTo`（KD-5）；`SessionTranscriptObserver`：agentic reply-complete 门（每次 human-input 到达恰一条 delta、trigger 排除）；inbox 拼接 payload 判别（C-1）；wiring（turn 检测 + per-session 分发） |
| **合计** | **319** | 16 个文件 / 319 个用例全部通过（`pnpm run test`，vitest 3.2.7） |

### 2. typecheck / build

- `pnpm run typecheck`（`tsc --noEmit` + `tsc -p tsconfig.client.json --noEmit` + `tsc -p tsconfig.spec.json --noEmit`）—— **通过**（本文档改动不含代码变更，typecheck 为回归确认）；
- `pnpm run build`（`tsc -p tsconfig.build.json` + `scripts/build-client.mjs` → `lib/client.js` + `lib/client.d.ts`）—— **通过**。

### 3. CI 契约（`.github/workflows/ci.yml`）

CI 在 PR 与 `main` push 上运行：`pnpm install --frozen-lockfile` → `pnpm run typecheck` → `pnpm run build` → `pnpm run test` → `npm pack --dry-run` 内容断言（`lib/index.js` 与 `cordis.patch.yml` 必须在 tarball 列表内）。发布链（Release prep / Release 工作流）见 [docs/release.md](release.md)。

## 真实环境待验证步骤（由用户在真实 dsh 环境执行）

> 以下步骤必须在**真实 dsh 环境**执行（可写 `$DSH_HOME` 安装、可操作的 web GUI、能发起真实模型调用）；路径一律以 `$DSH_HOME` 表达，不用本地绝对路径。步骤与预期来自 [docs/install.zh.md](install.zh.md)（§2–§7）与 `docs/configuration.md` 的行为要点，逐项对照。

### 1. 安装与 profile 验证

```sh
cd <plugin-repo>
pnpm install          # 构建组合包（prepare 自建）
dsh plugin --profile web add .   # <name> = 你的 profile 名
dsh --profile web --dump-config   # 应出现 "# == dsh-advisor" 层与 advisor 行
dsh --profile web                  # 重启 dsh 会话使宿主半与客户端半加载
```

**预期**：`dsh.profile.bundles` 追加本插件（`add` 默认追加到末尾）；`--dump-config` 输出含 `# == dsh-advisor` 层与 `id: advisor` 行（`name: dsh-advisor`）。

### 2. web 组合包配置卡片验证

1. 打开 web 侧边栏 → **「插件」**页 → 打开 **dsh-advisor** 组合包页面，确认 **Advisor 卡片**出现在该包描述与其插件行之间的配置区（平铺表单，页面标题/描述来自 locale 元数据）。
2. **首次打开（无 `advisor` 配置）**：卡片直接平铺渲染表单——**模型来源**默认为**官方辅助模型**（provider / model / 思考权重选择框隐藏；提示指向 **Settings → Models → Auxiliary model**），`systemPrompt` 文本框（placeholder 即内置评审 prompt，下方 hint 提示空 = 默认）与 `immuneTurns` / `maxDeltaMessages` 并排数字输入；无 enabled 开关（已移除——插件行开关即总开关）。切到**自定义模型**后才出现 provider / model 选择框（**只列出已配置的 provider** 及其模型）与思考权重选择。
3. 自定义模型下 provider/model 缺失时 Save 禁用并显示行内必填文案；选择 provider/model 后 Save 启用。官方辅助模型模式下无需 pair 即可 Save；同时在设置卡片下方确认官方辅助模型任务（Advisor review / 顾问审阅）控件出现。
4. 保存 → **预期**：保存成功（经 `/api/advisor/set` → `settings.update('advisor', …)` → config editor → Loader）；该 profile 补丁层（`~/.dsh/profiles/<profile>/cordis.patch.yml`）的 `advisor` 行 `config` 更新为所选 `modelMode` / provider / model；重进页面显示已保存值。
5. 降级路径抽查：网关不可达时卡片平铺显示 config-channel 提示且不提供 Save；settings provider 只读时显示只读提示并禁用写入；`advisor.get` 失败时显示可重试的加载失败提示。
6. **S4 门禁（仅自定义模型模式）**：自定义模型下 provider/model 为空时保存被阻止（卡片侧文案）；手工在 YAML 写 `modelMode: custom` 且缺 pair 的配置后重进页面，卡片显示门禁后的值，且宿主侧绝不发起模型调用（日志无 advisor 模型调用）。官方辅助模型模式下不需要 pair，调用时由官方辅助模型服务解析路由。

### 3. `/advisor` 指令验证（真实会话内）

1. 在任意会话输入 `/advisor status` → **预期**：输出 `Advisor: enabled/disabled`、门禁原因（如适用）、`Model:` 行（默认辅助模型模式为 `Model: official auxiliary model (global default)`，首次解析路由后追加 ` — resolved <provider>/<model>`；自定义模式为 `Model: <provider>/<model> (global default|session override)`）、`Runtime: <running|paused|quota_exhausted|halted|disabled> (N pending)`、`Last activity: <ISO|never>`；辅助模型模式在首次审阅调用解析前显示 `Effort: pending — resolved on the first review call`。
2. `/advisor on` / `/advisor off` / 裸 `/advisor`（toggle）→ **预期**：翻转会话级状态、回复带 S4 caveat（当门禁阻挡）；持久化配置**不变**（profile 补丁层的 advisor 行 config 无改动——指令是临时 override，不写持久化配置）。
3. 未知子命令（如 `/advisor foo`）→ usage 文本。
4. 恢复路径：制造 quota/rate-limit 暂停（`quota_exhausted`）后 `/advisor on` 原地恢复；制造永久性模型错误（`halted`）后 `/advisor on` 为该会话全新重建 —— 两者都无需重启宿主。

### 4. 运行时行为验证（真实模型调用）

1. 默认（无需 `modelMode` 或 `modelMode: auxiliary`，即沿用官方辅助模型）或配置 `modelMode: custom` + provider/model，发起一次会话并完成若干 stepped 主 turn。
2. **预期**：每个可评审 turn/end 之后日志出现一次 advisor 模型调用（`ctx.llm.stream`，调用选项**不携带** `maxTokens`——2026-10-18 裁决移除模型侧预算；输出由 `noteMaxChars`（默认 768 码点）在抽取侧封顶，延迟由 60s 调用 deadline 约束）；抽取出的 note 以 `[advisor:{severity}] <note>` 出现在会话流（nit → 非唤醒注入；concern/blocker → steer 唤醒）；advisor 自己的消息不进入后续 advisor delta（自审排除）。
3. **immuneTurns 冷却**：连续产生 concern/blocker 时，前一条实际 steer 后接下来的 `immuneTurns` 个主 turn 内，打断性 note 降级为 inject。
4. **failure policy 抽查**：配置不可用的模型（如不存在/无效凭据）→ 日志出现 transient drop（或 permanent halt）；halted 后该会话 advisor 停止，`/advisor on` 重建。

### 5. 卸载验证

```sh
dsh plugin --profile web remove dsh-advisor
dsh --profile web --dump-config   # 确认 dsh-advisor 层已消失
```

## 已知限制（沙箱无法覆盖的真实运行时表面）

| 表面 | 为何未覆盖 | 验证归属 |
|---|---|---|
| web Settings GUI 交互（卡片出现、编辑保存、降级态） | 沙箱无法操作真实 web 会话 | 用户 §2（客户端 half 逻辑已由 `advisor-card.spec.tsx` + `advisor-store.test.ts` 覆盖） |
| 真实模型调用与 failure 注入（quota / permanent / 超时） | 沙箱没有真实模型凭据与运行中会话 | 用户 §4（决策逻辑已由 `advisor-runtime.test.ts` / `integration.test.ts` 覆盖） |
| 跨进程观察（日志、会话流中的 `[advisor:…]` 注入、真实 session/event 流） | 沙箱无法运行真实 dsh 会话 | 用户 §3/§4 |
| `/advisor` 在真实会话的输入/输出 | 沙箱无法运行真实 dsh 会话与 command registry | 用户 §3（指令逻辑已由 `commands.test.ts` 22 例 + `integration.test.ts` 的 T7 用例覆盖） |
| 写入真实 `$DSH_HOME` / profile 补丁层（advisor 行 config） | 沙箱禁止对运行中 dsh 安装写入 | 用户 §1/§2/§5（settings/gateway 写入逻辑已由 `settings.test.ts` / `gateway.test.ts` / `settings-live.test.ts` 覆盖） |

任何与上述预期不符的步骤 → 记录为 QA finding（严重度 + 复现步骤），如实上报，不写回「已验证」。
