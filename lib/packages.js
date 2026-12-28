/**
 * 常驻判定 = **只看工具名**（用户 2026-12-07 拍板的新口径）。
 *
 * 用户拍板的两条：
 *   ① **只看工具名判定**：包和前缀只是设置页上的多选手段，**不参与判定**。
 *   ② **新装的工具默认常驻**。
 *
 * ★★ 为什么存储从「常驻白名单」翻转成「收起名单」：
 *   白名单模型下「新工具不在名单里」⇒ 默认收起 ⇒ 与 ② 直接冲突。
 *   ⇒ 唯一真相是**收起集合** `hiddenTools: Set<toolName>`：
 *     不在集合里 = 常驻；在集合里 = 收起（靠 tool_visibility_invoke 代理调用）。
 *
 * 判定顺序（命中就停）：
 *   ① 锁名单（isLockedToolName）—— 永远常驻，收不掉；
 *   ② 在 `hiddenTools` 里 ⇒ 收起；
 *   ③ 其余 ⇒ 常驻。
 *
 * ★ 2026-12-07：**老配置的读时换算已经整段删除**（用户拍板：没有老用户）。
 * 现在判定输入只有 `hiddenTools` 一份名单，归属数据不参与判定。
 *
 * ★ 归属（owner）在这套口径下**不参与判定**，只剩两个用途：
 *   · 老配置换算时把「包名」展开成工具名；
 *   · 设置页上显示「这个工具属于哪个包」（见 lib/settings-page.js 的 ownerOfTool）。
 */

import { isOfficialPackage } from './official-bundles.js';

/**
 * 「分类标签」表 —— 只装**不是真实 npm 包**的归类概念。
 *
 * ★★ 2026-12-09（用户拍板）：**插件名一律显示完整包名**，与插件市场列表一致
 *   （市场显示的就是 package.json 的 name：没有显示名，也不翻译插件名）。
 *   本插件**不再维护任何手写中文插件名** —— 原来那张 53 条的中文名表整张删掉了：
 *   它只对本机那批插件成立（发到市场不通用），而且「中文名 · 包名」两段加起来比纯包名更长。
 *   ⇒ 真包名场景（dsh-ops、@nanmicoder/dsh-agent-teams …）直接显示包名本身；
 *     「从 description 算一个中文名」的降级链也一并删了（它同样是起中文名用的）。
 *
 * ★ 唯一的例外是**分类标签**：它们不是包（dsh-host 是本插件自己造的归属兜底档），
 *   不许显示成一个编造的包名、也不该把 dsh-host 这种内部标识露给用户 ——
 *   改走**宿主语言词条**：labelKey 指向 lib/settings-page.js 的 PAGE_COPY / PAGE_COPY_EN
 *   （中文「宿主内置」/ 英文「Host built-in」），由 registerSettingsSection 注册进宿主 locale。
 *
 * ★ 名字还叫 PACKAGE_INFO（没改名成 PACKAGE_CATEGORY_LABELS）：
 *   lib/index.js 里还 import 着这个名字（那个文件不在本次写区），
 *   删掉导出会让宿主侧入口在 import 阶段直接报错。表的内容现在只剩分类标签。
 */
export const PACKAGE_INFO = Object.freeze({
  // 宿主牌子：前面几层都算不出归属、但工具确实在宿主工具表里 ⇒ 归这一类。
  // ★ 它不是真包名 —— 界面上显示 labelKey 对应的词条（见 lib/settings-page.js 的 packageDisplayName）。
  'dsh-host': { labelKey: 'categoryHostBuiltin' },
});

/**
 * 这个包名是不是**分类标签**（不是真包）。
 * @param {string|null} pkg
 * @returns {boolean}
 */
export function isCategoryPackage(pkg) {
  const key = canonicalPackage(pkg);
  if (!key) return false;
  return Object.prototype.hasOwnProperty.call(PACKAGE_INFO, key);
}

/**
 * 分类标签的**词条键**（不是分类 ⇒ null）。
 * 调用方拿它去 copy 里取当前语言那一条：中文「宿主内置」/ 英文「Host built-in」。
 * @param {string|null} pkg
 * @returns {string|null}
 */
export function categoryLabelKey(pkg) {
  const key = canonicalPackage(pkg);
  if (!key) return null;
  const info = PACKAGE_INFO[key];
  return info && typeof info.labelKey === 'string' && info.labelKey ? info.labelKey : null;
}

/**
 * 把一个包名解析成**规范名**（真包名）。
 *
 * ★ 2026-12-02（task-69）：这里**曾经**有一张别名表（旧占位名 → 本机真装的包），
 *   现在**删掉了** —— 别名表会把「本机跑的是哪个包」这件事藏起来：
 *   用户配置里写 `dsh-tool-goal`，归属层却报 `dsh-goal-contract`，
 *   两边对不上的时候没人知道到底哪个是真的。
 *   归属层只说真话：算出来是什么包名就是什么包名。
 *   所以这个函数现在是**恒等函数**（只做去空白 + 空值处理）。
 *
 *   保留它是为了不打断调用方（lib/index.js、lib/settings-page.js、几个自检脚本都在用）。
 *   真要删，等那些调用点一起改。
 *
 * @param {string} name
 * @returns {string|null} 规范包名；空输入返回 null
 */
export function canonicalPackage(name) {
  const n = String(name == null ? '' : name).trim();
  return n || null;
}

/**
 * 工具名的**前缀**（= 第一个下划线之前那段 + 下划线；没有下划线 ⇒ 空前缀）。
 *
 * ★ 规则必须与 groupToolNames **逐字一致**（那份有两份副本：lib/index.js 与
 *   lib/settings-page.js）。漂移哨兵见 lib/settings-page.js 里那段（不一致 ⇒ 构建当场报错）。
 *
 * @param {string} name
 * @returns {string}
 */
export function toolPrefix(name) {
  const id = String(name == null ? '' : name).trim();
  if (!id) return '';
  const cut = id.indexOf('_');
  return cut > 0 ? id.slice(0, cut + 1) : '';
}

/**
 * 本插件自己的元工具前缀（**永远常驻、锁死不可取消** —— 收掉就没有自救通路了）。
 *
 * ★ 按**名字**认，不按归属包认：归属表是运行时扫出来的，插件没开着 /
 *   扫描器读不动它的入口时，tool_visibility_* 根本没有归属包 ⇒ 按包认会漏掉它们。
 *   （lib/settings-page.js 有一份同名副本 SELF_TOOL_PREFIX，哨兵会核对两份是否一致。）
 */
export const SELF_TOOL_NAME_PREFIX = 'tool_visibility_';

/**
 * ★★ 「锁」的名单 —— **锁死 = 收不掉、设置页里取消不了**（用户 2026-12-05 拍板：正好 3 个）。
 *
 *   ① tool_visibility_list / tool_visibility_invoke —— 本插件自己的两个元工具
 *      （走 SELF_TOOL_NAME_PREFIX 前缀那条规则认）。
 *   ② ask_user_question —— 宿主的「向用户提问」工具（走下面这份**显式名单**认）。
 *
 * ★ 为什么锁要**两种规则都认**（前缀 + 显式名单）：
 *   前缀那条管**本插件自己**的工具（以后再加元工具自动锁上）；
 *   显式名单这条管**别家的**工具（它们没有共同前缀，只能逐个点名）。
 *   两条合起来 = 锁的全集。
 *
 * ★ 为什么 ask_user_question 也要锁（用户 2026-12-05 拍板）：
 *   别的功能靠宿主会话事件里 name=ask_user_question 的 tool/call 记录确认
 *   「用户真的点了同意」；**代理调用不产生那条事件** ⇒ 收掉它之后，
 *   卡片弹了、用户点了「批准」，下游仍然判定成「没批准」。
 *   ⇒ 它必须**永远可见、永远常驻**。
 *
 * ★ 锁的优先级**高于用户的显式名单**（residentTools / residentPackages）：
 *   用户的名单只决定「哪些工具可以被收」；锁住的那几个**不在可收范围里**。
 *   —— 这条在 isResident() 里由「先判锁、再读名单」的顺序保证。
 */
export const LOCKED_TOOL_NAMES = Object.freeze([
  'ask_user_question',
]);

/**
 * 这个工具是不是**锁死**的（前缀 + 显式名单两条规则都认）。
 *
 * @param {string} name 工具名
 * @returns {boolean}
 */
export function isLockedToolName(name) {
  const id = String(name == null ? '' : name).trim();
  if (!id) return false;
  if (id.startsWith(SELF_TOOL_NAME_PREFIX)) return true;
  return LOCKED_TOOL_NAMES.includes(id);
}

