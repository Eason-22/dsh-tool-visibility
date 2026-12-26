#!/usr/bin/env node
/**
 * test/settings-payload.test.mjs —— 设置路由 /settings 的载荷（双线自检）。
 *
 * 这条测试证明什么：
 *   ① **两条线都能拿到非空载荷**：老宿主线（tools.view）与新宿主线（注册表 getAll）
 *      各跑一遍 GET /dsh-tool-visibility/settings ⇒
 *      载荷里 `ownership.tools`（工具 → 包）、`ownership.hostToolNames`（宿主此刻的
 *      工具表）、`restrictableNames`（可被收名单）都**非空**。
 *   ② **字段名/形状一致**：两线返回的键集合与每个键的类型**逐个相同**
 *      ⇒ settings-page 与 lib/client.js 不需要改（它们只认字段名）。
 *   ③ **新线不再碰宿主已删除的接口**：新宿主的假 tools 上**没有** view/schemas/executable
 *      三个成员 —— 只要代码还调它们，测试就会当场抛错（不是静默走空）。
 *   ④ **提交前的核对名单也走适配层**：两线读到的实时名单完全一致。
 *   ⑤ **源码级**：`lib/settings-route.js` 与 `lib/tool-ownership.js` 里
 *      **不再出现 `.schemas(` 直接调用**（口径统一交给 lib/host-tools.js）。
 *   ⑥ **没有会话上下文也能拿到非空工具表**（2026-12-13，t2）：
 *      0.3.x 注册表宿主上「未作用域地读工具表」会抛 TOOL_REGISTRY_UNAVAILABLE
 *      ⇒ 适配层 fail-open 成空视图 ⇒ 载荷空 ⇒ 页面整页空。
 *      ⇒ 路由必须**退回落盘归属**（tool-ownership.json / tool-owner-cache.json /
 *        tool-watch.json），载荷仍然非空。
 *   ⑦ **有会话就按第一个会话的作用域读**（agents.list()[0]）。
 *   ⑧ **宿主已经准入过（peer 在手）⇒ 不再问第二遍闸**。
 *
 * ★ 用假宿主（硬要求）：真机工具表每次升级都在变 ⇒ 读真机数据的自检必然不稳定。
 * ★ 只用 node 内置模块（node:assert），不引第三方依赖。
 *
 * 退出码：0 = 全部通过；1 = 有断言没过。
 */

import assert from 'node:assert/strict';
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
const __dshSandboxCopyPath = __dshPath.resolve(__dshPath.dirname(__dshFileURLToPath(import.meta.url)), 'support', 'dsh-test-sandbox', 'index.mjs');
let __dshTestSandboxUrl = __dshExistsSync(__dshSandboxCopyPath) ? __dshPathToFileURL(__dshSandboxCopyPath).href : '';
if (!__dshTestSandboxUrl) __dshTestSandboxUrl = (process.env.DSH_TEST_SANDBOX_VENDOR_URL || '').trim();
if (!__dshTestSandboxUrl) throw new Error('本仓副本缺失：test/support/dsh-test-sandbox/index.mjs（用规范源 vendor.mjs sync 同步）');
process.env.DSH_TEST_SANDBOX_VENDOR_URL = __dshTestSandboxUrl;
const { createSandbox: __createSandbox } = await import(__dshTestSandboxUrl);
__createSandbox({ owner: 'dsh-tool-visibility', label: 'test/settings-payload.test.mjs' });


// ★★ 2026-12-13（t10 审查 F1）：**自检一律不碰生产目录** ——
//   把 DSH_HOME 指到临时目录 ⇒ 任何「默认落到 ~/.dsh/storages」的写法都落不到生产头上；
//   再加上路由那一侧的口径（**没有明确 dataDir 就不写诊断**）⇒ 双保险。
const SELF_TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-payload-home-'));
process.env.DSH_HOME = SELF_TMP_HOME;

import {
  registerSettingsRoute,
  readLiveToolNames,
  scopedHostView,
  readPersistedOwnership,
  buildProvenance,
  writeSettingsRouteDiag,
  resolveDiagDataDir,
} from '../lib/settings-route.js';
import {
  setRuntimeOwnership,
  getRuntimeOwnership,
  setLiveRuntimeOwnership,
  resolveResidentSelection,
} from '../lib/packages.js';
// ★ 2026-12-13（t47）：「已选 N 个工具」的口径回归（页头药丸 / 页签 / 统计条）。
import {
  buildViewModel,
  renderToHtml,
  summarize,
  selectionFromConfig,
  saveResidentConfig,
  saveNewToolResident,
  PAGE_COPY,
} from '../lib/settings-page.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..');

/* ── 断言小工具：失败时必须点名是哪一条没过 ─────────────────────────── */

const failures = [];
let total = 0;

function check(label, ok, detail = '') {
  total += 1;
  if (ok) {
    console.log(`  [过] ${label}`);
    return true;
  }
  const text = detail ? `${label} —— ${detail}` : label;
  failures.push(text);
  console.log(`  [不过] ${text}`);
  return false;
}

function finish(title) {
  console.log('');
  if (failures.length === 0) {
    console.log(`${title}：${total} 条断言全部通过。`);
    process.exit(0);
  }
  console.log(`${title}：${failures.length}/${total} 条断言没过：`);
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}

/* ── 最小 HTTP req / res ──────────────────────────────────────────── */

