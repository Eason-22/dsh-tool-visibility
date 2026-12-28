# dsh-tool-visibility 架构体检报告

> 只读调查，2026-12-04。目标：找出「让同一个 bug 能反复出现的结构性问题」。
> 所有结论后面都跟「文件:行号」或「命令 + 实际输出」。
> 本次调查只读了 `plugins/dsh-tool-visibility/**` 与 `~/.dsh/storages/dsh-tool-visibility/**`，除本文件外未改动任何东西。

> **2026-12-04 后续变更（本文档已同步，别照着找不到文件）**：本报告点名分析的「工具名单登记表」模块（`lib/` 下那个 479 行的）**已于 2026-12-04 整体删除**，它该产出的那份 JSON 也从来不存在。下文凡提到它，一律写成「**登记表模块**」/「**登记表产物 JSON**」，不再保留文件名 —— 那个文件已经不在库里了。
> 唯一留用的符号 `readPersistedHostToolNames` 已挪进 `lib/tool-ownership.js:435`（`lib/index.js:129` 从那儿 import）。
> 表里的导入图、状态文件清单都是**调查当天**的读数；删掉这个模块后 `lib/` 从 11 个文件变成 10 个。

---

## 0. 一句话结论

这个插件的结构性问题不是「某个函数写错了」，而是：**同一件事有三套实现、状态散在 6 个文件、并且自检脚本测的是那条已经作废的路**。
只要这三个结构性条件不变，下一次改收窄、改归属、改设置页计数时，bug 一定会以「上次的 bug 换了个马甲」的形式再来一次。

---

## 1. 模块职责表

`lib/` 下的文件与行数见 `wc -l lib/*.js`（行数每次改代码就过期，不写进文档）。`lib/client.js` 是**构建产物**（343 KB，`.gitignore` 里已排除，由 `scripts/build-settings-client.mjs` 从 `lib/packages.js` + `lib/settings-page.js` 转成 classic script 生成），不是手写源码。

| 文件 | 职责 | 主要导出 | 被谁 import |
|---|---|---|---|
| `lib/index.js` | **宿主接线层**：导出 `name`/`inject`/`Config`/`apply`；装事件钩子（assemble / pre-execute / pre-step / agent created）；注册 2 个元工具；算 deny 名单并调 `tools.restrict`；落 runtime/boot 读数 | `name`, `inject`, `META_TOOLS`, `DEFAULTS`, `Config`, `mainAgentHiddenToolNames`, `delegationDepthOf`, `isMainAgent`, `collectRestrictableNames`, `signatureOfNames`, `plainConfig`, `apply` | ——（入口） |
| `lib/policy.js` | **判定层**：谁常驻 / 谁按需（`decide`）；保护名单（`PROTECT_TOOLS` 等；**自 2026-12-04 起只用于诊断，不参与「收不收」**）；本地配置读写（`config.json`） | `PROTECT_*`, `protectedToolsFrom`, `isProtectedToolName`, `decide`, `describeLearned`, `estimateTokens`, `compilePattern`, `toMatcher`, `normalizeConfig`, `normalizeLearned`, `readLocalConfig`, `writeLocalConfig`, `applyLocalConfig`, `LOCAL_CONFIG_FILE` | `index.js`, `settings-page.js`, `settings-route.js` |
| `lib/packages.js` | **包映射 + 归属内存态**：静态包表、`resolveOwner`/`packageOf`/`isResident`、运行时归属与缓存的内存镜像 | `PACKAGE_INFO`, `canonicalPackage`, `DEFAULT_RESIDENT_*`, `HOST_BUILTIN_TOOLS`, `MAIN_AGENT_HIDDEN`, `resolveOwner`, `packageOf`, `isResident`, `describePackage`, `setRuntimeOwnership`, `setOwnerCache`, `installOwnerAccounting`, … | `index.js`, `policy.js`, `tool-ownership.js`, `settings-page.js` |
| `lib/official-bundles.js` | **官方包判定**：按**作者标识**（包名以 `@deepseek-ai/` 开头；npm scope 受账号级控制 ⇒ 第三方发不出这个前缀）。**不维护名单** | `OFFICIAL_AUTHOR_SCOPE`, `OFFICIAL_BUNDLE_SOURCE`, `isOfficialPackage`, `officialBundleSourceNote` | `packages.js` |
| `lib/tool-ownership.js` | **运行时工具归属**：扫插件源码算「工具→包」；宿主 app.asar 定位；归属缓存读写；写 JSON 原子写 | `loadOwnership`, `saveOwnerCache`, `loadOwnerCache`, `writeJsonAtomic`, `readAutorestartWatch`, `writeOwnToolWatch`, `currentOwnerEnv`, `resolveInstalledPackages`, `hostBundledPackageNames`, `packageOrigin`, … | `index.js` |
| `lib/tool-scan.js` | **源码扫描器**：从插件源码里抠出注册的工具名 / patch 条目 | `toHostToolSet`, `readHostToolRegistry`, `extractFromSource`, `scanPackageToolNames` + 24 个 `export {}` | `tool-ownership.js` |
| ~~登记表模块~~（原 479 行） | **工具名单登记表**（2026-12 新增，task-90/92）：现场采一份「现在有哪些工具」并落一份登记表产物 JSON | `collectFromContext`, `collectRegistry`, `scheduleRegistryCapture`, `writeRegistryFile`, `readRegistryFile`, `readAutorestartRegistry`, `readPersistedHostToolNames`, `resolveDataDir`, … | `index.js`（**只 import 了 1 个符号**，见 §4）——**该模块已于 2026-12-04 整体删除**；留下的 `readPersistedHostToolNames` 已挪进 `lib/tool-ownership.js:435` |
| `lib/settings-page.js` | **设置页视图模型**：包行构建、筛选、统计、保存三条路 | `buildRows`, `classifyOwnership`, `filterRows`, `filterEmptyPackages`, `summarize`, `computeStats`, `selectionFromConfig`, `selectionToConfig`, `saveResidentConfig*`, `registerSettingsSection`, `PAGE_COPY` … | **只被 `scripts/build-settings-client.mjs` 与 verify 脚本 import**（浏览器半侧走 bundle） |
| `lib/settings-route.js` | 宿主侧 HTTP 设置路由（浏览器半侧拿不到 `configEditor`，靠宿主代劳） | `registerSettingsRoute`, `SETTINGS_ROUTE_PATH`, `SETTINGS_ROUTE_NAME`, `resolveConfigEditor`, `findOwnEntry` | `index.js` |
| `lib/artifact-freshness.js` | **产物过期检测**：`lib/client.js` 里烘的判定表是否还新鲜 | `checkArtifactFreshness`, `evaluateFreshness`, `readArtifactFingerprint`, `formatStaleWarning`, `FRESHNESS_FIX_COMMAND` | `index.js` |
| `lib/client.js` | **构建产物**（浏览器半侧 classic script）。**不在 git 里**（`.gitignore` 第 3 行），宿主实际加载的是它 | 无（classic script，无 ESM export） | 宿主按 `package.json` `exports["./client"]` 加载 |

> **为什么这张表没有「文件行数」这一列**：行数是每次改代码就会过期的东西，写进文档只会变成下一个误导源
> （这一列前前后后已经错了三轮：改代码 → 数字过期 → 有人来改数字 → 下次改代码又过期）。
> 想看行数自己跑 `wc -l lib/*.js` —— 那是当下的真实读数，比文档里任何陈旧数字都可靠。

### 1.1 循环依赖：**没有**

用脚本解析每个文件的 `from './xxx'` 建图，跑 DFS 找回边：

```
artifact-freshness.js    -> (none)
client.js                -> (none)
index.js                 -> policy.js, packages.js, tool-ownership.js, artifact-freshness.js, settings-route.js, [登记表模块]
official-bundles.js      -> (none)
packages.js              -> official-bundles.js
policy.js                -> packages.js
settings-page.js         -> packages.js, policy.js
settings-route.js        -> policy.js
tool-ownership.js        -> tool-scan.js, packages.js
登记表模块                -> (none)     ← 该模块已于 2026-12-04 删除
tool-scan.js             -> (none)

cycles found: none
```

