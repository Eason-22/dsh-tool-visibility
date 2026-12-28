#!/usr/bin/env node
/**
 * scripts/verify-route-admit.mjs —— 宿主准入层（门锁）的自检（2026-12-10）。
 *
 * 这条验证证明什么：
 *   ① **有会话**的请求（宿主那道闸放行）⇒ 正常走通，返回原本的成功响应；
 *   ② **没有会话**的请求（闸给 401/403）⇒ **必须被拒**，而且**一个字都没写**；
 *   ③ **拿不到闸**（宿主没有 connection 服务）⇒ 503，不是 200；
 *   ④ 拒绝时**根本没走到写配置那段逻辑**（假宿主把每一个被调过的方法都记下来）；
 *   ⑤ **反向检验**：把门锁那段代码删掉 ⇒ ②③ 那些断言**必须变红**（证明断言不是空转）。
 *
 * 为什么要有这条（2026-12-10，市场维护者在 PR #22000 合并后加的警示）：
 *   本插件的设置路由是注册在**裸 webServer** 上的 exact 路由，
 *   而宿主自己那道 Host/Origin + 浏览器登录围栏**长在 /api 前缀上** ⇒ **它根本看不到这条路由**
 *   ⇒ **任何能访问端口的人都能读设置、改配置**。
 *   修法不是自己造第二套登录，而是**去问宿主已经在跑的那一道**
 *   （`connection.requestRejection(request)`：403/401 = 拒绝，undefined = 放行）。
 *
 * ★ 口径一句话：**宿主不认这个请求 ⇒ 这条路一个字都不许动**。
 *   拿不到闸也一样：没人能判定准不准 ⇒ 宁可拒绝（503），不裸放行。
 *
 * ★ 每条断言都能说明「门锁被删掉它就会红」——
 *   ⑤ 那段把这句话**当场证出来**（不是嘴上说）。
 *
 * 安全约束：只读脚本 —— 只往系统临时目录写一个变异副本（⑤用），不碰仓库、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import { registerSettingsRoute } from '../lib/settings-route.js';
// ★ 统计路由（第二条裸 webServer 路由）也接了同一套门锁 —— 这里直接验它。
import { createStatsRouteHandler } from '../lib/index.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-route-admit.mjs' });


const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` —— ${detail}`}`);
  if (!ok) failures += 1;
};

/* ── mock：最小 HTTP req / res（与 verify-settings-route.mjs 同一套形状）─────── */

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
    /** ★ 有几个监听者（证明「拒绝时连 body 都没读」）。 */
    listenerCount(event) {
      return (listeners.get(event) || []).length;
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

/**
 * 自检用的**临时数据目录**（诊断读数落这儿，退出前删掉）。
 *
 * ★★ 为什么必须有（2026-12-13，审查 F1）：设置路由注册时会往
 *   `<dataDir>/settings-route-diag.json` 落一份诊断读数。不给 dataDir ⇒
 *   它按默认口径写到**生产目录**（`~/.dsh/storages/dsh-tool-visibility`），
 *   把真机那份诊断覆盖成自检的**假读数** ⇒ 真机排查时看到的是假数据。
 *   ⇒ 自检一律指到临时目录（绝不碰生产目录）。
 */
const SELF_CHECK_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'toolvis-route-admit-'));
process.on('exit', () => {
  try { fs.rmSync(SELF_CHECK_DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
});

/* ── mock：一个像样的宿主 ctx（webServer / configEditor / tools / connection）── */

/**
 * 假宿主：**宿主那道闸**也做成可注入的（宿主有两代锁，见 opts.lock）。
 *
 * ★ `calls` 记下每一个被调过的写路径方法（entries / edit）——
 *   「拒绝时没走到写配置那段逻辑」这条断言就是靠它（不是靠「配置没变」间接猜）。
 *
 * @param {object} [opts]
 * @param {Function} [opts.gate] 宿主那道闸：老锁返回 undefined = 放行、数字 = 拒绝；
 *        新锁返回 { rejection: 状态码 } = 拒绝、{ peer: … } = 放行
 * @param {boolean} [opts.withConnection] 宿主有没有 connection 服务（false = 没有闸）
 * @param {'old'|'new'|'both'|'none'} [opts.lock] 宿主给的是哪把锁：
 *        old = 只有 connection.requestRejection（宿主第一代）
 *        new = 只有 connection.admit（宿主第二代）
 *        both = 两把都有（应当老锁优先）
 *        none = connection 服务在，但两把锁都没有
 * @param {Function} [opts.gateOld] lock='both' 时老锁的返回值（默认用 gate）
 * @param {Function} [opts.gateNew] lock='both' 时新锁的返回值（默认用 gate）
 */
function makeHost({ gate = () => undefined, withConnection = true, lock = 'old', gateOld, gateNew } = {}) {
  const opts_gateOld = gateOld;
  const opts_gateNew = gateNew;
  const calls = [];
  const editCalls = [];
  const registered = [];
  const warns = [];
  const entry = {
    options: {
      id: 'dsh-tool-visibility',
      config: { hiddenTools: [], narrow: true },
    },
  };
  const editor = {
    entries: () => {
      calls.push('entries');
      return [entry];
    },
    edit: async (target, updater) => {
      calls.push('edit');
      const next = updater(target.options.config);
      editCalls.push({ entry: target, next });
      target.options.config = { ...target.options.config, ...next };
    },
  };
  const webServer = { register: (route) => { registered.push(route); } };
  // ★ 宿主给的是哪把锁：老锁 requestRejection / 新锁 admit / 两把都有 / 两把都没有
  const oldGate = typeof (opts_gateOld ?? gate) === 'function' ? (opts_gateOld ?? gate) : () => undefined;
  const newGate = typeof (opts_gateNew ?? gate) === 'function' ? (opts_gateNew ?? gate) : () => undefined;
  const oldLock = { requestRejection: oldGate };
  const newLock = { admit: newGate };
  let connection = null;
  if (withConnection) {
    if (lock === 'old') connection = oldLock;
    else if (lock === 'new') connection = newLock;
    else if (lock === 'both') connection = { ...oldLock, ...newLock };
    else connection = {};
  }
  const ctx = {
    get: (key) => {
      if (key === 'configEditor') return editor;
      if (key === 'webServer') return webServer;
      if (key === 'connection') return connection;
      return undefined;
    },
    fiber: { entry },
    effect: (fn) => { fn(); return () => {}; },
    logger: { warn: () => {}, info: () => {} },
    tools: { schemas: () => [{ name: 'ops_bash' }] },
  };
  return { ctx, editor, entry, calls, editCalls, registered, warns, connection };
}

/**
 * 把路由挂到假宿主上，返回它的 handler。
 * ★ warn 会被**记进 host.warns**（门锁缺失那条日志的内容要拿来断言）。
 *
 * ★★ 2026-12-13（t9，审查 F1）：自检**一律写临时目录** ——
 *   设置路由在注册那一刻会往 `<dataDir>/settings-route-diag.json` 落一份诊断读数。
 *   不给 dataDir ⇒ 它会按默认口径写到**生产目录**（`~/.dsh/storages/dsh-tool-visibility`）
 *   ⇒ 把自检的**假读数**盖掉真机那份诊断（真机排查时看到的就是假数据）。
 *   ⇒ 这里统一给一个**临时目录**，并在退出前删掉。
 */
function mount(host, register = registerSettingsRoute) {
  register({
    ctx: host.ctx,
    current: { hiddenTools: [] },
    packageName: 'dsh-tool-visibility',
    // ★ 自检的诊断一律落临时目录（绝不碰生产目录）。
    dataDir: SELF_CHECK_DATA_DIR,
    warn: (...args) => { host.warns.push(String(args[0] ?? '')); },
    info: () => {},
  });
  return host.registered[0].handler;
}

async function post(handler, changes = { hiddenTools: ['ops_bash'] }) {
  const req = makeReq({ method: 'POST', headers: { 'content-type': 'application/json' } });
  const res = makeRes();
  handler(req, res);
  req.feed(JSON.stringify({ changes }));
  await tick();
  return res;
}

async function get(handler) {
  const req = makeReq({ method: 'GET', headers: {} });
  const res = makeRes();
  handler(req, res);
  await tick();
  return res;
}

/** POST 并把 req 一起带回来（要断言「连 body 都没读」）。 */
async function postWithReq(handler, changes = { hiddenTools: ['ops_bash'] }) {
  const req = makeReq({ method: 'POST', headers: { 'content-type': 'application/json' } });
  const res = makeRes();
  handler(req, res);
  req.feed(JSON.stringify({ changes }));
  await tick();
  return { res, req };
}

/* ═══════════════ ① 有会话 ⇒ 正常走通（返回原本的成功响应）══════════════════ */

console.log('');
console.log('① 有会话（宿主那道闸放行）：照旧走通，返回原本的成功响应');

const admitted = makeHost({ gate: () => undefined });
const admittedHandler = mount(admitted);

const admittedGet = await get(admittedHandler);
check('①.1 GET 200', admittedGet.statusCode === 200, `${admittedGet.statusCode} ${admittedGet.body}`);
check('①.2 GET 的回包结构没变（ok / value / routeRegistered / ownership / restrictableNames）',
  admittedGet.json().ok === true
  && admittedGet.json().routeRegistered === true
  && admittedGet.json().value && typeof admittedGet.json().value === 'object'
  && admittedGet.json().ownership && typeof admittedGet.json().ownership === 'object'
  && 'restrictableNames' in admittedGet.json(),
  admittedGet.body);

const admittedPost = await post(admittedHandler);
check('①.3 POST 200', admittedPost.statusCode === 200, `${admittedPost.statusCode} ${admittedPost.body}`);
check('①.4 成功响应结构没变（ok / value / routeRegistered）',
  admittedPost.json().ok === true
  && admittedPost.json().routeRegistered === true
  && admittedPost.json().value && typeof admittedPost.json().value === 'object',
  admittedPost.body);
check('①.5 写盘照旧走 configEditor.edit（恰好一次）',
  admitted.editCalls.length === 1, String(admitted.editCalls.length));

/* ═══════════════ ② 没有会话 ⇒ 被拒，且一个字都没写 ═════════════════════════ */

console.log('');
console.log('② 没有会话（宿主那道闸给 401）：必须被拒，而且一个字都没写');

const noSession = makeHost({ gate: () => 401 });
const noSessionHandler = mount(noSession);

check('②.0 ★ 假宿主的 connection 上**只有老锁** requestRejection（没有 admit）',
  Object.keys(noSession.connection).join(',') === 'requestRejection',
  `connection 上的字段：${Object.keys(noSession.connection).join(',')}`);

const { res: rejectedPost, req: rejectedReq } = await postWithReq(noSessionHandler);
check('②.1 状态码就是宿主给的 401', rejectedPost.statusCode === 401, `${rejectedPost.statusCode} ${rejectedPost.body}`);
check('②.2 回包是最小 JSON（ok:false + 一个错误码 + 中文说明）',
  rejectedPost.json().ok === false
  && typeof rejectedPost.json().error === 'string'
  && /[一-龥]/.test(String(rejectedPost.json().detail)),
  rejectedPost.body);
check('②.3 ★ 一个字都没写（configEditor.edit 一次都没被调）',
  noSession.editCalls.length === 0, String(noSession.editCalls.length));
check('②.4 ★ 根本没走到写配置那段逻辑（连 entries 都没被调过）',
  noSession.calls.length === 0, JSON.stringify(noSession.calls));
check('②.7 ★ 连请求 body 都没读（req.on("data") 注册次数 = 0）',
  rejectedReq.listenerCount('data') === 0, String(rejectedReq.listenerCount('data')));

const rejectedGet = await get(noSessionHandler);
check('②.5 GET 也被拒（读也不给）', rejectedGet.statusCode === 401, `${rejectedGet.statusCode} ${rejectedGet.body}`);
check('②.6 ★ GET 没泄露任何配置',
  !/hiddenTools/.test(rejectedGet.body) && !/"value"/.test(rejectedGet.body), rejectedGet.body);

/* ═══════════════ ③ 403（来源不可信）⇒ 同样被拒 ═══════════════════════════ */

console.log('');
console.log('③ 没有会话（宿主那道闸给 403，来源不可信）：同样被拒');

const untrusted = makeHost({ gate: () => 403 });
const untrustedHandler = mount(untrusted);

const forbiddenPost = await post(untrustedHandler);
check('③.1 状态码就是宿主给的 403', forbiddenPost.statusCode === 403, `${forbiddenPost.statusCode} ${forbiddenPost.body}`);
check('③.2 ★ 一个字都没写', untrusted.editCalls.length === 0, String(untrusted.editCalls.length));
check('③.3 ★ 根本没走到写配置那段逻辑',
  untrusted.calls.length === 0, JSON.stringify(untrusted.calls));

/* ═══════════════ ④ 拿不到闸 ⇒ 503，不裸放行 ═══════════════════════════════ */

console.log('');
console.log('④ 拿不到闸（宿主没有 connection 服务）：503 拒绝，不是 200');

const noGate = makeHost({ withConnection: false });
const noGateHandler = mount(noGate);

const noGatePost = await post(noGateHandler);
check('④.1 状态码是 503（**不是** 200）', noGatePost.statusCode === 503, `${noGatePost.statusCode} ${noGatePost.body}`);
check('④.2 错误码是 no-host-gate', noGatePost.json().error === 'no-host-gate', noGatePost.body);
check('④.3 回包里有明确原因（中文说明）',
  /[一-龥]/.test(String(noGatePost.json().detail)) && String(noGatePost.json().detail).length > 5,
  noGatePost.body);
check('④.4 ★ 一个字都没写', noGate.editCalls.length === 0, String(noGate.editCalls.length));
const noGateGet = await get(noGateHandler);
check('④.5 GET 也是 503（读也不放行）', noGateGet.statusCode === 503, `${noGateGet.statusCode} ${noGateGet.body}`);

/* ═══════════════ ⑤ 反向检验：门锁被删 ⇒ 上面那些断言必红 ══════════════════ */

console.log('');
console.log('⑤ 反向检验：把门锁那几行删掉，同样的请求就畅通无阻（证明上面那些断言钉的真是门锁）');

const GATE_BLOCK_START = '    // ★★★ 宿主准入层';
const GATE_BLOCK_END = '    if (!isLoopback(req))';

/**
 * 造一个「门锁被删掉」的变异副本（只写系统临时目录，不碰仓库）。
 * @returns {{dir?: string, error?: string}}
 */
function buildMutant() {
  const source = path.join(REPO, 'lib', 'settings-route.js');
  const src = fs.readFileSync(source, 'utf8');
  const start = src.indexOf(GATE_BLOCK_START);
  const end = src.indexOf(GATE_BLOCK_END);
  if (start === -1) return { error: '没找到门锁那段代码的起点（实现改了？变异没做成 ⇒ 断言会空转）' };
  if (end === -1 || end <= start) return { error: '没找到门锁那段代码的终点（实现改了？变异没做成 ⇒ 断言会空转）' };
  const mutated = src.slice(0, start) + src.slice(end);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolvis-route-admit-'));
  fs.cpSync(path.join(REPO, 'lib'), path.join(dir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'lib', 'settings-route.js'), mutated);
  return { dir };
}

const mutant = buildMutant();
check('⑤.1 变异副本造出来了（门锁那段真的被删掉）', !mutant.error, mutant.error || 'ok');

if (!mutant.error) {
  const mutantModule = await import(pathToFileURL(path.join(mutant.dir, 'lib', 'settings-route.js')).href);
  const mutantHost = makeHost({ gate: () => 401 });
  const mutantHandler = mount(mutantHost, mutantModule.registerSettingsRoute);
  const mutantPost = await post(mutantHandler);
  check('⑤.2 ★ 删掉门锁后，「没有会话」的请求拿到了 200（⇒ ②.1 那条断言会红）',
    mutantPost.statusCode === 200, `${mutantPost.statusCode} ${mutantPost.body}`);
  check('⑤.3 ★ 删掉门锁后，配置真的被写了（⇒ ②.3 / ②.4 那两条断言会红）',
    mutantHost.editCalls.length === 1 && mutantHost.calls.length > 0,
    `edit=${mutantHost.editCalls.length} calls=${JSON.stringify(mutantHost.calls)}`);

  const mutantNoGate = makeHost({ withConnection: false });
  const mutantNoGateHandler = mount(mutantNoGate, mutantModule.registerSettingsRoute);
  const mutantNoGatePost = await post(mutantNoGateHandler);
  check('⑤.4 ★ 删掉门锁后，没有闸也照样放行 200（⇒ ④.1 那条断言会红）',
    mutantNoGatePost.statusCode === 200, `${mutantNoGatePost.statusCode} ${mutantNoGatePost.body}`);

  fs.rmSync(mutant.dir, { recursive: true, force: true });
}

/* ═══════════════ ⑥ 版本范围只有一个来源（现读 package.json 的 engines.dsh）══ */

console.log('');
console.log('⑥ 版本范围只有一个来源：现读 package.json 的 engines.dsh，代码里不写死任何版本号');

// ★ 这里是**现读**：脚本里不写死任何一个版本号（写死了这条断言就白写）。
const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
const engineRange = pkg?.engines?.dsh;
check('⑥.1 package.json 里确实有 engines.dsh（这条断言才有东西可对）',
  typeof engineRange === 'string' && engineRange.trim() !== '',
  JSON.stringify(pkg?.engines));

/** 文案里出现的所有版本号（x.y.z 形态）。 */
const versionTokens = (text) => [...new Set(String(text).match(/\d+\.\d+\.\d+/g) || [])];

// 门锁缺失时那条 warn（内容现读一次 engines.dsh 写进去）
const warnHost = makeHost({ withConnection: false });
const warnHandler = mount(warnHost);
await post(warnHandler);
const gateWarn = warnHost.warns.find((w) => w.includes('准入闸')) || '';

check('⑥.2 门锁缺失时确实 warn 了（前提）', gateWarn !== '', JSON.stringify(warnHost.warns));
check('⑥.3 ★ warn 文本里出现的版本范围 === package.json 里 engines.dsh 的原值',
  gateWarn.includes(engineRange), `${gateWarn}（要找的是 ${engineRange}）`);
const extraVersions = versionTokens(gateWarn).filter((v) => !engineRange.includes(v));
check('⑥.4 ★ warn 文本里没有 engines.dsh 之外的版本号（不许出现第二个来源）',
  extraVersions.length === 0, `多出来的：${extraVersions.join('、')}`);

/* ── 退化路径：读不到 package.json / engines.dsh 缺失 ⇒ 不抛错、文案不给版本号 ── */
/* ★ 用**临时副本**做（一个字节都不碰仓库）：把 lib/ 拷到临时目录，根下**不放** package.json。 */

const degradeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolvis-route-degrade-'));
fs.cpSync(path.join(REPO, 'lib'), path.join(degradeDir, 'lib'), { recursive: true });
const noPkgModule = await import(pathToFileURL(path.join(degradeDir, 'lib', 'settings-route.js')).href);
check('⑥.5 ★ 根下没有 package.json 时模块照样能加载（不许因此加载失败）',
  typeof noPkgModule.readHostEngineRange === 'function', '导入失败');
check('⑥.6 ★ 没有 package.json 时 readHostEngineRange() 返回 undefined（不抛错）',
  noPkgModule.readHostEngineRange() === undefined, String(noPkgModule.readHostEngineRange()));
const degradedText = noPkgModule.describeHostRequirement();
check('⑥.7 ★ 退化文案里不含任何版本号',
  versionTokens(degradedText).length === 0, degradedText);
check('⑥.8 ★ 退化文案仍然说清了版本范围去哪儿看',
  degradedText.includes('engines.dsh'), degradedText);
fs.rmSync(degradeDir, { recursive: true, force: true });

// engines.dsh 缺失（package.json 在，但里面没有 engines.dsh）
const noEnginesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolvis-route-degrade2-'));
fs.cpSync(path.join(REPO, 'lib'), path.join(noEnginesDir, 'lib'), { recursive: true });
fs.writeFileSync(
  path.join(noEnginesDir, 'package.json'),
  JSON.stringify({ name: 'dsh-tool-visibility', version: '0.0.0', type: 'module' }),
);
const noEnginesModule = await import(pathToFileURL(path.join(noEnginesDir, 'lib', 'settings-route.js')).href);
check('⑥.9 ★ engines.dsh 缺失时返回 undefined（不抛错）',
  noEnginesModule.readHostEngineRange() === undefined, String(noEnginesModule.readHostEngineRange()));
check('⑥.10 ★ engines.dsh 缺失时文案退化成不含版本号的说明',
  versionTokens(noEnginesModule.describeHostRequirement()).length === 0,
  noEnginesModule.describeHostRequirement());
fs.rmSync(noEnginesDir, { recursive: true, force: true });

/* ── 敏感性证明：这个断言不是「碰巧对」，而是**真的现读** ────────────────── */
/* ★ 再造一个临时副本：它的 package.json 里 engines.dsh 换成**别的**值。
 *   副本里的那条 warn 必须显示**副本那份**的值（而不是本仓的值、也不是某个写死的版本）。
 *   ⇒ 如果哪天有人把版本号写回代码里，这条断言当场变红。 */

const otherRange = '>=7.7.7-0 <7.7.8-0';
const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolvis-route-otherrange-'));
fs.cpSync(path.join(REPO, 'lib'), path.join(otherDir, 'lib'), { recursive: true });
fs.writeFileSync(
  path.join(otherDir, 'package.json'),
  JSON.stringify(
    { name: 'dsh-tool-visibility', version: '0.0.0', type: 'module', engines: { dsh: otherRange } },
    null,
    2,
  ),
);
const otherModule = await import(pathToFileURL(path.join(otherDir, 'lib', 'settings-route.js')).href);
const otherHost = makeHost({ withConnection: false });
const otherHandler = mount(otherHost, otherModule.registerSettingsRoute);
await post(otherHandler);
const otherWarn = otherHost.warns.find((w) => w.includes('准入闸')) || '';
check('⑥.11 ★ ★ 版本范围是**现读**的：副本 package.json 写了别的范围，warn 就显示那个范围',
  otherWarn.includes(otherRange), `${otherWarn}（要找的是 ${otherRange}）`);
check('⑥.12 ★ warn 显示的是副本那份范围，不是本仓的（没被写死的那份盖住）',
  !otherWarn.includes(engineRange), otherWarn);
fs.rmSync(otherDir, { recursive: true, force: true });

/* ── 源码里不许出现任何写死的版本号（127.0.0.1 是回环字面量，不算） ────── */

const routeSrc = fs.readFileSync(path.join(REPO, 'lib', 'settings-route.js'), 'utf8')
  // ★ 先把回环字面量剔掉（它们是 IP，不是版本号）
  .replace(/::ffff:127\.0\.0\.1/g, '')
  .replace(/127\.0\.0\.1/g, '');
const hardcoded = versionTokens(routeSrc);
check('⑥.13 ★ lib/settings-route.js 里没有任何写死的版本号（版本范围只有一个来源）',
  hardcoded.length === 0, `写死的：${hardcoded.join('、')}`);

/* ═══════════════ ⑦ 断言有牙：把版本写死回实现 ⇒ ⑥ 那几条当场变红 ═══════ */

console.log('');
console.log('⑦ 断言有牙：造一份「把版本号写死回实现」的副本 ⇒ ⑥.3 / ⑥.13 那几条当场变红');

const hardDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolvis-route-hardcoded-'));
fs.cpSync(path.join(REPO, 'lib'), path.join(hardDir, 'lib'), { recursive: true });
// ★ 副本的 package.json 与本仓**一模一样**（同一个 engines.dsh）——
//   于是「差别」只剩一处：代码把版本写死了。
fs.writeFileSync(
  path.join(hardDir, 'package.json'),
  JSON.stringify({ name: pkg.name, version: pkg.version, type: 'module', engines: pkg.engines }, null, 2),
);
const hardSrcPath = path.join(hardDir, 'lib', 'settings-route.js');
const hardSrc = fs.readFileSync(hardSrcPath, 'utf8')
  .replace('${describeHostRequirement()}', '宿主需要 DSH >=1.2.3');
if (hardSrc === fs.readFileSync(hardSrcPath, 'utf8')) {
  check('⑦.1 变异副本造出来了（版本被写死）', false, '没找到要替换的那处（实现改了？）');
} else {
  check('⑦.1 变异副本造出来了（版本被写死）', true);
  fs.writeFileSync(hardSrcPath, hardSrc);
  const hardModule = await import(pathToFileURL(hardSrcPath).href);
  const hardHost = makeHost({ withConnection: false });
  const hardHandler = mount(hardHost, hardModule.registerSettingsRoute);
  await post(hardHandler);
  const hardWarn = hardHost.warns.find((w) => w.includes('准入闸')) || '';

  check('⑦.2 ★ 写死时 warn 里显示的是**写死的那个版本**，不是 package.json 里的',
    hardWarn.includes('>=1.2.3') && !hardWarn.includes(engineRange), hardWarn);
  check('⑦.3 ★ ⇒ ⑥.3「warn 的版本范围 === engines.dsh 原值」在写死时**会红**',
    !hardWarn.includes(engineRange), hardWarn);
  const hardTokens = versionTokens(hardSrc.replace(/::ffff:127\.0\.0\.1/g, '').replace(/127\.0\.0\.1/g, ''));
  check('⑦.4 ★ ⇒ ⑥.13「源码里没有写死的版本号」在写死时**也会红**',
    hardTokens.length > 0, `抓到的：${hardTokens.join('、')}`);
}
fs.rmSync(hardDir, { recursive: true, force: true });

/* ═══════════════ ⑧ 全仓扫描：宿主版本要求只有一个来源 ═════════════════════ */

console.log('');
console.log('⑧ 全仓扫描：哪些地方写了宿主版本要求，逐处对 engines.dsh');

// ★ 扫描面（2026-12-27 t15 / F6）：⑧ 只扫 **git 跟踪的文件**（git ls-files --cached），本地与 CI 同一口径。
//   之前递归扫整个工作区，会把被 .gitignore 忽略的本地归档/副产物也当成源码：
//     · .agents/worktrees/… 工作树副本（2026-12-13 真机）
//     · .agent-teams/archive/… 历史 team/inbox JSON 里抄过 engines.dsh 字样（2026-12-27 真机）
//     · npm install 生成的 package-lock.json
//   ⇒ 本地长期假红、CI 却绿，真正出问题时反而被噪声掩盖。
//   只有 git 不可用时才退回递归扫工作区，并明确跳过 .agents/.agent-teams 等非源码目录（兜底路径）。
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.agents', '.agent-teams']);
const MAX_BYTES = 4 * 1024 * 1024;

/** 递归列出仓库里的文本文件（仅在 git ls-files 不可用时兜底；跳过 node_modules/.git/.agents/.agent-teams 等）。 */
function walkTextFiles(root, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkTextFiles(full, out);
    } else if (entry.isFile()) {
      try {
        if (fs.statSync(full).size <= MAX_BYTES) out.push(full);
      } catch { /* 读不到就当没有 */ }
    }
  }
  return out;
}

