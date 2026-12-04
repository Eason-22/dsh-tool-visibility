# 动态工具（dsh-dynamic-tools）

> 一句话：**把不常用的工具从模型眼前收起来省 token，需要时一句话就能取回来。**

## 它解决什么

本机装了几十个插件后，一次请求里模型能看到的工具定义有多少？**收窄前实测：204 个工具 / 258,267 字符 ≈ 73,791 token**（中位数约 1,260 字符/个）。

装上本插件后（同一台机、同一批插件）**实测：81 个工具 / 102,938 字符 ≈ 29,411 token**——**每轮省约 44,380 token（−60%）**。读数取自宿主自己写的请求头与会话归档，不是估算。

> 对照公开数据：`lazy-tool` 省 46%、`progressive-tool` 省 55%。本插件更高，因为常驻名单是按本机真实调用统计算出来的，不是拍的。

同时带来第二个问题：工具一多，名字相近的容易被选错（`xxx_send_user` vs `xxx_send_channel`），而且模型更难判断「现在这一步该用哪个插件」。

## 本插件现在做什么

1. **按需收纳工具**：把低频工具从模型眼前收起来省 token；它们**没有消失**——用 `dynamic_tools_invoke` 按名字直接执行，**不需要先把它放回工具表**。
2. **不再做阶段门控**：那套「分诊 → 排障 → 派活 → 实现 → 验收」逐段放开的机制已随代码删除，本版没有这个功能。

常驻 / 按需的边界现在由**插件包**划：设置页里选定的常驻包（默认是 `dsh-ops`、`dsh-goal-contract`、`dsh-codekg`、`dsh-dynamic-tools` 这四个），加上内置保护名单，以及宿主内置的团队工具（`subagent` / `team_task_*` / `send_message` / `wait_agent`）与目标工具（`create_goal` / `get_goal` / `update_goal`）。其余工具一律收起，需要时用 `dynamic_tools_invoke` 直接代理调用。

## 四条安全底线（这是本插件和「激进收窄」最大的区别）

| 底线 | 含义 |
| --- | --- |
| **保护名单永远赢** | 读写文件、跑命令、派活、回答用户、目标账本、图谱收口、自愈重启这些工具**永不被收**——配置里写死让它收也压不住 |
| **没有数据就不收** | 统计文件缺失 / 损坏 / 过期时，**全部常驻**。宁可这次不省，也不凭空收掉一个工具 |
| **被收起来也能调** | 被收起的工具经 `dynamic_tools_invoke(name, args)` **照常执行**；执行走宿主自己的调用管线（权限、守卫、审批一条都不少），不是插件绕过 |
| **收窄失败就放行** | `restrict` 抛错 / 拿不到会话 / 人数算不出来时，一律**不收窄**（保留全部工具），绝不出现「收了一半把会话弄瘫」 |

> 为什么这么小心：本机曾用另一个收窄插件（`dsh-lazy-tools`）把工具列表收到 18 个，结果 `write` / `edit` / `subagent` / `todo_write` 一起消失，会话当场失去行动能力，而且卸载插件后仍不恢复，必须重启换新代理。本插件就是照着那次事故的形态设计的。

## 安装（本机开发）

```bash
# 在 profile 里以软链方式装上，改源码即生效（换包才需要重启）
plugin_manager install_bundle --target <本插件目录绝对路径>
```

装完重启一次宿主。之后改 `lib/**` 不用重新安装，重启即可生效。

## 配置

全部在 `cordis.patch.yml` 的插件行里，**名单本身不写在这里**（它是统计数据算出来的）：

| 配置项 | 默认 | 作用 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。`false` = 两条链都不挂，插件不再收窄任何工具（只留两个元工具） |
| `narrow` | `true` | **最快回退手段**：改成 `false` = 全部常驻，不收起任何工具，不用卸载、不用重启 |
| `autoPolicy` | `true` | 是否按统计数据自动推导名单 |
| `minCalls` | `20` | 调用次数 ≥ 这个值的工具算常驻 |
| `minSessionRatio` | `0.02` | 或：出现在 ≥2% 的会话里就算常驻 |
| `resident` | `[]` | 额外常驻名单（支持结尾 `*` 通配） |
| `dynamic` | `[]` | 强制按需名单（优先级高于自动推导，但压不过保护名单） |
| `packageResident` | `true` | **常驻边界按插件包划**；改成 `false` 才退回下面那套「按调用统计」的名单 |
| `residentPackages` | `[]` | 常驻的插件包；留空 = 内置默认（`dsh-ops` / `dsh-goal-contract` / `dsh-codekg` / `dsh-dynamic-tools`）。设置页改的就是它 |
| `residentTools` | `[]` | 额外常驻的单个工具；留空 = 默认只保 `ask_user_question`。设置页改的就是它 |
| `dataDir` | `''` | 留空 = `<DSH_HOME>/storages/dsh-dynamic-tools`（**不带 profile 子目录**） |