依赖图是一张 **DAG**，`index.js` 是唯一的汇合点。这点是健康的，不必动。

### 1.2 但有一处「同一个文件两份实现」

`lib/client.js` 是 `lib/packages.js` + `lib/settings-page.js` 的**逐字投影**（`buildRows` / `filterRows` / `selectionToConfig` / `toggleSelection` / `summarize` 在两个文件里各有一份，`lib/client.js:1464` 与 `lib/settings-page.js:490`）。

这一份是有意为之（`scripts/build-settings-client.mjs` 文件头说明了原因：浏览器半侧是 classic script，不能 import ESM），并且有 `lib/artifact-freshness.js` + `scripts/verify-artifact-freshness.mjs` 盯着它过期。

**但它有一个没被守住的洞**：`lib/client.js` **不在 git 里**（`.gitignore` 第 3 行「构建产物……不提交（发布时再构建）」），而宿主**运行时加载的正是它**（`package.json` → `exports["./client"]` → `lib/client.js`）。
⇒ 任何一次「按 README 从 git 装插件」都会得到一个**没有 `lib/client.js` 的安装**，设置页直接坏掉；而且这个坏法**不会**被 `verify-artifact-freshness.mjs` 抓到（它比的是指纹，不是「文件在不在」）。

---

## 2. 两套收窄机制并存 —— 实际是**三套**，只有一套在干活

### 2.1 三条路径的代码位置

| # | 机制 | 入口函数 | 注册处 | 能不能收窄 |
|---|---|---|---|---|
| ① | **工具声明提供者** `systemPrompt.tools(provider)` | `makeToolProvider` — `lib/index.js:1397` | `lib/index.js:3294-3312`（`reg('providerHook', …)`，实际挂载在 `:3302`） | **不能**。返回 `{ schemas: [], knownNames }`，注释 `lib/index.js:1394` 明说「schemas 为空 = 不往并集里再加东西」。只做记账。 |
| ② | **assemble waterfall** `system-prompt/assemble` | `narrowAssembly` — `lib/index.js:1185` | 全局：`lib/index.js:3340`（`ctx.on('system-prompt/assemble', handler)`，注册块 `:3319`）；每会话：`lib/index.js:2080`（`installAgent` 里的 `scopeCtx.on(...)`） | **不能**（在真机上）。宿主给过来的 assembly **不带 `tools` 数组** ⇒ `lib/index.js:1190-1206` 走降级分支，原样返回 assembly。 |
| ③ | **`tools.restrict({ deny })`** | `applyRestrict` — `lib/index.js:1856`，restrict 调用在 `lib/index.js:1916` | `lib/index.js:3413`（`reg('restrictHook', …)`，绑 `agent/created`（`:3415`）+ `agents.list()` + `agent/pre-step`） | **能。这是唯一真正收窄的那条。** |

### 2.2 真机读数（`~/.dsh/storages/dsh-tool-visibility/runtime.json`）

```
assembleCalls            = 211
globalAssembleCalls      = 211
perAgentAssembleCalls    = 211
assembleCarriesTools     = false        ← ★ 宿主给的 assembly 不带 tools 数组
providerCalls            = 212
providerRegistered       = 1
restrictApplied          = 11
restrictFailed           = null
restrictSkipReason       = null
denyCount                = 112
keptCount                = 76
lastProvider.mechanism   = "assemble-waterfall"
lastProvider.total/visible/hidden = 94 / 89 / 5
```

读出来的三件事：

1. **机制 ② 每一轮都在跑**（211 次），**但一次都没收窄** —— 因为 `assembleCarriesTools = false`，`narrowAssembly` 每次都走降级分支返回原 assembly。
2. **机制 ③ 是唯一干活的**：`restrictApplied = 11`、`denyCount = 112`、`keptCount = 76`、`restrictFailed = null`。
3. **机制 ① 的记账写错了机制名**：`lib/index.js:1424` 把 `mechanism: 'assemble-waterfall'` 写进 `lastProvider`，而真正生效的是 `tools.restrict`。这条错标签直接留在 runtime.json 里，会把下一次排障的人指向死路。

### 2.3 头注释与代码互相打架（这就是「会误导以后排查」的具体形态）

同一个文件里对同一条机制有**三种互相矛盾**的说法：

| 位置 | 说法 | 与真机读数是否一致 |
|---|---|---|
| `lib/index.js:9-24` | 「① `ctx.tools.restrict()` —— ★ **现在走这条**」 | ✅ 一致 |
| `lib/index.js:26-28` | 「★ 真机读数（本插件自己的 boot.json → diagnose.assembleCalls）：挂在全局时 **assembleCalls = 0**，一次都没被叫过」 | ❌ 假。boot.json 里 assembleCalls 确实是 0（开机快照），但 runtime.json 里是 **211**。这句话把「boot 快照是 0」误写成了「没被叫过」。 |
| `lib/index.js:1391` | 「★ 所以本 provider 的职责是：每轮按 scope 重算 + 记账；**真正的裁剪由 `narrowAssembly`（assemble waterfall）完成**」 | ❌ 错。裁剪由 `applyRestrict` 完成，`narrowAssembly` 在真机上永不收窄。 |
| `lib/index.js:3403-3410` | 「真机读数钉死了这件事：三条 assemble 计数与 providerCalls 全为 0 … assemble 这条路作废」 | ❌ 数字全是 0 这条已经过期；「作废」的结论对，但代码仍然注册了两个 assemble 钩子并让它们每轮跑 211 次。 |
| `lib/index.js:1424` | `mechanism: 'assemble-waterfall'`（写进 runtime.json） | ❌ 错标签，指向死路。 |

**结论**：机制 ② **不是死代码**（它每轮都被调用，计数真实存在），而是**一条永久降级的活代码** —— 宿主版本一变 assembly 形状，它可能突然开始生效；宿主不变，它永远不生效。
留着它有两个害处：(a) 头注释说它「作废」，读代码的人不会去动它，但它每天跑 211 次、每次都算一遍 deny 名单、每次都写一次 runtime.json；(b) `lastProvider.mechanism` 那个错标签让 runtime.json 这份**唯一的运行读数**指向错误的机制。

### 2.4 自检测的是哪条路

- `scripts/verify-narrow.mjs`：`restrict=0, assemble=11` —— 它**只**测 assemble waterfall（`scripts/verify-narrow.mjs:151` `handlerOf(fake, 'system-prompt/assemble')`），而且是自己**造**一个带 `tools` 数组的假 assembly（`scripts/verify-narrow.mjs:156`）去喂它。
- `scripts/verify-protect.mjs`：`restrict=0, assemble=4` —— 同样只测 assemble。

⇒ 真机上「保护工具一个都不许被收掉」这条最硬的底线，**没有任何一条自检在真正生效的那条路（restrict）上验证过**。
真正覆盖 restrict 的只有 `scripts/verify-realtime-restrict.mjs`（restrict=12）和 `scripts/verify-live-narrow.mjs`（restrict=3，读 runtime.json + 会话归档），而后者是**读读数**而不是**测逻辑**。

---

## 3. 状态文件职责

数据目录 `~/.dsh/storages/dsh-tool-visibility/` 实际有 **7 个**状态文件（不止任务问的 4 个）。

