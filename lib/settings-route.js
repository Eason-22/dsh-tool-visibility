/**
 * 宿主侧设置路由：`/dsh-dynamic-tools/settings`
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

import { LOCAL_CONFIG_KEYS } from './policy.js';

/** 抄自 dsh-before-code/src/settings-route.js:23-24（路径换成我们自己的）。 */
export const SETTINGS_ROUTE_PATH = '/dsh-dynamic-tools/settings';
export const SETTINGS_ROUTE_NAME = 'settings';

/**
 * 写入白名单：与 lib/policy.js 的 LOCAL_CONFIG_KEYS **同一份**（就那两个键），别的键一律不收。
 * （抄 dsh-before-code/src/settings-route.js:27-40 的 WRITABLE_KEYS 写法。）
 */
export const WRITABLE_KEYS = Object.freeze([...LOCAL_CONFIG_KEYS]);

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
 * 挂上设置路由。
 *
 * @param {object} options
 * @param {any}    options.ctx            插件 context
 * @param {object} [options.current]      当前生效值（GET 的初始读数）
 * @param {string} [options.packageName]  包名，默认 dsh-dynamic-tools
 * @param {Function} [options.warn]       logger.warn
 * @param {Function} [options.info]       logger.info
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
      : 'dsh-dynamic-tools';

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
      return send(200, { ok: true, value: pick(cached), routeRegistered: true });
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
        cached = { ...cached, ...changes };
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
        ctx.effect(() => webServer.register(route), 'dsh-dynamic-tools: settings route');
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
