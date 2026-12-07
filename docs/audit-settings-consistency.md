# dsh-tool-visibility 设置页数字 vs 实际收窄名单 —— 口径一致性审计

- 审计范围：只读。未修改任何源码/配置，未重启 DSH，未装卸插件。
- 审计对象：`plugins/dsh-tool-visibility/`（工作区副本），数据目录 `C:/Users/Administrator/.dsh/storages/dsh-tool-visibility/`
- 现场读数时间：2026-12-04（宿主仍在运行，`runtime.json` 会被边跑边改写；下文每个数字都标了取数时刻的来源）
- 结论一句话：**设置页显示的每一个数字，都不是从「实际生效的收窄名单」那份宿主工具表算出来的。** 它们来自另外三套口径（源码扫描归属表 / 离线调用快照 / 构建期烘焙的快照），因此「勾了什么」与「什么真的常驻」之间存在多处可解释的偏差。

---

## 0. 先说清「实际生效的收窄名单」到底是什么

| 概念 | 取数位置 | 本机实测 |
|---|---|---|
| `restrictableNames`（收窄唯一依据） | `lib/index.js:1604` `view = tools.view(agent)` → `lib/index.js:1607` `const restrictable = [...(view?.restrictableNames ?? [])]` | agent `mnemon-review-v1-6eddab1d-a28a-44d7-8af7-b86ed0de55fb`：`protectBreakdown.total = 188`（`runtime.json`）；agent `mnemon-r`：`lastRestrict = {denyCount:112, keptCount:76}`（112+76=188，同一张表） |
| 另一份（另一个 scope 的 view） | 同上，但 agent/scope 不同 | `lastProvider.total = 94`（scope `session-c7db8d03-…`），`protectedKept = 66` |
| 宿主「真实注册的工具表」 | `lib/tool-scan.js:286` `readHostToolRegistry()` —— 读会话存档里的请求头 `data.header.tools` | 磁盘判定表里 `hostToolNames` = 196 个名字 |
| 源码扫描归属表（工具→包） | `lib/tool-ownership.js` 扫插件源码 + `KNOWN_RUNTIME_PUBLISHERS` 补齐 | 磁盘 `tool-ownership.json` 的 `tools` = 100 条；**产物 `lib/client.js` 里烘的那份 = 67 条**（产物是旧的，见问题 3） |
| 调用统计快照 | `scripts/usage-raw.json`（构建期烘进 `__DT_SNAPSHOT__`） | `merged` = 110 个工具名 |

**关键事实**：`restrictableNames` 是**每个 agent 各自的**工具表。同一时刻，两个 agent 分别是 188 和 94。
所以任何「设置页的 N 个工具」与「实际收窄的 M 个工具」放在一起比，**必须先说是哪个 agent 的 M**。代码里已经承认这件事（`lib/index.js:1690-1699`：「诊断 41」与「lastProvider.protectedKept 68」分属两个不同的 agent，工具表根本不是同一张）。

---

## 问题 1：设置页每个数字的来源，逐个拆

### 1.1 包行的「N 个工具」

| 项 | 位置 |
|---|---|
| 渲染 | `lib/settings-page.js:1215-1217`：`row.toolsUnknown ? copy.toolsUnknownUnit : \`${row.tools.length || 0} ${copy.toolsUnitShort}\`` |
| 数据 | `lib/settings-page.js:536`：`tools: bucket ? [...bucket.tools].sort() : []` |
| bucket 来源 | `lib/settings-page.js:529-556` 的 `byPackage` Map |
| 归属判定 | `lib/settings-page.js:538-543`：**优先 `getRuntimeOwnership()?.tools`**（即 `__DT_OWNERSHIP__.tools`，构建期从磁盘 `tool-ownership.json` 烘进来的**扫源码归属表**），回落 `packageOf(tool)`（静态前缀表） |
| 「声明了但窗口期没调用过」的补齐 | `lib/settings-page.js:570-591`（补进 `bucket.tools`，`calls` 记 0） |

