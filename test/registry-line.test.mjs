#!/usr/bin/env node
/**
 * registry-line.test.mjs —— 新宿主线（DSH 0.3.x 注册表）的契约自检。
 *
 * ★ 为什么单独一份：0.2.x 的老线走 `tools.view(scope)`，0.3.x 把 view / schemas /
 *   executable **全删了**，只剩 getAll / get / restrict。老夹具（verify-narrow 等）
 *   用的假宿主**有 view**，所以它们永远测不到新线。
 *   这份夹具的假宿主**故意没有任何老接口**（view / schemas / executable 都不存在），
 *   只提供 getAll(scope?) / get(name) / restrict(filter) / register。
 *
 * ★ 判据（读数是断言的对象，不是「跑完没抛错」）：
 *   ① 认线：适配层把这份宿主认成 registry，而不是 none / view；
 *   ② 可收名单：= 全量目录 − 宿主保留名（run_code），不再是 view.restrictableNames；
 *   ③ 清单：被收起的工具**仍能列出来**（描述/参数来自 getAll() 的目录）；
 *   ④ deny：computeDenyList 真的把配置里点名的工具收进 deny，保护工具一个不许进；
 *   ⑤ 老接口零调用：假宿主根本没有 view / schemas / executable —— 谁回头调用就抛错。
 *
 * 退出码：0 = 全过；1 = 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { readHostToolView, detectHostLine } from '../lib/host-tools.js';
import { computeDenyList, collectRestrictableNames, collectAllNames, fallbackCatalog, computeToolStates } from '../lib/index.js';
import { normalizeConfig } from '../lib/policy.js';
import { setRuntimeOwnership } from '../lib/packages.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'test/registry-line.test.mjs' });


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

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-registry-line-'));
process.on('exit', () => {
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
});

/* ── 夹具：新线假宿主（**没有** view / schemas / executable） ────────────── */

const HIDDEN = new Set(['zz_cold_a']);
const CATALOG = [
  { name: 'edit', description: 'edit a file', parameters: { type: 'object', properties: {} } },
  { name: 'zz_cold_a', description: '冷门工具（配置里点名收起）', parameters: { type: 'object', properties: {} } },
  { name: 'zz_hot_b', description: '热门工具（不在收起名单里）', parameters: { type: 'object', properties: {} } },
  { name: 'run_code', description: 'PTC 程序入口（宿主保留名，不许 deny）', parameters: { type: 'object', properties: {} } },
  { name: 'tool_visibility_list', description: '列清单', parameters: { type: 'object', properties: {} } },
];

/** 该会话当前可见 = 目录 − 已收起的（模拟 restrict 生效后的 getAll(agent)）。 */
function visibleOf(agent) {
  return CATALOG.filter((entry) => !(agent && HIDDEN.has(entry.name)));
}

const restrictCalls = [];

function makeRegistryTools() {
  return {
    // ★ 没有 view / schemas / executable —— 新宿主的真实形状。
    getAll(scope) {
      return visibleOf(scope).map((entry) => ({ ...entry }));
    },
    get(name) {
      return CATALOG.find((entry) => entry.name === name);
    },
    restrict(filter) {
      restrictCalls.push(filter);
      return () => {};
    },
    register() {
      return () => {};
    },
  };
}

const tools = makeRegistryTools();
const AGENT = { id: 'fake-registry-agent', ctx: { tools } };
const SCOPE_CTX = AGENT.ctx;

// ★ 归属夹具（保护工具靠它认出「保护包」）；不读真机，保证自检稳定。
setRuntimeOwnership({
  tools: {
    edit: '@deepseek-ai/dsh-tool-fs',
    tool_visibility_list: 'dsh-tool-visibility',
  },
  hostPackageTools: {},
  hostToolNames: [],
});

const runtime = {
  config: normalizeConfig({
    enabled: true,
    narrow: true,
    hiddenTools: ['zz_cold_a'],
    packageOverrides: {},
    defaultNewToolResident: true,
    packageResident: true,
    mainAgentReadOnly: false,
    dataDir: tempDir,
  }, null),
  learned: null,
  diagnose: {},
  log: { warn: () => {}, info: () => {}, error: () => {} },
};

/* ── ① 认线 ────────────────────────────────────────────────────────────── */