| 文件 | 谁写 | 谁读 | 什么时候刷新 | 备注 |
|---|---|---|---|---|
| `policy.json` | `scripts/audit-tools.mjs:455`（另有 `:477-478` 写 legacy 位置） | `lib/index.js:705 loadLearned` → `lib/index.js:715-721` 按 `canonical` → `legacy-<profile>` → `legacy-desktop` 顺序找 | **只能手动**跑 `audit-tools.mjs` | 判定层唯一的统计输入。读不到 ⇒ 全部常驻（安全但一 token 不省）。本机 mtime `Nov 30 12:44`，已经 4 天没更新。 |
| `runtime.json` | `lib/index.js:1448 writeRuntimeSnapshot` → `writeJsonAtomic`（`lib/tool-ownership.js:889`） | `scripts/verify-live-narrow.mjs`；人看 | 每次 assemble / provider / restrict / invoke 后 | **运行读数的唯一权威**。头注释 `lib/index.js:1441-1447` 专门解释了「不要拿 boot.json 当运行读数」。 |
| `boot.json` | `lib/index.js:3226`、`:3545`、`:3552`（`writeBoot()`，全在 `apply()` 里） | 人看；`lib/index.js:26` 的注释拿它当证据 | **只在插件启动时写** | ⚠ **与 runtime.json 形状重复**（都含 `diagnose`），但 diagnose 全是 0：`assembleCalls=0, providerCalls=0, restrictApplied=0, denyCount=0, keptCount=0`。这正是 `lib/index.js:26-28` 写出「assembleCalls=0 ⇒ 一次都没被叫过」这句错话的原因。 |
| `tool-ownership.json` | `lib/tool-ownership.js:1938 loadOwnership`（`force=true` 时重算并落盘） | ① `loadOwnership` 的缓存命中路径（`:1966-1976`，比 `fingerprint` + `hostFingerprint` 两个指纹）；② **`readPersistedHostToolNames`**（当时在登记表模块里，常量 `OWNERSHIP_FILE='tool-ownership.json'`；该模块 **2026-12-04 已删**，这个符号现在在 `lib/tool-ownership.js:435`） | 指纹对不上时重算（本机 `ownerRebuilt=5`） | ⚠ **同一个文件名被两个模块各自定义了一个常量**：`lib/tool-ownership.js:69 OWNERSHIP_CACHE_FILE='tool-ownership.json'` 和登记表模块里的 `OWNERSHIP_FILE='tool-ownership.json'`（常量重复这个毛病随模块一起没了）。 |
| `tool-owner-cache.json` | `lib/tool-ownership.js:787 saveOwnerCache`（经 `lib/index.js` 的 `scheduleOwnerCacheSave` 防抖 1s） | `lib/tool-ownership.js:503 loadOwnerCache` | 归属重算后防抖写 | ⚠ **与 `tool-ownership.json` 的 `tools` 映射重复**。实测：两者都有的 47 个工具，owner 值 **0 处冲突**；但 `tool-ownership.json` 多 53 个（只有它有），`tool-owner-cache.json` 多 0 个。 |
| `config.json` | `lib/policy.js:794 writeLocalConfig` | `lib/policy.js:764 readLocalConfig` → `:825 applyLocalConfig` | 设置页保存失败时的本地退路 | 设置页三条保存路之一。 |
| `tool-watch.json` | `lib/tool-ownership.js:403 writeOwnToolWatch` | 同上 | —— | **实际从不写**：`lib/index.js:2877` 明写「退避：用 dsh-autorestart 那份 plugin-watch.json，本插件不写重复文件」，runtime.json 里 `ownWatch.written=false`。 |

### 3.1 互相矛盾的数据

- **`boot.json` vs `runtime.json`**：同一套字段，两个文件，一个永远是 0。头注释已经承认过这点（`lib/index.js:1441-1447`），但 `lib/index.js:26-28` 的注释仍然拿 boot.json 的 0 当「没被叫过」的证据 —— 同一个坑，踩了两次。
- **`tool-ownership.json` vs `tool-owner-cache.json`**：两份都存「工具→归属」。当前不冲突（0 处），但**没有任何机制保证它们不冲突** —— `saveOwnerCache` 走的是「合并语义」（`lib/tool-ownership.js:813-817`：已有 ∪ 本次，本次为准，**本次没看到的一个都不许删**），而 `loadOwnership` 走的是「指纹全对才命中，否则整份重算」。两套刷新策略 + 两份数据 ⇒ 一份过期时另一份不会自动纠正它。
- **登记表模块读的 `tool-ownership.json` 与 `tool-ownership.js` 自己读的是同一份**，但走的是**两套解析**（一个读 `hostToolNames` 数组，一个读 `tools` 映射）。那个模块里的注释还说「2026-12-03 起**内部不再调用**（保留为公开 API，给诊断脚本用）」——**但 `lib/index.js:2842` 就在主链路上调它**（`const persisted = readPersistedHostToolNames({ dataDir });`）。注释与调用点直接打架。**（2026-12-04：登记表模块已整体删除，这个符号挪进 `lib/tool-ownership.js:435`，两套解析合并成一套，这条问题随之消失。）**

### 3.2 还有一处「同一个功能两套实现」

读 `dsh-autorestart` 那份 `plugin-watch.json` 这件事，有**两个独立实现**：

- `lib/tool-ownership.js:374 readAutorestartWatch` → 返回 `{ present, usable, tools, file, reason }`
- 登记表模块里的 `readAutorestartRegistry` → 返回 `{ present, tools, file, reason, capturedAt }`（**2026-12-04 随模块删除**）

读同一个文件（`lib/tool-ownership.js:376` 与登记表模块里那套各自拼路径），返回形状不同，**后者的返回形状永远用不上**（`capturedAt` 在 `readAutorestartWatch` 里没有）。**（2026-12-04：登记表模块已删，这个「同一个功能两套实现」现在只剩一套。）**

---

## 4. 死代码清单

方法：解析全部 `export function / export const / export {…}`（共 206 个导出），逐个在 `lib/**` + `scripts/**` 里做词边界匹配（去注释、保留字符串，因为 `build-settings-client.mjs` 是用字符串拼接来引用这些符号的），排除定义行本身。

### 4.1 真正没人用的导出（9 个）

| 文件:行 | 符号 | 说明 |
|---|---|---|
| `lib/index.js:156` | `META_TOOLS` | 元工具名单常量，代码里另有一份 `OWN_TOOL_NAMES`（`lib/index.js:1486`）在用，两份名单靠人手保持一致 |
| `lib/settings-route.js:29` | `SETTINGS_ROUTE_NAME` | 路由名常量，0 引用 |
| `lib/tool-ownership.js:1575` | `packageOrigin` | 异步版本，0 引用（同步版 `resolvePackageOrigin` 在用） |
| 登记表模块 `:157` | `readAutorestartRegistry` | 0 引用（`readAutorestartWatch` 才是主链路）——**2026-12-04 随模块删除** |
| 登记表模块 `:410` | `scheduleRegistryCapture` | 只在该模块 `:330` 的注释里被提到——**2026-12-04 随模块删除** |
| 登记表模块 `:471` | `readRegistryFile` | 只在该模块 `:46` 的注释里被提到——**2026-12-04 随模块删除** |
| `lib/official-bundles.js:130` | `officialBundleKind` | 0 引用 —— **2026-12-09 随「官方名单机制」一起删掉**（官方判定改成按作者标识，「组合包分类」已无意义） |
| `lib/packages.js:431` | `clearRuntimeOwners` | 0 引用 |
| `lib/packages.js:704` | `getPackageDescriptions` | 0 引用（`setPackageDescriptions` 在用） |

### 4.2 登记表模块：479 行里只有 1 个符号接了线（**2026-12-04 整个模块已删除**）

这是本次体检最扎眼的一处（也是任务里特别点名的「最近新加的文件」）：

> 下面这段是**调查当天**的 grep 与它的输出。那个模块的文件名在 2026-12-04 删除时一并消失，所以这里用「登记表模块」代替它的文件名；命令现在照抄会跑不出同样结果（文件已经不在库里了）。

```
$ grep -rn "<登记表模块的文件名>" lib scripts --include=*.js --include=*.mjs
lib/index.js:134:} from './<登记表模块的文件名>';      ← 整个插件只从它 import 一次

$ grep -n "readPersistedHostToolNames|collectRegistry|scheduleRegistryCapture|writeRegistryFile|readRegistryFile|collectFromContext|resolveDataDir|readAutorestartRegistry|resolveAutorestartWatchPath|REGISTRY_FILE" lib/index.js
133:  readPersistedHostToolNames,     ← 唯一被用的
2842:  const persisted = readPersistedHostToolNames({ dataDir });
```