/**
 * 这个工具是不是**宿主的基础能力**（**代理拒绝**口径 —— **只认显式名单**）。
 *
 * ★★ 为什么它必须和 isLockedToolName 分开（2026-12-06 P1「代理自锁」）：
 *   这两个判据**管的是两件不同的事**，不许互相顶替：
 *     · isLockedToolName —— 「收不掉」= **可见性**维度。
 *       锁 = 永远可见 + 设置页里取消不了 ⇒ 认 tool_visibility_ 前缀（本插件自己的元工具）。
 *     · isHostBaseToolName —— 「不能走代理」= **代理通道**维度。
 *       只有**宿主的基础能力**（显式名单）不许走代理。
 *   ★★ 踩过的坑（P1，2026-12-06）：代理拒绝那条判据一度换成了 isLockedToolName
 *     ⇒ 本插件自己的元工具（tool_visibility_*）也在锁名单里
 *     ⇒ 宿主要经 tool_visibility_invoke 代理调用隐藏工具时，**它先把自己拒了**
 *     ⇒ 「藏起来的工具还能调」这个核心功能**整个失效**（P1）。
 *     ⇒ 代理拒绝**只认显式名单** LOCKED_TOOL_NAMES（现在只有 ask_user_question）。
 *
 * ★ 为什么元工具**必须**放行（它们本身就是代理通道）：
 *   tool_visibility_invoke / tool_visibility_list 是**代理本身**；
 *   拒绝代理调用它们 = 把唯一的自救通路堵死。
 *   （它们的「收不掉」由 isLockedToolName 保证 —— 可见性那一层照旧锁着。）
 *
 * @param {string} name 工具名
 * @returns {boolean}
 */
export function isHostBaseToolName(name) {
  const id = String(name == null ? '' : name).trim();
  if (!id) return false;
  return LOCKED_TOOL_NAMES.includes(id);
}

/**
 * 「宿主」牌子的包名 —— 前几层都算不出归属、但工具**确实在宿主工具表里**时挂它。
 *
 * ★ 为什么是一个**明确标识**而不是 null：
 *   null 在设置页上等于「独立工具」，看不出「这是宿主自己注册的工具」。
 *   挂上这个牌子，页面就能把它归成「宿主内置」那一类，
 *   同时这些工具**逐个列进 tool-ownership.json 的 unmapped 清单**（不许静默）。
 *
 * ★ 它**不是**手写名单：哪些工具归它，是运行时拿宿主工具表减出来的（见 resolveOwner）。
 */
export const HOST_OWNED_PACKAGE = 'dsh-host';

/**
 * 默认常驻的**插件包**（用户原话：ops插件/团队插件/目标插件/codekg插件这4个插件的工具常驻）。
 *
 * ★ 2026-12-04（task-18）：常驻名单已经改成**按前缀**（residentPackages 装的是前缀），
 *   这份名单**不再**参与常驻判定 —— 现在的默认口径是「没存过勾选配置 ⇒ 全部常驻」
 *   （DEFAULT_RESIDENT_ALL）。
 *   它保留下来，是因为 lib/policy.js 的 PROTECT_PACKAGES（保护名单）从它派生 ——
 *   保护名单按**包**展开，那套机制还在用。
 *   ⇒ 想改「默认常驻哪些前缀」，看 DEFAULT_RESIDENT_PREFIXES。
 *
 * ★ 这里只写**真包名**（2026-12-01）：改前写的是 3 个本机根本没装的占位名，
 *   而它们**挡在运行时结果前面** —— 于是 goal_accept 被算成 dsh-tool-goal，
 *   设置页按包名找不到包行，目标插件被降级显示成「独立工具」。
 *
 * ★ 为什么团队协作那两支插件**不在**这份名单里：
 *   改前它们也不在（团队那支工具是靠「占位包名」挂上去的），本单**不许改常驻语义**，
 *   所以这里保持「它们不在」——
 *   改前靠占位名才常驻的那几个**宿主内置工具**（subagent / team_task_* / send_message…），
 *   现在由 DEFAULT_RESIDENT_TOOLS 逐个**点名**兜住（见下），保证改前改后完全一致。
 *   ⇒ 连带效果：agent_teams_* 与 native_team_* 改前改后都是「非常驻」，一个字没动。
 *
 * ★ 旧名字（dsh-tool-goal 等）**不再被翻译**：别名表已删（见 canonicalPackage）。
 *   用户配置里写旧名 ⇒ 就是旧名，不是本机真装的包 ⇒ 不会命中常驻名单。
 *   这是有意的：归属层只说真话，不替用户把旧名「翻译」成新名。
 */
export const DEFAULT_RESIDENT_PACKAGES = Object.freeze([
  'dsh-ops',
  'dsh-goal-contract',
  'dsh-codekg',
  'dsh-tool-visibility',
]);

/** 永远常驻、且不提供取消的包（本插件自己，否则收起后无法自救）。 */
export const LOCKED_PACKAGES = Object.freeze(['dsh-tool-visibility']);

/**
 * ★ 2026-12-04（task-18）：判定层的锁**不再按包**、改成**按名字**（SELF_TOOL_PREFIX）。
 *   原因：常驻口径已经改成「按前缀」，包名不参与任何判定 ⇒ 锁也必须脱离包名。
 *   锁的语义不变：本插件自己的元工具（tool_visibility_*）永远常驻、取消不了 ——
 *   收掉它们就没有「把被收起的工具取回来」的自救通路了。
 *   （LOCKED_PACKAGES 这份名单还留着：设置页用它标出「这一行动不了」。）
 */

/**
 * 「全选」标记（2026-12-04，task-109，用户拍板的新默认口径）。
 *
 * ★ 名单里写它 ⇒ 这一类**全都**常驻，而不是「这一类**都点名了**」。
 *
 * ★ 为什么用标记、而不是把包名列出来：
 *   列出来 = 把「当时这台机器上装着的包」冻结成默认 ——
 *   换台机器、或者以后再装一个插件，那个包就不在名单里 ⇒ 它的工具被收起，
 *   而用户从没要求过这件事。标记表达的是「不设限」，天然覆盖将来才出现的包。
 */
export const ALL_SELECTED = '__all__';

/**
 * 「全不选」标记（与 lib/settings-page.js 的 NONE_SENTINEL 是同一个字符串）。
 *
 * ★ 它存在的理由：lib/policy.js 的 EMPTY_MEANS_DEFAULT（方案 A）规定
 *   **空数组 = 「没配」= 用默认** —— 两个文件必须一致，否则「配置写了等于没写」。
 *   ⇒ 「真的一个都不常驻」只能另有表达，就是这个哨兵（独立工具侧）
 *   与「只留锁定包」（插件包侧，见 lib/settings-page.js 的 selectionToConfig）。
 */
export const NONE_SELECTED = '__none__';

/**
 * **新的默认口径**（2026-12-04，task-109）：用户没存过勾选配置 ⇒ **全部常驻**。
 *
 * ★ 用户原话：「我们不能默认勾任何的插件，我们只能默认把所有的插件打开，
 *   让用户自己选择把哪些插件全部勾掉。」
 *
 * ★ 判定口径（见 isResident）：
 *   - 名单**没给 / 给了空数组** ⇒ 用这份默认（全开）；
 *   - 名单**给了** ⇒ 一律按他存的算（哪怕存成 NONE_SELECTED 哨兵 = 一个都不留），
 *     **绝不**被这份默认覆盖 ⇒ 用户存好的配置不会被默认值改掉。
 */
export const DEFAULT_RESIDENT_ALL = Object.freeze([ALL_SELECTED]);

/**
 * **默认勾选**的工具名单（**逐个工具名**列，不按包、不按前缀）。
 *
 * ★ 这份名单回答的是「哪些工具**默认勾上**」——
 *   「默认勾选」**不等于**「锁死」：默认勾上的，用户**照样能取消**。
 *   真正取消不了的只有本插件自己的 tool_visibility_*（见 SELF_TOOL_NAME_PREFIX）。
 *
 * ★ 2026-12-04（task-109）：默认口径已经改成「全部常驻」（见 DEFAULT_RESIDENT_ALL），
 *   这份名单**不再**是「没配时勾哪些」的答案 —— 它只回答「哪些工具是**点名**保护的」。
 *
 * ★ 2026-12-05（task-36）：官方协作工具那 9 个也进来了 ——
 *   subagent / subagent_fork / team_task_create / team_task_get / team_task_list /
 *   team_task_update / send_message / wait_agent / list_agents。
 *   ★★ 为什么**逐个列工具名**、不按包列：
 *     按包列 ⇒ 同一个包里的**其它**工具（agent_teams_* 与 native_team_* 一族）
 *     一起变成常驻 ⇒ **改了常驻语义**（那两族改前改后都应该是「非常驻」）。
 *     ⇒ 这里只放工具名 ⇒ 那两族一个字都没被影响。
 */