console.log('① 认线（只靠接口在不在）');
check('假宿主确实没有 view（这是新线的前提）', typeof tools.view === 'undefined');
check('假宿主确实没有 schemas', typeof tools.schemas === 'undefined');
check('假宿主确实没有 executable', typeof tools.executable === 'undefined');
const adapterView = readHostToolView(tools, AGENT, {});
check('适配层认成 registry 线', adapterView.line === 'registry', `实际=${adapterView.line}`);
check('适配层没有记 error', !adapterView.error, String(adapterView.error ?? ''));

/* ── ② 可收名单 / 全量名单 ────────────────────────────────────────────── */

console.log('');
console.log('② 可收名单与全量名单（新线 = 目录 − run_code）');
const restrictable = collectRestrictableNames(AGENT);
check('可收名单非空', restrictable.length > 0, `length=${restrictable.length}`);
check('可收名单含 zz_cold_a', restrictable.includes('zz_cold_a'));
check('可收名单含 zz_hot_b', restrictable.includes('zz_hot_b'));
check('可收名单含 edit（能不能收另说，名单要全）', restrictable.includes('edit'));
check('可收名单**不含** run_code（宿主保留名）', !restrictable.includes('run_code'));

const allNames = collectAllNames(AGENT);
// ★ 全量 = 可收 ∪ 宿主保留名（run_code）：两者只差这一族，不是两套口径。
const allSet = new Set(allNames);
check('全量名单 = 可收名单 ∪ run_code',
  restrictable.every((name) => allSet.has(name))
  && [...allSet].filter((name) => !restrictable.includes(name)).join(',') === 'run_code',
  `全量=${allNames.join(',')} 可收=${restrictable.join(',')}`);

/* ── ③ 清单：被收起的工具必须仍能列出来 ──────────────────────────────── */

console.log('');
console.log('③ 清单（被收起的工具仍可被发现）');
const catalog = await fallbackCatalog({ tools }, AGENT, HIDDEN);
const byName = new Map(catalog.map((entry) => [entry.name, entry]));
check('清单非空', catalog.length > 0, `length=${catalog.length}`);
check('清单里有被收起的 zz_cold_a', byName.has('zz_cold_a'));
check('zz_cold_a 带着描述（不是空占位）', (byName.get('zz_cold_a')?.description ?? '').length > 0,
  String(byName.get('zz_cold_a')?.description ?? ''));
check('清单里有常驻的 zz_hot_b', byName.has('zz_hot_b'));

/* ── ④ deny：配置点名的工具必须进 deny ───────────────────────────────── */

console.log('');
console.log('④ deny 名单（收窄真的发生）');
const computed = computeDenyList(runtime, SCOPE_CTX, AGENT);
check('computeDenyList 没有报错', !computed.error, String(computed.error ?? ''));
const deny = computed.deny ?? [];
check('deny 非空', deny.length > 0, `length=${deny.length}`);
check('deny 含配置点名的 zz_cold_a', deny.includes('zz_cold_a'));
check('deny **不含** run_code（宿主保留名）', !deny.includes('run_code'));
check('deny 不含常驻的 zz_hot_b', !deny.includes('zz_hot_b'));
check('deny 不含保护工具 edit', !deny.includes('edit'));

const states = computeToolStates(runtime, SCOPE_CTX, AGENT);
check('computeToolStates 没有报错', !states.error, String(states.error ?? ''));
check('三态里 zz_cold_a 落进 hidden', states.hidden instanceof Set && states.hidden.has('zz_cold_a'));

/* ── ⑤ 老接口零调用 ──────────────────────────────────────────────────── */

console.log('');
console.log('⑤ 老接口零调用（新宿主上根本没有它们）');
check('整轮跑下来没有调用 restrict（申报由 applyRestrict 负责，这里只算）', restrictCalls.length === 0);
check('适配层读数里 source 是 registry', adapterView.source === 'registry', String(adapterView.source));

/* ── ⑥ 宿主线读数（runtime.json 的 diagnose.hostLine） ───────────────────── */

console.log('');
console.log('⑥ 宿主线读数（diagnose.hostLine 的取值口径）');
// ★ diagnose.hostLine 的值 = 适配层 detectHostLine(tools) 的返回值（lib/host-tools.js）。
//   这里把三条宿主线的取值都钉住：0.3.x 注册表宿主 = registry、0.2.x 老宿主 = view、
//   宿主没给工具表接口 = none（判据只看接口在不在，不看版本号）。
const VIEW_TOOLS = { view: () => ({ registrations: {} }), schemas: () => [] };
const REGISTRY_TOOLS = { getAll: () => [], get: () => undefined, restrict: () => () => {}, register: () => () => {} };
check('0.3.x 注册表宿主（getAll / get）判成 registry',
  detectHostLine(REGISTRY_TOOLS) === 'registry',
  String(detectHostLine(REGISTRY_TOOLS)));
