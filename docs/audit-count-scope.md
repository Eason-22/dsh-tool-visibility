# dsh-tool-visibility「被收起的工具数量」口径审计

> **本文是 2026-12-04 的历史审计快照**（调查时刻：2026-12-04，会话时区 +08:00）。
> 当时所有 `runtime.json` 读数都是**当时**的实时读数，那个文件由插件每轮组装重写，所以数字会漂。
>
> **⚠ 2026-12-06 更新（三态收敛）—— 本文里下面这几条口径已经变了**：
>
> | 旧口径（本文写的） | 现在的口径 | 为什么变 |
> |---|---|---|
> | `state.hiddenNames` | **已删** | 它是 provider 每轮整个覆盖重写的**快照**，会跟宿主不一致 ⇒ 状态只问宿主（方案铁律 3）。 |
> | `state.visibleNames` | **已删** | 唯一读者是那个**从来没被调用**的死函数 ⇒ 2026-12-06 收尾单连函数带字段一起删。 |
> | `state.lastAssemble` / `runtime.diagnose.lastAssemble` | **已删** | 同上（唯一读者就是那个死函数）。 |
> | `readAssembleReading` / `hiddenToolBytes` | **死函数，已删** | 图谱可证零调用点（callers = []）。 |
> | 「可见 N / 收起 M」两个数 | **三态**：🟢 常驻 / 🔵 已收起 / 🟡 收不掉 | 每个工具**恰好一个状态**；判定只问宿主（锁名单 + 宿主能不能收 + 用户的勾选）。 |
> | 受保护集合 = 元工具 + 宿主保留的传输名 | 受保护集合 = **本插件自己的元工具**（代码里的 `META_TOOLS`） | 宿主保留名**不再写死**（方案铁律：不许写死工具名或前缀）。 |
>
> ★ 本文**其余部分**（宿主源码事实、scope 隔离、每 agent 一份表、全局标量会被覆盖…）**仍然成立**，
>   作为历史记录保留。引用的 `lib/index.js` 行号是 2026-12-04 当时的，**已随改动漂移**，
>   要看现在的行号请按符号名找（`computeToolStates` / `computeVisibleSets` / `applyRestrict`）。

---

## 现在的口径（2026-12-06 三态收敛后，先给结论）

| 状态 | 现在的出处 | 它真正描述的是 |
|---|---|---|
| **🟢 常驻** | `computeToolStates(...)` → `states.resident` | 看得见、代理**拦**（必须原生调用）。判定 = 锁名单里的 ∪ 用户勾了的。 |
| **🔵 已收起** | `computeToolStates(...)` → `states.hidden` | 看不见、走代理能调（代理是它唯一的通路）。 |
| **🟡 收不掉** | `computeToolStates(...)` → `states.unrestrictable` | 宿主不让收的（**不在** `tools.view(scope).restrictableNames` 里）⇒ 一直看得见、原生调用才对。 |
| 三类数量加起来 | `states.total` / `states.universe` | **= 宿主这一轮报出来的工具全集**（每个工具恰好一个状态，互斥且完备）。 |
| **收窄规模** | `runtime.diagnose.denyCount/keptCount` | 仍是**全局单例**（最后一个跑过 `applyRestrict` 的那个 agent 的规模）—— 这条**没变**，见 §3。 |

★ **状态只问宿主**：判定一律**现算**，不读任何落盘快照
（`runtime.diagnose.protectBreakdown.collectible` 那份快照**不再当判定数据源**）。
★ 清单工具（`tool_visibility_list`）与代理闸门**同一个数据源**，都读这份现算的三态。

---

## 0.（历史）三个数字分别是什么（2026-12-04 当时）

| 数字 | 出处 | 它真正描述的是 |
|---|---|---|
| **可见 89 / 收起 5**（本次实测；调查开始时是 87/4） | ⚠ **已作废** —— 当时读的是 `state.visibleNames.size` / `state.hiddenNames.size`（那两个字段现已删除） | 当时的会话作用域「已经收窄之后」的表（94 个）上再跑一次 policy 判定的结果。真正被收走的 112 个工具**不在这张表里**。现在的对应口径见上面「现在的口径」。 |
| **deny 112 / kept 76**（合计 188；调查开始时 116/74=190） | `runtime.json` → `diagnose.denyCount/keptCount`（`lib/index.js`，现仍有效） | **全局层工具表（188 个）**上、**某一个 agent** 的实际 deny 名单规模。字段是全局单例，会被下一个 agent 覆盖。 |
| **ownership.tools 125 / packages 18** | `runtime.json` → `diagnose.ownership` | **归属表**（工具 ↔ 插件包），与「收起数量」无关，不能拿来互校。 |