export const DEFAULT_RESIDENT_TOOLS = Object.freeze([
  'ask_user_question',
  'subagent',
  'subagent_fork',
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
  'send_message',
  'wait_agent',
  'list_agents',
]);

/**
/**
 * 「主代理只读」开关打开时，对**主代理**收起、但对子代理保留的工具。
 * ★ 2026-12-05（task-54，用户拍板）：这条规则**默认关闭** ——
 *   默认状态下这份名单不生效，主代理与子代理一样能直接用 edit / write。
 *   键与名单都保留，需要的人可以在设置页自己打开开关。
 * 依据（当年为什么定这份名单）：实测 edit 1,861 次里主代理只占 21%、write 774 次里主代理占 30%，
 * 八成以上文件写入本来就发生在子代理，主代理收起代价小。
 */
export const MAIN_AGENT_HIDDEN = Object.freeze(['edit', 'write']);

/** 主代理直接调用被收起工具时的提示（用户确认过写法）。 */
export function hiddenToolHint(toolName) {
  return `「${toolName}」已收起，主代理看不到这个工具。改文件请二选一：\n` +
    `① 优先派子代理去做 —— 除了极简工作（单文件、一次改完、不用验收），否则都该派活；\n` +
    `② 或者用 tool_visibility_invoke 直接调：{"tool":"${toolName}","arguments":{...}}`;
}

/**
 * ★ 2026-12-02（task-69）：**显式工具名表**与**前缀兜底表**都删掉了。
 *
 *   删之前本文件里有三张手写映射表：
 *     · 旧占位名 → 真包名的别名表（3 条）；
 *     · 「某个工具名 → 某个包名」的显式表（10 条）；
 *     · 「某个前缀 → 某个包名」的前缀表（13 条）；
 *   外加 packageOf() 里三条硬编码前缀（tool_visibility_ / ops_ / codekg_）。
 *
 *   ★ 为什么必须删（用户原话：「不要映射表」）：
 *     这些表是**猜的**。扫描器扫不动某个包时表顶上去，页面看起来正常，
 *     但归属是**编的** —— 于是「这个工具到底属于哪个包」永远说不清，
 *     同一个 bug 修完又复发。
 *
 *   ★ 删掉之后归属怎么算：**全部有据可查**，逐层见 resolveOwner 的注释
 *     （用户显式配置 → 运行时记账 → 磁盘缓存 → 扫源码 → 宿主自带包 → 宿主牌子
 *     → 算不出来就如实说算不出来）。
 */

/**
 * 运行时归属结果的槽位（模块级）。
 *
 * 为什么用模块级而不是每次现算：
 *   归属要在**每一次** packageOf() 调用时都查得到，而扫描要 1~2 秒 ——
 *   绝不能放进调用路径。算一次、装进来，之后只读。
 *
 * 用 setRuntimeOwnership(null) 可以装回「纯静态表」状态（自检 / 降级用）。
 * @param {object|null} result lib/tool-ownership.js 的 loadOwnership() 结果
 */
let runtimeOwnership = null;

/**
 * 槽位里这份数据是不是「页面现问宿主」来的那一份（2026-12-05 task-34）。
 *
 * 三档：
 *   'never' —— 实时数据**还没到过**（页面没拿到）
 *   'live'  —— 当前槽位里就是页面现问宿主拿到的那一份
 *   'stale' —— 曾经是实时那份，后来**被别人换掉了**（宿主重算 / 宿主扫描 / 降级清空）
 *
 * ★ 为什么这个状态住在**这里**（packages.js），而不是 settings-page.js：
 *   写槽位的**所有**入口都经过 setRuntimeOwnership ——
 *   宿主在 lib/index.js 里那两处（refreshOwnerFromLiveTable / installRuntimeOwnership）
 *   直接调它，**绕过了** settings-page.js 里的标记。
 *   2026-12-05 的漏洞就是这么来的：页面按旧数据画勾选 → 宿主把槽位换成新数据 →
 *   标记还亮着 → 保存闸误判放行 → 写进去的名单跟真实工具表对不上。
 *   状态住在**写入口**这一层 ⇒ 任何一次写入都会作废它，谁都绕不过去。
 */
let runtimeOwnershipLiveState = 'never';

/**
 * 装入运行时归属（**不是**页面现问宿主来的那条路）。
 *
 * ★ 每次调用都会把「实时标记」作废（'live' → 'stale'）：
 *   槽位里换成了别人写的表，页面按旧表画的勾选就不再作数 ⇒ 保存闸据此拒存。
 *
 * @param {object|null} result lib/tool-ownership.js 的 loadOwnership() 结果
 */
export function setRuntimeOwnership(result) {
  runtimeOwnership = result && typeof result === 'object' ? result : null;
  if (runtimeOwnershipLiveState === 'live') runtimeOwnershipLiveState = 'stale';
  return runtimeOwnership;
}

/**
 * 装入**页面现问宿主**拿到的实时归属表 —— **唯一**能把实时标记点亮的地方。
 *
 * @param {object|null} result 页面 fetchLiveOwnership() 拿到的载荷
 */
export function setLiveRuntimeOwnership(result) {
  runtimeOwnership = result && typeof result === 'object' ? result : null;
  runtimeOwnershipLiveState = 'live';
  return runtimeOwnership;
}

export function getRuntimeOwnership() {
  return runtimeOwnership;
}

/**
 * 实时归属数据的状态：
 *   'never'（没到过）| 'live'（当前就是实时那份）| 'stale'（到过、后来被换掉了）。
 * @returns {'never'|'live'|'stale'}
 */
export function getRuntimeOwnershipLiveState() {
  return runtimeOwnershipLiveState;
}

/**
 * ★ 这里原来有一个 fictionalPackageOf()：把 goal_* / subagent / team_task_* /
 *   send_message / wait_agent / list_agents 硬编码判给 3 个**本机根本没装的**包名，
 *   并且**排在运行时结果前面** ⇒ 运行时算出的真包名被它盖住。
 *
 *   2026-12-01：整段**删除**（归属一律说真话）。
 *   2026-12-02（task-69）：「静态兜底表」也一起删了 ——
 *     兜底表是**猜的**，扫描器扫不动时它顶上去，页面看着正常但归属是编的。
 *     现在扫不动的包走**宿主自带包**（app.asar 里真有的包名）与**宿主牌子**
 *     两条有据可查的路；两条都走不通 ⇒ 归 null（**不算异常**，设置页会把它当独立工具列出来）。
 */

/* ────────────────── 运行时记账：注册那一刻由宿主告诉我们归属 ────────────────── */

/**
 * 工具名 → **注册方插件名**（注册那一刻记下来的）。
 *
 * ★ 为什么要有这一层（2026-12-02，task-73）：
 *   扫源码永远是**猜的**——工具名可能是运行时拼出来的（ops_*）、
 *   可能来自原生 SDK（cua_driver_native__*）、可能是个变量（skill）。
 *   宿主自己知道真相：谁调了 `ctx.tools.register()`，谁就是主人。
 *   cordis 读 service 走 `internal/get` waterfall，waterfall 收到的
 *   useCtx 是**访问方 ctx**；插件调 `ctx.tools.register(...)` 时访问方 ctx
 *   就是**注册方插件自己的 ctx** ⇒ useCtx.fiber.name = 注册方插件名。
 *   （2026-12-02 实测通过：见交付报告里的验证脚本输出。）
 *
 * ★ 这一层**没有任何名单**——名字是注册那一刻**算出来**的。
 */
const runtimeOwners = new Map();

/**
 * 本次启动里**被撤销**的工具（插件卸载/重载 ⇒ register 的撤销函数被调用）。
 * ★ 记下来是为了不让**磁盘缓存**把已经注销的工具又「复活」。
 */
const runtimeRemoved = new Set();

/**
 * 磁盘缓存里的归属（上次启动记的）：工具名 → { owner, scope }。
 *
 * ★ scope 为什么要分两种：
 *   'profile'  —— 归属是 profile 里装的插件 ⇒ 插件被卸载/禁用后这条**作废**；
 *   'external' —— 归属是宿主 app.asar 自带的插件（不在 profile 清单里）
 *                 ⇒ 不能拿 profile 清单判它「不在了」，否则会误删。
 */
const ownerCache = new Map();

/**
 * 记一笔「这个工具是那个插件注册的」。
 * @param {string} toolName
 * @param {string} owner 注册方插件名
 */
