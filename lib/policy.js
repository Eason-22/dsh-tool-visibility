/**
 * lib/policy.js — 常驻名单的判定层（纯逻辑，零 IO）
 *
 * ⚠️ **这一层现在基本不参与「收不收工具」的判定了**（2026-12-04 / 2026-12-05 两轮改动）：
 *   可见性**只由用户在设置页勾选决定** —— 勾选的包/工具 + 按名字常驻的名单（residentTools）
 *   + 本插件自己的元工具；真正的判定与收窄在 lib/index.js 的
 *   computeDenyList()。调用次数统计**只用来在设置页显示**，**不参与判定**
 *   （统计式判定 decide() 已于 2026-12-05 从收窄链路上整条摘掉）。
 *
 * 四条设计约束（**前两条已失效**，留着只为标明历史口径，免得再被当成现行承诺）：
 *   1. ~~**保护名单永远赢**~~ → **已失效**（自 2026-12-04 起只用于诊断，不参与「收不收」）。
 *      保护名单**不保证**不被收：可见性只看勾选 —— 你勾掉 `edit` / `write`，它们就会被收。
 *      结构上收不掉的只有：本插件自己的两个元工具（tool_visibility_list / tool_visibility_invoke）
 *      + 宿主不让收的那些（**由宿主报错告诉我们是谁**，代码里不写死任何工具名）。
 *   2. ~~**没有数据就不收**~~ → **已失效**（统计早已不参与判定）。
 *      现在的口径是：「常驻与否只由设置页勾选决定；统计文件缺失 / 损坏 / 过期
 *      **不改变任何工具的可见性**」。
 *   3. **任何输入都不抛错**：配置写错、统计数据损坏、工具名是空的 —— 全部按「常驻」兜底。**仍然成立**。
 *   4. **只读**：本文件不写盘、不改状态；落盘与接线在 index.js。**仍然成立**。
 *
 * @module dsh-tool-visibility/policy
 */

// ★ MAIN_AGENT_HIDDEN 的唯一出处是 lib/packages.js（lib/index.js 也从那儿取）——
//   这里 import 一下，是为了让「主代理收起名单」的默认值只存一份，不复制字面量。
//   packages.js 不 import 任何东西 ⇒ 没有循环依赖。
import { MAIN_AGENT_HIDDEN, resolveOwner, DEFAULT_RESIDENT_PACKAGES } from './packages.js';

// ★ 本地退路（自己写 <dataDir>/config.json）要碰磁盘 —— 只用这三个 node 内置模块，无第三方依赖。
//   为什么放在本文件：normalizeConfig() 是「宿主配置 → 内部形状」的唯一入口，合并必须发生在这里，
//   否则会出现「两份配置」（宿主一份、本地一份）互相打架。
//   ★ 浏览器半侧**不包含本文件的源码** —— scripts/build-settings-client.mjs 只把 DEFAULTS 内联进
//   lib/client.js，所以这里的 node: 导入不会流到浏览器里（settings-page.js 的 import 会被剥掉）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 代理工具名（**唯一出处**）—— 「按名字代理执行一个被收起的工具」的那个元工具。
 *
 * ★ 为什么这个常量住在 policy.js（2026-12-11，bug 1「代理调用一次都没算到真实工具头上」）：
 *   lib/tool-usage-stats.js 要靠它认出「这一条 tool/call 是代理调用」——
 *   代理调用在会话日志里**只有一条** tool/call（名字就是代理工具自己），
 *   被代理的真实工具名藏在 `arguments` 里、宿主**不为它另发** tool/call
 *   ⇒ 统计必须**两边都记**：代理工具一笔、被代理的真实工具再一笔。
 *   既然判定层要认它、统计层也要认它，就放在**名字与口径的出处**这里；
 *   别的模块要认「这就是代理工具」**一律从这里 import**，不许再抄一遍字面量。
 *
 * ★ 为什么这样加**不拖慢统计、也不绕成环**（2026-12-11 评估过）：
 *   ① 依赖方向：policy.js → packages.js → official-bundles.js；
 *      这三个文件**都不 import tool-usage-stats.js**（只有 lib/index.js import 它）⇒ **无环**。
 *   ② 开销：policy.js / packages.js / official-bundles.js 的顶层只有常量与函数声明
 *      （packages.js 顶层没有任何 IO）⇒ import 成本只是一次性模块加载；
 *      统计本身仍然是**纯 node 侧**、不经宿主。
 */
export const PROXY_TOOL_NAME = 'tool_visibility_invoke';

/**
 * ★★★ 保护名单机制（2026-12-02，task-81）★★★ —— **按包，不按工具名**
 *
 * 「永不被收」的工具**不写工具名**，而是写**包名**：
 *   ① PROTECT_PACKAGES     —— 几个包名；每个包**当前注册的所有工具**自动受保护。
 *   ② PROTECT_HOST_TOOLS   —— 极小的宿主原生名单（这些工具**没有插件归属**，只能写名字）。
 *   ③ PROTECT_HOST_PREFIXES —— 宿主**原生挂载**的工具族前缀（同样没有插件归属）。
 *
 * ★ 为什么不能写工具名（这就是本机制存在的全部理由）：
 *   工具改名 / 插件改版之后，手写名单会**静默过期** —— 名单看着在保护，
 *   实际保护的是几个**早就不存在**的名字，而真正在用的工具**一个都没被保护**。
 *   真实事故：目标契约插件改了工具名，名单里那 15 个旧名全成了死名字，
 *   真正在用的 6 个工具反而没人管（用户当场指出：「目标插件现在应该只有 6 个工具」）。
 *   按**包**写就不会过期：包名不随工具改名而变 ⇒ 换个人装、换个时间，它自己还是对的。
 *
 * ★ 怎么展开（运行时算，接线在 lib/index.js）：
 *   用 lib/packages.js 的 resolveOwner() 把每个工具算到它**真正所属的包**，
 *   归属包在 PROTECT_PACKAGES 里 ⇒ 该工具受保护。
 *   目标契约那 6 个工具就是这么自动进来的 —— **代码里不出现它们的名字**。
 *
 * ★★ 不要退回去手写工具名 ★★（换个人读到这段时必须知道）：
 *   那样做等于把「名单会过期」这个病原样请回来，而且症状一模一样、还更难发现。
 *   要新增一个受保护的插件   ⇒ 在 PROTECT_PACKAGES 加**包名**（一行）。
 *   要新增一个宿主原生工具   ⇒ 在 PROTECT_HOST_TOOLS 加名字（那种确实没有包归属）。
 *   改完跑 `node scripts/verify-protect-list.mjs` —— 对不上它会红，并点名告诉你怎么改。
 */

