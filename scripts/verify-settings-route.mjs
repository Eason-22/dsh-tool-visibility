#!/usr/bin/env node
/**
 * 自检：宿主侧设置路由（task-59）—— 路由真的注册了 + 写盘真的走 configEditor。
 *
 * 这条验证证明什么：
 *   1) 路由**真的注册到了宿主 webServer 上**（mock 一个带 webServer 的 ctx，
 *      打印/断言注册到的路径）；
 *   2) 宿主**还没有 webServer** 时它**会重试**而不是静默放弃
 *      （照抄 dsh-before-code：30 次 × 2000ms）；
 *   3) POST 一次，断言写盘**走的是 configEditor.edit(entry, …)**，
 *      而且**只收白名单里的那两个键**、**先读旧的再合并**；
 *   4) 浏览器半侧那条路（fetch 宿主路由）走得通；路由没就绪时**如实报错**，不假装保存。
 *
 * 失败意味着什么：
 *   任何一条挂 ⇒ 设置页的「保存」还是坏的（或者会假装保存成功）——不许发版。
 *
 * 退出码：0 = 通过；1 = 断言失败。
 */

import {
  SETTINGS_ROUTE_PATH,
  WRITABLE_KEYS,
  OWNERSHIP_FIELDS,
  pickOwnership,
  registerSettingsRoute,
} from '../lib/settings-route.js';
import { LOCAL_CONFIG_KEYS } from '../lib/policy.js';
import {
  SETTINGS_ROUTE_PATH as PAGE_ROUTE_PATH,
  saveResidentConfig,
  fetchLiveOwnership,
  applyLiveOwnership,
  getOwnershipSource,
} from '../lib/settings-page.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` —— ${detail}`}`);
  if (!ok) failures += 1;
};

/* ── mock：最小 HTTP req / res ─────────────────────────────────────────── */

function makeReq({ method = 'POST', headers = {}, remoteAddress = '127.0.0.1' } = {}) {
  const listeners = new Map();
  return {
    method,
    headers,
    socket: { remoteAddress },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
      return this;
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) || []) fn(...args);
    },
    feed(text) {
      this.emit('data', text);
      this.emit('end');
    },
  };
}

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    ended: false,
    setHeader(key, value) { this.headers[key] = value; },
    end(chunk) { this.body = String(chunk ?? ''); this.ended = true; },
    json() { return JSON.parse(this.body); },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/* ── mock：一个像样的宿主 ctx（带 webServer / configEditor）──────────────── */

function makeHost({ withWebServer = true } = {}) {
  const editCalls = [];
  const registered = [];
  const entry = {
    options: {
      id: 'dsh-tool-visibility',
      // 旧值：用来验证「先读旧的再合并」（narrow 不在白名单里，写完必须还在）。
      config: { hiddenTools: ['old-pkg'], hiddenTools: [], narrow: true },
    },
  };
  const editor = {
    entries: () => [entry],
    edit: async (target, updater) => {
      editCalls.push({ entry: target, next: updater(target.options.config) });
    },
  };
  const webServer = { register: (route) => { registered.push(route); } };
  const ctx = {
    get: (key) => {
      if (key === 'configEditor') return editor;
      if (key === 'webServer') return withWebServer ? webServer : undefined;
      // ★ 2026-12-10：宿主那道**准入闸**（放行：返回 undefined）。
      //   真宿主上这条路由归它管（裸 webServer 上的 exact 路由，宿主自己的 /api 围栏看不到它）——
      //   门锁本身怎么验 ⇒ scripts/verify-route-admit.mjs。
      if (key === 'connection') return { requestRejection: () => undefined };
      return undefined;
    },
    fiber: { entry },
    effect: (fn) => { fn(); return () => {}; },
    logger: { warn: () => {}, info: () => {} },
  };
  return { ctx, editor, entry, editCalls, registered, webServer };
}

/* ── 0. 路径与白名单：浏览器半侧与宿主半侧各有一份，必须一致 ─────────────── */

check('宿主侧与浏览器侧的路由路径是同一个',
  SETTINGS_ROUTE_PATH === PAGE_ROUTE_PATH,
  `${SETTINGS_ROUTE_PATH} vs ${PAGE_ROUTE_PATH}`);
check('路由路径就是 /dsh-tool-visibility/settings',
  SETTINGS_ROUTE_PATH === '/dsh-tool-visibility/settings', SETTINGS_ROUTE_PATH);