⇒ **口径 = 「工具→包」的归属表**，不是宿主工具表，也不是 `restrictableNames`。
实测（当前产物 + 实时清单 31 个启用包）：`dsh-ops` 行显示 **18 个工具 / 13156 次调用 / verdict=owner**。

### 1.2 包行的「M 次调用」

| 项 | 位置 |
|---|---|
| 渲染 | `lib/settings-page.js:1219`：`${row.calls.toLocaleString('zh-CN')} ${copy.timesUnit}` |
| 数据 | `lib/settings-page.js:537`：`calls: bucket ? bucket.calls : 0` |
| 累加 | `lib/settings-page.js:555`：`bucket.calls += calls`（`calls` 来自 `merged`） |
| `merged` 来源 | `normalizeUsage(usage)`；`usage` = `__DT_SNAPSHOT__` = 构建期读的 `scripts/usage-raw.json`（`scripts/build-settings-client.mjs:189-199`、`:271`） |

⇒ **口径 = 离线调用快照（构建那一刻的文件内容）**，与宿主此刻的会话行为无关。

### 1.3 「三类之和」（包内 + 归属异常 + 独立工具）

| 项 | 位置 |
|---|---|
| 计算 | `lib/settings-page.js:664-681`：`usedTools` / `inPackageTools` / `anomalyTools` / `standaloneTools` / `declaredNotUsed` / `totalTools = usedTools + declaredNotUsed` / `sum = inPackageTools + anomalyTools + standaloneTools` / `balance.diff` / `balance.ok` |
| 渲染 | `lib/settings-page.js:1131-1144` `balanceErrorRow()` —— 只在 `ok === false` 时显红字 |

实测（当前产物）：`totalTools=145, usedTools=110, declaredNotUsed=35, inPackageTools=91, anomalyTools=0, standaloneTools=54, sum=145, diff=0, ok=true`。

⇒ **口径 = 「归属表 ∪ 调用快照」这个总体**，145。
它跟 `restrictableNames`（188 / 94）**没有交集保证，也没有任何换算关系**：145 既不是 188 的子集数，也不是 94 的子集数。
注意 `balance.ok=true` 只说明「这三类加起来等于页面自己认的全量」——它**不保证**这个全量等于宿主真实工具表。

### 1.4 「N 个包当前显示 0 个工具，已隐藏」

| 项 | 位置 |
|---|---|
| 文案 | `lib/settings-page.js:147`：`zeroToolsHiddenNote: '只显示有工具的包；{n} 个包当前显示 0 个工具，已隐藏（不代表这些包真的没有工具）'` |
| 渲染 | `lib/settings-page.js:1274-1279`：只在 `pkgView.hidden > 0` 时出现；`N = String(pkgView.hidden)` |
| N 的来源 | `lib/settings-page.js:734-748` `filterEmptyPackages()`：数 `row.tools.length === 0` 且**不是** locked、**不是** `toolsUnknown`（verdict='unknown'）、**不在**当前勾选名单里的包行 |

实测两套样本：
- **实时清单**（31 个启用包）→ 包行 40，其中 20 行 `tools.length === 0`；但这 20 行的 verdict 都是 `unknown` ⇒ `toolsUnknown=true` ⇒ 全部被豁免 ⇒ **hidden = 0**，那行提示**根本不显示**。
- **兜底路径**（宿主清单拿不到，`buildRows(snapshot, undefined, verdicts)`）→ 包行 48，空 selection 下 **hidden = 22**，提示显示「22 个包当前显示 0 个工具，已隐藏」。

⇒ **口径 = 「页面自己认的包行里、工具数算出来是 0、且不算『读不到』、且你没勾的那些行数」。**
它随 (a) 宿主清单能不能拿到、(b) 当前勾选、(c) 每个包的 verdict 三者变化 —— 同一个页面同一台机器，N 可能是 0 也可能是 22。

### 1.5 口径对照表（设置页 vs 收窄）

