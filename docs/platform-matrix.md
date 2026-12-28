# 平台支持矩阵

本文件是本插件**每一端到底验过没有**的事实来源。

> **规矩**：这里写「未验」的端，**不许**在 README / CHANGELOG / Release 正文 / 市场简介里说成「支持」。
> 改了行为（尤其是某一端的专属路径）就要回来更新这一行。

最后更新：**2026-12-27**（对应 0.1.8；宿主 `engines.dsh` 口径按真实 `includePrerelease: true` 修正并收紧上界；0.4.0-alpha.1 / alpha.2 已完成静态核对、离线守卫与隔离无头装载烟测——两 alpha 均加载成功、8 个注册全部 ok；烟测无 LLM 凭据、无 Web/设置页交互，`restrictApplied=0`、`agentsSeen=0`，收窄与 UI 未验，不是完整真机验收；2026-12-27 补记：本机桌面实际安装并运行的是 DSH 0.4.0-rc.1（候选版，不是 0.4.0 正式版；用户所说的 0.4.0），运行中的宿主从主仓检出加载了插件 0.1.8，boot.json / runtime.json 实读 version=0.1.8、hostLine=registry、restrictFailed=null、restrictApplied=41、denyCount=189、keptCount=38、agentsInstalled=6（以上运行期计数为 t1 在 loadedAt=2026-12-27T11:36:29.427Z 加载时刻实读的时点快照，会随会话变化，不是固定值）；本轮 worktree 改动集成后的重载与网页端最终点验尚未进行，由队长收尾；桌面 0.3.x 与托管 web 0.2.x 的「已验」仍是 0.1.7 及更早的真机读数）

> 读数分两处：2026-12-06 的真机实测记录在 [`docs/measurements/2026-12-06-tool-visibility-010.md`](measurements/2026-12-06-tool-visibility-010.md)；更早一轮的收窄读数见下面第 2 节。

## 1. 总表

| 端 | 装法 | 插件能被宿主加载 | 收窄真的生效 | 设置页 UI 实际点过 |
| --- | --- | --- | --- | --- |
| **Windows 桌面版 DSH 0.2.x**（`restartMode: app`） | profile 里 `link:` 软链到本仓 | **已验** | **已验** | **已验** |
| **Windows 桌面版 DSH 0.3.0-rc.1（注册表线）** | profile 里 `link:` 软链到本仓 | **已验** | **已验**（0.1.5 读数：`hostLine=registry`、`restrictApplied>0`、`denyCount=59`、`restrictFailed=null`；`verify-live-narrow` 10/10） | **已验**（`/settings` 与 `/stats` 均 200 且有数据；代理调 `glob`/`read` 有真实结果） |
| **DSH 0.4.0-alpha.1（0.4.0 线；隔离无头装载烟测已做，非完整真机验收）** | 隔离 DSH_HOME + profile link 本仓源码（无 LLM 凭据、无 Web；未在真实桌面 profile 安装） | 隔离无头装载烟测通过（仅启动加载/注册：boot.json version=0.1.8、enabled/narrow=true、hostLine=registry、8 个注册全部 ok、restrictFailed=null、ownership.ready=true；不是完整真机验收） | 未验（无 LLM 凭据：restrictApplied=0、agentsSeen=0；收窄首请求未触发、未验） | 未验（无头、无 Web/设置页交互；设置/统计路由未点，浏览器端取数未验） |
| **DSH 0.4.0-alpha.2（0.4.0 线；隔离无头装载烟测已做，非完整真机验收）** | 隔离 DSH_HOME + profile link 本仓源码（无 LLM 凭据、无 Web；未在真实桌面 profile 安装） | 隔离无头装载烟测通过（仅启动加载/注册：boot.json version=0.1.8、enabled/narrow=true、hostLine=registry、8 个注册全部 ok、restrictFailed=null、ownership.ready=true；不是完整真机验收） | 未验（无 LLM 凭据：restrictApplied=0、agentsSeen=0；收窄首请求未触发、未验） | 未验（无头、无 Web/设置页交互；设置/统计路由未点，浏览器端取数未验） |
| **DSH 0.4.0-rc.1（0.4.0 线候选版；本机当前真实桌面加载环境，2026-12-27 读数）** | 真实桌面 profile `link:` 主仓检出（当前加载的是主仓 `93a6f5d` 的 0.1.8 字节；本轮 worktree 改动尚未集成重载） | **已验（rc.1 真机加载读数）**：boot.json / runtime.json 实读 `version=0.1.8`、`hostLine=registry`、`restrictFailed=null`、`restrictApplied=41`、`denyCount=189`、`keptCount=38`、`agentsInstalled=6`（上述运行期计数为加载时刻实读快照，会随会话变化，不是固定值）；`verify-source-identity.mjs --require` 退出码 0（落盘指纹与当前主仓源码一致）。这是 rc.1 候选版上的当前真机加载，不是 0.4.0 正式版；集成本轮改动后的重载与网页端最终点验由队长收尾、尚未进行 | 未验（仅运行时诊断计数：`restrictApplied=41`、`denyCount=189`、`keptCount=38`、`restrictFailed=null` 为加载时刻实读快照、非固定值、已落盘；会话请求头/首条收窄请求未逐条复验） | 未验（rc.1 设置页实际点选尚未做；本轮包标题简化集成后的网页端最终点验由队长收尾、尚未进行） |
| **DSH 0.4.0-alpha.3（0.4.0 线；未单独启动，仅离线版本矩阵核对）** | —（未单独安装；未在真实桌面 profile 或隔离宿主启动） | 未验（仅离线守卫的版本矩阵接受；未启动加载） | 未验（未启动） | 未验（未启动） |
| **DSH 0.4.0 正式版（0.4.0 线；仅矩阵可接受，本机未安装）** | —（本机未安装） | 未验（仅离线守卫的版本矩阵接受；未安装、未加载） | 未验（未安装） | 未验（未安装） |
| 托管 `dsh web`（WSL + systemd，**0.2.x 旧宿主**） | profile 里 `link:` 软链到本仓 | **已验** | **已验**（`hostLine=view`、`restrictApplied=2`、`denyCount=1`、`restrictFailed=null`；0.1.5 回归） | **已验**（两页均 200 且有数据；**全局设置入口在该实例的宿主 UI 上不可达**，保存改为「profile 真落盘」取证） |
| 托管 `dsh web`（Windows 宿主） | — | 未验 | 未验 | 未验 |
| 原生 Linux `dsh web`（无 systemd） | — | 未验 | 未验 | 未验 |
| npm 发布件（非 `link:` 安装） | — | 未验 | 未验 | 未验 |

