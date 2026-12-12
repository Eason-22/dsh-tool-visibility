/**
 * 宿主侧设置路由：`/dsh-tool-visibility/settings`
 *
 * ★ 本文件是**照抄** dsh-before-code/src/settings-route.js ——
 *   同一个 profile、同一套 API、已经跑起来的插件，而且踩过完全一样的坑。
 *   每段代码下面都标了「抄自 … 第 N 行」，方便对回去。
 *
 * 为什么必须有它（这就是「保存永远失败」的根因）：
 *   设置页跑在**浏览器半侧**（lib/client.js 是 classic script），而写回宿主配置的唯一
 *   官方通道 `ctx.fiber.entry` + `ctx.get('configEditor').edit(...)` **只活在宿主进程里** ——
 *   浏览器拿不到（settings-page.js 里那句 `ctx.get('configEditor')` 永远拿不到）。
 *   所以必须由**宿主自己**开一条 HTTP 路由，让浏览器 fetch 它，路由里才调 configEditor。
 *   （抄 dsh-before-code/src/settings-route.js:1-17 的根因说明 + src/client.js:470-481 的浏览器半边。）
 *
 * 与 dsh-before-code 的差异**只有三处**，其余逐字照抄：
 *   ① 写盘通道：before-code 的路由写**它自己的** settings.json（它的配置在 patch 里、
 *      宿主会拒绝 configEditor 写入 —— 见它的 src/index.js:375-376）；
 *      本插件的配置就在**自己的 patch 行**里，官方通道就是 `configEditor.edit(entry, …)`
 *      （抄 dsh-before-code/src/settings-remote.js:279-301 的 `editor.edit(entry, current => merged)`：
 *      **先读旧的再合并**，原子写由宿主负责，插件**不自己拼路径写 profile JSON**）。
 *   ② 返回值：before-code 返回 state 的**快照**；这里返回**实时 getter**（字段与语义完全一样），
 *      好让自检能看着重试一路走到放弃。
 *   ③ **宿主准入层**（2026-12-10，市场维护者在 PR #22000 合并后加的警示）：
 *      这条路由是注册在**裸 webServer** 上的 exact 路由，宿主自己那道
 *      Host/Origin + 登录围栏（长在 /api 前缀上）**根本看不到它**
 *      ⇒ 任何能访问端口的人都能读设置、还能改配置。
 *      修法**不是**自己造第二套登录，而是**去问宿主已经在跑的那一道**
 *      （`ctx.get('connection').requestRejection(request)`，
 *      抄 dshmarket/src/http.ts 的 `setRequestGateSource` / `refuseUnadmitted`）。
 *      拿不到那道闸 ⇒ 一律 503 拒绝（这条路能改配置，宁可拒绝）。
 */

import { LOCAL_CONFIG_KEYS, normalizeConfig } from './policy.js';
// ★ 读本插件自己的 package.json（engines.dsh ＝ 宿主版本范围的**唯一来源**）。
//   这个文件是**宿主侧**的（浏览器半边是 lib/client.js，由构建脚本单独打包），
//   所以用 node:fs 没问题 —— 构建脚本只把 lib/packages.js + lib/settings-page.js
//   转成 classic script，settings-route.js 根本不在浏览器产物里。
import fs from 'node:fs';
// ★ 宿主的实时归属表住在 lib/packages.js 的模块级槽位里（lib/index.js 的
//   refreshOwnerFromLiveTable 每轮探一次工具表，签名变了就重算并 setRuntimeOwnership）。
//   本文件与 lib/index.js import 的是**同一个** './packages.js' 模块实例
//   （ESM 按解析后的文件 URL 缓存）⇒ 槽位是共享的，读到的就是宿主此刻那份。
import { getRuntimeOwnership } from './packages.js';
// ★ 宿主工具视图的**唯一**入口（双线适配层，0.2.x 老宿主 + 0.3.x 注册表宿主）。
//   本文件**不再直接问宿主要工具表**（老线的 tools.view / 老线的 tools.schemas、
//   新线的注册表接口都由这一层去认）⇒ 宿主换线时，这一处不用动。
import { readHostToolView } from './host-tools.js';

/** 抄自 dsh-before-code/src/settings-route.js:23-24（路径换成我们自己的）。 */
export const SETTINGS_ROUTE_PATH = '/dsh-tool-visibility/settings';
export const SETTINGS_ROUTE_NAME = 'settings';

/**
 * 写入白名单：与 lib/policy.js 的 LOCAL_CONFIG_KEYS **同一份**（就那两个键），别的键一律不收。
 * （抄 dsh-before-code/src/settings-route.js:27-40 的 WRITABLE_KEYS 写法。）
 */
export const WRITABLE_KEYS = Object.freeze([...LOCAL_CONFIG_KEYS]);

/**
 * 归属表载荷的五个字段（页面那份 runtimeOwnership 的形状）。
 *
 * ★ 为什么就这五个（2026-12-04 task-9）：
 *   浏览器半侧真正要的就这五个 ——
 *     tools            工具 → 包（归属判定）
 *     hostPackageTools 宿主自带包的工具
 *     hostToolNames    **宿主此刻注册着的工具名**（页面的名单就是它）
 *     verdicts         包名 → owner/absent/unknown
 *     degraded         宿主这次算归属时是不是降级的
 *   其余字段（stats / diagnostics / unmapped …）页面一个都不读，**不挂上去** ——
 *   路由是同源 HTTP 响应，带的东西越少越好。
 */