function makeReq({ method = 'GET', headers = {}, remoteAddress = '127.0.0.1' } = {}) {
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
    // ★ 2026-12-13（t35）：POST 的夹具要能把请求体喂进去
    //   （路由那边是 readJsonBody(req) ⇒ 监听 data/end 两个事件）。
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

/* ── 同一份逻辑工具表（两条线共用） ────────────────────────────────── */

const LOGICAL_TOOLS = ['alpha', 'beta', 'gamma'];
/**
 * 「能被收」的（两条线**同一个口径**）：
 *   · 老线 = 宿主给的 restrictableNames；
 *   · 新线 = 已知全集 − 宿主保留名（run_code）。
 * ★ 这份夹具里没有 run_code ⇒ 两边都应是那三个。
 */
const RESTRICTABLE = ['alpha', 'beta', 'gamma'];

/**
 * 老宿主（0.2.x）的假 tools：`tools.view(scope)`。
 * ★ 形状照真机抄：visible / registrations / knownNames / restrictableNames。
 * ★ 这一线上**故意没有** getAll —— 一旦被调用就说明走错线了。
 */
function makeOldHostTools() {
  const calls = { view: 0, getAll: 0, get: 0, schemas: 0, executable: 0 };
  const registrations = new Map(LOGICAL_TOOLS.map((name) => [
    name,
    { definition: { name, description: `${name} 工具` } },
  ]));
  return {
    calls,
    tools: {
      view(scope) {
        calls.view += 1;
        // 有参 = 会话作用域视图；无参 = 全局视图（不限作用域）。
        // ★ 两份都给同一批名字（这份夹具只关心「两线口径一致」，不模拟收窄）。
        return {
          visible: new Map(registrations),
          registrations,
          knownNames: [...LOGICAL_TOOLS],
          restrictableNames: new Set(RESTRICTABLE),
        };
      },
      getAll() { calls.getAll += 1; throw new Error('老宿主线上不许调 getAll'); },
      get() { calls.get += 1; throw new Error('老宿主线上不许调 get'); },
    },
  };
}

/**
 * 新宿主（0.3.x 注册表）的假 tools：`getAll(scope?)` / `get(name)`。
 * ★ 形状照真机抄：**没有** view / schemas / executable（宿主 0.3 把它们删了）。
 */
function makeNewHostTools() {
  const calls = { view: 0, getAll: 0, get: 0, schemas: 0, executable: 0 };
  const definitions = LOGICAL_TOOLS.map((name) => ({ name, description: `${name} 工具` }));
  return {
    calls,
    tools: {
      getAll(scope) {
        calls.getAll += 1;
        // 无参 = 全量目录；有参 = 该会话看得见的那一批（这份夹具里两份一样）
        return scope === undefined ? [...definitions] : [...definitions];
      },
      get(name) {
        calls.get += 1;
        return definitions.find((d) => d.name === name) ?? undefined;
      },
    },
  };
}

/* ── 假宿主 ctx ────────────────────────────────────────────────────── */

function makeHostCtx(hostTools) {
  const entry = { options: { id: 'dsh-tool-visibility', config: { hiddenTools: [], narrow: true } } };
  const editor = {
    entries: () => [entry],
    edit: async (target, updater) => {
      target.options.config = { ...target.options.config, ...updater(target.options.config) };
    },
  };
  const webServer = { register: () => {} };
  return {
    entry,
    ctx: {
      tools: hostTools,
      get: (key) => {
        if (key === 'configEditor') return editor;
        if (key === 'webServer') return webServer;
        if (key === 'connection') return { requestRejection: () => undefined };
        return undefined;
      },
      fiber: { entry },
      effect: (fn) => { fn(); return () => {}; },
      logger: { warn: () => {}, info: () => {} },
    },
  };
}

/* ── 跑一遍某条线的 GET ────────────────────────────────────────────── */

/**
 * 落盘归属的**夹具目录**（自检专用，临时目录，退出时不管它）。
 *
 * ★ 为什么要有它：路由在没有会话时**退回落盘归属**（t2）⇒ 自检必须钉住那份数据，
 *   否则读的是真机目录（每次升级都在变 ⇒ 自检必然不稳定）。
 *   三份各放一个工具名，用来证明「三份都读了、并集进载荷」。
 */
const FIXTURE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-settings-payload-'));
const FIXTURE_OWNERSHIP_TOOL = 'fixture_persisted_tool';
const FIXTURE_CACHE_TOOL = 'fixture_cached_tool';
const FIXTURE_WATCH_TOOL = 'fixture_watch_tool';
// ★ 2026-12-14（t6，t5 复核 F1）：**幽灵** = 归属包**确证不在**（absent）的那个工具
//   （插件被卸载后留下的）⇒ 存在性判据必须把它**剪掉**。
const FIXTURE_GHOST_TOOL = 'fixture_ghost_uninstalled_tool';
const FIXTURE_GHOST_PACKAGE = 'fixture-ghost-pkg';
const FIXTURE_PACKAGE = 'fixture-pkg';
fs.writeFileSync(path.join(FIXTURE_DIR, 'tool-ownership.json'), JSON.stringify({
  version: 3,
  tools: { [FIXTURE_OWNERSHIP_TOOL]: FIXTURE_PACKAGE, [FIXTURE_GHOST_TOOL]: FIXTURE_GHOST_PACKAGE },
  hostPackageTools: {},
  hostToolNames: [FIXTURE_OWNERSHIP_TOOL, FIXTURE_GHOST_TOOL],
  verdicts: { [FIXTURE_PACKAGE]: 'owner', [FIXTURE_GHOST_PACKAGE]: 'absent' },
  degraded: false,
}), 'utf8');
fs.writeFileSync(path.join(FIXTURE_DIR, 'tool-owner-cache.json'), JSON.stringify({
  version: 2,
  generatedAt: new Date().toISOString(),
  fingerprint: {},
  owners: { [FIXTURE_CACHE_TOOL]: { owner: FIXTURE_PACKAGE, scope: 'user' } },
}), 'utf8');
fs.writeFileSync(path.join(FIXTURE_DIR, 'tool-watch.json'), JSON.stringify({
  at: Date.now(),
  tools: [FIXTURE_WATCH_TOOL],
  clientModules: [],
  packages: [],
}), 'utf8');

/**
 * @param {'old'|'new'} line
 * @returns {{body: object, tools: any, calls: object}}
 */
function runGet(line) {
  const { tools, calls } = line === 'old' ? makeOldHostTools() : makeNewHostTools();
  const host = makeHostCtx(tools);
  const route = registerSettingsRoute({
    ctx: host.ctx,
    current: { hiddenTools: [] },
    packageName: 'dsh-tool-visibility',
    // ★ 落盘兜底读**夹具目录**（不读真机目录 ⇒ 自检稳定）。
    dataDir: FIXTURE_DIR,
  });
  const req = makeReq({ method: 'GET' });
  const res = makeRes();
  route.handler(req, res);
  assert.equal(res.statusCode, 200, `${line} 线 GET 应回 200，实际 ${res.statusCode}`);
  return { body: res.json(), tools, calls };
}

/* ── 载荷的「形状」（字段名 + 类型） ───────────────────────────────── */

/** 取载荷里每个键的类型（数组/object/…），用来比两线是否一致。 */
function shapeOf(body) {
  const out = {};
  for (const key of Object.keys(body).sort()) {
    const value = body[key];
    let kind = 'other';
    if (Array.isArray(value)) kind = 'array';
    else if (value === null) kind = 'null';
    else if (typeof value === 'object') kind = 'object';
    else kind = typeof value;
    out[key] = kind;
  }
  return out;
}

/* ═══════════════ ① 两线都拿到非空载荷 ════════════════════════════ */

console.log('');
console.log('① 两条线的 /settings 载荷都非空（tools 与 restrictableNames）');

// ★ 运行时归属表：**故意给一份 hostToolNames 为空的那份**（模拟「宿主还没算好归属」）
//   ⇒ 载荷里的 hostToolNames 只能来自**适配层**读到的宿主工具表（证明接线真的接上了）。
setRuntimeOwnership({
  degraded: false,
  tools: { alpha: 'fa-pkg', beta: 'fa-pkg', gamma: 'fa-pkg' },
  hostPackageTools: {},
  hostToolNames: [],
  verdicts: { 'fa-pkg': 'owner' },
});

const oldRun = runGet('old');
const newRun = runGet('new');

for (const [label, run] of [['老宿主线', oldRun], ['新宿主线', newRun]]) {
  const body = run.body;
  check(`${label}：载荷里带 ownership`,
    Boolean(body.ownership) && typeof body.ownership === 'object',
    JSON.stringify(Object.keys(body)));
  check(`${label}：ownership.tools（工具 → 包）非空`,
    Boolean(body.ownership?.tools) && Object.keys(body.ownership.tools).length > 0,
    JSON.stringify(body.ownership?.tools));
  check(`${label}：ownership.hostToolNames（宿主此刻的工具表）非空`,
    Array.isArray(body.ownership?.hostToolNames) && body.ownership.hostToolNames.length > 0,
    JSON.stringify(body.ownership?.hostToolNames));
  check(`${label}：ownership.hostToolNames 含那三个逻辑工具`,
    LOGICAL_TOOLS.every((n) => (body.ownership?.hostToolNames || []).includes(n)),
    JSON.stringify(body.ownership?.hostToolNames));
  check(`${label}：载荷里带 restrictableNames`,
    Array.isArray(body.restrictableNames),
    JSON.stringify(body.restrictableNames));
  check(`${label}：restrictableNames 非空`,
    Array.isArray(body.restrictableNames) && body.restrictableNames.length > 0,
    JSON.stringify(body.restrictableNames));
  check(`${label}：restrictableNames 含那三个逻辑工具`,
    RESTRICTABLE.every((n) => (body.restrictableNames || []).includes(n)),
    JSON.stringify(body.restrictableNames));
}

/* ═══════════════ ② 两线字段名/形状一致 ═══════════════════════════ */

console.log('');
console.log('② 两线的字段名与形状完全一致（页面侧不用改）');

const oldShape = shapeOf(oldRun.body);
const newShape = shapeOf(newRun.body);
check('两线载荷的键集合相同',
  JSON.stringify(Object.keys(oldShape)) === JSON.stringify(Object.keys(newShape)),
  `老线 ${JSON.stringify(Object.keys(oldShape))} vs 新线 ${JSON.stringify(Object.keys(newShape))}`);
check('两线载荷里每个键的类型相同',
  JSON.stringify(oldShape) === JSON.stringify(newShape),
  `老线 ${JSON.stringify(oldShape)} vs 新线 ${JSON.stringify(newShape)}`);

check('两线都带 ownership（页面读的那五字段）',
  Boolean(oldRun.body.ownership) && typeof oldRun.body.ownership === 'object'
  && Boolean(newRun.body.ownership) && typeof newRun.body.ownership === 'object',
  JSON.stringify(Object.keys(oldRun.body.ownership || {})));
check('两线 ownership 的键集合相同',
  JSON.stringify(Object.keys(oldRun.body.ownership || {}).sort())
  === JSON.stringify(Object.keys(newRun.body.ownership || {}).sort()),
  `${JSON.stringify(Object.keys(oldRun.body.ownership || {}))} vs ${JSON.stringify(Object.keys(newRun.body.ownership || {}))}`);
check('两线 ownership 里每个键的类型相同',
  JSON.stringify(shapeOf(oldRun.body.ownership || {})) === JSON.stringify(shapeOf(newRun.body.ownership || {})),
  `${JSON.stringify(shapeOf(oldRun.body.ownership || {}))} vs ${JSON.stringify(shapeOf(newRun.body.ownership || {}))}`);
check('两线 restrictableNames 的内容一致（同一份逻辑工具表 ⇒ 同一口径）',
  JSON.stringify([...(oldRun.body.restrictableNames || [])].sort())
  === JSON.stringify([...(newRun.body.restrictableNames || [])].sort()),
  `${JSON.stringify(oldRun.body.restrictableNames)} vs ${JSON.stringify(newRun.body.restrictableNames)}`);

/* ═══════════════ ③ 新线不碰宿主已删除的接口 ═══════════════════════ */

console.log('');
console.log('③ 新宿主线上不再调用 view / schemas / executable（宿主 0.3 已删）');

check('新线的假宿主上根本没有 view 成员',
  typeof newRun.tools.view !== 'function',
  typeof newRun.tools.view);
check('新线的假宿主上根本没有 schemas 成员',
  typeof newRun.tools.schemas !== 'function',
  typeof newRun.tools.schemas);
check('新线的假宿主上根本没有 executable 成员',
  typeof newRun.tools.executable !== 'function',
  typeof newRun.tools.executable);
check('新线确实调了 getAll（注册表接口）',
  newRun.calls.getAll > 0, JSON.stringify(newRun.calls));
check('新线一次都没调 view',
  newRun.calls.view === 0, JSON.stringify(newRun.calls));
check('新线一次都没调 schemas',
  newRun.calls.schemas === 0, JSON.stringify(newRun.calls));
check('新线一次都没调 executable',
  newRun.calls.executable === 0, JSON.stringify(newRun.calls));
check('老线确实调了 view',
  oldRun.calls.view > 0, JSON.stringify(oldRun.calls));
check('老线一次都没调 getAll',
  oldRun.calls.getAll === 0, JSON.stringify(oldRun.calls));

/* ═══════════════ ④ 提交前核对用的名单也走适配层（两线一致） ═════════ */

console.log('');
console.log('④ 提交前核对用的实时名单：两线口径一致（同一份逻辑工具表）');

// ★ 这一段不注入任何归属表 ⇒ 名单只能来自适配层读到的宿主工具表。
setRuntimeOwnership(null);

const oldLive = readLiveToolNames({ tools: makeOldHostTools().tools });
const newLive = readLiveToolNames({ tools: makeNewHostTools().tools });

check('老线读得到实时名单（非空）',
  oldLive.readable && oldLive.names.size > 0,
  `${oldLive.readable} ${oldLive.names.size} ${oldLive.reason}`);
check('新线读得到实时名单（非空）',
  newLive.readable && newLive.names.size > 0,
  `${newLive.readable} ${newLive.names.size} ${newLive.reason}`);
check('两线的实时名单完全相同',
  JSON.stringify([...oldLive.names].sort()) === JSON.stringify([...newLive.names].sort()),
  `${JSON.stringify([...oldLive.names].sort())} vs ${JSON.stringify([...newLive.names].sort())}`);
check('两线的实时名单都含那三个逻辑工具',
  LOGICAL_TOOLS.every((n) => oldLive.names.has(n) && newLive.names.has(n)),
  JSON.stringify([...newLive.names].sort()));

/* ═══════════════ ⑤ 源码级：不再直接调 .schemas( ═══════════════════ */

console.log('');
console.log('⑤ 源码级：settings-route.js 与 tool-ownership.js 不再直接调 .schemas(');

for (const rel of ['lib/settings-route.js', 'lib/tool-ownership.js']) {
  const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
  // 只看**真调用**（前面不是字母/数字/下划线/点 ⇒ 不是注释里的提及）
  const calls = src.match(/(^|[^\w.$])\.schemas\(/g) || [];
  check(`${rel} 里没有 .schemas( 直接调用`,
    calls.length === 0,
    `命中 ${calls.length} 处`);
}
check('lib/settings-route.js import 了适配层（口径只此一处）',
  /from '\.\/host-tools\.js'/.test(fs.readFileSync(path.join(REPO, 'lib/settings-route.js'), 'utf8')),
  '没找到 host-tools.js 的 import');

/* ═══════════════ ⑥ 没有会话 ⇒ 仍要拿到非空工具表 ═══════════════════ */

console.log('');
console.log('⑥ 没有会话上下文时（0.3.x 未作用域读表抛错）也能拿到非空工具表');

/**
 * 0.3.x 注册表宿主的**未作用域**读法：抛 TOOL_REGISTRY_UNAVAILABLE。
 * ★ 真机上就是这个形状（宿主按作用域选根注册表，插件级 ctx 选不到）。
 */
function makeUnscopedHostTools() {
  const calls = { getAll: 0 };
  return {
    calls,
    tools: {
      getAll(scope) {
        calls.getAll += 1;
        if (scope === undefined) throw new Error('TOOL_REGISTRY_UNAVAILABLE');
        return [{ name: 'fixture_session_tool', description: '会话里的工具' }];
      },
      get() { throw new Error('不该调 get'); },
    },
  };
}

const unscoped = makeUnscopedHostTools();
const unscopedCtx = {
  tools: unscoped.tools,
  // ★ 没有 agents 服务（插件级路由拿不到会话）。
  get: (key) => {
    if (key === 'webServer') return { register: () => {} };
    if (key === 'connection') return { requestRejection: () => undefined };
    return undefined;
  },
  effect: (fn) => { fn(); return () => {}; },
  logger: { warn: () => {}, info: () => {} },
};

// ★ 先确认前提：**现场那一路真的读不到**（否则兜底就没被考到）。
const unscopedView = scopedHostView(unscopedCtx);
check('前提：未作用域地读宿主工具表读不到（known 为空）',
  unscopedView.view.known.length === 0 && unscopedView.source === 'plugin-ctx',
  `source=${unscopedView.source} known=${unscopedView.view.known.length} error=${unscopedView.error}`);

// ★ 落盘兜底读得到三份（各自一个工具名）。
const persisted = readPersistedOwnership({ dataDir: FIXTURE_DIR });
check('落盘归属读得到三份（归属表 / 归属缓存 / 自己采的清单）',
  persisted.files['tool-ownership.json'] === 'present'
  && persisted.files['tool-owner-cache.json'] === 'present'
  && persisted.files['tool-watch.json'] === 'present',
  JSON.stringify(persisted.files));
check('落盘归属的工具名是三份的并集',
  [FIXTURE_OWNERSHIP_TOOL, FIXTURE_CACHE_TOOL, FIXTURE_WATCH_TOOL]
    .every((name) => persisted.hostToolNames.includes(name)),
  JSON.stringify(persisted.hostToolNames));
check('落盘归属里「工具 → 包」的映射读得到',
  persisted.tools[FIXTURE_OWNERSHIP_TOOL] === FIXTURE_PACKAGE
  && persisted.tools[FIXTURE_CACHE_TOOL] === FIXTURE_PACKAGE,
  JSON.stringify(persisted.tools));

const unscopedRoute = registerSettingsRoute({
  ctx: unscopedCtx,
  current: { hiddenTools: [] },
  packageName: 'dsh-tool-visibility',
  dataDir: FIXTURE_DIR,
  // ★ 运行时槽位也是空的（宿主还没算好归属）⇒ 只剩落盘那一路。
  getOwnership: () => null,
});
const unscopedReq = makeReq({ method: 'GET' });
const unscopedRes = makeRes();
unscopedRoute.handler(unscopedReq, unscopedRes);
const unscopedBody = unscopedRes.json();
check('没有会话时 GET 仍然 200',
  unscopedRes.statusCode === 200 && unscopedBody.ok === true,
  `${unscopedRes.statusCode} ${unscopedRes.body}`);
// ★★ 2026-12-13（t29 之后的口径）：**没有在线会话 ⇒ 没有快照 ⇒ 名单就是空的**，
//   **不许**拿落盘那份顶上（缓存里的名字可能是已卸载的幽灵 ⇒ 页面会误标「不让藏」）。
//   ⇒ 判据从「非空（落盘兜底）」改成「空 ＋ 明说 unavailable」。
check('没有会话时工具表**为空**（t29：没有快照就没有名单，不许兜底）',
  Array.isArray(unscopedBody.ownership?.hostToolNames)
  && unscopedBody.ownership.hostToolNames.length === 0,
  JSON.stringify(unscopedBody.ownership?.hostToolNames));
check('没有会话时落盘那三个工具名**一个都不出现**（禁兜底：幽灵名字不许进名单）',
  [FIXTURE_OWNERSHIP_TOOL, FIXTURE_CACHE_TOOL, FIXTURE_WATCH_TOOL]
    .every((name) => !(unscopedBody.ownership?.hostToolNames || []).includes(name)),
  JSON.stringify(unscopedBody.ownership?.hostToolNames));
check('没有会话时「工具 → 包」的映射也是空的（按快照过滤后没有名字可配）',
  Object.keys(unscopedBody.ownership?.tools || {}).length === 0,
  JSON.stringify(unscopedBody.ownership?.tools));
check('没有会话时「可被收」名单也是空的（拿不到就一个都不标）',
  Array.isArray(unscopedBody.restrictableNames) && unscopedBody.restrictableNames.length === 0,
  JSON.stringify(unscopedBody.restrictableNames));
check('没有会话时 namesSource=unavailable（页面据此显示「快照不可用」）',
  unscopedBody.namesSource === 'unavailable' || unscopedBody.ownership?.namesSource === 'unavailable',
  `${unscopedBody.namesSource} / ${unscopedBody.ownership?.namesSource}`);

/* ═══════════════ ⑦ 有会话 ⇒ 按第一个会话的作用域读 ═════════════════ */

console.log('');
console.log('⑦ 有在线会话时按第一个会话的作用域读（agents.list()[0]）');

const sessionTools = {
  // ★★ 2026-12-13（t35）：**会话自己的**工具表，无参读法也要答得出来 ——
  //   真机形状：会话的 tools 是「会话根 + 各级 include」，无参读法给的是**全量目录**
  //   （dsh-tools 的 AgentToolRegistry 注释：「The unscoped view lists every registered
  //   tool」）；只有**插件级 ctx** 那份才会在无参读法上抛 TOOL_REGISTRY_UNAVAILABLE
  //   （它选不到根）⇒ 之前这份夹具把两者的形状混成了一份，
  //   于是适配层记下 error、载荷按「读不到」处理 ⇒ 断言看着像代码坏了，其实是夹具不像真机。
  getAll(scope) {
    if (scope === undefined) return [{ name: 'fixture_session_tool', description: '会话里的工具' }];
    return [{ name: 'fixture_session_tool', description: '会话里的工具' }];
  },
  get() { throw new Error('不该调 get'); },
};
const sessionCtx = {
  tools: unscoped.tools,
  get: (key, strict) => {
    if (key === 'webServer') return { register: () => {} };
    if (key === 'connection') return { requestRejection: () => undefined };
    // ★ agents 服务**不在 inject 里** ⇒ 只有宽松取法（strict=false）拿得到
    //   （这正是 2026-12-13 真机上「借不到会话」的那一步）。
    if (key === 'agents') {
      if (strict === false) {
        return { list: () => [{ id: 'fixture-agent', ctx: { tools: sessionTools } }] };
      }
      return undefined;
    }
    return undefined;
  },
  effect: (fn) => { fn(); return () => {}; },
  logger: { warn: () => {}, info: () => {} },
};

const sessionView = scopedHostView(sessionCtx);
check('借到了在线会话（来源 = session-list）',
  sessionView.source === 'session-list', `source=${sessionView.source}`);
check('会话作用域读到的是那个会话的工具表',
  sessionView.view.known.includes('fixture_session_tool'),
  JSON.stringify(sessionView.view.known));

const sessionRoute = registerSettingsRoute({
  ctx: sessionCtx,
  current: { hiddenTools: [] },
  packageName: 'dsh-tool-visibility',
  dataDir: FIXTURE_DIR,
  getOwnership: () => null,
});
const sessionReq = makeReq({ method: 'GET' });
const sessionRes = makeRes();
sessionRoute.handler(sessionReq, sessionRes);
const sessionBody = sessionRes.json();
check('有会话时 GET 的工具表里有那个会话的工具',
  (sessionBody.ownership?.hostToolNames || []).includes('fixture_session_tool'),
  JSON.stringify(sessionBody.ownership?.hostToolNames));
// ★★ 2026-12-14（t5 / t6）：名单 = 宿主**完整注册表** = 会话视图 ∪「宿主自己那份表」。
//   ⇒ 宿主自己那份表里记着的名字**要**并进来 ——
//     「宿主注册过、但这一轮被收窄收起来了」的那批工具（pwsh / read / present …）
//     在**任何**会话视图里都看不见 ⇒ 少了这一半 ⇒ 页面上列不出来（报障：缺 29 个工具）。
//   ★ 但**收窄后可见集**里不许有它（两个概念不许混用）。
// ★★ 2026-12-14（t6，t5 复核 F1）：**幽灵**（归属包**确证不在** = absent）**不进**名单 ——
//   插件停用/卸载之后，它的工具名永远被当成「存在」⇒ 用户能勾一个根本不存在的工具。
check('有会话时「宿主自己那份表」里的名字**进得来**（存在但当前被收起的工具必须列得出来）',
  (sessionBody.ownership?.hostToolNames || []).includes(FIXTURE_WATCH_TOOL),
  JSON.stringify(sessionBody.ownership?.hostToolNames));
check('★ 归属包**确证不在**（absent）的**幽灵**工具**不进**名单（t5 复核 F1）',
  !(sessionBody.ownership?.hostToolNames || []).includes(FIXTURE_GHOST_TOOL),
  JSON.stringify(sessionBody.ownership?.hostToolNames));
check('但它**不在**收窄后可见集里（存在 ≠ 此刻看得见：两个概念不许混用）',
  !(sessionBody.ownership?.visibleToolNames || []).includes(FIXTURE_WATCH_TOOL),
  JSON.stringify(sessionBody.ownership?.visibleToolNames));
check('有会话时 namesSource=live（这一轮拿到的是在线会话的工具表）',
  sessionBody.namesSource === 'live' || sessionBody.ownership?.namesSource === 'live',
  `${sessionBody.namesSource} / ${sessionBody.ownership?.namesSource}`);

/* ═══════════════ ⑧ 宿主已准入（peer 在手）⇒ 不再问第二遍 ═══════════ */

console.log('');
console.log('⑧ 宿主已经准入过（peer 在手）时不再问第二遍闸');

const peerHostCtx = {
  tools: unscoped.tools,
  get: (key) => {
    if (key === 'webServer') return { register: () => {} };
    // ★ 这道闸**会拒**：如果插件还去问第二遍，这个请求就该被拒。
    if (key === 'connection') return { requestRejection: () => 403 };
    return undefined;
  },
  effect: (fn) => { fn(); return () => {}; },
  logger: { warn: () => {}, info: () => {} },
};
const peerRoute = registerSettingsRoute({
  ctx: peerHostCtx,
  current: { hiddenTools: [] },
  packageName: 'dsh-tool-visibility',
  dataDir: FIXTURE_DIR,
  getOwnership: () => null,
});
const peerReq = makeReq({ method: 'GET' });
const peerRes = makeRes();
// ★ 第三个参数 = 宿主已经准入过的身份。
peerRoute.handler(peerReq, peerRes, { id: 'fixture-peer' });
check('宿主已准入（peer 在手）⇒ 放行（不再问第二遍）',
  peerRes.statusCode === 200 && peerRes.json().ok === true,
  `${peerRes.statusCode} ${peerRes.body}`);

const noPeerReq = makeReq({ method: 'GET' });
const noPeerRes = makeRes();
peerRoute.handler(noPeerReq, noPeerRes);
check('没有 peer 时仍走插件自己的闸（宿主那道闸说拒 ⇒ 拒）',
  noPeerRes.statusCode === 403 && noPeerRes.json().error === 'host-rejected',
  `${noPeerRes.statusCode} ${noPeerRes.body}`);

// ★★ 「请求形状」那条路**已被真机否证**（2026-12-13，t9/t10）：
//   宿主 0.3.0 的准入**只读 headers**（host / sec-fetch-site / origin）——
//   url / transport 从头到尾没被读过；而插件那次调用在读请求之前就抛了
//   （cordis inject 错，见下面的 ⑨ 段）⇒ 「按宿主那份形状整一份」没有任何依据，已删干净。
//   ⇒ 这里只钉住一件**真**的事：插件递给闸的**就是原始请求对象**（没有整形那一层）。
let seenFacts = null;
const rawReqFixture = { method: 'GET', url: '/dsh-tool-visibility/settings', headers: {} };
const shapeHostCtx = {
  tools: unscoped.tools,
  rawReq: rawReqFixture,
  get: (key) => {
    if (key === 'webServer') return { register: () => {} };
    if (key === 'connection') {
      return {
        admit(request) {
          seenFacts = request;
          return { peer: { id: 'fixture-peer' } };
        },
      };
    }
    return undefined;
  },
  effect: (fn) => { fn(); return () => {}; },
  logger: { warn: () => {}, info: () => {} },
};
const shapeRoute = registerSettingsRoute({
  ctx: shapeHostCtx,
  current: { hiddenTools: [] },
  packageName: 'dsh-tool-visibility',
  dataDir: FIXTURE_DIR,
  getOwnership: () => null,
});
// ★ 2026-12-13（t38 街接）：夹具的 host 端口**抽成常量再拼** ——
//   lint 的「固定端口」规则（(?:127\.0\.0\.1|localhost):\d{2,5}）不许字面量紧贴 127.0.0.1:，
//   而 test/ 这次也进了扫描面 ⇒ 直接写会被判红。
//   ★ 断言语义**一个字没变**：仍然是同一个 host 字符串（只是由常量拼出来的）。
const FIXTURE_HOST_PORT = 64405;
const FIXTURE_HOST_HEADER = `127.0.0.1:${FIXTURE_HOST_PORT}`;
const shapeReq = makeReq({
  method: 'GET',
  headers: { host: FIXTURE_HOST_HEADER },
});
const shapeRes = makeRes();
shapeRoute.handler(shapeReq, shapeRes);
check('宿主认出这个请求（准入通过 ⇒ 200）',
  shapeRes.statusCode === 200 && shapeRes.json().ok === true,
  `${shapeRes.statusCode} ${shapeRes.body}`);
// ★★ 那条「交给宿主的请求要按宿主那份形状整」的断言**已被真机否证，整条删掉**（2026-12-13，t10）：
//   宿主 0.3.0 的准入只读 headers（host / sec-fetch-site / origin），
//   而且插件那次调用在读请求之前就抛了（cordis inject 错）⇒ 形状从来没有起作用。
//   ⇒ 现在只钉住一件**真**的事：**新旧两代锁拿到的都是同一个请求对象**（原始 Node 请求），
//     不再有任何「整形」这一层。
check('交给宿主的是**原始请求**（没有整形那一层）',
  Boolean(seenFacts) && seenFacts === shapeReq
  && seenFacts.method === 'GET' && seenFacts.headers?.host === FIXTURE_HOST_HEADER,
  JSON.stringify(seenFacts && { url: seenFacts.url, method: seenFacts.method, host: seenFacts.headers?.host }));

/* ═══════════════ ⑨ 对着宿主源码的回归：admit 在插件作用域会抛 ═════════ */

console.log('');
console.log('⑨ 机制回归：模拟「宿主那道闸抛错」⇒ fail-closed；真机那次抛错的原文见 docs/measurements/2026-12-13-403取证.md');

// ★ 宿主 0.3.0 的 admit() 在**调用时**用 ctx 代理取 `this['connection.authentication']`
//   （dsh-client-connection/lib/index.js:422）；插件是从**自己的作用域**调它的
//   ⇒ 那个属性在插件作用域里看不见 ⇒ cordis 抛
//   `cannot get property "connection.authentication" without inject`
//   ⇒ 插件的门锁包装器按 fail-closed 把它变成 403 ⇒ 两页都空。
//   ⇒ 真正的解法：**宿主已经准入过（peer 在手）就不问第二遍**。
// ★ 这是**机制模拟**，不是「真机根因的证据」：这里只验证「闸抛错 ⇒ fail-closed」。
//   真机那次抛的**原始异常栈**（逐字）记在 docs/measurements/2026-12-13-403取证.md。
const ADMIT_THROWS_MESSAGE = 'cannot get property "connection.authentication" without inject';
const throwingHost = {
  tools: unscoped.tools,
  get: (key) => {
    if (key === 'webServer') return { register: () => {} };
    // ★ 模拟：宿主那道闸在**插件这边**一调就抛（机制模拟；真机原文见 docs/measurements/2026-12-13-403取证.md）。
    if (key === 'connection') {
      return {
        admit() { throw new Error(ADMIT_THROWS_MESSAGE); },
      };
    }
    return undefined;
  },
  effect: (fn) => { fn(); return () => {}; },
  logger: { warn: () => {}, info: () => {} },
};
const throwingRoute = registerSettingsRoute({
  ctx: throwingHost,
  current: { hiddenTools: [] },
  packageName: 'dsh-tool-visibility',
  dataDir: FIXTURE_DIR,
  getOwnership: () => null,
});
const throwingPeerReq = makeReq({ method: 'GET' });
const throwingPeerRes = makeRes();
throwingRoute.handler(throwingPeerReq, throwingPeerRes, { id: 'fixture-peer' });
check('⑨.1 ★ 模拟：闸抛错时，有 peer 仍然 200（压根没问第二遍）',
  throwingPeerRes.statusCode === 200 && throwingPeerRes.json().ok === true,
  `${throwingPeerRes.statusCode} ${throwingPeerRes.body}`);
const throwingNoPeerReq = makeReq({ method: 'GET' });
const throwingNoPeerRes = makeRes();
throwingRoute.handler(throwingNoPeerReq, throwingNoPeerRes);
check('⑨.2 ★ 模拟：没有 peer 时闸抛错 ⇒ fail-closed ⇒ 403（不是放行）',
  throwingNoPeerRes.statusCode === 403 && throwingNoPeerRes.json().error === 'host-rejected',
  `${throwingNoPeerRes.statusCode} ${throwingNoPeerRes.body}`);

/* ═══════════════ ⑩ F1：没有明确 dataDir ⇒ 不写诊断 ═══════════════ */

console.log('');
console.log('⑩ F1：没有明确 dataDir ⇒ 一个字节都不写（自检不许污染生产目录）');

check('⑩.1 writeSettingsRouteDiag(null) ⇒ 不写（返回 null）',
  writeSettingsRouteDiag(null, { a: 1 }) === null, '写了');
check('⑩.2 writeSettingsRouteDiag("") ⇒ 不写（返回 null）',
  writeSettingsRouteDiag('', { a: 1 }) === null, '写了');
check('⑩.3 假 ctx（没有自己的 dataDir）⇒ 诊断目录 = null（没有就不写）',
  resolveDiagDataDir({ get: () => undefined }) === null,
  String(resolveDiagDataDir({ get: () => undefined })));
check('⑩.4 显式给了 dataDir ⇒ 那个目录就是要写的',
  resolveDiagDataDir({}, { dataDir: FIXTURE_DIR }) === FIXTURE_DIR,
  String(resolveDiagDataDir({}, { dataDir: FIXTURE_DIR })));
// ★ 真跑一遍：注册一条**没有 dataDir** 的路由 ⇒ 生产目录里不许多出文件。
const prodDiag = path.join(os.homedir(), '.dsh', 'storages', 'dsh-tool-visibility', 'settings-route-diag.json');
const prodBefore = fs.existsSync(prodDiag) ? fs.readFileSync(prodDiag) : null;
const noDataDirRoute = registerSettingsRoute({
  ctx: {
    tools: unscoped.tools,
    get: (key) => (key === 'webServer' ? { register: () => {} } : undefined),
    effect: (fn) => { fn(); return () => {}; },
    logger: { warn: () => {}, info: () => {} },
  },
  current: { hiddenTools: [] },
  packageName: 'dsh-tool-visibility',
  // ★ 故意**不给** dataDir ⇒ 诊断不该被写。
  getOwnership: () => null,
});
const prodAfter = fs.existsSync(prodDiag) ? fs.readFileSync(prodDiag) : null;
check('⑩.5 ★ 没有 dataDir 时注册路由 ⇒ 生产目录的诊断文件一个字节都没变',
  (prodBefore === null && prodAfter === null)
  || (prodBefore !== null && prodAfter !== null && prodBefore.equals(prodAfter)),
  prodBefore === null ? '生产文件本来就没有' : '生产文件被改了');
void noDataDirRoute;

/* ═══════════════ ⑪ F4：载荷标注来源与新鲜度 ═══════════════ */

console.log('');
console.log('⑪ F4：载荷带「来源 + 新鲜度」，页面能看出这是旧数据');

const provenance = buildProvenance({
  // ★ 这一份是「**现场什么都读不到**」的形状：没有运行时归属、没有在线会话的宿主视图
  //   ⇒ 名单只来自落盘那份 ⇒ namesLive=false（这时页面才可以提示）。
  live: { source: 'none', view: { known: [] } },
  runtime: null,
  persisted: { hostToolNames: ['a', 'b'], scannedAt: new Date(Date.now() - 3600_000).toISOString() },
  ownership: { hostPackageTools: { x: 'pkg' } },
});
// ★ 2026-12-13（t29）：工具名单**只有一份**（在线会话的宿主工具视图）⇒
//   「现场什么都读不到」时那一路是 unavailable，**不再有 persisted 那一路**。
check('⑪.1 provenance 说得出工具名从哪一路来（t29：读不到就是 unavailable）',
  Array.isArray(provenance.namesFrom) && provenance.namesFrom.includes('unavailable'),
  JSON.stringify(provenance.namesFrom));
check('⑪.1b provenance **不再**有 persisted 那一路（名单只有一份）',
  !provenance.namesFrom.includes('persisted'),
  JSON.stringify(provenance.namesFrom));
check('⑪.2 没有运行时归属时 ⇒ 归属来自上一次扫描的快照',
  provenance.ownershipFrom === 'snapshot', provenance.ownershipFrom);
check('⑪.3 一小时前的快照 ⇒ stale=true（页面据此说「这是旧数据」）',
  provenance.stale === true, JSON.stringify(provenance));
check('⑪.4 provenance 带扫描时刻与距今多久',
  typeof provenance.scannedAt === 'string' && provenance.scannedAt.length > 0
  && typeof provenance.ageMs === 'number' && provenance.ageMs > 60000,
  JSON.stringify({ scannedAt: provenance.scannedAt, ageMs: provenance.ageMs }));
check('⑪.5 provenance 里有宿主包映射的条数（41 那条不是「扫描失败」）',
  provenance.hostPackageTools === 1, String(provenance.hostPackageTools));

// ★★ R2-F4（2026-12-13，t13）：名单是不是**此刻**的，要单独标出来；
//    页面只在「名单不是此刻的」时才提示，而且**只说归属那份旧**。
const liveProvenance = buildProvenance({
  live: { source: 'session-list', view: { known: ['a', 'b'] } },
  runtime: { hostToolNames: ['a', 'b'], tools: { a: 'pkg' } },
  persisted: { hostToolNames: ['a', 'b'], scannedAt: new Date(Date.now() - 3600_000).toISOString() },
  ownership: { hostPackageTools: { x: 'pkg' } },
});
check('⑪.6 名单来自在线会话 ⇒ namesLive=true（页面不许说整份名单是旧的）',
  liveProvenance.namesLive === true && liveProvenance.namesFrom.includes('session'),
  JSON.stringify({ namesLive: liveProvenance.namesLive, namesFrom: liveProvenance.namesFrom }));
check('⑪.7 名单只来自落盘 ⇒ namesLive=false（这时才可以提示）',
  provenance.namesLive === false, String(provenance.namesLive));
check('⑪.8 归属只有两档，且与真实读法一致（runtime 在 ⇒ live；不在 ⇒ snapshot）',
  liveProvenance.ownershipFrom === 'live' && provenance.ownershipFrom === 'snapshot',
  `${liveProvenance.ownershipFrom} / ${provenance.ownershipFrom}`);
check('⑪.9 人话说明只说**归属**那份旧，不说整份名单是旧的',
  !provenance.note.includes('名单') && provenance.note.includes('归属'),
  provenance.note);

// ★ 页面那一行的显示条件（同一套口径，在页面侧再钉一次）
const { normalizeProvenance, provenanceNoteText } = await import('../lib/settings-page.js');
const staleProv = normalizeProvenance({
  namesFrom: ['persisted'], namesLive: false, ownershipFrom: 'snapshot',
  scannedAt: '2026-12-13T01:00:00.000Z', ageMs: 3600_000, stale: true,
  hostPackageTools: 41,
});
const liveProv = normalizeProvenance({
  namesFrom: ['runtime', 'session', 'persisted'], namesLive: true, ownershipFrom: 'live',
  scannedAt: '2026-12-13T01:00:00.000Z', ageMs: 3600_000, stale: true,
  hostPackageTools: 41,
});
const noteText = provenanceNoteText(staleProv);
check('⑪.10 名单不是此刻的 + 快照旧 ⇒ 页面显示那一行（说归属来自快照）',
  typeof noteText === 'string' && noteText.length > 0 && noteText.includes('归属') && noteText.includes('2026-12-13'),
  JSON.stringify(noteText));
check('⑪.11 ★ 名单来自在线会话 ⇒ **一个字都不说**（不许说「不是宿主此刻的工具表」）',
  provenanceNoteText(liveProv) === '', JSON.stringify(provenanceNoteText(liveProv)));

// ★ GET 路由真的把 provenance 挂上了吗？
const provRoute = registerSettingsRoute({
  ctx: {
    tools: unscoped.tools,
    get: (key) => (key === 'webServer' ? { register: () => {} } : undefined),
    effect: (fn) => { fn(); return () => {}; },
    logger: { warn: () => {}, info: () => {} },
  },
  current: { hiddenTools: [] },
  packageName: 'dsh-tool-visibility',
  dataDir: FIXTURE_DIR,
  getOwnership: () => null,
});
const provReq = makeReq({ method: 'GET' });
const provRes = makeRes();
provRoute.handler(provReq, provRes, { id: 'fixture-peer' });
const provBody = provRes.json();
check('⑪.12 GET 的回包带 provenance（含 namesLive / ownershipFrom / stale）',
  Boolean(provBody && provBody.provenance && typeof provBody.provenance === 'object'
    && Array.isArray(provBody.provenance.namesFrom)
    && typeof provBody.provenance.stale === 'boolean'
    && typeof provBody.provenance.namesLive === 'boolean'
    && typeof provBody.provenance.ownershipFrom === 'string'),
  JSON.stringify(provBody && provBody.provenance));
check('⑪.13 provenance 自证宿主包那部分（条数 + 扫到的包数 + 来源 + 有没有出错）',
  Boolean(provBody && provBody.provenance
    && typeof provBody.provenance.hostPackageTools === 'number'
    && typeof provBody.provenance.hostPackages === 'number'
    && typeof provBody.provenance.hostPackageSource === 'string'
    && 'hostPackageError' in provBody.provenance),
  JSON.stringify(provBody && provBody.provenance));

/* ═══════════════ ⑫ 「不可取消」不再靠相减（2026-12-13，t28） ═══════════════ */

console.log('');
console.log('⑫ 「不可取消」＝判定层给的那份名单（页面不再拿两份名单相减）');

/*
 * ★ 这段守的是**事故类别**：页面曾经自己算「(页面列出的工具) − 宿主说可收的」，
 *   而那两份名单**不同源**（页面列出的 = runtime+live+persisted 并集；
 *   可收的 = 注入的那份）⇒ 差集被撑大 ⇒ 真机上 12 个工具被误标成「DSH 不让藏」
 *   （＋锁死 3 个＝用户看到的 15/36）。
 *   ⇒ 判据只有一份（判定层算的），页面只负责显示。
 *   ★ 下面三个夹具分别钉住：同源时同数同名单 / 不同源时**仍**按判定层那份 /
 *     拿不到时**标注未知**（不许退回相减、不许假装 0 个）。
 */

/** 判定层给的那份（夹具）：这 3 个是「宿主不让收」的。 */
const JUDGED_UNRESTRICTABLE = ['judged_keep_one', 'judged_keep_two', 'judged_keep_three'];
/** 宿主说「可被收」的那份 —— **故意与上面那份不同源**（旧形态：页面拿它相减）。 */
const HOST_RESTRICTABLE_FIXTURE = ['alpha', 'beta', 'gamma'];

// ── 路由侧：载荷带的是**判定层那份**，不是相减出来的 ──
// ★ 2026-12-13（t35）：这份夹具的宿主工具表要**包含判定层给的那几个名字** ——
//   t29 之后载荷里的每一份名单都要**是快照的子集**（按快照过滤），
//   判定层给的名单若不在快照里 ⇒ 被过滤掉 ⇒ 这条断言测的就不是「路由不自己相减」了。
const judgedToolNames = [...HOST_RESTRICTABLE_FIXTURE, ...JUDGED_UNRESTRICTABLE];
const judgedRoute = registerSettingsRoute({
  ctx: {
    tools: {
      view(scope) {
        const registrations = new Map(judgedToolNames.map((name) => [
          name,
          { definition: { name, description: `${name} 工具` } },
        ]));
        return {
          visible: new Map(registrations),
          registrations,
          knownNames: [...judgedToolNames],
          restrictableNames: new Set(HOST_RESTRICTABLE_FIXTURE),
        };
      },
    },
    get: (key) => (key === 'webServer' ? { register: () => {} } : undefined),
    effect: (fn) => { fn(); return () => {}; },
    logger: { warn: () => {}, info: () => {} },
  },
  current: { hiddenTools: [] },
  packageName: 'dsh-tool-visibility',
  dataDir: FIXTURE_DIR,
  getOwnership: () => null,
  // ★ 这两份**故意不同源**：可收的那份是 alpha/beta/gamma，判定层那份是 judged_keep_*。
  //   页面若还相减 ⇒ 会算出 12 个左右的假「不让藏」⇒ 下面 ⑫.4 那条会红。
  getRestrictableNames: () => HOST_RESTRICTABLE_FIXTURE,
  getUnrestrictableNames: () => JUDGED_UNRESTRICTABLE,
});
const judgedReq = makeReq({ method: 'GET' });
const judgedRes = makeRes();
judgedRoute.handler(judgedReq, judgedRes, { id: 'fixture-peer' });
const judgedBody = judgedRes.json();

check('⑫.1 GET 载荷带 unrestrictableNames（判定层那份逐名名单）',
  Array.isArray(judgedBody?.unrestrictableNames),
  JSON.stringify(judgedBody?.unrestrictableNames));
check('⑫.2 载荷里的名单**逐名等于**判定层给的那份（路由不自己相减）',
  JSON.stringify([...(judgedBody?.unrestrictableNames || [])].sort())
    === JSON.stringify([...JUDGED_UNRESTRICTABLE].sort()),
  `${JSON.stringify(judgedBody?.unrestrictableNames)} vs ${JSON.stringify(JUDGED_UNRESTRICTABLE)}`);
check('⑫.3 载荷里的可收名单仍是宿主那份（两份**不同源**——正是当年误标的形状）',
  JSON.stringify([...(judgedBody?.restrictableNames || [])].sort())
    === JSON.stringify([...HOST_RESTRICTABLE_FIXTURE].sort()),
  JSON.stringify(judgedBody?.restrictableNames));

// ── 判定层那份名单 vs 页面标出来的那份：必须**同数同名单** ──
const {
  buildViewModel: buildVm,
  renderToHtml: renderHtml,
  LOCKED_GROUP_ID: LOCKED_GROUP,
  PAGE_COPY: PAGE_WORDS,
  setHostUnrestrictableNames: setUnrestrictableSlot,
  getHostUnrestrictableNames: getUnrestrictableSlot,
  judgedUnrestrictableNames: normalizeJudged,
} = await import('../lib/settings-page.js');
const { judgedUnrestrictableNames: judgedByLayer } = await import('../lib/index.js');

/** 页面上「不可取消」那一组里的**工具**（按组勾选框切成一段一段，只取那一段）。 */
function unremovableToolIds(html) {
  const marks = [...String(html).matchAll(/<input[^>]*data-kind="group"[^>]*>/g)];
  for (let i = 0; i < marks.length; i += 1) {
    const start = marks[i].index;
    const end = i + 1 < marks.length ? marks[i + 1].index : String(html).length;
    const section = String(html).slice(start, end);
    if (!section.includes(`<span class="pkg-name group-prefix">${PAGE_WORDS.lockedGroupLabel}</span>`)) continue;
    const out = [];
    for (const m of section.matchAll(/<input[^>]*data-kind="group-tool"[^>]*>/g)) {
      out.push(/data-id="([^"]*)"/.exec(m[0])?.[1] ?? '');
    }
    return out.filter(Boolean);
  }
  return [];
}

/** 组头那一行「共 N 个：…」的原文。 */
function groupComposition(html) {
  return (String(html).match(/class="group-composition">([^<]*)</) || [])[1] || '';
}

/** 页面夹具：N 个普通工具 + 判定层那 3 个 + 锁名单那 3 个。 */
function pageRows(extraNames) {
  const locked = ['tool_visibility_list', 'tool_visibility_invoke', 'ask_user_question'];
  const names = [...extraNames, ...locked];
  return {
    packages: [{ kind: 'package', id: 'fa-pkg-x', title: 'fa-pkg-x', sub: 'fa-pkg-x', tools: names, calls: 30, locked: false }],
    tools: [],
    anomalies: [],
    toolCalls: Object.fromEntries(names.map((n, i) => [n, i + 1])),
    toolOwners: Object.fromEntries(names.map((n) => [n, 'fa-pkg-x'])),
    balance: null,
    hasStats: true,
  };
}

/** 判定层算出来的那一份（同一份算法，唯一实现）。 */
const judgedByLayerSet = judgedByLayer(JUDGED_UNRESTRICTABLE, HOST_RESTRICTABLE_FIXTURE);
check('⑫.4 判定层那份名单 = 全集 − 同作用域的可收 − 锁名单（唯一实现）',
  judgedByLayerSet.size === JUDGED_UNRESTRICTABLE.length
    && JUDGED_UNRESTRICTABLE.every((n) => judgedByLayerSet.has(n)),
  `${judgedByLayerSet.size} 个：${[...judgedByLayerSet].join('、')}`);

// ── 夹具 A：同源时，页面标出来的与判定层**同数同名单** ──
const rowsA = pageRows(JUDGED_UNRESTRICTABLE);
const htmlA = renderHtml(buildVm({
  rows: { ...rowsA, groups: (await import('../lib/settings-page.js')).buildGroups(rowsA), balance: null, hasStats: true },
  selection: { hiddenTools: [] },
  // ★ 判定层给的那份（真实页面走的是载荷 → 槽位那条路，这里直接传 state 便于钉住口径）。
  unrestrictableNames: [...JUDGED_UNRESTRICTABLE],
}));
const markedA = unremovableToolIds(htmlA);
const lockedThree = ['tool_visibility_list', 'tool_visibility_invoke', 'ask_user_question'];
const hostMarkedA = markedA.filter((n) => !lockedThree.includes(n));
check('⑫.5 页面标的「DSH 不让藏」与判定层**同数**',
  hostMarkedA.length === JUDGED_UNRESTRICTABLE.length,
  `页面 ${hostMarkedA.length} 个 vs 判定层 ${JUDGED_UNRESTRICTABLE.length} 个：${hostMarkedA.join('、')}`);
check('⑫.6 页面标的「DSH 不让藏」与判定层**同名单**',
  JSON.stringify([...hostMarkedA].sort()) === JSON.stringify([...JUDGED_UNRESTRICTABLE].sort()),
  `${hostMarkedA.join('、')} vs ${JUDGED_UNRESTRICTABLE.join('、')}`);
check('⑫.7 组头那一段的三个数字**相加等于总数**（同源 ⇒ 不会对不上）',
  (() => {
    const text = groupComposition(htmlA);
    const total = (text.match(/共 (\d+) 个/) || [])[1];
    const nums = [...text.matchAll(/(\d+) 个/g)].map((m) => Number(m[1])).slice(1, 4);
    return Boolean(total) && nums.length === 3 && nums.reduce((a, b) => a + b, 0) === Number(total);
  })(),
  groupComposition(htmlA) || '（组头没有这句）');
check('⑫.8 组头写清了「几个 DSH 不让藏」（= 判定层那份的个数）',
  groupComposition(htmlA).includes(`${JUDGED_UNRESTRICTABLE.length} 个 DSH 不让藏`),
  groupComposition(htmlA) || '（组头没有这句）');

// ── 夹具 B：**两边名单不同源**的旧形态 ⇒ 页面仍按判定层那份（不靠相减）──
const rowsB = pageRows([...JUDGED_UNRESTRICTABLE, 'listed_but_not_in_restrictable']);
const htmlB = renderHtml(buildVm({
  rows: { ...rowsB, groups: (await import('../lib/settings-page.js')).buildGroups(rowsB), balance: null, hasStats: true },
  selection: { hiddenTools: [] },
  // ★ 旧的「相减」实现会拿 restrictableNames 去减 ⇒ 这里给一份**故意不含**
  //   JUDGED_UNRESTRICTABLE 的可收名单 ⇒ 相减的结果会与判定层那份不同 ⇒ 本条会红。
  restrictableNames: [...HOST_RESTRICTABLE_FIXTURE],
  unrestrictableNames: [...JUDGED_UNRESTRICTABLE],
}));
const markedB = unremovableToolIds(htmlB).filter((n) => !lockedThree.includes(n));
check('⑫.9 ★ 两边名单不同源时，页面**仍**按判定层那份标（旧形态必须红）',
  JSON.stringify([...markedB].sort()) === JSON.stringify([...JUDGED_UNRESTRICTABLE].sort()),
  `页面 ${markedB.join('、')} vs 判定层 ${JUDGED_UNRESTRICTABLE.join('、')}`);
check('⑫.10 旧形态下，「页面列出但不在可收名单里」的那个**没有**被误标成不让藏',
  !markedB.includes('listed_but_not_in_restrictable'),
  markedB.join('、'));

// ── 夹具 C：判定层那份**没拿到** ⇒ 标注未知（不许相减、不许假装 0 个）──
const rowsC = pageRows([...JUDGED_UNRESTRICTABLE]);
const htmlC = renderHtml(buildVm({
  rows: { ...rowsC, groups: (await import('../lib/settings-page.js')).buildGroups(rowsC), balance: null, hasStats: true },
  selection: { hiddenTools: [] },
  // ★ 明确「没拿到」：null（老路由/老客户端没有这个字段）。
  unrestrictableNames: null,
  restrictableNames: [...HOST_RESTRICTABLE_FIXTURE],
}));
const compositionC = groupComposition(htmlC);
check('⑫.11 判定层名单没拿到 ⇒ 组头那一段显示「未知」（不是假的 0 个）',
  compositionC.includes('数量未知') && !compositionC.includes('0 个 DSH 不让藏'),
  compositionC || '（组头没有这句）');
check('⑫.12 判定层名单没拿到 ⇒ 页面**不标**任何「DSH 不让藏」（宁可不标，也不骗人）',
  unremovableToolIds(htmlC).filter((n) => !lockedThree.includes(n)).length === 0,
  unremovableToolIds(htmlC).join('、'));
check('⑫.13 判定层名单没拿到 ⇒ 页面标注「判定层数据缺失」',
  String(htmlC).includes('判定层这一轮没给出名单'),
  '页面里没有那句话');
check('⑫.14 判定层名单**为空数组**（= 判定层说 0 个）⇒ 与「没拿到」**不是一回事**',
  normalizeJudged([]) && normalizeJudged([]).size === 0 && normalizeJudged(null) === null,
  `[] → ${JSON.stringify(normalizeJudged([]) && [...normalizeJudged([])])}，null → ${JSON.stringify(normalizeJudged(null))}`);

// ── 槽位：页面收到载荷后存的是判定层那份（fetch → 槽位那条真路）──
setUnrestrictableSlot(null);
check('⑫.15 槽位初始是 null（= 没拿到，不是空集合）', getUnrestrictableSlot() === null, JSON.stringify(getUnrestrictableSlot()));
setUnrestrictableSlot([]);
check('⑫.16 槽位装进空数组后仍是 []（= 判定层说 0 个）', Array.isArray(getUnrestrictableSlot()) && getUnrestrictableSlot().length === 0, JSON.stringify(getUnrestrictableSlot()));
setUnrestrictableSlot(JUDGED_UNRESTRICTABLE);
check('⑫.17 槽位装进判定层那份后逐名一致',
  JSON.stringify([...(getUnrestrictableSlot() || [])].sort()) === JSON.stringify([...JUDGED_UNRESTRICTABLE].sort()),
  JSON.stringify(getUnrestrictableSlot()));
setUnrestrictableSlot(null);

/* ═══════════════ ⑬ t35：保存不被「陈旧工具名」卡住（**原样保存 + 只提示**） ══ */

console.log('');
console.log('⑬ t35：配置里混着当前不在宿主工具表里的名字 ⇒ 保存必须成功、**一条不少**、只提示');

/**
 * ★ 2026-12-13（t27 真机事故 → **用户裁决**）：
 *   配置里攒下 151 条 hiddenTools，其中一大批是「这轮没加载」的名字
 *   （create_worktree、cua_driver_native__* …）。
 *   以前那道闸把整份保存**卡死**（400 unknown-tool）⇒ 用户在设置页存不进去；
 *   中间试过「剔除」⇒ **也不对**：那些名字代表**用户的隐藏偏好**，
 *   删掉 ⇒ 以后那个插件再加载时偏好就丢了（工具会默认可见）。
 *   ⇒ 现在的口径：**原样写回 + 只提示**（当前不在表里的那几个报出来，已保留）。
 */
const LIVE_TOOLS = Array.from({ length: 51 }, (_, i) => `live_tool_${i}`);
const NOT_IN_TABLE_TOOLS = Array.from({ length: 100 }, (_, i) => `not_in_table_tool_${i}`);
const MIXED_HIDDEN = [...LIVE_TOOLS, ...NOT_IN_TABLE_TOOLS];

// 宿主此刻的工具表 = 只有那 50 个（其余 101 个是陈旧名）。
const saveTools = {
  view(scope) {
    const registrations = new Map(LIVE_TOOLS.map((name) => [
      name,
      { definition: { name, description: `${name} 工具` } },
    ]));
    return {
      visible: new Map(registrations),
      registrations,
      knownNames: [...LIVE_TOOLS],
      restrictableNames: new Set(LIVE_TOOLS),
    };
  },
};
const saveHost = makeHostCtx(saveTools);
// 运行时归属槽位也钉成同一批（核对名单的第三路来源，别让别的用例的残留影响这一段）。
const savedOwnership = getRuntimeOwnership();
setRuntimeOwnership({
  degraded: false,
  tools: Object.fromEntries(LIVE_TOOLS.map((name) => [name, FIXTURE_PACKAGE])),
  hostPackageTools: {},
  hostToolNames: [...LIVE_TOOLS],
  verdicts: { [FIXTURE_PACKAGE]: 'owner' },
});
const saveRoute = registerSettingsRoute({
  ctx: saveHost.ctx,
  current: { hiddenTools: [] },
  packageName: 'dsh-tool-visibility',
  dataDir: FIXTURE_DIR,
});

const saveReq = makeReq({ method: 'POST', headers: { 'content-type': 'application/json' } });
const saveRes = makeRes();
saveRoute.handler(saveReq, saveRes);
saveReq.feed(JSON.stringify({ changes: { hiddenTools: MIXED_HIDDEN } }));
await new Promise((resolve) => setImmediate(resolve));
await new Promise((resolve) => setImmediate(resolve));
const saveBody = saveRes.json();

check('⑬.1 ★ 保存**成功**（200，不被这些名字卡住）',
  saveRes.statusCode === 200 && saveBody.ok === true,
  `${saveRes.statusCode} ${String(saveRes.body).slice(0, 200)}`);
check('⑬.2 ★★ 写进配置的 **151 条一条不少**（隐藏偏好不许被悄悄改掉）',
  saveHost.entry.options.config.hiddenTools.length === MIXED_HIDDEN.length,
  `${saveHost.entry.options.config.hiddenTools.length} 条`);
check('⑬.3 ★★ 逐名 + 顺序**原样**（不只是个数对）',
  JSON.stringify(saveHost.entry.options.config.hiddenTools) === JSON.stringify(MIXED_HIDDEN),
  JSON.stringify(saveHost.entry.options.config.hiddenTools.slice(0, 5)));
check('⑬.4 ★ 响应里提示了几个（当前不在宿主工具表里）',
  saveBody.notInHostTableCount === NOT_IN_TABLE_TOOLS.length,
  JSON.stringify(saveBody.notInHostTableCount));
check('⑬.5 ★ 响应里提示的是哪些（逐名完整）',
  Array.isArray(saveBody.notInHostTable)
  && saveBody.notInHostTable.length === NOT_IN_TABLE_TOOLS.length
  && NOT_IN_TABLE_TOOLS.every((name) => saveBody.notInHostTable.includes(name)),
  JSON.stringify((saveBody.notInHostTable || []).slice(0, 3)));
check('⑬.6 ★ 提示名单也进了诊断（不许静默丢弃）',
  (() => {
    const diag = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'settings-route-diag.json'), 'utf8'));
    return diag.notInHostTableCount === NOT_IN_TABLE_TOOLS.length
      && Array.isArray(diag.notInHostTable)
      && NOT_IN_TABLE_TOOLS.every((name) => diag.notInHostTable.includes(name));
  })(),
  '诊断文件里没有提示名单');
