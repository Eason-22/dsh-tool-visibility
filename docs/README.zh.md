# 工具可见性（dsh-tool-visibility）

**中文** | [English](../README.md)

当前版本：0.1.0

> 一句话：**把不常用的工具从模型眼前收起来省 token，需要时一句话就能取回来。**

## 它解决什么

本机装了几十个插件后，一次请求里模型能看到的工具定义有多少？**收窄前实测：204 个工具 / 258,267 字符 ≈ 73,791 token**（中位数约 1,260 字符/个）。

装上本插件后（同一台机、同一批插件）**实测：81 个工具 / 102,938 字符 ≈ 29,411 token**——**每轮省约 44,380 token（−60%）**。读数取自宿主自己写的请求头与会话归档，不是估算。

同时带来第二个问题：工具一多，名字相近的容易被选错（`xxx_send_user` vs `xxx_send_channel`），而且模型更难判断「现在这一步该用哪个插件」。

## 本插件现在做什么

1. **按需收纳工具**：把**你在设置页没勾**的工具从模型眼前收起来省 token；它们**没有消失**——用 `tool_visibility_invoke` 按名字直接执行，**不需要先把它放回工具表**。
2. **不再做阶段门控**：那套「分诊 → 排障 → 派活 → 实现 → 验收」逐段放开的机制已随代码删除，本版没有这个功能。

常驻 / 按需的边界现在**由你在设置页勾选**决定：**默认全部常驻**（一个工具都不收）；你在设置页按**工具名前缀**（`codekg_` / `ops_` 这类）+ **单个工具名**勾选，勾上的常驻、没勾的收起，需要时用 `tool_visibility_invoke` 直接代理调用。

⚠️ 三条旧口径已经作废，别再按它们理解本插件：① 默认**不是**「只留 `dsh-ops` / `dsh-goal-contract` / `dsh-codekg` / `dsh-tool-visibility` 四个包」，而是**全部常驻**；② 常驻按**前缀**勾，不按插件包勾；③ `create_goal` / `get_goal` / `update_goal` **不在**默认勾选名单里 —— 默认全开时它们看得见，但一旦你存过勾选配置、勾的是别的，它们就会被收。

## 四条安全底线（这是本插件和「激进收窄」最大的区别）

| 底线 | 含义 |
| --- | --- |
| **勾选说了算** | 哪些工具常驻**只由你在设置页勾选**决定 —— 保护名单**已不单独兜底**（自 2026-12-04 起只用于诊断，不参与「收不收」）。**你勾掉 `edit` / `write`，它们就会被收。** 锁死、收不掉的是**正好 3 个**：本插件自己的两个元工具（`tool_visibility_list` / `tool_visibility_invoke`）+ `ask_user_question`。两个元工具锁住，是因为收了就没有「把工具取回来」的通路；`ask_user_question` 锁住，是因为**别的功能靠它的调用记录来确认「你真的点过同意」**，收起来之后即使你点了同意，也会被判定成没点。（另：宿主保留的传输名 `run_code` 结构上同样不能收，但那是宿主保留名，**不在这 3 个锁名单里**。） |
| **统计不参与判定** | 常驻与否只由设置页勾选决定；统计文件缺失 / 损坏 / 过期**不改变任何工具的可见性**。统计只用来在设置页显示调用次数给人看 |
| **被收起来也能调** | 被收起的工具经 `tool_visibility_invoke(name, args)` **照常执行**；执行走宿主自己的调用管线（权限、守卫、审批一条都不少），不是插件绕过 |
| **收窄失败就放行** | `restrict` 抛错 / 拿不到会话 / 人数算不出来时，一律**不收窄**（保留全部工具），绝不出现「收了一半把会话弄瘫」 |

## 安装

```bash
dsh plugin --profile <profile> add dsh-tool-visibility
```

装完重启一次宿主即可生效。

## 配置

全部在 `cordis.patch.yml` 的插件行里。**常驻名单不写在这里** —— 它是**你在设置页勾选**的结果，插件只负责照着办；调用次数统计只用来显示，**不参与判定**。

