/**
 * 设置页：勾选哪些插件包 / 独立工具常驻 + 工具调用次数统计。
 *
 * 这个文件回答三个问题：
 *   1) 「哪些东西常驻」怎么算 —— 数据模型（buildRows / filterRows / selection*）。
 *   2) 「统计面板」怎么算 —— computeStats（按天窗口过滤采集快照）。
 *   3) 「DSH 插件的设置页怎么注册」 —— registerSettingsSection（settings.section slot）。
 *
 * 为什么拆成「视图模型 + 两个渲染器」：
 *   设置页要出现在两个地方 —— 宿主里的 React 设置面板，和一份可以直接双击打开的 HTML 预览。
 *   如果各写一份渲染，结构和文案迟早会漂。所以这里只写**一份**视图模型（纯数据），
 *   再由两个薄适配器分别渲染成 HTML 字符串和 React 元素 —— 结构、文案、数据永远同源。
 *
 * 为什么数据从 usage-raw.json 来、映射从 packages.js 来：
 *   插件包的中文名 / 官方标注 / 工具归属只有一份（lib/packages.js），这里 import 复用，
 *   **不另写一份映射**；调用量来自 scripts/usage-raw.json（scripts/audit-tools.mjs 的采集口径）。
 *   读不到统计就显示 0 并如实说明「没有统计数据」，绝不编数字。
 *
 * 为什么包列表改成问宿主要（2026-12-01）：
 *   原来「插件包」这一段是 lib/packages.js 里写死的 6 条常量，而本机实际装了 50 个 dsh-* 包 ——
 *   另外 44 个在页面上根本不存在，用户想勾的包不在列表里，**勾不了**。
 *   现在改成向宿主要实时清单（ctx.remote.pluginInventory.list()，客户端通道），
 *   PACKAGE_INFO 降级成**纯中文名补充表**：认识的包显示中文名，
 *   不认识的**如实显示包名本身**。拿不到清单时降级回那 6 条，**绝不白屏**。
 *
 *   ★ 设置页现在**只分两类**：插件包 / 独立工具（用户 2026-12-01 拍板）。
 *     原来还有「官方 / 非官方」这一列 —— **已删**：
 *     官方插件大多打包在宿主的 app.asar 里，根本不在 profile 的 node_modules，
 *     设置页**扫不到**；于是那一列**全是「非官方」** —— 不但没用，
 *     还会让人误以为「官方插件都丢了」。这一列现在由 packages.js 自己管
 *     （describePackage 里还留着 official 字段），设置页不再显示它。
 *
 *   ★ 「独立工具」是**差集**算出来的，不是「查不到就算独立」（用户 2026-12-01 拍板）：
 *     先把每个工具分三档 —— ① 有归属且那个包在清单里 → 归给包
 *                        ② 有归属但那个包不在清单里 → **归属异常**（映射坏了，单独一栏）
 *                        ③ 完全没有归属           → 独立工具
 *     独立工具 = 全量 − ① − ②。三个数加起来必须等于全量，
 *     这条**写成运行时校验**（buildRows 产出的 balance），不平时页面上显红字说明差几个。
 *
 * 边界（重要）：
 *   - 本文件**不碰宿主**，除了 registerSettingsSection / createClientModule 那两个入口；
 *     其余全是纯函数，Node 里可直接 import 做自检。
 *   - 配置文件写入走宿主文档化的 configForms（客户端）/ configEditor（宿主侧），
 *     不读写 profile 的 cordis.patch.yml。
 */

import {
  PACKAGE_INFO,
  DEFAULT_RESIDENT_PACKAGES,
  DEFAULT_RESIDENT_TOOLS,
  LOCKED_PACKAGES,
  ALL_SELECTED,
  NONE_SELECTED,
  describePackage,
  packageOf,
  getRuntimeOwnership,
  getRuntimeOwnershipLiveState,
  setLiveRuntimeOwnership,
  canonicalPackage,
  HOST_BUILTIN_TOOLS,
  HOST_OWNED_PACKAGE,
  toolPrefix,
  resolveResidentSelection,
  // ★★ 2026-12-06（task-69）：「两个常驻名单怎么解析」**与判定层同一份实现**
  //   （lib/packages.js 的 resolveResidentModes —— isResident 也调它）。
  //   ★ 为什么必须有它：同一个空数组 `[]`，页面以前判「一个都没选」、
  //     判定层判「没存过 ⇒ 默认全开」⇒ 新装机器上页面显示与真实行为正好相反。
  resolveResidentModes,
  // ★★ 2026-12-05（task-53）：锁名单（前缀 + 显式名单）的**唯一出处**。
  //   设置页必须与宿主侧 isResident 同口径 ⇒ 两边都从这儿取。
  LOCKED_TOOL_NAMES,
  isLockedToolName,
} from './packages.js';
import { DEFAULTS } from './policy.js';

/** 宿主配置树里本插件的行 id（= cordis.patch.yml 里 insert 的 id）。 */
export const ENTRY_ID = 'dsh-tool-visibility';

/**
 * settings.section 的注册 id（**本插件自己拥有**，宿主按 id 认领导航行）。
 *
 * ★ 用**裸插件名**，不用宿主 Loader 的 entry id（2026-12-05 task-26）：
 *   `settings.section` 是 LIST slot，keyed by 一个「插件自己说了算」的 id ——
 *   没有「库存名要对上」这一层，所以不存在「拼错一个字就整条不渲染、也没有报错」
 *   的那类坑（WorkBuddy 在 `plugins.*.config` 那套 KEYED slot 上踩过）。
 *   图标也必须注册在**同一个字符串**下：宿主用 { only: row.id } 取图标，
 *   两个 id 必须一字不差（见 registerSettingsSection）。
 */
export const SECTION_ID = 'dsh-tool-visibility';

/** 本插件的 locale 命名空间。 */
export const NS = 'settings.dynamicTools';

/** 统计面板可选的天数窗口（1–10）。 */
export const STATS_DAY_OPTIONS = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

/**
 * 「一键勾选前几名」可选的名次（用户拍板：10 / 20 / 30 / 40 / 50）。
 *
 * ★ 为什么是写死的五档而不是任意输入框：
 *   用户要的是「点一下就够」的粗粒度选择（这一页宽度只有 ~600px），
 *   细到个位数的名次没有意义（差一个工具不值得重勾一遍）。
 */
export const QUICK_PICK_OPTIONS = Object.freeze([10, 20, 30, 40, 50]);

/**
 * 勾选结果落到哪两个配置键 —— 与 lib/policy.js 的 DEFAULTS.residentPackages /
 * DEFAULTS.residentTools 同名，所以 lib/index.js 的 computeDenyList 直接生效。
 *
 * ★★ 2026-12-04（task-18）：**residentPackages 装的是「工具名前缀」**
 *   （codekg_ / ops_ / cua_ …），不是包名。
 *   - 勾一个前缀组 ⇒ 这一前缀的**全部**工具常驻 ⇒ 写它的前缀；
 *   - 展开后取消其中某几个 ⇒ 那个前缀从名单里摘掉，剩下的改由**工具名**点名保留；
 *   - 老配置里写的**包名**在**读取时**自动换算成前缀（见 resolveResidentSelection），
 *     **不写回用户的 profile 文件**。
 *   residentTools 装的一直是**工具名**（点名）。
 */
export const CONFIG_KEY_PACKAGES = 'residentPackages';
export const CONFIG_KEY_TOOLS = 'residentTools';

/**
 * 宿主侧设置路由的路径（浏览器半侧 fetch 它，让**宿主**代劳写盘）。
 *
 * ★ 为什么要有这条（task-59）：
 *   写回宿主配置的唯一官方通道 `ctx.fiber.entry` + `ctx.get('configEditor').edit(...)`
 *   **只活在宿主进程里** —— 浏览器半侧拿不到。所以必须由宿主自己注册一条 HTTP 路由，
 *   浏览器 fetch 它，路由里才调 configEditor。（抄 dsh-before-code/client.js:470-481 的做法：
 *   `const SETTINGS_ROUTE = "/dsh-before-code/settings"` + fetch 同一个 origin 下的相对路径。）
 *
 * ★ 与 lib/settings-route.js 里的 SETTINGS_ROUTE_PATH 是**同一个值**，但那是两份：
 *   浏览器半侧是 classic script，构建脚本会把 import 剥掉，没法共享同一个模块。
 *   scripts/verify-settings-route.mjs 每次都比对这两个常量，不一致当场报错。
 */
export const SETTINGS_ROUTE_PATH = '/dsh-tool-visibility/settings';

/** 页面文案（中文为主，英文兜底）。设计稿 docs/settings-design-final.html 是视觉与文案的唯一真相。 */
export const PAGE_COPY = Object.freeze({
  navLabel: '工具可见性',
  title: '哪些工具常驻？',
  subtitle: '常驻的每轮都占上下文；没勾的收起来，要用时通过代理调用。',
  note: '列表固定高度，用右侧滚动条往下拉，不把全部条目摊开拉长页面——正常直接用搜索框找。',
  listTitle: '常驻工具选择',
  // ★ 2026-12-06：不再说「插件名」—— 列表**按工具名前缀**分族，没有「插件包」那一层了。
  //   实际能搜的三样：工具名（ops_bash）、前缀（mnemon_）、组的中文名（记忆）。
  searchPlaceholder: '搜工具名或前缀（例如 ops_bash、mnemon_、记忆）',
  packagesSection: '插件包',
  standaloneSection: '独立工具',
  countSuffix: '项',
  selectedLabel: '已选',
  coverageLabel: '常驻覆盖',
  callsLabel: '调用',
  toolsPerTurn: '约',
  toolsUnit: '个工具/轮',
  hiddenLabel: '隐藏',
  hiddenUnit: '个',
  // ★ 2026-12-05（task-19）：收窄是**每轮重算**的（lib/index.js 的 computeDenyList 每轮跑），
  //   所以改完配置**下一轮对话就生效，不用重启 DSH**。
  //   原来这两句写的是「重启 DSH 后生效」—— 那是过期文案（早期收窄确实要重启），
  //   用户看到会以为白改了（用户原话「按照设计是实时生效的啊」）。
  saveHint: '改完点保存，下一轮对话就生效',
  save: '保存',
  saving: '保存中…',
  saved: '已保存，下一轮对话就生效',
  savedLocal: '已保存（本地配置），下次启动 DSH 后生效',
  saveFailed: '本部署没有接受这些值，已保留供你修改。',
  // ★ 保存闸（2026-12-05 task-33）：实时归属数据没到时给用户看的原因（两道）。
  liveDataPending: '实时归属数据还没加载到（页面现在用的是构建期烘进去的那份）—— 先等页面加载完再保存，否则会把错的勾选写进配置',
  liveDataDegraded: '实时归属数据已被降级清空（setRuntimeOwnership(null)）—— 先让页面重新加载实时数据再保存，否则会把错的勾选写进配置',
  liveDataReplaced: '实时归属数据到过，但后来被宿主换成了另一份（宿主重算或重扫了工具表）—— 先让页面重新加载实时数据再保存，否则会把错的勾选写进配置',
  reset: '恢复默认',
  resetDone: '已恢复默认（未保存）',
  // ★ 「全选」按钮（2026-12-04 task-109）：默认口径已经改成「全部常驻」，
  //   所以「全选」和「恢复默认」落在同一个结果上 —— 但两者分开摆：
  //   一个是**动作**（全选），一个是**状态**（现在是不是已经全选）。
  selectAll: '全选',
  selectAllHint: '把所有插件包和独立工具都勾上（= 当前默认口径：全部常驻）',
  allSelectedState: '已全选',
  notAllSelectedState: '未全选',
  readOnly: '本部署的设置为只读，不能保存。',
  unavailable: '本部署没有提供设置文档，暂时看不到当前值。',
  noStats: '没有统计数据：调用次数显示为 0。',
  empty: '没找到匹配的插件或工具',
  emptyHint: '换个关键词试试',
  footHint: '滚轮 / 拖动右侧滚动条可看更多 · 输入关键词自动筛选',
  // ★ 「官方 / 非官方」这一套标签**已删**（2026-12-01，用户拍板只分两类）。
  //   官方插件大多打包在宿主 app.asar 里、设置页扫不到，那一列**全是「非官方」**，
  //   不但没用，还会让人误以为「官方插件都丢了」。
  // ★ 「归属异常」：有归属、但那个包不在清单里 ⇒ 映射坏了，单独一栏（不是独立工具）。
  anomalySection: '归属异常',
  anomalyNote: '有 {n} 个工具的归属指向了不存在的包：{list}。这是插件的归属映射没对上，不是你少了这些工具 —— 它们照常可用，下面可以单独勾选。',
  anomalyBadge: '归属异常',
  anomalySeparator: '、',
  anomalyMore: '等共 {n} 个',
  // ★ 包行下面那行小字（只有两种情况会出现，**都不吓人**，只是提醒）：
  //   ① 这个包的 verdict 是 unknown —— 扫描器读不动它的入口 ⇒ 工具数可能不全；
  //   ② 这个包不在宿主的插件清单里（但确有工具指向它 —— 比如以 bundle 形式提供工具的包）。
  packageNoteUnknown: '这个包的工具数可能不全：扫描器读不了它的入口。',
  packageNoteExtra: '这个包不在宿主的插件清单里，但确有工具指向它。',
  // ★ 硬校验不平时的红字（包内 + 归属异常 + 独立 必须等于全量）。
  balanceError: '归属核对不平：包内 {a} + 归属异常 {b} + 独立 {c} = {sum}，全量 {total}，差 {diff} 个工具。这是插件的映射坏了，不是你装少了东西。',
  // ★ 「有包被藏起来了」这句说明（{n} = 实际被藏起来的包数，运行时动态算，不写死）。
  //   措辞有两条硬要求：
  //     1. 让用户一眼看出「这里不是全部包，有东西被藏了」；
  //     2. **不许**把「0 个工具」说成「这个包没用」—— 显示 0 个工具可能只是
  //        工具归属没认出来（lib/packages.js 的前缀映射只覆盖一部分包），
  //        这个包照样可能有工具、只是没被统计到。
  zeroToolsHiddenNote: '只显示有工具的包；{n} 个包当前显示 0 个工具，已隐藏（不代表这些包真的没有工具）',
  standaloneBadge: '独立工具',
  // ★★ 2026-12-05（task-53，用户拍板的 A 版文案，**一个字不许改**）：
  //   锁死的工具在设置页里标这枚徽章 —— 勾选框是灰的，标出「为什么灰着」。
  lockedBadge: '基础能力 · 不可收起',
  // ★★ 锁死工具的那行说明（用户拍板的 A 版文案，**一个字不许改**）：
  //   ★ 本插件自己的两个元工具**不**用这段（它们保留自己原来的说明）——
  //     理由见 lockedToolNote()。
  lockedHint: '这个工具属于宿主的基础能力：别的功能靠它确认「用户真的点过同意」。收起来之后，点了同意也会被判定成没点，所以它永远保持常驻。',
  // ★★ 2026-12-06（单 4）：🟡「收不掉」那一类（宿主不让收的工具）的文案。
  //   ★ 与 lockedBadge / lockedHint **不是一回事**，文案不许混成一句：
  //     locked         = 基础能力 —— 插件护着它，勾不勾都由插件说了算；
  //     unrestrictable = 程序压根不让收它 —— 勾不勾都一样，改不了。
  //   ★ 大白话：用户看不懂「宿主 / restrictableNames」这类词 ⇒ 这里一个字都不许出现。
  unrestrictableBadge: '一直可见',
  unrestrictableHint: '这个工具没法收起来：程序不让收它，所以它一直看得见，勾不勾都改不了。',
  unrestrictableAria: '{name} 一直看得见，收不起来（改不了）',
  toolsUnitShort: '个工具',
  // ★ 分组列表（2026-12-04 task-1）：列表从「一行一个包」改成「一行一个能力组」。
  //   组名 = 工具名的前缀（ops_ / codekg_ …）；只有 1 个工具的前缀全归到「独立工具组」。
  groupsSection: '按能力分组',
  soloGroupLabel: '独立工具组',
  // ★ 2026-12-05（task-19）：「无前缀」是内部说法，用户看不懂 ——
  //   改叫「独立工具」（用户原话「也不能叫无前缀啊，要叫独立工具」）。
  noPrefixGroupLabel: '独立工具',
  groupToolsUnit: '个工具',
  groupExpand: '展开 {n} 个工具',
  groupCollapse: '收起 {n} 个工具',
  groupSelectedState: '{n}/{total} 已选',
  groupLockedHint: '这一组是本插件自己的元工具（tool_visibility_*）—— 取消不了：收了就没有「把工具取回来」的通路。',
  // ★★ 2026-12-06（单 4 收尾）：**整组都是🟡「收不掉」**时，组头底下写清「为什么灰着」。
  //   ★ 与 groupLockedHint **不是一回事**，文案不许混成一句：
  //     locked         = 基础能力 —— 插件护着它，勾不勾都由插件说了算；
  //     unrestrictable = 程序压根不让收它 —— 勾不勾都一样，改不了。
  groupUnrestrictableHint: '这一组的工具程序都不让收 —— 它们一直看得见，勾不勾都改不了。',
  groupOwnerLabel: '来自',
  // ★ 「工具数读不到」的文案（不许拿「0 个工具」冒充）。
  toolsUnknownUnit: '工具数读不到（扫描器读不了它的入口）',
  timesUnit: '次',
  statsTitle: '工具调用次数统计',
  statsDaysLabel: '统计范围',
  statsDaysUnit: '天',
  statsRun: '统计',
  statsRunning: '统计中…',
  statsCollapse: '收起',
  statsNeverRun: '还没有统计过：选一个天数范围，点「统计」看结果。',
  statsLastLabel: '上次统计',
  statsNoResult: '统计结果不可用：采集快照里没有按天的会话分布。',
  statsCoverageNote: '采集快照只覆盖最近 {n} 天，选更长的窗口不会增加数据。',
  statsCalls: '次调用',
  statsTools: '个工具',
  statsSessions: '个会话',
  statsTopTitle: '调用最多的工具',
  statsGeneratedAt: '快照时间',
  statsNoData: '这个范围内没有记录到调用。',
  // ★ 标签页（2026-12-05 task-40，方案 A：点标签切换，**绝不左右并排**）
  tabsLabel: '两块功能切换',
  tabStats: '调用统计',
  tabTools: '常驻勾选',
  tabToolsCount: '已选 {n} 项',
  // ★ 一键勾选前 N 名（**绝不自动保存** —— 界面上必须常驻一句提醒）
  quickPickLabel: '一键勾选前几名',
  quickPickNone: '（不选）',
  quickPickOption: '前 {n} 名',
  quickPickHint: '不会自动保存 —— 要点「保存」才生效。',
  quickPickDone: '已勾上排名 1–{n} 的 {count} 个工具（还没保存，点「保存」才生效）。',
  quickPickNoData: '还没有调用统计数据，排不出名次 —— 先去「调用统计」点一次「统计」。',
  // ★ 统计表：铺开 / 收起（别再被 260px 压死）
  statsExpandAll: '全部铺开',
  statsCollapseAll: '收起',
  statsTableCount: '共 {n} 行',
  statsTableScrollHint: '下面还有 —— 向下滚动看，或点「全部铺开」一次看全。',
  statsTableAllHint: '已全部铺开。',
  statsRankTitle: '排名',
  statsShareTitle: '占比',
  // ★ 组头：中文包名 · 前缀 · N 个工具 · M 次调用 · 已勾 n
  groupCheckedLabel: '已勾 {n}',
  groupCallsUnit: '次调用',
  // ★ 口径说明（2026-12-05 task-40，用户明确要求写清楚）：
  //   统计表 = 快照（点「统计」那一刻的账，不点就不变）；勾选列表 = 实时；统计条 = 两者混合。
  statsSnapshotNote: '统计范围 {days} 天 · 快照生成于 {at} · 不点「统计」它不会自己更新。',
  statsNoRunNote: '还没统计过：下面显示的是采集快照（{at}）的账。点「统计」会按你选的范围重算。',
  summarySourceNote: '上面的调用数来自最近一次统计（{days} 天窗口 · 快照生成于 {at}）；勾选状态是实时的。',
  summarySourceNoteNoRun: '上面的调用数来自采集快照（{at}）；勾选状态是实时的。',
  summaryLiveNote: '关掉插件后，它的工具会从列表里消失，也不再计入上面的数。',
});

/** 英文兜底（宿主 locale 至少要有 en，切换语言时不会出现裸 key）。 */
export const PAGE_COPY_EN = Object.freeze({
  navLabel: 'Tool visibility',
  title: 'Which tools stay resident?',
  subtitle: 'Resident tools cost context every turn; unchecked ones are hidden and called through the proxy.',
  note: 'The list has a fixed height and scrolls on the right, so it never stretches the page — search is the normal path.',
  listTitle: 'Resident tools',
  // ★ 2026-12-06：不再说 "package" —— 列表**按工具名前缀**分族，没有「插件包」那一层了。
  //   Actual searchable things: tool name (ops_bash), prefix (mnemon_), group display name.
  searchPlaceholder: 'Search by tool name or prefix (e.g. ops_bash, mnemon_)',
  packagesSection: 'Packages',
  standaloneSection: 'Standalone tools',
  countSuffix: 'selected',
  selectedLabel: 'Selected',
  coverageLabel: 'Resident coverage',
  callsLabel: 'calls',
  toolsPerTurn: 'about',
  toolsUnit: 'tools/turn',
  hiddenLabel: 'Hidden',
  hiddenUnit: 'tools',
  // ★ 2026-12-05（task-19）：同中文版 —— 收窄每轮重算，不用重启 DSH。
  saveHint: 'Save — it applies from the next turn',
  save: 'Save',
  saving: 'Saving…',
  saved: 'Saved — it applies from the next turn',
  savedLocal: 'Saved (local config) — effective after the next DSH start',
  saveFailed: 'The deployment did not accept these values; they were left for you to correct.',
  // ★ 保存闸（2026-12-05 task-33）：live ownership data not ready ⇒ why saving is blocked.
  liveDataPending: 'Live ownership data has not arrived yet (the page is still using the build-time snapshot) — wait for the page to finish loading before saving, otherwise the wrong ticks get written into your config',
  liveDataDegraded: 'Live ownership data was cleared by a downgrade (setRuntimeOwnership(null)) — let the page reload the live data before saving, otherwise the wrong ticks get written into your config',
  liveDataReplaced: 'Live ownership data arrived but was later replaced by the host with another copy (the host recomputed or rescanned the tool table) — let the page reload the live data before saving, otherwise the wrong ticks get written into your config',
  reset: 'Reset to default',
  resetDone: 'Defaults restored (not saved yet)',
  selectAll: 'Select all',
  selectAllHint: 'Tick every plugin package and standalone tool (same as the current default: everything stays resident)',
  allSelectedState: 'All selected',
  notAllSelectedState: 'Not all selected',
  readOnly: 'Settings are read-only in this deployment.',
  unavailable: 'This deployment exposes no settings document, so the current value is unavailable.',
  noStats: 'No usage statistics: call counts show as 0.',
  empty: 'No matching package or tool',
  emptyHint: 'Try another keyword',
  footHint: 'Scroll or drag the right-hand scrollbar · type to filter',
  // ★ 官方 / 非官方 标签已删（见 PAGE_COPY 里的说明）。
  anomalySection: 'Ownership issues',
  anomalyNote: '{n} tools point at a package that does not exist: {list}. This is a broken ownership map in the plugin, not a missing tool — they still work and can be ticked individually below.',
  anomalyBadge: 'Ownership issue',
  anomalySeparator: ', ',
  anomalyMore: 'and {n} more in total',
  packageNoteUnknown: 'This package\'s tool list may be incomplete: the scanner cannot read its entry point.',
  packageNoteExtra: 'This package is not in the host plugin list, but tools point at it.',
  balanceError: 'Ownership check does not add up: {a} in packages + {b} ownership issues + {c} standalone = {sum}, but there are {total} tools — off by {diff}. The plugin map is broken, not your installation.',
  zeroToolsHiddenNote: 'Only packages with tools are listed; {n} packages currently show 0 tools and are hidden (that does not mean they have no tools)',
  standaloneBadge: 'Standalone',
  // ★★ 2026-12-05（task-53, user-approved wording — not one character may change):
  //   the badge on a locked tool in the settings page.
  lockedBadge: 'Core capability · cannot be hidden',
  // ★★ the note under a locked tool (user-approved wording — not one character may change):
  //   ★ this plugin's own two meta tools do NOT use it (they keep their own note) —
  //     see lockedToolNote().
  lockedHint: 'This tool is part of the host\'s core: other features rely on it to confirm that you really approved something. If it were hidden, a click you made could be treated as if it never happened — so it always stays available.',
  // ★★ 2026-12-06 (single 4): the "cannot be hidden" class (tools the host refuses to restrict).
  //   ★ Not the same thing as lockedBadge / lockedHint — the two must not be merged into one line.
  unrestrictableBadge: 'Always visible',
  unrestrictableHint: 'This tool cannot be hidden: the program does not allow hiding it, so it stays visible all the time — ticking it changes nothing.',
  unrestrictableAria: '{name} is always visible and cannot be hidden (cannot be changed)',
  toolsUnitShort: 'tools',
  // ★ 分组列表（2026-12-04 task-1）
  groupsSection: 'By capability',
  soloGroupLabel: 'Standalone tools',
  noPrefixGroupLabel: 'Standalone tools',
  groupToolsUnit: 'tools',
  groupExpand: 'Show {n} tools',
  groupCollapse: 'Hide {n} tools',
  groupSelectedState: '{n}/{total} selected',
  groupLockedHint: "These are this plugin's own meta tools (tool_visibility_*) — they cannot be turned off: hiding them would remove the only way to call hidden tools.",
  // ★★ 2026-12-06（单 4 收尾）：whole group is 🟡 "cannot be hidden" ⇒ the group header is
  //   disabled too — say why. Not the same reason as groupLockedHint.
  groupUnrestrictableHint: 'None of the tools in this group can be hidden — the program does not allow hiding them, so they stay visible all the time and ticking the box changes nothing.',
  groupOwnerLabel: 'from',
  toolsUnknownUnit: 'tool count unavailable (scanner cannot read its entry)',
  timesUnit: 'calls',
  statsTitle: 'Tool call statistics',
  statsDaysLabel: 'Window',
  statsDaysUnit: 'days',
  statsRun: 'Run',
  statsRunning: 'Running…',
  statsCollapse: 'Collapse',
  statsNeverRun: 'Not run yet: pick a day window and press "Run".',
  statsLastLabel: 'Last run',
  statsNoResult: 'Statistics unavailable: the collected snapshot has no per-day session distribution.',
  statsCoverageNote: 'The snapshot only covers the last {n} days; a longer window adds no data.',
  statsCalls: 'calls',
  statsTools: 'tools',
  statsSessions: 'sessions',
  statsTopTitle: 'Most called tools',
  statsGeneratedAt: 'Snapshot',
  statsNoData: 'No calls recorded in this window.',
  tabsLabel: 'Switch between the two blocks',
  tabStats: 'Call stats',
  tabTools: 'Resident selection',
  tabToolsCount: '{n} selected',
  quickPickLabel: 'Check top N',
  quickPickNone: '(none)',
  quickPickOption: 'Top {n}',
  quickPickHint: 'Nothing is saved automatically — press Save to apply.',
  quickPickDone: 'Checked the top {n} ({count} tools). Not saved yet — press Save to apply.',
  quickPickNoData: 'No call statistics yet — run Stats first to get a ranking.',
  statsExpandAll: 'Expand all',
  statsCollapseAll: 'Collapse',
  statsTableCount: '{n} rows',
  statsTableScrollHint: 'More below — scroll, or press Expand all.',
  statsTableAllHint: 'Fully expanded.',
  statsRankTitle: '#',
  statsShareTitle: 'Share',
  groupCheckedLabel: '{n} checked',
  groupCallsUnit: 'calls',
  statsSnapshotNote: 'Window: {days} days · snapshot generated at {at} · it does not update until you press Stats.',
  statsNoRunNote: 'No stats run yet: this is the collected snapshot ({at}). Press Stats to recompute for the window you pick.',
  summarySourceNote: 'The call counts above come from the latest stats run ({days}-day window · snapshot at {at}); the checkboxes are live.',
  summarySourceNoteNoRun: 'The call counts above come from the collected snapshot ({at}); the checkboxes are live.',
  summaryLiveNote: 'When you disable a plugin its tools leave the list and stop being counted above.',
});

/**
 * 把统计原始数据规整成 { toolName: calls }。
 * 读不到 / 形状不对一律返回 null（= 没有统计数据），绝不返回空对象冒充「有数据但全是 0」。
 * @param {unknown} usage
 * @returns {Record<string, number>|null}
 */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const merged = usage.merged;
  if (!merged || typeof merged !== 'object' || Array.isArray(merged)) return null;
  const out = Object.create(null);
  let count = 0;
  for (const [name, value] of Object.entries(merged)) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) continue;
    out[name] = Math.floor(n);
    count += 1;
  }
  return count > 0 ? out : null;
}

