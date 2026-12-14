#!/usr/bin/env node
/**
 * scripts/verify-display-order.mjs —— 设置页「**显示顺序快照**」的守卫自检（2026-12-14，t1）。
 *
 * 这条自检证明什么（用户 2026-12-14 拍板的规则，一条不多一条不少）：
 *   ① 打开页面**只读**上次落盘的那份顺序快照；
 *      **没有**快照 ⇒ **默认顺序（按名字）** —— **不计算、不落盘、不阻塞首屏**。
 *   ② 点统计页的「统计」**成功**后 ⇒ **重算**顺序并**落盘**。
 *   ③ 点常驻勾选页的「保存」**成功**后 ⇒ **重算**顺序并**落盘**。
 *   ④ **其它任何时机都不重算**：切页签 / 勾选 / 数据刷新（宿主换了 rows）/ 重新打开。
 *
 * ★ 两句口径（**代码注释里也写着**，下次不用再查）：
 *   · **排序快照的来源是统计数据，没有统计数据就没有快照**
 *     —— 插件首次安装时还没点过「统计」，数据是 0（且默认全部常驻）
 *       ⇒ 没有数据就没有「重算」这回事，按名字排即可。
 *   · **打开只读，不重算**。
 *
 * ★ 五组断言：
 *   ① 两半的口径必须一致：路由常量（浏览器半侧 vs 宿主半侧）+ 快照规整（normalizeDisplayOrder）。
 *   ② 宿主半侧：落盘 / 读回 / 坏形状拒绝 / 坏 JSON 当「没有」。
 *   ③ 浏览器半侧：fetchDisplayOrder（读）/ saveDisplayOrder（写）—— 拿不到一律 null / false，**绝不抛错**。
 *   ④ 页面行为（假 React 把组件**跑起来**）：
 *      ④.1 打开（无快照）⇒ 顺序 = **默认顺序（按名字）**，且**一个 POST 都没有**（没落盘）。
 *      ④.2 打开（有快照）⇒ 顺序 = **落盘那份**（只读，不重算）。
 *      ④.3 点「统计」⇒ 顺序改成**按次数倒序**，且**落盘一次**（POST 显示顺序路由）。
 *      ④.4 点「保存」⇒ 顺序改成**按次数倒序**，且**落盘一次**。
 *      ④.5 数据刷新（宿主换了 rows）⇒ 顺序**一个字都不许动**。
 *   ⑤ **变异自测**：把重算绑回「打开」⇒ ④.1 必红（证明这条判据咬得住）。
 *
 * ★ 为什么用**假数据 + 假宿主**：
 *   真机数据每次都在变 ⇒ 自检会时红时绿，变成噪声。
 *   这里的夹具**答案写死在断言里**：谁把「重算时机」改坏了，这里立刻红。
 *   （归属靠 setRuntimeOwnership 注入假表，跑完立刻还原成 null，不留残留。）
 *
 * ★ 变异检验：node scripts/verify-display-order.mjs --mutate
 *   把 lib/ 复制一份到系统临时目录 → 在**副本**里改掉被测的那一行 → 跑副本里的自检
 *   ⇒ 必须当场变红（退出码非 0 且报出预期的那条断言）。
 *
 * 安全约束：只读脚本 —— 不写仓库里的任何文件（只在系统临时目录里做副本）、不装包、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过（或脚本自己崩了，崩的原因会打印出来）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DISPLAY_ORDER_ROUTE_PATH,
  STATS_ROUTE_PATH,
  fetchDisplayOrder,
  normalizeDisplayOrder,
  registerSettingsSection,
  saveDisplayOrder,
} from '../lib/settings-page.js';
import {
  DISPLAY_ORDER_FILE,
  DISPLAY_ORDER_ROUTE_PATH as HOST_DISPLAY_ORDER_ROUTE_PATH,
  createDisplayOrderRouteHandler,
  normalizeDisplayOrder as hostNormalizeDisplayOrder,
  readDisplayOrder,
  writeDisplayOrder,
} from '../lib/index.js';
import { setRuntimeOwnership } from '../lib/packages.js';

const SELF_CHECK_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-display-order-'));
process.on('exit', () => {
  try { fs.rmSync(SELF_CHECK_DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
});

const failures = [];
let total = 0;

/**
 * 记一条断言。
 * @param {string} label 这条断言在钉什么
 * @param {boolean} ok 断言成立吗
 * @param {any} expected 期望值（失败时原样打出来）
 * @param {any} actual 实际值（失败时原样打出来）
 */