于是下面这条链**整体不可达**（只有死掉的 `scheduleRegistryCapture` 引用它们）：

- `collectFromContext` — 登记表模块 `:254`（只被 `collectRegistry` 调用）
- `collectRegistry` — 登记表模块 `:344`（只被 `scheduleRegistryCapture` 调用，`:418`）
- `writeRegistryFile` — 登记表模块 `:451`（只被 `collectRegistry` 调用，`:391`）

磁盘上也确实没有它该产出的文件：

```
$ ls -la /c/Users/Administrator/.dsh/storages/dsh-tool-visibility/<登记表产物>.json
ls: cannot access '...<登记表产物>.json': No such file or directory
```

**而头注释还在说它接上了**：`lib/index.js:124-129`「工具名单登记表（task-90 造出来、task-92 接上）…… 这里把它接进采集链：**registry 有数据就用它的 tools**，没有才退回老路」。
实际接上的只有「读 `tool-ownership.json` 的 `hostToolNames`」这一件事（`lib/index.js:2842`），**那份登记表产物 JSON 这条路根本没接**。
`lib/index.js:2837` 自己也承认了：「★ 已撤掉的：读 dsh-autorestart 的 plugin-watch.json（别人装我们时它不在场）、**写那份登记表产物 JSON（现场采每轮都跑，那份只是重复）**」。

⇒ **同一个文件里两段注释互相矛盾**：L124 说「接进采集链」，L2837 说「已撤掉」。

---

## 5. 被吞掉的错误

方法：逐个 `catch` 块解析块体，剥掉注释与字符串后判断块内**有没有**日志调用（`.warn/.error/.info/.debug/console.`）、**有没有**写状态（`writeRuntimeSnapshot` / `writeJsonAtomic` / `runtime.diagnose` / `state.` / 赋值）。

### 5.1 A 类：块体完全是空的（只有一行注释）—— 35 处，错误彻底消失

`lib/index.js`：`:222` `:240` `:262` `:270` `:438` `:522` `:619` `:625` `:632` `:646` `:1361` `:1365` `:1455` `:1474` `:1824` `:1982` `:2015` `:2772` `:3222` `:3377` `:3381` `:3384` `:3385` `:3386` `:3388`
`lib/packages.js`：`:490` `:500`
`lib/policy.js`：`:308` `:775`
`lib/settings-page.js`：`:1651`
`lib/settings-route.js`：`:53`
`lib/tool-ownership.js`：`:321` `:1031` `:1442`
`登记表模块`：`:273` `:352` `:355` `:422` `:427` `:434`（**2026-12-04 整个模块已删**，这一整行随之作废）

其中**最该修的几处**（都在关键路径上，吞掉的正好是「bug 的证据」）：

| 位置 | 吞掉的是什么 | 为什么让 bug 反复出现 |
|---|---|---|
| `lib/index.js:1455` | `writeRuntimeSnapshot` 写 runtime.json 失败 | **读数写不下去 ⇒ 排障时看不到任何证据**。runtime.json 是唯一的运行读数，它写失败时是静默的，于是下一次同样的 bug 又只能靠猜 |
| `lib/index.js:1474` | `recordInvoke` 记一次代理调用失败 | 同上：代理调用次数会**静默不增**，而当时那个状态工具报的正是这个数 ⇒ 「分不清是没调用还是调用失败」这个老问题在这里被重新制造了一次（**2026-12-04：那个状态工具已删，这个数现在没有对外出口**） |
| `lib/index.js:1824` | `refreshOwnerFromLiveTable` 里读旧归属表失败 | 注释写「读不到旧表就只用本次的」—— 归属数据静默减半，结果是**一批工具突然没有归属 ⇒ 被当成非常驻收起来** |
| `lib/policy.js:775` | `readLocalConfig` 读 `config.json` 失败 | 本地退路配置静默不生效 ⇒ 用户在设置页勾了、宿主表单也拒收、配置文件又读不出来 ⇒ **三重落空、零日志** |
| `lib/settings-route.js:53` | `resolveConfigEditor` 取不到编辑器 | 返回 `null`，一路传到保存那步变成一句笼统的失败原因，**断在哪一环说不清** |
| `lib/index.js:1982` `:2015` | 代理调用里「取下游文本 / 取下游错误原文」的 catch | 这两处是 `tool_visibility_invoke` 把下游结果转成给模型看的文字的地方；catch 里只 `return ''` ⇒ **失败时模型看到的是一句空字符串**，而不是「取不到」这个事实 |

### 5.2 B 类：有兜底值但同样不留痕迹 —— 26 处（代表性）

`lib/artifact-freshness.js:115` `:130` `:145`（三个 `readXxxFingerprint` 都 `return null`）→ **产物过期的判据读不出来时，等于「不检查」**；
`lib/index.js:777` `:844` `:876` `:1147` `:1542` `:1758` `:2039` `:2054` `:2560` `:3072`；
`lib/packages.js:472`；
`lib/policy.js:323`；
`lib/settings-page.js:339`（`fetchInventoryPackages` 抛错 → `return null`）`:1589` `:1668`；
`lib/settings-route.js:41` `:64` `:91` `:119`；
`lib/tool-ownership.js:418` `:419` `:699` `:849` `:850` `:875` `:1218` `:1219` `:1220` `:1355` `:2066` `:2098`；
登记表模块 `:372` `:459` `:460`（**2026-12-04 整个模块已删**）。

---

## 6. 自检覆盖空洞

`scripts/` 下的 `verify-*.mjs`（+ 1 个 `verify-client-load.cjs`）由 `scripts/run-all-checks.mjs` 统一跑（`run-all-checks.mjs:31-34` 按 `/^verify-.*\.mjs$/` 收集 + `verify-client-load.cjs`）。**条数以 `node scripts/verify-artifact-freshness.mjs --counts` 的输出为准**，不写死数字。

### 6.1 每条自检各自覆盖什么（清单与磁盘逐名一致，由守卫核对）