/**
 * 从宿主清单条目里挑出「启用中」的包名（= 设置页该显示哪些包）。
 *
 * ★★ 这道自检回答的是「哪些插件算数」，判据**只有一个**：宿主给的 `enabled` 字段。
 *
 *   宿主的 PluginInventoryEntry 每条都带 enabled（来源：
 *   dsh-host-plugin-inventory/src/types.ts，entryId / moduleName / meta? / enabled / fiberPhase / diagnostic?），
 *   官方内置的「插件」设置页用的就是这一份清单。
 *
 *   为什么**不许**自己再造一套「插件开没开」的判断：
 *     以前就是人工维护一张名单（哪几个包在跑），结果用户一关插件，名单就过期，
 *     页面跟实际对不上（`release_board → dsh-release-board` 就是这么烂掉的）。
 *     自己再扫一遍 profile 的 patch 层，等于造出**第二份真相** ——
 *     两边迟早对不上，而且没人知道该信哪个。
 *     现在「开没开」只有一个出处：宿主自己说的。
 *
 * 口径细节：
 *   - `enabled === false` → **不显示**。关掉的插件属于「不存在」，不是「有但没工具」，
 *     所以它也**不计入**页面上「0 工具已隐藏 N 个」那个数字。
 *   - `enabled` 缺失 / 不是 false → 当成启用。老宿主没这个字段时宁可多显示，
 *     也不能凭空把用户的包藏起来（宁可漏藏，不可错藏）。
 *
 * @param {unknown[]} entries 宿主清单条目
 * @returns {{enabled: string[], disabled: string[]}} 启用中的包名 / 被关掉的包名
 */
export function selectEnabledPackages(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const enabled = [];
  const disabled = [];
  const seen = new Set();
  for (const entry of list) {
    // moduleName 是包名（与 lib/packages.js 的归属口径同名空间）；拿不到才退 entryId。
    const id = String(entry?.moduleName || entry?.entryId || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (entry?.enabled === false) disabled.push(id);
    else enabled.push(id);
  }
  return { enabled, disabled };
}

/**
 * 取宿主实时插件清单（= 本机实际装了、并且**当前启用**的插件包）。
 *
 * 为什么用它（2026-12-01）：
 *   包的权威答案是宿主，不是本插件。宿主的客户端通道叫 pluginInventory，
 *   官方内置的「插件」设置页就是这么用的：
 *     const result = await ctx.remote.pluginInventory.list()
 *     if (!result.ok) throw new Error('pluginInventory.list failed: ...')
 *     return result.value
 *   result.value 是 PluginInventorySnapshot，条目在 .entries 里；每条有
 *   entryId / moduleName / meta?(title/description/icon) / enabled / fiberPhase / diagnostic?。
 *   宿主以后加字段是常事（官方自己就加过 agentPresets），所以这里**两种形状都认**：
 *   直接给数组、或给 { entries: [...] }。
 *
 * ★ 启停状态**直接用宿主的 enabled 字段**（见 selectEnabledPackages 的说明），
 *   本插件不去扫 profile 的 patch 层自己判断 —— 那样会造出第二份真相。
 *
 * ★ 拿不到就返回 null —— 调用方据此降级回那 6 条兜底，**绝不白屏**。
 *   任何异常都吞掉（宿主连不上、remote 没注入、返回形状不认识），设置页不该因此挂掉。
 *
 * @param {object} ctx 客户端 ctx（需要 ctx.remote.pluginInventory）
 * @returns {Promise<string[]|null>} 启用中的包名数组；拿不到返回 null；
 *   宿主说「全都关着」时返回空数组（= 真的一个都没有，不是拿不到）
 */
export async function fetchInventoryPackages(ctx) {
  try {
    const api = ctx?.remote?.pluginInventory;
    if (!api || typeof api.list !== 'function') return null;
    const result = await api.list();
    if (!result || result.ok !== true) return null;
    const value = result.value;
    const raw = Array.isArray(value)
      ? value
      : (Array.isArray(value?.entries) ? value.entries : null);
    if (!raw) return null;
    // 宿主说「一个包都没有」：当拿不到处理，退回兜底，避免页面空得莫名其妙。
    if (raw.length === 0) return null;
    // 只留启用中的；关掉的不进列表。
    const { enabled } = selectEnabledPackages(raw);
    return enabled;
  } catch (error) {
    return null;
  }
}

/* ───────────────── 实时归属表：页面打开那一刻向宿主要（2026-12-04 task-9） ───────────────── */

/**
 * 页面这一轮用的是**哪一份**归属表。
 *
 * ★ 为什么要有这个（2026-12-04 task-9）：
 *   浏览器半侧原来只认**构建期**烘进产物的那份（构建脚本读的是**构建那台机器**的磁盘）。
 *   于是同一份产物装到托管实例上，页面显示的还是另一台机器的名单 ——
 *   实测：WSL 实例的真表 74 个工具，页面显示 191 个（189 烘进去的 + 2 个元工具）。
 *   ⇒ 现在页面打开时向宿主**现问**一次；问到了就用实时的，问不到就留在烘进去的那份。
 *
 * 'baked' = 用的是构建期烘进去那份（降级）；'live' = 用的是宿主此刻那份（实时）。
 * @type {'baked' | 'live'}
 */
let OWNERSHIP_SOURCE = 'baked';

/** 这一轮用的是实时表还是烘进去那份（自检与排查用）。 */
export function getOwnershipSource() {
  return OWNERSHIP_SOURCE;
}

/**
 * 实时归属数据**真的到过没有**（模块级）。
 *
 * ★ 为什么不能靠「槽位里有没有数据」判断（2026-12-05 task-33）：
 *   产物里烘的是**空骨架**（__DT_OWNERSHIP__ 的运行时字段一律留空，见
 *   scripts/build-settings-client.mjs 的文件头注释）；宿主真的没有工具时表也是空的。
 *   两者「看着像空」⇒ 靠判空**分不开**。
 *   ⇒ 只能靠**来源**分：这份数据是不是从宿主现问来的。
 *   所以这里记的不是「有没有数据」，而是「有没有成功装进来过」。
 *
 * ★ 这个标记**住在 lib/packages.js**（getRuntimeOwnershipLiveState()），不在本页 ——
 *   只有 applyLiveOwnership() 能点亮它（那是页面挂载后
 *   loadLiveRows → fetchLiveOwnership 走通之后唯一会调的地方）；
 *   **任何**别的写入（宿主重算 / 宿主扫描 / setRuntimeOwnership(null) 降级）
 *   都会把它作废 ⇒ 下面那道闸会重新判成「没到」（见 liveOwnershipGuard）。
 *
 * ★ 为什么不住在本页（2026-12-05 task-34）：
 *   宿主在 lib/index.js 里那两处**直接**调 packages.js 的 setRuntimeOwnership，
 *   标记放在本页就绕得过去 ⇒ 实时数据到过、后来宿主又换了一份时标记还亮着
 *   ⇒ 保存闸误判放行 ⇒ 写进去的勾选跟真实工具表对不上。
 */

/**
 * 保存前的闸：实时归属数据到了没有。
 *
 * ★ 这道闸堵的是 2026-12-05 的真事故：
 *   产物里的空骨架让首帧把「哪些工具该显示成已勾选」判错 →
 *   用户点保存 → 页面把「此刻显示为勾选的」原样写回配置 →
 *   residentTools 从 1 条变成 66 条（多出 65 条用户没勾过的）。
 *   根因不是「某一行算错了」，而是**保存时没有确认页面上显示的东西是真的**。
 *
 * ★ 判定口径 = **来源**，不是「表是不是空」：
 *   「产物里的空骨架」与「宿主真的没有工具」都可能是空的 ⇒ 判空会误判。
 *
 * @param {object} [copy] 文案（页面传的是中英合并那份；不给就用中文常量）
 * @returns {{ok: boolean, reason: string}} ok=false 时 reason 说清为什么不给存
 */
export function liveOwnershipGuard(copy = PAGE_COPY) {
  const text = copy && typeof copy === 'object' ? copy : PAGE_COPY;
  const state = getRuntimeOwnershipLiveState();
  // ① 实时数据**从来没到过** ⇒ 不许存。
  if (state === 'never') {
    return {
      ok: false,
      reason: text.liveDataPending || PAGE_COPY.liveDataPending,
    };
  }
  // ② 槽位被降级清空了（setRuntimeOwnership(null)）⇒ 实时数据已经不在了 ⇒ 一样不许存。
  const runtime = getRuntimeOwnership();
  if (!runtime || typeof runtime !== 'object') {
    return {
      ok: false,
      reason: text.liveDataDegraded || PAGE_COPY.liveDataDegraded,
    };
  }
  // ③ ★ 实时数据到过，但**后来被换成了另一份**（宿主重算 / 宿主扫描，
  //   见 lib/index.js 那两处直接调 setRuntimeOwnership 的地方）⇒
  //   页面按旧表画的勾选跟槽位里的新表对不上 ⇒ 不许存。
  if (state !== 'live') {
    return {
      ok: false,
      reason: text.liveDataReplaced || PAGE_COPY.liveDataReplaced,
    };
  }
  return { ok: true, reason: '' };
}

/**
 * 把宿主回传的归属表整理成页面用的形状（缺什么补什么）。
 *
 * @param {object|null|undefined} raw
 * @returns {{degraded: boolean, tools: object, hostPackageTools: object, hostToolNames: string[], verdicts: object}}
 */
export function normalizeOwnership(raw) {
  const empty = {
    degraded: true, tools: {}, hostPackageTools: {}, hostToolNames: [], verdicts: {},
  };
  if (!raw || typeof raw !== 'object') return empty;
  return {
    degraded: raw.degraded === true,
    tools: raw.tools && typeof raw.tools === 'object' ? raw.tools : {},
    hostPackageTools: raw.hostPackageTools && typeof raw.hostPackageTools === 'object'
      ? raw.hostPackageTools : {},
    hostToolNames: Array.isArray(raw.hostToolNames)
      ? raw.hostToolNames.filter((n) => typeof n === 'string' && n.trim())
      : [],
    verdicts: raw.verdicts && typeof raw.verdicts === 'object' ? raw.verdicts : {},
  };
}

/**
 * 向宿主要「此刻」的归属表（GET 同一个设置路由 —— 不新增第二条路由）。
 *
 * ★ 拿不到就返回 null，**绝不抛错、绝不弹窗**：
 *   连不上（fetch 抛错）/ 404 / 响应不是 JSON / body.ok 不是 true /
 *   表是空的 —— 五种都算「没拿到」⇒ 调用方保持构建期烘进去那份，页面照常显示。
 *
 * @param {{fetch?: Function, route?: string}} [options] 自检注入 fetch 替身用
 * @returns {Promise<{degraded: boolean, tools: object, hostPackageTools: object, hostToolNames: string[], verdicts: object}|null>}
 */
export async function fetchLiveOwnership(options = {}) {
  const route = typeof options.route === 'string' && options.route !== ''
    ? options.route
    : SETTINGS_ROUTE_PATH;
  const fetchImpl = typeof options.fetch === 'function'
    ? options.fetch
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchImpl) return null;
  let response;
  try {
    response = await fetchImpl(route, { method: 'GET', headers: { accept: 'application/json' } });
  } catch {
    return null;
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!body || typeof body !== 'object' || body.ok !== true) return null;
  // ★★ 2026-12-06（task-67）：宿主**此刻生效**的那份配置（= 判定层用的同一份）。
  //   页面显示的勾必须由它算出来 —— 客户端表单快照是「另存的一份」，
  //   插件写回配置之后它可能还是旧的 ⇒ 页面与判定层会各说各话。
  //   ★ 这一份**不是落盘快照**：它就是宿主进程里的 runtime.config（normalizeConfig 的产物），
  //   宿主每次因 volatile 字段变化重新装载插件时都会刷新它。
  setHostResidentConfig(body.value);
  // ★ 宿主给的「可被收」名单 —— 🟡「收不掉」那一类的**唯一**判据。
  //   宿主那条 GET 路由**目前还没挂**这个字段（接线在 lib/settings-route.js，
  //   不在本单写区）⇒ 拿不到就置 null（判不出来 ⇒ 一个都不标，绝不把整页灰掉）。
  setHostRestrictableNames(Array.isArray(body.restrictableNames) ? body.restrictableNames : null);
  if (!body.ownership || typeof body.ownership !== 'object') return null;
  const payload = normalizeOwnership(body.ownership);
  // ★ 空表**不算**「拿到了」：宿主还没算好归属 ⇒ 保持构建期那份，
  //   别把页面清成空白（宁可显示旧的，也不要白屏）。
  if (payload.hostToolNames.length === 0 && Object.keys(payload.tools).length === 0) return null;
  return payload;
}

/**
 * 把实时归属表装进模块级槽位（页面的名单、归属、勾选判定都读那个槽位）。
 *
 * @param {object|null|undefined} payload
 * @returns {boolean} 装上了就是 true
 */
export function applyLiveOwnership(payload) {
  if (!payload || typeof payload !== 'object') return false;
  // ★ 走**实时**那条专用入口 —— 只有它能把「实时数据到过」点亮；
  //   通用入口 setRuntimeOwnership 会把标记作废（那份数据不是现问宿主来的）。
  setLiveRuntimeOwnership(normalizeOwnership(payload));
  OWNERSHIP_SOURCE = 'live';
  return true;
}

/**
 * 用宿主实时清单 + 实时归属表重建页面行。
 *
 * ★ 拿不到就返回 null（调用方保留兜底行）。
 *
 * @param {object} ctx
 * @param {unknown} usage usage-raw.json 的内容（或 { merged }）
 * @param {object} [verdicts] 包判定表（不给就取槽位里那份）
 * @param {{fetch?: Function, route?: string}} [options] 自检注入 fetch 替身用
 * @returns {Promise<{packages: object[], tools: object[], hasStats: boolean}|null>}
 */
export async function loadLiveRows(ctx, usage, verdicts, options = {}) {
  // ① 先向宿主要**此刻**的归属表（工具名单 + 工具→包）。
  //   问到了就把槽位换成实时的；问不到就**什么都不动** ——
  //   槽位里那份（构建期烘进去的）继续生效，页面照常显示（降级路径）。
  const live = await fetchLiveOwnership(options);
  if (live) applyLiveOwnership(live);
  // ② 再要实时插件清单（包列表）。
  const ids = await fetchInventoryPackages(ctx);
  // 两样都没拿到 ⇒ 返回 null，调用方保留兜底行（页面不白屏）。
  if (!ids && !live) return null;
  // ★ 实时表与判定表**必须成套用**（2026-12-04 task-9）：
  //   tools 与 verdicts 是宿主**一起**算出来的 —— 混着用
  //   （实时 tools + 构建期 verdicts）会凭空造出一堆「归属异常」。
  const effectiveVerdicts = live ? live.verdicts : verdicts;
  // 清单拿不到（ids 为 null）时走 buildRows 的包兜底，但工具名单用实时的。
  return buildRows(usage, ids, effectiveVerdicts);
}

/**
 * 包存在性判据：这个「归属指向的包」在这台机器上到底算不算存在。
 *
 * ★ 2026-12-01 修（task-52）：以前只有**一档**判据 ——
 *   「包名不在宿主清单里 ⇒ 归属异常」。这**过严**，把三种完全不同的状态混成了一种：
 *     - 'owner'   扫到了，正在跑            —— 包在宿主树里
 *     - 'absent'  装了，但没接进宿主树       —— 包**存在**，只是没在宿主树里
 *     - 'unknown' 扫描器读不动它的入口       —— 包**可能存在**，说不清
 *   'absent' / 'unknown' 都被算成「包不存在」，
 *   于是 ops_bash 这类工具被标成「归属异常：ops_bash → dsh-ops」——
 *   而 dsh-ops 明明装着、声明着、正在跑（只是它的入口有 40 多条 exports，扫描器读不动）。
 *
 * 现在按四档判：
 *   ① 归属为 null（压根没归属）              → 'standalone'（独立工具）
 *   ② 包在宿主清单里                          → 'package'
 *   ③ 包不在宿主清单里，但 verdicts 里有它     → 'package'（并给它补一行包行）
 *   ④ 包不在宿主清单里，verdicts 里压根没它   → 'anomaly'（**这才**是归属异常）
 *
 * ★ 没有 verdicts 时（浏览器半侧拿不到运行时扫描结果）按老口径记为「归属异常」：
 *   没有扫描结果就没有「这个包装着」的证据，只有清单这一个来源 ——
 *   清单里没有 ⇒ 记为异常。**这不是最终口径**：宿主侧启动时算好的 verdicts
 *   会被带进设置页（见 createClientModule 的 deps.verdicts），那才是权威来源。
 *
 * @param {string|null} pkg 归属指向的包名
 * @param {{inInventory?: boolean, verdicts?: Record<string,string>|null}} ctx
 * @returns {'package'|'anomaly'|'standalone'}
 */
export function classifyOwnership(pkg, ctx = {}) {
  const name = typeof pkg === 'string' ? pkg.trim() : '';
  if (!name) return 'standalone';
  if (ctx.inInventory === true) return 'package';
  // ★ **宿主自带包**（@deepseek-ai/dsh-tool-* 这一族）：它们在**宿主的 app.asar** 里，
  //   是真包（证据 = runtimeOwnership.hostPackageTools，读的是磁盘上的真实注册）。
  //   它们不在 profile 的清单里，也不在 verdicts 里（verdicts 只覆盖 profile 的包）——
  //   但「不在清单」≠「不存在」。少了这一档，web_fetch / todo_write / job_output 这些
  //   就会被冤枉成「归属到了不存在的包」（用户 2026-12-02 报的 14 条异常）。
  if (ctx.hostPackages && typeof ctx.hostPackages.has === 'function' && ctx.hostPackages.has(name)) {
    return 'package';
  }
  // ★ **dsh-host**：这是**我们自己造的兜底名**（工具确实在宿主工具表里，
  //   但算不出它属于宿主哪个具体包）。它不是真包名 —— 但它也**不是归属异常**：
  //   异常的意思是「映射指向了一个不存在的包」，而 dsh-host 是「宿主内置」这一类。
  //   ★ 绝不许为了让异常清零就把工具塞进某个真包 —— 那是造假。
  if (name === HOST_OWNED_PACKAGE) return 'package';
  const verdicts = ctx.verdicts;
  if (verdicts && typeof verdicts === 'object') {
    // verdicts 里**有**这个键 ⇒ 这个包装在本机上（owner / absent / unknown 都算）
    return Object.prototype.hasOwnProperty.call(verdicts, name) ? 'package' : 'anomaly';
  }
  // 没有 verdicts ⇒ 没有「装着的证据」，只有宿主清单这一个来源（老口径）
  return 'anomaly';
}

/**
 * 取出「宿主自带包」的包名集合（@deepseek-ai/dsh-tool-* 这一族）。
 *
 * 来源：runtimeOwnership.hostPackageTools（工具 → 宿主包名）的**值集合**。
 * 取不到 ⇒ null（= 没有证据，按「不指控」处理）。
 *
 * @returns {Set<string>|null}
 */
export function resolveHostPackages() {
  const rt = typeof getRuntimeOwnership === 'function' ? getRuntimeOwnership() : null;
  if (!rt || !rt.hostPackageTools || typeof rt.hostPackageTools !== 'object') return null;
  const names = new Set();
  for (const v of Object.values(rt.hostPackageTools)) {
    if (typeof v === 'string' && v) names.add(v);
  }
  return names.size > 0 ? names : null;
}

/**
 * 取运行时扫描的 verdicts（包名 → 'owner' | 'absent' | 'unknown'）。
 *
 * 来源优先级：① 调用方显式给的 ② packages.js 的模块级槽位（宿主侧启动时算好的那份）
 * ③ 都拿不到 → null（= 没有证据，按「不指控」处理）。
 *
 * @param {Record<string,string>|null|undefined} verdicts
 * @returns {Record<string,string>|null}
 */
export function resolveVerdicts(verdicts) {
  if (verdicts && typeof verdicts === 'object') return verdicts;
  const rt = typeof getRuntimeOwnership === 'function' ? getRuntimeOwnership() : null;
  if (rt && typeof rt === 'object' && rt.verdicts && typeof rt.verdicts === 'object') {
    return rt.verdicts;
  }
  return null;
}

/**
 * 构造页面要显示的行：插件包 + 独立工具，混在一个列表里。
 *
 * 行形状：
 *   { kind: 'package' | 'tool', id, title, sub, tools: string[], calls, locked, anomaly? }
 *
 * - 插件包行：中文名（title）+ 原始包名（sub）+ 工具数 + 调用量（包内工具合计）。
 * - 独立工具行：工具名（title）+ 「独立工具」标记 + 调用量。
 * - 归属异常行（anomalies）：工具名 + 它指向的那个**不存在的**包名 + 调用量。
 * - locked：本插件自己（LOCKED_PACKAGES），勾选框禁用、永远选中。
 *
 * ★ 页面**只分两类**：插件包 / 独立工具（用户 2026-12-01 拍板）。
 *   原来的「官方 / 非官方」徽标**已删**：官方插件大多打包在宿主的 app.asar 里，
 *   不在 profile 的 node_modules，**设置页根本扫不到** —— 那一列全是「非官方」，
 *   不但没用，还会让人误以为「官方插件都丢了」。
 *
 * ★ 「独立工具」是**差集**算出来的，不是「查不到归属就算独立」（用户 2026-12-01 拍板）：
 *   三段式分类 —— ① 有归属、且那个包装着 → 归给这个包
 *                 ② 有归属、但那个包**真的不存在** → **归属异常**（单独一栏，不是独立工具）
 *                 ③ 根本没有归属           → 独立工具
 *   独立工具 = 全量 − ① − ②。
 *   ★★ 「包装着」不等于「在宿主清单里」（2026-12-01 修，task-52）：
 *      判据见 classifyOwnership —— 'absent'（装了没接进宿主树）与 'unknown'（扫描器读不动）
 *      都说明**包装着**，只有 verdicts 里压根没这个键才算「不存在」。
 *   ★★ 这条硬校验**真的在代码里算**（不是只写在注释里）：见返回值的 balance。
 *      不平时 balance.ok === false，页面会显一行红字说明差几个 ——
 *      以后映射再坏，**页面自己会说话**，不用人去对账。
 *
 * ★ 工具名单从哪来（2026-12-04 task-8）：**宿主实时全量工具表**。
 *   以前用的是 usage（历史调用记录，扫于 11-30）当名单 ⇒ 页面上会出现
 *   **已删掉**的工具，而**真存在但窗口期没调用过**的工具反而不显示。
 *   现在名单 = runtimeOwnership.hostToolNames（宿主每轮探一次工具表，
 *   签名变了就重算并落盘）+ 本插件自己的元工具（SELF_META_TOOLS）。
 *   usage **只用来显示调用次数**，不再决定「这一行在不在」。
 *
 * 包列表的来源（2026-12-01 改）：
 *   - 有 inventory（宿主实时清单）→ **以它为准**，本机装了多少包就列多少个；
 *   - 没有 inventory（remote 不可用 / 报错）→ 退回 PACKAGE_INFO 那 6 条兜底，页面不白屏。
 *   PACKAGE_INFO 现在的角色降级成**纯中文名补充表**：
 *   认识的包显示中文名，不认识的**如实显示包名本身**（describePackage 对未登记包返回 null）。
 *
 * @param {unknown} usage usage-raw.json 的内容（或 { merged }）—— **只用来显示调用次数**
 * @param {string[]} [inventory] 宿主实时清单的包名数组（不给 = 用兜底）
 * @param {Record<string,string>} [verdicts] 运行时扫描的包判定表（包名 → owner/absent/unknown）；
 *   不给就取 packages.js 里模块级槽位的那份；两处都没有 = 没有证据（不报归属异常）
 * @returns {{packages: object[], tools: object[], anomalies: object[], groups: object[], hasStats: boolean, balance: object}}
 */
/**
 * @param {object} usage 调用统计（{ merged }）
 * @param {string[]|undefined} inventory 宿主插件清单
 * @param {object} verdicts 包名 → verdict
 */