/** 仅列 git 跟踪且在磁盘上仍是普通文件的文本文件（≤ MAX_BYTES）；git 不可用时返回 null 走兜底。 */
function listGitTrackedTextFiles(root) {
  let raw = '';
  try {
    raw = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60000,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return null;
  }
  const files = [];
  for (const relPath of raw.split('\0')) {
    if (!relPath) continue;
    const full = path.join(root, ...relPath.split('/'));
    try {
      const stat = fs.lstatSync(full);
      if (stat.isFile() && stat.size <= MAX_BYTES) files.push(full);
    } catch { /* 已删除/不可读的跟踪文件跳过 */ }
  }
  return files;
}

const rel = (file) => path.relative(REPO, file).split(path.sep).join('/');
const engineLiteralHits = [];
const hostVersionMentions = [];
/** 每一处「写了版本号」的行，连同它与 engines.dsh 的关系。 */
const versionLines = [];
const trackedScanFiles = listGitTrackedTextFiles(REPO);
const scanFiles = trackedScanFiles ?? walkTextFiles(REPO);
console.log(`   —— 扫描范围：${trackedScanFiles ? `git ls-files 跟踪文件（${trackedScanFiles.length} 个；与 CI 同一口径）` : `git 不可用，退回工作区递归（${scanFiles.length} 个）`}`);
for (const file of scanFiles) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
  // ★ 记住「当前这一项的 label」：Issue 模板里 placeholder 属于它上面那个 label
  let lastLabel = '';
  text.split('\n').forEach((line, index) => {
    const labelMatch = line.match(/label:\s*(.+)$/);
    if (labelMatch) lastLabel = labelMatch[1].trim();
    const where = `${rel(file)}:${index + 1}`;
    if (engineRange && line.includes(engineRange)) engineLiteralHits.push(where);
    if (/宿主需要|宿主版本|engines\.dsh|DSH\s*[≥>]/.test(line)) {
      hostVersionMentions.push(`${where}  ${line.trim().slice(0, 120)}`);
    }
    // ★ 这一行写了版本号吗？写了就判它与 engines.dsh 的关系
    const tokens = versionTokens(line.replace(/::ffff:127\.0\.0\.1/g, '').replace(/127\.0\.0\.1/g, ''));
    if (tokens.length === 0) return;
    // ★ 只把**真在讲宿主版本**的行当宿主版本提法（别把插件包名里的 dsh-*、本插件自己的版本号算进来）
    const hostWording = /宿主版本|宿主需要|DSH\s*版本|engines\.dsh|DSH\s*[≥>]|需要\s*DSH/.test(line);
    const templatePlaceholder = where.includes('ISSUE_TEMPLATE') && /placeholder/.test(line)
      && /DSH/.test(lastLabel);
    const isSelfFixture = where.startsWith('scripts/verify-route-admit.mjs');
    let verdict;
    if (isSelfFixture) {
      verdict = '本脚本的测试夹具（故意的假值，不是宿主要求）';
    } else if (engineRange && line.includes(engineRange)) {
      verdict = '一致（这一行就是 engines.dsh 本身 —— 唯一来源）';
    } else if (hostWording) {
      verdict = '⚠ 与 engines.dsh 不一致（这一行在讲宿主版本，但版本号不是 engines.dsh 的那个）——请队长裁决';
    } else if (templatePlaceholder) {
      verdict = '⚠ 宿主版本示例值（Issue 模板让填表人写的 DSH 版本）——不在 engines.dsh 范围内，请队长裁决';
    } else {
      verdict = '不是宿主要求（别的语境：插件包版本 / 本插件版本 / 工具版本等）';
    }
    versionLines.push(`${where}  [${tokens.join('、')}] ${verdict}  ${line.trim().slice(0, 100)}`);
  });
}

