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
 *   包名**一律显示完整包名**（与插件市场列表一致；2026-12-09 起不再有任何手写中文名），
 *   拿不到清单时只剩**分类标签**（PACKAGE_INFO 里那一条）兜底，**绝不白屏**。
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
  HOST_OWNED_PACKAGE,
  // ★ 2026-12-09（t1）：分类标签（不是真包的概念，如 dsh-host）—— 界面走宿主语言词条，
  //   不许显示成编造包名、也不许把内部标识露给用户。
  isCategoryPackage,
  toolPrefix,
  resolveResidentSelection,
  // ★★ 2026-12-07（task-25）：「常驻名单怎么解析」**与判定层同一份实现**
  //   （lib/packages.js 的 resolveResidentSelection —— isResident 也调它）。
  //   ★ 收起名单口径：**不在收起名单里 = 常驻**（用户 2026-12-07 拍板：新装的工具默认常驻）。
  //     页面与判定层读同一份实现 ⇒ 两边不可能各说各话。
  // ★★ 2026-12-05（task-53）：锁名单（前缀 + 显式名单）的**唯一出处**。
  //   设置页必须与宿主侧 isResident 同口径 ⇒ 两边都从这儿取。
  LOCKED_TOOL_NAMES,
  isLockedToolName,
} from './packages.js';
import { DEFAULTS } from './policy.js';

// ★★ 2026-12-09（t2，用户拍板）：设置页文案的**真身**是 locale/zh.json + locale/en.json
//   （不再写在代码里）。Node 直接把它们当 JSON 模块导入；浏览器半侧拿不到文件系统 ⇒
//   构建脚本把**同一份** JSON 烘成同名常量（scripts/build-settings-client.mjs 的 __DT_LOCALE_*__）。
import ZH_DICTIONARY from '../locale/zh.json' with { type: 'json' };
import EN_DICTIONARY from '../locale/en.json' with { type: 'json' };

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
 * ★★ 2026-12-07（task-24 / task-25）：**收起名单**是唯一的真相。
 *   - `hiddenTools` 装的是**被收起的工具名**（不在里面 = 常驻；**新装的工具默认常驻**）。
 *   - `residentPackages` / `residentTools` 是**老配置**：读取时由判定层
 *     （lib/packages.js 的 resolveResidentSelection）**换算一次**成收起名单，
 *     换算完由上层写回、删掉老字段。
 *   ★ 页面写回配置时**只写 `hiddenTools`**（见 selectionToConfig）。
 */
export const CONFIG_KEY_HIDDEN = 'hiddenTools';

/**
 * 「新出现的工具默认」那个开关的配置键（**布尔**）。
 *
 * ★ true  = 之后新出现的工具**默认常驻**（看得见）—— 与现在的行为一致；
 *   false = 之后新出现的工具**默认收起**（看不见）。
 * ★ 这个键的默认值、判定层怎么用它，由 lib/policy.js 那边负责（**别的单**）；
 *   页面这一侧**只读不造**：读不到就按 true 当（= 跟现在一致）。
 */
export const CONFIG_KEY_NEW_TOOL_RESIDENT = 'defaultNewToolResident';

/**
 * 读「新出现的工具默认」这个开关的当前值（布尔）。
 *
 * ★ 来源优先级（一处一处往后找，**找到就停**）：
 *   ① 页面自己的状态（state.newToolResident）—— 用户刚点过 ⇒ 页面说了算；
 *   ② 传进来的配置对象上那一个键（state.config / 直接给配置也行）；
 *   ③ 客户端表单快照里那一个键；
 *   ④ 宿主**此刻生效**的那份配置（getHostResidentConfig —— 判定层用的就是它）；
 *   ⑤ **都没有 ⇒ true**（默认常驻，跟现在的行为一致）。
 *
 * ★ 读不到就当 true，**不猜、不报错**：这个开关是「锦上添花」，
 *   读不到时按老口径走（默认常驻）不会让页面说谎。
 *
 * @param {object} [source] 状态对象（{ newToolResident, config }）或一份配置对象
 * @returns {boolean} true = 默认常驻；false = 默认收起
 */
export function readNewToolResident(source) {
  const pick = (value) => {
    if (value === undefined || value === null) return null;
    // ★ 只有 false 才算「收起」；别的值（0、'' 之类）一律当 true（默认常驻）。
    return value !== false;
  };
  const own = pick(source?.newToolResident);
  if (own !== null) return own;
  const direct = pick(source?.[CONFIG_KEY_NEW_TOOL_RESIDENT]);
  if (direct !== null) return direct;
  const fromConfig = pick(source?.config?.[CONFIG_KEY_NEW_TOOL_RESIDENT]);
  if (fromConfig !== null) return fromConfig;
  const host = getHostResidentConfig();
  const fromHost = pick(host?.[CONFIG_KEY_NEW_TOOL_RESIDENT]);
  if (fromHost !== null) return fromHost;
  return true;
}

/**
 * 把判定层给的「可能改过名」清单规整成**工具名集合**。
 *
 * ★ 这一页**不产出**这份清单（判定层那张单才有）——
 *   这里只做「传进来就用、没传就当空」的规整：
 *   · undefined / null ⇒ 空集合（**什么都不显示**）；
 *   · 字符串数组 / Set / 任意可迭代 ⇒ 里面的工具名；
 *   · 元素是对象 ⇒ 取 name / tool / id 三个键里第一个非空的字符串。
 *
 * @param {unknown} list
 * @returns {Set<string>}
 */
export function normalizeAmbiguousNames(list) {
  const out = new Set();
  const push = (item) => {
    const name = typeof item === 'string'
      ? item.trim()
      : (item && typeof item === 'object'
        ? String(item.name ?? item.tool ?? item.id ?? '').trim()
        : '');
    if (name) out.add(name);
  };
  if (list === null || list === undefined) return out;
  if (typeof list === 'string') { push(list); return out; }
  if (typeof list[Symbol.iterator] === 'function') {
    for (const item of list) push(item);
    return out;
  }
  if (typeof list === 'object' && typeof list.tools === 'object' && list.tools) {
    for (const item of list.tools) push(item);
    return out;
  }
  return out;
}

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

/**
 * 统计路由的路径（浏览器半侧 fetch 它，向宿主要**按天表** + 扫描进度 + 上次统计结果）。
 *
 * ★★ 为什么要有它（2026-12-07 task-34，用户亲自发现的 bug）：
 *   设置页的统计面板原先读的是**构建时烘进产物**的那份快照
 *   （lib/client.js 的 __DT_SNAPSHOT__）—— 构建那台机器、构建那一刻的数据。
 *   用户后来重跑过统计（磁盘上 policy.json 已经是新的）也没用：页面还是显示旧的，
 *   于是「早就卸载的插件的工具还挂在排行榜上」。
 *   ⇒ 页面挂载后向宿主要一次**此刻**的数据。
 * ★★ 2026-12-10（t14，用户拍板）：**统计只有一个数据源 = 按天表** ——
 *   路由的 snapshot 键（采集快照）页面**不再读**，构建期也不再烘 __DT_SNAPSHOT__
 *   （那条「拿不到就退回烘进去那份」的兜底路径已经删掉，走不到了）。
 *
 * ★ 与 lib/index.js 里的 STATS_ROUTE_PATH 是**同一个值**，但那是两份：
 *   浏览器半侧是 classic script，构建脚本会把 import 剥掉，没法共享同一个模块
 *   （理由与 SETTINGS_ROUTE_PATH 一模一样）。
 */
export const STATS_ROUTE_PATH = '/dsh-tool-visibility/stats';

/**
 * 显示顺序快照的路由（浏览器半侧 fetch 它：**读/写**设置页的顺序快照）。
 *
 * ★ 这条路由只干一件事：读/写**设置页的显示顺序快照**（宿主侧落盘到
 *   `<dataDir>/display-order.json`）。
 *   不跟设置路由（配置读写）混、也不跟统计路由（统计数据）混 ——
 *   **一条路由一件事**（否则下一个人会以为「顺序」也能从设置路由里写）。
 * ★ 与 lib/index.js 里的 DISPLAY_ORDER_ROUTE_PATH 是**同一个值**，但那是两份：
 *   浏览器半侧是 classic script（构建脚本会剥掉 import，没法共享同一个模块）。
 *   scripts/verify-display-order.mjs 每次都比对这两个常量，不一致当场报错。
 */
export const DISPLAY_ORDER_ROUTE_PATH = '/dsh-tool-visibility/display-order';

/** 页面文案（中文为主，英文兜底）。设计稿 docs/settings-design-final.html 是视觉与文案的唯一真相。 */
/**
 * 设置页文案（中文）—— **真身是 locale/zh.json**（2026-12-09 t2，用户拍板）。
 *
 * ★ 为什么挪出代码：文案以前写在代码里中英各一套 —— 宿主管不到，语言包工具也扫不到。
 *   现在与 dsh-autorestart 的写法一致：locale/zh.json + locale/en.json 是**真身**，
 *   这里只是把它们导入成常量（Node 直接读 JSON；浏览器半侧的产物由
 *   scripts/build-settings-client.mjs 把同一份 JSON 烘进去，见 __DT_LOCALE_ZH__）。
 *
 * ★ 键必须与 locale/en.json **完全一一对应**：少一个键 ⇒ 英文用户退回中文兜底；
 *   多一个键 ⇒ 另一边永远用不上它。verify-ui-consistency.mjs 有断言钉住两边键集合相等。
 *
 * ★ 这份**同时是内置兜底**：宿主语言服务不可用、或某个键缺了，页面就用它顶上 ——
 *   绝不出现裸键名、空白或抛错（见 pageCopy / copyForLanguage）。
 */
export const PAGE_COPY = Object.freeze({ ...ZH_DICTIONARY });

/** 英文兜底（宿主 locale 至少要有 en，切换语言时不会出现裸 key）。 */
/**
 * 设置页文案（英文）—— **真身是 locale/en.json**（与 locale/zh.json 键完全一一对应）。
 *
 * ★ 英文这份缺了某个键时，页面退回**中文**那份（一句人话胜过键名），见 copyForLanguage。
 */
export const PAGE_COPY_EN = Object.freeze({ ...EN_DICTIONARY });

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
    // ★★ t52：历史四件（页面判「新出现」要用；缺了就退回归属槽位那份）。
    knownToolNames: [], previousToolNames: [], renamedTools: {}, ambiguousTools: [],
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
    // ★★ t5 / t6（2026-12-14）：**页面侧不再留「可见集」**。
    //   载荷里那份 visibleToolNames = 「至少有一个在线会话看得见」的那批
    //   （不是「此刻这个会话看得见」）⇒ 只留在载荷与诊断里，页面不消费它
    //   （页面若拿它当全集 ⇒ 被收起的工具会被误标成「已移除」）。
    verdicts: raw.verdicts && typeof raw.verdicts === 'object' ? raw.verdicts : {},
    // ★★ t52：**原样留着历史**（knownToolNames / previousToolNames / renamedTools /
    //   ambiguousTools）—— 页面靠它分清「第一次出现」与「以前就见过」
    //   ⇒ 「新出现的工具默认」那个开关在页面上才真的起作用（与判定层同一份历史）。
    knownToolNames: Array.isArray(raw.knownToolNames)
      ? raw.knownToolNames.filter((n) => typeof n === 'string' && n.trim())
      : [],
    previousToolNames: Array.isArray(raw.previousToolNames)
      ? raw.previousToolNames.filter((n) => typeof n === 'string' && n.trim())
      : [],
    renamedTools: raw.renamedTools && typeof raw.renamedTools === 'object' && !Array.isArray(raw.renamedTools)
      ? { ...raw.renamedTools }
      : {},
    ambiguousTools: Array.isArray(raw.ambiguousTools)
      ? raw.ambiguousTools.filter((n) => typeof n === 'string' && n.trim())
      : [],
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
/**
 * 这一轮载荷的「来源 + 新鲜度」（F4）。
 *
 * ★ 为什么页面要拿着它：宿主给的工具名单**可能不是此刻的**（现场读不到时用的是
 *   上一次扫描落盘的那份）⇒ 页面必须能说出「这是旧数据」，否则用户会把旧名单当此刻的看。
 */
let LIVE_PROVENANCE = null;

/**
 * 记下这一轮的来源与新鲜度。
 * @param {object|null} value normalizeProvenance 的产物
 */
export function setLiveProvenance(value) {
  LIVE_PROVENANCE = value && typeof value === 'object' ? value : null;
}

/**
 * 这一轮的来源与新鲜度（还没拿到 ⇒ null ⇒ 页面不显示来源说明）。
 * @returns {object|null}
 */
export function getLiveProvenance() {
  return LIVE_PROVENANCE;
}

/**
 * 把宿主回的 provenance 规整成页面用的形状（**逐项校验** —— 外面写进来的数据不许直接喂给页面）。
 *
 * @param {unknown} raw
 * @returns {{namesFrom: string[], namesLive: boolean, ownershipFrom: string, scannedAt: string,
 *            ageMs: number|null, stale: boolean, note: string,
 *            hostPackageTools: number, hostPackages: number, hostPackageSource: string,
 *            hostPackageError: string|null, hostPackagesKnown: boolean}}
 */
export function normalizeProvenance(raw) {
  const empty = {
    namesFrom: [], namesLive: false, ownershipFrom: '', scannedAt: '', ageMs: null,
    stale: false, note: '', hostPackageTools: 0, hostPackages: 0, hostPackageSource: '',
    hostPackageError: null, hostPackagesKnown: true,
  };
  if (!raw || typeof raw !== 'object') return empty;
  const namesFrom = Array.isArray(raw.namesFrom)
    ? raw.namesFrom.filter((n) => typeof n === 'string' && n.trim())
    : [];
  const ageMs = Number(raw.ageMs);
  const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
  return {
    namesFrom,
    // ★ 名单是不是**此刻**的（true = 名单来自宿主此刻的运行时/会话/工具视图）。
    namesLive: raw.namesLive === true,
    ownershipFrom: typeof raw.ownershipFrom === 'string' ? raw.ownershipFrom : '',
    scannedAt: typeof raw.scannedAt === 'string' ? raw.scannedAt : '',
    ageMs: Number.isFinite(ageMs) ? ageMs : null,
    stale: raw.stale === true,
    note: typeof raw.note === 'string' ? raw.note : '',
    hostPackageTools: num(raw.hostPackageTools),
    hostPackages: num(raw.hostPackages),
    hostPackageSource: typeof raw.hostPackageSource === 'string' ? raw.hostPackageSource : '',
    hostPackageError: typeof raw.hostPackageError === 'string' ? raw.hostPackageError : null,
    hostPackagesKnown: raw.hostPackagesKnown !== false,
  };
}

/**
 * 页面上的「这份归属是哪来的」那一行。
 *
 * ★ **显示条件**（2026-12-13，t13 审查 R2-F4）：
 *   只在「**名单不是此刻的**」时才提示 —— 即名单不来自 runtime/session/host-view
 *   （namesLive=false），且那份落盘快照确实旧了（stale=true）。
 *   ⇒ 名单来自在线会话时**一个字都不说**：那时候只有**归属映射**可能是旧的，
 *     把整份名单说成旧的会与事实相反。
 * ★ 文案只说**归属**那份旧（「这份归属来自上一次扫描的快照」），不说整份名单。
 *
 * @param {object|null} provenance normalizeProvenance 的产物
 * @param {object} copy 词条
 * @returns {string} 空串 = 不显示
 */
export function provenanceNoteText(provenance, copy = PAGE_COPY) {
  if (!provenance) return '';
  // ★ 名单是此刻的 ⇒ 不提示（哪怕归属那份旧；那时页面显示的是**此刻的**名单）。
  if (provenance.namesLive) return '';
  if (!provenance.stale) return '';
  const text = copy && typeof copy === 'object' ? copy : PAGE_COPY;
  const note = typeof text.ownershipSnapshotNote === 'string' ? text.ownershipSnapshotNote : '';
  if (!note) return '';
  const at = provenance.scannedAt ? provenance.scannedAt.replace('T', ' ').slice(0, 19) : '';
  return note.replace('{at}', at || '（时间未知）');
}

export async function fetchLiveOwnership(options = {}) {
  const route = typeof options.route === 'string' && options.route !== ''
    ? options.route
    : SETTINGS_ROUTE_PATH;
  // ★★ 2026-12-13（t52）：默认读**快照**（宿主上次保存/上次组装时写的那份，毫秒级）；
  //   `refresh: true` = 首屏画完之后再问一次「现在的实时名单」。
  const url = options.refresh
    ? `${route}${route.includes('?') ? '&' : '?'}refresh=1`
    : route;
  const fetchImpl = typeof options.fetch === 'function'
    ? options.fetch
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchImpl) return null;
  let response;
  try {
    response = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json' } });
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
  // ★★ 2026-12-13（t10 审查 F4）：**这份载荷的来源与新鲜度**也收下 ——
  //   宿主告诉页面「工具名从哪一路来的、归属是此刻算的还是上一次扫描的快照」。
  //   ⇒ 页面据此显示「这是旧数据」，不让用户把一份旧名单当此刻的看。
  setLiveProvenance(normalizeProvenance(body.provenance));
  // ★★ 2026-12-06（task-67）：宿主**此刻生效**的那份配置（= 判定层用的同一份）。
  //   页面显示的勾必须由它算出来 —— 客户端表单快照是「另存的一份」，
  //   插件写回配置之后它可能还是旧的 ⇒ 页面与判定层会各说各话。
  //   ★ 这一份**不是落盘快照**：它就是宿主进程里的 runtime.config（normalizeConfig 的产物），
  //   宿主每次因 volatile 字段变化重新装载插件时都会刷新它。
  setHostResidentConfig(body.value);
  // ★ t61：记住宿主线（保存时据此决定要不要补一次落盘写）。
  setHostLine(body.hostLine);
  // ★ 宿主给的「可被收」名单 —— 🟡「收不掉」那一类的**唯一**判据。
  //   宿主那条 GET 路由**目前还没挂**这个字段（接线在 lib/settings-route.js，
  //   不在本单写区）⇒ 拿不到就置 null（判不出来 ⇒ 一个都不标，绝不把整页灰掉）。
  setHostRestrictableNames(Array.isArray(body.restrictableNames) ? body.restrictableNames : null);
  // ★★ 2026-12-13（t28）：**判定层**给的「宿主不让收」逐名名单 ——
  //   「不可取消」那一组里 🟡 那一段的**唯一**判据（页面不再自己相减）。
  //   ★ **null 与 [] 分开**：
  //     字段不存在 / 不是数组 ⇒ null = 没拿到 ⇒ 该组标注「判定层数据缺失」
  //     （**不**退回相减、**不**当成 0 个）；
  //     字段是数组（哪怕是空的）⇒ 判定层算过了 ⇒ 空数组 = 判定层说 0 个。
  setHostUnrestrictableNames(Array.isArray(body.unrestrictableNames) ? body.unrestrictableNames : null);
  if (!body.ownership || typeof body.ownership !== 'object') return null;
  const payload = normalizeOwnership(body.ownership);
  // ★ 空表**不算**「拿到了」：宿主还没算好归属 ⇒ 保持构建期那份，
  //   别把页面清成空白（宁可显示旧的，也不要白屏）。
  if (payload.hostToolNames.length === 0 && Object.keys(payload.tools).length === 0) return null;
  return payload;
}

/* ★ 2026-12-10（t14）：normalizeLiveSnapshot 已删 —— 它只服务「采集快照」那条数据路径
 * （统计的 aggregate 兜底 + 工具列表每行的次数）。现在统计只认按天表、次数也从按天表来
 * ⇒ 全仓没有第二个调用点（已 grep 确认；构建产物里也没有它了）。
 */

/**
 * 把宿主回传的「上次统计结果」规整成页面要的形状（形状不认识 ⇒ null）。
 *
 * @param {unknown} raw
 * @returns {{generatedAt: string, statsGeneratedAt: string, windowDays: number,
 *            calls: number, tools: number, sessions: number, top: {name: string, calls: number}[]}|null}
 */
export function normalizeLiveStats(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const source = /** @type {Record<string, unknown>} */ (raw);
  const generatedAt = typeof source.generatedAt === 'string' ? source.generatedAt : '';
  if (!generatedAt) return null;
  const rawTop = Array.isArray(source.top) ? source.top : [];
  /** @type {{name: string, calls: number}[]} */
  const top = [];
  for (const item of rawTop) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) continue;
    const n = Number(item.calls);
    if (!Number.isFinite(n) || n <= 0) continue;
    top.push({ name, calls: Math.floor(n) });
  }
  const windowDays = Number(source.windowDays);
  const calls = Number(source.calls);
  const tools = Number(source.tools);
  const sessions = Number(source.sessions);
  return {
    generatedAt,
    statsGeneratedAt: typeof source.statsGeneratedAt === 'string' ? source.statsGeneratedAt : '',
    windowDays: Number.isFinite(windowDays) && windowDays > 0 ? windowDays : 0,
    calls: Number.isFinite(calls) && calls > 0 ? Math.floor(calls) : 0,
    tools: Number.isFinite(tools) && tools > 0 ? Math.floor(tools) : top.length,
    sessions: Number.isFinite(sessions) && sessions > 0 ? Math.floor(sessions) : 0,
    top,
  };
}

/**
 * 向宿主要**按天表** + 上次统计结果 + 扫描进度（GET 统计路由）。
 *
 * ★ 拿不到就返回 null，**绝不抛错、绝不弹窗**：
 *   连不上 / 404 / 响应不是 JSON / body.ok 不是 true —— 五种都算「没拿到」
 *   ⇒ 调用方把按天表当「还没扫到数据」处理（如实说明，不退回旧数据）。
 *
 * ★ 与 fetchLiveOwnership 的差别：那条拿的是**工具名单**，这条拿的是**统计数据** ——
 *   两件事、两个来源，**不合并**（统计表过期不会影响工具名单，反之亦然）。
 * ★★ 2026-12-10（t14）：**不再读 body.snapshot**（采集快照）—— 统计只认按天表。
 *
 * @param {{fetch?: Function, route?: string}} [options] 自检注入 fetch 替身用
 * @returns {Promise<{stats: object|null, daily: object|null, scan: object|null}|null>}
 */
export async function fetchLiveStats(options = {}) {
  const route = typeof options.route === 'string' && options.route !== ''
    ? options.route
    : STATS_ROUTE_PATH;
  const fetchImpl = typeof options.fetch === 'function'
    ? options.fetch
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchImpl) return null;
  // ★★ 2026-12-08（task-37）：一次把 **10 天**都要过来 ——
  //   用户改天数时**就地重算**（不必再请求一次服务端）。
  const url = route.includes('?') ? `${route}&days=${TOOL_USAGE_STATS_WINDOW}` : `${route}?days=${TOOL_USAGE_STATS_WINDOW}`;
  let response;
  try {
    response = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json' } });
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
  return {
    stats: normalizeLiveStats(body.stats),
    // ★ 按天表（**唯一统计数据源**；没有就是 null ⇒ 页面如实说「还没扫到数据」）。
    daily: normalizeLiveDaily(body.daily),
    // ★★ 2026-12-08（task-24）：**扫描进度**（宿主正在全量重算时的那份）。
    //   没有这个字段（宿主还没报）⇒ null ⇒ 页面**不弹浮窗**（老行为一个字不变）。
    scan: normalizeLiveScan(body.scan),
  };
}

/**
 * 把「这次统计的结果」交给宿主**落盘**（POST 统计路由）。
 *
 * ★ 落盘之后**重开页面能读回**上次结果 + 统计时间（用户不用每次都重算）。
 * ★ 存不上**不许**影响页面显示：页面已经把这次结果显示出来了 ⇒ 失败只当没存。
 *
 * @param {object|null} result computeStats 的返回值
 * @param {{fetch?: Function, route?: string}} [options]
 * @returns {Promise<boolean>} 存上了就是 true
 */
/**
 * 把要落盘的统计结果补上**统计时间**（`generatedAt` / `statsGeneratedAt`）。
 *
 * ★★ 2026-12-10（t14）为什么补这一步：
 *   统计只认按天表以后，`computeStats` 的 `generatedAt` 来自按天表的落盘时间
 *   （lastRunAt / updatedAt）。按天表要是没带这两个字段（老文件 / 自检夹具），
 *   `generatedAt` 就是 null —— 宿主那条 POST 会直接 **400 bad-stats-result**
 *   （它要求 generatedAt 非空）⇒ 重开页面读不回上次结果。
 *   ⇒ 统一在这里兜一句：按天表有落盘时间就用它，没有就用**这次点「统计」的时刻**。
 *     （口径说明里那句「用你上次 {at} 点「统计」的榜」说的本来就是**这次统计的时刻**。）
 *
 * @param {object|null} result computeStats 的返回值
 * @param {number} [nowMs] 自检可以钉住「现在」
 * @returns {object|null} 带齐时间的副本（形状不认识 ⇒ null）
 */
export function stampStatsResult(result, nowMs = Date.now()) {
  if (!result || typeof result !== 'object') return null;
  const at = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();
  return {
    ...result,
    generatedAt: result.generatedAt || at,
    statsGeneratedAt: result.statsGeneratedAt || at,
  };
}

export async function saveStatsResult(result, options = {}) {
  if (!result || typeof result !== 'object') return false;
  const payload = stampStatsResult(result);
  if (!payload) return false;
  const route = typeof options.route === 'string' && options.route !== ''
    ? options.route
    : STATS_ROUTE_PATH;
  const fetchImpl = typeof options.fetch === 'function'
    ? options.fetch
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchImpl) return false;
  try {
    const response = await fetchImpl(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ result: payload }),
    });
    if (!response || typeof response.json !== 'function') return false;
    const body = await response.json();
    return Boolean(body && typeof body === 'object' && body.ok === true);
  } catch {
    return false;
  }
}

/**
 * 把一份顺序快照规整成页面要的形状（形状不认识 ⇒ null = 「没有这份快照」）。
 *
 * ★ 这份快照是**外部来的**（落盘文件可能是手改坏的）⇒ 每一项都要校验，
 *   不许把坏数据原样喂给页面（页面不许显示编出来的东西）。
 *
 * @param {unknown} value
 * @returns {{packages: string[], tools: Record<string, string[]>}|null}
 */
export function normalizeDisplayOrder(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = /** @type {Record<string, unknown>} */ (value);
  if (!Array.isArray(source.packages)) return null;
  /** @type {string[]} */
  const packages = [];
  for (const item of source.packages) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (id && !packages.includes(id)) packages.push(id);
  }
  /** @type {Record<string, string[]>} */
  const tools = Object.create(null);
  const rawTools = source.tools && typeof source.tools === 'object' && !Array.isArray(source.tools)
    ? source.tools
    : {};
  for (const [groupId, names] of Object.entries(rawTools)) {
    if (!Array.isArray(names)) continue;
    /** @type {string[]} */
    const list = [];
    for (const item of names) {
      if (typeof item !== 'string') continue;
      const name = item.trim();
      if (name && !list.includes(name)) list.push(name);
    }
    tools[groupId] = list;
  }
  return { packages, tools };
}

/**
 * 读「上次落盘的顺序快照」（GET 显示顺序路由）。
 *
 * ★ 拿不到就返回 null（**绝不抛错、绝不弹窗**）—— 与 fetchLiveStats 同一口径：
 *   连不上 / 404 / 响应不是 JSON / body.ok 不是 true / 形状不认识 ⇒ 五种都算「没有」。
 *   ⇒ 调用方按「打开时用当前数据算一次（不落盘）」处理。
 *
 * @param {{fetch?: Function, route?: string}} [options] 自检注入 fetch 替身用
 * @returns {Promise<{packages: string[], tools: Record<string, string[]>}|null>}
 */
export async function fetchDisplayOrder(options = {}) {
  const route = typeof options.route === 'string' && options.route !== ''
    ? options.route
    : DISPLAY_ORDER_ROUTE_PATH;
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
  return normalizeDisplayOrder(body.order);
}

/**
 * 把顺序快照交给宿主**落盘**（POST 显示顺序路由）。
 *
 * ★ 落盘之后**重开页面读回的就是这一份**（打开时**只读**它、不重算）。
 * ★ 存不上**不许**影响页面显示（顺序已经在屏幕上了）⇒ 失败只当没存。
 *
 * @param {object|null} order 顺序快照（形状不认识 ⇒ 什么都不做）
 * @param {{fetch?: Function, route?: string}} [options]
 * @returns {Promise<boolean>} 存上了就是 true
 */
export async function saveDisplayOrder(order, options = {}) {
  const payload = normalizeDisplayOrder(order);
  if (!payload) return false;
  const route = typeof options.route === 'string' && options.route !== ''
    ? options.route
    : DISPLAY_ORDER_ROUTE_PATH;
  const fetchImpl = typeof options.fetch === 'function'
    ? options.fetch
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchImpl) return false;
  try {
    const response = await fetchImpl(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ order: payload }),
    });
    if (!response || typeof response.json !== 'function') return false;
    const body = await response.json();
    return Boolean(body && typeof body === 'object' && body.ok === true);
  } catch {
    return false;
  }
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
  // ★★ 2026-12-13（t52，用户报障）：**首屏不等插件清单** ——
  //   归属表（毫秒级）一到就把工具清单**先画出来**（包分组先用兜底），
  //   插件清单（慢的那一步）到了再补上 ⇒ 打开设置页不再空白 2~3 秒。
  if (live && typeof options.onOwnership === 'function') {
    try {
      options.onOwnership(buildRows(usage, undefined, live.verdicts || verdicts));
    } catch {
      // 首屏那一份画不出来也不影响后面的完整版（调用方保留兜底行）。
    }
  }
  // ★★ 2026-12-13（t52）：首屏先用快照画出来（毫秒级），**不阻塞**；
  //   然后后台再问一次实时名单，到了就把槽位换掉（下一次渲染/交互即用上新数据）。
  //   以前只有一次同步请求 ⇒ 打开要等 2~3 秒的实时扫描，期间整页空白。
  if (live && options.skipRefresh !== true) {
    void fetchLiveOwnership({ ...options, refresh: true })
      .then((fresh) => {
        if (fresh) applyLiveOwnership(fresh);
      })
      .catch(() => {
        // 实时刷新失败：首屏那份快照继续用，不影响页面可用。
      });
  }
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
 *   - 没有 inventory（remote 不可用 / 报错）→ 退回 PACKAGE_INFO 里那几条**分类标签**兜底，页面不白屏。
 * ★ 2026-12-09（用户拍板）：包名**一律显示完整包名**，与插件市场列表一致 ——
 *   PACKAGE_INFO 只剩「分类标签」（dsh-host = 宿主内置），不再是中文名表；
 *   分类标签在渲染时用 packageDisplayName 去宿主语言词条里取当前语言的固定标签。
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
  // ★ 宿主自带包的工具 → 宿主包名（runtimeOwnership.hostPackageTools）。
  //   ★ 这是**第二份运行时归属**（第一份是 tools：profile 插件的工具 → 插件名）。
  //   ★ 这份从哪来（2026-12-13，t10 真机核对，**别再写成「宿主包扫描失败」**）：
  //     它是**归属表**（<dataDir>/tool-ownership.json）里的 hostPackageTools ——
  //     宿主扫宿主 app.asar 得到「宿主自带包 → 它们的工具」，再**按宿主此刻的工具表过滤**，
  //     剩下的就是这一份。真机读数（2026-12-13）：宿主包 38 个、过滤后留下 **41 条**工具映射，
  //     来源写的是宿主那份 app.asar、hostPackageError=null。
  //   ★ 「宿主包扫描在 app.asar 上失败」这个说法**不成立**（2026-12-13 已核实）：
  //     不带缓存重扫 app.asar 得到 38 个包、packagesKnown=true、58 条原始映射；
  //     runtime.json 的 diagnose.ownership.hostPackages=38、hostPackageError=null 也是同一件事。
  //   ★ 那个曾经读成 0 的字段 diagnose.ownerCache.hostPackages=0 是**读错对象的死读数**
  //     （读的是 loadOwnerCache 根本不返回的字段 ⇒ 恒为 0），**不是**扫描结果；
  //     2026-12-13 已改成读真的那份（fingerprint.hostPackages 的长度 ⇒ 38）。
  //   ★ 归属拿得到时按宿主包分组、拿不到时落未知归属组 —— **两种都照常列出**，
  //     绝不当成「没有工具」。
  const rtHostPackageTools = rtAll?.hostPackageTools && typeof rtAll.hostPackageTools === 'object'
    ? rtAll.hostPackageTools
    : null;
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
    // ★ 第二份运行时归属（宿主自带包）：tools 里没有、hostPackageTools 里有 ⇒ 用它。
    //   ★ 第三份才是静态表（packageOf）—— 静态表认不出的仍然落「独立工具」（未知归属）组。
    const fromRuntime = rtTools ? rtTools[tool] : null;
    const fromHostPackage = rtHostPackageTools ? rtHostPackageTools[tool] : null;
    owner.set(tool, fromRuntime || fromHostPackage || packageOf(tool));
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
    const bucket = byPackage.get(id);
    return {
      kind: 'package',
      id,
      // ★ 2026-12-09：标题就是**完整包名**（与插件市场列表一字不差）——
      //   分类标签（不是真包，如 dsh-host）在渲染时换成宿主语言词条，见 packageDisplayName。
      title: id,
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

  // ★ 分组行（2026-12-04 task-1）：页面列表的新形态 —— **一行一个能力组**（按插件包），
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
 * 「不可取消」的原因分类（2026-12-09 t46，用户拍板）。
 *
 * ★ 用户原话：「不拆组，只把构成写在组头上；组头里面不用区分，展开的细节里面区分清楚就好了，
 *   比如 ask 那个工具，是因为别的工具的依赖问题，我们自己插件的工具就是原工具，
 *   然后剩下的其他的就标记为 dsh 不让藏之类的」。
 *
 * ★ 三类怎么判（**不写死任何工具名**，除插件自己的两个常量）：
 *   ① 'self'       = 本插件自己的**元工具**（SELF_META_TOOLS 常量）⇒ 收起就没有自救通路了；
 *   ② 'dependency' = 锁名单常量里的**其余**（LOCKED_TOOL_NAMES）⇒ 别的功能靠它的调用记录；
 *   ③ 'host'       = **其余一律**按「宿主不让收」兜底（不按前缀猜、不写死名字）。
 *
 * @param {string} name 工具名
 * @returns {'self'|'dependency'|'host'}
 */
export function unrestrictableReason(name) {
  const id = String(name == null ? '' : name).trim();
  if (!id) return 'host';
  if (SELF_META_TOOLS.includes(id)) return 'self';
  if (LOCKED_TOOL_NAMES.includes(id)) return 'dependency';
  return 'host';
}

/** 三个原因对应的词条键（徽标 + 说明）。 */
const REASON_COPY_KEYS = {
  self: ['unrestrictableReasonSelfBadge', 'unrestrictableReasonSelfHint'],
  dependency: ['unrestrictableReasonDependencyBadge', 'unrestrictableReasonDependencyHint'],
  host: ['unrestrictableReasonHostBadge', 'unrestrictableReasonHostHint'],
};

/**
 * 按**插件包**分组（**规则与 lib/index.js 里那份 groupToolNames 完全一致**）。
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
 * 规则（2026-12-07：**从「按工具名前缀」改成「按插件包」**）：
 *   · **组 = 一个插件包**：归属是**真包名**（非空、且不是宿主牌子）的工具按包名成组 ——
 *     **一个包只有 1 个工具也照样成组**
 *     （前缀分组那条「只有 1 个工具的前缀就进独立工具组」的规则已删）。
 *   · **认不出具体包**（归属为空 / 宿主牌子 HOST_OWNED_PACKAGE）⇒ 进「独立工具」组。
 *   · **不给归属来源**（第二个参数缺省）⇒ **全部**进「独立工具」组 ——
 *     退化而不是抛错（没有归属数据时页面照常能画）。
 *
 * ★ 字段名还叫 `prefix`（两份副本要能逐字对齐），但**装的是包名**。
 *
 * @param {string[]} toolNames
 * @param {((name: string) => string|null)|Record<string, string|null>|null} [ownerOf]
 *   工具 → 归属包 的来源（函数或映射表）；缺省 ⇒ 谁都认不出 ⇒ 全进「独立工具」组
 * @returns {{groups: Array<{prefix: string, names: string[]}>, solo: string[]}}
 */
export function groupToolNames(toolNames, ownerOf) {
  // ★ 归属来源可以是函数，也可以是一张「工具 → 包」的映射表；都没有 ⇒ 没有归属。
  const lookup = typeof ownerOf === 'function'
    ? ownerOf
    : (ownerOf && typeof ownerOf === 'object' ? (name) => (ownerOf[name] ?? null) : null);
  const byPackage = new Map();
  const solo = [];
  for (const raw of Array.isArray(toolNames) ? toolNames : []) {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) continue;
    // ★ 归属 = 这个工具属于哪个包；**认不出具体包**（空 / 宿主牌子）⇒ null。
    const owner = lookup ? lookup(name) : null;
    const pkg = typeof owner === 'string' ? owner.trim() : '';
    if (!pkg || pkg === HOST_OWNED_PACKAGE) {
      solo.push(name);
      continue;
    }
    if (!byPackage.has(pkg)) byPackage.set(pkg, []);
    byPackage.get(pkg).push(name);
  }
  const groups = [];
  for (const [prefix, names] of byPackage) {
    names.sort();
    groups.push({ prefix, names });
  }
  groups.sort((a, b) => (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0));
  solo.sort();
  // ★ 2026-12-14（t16）：**按前缀归并**（族级）—— 拆出来单独一段逻辑见 splitSoloByPrefix。
  //   ★ `solo` **仍然是完整的**（所有认不出包的工具）：能力目录（lib/index.js）继续按
  //     「未归属」整批列，细分只给设置页那条展示路径用 ⇒ 加字段不改变原有调用方。
  //   ★ 返回形状必须与 lib/index.js 那份**逐字一致**（文件末尾的漂移哨兵会核对）。
  const split = splitSoloByPrefix(solo);
  return { groups, solo, prefixGroups: split.prefixGroups, lone: split.lone };
}