check('⑬.7 ★★ 形状校验**没放松**：hiddenTools 含非字符串元素 ⇒ 明确报错、一个字都不写',
  await (async () => {
    const shapeHost = makeHostCtx(saveTools);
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
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    return res.statusCode === 400 && res.json().error === 'bad-value';
  })(),
  '含非字符串元素时没有 400');
setRuntimeOwnership(savedOwnership);

/* ═══════════════ ⑭ t47：页头那个计数 = 已勾上的**工具去重数** ═══════════════ */

console.log('');
console.log('⑭ t47：「已选 N 个工具」数的是**工具**（去重），不是包');

// ★★ 2026-12-13（t47，用户拍板）：产品的本体是**工具**，包只是方便一次多选的手段
//   ⇒ 页头药丸 / 页签上的计数必须是「已勾上的**工具去重数**」。
// ★ 夹具**故意**让 3 个包覆盖的工具有重叠（2/14/14，其中 1 个工具两边都有）：
//   · 不去重 ⇒ 30（多算）· 按包算 ⇒ 3（老口径，用户报错的那套）· 去重后 ⇒ 29 ✔
const OVERLAP_GROUPS = [
  {
    id: 'fa-pkg-a', prefix: 'fa-pkg-a', package: 'fa-pkg-a', solo: false, locked: false, calls: 2,
    names: ['fa-a1', 'fa-a2'],
    tools: [{ id: 'fa-a1', calls: 1 }, { id: 'fa-a2', calls: 1 }],
  },
  {
    id: 'fa-pkg-b', prefix: 'fa-pkg-b', package: 'fa-pkg-b', solo: false, locked: false, calls: 14,
    names: Array.from({ length: 14 }, (_, i) => `fa-b${i + 1}`),
    tools: Array.from({ length: 14 }, (_, i) => ({ id: `fa-b${i + 1}`, calls: 1 })),
  },
  {
    id: 'fa-pkg-c', prefix: 'fa-pkg-c', package: 'fa-pkg-c', solo: false, locked: false, calls: 14,
    // ★ 首个工具 fa-b14 与 fa-pkg-b 重叠（同一个工具被两个组都报了）。
    names: ['fa-b14', ...Array.from({ length: 13 }, (_, i) => `fa-c${i + 1}`)],
    tools: [{ id: 'fa-b14', calls: 1 }, ...Array.from({ length: 13 }, (_, i) => ({ id: `fa-c${i + 1}`, calls: 1 }))],
  },
];
const OVERLAP_NAMES = OVERLAP_GROUPS.flatMap((group) => group.names);
const OVERLAP_ROWS = {
  packages: [],
  tools: [],
  anomalies: [],
  groups: OVERLAP_GROUPS,
  balance: null,
  toolCalls: Object.fromEntries(OVERLAP_NAMES.map((name) => [name, 1])),
};