export function buildRows(usage, inventory, verdicts) {
  const merged = normalizeUsage(usage);
  const hasStats = merged !== null;

  // 包行的 id 集合：**有**实时清单就以它为准（拿不到时 inventory 是 undefined）；
  // 只有「压根没给清单」才退回 PACKAGE_INFO 那 6 条兜底。
  // ★ 区分 undefined 与 []：inventory === [] 是宿主说「所有插件都关着」，
  //   这时页面只留本插件自己（LOCKED_PACKAGES）那一行 —— **不是**退回 6 条兜底
  //   （那 6 条里有 3 个是本机根本没装的占位包名，露出来只会误导人）。
  const hasInventory = Array.isArray(inventory);
  const liveIds = hasInventory
    ? inventory.filter((id) => typeof id === 'string' && id.trim())
    : [];
  const packageIds = hasInventory
    ? [...new Set([...liveIds, ...LOCKED_PACKAGES])]
    : Object.keys(PACKAGE_INFO);
  const rowIdSet = new Set(packageIds);

  // ★ verdicts（包名 → 'owner' | 'absent' | 'unknown'）：运行时扫描给每个包装的那一档判定。
  //   它回答的是「这个包装在这台机器上吗」——
  //   'owner'（扫到了，正在跑）/ 'absent'（装了但没接进宿主树）/ 'unknown'（扫不动，说不清）
  //   **三种都说明包装着**，只有「压根没有这个键」才说明它真的不存在。
  //   拿不到（浏览器半侧没有运行时扫描结果）时是 null = **没有证据**。
  const verdictMap = resolveVerdicts(verdicts);
  // ★ 宿主自带包（@deepseek-ai/dsh-tool-*）—— 它们的「存在性证据」在另一处
  //   （runtimeOwnership.hostPackageTools），不在 verdicts 里。拿不到就不指控。
  const hostPackages = resolveHostPackages();

  /** @type {Map<string, {name: string, calls: number, tools: string[]}>} */
  const byPackage = new Map();
  /** @type {Map<string, string>} 工具 → 它指向的、**确实不存在**的包名（归属异常） */
  const anomalies = new Map();
  /** @type {Map<string, number>} */
  const standalone = new Map();

  // ★★★ 名单从哪来（2026-12-04 task-8）：**宿主实时全量工具表** ★★★
  //   以前这里用的是 usage（历史调用记录，扫于 11-30）⇒ 页面上会出现
  //   **已经删掉**的工具（tool_visibility_search / tool_visibility_status），
  //   而**真存在但窗口期一次都没调用过**的工具反而不显示。
  //   现在名单来自宿主实时工具表（runtimeOwnership.hostToolNames）——
  //   宿主每轮探一次工具表，签名变了就重算并落盘（lib/index.js 的 refreshOwnerFromLiveTable），
  //   所以用户开关插件后，下一轮对话页面上的名单就跟着变。
  //   ★ 历史调用次数（usage）**只用来显示次数**，不再决定「这一行在不在」。
  //
  //   拿不到实时表时（宿主还没扫 / 降级 / 自检用的假数据）⇒ 退回老口径
  //   （usage 的键 ∪ 运行时归属表里的工具），页面不白屏。
  const rtAll = typeof getRuntimeOwnership === 'function' ? getRuntimeOwnership() : null;
  const rtTools = rtAll?.tools && typeof rtAll.tools === 'object' ? rtAll.tools : null;
  const hostNames = Array.isArray(rtAll?.hostToolNames)
    ? rtAll.hostToolNames.filter((name) => typeof name === 'string' && name.trim())
    : [];
  const liveMode = hostNames.length > 0;
  /** @type {string[]} 这一页认识的全部工具名（= 分组的输入） */
  const universe = liveMode
    // ★ 实时口径：宿主工具表 + **本插件自己的元工具**（tool_visibility_*）。
    //   元工具由本插件自己注册，宿主工具表里可能没有它们（插件还没装载时扫的表），
    //   但它们**永远在场** —— 少了它们，这一组就没了，自救通路也就没了。
    ? [...new Set([...hostNames, ...SELF_META_TOOLS])]
    : [...new Set([...Object.keys(merged || {}), ...Object.keys(rtTools || {})])];

  // ★★★ 分档（2026-12-01 改；存在性判据同日再修；名单口径 2026-12-04 再改）★★★
  //   以前这里是两分支：有归属且包在清单里 → 归给包；**其余全扔进独立工具**。
  //   那把「真的不属于任何包」和「归属查到了、但指向一个不存在的包」混成了一件事 ——
  //   目标插件就是这样掉进「独立工具」里的（归属指向虚构包名 dsh-tool-goal）。
  //   现在分三档：① 包内 ② 归属异常 ③ 独立工具。
  //   归属只算**一次**（算两遍万一不一致，三档之间就会互相漏）。
  /** @type {Map<string, string|null>} 工具 → 归属包名（null = 没有任何归属） */
  const owner = new Map();
  for (const tool of universe) {
    // ★ 运行时归属优先（2026-12-04，用户报障「设置页显示 0 个工具」的第 4 层根因）：
    //   静态 packageOf 只认写死在源码里的工具名，**认不出运行时拼名的 ops_***，
    //   对它们一律返回 null ⇒ 18 个正确归属在这一步被丢掉 ⇒ 包行显示 0 个工具。
    //   runtimeOwnership.tools 是运行时真算出来的「工具 → 包」，认得这些工具，优先用它。
    const fromRuntime = rtTools ? rtTools[tool] : null;
    owner.set(tool, fromRuntime || packageOf(tool));
  }
  // ★ 三档分类按**名单**走（不是按调用记录走）：
  //   名单里的每个工具都要有归宿 —— 包内 / 归属异常 / 独立工具，三者互不重叠。
  //   调用次数只是挂在行上的一个数，没有调用过就是 0。
  for (const tool of universe) {
    const pkg = owner.get(tool);
    const calls = merged ? (merged[tool] || 0) : 0;
    if (!pkg) {
      // ③ 完全没有归属 → 独立工具
      //   （用户 2026-12-01 原话：「独立工具应该是统计后，然后再对比前两者，
      //     然后去掉包里面包含的，剩下才是独立的吧」）
      standalone.set(tool, calls);
      continue;
    }
    // ★ 存在性判据（见 classifyOwnership）：清单里没有**不等于**包不存在。
    //   'absent' / 'unknown' 的包是装着的，只是没在宿主清单里（dsh-ops 就是这种）——
    //   以前一律算「归属异常」，于是 ops_bash 这类工具被冤枉成「指向了不存在的包」。
    const kind = classifyOwnership(pkg, { inInventory: rowIdSet.has(pkg), verdicts: verdictMap, hostPackages });
    if (kind === 'package') {
      // ① 有归属、且那个包装着 → 归给这个包
      const bucket = byPackage.get(pkg) || { name: pkg, calls: 0, tools: [] };
      bucket.calls += calls;
      bucket.tools.push(tool);
      byPackage.set(pkg, bucket);
    } else {
      // ② 有归属、但那个包**真的不存在**（verdicts 里压根没这个键）→ 归属异常
      anomalies.set(tool, pkg);
    }
  }

  // ★ **补包行**（task-52）：宿主清单里没有、但**确有工具指向**的包，也要给它一行 ——
  //   否则它的工具既不在「包内」也不在「独立工具」，平衡校验就断了。
  //   只补这些 —— **不**把 verdicts 里那几百个没工具的包全塞进来
  //   （那会炸出一堆没有工具、勾了也没用的空包）。
  const extraPackageIds = [...byPackage.keys()]
    .filter((id) => !rowIdSet.has(id))
    .sort();
  const allPackageIds = [...packageIds, ...extraPackageIds];

  const packages = allPackageIds.map((id) => {
    const info = describePackage(id);
    const bucket = byPackage.get(id);
    return {
      kind: 'package',
      id,
      title: info ? info.zh : id,
      sub: id,
      tools: bucket ? [...bucket.tools].sort() : [],
      // ★ 「工具数读不到」= 这个包的入口扫描器读不动（verdict='unknown'），
      //   所以我们**数不出**它有几个工具 —— 这跟「它真的没有工具」是两回事。
      //   界面上不许拿「0 个工具」冒充答案（dsh-ops 就是这一类）。
      toolsUnknown: !bucket && !!verdictMap && verdictMap[id] === 'unknown',
      calls: bucket ? bucket.calls : 0,
      locked: LOCKED_PACKAGES.includes(id),
      // ★ verdict：这个包装在本机的哪一档（owner / absent / unknown）；拿不到就是 null。
      //   extra：这个包不在宿主清单里（但确有工具指向它）。
      verdict: verdictMap ? (verdictMap[id] || null) : null,
      extra: !rowIdSet.has(id),
    };
  });

  const tools = [...standalone.entries()]
    .map(([id, calls]) => ({
      kind: 'tool',
      id,
      title: id,
      sub: '',
      tools: [id],
      calls,
      locked: false,
    }))
    .sort((a, b) => b.calls - a.calls || a.id.localeCompare(b.id));

  // 归属异常行：**不混进独立工具**（那是两件事）。单独一栏，空了整栏不显示。
  //   行本身保留可勾选 —— 这些工具照常能用，用户仍能单独让它们常驻。
  const anomalyRows = [...anomalies.entries()]
    .map(([id, pkg]) => ({
      kind: 'tool',
      id,
      title: id,
      sub: pkg,
      anomaly: pkg,
      tools: [id],
      calls: merged ? (merged[id] || 0) : 0,
      locked: false,
    }))
    .sort((a, b) => b.calls - a.calls || a.id.localeCompare(b.id));

  // ★★★ 硬校验（不是只写在注释里 —— 这里**真的在算**）★★★
  //   包内工具数 + 归属异常工具数 + 独立工具数 **必须等于** 全量工具数。
  //   不平时 balance.ok === false，页面会显一行红字说明差几个。
  //   为什么要有这条：以后归属映射再坏（装新插件、关旧插件、改名），
  //   页面**自己会说话**，不用人去对账，也不会静悄悄地把工具算丢。
  // ★ 分母是**名单长度**（2026-12-04 task-8）：实时口径下「全量工具数」=
  //   宿主工具表说有多少就有多少 —— 不是「窗口期调用过多少」。
  //   历史调用次数只用来算 usedTools（窗口期真的被调过几个）。
  const usedTools = universe.reduce(
    (n, tool) => n + (merged && Number(merged[tool]) > 0 ? 1 : 0), 0);
  const inPackageTools = packages.reduce((n, row) => n + (row.tools ? row.tools.length : 0), 0);
  const anomalyTools = anomalyRows.length;
  const standaloneTools = tools.length;
  // 「名单里有、但窗口期没调用过」= 名单长度 − 真的被调过的个数
  const declaredNotUsed = Math.max(0, universe.length - usedTools);
  const totalTools = universe.length;
  const sum = inPackageTools + anomalyTools + standaloneTools;
  const balance = {
    totalTools,
    usedTools,
    declaredNotUsed,
    inPackageTools,
    anomalyTools,
    standaloneTools,
    sum,
    diff: totalTools - sum,
    ok: totalTools === sum,
  };

  // ★ 每个工具的调用次数（组行要显示「这一组一共被调了多少次」）。
  const toolCalls = Object.create(null);
  for (const [tool, calls] of Object.entries(merged || {})) toolCalls[tool] = calls;

  // ★ 每个工具归哪个包（页面判定「是不是常驻」要用 —— 与 lib/packages.js 的 isResident 同一口径）。
  const toolOwners = Object.create(null);
  for (const [tool, pkg] of owner) toolOwners[tool] = pkg;
  {
    // 「声明了但窗口期没用过」的那些也要记上（它们同样出现在页面上）。
    const rtTools = typeof getRuntimeOwnership === 'function'
      ? (getRuntimeOwnership()?.tools || null)
      : null;
    if (rtTools) {
      for (const [tool, pkgName] of Object.entries(rtTools)) {
        if (toolOwners[tool] === undefined) toolOwners[tool] = pkgName || null;
      }
    }
  }

  // ★ 分组行（2026-12-04 task-1）：页面列表的新形态 —— **一行一个能力组**（按工具名前缀），
  //   展开后每个工具一行独立勾选框。分组由 groupToolNames 现算，**不写死组数**。
  const groupSource = { packages, tools, anomalies: anomalyRows, toolCalls, toolOwners };
  const groups = buildGroups(groupSource);

  // ★ 记下这一份行清单：toggleSelection 常常拿不到 rows（预览页那边只传三个参数），
  //   而「全选」要展开成具体名单必须知道当前有哪些行 ⇒ 用最近一次的清单兜底。
  LAST_ROWS = { packages, tools, anomalies: anomalyRows, groups, toolCalls, toolOwners };
  return { packages, tools, anomalies: anomalyRows, groups, hasStats, balance, toolCalls, toolOwners };
}

/**
 * 按关键词筛选行。插件名 / 中文名 / 包内任一工具名 / 独立工具名都命中。
 * 归属异常的行也一起筛（它的 sub 是不存在的那个包名，也能搜到）。
 * @param {{packages: object[], tools: object[], anomalies: object[]}} rows
 * @param {string} query
 */
export function filterRows(rows, query) {
  const kw = String(query || '').trim().toLowerCase();
  const anomalies = rows?.anomalies || [];
  const all = [...(rows?.packages || []), ...(rows?.tools || []), ...anomalies];
  if (!kw) return { packages: rows?.packages || [], tools: rows?.tools || [], anomalies };
  const hit = (row) => {
    if (row.id.toLowerCase().includes(kw)) return true;
    if (row.title.toLowerCase().includes(kw)) return true;
    if (row.sub && row.sub.toLowerCase().includes(kw)) return true;
    return row.tools.some((t) => t.toLowerCase().includes(kw));
  };
  return {
    packages: (rows?.packages || []).filter(hit),
    tools: (rows?.tools || []).filter(hit),
    anomalies: anomalies.filter(hit),
  };
}

/**
 * 隐藏「0 个工具」的包行，并数出到底藏了多少个。
 *
 * 为什么要有这个（2026-12-01，用户看真机设置页提的要求）：
 *   本机装了 247 个插件包，页面上绝大多数显示「0 个工具」。归零有**两种**原因：
 *     1. 这个包真的不提供工具（纯装饰 / 纯数据包）；
 *     2. 这个包的工具存在，但**归属没认出来**（lib/packages.js 的前缀映射
 *        只覆盖一部分包，见 docs/tool-ownership-scan.md）。
 *   两种都藏是已知取舍（用户接受），但**必须让用户在界面上看得出来**，
 *   别以后装了个有工具的包却没出现在列表里、还不知道为什么。
 *
 * ★ 两类例外**不许一起藏掉**（藏了就是功能缺陷）：
 *   1. **常驻名单里已勾选的包** —— 藏了用户就没法取消勾选，那一行永远回不来；
 *   2. **本插件自己**（LOCKED_PACKAGES）—— 它是这一页功能的主体。
 *
 * 「0 个工具」**不等于**「这个包没用」。这里只表示「这一行暂时没归到工具」，
 *   所以页面上的说明文案也不许写成「已过滤无用的包」（见 PAGE_COPY.zeroToolsHiddenNote）。
 *
 * @param {object[]} packages 包行（buildRows 产出的 packages 数组）
 * @param {{packages: string[]}} [selection] 当前勾选（config 的 residentPackages 那一路）
 * @returns {{packages: object[], hidden: number}} 留下的行 + 被藏起来的个数
 */
export function filterEmptyPackages(packages, selection) {
  const list = Array.isArray(packages) ? packages : [];
  const selected = new Set(selection?.packages || []);
  const kept = [];
  let hidden = 0;
  for (const row of list) {
    const toolCount = row?.tools?.length || 0;
    // 例外 2：本插件自己（locked 行，或 id 命中 LOCKED_PACKAGES）。
    const isSelf = row?.locked === true || LOCKED_PACKAGES.includes(row?.id);
    // ★ 例外 3：**工具数读不到**的包（扫描器读不动它的入口 ⇒ verdict='unknown'）。
    //   这不是「它没有工具」，是「我们数不出来」——藏起来就等于告诉用户「这个包没工具」，
    //   那是**编的**。dsh-ops 就是这一类（它的工具在原生载荷里，JS 扫描器读不到）。
    const unknown = row?.toolsUnknown === true;
    // 例外 1：常驻名单里已勾选的包。
    if (toolCount > 0 || isSelf || unknown || selected.has(row?.id)) kept.push(row);
    else hidden += 1;
  }
  return { packages: kept, hidden };
}

/* ───────────────────────── 按前缀分组（设置页的列表形态） ───────────────────────── */

/**
 * 本插件自己的元工具前缀 —— 这批工具**永远常驻**，收掉就没有自救通路了。
 *
 * ★ 为什么按**名字**认，而不是按归属包认：
 *   归属表是**运行时扫描**出来的（lib/tool-ownership.js），插件没开着 / 扫描器读不动它的入口时，
 *   tool_visibility_* 这几个工具**根本没有归属包** ⇒ 按包认会漏掉它们 ⇒ 用户就能把
 *   「把被收起的工具取回来」的唯一通路关掉。名字是稳定的，归属不是。
 */
export const SELF_TOOL_PREFIX = 'tool_visibility_';

/**
 * 本插件自己的元工具名（**永远常驻**，收掉就没有自救通路了）。
 *
 * ★ 为什么要单独留一份（而不是 import lib/index.js 的 META_TOOLS）：
 *   设置页跑在**浏览器半侧**（lib/client.js 是 classic script），
 *   而 lib/index.js 是**宿主侧入口，根本不进产物** ⇒ 浏览器侧拿不到那份常量。
 *   ⇒ 只剩两条路：① 写第二份（就是这里）；② 把 META_TOOLS 挪进 lib/packages.js
 *      （那份**两侧都进产物**），lib/index.js 改成从那儿 import —— 两份副本就合并成一份。
 *   ②要改 lib/packages.js + lib/index.js，**不在那张单的写区里** ⇒ 先做①，并留**漂移哨兵**（见下）。
 *
 * ★ 为什么要把它们放进「这一页认识的工具名单」：
 *   实时名单来自宿主工具表（hostToolNames），而宿主工具表是**插件装载前**探的 ——
 *   本插件自己的元工具那时还没注册，**可能不在表里**。
 *   但它们**永远在场**（本插件自己注册），少了它们这一组就没了 ⇒ 显式补进来。
 *
 * @type {readonly string[]}
 */
export const SELF_META_TOOLS = Object.freeze(['tool_visibility_list', 'tool_visibility_invoke']);

/**
 * 按工具名前缀分组（**规则与 lib/index.js:1191 的 groupToolNames 完全一致**）。
 *
 * ★★ 为什么这里是**一份副本**而不是 import 过去（2026-12-04，task-1）：
 *   设置页跑在**浏览器半侧**（lib/client.js 是 classic script）。
 *   那个产物由 scripts/build-settings-client.mjs 拼三份源码而成：
 *     lib/official-bundles.js + lib/packages.js + lib/settings-page.js
 *   构建脚本会把 **import 语句整段剥掉**（浏览器半侧没有 ESM 加载器），
 *   而 **lib/index.js 是宿主侧入口，根本不进产物** ⇒ 浏览器半侧拿不到那份函数。
 *   ⇒ 只剩两条路：① 写第二份（就是这里）；② 把 groupToolNames 挪进 lib/packages.js
 *      （那份**两侧都进产物**），lib/index.js 改成从那儿 import —— 两份副本就合并成一份。
 *   ②要改 lib/packages.js + lib/index.js，**不在那张单的写区里** ⇒ 先做①，并留**漂移哨兵**（见下）。
 *
 * ★ 漂移哨兵：两份一旦不一致，**当场报错**（不等人来发现）。
 *   只在 Node 下跑（浏览器半侧没有 lib/index.js）⇒ 产物里这段是死代码。
 *
 * 规则（与 lib/index.js:1191 逐字一致）：
 *   · 前缀 = 工具名里第一个下划线之前那段 + 下划线；没有下划线 ⇒ 空前缀。
 *   · **≥2 个工具的前缀才成组**；只有 1 个工具的前缀 ⇒ 进「独立工具」。
 *
 * @param {string[]} toolNames
 * @returns {{groups: Array<{prefix: string, names: string[]}>, solo: string[]}}
 */
export function groupToolNames(toolNames) {
  const byPrefix = new Map();
  for (const raw of Array.isArray(toolNames) ? toolNames : []) {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) continue;
    const cut = name.indexOf('_');
    // cut <= 0 ⇒ 名字里没有下划线（或以下划线开头）⇒ 空前缀。
    const prefix = cut > 0 ? name.slice(0, cut + 1) : '';
    if (!byPrefix.has(prefix)) byPrefix.set(prefix, []);
    byPrefix.get(prefix).push(name);
  }
  const groups = [];
  const solo = [];
  for (const [prefix, names] of byPrefix) {
    names.sort();
    if (names.length >= 2) groups.push({ prefix, names });
    else solo.push(names[0]);
  }
  groups.sort((a, b) => (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0));
  solo.sort();
  return { groups, solo };
}

/* ★ 漂移哨兵（只在 Node 下跑；浏览器半侧没有 lib/index.js ⇒ 这段是死代码）。
   两份 groupToolNames / 两份 META_TOOLS 一旦不一致，当场报错 —— 宁可构建红，也不让页面与能力目录各说各话。 */
if (typeof process !== 'undefined' && process?.versions?.node) {
  import('./index.js').then((mod) => {
    const ref = typeof mod?.groupToolNames === 'function' ? mod.groupToolNames : null;
    if (ref) {
      const sample = ['ops_bash', 'ops_grep', 'web_search', 'todo_write', 'ask_user_question', 'x_y_z'];
      if (JSON.stringify(ref(sample)) !== JSON.stringify(groupToolNames(sample))) {
        console.error('[FAIL] 分组算法与 lib/index.js 的 groupToolNames 不一致 —— 两份副本已漂移。'
          + '修法：把 groupToolNames 挪进 lib/packages.js，让 lib/index.js 与本文件都从那儿 import。');
        process.exitCode = 1;
      }
    }
    // ★ 同一份道理：本插件元工具名单（META_TOOLS）也是两份副本。
    const metaRef = Array.isArray(mod?.META_TOOLS) ? mod.META_TOOLS : null;
    if (metaRef && JSON.stringify(metaRef) !== JSON.stringify(SELF_META_TOOLS)) {
      console.error('[FAIL] 本插件元工具名单与 lib/index.js 的 META_TOOLS 不一致 —— 两份副本已漂移。'
        + '修法：把 META_TOOLS 挪进 lib/packages.js，让 lib/index.js 与本文件都从那儿 import。');
      process.exitCode = 1;
    }
  }).catch(() => {
    console.warn('[dsh-tool-visibility] 漂移哨兵没跑起来：lib/index.js 加载失败（不影响页面）。');
  });
}

/**
 * 这个工具归哪个包（**运行时归属优先** —— 与 buildRows、lib/packages.js 的 isResident 同一口径）。
 *
 * @param {string} name 工具名
 * @param {object} [rows] 页面这一轮的行清单（里面有 buildRows 记下的 toolOwners）
 * @returns {string|null} 包名；没有归属返回 null
 */
export function ownerOfTool(name, rows) {
  const id = String(name || '').trim();
  if (!id) return null;
  const rt = typeof getRuntimeOwnership === 'function'
    ? (getRuntimeOwnership()?.tools || null)
    : null;
  if (rt && rt[id]) return rt[id];
  const stored = rows?.toolOwners;
  if (stored && stored[id]) return stored[id];
  return packageOf(id) || null;
}

/**
 * 这个工具**取消不了**吗（本插件自己的元工具 / 宿主内置的常驻工具 / 锁名单里的工具）。
 *
 * ★ 与 lib/packages.js 的 isResident 一致：归属包在 LOCKED_PACKAGES 里 ⇒ 永远常驻。
 *   本插件自己的 tool_visibility_* 按**名字**钉住（归属表扫不到它们，见 SELF_TOOL_PREFIX）。
 *   ★★ 2026-12-05（task-53）：锁扩成「前缀 + 显式名单」两条规则（见 lib/packages.js 的
 *     isLockedToolName）—— 显式名单里是 ask_user_question。
 *     ⇒ 这一行**必须**与 lib/packages.js 的 isLockedToolName 同口径，
 *       否则页面显示「能勾掉」、宿主那边却收不掉（那正是本单要消灭的病）。
 *
 * @param {string} name 工具名
 * @param {string|null} owner 它的归属包
 * @returns {boolean}
 */
export function isLockedTool(name, owner) {
  const id = String(name || '').trim();
  if (id.startsWith(SELF_TOOL_PREFIX)) return true;
  // ★★ 锁名单（前缀 + 显式名单）—— 唯一出处是 lib/packages.js（两侧共用一份）。
  if (isLockedToolName(id)) return true;
  if (owner && LOCKED_PACKAGES.includes(canonicalPackage(owner))) return true;
  const builtin = HOST_BUILTIN_TOOLS?.[id];
  if (builtin && builtin.alwaysResident) return true;
  return false;
}

/**
 * 锁死的那一行**底下的小字**（说明「为什么灰着」）。
 *
 * ★ 本插件自己的两个元工具**保留自己原来的说明**（groupLockedHint）：
 *   它们的理由是「收了就没有『把工具取回来』的通路」——
 *   与 ask_user_question 的理由（别的功能靠它的调用记录确认用户真的点了同意）**不是一回事**，
 *   混成一句话会让两件不同的事看起来像同一件。
 * ★ 其余锁死的工具（ask_user_question）用 lockedHint（用户 2026-12-05 拍板的 A 版文案）。
 *
 * @param {string} name 工具名
 * @param {object} copy 文案表
 * @returns {string|null} 说明文字；这个工具没被锁 ⇒ null
 */
export function lockedToolNote(name, copy = PAGE_COPY) {
  const id = String(name || '').trim();
  if (!id) return null;
  if (id.startsWith(SELF_TOOL_PREFIX)) return copy.groupLockedHint;
  if (!isLockedToolName(id)) return null;
  return copy.lockedHint;
}

/* ───────────────── 🟡「收不掉」那一类（2026-12-06 单 4） ───────────────── */

/**
 * 宿主给的「可被收」名单 —— **模块级槽位**（页面现问宿主，拿到就存着）。
 *
 * ★ 为什么住在本页：设置页是**浏览器半侧**（lib/client.js 是本页的 classic script 投影），
 *   浏览器拿不到宿主进程里的 ctx —— 能碰到的宿主数据只有两条路：
 *     ① ctx.remote.pluginInventory（只有插件包清单，没有工具）；
 *     ② 本插件自己那条 GET 路由（/dsh-tool-visibility/settings）。
 *   ⇒ 「可被收」那份名单只能由**宿主侧**塞进 ② 的响应里（接线在 lib/settings-route.js，
 *     不在本单写区）—— 本页负责收下它，并用它判定 🟡。
 * ★ null = **还没拿到**（判不出来）⇒ 一个都不标（宁可不标，也不骗人）。
 */
let HOST_RESTRICTABLE_NAMES = null;

/**
 * 这一轮拿到的「可被收」名单（null = 没拿到 / 判不出来）。
 * @returns {string[]|null}
 */
export function getHostRestrictableNames() {
  return HOST_RESTRICTABLE_NAMES;
}

/**
 * 把宿主给的「可被收」名单装进槽位（宿主接线与自检都走这里）。
 *
 * @param {Iterable<string>|null|undefined} names
 * @returns {string[]|null} 装进去的那份（空名单按「没拿到」处理）
 */
export function setHostRestrictableNames(names) {
  if (names === null || names === undefined) {
    HOST_RESTRICTABLE_NAMES = null;
    return null;
  }
  const list = toNameList(names);
  HOST_RESTRICTABLE_NAMES = (list && list.length) ? list : null;
  return HOST_RESTRICTABLE_NAMES;
}

/**
 * 宿主**此刻生效**的那份配置（null = 还没拿到）。
 *
 * ★ 这份就是**判定层用的同一份**（lib/index.js 的 runtime.config = normalizeConfig 的产物）——
 *   宿主的设置路由 GET 把它原样回给浏览器（lib/settings-route.js 的 value）。
 *   页面显示的勾必须由它算出来（见 residentSelection）：
 *   客户端表单快照（props.config）是**另存的一份**，
 *   插件写回配置之后它可能还是旧的 ⇒ 页面显示与判定层会各说各话。
 *
 * @type {object|null}
 */
let HOST_RESIDENT_CONFIG = null;

/**
 * 这一轮拿到的「宿主权威配置」（null = 没拿到）。
 * @returns {object|null}
 */
export function getHostResidentConfig() {
  return HOST_RESIDENT_CONFIG;
}

/**
 * 把宿主给的权威配置装进槽位（宿主路由的 GET 回包 / 自检都走这里）。
 *
 * @param {unknown} value 宿主回的那份配置（只要有那两个键就算数）
 * @returns {object|null} 装进去的那份
 */
export function setHostResidentConfig(value) {
  if (!value || typeof value !== 'object') {
    HOST_RESIDENT_CONFIG = null;
    return null;
  }
  HOST_RESIDENT_CONFIG = value;
  return HOST_RESIDENT_CONFIG;
}

/**
 * 任意可迭代的东西 → 干净的工具名数组（只留非空字符串）。
 *
 * ★ 为什么要这么啰嗦：宿主的 restrictableNames **可能是 Set、可能是数组**
 *   （2026-12-03 在 lib/index.js 踩过：只认 Array 会直接返回空 ⇒ 名单一律为空）。
 *   这里两种都吃，读不到就返回 null（调用方按「判不出来」处理）。
 *
 * @param {any} list
 * @returns {string[]|null} 不是可迭代的 ⇒ null
 */
function toNameList(list) {
  if (list === null || list === undefined) return null;
  if (typeof list !== 'object' && typeof list !== 'function') return null;
  let iterator = null;
  try {
    iterator = list[Symbol.iterator];
  } catch {
    return null;
  }
  if (typeof iterator !== 'function') return null;
  const out = [];
  try {
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) out.push(item);
    }
  } catch {
    return null;
  }
  return out;
}

/**
 * 🟡「收不掉」的那一类：宿主不让收的工具（一直看得见，勾不勾都改不了）。
 *
 * ★ 判据 = **宿主自己那份「可被收」名单**（view(scope).restrictableNames）——
 *   与 lib/index.js 的 computeVisibleSets **同一口径**：全集 − 可被收 = 收不掉。
 * ★ **不写死任何工具名或前缀**：宿主以后多一种「不让收」的工具，页面自动认出来，
 *   代码一个字都不用改（方案 2026-12-06 第二节的铁律）。
 * ★ 拿不到可收名单（null / 空）⇒ 判不出来 ⇒ **一个都不标**（宁可不标，也不骗人）：
 *   把「没拿到」当成「全都收不掉」会把整页灰掉 —— 那比不标更糟。
 *
 * @param {Iterable<string>} knownNames 这一轮列出来的工具名
 * @param {Iterable<string>|null|undefined} restrictableNames 宿主说「可以被收」的那些
 * @returns {Set<string>} 收不掉的那一批
 */
export function unrestrictableToolNames(knownNames, restrictableNames) {
  const out = new Set();
  const restrictable = toNameList(restrictableNames);
  if (!restrictable || restrictable.length === 0) return out;
  const allow = new Set(restrictable);
  for (const name of toNameList(knownNames) || []) {
    if (!allow.has(name)) out.add(name);
  }
  return out;
}

/**
 * 这个工具「现在是不是常驻」（**判定口径必须与 lib/packages.js 的 isResident 一致**）。
 *
 * ★ 页面上的勾选框显示的就是它 —— 页面不许说谎：
 *   常驻 = 工具名在 residentTools 里，**或**它的**前缀**在 residentPackages 里，
 *   **或**它是本插件自己 / 宿主内置的常驻工具（锁死）。
 *   ★ 包名**不参与**判定（2026-12-04 新口径）。
 *
 * ★★ 2026-12-06（单 4 收尾，用户拍板）：🟡「收不掉」**也算常驻**。
 *   用户原话：「这个勾选就是常驻的意思，这个你没办法收就是常驻啊，如果你不勾语义上就对不上」
 *   ⇒ 宿主不让收的那些工具，语义上就是「一直看得见」= 常驻：
 *     · 那一行的勾选框**强制勾上**（同时灰掉，理由见 unrestrictableHint）；
 *     · 统计口径（常驻 N 个 / 已勾 n / 隐藏 N 个）**必须**把它算进去，
 *       否则页面上的框是勾着的、统计却说它被藏了 ⇒ 页面在说谎。
 *   ★ 判据**只有**宿主那份「可被收」名单（不写死任何工具名或前缀）。
 *   ★ 这一层**只管「用户勾的 / 锁死的」**；🟡 那一档在渲染层单独判
 *     （渲染层手里有宿主那份名单，见 buildViewModel 的 unrestrictableSet）。
 *
 * @param {string} name 工具名
 * @param {{packages?: string[], tools?: string[]}} selection 当前勾选
 * @param {object} [rows] 行清单（带 toolOwners）
 * @returns {boolean}
 */
export function toolIsResident(name, selection, rows) {
  const id = String(name || '').trim();
  if (!id) return false;
  // ① 点名（residentTools）
  const tools = new Set(selection?.tools || []);
  if (tools.has(id)) return true;
  // ② 锁：本插件自己的元工具 / 宿主内置的常驻工具（取消不了）
  if (isLockedTool(id, ownerOfTool(id, rows))) return true;
  // ③ 前缀（residentPackages）
  const prefixes = new Set(selection?.packages || []);
  return prefixes.has(toolPrefix(id));
}

/**
 * 这个包里有哪些工具（**按运行时归属表算**，不只看页面上出现过的那些）。
 *
 * ★ 为什么不能用「页面上这一行的 tools」：页面上只列出**窗口期用过**的工具，
 *   而「把这个包从常驻名单里移走」会把这个包的**全部**工具都收起来 ——
 *   那几个没在页面上出现过的工具会**跟着消失**，用户根本没机会取消它们。
 *   ⇒ 必须按归属表把整个包的工具都捞回来，逐个点名保留。
 *
 * @param {string} pkg 包名
 * @param {object} [rows] 行清单
 * @returns {string[]}
 */
export function toolsOfPackage(pkg, rows) {
  const target = canonicalPackage(pkg);
  if (!target) return [];
  const out = new Set();
  const rt = typeof getRuntimeOwnership === 'function'
    ? (getRuntimeOwnership()?.tools || null)
    : null;
  if (rt) {
    for (const [tool, owner] of Object.entries(rt)) {
      if (canonicalPackage(owner) === target) out.add(tool);
    }
  }
  for (const row of rows?.packages || []) {
    if (canonicalPackage(row.id) !== target) continue;
    for (const tool of row.tools || []) out.add(tool);
  }
  return [...out];
}