/**
 * 受保护的**包**。每个包当前注册的所有工具都受保护。
 *
 * ★ 这里写的是**包名**，不是工具名 —— 包名不会因为插件改工具名而过期。
 */
export const PROTECT_PACKAGES = Object.freeze(
  // ★ 它就是「常驻包策略」本身（DEFAULT_RESIDENT_PACKAGES）—— **一份政策，一个出处**。
  //
  //   ★★ 为什么不能另起一份名单（2026-12-02 task-82 的真机事故）：
  //     这里原来单独列了 8 个包（含 dsh-intake-gate / dsh-native-team-shell /
  //     dsh-secret-vault / dsh-autorestart / dsh-before-code），而常驻包策略只有 4 个。
  //     两份政策不一致 ⇒ 保护集合把**多出来的 43 个工具**也护住了
  //     （intake_* / native_team_* / vault_* / continuum_* / debug_* …），
  //     而那 43 个在改前是**非常驻**的（lib/packages.js 里写明「改前改后都是非常驻」）。
  //     结果：插件**一个工具都收不起来**，省 token 从 10633 掉到 0。
  //
  //   ★ dsh-ops 不在这里：它是 host facet（工具挂给**宿主**注册 ⇒ 归属算出来是「宿主牌子」），
  //     按包展开不出东西 —— 它靠 PROTECT_HOST_PREFIXES 的族前缀认。
  [
    ...DEFAULT_RESIDENT_PACKAGES.filter((pkg) => pkg !== 'dsh-ops'),
    // ★ dsh-autorestart：自愈（continuum_apply / continuum_recover_now / continuum_handoff …）。
    //   旧的手写保护名单里护着 continuum_apply —— 会话卡住时它是唯一的自救通路，
    //   收了就再也够不着（本插件现在没有「取回工具」这个动作，只有 tool_visibility_invoke 能代理调用）。
    //   它整包只有 8 个工具，全护住代价可接受（真正吃 token 的是那 43 个，见上面的教训）。
    'dsh-autorestart',
  ]
    .map((name) => String(name || '').trim())
    .filter(Boolean),
);

/**
 * 受保护包的快速查询表（**唯一出处** —— lib/index.js 从这儿取，不要另建一份）。
 */
const PROTECT_PACKAGE_SET = new Set(PROTECT_PACKAGES);

/**
 * 受保护的**宿主原生工具**（**没有插件归属**，只能写名字）。
 *
 * ★ 只有这 5 个：文件写入（子代理靠它干活）、任务清单、回答用户、技能加载。
 *   目标契约那 6 个工具**不在这里** —— 它们靠 PROTECT_PACKAGES 里的包自动进来。
 */
export const PROTECT_HOST_TOOLS = Object.freeze([
  'edit',
  'write',
  'todo_write',
  'ask_user_question',
  'skill',
].map((name) => name.trim()).filter(Boolean));

/**
 * ★ 「收不掉」的名单**只有一处**：锁（lib/packages.js 的 LOCKED_TOOL_NAMES + 前缀规则）。
 *
 * ★ 历史（别再走回头路）：
 *   2026-12-05（task-52）这里曾有一份「5 个受保护工具永不收起」的机制
 *   （edit / write / todo_write / ask_user_question / skill）——
 *   它把「保护」的优先级提到用户名单之上，压住了用户「不勾就收起」的自主权。
 *   2026-12-06 用户拍板**回退**（task-56）：
 *   现在**只有锁名单里的那 3 个**（tool_visibility_list / tool_visibility_invoke /
 *   ask_user_question）收不掉；其余受保护工具与普通工具**一样由用户勾选决定**。
 *   ⇒ 「可见集计算」与「代理调用拒绝」现在**都以锁名单为唯一口径**。
 *
 * ★ 边界（不许越界）：
 *   · 不碰 MAIN_AGENT_HIDDEN（那是「主代理隐藏」，另一种语义，单独那条路）。
 *   · 不改保险库的校验逻辑，也不补发任何合成事件（那等于伪造同意凭据）。
 */

/**
 * 受保护的**宿主原生工具族前缀**（宿主自己挂载的，归属判定算不出包名）。
 *
 * ★ dsh-ops 是 host facet：它把工具挂给**宿主**注册，所以归属算出来是「宿主牌子」，
 *   没有包名可依据 —— 只能按**族**认。写前缀而不是写全名：
 *   族内改名（ops_bash → ops_shell）不会失效。
 */
export const PROTECT_HOST_PREFIXES = Object.freeze([
  'ops_',
].map((name) => name.trim()).filter(Boolean));

/**
 * 永不被收起来的工具（**显式**那一部分：没有包归属的那些）。
 * 命中即常驻，任何名单都压不住它。
 *
 * ★ 它现在**只是保护集合的一部分**：插件自带的工具走 PROTECT_PACKAGES 展开，
 *   不在这里。完整集合 = PROTECT_HOST_TOOLS ∪ PROTECT_HOST_PREFIXES 命中的 ∪ 按包展开的。
 *   运行时接线见 lib/index.js 的 isProtectedTool()。
 */
export const PROTECT_TOOLS = Object.freeze([
  // 宿主原生那 5 个（没有插件归属，只能写名字；详见上面的机制说明）。
  'edit',
  'write',
  'todo_write',
  'ask_user_question',
  'skill',
].map((name) => name.trim()).filter(Boolean));

/** 保护名单的快速查询表（**只是显式那一部分**；完整的集合是运行时按包展开的）。 */
const PROTECT_SET = new Set(PROTECT_TOOLS);

/** 宿主原生那几条的快速查询表（同一个集合，另一个名字，给展开逻辑用）。 */
const PROTECT_HOST_TOOL_SET = new Set(PROTECT_HOST_TOOLS);

/**
 * 把「受保护的包」展开成「受保护的工具」。
 *
 * ★ 这是保护名单的**唯一**展开入口：包名 → 该包当前注册的所有工具。
 *   工具改名不用改这里 —— 归属是运行时算出来的（lib/packages.js 的 resolveOwner）。
 *
 * @param {object} input
 * @param {string[]} [input.packages]      要保护的包名（默认 PROTECT_PACKAGES）
 * @param {Map<string,string>|Record<string,string>} input.owners
 *        工具 → 归属包（算出来的，不是手写的）
 * @param {Iterable<string>} [input.knownPackages] 本机确实存在的包名（用来区分「包没装」和「包展开出 0 个工具」）
 * @returns {{tools: Set<string>, byPackage: Map<string,string[]>, errors: Array<{code:string,package:string,message:string}>}}
 */