export const OWNERSHIP_FIELDS = Object.freeze([
  'degraded', 'tools', 'hostPackageTools', 'hostToolNames', 'verdicts',
]);

/**
 * 把宿主此刻的归属表整理成「页面能直接用」的形状。
 *
 * 缺什么补什么，形状永远是那五个键 ⇒ 浏览器侧不用到处判空。
 *
 * @param {object|null|undefined} source lib/packages.js 槽位里的那份
 * @returns {{degraded: boolean, tools: object, hostPackageTools: object, hostToolNames: string[], verdicts: object}}
 */
export function pickOwnership(source) {
  const out = {
    degraded: false,
    tools: {},
    hostPackageTools: {},
    hostToolNames: [],
    verdicts: {},
  };
  if (!source || typeof source !== 'object') return out;
  if (source.degraded === true) out.degraded = true;
  if (source.tools && typeof source.tools === 'object') out.tools = source.tools;
  if (source.hostPackageTools && typeof source.hostPackageTools === 'object') {
    out.hostPackageTools = source.hostPackageTools;
  }
  if (Array.isArray(source.hostToolNames)) {
    out.hostToolNames = source.hostToolNames.filter((n) => typeof n === 'string' && n.trim());
  }
  if (source.verdicts && typeof source.verdicts === 'object') out.verdicts = source.verdicts;
  return out;
}

/** 抄自 dsh-before-code/src/settings-route.js:61-67。 */
const safeGet = (ctx, key) => {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(key) : ctx?.[key];
  } catch {
    return undefined;
  }
};

/**
 * 取**宿主的准入闸**（host admission gate）—— 问宿主自己那道，不自己造第二套登录。
 *
 * ★ 宿主有两代授权层，**两把锁的形状不一样，但语义是同一件事**：
 *   ① 老锁 `connection.requestRejection(request)`
 *      —— 宿主**第一代**授权层：先过宿主自己的 Host/Origin 围栏，再过宿主的浏览器登录。
 *      返回 **403 / 401** 表示这个请求**不被接纳**，返回 **undefined** 表示放行。
 *      （宿主侧实现见 dsh 的 client-connection：`admit()` 里
 *      `isTrusted` 不过 ⇒ 403；没有已认证的浏览器会话也没有 API 凭据 ⇒ 401。）
 *   ② 新锁 `connection.admit(request)`
 *      —— 宿主**第二代**授权层：**同一份**判定，但返回的是结构体
 *      `{ rejection: 401 | 403 }`（拒）或 `{ peer: … }`（放行）。
 *      ★ 这两把锁**不是**两套语义，是同一份判定的两种返回形状 —— 别自己另编一套映射。
 *
 * ★ 为什么要有两把（版本故事；**具体版本范围只写在 package.json 的 engines.dsh 里**，这里不重复）：
 *   · 老锁那代宿主**没有统一授权层** —— 只有它自己的 /api 走围栏，
 *     裸 webServer 上的 exact 路由它**根本看不到** ⇒ 这条路由**必须自己拦**：
 *     去问宿主那道闸，把它的答复原样回给客户端。
 *   · 新锁那代宿主**自己加了统一授权层**（默认所有网页接口都要授权），
 *     同时把老锁换成了新锁 ⇒ 问它同一件事即可，语义一样。
 *   · 两把都没有 ⇒ 没有闸可问 ⇒ 一律 503 拒绝（fail-closed）。
 *
 * ★ 选择顺序**写死**：老锁优先、新锁次之、都没有就拒绝。
 *   为什么老锁优先：宿主同一代里两把可能**同时**存在，
 *   而老锁的返回形状更简单（直接是状态码），行为与本插件接入之初**完全一致** ⇒ 不动它。
 *
 * ★ 为什么这道闸是关键（2026-12-10，市场维护者在 PR #22000 合并后加的警示）：
 *   本插件的设置路由是注册在**裸 webServer** 上的 exact 路由，
 *   而宿主自己的围栏长在 `/api` 前缀上 ⇒ **exact 路由它根本看不到**
 *   ⇒ 宿主开着登录时，没会话的客户端照样能读设置、还能改配置。
 *   修法是**问宿主已经在跑的那一道**（抄 dshmarket/src/http.ts 的同一招），
 *   **不是**自己再造一套登录 —— 两套登录迟早对不上。
 *
 * ★ 为什么**每次请求现取**（不是注册路由时取一次）：
 *   插件 apply 的时机比宿主的 connection 服务早（跟 webServer 一样，
 *   注册路由那段本来就写了 30 次重试）。注册时取一次，碰上服务还没到，
 *   拿到的就是永久的 undefined ⇒ 门锁永远是「没有」⇒ 要么全拒、要么全放。
 *   每次现取，后到的服务**立刻**生效（抄 dshmarket #729 的那条教训：
 *   「服务没到」与「没有这道闸」曾经长得一模一样，把洞藏住了）。
 *
 * @param {object} ctx 插件 context（宿主注入）
 * @returns {((request: any) => number|undefined)|undefined}
 *   准入闸：调用它 ⇒ **undefined / null** 表示放行，**其它任何值**都表示拒绝
 *   （状态码由调用处取；形状不认识的一律当拒绝 —— fail-closed）。
 *   宿主两把锁都没有时返回 undefined（调用处据此 503 拒绝）。
 */