export function recordRuntimeOwner(toolName, owner, scope = 'profile') {
  if (typeof toolName !== 'string' || !toolName) return false;
  if (typeof owner !== 'string' || !owner) return false;
  runtimeOwners.set(toolName, owner);
  runtimeRemoved.delete(toolName);
  ownerScopes.set(toolName, scope === 'external' ? 'external' : 'profile');
  return true;
}

/** 某个 owner 是 profile 插件（'profile'）还是宿主自带（'external'）。 */
const ownerScopes = new Map();

/**
 * 工具被**撤销注册**了（插件卸载/重载）⇒ 这条归属作废。
 * @param {string} toolName
 */
export function removeRuntimeOwner(toolName) {
  if (typeof toolName !== 'string' || !toolName) return false;
  const had = runtimeOwners.delete(toolName);
  runtimeRemoved.add(toolName);
  ownerScopes.delete(toolName);
  return had;
}

/**
 * 装入磁盘缓存（启动时读一次）。
 * @param {Record<string,{owner:string,scope?:string}>|Map<string,any>} entries
 */
export function setOwnerCache(entries) {
  ownerCache.clear();
  const it = entries instanceof Map ? entries.entries() : Object.entries(entries || {});
  for (const [tool, value] of it) {
    if (typeof tool !== 'string' || !tool) continue;
    const owner = typeof value === 'string' ? value : value && value.owner;
    if (typeof owner !== 'string' || !owner) continue;
    const scope = (value && value.scope) === 'external' ? 'external' : 'profile';
    ownerCache.set(tool, { owner, scope });
  }
  return ownerCache.size;
}

/**
 * 磁盘缓存的快照（工具名 → {owner, scope}）。
 * @returns {Record<string,{owner:string,scope:string}>}
 */
export function ownerCacheSnapshot() {
  const out = {};
  for (const [tool, value] of ownerCache) out[tool] = { owner: value.owner, scope: value.scope };
  return out;
}

/**
 * 合并后的归属（磁盘缓存 + 本次记账），供落盘用。
 * ★ 被撤销的工具**不进**这份快照（否则卸载的插件还赖在缓存里）。
 * @returns {Record<string,{owner:string,scope:string}>}
 */
export function ownerSnapshot() {
  const out = {};
  for (const [tool, value] of ownerCache) {
    if (runtimeRemoved.has(tool)) continue;
    out[tool] = { owner: value.owner, scope: value.scope };
  }
  for (const [tool, owner] of runtimeOwners) {
    if (runtimeRemoved.has(tool)) continue;
    out[tool] = { owner, scope: ownerScopes.get(tool) === 'external' ? 'external' : 'profile' };
  }
  return out;
}

/** 本次启动新记了多少条（记账层）。 */
export function runtimeOwnerCount() {
  return runtimeOwners.size;
}

/** 磁盘缓存覆盖了多少条。 */
export function ownerCacheCount() {
  return ownerCache.size;
}

/**
 * 取运行时记账的归属（没有就 null）。
 * @param {string} toolName
 * @returns {string|null}
 */
export function runtimeOwnerFor(toolName) {
  if (typeof toolName !== 'string' || !toolName) return null;
  return runtimeOwners.get(toolName) || null;
}

/**
 * 运行时记账的快照（工具名 → 包名），供诊断/自检读。
 * @returns {Record<string,string>}
 */
export function runtimeOwnerSnapshot() {
  return Object.fromEntries(runtimeOwners);
}

/**
 * 清空运行时记账（自检/重载用）。
 */
export function clearRuntimeOwners() {
  runtimeOwners.clear();
}

/**
 * 装「注册那一刻记账」的钩子。
 *
 * ★ 原理：cordis 的 `internal/get` waterfall 每次有人读 service 都会过一遍，
 *   收到的 useCtx 就是**访问方**。插件调 `ctx.tools.register(def)` 时，
 *   `ctx.tools` 这一次访问的访问方 = 注册方插件 ⇒ useCtx.fiber.name 就是包名。
 *   我们给这个 ctx 包一层 tools 服务（只多一个 register），在 register 里记一笔。
 *
 * ★ 四条硬规矩（都是踩过的坑）：
 *   1. 同一个 ctx 恒得同一个 wrapper ⇒ WeakMap 按 useCtx 缓存；
 *   2. wrapper 用 `Object.create(real)` 保住原型链（其它方法照常可用）；
 *   3. wrapper 里**绝不能再读 ctx.tools**（会自递归）；
 *   4. 记账失败**绝不影响注册**（try/catch 包住，原样转发 real.register）。
 *
 * ★ 已知边界（**不假装全覆盖**）：本插件自己加载**之前**已经注册的工具抓不到
 *   —— 那时侯还没人记账。这类工具仍然靠扫源码兜底，认不出就当独立工具（不算异常）。
 *
 * @param {any} ctx 宿主 ctx
 * @param {{serviceName?:string, log?:{warn?:Function}}} [options]
 * @returns {{stats:{accesses:number,recorded:number}, dispose:Function}|null}
 */
export function installOwnerAccounting(ctx, options = {}) {
  const serviceName = options.serviceName || 'tools';
  // ★ 当前启用插件的名单（Set）：用来判断一条归属是 profile 插件（会被卸载/禁用）
  //   还是宿主自带（不在名单里，不能按 profile 判失效）。
  const knownPlugins = options.knownPlugins instanceof Set ? options.knownPlugins : null;
  const onChange = typeof options.onChange === 'function' ? options.onChange : null;
  if (!ctx || typeof ctx.on !== 'function') return null;
  const wrappers = new WeakMap();
  const stats = { accesses: 0, recorded: 0 };

  const ownerNameOf = (useCtx) => {
    try {
      const fiber = useCtx && useCtx.fiber;
      const name = fiber && fiber.name;
      if (typeof name !== 'string' || !name || name === 'root') return null;
      return name;
    } catch { return null; }
  };

  const makeWrapper = (real, owner) => {
    // ★ Object.create(real)：保住原型链，别的方法（guard/list/…）照常能用。
    const wrapper = Object.create(real);
    Object.defineProperty(wrapper, 'register', {
      value: function register(definition, opts) {
        // ★ 先真的注册（注册失败就抛，**不记账** —— 不能记一条不存在的工具）。
        const disposer = real.register.call(real, definition, opts);
        const name = definition && definition.name;
        if (typeof name === 'string' && name) {
          try {
            // scope：profile 插件（会因卸载/禁用而失效）vs 宿主自带（一直有效）
            const scope = knownPlugins && knownPlugins.has(owner) ? 'profile' : 'external';
            recordRuntimeOwner(name, owner, scope);
            stats.recorded += 1;
            if (onChange) onChange(name, owner, scope);
          } catch {
            // ★ 记账失败**绝不影响注册**（注册已经成功了）。
          }
          // ★ register 返回的是**撤销函数** —— 插件卸载/重载时它被调用，
          //   这条归属就此作废（别让卸载的插件还赖在缓存里）。
          if (typeof disposer === 'function') {
            return function () {
              try {
                removeRuntimeOwner(name);
                if (onChange) onChange(name, null, null);
              } catch { /* 作废失败也不该挡住撤销 */ }
              return disposer.apply(this, arguments);
            };
          }
        }
        return disposer;
      },
      writable: true,
      enumerable: false,
      configurable: true,
    });
    return wrapper;
  };

  const dispose = ctx.on('internal/get', (useCtx, prop, error, next) => {
    if (prop !== serviceName) return next();
    // ★ next() 只能调一次（cordis 会抛），所以先解析出真服务再决定包不包。
    const real = next();
    if (!real || typeof real !== 'object' || typeof real.register !== 'function') return real;
    if (typeof real.then === 'function') return real;   // 异步解析 ⇒ 不包装
    const owner = ownerNameOf(useCtx);
    if (!owner) return real;                            // root 自己访问 ⇒ 不记账
    let wrapper = wrappers.get(useCtx);
    if (!wrapper) {
      wrapper = makeWrapper(real, owner);
      wrappers.set(useCtx, wrapper);
    }
    stats.accesses += 1;
    return wrapper;
  });

  return { stats, dispose };
}

