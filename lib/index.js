/**
 * lib/index.js — dsh-tool-visibility 的宿主接线层
 *
 * 这一层只做「接线」，不做判定：
 *   - 判定（谁该常驻、谁该按需）交给 lib/policy.js；
 *
 * 本文件与宿主的四处接触点，以及为什么这么接：
 *
 *   ① `ctx.tools.restrict()` —— 收窄模型可见的工具列表（省 token）。★ **现在走这条**。
 *      ★★ 真机读数钉死了这件事（2026-12-04 runtime.json，**改动前**的快照）：组装那条路
 *        **每轮都在跑、但一次都没收窄**（历史计数 375；宿主给的 assembly **不带 tools 数组**
 *        ⇒ 每次都走降级分支原样返回），请求头里一个工具都没少。
 *        所以组装那条路**已整条删掉**（连它的计数器也一并删掉了 —— 现在读数里**没有**这个字段；
 *        375 是「它曾经每轮都在跑」的证据，不是「现在还在跑」），
 *        改成在**会话作用域**上一次性 restrict：
 *        `agent.ctx.tools.restrict({ deny })` —— 宿主自己的用法见
 *        `dsh-subagent/lib/index.js:395`。
 *        作用点：宿主下一轮组装时，dsh-tools 的 provider 读的是 view(scope).visible
 *        （`dsh-tools/lib/index.js:2802` + `:3069`）⇒ 收窄后的清单自然就进去了。
 *      ★★ **必须在会话作用域上调用**：restrict 看的是 scopeOf(this.ctx)，
 *        在插件自己的 ctx 上调会抛「requires a scoped context (agent.ctx)」。
 *      ★★ deny 名单只接受 view(scope).restrictableNames 里的名字（**全局层**的工具），
 *        名字不认识会抛错 —— 所以要先跟 restrictableNames 求交集。
 *      ★★ restrict 求交集、**不可逆** ⇒ deny 名单必须一次算对（来自「勾选」的判定：
 *        residentPackages / residentTools），并且必须保留 `narrow:false` 逃生口。
 *
 *      （下面这段组装的说明保留：它记录了**试过并被真机读数证伪**的路子，
 *        免得下一轮又在那上面加东西。）
 *      ★ 真机读数（runtime.json → diagnose，**改动前**的快照）：组装那条路
 *      **每轮都在跑**（历史计数 375 —— 这是**删路之前**的计数），但宿主给过来的
 *      assembly **不带 tools 数组** ⇒ 每次都走降级分支原样返回，
 *      **一个工具都没收过**（请求头里一个工具都没少）。
 *      ⚠ 删掉那条路之后，那个计数器**也一并删掉了**（读数里已经没有这个字段）：
 *      375 只是「它曾经每轮都在跑」的证据，**不是「现在还在跑」**。
 *      ⚠️ 也**别去 boot.json 里找**这个数：boot.json 只在插件启动时写两次
 *      （两处 writeBoot() 都在 apply() 里）⇒ 它是**开机快照**，运行时的计数永远到不了盘上。
 *      运行时读数在 **runtime.json**（每次组装/每次收窄后重写）。
 *      ⇒ 这条组装路已**整条删掉**（2026-12）：真正收窄的只有 ① 的
 *        `tools.restrict`（见 {@link applyRestrict}），组装不再是任何读数的来源。
 *      ★ 收窄永远**必须 fail-open**：任何异常都原样放行，一个字节都不改。
 *      理由：让会话里的工具「凭空消失」是最严重的事故形态（本机真实事故：
 *      lazy-tools 收窄后 write/edit/subagent 一起不见，会话当场废掉）。
 *      一个字节都不改地放行，比「少省一点 token」重要一万倍。
 *   ② `tools/pre-execute` —— 观察工具调用，只观察、绝不拦截。
 *      这里**永远 `return next()`**：本插件只是「把工具收起来」，没有权力
 *      「因为工具被收起来了所以不许调」。模型凭记忆调了一个被收起的工具时，
 *      正确动作是把它放出来（并记住它），而不是拒绝。
 *
 *   ③ `agent/pre-step` —— ① 漏掉 agent/created 的会话在这里补一次收窄（applyRestrict）；
 *      ② 往**系统提示段**注入「能力目录」（`## 被收起的工具（能力目录，共 N 个）`）——
 *         引导用 tool_visibility_list / tool_visibility_invoke。
 *         ★ **不再有「一次性唤起」**（task-111 已整条删除）：它把清单塞进对话消息，
 *           而对话会被压缩成八段式摘要、摘要里没有一段保留工具清单 ⇒ 压缩一次就永久消失。
 *           现在改挂系统提示段：系统提示不参与压缩，且每轮重新渲染（见 buildCapabilityCatalog）。
 *      两个必须照抄的细节：
 *        - 注入的消息**必须带非空 `id`**（用 randomUUID）。缺了这个字段，
 *          宿主会把整场会话判成 corrupt，根本打不开。
 *        - 返回值**必须 spread 原 decision**（`{ ...decision, messages: [...] }`）。
 *          只回 `{ messages }` 会丢掉 decision 里的其它字段，一轮会被拆成多轮。
 *
 *   ④ 两个元工具（list / invoke）—— 照抄 rpgeeganage/lazy-tool 的
 *      search 模式：上游工具一个都不下发，只留几个元工具。**核心是
 *      `tool_visibility_invoke`**：它按名字**代理执行**一个当前不在可见清单里的
 *      工具 —— 被收起的工具**不需要回到列表里也能用**。这是「藏起来还能用」的
 *      唯一硬证据，也是本插件不依赖「塞回列表」也能干活的原因。
 *
 * 全链路 fail-open：任何异常都不许让会话卡住或工具消失。每个 handler 自己 try/catch。
 *
 * @module dsh-tool-visibility
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PROTECT_TOOLS,
  PROTECT_PACKAGES,
  PROTECT_HOST_TOOLS,
  PROTECT_HOST_PREFIXES,
  protectedToolsFrom,
  isProtectedToolName,
  DEFAULTS as POLICY_DEFAULTS,
  normalizeConfig,
  normalizeLearned,
  describeLearned,
  estimateTokens,
} from './policy.js';
import {
  // ★★ 2026-12-07（task-26）：收起名单（hiddenTools）的**唯一真相**在 lib/packages.js 的
  //   resolveResidentSelection 里 —— 宿主侧**算一次**就够（老配置换算的代价与工具数成正比，
  //   逐个工具调一次会把同一份换算重算 N 遍）。
  //   ★ ctx **必须**带 toolNames（工具全表）：不传它 ⇒「不在收起名单 = 常驻」算不出来
  //   ⇒ 收不起任何工具 ⇒ deny 名单恒为空（2026-12-07 task-24 引入的回归）。
  resolveResidentSelection,
  // ★ 运行时归属对象（工具 → 归属包）：判定层把老配置里的**包名/前缀**展开成工具名要用它。
  //   取的是 lib/packages.js 的模块级槽位（setRuntimeOwnership 装的那份）⇒ 永远是最新那份。
  getRuntimeOwnership,
  packageOf,
  // ★ 宿主牌子（分组算法要用：认不出具体包的工具 ⇒ 落「未归属」那一组）。
  HOST_OWNED_PACKAGE,
  // ★ 2026-12-14（t16）：按前缀归并要用它 —— 与设置页**同一个**族前缀规则
  //   （lib/packages.js 的 toolPrefix，第一个 `_` 之前）⇒ 两边不会各算各的。
  toolPrefix,
  PACKAGE_INFO,
  DEFAULT_RESIDENT_PACKAGES,
  DEFAULT_RESIDENT_TOOLS,
  LOCKED_PACKAGES,
  // ★★ 2026-12-05（task-53）：锁名单（前缀 + 显式名单）的**唯一出处**。
  //   设置页（lib/settings-page.js）与收窄判定（这里）都从 lib/packages.js 取 ⇒ 同一份口径。
  LOCKED_TOOL_NAMES,
  isLockedToolName,
  // ★★ 2026-12-06（P1「代理自锁」）：代理拒绝**不再**用名字名单当判据。
  //   isLockedToolName 管「收不掉」（可见性，认 tool_visibility_ 前缀）—— 这层**没动**。
  //   「不能走代理」那条改成**按可见性判定**（看得见的拦、看不见的放行），
  //   ⇒ 这里**不再 import isHostBaseToolName**（它还留在 lib/packages.js 里，别处还要用）。
  MAIN_AGENT_HIDDEN,
  hiddenToolHint,
  setRuntimeOwnership,
  installOwnerAccounting,
  setOwnerCache,
  ownerSnapshot,
  ownerCacheSnapshot,
  runtimeOwnerCount,
  ownerCacheCount,
  removeRuntimeOwner,
  runtimeOwnerSnapshot,
} from './packages.js';
// ★★★ 宿主工具视图适配层（2026-12-13，t6）：**两条宿主线（0.2.x 老宿主 / 0.3.x 注册表宿主）
//   的唯一取数入口**。
//   ★ 为什么必须走这一层：0.3.x 宿主把 `tools.view` / `tools.schemas` / `tools.executable`
//     **整个删掉了** —— 本插件原来直接调它们的地方（10 处）在新宿主上全部失效。
//   ★ 规矩：**lib/index.js 里不许再直接问宿主要工具表**（一律走 readHostToolView），
//     否则新宿主一升上来核心功能（收窄、清单、代理闸门）就全哑。
import { readHostToolView, detectHostLine, RESERVED_TOOL_NAMES } from './host-tools.js';
// ★ 诊断字段契约（2026-12-13，t16）：生产端写什么键、读取端读什么键，都以 lib/diagnostics.js
//   那一份为准。生产端在这里**对账**：对不上就写进 boot.json + 一条 warn（**不许静默**）。
//   ★ 为什么生产端也要对账：契约是「声明」—— 声明跟实际写出来的东西对不上时，
//     必须在**开机那一刻**就有人知道（boot.json），不能等到排障时才发现。
import { checkDiagnoseShape, computeSourceFingerprint, SNAPSHOT } from './diagnostics.js';
// ★ 运行时工具归属（2026-12-01，task-49）。
//   「工具属于哪个包」不再靠手抄的表，而是**运行时扫启用中的插件源码算出来**。
//   静态表降级成兜底（扫不动那些包时才顶上）。
import {
  resolveInstalledPackages,
  loadOwnership,
  // ★★★ 2026-12-26（t1）：已定档 / 待定隐藏状态独立持久化（观测历史只用于改名，不再兼作「见过就算老工具」）。
  saveOwnershipDecisionState,
  locateProfileDir,
  OWNERSHIP_CACHE_FILE,
  loadOwnerCache,
  saveOwnerCache,
  readAutorestartWatch,
  writeOwnToolWatch,
  OWNER_CACHE_FILE,
  isKnownOwnerName,
  knownOwnerContext,
  ownerHostEnv,
  // ★ 归属表自带的宿主工具表：唯一能拿到**发布层**工具（ops_* 全在里面）的来源。
  //   现场 ctx.tools.schemas() 看不到发布层，缺了它 ops 那批就没有归属。
  //   （2026-12-04 task-102：原先那个独立的名单模块 479 行里只有这一个函数在用，
  //     采集链整体不可达，已整个删除 —— 这段实现搬进了本模块，行为不变。）
  readPersistedHostToolNames,
} from './tool-ownership.js';
// ★ 产物新鲜度自检（2026-12-01，task-54）。
//   设置页的包判定表是**构建时**烘进 lib/client.js 的，用户装/卸插件后就过期了。
//   这一层只管「查一下 + 对不上就打条警告」，绝不抛错、绝不拖慢启动。
import { checkArtifactFreshness } from './artifact-freshness.js';
// ★ 宿主侧设置路由（task-59）。
//   浏览器半侧拿不到 configEditor（那是宿主进程里的服务），所以「保存」必须由宿主自己
//   开一条 HTTP 路由代劳。整份实现是**照抄** dsh-before-code/src/settings-route.js。
// ★ resolveHostGate 是**设置路由那道宿主门锁**的实现 —— 统计路由**复用同一份**，
//   不复制第二份（两套门锁迟早对不上）：老锁 requestRejection 优先、新锁 admit 次之、
//   两把都没有 ⇒ undefined（调用处据此 503 拒绝）。
import {
  registerSettingsRoute,
  SETTINGS_ROUTE_PATH,
  resolveHostGate,
  resolveDiagDataDir,
  createRouteLifecycle,
  createPluginInstanceId,
  ROUTE_DIAG_FILES,
} from './settings-route.js';
// ★ 工具调用统计（2026-12-08 task-36，2026-12-10 t24 改名）。
//   **全量扫描、结果按天存放**（每天每个工具多少次，存 10 天）；没有「按天增量」这种东西了。
//   过 0 点自动刷新，启动时判据不满足就补跑。
//   ★ 本文件只做**接线**（启动定时器 + 把 getRecentDays 导出去给设置页用），
//     判定 / 配置 / 路由的既有逻辑一个字都不改。
import {
  startToolUsageStatsScheduler,
  getRecentDays as getToolUsageRecentDays,
  // ★ 2026-12-08（task-23）：/stats 的返回里带「扫描进度」——
  //   设置页据此算「还剩约 N 秒」并弹浮窗（进度实时变 ⇒ 路由每次现读，不缓存）。
  getScanProgress,
  TOOL_USAGE_STATS_FILE,
} from './tool-usage-stats.js';

// ★ 工具调用统计的对外入口（设置页那张单用这个）。
//
//   用法：
//     import { getToolUsageRecentDays } from './index.js';
//     const daily = getToolUsageRecentDays(dataDir, 5);
//     // => { windowDays: 5, days: [{date, calls, sessions, tools}, ...],
//     //      calls, tools, sessions, distinctSessions, updatedAt, lastRunAt }
//
//   ★ 它自己截取「**从昨天往前数 5 天（不含当天）**」，不是把 10 天全丢给调用方自己切；
//   ★ 读不到统计文件时返回**空结构**（不抛错、不返回 null）—— 页面显示「还没统计过」，不白屏；
//   ★ 已接线（2026-12-08，task-37）：`/dsh-tool-visibility/stats` 的 GET 分支现在会
//     把按天结果一起返回 ——
//         const daily = getToolUsageRecentDays(dataDir, daysParam);
//         return send(200, { ok: true, stats, daily });
//     （`daysParam` 从 query 里取 `?days=N`，夹在 1~10、缺省 5；
//       读不到统计文件时是空结构，不影响原有字段。）
export { getToolUsageRecentDays };

/** 插件名（宿主靠它加载）。 */
export const name = 'dsh-tool-visibility';

/**
 * 需要注入的服务：只有 tools（所有工具都挂在 tools 上）。
 *
 * ★ `agents` **故意不进 inject**：`ctx.agents` 只是用来「枚举已经在跑的会话」，
 *   拿不到就退化成「只对新会话生效」，绝不让整个插件因为缺一个服务而加载不了。
 *   会话钩子本身走 `ctx.on('agent/created')`，不需要注入服务。
 */
export const inject = ['tools'];

/**
 * 元工具名：常驻入口，永远不许被收起。
 *
 * ★ 照抄 rpgeeganage/lazy-tool 的 search 模式：它只暴露 5 个元工具
 *   （search_tools / inspect_capability / invoke_proxy_tool /
 *    get_proxy_prompt / read_proxy_resource），上游工具一个都不下发。
 *   本插件对应 2 个：列出 / 代理执行。
 */
export const META_TOOLS = Object.freeze([
  'tool_visibility_list',
  'tool_visibility_invoke',
]);

/** 配置默认值：与 lib/policy.js 的 DEFAULTS 同形，宿主读它来渲染配置项。 */
export const DEFAULTS = Object.freeze({
  enabled: POLICY_DEFAULTS.enabled,
  narrow: POLICY_DEFAULTS.narrow,
  dataDir: POLICY_DEFAULTS.dataDir,
  // ★★ 2026-12-06（单 1「删死代码」）：`resident` 这个键**整条删掉**了 ——
  //   它跟 residentTools 功能重复（都是「按名字常驻」），用户面**只留 residentTools 一个字段**。
  //   连同 `residentTools` / `residentPackages` 两个老白名单一起 —— **读时换算那套代码也已整段删除**
  //   （2026-12-07 用户拍板：没有老用户，不留升级路径）。下面凡提到这两个键的注释都是历史记录。
  // ★ 2026-12-05（task-37）：autoPolicy / minCalls / minSessionRatio / dynamic 四个键已删 ——
  //   它们对「收不收工具」完全无效（可见性只由勾选决定），留在配置表里只会误导人。
  // ★ 2026-12-04（task-3）补齐的 6 个键：packageResident / residentPackages / residentTools /
  //   packageOverrides / mainAgentReadOnly / mainAgentHidden（键集合要与 Config 一致，
  //   否则宿主读这份默认值渲染配置项时会少项）。
  //   **值一律取自 lib/policy.js 的同名默认值**（不另造新值）—— policy.js 是这三个名单键
  //   「空 = 用默认值」口径的唯一出处（EMPTY_MEANS_DEFAULT + nameListOrDefault）：
  //   这里的空数组是「用默认名单」，**不是「一个都不常驻」**。
  //   ★ mainAgentHidden 在 policy.js 的 DEFAULTS 与 Config 的 schema 里**都是空数组** ——
  //     两边同形（空 = 用默认名单，见 EMPTY_MEANS_DEFAULT）。
  //     ★ 2026-12-05（task-54）起默认**不再**隐藏任何东西：
  //       mainAgentReadOnly 默认 false ⇒ 这份名单在默认状态下不产生任何效果。
  packageResident: POLICY_DEFAULTS.packageResident,
  hiddenTools: POLICY_DEFAULTS.hiddenTools,
  defaultNewToolResident: POLICY_DEFAULTS.defaultNewToolResident,
  packageOverrides: POLICY_DEFAULTS.packageOverrides,
  mainAgentReadOnly: POLICY_DEFAULTS.mainAgentReadOnly,
  mainAgentHidden: POLICY_DEFAULTS.mainAgentHidden,
});

// ── 配置声明（宿主设置页据此渲染表单） ─────────────────────────────────────
//
// ★ 为什么必须有这一段（task-56，2026-12-01）：
//   宿主**只认插件自己声明过的字段**。插件不声明 `export const Config` ⇒
//   宿主给本条目**建不出配置表单**：dsh-settings 的 describe() 里
//   `const form = volatileForm(schema)` 返回 undefined（一个 volatile 叶子都没有），
//   这个条目**根本不出现在表单列表里** ⇒ 设置页点「保存」时 form.set() 返回 false，
//   用户勾的东西一个字都存不进去（页面提示「本部署没有接受这些值」）。
//   ★ 读数出处：app.asar 里 @deepseek-ai/dsh-settings/lib/index.js 的 describe()
//     与 lib/types/schema.js 的 volatileForm()。
//
// ★ 方言是 **schemastery**（`@deepseek-ai/schemastery`）的对象 schema：
//   `z.object({ 键: z.<类型>().default(…).volatile().description(…) })`
//   - 宿主读 `Config.dict`（z.object 的字段表）来渲染表单；
//   - 每个叶子都要 `.volatile()`：**只有 volatile 的叶子才会进表单**
//     （volatileForm() 只保留 volatile 叶子；一个都没有 ⇒ 整个表单不存在）；
//   - 宿主读配置走 `runtime.Config["~standard"].validate(config)`（Cordis 4 的
//     resolveConfig），所以 Config 必须实现 standard-schema 的 `~standard.validate`
//     —— 真 schemastery 自带；
//   - schema 里没有的键会被**悄悄丢掉** ⇒ 字段必须覆盖 normalizeConfig 认的全部键。
//   ★ 同一套写法抄自本工作区已经在跑的 plugins/dsh-goal-contract/src/index.js
//     （loadSchemastery() + schemastery.object({...})）与
//     plugins/dsh-evidence-chain/src/index.js。
//
// ★ 为什么**动态加载** schemastery（而不是静态 import）：
//   本插件是「工作区软链进 profile」的本地插件，Node 按**真实路径**解析依赖，
//   解析链里没有 profile 的 node_modules ⇒ `import '@deepseek-ai/schemastery'`
//   直接 ERR_MODULE_NOT_FOUND（真机实测）。静态 import 一旦解析不到，
//   **整个插件挂不上**（工具与收窄全没）。所以：动态 import → profile 的
//   node_modules → dsh 安装目录 → 兜底构造器（形状一样，宿主照样能挂上）。

/**
 * schemastery 的可能位置（绝对 file URL）。
 *
 * ① **profile 的 node_modules**（最靠谱：宿主把插件装在 profile 里，schemastery
 *    就在它旁边 —— 本机实测 `~/.dsh/profiles/desktop/node_modules/@deepseek-ai/schemastery`）；
 * ② 正在运行的 dsh 安装目录（asar / unpacked）。
 *
 * @returns {string[]}
 */
export function schemasteryCandidates() {
  const pkgRel = ['node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs'];
  const asarRel = ['dsh', 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs'];
  const out = [];
  const push = (root, parts) => {
    if (typeof root !== 'string' || root.trim() === '') return;
    const file = path.join(root, ...parts);
    try {
      out.push(new URL(`file:///${file.replace(/\\/g, '/')}`).href);
    } catch {
      // 拼不出合法 URL 就跳过这个候选。
    }
  };
  const env = process.env ?? {};
  push(env.DSH_PROFILE_DIR, pkgRel);
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh');
  const profile = typeof env.DSH_PROFILE === 'string' && env.DSH_PROFILE.trim() !== ''
    ? env.DSH_PROFILE.trim()
    : 'desktop';
  push(path.join(home, 'profiles', profile), pkgRel);
  try {
    if (process.resourcesPath) {
      push(path.join(process.resourcesPath, 'app.asar'), asarRel);
      push(path.join(process.resourcesPath, 'app.asar.unpacked'), asarRel);
    }
  } catch {
    // 取不到 resourcesPath 就算了（还有前面那条路）。
  }
  for (const arg of process.argv.slice(1)) {
    if (typeof arg !== 'string') continue;
    const index = arg.indexOf('app.asar');
    if (index < 0) continue;
    push(arg.slice(0, index + 'app.asar'.length), asarRel);
  }
  return [...new Set(out)];
}

/**
 * 动态加载 schemastery（拿不到就退回到内置的等价构造器）。
 *
 * @returns {Promise<any>} 一个 schemastery 形状的构造器（`object` / `string` / …）。
 */
async function loadSchemastery() {
  try {
    const loaded = await import('@deepseek-ai/schemastery');
    const api = loaded?.default ?? loaded;
    if (api && typeof api.object === 'function') return api;
  } catch {
    // 解析不到（profile 里没装 / 不在本仓的解析路径上）→ 走下面的候选。
  }
  for (const candidate of schemasteryCandidates()) {
    try {
      const loaded = await import(candidate);
      const api = loaded?.default ?? loaded;
      if (api && typeof api.object === 'function') return api;
    } catch {
      // 换下一个候选。
    }
  }
  return fallbackSchemastery();
}

/**
 * 内置的 schemastery 形状构造器（真包拿不到时的兜底）。
 *
 * ★ 它**不是** schemastery 本体：不校验类型，只把默认值记下来；
 *   但它实现了 standard-schema 的 `~standard.validate` —— 宿主读配置时**不会抛**
 *   （抛了 = 整个插件挂不上）。
 * ★ 它必须带 `toJSON()`：宿主渲染表单前会 `new z(schema.toJSON())`
 *   （dsh-settings/lib/types/schema.js 的 plainSchema）—— 没有 toJSON 宿主就会崩。
 *   所以这里 toJSON 吐的是**纯描述树**，宿主那侧会用自己的 schemastery 重新水合。
 *
 * @returns {any}
 */
function fallbackSchemastery() {
  const node = (type) => {
    const schema = {
      type,
      meta: {},
      defaultValue: undefined,
      min() { return schema; },
      max() { return schema; },
      step() { return schema; },
      default(value) {
        schema.defaultValue = value;
        schema.meta.default = value;
        return schema;
      },
      description(text) {
        if (typeof text === 'string') schema.meta.description = text;
        return schema;
      },
      optional() { schema.meta.optional = true; return schema; },
      required() { schema.meta.required = true; return schema; },
      volatile() { schema.meta.volatile = true; return schema; },
      toJSON() {
        const out = { type: schema.type, meta: { ...schema.meta } };
        if (schema.inner) out.inner = schema.inner.toJSON();
        if (schema.dict) {
          out.dict = Object.fromEntries(
            Object.entries(schema.dict).map(([key, child]) => [key, child.toJSON()]),
          );
        }
        return out;
      },
    };
    return schema;
  };
  return {
    boolean: () => node('boolean'),
    string: () => node('string'),
    number: () => node('number'),
    array: () => node('array'),
    any: () => node('any'),
    dict: (inner) => {
      const schema = node('dict');
      schema.inner = inner;
      return schema;
    },
    object: (properties) => {
      const schema = node('object');
      const table = properties ?? {};
      // ★ 宿主读 `Config.dict`；`properties` 是同一张表的别名（两个名字指向同一份，
      //   不会出现「宿主看得到、自检看不到」的分裂）。
      schema.dict = table;
      schema.properties = table;
      schema['~standard'] = {
        version: 1,
        vendor: 'dsh-tool-visibility',
        validate: (input) => ({ value: input }),
      };
      return schema;
    },
  };
}

const schemastery = await loadSchemastery();

/**
 * 本插件向宿主声明的配置字段（宿主设置页据此渲染表单）。
 *
 * ★ 字段集合必须**覆盖 normalizeConfig 认的全部键**（lib/policy.js 的 normalizeConfig）——
 *   schema 里没有的键会被宿主校验时悄悄丢掉，那个键就永远存不进去。
 *   scripts/verify-config-schema.mjs 把这条写成断言：以后谁加了新键忘了声明，
 *   自检当场报出来。
 * ★ **哪些叶子带 `.volatile()`（2026-12-01, task-58）**：
 *   只有 volatile 的叶子会进宿主的配置表单（宿主 volatileForm() 只保留 volatile 叶子；
 *   一个都没有 ⇒ 整条 namespace 都不产出 ⇒ `configForms.get('<本插件>')` 拿不到表单）。
 *   - **带 volatile 的 5 个**：用户在设置页里会改、且要能当场生效的 ——
 *     residentPackages、residentTools、enabled、narrow、mainAgentReadOnly。
 *   - **不带 volatile 的 5 个**：只给高级用户手改配置文件、或者改了会静默换一份数据的 ——
 *     dataDir（换路径 = 换一份数据）、resident（**已废弃的老字段**，见下面那条）、
 *     packageOverrides、mainAgentHidden、packageResident。**它们不进表单**（宿主 volatileForm 会滤掉），
 *     改了要重启宿主才生效。
 *   ★★ 2026-12-06（单 1「删死代码」）：老字段 `resident` **判定层已经不走它**了 ——
 *     它的值在 lib/policy.js 的 normalizeConfig 里**读的时候**并进 residentTools（读时迁移）。
 *     schema 里**仍然声明**它，是为了①宿主继续认这个键（老配置不丢）②自检那条
 *     「Config.properties 覆盖 normalizeConfig 的全部键」的断言不用改。
 * ★ 2026-12-05（task-37）：autoPolicy / minCalls / minSessionRatio / dynamic 四个键已删 ——
 *   它们对「收不收工具」完全无效（可见性只由「勾选」决定），留在表单里只会误导用户与模型。
 * ★ 字段的**类型 / 默认值 / description 一律不许因为加/减 volatile 而改动** ——
 *   volatile 只决定「进不进表单、能不能被宿主表单写」，不决定值的形状。
 * ★ 每个叶子都带中文 description：用户会在配置页上看到它，写的是「改它会发生什么」。
 *
 * @type {any}
 */
export const Config = schemastery.object({
  enabled: schemastery.boolean()
    .default(true)
    .volatile()
    .description('总开关：关掉后本插件的元工具（列出 / 代理执行）都不注册，模型只能用宿主原样下发的全套工具。默认开启；关掉 = 退回「不收窄」。'),
  narrow: schemastery.boolean()
    .default(true)
    .volatile()
    .description('收窄开关：开启时把你在设置页没勾的工具从模型可见列表里拿掉（要用时用 tool_visibility_list 看清单、tool_visibility_invoke 直接调用）；关掉后所有工具始终可见 —— 这是收窄出问题时的紧急逃生口。默认开启。'),
  dataDir: schemastery.string()
    .default(POLICY_DEFAULTS.dataDir)
    .description('本插件的数据目录（统计、工具归属表、启动台账都放这儿）。留空 = 用默认的 <DSH_HOME>/storages/dsh-tool-visibility；改成别的路径 = 换一份数据，旧数据不再被读。'),
  packageResident: schemastery.boolean()
    .default(true)
    .description('按插件包常驻：开启时按「哪个插件包」整包常驻；关掉后**没有**「退回统计式名单」那条退路 —— 不按包算常驻 ⇒ 只剩本插件的元工具可见，其余工具几乎全部收起（想一个都不收请用 narrow:false）。默认开启。'),
  // ★★★ 2026-12-07（task-29）：**收起名单**是判定的唯一真相（不在里面 = 常驻）。
  //   老口径的两个白名单（residentPackages / residentTools）连同那套读时换算已整段删除 ——
  //   配置里现在**只有这一个名单键**。
  hiddenTools: schemastery.array(schemastery.string())
    .default([])
    .volatile()
    .description('**收起名单**：列出来的工具会被收起来（模型看不见，走代理能调）。不在里面 = 常驻 ⇒ **新装的工具默认常驻**。留空 = 一个都不收起（全部常驻）。'),
  // ★★ 2026-12-07（task-33）：**新出现的工具**默认常驻还是默认收起。
  //   ★ 只影响「第一次出现」的工具名：以前就见过的工具、以及改名（新名沿用旧名状态）都不动
  //     （判定口径见 lib/packages.js 的 resolveResidentSelection）。
  //   ★ 默认值**取自 lib/policy.js 的 DEFAULTS**（唯一真相），**不写死字面量** —— 两边会漂。
  //   ★ 必须带 .volatile()：只有 volatile 的叶子才会进宿主的设置页表单
  //     （宿主 volatileForm() 只保留 volatile 叶子）⇒ 不带 ⇒ 用户在设置页点了开关存不住。
  defaultNewToolResident: schemastery.boolean()
    .default(POLICY_DEFAULTS.defaultNewToolResident)
    .volatile()
    .description('新出现的工具默认：开启=常驻，关掉=收起。只影响之后新出现的工具，已有的勾选状态不会变。默认开启。'),
  packageOverrides: schemastery.dict(schemastery.string())
    .default({})
    .description('手工改包归属：{"工具名": "包名"}，把统计认错的工具归到正确的包（覆盖自动判定）。例：{"ops_bash": "dsh-ops"}。空 = 全部交给自动判定。'),
  mainAgentReadOnly: schemastery.boolean()
    .default(POLICY_DEFAULTS.mainAgentReadOnly)
    .volatile()
    .description('主代理只读开关：开启时主代理看不到 edit / write（要改文件得派给子代理）；关掉时主代理与子代理一样，什么都能看见。默认关闭 —— 2026-12-05 用户拍板「这个设计有点过于特殊了，去掉这个规则」；键保留，需要的人可以自己打开。'),
  catalogTokenBudget: schemastery.number()
    .min(1)
    .default(POLICY_DEFAULTS.catalogTokenBudget)
    .description('能力目录那一段的 token 预算（合计上限，默认 2000，参考 MiniMax Code 的量级）。超预算时按组**整组折叠**：每组要么整组展开、要么整组只给数量/名字，绝不出现「展开一半」。调大 = 说明更全、上下文更贵；调小 = 更省，但更多组只给名字。'),
  mainAgentHidden: schemastery.array(schemastery.string())
    .default([])
    .description('主代理额外收起的工具名：**只在上面的只读开关打开时才生效**。留空 = 用内置默认名单（edit、write）；换成别的名字 = 换一份隐藏名单。默认关闭时这份名单不产生任何效果。'),
});

// ★ 宿主读的是 `Config.dict`（schemastery 把对象 schema 的字段表放在 dict）。
//   这里再挂一个 `properties` 别名指向**同一个对象** —— 自检与调试按 properties 读，
//   两个名字永远指向同一份表。
if (!Config.properties) {
  try {
    Config.properties = Config.dict;
  } catch {
    // 不可写就跳过（自检会退回读 dict）。
  }
}

/**
 * 把宿主下发的配置里的「易失盒子」（volatile box）拆成真值。
 *
 * ★ 为什么需要：声明成 volatile 的叶子，宿主下发的是 `{ get() }` 盒子，不是值本身 ——
 *   直接读会拿到一个对象（永远不等于 false），「关闭某项开关」就**关不掉**；
 *   名单类字段还会被当成「不是数组」而整个回落默认值（白勾）。
 * ★ 抄的是宿主自己的实现（app.asar 里 @deepseek-ai/dsh-settings/lib/types/schema.js 的
 *   plainConfig）与 plugins/dsh-goal-contract/src/index.js 的同名函数。
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function plainConfig(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => plainConfig(item));
  if (typeof value.get === 'function') return plainConfig(value.get());
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, plainConfig(item)]),
  );
}

/**
 * 保护集合（**运行时算出来的**，不是模块常量）。
 *
 * ★ 三条来源（详见 lib/policy.js 顶部的机制说明）：
 *   ① 宿主原生工具（PROTECT_HOST_TOOLS）—— 没有插件归属，只能写名字；
 *   ② 宿主原生工具族前缀（PROTECT_HOST_PREFIXES）—— 宿主自己挂载的族；
 *   ③ **按包展开**（PROTECT_PACKAGES）—— 归属是算出来的（packageOf），
 *      插件改了工具名，这里自动跟着变。
 *
 * 为什么不能退回「模块常量 + 手写工具名」：那份名单过期时是**静默**的 ——
 * 看着在保护，实际保护的是几个不存在的名字（真实事故：goal 插件改名后，
 * 15 个旧名全成了死名字，真正在用的 6 个工具反而没人管）。
 */
const PROTECT_PACKAGE_SET = new Set(PROTECT_PACKAGES);

/**
 * 这个工具受不受保护？
 *
 * @param {string} toolName
 * @returns {boolean}
 */
function isProtectedTool(toolName) {
  // ★ 走**唯一的那份实现**（lib/policy.js 的 isProtectedToolName）——
  //   逐个判定与「按包展开」必须同口径，否则两处会各说各话（2026-12-02 task-82 的坑）。
  return isProtectedToolName(toolName);
}

/**
 * 「结构上永不会被收起」的工具全集 = **我们自己的元工具** + **锁名单**。
 *
 * ★ 我们的元工具**必须**留在模型面前 —— 它们是「取回被收起的工具」的唯一通路，
 *   被收掉 = 模型再也找不回被收起的工具，插件把自己锁死。
 *
 * ★★ 2026-12-04（task-105，用户拍板的新口径）：**保护名单不再是第二道关**。
 *   用户原话：「保护名单就是勾选名单，这两个是一个东西，所以只留第二道关卡就好了，
 *   **不勾的就不保护**」⇒ 原先这里的 `isProtectedTool(toolName)`（保护名单）**已删**：
 *   那些工具现在的去向由「勾选」决定（勾了 ⇒ 常驻；不勾 ⇒ 收起）。
 *
 * ★★ 2026-12-06（单 1「删死代码」）：这里原来还有一条**写死的工具名**
 *   （宿主保留的那个传输名）—— **已删**。
 *   为什么能删：宿主「不让你收某个名字」这件事**由宿主自己在调用时报错告诉我们**
 *   （tools.restrict 收到它不收的名字就抛错）⇒ 走 {@link restrictWithHostReport} 那条路：
 *   被拒的名字**当场报出来**，并从这一跳的收窄名单里剔掉，**其余工具照收不误**。
 *   ⇒ 代码里**不再有任何写死的工具名**（以后宿主换个保留名，我们**不用改代码**）。
 */
function isNeverHidden(toolName) {
  // ★★ 2026-12-05（task-53）：**锁**名单永不收起 —— 它是设置页里那几个灰掉的
  //   勾选框的**同一份**口径。
  //   ★ 放在这里（收窄判定那条路）而不是只放在 isResident 里：
  //     两处必须同口径，否则「页面说锁着、宿主却收了」= 用户点不亮还生效不了。
  //   ★★ 2026-12-06（task-56，用户拍板回退）：这里曾多一条「5 个受保护工具
  //     永不收起」的判据（edit / write / todo_write / ask_user_question / skill）——
  //     它压住了用户「不勾就收起」的自主权 ⇒ **已删**。
  //     现在**只有锁名单**收不掉；其余受保护工具与普通工具**一样由勾选决定**。
  // ★★ 2026-12-06（单 2「状态收敛」）：锁名单**只剩一份判据**了。
  //   isLockedToolName（lib/packages.js）本来就同时认「本插件元工具前缀」+「显式名单」
  //   两条规则 ⇒ 元工具与宿主保留的交互工具**归成一类**（🟢 常驻里的「锁住那批」）。
  //   以前这里是「isLockedToolName || OWN_TOOL_NAMES.has」两处分散的口径；
  //   OWN_TOOL_NAMES 那两个名字本来就落在前缀规则里 ⇒ 合并后**行为一个字节都没变**。
  //   ⇒ 「锁名单口径统一」这件事**不需要改 lib/packages.js**（那份已是单一出处）。
  return isLockedToolName(toolName);
}

/**
 * 调宿主的 tools.restrict({deny}) —— **宿主拒绝时把原因报出来，并保住其余能收的那部分**。
 *
 * ★ 宿主是**全有或全无**（宿主 dsh-tools 的 restrict()）：名单里只要有一个它不收的名字，
 *   整个调用就抛错（它保留的传输名 / 不在 restrictableNames 里的名字都算）。
 * ★ 我们**不写死任何工具名**（方案铁律）：被拒的名字靠**二分重试**找出来 ——
 *   找得到 ⇒ 把它**报出来**（诊断 + 日志），从名单里剔掉重试 ⇒
 *   **一个名字收不掉不会拖垮全部收窄**（其余照收）；
 *   剔完还是不行 ⇒ **整体不收**（这一跳一个都不收），并把宿主的报错原样报出来（不假装收成功）。
 *
 * @param {any} tools 会话作用域上的 tools（要有 restrict）
 * @param {string[]} deny 这一跳要收掉的工具名
 * @returns {{applied: boolean, dispose: (() => void)|null, rejected: string[], reason: string}}
 */
function restrictWithHostReport(tools, deny) {
  try {
    const dispose = tools.restrict({ deny });
    return { applied: true, dispose: typeof dispose === 'function' ? dispose : null, rejected: [], reason: '' };
  } catch (error) {
    const reason = errorText(error);
    // ★ 二分找出宿主不收的那几个名字（**不写死任何名字**，全靠宿主自己的报错来认）。
    const rejected = findHostRejectedNames(tools, deny);
    const kept = deny.filter((name) => !rejected.has(name));
    if (rejected.size > 0 && kept.length > 0) {
      try {
        const dispose = tools.restrict({ deny: kept });
        return {
          applied: true,
          dispose: typeof dispose === 'function' ? dispose : null,
          rejected: [...rejected],
          reason: '宿主不收：' + [...rejected].join('、') + '（已剔除，其余照收）',
        };
      } catch (retryError) {
        return {
          applied: false,
          dispose: null,
          rejected: [...rejected],
          reason: reason + ' ｜ 剔除后仍失败：' + errorText(retryError),
        };
      }
    }
    return { applied: false, dispose: null, rejected: [...rejected], reason };
  }
}

/**
 * 二分找出宿主**不收**的那几个名字（不写死任何工具名）。
 *
 * ★ 探法：拿名单的一半去试 —— 宿主全收 ⇒ 这一半没问题；宿主抛错 ⇒ 这一半里有它不收的，
 *   继续往里二分。试成功的那次**立刻撤销**（探针不该留下副作用）。
 *
 * @param {any} tools
 * @param {string[]} names 这一跳要收的名字
 * @param {Set<string>} [found] 已找到的（递归用）
 * @returns {Set<string>} 宿主不收的名字
 */
function findHostRejectedNames(tools, names, found = new Set()) {
  if (!names.length) return found;
  if (names.length === 1) {
    if (!probeHostRestrict(tools, names)) found.add(names[0]);
    return found;
  }
  const mid = Math.ceil(names.length / 2);
  for (const half of [names.slice(0, mid), names.slice(mid)]) {
    if (probeHostRestrict(tools, half)) continue;   // 这半全收 ⇒ 没有被拒的
    findHostRejectedNames(tools, half, found);        // 这半里有 ⇒ 继续往里二分
  }
  return found;
}

/**
 * 拿一份名单去试一次宿主：全收 ⇒ true（并**立刻撤销**这次试探）；被拒 ⇒ false。
 * @param {any} tools
 * @param {string[]} names
 * @returns {boolean}
 */
function probeHostRestrict(tools, names) {
  try {
    const dispose = tools.restrict({ deny: names });
    if (typeof dispose === 'function') {
      try { dispose(); } catch { /* 撤销失败不影响判定（探针而已） */ }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 把当前工具表的归属算出来，展开成「受保护的包 → 工具」，并把对不上的地方报出来。
 *
 * ★ 展开失败**必须点名报错**（不许静默）：包名写错 / 插件没装 / 插件改版没工具了，
 *   都会让「保护」变成空话 —— 而空话是**看不出来**的（那正是这个机制要消灭的病）。
 *
 * @param {string[]} toolNames 当前工具表里的全部工具名
 * @param {object} runtime
 * @returns {{tools: Set<string>, byPackage: Map<string,string[]>, errors: Array<object>}}
 */
function expandProtectedTools(toolNames, runtime) {
  const owners = new Map();
  for (const name of toolNames) {
    if (typeof name !== 'string' || !name) continue;
    owners.set(name, packageOf(name, null));
  }
  const known = new Set();
  try {
    const knownCtx = knownOwnerContext(ownerHostEnv());
    for (const name of knownCtx.enabledPlugins || []) known.add(name);
    for (const name of knownCtx.hostPackages || []) known.add(name);
  } catch { /* 算不出来就当「不知道」——错误信息里会说清楚 */ }
  // ★★ 保护集合的算法**只有这一份**（lib/policy.js 的 protectedToolsFrom）。
  //   这里**不许**再写一遍「宿主原生 + 前缀 + alwaysResident + 按包展开」——
  //   2026-12-02 task-83 的教训：逐名判定统一了、集合算法仍是两份，
  //   漏掉 alwaysResident 的那一份会让诊断少报 9 个（真机行为安全，但排查会被误导）。
  const result = protectedToolsFrom({ owners, toolNames, knownPackages: known });
  // ★ 报错只报一次（这个函数每个会话都会调，重复刷屏没有意义）。
  if (result.errors.length && !runtime.protectErrorsLogged) {
    runtime.protectErrorsLogged = true;
    for (const error of result.errors) {
      runtime.log.warn(`dsh-tool-visibility: ${error.message}`);
    }
    runtime.diagnose.protectExpandErrors = result.errors.map((e) => ({ code: e.code, package: e.package }));
  }
  runtime.diagnose.protectedPackages = [...result.byPackage.entries()]
    .filter(([pkg]) => PROTECT_PACKAGE_SET.has(pkg))
    .map(([pkg, tools]) => ({ package: pkg, tools: tools.length }));
  return result;
}

/** 每个 Agent（= 每个会话）一份状态；取不到 Agent 时回落到进程级默认状态。 */
const states = new WeakMap();

/** 进程级默认状态：没有 Agent 上下文时用它，**不许抛错**。 */
let fallbackState = null;

/**
 * 造一份会话状态。
 *
 * ★★ 2026-12-06（单 3「删状态表」）：**这里不再存「哪些工具被收起了」**。
 *   状态只问宿主（方案铁律 3）：判定一律**现算**（computeToolStates → tools.view(agent)），
 *   不自己存名单、不存快照 —— 落盘快照会过期，是 2026-12-06 事故的元凶。
 *   ⇒ `hiddenNames`（provider 每轮整个覆盖重写的快照）**已删**；
 *     `activated`（孤儿字段：注释说「此后本会话一直可见」，代码里从来没参与判定）**已删**；
 *     `lastAssemble` / `visibleNames`（唯一读者是那个从来没被调用的组装读数死函数，
 *     2026-12-06 收尾单连函数带字段一起删）**已删**。
 * ★★ 2026-12-06（本单「清残留」）：**只写不读**的四个字段**已删** ——
 *   `residentNames`（provider 每轮重算出来的常驻名单，**零读者**：判定一律现算，
 *     存下来就是过期快照 —— 与 `hiddenNames` 同病）；
 *   `invokeCalls` / `invokeOkCalls` / `lastInvoke`（代理执行的计数与最近一次，
 *     **零读者**：真正的读数在 `runtime.diagnose`（落进 runtime.json，排障就靠它），
 *     这三个字段只写不读 ⇒ 计数永远停在 0，从来没人看过）。
 *   ⇒ 剩下**唯一**的字段是 `pendingHints`（**有**读者：apply() 里 push / shift）。
 * @returns {{pendingHints: string[]}}
 */
function createState() {
  return {
    /** 待注入的短提示（**只放行提示**：工具被直接调用后的那几句）。 */
    pendingHints: [],
  };
}

/**
 * 取某个 Agent 的状态；没有 Agent（或 Agent 不是对象）时用进程级默认状态。
 * @param {unknown} agent
 * @returns {ReturnType<typeof createState>}
 */
function stateOf(agent) {
  if (agent !== null && (typeof agent === 'object' || typeof agent === 'function')) {
    let state = states.get(agent);
    if (state === undefined) {
      state = createState();
      states.set(agent, state);
    }
    return state;
  }
  if (fallbackState === null) fallbackState = createState();
  return fallbackState;
}

/**
 * 把宿主的 logger 包成两个安全的方法：宿主没有 logger 时也不许炸。
 * @param {any} ctx
 */
function makeLogger(ctx) {
  const logger = ctx?.logger;
  return {
    warn(message) {
      try {
        if (typeof logger?.warn === 'function') logger.warn(message);
      } catch { /* ignore：记日志失败不许反过来影响主流程 */ }
    },
    info(message) {
      try {
        if (typeof logger?.info === 'function') logger.info(message);
        else if (typeof logger?.log === 'function') logger.log(message);
      } catch { /* ignore */ }
    },
    // ★ debug 通道（task-54 新增）：给「不影响用户、但值得留痕」的事用。
    //   宿主没有 debug 方法就当没写（不影响任何行为）。
    debug(message) {
      try {
        if (typeof logger?.debug === 'function') logger.debug(message);
      } catch { /* ignore */ }
    },
  };
}

/**
 * 读插件版本号；读不到就用 '0.0.0'（不许因此让插件加载失败）。
 * @returns {string}
 */
function readVersion() {
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
  } catch { /* ignore */ }
  return '0.0.0';
}

/**
 * 算数据目录：显式配置优先，否则 `<DSH_HOME>/storages/dsh-tool-visibility`（**不带 profile 子目录**）。
 *
 * ★ 为什么**不再拼 profile 子目录**：
 *   宿主进程里 `DSH_PROFILE` 不可靠（真机上根本没设），统计脚本与插件各拼一份
 *   profile 目录，就会出现「统计写 desktop/、插件读 default/」这种**静默失配** ——
 *   症状是「统计跑完了，插件一 token 没省」（插件读不到统计 → 判定层退回「全部常驻」）。
 *   两边统一用同一个绝对路径，这类失配就不存在了。
 *
 * @param {{dataDir?: string}} config
 * @returns {string}
 */
function resolveDataDir(config) {
  const explicit = typeof config?.dataDir === 'string' ? config.dataDir.trim() : '';
  if (explicit) return explicit;
  const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
  return path.join(home, 'storages', 'dsh-tool-visibility');
}

/**
 * 原子写 JSON：先写 .tmp 再 rename。写失败只 warn，**不许抛错**。
 * @param {string} file
 * @param {unknown} value
 * @param {{warn: (m: string) => void}} log
 */
function writeJsonAtomic(file, value, log) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    log.warn(`dsh-tool-visibility: 写 ${file} 失败（已忽略）：${String(error)}`);
  }
}

/**
 * 读统计数据；坏了就当没有（判定层会因此退回「全部常驻」，绝不误收）。
 *
 * 查找顺序（**正式位置在前，旧位置只作保底**）：
 *   ① `<dataDir>/policy.json`               —— 正式位置（scripts/audit-tools.mjs 就写这里）
 *   ② `<dataDir>/<DSH_PROFILE>/policy.json` —— 旧版带 profile 子目录的位置（保底兼容）
 *   ③ `<dataDir>/desktop/policy.json`       —— 旧版真机实际用过的那份（保底兼容）
 *
 * ★ 保底兼容的意义：**已经跑过统计的机器不用重跑统计就能立刻省上 token**。
 *   读到旧位置时把来源记进 boot.json 的 `learnedSource`（形如 `legacy-desktop`），
 *   并 warn 一句提醒重跑统计。
 *
 * ★ 读不出来（不存在 / 是坏 JSON / 读失败）一律当「没有统计数据」：
 *   判定层因此退回「全部常驻」——安全，但一 token 不省。
 *
 * @param {string} dataDir
 * @param {{warn: (m: string) => void}} log
 * @returns {{learned: ReturnType<typeof normalizeLearned>, source: string|null}}
 */
function loadLearned(dataDir, log) {
  /** @type {Array<{file: string, source: string}>} */
  const candidates = [];
  const seen = new Set();
  const push = (file, source) => {
    if (seen.has(file)) return;
    seen.add(file);
    candidates.push({ file, source });
  };

  push(path.join(dataDir, 'policy.json'), 'canonical');
  // 旧版带 profile 子目录的位置：DSH_PROFILE 不可靠，所以多试几个常见名字。
  const profile = process.env.DSH_PROFILE?.trim();
  if (profile && /^[A-Za-z0-9._-]+$/.test(profile)) {
    push(path.join(dataDir, profile, 'policy.json'), `legacy-${profile}`);
  }
  push(path.join(dataDir, 'desktop', 'policy.json'), 'legacy-desktop');

  for (const candidate of candidates) {
    let exists = false;
    try {
      exists = fs.existsSync(candidate.file);
    } catch {
      exists = false;
    }
    if (!exists) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(candidate.file, 'utf8'));
      const learned = normalizeLearned(raw);
      if (learned === null) {
        log.warn(`dsh-tool-visibility: ${candidate.file} 形状不认识，当作没有统计数据（全部常驻）`);
        return { learned: null, source: null };
      }
      if (candidate.source !== 'canonical') {
        log.warn(`dsh-tool-visibility: 统计取自旧位置 ${candidate.file}（${candidate.source}）——重跑 scripts/audit-tools.mjs 会写进正式位置`);
      }
      return { learned, source: candidate.source };
    } catch (error) {
      log.warn(`dsh-tool-visibility: 读 ${candidate.file} 失败，当作没有统计数据：${String(error)}`);
      return { learned: null, source: null };
    }
  }
  return { learned: null, source: null };
}

/* ─────────────────── 统计快照：运行时**最新**那份（2026-12-07 task-34） ─────────────────── */

/**
 * 统计路由：设置页从它拿「此刻磁盘上那份统计快照」+ 上次统计结果。
 *
 * ★★ 为什么必须有它（这就是「统计列表不对」的根因，用户 2026-12-07 亲自发现的）：
 *   设置页的统计面板原先读的是**构建时烘进产物**的那份快照
 *   （lib/client.js 的 __DT_SNAPSHOT__，来源是 scripts/usage-raw.json）。
 *   那份数据是**构建那台机器**、**构建那一刻**的 —— 用户后来重跑过统计
 *   （磁盘上的 policy.json 已经是新的）也没用：页面显示的仍是那份旧快照。
 *   ⇒ 现在页面打开时向宿主要一次**此刻**磁盘上那份，页面**优先**用它；
 *     烘进去那份只作**兜底**（拿不到时页面照常显示点东西，不白屏）。
 *
 * ★ 为什么单独开一条路由，而不是挂在设置路由（/dsh-tool-visibility/settings）的返回里：
 *   设置路由的响应体在 lib/settings-route.js 里拼（那份文件本轮不在写区里）。
 *   这里另开一条，只干「读快照 / 读写上次统计结果」这一件事 —— 互不干扰。
 */
export const STATS_ROUTE_PATH = '/dsh-tool-visibility/stats';

/**
 * 落盘的「上次统计结果」文件名（与 policy.json 同级）。
 *
 * ★ 它是**新文件**，不碰 policy.json —— 后者是 scripts/audit-tools.mjs 的产物（只读）。
 */
export const STATS_SNAPSHOT_FILE = 'stats-snapshot.json';

/* ★★ 2026-12-10（t18，用户拍板）：这里原来有 learnedToStatsSnapshot（policy.json ⇒ 页面快照）。
 *
 * 删掉它的理由（为什么已经走不到 / 还有谁引用）：
 *   · 它唯一的生产调用点是统计路由 GET 的 `snapshot` 键；t14 已经把前端对那个键的消费者
 *     全删了（页面统计只认按天表），这一单再把路由那个死字段收掉 ⇒ 它没有任何调用点了。
 *   · 另一个引用是 scripts/verify-stats-source.mjs 的 import —— 同一单里已改成
 *     「断言路由不再返回 snapshot 键」，不再 import 它。
 *   ⇒ 留着它就是留一条「policy.json 还能当统计源」的岔路，下一个人会照着它接回去。
 */

/**
 * 把「上次统计结果」规整成页面要的形状；形状不认识 ⇒ null（当作没统计过）。
 *
 * ★ 落盘的文件是**外部写进来的**（也可能是手改坏的）⇒ 每一项都要校验，
 *   不许把坏数据原样喂给页面（页面不许显示编出来的数）。
 *
 * @param {unknown} value
 * @returns {{generatedAt: string, statsGeneratedAt: string, windowDays: number,
 *            calls: number, tools: number, sessions: number, top: {name: string, calls: number}[]}|null}
 */
export function normalizeStatsResult(value) {
  if (!value || typeof value !== 'object') return null;
  const source = /** @type {Record<string, unknown>} */ (value);
  const generatedAt = typeof source.generatedAt === 'string' ? source.generatedAt : '';
  const statsGeneratedAt = typeof source.statsGeneratedAt === 'string' ? source.statsGeneratedAt : '';
  const windowDays = Number(source.windowDays);
  const calls = Number(source.calls);
  const tools = Number(source.tools);
  const sessions = Number(source.sessions);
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
  return {
    generatedAt,
    statsGeneratedAt,
    windowDays: Number.isFinite(windowDays) && windowDays > 0 ? windowDays : 0,
    calls: Number.isFinite(calls) && calls > 0 ? Math.floor(calls) : 0,
    tools: Number.isFinite(tools) && tools > 0 ? Math.floor(tools) : top.length,
    sessions: Number.isFinite(sessions) && sessions > 0 ? Math.floor(sessions) : 0,
    top,
  };
}

/**
 * 读「上次统计结果」（<dataDir>/stats-snapshot.json）。
 *
 * ★ 三种情况都**不许崩**：
 *   ① 文件不存在 ⇒ 返回 null（页面退回「还没统计过」—— 这是正常路径，不 warn）；
 *   ② 是坏 JSON ⇒ 返回 null + **warn 一句**（不许静默吞：用户会以为统计没存上）；
 *   ③ 形状不认识 ⇒ 返回 null + warn 一句。
 *
 * @param {string} dataDir
 * @param {{warn: (m: string) => void}} log
 */
export function readStatsResult(dataDir, log) {
  const file = path.join(dataDir, STATS_SNAPSHOT_FILE);
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    // ★ 不存在 = 还没统计过（正常路径，不吵）。
    return null;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    log.warn(`dsh-tool-visibility: ${file} 是坏 JSON，当作「还没统计过」：${String(error)}`);
    return null;
  }
  const result = normalizeStatsResult(parsed);
  if (!result) {
    log.warn(`dsh-tool-visibility: ${file} 的形状不认识，当作「还没统计过」`);
  }
  return result;
}

/**
 * 写「上次统计结果」（原子写：先写 .tmp 再 rename）。
 *
 * ★ 写盘失败**只 warn**（页面已经显示出来了，不许因为存不上就把这次统计作废）。
 *
 * @param {string} dataDir
 * @param {unknown} value
 * @param {{warn: (m: string) => void}} log
 * @returns {boolean} 写成了就是 true
 */
export function writeStatsResult(dataDir, value, log) {
  const result = normalizeStatsResult(value);
  if (!result) {
    log.warn('dsh-tool-visibility: 统计结果形状不认识，没有落盘');
    return false;
  }
  const file = path.join(dataDir, STATS_SNAPSHOT_FILE);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (error) {
    log.warn(`dsh-tool-visibility: 写 ${file} 失败（统计结果没存上，页面显示不受影响）：${String(error)}`);
    return false;
  }
}

/** 本机回环判定（抄 lib/settings-route.js 的 isLoopback —— 只接受本机来的请求）。 */
function isLoopbackRequest(req) {
  const remote = req && req.socket ? req.socket.remoteAddress : undefined;
  return remote === undefined
    || remote === '127.0.0.1'
    || remote === '::1'
    || remote === '::ffff:127.0.0.1';
}

/** 读一个 JSON 请求体（上限 256 KB —— 统计结果很小，够用）。 */
function readJsonRequestBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 256 * 1024) reject(new Error('body too large'));
    });
    req.on('end', () => {
      if (raw.trim() === '') return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

/** 统计路由缺省返回几天（与设置页下拉框的默认值一致）。 */
export const STATS_DAYS_DEFAULT = 5;

/** 统计路由允许的天数上限（存 10 天，也只允许取 10 天）。 */
export const STATS_DAYS_MAX = 10;

/**
 * 从请求里读 `?days=N`（**夹在 1~10**，缺省 5）。
 *
 * ★ 为什么必须夹：天数直接进按天窗口 —— 不夹的话 `?days=0` / `?days=-3` / `?days=999`
 *   会算出乱七八糟的窗口（那正是「界面显示的东西对不上」的同类问题）。
 * ★ 读不到 / 不是数字 ⇒ 缺省 5（**不抛错**）。
 *
 * @param {any} req 宿主 webServer 传进来的请求
 * @returns {number} 1~10
 */
export function readStatsDaysParam(req) {
  const raw = typeof req?.url === 'string' ? req.url : '';
  const cut = raw.indexOf('?');
  const query = cut >= 0 ? raw.slice(cut + 1) : '';
  let value = null;
  if (query) {
    try {
      value = new URLSearchParams(query).get('days');
    } catch {
      value = null;
    }
  }
  // ★ 「没给」与「给了 0」是两回事：
  //   没给（null / 空串）⇒ 缺省 5；给了 0 ⇒ 夹到 1。
  //   （Number(null) 是 0 —— 不先判空的话，缺省会变成 1 天。）
  if (value === null || value === undefined || String(value).trim() === '') {
    return STATS_DAYS_DEFAULT;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) return STATS_DAYS_DEFAULT;
  return Math.min(STATS_DAYS_MAX, Math.max(1, Math.floor(n)));
}

/**
 * 把「扫描进度」整成 /stats 返回里那个 **scan 字段**（形状固定）。
 *
 * ★ 形状永远是这四个键（页面那边直接按它算「还剩约 N 秒」）：
 *   { inProgress: boolean, processed: number, total: number, startedAt: number|null }
 *   - `inProgress` = 现在是不是正在扫；
 *   - `processed`  = 已经读完几个会话文件；
 *   - `total`      = 这一次要读几个（跳过的文件不算）；
 *   - `startedAt`  = 这一次扫描开始的时刻（毫秒；没在扫就是 null）。
 *
 * ★ **拿不到就降级，绝不让整个 /stats 请求失败**：
 *   进度源没加载（不是函数）/ 抛错 / 返回的形状不对 ⇒ 一律回
 *   `{ inProgress: false, processed: 0, total: 0, startedAt: null }`
 *   （页面据此显示「没在扫」⇒ 不弹浮窗，而不是整页报错）。
 *
 * @param {(() => object)|null|undefined} read 读进度的函数（默认 = tool-usage-stats 的 getScanProgress）
 * @returns {{inProgress: boolean, processed: number, total: number, startedAt: number|null}}
 */
export function pickScanProgress(read) {
  const fallback = { inProgress: false, processed: 0, total: 0, startedAt: null };
  try {
    if (typeof read !== 'function') return fallback;
    const raw = read();
    if (!raw || typeof raw !== 'object') return fallback;
    const num = (value) => {
      // ★ null / undefined / 空串 = 「没有这个数」⇒ 归 null（**不是 0**：
      //   startedAt 是 null 才表示「没在扫」，0 会被页面当成 1970 年那次扫描）。
      if (value === null || value === undefined || value === '') return null;
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    };
    const processed = num(raw.processed);
    const total = num(raw.total);
    const startedAt = num(raw.startedAt);
    return {
      inProgress: raw.inProgress === true,
      processed: processed === null ? 0 : processed,
      total: total === null ? 0 : total,
      startedAt: startedAt === null ? null : startedAt,
    };
  } catch {
    return fallback;
  }
}

/**
 * 造统计路由的处理器（导出来是为了自检能直接调它，不必起宿主）。
 *
 * ★ GET  返回 `{ ok, stats, daily, scan }`：
 *   - ★★ 2026-12-10（t18）：**没有 snapshot 了**（采集快照那个死字段已收 —— 页面只认按天表）；
 *   - `stats`    = 上次统计结果（<dataDir>/stats-snapshot.json；没有就是 null）；
 *   - `daily`    = **按天明细**（`?days=N`，缺省 5、夹在 1~10）——
 *     设置页按「今天往前数 N 天」算排行靠它（2026-12-08 task-37）。
 *     ★ 读不到统计文件时它是**空结构**（不抛错），其余字段一个字不变。
 *   - `scan`     = **扫描进度**（2026-12-08 task-23）——
 *     形状固定 `{ inProgress, processed, total, startedAt }`；
 *     拿不到进度（模块没加载 / 抛错）时降级成「没在扫」，**不许**让整个请求失败。
 * ★ POST 收 `{ result }` ⇒ 落盘到 <dataDir>/stats-snapshot.json。
 *
 * ★ 每次 GET 都**现读磁盘**（不在启动时缓存）：用户重跑统计后立刻刷新页面就能看到新的。
 *
 * @param {{dataDir: string, log: {warn: (m: string) => void, info?: (m: string) => void},
 *          getScanProgress?: (() => object)|null,
 *          ctx?: any, gate?: (request: any) => any}} opts
 *   ★ `getScanProgress` 只给自检用（模拟「正在扫」/「抛错」/「模块没加载」）；
 *     不传 ⇒ 用 tool-usage-stats 里那个真的 getScanProgress()。
 *   ★ `ctx` 是宿主 context（有它 ⇒ 统计路由有门锁）；`gate` 是门锁的自检注入口。
 *     两者都没有 ⇒ 内嵌/自检用法（不进网络），不设门锁。
 */
export function createStatsRouteHandler(opts) {
  const dataDir = opts?.dataDir;
  const log = opts?.log || { warn: () => {} };
  // ★★ 宿主准入层（2026-12-10，t12）：统计路由也是**裸 webServer 上的 exact 路由**，
  //   宿主自己那道围栏（长在 /api 前缀上）**根本看不到它** ⇒ 必须在第一行问宿主那道闸
  //   （实测过：无凭据访问这条路由能拿到 200 + 完整统计数据）。
  //   闸**复用** lib/settings-route.js 的 resolveHostGate（**不复制一份**）：
  //   老锁 requestRejection 优先、新锁 admit 次之、两把都没有 ⇒ undefined。
  //   ★ opts.ctx 由 registerStatsRoute 传入（生产路径一定有）；opts.gate 是自检注入口。
  //   ★ 两者都没有 ⇒ 这是**内嵌/自检**用法（不进网络），不设门锁（自检脚本直接造处理器）。
  const hostCtx = opts?.ctx;
  // ★ 这条路由的**生命周期账本**（2026-12-13，t34）：注册/释放/读数都走它
  //   （一个写者 ⇒ 状态只有一处说法；内容没变就不写 ⇒ 稳态零写入）。
  //   没传（自检直接造处理器）⇒ 自己建一个（不写盘：没有明确的目录就不写）。
  const lifecycle = opts?.lifecycle || createRouteLifecycle({
    ctx: hostCtx,
    route: { kind: 'exact', path: STATS_ROUTE_PATH },
    label: 'stats',
    fileName: ROUTE_DIAG_FILES.stats,
    dataDir: opts?.diagDataDir ?? opts?.dataDir,
  });
  const injectedGate = typeof opts?.gate === 'function' ? opts.gate : null;
  const gateRequired = Boolean(hostCtx) || Boolean(injectedGate);
  // ★ 扫描进度源（2026-12-08 task-23）：默认就是 tool-usage-stats 的 getScanProgress()。
  //   ★ 路由**不缓存**：每次 GET 现读一次（扫描在跑 ⇒ 页面轮询能看到进度在走）。
  //   ★ 显式传了 opts.getScanProgress（哪怕是 null）就用它 —— 那是自检的注入点。
  const progressSource = (opts && 'getScanProgress' in opts)
    ? opts.getScanProgress
    : () => getScanProgress();
  const handler = (req, res, peer) => {
    const send = (status, payload) => {
      res.statusCode = status;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify(payload));
    };

    // ★★★ 宿主准入层：**第一行就问**，问不到就拒（2026-12-10，t12）★★★
    //   拒绝时**原样回状态码 + 最小 JSON**：不读 body、不读盘、不写盘、一个统计字节都不回。
    //
    // ★★ 2026-12-13（t9）：**宿主已经准入过（peer 在手）⇒ 不再问第二遍** ——
    //   宿主的 webServer 在把请求交给路由**之前**就自己判过一次准入
    //   （路由默认策略 'required' ⇒ 必须有一个活着的 Peer 才轮到 handler），
    //   并把那个 Peer 作为**第三个参数**递给 handler ⇒ 手里有 peer = 宿主已经放行。
    //   ★ 为什么以前统计页是空的（真机实测：带合法浏览器 Cookie 请求 /stats ⇒ 403 host-rejected）：
    //     真因**不是**「请求形状不对」（那个猜测已被真机否证，见 lib/settings-route.js 那段）——
    //     而是插件**第二次去问**宿主那道闸，而宿主那道闸**从插件自己的作用域调不通**：
    //     ① 宿主只在注入作用域里声明 connection.authentication
    //        （dsh-client-connection/lib/index.js:740 `ctx.inject(["connection.authentication"], …)`）；
    //     ② admit() 读的是**服务代理**上的 `this.authentication`（同文件 :422）；
    //     ③ 代理按**使用点（插件自己的作用域）**再解析那个属性（cordis/lib/index.js:136）
    //        ⇒ 插件作用域从没声明过它 ⇒ cordis 抛
    //           `cannot get property "connection.authentication" without inject`
    //     ⇒ 插件的门锁包装器按 fail-closed 变成 403 ⇒ 统计页整页空。
    //     ★ 真机复现的**原始异常栈**（逐字）：docs/measurements/2026-12-13-403取证.md
    //     ★ 根因结论 + 证据：**RC-2026-1213-01**（根因账本 docs/measurements/root-causes.md）
    //   ⇒ 现在：有 peer 就信宿主那道（它已经判过了）；
    //     没有 peer（老宿主不传 / 自检注入口）⇒ 仍旧问宿主那道闸
    //     （闸的实现与设置路由**共用同一份**，见 lib/settings-route.js 的 resolveHostGate）。
    //   ★ 与设置路由**同一口径**（lib/settings-route.js 的 handler 也是这么写的）。
    if (gateRequired && !peer) {
      const gate = injectedGate || resolveHostGate(hostCtx);
      if (!gate) {
        // ★ 宿主在、但两把锁都没有 ⇒ 没人能判定「这个请求准不准」⇒ **宁可拒绝**。
        return send(503, {
          ok: false,
          error: 'no-host-gate',
          detail: '宿主没有提供准入闸（connection.requestRejection / connection.admit 都没有），无法判定请求是否获准；已拒绝。',
        });
      }
      let rejection;
      try {
        rejection = gate(req);
      } catch {
        // ★ 闸自己抛错 = 它**没有准入**任何东西 ⇒ 当拒绝（fail-closed）。
        rejection = 403;
      }
      // ★ fail-closed：只有 undefined / null 才放行，其它任何返回值一律当拒绝。
      if (rejection !== undefined && rejection !== null) {
        const status = (Number.isInteger(rejection) && rejection >= 400 && rejection <= 599) ? rejection : 403;
        return send(status, {
          ok: false,
          error: status === 401 ? 'host-login-required' : 'host-rejected',
          detail: status === 401
            ? '这个请求没有通过宿主的准入闸（401）：需要先登录 DSH，请重新打开 dsh web 启动时打印的那个网址。'
            : '这个请求没有通过宿主的准入闸（403）：宿主判定这个请求的来源不受信任，已拒绝。',
        });
      }
    }

    try {
      if (!isLoopbackRequest(req)) return send(403, { ok: false, error: 'loopback-only' });
      if (req.method === 'GET') {
        // ★★ 2026-12-10（t18，用户拍板）：**不再返回 snapshot 键**（采集快照）。
        //   t14 已经把页面侧的消费者全删了（统计只认按天表）⇒ 这个键是**死字段**：
        //   留着不但白算一遍 policy.json，还会让下一个人以为「采集快照仍是数据源之一」。
        const stats = readStatsResult(dataDir, log);
        // ★★ 2026-12-08（task-37）：**按天明细**也一起返回 ——
        //   设置页按用户选的天数（**从昨天往前数，不含当天**）算排行，不必再从汇总里反推。
        //   ★ 读不到 tool-usage-stats.json 时 daily 是**空结构**（不抛错），
        //     snapshot / stats 一个字不变 ⇒ 老客户端不受影响。
        const daily = getToolUsageRecentDays(dataDir, readStatsDaysParam(req));
        // ★★ 2026-12-08（task-23）：**扫描进度**也一起返回 ——
        //   形状固定；进度源抛错 / 没加载 ⇒ 降级成「没在扫」（整个请求照样 200）。
        const scan = pickScanProgress(progressSource);
        // ★★ 2026-12-13（t10 审查 F3）：统计路由**写自己的诊断读数** ——
        //   「这次回的是哪份数据、门锁那一轮判了什么」也落一份，省得只查设置路由那份。
        //   ★ 写在哪：**自己的文件名**（stats-route-diag.json，别覆盖设置路由那份）
        //     ＋ 同一个「没有明确目录就不写」的口径（见 resolveDiagDataDir）
        //     ⇒ 自检（临时 dataDir）碰不到生产目录。
        // ★ 走**账本**这一个写者（与设置路由同一份实现 ⇒ 状态与读数只有一处说法）。
        lifecycle.write({
          kind: 'stats-get',
          gate: peer ? 'host-peer' : 'plugin-gate',
          statsPresent: Boolean(stats),
          dailyDays: Array.isArray(daily?.days) ? daily.days.length : 0,
          dailyWindowDays: daily?.windowDays ?? null,
          dailyUpdatedAt: daily?.updatedAt || '',
          dailyLastRunAt: daily?.lastRunAt || '',
          scanInProgress: scan?.inProgress === true,
        });
        return send(200, { ok: true, stats, daily, scan });
      }
      if (req.method === 'POST') {
        void readJsonRequestBody(req)
          .then((body) => {
            const incoming = body && typeof body === 'object' ? body.result ?? body : null;
            const result = normalizeStatsResult(incoming);
            if (!result) return send(400, { ok: false, error: 'bad-stats-result' });
            const written = writeStatsResult(dataDir, result, log);
            return send(200, { ok: true, saved: written });
          })
          .catch((error) => send(400, { ok: false, error: 'bad-json', detail: String(error) }));
        return undefined;
      }
      res.setHeader('allow', 'GET, POST');
      return send(405, { ok: false, error: 'method-not-allowed' });
    } catch (error) {
      log.warn(`dsh-tool-visibility: 统计路由出错：${String(error)}`);
      return send(500, { ok: false, error: 'stats-route-failed' });
    }
  };
  return handler;
}

/**
 * 把统计路由挂到宿主的 webServer 上（**异步重试** —— 跟设置路由一个节奏）。
 *
 * ★ webServer 不在 inject 里（静态 inject 写进去的话，宿主没装 web 服务时整个插件会加载失败）
 *   ⇒ 用 ctx.get('webServer') 取，取不到就重试（照抄 lib/settings-route.js 的做法）。
 *
 * @param {any} ctx
 * @param {{dataDir: string, log: object}} opts
 */
export function registerStatsRoute(ctx, opts) {
  const log = opts?.log || { warn: () => {} };
  // ★ 这条路由的**生命周期账本**（2026-12-13，t34）：
  //   注册成功/失败、被释放、取数链读数**都走它**（一个写者 ⇒ 状态只有一处说法；
  //   内容没变就不写 ⇒ 稳态零写入）。
  const lifecycle = createRouteLifecycle({
    ctx,
    route: { kind: 'exact', path: STATS_ROUTE_PATH },
    label: 'stats',
    fileName: ROUTE_DIAG_FILES.stats,
    instanceId: typeof opts?.instanceId === 'string' && opts.instanceId.trim()
      ? opts.instanceId.trim()
      : createPluginInstanceId(),
    dataDir: opts?.diagDataDir ?? opts?.dataDir,
  });
  // ★ 把宿主 ctx 传进去 ⇒ 统计路由**有门锁**（生产路径永远有；
  //   没有 ctx 的直接造处理器只出现在自检/内嵌用法里，不进网络）。
  const handler = createStatsRouteHandler({
    dataDir: opts?.dataDir,
    // ★ 诊断读数写在哪（2026-12-13，t10 审查 F3）：**与设置路由同一个口径** ——
    //   显式给了就写（生产给的是插件自己的状态目录），没给就不写。
    diagDataDir: opts?.diagDataDir,
    log,
    ctx,
    lifecycle,
  });
  const route = { kind: 'exact', path: STATS_ROUTE_PATH, handler };
  const MAX_ATTEMPTS = 30;
  const RETRY_MS = 2000;
  let attempt = 0;
  let state = { registered: false, reason: 'not-tried' };
  const tryRegister = () => {
    attempt += 1;
    const webServer = optionalService(ctx, 'webServer');
    if (!webServer || typeof webServer.register !== 'function') {
      if (attempt >= MAX_ATTEMPTS) {
        log.warn('dsh-tool-visibility: 宿主始终没有 webServer 服务，统计路由未注册（页面退回构建期烘进去那份快照）');
        state = { registered: false, reason: 'no-webServer' };
        lifecycle.markFailed('no-webServer');
        return;
      }
      // ★ 用全局 setTimeout，不要碰 ctx.setTimeout（那是宿主 timer 服务的，不在 inject 里会抛）。
      setTimeout(tryRegister, RETRY_MS);
      return;
    }
    try {
      if (typeof ctx?.effect === 'function') {
        // ★ 官方写法（cordis-tutorial/02-lifecycle-and-effects.md）：
        //   「acquire it inside ctx.effect() and return a disposer that releases it.」
        //   —— 插件卸载时宿主会调那个 disposer（路由被摘掉）⇒ 那一刻如实记一笔。
        ctx.effect(() => {
          const dispose = webServer.register(route);
          return () => {
            try { dispose(); } finally { lifecycle.markReleased(); }
          };
        }, 'dsh-tool-visibility: stats route');
      } else {
        webServer.register(route);
      }
      log.info?.('dsh-tool-visibility: 统计路由已注册', { path: STATS_ROUTE_PATH });
      state = { registered: true, attempt };
      lifecycle.markRegistered({ attempt });
    } catch (error) {
      log.warn(`dsh-tool-visibility: 统计路由注册失败：${String(error)}`);
      state = { registered: false, reason: String(error) };
      lifecycle.markFailed(String(error));
    }
  };
  tryRegister();
  return {
    get registered() { return state.registered; },
    get reason() { return state.reason; },
    get attempt() { return state.attempt; },
    // ★ 这条路由**此刻**还在不在（与设置路由同一口径：释放 ⇒ false）。
    get reachable() { return lifecycle.reading().reachable; },
    get instanceId() { return lifecycle.instanceId; },
    path: STATS_ROUTE_PATH,
    handler,
  };
}

/* ═══════════════ 显示顺序快照：设置页的**顺序快照**落盘 + 路由（2026-12-14 t1） ═══════════════ */

/**
 * 显示顺序快照的路由（浏览器半侧 fetch 它：读/写设置页的顺序快照）。
 *
 * ★ 这条路由只干一件事：**读/写设置页的显示顺序快照**。
 *   不跟设置路由（配置读写）混、也不跟统计路由（统计数据）混 ——
 *   **一条路由一件事**（否则下一个人会以为「顺序」也能从设置路由里写）。
 * ★ 与 lib/settings-page.js 里的 DISPLAY_ORDER_ROUTE_PATH 是**同一个值**，但那是两份：
 *   浏览器半侧是 classic script（构建脚本会剥掉 import，没法共享同一个模块）。
 *   scripts/verify-display-order.mjs 每次都比对这两个常量 + 两边的规整口径。
 */
export const DISPLAY_ORDER_ROUTE_PATH = '/dsh-tool-visibility/display-order';

/**
 * 落盘的「显示顺序快照」文件名（与 stats-snapshot.json 同级）。
 *
 * ★ 用户 2026-12-14 拍板：设置页的顺序是**一份快照** ——
 *   **排序快照的来源是统计数据，没有统计数据就没有快照**；
 *   **打开只读，不重算** —— 只有点「统计」/「保存」成功后才重算并落盘。
 */
export const DISPLAY_ORDER_FILE = 'display-order.json';

/**
 * 把一份顺序快照规整成页面要的形状（形状不认识 ⇒ null = 「没有」）。
 *
 * ★ 这份快照是**外部写进来的**（也可能是手改坏的）⇒ 每一项都要校验，
 *   不许把坏数据原样喂给页面（页面不许显示编出来的东西）。
 *
 * ★ 与 lib/settings-page.js 的 normalizeDisplayOrder **同一份口径**（浏览器半侧是
 *   classic script，没法共享同一个模块 ⇒ scripts/verify-display-order.mjs 逐条比对）。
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
  const tools = {};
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
 * 读「上次落盘的顺序快照」（<dataDir>/display-order.json）。
 *
 * ★ 三种情况都**不许崩**：
 *   ① 文件不存在 ⇒ 返回 null（页面退回「打开时用当前数据算一次」—— 正常路径，不 warn）；
 *   ② 是坏 JSON ⇒ 返回 null + **warn 一句**（不许静默吞：用户会以为快照存上了）；
 *   ③ 形状不认识 ⇒ 返回 null + warn 一句。
 *
 * @param {string} dataDir
 * @param {{warn: (m: string) => void}} log
 */
export function readDisplayOrder(dataDir, log) {
  const file = path.join(dataDir, DISPLAY_ORDER_FILE);
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    // ★ 不存在 = 还没落盘过（正常路径，不吵）。
    return null;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    log.warn(`dsh-tool-visibility: ${file} 是坏 JSON，当作「还没有顺序快照」：${String(error)}`);
    return null;
  }
  const order = normalizeDisplayOrder(parsed);
  if (!order) log.warn(`dsh-tool-visibility: ${file} 的形状不认识，当作「还没有顺序快照」`);
  return order;
}

/**
 * 写「顺序快照」（原子写：先写 .tmp 再 rename）。
 *
 * ★ 写盘失败**只 warn**（页面已经显示出新顺序了，不许因为存不上就把这次重算作废）。
 *
 * @param {string} dataDir
 * @param {unknown} value
 * @param {{warn: (m: string) => void}} log
 * @returns {boolean} 写成了就是 true
 */
export function writeDisplayOrder(dataDir, value, log) {
  const order = normalizeDisplayOrder(value);
  if (!order) {
    log.warn('dsh-tool-visibility: 顺序快照形状不认识，没有落盘');
    return false;
  }
  const file = path.join(dataDir, DISPLAY_ORDER_FILE);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(order, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (error) {
    log.warn(`dsh-tool-visibility: 写 ${file} 失败（顺序快照没存上，页面显示不受影响）：${String(error)}`);
    return false;
  }
}

/**
 * 造显示顺序路由的处理器（导出来是为了自检能直接调它，不必起宿主）。
 *
 * ★ GET  返回 `{ ok, order }`：order = 上次落盘的那份（没有就是 null）。
 * ★ POST 收 `{ order }` ⇒ 落盘到 <dataDir>/display-order.json。
 * ★ 每次 GET 都**现读磁盘**（不在启动时缓存）：用户点过「统计」「保存」后立刻刷新页面就能看到新的。
 *
 * @param {{dataDir: string, log: {warn: (m: string) => void, info?: (m: string) => void},
 *          ctx?: any, gate?: (request: any) => any}} opts
 *   ★ `ctx` 是宿主 context（有它 ⇒ 这条路由有门锁）；`gate` 是门锁的自检注入口。
 *     两者都没有 ⇒ 内嵌/自检用法（不进网络），不设门锁。
 */
export function createDisplayOrderRouteHandler(opts) {
  const dataDir = opts?.dataDir;
  const log = opts?.log || { warn: () => {} };
  // ★★ 宿主准入层（与统计路由**同一口径**，2026-12-12 t12）：
  //   这条路由也是**裸 webServer 上的 exact 路由**，宿主自己那道围栏（长在 /api 前缀上）
  //   **根本看不到它** ⇒ 有 peer（宿主已经准入过）就信它；没有 peer 才问宿主那道闸；
  //   两把都没有 ⇒ 宁可拒绝（fail-closed）。
  const hostCtx = opts?.ctx;
  const injectedGate = typeof opts?.gate === 'function' ? opts.gate : null;
  const gateRequired = Boolean(hostCtx) || Boolean(injectedGate);
  const handler = (req, res, peer) => {
    const send = (status, payload) => {
      res.statusCode = status;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify(payload));
    };

    if (gateRequired && !peer) {
      const gate = injectedGate || resolveHostGate(hostCtx);
      if (!gate) {
        return send(503, {
          ok: false,
          error: 'no-host-gate',
          detail: '宿主没有提供准入闸（connection.requestRejection / connection.admit 都没有），无法判定请求是否获准；已拒绝。',
        });
      }
      let rejection;
      try {
        rejection = gate(req);
      } catch {
        rejection = 403;
      }
      if (rejection !== undefined && rejection !== null) {
        const status = (Number.isInteger(rejection) && rejection >= 400 && rejection <= 599) ? rejection : 403;
        return send(status, {
          ok: false,
          error: status === 401 ? 'host-login-required' : 'host-rejected',
          detail: status === 401
            ? '这个请求没有通过宿主的准入闸（401）：需要先登录 DSH，请重新打开 dsh web 启动时打印的那个网址。'
            : '这个请求没有通过宿主的准入闸（403）：宿主判定这个请求的来源不受信任，已拒绝。',
        });
      }
    }

    try {
      if (!isLoopbackRequest(req)) return send(403, { ok: false, error: 'loopback-only' });
      if (req.method === 'GET') {
        const order = readDisplayOrder(dataDir, log);
        return send(200, { ok: true, order });
      }
      if (req.method === 'POST') {
        void readJsonRequestBody(req)
          .then((body) => {
            const incoming = body && typeof body === 'object' ? body.order ?? body : null;
            if (!normalizeDisplayOrder(incoming)) {
              return send(400, { ok: false, error: 'bad-display-order' });
            }
            const written = writeDisplayOrder(dataDir, incoming, log);
            return send(200, { ok: true, saved: written });
          })
          .catch((error) => send(400, { ok: false, error: 'bad-json', detail: String(error) }));
        return undefined;
      }
      res.setHeader('allow', 'GET, POST');
      return send(405, { ok: false, error: 'method-not-allowed' });
    } catch (error) {
      log.warn(`dsh-tool-visibility: 显示顺序路由出错：${String(error)}`);
      return send(500, { ok: false, error: 'display-order-route-failed' });
    }
  };
  return handler;
}

/**
 * 把显示顺序路由挂到宿主的 webServer 上（**异步重试** —— 跟统计路由一个节奏）。
 *
 * @param {any} ctx
 * @param {{dataDir: string, log: object}} opts
 */
export function registerDisplayOrderRoute(ctx, opts) {
  const log = opts?.log || { warn: () => {} };
  const handler = createDisplayOrderRouteHandler({
    dataDir: opts?.dataDir,
    log,
    ctx,
  });
  const route = { kind: 'exact', path: DISPLAY_ORDER_ROUTE_PATH, handler };
  const MAX_ATTEMPTS = 30;
  const RETRY_MS = 2000;
  let attempt = 0;
  let state = { registered: false, reason: 'not-tried' };
  const tryRegister = () => {
    attempt += 1;
    const webServer = optionalService(ctx, 'webServer');
    if (!webServer || typeof webServer.register !== 'function') {
      if (attempt >= MAX_ATTEMPTS) {
        log.warn('dsh-tool-visibility: 宿主始终没有 webServer 服务，显示顺序路由未注册（页面退回「打开时用当前数据算一次」）');
        state = { registered: false, reason: 'no-webServer' };
        return;
      }
      setTimeout(tryRegister, RETRY_MS);
      return;
    }
    try {
      if (typeof ctx?.effect === 'function') {
        ctx.effect(() => webServer.register(route), 'dsh-tool-visibility: display order route');
      } else {
        webServer.register(route);
      }
      log.info?.('dsh-tool-visibility: 显示顺序路由已注册', { path: DISPLAY_ORDER_ROUTE_PATH });
      state = { registered: true, attempt };
    } catch (error) {
      log.warn(`dsh-tool-visibility: 显示顺序路由注册失败：${String(error)}`);
      state = { registered: false, reason: String(error) };
    }
  };
  tryRegister();
  return {
    get registered() { return state.registered; },
    get reason() { return state.reason; },
    get attempt() { return state.attempt; },
    path: DISPLAY_ORDER_ROUTE_PATH,
    handler,
  };
}

/**
 * 一份**空**的宿主工具视图（适配层读不到时的兜底形状）。
 *
 * ★ 为什么要有它：适配层本身不抛错，但调用方要处理「压根没有宿主工具服务」的情况
 *   （自检环境、老到没有工具表的宿主）⇒ 给一个形状一致的空读数，
 *   调用方只判字段、不判 null（少一处分支、少一处漏判）。
 *
 * @param {string} [error] 读不到的原因（写进 error 字段，排障时一眼看出）
 * @returns {object}
 */
function emptyHostView(error) {
  return {
    line: 'none',
    source: 'none',
    visible: [],
    restrictable: [],
    known: [],
    definitions: new Map(),
    resolvedDefinitions: new Map(),
    conditional: [],
    // ★ null = 「宿主说真能调起来」这件事**不可知** ⇒ 调用方不许据此筛掉任何工具。
    executableNames: null,
    error: error ?? null,
  };
}

/**
 * 读某个作用域的**宿主工具视图**（两条宿主线收敛成同一份形状）。
 *
 * ★ 这一层是 lib/index.js 里**唯一**允许碰宿主工具表的地方
 *   （底层是 lib/host-tools.js 的 readHostToolView）。
 *   ★ fail-open 是硬规矩：适配层抛错也不许带崩调用方 ⇒ 这里兜成一份空读数，
 *   调用方按「什么都不知道」处理（不收窄、不改可见集）。
 *
 * @param {any} tools 宿主的 tools 服务（ctx.tools 或 agent.ctx.tools）
 * @param {any} agent 当前会话（老线当 scope 传给宿主；新线当 registry 的作用域）
 * @param {{persistedNames?: string[]}} [options]
 * @returns {object} 适配层那份读数（形状见 lib/host-tools.js 文件头）
 */
function hostViewOf(tools, agent, options) {
  try {
    const view = readHostToolView(tools, agent, options ?? {});
    if (!view || typeof view !== 'object') return emptyHostView('宿主工具视图读不到');
    return view;
  } catch (error) {
    return emptyHostView('读宿主工具视图失败：' + String(error));
  }
}

/**
 * 这一份视图**是不是真的从宿主作用域读到的**（而不是退化成 schemas 兜底）。
 *
 * ★ 为什么要有这个判据：适配层在「view 读不到」时会退到 schemas 兜底（老宿主的退化路）。
 *   那条路上**没有作用域概念**（拿不到「这个会话看得见哪些」）⇒
 *   收窄判定**不能**拿它当「这个会话的可收名单」用（会把别的会话的工具收掉）。
 *   ⇒ 凡是**按会话作用域**做判定的地方，都必须先过这一关。
 *
 * @param {object} view 适配层读数
 * @returns {boolean}
 */
function hasScopedHostView(view) {
  return view?.source === 'view' || view?.source === 'registry';
}

/**
 * 把适配层的**定义表**读成「清单条目」数组（名字 + 描述 + 参数）。
 *
 * ★ 这份是清单里「描述与参数」的来源：
 *   · 老线（view）：definitions ＝ 宿主注册表（registrations）+ 可见集 + 全局视图补缺；
 *   · 新线（registry）：definitions ＝ 注册表目录（getAll）＋ 逐个 get 补的定义。
 *   ⇒ 两条线都从**宿主自己的注册表**取（不再问 schemas —— 0.3.x 宿主已删掉它）。
 *
 * @param {object} view 适配层读数
 * @returns {Array<{name: string, description: string, parameters: unknown}>}
 */
function schemaEntriesOf(view) {
  const out = [];
  const seen = new Set();
  const push = (name, definition) => {
    if (typeof name !== 'string' || !name || seen.has(name)) return;
    seen.add(name);
    const entry = toCatalogEntry({
      name,
      description: typeof definition?.description === 'string' ? definition.description : '',
      parameters: definition?.parameters ?? definition?.inputSchema ?? definition?.schema ?? null,
    });
    if (entry) out.push(entry);
  };
  // ① 解包后的定义（描述/参数的主来源）。
  try {
    for (const [name, definition] of view?.resolvedDefinitions ?? []) push(name, definition);
  } catch { /* 读不到就当空（fail-open：描述空着，不许把清单带崩） */ }
  // ② 原始注册条目（有些宿主只在原始条目上挂描述/参数）。
  try {
    for (const [name, entry] of view?.definitions ?? []) push(name, entry?.definition ?? entry);
  } catch { /* 同上 */ }
  return out;
}

/**
 * 把一个工具定义整理成清单条目。
 * @param {any} tool
 * @returns {{name: string, description: string, parameters: unknown}|null}
 */
function toCatalogEntry(tool) {
  if (!tool || typeof tool !== 'object') return null;
  const toolName = typeof tool.name === 'string' ? tool.name.trim() : '';
  if (!toolName) return null;
  const description = typeof tool.description === 'string' ? tool.description : '';
  const parameters = tool.parameters ?? tool.inputSchema ?? tool.schema ?? null;
  return { name: toolName, description, parameters };
}

/**
 * 从宿主视图的**定义**里取一条清单条目（取不到就返回 null ⇒ 调用方走占位）。
 *
 * ★ 2026-12-11（bug 2a）：被收起的工具不在 `schemas()` 里（那是 restrict 之后的可见集），
 *   但它们的定义在宿主视图的 registrations 里 ⇒ 描述与参数从这儿补回来。
 * ★ **一个字都不编**：定义里没有描述就是空描述（显示「（无描述）」），没有参数就是无参数。
 *
 * @param {string} name 清单里那个工具的名字
 * @param {Map<string, any>} definitions 宿主视图给出的定义表
 * @returns {{name: string, description: string, parameters: unknown}|null}
 */
function catalogEntryFromDefinition(name, definitions) {
  const definition = definitions && typeof definitions.get === 'function' ? definitions.get(name) : null;
  if (!definition || typeof definition !== 'object') return null;
  return toCatalogEntry({
    name: typeof definition.name === 'string' && definition.name ? definition.name : name,
    description: definition.description,
    parameters: definition.parameters ?? definition.inputSchema ?? definition.schema ?? null,
  });
}

/**
 * 组装一条注入消息。
 *
 * ★ `id` 必须是非空字符串：宿主用它做消息去重/回放，缺了会把整场会话
 *   判成 corrupt、根本打不开（真机踩过）。
 * ★ `source: { kind: 'system' }` 表明这条是系统注入，不是用户说的。
 * @param {string} text
 */
function makeInjectedMessage(text) {
  return {
    role: 'user',
    id: randomUUID(),
    source: { kind: 'system' },
    content: [{ type: 'text', text: String(text) }],
  };
}

/**
 * ★★ 「一次性唤起」（nudgeText / nudgeSent）**已整条撤掉**（task-111）。
 *
 * 为什么撤：它把「被收起了哪些工具」这条信息塞进**对话消息**（agent/pre-step 的
 * `messages`），而宿主会把对话压缩成八段式摘要（dsh-compaction），
 * 摘要里**没有一段**保留「可用工具清单」⇒ **压缩一次就永久消失**。
 * 这正是用户问的那件事：「我们给的那个告诉我模型有哪些工具，那个表会不会被压缩」
 * —— 会。所以这条路整条拆掉，改挂到**系统提示段**（见 {@link buildCapabilityCatalog}
 * 与 apply() 里的 catalogSectionHook）：系统提示不参与压缩，且每轮重新渲染。
 *
 * ★ 保留不动的是 `hiddenToolHint`（工具被直接调用后的放行提示）——
 *   它是**一次性事件提示**，不是「工具清单」，压缩掉也没有损失。
 */

/**
 * 读一份工具 schema 清单（会话作用域优先；拿不到再退回全局视图）。
 *
 * ★★ 2026-12-13（t6）：这一层**不再直接问宿主要 schemas** ——
 *   0.3.x 宿主把 `tools.schemas` **整个删掉了**（连同 view / executable）⇒
 *   现在统一走适配层（lib/host-tools.js）：两条宿主线读出同一份形状
 *   （名字 + 描述 + 参数），描述/参数的来源是**宿主自己的注册表**
 *   （老线＝view.registrations，新线＝注册表目录 + 逐个 get）。
 *   ★ 读不到就返回空数组（fail-open：调用方退回「宿主全集」那份口径）。
 * @param {any} ctx
 * @param {any} agent
 * @returns {Promise<Array<object>>}
 */
async function readToolSchemas(ctx, agent) {
  try {
    return schemaEntriesOf(hostViewOf(ctx?.tools, agent));
  } catch {
    return [];
  }
}

/**
 * 从宿主工具注册表取一份工具清单（tool_visibility_list 列清单用；**唯一**来源）。
 *
 * ★★ 2026-12-06（单 2「清单与代理同源」）：**清单列什么 = 代理能调什么，同一个数据源。**
 *   真机事故（2026-12-06）：某个会话的系统提示里明写着「有一族工具被收起了」，
 *   但用**准确关键词**查那族工具返回「**没找到**」，清单只有 41 个 ——
 *   而按名字代理调它 **调到了**。
 *   根因：清单池取的是 `ctx.tools.schemas(agent)` **∩ 会话作用域**（**窄**），
 *         代理走的是 `ctx.tools.execute()` 的**全局注册表**（**宽**）
 *         ⇒ 两个来源宽度不同 ⇒ 清单漏了代理能调的工具。
 *   ⇒ 现在清单池 = **宿主这一轮报出来的已知工具全集**（与代理同一个池子）。
 *   ★ 条件式注册的那批剔除掉（它们这一步真调不了 —— 清单不许列调不通的名字）。
 *   ★ 读不到宿主视图 ⇒ 退回老行为（schema 全体 + executable 过滤），清单不许整个清空。
 *
 * ★★ 被收起的工具必须留下：老口径用 `ctx.tools.executable(name, agent)` 过滤「真能调起来」
 *   的工具 —— 而被收起的工具**按定义** not executable（它们就是被 restrict 掉的），
 *   于是这个过滤条件对本插件**正好反了**：清单里被收起的工具一个都列不出来，
 *   模型只能空手而归、再去猜名字（真实事故：连问 5 次 list 全空，最后刨磁盘才刨到）。
 *
 * @param {any} ctx
 * @param {any} agent
 * @param {Set<string>} [hiddenNames] 本会话被收起的工具名
 * @returns {Promise<Array<{name: string, description: string, parameters: unknown}>>}
 */
export async function fallbackCatalog(ctx, agent, hiddenNames) {
  try {
    // ★★ 清单池 = **宿主自己的已知工具全集**（与代理同一个数据源）。
    const scope = hostKnownToolScope(ctx, agent);
    // ★ 「宿主说真能调起来」那份名单（老线＝executable 口径；新线＝不可知⇒null＝不筛）
    //   —— 同样由**适配层**问宿主（0.3.x 宿主已删掉 executable 接口）。
    const toolView = hostViewOf(ctx?.tools, agent);
    // ★ schema 清单（给描述与参数）；宿主视图给的是**名字**，描述要从这儿取。
    let values = [];
    if (agent !== null && agent !== undefined) {
      try { values = await readToolSchemas(ctx, agent); } catch { values = []; }
    }
    if (values.length === 0) values = await readToolSchemas(ctx, undefined);
    if (values.length === 0 && !scope) return [];
    const byName = new Map();
    for (const entry of values) {
      const name = entry?.name;
      if (typeof name === 'string' && name) byName.set(name, entry);
    }
    const hidden = hiddenNames instanceof Set ? hiddenNames : new Set();
    // 池子：宿主已知全集（读不到就退回 schema 全体）。
    const poolNames = scope ? scope.names : [...byName.keys()];
    // ★★ 2026-12-11（bug 2a）：描述与参数的**第二来源** = 宿主视图里的定义。
    //   schemas() 给的是 **restrict 之后**的可见集 ⇒ 被收起的工具不在里面 ⇒
    //   它们原来只能落到占位（显示「（无描述）」「无参数」）。
    //   宿主视图的 registrations 是**完整注册表** ⇒ 从那儿能把描述/参数取回来。
    const definitions = scope?.definitions instanceof Map ? scope.definitions : new Map();
    // 条目：**schemas 优先**（更精确）→ 没有就用宿主视图里的定义 → 再没有才占位 ——
    //   **名字照样列出来**：模型要能在清单里找到它，才知道有这个东西可调。
    const entries = poolNames.map((name) => (
      byName.get(name)
      ?? catalogEntryFromDefinition(name, definitions)
      ?? { name, description: '', parameters: null }
    ));
    // ★ 只列「真能调起来」的工具 —— **只在读不到宿主全集时**才按 executable 二次筛。
    //   宿主已知全集**就是**代理能调的那一份（ctx.tools.execute 的全局注册表）⇒ 不用再筛；
    //   若在这里再筛一遍，被收起的那批会被 executable 判成 false ⇒ **全被滤掉** ——
    //   那正是 2026-12-06 事故的根因。
    const canFilter = Array.isArray(toolView.executableNames) && agent !== null && agent !== undefined;
    const usable = scope
      ? entries
      : (canFilter
        ? entries.filter((entry) => {
          const name = entry?.name;
          if (typeof name !== 'string' || !name) return false;
          // ★★ 被收起的工具：**按定义** not executable，但经 tool_visibility_invoke 可用
          //   ⇒ 这里必须放行，否则「被收起的 145 个」一个都列不出来。
          if (hidden.has(name)) return true;
          // ★ 「真能调起来」那份名单由**适配层**问宿主（老线＝executable；新线＝不可知⇒不筛）。
          return toolView.executableNames.includes(name);
        })
        : entries);  // 宿主没这个 API、或拿不到 agent 时退回旧行为，不假装筛过
    return usable.map(toCatalogEntry).filter((entry) => entry !== null);
  } catch {
    return [];
  }
}

// ★ 宿主 register() 要求 output 为 { schema, render }（见 dsh-tools 校验与 codekg 的 OUTPUT 常量）。
//   这里把已有的 output(裸 schema) + 顶层 render 合成宿主认的形状，业务逻辑一行不动。
/**
 * 删掉对象里值为 null 的键（递归，只走普通对象/数组，别的原样返回）。
 *
 * ★ 为什么必须这么做（真踩过两次）：
 *   宿主的工具输出 schema 是**严格校验**——`{ type: 'integer' }` 表示「这个键存在时必须是整数」，
 *   它不接受 null。所以「取不到值就填 null」会让**整个工具**在运行时被判定输出非法：
 *     · value.lastAssemble must be an object   （第一次踩）
 *     · value.signalDepth must be an integer   （第二次踩）
 *   正确做法不是把类型放宽（宿主不支持 type 数组），而是**干脆不放这个键**：
 *   字段本来就不在 required 里，缺省即合法，渲染层照旧按「没有这个读数」处理。
 *
 * ★ 宿主的判定规则（读 dsh-tools/src/json-schema.ts 的 checkValue 得到的，别凭印象改）：
 *   1. 属性**声明了 type** → null 不合法（报 "value.x" must be a string / an object …）。
 *   2. 属性**没声明 type** → 只要求「是合法 JSON」，null 合法。
 *   3. required 里的键必须**存在**（缺了报 missing required property）。
 *   ⇒ 推论：**自己造的字段**（schema 里声明了类型）不能有 null；
 *     **原样透传下游的字段**（schema 里没声明类型）可以是 null。
 *
 * ★ opaqueKeys（第二个参数）：列出来的键**一个字节都不许动** ——
 *   它们的值是**下游工具的真实返回**（原样透传是本工具存在的意义），
 *   递归进去删 null 就是在篡改别人的数据；而且它们在 schema 里本来就没类型约束，
 *   null 是合法的，删掉反而会让 required 报 missing required property。
 *
 * @param {any} value
 * @param {string[]} [opaqueKeys] 原样透传、不许递归进去的键
 * @returns {any}
 */
function pruneNulls(value, opaqueKeys) {
  if (Array.isArray(value)) return value.map((item) => pruneNulls(item));
  if (value === null || typeof value !== 'object') return value;
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const opaque = Array.isArray(opaqueKeys) ? opaqueKeys : null;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    // 原样透传的键：值**原封不动**地留着（null 也留着 —— 它在 schema 里本来就合法）。
    if (opaque && opaque.includes(key)) { out[key] = item; continue; }
    if (item === null) continue;
    out[key] = pruneNulls(item);
  }
  return out;
}

function withOutputShape(tool) {
  return { ...tool, output: { schema: tool.output, render: tool.render } };
}

/**
 * 读某个会话作用域当前「宿主准备发布」的工具 schema 清单。
 *
 * ★ 用 `ctx.tools.schemas(agent)`（会话作用域视图），不是全局视图 ——
 *   全局视图在 Web/Desktop 上读不到任何面向模型的工具（preset 把它们挂在会话作用域里）。
 * @param {any} ctx
 * @param {any} agent
 * @returns {Array<{name: string}>}
 */
function scopedSchemas(ctx, agent) {
  // ★ 0.3.x 宿主删掉了 schemas ⇒ 统一走适配层（老线 view / 新线注册表）。
  const entries = schemaEntriesOf(hostViewOf(ctx?.tools, agent));
  return entries.filter((schema) => schema && typeof schema.name === 'string' && schema.name.trim());
}

/**
 * 列出某个会话作用域里的工具名。
 *
 * ★ 2026-12-05（task-37）：这里原来调判定层（lib/policy.js 的 decide）算「被收起的名字」，
 *   那条线是**统计式自动判定**（autoPolicy / minCalls / minSessionRatio / dynamic 四个键），
 *   它对「收不收工具」完全无效 ⇒ 整条删掉。
 * ★★ 2026-12-06（单 3「删状态表」）：这里**也不再**是「被收起的工具名」的来源。
 *   真正被收起的那些**现算**（computeToolStates → tools.view(agent)）——
 *   `runtime.diagnose.protectBreakdown.collectible` 那份**落盘快照不再当判定数据源**
 *   （快照会过期，是 2026-12-06 事故的元凶）；它只留作纯诊断显示。
 *   ⇒ 本函数现在只负责「列出会话作用域里的工具名」，`hidden` 恒为空集。
 * @param {any} ctx
 * @param {any} agent
 * @returns {{names: string[], hidden: Set<string>, schemas: Array<object>}}
 */
function hiddenNamesFor(ctx, agent) {
  const schemas = scopedSchemas(ctx, agent);
  const names = schemas.map((schema) => schema.name);
  return { names, hidden: new Set(), schemas };
}

/**
 * 能力目录在系统提示里的位置（宿主 dsh-system-prompt 的 SECTION_ORDERS 口径）。
 *
 * ★ 宿主那张表（dsh-system-prompt/src/index.ts:136-173）：
 *   HARNESS_IDENTITY -1000 / DEPLOYMENT_PERSONA_PREFIX 0 / PLAN_POLICY 500 / TEAM_POLICY 600 /
 *   PTC_ONLY 800 / FILE_REFERENCE 900 / TOOL_BASH 1000 … TOOL_COMPUTER_USE 3000 /
 *   MCP_SERVERS 3100 / TOOLS_SDK 5000 / DELIVERABLE_FILE_REFERENCES 9000 /
 *   STRUCTURED_OUTPUT 9900 / HARNESS_SOURCE 10000 / WEB_SURFACE 10100 /
 *   DEPLOYMENT_PERSONA_SUFFIX 10200
 * ★ 3200 = 排在宿主那批 tool:* 段与 mcp: 段**之后**、tools:sdk（5000）**之前**；
 *   **不跟身份段（-1000）抢最前面**，也不挤占工具说明段的位置。
 * ★ 这张表里没有「能力目录」这一格（那是宿主的集中分配表，第三方插件只能自己取数），
 *   所以这里用**字面数字**，并把理由写在上面。
 */
const CAPABILITY_CATALOG_ORDER = 3200;

/**
 * 能力目录那一段的**默认 token 预算**（合计上限）。可用配置项 `catalogTokenBudget` 覆盖。
 *
 * ★ 量级参考 MiniMax Code（约 2000 token）。超出预算时的做法是**整组折叠**，
 *   不是「把最后几条截掉」—— 见 buildCapabilityCatalog 的说明。
 */
export const CATALOG_TOKEN_BUDGET = POLICY_DEFAULTS.catalogTokenBudget;

/**
 * 按**插件包**分组（**规则与 lib/settings-page.js 里那份 groupToolNames 完全一致**）。
 *
 * ★★ 为什么这里是**一份副本**而不是 import 过去（2026-12-04，task-1）：
 *   设置页跑在**浏览器半侧**（lib/client.js 是 classic script）。
 *   那个产物由 scripts/build-settings-client.mjs 拼三份源码而成：
 *     lib/official-bundles.js + lib/packages.js + lib/settings-page.js
 *   构建脚本会把 **import 语句整段剥掉**（浏览器半侧没有 ESM 加载器），
 *   而 **lib/index.js 是宿主侧入口，根本不进产物** ⇒ 浏览器半侧拿不到那份函数。
 *   ⇒ 两边各留一份（这里 + lib/settings-page.js），并留**漂移哨兵**：
 *     两份一旦不一致，当场报错（不等人来发现）。
 *   ★ 想合成一份 ⇒ 把 groupToolNames 挪进 lib/packages.js（那份**两侧都进产物**），
 *     两边都改成从那儿 import。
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
  // ★ 2026-12-14（t16）：**按前缀归并**（族级）—— 与 lib/settings-page.js 的
  //   splitSoloByPrefix 逐字一致，两份靠文件末尾的漂移哨兵核对。
  //   ★ 注意：`solo` **仍然是完整的**（所有认不出包的工具）——
  //     能力目录（buildCapabilityCatalog）继续按「未归属」整批列，
  //     细分只给设置页那条展示路径用 ⇒ 这里加字段**不改变**原有调用方的结果。
  const buckets = new Map();
  const lone = [];
  for (const name of solo) {
    const prefix = toolPrefix(name);
    if (!prefix) { lone.push(name); continue; }
    if (!buckets.has(prefix)) buckets.set(prefix, []);
    buckets.get(prefix).push(name);
  }
  const prefixGroups = [];
  for (const [prefix, names] of buckets) {
    // ★ 一个前缀下至少 2 个才算「一族」（理由见 settings-page 的 PREFIX_GROUP_MIN）。
    if (names.length < 2) { for (const n of names) lone.push(n); continue; }
    names.sort();
    prefixGroups.push({ prefix, names });
  }
  prefixGroups.sort((a, b) => (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0));
  lone.sort();
  return { groups, solo, prefixGroups, lone };
}

/**
 * 取一条工具定义描述的「目录版」：压掉换行 + 截断到 ~120 字。
 *
 * ★ 截断复用 {@link truncatePurpose}（与清单页同一个 120 字口径、同样不切在拉丁词中间）——
 *   两处口径必须一样，否则同一句描述在目录里和在清单里结尾不同。
 * ★ 压换行是**唯一**的加工：超过 120 才截断，没超过就逐字照抄定义原文。
 *   不许再改写成「自己的话」—— 那就是手写说明（见 toolCatalogLine 的注释）。
 *
 * @param {string} description 工具定义里的 description（原样）
 * @returns {string} 空串 = 这条工具没有描述（调用方只写名字，不编话）
 */
function descriptionExcerpt(description) {
  const text = typeof description === 'string' ? description.replace(/\s+/g, ' ').trim() : '';
  if (!text) return '';
  return truncatePurpose(text);
}

/**
 * 目录里**一条工具**那一行：名字 + **它自己定义里的说明**（截断 ~120 字）。
 *
 * ★★★ 说明**只能来自工具定义**，绝不许手写（用户 2026-12-14 拍板）：
 *   这个包要进插件市场 —— 写死任何一句工具说明、或者一份工具名清单，
 *   装到别人机器上（插件不同、版本不同）就是**误导**，而且它过期了没人会发现。
 *   ⇒ 唯一来源 = 宿主视图里那份工具定义（registrations 是**完整注册表**，
 *     被收起的工具也在里面），经 buildCapabilityCatalog 的 describe 传进来。
 *   ⇒ 想加说明就**去改那个工具自己的定义**，不许在这里复制一句话。
 *
 * ★ 没有描述 ⇒ **只写名字**，绝不兜底一句「该插件包提供的工具」之类的空话：
 *   空着是事实（这条工具的作者没写描述），编一句是假话，而且会让人以为描述了能力。
 *   ★ 2026-12-14（t19）之前这里兜底过通用话 —— 那也是「手写说明」，一并删掉。
 *
 * @param {string} name 工具名
 * @param {(name: string) => string} [describe] 工具名 → 定义里的 description
 * @returns {string}
 */
function toolCatalogLine(name, describe) {
  const raw = typeof describe === 'function' ? describe(name) : '';
  const excerpt = descriptionExcerpt(raw);
  return excerpt ? `${name}：${excerpt}` : name;
}

/**
 * 把分组结果渲染成一段「能力目录」文本（给系统提示段用）。
 *
 * ★★ 硬红线：这里只输出**文字清单**（名字 + 能力说明），
 *   **工具本身永远不进上下文** —— 被收起的工具照旧不在模型的工具表里，
 *   要用只能靠 tool_visibility_invoke 代理调用
 *   （用户原话：「我要的是不取回来直接去调用」）。
 * ★ 空字符串 = 这一轮没有东西要展示（宿主会把空段直接丢掉）。
 *
 * ★★ 引导那一句必须是**否定句**，不是陈述句（2026-12-05 真机事故后改的）：
 *   旧文案第一句是「它们当前不在你的工具清单里，但都能直接调用」——
 *   助手读到前半句就下了「这个会话没有暴露 vault_ 工具」的结论，
 *   把「但都能直接调用」当成附带说明没读进去 ⇒ 把三条可行的路全断了
 *   （vault 插件装着的、工具是好的，只是被本插件按常驻名单收起来了）。
 *   ⇒ 现在第一句先否定「没有 = 做不到」这个推断，再把「查目录」写成第一步动作。
 *   ★ 改这行别改回陈述句 —— 那正是这次事故的成因。
 *
 * ★ 2026-12-07（task-10 / task-11）：**组名从「工具名前缀」改成「插件包」** ——
 *   · 组头写**包名**（分组按包算，见 groupToolNames）；
 *   · 认不出归属的那批**不再叫「独立工具」**（那是设置页的内部说法），
 *     改成「未归属到具体插件包的工具」—— 页面内部词不漏给模型。
 *
 * ★★ 2026-12-14（t19，用户拍板）：说明改**逐条取自该工具自己的定义**（截断 ~120 字）。
 *   以前是「拿组里第一个有描述的工具、取它描述的第一句，代表整个包」——
 *   同包其它工具看起来也会干那件事，等于给它们编了说明。
 *   ⇒ 现在每个工具一行、各写各的定义原文；**没有描述就只写名字**（不编通用话）。
 *   ⇒ 于是这个函数除了 describe 之外**不需要任何手写文案**：
 *     装什么插件就显示什么说明，换一台机器自动跟着变。
 *
 * @param {string[]} toolNames 当前被收起的工具名
 * @param {((name: string) => string|null)|Record<string, string|null>|null} [ownerOf]
 *   工具 → 归属包 的来源；缺省 ⇒ 全都认不出归属 ⇒ 全部落到「未归属」那一组
 * @param {(name: string) => string} [describe] 工具名 → 描述（能力说明从这儿取；缺省就兜底）
 * @returns {string}
 */
export function buildCapabilityCatalog(toolNames, ownerOf, describe, options = {}) {
  // ★ 分组沿用**按归属**那一套（与设置页同一份 groupToolNames，靠哨兵守住不漂）：
  //   包组 + 按前缀归并的组 + 无前缀的孤立名字。这里**不另起分组**。
  const { groups, prefixGroups, lone } = groupToolNames(toolNames, ownerOf);
  if (groups.length === 0 && prefixGroups.length === 0 && lone.length === 0) return '';
  // ★ 预算：调用方给就用它，不给用常量默认值（配置项 catalogTokenBudget 最终汇到这里）。
  const budgetRaw = Number(options.tokenBudget);
  const budget = Number.isInteger(budgetRaw) && budgetRaw > 0 ? budgetRaw : CATALOG_TOKEN_BUDGET;
  const total = groups.reduce((sum, group) => sum + group.names.length, 0)
    + prefixGroups.reduce((sum, group) => sum + group.names.length, 0)
    + lone.length;
  const lines = [];
  lines.push(`## 被收起的工具（能力目录，共 ${total} 个）`);
  lines.push('**清单里没有它们，不代表你做不到**（只是没进工具表，不是没装）。需要某个能力时，第一步先在这里找它属于哪个包；工具名用 tool_visibility_list 查，调它用 tool_visibility_invoke <工具名>。');

  /* ★★★ 整组塌缩（2026-12-14 t20，用户拍板；t34 收口成硬上限；t36 收口点名与按需预留）
   *
   * 规则（写死在这里，别改成别的东西）：
   *   · 整段目录有 **token 预算**（默认 CATALOG_TOKEN_BUDGET，配置项 catalogTokenBudget 可覆盖）；
   *   · 预算不够时**按组**折叠 —— 一个组只能落在**一个**档里：
   *       expanded（整组全展开：组头 + 每个工具一行带说明）
   *       names    （组头 + 一行名字）
   *       hint     （组头 + 一句「去哪查名字」的指引）
   *       omitted  （整组不列 —— 但**末尾提示要点名是哪几组**，见 noticeLine）
   *     **绝不许出现「展开一半」** —— 那会让模型以为被截掉的那些工具不存在，
   *     比不列更糟（它明明能用 tool_visibility_invoke 调）。
   *   · 优先顺序 = **现有分组顺序**（前面的组先保住展开）；每组独立判定，
   *     后面的小组只要剩下的预算还够就照样展开（不搞「一旦折叠就全折叠」，那会白扔预算）。
   *
   * ★★ 预算是**硬上限**：
   *   ① 记账用**字符数**（estimateTokens 吃的就是字符数）：每压进一段就加它的
   *      characters + 1（换行分隔符），判定也按**累计后**的 estimateTokens 算 ——
   *      不再是「每块各自 round 再相加」（那跟整段复算差 ≤1 token，会漏）。（t34）
   *   ② 末尾那句「为省篇幅…」的提示**也花预算** ⇒ 出现折叠时按**最坏情况**预留它
   *      （折叠数取最大位数、被省略的组取全部 label）。（t34；t36 加上名单）
   *   ③ 唯一的例外 = **地板**（floor）：预算小到连「两行头部 + 那句提示」都装不下时，
   *      头部与提示仍然照发（它们是在说「这里有东西被省了」，删掉它们等于骗模型说
   *      「没有别的工具了」）。所以硬上限对 budget ≥ floor 成立；budget < floor 时
   *      输出就是那几行，不再缩。
   */
  const blocks = [];
  const pushBlock = (kind, header, names, label) => blocks.push({ kind, header, names, label });
  for (const group of groups) {
    // ★ 一个组 = 一个插件包（group.prefix 装的是包名，见 groupToolNames 的说明）。
    pushBlock('package', `- ${group.prefix}（${group.names.length} 个）`, group.names, group.prefix);
  }
  // ★ 按前缀归并的组：前缀**不是包名**，措辞里必须说清（不许让模型以为有个叫 web_ 的插件）。
  for (const group of prefixGroups) {
    pushBlock('prefix', `- 按前缀归并：${group.prefix}（${group.names.length} 个；这**不是**包名）`, group.names, `前缀组 ${group.prefix}`);
  }
  if (lone.length > 0) {
    pushBlock('lone', `未归属到具体插件包的工具（${lone.length} 个）：`, lone, '未归属工具');
  }

  // ★ 一个组「整组全展开」时的那些行。
  const expandedLines = (block) => [block.header, ...block.names.map((name) => `  - ${toolCatalogLine(name, describe)}`)];
  // ★ 「整组只给名字」：名字比说明短得多，通常塞得下。
  const namesOnlyLines = (block) => [block.header, `  ${block.names.join('、')}`];
  // ★ 「整组只给数量」+ 查名指引。★ 指引必须**按组类型**给（t34 修的 F4）：
  //   前缀组的组名是**前缀原文**、它没有包名 ⇒ 写「按包名查」对这一档根本不成立；
  //   孤立名更连前缀都没有 ⇒ 只能说「搜工具名」。
  const HINT_BY_KIND = {
    package: '  （名字用 tool_visibility_list 按包名查）',
    prefix: '  （名字用 tool_visibility_list 搜这个前缀）',
    lone: '  （名字用 tool_visibility_list 搜工具名）',
  };
  const hintOnlyLines = (block) => [block.header, HINT_BY_KIND[block.kind] || HINT_BY_KIND.lone];

  // ★ 字符数记账（estimateTokens 的入参就是字符数）。
  const charsOf = (list) => list.join('\n').length;
  /**
   * 末尾那句「为省篇幅…」。
   *
   * ★ 2026-12-15（t36 F1）：**被整个省略的组要点名**。
   *   旧版只写「1 个组整个省略」——被省掉的组连组头都没给 ⇒ 模型根本不知道是哪一组、
   *   也就没法按名去查（真机被省掉的是 dsh-secret-vault）。现在把 label 列出来。
   * ★ 点名会让提示变长 ⇒ 它的长度已算进 worstNoticeChars（硬上限不受影响）。
   * ★ 措辞不写「<包名>」：被折叠的可能是按前缀归并的组 / 孤立名（它们没有包名）。
   */
  const noticeLine = (folded, omittedLabels) => {
    const parts = [];
    if (folded > 0) parts.push(`${folded} 个组只给了名字或数量`);
    if (omittedLabels.length > 0) parts.push(`${omittedLabels.length} 个组整个省略（${omittedLabels.join('、')}）`);
    if (parts.length === 0) return '';
    return `（为省篇幅：${parts.join('；')} —— 用 tool_visibility_list 看全部工具名）`;
  };

  const N = blocks.length;
  // 最坏情况的提示长度：折叠数取 N（位数最多）、被省略的组取**全部** blocks 的 label。
  const worstNoticeChars = N > 0 ? noticeLine(N, blocks.map((b) => b.label)).length + 1 : 0;

  /**
   * 试排一遍（纯函数，不改外面的 lines）：给定给末尾提示预留的字符数，算出每组落哪一档。
   * @param {number} reserveFor 预留的字符数（0 = 假定不会有提示行）
   * @returns {{out: string[], used: number, folded: number, omitted: object[]}}
   */
  const layout = (reserveFor) => {
    const out = [...lines];
    let used = charsOf(out);
    let folded = 0;          // 只给了名字或数量（names / hint 两档）
    const omitted = [];      // 整组不列
    for (const block of blocks) {
      let placed = false;
      for (const tierOf of [expandedLines, namesOnlyLines, hintOnlyLines]) {
        const ls = tierOf(block);
        const delta = charsOf(ls) + 1;   // +1 = 接在前面那行之后的换行符
        // ★ 判定用**累计后**的整段估算（不是「各块 round 后相加」）—— 硬上限就靠这个。
        if (estimateTokens(used + delta + reserveFor) > budget) continue;
        for (const line of ls) out.push(line);
        used += delta;
        placed = true;
        if (tierOf !== expandedLines) folded += 1;
        break;
      }
      // ★ 三档都塞不下 ⇒ 这一组**整个不列**（也是「整组」，不是半截）。
      if (!placed) omitted.push(block);
    }
    return { out, used, folded, omitted };
  };

  /* ★★ t36 F2：reserve **不该无条件扣**。
   *   旧版一上来就按最坏情况扣掉十几个字符，可最后要是**没有任何组折叠**，
   *   根本没有提示行 —— 那十几个字符白扣 ⇒ 某个本来放得下的组被无谓挤到折叠档。
   *   ⇒ 第一遍按「不会有提示行」试排（reserve = 0）：
   *      · 全部组都落成 expanded ⇒ 没有提示行，直接返回（**不扣 reserve**）；
   *      · 一旦出现折叠/省略 ⇒ 说明会有提示行 ⇒ 按最坏提示长度**重排一遍**。
   *   硬上限仍然成立：第二遍每个判定都用 estimateTokens(used+delta+reserve) ≤ budget，
   *   而实际提示长度 ≤ 最坏提示长度。
   */
  let plan = layout(0);
  if (plan.folded === 0 && plan.omitted.length === 0) return plan.out.join('\n');
  plan = layout(worstNoticeChars);
  // ★ 折叠 / 省略都要说出来：模型得知道「目录不是全部」，才知道回去查清单。
  if (plan.folded > 0 || plan.omitted.length > 0) {
    plan.out.push(noticeLine(plan.folded, plan.omitted.map((b) => b.label)));
  }
  return plan.out.join('\n');
}

/**
 * 读某个会话**当前实际被收起的工具名**（**只读**，一个字都不动收窄）。
 *
 * ★ 口径 = 宿主自己的视图：`agent.ctx.tools.view(agent)` 返回
 *   `{ visible, registrations, knownNames, restrictableNames }`；
 *   `restrictableNames` 是全局层（可被收）的工具，
 *   被 restrict 掉的那些**不在** `visible` 里
 *   （dsh-tools/lib/index.js:19648：`visible.set` 只在每层都 admits 时才发生）。
 *   ⇒ **restrictable \ visible** = 这个会话**当前真的被收走**的工具。
 *   —— 这正是喂给 `tools.restrict({ deny })` 的那份名单的**结果**，
 *      所以目录与模型真正看不见的东西**天然一致**。
 * ★ 为什么不自己再算一遍：算的那份是 computeDenyList 的 deny 名单，
 *   再算一遍就是**两份真相**（task-84 踩过的坑：两处口径不同，数字对不上）。
 * ★ 读不到就返回空数组 ⇒ 这一轮不展示目录（绝不让组装失败）。
 *
 * @param {any} agent 当前会话
 * @returns {string[]}
 */
function hiddenToolNamesForScope(agent) {
  try {
    if (!agent || typeof agent !== 'object') return [];
    const view = hostViewOf(agent?.ctx?.tools, agent);
    // ★ 只有「按会话作用域读到」的那份才能算「这个会话被收了什么」；
    //   schemas 兜底那条路没有作用域概念（会把别的会话的工具算进来）。
    if (!hasScopedHostView(view)) return [];
    const visibleList = view.visible;
    const visible = visibleList && typeof visibleList.has === 'function'
      ? visibleList
      : new Set(Array.isArray(visibleList) ? visibleList : [...(visibleList ?? [])]);
    const hidden = [];
    for (const name of view.restrictable ?? []) {
      if (typeof name !== 'string' || !name) continue;
      if (visible.has(name)) continue;
      hidden.push(name);
    }
    return hidden;
  } catch {
    return [];
  }
}

/**
 * 这一跳的**三态判定**（🟢 常驻 / 🔵 已收起 / 🟡 收不掉）—— **纯计算**，不写诊断。
 *
 * ★ 方案 2026-12-06：每个工具**恰好一个**状态（互斥且完备）：
 *     🟢 resident       = 锁名单里的 ∪ 用户勾了的
 *     🔵 hidden         = 都没命中（看不见，走代理能调）
 *     🟡 unrestrictable = 宿主不让收的（不在宿主 restrictableNames 里）
 *   三类**加起来 = 宿主这一轮报出来的工具全集**（states.universe）。
 *
 * @param {object} runtime
 * @param {any} scopeCtx 会话作用域的 ctx（agent.ctx）
 * @param {any} agent
 * @returns {{error?: string, resident?: Set<string>, hidden?: Set<string>,
 *            unrestrictable?: Set<string>, total?: number, universe?: string[]}}
 */
export function computeToolStates(runtime, scopeCtx, agent) {
  const computed = computeVisibleSets(runtime, scopeCtx, agent);
  if (computed.error) return { error: computed.error };
  const states = computed.states ?? {};
  return {
    resident: states.resident,
    hidden: states.hidden,
    unrestrictable: states.unrestrictable,
    total: states.total,
    universe: states.universe,
  };
}

/**
 * 这一跳（这个代理）的三态 —— 读不到就返回 null（调用方按「算不出来」处理）。
 *
 * @param {object} runtime
 * @param {any} agent
 * @returns {ReturnType<typeof computeToolStates>|null}
 */
function toolStatesForAgent(runtime, agent) {
  const scopeCtx = agent?.ctx;
  if (!scopeCtx?.tools) return null;
  const states = computeToolStates(runtime, scopeCtx, agent);
  if (states.error) return null;
  return states;
}

/**
 * 造「工具声明提供者」：**每轮组装时按当前会话重算可见清单**。
 *
 * ★ 官方入口（cordis_inspect 的 systemPrompt 服务契约）：
 *   `tools(provider: (context: AssembleContext) => ToolProviderResult): () => void`
 *   `ToolProviderResult = { schemas: readonly ToolSchema[], knownNames?: readonly string[] }`
 *   —— provider 在**每次组装**时被调用，`context.scope` 就是那一轮所属的会话。
 *   所以「每轮重算」与「逐步释放」都是天然的：放行过的工具下一轮就出现在清单里。
 *
 * ★ fail-open：provider 抛异常时**返回全部 schema**（一个工具都不许少）。
 *   让会话失去工具比多花一点 token 严重得多。
 * @param {any} ctx
 * @param {object} runtime
 * @param {any} agent 该 provider 所属的会话（注册在会话作用域上）
 */
/**
 * 取一个「可能不存在」的服务。
 *
 * ★ cordis 的硬规矩：**不写进 `inject` 的服务不能用 `ctx.xxx` 直接取**，
 *   否则抛 `cannot get property "xxx" without inject`（真机读数：上一版就是
 *   `ctx.agents` 抛错，把整个 effect（含 provider 注册）一起带坏了）。
 *   `ctx.get(name)` 是可选访问，取不到返回 undefined，不抛。
 * @param {any} ctx
 * @param {string} name
 * @returns {any}
 */
function optionalService(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') {
      const service = ctx.get(name);
      if (service !== undefined && service !== null) return service;
      // strict=false 兜底：strict=true 要求提供方 fiber 处于 active 状态，
      // 否则取不到（真机读数：agents service unavailable）。
      const relaxed = ctx.get(name, false);
      if (relaxed !== undefined && relaxed !== null) return relaxed;
    }
  } catch { /* ignore */ }
  try {
    const service = ctx?.[name];
    if (service !== undefined && service !== null) return service;
  } catch { /* ignore */ }
  return undefined;
}

/**
 * 造「工具声明提供者」：**每轮组装时按当前会话重算可见清单**。
 *
 * ★ 官方入口（cordis_inspect 的 systemPrompt 服务契约）：
 *   `tools(provider: (context: AssembleContext) => ToolProviderResult): () => void`
 *   provider 在**每次组装**时被调用，`context.scope` 就是那一轮所属的会话。
 *   所以「每轮重算」与「逐步放行」都是天然的。
 *
 * ★ ★ **provider 的结果是并集，删不掉东西** —— 这是宿主的事实，不是我们的选择：
 *   宿主自己在 `dsh-tools/lib/index.js:2802` 注册了一个**全局** provider
 *   （`ctx.systemPrompt.tools((context) => this.wireSchemas(context.scope))`），
 *   它每轮发布该作用域 `view(scope).visible` 的**全部**工具（`:2932-2944`）；
 *   而 `SystemPrompt.assemble()` 对多个 provider 的结果是**并集**
 *   （`dsh-system-prompt/lib/index.js:365-378`：`collected.push(...schemas)`）。
 *   → 在这里发布一份「收窄后的清单」只会造成**重复声明**，模型看到的还是一个都没少。
 *   → 真正能让模型少看到工具的，是**会话作用域上的 `tools.restrict`**
 *     （见 {@link applyRestrict}）：宿主下一轮组装时，dsh-tools 的 provider 读的是
 *     `view(scope).visible`（`dsh-tools/lib/index.js:2802` + `:3069`），
 *     被 restrict 掉的工具自然就不在那份清单里。
 *
 * ★ 所以本 provider 的职责是：**每轮按 scope 重算 + 记账**（diagnose）；
 *   真正的裁剪由 {@link applyRestrict} 的 `tools.restrict` 完成。
 *   （assemble waterfall 那条路已在 2026-12 整条删掉：宿主给的 assembly 不带
 *    tools 数组 ⇒ 每次都走降级分支，一个工具都没收过。）
 *   `schemas: []` = 不往并集里再加东西（避免重复声明）。
 *
 * ★ fail-open：provider 内部任何异常都不许影响组装（返回空 schemas = 不加不减）。
 * @param {object} runtime
 */
function makeToolProvider(runtime) {
  return (context) => {
    const scope = context?.scope ?? runtime.fallbackScope;
    try {
      runtime.diagnose.providerCalls += 1;
      const { names, hidden } = hiddenNamesFor(runtime.ctx, scope);
      const resident = names.filter((name) => !hidden.has(name));
      // ★★ 2026-12-06（本单「清残留」）：这里原来还有一行「把常驻名单写进会话状态」——
      //   那个字段**零读者**（判定一律现算，存下来就是过期快照）⇒ 连字段带写入一起删。
      //   ⇒ 那行取会话状态的绑定也一并成了死代码，一并删掉。
      // ★★ 2026-12-06（收尾单）：这里原来还往会话状态里存了第二份名单
      //   （`visibleNames`）—— 它**只被那个从来没被调用的组装读数死函数读过**
      //   （那个死函数已连同它的另一个读者字段 `state.lastAssemble` 一起删掉）
      //   ⇒ 连字段带写入一起删：状态只问宿主（方案铁律 3），不自己存名单。
      // ★★ protectedKept 对应的**名字集合**（task-84）：
      //   以前只有「个数」，两个「保护集」的数字只能靠猜（真机上 41 vs 68 差 27）。
      //   现在把名字一起记下来 —— 诊断与判定层是不是同一份，**逐名一眼看得见**。
      //   ★ protectedKept 的**值一个字没改**（同一个 filter，只是算一次存两份）。
      const protectedNames = names.filter((name) => isProtectedTool(name)).sort();
      runtime.diagnose.lastProvider = {
        at: new Date().toISOString(),
        scope: scope?.id ?? null,
        total: names.length,
        visible: resident.length,
        hidden: hidden.size,
        protectedKept: protectedNames.length,
        protectedNames,
        mechanism: 'tools.restrict',
      };
      // ★ 这次读数**当场落盘**（task-84）：
      //   之前那次落盘发生在**设 lastProvider 之前**
      //   ⇒ 「provider 报了多少」与「runtime.json 里记了多少」本来就可能对不上。
      //   这里补一次落盘，让这份读数在产生的那一刻就在盘上。
      writeRuntimeSnapshot(runtime);
      // schemas 为空 = 不往并集里再加东西（避免重复声明）；knownNames 给出全量名字。
      return { schemas: [], knownNames: names };
    } catch (error) {
      runtime.log.warn(`dsh-tool-visibility: 工具声明提供者失败（已放行全部工具）：${String(error)}`);
      runtime.diagnose.providerError = String(error);
      return { schemas: [], knownNames: [] };
    }
  };
}

/**
 * 把**运行时**读数写进 runtime.json。
 *
 * ★ 为什么要有这个文件：boot.json 只在插件启动时写两次（apply() 里），
 *   里面的 providerCalls **永远是开机那一刻的值**（0）。
 *   把它当「运行读数」读会得出完全错误的结论 —— 这一条已经坑过一轮。
 *   runtime.json 每次组装/每次收窄后重写，装的才是**当下**的读数。
 *   ★ 读它时注意：里面**没有**「组装次数」这类计数器（那条路已删、字段也删了）——
 *     看到的每个数字都有写者；**看不到就是「没这项」，不是「这项是 0」**。
 * @param {object} runtime
 */
function writeRuntimeSnapshot(runtime) {
  try {
    writeJsonAtomic(path.join(runtime.dataDir, 'runtime.json'), {
      at: new Date().toISOString(),
      version: runtime.version,
      diagnose: runtime.diagnose,
    }, runtime.log);
  } catch (error) {
    // 读数写不下去也不许影响会话（收窄比读数重要）—— 但必须**留痕**。
    // ★ 为什么这一处必须留痕：runtime.json 是**唯一的运行读数文件**，
    //   它写失败却一声不吭 ⇒ 排查的人会把「上一次写成功时的旧读数」
    //   当成「当下的读数」来读（真机上就这么被坑过：以为读数是最新的，其实是旧的）。
    //   留痕**不改变控制流**：异常照样被吞掉，只是多一句 warn。
    try {
      runtime.log.warn('dsh-tool-visibility: 写 runtime.json 失败（已忽略）：' + errorText(error));
    } catch { /* 忽略：连日志都写不出去也不能影响会话 */ }
  }
}

/**
 * 记一次代理调用并**立刻**落盘。
 *
 * ★ 为什么要单独写：对外报的那句「代理执行：调用 0 次」不可信 ——
 *   计数只活在内层 state 里，而快照只写 runtime.diagnose，于是永远是 0。
 *   排障时这直接导致「分不清是没调用还是调用失败」。
 */
function recordInvoke(runtime, patch) {
  try {
    const diagnose = runtime.diagnose;
    diagnose.invokeCalls += 1;
    if (patch.ok) diagnose.invokeOk += 1;
    diagnose.lastInvoke = { at: new Date().toISOString(), ...patch };
    writeRuntimeSnapshot(runtime);
  } catch (error) {
    // 记账失败不许影响代理调用本身 —— 但必须**留痕**。
    // ★ 为什么这一处必须留痕：对外报的那句「代理执行：调用 0 次」
    //   不可信 ⇒ 排障时要「分不清是没调用还是调用失败」。
    //   记账失败却一声不吭，正好让人在这两者之间猜。
    //   留痕**不改变控制流**：异常照样被吞掉，只是多一句 warn。
    try {
      runtime.log.warn('dsh-tool-visibility: 记代理调用读数失败（已忽略）：' + errorText(error));
    } catch { /* 忽略：连日志都写不出去也不能影响代理调用 */ }
  }
}

/**
 * 诊断打点（2026-12-07，task-22）：给「代理调用的解封窗口」记现场读数。
 *
 * ★ 这组打点的**唯一**目的：真机上「被收起的工具调不动」确实在失败，
 *   而「解封窗口里收窄有没有被重建」**只有真机读数能回答**（光看代码猜不出来）。
 * ★★ 铁律（task-22 单子原文）：打点是**纯读取 + 写 diagnose** ——
 *   不许改变任何判定结果、不许改变调用顺序、**不许加 await 改时序**（全部同步写数组）。
 * ★ 绝不写死任何工具名 / 包名 / 前缀（读数记的是「形状序号 / 签名 / 错误原文」）。
 */

/** 诊断数组读数最多留几条（超了丢最老的）。 */
const DIAG_ENTRY_LIMIT = 20;

/**
 * 往 diagnose 的某个**数组**读数里追加一条（保留最近 N 条）。
 *
 * ★ 只写 diagnose，不碰任何判定数据。
 * @param {object} runtime
 * @param {string} key diagnose 里的字段名
 * @param {object} entry 这一条读数
 * @param {number} [limit] 最多留几条
 */
function pushDiagnoseEntry(runtime, key, entry, limit) {
  try {
    const d = runtime?.diagnose;
    if (!d || typeof d !== 'object') return;
    let list = d[key];
    if (!Array.isArray(list)) { list = []; d[key] = list; }
    list.push(entry);
    const max = typeof limit === 'number' && limit > 0 ? limit : DIAG_ENTRY_LIMIT;
    while (list.length > max) list.shift();
  } catch {
    // 打点失败绝不影响主流程（读数重要，主流程更重要）。
  }
}

/**
 * 记一条「解封窗口」的读数（diagnose.lastInvokeLift）。
 *
 * ★ 存的是**同一个对象引用** ⇒ restore() 里后来补的字段也会自动出现在读数里
 *   （读数不用等 restore 结束才写全）。
 * @param {object} runtime
 * @param {object} diag 这一条读数
 */
function writeLiftDiag(runtime, diag) {
  try {
    const d = runtime?.diagnose;
    if (!d || typeof d !== 'object') return;
    d.lastInvokeLift = diag;
  } catch {
    // 打点失败绝不影响主流程。
  }
}

/**
 * 我们自己的工具名（**永远不进 deny 名单**）。
 *
 * ★ 为什么单独钉一份：deny 名单里一旦出现 tool_visibility_invoke，
 *   模型就再也找不回被收起的工具 —— 插件把自己锁死。
 *   这份名单是**结构上**的保险，与 PROTECT_TOOLS 的内容无关。
 */
const OWN_TOOL_NAMES = new Set([
  'tool_visibility_list',
  'tool_visibility_invoke',
]);

/**
 * **永远不会被收起**的工具全集 = 内置保护名单 ∪ 我们自己的工具。
 *
 * ★ 为什么要在接线侧再拼一次：
 *   lib/policy.js 的 PROTECT_TOOLS 是**另一个文件**（本单写区只有 lib/index.js），
 *   而我们的元工具**必须**留在模型面前 —— 它们是「取回被收起的工具」的唯一通路，
 *   被收掉 = 模型再也找不回被收起的工具，插件把自己锁死。
 *   所以凡是要判断「这个工具是不是被藏了」的地方一律用这个集合，
 *   而不是只看 PROTECT_TOOLS（否则我们的元工具会被算成「按需工具」，
 *   被收掉，或者被误判成「模型凭记忆调了被藏的工具」而弹一句废话）。
 */
// （原先这里是 `const NEVER_HIDDEN = new Set([...PROTECT_SET, ...OWN_TOOL_NAMES])` ——
//   现在保护集合是**运行时算出来的**，判定走 isNeverHidden()，见文件上方。）

/**
 * 当前配置下「要对主代理收起」的工具名。
 *
 * ★ 这里**不能**拿 PROTECT_TOOLS 当否决票：
 *   保护名单的语义是「统计收窄永不收它」（它的来历是一次真实事故：
 *   lazy-tools 收窄后 write/edit/subagent 一起消失、会话当场废掉）；
 *   而「主代理隐藏」是**另一种语义** —— 只对主代理收起、子代理保留，
 *   且模型还能用 tool_visibility_invoke 代跑，不存在「会话失去行动能力」的风险。
 *   之前这里用 PROTECT_SET 过滤，edit / write 被**全部滤掉**（函数返回 []），
 *   「主代理隐藏」这个功能等于没做（task-28 诊断结论）。
 *   现在只排除**我们自己的元工具**（OWN_TOOL_NAMES：它们本来就不许被收）。
 * @param {object} runtime
 * @returns {string[]}
 */
export function mainAgentHiddenToolNames(runtime) {
  const configured = Array.isArray(runtime?.config?.mainAgentHidden)
    ? runtime.config.mainAgentHidden
    : MAIN_AGENT_HIDDEN;
  return configured.filter((name) => typeof name === 'string' && name && !OWN_TOOL_NAMES.has(name));
}

/**
 * 把一个异常变成**可读原文**（不许只写 '[object Object]'）。
 *
 * ★ 为什么单独抽一个函数：读数里必须能看到「到底抛的什么」。
 *   静默吞掉错误是这一层最不能犯的错（真机上就栽过：插件加载了、boot.json 写了，
 *   三个注册点全失败却一点痕迹都没留下）。
 * @param {unknown} error
 * @returns {string}
 */
function errorText(error) {
  try {
    if (error === null || error === undefined) return String(error);
    if (typeof error === 'string') return error;
    if (typeof error.message === 'string' && error.message) return error.message;
    return String(error);
  } catch {
    return '未知错误';
  }
}


/**
 * 委派深度：0 = 主代理，>=1 = 子代理。
 *
 * ★ 字段来源：agent.session.header / agent.options —— 与官方 `dsh-subagent` 的
 *   depth.ts 同一套口径（`Math.max(header.delegationDepth ?? 0, options.subagentDepth ?? 0)`）。
 * @param {any} agent
 * @returns {number}
 */
export function delegationDepthOf(agent) {
  const h = agent?.session?.header;
  const rt = agent?.options?.subagentDepth;
  return Math.max(h?.delegationDepth ?? 0, Number.isSafeInteger(rt) && rt > 0 ? rt : 0);
}

/**
 * 只在能确证是主代理时返回 true；拿不到证据就返回 false（宁可不收，不误伤子代理）。
 *
 * ★ 判据依据（task-29 查证，官方先例 + 真机写盘读数双重对证）：
 *   - 官方 `dsh-subagent/src/depth.ts`：委派深度 = max(header.delegationDepth, options.subagentDepth)
 *   - 官方 `dsh-agent-team/src/index.ts:82`：`agent.session.header.origin === 'subagent'`
 *   - 真机写盘：主代理 session header = { delegationDepth: 0 }（没有 origin）；
 *                子代理 = { delegationDepth: 1, origin: 'subagent' }（还有 parentSession）
 * ★ 拿不到 header 时返回 false：宁可**不收**（功能没生效），也**不误伤子代理**
 *   （子代理失去 edit/write ⇒ 「派活给子代理写文件」整条流程断掉）。
 * @param {any} agent
 * @returns {boolean}
 */
export function isMainAgent(agent) {
  const h = agent?.session?.header;
  if (!h) return false;
  if (h.origin === 'subagent') return false;
  return delegationDepthOf(agent) === 0;
}

/**
 * 算一个会话的 deny 名单（**只收全局层的工具**）。
 *
 * ★ 关键约束（宿主源码 dsh-tools/lib/index.js:2991-3005）：
 *   tools.restrict({deny}) 只接受 view(scope).restrictableNames 里的名字 ——
 *   也就是全局层（+ 祖先层）的工具；会话自己那一层注册的工具**收不掉**
 *   （view():3071-3073 把 own 层无条件加进 visible）。
 *   名字不认识会**抛错**，所以名单必须先跟 restrictableNames 求交集。
 *
 *
 * ★ 这份计算是**纯的**（一个字都不写诊断）：代理闸门（2026-12-06 改成按可见性判定）
 *   要回答「这个工具现在看得见吗」，而「看得见」这份口径**全仓只有一处**
 *   （用户原话：「勾选了显示什么工具就什么工具直接用啊」）
 *   ⇒ 收窄层与代理闸门共用这一份算法，不会出现两套「可见」互相打架。
 *
 * @param {object} runtime
 * @param {any} scopeCtx 会话作用域的 ctx（agent.ctx）
 * @param {any} agent
 * @returns {{error?: string, visible?: Set<string>, deny?: string[], total?: number, restrictable?: string[]}}
 */
/**
 * 宿主自己的「模型可见工具表」里的名字（view(agent).visible 的键）。
 *
 * ★ 为什么需要它（2026-12-06 真机事故）：
 *   「可见」以前只从 restrictable 构建 ⇒ 宿主**看得见、但我们收不掉**的那一批
 *   （会话自己那一层注册的：dsh-ops 的 ops_* 等）永远进不了可见集
 *   ⇒ 代理闸门判它们「看不见」⇒ **放行**了代理调用。
 *   —— 宿主 dsh-tools/src/index.ts:199-227（view()）：
 *       · restrictableNames 只收 **inherited**（全局层 + 祖先层）—— 只有这些能收；
 *       · visible = inherited ∩ 每层都 admits **∪ 会话自己那一层（own）的全部**；
 *       · own 层的工具**无条件**进 visible（宿主自己也收不掉它们）。
 *     同文件 :179-183 的 restrict() 还规定「不在 restrictableNames 里的名字会抛错」
 *     ⇒ own 层的工具结构上**收不掉**，但模型**照样看得见**。
 *
 * ★ 形状：宿主给的是 Map<name, definition>（:207），
 *   但测试夹具可能给 Set / 数组 ⇒ 三种都吃（读不到就当空，绝不抛错）。
 *
 * @param {any} view 宿主给的 tools.view(agent) 结果
 * @returns {string[]}
 */
function hostVisibleToolNames(view) {
  const visible = view?.visible;
  if (!visible) return [];
  const names = [];
  try {
    // Map：forEach 的回调签名是 (value, key) ⇒ 第二个参数才是名字
    if (typeof visible.forEach === 'function' && typeof visible.get === 'function') {
      visible.forEach((_definition, name) => {
        if (typeof name === 'string' && name) names.push(name);
      });
      return names;
    }
    if (typeof visible[Symbol.iterator] !== 'function') return [];
    for (const name of visible) {
      if (typeof name === 'string' && name) names.push(name);
    }
  } catch {
    // 取不到就当空（fail-open：那边拿不到可见集 ⇒ 退回兜底，不堵死「藏起来的还能调」）
  }
  return names;
}

/**
 * 宿主这一轮报出来的「**已知工具全集**」（全量口径）。
 *
 * ★ 为什么它是「全集」（而不是只用 restrictableNames）：
 *   宿主 dsh-tools 的 view() 返回 { visible, registrations, knownNames, restrictableNames }：
 *     · knownNames        = inherited ∪ own（**全量**口径）
 *     · restrictableNames = inherited（只有这些能收）
 *     · visible          = inherited ∩ 每层都 admits ∪ own 层的全部
 *   ⇒ 全集 = knownNames ∪ restrictableNames ∪ visible（宿主给的三份合起来最全）。
 *   ★ 真机读数（2026-12-06）：restrictable=191 / visible=65 ⇒ 全集 210 个。
 *   ★ 三份**取并**而不是只取 knownNames：老版本宿主没有 knownNames，
 *     而且不同宿主给这三份的口径略有差别 ⇒ 取并最稳（少一个工具 = 清单漏一个）。
 *
 * @param {any} view 宿主给的 tools.view(agent) 结果
 * @returns {string[]}
 */
function hostKnownToolNames(view) {
  // ★ 适配层（lib/host-tools.js）给的扁平 shape：known 已经是去重后的全量口径 ⇒ 直接用。
  if (Array.isArray(view?.known)) {
    return view.known.filter((name) => typeof name === 'string' && name);
  }
  const out = [];
  const seen = new Set();
  const push = (name) => {
    if (typeof name !== 'string' || !name || seen.has(name)) return;
    seen.add(name);
    out.push(name);
  };
  const known = view?.knownNames;
  if (known && typeof known[Symbol.iterator] === 'function') {
    try { for (const name of known) push(name); } catch { /* 读不到就落回下面那两份 */ }
  }
  for (const name of view?.restrictableNames ?? []) push(name);
  for (const name of hostVisibleToolNames(view)) push(name);
  return out;
}

/**
 * 宿主这一轮「**条件式注册**」的工具名（注册时带 when 条件的那批）。
 *
 * ★ 它们在宿主表里、但**这一步真调不了**（宿主 executable() 对它们一律返回空）
 *   ⇒ 清单里不该出现（模型拿名字去调只会得到 unknown tool）。
 * ★ 判据来自宿主自己的 registrations（Map<name, { when? }>）——
 *   **不写死任何工具名**，宿主以后加新的条件式工具，这里自动认出来。
 *
 * @param {any} view
 * @returns {Set<string>}
 */
function conditionalToolNames(view) {
  // ★ 适配层已经按宿主注册表算好了条件式名单（老线 registrations.when / 新线目录条目）。
  if (Array.isArray(view?.conditional)) {
    return new Set(view.conditional.filter((name) => typeof name === 'string' && name));
  }
  const out = new Set();
  const registrations = view?.registrations;
  if (!registrations || typeof registrations.forEach !== 'function') return out;
  try {
    registrations.forEach((registration, name) => {
      if (typeof name !== 'string' || !name) return;
      if (registration?.when !== undefined) out.add(name);
    });
  } catch { /* 读不到就当没有条件式注册 */ }
  return out;
}

/**
 * 遍历一个「名字 → 东西」的容器（Map / Set / 数组 / 普通对象都吃），把每一项交给 visit。
 *
 * ★ 为什么要这么一层：宿主给的视图**形状不只一种**（真机是 Map，测试夹具可能是
 *   数组或普通对象）⇒ 每处都自己判形状会长出好几套重复代码，也容易漏。
 *   统一成「(值, 键) => void」这一种回调，读不到就当空，**绝不抛错**。
 *
 * @param {any} container
 * @param {(value: any, key: any) => void} visit
 */
function eachToolEntry(container, visit) {
  if (!container || typeof container !== 'object') return;
  try {
    // Map：forEach 的回调签名是 (value, key) ⇒ 键才是名字。
    if (typeof container.forEach === 'function') {
      if (typeof container.get === 'function') {
        container.forEach((value, key) => visit(value, key));
      } else {
        // Set / 数组：键与值是同一个（那就是名字本身，不是定义）。
        container.forEach((value) => visit(value, value));
      }
      return;
    }
    if (Array.isArray(container)) {
      for (const item of container) visit(item, item);
      return;
    }
    for (const [key, value] of Object.entries(container)) visit(value, key);
  } catch {
    // 读不到就当空（fail-open：拿不到定义只是描述空着，不许把整份清单带崩）。
  }
}

/**
 * 宿主视图里的**工具定义**（名字 → 定义）。
 *
 * ★★ 2026-12-11（bug 2a「被收起的工具显示（无描述）」）：这份定义是**描述与参数的来源**。
 *   根因：`ctx.tools.schemas(agent)` 返回的是 **restrict 之后**的可见集 ——
 *   被收起的工具已经被收走、不在里面 ⇒ 清单里它们的描述/参数全空（显示「（无描述）」/「无参数」）。
 *   而宿主视图里：
 *     · `registrations` = **完整注册表**（含被收起的那些）⇒ Map<name, { when?, definition? }>
 *     · `visible`       = Map<name, definition>（只含现在看得见的）
 *   ⇒ 描述/参数从这儿取回来；**schemas() 里有的仍以 schemas 为准**（那份更精确）。
 *
 * ★ 读不到定义 ⇒ 保持老行为（空描述占位）：**不许抛错、不许编描述**。
 *
 * @param {any} view 宿主给的 tools.view(agent) 结果
 * @returns {Map<string, any>}
 */
function hostToolDefinitions(view, globalViews = []) {
  // ★ 适配层已经把定义解包好了（resolvedDefinitions：老线还额外并入了全局视图补缺的那份）。
  if (Array.isArray(view?.known)) {
    const bag = view.resolvedDefinitions instanceof Map && view.resolvedDefinitions.size > 0
      ? view.resolvedDefinitions
      : (view.definitions instanceof Map ? view.definitions : new Map());
    return new Map(bag);
  }
  const out = new Map();
  const put = (name, definition) => {
    if (typeof name !== 'string' || !name) return;
    if (!definition || typeof definition !== 'object') return;
    // ★★ 先到先得，但**空描述不许占位**（2026-12-12 真机验证发现的第二个坑）。
    //   真机读数：146 个收起工具里绝大多数取回了描述，可 `job_output` / `job_kill` / `job_list`
    //   这三个仍然「（无描述）」—— 它们在**更早那个来源**里先被放进来了一份**没有描述**的定义，
    //   于是后面的全局视图（那份有完整描述）被「先到先得」挡在门外。
    //   ⇒ 规则改成：已有条目**没有描述**而新条目**有描述**时，用新的覆盖。
    //     反过来（已有有描述、新的是空的）永不覆盖 ⇒ 精确的那份仍然优先。
    const previous = out.get(name);
    const previousHasDescription = typeof previous?.description === 'string' && previous.description.trim() !== '';
    const nextHasDescription = typeof definition.description === 'string' && definition.description.trim() !== '';
    if (!previous || (!previousHasDescription && nextHasDescription)) out.set(name, definition);
  };
  // ① registrations = 完整注册表（**被收起的工具也在这儿**）—— 描述/参数的主要来源。
  eachToolEntry(view?.registrations, (registration, name) => {
    if (!registration || typeof registration !== 'object') return;
    if (registration.definition && typeof registration.definition === 'object') {
      put(name, registration.definition);
      return;
    }
    // 少数宿主把定义直接挂在 registration 上（没有 definition 子字段）—— 也认。
    if (typeof registration.description === 'string' || registration.parameters) put(name, registration);
  });
  // ② visible = Map<name, definition> —— 注册表里没有的，用它补上。
  eachToolEntry(view?.visible, (definition, name) => put(name, definition));
  // ③ ★★ 全局视图 —— **被收起的工具只能从这儿拿到定义**（2026-12-12 真机验证发现的真 bug）。
  //
  //   宿主 tools.view(scope) 的实现里，registrations 只在「这个 scope 看得见它」时才写：
  //     if (layers.every((layer) => layer.admits(name))) { visible.set(...); registrations.set(...); }
  //   而收起走的就是 agent scope 上的 restrict ⇒ 被收起工具在 agent 视图的
  //   registrations / visible 里**都不存在**（只在 knownNames 里留个名字）。
  //   于是 ① ② 对它们永远取不到定义 ⇒ 真机照样显示「（无描述）」「无参数」。
  //
  //   正确来源是**全局视图**：restrict() 明确只作用于 agent scope
  //   （宿主原文：a context-global restriction would mask every agent —— 它拒绝全局 restrict），
  //   所以 tools.view()（不传 scope）看到的是完整注册表，含被收回的那批。
  //
  //   顺序仍是「agent 视图优先、全局只补缺」：可见工具用 agent 那份最精确
  //   （可能被 scoped 工具遮蔽过），全局只填 ①② 没给出定义的名字。
  for (const globalView of globalViews) {
    eachToolEntry(globalView?.registrations, (registration, name) => {
      if (!registration || typeof registration !== 'object') return;
      if (registration.definition && typeof registration.definition === 'object') {
        put(name, registration.definition);
        return;
      }
      if (typeof registration.description === 'string' || registration.parameters) put(name, registration);
    });
    eachToolEntry(globalView?.visible, (definition, name) => put(name, definition));
  }
  return out;
}

/**
 * 取「宿主这一轮的已知工具全集」当**清单池**（与代理走的是同一个池子）。
 *
 * ★★ 2026-12-06（单 2「清单与代理同源」）：这正是真机事故的修法。
 *   事故：系统提示里写着「vault_ 8 个被收起」，但 tool_visibility_list 用**准确关键词**
 *   查 vault_run 却「没找到」（清单只有 41 个），而 tool_visibility_invoke 调 vault_run **调到了**。
 *   根因：清单池取的是 `ctx.tools.schemas(agent)` ∩ 会话作用域（**窄**），
 *         代理走的是 `ctx.tools.execute()` 的**全局注册表**（**宽**）⇒ 两个来源宽度不同。
 *   ⇒ 清单池与代理**同一个数据源**：宿主这一轮报出来的已知工具全集。
 *   ★ 条件式注册的那批剔除掉（它们这一步真调不了 —— 清单不许列调不通的名字）。
 *   ★ 读不到宿主视图 ⇒ 返回 null（调用方退回老行为：schema 全体 + executable 过滤）。
 *   ★★ 2026-12-11（bug 2a）：**一并把定义取出来**（registrations/visible 里那份）——
 *     被收起的工具不在 schemas() 里，可它们的定义就在这儿 ⇒ 描述与参数不再丢。
 *
 * @param {any} ctx
 * @param {any} agent
 * @returns {{names: string[], conditional: Set<string>, definitions: Map<string, any>}|null}
 */
function hostKnownToolScope(ctx, agent) {
  try {
    // ★ 宿主工具表只有一个入口（适配层）：老线 view / 新线注册表 getAll，两条线同一份形状。
    const view = hostViewOf(agent?.ctx?.tools ?? ctx?.tools, agent);
    // ★ 只认「按作用域读到」的那份：schemas 兜底没有作用域概念（那是一份全局目录），
    //   拿它当「这个会话的已知全集」会把别的会话的工具也算进来 ⇒ 退回老的 executable 过滤路。
    if (!hasScopedHostView(view)) return null;
    const conditional = new Set(view.conditional ?? []);
    const names = [];
    const seen = new Set();
    for (const name of view.known ?? []) {
      if (typeof name !== 'string' || !name) continue;
      if (conditional.has(name)) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    if (names.length === 0) return null;
    return { names, conditional, definitions: hostToolDefinitions(view) };
  } catch {
    return null;
  }
}

/* ═══════════════ 「可见集 + deny 名单」的那**一份**计算结果（闸门与收窄同源）═══════════════
 *
 * ★ 为什么要有这个缓存（2026-12-07，task-26）：
 *   收窄层（computeDenyList → tools.restrict）与代理闸门（isToolVisibleToProxy）
 *   回答的是**同一个问题**：「这个工具现在看得见吗」。
 *   两处**各算一次** ⇒ 两个「可见」未必是同一份（工具表变了、配置变了、中间插了一次收窄）
 *   ⇒ 出现「看得见却调不到」这种**死路**（原生路径被 deny 挡住、代理又被闸门拒）。
 *   ⇒ 算**一次**，按会话作用域存起来；两处都读**这一份**。
 *
 * ★ 为什么按会话作用域分桶（不是全局一份）：
 *   每个会话的工具表**不一样**（主代理有 ops_bash、子代理没有）⇒ 一份全局缓存会串味。
 *   WeakMap：会话没了，条目自动消失（与 runtime.restrictedAgents 同一个套路）。
 */

/**
 * 这一份计算结果的存放处（按会话作用域分桶）。
 * @param {object} runtime
 * @returns {WeakMap<object, object>|null}
 */
function residentViewsOf(runtime) {
  if (!runtime || typeof runtime !== 'object') return null;
  if (!runtime.residentViews || typeof runtime.residentViews.get !== 'function') {
    runtime.residentViews = new WeakMap();
  }
  return runtime.residentViews;
}

/**
 * 缓存快照的**输入签名** —— 「这份可见集是按哪套输入算出来的」。
 *
 * ★★ 为什么必须有它（2026-12-12，用户报障：代理闸门读过期缓存导致死锁）：
 *   缓存（residentViews）以前**只按 agent 存**，不记「按什么输入算的」，读取时也不比对。
 *   于是只要「算完之后输入变了、而收窄层还没来得及重算」，代理闸门就会拿着**过期的可见集**
 *   回答「这个工具现在看得见」⇒ 拒绝代理；可原生那条路是按**最新 deny** 收起的 ⇒
 *   两条路都堵死（死锁）。真机读数：protectBreakdown 与 lastRestrict 两次计算相隔 25ms、结果不同。
 *
 * 签名覆盖**所有进入判定的输入**（= computeVisibleSets 真正读的那些），逐项与理由：
 *
 *   | 输入 | 段 | 它为什么影响可见集 |
 *   |---|---|---|
 *   | 工具表（可收名单排序指纹） | `t:` | 宿主启停插件 / 会话层发布新工具 ⇒ 全集与可收范围都变 |
 *   | `hiddenTools` | `c:` | 收起名单本身就是「谁被收起」的唯一真相 |
 *   | `defaultNewToolResident` | `c:` | 新出现的工具默认常驻/默认收起 ⇒ 决定它们进 🟢 还是 🔵 |
 *   | `packageOverrides` | `c:` | 手工改包归属 ⇒ 老配置「按包常驻」展开成哪些工具会变 |
 *   | `packageResident` | `p:` | **false ⇒ 按包常驻整条失效**（`packageMode=false`）⇒ 可见集整个重算；它还同时关掉主代理收起那段 |
 *   | `narrow` | `n:` | **false ⇒ 逃生口：一个都不收**（`narrowOn=false`）⇒ 全部常驻，可见集变全量 |
 *   | `mainAgentReadOnly` | `r:` | false ⇒ 主代理不再被强制收起 `edit`/`write` 那批 ⇒ 它们从 🔵 回到 🟢 |
 *   | `mainAgentHidden`（有效值） | `h:` | 主代理收起名单本身（含默认值）⇒ 决定哪几个从 🟢 挪到 🔵 |
 *
 *   ★ 读 `runtime.config` 而**不是**「此刻生效的活配置」：computeVisibleSets 读的就是
 *     `runtime.config`（配置变了时收窄层会先 `refreshRuntimeConfig` 刷新它）。
 *     签名与判定读同一份，才不会出现「签名说变了、判定其实没变」的白重算。
 *   ★ 只放这几项：这**就是** computeVisibleSets 读的全部配置输入。再塞别的
 *     （dataDir、统计开关之类）只会让缓存在无关改动上白失效。
 *   ★ deny 名单**不作为比对项**：它是上面这些输入的**确定性函数**，输入相同则 deny 必然相同；
 *     反过来拿「当前 deny」去比对，就得先把 deny 重算一遍 —— 那等于取消缓存本身。
 *     快照里仍然**存**一份 deny 指纹（denySig），用于诊断与自检自证，不参与判定。
 *
 * @param {object} runtime
 * @param {any} agent
 * @returns {string} 签名（算不出来就返回空串 ⇒ 调用方按「缓存不可信」处理）
 */
function residentViewInputSignature(runtime, agent) {
  if (!runtime || typeof runtime !== 'object') return '';
  // ★ 读 runtime.config（判定读的那一份），不要读「此刻生效的活配置」—— 见上面的说明。
  const config = runtime.config ?? {};
  return [
    't:' + signatureOfNames(collectRestrictableNames(agent)),
    'c:' + signatureOfResidentConfig({
      hiddenTools: config.hiddenTools,
      defaultNewToolResident: config.defaultNewToolResident,
      packageOverrides: config.packageOverrides,
    }),
    // packageResident：默认 true；**只有明确的 false** 才关掉「按包常驻」。
    'p:' + (config.packageResident !== false ? '1' : '0'),
    // narrow：默认 false（不收）；只有明确的 true 才真的收窄。
    'n:' + (config.narrow === true ? '1' : '0'),
    // mainAgentReadOnly：默认 true；明确的 false ⇒ 主代理不再被强制收起 edit/write 那批。
    'r:' + (config.mainAgentReadOnly !== false ? '1' : '0'),
    // mainAgentHidden：主代理收起名单的**有效值**（含默认值），决定哪几个从 🟢 挪到 🔵。
    'h:' + signatureOfNames(mainAgentHiddenToolNames(runtime) || []),
  ].join('\u0001');
}

/**
 * 记住这一份计算结果（收窄层算完就存下来）。
 *
 * ★ 缓存**只是加速，不是判据**：读不到 / 签名对不上就现算（见 readResidentView）。
 * @param {object} runtime
 * @param {any} agent 会话作用域
 * @param {object} computed computeVisibleSets 的结果
 * @param {{sig:string, denySig:string}} stamp 这份结果的输入签名
 */
function rememberResidentView(runtime, agent, computed, stamp) {
  const views = residentViewsOf(runtime);
  if (!views || !agent || typeof agent !== 'object' || !computed) return;
  try { views.set(agent, { view: computed, sig: stamp?.sig ?? '', denySig: stamp?.denySig ?? '' }); } catch { /* 忽略：缓存坏了不影响判定 */ }
}

/**
 * 读这一份计算结果 —— **只读「输入没变」的那一份**。
 *
 * ★★ 2026-12-12（死锁修复）：读之前先比输入签名，**不一致就返回 null**（调用方现算）。
 *   只比「是不是这个 agent 存的」是不够的 —— 那正是死锁的根：算完之后配置/工具表变了，
 *   缓存却还是老的 ⇒ 代理闸门说「看得见」（拒绝代理），原生那条路已经按新 deny 收起。
 * ★ 空签名（算不出当前输入）⇒ 一律不信缓存（宁可现算一次，也不拿过期的当判据）。
 *
 * @param {object} runtime
 * @param {any} agent 会话作用域
 * @returns {object|null} 与当前输入一致的快照；不一致/读不到 ⇒ null
 */
export function readResidentView(runtime, agent) {
  const views = residentViewsOf(runtime);
  if (!views || !agent || typeof agent !== 'object') return null;
  let entry = null;
  try { entry = views.get(agent) || null; } catch { return null; }
  // ★ 形状不认（旧版直接存 computed 对象，没有 sig）⇒ 当作没有缓存，现算。
  if (!entry || typeof entry !== 'object' || !entry.view || typeof entry.sig !== 'string') return null;
  if (!entry.sig) return null;
  const current = residentViewInputSignature(runtime, agent);
  if (!current) return null;
  if (entry.sig !== current) {
    // ★ 过期 ⇒ **不信它**（不是「顺手更新」：更新要重算，那是调用方的事）。
    return null;
  }
  return entry.view;
}

/**
 * 只读晴雨表（**给自检/排障用**）：不管签名对不对，把存着的那份原样取出来。
 *
 * ★ 为什么要有：自检要能证明「过期快照确实存在过」（否则说不清死锁是怎么来的），
 *   而 readResidentView 修复后已经读不到它了。
 * @param {object} runtime
 * @param {any} agent
 * @returns {{view:object, sig:string, denySig:string}|null}
 */
export function peekResidentView(runtime, agent) {
  const views = residentViewsOf(runtime);
  if (!views || !agent || typeof agent !== 'object') return null;
  try {
    const entry = views.get(agent) || null;
    if (!entry || typeof entry !== 'object' || !entry.view) return null;
    return entry;
  } catch { return null; }
}

/**
 * 判定层要的那份「运行时归属对象」—— 归属表 ∪ **用户显式指定归属的那几个工具**。
 *
 * ★ 为什么要并这一小撮（2026-12-07，task-26）：
 *   lib/packages.js 的归属表（ownerToolData）只覆盖**归属数据里有的**那些工具名；
 *   用户在配置里**显式**给某个工具指定了归属（packageOverrides）时，
 *   那个工具若还没进归属数据（刚装上的插件、这一轮才出现的会话层工具），
 *   归属表就**扫不到它** ⇒ 老配置里「按包常驻」展开不到它 ⇒ 它被算成「收起」
 *   ⇒ **用户勾了的常驻包的工具被误收**。
 *   ⇒ 把「这一轮工具表里 + 用户显式指定归属的那几个」并进归属表：
 *   用户的**显式指定**立刻算数，不等归属数据下一次刷新。
 *
 * ★ 为什么**只并这一小撮**（不并整张工具表）：
 *   整张并进去 ⇒ 归属表里没有的那些工具都会被算成「宿主牌子的工具」
 *   ⇒ 它们的归属从「算不出来」变成「宿主」⇒ 常驻判定整个变了
 *   ⇒ 用户没勾宿主那一类时，它们会被**多收**一批（口径变了，不该由这里改）。
 *
 * ★ 为什么要缓存（同一份归属 + 同一份工具表 ⇒ 同一份结果）：
 *   每次现拼一份新对象 ⇒ lib/packages.js 那边的归属缓存每次都失效（按对象身份算键）
 *   ⇒ 每轮都要把归属重算一遍（几百次 resolveOwner）。
 *
 * @param {object|null} ownership lib/packages.js 的运行时归属对象
 * @param {Record<string,string>} [overrides] 用户显式指定的归属（工具名 → 包名）
 * @param {readonly string[]} universe 宿主这一轮的工具全表
 * @returns {object|null} 并好的那份（没有要并的就原样返回）
 */
let residentOwnershipMemo = { src: null, sig: '', value: null };

function ownershipWithOverrides(ownership, overrides, universe) {
  const names = Array.isArray(universe) ? universe : [];
  const inUniverse = new Set(names);
  const wanted = [];
  for (const [name, pkg] of Object.entries(overrides && typeof overrides === 'object' ? overrides : {})) {
    if (typeof name !== 'string' || !name) continue;
    if (typeof pkg !== 'string' || !pkg) continue;
    if (!inUniverse.has(name)) continue;
    wanted.push([name, pkg]);
  }
  if (wanted.length === 0) return ownership ?? null;
  const sig = signatureOfNames(names) + '|' + wanted.map(([n, p]) => n + '>' + p).sort().join(',');
  if (residentOwnershipMemo.src === ownership && residentOwnershipMemo.sig === sig) {
    return residentOwnershipMemo.value;
  }
  const base = (ownership && typeof ownership === 'object')
    ? ownership
    : { degraded: false, tools: {}, hostPackageTools: {}, hostToolNames: [] };
  const tools = { ...(base.tools && typeof base.tools === 'object' ? base.tools : {}) };
  for (const [name, pkg] of wanted) tools[name] = pkg;
  const value = { ...base, tools };
  residentOwnershipMemo = { src: ownership, sig, value };
  return value;
}

/**
 * 老配置里勾的**包名**（不是工具名前缀）—— 那几条要靠**归属数据**才展开得出来。
 *
 * ★ 前缀（以 `_` 结尾）靠 startsWith 展开、不靠归属数据 ⇒ 不算。
 * ★ 「__all__ / __none__」这类哨兵也以 `_` 结尾 ⇒ 同样不算（它们各有各的分支）。
 *
 * @param {unknown} packages 用户勾的常驻包名单
 * @returns {string[]} 按包名勾的那几条
 */
function pinnedPackageNames(packages) {
  const out = [];
  for (const entry of Array.isArray(packages) ? packages : []) {
    if (typeof entry !== 'string') continue;
    const name = entry.trim();
    if (!name || name.endsWith('_')) continue;
    out.push(name);
  }
  return out;
}

/**
 * 归属数据**一个工具都不认得**吗？
 *
 * ★ 为什么要这个判据（2026-12-07，task-26）：
 *   收起名单 = 全集 − 常驻；「常驻」里按包的那部分要靠**归属数据**展开。
 *   归属数据**空的**（定位不到 profile / 没装插件 / 扫描失败）⇒ 一个包都展开不出来
 *   ⇒ 收起名单会把工具表里的东西**全收掉** ⇒ 会话工具全没
 *   （真机事故的形状：write/edit/subagent 一起不见，会话当场废掉）。
 *   ⇒ 这种情况下**这一轮不收**（fail-open：宁可多露，也不让会话工具全没）。
 *
 * ★ 边界：归属数据**认得一些工具、只是某个包展开不出来** ⇒ 不 fail-open
 *   （那是「那个包在这台机器上确实没有工具」，不是「归属数据坏了」）。
 *
 * @param {object|null} ownership lib/packages.js 的运行时归属对象
 * @returns {boolean} true = 一个工具都不认得
 */
function ownershipKnowsNoTool(ownership) {
  if (!ownership || typeof ownership !== 'object') return true;
  const tools = ownership.tools;
  if (tools && typeof tools === 'object' && Object.keys(tools).length > 0) return false;
  const hostPackages = ownership.hostPackageTools;
  if (hostPackages && typeof hostPackages === 'object' && Object.keys(hostPackages).length > 0) return false;
  const hostNames = ownership.hostToolNames;
  if (hostNames) {
    const count = typeof hostNames.size === 'number'
      ? hostNames.size
      : (Array.isArray(hostNames) ? hostNames.length : 0);
    if (count > 0) return false;
  }
  return true;
}

/**
 * 判定层那份「**宿主不让收**」名单（**唯一实现** —— 2026-12-13，t28）。
 *
 * ★ 语义：**全集 − 同一作用域的「可被收」− 锁名单**。
 *   · 「同一作用域」是关键：全集与可收名单必须来自**同一次** tools.view(scope) ——
 *     拿两份不同来源的名单相减，差集会被撑大（真机：payload 129/117 ⇒ 差 12 个误标）。
 *   · 锁名单**不在**这一类里：锁 = 插件护着它（🟢 常驻）；收不掉 = 宿主不让收（🟡）。
 *     判定层的顺序是「先判锁」⇒ 锁永远不进这一类（页面另算，见 buildViewModel）。
 *
 * ★ 为什么单独立一个函数（而不是内联在 computeVisibleSets 里）：
 *   设置页那份「不可取消」名单必须与判定层**同一个数、同一个名单** ⇒ 只能有一份实现。
 *   页面**不许**自己相减（页面那份「拿两份名单相减」的旧实现已删干净 —— 名字也一起删了，
 *   全仓搜那个名字 = 0 命中，别再写回来）。
 *
 * @param {Iterable<string>} universe 宿主本轮的全集（同一份 view 取的）
 * @param {Iterable<string>} restrictable 同一作用域的「可被收」
 * @returns {Set<string>} 宿主不让收的那些
 */
export function judgedUnrestrictableNames(universe, restrictable) {
  const allow = new Set(restrictable instanceof Set ? restrictable : (restrictable || []));
  const out = new Set();
  for (const name of (universe || [])) {
    if (typeof name !== 'string' || !name) continue;
    if (allow.has(name)) continue;
    if (isLockedToolName(name)) continue;
    out.add(name);
  }
  return out;
}

function computeVisibleSets(runtime, scopeCtx, agent) {
  const tools = scopeCtx?.tools;
  if (!tools) {
    return { error: '会话 ctx 上没有 tools 服务' };
  }
  // ★ 宿主工具表只问**适配层**（老线 view / 新线注册表），这里不再直接碰宿主接口。
  const view = hostViewOf(tools, agent);
  if (!hasScopedHostView(view)) {
    return { error: view?.error ? ('宿主工具视图读不到：' + view.error) : '宿主工具视图读不到' };
  }
  const restrictable = [...(view?.restrictable ?? [])];
  if (restrictable.length === 0) return { error: '没有可收的全局工具' };

  // ★ 保护集合**只算一次**（2026-12-02 task-84 的真机事故：诊断那份单独算、
  //   判定层那份又算一次 ⇒ 两个数天生可能不同；而且诊断那段引用过一个**根本没定义的**
  //   protectedSet ⇒ 抛 ReferenceError ⇒ runtime.json 里留下的是**上一轮的旧值**，
  //   看着像「改了没生效」）。
  //   ★ 2026-12-05（task-37）：判定层（decide）连同它的统计分支**整条删掉了** ——
  //   它算出来的 resident 混着统计常驻，可见性**只由「勾选」决定**（见下面 visible 三个来源）。
  //   ⇒ 现在这里算出来的保护集合**只用于诊断**（protectedPackages 那几行）。
  const expanded = expandProtectedTools(restrictable, runtime);
  // ★★ 「可见」不再是四个来源的并集 —— 每个工具**恰好一个状态**（方案 2026-12-06 第一节）：
  //   🟢 常驻   = 锁名单里的 ∪ 用户勾了的                 ⇒ 模型看得见
  //   🔵 已收起 = 都没命中                               ⇒ 模型看不见，走代理能调
  //   🟡 收不掉 = 宿主不让收的（不在 restrictableNames 里）⇒ 模型看得见
  //
  //   判定顺序（从上往下，命中就停）：
  //     ① 锁名单里的（2 个元工具 + ask_user_question）→ 🟢 常驻
  //     ② 宿主不让收的（不在宿主 restrictableNames 里）→ 🟡 收不掉
  //     ③ 用户勾了？→ 🟢 常驻
  //     ④ 都没命中 → 🔵 已收起
  //
  //   ★ **不写死任何工具名或前缀**：🟡 那一类**靠宿主自己的 restrictableNames 自动认出来**
  //     （用户以后把别的工具做成会话层工具，它自动归到 🟡，代码一个字都不用改）。
  //   ★ **统计完全不参与**：原先 visible 里并着 decision.resident，它混着「统计常驻」，
  //     于是同一份勾选会因调用次数不同而收出**不同**的名单 —— 那正是用户不想要的「自动」。
  //     统计只用来在设置页显示数字给人看，由用户自己判断勾哪些。
  //   ★ 2026-12-05（task-37）：判定层（decide）连同它的统计分支**整条删掉了**，
  //     这里连一次 decide() 都不调。
  //   ★ 保护名单**不再是第二道关**：原先 expanded.tools（保护名单）整包并进 visible，
  //     现在它的内容由「勾选」决定（勾了 ⇒ 常驻；不勾 ⇒ 收起）。
  //   ★★ 2026-12-06（单 1「删死代码」）：这里原来还写死了**一个工具名**（宿主保留的传输名）—— **已删**。
  //   「宿主不让收的那些」**不再由我们猜**，而是宿主收窄时自己报错告诉我们（见 restrictWithHostReport）。
  const protectNames = [...OWN_TOOL_NAMES];
  // ★★ 按插件包常驻（v4，2026-11-30 用户拍板的简化方案）。
  //
  //   为什么不再按「调用频率统计」精挑：实测前 5 个工具占 68.7%、前 25 个占 91.2%，
  //   调用极度集中；但按工具挑维护不住（插件一增删工具就漏），按包一刀切覆盖 78.4%
  //   且规则一句话说清。
  //   ★★ packageResident=false **没有**「退回统计式名单」那条退路（那条路 2026-12-05 已删）：
  //     packageMode=false ⇒ packageVisible 直接为空 ⇒ 只剩「手动常驻名单 + 元工具」可见，
  //     其余几乎全部收起（想一个都不收请用 narrow:false）。
  // ★★ 宿主这一轮的「已知工具全集」= 三态判定的**全集**（每个工具恰好落进一类）。
  //   knownNames 是宿主的**全量口径**（inherited ∪ own），
  //   ⊇ restrictableNames（能收的）∪ visible（看得见的）⇒ 三个集合加起来 = 全集。
  //   ★ 读不到 knownNames 时退回「可收的 ∪ 看得见的」（老版本宿主没有 knownNames）。
  //   ★★ 2026-12-07（task-26）：这份全集**就是**判定层要的「工具全表」——
  //     收起名单（唯一真相）要拿它当全集才算得出来（见下面 resolveResidentSelection 那段）。
  //   ★ **同一份 view 取的**：整条判定链**只问一次** tools.view(agent)（不许两处各问一次
  //     —— 两份口径打架是本仓反复吃亏的地方）。
  // ★★ 2026-12-12（t21）：**条件式注册的那批剔除掉** —— 与清单池（hostKnownToolScope）同一个口径。
  //   它们这一步真调不了，宿主的工具表里也不会把它们交给模型；留在 universe 里
  //   就会既算进「总数」又算进「收不掉/常驻」，于是清单说 196、诊断说 198（真机就这样）。
  const conditionalNames = conditionalToolNames(view);
  const universe = hostKnownToolNames(view).filter((name) => !conditionalNames.has(name));
  const restrictableSet = new Set(restrictable);

  const packageMode = runtime.config?.packageResident !== false;
  // ★★ 2026-12-04（task-18）：residentPackages 装的是**工具名前缀**（codekg_ / ops_ / …）。
  //   老配置里的**包名**由 lib/packages.js 的 resolveResidentSelection 在**读的时候**换算
  //   （并留「老包名」兜底档 ⇒ 归属数据拿不到时也不丢常驻）。
  //   ⇒ **profile 文件一个字都不改**，迁移不靠写回。
  // ★★★ 收起名单（**唯一真相**，新存储）：**非空**才算数。
  //   ★ 为什么空的不算：空数组 = 「一个都不收起」= 跟「没存过配置」**一个意思**
  //     （全都常驻）—— 它不携带任何新信息。若把它当「存过的收起名单」传下去，
  //     lib/packages.js 的 resolveResidentSelection 就**不再走老配置换算那条路**
  //     （它只在 hiddenTools 缺席时才换算）⇒ 老配置（residentPackages / residentTools）
  //     被整个盖掉 ⇒ **一个工具都收不掉**（deny 名单恒为空）。
  //   ⇒ 空的**不传**，让老配置那条换算路继续走；用户真存了收起名单（非空）才用它。
  //   ★ 真存了「一个都不收起」也不丢：那时老字段已被设置页写回删掉
  //     ⇒ 走老配置换算 ⇒ 「没存过配置 ⇒ 全开」⇒ 同样是一个都不收起。
  // ★★★ 2026-12-07（task-29）：收起名单（**唯一真相**）直接传下去 ——
  //   **空名单就是「一个都不收起」**（= 全部常驻），不再有「空 ⇒ 当没配过」那层意思。
  const pkgCfg = {
    hiddenTools: runtime.config?.hiddenTools,
    packageOverrides: runtime.config?.packageOverrides,
    // ★★ 2026-12-07（task-33）：**新出现的工具默认常驻还是默认收起** —— 传下去。
    //   ★ 不加这行 ⇒ 判定层（lib/packages.js 的 resolveResidentSelection）永远收不到这个值
    //     ⇒ 一律走默认 true ⇒ **用户在设置页关掉这个开关不起作用**（白点）。
    //   ★ runtime.config 是 normalizeConfig 的产物（lib/index.js 的 `config: normalized`），
    //     这里的值已经是**规整后的布尔**（只有明确的 false 才是 false）。
    defaultNewToolResident: runtime.config?.defaultNewToolResident,
  };
  // ★★★ 2026-12-07（task-26）：**收起名单算不出来 ⇒ 一个都收不掉**（deny 名单恒为空）。
  //   根因：新口径「不在收起名单 = 常驻」要拿**工具全表**当全集（老配置换算：
  //   收起 = 全集 − 常驻）。不把工具全表传进去 ⇒ 全集退回归属数据那份
  //   （自检进程里是空的）⇒ 收起名单恒为空 ⇒ **全都常驻** ⇒ deny 名单是空的。
  //   ⇒ 这里把**宿主这一轮的工具全表**（上面同一份 view 取的）传进去。
  const residentCtx = {
    toolNames: universe,
    // ★ 运行时归属对象（工具 → 归属包）：老配置里的**包名/前缀**要靠它展开成工具名。
    //   ★ 把「用户显式指定归属的那几个工具」并进去（见 ownershipWithOverrides）：
    //   用户的显式指定立刻算数 ⇒ 用户勾了的常驻包的工具不会被误收。
    runtime: ownershipWithOverrides(getRuntimeOwnership(), pkgCfg.packageOverrides, universe),
  };
  // ★★ 算**一次**（不是每个工具一次）：老配置换算的代价与工具数成正比，
  //   逐个工具调一次会把同一份换算重算 N 遍（而且传了 toolNames 就不走换算缓存）。
  const selection = resolveResidentSelection(pkgCfg, residentCtx);
  // ★★★ 2026-12-26（t1）：判定层这次算出的「待定隐藏 / 已定档」随 computed 一起交给收窄层
  //   （applyRestrict）—— 只有收窄层经宿主 configEditor 写回成功后才定档；这里只算、不写。
  const ownershipDecisions = {
    pendingHiddenTools: Array.isArray(selection?.pendingHiddenTools) ? selection.pendingHiddenTools : [],
    settledToolNames: Array.isArray(selection?.settledToolNames) ? selection.settledToolNames : [],
    configuredHiddenTools: Array.isArray(selection?.configuredHiddenTools) ? selection.configuredHiddenTools : [],
  };
  // ★ fail-open：老配置勾了**包名**（要靠归属数据才展开得出来），
  //   而归属数据**一个工具都不认得** ⇒ 「按包常驻」那部分根本算不出来
  //   ⇒ 收起名单会把工具表里的东西**全收掉** ⇒ 这一轮**不收**
  //   （宁可多露，也不让会话工具全没 —— 真机事故的形状）。
  const hiddenByConfig = (selection && selection.hiddenTools instanceof Set)
    ? selection.hiddenTools
    : new Set();
  // 「按勾选常驻」= **不在收起名单里**的那些（锁住的那几个不在里面 —— 它们永远常驻）。
  const packageVisible = new Set();
  if (packageMode) {
    for (const name of restrictable) {
      if (!hiddenByConfig.has(name)) packageVisible.add(name);
    }
  }

  // ★★ 逃生口：narrow 关掉 ⇒ 一个都不收。
  //   ★ 这条判断**必须留在本函数里**（不能只靠 applyRestrict 那道）：
  //     判定层（decide）已删（2026-12-05 task-37），这里可见性只由 visible 决定 ——
  //     不在这里自己判 narrow，narrow:false 就会照样收。
  const narrowOn = runtime.config?.narrow === true;

  const visible = new Set();
  // ══════════════════════════════════════════════════════════════════════
  // ★★★ 三态判定（方案 2026-12-06）：每个工具**恰好**落进下面三类中的一类。
  //   🟢 常驻（resident）        = 看得见，代理**拦**（必须原生调用）
  //   🔵 已收起（hidden）        = 看不见，代理**放行**（代理是它唯一的通路）
  //   🟡 收不掉（unrestrictable）= 看得见，代理**拦**（宿主不让收，原生调用才对）
  // ══════════════════════════════════════════════════════════════════════
  const resident = new Set();
  // ★★★ 「宿主不让收」那一份 = **唯一实现**（judgedUnrestrictableNames）★★
  //   页面那份「不可取消」名单也是它算出来的（设置路由把判定层这份递下去）⇒
  //   两边**不可能**各说各话。
  //   ★ 为什么以前会差出十几个（2026-12-13，t28）：
  //     页面自己算的是「(页面列出的工具 ∩ 宿主本轮工具表) − payload.restrictableNames」，
  //     而 payload 的 restrictableNames 是**注入**的那份（这个会话的口径），
  //     payload 列出的工具却是 runtime+live+persisted **三份并集** ⇒ 差集被撑大
  //     （真机：payload 129/117 ⇒ 差 12 个被误标成「DSH 不让藏」＋锁死 3 个＝用户看到的 15/36）。
  //     ⇒ **判据只有一份**（这一份），页面只负责显示。
  const unrestrictable = judgedUnrestrictableNames(universe, restrictableSet);
  const hidden = new Set();
  for (const name of universe) {
    // ① 锁名单里的 → 🟢 常驻。
    //    判据**只有一条**：isLockedToolName（lib/packages.js：前缀 + 显式名单两条规则）。
    //    protectNames（本插件元工具）是它的一部分 —— 以前分散在两处的口径**合成一类**。
    //    ★ 锁名单**不在**「收不掉」那一类里（judgedUnrestrictableNames 里已剔掉）：
    //      锁 = 插件护着它（🟢 常驻）；收不掉 = 宿主不让收（🟡）—— 两回事。
    if (isLockedToolName(name)) { resident.add(name); continue; }
    // ② 宿主不让收的（不在宿主 restrictableNames 里）→ 🟡 收不掉。
    //    它们模型**看得见**、我们**收不掉**（宿主 restrict() 只认 restrictableNames）⇒
    //    原生调用才对；走代理是多余的，而且代理调用不产生宿主会话里的 tool/call 记录
    //    ⇒ 别的功能会判定成「没批准」（这正是 2026-12-06 那次代理闸门事故）。
    if (unrestrictable.has(name)) continue;
    // ③ 用户勾了 → 🟢 常驻。
    //    packageVisible = 勾选的包/工具；manualResident = 按名字常驻的名单。
    //    narrow 关掉（逃生口）⇒ 相当于「全都勾了」⇒ 全部常驻。
    if (!narrowOn || packageVisible.has(name)) { resident.add(name); continue; }
    // ④ 都没命中 → 🔵 已收起（看不见，走代理能调）。
    hidden.add(name);
  }
  // ★ 模型看得见的 = 🟢 常驻 ∪ 🟡 收不掉（两个都看得见，区别只是「为什么不能收」不同）。
  for (const name of resident) visible.add(name);
  for (const name of unrestrictable) visible.add(name);
  // ★ 本插件自己的元工具（protectNames）：永远看得见、永远不许收自己。
  for (const name of protectNames) visible.add(name);

  // ★ 主代理只读开关（2026-12-05 task-54 起**默认关闭**）：打开时 edit / write 对**主代理**收起，
  //   子代理保留（restrict 按 scope 隔离，
  //   宿主 dsh-tools/lib/index.js:449「Restrict global tools for THE CALLING AGENT SCOPE」）。
  //   `agent` 为 undefined 表示全局视图（不是某个具体代理），此时不收起。
  //   ★★ **必须判「是不是主代理」**：`agent !== undefined` 对**每一个**代理都为真
  //   （task-28 诊断发现的第二处缺陷）—— 照旧写就会把子代理的 edit / write 也收掉，
  //   「派活给子代理写文件」整条流程会断。
  //   判据见 isMainAgent()：拿不到证据就返回 false（宁可不收，不误伤子代理）。
  const hidesForMainAgent = packageMode
    && agent !== undefined
    && isMainAgent(agent)
    && runtime.config?.mainAgentReadOnly !== false;

  // ★ edit / write：即使在「可见」集合里也要对主代理收起。
  //   ★★ 2026-12-06（本次）：这里**从「可见」集合里删掉**（改前只追加进 deny）。
  //     为什么必须删：「看得见」与「调得到」必须是**同一件事** ——
  //       · deny 名单里有   ⇒ 原生调不到；
  //       · 「可见」集合里有 ⇒ 代理闸门会拦（看得见 ⇒ 必须原生调用）。
  //     两边不一致 ⇒ 出现「原生调不到、代理又被拒」的**死路**
  //     （改前那条死路是靠闸门里一条**额外的放行条件**兜着的 ⇒ 判据不止一条）。
  //     现在两边永远一致 ⇒ 闸门判据收敛成**一条**。
  //   ★ deny 名单本身**一个字没变**（还是那批名字、还是那个顺序）。
  if (hidesForMainAgent) {
    for (const name of mainAgentHiddenToolNames(runtime)) {
      if (OWN_TOOL_NAMES.has(name)) continue;  // 我们的元工具永远赢（不许收自己）
      if (!restrictable.includes(name)) continue;
      // ★ 它对主代理**调不到**（原生路径被 deny 挡住）⇒ 代理闸门必须放行
      //   （代理是它唯一的通路）⇒ 从 🟢 常驻挪到 🔵 已收起。
      resident.delete(name);
      hidden.add(name);
      visible.delete(name);
    }
  }

  const deny = [];
  for (const name of restrictable) {
    // ★ deny = 🔵 已收起 ∩ 可收范围（宿主 restrict() 也只认那份名单）。
    //   锁住的那几个在 ① 就归到 🟢 了 ⇒ 天然不在 deny 里（不用再单独判一次）。
    if (hidden.has(name)) deny.push(name);
  }
  // ★★ 0.3.x registry 线（方案A）：提前封禁配置点名的隐藏工具全集。
  //   根因：web_fetch / web_search 这类工具按会话异步加入（preset 作用域），
  //   agent/created 时它们还不在「当前可见 ∪ 无参目录」里 ⇒ 只按 hidden ∩ 当前
  //   可收算 deny 会漏掉 ⇒ 宿主加入后第一次请求露头，下一步 pre-step 才补收。
  //   注册表线的 restrict({deny}) 接受任何名字（可先于注册生效）⇒ 这里直接 deny
  //   resolveResidentSelection 判定出的 hiddenTools（含此刻还没出现的名字）。
  //   老线（view）对未知名字抛错，只在 registry 分支加，view 线一个字节不变。
  //   不写死任何工具名：锁定名单、宿主保留名、用户勾了常驻的都在这里剔掉。
  if (view.line === 'registry' && narrowOn) {
    const alreadyDenied = new Set(deny);
    for (const name of [...hiddenByConfig].sort()) {
      if (alreadyDenied.has(name)) continue;
      // 锁定工具（tool_visibility_* / ask_user_question）永远常驻。
      if (isLockedToolName(name)) continue;
      // 宿主保留名（run_code）不能 deny。
      if (RESERVED_TOOL_NAMES.has(name)) continue;
      // 用户勾了常驻（在 packageVisible 里）的工具绝不误收。
      if (packageVisible.has(name)) continue;
      deny.push(name);
      alreadyDenied.add(name);
    }
  }

  const computed = {
    visible,
    deny,
    total: restrictable.length,
    restrictable,
    expanded,
    protectNames,
    // ★ 这一轮是不是「归属数据不可用 ⇒ fail-open（一个都不收）」（排障时一眼能看出来）。
    // ★ 三态判定的结果（一并交出去：清单要按它标状态，自检要按它证明互斥且完备）。
    states: {
      resident,
      unrestrictable,
      hidden,
      total: universe.length,
      universe,
    },
    // ★★★ 2026-12-26（t1）：新工具默认收起 / 改名继承隐藏的落账材料（判定层产出，收窄层消费）。
    ownershipDecisions,
  };
  // ★★ 记下这一份（2026-12-07，task-26）：收窄层与代理闸门读**同一份** ⇒
  //   「看得见」与「不在 deny 里」永远一致（可见集 = 全集 − 收起集，同一次算出来的）。
  // ★★ 2026-12-12（死锁修复）：存的时候**带上输入签名**（工具表 + 配置 + narrow），
  //   读取时比对；输入变了就不认这份快照（代理闸门改为现算）⇒ 不会拿过期的可见集当判据。
  //   另外存一份 deny 指纹：不参与判定，只用于诊断/自检自证。
  rememberResidentView(runtime, agent, computed, {
    sig: residentViewInputSignature(runtime, agent),
    denySig: signatureOfNames(deny),
  });
  return computed;
}

/**
 * 可见性三态数字的**唯一口径**（2026-12-12 t21）。
 *
 * ★★ 为什么必须只有一份：同一个问题以前有**三份数字**，排查时互相打架（真机读数）：
 *     · tool_visibility_list 现算：196 total / 49 常驻 / 146 收起 / 1 收不掉
 *     · runtime.protectBreakdown：total=restrictable(198) / visibleCount=visible.size(70)
 *     · runtime.lastRestrict：total=198 / keptCount=total−deny(52)
 *   三处的 total、常驻、visible 各按各的口径算，谁也说不清谁对。
 *   ⇒ 现在**只有 computeVisibleSets 那一遍三态判定**算数（每个工具恰好落进一类）；
 *     所有展示/诊断都只读这里给出的四个数，**不许再各算一次**。
 *
 * ★ 口径（每个工具恰好一类，三类互斥且完备）：
 *     total            = 宿主这一轮报出来的已知工具全集（states.universe）
 *     resident         = 🟢 常驻（看得见、代理拦）
 *     hidden           = 🔵 已收起（看不见、代理放行）
 *     unrestrictable   = 🟡 收不掉（看得见、宿主不让收）
 *   不变量：**resident + hidden + unrestrictable === total**（自检断言这一条）。
 *
 * ★ extraVisible：本插件自己的元工具可能**不在宿主工具表**里（universe 之外），
 *   但永远可见 ⇒ visible.size 会比 resident+unrestrictable 大。**单独报出来**，
 *   不许把它悄悄并进常驻（那会让人以为宿主表里真有这些工具）。
 *
 * @param {object} computed computeVisibleSets 的返回值
 * @returns {{total:number, resident:number, hidden:number, unrestrictable:number,
 *            extraVisible:number, equationHolds:boolean, universeCount:number}|null}
 */
export function visibilityCounts(computed) {
  // ★ 接受两种形状：computeVisibleSets 的返回值（带 .states）或 computeToolStates 的返回值本身。
  const states = computed?.states ?? computed;
  if (!states || !(states.resident instanceof Set) || !(states.hidden instanceof Set)
    || !(states.unrestrictable instanceof Set)) return null;
  const resident = states.resident.size;
  const hidden = states.hidden.size;
  const unrestrictable = states.unrestrictable.size;
  const universeCount = Array.isArray(states.universe) ? states.universe.length : 0;
  const visibleCount = computed?.visible instanceof Set ? computed.visible.size : 0;
  const extraVisible = Math.max(0, visibleCount - resident - unrestrictable);
  return {
    total: universeCount,
    resident,
    hidden,
    unrestrictable,
    extraVisible,
    universeCount,
    // ★ 等式自检（调用方与自检都拿它当判据，不各写一份）。
    equationHolds: resident + hidden + unrestrictable === universeCount,
  };
}

/**
 * 收窄层要的那一份：**可见集 + deny 名单 + 诊断**。
 *
 * ★ 可见集那份算法在 computeVisibleSets（**纯的**）—— 收窄层与代理闸门共用一份口径，
 *   不许各算各的（这正是本仓反复吃亏的地方：两份「可见」打架，谁也说不清谁对）。
 *
 * ★★ 2026-12-12（t21）：返回值里的 `counts` 是**三份数字的唯一口径**（见 visibilityCounts）。
 *   诊断（protectBreakdown / lastRestrict）与清单都只读它 —— 谁再单独数一遍，
 *   就又会出现「同一时刻三份数字各不相同」那种没人能排查的状态。
 */
export function computeDenyList(runtime, scopeCtx, agent) {
  const computed = computeVisibleSets(runtime, scopeCtx, agent);
  if (computed.error) return { error: computed.error };
  const { visible, deny, restrictable, expanded, protectNames, residentFailOpen } = computed;

  // ★ 诊断：把三个集合**连名字**一起记进 runtime.json ——
  //   「省 token 归零」这类问题**必须能从 runtime.json 直接读出是哪一层算错了**，
  //   不能靠猜（2026-12-02 task-82 的教训：两份政策不一致，保护集合膨胀到 92 个，
  //   结果一个工具都收不起来，而 diagnose 里只写着 protectedKept:92，看不出是谁）。
  // ★ 锁住的那几个（**收不掉**的那些）—— 逐名记进诊断，排障时一眼能看出「谁被锁着」。
  const lockedToolNames = restrictable.filter((name) => isLockedToolName(name));

  const counts = visibilityCounts(computed);
  // ★★ 2026-12-13（t28）：「宿主不让收」的**逐名名单**（以前只有计数，页面只能自己相减 ⇒ 误标）。
  //   · 这一份与 counts.unrestrictable 取自**同一个 Set 对象** ⇒ 数字与名单构造上就一致
  //     （不可能出现「计数 0、名单 12 个」这种自相矛盾）。
  //   · 同一份也存进槽位 ⇒ 设置路由直接把它递给页面（页面不再相减）。
  const unrestrictableNames = computed.states?.unrestrictable instanceof Set
    ? [...computed.states.unrestrictable].sort()
    : [];

  runtime.diagnose.protectBreakdown = {
    at: new Date().toISOString(),
    // ★ 这是**哪个 agent** 的口径（task-84）：
    //   2026-12-02 真机上「诊断 41」与「lastProvider.protectedKept 68」被拿来互校，
    //   但它们**分属两个不同的 agent**（mnemon-r vs session-c7db8d03），
    //   工具表根本不是同一张 ⇒ 数字天生不相等，不是哪边算错了。
    //   把 agent 记下来，下次一眼就知道该不该比。
    agentId: agent?.id ?? null,
    // ★★ 2026-12-12（t21）：**总数改用「已知工具全集」**（与清单、与 lastRestrict 同一个数）。
    //   改动前这里是 restrictable.length（只算可收的，真机读 198），而清单那头是全集（196）
    //   ⇒ 同一个时刻两个总数，排查时永远对不上。口径统一见 visibilityCounts()。
    total: counts ? counts.total : restrictable.length,
    // ★ 这一轮是不是「归属数据不可用 ⇒ fail-open（一个都不收）」（排障时一眼能看出来）。
    residentFailOpen: residentFailOpen === true,
    // ★ 这里的 protected = 上面 expandProtectedTools() 算出来的那一份（同一个对象）
    //   ⇒ 诊断与运行时用的是同一份，不会「诊断说 41 个、真机保护 68 个」
    //   （2026-12-02 task-83/84 的教训）。
    // ★ 「结构上不可收」的集合 = 本插件元工具（+ 锁名单）。
    //   原先这里是「保护名单」（宿主原生 + 按包展开）—— 那是一道**独立的关**，
    //   与「只有勾选决定」冲突，已删（2026-12-04 task-105）。
    //   ★ 原保护名单那些工具现在的去向由 visible 表达（勾了 ⇒ 常驻；不勾 ⇒ 收起）。
    //   ★ protectedCount 必须等于 protected 的长度（verify-protect-breakdown.mjs 在断言）。
    protectedCount: protectNames.length,
    protected: [...protectNames].sort(),
    // ★★ 锁住的那几个（2026-12-06 task-56 回退后，「收不掉」的**只有**它们）★★
    //   tool_visibility_list / tool_visibility_invoke / ask_user_question：
    //   用户的勾选名单压不住它们 —— 永远可见。
    //   ★ 为什么单独记、而不是并进 protected：
    //     protected 那份是「本插件元工具」（结构上不可收），
    //     口径不同 ⇒ 混在一起会让「谁因为勾选留下、谁因为锁留下」分不清
    //     （这正是本仓反复吃亏的地方：诊断与真机各说各话）。
    //   ★ 这份**逐名列出**：排障时能一眼看出「为什么它又不见了」。
    //   ★★ 2026-12-05（task-52）这里曾记的是「5 个受保护工具永不收起」——
    //     那份机制已随 task-56 回退删掉，诊断里也不再留那两个读数。
    lockedCount: lockedToolNames.length,
    locked: [...lockedToolNames].sort(),
    // ★★ 但「保护集」和「宿主挡下的工具数」**不是一回事**：
    //   protectedCount = 受保护的**工具名**（判定层的输入）；
    //   keptByProtect  = 宿主**真的没有收走**的那些（判定层算完、deny 循环里被放过的）。
    //   两个数不同是正常的（前者含常驻包，后者是「因受保护而没被收」）。
    //   宿主自己的读数是 lastProvider.protectedKept（= names 里 isProtectedTool 的个数），
    //   那是**会话作用域**上的数，与这里的全局层不是同一个集合 —— 不要拿它们互相校。
    //   这里把两者都记下来，并注明各自的口径，避免下次再被拿来对数。
    visibleCount: counts ? counts.resident + counts.unrestrictable : visible.size,
    // ★★ 2026-12-12（t21）：三态数字的**唯一口径**（见 visibilityCounts）。
    //    diagnost 其它地方/其它工具**只许读这一块**，不许再各数一遍 ——
    //    「同一时刻三份数字打架」正是这么来的。
    counts,
    visible: [...visible].sort(),
    collectibleCount: deny.length,
    collectible: [...deny].sort(),
    protectedPackages: [...expanded.byPackage.entries()]
      .filter(([pkg]) => PROTECT_PACKAGE_SET.has(pkg))
      .map(([pkg, tools]) => ({ package: pkg, tools: tools.length })),
    // ★★ 2026-12-13（t28）：「宿主不让收」的**逐名名单** + 它的个数。
    //   · 名单与 counts.unrestrictable 同源（同一个 Set）⇒ 长度必然相等
    //     （自检脚本 verify-diagnostics-contract.mjs 断言这一条）。
    //   · 设置页那份「不可取消」名单**就是它**（设置路由原样递下去）⇒ 页面与判定层同数同名单。
    unrestrictableCount: unrestrictableNames.length,
    unrestrictableNames,
  };

  // ★ 同一份名单存进槽位（设置路由读它）—— 与上面那份诊断**同一次计算**写出来的。
  //   null = 还没算过（页面会显示「判定层数据缺失」，**不**退回相减）。
  setLatestUnrestrictableNames(unrestrictableNames);

  // ★★ 2026-12-12（t21）：把 counts 一起交出去 —— 收窄记录（lastRestrict）只许读它，
  //   不许再用 `total - deny.length` 那种另一套算法（那就是数字打架的根）。
  return {
    deny,
    total: counts ? counts.total : restrictable.length,
    visible,
    counts,
    states: computed.states,
    ownershipDecisions: computed.ownershipDecisions, // ★★★ t1：待定隐藏 / 已定档（收窄层写回用）
  };
}

/**
 * 对一个会话**一次性**收窄：在会话作用域上 deny 掉非常驻工具。
 *
 * ★ 为什么是 restrict 而不是 assemble：
 *   本宿主版本的 assemble **每轮都在跑**（真机读数：assemble 计数是几百，**不是 0**），
 *   但宿主给过来的 assembly **不带工具数组** ⇒ 那条路**收不到工具**，永远空跑
 *   （该路已在 2026-12 整条删掉）。restrict 作用在**会话作用域的可见性**上，
 *   宿主下一轮组装时读到的就是收窄后的清单（dsh-tools 的 provider 读 view(scope).visible）。
 *   参照宿主自己的用法：dsh-subagent/lib/index.js:395
 *   「childCtx.tools.restrict(composition.toolFilter)」。
 *
 *
 * ★ 任何一步抛错 → 记原文到 runtime.diagnose，并以「**放行全部工具**」收场：
 *   这一轮不收窄（deny 为空），绝不让会话变成「工具全没」。
 *   （本机真实事故：lazy-tools 收窄后 write/edit/subagent 一起不见，会话当场废掉。）
 *
 * @param {object} runtime
 * @param {any} agent
 * @param {string} source 触发来源（写进读数，便于判断哪条路生效）
 * @returns {boolean} 是否真的收窄了
 */
/**
 * 取「这个 agent 当前能看到的、可被收窄的工具名」。
 * ★ 只读，不改任何状态；拿不到就返回空数组（调用方按「空表」处理，不会误判）。
 * @param {any} agent
 * @returns {string[]}
 */
export function collectRestrictableNames(agent) {
  try {
    const view = hostViewOf(agent && agent.ctx && agent.ctx.tools, agent);
    // ★ 只认「按作用域读到」的那份：schemas 兜底没有作用域概念，不能拿来当可收名单。
    if (!hasScopedHostView(view)) return [];
    return (view.restrictable ?? []).filter((x) => typeof x === 'string');
  } catch {
    return [];
  }
}

/**
 * 宿主此刻的「可被收」名单 —— **模块级槽位**（设置页要靠它认🟡「收不掉」）。
 *
 * ★ 为什么住在槽位里（而不是每次现问）：
 *   宿主的 `tools.view(scope)` 要一个**会话作用域**才答得上来，而设置路由是
 *   **插件级**的 HTTP 路由（没有「当前会话」这个概念）。
 *   ⇒ 每轮收窄（applyRestrict）时把宿主此刻那份**现问现存**放进槽位，
 *     路由在响应时读槽位 —— 与 lib/packages.js 的 getRuntimeOwnership() 同一套路
 *     （那份也是每轮探一次工具表后存着的实时表）。
 * ★ **不落盘**：它只是内存里的一份「宿主刚才说了什么」，
 *   判定仍然以宿主为准（方案铁律 3：不存快照当判定数据源）。
 * ★ null = **没拿到**（还没跑过一轮 / 宿主没给出名单）⇒ 设置页一个都不标。
 *
 * @type {string[]|null}
 */
let latestRestrictableNames = null;

/**
 * 把宿主此刻的「可被收」名单写进槽位。
 *
 * ★ 空名单按「没拿到」处理（与 lib/settings-page.js 的 setHostRestrictableNames 同一口径）：
 *   「宿主说一个都不能收」与「我们没问到」分不开 ⇒ 宁可当成没拿到（一个都不标），
 *   也不把整页灰掉。
 *
 * @param {Iterable<string>|null|undefined} names
 * @returns {string[]|null} 装进去的那份
 */
export function setLatestRestrictableNames(names) {
  if (names === null || names === undefined) {
    latestRestrictableNames = null;
    return null;
  }
  let list = null;
  try {
    list = [...names].filter((x) => typeof x === 'string' && x.trim());
  } catch {
    latestRestrictableNames = null;
    return null;
  }
  latestRestrictableNames = list.length ? list : null;
  return latestRestrictableNames;
}

/**
 * 宿主此刻的「可被收」名单（null = 没拿到）。
 * @returns {string[]|null}
 */
export function getLatestRestrictableNames() {
  return latestRestrictableNames;
}

/**
 * 判定层最近一次算出来的「**宿主不让收**」名单（**逐名**）。
 *
 * ★ 这个槽位与 latestRestrictableNames 是**同一跳**里写的（computeDenyList 那一次计算）
 *   ⇒ 「可被收」与「收不掉」必然**同作用域同源** —— 页面拿到的就是这一份，
 *   不再自己拿两份名单相减（2026-12-13，t28 修的就是那个误标）。
 *
 * ★ **null 与空数组含义不同**（别混）：
 *   · null      = **没拿到**（还没算过 / 这一轮没跑）⇒ 设置页显示「判定层数据缺失」，
 *                 **不许**当成「一个都不让藏」，也**不许**退回相减。
 *   · []        = 判定层算过了，结论是「宿主没有不让藏的工具」⇒ 页面照实显示 0。
 *   （与 latestRestrictableNames 相反：那份「空名单」按「没拿到」处理 ——
 *     因为宿主说「一个都不能收」与「我们没问到」分不开；判定层这份没有那个歧义。）
 *
 * @type {string[]|null}
 */
let latestUnrestrictableNames = null;

/**
 * 把判定层那份「宿主不让收」的逐名名单写进槽位。
 * @param {Iterable<string>|null|undefined} names null/undefined = 没拿到
 * @returns {string[]|null}
 */
export function setLatestUnrestrictableNames(names) {
  if (names === null || names === undefined) {
    latestUnrestrictableNames = null;
    return null;
  }
  let list = null;
  try {
    list = [...names].filter((x) => typeof x === 'string' && x.trim());
  } catch {
    latestUnrestrictableNames = null;
    return null;
  }
  // ★ 空数组**保留**（= 判定层说 0 个），与 null（没拿到）区分开。
  latestUnrestrictableNames = list;
  return latestUnrestrictableNames;
}

/**
 * 判定层最近一次算出来的「宿主不让收」名单（null = 没拿到；[] = 判定层说 0 个）。
 * @returns {string[]|null}
 */
export function getLatestUnrestrictableNames() {
  return latestUnrestrictableNames;
}

/**
 * 取「这个 agent 当前**已知**的全部工具名」（**全量口径**）。
 *
 * ★ 口径 = **knownNames ∪ restrictableNames ∪ visible**（宿主给的三份取并）。
 *   为什么是三份：宿主 dsh-tools 的 view() 返回
 *   { visible, registrations, knownNames, restrictableNames }：
 *     · knownNames        = inherited ∪ own（理论上全量）
 *     · restrictableNames = inherited（只有这些能收）
 *     · visible          = inherited ∩ 每层都 admits ∪ own 层的全部
 *   ★ **2026-12-08（t32）修的真机 bug**：老代码「knownNames 非空就提前返回」，
 *     只拿 knownNames 一份 —— 而真机上那 200 条**不含 ops_***（会话自己那一层发布的）
 *     ⇒ 归属表漏掉它们 ⇒ 设置页把 **22 个**工具误标成「已移除」
 *     （含调用量排名第一的 ops_bash，21,376 次）。
 *     ⇒ 现在**直接复用 hostKnownToolNames**（同一份口径，自带去重）。
 *
 * ★ 为什么另起一个函数、**不动** collectRestrictableNames：
 *   collectRestrictableNames 取的是 view(agent).restrictableNames ——
 *   那边是算工具表签名用的（表没变就零开销返回），**必须**继续用那份，
 *   所以这里**另起函数**，两处口径各归各位。
 *
 * ★ 只读、不改任何状态；拿不到就返回空数组（坏输入一律不抛错，fail-open）。
 *
 * @param {any} agent
 * @returns {string[]}
 */
export function collectAllNames(agent) {
  try {
    const view = hostViewOf(agent && agent.ctx && agent.ctx.tools, agent);
    if (!hasScopedHostView(view)) return [];
    // ★★ 2026-12-08（t32）：口径与 hostKnownToolNames **完全一样**（适配层已给去重后的全量 known）。
    return hostKnownToolNames(view);
  } catch {
    return [];
  }
}

/**
 * 工具名集合的指纹：排序后拼接。
 * ★ 为什么排序：宿主每次给的顺序不保证稳定，不排序会把「顺序变了」误判成「表变了」，
 *   于是每步都重建 restrict（白跑 + 抖动）。
 * ★ 为什么用拼接而不是数量：数量相同但关一个开一个，也必须算变。
 * @param {string[]} names
 * @returns {string}
 */
export function signatureOfNames(names) {
  if (!Array.isArray(names) || names.length === 0) return '';
  return names.length + '|' + names.slice().sort().join('\u0000');
}

/**
 * 配置指纹：把所有**影响常驻判定**的配置现值编成一个确定性字符串。
 *
 * ★ 为什么要有它（2026-12-07，task-76；用户报障 D-20261207-2914）：
 *   用户在设置页改的是**配置**（勾了哪些常驻），工具表可能**一个都没变** ——
 *   只认「工具表变没变」的去重判据 ⇒ 用户点了保存，下一轮也不重新收窄，
 *   与设置页那句「改完点保存，下一轮对话就生效」不符。
 * ★★ 2026-12-08（task-33，真机报障）：**只算收起名单是不够的**。
 *   用户改了「新出现的工具默认常驻/收起」开关（defaultNewToolResident）后：
 *   收起名单一个字都没变 ⇒ 指纹没变 ⇒ 已经收窄过的会话**直接走「表和配置都没变」短路**
 *   ⇒ 那些会话按旧开关的状态；而另一些会话因为工具表碰巧变了而重算 ⇒ 工具按新开关
 *   ⇒ **各会话不同步**。`packageOverrides`（手工改包归属）同理：它改了会改变工具归属，
 *   但旧指纹完全看不见它。
 *   ⇒ 指纹必须覆盖**所有**进判定的配置：收起名单 + 新工具默认值 + 手工归属。
 * ★ 稳定性（不许退化成「每次都不同」）：同一份配置算出来必须**逐字相同**
 *   —— 排序后拼接、缺省值归一（`undefined`/`null`/`{}` 都算同样的输入）。
 *
 * @param {readonly string[]|{hiddenTools?:readonly string[], defaultNewToolResident?:boolean,
 *          packageOverrides?:Record<string,string>, hidden?:readonly string[]}} config
 *        配置对象；也接受**裸的收起名单数组**（老写法，等价于只给了 hiddenTools）。
 * @returns {string}
 */
export function signatureOfResidentConfig(config) {
  const cfg = normalizeResidentSignatureInput(config);
  // ① 收起名单（照旧走 signatureOfNames：排序、数量也编进去）。
  const hiddenSig = signatureOfNames(cfg.hiddenTools);
  // ② 「新出现的工具默认常驻/收起」——
  //    ★ 编进去的必须是**判定用的那个表达式**（见 resolveResidentSelection：
  //      `(cfg && cfg.defaultNewToolResident) !== false`）：只有明确 false 才算「默认收起」，
  //      这样「没配过」与「配成 true」算出同一串（不会因为缺键就白重算一轮）。
  const newToolDefault = cfg.defaultNewToolResident === false ? 'hidden' : 'resident';
  // ③ 手工包归属：键与值都要算（改一个映射就会改变工具归属 ⇒ 必须重判）。
  const overrides = Object.keys(cfg.packageOverrides)
    .sort()
    .map((key) => `${key}=${String(cfg.packageOverrides[key])}`)
    .join('\u0000');
  return `hidden:${hiddenSig}\u0001newTool:${newToolDefault}\u0001overrides:${overrides}`;
}

/**
 * 把「配置指纹的入参」归一成 `{hiddenTools, defaultNewToolResident, packageOverrides}`。
 *
 * ★ 两种入参都收：裸数组（老写法）与配置对象（含 `hidden` 别名，调用方不用改形状）。
 * ★ 归一规则只做「认不出的丢掉」，绝不猜值 —— 认不出来就等于「没配」。
 *
 * @param {unknown} config
 * @returns {{hiddenTools: string[], defaultNewToolResident: boolean|undefined, packageOverrides: Record<string,string>}}
 */
function normalizeResidentSignatureInput(config) {
  const source = Array.isArray(config)
    ? { hiddenTools: config }
    : (config && typeof config === 'object' ? config : {});
  const rawHidden = Array.isArray(source.hiddenTools)
    ? source.hiddenTools
    : (Array.isArray(source.hidden) ? source.hidden : []);
  const hiddenTools = rawHidden.filter((name) => typeof name === 'string' && name);

  const overridesRaw = source.packageOverrides;
  /** @type {Record<string,string>} */
  const packageOverrides = {};
  if (overridesRaw && typeof overridesRaw === 'object' && !Array.isArray(overridesRaw)) {
    for (const [key, value] of Object.entries(overridesRaw)) {
      if (typeof key !== 'string' || !key) continue;
      if (typeof value !== 'string') continue;
      packageOverrides[key] = value;
    }
  }

  const flag = source.defaultNewToolResident;
  return {
    hiddenTools,
    defaultNewToolResident: typeof flag === 'boolean' ? flag : undefined,
    packageOverrides,
  };
}

/**
 * 读**此刻生效**的常驻名单（配置指纹的原料）。
 *
 * ★ 优先读宿主给的**活值**：声明成 volatile 的叶子，宿主下发的是 `{ get() }` 盒子
 *   （见本文件 plainConfig 的说明）⇒ 现问现取，用户刚保存的值立刻看得到。
 *   这就是设置页那句「下一轮就生效」在宿主侧真正的兑现方式。
 * ★ 读不到盒子就退回 runtime.config（判定层用的那份）—— 那时行为与改动前完全一致。
 *
 * @param {object} runtime
 * @returns {{hidden: string[], defaultNewToolResident: boolean|undefined,
 *            packageOverrides: Record<string,string>, live: boolean}}
 *          `live` = 宿主给了活值通道（读得到「此刻生效」的配置）。
 *          ★ 2026-12-08（task-33）：除收起名单外，**开关与手工归属也一起返回** ——
 *            它们同样进判定，指纹与刷新都必须看得见。
 */
function currentResidentConfig(runtime) {
  const source = runtime?.configSource;
  // ★ 一次性把宿主那份「活配置」摊平（plainConfig 会递归解 `{ get() }` 盒子）——
  //   旧写法只解 hiddenTools 一个键，漏了 defaultNewToolResident / packageOverrides
  //   ⇒ 用户改「新工具默认」开关时，判定层拿到的还是开机那份旧值（task-33）。
  let live = null;
  if (source && typeof source === 'object') {
    try {
      const flat = plainConfig(source);
      if (flat && typeof flat === 'object') live = flat;
    } catch {
      live = null;
    }
  }
  const readLive = (key) => (live && typeof live === 'object' ? live[key] : undefined);
  const base = runtime?.config || {};

  const liveHidden = readLive('hiddenTools');
  const hidden = Array.isArray(liveHidden)
    ? liveHidden.filter((item) => typeof item === 'string' && item)
    : (Array.isArray(base.hiddenTools) ? base.hiddenTools : []);

  const liveFlag = readLive('defaultNewToolResident');
  const defaultNewToolResident = typeof liveFlag === 'boolean' ? liveFlag : base.defaultNewToolResident;

  const liveOverrides = readLive('packageOverrides');
  const packageOverrides = (liveOverrides && typeof liveOverrides === 'object' && !Array.isArray(liveOverrides))
    ? liveOverrides
    : (base.packageOverrides && typeof base.packageOverrides === 'object' ? base.packageOverrides : {});

  return {
    hidden,
    defaultNewToolResident,
    packageOverrides,
    live: live !== null,
  };
}

/**
 * 配置变了 ⇒ 把判定层用的 runtime.config 换成**新配置**（deny 名单按新配置重算）。
 *
 * ★ 只有宿主给了活值通道才换（cfg.live）—— 没有活值时 runtime.config 就是唯一真相，
 *   动它只会把用户刚改的东西抹掉。
 * ★ 刷新不许抛错：配置刷新失败也**不许**影响收窄（收窄比配置新不新重要）。
 *
 * @param {object} runtime
 * @param {{hidden: string[], live: boolean}} cfg
 */
function refreshRuntimeConfig(runtime, cfg) {
  if (!cfg?.live) return;
  if (!runtime?.configSource) return;
  try {
    const plain = plainConfig(runtime.configSource);
    // ★★ 2026-12-08（task-33）：新配置要**连开关与手工归属一起**换进来 ——
    //   只换 hiddenTools 的话，判定层（resolveResidentSelection）读到的
    //   defaultNewToolResident / packageOverrides 还是开机那份旧值 ⇒ 改了开关不生效。
    const next = {
      ...plain,
      hiddenTools: cfg.hidden,
    };
    if (cfg.defaultNewToolResident !== undefined) next.defaultNewToolResident = cfg.defaultNewToolResident;
    if (cfg.packageOverrides !== undefined) next.packageOverrides = cfg.packageOverrides;
    runtime.config = normalizeConfig(next, runtime.log);
  } catch (error) {
    try {
      runtime.log.warn('dsh-tool-visibility: 配置刷新失败（已忽略，仍按旧配置收窄）：' + errorText(error));
    } catch { /* 忽略 */ }
  }
}

/**
 * ★ 归属跟随**实时工具表**（2026-12-03，方案 A）。
 *
 * 为什么需要它：归属缓存原本只在 apply() 时算一次，而那个时刻**还没有会话**，
 * 手上只有 ctx.tools.schemas() 那几路 —— 它看不到**发布层**的工具
 * （dsh-ops 的 ops_bash / ops_grep … 全在发布层）。结果就是 ops 那批工具没有归属，
 * 被当成非常驻收起，设置页显示 0 工具。
 *
 * 而会话一旦出现，宿主给的 restrictableNames 就是**完整表**（含发布层）。
 * 所以：每步都拿它比对签名，表变了就用完整表重算一次归属；表没变零开销返回。
 *
 * ★ 与「读别人的插件」的区别：这里**唯一的数据源是宿主自己**，
 *   不读 dsh-autorestart、不读任何落盘快照 —— 谁装都成立。
 */
/** 启动时扫到的已安装插件清单（模块级：供会话里按实时工具表重算归属时复用）。
 *  ★ 必须声明在使用点**之前**：let 有 TDZ，放后面赋值会抛 ReferenceError。 */
let ownerPackagesForLive = null;

function refreshOwnerFromLiveTable(runtime, agent) {
  const d0 = runtime.diagnose;
  try {
    const liveNames = collectAllNames(agent);
    d0.ownerProbe = { at: new Date().toISOString(), count: Array.isArray(liveNames) ? liveNames.length : -1 };
    // ★ 探针必须**当场落盘**：后面任何一条 return 都不会再写盘，不写这里就永远看不到它。
    writeRuntimeSnapshot(runtime);
    if (!Array.isArray(liveNames) || liveNames.length === 0) { d0.ownerSkip = '工具表为空'; writeRuntimeSnapshot(runtime); return false; }
    const sig = signatureOfNames(liveNames);
    if (!sig) { d0.ownerSkip = '签名为空'; return false; }
    if (runtime.ownerLiveSig === sig) { d0.ownerSkip = '表没变（已重算过）'; writeRuntimeSnapshot(runtime); return false; }
    runtime.ownerLiveSig = sig;
    // ★★ 必须走 loadOwnership，不是 loadOwnerCache（2026-12-03 查清）：
    //   设置页读的是 <dataDir>/tool-ownership.json，生产者是 loadOwnership；
    //   而 loadOwnerCache 写的是另一个文件（tool-owner-cache.json），
    //   两者是两套不同的系统 —— 之前几轮改错了对象，所以怎么改设置页都没反应。
    //   hostTools 传实时工具表：这是唯一自包含、又含发布层（ops_*）的口径，
    //   不传它会退回读 dsh-autorestart 的 plugin-watch，而那条路已经不存在了。
    const pkgs = ownerPackagesForLive;
    if (!Array.isArray(pkgs) || pkgs.length === 0) { d0.ownerSkip = '没有包清单（启动时没扫到）'; writeRuntimeSnapshot(runtime); return false; }
    // ★★ 合并而不是覆盖（2026-12-03）：每个会话看到的工具表**不一样** ——
    //   主代理会话里有 ops_bash（它落在 agent 自己的层），子代理会话里没有。
    //   若直接拿当前会话的表覆盖，子代理跑一次 pre-step 就会把主代理的 ops 抹掉
    //   （实测：hostToolNames 193 条里 ops 从 5 个变成 0 个）。
    //   工具一时不在 ≠ 它从来不存在，所以取**并集**：旧表 ∪ 本次表。
    const mergedHost = new Set(liveNames);
    try {
      const prevFile = path.join(runtime.dataDir, OWNERSHIP_CACHE_FILE);
      const prevOwn = JSON.parse(fs.readFileSync(prevFile, 'utf8'));
      for (const n of prevOwn.hostToolNames || []) if (typeof n === 'string') mergedHost.add(n);
    } catch { /* 读不到旧表就只用本次的 */ }
    const loaded = loadOwnership({
      dataDir: runtime.dataDir,
      packages: pkgs,
      hostTools: mergedHost,
      force: true,
      log: runtime.log,
      // ★★★ 2026-12-14（t6，t5 复核 F1）：把**这一轮的实时表**也记一份（**不累积**）。
      //   · `hostToolNames`（mergedHost）是**累积**的（旧表 ∪ 本次表，只增不减）
      //     ⇒ 插件停用/卸载后它的工具名永远被当成「存在」⇒ **不许**拿它当存在性判据；
      //   · 这一份 = **此刻**这张表（当前作用域的已知/可收/可见三份取并）
      //     ⇒ 设置路由拿它当「宿主此刻注册着它」的判据之一（并落盘 ⇒ 插件刚起来时也读得到）。
      currentHostToolNames: liveNames,
    });
    setRuntimeOwnership(loaded);
    // ★ loadOwnerCache **只读不写** —— 重算出来的归属必须自己落盘，否则下次启动又是旧的。
    //   走 scheduleOwnerCacheSave（内部防抖 1s，不会每步都写）。
    scheduleOwnerCacheSave({ dataDir: runtime.dataDir, log: runtime.log });
    const d = runtime.diagnose;
    d.ownerRebuilt += 1;
    d.lastOwnerRebuild = {
      at: new Date().toISOString(),
      toolCount: liveNames.length,
      ...(loaded.error ? { error: String(loaded.error) } : {}),
    };
    if (loaded.error) {
      runtime.log.warn('dsh-tool-visibility: 按实时工具表重算归属时出错（已忽略）：' + String(loaded.error));
    }
    writeRuntimeSnapshot(runtime);
    return true;
  } catch (error) {
    // 归属重算失败**不许影响收窄**（收窄比归属重要）。
    try { d0.ownerSkip = '抛错：' + errorText(error); } catch { /* 忽略 */ }
    try { runtime.log.warn('dsh-tool-visibility: 归属重算失败（已忽略）：' + errorText(error)); } catch { /* 忽略 */ }
    return false;
  }
}

/* ══════════════════════════════════════════════════════════════════════════
 * ★★★ 2026-12-26（t1）：新工具默认收起 / 改名继承隐藏的**落账**（宿主收窄层）
 *
 * 口径（一种状态只有一条路）：
 *   · 判定层（lib/packages.js resolveResidentSelection）只算：谁该收起、谁已定档；
 *   · 收窄层（这里）在首次见到待定项时，经宿主官方 configEditor 通道（与设置页保存
 *     **同一条串行队列、同一次功能式合并**）只把待定项**追加**到现有 hiddenTools；
 *   · 写回确认（editor.edit resolve）后，才把写进去的名字从 pendingHiddenToolNames 移到
 *     settledToolNames 并落回归属缓存；
 *   · 写回失败 ⇒ 待定仍在、本进程仍按收起处理，后续回合/启动重试；绝不静默放回常驻；
 *   · 用户显式保存的常驻选择优先：保存后的 hiddenTools 里没有的待定项不再自动加回；
 *   · 锁定工具永不写入；已有 hiddenTools 条目、顺序与用户其他选择一个都不覆盖。
 * ══════════════════════════════════════════════════════════════════════════ */

/** 去重 + 排序的字符串名字表（状态落盘用，逐字节稳定）。 */
function sortedUniqueNames(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out.sort();
}

/** 两份名字表是否是同一个集合（不看顺序/重复）。 */
function sameNameSet(a, b) {
  const left = sortedUniqueNames(Array.isArray(a) ? a : []);
  const right = sortedUniqueNames(Array.isArray(b) ? b : []);
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return false;
  return true;
}

/**
 * 当前进程归属槽位里「已定档」的有效集合。
 * ★★★ 2026-12-26（t13）：**显式空数组是真实空集** —— 只有两个新字段都真的缺失（旧载荷）时
 *   才按观测历史迁移一次；`settledToolNames: []` 不再回退到 known/previous。
 *   输出永远过滤锁定工具（锁定工具不进任何定档/待定状态）。
 */
function effectiveSettledNamesOf(own) {
  const hasExplicitSettled = Array.isArray(own?.settledToolNames);
  const hasExplicitPending = Array.isArray(own?.pendingHiddenToolNames);
  if (hasExplicitSettled) return sortedUniqueNames(own.settledToolNames).filter((name) => !isLockedToolName(name));
  if (hasExplicitPending) return []; // 新字段已存在而 settled 缺失 ⇒ 不迁移（真实空集）
  const previous = Array.isArray(own?.previousToolNames) ? own.previousToolNames : [];
  const fallback = previous.length > 0 ? previous : (Array.isArray(own?.knownToolNames) ? own.knownToolNames : []);
  return sortedUniqueNames(fallback).filter((name) => !isLockedToolName(name));
}

/**
 * 把已定档 / 待定隐藏写进进程槽位（立刻生效）并原子落回归属缓存（重启后仍认得待定）。
 * 只改归属缓存里的状态字段；用户配置（hiddenTools）只由 configEditor 写。
 * ★ runtime 可以是 null（路由保存早于 runtime 就绪/自检直接调用）：状态仍写进归属槽位，
 *   并通过槽位自带的 cacheFile 落盘；只跳过 runtime 专属的日志与调度。
 * ★ 两份清单都过滤锁定工具（锁定工具永不写入 hiddenTools、永不进入定档/待定）。
 */
function commitOwnershipDecisionState(runtime, settledList, pendingList) {
  const nextSettled = sortedUniqueNames(settledList).filter((name) => !isLockedToolName(name));
  const nextPending = sortedUniqueNames(pendingList).filter((name) => !isLockedToolName(name));
  const own = getRuntimeOwnership();
  let changed = true;
  if (own && typeof own === 'object') {
    const beforeSettled = Array.isArray(own.settledToolNames) ? own.settledToolNames : null;
    const beforePending = Array.isArray(own.pendingHiddenToolNames) ? own.pendingHiddenToolNames : null;
    changed = !(beforeSettled && beforePending
      && sameNameSet(beforeSettled, nextSettled) && sameNameSet(beforePending, nextPending));
    own.settledToolNames = nextSettled;
    own.pendingHiddenToolNames = nextPending;
  }
  let saved = null;
  const dataDir = typeof runtime?.dataDir === 'string' && runtime.dataDir.trim() !== '' ? runtime.dataDir : '';
  const cacheFile = !dataDir && typeof own?.cacheFile === 'string' && own.cacheFile.trim() !== '' ? own.cacheFile : '';
  if (changed && (dataDir || cacheFile)) {
    try {
      saved = saveOwnershipDecisionState({
        ...(dataDir ? { dataDir } : {}),
        ...(cacheFile ? { cacheFile } : {}),
        settledToolNames: nextSettled,
        pendingHiddenToolNames: nextPending,
        log: runtime?.log,
      });
      if (!saved || saved.ok !== true) {
        runtime?.log?.warn?.(`dsh-tool-visibility: 归属定档状态写盘失败（本进程仍按内存状态处理）：${saved?.error || '未知错误'}`);
      }
    } catch (error) {
      runtime?.log?.warn?.(`dsh-tool-visibility: 归属定档状态写盘异常（本进程仍按内存状态处理）：${errorText(error)}`);
    }
  }
  return { settledToolNames: nextSettled, pendingHiddenToolNames: nextPending, changed, saved };
}

/**
 * 收窄层拿到判定结果后的第一步：把状态落帐，有待定隐藏就排一次自动补记。
 * 同步完成（不等配置写回）；写回是异步的，失败只影响定档、不影响本进程按收起处理。
 */
export function applyOwnershipDecisions(runtime, decisions) {
  if (!decisions || !Array.isArray(decisions.settledToolNames)) return null;
  const state = commitOwnershipDecisionState(runtime, decisions.settledToolNames, decisions.pendingHiddenTools || []);
  if (!runtime.autoHiddenWrite || typeof runtime.autoHiddenWrite !== 'object') {
    runtime.autoHiddenWrite = { inFlight: null, batch: null };
  }
  if (!('batch' in runtime.autoHiddenWrite)) runtime.autoHiddenWrite.batch = null;
  if (!Number.isFinite(runtime.userSaveEpoch)) runtime.userSaveEpoch = 0;
  if (state.pendingHiddenToolNames.length > 0) {
    // ★★★ 2026-12-26（t16）：定档纪元是**本批待定项自己的快照**（batch.names + batch.epoch），
    //   不是 runtime 上一个会被别人清掉/覆盖的全局字段，也不继承旧批次：
    //   · pending 集合不变 ⇒ 保留本批定档时的 epoch（写回失败重试/短路重试都沿用同一批快照）；
    //   · pending 集合变化（例如用户完整保存后新出现的新工具）⇒ 以「此刻的 userSaveEpoch」为新生效批次的纪元；
    //   · 没有 pending ⇒ 清掉批次快照。
    const currentBatch = runtime.autoHiddenWrite.batch;
    const sameBatch = Boolean(currentBatch && Array.isArray(currentBatch.names)
      && Number.isFinite(currentBatch.epoch) && sameNameSet(currentBatch.names, state.pendingHiddenToolNames));
    if (!sameBatch) {
      runtime.autoHiddenWrite.batch = {
        names: [...state.pendingHiddenToolNames],
        epoch: runtime.userSaveEpoch,
        determinedAt: new Date().toISOString(),
      };
    }
    schedulePendingHiddenToolsPersist(runtime);
  } else {
    runtime.autoHiddenWrite.batch = null;
  }
  return state;
}

/**
 * 写回成功后同步内存配置与配置指纹 —— 所有会话按更新后的隐藏名单收窄。
 * · 宿主活值通道有更新 ⇒ refreshRuntimeConfig 用活值刷新 runtime.config；
 * · 活值没更新（老宿主/无盒子通道）⇒ 把本次确认写入的名字并进 runtime.config.hiddenTools；
 * · 无论哪条路，都重算 runtime.configSig ⇒ 已收窄过的会话不会走「表与配置都没变」旧指纹短路。
 */
function adoptHiddenToolsInRuntime(runtime, addedNames) {
  try {
    const cfg = currentResidentConfig(runtime);
    if (cfg.live) refreshRuntimeConfig(runtime, cfg);
    const current = runtime.config && typeof runtime.config === 'object' ? runtime.config : {};
    const hidden = Array.isArray(current.hiddenTools)
      ? current.hiddenTools.filter((item) => typeof item === 'string' && item)
      : [];
    const missing = sortedUniqueNames(addedNames).filter((name) => !hidden.includes(name));
    if (missing.length > 0) {
      runtime.config = normalizeConfig({ ...current, hiddenTools: [...hidden, ...missing] }, runtime.log);
    }
    const rc = runtime.config || {};
    runtime.configSig = signatureOfResidentConfig({
      hiddenTools: rc.hiddenTools,
      defaultNewToolResident: rc.defaultNewToolResident,
      packageOverrides: rc.packageOverrides,
    });
  } catch (error) {
    try { runtime.log?.warn?.('dsh-tool-visibility: 自动补记后刷新内存配置失败（已忽略）：' + errorText(error)); } catch { /* ignore */ }
  }
}

/**
 * 排一次「待定隐藏项 → hiddenTools」自动补记（同一时刻只跑一条；失败保留待定，下轮/启动重试）。
 * @returns {Promise<any>|null}
 */
function schedulePendingHiddenToolsPersist(runtime) {
  if (!runtime || typeof runtime !== 'object') return null;
  const own = getRuntimeOwnership();
  const pending = sortedUniqueNames(own?.pendingHiddenToolNames);
  if (pending.length === 0) return null;
  if (!runtime.autoHiddenWrite || typeof runtime.autoHiddenWrite !== 'object') {
    runtime.autoHiddenWrite = { inFlight: null, batch: null };
  }
  if (runtime.autoHiddenWrite.inFlight) return runtime.autoHiddenWrite.inFlight;
  const run = (async () => {
    try {
      return await flushPendingHiddenTools(runtime);
    } catch (error) {
      try { runtime.log?.warn?.('dsh-tool-visibility: 自动补记隐藏项异常（保留待定，下一轮/启动重试）：' + errorText(error)); } catch { /* ignore */ }
      return { ok: false, reason: errorText(error), written: [], cancelled: [], remaining: pending };
    } finally {
      runtime.autoHiddenWrite.inFlight = null;
    }
  })();
  runtime.autoHiddenWrite.inFlight = run;
  return run;
}

/**
 * 把待定隐藏项经**设置页同一条串行配置写入队列**追加进 hiddenTools（功能式合并最新 current）。
 * 导出给自检直接驱动（真实链路由 applyRestrict → applyOwnershipDecisions → 这里）。
 *
 * @param {object} runtime 插件运行时（至少含 dataDir / log / settingsRoute；可选 autoHiddenWrite）
 * @returns {Promise<{ok:boolean, written:string[], cancelled:string[], remaining:string[], reason?:string}>}
 */
export async function flushPendingHiddenTools(runtime) {
  const log = runtime?.log;
  const writer = runtime?.settingsRoute;
  let last = { ok: true, written: [], cancelled: [], remaining: [] };
  const ensureWriteState = () => {
    if (!runtime.autoHiddenWrite || typeof runtime.autoHiddenWrite !== 'object') {
      runtime.autoHiddenWrite = { inFlight: null, batch: null };
    }
    if (!('batch' in runtime.autoHiddenWrite)) runtime.autoHiddenWrite.batch = null;
  };
  for (;;) {
    ensureWriteState();
    const own = getRuntimeOwnership();
    const pendingNow = sortedUniqueNames(own?.pendingHiddenToolNames);
    if (pendingNow.length === 0) return { ...last, ok: true, remaining: [] };
    if (!writer || typeof writer.runConfigWrite !== 'function') {
      log?.warn?.('dsh-tool-visibility: 没有可用的宿主配置写入通道，新工具默认收起的隐藏项保持待定（后续回合/启动重试）：' + pendingNow.join('、'));
      return { ok: false, reason: 'no-config-writer', written: [], cancelled: [], remaining: pendingNow };
    }
    // ★★★ 2026-12-26（t16）：attempt 级定档纪元快照 —— 在**进入 runConfigWrite 之前**固化。
    //   优先取本批待定自己的 batch.epoch（applyOwnershipDecisions 在 pending 集合变化时刷新）；
    //   没有批次快照（旧运行时/直接调用 flush）时退化为进入尝试时的 runtime.userSaveEpoch。
    //   之后整次尝试（排队、updater、写回结果）**只看 attempt.startEpoch**，绝不读会被并发回调改写的全局字段。
    const batch = runtime.autoHiddenWrite.batch;
    const batchMatches = Boolean(batch && Array.isArray(batch.names) && Number.isFinite(batch.epoch)
      && sameNameSet(batch.names, pendingNow));
    const runtimeEpochAtEntry = Number.isFinite(runtime.userSaveEpoch) ? runtime.userSaveEpoch : 0;
    const attempt = {
      startEpoch: batchMatches ? batch.epoch : runtimeEpochAtEntry,
      written: [], cancelled: [], skipped: false, userSaved: false, epochSeen: null,
    };
    // ★ 进入写入队列之前就已经被用户完整保存超越 ⇒ 整批取消（cancelled，不是 written），连 edit 都不调用。
    if (runtimeEpochAtEntry !== attempt.startEpoch) {
      const existingSettled = effectiveSettledNamesOf(getRuntimeOwnership());
      commitOwnershipDecisionState(runtime, sortedUniqueNames([...existingSettled, ...pendingNow]), []);
      adoptHiddenToolsInRuntime(runtime, []);
      runtime.autoHiddenWrite.batch = null;
      return { ok: true, written: [], cancelled: [...pendingNow], remaining: [] };
    }
    let result;
    try {
      result = await writer.runConfigWrite(async (edit) => {
        // ★ 与用户设置页保存同一条串行队列：这里读到的待定状态不会被用户保存插队。
        const before = getRuntimeOwnership();
        const stillPending = sortedUniqueNames(before?.pendingHiddenToolNames);
        if (stillPending.length === 0) {
          attempt.skipped = true;
          return { skipped: true, value: null };
        }
        // ★★★ t16（E1）：进队列后先看 runtime.userSaveEpoch 与 **attempt.startEpoch 局部快照**：
        //   定档之后（排队期间）被用户完整保存超越 ⇒ 无条件让位：一个待定项都不追加、连 editor.edit 都不调用。
        //   注意：绝不再读 runtime.autoHiddenWrite 上会被并发回调改写的共享字段（如旧 epochAtDecision）。
        const epochQueued = Number.isFinite(runtime.userSaveEpoch) ? runtime.userSaveEpoch : 0;
        if (epochQueued !== attempt.startEpoch) {
          attempt.userSaved = true;
          attempt.epochSeen = epochQueued;
          for (const name of stillPending) attempt.cancelled.push(name);
          return { userYield: true, written: [], cancelled: [...attempt.cancelled] };
        }
        return edit((current) => {
          const cur = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
          const rawHidden = Array.isArray(cur.hiddenTools) ? cur.hiddenTools : [];
          const hidden = rawHidden.filter((item) => typeof item === 'string');
          const hiddenSet = new Set(hidden);
          // ★★★ t16（E2，updater 内兜底，只认 attempt.startEpoch 局部快照）：进入 edit 之后、updater 真正执行之前，
          //   若用户完整保存已经把 runtime.userSaveEpoch 推进（宿主表单保存写入了新名单）⇒ 全部待定项无条件取消，
          //   绝不追加；在宿主最新 current 上原样保留用户名单，让 editor 原样写回（等于不改 hiddenTools）。
          const epochNow = Number.isFinite(runtime.userSaveEpoch) ? runtime.userSaveEpoch : 0;
          const supersededDuringEdit = epochNow !== attempt.startEpoch;
          if (supersededDuringEdit) { attempt.userSaved = true; attempt.epochSeen = epochNow; }
          for (const name of stillPending) {
            if (isLockedToolName(name)) { attempt.cancelled.push(name); continue; } // 锁定工具永不写入
            if (supersededDuringEdit) { attempt.cancelled.push(name); continue; }   // 用户刚保存的选择优先：无条件让位
            if (hiddenSet.has(name)) continue;                                      // 最新配置里已有它（如用户已存为收起）
            hidden.push(name);
            hiddenSet.add(name);
            attempt.written.push(name);
          }
          return { ...cur, hiddenTools: hidden };
        });
      });
    } catch (error) {
      const message = errorText(error);
      try { log?.warn?.(`dsh-tool-visibility: 自动补记新工具隐藏项写回配置失败（保持待定，后续回合/启动重试）：${message}`); } catch { /* ignore */ }
      return { ok: false, reason: message, written: attempt.written, cancelled: attempt.cancelled, remaining: pendingNow };
    }
    if (attempt.skipped) {
      return { ...last, ok: true, remaining: sortedUniqueNames(getRuntimeOwnership()?.pendingHiddenToolNames) };
    }
    // ★ 写回确认（editor.edit 已 resolve）⇒ 才把写进去的 / 已被用户定成常驻的项从待定移入已定档。
    const valueHidden = result?.value && Array.isArray(result.value.hiddenTools)
      ? result.value.hiddenTools.filter((item) => typeof item === 'string')
      : null;
    const afterOwn = getRuntimeOwnership();
    const afterHidden = new Set(Array.isArray(valueHidden) ? valueHidden : pendingNow);
    const resolved = new Set([...attempt.written, ...attempt.cancelled]);
    for (const name of pendingNow) {
      if (!resolved.has(name) && afterHidden.has(name)) resolved.add(name); // 最新配置里已有（用户已存为收起/上次已写）
    }
    const existingSettled = effectiveSettledNamesOf(afterOwn);
    const existingPending = sortedUniqueNames(afterOwn?.pendingHiddenToolNames);
    const nextSettled = sortedUniqueNames([...existingSettled, ...resolved]);
    const nextPending = existingPending.filter((name) => !resolved.has(name));
    commitOwnershipDecisionState(runtime, nextSettled, nextPending);
    adoptHiddenToolsInRuntime(runtime, attempt.written);
    ensureWriteState();
    if (nextPending.length === 0) {
      runtime.autoHiddenWrite.batch = null;
    } else {
      // ★ 还有待定（例如本次被用户保存让位后，又产生了新的待定名字 D）⇒ 新批次必须拥有自己的纪元快照：
      //   批次名单不匹配时按「此刻 runtime.userSaveEpoch」重建（不继承旧批次的 startEpoch）。
      const currentBatch = runtime.autoHiddenWrite.batch;
      const batchMatchesNext = Boolean(currentBatch && Array.isArray(currentBatch.names)
        && Number.isFinite(currentBatch.epoch) && sameNameSet(currentBatch.names, nextPending));
      if (!batchMatchesNext) {
        runtime.autoHiddenWrite.batch = {
          names: [...nextPending],
          epoch: Number.isFinite(runtime.userSaveEpoch) ? runtime.userSaveEpoch : 0,
          determinedAt: new Date().toISOString(),
        };
      }
    }
    last = { ok: true, written: attempt.written, cancelled: attempt.cancelled, remaining: nextPending };
    if (nextPending.length === 0) return last;
    // ★ 写入过程中又出现新待定：循环下一轮会按新批次 epoch 重新固化 attempt.startEpoch；没有进展才退出防转圈。
    if (attempt.written.length === 0 && attempt.cancelled.length === 0 && sameNameSet(nextPending, pendingNow)) return last;
  }
}

/**
 * 用户经设置页路由显式保存了配置（lib/settings-route.js 的 onUserConfigWritten 回调）。
 * ★ 用户保存的 hiddenTools 是完整选择：
 *   · 在名单里的名字 ⇒ 已是持久化真相，移入已定档、从待定移除；
 *   · 待定但**不在**用户新名单里的名字 ⇒ 用户显式把它留作常驻（勾成常驻并保存）⇒
 *     从待定移除并定档为常驻，后续自动补记不会再把它加回去。
 */
export function handleUserConfigSaved(runtime, info) {
  const rt = runtime && typeof runtime === 'object' ? runtime : null;
  if (!info || typeof info !== 'object') return null;
  const changes = info.changes && typeof info.changes === 'object' ? info.changes : null;
  // ★★★ 2026-12-26（t16）：只有**用户这次显式提交了完整 hiddenTools 选择**（changes 自己带 hiddenTools 键，
  //   例如设置页保存/宿主表单保存 hiddenTools 字段）才推进 userSaveEpoch、把待定项按用户名单定档。
  //   仅保存开关键/归属等其他键 ⇒ 只记录另一条纪元 otherSaveEpoch；userSaveEpoch 不动、pending 不动，
  //   待定项继续自动补记，且写回时用 {...cur, hiddenTools} 功能式合并，原样保留用户刚改的其他键。
  const touchedHidden = Boolean(changes && Object.prototype.hasOwnProperty.call(changes, 'hiddenTools'));
  if (!touchedHidden) {
    if (rt) rt.otherSaveEpoch = (Number.isFinite(rt.otherSaveEpoch) ? rt.otherSaveEpoch : 0) + 1;
    return null;
  }
  if (rt) rt.userSaveEpoch = (Number.isFinite(rt.userSaveEpoch) ? rt.userSaveEpoch : 0) + 1;
  const valueHidden = info.value && Array.isArray(info.value.hiddenTools) ? info.value.hiddenTools : null;
  const rawSaved = valueHidden !== null
    ? valueHidden
    : (Array.isArray(changes.hiddenTools) ? changes.hiddenTools : []);
  const savedHidden = sortedUniqueNames(rawSaved.filter((name) => typeof name === 'string' && !isLockedToolName(name)));
  const own = getRuntimeOwnership();
  const settled = new Set(effectiveSettledNamesOf(own));
  const pending = new Set(sortedUniqueNames(own?.pendingHiddenToolNames).filter((name) => !isLockedToolName(name)));
  for (const name of savedHidden) { settled.add(name); pending.delete(name); }
  for (const name of [...pending]) { settled.add(name); pending.delete(name); } // 用户保存的完整名单里没有它 ⇒ 常驻
  // ★ 只更新 pending/epoch；**不动**正在进行的 attempt 的 epoch 快照。若此刻没有在途写回，清掉空批次快照；
  //   若 inFlight 存在，批次交由 flush 自己收尾（attempt 内用局部 startEpoch 判定，不读本字段）。
  if (rt?.autoHiddenWrite && !rt.autoHiddenWrite.inFlight) rt.autoHiddenWrite.batch = null;
  return commitOwnershipDecisionState(rt, [...settled], [...pending]);
}

/**
 * 配置变更检测（applyRestrict 的 configSig 变化分支）：用户经宿主表单保存了新的 hiddenTools 时，
 * 把没在新名单里的待定隐藏项按用户显式常驻处理（与路由回调 onUserConfigWritten 同一口径）。
 * ★ 只处理「hiddenTools 相对上一份 runtime.config 变了」的情况：只改开关键/归属时待定照旧补记，
 *   不会因为用户保存了别的设置就把新工具常驻化；待定项写回失败后用户改回常驻也由这里兜住。
 */
export function reconcilePendingWithLiveHidden(runtime, cfg) {
  const own = getRuntimeOwnership();
  const pending = sortedUniqueNames(own?.pendingHiddenToolNames).filter((name) => !isLockedToolName(name));
  if (pending.length === 0) return;
  if (!cfg || cfg.live !== true) return;
  const previousHidden = Array.isArray(runtime?.config?.hiddenTools)
    ? runtime.config.hiddenTools.filter((item) => typeof item === 'string' && item)
    : [];
  const nextHidden = Array.isArray(cfg.hidden) ? cfg.hidden.filter((item) => typeof item === 'string' && item) : previousHidden;
  if (sameNameSet(previousHidden, nextHidden)) return; // hiddenTools 没变 ⇒ cfgSig 变的是别的键，由路由/refresh 信号推进 epoch
  // ★ 宿主表单保存已生效（活配置里的 hiddenTools 跟上一份内存配置不同）⇒ 确定性信号：userSaveEpoch +1。
  if (runtime && typeof runtime === 'object') {
    runtime.userSaveEpoch = (Number.isFinite(runtime.userSaveEpoch) ? runtime.userSaveEpoch : 0) + 1;
  }
  const nextSet = new Set(nextHidden);
  const settled = new Set(effectiveSettledNamesOf(own));
  for (const name of pending) {
    // 在新名单里 ⇒ 用户保存为收起（持久化真相已含它）；不在 ⇒ 用户保存为常驻。两者都从待定移入已定档。
    settled.add(name);
  }
  // ★ 只更新 pending/epoch；不碰进行中 attempt 的快照（attempt 用局部 startEpoch，不需要改全局字段）。
  if (runtime?.autoHiddenWrite && !runtime.autoHiddenWrite.inFlight) runtime.autoHiddenWrite.batch = null;
  commitOwnershipDecisionState(runtime, [...settled], []);
  runtime?.log?.debug?.(`dsh-tool-visibility: 用户保存的 hiddenTools 已变更，待定项按用户选择定档：${pending.join('、')}（新名单含 ${pending.filter((n) => nextSet.has(n)).length} 个）`);
}

/**
 * ★★★ 2026-12-26（t13）：设置路由保存信号 → 收窄层的**缓冲桥**。
 *   · 宿主注册设置路由时 runtime 还没构造（TDZ），路由回调可能早于 runtime 就绪；
 *   · 未就绪时把 info 暂存；setRuntime(runtime) 时立即重放 handleUserConfigSaved（epoch +1、按用户名单定档）；
 *   · 路由 POST 的 onUserConfigWritten 与 settings-page 表单保存后的 refresh GET 的 onUserConfigSaved 都走这里。
 *
 * @returns {{setRuntime:(rt:object|null)=>void, onUserConfigWritten:(info:object)=>void,
 *            onUserConfigSaved:(info:object)=>void, get runtime():object|null, pendingCount:()=>number}}
 */
export function createSettingsRuntimeBridge() {
  let currentRuntime = null;
  const pendingInfos = [];
  const dispatch = (info) => {
    if (!currentRuntime) { pendingInfos.push(info); return; }
    try {
      handleUserConfigSaved(currentRuntime, info);
    } catch (error) {
      currentRuntime.log?.warn?.('dsh-tool-visibility: 同步用户保存后的定档状态失败（已忽略）：' + errorText(error));
    }
  };
  return {
    setRuntime(rt) {
      currentRuntime = rt && typeof rt === 'object' ? rt : null;
      if (!currentRuntime) return;
      const queued = pendingInfos.splice(0);
      for (const info of queued) dispatch(info);
    },
    onUserConfigWritten(info) { dispatch(info); },
    onUserConfigSaved(info) { dispatch(info); },
    get runtime() { return currentRuntime; },
    pendingCount() { return pendingInfos.length; },
  };
}

/**
 * ★★★ 2026-12-26（t13）：自动补记写回成功后，把「刚刚按旧 cfgSig 收窄、但 deny 已含待定隐藏项」的会话
 * 记录里的 cfgSig 同步成刷新后的 runtime.configSig ⇒ 下一轮表和配置都没变，applyRestrict 走短路、不重复写/重建。
 * 只有真的写进去了（result.written 非空）才同步；用户保存让位（cancelled）时下一次必须重建以尊重用户新名单。
 */
function armCfgSyncAfterAutoWrite(runtime, agent) {
  const promise = runtime?.autoHiddenWrite?.inFlight;
  if (!promise || typeof promise.then !== 'function') return;
  promise.then((result) => {
    if (!result || result.ok !== true || !Array.isArray(result.written) || result.written.length === 0) return;
    try {
      const entry = runtime.restrictedAgents?.get?.(agent);
      if (entry && entry.cfgSig !== runtime.configSig) entry.cfgSig = runtime.configSig;
    } catch { /* 诊断/同步失败不影响主流程 */ }
  }).catch(() => {});
}

export function applyRestrict(runtime, agent, source) {
  const d = runtime.diagnose;
  // ★★ 诊断打点（2026-12-07，task-22）：**纯读取 + 写 diagnose**（不改判定、不改顺序）。
  //   只在 source === 'invoke/lift' 时落盘（别每轮都刷）。
  //   记什么：这次调用的 source / 有没有走短路 / 配置指纹前后值 / 会话收窄条目的进出状态。
  //   ★ 为什么要它：真机上「被收起的工具调不动」在失败；队长的怀疑是
  //   「解封窗口里 cfgSig 每次都算得跟 restrictedAgents 里记的不一样 ⇒ 每次都判『配置变了』」。
  //   configChanged 这一栏就是那个怀疑的**直接证据**。
  const diag = source === 'invoke/lift' ? {
    at: new Date().toISOString(),
    source: String(source ?? ''),
    agentId: agentIdOf(agent),
    cfgSigBefore: runtime?.configSig ?? null,
    cfgSigFresh: null,
    cfgSigAfter: null,
    configChanged: null,
    prevCfgSig: null,
    prevTableSig: null,
    tableSig: null,
    shortCircuited: false,
    restrictedBefore: !!runtime?.restrictedAgents?.has?.(agent),
    restrictedAfter: null,
    applied: false,
    denyCount: null,
    keptCount: null,
    skipReasonBefore: d?.restrictSkipReason ?? null,
    skipReasonAfter: null,
  } : null;
  try {
    // ★★ 2026-12-06（单 4 收尾）：宿主此刻的「可被收」名单**现问现存**取**一次** ——
    //   ① 算工具表签名用它（原来那一处）；② 设置页靠它认🟡「收不掉」（宿主不让收的那些）。
    //   ★ 同一份口径**只问一次**（不许两处各问一次 —— 两份口径打架是本仓反复吃亏的地方）。
    //   ★ 判据**只有这一条**：tools.view(scope).restrictableNames（宿主自己的话）。
    //   ★ **不写死任何工具名或前缀**（方案 2026-12-06 第二节的铁律）。
    //   ★ 放在 narrow 判断**之前**：narrow 关掉时页面照样要能标出「哪些收不掉」。
    const restrictableNames = (agent && typeof agent === 'object')
      ? collectRestrictableNames(agent)
      : [];
    // ★ 存进槽位：设置路由响应时读它（那条 GET 路由是插件级的，没有「当前会话」这个概念）。
    setLatestRestrictableNames(restrictableNames);
    // ★★ 2026-12-07（task-76；用户报障 D-20261207-2914）：**配置**也要算进去重判据。
    //   用户在设置页改的是**配置**（勾了哪些常驻），工具表可能一个都没变 ⇒
    //   只认工具表 ⇒ 用户点了保存，下一轮也不重新收窄（与「下一轮就生效」不符）。
    //   ★ 配置变了 ⇒ 先把判定层用的 runtime.config 换成新配置（deny 名单按新配置重算）。
    //   ★ 配置没变 ⇒ 这里只多读两个名单（不重算、不落盘）⇒ 仍是零开销。
    const cfg = currentResidentConfig(runtime);
    // ★★ 2026-12-08（task-33）：指纹要覆盖**所有**进判定的配置（收起名单 +
    //   新工具默认开关 + 手工包归属）。只算收起名单的话，用户改了「新工具默认」
    //   开关时指纹没变 ⇒ 已收窄过的会话走「表和配置都没变」短路 ⇒ 各会话不同步。
    const cfgSig = signatureOfResidentConfig({
      hiddenTools: cfg.hidden,
      defaultNewToolResident: cfg.defaultNewToolResident,
      packageOverrides: cfg.packageOverrides,
    });
    // ★ 诊断打点（task-22）：本次算出来的配置指纹 + 「和存着的那份比有没有变」。
    if (diag) { diag.cfgSigFresh = cfgSig; diag.configChanged = (runtime.configSig ?? null) !== cfgSig; }
    if (runtime.configSig === null) {
      // 第一步：对齐基线（开机那份就是最新的，不许白重算一遍）。
      runtime.configSig = cfgSig;
    } else if (runtime.configSig !== cfgSig) {
      // ★★★ 2026-12-26（t1）：用户保存的 hiddenTools 优先 —— 先把待定项按新名单定档，再刷新内存配置。
      reconcilePendingWithLiveHidden(runtime, cfg);
      runtime.configSig = cfgSig;
      refreshRuntimeConfig(runtime, cfg);
    }
    // 逃生口：narrow:false 时一个都不收（也不许调 restrict）。
    if (runtime.config.narrow !== true) {
      d.restrictSkipReason = 'narrow 关闭（逃生口）';
      return false;
    }
    if (!agent || typeof agent !== 'object') {
      d.restrictSkipReason = '没有 agent';
      return false;
    }
    // ★ 去重判据（2026-12-03 改）：不再是「这个会话做过了」，而是「工具表没变」。
    //   为什么必须改：宿主在运行中启停插件时会实时重注册工具（下个回合就生效），
    //   而旧口径「每会话只做一次」会让当前会话一直停在旧表上 —— 关掉的插件工具还留着、
    //   新启用的插件工具没有归属 → 被错误收起。
    //   现在每步（agent/pre-step）都会叫到这里：表没变就零开销返回，变了一次就重建。
    //   ★ 判据用**工具名集合**（排序后拼接），不用数量：数量不变但换了两个工具也算变。
    // ★★ 2026-12-07（task-76）：判据**再加一个条件** ——「配置也没变」。
    //   用户改勾选（residentPackages / residentTools）时工具表可能一个都没变，
    //   只认工具表 ⇒ 保存后不重新收窄（与设置页「下一轮就生效」不符）。
    //   ★ 2026-12-03 那条（表变了要重新收窄）**原样保留**，这里只是**加**一个条件。
    const prevRestrict = runtime.restrictedAgents.get(agent);
    const tableSig = signatureOfNames(restrictableNames);
    // ★ 诊断打点（task-22）：上一次收窄记下的两条签名（工具表签名 / 配置指纹）。
    if (diag) { diag.prevCfgSig = prevRestrict?.cfgSig ?? null; diag.prevTableSig = prevRestrict?.sig ?? null; diag.tableSig = tableSig; }
    // ★★★ 2026-12-26（t1）：上一次自动补记失败留下的待定项，在这里（短路之前）重试 ——
    //   隐藏已经生效，不需要重算收窄；但待定不能因为「表和配置都没变」而永远不重试。
    schedulePendingHiddenToolsPersist(runtime);
    if (prevRestrict && prevRestrict.sig === tableSig && prevRestrict.cfgSig === cfgSig) {
      // ★ 诊断打点（task-22）：走了「表和配置都没变 ⇒ 直接返回」这条短路。
      // ★★★ t13：短路前重试的自动补记若成功写回，也把本会话 cfgSig 同步成刷新后的值，后续继续保持短路。
      armCfgSyncAfterAutoWrite(runtime, agent);
      if (diag) diag.shortCircuited = true;
      return false;
    }
    // ★ 归属跟着这份实时表走（它含发布层那批 ops 工具）。表没变就零开销返回。
    refreshOwnerFromLiveTable(runtime, agent);
    const scopeCtx = agent.ctx;
    if (!scopeCtx) {
      d.restrictSkipReason = 'agent 没有 ctx';
      return false;
    }
    // ★ 必须是**会话作用域上**的 tools：restrict 看的是 scopeOf(this.ctx)，
    //   在插件自己的 ctx 上调会抛「requires a scoped context」。
    const tools = scopeCtx.tools;
    if (!tools || typeof tools.restrict !== 'function') {
      d.restrictSkipReason = '会话 ctx 上没有 tools.restrict';
      return false;
    }


    // ★ 表变了：先撤掉上一次的 restrict，否则新旧两次限制会叠加（restrict 求交集，
    //   旧限制撤不掉会让「新启用的插件」永远看不到自己刚发布出来的工具）。
    if (prevRestrict && typeof prevRestrict.dispose === 'function') {
      try { prevRestrict.dispose(); } catch (error) {
        runtime.log.warn('dsh-tool-visibility: 撤销上一次 restrict 失败（已忽略）：' + errorText(error));
      }
    }
    if (prevRestrict) d.restrictRebuilt += 1;
    const computed = computeDenyList(runtime, scopeCtx, agent);
    if (computed.error) {
      d.restrictSkipReason = computed.error;
      return false;
    }
    // ★★★ 2026-12-26（t1）：先落帐（本进程仍按收起处理）再排自动补记 —— 写回成功才定档。
    applyOwnershipDecisions(runtime, computed.ownershipDecisions);
    // ★★ 2026-12-12（t21）：三态数字**只读** computeDenyList 交回来的那一份（visibilityCounts），
    //   不许在这里用 `total - deny.length` 另算一套 —— 那正是「收窄记录与诊断打架」的根源。
    const counts = computed.counts ?? visibilityCounts(computed);
    // ★ 顺带把这一跳的可见集写进闸门那个槽位。
    //   （闸门每次判定前也会现算一次；这里写是为了「刚收窄完就能立刻回答
    //     『某个工具现在看得见吗』」，不用等下一次代理调用。）
    setProxyVisibleToolNames(computed.visible ?? null);
    if (!computed.deny || computed.deny.length === 0) {
      // 没有该收的（无数据 / 全是常驻）⇒ 记下来，但**不**标记成已收窄，
      // 这样等数据到位后还能再试一次。
      d.restrictSkipReason = '没有该收的工具（无数据 / 全是常驻）';
      // ★ 数字仍按唯一口径报（常驻 = 常驻 + 收不掉），不另写一个 0/全量的近似。
      d.denyCount = counts ? counts.hidden : 0;
      d.keptCount = counts ? counts.resident + counts.unrestrictable : computed.total;
      writeRuntimeSnapshot(runtime);
      return false;
    }
    // ★★ 2026-12-06（单 1「删死代码」）：收窄改走 restrictWithHostReport() ——
    //   宿主是「全有或全无」（tools.restrict 遇到它不收的名字就抛错），
    //   我们**不写死任何工具名**：被拒的名字靠二分重试找出来、报出来、剔掉重试 ⇒
    //   **一个名字收不掉不会拖垮全部收窄**（其余照收）；
    //   剔完还是不行 ⇒ **整体不收**，并把宿主的报错原样报出来（不许静默吞掉）。
    const restricted = restrictWithHostReport(tools, computed.deny);
    if (!restricted.applied) {
      // ★★ 宿主拒绝收窄 ⇒ **整体不收**（这一跳一个都不收），并把报错报出来（不许静默吞掉）。
      d.restrictFailed = restricted.reason;
      d.restrictSkipReason = '宿主拒绝收窄：' + restricted.reason;
      d.denyCount = 0;
      writeRuntimeSnapshot(runtime);
      runtime.log.warn('dsh-tool-visibility: 宿主拒绝收窄（整体不收）：' + restricted.reason);
      return false;
    }
    if (restricted.rejected.length) {
      // ★ 被宿主拒掉的那几个名字**也要报出来**（不许静默）：诊断里逐名记下 + 日志喊一句。
      d.restrictRejectedNames = restricted.rejected;
      runtime.log.warn('dsh-tool-visibility: 宿主不收这几个工具（已从本次收窄里剔掉，其余照收）：'
        + restricted.rejected.join('、'));
    }
    try {
      const dispose = restricted.dispose;
      // ★★ 2026-12-06（单 3「删状态表」）：这个条目只留**机制真正需要的两样**——
      //   表签名（判「工具表变了没」）+ 撤销把手（代理调用时临时解封）。
      //   计数（denyCount / keptCount / total）、时间戳、agentId **已删**
      //   （方案 §四「restrictedAgents 的计数」：纯诊断数字，藏工具用不到）——
      //   它们唯一的读者是一个从来没被调用的死函数（readAgentRestrictReading）。
      //   ★ 全局标量（d.denyCount / d.keptCount）**一个字没删**（别的诊断还在读），
      //   语义是「**最近一次**收窄」—— 是哪个代理见 d.lastRestrict.agentId。
      runtime.restrictedAgents.set(agent, {
        sig: tableSig,
        // ★ 配置指纹也记下来（2026-12-07，task-76）：下一次判「要不要重新收窄」时，
        //   工具表**和**配置都得跟这次一致。
        cfgSig,
        dispose: typeof dispose === 'function' ? dispose : null,
      });
      if (typeof dispose === 'function') {
        runtime.restrictDisposers.push(dispose);
      }
      // ★★★ t13：本次收窄的 deny 已包含刚判定的待定隐藏项 ⇒ 自动补记写回成功后同步 cfgSig，下一轮短路不重复写。
      armCfgSyncAfterAutoWrite(runtime, agent);
      d.restrictApplied += 1;
      // ★★ 2026-12-12（t21）：keptCount 从 counts 推导：常驻 + 收不掉。
      //   ★ 方案A：denyCount = 真正交给宿主 restrict 的名字数（computed.deny.length）——
      //     registry 线提前封禁的「配置点名、此刻尚未加入」的名字也在 deny 里，
      //     只数 counts.hidden（已知全集内的收起数）会把它们漏掉。view 线上两者相等。
      d.denyCount = Array.isArray(computed.deny) ? computed.deny.length : (counts ? counts.hidden : 0);
      d.keptCount = counts ? counts.resident + counts.unrestrictable : computed.total - computed.deny.length;
      // ★ 诊断打点（task-22）：这次真的收窄成功了（规模多少）。
      if (diag) {
        diag.applied = true;
        diag.denyCount = d.denyCount;
        diag.keptCount = d.keptCount;
      }
      d.restrictFailed = null;
      d.restrictSkipReason = null;
      d.lastRestrict = {
        at: new Date().toISOString(),
        agentId: agentIdOf(agent),
        source: String(source ?? ''),
        // ★★ 2026-12-12（t21）：**与 protectBreakdown / 清单同一套数字**（同一个 counts）。
        total: counts ? counts.total : computed.total,
        denyCount: d.denyCount,
        keptCount: d.keptCount,
        counts,
      };
      writeRuntimeSnapshot(runtime);
      return true;
    } catch (error) {
      // restrict 抛错（名字不认识 / 作用域不对）—— 记原文，**不许静默**。
      // ★ 以「放行全部工具」收场：这一轮不收窄，绝不让会话工具全没。
      d.restrictFailed = errorText(error);
      d.restrictSkipReason = 'restrict 调用失败：' + errorText(error);
      writeRuntimeSnapshot(runtime);
      runtime.log.warn('dsh-tool-visibility: tools.restrict 失败（已忽略，不影响会话）：' + errorText(error));
      return false;
    }
  } catch (error) {
    d.restrictSkipReason = '收窄时抛错：' + errorText(error);
    return false;
  } finally {
    // ★ 诊断打点（task-22）：**离开时**的状态（配置指纹改成什么了 / 收窄条目有没有重新记回去）。
    if (diag) {
      diag.cfgSigAfter = runtime?.configSig ?? null;
      diag.restrictedAfter = !!runtime?.restrictedAgents?.has?.(agent);
      diag.skipReasonAfter = d?.restrictSkipReason ?? null;
      pushDiagnoseEntry(runtime, 'lastInvokeLiftApply', diag, DIAG_ENTRY_LIMIT);
    }
  }
}

/**
 * 代理调用前**临时解封**本会话的收窄（task-17：修「被收窄的工具调不动」）。
 *
 * ★ 为什么需要它（真机复现，2026-12-04）：
 *   agent.ctx.tools.restrict({ deny }) 把被收起的工具从本会话里「抹掉」，
 *   宿主现在**连不带 agent 的全局调用也一起抹** ⇒ tool_visibility_invoke 的三种调用形状
 *   全部拿到 unknown tool [UNKNOWN_TOOL]（runtime.json 的 lastInvoke 为空）。
 *   ⇒ 光换调用形状救不了，必须在调用的那一下**临时把收窄撤掉**。
 *
 * ★ 怎么撤：tools.restrict() 返回的 dispose 就是「撤销这次收窄」的把手，
 *   它已经存在 runtime.restrictedAgents 里（见 {@link applyRestrict}）。
 *
 * ★★ 安全底线：解封窗口**必须**被 try/finally 包住 ——
 *   无论调用成功、失败、抛错，finally 里都要**立刻重新收窄**。
 *   绝不能让会话停在「工具全放开」的状态（本仓真实事故：收窄没撤销 ⇒ 会话当场废掉）。
 *
 * @param {object} runtime
 * @param {any} agent
 * @returns {{lifted: boolean, restore: () => void}} restore 必须放在 finally 里调
 */
function liftRestrictionForInvoke(runtime, agent) {
  const noop = () => {};
  // ★★ 诊断打点（2026-12-07，task-22）：**纯读取 + 写 diagnose**（不改判定、不改顺序、不加 await）。
  //   记什么：解封有没有成功（lifted）、旧条目在不在、有没有 dispose 把手、dispose 有没有抛错，
  //   以及收窄条目在**解封前 / 解封后 / 重新收窄后**三个时刻的状态。
  const diag = {
    at: new Date().toISOString(),
    agentId: agentIdOf(agent),
    lifted: false,
    hadPrev: false,
    hadDispose: false,
    disposeError: null,
    restrictedBefore: !!runtime?.restrictedAgents?.has?.(agent),
    restrictedAfterLift: null,
    restoreCalled: false,
    restrictedAfterRestore: null,
  };
  try {
    if (!agent || typeof agent !== 'object') return { lifted: false, restore: noop };
    const prev = runtime?.restrictedAgents?.get?.(agent);
    diag.hadPrev = !!prev;
    if (!prev || typeof prev.dispose !== 'function') return { lifted: false, restore: noop };
    diag.hadDispose = true;
    // ★ 先把旧条目摘掉：不摘的话，重新收窄时 applyRestrict 会因「工具表没变」**直接返回**
    //   ⇒ 收窄不会被重建 ⇒ 会话就真的停在「工具全放开」了。
    try { runtime.restrictedAgents.delete(agent); } catch { /* ignore */ }
    diag.restrictedAfterLift = !!runtime?.restrictedAgents?.has?.(agent);
    try {
      prev.dispose();
    } catch (error) {
      diag.disposeError = errorText(error);
      runtime.log.warn('dsh-tool-visibility: 临时解封时撤销收窄失败（已忽略）：' + errorText(error));
    }
    diag.lifted = true;
    return {
      lifted: true,
      restore: () => {
        diag.restoreCalled = true;
        try {
          // ★ 重新收窄走**现成那套**（applyRestrict）：
          //   dispose 上一次 → computeDenyList → tools.restrict → 记回 restrictedAgents。
          applyRestrict(runtime, agent, 'invoke/lift');
        } catch (error) {
          runtime.log.warn('dsh-tool-visibility: 代理调用后重新收窄失败（已忽略）：' + errorText(error));
          writeLiftDiag(runtime, diag);
          return;
        }
        // ★ 复核：会话**必须**回到「收窄」状态。没回到（如 narrow 关闭 / 名单为空 / restrict 抛错）
        //   就如实留痕 —— 绝不许悄悄停在全开状态而不吭声。
        const now = runtime?.restrictedAgents?.get?.(agent);
        if (!now || typeof now.dispose !== 'function') {
          runtime.log.warn('dsh-tool-visibility: 代理调用后**没有**重新收窄（会话此刻是全开的），请检查 narrow 配置');
        }
        diag.restrictedAfterRestore = !!(now && typeof now.dispose === 'function');
        writeLiftDiag(runtime, diag);
      },
    };
  } catch (error) {
    try { runtime.log.warn('dsh-tool-visibility: 临时解封失败（已忽略）：' + errorText(error)); } catch { /* ignore */ }
    return { lifted: false, restore: noop };
  } finally {
    // ★ 诊断打点（task-22）：每条出口都留痕（读数不许只在「顺利」那条路上才有）。
    writeLiftDiag(runtime, diag);
  }
}

/**
 * 从下游工具的返回里抽出**给模型看的文本**。
 *
 * ★ 为什么不能只看 content：
 *   实测（dsh-tools 真实包）下游返回的形状是 { isError, content: [...], value }，
 *   其中 content 里是**文本块**，而**结构化数据在 value 里，content 可能是空的**
 *   （工具自己没写文本时）。只看 content 就会把数据整段丢掉 —— 这正是
 *   「代理调用只回一句『已执行完成』」的根因。
 *
 * @param {any[]} content 下游的内容块数组
 * @param {any} value 下游的值
 * @returns {string}
 */
function extractDownstreamText(content, value) {
  const parts = [];
  try {
    for (const block of Array.isArray(content) ? content : []) {
      if (!block || typeof block !== 'object') continue;
      if (typeof block.text === 'string' && block.text) parts.push(block.text);
    }
    if (parts.length === 0 && value !== null && value !== undefined) {
      if (typeof value === 'string') {
        if (value) parts.push(value);
      } else {
        const json = JSON.stringify(value);
        if (json && json !== '{}' && json !== 'null') parts.push(json);
      }
    }
  } catch {
    // 取不出来就返回空串，绝不因为取值失败把整个代理调用搞挂。
  }
  return parts.join('\n');
}

/**
 * 从下游工具的返回里抽出**错误原文**。
 *
 * ★ 下游自己报的错必须让调用方看到原文（参数错 / 权限错 / 业务错），
 *   不许被外层包装吞掉。
 *
 * @param {any} result 下游返回的结果
 * @returns {string}
 */
function extractDownstreamError(result) {
  try {
    const error = result?.error;
    if (typeof error === 'string' && error) return error;
    if (error && typeof error === 'object') {
      const message = typeof error.message === 'string' ? error.message : '';
      const code = error.info && typeof error.info.code === 'string' ? ` [${error.info.code}]` : '';
      const name = typeof error.info?.name === 'string' ? ` (${error.info.name})` : '';
      const text = `${message}${code}${name}`;
      if (text.trim()) return text;
    }
    // 有些工具把错误写在文本块里。
    const blocks = Array.isArray(result?.content) ? result.content : [];
    const texts = [];
    for (const block of blocks) {
      if (block && typeof block.text === 'string' && block.text) texts.push(block.text);
    }
    if (texts.length > 0) return texts.join('\n');
  } catch {
    // 取不出来就返回空串。
  }
  return '';
}

/**
 * 判断一个工具调用结果是不是「工具根本没跑」（可以换形状重试）。
 *
 * ★ 只在这种情况下才允许降级（去掉 agent 再调一次）：
 *   被 restrict 收掉的工具在本会话里读起来像不存在（dsh-tools 的 view(scope).visible）。
 *   其它错误（参数不对、工具自己报错、权限拒绝）一律原样报错，不许降级。
 * @param {any} result
 * @returns {boolean}
 */
function isUnreachableToolError(result) {
  try {
    const info = result?.error?.info;
    if (info && typeof info.code === "string" && info.code.includes("UNKNOWN_TOOL")) return true;
    const message = String(result?.error?.message ?? "");
    if (message.includes("unknown tool")) return true;
    // 参数形状不对 ⇒ 宿主没能把这次调用变成可执行的样子 ⇒ 工具**根本没跑**。
    if (message.includes("losslessly JSON-serializable")) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * 取会话 id（读数用；取不到就是 null，不许抛）。
 *
 * ★ 2026-12：**不再截断**（以前只留前 8 个字符）。
 *   截断有两个害处，两个都已经真机踩过：
 *   ① 两个**完全不同**的代理会被压成同一个名字（都叫 "mnemon-r"）——对账时以为是一个人；
 *   ② 同一个代理的两条记录，一条截断一条完整，看起来像两个人。
 *   真机读数佐证：同一份 runtime.json 里 `lastRestrict.agentId` 是 "mnemon-r"，
 *   `protectBreakdown.agentId` 却是完整的 "mnemon-review-v1-6eddab1d-…"，
 *   两份对不上号 —— 排查报告就被这个坑过。
 *   宁可标识长，不可标识混。
 * @param {any} scope
 * @returns {string|null}
 */
function agentIdOf(scope) {
  try {
    const raw = scope?.id ?? scope?.agent?.id ?? scope?.session?.id ?? null;
    if (typeof raw !== 'string' || raw.length === 0) return null;
    return raw;
  } catch {
    return null;
  }
}

/**
 * 登记一个会话 —— ★ **这个函数现在只做记账，不挂任何钩子**。
 *
 * ★ 2026-12：这里原来给每个会话挂一个 `system-prompt/assemble` 钩子
 *   （照抄 dsh-lazy-tools 的 install(agent)，`plugins/dsh-lazy-tools-studyzy/src/index.ts:517-555`），
 *   那条路已**整条删掉**：宿主给的 assembly 不带 tools 数组 ⇒ 每次都走降级分支，
 *   一个工具都没收过（真机读数：组装这条路的**历史**计数是几百，不是 0）。
 *   真正收窄的是 {@link applyRestrict} 的 `tools.restrict`（在会话作用域上 deny 掉非常驻工具）。
 *   本函数现在只负责「这个会话我们见过没有」（一个会话只登记一次）+ 把
 *   `diagnose.agentsInstalled` 加一 —— **后者是活读数**（scripts/verify-live-narrow.mjs 读它），
 *   所以这个函数**不能删**：删了那个读数会永远停在 0，看起来像「一个会话都没接管」。
 * @param {object} runtime
 * @param {any} agent
 */
function installAgent(runtime, agent) {
  if (!agent || (typeof agent !== 'object' && typeof agent !== 'function')) return;
  if (runtime.installedAgents.has(agent)) return;
  const scopeCtx = agent.ctx;
  if (!scopeCtx || typeof scopeCtx.on !== 'function') return;
  runtime.installedAgents.add(agent);
  try {
    // ★ 2026-12：assemble 这条路已**整条删掉**（宿主给的 assembly 不带 tools 数组，
    //   每次都走降级分支原样返回，一个工具都没收过）。这里**不再挂 assemble 钩子**。
    //   真正收窄的是 {@link applyRestrict} 的 `tools.restrict`。
    //   本函数从现在起只做记账：把这个会话登记进 installedAgents（一个会话只登记一次）。
    runtime.diagnose.agentsInstalled += 1;
  } catch (error) {
    runtime.log.warn(`dsh-tool-visibility: 登记会话失败（已忽略）：${String(error)}`);
  }
}

/**
 * 把一个会话从「已登记」名单里去掉 —— ★ **只清记账，不摘任何钩子**。
 *
 * ★ 2026-12：这里原来会在「每个会话的钩子 disposer」那个数组里找出这个会话的钩子并摘掉，
 *   但那个数组**全文件已经没有任何地方写入** ⇒ 那一段是**恒为死代码**（2026-12 整段删掉）。
 *   全局那条组装监听也已删（不存在「以为有人裁过而跳过收窄」这回事）。
 * @param {object} runtime
 * @param {any} agent
 */
function uninstallAgent(runtime, agent) {
  runtime.installedAgents.delete(agent);
}

/**
 * 概览里每个插件包最多列几个工具名（一行太长反而不好读）。
 */
const OVERVIEW_NAMES_PER_GROUP = 5;


/**
 * 近义/词根匹配：关键词是文本里某个词的**前缀**（或反过来）⇒ 也算命中。
 *
 * ★ 为什么要有（实测：「截图」0 个、「screenshot」0 个、「screen」1 个）：
 *   词不必**字面完全相同**才算同一个能力 —— 「screen / screensh / screenshot」
 *   是同一件事，中英文更是两套字面。
 *
 * @param {string[]} fields 要匹配的文本片段（工具名、描述、包名…）
 * @param {string} needle 关键词（小写）
 * @returns {{rank: number, matchedBy: string}|null}
 */
function fuzzyMatch(fields, needle) {
  const words = [];
  for (const field of fields) {
    if (!field) continue;
    for (const word of field.split(/[^a-z0-9_\u4e00-\u9fff]+/)) {
      if (word) words.push(word);
    }
  }
  if (words.length === 0) return null;
  const token = needle;
  if (!token) return null;
  const latin = /^[a-z0-9_]+$/.test(token);
  const minLen = latin ? 4 : 2;
  if (token.length < minLen) return null;
  for (const word of words) {
    // 关键词是词的前缀（screensh → screenshot）
    if (word.length >= minLen && word.startsWith(token)) {
      return { rank: 4, matchedBy: `近似命中「${token}」→「${word}」` };
    }
    // 词是关键词的前缀（screen → screenshot）
    if (latin && word.length >= 4 && token.startsWith(word)) {
      return { rank: 4, matchedBy: `近似命中「${token}」→「${word}」` };
    }
  }
  return null;
}

/* ═══════════════════ BM25 检索（纯本地、零依赖、不调模型） ═══════════════════
 *
 * ★★ 2026-12-11（用户拍板）：检索用 **BM25**。依据是 Anthropic 官方 Tool Search Tool
 *   默认就提供 BM25 检索（tool_search_tool_regex / BM25 二选一，向量属于「自定义」）。
 *   我们照抄这个作业：**零第三方依赖、不调模型、不发网络请求**，全部在本文件里实现。
 *
 * ★ 分词（中文能搜到的关键）：
 *   · 拉丁/数字：按非字母数字切分、转小写、丢掉长度 1 的碎片；
 *   · CJK：切成**字符二元组（bigram）** —— 「代码知识图谱」→ 代码/码知/知识/识图/图谱。
 *     中文没有空格，这是经典做法：搜「知识」能命中，搜「知识库」也能靠共享的 bigram
 *     命中（子串匹配做不到）。
 *   · 混合文本各切各的，进同一个词袋。
 *
 * ★ 排序：**先按现有 rank 分组，组内再按 BM25 分数**（用户可感知的「工具名命中优先」不丢）。
 *   见 buildListDetail。
 */

/** BM25 的经验参数（业界默认）：k1 控制词频饱和、b 控制文档长度归一化。 */
const BM25_K1 = 1.2;
const BM25_B = 0.75;

/** 是不是 CJK 字符（中文按字符二元组切词，见 tokenizeForSearch）。 */
function isCjkChar(ch) {
  return /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(ch);
}

/**
 * 检索用的分词（**纯本地、零依赖**）。
 *
 * @param {string} text
 * @returns {string[]} 词袋（拉丁单词 + 中文二元组 + 单字中文）
 */
export function tokenizeForSearch(text) {
  const tokens = [];
  const source = String(text || '').toLowerCase();
  let latin = '';
  let cjk = '';
  const flushLatin = () => {
    // ★ 长度 1 的拉丁碎片丢掉（单字母没有检索价值，纯噪声）。
    if (latin.length >= 2) tokens.push(latin);
    latin = '';
  };
  const flushCjk = () => {
    if (cjk.length === 1) tokens.push(cjk);
    else for (let i = 0; i + 1 < cjk.length; i += 1) tokens.push(cjk.slice(i, i + 2));
    cjk = '';
  };
  for (const ch of source) {
    if (isCjkChar(ch)) { flushLatin(); cjk += ch; continue; }
    if (/[a-z0-9]/.test(ch)) { flushCjk(); latin += ch; continue; }
    flushLatin();
    flushCjk();
  }
  flushLatin();
  flushCjk();
  return tokens;
}

/**
 * 统计词频（token → 出现次数）。
 * @param {string[]} tokens
 * @returns {Map<string, number>}
 */
function countTokens(tokens) {
  const tf = new Map();
  for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
  return tf;
}

/**
 * 给一批清单行建 BM25 索引（**每个工具一篇文档**：名字 + 描述 + 包名 + 包中文名）。
 *
 * ★ IDF 用带 +0.5 平滑的那条（语料里每个词都至少出现过一次，不会出现除零/负数）：
 *   idf = ln(1 + (N - df + 0.5) / (df + 0.5))
 *
 * @param {Array<object>} pool
 * @returns {{docs: Array<{row: object, tokens: string[], len: number, tf: Map<string, number>}>, avgdl: number, idf: Map<string, number>}}
 */
function buildSearchIndex(pool) {
  const rows = Array.isArray(pool) ? pool : [];
  const docs = rows.map((row) => {
    const tokens = tokenizeForSearch([
      row?.name,
      row?.description,
      row?.package,
      row?.packageZh,
    ].filter(Boolean).join(' '));
    return { row, tokens, len: tokens.length, tf: countTokens(tokens) };
  });
  const df = new Map();
  let totalLen = 0;
  for (const doc of docs) {
    totalLen += doc.len;
    for (const token of doc.tf.keys()) df.set(token, (df.get(token) ?? 0) + 1);
  }
  const N = docs.length;
  const avgdl = N > 0 ? totalLen / N : 0;
  const idf = new Map();
  for (const [token, dfCount] of df) {
    idf.set(token, Math.log(1 + (N - dfCount + 0.5) / (dfCount + 0.5)));
  }
  return { docs, avgdl, idf };
}

/**
 * 一篇文档对一组查询词的 BM25 分数。
 *
 * @param {{len: number, tf: Map<string, number>}} doc
 * @param {string[]} queryTokens
 * @param {{avgdl: number, idf: Map<string, number>}} index
 * @returns {number}
 */
function bm25Score(doc, queryTokens, index) {
  if (!doc || !doc.len || !index.avgdl) return 0;
  const norm = 1 - BM25_B + BM25_B * (doc.len / index.avgdl);
  let score = 0;
  for (const token of queryTokens) {
    const freq = doc.tf.get(token);
    if (!freq) continue;
    const idf = index.idf.get(token) ?? 0;
    score += idf * ((freq * (BM25_K1 + 1)) / (freq + BM25_K1 * norm));
  }
  return score;
}

/**
 * 一条工具跟关键词的匹配结果（带「为什么命中」，让人看得懂它凭什么被选出来）。
 *
 * @param {{name: string, description: string, package: string, packageZh: string}} row
 * @param {string} needle 已经小写化后的关键词
 * @returns {{rank: number, matchedBy: string}|null}
 */
export function matchRow(row, needle) {
  const name = row.name.toLowerCase();
  const desc = row.description.toLowerCase();
  const pkg = (row.package || '').toLowerCase();
  const pkgZh = (row.packageZh || '').toLowerCase();
  if (name.includes(needle)) return { rank: 0, matchedBy: '工具名命中' };
  if (desc.includes(needle)) return { rank: 1, matchedBy: '用途描述命中' };
  if (pkg && pkg.includes(needle)) return { rank: 2, matchedBy: '插件包名命中' };
  if (pkgZh && pkgZh.includes(needle)) return { rank: 2, matchedBy: '插件包中文名命中' };
  // ★ 近义/词根：字面不完全相同也算同一个能力。
  const fuzzy = fuzzyMatch([name, desc, pkg, pkgZh], needle);
  if (fuzzy) return fuzzy;
  return null;
}

/**
 * 从工具描述里抽出**一句话用途**。
 *
 * ★ 没有描述就写「（无描述）」—— **不许编**（用户原话：「否则可能也会搞错吧？」，
 *   编出来的用途比没有用途更糟）。
 *
 * @param {string} description
 * @returns {string}
 */
/**
 * 宿主**没报出包归属**的那些工具，按**工具名前缀**归一组。
 *
 * ★ 为什么要这一层：归属机制（lib/packages.js + lib/tool-ownership.js）目前只认得出
 *   一部分工具（真机读数：214 个里认得出 124 个），剩下的全落进一个「未归属」大桶 ——
 *   那一个桶就是「100 多个工具一次倒出来」，正是用户嫌难读的那件事。
 *   按名字前缀分组只是**显示层**的归类，**不声称**它就是插件包（所以标 ＊ 并写明）。
 *   ★ 标签里的 ＊ 是「这是前缀分组、不是已核验的包名」的标记。
 *
 * @param {string} toolName
 * @returns {string}
 */
function prefixGroup(toolName) {
  const name = String(toolName || '');
  const cut = name.search(/[_.]/);
  const prefix = cut > 0 ? name.slice(0, cut) : name;
  return prefix + '＊';
}

/**
 * 把一个工具的参数 schema 压成一行人话（「query（必填，检索词）；limit（可选，最多几条）」）。
 *
 * ★ 这是原来那个「看参数说明」工具的能力，用户拍板合并进 tool_visibility_list：
 *   「关键词出来的就是带参数说明的」—— 只给用途不给参数，模型照样会填错参数。
 * ★ 没参数就写「无参数」—— **不许编**。
 *
 * @param {unknown} parameters 工具的参数 schema
 * @returns {string}
 */
function paramsLine(parameters) {
  const schema = parameters && typeof parameters === 'object' ? parameters : null;
  const props = schema && schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
  if (!props) return '无参数';
  const names = Object.keys(props);
  if (names.length === 0) return '无参数';
  const required = Array.isArray(schema.required) ? schema.required : [];
  const parts = names.map((name) => {
    const prop = props[name] && typeof props[name] === 'object' ? props[name] : {};
    const kind = required.includes(name) ? '必填' : '可选';
    let desc = typeof prop.description === 'string' ? prop.description.trim() : '';
    if (desc.length > 80) desc = `${desc.slice(0, 79)}…`;
    return `${name}（${kind}${desc ? '，' + desc : ''}）`;
  });
  return parts.join('；');
}

/**
 * 把一句话压到「首句 + 最多 120 字」。
 *
 * ★★ 2026-12-11（审查员发现）：原来**直接按字符数切**（`slice(0, 119) + '…'`），
 *   切点会落在英文单词中间 —— 实测 `… the repository and the branc…`（branch 被切成 branc）。
 *   ⇒ 现在：切点若是**拉丁单词/数字的中间**（前一个字符和后一个字符都是字母/数字），
 *     **往前退到最近的空白**再截，然后补省略号。
 *   · 中文没有空格 ⇒ 按字符切**保持不变**（动词的是「退到空格」，不是「退到词边界」）。
 *   · 整句一个空格都没有 ⇒ 找不到可退的位置，保持原来的按字符切。
 *   · 回退只会**变短**，绝不会超长（总长仍 ≤ 120，含省略号）。
 *
 * @param {string} one 已经取好的首句
 * @returns {string}
 */
function truncatePurpose(one) {
  const LIMIT = 120; // 含省略号的总长度上限（与老实现同一个口径）
  if (one.length <= LIMIT) return one;
  let cut = one.slice(0, LIMIT - 1);
  const nextChar = one.charAt(cut.length);
  const lastChar = cut.slice(-1);
  // ★ 切点落在「拉丁字母/数字」中间 ⇒ 退到最近的空白（中文天然不受影响）。
  if (/[A-Za-z0-9]/.test(lastChar) && /[A-Za-z0-9]/.test(nextChar)) {
    const spaceAt = cut.search(/\s\S*$/);
    if (spaceAt > 0) cut = cut.slice(0, spaceAt);
  }
  return `${cut.trimEnd()}…`;
}

function purposeOf(description) {
  const text = typeof description === 'string' ? description.trim() : '';
  if (!text) return '（无描述）';
  // 句号后跟空格也算一句的边界（英文描述用），但「dsh-web」这种不算。
  const parts = text.split(/(?:\r?\n|[。！？!?]|\.\s+)/).map((part) => part.trim()).filter((part) => part.length > 0);
  const one = parts[0] || text;
  return truncatePurpose(one);
}

/**
 * 把清单行分成「已收起」与「明面」两组（概览用；**纯函数、零 IO**）。
 *
 * ★ 口径（2026-12-04 用户拍板口径）：
 *   · 第一组 = **已收起**：当前不在模型的工具清单里，但**能直接调**
 *     （tool_visibility_invoke <工具名>）—— 这组**列全名**，模型一次就拿到全部名字，
 *     不用再绕路去查（真实事故：连问 5 次 list 全空，最后刨磁盘才刨到）。
 *   · 后面 = **明面**：按插件包/前缀分组，每组只列前几个名字（保持好读）。
 * @param {Array<object>} rows 清单行
 * @param {number} limit 最多显示几组
 * @returns {{groups: Array<object>, allGroups: number, prefixGroups: number, hiddenCount: number}}
 */
export function buildOverviewGroups(rows, limit) {
  const visibleRows = rows.filter((row) => row.hidden !== true);
  const hiddenRows = rows.filter((row) => row.hidden === true);
  const buckets = new Map();
  for (const row of visibleRows) {
    const byPrefix = !row.package && !row.packageZh;
    const key = byPrefix ? prefixGroup(row.name) : (row.package || row.packageZh);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { package: key, zh: row.packageZh || '', count: 0, names: [], byPrefix, hidden: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.names.length < OVERVIEW_NAMES_PER_GROUP) bucket.names.push(row.name);
  }
  const all = [...buckets.values()].sort((a, b) => (
    (a.byPrefix === b.byPrefix ? 0 : (a.byPrefix ? 1 : -1))
    || (b.count - a.count)
    || (a.package < b.package ? -1 : a.package > b.package ? 1 : 0)
  ));
  const groups = [];
  // ★ 已收起的那组放**第一位**：它是模型最缺的信息（那些工具它压根看不见）。
  if (hiddenRows.length > 0) {
    groups.push({
      package: '已收起（当前不在你的工具清单里，但能直接调）',
      zh: '',
      byPrefix: false,
      count: hiddenRows.length,
      names: hiddenRows.map((row) => row.name).sort(),
      hidden: hiddenRows.length,
    });
  }
  for (const group of all) groups.push(group);
  const prefixGroups = all.filter((group) => group.byPrefix).length;
  return {
    groups: groups.slice(0, limit),
    allGroups: groups.length,
    prefixGroups,
    hiddenCount: hiddenRows.length,
  };
}

/**
 * 按「包名/中文名/工具名前缀」过滤清单（**纯函数**）。
 *
 * ★ 包名**包含**就算命中（原来只认全等 ⇒ package="cua" 命中 0 个工具）。
 * @param {Array<object>} rows
 * @param {string} pkgFilter
 * @returns {Array<object>}
 */
export function filterPoolByPackage(rows, pkgFilter) {
  const filter = String(pkgFilter || '').trim();
  if (!filter) return rows;
  const needle = filter.toLowerCase();
  return rows.filter((row) => (
    (row.package && row.package.toLowerCase().includes(needle))
    || (row.packageZh && row.packageZh.toLowerCase().includes(needle))
    || row.name.toLowerCase() === needle
    || row.name.toLowerCase().startsWith(needle)
  ));
}

/**
 * 关键词明细：先按分隔符拆成多个词，每个词走 BM25 检索（拉丁词根 + 中文二元组），
 *   任意一个词命中即算；单个词都没有命中时退回概览（**纯函数**）。
 *
 * ★ 这里**不做同义词扩展**：中英双语是靠**调用方**把中英文各写一遍（例如 `密钥 vault`），
 *   不是插件内置词表 —— 手写的中英同义词表已整块删除。
 *
 * ★ 查不到时**不许返回空**（真实事故：连问 5 次 list 全空，模型只能去刨磁盘）：
 *   退回「按包分组的概览」，让它自己挑 —— 空手而归比给概览更糟。
 *
 * @param {Array<object>} pool
 * @param {string} keyword
 * @param {number} limit
 * @returns {{mode: string, hits: Array<object>, tools: Array<object>, fallback: object|null, note: string}}
 */
export function buildListDetail(pool, keyword, limit) {
  const raw = String(keyword || '').trim().toLowerCase();
  // ★★ 2026-12-11（用户拍板）：关键词**支持多个词** —— 按空白/逗号/顿号/分号/斜杠拆开，
  //   **任意一个词命中就算这条工具命中**。
  //   ★ 为什么要有：删掉手写中英词表之后，多词输入（`screenshot desktop`）以前是靠
  //     「逐词查词表」碰巧能命中的；词表没了，整串拿去匹配必然落空 ⇒ 退回概览。
  //   ★ 只做「外层按词拆分 + 多次调用 matchRow」，**匹配规则本身一个字没改**。
  //   ★ 单词时拆出来还是它自己 ⇒ 行为与改前完全一致。
  const needles = raw ? [...new Set(raw.split(/[\s,，、;；/]+/).map((t) => t.trim()).filter(Boolean))] : [];
  // ★★ 2026-12-11：候选 = 「字面/近似命中（matchRow）」∪「BM25 分词命中」；
  //   排序 = **先 rank 分组、组内 BM25 分数从高到低**（工具名命中永远排在描述命中前面）。
  const index = buildSearchIndex(pool);
  const hits = [];
  for (const doc of index.docs) {
    const row = doc.row;
    let best = null;
    let via = '';
    let score = 0;
    for (const needle of needles) {
      const queryTokens = tokenizeForSearch(needle);
      const literal = matchRow(row, needle);
      const bm = bm25Score(doc, queryTokens, index);
      let candidate = literal;
      if (!candidate && bm > 0) {
        // ★ 只有 BM25 能命中：说明「词袋里的某个词」对上（中文二元组最典型）——
        //   子是子串匹配做不到的那一层。rank 用 3（原「同义词」那一档，词表已删）。
        const tokenHit = queryTokens.find((token) => doc.tf.has(token)) ?? needle;
        candidate = { rank: 3, matchedBy: `分词命中「${tokenHit}」` };
      }
      if (!candidate) continue;
      // 多词命中取**最小 rank**；同 rank 取 BM25 分更高的那个词。
      if (!best || candidate.rank < best.rank || (candidate.rank === best.rank && bm > score)) {
        best = candidate;
        via = needle;
        score = bm;
      }
    }
    if (!best) continue;
    // ★ matchedBy 说清是**哪个词**命中的；单关键词时保持原样（不追加，老断言/老输出不变）。
    const matchedBy = needles.length > 1 ? `${best.matchedBy}（词「${via}」）` : best.matchedBy;
    hits.push({ ...best, matchedBy, score, row });
  }
  // ★ rank 升序（0 工具名 → 1 描述 → 2 包名 → 3 分词 → 4 近似），组内 BM25 分降序，最后按名字稳定排序。
  hits.sort((a, b) => (a.rank - b.rank)
    || (b.score - a.score)
    || (a.row.name < b.row.name ? -1 : a.row.name > b.row.name ? 1 : 0));
  const shown = hits.slice(0, limit);
  const tools = shown.map((hit) => ({
    name: hit.row.name,
    purpose: purposeOf(hit.row.description),
    params: paramsLine(hit.row.parameters),
    package: hit.row.package || hit.row.packageZh || '',
    matchedBy: hit.matchedBy,
    // ★ 当前被收起？（模型看不见它，但能经 tool_visibility_invoke 调）
    hidden: hit.row.hidden === true,
    // ★ 三态标识（🟢 常驻 / 🔵 已收起 / 🟡 收不掉）—— 没有就按 hidden 推。
    status: typeof hit.row.status === 'string'
      ? hit.row.status
      : (hit.row.hidden === true ? 'hidden' : 'resident'),
  }));
  const fallback = hits.length === 0 ? buildOverviewGroups(pool, limit) : null;
  const note = fallback
    ? `没找到与「${keyword}」相关的工具；下面是全部 ${pool.length} 个工具的概览（按包分组），换个词再试一次，或用 package 参数单独看某个包。`
    : `与「${keyword}」相关的工具 ${hits.length} 个${hits.length > shown.length ? `（只列前 ${shown.length} 个）` : ''}：`;
  return { mode: fallback ? 'overview' : 'detail', hits, tools, fallback, note };
}

/**
 * tool_visibility_list —— **按插件包分组列出工具**；带关键词时逐条给用途。
 *
 * ★ 为什么从「搜」改成「列」（用户拍板，2026-12-02）：
 *   旧的「搜索型」元工具（已删）搜「记忆召回」返回的是 native_team_brief/dispatch/resolve
 *   —— 完全不相干。用户的原话是：
 *     「列出工具要加关键词列出，不然一下子出 100 多个工具有点难阅读吧？」
 *     「出来的内容还得写用途用法之类的吧？否则可能也会搞错吧？」
 *   所以这里是两种形态：
 *     A. 不传 keyword → **按插件包分组的概览**（每包一行，绝不一次倒出 100 多行）
 *     B. 传了 keyword → **明细**，每条 `工具名 —— 一句话用途`
 *
 * ★ 「带用途」是硬要求：只给名字，模型会把 codekg_query 当成 codekg_diff。
 *
 * @param {any} ctx
 * @param {object} runtime
 */
function makeMetaListTool(ctx, runtime) {
  return withOutputShape({
    name: 'tool_visibility_list',
    description: [
      '列出工具：不传 keyword 时按插件包分组给概览；传 keyword 时只给相关的，并逐条写清用途和参数说明。',
      '什么时候用：你要用某个能力、但拿不准该调哪个工具、或者不知道该传哪些参数时，先用它看一遍再动手。',
      '怎么填：keyword 写「你要找什么能力」，同一个意思用中英文各写一遍并用空格分开（空格、中文逗号、顿号、分号、斜杠都可以做分隔，例如 记忆 memory、团队 team、截图 screenshot），命中任意一个即算；package 只看某个插件包；limit 限制条数（默认 20，上限 50）。',
      '怎么读结果：概览第一行是「已收起（…）」（当前不在你工具清单里、但能直接调的那些工具，名字列全），后面每行是「包名（N 个）：工具名、工具名 …」；明细每条是「工具名 —— 用途」，下一行是「  参数：字段（必填/可选，说明）…」（没参数就写「无参数」）。',
      '找到了怎么用：看准用途和参数说明后直接调那个工具；若它当前被收起了，用 tool_visibility_invoke 按名字调用（代理执行，不需要先取回）。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        keyword: { type: 'string', description: '关键词，匹配工具名与用途说明。同一个意思请用中英文各写一遍，用空格、中文逗号、顿号、分号或斜杠分开（例如 密钥 vault、截图 screenshot），命中任意一个即算，这样命中率更高。不填则返回按插件包分组的概览' },
        package: { type: 'string', description: '只看某个插件包（例如 dsh-codekg）' },
        limit: { type: 'integer', description: '最多返回几条（默认 20，上限 50）' },
      },
      required: [],
    },
    output: {
      type: 'object',
      description: '按插件包分组的概览，或按关键词筛出的工具明细（每条带用途）',
      properties: {
        ok: { type: 'boolean', description: '是否成功列出了' },
        mode: { type: 'string', description: 'overview（按包分组概览）或 detail（关键词明细）' },
        keyword: { type: 'string', description: '本次关键词（没传就是空）' },
        package: { type: 'string', description: '本次只看哪个包（没传就是空）' },
        total: { type: 'number', description: '清单里的工具总数' },
        matched: { type: 'number', description: '明细模式里命中了几条' },
        groups: {
          type: 'array',
          description: '概览：按插件包分组',
          items: {
            type: 'object',
            properties: {
              package: { type: 'string', description: '分组名（真包名，或带 ＊ 的前缀分组）' },
              zh: { type: 'string', description: '插件包中文名（没有就是空）' },
              byPrefix: { type: 'boolean', description: 'true = 按工具名前缀归的组（不是已核验的包）' },
              count: { type: 'number', description: '这一组有多少个工具' },
              hidden: { type: 'number', description: '这一组里有多少个当前被收起的工具' },
              names: { type: 'array', items: { type: 'string' }, description: '这个包的工具名（「已收起」那组列全名，明面组只列前几个）' },
            },
          },
        },
        tools: {
          type: 'array',
          description: '明细：命中的工具，每条带一句话用途',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '工具名' },
              purpose: { type: 'string', description: '一句话用途（没有描述就是「（无描述）」）' },
              params: { type: 'string', description: '参数说明（没有参数就是「无参数」）' },
              package: { type: 'string', description: '归属的插件包（认不出就是空）' },
              matchedBy: { type: 'string', description: '为什么命中' },
              hidden: { type: 'boolean', description: 'true = 当前被收起（不在你的工具清单里，但能经 tool_visibility_invoke 直接调）' },
              status: {
                type: 'string',
                description: '三态：resident = 常驻（一直看得见）／hidden = 已收起（看不见，走代理可调）／unrestrictable = 收不掉（宿主不让收，一直看得见）',
              },
            },
          },
        },
        note: { type: 'string', description: '一句话说明' },
      },
    },
    render: (_args, value) => {
      const result = value ?? {};
      const groups = Array.isArray(result.groups) ? result.groups : [];
      const tools = Array.isArray(result.tools) ? result.tools : [];
      const lines = [];
      if (result.mode === 'detail') {
        if (typeof result.note === 'string' && result.note) lines.push(result.note);
        for (const item of tools) {
          if (!item || typeof item.name !== 'string') continue;
          const purpose = typeof item.purpose === 'string' && item.purpose ? item.purpose : '（无描述）';
          const params = typeof item.params === 'string' && item.params ? item.params : '无参数';
          lines.push(`${item.name} —— ${purpose}`);
          lines.push(`  参数：${params}`);
          // ★ 被收起的那些：模型看不见它，但能直接调 —— 得告诉它怎么调。
          if (item.hidden === true) lines.push('  （当前被收起：用 tool_visibility_invoke <工具名> 直接调）');
          // ★ 🟡 收不掉：宿主不让收 ⇒ 一直看得见，直接调就行（走代理是多余的）。
          if (item.status === 'unrestrictable') lines.push('  （宿主不让收：一直看得见，直接调用即可）');
        }
        if (tools.length === 0 && lines.length === 0) lines.push('没找到相关工具。');
      } else {
        for (const group of groups) {
          if (!group || typeof group.package !== 'string') continue;
          const names = Array.isArray(group.names) ? group.names : [];
          const count = Number.isFinite(group.count) ? group.count : names.length;
          const more = count > names.length ? ' …' : '';
          lines.push(`${group.package}（${count} 个）：${names.join('、')}${more}`);
        }
        if (typeof result.note === 'string' && result.note) lines.push(result.note);
      }
      return [{ type: 'text', text: lines.join('\n') }];
    },
    async execute(args = {}, exec) {
      try {
        const keyword = typeof args?.keyword === 'string' ? args.keyword.trim() : '';
        const pkgFilter = typeof args?.package === 'string' ? args.package.trim() : '';
        const rawLimit = Number(args?.limit);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(50, Math.floor(rawLimit)) : 20;

        // ★ 清单只有**一个**来源：宿主工具注册表。
        //   （原来还有「会话状态里缓存的组装清单」这个来源 —— 那条组装路已删、
        //    那个字段已无写者 ⇒ 2026-12 连字段带读取一起删掉。）
        // ★ 三态（🟢 常驻 / 🔵 已收起 / 🟡 收不掉）—— **清单与代理同一个数据源**：
        //   这一跳的状态直接取自 computeToolStates（它和代理闸门用的是同一份判定）。
        //   ★ 状态只问宿主（方案铁律 3）：**现算**，不读任何落盘快照
        //   （runtime.diagnose.protectBreakdown.collectible 那份落盘快照已不再当判定数据源）。
        const states = toolStatesForAgent(runtime, exec?.agent);
        // ★★ 池子必须带上「本会话被收起的工具」：它们不能直接调，但能经
        //   tool_visibility_invoke 调；老口径把它们全滤掉了 ⇒ 模型永远找不到它们的名字。
        //   （🔵 那一份直接取自上面现算的三态 —— 不再从落盘快照里捞。）
        const hiddenNames = states?.hidden instanceof Set ? states.hidden : new Set();
        const catalog = await fallbackCatalog(ctx, exec?.agent, hiddenNames);
        if (catalog.length === 0) {
          return pruneNulls({
            ok: false,
            mode: keyword ? 'detail' : 'overview',
            keyword,
            package: pkgFilter,
            total: 0,
            matched: 0,
            groups: [],
            tools: [],
            note: '取不到工具清单（本次还没组装过系统提示，宿主也没给出 schemas()）：等模型跑一轮后再查一次。',
          });
        }

        // 算不出来（没有会话视图）⇒ 退回老口径（按 hiddenNames 猜）。
        const statusOf = (name) => {
          if (!states) return hiddenNames.has(name) ? 'hidden' : 'resident';
          if (states.hidden?.has(name)) return 'hidden';
          if (states.unrestrictable?.has(name)) return 'unrestrictable';
          if (states.resident?.has(name)) return 'resident';
          return 'unknown';
        };
        // 逐条准备：名字、描述、归属包（归属算不出来就留空 —— 不猜）。
        const rows = [];
        for (const entry of catalog) {
          if (!entry || typeof entry.name !== 'string' || !entry.name) continue;
          let owner = null;
          try { owner = packageOf(entry.name); } catch { owner = null; }
          const status = statusOf(entry.name);
          rows.push({
            name: entry.name,
            description: typeof entry.description === 'string' ? entry.description : '',
            parameters: entry.parameters ?? null,
            package: typeof owner === 'string' ? owner : '',
            // ★ 包中文名已没有来源（describePackage 2026-12-09 起不再给 zh）⇒ 留空，不猜。
            packageZh: '',
            // ★ 当前被收起？（不是明面工具，但经 tool_visibility_invoke 能调）
            hidden: status === 'hidden',
            // ★ 三态标识（方案 2026-12-06）：
            //    resident       = 🟢 常驻（一直看得见，直接调）
            //    hidden         = 🔵 已收起（看不见，走代理能调）
            //    unrestrictable = 🟡 收不掉（宿主不让收，一直看得见，直接调）
            status,
          });
        }

        // package 过滤：包名**包含**它 / 包中文名包含它 / 工具名以它开头
        //   （原来只认包名全等 ⇒ package="cua" 命中 0 个工具）。
        const pool = filterPoolByPackage(rows, pkgFilter);

        if (!keyword) {
          // ── A. 概览：第一组「已收起」（列全名），后面是明面工具按包分组 ──
          const overview = buildOverviewGroups(pool, limit);
          const hiddenGroups = overview.allGroups - overview.groups.length;
          // ★★ 2026-12-12（t21）：三态数字**只读** computeVisibleSets 那一次计算的结果。
          //   改动前这里是按 row.status 再数一遍 —— 那就是第三份数字的来源：
          //   它和 diagnose 里那两个数各算各的口径，同一时刻能数出三套不一样的值。
          //   ★ 有 package 过滤时是**子集**，只能按过滤后的行数（status 仍来自同一份 states）。
          const canonical = visibilityCounts(states);
          const counts = (canonical && !pkgFilter)
            ? { total: canonical.total, resident: canonical.resident, hidden: canonical.hidden, unrestrictable: canonical.unrestrictable }
            : (() => {
              const subset = { total: pool.length, resident: 0, hidden: 0, unrestrictable: 0 };
              for (const row of pool) {
                if (row.status === 'hidden') subset.hidden += 1;
                else if (row.status === 'unrestrictable') subset.unrestrictable += 1;
                else subset.resident += 1;
              }
              return subset;
            })();
          const notes = [`共 ${counts.total} 个工具，分在 ${overview.allGroups} 组里。`];
          notes.push(`三态：🟢 常驻 ${counts.resident} 个、🔵 已收起 ${counts.hidden} 个、🟡 收不掉 ${counts.unrestrictable} 个（宿主不让收，一直看得见）。`);
          if (overview.prefixGroups > 0) notes.push('标 ＊ 的是按工具名前缀归的（宿主没报出包归属），不是真的插件包。');
          if (overview.hiddenCount > 0) notes.push(`其中 ${overview.hiddenCount} 个当前被收起（不在你的工具清单里），名字列在第一组，用 tool_visibility_invoke <工具名> 直接调。`);
          if (hiddenGroups > 0) notes.push(`还有 ${hiddenGroups} 组没显示（用 package 参数单独看，或调大 limit）。`);
          notes.push('加 keyword 参数可以只看相关的，例如 keyword=截图（中文英文都行）');
          return pruneNulls({
            ok: true,
            mode: 'overview',
            keyword: '',
            package: pkgFilter,
            total: counts.total,
            matched: 0,
            groups: overview.groups,
            tools: [],
            note: notes.join(' '),
          });
        }

        // ── B. 明细：命中 + 逐条用途（**查不到就退回概览**，见 buildListDetail）──
        const detail = buildListDetail(pool, keyword, limit);
        return pruneNulls({
          ok: true,
          mode: detail.mode,
          keyword,
          package: pkgFilter,
          total: pool.length,
          matched: detail.hits.length,
          groups: detail.fallback ? detail.fallback.groups : [],
          tools: detail.fallback ? [] : detail.tools,
          note: detail.note,
        });
      } catch (error) {
        runtime.log.warn(`dsh-tool-visibility: tool_visibility_list 失败（已忽略）：${String(error)}`);
        return pruneNulls({
          ok: false,
          mode: 'overview',
          keyword: typeof args?.keyword === 'string' ? args.keyword : '',
          package: typeof args?.package === 'string' ? args.package : '',
          total: 0,
          matched: 0,
          groups: [],
          tools: [],
          note: `列出失败：${String(error)}`,
        });
      }
    },
  });
}
/**
 * tool_visibility_invoke —— **按名字代理执行**一个当前不在可见清单里的工具。
 *
 * ★ 照抄 rpgeeganage/lazy-tool 的 `invoke_proxy_tool`：代理转发。
 *   工具**不出现在模型工具表里也能被执行** —— 所以「被收起的工具能不能再
 *   出现」这个问题根本不需要回答。这是「藏起来还能用」的唯一硬证据。
 *
 * 执行路径走宿主自己的 `ctx.tools.execute(...)`（完整的 pre-policy / guards /
 * around-dispatch 管线），**不自己调工具实现** —— 自己调会绕过守卫与审批。
 * @param {any} ctx
 * @param {object} runtime
 */
/**
 * tool_visibility_invoke 返回值里**不许动**的键：下游工具的真实返回（原样透传）。
 *
 * ★ 为什么它们是「例外」（读宿主 dsh-tools 的 json-schema.ts 得到的规则）：
 *   · `value` —— 下游的结构化结果。**我们的 output schema 对它没有声明 type**，
 *     宿主对「无类型属性」只要求「是合法 JSON」⇒ null 合法。
 *     而且它在 required 里 —— 把它删掉反而会让宿主报 missing required property。
 *   · `content` —— 下游的内容块。块内部的字段同样不受我们的 schema 约束。
 *   ⇒ 这两个键原封不动地透传（动它们就是在篡改下游的数据）；
 *     剩下 ok / tool / isError / text / error / note 都是**我们自己造的**，
 *     schema 里都声明了类型 ⇒ 那里的 null 会被宿主判废 ⇒ 必须过 pruneNulls。
 */
const INVOKE_PASSTHROUGH_KEYS = ['value', 'content'];

/* ═══════════════ 代理闸门的「看得见吗」判据（模块级槽位）═══════════════════
 *
 * ★ 为什么判据写成「只吃工具名的纯函数」：
 *   闸门要回答的是「这个工具**现在看得见**吗」—— 这个答案**随配置变**，
 *   所以判据必须能在**运行时**求值。把它包成一个「只吃工具名」的纯函数，
 *   判据本身（`isToolVisibleToProxy(name)`）就能被单独读懂、被单独测。
 *
 * ★ 数据源**只有一处**：visibleToolNamesForAgent() → computeVisibleSets()
 *   （与收窄层 computeDenyList **同一份算法**）⇒ 不会出现两套「可见」互相打架。
 *   槽位在**每次代理调用前**刷新成「这一跳」的可见集（多代理各算各的，不串味）。
 *
 * ★ 为什么用模块级槽位（跟 setRuntimeOwnership 一个道理）：
 *   判据要能被自检（scripts/verify-lock-scope.mjs）单独读懂 ⇒ 不能是「先算一遍
 *   再判断」的临时变量；槽位让判据保持成一个**可导出的纯函数**。
 */
let proxyVisibleToolNames = null;

/**
 * 把这一跳的可见集写进槽位（闸门每次判定前调一次）。
 * ★ 导出是为了自检能**直接驱动判据**（scripts/verify-proxy-gate-freshness.mjs 要复现
 *   「拿过期可见集去判」那条死锁路径）；接线点：applyRestrict / 每次代理调用前。
 * @param {Set<string>|null} names
 */
export function setProxyVisibleToolNames(names) {
  proxyVisibleToolNames = names instanceof Set ? names : null;
}

/**
 * 这个工具**现在看得见**吗？（代理闸门唯一的判据）
 *
 * ★ 算不出来（槽位没填）时返回 false = **不拦** ⇒ 宁可放过，也不堵死「藏起来的还能调」。
 * @param {string} toolName
 * @returns {boolean}
 */
export function isToolVisibleToProxy(toolName) {
  if (typeof toolName !== 'string' || toolName === '') return false;
  // ① 这一跳的可见集（权威）：算出来了就用它。
  if (proxyVisibleToolNames instanceof Set) return proxyVisibleToolNames.has(toolName);
  // ② 算不出来（会话 ctx 上没有 tools.view / 这一跳还没收窄过）：退到「结构上收不掉」那条 ——
  //    那些工具**永远看得见** ⇒ 它们走代理也该被拦（原生调用才对）；
  //    其余的工具**看不见**（我们不知道）⇒ 放行 ⇒ 宁可放过，也不堵死「藏起来的还能调」。
  return isNeverHidden(toolName);
}

/**
 * 这一跳（这个代理）的可见集 —— **纯计算，不写诊断**。
 *
 * ★★ 2026-12-07（task-26）：**同源** —— 这一跳已经算过（收窄层算的那份）就**直接读**，
 *   不重算。两处各算一次 ⇒ 两个「可见」未必是同一份 ⇒ 会出现
 *   「原生路径被 deny 挡住、代理又被闸门拒」这种**死路**。
 *   ★ 口径一个字没改：「看得见 ⇒ 必须原生调用，不许走代理」（用户拍板的设计）。
 *   ★★ 2026-12-12（死锁修复）：读缓存的**前提是输入没变**（readResidentView 内部比签名）——
 *     读不到/过期就现算。这样「判据」永远是**按当前工具表与当前配置**算出来的那一份。
 * @param {object} runtime
 * @param {any} agent
 * @returns {Set<string>|null} null = 算不出来（调用方按「不拦」处理）
 */
export function visibleToolNamesForAgent(runtime, agent) {
  const scopeCtx = agent?.ctx;
  if (!scopeCtx?.tools) return null;
  // ★ 读**收窄层算的那一份**（同一个 runtime、同一个会话作用域）⇒ 闸门与收窄永远一致。
  const cached = readResidentView(runtime, agent);
  if (cached && cached.visible instanceof Set) return cached.visible;
  const computed = computeVisibleSets(runtime, scopeCtx, agent);
  if (computed.error || !(computed.visible instanceof Set)) return null;
  return computed.visible;
}

/**
 * 形状诊断的取证：**arguments 底下有没有嵌套的 tool 字段**，以及**真正想调的那个名字**。
 *
 * ★ 为什么往下挖三层：真机那份事故记录里，目标被埋了两层
 *   （`arguments.arguments.tool`）—— 只看第一层会「没看见」那个字段。
 * ★ 挖不到就返回空字符串，**不猜**（宁可少说一句，也不要说错）。
 *
 * @param {object} callArgs 已解析的 arguments
 * @param {string} outerName 外层 `tool` 字段填的名字（用来识别「自指」）
 * @returns {{found: boolean, target: string}}
 */
function inspectNestedTool(callArgs, outerName) {
  let current = callArgs;
  let found = false;
  let target = '';
  for (let depth = 0; depth < 3; depth += 1) {
    const toolName = typeof current?.tool === 'string' ? current.tool.trim() : '';
    if (toolName) {
      found = true;
      if (!target && toolName !== outerName) target = toolName;
      if (target) return { found: true, target };
    }
    const nested = current?.arguments;
    let parsed = null;
    if (typeof nested === 'string') {
      try { parsed = JSON.parse(nested); } catch { parsed = null; }
    } else if (nested && typeof nested === 'object') {
      parsed = nested;
    }
    if (!parsed || typeof parsed !== 'object') break;
    current = parsed;
  }
  return { found, target };
}

/**
 * **唯一**一处「arguments 类型判定」（外层入参与信封内层入参共用 —— §14：一处口径一种说法）。
 *
 * 规则：
 *   · 对象（非数组）⇒ 原样用；
 *   · 字符串 ⇒ 当 JSON 对象文本解析，**解析结果必须是对象**；
 *   · undefined / 空白字符串 ⇒ 视为「没有参数」= {}（合法）；
 *   · 其余（null / 数字 / 布尔 / 数组 / 字符串解析出非对象 / 非法 JSON）⇒ **明确报错**，
 *     绝不静默当空参继续跑（那会把失败推迟到下游、离真正原因很远）。
 *
 * @param {unknown} raw 原始 arguments
 * @param {string} where 出错文案里的位置（「arguments」/「信封内层的 arguments」）
 * @returns {{ok: true, value: object} | {ok: false, note: string}}
 */
function parseInvokeArguments(raw, where) {
  const label = where || 'arguments';
  if (raw === undefined) return { ok: true, value: {} };
  if (typeof raw === 'string') {
    if (raw.trim() === '') return { ok: true, value: {} };
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {
        ok: false,
        note: `${label} 是字符串但不是合法 JSON：写成 JSON 对象文本（例如 {"limit":5}），或直接传对象。`,
      };
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, value: parsed };
    const parsedKind = Array.isArray(parsed) ? '数组' : (parsed === null ? 'null' : typeof parsed);
    return {
      ok: false,
      note: `${label} 是字符串，但解析出来不是对象（收到 ${parsedKind}）：必须是 JSON **对象**文本（例如 {"limit":5}）。`,
    };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { ok: true, value: raw };
  const kind = Array.isArray(raw) ? '数组' : (raw === null ? 'null' : typeof raw);
  return {
    ok: false,
    note: `${label} 的类型不对（收到 ${kind}）：必须是**参数对象**，或**JSON 对象文本**（例如 {"limit":5} 或它的字符串形式）。`,
  };
}

function makeMetaInvokeTool(ctx, runtime) {
  return withOutputShape({
    name: 'tool_visibility_invoke',
    description: [
      '按名字执行一个当前看不见的工具（代理调用）。',
      '什么时候用：tool_visibility_list 给了工具名和参数说明之后，用它把活干掉。',
      '怎么填：tool 写工具的准确名字；arguments 写该工具的参数对象（对象或 JSON 字符串都可；按 tool_visibility_list 给的参数说明填）。例：{"limit":5}',
      '为什么能调看不见的工具：它是代理转发 —— 工具不需要回到工具表也能被执行。',
      '注意：调用会真的产生副作用（写文件、跑命令等），参数要照 schema 填。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tool: { type: 'string', description: '要执行的工具的准确名字' },
        // ★ P0（2026-12-13 真机）：宿主重启后，基座会把**整条调用记录**当入参递进来
        //   （args.tool = 外层工具名、args.arguments = 调用方原始入参）⇒ 这里不再把
        //   `arguments` 钉死成 string；对象与 JSON 字符串都收，多包一层由 execute 解信封。
        arguments: { description: '该工具的参数对象（对象或 JSON 字符串都可；没有参数就省略）。例：{"limit":5}' },
      },
      required: ['tool'],
    },
    output: {
      type: 'object',
      description: '被代理工具的真实执行结果',
      properties: {
        ok: { type: 'boolean', description: '代理调用本身是否跑成了（工具执行过）' },
        tool: { type: 'string', description: '被执行的工具名' },
        isError: { type: 'boolean', description: '被代理工具自己报的错' },
        content: { type: 'array', items: { type: 'object' }, description: '被代理工具返回的内容块（原样透传）' },
        value: { description: '被代理工具返回的值（原样透传，结构化结果在这里）' },
        text: { type: 'string', description: '被代理工具返回的文本（内容块里的文本；没有文本块时是 value 的序列化）' },
        error: { type: 'string', description: '被代理工具自己报的错的**原文**（没报错时是空字符串）' },
        note: { type: 'string', description: '一句话说明' },
      },
      required: ['ok', 'tool', 'isError', 'content', 'value', 'text', 'error', 'note'],
    },
    render: (_args, value) => {
      const result = value ?? {};
      const lines = [];
      if (typeof result.note === 'string' && result.note) lines.push(result.note);
      // ★ 下游的**真实内容**必须在最前面 —— 不能只剩一句「已执行完成」。
      //   text 里已经装了内容块的文本（或 value 的序列化），这里直接透传。
      const pick = (candidate) => {
        if (candidate === null || candidate === undefined) return '';
        if (typeof candidate === 'string') return candidate;
        try {
          return JSON.stringify(candidate, null, 2);
        } catch {
          return String(candidate);
        }
      };
      const text = typeof result.text === 'string' ? result.text : '';
      let body = text.trim() ? text : '';
      // ★ 抄参考实现（lazy-tool 的 invoke_proxy_tool / Dify 的 MCP 代理）的做法：
      //   **整块透传上游结果**，而不是只挑文本。三层兜底，哪层有东西就输出哪层：
      //     ① text（内容块文本，或 value 的序列化）
      //     ② value 的结构化 JSON（工具只回结构化数据时，数据就在这里）
      //     ③ content 原始块的 JSON（连 value 都没有时的最后一道）
      if (!body) body = pick(result.value);
      if (!body && Array.isArray(result.content) && result.content.length > 0) body = pick(result.content);
      if (body) lines.push(body);
      const error = typeof result.error === 'string' ? result.error : '';
      if (error.trim()) lines.push(`下游错误原文：${error}`);
      if (lines.length === 0) lines.push(`工具：${result.tool ?? ''}（下游没有返回内容）`);
      return [{ type: 'text', text: lines.join('\n') }];
    },
    async execute(args = {}, exec) {
      // ★★ 2026-12-06（本单「清残留」）：这里原来有 `const state = stateOf(exec?.agent);`
      //   —— 那个会话状态里的 `invokeCalls` / `invokeOkCalls` / `lastInvoke`
      //   **只写不读**（真读数在 runtime.diagnose 里，落进 runtime.json）⇒ 字段带读取一起删，
      //   这行绑定也成了死代码，一并删掉。
      let name = typeof args?.tool === 'string' ? args.tool.trim() : '';
      // ★★ arguments 可能是 JSON 字符串（宿主不会改型字符串）或直接是对象（老调用方 / 宿主已解析）。
      //   两种都收：字符串 parse 出来类型完整，对象直接用。
      let callArgs = {};
      const rawArgs = args?.arguments;
      // ★★ 2026-12-13（t40 / R32-5）：**参数类型不对就明说，不许静默当空参**。
      //   schema 不再钉死 string ⇒ 宿主按「任意 lossless JSON」放行，数组 / 数字 / null 都能进来；
      //   以前这些值一律被当成 {} 静默丢掉（下游收到空参、报错离真正原因很远）。
      //   ⇒ 非「对象」且非「JSON 字符串」的 arguments，当场回一条说清原因的错误。
      // ★★ 2026-12-13（t42 / R41-1）：**外层与内层共用同一个类型判定**（parseInvokeArguments）。
      //   以前这里是内联的一串 if，内层又另写一套（null 被当无参继续跑）⇒ 两处口径不一致（§14）。
      const outerArgsSpec = parseInvokeArguments(rawArgs, 'arguments');
      if (!outerArgsSpec.ok) {
        return pruneNulls({
          ok: false,
          tool: name,
          isError: false,
          content: [],
          value: null,
          text: '',
          error: '',
          note: outerArgsSpec.note,
        }, INVOKE_PASSTHROUGH_KEYS);
      }
      callArgs = outerArgsSpec.value;
      // ★★★ P0（2026-12-13 真机）：**解信封**。宿主重启后会出现“入参被多包一层”：
      //   args = { tool: 'tool_visibility_invoke', arguments: { tool: '<真正目标>', arguments: {...} } }
      //   —— 也就是把**整条调用记录**递了进来。旧代码看到 args.tool 是外层工具名、
      //   callArgs 里又有一个 tool 字段 ⇒ 判成“调用方填错形状”并拒绝，实际是宿主形状变化。
      //   这里能拆开就拆开（带 diagnose 记录），拆不开才走原来的“形状不对”提示。
      // ★★ 2026-12-13（t40 / R32-2）：**判据收紧** —— 以前是 OWN_TOOL_NAMES.has(name)，
      //   而那个集合同时含 tool_visibility_list ⇒ 「给清单工具传一个 tool 字段」也会被当成信封、
      //   进而**代理执行内层工具**（能力越权形状：清单工具本该只列清单，不该去执行别的工具）。
      //   ⇒ 只有**代理工具自己**（tool_visibility_invoke）才是信封的外层；
      //     且**内层不许是本插件的元工具**（元工具恒可见，必须原生调用，走代理是多余的）。
      const ENVELOPE_OUTER_TOOL = 'tool_visibility_invoke';
      const ENVELOPE_MAX_DEPTH = 3;
      let envelopeUnwrapped = false;
      let envelopeDepth = 0;
      let envelopeStoppedAt = '';
      // ★★ 2026-12-13（t39）：**循环剥离**（最多 3 层）—— 从「只拆一层」升级。
      //   真机形状：宿主会把**整条调用记录**塞进 arguments，于是出现「内层 tool === 外层代理名」
      //   的自指形状；旧代码带 `tool !== name` 守卫 ⇒ 这种形状被当成「形状不对」拒掉。
      //
      //   三条终止条件（都写死在这里，不靠猜）：
      //     ① 对象里**同时**有字符串 `tool` 与 `arguments` 键 ⇒ 才可能是信封；
      //        只有 tool 没有 arguments ⇒ **一律不拆**（那是目标工具自己的参数里恰好叫 tool）。
      //     ② 每层必须有**进展**（换成了不同对象）⇒ 否则停（防自指原地打转）。
      //     ③ 最多 3 层。
      //   ★ 安全点：剥到**非代理名**就停 —— 这样「真目标的参数里恰好又有 tool+arguments」
      //     不会被误当第三层继续剥（那会把合法参数吃掉）。
      //   ★ 不自证「这个名字是不是已知工具」：代理的全部意义就是调**当前看不见**的工具，
      //     拿已知集合当判据会把合法目标误拒；真错的判据只有一条 —— 剥完还停在代理名。
      if (name === ENVELOPE_OUTER_TOOL) {
        // ★★★ 2026-12-13（t48）：**轮次与层数分开数**。
        //   `round` 只回答「循环跑了几轮」（3 层上限用）；`envelopeDepth` 回答「**实际剥掉几层**」——
        //   在剥掉的那一刻 +1，**在 break 之前**。
        //   以前把自增写在 for 的更新表达式里，「剥到真目标就 break」会跳过那次自增 ⇒
        //   记出来的 depth 恒少 1（web 真机 depth=0 其实剥了 1 层；桌面 depth=1 其实剥了 2 层）。
        for (let round = 0; round < ENVELOPE_MAX_DEPTH; round += 1) {
          if (!callArgs || typeof callArgs !== 'object' || Array.isArray(callArgs)) {
            envelopeStoppedAt = envelopeStoppedAt || 'not-object';
            break;
          }
          const innerTool = typeof callArgs.tool === 'string' ? callArgs.tool.trim() : '';
          if (!innerTool) {
            envelopeStoppedAt = envelopeStoppedAt || 'no-tool';
            break;
          }
          // ★★★ 2026-12-13（t46 / R43-1）：**只有自指时才按 no-arguments 拒绝**。
          //   0.3.0 宿主会把整条调用记录包一层，而模型按 schema（required 只有 tool）
          //   **省略 arguments** ⇒ 内层就是 { tool: '<目标>' }；以前这里一律 break，
          //   于是真机最常见的形状被拒成「形状不对」，而 tool 字段明明填得对（t39 引入的真机回归）。
          //   现在：**非自指 + 没有 arguments = 目标无参数 = 合法空参**，继续解封执行；
          //   只有「内层 tool 仍是代理名自己」才拒（那才是剥了也没进展的原地踏步）。
          const hasInnerArgs = Object.prototype.hasOwnProperty.call(callArgs, 'arguments');
          if (!hasInnerArgs && innerTool === name) {
            envelopeStoppedAt = 'no-arguments';
            break;
          }
          // ★★ 2026-12-13（t42 / R41-1）：**内层用同一套类型判定**（同一个 parseInvokeArguments）。
          //   以前内层是另一套：null 被当「无参」继续跑（下游收到 {}）、数字/数组只是 break，
          //   ⇒ 与外层口径不一致（§14），而且「静默当空参」正是 t40 治过的那类问题。
          const innerSpec = parseInvokeArguments(callArgs.arguments, '信封内层的 arguments');
          if (!innerSpec.ok) {
            return pruneNulls({
              ok: false,
              tool: innerTool,
              isError: false,
              content: [],
              value: null,
              text: '',
              error: '',
              note: innerSpec.note,
            }, INVOKE_PASSTHROUGH_KEYS);
          }
          const innerArgs = innerSpec.value;
          // ② 每层必须有进展：换成了不同对象（自指但参数换了 ⇒ 也算进展）。
          if (innerTool === name && innerArgs === callArgs) {
            envelopeStoppedAt = 'no-progress';
            break;
          }
          name = innerTool;
          callArgs = innerArgs;
          envelopeUnwrapped = true;
          envelopeDepth += 1; // ★ 剥掉一层就记一层（必须在下面的 break **之前**）
          if (name !== ENVELOPE_OUTER_TOOL) {
            envelopeStoppedAt = ''; // 剥到真目标：正常收尾
            break;
          }
        }
        if (!envelopeStoppedAt && name === ENVELOPE_OUTER_TOOL && envelopeDepth >= ENVELOPE_MAX_DEPTH) {
          envelopeStoppedAt = 'depth-limit';
        }
        if (envelopeUnwrapped) {
          try {
            // ★ 初值在开机字面量里（t31）⇒ 直接累加；不再 `|| 0` 静默默认。
            runtime.diagnose.invokeEnvelopeUnwrapped += 1;
            // ★★ 2026-12-13（t39）：除了 outer/inner，还记**为什么停**（排查「为什么没拆」不用猜）。
            //   depth   = **实剥层数**：1 = 剥了 1 层信封；0 = 一层都没剥成（首轮就停）。
            //   ★ 两端数字会不同（桌面 2 / web 1）：宿主递进来的嵌套层数本来就不同，
            //     不是 bug —— 同一层数下两端必须一致（夹具 ⑪.14 钉住「层数 → depth」映射）。
            //   stoppedAt ∈ { ''=正常剥到真目标, 'no-arguments'=只有 tool 没有 arguments 所以不拆,
            //               'no-progress'=剥了但对象没变（防打转）,
//               （`unparsable` 已移除：t42 起内层 arguments 解不出对象会**直接报错**，不再走这个分支）
            //               'depth-limit'=满 3 层仍停在代理名, 'not-object'/'no-tool'=压根不像信封 }
            runtime.diagnose.lastInvokeEnvelope = {
              at: new Date().toISOString(),
              outer: args?.tool ?? '',
              inner: name,
              depth: envelopeDepth,
              stoppedAt: envelopeStoppedAt,
            };
          } catch { /* 诊断写不进去不影响执行 */ }
        }
      }
      if (!name) {
        return pruneNulls({
          ok: false,
          tool: '',
          isError: false,
          content: [],
          value: null,
          text: '',
          error: '',
          note: 'tool 是空的：写工具的准确名字。',
        }, INVOKE_PASSTHROUGH_KEYS);
      }
      // ★★ 2026-12-06（本单「清残留」）：这里原来有一行会话状态计数（只写不读）⇒ 已删。
      //   ★★★ 代理闸门：**看得见的工具必须原生调用**（2026-12-06，用户拍板的新口径）—— ★★★
      //   用户原话：「没藏起来的直接调用（这个我觉得门卫可以拦），藏起来的都要用
      //   tool_visibility_invoke 调用，否则也用不了啊，就这一个逻辑不是吗？跟什么宿主基础能力
      //   没关系，一句话：**勾选了显示什么工具就什么工具直接用啊**」
      //   ⇒ 判据**只有一条**：这个工具**现在看得见**吗？
      //     · **看得见**（勾选着 / 锁着的 / 本插件自己的元工具）⇒ **当场拒绝**，让它原生调用；
      //     · **看不见**（被收起了）⇒ **放行** —— 代理是它唯一的通路，拦了就真的用不了。
      //   ★ **不再用任何名字名单当判据**（原先是 isHostBaseToolName：只认 ask_user_question
      //     那份显式名单 ⇒「看得见的 edit/write 走代理」这条根本没人管）。
      //   ★ 「看得见」这份口径**只有一处算**：computeVisibleSets（收窄层与闸门共用同一份算法）。
      //   ★ 为什么看得见的工具走代理是错的（不是「不方便」，是「会坏」）：
      //     代理调用**不产生**宿主会话事件里 name=<tool> 的 tool/call
      //     ⇒ 下游插件（例如 dsh-secret-vault）靠那条事件核验「用户真的点了同意」
      //     ⇒ 代理调用 ⇒ 永远 not-approved ⇒ 卡片点了「批准执行」、什么都没发生、
      //       然后报「没人批准」（真实事故，症状离原因极远）。
      //   ★ 所以这里**当场拒绝**并说清原因，**不静默执行**：
      //     静默执行会把失败推迟到几十秒后才由保险库报出来，更难查。
      //
      // ── 第一步：**形状诊断**（**优先于**可见性判定）──────────────────────────
      //   P1 事故有**一半责任在调用方**：外层 `tool` 字段填了**外层工具自己的名字**，
      //   真正的目标被埋在 `arguments` 里 ⇒ 闸门看到的是自指的名字，
      //   报错文案永远不会说出真正的原因（症状离原因极远，最难查的那种）。
      //   ⇒ 形状不对时**先说形状**，别让「看得见 ⇒ 不能走代理」那条盖住真正的原因。
      //   ★ 只对**本插件自己的元工具**查形状（那正是「外层工具名」能出现的场合）。
      const nestedTool = inspectNestedTool(callArgs, name);
      // ★★ 2026-12-13（t46）：**解过封也算形状不对的证据**。
      //   代理永远不该被用来调本插件自己的元工具（它们恒可见，必须原生调用）；
      //   真机事故形状「外层 tool 填了自己、真目标埋在 arguments 里」解出来正好停在元工具上，
      //   若只看 nestedTool 就会掉进「看得见 ⇒ 必须原生调用」那条普通拒绝文案，
      //   真正的原因（调用形状/用法错了）被盖住。⇒ 只要解过封且落点是元工具，就按形状诊断说。
      const shapeBroken = OWN_TOOL_NAMES.has(name) && (nestedTool.found || envelopeUnwrapped);

      // ── 第二步：**可见性判定**（唯一的判据）──────────────────────────────────
      //   ★ 判据的数据源：**这一跳**的可见集（现算，与收窄层同一套口径）。
      setProxyVisibleToolNames(visibleToolNamesForAgent(runtime, exec?.agent));
      //
      // ★★ 2026-12-06（本次）：判据**收敛成一条** —— 原来那条「主代理隐藏」的额外放行条件
      //   （四个条件拼出来的那个逃生口）**整条删掉**。
      //   ★ 为什么能删：「主代理隐藏」的那批名字（edit / write）在只读开关打开时
      //   **已经不在「可见」集合里了**（computeVisibleSets 里从「可见」里删掉了）
      //   ⇒ 「看得见吗」这个判据**自己**就答对了，不需要第二条放行条件。
      //   ★ 删之前那个状态是**死路**：deny 名单里有它（原生调不到），
      //     可「看得见吗」答的是「看得见」（闸门要拦）⇒ 原生调不到、代理又被拒。
      //     两边口径不一致才需要那条额外条件兜着；现在口径一致了 ⇒ 一条就够。
      if (isToolVisibleToProxy(name)) {
        // ★ 形状不对 ⇒ **先说形状**（比「看得见」更早一步说清真正的原因）。
        //   ★ 元工具永远看得见 ⇒ 走到这一支就一定会进来 ⇒ 形状问题不会被漏掉。
        const detail = shapeBroken
          ? '你把外层工具名填进了 `tool` 字段，真正的目标被埋在 `arguments` 里了。'
            + '正确写法：{"tool": "<目标工具名>", "arguments": {...}}'
            + ' —— `tool` 字段要填**你要调的那个工具**的名字，不是 `tool_visibility_invoke` 自己。'
            // ★★ 2026-12-13（t46）：目标名有两个来源 —— 没解封时看 nestedTool.target；
            //   解过封时**落点就是**真正想调的那个工具（envelopeUnwrapped && 停在元工具上）。
            + ((nestedTool.target || (envelopeUnwrapped ? name : ''))
              ? `（你在 arguments 里写的目标是「${nestedTool.target || name}」。）` : '')
          : `「${name}」现在看得见（在工具表里），必须原生调用，不能走代理。`
            + '看得见的工具直接调用就行 —— 走代理是多余的；'
            + '而且代理调用不会在宿主会话里留下 tool/call 记录，'
            + '别的功能靠那条记录核验「用户真的点了同意」——走代理会被判定成「没批准」。'
            + '只有**当前看不见（被收起）**的工具才需要走代理。';
        const note = shapeBroken
          ? '已拒绝：代理调用的形状不对 —— `tool` 字段要填你要调的那个工具的名字，不是外层工具自己。'
          : `已拒绝：「${name}」现在看得见，必须原生调用（不能走代理）。`;
        runtime.log.warn(shapeBroken
          ? `dsh-tool-visibility: 代理调用的形状不对（tool 字段填了外层工具名，目标埋在 arguments 里）：${nestedTool.target || name}`
          : `dsh-tool-visibility: 拒绝代理调用看得见的工具「${name}」（必须原生调用）`);
        // ★ 标记串沿用 'locked-tool'：**它只是给人看的语义标签**
        //   （现在指的是「看得见所以不许走代理」）。
        //   ★ 并发那条守卫（scripts/verify-proxy-channel.mjs）认的是**属性名**
        //     ——「拒绝分支里有一个叫 rejected 的属性」—— **不认这个字符串的值**
        //     ⇒ 改这个值它照样绿（所以别再写成「按这个字面量定位」，那是失真的）。
        //   ★ 那个属性名不许改（守卫靠它定位那一支）。
        recordInvoke(runtime, { tool: name, ok: false, shape: { usedShape: -1, rejected: 'locked-tool' } });
        return pruneNulls({
          ok: false,
          tool: name,
          isError: true,
          content: [],
          value: null,
          text: detail,
          error: '',
          note,
        }, INVOKE_PASSTHROUGH_KEYS);
      }
      try {
        // ★ 三种调用形状依次试，谁**真的跑成了**用谁。
        //   形状 1：批量（宿主契约 ToolBatchInput；arguments 按契约给 JSON 字符串）
        //   形状 2：单次带 agent（老版宿主形状；arguments 给**对象**）
        //   形状 3：单次**不带 agent**（走全局视图）
        //   ★★ 2026-12-04 实测更正（下面那条「不带 agent 走全局视图 → 能跑」**已过期**）：
        //     宿主现在把本会话的 deny 名单**连不带 agent 的全局调用也一起挡**，
        //     三种形状全部拿到 unknown tool [UNKNOWN_TOOL]（真机复现）。
        //     ⇒ 换形状救不了，必须在调用那一下**临时解封**（liftRestrictionForInvoke），
        //       调完在 finally 里**立刻**重新收窄。
        //
        // ★★ 安全底线：**只有「工具根本没跑」的错误才允许换下一个形状**。
        //   工具自己报错（参数不对、权限拒绝、执行失败）时**立刻停手**，
        //   否则同一个有副作用的工具会被跑两遍（写两次文件、跑两次命令）。
        const signal = exec?.signal ?? new AbortController().signal;
        const agent = exec?.agent;
        const shapes = [
          // ★★ 形状顺序（2026-12-05 修「参数被字符串化」）：
          //   先试**传对象**的两种，**最后**才试传 JSON 字符串的批量形状。
          //   批量形状把 arguments 序列化成字符串 ⇒ 宿主拿到的每个值都是字符串
          //   ⇒ 数字/布尔/数组全被改型（实测 list_sessions limit=50 → string "50"）。
          //   它原来排第一、一调就成功，传对象的形状永远轮不到。
          () => ctx.tools.execute({
            name,
            arguments: callArgs,
            callId: randomUUID(),
            signal,
            ...(agent ? { agent } : {}),
          }),
          () => ctx.tools.execute({
            name,
            arguments: callArgs,
            callId: randomUUID(),
            signal,
          }),
          () => ctx.tools.execute({
            calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(callArgs) }],
            signal,
            ...(agent ? { agent } : {}),
          }),
        ];
        let first = null;
        let isError = true;
        let lastText = '';
        let usedShape = -1;
        // ★★ 临时解封（2026-12-04 修「被收窄的工具调不动」）：
        //   被收起的工具在本会话里读起来像不存在，**连不带 agent 的全局调用也一样**，
        //   ⇒ 三种形状全被挡（unknown tool [UNKNOWN_TOOL]）。
        //   调用的那一下把收窄**临时撤掉**，调完 finally 里**立刻**重新收窄。
        // ★ 诊断打点（task-22）：解封**之前**把「上一次收窄」的两条签名取出来 ——
        //   解封窗口里 restrictedAgents 已经被清空，那两条签名只能在这里取。
        const diagPrev = runtime?.restrictedAgents?.get?.(agent) ?? null;
        let diagInvokeSeq = 0;
        try {
          diagInvokeSeq = (runtime.diagnose.invokeAttemptSeq += 1);
        } catch { /* ignore：打点失败不许影响代理调用 */ }
        const unlock = liftRestrictionForInvoke(runtime, agent);
        try {
          for (let index = 0; index < shapes.length; index++) {
            let raw = null;
            // ★ 诊断打点（task-22）：**纯读取 + 写 diagnose**（不改判定、不改顺序、不加 await）。
            //   before = 这次尝试**之前**的现场（收窄条目在不在 / 配置指纹 / 工具表签名）。
            //   after  = 这次尝试**之后**的结果（抛错还是返回 / isError / 错误原文前 200 字）。
            const attempt = {
              at: new Date().toISOString(),
              invokeSeq: diagInvokeSeq,
              tool: name,
              shape: index,
              before: {
                restricted: !!runtime?.restrictedAgents?.has?.(agent),
                cfgSig: runtime?.configSig ?? null,
                tableSig: diagPrev?.sig ?? null,
                prevCfgSig: diagPrev?.cfgSig ?? null,
              },
              after: null,
            };
            pushDiagnoseEntry(runtime, 'lastInvokeAttempt', attempt, DIAG_ENTRY_LIMIT);
            try {
              raw = await shapes[index]();
            } catch (error) {
              // 抛错 = 这次调用**没跑成**（形状不对 / 宿主不认这个形状）→ 换下一个。
              lastText = String(error?.message ?? error);
              attempt.after = { threw: true, error: String(lastText).slice(0, 200) };
              continue;
            }
            const results = Array.isArray(raw?.results) ? raw.results : [];
            /**
             * ★★ 实测真机（runtime.json 的 lastInvoke.shape 读数）：
             *   批量形状 `ctx.tools.execute({calls:[...]})` 返回的每一项是
             *   `{ callId, result }` —— **真正的下游结果包在 result 里**。
             *   之前把外层当成结果本身，于是 content 恒为空、value 恒 undefined，
             *   模型永远只能看到一句「已执行完成」。数据一直在，错在少拆一层。
             */
            const unwrap = (item) => {
              if (!item || typeof item !== 'object') return item ?? null;
              const inner = item.result;
              if (inner && typeof inner === 'object'
                && (inner.content !== undefined || inner.value !== undefined || inner.isError !== undefined)) {
                return inner;
              }
              return item;
            };
            const candidate = unwrap(results[0] ?? (raw && raw.isError !== undefined ? raw : null));
            // ★ 诊断打点（task-22）：这次尝试的**结果**（是不是工具自己的错 / 错误原文前 200 字）。
            attempt.after = {
              threw: false,
              isError: candidate?.isError === true,
              error: String(candidate?.error?.message ?? '').slice(0, 200),
              keys: candidate && typeof candidate === 'object' ? Object.keys(candidate) : [],
            };
            if (candidate && candidate.isError !== true) {
              first = candidate;
              isError = false;
              usedShape = index;
              if (index === 2) {
                runtime.log.warn('dsh-tool-visibility: 「' + name + '」是用不带会话上下文的全局调用跑成的（带会话的两种形状没跑成）');
              }
              break;
            }
            first = candidate ?? first;
            lastText = JSON.stringify(candidate ?? raw ?? '').slice(0, 300);
            // 工具**自己**报错了 ⇒ 它跑过了 ⇒ 停手，把错误如实报出去，不许重跑。
            if (!isUnreachableToolError(candidate)) break;
          }
        } finally {
          // ★ 无论成功、失败、抛错，都必须**立刻**重新收窄 ——
          //   绝不能让会话停在「工具全放开」的状态
          //   （本仓真实事故：收窄没撤销 ⇒ write/edit/subagent 一起不见 ⇒ 会话当场废掉）。
          unlock.restore();
        }
        // ★★ 宿主内置工具直通（2026-12-05，task-22）：
        //   宿主内置工具（web_search / web_fetch）**不在 ctx.tools 的执行表里** ——
        //   清单能从 ctx.tools.schemas() 读到它们的名字，但 ctx.tools.execute() 找不到（unknown tool）。
        //   官方接口目录里它们是**独立服务 ctx.web**（search / fetch）⇒ 这里走那条路。
        //   只在三种调用形状**全都失败**之后才走；别的工具名不走这条路。
        //   参数：工具参数**原样**传过去；宿主报参数不对时把**宿主的原始报错**原样返回
        //   （不自己猜 schema、不自己改写）。
        if (isError) {
          // ★ web 不在静态 inject 里（写进去的话，宿主没装 web 服务时整个插件会加载失败）。
          //   用 cordis 的**运行时注入** ctx.inject([服务], 回调) 拿 —— 官方 dsh-mnemon 同款写法：
          //   宿主没装 web 服务时回调根本不会被调用 ⇒ 插件照常加载，直通只是不走。
          //   （2026-12-05 实测：静态 ctx.web 在没 inject 时是 getter 抛错，可选链和 try/catch 都拿不到）
          let webService = null;
          try {
            await new Promise((resolve) => {
              const dispose = ctx.inject(['web'], (innerCtx) => {
                webService = innerCtx?.web ?? null;
                resolve();
                return () => {};
              });
              // 宿主没这个服务时 inject 的回调不会被调用 ⇒ 立刻收口，不死等
              setTimeout(resolve, 0);
              void dispose;
            });
          } catch {
            webService = null;
          }
          let direct = null;
          if (name === 'web_search' && typeof webService?.search === 'function') {
            direct = () => {
              // 宿主要的请求形状（官方接口目录）：WebSearchRequest = { query, maxResults?, llmProvider? }
              //   工具自己的参数是 { queries: [...] } ⇒ 工具参数原样带着，另外补一个宿主认的 query。
              // ★ 多 query 扇出（2026-12-05，task-24）：照宿主自己的 web_search 工具那样 ——
              //   一个 query 直接调一次；多个 query 逐个并发调，再把 sources 合并去重（按 url）。
              const request = { ...callArgs };
              const queries = Array.isArray(request.queries)
                ? request.queries.filter((item) => typeof item === 'string' && item.trim() !== '')
                : [];
              if (typeof request.query === 'string') {
                // 调用方自己给了 query ⇒ 原样调一次（不猜、不改写）。
                return webService.search(request, signal);
              }
              if (queries.length === 0) {
                // 没有可用 query ⇒ 原样传过去，让宿主自己报参数错（不自己猜、不自己造）。
                return webService.search(request, signal);
              }
              if (queries.length === 1) {
                return webService.search({ ...request, query: queries[0] }, signal);
              }
              // 多个 query ⇒ 逐个并发调，合并 sources（按 url 去重、轮转合并 —— 和宿主一样）。
              return Promise.all(
                queries.map((query) => webService.search({ ...request, query }, signal)),
              ).then((results) => {
                const seen = new Set();
                const sources = [];
                let sourceRanks = 0;
                for (const result of results) {
                  const list = Array.isArray(result?.sources) ? result.sources : [];
                  sourceRanks = Math.max(sourceRanks, list.length);
                }
                for (let rank = 0; rank < sourceRanks; rank += 1) {
                  for (const result of results) {
                    const list = Array.isArray(result?.sources) ? result.sources : [];
                    const source = list[rank];
                    if (source && !seen.has(source.url)) {
                      seen.add(source.url);
                      sources.push(source);
                    }
                  }
                }
                // ★ 宿主返回的字段**原样保留**，只是 sources 换成了合并去重的那一份。
                const merged = { ...(results[0] ?? {}) };
                merged.sources = sources;
                const contents = results
                  .map((result, index) => {
                    const text = typeof result?.content === 'string' ? result.content : '';
                    if (text.length === 0) return '';
                    return `### ${queries[index]}\n\n${text}`;
                  })
                  .filter((item) => item.length > 0);
                if (contents.length > 0) {
                  merged.content = contents.join('\n\n');
                } else {
                  delete merged.content;
                }
                merged.truncated = results.some((result) => result?.truncated === true);
                return merged;
              });
            };
          } else if (name === 'web_fetch' && typeof webService?.fetch === 'function') {
            // 宿主要的请求形状：WebFetchRequest = { url } —— 与工具参数同名同形 ⇒ 原样传过去。
            direct = async () => {
              const raw = await webService.fetch({ ...callArgs }, signal);
              // ★ 输出截断（2026-12-05，task-24）：长网页整块进上下文会烧 token ⇒ 超上限就截断并标注。
              const maxChars = 30000;
              const body = raw && typeof raw === 'object' ? raw.body : null;
              const text = body && typeof body.content === 'string' ? body.content : '';
              if (text.length <= maxChars) return raw;
              // ★ 不写裸对象字面量 return（自检 verify-status-schema 的硬规矩：
              //   tool_visibility_invoke 的每个 return 都要能被判定为「过 pruneNulls」）。
              const truncatedResult = {
              ...raw,
              body: { ...body, content: `${text.slice(0, maxChars)}…（已截断，原文 ${text.length} 字符）` },
              truncated: true,
              };
              return truncatedResult;
            };
          }
          if (direct) {
            try {
              const raw = await direct();
              // ★ 返回结构跟现有三种形状**同一套**（content / value / text / error 那一套）。
              first = { isError: false, content: [], value: raw ?? null };
              isError = false;
              usedShape = 3; // 3 = 宿主内置工具直通（0 / 1 / 2 是那三种调用形状）
            } catch (error) {
              // ★ 宿主的**原始报错**原样返回，不自己猜 schema、不自己改写。
              const message = String(error?.message ?? error);
              lastText = message;
              first = { isError: true, content: [], value: null, error: message };
            }
          }
        }
        if (isError && usedShape < 0 && lastText) {
          runtime.log.warn('dsh-tool-visibility: 代理调用「' + name + '」没跑成（' + lastText + '）');
        }
        // ★★ 2026-12-06（本单「清残留」）：这里原来有一行会话状态计数（只写不读）⇒ 已删。
        const invokeShape = {
          usedShape,
          keys: first && typeof first === 'object' ? Object.keys(first) : [],
          contentLen: Array.isArray(first?.content) ? first.content.length : -1,
          valueType: first?.value === null ? 'null' : typeof first?.value,
        };
        // ★★ 2026-12-06（本单「清残留」）：这里原来往会话状态里写了一次「最近一次调用」
        //   （只写不读，真读数在下面的 recordInvoke → runtime.diagnose）⇒ 已删。
        // ★ 立刻落盘：排障时「分不清是没调用还是调用失败」就是记账没写出去造成的。
        recordInvoke(runtime, { tool: name, ok: !isError, shape: invokeShape });
        // ★ 把下游的**真实结果**透传出去（这是本工具存在的意义）。
        //   实测（dsh-tools 真实包）：execute 直接回结果本身（不是 {results:[...]}），
        //   形状是 { isError, content: [...], value, error? }。
        //   content 里是**文本块**；结构化数据在 value 里，而 content 可能**是空的**。
        //   ⇒ 文本要同时看 content 与 value，否则模型拿不到任何数据。
        // ★ 只保留**对象**内容块：我们的 output schema 声明 content 的 items 是 object，
        //   下游若塞了 null 进来，宿主会报 "value.content[0] must be an object" 把整个工具判废。
        const content = Array.isArray(first?.content)
          ? first.content.filter((item) => item && typeof item === 'object')
          : [];
        const value = first?.value ?? null;
        const text = extractDownstreamText(content, value);
        const error = isError ? extractDownstreamError(first) : '';
        return pruneNulls({
          ok: !isError,
          tool: name,
          isError,
          content,
          value,
          text,
          error,
          note: isError
            ? `「${name}」自己报了错：看 error（原文）与 content。`
            : `「${name}」已执行完成（代理调用），下面是它的真实返回。`,
        }, INVOKE_PASSTHROUGH_KEYS);
      } catch (error) {
        runtime.log.warn(`dsh-tool-visibility: tool_visibility_invoke 失败（已忽略）：${String(error)}`);
        // ★★ 2026-12-06（本单「清残留」）：这里原来往会话状态里写了一次「最近一次调用」
        //   （只写不读）⇒ 已删。失败这次**同样有真读数**：recordInvoke 记进 runtime.diagnose。
        return pruneNulls({
          ok: false,
          tool: name,
          isError: true,
          content: [],
          value: null,
          text: '',
          error: String(error?.message ?? error),
          note: `代理执行失败：${String(error)}`,
        }, INVOKE_PASSTHROUGH_KEYS);
      }
    },
  });
}

/**
 * 装上「运行时算出来的」工具归属（2026-12-01，task-49）。
 *
 * 为什么要有这一步：
 *   「某个工具属于哪个包」本来就有确定答案，就在磁盘上 —— 插件源码里写着
 *   `ctx.tools.register({ name: 'xxx' })`。以前靠人维护一张表，装个新插件、关个旧插件
 *   表就过期，而且**过期了没人知道**。现在改成运行时扫一遍。
 *
 * 三条硬要求：
 *   ① **绝不抛错** —— 算不出来就退回「纯静态表」，插件照常加载；
 *   ② **不进调用路径** —— 扫描要 1~2 秒，只在启动时算一次，之后只读；
 *   ③ **有缓存** —— 落到 <dataDir>/tool-ownership.json，指纹没变就不重扫。
 *
 * @param {{dataDir:string, log:{warn:(m:string)=>void, info?:(m:string)=>void}}} opts
 * @returns {object|null} 装好的归属结果；拿不到返回 null
 */
/**
 * 读磁盘上的归属缓存并装上（第 ③ 层）。
 * @param {{dataDir:string, log:object}} opts
 */
/**
 * 采「本插件自己 ctx.tools.schemas() 看到的那一份」工具名（第四路来源，task-76）。
 *
 * ★ 为什么必须有这一路（已实测）：
 *   宿主 dsh-tools 的 `schemas(scope?)` 里 scope 是「**看的人**」——
 *   不同插件拿到的**不是同一个集合**（dsh-autorestart 用无参 schemas() 采到 161 个，
 *   里面没有 ops_bash/ops_discover_tools/…，却有 cua_driver_native__*）。
 *   ⇒ 「全局视图」不是全量；只看它会把「只有某些插件看得到」的工具
 *     误判成「工具已删除」⇒ 跨重启丢归属 ⇒ 工具掉常驻。
 *
 * ★ 纪律：**拿不到就跳过这一路**，绝不把「读不到」当成「没有」。
 *   每一次调用都单独 try/catch；任何一次失败都只是少几个名字，不影响别的来源。
 *
 * @param {object} ctx 本插件的 ctx（用来解析 ctx.tools）
 * @returns {{names:Set<string>, count:number, available:boolean, errors:number}}
 */
function collectOwnToolNames(ctx) {
  const names = new Set();
  let errors = 0;
  let service = null;
  try { service = ctx && ctx.tools; } catch { service = null; }
  if (!service) {
    return { names, count: 0, available: false, errors: 0 };
  }
  // ★ 宿主工具表只问**适配层**：老线 view / 新线注册表（无参 getAll = 不限作用域的全量目录）。
  //   0.3.x 宿主已删掉 schemas ⇒ 这里不再调它；读不到就报错数，**不当作「没有这些工具」**。
  try {
    const view = hostViewOf(service, undefined);
    for (const name of view.known ?? []) {
      if (typeof name === 'string' && name) names.add(name);
    }
    if (view.error) errors += 1;
  } catch {
    errors += 1;
  }
  return { names, count: names.size, available: names.size > 0, errors };
}

/**
 * ★ 工具名单登记表：这一轮用的工具名**先问落盘的宿主工具表**。
 *
 * ★ 为什么要有这一层：
 *   「现在到底有哪些工具」这件事本来就有确定答案，就摆在两个文件里：
 *     ① 重启插件落的那份运行时名单（`<DSH_HOME>/storages/dsh-autorestart/plugin-watch.json`）
 *     ② 本插件上次采到的宿主工具表（`<dataDir>/tool-ownership.json` 的 hostToolNames）
 *   两路各有缺口，谁也不能单独用 ⇒ 取并集才是完整名单。
 *   以前这里只采第 ④ 路（本插件自己 `ctx.tools.schemas()` 看到的那一份），
 *   于是第 ② 路那一批（发布层的 ops_* 全在里面）拿不到归属。
 *
 * ★ 现在的事实（2026-12-04 task-102 之后，与代码一致）：
 *   第 ② 路由 **lib/tool-ownership.js 的 `readPersistedHostToolNames`** 读；
 *   那个独立的名单模块（479 行）里只有这一个函数在用、采集链整体不可达，**已整个删除**。
 *
 * ★ 三条纪律：
 *   ① **落盘表有数据就用它的 tools**；没有才退回老的 `ctx.tools.schemas()` 那路。
 *   ② **只多不少**：落盘的快照可能是**上一次**采的（旧的），
 *      所以现场那一路**永远也跑一次**并进并集 —— 宁可多几个名字，
 *      也不能少一个（少一个 `ops_bash` 就等于把这个工具收起来，用户再也调不到）。
 *   ③ **不许静默**：用的是哪一份（source）要写进诊断（boot.json / runtime.json）。
 */

/** 上一轮延迟采集到的工具名单（进程内缓存；同一进程里第二次问就不用再读盘）。 */
let registrySnapshot = null;

function installOwnerCache({ dataDir, log, ctx }) {
  let enabledPlugins = new Set();
  try {
    const located = locateProfileDir();
    if (located && located.nodeModules) {
      const installed = resolveInstalledPackages({ nodeModules: located.nodeModules });
      enabledPlugins = new Set(
        (installed.packages || []).filter((p) => p.enabled !== false).map((p) => p.name),
      );
    }
  } catch (error) {
    log.warn(`dsh-tool-visibility: 读启用插件名单失败（缓存失效判断会放宽）：${String(error)}`);
  }
  // ★ 名单 = 现场采 ∪ 归属表自带的宿主工具表。为什么必须两路都跑：
  //   ① 现场采（ctx.tools.schemas 那几路）拿不到**发布层**的工具，
  //      dsh-ops 的 ops_bash / ops_grep … 全在发布层 ⇒ 只看现场会漏掉它们，
  //      漏一个 ops_bash 就等于把这个工具收起来，用户再也调不到；
  //   ② 归属表（tool-ownership.json 的 hostToolNames）是**归属核对自己的产物**，
  //      不是第二份独立快照 —— 它记着「宿主上一轮有哪些工具」，正好补上发布层那批。
  //   ★ 已撤掉的：读 dsh-autorestart 的 plugin-watch.json（别人装我们时它不在场）、
  //      另写一份独立的名单快照文件（现场采每轮都跑，那份只是重复）。
  //   ★ 纪律不变：两路都读不到就跳过、绝不当成「没有这些工具」。
  const own = collectOwnToolNames(ctx);
  const mergedNames = new Set(own.names);
  let persistedCount = 0;
  try {
    const persisted = readPersistedHostToolNames({ dataDir });
    if (persisted.present && Array.isArray(persisted.tools)) {
      for (const name of persisted.tools) mergedNames.add(name);
      persistedCount = persisted.tools.length;
    }
  } catch (error) {
    log.warn(`dsh-tool-visibility: 读归属表自带的工具表失败（只影响发布层那批工具，不影响运行）：${String(error)}`);
  }
  if (own.count > 0 || persistedCount > 0) {
    log.info?.(`dsh-tool-visibility: 工具表 = 现场 ${own.count} 个 ∪ 归属表自带 ${persistedCount} 个 = ${mergedNames.size} 个`);
  }
  const loaded = loadOwnerCache({ dataDir, enabledPlugins, ownTools: mergedNames, log });
  if (loaded.error) log.warn(`dsh-tool-visibility: ${loaded.error}`);
  // ★ 宿主自带包清单**读不到**时要说清楚（读不到 ≠ 没有）：
  //   这一轮 external 归属**不核对**（标未核验、归属沿用），不会判死。
  if (loaded.hostPackagesKnown === false) {
    log.warn(
      'dsh-tool-visibility: 找不到宿主打包文件（或里面没有宿主自带包），'
      + '宿主自带包那一类归属这一轮无法核对 ⇒ 已标「未核验」并沿用原归属，不作废。'
      + (loaded.hostPackageError ? `（原因：${loaded.hostPackageError}）` : ''),
    );
  }
  if (loaded.dropped > 0) {
    log.info?.(`dsh-tool-visibility: 归属缓存里有 ${loaded.dropped} 条属于已卸载/禁用的插件，已丢弃`);
  }
  setOwnerCache(loaded.owners);

  // ★ 退避（2026-12-02，task-76）：工具清单这份数据**只留一份**。
  //   dsh-autorestart 在、它那份 plugin-watch.json 可用 ⇒ 直接用它那份，
  //   **本插件不写任何同构快照**（免得出现两份一样的数据）。
  //   它不在（文件是陈旧物）或它那份不可用 ⇒ 本插件才自己造一份。
  //   ★ 判据在 tool-ownership.js 的 readAutorestartWatch() 里（文件信号 + 插件信号两个）。
  const watch = readAutorestartWatch({ enabledPlugins });
  let ownWatch = { written: false, file: null, count: 0, reason: null };
  if (watch.present) {
    ownWatch = { written: false, file: null, count: watch.tools.length, reason: '退避：用 dsh-autorestart 那份 plugin-watch.json，本插件不写重复文件' };
    log.info?.(`dsh-tool-visibility: ${ownWatch.reason}（那份里有 ${watch.tools.length} 个工具）`);
  } else {
    const tools = [...new Set([...own.names, ...Object.keys(loaded.owners || {})])].sort();
    const written = writeOwnToolWatch({ dataDir, tools, packages: [...enabledPlugins].sort() });
    ownWatch = { written: written.written, file: written.file, count: written.count, reason: written.error || (watch.reason || '') };
    if (written.written) {
      log.info?.(`dsh-tool-visibility: 自己造了一份工具清单快照（${written.count} 个工具）⇒ ${written.file}`);
    } else {
      log.warn(`dsh-tool-visibility: 工具清单快照写不出来：${String(written.error)}`);
    }
  }
  return {
    ...loaded, enabledPlugins, ownTools: own.count, ownToolsAvailable: own.available,
    watchPresent: watch.present, watchTools: watch.tools.length, ownWatch,
  };
}

/**
 * 记账有变化 ⇒ 把归属落盘（**防抖**，别每注册一个就写一次）。
 */
let ownerSaveTimer = null;
function scheduleOwnerCacheSave({ dataDir, log }) {
  if (ownerSaveTimer) return;
  ownerSaveTimer = setTimeout(() => {
    ownerSaveTimer = null;
    try {
      const saved = saveOwnerCache({
        dataDir,
        owners: ownerSnapshot(),
        // ★ 经过核对的那一份（loadOwnerCache 判据的产物）—— 合并语义的基准。
        validatedOwners: ownerCacheSnapshot(),
      });
      if (saved.error) log.warn(`dsh-tool-visibility: 归属缓存写盘失败：${saved.error}`);
      if (saved.skipped) log.warn(`dsh-tool-visibility: ${saved.reason}`);
      if (saved.thin) log.warn(`dsh-tool-visibility: 归属缓存：${saved.thin}`);
    } catch (error) {
      log.warn(`dsh-tool-visibility: 归属缓存写盘抛错：${String(error)}`);
    }
  }, 1000);
  if (ownerSaveTimer && typeof ownerSaveTimer.unref === 'function') ownerSaveTimer.unref();
}

function installRuntimeOwnership({ dataDir, log }) {
  try {
    const located = locateProfileDir();
    if (!located || !located.nodeModules) {
      log.warn('dsh-tool-visibility: 定位不到 profile/node_modules，工具归属退回静态表');
      setRuntimeOwnership(null);
      return null;
    }
    const installed = resolveInstalledPackages({ nodeModules: located.nodeModules });
    if (installed.degraded || installed.packages.length === 0) {
      log.warn('dsh-tool-visibility: 读不到已安装的插件清单，工具归属退回静态表');
      setRuntimeOwnership(null);
      return null;
    }
    // ★ 把这份包清单留给「会话里按实时工具表重算」用。
    //   **不能用 runtime**：本函数在 apply() 早期的调用点执行，那时 const runtime 还没定义
    //   （TDZ），读它会抛 ReferenceError 并被 catch 吞掉，连带把归属整个退回静态表。
    ownerPackagesForLive = installed.packages;
    const result = loadOwnership({ dataDir, packages: installed.packages, log });
    setRuntimeOwnership(result);
    const s = result.stats || {};
    log.info?.(
      `dsh-tool-visibility: 工具归属已就绪（${result.cacheHit ? '走缓存' : '现扫'}）：`
      + `${s.toolCount || 0} 个工具 / ${s.packageCount || 0} 个包`
      + `（启用 ${s.owners || 0}、不在场 ${s.absent || 0}、扫不动 ${s.unknown || 0}）`
      + `；扫描目录 ${located.nodeModules}（${located.how}）`,
    );
    return result;
  } catch (error) {
    log.warn(`dsh-tool-visibility: 算工具归属失败（已退回静态表）：${String(error)}`);
    setRuntimeOwnership(null);
    return null;
  }
}

/**
 * 插件入口。
 *
 * @param {any} ctx 宿主注入的上下文（工具、事件、日志都在这里）。
 * @param {Record<string, unknown>} [config] profile 里写的配置。
 */
export function apply(ctx, config = {}) {
  const log = makeLogger(ctx);
  // ★ volatile 叶子在宿主那边是**盒子**（`{ get() }`），不是值本身（task-56）：
  //   直接读会拿到一个对象（永远不等于 false），「关闭某项开关」就**关不掉**；
  //   名单类字段还会被当成「不是数组」而整个回落默认值（白勾）。
  //   所以先拆成真值再交给 normalizeConfig（拆法抄宿主 dsh-settings 的 plainConfig）。
  const plain = plainConfig(config);
  const normalized = normalizeConfig(plain, log);
  const version = readVersion();
  const dataDir = resolveDataDir(normalized);

  // ★ 运行时记账（task-73）：**注册那一刻**由宿主告诉我们「这个工具是谁注册的」。
  //   归属判定顺序：① 用户配置 → ② 本次记账 → ③ 磁盘缓存 → ④ 扫源码（最后兜底）。
  //   ★ 放在这里（而不是 apply 最前面）是因为要用到两样东西：
  //     · 当前**启用**的插件名单（判断缓存里的一条归属是否已失效）；
  //     · <dataDir>/tool-owner-cache.json 的位置（读写缓存）。
  //   ★ apply() 全程同步 ⇒ 挪这几行不会漏掉任何注册（没有 await 让别的插件插进来）。
  // ★ 这一轮插件运行的**实例标识**（2026-12-13，t34）：
  //   两条路由（设置/统计）**共用同一个** ⇒ 两份诊断文件认的是同一个实例
  //   （不然「这份快照是谁写的」会有两个答案）。
  //   落盘的那份若 instanceId 与当前实例不一致 ⇒ 它属于**一个已经退出的实例** ⇒ 陈旧快照。
  const pluginInstanceId = createPluginInstanceId();

// ★★ 2026-12-13（t44）：**字节身份** —— 插件在加载这一刻自己读自己的源文件算一个指纹。
//   为什么必须有：profile 用 link: 指向源码，但模块是**进程启动时加载**的 ⇒ 改完源码后
//   宿主仍跑旧模块；「改了代码 → 真机复测」会拿**旧字节**当新字节验收，两边都不报错
//   （t41 复审就这样发现 R41-2：宿主 08:11:46Z 加载、t40 提交 09:29Z，真机读数全是旧的）。
//   ⇒ 把「我加载的是哪份字节」落进 boot.json / runtime.json；验收脚本先核对，不等就红。
//   ★ 算不出来也不许静默：写 unavailable:<原因>，它 ≠ 任何一次正常读数 ⇒ 必然被判不一致。
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginLoadedAt = new Date().toISOString();
const pluginSourceFingerprint = (() => {
  try {
    return computeSourceFingerprint(PLUGIN_ROOT);
  } catch (error) {
    return 'unavailable:' + String((error && error.message) || error);
  }
})();
  const ownerCacheState = installOwnerCache({ dataDir, log, ctx });
  // ★ 缓存层「丢了 / 没核验」必须**喊出来** —— 静默丢会让归属整层失效，
  //   而症状（工具掉常驻）离原因很远，很难查。
  if (ownerCacheState && (ownerCacheState.invalidated || ownerCacheState.dropped > 0 || ownerCacheState.unverified > 0)) {
    log.warn('dsh-tool-visibility: 归属缓存有问题：'
      + (ownerCacheState.invalidated ? '整份作废（环境指纹对不上或读不到启用名单）' : '')
      + (ownerCacheState.dropped > 0 ? ' 丢弃 ' + ownerCacheState.dropped + ' 条' : '')
      + (ownerCacheState.unverified > 0 ? ' 未核验 ' + ownerCacheState.unverified + ' 条（宿主工具表读不到）' : '')
      + (ownerCacheState.reason ? ' —— ' + ownerCacheState.reason : ''));
  }
  // ★★ **归属名校验**（task-78）：运行时记账记的是**宿主的 fiber 名** ——
  //   对宿主自带的工具包来说那是**内部短名**（tool-fs / tool-agent-team / scope …），
  //   **不是包名**。这种名字绝不能当成归属（否则界面会显示「指向一个不存在的包」）。
  //   判据 = 「这个名字是不是真实存在」：当前启用的插件 ∪ 真实的宿主包名（两个既有来源，不补名单）。
  //   ★ 工具本身**不丢**：作废的只是这一层归属，后面还有扫源码 / 宿主包 / 宿主牌子几层能再算出来。
  const ownerKnown = knownOwnerContext(ownerHostEnv());
  const ownerAccounting = installOwnerAccounting(ctx, {
    log,
    knownPlugins: ownerCacheState.enabledPlugins,
    onChange: (tool, owner) => {
      // 工具被撤销时（owner 为 null）照旧放行。
      if (owner && !isKnownOwnerName(owner, ownerKnown)) {
        // ★ 不是真实存在的名字 ⇒ 这条归属作废（工具还在，归属另找）。
        removeRuntimeOwner(tool);
        return;
      }
      scheduleOwnerCacheSave({ dataDir, log });
    },
  });
  // 兜底：把**已经**记下的坏归属也清一遍（安装过程中注册的）。
  try {
    for (const [tool, entry] of Object.entries(runtimeOwnerSnapshot() || {})) {
      const owner = entry && typeof entry === 'object' ? entry.owner : entry;
      if (owner && !isKnownOwnerName(owner, ownerKnown)) removeRuntimeOwner(tool);
    }
  } catch (error) {
    log.warn(`dsh-tool-visibility: 归属名校验失败（不影响注册）：${String(error)}`);
  }

  // ★ 宿主侧设置路由（task-59）—— 照抄 dsh-before-code/src/index.js:383-414 的位置与做法。
  //   为什么必须有：设置页跑在浏览器半侧，而写回配置的唯一官方通道
  //   `ctx.fiber.entry` + `ctx.get('configEditor').edit(...)` **只活在宿主进程里** ——
  //   浏览器拿不到。所以由宿主自己注册一条 HTTP 路由，浏览器 fetch 它，路由里才调 configEditor。
  //   ★ 放在**总开关之前**（抄 before-code 的理由）：插件被关掉时设置页仍要能打开、
  //     能把 enabled 改回 true；这一段不注册工具、不挂闸，只把「读写这一行配置」挂上。
  //   ★ 写盘只走官方通道，插件**不自己拼路径写 profile JSON**。
  // ★★★ 2026-12-26（t1/t13）：设置页保存信号回写给收窄层的缓冲桥（runtime 在更后面才构造）。
  //   runtime 未就绪时 onUserConfigWritten / onUserConfigSaved 暂存 info；runtime 赋值后立即重放
  //   handleUserConfigSaved（userSaveEpoch +1、按用户保存的完整名单定档，待定项让位不再被加回）。
  const settingsRuntimeBridge = createSettingsRuntimeBridge();
  let settingsRoute = { registered: false, reason: 'not-called' };
  try {
    settingsRoute = registerSettingsRoute({
      ctx,
      // GET 的初始读数：当前生效值（路由只回白名单里的那两个键）。
      current: normalized,
      packageName: name,
      // ★ 与统计路由共用同一个实例标识（t34：两条路由认的是同一个实例）。
      instanceId: pluginInstanceId,
      // ★★ 2026-12-13（t10 审查 F1）：**显式给出 dataDir** ——
      //   路由那一侧的口径是「**没有明确目录就不写诊断**」（宁可没有诊断，
      //   也不许把自检的假读数写进生产目录）。生产路径有**明确的**目录（就是上面那个
      //   resolveDataDir(normalized)）⇒ 照常写诊断；自检路径给的是临时目录 ⇒ 落临时目录。
      dataDir,
      // ★★ 2026-12-06（单 4 收尾）：把宿主此刻的「可被收」名单交给路由 ——
      //   设置页靠它认🟡「收不掉」（宿主不让收的那些 ⇒ 一直看得见）。
      //   ★ 值来自 tools.view(scope).restrictableNames（applyRestrict 每轮现问现存），
      //     **不写死任何工具名或前缀**（方案铁律）。
      getRestrictableNames: () => getLatestRestrictableNames(),
      // ★★ 2026-12-13（t28）：把**判定层**那份「宿主不让收」的逐名名单交给路由 ——
      //   ★ 与 getRestrictableNames **同一次计算**写出来的（computeDenyList 那一步）
      //     ⇒ 「可被收」与「收不掉」必然同作用域同源。
      //   ★ 设置页**直接显示这份名单**（页面自己相减那份已删干净 —— 那正是误标的根因：
      //     页面拿 payload 的并集名单减注入的可收名单 ⇒ 两份不同源 ⇒ 差集被撑大）。
      //   ★ null = 没拿到（还没算过）⇒ 页面显示「判定层数据缺失」，**不**退回相减。
      getUnrestrictableNames: () => getLatestUnrestrictableNames(),
      warn: (msg) => log.warn(`dsh-tool-visibility: ${msg}`),
      info: (msg) => log.info?.(`dsh-tool-visibility: ${msg}`),
      // ★★★ 2026-12-26（t16）：用户经路由保存成功 ⇒ 交桥处理（与自动补记同一串行队列内）：
      //   changes 自己带 hiddenTools（显式保存完整名单）⇒ userSaveEpoch +1、待定按用户名单定档；
      //   只保存开关键/归属等其他键 ⇒ 只记 otherSaveEpoch，pending 保留并继续自动补记。
      //   runtime 未就绪时由桥暂存，setRuntime 时立即重放。
      onUserConfigWritten: (info) => { settingsRuntimeBridge.onUserConfigWritten(info); },
      // ★ t16：仅 saveViaHostForm 成功写入 hiddenTools 字段后的刷新（GET ?refresh=1&afterSave=hiddenTools）才由路由回调到这里。
      onUserConfigSaved: (info) => { settingsRuntimeBridge.onUserConfigSaved(info); },
    });
  } catch (error) {
    // 设置通道挂了也不许拖垮插件本体（工具、收窄、提示注入都在这里）。
    log.warn(`dsh-tool-visibility: 设置路由初始化抛错，已隔离：${String(error)}`);
    settingsRoute = { registered: false, reason: `threw: ${String(error)}` };
  }

  // ★★ 2026-12-07（task-34）：**统计路由** —— 设置页从它拿「此刻磁盘上那份统计快照」。
  //   没有它，设置页显示的永远是**构建时烘进去**的旧快照
  //   （用户 2026-12-07 亲自发现的 bug：界面显示 11-30 的快照，磁盘上已经是 12-06 的了）。
  //   ★ 挂了也不许拖垮插件本体：页面会退回烘进去那份（兜底），不白屏。
  let statsRoute = { registered: false, reason: 'not-called' };
  try {
    statsRoute = registerStatsRoute(ctx, {
      dataDir,
      // ★ 与设置路由共用同一个实例标识（t34：两条路由认的是同一个实例）。
      instanceId: pluginInstanceId,
      // ★★ 2026-12-13（t10 审查 F3）：统计路由**写自己的诊断读数**（stats-route-diag.json）
      //   —— 写在哪一目录，与设置路由**同一个口径**（没有明确目录就不写）。
      diagDataDir: dataDir,
      log,
    });
  } catch (error) {
    log.warn(`dsh-tool-visibility: 统计路由初始化抛错，已隔离：${String(error)}`);
    statsRoute = { registered: false, reason: `threw: ${String(error)}` };
  }

  // ★★★ 2026-12-14（t1，用户拍板）：**显示顺序路由** —— 设置页的顺序快照存哪儿。
  //   打开页面时**只读**这份落盘快照（不重算）；点「统计」「保存」成功后重算并写回它。
  //   ★ 挂了也不许拖垮插件本体：页面退回「打开时用当前数据算一次」（**不落盘**），不白屏。
  let displayOrderRoute = { registered: false, reason: 'not-called' };
  try {
    displayOrderRoute = registerDisplayOrderRoute(ctx, {
      dataDir,
      log,
    });
  } catch (error) {
    log.warn(`dsh-tool-visibility: 显示顺序路由初始化抛错，已隔离：${String(error)}`);
    displayOrderRoute = { registered: false, reason: `threw: ${String(error)}` };
  }

  // ★★ 2026-12-08（task-36，2026-12-10 t24 改名）：**工具调用统计的定时器**。
  //   **每次都是全量扫描**（窗口内全部会话文件读一遍、从零重建），结果按天存放（每天每个
  //   工具多少次，存 10 天）。没有「按天增量」这种东西了（t17 已删除）。
  //   ★ 行为：过本地 0 点 +60 秒跑一次；启动时判据不满足 ⇒ 启动后 60 秒补跑一次。
  //   ★ **绝不阻塞插件启动**：整个扫描在后台异步跑，失败只 warn。
  //   ★ 挂了也不许拖垮插件本体：定时器起不来只是「统计不自动刷新」，别的照旧。
  let toolUsageStats = { started: false, reason: 'not-called', stop: () => {} };
  try {
    toolUsageStats = startToolUsageStatsScheduler({ dataDir, log });
    toolUsageStats.started = true;
    toolUsageStats.reason = 'started';
  } catch (error) {
    log.warn(`dsh-tool-visibility: 工具调用统计定时器初始化抛错，已隔离：${String(error)}`);
    toolUsageStats = { started: false, reason: `threw: ${String(error)}`, stop: () => {} };
  }

  const { learned, source: learnedSource } = loadLearned(dataDir, log);

  // ★ 运行时工具归属：算一次、装上，之后 packageOf() 只读不算。
  //   算不出来就在里面降级（静态表），这里不抛错。
  const runtimeOwnership = installRuntimeOwnership({ dataDir, log });

  // ★ 产物新鲜度自检（2026-12-01，task-54）。
  //   设置页的包判定表是**构建时**烘进 lib/client.js 的（__DT_VERDICTS_META__ 存指纹）。
  //   以前只有 scripts/verify-artifact-freshness.mjs 能发现它过期了，而那个脚本
  //   **必须有人手动跑** ⇒ 用户装/卸插件后页面安静地用旧判定，没人提醒。
  //   现在接进启动：指纹对不上就打一条警告，其余一律静默跳过。
  //   ★ 位置：紧挨着 installRuntimeOwnership —— 那一步会把 <dataDir>/tool-ownership.json
  //     刷新成当前这批插件的指纹，所以**必须在它之后**比，才是「产物 vs 磁盘现状」。
  //   ★ 绝不抛错、绝不拖慢启动：整个检查包在 try/catch 里，只读两个文件、比两个字符串。
  //     插件加载失败的代价远大于「页面显示一份旧的包列表」。
  try {
    checkArtifactFreshness({
      diskFile: path.join(dataDir, OWNERSHIP_CACHE_FILE),
      log,
    });
  } catch (error) {
    // ★ 兜底：连自检都跑不起来 ⇒ 静默跳过。
    //   只记 debug（不许 log.error、不许 throw）—— 插件加载失败的代价远大于显示旧数据。
    log.debug?.(`dsh-tool-visibility: 产物新鲜度自检跑不通（已忽略）：${String(error)}`);
  }

  // 启动记录：原子写一份，失败只 warn（不许抛错，更不许因此让插件加载失败）。
  // ★ boot.json 落在 `<dataDir>/boot.json` —— **不带 profile 子目录**，与 policy.json 同级。
  const learnedAgeHours = (() => {
    try {
      const described = describeLearned(learned, new Date());
      return typeof described?.ageHours === 'number' ? described.ageHours : null;
    } catch {
      return null;
    }
  })();
  // ★ diagnose —— 开机自检记录（task-8）。
  // 为什么要有这一段：五个注册点各自被 try/catch 吞成 log.warn，而宿主的 log.warn
  // 在这台机器上不落盘，于是「插件加载了、boot.json 写了」却「两个工具和收窄全没生效」
  // 这件事**一点痕迹都没留下**。这里把宿主 API 的形状和每一步的真实错误原文记进
  // boot.json，重启后读一个文件就知道卡在哪一步、抛的什么。
  const diagnose = {
    typeofEffect: typeof ctx?.effect,
    typeofOn: typeof ctx?.on,
    typeofTools: typeof ctx?.tools,
    typeofRegister: typeof ctx?.tools?.register,
    typeofLogger: typeof ctx?.logger,
    ctxKeys: (() => { try { return Object.keys(ctx ?? {}).slice(0, 40); } catch { return []; } })(),
    // ★ 工具归属的读数（**不许静默**）：
    //   standalone = 算不出归属的工具（owner 为 null）—— 它们是**独立工具**，不是异常。
    //   这段 diagnose 会原样写进 runtime.json ⇒ 真机重启后读那个文件就知道归属算得对不对。
    //   hostPackages = 宿主 app.asar 里自带、且本机能认出来的包个数。
    ownership: {
      ready: !!runtimeOwnership,
      tools: runtimeOwnership?.stats?.toolCount ?? 0,
      packages: runtimeOwnership?.stats?.packageCount ?? 0,
      hostPackages: runtimeOwnership?.hostPackageCount ?? 0,
      hostPackageError: runtimeOwnership?.hostPackageError ?? null,
      // ★ 2026-12-04（task-18）：unmapped 机制已删 ⇒ 这里不再有「未归属清单」读数。
      //   算不出归属的工具由 stats.standaloneToolCount 报（来源层三档之一）。
      ownerCache: {
        file: ownerCacheState?.file ?? null,
        generatedAt: ownerCacheState?.generatedAt ?? null,
        covered: ownerCacheCount(),
        dropped: ownerCacheState?.dropped ?? 0,
        unverified: ownerCacheState?.unverified ?? 0,
        ownTools: ownerCacheState?.ownTools ?? 0,
        ownToolsAvailable: ownerCacheState?.ownToolsAvailable === true,
        watchPresent: ownerCacheState?.watchPresent === true,
        watchTools: ownerCacheState?.watchTools ?? 0,
        ownWatch: ownerCacheState?.ownWatch ?? null,
        hostTableAvailable: ownerCacheState?.hostTableAvailable ?? false,
        hostPackagesKnown: ownerCacheState?.hostPackagesKnown === true,
        // ★★ 2026-12-13（t10 审查 F5）：这个读数以前**永远是 0**，害得人以为
        //   「宿主包扫描在 app.asar 上失败」——**那是误判**（2026-12-13 真机核对）：
        //   ★ 根因结论 + 证据：**RC-2026-1213-04**（根因账本 docs/measurements/root-causes.md）
        //   · 扫描**成功**：宿主自带包 38 个、映射到 41 个工具，
        //     hostPackageError=null、来源就是宿主那份 app.asar；
        //   · 0 的真因：这一行读的是 `ownerCacheState.hostPackages`，
        //     而 loadOwnerCache **根本不返回这个字段**（它只返回 fingerprint）⇒ `?? 0` 恒为 0
        //     ⇒ 这是一条**读错对象的死读数**，不是扫描结果。
        //   ⇒ 现在读**真的那份**：fingerprint.hostPackages（宿主包名数组）的长度。
        //   ★ 宿主包扫描的结果另有一个字段：上面 diagnose.ownership.hostPackages（同一批数字）。
        hostPackages: Array.isArray(ownerCacheState?.fingerprint?.hostPackages)
          ? ownerCacheState.fingerprint.hostPackages.length
          : 0,
        hostPackageError: ownerCacheState?.hostPackageError ?? null,
        invalidated: ownerCacheState?.invalidated === true,
        reason: ownerCacheState?.reason ?? null,
        recordedThisRun: runtimeOwnerCount(),
      },
    },
    registrations: {
      sessionRegistryHook: null, preExecuteHook: null, preStepHook: null,
      metaListTool: null, metaInvokeTool: null, catalogSectionHook: null,
    },
    // ★ 宿主线读数（2026-12-13，t3）：这一台机器走的是**哪条宿主线**。
    //   'registry' = 0.3.x 注册表宿主（register / include / restrict / get / getAll / execute / guard）；
    //   'view'     = 0.2.x 老宿主（tools.view / tools.schemas）；
    //   'none'     = 宿主没给工具表接口（什么都不知道 ⇒ 按「不收窄」处理）。
    //   ★ 来源是适配层的 detectHostLine（lib/host-tools.js）—— **一份真相**：
    //     判据只看「接口在不在」，不看版本号；调用方不许自己再写一套。
    //   ★ 写进 diagnose ⇒ 同一份快照（runtime.json / boot.json）里就能读出宿主线，
    //     排障时不用再去猜「这台机器是 0.2.x 还是 0.3.x 的接口形状」。
    //     ★ 之前这个字段**一直是缺的**（真机两轮读数都是「(缺失)」）⇒ 补上。
    //   ★ 用 getter：开机那一刻 ctx.tools 还没成型也能读到**当下**的真值
    //     （跟 settingsRoute / statsRoute 同一个写法）。
    get hostLine() {
      try {
        return detectHostLine(ctx?.tools);
      } catch {
        // ★ 读不出来就报「什么都不知道」（'none'）—— 不许抛错影响插件加载。
        return 'none';
      }
    },

    // ★★ 2026-12-13（t44）：字节身份三件套 —— **这一台宿主跑的是哪一份字节**。
    //   用 getter 与其它读数同一写法（开机那一刻取到的就是加载时算好的那两个常量）。
    //   ★ 三段一起看才有意义：
    //     sourceFingerprint = 加载的字节；loadedAt = 什么时候加载的；instanceId = 哪个实例。
    //     验收脚本拿「磁盘当前指纹」比 sourceFingerprint ⇒ 不一致就说明宿主在跑旧字节。
    get sourceFingerprint() {
      return pluginSourceFingerprint;
    },
    get loadedAt() {
      return pluginLoadedAt;
    },
    get instanceId() {
      return pluginInstanceId;
    },
    // ★ restrict 收窄的读数（本宿主真正干活的那条路）。
    //   restrictApplied = 成功收窄了几次；denyCount/keptCount = 最近一次的规模。
    restrictApplied: 0,
    // restrict 调用失败时的**错误原文**（不许静默）。
    restrictFailed: null,
    // 最近一次「没收成」的原因（narrow 关闭 / 无数据 / 作用域不对 …）。
    restrictSkipReason: null,
    denyCount: 0,
    keptCount: 0,
    // 最近一次成功收窄的详情：{ at, agentId, source, denyCount, keptCount }。
    lastRestrict: null,
    // 插件加载时 agents.list() 里有多少个会话。
    agentsSeen: 0,
    // 已经登记在册的会话数（**只做记账**；>0 说明「已经在跑的会话」也接进来了）。
    //   ★ 这个数**有写者**（installAgent）⇒ 是活读数，别删。
    agentsInstalled: 0,
    // 已经挂上「工具声明提供者」的会话数（官方入口，每轮组装按 scope 重算可见清单）。
    providerRegistered: 0,
    providerCalls: 0,
    lastProvider: null,
    // provider 没挂上时的原因（**不许静默**）：'systemPrompt unavailable' 等。
    providerSkipReason: null,
    // provider 内部抛错的原文。
    providerError: null,
    // ★ 能力目录段（挂在宿主**系统提示段**上，每轮渲染）的注册读数（task-111）。
    //   catalogRegistered = 段注册成功了几次；catalogSkipReason = 没挂上的原因。
    catalogRegistered: 0,
    catalogSkipReason: null,
    // 枚举「已经在跑的会话」失败时的原因原文（agents 服务是可选的）。
    agentsSkipReason: null,
    // ★ 2026-12-06（收尾单）：这里原来还有一行 `lastAssemble: null` ——
    //   它**只被那个从来没被调用的组装读数死函数读过**（那个死函数已删）
    //   ⇒ 字段连写入一起删（诊断里不再挂一个永远为 null 的读数）。
    // ★★ 2026-12-13（t34）：本批**不**把 reachable / instanceId 并进 diagnose 段 ——
    //   理由：runtime.json 的 diagnose 段是**正在运行的宿主**写的，而桌面 profile 的 HMR
    //   是 config-only（不盯插件源码）⇒ 契约一改，真机那份文件就与契约对不上
    //   （verify-diagnostics-contract 会红），而宿主要等**用户重启**才能换上新代码。
    //   ⇒ 这一批走**独立诊断文件**那条路（零契约风险）：
    //     路由状态（registered/reachable/reason/instanceId/snapshotStale/webServer 身份）
    //     落在 <dataDir>/settings-route-diag.json 与 stats-route-diag.json。
    //   ⇒ 下次宿主换上带这两个键的代码、契约与真机**同时**对上之后，再把它们并进来。
    // ★ 宿主侧设置路由的注册结果（task-59）——**宿主侧证据**（AGENTS.md §9）。
    //   用 getter：注册是**异步重试**的（webServer 可能晚几秒才就绪），
    //   快照会永远停在 false；getter 让 boot.json 每次写都拿到**当下**的真实值。
    //   routeRegistered=false 时页面会如实报错，不会假装保存。
    get settingsRoute() {
      return {
        registered: Boolean(settingsRoute?.registered),
        reason: settingsRoute?.reason ?? null,
        attempt: settingsRoute?.attempt ?? null,
        path: SETTINGS_ROUTE_PATH,
      };
    },
    // ★ 统计路由（task-34）：设置页靠它拿「此刻磁盘上那份统计快照」。
    //   registered=false ⇒ 页面退回构建期烘进去那份（可能是旧的）⇒ 如实报出来。
    get statsRoute() {
      return {
        registered: Boolean(statsRoute?.registered),
        reason: statsRoute?.reason ?? null,
        attempt: statsRoute?.attempt ?? null,
        path: STATS_ROUTE_PATH,
      };
    },
    // ★ 按天明细统计（task-36）：定时器起没起、为什么没起。
    //   started=false ⇒ 统计不会自动刷新（页面还能读上一次落盘的那份）。
    get toolUsageStats() {
      return {
        started: Boolean(toolUsageStats?.started),
        reason: toolUsageStats?.reason ?? null,
        file: path.join(dataDir, TOOL_USAGE_STATS_FILE),
      };
    },
    // ★ 计数器（2026-12-13，t16）：这几个是**累加器**，所以初值就写在字面量里 ——
    //   以前写的是 `(diagnose.invokeCalls ?? 0) + 1`：那是「读一个还不存在的键 + 静默默认成 0」，
    //   于是快照里「这个数真的还是 0」与「这个键压根没有」长得**一模一样** ⇒ 分不出来。
    //   现在初值在契约里 ⇒ 累加直接 `+= 1`，缺失与 0 不再混同（详见 lib/diagnostics.js）。
    invokeCalls: 0,
    invokeOk: 0,
    invokeAttemptSeq: 0,
    // ★ 2026-12-13（t31，P0 代理通道）：解信封的计数与最近一次详情 —— 初值写在这里，
    //   累加时直接 `+= 1`（不再 `(x || 0) + 1`：那是读一个可能不存在的键 + 静默默认）。
    invokeEnvelopeUnwrapped: 0,
    lastInvokeEnvelope: null,
    ownerRebuilt: 0,
    restrictRebuilt: 0,
  };

  // ★ 诊断字段契约对账（2026-12-13，t16）：生产端写的键必须都在契约里。
  //   对不上时**不许静默**：写进 boot.json（开机那一刻就能读出来）+ 一条 warn。
  // ★★ 2026-12-13（t23）：**按 boot 快照的口径**对账 —— boot.json 只写开机字面量里那几个键，
  //   runtime 才有的键（protectedPackages / protectBreakdown …）开机那一刻**本来就没有**。
  //   以前拿 runtime 口径核 boot 快照 ⇒ 真机报 missing 两个键（假红）。
  //   ⇒ 结论里带上 snapshot，读的人一眼看出这份结论是哪张快照的。
  const diagnoseContract = (() => {
    try {
      const shape = checkDiagnoseShape(diagnose, { snapshot: SNAPSHOT.BOOT });
      return { snapshot: shape.snapshot, ok: shape.ok, missing: shape.missing, extra: shape.extra };
    } catch (error) {
      return { snapshot: SNAPSHOT.BOOT, ok: false, missing: [], extra: [], error: String(error && error.message ? error.message : error) };
    }
  })();
  if (!diagnoseContract.ok) {
    log.warn('dsh-tool-visibility: 诊断字段与契约对不上：' + JSON.stringify(diagnoseContract));
  }

  // reg：给一次注册包一层，记下成功/失败（错误**原文** + stack 前 600 字符），然后**原样抛出**。
  // 外层原来的 try/catch 继续吃 —— 行为一个字都不变，变的只是失败原因被记下来了。
  const reg = (key, fn) => {
    try {
      const out = fn();
      diagnose.registrations[key] = { ok: true, error: null };
      return out;
    } catch (error) {
      diagnose.registrations[key] = {
        ok: false,
        error: (error && error.message) ? String(error.message) : String(error),
        stack: (error && error.stack) ? String(error.stack).slice(0, 600) : null,
      };
      throw error;
    }
  };

  // 写 boot.json（开机记录）。注册全部跑完后会**再写一次**（覆盖），
  // 那时的 registrations 才是「注册后的真实结果」。
  const writeBoot = () => {
    try {
      writeJsonAtomic(path.join(dataDir, 'boot.json'), {
        at: new Date().toISOString(),
        version,
        enabled: normalized.enabled,
        narrow: normalized.narrow,
        dataDir,
        learnedReady: learned !== null,
        learnedAgeHours,
        // 统计取自哪儿：canonical（正式位置）/ legacy-*（旧位置保底）/ null（没有数据）。
        learnedSource,
        // ★ 运行时工具归属的读数（task-49）。
        //   「工具属于哪个包」现在靠扫启用中的插件源码算出来，不是手抄的表。
        //   这几行就是「机制到底算出什么」的现场证据。
        ownership: runtimeOwnership
          ? {
            ready: true,
            cacheHit: runtimeOwnership.cacheHit === true,
            durationMs: runtimeOwnership.durationMs ?? null,
            fingerprint: runtimeOwnership.fingerprint ?? null,
            cacheFile: runtimeOwnership.cacheFile ?? null,
            tools: runtimeOwnership.stats?.toolCount ?? 0,
            packages: runtimeOwnership.stats?.packageCount ?? 0,
            owners: runtimeOwnership.stats?.owners ?? 0,
            absent: runtimeOwnership.stats?.absent ?? 0,
            unknown: runtimeOwnership.stats?.unknown ?? 0,
          }
          : { ready: false, reason: '没算出来：已退回纯静态表' },
        diagnose,
        // ★ 诊断字段契约的对账结果（2026-12-13，t16）：对不上时这里能直接读出来。
        diagnoseContract,
      }, log);
    } catch {
      // 开机记录写不下去也不许影响插件加载。
    }
  };
  writeBoot();

  const runtime = {
    ctx,
    /** 没有 scope 时用的兜底会话状态（provider 在全局作用域被调用时）。 */
    fallbackScope: null,
    config: normalized,
    // ★ 宿主下发的**原始配置**（volatile 叶子在宿主那边是 `{ get() }` 盒子）——
    //   留着它，每一步才能现问宿主「用户刚保存的配置是什么」（2026-12-07，task-76）。
    //   ★ 这是宿主唯一的活值通道：不留它就只能看见开机那一刻的快照。
    configSource: config,
    // ★ 配置指纹的基线（开机那一刻用户勾了什么）——
    //   变了才重新规整一份（不许每步无条件重算）。
    configSig: signatureOfResidentConfig({
      hiddenTools: (Array.isArray(plain.hiddenTools) ? plain.hiddenTools : []).filter((x) => typeof x === 'string' && x),
      defaultNewToolResident: plain.defaultNewToolResident,
      packageOverrides: plain.packageOverrides,
    }),
    log,
    version,
    dataDir,
    learned,
    learnedSource,
    diagnose,
    /**
     * 已经登记在册的会话（一个会话只登记一次）。
     * ★ 只做记账（installAgent 去重 / uninstallAgent 删除）—— 没有任何决策用途；
     *   但它是 `diagnose.agentsInstalled` 去重的依据 ⇒ 不能删。
     */
    installedAgents: new WeakSet(),
    /** 已经 restrict 过的会话（restrict 求交集不可逆，重复调没有意义）。 */
    restrictedAgents: new WeakMap(),
    /** restrict 的 disposer（插件卸载时把限制撤掉）。 */
    restrictDisposers: [],
    /** 归属重算用：当前启用的插件名单（来自 installOwnerCache 那一次扫描）。 */
    ownerEnabledPlugins: (ownerCacheState && ownerCacheState.enabledPlugins) || new Set(),
    /** 归属上次按哪份工具表重算过（签名门控，表没变就不重算）。 */
    ownerLiveSig: null,
    /** ★★★ 2026-12-26（t1）：与设置页保存共用的串行配置写入句柄（runConfigWrite）。 */
    settingsRoute,
    /**
     * ★★★ 2026-12-26（t1/t13/t16）：**用户显式提交了完整 hiddenTools 选择**的单调纪元 ——
     *   路由 POST（changes 自己带 hiddenTools）、saveViaHostForm 保存 hiddenTools 后的带标记 refresh、
     *   applyRestrict 观测到活配置 hiddenTools 变化时 +1。仅改开关/归属等其他键**不**推进它（记到 otherSaveEpoch）。
     *   定档批次在 batch.epoch 记下自己的纪元；flush 尝试开始时固化 attempt.startEpoch，之后只认这个局部快照。
     */
    userSaveEpoch: 0,
    /** 用户保存了其他键（开关/归属…）的次数 —— 只作观测；不影响待定项定档纪元。 */
    otherSaveEpoch: 0,
    /**
     * ★★★ 2026-12-26（t1/t13/t16）：新工具默认收起 / 改名继承隐藏的自动补记状态。
     *   inFlight —— 当前在途的补记 Promise（同一时刻只跑一条，幂等不重复写）；
     *   batch —— 本批待定项自己的定档快照 { names, epoch, determinedAt }（pending 集合不变则沿用；
     *           集合变化时按当时的 userSaveEpoch 新建批次；没有 pending = null）。
     */
    autoHiddenWrite: { inFlight: null, batch: null },
  };
  settingsRuntimeBridge.setRuntime(runtime); // ★ t13：重放 runtime 就绪前暂存的用户保存信号
  const disposers = [];
  const track = (disposer) => {
    if (typeof disposer === 'function') disposers.push(disposer);
  };

  // ★ 按天明细的定时器（task-36）：插件卸载时把定时器停掉（别让它在宿主退出后还挂着）。
  track(() => { try { toolUsageStats?.stop?.(); } catch { /* ignore */ } });

  if (!normalized.enabled) {
    log.info('dsh-tool-visibility: enabled=false —— 什么都不注册，工具列表原样下发。');
    return () => { for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* ignore */ } } };
  }

  // ★★ 两个元工具（照抄 rpgeeganage/lazy-tool 的 search 模式）：上游工具一个都
  //   不下发，只留元工具。**tool_visibility_invoke 是「藏起来还能用」的唯一通路** ——
  //   它按名字代理执行一个当前不在可见清单里的工具，被收起的工具因此**不需要
  //   回到列表里**也能用。这两个工具在 lib/policy.js 的保护名单里，永不收。
  try {
    track(reg('metaListTool', () => ctx.effect(() => ctx.tools.register(makeMetaListTool(ctx, runtime)), 'dsh-tool-visibility: tool_visibility_list')));
  } catch (error) {
    log.warn(`dsh-tool-visibility: 注册 tool_visibility_list 失败（已忽略）：${String(error)}`);
  }
  try {
    track(reg('metaInvokeTool', () => ctx.effect(() => ctx.tools.register(makeMetaInvokeTool(ctx, runtime)), 'dsh-tool-visibility: tool_visibility_invoke')));
  } catch (error) {
    log.warn(`dsh-tool-visibility: 注册 tool_visibility_invoke 失败（已忽略）：${String(error)}`);
  }

  // ① 收窄工具列表 —— ★ **最先注册**：provider 是收窄的真正入口，
  //    它必须排在任何可能抛错的补挂逻辑之前（上一版就是被 `ctx.agents` 抛错
  //    连带带坏的：真机读数 providerRegistered=0，收窄零生效）。
  //
  //   ★ provider 注册在**全局** systemPrompt 上：它每轮被调用一次，
  //     `context.scope` 就是那一轮所属的会话 → 一个注册覆盖所有会话
  //     （连我们没枚举到的长寿会话也覆盖得到）。
  //   ★ 取法：`ctx.get?.('systemPrompt')` —— `ctx.systemPrompt` 直接取在
  //     没写进 inject 时会抛（cordis 硬规矩），所以两路都走 try/catch。
  try {
    track(reg('providerHook', () => ctx.effect(() => {
      const systemPrompt = optionalService(ctx, 'systemPrompt');
      if (!systemPrompt || typeof systemPrompt.tools !== 'function') {
        // ★ 不许静默：取不到就把原因写进 boot.json 的 diagnose。
        runtime.diagnose.providerSkipReason = 'systemPrompt unavailable';
        runtime.log.warn('dsh-tool-visibility: 取不到 systemPrompt 服务（工具声明提供者没挂上，收窄降级为不收窄）');
        return () => {};
      }
      const removeProvider = systemPrompt.tools(makeToolProvider(runtime));
      runtime.diagnose.providerRegistered += 1;
      runtime.diagnose.providerSkipReason = null;
      return removeProvider;
    }, 'dsh-tool-visibility: tool schema provider')));
  } catch (error) {
    runtime.diagnose.providerSkipReason = `provider registration failed: ${String(error)}`;
    runtime.log.warn(`dsh-tool-visibility: 注册工具声明提供者失败（已忽略）：${String(error)}`);
  }

  // ①-c 能力目录 —— 挂在宿主的**系统提示段**上（task-111）。
  //
  //   ★ 为什么必须挂系统提示段（这正是用户问的那件事）：
  //     宿主把对话压缩成八段式摘要（dsh-compaction / dsh-compaction-basic），
  //     摘要里**没有一段**保留「可用工具清单」⇒ 塞进**对话消息**的唤起
  //     被压缩一次就**永久消失**。系统提示段在对话之外，**不参与压缩**。
  //
  //   ★ 宿主接口（app.asar → dsh/node_modules/@deepseek-ai/dsh-system-prompt/src/index.ts）：
  //     · `section(section: PromptSection): () => void`（:485）
  //     · `PromptSection = { name, order, text: string | ((context) => string), interpolate?, complete? }`（:53-76）
  //     · `text` **可以是函数** ⇒ `assemble()` 每次都重新求值（:669）
  //     · `assemble()` 由 dsh-agent-loop **每一步**调用（dsh-agent-loop/lib/index.js:25455）
  //       ⇒ **每轮都在**，不是「只发一次」。
  //     · 宿主自己的用法照抄：dsh-persona / dsh-plan-mode / dsh-tool-agent-team 都走 `ctx.systemPrompt.section({...})`。
  //
  //   ★ order = 3200：排在宿主那批 tool:* 段（1000-3000）与 mcp: 段（3100）之后、
  //     tools:sdk（5000）之前；**不跟身份段（-1000）抢最前面**。
  //
  //   ★★ 硬红线：这一段只输出**文字清单**（名字 + 能力说明）。
  //     **工具本身永远不进上下文** —— 被收起的工具照旧不在模型的工具表里，
  //     要用只能靠 tool_visibility_invoke 代理调用
  //     （用户原话：「我要的是不取回来直接去调用」）。
  try {
    track(reg('catalogSectionHook', () => ctx.effect(() => {
      // ★ 取法与上面 provider 一致：`ctx.get?.('systemPrompt')`（可选访问，取不到不抛）。
      const systemPrompt = optionalService(ctx, 'systemPrompt');
      if (!systemPrompt || typeof systemPrompt.section !== 'function') {
        // ★ 不许静默：取不到就把原因写进 boot.json 的 diagnose。
        runtime.diagnose.catalogSkipReason = 'systemPrompt unavailable';
        runtime.log.warn('dsh-tool-visibility: 取不到 systemPrompt 服务（能力目录段没挂上；不影响收窄与其它功能）');
        return () => {};
      }
      const removeSection = systemPrompt.section({
        name: 'tool-visibility:capability-catalog',
        order: CAPABILITY_CATALOG_ORDER,
        // ★ interpolate:false —— 宿主渲染时不会把这段当变量模板解析
        //   （未注册的 {{变量}} 会让整次组装抛错）；我们这段是纯文本。
        interpolate: false,
        text: (context) => {
          // ★ 每轮重新算一次「这个会话当前真的被收起了哪些工具」。
          //   context.agent 就是那一轮所属的会话（宿主 assembleContextFor：{ agent, scope: agent }）。
          try {
            const agent = context?.agent ?? context?.scope ?? null;
            const hidden = hiddenToolNamesForScope(agent);
            if (hidden.length === 0) return '';
            // ★ 分组按**插件包** ⇒ 得把归属来源喂给它：
            //   宿主侧的权威归属（运行时记账 + 磁盘缓存 + 用户自己的归类覆盖）。
            // ★ 能力说明**从工具自己的描述取**（2026-12-11，删掉手写前缀表）：
            //   定义来自宿主视图（registrations 是完整注册表，被收起的工具也在里面）。
            const scope = hostKnownToolScope(ctx, agent);
            const descriptions = scope?.definitions instanceof Map ? scope.definitions : new Map();
            return buildCapabilityCatalog(
              hidden,
              (name) => packageOf(name, runtime.config?.packageOverrides ?? null),
              (name) => {
                const definition = descriptions.get(name);
                return typeof definition?.description === 'string' ? definition.description : '';
              },
              // ★ 预算由配置项 catalogTokenBudget 决定（没配 = CATALOG_TOKEN_BUDGET）；
              //   超预算时按组整组折叠，规则在 buildCapabilityCatalog 里。
              { tokenBudget: runtime.config?.catalogTokenBudget },
            );
          } catch (error) {
            try {
              runtime.log.warn('dsh-tool-visibility: 能力目录渲染失败（已忽略）：' + errorText(error));
            } catch { /* ignore */ }
            return '';
          }
        },
      });
      runtime.diagnose.catalogRegistered += 1;
      runtime.diagnose.catalogSkipReason = null;
      return removeSection;
    }, 'dsh-tool-visibility: capability catalog section')));
  } catch (error) {
    runtime.diagnose.catalogSkipReason = `section registration failed: ${String(error)}`;
    runtime.log.warn(`dsh-tool-visibility: 注册能力目录段失败（已忽略）：${String(error)}`);
  }

  // ② 会话登记：给新会话 / 已在跑的会话登记一下（只记账，不挂钩子）。
  //
  //   ★ 2026-12：组装那条路已**整条删掉** —— 宿主给的 assembly 不带
  //     tools 数组，每次都走降级分支原样返回，一个工具都没收过（真机读数：
  //     组装这条路的**历史**计数是几百，不是 0）。
  //     真正收窄的是 {@link applyRestrict} 的 `tools.restrict`（见下面 ①-b）。
  //
  //   ★ 真机读数（上一版）：`ctx.agents` 未 inject 就访问 → 抛
  //     "cannot get property \"agents\" without inject" → 整个 effect 挂掉。
  //     现在：**① `ctx.get?.('agents')`（可选访问，取不到就跳过补挂）；
  //     ② 这一整段**独立包 try/catch** —— 补挂失败绝不许影响 provider 注册。
  try {
    // ★ 这个注册块现在**只做记账**：它挂的是 agent/created / agent/disposed 两个会话生命周期事件，
    //   **不再挂任何组装钩子** —— 所以注册键名里不再有「组装」（名字要跟事实一致）。
    track(reg('sessionRegistryHook', () => ctx.effect(() => {
      // ★ 2026-12：这里原来挂过**两个**组装钩子（全局 + 每会话），现在两个都没了
      //   —— 宿主给的 assembly 不带 tools 数组 ⇒ 那条路永远走降级分支，一个工具都没收过
      //   （真机读数：组装这条路的**历史**计数是几百，不是 0）。
      //   真正收窄的是 {@link applyRestrict} 的 `tools.restrict`（见下面 ①-b）。

      // ★ 补挂「已经在跑的会话」：agents 服务是**可选**的，取不到就跳过。
      let agents = null;
      try {
        agents = optionalService(ctx, 'agents');
      } catch (error) {
        runtime.diagnose.agentsSkipReason = `agents unavailable: ${String(error)}`;
      }
      if (!agents || typeof agents.list !== 'function') {
        runtime.diagnose.agentsSkipReason = runtime.diagnose.agentsSkipReason ?? 'agents service unavailable';
      } else {
        try {
          const live = agents.list();
          for (const agent of Array.isArray(live) ? live : []) {
            try {
              installAgent(runtime, agent);
            } catch (error) {
              runtime.log.warn(`dsh-tool-visibility: 给已有会话补挂钩子失败（已忽略）：${String(error)}`);
            }
          }
        } catch (error) {
          runtime.diagnose.agentsSkipReason = `agents.list() failed: ${String(error)}`;
          runtime.log.warn(`dsh-tool-visibility: 枚举已有会话失败（已忽略）：${String(error)}`);
        }
      }

      const removeCreated = ctx.on('agent/created', (payload) => {
        try {
          installAgent(runtime, payload?.agent);
        } catch (error) {
          runtime.log.warn(`dsh-tool-visibility: 给新会话挂钩子失败（已忽略）：${String(error)}`);
        }
      });
      const removeDisposed = ctx.on('agent/disposed', (payload) => {
        try {
          uninstallAgent(runtime, payload?.agent);
        } catch { /* ignore */ }
        // 会话没了，它的收窄记录也该清掉（限制本身随作用域层一起消失）。
        try {
          runtime.restrictedAgents.delete(payload?.agent);
        } catch { /* ignore */ }
      });
      return () => {
        try { removeCreated(); } catch { /* ignore */ }
        try { removeDisposed(); } catch { /* ignore */ }
      };
    }, 'dsh-tool-visibility: session registry (bookkeeping only)')));
  } catch (error) {
    log.warn(`dsh-tool-visibility: 挂会话登记钩子失败（已忽略）：${String(error)}`);
  }

  // ①-b 会话级收窄 —— ★ **本宿主真正干活的那条路**。
  //
  //   真机读数钉死了这件事（2026-12-04 runtime.json）：组装那条路**每轮都在跑**
  //   （**历史**计数是几百，不是 0）但**一次都没收窄**（宿主给的 assembly 不带
  //   tools 数组），请求头里一个工具都没少。
  //   ⇒ 那条 assemble 路已**整条删掉**，本宿主只认下面这条 restrict。
  //
  //   改用宿主自己的做法（dsh-subagent/lib/index.js:395）：
  //   「childCtx.tools.restrict(composition.toolFilter)」——
  //   在**会话作用域**上一次性 deny 掉非常驻工具。
  //   作用点：宿主下一轮组装时，dsh-tools 的 provider 读的是 view(scope).visible
  //   （dsh-tools/lib/index.js:2802 + 3069），收窄后的清单自然就进去了。
  //
  //   ★ 时机很重要：必须**早于第一次组装**。所以：
  //     ① 新会话 → agent/created 事件（宿主创建会话时就派发）；
  //     ② 已在跑的会话 → agents.list() 逐个补；
  //     ③ 兜底 → agent/pre-step（每步都带 agent；漏掉的会话从第二步起生效）。
  try {
    track(reg('restrictHook', () => ctx.effect(() => {
      // 新会话：创建时就收窄。
      const removeCreated = ctx.on('agent/created', (payload) => {
        try {
          applyRestrict(runtime, payload?.agent, 'agent/created');
        } catch (error) {
          runtime.log.warn('dsh-tool-visibility: 给新会话收窄失败（已忽略）：' + String(error));
        }
      });
      // 已经在跑的会话：逐个补上。
      let agents = null;
      try {
        agents = optionalService(ctx, 'agents');
      } catch (error) {
        runtime.diagnose.agentsSkipReason = 'agents 读取失败：' + String(error);
      }
      if (!agents || typeof agents.list !== 'function') {
        runtime.diagnose.agentsSkipReason = runtime.diagnose.agentsSkipReason ?? 'agents 服务不可用';
      } else {
        try {
          const live = agents.list();
          const list = Array.isArray(live) ? live : [];
          runtime.diagnose.agentsSeen = list.length;
          for (const agent of list) {
            try {
              applyRestrict(runtime, agent, 'agents.list()');
            } catch (error) {
              runtime.log.warn('dsh-tool-visibility: 给已有会话收窄失败（已忽略）：' + String(error));
            }
          }
          if (list.length === 0) {
            // ★ 不许静默：列表为空本身就是一个**读数**
            //   （说明插件加载时还没有会话；新会话靠 agent/created 事件）。
            runtime.diagnose.agentsSkipReason =
              'agents.list() 返回 0 个会话（插件加载时还没有会话；新会话靠 agent/created 事件）';
          }
        } catch (error) {
          runtime.diagnose.agentsSkipReason = 'agents.list() 失败：' + String(error);
          runtime.log.warn('dsh-tool-visibility: 枚举已有会话失败（已忽略）：' + String(error));
        }
      }
      return () => {
        try { removeCreated(); } catch { /* ignore */ }
        for (const dispose of runtime.restrictDisposers.splice(0)) {
          try { dispose(); } catch { /* ignore */ }
        }
      };
    }, 'dsh-tool-visibility: restrict tools per agent scope')));
  } catch (error) {
    runtime.log.warn('dsh-tool-visibility: 挂 restrict 收窄失败（已忽略）：' + String(error));
  }

  // ② 观察工具调用 —— 只观察，永远 return next()。
  try {
    track(reg('preExecuteHook', () => ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
      try {
        const toolName = typeof exec?.name === 'string' ? exec.name.trim() : '';
        if (toolName) {
          const state = stateOf(exec?.agent);
          // ★ 主代理只读开关打开时：edit / write 对主代理已收起。直接调用时**照实说明**它被收起了、
          //   并给出两条改进路径（派子代理 / 走代理调用），而不是静默失败或悄悄放出来。
          //   ★ 仍然**放行**（return next()）：这一层没有拒绝权，而且「工具不存在」是宿主在
          //     组装阶段就挡掉的，走到这里说明它其实还看得见——那就让它成功，只是提示一次。
          // ★ 只在**主代理**身上提示：子代理的 edit / write 是**保留**的，
          //   给它一句「已收起、优先派子代理去做」会直接误导它（它自己就是子代理）。
          // ★★ 判据必须与 computeDenyList 的 hidesForMainAgent **逐条同条件**
          //   （packageResident / 主代理 / mainAgentReadOnly / 名单里有它）——
          //   两处口径不同 ⇒ 只读开关关着时（2026-12-05 task-54 起的默认状态），
          //   主代理直接调 edit 会收到一句「已收起、优先派子代理去做」的**假提示**：
          //   它明明看得见、也能调，却被推去派活 —— 那等于规则没去掉。
          const mainHidden = runtime.config?.packageResident !== false
            && isMainAgent(exec?.agent)
            && runtime.config?.mainAgentReadOnly !== false
            && mainAgentHiddenToolNames(runtime).includes(toolName);
          if (mainHidden) {
            state.pendingHints.push(hiddenToolHint(toolName));
          }
          // ★ 安全底线：模型凭记忆调了一个当前被收起的工具 —— 把它放出来，
          //   绝不允许因为「工具被收起来了」而拒绝这次调用。
          // ★★ 2026-12-06（用户拍板，task-71）：**这一段不再给任何提示，静默放行**。
          //   原来这里会 push 一句「先查 tool_visibility_list 清单」——
          //   但模型**记住了名字直接调**才是最省 token 的做法，提醒它再去查一遍清单
          //   等于让它把已经记住的东西再查一遍 ⇒ 整条提示删掉（放行判断照旧）。
        }
      } catch (error) {
        log.warn(`dsh-tool-visibility: 观察工具调用失败（已忽略）：${String(error)}`);
      }
      // ★ 永远放行：这一层没有拒绝权。
      return next();
    }), 'dsh-tool-visibility: observe tool calls')));
  } catch (error) {
    log.warn(`dsh-tool-visibility: 挂 tools/pre-execute 失败（已忽略）：${String(error)}`);
  }

  // ③ pre-step —— 补一次收窄（applyRestrict）+ 注入一次性唤起。
  //    必须 spread 原 decision，注入消息必须带 id。
  try {
    track(reg('preStepHook', () => ctx.effect(() => ctx.on('agent/pre-step', async (payload, next) => {
      // ★ 兜底：漏掉 agent/created 的会话，在这里补一次收窄。
      //   pre-step 每步都带 agent；补上的收窄从**下一步**的组装起生效
      //   （本宿主 assemble 在 pre-step 之前跑：dsh-agent-loop/lib/index.js:907 → :909）。
      try {
        applyRestrict(runtime, payload?.agent, 'agent/pre-step');
      } catch (error) {
        runtime.log.warn('dsh-tool-visibility: pre-step 补收窄失败（已忽略）：' + String(error));
      }
      const decision = await next();
      try {
        if (!decision || typeof decision !== 'object') return decision;
        if (decision.kind === 'reject') return decision;
        const messages = decision.messages;
        // messages 不是数组时原样返回（fail-open）。
        if (!Array.isArray(messages)) return decision;

        const state = stateOf(payload?.agent);
        const injected = [];

        // 一次性唤起（tool_visibility_list / tool_visibility_invoke）。
        while (state.pendingHints.length > 0) {
          const hint = state.pendingHints.shift();
          if (typeof hint === 'string' && hint.trim()) injected.push(makeInjectedMessage(hint));
        }

        if (injected.length === 0) return decision;
        // ★ 必须 spread 原 decision：只回 { messages } 会把一轮拆成多轮。
        return { ...decision, messages: [...messages, ...injected] };
      } catch (error) {
        log.warn(`dsh-tool-visibility: 注入提示失败（已放行原 decision）：${String(error)}`);
        return decision;
      }
    }), 'dsh-tool-visibility: pre-step')));
  } catch (error) {
    log.warn(`dsh-tool-visibility: 挂 agent/pre-step 失败（已忽略）：${String(error)}`);
  }

  // ★ 注册全部跑完后**再写一次** boot.json：这一次里的 diagnose.registrations
  // 才是「注册后的真实结果」（成功是 ok:true，失败带错误原文 + stack 前 600 字符）。
  writeBoot();

  // ★★ 再排一个**延后**的补写：cordis 的 ctx.effect 回调可能在 apply() 之后才跑，
  //   那时上面那次 writeBoot 记的还是「还没注册」的快照 —— 读数会骗人
  //   （曾经就骗过一次：registrations 里少了一项，看不出是没注册还是没跑）。
  //   setTimeout(0) 排在所有 effect 回调之后，届时 diagnose 里的真实结果才写进盘。
  setTimeout(() => {
    try { writeBoot(); } catch { /* 写不下去也不许影响插件 */ }
  }, 0);

  return () => { for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* ignore */ } } };
}