check('0.2.x 老宿主（tools.view）判成 view',
  detectHostLine(VIEW_TOOLS) === 'view',
  String(detectHostLine(VIEW_TOOLS)));
check('宿主没给工具表接口判成 none',
  detectHostLine({}) === 'none',
  String(detectHostLine({})));
// ★ diagnose 里的字段名必须是 hostLine（runtime.json / boot.json 里读的就是这个键）。
const indexSrc = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
check('runtime.json 的 diagnose 里有 hostLine 字段（来源：适配层 detectHostLine）',
  /get hostLine\(\)/.test(indexSrc) && /detectHostLine\(ctx\?\.tools\)/.test(indexSrc));

/* ── ⑦ 真机自检脚本：认表（不许读错表） ─────────────────────────────────── */

console.log('');
console.log('⑦ 真机自检脚本（verify-live-narrow.mjs）：认表，不读错表');

/**
 * 造一份「假真机」：假的 DSH_HOME（会话归档 + runtime.json 读数）+ 假的 profile。
 *
 * ★ 为什么要有它：真机上「收窄被撤销后的全量表」和「收窄后的表」**工具数可能相同**
 *   （真机读数：universe 117 与全量表 117 不是同一个集合 —— 表多 send_message/subagent、
 *   表缺两个元工具）⇒ 拿「最新一条」当「收窄后的表」必然误判成「元工具被收掉了」（假红）。
 *   这个 fixture 把那张「全量表」放在**最后一条**（最新）—— 正是踩坑的姿势。
 *
 * @param {string} dir fixture 目录
 * @param {{tables: string[][], visible: string[], collectible: string[]}} spec
 */
function buildFakeHost(dir, spec) {
  // ① 假 profile：cordis.patch.yml 用 **JSON** 写（JSON 是 YAML 的子集 ⇒ 合法 YAML）。
  const profileDir = path.join(dir, 'profiles', 'desktop');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), JSON.stringify([
    { id: 'dsh-tool-visibility', config: { narrow: true, mainAgentReadOnly: false } },
  ], null, 2), 'utf8');
  // ② 假的 yaml 包：这个 fixture 的配置是 JSON 写的 YAML ⇒ 直接 JSON.parse 就够。
  //   （放在 fixture 根的 node_modules 里 ⇒ 脚本按「profile 目录往上找」能找得到。）
  const yamlDir = path.join(dir, 'node_modules', 'yaml');
  fs.mkdirSync(yamlDir, { recursive: true });
  fs.writeFileSync(path.join(yamlDir, 'package.json'),
    JSON.stringify({ name: 'yaml', version: '0.0.0-fixture', main: 'index.js' }), 'utf8');
  fs.writeFileSync(path.join(yamlDir, 'index.js'), 'exports.parse = (text) => JSON.parse(text);\n', 'utf8');
  // ③ runtime.json：插件自己写的读数（收窄指纹 = visible / collectible）。
  const dataDir = path.join(dir, 'storages', 'dsh-tool-visibility');
  fs.mkdirSync(dataDir, { recursive: true });
  const total = spec.visible.length + spec.collectible.length;
  fs.writeFileSync(path.join(dataDir, 'runtime.json'), JSON.stringify({
    at: '2026-12-13T00:00:00.000Z',
    version: '0.1.4',
    diagnose: {
      restrictApplied: 1,
      denyCount: spec.collectible.length,
      keptCount: spec.visible.length,
      restrictFailed: null,
      restrictSkipReason: null,
      agentsInstalled: 1,
      protectBreakdown: {
        at: '2026-12-13T00:00:00.000Z',
        agentId: 'fixture-agent',
        total,
        visibleCount: spec.visible.length,
        collectibleCount: spec.collectible.length,
        visible: spec.visible,
        collectible: spec.collectible,
        counts: {
          total, resident: spec.visible.length, hidden: spec.collectible.length,
          unrestrictable: 0, extraVisible: 0, universeCount: total, equationHolds: true,
        },
      },
    },
  }, null, 2), 'utf8');
  // ④ 会话归档：主代理会话 + 若干条 request/header（宿主真正发给模型的工具表）。
  const lines = [
    JSON.stringify({ type: 'session', id: 'fixture-session', delegationDepth: 0 }),
    ...spec.tables.map((names, index) => JSON.stringify({
      type: 'request/header',
      seq: index + 1,
      time: 1765000000000 + index * 1000,
      data: { reason: 'series', header: { tools: names.map((name) => ({ name })) } },
    })),
  ];
  const payload = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
  const sessionDir = path.join(dir, 'sessions', 'fixture-session');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(payload));
  return { profileDir };
}