/**
 * 算出「这个工具归谁」—— **归属链的唯一实现**。
 *
 * ★★ **判定顺序**（2026-12-02 task-69 改，顺序不能倒）：
 *   ① 用户显式配置（extra / config.packageOverrides）—— 最高优先，用户的选择不能被覆盖
 *   ② 运行时记账（runtimeOwners）—— 注册那一刻由宿主告诉我们的真包名，**最准**、没有名单
 *   ③ 磁盘缓存（ownerCache）—— 上次启动记下来的真包名
 *   ④ 运行时扫源码找到的包（runtime.tools）——
 *      插件源码里写着它注册了哪些工具，这是磁盘上的确定答案，不是猜的
 *   ⑤ 宿主 app.asar 自带的包（runtime.hostPackageTools）——
 *      （@deepseek-ai/dsh-tool-* 这一族）—— **能用包名就用包名**
 *   ⑥ 宿主牌子（HOST_OWNED_PACKAGE）—— 前几层都算不出来，
 *      但工具**确实在宿主工具表里**（runtime.hostToolNames）。
 *      ★ 不是手写名单：哪些工具归它，是拿宿主工具表减出来的。
 *   ⑦ 算不出来 ⇒ null。**不猜**。
 *
 * ★ 2026-12-04（task-18）：**层（layer）整套删掉了** ——
 *   归属层只用来数数（没有一个判定看它），而那套计数是「归属机制」的一部分。
 *   现在 resolveOwner 只回答一件事：**这个工具属于哪个包**（owner）。
 *
 * ★ 2026-12-07（task-6）：**归属重新成为判定依据** —— 常驻改成「按包」判
 *   （② 档认「这个工具的归属包 ∈ 常驻名单」），所以 resolveOwner 仍在判定链上。
 *
 * ★ 返回的**一定是本机真装着的包名**、宿主自带包的包名、或宿主牌子，
 *   不再返回 dsh-tool-goal 这种本机根本没装的占位名。
 *
 * @param {string} toolName
 * @param {Record<string,string>} [extra] 额外归类表（用户覆盖）
 * @param {object} [runtime] 运行时归属结果；不给就用模块级槽位里的那份
 * @returns {{owner: string|null}} owner = 包名/null
 */
export function resolveOwner(toolName, extra, runtime) {
  const name = String(toolName || '').trim();
  if (!name) return { owner: null };
  // ① 用户配置优先
  if (extra && typeof extra === 'object' && typeof extra[name] === 'string' && extra[name]) {
    return { owner: extra[name] };
  }
  const rt = runtime === undefined ? runtimeOwnership : runtime;
  // ② 运行时记账：注册那一刻由宿主告诉我们的真包名（**最准**，没有名单）
  if (!runtimeRemoved.has(name)) {
    const registered = runtimeOwnerFor(name);
    if (registered) return { owner: registered };
    // ③ 磁盘缓存：上次启动记的（也很准 —— 但插件卸载/禁用后由加载时判失效）
    const cached = ownerCache.get(name);
    if (cached) return { owner: cached.owner };
  }
  // ④ 运行时扫源码找到的包（**最后兜底，精度最低**：认的是「源码里像工具定义」，
  //    不是「真的注册了」——工具名运行时拼出来 / 来自原生 SDK / 是变量时都认不出）
  if (rt && rt.degraded !== true && rt.tools && typeof rt.tools === 'object') {
    const scanned = rt.tools[name];
    if (typeof scanned === 'string' && scanned) return { owner: scanned };
  }
  // ⑤ 宿主 app.asar 自带的包（能用包名就用包名）
  if (rt && rt.hostPackageTools && typeof rt.hostPackageTools === 'object') {
    const hostPkg = rt.hostPackageTools[name];
    if (typeof hostPkg === 'string' && hostPkg) return { owner: hostPkg };
  }
  // ⑥ 宿主牌子（运行时算出来的：宿主工具表里有，前几层都算不出来）
  if (rt && rt.hostToolNames) {
    const hostNames = rt.hostToolNames;
    const inHost = typeof hostNames.has === 'function'
      ? hostNames.has(name)
      : Array.isArray(hostNames) && hostNames.includes(name);
    if (inHost) return { owner: HOST_OWNED_PACKAGE };
  }
  // ⑦ 算不出来 —— 不猜（**不再有 unmapped 清单**：算不出归属不再是异常，
  //    常驻按包判 ⇒ 算不出归属的工具**不归任何包管**）
  return { owner: null };
}

/**
 * 按包名判断某个工具属于哪个包（只看归属，不管是哪一层算出来的）。
 *
 * @param {string} toolName
 * @param {Record<string,string>} [extra] 额外归类表（用户覆盖）
 * @param {object} [runtime] 运行时归属结果；不给就用模块级槽位里的那份
 * @returns {string|null} 包名，未归类返回 null
 */
export function packageOf(toolName, extra, runtime) {
  return resolveOwner(toolName, extra, runtime).owner;
}

/**
 * 判断某个工具是否应当常驻（可见）。
 *
 * ★★ **口径 2026-12-07（task-24，用户拍板）**：常驻 = **只看工具名**。
 *   ① 锁名单（isLockedToolName）—— 永远常驻，收不掉（优先级最高）；
 *   ② 在**收起名单** `hiddenTools` 里 ⇒ 收起（不常驻）；
 *   ③ 其余 ⇒ 常驻（**新装的工具默认常驻**）。
 *
 *   ★ 判定**不看包、不看前缀、不看归属**：包和前缀只是设置页上的多选手段。
 *   ★ 收起名单从哪来：
 *     · cfg.hiddenTools（新存储，唯一真相）；
 *     · 没有 ⇒ **一个都不收起**（空集，见 resolveResidentSelection）。
 *
 * @param {string} toolName
 * @param {{hiddenTools?: string[]|Set<string>, packageOverrides?: Record<string,string>,
 *          runtime?: object, ctx?: object}} cfg
 * @returns {boolean}
 */

/**
 * 「这一页知道的工具 + 它们归谁」的一份快照（**现算**，没有手写名单）。
 *
 * ★ 归属只认 resolveOwner（归属链的唯一实现）—— 这里只做三件事：
 *   ① 把「这一页知道的全部工具名」收齐（运行时记账 + 磁盘缓存 + 扫源码 +
 *     宿主自带包 + 宿主工具表）；
 *   ② 每个工具问一次 resolveOwner，记下它的归属包（**算不出来也记下来** = null）；
 *   ③ 按包名归堆（给「这个包有哪些工具」用）。
 *
 * ★★ 为什么 ② 连「算不出归属的」也要记下来（2026-12-07 task-6）：
 *   （判定只看工具名：包和前缀只是设置页上的多选手段，不参与判定。）
 *   那个前缀下**认不出归属**的工具必须**逐个点名**保留 ——
 *   只把「有归属的」记下来 ⇒ 换算时看不见它们 ⇒ 它们会静默丢掉常驻。
 *
 * ★ 缓存：按「运行时归属对象 + 各来源的条数」做键，来源一变就重算。
 */
let ownerToolIndexCache = { key: '', index: null, owners: null, names: null };

function ownerToolData(runtime, extra) {
  const rt = runtime === undefined ? runtimeOwnership : runtime;
  const hostNames = rt && rt.hostToolNames;
  const hostNameCount = hostNames
    ? (typeof hostNames.size === 'number' ? hostNames.size : (Array.isArray(hostNames) ? hostNames.length : 0))
    : 0;
  const key = [
    rt === runtimeOwnership ? 'slot' : 'own',
    runtimeOwners.size,
    ownerCache.size,
    rt && rt.tools ? Object.keys(rt.tools).length : 0,
    rt && rt.hostPackageTools ? Object.keys(rt.hostPackageTools).length : 0,
    hostNameCount,
    extra && typeof extra === 'object' ? Object.keys(extra).sort().join(',') : '',
  ].join('|');
  if (ownerToolIndexCache.key === key && ownerToolIndexCache.index) return ownerToolIndexCache;
  const universe = new Set();
  for (const name of Object.keys(runtimeOwnerSnapshot())) universe.add(name);
  for (const name of Object.keys(ownerCacheSnapshot())) universe.add(name);
  if (rt && rt.tools && typeof rt.tools === 'object') {
    for (const name of Object.keys(rt.tools)) universe.add(name);
  }
  if (rt && rt.hostPackageTools && typeof rt.hostPackageTools === 'object') {
    for (const name of Object.keys(rt.hostPackageTools)) universe.add(name);
  }
  if (hostNames) {
    const list = typeof hostNames.has === 'function'
      ? [...hostNames]
      : (Array.isArray(hostNames) ? hostNames : []);
    for (const name of list) universe.add(name);
  }
  const owners = new Map();
  const index = new Map();
  for (const name of universe) {
    // ★ resolveOwner 返回的是 **{ owner }**，不是裸字符串 —— 取 .owner。
    const resolved = resolveOwner(name, extra, rt);
    const owner = typeof resolved === 'string' ? resolved : resolved?.owner;
    // ★ 算不出归属的**也要记**（null）—— 换算前缀时它们要**逐个点名**保留。
    owners.set(name, owner || null);
    if (!owner) continue;
    const pkg = canonicalPackage(owner);
    if (!pkg) continue;
    if (!index.has(pkg)) index.set(pkg, []);
    index.get(pkg).push(name);
  }
  ownerToolIndexCache = { key, index, owners, names: [...universe] };
  return ownerToolIndexCache;
}