| 设置页上的数字 | 计算所依赖的总体 | 收窄侧对应物 | 同一口径？ |
|---|---|---|---|
| 包行「N 个工具」 | 扫源码归属表 `__DT_OWNERSHIP__.tools`（产物里 67 条 / 磁盘上 100 条） | `restrictableNames`（188 / 94） | ❌ 归属表与工具表是两个总体，且归属表是**构建期快照** |
| 包行「M 次调用」 | `scripts/usage-raw.json`（离线） | 无对应物（收窄不看调用量，包模式只认包名） | ❌ |
| 三类之和 145 | 归属表 ∪ 调用快照 | `restrictableNames` | ❌ |
| 「N 个包已隐藏」 | 页面自己的包行 + verdict + 当前勾选 | 无对应物 | ❌ |
| 摘要「约 N 个工具/轮」（`summarize`，`lib/settings-page.js:868-897`） | 已勾选行的 `row.tools.length` 之和（实测 57） | `keptCount`（76）/ `visible`（89） | ❌ 一个是「你勾的包声明了多少工具」，一个是「这张 agent 表上实际留下了多少」 |

---

## 问题 2：勾选 → 生效 的完整链路，以及「勾了但没生效」的全部路径

### 2.1 链路（按执行顺序）

```
① 用户勾选
   lib/settings-page.js:848-862  toggleSelection()  → selection.packages / selection.tools
② 组装配置载荷
   lib/settings-page.js:830-841  selectionToConfig() → { residentPackages: [...], residentTools: [...] }
   （包名单恒含 LOCKED_PACKAGES='dsh-tool-visibility'；工具为空时写哨兵 '__none__'）
③ 写入（两条通道）
   主通道 lib/settings-page.js:1572-1617  saveResidentConfigViaRoute()
        POST /dsh-tool-visibility/settings
        → 宿主 lib/settings-route.js:152 registerSettingsRoute()
        → lib/settings-route.js:47 resolveConfigEditor() → configEditor.edit(entry, current => merged)
        → 写进 profile 的 patch 行（本机：C:/Users/Administrator/.dsh/profiles/desktop/cordis.patch.yml:1529-1548）
   退路   lib/settings-page.js:1635-1673  saveResidentConfigFallback()
        → ctx.localConfigWriter / ctx.remote.<name>.writeConfig
        → 宿主 lib/policy.js:794 writeLocalConfig() → <dataDir>/config.json
④ 读取（只在 apply() 时读一次）
   lib/index.js:2968  normalizeConfig(plain, log)
        → lib/policy.js:541 → lib/policy.js:825 applyLocalConfig()（合并本地退路文件）
   lib/index.js:3232  runtime = { config: normalized, ... }
⑤ 收窄时消费
   lib/index.js:1636-1646  packageMode / pkgCfg / isResident(name, pkgCfg)
        → lib/packages.js:633 isResident() → :617 packageOf() → :567 resolveOwner()
⑥ 生效时机：需要重启 DSH（页面文案 lib/settings-page.js:112 / :114「改完点保存，重启 DSH 后生效」）
```

本机当前生效值（`C:/Users/Administrator/.dsh/profiles/desktop/cordis.patch.yml:1541-1548`）：
```yaml
residentPackages: [dsh-ops, dsh-codekg, dsh-tool-visibility, dsh-native-team-shell, dsh-goal-contract]
residentTools:   [ask_user_question]
```

### 2.2 「勾了但没生效」的全部可能路径