/**
 * 把「靠包常驻」的工具从包里**摘出来**（**机制层：每一次取消都走这一条路**）。
 *
 * ★ 这就是「某个包里只留一部分工具」在现有两个配置键上的表达方式：
 *   `residentPackages` 里**没有**这个包 + `residentTools` 里**点名**要留的那几个工具。
 *   为什么必须这样：isResident 的判定是「工具名在名单里」**或**「它归属的包在名单里」——
 *   包只要还在名单里，那个包的**每个**工具都常驻 ⇒ 工具维度的取消**压不过**包维度。
 *   ⇒ 要让「取消某个工具」真生效，那个包必须离开常驻包名单，它剩下的工具改由工具名单点名。
 *
 * ★★ 2026-12-05（task-46）：**老配置**（2026-12-04 之前存的）里 residentPackages 装的是
 *   **包名**，而宿主侧 isResident 对这种条目有一档兜底（②b「按归属包名认」）⇒
 *   包名留在名单里 ⇒ **整包**常驻（含用户刚取消的那一个）⇒ 用户看到「点了没反应」。
 *   ⇒ 用户在这个包里取消某一个工具时，那个**包名**必须同时被摘掉，
 *     同包**其余**工具改由工具名单点名保留（一个都不许跟着丢）。
 *   ★ 这段以前是**手写**在 toggleSelection 的某一个分支里的（只覆盖了「有前缀」那一支），
 *     「取消无前缀工具」「取消整组」两支都漏了 —— 同类缺口连着漏了三次（task-44 / task-46）。
 *   ⇒ 现在下沉到这一层：toggleSelection 的**每一个**分支都在 done() 里调它一次，
 *     分支里不许再手写一遍（手写就会再漏）。
 *
 * ★ 只在**用户显式取消**某个工具时才会走到这里；页面打开、什么都不动地保存，
 *   residentPackages / residentTools **一个字都不改**。
 *
 * @param {Iterable<string>} names 这次要收起来的工具名
 * @param {{packages: Set<string>, tools: Set<string>}} next 正在改的勾选状态
 * @param {object} rows 行清单
 * @returns {number} 被摘出来的包有几个（0 = 没有包被动过）
 */
function detachPackageNames(names, next, rows) {
  const removing = new Set(names || []);
  if (removing.size === 0) return 0;
  // ① 这次被取消的工具，分别归哪个包？
  const owners = new Set();
  for (const name of removing) {
    const owner = ownerOfTool(name, rows);
    if (!owner) continue;                     // 独立工具：没有包要摘
    if (isLockedTool(name, owner)) continue;  // 本插件自己：摘不动
    owners.add(canonicalPackage(owner));
  }
  if (owners.size === 0) return 0;
  // ② 受影响的包从常驻包名单里移走（包名仍然是**包名**，绝不塞工具名进去）。
  //   ★ 只摘**包名**形态的条目：前缀条目（以 _ 结尾的）由前缀那一支自己管
  //     （它还要把同组其余工具逐个点名保留 —— 两件事不能混在一起做）。
  const removed = new Set();
  for (const entry of [...next.packages]) {
    if (entry.endsWith('_')) continue;                  // 那是前缀，不动
    const key = canonicalPackage(entry);
    if (!owners.has(key)) continue;
    next.packages.delete(entry);
    removed.add(key);
  }
  // ③ 「全选」这个通配必须关掉：不然 materializeSelection 会把整组重新加回来
  //   （用户点了取消，框又勾上了 —— 真机表现：点了没反应）。
  next.allPackages = false;
  // ④ 这些包里**还要留着**的工具，改由工具名单点名（一个都不许跟着丢）。
  for (const pkg of removed) {
    for (const tool of toolsOfPackage(pkg, rows)) {
      if (removing.has(tool)) continue;
      if (isLockedTool(tool, ownerOfTool(tool, rows))) continue;
      next.tools.add(tool);
    }
  }
  return removed.size;
}

/**
 * 把「这一页知道的工具」按前缀分组，产出页面上要画的组行。
 *
 * 组行形状：
 *   { kind: 'group', id, prefix, label, solo, names: string[], tools: object[],
 *     calls, toolCount, locked }
 *   · id = 前缀（「独立工具组」用 SOLO_GROUP_ID）
 *   · tools = 组里每个工具一行要的东西（{ id, calls, owner, locked }）
 *   · locked = 这一组**一个都取消不了**（本插件自己的元工具）
 *
 * @param {{packages?: object[], tools?: object[], anomalies?: object[], toolCalls?: object}} rows
 * @returns {object[]}
 */
export const SOLO_GROUP_ID = '__solo__';

export function buildGroups(rows) {
  const calls = rows?.toolCalls || {};
  /** @type {Map<string, {calls: number, owner: string|null, anomaly: string|null}>} */
  const info = new Map();
  const put = (name, callCount, owner, anomaly) => {
    const prev = info.get(name);
    if (prev) {
      prev.calls += Number(callCount) || 0;
      if (!prev.owner && owner) prev.owner = owner;
      if (!prev.anomaly && anomaly) prev.anomaly = anomaly;
      return;
    }
    info.set(name, { calls: Number(callCount) || 0, owner: owner || null, anomaly: anomaly || null });
  };
  for (const row of rows?.packages || []) {
    for (const tool of row.tools || []) put(tool, calls[tool] || 0, row.id, null);
  }
  for (const row of rows?.tools || []) put(row.id, calls[row.id] || 0, null, null);
  for (const row of rows?.anomalies || []) put(row.id, calls[row.id] || 0, null, row.anomaly || row.sub || null);

  const names = [...info.keys()];
  const { groups, solo } = groupToolNames(names);
  const out = [];
  for (const group of groups) {
    const tools = group.names.map((name) => {
      const meta = info.get(name) || { calls: 0, owner: null, anomaly: null };
      const owner = meta.owner || ownerOfTool(name, rows);
      return { id: name, calls: meta.calls, owner, anomaly: meta.anomaly, locked: isLockedTool(name, owner) };
    });
    out.push({
      kind: 'group',
      id: group.prefix,
      prefix: group.prefix,
      label: group.prefix === '' ? '无前缀' : group.prefix,
      solo: false,
      names: [...group.names],
      tools,
      calls: tools.reduce((sum, t) => sum + (t.calls || 0), 0),
      toolCount: tools.length,
      // ★ 组头要显示中文包名（查不到就是 null ⇒ 界面上只显示前缀）
      zh: groupPackageZh(tools),
      locked: tools.length > 0 && tools.every((t) => t.locked),
    });
  }
  // ★ 「只有 1 个工具的前缀」全部归到「独立工具组」这一组（与能力目录的口径一致）。
  if (solo.length > 0) {
    const tools = solo.map((name) => {
      const meta = info.get(name) || { calls: 0, owner: null, anomaly: null };
      const owner = meta.owner || ownerOfTool(name, rows);
      return { id: name, calls: meta.calls, owner, anomaly: meta.anomaly, locked: isLockedTool(name, owner) };
    });
    out.push({
      kind: 'group',
      id: SOLO_GROUP_ID,
      prefix: '',
      label: '独立工具组',
      solo: true,
      names: [...solo],
      tools,
      calls: tools.reduce((sum, t) => sum + (t.calls || 0), 0),
      toolCount: tools.length,
      // ★ 独立工具组里的工具来自各个包 ⇒ **没有一个包名能代表它** ⇒ 不显示包名。
      zh: null,
      locked: tools.length > 0 && tools.every((t) => t.locked),
    });
  }
  return out;
}

/**
 * 这一组归哪个包（**按组内工具的归属投票**：票数最多的那个赢）。
 *
 * ★ 为什么按票数而不是取第一个：
 *   一个前缀组里的工具**可能**来自不同包（比如 ops_ 里混了宿主自带的），
 *   取第一个会让组头显示一个跟大多数工具无关的包名。
 *
 * @param {{owner?: string|null}[]} tools 组里的工具行
 * @returns {string|null} 包名；一个都认不出来返回 null
 */
export function groupOwnerPackage(tools) {
  const votes = new Map();
  let total = 0;
  for (const tool of tools || []) {
    total += 1;
    const owner = tool?.owner;
    if (!owner) continue;
    const key = canonicalPackage(owner) || owner;
    votes.set(key, (votes.get(key) || 0) + 1);
  }
  let best = null;
  let bestVotes = 0;
  for (const [pkg, count] of votes) {
    if (count > bestVotes) { best = pkg; bestVotes = count; }
  }
  // ★ 一个组里的工具**可能**来自好几个包（真机上「空前缀组」就有 6 个不同的归属）。
  //   ⇒ 只有当一个包**明显占多数**（≥60%）时才算「这一组属于它」，
  //     否则返回 null（界面上只显示前缀 —— 宁可少说，不可说错）。
  if (!best || !total || bestVotes / total < 0.6) return null;
  return best;
}

/**
 * 这一组的中文包名（查不到 ⇒ null）。
 *
 * ★ 用户 2026-12-05 追问过「界面写得是中文包名不是前缀，这是可以实现的吗」——
 *   能实现：lib/packages.js 的 describePackage 就是干这个的（还认旧包名别名）。
 * ★ **查不到就返回 null**（界面上只显示前缀）——
 *   两者不能都空：用户必须永远知道自己在勾哪一族。
 *
 * @param {{owner?: string|null}[]} tools 组里的工具行
 * @returns {string|null}
 */
export function groupPackageZh(tools) {
  const pkg = groupOwnerPackage(tools);
  if (!pkg) return null;
  try {
    const info = describePackage(pkg);
    const zh = info && typeof info.zh === 'string' ? info.zh.trim() : '';
    return zh || null;
  } catch {
    return null;                 // 认不出来就只显示前缀（绝不编一个名字）
  }
}

/**
 * 把一个组**收窄**成「只含指定这些工具名」的一份（搜索命中时用）。
 *
 * ★ **不改原组**：原组是「这一族的完整名单」，组级勾选框要按它判定
 *   （见 buildViewModel 的 groupIsAllOn —— 它的动作是整组，见 toggleSelection）。
 *   ⇒ 收窄出来的这份只用来**画工具行**；组头那几个数也跟着收窄
 *     （因为它们描述的是用户眼前看到的那几行）。
 *
 * ★ 原名单另存进 `allNames`：搜索时组里只显示命中的那几个工具，
 *   但「这个组勾上了没有」必须按**整组**算 —— 否则勾选框显示的是
 *   「只勾了那 1 个」、点下去却把整族 17 个都收了（两个说法对不上）。
 *
 * @param {object} group 原组
 * @param {string[]} names 收窄后保留的工具名
 * @returns {object} 新的组对象（没收窄时原样返回）
 */
export function narrowGroupToNames(group, names) {
  const keep = Array.isArray(names) ? names : [];
  const allNames = Array.isArray(group?.names) ? group.names : [];
  if (keep.length === allNames.length) return group;      // 没收窄 ⇒ 原样返回
  const keepSet = new Set(keep);
  const allTools = Array.isArray(group?.tools) ? group.tools : [];
  const tools = allTools.filter((tool) => keepSet.has(tool?.id));
  return {
    ...group,
    names: keep,
    tools,
    toolCount: keep.length,
    calls: tools.reduce((sum, tool) => sum + (Number(tool?.calls) || 0), 0),
    // ★ 整组名单留一份（组级勾选框按它判定）。
    allNames,
    allTools,
  };
}

/**
 * 按关键词筛选组行。
 *
 * ★★★ 口径（2026-12-06，用户报障后拍板 ——「方案 A」）★★★：
 *   ① **工具名命中** ⇒ 返回该组，但**只保留命中的那些工具**；
 *   ② **组名 / 前缀 / 中文包名命中**、而组内**没有**任何工具名命中 ⇒ 返回**整组**。
 *
 * ★ 为什么以前是错的（真机实证：用户搜 `run`，出来的是 mnemon_document_create /
 *   mnemon_forget / mnemon_link —— 一个都不含 `run`）：
 *   老口径是「组名/前缀/中文包名/**任一工具名**命中 ⇒ **整组**返回」。
 *   组里只要**有一个**工具名含关键词，整组（17 个）全倒出来 ——
 *   搜索结果里全是**不含关键词**的工具名。
 *   ⇒ 命中的是**工具名**时，就只给用户**那一个**（方案 A 的 ①）。
 *
 * ★ 为什么 ② 还要留着：组名/前缀/中文包名是**这一族**的名字 ——
 *   搜「mnemon」「记忆」要能找到整个 mnemon_ 组（那一族 17 个工具，
 *   名字里一个中文都没有 ⇒ 靠工具名永远搜不到它们）。
 *
 * ★ 返回的组：命中工具名的组是**新对象**（收窄过，见 narrowGroupToNames）；
 *   命中组名的组是**原对象**（整组，没收窄）。
 *
 * @param {object[]} groups
 * @param {string} query
 * @returns {object[]}
 */
export function filterGroups(groups, query) {
  const kw = String(query || '').trim().toLowerCase();
  const list = Array.isArray(groups) ? groups : [];
  if (!kw) return list;
  const out = [];
  for (const group of list) {
    const names = Array.isArray(group?.names) ? group.names : [];
    // ① 工具名命中 ⇒ 这一组只留命中的工具（不整组倒出来）。
    const matched = names.filter((name) => String(name).toLowerCase().includes(kw));
    if (matched.length) {
      out.push(narrowGroupToNames(group, matched));
      continue;
    }
    // ② 组名 / 前缀 / 中文包名命中（组内没有工具名命中）⇒ 整组返回。
    if (String(group?.label || '').toLowerCase().includes(kw)) { out.push(group); continue; }
    if (String(group?.prefix || '').toLowerCase().includes(kw)) { out.push(group); continue; }
    // ★ 中文包名也能搜（搜「代码」要能搜到代码知识图谱那一组）
    //   —— group.zh 现在**还填着值**（buildGroups 按组内工具的归属投票算出来的
    //   那个插件包的中文名），不是死字段 ⇒ 这条规则留着。
    if (String(group?.zh || '').toLowerCase().includes(kw)) { out.push(group); continue; }
  }
  return out;
}

/**
 * 排序：**已勾选常驻的**排最前面，其余排后面（同一堆里保持传入时的原顺序）。
 *
 * 排序口径（选了一个，写在这里免得以后有人猜）：
 *   1. **唯一**的排序关键字：**已勾选**在前（勾选 = 在 residentPackages 名单里，或本插件自己）；
 *   2. 同一堆里**保持原顺序**（Array.prototype.sort 是稳定的 ⇒ 天然保持）。
 *
 * ★ 2026-12-05（task-25）：为什么不再按「工具数降序 / 包名升序」排第二第三关键字？
 *   那两条是**包行**时代的假设（包越大越显眼）。这一页排的是**能力组**，
 *   用户要的只是「勾上的置顶」—— 顺手把整张列表重排会：
 *     ① 改掉用户已经习惯的组顺序（组名本来按前缀字母序）；
 *     ② 让 scripts/verify-settings-groups.mjs 那条「每个可展开区块里装的正好是
 *        这一组的工具（顺序对得上）」断言失配（它是按位置比对的）。
 *   ⇒ 只保留第一关键字，其余保持原顺序。
 *
 * ⚠ 必须在 filterEmptyPackages **之后**做：先排序再过滤会让「已勾选的排最前」失效。
 *
 * ★ 这个排序**也用于能力组行**（buildViewModel 里，filterGroups 之后渲染之前）。
 *   组行的 id = 工具名前缀（独立工具组 = SOLO_GROUP_ID），
 *   而 selection.packages 装的也是前缀 ⇒ 两边对得上。
 *
 * @param {object[]} packages 包行（能力组行也吃得下）
 * @param {{packages: string[]}} [selection] 当前勾选（config 的 residentPackages 那一路）
 * @returns {object[]} 排好序的新数组（不改原数组）
 */
export function sortPackagesForDisplay(packages, selection) {
  const list = Array.isArray(packages) ? packages : [];
  const selected = new Set(selection?.packages || []);
  const isPicked = (row) => selected.has(row?.id)
    || row?.locked === true
    || LOCKED_PACKAGES.includes(row?.id);
  // 只按「已勾选」分两堆（勾上的在前）；sort 是稳定的 ⇒ 同一堆里保持传入时的原顺序。
  return [...list].sort((a, b) => (isPicked(a) ? 0 : 1) - (isPicked(b) ? 0 : 1));
}

/**
 * 「一个都不常驻」的哨兵值。
 *
 * 为什么需要它（实测出来的坑，不是猜的）：
 *   lib/packages.js 的 isResident() 判定是
 *   `Array.isArray(cfg.residentTools) && cfg.residentTools.length ? cfg.residentTools : DEFAULT_RESIDENT_TOOLS`
 *   —— **空数组表达不了「一个都不常驻」**，它会被回落成默认名单。
 *   同理 residentPackages 为空也会回落成 DEFAULT_RESIDENT_PACKAGES。
 *   所以「把勾全取消」时不能写 []。
 *
 * 现在怎么绕过去的：
 *   - 插件包：保存时永远带上锁定包（dsh-tool-visibility）→ 名单非空 → 「只留本插件」这个
 *     意图能被如实表达。
 *   - 独立工具：空了就写 ['__none__']（这个哨兵不匹配任何真工具，等价于「一个都不常驻」，
 *     但因为非空所以不会触发默认值回落）。
 *   - 「全选」：写 ['__all__']（lib/packages.js 的 ALL_SELECTED）—— 这是**不设限**的意思，
 *     不是「把当时的包名列一遍」：以后再装一个插件，它也照样常驻。
 *   ★ 2026-12-04（task-109）：判定层补上了显式开关（lib/packages.js 的 ALL_SELECTED /
 *     NONE_SELECTED 两个标记 + isResident 的分档），默认口径也改成了「没存过配置 ⇒ 全部常驻」。
 *     ⇒ 「空数组 = 没配 = 用默认」这条（lib/policy.js 的 EMPTY_MEANS_DEFAULT，方案 A）**仍然成立**，
 *       但默认那份名单从「那几个点名包」变成了「全部」。
 */
export const NONE_SENTINEL = NONE_SELECTED;

/**
 * 最近一次 buildRows() 的行清单。
 *
 * ★ 干什么用：toggleSelection 常常拿不到 rows（预览页那边只传三个参数），
 *   而「全选」要展开成**具体名单**必须知道当前有哪些行 ⇒ 用这份最近一次的清单兜底。
 */
let LAST_ROWS = { packages: [], tools: [], anomalies: [], groups: [], toolCalls: {}, toolOwners: {} };

/**
 * 从宿主配置读出「当前勾选」。
 *
 * ★★ 2026-12-06（task-69）改口径：**「空数组怎么解释」不再由页面自己判** ——
 *   页面改成调 **lib/packages.js 的 resolveResidentModes**（判定层 isResident 也调它）
 *   ⇒ 两边**同一份实现**，不可能再各说各话。
 *
 *   ★ 以前页面与判定层**解释相反**（同一个 `[]`）：
 *     · 判定层 isResident()：`[]` ⇒ 「没存过」⇒ 默认口径 ⇒ **全都常驻**；
 *     · 页面 selectionFromConfig()：`[]` 是数组 ⇒ 「这一类一个都没选」。
 *   ⇒ 新装机器（两个名单都是空 = 用户从没配过）时，
 *     **页面显示「全都没勾」，实际却全都常驻** —— 用户看到的和真实发生的正好相反。
 *
 *   ★ 现在的口径（= 判定层的口径，逐字）：
 *     - 两个名单**都没存过**（都是空的）⇒ 默认口径 = **全部常驻** ⇒ 页面显示「全选」；
 *     - **存过**勾选（另一个名单非空）⇒ 两类都按名单字面来：
 *       某一类的名单是空的 ⇒ 那一类一个都不留（不是全选）。
 *     - 名单里写了「全选」哨兵（__all__）⇒ 那一类全选。
 *
 * @param {unknown} config
 * @returns {{packages: string[], tools: string[], allPackages: boolean, allTools: boolean}}
 */
export function selectionFromConfig(config) {
  const raw = config && typeof config === 'object' ? config : {};
  const pkgRaw = raw[CONFIG_KEY_PACKAGES];
  const toolRaw = raw[CONFIG_KEY_TOOLS];
  // ★★ 「两个名单怎么解析」**与判定层同一份实现**（lib/packages.js 的 resolveResidentModes）——
  //   页面自己那套 `!Array.isArray(x) || x.includes(ALL_SELECTED)` 就是两边脱节的根源，已删。
  const modes = resolveResidentModes({ residentPackages: pkgRaw, residentTools: toolRaw });
  const pkgAll = modes.allPackages;
  const toolAll = modes.allTools;
  const clean = (list) => [...new Set((Array.isArray(list) ? list : [])
    .filter((x) => typeof x === 'string' && x !== NONE_SENTINEL && x !== ALL_SELECTED))];
  // ★★ 2026-12-04（task-18）：**老配置里 residentPackages 装的是包名**，
  //   这里在**读取时**换算成前缀（不写回用户的 profile 文件）——
  //   换算规则与 lib/packages.js 的 resolveResidentSelection **同一份实现**。
  //   ⇒ 用户不必重新勾一遍，勾选状态原样延续。
  //   ★ 名单里的**具体条目**也取判定层解析过的那份（modes.*.items）——
  //   连「空字符串条目」都跟判定层一样被丢掉（以前页面留着它，判定层不留 ⇒ 又一处脱节）。
  const legacy = clean([...modes.packages.items]);
  const migrated = resolveResidentSelection({ residentPackages: legacy });
  return {
    // ★ 换不出前缀的**老包名**也留在名单里（migrated.legacyPackages）——
    //   页面读配置**不许悄悄丢掉用户存过的东西**（丢了 ⇒ 用户一保存就没了）。
    //   这些条目由 lib/packages.js 的 isResident ②b 兜底档继续认。
    packages: pkgAll ? [] : [...new Set([...migrated.prefixes, ...migrated.legacyPackages])],
    tools: toolAll ? [] : [...new Set([...clean([...modes.tools.items]), ...migrated.tools])],
    allPackages: pkgAll,
    allTools: toolAll,
  };
}

/**
 * 页面显示用的「当前勾选」——**由宿主那份权威配置算出来**。
 *
 * ★★★ 2026-12-06（task-67）：页面显示的勾与宿主的判定层**必须读同一份配置**。
 *
 *   以前页面读的是**客户端表单快照**（props.config = configForms.get(id).getSnapshot().value）
 *   —— 那是**另存的一份**：插件把配置写回宿主之后，它可能还是旧的
 *   ⇒ 页面显示的勾与判定层各说各话（用户报障：取消勾选保存后重开设置页，
 *     那批工具又显示成勾上 —— 配置里明明已经没有它了）。
 *
 *   现在：**宿主那份**（liveConfig = 宿主设置路由 GET 的 value
 *   = 宿主进程里的 runtime.config = normalizeConfig 的产物，**判定层用的就是它**）优先；
 *   客户端表单快照只在**还没问到宿主**时兜底（页面不许白屏）。
 *   ⇒ 两边从此读同一份 ⇒ 页面不再自己存一份，也就不会说谎。
 *
 * ★ 判据是「**配置里有没有**」，不是哪个工具名（方案铁律：不写死任何工具名/前缀）。
 *
 * @param {object|null} liveConfig 宿主此刻生效的那份配置（判定层用的同一份）
 * @param {object|null} fallbackConfig 客户端表单快照（降级兜底）
 * @returns {{packages: string[], tools: string[], allPackages: boolean, allTools: boolean}}
 */
export function residentSelection(liveConfig, fallbackConfig) {
  let source = fallbackConfig;
  // ★ 宿主那份权威配置优先（= 判定层用的同一份）；客户端快照只是「还没问到宿主」时的兜底。
  if (liveConfig && typeof liveConfig === 'object') source = liveConfig;
  return selectionFromConfig(source);
}

/**
 * 把「全选」展开成**具体名单**（页面上的每一行都要勾上）。
 *
 * ★ 为什么要有这一步：配置里存的是「__all__」这种标记（= 不设限），
 *   而页面上的勾选框是**一行一个**的 ⇒ 渲染前必须把标记展开成当前这一行的清单。
 *   展开后名单就是**具体的** ⇒ 取消勾选某一行时，其余行还在（不会整片清空）。
 *
 * @param {{packages?: object[], tools?: object[], anomalies?: object[]}} rows
 * @param {{packages?: string[], tools?: string[], allPackages?: boolean, allTools?: boolean}} selection
 */
export function materializeSelection(rows, selection) {
  const sel = selection || {};
  const packages = new Set(sel.packages || []);
  const tools = new Set(sel.tools || []);
  if (sel.allPackages) {
    // ★ 「全选」= 全部**前缀组**都常驻 ⇒ 展开成**每个前缀**（不是每个包）。
    for (const group of rows?.groups || []) {
      if (group.solo) {
        // 独立工具组：没有前缀 ⇒ 逐个工具点名。
        for (const name of group.names || []) tools.add(name);
        continue;
      }
      if (group.prefix) {
        packages.add(group.prefix);
        continue;
      }
      // ★ 2026-12-05（task-40）：**空前缀组**（工具名里没有下划线）没有前缀可写
      //   ⇒ 逐个工具点名（跟独立工具组一个待遇）。
      //   ★ 不这么做的后果（真机实测）：这一组 10 个工具、3060 次调用
      //   在「全选」时**一个都不算常驻** ⇒ 覆盖率永远差 12%、「已勾 0」。
      for (const name of group.names || []) tools.add(name);
    }
    // 没有组清单时（老调用方）退回包行 —— 兼容旧数据形状。
    if (!rows?.groups || !rows.groups.length) {
      for (const row of rows?.packages || []) packages.add(row.id);
    }
  }
  if (sel.allTools) {
    for (const row of rows?.tools || []) tools.add(row.id);
    for (const row of rows?.anomalies || []) tools.add(row.id);
  }
  return {
    packages: [...packages],
    tools: [...tools],
    allPackages: !!sel.allPackages,
    allTools: !!sel.allTools,
  };
}

/**
 * 把勾选写成配置对象（键名与 DEFAULTS 同名，computeDenyList 直接认）。
 * 锁定包永远在名单里 —— 收起本插件就等于失去自救能力。
 *
 * ★ 2026-12-04（task-109）：「全选」写成 ['__all__']（ALL_SELECTED）——
 *   那是**不设限**的写法：以后再装一个插件，它也照样常驻。
 *   （写成展开名单 = 把当时的包名冻结下来，那不是「全选」的意思。）
 *
 * @param {{packages?: string[], tools?: string[], allPackages?: boolean, allTools?: boolean}} selection
 */
export function selectionToConfig(selection) {
  const packages = new Set(selection?.packages || []);
  // ★ 本插件自己的元工具组（tool_ 前缀）**锁死**：永远常驻，收掉就没有自救通路了。
  //   （锁的判定在 lib/packages.js 的 isResident 里按**名字**做，这里写回时保证前缀也在。）
  packages.add(SELF_TOOL_PREFIX);
  const tools = new Set(selection?.tools || []);
  // ★★ 2026-12-05（task-53）：锁名单里的**显式工具名**（ask_user_question）
  //   也写进工具名单 —— 写回时保证它在。
  //   ★ 为什么必须写回：宿主侧的常驻判定会**先**判锁、后读用户名单（锁赢），
  //     所以即便名单里没有它也仍然常驻；但写回是为了让
  //     「配置里写的」与「界面上显示的」说同一件事（页面不许说谎）。
  //   ★ 前缀那条不需要在这里写 —— 它已经写在 packages 里了。
  for (const name of LOCKED_TOOL_NAMES) tools.add(name);
  return {
    // ★★ 写回的是**前缀**（codekg_ / ops_ / …），不是包名 —— 2026-12-04 新口径。
    [CONFIG_KEY_PACKAGES]: selection?.allPackages
      ? [ALL_SELECTED]
      : [...packages],
    // 一个独立工具都不留时写哨兵，不能写 []（[] 会被回落成默认名单）。
    [CONFIG_KEY_TOOLS]: selection?.allTools
      ? [ALL_SELECTED]
      : (tools.size > 0 ? [...tools] : [NONE_SENTINEL]),
  };
}

/**
 * 勾选 / 取消某一行。锁定行点了也不变。
 *
 * ★ 2026-12-04（task-109）：多了两个标志位（allPackages / allTools）——
 *   记「这一类是不是全选」。取消勾选某一行 ⇒ 对应标志位变成 false
 *   （从「全选」变成了「具体名单」），其余行不受影响。
 *   rows 省略时用最近一次 buildRows 的行清单（预览页那边拿不到 rows）。
 *
 * @param {{packages?: string[], tools?: string[], allPackages?: boolean, allTools?: boolean}} selection
 * @param {{kind: string, id: string, locked: boolean}} row
 * @param {boolean} checked
 * @param {{packages?: object[], tools?: object[], anomalies?: object[]}} [rows]
 */