/* ★ 漂移哨兵（只在 Node 下跑；浏览器半侧没有 lib/index.js ⇒ 这段是死代码）。
   两份 groupToolNames / 两份 META_TOOLS 一旦不一致，当场报错 —— 宁可构建红，也不让页面与能力目录各说各话。 */
if (typeof process !== 'undefined' && process?.versions?.node) {
  import('./index.js').then((mod) => {
    const ref = typeof mod?.groupToolNames === 'function' ? mod.groupToolNames : null;
    if (ref) {
      // ★ 比的是**新口径**（按插件包分组）：两份必须吃**同一份归属映射**、出**同一个结果**。
      //   夹具用**合成名字**（不是任何真工具名 / 真包名）—— 它只负责让两份算法跑同一份输入：
      //   两个工具归同一个包（那个包**只有 2 个工具**）、一个工具归另一个包、
      //   还有一个工具**认不出归属**（⇒ 落「独立工具」组）。
      const fixtureOwners = {
        fixture_tool_alpha: 'fixture-pkg-one',
        fixture_tool_beta: 'fixture-pkg-one',
        fixture_tool_gamma: 'fixture-pkg-two',
      };
      const fixtureOwnerOf = (name) => fixtureOwners[name] ?? null;
      const sample = [
        'fixture_tool_alpha',
        'fixture_tool_beta',
        'fixture_tool_gamma',
        'fixture_tool_delta',
      ];
      if (JSON.stringify(ref(sample, fixtureOwnerOf)) !== JSON.stringify(groupToolNames(sample, fixtureOwnerOf))) {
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
 * 这个工具**取消不了**吗（本插件自己的元工具 / 锁名单里的工具）。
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
 * 判定层给的「**宿主不让收**」逐名名单（**模块级槽位** —— 与上面那份同一套路）。
 *
 * ★ 2026-12-13（t28）：这一份是「不可取消」那一组里 🟡 那一段的**唯一判据**
 *   （判定层 lib/index.js 算出来的那份，设置路由原样递下来）。
 *   ⇒ 这一页**不再自己相减**（相减那份实现已删干净 —— 那正是误标的根因）。
 *
 * ★ **null 与空数组含义不同**：
 *   · null = 没拿到（还没收到载荷 / 老路由没这个字段）⇒ 该组标注「判定层数据缺失」；
 *   · []   = 判定层说 0 个 ⇒ 页面照实显示 0。
 *   ⇒ 槽位初始是 null（= 还没拿到）⇒ 页面不显示任何「DSH 不让藏」的标记。
 *
 * @type {string[]|null}
 */
let HOST_UNRESTRICTABLE_NAMES = null;

/**
 * 这一轮拿到的「宿主不让收」名单（null = 没拿到；[] = 判定层说 0 个）。
 * @returns {string[]|null}
 */
export function getHostUnrestrictableNames() {
  return HOST_UNRESTRICTABLE_NAMES;
}

/**
 * 把判定层给的「宿主不让收」名单装进槽位（宿主接线与自检都走这里）。
 *
 * ★ 与 setHostRestrictableNames 的**空名单口径相反**（故意）：
 *   这里空数组 = 判定层算过了、结论是 0 个 ⇒ 保留成 []；
 *   null/undefined = 没拿到 ⇒ 保留成 null（页面标注「判定层数据缺失」）。
 *
 * @param {Iterable<string>|null|undefined} names
 * @returns {string[]|null}
 */
export function setHostUnrestrictableNames(names) {
  if (names === null || names === undefined) {
    HOST_UNRESTRICTABLE_NAMES = null;
    return null;
  }
  const list = toNameList(names);
  if (!list) {
    HOST_UNRESTRICTABLE_NAMES = null;
    return null;
  }
  HOST_UNRESTRICTABLE_NAMES = list;
  return HOST_UNRESTRICTABLE_NAMES;
}

/**
 * 判定层给的「可能改过名」清单（**模块级槽位** —— 与 restrictableNames 同一套路）。
 *
 * ★ 这份清单**不是这一页产出的**（判定层那张单才有）——
 *   这一页只负责**消费**它：清单里的工具挂一枚「可能改过名」标记，
 *   所在的那一组底下加一行说明；**清单为空 ⇒ 标记与说明一个字都不显示**。
 * ★ 槽位初始是 null（= 没有清单 = 什么都不显示）⇒ 判定层还没接上时页面照常渲染。
 *
 * @type {Set<string>|null}
 */
let HOST_AMBIGUOUS_NAMES = null;

/**
 * 宿主/判定层给的那份「可能改过名」清单（null = 没有）。
 * @returns {Set<string>|null}
 */
export function getHostAmbiguousNames() {
  return HOST_AMBIGUOUS_NAMES;
}

/**
 * 把那份清单装进槽位（宿主接线与自检都走这里）。
 *
 * @param {Iterable<string>|null|undefined} names 工具名清单
 * @returns {Set<string>|null} 装进去的那份（空清单按「没有」处理）
 */
export function setHostAmbiguousNames(names) {
  if (names === null || names === undefined) {
    HOST_AMBIGUOUS_NAMES = null;
    return null;
  }
  const set = normalizeAmbiguousNames(names);
  HOST_AMBIGUOUS_NAMES = set.size ? set : null;
  return HOST_AMBIGUOUS_NAMES;
}

/**
 * 宿主表单通道保存 + **后置路由刷新**（两条保存路径**共用这一条**）。
 *
 * ★★★ 2026-12-13（t58 F1/F2，用户报障同源）：
 *   两条保存路径（收起名单 / 「新出现的工具默认」开关）**必须**走同一个实现 ——
 *   以前开关那条路径表单 `set` 成功就**直接 return**，路由一次都不调
 *   ⇒ 路由/快照那份数据还是旧值 ⇒ 重开看到旧开关 ⇒ 再保存把旧值写回磁盘。
 *
 * ★ 表单成功**不等于**「都存好了」：
 *   宿主表单只写**它自己那几个字段**；而**页面下次读的那份数据**只有路由会刷新。
 *   ⇒ **表单成功 + 路由失败 ⇒ 如实报部分成功**（`ok:false` + `partial:true`），
 *     绝不让界面显示「已保存」（F2）。
 *
 * @param {object} ctx
 * @param {Record<string, unknown>} values 键 → 新值（宿主表单一次只收一个字段）
 * @param {{ fetch?: Function, route?: string }} [options]
 * @returns {Promise<{ok: boolean, partial?: boolean, channel: string, reason: string, written?: string[]}>}
 */
/**
 * 让宿主**重画一次设置快照**（不改配置，只让路由现场重建一次并写快照）。
 *
 * ★★ 2026-12-13（t58 R54-2）：**GET ?refresh=1**，不是 POST。
 *   · GET 自己会读宿主活配置（F4）⇒ 保存后那次 POST 已经不承重，
 *     只剩第二次写盘 ⇒ 一次保存只该写盘**一次**（表单那一次）。
 *   · 这里只刷新**工具表那一份**（配置值一律现问宿主 ⇒ 不会是旧值）。
 *
 * @param {object} ctx
 * ★★★ 2026-12-26（t16）：**保存来源旗标只由 saveViaHostForm 置位** —— 仅当它成功写入的字段里有
 *   `hiddenTools`（options.afterSaveFields 由 saveViaHostForm 传入 written）时，刷新 URL 才带
 *   `&afterSave=hiddenTools`；页面首屏/后台刷新（fetchLiveOwnership 的 ?refresh=1）与直接调用本函数
 *   都不带该旗标 ⇒ 路由不会把它们当作「用户保存了 hiddenTools」。
 *
 * @param {{ fetch?: Function, route?: string, afterSaveFields?: string[] }} [options]
 * @returns {Promise<{ok: boolean, reason: string}>}
 */
export async function refreshSettingsSnapshot(ctx, options = {}) {
  const route = typeof options.route === 'string' && options.route !== ''
    ? options.route
    : SETTINGS_ROUTE_PATH;
  const fetchImpl = typeof options.fetch === 'function'
    ? options.fetch
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchImpl) {
    return { ok: false, reason: '当前环境没有 fetch（只有浏览器半侧才有）' };
  }
  const savedFields = Array.isArray(options.afterSaveFields)
    ? options.afterSaveFields.filter((field) => typeof field === 'string')
    : [];
  const savedHiddenTools = savedFields.includes('hiddenTools');
  const url = `${route}${route.includes('?') ? '&' : '?'}refresh=1${savedHiddenTools ? '&afterSave=hiddenTools' : ''}`;
  try {
    const response = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json' } });
    const status = Number(response?.status ?? 0);
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (body === null || typeof body !== 'object' || body.ok !== true) {
      return {
        ok: false,
        reason: `插件路由没刷新成功（${url}：HTTP ${status || '无响应'}）`,
      };
    }
    return { ok: true, reason: `插件路由已刷新（${url}）` };
  } catch (error) {
    return {
      ok: false,
      reason: `插件路由没刷新（连不上 ${url}）：${String(error?.message || error)}`,
    };
  }
}

export async function saveViaHostForm(ctx, values, options = {}) {
  const notes = [];
  const written = [];
  const form = ctx?.configForms?.get?.(ENTRY_ID);
  if (!ctx?.configForms) {
    notes.push('表单：宿主没有提供 configForms');
  } else if (!form) {
    notes.push(`表单：宿主表单未找到（configForms 里没有 ${ENTRY_ID}）`);
  } else if (typeof form.set !== 'function') {
    notes.push('表单：找到了宿主表单，但它没有 set 方法');
  } else {
    for (const [field, value] of Object.entries(values || {})) {
      try {
        const accepted = await form.set(field, value);
        if (accepted !== false) {
          written.push(field);
          continue;
        }
        notes.push(`表单：写入被拒（set(${field})=${String(accepted)}）`
          + '——宿主表单只接受标了 volatile 的字段');
      } catch (error) {
        notes.push(`表单：${field} 抛错 ${String(error?.message || error)}`);
      }
    }
  }
  if (!written.length) {
    return { ok: false, channel: 'none', reason: notes.join('；'), written };
  }
  // ★★★ 2026-12-14（t61，真机抓到的回归）：**表单成功 ≠ 落盘成功**。
  //
  //   实测（WSL `dsh web`，宿主 0.2.2-rc.2）：表单 `set()` 回 true，
  //   但 `~/.dsh/profiles/web/cordis.patch.yml` 里 `grep -c hiddenTools` = **0**
  //   —— 一个字都没落盘。于是：
  //     · 路由 GET 回的是「内存里那份」（hidden=1）⇒ 接口看着生效；
  //     · 页面按宿主下发的持久配置渲染（没有 hiddenTools ⇒ 全勾上）
  //     · ⇒ 同一个界面自相矛盾；宿主一重启，用户刚取消的勾选**彻底丢失**。
  //
  //   ★ 为什么以前没暴露：t58 的 R54-2 把「表单成功后再 POST 一次」改成了
  //     「只 GET 刷新快照」。那条改动的前提是「表单自己会落盘」——
  //     **在 0.3.x 上成立，在 0.2.2 上不成立**。这正是两代宿主行为不同的典型。
  //   ⇒ 现在：表单仍然先走（0.3.x 上是**不重启插件的快速应用**），
  //     然后**一律再走一次路由 POST**（`editor.edit` 官方写盘通道，两代宿主都真落盘）
  //     —— 这一次才是「落盘」的证据：它返回 ok，才敢说存住了。
  //   ★ 同值幂等：POST 带的就是刚才那份值；宿主那边 `editor.edit` 把同样的值
  //     合并回去，最终配置不变（0.3.x 上等于重放一次同样的值）。
  // ★★★ 2026-12-14（t61，真机抓到的回归）：**表单成功 ≠ 落盘成功**。
  //
  //   实测（WSL `dsh web`，宿主 0.2.2-rc.2，`view` 线）：表单 `set()` 回 true，
  //   但 `~/.dsh/profiles/web/cordis.patch.yml` 里 `grep -c hiddenTools` = **0**
  //   —— 一个字都没落盘。于是：
  //     · 路由 GET 回的是「内存里那份」（hidden=1）⇒ 接口看着生效；
  //     · 页面按宿主下发的持久配置渲染（没有 hiddenTools ⇒ 全勾上）
  //     · ⇒ 同一个界面自相矛盾；宿主一重启，用户刚取消的勾选**彻底丢失**。
  //
  //   ★ 为什么以前没暴露：t58 的 R54-2 把「表单成功后再 POST 一次」改成了
  //     「只 GET 刷新快照」。那条改动的前提是「表单自己会落盘」——
  //     **在 registry 线上成立，在 view 线上不成立**。
  //
  //   ⇒ 按线分流（判据是**实测的落盘行为**，不是版本号）：
  //     · registry 线：表单自己就落盘 ⇒ **不再补写**（保持「一次写盘 + 免重启」）。
  //     · view 线 / 不知道哪条线：补走一次路由 POST（`editor.edit` 官方写盘通道，
  //       实测在 0.2.2 上真的把键写进了 profile）。这一次才是「落盘」的证据。
  //   ★ 代价（实测）：view 线上 `editor.edit` 会触发宿主 reconcile，这条 POST 要 **~12s**；
  //     但那是**宿主写盘**的代价，不写就等于丢偏好 —— 宁可慢，不可丢。
  //   ★ 同值幂等：POST 带的就是刚才那份值，宿主把同样的值合并回去，最终配置不变。
  const line = typeof options.hostLine === 'string' ? options.hostLine : HOST_LINE;
  if (formPersistsByItself(line)) {
    // 这条线上表单自己会落盘 ⇒ 一次写盘就够。★ t16：把本次真正写入的字段交给刷新调用，仅含 hiddenTools 才带保存旗标。
    const refreshedOnRegistry = await refreshSettingsSnapshot(ctx, { ...options, afterSaveFields: written });
    return {
      ok: true,
      channel: 'config-form',
      reason: refreshedOnRegistry.ok
        ? '宿主表单已接受（插件快照已刷新）'
        : `宿主表单已接受；插件快照没刷新：${refreshedOnRegistry.reason}`
      ,
      written,
    };
  }
  const persisted = await saveResidentConfigViaRoute(ctx, values, options);
  if (!persisted.ok) {
    // ★★ F2：表单成功但**落盘**失败 ⇒ **不许**报完全成功。
    //   ★ 「部分成功」那句话只有一个出处（locale 的 savePartial 词条）⇒
    //     reason 里**不重复**说它，只讲**断在哪一环**（一处口径一种说法）。
    return {
      ok: false,
      partial: true,
      channel: 'config-form',
      reason: `宿主表单已接受（${written.join('、')}），但**没写进持久配置**：${persisted.reason}`
        + '（关掉重开会回到旧值）',
      written,
    };
  }
  // ★ 落盘之后再刷新一次快照：让「下次打开」命中的快照属于**这份新配置**
  //   （快照带 configKey；配置变了它本来就不算数，这里主动写一份新的 ⇒ 首屏仍是秒回）。
  // ★ t16：同上 —— 只有本次写入了 hiddenTools 字段的保存后刷新才带 afterSave=hiddenTools 来源旗标。
  const refreshed = await refreshSettingsSnapshot(ctx, { ...options, afterSaveFields: written });
  if (!refreshed.ok) {
    return {
      ok: false,
      partial: true,
      channel: 'config-form',
      reason: `配置已写进持久配置（${persisted.reason}），但插件快照没刷新：${refreshed.reason}`
        + '（重启后仍然生效；只是这次打开会慢一点）',
      written,
    };
  }
  return {
    ok: true,
    channel: 'config-form',
    reason: '宿主表单已接受，且已写进持久配置（插件快照已刷新）',
    written,
  };
}

/**
 * 宿主是哪条线（`view` = 0.2.x 老线 / `registry` = 0.3.x 新线 / `none` = 没读出来）。
 *
 * ★★ 2026-12-14（t61）：这个只用来决定**保存要不要补一次落盘写** ——
 *   两条线上宿主表单的落盘行为**实测不同**（不是猜的，见 saveViaHostForm 的注释）。
 *   读不到（null）时按**最保险**处理：补写。
 *
 * @type {'view'|'registry'|'none'|null}
 */
let HOST_LINE = null;

/**
 * 记住宿主线（载荷到了就调）。
 * @param {string|undefined} line
 */
export function setHostLine(line) {
  HOST_LINE = typeof line === 'string' && line !== '' ? line : null;
}

/**
 * 现在知道的那条宿主线（null = 还不知道）。
 * @returns {string|null}
 */
export function getHostLine() {
  return HOST_LINE;
}

/**
 * 这条线的宿主表单**会不会自己把值写进持久配置**。
 *
 * ★★ 实测（2026-12-14，t61）：
 *   · `registry`（0.3.x）：会。表单 `set()` 之后 profile 的 patch 里真的出现该键。
 *   · `view`（0.2.2-rc.2）：**不会**。`set()` 回 true，但 `grep -c hiddenTools` 仍是 0；
 *     用户取消的勾选在宿主重启后彻底丢失。
 *   · 还不知道（null）⇒ 当作「不会」⇒ 补写（宁可多写一次，不可丢偏好）。
 *
 * @param {string|null} [line]
 * @returns {boolean}
 */
function formPersistsByItself(line = HOST_LINE) {
  return line === 'registry';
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
 * 🟡「收不掉」的那一类：**判定层**给的逐名名单（宿主不让收的那些，一直看得见）。
 *
 * ★★★ 2026-12-13（t28）：**这一页不再自己相减** ★★★
 *   以前这一页算的是「(这一页列出的工具 ∩ 宿主本轮工具表) − 可被收名单」——
 *   而那两份名单**不同源**：
 *     · 这一页列出的工具 = 载荷里的 hostToolNames = runtime + live + persisted **三份并集**；
 *     · 可被收的那份 = **注入**的那份（这个会话的口径）。
 *   ⇒ 差集被撑大 ⇒ 真机上 **12 个**工具被误标成「DSH 不让藏」（＋锁死 3 个＝用户看到的 15/36）。
 *   ⇒ 现在**判据只有一份**：判定层（lib/index.js 的 judgedUnrestrictableNames）算出来的那份，
 *     与可被收名单**同一次计算、同一个作用域** ⇒ 页面与判定层**同数同名单**。
 *
 * ★ **null 与空数组含义不同**（队长 2026-12-13 拍板）：
 *   · null = **没拿到**（判定层还没算过 / 老路由没这个字段）⇒ 该组标注「判定层数据缺失」，
 *     **不许**当成「一个都不让藏」，也**不许**退回相减。
 *   · []   = 判定层算过了，结论是「0 个」⇒ 页面照实显示 0。
 *   （把「没拿到」读成「全都可收」同样误导 —— 那会让用户以为那些工具随时能收。）
 *
 * @param {Iterable<string>|null|undefined} provided 判定层给的那份（null = 没拿到）
 * @returns {Set<string>|null} 收不掉的那一批；**null = 没拿到**（不是空集合）
 */
export function judgedUnrestrictableNames(provided) {
  if (provided === null || provided === undefined) return null;
  const list = toNameList(provided);
  if (!list) return null;
  return new Set(list);
}

/**
 * 这个工具「现在是不是常驻」（**判定口径必须与 lib/packages.js 的 isResident 一致**）。
 *
 * ★★★ 2026-12-07（task-24 / task-25，用户拍板）：**只看工具名，而且只看收起名单**。
 *   ① 锁名单（isLockedToolName，按名字）⇒ 永远常驻（优先级最高）；
 *   ② 在**收起名单** `hiddenTools` 里 ⇒ 收起（不常驻）；
 *   ③ 其余 ⇒ 常驻（**新装的工具默认常驻**）。
 *   ★ 判定**不看包、不看前缀、不看归属** —— 包和前缀只是设置页上的多选手段。
 *
 * ★ 页面上的勾选框显示的就是它 —— 页面不许说谎：
 *   页面与判定层读的是**同一份实现**（lib/packages.js 的 resolveResidentSelection）⇒ 两边不可能各说各话。
 *
 * ★★ 2026-12-06（单 4 收尾，用户拍板）：🟡「收不掉」**也算常驻**。
 *   用户原话：「这个勾选就是常驻的意思，这个你没办法收就是常驻啊，如果你不勾语义上就对不上」
 *   ⇒ 宿主不让收的那些工具，语义上就是「一直看得见」= 常驻。
 *   ★ 判据**只有**宿主那份「可被收」名单（不写死任何工具名或前缀）。
 *   ★ 这一层**只管「用户勾的 / 锁死的」**；🟡 那一档在渲染层单独判
 *     （渲染层手里有宿主那份名单，见 buildViewModel 的 unrestrictableSet）。
 *
 * @param {string} name 工具名
 * @param {{hiddenTools?: string[]|Set<string>}} selection 当前勾选（收起名单）
 * @param {object} [rows] 行清单（**新口径下不参与判定**，留着只为签名兼容）
 * @returns {boolean}
 */
export function toolIsResident(name, selection, rows) {
  const id = String(name || '').trim();
  if (!id) return false;
  // ① 锁名单（**按名字**）—— 与判定层 lib/packages.js 的 isResident 第一档**逐字同口径**：
  //   锁住的那几个永远常驻，优先级高于用户的任何名单。
  //   ★ 只认 isLockedToolName（不认「归属包在 LOCKED_PACKAGES 里」那一档）——
  //     判定层不认包，页面要是多认一档 ⇒ 页面与宿主就会对同一个工具给出不同答案。
  if (isLockedToolName(id)) return true;
  // ★ 收起名单（**唯一真相**）。
  //   · 新形状：selection.hiddenTools 就是它；
  //   · 老形状（packages / tools / allPackages）：**先归一化**（materializeSelection）
  //     再读 —— 归一化只用页面上的分组（包组 → 工具名展开），**不看归属、不看前缀**。
  //     ★ 不这么做的话，同一份输入在 toolIsResident 与 materializeSelection 里会是两个答案
  //       （页面自己跟自己不一致）⇒ 页面在说谎。
  const hidden = selection?.hiddenTools !== undefined
    ? hiddenToolSet(selection)
    : new Set(materializeSelection(rows, selection).hiddenTools);
  return !hidden.has(id);
}

/**
 * 这一份「收起名单」（工具名集合）。
 *
 * ★ 口径（2026-12-07 / task-24）：**收起名单是唯一的真相** ——
 *   不在名单里 = 常驻，在名单里 = 收起。
 *   页面内部到处用这个形状（selection.hiddenTools），存进配置时写成字符串数组。
 *
 * @param {{hiddenTools?: string[]|Set<string>}} selection
 * @returns {Set<string>}
 */
export function hiddenToolSet(selection) {
  const raw = selection?.hiddenTools;
  if (!raw) return new Set();
  if (raw instanceof Set) return new Set(raw);
  if (Array.isArray(raw)) {
    return new Set(raw.filter((x) => typeof x === 'string' && x.trim()));
  }
  if (typeof raw[Symbol.iterator] === 'function') {
    return new Set([...raw].filter((x) => typeof x === 'string' && x.trim()));
  }
  return new Set();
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
  // ★★★ 2026-12-07（task-25，收起名单口径）：**机制层只剩这一条路**。
  //   「取消勾选」= 把这个工具**加入收起名单**（它不再常驻）。
  //   · 锁死的工具（按名字认，与判定层 isResident 同一口径）**摘不动** ⇒ 跳过。
  //   · **不再**摘包名、**不再**点名保留同包其余工具：
  //     判定已经改成「只看工具名」⇒ 每个工具在收起名单里各自独立
  //     ⇒ 取消一个，同包其余的常驻状态**一个字都不动**（老口径那套「摘包名 + 逐个点名」
  //       在新模型里**结构上不存在**，留着只会引入按包/按前缀的判定）。
  let count = 0;
  for (const name of removing) {
    if (!name) continue;
    if (isLockedToolName(name)) continue;
    if (next.hiddenTools.has(name)) continue;
    next.hiddenTools.add(name);
    count += 1;
  }
  return count;
}

/**
 * 把「这一页知道的工具」按**插件包**分组，产出页面上要画的组行。
 *
 * 组行形状：
 *   { kind: 'group', id, prefix, package, label, solo, names: string[], tools: object[],
 *     calls, toolCount, zh, locked }
 *   · id = **包名**（「独立工具」组用 SOLO_GROUP_ID）
 *   · package = 这一组属于哪个包（空串 = 「独立工具」组）
 *   · prefix = **兼容字段**（两份副本要能逐字对齐）⇒ 装的是**包名**
 *   · tools = 组里每个工具一行要的东西（{ id, calls, owner, locked }）
 *   · locked = 这一组**一个都取消不了**（本插件自己那个包）
 *
 * @param {{packages?: object[], tools?: object[], anomalies?: object[], toolCalls?: object}} rows
 * @returns {object[]}
 */
export const SOLO_GROUP_ID = '__solo__';

/**
 * 「按前缀归并」那一组的组 id 前缀（`__prefix__:canvas_`）。
 *
 * ★ 为什么带 `__` 前后缀：它**不是包名**、也不是工具名 —— 组 id 必须一眼看出来
 *   「这是页面自己编的一个容器」，不能冒充磁盘上的任何东西（见下面 buildGroups 的注释）。
 */
export const PREFIX_GROUP_ID_PREFIX = '__prefix__:';

/**
 * 一个前缀下**至少**要有几个工具才值得单独成组。
 *
 * ★ 为什么不是 1（2026-12-14，t16）：只有一个成员的前缀（`cua_run_code` 的 `cua_run_`）
 *   单独成一组 = 组名对用户没有任何信息量，只是把「独立工具」那一组打散成
 *   一堆只有一个工具的小组，反而更难找。**≥2 才是「一族」的证据**。
 */
const PREFIX_GROUP_MIN = 2;

/**
 * 把「认不出包的工具」按**名字前缀**细分（族级归并）。
 *
 * ★ 前缀用 {@link toolPrefix}（**第一个** `_` 之前，含 `_`）—— 这是**展示层**的族概念。
 *   注意它和 lib/tool-ownership.js 里 `toolNamePrefix`（**最后**一个 `_` 之前）**不是**一回事，
 *   两个规则各有各的用途、不要合并：
 *     · 展示（这里）：要的是「族」⇒ 越粗越好（`agent_teams_*` 全归一族）；
 *     · 归属推断（tool-ownership）：要的是「安全性」⇒ 越细越安全
 *       （否则 `list_subagent_models` 会让 `list_` 这个前缀认掉 `list_agents`，认错包）。
 *
 * @param {string[]} solo 认不出包的工具名
 * @returns {{prefixGroups: {prefix: string, names: string[]}[], lone: string[]}}
 */
export function splitSoloByPrefix(solo) {
  const buckets = new Map();
  const lone = [];
  for (const raw of Array.isArray(solo) ? solo : []) {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) continue;
    const prefix = toolPrefix(name);
    if (!prefix) { lone.push(name); continue; }
    if (!buckets.has(prefix)) buckets.set(prefix, []);
    buckets.get(prefix).push(name);
  }
  const prefixGroups = [];
  for (const [prefix, names] of buckets) {
    if (names.length < PREFIX_GROUP_MIN) { for (const n of names) lone.push(n); continue; }
    names.sort();
    prefixGroups.push({ prefix, names });
  }
  prefixGroups.sort((a, b) => (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0));
  lone.sort();
  return { prefixGroups, lone };
}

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
  // ★ 分组按**归属包**：认不出具体包的（归属为空 / 宿主牌子）落「独立工具」组。
  const ownerOfName = (name) => {
    const meta = info.get(name);
    return (meta && meta.owner) || ownerOfTool(name, rows);
  };
  const { groups, prefixGroups, lone } = groupToolNames(names, ownerOfName);
  const out = [];
  for (const group of groups) {
    // ★ 一个组 = 一个包（group.prefix 装的是包名，见 groupToolNames 的说明）。
    const pkg = group.prefix;
    const tools = group.names.map((name) => {
      const meta = info.get(name) || { calls: 0, owner: null, anomaly: null };
      const owner = meta.owner || ownerOfTool(name, rows);
      return { id: name, calls: meta.calls, owner, anomaly: meta.anomaly, locked: isLockedTool(name, owner) };
    });
    out.push({
      kind: 'group',
      id: pkg,
      prefix: pkg,
      package: pkg,
      label: pkg,
      solo: false,
      names: [...group.names],
      tools,
      calls: tools.reduce((sum, t) => sum + (t.calls || 0), 0),
      toolCount: tools.length,
      // ★ 2026-12-09（用户拍板）：组头**只显示完整包名** —— 不再有「中文名 · 包名」两段，
      //   组对象上也就没有 zh 字段了（手写中文名表已整张删掉，见 lib/packages.js）。
      locked: groupIsLocked(pkg, tools),
    });
  }
  // ★ 「认不出具体包」的工具（归属为空 / 宿主牌子）全部归到「独立工具」这一组
  //   （用户 2026-12-07 拍板：不要另造「未归属工具」组）。
  //   ★ 2026-12-14（t16）补充：其中**同前缀 ≥2 个**的那一族，先按前缀单独成组
  //     （用户报的「分组错乱」第 3 条：`web_search` / `web_fetch` 这种明显是一家的，
  //      混在「独立工具」里跟真正孤立的工具一样待遇，认不出是谁家的也看不出是一族）。
  //     ★ 组名 = **前缀原样**（`web_`）—— 它**不是包名**，页面会额外标一行
  //       「按前缀归并」，绝不冒充包名（见渲染处的 byPrefix 分支）。
  //     ★ 只剩**无前缀的单个名字**（`skill` / `workflow`）才落「独立工具」组。
  //   ★ 这一轮会被「前置剔除」捡走的工具：它们在别的组里不出现，必须有人接着 ——
  //     否则页面上就**凭空少几个工具**（balance 硬校验会当场判红）。
  const leftover = [];
  for (const pg of prefixGroups) {
    // ★ 2026-12-14（t16）：**锁死的工具不参与前缀归并**。
    //   它们本来就会被抽到「不可取消」那一组（收不掉的单独一栏），
    //   再按前缀归一次 = 同一批工具出现两处，而且会造出 `tool_` 这种
    //   「前缀」名（本插件自己的 tool_visibility_* 就是这种）——
    //   拿它当组名对用户毫无意义，还会让人以为有个叫 `tool_` 的插件。
    //   ★ 滤掉之后不足 2 个 ⇒ 整组不成立（理由同 PREFIX_GROUP_MIN）；
    //     被滤掉的名字回到「独立工具」那一批（它们照常列出、照常可勾，一个都不丢）。
    const names = pg.names.filter((name) => !isLockedToolName(name));
    for (const name of pg.names) if (isLockedToolName(name)) leftover.push(name);
    if (names.length < PREFIX_GROUP_MIN) {
      for (const name of names) leftover.push(name);
      continue;
    }
    const tools = names.map((name) => {
      const meta = info.get(name) || { calls: 0, owner: null, anomaly: null };
      const owner = meta.owner || ownerOfTool(name, rows);
      return { id: name, calls: meta.calls, owner, anomaly: meta.anomaly, locked: isLockedTool(name, owner) };
    });
    out.push({
      kind: 'group',
      id: PREFIX_GROUP_ID_PREFIX + pg.prefix,
      // ★ prefix 装**前缀原文**；package 留空 —— 这一组没有包，「不冒充包名」。
      prefix: pg.prefix,
      package: '',
      label: pg.prefix,
      solo: false,
      // ★ 这一组是**按前缀归并**出来的（不是包组）—— 渲染靠它区分措辞与样式。
      byPrefix: true,
      names: [...names],
      tools,
      calls: tools.reduce((sum, t) => sum + (t.calls || 0), 0),
      toolCount: tools.length,
      locked: tools.length > 0 && tools.every((t) => t.locked),
    });
  }
  // ★ 没被任何前缀组接走的（无前缀的单名 + 上面滤出来的锁死工具 + 不足 2 个的族）
  //   统统落「独立工具」——工具一个都不许丢（balance 硬校验盯着）。
  const soloRest = [...new Set([...lone, ...leftover])].sort();
  if (soloRest.length > 0) {
    const tools = soloRest.map((name) => {
      const meta = info.get(name) || { calls: 0, owner: null, anomaly: null };
      const owner = meta.owner || ownerOfTool(name, rows);
      return { id: name, calls: meta.calls, owner, anomaly: meta.anomaly, locked: isLockedTool(name, owner) };
    });
    out.push({
      kind: 'group',
      id: SOLO_GROUP_ID,
      prefix: '',
      package: '',
      label: PAGE_COPY.noPrefixGroupLabel,
      solo: true,
      names: [...soloRest],
      tools,
      calls: tools.reduce((sum, t) => sum + (t.calls || 0), 0),
      toolCount: tools.length,
      // ★ 「独立工具」组里的工具来自各个包 ⇒ **没有一个包名能代表它**（组头用固定词条），
      //   所以组对象上没有包名，也没有 zh 字段。
      locked: tools.length > 0 && tools.every((t) => t.locked),
    });
  }
  return out;
}

/* ───────────────── 「不可取消」那一组（2026-12-07 task-28） ───────────────── */

/**
 * 「不可取消」那一组的组 id（**常量** —— 不是包名，也不是任何工具名）。
 *
 * ★ 为什么必须是一个**页面自己的**常量：
 *   这一组**不对应任何插件包** —— 它是把「收不掉」的工具从各个包里**抽出来**
 *   重新编的一组（用户 2026-12-07 拍板：「所有不可取消的放一起折叠起来放到
 *   类似按能力分组的一个新的分组，作为指定的第一个分组」）。
 *   ⇒ 组 id 不能是任何真包名（否则会和包组撞车），也不能是任何工具名。
 */
export const LOCKED_GROUP_ID = '__locked__';

/**
 * 把「不可取消」的工具从各自分组里**抽出来**，编成**排第一**的独立一组。
 *
 * ★ 「不可取消」的判定（**只用运行时事实，不写死任何工具名/包名**）：
 *   ① **锁名单**（isLockedToolName）—— 插件护着的那些，永远常驻、取消不了；
 *   ② **宿主不让收**（不在宿主给的 restrictableNames 里）—— 压根收不掉。
 *   两条任一命中就算（调用方把两条并成一个集合传进来 —— 见 buildViewModel）。
 *
 * ★ 为什么从原分组里**移除**而不是复制一份：
 *   同一个工具在两个组里出现两次 ⇒ 用户看到的勾选框会跟实际对不上（页面不许说谎）。
 * ★ 某个包的工具**全**被抽走 ⇒ 那一组**整组不显示**（空组对用户没有意义）。
 *
 * ★ 这一组是**显示层**的重排：底下那套「收起名单」机制一个字都没动。
 *
 * @param {object[]} groups buildGroups 的产物
 * @param {Set<string>|Iterable<string>} unremovable 「不可取消」的工具名
 * @param {{label?: string, unrestrictableKnown?: boolean}} [options] 这一组的显示名（走词条，默认取 PAGE_COPY）；
 *        unrestrictableKnown = 判定层那份「宿主不让收」的名单**拿到没有**
 *        （false ⇒ 组头那一段显示「未知」，不许显示一个假的数字）
 * @returns {object[]} 新的分组表（「不可取消」组在第一位）
 */
export function splitUnremovableGroup(groups, unremovable, options = {}) {
  const list = Array.isArray(groups) ? groups : [];
  const set = unremovable instanceof Set ? unremovable : new Set(unremovable || []);
  const unremovableKnown = options?.unrestrictableKnown !== false;
  if (!set.size) return [...list];
  const movedNames = [];
  const movedTools = [];
  const kept = [];
  for (const group of list) {
    const names = Array.isArray(group?.names) ? group.names : [];
    const tools = Array.isArray(group?.tools) ? group.tools : [];
    const hitNames = [];
    const restNames = [];
    for (const name of names) {
      if (set.has(name)) hitNames.push(name); else restNames.push(name);
    }
    if (!hitNames.length) { kept.push(group); continue; }
    movedNames.push(...hitNames);
    for (const tool of tools) if (set.has(tool?.id)) movedTools.push(tool);
    // ★ 这一组被抽空了 ⇒ 整组不显示（不留空组）。
    if (!restNames.length) continue;
    const restTools = tools.filter((tool) => !set.has(tool?.id));
    kept.push({
      ...group,
      names: restNames,
      tools: restTools,
      toolCount: restNames.length,
      calls: restTools.reduce((sum, tool) => sum + (Number(tool?.calls) || 0), 0),
    });
  }
  if (!movedNames.length) return [...list];
  movedNames.sort();
  const label = typeof options?.label === 'string' && options.label.trim()
    ? options.label
    : PAGE_COPY.lockedGroupLabel;
  const lockedGroup = {
    kind: 'group',
    id: LOCKED_GROUP_ID,
    prefix: '',
    package: '',
    label,
    solo: false,
    names: [...movedNames],
    tools: movedTools,
    calls: movedTools.reduce((sum, tool) => sum + (Number(tool?.calls) || 0), 0),
    toolCount: movedNames.length,
    // ★ 这一组**不属于任何包** ⇒ 组对象上没有包名、也没有 zh 字段
    //   （2026-12-09：手写中文名表已删，zh 这个字段整个不存在了）。
    // ★ 这一组**不是**「本插件自己的元工具」那一组（locked 的理由不一样）：
    //   那一组是「插件护着它」，这一组是「**它根本收不掉**」⇒ 说明文案也不一样。
    locked: false,
    unremovable: true,
    // ★ 2026-12-13（t28）：判定层那份名单**拿到没有**（组头据此显示「未知」还是真实数字）。
    unrestrictableKnown: unremovableKnown,
  };
  return [lockedGroup, ...kept];
}

/**
 * 这一组**默认是不是展开的**（页面打开时的默认状态）。
 *
 * ★ 口径（2026-12-07 task-28）：**默认折叠** —— 用户要看得自己点开。
 *   · 「不可取消」那一组：默认折叠（用户原话：「默认是折叠的，用户需要看的时候自己展开来看」）。
 *   · 其它组：保持它们原来的默认（这一页的默认就是**全折叠**）。
 *   · **唯一的例外是搜索**：搜到东西时命中组自动展开（task-43 钉的规矩）——
 *     搜了看不到结果 ⇒ 搜索功能就废了。
 *
 * @param {string} groupId
 * @param {{query?: string, expandedGroupIds?: string[]}} [state]
 * @returns {boolean} 该组的 <details> 默认要不要 open
 */
export function groupOpenState(groupId, state = {}) {
  const ids = Array.isArray(state?.expandedGroupIds) ? state.expandedGroupIds : [];
  if (ids.includes(groupId)) return true;
  return Boolean(String(state?.query || '').trim());
}

/**
 * 这一组归哪个包（**按组内工具的归属投票**：票数最多的那个赢）。
 *
 * ★ 为什么按票数而不是取第一个：
 *   一组工具**可能**来自不同包（比如「独立工具」组里混着好几个包的工具），
 *   取第一个会让组头显示一个跟大多数工具无关的包名。
 * ★ 按包分组之后，**包组**里的工具归属是同一个包 ⇒ 投票必然全票 ⇒ 结论唯一。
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
  // ★ 一个组里的工具**可能**来自好几个包（真机上「独立工具」组里就有好几个不同的归属）。
  //   ⇒ 只有当一个包**明显占多数**（≥60%）时才算「这一组属于它」，
  //     否则返回 null（界面上只显示前缀 —— 宁可少说，不可说错）。
  if (!best || !total || bestVotes / total < 0.6) return null;
  return best;
}

/**
 * 一个包在界面上的**显示名**。
 *
 * ★★ 2026-12-09（用户拍板）：真包 ⇒ **完整包名**（与插件市场列表一字不差），
 *   不再查任何手写中文名 —— 那张 53 条的中文名表已整张删掉（见 lib/packages.js 的 PACKAGE_INFO）。
 * ★ 唯一例外是**分类标签**（不是真包的概念，如 dsh-host = 宿主内置）：
 *   它没有包名可显示，也不许显示成编造的包名 ⇒ 走**宿主语言词条**
 *   （中文「宿主内置」/ 英文「Host built-in」，由 registerSettingsSection 注册进宿主 locale）。
 *   渲染时用 .pkg-category 这个独立样式与真包名区分。
 *
 * @param {string|null} pkg 包名（或分类标签）
 * @param {object} [copy] 当前语言的词条表（缺省 = 中文那一份）
 * @returns {string} 显示名；空输入返回 ''
 */
export function packageDisplayName(pkg, copy = PAGE_COPY) {
  const key = canonicalPackage(pkg);
  if (!key) return '';
  let info = null;
  try {
    info = describePackage(key);
  } catch {
    info = null;                 // 认不出来就只显示包名（绝不编一个名字）
  }
  if (!info) return key;
  if (info.category) {
    const table = copy && typeof copy === 'object' ? copy : PAGE_COPY;
    return table[info.labelKey] || PAGE_COPY[info.labelKey] || info.name;
  }
  return info.name;
}

/**
 * 这一组是不是**锁死**的（组头与组内每个工具的勾选框都点不动）。
 *
 * ★ 按**包名**认（2026-12-07，按包分组后必须这么认）：本插件自己那个包
 *   在 LOCKED_PACKAGES 里 ⇒ 整组锁死（**不写死包名** —— 名单只有一份，在 packages.js）。
 * ★ 组里**每个**工具都锁死 ⇒ 整组也锁死（老口径保留：归属数据拿不到时那一组照样锁得上）。
 *
 * @param {string} pkg 这一组的包名（空 = 「独立工具」组）
 * @param {{locked?: boolean}[]} tools 组里的工具行
 * @returns {boolean}
 */
export function groupIsLocked(pkg, tools) {
  if (pkg && LOCKED_PACKAGES.includes(canonicalPackage(pkg))) return true;
  return Array.isArray(tools) && tools.length > 0 && tools.every((t) => t?.locked);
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
 * ★★★ 口径（2026-12-06，用户报障后拍板 ——「方案 A」；2026-12-07 按包分组后组名 = 包名）★★★：
 *   ① **工具名命中** ⇒ 返回该组，但**只保留命中的那些工具**；
 *   ② **组名（= 包名）/ 中文包名命中**、而组内**没有**任何工具名命中 ⇒ 返回**整组**。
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
    // ② 组名（= **完整包名**）命中（组内没有工具名命中）⇒ 整组返回。
    //   ★ 2026-12-09：中文包名那条规则**已删** —— 手写中文名表没了，组对象上也没有 zh 字段，
    //     留着它只会是一条永远匹配不上的死规则。
    if (String(group?.label || '').toLowerCase().includes(kw)) { out.push(group); continue; }
    if (String(group?.prefix || '').toLowerCase().includes(kw)) { out.push(group); continue; }
  }
  return out;
}

/* ───────────── 显示顺序：**只用「统计」那份**排（2026-12-14 t6，用户拍板） ───────────── */

/**
 * 页面**生效的调用次数**（= 排序与显示共用的那一份）。
 *
 * ★★★ 2026-12-14（t6，用户拍板 F1）：**只有「统计」那份结果算数**。
 *   · 「统计」那份 = 用户点「统计」、按**他选的那几天**算出来的那份（statsResult.top）；
 *   · **采集数据**（rows.toolCalls = 按天表**整张**累加、页面挂载那一刻取一次）
 *     **不当数** —— 它跟页面上显示的数字不是同一份（窗口不同、时点不同）⇒
 *     拿它排序就会出现「屏幕上 15 次的组排在 900 次的组前面」，而且这份错顺序会被落盘。
 *   · **没有统计结果 ⇒ null**（= 没有可排的数）⇒ 排序按**名字**走
 *     （见 computeDisplayOrder：**绝不用采集数据顶上**）。
 *
 * @param {object|null} statsResult computeStats 的返回值
 * @returns {Record<string, number>|null} 工具名 → 调用次数；null = 没有统计结果
 */
export function effectiveToolCalls(statsResult) {
  const top = statsResult && Array.isArray(statsResult.top) ? statsResult.top : null;
  if (!top || !top.length) return null;
  /** @type {Record<string, number>} */
  const m = Object.create(null);
  for (const item of top) {
    const name = typeof item?.name === 'string' ? item.name : '';
    const n = Number(item?.calls);
    if (!name || !Number.isFinite(n) || n <= 0) continue;
    m[name] = Math.floor(n);
  }
  return Object.keys(m).length ? m : null;
}

/**
 * 一个工具自己的调用次数（没有记录 ⇒ 0）。
 * @param {string} name
 * @param {Record<string, number>|null} calls **生效的**调用次数（effectiveToolCalls 的产物）
 * @returns {number}
 */
export function toolCallCount(name, calls) {
  if (!calls || typeof calls !== 'object') return 0;
  return Number(calls[name]) || 0;
}

/**
 * 一个工具在页面上**算不算「已勾选」**（勾选框勾着的口径）。
 *
 * ★ 与 groupToolRow 的勾选框同源：🟡「收不掉」的强制勾上、锁死的永远勾着、
 *   其余看它常不常驻（不在收起名单里 = 常驻）。排序只**沿用**这个口径，不改它。
 */
function isPickedForOrder(name, rows, selection, unrestrictable) {
  if (unrestrictable && typeof unrestrictable.has === 'function' && unrestrictable.has(name)) return true;
  if (isLockedToolName(name)) return true;
  return toolIsResident(name, selection, rows);
}

/**
 * 算一份**显示顺序快照**（包层 + 包内工具层）。
 *
 * 用户 2026-12-09 拍板的规则：
 *   **包层** ①「不可取消」固定第一；②有勾选的包（全勾 / 部分勾**不拆段**）按
 *   「包内**已勾选工具**的调用数之和」降序；③一个都没勾的包按「包内**所有工具**之和」降序；
 *   ④并列按包名稳定排序。
 *   **包内** 已勾选的在上（调用数降序）⇒ 未勾选的在下（调用数降序）；并列按名字稳定排序。
 *   ⇒ 0 次的工具 / 包自然沉到各自段的最下面。
 *   ★ 「独立工具」组（__solo__）**不是特殊的一档**：它跟别的包组一样，
 *     按**已勾选工具的调用数之和**参与排序（2026-12-14 t6，用户拍板）。
 *
 * ★★★ 2026-12-14（t6，用户拍板 F1）：**次数只认「统计」那份**（calls = effectiveToolCalls 的产物）。
 *   · `calls` 为 null（**没有统计结果**）⇒ **按名字排**（包层按包名、包内按工具名），
 *     **绝不用采集数据（rows.toolCalls）顶上** —— 没有统计数据就没有「按次数排」这回事。
 *   · 排序用的数与页面上显示的数**同源**（都是用户选的那几天）⇒
 *     屏幕上「900 次」的组一定排在「15 次」的组前面。
 *
 * ★ 这个函数是**纯**的，但**只在两个时机被调用**（「统计」成功 / 「保存」成功）——
 *   结果由页面组件持有（state.displayOrder）并落盘，不是每帧现算
 *   （每帧现算 = 实时重排 = 用户明确不要的「会跳来跳去」）。
 *
 * @param {object[]} groups 显示用的组（含「不可取消」那一组）
 * @param {Record<string, number>|null} calls **生效的**调用次数（=「统计」那份；null = 没有统计结果）
 * @param {object} [selection] 当前勾选（收起名单）
 * @param {{unrestrictable?: Set<string>, rows?: object}} [options]
 *        rows 只给「老形状勾选名单」的展开用（见 materializeSelection），**不参与次数计算**
 * @returns {{packages: string[], tools: Record<string, string[]>}}
 */
export function computeDisplayOrder(groups, calls, selection, options = {}) {
  const unrestrictable = options.unrestrictable || null;
  const rows = options.rows || null;
  const list = Array.isArray(groups) ? groups : [];
  // ★ 有没有可排的数（= 有没有统计结果）。没有 ⇒ 全程按名字排。
  const hasCalls = !!calls && typeof calls === 'object';
  const picked = (name) => isPickedForOrder(name, rows, selection, unrestrictable);
  const sumCalls = (names) => names.reduce((total, name) => total + toolCallCount(name, calls), 0);
  const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

  /** @type {{id: string, pinned: number, pickedFirst: number, sum: number}[]} */
  const entries = [];
  /** @type {Record<string, string[]>} */
  const tools = Object.create(null);
  for (const group of list) {
    const id = typeof group?.id === 'string' ? group.id : '';
    if (!id) continue;
    const names = [...new Set([...(group.allNames || []), ...(group.names || [])])];
    const pickedNames = names.filter(picked);
    // 包内顺序：已勾选的在上（次数降序）⇒ 未勾选的在下（次数降序）⇒ 并列按名字。
    // ★ 没有统计结果 ⇒ **只按名字**（不按勾选分段、也不按次数）。
    tools[id] = [...names].sort((a, b) => {
      if (!hasCalls) return byName(a, b);
      const seg = (picked(a) ? 0 : 1) - (picked(b) ? 0 : 1);
      if (seg !== 0) return seg;
      const diff = toolCallCount(b, calls) - toolCallCount(a, calls);
      if (diff !== 0) return diff;
      return byName(a, b);
    });
    entries.push({
      id,
      // ①「不可取消」固定第一（组对象上带着 unremovable 标记）。
      pinned: group.unremovable === true ? 0 : 1,
      // ②有勾选（含全勾 / 部分勾）⇒ 0；③一个都没勾 ⇒ 1。
      // ★ 没有统计结果 ⇒ 一律 0（= 不按勾选分段 ⇒ 只剩「名字」这一条排序依据）。
      pickedFirst: hasCalls ? (pickedNames.length > 0 ? 0 : 1) : 0,
      // ②按「已勾选工具」之和；③按「全部工具」之和。
      // ★ 没有统计结果 ⇒ 一律 0（= 不用采集数据排序）。
      sum: hasCalls ? (pickedNames.length > 0 ? sumCalls(pickedNames) : sumCalls(names)) : 0,
    });
  }
  entries.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned - b.pinned;
    if (a.pickedFirst !== b.pickedFirst) return a.pickedFirst - b.pickedFirst;
    if (a.sum !== b.sum) return b.sum - a.sum;
    return byName(a.id, b.id);
  });
  return { packages: entries.map((entry) => entry.id), tools };
}