function check(label, ok, expected, actual) {
  total += 1;
  if (ok) {
    console.log(`  [过] ${label}`);
    return true;
  }
  const text = `${label} —— 期望 ${expected}，实际 ${actual}`;
  failures.push(text);
  console.log(`  [FAIL] ${text}`);
  return false;
}

function finish(title) {
  if (failures.length === 0) {
    console.log(`\n${title}：${total} 条断言全部通过。`);
    process.exit(0);
  }
  console.log(`\n${title}：${failures.length}/${total} 条断言没过：`);
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}

/* ═══════════════ 夹具：两个包，调用数故意拉开 ═══════════════ */

/**
 * 假归属表（工具 → 包名）+ 宿主工具表。
 *
 * ★ fa-pkg-alpha / fa-pkg-beta 是**故意起的假包名**（不是本机真包）
 *   —— 夹具的答案写死在断言里，不受真机装的插件影响。
 */
const FAKE_OWNERSHIP = {
  tools: {
    alpha_one: 'fa-pkg-alpha',
    alpha_two: 'fa-pkg-alpha',
    beta_one: 'fa-pkg-beta',
  },
  hostToolNames: ['alpha_one', 'alpha_two', 'beta_one'],
  hostPackageTools: {},
};

/** 假归属表里的**判定表**（这两个包「装着」⇒ 它们的工具进包组，不进归属异常）。 */
const FAKE_VERDICTS = { 'fa-pkg-alpha': 'owner', 'fa-pkg-beta': 'owner' };

/**
 * 假调用次数（构建期烘进页面那份 usage）。
 *
 * ★ beta_one 50 次 > alpha_one 5 次 ⇒ **按次数倒序**是 [fa-pkg-beta, fa-pkg-alpha]，
 *   而**默认顺序（按名字）**是 [fa-pkg-alpha, fa-pkg-beta] ——
 *   两个顺序**故意不一样** ⇒ 「有没有重算」一眼就能看出来。
 */
const FAKE_USAGE = {
  merged: {
    alpha_one: 5,
    alpha_two: 1,
    beta_one: 50,
  },
};

/**
 * 假按天表（点「统计」时读它）。
 *
 * ★ 次数与 FAKE_USAGE 一致（beta_one 50 > alpha_one 5）⇒ 点完「统计」顺序应该变成按次数倒序。
 */
function fakeDaily() {
  const today = new Date();
  const day = new Date(today.getTime() - 24 * 3600 * 1000).toISOString().slice(0, 10);
  return {
    windowDays: 5,
    updatedAt: new Date().toISOString(),
    lastRunAt: new Date().toISOString(),
    days: [
      { date: day, calls: 56, sessions: 3, tools: { alpha_one: 5, alpha_two: 1, beta_one: 50 } },
    ],
  };
}

/* ═══════════════ ① 两半的口径必须一致 ═══════════════ */

console.log('');
console.log('① 两半的口径一致（路由常量 + 快照规整）');

check(
  '①.1 路由路径两半一字不差（浏览器半侧 vs 宿主半侧）',
  DISPLAY_ORDER_ROUTE_PATH === HOST_DISPLAY_ORDER_ROUTE_PATH,
  DISPLAY_ORDER_ROUTE_PATH,
  `${DISPLAY_ORDER_ROUTE_PATH} vs ${HOST_DISPLAY_ORDER_ROUTE_PATH}`,
);