> **0.1.4 起的两条宿主线**：0.2.x 走 `tools.view()`（老线），0.3.x 走注册表 `getAll()` / `get()`（新线）。
> **0.1.4 是最后一次在真机验证 0.2.x 线**（上表里的「托管 web」那一行）；0.1.5 起在 0.3.x 线上维护和验证，0.1.8 起声明范围继续保留 0.2.2 / 0.2.3 旧线与 0.3.x 线，并按宿主 `includePrerelease: true` 口径覆盖到 0.4.0 线（0.4.0-alpha.1 / alpha.2 直到 0.4.0 正式版；排除 0.4.0-alpha.0、0.4.1 及其后的版本与所有 0.5）。**声明覆盖不等于完整真机验收**：0.4.0-alpha.1 / alpha.2 已做静态核对、离线守卫与隔离无头装载烟测（两 alpha 均加载成功、8 个注册全部 ok；无 LLM 凭据、无 Web/设置页交互，restrictApplied=0，收窄未实际触发）；上表两行只在「插件能被宿主加载」列记隔离无头烟测事实（仅启动加载/注册，不是完整真机验收），收窄与设置页 UI 两列仍为「未验」，不等于完整真机/界面验收。0.4.0 正式版未在真机运行（0.4.1 及以后不在声明范围内，也不放行）。
>
> **0.1.6 的读数边界（重要）**：0.1.6 **不改变插件行为**（只改诊断自检的口径、仓库检查的分组方式、文档里条数的来源）。所以上表两行「已验」的真机读数仍然是 **0.1.5 那一次**的结论，不因 0.1.6 而升级；0.1.6 自己只做了代码级校验，记录见 [`docs/measurements/2026-12-13-0.1.6-交付验证.md`](measurements/2026-12-13-0.1.6-交付验证.md)。**在 0.1.6 上重跑两端真机之前，不许把这两行读成「0.1.6 两端已验」。**
>
> **0.1.7 的读数边界（重要）**：0.1.7 修的是 0.3.x 注册表线上「晚出现的隐藏工具在第一次请求露头、下一步才被收掉」的问题。桌面端（0.3.x）真机验证通过：宿主加载 0.1.7（源码指纹 `0e7061d9…`）后，被唤醒的队长会话（40 个工具）与团队成员会话（30 个工具）第一条请求头都不含 `web_fetch` / `web_search`，常驻基线零缺失、隐藏其它工具零命中；修复前旧字节下同一只读脚本 4/4 FAIL。托管 web（WSL，0.2.2-rc.2，view 线）在 0.1.7 上做了**完整界面实测**（ego-browser 真实点击 + 截图 + 节点原文）：设置页打开（69 工具 / 隐藏 0）、真实取消 `release_board` 常驻（68 / 隐藏 1）、点保存（页面「已保存，下一轮对话就生效 (宿主表单已接受，且已写进持久配置（插件快照已刷新）)」）、宿主 profile 落盘 `hiddenTools:[release_board]` 且 `restrictApplied=4 / denyCount=1 / keptCount=44 / restrictFailed=null`；坏请求被拒（400/415/405）；勾回常驻并保存后 profile 与测试前**逐字节相同**（sha256 `86dfb48a…`），`hiddenTools:[]`。**0.1.7 的「提前封禁」新行为只属 0.3.x 注册表线**，web 端 0.2.x 老线只验到「0.1.7 加载 + 设置页真实点击可读可写 + 收窄计数随勾选变化 + 还原干净」。记录见 [`docs/measurements/2026-12-15-0.1.7-真机验证.md`](measurements/2026-12-15-0.1.7-真机验证.md)。
>
> **0.1.8 的读数边界（重要）**：0.1.8 已完成对已发布宿主包的静态核对、离线确定性守卫（`node scripts/verify-host-compat.mjs` 按宿主 `includePrerelease: true` 口径断言）与隔离无头装载烟测：在隔离的 `DSH_HOME` 下分别安装 `@deepseek-ai/dsh` 0.4.0-alpha.1 与 0.4.0-alpha.2、profile 用 link 指向本仓源码，两个宿主均成功加载插件 0.1.8（boot.json 实读 version=0.1.8、enabled/narrow=true、hostLine=registry、8 个注册全部 ok、restrictFailed=null、ownership.ready=true）。**该烟测无 LLM 凭据、无 Web/设置页交互：restrictApplied=0、agentsSeen=0，收窄没有实际触发；首条收窄请求、设置页 UI、设置/统计路由与浏览器端取数都未验。未做完整真机/界面/收窄/代理全链路验收，不得把隔离无头烟测当作完整真机/界面/收窄/代理验收结论。** 上表两行保持分层记录（仅加载列记隔离无头烟测，收窄与 UI 列未验）；0.3.x 的「已验」读数仍属 0.1.7 及更早版本，不是 0.1.8 的真机复验结论。对照说明见 [`docs/upgrade-host-0.4.0.md`](upgrade-host-0.4.0.md)。2026-12-27 补记：本机桌面实际安装并运行的是 DSH 0.4.0-rc.1（候选版，不是 0.4.0 正式版；用户所说的 0.4.0），运行中的宿主从主仓检出加载了插件 0.1.8（boot.json / runtime.json 实读 version=0.1.8、hostLine=registry、restrictFailed=null、restrictApplied=41、denyCount=189、keptCount=38、agentsInstalled=6）—— 这是 rc.1 上当前真机加载的读数，不是完整真机验收；本轮 worktree 改动集成后的重载与网页端设置页最终点验尚未进行，由队长收尾。版本门槛与实际加载分开看：离线守卫矩阵接受 0.4.0-alpha.1、0.4.0-alpha.2、0.4.0-alpha.3、0.4.0-rc.1 与 0.4.0 正式版，拒绝 0.4.1 预发布及所有 0.5；实际加载上 0.4.0-alpha.1 / alpha.2 只做过隔离无头装载烟测，alpha.3 未单独启动，rc.1 是本机当前真机加载环境，0.4.0 正式版仅矩阵可接受、未安装。旧式点号服务键 remote.pluginInventory 保留是 0.3 兼容需要且 0.4.0-rc.1 仍接受它，属于未来迁移风险而非当前故障。客户端清单不再保留已被宿主删除的旧设置包声明；会把它写回且写死主仓路径的历史一次性脚本 scripts/fix-client-inject.cjs 已删除，scripts/verify-no-local-paths.mjs 的本地路径白名单例外也已移除（其余 18 条白名单保留）。上述运行期计数为 t1 在加载时刻实读的时点快照，会随会话变化，不是固定值。