| 自检 | 覆盖的路径 |
|---|---|
| `verify-ci-failure-summary.mjs` | CI 失败时把失败原文 + 环境指纹写进 GitHub 作业摘要（不用登录就能读），并守住它不被删/不被改坏 |
| `verify-boot.mjs` | 插件能被宿主加载：`name`/`inject`/`apply` 形状、package.json 指向的文件存在、patch 里有 id、DEFAULTS 五个键、假 ctx 跑一次 apply 看钩子与工具注册 |
| `verify-source-identity.mjs` | 字节身份：插件加载时自己算自身源文件 sha256 落进 boot.json / runtime.json；真机验收先核对，不一致 ⇒ 判红「宿主还在跑旧字节，请重启」 |
| `verify-syntax.mjs` | `node --check` 三个关键文件（`settings-page.js` / `index.js` / `policy.js`） |
| `verify-config-schema.mjs` | `export const Config` 存在且有 volatile 形态（宿主建不出表单 ⇒ 保存静默丢值） |
| `verify-volatile-form.mjs` | volatile 表单契约 |
| `verify-host-compat.mjs` | 宿主 0.4.0 线兼容守卫（离线、无依赖；0.4.0-alpha.1/.2/.3、0.4.0-rc.1 与 0.4.0 正式版矩阵）：按宿主真实口径（`includePrerelease: true`）断言 `engines.dsh` —— 0.1.7 旧声明本来就放行 alpha.1/alpha.2（也顺带放行 0.4.0-alpha.0）但拒绝 0.4.0 正式版与 0.4.1+（声明过窄）；0.1.8 把 0.3.x 段收紧为 `<0.4.0-0` 并新增 `>=0.4.0-alpha.1 <0.4.1-0`，放行 0.3.0-rc.5/alpha.1/alpha.2/alpha.3/rc.1/0.4.0 并拒绝 0.4.0-alpha.0/0.4.1-alpha.0/0.4.1-alpha.1/0.4.1-rc.1/0.4.1/0.5.0-0/0.5.0-alpha.1/0.5.0-rc.1/0.5.0；客户端 `inject` 仍含旧点号 `remote.pluginInventory`、无冒号键；②-b 客户端清单守卫：`package.json` 的 `dsh.client.inject` 逐项等于四个实际客户端包（ui-slots/locale/ui-settings/api-remotes）、禁止已被宿主删除的旧设置客户端包 `@deepseek-ai/dsh-client-ui-settings-plugins` 回流，并带三种纯内存变异自检与对照；禁止会写回旧声明且写死主仓路径的历史一次性脚本 `scripts/fix-client-inject.cjs` 回流，且 `scripts/verify-no-local-paths.mjs` 不再引用它（其余 18 条白名单保留）；运行时无宿主 timer 注入、`ctx.on` 无第三参、不创建代理；README / 中文说明 / 平台矩阵 / 升级对照 §1、§3 原文、§5 已做/没做、§7 rc.1 补记 / CHANGELOG 口径精确锚定：§5 区分「本版 lib 改动属于新工具默认收起修复、alpha 兼容项本身不改运行时」并记录隔离无头装载烟测（两 alpha 加载成功、8 个注册全部 ok、restrictApplied=0、无 UI/路由交互），同时禁止把烟测冒称完整真机/界面/收窄/代理验收通过；§7 与平台矩阵区分版本门槛矩阵核对与实际加载（本机真实宿主是 0.4.0-rc.1 候选版、不是 0.4.0 正式版，boot/runtime 实读 `version=0.1.8`、`restrictApplied=41`、`denyCount=189`、`keptCount=38`、`agentsInstalled=6`；alpha.1/.2 仅隔离无头装载，alpha.3 未单独启动，0.4.0 正式版仅矩阵可接受未安装；集成本轮改动后的重载与网页端最终点验由队长收尾、尚未进行）；设置页包标题新口径（有统计只显示「N 个工具 · 已勾 n · 已勾合计 K 次调用」，无统计只到「已勾 n」，不再显示整组总调用次数）在 README 中英文、CHANGELOG 中英文与 §7 精确锚定并禁止旧模板回流；⑤ 插件图标资源守卫（2026-12-27 t11）：`icon.svg` = 用户选定方案 9「工具箱 + 对勾」透明底 36×36 自包含 SVG（1,367 B，sha256 `64e9ce91…`），校验白名单标签/无脚本样式文本外链/无整画布底板/特征几何与两个渐变 id/`<title>`+`<desc>`；`package.json` 无 BOM、version 仍 0.1.8、`exports["./icon"]` 指向 `./icon.svg`、`files` 含 `icon.svg`；带清单与 SVG 纯内存变异自检。断言总数以脚本输出为准（t4 时 478、t11 加图标守卫后 502；t11 实跑 502/502 exit 0）；回退旧双滑杆导航图标由 `verify-settings-newtool-ui.mjs` ⑬ 守卫 |
| `verify-host-link.mjs` | profile 里是**软链**、宿主那份 index.js 与仓库 sha256 一致、profile package.json 无 BOM |
| `verify-rename-inference.mjs` | 改名推断 + 「新工具默认收起」落账：同包 1 出 1 进判为改名（旧名隐藏则新名继承隐藏、旧名常驻则仍常驻）、多出多进进 `ambiguous` 不猜、跨包不算改名、新工具按 `defaultNewToolResident` 走；待定隐藏项与已定档状态分开持久化、写回失败保留待定并重试、自动补记写入途中遇用户保存整批作废、只改开关键/刷新页面不误取消待定、已存为常驻的不再加回 |
| `verify-settings-newtool-ui.mjs` | 设置页「新出现的工具默认」开关（默认常驻）+ 归属缺失提示只挂在独立工具组 + 「可能改过名」标记只在 `ambiguous` 非空时出现；⑬ 导航图标（2026-12-27 t11，6 条，断言 37→43）：`createNavIcon` 为与 `icon.svg` 同母题的单色线性「工具箱 + 对勾」（`currentColor`、`viewBox 0 0 24 24`、`strokeWidth 1.8`、默认 16、`aria-hidden`/`focusable="false"`），旧双滑杆（track/knob）必须消失，并对 `lib/client.js` 与 `docs/settings-preview.html` 两个生成产物各查一条 |
| `verify-policy.mjs` | 判定层（`decide`）**自己那层函数**的契约：保护名单在这层算常驻、**统计不参与判定**（换一份完全相反的统计，结果逐字不变）、narrow=false 全常驻、显式常驻名单（`config.resident`）常驻。⚠️ 真正守「只有勾选决定常驻」的是 `verify-narrow.mjs` / `verify-protect.mjs`（它们在**真正生效的收窄路径**上验） |
| `verify-protect.mjs` | 保护名单在**收窄流程后还在**（走 assemble，见 §2.4） |
| `verify-protect-list.mjs` | 保护名单里没有死名字（改名后静默过期） |
| `verify-protect-breakdown.mjs` | `diagnose.protectBreakdown.protected` == 真正喂给 `decide()` 的那份 |
| `verify-packages.mjs` | 按包常驻 + 主代理隐藏名单的纯逻辑（`packageOf` / `describePackage` / `isResident`）+ **官方包判定按作者标识**（不依赖名单：改前/改后逐包对比、假包怎么判也钉住）+ **文档与提示文案里不许出现旧说法** |
| `verify-package-names.mjs` | 插件名统一显示**完整包名**（与插件市场列表一致；**不再有手写中文名表**） |
| `verify-package-existence.mjs` | verdict 三档 → 落包 / 落独立工具；`buildRows` + `classifyOwnership` |
| `verify-inventory.mjs` | 包列表可用宿主实时清单，取不到时安全降级 |
| `verify-ownership-live.mjs` | 映射死链（指向不存在的包） |
| `verify-known-runtime-publishers.mjs` | 运行时从那个包**自己的源码**读到的工具名，仍与它导出的常量对得上（**不维护工具名清单**，读不到就跳过那个包） |
| `verify-host-table-epoch.mjs` | 宿主工具表「纪元口径」（不拿子代理的窄表当权威） |
| `verify-artifact-freshness.mjs` | `lib/client.js` 里烘的判定表是否过期 |
| `verify-live-narrow.mjs` | **读** runtime.json + 会话归档，证明收窄在跑（读读数，不是测逻辑） |
| `verify-realtime-restrict.mjs` | 运行中启停插件时，收窄判据跟得上（表没变就零开销、变了就重建） |
| `verify-narrow.mjs` | **assemble waterfall** 的收窄行为 + 畸形 assembly 原样放行 + policy.json 坏掉时 fail-open |
| `verify-settings-route.mjs` | 路由真注册到宿主 webServer；宿主没有 webServer 时会重试；**t5（2026-12-14）**：工具全集 = 宿主**完整注册表**（并所有在线会话的作用域 ⇒ 只在别的会话里才有的工具也列得出来），「收窄后可见集」是**另一个字段**（不许与全集混用），「已移除」徽标只认完整注册表 |
| `verify-save-fallback.mjs` | 本地退路 `config.json` **写完真的读回来** |
| `verify-save-reason.mjs` | 保存失败时 reason 说清断在哪一环（表单/编辑器/退路） |
| `verify-status-schema.mjs` | 状态工具返回值里不许有 null（宿主严格 schema） |
| `verify-phase-removal.mjs` | 旧「阶段门控」机制一个痕迹都不许留；`computeDenyList` 签名里不许有 phase 参数 |
| `verify-removed-tools.mjs` | 已删工具（`tool_search` / `tool_visibility_search` / `tool_visibility_inspect`）真的不在注册 |
| `verify-client-load.cjs` | 浏览器半侧产物能加载 |