export function resolveHostGate(ctx) {
  const connection = safeGet(ctx, 'connection');
  if (!connection) return undefined;

  // ① 老锁优先（宿主第一代授权层）：requestRejection(request) → number | undefined
  if (typeof connection.requestRejection === 'function') {
    // ★ 保留 connection 作为 this（宿主那道闸读的是它自己的 trustedHosts / 浏览器登录态）。
    return (request) => connection.requestRejection(request);
  }

  // ② 新锁（宿主第二代授权层）：admit(request) → { rejection: number } | { peer: … }
  if (typeof connection.admit === 'function') {
    return (request) => {
      let result;
      try {
        result = connection.admit(request);
      } catch {
        // ★ 闸自己抛错 = 它**没有准入**任何东西 ⇒ 当拒绝（fail-closed）。
        return 403;
      }
      if (result === undefined || result === null) return undefined;
      if (typeof result === 'object') {
        if ('rejection' in result) {
          const status = result.rejection;
          // ★ 状态码不合法（不是整数 / 不在 4xx-5xx）⇒ 仍按拒绝处理，用 403 答复。
          return (Number.isInteger(status) && status >= 400 && status <= 599) ? status : 403;
        }
        if ('peer' in result) return undefined;   // 宿主认了 ⇒ 放行
      }
      // ★ 形状不认识 ⇒ 不猜、不放行（fail-closed）。
      return 403;
    };
  }

  // ③ 两把都没有 ⇒ 没有闸可问（调用处 503 拒绝）
  return undefined;
}

/**
 * 读本插件 **package.json 里的 `engines.dsh`**（宿主版本范围的**唯一来源**）。
 *
 * ★ 为什么现读、绝不写死（2026-12-10，t7）：
 *   版本号一旦在这份代码里写死，就和 package.json 的 engines.dsh 变成**两个来源** ——
 *   改了一个忘了另一个，日志就会把人引到错的版本上。
 *   （上一版就写着「宿主需要 DSH ≥ 某个写死的版本」，而**新版本**起宿主恰恰把
 *   requestRejection 换成了 admit() ⇒ **照那句话升宿主，门锁反而整段没了** —— 因果说反了。）
 *   ⇒ 版本范围只从 package.json 现读；读不到就说读不到，**不猜、不写死**。
 *
 * ★ 读不到 / 没有 / 不是字符串 ⇒ 返回 undefined，**不抛错**：
 *   这只是一句日志里的说明，读不到它绝不能让插件加载失败。
 *
 * @returns {string|undefined} engines.dsh 的**原值**（含比较符）；读不到 ⇒ undefined
 */