/**
 * 「包 → 它注册了哪些工具」索引（现算；口径见 ownerToolData）。
 *
 * @param {object} [runtime]
 * @param {Record<string,string>} [extra]
 * @returns {Map<string,string[]>}
 */
function ownerToolIndex(runtime, extra) {
  return ownerToolData(runtime, extra).index;
}

/**
 * 判定用的**上下文**（ctx）：工具全表 + 运行时归属。
 *
 * ★ 工具全表从哪儿来（**不自己扫盘**）：
 *   · ctx.toolNames —— 调用方给的「当前已知的全部工具名」
 *     （生产上与 lib/index.js 的 computeVisibleSets 拿 view.restrictableNames 同一来源）；
 *   · 不给 ⇒ 退回归属数据里已知的全部工具名（ownerToolData 的 names）。
 *
 * ★ ctx 有**两种形状**（都要认）：
 *   ① 新契约：{ toolNames, runtime }；
 *   ② 老调用方直接传运行时归属对象（{ tools, hostPackageTools, hostToolNames }）。
 *
 * @param {object} cfg
 * @param {object} [ctx]
 * @returns {{toolNames: unknown|null, runtime: object|undefined}}
 */
function normalizeResidentCtx(cfg, ctx) {
  const out = { toolNames: null, runtime: undefined };
  const source = (ctx === undefined || ctx === null) ? null : ctx;
  if (source && typeof source === 'object') {
    // ★ 两种形状要分得开：{toolNames, runtime} 是新 ctx；{tools, hostPackageTools, …} 是运行时归属。
    const isCtxShape = ('toolNames' in source)
      || ('runtime' in source
        && !('tools' in source)
        && !('hostPackageTools' in source)
        && !('hostToolNames' in source));
    if (isCtxShape) {
      if (source.toolNames != null) out.toolNames = source.toolNames;
      if (source.runtime !== undefined) out.runtime = source.runtime;
    } else {
      out.runtime = source;
    }
  }
  if (out.runtime === undefined) {
    out.runtime = (cfg && cfg.runtime !== undefined) ? cfg.runtime : undefined;
  }
  if (out.runtime === undefined) out.runtime = runtimeOwnership;
  if (out.toolNames == null && cfg && cfg.toolNames != null) out.toolNames = cfg.toolNames;
  return out;
}

/**
 * 把一份「工具名集合」规整成 Set<string>（数组 / Set / 任意可迭代都收）。
 *
 * @param {unknown} raw
 * @returns {Set<string>}
 */
function toToolNameSet(raw) {
  const out = new Set();
  if (raw == null) return out;
  const add = (value) => {
    const name = typeof value === 'string' ? value.trim() : '';
    if (name) out.add(name);
  };
  if (Array.isArray(raw)) {
    for (const value of raw) add(value);
    return out;
  }
  if (typeof raw[Symbol.iterator] === 'function') {
    for (const value of raw) add(value);
  }
  return out;
}




/* ────────────────────── 改名推断（纯函数，2026-12-07 task-31） ────────────────────── */

/**
 * 把一份「工具名 → 包名」的归属表规整成 Map（**认不出的归属记成 null**）。
 *
 * @param {unknown} raw
 * @returns {Map<string, string|null>}
 */
function toOwnerMap(raw) {
  const out = new Map();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    const name = typeof key === 'string' ? key.trim() : '';
    if (!name) continue;
    const pkg = typeof value === 'string' ? value.trim() : '';
    out.set(name, pkg || null);
  }
  return out;
}

/**
 * 改名推断（**纯函数**）：旧快照 + 当前归属 ⇒ 「哪些新名其实是旧名换了个名」。
 *
 * ★★ 判定规则（2026-12-07 用户拍板，**不许自己加规则**）：
 *   1. 按包分组：旧集合（旧的归属表）、新集合（当前的归属表）；
 *   2. 某个包里 **恰好 1 个旧名消失 + 恰好 1 个新名出现** ⇒ 判定为改名（记进 `renamed`）；
 *   3. 某个包里 **消失数 ≠ 1 或出现数 ≠ 1** ⇒ **不猜**，把这些新名放进 `ambiguous`；
 *   4. 包里以前没有工具（全新安装）⇒ 该包所有新名进 `ambiguous`（= 规则 3 的「消失数 = 0」那一档）；
 *   5. 包认不出（归属缺失）⇒ 进 `ambiguous`。
 *
 * ★ 规则 5 的口径（读法说明，**这一条是本函数自己定的、必须说清**）：
 *   **只有「第一次出现」又认不出包的**工具名才算 ambiguous ——
 *   以前就见过、只是认不出属于哪个包的那些（宿主的基础工具）**不进**这份清单：
 *   它们不是「可能改过名」，而是「认不出属于哪个包」（设置页另有提示，task-32 那张单）。
 *
 * ★ 没有旧快照**也没有**旧归属（两者都空）⇒ **什么都不猜**（返回空的 renamed / ambiguous）：
 *   没有历史就没有「比对的基准」，猜出来的改名是编的。
 *   （两者有一份就够：归属表能按包比改名，快照能判断「是不是第一次出现」。）
 *
 * @param {{knownToolNames?: string[]|Set<string>, tools?: Record<string,string>,
 *          toolNames?: string[]|Set<string>, currentTools?: Record<string,string>}} input
 *        · knownToolNames —— 上一次见过的全部工具名（旧快照）；
 *        · tools          —— 上一次的归属（工具名 → 包名）；
 *        · toolNames      —— 当前工具名全集；
 *        · currentTools   —— 当前的归属（工具名 → 包名）。
 * @returns {{renamed: Map<string,string>, ambiguous: string[]}}
 *        · renamed   —— 新名 → 旧名；
 *        · ambiguous —— 说不准是不是改名的那些新名（按「新工具默认值」处理 + 供设置页展示）。
 */
export function inferRenamedTools(input = {}) {
  const oldOwners = toOwnerMap(input.tools);
  const newOwners = toOwnerMap(input.currentTools);
  const known = toToolNameSet(input.knownToolNames);
  const currentNames = toToolNameSet(input.toolNames);
  const renamed = new Map();
  const ambiguous = new Set();

  // ★ 「以前见过的工具名」= 上一次的工具名快照 ∪ 上一次的归属表里的名字。
  //   （两份是同一件事的两面：快照管「有没有见过」，归属表管「见过它属于哪个包」。）
  const previous = new Set([...known, ...oldOwners.keys()]);

  // ★ 没有旧快照 ⇒ 没有比对基准 ⇒ 什么都不猜。
  if (previous.size === 0) return { renamed, ambiguous: [] };

  // ① 按包分组。
  const oldByPkg = new Map();
  const newByPkg = new Map();
  const push = (map, pkg, name) => {
    if (!map.has(pkg)) map.set(pkg, new Set());
    map.get(pkg).add(name);
  };
  for (const [name, pkg] of oldOwners) if (pkg) push(oldByPkg, pkg, name);
  for (const [name, pkg] of newOwners) if (pkg) push(newByPkg, pkg, name);

  // ② 逐包比对：1 出 1 进 ⇒ 改名；其余 ⇒ 不猜，进 ambiguous。
  const packages = new Set([...oldByPkg.keys(), ...newByPkg.keys()]);
  for (const pkg of packages) {
    const oldNames = oldByPkg.get(pkg) || new Set();
    const newNames = newByPkg.get(pkg) || new Set();
    const disappeared = [...oldNames].filter((name) => !newNames.has(name));
    const appeared = [...newNames].filter((name) => !oldNames.has(name));
    if (disappeared.length === 1 && appeared.length === 1) {
      renamed.set(appeared[0], disappeared[0]);
    } else {
      for (const name of appeared) ambiguous.add(name);
    }
  }

  // ③ 规则 5：认不出属于哪个包 ⇒ 进 ambiguous（**只限第一次出现的**）。
  for (const name of currentNames) {
    const owner = newOwners.get(name);
    if (owner) continue;             // 有归属 ⇒ 已按包比过了
    if (previous.has(name)) continue; // 以前就见过 ⇒ 不是「可能改过名」
    ambiguous.add(name);
  }

  return { renamed, ambiguous: [...ambiguous].sort() };
}