三个数字**互不相等，而且本来就不该相等**——它们量的是三张不同的表、三个不同的口径。

---

## 1.（历史）`state.visibleNames` / `state.hiddenNames` 在哪几处被写入？数据源是什么？

> ⚠ **本节写的那两个字段现在已经不存在了**（`state.visibleNames` / `state.hiddenNames` /
> `state.lastAssemble` 都已删除，见文首的「2026-12-06 更新」表）。
> 下面是 **2026-12-04 当时**的调查记录，保留作历史；**现在的口径看下面 §1.1**。

会话状态由 `createState()` 创建，`stateOf(agent)` 按 **agent 对象**从 `WeakMap` 取。
当时 `visibleNames` / `hiddenNames` / `residentNames` 共 **9 个写入点**（行号是当时的）：

| # | 位置（2026-12-04） | 写入语句 | 数据源 | 本机是否走到 |
|---|---|---|---|---|
| 1 | `lib/index.js:573` | `hiddenNames: new Set()` | 初始化空集 | 总是 |
| 2 | `lib/index.js:579` | `visibleNames: new Set()` | 初始化空集 | 总是 |
| 3 | `lib/index.js:581` | `residentNames: new Set()` | 初始化空集 | 总是 |
| 4 | `lib/index.js:1249` | `state.residentNames = new Set(decision.resident)` | `decide()` 的 `resident` | **否**（降级早退，见下） |
| 5 | `lib/index.js:1250` | `state.hiddenNames = new Set(hidden.keys())` | `decide().hidden`（Map）＋ 上一轮 hidden 的并集 | **否** |
| 6 | `lib/index.js:1251` | `state.visibleNames = new Set(toolNames.filter(n => !hidden.has(n)))` | `assembly.tools` 里的工具名 | **否** |
| 7 | `lib/index.js:1405` | `state.hiddenNames = hidden` | `hiddenNamesFor()` → `scopedSchemas(ctx, scope)` → `ctx.tools.schemas(scope)` → `decide()` | **是（当时唯一在跑的路径）** |
| 8 | `lib/index.js:1406` | `state.residentNames = new Set(resident)` | 同上 | 是 |
| 9 | `lib/index.js:1407` | `state.visibleNames = state.residentNames` | **同一个 Set 对象的别名** | 是 |

**为什么 4/5/6 走不到**：`narrowAssembly` 在 `assemblyTools === null` 时提前返回
（当时的 `lib/index.js:1191-1203`），把 `runtime.diagnose.lastAssemble` 写成
`{hasToolsArray:false, visible:null, kept:null, hidden:null}` 就 `return assembly`，**根本没到 1249-1251**。

实测佐证（`runtime.json`）：

```
assembleCarriesTools= false
assembleCalls= 219   providerCalls= 220
lastAssemble= {"at":"2026-12-03T23:49:42.303Z","hasToolsArray":false,"visible":null,"kept":null,"hidden":null}
```

**所以：当时真正在写 `state.visibleNames` / `state.hiddenNames` 的只有 `makeToolProvider` 一处**，
数据源是 `ctx.tools.schemas(scope)`（**收窄之后**的会话表），不是 deny 名单。

★ 顺带一个 bug：**当时的 `lib/index.js:1407` 把 `visibleNames` 直接别名成 `residentNames`**（同一个 Set），
所以 `visibleCount` 永远等于 `residentCount`。实测 status 输出：
`本会话：可见 89 个，常驻 89 个，收起 5 个。` —— 两个读数一模一样，因为它们是同一个对象。

### 1.1 现在的口径（2026-12-06 三态收敛后）