console.log(`   —— engines.dsh 的值（${engineRange}）在全仓出现在这些地方：`);
for (const hit of engineLiteralHits) console.log(`      ${hit}`);
console.log('   —— 全仓每一处写了版本号的行，以及它与 engines.dsh 是否一致：');
for (const line of versionLines) console.log(`      ${line}`);
console.log('   —— 提到宿主版本但没写版本号的地方（不与 engines.dsh 冲突）：');
for (const mention of hostVersionMentions) console.log(`      ${mention}`);

check('⑧.1 ★ engines.dsh 的值在全仓**只有一处**（package.json 本身）——没有第二个来源',
  engineLiteralHits.length === 1 && engineLiteralHits[0].startsWith('package.json:'),
  JSON.stringify(engineLiteralHits));
const libHardcoded = hostVersionMentions.filter((m) => m.startsWith('lib/'))
  .filter((m) => /DSH\s*[≥>]=?\s*\d/.test(m));
check('⑧.2 ★ lib/ 下没有任何写死的宿主版本提法（DSH + 具体版本号）',
  libHardcoded.length === 0, JSON.stringify(libHardcoded));
const conflicts = versionLines.filter((l) => l.includes('⚠'));
console.log(`   —— 与 engines.dsh **不一致**的版本提法：${conflicts.length} 处`);
for (const conflict of conflicts) console.log(`      ${conflict}`);