## 名单是怎么来的（按数据说话）

> 这一节说的是**统计式名单**：`packageResident: false` 时才走它。默认（`packageResident: true`）按插件包划常驻，见上面配置表。

名单**不是拍脑袋写死的**，是扫本机会话存档统计出来的：

```bash
node scripts/audit-tools.mjs                 # 扫最近 7 天，写 policy.json，打印中文表
node scripts/audit-tools.mjs --days 30       # 改窗口
node scripts/audit-tools.mjs --dry-run       # 只看表，不写文件
```

它统计每个工具的：**调用次数**、**出现过它的会话数**、**定义占多少字符**，据此判定「常驻 / 按需」，并在表尾直接告诉你「这次能省多少 token」。

产物落在 `<DSH_HOME>/storages/dsh-dynamic-tools/policy.json`，插件启动时读它。**建议每隔一两周重跑一次**——插件装新工具后统计会过期，`runtime.json` 里的统计新鲜度会显示出来。

> 为什么这里**不带** profile 子目录：宿主进程里没有可靠的 `DSH_PROFILE`，统计脚本和插件各拼一份 profile 目录就会互相读不到（本插件 v0.1.0 就踩过这个坑，表现为「统计跑完了但一个工具都没收」）。两边统一用同一个绝对路径，这类静默失配就不存在了。

## 工具和包是从哪拿到的（别再猜，也别再建映射表）

> 这一节是 2026-12-02 的排查结论，**照抄这段就不用再查一遍**。
> 结论先说：**归属只能靠「扫插件源码」+「宿主给的清单」两条腿，任何手写映射表都是错的。**

### 三个数据源，各管一件事

| 要知道什么 | 从哪拿 | 注意 |
| --- | --- | --- |
| **哪些插件被启用了** | 宿主按 patch 层拼树：profile 的 `package.json` 里 `dsh.profile.bundles` → 每个 bundle 的 `cordis.patch.yml` → profile 根 `cordis.patch.yml` → 任何 `--patch` 覆盖层 | 被某一层用 `- id:` 声明、且最终没有 `disabled: true` 才算启用。**装在 `node_modules` 里不等于接进宿主**：实测装了 360 个包，真正启用的只有 34 个 |
| **模型实际能看到哪些工具** | 监听宿主的 `request/header` 事件，读 `header.tools` | 这是宿主**真正注册**过的工具清单，唯一权威。⚠️ 但是**主代理那份请求头已经被本插件收窄过**（比全量小），只看它会把自己收起的工具误判成「没注册」。正确口径：48 小时并集 **再** 用上面那条「插件是否启用」过滤掉已关闭的包 |
| **每个工具是哪个包的** | 扫该包源码里的注册点：`ctx.tools.register({...})` / `registerTool(...)` | **只有这一条路**。宿主不提供「工具 → 包」的映射，所以必须自己扫 |

### 为什么不能用映射表（这是踩过的坑，别再踩）

以前 `lib/packages.js` 里有四张手写的表：

| 表 | 干什么 | 为什么错 |
| --- | --- | --- |
| ~~`PACKAGE_PREFIX_RULES` / `EXPLICIT_TOOL_PACKAGES` / `PACKAGE_ALIASES`~~ | **2026-12-02 已删**（task-69） | 都是**猜的**：前缀会猜错、显式表要人工同步、别名表掩盖了「本机跑的是哪个包」。归属链现在只剩「用户配置 → 运行时记账 → 磁盘缓存 → 扫源码 → 宿主自带包 → 宿主牌子」，**只留一个结论：owner（它属于哪个包）** —— 算不出来就是**独立工具**（不是异常），逐个列进设置页的独立工具组 |
| `PACKAGE_INFO` | 包名 → 中文名 | 只影响显示，无伤；但也要跟着包增减维护 |

