# 宿主 0.4.0 线兼容对照（0.4.0-alpha.1 / 0.4.0-alpha.2 / 0.4.0-rc.1，插件 0.1.8）

本文件记录 **DeepSeek Harness 0.4.0-alpha.1、0.4.0-alpha.2 与 0.4.0-rc.1** 对插件有影响的宿主侧变化，以及 `dsh-tool-visibility` 0.1.8 的宿主声明口径、哪些地方刻意不改、验证做到了哪一步。2026-12-27 补记：本机实际安装并运行的是 **DSH 0.4.0-rc.1**（用户所说的 0.4.0；候选版，不是 0.4.0 正式版），并补记客户端清单清理与设置页包标题简化口径，见 §7。

最后更新：2026-12-27（对应插件 0.1.8；回修第 2 轮纠正了首版按 semver 默认口径得出的误判，并按队长批准收紧上界；第 3 轮补记隔离无头装载烟测的已做事实与完整真机验收边界；第 4 轮补记本机实际升级到 DSH 0.4.0-rc.1 的加载读数、alpha.3 未单独启动、0.4.0 正式版未安装、旧设置客户端包声明与历史脚本清理，以及设置页包标题只保留「已勾合计」的新口径）

> 一句话：**按宿主的真实口径 `includePrerelease: true`，0.1.7 的旧声明本来就放行 0.4.0-alpha.1 / 0.4.0-alpha.2；本版扩范围是为了覆盖 0.4.0 正式版与已批准的 0.4.0 线，并把上界收紧到能真正挡住 0.4.1 预发布与所有 0.5。接口层面只有「浏览器客户端的旧式点号子服务名」需要双兼容，本版保留旧点号写法；0.4.0-alpha 兼容项本身不需要、也没有改 `lib/*.js`，同版本的 `lib/*.js` 改动属于「新工具默认收起」持久化与保存竞态修复，与本兼容项无关。**

## 1. 版本声明的真实口径：宿主按 `includePrerelease: true` 判定

宿主在 `@deepseek-ai/dsh-app-boot` 的 `src/plugin-compatibility.ts` 里这样判定 `engines.dsh`：

```ts
return range.trim() !== '' && semver.satisfies(runtimeVersion, range, { includePrerelease: true })
```

该文件在已解包的 0.3.0-rc.5、0.4.0-alpha.1、0.4.0-alpha.2 三个已发布包里逐字节相同（sha256 前缀 `3aaddccc7887`）。`includePrerelease: true` 意味着预发布版本按 semver 优先级直接参与比较，不再套用 node-semver 默认口径（`includePrerelease: false`）里「预发布只在同一 major.minor.patch 的某个比较符带预发布下界时才放行」的限制。

**首版修复草稿与守卫用了 node-semver 默认口径，得出的「0.1.7 因版本声明拒绝加载 0.4.0-alpha」结论是错的。** 按宿主口径重算：

| 事实 | 宿主口径（`includePrerelease: true`）下的结果 |
| --- | --- |
| 0.1.7 旧声明里的第三段 `>=0.3.0-0 <0.4.0` | **本来就放行 `0.4.0-alpha.1` 与 `0.4.0-alpha.2`**；所有 0.4.0 预发布（含 `0.4.0-alpha.0`、`0.4.0-rc.1`）都 `< 0.4.0` 且 `>= 0.3.0-0`，一并被旧段放行 |
| 0.1.7 旧声明真正拒绝什么 | `0.4.0` **正式版**（`0.4.0` 不小于 `0.4.0`）以及 `0.4.1-alpha.1`、`0.4.1` 等之后的所有 0.4.x —— 属于「声明过窄 → 正式版/后续 0.4.x 装不上」 |
| 草稿上一版候选上界 `>=0.4.0-alpha.1 <0.5.0` | 在宿主口径下**接受 `0.5.0-alpha.1`**（`0.5.0-alpha.1` 小于 `0.5.0`），等于对 0.5.0 预发布敞开 —— 已废弃，不能再用 |
| 0.1.8 的 0.3.x 段 `>=0.3.0-0 <0.4.0-0` | 继续放行 0.3.x 全段（如 `0.3.0-rc.5`、`0.3.9`）；上界收紧后旧段不再顺带接受任何 0.4.0 预发布（`0.4.0-0`、`0.4.0-alpha.0` 等均被拒） |
| 0.1.8 的新段 `>=0.4.0-alpha.1 <0.4.1-0` | 放行 `0.4.0-alpha.1`、`0.4.0-alpha.2`、`0.4.0-rc.1`、`0.4.0` 正式版；拒绝更早的 `0.4.0-0` / `0.4.0-alpha.0`，拒绝 `0.4.1-alpha.0` / `0.4.1-alpha.1` 等 0.4.1 预发布与 `0.4.1` 及之后的版本，拒绝所有 `0.5.0-*` 预发布与 `0.5.0`（`0.5.0-0` 是 0.5.0 预发布里优先级最低的一个，新段上界 `<0.4.1-0` 连它也不收） |

