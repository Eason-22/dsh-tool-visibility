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
  buildProvenance,
  resolveSnapshotDir,
  createPluginInstanceId,
} from '../lib/settings-route.js';
import { LOCAL_CONFIG_KEYS } from '../lib/policy.js';
import {
  SETTINGS_ROUTE_PATH as PAGE_ROUTE_PATH,
  saveResidentConfig,
  saveNewToolResident,
  selectionFromConfig,
  selectionToConfig,
  buildViewModel,
  renderToHtml,
  PAGE_COPY,
  fetchLiveOwnership,
  applyLiveOwnership,
  getOwnershipSource,
  buildRows,
  computeStats,
  localTodayKey,
  shiftLocalDateKey,
  // ★★ t5（2026-12-14）：「已移除」徽标的判据（完整注册表）与收窄后可见集。
  currentToolTable,
  isRemovedTool,
} from '../lib/settings-page.js';
import { setLiveRuntimeOwnership, getRuntimeOwnership, resolveResidentSelection } from '../lib/packages.js';
// ★★ 2026-12-14（t13，复核 F1）：「宿主自带包归属」那份**不许**被清空（纯函数，好单独钉住）。
import { pickHostPackageTools } from '../lib/tool-ownership.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ── 临时落点统一收口：每轮一个 DSH 专用沙箱根（~/.dsh-scratch/test-runs/dsh-tool-visibility/<runId>）──
//    之后 os.tmpdir()/mkdtemp 都落在本根的 os-temp 里；正常、断言失败、信号退出由共享守卫整根回收。
//    只用本仓受版本控制的副本 test/support/dsh-test-sandbox（规范源 support/dsh-test-sandbox，勿手改副本）。
//    变异自测会把本文件拷进临时仓库再跑：实仓副本不在场时，用调用方用 pathToFileURL 传下来的本仓副本地址。
import { existsSync as __dshExistsSync } from 'node:fs';
import __dshPath from 'node:path';
import { fileURLToPath as __dshFileURLToPath, pathToFileURL as __dshPathToFileURL } from 'node:url';
const __dshSandboxCopyPath = __dshPath.resolve(__dshPath.dirname(__dshFileURLToPath(import.meta.url)), '..', 'test', 'support', 'dsh-test-sandbox', 'index.mjs');
let __dshTestSandboxUrl = __dshExistsSync(__dshSandboxCopyPath) ? __dshPathToFileURL(__dshSandboxCopyPath).href : '';
if (!__dshTestSandboxUrl) __dshTestSandboxUrl = (process.env.DSH_TEST_SANDBOX_VENDOR_URL || '').trim();
if (!__dshTestSandboxUrl) throw new Error('本仓副本缺失：test/support/dsh-test-sandbox/index.mjs（用规范源 vendor.mjs sync 同步）');
process.env.DSH_TEST_SANDBOX_VENDOR_URL = __dshTestSandboxUrl;
const { createSandbox: __createSandbox } = await import(__dshTestSandboxUrl);
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-settings-route.mjs' });


// ★★ 2026-12-14（t10，F4；t21 同步口径）：实例标识的**真实形状**是 `<pid>@<启动时刻>#<序号>` ——
//   快照的「那份属于谁」判据靠 pid；**年龄**只在「不是本进程」时参与
//   （见 isForeignInstanceAlive 的注释：同 pid ⇒ 可接手是**决定**，不看启动时刻）。
//   ⇒ 自检里也用**这个形状**：同一个 pid（哪怕启动时刻/序号不同）⇒ 「本进程的上一代实例」
//     ⇒ 可以接手那份快照（否则上一条自检写的快照会挡住这一条）。
const TEST_INSTANCE = (seq = 1) => `${process.pid}@2026-12-14T00:00:00.000Z#${seq}`;
/** 另一个**进程**写的（pid 不同）—— 用来演「两个实例共用一个 dataDir」。 */
const FOREIGN_PROCESS_INSTANCE = (seq = 1, at = new Date().toISOString()) => `999999@${at}#${seq}`;


const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── 自检不许碰生产目录（t10 F1 / t58）──────────────────────────────────────
//   本自检里有几条「没有明确 dataDir」的路由（⑯.16 专门验它们不写盘）。
//   ⇒ 把 DSH_HOME 指到**临时 home** ⇒ 万一哪条路由漏了 dataDir，
//     写出去的也只是临时目录，**不是**用户的生产目录。
//   （2026-12-13，t58：F7 那条变异曾把自检的读数写进生产目录 ⇒ 一次变异跑脏生产。）
const SELF_CHECK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-selfcheck-home-'));
process.env.DSH_HOME = SELF_CHECK_HOME;

// ★ 2026-12-13（t29）：变异自测（--mutate）—— 证明这套守卫**真的咬得住**。
//   两种改坏方式都必须红；注入只发生在临时副本里，真仓一个字不改。
if (process.argv.includes('--mutate')) {
  await runNameListMutations();
  process.exit(process.exitCode ?? 0);
}

/**
 * 落盘归属的**夹具目录**（自检专用）。
 *
 * ★ 为什么要有它（2026-12-13，t2）：路由在没有会话时**退回落盘归属**，
 *   不给目录它就会去读真机那一份（每次升级都在变 ⇒ 自检必然不稳定）。
 */