export function expandProtectPackages({
  packages = PROTECT_PACKAGES,
  owners = new Map(),
  knownPackages = [],
} = {}) {
  const ownerOf = (tool) => {
    if (owners && typeof owners.get === 'function') return owners.get(tool) ?? null;
    if (owners && typeof owners === 'object') return owners[tool] ?? null;
    return null;
  };
  const known = new Set(knownPackages instanceof Set ? knownPackages : Array.from(knownPackages || []));
  const byPackage = new Map();
  const tools = new Set();
  const errors = [];

  const toolNames = owners instanceof Map ? [...owners.keys()] : Object.keys(owners || {});
  for (const tool of toolNames) {
    const owner = ownerOf(tool);
    if (!owner) continue;
    if (!byPackage.has(owner)) byPackage.set(owner, []);
    byPackage.get(owner).push(tool);
  }

  for (const pkg of packages) {
    const owned = byPackage.get(pkg) || [];
    if (owned.length === 0) {
      const code = known.has(pkg) ? 'package-empty' : 'package-missing';
      errors.push({
        code,
        package: pkg,
        message:
          `保护包「${pkg}」在当前工具表里展开出 0 个工具（${code === 'package-missing' ? '本机也没装这个包' : '包在，但它现在一个工具都没有'}）。`
          + `请打开 lib/policy.js 顶部的 PROTECT_PACKAGES 确认包名拼写，或把该插件装上再重启。`
          + `★ 不要改成写工具名：工具名会随插件改版过期，名单一旦过期就是「保护了一个不存在的东西」，`
          + `真正在用的工具反而没人保护（这正是本机制要消灭的那个病）。`,
      });
      continue;
    }
    for (const tool of owned) tools.add(tool);
  }

  return { tools, byPackage, errors };
}

/**
 * 判断一个工具**是不是受保护的**（**唯一的一份实现** —— 展开与逐个判定必须一致）。
 *
 * ★ 三个来源，缺一不可：
 *   ① 宿主原生工具（PROTECT_HOST_TOOLS）—— 没有插件归属，只能写名字；
 *   ② 宿主原生工具族前缀（PROTECT_HOST_PREFIXES）—— 宿主挂载的，归属算不出包名；
 *   ③ 按包展开（PROTECT_PACKAGES × 运行时归属）—— 主力。
 *
 * ★ 2026-12-07（task-3）：这里原来还有第 ④ 个来源「宿主声明始终常驻的内置工具」——
 *   它读的是一张写死的「工具名 → 归属包」表上的 alwaysResident 字段，
 *   而那个字段**早就不存在**（那条路 2026-12-05 task-36 就撤了）⇒ 恒为假，已删。
 *
 * @param {string} name
 * @param {Map<string,string>|null} [owners] 工具 → 归属包；不给就现算
 * @returns {boolean}
 */
export function isProtectedToolName(name, owners = null) {
  const toolName = String(name || '').trim();
  if (!toolName) return false;
  if (PROTECT_HOST_TOOL_SET.has(toolName)) return true;
  for (const prefix of PROTECT_HOST_PREFIXES) {
    if (toolName.startsWith(prefix)) return true;
  }
  const owner = owners && typeof owners.get === 'function'
    ? owners.get(toolName)
    : resolveOwner(toolName, null).owner;
  return owner != null && PROTECT_PACKAGE_SET.has(owner);
}

/**
 * 算出保护集合（**纯函数**：不碰磁盘）。
 *
 * ★ 三个来源：宿主原生那几条 + 宿主原生工具族前缀 + **按包展开**。
 *   「按包展开」是主力：包名不随工具改名而过期，所以机制自己保持正确。
 *
 * @param {object} input
 * @param {Map<string,string>|Record<string,string>} input.owners 工具 → 归属包
 * @param {Iterable<string>} input.toolNames                 当前工具表里的全部工具名
 * @param {string[]} [input.packages]                       受保护的包（默认 PROTECT_PACKAGES）
 * @param {string[]} [input.hostTools]                      宿主原生工具（默认 PROTECT_HOST_TOOLS）
 * @param {string[]} [input.hostPrefixes]                   宿主原生工具族前缀（默认 PROTECT_HOST_PREFIXES）
 * @param {Iterable<string>} [input.knownPackages]              **本机装着的**包名（可选）。
 *        给了它才能区分「包没装」（package-missing）与「包在但一个工具都没有」（package-empty）——
 *        运行时（lib/index.js）手里有这份清单，自检没有就退化成「只看归属里出现过没有」。
 * @returns {{tools: Set<string>, byPackage: Map<string,string[]>, errors: Array<object>}}
 */
export function protectedToolsFrom({
  owners = new Map(),
  toolNames = [],
  packages = PROTECT_PACKAGES,
  hostTools = PROTECT_HOST_TOOLS,
  hostPrefixes = PROTECT_HOST_PREFIXES,
  knownPackages = null,
} = {}) {
  const ownerEntries = owners instanceof Map ? [...owners.entries()] : Object.entries(owners || {});
  const known = new Set(ownerEntries.map(([, owner]) => owner).filter(Boolean));
  if (knownPackages) {
    for (const name of knownPackages) {
      if (typeof name === 'string' && name) known.add(name);
    }
  }
  const expanded = expandProtectPackages({ packages, owners, knownPackages: known });
  const hostSet = new Set(hostTools);
  for (const name of toolNames) {
    if (typeof name !== 'string' || !name) continue;
    if (hostSet.has(name)) { expanded.tools.add(name); continue; }
    for (const prefix of hostPrefixes) {
      if (name.startsWith(prefix)) { expanded.tools.add(name); break; }
    }
  }
  return expanded;
}

/**
 * 从**磁盘**算出「当前真实的保护集合」（自检用；不依赖宿主运行时）。
 *
 * ★ 为什么要有这个入口：保护集合现在分两部分 ——
 *   ① 按包展开（归属是**扫出来的**）
 *   ② 宿主原生那几条 + 宿主原生工具族前缀
 *   自检脚本要拿到**同一份**答案，就必须走同一条路（不能自己再抄一份名单）。
 *
 * ★ 中间产物落在**临时目录** —— 不写真机 storages。
 *
 * @param {{dataDir?: string}} [options]
 * @returns {{tools: Set<string>, byPackage: Map<string,string[]>, errors: Array<object>,
 *            toolNames: Set<string>, owners: Map<string,string|null>, knownPackages: Set<string>,
 *            error?: string}}
 */