/**
 * 判定层要用的「改名上下文」：改名表 + ambiguous 清单 + 上一轮为止的**观测历史**。
 *
 * ★ 数据从哪儿来（**唯一来源 = 归属缓存**）：
 *   `runtime` 是归属缓存那份载荷（lib/tool-ownership.js 的 loadOwnership 写出来的），
 *   里面带着 `renamedTools` / `ambiguousTools` / `previousToolNames` 三个字段。
 *   判定层**不自己扫盘、不自己猜** —— 猜不出来就不猜。
 * ★★★ 2026-12-26（t1）：这份 `known` 只用来做改名推断/旧载荷迁移基线，**不再决定是否已定档**；
 *   新工具/改名继承是否还要按规则处理看 resolveResidentSelection 的 settled/pending 状态。
 *   「没有观测历史」（known 为空）仍用来识别首次扫描基线。
 *
 * @param {object|undefined} runtime
 * @param {object} cfg
 * @returns {{renamed: Map<string,string>, ambiguous: Set<string>, known: Set<string>, hasHistory: boolean}}
 */
function renameContextOf(runtime, cfg) {
  const rt = runtime && typeof runtime === 'object' ? runtime : {};
  const source = cfg && typeof cfg === 'object' ? cfg : {};
  const renamed = new Map();
  const rawRenamed = rt.renamedTools ?? source.renamedTools;
  if (rawRenamed && typeof rawRenamed === 'object' && !Array.isArray(rawRenamed)) {
    for (const [to, from] of Object.entries(rawRenamed)) {
      const newName = typeof to === 'string' ? to.trim() : '';
      const oldName = typeof from === 'string' ? from.trim() : '';
      if (newName && oldName) renamed.set(newName, oldName);
    }
  }
  const ambiguous = toToolNameSet(rt.ambiguousTools ?? source.ambiguousTools);
  // ★ 「上一轮为止见过的工具名」= 重算**之前**的那份观测快照（previousToolNames）；
  //   拿不到就退回归属缓存里的 knownToolNames（= 上次算完看到的那些）。
  //   ★ 仅用于改名推断 + 无显式定档状态时的旧载荷迁移基线（见 resolveResidentSelection）。
  const known = toToolNameSet(rt.previousToolNames ?? source.previousToolNames
    ?? rt.knownToolNames ?? source.knownToolNames);
  return { renamed, ambiguous, known, hasHistory: known.size > 0 };
}

/**
 * 解析「哪些工具被收起」—— **判定层的唯一真相**。
 *
 * ★★★ 口径 2026-12-07（task-29，用户拍板）：
 *   `hiddenTools`（收起名单）是**唯一真相**：不在里面 = 常驻，在里面 = 收起。
 *   判定**只看工具名**：包和前缀只是设置页上的多选手段，**不参与判定**。
 *
 *   · hiddenTools    —— 被收起的工具名（★ 唯一真相）；
 *   · hiddenPackages —— 「整个包都被收起」的那些包（**仅供设置页显示**，不参与判定）；
 *   · locked         —— 锁名单（永远常驻，**不进** hiddenTools）；
 *   · ambiguous      —— 「说不准是不是改过名」的那些工具名（**仅供设置页显示**，
 *                       按「新工具默认值」处理；清单为空或缺失都不影响判定）。
 *
 * ★ **没有这个键 = 空集 = 一个都不收起**（不是「回落默认值」）：
 *   全新安装的人（配置里什么都没有）与配了 `hiddenTools` 的人走**同一条路**，
 *   代码里不再有「老格式」这个概念（老的 residentPackages / residentTools
 *   连同那套读时换算已整段删除）。
 *
 * ★★★ 2026-12-26（t1）：**观测历史**与**已定档状态**分开 —— 这是「新工具默认收起只撑一轮」的根因修复。
 *   · `knownToolNames` / `previousToolNames` 是**观测历史**（只增不减，只用来做改名比较，**不是**定档凭据）；
 *   · `settledToolNames` 是**已定档**：基线老工具、默认/改名判成常驻的、以及已经写进 hiddenTools 的；
 *   · `pendingHiddenToolNames` 是**待定隐藏**：判定层算出应当收起（新工具默认收起 / 改名继承隐藏），
 *     但还没被宿主收窄层经 configEditor 写进 hiddenTools 的名字。
 *   ⇒ 是否还要按默认/改名规则处理只看 `settled` / `pending`，**不再看观测历史里有没有它**：
 *     工具名一被扫到就进历史，但落账前始终是待定；写回失败/重扫/重启都不会把它变成老工具。
 *   ⇒ **只在字段真的缺失时迁移**（旧载荷：`settledToolNames` 与 `pendingHiddenToolNames` 两个字段都不存在，
 *     且观测历史非空）⇒ 观测历史里的老名字视为已定档一次（既有工具不被误判成新工具）。
 *     **显式空数组是真实空集**（`settledToolNames: []` 不再用 known 兜底；只要新字段存在就不走旧口径）；
 *     首次扫描（没有任何观测历史、也没有显式定档/待定）只建立基线，不把全量既有工具当成新工具收掉。
 *   ⇒ `settledToolNames` 输出前过滤锁定工具：锁定名单永远常驻，不属于任何定档/待定状态。
 *   ⇒ 没有 `hiddenTools` 的旧换算路径早已删除；`hiddenTools` 仍是唯一持久化真相，待定项只是**尚未写回的意图**。
 *
 * ★ 判定层**只算、不写配置**：
 *   · 返回的 `hiddenTools` 已包含待定隐藏项（本进程/本回合立刻按收起处理，写回失败也不静默放回常驻）；
 *   · `pendingHiddenTools` = 需要宿主追加进 hiddenTools 的完整待定清单（已含旧待定；不含锁定工具与已写入项）；
 *   · `settledToolNames` = 本次之后可持久化的完整已定档集合（待定未写回的**不在**其中）；
 *   · `configuredHiddenTools` = 本次判定读到的 hiddenTools 原样快照（只作诊断/测试读数；
 *     **不用于**推断用户是否保存过 —— 用户保存由 runtime.userSaveEpoch 确定性判定）。
 *
 * @param {{hiddenTools?: string[]|Set<string>, packageOverrides?: Record<string,string>,
 *          defaultNewToolResident?: boolean, runtime?: object, toolNames?: string[]|Set<string>,
 *          settledToolNames?: string[]|Set<string>, pendingHiddenToolNames?: string[]|Set<string>}} cfg
 * @param {object} [ctx] { toolNames, runtime }（工具全表 + 运行时归属）
 * @returns {{hiddenTools: Set<string>, hiddenPackages: Set<string>, locked: Set<string>, ambiguous: string[],
 *            pendingHiddenTools: string[], settledToolNames: string[], configuredHiddenTools: string[]}}
 */
