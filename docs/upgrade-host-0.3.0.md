# 宿主 0.3.x 工具注册表迁移（插件侧说明）

本文件记录 **DSH 0.3.0 对「工具表」接口的重做**，以及本插件为什么要有 `lib/host-tools.js` 这一层。
每条都给出证据出处，方便下次宿主再改时对照。

最后更新：2026-12-13（对应插件 0.1.4）

## 1. 变了什么

| 老接口（0.2.x） | 0.3.0 现状 | 证据 |
| --- | --- | --- |
| `tools.view(scope)` → `{ visible, registrations, knownNames, restrictableNames }` | **删除** | 升级指南 `v0.2.3-alpha.2/tool-registry-roots`：「`executable()`、`definitions()`、`schemas()`、`resolve()` … 均已移除」；`cordis_inspect` 的 `tools` 服务契约里没有 `view` |
| `tools.schemas(scope?)` | **删除**（无替代；官方建议「保留你自己注册的定义」） | 同上；`tools` 契约方法表里没有 `schemas` |
| `tools.executable(name, scope)` | **删除** | 同上 |
| `tools.restrict({ deny })` 只接受 `view.restrictableNames` 里的名字，名字不认识会抛错 | **保留**，且 `deny` 接受任何名字（唯一保留名 `run_code`） | `tools.restrict` 契约：「`deny` accepts any name, so a scope can deny a tool before anything offers it」 |
| `tools.execute({ name, arguments, callId })` 单次形状 | 只认 `ToolBatchInput`：`{ calls, signal, agent? }`；批量返回 `ToolBatchResult` | `tools.execute` 契约 |
| 工具执行器 = `setExecutor()` + `ToolExecutor` | 改为根注册表 `setRoot(registry)`（`ToolRegistry`：`register/include/get/getAll`） | `v0.2.3-alpha.2/tool-registry-roots` |
| `Agent` 在类型上带 `ctx` | 对外类型只声明 `{ id }`（实现里 `agent.ctx` 仍在，agent-loop 自己也在用） | `tools`/`agents` 契约的 `Agent` 声明只有 `id`；`dsh-agent-loop/lib/index.js` 仍有 `this.ctx = this.scope.ctx` |

同时宿主把「按会话作用域读工具表」收敛到**根注册表 + scope**：`ctx.tools.getAll(agent)` 给出**该会话当前可见**的条目，
无参 `ctx.tools.getAll()` 给出**不限作用域的全量目录**；单查用 `ctx.tools.get(name)`。

## 2. 本插件怎么接的

新增 `lib/host-tools.js` 作为**唯一入口**：

```
readHostToolView(tools, agent, { persistedNames? })
  → { line: 'view'|'registry'|'none', source, visible[], restrictable[], known[],
      definitions: Map, resolvedDefinitions: Map, conditional[], executableNames: string[]|null, error? }
```

- **认线只看接口在不在**：有 `view` 函数 ⇒ 老线（0.2.x）；没有 `view`、有 `getAll`/`get` ⇒ 注册表线（0.3.x）；
  两者都没有 ⇒ `none`（fail-open，调用方按「什么都不知道」处理）。
- 老线逐字段透传老语义；读不到 `view` 时退到 `schemas()`（老宿主的退化路，`@@BRANCH schemas`）。
- 新线 `visible = getAll(agent)`、目录与定义 = 无参 `getAll()`、缺定义时逐个 `get(name)`；
  `restrictable = known − 'run_code'`（新宿主上 `deny` 接受任何名字，所以不再有「宿主不让收」这一层数据源）。
- **全链路 fail-open**：任何宿主调用抛错只写 `error` 字段，绝不外抛（让会话少工具是本插件最严重的事故形态）。

`lib/index.js` 里所有宿主工具表读取都收在 `hostViewOf()` 一个函数里（内部调适配层），
不再直接出现 `tools.view(` / `tools.schemas(` / `tools.executable(`。

## 3. 判定口径的随之变化

- **🟡「收不掉」这一态在 0.3.x 上没有数据来源**：`restrict`
  现在接受任何名字（除 `run_code`），所以「宿主不让收」只剩 `run_code` 一族。
  设置页的三态机制保留（老线仍可能遇到宿主拒绝的名字），新线上这一态基本为空。
- **「宿主说真能调起来」**（老线 `executable` 口径）只由老线的 `schemas` 退避分支给出；
  新线返回 `null` = **不可知**，调用方据此**不筛**（宁可多列，也不许把可调的工具藏起来）。

## 4. 验证方式

- 双线契约：`node test/host-tools.test.mjs`（49 条）、`node test/registry-line.test.mjs`（25 条）、
  `node test/settings-payload.test.mjs`（36 条）。
- 老线回归：`node scripts/verify-narrow.mjs`、`verify-list-hidden.mjs`、`verify-proxy-channel.mjs`、
  `verify-ownership-scope.mjs`、`verify-realtime-restrict.mjs`、`verify-boot.mjs`。
- 真机：桌面 0.3.0-rc.1 看 `runtime.json` 的 `restrictApplied` / `denyCount` / `restrictSkipReason`；
  托管 web 的 0.2.x 旧宿主看 `hostLine='view'` 且收窄仍生效（**0.1.4 是这条线的最后一次真机验证**）。