export function toggleSelection(selection, row, checked, rows) {
  const all = rows || LAST_ROWS;
  const base = materializeSelection(all, selection);
  const next = {
    packages: new Set(base.packages),
    tools: new Set(base.tools),
    allPackages: base.allPackages,
    allTools: base.allTools,
  };
  // ★★ 2026-12-05（task-46）：这一次**取消了哪些工具**。
  //   勾上只是「加一条规则」；取消却必须连带处理「靠包常驻」的那些规则（包名 / 前缀）
  //   ⇒ 记下来，交给机制层统一处理（分支里不许再各写一遍 —— 手写就漏）。
  const cancelled = new Set();
  const done = () => {
    // ★★ task-46：**唯一**处理「老配置里存的是包名」的地方（机制层，见 detachPackageNames）。
    //   凡是这次被取消的工具，它所属的包（如果以**包名**形式留在名单里）必须被摘掉，
    //   同包其余工具逐个点名保留 —— 否则宿主侧 isResident 的「②b 老包名兜底档」
    //   会把整包（含被取消的那个）判成常驻 ⇒ 用户看到「点了没反应」。
    detachPackageNames(cancelled, next, all);
    return {
      packages: [...next.packages],
      tools: [...next.tools],
      allPackages: next.allPackages,
      allTools: next.allTools,
    };
  };
  if (!row) return done();
  // ── 组行（2026-12-04 task-1）：整组常驻 / 整组收起 ──
  //   ★★ 2026-12-04（task-18）：**勾一个组 = 写它的前缀**（这一前缀全部工具常驻）。
  //   取消整组 = 把这个前缀从名单里摘掉。
  if (row.kind === 'group') {
    if (row.locked) return done();        // 本插件自己：取消不了
    const groupNames = row.names || (row.tools || []).map((t) => (typeof t === 'string' ? t : t.id));
    if (row.prefix) {
      // 有前缀的组（正常前缀组）：名单里放**前缀** ⇒ 这一前缀的全部工具常驻。
      //   同时把组里的工具**逐个点名**（同一件事写两遍，状态唯一、迁移前后一致）。
      if (checked) {
        next.packages.add(row.prefix);
        for (const name of groupNames) {
          if (isLockedTool(name, ownerOfTool(name, all))) continue;
          next.tools.add(name);
        }
        next.allTools = false;
      } else {
        next.packages.delete(row.prefix);
        for (const name of groupNames) {
          next.tools.delete(name);
          // ★★ task-46：整组取消 ⇒ 记下被取消的工具（机制层要按它摘掉「老包名」）。
          cancelled.add(name);
        }
        next.allTools = false;
      }
      next.allPackages = false;
      return done();
    }
    // 独立工具组（solo）/ 无前缀组：没有前缀 ⇒ 逐个工具点名。
    for (const name of groupNames) {
      // ★★ 锁死的工具（ask_user_question 等）**不许被整组取消带走**（2026-12-05 task-53）：
      //   它取消不了 ⇒ 不能进「这次取消了哪些工具」那份清单 ——
      //   否则 detachPackageNames 会顺手把它所属的包也从名单里摘掉（用户没要求过）。
      if (isLockedTool(name, ownerOfTool(name, all))) continue;
      if (checked) next.tools.add(name);
      else {
        next.tools.delete(name);
        // ★★ task-46：同上（这一支以前**没有**摘老包名 ⇒ 宿主侧仍判整包常驻）。
        cancelled.add(name);
      }
    }
    if (!checked) {
      next.allTools = false;
      // ★★ 2026-12-05（task-44）：这一组是「点名式」的 ⇒「全选」时是 allPackages 开着，
      //   把组里的工具**逐个点名**加回 tools 的（见 materializeSelection）。
      //   ⇒ 取消整组必须把这个通配关掉，否则整组一个都没取消掉（真机表现：点了没反应）。
      next.allPackages = false;
    }
    return done();
  }

  // ── 组里的单个工具（展开后那一行）──
  //   ★ 这一行的勾选框 = **这一个工具**的常驻状态（checked 就是用户要的结果）：
  //     勾上 ⇒ 这个工具要常驻；取消 ⇒ 这个工具不要常驻。
  //   ★ 同组**其余**工具的常驻状态不许跟着变（用户只想动这一个）。
  //   ★ 「前缀在不在名单里」= 「整组常驻」还是「逐个点名」：
  //     前缀在名单里 ⇒ 这一前缀的工具全都常驻 ⇒ 取消其中一个得先把前缀摘掉。
  if (row.kind === 'group-tool') {
    const name = row.id;
    if (isLockedTool(name, ownerOfTool(name, all))) return done();   // 本插件自己：取消不了
    const prefix = toolPrefix(name);
    // ★★ 2026-12-05（task-44）：这一行属于哪一组？**组决定「全选」时它是怎么被勾上的**：
    //   · 前缀组（alpha_ …）⇒ 全选时是**前缀**在勾它（packages 里躺着 'alpha_'）；
    //   · 点名式组（独立工具组 / 空前缀组）⇒ 全选时是 materializeSelection 开着 allPackages
    //     把组里的工具**逐个点名**加回 tools 的。
    //   ⇒ 取消「点名式组」里的工具时**必须**把 allPackages 关掉，否则它立刻被加回来
    //     （真机表现：点了没反应，框还是勾着的 —— 产品负责人要「默认全选、自己取消不要的」）。
    const group = (all?.groups || []).find((g) => (g.names || []).includes(name));
    const pointNamedGroup = !!group && (group.solo === true || !group.prefix);
    if (!prefix) {
      // 没有前缀（独立工具）：直接点名。
      if (checked) next.tools.add(name);
      else {
        next.tools.delete(name);
        next.allTools = false;
        // ★★ task-46：这一支以前**没有**摘掉「老包名」⇒ 老配置里那个包名留在名单里
        //   ⇒ 宿主侧 isResident 的 ②b 兜底档把整包（含它）判成常驻 ⇒ 点了没反应。
        //   现在统一交给机制层（done() 里调 detachPackageNames）。
        cancelled.add(name);
        // ★★ task-44：全选态下取消它 ⇒ 关掉「全选」这个通配（allPackages），
        //   否则 materializeSelection 会把它逐个点名加回来 ⇒ 取消不生效（点了没反应）。
        if (pointNamedGroup) next.allPackages = false;
      }
      return done();
    }
    // 同组**其余**工具（取消其中一个时，靠它们逐个点名保留）。
    //   ★ 只留**同一个前缀**的：前缀覆盖的是这一前缀的工具，
    //     「独立工具组」里混着不同前缀的工具（solo 组），把它们也点名 =
    //     把没勾的工具变成常驻。
    const siblings = (group?.names || []).filter((n) => n !== name && toolPrefix(n) === prefix);
    if (checked) {
      // ★ 勾上 ⇒ 这个工具要常驻（2026-12-05 task-42：这一支以前**不读 checked**，
      //   勾上等于把它踢出去 —— 页面上怎么点都勾不上）。
      //   · 前缀不在名单里（整组不常驻）⇒ 点名常驻这一个，同组其余保持不常驻。
      //   · 前缀在名单里（整组常驻）⇒ 前缀已经覆盖它 ⇒ **不许**把前缀摘掉
      //     （摘掉前缀会把整组都拆掉）；这里再点名它一次，状态唯一。
      next.tools.add(name);
      next.allTools = false;
      return done();
    } else {
      // ── 取消 ⇒ 这个工具不要常驻 ──
      // ★★ task-46：记下被取消的那个 ⇒ 机制层（done() 里调 detachPackageNames）
      //   会把「老配置里那个包名」摘掉，并把同包其余工具逐个点名保留。
      //   （这一段以前是**手写**在这一支里的 —— 无前缀工具、整组取消那两支都漏了。）
      cancelled.add(name);
      if (next.packages.has(prefix)) {
        // 整组常驻（前缀在名单里）⇒ 必须把前缀摘掉，
        //   否则前缀规则会把被取消的那个工具拉回来（取消不生效）。
        next.packages.delete(prefix);
        next.allPackages = false;
        // 同组**其余**工具改由工具名单点名保留（一个都不许跟着丢）——
        //   只摘掉前缀 ⇒ 整组都被取消了，而用户只想取消这一个。
        for (const sibling of siblings) {
          if (isLockedTool(sibling, ownerOfTool(sibling, all))) continue;
          next.tools.add(sibling);
        }
      }
      // 这个工具从点名单里摘掉 ⇒ 它不再常驻（同组其余不受影响）。
      next.tools.delete(name);
      next.allTools = false;
      // ★★ task-44：它属于「点名式组」（独立工具组 / 空前缀组）⇒「全选」时是 allPackages
      //   把它逐个点名加回来的 ⇒ 不关掉这个通配，取消照样不生效（真机：点了没反应）。
      if (pointNamedGroup) next.allPackages = false;
      return done();
    }
  }
  if (row.locked) {
    if (row.kind === 'package') next.packages.add(row.id);
    return done();
  }
  const bucket = row.kind === 'package' ? next.packages : next.tools;
  const flag = row.kind === 'package' ? 'allPackages' : 'allTools';
  if (checked) bucket.add(row.id);
  else {
    bucket.delete(row.id);
    next[flag] = false;
    // ★ 独立工具行（预览页那边传进来的就是这种）：它要是靠包常驻的，
    //   取消同样得把那个包摘出来 —— 否则包的规则会把它拉回来，取消不生效。
    //   ★★ task-46：这段已经**下沉到机制层**了（detachPackageNames）——
    //   这里只负责记「取消了哪个」，摘包名 / 点名保留同包其余工具由机制统一做。
    if (row.kind === 'tool') cancelled.add(row.id);
  }
  return done();
}

/* ───────────────────────── 一键勾选前 N 名（2026-12-05 task-40） ───────────────────────── */

/**
 * 排名前 N 的工具名（**只排页面上看得见的那些**）。
 *
 * ★ 排名来源：**用户跑过统计就用统计结果**（那正是他在表里看到的名次），
 *   没跑过统计就用采集快照里的总调用次数（rows.toolCalls）。
 *   两份来源都取不到 ⇒ 空数组（界面如实说「排不出名次」）。
 *
 * @param {object} rows 行清单（带 groups / toolCalls）
 * @param {object|null} statsResult computeStats 的返回值
 * @param {number} limit 取前几名
 * @returns {string[]}
 */
export function rankedToolNames(rows, statsResult, limit) {
  const known = new Set();
  for (const group of rows?.groups || []) {
    for (const name of group.names || []) known.add(name);
  }
  const pairs = [];
  const top = statsResult && Array.isArray(statsResult.top) ? statsResult.top : null;
  if (top && top.length) {
    for (const item of top) {
      const name = String(item?.name || '');
      if (!name || !known.has(name)) continue;
      pairs.push([name, Number(item.calls) || 0]);
    }
  } else {
    const calls = rows?.toolCalls || {};
    for (const [name, value] of Object.entries(calls)) {
      if (!known.has(name)) continue;
      pairs.push([name, Number(value) || 0]);
    }
  }
  pairs.sort((a, b) => (b[1] - a[1]) || String(a[0]).localeCompare(String(b[0])));
  const want = Math.max(0, Math.floor(Number(limit) || 0));
  return pairs.slice(0, want).map(([name]) => name);
}

/**
 * 这些工具分别在哪些组里。
 *
 * ★ 2026-12-05（task-43）：**不再用于自动展开** ——
 *   「一键勾选前 N 名」以前会把相关分组自动展开，现在不展开了
 *   （产品负责人：「都不用默认展开，都是默认折叠」）。
 *   这个函数保留着：它是「工具 → 所属组」的唯一算法，将来要用（比如「跳到某组」）还是它。
 *
 * @param {object} rows 行清单（带 groups）
 * @param {string[]} names 工具名
 * @returns {string[]} 组 id
 */
export function groupIdsForTools(rows, names) {
  const set = new Set(names || []);
  const out = [];
  for (const group of rows?.groups || []) {
    if ((group.names || []).some((name) => set.has(name))) out.push(group.id);
  }
  return out;
}

/**
 * 「一键勾选前 N 名」：把排名 1–N 的工具勾上，**其它已勾的不动**。
 *
 * ★ 为什么单独写一个函数（而不是复用 toggleSelection 一行一行勾）：
 *   toggleSelection 走的是「勾选框被点了一下」的路径，
 *   一次要勾几十个工具时那既慢又没法保证「其它已勾的不动」。
 *
 * ★★ 「原来勾的是『全部』」这一档怎么处理（2026-12-05 task-40）：
 *   配置里的 `__all__` 是**通配符**，不是「已勾的工具」——
 *   留着它，一键勾选就毫无效果（所有工具都常驻，勾哪几个都没区别）。
 *   ⇒ 通配符档**按名次点名**（只留前 N 名 + 锁死的那几个）；
 *     已经逐个点名过的（不是通配符）则**原样保留**，只把前 N 名加进去。
 *   ⇒ 如果结果恰好是「全部都常驻」，写回 `__all__`（和用户原来的写法一字不差）。
 *
 * @param {object} selection 当前勾选
 * @param {object} rows 行清单（带 groups）
 * @param {string[]} topNames 要勾上的工具名
 */
export function applyQuickPick(selection, rows, topNames) {
  const base = materializeSelection(rows, selection);
  const groups = rows?.groups || [];
  const wildcard = selection?.allPackages === true || selection?.allTools === true;
  const target = new Set();
  if (!wildcard) {
    // ★ 「其它已勾的不动」：原来逐个点名勾着的工具原样保留。
    for (const name of base.tools || []) target.add(name);
    for (const id of base.packages || []) {
      const key = String(id);
      if (key.endsWith('_')) {
        for (const group of groups) {
          if (group.prefix !== key) continue;
          for (const name of group.names || []) target.add(name);
        }
        continue;
      }
      // 老配置里装的是**包名** ⇒ 那个包的工具都算已勾。
      const canon = canonicalPackage(key);
      if (!canon) continue;
      for (const group of groups) {
        for (const name of group.names || []) {
          const owner = ownerOfTool(name, rows);
          if (owner && canonicalPackage(owner) === canon) target.add(name);
        }
      }
    }
  }
  for (const name of topNames || []) target.add(name);
  const allNames = [];
  for (const group of groups) for (const name of group.names || []) allNames.push(name);
  if (allNames.length && allNames.every((name) => target.has(name))) {
    // 全部都常驻 ⇒ 写回「全选」通配（和用户原来的写法一字不差）。
    return { packages: [], tools: [], allPackages: true, allTools: true };
  }
  const packages = new Set();
  const tools = new Set();
  for (const group of groups) {
    const names = group.names || [];
    const allOn = names.length > 0 && names.every((name) => target.has(name));
    if (allOn && group.prefix) {
      packages.add(group.prefix);       // 整组常驻 ⇒ 写前缀（最省）
      continue;
    }
    for (const name of names) {
      if (!target.has(name)) continue;
      if (isLockedTool(name, ownerOfTool(name, rows))) continue;   // 锁死的本来就在
      tools.add(name);
    }
  }
  return { packages: [...packages], tools: [...tools], allPackages: false, allTools: false };
}

/**
 * 这一页的数据是不是「真的按前缀分过组」。
 *
 * ★ 为什么要有这个判据（2026-12-05 task-40）：
 *   统计条改成读 groups（与列表同源）之后，老的自检
 *   scripts/verify-settings-count.mjs 用的是一份**工具名里没有下划线**的假数据
 *   （fa-alpha-1 / fa-solo-1 …）—— 按前缀分组的结果是**一个空前缀组**
 *   （所有工具挤在同一组里），跟真机形态（每个工具族一组）完全不是一回事。
 *   ⇒ 只有真的分出了**带前缀的组**，统计才按组算；
 *     否则那份数据本来就是老形状（一个包一行），退回老口径。
 *
 * @param {object} rows 行清单（带 groups）
 * @returns {boolean}
 */
export function hasPrefixGroups(rows) {
  const groups = rows?.groups || [];
  return groups.some((group) => !group?.solo && group?.prefix);
}

/**
 * 统计摘要 —— **按能力组算**（与列表渲染同一套数据）。
 *
 * ★ 为什么统计条必须读 groups（2026-12-05 task-40，用户报的「全选了却显示隐藏 213 个」）：
 *   老的 summarize 读的是「一行一个包」那套数据（packages / tools / anomalies），
 *   而列表早就是按前缀分组渲染的 ⇒ 两个数来自**两套口径**：
 *     · 「已选 N 项」数的是分组；
 *     · 「隐藏 N 个 / 常驻覆盖 X%」数的是老包模型（把「0 个工具的包」也算成 1 个隐藏工具）。
 *   ⇒ 全选时隐藏数根本归不了零、覆盖率永远差一截。
 *   这里改成**逐个工具**判定（口径与列表上的勾选框完全一致：toolIsResident）。
 *
 * @param {object} rows 行清单（带 groups）
 * @param {{packages?: string[], tools?: string[]}} selection 当前勾选
 */
export function summarizeGroups(rows, selection, options = {}) {
  const groups = rows?.groups && rows.groups.length ? rows.groups : buildGroups(rows);
  // ★★ 两种数据、两种性质（2026-12-05 task-40，产品的口径）：
  //   · **统计表** = 点「统计」那一刻的快照 —— 不点就不变（用户要的就是「那一刻的账」）。
  //   · **勾选列表** = 实时（宿主实时工具表）—— 关掉插件，工具立刻从列表消失。
  //   · **统计条** = 混合：调用次数来自**最近一次统计的快照**，勾选状态来自**实时**。
  //     ⇒ 它只对「快照里有、实时列表里也有」的工具算账：
  //       快照里有但已经关掉的插件的工具 —— 不该算进「隐藏」（它已经不存在了）；
  //       实时里有但快照里没有的（刚装的）—— 调用次数按 0 算。
  const statsResult = options?.statsResult || null;
  const fromStats = new Map();
  if (statsResult && Array.isArray(statsResult.top)) {
    for (const item of statsResult.top) fromStats.set(String(item?.name || ''), Number(item?.calls) || 0);
  }
  const useStats = fromStats.size > 0;
  let totalCalls = 0;
  let residentCalls = 0;
  let residentTools = 0;
  let totalTools = 0;
  let selectedCount = 0;
  for (const group of groups) {
    const names = group?.names || [];
    if (!names.length) continue;
    const callOf = new Map((group.tools || []).map((tool) => [tool.id, Number(tool.calls) || 0]));
    let groupResident = 0;
    for (const name of names) {
      // ★ 调用次数的来源：跑过统计 ⇒ 用那次统计的快照；没跑过 ⇒ 用采集快照那份。
      const calls = useStats ? (fromStats.get(name) || 0) : (callOf.get(name) || 0);
      totalCalls += calls;
      totalTools += 1;
      if (!toolIsResident(name, selection, rows)) continue;
      groupResident += 1;
      residentTools += 1;
      residentCalls += calls;
    }
    // ★ 「已选 N 项」= **勾上的组数 + 勾上的单个工具数**
    //   （整组勾上算 1 项；只勾了一部分的那组，按勾上的工具个数算）。
    if (groupResident === names.length) selectedCount += 1;
    else selectedCount += groupResident;
  }
  return {
    selectedCount,
    totalCalls,
    residentCalls,
    residentTools,
    hiddenTools: totalTools - residentTools,
    coverage: totalCalls > 0 ? residentCalls / totalCalls : 0,
    hasStats: totalCalls > 0,
  };
}

/**
 * 统计摘要：已选几项、常驻覆盖多少调用、约多少工具/轮、隐藏多少个。
 * @param {{packages: object[], tools: object[], anomalies: object[]}} rows
 * @param {{packages: string[], tools: string[]}} selection
 */
export function summarize(rows, selection, options = {}) {
  // ★ 2026-12-05（task-40）：**统计条按列表（groups）算** —— 与列表同一套数据。
  //   页面调用时传 { source: 'groups' }。
  //   ★ 默认仍走老口径：老自检 scripts/verify-settings-count.mjs 用的是
  //   「一行一个包」形状的假数据（那份数据的 tools 名字里没有下划线，
  //   按前缀分组会挤成一个空前缀组，跟真机形态不是一回事），
  //   而那份自检**不在本单的写区里** ⇒ 老口径必须留着。
  if (options?.source === 'groups' && hasPrefixGroups(rows)) {
    return summarizeGroups(rows, selection, options);
  }
  const pkgSet = new Set(selection?.packages || []);
  const toolSet = new Set(selection?.tools || []);
  // ★ 归属异常的行**也要算进来**（改前它们混在独立工具里）。
  const all = [...(rows?.packages || []), ...(rows?.tools || []), ...(rows?.anomalies || [])];
  let totalCalls = 0;
  let residentCalls = 0;
  let residentTools = 0;
  let selectedCount = 0;
  for (const row of all) {
    totalCalls += row.calls;
    // ★ 2026-12-04（task-18）：「常驻」按**前缀**判（与 toolIsResident 同一口径）。
    //   包的行：这一行里**至少有一个**工具的**前缀**在名单里 ⇒ 算已选。
    const on = row.kind === 'package'
      ? (pkgSet.has(row.id)                          // 老配置：包名也算（迁移前的老名单）
        || (row.tools || []).some((t) => pkgSet.has(toolPrefix(t))))  // 新配置：前缀
      : toolSet.has(row.id);
    if (on) {
      selectedCount += 1;
      residentCalls += row.calls;
      residentTools += row.tools.length || 1;
    }
  }
  const hiddenTools = all.reduce((sum, row) => sum + (row.tools.length || 1), 0) - residentTools;
  return {
    selectedCount,
    totalCalls,
    residentCalls,
    residentTools,
    hiddenTools,
    coverage: totalCalls > 0 ? residentCalls / totalCalls : 0,
    hasStats: totalCalls > 0,
  };
}

/* ───────────────────────── 统计面板 ───────────────────────── */

/**
 * 采集快照（scripts/usage-raw.json）的形状够不够按天窗口过滤。
 * 够的条件：sessions[] 里每条都有 mtime（毫秒）与 freq（工具名 -> 次数）。
 */
export function snapshotHasDailyDistribution(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return false;
  const sessions = snapshot.sessions;
  if (!Array.isArray(sessions) || sessions.length === 0) return false;
  return sessions.some((s) => s && typeof s.mtime === 'number' && s.freq && typeof s.freq === 'object');
}

/**
 * 快照覆盖了多少天（按会话 mtime 的跨度算，兜底用 windowDays）。
 * @param {unknown} snapshot
 */
export function snapshotCoverageDays(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return 0;
  const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  const times = sessions.map((s) => Number(s?.mtime)).filter((t) => Number.isFinite(t) && t > 0);
  if (times.length < 2) return Number(snapshot.windowDays) || 0;
  const span = (Math.max(...times) - Math.min(...times)) / 86400000;
  return Math.max(1, Math.ceil(span));
}

/**
 * 按天窗口统计工具调用次数。
 *
 * 口径与 scripts/audit-tools.mjs 一致：一个会话的 mtime 落在窗口内，就把这个会话的
 * freq（工具名 -> 次数）整体计入；窗口的右端是**快照生成时间**（不是“现在”），
 * 这样同一个快照每次算出来都一样（确定性）。
 *
 * 快照没有按天分布时返回 null（调用方如实显示「统计结果不可用」，不编数字）。
 *
 * @param {unknown} snapshot usage-raw.json 的内容
 * @param {number} days 窗口天数（1–10）
 */
export function computeStats(snapshot, days) {
  const windowDays = Math.min(10, Math.max(1, Math.floor(Number(days) || 1)));
  if (!snapshotHasDailyDistribution(snapshot)) return null;
  const sessions = snapshot.sessions;
  const end = Number(snapshot.generatedAt ? Date.parse(snapshot.generatedAt) : 0)
    || Math.max(...sessions.map((s) => Number(s?.mtime) || 0));
  const start = end - windowDays * 86400000;
  /** @type {Map<string, number>} */
  const counts = new Map();
  let totalCalls = 0;
  let usedSessions = 0;
  for (const session of sessions) {
    const mtime = Number(session?.mtime);
    if (!Number.isFinite(mtime) || mtime < start || mtime > end) continue;
    usedSessions += 1;
    const freq = session?.freq && typeof session.freq === 'object' ? session.freq : {};
    for (const [name, value] of Object.entries(freq)) {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) continue;
      counts.set(name, (counts.get(name) || 0) + n);
      totalCalls += n;
    }
  }
  const top = [...counts.entries()]
    .map(([name, calls]) => ({ name, calls }))
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
  return {
    windowDays,
    calls: totalCalls,
    tools: top.length,
    sessions: usedSessions,
    top,
    coverageDays: snapshotCoverageDays(snapshot),
    generatedAt: snapshot.generatedAt || null,
  };
}

/* ───────────────────────── 视图模型 ───────────────────────── */

/**
 * 造一个视图节点。纯数据，渲染器再把它变成 DOM。
 *
 * children 是**可变参数**（也接受数组）：一条文案常常是「标签 + 数字 + 单位」三段，
 * 如果只收一个参数，后两段会被静默丢掉（踩过：摘要栏只剩标签、数字不见了）。
 *
 * @param {string} tag
 * @param {object} [props]
 * @param {...any} children
 */
function el(tag, props = {}, ...children) {
  const flat = children
    .flat(Infinity)
    .filter((child) => child !== null && child !== undefined && child !== false);
  return { tag, props, children: flat };
}

/**
 * 统计面板的视图节点。
 *
 * 结构（用户要求）：在「常驻工具选择」**上方**；下拉框选 1–10 天；点「统计」展开结果在下方；
 * 看完可以再点折叠回去；**每次打开都是折叠的**，但折叠标题要能看出上次结果。
 *
 * @param {object} state
 * @param {object} state.copy 文案
 * @param {number} state.statsDays 当前选择的天数
 * @param {boolean} state.statsExpanded 是否展开
 * @param {object|null} state.statsResult 上次统计结果（computeStats 的返回值）
 * @param {boolean} [state.statsRunning]
 */
function buildStatsPanel(state) {
  const copy = state?.copy || PAGE_COPY;
  const days = STATS_DAY_OPTIONS.includes(state?.statsDays) ? state.statsDays : 5;
  const expanded = state?.statsExpanded === true;
  const result = state?.statsResult || null;
  const running = state?.statsRunning === true;
  // ★ 「全部铺开」开关（2026-12-05 task-40：110 行只显示 7 行那个 bug）
  const statsAllOpen = state?.statsAllOpen === true;

  const title = el('button', {
    type: 'button',
    className: 'stats-toggle',
    'data-action': 'stats-toggle',
    'aria-expanded': expanded ? 'true' : 'false',
    'aria-controls': 'dt-stats-body',
  }, [
    el('span', { className: 'stats-title' }, copy.statsTitle),
    el('span', { className: 'stats-summary' }, result
      ? `${copy.statsLastLabel}：${result.windowDays} ${copy.statsDaysUnit} / ${result.calls.toLocaleString('zh-CN')} ${copy.statsCalls} / ${result.tools} ${copy.statsTools}`
      : copy.statsNeverRun),
    el('span', { className: 'stats-chevron', 'aria-hidden': 'true' }, expanded ? '⌃' : '⌄'),
  ]);

  const controls = el('div', { className: 'stats-controls' }, [
    el('label', { className: 'stats-days-label', for: 'dt-stats-days' }, copy.statsDaysLabel),
    el('select', {
      id: 'dt-stats-days',
      className: 'stats-days',
      'data-action': 'stats-days',
      'aria-label': copy.statsDaysLabel,
    }, STATS_DAY_OPTIONS.map((d) => el('option', {
      value: String(d),
      selected: d === days,
    }, `${d} ${copy.statsDaysUnit}`))),
    el('button', {
      type: 'button',
      className: 'btn btn-primary stats-run',
      'data-action': 'stats-run',
      disabled: running,
    }, running ? copy.statsRunning : copy.statsRun),
    el('button', {
      type: 'button',
      className: 'btn btn-ghost stats-collapse',
      'data-action': 'stats-toggle',
      hidden: !expanded,
    }, copy.statsCollapse),
  ]);

  const bodyChildren = [];
  if (!result) {
    bodyChildren.push(el('p', { className: 'stats-note' },
      state?.statsAttempted ? copy.statsNoResult : copy.statsNeverRun));
  } else {
    bodyChildren.push(el('div', { className: 'stats-metrics' }, [
      el('div', { className: 'stats-metric' }, [
        el('span', { className: 'stats-metric-label' }, copy.statsCalls),
        el('span', { className: 'stats-metric-value' }, result.calls.toLocaleString('zh-CN')),
      ]),
      el('div', { className: 'stats-metric' }, [
        el('span', { className: 'stats-metric-label' }, copy.statsTools),
        el('span', { className: 'stats-metric-value' }, String(result.tools)),
      ]),
      el('div', { className: 'stats-metric' }, [
        el('span', { className: 'stats-metric-label' }, copy.statsSessions),
        el('span', { className: 'stats-metric-value' }, String(result.sessions)),
      ]),
    ]));
    if (result.coverageDays && result.windowDays > result.coverageDays) {
      bodyChildren.push(el('p', { className: 'stats-note' },
        copy.statsCoverageNote.replace('{n}', String(result.coverageDays))));
    }
    if (result.generatedAt) {
      bodyChildren.push(el('p', { className: 'stats-note' },
        `${copy.statsGeneratedAt}：${result.generatedAt}`));
    }
    if (!result.top.length) {
      bodyChildren.push(el('p', { className: 'stats-note' }, copy.statsNoData));
    } else {
      // ★★ 2026-12-05（task-40）修「统计表显示不全」：
      //   ① **不再只画前 20 行**（110 行只显示 7 行，根因之一在这儿）；
      //   ② 高度从 260px 放宽到 52vh（CSS 那边）；
      //   ③ 加一个「全部铺开 / 收起」开关 ⇒ 用户一眼看得出「下面还有」。
      const totalCalls = Number(result.calls) || 0;
      bodyChildren.push(el('div', {
        className: 'stats-table-wrap' + (statsAllOpen ? ' stats-table-wrap-all' : ''),
      }, [
        el('table', { className: 'stats-table' }, [
          el('thead', {}, el('tr', {}, [
            el('th', { className: 'num' }, copy.statsRankTitle),
            el('th', {}, copy.statsTopTitle),
            el('th', { className: 'num' }, copy.statsCalls),
            el('th', { className: 'num' }, copy.statsShareTitle),
          ])),
          el('tbody', {}, result.top.map((row, index) => el('tr', {}, [
            el('td', { className: 'num' }, String(index + 1)),
            el('td', { className: 'pkg-name' }, row.name),
            el('td', { className: 'num' }, row.calls.toLocaleString('zh-CN')),
            el('td', { className: 'num' }, totalCalls > 0
              ? ((row.calls / totalCalls) * 100).toFixed(1) + '%'
              : '—'),
          ]))),
        ]),
      ]));
      bodyChildren.push(el('div', { className: 'stats-table-foot' }, [
        el('span', { className: 'stats-note' }, [
          copy.statsTableCount.replace('{n}', String(result.top.length)),
          ' · ',
          statsAllOpen ? copy.statsTableAllHint : copy.statsTableScrollHint,
        ]),
        el('button', {
          type: 'button',
          className: 'btn btn-ghost',
          'data-action': 'stats-expand-all',
        }, statsAllOpen ? copy.statsCollapseAll : copy.statsExpandAll),
      ]));
    }
  }

  return el('div', { className: 'panel stats-panel' }, [
    title,
    controls,
    // ★ 口径说明：这是**哪一次统计**的结果（时间窗口 + 快照时间）+ 不点「统计」它不会自己更新。
    el('p', { className: 'stats-note stats-scope-note' }, result
      ? copy.statsSnapshotNote
        .replace('{days}', String(result.windowDays))
        .replace('{at}', String(result.generatedAt || '未知'))
      : copy.statsNoRunNote.replace('{at}', String(state?.snapshotGeneratedAt || '未知'))),
    el('div', { className: 'stats-body', id: 'dt-stats-body', hidden: !expanded }, bodyChildren),
  ]);
}