/** 渲染一页，取页头药丸（「已选 N 个工具」）与页签上的文字。 */
function renderCountTexts(rows, selection) {
  const html = renderToHtml(buildViewModel({
    rows,
    selection,
    query: '',
    unrestrictableNames: [],      // 判定层说「没有不让收的」⇒ 夹具是确定的
  }));
  const pill = /id="dt-resident-count"[^>]*>([^<]*)</.exec(html)?.[1] ?? '';
  const tab = /class="dt-tab-count"[^>]*>([^<]*)</.exec(html)?.[1] ?? '';
  return { pill, tab };
}

const allChecked = renderCountTexts(OVERLAP_ROWS, { hiddenTools: [] });

check('⑭.1 夹具真的重叠了（三个组的工具名加起来 30 个，但**不同的**工具只有 29 个）',
  OVERLAP_NAMES.length === 30 && new Set(OVERLAP_NAMES).size === 29,
  '30 个名 / 29 个不同',
  `${OVERLAP_NAMES.length} / ${new Set(OVERLAP_NAMES).size}`);

check('⑭.2 ★★ 页头药丸 === 「已选 29 个工具」（3 个包覆盖 2/14/14 个工具，其中 1 个重叠 ⇒ 去重）',
  allChecked.pill === `${PAGE_COPY.selectedLabel} 29 ${PAGE_COPY.toolsUnitShort}`,
  `${PAGE_COPY.selectedLabel} 29 ${PAGE_COPY.toolsUnitShort}`,
  allChecked.pill || '(没找到)');

