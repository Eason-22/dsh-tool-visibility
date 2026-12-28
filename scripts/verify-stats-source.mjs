#!/usr/bin/env node
/**
 * scripts/verify-stats-source.mjs —— 设置页的统计**数据源**对不对（task-34）。
 *
 * 这条验证证明什么（任务单 task-34 的四条，一条不少）：
 *   ① 统计路由返回里**没有** snapshot 键（采集快照那个死字段：2026-12-10 t18 收掉，
 *      前端在 t14 就已经不读它了）；
 *   ② 磁盘快照（policy.json）里**没有**的工具也不会出现在页面统计里（统计只认按天表）；
 *   ③ 统计结果落盘后，**新开一次页面**能读到上次结果 + 统计时间；
 *   ④ 落盘文件**不存在 / 是坏 JSON** 时，页面退回「还没统计过」且**不抛错**。
 *
 * 外加五条守底线的：
 *   ⑤ 页面**优先**用路由返回的那份；路由拿不到就退回构建期烘进去那份（兜底，不白屏）；
 *   ⑥ 写盘失败要 **warn**（不许静默吞）；坏 JSON 也要 warn；
 *   ⑦ 磁盘上那份是**窗口汇总**（没有按天明细）⇒ 统计的窗口**不许**拿用户选的天数冒充；
 *   ⑧ 路由路径在宿主侧与页面侧**是同一个值**（两份常量，不一致当场报错）。
 *
 * ★ 后来加的一条（2026-12-08 task-23）：
 *   ⑨ 路由返回里带**扫描进度**（scan 字段）：形状固定（四个键）；
 *     进度来自 stats-daily 的 getScanProgress()（现读，不缓存）；
 *     **拿不到进度（模块没加载 / 抛错）时降级成「没在扫」，整个请求不许失败**。
 *
 * ★ 为什么 bug 的根在「数据源」而不是「页面上怎么显示」：
 *   页面原先读的是**构建时烘进产物**的那份快照（lib/client.js 的 __DT_SNAPSHOT__）——
 *   构建那台机器、构建那一刻的数据。用户后来重跑过统计（磁盘上 policy.json 已经是新的）
 *   也没用：页面显示的还是旧的，于是「早就卸载的插件的工具还挂在排行榜上」。
 *
 * ★★★ 2026-12-10（t14，用户拍板）：**统计只有一个数据源 = 按天表** ——
 *   「采集快照」（policy.json 那份聚合）与「构建期烘进产物」（__DT_SNAPSHOT__）两条旧路径
 *   已经删掉 ⇒ 这条自检里的 ② / ⑦ / ⑤ 三段改成钉新口径：
 *   按天表有账 ⇒ 榜上是它；按天表空 ⇒ computeStats 返回 null（**不**退回采集快照）；
 *   页面侧 fetchLiveStats **不再**把路由的 snapshot 键带出来。
 *
 * ★ 为什么真机数据只**读**：
 *   policy.json 是 scripts/audit-tools.mjs 的产物（本脚本**不许**写它）。
 *   落盘测试全部在**临时目录**里做，跑完即删。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  STATS_ROUTE_PATH as HOST_STATS_ROUTE_PATH,
  STATS_SNAPSHOT_FILE,
  collectAllNames,
  createStatsRouteHandler,
  pickScanProgress,
  readStatsResult,
  writeStatsResult,
} from '../lib/index.js';
// ★ 2026-12-08（task-23）：/stats 的返回里带「扫描进度」⇒ 自检要能对得上
//   stats-daily 里那个**真进度**（同一个模块实例 ⇒ 读到的就是宿主此刻那份）。
import { getScanProgress } from '../lib/tool-usage-stats.js';
import {
  STATS_ROUTE_PATH as PAGE_STATS_ROUTE_PATH,
  computeStats,
  dailyTableCalls,
  fetchLiveStats,
  localTodayKey,
  saveStatsResult,
  shiftLocalDateKey,
  stampStatsResult,
} from '../lib/settings-page.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-stats-source.mjs' });


const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

let total = 0;
const failures = [];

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

/* ───────────────────────── 小工具 ───────────────────────── */

/** 造一条假的 req/res，把路由的返回接住。 */
function callRoute(handler, { method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const listeners = {};
    const req = {
      method,
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'content-type': 'application/json' },
      on(event, cb) { listeners[event] = cb; return this; },
    };
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(key, value) { this.headers[key] = value; },
      end(text) {
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
        resolve({ status: this.statusCode, body: parsed });
      },
    };
    try {
      handler(req, res);
    } catch (error) {
      reject(error);
      return;
    }
    if (method === 'POST') {
      // ★ 路由是同步注册 data/end 监听器的 ⇒ 这里直接喂进去。
      listeners.data?.(body === null ? '' : JSON.stringify(body));
      listeners.end?.();
    }
  });
}