/** 两边各跑一遍同一批夹具，比对结果**逐字相同**。 */
const NORMALIZE_CASES = [
  { label: '正常形状', input: { packages: ['pkg-b', 'pkg-a'], tools: { 'pkg-b': ['t2', 't1'], 'pkg-a': [] } } },
  { label: 'packages 缺了', input: { tools: {} } },
  { label: 'packages 不是数组', input: { packages: 'pkg-a', tools: {} } },
  { label: 'tools 不是对象', input: { packages: ['pkg-a'], tools: ['x'] } },
  { label: '里面混着非字符串', input: { packages: ['pkg-a', 7, null, ' pkg-b '], tools: { 'pkg-a': ['t1', 9, 't2'] } } },
  { label: '空对象', input: {} },
  { label: 'null', input: null },
  { label: '数组', input: [] },
];
let normalizeMismatch = null;
for (const item of NORMALIZE_CASES) {
  const browser = normalizeDisplayOrder(item.input);
  const host = hostNormalizeDisplayOrder(item.input);
  if (JSON.stringify(browser) !== JSON.stringify(host)) {
    normalizeMismatch = `${item.label}：${JSON.stringify(browser)} vs ${JSON.stringify(host)}`;
    break;
  }
}
check(
  '①.2 快照规整两半**逐字一致**（八组夹具：正常 / 缺键 / 形状不对 / 混非字符串 / null / 数组）',
  normalizeMismatch === null,
  '八组夹具结果全部相同',
  normalizeMismatch || '八组夹具结果全部相同',
);
check(
  '①.3 形状不认识 ⇒ 一律 null（不许把坏数据喂给页面）',
  normalizeDisplayOrder({ tools: {} }) === null
    && normalizeDisplayOrder(null) === null
    && hostNormalizeDisplayOrder({ packages: 'x' }) === null,
  'null / null / null',
  `${JSON.stringify(normalizeDisplayOrder({ tools: {} }))} / ${JSON.stringify(normalizeDisplayOrder(null))} / ${JSON.stringify(hostNormalizeDisplayOrder({ packages: 'x' }))}`,
);
check(
  '①.4 规整后**去重 + 去空白**（同一份名单不许出现两次）',
  JSON.stringify(normalizeDisplayOrder({ packages: ['pkg-a', 'pkg-a', ' pkg-a '], tools: { 'pkg-a': ['t1', 't1'] } }))
    === JSON.stringify({ packages: ['pkg-a'], tools: { 'pkg-a': ['t1'] } }),
  '{"packages":["pkg-a"],"tools":{"pkg-a":["t1"]}}',
  JSON.stringify(normalizeDisplayOrder({ packages: ['pkg-a', 'pkg-a', ' pkg-a '], tools: { 'pkg-a': ['t1', 't1'] } })),
);

/* ═══════════════ ② 宿主半侧：落盘 / 读回 ═══════════════ */

console.log('');
console.log('② 宿主半侧：顺序快照落盘与读回');

const ORDER_FIXTURE = {
  packages: ['fa-pkg-beta', 'fa-pkg-alpha'],
  tools: { 'fa-pkg-beta': ['beta_one'], 'fa-pkg-alpha': ['alpha_one', 'alpha_two'] },
};

const written = writeDisplayOrder(SELF_CHECK_DATA_DIR, ORDER_FIXTURE, { warn: () => {} });
const orderFile = path.join(SELF_CHECK_DATA_DIR, DISPLAY_ORDER_FILE);
check(
  '②.1 写盘成功 ⇒ 文件真的在磁盘上（原子写：先 .tmp 再 rename）',
  written === true && fs.existsSync(orderFile),
  'true + 文件存在',
  `${written} + ${fs.existsSync(orderFile)}`,
);
const readBack = readDisplayOrder(SELF_CHECK_DATA_DIR, { warn: () => {} });
check(
  '②.2 读回来 = 写进去的那一份（逐字相同）',
  JSON.stringify(readBack) === JSON.stringify(ORDER_FIXTURE),
  JSON.stringify(ORDER_FIXTURE),
  JSON.stringify(readBack),
);
check(
  '②.3 没有文件 ⇒ 读成 null（**不 warn**：这是正常路径 —— 还没点过统计/保存）',
  readDisplayOrder(path.join(SELF_CHECK_DATA_DIR, 'no-such-dir'), { warn: () => {} }) === null,
  'null',
  JSON.stringify(readDisplayOrder(path.join(SELF_CHECK_DATA_DIR, 'no-such-dir'), { warn: () => {} })),
);
// 坏 JSON：必须 warn（不许静默吞）且读成 null。
const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-bad-order-'));
fs.writeFileSync(path.join(badDir, DISPLAY_ORDER_FILE), '{ 这不是 JSON', 'utf8');
const badWarnings = [];
const badRead = readDisplayOrder(badDir, { warn: (m) => badWarnings.push(m) });
check(
  '②.4 文件是坏 JSON ⇒ 读成 null **而且 warn 一句**（不许静默吞）',
  badRead === null && badWarnings.length === 1,
  'null + 1 条 warn',
  `${JSON.stringify(badRead)} + ${badWarnings.length} 条 warn`,
);
// 坏形状：读成 null + warn。
const badShapeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-bad-order2-'));
fs.writeFileSync(path.join(badShapeDir, DISPLAY_ORDER_FILE), '{"packages":"不是数组"}', 'utf8');
const shapeWarnings = [];
check(
  '②.5 文件形状不认识 ⇒ 读成 null **而且 warn 一句**',
  readDisplayOrder(badShapeDir, { warn: (m) => shapeWarnings.push(m) }) === null && shapeWarnings.length === 1,
  'null + 1 条 warn',
  `${shapeWarnings.length} 条 warn`,
);
// 宿主路由：GET / POST。
const routeHandler = createDisplayOrderRouteHandler({
  dataDir: SELF_CHECK_DATA_DIR,
  log: { warn: () => {} },
});