/**
 * 归属异常清单的文案：「工具名 → 它指向的那个不存在的包名」。
 * 最多列 10 条（再多一行就没法看了），后面跟「等共 N 个」。
 * @param {object[]} rows 归属异常行
 * @param {object} [copy] 文案
 * @returns {string}
 */
export function anomalyListText(rows, copy = PAGE_COPY) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return '';
  const sep = copy.anomalySeparator || '、';
  const head = list.slice(0, 10).map((r) => `${r.id} → ${r.anomaly || r.sub}`).join(sep);
  if (list.length <= 10) return head;
  const more = String(copy.anomalyMore || '等共 {n} 个').replace('{n}', String(list.length));
  return `${head}${sep}${more}`;
}

/**
 * ★ 硬校验不平时的红字行。**平平时返回 null**（页面什么都不显示）。
 *
 * 这就是「包内工具数 + 归属异常工具数 + 独立工具数 === 全量工具数」那条断言的落地：
 * balance 由 buildRows 算好（真的在算，不是注释），不平时页面显红字说明差几个。
 *
 * @param {{ok?: boolean, inPackageTools?: number, anomalyTools?: number,
 *          standaloneTools?: number, sum?: number, totalTools?: number, diff?: number}} balance
 * @param {object} [copy] 文案
 */
export function balanceErrorRow(balance, copy = PAGE_COPY) {
  if (!balance || balance.ok !== false) return null;
  const text = String(copy.balanceError || '')
    .replace('{a}', String(balance.inPackageTools ?? 0))
    .replace('{b}', String(balance.anomalyTools ?? 0))
    .replace('{c}', String(balance.standaloneTools ?? 0))
    .replace('{sum}', String(balance.sum ?? 0))
    .replace('{total}', String(balance.totalTools ?? 0))
    .replace('{diff}', String(balance.diff ?? 0));
  return el('div', { className: 'dt-alert', role: 'alert' }, text);
}

/**
 * 造整页视图模型。React 与 HTML 两个渲染器都吃它。
 *
 * @param {object} state
 * @param {{packages: object[], tools: object[], anomalies?: object[], balance?: object}} state.rows 全部行（未筛选）
 * @param {{packages: string[], tools: string[]}} state.selection 当前勾选
 * @param {string} state.query 搜索词
 * @param {object} state.copy 文案
 * @param {string} [state.status] 状态条文案（保存中 / 已保存 / 失败）
 * @param {boolean} [state.saving]
 */
/**
 * 包行下面那行小字 —— **只提醒，不吓人**（task-52）。
 *
 * 两种情况：
 *   ① verdict === 'unknown'：扫描器读不动这个包的入口 ⇒ 它的工具数**可能不全**；
 *   ② extra === true：这个包不在宿主的插件清单里（但确有工具指向它）。
 *
 * 别的包**没有**这行字 —— 大多数包不需要任何解释。
 *
 * @param {{verdict?: string|null, extra?: boolean}|null} row
 * @param {object} copy
 * @returns {string} 没有要说的就返回空串（不渲染）
 */
export function packageRowNote(row, copy = PAGE_COPY) {
  if (!row) return '';
  if (row.verdict === 'unknown') return copy.packageNoteUnknown || '';
  if (row.extra === true) return copy.packageNoteExtra || '';
  return '';
}

export function buildViewModel(state) {
  const rows = state?.rows || { packages: [], tools: [], anomalies: [], groups: [], balance: null };
  // ★ 「全选」展开成具体名单（勾选框是一行一个的，标记必须展开才知道哪些要勾上）。
  const selection = materializeSelection(rows, state?.selection || { packages: [], tools: [] });
  const copy = state?.copy || PAGE_COPY;
  const query = state?.query || '';
  // ★★ 2026-12-05（task-43 → 修回「搜索展开」）：**默认不自动展开，搜索除外**。
  //   产品负责人原话：「都不用默认展开，都是默认折叠」—— 说的是**默认状态**。
  //   两条自动展开的路，现在的口径是：
  //     ① 搜索命中就展开（task-19 加的）—— **保留**（task-43 拆错了 ⇒ 这里恢复）：
  //        搜索不是默认状态，是用户主动打字；组折着 ⇒ 搜了看不到结果。
  //     ② 「一键勾选前 N 名」把相关组展开（task-40 加的）—— 仍然拆掉。
  //   ⇒ 组什么时候展开：用户点开 / 搜索命中 / 程序指定（expandedGroupIds）；
  //     用户手动展开的那个，重画后仍然开着（见下面 groupRow 里 <details> 的 open）。
  // ★ 2026-12-05（task-40）：标签页 / 一键勾选 / 自动展开 的状态。
  const activeTab = state?.activeTab === 'stats' ? 'stats' : 'tools';
  const quickPick = Number(state?.quickPick) || 0;
  const quickPickNote = String(state?.quickPickNote || '');
  const expandedGroupIds = Array.isArray(state?.expandedGroupIds) ? state.expandedGroupIds : [];
  const statsAllOpen = state?.statsAllOpen === true;
  // ★ 分组行（2026-12-04 task-1）：列表一行一个**能力组**（按工具名前缀），
  //   展开后每个工具一行独立勾选框。组数与工具数都是**现算**的，不写死。
  const groups = rows.groups && rows.groups.length ? rows.groups : buildGroups(rows);
  const filteredGroups = filterGroups(groups, query);
  // ★★ 2026-12-06（单 4）：🟡「收不掉」那一类的判定 —— **唯一**判据是宿主那份
  //   「可被收」名单（view(scope).restrictableNames），与 lib/index.js 的
  //   computeVisibleSets 同一口径（全集 − 可被收 = 收不掉）。
  //   state.restrictableNames 优先（自检夹具 / 宿主接线都从这里传）；
  //   没传就退到模块级槽位（页面现问宿主拿到的那份，见 fetchLiveOwnership）。
  //   ★ **不写死任何工具名或前缀**（方案 2026-12-06 第二节的铁律）。
  const restrictableInput = state?.restrictableNames ?? getHostRestrictableNames();
  // ★ 这一轮**列出来的全部工具名**（未过滤的全集 —— 搜索不该改变分类）。
  const listedNames = [];
  for (const group of groups) {
    for (const name of group.allNames || group.names || []) listedNames.push(name);
  }
  const unrestrictableSet = unrestrictableToolNames(listedNames, restrictableInput);
  // ★ 「当前哪些工具是常驻的」—— 判定口径与 lib/packages.js 的 isResident 一致
  //   （工具名在 residentTools 里，或它归属的包在 residentPackages 里，或它是锁死的）。
  //   摘要栏那几个数也必须按**同一份**口径算，否则「隐藏 N 个」会和列表里勾着的框对不上
  //   —— 页面不许说谎（自检 scripts/verify-settings-count.mjs 也钉着这一条）。
  const residentNames = new Set();
  for (const group of groups) {
    for (const name of group.names || []) {
      // ★★ 2026-12-06（单 4 收尾，用户拍板）：🟡「收不掉」的那一批**也算常驻**。
      //   用户原话：「这个勾选就是常驻的意思，这个你没办法收就是常驻啊，如果你不勾语义上就对不上」
      //   ⇒ 它们折进 residentNames ⇒ viewSelection 里带上它们 ⇒
      //     统计条（常驻 N 个 / 已勾 n / 隐藏 N 个）自动把它们算进去 ——
      //     页面上的框是勾着的，统计就不许说它被藏了（页面不许说谎）。
      if (unrestrictableSet.has(name) || toolIsResident(name, selection, rows)) residentNames.add(name);
    }
  }
  const viewSelection = {
    packages: selection.packages,
    tools: [...new Set([...(selection.tools || []), ...residentNames])],
    allPackages: selection.allPackages,
    allTools: selection.allTools,
  };
  // ★ 统计条 = 混合口径：调用次数来自**最近一次统计的快照**，勾选状态来自**实时列表**。
  const statsResult = state?.statsResult || null;
  const snapshotAt = String(state?.snapshotGeneratedAt || statsResult?.generatedAt || '');
  const summary = summarize(rows, viewSelection, { source: 'groups', statsResult });

  // ★ 一个组「勾上了」= 组内**每个**工具都常驻。
  //   ★ 这就是组行那个勾选框的判定口径 —— 下面的排序也用同一份，
  //     ⇒ 「勾上了的排最前」与「界面上哪些框是勾着的」永远不会各说各话。
  //   ★★ 2026-12-06：搜索时列表里那一组**只显示命中的工具**（filterGroups 收窄过），
  //     但组级勾选框的**动作**是整组（toggleSelection 走 rows.groups 里的整组）——
  //     ⇒ 判定必须也按**整组**算（allNames），否则勾选框显示的状态与它的动作对不上
  //     （显示「只勾了那 1 个」、一点却把整族 17 个都收了）。
  const groupIsAllOn = (group) => {
    const names = group?.allNames || group?.names || [];
    if (!names.length) return false;
    // ★ 🟡「收不掉」的那一批也算常驻（用户 2026-12-06 拍板）⇒ 整组都是🟡时组头也是勾上态。
    return names.every((name) => unrestrictableSet.has(name) || toolIsResident(name, selection, rows));
  };

  // ★★★ 2026-12-06（单 4 收尾，用户拍板）：**整组都是🟡「收不掉」** ⇒ 组头那个勾选框也点不动。
  //   理由：这一组的工具程序都不让收 ⇒ 它们勾不勾都一直看得见 ⇒ 点组头**没有可见效果**
  //   （用户原话：「前两件事按照你的建议来」—— 按建议把组头也灰掉，并写清原因）。
  //   ★ 判据**只有**宿主那份「可被收」名单（不写死任何工具名或前缀）。
  //   ★ 按**整组**算（allNames）—— 组级勾选框的动作本来就是整组。
  const groupIsAllUnrestrictable = (group) => {
    const names = group?.allNames || group?.names || [];
    return names.length > 0 && names.every((name) => unrestrictableSet.has(name));
  };

  // ★ 已勾选常驻的组排最前（2026-12-05 task-25）。
  //   ★ 排序口径 = **勾选框的真实状态**（上面那个 groupIsAllOn）。
  //   ★ 独立工具组没有前缀（id = SOLO_GROUP_ID），只能靠勾选框算 ⇒
  //     把「勾上了的组的 id」也放进 packages（**只给这一次排序用**，不写回配置）。
  const sortSelection = {
    packages: [
      ...(selection.packages || []),
      ...groups.filter((group) => groupIsAllOn(group)).map((group) => group.id),
    ],
  };
  const sortedGroups = sortPackagesForDisplay(filteredGroups, sortSelection);

  // ★ 组里的单个工具（展开后那一行）—— 每个工具**独立**一个勾选框。
  // ★★ 2026-12-05（task-25）：这一行**不再用 <label> 包住勾选框** ——
  //   <label> 里的任何点击都会触发它包着的那个 checkbox（连点工具名、点统计文字都会勾上）。
  //   现在只用 <div>：**只有点正方形勾选框本身**才会改勾选状态。
  const groupToolRow = (name, group) => {
    const owner = ownerOfTool(name, rows);
    const locked = isLockedTool(name, owner);
    // ★★ 2026-12-06（单 4）：🟡「收不掉」—— 宿主不让收这个工具（一直看得见）。
    //   它跟「锁死」**不是一回事**：锁死 = 插件护着它（勾不勾由插件说了算）；
    //   收不掉 = 程序压根不让收它（勾不勾都一样，改不了）。
    const unrestrictable = unrestrictableSet.has(name);
    const meta = (group.tools || []).find((t) => t.id === name) || null;
    const anomaly = meta?.anomaly || null;
    // ★★ 2026-12-05（task-53）：锁死的那一行底下写清「为什么灰着」。
    //   本插件自己的元工具保留它原来的说明（理由不同，见 lockedToolNote）。
    const lockedNote = locked ? lockedToolNote(name, copy) : null;
    // ★ 锁的理由**优先**：本插件自己的元工具两件事都占（锁 + 宿主不让收），
    //   但它们的理由不同 —— 混成一句话会让两件不同的事看起来像同一件。
    const rowNote = lockedNote
      || (unrestrictable ? (copy.unrestrictableHint || PAGE_COPY.unrestrictableHint) : null);
    return el('div', { className: 'row row-tool' }, [
      el('input', {
        type: 'checkbox',
        // ★★ 2026-12-06（单 4 收尾，用户拍板）：🟡「收不掉」的那一行**强制勾上**。
        //   用户原话：「这个勾选就是常驻的意思，这个你没办法收就是常驻啊，如果你不勾语义上就对不上」
        //   ⇒ 收不掉 = 一直看得见 = 常驻 ⇒ 框必须是勾上的（同时灰掉 + 写清原因）。
        //   ★ 这一行**故意**用没折过的 selection：🟡 的勾选由上面那个 unrestrictable
        //     **明确给出**（口径写在代码里，不靠别处的副作用）。
        checked: unrestrictable || toolIsResident(name, selection, rows),
        // ★ 灰掉：锁死的（基础能力）与收不掉的（宿主不让收）都点不动。
        disabled: locked || unrestrictable,
        'data-action': 'toggle',
        'data-id': name,
        'data-kind': 'group-tool',
        'aria-label': (!locked && unrestrictable)
          ? (copy.unrestrictableAria || PAGE_COPY.unrestrictableAria).replace('{name}', name)
          : `${name} 常驻`,
      }),
      el('div', { className: 'row-main' }, [
        // ★ 工具名在左、**调用次数在右**（2026-12-05 task-40：每行必须看得见调用次数）
        el('div', { className: 'row-title row-title-split' }, [
          el('span', { className: 'row-tool-labels' }, [
            el('span', { className: 'pkg-name row-tool-name' }, name),
            locked ? el('span', { className: 'badge badge-solid' }, copy.lockedBadge) : null,
            (!locked && unrestrictable)
              ? el('span', { className: 'badge badge-solid' }, copy.unrestrictableBadge || PAGE_COPY.unrestrictableBadge)
              : null,
            anomaly ? el('span', { className: 'badge badge-anomaly' }, copy.anomalyBadge) : null,
          ].filter(Boolean)),
          el('span', { className: 'row-calls' },
            `${(Number(meta?.calls) || 0).toLocaleString('zh-CN')} ${copy.timesUnit}`),
        ]),
        (owner || anomaly) ? el('div', { className: 'row-meta' }, [
          owner ? el('span', { className: 'pkg-name' }, owner) : null,
          anomaly ? el('span', { className: 'pkg-name' }, `→ ${anomaly}`) : null,
        ].filter(Boolean)) : null,
        rowNote ? el('div', { className: 'row-note' }, rowNote) : null,
      ]),
    ]);
  };

  // ★ 组行：一行一个能力组（组名 + 工具数 + 调用量），**可展开**逐个工具取消。
  //   展开用原生 <details>/<summary>（零 JS、键盘可用、屏幕阅读器认得）——
  //   勾选框**不放在 summary 里**（交互元素嵌进 summary 会破坏焦点行为与朗读）。
  //   ★ 2026-12-05（task-19）：展开按钮**挪到组名那一行的右端**（原来是单独占一行，
  //     用户原话「展开按钮不要单独一行，跟上面的分组同一行」）。
  //     做法：summary 绝对定位到组行右端（见 PAGE_CSS 的 .group-details > summary），
  //     **DOM 顺序不动** —— 组名先读、展开按钮后读，屏幕阅读器念下来是通顺的。
  // ★★★ 2026-12-05（task-43 修回「搜索展开」）：**展开只看两件事**。
  //   ① **有搜索词** ⇒ 命中的组自动展开（task-19 的规矩；task-43 拆错了 ⇒ 这里恢复）。
  //      搜索**不是默认状态**，是用户主动打字；filterGroups 只筛组，
  //      组折着的话里面的工具一行都看不见 ⇒ **搜了看不到结果**（搜索功能就废了）。
  //   ② **程序强制展开的组**（expandedGroupIds —— 现在还是空的，留着是给将来用的通道）。
  //   ⚠ **「一键勾选前 N 名」不展开**、**页面打开时全折叠**（产品负责人原话：
  //     「都不用默认展开，都是默认折叠」）—— 这两条由别处保证，这里不动。
  //   ⚠ 没有搜索词时 open 恒为 false ⇒ React 不写 DOM 上的 open 属性
  //     ⇒ **用户手动展开的那个，重画后仍然开着**（key={group.id} 让它跟着自己的组走）。
  const groupRow = (group) => {
    const names = group.names || [];
    // ★ 🟡「收不掉」的那一批也算常驻（用户 2026-12-06 拍板）⇒ 组头「已勾 n」必须算上它们，
    //   否则组头说「已勾 0」、组里每个框却是勾着的 ⇒ 页面在说谎。
    const residentCount = names.filter((name) => unrestrictableSet.has(name) || toolIsResident(name, selection, rows)).length;
    const allOn = groupIsAllOn(group);
    // ★★ 半选态（2026-12-05 task-43）：组勾选框按**组内实际勾选比例**分三态。
    //   · 全部常驻 ⇒ 实心对勾（checked=true）
    //   · **部分**常驻（≥1 且 <全部）⇒ **半选态**（减号填充，不是实心对勾）
    //   · 零个常驻 ⇒ 空框
    //   ★ 半选是**纯显示**：checked 仍然是 false ——
    //     否则保存时会把这一组当「全选」写出去（硬约束）。
    //   ★ 锁定组（tool_：永远全勾 + disabled）**不参与**半选。
    const locked = group.locked === true;
    const partial = !locked && residentCount > 0 && !allOn;
    const label = group.solo
      ? copy.soloGroupLabel
      : (group.prefix === '' ? copy.noPrefixGroupLabel : group.prefix);
    // ★ 组头：中文包名 · 前缀（2026-12-05 task-40，用户追问「界面写得是中文包名不是前缀」）
    //   —— 能实现：lib/packages.js 的 describePackage 就是干这个的。
    //   ★ **查不到包就只显示前缀**（两者不能都空 —— 用户必须永远知道勾的是哪一族）。
    const zh = group.solo ? null : (group.zh || null);
    const headerParts = [];
    if (zh) headerParts.push(el('span', { className: 'group-zh' }, zh));
    if (zh) headerParts.push(el('span', { className: 'group-sep' }, '·'));
    headerParts.push(el('span', { className: 'pkg-name group-prefix' },
      group.solo ? copy.soloGroupLabel
        : (group.prefix === '' ? copy.noPrefixGroupLabel : group.prefix)));
    // ★★★ key={group.id}（2026-12-05 task-43）：
    //   列表会按「勾上的排最前」重排，而 <details> 的展开状态是**存在 DOM 节点上**的
    //   （React 的 open prop 永远是 false，它不会去写 DOM 的 open 属性）。
    //   没有 key ⇒ React 按**下标**复用 DOM 节点 ⇒ 重排之后，
    //   「用户手动展开的那个」会变成**另一个组**是展开的（展开状态跟错了组）。
    //   有 key ⇒ React 按**身份**复用 ⇒ 展开状态跟着自己的组走。
    return el('div', { className: 'group', key: group.id }, [
      // ★★ 2026-12-05（task-25）：组行**不再用 <label> 包住勾选框** ——
      //   <label> 里的任何点击都会触发它包着的那个 checkbox
      //   （展开按钮是绝对定位压在这一行右端的 ⇒ 点它会连整组一起勾上）。
      //   现在只用 <div>：**只有点正方形勾选框本身**才会改勾选状态。
      el('div', { className: 'row group-row' }, [
        el('input', {
          type: 'checkbox',
          checked: allOn,
          // ★★ 半选态（2026-12-05 task-43）。
          //   ⚠ HTML 的 indeterminate **不是属性**、不能写在标签里 ——
          //     写成 <input indeterminate> 页面上一丁点效果都没有（只有 checked 有用）。
          //     它是 DOM **属性**，只能拿到元素之后设 `element.indeterminate = true`
          //     ⇒ 由渲染器（createReactRenderer / renderToHtml + 预览脚本）负责落上去。
          //   ⚠ checked 仍然是 allOn（半选时是 false）—— 半选是纯显示，
          //     不许让保存时把这一组当成「全选」写出去。
          indeterminate: partial,
          // ★★ 2026-12-06（单 4 收尾）：整组都是🟡「收不掉」⇒ 组头也点不动（点它没有可见效果）。
          disabled: group.locked === true || groupIsAllUnrestrictable(group),
          'data-action': 'toggle',
          'data-id': group.id,
          'data-kind': 'group',
          'aria-label': `${label}（${names.length} ${copy.groupToolsUnit}）常驻`,
          // ★ 无障碍：半选态必须让屏幕阅读器读出「部分选中」，不能只靠视觉。
          'aria-checked': partial ? 'mixed' : undefined,
        }),
        el('div', { className: 'row-main' }, [
          el('div', { className: 'row-title' }, headerParts.concat([
            // ★ 徽章：锁的理由**优先**（本插件自己的元工具两件事都占，但理由不同）。
            group.locked ? el('span', { className: 'badge badge-solid' }, copy.lockedBadge) : null,
            (!locked && groupIsAllUnrestrictable(group))
              ? el('span', { className: 'badge badge-solid' },
                copy.unrestrictableBadge || PAGE_COPY.unrestrictableBadge)
              : null,
          ].filter(Boolean))),
          // ★ 组头第二行：N 个工具 · M 次调用 · 已勾 n
          el('div', { className: 'row-meta' }, [
            el('span', {}, `${names.length} ${copy.groupToolsUnit}`),
            el('span', {}, '·'),
            el('span', {}, `${group.calls.toLocaleString('zh-CN')} ${copy.groupCallsUnit}`),
            el('span', {}, '·'),
            el('span', {}, copy.groupCheckedLabel.replace('{n}', String(residentCount))),
          ]),
          // ★ 组头底下写清「为什么灰着」：锁 / 整组都是🟡（两件事都占时，锁优先）。
          group.locked ? el('div', { className: 'row-note' }, copy.groupLockedHint) : null,
          (!locked && groupIsAllUnrestrictable(group))
            ? el('div', { className: 'row-note' },
              copy.groupUnrestrictableHint || PAGE_COPY.groupUnrestrictableHint)
            : null,
        ]),
      ]),
      el('details', { className: 'group-details', open: expandedGroupIds.includes(group.id) || Boolean(String(query || '').trim()) }, [
        el('summary', { className: 'group-summary' }, [
          el('span', { className: 'group-summary-expand' },
            copy.groupExpand.replace('{n}', String(names.length))),
          el('span', { className: 'group-summary-collapse' },
            copy.groupCollapse.replace('{n}', String(names.length))),
        ]),
        el('div', { className: 'group-tools' }, names.map((name) => groupToolRow(name, group))),
      ]),
    ]);
  };

  const listChildren = [];
  // ★ 归属异常（映射指向了不存在的包）—— 这些工具**照常出现在组里**，
  //   只是多一枚徽标；上面这一行说明白「有几个工具的归属没对上」。
  if (rows.anomalies && rows.anomalies.length) {
    listChildren.push(el('div', { className: 'anomaly-note' },
      copy.anomalyNote
        .replace('{n}', String(rows.anomalies.length))
        .replace('{list}', anomalyListText(rows.anomalies, copy))));
  }
  if (filteredGroups.length) {
    listChildren.push(el('div', { className: 'section-label' },
      `${copy.groupsSection} · ${filteredGroups.length}`));
    listChildren.push(...sortedGroups.map(groupRow));
  }
  if (!filteredGroups.length) {
    listChildren.push(el('div', { className: 'empty' }, [
      el('div', {}, copy.empty),
      el('div', { className: 'empty-hint' }, copy.emptyHint),
    ]));
  }

  const statusText = state?.status || '';
  // ★ 保存闸（2026-12-05 task-33）：实时归属数据没到 ⇒ 保存按钮置灰 + 说清原因。
  //   没传 saveGuard（预览页 / 旧调用方）⇒ 不拦（那儿没有真实配置可写）。
  const saveGuard = state?.saveGuard || null;
  const saveBlocked = Boolean(saveGuard) && saveGuard.ok !== true;
  const saveBlockedReason = saveBlocked ? String(saveGuard.reason || '') : '';
  const panel = el('div', { className: 'panel' }, [
    el('div', { className: 'panel-head' }, [
      el('div', { className: 'panel-head-row' }, [
        el('span', { className: 'panel-title' }, copy.listTitle),
        el('span', { className: 'count-pill', id: 'dt-resident-count' },
          `${copy.selectedLabel} ${summary.selectedCount} ${copy.countSuffix}`),
      ]),
      el('div', { className: 'search-wrap' }, [
        el('input', {
          type: 'search',
          className: 'search-box',
          id: 'dt-resident-search',
          placeholder: copy.searchPlaceholder,
          'aria-label': copy.searchPlaceholder,
          value: query,
          'data-action': 'search',
        }),
      ]),
      // ★ 一键勾选前 N 名（2026-12-05 task-40）。
      //   ★ 「不会自动保存」那句**常驻**在这里（不是点了才出现）。
      el('div', { className: 'quick-pick' }, [
        el('label', { className: 'quick-pick-label', htmlFor: 'dt-quick-pick' }, copy.quickPickLabel),
        el('select', {
          id: 'dt-quick-pick',
          className: 'quick-pick-select',
          'data-action': 'quick-pick',
          'aria-label': copy.quickPickLabel,
        }, [
          el('option', { value: '', selected: !quickPick }, copy.quickPickNone),
          ...QUICK_PICK_OPTIONS.map((count) => el('option', {
            value: String(count),
            selected: quickPick === count,
          }, copy.quickPickOption.replace('{n}', String(count)))),
        ]),
        el('span', { className: 'quick-pick-hint' }, copy.quickPickHint),
        quickPickNote ? el('span', { className: 'quick-pick-note' }, quickPickNote) : null,
      ]),
    ]),
    el('div', { className: 'summary-bar' }, [
      el('span', {}, `${copy.coverageLabel} `, el('span', { className: 'summary-num' },
        `${(summary.coverage * 100).toFixed(1)}%`), ` ${copy.callsLabel}`),
      el('span', {}, `${copy.toolsPerTurn} `, el('span', { className: 'summary-num' },
        String(summary.residentTools)), ` ${copy.toolsUnit}`),
      el('span', {}, `${copy.hiddenLabel} `, el('span', { className: 'summary-num' },
        String(summary.hiddenTools)), ` ${copy.hiddenUnit}`),
    ]),
    // ★ 口径说明（2026-12-05 task-40，用户明确要求写清楚，别让人猜这些数是哪来的）。
    el('p', { className: 'summary-note' }, statsResult
      ? copy.summarySourceNote
        .replace('{days}', String(statsResult.windowDays))
        .replace('{at}', String(statsResult.generatedAt || '未知'))
      : copy.summarySourceNoteNoRun.replace('{at}', String(snapshotAt || '未知'))),
    el('p', { className: 'summary-note summary-note-live' }, copy.summaryLiveNote),
    // ★ 硬校验（包内 + 归属异常 + 独立 === 全量）不平时的红字。
    //   **平平时这一行根本不出现**（balanceErrorRow 返回 null，el 会滤掉）。
    //   放在滚动区外面 —— 列表滚到哪儿都看得见。
    balanceErrorRow(rows.balance, copy),
    el('div', { className: 'list-scroll', id: 'dt-resident-list' }, listChildren),
    el('div', { className: 'panel-foot' }, [
      el('span', { className: 'foot-hint' }, statusText || (saveBlocked ? saveBlockedReason : copy.saveHint)),
      el('div', { className: 'foot-actions' }, [
        // ★ 「全选」按钮（2026-12-04 task-109）。
        //   data-action 用的是 'reset'：**新的默认口径就是「全部常驻」**，
        //   所以「全选」与「恢复默认」落在同一个动作上（selectionFromConfig({}) = 全选）。
        //   ★ 为什么不新加一个 'select-all' 动作：docs/settings-preview.html 的交互脚本
        //   是在 scripts/build-settings-client.mjs 里生成的，而 scripts/ 不在本单写区里
        //   ⇒ 新动作在预览页里没有处理器（点了没反应）。
        //   复用 'reset' ⇒ 真实设置页与生成的预览页**两处都真的能点**。
        el('button', {
          type: 'button',
          className: 'btn btn-ghost',
          'data-action': 'reset',
          title: copy.selectAllHint,
        }, copy.selectAll),
        // ★ 当前是不是「全选」—— 用户一眼能看出来（不是全选时按钮还在，只是状态不同）。
        el('span', { className: 'count-pill' },
          selection.allPackages && selection.allTools ? copy.allSelectedState : copy.notAllSelectedState),
        el('button', { type: 'button', className: 'btn btn-ghost', 'data-action': 'reset' }, copy.reset),
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          'data-action': 'save',
          // ★ 实时数据没到 ⇒ 按钮置灰（点了也不给存；原因写在 title 与底部提示里）。
          disabled: saveBlocked,
          title: saveBlocked ? saveBlockedReason : undefined,
        }, state?.saving ? copy.saving : copy.save),
      ]),
    ]),
  ]);

  return el('div', { className: 'wrap dt-resident' }, [
    el('div', { className: 'dt-intro' }, [
      el('h1', { className: 'dt-title' }, copy.title),
      el('p', { className: 'dt-subtitle' }, copy.subtitle),
    ]),
    el('div', { className: 'note-box' }, [
      el('strong', {}, `${copy.note} `),
      rows.hasStats === false ? el('span', {}, copy.noStats) : null,
    ].filter(Boolean)),
    // ★ 标签页（方案 A，2026-12-05 task-40）：点标签切换，**绝不左右并排**。
    //   面板只有 ~600px 宽 ⇒ 两块内容必须上下切换，不能并排。
    el('div', { className: 'dt-tabs', role: 'tablist', 'aria-label': copy.tabsLabel }, [
      el('button', {
        type: 'button',
        className: 'dt-tab',
        role: 'tab',
        id: 'dt-tab-stats',
        'aria-selected': activeTab === 'stats' ? 'true' : 'false',
        'aria-controls': 'dt-pane-stats',
        'data-action': 'tab',
        'data-pane': 'stats',
      }, copy.tabStats),
      el('button', {
        type: 'button',
        className: 'dt-tab',
        role: 'tab',
        id: 'dt-tab-tools',
        'aria-selected': activeTab === 'tools' ? 'true' : 'false',
        'aria-controls': 'dt-pane-tools',
        'data-action': 'tab',
        'data-pane': 'tools',
      }, [
        el('span', { className: 'dt-tab-label' }, copy.tabTools),
        el('span', { className: 'dt-tab-sep' }, '·'),
        el('span', { className: 'dt-tab-count' },
          copy.tabToolsCount.replace('{n}', String(summary.selectedCount))),
      ]),
    ]),
    el('div', {
      className: 'dt-pane',
      id: 'dt-pane-stats',
      role: 'tabpanel',
      'aria-labelledby': 'dt-tab-stats',
      hidden: activeTab !== 'stats',
    }, [buildStatsPanel(state)]),
    el('div', {
      className: 'dt-pane',
      id: 'dt-pane-tools',
      role: 'tabpanel',
      'aria-labelledby': 'dt-tab-tools',
      hidden: activeTab !== 'tools',
    }, [panel]),
    el('p', { className: 'dt-foot' }, copy.footHint),
  ]);
}