**真正的害处不是表本身，是它的位置**：它排在「扫源码」后面当**兜底**。
扫描失败 → 表静默顶上去 → 页面看起来正常 → **错了也没人知道**。
结果就是这个 bug 反复出现、反复排查，永远修不掉。

**现在的原则（用户拍板，2026-12-02）：**

1. **删掉上面三张判定用的表**（前缀 / 静态 / 别名），归属只认扫源码的结果；
2. **扫不出来就如实说扫不出来，不许猜**：算不出归属的工具按**独立工具**列进设置页（照常可勾选、照常可用），**不编一个包名**；
3. 宁可显示「这个工具没找到归属（独立工具）」，也不显示一个猜出来的包名。

> ★ 2026-12-04（task-18）：**「归属层（layer）」与「未归属清单（unmapped）」整套机制已删**。
> 常驻判定也不再看包：改按**工具名前缀**（`codekg_` / `ops_` / …）勾选 ——
> 勾一个前缀组 = 这一前缀的**全部**工具常驻；展开取消其中某几个 = 只去掉那一些。
> 老配置里 `residentPackages` 写的**包名**在**读的时候**换算成前缀（不写回用户的 profile 文件）。

### 「宿主内置」是什么意思

DSH 的工具分两种来源：

- **插件提供的**：装在插件包里，注册点在插件源码里 —— 扫得到，有明确归属。
- **宿主自己提供的**：`create_goal` / `update_goal` / `subagent` / `team_task_*` 这一族。**不装任何插件也有**，因为它们是 DSH 本体写死的，**没有对应的插件包**。

所以扫插件源码**永远找不到**这一族 —— 不是扫描失败，是它们本来就不在插件里。
它们单独归到「宿主」名下（运行时算出来的：在宿主工具表里 + 所有启用包都扫不到），**不是手写名单**。

一句话类比：插件是商场里的店铺，宿主内置是商场自己的问询台 —— 问「这是哪家店卖的」永远问不到，因为它不是店。

### 自查命令

```bash
node scripts/audit-tools.mjs --dry-run   # 打印当前归属与调用统计
node scripts/verify-tool-ownership.mjs   # 归属自检（缓存失效、控制组）
```

归属缓存落在 `<DSH_HOME>/storages/dsh-dynamic-tools/tool-ownership.json`。

## 本插件注册哪些工具（两个元工具：list / invoke，都在保护名单里，永远不会被收起）

本插件注册**两个**元工具：`dynamic_tools_list`（找工具、看参数说明）、`dynamic_tools_invoke`（按名字直接调）。

> **2026-12-04 更正**：原来还有第三个「状态工具」，**已删除**。现在查状态改看磁盘上的读数文件，见下面「出问题时先看哪儿」。

**没有搜索工具，也没有任何「取回工具」的动作**——被收起的工具一律用 `dynamic_tools_invoke` 直接代理执行，不需要先把它放回工具表。

### `dynamic_tools_list`
找工具、看参数说明都用它，两种形态：

```
dynamic_tools_list()                        # A. 按插件包分组的概览（每包一行）
dynamic_tools_list({ keyword: "截图 屏幕" })  # B. 明细：每条「工具名 —— 用途」+ 参数说明
```

- **不传 `keyword`** → 按插件包分组的**概览**，每包一行（`包名（N 个）：工具名、工具名 …`），绝不一次倒出上百行。还可以用 `package` 只看某个插件包、用 `limit` 限条数（默认 20，上限 50）。
- **传了 `keyword`** → **明细**，每条给出工具名、一句话用途和参数说明（`参数：字段（必填/可选，说明）…`）。

★ **这就是「怎么知道要传什么参数」的答案**：被收起的工具在工具表里看不到参数，**先用这里查清楚再调，别猜参数**。零命中时它会如实说没找到，让你换个关键词，或不带 `keyword` 看按包分组的概览。

### `dynamic_tools_invoke`
★ **这是「收起来还能用」的关键**：按名字直接执行一个**当前不在工具表里**的工具。

```
dynamic_tools_invoke({ tool: "cua_driver_native__click", arguments: { x: 100, y: 200 } })
```