export async function loadProtectedTools(options = {}) {
  const { locateProfileDir, resolveInstalledPackages, loadOwnership } = await import('./tool-ownership.js');
  // ★ locateProfileDir 只返回**第一个**候选 —— 那个候选不一定装着插件
  //   （本仓是 link 装的，仓库路径往上走会先撞上工作区的 node_modules）。
  //   所以这里逐个候选试，**谁真装得出包就用谁**。
  const candidates = [];
  const located = locateProfileDir();
  if (located && located.nodeModules) candidates.push(located.nodeModules);
  try {
    const profilesDir = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'profiles');
    for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      candidates.push(path.join(profilesDir, entry.name, 'node_modules'));
    }
  } catch { /* 读不到 profiles 目录就只剩前面的候选 */ }
  let installed = null;
  for (const nodeModules of candidates) {
    const candidate = resolveInstalledPackages({ nodeModules });
    if (candidate && Array.isArray(candidate.packages) && candidate.packages.length > 0) { installed = candidate; break; }
  }
  if (!installed) {
    return { tools: new Set(), byPackage: new Map(), errors: [], toolNames: new Set(), owners: new Map(), knownPackages: new Set(),
      error: '定位不到装着插件的 profile/node_modules（本机没装插件？），算不出真实工具表' };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-protect-'));
  let ownership;
  try {
    ownership = loadOwnership({ dataDir: options.dataDir || tmpDir, packages: installed.packages, log: null });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 临时目录清不掉也不影响结论 */ }
  }
  const toolNames = new Set();
  for (const name of Object.keys(ownership.tools || {})) toolNames.add(name);
  for (const name of Object.keys(ownership.hostPackageTools || {})) toolNames.add(name);
  for (const name of ownership.hostToolNames || []) toolNames.add(name);
  const owners = new Map();
  for (const name of toolNames) owners.set(name, resolveOwner(name, null, ownership).owner);
  const knownPackages = new Set(installed.packages.map((p) => p.name).filter(Boolean));

  const expanded = protectedToolsFrom({ owners, toolNames });
  return { ...expanded, toolNames, owners, knownPackages };
}

/** 判定用的默认值（配置里缺哪一项就用哪一项）。 */
export const DEFAULTS = Object.freeze({
  enabled: true,
  narrow: true,
  dataDir: '',
  // ★★ 2026-12-06（单 1「删死代码」）：`resident` 这个键**整条删掉**了 ——
  //   它跟 residentTools 功能重复（都是「按名字常驻」），用户面**只留 residentTools 一个字段**。
  //   读时迁移那套代码**也已删除**（2026-12-07 用户拍板：没有老用户，不留升级路径）。
  //   下面凡提到 resident / residentTools / residentPackages 的注释都是历史记录，不要再照着实现。
  // ★ v4（2026-11-30 用户拍板）：按插件包常驻
  //   ★ 关掉它**没有**「退回统计式名单」那条退路（那条路 2026-12-05 已整条删掉）：
  //     packageMode=false ⇒ packageVisible 直接为空 ⇒ 只剩「手动常驻名单 + 我们的元工具」可见，
  //     其余工具**几乎全部收起**。想一个都不收，用 narrow:false。
  packageResident: true,          // 开：按包划常驻（关掉 = 不按包算常驻 ⇒ 几乎全收）
  // ★★ 2026-12-04（task-18）：residentPackages 装的是**工具名前缀**（codekg_ / ops_ / …），
  //   不是包名。老配置里的包名在**读的时候**换算成前缀（lib/packages.js 的
  //   resolveResidentSelection），**profile 文件一个字都不改**。
  // ★★★ 2026-12-07（task-29）：**收起名单**是判定的唯一真相 ——
  //   不在名单里 = 常驻；**新装的工具默认常驻**（用户拍板）。
  //   老口径的两个白名单（residentPackages / residentTools）连同那套读时换算已整段删除。
  hiddenTools: Object.freeze([]),       // 空 = 一个都不收起（= 全部常驻）
  // ★★ 2026-12-07（task-31，用户拍板）：**新出现的工具默认怎么处理**。
  //   true  = 默认**常驻**（看不见 ⇒ 不收起）—— 与现在的行为完全一样；
  //   false = 默认**收起**（模型看不见，走代理能调）。
  //   ★ 只影响「第一次出现的工具名」：以前就见过的工具、以及**改名**（新名沿用旧名状态）**都不动**。
  //   ★ 它**有**明确的默认值（与 hiddenTools 不同）⇒ 老配置里没有这个键 ⇒ 取 true ⇒ 行为不变。
  defaultNewToolResident: true,
  // ★★ 2026-12-07（task-24，用户拍板）：**收起名单**，判定的唯一真相。
  //   为什么不沿用上面两个白名单：白名单下「新装的工具不在名单里」= 收起，
  //   而用户拍板「新装的工具默认常驻」⇒ 只能反过来记「收起了谁」。
  //   ★★★ 它**故意不在这张默认值表里**（不写 `hiddenTools: []`）：
  //     判定层（lib/packages.js 的 resolveResidentSelection）靠「这个键**在不在**」区分两件事：
  //       · 键不存在 ⇒ 老配置还没迁移 ⇒ 走 residentPackages/residentTools 换算
  //       · 键存在、值是 []  ⇒ 用户明确存下「一个都不收起」（全部常驻）
  //     如果这里给它一个默认 []，宿主会把它灌进每份配置 ⇒ 判定层永远以为「已经迁移过」
  //     ⇒ 老配置的换算永远不跑 ⇒ 收起名单恒空 ⇒ 所有工具都常驻。
  //     （这个坑我在这一轮真踩过：加完默认值，那几条判定自检立刻回红。）
  packageOverrides: Object.freeze({}),  // 工具名 -> 包名的手工归类
  // ★★ 2026-12-05（task-54，用户拍板）：「主代理只读」这条特殊规则**默认关闭**。
  //   用户原话：「这个设计有点过于特殊了，你去掉这个规则吧」。
  //   ★ **键保留**（高级用户还能自己打开），只是默认值从 true 改成 false：
  //     false = 主代理与子代理一样，edit / write 照常看得见、照常能直接调。
  mainAgentReadOnly: false,
  // ★ 空 = 用 MAIN_AGENT_HIDDEN（['edit','write']）。**这里写 []，不是「什么都不收起」** ——
  //   三个名单键的「空」怎么解析，统一写在下面 EMPTY_MEANS_DEFAULT 表 + nameListOrDefault() 里。
  //   ★ 这份名单**只在上面的只读开关打开时才生效**（默认关闭 ⇒ 这份名单不产生任何效果）。
  //   （本表的**值**会被 scripts/build-settings-client.mjs 内联进生成物 lib/client.js ——
  //     改了值必须重跑 `node scripts/build-settings-client.mjs`，否则生成物与源码不同步。）
  mainAgentHidden: Object.freeze([]),
  // ★★ 2026-12-14（t20，用户拍板）：**能力目录那一段的 token 预算**（合计上限）。
  //   参考 MiniMax Code 的量级（约 2000）。目录整段超过它 ⇒ 从后往前的组**整组折叠**
  //   （要么整组全展开、要么整组只给数量 + 名字，绝不出「展开一半」）——
  //   规则写在 lib/index.js 的 buildCapabilityCatalog 里。
  //   ★ 它**不进设置页表单**（不是 .volatile 叶子）：这是给高级用户手改配置用的旋钮。
  catalogTokenBudget: 2000,
});