/** 跑一次真机自检脚本（对着 fixture 造的假真机）。 */
function runLiveNarrow(dir, profileDir) {
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'verify-live-narrow.mjs');
  // ★ 夹具自己指定 DSH_HOME / DSH_PROFILE_DIR ⇒ 必须同时清掉全量入口
  //   （scripts/run-all-checks.mjs 的隔离环境）注入的 DSH_TOOL_VISIBILITY_DIR /
  //   DSH_SELFTEST_REAL_HOME：不清的话数据目录仍指向隔离目录（不是夹具的 DSH_HOME），
  //   verify-live-narrow 读不到夹具 runtime，整组夹具断言会假红。
  const fixtureEnv = { ...process.env, DSH_HOME: dir, DSH_PROFILE_DIR: profileDir };
  delete fixtureEnv.DSH_TOOL_VISIBILITY_DIR;
  delete fixtureEnv.DSH_SELFTEST_REAL_HOME;
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: fixtureEnv,
    // ★ t38：子进程一律带 windowsHide（否则跑测试时桌面会闪一堆 node 黑框）。
    windowsHide: true,
  });
  return { status: result.status, out: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

// ★ 夹具用的两张表（照着真机读数造出「巧合同数但集合不同」的那个坑）：
//   visible    = 4 个（含两个元工具）；collectible = 3 个 ⇒ universe = 7 个；
//   全量表     = visible 去掉两个元工具（2）+ collectible（3）+ 两个宿主自带的（2）= **也是 7 个**。
const FIX_VISIBLE = ['tool_visibility_list', 'tool_visibility_invoke', 'edit', 'write'];
const FIX_COLLECTIBLE = ['read', 'pwsh', 'grep'];
const FIX_FULL = [
  'edit', 'write',            // 全量表里有、但收窄后的表里没有元工具（真机同款缺口）
  ...FIX_COLLECTIBLE,
  'send_message', 'subagent', // 全量表多出来的两个（真机同款）
];

// ── ⑦.1 假红陷阱：最新一条是「全量表」，脚本必须**认**出收窄后的那张 ──
{
  const dir = path.join(tempDir, 'fixture-false-red');
  const { profileDir } = buildFakeHost(dir, {
    tables: [FIX_VISIBLE, FIX_FULL],
    visible: FIX_VISIBLE,
    collectible: FIX_COLLECTIBLE,
  });
  const run = runLiveNarrow(dir, profileDir);
  check('假红夹具：自检整体通过（退出码 0）', run.status === 0, `退出码=${run.status}\n${run.out}`);
  check('假红夹具：元工具断言判绿（没有把「最新那条全量表」当成收窄后的表）',
    run.out.includes('元工具必须在模型工具表里 —— 2 个全在'),
    run.out.split('\n').filter((l) => l.includes('元工具必须在模型工具表里')).join(' | '));
  check('假红夹具：认出的是收窄后的那张表（4 个），不是最新那条全量表（7 个）',
    run.out.includes(`与收窄状态匹配的工具表：${FIX_VISIBLE.length} 个`),
    run.out.split('\n').filter((l) => l.includes('与收窄状态匹配的工具表')).join(' | '));
  check('假红夹具的前提：最新那条确实是「全量表」（7 个，缺两个元工具）',
    run.out.includes('当前请求头工具数：7'),
    run.out.split('\n').filter((l) => l.includes('当前请求头工具数')).join(' | '));
}

// ── ⑦.2 认不到表：跳过并说明，**不判红** ──
{
  const dir = path.join(tempDir, 'fixture-no-match');
  const { profileDir } = buildFakeHost(dir, {
    tables: [FIX_FULL],
    visible: FIX_VISIBLE,
    collectible: FIX_COLLECTIBLE,
  });
  const run = runLiveNarrow(dir, profileDir);
  check('认不到表的夹具：自检整体通过（跳过不算红）', run.status === 0, `退出码=${run.status}\n${run.out}`);
  check('认不到表的夹具：元工具断言是「跳过并说明」，不是判红',
    run.out.includes('（跳过：') && run.out.includes('元工具必须在模型工具表里 —— （跳过：'),
    run.out.split('\n').filter((l) => l.includes('元工具必须在模型工具表里')).join(' | '));
  check('认不到表的夹具：元工具断言没有任何「不过」行',
    !run.out.includes('[不过] 元工具必须在模型工具表里'),
    run.out.split('\n').filter((l) => l.includes('元工具必须在模型工具表里')).join(' | '));
}

/* ── ⑧ 方案A 回归：工具在 agent 创建后才异步加入（晚加入扫不漏） ───────────── */

console.log('');
console.log('⑧ 方案A：配置点名的隐藏工具在 agent 创建后才异步加入（registry 线提前封禁）');

/** 跑一次晚加入夹具（独立子进程：模块隔离；也能对临时变异副本跑）。 */
function runLateJoinFixture(libDir) {
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'registry-late-join.fixture.mjs');
  const env = { ...process.env };
  delete env.DSH_TOOL_VISIBILITY_DIR;
  delete env.DSH_SELFTEST_REAL_HOME;
  const res = spawnSync(process.execPath, [script, libDir], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env,
    windowsHide: true,
  });
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  const line = `${res.stdout ?? ''}`.split(/\r?\n/).find((l) => l.startsWith('FIXTURE_RESULT '));
  let result = null;
  if (line) { try { result = JSON.parse(line.slice('FIXTURE_RESULT '.length)); } catch { result = null; } }
  return { status: res.status, out, result };
}

const realLibDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib');
const late = runLateJoinFixture(realLibDir);
const lateR = late.result?.registry ?? null;
check('晚加入夹具：真实源码跑完（退出码 0 且产出读数）', late.status === 0 && Boolean(lateR),
  `退出码=${late.status}\n${late.out.slice(-1500)}`);
if (lateR) {
  check('晚加入夹具前提：走的是 0.3.x registry 线', late.result.registry.diagAfterCreated?.hostLine === 'registry',
    String(late.result.registry.diagAfterCreated?.hostLine));
  check('晚加入夹具前提：无参 getAll() 全局目录里**没有**晚加入的两个隐藏工具（模拟 preset 作用域）',
    lateR.hiddenLate.every((n) => !lateR.globalCatalogAfterLateJoin.includes(n))
      && lateR.metaRegistered.length === 2,
    `全局目录=${lateR.globalCatalogAfterLateJoin.join(',')}｜已注册元工具=${lateR.metaRegistered.join(',')}`);

  // a) 提前封禁：agent 创建时这两个名字还不在宿主里，deny 已经带上它们。
  check('agent/created 时 applyRestrict 已调用（restrict 调用 1 次）', lateR.restrictCallsAfterCreated === 1,
    `restrict 调用=${lateR.restrictCallsAfterCreated}`);
  check('deny 覆盖配置点名的隐藏工具全集（含创建时尚未出现的两个）',
    JSON.stringify(lateR.denyFromCreated) === JSON.stringify(['zz_hidden_global', ...lateR.hiddenLate].sort()),
    `deny=${JSON.stringify(lateR.denyFromCreated)}`);
  check('晚加入后第一次请求工具表不含这两个隐藏工具（不露头）',
    lateR.hiddenLeakedAtFirstRequest.length === 0
      && lateR.hiddenLate.every((n) => !lateR.firstRequestTable.includes(n)),
    `露头=${JSON.stringify(lateR.hiddenLeakedAtFirstRequest)}｜第一次请求工具表=${JSON.stringify(lateR.firstRequestTable)}`);
  check('宿主此刻生效的 deny 集合确实含这两个隐藏工具（行为层：注册表过滤后表里没有它们）',
    lateR.hiddenLate.every((n) => lateR.activeDeniedAfterCreated.includes(n)),
    `生效 deny=${JSON.stringify(lateR.activeDeniedAfterCreated)}`);

  // c) 反例保护：常驻、锁定 3 个、宿主保留名 run_code 一个都不许进 deny。
  const allDenies = [lateR.denyFromCreated, lateR.activeDeniedAfterCreated];
  check('常驻工具不被 deny（已常驻的 zz_keep_global / edit 与勾选常驻的晚加入 zz_late_keep）',
    allDenies.every((list) => ['zz_keep_global', 'edit', 'zz_late_keep'].every((n) => !list.includes(n)))
      && lateR.firstRequestTable.includes('zz_keep_global') && lateR.firstRequestTable.includes('edit'),
    `deny=${JSON.stringify(lateR.denyFromCreated)}`);
  check('晚加入的常驻工具 zz_late_keep 加入后立即可见（没被提前误收、也没被后续重建误收）',
    JSON.stringify(lateR.residentLateShownAtFirstRequest) === JSON.stringify(lateR.residentLate)
      && JSON.stringify(lateR.residentLateShownAfterPreSteps) === JSON.stringify(lateR.residentLate)
      && !lateR.activeDeniedAfterCreated.includes('zz_late_keep'),
    `加入后=${JSON.stringify(lateR.residentLateShownAtFirstRequest)}｜pre-step 后=${JSON.stringify(lateR.residentLateShownAfterPreSteps)}`);
  const NEVER_DENY = ['tool_visibility_list', 'tool_visibility_invoke', 'ask_user_question', 'run_code'];
  check('锁定 3 个（tool_visibility_list / tool_visibility_invoke / ask_user_question）与 run_code 永远不进 deny（配置里故意点名也不收）',
    allDenies.every((list) => NEVER_DENY.every((n) => !list.includes(n))),
    `deny=${JSON.stringify(lateR.denyFromCreated)}`);
  check('锁定 3 个与 run_code 在第一次请求工具表里照旧可见（行为层反例）',
    NEVER_DENY.every((n) => lateR.firstRequestTable.includes(n)),
    `第一次请求工具表=${JSON.stringify(lateR.firstRequestTable)}`);
  check('注册表线缺了锁定前缀工具时，锁定名字与 run_code 也不进 deny（只留配置点名的普通隐藏名）',
    JSON.stringify(late.result.bareRegistry.deny) === JSON.stringify(['zz_never_registered_hidden'])
      && late.result.bareRegistry.error === null,
    `deny=${JSON.stringify(late.result.bareRegistry.deny)}｜error=${JSON.stringify(late.result.bareRegistry.error)}`);

  // 稳定性：隐藏工具晚加入不改变已知表签名 ⇒ 不重建；常驻晚加入使表变一次 ⇒ 只重建一次后短路。
  check('稳定性：隐藏工具晚加入后的后续 pre-step 不重建（restrict 调用数不增、restrictRebuilt=0、旧限制仍生效）',
    lateR.restrictCallsAfterHiddenLateSteps === lateR.restrictCallsAfterCreated
      && lateR.activeRestrictionsAfterHiddenLateSteps === 1
      && lateR.diagAfterHiddenLateSteps?.restrictApplied === 1
      && lateR.diagAfterHiddenLateSteps?.restrictRebuilt === 0
      && lateR.hiddenLeakedAfterHiddenLateSteps.length === 0,
    `调用=${lateR.restrictCallsAfterCreated}→${lateR.restrictCallsAfterHiddenLateSteps}｜restrictApplied=${lateR.diagAfterHiddenLateSteps?.restrictApplied}｜restrictRebuilt=${lateR.diagAfterHiddenLateSteps?.restrictRebuilt}`);
  check('稳定性：常驻工具晚加入让工具表真正变一次 ⇒ 只重建一次，之后连续 pre-step 不再重建（无每步闪）',
    lateR.restrictCallsAfterResidentJoin === lateR.restrictCallsAfterHiddenLateSteps + 1
      && lateR.restrictCallsAfterPreSteps === lateR.restrictCallsAfterResidentJoin
      && lateR.activeRestrictionsAfterPreSteps === 1
      && lateR.diagAfterPreSteps?.restrictRebuilt === 1
      && lateR.hiddenLeakedAfterPreSteps.length === 0,
    `调用=${lateR.restrictCallsAfterHiddenLateSteps}→${lateR.restrictCallsAfterResidentJoin}→${lateR.restrictCallsAfterPreSteps}｜restrictRebuilt=${lateR.diagAfterPreSteps?.restrictRebuilt}`);
  check('重建后最终工具表：两个隐藏工具仍在表外、常驻与锁定工具仍在表内',
    lateR.hiddenLate.every((n) => !lateR.tableAfterPreSteps.includes(n))
      && NEVER_DENY.every((n) => lateR.tableAfterPreSteps.includes(n))
      && lateR.tableAfterPreSteps.includes('zz_late_keep'),
    `最终表=${JSON.stringify(lateR.tableAfterPreSteps)}`);
}