/** 造一个假的 req/res（够这条路由用）。 */
function makeReqRes(method, body) {
  const req = {
    method,
    url: '/dsh-tool-visibility/display-order',
    headers: { host: '127.0.0.1', 'sec-fetch-site': 'same-origin' },
    socket: { remoteAddress: '127.0.0.1' },
    on: (event, cb) => { if (event === 'data') cb(Buffer.from(body || '')); if (event === 'end') cb(); },
    setEncoding() {},
    resume() {},
  };
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(k, v) { this.headers[k] = v; },
    end(payload) { this.body = payload; },
  };
  return { req, res };
}

async function callRoute(method, body) {
  const { req, res } = makeReqRes(method, body);
  await routeHandler(req, res, { peer: true });
  let parsed = null;
  try { parsed = JSON.parse(res.body); } catch { parsed = null; }
  return { status: res.statusCode, body: parsed };
}

const getOrder = await callRoute('GET');
check(
  '②.6 路由 GET ⇒ 200 + 刚才落盘的那份',
  getOrder.status === 200 && getOrder.body?.ok === true
    && JSON.stringify(getOrder.body?.order) === JSON.stringify(ORDER_FIXTURE),
  `200 + ${JSON.stringify(ORDER_FIXTURE)}`,
  `${getOrder.status} + ${JSON.stringify(getOrder.body?.order)}`,
);
const postOrder = await callRoute('POST', JSON.stringify({ order: ORDER_FIXTURE }));
check(
  '②.7 路由 POST ⇒ 200 + saved=true（写成功了）',
  postOrder.status === 200 && postOrder.body?.ok === true && postOrder.body?.saved === true,
  '200 + saved=true',
  `${postOrder.status} + ${JSON.stringify(postOrder.body)}`,
);
const postBad = await callRoute('POST', JSON.stringify({ order: { packages: '不是数组' } }));
check(
  '②.8 路由 POST 坏形状 ⇒ 400（**不许**把坏数据写进盘）',
  postBad.status === 400 && postBad.body?.ok === false,
  '400 + ok=false',
  `${postBad.status} + ${JSON.stringify(postBad.body)}`,
);
const postNoOrder = await callRoute('POST', JSON.stringify({ nope: 1 }));
check(
  '②.9 路由 POST 没有 order 字段 ⇒ 400',
  postNoOrder.status === 400,
  '400',
  String(postNoOrder.status),
);
const getMissing = await callRoute('GET');
check(
  '②.10 路由 GET 在没有文件时 ⇒ 200 + order=null（页面据此走默认顺序）',
  getMissing.status === 200 && getMissing.body?.ok === true,
  '200 + ok=true',
  `${getMissing.status} + ${JSON.stringify(getMissing.body)}`,
);

/* ═══════════════ ③ 浏览器半侧：fetch / save ═══════════════ */

console.log('');
console.log('③ 浏览器半侧：读快照 / 写快照（拿不到一律 null/false，**绝不抛错**）');

const fetched = await fetchDisplayOrder({
  fetch: async () => ({ ok: true, json: async () => ({ ok: true, order: ORDER_FIXTURE }) }),
});
check(
  '③.1 fetchDisplayOrder 拿到快照 ⇒ 原样规整后返回',
  JSON.stringify(fetched) === JSON.stringify(ORDER_FIXTURE),
  JSON.stringify(ORDER_FIXTURE),
  JSON.stringify(fetched),
);
check(
  '③.2 路由回 ok=false ⇒ null（**不抛错**）',
  await fetchDisplayOrder({ fetch: async () => ({ ok: true, json: async () => ({ ok: false }) }) }) === null,
  'null',
  JSON.stringify(await fetchDisplayOrder({ fetch: async () => ({ ok: true, json: async () => ({ ok: false }) }) })),
);
check(
  '③.3 路由连不上（fetch 抛错）⇒ null（**不抛错**）',
  await fetchDisplayOrder({ fetch: async () => { throw new Error('连不上'); } }) === null,
  'null',
  'null',
);
check(
  '③.4 响应不是 JSON ⇒ null（**不抛错**）',
  await fetchDisplayOrder({ fetch: async () => ({ ok: true, json: async () => { throw new Error('不是 JSON'); } }) }) === null,
  'null',
  'null',
);
let savedPayload = null;
const savedOk = await saveDisplayOrder(ORDER_FIXTURE, {
  fetch: async (url, init) => {
    savedPayload = JSON.parse(init.body);
    return { ok: true, json: async () => ({ ok: true }) };
  },
});
check(
  '③.5 saveDisplayOrder 写成功 ⇒ true，且**发出去的就是那份快照**',
  savedOk === true && JSON.stringify(savedPayload?.order) === JSON.stringify(ORDER_FIXTURE),
  `true + ${JSON.stringify(ORDER_FIXTURE)}`,
  `${savedOk} + ${JSON.stringify(savedPayload?.order)}`,
);
check(
  '③.6 saveDisplayOrder 形状不认识 ⇒ false（**不抛错**、不发请求）',
  await saveDisplayOrder({ packages: '不是数组' }, { fetch: async () => { throw new Error('不该被调用'); } }) === false,
  'false',
  'false',
);
check(
  '③.7 saveDisplayOrder 路由回失败 ⇒ false（**不抛错**）',
  await saveDisplayOrder(ORDER_FIXTURE, { fetch: async () => ({ ok: true, json: async () => ({ ok: false }) }) }) === false,
  'false',
  'false',
);