export function resolveResidentSelection(cfg = {}, ctx) {
  const { toolNames, runtime } = normalizeResidentCtx(cfg, ctx);
  const data = ownerToolData(runtime, cfg.packageOverrides);
  const universe = toolNames != null ? [...toToolNameSet(toolNames)] : [...data.names];
  const rt = runtime && typeof runtime === 'object' ? runtime : {};

  // ★ 收起名单（**唯一真相**）：不在里面 = 常驻；没有这个键 = 空集 = 一个都不收起。
  const configuredHidden = toToolNameSet(cfg ? cfg.hiddenTools : undefined);
  const configuredHiddenTools = [...configuredHidden].sort();
  const hiddenTools = new Set(configuredHidden);

  // ★ 锁名单优先级最高：锁住的那几个**不进**收起名单（永远常驻）。
  const locked = new Set();
  for (const name of universe) if (isLockedToolName(name)) locked.add(name);
  for (const name of LOCKED_TOOL_NAMES) locked.add(name);
  for (const name of locked) hiddenTools.delete(name);

  // ★★ 2026-12-07（task-31）：改名沿用旧状态 + 新工具默认值。
  //   ★ 「已有的勾选/收起状态一条都不许变」：下面每一档都只动**尚未定档**的工具名。
  const { renamed, ambiguous, known, hasHistory } = renameContextOf(runtime, cfg);
  // ★ 默认值 = 常驻（用户 2026-12-07 拍板；老配置没这个键 ⇒ 行为与现在完全一致）。
  const defaultNewToolResident = (cfg && cfg.defaultNewToolResident) !== false;

  // ★★★ 2026-12-26（t1/t13）：已定档集合（与观测历史分开）。
  //   · 载荷里有 `settledToolNames`（**包括显式空数组**）⇒ 以它为准（真实空集，不用 known 兜底）；
  //   · 只有两个新字段**都真的缺失**（旧载荷）且观测历史非空 ⇒ 旧口径迁移一次：
  //     观测历史里「到上一轮为止」见过的名字视为已经定档的老工具（历史只增不减 ⇒ 老工具不因一次重扫被误判成新工具）；
  //   · 首次扫描（没有任何观测历史、也没有显式定档/待定）⇒ 只建立基线，不触发默认/改名规则。
  const rawSettled = rt.settledToolNames !== undefined && rt.settledToolNames !== null
    ? rt.settledToolNames
    : (cfg ? cfg.settledToolNames : undefined);
  const rawPending = rt.pendingHiddenToolNames !== undefined && rt.pendingHiddenToolNames !== null
    ? rt.pendingHiddenToolNames
    : (cfg ? cfg.pendingHiddenToolNames : undefined);
  const explicitSettled = toToolNameSet(rawSettled);
  const hasExplicitSettled = rawSettled !== undefined && rawSettled !== null;
  const hasExplicitPending = rawPending !== undefined && rawPending !== null;
  // ★ 旧口径迁移**只在两个新字段都真的缺失时**发生；任一字段存在（哪怕是 [] / undefined 之外的空集）都不迁移。
  const legacyBaseline = !hasExplicitSettled && !hasExplicitPending && hasHistory;
  const settled = legacyBaseline ? new Set(known) : new Set(explicitSettled);
  // 已在 hiddenTools 里的（用户或此前自动补记写回的）天然已定档（锁定工具除外）。
  for (const name of configuredHidden) if (!locked.has(name)) settled.add(name);

  // ★ 待定隐藏（上一轮/上次启动留下的写回意图）先并回来：写回没成功前它仍算收起、仍是待定。
  //   ★ 锁定工具即使出现在待定载荷里也被过滤掉（永不写入 hiddenTools、永不进入输出）。
  const storedPending = new Set();
  for (const name of toToolNameSet(rawPending)) {
    if (locked.has(name)) continue;          // 锁定工具永不写入、永远常驻
    if (configuredHidden.has(name)) { settled.add(name); continue; } // 已在配置里 ⇒ 写回已确认
    storedPending.add(name);
    hiddenTools.add(name);                    // 待定也按收起处理
  }

  // ★ 首次扫描基线：没有观测历史、也没有显式定档/待定 ⇒ 这批是既有工具，不是「新工具」。
  //   （hiddenTools 预配置不影响基线判定：全量既有工具都不该被默认值收掉。）
  const baselineScan = !hasHistory && explicitSettled.size === 0 && storedPending.size === 0;

  const newlyHidden = new Set();
  for (const name of universe) {
    // ① 已在收起名单 / 待定隐藏里 ⇒ 状态一条都不许变（改名继承也按它判断）。
    if (hiddenTools.has(name)) continue;
    // ② 锁名单 ⇒ 永远常驻（不参与默认/改名，也不写入 hiddenTools，**不进入定档状态**）。
    if (locked.has(name)) continue;
    // ③ 已定档（基线老工具 / 默认常驻 / 改名常驻 / 已确认写回）⇒ 状态不动。
    if (settled.has(name)) continue;
    // ④ 首次扫描只建基线。
    if (baselineScan) { settled.add(name); continue; }
    // ⑤ 改名 ⇒ **沿用旧名的状态**：旧名收起 ⇒ 新名收起（待写回）；旧名常驻 ⇒ 新名常驻（定档）。
    const oldName = renamed.get(name);
    if (oldName !== undefined) {
      if (hiddenTools.has(oldName)) {
        hiddenTools.add(name);
        newlyHidden.add(name);
        continue;
      }
      if (settled.has(oldName)) {
        settled.add(name);
        continue;
      }
      // 旧名状态判断不了 ⇒ 不猜，落回「新工具默认值」这一档。
    }
    // ⑥ 尚未定档的新工具（含改名无从判断的）⇒ 按新工具默认值。
    if (!defaultNewToolResident) {
      hiddenTools.add(name);
      newlyHidden.add(name);       // 默认收起：待写回 hiddenTools，写回确认前保持待定
    } else {
      settled.add(name);           // 默认常驻：无需写配置，直接定档
    }
  }

  // ★ 待定清单 = 旧待定（仍未写回）∪ 本轮新判定的隐藏项；已写入 hiddenTools 的 / 锁定工具不算待定。
  const pendingSet = new Set();
  for (const name of storedPending) if (!configuredHidden.has(name)) pendingSet.add(name);
  for (const name of newlyHidden) if (!configuredHidden.has(name) && !locked.has(name)) pendingSet.add(name);
  for (const name of pendingSet) settled.delete(name);
  const pendingHiddenTools = [...pendingSet].filter((name) => !locked.has(name)).sort();
  // ★ 输出前过滤锁定工具（以及纯防御：pending 里也不允许出现锁定名）。
  const settledToolNames = [...settled].filter((name) => !locked.has(name) && !pendingSet.has(name)).sort();

  // ★ 「整个包都被收起」的那些包（**仅供设置页显示**，不参与判定）。
  const hiddenPackages = new Set();
  for (const [pkg, names] of data.index) {
    if (!names.length) continue;
    let allHidden = true;
    for (const name of names) {
      if (!hiddenTools.has(name)) { allHidden = false; break; }
    }
    if (allHidden) hiddenPackages.add(pkg);
  }

  return {
    hiddenTools,
    hiddenPackages,
    locked,
    ambiguous: [...ambiguous],
    pendingHiddenTools,
    settledToolNames,
    configuredHiddenTools,
  };
}

/**
 * 这个工具是不是「常驻」（不会被收起来）。
 *
 * ★★★ **口径 2026-12-07（task-24，用户拍板）**：**只看工具名**，而且是**收起名单**模型。
 *   ① 锁名单（isLockedToolName）⇒ 永远常驻（优先级最高，不在收起名单里）；
 *   ② 在收起名单 `hiddenTools` 里 ⇒ 收起（不常驻）；
 *   ③ 其余 ⇒ 常驻（**新装的工具默认常驻** —— 用户 2026-12-07 拍板）。
 *
 *   ★ 判定**不看包、不看前缀、不看归属**：包和前缀只是设置页上的多选手段。
 *   ★ 「用户存过的配置不被默认值覆盖」这条依然成立：老配置在**读的时候**
 *     换算成收起名单（换算完由上层写回配置、删掉老字段），不是被默认值吃掉。
 *
 * @param {string} toolName
 * @param {{hiddenTools?: string[]|Set<string>, residentPackages?: string[],
 *          residentTools?: string[], packageOverrides?: Record<string,string>,
 *          runtime?: object, ctx?: object}} cfg
 * @returns {boolean}
 */
export function isResident(toolName, cfg = {}) {
  const name = String(toolName || '').trim();
  if (!name) return false;

  // ★ 锁死的工具：**永远常驻**，用户的显式名单压不住它们。
  //   这一句在读用户名单之前 ⇒ 锁的优先级高于用户配的任何名单
  //   （不然就跟受保护名单一样被用户名单覆盖，等于没锁）。
  //   按**名字**认（不按包）：归属表扫不到它们的时候按包认会漏掉。
  if (isLockedToolName(name)) return true;

  // ★ 判定**只由收起名单决定**：不在里面 = 常驻，在里面 = 收起。
  //   收起名单从 cfg.hiddenTools 读（**唯一真相**）；没有这个键 = 空集
  //   （见 resolveResidentSelection）。
  const sel = resolveResidentSelection(cfg, cfg.ctx);
  return !sel.hiddenTools.has(name);
}

/* ────────────────────── 包名显示：完整包名 / 分类标签词条 ────────────────────── */

/**
 * 列出某个包的**显示信息**。
 *
 * ★ 2026-12-09 起这里**没有中文名了**（原因见文件头 PACKAGE_INFO 的说明）：
 *   · 真包 ⇒ { name: **完整包名**, category: false, labelKey: null, official }
 *     界面直接显示 name —— 与插件市场列表一字不差；
 *   · 分类标签 ⇒ { name: 'dsh-host', category: true, labelKey: 'categoryHostBuiltin' }
 *     界面用 labelKey 去宿主语言词条里取「宿主内置 / Host built-in」，
 *     **绝不**把 dsh-host 当成包名显示（它不是包，是我们自己造的归属兜底档）。
 *
 * ★ 空输入返回 null；其余一律返回对象（未知包也只是一条「完整包名」记录 ——
 *   不编名字，也不再有「未登记」那种兜底）。
 *
 * @param {string|null} pkg 包名
 * @returns {{name: string, category: boolean, labelKey: string|null, official: boolean}|null}
 */
export function describePackage(pkg) {
  const canonical = canonicalPackage(pkg);
  if (!canonical) return null;
  const labelKey = categoryLabelKey(canonical);
  return {
    name: canonical,
    category: Boolean(labelKey),
    labelKey,
    // ★ official 来自**作者标识**判定（lib/official-bundles.js：包名以 @deepseek-ai/ 开头
    //   ⇒ 官方作者发布的）—— **不再有手写名单**（t5）：宿主升级带进新的官方包时自动就认。
    //   设置页不再显示「官方/非官方」，这个字段留给调用方自己判断。
    official: isOfficialPackage(canonical),
  };
}