// ★ 2026-12-07（task-31）：白名单多了一个键 —— 「新出现的工具默认常驻/收起」那个开关
//   （defaultNewToolResident，布尔项）。**老名单键（resident / residentPackages / residentTools）
//   仍然不许复活** —— 这条断言的意图没变，只是白名单从 1 个键变成 2 个键。
check('白名单恰好是 hiddenTools + defaultNewToolResident（新口径没有老名单键）',
  WRITABLE_KEYS.length === 2
  && WRITABLE_KEYS.includes('hiddenTools')
  && WRITABLE_KEYS.includes('defaultNewToolResident')
  && !WRITABLE_KEYS.includes('resident')
  && !WRITABLE_KEYS.includes('residentPackages')
  && !WRITABLE_KEYS.includes('residentTools'),
  JSON.stringify(WRITABLE_KEYS));
check('白名单与 policy.js 的 LOCAL_CONFIG_KEYS 是同一份',
  JSON.stringify([...WRITABLE_KEYS]) === JSON.stringify([...LOCAL_CONFIG_KEYS]),
  `${JSON.stringify(WRITABLE_KEYS)} vs ${JSON.stringify(LOCAL_CONFIG_KEYS)}`);

/* ── 1. 带 webServer 的 ctx：路由真的注册了 ─────────────────────────────── */

const host = makeHost({ withWebServer: true });
const route = registerSettingsRoute({
  ctx: host.ctx,
  current: { hiddenTools: [], hiddenTools: [] },
  packageName: 'dsh-tool-visibility',
});
console.log(`注册到的路径：${route.path}`);
check('带 webServer 的 ctx：路由注册成功（registered=true）',
  route.registered === true, `reason=${route.reason}`);
check('注册到的路径就是 SETTINGS_ROUTE_PATH',
  route.path === SETTINGS_ROUTE_PATH, route.path);
check('webServer.register 收到的是 kind=exact 的那条路由',
  host.registered.length === 1
  && host.registered[0].kind === 'exact'
  && host.registered[0].path === SETTINGS_ROUTE_PATH,
  JSON.stringify(host.registered.map((r) => ({ kind: r.kind, path: r.path }))));
check('第一次就拿到 webServer（attempt=1）',
  route.attempt === 1, String(route.attempt));

/* ── 2. 没有 webServer 的 ctx：会重试，不是静默放弃 ─────────────────────── */

const scheduled = [];
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, delay) => { scheduled.push({ fn, delay }); return scheduled.length; };
try {
  const bare = makeHost({ withWebServer: false });
  const warned = [];
  const bareRoute = registerSettingsRoute({
    ctx: bare.ctx,
    current: {},
    packageName: 'dsh-tool-visibility',
    warn: (msg) => warned.push(String(msg)),
  });
  check('没有 webServer 时**没有**当场放弃',
    bareRoute.registered === false && bareRoute.reason === 'not-tried',
    `registered=${bareRoute.registered} reason=${bareRoute.reason}`);
  check('没有 webServer 时排了重试（不是静默放弃）',
    scheduled.length === 1, `排了 ${scheduled.length} 次`);
  check('重试间隔是 2000ms（照抄 dsh-before-code 的 30 次 × 2000ms）',
    scheduled[0] && scheduled[0].delay === 2000, String(scheduled[0] && scheduled[0].delay));
  // 一路把重试推到底：每推一轮就多排一次重试，直到它自己放弃。
  // ★ 「放弃」那一支的 state 里**没有** attempt（这是 before-code 的原样：
  //   src/settings-route.js:216-219 只写 { registered:false, reason:'no-webServer' }），
  //   所以这里用**自己的计数器**证明它确实重试了 30 轮。
  let rounds = 0;
  let guard = 0;
  while (scheduled.length > 0 && guard < 200) {
    const next = scheduled.shift();
    rounds += 1;
    next.fn();
    guard += 1;
  }
  check('重试满 30 轮才放弃（MAX_ATTEMPTS=30，没提前放弃）',
    rounds + 1 === 30, `一共跑了 ${rounds + 1} 轮`);
  check('重试满 30 轮后放弃，并说明原因（no-webServer）',
    bareRoute.registered === false && bareRoute.reason === 'no-webServer',
    `registered=${bareRoute.registered} reason=${bareRoute.reason}`);
  check('放弃时有一条警告（页面会如实报「路由没就绪」）',
    warned.length === 1 && warned[0].includes('路由'), JSON.stringify(warned));
} finally {
  globalThis.setTimeout = realSetTimeout;
}