## 2. 每一格凭什么这么说（可重跑的读数）

### Windows 桌面版 DSH

| 项 | 结论 | 依据（命令 + 读数） |
| --- | --- | --- |
| 能被宿主加载 | 已验 | `node scripts/verify-boot.mjs` 绿；`node scripts/verify-host-link.mjs` 绿 —— 后者证明宿主加载的**就是本仓这份源码**（软链 + 哈希一致）。 |
| 收窄真的生效 | 已验 | `node scripts/verify-live-narrow.mjs` 退出码 0，结论「通过（过 9 条 / 不过 0 条）」，读数时间 2026-12-05T13:55:09Z：`restrictApplied=42`、`denyCount=154`、`keptCount=37`、`restrictFailed=null`、`restrictSkipReason=null`；会话归档里模型实际收到的请求头工具数 **42**。 |
| 设置页 UI | 已验 | 2026-12-06 真机点击（读数见 [`docs/measurements/2026-12-06-tool-visibility-010.md`](measurements/2026-12-06-tool-visibility-010.md) 第 3 节）：设置页 7 个勾选框逐个真鼠标点过 —— 锁的 3 个（`tool_visibility_list` / `tool_visibility_invoke` / `ask_user_question`）读数 `disabled=true`、`checkedAfter=true`、`changed=false`；可收的 4 个（`edit` / `write` / `todo_write` / `skill`）读数 `disabled=false`、`changed=true`，点完复原后计数回到 11/153。 |