它**不是**插件自己执行工具，而是把调用交给宿主自己的管线（权限、守卫、审批一条都不少）。三种调用形状会自动兜底，但**只在「工具根本没跑成」时报错才换下一种**——工具自己报错（参数不对、权限拒绝）会立刻停下，**绝不会把同一个有副作用的工具跑两遍**。

### 出问题时先看哪儿

状态工具已于 2026-12-04 删除，**状态改看磁盘上的读数文件**：

| 文件 | 里面是什么 |
| --- | --- |
| `<DSH_HOME>/storages/dsh-dynamic-tools/runtime.json` | **运行读数的唯一权威**：开关、统计新鲜度、上一次收窄收掉几个、省了多少 token（都在 `diagnose` 段）。每轮收窄 / 代理调用后都会刷新 |
| `<DSH_HOME>/storages/dsh-dynamic-tools/boot.json` | 启动快照。⚠ 它的 `diagnose` 计数全是 0（开机时还没跑过），**别拿它当运行读数** |

> 收窄是**按会话一次性设定**的（新会话在创建时自动应用一次），不是每轮重算。所以：改了 `policy.json` 要重启或等新会话生效；本会话内想立刻放开某个工具，用 `dynamic_tools_invoke`，**不需要**把它放回工具表。

## 自检

`scripts/` 下现在有 **32 条**自检（31 个 `verify-*.mjs` + 1 个 `verify-client-load.cjs`），一条命令跑完：

```bash
node scripts/run-all-checks.mjs            # 跑全部，逐条报过/挂，末尾给总数
node scripts/run-all-checks.mjs --verbose  # 顺带把每条的输出也打出来
```

任一脚本退出码非 0 即未通过。**规矩：`verify-host-link` 不通过时不许声称「改完生效了」**——那说明宿主跑的是另一份副本。

要单跑某一条（下面 32 条是 `ls scripts/verify-*` 的真实清单，与仓库里实际存在的文件一一对应）：

```bash
node scripts/verify-artifact-freshness.mjs        # 产物 lib/client.js 里烘的包判定表过期了要能被发现
node scripts/verify-boot.mjs                      # 启动自检：这个插件能不能被宿主加载起来
node scripts/verify-config-schema.mjs             # 守住「插件必须向宿主声明 Config」这个坑
node scripts/verify-host-link.mjs                 # 宿主加载的是软链、且那份与仓库哈希一致（改完生效的前提）
node scripts/verify-host-table-epoch.mjs          # 宿主工具表「纪元口径」（不拿子代理的窄表当权威）
node scripts/verify-inventory.mjs                 # 设置页的插件包列表走宿主实时清单，取不到时安全降级
node scripts/verify-known-runtime-publishers.mjs  # 「已知运行时发布者」清单过期时红灯
node scripts/verify-live-narrow.mjs               # 真机收窄证据（只读）：runtime.json + 会话归档
node scripts/verify-narrow.mjs                    # 收窄自检：在真正生效的那条路上验
node scripts/verify-ownership-live.mjs            # 「映射死链」自检（防映射表过期）
node scripts/verify-package-existence.mjs         # 设置页「包存在性判据」
node scripts/verify-package-names.mjs             # 每个插件包都有中文名（表 → description → 包名，三档降级）
node scripts/verify-packages.mjs                  # 按插件包常驻 + 主代理隐藏名单的纯逻辑
node scripts/verify-phase-removal.mjs             # 旧「阶段门控」机制一个痕迹都不许留
node scripts/verify-policy.mjs                    # 判定层：谁该常驻、谁该按需，判得对不对
node scripts/verify-protect-breakdown.mjs         # 诊断里的保护名单拆解与真机行为说同一件事
node scripts/verify-protect-list.mjs              # 保护名单里没有死名字（改名后静默过期）
node scripts/verify-protect.mjs                   # 保护名单的工具一个都不许被收掉
node scripts/verify-realtime-restrict.mjs         # 运行中启停插件时，收窄判据跟得上
node scripts/verify-removed-tools.mjs             # 已删工具（tool_search / dynamic_tools_search / dynamic_tools_inspect）真的不在注册
node scripts/verify-save-fallback.mjs             # 本地退路 config.json 能存也能读回来
node scripts/verify-save-reason.mjs               # 保存失败时 reason 说清断在哪一环
node scripts/verify-settings-count.mjs            # 设置页「计数」：包行显示的工具数对不对
node scripts/verify-settings-groups.mjs           # 设置页按前缀分组、组可展开逐个取消、名单来自宿主工具表
node scripts/verify-settings-route.mjs            # 宿主侧设置路由真注册到 webServer
node scripts/verify-status-schema.mjs             # 工具返回值里不许有 null（宿主严格 schema）
node scripts/verify-syntax.mjs                    # 三个关键源文件都能被 Node 解析（node --check）
node scripts/verify-tool-ownership.mjs            # 运行时识别工具归属
node scripts/verify-volatile-form.mjs             # 用宿主真实的 volatileForm 验证本插件声明的 Config
node scripts/verify-client-load.cjs               # 浏览器半侧产物 lib/client.js 能加载
```