/* ═══════════════ ⑨ 宿主第二代授权层：connection.admit ═════════════════════ */

console.log('');
console.log('⑨ 新锁（宿主第二代授权层：connection.admit）：门锁同样生效');

// admit 说 { rejection: 401 } ⇒ 401
const new401 = makeHost({ lock: 'new', gate: () => ({ rejection: 401 }) });
// ★ 与 ②.0 对称：证明这个假宿主**没有老锁**，下面这些读数只可能来自新锁（否则断言空转）。
check('⑨.0 ★ 假宿主的 connection 上**只有新锁** admit（没有老的 requestRejection）',
  Object.keys(new401.connection).join(',') === 'admit',
  `connection 上的字段：${Object.keys(new401.connection).join(',')}`);
const new401Out = await postWithReq(mount(new401));
check('⑨.1 admit 说 {rejection:401} ⇒ 答复 401', new401Out.res.statusCode === 401,
  `${new401Out.res.statusCode} ${new401Out.res.body}`);
check('⑨.2 ★ 一个字都没写', new401.editCalls.length === 0, String(new401.editCalls.length));
check('⑨.3 ★ 根本没走到写配置那段逻辑', new401.calls.length === 0, JSON.stringify(new401.calls));
check('⑨.4 ★ 连请求 body 都没读（data 监听者 0 个）', new401Out.req.listenerCount('data') === 0,
  String(new401Out.req.listenerCount('data')));

