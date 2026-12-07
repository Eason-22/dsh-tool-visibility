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
 * 与 dsh-before-code 的差异**只有两处**，其余逐字照抄：
 *   ① 写盘通道：before-code 的路由写**它自己的** settings.json（它的配置在 patch 里、
 *      宿主会拒绝 configEditor 写入 —— 见它的 src/index.js:375-376）；
 *      本插件的配置就在**自己的 patch 行**里，官方通道就是 `configEditor.edit(entry, …)`
 *      （抄 dsh-before-code/src/settings-remote.js:279-301 的 `editor.edit(entry, current => merged)`：
 *      **先读旧的再合并**，原子写由宿主负责，插件**不自己拼路径写 profile JSON**）。
 *   ② 返回值：before-code 返回 state 的**快照**；这里返回**实时 getter**（字段与语义完全一样），
 *      好让自检能看着重试一路走到放弃。
 */

import { LOCAL_CONFIG_KEYS, normalizeConfig } from './policy.js';
// ★ 宿主的实时归属表住在 lib/packages.js 的模块级槽位里（lib/index.js 的
//   refreshOwnerFromLiveTable 每轮探一次工具表，签名变了就重算并 setRuntimeOwnership）。
//   本文件与 lib/index.js import 的是**同一个** './packages.js' 模块实例
//   （ESM 按解析后的文件 URL 缓存）⇒ 槽位是共享的，读到的就是宿主此刻那份。
import { getRuntimeOwnership } from './packages.js';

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
 *
 * ★ 三条纪律（为什么这么定）：
 *   ① **只用实时来源**：宿主自己的工具表服务（`ctx.tools.schemas()`）+ 归属表里
 *      那份实时宿主工具表（`getRuntimeOwnership().hostToolNames` —— 它每轮按实时
 *      工具表重算，见 lib/index.js 的 refreshOwnerFromLiveTable）。
 *      **绝不**用产物里烘的那份（lib/client.js 的 `__DT_OWNERSHIP__`）：
 *      那份是「构建那台机器的磁盘状态」，装到别的机器上就是错的 ——
 *      2026-12-05 那次事故的根就在这儿（页面显示 191 条、真表 74 条）。
 *   ② **只多不少**：两路取**并集**。现场那一路（ctx.tools.schemas）看不到
 *      **发布层**的工具（ops_* 全在发布层），归属表那一路看得到；
 *      只看一路会把「真有的工具」误判成「不存在」⇒ 用户就存不下去。
 *   ③ **读不到就说读不到**：读不到**不许**当成「宿主没有这些工具」，
 *      也不许当成「随便写」。
 *
 * @param {object} ctx 插件 context（宿主注入）
 * @param {object} [options]
 * @param {Function} [options.getToolNames] 自检注入口：返回工具名数组（返回 null / 抛错 = 读不到）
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

  // ② 宿主自己的工具表服务（现场读）
  let service = null;
  try {
    service = ctx && ctx.tools;
  } catch {
    service = null;
  }
  if (service && typeof service.schemas === 'function') {
    const attempts = [() => service.schemas(), () => service.schemas(ctx)];
    for (const attempt of attempts) {
      try {
        take('ctx.tools.schemas', attempt());
      } catch {
        /* 这一路读不到 */
      }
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
    hasToolService: Boolean(service),
    names,
    sources,
    reason: readable ? '' : '宿主没有给出可读的工具表（ctx.tools.schemas 与运行时归属表都读不到）',
  };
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
  const submitted = Array.isArray(changes && changes.residentTools)
    ? changes.residentTools.filter((name) => typeof name === 'string' && name.trim())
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
   * @returns {string[]|null}
   */
  const readRestrictableNames = () => {
    try {
      if (typeof options.getRestrictableNames !== 'function') return null;
      const names = options.getRestrictableNames();
      if (!Array.isArray(names)) return null;
      const out = names.filter((n) => typeof n === 'string' && n.trim());
      return out.length ? out : null;
    } catch {
      return null;
    }
  };

  // 抄自 dsh-before-code/src/settings-route.js:168-206。
  const handler = (req, res) => {
    const send = (status, payload) => {
      res.statusCode = status;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify(payload));
    };

    if (!isLoopback(req)) return send(403, { ok: false, error: 'loopback-only' });

    if (req.method === 'GET') {
      return send(200, {
        ok: true,
        value: pick(cached),
        routeRegistered: true,
        // ★ 实时归属表（2026-12-04 task-9）：**页面打开那一刻**宿主的工具名单。
        //   以前浏览器侧只能拿到**构建期**烘进产物的那份（读的是构建那台机器的磁盘），
        //   于是同一份产物装到托管实例上就会显示另一台机器的名单（实测 191 vs 真表 74）。
        //   ⇒ 同一个 GET 里多挂一份实时表；浏览器拿到就用它，拿不到就退回烘进去那份
        //   （那份**不许删** —— 它是降级兜底）。
        ownership: pickOwnership(readOwnership()),
        // ★★ 2026-12-06（单 4 收尾）：宿主此刻的「可被收」名单 ——
        //   设置页靠它认🟡「收不掉」（宿主不让收的那些）：全集 − 可被收 = 收不掉。
        //   ★ **不写死任何工具名或前缀**（方案铁律）：值来自 tools.view(scope).restrictableNames。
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