/* ───────────────────────── 渲染器 ───────────────────────── */

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** HTML 转义（页面所有文本都走这里，避免把包名/工具名当标记解析）。 */
export function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

/**
 * 把视图模型渲染成 HTML 字符串（预览用；也是 React 版结构的同源参照）。
 *
 * 注意 prop 名映射：视图模型用的是 React 风格的 prop（className / htmlFor），
 * 渲染成 HTML 字符串时必须翻译回 HTML 的属性名（class / for），
 * 否则预览页**一条 CSS 都匹配不上**（踩过：整页裸奔）。
 *
 * @param {object} vm
 */
export function renderToHtml(vm) {
  if (vm == null) return '';
  if (typeof vm === 'string' || typeof vm === 'number') return escapeHtml(vm);
  if (Array.isArray(vm)) return vm.map(renderToHtml).join('');
  const props = vm.props || {};
  const attrs = [];
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'children') continue;
    if (key === 'key') continue;        // React 的 key 不是 HTML 属性
    if (key === 'checked') {
      if (value) attrs.push('checked');
      continue;
    }
    if (key === 'indeterminate') {
      // ★★ 半选态（2026-12-05 task-43）：HTML 的 indeterminate **不是属性** ——
      //   写进标签里（indeterminate="true"）页面上一丁点效果都没有。
      //   它是 DOM 属性，只能挂载后用 `element.indeterminate = true` 设。
      //   ⇒ 这里只把「意图」记成 data-indeterminate，由预览脚本在挂载后落上去。
      if (value) attrs.push('data-indeterminate="true"');
      continue;
    }
    if (key === 'selected') {
      if (value) attrs.push('selected');
      continue;
    }
    if (key === 'hidden') {
      attrs.push('hidden');
      continue;
    }
    if (key === 'value') {
      attrs.push(`value="${escapeHtml(value)}"`);
      continue;
    }
    // React 风格的 prop 名 → HTML 属性名
    const attr = key === 'className' ? 'class' : key === 'htmlFor' ? 'for' : key;
    attrs.push(`${attr}="${escapeHtml(value)}"`);
  }
  const open = `<${vm.tag}${attrs.length ? ' ' + attrs.join(' ') : ''}>`;
  if (vm.tag === 'input') return open;
  const inner = (vm.children || []).map(renderToHtml).join('');
  return `${open}${inner}</${vm.tag}>`;
}

/**
 * 把视图模型渲染成 React 元素。
 *
 * 事件怎么接：视图模型里的交互节点带 `data-action`，这里的适配器按 action 找处理器。
 * 这样**结构只有一份**（视图模型），事件只是两个薄适配器各自接一次。
 *
 * @param {any} React 浏览器模块表里的 react
 * @param {Record<string, (event: any) => void>} handlers
 */
export function createReactRenderer(React, handlers = {}) {
  const h = React.createElement;
  const handlerFor = (action) => (typeof handlers[action] === 'function' ? handlers[action] : undefined);

  function toElement(vm) {
    if (vm == null || vm === false) return null;
    if (typeof vm === 'string' || typeof vm === 'number') return vm;
    if (Array.isArray(vm)) return vm.map(toElement);
    const props = { ...(vm.props || {}) };
    const action = props['data-action'];
    if (action) {
      const onChange = handlerFor(action);
      if (onChange) {
        if (vm.tag === 'input' || vm.tag === 'select') props.onChange = onChange;
        else if (vm.tag === 'button') props.onClick = onChange;
      }
    }
    // ★★ 半选态（2026-12-05 task-43）：indeterminate 是 **DOM 属性**，不是 HTML 属性 ——
    //   React 不会把它当属性透传（真写进标签里页面上一丁点效果也没有）。
    //   ⇒ 用 ref 回调在元素挂上之后设 `node.indeterminate`。
    //   ⚠ 必须**两个方向都设**（true / false）：React 会复用同一个 DOM 节点，
    //     只设 true 的话，从「半选」变成「全选」后那个 true 会留在节点上（显示成减号）。
    if (vm.tag === 'input' && typeof props.indeterminate === 'boolean') {
      const want = props.indeterminate;
      delete props.indeterminate;
      props.ref = (node) => { if (node) node.indeterminate = want; };
    }
    const children = (vm.children || []).map(toElement);
    if (children.length === 1) props.children = children[0];
    else if (children.length > 1) props.children = children;
    return h(vm.tag, props);
  }

  return toElement;
}

/* ───────────────────────── 宿主接线 ───────────────────────── */

/**
 * 保存的**唯一入口**：先过保存闸，再走 saveResidentConfig 的四条通道。
 *
 * ★ 为什么要有这一层（2026-12-05 task-33）：
 *   saveResidentConfig 只管「写进哪条通道」，它**不知道页面上显示的东西是不是真的**。
 *   那天的真事故就是它造成的：页面把错的勾选显示出来，用户点保存，它照单全收写进配置
 *   （residentTools 1 条 → 66 条）。
 *   ⇒ 闸必须落在**调用方与写入之间**：实时归属数据没到 ⇒ 拒绝保存并说清原因，
 *   **一个字都不写**（绝不静默写）。
 *
 * ★ 页面（ResidentSection.save）走的就是这个入口；自检也直接调它。
 *
 * @param {object} ctx
 * @param {{packages: string[], tools: string[]}} selection
 * @param {{ write?: (values: object) => any, fetch?: Function, route?: string, copy?: object }} [options]
 * @returns {Promise<{ok: boolean, channel?: string, reason?: string, path?: string}>}
 */
export async function saveResidentConfigGuarded(ctx, selection, options = {}) {
  const guard = liveOwnershipGuard(options.copy);
  if (!guard.ok) {
    // ★ 一个字都不写：通道一条都不碰，直接把「为什么不给存」交回去。
    return { ok: false, channel: 'guard', reason: guard.reason };
  }
  return saveResidentConfig(ctx, selection, options);
}

/**
 * 把「勾选」写进宿主配置文档 —— **失败时要说清断在哪一环**。
 *
 * 四条路，按顺序试：
 *   ① 宿主表单（客户端路径）：ctx.configForms.get(ENTRY_ID).set(field, value)
 *   ② **宿主侧插件路由**（★ 浏览器唯一走得通的那条，task-59）：
 *      fetch('/dsh-tool-visibility/settings') —— 路由在**宿主进程**里跑，
 *      里面才调 ctx.get('configEditor').edit(ctx.fiber.entry, …)。
 *   ③ 宿主编辑器（宿主侧路径）：ctx.get('configEditor').edit(ctx.fiber.entry, ...)
 *      —— 浏览器半侧**永远拿不到**它（它是宿主进程里的服务）；保留这一路是为了把断点说清楚。
 *   ④ 自己的退路：写 <dataDir>/config.json（不依赖宿主的表单 / 编辑器）
 *
 * ★ 为什么 reason 要写全（2026-12-01）：
 *   以前三条路失败时**返回同一句话**（「本部署没有接受这些值」），拿到提示的人
 *   根本不知道断在表单、编辑器还是退路上 —— 于是只能靠猜。
 *   现在每条路的结果都进 reason，一眼能定位。
 *
 * ★ 为什么 ② 是关键的那条（task-59）：
 *   宿主表单服务**只接受标了 `volatile` 的字段**
 *   （app.asar → @deepseek-ai/dsh-settings/src/schema.ts：volatileForm / isVolatilePath；
 *     写入非 volatile 字段直接抛 `Config field "X" is not volatile`）。
 *   本插件的 residentPackages / residentTools 自 task-58 起标了 volatile ⇒ ① 有望走通；
 *   但**写回配置的唯一官方通道 configEditor.edit() 只活在宿主进程里**，浏览器拿不到 ——
 *   所以浏览器那条路必须由**宿主代劳**：宿主注册一条 HTTP 路由，浏览器 fetch 它。
 *   路由没注册成功时页面会**如实报「路由没就绪」**，绝不假装保存（抄 dsh-before-code）。
 *
 * @param {object} ctx
 * @param {{packages: string[], tools: string[]}} selection
 * @param {{ write?: (values: object) => any, fetch?: Function, route?: string }} [options]
 *        注入本地退路的写入函数（宿主侧提供）与 fetch 替身（自检脚本用）
 * @returns {Promise<{ok: boolean, channel?: string, reason?: string, path?: string}>}
 */
export async function saveResidentConfig(ctx, selection, options = {}) {
  const next = selectionToConfig(selection);
  const notes = [];

  // ── ① 宿主表单 ───────────────────────────────────────────────────────────
  const form = ctx?.configForms?.get?.(ENTRY_ID);
  if (!ctx?.configForms) {
    notes.push('表单：宿主没有提供 configForms');
  } else if (!form) {
    notes.push(`表单：宿主表单未找到（configForms 里没有 ${ENTRY_ID}）`);
  } else if (typeof form.set !== 'function') {
    notes.push('表单：找到了宿主表单，但它没有 set 方法');
  } else {
    try {
      const a = await form.set(CONFIG_KEY_PACKAGES, next[CONFIG_KEY_PACKAGES]);
      const b = await form.set(CONFIG_KEY_TOOLS, next[CONFIG_KEY_TOOLS]);
      if (a !== false && b !== false) {
        return { ok: true, channel: 'config-form', reason: '宿主表单已接受' };
      }
      notes.push(`表单：写入被拒（set(${CONFIG_KEY_PACKAGES})=${String(a)}, set(${CONFIG_KEY_TOOLS})=${String(b)}）`
        + '——宿主表单只接受标了 volatile 的字段');
    } catch (error) {
      notes.push(`表单：抛错 ${String(error?.message || error)}`);
    }
  }

  // ── ② 宿主侧插件路由（★ 浏览器唯一走得通的那条，task-59）──────────────────
  //   路由在**宿主进程**里跑，里面才调 configEditor.edit(entry, …)；
  //   浏览器半侧自己 ctx.get('configEditor') 永远拿不到（那是宿主进程里的服务）。
  const routed = await saveResidentConfigViaRoute(ctx, next, options);
  if (routed.ok) {
    return { ok: true, channel: 'plugin-route', reason: routed.reason };
  }
  notes.push(`插件路由：${routed.reason}`);

  // ── ③ 宿主编辑器（宿主侧路径；浏览器半侧拿不到，保留是为了把断点说清楚）──
  const entry = ctx?.fiber?.entry;
  const editor = ctx?.get?.('configEditor');
  if (entry === undefined) {
    notes.push('编辑器：拿不到宿主配置项（ctx.fiber.entry 为空）');
  } else if (!editor) {
    notes.push('编辑器：宿主编辑器未找到（ctx.get(\'configEditor\') 拿不到 —— 浏览器半侧拿不到宿主侧服务）');
  } else if (typeof editor.edit !== 'function') {
    notes.push('编辑器：找到了宿主编辑器，但它没有 edit 方法');
  } else {
    try {
      await editor.edit(entry, (current) => ({ ...current, ...next }));
      return { ok: true, channel: 'config-editor', reason: '宿主编辑器已接受' };
    } catch (error) {
      notes.push(`编辑器：抛错 ${String(error?.message || error)}`);
    }
  }

  // ── ④ 自己的退路：写本地配置文件 ─────────────────────────────────────────
  const fallback = await saveResidentConfigFallback(ctx, selection, options);
  if (fallback.ok) {
    return {
      ok: true,
      channel: 'local-config',
      path: fallback.path,
      reason: `宿主表单、插件路由与宿主编辑器都没接受，已写入本地配置 ${fallback.path}`,
    };
  }
  notes.push(`本地退路：${fallback.reason}`);
  return { ok: false, channel: 'none', reason: notes.join('；') };
}

/**
 * 走**宿主侧插件路由**保存（浏览器半侧唯一能写进宿主配置的那条路，task-59）。
 *
 * ★ 为什么需要它：
 *   写回宿主配置的唯一官方通道是 `ctx.fiber.entry` + `ctx.get('configEditor').edit(...)`，
 *   而它**只活在宿主进程里** —— 浏览器拿不到。所以宿主自己注册一条 HTTP 路由
 *   （lib/settings-route.js，照抄 dsh-before-code），浏览器 fetch 它，路由里才调 configEditor。
 *
 * ★ 失败时**如实说**（不许假装保存）：
 *   - 连不上（fetch 抛错） ⇒ 路由没就绪（宿主没注册，或注册失败）；
 *   - 404 / 响应不是 JSON ⇒ 路由没就绪（那条路径上什么都没有）；
 *   - 路由回了 ok:false ⇒ 把宿主给的 error/detail 原样带出来。
 *   这三种都**不是**「已保存」，页面会显示失败并说明断在哪一环。
 *
 * @param {object} ctx
 * @param {Record<string, unknown>} values 键 → 新值（只有白名单里的两个键会被路由收下）
 * @param {{ fetch?: Function, route?: string }} [options]
 * @returns {Promise<{ok: boolean, reason: string, value?: unknown}>}
 */
export async function saveResidentConfigViaRoute(ctx, values, options = {}) {
  const route = typeof options.route === 'string' && options.route !== ''
    ? options.route
    : SETTINGS_ROUTE_PATH;
  const fetchImpl = typeof options.fetch === 'function'
    ? options.fetch
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchImpl) {
    return { ok: false, reason: '当前环境没有 fetch（只有浏览器半侧才有）' };
  }
  let response;
  try {
    response = await fetchImpl(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ changes: values }),
    });
  } catch (error) {
    return {
      ok: false,
      reason: `宿主侧设置路由没就绪（连不上 ${route}）：${String(error?.message || error)}`,
    };
  }
  const status = Number(response?.status ?? 0);
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (status === 404 || body === null || typeof body !== 'object') {
    return {
      ok: false,
      reason: `宿主侧设置路由没就绪（${route} 上没有这条路由：HTTP ${status || '无响应'}）`,
    };
  }
  if (body.ok !== true) {
    return {
      ok: false,
      reason: `宿主侧设置路由回了失败：${body.detail || body.error || `HTTP ${status}`}`,
    };
  }
  return { ok: true, reason: `插件路由已接受（${route}）`, value: body.value ?? null };
}

/**
 * 自己的退路：把勾选写进 <dataDir>/config.json（**不依赖宿主的表单 / 编辑器**）。
 *
 * ★ 为什么写入动作要由宿主侧执行：
 *   设置页跑在**浏览器半侧**（lib/client.js 是 classic script），浏览器拿不到文件系统；
 *   能写盘的是宿主进程里的 lib/policy.js（writeLocalConfig，原子写 + 读旧合并）。
 *   所以这里只负责「找写入桥并调用它」；桥没有时**如实说清缺什么**，绝不假装保存成功。
 *
 * ★ 桥从哪儿来（三处任选其一，谁先到谁算）：
 *   - options.write(values)                     —— 调用方直接注入（自检脚本用这个）
 *   - ctx.localConfigWriter(values)             —— 宿主侧注册的本插件服务
 *   - ctx.remote.<name>.writeConfig(values)     —— 宿主 remote 通道
 *
 * @param {object} ctx
 * @param {{packages: string[], tools: string[]}} selection
 * @param {{ write?: (values: object) => any }} [options]
 * @returns {Promise<{ok: boolean, path?: string, reason: string}>}
 */
export async function saveResidentConfigFallback(ctx, selection, options = {}) {
  const values = selectionToConfig(selection);
  let writer = typeof options.write === 'function' ? options.write : null;
  if (!writer && typeof ctx?.localConfigWriter === 'function') {
    writer = ctx.localConfigWriter;
  }
  if (!writer) {
    try {
      const remote = ctx?.remote;
      for (const name of ['dshDynamicTools', 'dynamicTools']) {
        const candidate = remote?.[name];
        if (candidate && typeof candidate.writeConfig === 'function') {
          writer = (payload) => candidate.writeConfig(payload);
          break;
        }
      }
    } catch {
      /* remote 取不到就当没有桥 */
    }
  }
  if (!writer) {
    return {
      ok: false,
      path: '',
      reason: '没有宿主侧写入桥（浏览器半侧拿不到文件系统）—— 需要宿主侧把 writeLocalConfig 接出来',
    };
  }
  try {
    const result = await writer(values, options);
    if (result && result.ok === false) {
      return { ok: false, path: result.path || '', reason: `写入失败：${result.error || '未知错误'}` };
    }
    return { ok: true, path: result?.path || '', reason: '已写入本地配置' };
  } catch (error) {
    return { ok: false, path: '', reason: `写入抛错：${String(error?.message || error)}` };
  }
}

/**
 * 设置页导航列里的那个小图标（settings.section.icon）。
 *
 * 宿主按 { only: row.id } 取它 ⇒ 注册时用的 id 必须和页面**一字不差**。
 * 画的是「两根滑杆」：一长一短、两个滑块 —— 一眼就是「挑哪些工具常驻」。
 *
 * @param {any} React 浏览器半侧的 React（宿主 require('react') 给的）
 * @returns {(iconProps: {size?: number, active?: boolean}) => any} 图标组件
 */
export function createNavIcon(React) {
  return function DynamicToolsNavIcon(iconProps) {
    if (!React) return null;
    const size = typeof iconProps?.size === 'number' ? iconProps.size : 16;
    return React.createElement(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { display: 'block', opacity: iconProps?.active === false ? 0.75 : 1 },
      },
      React.createElement('path', { key: 'track-top', d: 'M4 8h10M18 8h2' }),
      React.createElement('circle', { key: 'knob-top', cx: 16, cy: 8, r: 2 }),
      React.createElement('path', { key: 'track-bottom', d: 'M4 16h4M12 16h8' }),
      React.createElement('circle', { key: 'knob-bottom', cx: 10, cy: 16, r: 2 }),
    );
  };
}

/**
 * 注册设置页（settings.section slot）。
 *
 * 官方约定（出处见报告）：
 *   ctx.slots.inject('settings.section', () => ctx.slots.register({
 *     name: 'settings.section', id: <本插件自己的 id>, order: <导航顺序>,
 *     label: () => <本地化标题>, locale: <命名空间>, inject: () => <给组件的 props>,
 *   }, <组件>));
 *
 * @param {object} ctx 客户端 ctx（需要 slots / locale / configForms）
 * @param {object} deps
 * @param {unknown} [deps.snapshot] usage-raw.json 的内容（统计面板用）
 * @param {string} [deps.locale] 'zh' | 'en'
 * @param {any} [deps.React]
 * @returns {() => void} disposer
 */
export function registerSettingsSection(ctx, deps = {}) {
  const React = deps.React;
  const copy = deps.locale === 'en' ? { ...PAGE_COPY, ...PAGE_COPY_EN } : PAGE_COPY;
  // 兜底行：宿主实时清单还没到手（或压根拿不到）时先渲染这 6 条 —— 页面不白屏。
  const fallbackRows = buildRows(deps.snapshot, undefined, deps.verdicts);
  const snapshot = deps.snapshot || null;

  // ★ 字典注册失败**不许**连累设置页（2026-12-05 task-26）：
  //   字典只决定「导航标题用哪种语言」，注册不上就退回源码里的中文常量；
  //   但这一段一旦抛错，后面的 settings.section 注册根本不会执行 ——
  //   表现是「设置页那一列里没有这一项」，而且**什么报错都没有**。
  ctx.effect?.(() => {
    try {
      ctx.locale?.register?.(NS, { zh: PAGE_COPY, en: PAGE_COPY_EN });
    } catch (error) {
      console.error('[dsh-tool-visibility] locale dictionary failed to register (page unaffected):', error);
    }
  }, 'dsh-tool-visibility: settings dictionaries');

  // 取词：宿主 locale 优先，取不到就用源码里的常量。
  // ★ 绝不返回空字符串 —— 空的导航标题在设置页那一列里看起来就**像没有这一项**。
  // ★★ 2026-12-05（task-28）：bind **每次现取**，不缓存到闭包外 ——
  //   宿主契约写明「A thunk is re-read on every projection」：语言服务在注册那一刻
  //   可能还没就绪，缓存住就会整个会话都拿不到词（切语言也不跟随）。
  const t = (key) => {
    const fallback = copy[key] || key;                 // 源码常量，永远非空
    try {
      const bound = ctx.locale?.bind ? ctx.locale.bind(NS) : null;
      const value = bound ? bound(key) : undefined;
      if (typeof value === 'string' && value.trim() !== '') return value;
    } catch {
      // locale 没就绪 / 取词抛错 → 落到兜底
    }
    return fallback;
  };

  const Component = React
    ? function ResidentSection(props) {
      const [query, setQuery] = React.useState('');
      // ★★★ 2026-12-06（task-67）：页面显示的勾**由宿主那份权威配置算出来**。
      //   首帧还没有宿主那份 ⇒ 先用客户端表单快照兜底（页面不白屏），
      //   宿主那份到了就用它重算（见下面那个 useEffect）。
      const [selection, setSelection] = React.useState(() => residentSelection(null, props.config));
      // ★ 用户动过勾选之后，宿主那份配置到了也**不许**覆盖用户的编辑。
      const editedRef = React.useRef(false);
      const [status, setStatus] = React.useState('');
      const [saving, setSaving] = React.useState(false);
      const [statsDays, setStatsDays] = React.useState(5);
      const [statsExpanded, setStatsExpanded] = React.useState(false);
      const [statsResult, setStatsResult] = React.useState(null);
      const [statsAttempted, setStatsAttempted] = React.useState(false);
      // ★ 2026-12-05（task-40）：标签页 / 一键勾选 / 自动展开 / 统计表铺开
      const [activeTab, setActiveTab] = React.useState('tools');
      const [quickPick, setQuickPick] = React.useState(0);
      const [quickPickNote, setQuickPickNote] = React.useState('');
      // ★ 2026-12-05（task-43）：**程序不再自动展开任何组** ⇒ 这个名单一直是空的。
      //   它保留着是给「将来要程序化展开某个组」用的通道；
      //   现在为空 ⇒ React 不会去写 DOM 上的 open 属性
      //   ⇒ **用户手动展开的组，重画后仍然开着**（实测过）。
      const [expandedGroupIds, setExpandedGroupIds] = React.useState([]);
      const [statsAllOpen, setStatsAllOpen] = React.useState(false);
      // 包列表：先渲染兜底那 6 条，宿主实时清单到手后再换成完整列表。
      const [rows, setRows] = React.useState(() => fallbackRows);
      // ★ 保存闸状态（2026-12-05 task-33）：
      //   首帧显示的是**兜底 / 烘进去那份**名单，实时数据还没到 ⇒ 不许保存。
      //   ★ **每次渲染现算**，不另开一个 useState：闸读的是模块级的实时归属标记，
      //     实时数据一到就跟着 setRows 那次重渲染一起刷新（多一个 useState 只会
      //     让「最后一个 useState 是谁」这种假设变脆）。
      const saveGuard = liveOwnershipGuard(copy);

      // 向宿主要实时插件清单（异步）。拿到 → 换成完整列表；拿不到 → 保持兜底，页面不白屏。
      React.useEffect(() => {
        let alive = true;
        loadLiveRows(props.ctx || ctx, snapshot, deps.verdicts).then((next) => {
          if (!alive) return;
          if (next) setRows(next);
          // ★★★ 2026-12-06（task-67）：宿主那份权威配置到了 ⇒ 页面显示的勾**由它算出来**
          //   （不再拿客户端表单快照当真相 —— 那份可能已经过期，
          //     于是「取消勾选保存后重开又显示成勾上」）。
          //   ★ 用户已经动过勾选的话，不许覆盖用户的编辑。
          const host = getHostResidentConfig();
          if (host && !editedRef.current) setSelection(residentSelection(host, props.config));
        });
        return () => { alive = false; };
      }, []);

      const handlers = {
        search: (event) => setQuery(event.target.value),
        'stats-days': (event) => setStatsDays(Number(event.target.value) || 5),
        'stats-toggle': () => setStatsExpanded((prev) => !prev),
        'stats-expand-all': () => setStatsAllOpen((prev) => !prev),
        // ★ 标签切换（方案 A）：点哪个下面显示哪一块，另一块整个收起。
        tab: (event) => {
          const node = event.target && event.target.closest
            ? event.target.closest('[data-pane]')
            : null;
          const pane = node ? node.getAttribute('data-pane') : null;
          if (pane !== 'stats' && pane !== 'tools') return;
          setActiveTab(pane);
          // 切到「调用统计」⇒ 统计面板自动展开（否则切过去只看到一行标题）。
          if (pane === 'stats') setStatsExpanded(true);
        },
        // ★ 一键勾选前 N 名（**绝不自动保存** —— 只改勾选，不写配置）。
        'quick-pick': (event) => {
          const want = Number(event.target.value) || 0;
          if (!want) return;                       // 「（不选）」= 不动
          const names = rankedToolNames(rows, statsResult, want);
          if (!names.length) {
            setQuickPickNote(copy.quickPickNoData);
            return;
          }
          setSelection((prev) => applyQuickPick(prev, rows, names));
          editedRef.current = true;
          setQuickPick(want);
          // ★★ 2026-12-05（task-43）：**不再自动展开相关分组** ——
          //   产品负责人原话：「都不用默认展开，都是默认折叠」。
          //   勾完看到的是一排折叠的组 + 半选态标记 + 「已勾 n」文字。
          //   （以前这里 setExpandedGroupIds(groupIdsForTools(rows, names))）
          const note = copy.quickPickDone
            .replace('{n}', String(want))
            .replace('{count}', String(names.length));
          setQuickPickNote(note);
          setStatus(note);
        },
        'stats-run': () => {
          const result = computeStats(snapshot, statsDays);
          setStatsAttempted(true);
          setStatsResult(result);
          setStatsExpanded(true);
        },
        toggle: (event) => {
          const target = event.target;
          const id = target.getAttribute('data-id');
          const kind = target.getAttribute('data-kind');
          // ★ 组行（2026-12-04 task-1）：列表一行一个能力组（kind=group），
          //   展开后每个工具一行（kind=group-tool）—— 两种都要能接上。
          const row = kind === 'group'
            ? (rows.groups || []).find((g) => g.id === id)
            : kind === 'group-tool'
              ? { kind: 'group-tool', id }
              : (kind === 'package' ? rows.packages : rows.tools).find((r) => r.id === id);
          if (!row) return;
          // ★ rows 传进去：「全选」要展开成具体名单，才知道取消的是哪一行（2026-12-04 task-109）。
          editedRef.current = true;
          setSelection((prev) => toggleSelection(prev, row, target.checked, rows));
        },
        reset: () => {
          // ★ 2026-12-04（task-109）：默认口径已是「全部常驻」⇒ 恢复默认 = 全选。
          //   「全选」按钮复用同一个动作（见 buildViewModel 里的说明）。
          editedRef.current = true;
          setSelection(selectionFromConfig({}));
          setStatus(copy.resetDone);
        },
        save: async () => {
          // ★ 保存闸（2026-12-05 task-33）：实时归属数据没到 ⇒ **拒绝保存**，
          //   绝不把「页面此刻显示为勾选的」写进配置（那天就是这么把 1 条写成 66 条的）。
          const guard = liveOwnershipGuard(copy);
          if (!guard.ok) {
            setStatus(guard.reason);
            return;
          }
          setSaving(true);
          setStatus(copy.saving);
          const result = await saveResidentConfigGuarded(props.ctx, selection, { copy });
          setSaving(false);
          setStatus(result.ok
            // 走本地退路时要说清「什么时候生效」：本地文件是插件装载时读的。
            // 其余通道也要**点名走的哪条**（宿主表单 / 插件路由 / 宿主编辑器）——
            // 不知道走的哪条就只能猜（task-59）。
            ? `${result.channel === 'local-config' ? copy.savedLocal : copy.saved}`
              + `${result.reason ? ` (${result.reason})` : ''}`
            : (result.channel === 'guard'
              // 被保存闸拦下的：说清「为什么不给存」，别套「本部署没有接受这些值」。
              ? result.reason
              : `${copy.saveFailed}${result.reason ? ` (${result.reason})` : ''}`));
        },
      };

      const vm = buildViewModel({
        rows, selection, query, copy, status, saving,
        statsDays, statsExpanded, statsResult, statsAttempted,
        saveGuard,
        activeTab, quickPick, quickPickNote, expandedGroupIds, statsAllOpen,
        snapshotGeneratedAt: snapshot?.generatedAt || '',
      });

      const toElement = createReactRenderer(React, handlers);

      return React.createElement(
        'div',
        { className: 'dt-resident-host' },
        toElement(vm),
      );
    }
    : null;

  if (!Component) return () => {};

  // ★ 页面与它的导航图标在**同一个 inject 回调**里注册（2026-12-05 task-26）：
  //   宿主用 renderSlot('settings.section.icon', …, { only: row.id }) 取图标，
  //   两个 id 必须一字不差 —— 放进同一个回调，配对就是结构性的，不是靠约定。
  return ctx.slots.inject('settings.section', () => {
    const disposers = [];

    // ★ 图标**先**注册、页面**后**注册（2026-12-05 task-26）：
    //   真实宿主按 slot 名分开存（settings.section / settings.section.icon），
    //   顺序无所谓；但插件自检里那个「只认最后一次 register」的简化宿主替身
    //   （scripts/verify-inventory.mjs）会把最后一次注册的组件当成页面组件 ——
    //   图标要是后注册，那替身渲染的是图标，页面就没了。
    //   ⇒ 顺序摆成「图标先、页面后」，两边都对。
    //   图标注册在**同一个 id**（SECTION_ID）下；图标挂不上不影响页面本身。
    try {
      const iconInject = ctx.slots.inject('settings.section.icon', () => {
        const iconDisposer = ctx.slots.register({
          name: 'settings.section.icon',
          id: SECTION_ID,
          locale: NS,
        }, createNavIcon(React));
        return () => iconDisposer?.();
      });
      if (typeof iconInject === 'function') disposers.push(iconInject);
    } catch (error) {
      console.error('[dsh-tool-visibility] settings nav icon failed to register (page unaffected):', error);
    }

    disposers.push(ctx.slots.register({
      name: 'settings.section',
      id: SECTION_ID,
      order: 38,
      label: () => t('navLabel'),
      locale: NS,
      inject: () => ({
        ctx,
        config: ctx.configForms?.get?.(ENTRY_ID)?.getSnapshot?.()?.value ?? null,
        rows: fallbackRows,
        copy,
      }),
    }, Component));

    return () => {
      for (const dispose of disposers) {
        try {
          dispose?.();
        } catch {
          // 卸载时抛错不该影响别的清理
        }
      }
    };
  });
}

