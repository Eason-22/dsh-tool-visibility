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
 *
 * ★ 用假宿主（硬要求）：真机工具表每次升级都在变 ⇒ 读真机数据的自检必然不稳定。
 * ★ 只用 node 内置模块（node:assert），不引第三方依赖。
 *
 * 退出码：0 = 全部通过；1 = 有断言没过。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerSettingsRoute, readLiveToolNames } from '../lib/settings-route.js';
import { setRuntimeOwnership } from '../lib/packages.js';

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

finish('test/settings-payload.test.mjs');