/**
 * 把一份顺序快照**应用**到组上（不改原对象 / 原数组）。
 *
 * 快照里没有的组 / 工具（新装进来的）⇒ 排在最后、保持原来的相对顺序 ——
 * 宁可沉底，也不凭空插到用户已经看惯的位置。
 *
 * @param {object[]} groups
 * @param {{packages: string[], tools: Record<string, string[]>}} order
 * @returns {object[]} 新数组（组对象是浅拷贝）
 */
export function applyDisplayOrder(groups, order) {
  const list = Array.isArray(groups) ? groups : [];
  const groupRank = new Map();
  for (const [index, id] of (order?.packages || []).entries()) groupRank.set(id, index);
  const rankOf = (rank, name) => (rank.has(name) ? rank.get(name) : Number.MAX_SAFE_INTEGER);
  const ordered = list.map((group) => {
    const namesRank = new Map();
    for (const [index, name] of (order?.tools?.[group?.id] || []).entries()) namesRank.set(name, index);
    const sortNames = (names) => {
      if (!Array.isArray(names)) return names;
      return [...names].sort((a, b) => rankOf(namesRank, a) - rankOf(namesRank, b));
    };
    const sortTools = (tools) => {
      if (!Array.isArray(tools)) return tools;
      return [...tools].sort((a, b) => rankOf(namesRank, a?.id) - rankOf(namesRank, b?.id));
    };
    return {
      ...group,
      names: sortNames(group.names),
      allNames: sortNames(group.allNames),
      tools: sortTools(group.tools),
    };
  });
  return ordered
    .map((group, index) => ({ group, index }))
    .sort((a, b) => (rankOf(groupRank, a.group?.id) - rankOf(groupRank, b.group?.id)) || (a.index - b.index))
    .map((item) => item.group);
}

/* ═══════════════ 显示顺序快照：整页一份，**只有两个按钮会重算** ═══════════════ */

/**
 * ★★★ 设置页的**显示顺序快照** —— 用户 2026-12-14 拍板的规则（**别再改回去**）★★★
 *
 *   整个设置页是**一份快照**：
 *   ① 打开页面：**只读**上次落盘的那份；没有 ⇒ **默认顺序（按名字）** ——
 *      **不计算、不落盘、不阻塞首屏**；
 *   ② 点统计页的「统计」**成功**后 ⇒ 重算排序并落盘；
 *   ③ 点常驻勾选页的「保存」**成功**后 ⇒ 重算排序并落盘；
 *   ④ **其它任何时机都不重算**：切页签 / 勾选 / 数据刷新（宿主换了 rows）/ 重新打开。
 *
 * ★★ 两句话，下次不用再查（**用户 2026-12-14 原话的意思**）：
 *   · **排序快照的来源是统计数据，没有统计数据就没有快照**
 *     —— 插件首次安装时还没点过「统计」，数据是 0（且默认全部常驻）⇒
 *       **没有数据就没有「重算」这回事**，按名字排即可。
 *   · **打开只读，不重算**
 *     —— 打开页面**只读**上次落盘的那份；读不到就按默认顺序，**一个字都不算**。
 *
 * ★ 为什么必须是「快照」而不是「每帧现算」（用户原话「不要实时重排，否则会跳来跳去」）：
 *   现算 = 勾一下 / 取消一下 ⇒ 顺序立刻跟着变 ⇒ 列表在手指底下跳。
 *   快照 = 顺序**在用户点那两个按钮之前**一个字都不动。
 *
 * ★★ 为什么以前会停在「全 0 次 = 按名字排」（2026-12-14 修掉的那个现象）：
 *   以前快照挂在**数据对象**上 ⇒ 数据后到（换了一份 rows）就重算一次，
 *   而那一刻按天表还没到 ⇒ 算出来的是「全 0 次」那份顺序 ⇒ 顺序就此定住。
 *   ⇒ 现在顺序**不再挂在数据对象上**：谁持有它由**页面组件**决定（state），
 *     组件只在上面 ②③ 两个时机换它；打开页面读的是**落盘那份**，读不到就按默认顺序。
 *
 * ★ 三条实现口径（**一处一种说法**，别再引入第二条路）：
 *   · 算：computePageDisplayOrder(state) —— 纯函数，渲染与重算**共用**这一份组口径；
 *   · 用：buildViewModel 按 state.displayOrder **应用**（没有 ⇒ 原样渲染 = 默认顺序）；
 *   · 存：宿主侧 <dataDir>/display-order.json（GET/POST 显示顺序路由）。
 */

/**
 * ⚠⚠ **已删**（2026-12-14，t1）：「快照挂在 rows 对象上」那一套**整个删干净**
 *   （实现、名字、字段、测试都没了 —— 这里也不留名，免得下一个人照着名字把它修回来）。
 *   挂在数据对象上 ⇒ 数据一刷新就重算 ⇒ 顺序在数据到达那一刻变一次
 *   （正是「数据后到 ⇒ 顺序停在全 0 次 = 按名字排」那个现象的根因）。
 *   ⇒ 现在由**页面组件**持有（state），重算时机只有「统计」「保存」两个按钮。
 *   ⇒ 计算入口见 computePageDisplayOrder；应用入口见 buildViewModel。
 */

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
 * ★★★ 2026-12-07（task-24 / task-25，用户拍板）：**收起名单是唯一的真相**。
 *   · 新存储 `hiddenTools` = **被收起的工具名**（不在里面 = 常驻；新装的工具默认常驻）；
 *   · ★ 2026-12-07：老配置的读时换算**已删除**（下面的换算法保留作历史记录）
 *     （换算规则在判定层 lib/packages.js 的 resolveResidentSelection 里）——
 *     用户不必重新勾一遍，勾选状态原样延续。
 *   ⇒ 页面与判定层读的是**同一份实现** ⇒ 两边不可能各说各话。
 *
 * @param {unknown} config 宿主那份配置
 * @param {{toolNames?: string[]}} [ctx] 工具全表（老配置换算时要知道「有哪些工具」）
 * @returns {{hiddenTools: string[], hiddenPackages: string[], locked: string[],
 *            locked: string[],
 *            packages: string[], tools: string[], allPackages: boolean, allTools: boolean}}
 */
export function selectionFromConfig(config, ctx) {
  const raw = config && typeof config === 'object' ? config : {};
  // ★★★ 2026-12-07（task-25）：**与判定层同一份实现**（lib/packages.js 的 resolveResidentSelection）。
  //   · 新存储 `hiddenTools` = **收起名单**（不在里面 = 常驻；新装的工具默认常驻）；
  //   · 老配置（residentPackages / residentTools）在**读取的时候**换算一次（换算规则在判定层里）；
  //     用户不必重新勾一遍，勾选状态原样延续。
  //   ⇒ 页面与判定层读的是**同一份实现** ⇒ 两边不可能各说各话。
  //   ★ ctx = { toolNames }（工具全表）：老配置换算时要知道「有哪些工具」才能展开；
  //     不给就由判定层拿运行时归属兜底（见 pageResidentCtx）。
  // ★★★ 2026-12-13（t52）：**优先级写死在这一条**（页面与判定层同一份实现）——
  //   ① **已保存名单优先**：hiddenTools 里的名字一律按名单走（收起）；
  //      「新出现的工具默认」**不许**覆盖它。
  //   ② 名单外、**以前就见过**的名字 ⇒ 保持原状（不猜、不动）。
  //   ③ 名单外、**第一次出现**的名字 ⇒ 才由「新出现的工具默认」决定。
  //   ★ 这三条由判定层那一份实现执行（lib/packages.js 的 resolveResidentSelection）：
  //     页面只把「已保存名单」与「新工具默认值」一起递进去 ⇒ 两边不可能各说各话。
  //   ★ 以前页面只递了 hiddenTools ⇒ 「新工具默认值」在页面上**完全不起作用**
  //     （页面一律显示成勾上，判定层却按开关收着 ⇒ 用户一保存，开关的意图被写没）。
  const sel = resolveResidentSelection({
    [CONFIG_KEY_HIDDEN]: raw[CONFIG_KEY_HIDDEN],
    [CONFIG_KEY_NEW_TOOL_RESIDENT]: raw[CONFIG_KEY_NEW_TOOL_RESIDENT],
  }, ctx || pageResidentCtx());
  const hidden = [...sel.hiddenTools];
  return {
    // ★ 收起名单（**唯一真相**）：不在里面 = 常驻。
    hiddenTools: hidden,
    // ★ 整个包都被收起的那些（**仅供设置页显示**，不参与判定 —— 判定只看工具名）。
    hiddenPackages: [...sel.hiddenPackages],
    // ★ 锁名单（按**名字**，与判定层 isResident 同一口径）。
    locked: [...sel.locked],
    // —— 以下三个是**派生**的（要行清单才算得出来；没有行清单时为空 / 按「没收起任何东西」算）——
    //   tools     = 常驻的工具名（= 页面列出来的工具 − 收起名单）
    //   packages  = 整组常驻的包名
    //   allPackages / allTools = 「一个都没收起」⇒ 全部常驻
    tools: [],
    packages: [],
    allPackages: hidden.length === 0,
    allTools: hidden.length === 0,
  };
}

/**
 * 页面这一轮能拿到的**工具全表**（判定层换算老配置时要用它）。
 *
 * ★ 与宿主侧**同一个来源**：宿主那边是 `tools.view(agent).restrictableNames`
 *   （宿主把这份名单交给设置页路由 ⇒ 落在 setHostRestrictableNames 的槽位里）。
 *   ⇒ 两边算出来的收起名单才会是**同一份**（否则老配置换算会算岔）。
 * ★ 拿不到就返回空数组：判定层会退回「运行时归属那份」兜底（不抛错、不猜）。
 *
 * @param {object} [rows] 页面这一轮的行清单（列出来的工具名也算一份）
 * @returns {{toolNames: string[]}}
 */