### 托管 `dsh web`（WSL + systemd）

| 项 | 结论 | 依据（命令 + 读数） |
| --- | --- | --- |
| 能被宿主加载 | 已验 | 2026-12-06 实测（记录见上）：web profile 里 `node_modules/dsh-tool-visibility` 是指向本仓的软链，`lib/index.js` / `lib/client.js` / `lib/policy.js` 的 sha256 与源码侧逐份相同；web 宿主自己写的 `runtime.json` 里有 `version= 0.1.0` 与 `lockedCount= 3`，设置页也渲染出了本插件注册的两个元工具。 |
| 收窄真的生效 | 未验 | web 端**没有**拿到桌面端那种「会话归档里模型实际收到的请求头工具数」读数；web 端只验到**宿主诊断层**（收窄确实跑了、锁名单 = 3、`edit` / `write` 仍在可见集里）。**这一格仍写未验** —— 把「诊断层有读数」写成「验过」是最严重的谎。 |
| 设置页 UI | 已验 | 2026-12-06 真机点击：web 端同样 7 个勾选框都点过，结果与桌面端一致 —— 锁的 3 个 `disabled=true` 不动，4 个可勾（读数见实测记录第 2 节）。 |

### 托管 `dsh web`（Windows 宿主）/ 原生 Linux `dsh web`（无 systemd）

**未验。** 两个原因，按可能性排序：

1. 这两端**一次都没跑过** —— 没有实例、没有页面读数、没有截图。
2. 托管端走的是 `restartMode: command`，与桌面端的 `restartMode: app` **不是同一条代码路径**；桌面端全绿不代表托管端能用。

**在跑通之前**：任何对外文案（README / Release / 市场简介）都**不许**写「支持 web 端」。

### npm 发布件（非 `link:` 安装）

**未验。** 本仓 `package.json` 现在**没有** `private: true`（已按发布准备去掉），但**还没发过 npm 版** —— `npm view dsh-tool-visibility` 返回 `404 Not Found`，「从 npm 装下来的那份」这条路一次都没走过。发版后必须用 npm 装的那份再验一遍加载与收窄。

## 3. 一条读数的时间戳说明

第 2 节里的数字（`denyCount=154`、`keptCount=37`、请求头 42 个工具、点击后的 11/153）取决于**那台机器当下的插件与勾选状态**，换个时间会变 —— 所以矩阵里只把它们当**「当时验过」的证据**，不写进 README 当成产品指标。要拿当下的真读数，重跑 `node scripts/verify-live-narrow.mjs` 即可。

## 4. 怎么把某一格从「未验」改成「已验」

1. 在那一端真实装上本插件（**用 `link:` 装本仓源码**，别用副本）；
2. 按 `dsh-hosted-ui-verify`（托管端）或桌面端实机流程，跑一遍**真实入口**，不许手敲配置里的命令伪造结果；
3. 每一条都写下**可判定的读数**（改了什么 → 旧值 → 新值），并把命令原文贴出来；
4. 回来改这张表，并同步 README / CHANGELOG / Release 正文里对那一端的说法。

**没跑过的端永远写「未验」** —— 把「代码路径一致」写成「验过」是最严重的谎。