**结论口径：** 0.1.7 的声明在宿主口径下本来就放行 `0.4.0-alpha.1` / `0.4.0-alpha.2`；本版扩范围是为了覆盖 0.4.0 正式版与已批准的 0.4.0 线，并把上界收紧到能真正挡住 `0.4.1` 预发布与所有 0.5（新段 `>=0.4.0-alpha.1 <0.4.1-0`，旧 0.3.x 段同步收紧为 `<0.4.0-0` 以免旧段顺带放行 0.4.0 预发布）。`0.4.0-alpha.0` 既不在新段下界内、也不再被旧段接受。

`engines.dsh` 的权威值只在 `package.json` 一处；本文件和 README 只写口径与结论，不复制完整范围字面量（仓库自检 `verify-route-admit` ⑧.1 会核对「完整原值全仓只出现一次」）。

| 插件版本 | `engines.dsh` 口径 | 0.4.0-alpha.1 | 0.4.0-alpha.2 | 0.4.0 正式版 | 0.5.0-alpha.1 |
| --- | --- | --- | --- | --- | --- |
| 0.1.7（旧） | 旧三段，第三段上界 `<0.4.0`（在宿主口径下顺带涵盖全部 0.4.0 预发布） | `true`（旧声明本来就放行） | `true`（旧声明本来就放行） | `false`（声明过窄，正式版装不上） | `false` |
| 0.1.8（本版） | 0.2.2 / 0.2.3 两线原样；0.3.x 段收紧为 `>=0.3.0-0 <0.4.0-0`；新增 `>=0.4.0-alpha.1 <0.4.1-0` | `true` | `true` | `true` | `false`（`0.5.0-0`、`0.5.0-alpha.0`、`0.5.0` 也均为 `false`） |

新范围同时放行 `0.3.0-rc.5`（0.3.x 线的桌面宿主）、`0.4.0-alpha.1`、`0.4.0-alpha.2`、`0.4.0-alpha.3`、`0.4.0-rc.1`（本机当前真机加载环境，候选版，不是正式版）、`0.4.0` 与 0.4.0 线从 `alpha.1` 起的预发布；拒绝 `0.4.0-0`、`0.4.0-alpha.0`、`0.4.1-alpha.0`、`0.4.1-alpha.1`、`0.4.1`、`0.5.0-0`、`0.5.0-alpha.0`、`0.5.0-alpha.1`、`0.5.0` 与 `0.2.1`；旧两段的 0.2.2 / 0.2.3 预发布与 0.3.x 支持没有被删掉。整张矩阵由离线守卫 `scripts/verify-host-compat.mjs` 按宿主口径（`includePrerelease: true`）逐项断言；开发时用 node-semver 7.8.5 以同一口径 `{ includePrerelease: true }` 对过同一张表。

## 2. 宿主改了什么（已发布包静态核对结论）

版本声明口径的修正只影响 `engines.dsh` 的放行矩阵，不改变下面的接口层结论。

### 2.1 0.4.0-alpha.1：Cordis 关联子服务名从点号改为冒号

- 0.4.0-alpha.1 起，Cordis 关联子服务的声明名从 `remote.pluginInventory` 这种**点号**写法改成 `remote:pluginInventory` 这种**冒号**写法。
- alpha.1 随包的是 **Cordis 4.2.2-alpha.3**，alpha.2 随包的是 **Cordis 4.2.2-alpha.4**：两者仍然**静默把旧式点号规范化成冒号**，旧写法还能用，但已经是废弃写法。
- 0.3.x 随包的是 **Cordis 4.2.1**，它**只认点号**，不认识冒号写法。