export function pageResidentCtx(rows) {
  const names = new Set();
  for (const name of getHostRestrictableNames() || []) names.add(name);
  for (const group of rows?.groups || []) {
    for (const name of group.names || []) names.add(name);
  }
  const rt = typeof getRuntimeOwnership === 'function' ? getRuntimeOwnership() : null;
  for (const name of Object.keys(rt?.tools || {})) names.add(name);
  for (const name of Object.keys(rt?.hostPackageTools || {})) names.add(name);
  const hostNames = rt?.hostToolNames;
  if (hostNames) {
    const list = typeof hostNames.has === 'function'
      ? [...hostNames]
      : (Array.isArray(hostNames) ? hostNames : []);
    for (const name of list) names.add(name);
  }
  return { toolNames: [...names] };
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
export function residentSelection(liveConfig, fallbackConfig, ctx) {
  let source = fallbackConfig;
  // ★ 宿主那份权威配置优先（= 判定层用的同一份）；客户端快照只是「还没问到宿主」时的兜底。
  if (liveConfig && typeof liveConfig === 'object') source = liveConfig;
  return selectionFromConfig(source, ctx);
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
  const groups = rows?.groups || [];
  // ★ 这一页列出来的全部工具名（页面能看见的那批）。
  const listed = [];
  for (const group of groups) for (const name of group.names || []) listed.push(name);
  if (!groups.length) {
    // 没有组清单时（老调用方）退回老形状的行 —— 兼容旧数据形状。
    for (const row of rows?.packages || []) {
      for (const tool of row.tools || []) listed.push(typeof tool === 'string' ? tool : tool?.id);
    }
    for (const row of rows?.tools || []) listed.push(row.id);
    for (const row of rows?.anomalies || []) listed.push(row.id);
  }
  const universe = [...new Set(listed.filter((x) => typeof x === 'string' && x))];
  // ★ 收起名单（**唯一真相**）。
  //   · 新形状：selection.hiddenTools 就是它；
  //   · 老形状（packages / tools / allPackages / allTools）：**读的时候**换算一次 ——
  //     老调用方（自检夹具）还会这样传；页面自己的流程一律是新形状。
  const hidden = sel.hiddenTools !== undefined
    ? hiddenToolSet(sel)
    : legacyHiddenTools(sel, universe, groups, rows);
  // ★ 常驻 = **不在收起名单里**（唯一真相；新装的工具默认常驻）。
  const resident = universe.filter((name) => !hidden.has(name));
  // ★ 整组常驻的包名（判「这个包勾上了没」用；**派生**自收起名单，不是另一套判定）。
  const packages = [];
  for (const group of groups) {
    if (group.solo) continue;
    // ★ 2026-12-14（t16）：**按前缀归并**的组不是包 ⇒ 绝不能进 `packages`
    //   （那份是「整组常驻的**包名**」；把 `web_` 塞进去就等于编了一个不存在的包）。
    if (group.byPrefix) continue;
    const pkg = group.package || group.prefix || group.id;
    if (!pkg) continue;
    const names = group.names || [];
    if (!names.length) continue;
    if (names.every((name) => !hidden.has(name))) packages.push(pkg);
  }
  return {
    // ★ 收起名单（**唯一真相**）：不在里面 = 常驻。
    hiddenTools: [...hidden],
    hiddenPackages: [...(sel.hiddenPackages || [])],
    locked: [...(sel.locked || [])],
    // —— 以下三个是**派生**的（界面 / 统计 / 排序用）——
    packages,
    tools: resident,
    allPackages: hidden.size === 0,
    allTools: hidden.size === 0,
  };
}

/**
 * 老形状的勾选（`packages` / `tools` / `allPackages` / `allTools`）⇒ **收起名单**。
 *
 * ★ 为什么要有这一层（读的时候换算，**不是**第二套判定）：
 *   · 新口径下「常驻」只由收起名单决定；
 *   · 但**老调用方**（自检夹具、老数据）递进来的还是「常驻名单」那种形状
 *     ⇒ 直接当收起名单读会把「全都常驻」读成「全都被收起」⇒ 页面全反。
 *   ⇒ 这里把老形状**换算**成收起名单，换算完页面内部只有**一份**真相。
 *
 * ★ 换算规则（与老口径逐字一致）：
 *   · `allPackages` = 全部**能力组**都常驻（组里的每个工具名）；
 *   · `packages` 里是**包名** ⇒ 该包那一组的**全部工具名**都常驻
 *     （**按页面上的分组**展开 —— 与「勾一个包组 = 组内全部工具名」是同一条路）；
 *   · `tools` 里是**工具名** ⇒ 逐个点名常驻。
 *
 * @param {object} sel 老形状的勾选
 * @param {string[]} universe 这一页列出来的全部工具名
 * @param {object[]} groups 能力组清单
 * @param {object} rows 行清单（老形状：packages / tools / anomalies 行）
 * @returns {Set<string>} 收起名单
 */
function legacyHiddenTools(sel, universe, groups, rows) {
  const resident = new Set();
  if (sel.allPackages === true) {
    for (const group of groups || []) {
      for (const name of group.names || []) resident.add(name);
    }
    // 老形状的行：包行里的工具
    for (const row of rows?.packages || []) {
      for (const name of row.tools || []) resident.add(name);
    }
  }
  for (const pkg of sel.packages || []) {
    const key = String(pkg);
    for (const group of groups || []) {
      const groupKey = group.package || group.prefix || group.id;
      if (groupKey !== key) continue;
      for (const name of group.names || []) resident.add(name);
    }
    // 老形状的行：包行（id = 包名）
    for (const row of rows?.packages || []) {
      if (String(row.id) !== key) continue;
      for (const name of row.tools || []) resident.add(name);
    }
  }
  if (sel.allTools === true) {
    for (const row of rows?.tools || []) resident.add(row.id);
    for (const row of rows?.anomalies || []) resident.add(row.id);
    for (const group of groups || []) {
      if (!group.solo) continue;
      for (const name of group.names || []) resident.add(name);
    }
  }
  for (const name of sel.tools || []) {
    if (typeof name === 'string' && name) resident.add(name);
  }
  const hidden = new Set();
  for (const name of universe || []) {
    if (!resident.has(name)) hidden.add(name);
  }
  return hidden;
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
  const hidden = hiddenToolSet(selection);
  // ★ 锁死的工具**永远常驻** ⇒ 不许进收起名单（按**名字**认，与判定层 isResident 同一口径）。
  //   写回时把它们剔掉 ⇒ 「配置里写的」与「界面上显示的」说同一件事（页面不许说谎）。
  const out = [];
  for (const name of hidden) {
    if (!name) continue;
    if (isLockedToolName(name)) continue;
    out.push(name);
  }
  return {
    // ★★★ 写回的是**收起名单**（工具名数组）——
    //   不在名单里 = 常驻；**新装的工具默认常驻**（用户 2026-12-07 拍板）。
    //   ★ 老字段（residentPackages / residentTools）**不再写**：
    //     判定层看到 hiddenTools 就以它为准（见 lib/packages.js 的 resolveResidentSelection），
    //     两个字段并存只会让两边读到不同的真相。
    //   ★ 不需要「全选 / 全不选」哨兵了：这个模型下
    //     「空名单 = 全部常驻」、「名单列全 = 全部收起」都能被如实表达。
    [CONFIG_KEY_HIDDEN]: out,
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
    // ★★★ 2026-12-07（task-25）：**收起名单是唯一真相**。
    //   勾选 = 把工具名**移出**这份名单；取消 = **加入**这份名单。
    hiddenTools: new Set(base.hiddenTools),
    hiddenPackages: [...(base.hiddenPackages || [])],
    locked: [...(base.locked || [])],
  };
  // ★ 这一次**取消了哪些工具**（取消 ⇒ 加入收起名单，交给机制层统一处理）。
  const cancelled = new Set();
  // ★ 勾上 = 移出收起名单（锁死的工具**移不动** —— 它取消不了）。
  const show = (names) => {
    for (const name of names || []) {
      if (!name) continue;
      if (isLockedToolName(name)) continue;
      next.hiddenTools.delete(name);
    }
  };
  const done = () => {
    // ★ 机制层（见 detachPackageNames）：被取消的工具**加入收起名单**。
    detachPackageNames(cancelled, next, all);
    // ★ 返回的这份**再派生一次**（常驻的工具名 / 整组常驻的包名 / 全选标志）
    //   ⇒ 界面与统计拿到的永远是「由收起名单算出来的」状态（不会各说各话）。
    return materializeSelection(all, {
      hiddenTools: [...next.hiddenTools],
      hiddenPackages: next.hiddenPackages,
      locked: next.locked,
    });
  };
  if (!row) return done();
  // ── 组行：整组常驻 / 整组收起 ──
  //   ★★★ 2026-12-07（task-25）：**勾一个组 = 把组内全部工具名移出收起名单**；
  //     **取消一个组 = 把组内全部工具名加入收起名单**。
  //     ★ **不再按包 / 按前缀写任何东西** —— 判定只看工具名（用户 2026-12-07 拍板）。
  //     ★ 「独立工具」组与包组**同一套处理**（它只是没有包名而已）。
  if (row.kind === 'group') {
    if (row.locked) return done();        // 本插件自己：取消不了
    // ★★ 2026-12-07（task-28）：「不可取消」那一组 —— **一个都取消不了**
    //   （那些工具收不掉 ⇒ 点了不改任何状态）。组 id 是页面自己的常量。
    if (row.id === LOCKED_GROUP_ID || row.unremovable === true) return done();
    const groupNames = row.names || (row.tools || []).map((t) => (typeof t === 'string' ? t : t.id));
    if (checked) {
      // ★ 勾一个组 = 组内**全部工具名**移出收起名单
      //   （设置页拿到的就是「包 → 工具列表」这个分组 ⇒ 直接按工具名展开，
      //     不引入任何按包 / 按前缀的判定）。
      show(groupNames);
    } else {
      // ★ 取消一个组 = 组内**全部工具名**加入收起名单。
      for (const name of groupNames) {
        // ★ 锁死的工具**不许被整组取消带走**（它取消不了 —— 按名字认，与判定层同口径）。
        if (isLockedToolName(name)) continue;
        cancelled.add(name);
      }
    }
    return done();
  }

  // ── 组里的单个工具（展开后那一行）──
  //   ★ 这一行的勾选框 = **这一个工具**的常驻状态（checked 就是用户要的结果）：
  //     勾上 ⇒ 这个工具要常驻（= 移出收起名单）；取消 ⇒ 它不要常驻（= 加入收起名单）。
  //   ★ 同组**其余**工具的常驻状态不许跟着变（用户只想动这一个）——
  //     新口径下每个工具各自独立 ⇒ 不动它们是**天然**的，
  //     不需要「点名保留同组其余工具」那套补丁（它在老模型里才有必要）。
  if (row.kind === 'group-tool') {
    const name = row.id;
    if (isLockedToolName(name)) return done();   // 锁死的：取消不了（按名字认，与判定层同口径）
    if (checked) show([name]);
    else cancelled.add(name);
    return done();
  }

  // ── 老形状的行（包行 / 独立工具行：预览页那边传进来的就是这种）──
  if (row.locked) return done();
  const names = row.kind === 'package'
    ? [...new Set([
      ...(row.tools || []).map((t) => (typeof t === 'string' ? t : t?.id)),
      // ★ 页面上没列出来的那些也要算进来（否则「取消整包」只收得掉看得见的那几个）。
      ...toolsOfPackage(row.id, all),
    ]).filter((x) => typeof x === 'string' && x)]
    : [row.id];
  if (checked) show(names);
  else for (const name of names) cancelled.add(name);
  return done();
}

/* ───────────────────────── 一键勾选前 N 名（2026-12-05 task-40） ───────────────────────── */

/**
 * 排名前 N 的工具名（**只排页面上看得见的那些**）。
 *
 * ★ 排名来源：**只有「统计」那份**（用户跑过统计就用统计结果 ——
 *   那正是他在统计面板里看到的名次）。
 *   ★ 2026-12-14（t6，用户拍板）：**没有统计结果就没有名次** ——
 *   以前这里会退回采集快照里的总调用次数（rows.toolCalls），那是**另一份口径**
 *   （按天表整张、页面挂载那一刻取的）⇒ 排出来的名次跟统计面板里看到的对不上。
 *   ⇒ 现在没有统计结果就返回空数组（界面如实说「排不出名次」）。
 *
 * @param {object} rows 行清单（带 groups）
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
 * ★★ 「原来勾的是『全部』」这一档怎么处理（2026-12-07 task-25，收起名单口径）：
 *   新口径下「全部都常驻」= **收起名单是空的**。
 *   ⇒ 空的这一档**按名次点名**（只留前 N 名）；
 *     已经收起了几个的那一档**原样保留**（当前常驻的那批 + 前 N 名）。
 *   ⇒ 不再需要「__all__ 通配」那个哨兵了：这个模型下
 *     「空名单 = 全部常驻」本身就是那一份表达。
 *
 * @param {object} selection 当前勾选
 * @param {object} rows 行清单（带 groups）
 * @param {string[]} topNames 要勾上的工具名
 */
export function applyQuickPick(selection, rows, topNames) {
  const base = materializeSelection(rows, selection);
  const groups = rows?.groups || [];
  const hidden = new Set(base.hiddenTools);
  // ★ 这一页列出来的全部工具名（收起名单只能作用于**看得见的**那些）。
  const listed = [];
  for (const group of groups) for (const name of group.names || []) listed.push(name);
  if (!groups.length) {
    for (const row of rows?.packages || []) {
      for (const tool of row.tools || []) listed.push(typeof tool === 'string' ? tool : tool?.id);
    }
    for (const row of rows?.tools || []) listed.push(row.id);
    for (const row of rows?.anomalies || []) listed.push(row.id);
  }
  const universe = [...new Set(listed.filter((x) => typeof x === 'string' && x))];
  // ★ 「一个都没收起」= 「全部都常驻」那一档 ⇒ 按名次点名（只留前 N 名）。
  //   否则保留当前常驻的那批 + 前 N 名（「其它已勾的不动」）。
  const wildcard = hidden.size === 0;
  const target = new Set();
  if (!wildcard) {
    for (const name of universe) if (!hidden.has(name)) target.add(name);
  }
  for (const name of topNames || []) target.add(name);
  // ★ 新的收起名单 = 全部 − 目标（锁死的工具**收不掉** ⇒ 剔掉）。
  const nextHidden = new Set();
  for (const name of universe) {
    if (!target.has(name)) nextHidden.add(name);
  }
  for (const name of [...nextHidden]) {
    if (isLockedToolName(name)) nextHidden.delete(name);
  }
  return materializeSelection(rows, {
    hiddenTools: [...nextHidden],
    hiddenPackages: base.hiddenPackages,
    locked: base.locked,
  });
}

/**
 * 这一页的数据是不是「真的分过组」（有**包组**，不是只有「独立工具」那一组）。
 *
 * ★ 为什么要有这个判据（2026-12-05 task-40）：
 *   统计条改成读 groups（与列表同源）之后，老的自检
 *   scripts/verify-settings-count.mjs 用的是一份**认不出归属**的假数据
 *   —— 按包分组的结果是**全部挤在「独立工具」组**里，
 *   跟真机形态（一个包一组）完全不是一回事。
 *   ⇒ 只有真的分出了**包组**，统计才按组算；
 *     否则那份数据本来就是老形状（一个包一行），退回老口径。
 * ★ 函数名与判据字段还叫「前缀」—— 那个字段（group.prefix）现在装的是**包名**
 *   （兼容字段，见 buildGroups 的说明）⇒ 判据的**含义**没变：有没有分出「一组一包」。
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
 *     · 「已选 N 个工具」数的是**工具**（t47：包只是方便一次多选的手段，本体是工具）；
 *     · 「隐藏 N 个 / 常驻覆盖 X%」数的是老包模型（把「0 个工具的包」也算成 1 个隐藏工具）。
 *   ⇒ 全选时隐藏数根本归不了零、覆盖率永远差一截。
 *   这里改成**逐个工具**判定（口径与列表上的勾选框完全一致：toolIsResident）。
 * ★★ 2026-12-13（t47，用户拍板）：**计数口径也统一成工具** ——
 *   「已选 N 个工具」= 已勾上的**工具去重数**（同一个工具名被两个组都报了 ⇒ 也只算一次），
 *   不再是「整组勾上算 1 项」那套包口径（那套已整条删掉 —— 名字、字段、算法一起删）。
 *
 * @param {object} rows 行清单（带 groups）
 * @param {{packages?: string[], tools?: string[]}} selection 当前勾选
 */
export function summarizeGroups(rows, selection, options = {}) {
  const groups = rows?.groups && rows.groups.length ? rows.groups : buildGroups(rows);
  // ★ 2026-12-07（task-25）：**先归一化**再算 ——
  //   老调用方递进来的可能是老形状的勾选（packages / tools / allPackages）；
  //   归一化之后这里拿到的永远是「收起名单」那一份真相（toolIsResident 只认它）。
  const sel = materializeSelection(rows, selection);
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
  // ★★ 2026-12-13（t47，用户拍板）：**工具为本体** ——
  //   「已选 N 个工具」数的是**工具**，不是包（包只是方便一次多选的手段）。
  //   ★ 同一个工具名被两个组都报了（归属表重叠）⇒ **只算一次**（否则会多算）。
  const countedTools = new Set();
  for (const group of groups) {
    const names = group?.names || [];
    if (!names.length) continue;
    const callOf = new Map((group.tools || []).map((tool) => [tool.id, Number(tool.calls) || 0]));
    let groupResident = 0;
    for (const name of names) {
      // ★ 去重：同一个工具只算一次（两个组都报了它 ⇒ 仍然是一个工具）。
      if (countedTools.has(name)) continue;
      countedTools.add(name);
      // ★ 调用次数的来源：跑过统计 ⇒ 用那次统计的快照；没跑过 ⇒ 用采集快照那份。
      const calls = useStats ? (fromStats.get(name) || 0) : (callOf.get(name) || 0);
      totalCalls += calls;
      totalTools += 1;
      if (!toolIsResident(name, sel, rows)) continue;
      groupResident += 1;
      residentCalls += calls;
    }
    // ★★ t47「工具为本体」：这一行是「已选 N 个工具」的计数入口 —— 整组勾上按**组内工具数**算（不是 1）。
    residentTools += groupResident;
  }
  return {
    totalCalls,
    residentCalls,
    residentTools,
    hiddenTools: totalTools - residentTools,
    coverage: totalCalls > 0 ? residentCalls / totalCalls : 0,
    hasStats: totalCalls > 0,
  };
}

/**
 * 统计摘要：已选几个**工具**、常驻覆盖多少调用、约多少工具/轮、隐藏多少个。
 *
 * ★★ 2026-12-13（t47）：「已选」数的是**工具**（去重）——
 *   老口径那个「已选项数」（整组勾上算 1 项）连字段带算法一起删了，
 *   现在**只有 `residentTools` 一个数**（页头药丸、页签、统计条用的都是它）。
 *
 * @param {{packages: object[], tools: object[], anomalies: object[]}} rows
 * @param {{packages: string[], tools: string[]}} selection
 */
export function summarize(rows, selection, options = {}) {
  // ★ 2026-12-05（task-40）：**统计条按列表（groups）算** —— 与列表同一套数据。
  //   页面调用时传 { source: 'groups' }。
  //   ★ 默认仍走老口径：老自检 scripts/verify-settings-count.mjs 用的是
  //   「一行一个包」形状的假数据（那份数据的工具**认不出归属**，
  //   按包分组会全挤进「独立工具」组，跟真机形态不是一回事），
  //   而那份自检**不在本单的写区里** ⇒ 老口径必须留着。
  if (options?.source === 'groups' && hasPrefixGroups(rows)) {
    return summarizeGroups(rows, selection, options);
  }
  // ★ 2026-12-07（task-25）：**同一口径** —— 常驻 = 不在收起名单里。
  //   先归一化（老形状的勾选 ⇒ 收起名单），后面读的都是**派生**出来的两个集合
  //   （pkgSet = 整组常驻的包名、toolSet = 常驻的工具名）——
  //   它们**派生自收起名单**，不是另一套判定 ⇒ 统计条与列表上的勾选框永远一致（页面不许说谎）。
  const sel = materializeSelection(rows, selection);
  const pkgSet = new Set(sel.packages || []);
  const toolSet = new Set(sel.tools || []);
  // ★ 归属异常的行**也要算进来**（改前它们混在独立工具里）。
  const all = [...(rows?.packages || []), ...(rows?.tools || []), ...(rows?.anomalies || [])];
  let totalCalls = 0;
  let residentCalls = 0;
  let residentTools = 0;
  for (const row of all) {
    totalCalls += row.calls;
    const names = (row.tools || []).map((t) => (typeof t === 'string' ? t : t?.id)).filter(Boolean);
    // ★ 包的行 = **整组常驻**才算已选（组里的每个工具都常驻）。
    //   ★ **不再按前缀判**（老口径那条 `pkgSet.has(toolPrefix(t))` 已删 —— 判定只看工具名）。
    const on = row.kind === 'package'
      ? (pkgSet.has(row.id) || (names.length > 0 && names.every((t) => toolSet.has(t))))
      : toolSet.has(row.id);
    if (on) {
      residentCalls += row.calls;
      // ★ t47「工具为本体」：这一行**覆盖了几个工具**就算几个
      //   （老形状里三类行互不重叠 —— 同一个工具不会既在包内又在独立工具里 ⇒ 天然不重复）。
      residentTools += row.tools.length || 1;
    }
  }
  const hiddenTools = all.reduce((sum, row) => sum + (row.tools.length || 1), 0) - residentTools;
  return {
    totalCalls,
    residentCalls,
    residentTools,
    hiddenTools,
    coverage: totalCalls > 0 ? residentCalls / totalCalls : 0,
    hasStats: totalCalls > 0,
  };
}

/* ───────────────────────── 统计面板 ───────────────────────── */

/* ★★ 2026-12-10（t14，用户拍板）：**统计只有一个数据源 = 按天表**。
 *
 * 这里原来还有两个函数，现在**走不到了**（所以删掉，不是「看着像旧代码」就删）：
 *   · snapshotHasDailyDistribution —— 它唯一的调用点是旧 computeStats 里那条
 *     「采集快照的 sessions[] 有 mtime/freq ⇒ 按 mtime 过滤」的分支；那条分支已删
 *     （统计不再读采集快照）⇒ 全仓没有第二个调用点（已 grep 确认）。
 *   · snapshotCoverageDays —— 同上，只在旧 computeStats 的返回值里用一次。
 *   ⇒ 留着它们就是留一条「看起来还能按天过滤旧数据」的岔路：下一个人会照着它们
 *     把旧路径接回来 —— 这正是用户说的「两套模型并存，残留永远清不干净」。
 */

/* ───────────────────── 按天明细（2026-12-08 task-37） ───────────────────── */

/**
 * 页面一次把**几天**的按天明细要过来。
 *
 * ★ 为什么一次要 10 天（而不是用户当前选的那几天）：
 *   用户在页面上随时改天数 ⇒ 10 天都在内存里 ⇒ 改一下**就地重算**，
 *   **不必再请求一次服务端**（也不必等一趟往返）。
 */
export const TOOL_USAGE_STATS_WINDOW = 10;

/**
 * 本机本地日期（`YYYY-MM-DD`）—— 「今天」按**本机时区**算。
 *
 * ★ 为什么这里自己写一份，而不 import lib/tool-usage-stats.js 的 localDateKey：
 *   这个文件会被**打进浏览器产物**（scripts/build-settings-client.mjs 把它转成
 *   classic script 拼进 lib/client.js），产物里**没有** tool-usage-stats.js 可 import
 *   ⇒ 这段必须是**自包含**的（同一段算术，理由写在这里，别再抄第三份）。
 * ★ 为什么不用 UTC：中国用户的「今天」从早上 8 点才开始 —— 用 UTC 会让页面显示错。
 *
 * @param {number} [nowMs]
 * @returns {string}
 */
export function localTodayKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 日期键加减天数（`YYYY-MM-DD` 是**日历日**，不是时刻 ⇒ 用 UTC 做算术最稳）。
 * @param {string} key `YYYY-MM-DD`
 * @param {number} delta 正数 = 往后，负数 = 往前
 * @returns {string}
 */
export function shiftLocalDateKey(key, delta) {
  const parts = String(key).split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return key;
  const t = Date.UTC(parts[0], parts[1] - 1, parts[2]) + delta * 86400000;
  const d = new Date(t);
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${d.getUTCFullYear()}-${m}-${day}`;
}

/**
 * 把宿主返回的按天明细规整成页面能用的形状（**逐项校验**）。
 *
 * ★ 外部写进来的数据不许直接喂给页面（可能缺字段 / 是字符串 / 是坏形状）。
 * ★ 一天都没有 ⇒ 返回 null ⇒ 页面退回老行为（汇总快照 + 下拉框停用）。
 *
 * @param {unknown} value 宿主返回的 daily
 * @returns {{windowDays:number, days:{date:string,calls:number,sessions:number,tools:Record<string,number>}[],
 *            updatedAt:string, lastRunAt:string}|null}
 */
export function normalizeLiveDaily(value) {
  if (!value || typeof value !== 'object') return null;
  const rawDays = Array.isArray(value.days) ? value.days : [];
  /** @type {{date:string,calls:number,sessions:number,tools:Record<string,number>}[]} */
  const days = [];
  for (const day of rawDays) {
    if (!day || typeof day !== 'object') continue;
    const date = typeof day.date === 'string' ? day.date.trim() : '';
    if (!date) continue;
    const calls = Number(day.calls);
    const sessions = Number(day.sessions);
    /** @type {Record<string, number>} */
    const tools = {};
    if (day.tools && typeof day.tools === 'object') {
      for (const [name, n] of Object.entries(day.tools)) {
        const v = Number(n);
        if (!Number.isFinite(v) || v <= 0) continue;
        tools[name] = Math.floor(v);
      }
    }
    days.push({
      date,
      calls: Number.isFinite(calls) && calls > 0 ? Math.floor(calls) : 0,
      sessions: Number.isFinite(sessions) && sessions > 0 ? Math.floor(sessions) : 0,
      tools,
    });
  }
  if (!days.length) return null;
  const windowDays = Number(value.windowDays);
  return {
    windowDays: Number.isFinite(windowDays) && windowDays > 0 ? Math.floor(windowDays) : days.length,
    days,
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
    lastRunAt: typeof value.lastRunAt === 'string' ? value.lastRunAt : '',
  };
}

/**
 * 按「**从昨天往前数 N 天**」取窗口 —— **不含当天**。
 *
 * ★★★ 2026-12-08（task-39，用户拍板）：窗口口径改了 ——
 *   以前是「从今天往前数 N 天」（**含**当天），现在是**从昨天往前数**（**不含**当天）。
 *   为什么：每天 0 点后才统计**前一天**的数据 ⇒ 当天的账本来就没有 ⇒
 *   把当天算进窗口，窗口第一天永远是 0 次（用户看到的是「今天 0 次」这种假数据）。
 *   ⇒ 窗口右端 = **昨天**，往回数 N 天。
 *
 * ★ 「今天」仍然按**本机本地日期**算（不是「数据里最新那天」——
 *   凌晨 1 点还没补跑时，数据里最新那天是昨天，拿它当今天就是拿昨天的数字冒充今天）。
 *
 * @param {{days:{date:string,calls:number,sessions:number,tools:Record<string,number>}[]}} daily
 * @param {number} days 用户选的天数（1~10）
 * @param {{nowMs?:number}} [options]
 * @returns {{windowDays:number, todayKey:string, yesterdayKey:string, days:Array,
 *            availableDays:number, latestMissing:boolean}}
 */
export function dailyWindow(daily, days, options = {}) {
  const requested = Math.min(10, Math.max(1, Math.floor(Number(days) || 1)));
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const todayKey = localTodayKey(nowMs);
  // ★ 窗口右端 = **昨天**（**不含当天**）。
  const yesterdayKey = shiftLocalDateKey(todayKey, -1);
  /** @type {Map<string, object>} */
  const byDate = new Map();
  for (const day of (daily?.days || [])) {
    if (!day || typeof day.date !== 'string') continue;
    byDate.set(day.date, day);
  }
  /** @type {Array<{date:string,calls:number,sessions:number,tools:Record<string,number>}>} */
  const window = [];
  // ★ 顺序：**从旧到新**（最后一天 = 昨天）—— 与老口径同一个读法，
  //   只是右端从「今天」挪到了「昨天」。
  for (let i = requested - 1; i >= 0; i -= 1) {
    const date = shiftLocalDateKey(yesterdayKey, -i);
    const hit = byDate.get(date);
    window.push(hit || { date, calls: 0, sessions: 0, tools: {} });
  }
  let availableDays = 0;
  for (const day of window) if (day.calls > 0) availableDays += 1;
  // ★ 口径改了 ⇒ **不再拿今天说事**：这里说的是「窗口里最新的那天（昨天）有没有数据」。
  const latest = byDate.get(yesterdayKey);
  const latestMissing = !(latest && latest.calls > 0);
  return { windowDays: requested, todayKey, yesterdayKey, days: window, availableDays, latestMissing };
}

/**
 * 按天窗口算出来的统计结果（**有按天明细时走这条**）。
 *
 * ★ 排行 = 这几天每个工具的调用次数**累加**；总数 = 累加 calls；会话数 = 累加 sessions。
 * ★ 窗口里没有记录的那天算 0 次（不编数字）。
 *
 * @param {object} daily 已规整的按天明细
 * @param {number} days 用户选的天数
 * @param {{nowMs?:number}} [options]
 * @returns {object}
 */
export function computeDailyStats(daily, days, options = {}) {
  const w = dailyWindow(daily, days, options);
  /** @type {Map<string, number>} */
  const counts = new Map();
  let calls = 0;
  let sessions = 0;
  for (const day of w.days) {
    calls += day.calls;
    sessions += day.sessions;
    for (const [name, n] of Object.entries(day.tools || {})) {
      counts.set(name, (counts.get(name) || 0) + n);
    }
  }
  const top = [...counts.entries()]
    .map(([name, calls2]) => ({ name, calls: calls2 }))
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
  return {
    windowDays: w.windowDays,
    calls,
    tools: top.length,
    sessions,
    top,
    // ★ 「这份数据实际覆盖了几天」（窗口里有账的那几天）。
    coverageDays: w.availableDays,
    generatedAt: daily?.lastRunAt || daily?.updatedAt || null,
    // ★ 这几个标记给页面用：下拉框停不停、那句「实际只有 N 天」、覆盖率。
    daily: true,
    // ★★ 2026-12-08（task-39）：口径改成「从昨天往前数」⇒ **不再拿今天说事** ——
    //   这个标记现在说的是「窗口里最新的那天（昨天）有没有数据」。
    dailyLatestMissing: w.latestMissing,
    dailyAvailableDays: w.availableDays,
  };
}

/* ★★★ 2026-12-10（t14，用户拍板）：**统计只有一个数据源 = 按天表**。
 *
 * 这张表由「每天过 0 点（0 点不在线则上线后）自动跑的全量扫描」写出来
 * （lib/tool-usage-stats.js）。点「统计」按钮**只是读这张表算数**：不采集、也不触发扫描。
 *
 * ★ 为什么把另外两条数据路径删掉（不是「顺手清理」）：
 *   ① 采集快照（宿主从 policy.json 转来的 aggregate 快照，经统计路由的 snapshot 键喂给前端）
 *   ② 采集快照的 sessions[] 按 mtime 过滤（snapshotHasDailyDistribution 那条路）
 *   两条都**没有按天分布**，「最近 N 天」对它们做不了 —— 留着就是留第二条路：
 *   按天表一空，下一个人就会想「那就退回汇总吧」，于是有人去「修好按天表」让第一个条件成立，
 *   两套模型永远清不干净。⇒ 现在：拿不到按天表 / 整张表一次调用都没有 ⇒ 返回 null
 *   ⇒ 页面如实说「还没扫到数据（每天过 0 点自动扫）」，**不编 0、不退回旧数据**。
 */

/**
 * 按天表里**一共**有多少次调用（整张表，不是某个窗口）。
 *
 * ★ 判据就看它：== 0 ⇒ 这张表还没有任何扫描结果。
 *   ★★ 不许用「days 数组是否非空」当判据 —— 后端为了画连续天轴，空表也会给满 N 个日期、
 *   每天 0 次（实测空表 getToolUsageRecentDays 返回 days 长度 5、calls 0）
 *   ⇒ 数组非空 ≠ 有数据，这正是这次要修的 bug（全 0 的结果顶掉了本来有数的那份）。
 *
 * @param {{days:Array}|null} daily
 * @returns {number}
 */
export function dailyTableCalls(daily) {
  const days = Array.isArray(daily?.days) ? daily.days : [];
  let total = 0;
  for (const day of days) {
    const n = Number(day?.calls);
    if (!Number.isFinite(n) || n <= 0) continue;
    total += Math.floor(n);
  }
  return total;
}

/**
 * 按天表 ⇒ `{ merged }`（工具名 → 调用次数）—— 喂给 buildRows 当「每个工具的调用次数」。
 *
 * ★ 为什么工具列表的次数也从按天表来（2026-12-10 t14）：
 *   以前列表的次数来自采集快照、统计面板的数字来自按天表 ⇒ **同一屏两个数**：
 *   列表说某工具 5 次、统计面板说 0 次（用户看到的就是「页面在说谎」）。
 *   现在两处同一个数据源：按天表 10 天窗口里各工具的累加。
 * ★ 整张表都没数（没扫过）⇒ 返回 null（= buildRows 眼里的「没有统计数据」，
 *   每行按 0 显示，与统计面板那句「还没扫到数据」口径一致）。
 *
 * @param {{days:Array}|null} daily
 * @returns {{merged: Record<string, number>}|null}
 */
export function mergedFromDaily(daily) {
  const days = Array.isArray(daily?.days) ? daily.days : [];
  /** @type {Record<string, number>} */
  const merged = {};
  for (const day of days) {
    const tools = day?.tools && typeof day.tools === 'object' ? day.tools : {};
    for (const [name, value] of Object.entries(tools)) {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) continue;
      merged[name] = (merged[name] || 0) + Math.floor(n);
    }
  }
  return Object.keys(merged).length ? { merged } : null;
}

/**
 * 按天窗口算统计结果（**唯一入口**，只认按天表）。
 *
 * ★ 口径：窗口右端 = 昨天，往回数用户选的 N 天（见 dailyWindow）；
 *   排行 = 这几天每个工具的调用次数累加，总数 = 累加 calls，会话数 = 累加 sessions。
 * ★ 整张按天表一次调用都没有（或形状不对）⇒ `null`。
 *   ★ 注意区分：表里有数据、但**用户选的这个窗口**恰好是 0 次 ⇒ 返回 calls:0 的结果
 *     （那是真 0，不是「没扫到」—— 页面照常显示 0，不编数）。
 *
 * @param {{days:Array}|null} daily 宿主给的按天表（一次 10 天）
 * @param {number} days 用户选的天数（1–10）
 * @param {{nowMs?:number}} [options]
 * @returns {object|null}
 */
export function computeStats(daily, days, options = {}) {
  const requested = Math.min(10, Math.max(1, Math.floor(Number(days) || 1)));
  const dailyNorm = normalizeLiveDaily(daily);
  if (!dailyNorm) return null;
  if (dailyTableCalls(dailyNorm) <= 0) return null;
  return computeDailyStats(dailyNorm, requested, options);
}

/* ───────────────────────── 扫描进度 → 页内浮窗（2026-12-08 task-24） ───────────────────────── */

/**
 * 浮窗轮询的间隔（**每秒**刷新一次浮窗上的剩余秒数）。
 * ★ 导出是为了让自检能钉住这个数字（页面上秒数每秒跳一次）。
 */
export const STATS_SCAN_POLL_MS = 1000;

/**
 * 超过这个秒数就不再报「还剩 N 秒」（越往后估越不准 ⇒ 改说「还要一会儿」）。
 */
export const STATS_SCAN_LONG_SECONDS = 60;

/**
 * 归整宿主给的扫描进度（**逐项校验** —— 外面写进来的数据不许直接喂给页面）。
 *
 * ★ 形状与 lib/tool-usage-stats.js 的 getScanProgress() 一致：
 *   { inProgress, processed, total, startedAt }。
 * ★ 拿不到（宿主还没报 / 字段不对）⇒ 返回 null ⇒ 页面**不弹浮窗**（降级路径）。
 *
 * @param {unknown} value
 * @returns {{inProgress:boolean, processed:number, total:number, startedAt:number|null}|null}
 */
export function normalizeLiveScan(value) {
  if (!value || typeof value !== 'object') return null;
  const processed = Number(value.processed);
  const total = Number(value.total);
  const startedAt = Number(value.startedAt);
  return {
    inProgress: value.inProgress === true,
    processed: Number.isFinite(processed) && processed > 0 ? Math.floor(processed) : 0,
    total: Number.isFinite(total) && total > 0 ? Math.floor(total) : 0,
    startedAt: Number.isFinite(startedAt) && startedAt > 0 ? startedAt : null,
  };
}

/**
 * 扫描进度 ⇒ 浮窗上的「还剩多久」。
 *
 * ★ 口径（不许拍脑袋）：
 *   已用时间 = now - startedAt；
 *   每个文件的平均耗时 = 已用时间 / processed；
 *   剩余 = 平均耗时 × (total - processed)，**向上取整**（宁可多报一点）。
 *
 * ★ 四种降级：
 *   - total = 0 ⇒ 增量扫描且**没有文件要读**（不是「还没列完」—— 列文件是第一次
 *     await 之前的同步段，轮询能读到时 total 已经设好了）⇒ mode 'none'
 *     （「没有需要更新的内容」；**绝不**显示 0/0 那种 NaN）；
 *   - processed 为 0（但 total > 0）⇒ **不猜**（mode 'wait' ⇒「请稍等几秒」）——
 *     拿 0 一除就会算出「Infinity 秒」那种荒唐数；
 *   - 已经跑了 **60 秒以上** ⇒ mode 'long'（「还要一会儿」）——
 *     再往后估只会越来越不准，不如说句实话；
 *   - 没有扫描 / 已经扫完 ⇒ 返回 null（**不弹浮窗**）。
 *
 * @param {{inProgress?:boolean, processed?:number, total?:number, startedAt?:number|null}|null} scan
 * @param {number} [nowMs]
 * @returns {{mode:'none'|'wait'|'seconds'|'long', seconds:number}|null}
 */
export function statsScanRemaining(scan, nowMs = Date.now()) {
  if (!scan || typeof scan !== 'object') return null;
  if (scan.inProgress !== true) return null;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const startedAt = Number(scan.startedAt);
  const processed = Number(scan.processed);
  const total = Number(scan.total);
  // ★ startedAt 读不到 ⇒ 一律按「请稍等几秒」（不猜）。
  if (!Number.isFinite(startedAt) || startedAt <= 0) return { mode: 'wait', seconds: 0 };
  const elapsed = Math.max(0, now - startedAt);
  // ★ 超过 60 秒 ⇒ 不再给一个越来越不准的数。
  if (elapsed > STATS_SCAN_LONG_SECONDS * 1000) return { mode: 'long', seconds: 0 };
  // ★ total = 0 ⇒ 没有文件要读（增量扫描）⇒ 「没东西可更新」，不是「还没列完」。
  if (!Number.isFinite(total) || total <= 0) return { mode: 'none', seconds: 0 };
  // ★ 一个文件都还没处理完 ⇒ 不猜（除以 0 会算出荒唐数）。
  if (!Number.isFinite(processed) || processed <= 0) return { mode: 'wait', seconds: 0 };
  const left = total > processed ? total - processed : 0;
  const perFile = elapsed / processed;
  const seconds = Math.max(0, Math.ceil((perFile * left) / 1000));
  return { mode: 'seconds', seconds };
}

/**
 * 上一次扫描是不是**中断**了（读了一半就抛错 ⇒ processed < total）。
 *
 * ★ 空闲时（inProgress=false）processed/total 保留的是**上一次**扫描的快照，
 *   基本恒为 100% ⇒ 「100%」与「中断」只能靠 processed < total 分开。
 *
 * @param {{inProgress?:boolean, processed?:number, total?:number}|null} scan
 * @returns {boolean}
 */
export function statsScanInterrupted(scan) {
  if (!scan || typeof scan !== 'object') return false;
  if (scan.inProgress === true) return false;
  const processed = Number(scan.processed);
  const total = Number(scan.total);
  if (!Number.isFinite(processed) || !Number.isFinite(total)) return false;
  return total > 0 && processed < total;
}

/**
 * 按天明细的「落盘时间戳」（lastRunAt / updatedAt）。
 *
 * ★ 判断「数据有没有真的更新」**只看它** —— processed === total 只说明文件读完了，
 *   合并计数与落盘在读完之后（拿 processed 当完成信号会早一步）。
 *
 * @param {{lastRunAt?:string, updatedAt?:string}|null} daily
 * @returns {string}
 */
export function toolUsageStatsStamp(daily) {
  if (!daily || typeof daily !== 'object') return '';
  return String(daily.lastRunAt || daily.updatedAt || '');
}

/**
 * 一次轮询的结果 ⇒ 页面该做什么（**页面照这个决定**，自检也照这个断言）。
 *
 * ★ 'wait' ⇒ 还在扫 ⇒ 浮窗上的秒数继续走。
 * ★ 'done' ⇒ 扫完了（或宿主不再报进度）⇒ 浮窗消失。
 *   ★ 「要不要重算」看**落盘时间戳有没有变**（lastRunAt / updatedAt）——
 *     processed === total 只说明文件读完了，合并与落盘在读完之后
 *     （拿 processed 当完成信号会早一步）。没给 lastStamp ⇒ 默认重算。
 *   ★ interrupted ⇒ 上一次扫描**中断**了（processed < total）⇒ 要说清楚，不许显示 100%。
 *
 * @param {{inProgress?:boolean, processed?:number, total?:number}|null} scan
 * @param {{lastStamp?:string|null, stamp?:string}} [options]
 * @returns {{action:'wait'|'done', scan:object|null, refresh:boolean, interrupted:boolean}}
 */
export function statsScanPollOutcome(scan, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const lastStamp = opts.lastStamp === undefined || opts.lastStamp === null ? null : String(opts.lastStamp);
  const stamp = opts.stamp === undefined || opts.stamp === null ? '' : String(opts.stamp);
  if (!scan || typeof scan !== 'object' || scan.inProgress !== true) {
    const changed = lastStamp === null ? true : stamp !== lastStamp;
    return {
      action: 'done',
      scan: null,
      refresh: changed,
      interrupted: statsScanInterrupted(scan),
    };
  }
  return { action: 'wait', scan, refresh: false, interrupted: false };
}

/**
 * 浮窗上的三行字（标题 + 状态 + 按钮文案）。
 *
 * @param {{inProgress?:boolean, processed?:number, total?:number, startedAt?:number|null}|null} scan
 * @param {number} [nowMs]
 * @param {object} [copy] 文案（默认中文）
 * @returns {{title:string, status:string, dismiss:string}|null}
 */
export function statsScanOverlayText(scan, nowMs = Date.now(), copy = PAGE_COPY) {
  const rem = statsScanRemaining(scan, nowMs);
  if (!rem) return null;
  const c = copy && typeof copy === 'object' ? copy : PAGE_COPY;
  const title = c.statsScanRunning || PAGE_COPY.statsScanRunning;
  const dismiss = c.statsScanDismiss || PAGE_COPY.statsScanDismiss;
  let status;
  if (rem.mode === 'long') {
    status = c.statsScanLong || PAGE_COPY.statsScanLong;
  } else if (rem.mode === 'none') {
    status = c.statsScanNothing || PAGE_COPY.statsScanNothing;
  } else if (rem.mode === 'wait') {
    status = c.statsScanWait || PAGE_COPY.statsScanWait;
  } else {
    status = (c.statsScanRemaining || PAGE_COPY.statsScanRemaining)
      .replace('{n}', String(rem.seconds));
  }
  return { title, status, dismiss };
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

/* ───────────────────────── 排行榜筛选（2026-12-07 task-35） ───────────────────────── */

/**
 * 排行榜筛选的两个档（用户拍板：默认「所有工具」＝ 保持现有视图不变）。
 *
 * ★ 'all'     = 所有工具（老视图，一行都不少）；
 * ★ 'active'  = 当前生效工具（把「已移除」的那些行剔除掉）。
 */
export const STATS_FILTER_ALL = 'all';
export const STATS_FILTER_ACTIVE = 'active';

/**
 * 「当前工具表」= 宿主**此刻**注册着的那些工具名（+ 本插件自己的元工具）。
 *
 * ★ 数据来源**只有一份**：宿主给的实时工具表（`ownership.hostToolNames`）。
 *   页面拿到它的那条路是 `applyLiveOwnership` → `setLiveRuntimeOwnership`
 *   → `getRuntimeOwnership()`（运行时槽位）—— **不另造第二份数据源**，
 *   也不写死任何工具名。
 * ★ 拿不到工具表（实时数据还没到 / 降级）⇒ `known = false`
 *   ⇒ **一个都不标「已移除」**（判不出来就不指控 ——
 *   与「收不掉」那一档同一个口径：宁可少标，也不给正常工具加多余文字）。
 *
 * ★★ t5（2026-12-14）：这份表 = **宿主完整注册表**（跨作用域并集，见
 *   lib/settings-route.js 的 hostCompleteRegistry）⇒ 宿主**会话层**的那些工具
 *   （read / pwsh / terminal_* / job_* …）也在里面 ⇒ 它们不会被误标成「已移除」。
 *
 * ★★ 2026-12-14（t6，t5 复核 F2）：**页面侧不再拿「可见集」**。
 *   载荷里那份 `visibleToolNames` = **所有在线会话 visible 的并集**
 *   （=「至少有一个在线会话看得见」，**不是**「此刻这个会话看得见」——
 *   真机：并集 144 条，被借来那个会话自己只有 35 条）。
 *   ⇒ 它**只留在载荷与诊断里**（页面不消费它）：
 *     页面若拿它当「全集」，被收起的工具就会被误标成「已移除」——
 *     那正是 t5 要修的 bug；名字与语义又对不上 ⇒ 下一个开发者很容易顺手用它。
 *   ⇒ 存在性判据**只有** `names` 这一份（见 isRemovedTool）。
 *
 * @returns {{names: Set<string>, known: boolean}}
 */
export function currentToolTable() {
  const rt = typeof getRuntimeOwnership === 'function' ? getRuntimeOwnership() : null;
  const hostNames = Array.isArray(rt?.hostToolNames)
    ? rt.hostToolNames.filter((name) => typeof name === 'string' && name.trim())
    : [];
  const names = new Set();
  for (const name of hostNames) names.add(name);
  // ★ 本插件自己的元工具永远在场（宿主扫工具表时本插件可能还没装载进去）。
  for (const name of SELF_META_TOOLS) names.add(name);
  return { names, known: hostNames.length > 0 };
}

/**
 * 这个工具**已经不在当前工具表里**了吗？（⇒ 榜里给它标「已移除」）
 *
 * ★ 工具表还没到（判不出来）⇒ 返回 false ⇒ **一个字都不标**。
 * ★★ t5（2026-12-14）：判据 = **完整注册表**（`table.names`）——
 *   「被收窄收起来了」≠「宿主没有它」⇒ 收窄不影响存在性。
 *   ★ **不许**改用「可见集」：拿它当判据 ⇒ 被收起的工具会被误标成「已移除」
 *     （t5 修的就是这个 bug）；而且那份是「所有在线会话的并集」，
 *     语义上也不是「此刻看得见」（2026-12-14 t6：页面侧已经不再拿它了）。
 *
 * @param {string} name 工具名
 * @param {{names: Set<string>, known: boolean}} table 当前工具表
 * @returns {boolean}
 */
export function isRemovedTool(name, table) {
  if (!table || !table.known) return false;
  const key = String(name ?? '');
  if (!key) return false;
  return !table.names.has(key);
}

/**
 * 按筛选口径算出排行榜这一屏该显示什么（**纯前端过滤**）。
 *
 * ★ 切一下筛选**不请求服务端、不写配置**：只是把「这一屏显示哪些行、数是多少」重算一遍。
 * ★ 「所有工具」⇒ 一行都不少（老视图，老用户看不出变化）。
 * ★ 「当前生效工具」⇒ 去掉带「已移除」的那些行，**统计数字跟着变**
 *   （次调用合计 / 工具数只算剩下的），并报出藏了几个。
 *
 * @param {object|null} result computeStats 的返回值
 * @param {string} filter 'all' | 'active'
 * @param {{names: Set<string>, known: boolean}} table 当前工具表
 * @returns {{top: object[], calls: number, tools: number, totalCalls: number,
 *            hiddenRemoved: number, filtered: boolean, mode: string}}
 */
export function applyStatsFilter(result, filter, table) {
  const mode = filter === STATS_FILTER_ACTIVE ? STATS_FILTER_ACTIVE : STATS_FILTER_ALL;
  const top = Array.isArray(result?.top) ? result.top : [];
  if (!result) {
    return {
      top: [], calls: 0, tools: 0, totalCalls: 0,
      hiddenRemoved: 0, filtered: mode === STATS_FILTER_ACTIVE, mode,
    };
  }
  if (mode === STATS_FILTER_ALL) {
    const calls = Number(result.calls) || 0;
    return {
      top,
      calls,
      tools: Number(result.tools) || 0,
      totalCalls: calls,
      hiddenRemoved: 0,
      filtered: false,
      mode,
    };
  }
  const kept = [];
  let hiddenRemoved = 0;
  for (const row of top) {
    if (isRemovedTool(String(row?.name ?? ''), table)) {
      hiddenRemoved += 1;
      continue;
    }
    kept.push(row);
  }
  const calls = kept.reduce((acc, row) => acc + (Number(row?.calls) || 0), 0);
  return {
    top: kept,
    calls,
    tools: kept.length,
    totalCalls: calls,
    hiddenRemoved,
    filtered: true,
    mode,
  };
}

/**
 * 统计面板的视图节点。
 *
 * 结构（2026-12-08 task-39，用户拍板后）：
 *   在「常驻工具选择」**上方**；下拉框选 1–10 天；点「统计」结果就在下方 ——
 *   **永远展开**（没有展开/收起，没有标题行，也没有标题右边的那个三角）。
 *   「上次统计：N 天…」显示在**「统计」按钮右侧**。
 *
 * @param {object} state
 * @param {object} state.copy 文案
 * @param {number} state.statsDays 当前选择的天数
 * @param {object|null} state.statsResult 上次统计结果（computeStats 的返回值）
 * @param {boolean} [state.statsRunning]
 * @param {string} [state.statsFilter] 排行榜筛选档（'all' 默认 / 'active' 当前生效工具）
 */
function buildStatsPanel(state) {
  const copy = state?.copy || PAGE_COPY;
  const days = STATS_DAY_OPTIONS.includes(state?.statsDays) ? state.statsDays : 5;
  const result = state?.statsResult || null;
  const running = state?.statsRunning === true;
  // ★ 「全部铺开」开关（2026-12-05 task-40：110 行只显示 7 行那个 bug）
  const statsAllOpen = state?.statsAllOpen === true;
  // ★★ 2026-12-07（task-35，用户拍板）：排行榜筛选（**默认「所有工具」**＝ 现有视图不变）。
  const filterMode = state?.statsFilter === STATS_FILTER_ACTIVE
    ? STATS_FILTER_ACTIVE
    : STATS_FILTER_ALL;
  // ★ 「当前工具表」= 宿主此刻的工具表（页面已有的数据源，不另造第二份）。
  const toolTable = currentToolTable();
  // ★ 这一屏显示什么 —— **纯前端过滤**：切一下不请求服务端、不写配置。
  const view = applyStatsFilter(result, filterMode, toolTable);

  // ★★★ 2026-12-10（t18，用户拍板）：**按天表为空 = 插件漏洞**，不是「还没扫到」这种正常状态。
  //   用户原话：「这个没道理，不存在这种场景，就算是首次安装我们插件的用户，安装的第一时间
  //   也是先扫描才对啊！如果有这种问题，就是我们插件的漏洞」。
  //   ⇒ 这一屏一律按**异常**口径说话（不再写「每天过 0 点会自动扫、扫完再点统计就有了」）。
  //   ★ 判据看表（不是看用户点没点过「统计」）：表空就是不正常，点没点过都一样。
  //   ★★ 但「还没拿到表」(null) 不算空：页面刚挂载 / 宿主还没回时**不许**喊「插件漏洞」——
  //     那是把「还不知道」当成「坏了」。只有**拿到了表、而表是空的**才是异常。
  const daily = state?.toolUsageStats || null;
  const dailyEmpty = daily !== null && dailyTableCalls(daily) <= 0;
  // ★★ 2026-12-08（task-39，用户拍板）：**标题那一行删了**（连标题右边的三角一起）——
  //   「上次统计：N 天…」挪到「统计」按钮**右侧**显示。
  //   ★ 2026-12-10（t14）：点过统计、但按天表没有数据时，这里**不许**说「还没统计过」。
  const notRunYetText = dailyEmpty
    ? (copy.statsEmptyAnomalyShort || PAGE_COPY.statsEmptyAnomalyShort)
    : (copy.statsNotRunYet || PAGE_COPY.statsNotRunYet);
  const summaryText = el('span', { className: 'stats-summary' }, result
    ? `${copy.statsLastLabel}：${result.windowDays} ${copy.statsDaysUnit} / ${result.calls.toLocaleString('zh-CN')} ${copy.statsCalls} / ${result.tools} ${copy.statsTools}`
    : notRunYetText);

  // ★★★ 2026-12-10（t14）：**统计只有一个数据源 = 按天表** ⇒ 天数下拉框**永远可用**。
  //   「汇总快照 ⇒ 下拉框停用 + 写明原因」那一整套（statsAggregate / statsAggregateDays /
  //   statsAggregateNote / statsAggregateDaysLabel / .stats-aggregate-hint）已删 ——
  //   汇总快照这条数据路径不存在了，那些分支**走不到**（不是「暂时用不上」）。
  // ★ daily 在上面（判 dailyEmpty 那里）就取好了 —— 这里不再重复声明。
  // ★ 「从昨天往前数 N 天」那几天的账（供页面写「实际只有 N 天的数据」那行小提示）。
  //   口径与 computeStats 走的是同一个 dailyWindow ⇒ 两处不会各说各话。
  // ★★★ 2026-12-10（t22，用户拍板「改下拉框不许自动统计」）：这行小提示必须跟
  //   **页面上正在显示的那份结果**走，**不是**跟下拉框走 ——
  //   用户改了下拉框但还没点「统计」时，屏幕上显示的仍是上次那次的结果；
  //   这时提示语要是跟着下拉框变，就会说出「先按 N 天显示」而屏幕上是上次的那个窗口
  //   ⇒ 页面自己跟自己对不上（t22 复核时发现的漏）。
  //   ⇒ 有结果 ⇒ 用结果里那个窗口（result.windowDays）；还没跑过 ⇒ 才用下拉框选的。
  const hintDays = result && Number(result.windowDays) > 0 ? Number(result.windowDays) : days;
  const dailyInfo = daily ? dailyWindow(daily, hintDays) : null;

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
    // ★★ 2026-12-08（t12，队长拍板 O1）：「实际只有 N 天的数据」这条**不是重复信息** ——
    //   删了用户会以为缺的那几天是「0 次」⇒ 恢复。
    //   ★ 但它**不占备注位**：用 .stats-hint 放在**下拉框旁边**（跟「按天筛不了」那行同类）。
    // ★★ 2026-12-10（t14）：**表里一天账都没有时不画这句** ——
    //   那时页面要说的是「还没扫到数据」（见下面 bodyChildren 的第一段），
    //   再说一句「实际只有 0 天的数据，先按 0 天显示」就是两句互相打架的废话。
    dailyInfo && dailyInfo.availableDays > 0 && dailyInfo.availableDays < dailyInfo.windowDays
      ? el('span', { className: 'stats-hint stats-partial-hint' },
        // ★ 2026-12-08（t16，F3）：**全局替换** —— 这句文案里 {n} 出现**两次**
        //   （「实际只有 {n} 天的数据，先按 {n} 天显示。」），
        //   单次 replace 只替**第一个** ⇒ 页面上会露出字面量「{n}」（用户看得见的假文本）。
        (copy.toolUsageStatsPartialNote || PAGE_COPY.toolUsageStatsPartialNote)
          .replace(/\{n\}/g, String(dailyInfo.availableDays)))
      : null,
    el('button', {
      type: 'button',
      className: 'btn btn-primary stats-run',
      'data-action': 'stats-run',
      disabled: running,
    }, running ? copy.statsRunning : copy.statsRun),
    // ★ 「上次统计：N 天…」现在住在这儿（**「统计」按钮右侧**）。
    summaryText,
  ]);

  // ★★ 2026-12-08（task-24）：**全量重算正在跑** ⇒ 弹**页内浮窗**（不是浏览器 alert）。
  //   ★ 浮窗**不阻塞**页面其它操作：没有遮罩层，点「知道了」就能关掉。
  //   ★ `state.statsScanNow` 是**自检夹具**用的「现在」（把时间钉住，断言才稳）。
  const scanOverlay = statsScanOverlayText(
    state?.statsScan,
    state?.statsScanNow === undefined ? Date.now() : state.statsScanNow,
    copy,
  );

  const bodyChildren = [];
  if (!result) {
    // ★★ 2026-12-10（t18，用户拍板）：按天表为空 ⇒ **异常口径**（这是插件漏洞），
    //   不再写成「还没扫到数据…每天过 0 点自动扫…扫完再点统计就有了」（用户明确否掉了
    //   把一个不该出现的状态描述成正常流程）。
    //   ★ 仍然**不画指标区**（不显示误导性的 0）—— 这条是 t14 的成果，保留。
    bodyChildren.push(el('p', { className: 'stats-hint stats-no-daily' },
      dailyEmpty
        ? (copy.statsEmptyAnomaly || PAGE_COPY.statsEmptyAnomaly)
        : copy.statsNeverRun));
  } else {
    bodyChildren.push(el('div', { className: 'stats-metrics' }, [
      el('div', { className: 'stats-metric' }, [
        el('span', { className: 'stats-metric-label' }, copy.statsCalls),
        // ★ 「次调用合计」跟着筛选变（只算这一屏还剩着的那些行）。
        el('span', { className: 'stats-metric-value' }, view.calls.toLocaleString('zh-CN')),
      ]),
      el('div', { className: 'stats-metric' }, [
        el('span', { className: 'stats-metric-label' }, copy.statsTools),
        // ★ 「工具数」也跟着筛选变。
        el('span', { className: 'stats-metric-value' }, String(view.tools)),
      ]),
      el('div', { className: 'stats-metric' }, [
        el('span', { className: 'stats-metric-label' }, copy.statsSessions),
        el('span', { className: 'stats-metric-value' }, String(result.sessions)),
      ]),
    ]));
    // ★ 2026-12-10（t14）：那条「采集快照只覆盖最近 N 天」（statsCoverageNote）已删 ——
    //   它只对「采集快照」那条数据路径成立，那条路径不存在了 ⇒ 走不到。
    //   按天表自己的「实际只有 N 天」由下拉框旁边那行 .stats-partial-hint 说（不重复）。
    if (result.generatedAt) {
      bodyChildren.push(el('p', { className: 'stats-hint' },
        `${copy.statsGeneratedAt}：${result.generatedAt}`));
    }
    // ★★ 2026-12-07（task-35）：**表格一律渲染**（哪怕一行都没有）——
    //   因为「筛选按钮组」住在表头那一行里。
    //   ★ 若「当前生效工具」把榜**全筛空了**却不渲染表头 ⇒ 按钮组跟着消失
    //     ⇒ 用户再也点不回「所有工具」（把自己锁死）⇒ 绝不能这样。
    if (!view.top.length && !view.filtered) {
      bodyChildren.push(el('p', { className: 'stats-hint' }, copy.statsNoData));
    } else {
      if (!view.top.length) {
        bodyChildren.push(el('p', { className: 'stats-hint' }, copy.statsNoData));
      }
      // ★★ 2026-12-05（task-40）修「统计表显示不全」：
      //   ① **不再只画前 20 行**（110 行只显示 7 行，根因之一在这儿）；
      //   ② 高度从 260px 放宽到 52vh（CSS 那边）；
      //   ③ 加一个「全部铺开 / 收起」开关 ⇒ 用户一眼看得出「下面还有」。
      const totalCalls = view.totalCalls;
      bodyChildren.push(el('div', {
        className: 'stats-table-wrap' + (statsAllOpen ? ' stats-table-wrap-all' : ''),
      }, [
        el('table', { className: 'stats-table' }, [
          el('thead', {}, el('tr', {}, [
            el('th', { className: 'num' }, copy.statsRankTitle),
            // ★★ 2026-12-07（task-35，用户拍板）：**筛选按钮组**放在排行榜标题这一行靠右。
            //   两个选项：所有工具（默认）/ 当前生效工具。
            //   ★ 纯前端过滤 —— 点一下只改这一屏显示什么，**不请求服务端、不写配置**。
            el('th', { className: 'stats-top-head' }, [
              el('span', { className: 'stats-top-title' }, copy.statsTopTitle),
              el('div', {
                className: 'stats-filter',
                role: 'group',
                'aria-label': copy.statsFilterLabel,
              }, [
                el('button', {
                  type: 'button',
                  className: 'stats-filter-btn' + (filterMode === STATS_FILTER_ALL ? ' is-active' : ''),
                  'data-action': 'stats-filter',
                  'data-value': STATS_FILTER_ALL,
                  'aria-pressed': filterMode === STATS_FILTER_ALL ? 'true' : 'false',
                }, copy.statsFilterAll),
                el('button', {
                  type: 'button',
                  className: 'stats-filter-btn' + (filterMode === STATS_FILTER_ACTIVE ? ' is-active' : ''),
                  'data-action': 'stats-filter',
                  'data-value': STATS_FILTER_ACTIVE,
                  'aria-pressed': filterMode === STATS_FILTER_ACTIVE ? 'true' : 'false',
                }, copy.statsFilterActive),
              ]),
            ]),
            el('th', { className: 'num' }, copy.statsCalls),
            el('th', { className: 'num' }, copy.statsShareTitle),
          ])),
          el('tbody', {}, view.top.map((row, index) => el('tr', {}, [
            el('td', { className: 'num' }, String(index + 1)),
            // ★★ 2026-12-07（task-35）：名字后面挂一枚「已移除」徽标 ——
            //   **只在**这个工具已经不在宿主此刻的工具表里时挂；
            //   还在工具表里的**一个字都不许多写**（不许给正常工具加多余文字）。
            el('td', { className: 'pkg-name' }, [
              row.name,
              isRemovedTool(String(row?.name ?? ''), toolTable)
                ? el('span', { className: 'badge badge-solid' }, copy.removedBadge)
                : null,
            ]),
            el('td', { className: 'num' }, Number(row.calls || 0).toLocaleString('zh-CN')),
            el('td', { className: 'num' }, totalCalls > 0
              ? ((Number(row.calls || 0) / totalCalls) * 100).toFixed(1) + '%'
              : '—'),
          ]))),
        ]),
      ]));
      // ★ 切到「当前生效工具」之后，榜下面这行小字说清藏了几个（选「所有工具」时不出现）。
      if (view.filtered && view.hiddenRemoved > 0) {
        bodyChildren.push(el('p', { className: 'stats-hint stats-filter-note' },
          copy.statsFilterHidden.replace('{n}', String(view.hiddenRemoved))));
      }
      // ★ 表格底下那行（行数 + 「全部铺开 / 收起」开关）—— **一行都没有时不画**
      //   （不然会写着「共 0 行 · 下面还有，向下滚动看」，那是在骗人）。
      if (view.top.length) {
        bodyChildren.push(el('div', { className: 'stats-table-foot' }, [
          el('span', { className: 'stats-hint' }, [
            copy.statsTableCount.replace('{n}', String(view.top.length)),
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
  }

  return el('div', { className: 'panel stats-panel' }, [
    // ★ 2026-12-08（task-24）：扫描进行中的**页内浮窗**（没在扫就不画这一块）。
    //   ★ 它是**浮层**（CSS 里 position: fixed）—— 不是遮罩弹窗，页面其它操作不受影响。
    scanOverlay ? el('div', {
      className: 'stats-scan-overlay',
      role: 'status',
      'aria-live': 'polite',
    }, [
      el('p', { className: 'stats-scan-title' }, scanOverlay.title),
      el('p', { className: 'stats-scan-status' }, scanOverlay.status),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost stats-scan-dismiss',
        'data-action': 'stats-scan-dismiss',
      }, scanOverlay.dismiss),
    ]) : null,
    controls,
    // ★★★ 口径说明（统计页**备注位上唯一**的那一条）——
    //   2026-12-10（t14）：按天表是**唯一**数据源 ⇒ 这句话**永远成立**（不必再分模式）。
    el('p', { className: 'stats-note stats-scope-note' },
      copy.toolUsageStatsNote || PAGE_COPY.toolUsageStatsNote),
    // ★ 统计结果**永远展开**（没有展开/收起，也就没有那个三角）。
    el('div', { className: 'stats-body', id: 'dt-stats-body' }, bodyChildren),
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

/**
 * 这一页的**组**（列表渲染、顺序计算都用它）—— **一份口径**。
 *
 * ★ 为什么单独抽出来（2026-12-14，t1）：
 *   顺序快照的**重算**只发生在两个按钮上（用户拍板：点「统计」/「保存」成功才重算），
 *   而重算必须用**与渲染同一份**组 —— 否则排出来的序和显示的组对不上。
 *   ⇒ 渲染（buildViewModel）与重算（computePageDisplayOrder）都从这里取。
 *
 * @param {object} state buildViewModel 的同一个 state
 * @returns {{rows: object, selection: object, copy: object, query: string,
 *            groups: object[], displayGroups: object[], filteredGroups: object[],
 *            unrestrictableSet: Set<string>, unrestrictableKnown: boolean,
 *            unremovableSet: Set<string>, residentNames: Set<string>}}
 */
export function pageGroups(state) {
  const rows = state?.rows || { packages: [], tools: [], anomalies: [], groups: [], balance: null };
  // ★ 勾选状态 = **收起名单**（唯一真相）；派生字段（常驻的工具名 / 整组常驻的包名）
  //   由这一页的行清单算出来（materializeSelection）。
  //   默认 = 空名单 = 全部常驻。
  const selection = materializeSelection(rows, state?.selection || { hiddenTools: [] });
  const copy = state?.copy || PAGE_COPY;
  const query = state?.query || '';
  // ★★ 2026-12-10（用户报「点统计后常驻页每个包的调用次数不变」）：
  //   工具行次数必须跟**最近一次统计结果**走 —— 与顶部统计条同一口径。
  //   以前它们只读 rows.toolCalls（= 按天表**整张**累加、页面挂载时算一次）⇒
  //   ① 不跟用户选的窗口（3 天 / 5 天 / 10 天）；② 点统计后也不重算，永远一个数。
  //   现在：有统计结果就用它（带着用户选的窗口）现算 toolCalls；没有才退回 rows 那份。
  // ★★★ 2026-12-14（t6，用户拍板 F1）：**生效的调用次数只有一份** —— effectiveToolCalls。
  //   · 工具行次数从它来（= 用户选的那几天）；
  //   · **排序**（computePageDisplayOrder）也从它来 ⇒ 显示与排序**同源**；
  //   · 组头**只显示**「已勾合计 K 次调用」（已勾选工具的次数之和）—— 2026-12-27（t2，用户拍板）
  //     去掉重复的整组总调用次数；这个合计同样只在有统计结果时显示；
  //   · 没有统计结果 ⇒ null ⇒ 工具行显示的仍是 rows 那份（采集数据），
  //     但**排序不碰它**（按名字排，见 computeDisplayOrder），组头也不显示「已勾合计」。
  const effectiveCalls = effectiveToolCalls(state?.statsResult);
  // ★ 分组行（2026-12-04 task-1）：列表一行一个**能力组**（按插件包），
  //   展开后每个工具一行独立勾选框。组数与工具数都是**现算**的，不写死。
  const groups = effectiveCalls
    ? buildGroups({ ...rows, toolCalls: effectiveCalls })
    : (rows.groups && rows.groups.length ? rows.groups : buildGroups(rows));
  // ★★★ 2026-12-13（t28）：🟡「收不掉」那一类的判定 —— **判据改成判定层给的那份逐名名单**。
  //   ★ 以前这一页自己算：`(这一页列出的工具 ∩ 宿主本轮工具表) − 可被收名单`
  //     —— 那两份名单**不同源**（这一页列出的 = runtime+live+persisted 并集；
  //     可被收的 = 注入的那份）⇒ 差集被撑大 ⇒ 真机上 12 个工具被误标成「DSH 不让藏」
  //     （＋锁死 3 个＝用户看到的 15/36）。
  //   ★ 现在：**判定层那份**（lib/index.js 的 judgedUnrestrictableNames，与可被收名单
  //     **同一次计算、同一个作用域**）⇒ 页面与判定层**同数同名单**。
  //   ★ state.unrestrictableNames 优先（自检夹具 / 宿主接线都从这里传）；
  //     没传就退到模块级槽位（页面收到载荷时写进去的，见 fetchLiveOwnership）。
  //   ★ **null 与空数组分开**（队长拍板）：
  //     null = 没拿到 ⇒ 该组标注「判定层数据缺失」，**不**退回相减、**不**当成 0 个；
  //     []   = 判定层说 0 个 ⇒ 照实显示 0。
  const judgedInput = state?.unrestrictableNames !== undefined
    ? state.unrestrictableNames
    : getHostUnrestrictableNames();
  const judgedSet = judgedUnrestrictableNames(judgedInput);
  const unrestrictableKnown = judgedSet !== null;
  // ★ 这一轮**列出来的全部工具名**（未过滤的全集 —— 搜索不该改变分类）。
  const listedNames = [];
  for (const group of groups) {
    for (const name of group.allNames || group.names || []) listedNames.push(name);
  }
  // ★ 「宿主不让收」那一份 = 判定层给的（**没拿到时是空集合** ——
  //   空集合只表示「这一轮不标任何人」，**不**表示「宿主没有不让藏的工具」；
  //   两种含义由 unrestrictableKnown 分开，组头据此显示「未知」还是真实数字）。
  const unrestrictableSet = judgedSet ?? new Set();
  // ★★★ 2026-12-07（task-28，用户拍板）：「不可取消」＝**锁名单 ∪ 宿主不让收**。
  //   两条都是**运行时事实**，一条都不写死名字：
  //     ① isLockedToolName —— 插件护着的那些，永远常驻、取消不了；
  //     ② unrestrictableSet —— 宿主压根不让收的那些（收不掉，判定层给的那份）。
  //   ⇒ 这两个集合的并集 = 「不可取消」的那一批。
  const unremovableSet = new Set(unrestrictableSet);
  for (const name of listedNames) if (isLockedToolName(name)) unremovableSet.add(name);
  // ★ 把它们从各自分组里**抽出来**，编成**排第一**的独立一组
  //   （用户原话：「所有不可取消的放一起折叠起来放到类似按能力分组的一个新的分组，
  //     作为指定的第一个分组，默认是折叠的，用户需要看的时候自己展开来看」）。
  //   ★ unrestrictableKnown 传下去：组头那三段数字（self / dependency / host）
  //   **必须同源**（队长 2026-12-13 拍板）——「没拿到」时 host 那一段显示「未知」，
  //   不许拿一个来源算 self/dependency、另一个来源算 host。
  const displayGroups = splitUnremovableGroup(groups, unremovableSet, {
    label: copy.lockedGroupLabel || PAGE_COPY.lockedGroupLabel,
    unrestrictableKnown,
  });
  const filteredGroups = filterGroups(displayGroups, query);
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
  return {
    rows,
    selection,
    copy,
    query,
    groups,
    displayGroups,
    filteredGroups,
    unrestrictableSet,
    unrestrictableKnown,
    unremovableSet,
    residentNames,
    // ★ 生效的调用次数（=「统计」那份；null = 没有统计结果）——
    //   渲染与排序**共用**这一份（2026-12-14 t6 F1）。
    effectiveCalls,
  };
}

/**
 * 算「当前数据下」的顺序快照（**纯函数**）。
 *
 * ★ 只有**两个**地方会调它（**别的地方都不许调**）：
 *   ① 点「统计」成功后（算 + **落盘**）；
 *   ② 点「保存」成功后（算 + **落盘**）。
 *   ⇒ **打开页面不许调它**（打开只读，不重算）：没有落盘快照就按默认顺序（按名字）。
 *   ⇒ 切页签 / 勾选 / 数据刷新**都不许**调它（那就是「重排」，用户明确不要）。
 *
 * @param {object} state 与 buildViewModel 同一个 state
 * @returns {{packages: string[], tools: Record<string, string[]>}}
 */
export function computePageDisplayOrder(state) {
  const { rows, selection, displayGroups, unrestrictableSet, effectiveCalls } = pageGroups(state);
  // ★★★ 取数那一行（2026-12-14 t6，用户拍板 F1）：
  //   排序用的次数 = **「统计」那份**（= 页面组头显示的那份，同源）；
  //   没有统计结果 ⇒ null ⇒ **按名字排**（绝不用采集数据 rows.toolCalls 顶上）。
  return computeDisplayOrder(displayGroups, effectiveCalls, selection, {
    unrestrictable: unrestrictableSet,
    rows,
  });
}

export function buildViewModel(state) {
  const {
    rows,
    selection,
    copy,
    query,
    groups,
    displayGroups,
    filteredGroups,
    unrestrictableSet,
    unrestrictableKnown,
    unremovableSet,
    residentNames,
    // ★ 生效的调用次数（=「统计」那份）。组头那个「已勾合计」**只在有统计结果时显示** ——
    //   没有统计结果时顺序按名字走 ⇒ 那个数不是排序依据，显示它会骗人。
    effectiveCalls,
  } = pageGroups(state);
  // ★★★ 2026-12-14（t65，t62/t64 真机抓到的回归）：**宿主配置还没读到时，不许说「都常驻」**。
  //   ⇒ 一条规则：**没拿到宿主配置之前，不声称任何一行是常驻/收起**。
  //     行照样画（不白屏），但勾选框进入「待定」：灰掉 + 不勾，底部说清在等什么。
  //     宿主那份一到（几十~几百 ms）就恢复正常。
  const configPending = state?.configPending === true;
  // ★★ 2026-12-07（task-32，用户拍板）：**「新出现的工具默认」开关**的当前值。
  //   来源与默认值见 readNewToolResident：配置里有就用、**没有就当 true（默认常驻）**。
  const newToolResident = readNewToolResident(state);
  // ★★ 2026-12-07（task-32）：判定层给的「**可能改过名**」清单（ambiguous）。
  //   ★ 这一页**不产出**它 —— **传进来就用、undefined 就当空**（见 normalizeAmbiguousNames）。
  //   ★ 清单为空 ⇒ 标记与说明**一个字都不显示**（不许出现空提示）。
  const ambiguousSet = normalizeAmbiguousNames(state?.ambiguous ?? getHostAmbiguousNames());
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
  // ★★ 2026-12-13（t10 审查 F4）：**这份名单的来源与新鲜度** ——
  //   state.provenance 优先（自检夹具 / 宿主接线都从这里传），
  //   没有就用模块级那份（fetchLiveOwnership 收到宿主那次的 provenance 时记下）。
  //   ★ 只在**确定旧**的时候才显示那一行（拿不准就一个字都不说）。
  const provenance = normalizeProvenance(state?.provenance ?? getLiveProvenance());
  const provenanceNote = provenanceNoteText(provenance, copy);
  const expandedGroupIds = Array.isArray(state?.expandedGroupIds) ? state.expandedGroupIds : [];
  const statsAllOpen = state?.statsAllOpen === true;
  // ★ 组（列表渲染与顺序计算用的那份）由 pageGroups 统一给出（**一份口径**，见那里的说明）。
  const viewSelection = {
    // ★ 收起名单（**唯一真相**）必须一起带过去 ——
    //   统计条走 summarizeGroups → toolIsResident ⇒ 它读的就是这份名单。
    //   ★ 少了这一行 ⇒ toolIsResident 看不到任何收起项 ⇒ 统计条会说「一个都没藏」⇒ 页面在说谎。
    hiddenTools: selection.hiddenTools,
    packages: selection.packages,
    tools: [...new Set([...(selection.tools || []), ...residentNames])],
    allPackages: selection.allPackages,
    allTools: selection.allTools,
  };
  // ★ 统计条 = 混合口径：调用次数来自**最近一次统计的快照**，勾选状态来自**实时列表**。
  const statsResult = state?.statsResult || null;
  // ★ 2026-12-10（t14）：口径说明里的「统计时间」只认**这次统计自己**的时间 ——
  //   以前还能退回「采集快照的 generatedAt」（state.snapshotGeneratedAt），
  //   那条数据路径删了 ⇒ 那个字段也一起删（走不到）。
  const snapshotAt = String(statsResult?.generatedAt || '');
  const summary = summarize(rows, viewSelection, { source: 'groups', statsResult });
  // ★★ 2026-12-08（task-38）：口径说明里那句「已排除 N 个已下线工具」的 **N**。
  //   口径 = **榜上的总行数 − 现在还在工具表里的行数**（差出来的就是榜上已下线/已移除的那些）。
  //   ★ 这正是 applyStatsFilter 切到「当前生效工具」时藏起来的那些行（hiddenRemoved）。
  //   ★ 工具表还没到（判不出来）⇒ isRemovedTool 一律返回 false ⇒ 算出来是 0
  //     （宁可少说，也不指控 —— 与「收不掉」那一档同一个口径）。
  const removedCount = statsResult
    ? applyStatsFilter(statsResult, STATS_FILTER_ACTIVE, currentToolTable()).hiddenRemoved
    : 0;
  // ★★ 2026-12-08（t40，用户拍板）：口径说明**收进「常驻覆盖」行右侧的 ⓘ 弹层** ——
  //   这段文字不再作为正文渲染，只在点开小卡片时出现（**逐字还是原来那句**）。
  //   ★ 内容取**最新的实时值**（哪次统计 / 几天 / 排除了几个工具），不是写死的。
  const summaryScopeOpen = state?.summaryScopeOpen === true;
  const summaryScopePos = state?.summaryScopePos || { left: 0, top: 0 };
  const scopeNoteText = statsResult
    ? copy.summarySourceNote
      .replace('{days}', String(statsResult.windowDays))
      .replace('{at}', String(statsResult.generatedAt || copy.unknownValue || PAGE_COPY.unknownValue))
      .replace('{removed}', String(removedCount))
    : copy.summarySourceNoteNoRun.replace('{at}', String(snapshotAt || copy.unknownValue || PAGE_COPY.unknownValue));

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

  // ★★★ 2026-12-14（t1 用户拍板 / t6 用户拍板）：顺序快照 = **整页一份**，**由调用方给**。
  //   规则见 computeDisplayOrder（包三段：不可取消 → 有勾选按已勾选之和 → 全未勾按全部之和；
  //   包内两段：已勾选按次数降序、未勾选按次数降序；**没有统计结果 ⇒ 按名字**）。
  //   ★ state.displayOrder = 权威快照：
  //     ① 打开页面时**只读**上次落盘的那份（组件传的）；
  //     ② 点「统计」成功后重算的那份；③ 点「保存」成功后重算的那份。
  //   ★ **没有快照就不重排**（原样渲染）—— 这一页**不许**自己现算顺序
  //     （现算 = 打开就重算 = 用户明确不要的「会拖慢打开、还会跳来跳去」）。
  //   ★ 先对**未过滤**的 displayGroups 算快照，再应用到搜索后的组上 —— 搜索只筛不重排。
  const displayOrder = state?.displayOrder ?? null;
  const sortedGroups = applyDisplayOrder(filteredGroups, displayOrder);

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
    // ★★ 2026-12-07（task-32）：这个工具在判定层给的「**可能改过名**」清单里吗？
    //   ★ 清单为空（判定层还没接上）⇒ 这一项恒为 false ⇒ **标记一个字都不出现**。
    const mayBeRenamed = ambiguousSet.has(name);
    // ★★ 2026-12-05（task-53）：锁死的那一行底下写清「为什么灰着」。
    //   本插件自己的元工具保留它原来的说明（理由不同，见 lockedToolNote）。
    const lockedNote = locked ? lockedToolNote(name, copy) : null;
    // ★ 锁的理由**优先**：本插件自己的元工具两件事都占（锁 + 宿主不让收），
    //   但它们的理由不同 —— 混成一句话会让两件不同的事看起来像同一件。
    // ★★ 2026-12-09（t46，用户拍板）：「不可取消」那一组里**每一行按原因分别标注**
    //   （本插件必需 / 其他功能依赖 / DSH 不让藏），组里**不拆**、只在行内区分。
    //   ★ 组外的行保持原样（那一组之外的锁/不可收是另一种语境）。
    const inUnremovableGroup = group.unremovable === true;
    const reason = inUnremovableGroup ? unrestrictableReason(name) : null;
    const reasonKeys = reason ? REASON_COPY_KEYS[reason] : null;
    const reasonBadge = reasonKeys
      ? (copy[reasonKeys[0]] || PAGE_COPY[reasonKeys[0]] || '')
      : '';
    const reasonHint = reasonKeys
      ? (copy[reasonKeys[1]] || PAGE_COPY[reasonKeys[1]] || '')
      : '';
    const rowNote = inUnremovableGroup && reasonHint
      ? reasonHint
      : (lockedNote || (unrestrictable ? (copy.unrestrictableHint || PAGE_COPY.unrestrictableHint) : null));
    return el('div', { className: 'row row-tool' }, [
      el('input', {
        type: 'checkbox',
        // ★★ 2026-12-06（单 4 收尾，用户拍板）：🟡「收不掉」的那一行**强制勾上**。
        //   用户原话：「这个勾选就是常驻的意思，这个你没办法收就是常驻啊，如果你不勾语义上就对不上」
        //   ⇒ 收不掉 = 一直看得见 = 常驻 ⇒ 框必须是勾上的（同时灰掉 + 写清原因）。
        //   ★ 这一行**故意**用没折过的 selection：🟡 的勾选由上面那个 unrestrictable
        //     **明确给出**（口径写在代码里，不靠别处的副作用）。
        // ★★★ t65：**待定**（还没读到宿主配置）时**不勾**（不声称常驻）——
        //   勾上就是「常驻」的意思，而那时候我们根本不知道它常不常驻。
        //   锁死 / 收不掉的两种是**定义上**就常驻，与配置无关 ⇒ 照旧勾上。
        checked: locked || unrestrictable ? true : (configPending ? false : toolIsResident(name, selection, rows)),
        // ★ 灰掉：锁死的（基础能力）、收不掉的（宿主不让收），以及**待定**（还没读到配置）。
        disabled: locked || unrestrictable || configPending,
        ...(configPending && !locked && !unrestrictable ? { 'data-pending': 'config' } : {}),
        'data-action': 'toggle',
        'data-id': name,
        'data-kind': 'group-tool',
        'aria-label': (!locked && unrestrictable)
          ? (copy.unrestrictableAria || PAGE_COPY.unrestrictableAria).replace('{name}', name)
          // ★ 2026-12-09：这条也走词条（英文环境不许出现中文 —— 不能把这句话写死在渲染里）。
          : (copy.residentAria || PAGE_COPY.residentAria).replace('{name}', name),
      }),
      el('div', { className: 'row-main' }, [
        // ★ 工具名在左、**调用次数在右**（2026-12-05 task-40：每行必须看得见调用次数）
        el('div', { className: 'row-title row-title-split' }, [
          el('span', { className: 'row-tool-labels' }, [
            el('span', { className: 'pkg-name row-tool-name' }, name),
            // ★★ 2026-12-09（t46）：「不可取消」组里的行 ⇒ 徽标写**它自己的原因**；
            //   组外的行保持原来的徽标（锁 / 一直可见）。
            reason
              ? el('span', { className: 'badge badge-solid' }, reasonBadge)
              : (locked ? el('span', { className: 'badge badge-solid' }, copy.lockedBadge) : null),
            (!reason && !locked && unrestrictable)
              ? el('span', { className: 'badge badge-solid' }, copy.unrestrictableBadge || PAGE_COPY.unrestrictableBadge)
              : null,
            anomaly ? el('span', { className: 'badge badge-anomaly' }, copy.anomalyBadge) : null,
            // ★★ 2026-12-07（task-32）：「可能改过名」标记（判定层说这个工具名**对不上**了）。
            //   ★ 用的是「🟡 收不掉」旁边那种小徽标样式（badge badge-solid）。
            //   ★ 清单为空 ⇒ 这一项恒为 false ⇒ **标记一个字都不出现**。
            mayBeRenamed
              ? el('span', { className: 'badge badge-solid' }, copy.ambiguousBadge || PAGE_COPY.ambiguousBadge)
              : null,
          ].filter(Boolean)),
          el('span', { className: 'row-calls' },
            `${(Number(meta?.calls) || 0).toLocaleString('zh-CN')} ${copy.timesUnit}`),
        ]),
        (owner || anomaly) ? el('div', { className: 'row-meta' }, [
          // ★ 2026-12-09：归属包名同样是**完整包名**；分类标签（如 dsh-host = 宿主内置）
          //   走宿主语言词条 + .pkg-category 样式，不许把内部标识露给用户。
          owner ? el('span', {
            className: isCategoryPackage(owner) ? 'pkg-category' : 'pkg-name',
          }, packageDisplayName(owner, copy)) : null,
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
    // ★★★ 2026-12-09（t46，用户拍板）：「不可取消」那一组的**构成**（三个数量，按实际动态算）。
    //   组**不拆** —— 只是把「哪几个是本插件必需 / 哪几个别的功能依赖 / 其余是宿主不让收」写在组头上。
    const reasonCounts = { self: 0, dependency: 0, host: 0 };
    for (const name of names) reasonCounts[unrestrictableReason(name)] += 1;
    // ★★★ 2026-12-13（t28，队长拍板）：三段数字**必须同源** ★★★
    //   · self / dependency = 插件**自己的锁名单**（isLockedToolName）——
    //     页面与判定层用的是**同一个函数**（lib/packages.js 那一份）⇒ 同源。
    //   · host = 「判定层说不让收的那些」在组里的个数 —— 判据是**判定层给的那份名单**
    //     （页面不再自己相减；相减那份实现已删干净 —— 那是误标的根因）。
    //   ⇒ 三段都来自判定层的事实 ⇒ total = self + dependency + host **恒成立**。
    //   ★ 判定层那份名单**没拿到**（unrestrictableKnown=false）⇒ host 那一段显示「未知」：
    //     不许拿一个数糊上去，也不许拿「全组都是 host」凑数（那正是当年误标的形状）。
    const hostCountKnown = group.unrestrictableKnown !== false;
    const compositionText = hostCountKnown
      ? (copy.lockedGroupComposition || PAGE_COPY.lockedGroupComposition)
        .replace('{total}', String(names.length))
        .replace('{self}', String(reasonCounts.self))
        .replace('{dependency}', String(reasonCounts.dependency))
        .replace('{host}', String(reasonCounts.host))
      : (copy.lockedGroupCompositionUnknown || PAGE_COPY.lockedGroupCompositionUnknown)
        .replace('{total}', String(names.length))
        .replace('{self}', String(reasonCounts.self))
        .replace('{dependency}', String(reasonCounts.dependency));
    // ★ 🟡「收不掉」的那一批也算常驻（用户 2026-12-06 拍板）⇒ 组头「已勾 n」必须算上它们，
    //   否则组头说「已勾 0」、组里每个框却是勾着的 ⇒ 页面在说谎。
    const residentCount = names.filter((name) => unrestrictableSet.has(name) || toolIsResident(name, selection, rows)).length;
    // ★★★ 2026-12-27（t2，用户拍板）：组头**只显示一个调用合计** ——「已勾合计 K 次调用」
    //   （**已勾选**工具的次数之和 = 排序时用的那个数）。
    //   ★ 整组所有工具的总调用次数**不再单独显示**：全勾时它与已勾合计是同一个数（重复两遍）；
    //     部分勾选 / 全未勾时它还会把没勾的工具算进来，跟「已勾合计」并排容易被误读。
    // ★ 用的次数是 effectiveCalls（= 「统计」那份）——
    //   没有统计结果时不显示这一段（那时顺序按名字走，没有「排序依据」可显示），
    //   也绝不拿采集数据（rows.toolCalls）冒充。
    const pickedCalls = effectiveCalls
      ? (() => {
        const callsByName = new Map();
        for (const tool of group.tools || []) callsByName.set(tool?.id, Number(tool?.calls) || 0);
        let sum = 0;
        for (const name of names) {
          const picked = unrestrictableSet.has(name) || toolIsResident(name, selection, rows);
          if (!picked) continue;
          sum += callsByName.get(name) || 0;
        }
        return sum;
      })()
      : null;
    const allOn = groupIsAllOn(group);
    // ★★ 半选态（2026-12-05 task-43）：组勾选框按**组内实际勾选比例**分三态。
    //   · 全部常驻 ⇒ 实心对勾（checked=true）
    //   · **部分**常驻（≥1 且 <全部）⇒ **半选态**（减号填充，不是实心对勾）
    //   · 零个常驻 ⇒ 空框
    //   ★ 半选是**纯显示**：checked 仍然是 false ——
    //     否则保存时会把这一组当「全选」写出去（硬约束）。
    //   ★ 锁定组（tool_：永远全勾 + disabled）**不参与**半选。
    const locked = group.locked === true;
    // ★★ 2026-12-07（task-28）：「不可取消」那一组 —— **一个都取消不了**（跟 locked 不是一回事：
    //   locked = 插件护着它；unremovable = 它根本收不掉）。
    const unremovable = group.unremovable === true;
    const partial = !locked && !unremovable && residentCount > 0 && !allOn;
    // ★ 组头显示什么（2026-12-07 改成按包分组；2026-12-09 起**只有完整包名**）：
    //   · 包组 ⇒ **完整包名**（与插件市场列表一致，不再挂中文名）；
    //   · 「独立工具」组 ⇒ 固定文案（它不属于任何包）；
    //   · 「不可取消」组 ⇒ 固定文案（它也不属于任何包 —— 走词条，不写死文本）。
    const groupName = unremovable
      ? (copy.lockedGroupLabel || PAGE_COPY.lockedGroupLabel)
      : (group.solo
        ? copy.noPrefixGroupLabel
        // ★ 2026-12-14（t16）：按前缀归并出来的那一组，组头就是**前缀原文**（`web_`）。
        //   它**不是包名** —— 底下那行 note 会写清「按前缀归并」，不冒充包名。
        : (group.byPrefix
          ? (group.prefix || group.label || '')
          : (group.package || group.id || group.prefix || '')));
    // ★ 组头**只有一段 —— 完整包名**（2026-12-09，用户拍板）：
    //   以前是「中文名 · 包名」两段，而那张中文名表只对本机成立（发到市场不通用），
    //   两段加起来还比纯包名更长 ⇒ 整段删掉，组名与插件市场列表一字不差。
    // ★ 例外：分类标签（不是真包，如 dsh-host = 宿主内置）走宿主语言词条，
    //   并用独立样式（.pkg-category）与真包名区分 —— 既不编包名，也不显示内部标识。
    const groupIsCategory = !group.solo && !unremovable && isCategoryPackage(groupName);
    const label = groupIsCategory ? packageDisplayName(groupName, copy) : groupName;
    const headerParts = [];
    // ★ 组名那一段（只有它；2026-12-09 起不再挂中文名）。**单行**，变异自检按这一行钉。
    headerParts.push(el('span', { className: groupIsCategory ? 'pkg-category group-prefix' : 'pkg-name group-prefix' }, label));
    // ★★ 2026-12-07（task-32）：这一组里**有没有**「可能改过名」的工具。
    //   ★ 清单为空 ⇒ 恒为 false ⇒ 组里那行说明**一个字都不出现**（不许出现空提示）。
    const groupHasAmbiguous = names.some((name) => ambiguousSet.has(name));
    // ★★ 2026-12-07（task-32）：**只有「独立工具」组**才有归属缺失那行说明 ——
    //   别的组（认得出包的）一个字都不许多写。
    //   ★ 组是空的 ⇒ 整组不显示（buildGroups / splitUnremovableGroup 都会剔掉空组）。
    const showSoloNote = group.solo === true && names.length > 0;
    // ★ 2026-12-14（t16）：按前缀归并出来的那一组，底下写一行「按前缀归并」。
    //   为什么必须有这一行：组头是 `web_` 这种**前缀原文**，不长成包名 ——
    //   不写清楚，用户会以为那是一个叫 `web_` 的插件（那是**冒充包名**，绝不允许）。
    const showPrefixNote = group.byPrefix === true && names.length > 0;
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
          // ★★ 2026-12-07（task-28）：「不可取消」那一组 ⇒ 组头同样点不动（它一个都取消不了）。
          disabled: group.locked === true || group.unremovable === true || groupIsAllUnrestrictable(group),
          'data-action': 'toggle',
          'data-id': group.id,
          'data-kind': 'group',
          // ★ 2026-12-09：aria 也走词条（英文环境不许出现中文 —— 不能把这句话写死在这里）。
          'aria-label': (copy.groupResidentAria || PAGE_COPY.groupResidentAria)
            .replace('{label}', label)
            .replace('{n}', String(names.length))
            .replace('{unit}', copy.groupToolsUnit),
          // ★ 无障碍：半选态必须让屏幕阅读器读出「部分选中」，不能只靠视觉。
          'aria-checked': partial ? 'mixed' : undefined,
        }),
        el('div', { className: 'row-main' }, [
          el('div', { className: 'row-title' }, headerParts.concat([
            // ★ 徽章：锁的理由**优先**（本插件自己的元工具两件事都占，但理由不同）。
            group.locked ? el('span', { className: 'badge badge-solid' }, copy.lockedBadge) : null,
            // ★「不可取消」那一组：它收不掉 ⇒ 挂它自己的徽章（与 locked 的徽章不是一回事）。
            (!locked && unremovable)
              ? el('span', { className: 'badge badge-solid' },
                copy.lockedGroupBadge || PAGE_COPY.lockedGroupBadge)
              : null,
            (!locked && !unremovable && groupIsAllUnrestrictable(group))
              ? el('span', { className: 'badge badge-solid' },
                copy.unrestrictableBadge || PAGE_COPY.unrestrictableBadge)
              : null,
          ].filter(Boolean))),
          // ★ 组头第二行：N 个工具 · 已勾 n ·（有统计结果时）已勾合计 K 次调用
          //   ★ 2026-12-27（t2，用户拍板）：不再单独显示整组总调用次数 —— 只保留已勾合计这一个数。
          el('div', { className: 'row-meta' }, [
            el('span', {}, `${names.length} ${copy.groupToolsUnit}`),
            el('span', {}, '·'),
            el('span', {}, copy.groupCheckedLabel.replace('{n}', String(residentCount))),
            // ★ 排序依据（已勾选工具的次数之和）—— 用 effectiveCalls（=「统计」那份）；
            //   组头只显示这一个调用合计，没有统计结果时不显示。
            pickedCalls !== null
              ? el('span', {}, '·')
              : null,
            pickedCalls !== null
              ? el('span', { className: 'group-sort-basis' },
                (copy.groupCheckedCallsLabel || PAGE_COPY.groupCheckedCallsLabel)
                  .replace('{n}', pickedCalls.toLocaleString('zh-CN')))
              : null,
            // ★★ 2026-12-09（t46，用户拍板）：「不可取消」那一组的**组头写清构成**
            //   （三个数量，按实际动态算）—— 组**不拆**，只是把构成讲明白。
            // ★★ 2026-12-14（t10，F3）：构成那段前面**必须有分隔符** ——
            //   没有它就渲染成「已勾合计 2,052 次调用共 3 个：…」连成一句（读不出来）。
            unremovable ? el('span', {}, '·') : null,
            unremovable ? el('span', { className: 'group-composition' }, compositionText) : null,
          ].filter(Boolean)),
          // ★ 组头底下写清「为什么灰着」：锁 / 不可取消 / 整组都是🟡（三件事互斥，按优先级取一条）。
          //   ★ 2026-12-07（task-28）：「不可取消」那一组用它自己的说明（走词条）；
          //     这一组**整组都是🟡**时沿用原来那句（说得更准：程序压根不让收）。
          group.locked ? el('div', { className: 'row-note' }, copy.groupLockedHint) : null,
          (!locked && unremovable)
            ? el('div', { className: 'row-note' },
              // ★ 2026-12-13（t28）：判定层那份名单**没拿到** ⇒ 这一组标注「判定层数据缺失」
              //   （而不是显示一个假的「共 N 个：… · 0 个 DSH 不让藏」—— 那会被读成
              //   「DSH 没有不让藏的工具」，同样误导）。
              !hostCountKnown
                ? (copy.lockedGroupHintUnknown || PAGE_COPY.lockedGroupHintUnknown)
                : (groupIsAllUnrestrictable(group)
                  ? (copy.groupUnrestrictableHint || PAGE_COPY.groupUnrestrictableHint)
                  : (copy.lockedGroupHint || PAGE_COPY.lockedGroupHint)))
            : null,
          (!locked && !unremovable && groupIsAllUnrestrictable(group))
            ? el('div', { className: 'row-note' },
              copy.groupUnrestrictableHint || PAGE_COPY.groupUnrestrictableHint)
            : null,
          // ★★ 2026-12-07（task-32）：「可能改过名」—— 组里**有**清单上的工具才写这一行。
          //   ★ 清单为空 ⇒ 这一行**根本不出现**（不许出现空提示）。
          groupHasAmbiguous
            ? el('div', { className: 'row-note' }, copy.ambiguousNote || PAGE_COPY.ambiguousNote)
            : null,
          // ★★ 2026-12-07（task-32）：「独立工具」组底下那行（这些工具的归属暂时认不出来）。
          //   ★ **只有这一组**有；认得出包的组一个字都不许多写。
          showSoloNote
            ? el('div', { className: 'row-note' }, copy.soloGroupNote || PAGE_COPY.soloGroupNote)
            : null,
          // ★ 2026-12-14（t16）：「按前缀归并」那一组的说明 —— 组名是前缀原文，
          //   这一行负责说清「这不是包名，只是同前缀的工具合在一起」。
          showPrefixNote
            ? el('div', { className: 'row-note' }, (copy.prefixGroupNote || PAGE_COPY.prefixGroupNote)
              .replace('{prefix}', String(group.prefix || '')))
            : null,
        ]),
      ]),
      // ★ 默认折叠（口径见 groupOpenState）：「不可取消」那一组默认也是折着的 ——
      //   用户要看得自己点开（用户 2026-12-07 原话）。
      el('details', { className: 'group-details', open: groupOpenState(group.id, { query, expandedGroupIds }) }, [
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
          // ★★ 2026-12-13（t47）：**工具为本体** —— 这个药丸数的是**工具**（去重），
          //   不是包（包只是方便一次多选的手段）。口径与下面统计条的「常驻工具数」同一个数。
          // ★★★ t65：**待定时不报数**。那时勾选值来自 `props.config`（view 线上没有
          //   hiddenTools）⇒ 报出来的「已选 40」是假的；报假数比不报更糟。
          configPending
            ? `${copy.selectedLabel} ${copy.unknownValue}`
            : `${copy.selectedLabel} ${summary.residentTools} ${copy.toolsUnitShort}`),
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
    // ★ 硬校验（包内 + 归属异常 + 独立 === 全量）不平时的红字。
    //   **平平时这一行根本不出现**（balanceErrorRow 返回 null，el 会滤掉）。
    //   放在滚动区外面 —— 列表滚到哪儿都看得见。
    balanceErrorRow(rows.balance, copy),
    // ★★ 2026-12-13（t10 审查 F4）：**这份名单的来源与新鲜度** ——
    //   宿主给的名单可能不是此刻的（现场读不到时用的是上一次扫描落盘的那份）
    //   ⇒ 旧的时候就说清楚「这是旧数据」，别让用户把旧名单当此刻的看。
    //   ★ 只在**确定旧**的时候才出现（拿不准就一个字都不说）。
    provenanceNote ? el('div', { className: 'row-note', id: 'dt-provenance-note' }, provenanceNote) : null,
    el('div', { className: 'list-scroll', id: 'dt-resident-list' }, listChildren),
    el('div', { className: 'panel-foot' }, [
      // ★★ 2026-12-08（task-38，用户选的 C 方案）：**顶部三个数字搬到底部状态条**。
      //   状态条第一格 = 统计条（覆盖率 / 个轮 / 隐藏），第二格 = 新工具默认开关。
      el('div', { className: 'summary-bar' }, [
        el('span', {}, `${copy.coverageLabel} `, el('span', { className: 'summary-num' },
          `${(summary.coverage * 100).toFixed(1)}%`), ` ${copy.callsLabel}`),
        // ★ t65：待定时这三个数**一律不报**（unknownValue = 「—」）——
        //   它们都由勾选值算出来，而那时候的勾选值不算数。
        el('span', {}, `${copy.toolsPerTurn} `, el('span', { className: 'summary-num' },
          configPending ? copy.unknownValue : String(summary.residentTools)), ` ${copy.toolsUnit}`),
        el('span', {}, `${copy.hiddenLabel} `, el('span', { className: 'summary-num' },
          configPending ? copy.unknownValue : String(summary.hiddenTools)), ` ${copy.hiddenUnit}`),
        // ★★ 2026-12-08（t40，用户拍板）：口径说明收进**这一行最右侧**的 ⓘ 里 ——
        //   点一下弹出小卡片（省掉正文里那一整行）。
        //   ★ 真 <button> ⇒ Tab 能聚焦、Enter/空格能开合（不用自己写键盘处理）。
        //   ★ 不用原生 title（既慢又不可聚焦）⇒ 靠 aria-label 报读。
        el('button', {
          type: 'button',
          className: 'summary-scope-info',
          id: 'dt-summary-scope-info',
          'data-action': 'summary-scope-toggle',
          'aria-label': copy.summaryScopeInfoLabel || PAGE_COPY.summaryScopeInfoLabel,
          'aria-expanded': summaryScopeOpen ? 'true' : 'false',
          'aria-haspopup': 'dialog',
        }, el('span', { className: 'summary-scope-info-glyph', 'aria-hidden': 'true' }, 'i')),
      ]),
      // ★★ 2026-12-07（task-32，用户拍板）：**「新出现的工具默认」开关**。
      //   位置（2026-12-08 task-38 改）：**底部状态条里**，紧跟统计条后面，**单独一行**。
      //   ★ 两个选项是**单选**（radio，同一个 name）—— 选哪个一目了然，不会两个都亮。
      //   ★ 文案是用户给的原话（一个字不许改），走词条（PAGE_COPY / PAGE_COPY_EN 各一份）。
      //   ★ 点了不存 —— 和勾选一样，等「保存」按钮一起写（见 save: handler 里那一段）。
      el('div', { className: 'new-tool-default' }, [
        el('span', { className: 'new-tool-default-label' },
          copy.newToolDefaultLabel || PAGE_COPY.newToolDefaultLabel),
        el('span', { className: 'new-tool-default-options' }, [
          el('label', { className: 'new-tool-default-option' }, [
            el('input', {
              type: 'radio',
              name: 'dt-new-tool-default',
              value: 'resident',
              checked: newToolResident === true,
              'data-action': 'new-tool-default',
              'data-value': 'resident',
              'aria-label': copy.newToolDefaultResident || PAGE_COPY.newToolDefaultResident,
            }),
            el('span', {}, copy.newToolDefaultResident || PAGE_COPY.newToolDefaultResident),
          ]),
          el('label', { className: 'new-tool-default-option' }, [
            el('input', {
              type: 'radio',
              name: 'dt-new-tool-default',
              value: 'hidden',
              checked: newToolResident === false,
              'data-action': 'new-tool-default',
              'data-value': 'hidden',
              'aria-label': copy.newToolDefaultHidden || PAGE_COPY.newToolDefaultHidden,
            }),
            el('span', {}, copy.newToolDefaultHidden || PAGE_COPY.newToolDefaultHidden),
          ]),
        ]),
        el('span', { className: 'new-tool-default-hint' },
          copy.newToolDefaultHint || PAGE_COPY.newToolDefaultHint),
      ]),
      // ★★ 2026-12-08（task-39，用户拍板）：底部**只剩两个按钮** ——
      //   「全选」和「保存」。「恢复默认」按钮与「已全选/未全选」状态 pill **都删了**
      //   （「全选」与「恢复默认」本来就是同一个动作 ⇒ 删重复的那个；pill 是重复信息）。
      //   ★ 提示语与两个按钮**并成一行**（.foot-row），底部整块固定在底部（见 CSS）。
      el('div', { className: 'foot-row' }, [
        el('span', { className: 'foot-hint' },
          // ★ t65：待定时优先说「正在读取宿主配置」——不说这句，用户会以为
          //   灰着的框是坏了（而且那时候的勾选值本来就不算数）。
          configPending
            ? (copy.configPending || PAGE_COPY.configPending)
            : (statusText || (saveBlocked ? saveBlockedReason : copy.saveHint))),
        // ★ 2026-12-13（t35，**用户裁决**）：「当前不在宿主工具表里」的那几个名字
        //   **不铺在状态条上** ⇒ 放进**可展开详情**（默认收起；展开才列名单）。
        //   ★ 名单为空 ⇒ 一个字都不显示（不许出现空详情）。
        (Array.isArray(state?.notInHostTable) && state.notInHostTable.length > 0)
          ? el('details', { className: 'foot-details' }, [
            el('summary', {}, copy.notInHostTableDetails || PAGE_COPY.notInHostTableDetails),
            el('ul', { className: 'foot-details-list' },
              state.notInHostTable.map((name) => el('li', {}, name))),
            ])
          : null,
        el('div', { className: 'foot-actions' }, [
          // ★ 「全选」按钮（2026-12-04 task-109）。
          //   data-action 用的是 'reset'：**新的默认口径就是「全部常驻」**，
          //   所以「全选」落在同一个动作上（selectionFromConfig({}) = 全选）。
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
    ]),
    // ★ 口径说明（2026-12-05 task-40，用户明确要求写清楚，别让人猜这些数是哪来的）。
    //   ★★ 2026-12-08（t12，队长拍板 F2）：这一行说明**就留在固定条（panel-foot）之下** ——
    //     真实的 DOM 顺序是：面板头 → 工具列表（唯一滚动区）→ 固定条 → 这一行说明。
    //   ★ 为什么**不用**把固定条挪到最后：
    //     ① 面板自己占满可视高度、**外层不滚**（见 .dt-resident-host 那条 flex 链）
    //        ⇒ 固定条本来就贴在可视区底部，没有滚动就没有位移，sticky 不会盖住谁；
    //     ② 面板用的是 overflow: clip（不是 hidden）⇒ 它**不是**滚动容器
    //        ⇒ sticky 相对页面定位，不会相对面板定位。
    //   ★★ 2026-12-08（t40，用户拍板）：**这一行从正文里删了** ——
    //     内容收进「常驻覆盖」行右侧的 ⓘ 弹层（见上面那个按钮）⇒ 省一行空间。
    el('p', { className: 'summary-note summary-note-live' }, copy.summaryLiveNote),
  ]);

  return el('div', { className: 'wrap dt-resident' }, [
    // ★★ 2026-12-08（task-39，用户拍板）：**顶部那段标题与那个提示框都删了** ——
    //   页面一进来就是两个 tab；只服务于它们的 CSS 也一并删掉。
    // ★ 标签页（方案 A，2026-12-05 task-40）：点标签切换，**绝不左右并排**。
    //   面板只有 ~600px 宽 ⇒ 两块内容必须上下切换，不能并排。
    //   ★★ 2026-12-08（task-39）：tab **置顶锁定**（position: sticky）—— 滚动时不跟着滚走。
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
          // ★★ 2026-12-13（t47）：页签上的计数与页头药丸**同一个数、同一个口径**（工具，去重）。
          // ★ t65：待定时同样不报数。
          copy.tabToolsCount.replace('{n}', configPending ? copy.unknownValue : String(summary.residentTools))),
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
    // ★★ 2026-12-08（t39，用户看图后要求）：面板最底下那行滚动提示
    //   （「滚轮 / 拖动右侧滚动条可看更多 · 输入关键词自动筛选」）**整行删了** ——
    //   页面最底下就是「勾选状态是实时的…」那一行（面板的最后一个元素），紧贴面板下边缘。
    // ★★ 2026-12-08（t40，用户拍板）：口径说明的**小卡片**（点 ⓘ 才出现）。
    //   ★ position: fixed（不是 absolute）⇒ 不会被 .panel 的 overflow: clip 裁掉；
    //     坐标按触发器位置算（见组件里那两个 effect：先摆大概位置，挂载后量一次再翻转/夹紧）。
    //   ★ **没有**全屏遮罩 ⇒ 卡片不挡页面其它操作（点外面自己收起）。
    //   ★ 卡片挂在 wrap 的最后 ⇒ 不影响面板里任何布局（fixed 不占流）。
    summaryScopeOpen ? el('div', {
      className: 'summary-scope-pop',
      id: 'dt-summary-scope-pop',
      role: 'dialog',
      'aria-label': copy.summaryScopeTitle || PAGE_COPY.summaryScopeTitle,
      'data-summary-scope-pop': '1',
      style: {
        left: `${Math.round(Number(summaryScopePos?.left) || 0)}px`,
        top: `${Math.round(Number(summaryScopePos?.top) || 0)}px`,
      },
    }, [
      el('div', { className: 'summary-scope-pop-title' },
        copy.summaryScopeTitle || PAGE_COPY.summaryScopeTitle),
      el('p', { className: 'summary-scope-pop-body' }, scopeNoteText),
    ]) : null,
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
    if (key === 'style' && value && typeof value === 'object') {
      // ★ React 的 style 是**对象** ⇒ 这里翻译成 CSS 文本（预览页才认这个）。
      const css = Object.entries(value)
        .filter(([, v]) => v !== undefined && v !== null && v !== false && v !== '')
        .map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}:${v}`)
        .join(';');
      if (css) attrs.push(`style="${escapeHtml(css)}"`);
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

  // ── ① 宿主表单（**共用实现**：写完必须再走一次插件路由刷新那份数据）──────────
  const viaForm = await saveViaHostForm(ctx, { [CONFIG_KEY_HIDDEN]: next[CONFIG_KEY_HIDDEN] }, options);
  if (viaForm.ok) {
    return { ok: true, channel: 'config-form', reason: viaForm.reason };
  }
  if (viaForm.partial) {
    // ★★ t58 F2：表单写成功但路由没刷新 ⇒ **不许**报完全成功。
    return { ok: false, partial: true, channel: 'config-form', reason: viaForm.reason };
  }
  notes.push(`表单：${viaForm.reason}`);

  // ── ② 宿主侧插件路由（★ 浏览器唯一走得通的那条，task-59）──────────────────
  //   路由在**宿主进程**里跑，里面才调 configEditor.edit(entry, …)；
  //   浏览器半侧自己 ctx.get('configEditor') 永远拿不到（那是宿主进程里的服务）。
  const routed = await saveResidentConfigViaRoute(ctx, next, options);
  if (routed.ok) {
    return {
      ok: true,
      channel: 'plugin-route',
      reason: routed.reason,
      // ★ 2026-12-13（t35，**用户裁决**）：「当前不在表里」的提示往上带
      //   （**没有**「已剔除」那套语义 —— 配置一个字都没被删）。
      notInHostTableCount: routed.notInHostTableCount ?? 0,
      notInHostTable: routed.notInHostTable ?? [],
      notInHostTableChecked: routed.notInHostTableChecked !== false,
    };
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
  // ★ 2026-12-13（t35，**用户裁决**）：宿主那边**原样保存了**，只把
  //   「当前不在宿主工具表里」的几个名字**报出来**（已保留、加载后自动生效）。
  //   ⇒ 页面显示那一句提示；**不是**「已清理」（配置一个字都没被删）。
  const notInHostTableCount = Number.isInteger(body.notInHostTableCount) ? body.notInHostTableCount : 0;
  const notInHostTable = Array.isArray(body.notInHostTable) ? body.notInHostTable : [];
  return {
    ok: true,
    reason: `插件路由已接受（${route}）`,
    value: body.value ?? null,
    notInHostTableCount,
    notInHostTable,
    // ★ 这一轮**核对过没有**（读不到宿主工具表）⇒ 不显示那句提示
    //   （「没核对」≠「0 个」）。
    notInHostTableChecked: body.notInHostTableChecked !== false,
  };
}

/**
 * 把「新出现的工具默认」这个开关写进宿主配置 —— **走现有的保存通道，不新开一条路**。
 *
 * ★ 三条通道，与 saveResidentConfig **同一条路、同一个顺序**：
 *   ① 宿主表单（客户端路径）：ctx.configForms.get(ENTRY_ID).set('defaultNewToolResident', 值)
 *   ② 宿主侧插件路由（浏览器唯一走得通的那条）：**复用** saveResidentConfigViaRoute
 *      —— 还是那**同一个**路由（/dsh-tool-visibility/settings），**不是新开一条**。
 *   ③ 宿主编辑器（宿主侧路径）：ctx.get('configEditor').edit(...)
 *
 * ★ **不写本地退路**：本地那份 config.json 只存收起名单那一个键（LOCAL_CONFIG_KEYS），
 *   这一个键写不进去 —— 与其假装存成功，不如说清断在哪一环。
 *
 * ★ 失败时 reason 要写全（跟 saveResidentConfig 一个口径）：一眼能定位断在表单、路由还是编辑器。
 *
 * @param {object} ctx
 * @param {boolean} resident true = 之后新出现的工具默认常驻；false = 默认收起
 * @param {{ fetch?: Function, route?: string }} [options]
 * @returns {Promise<{ok: boolean, channel?: string, reason?: string}>}
 */
export async function saveNewToolResident(ctx, resident, options = {}) {
  const value = resident !== false;
  const key = CONFIG_KEY_NEW_TOOL_RESIDENT;
  const notes = [];

  // ── ① 宿主表单（**共用实现**：写完必须再走一次插件路由刷新那份数据）──────────
  //   ★★ t58 F1：以前这里表单 set 成功就直接 return，路由一次都不调 ⇒
  //     路由/快照那份数据还是旧值 ⇒ 重开看到旧开关 ⇒ 再保存把旧值写回磁盘。
  const viaForm = await saveViaHostForm(ctx, { [key]: value }, options);
  if (viaForm.ok) {
    return { ok: true, channel: 'config-form', reason: viaForm.reason };
  }
  if (viaForm.partial) {
    // ★★ t58 F2：表单写成功但路由没刷新 ⇒ **不许**报完全成功。
    return { ok: false, partial: true, channel: 'config-form', reason: viaForm.reason };
  }
  notes.push(`表单：${viaForm.reason}`);

  // ── ② 宿主侧插件路由（**现有那一条**，不是新开一条）──────────────────────
  const routed = await saveResidentConfigViaRoute(ctx, { [key]: value }, options);
  if (routed.ok) {
    return { ok: true, channel: 'plugin-route', reason: routed.reason };
  }
  notes.push(`插件路由：${routed.reason}`);

  // ── ③ 宿主编辑器（宿主侧路径）────────────────────────────────────────────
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
      await editor.edit(entry, (current) => ({ ...current, [key]: value }));
      return { ok: true, channel: 'config-editor', reason: '宿主编辑器已接受' };
    } catch (error) {
      notes.push(`编辑器：抛错 ${String(error?.message || error)}`);
    }
  }

  return { ok: false, channel: 'none', reason: notes.join('；') };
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
 * 画的是「工具箱 + 暖金勾」母题（2026-12-27 用户选定方案 9）：
 *   与仓库根 icon.svg 同一只箱子 —— 圆角箱体、上方提手、箱口横线、两颗铆钉、
 *   箱身中央一枚对勾；这里用单色线性版（currentColor）适配导航列的明暗主题。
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
      React.createElement('path', {
        key: 'toolbox-handle',
        d: 'M8.6 7.8V6.2C8.6 4.9 9.8 3.8 11.2 3.8H12.8C14.2 3.8 15.4 4.9 15.4 6.2V7.8',
      }),
      React.createElement('rect', {
        key: 'toolbox-case',
        x: 3.5, y: 7.8, width: 17, height: 12.8, rx: 3.4,
      }),
      React.createElement('path', { key: 'toolbox-seam', d: 'M3.8 11.6H20.2' }),
      React.createElement('path', {
        key: 'toolbox-check',
        d: 'M7.6 15.4L10.4 18.1L16.2 12.4',
      }),
      React.createElement('circle', { key: 'rivet-left', cx: 5.1, cy: 9.9, r: 0.8, fill: 'currentColor', stroke: 'none' }),
      React.createElement('circle', { key: 'rivet-right', cx: 18.9, cy: 9.9, r: 0.8, fill: 'currentColor', stroke: 'none' }),
    );
  };
}