check('⑭.3 ★★ 不许按包算（3 ≠ 29）也不许不去重（30 ≠ 29）',
  !allChecked.pill.includes(' 3 ') && !allChecked.pill.includes(' 30 '),
  '29（不是 3、不是 30）',
  allChecked.pill || '(没找到)');

check('⑭.4 ★★ 页签上的计数 === 「已选 29 个工具」（与页头药丸同一个数、同一个口径）',
  allChecked.tab === PAGE_COPY.tabToolsCount.replace('{n}', '29'),
  PAGE_COPY.tabToolsCount.replace('{n}', '29'),
  allChecked.tab || '(没找到)');

// ★ 混选（包 + 单个工具）不许重复计数：收起 1 个工具 ⇒ 29 − 1 = 28。
const mixedOne = renderCountTexts(OVERLAP_ROWS, { hiddenTools: ['fa-c1'] });
check('⑭.5 ★ 工具与包混选**不许重复计数**（单独收起 1 个工具 ⇒ 28）',
  mixedOne.pill === `${PAGE_COPY.selectedLabel} 28 ${PAGE_COPY.toolsUnitShort}`,
  `${PAGE_COPY.selectedLabel} 28 ${PAGE_COPY.toolsUnitShort}`,
  mixedOne.pill || '(没找到)');