| 配置项 | 默认 | 作用 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。`false` = 插件什么都不注册（连两个元工具也不注册），宿主工具列表原样下发 |
| `narrow` | `true` | **最快回退手段**：改成 `false` = 全部常驻，不收起任何工具，不用卸载、不用重启 |
| `resident` | `[]` | 额外常驻名单（支持结尾 `*` 通配） |
| `packageResident` | `true` | 按插件包常驻：开启时按「哪个插件包」整包常驻（见 `residentPackages` / `residentTools`）；关掉后**没有**「退回统计式名单」那条退路 —— 不按包算常驻 ⇒ 只剩手动常驻名单与本插件的元工具可见，其余工具几乎全部收起（想一个都不收请用 `narrow:false`） |
| `residentPackages` | `[]` | 常驻的**工具名前缀**（`codekg_` / `ops_` 这类，**不是包名**）；留空 = **全部常驻**（不是「只留那四个包」）。设置页改的就是它 |
| `residentTools` | `[]` | 额外常驻的单个工具；留空 = **全部常驻**。`ask_user_question` 只是默认勾选名单里的**一个**，不是「唯一默认常驻的那个」。设置页改的就是它 |
| `dataDir` | `''` | 留空 = `<DSH_HOME>/storages/dsh-tool-visibility`（**不带 profile 子目录**） |

> ⚠️ **2026-12-05 已删**：`autoPolicy` / `minCalls` / `minSessionRatio` / `dynamic` 这四个键**代码里早就不存在了** —— 它们对「收不收工具」完全无效（可见性只由勾选决定），照着配根本没用，留着只会误导。

## 设置页怎么用

设置页在**宿主设置里的「工具可见性」一栏**。它分两个标签页：**「调用统计」** 与 **「常驻勾选 · 已选 N 项」** —— 常驻名单就是在这儿定的。

### 1. 标签页切换

顶上两个标签：「调用统计」/「常驻勾选 · 已选 N 项」。点哪个，下面就显示哪一块（两块都在页面上，切换只是显隐，**不会把你已勾的状态弄丢**）。

### 2. 组头显示中文包名

「常驻勾选」里每个组是一行，组头是这样：

```
中文包名 · 前缀 · N 个工具 · M 次调用 · 已勾 n
```

- **中文包名** —— 查得到包名时显示中文名；**查不到就只显示前缀**，不编一个包名出来。
- **前缀** —— 工具名的前缀（`codekg_` / `ops_` / …），**这就是勾选的单位**。
- **N 个工具 / M 次调用** —— 组内工具数与这组的调用次数。
- **已勾 n** —— 组里已经勾上的工具数。

### 3. 每行带调用次数

展开一个组，每行一个工具：**工具名**在左、**调用次数**在右，下面一行是**归属包**。没有包归属的工具单独成组，照样能勾。

### 4. 一键勾选前 N 名

下拉框有 **10 / 20 / 30 / 40 / 50** 五档。

⚠️ **口径记准**：它的行为是「把排名 **1–N** 的工具勾上，**其它已经逐个点名勾着的保持不动**」——**不是**「只保留前 N 名、其余全部取消」。另外它**不自动保存**，要点「保存」才生效。

### 5. 组勾选框的半选态

组内只勾了部分工具时，组勾选框显示**减号填充**（半选），不是实心对勾；点一下变全选。半选**只是显示** —— 保存时不会被当成「这一组全选」写出去。

### 6. 统计表是快照，勾选列表是实时

- **「调用统计」是快照** —— 那是你点「统计」那一刻的账，**不点就不更新**。
- **「常驻勾选」是实时的** —— 关掉或装上插件，对应的工具立刻在列表里消失 / 出现。
- 所以统计那一栏是**两者混合**：调用次数来自快照，勾选状态来自实时。

## 名单是怎么来的（由你在设置页勾选）

> **常驻名单只由你在设置页勾选决定。** 调用次数统计**不参与判定** —— 它只用来显示「这个工具被调用过几次」，帮你判断该勾哪些。

名单**不是拍脑袋写死的**，但也**不是机器替你定的**：你在设置页「常驻勾选」标签页里按**工具名前缀**（`codekg_` / `ops_` 这类）+ **单个工具名**勾选，勾上的常驻、没勾的收起。**默认全部常驻**（一个都不收）。

统计脚本仍然有用 —— 它把每个工具的**调用次数**、**出现过它的会话数**、**定义占多少字符**列成一张表，在设置页「调用统计」标签页里显示，并在表尾告诉你「这次能省多少 token」：

```bash
node scripts/audit-tools.mjs                 # 扫最近 7 天，写 policy.json，打印中文表
node scripts/audit-tools.mjs --days 30       # 改窗口
node scripts/audit-tools.mjs --dry-run       # 只看表，不写文件
```