## 已知边界（如实写明）

- **提示的措辞是「短唤起」，不是规格书**。按 `docs/model-guidance-first.md` 第 3 节的分工，注入只能装一句指向（本插件现在只剩「本次有 N 个低频工具未展示」这一句，每个会话喊一次），装不下完整判据；完整判据在各插件自己的工具 description 里。
- **只覆盖 Host 侧**，没有 UI 面板。查状态看磁盘上的 `runtime.json`（见上面「出问题时先看哪儿」）。
- **统计口径是「最近 N 天的调用次数」**，某个工具这周没用不等于永远不用——这也正是它被收起来后还能一句话取回的原因。
- **收窄状态跟着会话走**：新会话创建时按最新统计应用一次；重启后按最新统计重新判定。这是有意的——不把「收窄结果」写进磁盘，就不会出现「装了插件永久改变工具集」那种难以回退的状态。
### 有一类工具，插件**看不见**（用户拍板后的处理方式）

有些插件（典型是 `dsh-ops`）的工具名是 `前缀 + 名字` **运行时拼**出来的，源码里没有
`ops_bash` 这种整串字面量。更麻烦的是：这些工具虽然**能用**，却**不出现在任何可枚举的
工具清单里**（`restrictableNames` / `schemas` / 插件监听文件都没有它们）——`dsh-ops`
自己的注释写着 `ops_bash lands in the Agent's own layer`。

结果就是：归属系统拿不到它们的名字，**任何「按名字推断」的办法都没有对象**。
在设置页上看起来，这个插件就显示成「0 个工具」。

**本插件的处理方式**（`lib/tool-ownership.js` 的 `KNOWN_RUNTIME_PUBLISHERS`）：

1. **只在宿主机确实装着那个包时才生效**（`enabled === true`）。没装 ⇒ 完全不提它，
   不伪造任何条目。所以「换个人用」不会出错——他那台机器上要么装了（清单生效），
   要么没装（什么都不显示）。
2. 清单里的名字是**从那个包自己的源码算出来的**，不是手写猜的：
   `dsh-ops` 的 18 个名字 = `lib/capabilities/registry.js` 的
   `NATIVE_FILE_TOOLS`(16) + `IN_PROCESS_TOOLS`(1) + `DISCOVERY_TOOL_NAME`(1)，
   每个都等于 `TOOL_PREFIX + 裸名`。
3. **两份诚实的限制**：
   - 这只是**源码声明**的清单。插件按会话/预设**按需发布**，本机当前只发布其中一部分
     （实测 5 个）。所以设置页显示「这个插件声明了 18 个工具」**不等于**「此刻能调 18 个」。
   - 那个包以后改了工具名/改了常量名，这份清单会**过期**。
     自检 `scripts/verify-known-runtime-publishers.mjs` 会**当场红灯并点名**是哪个名字对不上，
     不会静默给出错归属。

怎么加新的：在 `KNOWN_RUNTIME_PUBLISHERS` 里加一个包名 + 它的工具清单 + `source` 说明来源，
然后跑那条自检确认名字能在源码里对上。

## 和 `dsh-lazy-tools` 的区别

| | dsh-lazy-tools | 动态工具（本插件） |
| --- | --- | --- |
| 默认策略 | 默认**全收**（`Defer(*)`），只留 10 个核心 | 默认按**统计**收，保护名单 + 无数据不收 |
| 名单来源 | 手写配置 | 扫会话存档自动推导 |
| 只管 token | 是 | 是 |
| 收窄层 | 装在会话代理上（卸载后不撤销） | 同样走 `agent.ctx.tools.restrict()`，但 deny 名单由统计推导 + 保护名单兜底，`narrow:false` 一改即恢复 |