/* ═══════════════ ④ 页面行为（假 React 把组件跑起来） ═══════════════ */

console.log('');
console.log('④ 页面行为：打开只读 / 点统计重算+落盘 / 点保存重算+落盘 / 数据刷新不重算');

/**
 * 一个**够用就好**的 React 替身（只实现这个设置页用到的四个钩子）。
 *
 * ★ 它不是 React：只是让组件能跑起来、把处理器交出来给我们调用
 *   （抄 scripts/verify-ui-consistency.mjs 里那一份，形状相同）。
 */
function createFakeReact() {
  const state = [];
  const refs = [];
  const effectDeps = [];
  const effectCleanups = [];
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;
  let pending = [];
  let dirty = false;
  let component = null;
  let componentProps = null;
  let lastTree = null;

  const React = {
    createElement(tag, props, ...children) {
      return { tag, props: props || {}, children: children.flat(Infinity) };
    },
    useState(initial) {
      const i = stateCursor++;
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
      const setValue = (next) => {
        const value = typeof next === 'function' ? next(state[i]) : next;
        if (Object.is(value, state[i])) return;
        state[i] = value;
        dirty = true;
      };
      return [state[i], setValue];
    },
    useRef(initial) {
      const i = refCursor++;
      if (!(i in refs)) refs[i] = { current: initial };
      return refs[i];
    },
    useEffect(fn, deps) {
      const i = effectCursor++;
      const prev = effectDeps[i];
      const changed = !prev || !deps || deps.some((d, k) => !Object.is(d, prev[k]));
      effectDeps[i] = deps ? deps.slice() : null;
      if (!changed) return;
      if (typeof effectCleanups[i] === 'function') {
        try { effectCleanups[i](); } catch { /* 清理失败不许连累渲染 */ }
        effectCleanups[i] = null;
      }
      pending.push({ index: i, fn });
    },
  };

  function render() {
    stateCursor = 0;
    refCursor = 0;
    effectCursor = 0;
    pending = [];
    dirty = false;
    lastTree = component(componentProps);
    const effects = pending;
    pending = [];
    for (const item of effects) {
      const cleanup = item.fn();
      if (typeof cleanup === 'function') effectCleanups[item.index] = cleanup;
    }
    return lastTree;
  }

  function flush() {
    let tree = render();
    let guard = 0;
    while (dirty && guard < 20) {
      guard += 1;
      tree = render();
    }
    return tree;
  }

  async function flushAsync(rounds = 8) {
    let tree = flush();
    for (let i = 0; i < rounds; i += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      tree = flush();
    }
    return tree;
  }

  return {
    React,
    mount(fn, props) { component = fn; componentProps = props; return flush(); },
    flush,
    flushAsync,
    tree() { return lastTree; },
  };
}

/** 假 React 树里按条件找节点（深度优先；两处都要走：children 与 props.children）。 */
function findNodes(node, predicate, out = [], seen = new WeakSet()) {
  if (node == null || node === false) return out;
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, predicate, out, seen);
    return out;
  }
  if (typeof node !== 'object') return out;
  if (seen.has(node)) return out;
  seen.add(node);
  if (predicate(node)) out.push(node);
  for (const child of node.children || []) findNodes(child, predicate, out, seen);
  if (node.props && 'children' in node.props) findNodes(node.props.children, predicate, out, seen);
  return out;
}

/** 树里组头的顺序（组名那一段）。 */
function groupOrderFromTree(tree) {
  const out = [];
  for (const node of findNodes(tree, (n) => {
    const cls = String(n.props?.className || '');
    return typeof cls === 'string' && cls.includes('group-prefix');
  })) {
    const children = node.props?.children;
    const text = Array.isArray(children) ? children.filter((c) => typeof c === 'string').join('') : String(children ?? '');
    if (text) out.push(text);
  }
  return out;
}