| # | 路径 | 触发条件 | 证据 |
|---|---|---|---|
| P1 | **归属口径不同**：设置页按「扫源码归属」分组，收窄按 `resolveOwner` 的**运行时记账层优先** | 同一个工具，设置页算出的包名与收窄算出的包名不同 → 你勾了 A 包，收窄时工具归 B 包 ⇒ 不常驻 | 设置页 `lib/settings-page.js:538-543`（只用 scanned 层）；收窄 `lib/packages.js:577-582`（`runtimeOwnerFor` 层在 `rt.tools` 之前）。浏览器半侧**没有**运行时记账与 owner cache（那是宿主进程内的模块级状态）⇒ 两边天然可能分叉 |
| P2 | **本地退路被宿主值压过** | 宿主原始配置里该键**已有非空值** ⇒ 本地 `config.json` 不参与判定 | `lib/policy.js:833-836`「宿主原始配置里这个键已有非空值 → 以宿主为准（本地文件视为过期副本，不参与判定）」。本机 `residentPackages` 已是 5 条非空 ⇒ **退路写入永远不生效**，而页面会显示「已保存（本地配置）」（`lib/settings-page.js:115`） |
| P3 | **`packageResident: false`** | 该键为 false 时包级常驻整条不参与 | `lib/index.js:1636` `packageMode = runtime.config?.packageResident !== false`；`:1642-1646` packageMode 为 false ⇒ `packageVisible` 为空。该键**不进宿主表单**（`lib/index.js:364-368`），只能手改文件 |
| P4 | **空数组表达不了「全关」** | 想「全不常驻」而写了 `[]` | `lib/packages.js:653-655`（residentTools）与 `:658-660`（residentPackages）：空数组 ⇒ 回落 `DEFAULT_RESIDENT_PACKAGES` / `DEFAULT_RESIDENT_TOOLS`（`lib/packages.js:139-144`）。反向的「白勾」 |
| P5 | **包名对不上** | 配置里写的是旧名/别名 | `lib/packages.js:103-106` `canonicalPackage` 现在是**恒等函数**（别名表已删，注释 `:95-98` 明说「旧名字不再被翻译」）⇒ 写旧名（dsh-tool-goal 等）就是别的包，命中不了 |
| P6 | **工具不在 `restrictableNames`** | 工具在会话自己的层（own layer） | `lib/index.js:1594-1598` 注释引宿主 `dsh-tools/lib/index.js:2991-3005`：own 层的工具**收不掉**。⇒ 勾了没变化；反过来没勾也还在（dsh-ops 的 18 个工具按会话按需发布，正是这种） |
| P7 | **主代理强制收起 edit/write** | 该 agent 是主代理 | `lib/index.js:1663-1681` + `lib/index.js:1520-1525`；`MAIN_AGENT_HIDDEN = ['edit','write']`（`lib/packages.js:203`）⇒ 勾了也照样收起 |
| P8 | ~~**保护名单优先**~~ **已作废**（2026-12-04 起保护名单只用于诊断） | —— | **保护名单不再永远可见**：可见性只由**勾选**决定（`lib/index.js` `computeDenyList` 的 visible = 勾选的包/工具 + 手动常驻名单 + 本插件元工具 + `run_code`）。⇒ 你勾掉 `edit` / `write`，它们就会被收。结构上收不掉的只有本插件自己的两个元工具与宿主保留名 `run_code` |
| P9 | **要重启** | 保存后没重启 DSH | 配置在 `apply()` 时读一次（`lib/index.js:2968`）；页面文案 `lib/settings-page.js:112` 已写明 |
| P10 | **包行「工具数读不到」** | verdict='unknown'（扫描器读不动入口） | `lib/settings-page.js:536`（`toolsUnknown`）+ `:1216` 显示「工具数读不到」；`lib/settings-page.js:740-747` 该类行不计入 hidden 但也不给工具数 ⇒ 用户能勾，勾了也看不出效果 |

> 补充（反向）：设置页说「N 个工具」但那 N 个工具**根本不在收窄范围内**（P6）——此时设置页的 N 是虚高的；
> 而收窄实际收起来的工具里，可能包含设置页**根本没列出来**的（归属算不出的走 `dsh-host` 宿主牌子，见 `lib/packages.js:596-604`）。

---

## 问题 3：产物新鲜度误报 —— 精确位置与该改哪边

### 3.1 比较逻辑在哪几行