**2026-12 新增的这批**（补进这张表，让表里的清单与磁盘上真实存在的文件逐名一一对应）：

| 自检 | 覆盖的路径 |
|---|---|
| `verify-catalog-scope.mjs` | 清单只列「本会话工具池」里的工具 |
| `verify-default-all-resident.mjs` | 出厂默认必须是「全部工具都常驻」，并能自动发现被误写成窄名单的配置 |
| `verify-list-hidden.mjs` | `tool_visibility_list` 的两条命脉（能列出被收起的工具） |
| `verify-lock-scope.mjs` | 「锁死范围」：只有本插件自己的元工具取消不掉 |
| `verify-ownership-scope.mjs` | 归属表必须用**宿主全量工具表**（取数口径） |
| `verify-profile-overlay.mjs` | profile 覆盖层 `cordis.patch.yml` 能被宿主安全加载（YAML 严格解析零错误） |
| `verify-route-admit.mjs` | 宿主**准入层**（门锁）：没有会话的请求（宿主闸给 401/403）必须被拒且一个字都不写；拿不到闸回 503；**反向检验**（把门锁删掉 ⇒ 同一批断言必红） |
| `verify-route-guard.mjs` | 宿主侧路由的「工具名单校验」自检 |
| `verify-save-guard.mjs` | 保存闸自检 |
| `verify-ui-consistency.mjs` | **显示层**守卫（页面显示的与实际行为说同一件事） |
| `verify-lock-ask-user-question.mjs` | 「锁的优先级高于用户的显式名单」：用户显式配的常驻名单里**没有** `ask_user_question`，它仍被判为常驻（锁压得住用户名单）；非锁的工具照常被收；设置页那一行**真的渲染**出来是灰的（disabled + 徽章「基础能力 · 不可收起」）；锁名单正好 3 个工具（`tool_visibility_list` / `tool_visibility_invoke` / `ask_user_question`） |
| `verify-main-agent-default.mjs` | 「主代理只读」这条规则的**默认值**：全新装时主代理**能直接看到** edit / write（默认关着）；显式配 `mainAgentReadOnly: true` 才收主代理的 edit / write（功能没被删，需要的人还能自己开）；子代理不受这条规则影响；代码与文档里不再出现「默认开启」那套说法。判定全部来自**运行时算出来的 deny 名单**（`computeDenyList`），不是 grep 函数名；另有控制组保证这份 deny 名单不是空的 |
| `verify-proxy-channel.mjs` | 代理通道的**回归守卫**（P1「代理自锁」复发）：从 `lib/index.js` 的调用点里把「代理拒绝」那个 if 的**条件表达式原样抠出来求值** —— 自己的元工具（`tool_visibility_invoke` / `tool_visibility_list`）必须**不拦**、`ask_user_question` 必须**拦**；另守住「收不掉」那层（`isLockedToolName`）与「代理拒绝」那层不互相污染，以及守卫自身有效（判据里的自由名字解析得到、判据依赖工具名） |
| `verify-settings-count.mjs` | 设置页的**计数**：`summarize` 的总数 == 各行工具数之和；「包行工具数 + 归属异常数 + 独立工具数 === 全量工具数」；已知答案的假数据集算出来的每个数字都等于预期；页面显示的覆盖率 / 每轮工具数 / 隐藏数 / 已选项数就是 `summarize` 算出来的那几个（页面与算法不许各算各的） |
| `verify-settings-groups.mjs` | 设置页**按前缀分组 + 展开逐个取消**：分组由 `groupToolNames` **现算**（不是写死的数字）；本插件自己的 `tool_` 组渲染成禁用态、取消不了；展开后能**逐个取消**（只摘掉被取消的那个；靠包常驻的要把它从常驻包名单里摘出来）；顺带守住页面那份 `groupToolNames` 与 `lib/index.js` 那份**逐字一致**的漂移哨兵 |
| `verify-display-order.mjs` | 设置页的**显示顺序快照**（用户 2026-12-14 拍板）：**打开只读**上次落盘的那份，**没有快照 ⇒ 默认顺序（按名字）**（不计算、不落盘、不阻塞首屏）；点「统计」「保存」**成功**后才**重算并落盘**；切页签 / 勾选 / 数据刷新**都不重算**。含变异自测：**把重算绑回「打开」⇒ 必红** |
| `verify-host-restrict-report.mjs` | 「宿主拒绝收窄」那条路 + 「老字段读时迁移」那段判定。`lib/index.js`：`restrictWithHostReport` / `findHostRejectedNames` / `probeHostRestrict` —— 宿主是**全有或全无**，所以「一个名字收不掉」不许拖垮全部收窄：找得到 ⇒ **报出来**（rejected 点名 + reason 点名）且剔掉重试 ⇒ 其余照收；剔完仍不行 ⇒ **整体不收** + 宿主报错原样带出；探针**成功即撤销**、不留副作用、次数是**二分**级的。`lib/policy.js`：`mergeLegacyResidentNames` 老字段迁移三档 —— 老名单非空 ⇒ **追加**在后面；老名单空、`residentPackages` 非空 ⇒ 老名单就是点名名单、**不带**「全选」哨兵；两个都空 ⇒ **必须带**「全选」哨兵（否则用户从「全部常驻」悄悄变成「只留这几个」） |
| `verify-resident-consistency.mjs` | 「常驻口径」：两个名单都空（从没配过）时页面与判定层必须同答案；「包类全选」不许波及「工具类」（算不出归属包的 ⇒ 不常驻）；「工具名单点名的」照常常驻；外加「页面列出来但算不出归属包」那条边角 |
| `verify-stats-filter-ui.mjs` | 排行榜（调用统计里的「调用最多的工具」那张表）：不在宿主当前工具表里的工具**带「已移除」徽标**，还在工具表里的**一个字都不许多写**；「所有工具 / 当前生效工具」筛选按钮组**默认选中「所有工具」**，切到「当前生效工具」⇒ 已移除的行不出现、统计数字跟着变、出现「已隐藏 N 个」说明，切回来 ⇒ 行全回来且说明消失；筛选是**纯前端过滤**（不改数据、不写配置、不请求服务端）；快照说明那行字号比正文小一号且**位置不动** |
| `verify-stats-source.mjs` | 统计的**数据源**（2026-12-07 task-34）：设置页显示的统计必须来自**此刻磁盘上**那份（`policy.json`），不是构建时烘进产物里的旧快照 —— 路由返回的 `generatedAt` **等于**磁盘 policy.json 的；磁盘快照里没有的工具**不会**出现在榜上；统计结果落盘（`<dataDir>/stats-snapshot.json`）后**重开页面能读回**上次结果 + 统计时间；落盘文件不存在 / 是坏 JSON 时退回「还没统计过」且**不抛错**；写盘失败要 **warn**（不许静默吞） |

| `verify-stats-daily.mjs` | 「按天明细」统计（2026-12-08 task-36）：首次扫描产出**按天结构**且每天的 `tools` 合计等于该天 `calls`；**只保留 10 天**（塞 11 天第 11 天被裁掉）；**书签生效**（同一个会话连扫两次第二次新增 0，不重复计数）；**增量正确**（追加新事件只增记增量：昨天 100 次 + 今天 50 次 ⇒ 昨天仍 100、今天 50）；**按本地时区分桶**（跨 0 点落两个不同日期，不是 UTC）；`getRecentDays(5)` 只返回最近 5 天且合计正确；坏 JSON / 文件不存在 ⇒ 从空开始不抛错；**并发保护**（同时调两次扫描第二次被拒，不两次同时写盘）；坏帧跳过；定时器（过 0 点 +60 秒、启动补跑 60 秒）；会话存档**全程只读** |