| 项 | 现在 | 说明 |
|---|---|---|
| 会话状态里还剩什么 | `pendingHints` / `residentNames` / `invokeCalls` / `invokeOkCalls` / `lastInvoke` | **不再存「哪些工具被收起了」** —— 那类字段全是**落盘快照**，会过期（2026-12-06 事故的元凶）。 |
| `state.hiddenNames` | **已删** | provider 每轮整个覆盖重写的快照；状态只问宿主（方案铁律 3）。 |
| `state.visibleNames` | **已删** | 唯一读者是那个**从来没被调用**的死函数（2026-12-06 收尾单连函数带字段一起删）。 |
| `state.lastAssemble` / `runtime.diagnose.lastAssemble` | **已删** | 同上（唯一读者就是那个死函数）。 |
| 判定结果从哪来 | `computeToolStates(...)` → `{resident, unrestrictable, hidden, total, universe}` | **现算**（每次问宿主），**不落盘**。 |
| 清单与代理 | **同一个数据源** | 清单工具（`tool_visibility_list`）与代理闸门都读这一份三态。 |

★ 守卫（仓内，不在临时文件里）：
`scripts/verify-protect-breakdown.mjs` 的 ⑪ 段（三态互斥 / 完备 / 判定顺序 / 🟡 零写死名字）
与 `scripts/verify-host-restrict-report.mjs` 的 ⑮ 段（宿主拒绝收窄 ⇒ 这一跳整体不收）。

---

## 2.（历史）`tools.view(agent).restrictableNames` 与 status 用的 `state.visibleNames`，是同一张表吗？

> ⚠ **历史**：`state.visibleNames` 已删除（见 §1.1）。这一节的结论（两张表方向相反、数量级不同）
> 仍然成立 —— 现在的等价问题变成「**🟢/🟡（看得见）vs 🔵（已收起）**是不是同一张表的两面」，
> 答案不变：**不是同一张表**，口径必须分清。

**不是。两张表，方向相反，连数量级都不同。**

### 2.1 宿主侧这两张表是什么（读的是 app.asar 里的真源码）

宿主源码路径：`C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-tools\lib\index.js`
（app.asar 是打包归档，磁盘上没有同名目录；本报告用 Node 解析 asar 头按偏移量读出该文件，**共 666 行**。下面引用行号均指该文件。）

```
446: 	* Restrict global tools for the calling agent scope. Empty filters, unknown
447: 	* names, scope-local names, and reserved transport names fail. Restrictions
449: 	* intersect; scoped registrations remain visible.
453: 	restrict(filter) {
454: 		const scope = scopeOf(this.ctx);
455: 		if (scope === void 0) throw new Error("tools.restrict() requires a scoped context (agent.ctx): a context-global restriction would mask every agent — deny the tool for the intended agent instead");
464: 		const known = this.view(scope).restrictableNames;
465: 		const unknown = [...allow ?? [], ...deny ?? []].filter((name) => !known.has(name));
466: 		if (unknown.length > 0) throw new Error(`tools.restrict() names unknown global tool...`);
467: 		return this.layers.effect(this.ctx, (layer) => layer.restrictions.append(compiled), { label: "tools.restrict()" });
477: 	view(scope) {
478: 		const layers = this.layers.chainLayers(scope);
479: 		const own = this.layers.peek(scope);
480: 		const inherited = new Map(this.layers.global.tools.entries());
481: 		for (const layer of layers) { if (layer === own) continue; ... inherited.set(name, registration); }
489: 		for (const [name, registration] of inherited) {
490: 			knownNames.add(name);
491: 			restrictableNames.add(name);              // ← 全局+祖先层，收窄「前」的名字
492: 			if (layers.every((layer) => layer.admits(name))) {
493: 				visible.set(name, registration.definition);   // ← 被 deny 掉的就进不来
497: 		if (own !== void 0) for (const [name, registration] of own.tools.entries()) {
499: 			visible.set(name, registration.definition);       // ← 会话自己那层：永远可见、收不掉
589: 	schemas(scope, toolSet) { return this.definitions(scope, toolSet).map((definition) => projectToolSchema(definition, true)); }
```

- **`restrictableNames`** = 全局层 + 祖先层的**全部**名字（**收窄之前**），只有这些能被 `deny`（宿主 L464-466 会为不认识的名字抛错）。
- **`schemas(scope)`** = `view(scope).visible` = (全局+祖先 **减掉已被 deny 的**) ∪ **会话自己那层（永远豁免）**（宿主 L492、L497-501、L589）。

### 2.2 两张表在本机的实际数字（runtime.json 读数 + 算术闭合）