/* ── 3. POST 一次：写盘走 configEditor，且只收白名单键 ───────────────────── */

const handler = host.registered[0].handler;

const req = makeReq({ method: 'POST', headers: { 'content-type': 'application/json' } });
const res = makeRes();
handler(req, res);
req.feed(JSON.stringify({
  changes: {
    hiddenTools: ['dsh-codekg', 'ops_bash'],
    evil: 'x',
    narrow: false,
  },
}));
await tick();
check('POST 返回 200', res.statusCode === 200, `${res.statusCode} ${res.body}`);
check('POST 的响应 ok=true', res.json().ok === true, res.body);
check('configEditor.edit 被调用了恰好 1 次',
  host.editCalls.length === 1, String(host.editCalls.length));
const written = host.editCalls[0]?.next ?? {};
check('写进宿主的**只有**白名单里的两个键（evil 被丢掉）',
  Object.hasOwn(written, 'evil') === false, JSON.stringify(written));
check('不在白名单的 narrow 没被这次改动碰到（先读旧的再合并）',
  written.narrow === true, JSON.stringify(written));
check('hiddenTools 写的是新值（两个名字都在）',
  Array.isArray(written.hiddenTools)
  && written.hiddenTools.includes('dsh-codekg')
  && written.hiddenTools.includes('ops_bash'),
  JSON.stringify(written.hiddenTools));
check('edit 收到的是「我们这一行」的 entry',
  host.editCalls[0]?.entry === host.entry, 'entry 对不上');

/* ── 4. 只有非白名单键 → 不写盘 ──────────────────────────────────────────── */

const req2 = makeReq({ method: 'POST', headers: { 'content-type': 'application/json' } });
const res2 = makeRes();
handler(req2, res2);
req2.feed(JSON.stringify({ changes: { evil: 'x' } }));
await tick();
check('只有非白名单键 → 400 no-writable-key',
  res2.statusCode === 400 && res2.json().error === 'no-writable-key',
  `${res2.statusCode} ${res2.body}`);
check('被拒的请求没有再调 configEditor.edit',
  host.editCalls.length === 1, String(host.editCalls.length));

/* ── 5. 非回环请求 → 403 ────────────────────────────────────────────────── */

const req3 = makeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, remoteAddress: '10.0.0.5' });
const res3 = makeRes();
handler(req3, res3);
check('非回环请求 → 403 loopback-only',
  res3.statusCode === 403 && res3.json().error === 'loopback-only',
  `${res3.statusCode} ${res3.body}`);

/* ── 6. GET：读当前值，带 routeRegistered ───────────────────────────────── */

const req4 = makeReq({ method: 'GET' });
const res4 = makeRes();
handler(req4, res4);
check('GET 返回 200 且 routeRegistered=true',
  res4.statusCode === 200 && res4.json().routeRegistered === true,
  `${res4.statusCode} ${res4.body}`);

/* ── 7. 浏览器半侧：表单不通 → 走插件路由 → 成功 ─────────────────────────── */

const selection = { packages: ['dsh-codekg'], tools: ['ops_bash'] };
const ctxNoForm = {
  configForms: { get: () => undefined },
  fiber: { entry: 'dsh-tool-visibility' },
  get: () => undefined,
};

const called = [];
const okResult = await saveResidentConfig(ctxNoForm, selection, {
  fetch: async (url, init) => {
    called.push({ url, init });
    return {
      status: 200,
      json: async () => ({ ok: true, value: { hiddenTools: ['dsh-codekg'], hiddenTools: ['ops_bash'] } }),
    };
  },
});
check('表单不通时走插件路由（channel=plugin-route）',
  okResult.ok === true && okResult.channel === 'plugin-route', JSON.stringify(okResult));
check('fetch 打的是宿主侧那条路由',
  called.length === 1 && called[0].url === SETTINGS_ROUTE_PATH,
  JSON.stringify(called.map((c) => c.url)));
check('fetch 用的是 POST + application/json',
  called[0].init.method === 'POST'
  && called[0].init.headers['content-type'] === 'application/json',
  JSON.stringify(called[0].init));