| `verify-stats-daily-ui.mjs` | 设置页的**按天统计**（2026-12-08 task-37；口径按 task-39 改成「**不含当天**」，共 **47 条断言**：①3 ②4 ③3 ④6 ⑤4 ⑥5 ⑦8 ⑧3 ⑨2 ⑩5 ⑪4，跑一遍全过）：有按天明细时天数下拉框**不带 `disabled`**（恢复可用）；**按天窗口右端是昨天**（`yesterdayKey` 与窗口末位都是昨天），**窗口里一天都没有今天**（`todayKey` 仍按本机本地日期算，但**当天不参与统计**）；窗口最新那天（昨天）没数据时 ⇒ 总量就是那几天的真实账，**不拿别的天冒充**（也不按老口径从今天数），并标出「最新那天没数据」；选的天数超过已有天数 ⇒ 标出「实际有几天数据」；统计页**只有一条** `.stats-note` 口径说明（「不含当天 / 从昨天往前数」），别的提示一律 `.stats-hint`；**没有**展开/收起按钮（`stats-toggle` / `stats-collapse` 不在 DOM 里）、**没有**「工具调用次数统计」那个标题（`statsTitle` 词条已删）；统计结果**正文永远展开**（`.stats-body` 不带 `hidden`）；tab 条渲染在两个面板之前；**没有**按天明细 ⇒ 退回旧行为（下拉框停用 + 原有说明文字还在）；路由 `?days=N` **夹在 1~10**、缺省 5、返回的 daily **不含当天**（最后一天是昨天）、读不到文件时不抛错且 `snapshot`/`stats` 不变；页面一次要 10 天 ⇒ 改天数**就地重算**（不必再请求）；「昨天」按**本机本地日期**算，不是「数据里最新那天」 |

| `verify-package-origin.mjs` | **归属识别**（2026-12-09 t47）：识别器认得插件**导出的字符串数组**
| `verify-selftest-isolation.mjs` | **自检隔离**（2026-12-13，机制 A）：全部自检在**隔离的 DSH_HOME** 里跑，跑完后**生产目录**（`<DSH_HOME>/storages/dsh-tool-visibility`）逐文件哈希与 mtime **一个字节都没变**（自检不许把假读数写进生产目录）；meta-check 报真实数量（跑了多少条自检、扫了多少个生产文件），并含一条变异用例（某个自检故意写生产目录 ⇒ 必红） |
| `verify-diagnostics-contract.mjs` | **诊断字段契约**（2026-12-13，机制 B）：诊断键有**唯一一份定义**（`lib/diagnostics.js`，生产端写与读取端读都 import 它）；读取点用 glob **扫出来**（不手抄）；读了契约外的键 ⇒ 判红；生产端不许 `?? 0` 静默默认；声明了来源的字段读错来源段 ⇒ 判红（`ownerCache.hostPackages` 那条死读数就是它抓的）；含变异用例 |
| `verify-root-cause-ledger.mjs` | **根因账本**（2026-12-13，机制 C）：代码与文档里引用的 RC-id 必须能在 `docs/measurements/root-causes.md` 里找到，账本引用的证据文件**真实存在**；没有证据的结论不许记成已证实；含变异用例 |
| `verify-no-local-paths.mjs` | **脚本禁本机绝对路径**（2026-12-13，机制 F）：`lib/` 与 `scripts/` 里的脚本一律不许出现本机绝对路径 / 固定用户名 / 固定端口 / 固定 profile 名（这个插件要发市场，别人装上必须照样跑）；扫描面运行时枚举（不写死文件清单），白名单每条写明理由；含变异用例（往受管脚本里写回一条本机路径 ⇒ 必红）。2026-12-27 t10：会写回已废弃客户端设置包且写死主仓路径的历史一次性脚本 `scripts/fix-client-inject.cjs` 已删除，它的 LEGACY-SCRATCH 白名单例外同步移除（实际读数：扫 100 个文本文件、未豁免命中 0 处、白名单 18 条生效 18、其余 18 条原样保留） |
（`export const X_TOOL_NAMES = ['a_x','a_y']`）那种「工具名清单」写法 —— 三条筛选缺一不认
（**export 出来** / **≥2 项且全部同前缀** / **不含状态词错误词**）；**前后对比**：拿
`.archify/baseline/ownership-before.json` 比 ⇒ 只新增那一条漏认的归属，其余一个不变、
没凭空多出工具名；**反向验证**（临时副本上）：混进状态词的不认、同前缀的认；识别改回只看
注册属性时新路径断言变红 |

### 6.2 核心路径上**没有**自检的洞

| 核心路径 | 现状 | 证据 |
|---|---|---|
| **收窄判定 `computeDenyList`（`lib/index.js:1597`）** | ❌ **无直接自检**。`verify-phase-removal.mjs:94-96` 只 grep 了它的**函数签名**；判定内容本身（哪些名字进 deny、与 `restrictableNames` 求交集、与保护集求交集）**没有任何断言** | `grep -rn "computeDenyList" lib scripts` 只命中 `lib/index.js:1597/1755/1901` 与 `scripts/verify-phase-removal.mjs:93-96` |
| **`tools.restrict` 的真实收窄行为**（唯一真干活的那条） | ⚠ 只有 `verify-realtime-restrict.mjs`（去重判据）与 `verify-live-narrow.mjs`（读读数）两条，**没有一条断言「该收的被收了、不该收的还在」**。断言这件事的两条（`verify-narrow.mjs` / `verify-protect.mjs`）测的是永久降级的 assemble 路 | §2.4 |
| **设置页计数**（`buildRows` `lib/settings-page.js:490`、`summarize` `lib/settings-page.js:868`、`filterEmptyPackages` `lib/settings-page.js:734`） | ❌ **无自检**。`grep -rn "summarize" scripts/*.mjs` = **0 命中**。而最近三个 commit（`cf81f9d` `43c0c13` `41ef503`）**全是在修设置页计数**（「dsh-ops 显示 4 个」「包行显示 0 个工具」） | `git log --oneline` 前三条；`grep -rn "summarize" scripts/*.mjs` 空 |
| **配置落盘**（`writeLocalConfig` `lib/policy.js:794`） | ✅ 有：`verify-save-fallback.mjs:41`（写完读回来）。**但 `config.json` 的存在没有进 runtime.json / boot.json 的 diagnose** ⇒ 用户勾了没生效时，**插件自己不知道** | `grep -n "localConfig" lib/index.js` = 0 命中 |
| **登记表模块的采集链** | ❌ 无自检（因为它整条链都不可达，见 §4.2）——**2026-12-04 整个模块已删，这条洞随之消失** | — |
| **产物 `lib/client.js` 是否存在** | ⚠ `verify-artifact-freshness.mjs` 只比**指纹**。文件**不存在**（新克隆的仓库）时，比对的是「没有指纹 vs 磁盘指纹」⇒ 要看它具体怎么处理 missing 分支 | `lib/artifact-freshness.js:127-155` |

---

## 问题清单