// admit 说 { rejection: 403 } ⇒ 403
const new403 = makeHost({ lock: 'new', gate: () => ({ rejection: 403 }) });
const new403Res = await post(mount(new403));
check('⑨.5 admit 说 {rejection:403} ⇒ 答复 403', new403Res.statusCode === 403,
  `${new403Res.statusCode} ${new403Res.body}`);
check('⑨.6 ★ 一个字都没写', new403.editCalls.length === 0, String(new403.editCalls.length));

// admit 说 { peer: … } ⇒ 放行，正常读写
const newPeer = makeHost({ lock: 'new', gate: () => ({ peer: { id: 'peer-1' } }) });
const newPeerHandler = mount(newPeer);
const newPeerGet = await get(newPeerHandler);
check('⑨.7 admit 说 {peer:…} ⇒ 放行，GET 200', newPeerGet.statusCode === 200,
  `${newPeerGet.statusCode} ${newPeerGet.body}`);
const newPeerPost = await post(newPeerHandler);
check('⑨.8 放行后 POST 200', newPeerPost.statusCode === 200, `${newPeerPost.statusCode} ${newPeerPost.body}`);
check('⑨.9 放行后写盘照旧走 configEditor.edit（恰好一次）', newPeer.editCalls.length === 1,
  String(newPeer.editCalls.length));

// 两把锁都有 ⇒ 老锁优先
const bothLocks = makeHost({ lock: 'both', gateOld: () => 401, gateNew: () => ({ rejection: 403 }) });
const bothRes = await post(mount(bothLocks));
check('⑨.10 ★ 两把锁都有 ⇒ 老锁优先（老锁的 401 生效，不是新锁的 403）',
  bothRes.statusCode === 401, `${bothRes.statusCode} ${bothRes.body}`);

// admit 返回不认识的形状 ⇒ fail-closed（拒绝，不是放行）
const weirdAdmit = makeHost({ lock: 'new', gate: () => ({ what: 'ever' }) });
const weirdRes = await post(mount(weirdAdmit));
check('⑨.11 ★ admit 返回不认识的形状 ⇒ 拒绝（403），不许当成放行',
  weirdRes.statusCode === 403, `${weirdRes.statusCode} ${weirdRes.body}`);
check('⑨.12 ★ 一个字都没写', weirdAdmit.editCalls.length === 0, String(weirdAdmit.editCalls.length));

// admit 自己抛错 ⇒ fail-closed（403）
const throwingAdmit = makeHost({ lock: 'new', gate: () => { throw new Error('host bug'); } });
const throwingRes = await post(mount(throwingAdmit));
check('⑨.13 ★ admit 抛错 ⇒ 拒绝（403），不许当成放行', throwingRes.statusCode === 403,
  `${throwingRes.statusCode} ${throwingRes.body}`);