### 2.2 0.4.0-alpha.2：std:timer、事件选项、agentLoop.create 等变更

- 相对 alpha.1，alpha.2 还改了 `std:timer`、事件选项（`ctx.on` 的第三参形态）与 `agentLoop.create` 等宿主内部接口。
- 这三类变更**不影响本插件**，理由逐项写在下面的矩阵里，并由离线守卫从 `lib/*.js` 去注释后的可执行代码里检测，而不是只在文档里口头声明。

## 3. 影响矩阵

| 宿主变化 | 本插件现状（0.1.8） | 影响判断 | 证据 / 守卫检测 |
| --- | --- | --- | --- |
| 宿主按 `includePrerelease: true` 判定 `engines.dsh`；旧的 `<0.4.0` 上界在宿主口径下顺带放行 0.4.0 预发布，却挡 0.4.0 正式版与 0.4.1+ | `package.json`：0.2.2 / 0.2.3 两线原样；0.3.x 段收紧为 `<0.4.0-0`；新增 `>=0.4.0-alpha.1 <0.4.1-0` | 旧声明本来就放行 0.4.0-alpha.1/alpha.2，但**声明过窄 → 0.4.0 正式版与后续 0.4.x 装不上**，且旧段顺带接受了 0.4.0-alpha.0 等未核实预发布；新声明覆盖 0.4.0 线到正式版为止，0.4.1 预发布与所有 0.5 均为 `false` | 第 ① 组：按 `includePrerelease: true` 断言旧声明对 alpha.1/alpha.2/alpha.0 为 `true`、对 0.4.0/0.4.1-alpha.1 为 `false`；新声明放行 0.3.0-rc.5/alpha.1/alpha.2/rc.1/0.4.0，拒绝 0.4.0-alpha.0/0.4.1-alpha.0/0.4.1-alpha.1/0.5.0-0/0.5.0-alpha.1/0.5.0 |
| Cordis 关联子服务名改冒号（alpha.1/2 仍规范化旧点号；0.3.x 只认点号） | 浏览器客户端 `lib/settings-page.js` 的 `inject` 仍是 `['slots','locale','configForms','remote','remote.pluginInventory']` | **保留旧式点号写法**，不改 `remote:pluginInventory` | 第 ② 组：从源码解析 `inject` 数组，逐项断言等于上述清单，含 `remote.pluginInventory`，且没有任何带冒号的服务键 |
| 插件服务端注入（`lib/index.js`） | `export const inject = ['tools']`，只注入工具表服务 | 不受子服务名改名影响 | 第 ③ 组：解析 `export const inject`，必须只有 `['tools']` |
| `std:timer` 变更 | 不注入宿主 timer；`lib/` 运行时代码用全局 `setTimeout` / 本地 timers 兜底，没有 `ctx.setTimeout` / `ctx.timer` 调用 | **不影响** | 第 ③ 组：去注释后扫 `lib/*.js`，`std:timer` / `ctx.setTimeout` / `ctx.timer` / `optionalService(ctx,'timer')` 零命中 |
| 事件选项变更（`ctx.on` 第三参） | 全部 `ctx.on(...)` 调用只有两个实参：事件名 + 监听器 | **不影响** | 第 ③ 组：提取全部 `ctx.on` 调用（当前 6 个），断言恰好两个实参、没有第三参、没有布尔第三参 |
| `agentLoop.create` 变更 | 插件不创建代理 / agent loop；运行时代码没有 `agentLoop`，也没有 `agents.create` / `agents.spawn` / `agents.fork` 调用 | **不影响** | 第 ③ 组：去注释后扫 `lib/*.js`，上述模式零命中 |
| 工具表、系统提示、配置编辑、设置表单、槽位、语言、网页准入、插件清单远端接口调用形状 | 对 alpha.1 / alpha.2 已发布包的静态核对结论：这些接口的调用形状未被破坏；0.4.0-alpha 兼容项本身不需要、也没有因它们修改任何 `lib/*.js`（同版本 `lib/*.js` 改动属于新工具默认收起修复）。隔离无头装载烟测只到启动加载与 8 个注册全部 ok，未实际调用这些接口 | 预期可用，**待完整真机/界面验收确认** | 离线守卫只锁住「没有改用不兼容写法」与文档口径；隔离烟测只证明装得上、加载得出、注册全成，不能替代完整真机接口/UI 验收 |