/* ───────────────────── 语言：词条来自 locale/*.json，语言由宿主语言服务定 ───────────────────── */

/**
 * 当前语言（'zh' | 'en'）。
 *
 * ★ 宿主语言服务说了算（`ctx.locale.getLocale()` → `{ locale: 'zh-CN' }` 这类，
 *   与参考实现 dsh-autorestart 同口径 —— 用户在设置里选的语言 / 浏览器语言都由它决定）；
 *   服务不在 / 还没就绪 ⇒ 退回浏览器语言；都没有 ⇒ 'zh'（内置兜底那份是中文）。
 *
 * @param {object} [ctx] 客户端 ctx（只有 locale 会被读）
 * @returns {'zh'|'en'}
 */
export function resolveLanguageTag(ctx) {
  let raw = '';
  try {
    const service = ctx?.locale;
    if (service && typeof service.getLocale === 'function') {
      const snapshot = service.getLocale();
      if (snapshot && typeof snapshot.locale === 'string') raw = snapshot.locale;
    } else if (service && typeof service.locale === 'string') {
      raw = service.locale;
    }
  } catch {
    raw = '';
  }
  if (raw === '' && typeof navigator !== 'undefined' && navigator && typeof navigator.language === 'string') {
    raw = navigator.language;
  }
  if (raw === '') return 'zh';                 // 谁都不知道 ⇒ 内置默认（中文）
  return String(raw).toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

/**
 * 某个语言的词条表：以**中文那份**为底，逐键用该语言覆盖。
 *
 * ★ 缺键 / 空值一律退回中文那份 —— 一句人话胜过键名，更不会出现空白（降级安全）。
 *
 * @param {'zh'|'en'} language
 * @returns {Record<string,string>}
 */
export function copyForLanguage(language) {
  if (language !== 'en') return PAGE_COPY;
  const out = {};
  for (const key of Object.keys(PAGE_COPY)) {
    const value = PAGE_COPY_EN[key];
    out[key] = typeof value === 'string' && value !== '' ? value : PAGE_COPY[key];
  }
  return out;
}

/** 宿主语言服务给某个键的文本（拿不到 / 它返回键名本身 ⇒ 空串）。 */
function hostText(ctx, key) {
  try {
    const bound = ctx?.locale?.bind ? ctx.locale.bind(NS) : null;
    const value = bound ? bound(key) : undefined;
    if (typeof value === 'string' && value.trim() !== '' && value !== key) return value;
  } catch {
    // 语言服务没就绪 / 取词抛错 ⇒ 走内置兜底
  }
  return '';
}

/**
 * 页面这一帧要用的词条表：**语言由宿主语言服务定**（不再靠代码里二选一），
 * 每个键优先用宿主给的译文，宿主没有就退回内置那份（中文兜底）。
 *
 * @param {object} [ctx] 客户端 ctx
 * @returns {Record<string,string>}
 */
export function pageCopy(ctx) {
  const table = copyForLanguage(resolveLanguageTag(ctx));
  if (!ctx) return table;
  const out = {};
  for (const key of Object.keys(PAGE_COPY)) {
    out[key] = hostText(ctx, key) || table[key];
  }
  return out;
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
 * @param {unknown} [deps.snapshot] **可选**的调用次数种子（只给首屏骨架用；生产产物**不传** ——
 *   2026-12-10 t14 起统计与次数都从按天表现算，构建期不再把 usage-raw.json 烘进产物）
 * @param {any} [deps.React]
 * @returns {() => void} disposer
 */
export function registerSettingsSection(ctx, deps = {}) {
  const React = deps.React;
  // ★★ 2026-12-09（t2）：**不再在代码里二选一**（老写法 `deps.locale === 'en' ? … : PAGE_COPY`）——
  //   现在每次渲染都按**宿主语言服务**给的语言取词条（见 Component 里的 pageCopy(ctx)），
  //   语言服务在注册那一刻可能还没就绪，缓存住就会整个会话都拿不到词、切语言也不跟随。
  // 兜底行：宿主实时清单还没到手（或压根拿不到）时先渲染这 6 条 —— 页面不白屏。
  // ★ 2026-12-10（t14）：deps.snapshot 只剩「首屏骨架的调用次数」这一个用途
  //   （自检夹具会传；生产产物里没有 __DT_SNAPSHOT__ 了）。
  const fallbackRows = buildRows(deps.snapshot, undefined, deps.verdicts);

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

  // 取词：宿主 locale 优先，取不到就用内置词条（locale/*.json 那份）。
  // ★ 绝不返回空字符串、**也绝不返回键名**（用户会看到裸键名）——
  //   空的导航标题在设置页那一列里看起来就**像没有这一项**。
  // ★★ 2026-12-05（task-28）：bind **每次现取**，不缓存到闭包外 ——
  //   宿主契约写明「A thunk is re-read on every projection」：语言服务在注册那一刻
  //   可能还没就绪，缓存住就会整个会话都拿不到词（切语言也不跟随）。
  const t = (key) => {
    const value = pageCopy(ctx)[key];
    if (typeof value === 'string' && value !== '') return value;
    // 词条文件里没有这个键（拼错了 / 新键还没补）⇒ 给一个占位，绝不把键名露给用户。
    return '\u2014';
  };

  const Component = React
    ? function ResidentSection(props) {
      // ★★ 2026-12-09（t2）：词条**每帧从宿主语言服务取**（切语言即时跟随），
      //   宿主缺键 / 服务不可用 ⇒ 内置中文兜底（绝不出现裸键名或空白）。
      const copy = pageCopy(ctx);
      const [query, setQuery] = React.useState('');
      // ★★★ 2026-12-06（task-67）：页面显示的勾**由宿主那份权威配置算出来**。
      //   首帧还没有宿主那份 ⇒ 先用客户端表单快照兜底（页面不白屏），
      //   宿主那份到了就用它重算（见下面那个 useEffect）。
      const [selection, setSelection] = React.useState(
        () => residentSelection(null, props.config, pageResidentCtx()),
      );
      // ★★★ t65：**宿主配置读到了没有**。
      //   没有之前，行照样画（不白屏），但勾选框处于「待定」：不勾、灰掉、底部说清 ——
      //   因为这时候唯一能拿来兜底的 `props.config` 在 view 线上**没有 hiddenTools**，
      //   拿它算出来的「全都常驻」是**假**的（真机实测：先画成 40/0、252ms 后才翻正成 39/1）。
      //   ★ 同一页面内再次打开面板时模块槽位里已经有宿主那份 ⇒ 不会重复待定。
      const [configPending, setConfigPending] = React.useState(() => getHostResidentConfig() === null);
      // ★ 用户动过勾选之后，宿主那份配置到了也**不许**覆盖用户的编辑。
      const editedRef = React.useRef(false);
      const [status, setStatus] = React.useState('');
  // ★ 2026-12-13（t35，**用户裁决**）：保存成功后「当前不在宿主工具表里」的那几个名字
  //   —— 状态条只放**一句**提示（带个数），**名单**放进可展开详情（默认收起）。
  //   ⇒ 这里存的是**这次保存**返回的名单（不是配置里的名单）。
  const [notInHostTable, setNotInHostTable] = React.useState([]);
      const [saving, setSaving] = React.useState(false);
      const [statsDays, setStatsDays] = React.useState(5);
      // ★★ 2026-12-08（task-39，用户拍板）：统计页**永远展开** ⇒
      //   「展开 / 收起」这个状态与对应动作**整个删掉**。
      const [statsResult, setStatsResult] = React.useState(null);
      const [statsAttempted, setStatsAttempted] = React.useState(false);
      // ★★★ 2026-12-10（t14，用户拍板）：**统计只有一个数据源 = 按天表**。
      //   ⇒ 采集快照那几个状态（statsSnapshot / statsAggregate / statsAggregateDays）
      //     整个删掉 —— 它们服务的「汇总快照兜底分支」已经不存在（走不到）。
      // ★★ 宿主给的**按天表**（一次要 10 天，都在内存里）。
      //   ★ 它同时是两个东西的数据源：① 统计面板的数字 ② 工具列表每行的调用次数。
      const [toolUsageStats, setToolUsageStats] = React.useState(null);
      // ★★ 2026-12-08（task-24）：**扫描进度**（宿主正在全量重算时的那份）。
      const [statsScan, setStatsScan] = React.useState(null);
      // ★ 用户点了「知道了」⇒ 浮窗不再显示（**轮询照旧** —— 扫完仍然自动刷新数字）。
      const [statsScanDismissed, setStatsScanDismissed] = React.useState(false);
      // ★ 「点「统计」那一刻」那份按天明细的落盘时间戳 ——
      //   扫完时靠它判断数据有没有**真的**变（processed === total 只说明文件读完）。
      const scanStampRef = React.useRef(null);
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
      // ★★ 2026-12-07（task-35）：排行榜筛选（所有工具 / 当前生效工具）。
      //   ★ 默认「所有工具」＝ 现有视图不变（老用户看不出变化）。
      //   ★ **纯前端过滤** —— 切一下不请求服务端、不写配置。
      const [statsFilter, setStatsFilter] = React.useState(STATS_FILTER_ALL);
      // ★★ 2026-12-07（task-32）：「新出现的工具默认」这个开关的当前值。
      //   初值来自配置（宿主那份 / 客户端表单快照）—— **读不到就按 true（默认常驻）**。
      const [newToolResident, setNewToolResident] = React.useState(
        () => readNewToolResident({ config: props.config }),
      );
      // ★ 用户动过这个开关之后，宿主那份配置到了也**不许**覆盖用户的编辑。
      const newToolEditedRef = React.useRef(false);
      // ★★ 2026-12-08（t40，用户拍板）：**口径说明的小卡片**（点「常驻覆盖」行右侧的 ⓘ）。
      //   ★ 状态：开没开 + 卡片左上角坐标（fixed 定位 ⇒ 坐标是相对视口的像素）。
      //   ★ 声明位置**在 rows 之前** ⇒ 组件里最后一个 useState 仍然是 rows
      //     （scripts/verify-inventory.mjs 靠「最后一个 useState 就是 rows」取兜底行数）。
      const [summaryScopeOpen, setSummaryScopeOpen] = React.useState(false);
      const [summaryScopePos, setSummaryScopePos] = React.useState({ left: 0, top: 0 });
      // 包列表：先渲染兜底那 6 条，宿主实时清单到手后再换成完整列表。
      const [rows, setRows] = React.useState(() => fallbackRows);
      // ★★★ 2026-12-14（t1，用户拍板）：**顺序快照 = 整页一份**（state 持有，组件说了算）。
      //   规则（**别再改回去**，完整版见上面「显示顺序快照」那段注释）：
      //     ① 打开页面：**只读**上次落盘的那份（没有 ⇒ **默认顺序（按名字）**，
      //        **不计算、不落盘、不阻塞首屏**）；
      //     ② 点「统计」成功后重算并落盘；③ 点「保存」成功后重算并落盘；
      //     ④ 其它任何时机（切页签 / 勾选 / 数据刷新）**都不重算**。
      //   ★ null = 没有快照 ⇒ 这一帧**不重排**（原样渲染 = 默认顺序，按名字）——
      //     打开页面**不许**现算（用户原话：会拖慢打开）。
      const [displayOrder, setDisplayOrder] = React.useState(null);
      // ★ 保存闸状态（2026-12-05 task-33）：
      //   首帧显示的是**兜底 / 烘进去那份**名单，实时数据还没到 ⇒ 不许保存。
      //   ★ **每次渲染现算**，不另开一个 useState：闸读的是模块级的实时归属标记，
      //     实时数据一到就跟着 setRows 那次重渲染一起刷新（多一个 useState 只会
      //     让「最后一个 useState 是谁」这种假设变脆）。
      const saveGuard = liveOwnershipGuard(copy);
      // ★ 轮询那条路（扫描完成后自动刷新）跑在 useEffect 里 ⇒ 它闭包里的 rows/selection 可能是旧的。
      //   ⇒ 算顺序时从这一份「最新值」ref 取（每次渲染都更新）。
      const latestRef = React.useRef({ rows, selection, copy });
      latestRef.current = { rows, selection, copy };
      // ★★★ 2026-12-14（t6，用户拍板 F2）：「统计成功」的**收尾只有这一处**。
      //   两条分支共用它：
      //     ① 点「统计」⇒ 宿主此刻没在扫描 ⇒ 当场算出结果；
      //     ② 点「统计」时宿主正在扫描 ⇒ 浮窗扫完后**自动**把新数字刷出来（轮询那条路）。
      //   收尾做四件事：刷新数字 → 落盘统计结果 → **重算显示顺序** → 落盘顺序。
      //   ★ 以前第 ② 条路只做前两件 ⇒ 屏幕上的数字是新的、顺序还是旧的
      //     （下次打开读到的还是旧快照）⇒ 用户看到「数字与顺序对不上」。
      const commitStatsResult = (result) => {
        setStatsAttempted(true);
        setStatsResult(result);
        if (!result) return;
        // ★ 落盘：宿主把这次结果写进 <dataDir>/stats-snapshot.json ⇒
        //   重开页面能读回上次结果 + 统计时间（用户不必每次都重算）。
        //   ★ 存不上**不许**影响页面显示（结果已经在屏幕上了）⇒ 失败只当没存。
        void saveStatsResult({ ...result, statsGeneratedAt: new Date().toISOString() });
        // ★ 重算顺序并落盘（= 两个重算时机之一；另一个是「保存」）。
        //   ★ 算的是「页面此刻显示的那份组」：统计结果刚算出来 ⇒ 次数就用这次的结果
        //     （= effectiveToolCalls 那一份 ⇒ 显示与排序同源）。
        const latest = latestRef.current;
        const order = computePageDisplayOrder({
          rows: latest.rows,
          selection: latest.selection,
          statsResult: result,
          copy: latest.copy,
        });
        setDisplayOrder(order);
        void saveDisplayOrder(order);
      };

      // 向宿主要实时插件清单（异步）。拿到 → 换成完整列表；拿不到 → 保持兜底，页面不白屏。
      React.useEffect(() => {
        let alive = true;
        // ★★ 2026-12-07（task-34）：**先**向宿主要「此刻」那份统计快照 ——
        //   拿到的就用它（列表里的调用次数、统计面板都按它算）；
        //   拿不到就保持构建期烘进去那份（**兜底**，页面不白屏）。
        //   ★ 这一步**不许**拖慢名单的加载：统计拿不到也要照常把清单显示出来。
        void (async () => {
          // ★★★ 2026-12-14（t1，用户拍板）：打开页面时**只读**上次落盘的顺序快照。
          //   ★ 这一步与下面的取数**并行** ⇒ 绝不拖慢首屏；
          //   ★ 读不到（路由没注册 / 断网 / 形状不认识）⇒ 当「没有」，
          //     页面按**默认顺序（按名字）**显示 —— **不计算、不落盘**。
          const savedOrderPromise = fetchDisplayOrder();
          // ★ 这一步**不许**把名单的加载拖住：统计拿不到（路由没注册 / 断网）也要照常显示清单。
          let live = null;
          try {
            live = await fetchLiveStats();
          } catch {
            live = null;
          }
          if (!alive) return;
          // ★★ 2026-12-10（t14）：**按天表是唯一数据源** —— 先把它收下
          //   （统计面板的数字 + 工具列表每行的次数，都从它来）。
          const liveDaily = live && live.daily ? live.daily : null;
          if (liveDaily) setToolUsageStats(liveDaily);
          // ★ 上次统计结果（宿主落盘的那份）只在**按天表已经有数据**时才恢复：
          //   表还没扫出来就把上次那份旧结果摆上去，等于用旧数据冒充现在（用户不许）。
          if (live && live.stats && liveDaily && dailyTableCalls(liveDaily) > 0) {
            setStatsResult(live.stats);
            setStatsAttempted(true);
          }
          const next = await loadLiveRows(
            props.ctx || ctx,
            mergedFromDaily(liveDaily),
            deps.verdicts,
            {
              // ★★ t52：归属表一到就**先画**（首屏不等插件清单 ⇒ 不空白）。
              onOwnership: (firstRows) => {
                if (alive && firstRows) setRows(firstRows);
              },
            },
          );
          if (!alive) return;
          if (next) setRows(next);
          // ★★★ 2026-12-06（task-67）：宿主那份权威配置到了 ⇒ 页面显示的勾**由它算出来**
          //   （不再拿客户端表单快照当真相 —— 那份可能已经过期，
          //     于是「取消勾选保存后重开又显示成勾上」）。
          //   ★ 用户已经动过勾选的话，不许覆盖用户的编辑。
          const host = getHostResidentConfig();
          // ★ ctx = 页面这一轮知道的**工具全表**（宿主给的「可被收」名单 + 运行时归属）
          //   ⇒ 老配置换算时与宿主算出来的收起名单是**同一份**（否则两边各说各话）。
          // ★ t65：宿主那份到了 ⇒ 勾选值的来源终于可信，解除「待定」。
          //   （放在 `host &&` 外面：哪怕用户已经动过勾选，也不该继续显示待定态。）
          if (host) setConfigPending(false);
          if (host && !editedRef.current) {
            setSelection(residentSelection(host, props.config, pageResidentCtx()));
          }
          // ★★ 2026-12-07（task-32）：「新出现的工具默认」开关的值也跟着宿主那份走
          //   —— 但**用户动过就不许覆盖**（动过就是用户说了算）。
          if (host && !newToolEditedRef.current) {
            setNewToolResident(readNewToolResident({ config: host }));
          }
          // ★ 落盘那份顺序快照：有 ⇒ **就用它**（打开页面**只读**，不重算）。
          //   ★ 没有 ⇒ **默认顺序（按名字）** —— **不计算、不落盘**：
          //     排序的依据是**统计数据**；插件首次安装时还没点过「统计」，数据是 0
          //     （且默认全部常驻）⇒ **没有数据就没有「重算」这回事**，按名字排即可。
          let savedOrder = null;
          try {
            savedOrder = await savedOrderPromise;
          } catch {
            savedOrder = null;
          }
          if (!alive) return;
          if (savedOrder) setDisplayOrder(savedOrder);
        })().catch(() => {
          // ★ 这一段挂了也不许连累页面（清单的兜底行还在，页面不白屏）。
          //   ★ 顺序快照读不到就**没有快照** ⇒ 默认顺序（按名字）—— 不重算、不落盘。
        });
        return () => { alive = false; };
      }, []);

      // ★★ 2026-12-08（t40，用户拍板）：**口径说明的小卡片**（点「常驻覆盖」行右侧的 ⓘ）。
      //   ★ 卡片打开时：**Esc 收起** + **点卡片外面收起**（点图标再点一次 ⇒ 由 toggle 动作处理）。
      //   ★ **没有**全屏遮罩 ⇒ 卡片不挡页面其它操作。
      React.useEffect(() => {
        if (!summaryScopeOpen) return undefined;
        const onKeyDown = (event) => {
          if (event && event.key === 'Escape') setSummaryScopeOpen(false);
        };
        const onPointerDown = (event) => {
          const node = event && event.target;
          if (!node || typeof node.closest !== 'function') return;
          if (node.closest('[data-action="summary-scope-toggle"]')) return;  // 再点图标 ⇒ 交给 toggle
          if (node.closest('[data-summary-scope-pop]')) return;             // 点卡片内部 ⇒ 不关
          setSummaryScopeOpen(false);
        };
        document.addEventListener('keydown', onKeyDown);
        document.addEventListener('mousedown', onPointerDown);
        return () => {
          document.removeEventListener('keydown', onKeyDown);
          document.removeEventListener('mousedown', onPointerDown);
        };
      }, [summaryScopeOpen]);

      // ★ 卡片挂上之后**量一次真实尺寸**：下面放不下就**向上翻**，右边放不下就**向内挪**，
      //   最后夹进窗口里（不许超出视口，也不许被面板边缘裁掉）。
      React.useEffect(() => {
        if (!summaryScopeOpen) return undefined;
        const card = document.getElementById('dt-summary-scope-pop');
        const trigger = document.getElementById('dt-summary-scope-info');
        if (!card || !trigger) return undefined;
        const box = card.getBoundingClientRect();
        const anchor = trigger.getBoundingClientRect();
        const gap = 8;
        const vw = window.innerWidth || 0;
        const vh = window.innerHeight || 0;
        let top = box.top;
        if (vh && box.bottom > vh - gap) top = anchor.top - box.height - gap;   // 向上翻
        let left = box.left;
        if (vw && box.right > vw - gap) left = vw - box.width - gap;            // 向内挪
        if (left < gap) left = gap;
        if (top < gap) top = gap;
        if (Math.round(left) !== Math.round(box.left) || Math.round(top) !== Math.round(box.top)) {
          setSummaryScopePos({ left, top });
        }
        return undefined;
      }, [summaryScopeOpen]);

      // ★★ 2026-12-08（task-24）：**扫描进度轮询** ——
      //   每秒问一次宿主「扫到哪儿了」⇒ 浮窗上的剩余秒数跟着走；
      //   扫完 ⇒ 浮窗自动消失 + **自动**重新拉一次统计（用户不用再点「统计」）。
      //   ★ 关掉浮窗（「知道了」）**不**停这个轮询 —— 那是「不看」，不是「取消」。
      const scanRunning = !!(statsScan && statsScan.inProgress);
      React.useEffect(() => {
        if (!scanRunning) return undefined;
        let alive = true;
        const timer = setInterval(() => {
          void (async () => {
            let live = null;
            try {
              live = await fetchLiveStats();
            } catch {
              live = null;
            }
            if (!alive) return;
            const scan = live ? normalizeLiveScan(live.scan) : null;
            const outcome = statsScanPollOutcome(scan, {
              lastStamp: scanStampRef.current,
              stamp: toolUsageStatsStamp(live && live.daily),
            });
            if (outcome.action === 'wait') {
              setStatsScan(outcome.scan);
              return;
            }
            // ★ 扫完了 ⇒ 浮窗消失。
            setStatsScan(null);
            setStatsScanDismissed(false);
            // ★ 上一次扫描**中断**（processed < total）⇒ 说清楚，不许显示成 100%。
            if (outcome.interrupted) {
              setStatus(copy.statsScanInterrupted || PAGE_COPY.statsScanInterrupted);
            }
            // ★ 落盘时间戳没变 ⇒ 数据没变 ⇒ 不重算（别拿旧结果覆盖用户看到的）。
            if (!outcome.refresh) return;
            // ★ 扫完了 ⇒ **自动**把新数字刷出来（用户不用再点一次）。
            const daily = (live && live.daily) || toolUsageStats;
            if (live && live.daily) setToolUsageStats(live.daily);
            const result = computeStats(daily, statsDays);
            // ★★★ 2026-12-14（t6，F2）：走**同一个收尾** ⇒ 数字刷新了，顺序也重算并落盘
            //   （以前这条路只刷数字 ⇒ 顺序停在旧快照上）。
            commitStatsResult(result);
          })();
        }, STATS_SCAN_POLL_MS);
        return () => { alive = false; clearInterval(timer); };
      }, [scanRunning, statsDays]);

      const handlers = {
        search: (event) => setQuery(event.target.value),
        'stats-days': (event) => {
          const next = Number(event.target.value) || 5;
          // ★★★ 2026-12-10（用户拍板，报障单 D-20261210-8854）：**改下拉框只记住天数** ——
          //   不计算、不落盘、不刷新任何数字。必须**点「统计」**才真的统计。
          //   ★ 以前这里就地重算 + 更新结果 + 落盘（父提交里就有）——
          //     换天数立刻重算并落盘 ⇒ 「统计」按钮对「改天数」这件事形同虚设（用户报的「按钮被改废」）。
          //   ★ 页面此刻显示的数字/时间保持上一次点「统计」那一刻的结果，直到再点一次。
          //   ★ 这一段里**不许**再出现「重算 / 落盘」三个字：自检 ⑩.4/⑩.5/⑩.7 就钉这一段。
          setStatsDays(next);
        },
        'stats-expand-all': () => setStatsAllOpen((prev) => !prev),
        // ★ 2026-12-07（task-35）：排行榜筛选 —— 只改这一屏显示什么。
        //   ★ **不写配置、不请求服务端**（纯前端过滤）。
        'stats-filter': (event) => {
          const node = event?.currentTarget || event?.target;
          const raw = node?.getAttribute?.('data-value') ?? '';
          setStatsFilter(raw === STATS_FILTER_ACTIVE ? STATS_FILTER_ACTIVE : STATS_FILTER_ALL);
        },
        // ★ 标签切换（方案 A）：点哪个下面显示哪一块，另一块整个收起。
        tab: (event) => {
          const node = event.target && event.target.closest
            ? event.target.closest('[data-pane]')
            : null;
          const pane = node ? node.getAttribute('data-pane') : null;
          if (pane !== 'stats' && pane !== 'tools') return;
          // ★★ 2026-12-14（t1，用户拍板）：**切页签不重算顺序**（快照 = 整页一份）。
          //   以前这里切回「常驻勾选」会按当前勾选重排一次 ⇒ 顺序在切页签时偷偷变。
          //   ⇒ 那条路整个删掉了（这里只切页签，一个字都不重算）。
          setActiveTab(pane);
          // ★ 2026-12-08（task-39）：统计页**永远展开** ⇒ 不再需要「切过去自动展开」这一句。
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
        // ★★ 2026-12-08（用户拍板改口径）：「新出现的工具默认」开关 —— **点了不存**。
        //   和勾选一样，等「保存」按钮一起写（见下面 save: handler 里那一段）。
        //   以前是点一下就写配置；用户要求统一成「保存才生效」，别再改回去。
        'new-tool-default': (event) => {
          const target = event.target;
          const raw = target?.getAttribute?.('data-value') ?? target?.value ?? '';
          const resident = String(raw) !== 'hidden';
          newToolEditedRef.current = true;
          setNewToolResident(resident);
          // ★ 2026-12-08（用户拍板）：**点了不存** —— 和勾选一样，等「保存」一起写进去。
          //   以前是点一下就写配置，用户要求统一成「保存才生效」。
          setStatus(copy.newToolUnsaved || '已改，点「保存」才生效。');
        },
        'stats-run': () => {
          // ★★ 2026-12-08（task-24）：**先问一句宿主那边是不是正在全量重算**。
          //   在跑 ⇒ 弹浮窗（「还剩约 N 秒」）+ 等它跑完**自动**把新数字刷出来；
          //   不在跑 ⇒ 老行为（就地算 + 落盘）。
          void (async () => {
            let live = null;
            try {
              live = await fetchLiveStats();
            } catch {
              live = null;
            }
            const scan = live ? normalizeLiveScan(live.scan) : null;
            if (scan && scan.inProgress) {
              // ★ 记下「点这一刻」那份落盘时间戳 —— 扫完时靠它判断数据有没有真的变。
              scanStampRef.current = toolUsageStatsStamp(live && live.daily);
              setStatsScan(scan);
              setStatsScanDismissed(false);
              return;
            }
            // ★★★ 2026-12-10（t14）：只读**按天表** —— 点「统计」**不触发扫描**，
            //   也不退回任何旧数据（表空就返回 null，页面如实说「还没扫到数据」）。
            const daily = (live && live.daily) || toolUsageStats;
            const result = computeStats(daily, statsDays);
            // ★★★ 2026-12-14（t1 用户拍板 / t6 F2）：点「统计」**成功后** ⇒ 重算顺序并**落盘**。
            //   ★ 这是**两个**重算时机之一（另一个是「保存」）——
            //     切页签 / 勾选 / 数据刷新**都不许**重算（快照 = 整页一份）。
            //   ★ 收尾只有一处（commitStatsResult）⇒ 扫描那条路也走同一段逻辑。
            commitStatsResult(result);
          })();
        },
        // ★ 2026-12-08（task-24）：关掉浮窗**只是不看它** ——
        //   轮询照旧（扫完仍然自动刷新数字），页面其它操作一点不受影响。
        'stats-scan-dismiss': () => setStatsScanDismissed(true),
        // ★★ 2026-12-08（t40）：口径说明小卡片的开合。
        //   ★ 再点一次图标 ⇒ 收起（外头那个 effect 放行图标上的点击，交给这里处理）。
        //   ★ 第一次点 ⇒ 先按触发器的位置摆一个大概坐标（挂载后再量一次、翻转、夹紧）。
        'summary-scope-toggle': (event) => {
          const node = (event && (event.currentTarget || event.target)) || null;
          const rect = node && typeof node.getBoundingClientRect === 'function'
            ? node.getBoundingClientRect()
            : null;
          if (!summaryScopeOpen) {
            const width = 320;                       // 卡片宽度的大致值（挂载后会量真值）
            const left = rect ? rect.right - width : 16;
            const top = rect ? rect.bottom + 8 : 16;
            setSummaryScopePos({ left: Math.max(8, left), top: Math.max(8, top) });
          }
          setSummaryScopeOpen(!summaryScopeOpen);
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
          //   ★ 2026-12-08（task-39）：「恢复默认」按钮已删，只剩「全选」按钮 ——
          //     但**动作名仍然叫 'reset'**（预览页的交互脚本只认这个动作名）。
          //   「全选」按钮复用同一个动作（见 buildViewModel 里的说明）。
          editedRef.current = true;
          setSelection(selectionFromConfig({}));
          setStatus(copy.selectAllDone || PAGE_COPY.selectAllDone);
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
          // ★ 2026-12-08（用户拍板）：**新工具默认跟着「保存」一起写**（改过才写）。
          //   以前它是点了就存、勾选要按保存 ⇒ 两套生效方式，用户要求统一。
          if (newToolEditedRef.current) {
            const newToolResult = await saveNewToolResident(props.ctx || ctx, newToolResident, { copy });
            if (!newToolResult.ok) {
              setSaving(false);
              // ★★ t58 F2：**部分成功**（宿主表单写了、插件路由没刷新）**不许**显示成
              //   「已保存」—— 用「部分成功」那句，把原因原样带上。
              const prefix = newToolResult.partial
                ? (copy.savePartial || PAGE_COPY.savePartial)
                : copy.saveFailed;
              setStatus(`${prefix}${newToolResult.reason ? ` (${newToolResult.reason})` : ''}`);
              return;
            }
            newToolEditedRef.current = false;
          }
          const result = await saveResidentConfigGuarded(props.ctx, selection, { copy });
          setSaving(false);
          // ★ 名单存进组件状态（详情里展开才列；默认收起）。
          setNotInHostTable(Array.isArray(result.notInHostTable) ? result.notInHostTable : []);
          // ★ 2026-12-13（t35，**用户裁决**）：宿主那边**原样保存了**，只提示
          //   「以下 N 个名字当前不在宿主工具表里（已保留；对应插件加载后自动生效）」。
          //   ★ 这是**状态**不是错误（配置一个字都没被删）⇒ 不写成「已清理」。
          //   ★ N 会随宿主此刻的工具表变化（不同插件组合下不同）——那是状态。
          const notInTableNote = result.notInHostTableChecked !== false
            && result.notInHostTableCount > 0
            ? ` ${String(copy.notInHostTableNote || PAGE_COPY.notInHostTableNote)
              .replace('{n}', String(result.notInHostTableCount))}`
            : '';
          setStatus(result.ok
            // 走本地退路时要说清「什么时候生效」：本地文件是插件装载时读的。
            // 其余通道也要**点名走的哪条**（宿主表单 / 插件路由 / 宿主编辑器）——
            // 不知道走的哪条就只能猜（task-59）。
            ? `${result.channel === 'local-config' ? copy.savedLocal : copy.saved}`
              + `${result.reason ? ` (${result.reason})` : ''}`
              + notInTableNote
            : (result.channel === 'guard'
              // 被保存闸拦下的：说清「为什么不给存」，别套「本部署没有接受这些值」。
              ? result.reason
              // ★★ t58 F2：部分成功（宿主表单写了、插件路由没刷新）⇒ 显示「部分成功」，
              //   **不许**显示成「已保存」。
              : `${result.partial ? (copy.savePartial || PAGE_COPY.savePartial) : copy.saveFailed}`
                + `${result.reason ? ` (${result.reason})` : ''}`));
          // ★★★ 2026-12-14（t1，用户拍板）：点「保存」**成功后** ⇒ 重算顺序并**落盘**。
          //   ★ 这是**两个**重算时机之一（另一个是「统计」）——
          //     切页签 / 勾选 / 数据刷新**都不许**重算（快照 = 整页一份）。
          //   ★ 存不上**不许**影响页面显示（配置已经存进去了）⇒ 失败只当没存。
          if (result.ok) {
            const order = computePageDisplayOrder({ rows, selection, statsResult, copy });
            setDisplayOrder(order);
            void saveDisplayOrder(order);
          }
        },
      };

      const vm = buildViewModel({
        rows, selection, query, copy, status, saving,
        // ★ t65：宿主配置还没读到 ⇒ 行照画，但勾选框「待定」（不勾、灰掉、底部说清）。
        configPending,
        // ★ t35：给视图模型带「本次保存提示的名字名单」（详情里列，默认收起）。
        notInHostTable,
        statsDays, statsResult, statsAttempted,
        // ★★★ 2026-12-14（t1，用户拍板）：**顺序快照 = 整页一份**，由组件持有。
        //   ★ 这里只**用**它（不在这儿算）—— 算的时机只有两个按钮（见上面那两处）。
        displayOrder,
        // ★★ 2026-12-08（t40）：口径说明小卡片的状态（开没开 + fixed 坐标）。
        summaryScopeOpen, summaryScopePos,
        saveGuard,
        activeTab, quickPick, quickPickNote, expandedGroupIds, statsAllOpen,
        // ★ 排行榜筛选档（task-35）：'all'（默认）/ 'active'。
        statsFilter,
        // ★★ 2026-12-08（task-24）：扫描进度（浮窗用）。
        //   用户点了「知道了」⇒ 这里传 null ⇒ 浮窗不画（**轮询照旧**）。
        statsScan: scanRunning && !statsScanDismissed ? statsScan : null,
        // ★★ 2026-12-08（task-37）：按天明细（有它 ⇒ 下拉框可用 + 按今天往前数 N 天算）。
        toolUsageStats,
        // ★★ 2026-12-07（task-32）：开关的当前值 + 判定层给的「可能改过名」清单。
        //   ★ ambiguous 没传（undefined）⇒ 当成空 ⇒ 标记与说明**一个字都不显示**。
        newToolResident,
        ambiguous: props.ambiguous,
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
        copy: pageCopy(ctx),
        // ★★ 2026-12-07（task-32）：判定层给的「可能改过名」清单 —— **传进来就用，没传就当空**。
        ambiguous: getHostAmbiguousNames(),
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
 * @param {Record<string,string>} [deps.verdicts] 包判定表（构建时烘进来的那份）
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
/* ★★★ 2026-12-08（task-39，用户拍板）：**整页占满可视高度** ——
 *   外部容器**不再出现滚动条**，**只有工具列表 .list-scroll 自己滚**。
 *   做法：整条链（宿主根 → .wrap → .dt-pane → .panel → .list-scroll）都是 flex 列，
 *   各层写 flex: 1 与 min-height: 0 ⇒ 高度由**可用空间**决定，不由内容决定。
 *   ⚠ min-height: 0 是关键：不写它，flex 项的最小高度是内容高度
 *   ⇒ 列表把页面撑开 ⇒ 外面又滚起来（等于白改）。
 */
.dt-resident-host {
  display: flex; flex-direction: column;
  height: 100%; min-height: 0; overflow: hidden;
}
.dt-resident-host > .wrap {
  flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column;
}
/* ★ 真页面里列表**不再有 520px 的上限** —— 高度由上面的 flex 链分配。 */
.dt-resident-host .list-scroll { max-height: none; }
.dt-resident {
  --bg: oklch(0.985 0.002 260); --fg: oklch(0.18 0.01 260); --card: oklch(1 0 0);
  --border: oklch(0.92 0.005 260); --muted: oklch(0.96 0.004 260);
  --muted-fg: oklch(0.55 0.01 260); --primary: oklch(0.55 0.18 265);
  --primary-fg: oklch(0.99 0 0); --radius: 0.75rem;
  font-family: "Inter", -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  color: var(--fg); line-height: 1.6;
}
/* ★★★ 2026-12-08（task-39，用户拍板）：**顶部那段标题与那个提示框整段不渲染了**
   ⇒ 只服务于它们的那几条 CSS **全部删掉**。页面一进来就是两个 tab。 */
.dt-resident .panel {
  background: var(--card); border: 1px solid var(--border); border-radius: var(--radius);
  overflow: hidden; box-shadow: 0 1px 2px oklch(0 0 0 / 0.04), 0 4px 16px oklch(0 0 0 / 0.04);
  margin-bottom: 1.25rem;
  /* ★ 2026-12-08（task-39）：整条链都是 flex 列（见下面 .dt-resident-host 那段）
     ⇒ 高度由**可用空间**决定，不由内容决定（列表区才有地方滚）。 */
  flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column;
}
/* ★ sticky 的底部条要贴着**页面**底 ⇒ .panel 不能是滚动容器 ——
   overflow: hidden 会把它变成滚动容器（sticky 就贴到它自己身上，不贴页面）。
   ⇒ 换成 overflow: clip（**不**产生滚动容器，但照样按圆角裁剪）。 */
@supports (overflow: clip) {
  .dt-resident .panel { overflow: clip; }
}
.dt-resident .panel-head { padding: 1.1rem 1.1rem 0.9rem; border-bottom: 1px solid var(--border); flex: none; }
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
  /* ★ 2026-12-08（task-39）：它现在住在 panel-foot 里 ⇒ 不再自带底色与上边框，
     上下留白也收窄（跟「新出现工具默认」那一行之间不再有一指宽的空隙）。 */
  display: flex; gap: 1rem; align-items: center; padding: 0.1rem 0;
  background: transparent; border-top: 0;
  font-size: 0.78rem; flex-wrap: wrap; justify-content: flex-start;
}
.dt-resident .summary-num { font-weight: 700; color: var(--primary); }
.dt-resident .list-scroll {
  /* ★ 2026-12-08（task-39）：**只有这一个滚动区** ——
     高度由外层 flex 分配（flex: 1 + min-height: 0），不再自己定死高度。 */
  flex: 1 1 auto; min-height: 0;
  max-height: 520px; overflow-y: auto; overscroll-behavior: contain;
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
  /* ★ 2026-12-08（task-39，用户拍板）：底部整块（统计条 / 新出现工具默认 / 提示 / 两个按钮）
     **固定在底部**；各行之间的留白**明显收窄**
     （原来：0.75rem 的行距 + 0.7rem 的上边距 ⇒ 现在：0.3rem）。 */
  padding: 0.5rem 1.1rem; border-top: 1px solid var(--border); background: var(--muted);
  display: flex; flex-direction: column; gap: 0.3rem; align-items: stretch;
  position: sticky; bottom: 0; z-index: 4; flex: none;
}
.dt-resident .foot-row {
  display: flex; align-items: center; justify-content: space-between; gap: 0.6rem; flex-wrap: wrap;
}
.dt-resident .foot-hint { font-size: 0.76rem; color: var(--muted-fg); }
/* ★ 2026-12-13（t35）：「当前不在宿主工具表里」的名字清单放在**可展开详情**里
   （默认收起）⇒ 状态条不会被几十个名字撑开。 */
.dt-resident .foot-details { margin-left: 8px; font-size: 0.72rem; color: var(--muted-fg); }
.dt-resident .foot-details > summary { cursor: pointer; }
.dt-resident .foot-details-list { margin: 4px 0 0; padding-left: 16px; max-height: 160px; overflow: auto; }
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
/* ★ 2026-12-08（t39，用户看图后要求）：那行滚动提示的 CSS 也删了（.dt-foot）。 */

/* ★★ 2026-12-08（t40，用户拍板）：口径说明的 **ⓘ 图标 + 小卡片**。
   ★ 图标是**真 button** ⇒ Tab 能聚焦、Enter/空格能开合（不用自己写键盘处理）；
     鼠标移上去是手型（cursor: pointer）+ 一点轻微高亮。
   ★ 不用原生 title（既慢又不可聚焦）⇒ 靠 aria-label 报读。
   ★ 图标在这一行最右侧（margin-left: auto 把它推到行尾）。 */
.dt-resident .summary-scope-info {
  margin-left: auto; flex: none;
  display: inline-flex; align-items: center; justify-content: center;
  width: 1.15rem; height: 1.15rem; padding: 0;
  border: 1px solid transparent; border-radius: 50%;
  background: transparent; color: var(--muted-fg);
  cursor: pointer;
  transition: background 120ms ease-out, color 120ms ease-out;
}
.dt-resident .summary-scope-info:hover { background: oklch(0.97 0.02 265); color: var(--fg); }
.dt-resident .summary-scope-info:focus-visible { outline: 2px solid var(--primary); outline-offset: 1px; }
/* ★ 图标本体 = 一个圆圈里的字母 i（用页面自己的字体画 ⇒ 不靠 emoji，跨平台一致）。 */
.dt-resident .summary-scope-info-glyph {
  display: inline-flex; align-items: center; justify-content: center;
  width: 0.92rem; height: 0.92rem; border: 1px solid currentColor; border-radius: 50%;
  font-size: 0.6rem; font-weight: 700; line-height: 1; font-style: normal;
}
/* ★ 小卡片：白底、细边、圆角；**position: fixed**（不是 absolute ——
   absolute 会被 .panel 的 overflow: clip 裁掉）；坐标按触发器位置算。
   ★ **没有**全屏遮罩 ⇒ 卡片不挡页面其它操作（点外面自己收起）。 */
.dt-resident .summary-scope-pop {
  position: fixed; z-index: 60;
  width: max-content; max-width: min(20rem, calc(100vw - 2rem));
  background: var(--card); color: var(--fg);
  border: 1px solid var(--border); border-radius: 0.5rem;
  box-shadow: 0 6px 24px oklch(0 0 0 / 0.16);
  padding: 0.6rem 0.75rem;
  font-size: 0.76rem; line-height: 1.55;
  animation: dt-scope-pop-in 120ms ease-out;
}
@keyframes dt-scope-pop-in {
  from { opacity: 0; transform: translateY(-2px); }
  to { opacity: 1; transform: none; }
}
.dt-resident .summary-scope-pop-title { font-weight: 650; margin-bottom: 0.2rem; }
.dt-resident .summary-scope-pop-body { margin: 0; color: var(--muted-fg); }

/* ★ 口径说明（2026-12-05 task-40）：这些数是哪来的，必须写在页面上。
   ★★ 2026-12-08（t39，用户看图后要求）：这两行说明**收紧** ——
   · 行间距 0.35rem → 0.15rem（说明文字不再堆在一起）；
   · 最后一行（「勾选状态是实时的…」）下外边距 0，紧贴面板下边缘。
   ★ 颜色不动（.summary-note-live 的橙色强调保留）。 */
.dt-resident .summary-note { font-size: 0.72rem; color: var(--muted-fg); line-height: 1.5; margin: 0.15rem 1.1rem 0; }
/* ★ 面板里的**最后一行**：下外边距 0（不许靠给容器加高来假装贴底）。
   ★ 用 padding-bottom 留一点点底距 —— 文字贴着边框会糊成一片，但**不许**加空白元素。 */
.dt-resident .panel > .summary-note:last-child {
  margin-bottom: 0; padding-bottom: 0.5rem;
}
.dt-resident .summary-note-live { color: oklch(0.45 0.12 75); }
/* ★ 2026-12-07（task-35）：快照说明那行缩到比正文小一号。
   ★ **位置不动**（用户没确认挪位置）—— 只改字号。
   ★ 字号用 rem（跟本页其它规则同一套刻度），不写死 px；
     0.68rem 是本页**已经在用**的那一档小字（.section-label / 包说明行）。 */
.dt-resident .stats-scope-note {
  margin: 0.55rem 1.1rem 0; font-size: 0.68rem; flex: none;
}
/* ★ 2026-12-10（t14）：.stats-aggregate-hint 的规则删了 ——
   它只服务「汇总快照 ⇒ 按天筛不了」那行提示，那条数据路径与那个分支都不存在了。 */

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
/* ★ 2026-12-08（task-39）：统计面板**标题那一行整个删了**（连展开/收起按钮与三角一起）
   —— 统计页**永远展开**。
   「上次统计：N 天…」现在住在「统计」按钮右侧（.stats-summary）。 */
.dt-resident .stats-summary {
  font-size: 0.76rem; color: var(--muted-fg); flex: 1 1 12rem; min-width: 0;
}
.dt-resident .stats-controls {
  display: flex; align-items: center; gap: 0.5rem; padding: 0.7rem 1.1rem;
  border-bottom: 1px solid var(--border); background: oklch(0.97 0.02 265); flex-wrap: wrap;
  flex: none;
}
.dt-resident .stats-days-label { font-size: 0.78rem; color: var(--muted-fg); }
.dt-resident .stats-days {
  padding: 0.35rem 0.5rem; border-radius: 0.4rem; border: 1px solid var(--border);
  background: var(--card); color: var(--fg); font-size: 0.82rem;
}
.dt-resident .stats-body {
  padding: 0.9rem 1.1rem;
  /* ★ 2026-12-08（task-39）：统计页**永远展开**（没有 [hidden] 了）；
     内容比容器高时**它自己**滚（外层不滚）。 */
  flex: 1 1 auto; min-height: 0; overflow-y: auto;
}
/* ★ 2026-12-08（t39 + t12）：统计页**备注位上只有一条** .stats-note（就是那一句口径说明）——
   别的提示一律走 .stats-hint（那不是备注）。
   ★ t12（F1）：没有按天明细时**那条备注整个不画**（下拉框是停用的，那句承诺不成立）。 */
.dt-resident .stats-note { font-size: 0.75rem; color: var(--muted-fg); }
/* ★ 2026-12-08（t39，队长拍板 O2）：.stats-hint 原来跟 .stats-note 差不多大，
   用户在页面上还是看到 2~3 行灰字 ⇒ **压到明显更小 + 更浅的灰**，
   让「备注」在视觉上真的只有一行（.stats-note 0.75rem ⇒ .stats-hint 0.64rem）。 */
.dt-resident .stats-hint { font-size: 0.64rem; color: oklch(0.62 0.008 260); margin: 0 0 0.6rem; }
.dt-resident .stats-metrics { display: flex; gap: 1.2rem; flex-wrap: wrap; margin-bottom: 0.7rem; }
.dt-resident .stats-metric { display: flex; flex-direction: column; gap: 0.1rem; }
.dt-resident .stats-metric-label { font-size: 0.7rem; color: var(--muted-fg); }
.dt-resident .stats-metric-value { font-size: 1.05rem; font-weight: 700; color: var(--primary); }
.dt-resident .stats-table-wrap { max-height: 52vh; overflow-y: auto; overscroll-behavior: contain; }
.dt-resident .stats-table-wrap-all { max-height: none; overflow-y: visible; }
.dt-resident .stats-table-foot { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; margin-top: 0.45rem; }
.dt-resident .stats-table-foot .stats-hint { margin: 0; flex: 1 1 12rem; }
.dt-resident .stats-table { width: 100%; border-collapse: collapse; font-size: 0.78rem; }
.dt-resident .stats-table th, .dt-resident .stats-table td {
  padding: 0.35rem 0.5rem; border-bottom: 1px solid var(--border); text-align: left;
}
.dt-resident .stats-table th { color: var(--muted-fg); font-weight: 600; position: sticky; top: 0; background: var(--card); }
.dt-resident .stats-table td.num, .dt-resident .stats-table th.num { text-align: right; font-variant-numeric: tabular-nums; }
/* ★ 2026-12-07（task-35）：排行榜标题那一行 —— 左边是标题，右边是**筛选按钮组**。
   ★ 字号一律 rem（跟本页同一套刻度），不写死 px。 */
.dt-resident .stats-top-head { display: flex; align-items: center; justify-content: space-between; gap: 0.6rem; }
.dt-resident .stats-top-title { white-space: nowrap; }
.dt-resident .stats-filter { display: inline-flex; gap: 0.2rem; flex-shrink: 0; }
.dt-resident .stats-filter-btn {
  appearance: none; border: 1px solid var(--border); background: var(--muted); color: var(--muted-fg);
  border-radius: 999px; padding: 0.08rem 0.5rem; font-size: 0.68rem; font-weight: 500;
  line-height: 1.5; cursor: pointer; white-space: nowrap;
}
.dt-resident .stats-filter-btn:hover { color: var(--fg); }
.dt-resident .stats-filter-btn.is-active {
  background: var(--primary); border-color: var(--primary); color: var(--primary-fg); font-weight: 600;
}
.dt-resident .stats-filter-note { margin: 0.35rem 0 0; }
/* ★ 2026-12-08（task-24）：**扫描进行中的页内浮窗** ——
   ★ 是**浮层**（fixed + 右下角），**不是**遮罩弹窗：
     不铺满全屏、没有遮罩层 ⇒ 页面其它操作一点不受影响；
     点「知道了」只是把它关掉，后台照旧盯着，扫完仍然自动刷新数字。 */
.dt-resident .stats-scan-overlay {
  position: fixed; right: 1rem; bottom: 1rem; z-index: 6;
  max-width: 22rem; padding: 0.7rem 0.9rem; border-radius: 0.6rem;
  border: 1px solid var(--border); background: var(--card); color: var(--fg);
  box-shadow: 0 0.5rem 1.5rem rgba(0, 0, 0, 0.18);
  display: flex; flex-direction: column; gap: 0.35rem; pointer-events: auto;
}
.dt-resident .stats-scan-title { font-size: 0.84rem; font-weight: 600; margin: 0; }
.dt-resident .stats-scan-status { font-size: 0.78rem; color: var(--muted-fg); margin: 0; }
.dt-resident .stats-scan-dismiss { align-self: flex-start; font-size: 0.76rem; }

/* ★ 标签页（2026-12-05 task-40，方案 A）：标签在上，两块内容**上下切换**。
   ★ **绝不左右并排** —— 设置面板只有 ~600px 宽，并排会把每块压成一条缝。 */
.dt-resident .dt-tabs {
  display: flex; gap: 0.2rem; border-bottom: 1px solid var(--border); margin-bottom: 0.85rem;
  /* ★ 2026-12-08（task-39）：**tab 置顶锁定** —— 页面滚动时不跟着滚走。 */
  position: sticky; top: 0; z-index: 5; background: var(--bg); flex: none;
}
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
.dt-resident .dt-pane {
  /* ★ 2026-12-08（task-39）：面板自己撑开整页高度 ⇒ **外层不出现滚动条**。 */
  flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden;
}
.dt-resident .dt-pane[hidden] { display: none; }

/* ★ 组头：完整包名 · N 个工具 · 已勾 n ·（有统计结果时）已勾合计 K 次调用
   （2026-12-09：不再有「中文名 · 包名」两段 —— 手写中文名表已删；
    2026-12-27 t2：不再单独显示整组总调用次数，只保留已勾合计） */
.dt-resident .group-prefix { font-size: 0.8rem; color: var(--fg); }
/* ★ 分类标签（不是真包，如「宿主内置」）：不套包名那套等宽小字，一眼看得出它不是包 */
.dt-resident .pkg-category {
  font-family: inherit; font-size: 0.76rem; font-weight: 600; color: var(--fg);
  padding: 0.02rem 0.34rem; border-radius: 0.22rem;
  background: oklch(0.94 0.03 260); border: 1px solid var(--border);
}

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
/* ★★ 2026-12-07（task-32）：「新出现的工具默认」开关那一行（统计行下方、分组列表上方）。 */
.dt-resident .new-tool-default {
  display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap;
  /* ★ 2026-12-08（task-39）：与上一行（统计条）之间的留白**明显收窄**
     （上边距 0.7rem ⇒ 0，内边距 0.55rem ⇒ 0.35rem）。 */
  margin: 0; padding: 0.35rem 0.55rem;
  border: 1px solid var(--border); border-radius: 0.5rem; background: var(--card);
}
.dt-resident .new-tool-default-label { font-size: 0.82rem; font-weight: 600; color: var(--fg); }
.dt-resident .new-tool-default-options { display: flex; align-items: center; gap: 0.9rem; flex-wrap: wrap; }
.dt-resident .new-tool-default-option { display: inline-flex; align-items: center; gap: 0.3rem; font-size: 0.8rem; cursor: pointer; }
.dt-resident .new-tool-default-hint { font-size: 0.64rem; color: var(--muted-fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
`;