/**
 * 三个名单键的「空 = 用默认值」默认值表（**方案 A：空数组 = 用默认，不是「一个都不收」**）。
 *
 * ★ 为什么统一成「空 = 用默认」（这条曾经注释与实现相反，是白勾类 bug 的温床）：
 *   1. lib/packages.js 的 isResident() 早就是这么判的：
 *        `Array.isArray(cfg.residentTools) && cfg.residentTools.length ? cfg.residentTools : DEFAULT_RESIDENT_TOOLS`
 *      —— 在那份判定里，空数组**就是**「用默认名单」。本文件若反过来（空 = 全不收），
 *      两边语义打架，配置写了等于没写。
 *   2. 「真的一个都不常驻」另有表达（lib/settings-page.js 的 NONE_SENTINEL = '__none__' 哨兵、
 *      以及插件包只留锁定包）—— 哨兵正是**因为**空数组表示「用默认」才存在的。
 *      换句话说：哨兵与方案 A 不打架，它是方案 A 留出来的那个「显式表达全关」的口子。
 *   3. 反过来（方案 B：空 = 全关）的话，用户在设置页把勾选清空 = 静默关掉「主代理只读」这条规则，
 *      而页面看上去一切正常 —— 又是一种「能点能存不生效」。
 *
 * 表里的三份默认值各有出处：
 *   - residentPackages / residentTools：空数组，由 lib/packages.js 的 isResident() 解析成
 *     DEFAULT_RESIDENT_PACKAGES / DEFAULT_RESIDENT_TOOLS（那边是既有判定，本单改不了也不该改）。
 *   - mainAgentHidden：MAIN_AGENT_HIDDEN（['edit','write']）。**为什么在本层展开成具体名单**：
 *     lib/index.js 的 mainAgentHiddenToolNames() 只在「不是数组」时才回落 MAIN_AGENT_HIDDEN，
 *     而 normalizeConfig 一定产出数组 ⇒ 空数组会被它当成「什么都不收起」，
 *     「主代理只读」这个功能会**静默失效**。所以由本层兜住。
 *     ★ 这份名单**只在只读开关打开时才起作用**（2026-12-05 task-54 起默认关闭）——
 *       所以「名单是空的 / 名单有内容」都不影响默认行为，只影响**手动打开开关后**收起哪些。
 */
const EMPTY_MEANS_DEFAULT = Object.freeze({
  mainAgentHidden: MAIN_AGENT_HIDDEN,
});

/** 粗估 token：中英混排的 JSON 大致 3.5 个字符一个 token。 */
const CHARS_PER_TOKEN = 3.5;

/**
 * 粗估一段文本占多少 token —— **按字符数**估（不是字节数）。
 *
 * ★ 参数名从 `bytes` 改成 `chars`（t34，F2）：它拿到的**一直是字符数**
 *   （调用方传 `text.length`）—— 原来那个名字会让人以为乘了 UTF-8 字节，
 *   于是「中文说明多的目录」到底算得准不准就没法从签名上看出来。
 * ★ 口径（如实）：**3.5 字符 ≈ 1 token**，中英一律这么算。
 *   这对英文/ASCII 偏保守（实际约 4 字符/token），对中文**偏低**（中文通常 1~1.5 字/token）。
 *   所以它是**粗估**：`CATALOG_TOKEN_BUDGET` 那条预算判据用的是同一个函数，
 *   **不会超估**（它只会让人以为还有余量）。
 *   ★ 为什么不在这个函数里按 CJK 加权：policy 的展示口径（verify-policy 的
 *     「estimateTokens(350) ≈ 100」）与它绑在一起，改口径会同时改掉展示数字。
 *     要真按 token 计费得引入 tokenizer，那是另一个量级的事 —— 这里只把**口径写明**。
 *
 * @param {number} chars **字符数**（JS 字符串 .length；不是字节数）
 * @returns {number}
 */
export function estimateTokens(chars) {
  const size = Number(chars);
  if (!Number.isFinite(size) || size <= 0) return 0;
  return Math.round(size / CHARS_PER_TOKEN);
}

/** 字符串归一：非字符串/空白一律返回空串，调用方据此跳过。 */
function asName(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 把只有一个 `*` 通配的写法编译成匹配函数。
 * 只支持「结尾一个 *」或「中间一个 *」；不做正则，坏输入一律按字面量匹配。
 * @param {string} pattern
 * @returns {(name: string) => boolean}
 */
export function compilePattern(pattern) {
  const text = asName(pattern);
  if (!text) return () => false;
  if (text === '*') return () => true;
  if (!text.includes('*')) return (name) => name === text;
  const escaped = text
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  let regex;
  try {
    regex = new RegExp(`^${escaped}$`);
  } catch {
    return (name) => name === text;
  }
  return (name) => regex.test(name);
}

/**
 * 把一串名字/通配编译成「是否命中」的判定器。
 * @param {readonly string[] | undefined} patterns
 * @returns {(name: string) => boolean}
 */
export function toMatcher(patterns) {
  const list = Array.isArray(patterns) ? patterns.map(compilePattern).filter(Boolean) : [];
  if (list.length === 0) return () => false;
  return (name) => list.some((match) => match(name));
}

/** 只收非空字符串，去重并 trim；其它类型直接丢弃（配置写坏不该让插件加载失败）。 */
function nameList(raw, label, log) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    if (typeof log?.warn === 'function') log.warn(`dsh-tool-visibility: ${label} 被忽略（收到 ${typeof raw}）：只接受字符串数组`);
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const name = asName(item);
    if (!name || name.includes(' ')) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/**
 * 名单类配置（常驻包 / 常驻工具 / 主代理收起）：只收非空字符串（去重、trim），
 * 并且**空数组 = 用默认值**（方案 A，见 EMPTY_MEANS_DEFAULT 的说明）。
 *
 * 与 nameList() 的区别只有一个：nameList() 把空名单当「空名单」交出去（显式 resident/dynamic 用的是它），
 * 本函数把空名单当「没配」→ 回落默认值。**别把这两个混用。**
 *
 * ⚠ '__none__' 哨兵（lib/settings-page.js 的 NONE_SENTINEL）要**原样保留**：
 *   它不是真工具名，而是「一个都不常驻」的显式表达；被过滤掉就等于把「全关」变回「用默认」。
 *
 * @param {unknown} raw
 * @param {string} label 配置键名（写日志用）
 * @param {readonly string[]} fallback 缺省 / 非法 / 空数组时用这份
 * @param {{ warn?: (message: string) => void }} [log]
 * @returns {string[]}
 */
function nameListOrDefault(raw, label, fallback, log) {
  if (raw === undefined || raw === null) return [...fallback];
  if (!Array.isArray(raw)) {
    if (typeof log?.warn === 'function') log.warn(`dsh-tool-visibility: ${label} 被忽略（收到 ${typeof raw}）：只接受字符串数组`);
    return [...fallback];
  }
  const list = nameList(raw, label, log);
  return list.length ? list : [...fallback];
}

/**
 * 正整数配置项：只认**正的整数**（≥1）；其它一律回落默认值。
 *
 * ★ 为什么不接受 0 / 负数 / 小数：见 normalizeConfig 里 catalogTokenBudget 的说明 ——
 *   「预算 0」等于关掉目录，不该被一个手滑的 0 触发。小数没有意义（token 是整数）。
 *
 * @param {unknown} raw
 * @param {number} fallback
 * @returns {number}
 */
function positiveIntOr(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * 归类表（工具名 -> 包名）：必须是普通对象；数组 / 字符串 / 数字等一律当空表。
 * @param {unknown} raw
 * @param {string} label
 * @param {{ warn?: (message: string) => void }} [log]
 * @returns {Record<string, string>}
 */
function plainObject(raw, label, log) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    if (typeof log?.warn === 'function') log.warn(`dsh-tool-visibility: ${label} 被忽略（收到 ${Array.isArray(raw) ? 'array' : typeof raw}）：只接受对象`);
    return {};
  }
  return { ...raw };
}