## 4. 为什么保留旧点号写法（而不用冒号，或两个都写）

1. **0.3.x 只认旧点号。** 0.3.x 线（如 0.3.0-rc.5 桌面宿主）随包的 Cordis 4.2.1 不认 `remote:pluginInventory`；如果直接把客户端 `inject` 改成仅新式冒号键，0.4 alpha 也许能起，但 0.3.x 的设置页会立刻失去插件清单通道 —— 这是本版绝不能接受的回归。
2. **0.4.0-alpha.1 / alpha.2 仍兼容旧点号。** 两者随包的 Cordis（4.2.2-alpha.3 / alpha.4）仍会把旧点号静默规范化成冒号，旧写法在 alpha.1/2 上照常解析。保留旧点号是当下唯一能同时覆盖 0.3.x 与 0.4.0-alpha.1/alpha.2 的写法。
3. **不改成「两个都写」。** 冒号键在 0.3.x 上不是已知服务名，混着写既没有已核实收益，又把一个会随宿主版本变化的双声明带进设置页；等以后真的放弃 0.3.x、且新 Cordis 不再兼容点号时，再按那时的宿主文档单独迁移并做真机验证。
4. **这是有期限的兼容写法。** 旧点号已被标记为废弃；升级到后续 0.4 正式版或新主线时，必须重新核对 Cordis 是否仍规范化旧点号。离线守卫会盯住「没有偷换成仅新式冒号键」这一点；真要换写法时，守卫会红，提醒先补新宿主证据与 0.3.x 退场方案。

## 5. 验证方式与边界（已完成的不缩小，未做的不写成已通过）

**已经做的（离线、确定性，可重跑，以及一次隔离无头装载烟测）：**

- `node scripts/verify-host-compat.mjs`：按宿主口径（`includePrerelease: true`）断言版本声明矩阵、客户端 `inject` 旧点号、运行时源码三类变更检测、README / 中文说明 / 平台矩阵 / 本文件 / CHANGELOG 的版本与精确口径（含本节「已做 / 未做」的原文锚定与否定断言）。
- 既有回归由 `node scripts/run-all-checks.mjs` 统一跑（含单元测试）。**本版确实改了 `lib/*.js` 运行时源码，但那是「新工具默认收起」持久化与保存竞态修复（见 CHANGELOG 0.1.8），与 0.4.0-alpha 兼容无关；0.4.0-alpha 兼容项本身不改运行时**——保留旧点号写法不需要改 `lib/settings-page.js`，也没有为 alpha 改动任何运行时源码。
- **隔离无头装载烟测（已执行）**：在隔离的 `DSH_HOME` 下分别安装 `@deepseek-ai/dsh` 0.4.0-alpha.1 与 0.4.0-alpha.2，profile 用 link 指向本仓源码；两个 alpha 宿主都成功加载插件 0.1.8，`boot.json` 实读一致：`version=0.1.8`、`enabled=true`、`narrow=true`、`hostLine=registry`、8 个注册全部 ok（`sessionRegistryHook`、`preExecuteHook`、`preStepHook`、`metaListTool`、`metaInvokeTool`、`catalogSectionHook`、`providerHook`、`restrictHook`）、`restrictFailed=null`、`ownership.ready=true`（`tools=3`、`packages=1`、`errors=0`、`degraded=false`）。这次烟测**没有 LLM 凭据、没有 Web/设置页交互**：`restrictApplied=0`、`agentsSeen=0`，收窄没有实际触发；设置页/统计路由未点（not-tried、no-webServer），浏览器端取数未验。

**没有做的（如实写明）：**