产物落在 `<DSH_HOME>/storages/dsh-tool-visibility/policy.json`，插件启动时读它（**只为了显示**）。**建议每隔一两周重跑一次**——插件装新工具后统计会过期，`runtime.json` 里的统计新鲜度会显示出来。

> 为什么这里**不带** profile 子目录：宿主进程里没有可靠的 `DSH_PROFILE`，统计脚本和插件各拼一份 profile 目录就会互相读不到（本插件 v0.1.0 就踩过这个坑：脚本写了一份、插件读的是另一份）。两边统一用同一个绝对路径，这类静默失配就不存在了。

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
node scripts/verify-ownership-scope.mjs  # 归属自检（取数口径：必须用宿主全量工具表）
```

归属缓存落在 `<DSH_HOME>/storages/dsh-tool-visibility/tool-ownership.json`。

## 本插件注册哪些工具（两个元工具：list / invoke，结构上收不掉）

本插件注册**两个**元工具：`tool_visibility_list`（找工具、看参数说明）、`tool_visibility_invoke`（按名字直接调）。

> **2026-12-04 更正**：原来还有第三个「状态工具」，**已删除**。现在查状态改看磁盘上的读数文件，见下面「出问题时先看哪儿」。

**没有搜索工具，也没有任何「取回工具」的动作**——被收起的工具一律用 `tool_visibility_invoke` 直接代理执行，不需要先把它放回工具表。

### `tool_visibility_list`
找工具、看参数说明都用它，两种形态：

```
tool_visibility_list()                        # A. 分组概览（第一组「已收起」列全名，后面按插件包分组）
tool_visibility_list({ keyword: "截图 屏幕" })  # B. 明细：每条「工具名 —— 用途」+ 参数说明
```

- **不传 `keyword`** → **分组概览**：第一组「**已收起**」把**当前不在你工具清单里、但能直接调**的工具**列全名**（那是模型最缺的信息）；后面按**插件包**分组（`包名（N 个）：工具名、工具名 …`），**没有包归属的工具按工具名前缀分组**。绝不一次倒出上百行。还可以用 `package` 只看某个插件包、用 `limit` 限条数（默认 20，上限 50）。
- **传了 `keyword`** → **明细**，每条给出工具名、一句话用途和参数说明（`参数：字段（必填/可选，说明）…`）。

★ **这就是「怎么知道要传什么参数」的答案**：被收起的工具在工具表里看不到参数，**先用这里查清楚再调，别猜参数**。零命中时它会如实说没找到，让你换个关键词，或不带 `keyword` 看分组概览。

### `tool_visibility_invoke`
★ **这是「收起来还能用」的关键**：按名字直接执行一个**当前不在工具表里**的工具。

```
tool_visibility_invoke({ tool: "cua_driver_native__click", arguments: { x: 100, y: 200 } })
```

它**不是**插件自己执行工具，而是把调用交给宿主自己的管线（权限、守卫、审批一条都不少）。三种调用形状会自动兜底，但**只在「工具根本没跑成」时报错才换下一种**——工具自己报错（参数不对、权限拒绝）会立刻停下，**绝不会把同一个有副作用的工具跑两遍**。

### 出问题时先看哪儿

状态工具已于 2026-12-04 删除，**状态改看磁盘上的读数文件**：

| 文件 | 里面是什么 |
| --- | --- |
| `<DSH_HOME>/storages/dsh-tool-visibility/runtime.json` | **运行读数的唯一权威**：开关、统计新鲜度、上一次收窄收掉几个、省了多少 token（都在 `diagnose` 段）。每轮收窄 / 代理调用后都会刷新 |
| `<DSH_HOME>/storages/dsh-tool-visibility/boot.json` | 启动快照。⚠ 它的 `diagnose` 计数全是 0（开机时还没跑过），**别拿它当运行读数** |

> 收窄是**按会话一次性设定**的（新会话在创建时自动应用一次），不是每轮重算。所以：改了 `policy.json` 要重启或等新会话生效；本会话内想立刻放开某个工具，用 `tool_visibility_invoke`，**不需要**把它放回工具表。

## 有三个工具永远常驻

下面三个工具在设置页里标着「基础能力 · 不可收起」，勾选框是灰的：

- `tool_visibility_list` / `tool_visibility_invoke` —— 本插件自己的两个工具。收掉它们就没有「把被收起的工具取回来」的通路了。
- `ask_user_question` —— 宿主的「向用户提问」工具。**别的功能靠它的调用记录来确认「用户真的点过同意」**，收起来之后即使你点了同意，也会被判定成没点。所以它必须保持常驻。

除这三个之外的所有工具，你都可以自由勾选收起。

## 自检

`scripts/` 下现在有 **49 条**自检（48 个 `verify-*.mjs` + 1 个 `verify-client-load.cjs`），一条命令跑完：

```bash
node scripts/run-all-checks.mjs            # 跑全部，逐条报过/挂，末尾给总数
node scripts/run-all-checks.mjs --verbose  # 顺带把每条的输出也打出来
```

任一脚本退出码非 0 即未通过。**规矩：`verify-host-link` 不通过时不许声称「改完生效了」**——那说明宿主跑的是另一份副本。

要单跑某一条（下面 49 条是 `ls scripts/verify-*` 的真实清单，与仓库里实际存在的文件一一对应）：

```bash
node scripts/verify-artifact-freshness.mjs        # 产物 lib/client.js 里烘的包判定表过期了要能被发现
node scripts/verify-boot.mjs                      # 启动自检：这个插件能不能被宿主加载起来
node scripts/verify-catalog-scope.mjs             # 清单只列「本会话工具池」里的工具
node scripts/verify-client-load.cjs               # 浏览器半侧产物 lib/client.js 能加载
node scripts/verify-config-schema.mjs             # 守住「插件必须向宿主声明 Config」这个坑
node scripts/verify-default-all-resident.mjs      # 出厂默认必须是「全部工具都常驻」，并能自动发现窄名单
node scripts/verify-host-link.mjs                 # 宿主加载的是软链、且那份与仓库哈希一致（改完生效的前提）
node scripts/verify-host-restrict-report.mjs      # 「宿主拒绝收窄」那条路 + 老字段读时迁移：一个名字收不掉不许拖垮全部收窄
node scripts/verify-host-table-epoch.mjs          # 宿主工具表「纪元口径」（不拿子代理的窄表当权威）
node scripts/verify-inventory.mjs                 # 设置页的插件包列表走宿主实时清单，取不到时安全降级
node scripts/verify-known-runtime-publishers.mjs  # 「已知运行时发布者」清单过期时红灯
node scripts/verify-list-hidden.mjs               # tool_visibility_list 的两条命脉（能列出被收起的工具）
node scripts/verify-live-narrow.mjs               # 真机收窄证据（只读）：runtime.json + 会话归档
node scripts/verify-lock-ask-user-question.mjs     # 「ask_user_question 进锁」：锁赢过用户名单，设置页里灰掉
node scripts/verify-lock-scope.mjs                # 「锁死范围」：锁正好 3 个（两个元工具 + ask_user_question），edit/write/todo_write/skill 都不锁
node scripts/verify-main-agent-default.mjs         # 「主代理只读」默认关着：主代理直接看得见 edit/write，开关本身还留着
node scripts/verify-narrow.mjs                    # 收窄自检：在真正生效的那条路上验
node scripts/verify-ownership-live.mjs            # 「映射死链」自检（防映射表过期）
node scripts/verify-ownership-scope.mjs           # 归属表必须用「宿主全量工具表」（取数口径）
node scripts/verify-package-existence.mjs         # 设置页「包存在性判据」
node scripts/verify-package-names.mjs             # 每个插件包都有中文名（表 → description → 包名，三档降级）
node scripts/verify-packages.mjs                  # 按插件包常驻 + 主代理隐藏名单的纯逻辑
node scripts/verify-phase-removal.mjs             # 旧「阶段门控」机制一个痕迹都不许留
node scripts/verify-policy.mjs                    # 判定层纯逻辑：谁该常驻、谁该按需，判得对不对
node scripts/verify-profile-overlay.mjs           # profile 覆盖层 cordis.patch.yml 能被宿主安全加载
node scripts/verify-protect-breakdown.mjs         # 诊断里的保护名单拆解与真机行为说同一件事
node scripts/verify-protect-list.mjs              # 保护名单里没有死名字（改名后静默过期）
node scripts/verify-protect.mjs                   # 保护名单的诊断拆解自检
node scripts/verify-proxy-channel.mjs             # 「代理通道」的回归守卫（代理不许把自己堵死）
node scripts/verify-realtime-restrict.mjs         # 运行中启停插件时，收窄判据跟得上
node scripts/verify-removed-tools.mjs             # 已删工具（tool_search / tool_visibility_search / tool_visibility_inspect）真的不在注册
node scripts/verify-route-guard.mjs              # 宿主侧路由的「工具名单校验」自检
node scripts/verify-save-fallback.mjs             # 本地退路 config.json 能存也能读回来
node scripts/verify-save-guard.mjs                # 保存闸自检
node scripts/verify-save-reason.mjs               # 保存失败时 reason 说清断在哪一环
node scripts/verify-settings-count.mjs            # 设置页「计数」：包行显示的工具数对不对
node scripts/verify-settings-groups.mjs           # 设置页按前缀分组、组可展开逐个取消、名单来自宿主工具表
node scripts/verify-settings-route.mjs            # 宿主侧设置路由真注册到 webServer
node scripts/verify-stats-filter-ui.mjs            # 排行榜：「已移除」徽标 + 「所有工具 / 当前生效工具」筛选
node scripts/verify-stats-source.mjs               # 统计必须来自磁盘上那份快照（不是产物里烘死的旧快照）；结果落盘后重开能读回
node scripts/verify-stats-daily.mjs                # 按天明细（存 10 天）+ 书签式增量：同一个会话扫两次不许重复计数
node scripts/verify-stats-daily-ui.mjs             # 设置页按天统计：天数下拉框恢复可用、选几天就是从昨天往前数几个整天、当天数据不算、昨天的数也不冒充今天
node scripts/verify-status-schema.mjs             # 工具返回值里不许有 null（宿主严格 schema）
node scripts/verify-syntax.mjs                    # 三个关键源文件都能被 Node 解析（node --check）
node scripts/verify-ui-consistency.mjs            # 显示层守卫（页面显示的与实际行为说同一件事）
node scripts/verify-volatile-form.mjs             # 用宿主真实的 volatileForm 验证本插件声明的 Config
```

## 已知边界（如实写明）

- **能力目录挂在系统提示段，不是对话里的一次性唤起**。「一次性唤起」（往对话消息里塞一条「有 N 个工具没展示」）**已整条删除** —— 对话会被压缩成八段式摘要，摘要里没有一段保留「可用工具清单」，压缩一次就永久消失。现在改成挂在**系统提示段**的 `## 被收起的工具（能力目录，共 N 个）`：系统提示不参与压缩，且**每轮重新渲染**。里面只有**文字清单**（工具名 + 能力说明），**工具本身永远不进上下文**。
- **有设置页**，在宿主设置里的「工具可见性」一栏，标签页分「调用统计」/「常驻勾选」两块（详见上面「设置页怎么用」）。磁盘读数文件 `runtime.json` 仍然是运行读数的唯一权威（见「出问题时先看哪儿」）。
- **统计口径是「最近 N 天的调用次数」**，按天窗口是**从昨天往前数几个整天**、**当天数据不计入**（每天 0 点后才统计前一天），某个工具这周没用不等于永远不用——这也正是它被收起来后还能一句话取回的原因。统计只用来显示，不参与判定。
- **收窄状态跟着会话走**：新会话创建时按**当前勾选**应用一次；重启后按**当前勾选**重新判定。这是有意的——不把「收窄结果」写进磁盘，就不会出现「装了插件永久改变工具集」那种难以回退的状态。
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

## 怎么验证这个插件（实测约束）

改完这个插件、要证明「工具真能调通」时，按下面两条来 —— 目的是**证明插件工作正常**，不是把用户的机器当试验场：

1. **只测第三方插件的常用工具**（`skill`、电脑控制这类），不逐个扫全部工具。样本取常用的几个就够判断「收窄/调用通道有没有坏」；全扫既慢，又会碰到不该碰的东西。
2. **有副作用的工具只验证「调用送达到了」就停。** 判据是能区分两种错误：
   - `unknown tool` / `tool not found` ⇒ **调用通道坏了**，这才是要修的；
   - 工具自己报的参数错、权限错 ⇒ **通道是通的**，插件没问题。

   不真跑动作：不写剪贴板、不点窗口、不打字、不启停应用。

为什么这两条不能省：实测的目标是**给插件定责**。副作用会污染用户环境，还会让「到底是谁干的」说不清。