check('⑨.14 ★ 一个字都没写', throwingAdmit.editCalls.length === 0, String(throwingAdmit.editCalls.length));

// connection 服务在，但两把锁都没有 ⇒ 503（fail-closed 不许放松）
const noLockAtAll = makeHost({ lock: 'none' });
const noLockRes = await post(mount(noLockAtAll));
check('⑨.15 两把锁都没有 ⇒ 503 no-host-gate', noLockRes.statusCode === 503
  && noLockRes.json().error === 'no-host-gate', `${noLockRes.statusCode} ${noLockRes.body}`);
check('⑨.16 ★ 一个字都没写', noLockAtAll.editCalls.length === 0, String(noLockAtAll.editCalls.length));

/* ═══════════════ ⑩ fail-closed：只有 undefined / null 才放行 ═══════════════ */

console.log('');
console.log('⑩ fail-closed：闸的返回值只要不是 undefined / null，一律当拒绝');

const nonNumeric = [
  ['字符串', 'nope'],
  ['对象', { rejection: 401 }],
  ['true', true],
  ['数字 200', 200],
  ['数字 0', 0],
];
for (const [label, value] of nonNumeric) {
  const host = makeHost({ lock: 'old', gate: () => value });
  const res = await post(mount(host));
  check(`⑩ 闸返回${label} ⇒ 拒绝（403），不许当成放行`, res.statusCode === 403,
    `${res.statusCode} ${res.body}`);
  check(`⑩ 闸返回${label} ⇒ 一个字都没写`, host.editCalls.length === 0, String(host.editCalls.length));
}

for (const [label, value] of [['undefined', undefined], ['null', null]]) {
  const host = makeHost({ lock: 'old', gate: () => value });
  const res = await post(mount(host));
  check(`⑩ 闸返回${label} ⇒ 放行（唯一的放行条件）`, res.statusCode === 200,
    `${res.statusCode} ${res.body}`);
}

for (const code of [400, 401, 403, 500, 599]) {
  const host = makeHost({ lock: 'old', gate: () => code });
  const res = await post(mount(host));
  check(`⑩ 闸返回 ${code} ⇒ 原样回传该状态码`, res.statusCode === code,
    `${res.statusCode} ${res.body}`);
}

/* ═══════════════ ⑪ 统计路由（第二条裸 webServer 路由）也有门锁 ═══════════ */

console.log('');
console.log('⑪ 统计路由 /dsh-tool-visibility/stats：没会话就被拒，有会话就照旧');

/** 统计路由的假宿主 + 临时数据目录。 */
function makeStatsHost({ gate = () => undefined, lock = 'old', withConnection = true, gateOld, gateNew } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolvis-stats-'));
  const host = makeHost({ gate, lock, withConnection, gateOld, gateNew });
  const handler = createStatsRouteHandler({ dataDir, ctx: host.ctx, log: { warn: () => {}, info: () => {} } });
  return { ...host, dataDir, handler };
}

/** 统计路由的 GET（回包只取状态码与 body 字符串）。 */
async function statsGet(handler) {
  const req = makeReq({ method: 'GET', headers: {} });
  const res = makeRes();
  handler(req, res);
  await tick();
  return res;
}

/** 统计路由的 POST（带 body）。 */
async function statsPost(handler, payload) {
  const req = makeReq({ method: 'POST', headers: { 'content-type': 'application/json' } });
  const res = makeRes();
  handler(req, res);
  req.feed(JSON.stringify(payload));
  await tick();
  return res;
}

// ① 没有会话（老锁 401）⇒ GET / POST 都被拒，且一个统计字节都不给
const statsNoSession = makeStatsHost({ gate: () => 401 });
const statsGetRes = await statsGet(statsNoSession.handler);
check('⑪.1 统计路由没会话时 GET 被拒（401 原样）', statsGetRes.statusCode === 401,
  `${statsGetRes.statusCode} ${statsGetRes.body}`);
check('⑪.2 回包是最小拒绝 JSON，**不含任何统计数据**',
  statsGetRes.json().ok === false
  && !['snapshot', 'stats', 'daily', 'scan'].some((k) => k in (statsGetRes.json() || {})),
  statsGetRes.body);
const statsPostRes = await statsPost(statsNoSession.handler, { result: { top: [{ name: 'x', calls: 1 }] } });
check('⑪.3 统计路由没会话时 POST 也被拒（401 原样）', statsPostRes.statusCode === 401,
  `${statsPostRes.statusCode} ${statsPostRes.body}`);
check('⑪.4 ★ 一个字都没写盘（数据目录里没有落盘文件）',
  fs.readdirSync(statsNoSession.dataDir).length === 0,
  JSON.stringify(fs.readdirSync(statsNoSession.dataDir)));

// ② 老锁给 403（来源不可信）⇒ 统计路由同样原样回 403
const statsOld403 = makeStatsHost({ lock: 'old', gate: () => 403 });
const statsOld403Res = await statsGet(statsOld403.handler);
check('⑪.1b ★ 老锁给 403 ⇒ 统计路由 GET 原样回 403（不是 200）',
  statsOld403Res.statusCode === 403, `${statsOld403Res.statusCode} ${statsOld403Res.body}`);
const statsOld403Post = await statsPost(statsOld403.handler, { result: { top: [{ name: 'x', calls: 1 }] } });
check('⑪.1c ★ 老锁给 403 ⇒ 统计路由 POST 也回 403，且零写盘',
  statsOld403Post.statusCode === 403 && fs.readdirSync(statsOld403.dataDir).length === 0,
  `${statsOld403Post.statusCode} 文件数=${fs.readdirSync(statsOld403.dataDir).length}`);

// ③ 新锁（admit 说 {rejection:403}）⇒ 同样被拒
const statsNewLock = makeStatsHost({ lock: 'new', gate: () => ({ rejection: 403 }) });
const statsNewRes = await statsGet(statsNewLock.handler);
check('⑪.5 新锁（admit）说 {rejection:403} ⇒ 统计路由也回 403', statsNewRes.statusCode === 403,
  `${statsNewRes.statusCode} ${statsNewRes.body}`);

// ③b 两把锁同时存在 ⇒ 老锁优先（统计路由与设置路由同一套判定）
const statsBoth = makeStatsHost({ lock: 'both', gateOld: () => 401, gateNew: () => ({ rejection: 403 }) });
const statsBothRes = await statsGet(statsBoth.handler);
check('⑪.5b ★ 两把锁都在时统计路由也走老锁优先（回 401，不是新锁的 403）',
  statsBothRes.statusCode === 401, `${statsBothRes.statusCode} ${statsBothRes.body}`);

// ③ 两把锁都没有 ⇒ 503
const statsNoLock = makeStatsHost({ lock: 'none' });
const statsNoLockRes = await statsGet(statsNoLock.handler);
check('⑪.6 两把锁都没有 ⇒ 统计路由 503 no-host-gate',
  statsNoLockRes.statusCode === 503 && statsNoLockRes.json().error === 'no-host-gate',
  `${statsNoLockRes.statusCode} ${statsNoLockRes.body}`);
