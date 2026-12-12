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

import { readHostToolView } from '../lib/host-tools.js';
import { computeDenyList, collectRestrictableNames, collectAllNames, fallbackCatalog, computeToolStates } from '../lib/index.js';
import { normalizeConfig } from '../lib/policy.js';
import { setRuntimeOwnership } from '../lib/packages.js';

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

finish('registry-line 自检');