| # | 问题 | 严重程度 | 修不修 | 修的话该动哪个函数 |
|---|---|---|---|---|
| 1 | **三套收窄机制并存，只有 `tools.restrict` 在干活**。assemble waterfall 每轮跑 211 次但永久降级（宿主 assembly 不带 `tools` 数组），provider 只做记账。头注释、代码注释、`lastProvider.mechanism` 标签三处说法互相矛盾 | **严重** | **修** | ① 把 `narrowAssembly`（`lib/index.js:1185`）与它的两个注册点（`lib/index.js:3339` 全局 / `lib/index.js:2080` 每会话）**删掉**，只留 `applyRestrict`（`lib/index.js:1856`）；② `makeToolProvider`（`lib/index.js:1397`）保留记账但把 `lib/index.js:1424` 的 `mechanism: 'assemble-waterfall'` 改成 `'tools.restrict'`；③ 同步改 `lib/index.js:9-40`（文件头）、`lib/index.js:1391`、`lib/index.js:3403-3410` 三处注释 |
| 2 | **自检测的是已作废的那条路**。`verify-narrow.mjs` / `verify-protect.mjs` 断言 assemble waterfall，而真机上它永不收窄 ⇒ 绿灯不代表「保护工具没被收掉」 | **严重** | **修** | `scripts/verify-narrow.mjs:151`（`handlerOf(fake,'system-prompt/assemble')`）与 `scripts/verify-protect.mjs` 改成断言 `applyRestrict` 走 `tools.restrict({deny})` 后的可见集；`computeDenyList`（`lib/index.js:1597`）要能被单独调用（现在没 export） |
| 3 | **登记表模块 479 行里只有 1 个符号接线**，采集链（`collectFromContext`→`collectRegistry`→`writeRegistryFile`）整体不可达，那份登记表产物 JSON 从不产生；模块头注释与 `lib/index.js:124-129` 都宣称「接进采集链」，而 `lib/index.js:2837` 又说「已撤掉」 | **严重** | **已修**（2026-12-04） | 走的是第二条路：**整个模块已删**，`readPersistedHostToolNames` 已挪进 `lib/tool-ownership.js:435`（`lib/index.js:129` 从那儿 import） |
| 4 | **同一个文件名两个模块各定义一个常量**：`tool-ownership.json` 在 `lib/tool-ownership.js:69` 与登记表模块 `:57` 各有一份；`plugin-watch.json` 的读取在 `lib/tool-ownership.js:374` 与登记表模块 `:157` 各有一套实现、返回形状还不一样 | **严重** | **已修**（2026-12-04） | 走的是「保留 `lib/tool-ownership.js` 那一份」那条：登记表模块已整体删除，常量重复与两套读取实现一起没了 |
| 5 | **关键路径上的 catch 把证据吞掉**：`writeRuntimeSnapshot`（`lib/index.js:1455`）与 `recordInvoke`（`lib/index.js:1474`）写失败时完全静默 ⇒ runtime.json 写不下去时排障**没有任何线索**；`lib/index.js:1824` 读旧归属表失败会静默减半归属；`lib/policy.js:775` 读 `config.json` 失败静默丢设置 | **严重** | **修** | `writeRuntimeSnapshot`（`lib/index.js:1448`）、`recordInvoke`（`lib/index.js:1467`）的 catch 里补 `runtime.log.warn`；`lib/index.js:1824`、`lib/policy.js:775`、`lib/settings-route.js:53` 补 warn 并把原因写进 `runtime.diagnose` |
| 6 | **两个状态文件形状重复**：`boot.json` 的 `diagnose` 全是 0，`runtime.json` 的 `diagnose` 才是活的。头注释已经承认这点，但 `lib/index.js:26-28` 仍拿 boot.json 的 0 当「没被叫过」的证据 —— 这个坑踩过两轮 | **严重** | **修** | `writeBoot()`（`lib/index.js:3226`/`:3545`/`:3552`）里**不要**再写 `diagnose` 那份计数（只写配置与 ownership），或直接把 `boot.json` 改名成 `boot-config.json`；同时删掉 `lib/index.js:26-28` 那段注释 |
| 7 | **`tool-ownership.json` 与 `tool-owner-cache.json` 各存一份「工具→归属」**（47 个工具重叠、当前 0 冲突，但**没有机制保证不冲突**）。前者指纹全对才命中、否则整份重算；后者走「合并语义、只增不减」 | 次要 | **修**（或者明确写下「谁才是权威」） | `saveOwnerCache`（`lib/tool-ownership.js:787`）与 `loadOwnership`（`lib/tool-ownership.js:1938`）之间二选一：要么 `tool-owner-cache.json` 只留「插件→工具数」这种派生量，要么让它只引用 `tool-ownership.json` |
| 8 | **设置页计数没有任何自检**。`summarize` 在 `scripts/` 里 0 命中；最近三个 commit 全在修这一块的计数 bug | **严重** | **修** | 给 `buildRows`（`lib/settings-page.js:490`）、`summarize`（`lib/settings-page.js:868`）、`filterEmptyPackages`（`lib/settings-page.js:734`）补一条自检，断言「包行显示的工具数 == 该包实际声明的工具数」 |
| 9 | **`computeDenyList`（`lib/index.js:1597`）没有可测出口**，既没 export、也没有自检直接断言它 | **严重** | **修** | 把 `computeDenyList` 导出（现在 `lib/index.js:1597` 是模块内私有函数），补一条自检断言：保护集 ∩ deny = ∅、非 restrictable 的名字不进 deny、统计不足时 deny 为空 |
| 10 | **`lib/client.js` 是宿主实际加载的文件，却不在 git 里**（`.gitignore` 第 3 行）。按 README 从 git 装 → 没有这个文件 → 设置页坏，且 `verify-artifact-freshness.mjs` 只比指纹不查存在 | 次要 | **修** | 要么把 `lib/client.js` 纳入 git（去掉 `.gitignore` 那行），要么在 `apply()` 里检查文件缺失并**降级成「设置页不可用」而不是白屏**（检查点：`lib/index.js:2961 apply` 与 `checkArtifactFreshness`（`lib/artifact-freshness.js:207`）） |
| 11 | **9 个导出彻底没人用**（`lib/index.js:156` `META_TOOLS`、`lib/settings-route.js:29` `SETTINGS_ROUTE_NAME`、`lib/tool-ownership.js:1575` `packageOrigin`、登记表模块的 `:157` `:410` `:471`、`lib/official-bundles.js:130` `officialBundleKind`（**已删**，见右）、`lib/packages.js:431` `clearRuntimeOwners`、`lib/packages.js:704` `getPackageDescriptions`）；另 3 个（`collectFromContext` `collectRegistry` `writeRegistryFile`）只被死代码引用 | 次要 | **部分已修**（2026-12-04 / 2026-12-09） | 登记表模块那 3 个随模块删除一起没了；`officialBundleKind` 随「官方名单机制」一起删掉（官方判定改成按作者标识，2026-12-09）；剩下的按 §4.1 表逐个删；`META_TOOLS`（`lib/index.js:156`）与 `OWN_TOOL_NAMES`（`lib/index.js:1486`）两份名单要合并成一份 |
| 12 | **登记表模块 `:211` 的 `readPersistedHostToolNames` 注释说「内部不再调用，保留给诊断脚本用」，但 `lib/index.js:2842` 就在主链路上调它** —— 注释与调用点直接打架 | 次要 | **已修**（2026-12-04） | 随问题 3 整个模块删掉；这个符号现在在 `lib/tool-ownership.js:435`，注释与调用点的矛盾一并消失 |
| 13 | **`lib/index.js:124-129` 的「已接进采集链」与 `lib/index.js:2837` 的「已撤掉」互相矛盾** | 次要 | **修** | 随问题 3 一起改，二选一 |
| 14 | **`boot.json` / `runtime.json` 之外还有 `config.json`、`tool-watch.json`（从不写）、那份登记表产物 JSON（从不产生）** —— 状态目录里有 3 个文件在真机上没有有效写入方 | 次要 | **部分已修**（2026-12-04） | 登记表产物 JSON 随问题 3 一起没了；`writeOwnToolWatch`（`lib/tool-ownership.js:403`）还在，仍待处理 |

---

## 附：本次调查用到的只读命令

```bash
# 模块与行数
wc -l lib/*.js | sort -rn
# 导入图与循环依赖
grep -n "from '\./" lib/*.js        + DFS 脚本
# 收窄机制定位
grep -n "narrowAssembly\|tools\.restrict\|restrictSkipReason\|assembleCalls" lib/index.js
# 真机读数
node -e "const r=require('C:/Users/Administrator/.dsh/storages/dsh-tool-visibility/runtime.json');console.log(r.diagnose)"
# 死代码（206 个导出逐个词边界匹配）
node 死代码扫描脚本.mjs
# 空 catch
node catch 扫描脚本.mjs
# 自检覆盖
for f in scripts/verify-*.mjs; do echo "$f restrict=$(grep -c restrict $f) assemble=$(grep -c assemble $f)"; done
grep -rn "summarize\|computeDenyList" scripts/*.mjs
# 只读性证明（调查前后一致，只多出本文件）
git status --porcelain
```