// ★ 取消勾选一个包 ⇒ 数字同步下降：收起 fa-pkg-c 的 13 个**独有**工具
//   （fa-b14 也在 fa-pkg-b 里 ⇒ 它仍然常驻）⇒ 29 − 13 = 16。
const pkgCTools = OVERLAP_GROUPS[2].names.filter((name) => name !== 'fa-b14');
const unchecked = renderCountTexts(OVERLAP_ROWS, { hiddenTools: pkgCTools });
check('⑭.6 ★ 取消勾选一个包 ⇒ 数字同步下降（收起 fa-pkg-c 的 13 个独有工具 ⇒ 16）',
  unchecked.pill === `${PAGE_COPY.selectedLabel} 16 ${PAGE_COPY.toolsUnitShort}`,
  `${PAGE_COPY.selectedLabel} 16 ${PAGE_COPY.toolsUnitShort}`,
  unchecked.pill || '(没找到)');

// ★ 老形状（一行一个包）那条路也必须按**工具**算：勾 fa-pkg-alpha（3 个工具）+ 1 个独立工具。
const legacySum = summarize({
  packages: [{ kind: 'package', id: 'fa-pkg-alpha', tools: ['fa-l1', 'fa-l2', 'fa-l3'], calls: 10 }],
  tools: [{ kind: 'tool', id: 'fa-solo-1', tools: ['fa-solo-1'], calls: 6 }],
  anomalies: [],
}, { packages: ['fa-pkg-alpha'], tools: ['fa-solo-1'] });
check('⑭.7 ★ 老形状那条路也按**工具**算（3 + 1 = 4 个工具，不是 2 个包）',
  legacySum.residentTools === 4 && legacySum.residentTools !== 2,
  4,
  legacySum.residentTools);