export function readHostEngineRange() {
  try {
    // ★ ../package.json ＝ 插件根下的那个（lib/ 的上一层），装成 npm 包时也一样在。
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const pkg = JSON.parse(raw);
    const range = pkg?.engines?.dsh;
    return typeof range === 'string' && range.trim() !== '' ? range : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 门锁缺失时那句话里的「宿主版本要求」说明。
 *
 * ★ 读得到 ⇒ 把 package.json 的 engines.dsh **原值**写出来（含比较符，别改写）。
 * ★ 读不到 ⇒ **不给版本号**，只说去哪儿看 —— 宁可少说一句，
 *   也不能说一句错的（上一版就是把版本说反了）。
 *
 * @returns {string}
 */
export function describeHostRequirement() {
  const range = readHostEngineRange();
  return range
    ? `本插件要求的宿主版本范围：DSH ${range}（来自 package.json 的 engines.dsh）`
    : '本插件要求的宿主版本范围见 package.json 的 engines.dsh（这里读不到，就不给版本号）';
}

/** 抄自 dsh-before-code/src/settings-route.js:70-80。 */
export function resolveConfigEditor(ctx) {
  const direct = safeGet(ctx, 'configEditor');
  if (direct && typeof direct.edit === 'function') return direct;
  try {
    const service = ctx?.configEditor;
    if (service && typeof service.edit === 'function') return service;
  } catch {
    /* ignore */
  }
  return null;
}

/** 抄自 dsh-before-code/src/settings-route.js:83-100。 */
export function findOwnEntry(editor, packageName) {
  let entries = [];
  try {
    entries = typeof editor.entries === 'function' ? editor.entries() : [];
  } catch {
    return null;
  }
  if (!Array.isArray(entries)) return null;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const options = entry.options && typeof entry.options === 'object' ? entry.options : null;
    for (const candidate of [options ? options.id : undefined, entry.patchId, entry.id]) {
      if (candidate === undefined || candidate === null) continue;
      if (String(candidate) === packageName) return entry;
    }
  }
  return null;
}

/**
 * 找回「我们自己这一行」的配置条目。
 *
 * ★ 抄 dsh-before-code/src/index.js:470-493 的 findOwnEntry：
 *   先按条目清单找（entry.options.id / patchId / id 三种都认），
 *   找不到再兜底 `ctx.fiber.entry`（宿主把条目直接挂在 fiber 上的旧路径不丢）。
 */
export function resolveOwnEntry(ctx, editor, packageName) {
  const found = findOwnEntry(editor, packageName);
  if (found) return found;
  try {
    return ctx?.fiber?.entry;
  } catch {
    return undefined;
  }
}

/** 抄自 dsh-before-code/src/settings-route.js:102-110（只接受本机回环）。 */
const isLoopback = (req) => {
  const remote = req?.socket ? req.socket.remoteAddress : undefined;
  return (
    remote === undefined
    || remote === '127.0.0.1'
    || remote === '::1'
    || remote === '::ffff:127.0.0.1'
  );
};

/** 抄自 dsh-before-code/src/settings-route.js:112-128。 */
const readJsonBody = (req) =>
  new Promise((resolve, reject) => {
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

/**
 * 值形状校验：这两个键都是**字符串数组**。
 * （抄 dsh-before-code/src/settings-remote.js:315-320 的 validate() 那一段。）
 * @returns {string} 出错时的说明；没问题返回空串。
 */
function badValue(changes) {
  for (const key of Object.keys(changes)) {
    const value = changes[key];
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      return `${key} must be a list of strings`;
    }
  }
  return '';
}

/**
 * 宿主**此刻**注册着的工具名 —— 校验提交的工具名单用（2026-12-05 task-35）。
 * ★ 三条纪律（为什么这么定）：
 *   ① **只用实时来源**：宿主自己的**工具视图**（经 lib/host-tools.js 适配层读：
 *      老宿主走 `tools.view(scope)`、新宿主走注册表的 `getAll`）+ 归属表里
 *      那份实时宿主工具表（`getRuntimeOwnership().hostToolNames` —— 它每轮按实时
 *      工具表重算，见 lib/index.js 的 refreshOwnerFromLiveTable）。
 *      **绝不**用产物里烘的那份（lib/client.js 的 `__DT_OWNERSHIP__`）：
 *      那份是「构建那台机器的磁盘状态」，装到别的机器上就是错的 ——
 *      2026-12-05 那次事故的根就在这儿（页面显示 191 条、真表 74 条）。
 *   ② **只多不少**：几路取**并集**。现场那一路（宿主工具视图）看不到
 *      **发布层**的工具（ops_* 全在发布层），归属表那一路看得到；
 *      只看一路会把「真有的工具」误判成「不存在」⇒ 用户就存不下去。
 *   ③ **读不到就说读不到**：读不到**不许**当成「宿主没有这些工具」，
 *      也不许当成「随便写」。
 *
 * ★ 为什么宿主那一路走适配层（2026-12-12，宿主注册表那代）：
 *   新一代宿主把 `tools.view / tools.schemas / tools.executable` **整个删了**
 *   （换成注册表接口）⇒ 本文件**不许**再直接问宿主要工具表 ——
 *   一问就抛错，一抛错这道闸就永远 503（用户再也存不了设置）。
 *   口径统一交给 lib/host-tools.js（它同时认两条线），本文件只认它返回的形状。
 *   ★ 版本范围只有一个来源（package.json 的 engines.dsh）—— 这里不写死任何版本号。
 *
 * @param {object} ctx 插件 context（宿主注入）
 * @param {object} [options]
 * @param {Function} [options.getToolNames] 自检注入口：返回工具名数组（返回 null / 抛错 = 读不到）
 * @param {any} [options.agent] 会话作用域（老宿主那线要它；没有就当全局视图读）
 * @returns {{readable: boolean, hasToolService: boolean, names: Set<string>, sources: string[], reason: string}}
 */
export function readLiveToolNames(ctx, options = {}) {
  const names = new Set();
  const sources = [];
  let readable = false;

  const take = (source, list) => {
    if (!Array.isArray(list)) return;
    readable = true;
    sources.push(source);
    for (const item of list) {
      const name = typeof item === 'string' ? item : (item && item.name);
      if (typeof name === 'string' && name.trim()) names.add(name);
    }
  };

  // ① 注入口（自检用；返回 null / 抛错 = 这一路读不到）
  if (typeof options.getToolNames === 'function') {
    try {
      take('injected', options.getToolNames());
    } catch {
      /* 这一路读不到 */
    }
  }

  // ② 宿主自己的工具视图（**经适配层**读：老线 view / 新线注册表 getAll）
  //   ★ 本文件不再直接调用宿主已删除的接口（tools.schemas / tools.view / tools.executable）；
  //   认线、认字段、fail-open 全在 lib/host-tools.js 里 —— 本文件只认它返回的形状。
  const view = readHostToolView(ctx && ctx.tools, options.agent);
  // ★ 判据用 `source`（不是 `line`）：适配层有一条「极老宿主」的退化兜底
  //   （既没有 view 也没有 getAll，只有 schemas）—— 那一条 source='schemas'，
  //   读出来的名字**照样算数**（只是来源换了）；source='none' 才是真读不到。
  if (view && view.source && view.source !== 'none') {
    // known = 宿主「知道」的全集（老线 = knownNames ∪ visible ∪ restrictable，
    // 新线 = 全量目录 ∪ 本会话可见）⇒ 这一路永远只多不少。
    // ★ 读不出来（宿主抛错、且一个名字都没拿到）⇒ **不算读到**（readable 仍为 false）
    //   ⇒ 校验走 fail-closed（503 拒绝写入），跟以前「读不到就拒绝」一个口径。
    if (view.known.length > 0 || !view.error) {
      take(`host-tool-view:${view.source}`, view.known);
    }
  }

  // ③ 归属表里那份实时宿主工具表（含发布层那一批）
  try {
    const ownership = getRuntimeOwnership();
    if (ownership && Array.isArray(ownership.hostToolNames)) {
      take('runtime-ownership', ownership.hostToolNames);
    }
  } catch {
    /* 读不到 */
  }

  return {
    readable,
    hasToolService: Boolean(ctx && ctx.tools),
    names,
    sources,
    reason: readable
      ? ''
      : '宿主没有给出可读的工具表（宿主工具视图与运行时归属表都读不到）',
  };
}

/**
 * 宿主此刻注册着的工具名（**实时工具表**）—— 经适配层读，两条线同一口径。
 *
 * ★ 与 readLiveToolNames 的差别：那个是「校验用的名单」（并集、fail-closed），
 *   这个是「页面要显示的那份宿主工具表」（只要宿主此刻知道的名字）。
 * ★ 读不到 ⇒ 返回空数组（**不抛错**）⇒ 调用方按「没有额外名字」处理。
 *
 * @param {object} ctx 插件 context（宿主注入）
 * @param {{agent?: any}} [options]
 * @returns {string[]}
 */
export function readLiveHostToolNames(ctx, options = {}) {
  try {
    const view = readHostToolView(ctx && ctx.tools, options.agent);
    if (!view || !Array.isArray(view.known)) return [];
    return view.known.filter((n) => typeof n === 'string' && n.trim());
  } catch {
    return [];
  }
}

/**
 * 写盘前的**名单校验**（2026-12-05 task-35）。
 *
 * ★ 为什么要有这道闸（那次真事故的另一半）：
 *   页面侧那道闸（task-33）管的是「**页面上显示的东西**是不是真的」；
 *   这道闸管的是「**发进来的**名单是不是真的」——
 *   绕过页面直接往这条 HTTP 路由发请求，那道闸根本管不着。
 *   口径 = 提交的每个 residentTools 名字都必须出现在宿主**此刻**的工具表里。
 *
 * ★ 三种结果：
 *   ① 名单里有对不上的名字 ⇒ **整份拒绝**（400 + 中文说明）。
 *      不删那个名字、也不静默跳过 —— 静默跳过等于把「显示错的那批」偷偷写进去。
 *   ② 实时工具表**读不到** ⇒ **整份拒绝**（503 + 中文说明）：
 *      读不到就是核对不了；核对不了还放行 = 把校验当摆设（fail-closed）。
 *   ③ 宿主**根本没有工具表服务**（ctx.tools 不存在）且也没有运行时归属表 ⇒
 *      无从核对 ⇒ 跳过工具名校验（**只**在自检/降级环境出现：真宿主必然有
 *      ctx.tools —— 本插件 `export const inject = ['tools']`），并留一条警告。
 *
 * ★ residentPackages **不在这里拦**：它存的是**工具名前缀**（codekg_ / ops_ …），
 *   不是工具名（见 lib/policy.js 的 DEFAULTS 注释），拿工具表核对不了。
 *
 * @param {object} changes 提交的那两个白名单键
 * @param {{ctx?: object, options?: object, warn?: Function}} [deps]
 * @returns {{ok: boolean, status?: number, error?: string, detail?: string, unknown?: string[], skipped?: boolean}}
 */
export function checkSubmittedToolNames(changes, deps = {}) {
  const { ctx, options = {}, warn } = deps;
  const submitted = Array.isArray(changes && changes.hiddenTools)
    ? changes.hiddenTools.filter((name) => typeof name === 'string' && name.trim())
    : [];
  // 没有工具名要核对 ⇒ 没什么可拦
  if (submitted.length === 0) return { ok: true, skipped: false };

  const live = readLiveToolNames(ctx, options);

  if (!live.readable) {
    if (!live.hasToolService) {
      if (typeof warn === 'function') {
        warn('宿主没有工具表服务（ctx.tools 不存在），本次跳过工具名校验（只在自检/降级环境会发生）');
      }
      return { ok: true, skipped: true };
    }
    return {
      ok: false,
      status: 503,
      error: 'no-live-tool-table',
      detail: `读不到宿主的实时工具表，工具名单无法核对，已拒绝写入（${live.reason}）`,
    };
  }

  const unknown = submitted.filter((name) => !live.names.has(name));
  if (unknown.length > 0) {
    return {
      ok: false,
      status: 400,
      error: 'unknown-tool',
      detail: `提交的工具名在宿主当前的工具表里不存在：${unknown.join('、')}。已拒绝写入（一个字都没写）`,
      unknown,
    };
  }
  return { ok: true, skipped: false };
}

/**
 * 挂上设置路由。
 *
 * @param {object} options
 * @param {any}    options.ctx            插件 context
 * @param {object} [options.current]      当前生效值（GET 的初始读数）
 * @param {string} [options.packageName]  包名，默认 dsh-tool-visibility
 * @param {Function} [options.warn]       logger.warn
 * @param {Function} [options.info]       logger.info
 * @param {Function} [options.getOwnership] 读宿主实时归属表（自检注入假表用；默认读 packages.js 的槽位）
 * @param {Function} [options.getRestrictableNames] 读宿主此刻的「可被收」名单（tools.view(scope).restrictableNames）；
 *        读不到 ⇒ 返回 null ⇒ 页面一个都不标「收不掉」（宁可不标，也不骗人）
 * @returns {{registered: boolean, reason?: string, attempt?: number, path: string, handler: Function}}
 */
export function registerSettingsRoute(ctxOrOptions, maybeOptions) {
  // ★ 入口形状两种都收：
  //   before-code 是 registerSettingsRoute(options)（ctx 在 options 里），
  //   任务单写的是 registerSettingsRoute(ctx, options)。这里都认，调用方不用猜。
  const looksLikeCtx = (value) => Boolean(value)
    && typeof value === 'object'
    && (typeof value.get === 'function'
      || typeof value.effect === 'function'
      || (value.logger && typeof value.logger === 'object'));
  let options;
  if (maybeOptions && typeof maybeOptions === 'object') {
    options = { ...maybeOptions };
    options.ctx = options.ctx ?? ctxOrOptions;
  } else if (ctxOrOptions && typeof ctxOrOptions === 'object' && ctxOrOptions.ctx !== undefined) {
    options = { ...ctxOrOptions };
  } else if (looksLikeCtx(ctxOrOptions)) {
    options = { ctx: ctxOrOptions };
  } else {
    options = {};
  }

  const ctx = options.ctx;
  const warn = typeof options.warn === 'function' ? options.warn : () => {};
  const info = typeof options.info === 'function' ? options.info : () => {};
  const packageName =
    typeof options.packageName === 'string' && options.packageName !== ''
      ? options.packageName
      : 'dsh-tool-visibility';

  let cached = { ...(options.current || {}) };
  let attempt = 0;
  const MAX_ATTEMPTS = 30;
  // 与 dsh-autorestart 同节奏：30 次 × 2000ms（它实测 60 秒内 webServer 必定就绪）
  const RETRY_MS = 2000;
  let state = { registered: false, reason: 'not-tried' };
  // ★ 宿主准入闸拿不到时只 warn **一次**（别把日志刷爆）：这条路能改配置，
  //   拿不到闸就一直 503 —— 一句清楚的话比一万条重复有用。
  let gateMissingWarned = false;

  // 抄自 dsh-before-code/src/settings-route.js:159-166（只留白名单里的键）。
  const pick = (value) => {
    const out = {};
    if (!value || typeof value !== 'object') return out;
    for (const key of WRITABLE_KEYS) {
      if (value[key] !== undefined) out[key] = value[key];
    }
    return out;
  };

  /**
   * 读宿主**此刻**的归属表（task-9）。
   *
   * 默认读 lib/packages.js 的模块级槽位 —— 那是宿主每轮探工具表算出来的那份
   * （lib/index.js 的 refreshOwnerFromLiveTable：签名变了就重算并 setRuntimeOwnership）。
   * options.getOwnership 是给自检用的注入口（注入假表，不碰真机）。
   *
   * 读不到（宿主还没算好 / 抛错）⇒ 返回 null ⇒ GET 里那份就是空表，
   * 浏览器侧会把它当成「没拿到」⇒ 退回构建期烘进去那份（页面不白屏）。
   */
  const readOwnership = () => {
    try {
      const source = typeof options.getOwnership === 'function'
        ? options.getOwnership()
        : getRuntimeOwnership();
      return source && typeof source === 'object' ? source : null;
    } catch {
      return null;
    }
  };

  /**
   * 读宿主此刻的「可被收」名单（🟡「收不掉」那一类的**唯一**判据）。
   *
   * ★ 数据源 = `tools.view(scope).restrictableNames`（**宿主自己的话**，由 lib/index.js 注入）。
   *   全集 − 可被收 = 收不掉 ⇒ 设置页据此把那一类灰掉、写清原因。
   * ★ **不许在这里写死任何工具名或前缀**（方案 2026-12-06 第二节的铁律）：
   *   宿主以后多一种「不让收」的工具，页面自动认出来，代码一个字都不用改。
   * ★ 读不到 / 抛错 ⇒ 返回 null（= 没拿到）⇒ 页面一个都不标
   *   （把「没拿到」当成「全都收不掉」会把整页灰掉 —— 那比不标更糟）。
   *
   * ★ 兜底那一份（2026-12-12，宿主注册表那代）：
   *   **注入优先**（lib/index.js 给的是**会话作用域**那份，宿主自己的话）；
   *   拿不到（没注入 / 注入的那路读空）⇒ 退回适配层（lib/host-tools.js）读的
   *   宿主工具视图 —— 它认两条线（老宿主 view / 新宿主注册表 getAll）。
   *   ★ 为什么要有兜底：新宿主上 `tools.view` 已被删除 ⇒ 会话作用域那一份
   *   在宿主没跑过一轮收窄之前是空的 ⇒ 页面一个都不标（信息全丢）。
   *   ★ 兜底**不覆盖**注入值（注入那路更准：它是**这个会话**的口径）。
   *
   * @returns {string[]|null}
   */
  const readRestrictableNames = () => {
    try {
      if (typeof options.getRestrictableNames === 'function') {
        const names = options.getRestrictableNames();
        if (Array.isArray(names)) {
          const out = names.filter((n) => typeof n === 'string' && n.trim());
          if (out.length) return out;
        }
      }
    } catch {
      /* 注入那一路读不到 ⇒ 走兜底 */
    }
    // 兜底：经适配层读宿主工具视图（两条线都认）
    try {
      const view = readHostToolView(ctx && ctx.tools, options.agent);
      if (view && Array.isArray(view.restrictable)) {
        const out = view.restrictable.filter((n) => typeof n === 'string' && n.trim());
        if (out.length) return out;
      }
    } catch {
      /* 读不到 ⇒ null（页面一个都不标） */
    }
    return null;
  };

  // 抄自 dsh-before-code/src/settings-route.js:168-206。
  const handler = (req, res) => {
    const send = (status, payload) => {
      res.statusCode = status;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify(payload));
    };

    // ★★★ 宿主准入层：**第一行就问**，问不到就拒（2026-12-10，PR #22000 的警示）★★★
    //   宿主那道闸 ＝ 宿主自己的 Host/Origin 围栏 ＋ 宿主的浏览器登录
    //   （老锁 connection.requestRejection / 新锁 connection.admit，见 resolveHostGate）。
    //   本路由是裸 webServer 上的 exact 路由，宿主自己那道围栏**看不到它**
    //   ⇒ 不问它，就等于没人管。
    //   闸说「拒」＝ 宿主不认这个请求 ⇒ 原样答复，
    //   **不继续处理请求**（一个字节都不读、一个字都不写）。
    const gate = resolveHostGate(ctx);
    if (!gate) {
      // ★ 拿不到闸 = 没人能判定「这个请求准不准」⇒ **宁可拒绝**：
      //   这条路能改配置，裸放行等于把「没门」当成「门开着」。
      if (!gateMissingWarned) {
        gateMissingWarned = true;
        // ★ 版本范围**现读** package.json 的 engines.dsh（不写死）：写死就会变成第二个来源，
        //   改了一个忘了另一个，日志就会把人说反（上一版写死了一个「宿主需要升到」的版本，
        //   而**新版本**起宿主恰恰把 requestRejection 换成了 admit()
        //   ⇒ 照它升宿主，门锁反而整段没了）。
        warn(`宿主没有提供准入闸（ctx.get("connection") 上既没有 requestRejection 也没有 admit）：设置路由一律 503 拒绝，不放行（${describeHostRequirement()}）`);
      }
      return send(503, {
        ok: false,
        error: 'no-host-gate',
        detail: '宿主没有提供准入闸（connection.requestRejection / connection.admit 都没有），无法判定请求是否获准；这条路由能改配置，已拒绝。',
      });
    }
    let rejection;
    try {
      rejection = gate(req);
    } catch {
      // ★ 闸自己抛错 = 它**没有准入**任何东西。放行等于把宿主的一个 bug
      //   变成这次要堵的那个洞（抄 dshmarket/src/http.ts 的 refuseUnadmitted）。
      rejection = 403;
    }
    // ★★ fail-closed（t9 收紧）：**只有 undefined / null 才放行**，其它任何返回值一律当拒绝。
    //   以前只把「数字」当拒绝 ⇒ 宿主若返回非数字的真值（字符串 / 对象 / true），
    //   会被当成「放行」继续处理请求 —— 那是把洞留给将来（verifier-2 在 t8 挖出来的）。
    if (rejection !== undefined && rejection !== null) {
      // 只认合法的错误状态码；别的数字（如 200 / 0）与不认识的值一律用 403 答复，
      // 绝不当成放行，也绝不把非法状态码写进响应。
      const status = (Number.isInteger(rejection) && rejection >= 400 && rejection <= 599) ? rejection : 403;
      return send(status, {
        ok: false,
        error: status === 401 ? 'host-login-required' : 'host-rejected',
        detail: status === 401
          ? '这个请求没有通过宿主的准入闸（401）：需要先登录 DSH，请重新打开 dsh web 启动时打印的那个网址。'
          : '这个请求没有通过宿主的准入闸（403）：宿主判定这个请求的来源不受信任，已拒绝。',
      });
    }

    if (!isLoopback(req)) return send(403, { ok: false, error: 'loopback-only' });

    if (req.method === 'GET') {
      const ownership = pickOwnership(readOwnership());
      // ★★ 2026-12-12（宿主注册表那代）：宿主此刻的**实时工具表**经适配层补进
      //   ownership.hostToolNames（宿主自己的话，两条线同一口径）。
      //   ★ 为什么补：归属表那份（getRuntimeOwnership().hostToolNames）是**上一轮**
      //   算出来的；新宿主上它可能还没算（或者算的是老接口那份）⇒ 页面一个工具都不显示。
      //   ★ 只多不少：**只并入、不删**（宿主此刻知道的工具名一个都不许少）。
      const liveNames = readLiveHostToolNames(ctx, options);
      if (liveNames.length > 0) {
        const merged = new Set(ownership.hostToolNames);
        for (const name of liveNames) merged.add(name);
        ownership.hostToolNames = [...merged];
      }
      return send(200, {
        ok: true,
        value: pick(cached),
        routeRegistered: true,
        // ★ 实时归属表（2026-12-04 task-9）：**页面打开那一刻**宿主的工具名单。
        //   以前浏览器侧只能拿到**构建期**烘进产物的那份（读的是构建那台机器的磁盘），
        //   于是同一份产物装到托管实例上就会显示另一台机器的名单（实测 191 vs 真表 74）。
        //   ⇒ 同一个 GET 里多挂一份实时表；浏览器拿到就用它，拿不到就退回烘进去那份
        //   （那份**不许删** —— 它是降级兜底）。
        ownership,
        // ★★ 2026-12-06（单 4 收尾）：宿主此刻的「可被收」名单 ——
        //   设置页靠它认🟡「收不掉」（宿主不让收的那些）：全集 − 可被收 = 收不掉。
        //   ★ **不写死任何工具名或前缀**（方案铁律）：值来自宿主自己的工具视图。
        //   ★ 拿不到 ⇒ null ⇒ 页面一个都不标（宁可不标，也不把整页灰掉）。
        restrictableNames: readRestrictableNames(),
      });
    }

    if (req.method !== 'POST') {
      res.setHeader('allow', 'GET, POST');
      return send(405, { ok: false, error: 'method-not-allowed' });
    }

    const contentType = String(req.headers?.['content-type'] || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return send(415, { ok: false, error: 'json-required' });
    }

    void readJsonBody(req)
      .then(async (body) => {
        const incoming = body && typeof body === 'object' ? body.changes || body : {};
        const changes = pick(incoming);
        if (Object.keys(changes).length === 0) {
          return send(400, { ok: false, error: 'no-writable-key' });
        }
        const bad = badValue(changes);
        if (bad) {
          return send(400, { ok: false, error: 'bad-value', detail: bad });
        }

        // ★ 写盘前的**名单校验**（2026-12-05 task-35）：
        //   提交的 residentTools 必须跟宿主此刻的真实工具表对得上 —— 对不上就**整份拒绝**，
        //   一个字都不写。这是「绕过页面直接发请求」那条路的闸：
        //   页面侧那道闸（task-33）管的是「页面上显示的是不是真的」，
        //   这里管的是「**发进来的**是不是真的」—— 两条路各管一半，缺一不可。
        const guard = checkSubmittedToolNames(changes, { ctx, options, warn });
        if (!guard.ok) {
          warn(`设置保存被拒绝（${guard.error}）：${guard.detail}`);
          return send(guard.status, {
            ok: false,
            error: guard.error,
            detail: guard.detail,
            unknown: guard.unknown || [],
          });
        }

        // ★ 写盘只走官方通道（抄 dsh-before-code/src/settings-remote.js:279-301）：
        //   ctx.fiber.entry + ctx.get('configEditor').edit(entry, current => merged)
        //   —— 先读旧的再合并；原子写由宿主负责，插件**不自己拼路径写 profile JSON**。
        const editor = resolveConfigEditor(ctx);
        if (!editor) {
          return send(503, {
            ok: false,
            error: 'no-config-editor',
            detail: '宿主没有提供 configEditor（无法保存配置）',
          });
        }
        const entry = resolveOwnEntry(ctx, editor, packageName);
        if (entry === undefined || entry === null) {
          return send(503, {
            ok: false,
            error: 'no-entry',
            detail: '宿主没有把这一行的配置条目交给插件（entry 缺失），无法保存配置',
          });
        }
        await editor.edit(entry, (current) => ({ ...(current ?? {}), ...changes }));
        // ★★ 2026-12-06（task-69）：写完之后**重新规整**一次 ——
        //   页面读到的「权威配置」必须是**判定层用的那份**（normalizeConfig 的产物）。
        //   以前这里是 `cached = { ...cached, ...changes }` ⇒ 缓存里躺着**用户写进去的原始值**
        //   （没 trim / 没去重 / 没丢空条目 / 没走本地退路合并）⇒
        //   页面按原始值算勾选、判定层按规整值判 ⇒ 又一处同源脱节。
        //   ★ 规整用的是**同一个** normalizeConfig（lib/policy.js）——
        //     判定层的 runtime.config 就是它的产物（lib/index.js 里 config: normalized）。
        //   ★ 规整是幂等的：normalizeConfig(normalized) ≈ normalized
        //     （只有用户刚改的那两个键会变）。
        cached = normalizeConfig({ ...cached, ...changes }, { warn });
        info('设置已通过插件路由写回宿主配置', { keys: Object.keys(changes) });
        return send(200, { ok: true, value: pick(cached), routeRegistered: true });
      })
      .catch((error) => send(400, {
        ok: false,
        error: 'edit-failed',
        detail: String(error && error.message ? error.message : error),
      }));
  };

  const route = { kind: 'exact', path: SETTINGS_ROUTE_PATH, handler };

  // ★ 必须重试：apply 时机比宿主的 webServer 服务早，一次拿不到不等于没有
  //   （抄 dsh-before-code/src/settings-route.js:210-241）。
  const tryRegister = () => {
    attempt += 1;
    const webServer = safeGet(ctx, 'webServer');
    if (!webServer || typeof webServer.register !== 'function') {
      if (attempt >= MAX_ATTEMPTS) {
        warn('宿主始终没有 webServer 服务，设置路由未注册：设置页会如实报「路由没就绪」，不会假装保存');
        state = { registered: false, reason: 'no-webServer' };
        return;
      }
      // ★ 用全局 setTimeout，**不要**碰 ctx.setTimeout：后者属于宿主的 timer 服务，
      //   没在 `export const inject` 里声明就直接抛
      //   `cannot get property "timer" without inject`（2026-11-25 真机踩到）。
      //   设置页的这点重试不该为它去动插件的 inject（会改变加载顺序）。
      setTimeout(tryRegister, RETRY_MS);
      return;
    }
    try {
      if (typeof ctx?.effect === 'function') {
        ctx.effect(() => webServer.register(route), 'dsh-tool-visibility: settings route');
      } else {
        webServer.register(route);
      }
      info('设置路由已注册', { path: SETTINGS_ROUTE_PATH, attempt });
      state = { registered: true, attempt };
    } catch (error) {
      warn('设置路由注册失败', { error: String(error), attempt });
      state = { registered: false, reason: String(error) };
    }
  };

  tryRegister();

  // ★ 返回**实时 getter**（before-code 返回的是快照）：注册是异步重试的，
  //   快照会永远停在 false；字段名与语义跟 before-code 一模一样（registered/reason/attempt）。
  return {
    get registered() { return state.registered; },
    get reason() { return state.reason; },
    get attempt() { return state.attempt; },
    path: SETTINGS_ROUTE_PATH,
    handler,
  };
}