- **未做完整真机 / 界面 / 收窄 / 代理全链路验收。** 隔离无头装载烟测只证明「装得上、启动加载得出、注册全成」（8 个注册全部 ok）；它没有 LLM 凭据也没有 Web/设置页交互，`restrictApplied=0`、`agentsSeen=0`，因此收窄没有实际触发，首条收窄请求、设置页 UI、设置/统计路由、浏览器端取数以及代理全链路都未验。不得把这次隔离无头烟测当作完整真机验收结论，也不得据此声称界面、收窄、代理等未测项已获验收。
- 因此本文件里「alpha.1/2 下工具表 / 系统提示 / 配置编辑 / 设置表单 / 槽位 / 语言 / 网页准入 / 插件清单远端接口调用形状未被破坏」是**对已发布包的静态核对结论**，不是真机验收结论；0.1.8 的 0.4.0-alpha 兼容属于「声明范围覆盖、按已发布包静态核对预期可用，隔离无头烟测确认可加载」；完整真机/界面/收窄/代理验收仍待后续在具备 LLM 凭据的真实或隔离桌面环境补做。
- 0.3.x 线的真机证据以既往版本记录为准（0.1.7 在桌面 0.3.x 上验过）；本版 0.1.8 的离线守卫通过同样不等于 0.3.x 真机复验通过。
- 以上边界也写在 `README.md`、`docs/README.zh.md` 顶部与 `docs/platform-matrix.md`，口径一致。
- 2026-12-27 补记：本机真实的桌面宿主是 DSH 0.4.0-rc.1（候选版，不是 0.4.0 正式版；用户所说的 0.4.0），它当前从主仓检出加载了插件 0.1.8，boot.json / runtime.json 实读见 §7；但这只是当前主仓字节的加载与运行时计数读数，本轮 worktree 里的设置页包标题简化与客户端清单/依赖清理改动尚未集成回主仓、尚未重载宿主，集成后的真机重载与网页端设置页最终点验由队长收尾、尚未进行；`0.4.0-alpha.3` 未单独启动、只有离线守卫的版本矩阵核对，`0.4.0` 正式版仅矩阵可接受、未安装；这些都不构成完整真机/界面/收窄/代理全链路验收。

## 6. 相关文件

- `package.json`：`version` 0.1.8；`engines.dsh` 唯一权威声明。
- `lib/settings-page.js`：客户端 `inject` 所在处；0.4.0-alpha 兼容项本身不需要改它（保留 `remote.pluginInventory`）；同版本对该文件的改动属于「新工具默认收起」保存竞态修复，与本兼容项无关。
- `scripts/verify-host-compat.mjs`：本兼容对照的离线守卫。
- `README.md`、`docs/README.zh.md`：顶部版本 / 宿主支持说明。
- `docs/platform-matrix.md`：平台支持事实来源；0.4.0-alpha.1 / alpha.2 两行如实分层记录「隔离无头装载烟测通过（仅启动加载/注册；非完整真机验收）」，收窄与设置页 UI 列仍为「未验」；2026-12-27 增补 0.4.0-rc.1 本机真机加载行，以及 alpha.3 未单独启动、0.4.0 正式版仅矩阵可接受未安装两行。
- `CHANGELOG.md`：0.1.8 中英文完整段落。
- `docs/upgrade-host-0.3.0.md`：上一轮宿主迁移（0.2.x → 0.3.x 工具注册表）说明，仍是 0.3.x 线的对照依据。
- `docs/measurements/2026-12-27-0.1.8-宿主0.4与包标题简化.md`：本轮宿主 0.4.0-rc.1 读数、包标题简化与客户端清单清理的实测记录（含尚待队长收尾的边界）。

## 7. 2026-12-27 补记：本机实际升级到 DSH 0.4.0-rc.1（用户所说的 0.4.0）与客户端清单清理

**实际安装与运行环境。** 本机桌面应用本体（`app.asar` 与 `primary-runtime`）以及已安装的 `@deepseek-ai/dsh`、`dsh-app-boot`、`dsh-base`、`dsh-web-app`、`dsh-desktop-host` 等包均为 `0.4.0-rc.1`（候选版，不是 `0.4.0` 正式版；t8 复核更正：本机没有名为 `dsh-desktop-runtime` / `dsh-desktop` 的已安装包名），运行进程来自该安装；profile 里 `dsh-tool-visibility` 以 `link:` 指向主仓检出，运行中的宿主加载的是插件 `0.1.8`（`lib/index.js` 与 profile 软链逐字节一致，sha256 `CE5D0A41EF68AC8BE71F6EC3A87201F499E5E79BAE9587CD468BB698B7877FC`）。boot.json / runtime.json 实读：`version=0.1.8`、`sourceFingerprint=sha256:2fde16f4f574ddb4890cc10f448592f3bc8de008f555944929515540e78747c8`、`loadedAt=2026-12-27T11:36:29.427Z`、`instanceId=11992@2026-12-27T11:36:28.627Z#1`、`hostLine=registry`、`restrictFailed=null`、`restrictApplied=41`、`denyCount=189`、`keptCount=38`、`agentsInstalled=6`；`verify-source-identity.mjs --require` 经共享沙箱退出码 0（boot/runtime 落盘指纹均与当前源码一致）。其中 `restrictApplied=41`、`denyCount=189`、`keptCount=38`、`agentsInstalled=6` 是 t1 在加载时刻（`loadedAt=2026-12-27T11:36:29.427Z`）实读的时点快照，运行期计数会随会话变化，不是固定值。这是主仓 `93a6f5d` 的字节；本轮 worktree 里的设置页文案与客户端清单改动尚未集成、尚未重载，宿主当前加载的还不是本轮改动后的字节；集成后的真机重载、网页端设置页最终点验由队长收尾，尚未进行，本记录不预先声称通过。