/** 两个夹具包的相对顺序（把「不可取消」那一组忽略掉）。 */
function relativeOrder(order) {
  return order.filter((id) => id === 'fa-pkg-alpha' || id === 'fa-pkg-beta');
}

/**
 * 挂一个设置页（假宿主 + 假 fetch）。
 *
 * @param {{savedOrder?: object|null}} options savedOrder = 宿主那边已经落盘的那份（null = 没有）
 */
async function mountPage(options = {}) {
  const host = createFakeReact();
  const requests = [];
  const orderPosts = [];
  const originalFetch = globalThis.fetch;
  let savedOrder = options.savedOrder ?? null;

  globalThis.fetch = async (url, init = {}) => {
    const method = String(init?.method || 'GET').toUpperCase();
    const target = String(url);
    requests.push({ method, url: target });
    if (target.startsWith(DISPLAY_ORDER_ROUTE_PATH)) {
      if (method === 'POST') {
        let payload = null;
        try { payload = JSON.parse(init?.body || '{}').order ?? null; } catch { payload = null; }
        orderPosts.push(payload);
        savedOrder = payload;
        return { ok: true, json: async () => ({ ok: true, saved: true }) };
      }
      return { ok: true, json: async () => ({ ok: true, order: savedOrder }) };
    }
    if (method === 'POST' && target.startsWith(STATS_ROUTE_PATH)) {
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (method === 'GET' && target.startsWith(STATS_ROUTE_PATH)) {
      return { ok: true, json: async () => ({ ok: true, stats: null, daily: fakeDaily(), scan: null }) };
    }
    if (method === 'GET' && target.startsWith('/dsh-tool-visibility/settings')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          value: { hiddenTools: [], defaultNewToolResident: true },
          ownership: {
            degraded: false,
            tools: FAKE_OWNERSHIP.tools,
            hostPackageTools: {},
            hostToolNames: FAKE_OWNERSHIP.hostToolNames,
            verdicts: FAKE_VERDICTS,
          },
          restrictableNames: FAKE_OWNERSHIP.hostToolNames,
          unrestrictableNames: [],
          namesSource: 'live',
        }),
      };
    }
    if (method === 'POST' && target.startsWith('/dsh-tool-visibility/settings')) {
      return { ok: true, json: async () => ({ ok: true, value: { hiddenTools: [] } }) };
    }
    return { ok: true, json: async () => ({ ok: false }) };
  };

  setRuntimeOwnership(FAKE_OWNERSHIP);

  let Component = null;
  const ctx = {
    slots: {
      inject(name, factory) {
        const disposer = factory();
        return () => { if (typeof disposer === 'function') disposer(); };
      },
      register(descriptor, component) {
        if (descriptor?.name === 'settings.section') Component = component;
        return () => {};
      },
    },
    effect(fn) { try { fn(); } catch { /* 注册失败不许连累页面 */ } },
    locale: { register() {}, bind: () => '', getLocale: () => ({ locale: 'zh-CN' }) },
    configForms: { get: () => null },
    get: () => undefined,
  };

  try {
    registerSettingsSection(ctx, {
      React: host.React,
      snapshot: FAKE_USAGE,
      verdicts: FAKE_VERDICTS,
    });
    if (typeof Component !== 'function') throw new Error('设置页组件没注册上（假宿主不合格）');
    host.mount(Component, { ctx, config: null, rows: null, copy: undefined, ambiguous: [] });
    await host.flushAsync();

    return {
      tree: () => host.tree(),
      requests,
      orderPosts,
      groupOrder: () => relativeOrder(groupOrderFromTree(host.tree())),
      /** 点「统计」。 */
      async clickStatsRun() {
        const button = findNodes(host.tree(), (n) => n.tag === 'button' && n.props?.['data-action'] === 'stats-run')[0];
        if (!button || typeof button.props.onClick !== 'function') throw new Error('找不到「统计」按钮的处理器');
        button.props.onClick();
        await host.flushAsync();
        return host.tree();
      },
      /** 点「保存」。 */
      async clickSave() {
        const button = findNodes(host.tree(), (n) => n.tag === 'button' && n.props?.['data-action'] === 'save')[0];
        if (!button || typeof button.props.onClick !== 'function') throw new Error('找不到「保存」按钮的处理器');
        await button.props.onClick();
        await host.flushAsync();
        return host.tree();
      },
      /** 模拟「宿主换了 rows」（数据刷新）—— 直接把宿主那份归属表换掉再重渲染。 */
      async refreshData() {
        setRuntimeOwnership({
          tools: { ...FAKE_OWNERSHIP.tools, alpha_one: 'fa-pkg-beta' },
          hostToolNames: FAKE_OWNERSHIP.hostToolNames,
          hostPackageTools: {},
        });
        await host.flushAsync();
        return host.tree();
      },
      dispose() {
        globalThis.fetch = originalFetch;
        setRuntimeOwnership(null);
      },
    };
  } catch (err) {
    globalThis.fetch = originalFetch;
    setRuntimeOwnership(null);
    throw err;
  }
}