// 0.2.x 老线保持原样：只 deny restrictableNames 内的名字；未知名字不进 deny、不让老宿主抛错。
const viewR = late.result?.view ?? null;
check('0.2.x view 老线：配置里点名的未知隐藏名字不进 deny（仍只取 restrictableNames 交集）',
  Boolean(viewR) && JSON.stringify(viewR.denies) === JSON.stringify([['zz_view_hidden']]),
  `denies=${JSON.stringify(viewR?.denies ?? null)}`);
check('0.2.x view 老线：老宿主没因未知名字抛错（收窄成功、无 restrictFailed）',
  Boolean(viewR) && viewR.activeCount === 1 && viewR.diag?.restrictApplied === 1 && viewR.diag?.restrictFailed === null,
  `active=${viewR?.activeCount}｜diag=${JSON.stringify(viewR?.diag ?? null)}`);

/* ── 假红：临时副本把「提前封禁」那段关掉，同一夹具必须复现「先出现」 ── */
const mutantRoot = path.join(tempDir, 'mutant-package');
const mutantLib = path.join(mutantRoot, 'lib');
fs.mkdirSync(mutantRoot, { recursive: true });
fs.cpSync(realLibDir, mutantLib, { recursive: true });
fs.copyFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), path.join(mutantRoot, 'package.json'));
const mutantIndexPath = path.join(mutantLib, 'index.js');
const originalIndex = fs.readFileSync(mutantIndexPath, 'utf8');
const EARLY_GUARD = "  if (view.line === 'registry' && narrowOn) {";
const occurrences = originalIndex.split(EARLY_GUARD).length - 1;
check('假红变异前提：临时副本里「提前封禁」那段只命中一处（没改生产源码）', occurrences === 1,
  `命中 ${occurrences} 处`);