**版本门槛、官方兼容函数矩阵核对与「实际加载运行」分开看。** `engines.dsh` 保持原值不改动，仍为 0.2.2 / 0.2.3 两线原样 + 0.3.x 段 `>=0.3.0-0 <0.4.0-0` + 新段 `>=0.4.0-alpha.1 <0.4.1-0`。离线守卫按宿主 `includePrerelease: true` 口径逐项核对：接受 `0.4.0-alpha.1`、`0.4.0-alpha.2`、`0.4.0-alpha.3`、`0.4.0-rc.1` 与 `0.4.0` 正式版；拒绝 `0.4.1-alpha.0`、`0.4.1-alpha.1`、`0.4.1-rc.1`、`0.4.1` 等 0.4.1 预发布/正式版以及 `0.5.0-0`、`0.5.0-alpha.0`、`0.5.0-alpha.1`、`0.5.0-rc.1`、`0.5.0` 等所有 0.5。各版本实际做到哪一步：`0.4.0-alpha.1` 与 `0.4.0-alpha.2` 只在隔离 `DSH_HOME` 下做过无头装载烟测（仅启动加载与注册，无 LLM 凭据、无 Web/设置页交互）；`0.4.0-alpha.3` 未单独启动，只有离线守卫的版本矩阵核对；`0.4.0-rc.1` 是本机当前真机加载环境（上面一段的 boot.json / runtime.json 读数，属于 0.4.0-rc.1 上加载 0.1.8，设置页最终界面点验仍待集成后由队长完成）；`0.4.0` 正式版仅矩阵可接受，本机未安装、未加载；`0.4.1` 预发布及 0.5 被声明范围拒绝。

**旧式点号服务键为什么仍保留。** 浏览器客户端 `lib/settings-page.js` 的 `inject` 仍声明 `remote.pluginInventory`（旧式点号 Cordis 子服务名）：0.3.x 的 Cordis 4.2.1 只认点号，保留它是 0.3 兼容的需要；本机 0.4.0-rc.1 实际加载了带该旧点号声明的 0.1.8（boot.json 读数见上，`restrictApplied=41`），与「0.4 仍接受旧点号」的静态结论一致。这是将来升级到不再兼容点号的新宿主时必须迁移的未来风险，不是当前故障，本轮不改。

**已删除的旧设置客户端包声明与历史脚本。** `package.json` 的 `dsh.client.inject` 不再保留早已被宿主删除的旧设置客户端包 `@deepseek-ai/dsh-client-ui-settings-plugins`（真实 0.4.0-rc.1 安装里不存在该包），只保留实际使用的四个客户端包 `@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-locale`、`@deepseek-ai/dsh-client-ui-settings`、`@deepseek-ai/dsh-api-remotes`。会把它写回 `package.json` 且写死主仓绝对路径的历史一次性脚本 `scripts/fix-client-inject.cjs` 已删除；`scripts/verify-no-local-paths.mjs` 里它的 LEGACY-SCRATCH 白名单例外已移除（其余 18 条白名单原样）。`scripts/verify-host-compat.mjs` 增加客户端清单守卫，禁止旧包名回流、禁止该脚本回流，并保留四个实际依赖的逐项断言。

**设置页包标题口径（同版本合并改动）。** 常驻勾选列表每个包组头的第二行不再单独显示整组总调用次数：有生效统计结果时只显示「N 个工具 · 已勾 n · 已勾合计 K 次调用」，没有统计结果时只显示「N 个工具 · 已勾 n」。工具行调用次数、排序口径、统计行为、显隐判定与保存逻辑不变。
