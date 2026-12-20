# 安装指南

本文介绍如何把 `dsh-advisor` 装入 dsh profile、验证安装与卸载。快速版本见 [README](../README.zh.md#安装)。

## 前置条件

- 可用的 dsh 运行环境（`$DSH_HOME`，默认 `~/.dsh`）与可写的目标 profile（如 `web`）；安装后重启 dsh 会话。
- 从 registry、Git commit、tarball 或本地目录安装只需 PATH 上有 pnpm（`dsh plugin` 是 pnpm 转发器）；随包提供的 `lib/` 已构建，不会运行构建步骤。修改插件源码后重新构建（`pnpm install` 以及 `pnpm build` / `pnpm test`）另需 **node**（≥ 22）与私有 `@deepseek-ai/*` peers 的 registry 认证（依赖解析不需要 `DSH_HOME` 源码树前置条件；peers 经 `autoInstallPeers` + `~/.npmrc` 认证令牌从 npm registry 解析）。

## 1. Web / Desktop 界面安装

dsh web 客户端与桌面端从侧边栏的**「插件」**页安装组合包，不必用 CLI：**「添加插件」** → 包名 `dsh-advisor` → **「安装」** → **「立即启用」**。该页管理的是当前运行的应用所服务的那个 profile —— web 客户端是 `web` profile，桌面端是 `desktop` profile。

安装后的配置 —— Advisor 卡片 —— 就在同一列表里该组合包的页面上（见 [web Settings 暴露](#6-web-settings-暴露)）。

下文的 CLI 各节覆盖 `web` 与 `dsh-tui` profile；README 快速开始同时给出这两条路径 → [README](../README.zh.md#安装)。

## 2. 一条命令的 registry 安装

```sh
dsh plugin --profile web add dsh-advisor   # <name> = 你的 profile 名
# 需要可复现安装时钉住精确版本：
# dsh plugin --profile web add dsh-advisor@0.1.0
```

registry 安装拉取的是已发布的 tarball，其中自带构建产物（`lib/` + `cordis.patch.yml`）且没有 `install` / `postinstall` 脚本——不会运行 `prepare` 构建，也无需构建权限。运行时依赖（`@deepseek-ai/cordis`、`@deepseek-ai/schemastery` 与 `@deepseek-ai/dsh-*` peers）声明为 peerDependencies，由 dsh 安装的扁平 profile module fallback 解析——无需额外安装步骤。

钉到某个 commit 的 Git 安装（例如 `dsh plugin --profile web add git+https://github.com/omdsh-dev/dsh-advisor.git#<commit>`）直接使用已提交的 `lib/`，同样不会运行构建脚本。

- **版本钉住**：追加 `@<version>` 即可（如 `dsh-advisor@0.1.0`）。registry 包没有 commit 钉住；要测试未发布改动，用下面的[本地目录安装](#3-本地目录安装开发--验证)。

## 3. 本地目录安装（开发 / 验证）

```sh
dsh plugin --profile web add .   # <name> = 你的 profile 名
```

`dsh plugin add` 会把组合包追加到 profile 的 `dsh.profile.bundles`（包声明了 `dsh.bundle`）；组合包插入一行插件配置 —— `id: advisor`，`name: dsh-advisor`（见 `cordis.patch.yml`）。checkout 自带已构建的 `lib/`，本地 `add .` 走 pnpm 的 `link:` 依赖，pnpm **不会**为 `link:` 依赖运行 prepare/postinstall——无需先构建。修改 `src/` 后先跑一次 `pnpm install`，再执行 `pnpm build` 刷新 `lib/`（宿主文件与 `lib/client.js`）。无需任何宿主补丁：插件完全通过插件配置行运行（见 [web Settings 暴露](#6-web-settings-暴露)）。

## 4. tarball 安装

```sh
pnpm pack
dsh plugin --profile web add dsh-advisor-0.1.0.tgz
```

tarball 附带的是构建产物（`lib/` + `cordis.patch.yml`），因此目标机不会运行安装钩子，也无需构建权限。运行时依赖（`@deepseek-ai/cordis`、`@deepseek-ai/schemastery` 与 `@deepseek-ai/dsh-{session,agent,llm,commands,timeout}`）声明为 peerDependencies，由 dsh 安装的扁平 profile module fallback 解析——无需额外安装步骤。

## 5. dsh-tui profile 安装

advisor 也可以用与 web profile 相同的命令装入终端 TUI profile（`dsh --profile dsh-tui`）：

```sh
dsh plugin --profile dsh-tui add dsh-advisor   # <name> = 你的 profile 名
# 需要可复现安装时钉住精确版本：
# dsh plugin --profile dsh-tui add dsh-advisor@0.1.0
# 本地目录变体（在已构建的 checkout 中）：
dsh plugin --profile dsh-tui add .
```

组合包把同样的 `- insert: id: advisor` 行插入 dsh-tui profile 的补丁层（`~/.dsh/profiles/dsh-tui/cordis.patch.yml`）。每个 profile 在补丁层里持有自己的 advisor entry config——该行的 `config` 字段是 schema-volatile 的 live 字段（dsh ≥ 0.1.7-rc.1），由 Loader 免重挂载提交；全局 settings.yaml 分节已不存在（pre-0.1.7 的旧文件会在首次启动时被导入活跃 profile 并改名 `.imported`）。dsh-tui ≥ v0.8.0 时，TUI `/settings` 屏幕同样可编辑这四个键（`provider` / `model` / `immuneTurns` / `maxDeltaMessages`）——在 Advisor 分节中暂存编辑，保存时经 revision 栅栏保护的 `settings.mutate` 写入同一份 advisor entry config（持久化在 profile 补丁层），live 重应用、无需重启。该分节随 v0.8.0+ 组合包的 `dsh-tui-settings-sections` 行提供；旧版 dsh-tui 干净地 no-op，profile 补丁层仍是编辑路径。`systemPrompt` 不是 TUI 字段（单行输入）——请经 web 卡片或 profile 补丁层编辑。`/advisor config` 是回读手段（只读，seam 挂载时编辑提示指向 `/settings` 屏幕），`/advisor` / `on|off|status|config` 则出现在 TUI 的 `/` 菜单中并带子命令补全（要求 `dsh-tui-command-trees` 行，随附的 dsh-tui 组合包自带）。

验证：

```sh
dsh --profile dsh-tui --dump-config   # 显示带 advisor 配置行的 "# == dsh-advisor" 层
dsh --profile dsh-tui
```

卸载：

```sh
dsh plugin --profile dsh-tui remove dsh-advisor
dsh --profile dsh-tui --dump-config   # 确认 dsh-advisor 层已消失
```

## 6. web Settings 暴露

dsh web 的**「插件」页**在组合包自己的页面上渲染该组合包的配置，经 `plugins.bundle.config` 卡片 slot 注册（以组合包包名为 key）。Advisor 卡片（key `dsh-advisor`）通过 dsh 宿主的 apiproxy `describe` 读取 provider 目录（已暴露的 `llm-*` 命名空间），但 advisor 配置只通过**官方 `GatewayService` RPC 通道**读写——它不依赖 apiproxy allowlist（allowlist 仅覆盖模型提供者命名空间 + 产品命名空间：locale / permission / ui-conversation / ui-theme / ui-onboarding / agent-presets）。**上游 dsh 没有注册级 opt-in**（`exposeToWebClients` 不存在于上游 `SettingsRegisterOptions`——已在 pristine 20da39e 快照上核实），因此 `advisor` 命名空间**不在 apiproxy allowlist 上**。插件注册 `AdvisorConfigGateway`（带 `@Remote('get')`/`@Remote('set')` 方法的 `GatewayService`），宿主的 typertGateway 认领 `/api/advisor/get` + `/api/advisor/set`（与 dsh 内建 `goals` 服务同一机制），卡片经 `connection.rpc` 调用它们。进程内写入（`ctx.settings.update`）没有 exposed-namespace 检查，因此在任何提供 GatewayService 通道的 dsh 构建上保存都可用。无需也不施加任何宿主补丁。

## 7. 验证

```sh
dsh --profile web --dump-config   # 显示带 advisor 配置行的 "# == dsh-advisor" 层
dsh --profile web
```

启动后，web 的「插件」页会在 dsh-advisor 组合包页面上渲染 Advisor 卡片；它通过 `/api/advisor/get` + `/api/advisor/set` live 读写 advisor entry config——保存后运行中的会话立即生效。

## 8. 卸载

```sh
dsh plugin --profile web remove dsh-advisor
dsh --profile web --dump-config   # 确认 dsh-advisor 层已消失
```

重启 dsh 会话使卸载生效。