**第一段（真正会误报的那段）—— 逐字节比较：**
- `scripts/verify-artifact-freshness.mjs:227-238`：`spawnSync(build-settings-client.mjs --check)`；非 0 ⇒ 打印「源码一致性：不过 —— 产物与当前源码不一致」并 **`:234` 直接 `process.exit(1)`**。
- 真正的逐字节比较在 **`scripts/build-settings-client.mjs:428-437`**：
  ```js
  const current = fs.existsSync(file) ? readText(file) : null;
  if (current === content) { /* 未变化 */ }
  else if (checkOnly) { drift = true; console.error('产物过期：' + …); }
  ```
  比较的是**整个文件**的字符串。

**产物里为什么会带上时间戳：**
- `scripts/build-settings-client.mjs:240-244`：`verdictsMeta = { fingerprint, scannedAt, count }`，其中 `scannedAt` 取自磁盘判定表（`:220`）。
- `scripts/build-settings-client.mjs:273` / `:318`：把它整份烘进产物 `const __DT_VERDICTS_META__ = …`。
- `lib/tool-ownership.js:2024`：磁盘判定表的 `scannedAt: new Date().toISOString()` —— **每次扫描都重写的墙上时钟**。

⇒ **产物字节不稳定的唯一来源就是 `scannedAt`。** 实证：`grep -c "2026-12-03T23:40:14.333Z" lib/client.js` → `1`（整个产物里只有这一处时间戳）。

**第二段（内容指纹比较）—— 不会因时间戳误报，但有反向问题：**
- `scripts/verify-artifact-freshness.mjs:156-169` `decide()`；`:165` `if (disk.fingerprint === artifact.fingerprint) → fresh`；`:168` → `stale`。
- 这个 `fingerprint` **不是判定表内容的哈希**，而是**包清单指纹**：`lib/tool-ownership.js:2019` `fingerprint: packageFingerprint`，`fingerprintOf` 在 `lib/tool-ownership.js:1915-1924` = sha256(`name@version:enabled` 列表)。
- 条数不一致只**提醒**不失败（`:166` `countMismatch` → `:211-213` 只打一行提醒）。

### 3.2 本次审计的现场实测

```
$ node scripts/verify-artifact-freshness.mjs ; echo "REAL EXIT=$?"
源码一致性：不过 —— 产物与当前源码不一致（build --check 退出码 1）
[build-settings-client] 产物过期：lib\client.js
[build-settings-client] 产物过期：docs\settings-preview.html
REAL EXIT=1
```

产物 vs 磁盘：
```
产物内嵌 meta : {"fingerprint":"6bb9cdec63b8…","scannedAt":"2026-12-03T23:40:14.333Z","count":319}
磁盘 meta     : fingerprint=ea3becf3bfba…  scannedAt=2026-12-03T23:48:01.925Z  verdicts 319 条
```
逐条比对产物的 `__DT_VERDICTS__` 与磁盘 `verdicts`：
```
verdicts BYTE-IDENTICAL: false
only in artifact: 0    only in disk: 0
changed value: 4
  @goodandready/dsh-context-lens : absent -> unknown
  dsh-live-compact                : absent -> unknown
  dsh-plugin-feishu-im            : unknown -> owner
  dsh-wsl-workspace               : unknown -> owner
```

⇒ **这一次不是纯时间戳误报**：判定表真的漂了 4 个包（指纹也变了，说明包清单在两次扫描之间动过 —— 装/卸/开关了一个包）。
⇒ 但**误报机制是真实存在的**：只要「判定表内容一字未改、只是宿主重扫了一次」，`scannedAt` 就会让重建字节不同 → `--check` 报「产物过期」→ `verify-artifact-freshness` 在 `:234` 退出 1，**而且它根本走不到第二段的指纹比较**（那段本来是不会误报的）。

### 3.3 结论：改比较逻辑，不改产物

**应该改比较逻辑（只比内容、不比时间戳），不要把时间戳从产物里拿掉。** 理由：