/**
 * 浏览器半侧的模块工厂（官方形状：window.__ModuleLoader__.load({ id, factory })）。
 *
 * factory 返回 { inject: [...], apply(ctx) }；apply 里注册上面的设置页。
 * React 从浏览器的模块表里取（不重复装 React、不引 CDN）。
 *
 * @param {object} [deps]
 * @param {unknown} [deps.snapshot]
 * @returns {{id: string, factory: (require: (s: string) => any) => object}}
 */
export function createClientModule(deps = {}) {
  return {
    id: 'dsh-tool-visibility',
    factory(require) {
      const React = require('react');
      return {
        // 'remote' + 'remote.pluginInventory'：向宿主要实时插件清单（包列表的唯一权威来源）。
        // 官方内置的「插件」设置页用的就是这一对（'slots','locale','remote','remote.pluginInventory','modules'）。
        inject: ['slots', 'locale', 'configForms', 'remote', 'remote.pluginInventory'],
        apply(ctx) {
          console.info('[dsh-tool-visibility] client loaded', { slots: !!ctx?.slots, locale: !!ctx?.locale, configForms: !!ctx?.configForms, remote: !!ctx?.remote, pluginInventory: !!ctx?.remote?.pluginInventory });
          // 样式进 document.head（只进一次，卸载时移除）——
          // React 版不自带 <style>，CSS 放在组件里会被 React 反复 diff。
          let style = null;
          if (typeof document !== 'undefined' && document.head) {
            style = document.createElement('style');
            style.textContent = PAGE_CSS;
            document.head.appendChild(style);
            ctx.effect?.(() => () => style.remove(), 'dsh-tool-visibility: settings styles');
          }
          ctx.effect(() => registerSettingsSection(ctx, {
            React,
            snapshot: deps.snapshot,
            // ★ 运行时扫描的包判定表（包名 → owner/absent/unknown）。
            //   设置页用它判「这个包装在这台机器上吗」——
            //   宿主清单里没有**不等于**包不存在（dsh-ops 就是这种：装着、跑着，
            //   只是它的入口有 40 多条 exports，扫描器读不动 ⇒ verdict = unknown）。
            verdicts: deps.verdicts,
          }),
            'dsh-tool-visibility: settings page');
        },
      };
    },
  };
}

/* ───────────────────────── 样式 ───────────────────────── */

/**
 * 页面样式。设计稿 docs/settings-design-final.html 的视觉照搬，
 * 另加两条按 modern-web-guidance 检索结果补的东西：
 *   - 滚动提示阴影（scrollability-affordance-hints）：滚动容器自己是 scroll-state 容器，
 *     阴影画在 ::before/::after 上，不加任何 DOM 元素；不支持 scroll-state 的浏览器走
 *     scroll-driven animation 兜底，再不行就用背景色渐变兜底。
 *   - 粘性分区标题（state-aware-sticky-headers）：sticky 元素自己声明 container-name，
 *     并给滚动容器加 scroll-padding-top，聚焦项不会被粘性标题挡住（WCAG 2.4.11）。
 */
export const PAGE_CSS = `
.dt-resident .wrap { max-width: 640px; margin: 0 auto; padding: 1rem; }
@media (min-width: 768px) { .dt-resident .wrap { padding: 2rem 1rem; } }
.dt-resident {
  --bg: oklch(0.985 0.002 260); --fg: oklch(0.18 0.01 260); --card: oklch(1 0 0);
  --border: oklch(0.92 0.005 260); --muted: oklch(0.96 0.004 260);
  --muted-fg: oklch(0.55 0.01 260); --primary: oklch(0.55 0.18 265);
  --primary-fg: oklch(0.99 0 0); --radius: 0.75rem;
  font-family: "Inter", -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  color: var(--fg); line-height: 1.6;
}
.dt-resident .dt-intro { margin-bottom: 1.25rem; }
.dt-resident .dt-title { font-size: 1.35rem; margin: 0 0 0.3rem; }
.dt-resident .dt-subtitle { color: var(--muted-fg); margin: 0; font-size: 0.83rem; }
.dt-resident .note-box {
  background: oklch(0.97 0.02 265); border-left: 3px solid var(--primary);
  padding: 0.8rem 1rem; border-radius: 0 0.45rem 0.45rem 0;
  margin-bottom: 1.25rem; font-size: 0.83rem; color: var(--muted-fg);
}
.dt-resident .note-box strong { color: var(--fg); }
.dt-resident .panel {
  background: var(--card); border: 1px solid var(--border); border-radius: var(--radius);
  overflow: hidden; box-shadow: 0 1px 2px oklch(0 0 0 / 0.04), 0 4px 16px oklch(0 0 0 / 0.04);
  margin-bottom: 1.25rem;
}
.dt-resident .panel-head { padding: 1.1rem 1.1rem 0.9rem; border-bottom: 1px solid var(--border); }
.dt-resident .panel-head-row { display: flex; justify-content: space-between; align-items: center; gap: 0.75rem; margin-bottom: 0.7rem; }
.dt-resident .panel-title { font-size: 0.9rem; font-weight: 600; }
.dt-resident .search-wrap { position: relative; }
.dt-resident .search-box {
  width: 100%; padding: 0.7rem 0.9rem; border: 1px solid var(--border);
  border-radius: 0.5rem; font-size: 0.9rem; background: var(--card); color: var(--fg);
  transition: border-color 150ms ease-out, box-shadow 150ms ease-out;
}
.dt-resident .search-box:focus {
  outline: none; border-color: var(--primary); box-shadow: 0 0 0 3px oklch(0.55 0.18 265 / 0.14);
}
.dt-resident .summary-bar {
  display: flex; gap: 1rem; align-items: center; padding: 0.7rem 1.1rem;
  background: oklch(0.97 0.02 265); border-bottom: 1px solid var(--border);
  font-size: 0.78rem; flex-wrap: wrap; justify-content: space-between;
}
.dt-resident .summary-num { font-weight: 700; color: var(--primary); }
.dt-resident .list-scroll {
  max-height: 420px; overflow-y: auto; overscroll-behavior: contain;
  container-type: scroll-state; container-name: dt-resident-list;
  scroll-padding-top: 2.2rem;
}
.dt-resident .list-scroll::-webkit-scrollbar { width: 10px; }
.dt-resident .list-scroll::-webkit-scrollbar-track { background: oklch(0.955 0.004 260); }
.dt-resident .list-scroll::-webkit-scrollbar-thumb {
  background: oklch(0.78 0.04 265); border-radius: 999px; border: 2px solid oklch(0.955 0.004 260);
}
.dt-resident .list-scroll::-webkit-scrollbar-thumb:hover { background: var(--primary); }
.dt-resident .list-scroll { scrollbar-width: thin; scrollbar-color: oklch(0.78 0.04 265) oklch(0.955 0.004 260); }
.dt-resident .list-scroll::before, .dt-resident .list-scroll::after {
  content: ""; display: block; position: sticky; block-size: 0.75rem; z-index: 1;
  pointer-events: none; opacity: 0; transition: opacity 0.2s;
}
.dt-resident .list-scroll::before {
  inset-block-start: 0; margin-block-end: -0.75rem;
  background: radial-gradient(farthest-side at 50% 0, rgb(0 0 0 / 0.15), transparent);
}
.dt-resident .list-scroll::after {
  inset-block-end: 0; margin-block-start: -0.75rem;
  background: radial-gradient(farthest-side at 50% 100%, rgb(0 0 0 / 0.15), transparent);
}
@container scroll-state(scrollable: block-start) { .dt-resident .list-scroll::before { opacity: 1; } }
@container scroll-state(scrollable: block-end) { .dt-resident .list-scroll::after { opacity: 1; } }
@supports not (container-type: scroll-state) {
  .dt-resident .list-scroll::before, .dt-resident .list-scroll::after {
    animation: dt-show-shadow linear both; animation-timeline: scroll();
  }
  .dt-resident .list-scroll::before { animation-range: 0 2rem; }
  .dt-resident .list-scroll::after { animation-direction: reverse; animation-range: calc(100% - 2rem) 100%; }
}
@keyframes dt-show-shadow { to { opacity: 1; } }
@supports not ((container-type: scroll-state) or (animation-timeline: scroll())) {
  .dt-resident .list-scroll {
    background:
      linear-gradient(var(--card) 30%, transparent) top / 100% 2.5rem no-repeat local,
      linear-gradient(transparent, var(--card) 70%) bottom / 100% 2.5rem no-repeat local,
      radial-gradient(farthest-side at 50% 0, rgb(0 0 0 / 0.15), transparent) top / 100% 0.75rem no-repeat,
      radial-gradient(farthest-side at 50% 100%, rgb(0 0 0 / 0.15), transparent) bottom / 100% 0.75rem no-repeat,
      var(--card);
  }
}
.dt-resident .row {
  display: flex; align-items: flex-start; gap: 0.7rem; padding: 0.7rem 1.1rem;
  border-bottom: 1px solid var(--border); transition: background 120ms ease-out;
  /* ★ 2026-12-05（task-25）：这一行**不再整行可点**（勾选框不再被 <label> 包着）
     ⇒ 行本身不该再摆成 pointer 的样子，只有勾选框那个小方块可点。 */
}
.dt-resident .row:last-child { border-bottom: none; }
.dt-resident .row:hover { background: oklch(0.975 0.012 265); }
.dt-resident .row input[type="checkbox"] {
  width: 1.05rem; height: 1.05rem; margin-top: 0.25rem; accent-color: var(--primary);
  cursor: pointer; flex-shrink: 0;
}
/* ★ 灰掉的勾选框（锁死的基础能力 / 宿主不让收的工具）—— 别让它看起来还能点。 */
.dt-resident .row input[type="checkbox"]:disabled {
  cursor: not-allowed; opacity: 0.45;
}
.dt-resident .row-main { flex: 1; min-width: 0; }
.dt-resident .row-title {
  font-size: 0.88rem; font-weight: 550; display: flex; align-items: center;
  gap: 0.35rem; flex-wrap: wrap; line-height: 1.35;
}
.dt-resident .row-meta {
  color: var(--muted-fg); font-size: 0.73rem; margin-top: 0.1rem;
  display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: center;
}
.dt-resident .row-tool-name { font-size: 0.82rem; color: var(--fg); }
.dt-resident .badge {
  display: inline-block; font-size: 0.63rem; font-weight: 600; padding: 0.05rem 0.36rem;
  border-radius: 0.22rem; letter-spacing: 0.01em; white-space: nowrap;
}
.dt-resident .badge-solid { background: oklch(0.93 0.06 75); color: oklch(0.42 0.13 75); }
.dt-resident .badge-standalone { background: oklch(0.94 0.005 260); color: oklch(0.45 0.01 260); }
/* ★ 归属异常徽标（映射指向了不存在的包）—— 与「官方/非官方」那套标签无关。 */
.dt-resident .badge-anomaly { background: oklch(0.94 0.06 25); color: oklch(0.45 0.17 25); }
.dt-resident .pkg-name { font-family: "JetBrains Mono", ui-monospace, monospace; font-size: 0.73rem; color: var(--muted-fg); }
.dt-resident .section-label {
  font-size: 0.68rem; font-weight: 700; letter-spacing: 0.05em; color: var(--muted-fg);
  padding: 0.55rem 1.1rem 0.35rem; background: oklch(0.975 0.008 260);
  border-bottom: 1px solid var(--border); position: sticky; top: 0; z-index: 2;
  display: flex; align-items: center; gap: 0.4rem;
  container-type: scroll-state; container-name: dt-resident-section;
}
.dt-resident .section-label::after { content: ''; flex: 1; height: 1px; background: var(--border); }
.dt-resident .section-hint {
  font-size: 0.68rem; color: var(--muted-fg); line-height: 1.4;
  padding: 0.3rem 1.1rem 0.3rem; background: oklch(0.975 0.008 260);
  border-bottom: 1px solid var(--border);
}
/* ★ 归属异常提示行（映射坏了 —— 不是「非官方」那一类标签）。 */
.dt-resident .anomaly-note {
  font-size: 0.72rem; color: oklch(0.42 0.13 25); line-height: 1.5;
  padding: 0.5rem 1.1rem; background: oklch(0.97 0.03 25);
  border-bottom: 1px solid var(--border);
}
/* ★ 包行下面那行小字（提醒，不吓人）：小一点、灰一点，别跟标题抢视线。 */
.dt-resident .row-note {
  font-size: 0.72rem; color: oklch(0.52 0.02 260); line-height: 1.5; margin-top: 0.15rem;
}
.dt-resident .row-anomaly .row-tool-name { color: oklch(0.42 0.13 25); }
/* ★ 硬校验不平时的红字：包内 + 归属异常 + 独立 必须等于全量工具数。 */
.dt-resident .dt-alert {
  padding: 0.6rem 1.1rem; background: oklch(0.95 0.05 25); color: oklch(0.42 0.19 25);
  border-bottom: 1px solid oklch(0.85 0.09 25); font-size: 0.76rem; font-weight: 550; line-height: 1.5;
}
.dt-resident .panel-foot {
  padding: 0.8rem 1.1rem; border-top: 1px solid var(--border); background: var(--muted);
  display: flex; justify-content: space-between; align-items: center; gap: 0.75rem; flex-wrap: wrap;
}
.dt-resident .foot-hint { font-size: 0.76rem; color: var(--muted-fg); }
.dt-resident .foot-actions { display: flex; gap: 0.45rem; }
.dt-resident .btn {
  padding: 0.45rem 1rem; border-radius: 0.45rem; font-size: 0.82rem; font-weight: 550;
  border: 1px solid transparent; cursor: pointer; transition: all 150ms ease-out;
}
.dt-resident .btn-primary { background: var(--primary); color: var(--primary-fg); }
.dt-resident .btn-primary:hover { filter: brightness(1.08); }
.dt-resident .btn-primary:active { transform: scale(0.98); }
.dt-resident .btn-ghost { background: transparent; color: var(--muted-fg); border-color: var(--border); }
.dt-resident .btn-ghost:hover { background: var(--muted); }
.dt-resident .empty { text-align: center; padding: 2.5rem 1rem; color: var(--muted-fg); font-size: 0.83rem; }
.dt-resident .empty-hint { font-size: 0.75rem; }
.dt-resident .count-pill {
  display: inline-block; background: var(--primary); color: var(--primary-fg);
  font-size: 0.72rem; font-weight: 600; padding: 0.12rem 0.55rem; border-radius: 999px; white-space: nowrap;
}
.dt-resident .dt-foot { font-size: 0.75rem; color: var(--muted-fg); margin-top: 1rem; text-align: center; }
/* ★ 口径说明（2026-12-05 task-40）：这些数是哪来的，必须写在页面上。 */
.dt-resident .summary-note { font-size: 0.72rem; color: var(--muted-fg); line-height: 1.5; margin: 0.35rem 1.1rem 0; }
.dt-resident .summary-note-live { color: oklch(0.45 0.12 75); }
.dt-resident .stats-scope-note { margin: 0.55rem 1.1rem 0; }

/* ★ 分组列表（2026-12-04 task-1）：一行一个能力组，展开后每个工具一行。 */
.dt-resident .group { border-bottom: 1px solid var(--border); position: relative; }
.dt-resident .group:last-child { border-bottom: none; }
/* 组头自己不再画分隔线（分隔线由 .group 画）—— 否则会多一道线。 */
/* ★ 2026-12-05（task-19）：展开按钮挪到组名那一行 ⇒ 组行右边给它留出空位，
   别让组名 / 统计跟它叠在一起。 */
.dt-resident .group > .row { border-bottom: none; padding-right: 8.5rem; }
.dt-resident .badge-group { background: oklch(0.93 0.03 265); color: var(--primary); }
/* 展开用原生 <details>/<summary>：零 JS、键盘可用、屏幕阅读器认得。
   ★ 勾选框**不放在 summary 里**（交互元素嵌进 summary 会破坏焦点行为与朗读）。
   ★ 2026-12-05（task-19）：summary 现在**绝对定位**在组名那一行的右端
     （原来它自己占一整行）。绝对定位会把 display:list-item 块化，
     浏览器自带的展开三角不保证还画得出来 ⇒ 改成 ::before 自己画一个方向三角，
     并用 details[open] 换方向 —— 方向提示不能少
     （modern-web-guidance 的 html 指南：list-style:none 必须配 ::before/::after 方向提示）。 */
.dt-resident .group-details > summary {
  position: absolute; top: 0.7rem; right: 1.1rem; z-index: 1;
  display: inline-flex; align-items: center; gap: 0.3rem;
  cursor: pointer; padding: 0.12rem 0.5rem; font-size: 0.76rem; color: var(--muted-fg);
  border: 1px solid var(--border); border-radius: 0.4rem; background: var(--card);
  white-space: nowrap; list-style: none;
}
.dt-resident .group-details > summary::before {
  content: '▸'; display: inline-block; font-size: 0.7rem; line-height: 1;
}
.dt-resident .group-details[open] > summary::before { content: '▾'; }
.dt-resident .group-details > summary:hover { background: oklch(0.975 0.012 265); color: var(--fg); }
.dt-resident .group-details[open] > summary { color: var(--fg); }
/* 展开 / 收起两套文案：按 details[open] 用 CSS 切换，零 JS。 */
.dt-resident .group-summary-collapse { display: none; }
.dt-resident .group-details[open] > .group-summary .group-summary-expand { display: none; }
.dt-resident .group-details[open] > .group-summary .group-summary-collapse { display: inline; }
/* 展开后的工具区：顶边线原来画在 summary 上，现在 summary 上了组行 ⇒ 挪到这里。 */
.dt-resident .group-tools { background: oklch(0.985 0.004 260); border-top: 1px solid var(--border); }
.dt-resident .row-tool { padding-left: 2.4rem; border-bottom: 1px solid var(--border); }
.dt-resident .row-tool:last-child { border-bottom: none; }
.dt-resident .row-tool .row-title { font-size: 0.82rem; }

/* 统计面板（在常驻选择上方） */
.dt-resident .stats-panel { margin-bottom: 1.25rem; }
.dt-resident .stats-toggle {
  width: 100%; display: flex; align-items: center; gap: 0.6rem; text-align: left;
  padding: 0.9rem 1.1rem; background: transparent; border: 0; cursor: pointer;
  border-bottom: 1px solid var(--border); color: var(--fg);
}
.dt-resident .stats-toggle:hover { background: oklch(0.975 0.012 265); }
.dt-resident .stats-title { font-size: 0.9rem; font-weight: 600; flex-shrink: 0; }
.dt-resident .stats-summary { font-size: 0.76rem; color: var(--muted-fg); flex: 1; min-width: 0; }
.dt-resident .stats-chevron { color: var(--muted-fg); font-size: 0.9rem; }
.dt-resident .stats-controls {
  display: flex; align-items: center; gap: 0.5rem; padding: 0.7rem 1.1rem;
  border-bottom: 1px solid var(--border); background: oklch(0.97 0.02 265); flex-wrap: wrap;
}
.dt-resident .stats-days-label { font-size: 0.78rem; color: var(--muted-fg); }
.dt-resident .stats-days {
  padding: 0.35rem 0.5rem; border-radius: 0.4rem; border: 1px solid var(--border);
  background: var(--card); color: var(--fg); font-size: 0.82rem;
}
.dt-resident .stats-body { padding: 0.9rem 1.1rem; }
.dt-resident .stats-body[hidden] { display: none; }
.dt-resident .stats-metrics { display: flex; gap: 1.2rem; flex-wrap: wrap; margin-bottom: 0.7rem; }
.dt-resident .stats-metric { display: flex; flex-direction: column; gap: 0.1rem; }
.dt-resident .stats-metric-label { font-size: 0.7rem; color: var(--muted-fg); }
.dt-resident .stats-metric-value { font-size: 1.05rem; font-weight: 700; color: var(--primary); }
.dt-resident .stats-note { font-size: 0.75rem; color: var(--muted-fg); margin: 0 0 0.6rem; }
.dt-resident .stats-table-wrap { max-height: 52vh; overflow-y: auto; overscroll-behavior: contain; }
.dt-resident .stats-table-wrap-all { max-height: none; overflow-y: visible; }
.dt-resident .stats-table-foot { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; margin-top: 0.45rem; }
.dt-resident .stats-table-foot .stats-note { margin: 0; flex: 1 1 12rem; }
.dt-resident .stats-table { width: 100%; border-collapse: collapse; font-size: 0.78rem; }
.dt-resident .stats-table th, .dt-resident .stats-table td {
  padding: 0.35rem 0.5rem; border-bottom: 1px solid var(--border); text-align: left;
}
.dt-resident .stats-table th { color: var(--muted-fg); font-weight: 600; position: sticky; top: 0; background: var(--card); }
.dt-resident .stats-table td.num, .dt-resident .stats-table th.num { text-align: right; font-variant-numeric: tabular-nums; }

/* ★ 标签页（2026-12-05 task-40，方案 A）：标签在上，两块内容**上下切换**。
   ★ **绝不左右并排** —— 设置面板只有 ~600px 宽，并排会把每块压成一条缝。 */
.dt-resident .dt-tabs { display: flex; gap: 0.2rem; border-bottom: 1px solid var(--border); margin-bottom: 0.85rem; }
.dt-resident .dt-tab {
  appearance: none; border: 0; background: transparent; color: var(--muted-fg);
  font-size: 0.86rem; font-weight: 550; padding: 0.6rem 0.9rem; cursor: pointer;
  border-bottom: 2px solid transparent; margin-bottom: -1px; white-space: nowrap;
}
.dt-resident .dt-tab:hover { color: var(--fg); }
.dt-resident .dt-tab[aria-selected='true'] { color: var(--primary); border-bottom-color: var(--primary); font-weight: 650; }
.dt-resident .dt-tab:focus-visible { outline: 2px solid var(--primary); outline-offset: -2px; }
.dt-resident .dt-tab-sep { color: var(--muted-fg); margin: 0 0.35rem; }
.dt-resident .dt-tab-count { font-size: 0.76rem; color: var(--muted-fg); font-weight: 500; }
.dt-resident .dt-tab[aria-selected='true'] .dt-tab-count { color: var(--primary); }
.dt-resident .dt-pane[hidden] { display: none; }

/* ★ 组头：中文包名 · 前缀 · N 个工具 · M 次调用 · 已勾 n */
.dt-resident .group-zh { font-weight: 650; color: var(--fg); }
.dt-resident .group-sep { color: var(--muted-fg); }
.dt-resident .group-prefix { font-size: 0.8rem; }

/* ★ 工具行：工具名在左、**调用次数在右** */
.dt-resident .row-title-split { display: flex; align-items: baseline; justify-content: space-between; gap: 0.75rem; }
.dt-resident .row-tool-labels { display: flex; align-items: baseline; gap: 0.4rem; min-width: 0; flex-wrap: wrap; }
.dt-resident .row-calls { flex: none; font-size: 0.73rem; color: var(--muted-fg); font-variant-numeric: tabular-nums; white-space: nowrap; }

/* ★ 一键勾选前 N 名（**绝不自动保存** —— 提醒那句常驻） */
.dt-resident .quick-pick { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; margin-top: 0.65rem; }
.dt-resident .quick-pick-label { font-size: 0.78rem; color: var(--muted-fg); }
.dt-resident .quick-pick-select {
  padding: 0.35rem 0.5rem; border-radius: 0.4rem; border: 1px solid var(--border);
  background: var(--card); color: var(--fg); font-size: 0.82rem;
}
.dt-resident .quick-pick-hint { font-size: 0.73rem; color: oklch(0.45 0.12 75); }
.dt-resident .quick-pick-note { font-size: 0.73rem; color: var(--primary); font-weight: 550; }
`;