/**
 * 把插件配置规整成内部形状。**永不抛错**：任何一项写错都只回落默认值。
 *
 * ★★ 2026-12-06（单 1「删死代码」）：**老字段 `resident` 不再是独立的一份名单** ——
 *   它跟 residentTools 功能重复（都是「按名字常驻」），用户面只留 residentTools 一个字段。
 *   老配置里的值**在读的时候**并进 residentTools（见下面的迁移），profile 一个字都不用改。
 *
 * @param {Record<string, unknown>} raw
 * @param {{ warn?: (message: string) => void }} [log]
 * @returns {{enabled: boolean, narrow: boolean, dataDir: string, packageResident: boolean, residentPackages: string[], residentTools: string[], packageOverrides: Record<string, string>, mainAgentReadOnly: boolean, mainAgentHidden: string[]}}
 */
export function normalizeConfig(raw, log) {
  const source = raw && typeof raw === 'object' ? raw : {};
  // ★★ 老字段（手动常驻名单）：**只在读的时候**取一次，用完就并进 residentTools。
  //   这一行是**迁移点**，不是「第二份名单」—— 判定层看不到它，运行时配置里也没有它。
  const config = {
    enabled: source.enabled !== false,
    narrow: source.narrow !== false,
    dataDir: typeof source.dataDir === 'string' ? source.dataDir.trim() : '',
    // ★★ 这六个键以前**没被搬**（task-32 修的就是这个）：设置页把勾选写进配置，
    //   行为判断却从 runtime.config 读不到 —— 「页面能点、能存、不生效」（白勾）。
    //   现在每个键都搬到位：要么是配置里的值，要么是明确的默认值（不再靠 undefined 碰运气回落）。
    //   布尔项沿用上面三项的写法：只有明确的 false 才关掉；没配 / 写成别的类型都按默认 true 处理。
    packageResident: source.packageResident !== false,
    // ★ 收起名单（**唯一真相**）：不在里面 = 常驻；没有这个键 = 空集 = 一个都不收起。
    hiddenTools: nameListOrDefault(source.hiddenTools, 'hiddenTools', DEFAULTS.hiddenTools, log),
    // ★★ 新工具默认值（task-31）：只有**明确的 false** 才改成「默认收起」；
    //   没配 / 写成别的类型 ⇒ 默认 true（常驻）⇒ 老配置的行为一个字都不变。
    defaultNewToolResident: source.defaultNewToolResident !== false,
    packageOverrides: plainObject(source.packageOverrides, 'packageOverrides', log),
    // ★★ 2026-12-05（task-54，用户拍板去掉「主代理收起 edit/write」这条特殊规则）：
    //   **只有显式 true 才开**。以前写的是 `!== false`（没配 = 开）—— 那是「默认开启」的老口径。
    //   ★ 为什么这里才是真正的默认开关（只改 schema 的 .default() 不够）：
    //     判定点（lib/index.js 的 hidesForMainAgent）读的是 runtime.config，
    //     而 runtime.config **就是本函数的产物**（lib/index.js 里 `config: normalized`）。
    //     宿主没把默认值灌下来时（配置项压根没出现），`undefined !== false` 会把它当「开着」。
    mainAgentReadOnly: source.mainAgentReadOnly === true,
    mainAgentHidden: nameListOrDefault(source.mainAgentHidden, 'mainAgentHidden', EMPTY_MEANS_DEFAULT.mainAgentHidden, log),
    // ★ 能力目录 token 预算（t20）：只认**正的整数**；写坏 / 没配 ⇒ 用默认值。
    //   为什么不接受 0 或负数：预算 ≤ 0 等于「目录整段不显示」——那是关掉能力的另一种说法，
    //   不该由「随手写了个 0」触发（要关目录请把工具都勾回来，或者干脆别收起它们）。
    catalogTokenBudget: positiveIntOr(source.catalogTokenBudget, DEFAULTS.catalogTokenBudget),
  };
  // ★ 本地退路的值补进来（**只动 hiddenTools 这一个键**）。
  //   每个字段「怎么解释」一个字没改 —— 只是多了一步「读文件后合并」，见下面 LOCAL_CONFIG_* 的说明。
  return applyLocalConfig(config, source, log);
}


/**
 * 把 audit 脚本产出的统计结果整理成判定要用的形状。
 *
 * 传入的 `raw` 形状（tools 是「工具名 -> {calls, sessions}」）：
 * `{ generatedAt, windowDays, totalSessions, tools: { "ops_bash": { calls: 11761, sessions: 210 } } }`
 *
 * 任何一项不认识都当「没有数据」处理 —— 判定层会因此退回「全部常驻」。
 * @param {unknown} raw
 * @returns {{generatedAt: string, windowDays: number, totalSessions: number, tools: Record<string, {calls: number, sessions: number}>} | null}
 */