1. `scannedAt` 正是诊断信息本身的来源 —— `scripts/verify-artifact-freshness.mjs:191`（打印「产物烘焙时刻」）、`:197-198`（「产物是哪一刻烘的 / 磁盘上的是哪一刻」）。拿掉它，过期时就没有话可说了。
2. 真正要保新鲜的是 **`__DT_VERDICTS__`（判定表）与 `__DT_OWNERSHIP__`（归属表）**，时间戳只是展示。

建议的最小改法（未实施，本单为只读审计）：
- `scripts/build-settings-client.mjs:428-437`：比较前把两边的 `__DT_VERDICTS_META__` 里的 `scannedAt` 归一化成占位符（只影响这一处），或新增 `--check-content` 模式，只比对 `__DT_VERDICTS__` / `__DT_OWNERSHIP__` 两段的 JSON。
- `scripts/verify-artifact-freshness.mjs:227-238`：不要在源码一致性检查失败时立刻 `exit(1)`；应先跑完第二段指纹比较，把两种结论分开报（「源码产物不一致」与「判定表已过期」是两件事，现在被混成一句）。
- **另外补一个反向缺口**：第二段的 `fingerprint` 应改成**判定表内容哈希**，而不是包清单指纹。否则「包清单没动、判定表变了（absent↔unknown 这种翻转）」⇒ 指纹相同 ⇒ 判 `fresh`（假阴性），而条数一致时连提醒都不会出（实测这 4 个包翻转时条数都是 319）。

---

## 问题 4：写死的 18 个工具名

### 4.1 名单与对账方式

- 定义：`lib/tool-ownership.js:98-124` `KNOWN_RUNTIME_PUBLISHERS` → `'dsh-ops'` → 18 个 `ops_*` 名字。
- 使用：`lib/tool-ownership.js:136-198` `applyKnownRuntimePublishers()`。
- **它跟宿主真实工具表只做「在不在场」的信号，不做逐名对账**：
  - `lib/tool-ownership.js:150-155`：从宿主工具表 `hostToolNames` 里看这 18 个**有没有任何一个出现**；有 ⇒ 认为 dsh-ops 在场（注释 `:141-149` 说明原因：dsh-ops 不在插件清单里，只能靠宿主工具表判断）。
  - `lib/tool-ownership.js:157-165`：一旦在场，**18 个名字全部**记到该包名下（`tools[name] = pkgName`），并把 verdict 强行改成 owner（`:177-180`）。
  - 逐名对账**不存在**。本机宿主表里只有 **5 个** ops 名字：`ops_bash, ops_discover_tools, ops_glob, ops_grep, ops_inspect_local_file`（磁盘 `tool-ownership.json` 的 `hostToolNames` 共 196 个）。
- 现有的对账手段是**对着 dsh-ops 的源码常量**，不是宿主工具表：`scripts/verify-known-runtime-publishers.mjs:29-40` import `dsh-ops/lib/capabilities/registry.js`，算 `NATIVE_FILE_TOOLS + IN_PROCESS_TOOLS + DISCOVERY_TOOL_NAME` 再加 `TOOL_PREFIX`。

实测：
```
$ node scripts/verify-known-runtime-publishers.mjs
  · dsh-ops：清单 18 个名字全部能在源码里对上
PASS  已知运行时发布者清单自检通过（1 个包）     EXIT=0
```

### 4.2 ops 插件增删工具时会不会漏？—— 会，而且不对称