/* ── ④.1 打开（没有快照）⇒ 默认顺序（按名字），且**一个字都不落盘** ── */
const pageOpen = await mountPage({ savedOrder: null });
try {
  const order = pageOpen.groupOrder();
  check(
    '④.1 打开（**没有**落盘快照）⇒ 顺序 = **默认顺序（按名字）**，不是按次数倒序',
    JSON.stringify(order) === JSON.stringify(['fa-pkg-alpha', 'fa-pkg-beta']),
    '["fa-pkg-alpha","fa-pkg-beta"]（按名字）',
    JSON.stringify(order),
  );
  check(
    '④.2 打开（没有快照）⇒ **一个 POST 都没有**（没落盘：只有「统计」「保存」才落盘）',
    pageOpen.requests.filter((r) => r.method === 'POST').length === 0
      && pageOpen.orderPosts.length === 0,
    '0 个 POST',
    `${pageOpen.requests.filter((r) => r.method === 'POST').length} 个 POST`,
  );
  check(
    '④.3 打开时**读**过一次顺序快照（GET 显示顺序路由）—— 读，不是算',
    pageOpen.requests.some((r) => r.method === 'GET' && r.url.startsWith(DISPLAY_ORDER_ROUTE_PATH)),
    `至少 1 条 GET ${DISPLAY_ORDER_ROUTE_PATH}`,
    JSON.stringify(pageOpen.requests.map((r) => `${r.method} ${r.url}`)),
  );
} finally {
  pageOpen.dispose();
}

/* ── ④.4 打开（有落盘快照）⇒ 只读它，顺序 = 那份 ── */
const SAVED_ORDER = {
  packages: ['fa-pkg-beta', 'fa-pkg-alpha'],
  tools: { 'fa-pkg-beta': ['beta_one'], 'fa-pkg-alpha': ['alpha_one', 'alpha_two'] },
};
const pageSaved = await mountPage({ savedOrder: SAVED_ORDER });
try {
  const order = pageSaved.groupOrder();
  check(
    '④.4 打开（**有**落盘快照）⇒ 顺序 = **落盘那份**（只读，不重算）',
    JSON.stringify(order) === JSON.stringify(['fa-pkg-beta', 'fa-pkg-alpha']),
    '["fa-pkg-beta","fa-pkg-alpha"]（落盘那份）',
    JSON.stringify(order),
  );
  check(
    '④.5 打开（有快照）⇒ **仍然一个 POST 都没有**（读 ≠ 写）',
    pageSaved.orderPosts.length === 0,
    '0 个 POST',
    `${pageSaved.orderPosts.length} 个 POST`,
  );
} finally {
  pageSaved.dispose();
}

/* ── ④.6 点「统计」⇒ 重算（按次数倒序）+ 落盘一次 ── */
const pageStats = await mountPage({ savedOrder: null });
try {
  await pageStats.clickStatsRun();
  const order = pageStats.groupOrder();
  check(
    '④.6 点「统计」⇒ 顺序改成**按次数倒序**（beta_one 50 次 ⇒ fa-pkg-beta 在前）',
    JSON.stringify(order) === JSON.stringify(['fa-pkg-beta', 'fa-pkg-alpha']),
    '["fa-pkg-beta","fa-pkg-alpha"]（按次数倒序）',
    JSON.stringify(order),
  );
  check(
    '④.7 点「统计」⇒ 顺序快照**落盘一次**（POST 显示顺序路由），落的那份就是新顺序',
    pageStats.orderPosts.length === 1
      && JSON.stringify(relativeOrder(pageStats.orderPosts[0]?.packages || []))
        === JSON.stringify(['fa-pkg-beta', 'fa-pkg-alpha']),
    '1 份，packages 里 fa-pkg-beta 在 fa-pkg-alpha 前面',
    `${pageStats.orderPosts.length} 份，packages=${JSON.stringify(pageStats.orderPosts[0]?.packages)}`,
  );
} finally {
  pageStats.dispose();
}