const statsNoLockPost = await statsPost(statsNoLock.handler, { result: { top: [{ name: 'x', calls: 1 }] } });
check('⑪.6b ★ 两把锁都没有时 POST 也 503，且一个字都没写盘（数据目录文件数 0）',
  statsNoLockPost.statusCode === 503 && fs.readdirSync(statsNoLock.dataDir).length === 0,
  `${statsNoLockPost.statusCode} 文件数=${fs.readdirSync(statsNoLock.dataDir).length}`);

// ④ fail-closed：闸返回非数字真值 ⇒ 拒绝
const statsWeird = makeStatsHost({ gate: () => 'not-a-code' });
const statsWeirdRes = await statsGet(statsWeird.handler);
check('⑪.7 ★ fail-closed：闸返回非数字真值 ⇒ 统计路由也拒绝（403），不许当放行',
  statsWeirdRes.statusCode === 403, `${statsWeirdRes.statusCode} ${statsWeirdRes.body}`);

// ⑤ 有会话 ⇒ 行为与现在完全一致：GET 四个键、POST 落盘
const statsOk = makeStatsHost({ gate: () => undefined });
const statsOkGet = await statsGet(statsOk.handler);
const statsOkBody = statsOkGet.json();
check('⑪.8 有会话时统计路由 GET 200',
  statsOkGet.statusCode === 200, `${statsOkGet.statusCode} ${statsOkGet.body}`);
// ★ 2026-12-10（t18，用户拍板）：统计路由 GET 的 snapshot 键（采集快照）已收掉
//   （页面从 t14 起只认按天表，那个键没有任何消费者）⇒ 活字段是 stats / daily / scan 三个，
//   snapshot 反而**必须不在**。这条一起钉住「收死字段」这个动作。
check('⑪.9 ★ 回包结构：stats / daily / scan 三个活字段都在，死字段 snapshot 已收',
  ['stats', 'daily', 'scan'].every((k) => k in (statsOkBody || {}))
    && !('snapshot' in (statsOkBody || {})),
  JSON.stringify(Object.keys(statsOkBody || {})));
const statsOkPost = await statsPost(statsOk.handler, {
  result: { top: [{ name: 'ops_bash', calls: 7 }], generatedAt: '2026-12-10T00:00:00.000Z' },
});
check('⑪.10 有会话时统计路由 POST 200（saved:true）',
  statsOkPost.statusCode === 200 && statsOkPost.json().ok === true && statsOkPost.json().saved === true,
  `${statsOkPost.statusCode} ${statsOkPost.body}`);
check('⑪.11 ★ 有会话时 POST 真的落盘了（stats-snapshot.json 存在）',
  fs.existsSync(path.join(statsOk.dataDir, 'stats-snapshot.json')),
  JSON.stringify(fs.readdirSync(statsOk.dataDir)));

// ⑥ 门锁是**复用**的：lib/index.js 从 './settings-route.js' 导入 resolveHostGate（没复制第二份）
const indexSrc = fs.readFileSync(path.join(REPO, 'lib', 'index.js'), 'utf8');
check('⑪.12 ★ 门锁是复用设置路由那一份（index.js 从 ./settings-route.js 导入 resolveHostGate）',
  /import\s*\{[^}]*resolveHostGate[^}]*\}\s*from\s*'\.\/settings-route\.js'/.test(indexSrc),
  'lib/index.js 里没有从 ./settings-route.js 导入 resolveHostGate');
const settingsRouteSrc = fs.readFileSync(path.join(REPO, 'lib', 'settings-route.js'), 'utf8');
check('⑪.13 ★ resolveHostGate 的实现只有一份（在 settings-route.js 里）',
  (settingsRouteSrc.match(/export function resolveHostGate/g) || []).length === 1
  && !/function resolveHostGate\s*\(/.test(indexSrc),
  'settings-route.js 与 index.js 之间出现了第二份 resolveHostGate 实现');

/* ═══════════════ ⑫ 宿主已准入（peer 在手）⇒ 不再问第二遍 ═══════════════ */

console.log('');
console.log('⑫ 宿主已准入（peer 在手）时，两条路由都不再问第二遍门锁（2026-12-13，t9）');

// ★ 场景：宿主的 webServer 在把请求交给路由**之前**就自己判过一次准入
//   （路由默认策略 'required' ⇒ 必须有一个活着的 Peer 才轮到 handler），
//   并把那个 Peer 作为**第三个参数**递给 handler ⇒ 手上有 peer = 宿主已经放行。
//
// ★★ 2026-12-13 真机定位到的**根因**（不是「请求形状不对」）：
//   插件第二次去问宿主那道闸 ⇒ 宿主 0.3.0 的那道闸从插件作用域调不通（cordis 的 inject 错）
//   ⇒ 包装器 fail-closed ⇒ 403。**真机那次的原始异常栈逐字记在
//   docs/measurements/2026-12-13-403取证.md**（机器/时刻/请求事实/复现步骤）。
//   插件**第二次**去问宿主那道闸（`connection.admit(request)`）时，宿主抛了：
//     Error: cannot get property "connection.authentication" without inject
//       at Proxy.admit (dsh-client-connection/lib/index.js:422)
//   ⇒ 宿主 0.3.0 的 admit() 在**调用时**用 ctx 代理取 `this['connection.authentication']`，
//     而插件是从**自己的作用域**调它的 ⇒ 那个属性在插件的作用域里看不见 ⇒ cordis 抛错
//     ⇒ 插件的门锁包装器按 fail-closed 把它变成 403 ⇒ 设置页与统计页两页都空。
//   ⇒ 结论：**宿主已经准入过的请求，根本不该再问第二遍** —— 手里有 peer 就直接放行。
//   ⇒ 这条断言就是把「第二次调用会抛」这件事钉住：假宿主让 admit 抛同一个错，
//     有 peer ⇒ 200（没问）；没 peer ⇒ 403（问了、抛了、fail-closed）。
// ★ 这是**机制模拟**，不是「真机根因的证据」：这里只验证「闸抛错 ⇒ fail-closed」。
//   真机那次抛的**原始异常栈**（逐字）记在 docs/measurements/2026-12-13-403取证.md。
const ADMIT_THROWS_MESSAGE = 'cannot get property "connection.authentication" without inject';

// ① 统计路由：peer 在手 ⇒ 即使宿主那道闸会抛/会拒，也照样放行（200）。
const statsPeerHost = makeStatsHost({ lock: 'old', gate: () => 403 });
const statsPeerReq = makeReq({ method: 'GET', headers: {} });
const statsPeerRes = makeRes();
statsPeerHost.handler(statsPeerReq, statsPeerRes, { id: 'fixture-peer' });
await tick();
check('⑫.1 ★ 统计路由：peer 在手 ⇒ 不再问第二遍门锁（200）',
  statsPeerRes.statusCode === 200 && statsPeerRes.json().ok === true,
  `${statsPeerRes.statusCode} ${statsPeerRes.body}`);
check('⑫.1b ★ 统计路由：peer 在手时回包照样有那三个活字段（stats / daily / scan）',
  ['stats', 'daily', 'scan'].every((k) => k in (statsPeerRes.json() || {})),
  JSON.stringify(Object.keys(statsPeerRes.json() || {})));

// ② 同一个 handler 不给 peer ⇒ 门锁照旧（403）——不许因为改了口径就放松。
const statsNoPeerRes = await statsGet(statsPeerHost.handler);
check('⑫.2 ★ 没有 peer 时统计路由仍走门锁（403，不许放松）',
  statsNoPeerRes.statusCode === 403 && statsNoPeerRes.json().error === 'host-rejected',
  `${statsNoPeerRes.statusCode} ${statsNoPeerRes.body}`);

// ③ 设置路由同一口径（peer 在手 ⇒ 不再问第二遍）。
const settingsPeerHost = makeHost({ lock: 'old', gate: () => 403 });
const settingsPeerHandler = mount(settingsPeerHost);
const settingsPeerReq = makeReq({ method: 'GET', headers: {} });
const settingsPeerRes = makeRes();
settingsPeerHandler(settingsPeerReq, settingsPeerRes, { id: 'fixture-peer' });
await tick();
check('⑫.3 ★ 设置路由：peer 在手 ⇒ 不再问第二遍门锁（200）',
  settingsPeerRes.statusCode === 200 && settingsPeerRes.json().ok === true,
  `${settingsPeerRes.statusCode} ${settingsPeerRes.body}`);
const settingsNoPeerRes = await get(settingsPeerHandler);
check('⑫.3b ★ 没有 peer 时设置路由仍走门锁（403）',
  settingsNoPeerRes.statusCode === 403 && settingsNoPeerRes.json().error === 'host-rejected',
  `${settingsNoPeerRes.statusCode} ${settingsNoPeerRes.body}`);

// ④ ★★ 机制那条：宿主那道闸在**插件这边**调不通（admit 抛 cordis 的 inject 错）——
//    下面是**机制模拟**（真机原文见 docs/measurements/2026-12-13-403取证.md）。
//   · 有 peer ⇒ 不问 ⇒ 200（哪怕那道闸一调就抛）。
//   · 没 peer ⇒ 问了 ⇒ 抛 ⇒ fail-closed ⇒ 403。
const throwingHost = makeHost({
  lock: 'new',
  gate: () => { throw new Error(ADMIT_THROWS_MESSAGE); },
});
const throwingHandler = mount(throwingHost);
const throwingPeerReq = makeReq({ method: 'GET', headers: {} });
const throwingPeerRes = makeRes();
throwingHandler(throwingPeerReq, throwingPeerRes, { id: 'fixture-peer' });
await tick();
check('⑫.4 ★★ 模拟「闸抛错」时，有 peer 仍然 200（压根没问第二遍）',
  throwingPeerRes.statusCode === 200 && throwingPeerRes.json().ok === true,
  `${throwingPeerRes.statusCode} ${throwingPeerRes.body}`);
const throwingNoPeerRes = await get(throwingHandler);
check('⑫.4b ★★ 模拟「闸抛错」且没有 peer ⇒ fail-closed ⇒ 403（不是放行）',
  throwingNoPeerRes.statusCode === 403 && throwingNoPeerRes.json().error === 'host-rejected',
  `${throwingNoPeerRes.statusCode} ${throwingNoPeerRes.body}`);

// ⑥ 统计路由也用同一份门锁实现（index.js 从 ./settings-route.js 导入 resolveHostGate）
//    ⇒ 「peer 在手就不问」这一条**只有一份实现**。
check('⑫.5 ★ 统计路由与设置路由用同一份门锁实现（index.js 导入 resolveHostGate）',
  /import\s*\{[^}]*resolveHostGate[^}]*\}\s*from\s*'\.\/settings-route\.js'/.test(indexSrc)
  && (settingsRouteSrc.match(/export function resolveHostGate/g) || []).length === 1,
  'index.js 与 settings-route.js 之间不是同一份 resolveHostGate');