| 变化 | 自检行为 | 后果 |
|---|---|---|
| dsh-ops **改名 / 删工具** | `scripts/verify-known-runtime-publishers.mjs:79-83` ⇒ **FAIL 并点名**（「清单里的这些名字在它源码里算不出来」） | 红灯可见，但清单要**手工**改 `lib/tool-ownership.js:104-121`；不改则设置页会给一个**不存在的工具**记工具数/调用量（幽灵工具） |
| dsh-ops **加工具** | `scripts/verify-known-runtime-publishers.mjs:84-86` ⇒ 只打一条 **note**（「源码里还声明了清单没收录的…（不算失败，但要考虑补进去）」） | **静默漏掉**：新工具不在名单里 ⇒ 不记到 dsh-ops 名下 ⇒ `resolveOwner` 第 ⑤ 层（宿主牌子，`lib/packages.js:596-604`）把它挂到 `dsh-host` ⇒ 设置页上它是「宿主内置」而不是 dsh-ops ⇒ dsh-ops 的工具数少 1、别的包多 1，而 **balance 等式照样平**（只是重新分配），页面自己不会报错 |
| dsh-ops **没装** | `scripts/verify-known-runtime-publishers.mjs:62-65` ⇒ 直接跳过源码核对 | 清单可以长期腐烂没人发现 |
| 名单里某工具**运行时没发布** | 无检查 | 名义 18 个 vs 本机当前 5 个 —— 这是**设计如此**（`lib/tool-ownership.js:84-88` 已说明「dsh-ops 按会话/预设按需发布」），但设置页把它显示成「这个插件声明了 18 个工具」，容易被读成「此刻有 18 个」 |

**结论**：这份名单只防「改名/删除」，**不防「新增」**；而且它对账的对象是「源码声明」，不是宿主真实工具表。
本机宿主工具表 5 个 vs 声明 18 个，差 13 个 —— 这 13 个是「按需发布」，不是错误，但页面上的 18 必须配一句说明才不会被误读。

---

## 不一致清单

| # | 哪两个数字 | 为什么不一致 | 建议怎么统一 |
|---|---|---|---|
| I1 | 设置页「N 个工具（包行）」 ↔ 收窄的 `restrictableNames`（188 / 94） | 设置页数的是**扫源码归属表**（构建期烘焙的 67 条），收窄数的是**每个 agent 各自的宿主工具表**。两个总体不同，且设置页那份是构建期快照 | 设置页在包行上标注「其中可收窄的 K 个」（K = 该包工具里落在本 agent `restrictableNames` 的个数），需要把当前 agent 的 `restrictableNames` 透传到浏览器半侧；工具数与「可收窄数」并排显示，别让一个数顶两用 |
| I2 | 设置页「N 个工具」 ↔ 同一包在 `runtime.json` 里的实际可见数 | 归属表是**构建期快照**：产物 `__DT_OWNERSHIP__.tools` = 67 条，磁盘 `tool-ownership.json` = 100 条，`hostToolNames` 产物 79 / 磁盘 196 | 产物过期时设置页静默用旧归属 ⇒ 数字错且无人察觉。修法见问题 3（改比较逻辑）＋ 让产物过期时在页面上显式提示「归属表已过期」 |
| I3 | 设置页「M 次调用」 ↔ 任何实时口径 | `scripts/usage-raw.json` 是构建期快照，与宿主此刻行为无关；页面上叫「调用」但没有时间窗说明 | 文案改成「最近 N 天调用（截至构建时刻）」并把 `usage-raw.json` 的生成时间打在页面上；或改成从宿主会话实时取 |
| I4 | 「三类之和 145」 ↔ `restrictableNames` 188 | 145 = 归属表 ∪ 调用快照；188 = agent 工具表。`balance.ok=true` 只证明自洽，不证明等于宿主表 | balance 的分母改成「本 agent 工具表里的工具数」，并把 `restrictableNames` 里**没被页面列出来**的条名单独列出（那才是真正会「白收/白留」的部分） |
| I5 | 「N 个包已隐藏」的 N（0 或 22） ↔ 用户预期的「有几个包没工具」 | N 随 (a) 宿主清单能不能拿到 (b) 当前勾选 (c) 每个包 verdict 三者变化；同机同页可能是 0 也可能是 22 | 把「读不到（verdict=unknown）」和「确实是 0」**分成两个数**显示，别用一个 `hidden` 混着；文案补一句「其中 M 个是工具数读不到」 |
| I6 | 摘要「约 57 个工具/轮」 ↔ `keptCount` 76 / `visible` 89 | 57 = 「你勾的包**声明**了多少工具」；76/89 = 「这张 agent 表上**实际留下**了多少」。一个用归属表、一个用工具表 | 摘要改成「勾选的包声明 57 个工具，其中 43 个在本会话可收窄、实际常驻 38 个」——把三个数分开，别合并成一个 |
| I7 | dsh-ops「18 个工具」 ↔ 宿主表里的 5 个 ops 名字 | 18 = **源码声明**（`KNOWN_RUNTIME_PUBLISHERS`），5 = 宿主**当前枚举**到的；按需发布的 13 个此刻不可见 | 包行加副标题「声明 18 个，当前会话发布 5 个」；把「声明数」和「本会话可见数」分成两列 |
| I8 | 「勾了 dsh-ops 却没生效」 | 归属口径不同（P1：设置页用 scanned 层、收窄用 runtime 记账层）+ 工具可能不在 `restrictableNames`（P6） | 设置页的勾选语义必须与 `resolveOwner` 的**同一层**；建议设置页也走 `resolveOwner`（把运行时记账 + owner cache 一并烘进产物），或在页面上写明「本包工具数按源码声明计算，与收窄口径可能差 N 个」 |
| I9 | 「保存成功」提示 ↔ 实际写入 | 退路写本地 `config.json` 时，宿主已有非空值则本地文件**不参与判定**（P2，`lib/policy.js:833-836`），但页面显示「已保存（本地配置）」 | 退路写入后回读 `runtime.config` 校验；若被宿主值压过，明确提示「本地值被宿主配置覆盖，未生效」 |
| I10 | 产物新鲜度检查的结论 ↔ 判定表内容 | 逐字节比较含墙上时钟（问题 3）；且指纹比的是**包清单**不是判定表内容（假阴性） | 改比较逻辑：忽略 `scannedAt` 比内容 + 指纹换成判定表内容哈希；并把「源码不一致」与「判定表过期」两段结论分开报 |