`computeDenyList`（`lib/index.js:1597`）用的表：
```
protectBreakdown.total = 188          ← view(agent).restrictableNames
protectBreakdown.collectibleCount = 112
diagnose.denyCount = 112, keptCount = 76   （112 + 76 = 188 ✓）
```

`makeToolProvider` → `hiddenNamesFor`（`lib/index.js:1311`）→ `scopedSchemas`（`lib/index.js:1294`）用的表：
```
lastProvider.total = 94   visible = 89   hidden = 5      ← ctx.tools.schemas(scope)
```

**94 = 76 + 18，闭合成环**：
- 76 = 全局层里**没被 deny 掉**的（= keptCount，宿主 L492 的 `layers.every(layer => layer.admits(name))`）
- 18 = **会话自己那层**注册的工具（宿主 L497-501：own 层无条件进 visible，restrict 收不掉）

这 18 个就是 `ops_*` 发布层工具。实测（把 runtime.json 的三份名单求差集）：
```
scope 的 protectedNames(66) − 全局 protected(48) = 18 个，全是 ops_*：
ops_bash, ops_copy, ops_diff, ops_discover_tools, ops_edit_file, ops_glob, ops_grep,
ops_inspect_local_file, ops_move, ops_read_docx, ops_read_files, ops_read_pdf,
ops_read_table, ops_remove, ops_replace, ops_result, ops_stat, ops_write_file
且这 18 个：不在 protectBreakdown.visible(77) 里、不在 protected(48) 里、不在 collectible/deny(112) 里
```

### 2.3 具体工具名举例（差在哪）

| 工具名 | 在 deny 表（全局层 188）里？ | 在 status 的表（会话层 94）里？ | 后果 |
|---|---|---|---|
| `ops_bash`（及上列 17 个 `ops_*`） | **不在**（own 层，宿主 L497-501 豁免） | **在** | `restrict` 永远收不掉它；provider 却把它算进"可见" |
| `web_search` | **在 deny 名单里**（collectible 112 之一） | **不在**（已被收走，`schemas()` 不返回） | 模型已经看不见它，provider **根本没见过它** ⇒ 它永远不可能被计入"收起 5" |
| `cua_driver_native__browser_click` | 在 deny 名单里 | 不在 | 同上 |
| `vault_apply` | 在 deny 名单里 | 不在 | 同上 |
| ~~`run_code`~~ | ⚠ **已不写死** —— 2026-12-06 单 1 把这个写死的名字删了（方案铁律：不许写死工具名或前缀）。现在宿主不让收的那些，**一律靠宿主自己的报错认出来**（`restrictWithHostReport`），不再有例外名单。 | 不在 | 当时两边都不算；现在它只是宿主众多「不让收」的那些里的一个 |

**结论（历史）**：`state.visibleNames` 量的是「**已经被收窄之后**、模型仍然看得见的那张表，再按 policy 判一次谁该收」。
那 112 个真正被收走的工具**根本不在表里**，所以「收起 5」这个数字与「实际收走 112」之间没有可比性 ——
**这不是同一个量，也不该被当成同一个量**。

★ **现在（三态收敛后）**：三态判定用的表是 `tools.view(scope).restrictableNames`（宿主可被收的）
∪ 宿主报出来的**工具全集**，`🟢/🟡` 与 `🔵` 是**同一张表的两面**（互斥且完备，见 §1.1）——
这一节的「两张表方向相反」的病根（清单池与代理池宽度不同）已经不存在了。

---

## 3. `diagnose.denyCount/keptCount` 是全局单例，applyRestrict 按 agent 跑 —— 是不是「最后一个 agent 覆盖前一个」？

**是。而且能直接读出来。**

### 3.1 代码事实

- `runtime.diagnose` 是**每个进程一份**的对象：`lib/index.js:3081 const diagnose = { ... }`，在 `lib/index.js:3228/3238` 挂进 `runtime`。
- `applyRestrict(runtime, agent, source)`（`lib/index.js:1856`）**按 agent 跑**，三个调用点：
  - `lib/index.js:3417` — `agent/created` 事件
  - `lib/index.js:3438` — `agents.list()` 补已有会话
  - `lib/index.js:3510` — `agent/pre-step` 兜底