check('成功提示点名了走的哪条（插件路由）',
  String(okResult.reason).includes('插件路由'), okResult.reason);

/* ── 8. 路由没就绪 → 如实报错，不假装保存 ──────────────────────────────── */

const downResult = await saveResidentConfig(ctxNoForm, selection, {
  fetch: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:63666'); },
});
check('路由连不上时判失败（绝不假装保存）',
  downResult.ok === false, JSON.stringify(downResult));
check('失败原因里点名「路由没就绪」',
  String(downResult.reason).includes('路由没就绪'), downResult.reason);

const notFoundResult = await saveResidentConfig(ctxNoForm, selection, {
  fetch: async () => ({ status: 404, json: async () => { throw new Error('not json'); } }),
});
check('路由 404（= 没注册）时判失败并说「路由没就绪」',
  notFoundResult.ok === false && String(notFoundResult.reason).includes('路由没就绪'),
  notFoundResult.reason);

const routeErrorResult = await saveResidentConfig(ctxNoForm, selection, {
  fetch: async () => ({
    status: 503,
    json: async () => ({ ok: false, error: 'no-config-editor', detail: '宿主没有提供 configEditor' }),
  }),
});
check('路由回了失败时把宿主的原文带出来',
  routeErrorResult.ok === false && String(routeErrorResult.reason).includes('宿主没有提供 configEditor'),
  routeErrorResult.reason);

/* ── 9. GET 里带「宿主此刻的归属表」（task-9）───────────────────────────────── */

console.log('');
console.log('⑨ GET 带实时归属表（页面打开那一刻向宿主要，而不是用构建期烘的那份）');

/**
 * 假的「宿主此刻的归属表」：三个工具、两个归属、一个宿主自带包。
 * 与真机无关 —— 自检只钉**形状与口径**，不钉真机数字。
 */
const FAKE_LIVE = {
  degraded: false,
  tools: { live_alpha: 'fa-pkg-live', live_beta: 'fa-pkg-live' },
  hostPackageTools: { live_gamma: '@deepseek-ai/dsh-tool-web' },
  hostToolNames: ['live_alpha', 'live_beta', 'live_gamma'],
  verdicts: { 'fa-pkg-live': 'owner' },
};

const liveHost = makeHost({ withWebServer: true });
registerSettingsRoute({
  ctx: liveHost.ctx,
  current: { hiddenTools: [], hiddenTools: [] },
  packageName: 'dsh-tool-visibility',
  getOwnership: () => FAKE_LIVE,
});
const liveReq = makeReq({ method: 'GET' });
const liveRes = makeRes();
liveHost.registered[0].handler(liveReq, liveRes);
const liveBody = liveRes.json();
check('GET 返回体里带上了 ownership（宿主此刻的归属表）',
  Boolean(liveBody && liveBody.ownership && typeof liveBody.ownership === 'object'),
  JSON.stringify(liveBody).slice(0, 200));
check('ownership 的形状就是那五个键（不多不少）',
  JSON.stringify(Object.keys(liveBody.ownership || {}).sort())
  === JSON.stringify([...OWNERSHIP_FIELDS].sort()),
  JSON.stringify(Object.keys(liveBody.ownership || {})));
check('ownership.hostToolNames 就是宿主此刻注册着的工具名',
  Array.isArray(liveBody.ownership?.hostToolNames)
  && liveBody.ownership.hostToolNames.join(',') === FAKE_LIVE.hostToolNames.join(','),
  JSON.stringify(liveBody.ownership?.hostToolNames));
check('ownership.tools 是「工具 → 包」的真归属',
  liveBody.ownership?.tools?.live_alpha === 'fa-pkg-live',
  JSON.stringify(liveBody.ownership?.tools));
check('GET 原来那三个键一个没少（ok / value / routeRegistered）',
  liveBody.ok === true && liveBody.routeRegistered === true && liveBody.value
  && typeof liveBody.value === 'object',
  JSON.stringify(liveBody).slice(0, 200));
check('归属表只挑了那五个键（页面上用不着的字段没挂上去）',
  JSON.stringify(Object.keys(pickOwnership(FAKE_LIVE)).sort())
  === JSON.stringify([...OWNERSHIP_FIELDS].sort()),
  JSON.stringify(Object.keys(pickOwnership(FAKE_LIVE))));