---

## 附：本次审计用到的实测读数（全部只读）

```
$ node scripts/verify-artifact-freshness.mjs            → REAL EXIT=1
  源码一致性：不过 —— 产物与当前源码不一致（build --check 退出码 1）
$ node scripts/verify-known-runtime-publishers.mjs       → PASS, EXIT=0
    dsh-ops：清单 18 个名字全部能在源码里对上
$ node -e '<按产物数据跑 buildRows/filterEmptyPackages/summarize>'
    package rows (live inventory 31 enabled) : 40
    standalone tool rows : 54      anomaly rows : 0
    balance : {totalTools:145, usedTools:110, declaredNotUsed:35,
                inPackageTools:91, anomalyTools:0, standaloneTools:54,
                sum:145, diff:0, ok:true}
    hidden packages (live inventory, 空 selection) : 0
    hidden packages (兜底 inventory=undefined, 空 selection) : 22
    dsh-ops row : {tools:18, calls:13156, verdict:"owner"}
    summary (live config selection) : {selectedCount:5, totalCalls:24799,
        residentCalls:15469, residentTools:57, hiddenTools:108, coverage:0.624}
$ node -e '<读 runtime.json>'
    protectBreakdown : {total:188, protectedCount:48, agentId:"mnemon-review-v1-…"}
    lastRestrict     : {agentId:"mnemon-r", denyCount:112, keptCount:76}
    lastProvider     : {total:94, visible:89, hidden:5, protectedKept:66}
$ node -e '<读 tool-ownership.json>'
    fingerprint=ea3becf3…  scannedAt=2026-12-03T23:48:01.925Z
    verdicts=319  tools=100  hostToolNames=196（其中 ops_* 只有 5 个）
$ grep -n "residentPackages" -A 4 \
    /c/Users/Administrator/.dsh/profiles/desktop/cordis.patch.yml
    residentPackages: [dsh-ops, dsh-codekg, dsh-tool-visibility,
                       dsh-native-team-shell, dsh-goal-contract]
    residentTools:   [ask_user_question]
```