- 写全局字段的地方：
  ```
  lib/index.js:1910   d.denyCount = 0;  d.keptCount = computed.total;   // 「没有该收的」分支
  lib/index.js:1926   d.denyCount = computed.deny.length;
  lib/index.js:1927   d.keptCount = computed.total - computed.deny.length;
  lib/index.js:1930   d.lastRestrict = { at, agentId: agentIdOf(agent), source, denyCount, keptCount };
  ```
- 真正按 agent 隔离的只有 `runtime.restrictedAgents`（`lib/index.js:3242`，一个 `WeakMap`）——**它只存签名和 disposer，不存读数**。
- `agentIdOf`（`lib/index.js:2049-2057`）把 id **截到 8 个字符**（`raw.slice(0, 8)`）——所以 `lastRestrict.agentId` 与 `protectBreakdown.agentId` 是同一个 agent 的两种写法。

### 3.2 实测证据：同一份 runtime.json 里挂着**三个不同 agent** 的读数

命令：`node -e "…读 runtime.json 打 denyCount/lastRestrict/lastProvider/protectBreakdown…"`
读数（文件 `at = 2026-12-03T23:49:42.305Z`）：

```
denyCount= 112  keptCount= 76  sum= 188
lastRestrict    = {"at":"2026-12-03T23:48:02.368Z","agentId":"mnemon-r","source":"agent/created","denyCount":112,"keptCount":76}
protectBreakdown.agentId = mnemon-review-v1-6eddab1d-a28a-44d7-8af7-b86ed0de55fb   total=188 collectible=112
lastProvider.scope = faec838a-2f9b-474d-b956-24466b21ab3d   total=94 visible=89 hidden=5
```

- `lastRestrict.agentId = "mnemon-r"` = `"mnemon-review-v1-6eddab1d-…".slice(0,8)` → **denyCount/keptCount/lastRestrict/protectBreakdown 全都属于 agent `mnemon-review-v1-6eddab1d`**。
- `lastProvider.scope = faec838a-…` → **另一个 agent**（本会话的兄弟会话）。

即：**全局的 denyCount/keptCount 描述的是 agent A，而同文件里的 lastProvider 描述的是 agent B**。

### 3.3 数字在两次读之间被别的 agent 覆盖（同一轮调查内实测）

| 时刻 | `runtime.json` 的 `at` | denyCount | keptCount | lastRestrict.agentId | protectBreakdown.agentId | lastProvider.scope |
|---|---|---|---|---|---|---|
| 第一次读 | 2026-12-03T23:47:51.910Z | 115 | 76 | `faec838a` | `faec838a-2f9b-474d-b956-24466b21ab3d` | `c78ef243-…` |
| 第二次读（几秒后） | 2026-12-03T23:49:42.305Z | 112 | 76 | `mnemon-r` | `mnemon-review-v1-6eddab1d-…` | `faec838a-…` |

两次之间 `denyCount` 从 115 变成 112，`lastRestrict.agentId` 从 `faec838a` 变成 `mnemon-r`，
`lastProvider.scope` 从 `c78ef243-…` 变成 `faec838a-…` —— 全部是**别的 agent** 覆盖过来的。
（deny 数从 115→112 还有一部分是工具表本身变了：`protectBreakdown.total` 191→188，宿主实时启停了插件。）

**结论**：`runtime.diagnose.denyCount/keptCount` 不是「全局统一的收起数量」，
而是「**最后一个跑过 `applyRestrict` 的那个 agent** 的规模」。拿它当全局数字必然对不上别的 agent。

---

## 4.（历史）`narrowAssembly` 降级后，status 的「可见 89 / 收起 5」还有真实数据来源吗？

> ⚠ **历史**：本节讲的是 2026-12-04 当时的 status 读数链路。
> 那条链路上读的 `state.visibleNames` / `state.hiddenNames` **现已删除**，
> `readAssembleReading`（本节 4.2 提到的那个函数）**也已删除**（死函数，零调用点）。
> ⇒ 本节的「status 读数不可信」这个**结论**在今天**依然成立**（status 读数仍不是「真被收走了多少」），
>   但它的**成因**换了个说法：现在的口径是**三态**（§1.1），且状态**只问宿主、不落盘快照**。

**有真实来源，但来源不是"被收起了多少"。** 分三层说清：

### 4.1 它不是"上一轮残留的旧值"——是每轮重算的真数