/* ═══════════════ ⑬ F1：自检跑完，生产目录的诊断文件一个字节都没变 ═══ */

console.log('');
console.log('⑬ F1：跑完这几个自检，生产目录的 settings-route-diag.json 字节未变');

// ★ 真机上的诊断文件在 **生产目录**（<DSH_HOME>/storages/dsh-tool-visibility/）。
//   自检若把它覆盖成**假读数**，真机排查时看到的就是假数据（比没有诊断更坏）。
// ⇒ 这里把生产那份**先记下来**，把三个会注册路由的自检**当子进程跑一遍**，
//   再比一次：字节必须一模一样。
const PROD_DIAG = path.join(
  process.env.USERPROFILE || os.homedir(),
  '.dsh', 'storages', 'dsh-tool-visibility', 'settings-route-diag.json',
);
const prodBefore = fs.existsSync(PROD_DIAG) ? fs.readFileSync(PROD_DIAG) : null;
console.log(`   —— 生产诊断文件：${PROD_DIAG}（${prodBefore ? `${prodBefore.length} 字节` : '本来就没有'}）`);

// ★ 子进程**故意不给** DSH_HOME 覆写 ⇒ 它们会按默认口径找目录
//   ⇒ 要是 lib 侧「没有明确 dataDir 就别写」这条被改坏，它们就会写进生产目录。
const childScripts = [
  'scripts/verify-settings-route.mjs',
  'scripts/verify-route-guard.mjs',
  'scripts/verify-settings-groups.mjs',
];
const childResults = [];
for (const rel of childScripts) {
  const file = path.join(REPO, rel);
  if (!fs.existsSync(file)) { childResults.push({ rel, ok: false, note: '脚本不存在' }); continue; }
  try {
    execFileSync(process.execPath, [file], { windowsHide: true, cwd: REPO, stdio: 'pipe', timeout: 120000 });
    childResults.push({ rel, ok: true, note: '跑完' });
  } catch (error) {
    childResults.push({ rel, ok: false, note: String(error && error.message ? error.message : error).slice(0, 160) });
  }
}
for (const r of childResults) console.log(`      ${r.ok ? 'PASS' : 'FAIL'}  ${r.rel} —— ${r.note}`);

const prodAfter = fs.existsSync(PROD_DIAG) ? fs.readFileSync(PROD_DIAG) : null;
const unchanged = (prodBefore === null && prodAfter === null)
  || (prodBefore !== null && prodAfter !== null && prodBefore.equals(prodAfter));
check('⑬.1 ★ 跑完这三个自检，生产目录的 settings-route-diag.json **一个字节都没变**',
  unchanged,
  prodBefore === null
    ? `跑之前没有、跑之后有（${prodAfter ? prodAfter.length : 0} 字节）`
    : `跑之前 ${prodBefore.length} 字节、跑之后 ${prodAfter ? prodAfter.length : 0} 字节`);
check('⑬.2 ★ 那三个自检自己都跑通了（不然「没变」是因为压根没跑）',
  childResults.every((r) => r.ok),
  JSON.stringify(childResults.filter((r) => !r.ok)));

// 清理临时数据目录
for (const dir of [statsNoSession.dataDir, statsNewLock.dataDir, statsNoLock.dataDir,
  statsWeird.dataDir, statsOk.dataDir, statsPeerHost.dataDir]) {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('');
console.log(failures === 0
  ? '结论：PASS（有会话走通 / 没会话被拒且一个字没写 / 没闸回 503 / 删掉门锁必红 / 版本范围只有一个来源 / 写死版本必被抓住 / 全仓只有一个来源 / 新锁 admit 同样生效 / fail-closed 只有 undefined-null 放行 / 统计路由也有门锁 / 宿主已准入不重复问闸，十段全对）'
  : `结论：FAIL（${failures} 条断言没过）`);
process.exit(failures === 0 ? 0 : 1);