if (occurrences === 1) {
  fs.writeFileSync(mutantIndexPath, originalIndex.replace(EARLY_GUARD, "  if (false && view.line === 'registry' && narrowOn) {"), 'utf8');
  const red = runLateJoinFixture(mutantLib);
  const redR = red.result?.registry ?? null;
  check('假红：关闭提前封禁的变异副本跑同一夹具（退出码 0 且产出读数）', red.status === 0 && Boolean(redR),
    `退出码=${red.status}\n${red.out.slice(-1500)}`);
  if (redR) {
    check('假红必现：关掉提前封禁后，agent/created 的 deny 漏掉两个尚未加入的隐藏工具',
      redR.hiddenLate.every((n) => !redR.denyFromCreated.includes(n)),
      `变异后 deny=${JSON.stringify(redR.denyFromCreated)}`);
    check('假红必现：同一夹具的第一次请求工具表里两个隐藏工具先露头（修复前症状）',
      JSON.stringify(redR.hiddenLeakedAtFirstRequest) === JSON.stringify(redR.hiddenLate)
        && redR.hiddenLate.every((n) => redR.firstRequestTable.includes(n)),
      `变异后第一次请求露头=${JSON.stringify(redR.hiddenLeakedAtFirstRequest)}｜表=${JSON.stringify(redR.firstRequestTable)}`);
    check('假红对照：修复后的同一夹具第一次请求不露头（变异前绿、变异后红）',
      Array.isArray(lateR?.hiddenLeakedAtFirstRequest) && lateR.hiddenLeakedAtFirstRequest.length === 0
        && redR.hiddenLeakedAtFirstRequest.length === redR.hiddenLate.length,
      `修复后露头=${JSON.stringify(lateR?.hiddenLeakedAtFirstRequest)}｜变异后露头=${JSON.stringify(redR.hiddenLeakedAtFirstRequest)}`);
    check('假红复现原症状：下一次 pre-step 才补收（补收后表里才没有它们）',
      redR.restrictCallsAfterPreSteps > redR.restrictCallsAfterCreated
        && redR.hiddenLeakedAfterPreSteps.length === 0,
      `restrict 调用=${redR.restrictCallsAfterCreated}→${redR.restrictCallsAfterPreSteps}｜补收后仍露头=${JSON.stringify(redR.hiddenLeakedAfterPreSteps)}`);
  }
}

finish('registry-line 自检');