- `narrowAssembly` 降级时**不写**那三个状态字段（当时的 `lib/index.js:1191-1203` 早退，够不到 1249-1251）。
- 写它们的（当时）是 `makeToolProvider`，它**每轮组装都被调用**
  （provider 注册在全局 systemPrompt 上；`providerCalls=220` vs `assembleCalls=219`），
  每次都重跑 `hiddenNamesFor()` → `ctx.tools.schemas(scope)` → `decide()`。
- 所以 status 的 89/5 是**本轮刚算出来的真数**，不是陈旧残留。

实测自证：`tool_visibility_status` 当场返回
```
上次组装：可见 94 个，保留 89 个，收起 5 个，省约 532 tokens。
本会话：可见 89 个，常驻 89 个，收起 5 个。
```
与 `runtime.json` 的 `lastProvider`（total=94, visible=89, hidden=5）**逐字一致**。

### 4.2 但「上次组装」这一行的口径是错的（真 bug）

> ⚠ **已作废**：`readAssembleReading`（当时 `lib/index.js:902`）**已删除**（死函数，零调用点），
> 它读的那三个字段也一并删了。**这条 bug 不会再以这个形态出现** ——
> 现在根本没有「上次组装」这条读数链路（见 §1.1）。下面保留当时的分析作历史。

`readAssembleReading`（`lib/index.js:902`）有 4 级回退：

```
① state.lastAssemble        → 降级模式下永远是 null（narrowAssembly 没写过）
② runtime.diagnose.lastAssemble → {hasToolsArray:false, visible:null,kept:null,hidden:null} → visible===null，被 continue 跳过
③ 本会话当前读数（lib/index.js:923-937）→ kept = state.visibleNames.size = 89，hidden = state.hiddenNames.size = 5
④ runtime.diagnose.lastProvider → global 读数
```
命中的是 **③**，而渲染层（`lib/index.js:1040-1047`）把它写成「**上次组装**：可见 94 个，保留 89 个，收起 5 个」——
**它不是「上次组装」，它是「provider 上一轮的判定」**，而且 ③ 分支没有 `at`（`at: null`）。

### 4.3 更要紧的：③ 分支的 5 个「被收起」**并没有真的被收起**

- provider 返回 `{ schemas: [], knownNames: names }`（`lib/index.js:1436`）——**只记账，不裁剪**
  （宿主 provider 结果是并集，裁剪靠 `tools.restrict`，插件自己在 `lib/index.js:1379-1394` 写明了这个事实）。
- 真正裁剪的是 `tools.restrict({deny})`（`lib/index.js:1916`），作用在**全局层 188 张表**上，实际收走 112 个。
- provider 那 5 个是从**收窄之后的 94 张表**里判出来的，**模型这会儿本来就看得见它们**。

⇒ status 的「收起 5」= *「在已经被收窄过的表上，policy 还想再收 5 个（但没有真的收）」*。
⇒ 「本会话：收起 5」这个读数**没有对应任何宿主行为**，会误导人以为只省了 5 个工具的 token。

---

## 5. 宿主 `tools.restrict` 是按 scope 隔离的 —— 「全局统一的收起数量」能做到吗？

**做不到，而且宿主明确禁止。** 结论基于上面读到的宿主源码（`dsh-tools/lib/index.js`，666 行）：

1. **`restrict` 必须绑在一个 scope 上**（宿主 L453-455）：
   > `const scope = scopeOf(this.ctx);`
   > `if (scope === void 0) throw new Error("tools.restrict() requires a scoped context (agent.ctx): a context-global restriction would mask every agent — deny the tool for the intended agent instead");`
   ⇒ 想做"全局统一的一次 restrict"是**直接抛错**的，宿主把这条路堵死了。

2. **限制追加到 scope 自己那一层**（宿主 L467）：
   `this.layers.effect(this.ctx, (layer) => layer.restrictions.append(compiled))`
   ⇒ 只对该 scope（及其后代）生效，别的 agent 不受影响。

3. **只收得掉全局层/祖先层的工具**（宿主 L489-496、L497-501）：
   `restrictableNames` 只含 inherited；**会话自己那层注册的工具永远可见**（L497-501 无条件 `visible.set`）。
   ⇒ 不同 agent 的「可收工具总数」天生不同（本机实测：188 vs 别的 scope 可能不同）。

4. **多层限制求交集**（宿主 L391-395 `admits` + L492 `layers.every(layer => layer.admits(name))`）：
   ⇒ 每个 scope 的最终可见数 = 它自己那层 ⊓ 祖先链 ⊓ 全局层，各 scope 结果可以不同。