const FIXTURE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-settings-route-'));
const FIXTURE_TOOL = 'fixture_persisted_tool';
const FIXTURE_PACKAGE = 'fixture-pkg';
fs.writeFileSync(path.join(FIXTURE_DIR, 'tool-ownership.json'), JSON.stringify({
  version: 3,
  // ★ t58 R54-5：带扫描时刻 ⇒ provenance.ageMs **每次读都变**（真机就是这样）
  //   ⇒ 稳态零写入的断言才有牙（不剔掉 ageMs 就会每次重写）。
  scannedAt: new Date().toISOString(),
  tools: { [FIXTURE_TOOL]: FIXTURE_PACKAGE },
  hostPackageTools: {},
  hostToolNames: [FIXTURE_TOOL],
  verdicts: { [FIXTURE_PACKAGE]: 'owner' },
  // ★★ 2026-12-14（t12）：**历史**那份已安装清单（= 真机那份陈旧的）——
  //   它里面**有**一个本轮已经不在了的包（模拟 dsh-harness-one 被卸载）。
  //   ★ 剪枝**不许**用它（只认当前这一轮）⇒ 那个包的工具必须被剪掉。
  //   ★ 这条字段在真实缓存里也有（lib/tool-ownership.js 每次扫描整体覆盖它），
  //   但它**不参与**剪枝判据（只作记录）。
  installedPackages: ['fixture-pkg', 't12-uninstalled-pkg', 't10-uninstalled-pkg', 't6-ghost-pkg'],
  degraded: false,
}), 'utf8');
fs.writeFileSync(path.join(FIXTURE_DIR, 'tool-owner-cache.json'), JSON.stringify({
  version: 2,
  generatedAt: new Date().toISOString(),
  fingerprint: {},
  owners: {},
}), 'utf8');
fs.writeFileSync(path.join(FIXTURE_DIR, 'tool-watch.json'), JSON.stringify({
  at: Date.now(),
  tools: [FIXTURE_TOOL],
  clientModules: [],
  packages: [],
}), 'utf8');

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` —— ${detail}`}`);
  if (!ok) failures += 1;
};

/* ── mock：最小 HTTP req / res ─────────────────────────────────────────── */

function makeReq({ method = 'POST', headers = {}, remoteAddress = '127.0.0.1', url } = {}) {
  const listeners = new Map();
  return {
    method,
    // ★ t52：GET 默认走 `?refresh=1`（现场重建），通道逻辑的断言全部走这一条；
    //   要测「快照秒回」的用例显式传 url（不带 refresh），见 ⑯。
    url: url !== undefined
      ? url
      : (method === 'GET' ? '/dsh-tool-visibility/settings?refresh=1' : '/dsh-tool-visibility/settings'),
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

function makeHost({ withWebServer = true, toolNames = null } = {}) {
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
  // ★ 宿主那份 webServer 的**真实形状**（dsh-host-webserver/src/index.ts:378-385）：
  //   重复的 (kind,path) 一定抛 `webserver: duplicate …`，注册成功返回一份 disposer。
  //   ★ 自检必须照抄这个形状 —— 照抄之前，夹具对「路由被摘掉」这件事是瞎的
  //     （2026-12-13，t34：路由生命周期那组断言就靠它）。
  const webServer = {
    register: (route) => {
      if (registered.some((r) => r.kind === route.kind && r.path === route.path)) {
        throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
      }
      registered.push(route);
      return () => {
        const index = registered.indexOf(route);
        if (index >= 0) registered.splice(index, 1);
      };
    },
  };
  // ★ 2026-12-13（t29）：夹具要能给出「宿主此刻的工具表」——
  //   路由现在**只认这一份**（快照派生的主名单）；没有它就只能报「快照不可用」。
  //   形状用注册表线最小的那种（detectHostLine 认 getAll/get）。
  const fakeTools = Array.isArray(toolNames)
    ? {
      getAll: () => toolNames.map((name) => ({ name })),
      get: (name) => toolNames.map((n2) => ({ name: n2 })).find((d) => d.name === name),
    }
    : null;
  const ctx = {
    ...(fakeTools ? { tools: fakeTools } : {}),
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
    // ★ ctx.effect 把 execute 返回的 disposer **收起来**（cordis 卸载 fiber 时按逆序跑它们）
    //   —— 照抄这个形状，夹具才模拟得出「插件卸载 ⇒ 路由被摘掉」。
    effect: (fn) => { const disposer = fn(); return disposer; },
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
  // ★ 落盘兜底读夹具目录（不读真机目录 ⇒ 自检稳定）。
  dataDir: FIXTURE_DIR,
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
    // ★ 落盘兜底读夹具目录（不读真机目录 ⇒ 自检稳定）。
    dataDir: FIXTURE_DIR,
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
  // ★ 2026-12-14（t6，t5 复核 F1）：**当前**的那份宿主工具表（不累积）——
  //   存在性判据认它；累积那份（hostToolNames）不再当判据。
  currentHostToolNames: ['live_alpha', 'live_beta', 'live_gamma'],
  verdicts: { 'fa-pkg-live': 'owner' },
};

const liveHost = makeHost({ withWebServer: true, toolNames: FAKE_LIVE.hostToolNames });
registerSettingsRoute({
  ctx: liveHost.ctx,
  // ★ 落盘兜底读夹具目录（不读真机目录 ⇒ 自检稳定）。
  dataDir: FIXTURE_DIR,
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
check('ownership 的形状就是 OWNERSHIP_FIELDS 那些键（不多不少）',
  JSON.stringify(Object.keys(liveBody.ownership || {}).sort())
  === JSON.stringify([...OWNERSHIP_FIELDS].sort()),
  JSON.stringify(Object.keys(liveBody.ownership || {})));
// ★★ 2026-12-14（t5）：**工具全集 = 宿主完整注册表** ——
//   「宿主此刻的会话视图」∪「宿主自己那份表里记着的名字」。
//   ★ 为什么要有后一半：宿主**没有**「忽略收窄地读一遍表」的公开接口
//     ⇒ 「宿主注册过、但这一轮被收窄收起来了」那批工具（pwsh / read / present …）
//     在**任何**会话视图里都看不见 ⇒ 少了这一半 ⇒ 用户搜不到、也管不着它们
//     （用户报障：设置页缺 29 个工具）。它们的名字来自**宿主自己的表**（不是手写的）。
check('ownership.hostToolNames **含**宿主此刻会话视图里的每个名字',
  FAKE_LIVE.hostToolNames.every((n) => (liveBody.ownership?.hostToolNames || []).includes(n)),
  JSON.stringify(liveBody.ownership?.hostToolNames));
check('ownership.hostToolNames **含**宿主自己那份表里记着的名字（存在但当前被收起的工具必须列得出来）',
  Array.isArray(liveBody.ownership?.hostToolNames)
  && liveBody.ownership.hostToolNames.includes(FIXTURE_TOOL),
  JSON.stringify(liveBody.ownership?.hostToolNames));
check('收窄后可见集**不含**被收起来的那个（两个概念真的不同：存在 ≠ 此刻看得见）',
  Array.isArray(liveBody.ownership?.visibleToolNames)
  && !liveBody.ownership.visibleToolNames.includes(FIXTURE_TOOL),
  JSON.stringify(liveBody.ownership?.visibleToolNames));
check('名单来源标成 live（这一轮有快照）',
  liveBody.ownership?.namesSource === 'live' && liveBody.namesSource === 'live',
  JSON.stringify({ ownership: liveBody.ownership?.namesSource, top: liveBody.namesSource }));
check('ownership.tools 是「工具 → 包」的真归属',
  liveBody.ownership?.tools?.live_alpha === 'fa-pkg-live',
  JSON.stringify(liveBody.ownership?.tools));
check('GET 原来那三个键一个没少（ok / value / routeRegistered）',
  liveBody.ok === true && liveBody.routeRegistered === true && liveBody.value
  && typeof liveBody.value === 'object',
  JSON.stringify(liveBody).slice(0, 200));
check('归属表只挑了 OWNERSHIP_FIELDS 那些键（页面上用不着的字段没挂上去）',
  JSON.stringify(Object.keys(pickOwnership(FAKE_LIVE)).sort())
  === JSON.stringify([...OWNERSHIP_FIELDS].sort()),
  JSON.stringify(Object.keys(pickOwnership(FAKE_LIVE))));

// 宿主还没算好归属（槽位是 null）⇒ GET 退回落盘那份（**不是空表** —— 页面不许整页空）。
const emptyHost = makeHost({ withWebServer: true });
registerSettingsRoute({
  ctx: emptyHost.ctx,
  // ★ 落盘兜底读夹具目录（不读真机目录 ⇒ 自检稳定）。
  dataDir: FIXTURE_DIR,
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
// ★★ 2026-12-13（t29）：**没有在线会话 ⇒ 显式标注不可用，不许拿缓存顶上**。
check('没有工具表时 GET 仍然 200（页面不崩）',
  emptyRes.statusCode === 200 && emptyBody.ok === true, `${emptyRes.statusCode} ${emptyRes.body}`);
check('没有工具表时名单为空 + 显式标 unavailable（**不拿缓存顶上**）',
  emptyBody.ownership?.namesSource === 'unavailable'
  && Array.isArray(emptyBody.ownership?.hostToolNames)
  && emptyBody.ownership.hostToolNames.length === 0
  && emptyBody.namesSource === 'unavailable',
  JSON.stringify({ namesSource: emptyBody.ownership?.namesSource, names: emptyBody.ownership?.hostToolNames }));
check('没有工具表时缓存里的名字一个都不出现（工具映射也为空）',
  !emptyBody.ownership?.hostToolNames?.includes(FIXTURE_TOOL)
  && Object.keys(emptyBody.ownership?.tools || {}).length === 0,
  JSON.stringify(emptyBody.ownership?.tools));
check('没有工具表时可收名单是空数组（不是「全集减一下」凑出来的）',
  Array.isArray(emptyBody.restrictableNames) && emptyBody.restrictableNames.length === 0,
  JSON.stringify(emptyBody.restrictableNames));

/* ── 9-b. 「不可取消」那份名单：路由**只递不算**（2026-12-13，t28） ─────────── */

console.log('');
console.log('⑨-b 「宿主不让收」那份名单：路由原样递判定层那份（**不自己相减**）');

/*
 * ★ 这段守的是**事故类别**：设置页那份「不可取消」名单曾经由页面自己算
 *   「(页面列出的工具) − 宿主说可收的」⇒ 两份名单**不同源** ⇒ 差集被撑大
 *   ⇒ 真机上 12 个工具被误标成「DSH 不让藏」（＋锁死 3 个＝用户看到的 15/36）。
 *   ⇒ 现在**判据只有一份**（判定层算的，与可收名单同一次计算、同一个作用域）。
 *   ★ 下面两份名单**故意不同源** ⇒ 路由若自己相减，回包里的名单就与注入的那份不同 ⇒ 立刻红。
 */
// ★ 2026-12-13（t29）：判定层那份名单**必须是主名单的子集**（逐名过滤）——
//   所以夹具里它也得取自同一张工具表（live_*），否则路由会把它过滤掉（这正是守卫要的）。
const JUDGED_NAMES = ['live_gamma'];
const RESTRICTABLE_NAMES = ['live_alpha', 'live_beta'];

const judgedHost = makeHost({ withWebServer: true, toolNames: FAKE_LIVE.hostToolNames });
registerSettingsRoute({
  ctx: judgedHost.ctx,
  dataDir: FIXTURE_DIR,
  current: {},
  packageName: 'dsh-tool-visibility',
  getOwnership: () => FAKE_LIVE,
  // ★ 两份**不同源**：可收的那份是 live_*，判定层那份是 judged_*。
  getRestrictableNames: () => RESTRICTABLE_NAMES,
  getUnrestrictableNames: () => JUDGED_NAMES,
});
const judgedReq = makeReq({ method: 'GET' });
const judgedRes = makeRes();
judgedHost.registered[0].handler(judgedReq, judgedRes);
const judgedBody = judgedRes.json();

check('GET 回包带 unrestrictableNames（判定层那份逐名名单）',
  Array.isArray(judgedBody?.unrestrictableNames),
  JSON.stringify(judgedBody?.unrestrictableNames));
check('★ 回包里的名单**逐名等于**判定层给的那份（路由不自己相减）',
  JSON.stringify([...(judgedBody?.unrestrictableNames || [])].sort())
  === JSON.stringify([...JUDGED_NAMES].sort()),
  `${JSON.stringify(judgedBody?.unrestrictableNames)} vs ${JSON.stringify(JUDGED_NAMES)}`);
// ★ 旧的「相减」做法会算出什么：(页面列出的工具) − (宿主说可收的)
//   —— 页面列出的 = live_* + 落盘那份 fixture_persisted_tool；可收的 = live_*
//   ⇒ 相减 = ['fixture_persisted_tool']（一个**假**的「不让藏」）。
const oldSubtraction = [...new Set([
  ...FAKE_LIVE.hostToolNames,
  FIXTURE_TOOL,
])].filter((name) => !RESTRICTABLE_NAMES.includes(name)).sort();
check('★ 路由**没有**拿可收名单去减（两份不同源时也不许减）',
  JSON.stringify([...(judgedBody?.unrestrictableNames || [])].sort()) === JSON.stringify([...JUDGED_NAMES].sort())
  && JSON.stringify([...(judgedBody?.unrestrictableNames || [])].sort()) !== JSON.stringify(oldSubtraction),
  `回包 ${JSON.stringify(judgedBody?.unrestrictableNames)}；相减会得到 ${JSON.stringify(oldSubtraction)}`);

// ★ 诊断落盘里也点名这份名单（排障时一眼看出「页面那份名单拿到没有、几个」）。
const judgedDiag = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'settings-route-diag.json'), 'utf8'));
check('诊断落盘里点名这份名单（payloadUnrestrictable = 拿到几个）',
  judgedDiag?.payloadUnrestrictable === JUDGED_NAMES.length,
  JSON.stringify({ payloadUnrestrictable: judgedDiag?.payloadUnrestrictable }));

// ★ 没拿到（判定层还没算过 / 老宿主没这个字段）⇒ 回包是 null（**不是空数组**）。
const noJudgedHost = makeHost({ withWebServer: true, toolNames: FAKE_LIVE.hostToolNames });
registerSettingsRoute({
  ctx: noJudgedHost.ctx,
  dataDir: FIXTURE_DIR,
  current: {},
  packageName: 'dsh-tool-visibility',
  getOwnership: () => FAKE_LIVE,
  getRestrictableNames: () => RESTRICTABLE_NAMES,
  // ★ 明确「没拿到」：判定层返回 null。
  getUnrestrictableNames: () => null,
});
const noJudgedReq = makeReq({ method: 'GET' });
const noJudgedRes = makeRes();
noJudgedHost.registered[0].handler(noJudgedReq, noJudgedRes);
const noJudgedBody = noJudgedRes.json();
check('判定层没给名单 ⇒ 回包是 null（「没拿到」，**不是**空数组）',
  noJudgedBody?.unrestrictableNames === null,
  JSON.stringify(noJudgedBody?.unrestrictableNames));

// ★ 判定层说「0 个」⇒ 回包是**空数组**（与「没拿到」分得开）。
const zeroJudgedHost = makeHost({ withWebServer: true, toolNames: FAKE_LIVE.hostToolNames });
registerSettingsRoute({
  ctx: zeroJudgedHost.ctx,
  dataDir: FIXTURE_DIR,
  current: {},
  packageName: 'dsh-tool-visibility',
  getOwnership: () => FAKE_LIVE,
  getUnrestrictableNames: () => [],
});
const zeroJudgedReq = makeReq({ method: 'GET' });
const zeroJudgedRes = makeRes();
zeroJudgedHost.registered[0].handler(zeroJudgedReq, zeroJudgedRes);
const zeroJudgedBody = zeroJudgedRes.json();
check('判定层说「0 个」⇒ 回包是**空数组**（与「没拿到」不是一回事）',
  Array.isArray(zeroJudgedBody?.unrestrictableNames) && zeroJudgedBody.unrestrictableNames.length === 0,
  JSON.stringify(zeroJudgedBody?.unrestrictableNames));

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
check('拿到宿主那份时返回的就是它（含它那份工具名）',
  Boolean(okLive) && FAKE_LIVE.hostToolNames.every((name) => okLive.hostToolNames.includes(name)),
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

/* ── 11. 页面侧：归属拿不到时照样列出工具、统计照样显示 ─────────────────── */

console.log('');
console.log('⑪ 页面侧：宿主包归属拿不到（hostPackages=0）时照常列工具、统计照常显示');

// ★ 场景：宿主把自带包打进了 app.asar ⇒ 源码扫描遍历不到那些包 ⇒
//   归属表里**宿主包那份是空的**（hostPackages=0）⇒ 那些工具认不出归属。
//   ★ 期望：**照常列出**（落进「独立工具」= 未知归属那一组），不是整页空。
//   ★ 用真实口径造这份数据：槽位里**有工具名、没有任何归属映射**。
setLiveRuntimeOwnership({
  degraded: false,
  tools: {},
  hostPackageTools: {},
  hostToolNames: ['unknown_owner_tool', 'another_unknown_tool'],
  verdicts: {},
});
const noHostPackagesRows = buildRows(
  { merged: { unknown_owner_tool: 3 } },
  ['dsh-tool-visibility'],
  {},
);
check('归属拿不到时页面**不是空的**（工具照常列出来）',
  noHostPackagesRows.groups.length > 0
  && noHostPackagesRows.tools.length > 0,
  `groups=${noHostPackagesRows.groups.length} tools=${noHostPackagesRows.tools.length}`);
check('归属未知的工具落在「未知归属」那一组里（独立工具组）',
  noHostPackagesRows.groups.some((group) => group.solo === true
    && group.names.includes('unknown_owner_tool')),
  JSON.stringify(noHostPackagesRows.groups.map((group) => ({ id: group.id, solo: group.solo, n: group.names.length }))));
check('硬校验仍然平（包内 + 异常 + 独立 = 全量）',
  noHostPackagesRows.balance.ok === true,
  JSON.stringify(noHostPackagesRows.balance));

// ★ 统计页：**join 不到归属也要显示统计**（按工具名兜底）。
//   统计只认按天表（工具名 → 次数），压根不需要归属 ⇒ 必须能算出来。
const dailyFixture = {
  windowDays: 5,
  days: [
    { date: shiftLocalDateKey(localTodayKey(), -1), calls: 5, sessions: 1, tools: { fixture_tool_a: 3, fixture_tool_b: 2 } },
    { date: shiftLocalDateKey(localTodayKey(), -2), calls: 7, sessions: 2, tools: { fixture_tool_a: 4 } },
  ],
};
const statsWithoutOwnership = computeStats(dailyFixture, 5);
check('统计在没有归属 join 的情况下照样算得出（按工具名）',
  Boolean(statsWithoutOwnership) && statsWithoutOwnership.calls > 0
  && Array.isArray(statsWithoutOwnership.top) && statsWithoutOwnership.top.length > 0,
  JSON.stringify(statsWithoutOwnership));
check('统计榜里是**工具名**（不依赖归属）',
  Boolean(statsWithoutOwnership?.top?.[0]?.name)
  && typeof statsWithoutOwnership.top[0].name === 'string',
  JSON.stringify(statsWithoutOwnership?.top?.slice(0, 3)));

/* ── ⑬ 名单只有一份（2026-12-13，t29）────────────────────────────────────── */

console.log('');
console.log('⑬ 名单只有一份：主名单 = 快照；其余名单必须是它的子集；缓存多出的名字不出现不计数');

/*
 * ★ 这一节守的是**事故类别**（这轮所有名单类 bug 的同一个根因）：
 *   「多个真相并存」—— 页面用三份并集（真机 129）、判定层用同一作用域（117），
 *   一相减就冒出 12~31 个幽灵名字，全被标成「DSH 不让藏」。
 *   ⇒ 判据：**只有一份**主名单（快照派生的），其余名单必须是它的子集；
 *     缓存/归属里多出来的名字**不出现、不计数**。
 */

// 夹具：落盘归属 + 运行时归属里塞 5 个「快照里不存在」的幽灵名字。
const PHANTOM_NAMES = ['ghost_one', 'ghost_two', 'ghost_three', 'ghost_four', 'ghost_five'];
// ★ t5：**真幽灵** = 哪儿都没有的名字（不在宿主视图、也不在宿主自己那份表里）
//   ⇒ 它**不许**出现在任何名单里（守卫就是为它准备的）。
const TRUE_GHOST = 'ghost_never_registered_tool';
const PHANTOM_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-settings-route-phantom-'));
fs.writeFileSync(path.join(PHANTOM_DIR, 'tool-ownership.json'), JSON.stringify({
  version: 3,
  tools: Object.fromEntries(PHANTOM_NAMES.map((name) => [name, 'ghost-pkg'])),
  hostPackageTools: {},
  hostToolNames: [...PHANTOM_NAMES],
  verdicts: { 'ghost-pkg': 'owner' },
  degraded: false,
}), 'utf8');
// ★ 2026-12-14（t6，t5 复核 F1）：「自己采到的那份宿主工具清单」（**覆写式** ⇒ 当前）
//   —— 存在性判据认它 ⇒ PHANTOM_NAMES（宿主注册过、但这一轮被收窄收起来了）列得出来。
fs.writeFileSync(path.join(PHANTOM_DIR, 'tool-watch.json'), JSON.stringify({
  at: Date.now(),
  tools: [...PHANTOM_NAMES],
}), 'utf8');

const phantomHost = makeHost({ withWebServer: true, toolNames: FAKE_LIVE.hostToolNames });
registerSettingsRoute({
  ctx: phantomHost.ctx,
  dataDir: PHANTOM_DIR,
  current: {},
  packageName: 'dsh-tool-visibility',
  // 运行时归属也带幽灵名字（两条缓存路径都塞满）。
  getOwnership: () => ({
    ...FAKE_LIVE,
    tools: { ...FAKE_LIVE.tools, ...Object.fromEntries(PHANTOM_NAMES.map((name) => [name, 'ghost-pkg'])) },
    hostToolNames: [...FAKE_LIVE.hostToolNames, ...PHANTOM_NAMES],
    currentHostToolNames: [...FAKE_LIVE.hostToolNames, ...PHANTOM_NAMES],
  }),
  // 另外两份名单也故意带上幽灵名字（它们必须被逐名过滤掉）。
  getRestrictableNames: () => [...RESTRICTABLE_NAMES, ...PHANTOM_NAMES],
  getUnrestrictableNames: () => [...JUDGED_NAMES, ...PHANTOM_NAMES],
});
const phantomReq = makeReq({ method: 'GET' });
const phantomRes = makeRes();
phantomHost.registered[0].handler(phantomReq, phantomRes);
const phantomBody = phantomRes.json();
const primaryNames = [...(phantomBody?.ownership?.hostToolNames || [])];
const primarySet = new Set(primaryNames);

// ★★ 2026-12-14（t5）：主名单 = 宿主完整注册表 = 会话视图 ∪ 宿主自己那份表。
//   ⇒ PHANTOM_NAMES（宿主自己表里记着的名字）**应该在**名单里 —— 它们代表
//     「宿主注册过、但这一轮被收窄收起来了」那批工具（以前页面列不出来）。
//   ⇒ 真正该被挡住的，是**哪儿都没有**的名字（TRUE_GHOST）。
check('主名单**含**宿主此刻会话视图里的每个名字',
  FAKE_LIVE.hostToolNames.every((n) => primarySet.has(n)),
  JSON.stringify(primaryNames));
check('主名单**含**宿主自己那份表里记着的名字（存在但当前被收起的工具必须列得出来）',
  PHANTOM_NAMES.every((n) => primarySet.has(n)),
  JSON.stringify(primaryNames));
check('主名单**不含**哪儿都没有的名字（真幽灵不许出现）',
  !primarySet.has(TRUE_GHOST),
  JSON.stringify(primaryNames));

// 「有且只有一个」工具名单字段：payload 里除了**允许的派生名单**（可收/不可收，
// 它们必须是子集）之外，不许再出现任何「与主名单有交集的名字数组」。
const ALLOWED_DERIVED = ['restrictableNames', 'unrestrictableNames'];
const competing = Object.entries(phantomBody || {})
  .filter(([key, value]) => !ALLOWED_DERIVED.includes(key)
    && Array.isArray(value)
    && value.length > 0
    && value.every((item) => typeof item === 'string')
    && value.some((item) => primarySet.has(item)))
  .map(([key]) => key);
check('payload 里**有且只有一个**工具名单字段（其余名字数组都算并列名单）',
  competing.length === 0,
  `并列的名单字段：${JSON.stringify(competing)}`);

const ownershipNameLists = Object.entries(phantomBody?.ownership || {})
  .filter(([, value]) => Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string'))
  .map(([key]) => key)
  // ★★ t5：「收窄后可见集」是**另一个概念**（不是存在性判据）⇒ 不算「并列的判据名单」。
  .filter((key) => key !== 'visibleToolNames');
check('ownership 里只有一份**存在性判据**名单（hostToolNames；可见集是另一个概念，不算并列）',
  JSON.stringify(ownershipNameLists) === JSON.stringify(['hostToolNames']),
  JSON.stringify(ownershipNameLists));
check('ownership 里另有一个**独立的**「收窄后可见集」字段（两个概念不许合并成一个）',
  Array.isArray(phantomBody?.ownership?.visibleToolNames),
  JSON.stringify(Object.keys(phantomBody?.ownership || {})));
check('收窄后可见集是完整注册表的**子集**（不许出现注册表里没有的名字）',
  (phantomBody?.ownership?.visibleToolNames || []).every((name) => primarySet.has(name)),
  JSON.stringify(phantomBody?.ownership?.visibleToolNames));

const subsetOf = (list) => (list || []).every((name) => primarySet.has(name));
check('可收名单是主名单的**子集**（逐名，多一个就红）',
  subsetOf(phantomBody?.restrictableNames),
  `${JSON.stringify(phantomBody?.restrictableNames)} 不在主名单里`);
check('不可收名单是主名单的**子集**（逐名，多一个就红）',
  subsetOf(phantomBody?.unrestrictableNames),
  JSON.stringify(phantomBody?.unrestrictableNames));

const ghostLeaks = [];
const collectLists = [
  ['ownership.hostToolNames', phantomBody?.ownership?.hostToolNames],
  ['restrictableNames', phantomBody?.restrictableNames],
  ['unrestrictableNames', phantomBody?.unrestrictableNames],
];
for (const [label, list] of collectLists) {
  for (const name of list || []) if (PHANTOM_NAMES.includes(name)) ghostLeaks.push(`${label} 里出现了 ${name}`);
}
for (const key of Object.keys(phantomBody?.ownership?.tools || {})) {
  if (PHANTOM_NAMES.includes(key)) ghostLeaks.push(`ownership.tools 里出现了 ${key}`);
}
check('宿主自己那份表里记着的 5 个名字**都进了名单**（存在但当前被收起的工具要列得出来）',
  PHANTOM_NAMES.every((n) => primarySet.has(n)),
  JSON.stringify(primaryNames));
check('真幽灵（哪儿都没有的名字）**不出现在任何名单/映射里**',
  ghostLeaks.filter((line) => line.includes(TRUE_GHOST)).length === 0
  && !primarySet.has(TRUE_GHOST),
  ghostLeaks.join('；'));

// 计数也不许把它们算进去：落盘诊断里的读数必须等于快照口径。
const phantomDiag = JSON.parse(fs.readFileSync(path.join(PHANTOM_DIR, 'settings-route-diag.json'), 'utf8'));
check('主名单条数 = 会话视图 + 宿主自己表里独有的那些（t5：完整注册表）',
  phantomDiag.payloadHostToolNames === FAKE_LIVE.hostToolNames.length + PHANTOM_NAMES.length,
  JSON.stringify({ payloadHostToolNames: phantomDiag.payloadHostToolNames, expect: FAKE_LIVE.hostToolNames.length + PHANTOM_NAMES.length }));
check('诊断里如实记下「只有宿主自己表里才有、这一轮视图里看不到」的那几个',
  phantomDiag.registryRecordedOnly === PHANTOM_NAMES.length,
  JSON.stringify({ registryRecordedOnly: phantomDiag.registryRecordedOnly, expect: PHANTOM_NAMES.length }));
check('诊断里如实记下名单来源',
  phantomDiag.namesSource === 'live',
  JSON.stringify({ namesSource: phantomDiag.namesSource }));

/* ── ⑭ 静态防回潮：页面侧不许再出现「两份名单相减/并集」──────────────────── */

console.log('');
console.log('⑭ 静态 lint：页面侧不许再出现两份名单相减/并集（函数名 + import 都查）');

/*
 * ★ 为什么用静态 lint 兜一道：上面那些断言只在**夹具**上跑，
 *   将来有人在页面里重新写一句 `names.filter(n => !restrictable.includes(n))`，
 *   夹具未必覆盖得到 —— 但那正是这次误标的写法本身。
 *   ⇒ 直接扫页面源码（含构建产物）：出现「两份名字名单做差/并」就红。
 */
const LINT_FILES = ['lib/settings-page.js', 'lib/client.js'];
const NAME_LIST_IDS = ['hostToolNames', 'restrictableNames', 'unrestrictableNames', 'knownNames', 'visibleNames'];
const FORBIDDEN_IDENTIFIERS = ['unrestrictableToolNames'];

function lintPageNameLists() {
  const hits = [];
  let scanned = 0;
  let totalLines = 0;
  for (const rel of LINT_FILES) {
    const abs = path.join(REPO, rel);
    if (!fs.existsSync(abs)) continue;
    scanned += 1;
    const source = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    totalLines += source.length;
    source.forEach((line, index) => {
      const code = line.replace(/\/\/.*$/, '');
      for (const identifier of FORBIDDEN_IDENTIFIERS) {
        if (new RegExp('\\b' + identifier + '\\b').test(code)) {
          hits.push(`${rel}:${index + 1} 出现已删函数名 ${identifier}`);
        }
      }
      const mentionsList = NAME_LIST_IDS.some((id) => code.includes(id));
      const isDifference = /\.filter\(\s*\(?[^)]*\)?\s*=>\s*!\s*[\w.]*\.(has|includes)\(/.test(code)
        || /\.filter\([^)]*!\s*[\w.]*\.(has|includes)\(/.test(code);
      const isUnion = /new Set\(\s*\[[^\]]*\.\.\.[^\]]*\.\.\./.test(code);
      if (mentionsList && (isDifference || isUnion)) {
        hits.push(`${rel}:${index + 1} 两份名单相减/并集：${line.trim().slice(0, 90)}`);
      }
    });
  }
  return { hits, scanned, totalLines };
}

const lintResult = lintPageNameLists();
check(`页面侧没有两份名单相减/并集（扫描面：${lintResult.scanned} 个文件 / ${lintResult.totalLines} 行，命中 ${lintResult.hits.length} 处）`,
  lintResult.hits.length === 0, lintResult.hits.join('；'));

/**
 * 变异自测：把「名单只有一份」的实现改坏，守卫必须当场红。
 *
 * ★ 两处改坏对应这轮事故的两个方向：
 *   ① 把**落盘缓存的名字并进主名单**（= 以前的三份并集）⇒ 主名单不再是快照、幽灵名字泄漏；
 *   ② 在 payload 里**多塞一份并列的工具名单**（第二份真相）⇒ 「有且只有一个名单字段」红。
 *   ★ 注入只在**临时副本**里做（lib/ + scripts/ 复制一份），真仓一个字不改。
 */
async function runNameListMutations() {
  const cp = await import('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-name-list-mutate-'));
  const copyDir = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const src = path.join(from, entry.name);
      const dst = path.join(to, entry.name);
      if (entry.isDirectory()) copyDir(src, dst);
      else if (entry.isFile()) fs.copyFileSync(src, dst);
    }
  };
  const results = [];
  try {
    copyDir(path.join(REPO, 'lib'), path.join(tmp, 'lib'));
    copyDir(path.join(REPO, 'scripts'), path.join(tmp, 'scripts'));
    // ★ locale 也要带上：lib/settings-page.js 直接 import '../locale/zh.json'。
    copyDir(path.join(REPO, 'locale'), path.join(tmp, 'locale'));
    fs.copyFileSync(path.join(REPO, 'package.json'), path.join(tmp, 'package.json'));
    const routeFile = path.join(tmp, 'lib', 'settings-route.js');
    const pristine = fs.readFileSync(routeFile, 'utf8');
    // ★ DSH_HOME 指向**临时 home** ⇒ 任何「改坏了就往默认目录写」的变异
    //   （比如 F7：没有明确 dataDir 也照默认目录写）都只碰这个临时目录，
    //   **碰不到生产目录**（t10 F1 的同一条规矩：自检不许碰生产数据）。
    const mutationHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-mutation-home-'));
    const runCopy = () => cp.spawnSync(process.execPath, [path.join(tmp, 'scripts', 'verify-settings-route.mjs')], {
      cwd: tmp, encoding: 'utf8', timeout: 300000,
      env: { ...process.env, DSH_HOME: mutationHome },
    });

    // ① 把落盘缓存的名字并回主名单（旧的三份并集行为）
    {
      const needle = 'const completeNames = registry.names;';
      const hitCount = pristine.split(needle).length - 1;
      const mutated = pristine.replace(
        needle,
        'const completeNames = [...registry.names, ...(persisted.hostToolNames || [])];',
      );
      results.push({
        name: '① 把落盘缓存的名字并回主名单（旧的三份并集）',
        applied: hitCount === 1 && mutated !== pristine,
        run: () => {
          fs.writeFileSync(routeFile, mutated, 'utf8');
          const r = runCopy();
          // ★ 必须**还原**：不还原的话，后面每一处变异都在「上一个变异还留着」的状态下跑
          //   ⇒ 守卫会因为**别的**变异而红 ⇒ 报出「抓住了」其实是假的
          //   （2026-12-14，t5 实测：①②③ 都不还原 ⇒ 后面 20 处变异全是假绿）。
          fs.writeFileSync(routeFile, pristine, 'utf8');
          return r;
        },
      });
    }
    // ② 在 payload 里多塞一份并列的工具名单
    //   ★ 锚点必须**恰好命中一次**（2026-12-13，t52）：锚点含糊 ⇒ 变异改到了别处
    //   ⇒ 守卫根本没被碰到 ⇒ 变异自测 falsely 报「没抓住」。
    {
      const needle = '        instanceId,\n        snapshotStale: lifecycle.snapshotStale,\n';
      const hitCount = pristine.split(needle).length - 1;
      const mutated = pristine.replace(
        needle,
        needle + '        hostToolNames: payload.ownership.hostToolNames,\n',
      );
      results.push({
        name: '② payload 里多塞一份并列的工具名单',
        applied: hitCount === 1 && mutated !== pristine,
        run: () => {
          fs.writeFileSync(routeFile, mutated, 'utf8');
          const r = runCopy();
          fs.writeFileSync(routeFile, pristine, 'utf8');
          return r;
        },
      });
    }

    // ③ 2026-12-13（t35，**用户裁决**）：把实现改回「**剔除**当前不在表里的名字」⇒
    //   用户的隐藏偏好会被悄悄改掉 ⇒ 必须红（这条是本单最关键的守卫）。
    {
      const mutated = pristine.replace(
        '        await editor.edit(entry, (current) => ({ ...(current ?? {}), ...changes }));',
        '        await editor.edit(entry, (current) => ({ ...(current ?? {}), '
          + '...{ ...changes, hiddenTools: (changes.hiddenTools || []).filter((n) => !reported.notInHostTable.includes(n)) } }));'
          + '   // 变异：改回「剔除」',
      );
      results.push({
        name: '③ 把实现改回「剔除」（隐藏偏好会被悄悄改掉）',
        applied: mutated !== pristine,
        run: () => {
          fs.writeFileSync(routeFile, mutated, 'utf8');
          const r = runCopy();
          fs.writeFileSync(routeFile, pristine, 'utf8');
          return r;
        },
      });
    }

    // ⑲-M ★★ t5：把「工具全集」改回**收窄后的可见集** ⇒
    //   「存在但当前看不见的工具列不出来」必红（这正是 t5 要修的那个 bug）。
    {
      const needle = '  const completeNames = registry.names;';
      const hitCount = pristine.split(needle).length - 1;
      const mutated = pristine.replace(needle, '  const completeNames = registry.visible;');
      results.push({
        name: '⑲-M 把工具全集改回收窄后的可见集（存在但当前看不见的工具列不出来）',
        applied: hitCount === 1 && mutated !== pristine,
        run: () => {
          fs.writeFileSync(routeFile, mutated, 'utf8');
          const r = runCopy();
          fs.writeFileSync(routeFile, pristine, 'utf8');
          return r;
        },
      });
    }

    // ⑲-M1b ★★ t5：把「宿主自己那份表」那一路并入去掉 ⇒
    //   「宿主注册过、但这一轮被收窄收起来了」的工具列不出来 ⇒ 必红（⑲.5b）。
    {
      const needle = '    if (names.has(name)) continue;';
      const hitCount = pristine.split(needle).length - 1;
      const mutated = pristine.replace(
        needle,
        '    if (names.has(name)) continue;\n    if (recordedOnly >= 0) continue; // 变异：不并入宿主自己那份表',
      );
      results.push({
        name: '⑲-M1b 不并入「宿主自己那份表」（被收窄收起的工具列不出来）',
        applied: hitCount === 1 && mutated !== pristine,
        run: () => {
          fs.writeFileSync(routeFile, mutated, 'utf8');
          const r = runCopy();
          fs.writeFileSync(routeFile, pristine, 'utf8');
          return r;
        },
      });
    }

    // ⑲-M2 ★★ t5：把页面「已移除」的判据改用**可见集** ⇒
    //   「存在但当前看不见的工具被误标成已移除」必红。
    //   ★ 2026-12-14（t6，F2）：页面侧已经**不再留** visibleToolNames ⇒
    //   变异要**两处**一起改（把可见集塞回页面槽位 + 判据里用它）——
    //   语义与原来那个变异**一模一样**（拿可见集当存在性 ⇒ 被收起的工具被误标）。
    {
      const pageFile2 = path.join(tmp, 'lib', 'settings-page.js');
      const pagePristine2 = fs.readFileSync(pageFile2, 'utf8');
      const needle = '  return !table.names.has(key);';
      const slotNeedle = '    hostToolNames: Array.isArray(raw.hostToolNames)';
      const hitCount = pagePristine2.split(needle).length - 1;
      const slotHit = pagePristine2.split(slotNeedle).length - 1;
      const mutated = pagePristine2
        .replace(
          needle,
          '  // 变异：判据改用**可见集**\n'
            + '  return !((typeof getRuntimeOwnership === \'function\' ? (getRuntimeOwnership()?.visibleToolNames || []) : []).includes(key));',
        )
        .replace(
          slotNeedle,
          '    visibleToolNames: Array.isArray(raw.visibleToolNames)\n'
            + '      ? raw.visibleToolNames.filter((n) => typeof n === \'string\' && n.trim())\n'
            + '      : [],\n' + slotNeedle,
        );
      results.push({
        name: '⑲-M2 把「已移除」的判据偷偷加上可见集（被收窄的工具被误标成已移除）',
        applied: hitCount === 1 && slotHit === 1 && mutated !== pagePristine2,
        run: () => {
          fs.writeFileSync(pageFile2, mutated, 'utf8');
          const r = runCopy();
          fs.writeFileSync(pageFile2, pagePristine2, 'utf8');
          return r;
        },
      });
    }

    // ⑯-M ★★ t52：把优先级改回「**新出现默认覆盖已保存**」⇒ 回归必须红。
    //   改的是判定层那一份实现（lib/packages.js）—— 页面与判定层**共用**它，
    //   所以改坏它 ⇒ 页面算出来的勾选跟着错（用户看到的就是「取消勾选又变回勾上」）。
    {
      const pkgFile = path.join(tmp, 'lib', 'packages.js');
      const pkgPristine = fs.readFileSync(pkgFile, 'utf8');
      const needle = '    if (hiddenTools.has(name)) continue;';
      const hitCount = pkgPristine.split(needle).length - 1;
      const mutated = pkgPristine.replace(
        needle,
        '    if (hiddenTools.has(name) && defaultNewToolResident) { hiddenTools.delete(name); continue; }',
      );
      results.push({
        name: '⑯-M 把优先级改回「新出现默认覆盖已保存」',
        // ★ 锚点必须**恰好命中一次**（0 次 = 实现变了；≥2 次 = 改的不是那一处）。
        applied: hitCount === 1 && mutated !== pkgPristine,
        run: () => {
          fs.writeFileSync(pkgFile, mutated, 'utf8');
          const r = runCopy();
          fs.writeFileSync(pkgFile, pkgPristine, 'utf8');
          return r;
        },
      });
    }

    // ⑯-M2 ★★ t58 F3：六条**复核 findings** 的变异 —— 拆掉修复必红。
    //   ★ 锚点全部是**不含引号**的短字面量 ⇒ 不用为一堆转义发愁，也更好人工核对。
    {
      const pageFile = path.join(tmp, 'lib', 'settings-page.js');
      const pagePristine = fs.readFileSync(pageFile, 'utf8');
      // F1-M：共用实现里**不再刷新路由**（开关那条路径就又变回「表单 set 成功就 return」）。
      const f1Mutated = pagePristine.replace(
        '  const refreshed = await refreshSettingsSnapshot(ctx, options);',
        '  const refreshed = { ok: true, reason: `变异：没刷新` };',
      );
      // t61-M：去掉**落盘兜底**那一次 POST（回到「表单成功就当存住了」）
      //   ⇒ ⑯.21a（必须再走一次 POST）与 ⑯.21c（没落盘还敢报成功）必红。
      const t61Mutated = pagePristine.replace(
        '  const persisted = await saveResidentConfigViaRoute(ctx, values, options);',
        '  const persisted = { ok: true, reason: `变异：没写持久配置` };',
      );
      // t65-M：去掉「待定」判断（回到「没读到宿主配置也照常勾上」）
      //   ⇒ ⑯.22a（不许勾上）与 ⑯.22b（必须灰）必红。
      const t65Mutated = pagePristine.replace(
        '        checked: locked || unrestrictable ? true : (configPending ? false : toolIsResident(name, selection, rows)),',
        '        checked: locked || unrestrictable || toolIsResident(name, selection, rows), // 变异：不看待定',
      );
      results.push({
        name: '⑯-M2 t65：去掉首帧「待定」（没读到配置也照常勾上）',
        applied: t65Mutated !== pagePristine,
        run: () => {
          fs.writeFileSync(pageFile, t65Mutated, 'utf8');
          const r = runCopy();
          fs.writeFileSync(pageFile, pagePristine, 'utf8');
          return r;
        },
      });
      results.push({
        name: '⑯-M2 t61：去掉落盘兜底（表单成功就当存住了）',
        applied: t61Mutated !== pagePristine,
        run: () => {
          fs.writeFileSync(pageFile, t61Mutated, 'utf8');
          const r = runCopy();
          fs.writeFileSync(pageFile, pagePristine, 'utf8');
          return r;
        },
      });
      // F2-M：把「部分成功」改回「完全成功」。
      const f2Mutated = pagePristine.replace(
        '      ok: false,\n      partial: true,',
        '      ok: true,\n      partial: false,',
      );
      results.push({
        name: '⑯-M2 F1：开关那条路径不再走路由（表单成功就 return）',
        applied: f1Mutated !== pagePristine,
        run: () => {
          fs.writeFileSync(pageFile, f1Mutated, 'utf8');
          const r = runCopy();
          fs.writeFileSync(pageFile, pagePristine, 'utf8');
          return r;
        },
      });
      results.push({
        name: '⑯-M2 F2：把「部分成功」改回「完全成功」',
        applied: f2Mutated !== pagePristine,
        run: () => {
          fs.writeFileSync(pageFile, f2Mutated, 'utf8');
          const r = runCopy();
          fs.writeFileSync(pageFile, pagePristine, 'utf8');
          return r;
        },
      });
      // R54-3-M：表单**写错值**（写进去的不是用户要的那个）⇒ 必红。
      const f3Mutated = pagePristine.replace(
        '        const accepted = await form.set(field, value);',
        '        const accepted = await form.set(field, null);',
      );
      // t59-M2：把要写进表单的名单换成空数组（M-K 类：值在链路中间被换掉）
      //   ⇒ ⑯.4e「逐名相同」必红。
      const t59bMutated = pagePristine.replace(
        '        const accepted = await form.set(field, value);',
        '        const accepted = await form.set(field, Array.isArray(value) ? [] : value); // 变异：名单被换空',
      );
      results.push({
        name: '⑯-M2 t59-b：写进表单的名单被换成空数组（M-K 类）',
        applied: t59bMutated !== pagePristine,
        run: () => { fs.writeFileSync(pageFile, t59bMutated, 'utf8'); const r = runCopy(); fs.writeFileSync(pageFile, pagePristine, 'utf8'); return r; },
      });
      results.push({
        name: '⑯-M2 R54-3：表单写进去的值被改错',
        applied: f3Mutated !== pagePristine,
        run: () => {
          fs.writeFileSync(pageFile, f3Mutated, 'utf8');
          const r = runCopy();
          fs.writeFileSync(pageFile, pagePristine, 'utf8');
          return r;
        },
      });
      // R54-2-M：刷新改回 POST（一次保存写盘两次）⇒ 必红。
      const f4bMutated = pagePristine.replace(
        '  const refreshed = await refreshSettingsSnapshot(ctx, options);',
        '  const refreshed = await saveResidentConfigViaRoute(ctx, values, options);',
      );
      results.push({
        name: '⑯-M2：快照刷新改回 POST（多写一次配置，且拿不到新快照）',
        applied: f4bMutated !== pagePristine,
        run: () => {
          fs.writeFileSync(pageFile, f4bMutated, 'utf8');
          const r = runCopy();
          fs.writeFileSync(pageFile, pagePristine, 'utf8');
          return r;
        },
      });
    }
    {
      const routeFile2 = path.join(tmp, 'lib', 'settings-route.js');
      const routePristine2 = fs.readFileSync(routeFile2, 'utf8');
      // F4-M：不读宿主权威配置（回到路由内存里那份旧值）。
      const f4Mutated = routePristine2.replace(
        '    const raw = ctx?.fiber?.config ?? ctx?.config;',
        '    const raw = null; // 变异：不读宿主权威配置',
      );
      // F5-M：快照**不校验实例**（实例 B 拿到实例 A 的工具表）。
      //   ★ 2026-12-14（t6）：快照改成**单份**之后，实例 id 在快照**自己身上**
      //     ⇒ 变异点跟着改（不再有「按实例取槽」那一行）。
      const f5Mutated = routePristine2.replace(
        '    if (body.instanceId !== instanceId) return null;',
        '    // 变异：不校验实例（别的实例写的那份也认）',
      );
      // F6-M：新鲜度冻结在写入时刻（一小时前的快照仍报新鲜）。
      const f6Mutated = routePristine2.replace(
        '          const fresh = ageMs !== null && ageMs <= SNAPSHOT_MAX_AGE_MS;',
        '          const fresh = true; // 变异：新鲜度冻结在写入时刻',
      );
      // F7-M：没有明确 dataDir 也照默认目录写（假读数落进生产目录）。
      const f7Mutated = routePristine2.replace(
        'export function resolveSnapshotDir(ctx, options = {}) {',
        'export function resolveSnapshotDir(ctx, options = {}) {\n  return resolveLocalDataDir(); // 变异：没有明确目录也写',
      );
      results.push({
        name: '⑯-M2 F4：不读宿主权威配置（回到路由内存里那份）',
        applied: f4Mutated !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, f4Mutated, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      results.push({
        name: '⑯-M2 F5：快照不分实例槽（实例 B 拿到实例 A 的表）',
        applied: f5Mutated !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, f5Mutated, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      results.push({
        name: '⑯-M2 F6：新鲜度冻结在写入时刻',
        applied: f6Mutated !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, f6Mutated, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      results.push({
        name: '⑯-M2 F7：没有明确 dataDir 也照默认目录写',
        applied: f7Mutated !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, f7Mutated, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      // R54-4-M：快照里**又存回配置值**（那道 valueKey 守卫的老路）⇒ 必红。
      //   ★ 2026-12-14（t6）：单份快照的写入点改了 ⇒ 锚点跟着改。
      const f8Mutated = routePristine2.replace(
        '        version: SNAPSHOT_VERSION,',
        '        value: nextEntry.value ?? {},\n        version: SNAPSHOT_VERSION,',
      );
      // F4b-M：拿不到宿主配置时**不归一化**（回到「直接回原始 cached」）⇒ 必红。
      const f11Mutated = routePristine2.replace(
        '      const effective = normalizeConfig(',
        '      const effective = (liveConfig ? { ...cached, ...liveConfig } : cached); // 变异：不归一化\n      const effectiveUnused = normalizeConfig(',
      );
      results.push({
        name: '⑯-M2 F4b：拿不到宿主配置时不归一化（缺键 ⇒ 开关没了）',
        applied: f11Mutated !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, f11Mutated, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      results.push({
        name: '⑯-M2 R54-4：快照里又存回配置值',
        applied: f8Mutated !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, f8Mutated, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      // F4-M（契约字面那条）：把快照分支的 `value: pick(effective)` 改回 `pick(snap.value)`
      //   ⇒ 快照分支不再回**宿主权威值** ⇒ 必红。
      const f12Mutated = routePristine2.replace(
        '            value: pick(effective),',
        '            value: pick(snap.value), // 变异：回快照里那份（不是宿主权威值）',
      );
      results.push({
        name: '⑯-M2 F4：快照分支改回 pick(snap.value)（不回宿主权威值）',
        applied: f12Mutated !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, f12Mutated, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      // t59-M1：去掉「快照必须属于此刻这份配置」那道校验
      //   ⇒ 配置变了还拿旧快照糊弄 ⇒ ⑯.20b 必红。
      const t59aMutated = routePristine2.replace(
        '        if (snap && snap.ownership && snap.configKey === liveKey) {',
        '        if (snap && snap.ownership) { // 变异：不看配置指纹',
      );
      results.push({
        name: '⑯-M2 t59-a：快照不校验配置指纹（配置变了还拿旧快照）',
        applied: t59aMutated !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, t59aMutated, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      // R54-5-M：稳态**每次都重写**快照（回到「每次实时 GET 都写盘」）⇒ 必红。
      const f9Mutated = routePristine2.replace(
        '      if (same) return;',
        '      if (false) return;',
      );
      results.push({
        name: '⑯-M2 R54-5：稳态每次都重写快照',
        applied: f9Mutated !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, f9Mutated, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      // R54-5b-M：内容指纹**不剔掉每次都变的字段**（ageMs）⇒ 必红。
      const f10Mutated = routePristine2.replace(
        '    delete provenance.ageMs;',
        '    // 变异：不剔掉 ageMs（每次读都变的字段）',
      );
      results.push({
        name: '⑯-M2 R54-5b：内容指纹不剔掉 ageMs（每次读都变 ⇒ 每次都重写）',
        applied: f10Mutated !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, f10Mutated, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      // ★★★ 2026-12-14（t6，用户拍板「快照只允许一份」）：两处新变异。
      //   ① 让**旧的多槽**数据参与渲染（不删、直接取旧槽）⇒ ⑯-S2 必红；
      //   ② 去掉**实例校验**（别的实例写的那份也认）⇒ ⑯-S3 必红。
      const slotLegacyMutated = routePristine2.replace(
        '    if (body.instances && typeof body.instances === \'object\') {\n      deleteSnapshotFile();\n      return null;\n    }',
        '    if (body.instances && typeof body.instances === \'object\') {\n'
          + '      return body.instances[Object.keys(body.instances)[0]]; // 变异：旧槽参与渲染\n    }',
      );
      results.push({
        name: '⑯-M2 t6-S1：让**旧的多槽**数据参与渲染（旧的没删、还拿它渲染）',
        applied: slotLegacyMutated !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, slotLegacyMutated, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      const slotInstanceMutated = routePristine2.replace(
        '    if (body.instanceId !== instanceId) return null;',
        '    // 变异：不校验实例',
      );
      results.push({
        name: '⑯-M2 t6-S2：不校验实例（别的实例写的那份也拿来做快路径）',
        applied: slotInstanceMutated !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, slotInstanceMutated, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      // ★★★ 2026-12-14（t6，t5 复核 F1）：把**幽灵剪枝**去掉 ⇒
      //   「归属包确证不在」的工具名又进了注册表 ⇒ ⑲.6 必红。
      const ghostMutated = routePristine2.replace(
        '  const recordedNames = recordedNamesAll.filter((name) => !ghostNames.has(name));',
        '  const recordedNames = recordedNamesAll; // 变异：不剪幽灵',
      );
      results.push({
        name: '⑯-M2 t6-F1：去掉**幽灵剪枝**（已卸载插件的工具名又被当成「存在」）',
        applied: ghostMutated !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, ghostMutated, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      // ★★★ 2026-12-14（t10，复核 F1）：**卸载形态**的剪枝。
      //   ① 去掉「归属包不在已安装清单里 ⇒ 剪」⇒ 卸载了的包它的工具又留在名单里 ⇒ ⑲.6c 必红。
      //   ★ 锚点跟着 t13 的改动走（规则②前面多了「宿主包清单知不知道」那个门）。
      const uninstallPrune = routePristine2.replace(
        '    if (hostPackagesKnown && installed.size > 0 && !installed.has(pkg)) { out.add(tool); continue; }',
        '    /* 变异：不按「不在已安装清单」剪 */',
      );
      results.push({
        name: '⑯-M2 t10-F1：去掉「归属包**不在已安装清单** ⇒ 剪」（卸载了的包它的工具又当成存在）',
        applied: uninstallPrune !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, uninstallPrune, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      //   ② 把**宿主自带包**的工具也剪了 ⇒ 真机那 26 个会话层工具会被误杀 ⇒ ⑲.6d 必红。
      const hostPrune = routePristine2.replace(
        '    if (Object.prototype.hasOwnProperty.call(hostOwners, tool)) continue;',
        '    /* 变异：宿主自带包的也剪 */',
      );
      results.push({
        name: '⑯-M2 t10-F1b：把**宿主自带包**的工具也剪了（真机那 26 个会话层工具会被误杀）',
        applied: hostPrune !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, hostPrune, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      // ★★★ 2026-12-14（t12，真机实测）：已安装清单**只认当前这一轮**。
      //   ① 把并集加回来（本轮 ∪ 落盘那份）⇒ 卸载了的包永远算「已安装」⇒ ⑲-T1 必红。
      const unionInstalled = routePristine2.replace(
        '    installedPackages: currentInstalledPackages,',
        '    installedPackages: [...currentInstalledPackages, ...(persisted.installedPackages || [])], // 变异：并集（幽灵剪不掉）',
      );
      results.push({
        name: '⑯-M2 t12：已安装清单**并集**（本轮 ∪ 落盘那份 ⇒ 卸载了的包永远算「已安装」）',
        applied: unionInstalled !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, unionInstalled, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      //   ② 本轮清单为空时**也照剪**（不再 fail-open）⇒ 真工具被误杀 ⇒ ⑲-T2 必红。
      const noFailOpen = routePristine2.replace(
        '    if (hostPackagesKnown && installed.size > 0 && !installed.has(pkg)) { out.add(tool); continue; }',
        '    if (hostPackagesKnown && !installed.has(pkg)) { out.add(tool); continue; } // 变异：清单为空也照剪',
      );
      results.push({
        name: '⑯-M2 t12b：本轮清单为空时**也照剪**（不再 fail-open ⇒ 真工具被误杀）',
        applied: noFailOpen !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, noFailOpen, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      // ★★★ 2026-12-14（t13，复核 F1）：**宿主包扫描失败**时规则②**整条不适用**。
      //   把那个门去掉 ⇒ 扫描失败也照剪 ⇒ 那 30 个宿主自带工具会被误杀 ⇒ ⑲-U1 必红。
      const noScanGate = routePristine2.replace(
        '    if (hostPackagesKnown && installed.size > 0 && !installed.has(pkg)) { out.add(tool); continue; }',
        '    if (installed.size > 0 && !installed.has(pkg)) { out.add(tool); continue; } // 变异：宿主包清单不知道时也照剪',
      );
      results.push({
        name: '⑯-M2 t13-F1：宿主包扫描**失败**时规则②**也照剪**（那 30 个宿主自带工具会被误杀）',
        applied: noScanGate !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, noScanGate, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      // ★★★ 2026-12-14（t13，复核 F1）：落盘那份「宿主自带包归属」**被清成空** ⇒
      //   排除名单消失 ⇒ 那 30 个宿主自带工具会被误杀 ⇒ ⑲-U2 必红。
      //   ★ 这一处改的是 **lib/tool-ownership.js**（纯函数 pickHostPackageTools）。
      {
        const ownershipFile = path.join(tmp, 'lib', 'tool-ownership.js');
        const ownershipPristine = fs.readFileSync(ownershipFile, 'utf8');
        const needle = '  return (previous && typeof previous === \'object\') ? previous : {};';
        const hitCount = ownershipPristine.split(needle).length - 1;
        const mutatedOwnership = ownershipPristine.replace(
          needle,
          '  return (scanned && typeof scanned === \'object\') ? scanned : {}; // 变异：不用上一轮那份',
        );
        results.push({
          name: '⑯-M2 t13-F1b：宿主包扫描失败时把那份归属**清成空**（排除名单消失 ⇒ 宿主自带工具被误杀）',
          applied: hitCount === 1 && mutatedOwnership !== ownershipPristine,
          run: () => {
            fs.writeFileSync(ownershipFile, mutatedOwnership, 'utf8');
            const r = runCopy();
            fs.writeFileSync(ownershipFile, ownershipPristine, 'utf8');
            return r;
          },
        });
      }
      // ★★★ 2026-12-14（t18，t15-F1）：把「归属包名前缀 @deepseek-ai/ ⇒ 豁免」去掉 ⇒
      //   宿主工具表退化（排除名单为空、门仍为 true）时，规则②把 30 个真宿主工具当幽灵剪掉
      //   ⇒ ⑲-U3 必红（证明这条结构性守卫真咬得住，不是摆设）。
      const noHostPrefixExemption = routePristine2.replace(
        '    if (/^@deepseek-ai\\//.test(pkg)) continue;',
        '    /* 变异：去掉宿主自带包的结构性豁免（只剩那份可能为空的名单） */',
      );
      results.push({
        name: '⑯-M2 t18-F1：去掉「归属 @deepseek-ai/* ⇒ 豁免」的结构性判断'
          + '（排除名单为空时 30 个真宿主工具被误剪）',
        applied: noHostPrefixExemption !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, noHostPrefixExemption, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      // ★★★ 2026-12-14（t10，F4）：两个实例共用一个 dataDir 时的「不互相覆盖」。
      //   ③ 总覆盖（连**别的 pid** 还新鲜的那份也盖掉）⇒ 每次 GET 都写盘 ⇒ ⑯-S3 必红。
      const alwaysOverwrite = routePristine2.replace(
        '        if (isForeignInstanceAlive(foreignId, { probe: options.isForeignInstanceAlive, ageMs, maxAgeMs: SNAPSHOT_MAX_AGE_MS })) {',
        '        if (false) { // 变异：总覆盖',
      );
      results.push({
        name: '⑯-M2 t10-F4：总覆盖别的进程那份快照（两个实例共用 dataDir ⇒ 每次 GET 都写盘）',
        applied: alwaysOverwrite !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, alwaysOverwrite, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      //   ④ 永不接手（**别的 pid** 那份早就过期了也不接）⇒ 那份文件永远轮不到本实例写 ⇒ ⑯-S5 必红。
      const neverTakeOver = routePristine2.replace(
        '        if (isForeignInstanceAlive(foreignId, { probe: options.isForeignInstanceAlive, ageMs, maxAgeMs: SNAPSHOT_MAX_AGE_MS })) {',
        '        if (true) { // 变异：永不接手',
      );
      results.push({
        name: '⑯-M2 t10-F4b：别的进程那份 foreign 快照过期了也不接手（永远轮不到本实例写）',
        applied: neverTakeOver !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, neverTakeOver, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      // ★★★ 2026-12-14（t21，复核 t15-F2）：把「同 pid ⇒ 可接手」改回**比启动时刻** ⇒
      //   同 pid 的上一实例（启动时刻与本模块相同、只差序号）被判「还活着」⇒ 新实例不敢接手
      //   ⇒ ⑯-S6 必红。★ 这是「改回去就红」的锁定：它是**决定**（同进程读的是同一份工具表），
      //   不是 bug —— 别按「两个实例不该互相覆盖」的直觉改回来。
      //   ★ 锚点带上后面三行（老口径那句注释）⇒ 只命中「同一个 pid」那个分支的 return，
      //     不会误改 `if (ageMs === null) return false;`。
      const samePidBranch = '      return false;\n    }\n  }\n'
        + '  // 别的进程（或形状看不出来）⇒ 按年龄判：新鲜的当它还活着，过期的当它没了。';
      const startupCompareBack = routePristine2.replace(
        samePidBranch,
        '      return raw.slice(at + 1, raw.indexOf(\'#\') > 0 ? raw.indexOf(\'#\') : raw.length) === PLUGIN_MODULE_LOADED_AT; // 变异：改回「比启动时刻」\n    }\n  }\n'
          + '  // 别的进程（或形状看不出来）⇒ 按年龄判：新鲜的当它还活着，过期的当它没了。',
      );
      results.push({
        name: '⑯-M2 t21-F2：把「同 pid ⇒ 可接手」改回**比启动时刻**（同 pid 的上一实例又变成「还活着」）',
        applied: routePristine2.split(samePidBranch).length - 1 === 1 && startupCompareBack !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, startupCompareBack, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
      // ★★★ 同一单的另一头：把剪枝判据放宽成「**扫不动**（unknown）也剪」⇒
      //   真工具被误杀 ⇒ ⑲.6b 必红。
      const overPruneMutated = routePristine2.replace(
        "    if (verdicts[pkg] === 'absent') out.add(tool);",
        "    if (verdicts[pkg] === 'absent' || verdicts[pkg] === 'unknown') out.add(tool); // 变异：剪太狠",
      );
      results.push({
        name: '⑯-M2 t6-F1b：幽灵剪枝剪太狠（连「扫不动」的真工具也剪了）',
        applied: overPruneMutated !== routePristine2,
        run: () => { fs.writeFileSync(routeFile2, overPruneMutated, 'utf8'); const r = runCopy(); fs.writeFileSync(routeFile2, routePristine2, 'utf8'); return r; },
      });
    }

    let bad = 0;
    console.log('');
    console.log('== 变异自测：把「名单只有一份 / 保存时剔除陈旧名 / 优先级 / 复核 findings」改坏，看守卫会不会当场变红 ==');
    for (const item of results) {
      if (!item.applied) {
        console.log(`  [不过] ${item.name} —— 变异点没找到或命中不唯一（实现变了？先修变异脚本）`);
        bad += 1;
        continue;
      }
      const r = item.run();
      const output = (r.stdout || '') + (r.stderr || '');
      const red = r.status !== 0 && /FAIL/.test(output);
      console.log(`  [${red ? '过' : '不过'}] ${item.name} —— 守卫退出码 ${r.status}`);
      if (!red) bad += 1;
    }
    fs.writeFileSync(routeFile, pristine, 'utf8');
    console.log('');
    if (bad === 0) {
      console.log(`变异自测：${results.length} 处改坏全部被抓住（每一处都当场变红）。`);
      process.exitCode = 0;
    } else {
      console.log(`变异自测：${bad}/${results.length} 处改坏没被抓住 —— 守卫漏了。`);
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/* ═══════════════ ⑮ t35：保存不被「陈旧工具名」卡住（**原样保存 + 只提示**） ══ */

console.log('');
console.log('⑮ t35：配置里混着当前不在宿主工具表里的名字 ⇒ 保存必须成功、**一条不少**、只提示');

// ★ 2026-12-13（t27 真机事故 → **用户裁决**）：
//   配置里攒下 151 条 hiddenTools，其中一大批是「这轮没加载」的名字
//   （create_worktree、cua_driver_native__* …）。
//   以前那道闸把整份保存**卡死**（400 unknown-tool）⇒ 用户在设置页存不进去；
//   中间试过「剔除」⇒ **也不对**：那些名字代表**用户的隐藏偏好**，
//   删掉 ⇒ 以后那个插件再加载时偏好就丢了。
//   ⇒ 现在的口径：**原样写回 + 只提示**（当前不在表里的那几个报出来，已保留）。
const LIVE_TOOLS = Array.from({ length: 51 }, (_, i) => `live_tool_${i}`);
const NOT_IN_TABLE_TOOLS = Array.from({ length: 100 }, (_, i) => `not_in_table_tool_${i}`);
const MIXED_HIDDEN = [...LIVE_TOOLS, ...NOT_IN_TABLE_TOOLS];
const staleHost = makeHost({ toolNames: LIVE_TOOLS });
const staleRoute = registerSettingsRoute({
  ctx: staleHost.ctx,
  current: { hiddenTools: [] },
  packageName: 'dsh-tool-visibility',
  dataDir: FIXTURE_DIR,
});
const staleReq = makeReq({ method: 'POST', headers: { 'content-type': 'application/json' } });
const staleRes = makeRes();
staleRoute.handler(staleReq, staleRes);
staleReq.feed(JSON.stringify({ changes: { hiddenTools: MIXED_HIDDEN } }));
await tick();
await tick();
const staleBody = staleRes.json();

check('⑮.1 ★ 保存**成功**（200，不被这些名字卡住）',
  staleRes.statusCode === 200 && staleBody.ok === true,
  `${staleRes.statusCode} ${staleRes.body.slice(0, 200)}`);
check('⑮.2 ★★ 写进配置的 **151 条一条不少**（隐藏偏好不许被悄悄改掉）',
  staleHost.editCalls.length === 1
  && staleHost.editCalls[0].next.hiddenTools.length === MIXED_HIDDEN.length,
  `${staleHost.editCalls[0]?.next?.hiddenTools?.length} 条`);
check('⑮.3 ★★ 逐名 + 顺序**原样**（不只是个数对）',
  JSON.stringify(staleHost.editCalls[0]?.next?.hiddenTools) === JSON.stringify(MIXED_HIDDEN),
  JSON.stringify(staleHost.editCalls[0]?.next?.hiddenTools?.slice(0, 5)));
check('⑮.4 ★ 响应里提示了几个（当前不在宿主工具表里）',
  staleBody.notInHostTableCount === NOT_IN_TABLE_TOOLS.length,
  JSON.stringify(staleBody.notInHostTableCount));
check('⑮.5 ★ 响应里提示的是哪些（逐名完整）',
  Array.isArray(staleBody.notInHostTable)
  && staleBody.notInHostTable.length === NOT_IN_TABLE_TOOLS.length
  && NOT_IN_TABLE_TOOLS.every((name) => staleBody.notInHostTable.includes(name)),
  JSON.stringify(staleBody.notInHostTable?.slice(0, 3)));
check('⑮.6 ★ 提示名单也进了诊断（不许静默丢弃）',
  (() => {
    const diag = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'settings-route-diag.json'), 'utf8'));
    return diag.notInHostTableCount === NOT_IN_TABLE_TOOLS.length
      && Array.isArray(diag.notInHostTable)
      && NOT_IN_TABLE_TOOLS.every((name) => diag.notInHostTable.includes(name));
  })(),
  '诊断文件里没有提示名单');
check('⑮.7 ★★ 形状校验**没放松**：hiddenTools 不是字符串数组 ⇒ 明确报错',
  await (async () => {
    const shapeHost = makeHost({ toolNames: LIVE_TOOLS });
    const shapeRoute = registerSettingsRoute({
      ctx: shapeHost.ctx,
      current: { hiddenTools: [] },
      packageName: 'dsh-tool-visibility',
      dataDir: FIXTURE_DIR,
    });
    const req = makeReq({ method: 'POST', headers: { 'content-type': 'application/json' } });
    const res = makeRes();
    shapeRoute.handler(req, res);
    req.feed(JSON.stringify({ changes: { hiddenTools: [123] } }));
    await tick();
    await tick();
    return res.statusCode === 400 && res.json().error === 'bad-value'
      && shapeHost.editCalls.length === 0;
  })(),
  '含非字符串元素时没有 400');
check('⑮.8 ★ 读不到宿主工具表 ⇒ **不提示也不拦**（保存照常；核对只是提示的来源）',
  await (async () => {
    const blindHost = makeHost({ toolNames: null });
    // ★ 有工具表服务，但**读它会抛**（真机 0.3.x 的插件级 ctx：无作用域读注册表会抛
    //   TOOL_REGISTRY_UNAVAILABLE）。
    blindHost.ctx.tools = {
      getAll() { throw new Error('TOOL_REGISTRY_UNAVAILABLE'); },
      get() { throw new Error('TOOL_REGISTRY_UNAVAILABLE'); },
    };
    // ★ 运行时归属槽位也要**清掉**：它是核对名单的第三路来源（读得到就有名可核）。
    const savedOwnership = getRuntimeOwnership();
    setLiveRuntimeOwnership(null);
    const blindRoute = registerSettingsRoute({
      ctx: blindHost.ctx,
      current: { hiddenTools: [] },
      packageName: 'dsh-tool-visibility',
      dataDir: FIXTURE_DIR,
    });
    const req = makeReq({ method: 'POST', headers: { 'content-type': 'application/json' } });
    const res = makeRes();
    blindRoute.handler(req, res);
    req.feed(JSON.stringify({ changes: { hiddenTools: ['whatever'] } }));
    await tick();
    await tick();
    const body = res.json();
    const ok = res.statusCode === 200 && body.ok === true
      && body.notInHostTableCount === 0
      && blindHost.editCalls.length === 1;
    setLiveRuntimeOwnership(savedOwnership);   // ★ 还原（后面还有用例要用归属槽位）
    return ok;
  })(),
  '读不到工具表时没有照常保存');

/* ── 名单来源的自洽（2026-12-13，t39）──────────────────────────────────── */

console.log('');
console.log('⑮ 口径自洽：namesFrom 与 namesLive 必须说同一件事');
/*
 * ★ 这条修的是 t29 留下的**口径不自洽**：来源标签换成了 `live`，但 namesLive 的判据还认
 *   session / host-view ⇒ 真机出现 `namesFrom=["live"]` 却 `namesLive=false`（页面据此说
 *   「不是此刻的工具表」，与事实相反）。
 */
{
  const LIVE_SOURCES = new Set(['live', 'session', 'host-view']);
  const online = buildProvenance({ live: null, runtime: null, persisted: null, namesSource: 'live' });
  const offline = buildProvenance({ live: null, runtime: null, persisted: null, namesSource: 'unavailable' });
  const sameStory = (p) => p.namesFrom.some((n) => LIVE_SOURCES.has(n)) === p.namesLive;
  check(
    'namesFrom 与 namesLive 自洽（有「此刻」来源 ⇔ namesLive=true；unavailable ⇔ false）',
    sameStory(online) && sameStory(offline) && online.namesLive === true && offline.namesLive === false,
    `online: ${JSON.stringify(online.namesFrom)}/namesLive=${online.namesLive}；offline: ${JSON.stringify(offline.namesFrom)}/namesLive=${offline.namesLive}`,
  );
}

// ★★ 2026-12-13（t58 R54-6）：**结论行必须在 process.exit 之前打印** ——
//   以前它在 ⑯ 断言**之前** ⇒ 真败时屏幕上先出现「结论：PASS」，退出码却是 1（看错）。
//   现在：结论行挪到文件末尾（exit 之前），这里只留一个函数。
const printConclusion = () => {
  console.log('');
  console.log(failures === 0
    ? '结论：PASS（路由注册 + 重试 + configEditor 写盘 + 如实报错 + 实时归属表 + 落盘兜底 + 页面分组 + 统计 全都对）'
    : `结论：FAIL（${failures} 条断言没过）`);
};
/* ── ⑯ 保存即快照（t52，用户报障）───────────────────────────────────────────
 * 症状：保存成功（走宿主表单通道）→ 重开设置页仍是旧值；用户再点保存就把旧值写回磁盘。
 * 判据（可判定）：POST 之后，**不带 ?refresh=1** 的 GET 必须返回刚保存的那份名单。
 * 变异：删掉 GET 的快照分支（退回读启动缓存）⇒ ⑯.2 必红。
 */
console.log('');
console.log('⑯ 保存即快照：POST 之后 GET（不刷新）必须返回刚保存的值');

const snapProbe = ['snap_probe_tool'];
const snapPostReq = makeReq({ method: 'POST', headers: { 'content-type': 'application/json' } });
const snapPostRes = makeRes();
handler(snapPostReq, snapPostRes);
snapPostReq.feed(JSON.stringify({ changes: { hiddenTools: snapProbe } }));
await tick();
check('⑯.1 POST 返回 200', snapPostRes.statusCode === 200, snapPostRes.body);

const snapGetReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings' });
const snapGetRes = makeRes();
handler(snapGetReq, snapGetRes);
await tick();
const snapBody = snapGetRes.json();
// ★ R54-3：这条**只**证明「刚保存的值读得到」（那条 POST 已经把路由内存更新了 ⇒
//   删掉整支快照分支它也 PASS）⇒ 名字改成它真正证明的事；
//   「走的是快照」这件事由 ⑯.9 的 fromSnapshot 断言负责。
check('⑯.2 GET（不刷新）读得到**刚保存的**名单（不是启动那一刻的旧值）',
  Array.isArray(snapBody?.value?.hiddenTools)
  && snapBody.value.hiddenTools.includes('snap_probe_tool'),
  JSON.stringify(snapBody?.value?.hiddenTools));
check('⑯.3 快照是单文件、落在夹具目录里（下次打开直接读它）',
  fs.existsSync(path.join(FIXTURE_DIR, 'settings-snapshot.json')),
  path.join(FIXTURE_DIR, 'settings-snapshot.json'));

// ⑯.4 ★ 真 bug 的那条路：**宿主表单通道保存成功后，必须刷新一次插件路由**。
//   以前表单 set() 成功就直接 return ⇒ 没人更新路由那份数据 ⇒ 页面重开读到旧值，
//   用户再点保存就把旧值写回磁盘（偏好被真的吃掉）。
//   ★★ t58 R54-2：刷新**改调 GET ?refresh=1**（不再 POST）⇒ 一次保存只写盘一次。
//   ★★ 2026-12-14（t5）：这份夹具的**选择改成非空**（一份真的收起名单）——
//     原来传的是空选择 ⇒ 「算出来的那份」也是空 ⇒ ⑯.4e 拿空数组比空数组
//     ⇒ 「把名单换成空数组」那处变异**看不出来**（守卫是软的）。
//     ⇒ 现在期望值非空 ⇒ 那处变异必红。
const FORM_SELECTION = { hiddenTools: ['form_hidden_tool'] };
const formCalls = [];
const formSets = [];
const formCtx = {
  configForms: {
    get: () => ({
      set: async (field, value) => {
        formSets.push({ field, value });
        return true;
      },
    }),
  },
};
const formFetch = async (url, init) => {
  formCalls.push({ url, init });
  return { status: 200, json: async () => ({ ok: true, value: { hiddenTools: [] } }) };
};
// ★ t61：这一组走 **view 线**（宿主 0.2.2）—— 表单不落盘 ⇒ 必须补一次 POST。
const formSave = await saveResidentConfig(formCtx, FORM_SELECTION, { fetch: formFetch, hostLine: 'view' });
check('⑯.4 表单通道保存成功后**还要刷新一次插件路由**（否则重开读到旧值）',
  formSave.ok === true && formSave.channel === 'config-form' && formCalls.length >= 1,
  `channel=${formSave.channel} 路由调用=${formCalls.length}`);
// ★★★ 2026-12-14（t61，真机抓到的回归）：一次保存 = **先 POST 落盘，再 GET 刷快照**。
//   ★ 为什么改回带 POST：t58 的 R54-2 假设「表单自己会落盘」，而实测在
//     宿主 **0.2.2-rc.2** 上表单 `set()` 回 true 却**一个字都没写进** profile
//     （`grep -c hiddenTools` = 0）⇒ 用户取消的勾选在重启后彻底丢失。
//   ⇒ 表单是**快速应用**（0.3.x 上不重启插件），路由 POST 才是**落盘证据**。
check('⑯.4c ★★★ 一次保存 = 先 POST 落盘（带配置值）+ 再 GET 刷快照',
  formCalls.length === 2
  && String(formCalls[0]?.url || '').includes('/dsh-tool-visibility/settings')
  && String(formCalls[0]?.init?.method || '').toUpperCase() === 'POST'
  && String(formCalls[1]?.url || '').includes('refresh=1')
  && (formCalls[1]?.init?.method || 'GET').toUpperCase() === 'GET'
  && !formCalls[1]?.init?.body,
  `第1个=${formCalls[0]?.init?.method} 第2个=${formCalls[1]?.init?.method} 次数=${formCalls.length}`);
// ★★ t59 契约③②那条字面要求现在重新成立：钉住 POST body 里带的名单。
{
  const postBody = (() => {
    try {
      return JSON.parse(String(formCalls[0]?.init?.body || '{}'));
    } catch {
      return null;
    }
  })();
  const expectedForPost = selectionToConfig(FORM_SELECTION).hiddenTools;
  check('⑯.4f ★★★ POST body 的 changes.hiddenTools 就是这次要存的那份名单（M-K 类必红）',
    Boolean(postBody)
    && Array.isArray(postBody.changes?.hiddenTools)
    && JSON.stringify(postBody.changes.hiddenTools) === JSON.stringify(expectedForPost),
    JSON.stringify({ bodyKeys: Object.keys(postBody?.changes || {}), match: JSON.stringify(postBody?.changes?.hiddenTools) === JSON.stringify(expectedForPost) }));
}
check('⑯.4d ★★ 表单**写进去的值**是对的（钉住值，不是「调过就行」）',
  formSets.length === 1
  && formSets[0].field === 'hiddenTools'
  && Array.isArray(formSets[0].value),
  JSON.stringify(formSets));
// ★★ t59（契约「⑯.4 必须钉住请求带的值，让它能抓住 M-K 这类改动」）：
//   上面那条只钉了「是个数组」。这里钉**逐名相同** —— 写进去的必须就是
//   这次选择**算出来的那份收起名单**（把名单换成别的、换成空数组、或只留一部分 ⇒ 必红）。
{
  const expectedHidden = selectionToConfig(FORM_SELECTION).hiddenTools;
  const actualHidden = formSets[0]?.value;
  check('⑯.4e ★★★ 写进去的名单与「这次选择算出来的那份」**逐名相同**（M-K 类改动必红）',
    Array.isArray(actualHidden)
    && JSON.stringify(actualHidden) === JSON.stringify(expectedHidden),
    JSON.stringify({ expected: expectedHidden?.length, actual: actualHidden?.length, same: JSON.stringify(actualHidden) === JSON.stringify(expectedHidden) }));
}

/* ── ⑯.5~⑯.9 优先级 + 首屏（t52，用户报障）─────────────────────────────────
 * 症状二：用户把工具取消勾选并保存 ⇒ 重开设置页又变回勾上。
 * 判据：① **已保存名单优先**（默认「新出现=常驻」也不许覆盖它）；
 *       ② **只有第一次出现的工具**才由「新出现默认」决定；
 *       ③ 页面算出来的收起名单与判定层**逐名相同**（同一份实现）；
 *       ④ 路由载荷带着「以前见过」的历史（页面才判得出「新出现」）；
 *       ⑤ 首屏不刷新也立刻回一份带工具名单的载荷（不必等实时扫描）。
 * 变异：把优先级改回「新出现默认覆盖已保存」⇒ ⑯.5 必红（见 harness 里的 ⑯-M）。
 */
console.log('');
console.log('⑯.5~⑯.9 优先级（已保存名单优先）+ 首屏（快照秒回）');

const PRIORITY_TOOLS = ['saved_hidden_tool', 'known_resident_tool', 'fresh_tool'];
const PRIORITY_SEEN = ['saved_hidden_tool', 'known_resident_tool'];
const PRIORITY_RUNTIME = {
  degraded: false,
  namesSource: 'live',
  tools: {},
  hostPackageTools: {},
  hostToolNames: PRIORITY_TOOLS,
  verdicts: {},
  knownToolNames: PRIORITY_SEEN,
  previousToolNames: PRIORITY_SEEN,
  renamedTools: {},
  ambiguousTools: [],
};
// 浏览器半侧的槽位（页面与判定层读的是**同一个**模块级槽位）。
setLiveRuntimeOwnership(PRIORITY_RUNTIME);
const prioCtx = { toolNames: PRIORITY_TOOLS };

const savedFirst = selectionFromConfig(
  { hiddenTools: ['saved_hidden_tool'], defaultNewToolResident: true },
  prioCtx,
);
check('⑯.5 ★★ 已保存名单优先：默认「新出现=常驻」也不许把已保存的收起项放出来',
  savedFirst.hiddenTools.includes('saved_hidden_tool'),
  JSON.stringify(savedFirst.hiddenTools));

const defaultOff = selectionFromConfig(
  { hiddenTools: ['saved_hidden_tool'], defaultNewToolResident: false },
  prioCtx,
);
check('⑯.6 ★★ 新出现的工具才用默认策略：只有 fresh 那个按开关收起，以前见过的照旧',
  defaultOff.hiddenTools.includes('fresh_tool')
  && !defaultOff.hiddenTools.includes('known_resident_tool')
  && defaultOff.hiddenTools.includes('saved_hidden_tool'),
  JSON.stringify(defaultOff.hiddenTools));

const judged = resolveResidentSelection(
  { hiddenTools: ['saved_hidden_tool'], defaultNewToolResident: false },
  prioCtx,
);
check('⑯.7 ★★ 页面与判定层是同一份实现（收起名单逐名相同）',
  JSON.stringify([...defaultOff.hiddenTools].sort()) === JSON.stringify([...judged.hiddenTools].sort()),
  `页面=${JSON.stringify([...defaultOff.hiddenTools].sort())}；判定层=${JSON.stringify([...judged.hiddenTools].sort())}`);

const pickedHistory = pickOwnership(PRIORITY_RUNTIME);
check('⑯.8 ★ 路由载荷带着「以前见过」的历史（页面才判得出「新出现」）',
  Array.isArray(pickedHistory.knownToolNames)
  && pickedHistory.knownToolNames.includes('known_resident_tool')
  && Array.isArray(pickedHistory.previousToolNames)
  && pickedHistory.previousToolNames.includes('known_resident_tool')
  && pickedHistory.renamedTools && typeof pickedHistory.renamedTools === 'object'
  && Array.isArray(pickedHistory.ambiguousTools),
  JSON.stringify({
    known: pickedHistory.knownToolNames,
    prev: pickedHistory.previousToolNames,
  }));

// ★ 自带一条路由（不依赖主路由那份槽位）：别的实例写快照会把旧槽位挤掉
//   （快照只保留最近几份实例）⇒ 主路由那份可能已经不在了。
const firstPaintRoute = registerSettingsRoute({
  ctx: makeHost({ toolNames: LIVE_TOOLS }).ctx,
  current: {},
  packageName: 'dsh-tool-visibility',
  dataDir: FIXTURE_DIR,
  instanceId: TEST_INSTANCE(1),
  getOwnership: () => FAKE_LIVE,
});
// 先现场重建一次（写快照）⇒ 紧接着的普通 GET 才是「快照秒回」这一路。
const fpSeedReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings?refresh=1' });
const fpSeedRes = makeRes();
firstPaintRoute.handler(fpSeedReq, fpSeedRes);
await tick();
const firstPaintReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings' });
const firstPaintRes = makeRes();
firstPaintRoute.handler(firstPaintReq, firstPaintRes);
await tick();
const firstPaint = firstPaintRes.json();
check('⑯.9 ★ 首屏不空白：不刷新也立刻回一份带工具名单的载荷（页面不必等实时扫描）',
  firstPaint.ok === true
  && firstPaint.fromSnapshot === true
  && Array.isArray(firstPaint.ownership?.hostToolNames)
  && firstPaint.ownership.hostToolNames.length > 0,
  JSON.stringify({
    fromSnapshot: firstPaint.fromSnapshot,
    tools: firstPaint.ownership?.hostToolNames?.length,
  }));

// ⑯.10 ★★★ **真 bug 的根因**：路由回的配置必须是**宿主此刻生效**那份，
//   不是插件装载那一刻的那份（`current`）。
//   以前回 `cached`（= 装载那一刻）⇒ 保存走宿主表单通道（不经这条路由）时
//   它永远停在旧值 ⇒ 用户取消勾选保存后，重开设置页又变回勾上（偏好被真的吃掉）。
const liveCfgHost = makeHost({ toolNames: LIVE_TOOLS });
liveCfgHost.ctx.config = {
  // ★ volatile 叶子在宿主那边是**盒子**（`{ get() }`），不是值本身（task-56）。
  hiddenTools: { get: () => ['live_config_tool'] },
  defaultNewToolResident: { get: () => false },
};
const liveCfgRoute = registerSettingsRoute({
  ctx: liveCfgHost.ctx,
  // ← 装载那一刻那份（旧的）：页面**不许**回它。
  current: { hiddenTools: ['startup_tool'], defaultNewToolResident: true },
  packageName: 'dsh-tool-visibility',
  dataDir: FIXTURE_DIR,
});
const liveCfgReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings?refresh=1' });
const liveCfgRes = makeRes();
liveCfgRoute.handler(liveCfgReq, liveCfgRes);
await tick();
const liveCfgBody = liveCfgRes.json();
check('⑯.12 ★★★ 路由回的是**宿主此刻生效**那份配置（不是装载那一刻的）',
  Array.isArray(liveCfgBody?.value?.hiddenTools)
  && liveCfgBody.value.hiddenTools.includes('live_config_tool')
  && !liveCfgBody.value.hiddenTools.includes('startup_tool'),
  JSON.stringify(liveCfgBody?.value?.hiddenTools));
check('⑯.12b ★ 「新出现的工具默认」那个开关也读**活值**（不是装载时那份）',
  liveCfgBody?.value?.defaultNewToolResident === false,
  JSON.stringify(liveCfgBody?.value?.defaultNewToolResident));

// ⑯.11 载荷里的 ownership 带着历史四件（页面判「新出现」的那份）。
check('⑯.11 ★ 载荷里的 ownership 带着历史四件（页面判「新出现」的那份）',
  Array.isArray(liveCfgBody?.ownership?.knownToolNames)
  && liveCfgBody.ownership.knownToolNames.includes('known_resident_tool')
  && Array.isArray(liveCfgBody?.ownership?.previousToolNames)
  && Array.isArray(liveCfgBody?.ownership?.ambiguousTools)
  && liveCfgBody.ownership.renamedTools
  && typeof liveCfgBody.ownership.renamedTools === 'object',
  JSON.stringify({
    known: liveCfgBody?.ownership?.knownToolNames,
    prev: liveCfgBody?.ownership?.previousToolNames,
  }));

/* ── ⑯.4b / ⑯.10~⑯.16 复核 findings（t58 F1~F7）───────────────────────────
 * 复核人用探针实测到的六条（本轮必修）：
 *   F1（high）开关那条保存路径**没有**再走一次插件路由 ⇒ 快照里开关还是旧值。
 *   F2（high）表单成功 + 路由失败被吞掉 ⇒ 仍报 ok:true（界面显示「已保存」）。
 *   F3（medium）上面两条没有断言 ⇒ 以后不会红。
 *   F4（blocker）快照分支返回的是**路由内存里的旧值**，不是宿主权威那份。
 *   F5（high）快照**不按实例隔离** ⇒ 实例 B 拿到实例 A 的工具表。
 *   F6（high）新鲜度**冻结在写入时刻** ⇒ 一小时后的快照仍报 fresh。
 *   F7（blocker）**没有明确 dataDir 时也写盘** ⇒ 假读数落进生产目录。
 */
console.log('');
console.log('⑯.4b / ⑯.10~⑯.16 复核 findings（F1~F7）');

// ── ⑯.4b：开关那条保存路径**也要**刷新一次插件路由（F1） ──────────────────
const switchCalls = [];
const switchSets = [];
const switchCtx = {
  configForms: {
    get: () => ({
      set: async (field, value) => {
        switchSets.push({ field, value });
        return true;
      },
    }),
  },
};
const switchFetch = async (url, init) => {
  switchCalls.push({ url, init });
  return { status: 200, json: async () => ({ ok: true, value: { defaultNewToolResident: false } }) };
};
const switchSave = await saveNewToolResident(switchCtx, false, { fetch: switchFetch, hostLine: 'view' });
check('⑯.4b ★★ 开关那条保存路径**也要**刷新一次插件路由（否则重开看到旧开关）',
  switchSave.ok === true && switchSave.channel === 'config-form' && switchCalls.length >= 1,
  `channel=${switchSave.channel} 路由调用=${switchCalls.length}`);
// ★★ R54-3：钉住**写进去的值**（开关那个键 + 那个值）。
check('⑯.4b2 ★★ 表单写进去的是**开关那个键 + 那个值**（不是别的东西）',
  switchSets.length === 1
  && switchSets[0].field === 'defaultNewToolResident'
  && switchSets[0].value === false,
  JSON.stringify(switchSets));

// ── ⑯.10：表单接受 + 路由抛错 ⇒ **不许**报完全成功（F2） ────────────────────
const failCalls = [];
const failCtx = { configForms: { get: () => ({ set: async () => true }) } };
const failFetch = async (url, init) => {
  failCalls.push({ url, init });
  throw new Error('route down');
};
const failSave = await saveResidentConfig(failCtx, { packages: [], tools: [] }, { fetch: failFetch, hostLine: 'view' });
check('⑯.10 ★★ 表单接受但路由失败 ⇒ **不许**报完全成功（要如实报部分成功）',
  failSave.ok !== true && failSave.partial === true,
  JSON.stringify(failSave));
const failSwitch = await saveNewToolResident(failCtx, false, { fetch: failFetch, hostLine: 'view' });
check('⑯.10b ★★ 开关那条路径也一样（表单写了、路由没刷新 ⇒ 部分成功）',
  failSwitch.ok !== true && failSwitch.partial === true,
  JSON.stringify(failSwitch));

/* ── ⑯.21 表单成功 ≠ 落盘成功（t61，真机抓到的 web 回归）────────────────────
 * 症状（宿主 0.2.2-rc.2 实测）：取消勾选 → 保存 → 界面说存住了；整页重载后
 *   路由 GET 仍回 hidden=1，**但复选框全勾上、隐藏 0** —— 页面与配置自相矛盾。
 * 根因：表单 `set()` 回 true 却**没写进** profile 持久配置（`grep -c hiddenTools` = 0），
 *   而 t58 的 R54-2 把「表单后再 POST 一次」去掉了 ⇒ 落盘那条路被亲手拆掉。
 * 判据：① 表单成功后**一定**发一次带值的 POST（落盘兜底可观测）；
 *       ② 那次 POST 失败 ⇒ **不许**报完全成功（reason 要点名「没写进持久配置」）；
 *       ③ 两条路径都一样。
 */
console.log('');
console.log('⑯.21 表单成功 ≠ 落盘成功（必须再走一次 POST 才算存住）');

// ① 兜底写**确实发生**且带对了值。
const persistCalls = [];
const persistSets = [];
const persistCtx = {
  configForms: {
    get: () => ({
      set: async (field, value) => { persistSets.push({ field, value }); return true; },
    }),
  },
};
const persistFetch = async (url, init) => {
  persistCalls.push({ url, init });
  return { status: 200, json: async () => ({ ok: true, value: { hiddenTools: [] } }) };
};
const persistSave = await saveResidentConfig(persistCtx, { packages: [], tools: [] }, { fetch: persistFetch, hostLine: 'view' });
const persistPost = persistCalls.find((c) => String(c?.init?.method || '').toUpperCase() === 'POST');
const persistPostBody = (() => {
  try {
    return JSON.parse(String(persistPost?.init?.body || '{}'));
  } catch {
    return null;
  }
})();
check('⑯.21a ★★★ 表单成功后**一定**再走一次路由 POST（落盘兜底可观测）',
  persistSave.ok === true && Boolean(persistPost),
  JSON.stringify({ ok: persistSave.ok, methods: persistCalls.map((c) => c?.init?.method || 'GET') }));
check('⑯.21b ★★★ 那次 POST 带的就是用户要存的那份名单（不是空 body）',
  Boolean(persistPostBody)
  && JSON.stringify(persistPostBody.changes?.hiddenTools) === JSON.stringify(persistSets[0]?.value),
  JSON.stringify({ body: persistPostBody?.changes?.hiddenTools?.length, form: persistSets[0]?.value?.length }));

// ② 落盘失败 ⇒ 不许报完全成功（reason 要说清「没写进持久配置」）。
const notPersistedSave = await saveResidentConfig(persistCtx, { packages: [], tools: [] }, {
  hostLine: 'view',
  fetch: async (url, init) => {
    if (String(init?.method || '').toUpperCase() === 'POST') {
      return { status: 500, json: async () => ({ ok: false, error: 'no-config-editor', detail: '宿主没有提供 configEditor（无法保存配置）' }) };
    }
    return { status: 200, json: async () => ({ ok: true }) };
  },
});
check('⑯.21c ★★★ 表单成功但**没落盘** ⇒ 不许报完全成功（要报部分成功）',
  notPersistedSave.ok !== true && notPersistedSave.partial === true,
  JSON.stringify(notPersistedSave));
check('⑯.21d ★★★ 而且 reason 要点名「没写进持久配置」（不能只说「刷新失败」）',
  /没写进持久配置/.test(String(notPersistedSave.reason || '')),
  String(notPersistedSave.reason || ''));
// ③ 开关那条路径同样。
const notPersistedSwitch = await saveNewToolResident(persistCtx, false, {
  hostLine: 'view',
  fetch: async (url, init) => {
    if (String(init?.method || '').toUpperCase() === 'POST') {
      return { status: 500, json: async () => ({ ok: false, error: 'no-config-editor', detail: '宿主没有提供 configEditor（无法保存配置）' }) };
    }
    return { status: 200, json: async () => ({ ok: true }) };
  },
});
check('⑯.21e ★★★ 开关那条路径也一样（没落盘 ⇒ 部分成功 + 点名持久配置）',
  notPersistedSwitch.ok !== true
  && notPersistedSwitch.partial === true
  && /没写进持久配置/.test(String(notPersistedSwitch.reason || '')),
  JSON.stringify(notPersistedSwitch));

// ⑯.21f ★★★ registry 线（0.3.x）**不许回退**：表单自己会落盘 ⇒ 只刷快照，不补 POST。
//   （真机实测：0.3.x 上表单写完之后 profile 的 patch 里就有那个键。）
{
  const regCalls = [];
  const regSave = await saveResidentConfig(persistCtx, { packages: [], tools: [] }, {
    hostLine: 'registry',
    fetch: async (url, init) => {
      regCalls.push({ url, init });
      return { status: 200, json: async () => ({ ok: true }) };
    },
  });
  check('⑯.21f ★★★ registry 线只刷快照、**不补 POST**（桌面保持一次写盘、免重启）',
    regSave.ok === true
    && regCalls.length === 1
    && (regCalls[0]?.init?.method || 'GET').toUpperCase() === 'GET'
    && String(regCalls[0]?.url || '').includes('refresh=1'),
    JSON.stringify({ ok: regSave.ok, methods: regCalls.map((c) => c?.init?.method || 'GET') }));
}

// ── ⑯.13：快照分支返回**宿主权威**那份配置（F4 blocker） ────────────────────
const F4_HOST_VALUE = 'host_new_value';
const F4_STARTUP_VALUE = 'startup_old_value';
const f4Host = makeHost({ toolNames: LIVE_TOOLS });
// ★ cordis 把插件的**原始配置**挂在 fiber 上（volatile 叶子是 { get() } 盒子）。
f4Host.ctx.fiber.config = {
  hiddenTools: { get: () => [F4_HOST_VALUE] },
  defaultNewToolResident: { get: () => false },
};
const f4Route = registerSettingsRoute({
  ctx: f4Host.ctx,
  // ← 装载那一刻那份（旧的）：页面**不许**回它。
  current: { hiddenTools: [F4_STARTUP_VALUE], defaultNewToolResident: true },
  packageName: 'dsh-tool-visibility',
  dataDir: FIXTURE_DIR,
  getOwnership: () => FAKE_LIVE,
});
const f4SeedReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings?refresh=1' });
const f4SeedRes = makeRes();
f4Route.handler(f4SeedReq, f4SeedRes);
await tick();
const f4Req = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings' });
const f4Res = makeRes();
f4Route.handler(f4Req, f4Res);
await tick();
const f4Body = f4Res.json();
check('⑯.13 ★★★ 快照分支返回的是**宿主权威**那份配置（不是路由内存里的旧值）',
  f4Body.fromSnapshot === true
  && Array.isArray(f4Body.value?.hiddenTools)
  && f4Body.value.hiddenTools.includes(F4_HOST_VALUE)
  && !f4Body.value.hiddenTools.includes(F4_STARTUP_VALUE),
  JSON.stringify({ fromSnapshot: f4Body.fromSnapshot, value: f4Body.value?.hiddenTools }));
check('⑯.13b ★★ 保存后**写盘的不是旧值**（快照里不留配置值 ⇒ 不可能写旧值）',
  (() => {
    try {
      const raw = fs.readFileSync(path.join(FIXTURE_DIR, 'settings-snapshot.json'), 'utf8');
      return !raw.includes(F4_STARTUP_VALUE);
    } catch {
      return false;
    }
  })(),
  '快照文件里出现了旧值');

// ── ⑯.14：快照**按实例隔离**（F5 high） ─────────────────────────────────────
// ★ 真实形状（pid@启动时刻#序号）—— 快照的「那个实例还在不在」判据要靠它（t10 F4）。
const INSTANCE_A = TEST_INSTANCE(11);
const INSTANCE_B = TEST_INSTANCE(12);
const ownA = { ...FAKE_LIVE, hostToolNames: ['a_only_tool'] };
const ownB = { ...FAKE_LIVE, hostToolNames: ['b_only_tool'] };
const routeA = registerSettingsRoute({
  // ★ 名单来自**宿主的工具视图**（不是 getOwnership）⇒ 两个实例给不同的工具表。
  ctx: makeHost({ toolNames: ['a_only_tool'] }).ctx,
  current: {},
  packageName: 'dsh-tool-visibility',
  dataDir: FIXTURE_DIR,
  instanceId: INSTANCE_A,
  getOwnership: () => ownA,
});
const aSeedReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings?refresh=1' });
const aSeedRes = makeRes();
routeA.handler(aSeedReq, aSeedRes);
await tick();
const routeB = registerSettingsRoute({
  ctx: makeHost({ toolNames: ['b_only_tool'] }).ctx,
  current: {},
  packageName: 'dsh-tool-visibility',
  dataDir: FIXTURE_DIR,
  instanceId: INSTANCE_B,
  getOwnership: () => ownB,
});
const bReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings' });
const bRes = makeRes();
routeB.handler(bReq, bRes);
await tick();
const bBody = bRes.json();
check('⑯.14 ★★ 快照**按实例隔离**：实例 B 不许拿到实例 A 的工具表',
  bBody.fromSnapshot !== true
  && !(bBody.ownership?.hostToolNames || []).includes('a_only_tool')
  && (bBody.ownership?.hostToolNames || []).includes('b_only_tool'),
  JSON.stringify({ fromSnapshot: bBody.fromSnapshot, names: bBody.ownership?.hostToolNames }));

// ── ⑯.15：新鲜度**读时重算**（F6 high） ─────────────────────────────────────
const snapshotPath = path.join(FIXTURE_DIR, 'settings-snapshot.json');
{
  const snapBody = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  // ★ 2026-12-14（t6）：快照**只有一份**（不再按实例分槽）⇒
  //   实例 id 在快照**自己身上**（body.instanceId），不再有一层「槽位」。
  const key = typeof snapBody.instanceId === 'string' ? snapBody.instanceId : null;
  if (key) {
    snapBody.at = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    fs.writeFileSync(snapshotPath, JSON.stringify(snapBody), 'utf8');
    const freshReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings' });
    const freshRes = makeRes();
    const freshRoute = registerSettingsRoute({
      ctx: makeHost({ toolNames: LIVE_TOOLS }).ctx,
      current: {},
      packageName: 'dsh-tool-visibility',
      dataDir: FIXTURE_DIR,
      instanceId: key,
      getOwnership: () => ownA,
    });
    freshRoute.handler(freshReq, freshRes);
    await tick();
    const freshBody = freshRes.json();
    check('⑯.15 ★★ 新鲜度**读时重算**（一小时前的快照 ⇒ 不新鲜）',
      freshBody.snapshotFresh === false
      && typeof freshBody.snapshotAgeMs === 'number'
      && freshBody.snapshotAgeMs >= 60 * 60 * 1000 - 5000,
      JSON.stringify({ fresh: freshBody.snapshotFresh, age: freshBody.snapshotAgeMs }));
  } else {
    check('⑯.15 ★★ 新鲜度**读时重算**（一小时前的快照 ⇒ 不新鲜）', false, '快照里没有实例槽位');
  }
}

// ── ⑯.16：没有明确 dataDir ⇒ **一个字都不写**（F7 blocker） ──────────────────
{
  const homeBackup = process.env.DSH_HOME;
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-no-datadir-'));
  process.env.DSH_HOME = fakeHome;
  try {
    const prodDir = path.join(fakeHome, 'storages', 'dsh-tool-visibility');
    const noDirRoute = registerSettingsRoute({
      ctx: makeHost({ toolNames: LIVE_TOOLS }).ctx,
      current: {},
      packageName: 'dsh-tool-visibility',
      // ★ 故意**不给 dataDir** ⇒ 不得写任何盘。
      getOwnership: () => FAKE_LIVE,
    });
    const noDirReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings?refresh=1' });
    const noDirRes = makeRes();
    noDirRoute.handler(noDirReq, noDirRes);
    await tick();
    check('⑯.16 ★★★ 没有明确 dataDir ⇒ **一个字都不写**（连默认目录都不许碰）',
      !fs.existsSync(path.join(prodDir, 'settings-snapshot.json'))
      && resolveSnapshotDir(noDirRoute.ctx, {}) === null,
      `生产目录里出现了快照文件：${fs.existsSync(path.join(prodDir, 'settings-snapshot.json'))}`);
  } finally {
    if (homeBackup === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = homeBackup;
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
}

// ── ⑯.17（R54-4）：快照里**不许存配置值** ──────────────────────────────────
//   以前快照存着 hiddenTools/defaultNewToolResident，还要靠 valueKey 比对
//   「它是不是此刻生效的那份」⇒ 两道守卫都可能被拆掉而不红。
//   ⇒ 现在**快照里根本没有配置值**（配置一律现问宿主）⇒ 结构上不可能是旧值。
check('⑯.17 ★★★ 快照里**没有配置值**（配置一律现问宿主 ⇒ 不可能是旧值）',
  (() => {
    try {
      const raw = fs.readFileSync(path.join(FIXTURE_DIR, 'settings-snapshot.json'), 'utf8');
      const body = JSON.parse(raw);
      // ★ 2026-12-14（t6）：快照**只有一份** ⇒ 值就在快照**自己身上**。
      return !!body && typeof body === 'object'
        && body.value === undefined
        && body.ownership !== undefined;
    } catch {
      return false;
    }
  })(),
  '快照里还有 value 字段');

// ── ⑯.18（R54-5）：稳态**零写入**（内容没变就不重写快照） ──────────────────
{
  const snapPath = path.join(FIXTURE_DIR, 'settings-snapshot.json');
  const rawBefore = fs.existsSync(snapPath) ? fs.readFileSync(snapPath, 'utf8') : '';
  const steadyRoute = registerSettingsRoute({
    ctx: makeHost({ toolNames: LIVE_TOOLS }).ctx,
    current: {},
    packageName: 'dsh-tool-visibility',
    dataDir: FIXTURE_DIR,
    instanceId: TEST_INSTANCE(2),
    getOwnership: () => FAKE_LIVE,
  });
  // ① 先现场重建一次（写一份快照）。
  const steadySeedReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings?refresh=1' });
  const steadySeedRes = makeRes();
  steadyRoute.handler(steadySeedReq, steadySeedRes);
  await tick();
  const rawAfterSeed = fs.readFileSync(snapPath, 'utf8');
  // ② 再来一次**内容完全一样**的实时 GET ⇒ 快照文件一个字节都不许动。
  const steadyReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings?refresh=1' });
  const steadyRes = makeRes();
  steadyRoute.handler(steadyReq, steadyRes);
  await tick();
  const rawAfterSteady = fs.readFileSync(snapPath, 'utf8');
  check('⑯.18 ★★ 稳态**零写入**（内容没变 ⇒ 快照文件一个字节都不许动）',
    rawAfterSeed !== rawBefore && rawAfterSteady === rawAfterSeed,
    `写入前=${rawBefore.length} 字节，写入后=${rawAfterSeed.length} 字节，再来一次=${rawAfterSteady.length} 字节`);
}

// ── ⑯-S1~⑯-S4（2026-12-14，t6，用户拍板）：**快照只允许一份** ──────────────────
//   ① 文件里只有当前那一份（没有多槽、没有「保留最近 N 份」）；
//   ② **旧的多槽文件直接删掉**并重建成单份；
//   ③ 混入**别的实例**的数据 ⇒ 丢弃（不参与渲染）且被覆盖成本实例那份；
//   ④ 静态：代码里没有多槽那套，且快照文件**只有一处**直接读（唯一入口）。
{
  // ── ⑯-S1：写出来的快照就是**单份** ──
  const singleBody = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  check('⑯-S1 ★★★ 快照文件里**只有一份**（没有多槽 instances；带写它那个实例的 id）',
    !!singleBody && typeof singleBody === 'object'
      && singleBody.instances === undefined
      && typeof singleBody.instanceId === 'string' && singleBody.instanceId !== ''
      && typeof singleBody.version === 'number',
    JSON.stringify({
      hasInstances: singleBody?.instances !== undefined,
      instanceId: singleBody?.instanceId,
      version: singleBody?.version,
    }),
    JSON.stringify({
      hasInstances: singleBody?.instances !== undefined,
      instanceId: singleBody?.instanceId,
      version: singleBody?.version,
    }),
  );

  // ── ⑯-S2：旧的**多槽**文件 ⇒ 删掉 + 重建成单份 ──
  const legacySnapshot = {
    version: 2,
    instances: {
      'legacy@2026-01-01T00:00:00.000Z#1': {
        configKey: '{}',
        ownership: { hostToolNames: ['legacy_slot_tool'], tools: {} },
        provenance: null,
        restrictableNames: [],
        unrestrictableNames: [],
        namesSource: 'live',
        at: new Date().toISOString(),
      },
    },
  };
  fs.writeFileSync(snapshotPath, JSON.stringify(legacySnapshot), 'utf8');
  const singleRoute = registerSettingsRoute({
    ctx: makeHost({ toolNames: LIVE_TOOLS }).ctx,
    current: {},
    packageName: 'dsh-tool-visibility',
    dataDir: FIXTURE_DIR,
    instanceId: TEST_INSTANCE(3),
    getOwnership: () => FAKE_LIVE,
  });
  // ★ 启动/加载时看到旧结构 ⇒ **直接删掉**（用户拍板：旧的删除，不留）。
  const deletedAtStartup = !fs.existsSync(snapshotPath);
  const singleReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings' });
  const singleRes = makeRes();
  singleRoute.handler(singleReq, singleRes);
  await tick();
  const rebuiltBody = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  const singleResponse = singleRes.json();
  check('⑯-S2 ★★★ 旧的**多槽**快照文件 ⇒ 启动时删掉，并重建成**单份**（旧槽的数据不参与渲染）',
    deletedAtStartup
      && rebuiltBody.instances === undefined
      && rebuiltBody.instanceId === TEST_INSTANCE(3)
      && singleResponse.fromSnapshot !== true
      && !(singleResponse.ownership?.hostToolNames || []).includes('legacy_slot_tool'),
    JSON.stringify({
      deletedAtStartup,
      hasInstances: rebuiltBody.instances !== undefined,
      instanceId: rebuiltBody.instanceId,
      fromSnapshot: singleResponse.fromSnapshot,
    }),
    JSON.stringify({
      deletedAtStartup,
      hasInstances: rebuiltBody.instances !== undefined,
      instanceId: rebuiltBody.instanceId,
      fromSnapshot: singleResponse.fromSnapshot,
    }),
  );

  // ── ⑯-S3：混入**别的实例**的数据 ⇒ 丢弃（不参与渲染）**且不覆盖它**
  //   ★★★ 2026-12-14（t10，F4）：两个实例共用同一个 dataDir 时（桌面 + 本机 dsh web），
  //     互相判 foreign ⇒ 谁写谁把它盖掉 ⇒ **每次 GET 都写盘**（稳态零写入被打破）。
  //   ⇒ **别的 pid** 且那份**还新鲜**（= 那个进程 presumed 还活着）⇒ **本实例不覆盖它**。
  //   ★ 同 pid 的上一实例**不**走这条（必须接手）—— 见 isForeignInstanceAlive 的注释与 ⑯-S6。
  const foreignSnapshot = {
    version: 3,
    instanceId: FOREIGN_PROCESS_INSTANCE(1),
    configKey: '{}',
    ownership: { hostToolNames: ['foreign_instance_tool'], tools: {} },
    provenance: null,
    restrictableNames: [],
    unrestrictableNames: [],
    namesSource: 'live',
    at: new Date().toISOString(),
  };
  fs.writeFileSync(snapshotPath, JSON.stringify(foreignSnapshot), 'utf8');
  const foreignRoute = registerSettingsRoute({
    ctx: makeHost({ toolNames: LIVE_TOOLS }).ctx,
    current: {},
    packageName: 'dsh-tool-visibility',
    dataDir: FIXTURE_DIR,
    instanceId: TEST_INSTANCE(4),
    getOwnership: () => FAKE_LIVE,
  });
  const foreignReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings' });
  const foreignRes = makeRes();
  foreignRoute.handler(foreignReq, foreignRes);
  await tick();
  const foreignBody = foreignRes.json();
  const keptForeignBody = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  check('⑯-S3 ★★★ 快照里混入**别的实例**的数据 ⇒ 丢弃（不参与渲染）**且不覆盖它**'
    + '（两个实例共用一个 dataDir 时不许互相盖：否则每次 GET 都写盘）',
    foreignBody.fromSnapshot !== true
      && !(foreignBody.ownership?.hostToolNames || []).includes('foreign_instance_tool')
      && keptForeignBody.instanceId === foreignSnapshot.instanceId
      && keptForeignBody.instances === undefined,
    JSON.stringify({
      fromSnapshot: foreignBody.fromSnapshot,
      names: foreignBody.ownership?.hostToolNames,
      instanceId: keptForeignBody.instanceId,
    }),
    JSON.stringify({
      fromSnapshot: foreignBody.fromSnapshot,
      names: foreignBody.ownership?.hostToolNames,
      instanceId: keptForeignBody.instanceId,
    }),
  );

  // ── ⑯-S5：**别的 pid** 写的那份 foreign 快照**过期**了 ⇒ 接管（那个进程 presumed 已退出） ──
  const staleForeignSnapshot = {
    version: 3,
    instanceId: FOREIGN_PROCESS_INSTANCE(2, new Date(Date.now() - 30 * 60 * 1000).toISOString()),
    configKey: '{}',
    ownership: { hostToolNames: ['dead_foreign_tool'], tools: {} },
    provenance: null,
    restrictableNames: [],
    unrestrictableNames: [],
    namesSource: 'live',
    at: new Date(Date.now() - 30 * 60 * 1000).toISOString(),   // 30 分钟前 ⇒ 早过期了
  };
  fs.writeFileSync(snapshotPath, JSON.stringify(staleForeignSnapshot), 'utf8');
  const staleRoute = registerSettingsRoute({
    ctx: makeHost({ toolNames: LIVE_TOOLS }).ctx,
    current: {},
    packageName: 'dsh-tool-visibility',
    dataDir: FIXTURE_DIR,
    instanceId: TEST_INSTANCE(5),
    getOwnership: () => FAKE_LIVE,
  });
  const staleReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings' });
  const staleRes = makeRes();
  staleRoute.handler(staleReq, staleRes);
  await tick();
  const staleBody = staleRes.json();
  const takenOverBody = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  check('⑯-S5 ★★★ 那份 foreign 快照**过期**了（写它的实例 presumed 已退出）⇒ 本实例**接管**'
    + '（不然这份文件永远轮不到本实例写）',
    staleBody.fromSnapshot !== true
      && takenOverBody.instanceId === TEST_INSTANCE(5)
      && takenOverBody.instances === undefined,
    JSON.stringify({ fromSnapshot: staleBody.fromSnapshot, instanceId: takenOverBody.instanceId }),
    JSON.stringify({ fromSnapshot: staleBody.fromSnapshot, instanceId: takenOverBody.instanceId }),
  );

  // ── ⑯-S6（t21，复核 t15-F2）：**同一个 pid 的上一实例** ⇒ **必须接手**（新鲜也不等） ──
  //   ★ 这是**决定，不是 bug**（理由见 lib/settings-route.js 里 isForeignInstanceAlive 的注释）：
  //     同进程里的几条线（设置路由 / 统计路由 / 插件被换掉后的新模块实例 / 自检里多次注册）
  //     读的是**同一份工具表** ⇒ 抢同一份快照没有数据风险；
  //     反倒「启动时刻不同 ⇒ 判它还活着」会让新实例一直不敢写（等 5 分钟过期 ⇒ 首屏走慢路径）。
  //   ★ 夹具特意用「**本模块真实启动时刻** + 同一个 pid + 另一个序号」：
  //     这正是老口径（只比 pid + 启动时刻）会判「还活着」、新口径必须接手的那个组合。
  //     那份快照写的是**刚刚**（新鲜）—— 年龄不参与这个判断。
  //   ★ 变异 ⑯-M2 t21-F2 把它改回「比启动时刻」⇒ 这条当场变红（改回去 = 红）。
  {
    const ownId = createPluginInstanceId();
    const ownStartedAt = ownId.slice(ownId.indexOf('@') + 1, ownId.lastIndexOf('#'));
    const SAME_PROCESS_PREV = `${process.pid}@${ownStartedAt}#999`;
    const samePidSnapshot = {
      version: 3,
      instanceId: SAME_PROCESS_PREV,
      configKey: '{}',
      ownership: { hostToolNames: ['same_pid_previous_tool'], tools: {} },
      provenance: null,
      restrictableNames: [],
      unrestrictableNames: [],
      namesSource: 'live',
      at: new Date().toISOString(),   // ★ 刚刚写的（新鲜）：同 pid 的接手与年龄无关
    };
    fs.writeFileSync(snapshotPath, JSON.stringify(samePidSnapshot), 'utf8');
    const samePidRoute = registerSettingsRoute({
      ctx: makeHost({ toolNames: LIVE_TOOLS }).ctx,
      current: {},
      packageName: 'dsh-tool-visibility',
      dataDir: FIXTURE_DIR,
      instanceId: TEST_INSTANCE(7),
      getOwnership: () => FAKE_LIVE,
    });
    const samePidReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings' });
    const samePidRes = makeRes();
    samePidRoute.handler(samePidReq, samePidRes);
    await tick();
    const samePidBody = samePidRes.json();
    const samePidAfter = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    check('⑯-S6 ★★★ **同一个 pid 的上一实例**（同启动时刻、只差序号）⇒ 本实例**必须接手**'
      + '（同进程读的是同一份工具表；年龄不参与这个判断 —— 这是决定，不是 bug）',
      samePidBody.fromSnapshot !== true
        && !(samePidBody.ownership?.hostToolNames || []).includes('same_pid_previous_tool')
        && samePidAfter.instanceId === TEST_INSTANCE(7),
      JSON.stringify({ fromSnapshot: samePidBody.fromSnapshot, instanceId: samePidAfter.instanceId }),
      JSON.stringify({ fromSnapshot: samePidBody.fromSnapshot, instanceId: samePidAfter.instanceId }),
    );
  }

  // ── ⑯-S4：静态 —— 没有「多槽」那套，且快照**只有一处**直接读 ──
  const routeSource = fs.readFileSync(path.join(REPO, 'lib', 'settings-route.js'), 'utf8');
  // ★ 按**行**数（同一行里出现两次也算一处 —— 那是同一个判断）。
  const legacyMentions = routeSource.split(/\r?\n/).filter((line) => line.includes('body.instances')).length;
  const readSites = (routeSource.match(/readFileSync\(snapshotFile/g) || []).length;
  check('⑯-S4 ★★ 静态：代码里没有「多槽」那套（没有保留份数的常量、没有按实例取槽），'
    + '旧结构只在「删掉它」那一处被认出来；快照文件**只有一处**直接读（唯一入口）',
    !routeSource.includes('SNAPSHOT_MAX_INSTANCES')
      && !routeSource.includes('readSnapshotMap')
      && !/\.instances\s*\[/.test(routeSource)
      && !/instances\s*:\s*Object\.fromEntries/.test(routeSource)
      && legacyMentions === 1
      && readSites === 1,
    JSON.stringify({
      hasMaxInstances: routeSource.includes('SNAPSHOT_MAX_INSTANCES'),
      hasReadMap: routeSource.includes('readSnapshotMap'),
      legacyMentions,
      readSites,
    }),
    JSON.stringify({
      hasMaxInstances: routeSource.includes('SNAPSHOT_MAX_INSTANCES'),
      hasReadMap: routeSource.includes('readSnapshotMap'),
      legacyMentions,
      readSites,
    }),
  );
}

// ── ⑯.19（F4b）：**拿不到宿主配置时也要归一化** ────────────────────────────
//   真机症状：web 实例刚重启那一刻，路由回 defaultNewToolResident=undefined
//   （宿主还没解析完配置 ⇒ readLiveConfig 拿不到 ⇒ 以前直接回**原始** cached
//   ⇒ 缺键 ⇒ 页面那个开关就没了）。
{
  const f4bHost = makeHost({ toolNames: LIVE_TOOLS });
  // ★ 故意**不给** fiber.config ⇒ readLiveConfig 拿不到（宿主还没解析完）。
  const f4bRoute = registerSettingsRoute({
    ctx: f4bHost.ctx,
    // ★ 原始配置：缺 defaultNewToolResident 这个键（宿主还没灌下来）。
    current: { hiddenTools: [] },
    packageName: 'dsh-tool-visibility',
    dataDir: FIXTURE_DIR,
    getOwnership: () => FAKE_LIVE,
  });
  const f4bReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings?refresh=1' });
  const f4bRes = makeRes();
  f4bRoute.handler(f4bReq, f4bRes);
  await tick();
  const f4bBody = f4bRes.json();
  check('⑯.19 ★★ 拿不到宿主配置时回的那份**也是规整过的**（键齐全、默认值对）',
    f4bBody.value?.defaultNewToolResident === true
    && Array.isArray(f4bBody.value?.hiddenTools),
    JSON.stringify(f4bBody.value));
}
// ── ⑯.20（t59）：两次 GET 之间宿主活配置变了 ⇒ 第二次**不得**用快照 ──────────
//   快照里的工具表是按**某一份配置**算出来的；配置一变，那份表就可能不对了。
//   以前只要「本实例有快照」就直接用 ⇒ 改了配置还拿旧表糊弄。
//   现在快照带 configKey（配置指纹），对不上就现场重建。
console.log('');
console.log('⑯.20 快照必须属于此刻这份配置（配置变了就不算数）');
{
  const cfgHost = makeHost({ toolNames: LIVE_TOOLS });
  cfgHost.ctx.fiber.config = {
    hiddenTools: { get: () => ['cfg_v1_tool'] },
    defaultNewToolResident: { get: () => true },
  };
  const cfgRoute = registerSettingsRoute({
    ctx: cfgHost.ctx,
    current: {},
    packageName: 'dsh-tool-visibility',
    dataDir: FIXTURE_DIR,
    instanceId: TEST_INSTANCE(6),
    getOwnership: () => FAKE_LIVE,
  });
  // ① 先现场重建一次（快照记下「v1 这份配置」）。
  const cfgSeedReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings?refresh=1' });
  const cfgSeedRes = makeRes();
  cfgRoute.handler(cfgSeedReq, cfgSeedRes);
  await tick();
  // ② 配置没变 ⇒ 第二次应该命中快照（首屏秒回那一路，不能被误伤）。
  const cfgSameReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings' });
  const cfgSameRes = makeRes();
  cfgRoute.handler(cfgSameReq, cfgSameRes);
  await tick();
  check('⑯.20a 配置没变 ⇒ 仍然命中快照（秒回那一路没被误伤）',
    cfgSameRes.json().fromSnapshot === true,
    JSON.stringify({ fromSnapshot: cfgSameRes.json().fromSnapshot }));
  // ③ 宿主活配置变了一把（用户改了收起名单）。
  cfgHost.ctx.fiber.config = {
    hiddenTools: { get: () => ['cfg_v2_tool'] },
    defaultNewToolResident: { get: () => false },
  };
  const cfgChangedReq = makeReq({ method: 'GET', url: '/dsh-tool-visibility/settings' });
  const cfgChangedRes = makeRes();
  cfgRoute.handler(cfgChangedReq, cfgChangedRes);
  await tick();
  const cfgChangedBody = cfgChangedRes.json();
  check('⑯.20b ★★ 两次 GET 之间宿主配置变了 ⇒ 第二次**不得**用快照（必须现场重建）',
    cfgChangedBody.fromSnapshot !== true,
    JSON.stringify({ fromSnapshot: cfgChangedBody.fromSnapshot }));
  check('⑯.20c ★★ 重建后回的是**新配置**（不是快照里那份旧的）',
    Array.isArray(cfgChangedBody.value?.hiddenTools)
    && cfgChangedBody.value.hiddenTools.includes('cfg_v2_tool')
    && !cfgChangedBody.value.hiddenTools.includes('cfg_v1_tool'),
    JSON.stringify(cfgChangedBody.value?.hiddenTools));
}

/* ── ⑯.22 首帧「待定」：没读到宿主配置时不许声称任何一行常驻（t65）───────────
 * 真机症状（WSL web 0.2.2-rc.2 / view 线，高频采样）：面板第一次画出行时是
 *   `已选 40 / 隐藏 0`（**全勾上**），**252ms 后**才翻正成 `39 / 1` ——
 *   正是用户说的「取消勾选保存后重开又变回勾上」，也是 t62/t64 判红的读数。
 * 根因：行清单先到、勾选状态后到；首帧的 selection 兜底用 `props.config`，
 *   而它在 view 线上**没有 hiddenTools 这个键** ⇒ 「没配」被当成「一个都没收起」。
 * 判据：configPending=true 时，可勾选的工具行必须 **checked=false 且 disabled**；
 *       configPending=false 时行为不变（该勾的照勾）。
 */
console.log('');
console.log('⑯.22 首帧待定：没读到宿主配置时不许声称常驻');
{
  // ★ 工具名**从真实的 rows 里取**（脚本前面的块已经把宿主工具表装进了模块状态），
  //   而且只从「既没锁死、也不是不可取消」的组里取 —— 那两类本来就该勾着，不能当判据。
  const TOOL_A_PLACEHOLDER = null;
  // ★ 用**与页面同一条**取数函数（buildRows 的正式签名）造行 —— 换成别的形状会造出 0 组，
  //   断言就变成「什么都没渲染也没勾」的假绿。
  const rows = buildRows(
    { merged: { pending_probe_tool: 3 } },
    ['dsh-tool-visibility'],
    {},
  );
  const pickable = (rows.groups || [])
    .filter((g) => g.unremovable !== true && g.id !== '__locked__')
    .flatMap((g) => g.names || []);
  const TOOL_A = pickable[0];
  check('⑯.22-0 夹具自己先立住：挑到一个**既没锁死、也不可取消**的工具行',
    typeof TOOL_A === 'string' && TOOL_A !== '',
    JSON.stringify({ pickable: pickable.length, groups: (rows.groups || []).map((g) => g.id) }));
  // 首帧：勾选值还没可信来源（selection 只拿到 props.config 那份空的）。
  const pendingVm = buildViewModel({
    rows,
    selection: { hiddenTools: [] },
    copy: PAGE_COPY,
    configPending: true,
  });
  const pendingHtml = renderToHtml(pendingVm);
  // ★ 盯**具体那个普通工具**（锁死/收不掉的行本来就该勾着且灰着，拿它们做判据会误判）。
  const boxOf = (html, id) => {
    const hit = html.match(new RegExp('<input[^>]*data-id="' + id + '"[^>]*>'));
    return hit ? hit[0] : '';
  };
  const pendingBox = boxOf(pendingHtml, TOOL_A);
  check('⑯.22a ★★★ 待定时普通工具行**不许被勾上**（不声称常驻）',
    pendingBox !== '' && !/checked/.test(pendingBox),
    pendingBox);
  check('⑯.22b ★★★ 待定时那一行是**灰的**（让用户知道现在点不了）',
    /disabled/.test(pendingBox),
    pendingBox);
  check('⑯.22c ★★ 待定时底部说清在等什么（不是「点保存才生效」那种会误导的话）',
    pendingHtml.includes(PAGE_COPY.configPending),
    PAGE_COPY.configPending);
  // 宿主配置到了 ⇒ 恢复正常（该勾的照勾，不灰）。
  const readyVm = buildViewModel({ rows, selection: { hiddenTools: [] }, copy: PAGE_COPY });
  const readyHtml = renderToHtml(readyVm);
  const readyBox = boxOf(readyHtml, TOOL_A);
  check('⑯.22e ★★★ 待定时**三个计数都不许报数**（报出来就是假的）',
    pendingHtml.includes(PAGE_COPY.unknownValue)
    && !new RegExp(`${PAGE_COPY.selectedLabel} \\d+`).test(pendingHtml),
    `unknownValue 出现=${pendingHtml.includes(PAGE_COPY.unknownValue)}`);
  check('⑯.22d ★★ 宿主配置到了 ⇒ 同一行恢复正常（空收起名单 = 勾上、不灰）',
    readyBox !== '' && /checked/.test(readyBox) && !/disabled/.test(readyBox),
    readyBox);
}

/* ── ⑲ t5：工具全集 = 宿主**完整注册表**（跨作用域并集）；可见集是另一个字段 ────
 *
 * ★ 为什么要这条（2026-12-14，t5 真机读数）：
 *   宿主的工具表**按作用域分层**：全局层（profile 插件那批）+ **会话层**
 *   （宿主自己的 read / pwsh / terminal_* / job_* / present … —— **只有那个会话有**）。
 *   以前设置页借**一个**会话的作用域算名单 ⇒ 只看得到全局层 ⇒ 宿主会话层的那 33 个工具
 *   在页面上**一条都没有**（用户报障：缺 29 个工具、搜不到 pwsh、pwsh 被误标「已移除」）。
 *   ⇒ 完整注册表 = **所有在线会话**的作用域 ∪ 全局目录。
 *
 * ★ 这条夹具同时钉住**两个概念不许混**（t5 铁律）：
 *   hostToolNames    = 完整注册表（存在性判据：宿主还注册着它）
 *   visibleToolNames = 收窄后可见集（宿主此刻还看得见的那批）
 *   ⇒ 「存在但当前看不见」的工具：**必须出现在列表里**，且**不**标「已移除」。
 *
 * ★ 三种工具各司其职（这份夹具就是按真机的分层摆的）：
 *   t5_global_a              全局目录 + 会话 A 看得见  → 注册表 ✔ / 可见集 ✔
 *   t5_global_no_session_sees 全局目录里有，但此刻没会话看得见 → 注册表 ✔ / 可见集 ✘
 *   t5_session_layer_tool    只在**会话 B** 的会话层里    → 注册表 ✔ / 可见集 ✔
 */
console.log('');
console.log('⑲ t5：工具全集 = 宿主完整注册表；可见集是另一个字段（两个概念不许混用）');
{
  const GLOBAL_SEEN = 't5_global_a';
  const GLOBAL_UNSEEN = 't5_global_no_session_sees';
  const SESSION_ONLY = 't5_session_layer_tool';
  const CATALOG = [GLOBAL_SEEN, GLOBAL_UNSEEN];

  // ★ 全局目录（未作用域读法）：两个工具都在全局层。
  const catalogTools = {
    getAll: (scope) => (scope === undefined
      ? CATALOG.map((name) => ({ name }))
      : CATALOG.map((name) => ({ name }))),
    get: (name) => ({ name }),
  };
  // ★ 会话 A（被借来算页面那个作用域）：只看得见一个 —— 别的被**收窄**收起来了。
  const sessionA = {
    id: 't5-session-a',
    ctx: {
      tools: {
        getAll: (scope) => (scope === undefined
          ? CATALOG.map((name) => ({ name }))
          : [{ name: GLOBAL_SEEN }]),
        get: (name) => ({ name }),
      },
    },
  };
  // ★ 会话 B：它自己的**会话层**里多一个工具（真机上就是 read / pwsh / terminal_* 那批）。
  const sessionB = {
    id: 't5-session-b',
    ctx: {
      tools: {
        getAll: (scope) => (scope === undefined
          ? CATALOG.map((name) => ({ name }))
          : [{ name: GLOBAL_SEEN }, { name: SESSION_ONLY }]),
        get: (name) => ({ name }),
      },
    },
  };

  const t5Host = makeHost({ withWebServer: true, toolNames: CATALOG });
  const t5Ctx = t5Host.ctx;
  t5Ctx.tools = catalogTools;
  const t5BaseGet = t5Ctx.get;
  t5Ctx.get = (key, strict) => {
    // ★ agents 服务**故意不在本插件的 inject 里** ⇒ 只有宽松取法拿得到。
    if (key === 'agents') {
      if (strict === false) return { list: () => [sessionA, sessionB] };
      return undefined;
    }
    return t5BaseGet(key, strict);
  };

  const t5Route = registerSettingsRoute({
    ctx: t5Ctx,
    current: { hiddenTools: [] },
    packageName: 'dsh-tool-visibility',
    dataDir: FIXTURE_DIR,
    getOwnership: () => null,
  });
  const t5Req = makeReq({ method: 'GET' });
  const t5Res = makeRes();
  t5Route.handler(t5Req, t5Res);
  const t5Body = t5Res.json();
  const t5Names = t5Body?.ownership?.hostToolNames || [];
  const t5Visible = t5Body?.ownership?.visibleToolNames || [];

  check('⑲.1 完整注册表里的工具**全部**出现在页面名单里（全局有、此刻没会话看得见的那个也在）',
    CATALOG.every((name) => t5Names.includes(name)),
    JSON.stringify(t5Names));
  check('⑲.2 ★★ 会话层里才有的工具**也在**页面名单里（以前借一个会话就看不到它）',
    t5Names.includes(SESSION_ONLY),
    JSON.stringify(t5Names));
  check('⑲.3 ★★ 收窄后可见集是**另一个字段**（与全集不是同一份）',
    Array.isArray(t5Visible) && t5Visible.length > 0 && t5Visible.length < t5Names.length,
    JSON.stringify({ visible: t5Visible, names: t5Names }));
  check('⑲.4 收窄后可见集是完整注册表的**子集**',
    t5Visible.every((name) => t5Names.includes(name)),
    JSON.stringify(t5Visible));
  check('⑲.5 全局有但此刻没会话看得见的那个**不在**可见集里（两个概念真的不同）',
    !t5Visible.includes(GLOBAL_UNSEEN),
    JSON.stringify(t5Visible));

  // ── ⑲.5b：★ 本单最关键的一条 ——「**宿主注册过、但这一轮被收窄收起来了**」的工具。
  //   ★ 真机症状：pwsh 在宿主的表里，却被收窄收起来 ⇒ 任何一个会话的 visible 里都没有它
  //   ⇒ 旧口径（只看会话视图）⇒ 页面上列不出来 ⇒ 用户搜不到、也管不着（报障：缺 29 个）。
  //   ⇒ 完整注册表必须**含**它（来源：宿主自己那份表），而**可见集**必须**不含**它。
  const NARROWED_ONLY = 't5_narrowed_away_tool';
  const t5bHost = makeHost({ withWebServer: true, toolNames: CATALOG });
  const t5bCtx = t5bHost.ctx;
  t5bCtx.tools = catalogTools;
  const t5bBaseGet = t5bCtx.get;
  t5bCtx.get = (key, strict) => {
    if (key === 'agents') {
      if (strict === false) return { list: () => [sessionA] };
      return undefined;
    }
    return t5bBaseGet(key, strict);
  };
  const t5bRoute = registerSettingsRoute({
    ctx: t5bCtx,
    current: { hiddenTools: [] },
    packageName: 'dsh-tool-visibility',
    dataDir: FIXTURE_DIR,
    // ★ 运行时归属槽位里记着那个「被收窄收起来了」的名字（= 宿主自己那份表）。
    //   ★ 2026-12-14（t6，t5 复核 F1）：存在性判据只认**当前**的那份
    //     （currentHostToolNames —— 不累积）；累积那份（hostToolNames）不再当判据。
    getOwnership: () => ({
      degraded: false,
      namesSource: 'live',
      tools: { [NARROWED_ONLY]: 't5-narrowed-pkg' },
      hostPackageTools: {},
      hostToolNames: [...CATALOG, NARROWED_ONLY],
      currentHostToolNames: [...CATALOG, NARROWED_ONLY],
      verdicts: { 't5-narrowed-pkg': 'owner' },
    }),
  });
  const t5bReq = makeReq({ method: 'GET' });
  const t5bRes = makeRes();
  t5bRoute.handler(t5bReq, t5bRes);
  const t5bBody = t5bRes.json();
  const t5bNames = t5bBody?.ownership?.hostToolNames || [];
  const t5bVisible = t5bBody?.ownership?.visibleToolNames || [];
  check('⑲.5b ★★★ 「宿主注册过、但这一轮被收窄收起来了」的工具**在完整注册表里**（页面列得出来）',
    t5bNames.includes(NARROWED_ONLY),
    JSON.stringify(t5bNames));
  check('⑲.5c ★★★ 同一个工具**不在收窄后可见集里**（两个概念没混用）',
    !t5bVisible.includes(NARROWED_ONLY),
    JSON.stringify(t5bVisible));
  check('⑲.5d ★★★ 同一个工具**不标「已移除」**（判据 = 完整注册表，不是可见集）',
    (() => {
      applyLiveOwnership(t5bBody.ownership);
      const table = currentToolTable();
      return isRemovedTool(NARROWED_ONLY, table) === false;
    })(),
    '见上面两条');

  // ── ⑲.6（t6，t5 复核 F1）：**幽灵工具不进注册表** ──
  //   ★ 机制级风险：存在性判据用的那份表**只增不减** ⇒ 插件停用/卸载后，
  //     它的工具名永远被当成「存在」（用户能勾一个根本不存在的工具，
  //     统计页也不再标「已移除」）。
  //   ⇒ 剪枝判据 = 归属包**确证不在**（verdict='absent'）。
  //   ★ 'unknown'（那个包扫不动）**不剪** —— 宁可多列一条，也不把真工具误杀掉。
  {
    const GHOST = 't6_ghost_uninstalled_plugin_tool';
    const UNKNOWN_PKG_TOOL = 't6_unknown_package_tool';
    // ★★ 2026-12-14（t10，复核 F1）：**卸载形态** —— 那个包压根不在已安装清单里。
    const UNINSTALLED_TOOL = 't10_uninstalled_plugin_tool';
    // ★ 宿主自带包的工具（真机那 26 个会话层工具就长这样：不在当前表里，但真实存在）。
    const HOST_BUNDLED_TOOL = 't10_host_bundled_tool';
    // ★ 压根没有归属的工具（宿主/会话层那批：todo_write / web_search …）。
    const OWNERLESS_TOOL = 't10_ownerless_tool';
    const t6Host = makeHost({ withWebServer: true, toolNames: CATALOG });
    const t6Ctx = t6Host.ctx;
    t6Ctx.tools = catalogTools;
    const t6BaseGet = t6Ctx.get;
    t6Ctx.get = (key, strict) => {
      if (key === 'agents') {
        if (strict === false) return { list: () => [sessionA] };
        return undefined;
      }
      return t6BaseGet(key, strict);
    };
    const t6Route = registerSettingsRoute({
      ctx: t6Ctx,
      current: { hiddenTools: [] },
      packageName: 'dsh-tool-visibility',
      dataDir: FIXTURE_DIR,
      // ★ 累积表里有那两个名字（= 已卸载插件留下的）；但**当前**表里没有它们。
      //   幽灵那个的归属包**确证不在**；另一个的归属包**扫不动**（unknown）⇒ 不该剪。
      getOwnership: () => ({
        degraded: false,
        namesSource: 'live',
        // ★ 「工具 → 包」的**累积**映射：卸载过的包留下的归属**在里面**（t10 F1 的关键）。
        tools: { [GHOST]: 't6-ghost-pkg', [UNKNOWN_PKG_TOOL]: 't6-unknown-pkg' },
        toolOwnersEverSeen: {
          [GHOST]: 't6-ghost-pkg',
          [UNKNOWN_PKG_TOOL]: 't6-unknown-pkg',
          [UNINSTALLED_TOOL]: 't10-uninstalled-pkg',
          [HOST_BUNDLED_TOOL]: 't10-host-pkg',
        },
        // ★ 宿主自带包的归属（那 26 个会话层工具就归它们）⇒ **永不剪**。
        hostPackageTools: { [HOST_BUNDLED_TOOL]: 't10-host-pkg' },
        hostToolNames: [...CATALOG, GHOST, UNKNOWN_PKG_TOOL, UNINSTALLED_TOOL, HOST_BUNDLED_TOOL, OWNERLESS_TOOL],
        currentHostToolNames: [...CATALOG],
        verdicts: { 't6-ghost-pkg': 'absent', 't6-unknown-pkg': 'unknown' },
      }),
      // ★★ 2026-12-14（t12）：已安装清单**只认当前这一轮** —— 唯一的注入口。
      //   · 't6-ghost-pkg' 在清单里（但 verdict=absent ⇒ 停用 ⇒ 剪）；
      //   · 't6-unknown-pkg' 在清单里（verdict=unknown ⇒ 扫不动 ⇒ 不剪）；
      //   · 't10-uninstalled-pkg' **不在**清单里（⇒ 卸载 ⇒ 剪）；
      //   · 't10-host-pkg' 是宿主自带的（不在清单里，但它在 hostOwners 里 ⇒ 不剪）。
      getInstalledPackageNames: () => [GLOBAL_SEEN, GLOBAL_UNSEEN, 't6-ghost-pkg', 't6-unknown-pkg'],
    });
    const t6Req = makeReq({ method: 'GET' });
    const t6Res = makeRes();
    t6Route.handler(t6Req, t6Res);
    const t6Body = t6Res.json();
    const t6Names = t6Body?.ownership?.hostToolNames || [];
    check('⑲.6 ★★★ 归属包**确证不在**（absent）的工具**不进注册表**（幽灵剪枝，t5 复核 F1）',
      !t6Names.includes(GHOST) && t6Names.includes(GLOBAL_SEEN),
      JSON.stringify(t6Names));
    check('⑲.6b ★★★ 归属包**扫不动**（unknown）的工具**不许剪**（宁可多列，也不误杀真工具）',
      t6Names.includes(UNKNOWN_PKG_TOOL),
      JSON.stringify(t6Names));
    // ── ⑲.6c（t10，复核 F1）：**卸载形态** —— 归属包**不在已安装清单**里 ⇒ 它的工具**必须被剪** ──
    //   ★ 上一版只剪「verdict=absent」（= 包在清单里但没启用 = 停用），
    //     **剪不掉「卸载」**：包从 node_modules 消失 ⇒ 归属映射与 verdicts 里都没有它 ⇒ 看不见它
    //     ⇒ 它留在累积的 hostToolNames 里，页面上还列得出来（用户能勾一个根本不存在的工具）。
    check('⑲.6c ★★★ 归属包**不在已安装清单**里的工具**必须被剪**（卸载形态，t10 复核 F1）',
      !t6Names.includes(UNINSTALLED_TOOL) && t6Names.includes(GLOBAL_SEEN),
      JSON.stringify(t6Names));
    // ── ⑲.6d：宿主自带包的工具**不许剪**（哪怕它不在当前表里） ──
    check('⑲.6d ★★★ 宿主自带包的工具**不许剪**（真机那 26 个会话层工具就长这样：不在当前表里但真实存在）',
      t6Names.includes(HOST_BUNDLED_TOOL),
      JSON.stringify(t6Names));
    // ── ⑲.6e：压根没有归属的工具**不许剪**（宿主/会话层那批） ──
    check('⑲.6e ★★★ **没有归属**的工具**不许剪**（宿主/会话层那批：todo_write / web_search …）',
      t6Names.includes(OWNERLESS_TOOL),
      JSON.stringify(t6Names));
  }

  // ── ⑲-T1~⑲-T3（t12，真机实测）：已安装清单**只认当前这一轮** ──────────────────
  //   ★ 真机事故（dsh-harness-one 被卸载）：清单做了「本轮 ∪ 落盘那份」⇒
  //     **曾经装过的包永远算「已安装」** ⇒ 剪枝那条判据永远不成立 ⇒ 幽灵剪不掉。
  //   ⇒ 现在只认当前这一轮（现场扫）；本轮读不到 ⇒ 一条都不剪（fail-open）。
  {
    const UNLOADED = 't12_uninstalled_pkg_tool';
    const UNLOADED_PKG = 't12-uninstalled-pkg';
    const HOST_TOOL = 't12_host_bundled_tool';
    const OWNERLESS12 = 't12_ownerless_tool';
    const t12Ownership = () => ({
      degraded: false,
      namesSource: 'live',
      tools: { [UNLOADED]: UNLOADED_PKG },
      toolOwnersEverSeen: { [UNLOADED]: UNLOADED_PKG, [HOST_TOOL]: 't12-host-pkg' },
      hostPackageTools: { [HOST_TOOL]: 't12-host-pkg' },
      hostToolNames: [...CATALOG, UNLOADED, HOST_TOOL, OWNERLESS12],
      currentHostToolNames: [...CATALOG],
      verdicts: {},
    });
    const t12Run = async (installed) => {
      const host = makeHost({ withWebServer: true, toolNames: CATALOG });
      const ctx = host.ctx;
      ctx.tools = catalogTools;
      const baseGet = ctx.get;
      ctx.get = (key, strict) => {
        if (key === 'agents') {
          if (strict === false) return { list: () => [sessionA] };
          return undefined;
        }
        return baseGet(key, strict);
      };
      const route = registerSettingsRoute({
        ctx,
        current: { hiddenTools: [] },
        packageName: 'dsh-tool-visibility',
        dataDir: FIXTURE_DIR,
        getOwnership: t12Ownership,
        // ★ 已安装清单的**唯一注入口**（本轮那份）。
        getInstalledPackageNames: () => installed,
      });
      const req = makeReq({ method: 'GET' });
      const res = makeRes();
      route.handler(req, res);
      await tick();
      return res.json()?.ownership?.hostToolNames || [];
    };

    // ── 夹具 A：历史清单里有包 X、本轮清单里没有 X ⇒ 它的工具**必须**被剪 ──
    //   ★ 这条正是真机事故那条（并集 ⇒ 剪不掉）。落盘那份（历史）里**有**那个包。
    {
      const names = await t12Run([GLOBAL_SEEN, GLOBAL_UNSEEN]);   // 本轮没有 UNLOADED_PKG
      check('⑲-T1 ★★★ 夹具 A：**本轮**清单里没有那个包 ⇒ 它的工具**必须被剪**'
        + '（历史清单里有它也不行 —— 那正是真机「卸载了还列着」的病根）',
        !names.includes(UNLOADED) && names.includes(GLOBAL_SEEN),
        JSON.stringify(names));
    }
    // ── 夹具 B：本轮清单**为空** ⇒ **一条都不剪**（fail-open 仍然成立） ──
    {
      const names = await t12Run([]);
      check('⑲-T2 ★★★ 夹具 B：**本轮**清单读不到（空）⇒ 一条都不剪（fail-open：宁可少剪也不误杀）',
        names.includes(UNLOADED) && names.includes(HOST_TOOL) && names.includes(OWNERLESS12),
        JSON.stringify(names));
    }
    // ── 夹具 C：宿主自带包的工具即便不在本轮清单里 ⇒ **不许**剪 ──
    {
      const names = await t12Run([GLOBAL_SEEN, GLOBAL_UNSEEN]);
      check('⑲-T3 ★★★ 夹具 C：宿主自带包的工具即便**不在本轮清单**里 ⇒ **不许剪**'
        + '（真机那 26 个会话层工具：job_* / present / glob / grep / goal_* …）',
        names.includes(HOST_TOOL) && names.includes(OWNERLESS12),
        JSON.stringify(names));
    }
  }

  // ── ⑲-U1（t13，复核 F1）：宿主包扫描**失败** ⇒ 规则②整条不适用（fail-safe） ──
  //   ★ 场景：宿主升级 / 换安装位置 / 权限变化 ⇒ 读不到 app.asar ⇒
  //     「宿主自带包 ⇒ 永不剪」那份排除名单**不可信**（读不到 = 不知道哪些是宿主自带的）。
  //   ★ 这时若还按规则②（归属包不在已安装清单里就剪）⇒ 宿主自带的那些工具
  //     （read / write / pwsh / present / job_* / goal_* / session_* … 那 30 个）
  //     会被当成幽灵剪掉 ⇒ 它们从页面消失、统计页还标「已移除」（比缺 29 个工具更严重）。
  //   ⇒ 扫描失败 ⇒ 规则②**整条不适用**（拿不准就别剪）。
  //   ★ ⑲-U1b 是**对照**：同一条工具，只把「扫描成功」打开 ⇒ 它**必须**被剪
  //     （证明 ⑲-U1 不是「因为别的理由才没剪」）。
  {
    const UNINSTALLED_U = 't13_u1_uninstalled_tool';
    const UNINSTALLED_U_PKG = 't13-u1-uninstalled-pkg';
    const u1Run = async (hostPackagesKnown) => {
      const host = makeHost({ withWebServer: true, toolNames: CATALOG });
      const ctx = host.ctx;
      ctx.tools = catalogTools;
      const baseGet = ctx.get;
      ctx.get = (key, strict) => {
        if (key === 'agents') {
          if (strict === false) return { list: () => [sessionA] };
          return undefined;
        }
        return baseGet(key, strict);
      };
      const route = registerSettingsRoute({
        ctx,
        current: { hiddenTools: [] },
        packageName: 'dsh-tool-visibility',
        dataDir: FIXTURE_DIR,
        getOwnership: () => ({
          degraded: false,
          namesSource: 'live',
          tools: { [UNINSTALLED_U]: UNINSTALLED_U_PKG },
          toolOwnersEverSeen: { [UNINSTALLED_U]: UNINSTALLED_U_PKG },
          hostPackageTools: {},
          hostToolNames: [...CATALOG, UNINSTALLED_U],
          currentHostToolNames: [...CATALOG],
          verdicts: {},
          // ★ 这一条就是被测的开关：**宿主包清单知不知道**（扫描失败 ⇒ false）。
          hostPackagesKnown,
        }),
        // ★ 本轮清单里**没有**那个包 ⇒ 正常情况下（扫描成功）它会被规则②剪掉。
        getInstalledPackageNames: () => [GLOBAL_SEEN, GLOBAL_UNSEEN],
      });
      const req = makeReq({ method: 'GET' });
      const res = makeRes();
      route.handler(req, res);
      await tick();
      return res.json()?.ownership?.hostToolNames || [];
    };
    const failedScan = await u1Run(false);
    check('⑲-U1 ★★★ 宿主包扫描**失败**（hostPackagesKnown=false）⇒ 规则②整条不适用 ⇒ '
      + '「归属包不在本轮清单里」的那条工具**不许剪**（否则那 30 个宿主自带工具会被误杀）',
      failedScan.includes(UNINSTALLED_U),
      JSON.stringify(failedScan));
    const okScan = await u1Run(true);
    check('⑲-U1b ★★ 对照：宿主包扫描**成功** ⇒ 同一条工具**必须被剪**（证明上一条不是白过的）',
      !okScan.includes(UNINSTALLED_U) && okScan.includes(GLOBAL_SEEN),
      JSON.stringify(okScan));
  }

  // ── ⑲-U2（t13，复核 F1）：落盘那份「宿主自带包归属」**不许**被清空 ──
  //   ★ 这份映射 = 设置路由那份「宿主自带包 ⇒ 永不剪」的**排除名单**。
  //   ★ 宿主包扫描失败（读不到 app.asar / 定位不到 / 权限变化）⇒ 这份**不知道**是哪些
  //     ⇒ 沿用**上一轮落盘的那份**（上一轮真的扫到过的证据）⇒ 排除名单不丢。
  //   ★ 以前兜的是「本轮扫描结果」—— 扫描失败时它同样是空的 ⇒ 兜了等于没兜。
  {
    const PREV = 'host_bundled_probe_tool';
    const PREV_PKG = '@deepseek-ai/dsh-tool-probe';
    const failed = pickHostPackageTools({
      scanKnown: false,
      scanned: {},
      previous: { [PREV]: PREV_PKG },
    });
    check('⑲-U2 ★★★ 宿主包扫描**失败** ⇒ 落盘那份沿用**上一轮**那份（不许清成空：那是剪枝的排除名单）',
      failed[PREV] === PREV_PKG,
      `${PREV} → ${PREV_PKG}`,
      JSON.stringify(failed));
    const known = pickHostPackageTools({
      scanKnown: true,
      scanned: { [PREV]: PREV_PKG },
      previous: { old_tool: '@deepseek-ai/dsh-tool-old' },
    });
    check('⑲-U2b ★★ 对照：宿主包扫描**成功** ⇒ 用**这一轮**的结果（上一轮那份不掺进来）',
      known[PREV] === PREV_PKG && !known.old_tool,
      JSON.stringify(known),
      JSON.stringify(known));
  }

  // ── ⑲-U3（t18，t15-F1）：宿主包扫描**成功**但排除名单**为空** ⇒ 30 个真宿主工具一个都不许剪 ──
  //   ★ 洞的机制（t15 复核实测）：门的判据是「扫到几个宿主包」（packages.length > 0，
  //     与工具名无关），而要保护的排除名单 hostPackageTools 的内容是
  //     「那 38 个包的工具名 ∩ 宿主工具表」⇒ **两份读数不同源**。
  //     宿主工具表退化（实时表被收窄 / 换机 / 读不到）**且**上一轮落盘累积表也读不到时：
  //     排除名单 = 0 条、门仍为 true ⇒ 规则②把归属 `@deepseek-ai/*`（这些包在 app.asar 里、
  //     不在 profile 已安装清单里）的 30 个真实宿主工具当成「包被卸载」剪掉 ⇒
  //     它们从页面消失、统计页还标「已移除」。
  //   ★ 修法 = 按「归属包名前缀 @deepseek-ai/」结构性豁免：不依赖任何一份可能为空的列表。
  //   ★ 这 30 个名字来自真机 tool-ownership.json 的 toolOwnersEverSeen 里归属 @deepseek-ai/*
  //     的那一批（2026-12-14 读数：恰好 30 条，与 t15-F1 点名的名单一致）。
  {
    const HOST_BUNDLED_30 = {
      read: '@deepseek-ai/dsh-tool-fs',
      write: '@deepseek-ai/dsh-tool-fs',
      edit: '@deepseek-ai/dsh-tool-fs',
      apply_patch: '@deepseek-ai/dsh-tool-fs',
      read_image: '@deepseek-ai/dsh-tool-fs',
      pwsh: '@deepseek-ai/dsh-tool-pwsh-persistent',
      present: '@deepseek-ai/dsh-tool-present',
      ask_user_question: '@deepseek-ai/dsh-tool-ask-user',
      cordis_inspect: '@deepseek-ai/dsh-tool-cordis',
      plugin_manager: '@deepseek-ai/dsh-plugin-manager',
      job_kill: '@deepseek-ai/dsh-tool-jobs',
      job_list: '@deepseek-ai/dsh-tool-jobs',
      job_output: '@deepseek-ai/dsh-tool-jobs',
      create_goal: '@deepseek-ai/dsh-tool-goal',
      get_goal: '@deepseek-ai/dsh-tool-goal',
      update_goal: '@deepseek-ai/dsh-tool-goal',
      session_search: '@deepseek-ai/dsh-tool-session-query',
      session_trace: '@deepseek-ai/dsh-tool-session-query',
      session_event_search: '@deepseek-ai/dsh-tool-session-query',
      session_event_trace: '@deepseek-ai/dsh-tool-session-query',
      session_event_read: '@deepseek-ai/dsh-tool-session-query',
      schedule_create: '@deepseek-ai/dsh-tool-schedule',
      schedule_list: '@deepseek-ai/dsh-tool-schedule',
      schedule_view: '@deepseek-ai/dsh-tool-schedule',
      schedule_edit: '@deepseek-ai/dsh-tool-schedule',
      list_subagent_models: '@deepseek-ai/dsh-tool-subagent',
      wait_agent: '@deepseek-ai/dsh-tool-subagent-control',
      load_workspace_dependencies: '@deepseek-ai/dsh-tool-workspace-dependencies',
      enter_worktree: '@deepseek-ai/dsh-experimental-tool-worktree',
      exit_worktree: '@deepseek-ai/dsh-experimental-tool-worktree',
    };
    // ★ 反面对照：一个**真的已卸载**的 profile 包（owner 不是 @deepseek-ai/*）。
    //   豁免只给宿主自带包 ⇒ 这条必须照样被剪（否则就是「把 feishu_doc_read 放回来了」）。
    const UNINSTALLED_PROFILE_TOOL = 't18_feishu_doc_read';
    const UNINSTALLED_PROFILE_PKG = 'dsh-harness-one';
    const u3Run = async ({ hostPackageTools, ownerExtra = {} }) => {
      const host = makeHost({ withWebServer: true, toolNames: CATALOG });
      const ctx = host.ctx;
      ctx.tools = catalogTools;
      const baseGet = ctx.get;
      ctx.get = (key, strict) => {
        if (key === 'agents') {
          if (strict === false) return { list: () => [sessionA] };
          return undefined;
        }
        return baseGet(key, strict);
      };
      const route = registerSettingsRoute({
        ctx,
        current: { hiddenTools: [] },
        packageName: 'dsh-tool-visibility',
        dataDir: FIXTURE_DIR,
        getOwnership: () => ({
          degraded: false,
          namesSource: 'live',
          // ★ 累积归属里**有**这 30 条（宿主自带包的工具名一直都在）。
          tools: { ...HOST_BUNDLED_30, ...ownerExtra },
          toolOwnersEverSeen: { ...HOST_BUNDLED_30, ...ownerExtra },
          // ★★ 被保护的那份排除名单：这一夹具里**故意为空**（宿主工具表退化的实情）。
          hostPackageTools,
          hostToolNames: [...CATALOG, ...Object.keys(HOST_BUNDLED_30), ...Object.keys(ownerExtra)],
          currentHostToolNames: [...CATALOG],
          verdicts: {},
          // ★★ 门仍然开着：扫描到 38 个宿主包（真机读数）—— 与「工具名」无关。
          hostPackagesKnown: true,
        }),
        // ★ profile 的已安装清单里**没有** @deepseek-ai/*（它们在 app.asar 里）
        //   ⇒ 没有结构性豁免的话，规则②会把上面 30 条全剪掉。
        getInstalledPackageNames: () => [GLOBAL_SEEN, GLOBAL_UNSEEN],
      });
      const req = makeReq({ method: 'GET' });
      const res = makeRes();
      route.handler(req, res);
      await tick();
      return res.json()?.ownership?.hostToolNames || [];
    };

    const empty = await u3Run({ hostPackageTools: {} });
    const emptySet = new Set(empty);
    const missing = Object.keys(HOST_BUNDLED_30).filter((name) => !emptySet.has(name));
    check('⑲-U3 ★★★ 宿主包扫描**成功**但排除名单**为空** ⇒ 那 30 个真宿主工具**一个都不许剪**'
      + '（规则②按「归属包名前缀 @deepseek-ai/」豁免，不依赖那份可能为空的名单）',
      missing.length === 0,
      `保留 ${Object.keys(HOST_BUNDLED_30).length - missing.length}/${Object.keys(HOST_BUNDLED_30).length}；被剪的：${JSON.stringify(missing)}`);

    const withUninstalled = await u3Run({
      hostPackageTools: {},
      ownerExtra: { [UNINSTALLED_PROFILE_TOOL]: UNINSTALLED_PROFILE_PKG },
    });
    check('⑲-U3b ★★ 反面对照：**已卸载的 profile 包**（owner=dsh-harness-one，不是 @deepseek-ai/*）'
      + '照样被剪（豁免只给宿主自带包，不把 feishu_doc_read 放回来）',
      !withUninstalled.includes(UNINSTALLED_PROFILE_TOOL) && withUninstalled.includes('read'),
      JSON.stringify(withUninstalled).slice(0, 300));
  }

  // ── 页面侧：「已移除」徽标只认**完整注册表**（t5 的第二个概念不许顶替它）。
  applyLiveOwnership(t5Body.ownership);
  const t5Table = currentToolTable();
  check('⑲.6 ★★★ 存在但当前看不见的工具**不标「已移除」**（判据 = 完整注册表）',
    isRemovedTool(GLOBAL_UNSEEN, t5Table) === false,
    JSON.stringify([...t5Table.names]));
  check('⑲.7 ★★★ 会话层里那个工具**不标「已移除」**（它存在，只是当前没被借的会话看见）',
    isRemovedTool(SESSION_ONLY, t5Table) === false,
    JSON.stringify([...t5Table.names]));
  check('⑲.8 ★★★ 真不在宿主注册表里的工具**仍然标「已移除」**（ops_* 那一类）',
    isRemovedTool('t5_never_registered_tool', t5Table) === true,
    JSON.stringify([...t5Table.names]));
}

printConclusion();
process.exit(failures === 0 ? 0 : 1);