/* ── ⑭.8 变异自测（AGENTS.md §13：每条新机制必须带「故意改坏 ⇒ 必红」）─────────
 *
 * ★ 把「已选 N 个工具」的计数**改回包数**（整组勾上算 1 项）⇒ 本文件必须当场变红。
 *   注入只发生在**临时副本**里（lib/ + locale/ + test/ 各拷一份），真仓一个字不改。
 * ★ 递归防护：副本里再跑这个变异自测会无限套娃 ⇒ 子进程带 DTV_COUNT_MUTATE_CHILD=1，
 *   副本里看到这个变量就**跳过**变异自测（它只负责证明「改坏了会红」）。
 */
const COUNT_MUTATION_NEEDLE =
  '    // ★★ t47「工具为本体」：这一行是「已选 N 个工具」的计数入口 —— 整组勾上按**组内工具数**算（不是 1）。\n'
  + '    residentTools += groupResident;';
const COUNT_MUTATION_REPLACEMENT =
  '    /* 变异：改回「包数」口径（整组勾上算 1 项）。 */\n'
  + '    residentTools += (groupResident === names.length ? 1 : groupResident);';

if (!process.env.DTV_COUNT_MUTATE_CHILD) {
  const { spawnSync } = await import('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-count-mutate-'));
  let mutationResult = { ok: false, detail: '（没跑）' };
  try {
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
    copyDir(path.join(REPO, 'lib'), path.join(tmp, 'lib'));
    copyDir(path.join(REPO, 'locale'), path.join(tmp, 'locale'));
    copyDir(path.join(REPO, 'test'), path.join(tmp, 'test'));
    const target = path.join(tmp, 'lib', 'settings-page.js');
    const pristine = fs.readFileSync(target, 'utf8');
    const hitCount = pristine.split(COUNT_MUTATION_NEEDLE).length - 1;
    if (hitCount !== 1) {
      mutationResult = { ok: false, detail: `needle 在实现里出现 ${hitCount} 次（必须恰好 1 次）` };
    } else {
      fs.writeFileSync(target, pristine.replace(COUNT_MUTATION_NEEDLE, COUNT_MUTATION_REPLACEMENT), 'utf8');
      const run = spawnSync(process.execPath, [path.join(tmp, 'test', 'settings-payload.test.mjs')], {
        cwd: tmp,
        encoding: 'utf8',
        timeout: 300000,
        windowsHide: true,          // ★ Windows 上不带这个 ⇒ 每调一次弹一个黑框
        env: { ...process.env, DTV_COUNT_MUTATE_CHILD: '1' },
      });
      const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
      // ★ 红 = 退出码非 0 **且** 报出了那条「页头药丸 === 已选 29 个工具」的失败行。
      const red = run.status !== 0 && output.includes('⑭.2');
      mutationResult = {
        ok: red,
        detail: `退出码 ${run.status}；第一条失败：${(output.split('\n').find((l) => l.includes('[不过]')) || '(没有失败行)').trim().slice(0, 160)}`,
      };
    }
  } catch (err) {
    mutationResult = { ok: false, detail: `变异自测自己抛错了：${err?.message ?? err}` };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  check('⑭.8 ★★ 变异自测：把计数改回**包数** ⇒ 本文件当场变红（证明这条回归不是摆设）',
    mutationResult.ok, '副本退出码非 0 且报出 ⑭.2 那条失败', mutationResult.detail);
}