### 「统一」的正确口径

**做不到「所有 agent 的收起数量相同」，应该做到的是「同一份口径 + 同一份名单来源」：**

| 口径 | 能不能做 | 说明 |
|---|---|---|
| 所有 agent 的「收起数量」相同 | **不能** | 宿主 restrict 按 scope 隔离；每个 agent 的工具表（含 own 层豁免）不同 |
| 同一个 agent 内，各处读数一致 | **能，而且现在做不到** | 现在 status 说 5、runtime.json 说 112 —— 这是要修的 |
| 共用同一份名单（策略/保护集合/统计来源） | **能，本来就在做** | `policy.json` 一份、`protectedSetFor` 一份、`decide()` 一份（`lib/index.js:1620` / `1316`） |

所以**正确的统一口径**是：
> **一个策略口径 + 一份名单来源 + 每个 agent 各自对自己那张表求交集**；
> 报数时必须**带 agentId + 该 agent 的表大小**，
> 「收起了 N 个」永远是「**对 agent X 的表（总 M 个）收起了 N 个**」，不是全局的一个数。

插件在 `lib/index.js:1690-1700` 的注释里其实已经写对了这条（"两个数不同是正常的……不要拿它们互相校"），
但**代码没有按这个口径出数** —— 诊断字段仍是无 agent 归属的全局标量。

---

## 根因判定

### A. 真 bug（应该修）

1. ✅ **已修（2026-12-06 三态收敛）** —— **status 的「收起数」量错了对象**：`tool_visibility_status` 报的是 provider 在**已收窄之后**的会话表（94）上再判一次 policy 的结果（5），而真正被收走的是全局层表（188）上的 112 个。两件事被同一个词"收起"指代。
   → 现在的修法：口径**换成三态**（🟢 常驻 / 🔵 已收起 / 🟡 收不掉，见 §1.1），三态判定与收窄**同一个数据源**
   （宿主可收名单 ∪ 宿主工具全集），不再有「两张表各判一次」的问题。

2. ✅ **已修（2026-12-06 收尾单）** —— **「可见」与「常驻」是同一个对象的别名**（当时 `lib/index.js:1407 state.visibleNames = state.residentNames;`），
   导致 `visibleCount` 恒等于 `residentCount`（实测 89 / 89）。
   → 现在的修法：`state.visibleNames` 这个字段**连同它唯一的读者（死函数）一起删了** ⇒ 别名问题**从根上不存在**。

3. **全局单例诊断字段被按 agent 的执行覆盖** —— `runtime.diagnose`（`lib/index.js:3081`）只有一份，
   `applyRestrict`（`lib/index.js:1856`）按 agent 跑，`d.denyCount/d.keptCount/d.lastRestrict/d.protectBreakdown`
   （`lib/index.js:1910-1911`、`1926-1927`、`1930-1936`、`1687`）被**最后一个 agent** 覆盖。
   runtime.json 里已经同时挂着 agent A 的 deny 数和 agent B 的 provider 数（见 §3.2），且调查期间亲眼看到数字被换掉。
   → 涉及：`lib/index.js:1856 applyRestrict`（写读数的地方）、`lib/index.js:1687`（protectBreakdown）。
   修法方向：`runtime.restrictedAgents`（`lib/index.js:3242`）里同时存该 agent 的 deny/kept/表大小/时间；
   全局标量降级为"最近一次"+强制带 agentId；或者改成按 agent 的数组。

4. ✅ **已修（2026-12-06 收尾单）** —— **「上次组装」这一行名不副实**：降级模式下 `state.lastAssemble` 恒为 null、`runtime.diagnose.lastAssemble`
   三个数都是 null，`readAssembleReading`（当时 `lib/index.js:902`）落到 ③ 分支，
   把"provider 本轮读数"（且 `at: null`）渲染成"上次组装"。
   → 现在的修法：`readAssembleReading`（**零调用点的死函数**）连同它读的三个字段
   （`state.lastAssemble` / `state.visibleNames` / `runtime.diagnose.lastAssemble`）**一起删掉**
   ⇒ 这条「名不副实的读数」**整条链路都不存在了**。