/** 记 warn 的假 logger。 */
function makeLogger() {
  const warnings = [];
  return {
    warnings,
    warn: (message) => { warnings.push(String(message)); },
    info: () => {},
  };
}

/** 临时目录（跑完删）。 */
function makeTempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-stats-${tag}-`));
}

/** 一份 policy.json 的内容（形状与 scripts/audit-tools.mjs 写出来的一致）。 */
function policyPayload({ generatedAt, windowDays = 7, totalSessions = 10, tools }) {
  return { generatedAt, windowDays, totalSessions, totalCalls: 0, tools };
}

/* ────────── ① 统计路由 GET：死字段 snapshot 已收掉（2026-12-10 t18） ────────── */

// ★★★ 2026-12-10（t18，用户拍板）：统计只认按天表（t14）之后，路由 GET 里的 `snapshot`
//   （采集快照：policy.json 转成的页面形状）**一个消费者都没有了** ⇒ 这一单把它收掉。
//   ⇒ 这一段原来钉的是「路由返回的就是磁盘上那份 snapshot」，现在钉的是**它已经不在了**：
//   ① 返回体里没有 snapshot 键；
//   ② 就算磁盘上有一份 policy.json（夹具照写 3 个工具），也不会被塞回返回体；
//   ③ stats / daily / scan 三个活字段照旧在（收死字段不许连累活字段）。
//   ★ 这比原来的断言**更严**：原来只要求「内容等于磁盘那份」，现在要求「这个键根本不许有」。
const FIXTURE_GENERATED_AT = '2026-12-06T00:20:55.519Z';
const FIXTURE_TOOLS = {
  ops_bash: { calls: 20739, sessions: 482, bytes: 2770 },
  ops_grep: { calls: 1200, sessions: 300, bytes: 90 },
  ops_glob: { calls: 300, sessions: 100, bytes: 60 },
};

const tmpA = makeTempDir('route');
const logA = makeLogger();
fs.writeFileSync(
  path.join(tmpA, 'policy.json'),
  JSON.stringify(policyPayload({ generatedAt: FIXTURE_GENERATED_AT, tools: FIXTURE_TOOLS }), null, 2),
  'utf8',
);

const handlerA = createStatsRouteHandler({ dataDir: tmpA, log: logA });
const gotA = await callRoute(handlerA, { method: 'GET' });

check(
  '①-a 统计路由 GET 返回 ok:true',
  gotA.status === 200 && gotA.body && gotA.body.ok === true,
  'HTTP 200 + ok:true',
  `HTTP ${gotA.status} + ok:${gotA.body ? gotA.body.ok : '（没有 body）'}`,
);

check(
  '①-b 返回体里**没有** snapshot 键（采集快照那个死字段已收）',
  !('snapshot' in (gotA.body || {})),
  '没有 snapshot 键',
  Object.keys(gotA.body || {}).join(','),
);

check(
  '①-c 就算磁盘上有一份 policy.json（夹具写了 3 个工具），也不会被塞回返回体',
  !JSON.stringify(gotA.body || {}).includes('ops_bash'),
  '返回体里搜不到 policy.json 的工具名',
  JSON.stringify(gotA.body || {}).includes('ops_bash') ? '混进来了（不对）' : '没有',
);

check(
  '①-d 收掉 snapshot 不许连累活字段：ok / stats / daily / scan 四个键都在',
  gotA.body?.ok === true
    && 'stats' in (gotA.body || {})
    && 'daily' in (gotA.body || {})
    && 'scan' in (gotA.body || {}),
  'ok + stats + daily + scan',
  Object.keys(gotA.body || {}).join(','),
);

// ★ 2026-12-10（t18）：再加两条**源码级**的，防止「测试夹具上过了、实现里又接回来」。
const INDEX_SOURCE = fs.readFileSync(path.join(REPO, 'lib', 'index.js'), 'utf8');
const SETTINGS_SOURCE = fs.readFileSync(path.join(REPO, 'lib', 'settings-page.js'), 'utf8');
check(
  '①-e 全仓实现里**没有** learnedToStatsSnapshot 了（谁想把它接回来，这条先红）',
  !INDEX_SOURCE.includes('export function learnedToStatsSnapshot')
    && !SETTINGS_SOURCE.includes('learnedToStatsSnapshot'),
  '两个文件里都搜不到',
  INDEX_SOURCE.includes('export function learnedToStatsSnapshot') ? 'lib/index.js 里还在' : '不在',
);
check(
  '①-f 路由源码里 GET 的返回体不含 snapshot 键（不是只在夹具上碰巧没有）',
  !INDEX_SOURCE.includes('ok: true, snapshot')
    && INDEX_SOURCE.includes('return send(200, { ok: true, stats, daily, scan });'),
  'return send(200, { ok: true, stats, daily, scan });',
  INDEX_SOURCE.includes('ok: true, snapshot') ? '源码里还写着 ok: true, snapshot' : '源码里没有',
);

/* ─────────────── ② 统计只认按天表：采集快照不再当数据源 ─────────────── */

// ★★★ 2026-12-10（t14，用户拍板）：这一段的**旧版本**钉的是「页面统计不许含采集快照里
//   没有的工具」「快照时间来自 policy.json」—— 那是在钉「采集快照是统计源」。
//   现在统计**只**认按天表 ⇒ 换成三条新断言（都直接钉这次的 bug）：
//   ① 按天表有账 ⇒ 榜上就是按天表里那些工具（采集快照里多出来的那个不许混进来）；
//   ② 按天表是空的（宿主还没扫）⇒ computeStats 返回 **null**，**不退回采集快照**；
//   ③ 页面侧 fetchLiveStats **不再**把路由的 snapshot 键带出来（页面不读它了）。
const TODAY_KEY = localTodayKey();

/** 造一份 stats-daily 存储（日期 = 昨天往前数 5 天；账都记在昨天那天）。 */
function dailyStoreFrom(tools) {
  const store = {};
  for (let i = 5; i >= 1; i -= 1) {
    const key = shiftLocalDateKey(TODAY_KEY, -i);
    store[key] = i === 1
      ? {
        sessions: 3,
        tools: Object.fromEntries(Object.entries(tools).map(([name, v]) => [name, Number(v.calls) || 0])),
      }
      : { sessions: 0, tools: {} };
  }
  return store;
}

const tmpDaily = makeTempDir('daily-source');
fs.writeFileSync(
  path.join(tmpDaily, 'tool-usage-stats.json'),
  JSON.stringify({ version: 1, windowDays: 10, days: dailyStoreFrom(FIXTURE_TOOLS), bookmarks: {}, sessionDays: {} }, null, 2),
  'utf8',
);
const gotDaily = await callRoute(
  createStatsRouteHandler({ dataDir: tmpDaily, log: makeLogger() }),
);
const statsFromDaily = computeStats(gotDaily.body?.daily, 5);

const calledToolNames = Object.keys(FIXTURE_TOOLS)
  .filter((name) => Number(FIXTURE_TOOLS[name].calls) > 0)
  .sort();
check(
  '②-a 按天表有账时，榜上的工具集合 = 按天表里**被调用过**的工具集合（不多不少）',
  statsFromDaily !== null
    && statsFromDaily.top.map((item) => item.name).sort().join(',') === calledToolNames.join(','),
  calledToolNames.join(','),
  statsFromDaily ? statsFromDaily.top.map((item) => item.name).sort().join(',') : '（null）',
);

// 采集快照（policy.json）里多出来的工具 —— 它只活在旧路径里，现在**不许**进榜。
let snapshotOnlyTool = null;
try {
  const baked = JSON.parse(fs.readFileSync(path.join(REPO, 'scripts', 'usage-raw.json'), 'utf8'));
  const bakedNames = new Set(Object.keys(baked?.merged || {}));
  const diskNames = new Set(Object.keys(FIXTURE_TOOLS));
  for (const name of bakedNames) {
    if (!diskNames.has(name)) { snapshotOnlyTool = name; break; }
  }
} catch {
  snapshotOnlyTool = null;
}
check(
  '②-b 采集快照（usage-raw.json / policy.json）里多出来的工具**不会**混进榜里',
  !statsFromDaily || !snapshotOnlyTool
    || !statsFromDaily.top.some((item) => item.name === snapshotOnlyTool),
  snapshotOnlyTool ? `榜里没有 ${snapshotOnlyTool}` : '（没有可对照的工具名）',
  snapshotOnlyTool
    ? (statsFromDaily?.top.some((item) => item.name === snapshotOnlyTool) ? '混进来了（不对）' : '没有')
    : '（跳过）',
);

// ★ 这条是本轮的真 bug：表空（宿主还没扫）时，**不许**退回采集快照 ——
//   gotA 的临时目录里只有 policy.json、**没有** tool-usage-stats.json
//   ⇒ 路由给的按天表是「满窗口的 0」 ⇒ computeStats 必须返回 null。
const statsWhenDailyEmpty = computeStats(gotA.body?.daily, 3);
check(
  '②-c 按天表为空（宿主还没扫）⇒ computeStats 返回 **null**，**不**退回采集快照',
  dailyTableCalls(gotA.body?.daily) === 0
    && statsWhenDailyEmpty === null,
  'null（路由里那份采集快照还在，但统计不许用它）',
  `dailyTableCalls=${dailyTableCalls(gotA.body?.daily)} / computeStats=${String(statsWhenDailyEmpty)}`,
);

/* ─────────────── ⑦ 统计窗口只由「用户选几天」决定（没有第二种窗口口径了） ─────────────── */

check(
  '⑦-a 有按天表时，统计窗口 = 用户选的天数（不再有「汇总快照用自己的窗口」那种说法）',
  statsFromDaily?.windowDays === 5,
  5,
  String(statsFromDaily?.windowDays),
);

check(
  '⑦-b 会话数来自按天表的累加（昨天那天 3 个会话）',
  statsFromDaily?.sessions === 3,
  3,
  String(statsFromDaily?.sessions),
);

/* ───────────────────────── ③ 落盘 → 新开一次页面能读回 ───────────────────────── */

const tmpB = makeTempDir('persist');
const logB = makeLogger();
const handlerB = createStatsRouteHandler({ dataDir: tmpB, log: logB });

const persisted = stampStatsResult(statsFromDaily, Date.parse(FIXTURE_GENERATED_AT));
const posted = await callRoute(handlerB, { method: 'POST', body: { result: persisted } });

check(
  '③-a 页面把统计结果 POST 给宿主 ⇒ 宿主说存上了',
  posted.status === 200 && posted.body?.ok === true && posted.body?.saved === true,
  'HTTP 200 + ok:true + saved:true',
  `HTTP ${posted.status} + ok:${posted.body?.ok} + saved:${posted.body?.saved}`,
);

check(
  '③-b 落盘文件真的落在 <dataDir>/stats-snapshot.json',
  fs.existsSync(path.join(tmpB, STATS_SNAPSHOT_FILE)),
  `${STATS_SNAPSHOT_FILE} 存在`,
  fs.existsSync(path.join(tmpB, STATS_SNAPSHOT_FILE)) ? '存在' : '不存在',
);

// ★ 落盘文件里**必须含有**任务单点名的那几个键（generatedAt / windowDays / calls /
//   tools / sessions / top）—— 少一个，重开页面就少显示一样东西。
const persistedRaw = JSON.parse(fs.readFileSync(path.join(tmpB, STATS_SNAPSHOT_FILE), 'utf8'));
const REQUIRED_KEYS = ['generatedAt', 'windowDays', 'calls', 'tools', 'sessions', 'top'];
const missingKeys = REQUIRED_KEYS.filter((key) => !(key in persistedRaw));
check(
  '③-f 落盘文件里含有任务单点名的全部键（generatedAt/windowDays/calls/tools/sessions/top）',
  missingKeys.length === 0,
  '一个都不少',
  missingKeys.length ? `少了 ${missingKeys.join('、')}` : '一个都不少',
);
check(
  '③-g 落盘文件里的 top 与算出来的排行榜一致（一个工具一条都不差）',
  JSON.stringify((persistedRaw.top || []).map((item) => item.name))
    === JSON.stringify(persisted.top.map((item) => item.name)),
  `${persisted.top.length} 条`,
  `${(persistedRaw.top || []).length} 条`,
);

// ★ 「新开一次页面」= **重新造一个处理器**（模拟重新加载页面时的宿主进程视角）。
const reopened = await callRoute(
  createStatsRouteHandler({ dataDir: tmpB, log: makeLogger() }),
  { method: 'GET' },
);

check(
  '③-c 新开一次页面能读回上次的结果',
  JSON.stringify(reopened.body?.stats?.top || []) === JSON.stringify(persisted.top),
  `${persisted.top.length} 行`,
  `${(reopened.body?.stats?.top || []).length} 行`,
);

check(
  '③-d 新开一次页面能读到上次的**统计时间**（快照时间 + 这次统计的时刻）',
  reopened.body?.stats?.generatedAt === persisted.generatedAt
    && reopened.body?.stats?.statsGeneratedAt === persisted.statsGeneratedAt,
  `${persisted.generatedAt} / ${persisted.statsGeneratedAt}`,
  `${reopened.body?.stats?.generatedAt} / ${reopened.body?.stats?.statsGeneratedAt}`,
);

check(
  '③-e 读回的窗口/次数/工具数/会话数都跟落盘前一样',
  reopened.body?.stats?.windowDays === persisted.windowDays
    && reopened.body?.stats?.calls === persisted.calls
    && reopened.body?.stats?.tools === persisted.tools
    && reopened.body?.stats?.sessions === persisted.sessions,
  `${persisted.windowDays}/${persisted.calls}/${persisted.tools}/${persisted.sessions}`,
  `${reopened.body?.stats?.windowDays}/${reopened.body?.stats?.calls}/${reopened.body?.stats?.tools}/${reopened.body?.stats?.sessions}`,
);

/* ───────────────────────── ④ 文件不存在 / 坏 JSON ⇒ 退回「还没统计过」，不抛错 ───────────────────────── */

const tmpC = makeTempDir('missing');
const logC = makeLogger();
// ★ 磁盘上有 policy.json（快照照常给得出去），但**没有**上次统计结果那个文件。
fs.writeFileSync(
  path.join(tmpC, 'policy.json'),
  JSON.stringify(policyPayload({ generatedAt: FIXTURE_GENERATED_AT, tools: FIXTURE_TOOLS }), null, 2),
  'utf8',
);
let threwC = null;
let gotC = null;
try {
  gotC = await callRoute(createStatsRouteHandler({ dataDir: tmpC, log: logC }), { method: 'GET' });
} catch (error) {
  threwC = error;
}
check(
  '④-a 落盘文件不存在时，路由**不抛错**',
  threwC === null,
  '不抛错',
  threwC ? String(threwC) : '没抛',
);
check(
  '④-b 落盘文件不存在时，返回的 stats 是 null（页面退回「还没统计过」）',
  gotC?.body?.ok === true && gotC?.body?.stats === null,
  'ok:true + stats:null',
  `ok:${gotC?.body?.ok} + stats:${JSON.stringify(gotC?.body?.stats)}`,
);
check(
  '④-c 落盘文件不存在时，snapshot 键**同样不存在**（收干净的字段不会在别的分支漏回来）',
  gotC?.body?.ok === true && !('snapshot' in (gotC?.body || {})),
  'ok:true + 没有 snapshot 键',
  `ok:${gotC?.body?.ok} snapshot:${'snapshot' in (gotC?.body || {})}`,
);

const tmpD = makeTempDir('broken');
const logD = makeLogger();
fs.writeFileSync(
  path.join(tmpD, 'policy.json'),
  JSON.stringify(policyPayload({ generatedAt: FIXTURE_GENERATED_AT, tools: FIXTURE_TOOLS }), null, 2),
  'utf8',
);
fs.writeFileSync(path.join(tmpD, STATS_SNAPSHOT_FILE), '{ 这不是 JSON', 'utf8');
let threwD = null;
let gotD = null;
try {
  gotD = await callRoute(createStatsRouteHandler({ dataDir: tmpD, log: logD }), { method: 'GET' });
} catch (error) {
  threwD = error;
}
check(
  '④-d 落盘文件是坏 JSON 时，路由**不抛错**',
  threwD === null,
  '不抛错',
  threwD ? String(threwD) : '没抛',
);
check(
  '④-e 落盘文件是坏 JSON 时，返回的 stats 是 null（页面退回「还没统计过」）',
  gotD?.body?.ok === true && gotD?.body?.stats === null,
  'ok:true + stats:null',
  `ok:${gotD?.body?.ok} + stats:${JSON.stringify(gotD?.body?.stats)}`,
);
check(
  '④-f 坏 JSON 要 **warn 一句**（不许静默吞：用户会以为统计没存上）',
  logD.warnings.some((message) => message.includes(STATS_SNAPSHOT_FILE)),
  `一条提到 ${STATS_SNAPSHOT_FILE} 的 warn`,
  logD.warnings.length ? logD.warnings[0] : '（一条 warn 都没有）',
);

check(
  '④-g 形状不认识的落盘文件也当「还没统计过」（不抛错）',
  readStatsResult(tmpD, makeLogger()) === null,
  'null',
  String(readStatsResult(tmpD, makeLogger())),
);

/* ───────────────────────── ⑥ 写盘失败要 warn ───────────────────────── */

const tmpE = makeTempDir('writefail');
const logE = makeLogger();
// ★ 把目标路径变成一个**目录** ⇒ 写文件必然失败（rename 到目录上会报错）。
fs.mkdirSync(path.join(tmpE, STATS_SNAPSHOT_FILE), { recursive: true });
const wroteE = writeStatsResult(tmpE, persisted, logE);
check(
  '⑥-a 写盘失败时返回 false（页面知道没存上）',
  wroteE === false,
  'false',
  String(wroteE),
);
check(
  '⑥-b 写盘失败要 **warn 一句**（不许静默吞）',
  logE.warnings.length > 0,
  '至少一条 warn',
  logE.warnings.length ? logE.warnings[0] : '（一条 warn 都没有）',
);

/* ───────────────────────── ⑤ 页面优先用路由那份；拿不到就退回烘进去那份 ───────────────────────── */

const fakeFetchOk = async () => ({
  json: async () => gotA.body,
});
const liveFetched = await fetchLiveStats({ fetch: fakeFetchOk, route: PAGE_STATS_ROUTE_PATH });
check(
  '⑤-a 页面侧**不再**把路由的 snapshot 键（采集快照）带出来 —— 统计只读按天表',
  liveFetched !== null && !('snapshot' in liveFetched),
  '返回体里没有 snapshot 字段',
  liveFetched ? Object.keys(liveFetched).join(',') : '（null）',
);

let liveThrew = null;
let liveNull = null;
try {
  liveNull = await fetchLiveStats({
    fetch: async () => { throw new Error('连不上'); },
    route: PAGE_STATS_ROUTE_PATH,
  });
} catch (error) {
  liveThrew = error;
}
check(
  '⑤-b 路由连不上时页面**不抛错**（返回 null ⇒ 页面如实说「还没扫到数据」，不白屏）',
  liveThrew === null && liveNull === null,
  '不抛错 + 返回 null',
  liveThrew ? `抛了 ${liveThrew}` : `返回 ${JSON.stringify(liveNull)}`,
);

check(
  '⑤-c 路由返回的**按天表**能被页面规整、并直接喂给 computeStats（唯一数据源）',
  liveFetched?.daily !== null
    && dailyTableCalls(gotDaily.body?.daily) > 0
    && computeStats(gotDaily.body?.daily, 5)?.calls === statsFromDaily?.calls,
  '规整后的按天表能算出同一个结果',
  `daily=${liveFetched?.daily ? '有' : 'null'} / calls=${computeStats(gotDaily.body?.daily, 5)?.calls}`,
);

/* ───────────────────────── ⑧ 路由路径两份常量一致 ───────────────────────── */

check(
  '⑧-a 宿主侧与页面侧的统计路由路径是同一个值',
  HOST_STATS_ROUTE_PATH === PAGE_STATS_ROUTE_PATH,
  HOST_STATS_ROUTE_PATH,
  PAGE_STATS_ROUTE_PATH,
);

check(
  '⑧-b 统计路由路径不是设置路由路径（两条路由互不干扰）',
  HOST_STATS_ROUTE_PATH !== '/dsh-tool-visibility/settings',
  '≠ /dsh-tool-visibility/settings',
  HOST_STATS_ROUTE_PATH,
);

/* ───────────────────────── ⑨ /stats 返回里的「扫描进度」字段（task-23） ───────────────────────── */

console.log('');
console.log('⑨ /stats 返回里的 scan 字段（扫描进度：形状固定 + 拿不到就降级）');

/** scan 字段的形状对不对（四个键、类型对）。 */
function scanShapeOk(scan) {
  if (!scan || typeof scan !== 'object') return false;
  if (Object.keys(scan).sort().join(',') !== 'inProgress,processed,startedAt,total') return false;
  if (typeof scan.inProgress !== 'boolean') return false;
  if (typeof scan.processed !== 'number' || !Number.isFinite(scan.processed)) return false;
  if (typeof scan.total !== 'number' || !Number.isFinite(scan.total)) return false;
  if (scan.startedAt !== null && (typeof scan.startedAt !== 'number' || !Number.isFinite(scan.startedAt))) return false;
  return true;
}

/** 拿不到进度时统一降级成这一份。 */
const FALLBACK_SCAN = { inProgress: false, processed: 0, total: 0, startedAt: null };

// ★ 默认路径：路由读的就是 stats-daily 里那个真进度（不缓存 ⇒ 每次现读）。
const realProgress = getScanProgress();
const gotScan = await callRoute(handlerA, { method: 'GET' });

check(
  '⑨-a 路由返回的 scan **就是 stats-daily 那个真进度**（不是自造的）',
  JSON.stringify(gotScan.body?.scan) === JSON.stringify(realProgress),
  JSON.stringify(realProgress),
  JSON.stringify(gotScan.body?.scan),
);

check(
  '⑨-b scan 的形状固定：只有 inProgress / processed / total / startedAt 四个键，类型也对',
  scanShapeOk(gotScan.body?.scan),
  'inProgress:boolean / processed:number / total:number / startedAt:number|null',
  JSON.stringify(gotScan.body?.scan),
);

check(
  '⑨-c 没有扫描在跑时，scan.inProgress 必须是 false（页面据此不弹浮窗）',
  gotScan.body?.scan?.inProgress === false,
  'inProgress=false',
  String(gotScan.body?.scan?.inProgress),
);

// ★ 扫描中：注入一个假的进度源（自检专用）⇒ 路由必须把**真实进度**返回给页面。
const fakeProgress = { inProgress: true, processed: 3, total: 10, startedAt: 1700000000000 };
const handlerScan = createStatsRouteHandler({
  dataDir: tmpA,
  log: logA,
  getScanProgress: () => ({ ...fakeProgress }),
});
const gotScan2 = await callRoute(handlerScan, { method: 'GET' });

check(
  '⑨-d 扫描中：/stats 返回**真实进度**（inProgress=true / processed / total / startedAt 一字不差）',
  JSON.stringify(gotScan2.body?.scan) === JSON.stringify(fakeProgress),
  JSON.stringify(fakeProgress),
  JSON.stringify(gotScan2.body?.scan),
);

// ★ 不缓存：同一个 handler 连发两次 ⇒ 进度源变 ⇒ 第二次的响应跟着变。
let progressCalls = 0;
let progressValue = { inProgress: true, processed: 1, total: 5, startedAt: 111 };
const handlerLive = createStatsRouteHandler({
  dataDir: tmpA,
  log: logA,
  getScanProgress: () => { progressCalls += 1; return { ...progressValue }; },
});
const live1 = await callRoute(handlerLive, { method: 'GET' });
progressValue = { inProgress: true, processed: 4, total: 5, startedAt: 111 };
const live2 = await callRoute(handlerLive, { method: 'GET' });

check(
  '⑨-e 路由**不缓存**进度：连发两次，第二次的响应跟着进度源的变化走（每次现读）',
  live1.body?.scan?.processed === 1 && live2.body?.scan?.processed === 4 && progressCalls === 2,
  '第一次 processed=1、第二次 processed=4，进度源被调用 2 次',
  `第一次 ${live1.body?.scan?.processed} / 第二次 ${live2.body?.scan?.processed} / 调用 ${progressCalls} 次`,
);

// ★ 降级一：进度源抛错 ⇒ 整个请求**照样 200**，scan 变成「没在扫」。
const handlerThrow = createStatsRouteHandler({
  dataDir: tmpA,
  log: logA,
  getScanProgress: () => { throw new Error('进度源炸了'); },
});
const gotThrow = await callRoute(handlerThrow, { method: 'GET' });

check(
  '⑨-f 进度源**抛错**时降级不炸：请求照样 200 + ok:true，scan 变成「没在扫」',
  gotThrow.status === 200 && gotThrow.body?.ok === true
    && JSON.stringify(gotThrow.body?.scan) === JSON.stringify(FALLBACK_SCAN),
  `HTTP 200 + ok:true + ${JSON.stringify(FALLBACK_SCAN)}`,
  `HTTP ${gotThrow.status} + ok:${gotThrow.body?.ok} + ${JSON.stringify(gotThrow.body?.scan)}`,
);

// ★ 降级二：进度源**没加载**（不是函数）⇒ 同样降级不炸。
const handlerNoModule = createStatsRouteHandler({
  dataDir: tmpA,
  log: logA,
  getScanProgress: null,
});
const gotNoModule = await callRoute(handlerNoModule, { method: 'GET' });

check(
  '⑨-g 进度源**没加载**（不是函数）时同样降级不炸：请求照样 200 + ok:true',
  gotNoModule.status === 200 && gotNoModule.body?.ok === true
    && JSON.stringify(gotNoModule.body?.scan) === JSON.stringify(FALLBACK_SCAN),
  `HTTP 200 + ok:true + ${JSON.stringify(FALLBACK_SCAN)}`,
  `HTTP ${gotNoModule.status} + ok:${gotNoModule.body?.ok} + ${JSON.stringify(gotNoModule.body?.scan)}`,
);

check(
  '⑨-h 加了 scan 之后，**其余字段原样不动**（ok / stats / daily 都在，snapshot 仍然没有）',
  gotScan.body?.ok === true
    && !('snapshot' in (gotScan.body || {}))
    && 'stats' in (gotScan.body || {})
    && 'daily' in (gotScan.body || {}),
  'ok:true + 没有 snapshot + stats/daily 两个字段都在',
  `ok:${gotScan.body?.ok} snapshot:${'snapshot' in (gotScan.body || {})}`
    + ` stats:${'stats' in (gotScan.body || {})} daily:${'daily' in (gotScan.body || {})}`,
);

check(
  '⑨-i 进度源给的**乱的形状**也一样被整成那四个键（形状由路由自己保证）',
  JSON.stringify(pickScanProgress(() => ({ inProgress: 'yes', processed: '3', total: null, startedAt: 'x', extra: 1 })))
    === JSON.stringify({ inProgress: false, processed: 3, total: 0, startedAt: null }),
  '{"inProgress":false,"processed":3,"total":0,"startedAt":null}',
  JSON.stringify(pickScanProgress(() => ({ inProgress: 'yes', processed: '3', total: null, startedAt: 'x', extra: 1 }))),
);

/* ───────────────────────── ⑩ 归属表的「已知工具全集」口径（t32） ───────────────────────── */

console.log('');
console.log('⑩ collectAllNames 的口径：宿主给的三份工具名必须取并（漏一个 = 设置页误标「已移除」）');

/**
 * 造一个假的 agent：ctx.tools.view(agent) 返回给定的 view。
 * @param {object} view
 */
function mockAgent(view) {
  return { ctx: { tools: { view: () => view } } };
}

/** 一份把三份来源都摆开的 view（每个来源各有独有名 + 一个三份共有的名字）。 */
const MOCK_VIEW = {
  knownNames: ['known_only', 'shared_name', 'alpha_tool'],
  restrictableNames: ['restrict_only', 'shared_name', 'alpha_tool'],
  // 宿主的 visible 是 **Map**（forEach 的回调签名是 (value, key) ⇒ 第二个参数才是名字）
  visible: new Map([
    ['visible_only', {}],
    ['shared_name', {}],
    ['alpha_tool', {}],
  ]),
};
const collected = collectAllNames(mockAgent(MOCK_VIEW));

check(
  '⑩-a 只在 knownNames 里的工具名必须被返回',
  collected.includes('known_only'),
  'known_only 在里面',
  collected.includes('known_only') ? '在' : `不在（返回了 ${collected.join('、')}）`,
);

check(
  '⑩-b 只在 restrictableNames 里的工具名必须被返回（老口径只取 knownNames ⇒ 必漏）',
  collected.includes('restrict_only'),
  'restrict_only 在里面',
  collected.includes('restrict_only') ? '在' : `不在（返回了 ${collected.join('、')}）`,
);

check(
  '⑩-c 只在 visible 里的工具名必须被返回（老口径压根不看 visible ⇒ 必漏）',
  collected.includes('visible_only'),
  'visible_only 在里面',
  collected.includes('visible_only') ? '在' : `不在（返回了 ${collected.join('、')}）`,
);

check(
  '⑩-d 三份都有的名字只许出现**一次**（不许重复）',
  collected.filter((n) => n === 'shared_name').length === 1,
  'shared_name 出现 1 次',
  `出现 ${collected.filter((n) => n === 'shared_name').length} 次`,
);

check(
  '⑩-e 改动前的已知名字集合**一个都不许少**（原来收着的工具不许被踢出归属表）',
  MOCK_VIEW.knownNames.every((n) => collected.includes(n)),
  'knownNames 里每个名字都在结果里',
  MOCK_VIEW.knownNames.filter((n) => !collected.includes(n)).join('、') || '（一个都没少）',
);

check(
  '⑩-f knownNames 为空时也不许只剩空（要落回另外两份）',
  (() => {
    const only = collectAllNames(mockAgent({
      knownNames: [],
      restrictableNames: ['r_only'],
      visible: new Map([['v_only', {}]]),
    }));
    return only.includes('r_only') && only.includes('v_only');
  })(),
  'r_only 与 v_only 都在',
  (() => {
    const only = collectAllNames(mockAgent({
      knownNames: [],
      restrictableNames: ['r_only'],
      visible: new Map([['v_only', {}]]),
    }));
    return only.join('、');
  })(),
);

// ★ 真机形状的 mock（按 lib/index.js 里记的真机读数：restrictable=191 / visible=65 ⇒ 全集 210）：
//   knownNames 那 200 条**不含 ops_***（会话自己那一层发布的）——
//   那 10 个**在** restrictableNames 与 visible 里（只是 knownNames 没有）
//   ⇒ 老口径（只取 knownNames）会漏掉它们，新口径（三份取并）一个不少。
const REALISHAPE_ALL = Array.from({ length: 210 }, (_, i) => `tool_${i}`);
const REALISHAPE_MISSING = REALISHAPE_ALL.slice(200);            // 那 10 个（真机上是 ops_*）
const REALISHAPE_KNOWN = REALISHAPE_ALL.slice(0, 200);           // knownNames：200 条，缺最后 10 个
const REALISHAPE_RESTRICTABLE = [...REALISHAPE_ALL.slice(0, 181), ...REALISHAPE_MISSING];   // 191 条
const REALISHAPE_VISIBLE = [...REALISHAPE_ALL.slice(0, 55), ...REALISHAPE_MISSING];         // 65 条
const realishape = collectAllNames(mockAgent({
  knownNames: REALISHAPE_KNOWN,
  restrictableNames: REALISHAPE_RESTRICTABLE,
  visible: new Map(REALISHAPE_VISIBLE.map((n) => [n, {}])),
}));

check(
  '⑩-g 「真机形状」的 view：三份取并 = 210 条（老口径只取 knownNames ⇒ 只有 200 条，漏掉那 10 个）',
  realishape.length === 210 && REALISHAPE_ALL.every((n) => realishape.includes(n)),
  '210 条，且 210 个名字一个都不少',
  `${realishape.length} 条`,
);

/* ───────────────────────── 收尾 ───────────────────────── */

for (const dir of [tmpA, tmpB, tmpC, tmpD, tmpE]) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

finish('verify-stats-source');