// 宿主还没算好归属（槽位是 null）⇒ GET 给一份空表 ⇒ 浏览器据此降级。
const emptyHost = makeHost({ withWebServer: true });
registerSettingsRoute({
  ctx: emptyHost.ctx,
  current: {},
  packageName: 'dsh-tool-visibility',
  getOwnership: () => null,
});
const emptyReq = makeReq({ method: 'GET' });
const emptyRes = makeRes();
emptyHost.registered[0].handler(emptyReq, emptyRes);
const emptyBody = emptyRes.json();
check('宿主没有归属表时 GET 仍然 200（不报错、不挡页面）',
  emptyRes.statusCode === 200 && emptyBody.ok === true, `${emptyRes.statusCode} ${emptyRes.body}`);
check('宿主没有归属表时 ownership 是空表（浏览器据此退回构建期那份）',
  Boolean(emptyBody.ownership)
  && emptyBody.ownership.hostToolNames.length === 0
  && Object.keys(emptyBody.ownership.tools).length === 0,
  JSON.stringify(emptyBody.ownership));

/* ── 10. 浏览器侧：拿到就实时、拿不到就降级 ────────────────────────────────── */

console.log('');
console.log('⑩ 浏览器侧判定：实时 vs 降级（fetch 失败不许白屏、不许报错）');

// ★ 顺序要紧：降级那几条必须**先**跑（OWNERSHIP_SOURCE 一旦变成 live 就回不去了）。
check('页面刚打开、还没向宿主要时，判定是「构建期那份」',
  getOwnershipSource() === 'baked', getOwnershipSource());

const downLive = await fetchLiveOwnership({
  fetch: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:63666'); },
});
check('fetch 连不上时返回 null（不抛错、不弹窗）',
  downLive === null, JSON.stringify(downLive));
check('fetch 连不上时判定仍是「降级」（来源还是构建期那份）',
  getOwnershipSource() === 'baked', getOwnershipSource());

const notFoundLive = await fetchLiveOwnership({
  fetch: async () => ({ status: 404, json: async () => { throw new Error('not json'); } }),
});
check('路由 404 时返回 null（退回构建期那份）',
  notFoundLive === null, JSON.stringify(notFoundLive));

const noOwnershipLive = await fetchLiveOwnership({
  fetch: async () => ({ status: 200, json: async () => ({ ok: true, value: {} }) }),
});
check('响应里没有 ownership 时返回 null（退回构建期那份）',
  noOwnershipLive === null, JSON.stringify(noOwnershipLive));

const emptyLive = await fetchLiveOwnership({
  fetch: async () => ({
    status: 200,
    json: async () => ({ ok: true, ownership: { hostToolNames: [], tools: {} } }),
  }),
});
check('宿主给的是空表时返回 null（别把页面清成空白）',
  emptyLive === null, JSON.stringify(emptyLive));
check('到这一步为止判定仍是「降级」',
  getOwnershipSource() === 'baked', getOwnershipSource());

const okLive = await fetchLiveOwnership({
  fetch: async () => ({ status: 200, json: async () => liveBody }),
});
check('拿到宿主那份时返回的就是它（hostToolNames 逐项对得上）',
  Boolean(okLive) && okLive.hostToolNames.join(',') === FAKE_LIVE.hostToolNames.join(','),
  JSON.stringify(okLive?.hostToolNames));
check('拿到宿主那份时判定切到「实时」',
  applyLiveOwnership(okLive) === true && getOwnershipSource() === 'live',
  getOwnershipSource());

// 降级兜底**不许被删**：构建期那份还在产物里（fetch 失败时页面显示的就是它）。
const clientSrc = fs.readFileSync(path.join(REPO, 'lib', 'client.js'), 'utf8');
check('构建期烘进去那份**还在**产物里（降级兜底没被删）',
  clientSrc.includes('const __DT_OWNERSHIP__ = {')
  && clientSrc.includes('setRuntimeOwnership(__DT_OWNERSHIP__);'),
  'lib/client.js 里找不到 __DT_OWNERSHIP__');

console.log('');
console.log(failures === 0
  ? '结论：PASS（路由注册 + 重试 + configEditor 写盘 + 如实报错 + 实时归属表 全都对）'
  : `结论：FAIL（${failures} 条断言没过）`);
process.exit(failures === 0 ? 0 : 1);