export function normalizeLearned(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const source = /** @type {Record<string, unknown>} */ (raw);
  const toolsRaw = source.tools;
  if (!toolsRaw || typeof toolsRaw !== 'object') return null;
  const tools = {};
  for (const [key, value] of Object.entries(/** @type {Record<string, unknown>} */ (toolsRaw))) {
    const name = asName(key);
    if (!name || !value || typeof value !== 'object') continue;
    const entry = /** @type {Record<string, unknown>} */ (value);
    const calls = Number(entry.calls);
    const sessions = Number(entry.sessions);
    tools[name] = {
      calls: Number.isFinite(calls) && calls > 0 ? calls : 0,
      sessions: Number.isFinite(sessions) && sessions > 0 ? sessions : 0,
    };
  }
  const totalSessions = Number(source.totalSessions);
  return {
    generatedAt: typeof source.generatedAt === 'string' ? source.generatedAt : '',
    windowDays: Number.isFinite(Number(source.windowDays)) ? Number(source.windowDays) : 0,
    totalSessions: Number.isFinite(totalSessions) && totalSessions > 0 ? totalSessions : 0,
    tools,
  };
}

/**
 * 判定这次请求要把哪些工具收起来。
 *
 * ★★ 2026-12-05（task-37）：**统计式自动判定这条线整条删掉了**。
 *   原来的 autoPolicy / minCalls / minSessionRatio / dynamic 四个配置键，对「收不收工具」
 *   **完全无效**（可见性只由「勾选」决定，见 lib/index.js 的 computeDenyList），
 *   留着只会误导读代码的人和模型 ⇒ 键、规整项、判定分支、调用点全部删除。
 *   ⇒ 现在这一层只剩三件事：保护名单、显式常驻名单（residentTools）、narrow 总开关；
 *     `learned`（统计数据）**不再参与判定**，传进来也会被忽略。
 *
 * @param {object} input
 * @param {readonly string[]} input.toolNames 这次请求里模型可见的全部工具名
 * @param {ReturnType<typeof normalizeConfig>} input.config 规整后的配置
 * @returns {{resident: string[], hidden: Map<string, string>, protectedNames: string[], hiddenCount: number}}
 */
export function decide(input = {}) {
  const config = input.config && typeof input.config === 'object'
    ? { ...DEFAULTS, ...input.config }
    : { ...DEFAULTS };
  const names = [];
  const seen = new Set();
  for (const raw of Array.isArray(input.toolNames) ? input.toolNames : []) {
    const name = asName(raw);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }

  const resident = [];
  const hidden = new Map();
  const protectedNames = [];
  // ★ 保护集合**可以由调用方给**（运行时按包展开出来的那一份）；
  //   不给就退回显式那一份（宿主原生那 5 个）。
  const protectSet = input.protectedSet instanceof Set ? input.protectedSet : PROTECT_SET;
  // ★★★ 2026-12-07（task-29）：**收起名单是唯一真相** —— 不在里面 = 常驻。
  //   老口径那两个白名单（residentPackages / residentTools）已从配置里删掉。
  const hiddenSet = new Set(
    (Array.isArray(config.hiddenTools) ? config.hiddenTools : [])
      .filter((n) => typeof n === 'string' && n.trim()),
  );

  for (const name of names) {
    // ① 保护名单永远赢：任何名单都压不住它。
    if (protectSet.has(name)) {
      protectedNames.push(name);
      resident.push(name);
      continue;
    }
    // ② 不在收起名单里 ⇒ 常驻（新工具默认常驻）。
    if (!hiddenSet.has(name)) {
      resident.push(name);
      continue;
    }
    // ③ 总开关关掉 = 全部常驻。
    if (config.narrow !== true) {
      resident.push(name);
      continue;
    }
  }

    // ④ 统计式判定已删（2026-12-05 task-37）：既不在保护名单、也不在显式常驻名单里的工具，
    //   判定层**既不算常驻、也不算收起** —— 真正的可见性由 lib/index.js 的 computeDenyList
    //   按「收起名单」算，统计不参与。
  // `hiddenCount` 是**个数**（不是 token 数）——名字别再写成 savedTokens…，那会误导调用方。
  return { resident, hidden, protectedNames, hiddenCount: hidden.size };
}

/**
 * 一句话诊断：这份统计数据是怎么来的、够不够新。
 * ★ 这条注释原来指向一个**已经删掉**的「状态」工具；工具没了，函数还在用，
 *   所以这里只把过期的指向去掉，行为一行不动。
 * @param {ReturnType<typeof normalizeLearned>} learned
 * @param {Date} [now]
 */
export function describeLearned(learned, now = new Date()) {
  if (!learned) {
    return { ready: false, text: '还没有统计数据 —— 判定按「全部常驻」处理（不省 token，但绝不误收）。先跑 scripts/audit-tools.mjs。' };
  }
  const at = learned.generatedAt ? new Date(learned.generatedAt) : null;
  const ageHours = at && Number.isFinite(at.getTime()) ? Math.round(((now.getTime() - at.getTime()) / 3600000) * 10) / 10 : null;
  const stale = ageHours !== null && ageHours > 24 * 14;
  return {
    ready: true,
    generatedAt: learned.generatedAt,
    ageHours,
    stale,
    text: `统计于 ${learned.generatedAt || '未知时间'}（窗口 ${learned.windowDays} 天，${learned.totalSessions} 个会话）`
      + (stale ? ' —— 已超过两周，建议重跑 audit-tools.mjs 刷新' : ''),
  };
}

/* ───────────────────────── 本地退路：<dataDir>/config.json ───────────────────────── */

/**
 * 本地退路：设置页保存失败时，我们自己写一份配置文件，宿主下次装载插件时读它。
 *
 * ── 为什么需要它（2026-12-01 真机读数）────────────────────────────────────
 *   宿主 dsh-settings 的表单服务**只接受标了 `volatile` 的字段**
 *   （app.asar → @deepseek-ai/dsh-settings/src/schema.ts 的 volatileForm/isVolatilePath；
 *     写入时非 volatile 字段直接抛 `Config field "X" is not volatile`）。
 *   本插件 Config 里 residentPackages / residentTools **没有标 volatile** ⇒
 *   宿主表单这条路对本插件**永远走不通**（这就是设置页一直报「本部署没有接受这些值」的根因）。
 *   所以必须有一条**不依赖宿主表单**的通道 —— 就是这个文件。
 *
 * ── 抄的是谁 ───────────────────────────────────────────────────────────────
 *   原子写 + 坏文件备份：dsh-before-code/src/store.js 的 write() / read()
 *     （tmp 文件名带 pid → writeFileSync → renameSync；坏文件备份成 .broken-<时间戳>）
 *   读写合并 + 白名单：dsh-before-code/src/settings-route.js 的 readSavedSettings() / POST 处理器
 *     （只收白名单里的键；写之前先读旧的再合并）
 *
 * ── 两个来源会不会打架 ─────────────────────────────────────────────────────
 *   **不会**，规则是死的（见 applyLocalConfig）：
 *     宿主配置里这两个键已有非空值 → 以宿主为准（本地文件视为过期副本，不参与判定）；
 *     宿主没给 / 给的是空数组 → 用本地文件里的值。
 *   也就是说**同一时刻只有一个来源生效**，永远不存在「两份配置互相覆盖」。
 */