5. **两套判定各算各的** —— `computeDenyList`（`lib/index.js:1597`，表 = `view(agent).restrictableNames`，188）
   与 `hiddenNamesFor`（`lib/index.js:1311`，表 = `ctx.tools.schemas(scope)`，94）各自调 `decide()`，
   输入表不同 ⇒ 输出必然不可比。要"统一"，必须让 status 侧复用 deny 侧的表与结果，而不是各算一遍。

### B. 设计使然（不是 bug，但需要改名/改口径/加说明）

6. **`narrowAssembly` 降级是宿主事实** —— 本宿主版本的 assemble 值不带工具数组（`assembleCarriesTools=false`，
   `lastAssemble.hasToolsArray=false`），插件已正确降级成"不收窄"（`lib/index.js:1191-1203`）。真正干活的路是 `tools.restrict`。
   不是 bug，但 `narrowAssembly` 这条路当前是**死代码**，继续留着只会让人以为 status 读数来自它。

7. **provider 只记账不裁剪** —— 返回 `{schemas: [], knownNames}`（`lib/index.js:1436`），
   因为宿主 provider 结果是并集（插件注释 `lib/index.js:1379-1394` 已写明）。设计使然。
   但由此产生的 "hidden=5" **不该再被叫"收起"**。

8. **宿主 restrict 按 scope 隔离、own 层豁免** —— 宿主 `dsh-tools/lib/index.js:453-455 / 467 / 489-501 / 391-395`。
   「所有 agent 收起数相同」在宿主能力下**做不到**；正确的"统一"是**同一份策略口径 + 同一份名单来源 + 每 agent 各自求交集**。

9. **`ownership.tools=125 / packages=18` 是第四张表**（归属表）。它与"收起数量"无关，任何拿它互校的推理都是错的。

### C. 建议动的函数（按优先级）

| 优先级 | 函数 | 位置 | 改什么 |
|---|---|---|---|
| P0 | `applyRestrict` | `lib/index.js:1856`（写读数在 1910-1911 / 1926-1927 / 1930-1936） | 把 deny/kept/表大小/时间**按 agent** 存进 `runtime.restrictedAgents`（`lib/index.js:3242`）；全局标量只保留"最近一次"并强制带 agentId |
| P0 | `computeDenyList` | `lib/index.js:1597` | 作为**唯一权威**：算完把 `{deny, total, agentId, at}` 存进 per-agent 记录，status 直接读它，不再另算 |
| P0 | `hiddenNamesFor` + `scopedSchemas` | `lib/index.js:1311` / `lib/index.js:1294` | 改成读**同一张**表（`view(agent).restrictableNames`），或干脆不再自己判 policy，只做"被放行的工具"记账 |
| P1 | `makeToolProvider` | 当时 `lib/index.js:1397`（写入点 1405-1407） | ✅ **已作废**：`state.visibleNames` 那个别名**连字段带写入一起删了**；provider 现在只记账（`lastProvider`），判定一律现算。 |
| P1 | ~~`readAssembleReading` + status render~~ | ~~`lib/index.js:902` / `lib/index.js:1040-1047`、`1085-1086`、`1114-1115`~~ | ✅ **已作废**（2026-12-06 收尾单）：那个死函数连它读的三个字段**一起删了** ⇒ 「上次组装」这条读数链路**整条不存在**。现在的口径是三态（§1.1）。 |
| P2 | `narrowAssembly` | `lib/index.js:1185`（降级分支 1191-1203） | 要么删，要么在降级时明确写"本次不参与计数"，别让 status 误以为它的读数来自这条路 |

---

## 附：本次调查用到的读数来源（可复现）

- 插件源码：`plugins/dsh-tool-visibility/lib/index.js`、`lib/policy.js`（行数见 `wc -l lib/*.js`）
- 运行时读数：`C:\Users\Administrator\.dsh\storages\dsh-tool-visibility\runtime.json`（每轮组装重写）
- 宿主源码：`…\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-tools\lib\index.js`（666 行，用 Node 解析 asar 头按 offset 读出）
- 会话归档（模型实际看到的工具表）：`C:\Users\Administrator\.dsh\sessions\--C-Users-Administrator-Documents-deepseek-harness-default-workspace--\<agentId>\session.v4.jsonl.zstd` 的 `request/header` 事件（zstd 解压后读 JSONL）——
  三个 agent（c78ef243 / faec838a / 70a26516）的请求头里都是**同一份 81 个工具**的清单