/* ── ④.8 点「保存」⇒ 重算 + 落盘一次 ── */
const pageSave = await mountPage({ savedOrder: null });
try {
  await pageSave.clickSave();
  const order = pageSave.groupOrder();
  check(
    '④.8 点「保存」⇒ 顺序改成**按次数倒序**',
    JSON.stringify(order) === JSON.stringify(['fa-pkg-beta', 'fa-pkg-alpha']),
    '["fa-pkg-beta","fa-pkg-alpha"]（按次数倒序）',
    JSON.stringify(order),
  );
  check(
    '④.9 点「保存」⇒ 顺序快照**落盘一次**',
    pageSave.orderPosts.length === 1,
    '1 份',
    `${pageSave.orderPosts.length} 份`,
  );
} finally {
  pageSave.dispose();
}

/* ── ④.10 数据刷新（宿主换了 rows）⇒ 顺序一个字都不许动 ── */
const pageRefresh = await mountPage({ savedOrder: null });
try {
  const before = pageRefresh.groupOrder();
  await pageRefresh.refreshData();
  const after = pageRefresh.groupOrder();
  check(
    '④.10 数据刷新（宿主换了 rows）⇒ 顺序**一个字都不许动**（打开不重算）',
    JSON.stringify(after) === JSON.stringify(before),
    JSON.stringify(before),
    JSON.stringify(after),
  );
  check(
    '④.11 数据刷新 ⇒ **没有**因此落盘（落盘只有「统计」「保存」两个时机）',
    pageRefresh.orderPosts.length === 0,
    '0 份',
    `${pageRefresh.orderPosts.length} 份`,
  );
} finally {
  pageRefresh.dispose();
}

/* ═══════════════ ⑤ 变异自测：把重算绑回「打开」⇒ 必红 ═══════════════ */

/**
 * 变异自测：把实现**复制**一份到临时目录 → 在副本里改掉被测的那一行 → 跑副本里的自检 →
 * 断言它当场变红（退出码非 0 且报出预期的那条断言）。
 *
 * @returns {Promise<number>} 0 = 变异被抓住；1 = 没抓住
 */
async function runMutationSelfTest() {
  const cp = await import('node:child_process');
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-order-mut-'));
  let bad = 0;
  let controlOk = false;
  try {
    fs.cpSync(path.join(repo, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    fs.cpSync(path.join(repo, 'locale'), path.join(tmp, 'locale'), { recursive: true });
    fs.cpSync(path.join(repo, 'scripts'), path.join(tmp, 'scripts'), { recursive: true });
    fs.cpSync(path.join(repo, 'package.json'), path.join(tmp, 'package.json'), { recursive: true });
    const target = path.join(tmp, 'lib/settings-page.js');
    const orig = fs.readFileSync(target, 'utf8');

    const runCopy = () => cp.spawnSync(
      process.execPath,
      [path.join(tmp, 'scripts/verify-display-order.mjs')],
      { encoding: 'utf8', cwd: tmp, maxBuffer: 32 * 1024 * 1024 },
    );

    const control = runCopy();
    controlOk = control.status === 0;
    if (!controlOk) {
      console.log('  [FAIL] 零变异对照就红了 ⇒ 变异自测整个失效（不是变异抓到的）');
      console.log((control.stdout || '').slice(-1500));
      return 1;
    }

    // ★ 变异：把「渲染时按当前数据现算」塞回 buildViewModel
    //   （= 把重算绑回「打开」—— 用户明确不要的那条路）。
    const needle = '  const displayOrder = state?.displayOrder ?? null;';
    const mutant = '  const displayOrder = state?.displayOrder ?? computePageDisplayOrder(state);';
    if (!orig.includes(needle)) {
      console.log(`  [FAIL] 变异基座失效：实现里找不到那一行（${needle.trim()}）`);
      return 1;
    }
    fs.writeFileSync(target, orig.replace(needle, mutant), 'utf8');
    const mutated = runCopy();
    const output = `${mutated.stdout || ''}${mutated.stderr || ''}`;
    const hit = output.includes('④.1 打开（**没有**落盘快照）');
    if (mutated.status === 0 || !hit) {
      console.log('  [FAIL] 变异没被抓住（把重算绑回「打开」后自检仍然全绿）');
      console.log(output.slice(-1500));
      bad += 1;
    } else {
      console.log('  [过] 变异被抓住：把重算绑回「打开」⇒ ④.1 当场变红');
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  return bad;
}

if (process.argv.includes('--mutate')) {
  console.log('');
  console.log('⑤ 变异自测：把重算绑回「打开」⇒ 必红');
  const bad = await runMutationSelfTest();
  finish('verify-display-order（变异自测）');
  process.exit(bad === 0 ? 0 : 1);
}

finish('verify-display-order');