/** 本地退路的配置文件名（与 policy.json / boot.json 同级）。 */
export const LOCAL_CONFIG_FILE = 'config.json';

/** 本地退路只认这两个键 —— 就是设置页那两个勾选字段；别的键一律不收。 */
// ★★ 2026-12-07（task-31）：白名单跟着口径走 —— 加上 `defaultNewToolResident`
//   （新工具默认常驻还是默认收起那个开关）。
//   ★ 它是**布尔**项：下面 pickLocalValues / applyLocalConfig 已经能收布尔
//     （数组项按数组收、布尔项按布尔收，两类各走各的规则）。
export const LOCAL_CONFIG_KEYS = Object.freeze(['hiddenTools', 'defaultNewToolResident']);

/**
 * 数据目录：显式给了就用它；没给就用 <DSH_HOME>/storages/dsh-tool-visibility。
 * 与 lib/index.js 的 resolveDataDir() 同一口径（宿主进程里 DSH_PROFILE 不可靠，不拼 profile 子目录）。
 * @param {string} [dataDir]
 * @returns {string}
 */
export function resolveLocalDataDir(dataDir) {
  const explicit = typeof dataDir === 'string' ? dataDir.trim() : '';
  if (explicit) return explicit;
  const home = (process.env.DSH_HOME && process.env.DSH_HOME.trim()) || path.join(os.homedir(), '.dsh');
  return path.join(home, 'storages', 'dsh-tool-visibility');
}

/**
 * 本地退路配置文件的绝对路径。
 * @param {string} [dataDir]
 * @returns {string}
 */
export function localConfigPath(dataDir) {
  return path.join(resolveLocalDataDir(dataDir), LOCAL_CONFIG_FILE);
}

/**
 * 只保留白名单里的键：数组项收成字符串数组（去重、trim、丢空），布尔项原样收。
 * @param {unknown} raw
 * @returns {Record<string, string[]|boolean>}
 */
function pickLocalValues(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of LOCAL_CONFIG_KEYS) {
    const value = raw[key];
    // ★ 布尔项（defaultNewToolResident）：只认**真正的布尔**，原样搬过去。
    if (typeof value === 'boolean') { out[key] = value; continue; }
    if (!Array.isArray(value)) continue;
    out[key] = nameList(value, key, null);
  }
  return out;
}

/**
 * 读本地退路配置。读不到 / 坏了都按「没有本地配置」处理（fail-open），原因写进返回值。
 * 坏文件会备份成 `<file>.broken-<时间戳>`（抄 dsh-before-code/src/store.js 的 read()）。
 * @param {string} [dataDir]
 * @param {{ warn?: (message: string) => void }} [log]
 * @returns {{ok: boolean, path: string, values: Record<string, string[]|boolean>, error: string|null}}
 */
export function readLocalConfig(dataDir, log) {
  const file = localConfigPath(dataDir);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('不是对象');
    return { ok: true, path: file, values: pickLocalValues(parsed), error: null };
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: false, path: file, values: {}, error: null };
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.copyFileSync(file, `${file}.broken-${stamp}`);
    } catch {
      /* 备份失败不影响主流程 */
    }
    const message = error && error.message ? error.message : '未知错误';
    if (typeof log?.warn === 'function') {
      log.warn(`dsh-tool-visibility: 本地配置 ${file} 读不出来（${message}），坏文件已备份；本次按「没有本地配置」处理`);
    }
    return { ok: false, path: file, values: {}, error: message };
  }
}

/**
 * 写本地退路配置（**原子写**：先写 .tmp 再 rename，中途崩溃不会留下半个 JSON）。
 * 写之前先读旧的再合并 —— 只合并白名单里的键（抄 dsh-before-code/src/settings-route.js 的 POST 处理器）。
 * @param {string} [dataDir]
 * @param {Record<string, unknown>} values
 * @param {{ warn?: (message: string) => void }} [log]
 * @returns {{ok: boolean, path: string, values: Record<string, string[]|boolean>, error: string|null}}
 */
export function writeLocalConfig(dataDir, values, log) {
  const file = localConfigPath(dataDir);
  try {
    const current = readLocalConfig(dataDir, log).values;
    const merged = { ...current, ...pickLocalValues(values) };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, path: file, values: merged, error: null };
  } catch (error) {
    const message = error && error.message ? error.message : '未知错误';
    if (typeof log?.warn === 'function') log.warn(`dsh-tool-visibility: 本地配置写入失败：${message}`);
    return { ok: false, path: file, values: {}, error: message };
  }
}

/**
 * 把本地退路的值合并进规整后的配置（**只动白名单里的键**：hiddenTools / defaultNewToolResident）。
 *
 * ★ 优先级（两个来源不打架的唯一口径）：
 *   宿主原始配置里这个键**已有非空值** → 以宿主为准（本地文件视为过期副本，不参与判定）；
 *   宿主没给 / 给的是空数组 → 用本地文件里的值。
 *   为什么不是「文件永远赢」：宿主一旦真的有值（比如原生配置编辑器写进去了），
 *   应当以宿主为准，否则用户改宿主配置却**改了不生效** —— 那才是另一种「白勾」。
 *
 * @param {Record<string, unknown>} config normalizeConfig 产出的内部形状
 * @param {Record<string, unknown>} source 宿主原始配置（用来判断宿主有没有给过值）
 * @param {{ warn?: (message: string) => void }} [log]
 * @returns {Record<string, unknown>} 合并后的配置（没变化时原样返回）
 */
export function applyLocalConfig(config, source, log) {
  const raw = source && typeof source === 'object' ? source : {};
  const local = readLocalConfig(raw.dataDir, log).values;
  if (Object.keys(local).length === 0) return config;
  const next = { ...config };
  for (const key of LOCAL_CONFIG_KEYS) {
    const localValue = local[key];
    // ★ 布尔项（defaultNewToolResident）：宿主给了**明确的布尔** ⇒ 以宿主为准；
    //   宿主没给 ⇒ 用本地文件里存的那份。
    if (typeof localValue === 'boolean') {
      if (typeof raw[key] === 'boolean') continue;
      next[key] = localValue;
      continue;
    }
    if (!Array.isArray(localValue)) continue;
    const hostValue = raw[key];
    if (Array.isArray(hostValue) && hostValue.length > 0) continue;
    next[key] = localValue;
  }
  return next;
}