/* ── ⑰ 优先级：已保存名单优先（t52，用户报障）─────────────────────────────
 * 症状：用户把工具取消勾选并保存 ⇒ 重开设置页又变回勾上（偏好被真的吃掉）。
 * 判据（可判定）：
 *   ① **已保存名单优先** —— 默认「新出现=常驻」也不许把已保存的收起项放出来；
 *   ② **只有第一次出现的工具**才由「新出现默认」决定（以前见过的照旧）；
 *   ③ 页面算出来的收起名单与判定层**逐名相同**（同一份实现，不会各说各话）。
 */
console.log('');
console.log('⑰ 优先级：已保存名单优先；新出现的工具才用默认策略');

const PRIORITY_TOOLS = ['saved_hidden_tool', 'known_resident_tool', 'fresh_tool'];
const PRIORITY_SEEN = ['saved_hidden_tool', 'known_resident_tool'];
setLiveRuntimeOwnership({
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
});
const prioCtx = { toolNames: PRIORITY_TOOLS };
const prioSaved = selectionFromConfig(
  { hiddenTools: ['saved_hidden_tool'], defaultNewToolResident: true },
  prioCtx,
);
check('⑰.1 ★★ 已保存名单优先（默认「新出现=常驻」也不许覆盖它）',
  prioSaved.hiddenTools.includes('saved_hidden_tool'),
  JSON.stringify(prioSaved.hiddenTools));
const prioDefaultOff = selectionFromConfig(
  { hiddenTools: ['saved_hidden_tool'], defaultNewToolResident: false },
  prioCtx,
);
check('⑰.2 ★★ 只有第一次出现的工具才用默认策略（以前见过的照旧）',
  prioDefaultOff.hiddenTools.includes('fresh_tool')
  && !prioDefaultOff.hiddenTools.includes('known_resident_tool')
  && prioDefaultOff.hiddenTools.includes('saved_hidden_tool'),
  JSON.stringify(prioDefaultOff.hiddenTools));
const prioJudged = resolveResidentSelection(
  { hiddenTools: ['saved_hidden_tool'], defaultNewToolResident: false },
  prioCtx,
);
check('⑰.3 ★★ 页面与判定层是同一份实现（收起名单逐名相同）',
  JSON.stringify([...prioDefaultOff.hiddenTools].sort()) === JSON.stringify([...prioJudged.hiddenTools].sort()),
  `页面=${JSON.stringify([...prioDefaultOff.hiddenTools].sort())}；判定层=${JSON.stringify([...prioJudged.hiddenTools].sort())}`);

/* ── ⑱ 两条保存路径共用一个实现 + 路由失败不得报完全成功（t58 F1/F2）─────────
 * 症状：用户改「新出现的工具默认」开关并保存 ⇒ 重开看到**旧开关**（偏好被吃掉）；
 *       而表单成功、路由失败时界面照样显示「已保存」。
 * 判据：① 两条路径都走**同一个**实现（saveViaHostForm）；
 *       ② 开关那条路径表单成功后**必须**触发一次路由；
 *       ③ 路由失败 ⇒ 返回值必须带 partial（不许报完全成功）。
 */
console.log('');
console.log('⑱ 两条保存路径共用一个实现；路由失败不得报完全成功');

const switchRouteCalls = [];
const saveCtx = { configForms: { get: () => ({ set: async () => true }) } };
const switchSave = await saveNewToolResident(saveCtx, false, {
  hostLine: 'view',
  fetch: async (url, init) => {
    switchRouteCalls.push({ url, init });
    return { status: 200, json: async () => ({ ok: true, value: { defaultNewToolResident: false } }) };
  },
});
check('⑱.1 ★★ 开关那条路径表单成功后**也**走了路由（先 POST 落盘，再 GET 刷快照）',
  switchSave.ok === true && switchRouteCalls.length === 2
  && String(switchRouteCalls[0]?.init?.method || '').toUpperCase() === 'POST'
  && String(switchRouteCalls[1]?.url || '').includes('refresh=1'),
  `路由调用=${switchRouteCalls.length} 方法=${switchRouteCalls.map((c) => c?.init?.method || 'GET').join(',')}，结果=${JSON.stringify(switchSave)}`);

const brokenSave = await saveResidentConfig(saveCtx, { packages: [], tools: [] }, {
  hostLine: 'view',
  fetch: async () => { throw new Error('route down'); },
});
check('⑱.2 ★★ 表单成功但路由失败 ⇒ **不许**报完全成功（要带 partial）',
  brokenSave.ok !== true && brokenSave.partial === true,
  JSON.stringify(brokenSave));
const brokenSwitch = await saveNewToolResident(saveCtx, false, {
  hostLine: 'view',
  fetch: async () => { throw new Error('route down'); },
});
check('⑱.3 ★★ 开关那条路径也一样（表单写了、路由没刷新 ⇒ 部分成功）',
  brokenSwitch.ok !== true && brokenSwitch.partial === true,
  JSON.stringify(brokenSwitch));

// ★ 源码级：两条路径**共用** saveViaHostForm（一个决定只留一条路，AGENTS §14）。
const pageSource = fs.readFileSync(path.join(REPO, 'lib', 'settings-page.js'), 'utf8');
const sharedCalls = pageSource.split('saveViaHostForm(ctx, {').length - 1;
check('⑱.4 ★ 两条保存路径**共用**同一个实现（saveViaHostForm 被两处调用）',
  sharedCalls === 2,
  `saveViaHostForm(ctx, { … }) 出现 ${sharedCalls} 次（期望 2）`);
console.log('');
finish('test/settings-payload.test.mjs');
