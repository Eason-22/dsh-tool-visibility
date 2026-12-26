#!/usr/bin/env node
/**
 * scripts/verify-main-agent-default.mjs —— 「主代理只读」这条规则的默认值自检。
 *
 * 这条自检证明什么（2026-12-05 task-54，用户拍板去掉「主代理收起 edit/write」这条特殊规则）：
 *   ① **默认关着**：全新装（profile 里什么都没配）⇒ 主代理**能直接看到** edit / write；
 *   ② **键还留着**：显式配 `mainAgentReadOnly: true` ⇒ 主代理**仍然**被收起 edit / write
 *      （证明这不是「把功能删了」，而是「默认关了、需要的人还能自己开」）；
 *   ③ **子代理不受影响**：开关打开时，子代理的 edit / write **照常可见**；
 *   ④ **没人把旧口径抄回去**：代码 / 文档里不再出现「默认开启」那套说法。
 *
 * ★ 判定全部来自**运行时算出来的 deny 名单**（lib/index.js 的 computeDenyList），
 *   不是「grep 一下函数名在不在」—— 那种断言代码全错也会绿。
 *   控制组（必须真有东西被收）保证这份 deny 名单**不是空的**，断言不是空转。
 *
 * ★ 为什么每个用例都显式指一份 dataDir：
 *   lib/policy.js 的 applyLocalConfig 会从 dataDir 读本地退路配置（config.json）。
 *   指到临时目录 ⇒ 本机真机上那份配置**不会**混进来 ⇒ 自检只测机制、不测这台机器。
 *
 * ★ 三档配置分别对应三种「现实」：
 *   · 「全新装」= schema 的默认值（宿主把默认值灌下来的样子），profile 里其它什么都没配；
 *   · 「只勾了文件工具包」= 用户在设置页只勾了 edit/write 那个包 ⇒ 别的工具照常被收。
 *     这一档是**隔离档**：可见性完全由「勾选」决定，主代理规则是唯一的变量。
 *   · 「手动打开只读开关」= 在上面那档基础上显式配 mainAgentReadOnly: true。
 *
 * 退出码：0 = 全部通过；1 = 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeDenyList, Config } from '../lib/index.js';
import { DEFAULTS, normalizeConfig } from '../lib/policy.js';
import { setRuntimeOwnership } from '../lib/packages.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-main-agent-default.mjs' });


const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.dirname(HERE);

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

/* ── 假数据：工具表 / 归属 / 作用域 ctx / 代理 ───────────────────────── */

const tempDir = path.join(os.tmpdir(), 'dsh-tool-visibility-verify-main-agent');

/** 假工具表：edit / write（文件工具）+ todo_write + 一个约定必须被收的冷门工具。 */
const FAKE_TOOLS = ['edit', 'write', 'todo_write', 'zz_fake_cold_a'];

/** 控制组：约定的低频工具**必须**出现在 deny 名单里（否则下面关于 edit/write 的断言全是空转）。 */
const MUST_DENY = ['zz_fake_cold_a'];

/**
 * 固定归属夹具（模拟「插件启动时装好了归属」那一刻）。
 * ★ 不读真机的 tool-ownership.json —— 读真机 ⇒ 自检结果随本机装了什么变 ⇒ 自检不稳定。
 * ★ edit / write 归到「宿主·文件工具」那个包，于是「勾了那个包」这一档能点名认出它们。
 */
const FIXED_OWNERSHIP = {
  tools: {
    edit: '@deepseek-ai/dsh-tool-fs',
    write: '@deepseek-ai/dsh-tool-fs',
  },
  hostPackageTools: {},
  hostToolNames: [],
};

setRuntimeOwnership(FIXED_OWNERSHIP);

/** 假代理：主代理（委派深度 0）。 */
const FAKE_MAINAGENT = {
  id: 'fake-mainagent',
  session: { header: { delegationDepth: 0 } },
};

/** 假代理：子代理（委派深度 1）—— 主代理那条规则对它不生效。 */
const FAKE_SUBAGENT = {
  id: 'fake-subagent',
  session: { header: { delegationDepth: 1, origin: 'subagent' } },
};

/** 造一个假的会话作用域 ctx（宿主给的就是这个形状）。 */
function makeScopeCtx(names = FAKE_TOOLS) {
  return { tools: { view: () => ({ restrictableNames: names }) } };
}

/** 造一份假 runtime（形状照 lib/index.js 里的 runtime，只填判定要用的那几个字段）。 */
function makeRuntime(config) {
  const warnings = [];
  const runtime = {
    config: normalizeConfig(config, null),
    learned: null,
    diagnose: {},
    log: {
      warn: (message) => warnings.push(String(message)),
      info: () => {},
      error: () => {},
    },
  };
  return { runtime, warnings };
}

/** 读一份配置算出来的 deny 名单（算不出来时把错误原样带出来，不当空名单）。 */
function denyFor(config, agent) {
  const { runtime, warnings } = makeRuntime(config);
  const computed = computeDenyList(runtime, makeScopeCtx(), agent);
  if (computed.error) return { deny: null, error: computed.error, warnings };
  return { deny: Array.isArray(computed.deny) ? computed.deny : [], error: null, warnings };
}

/**
 * 「全新装」那份配置：schema 的默认值（宿主把默认值灌下来的样子）。
 * ★ dataDir 换成临时目录 —— 它与主代理规则无关，但不能让本机真机那份本地配置混进来。
 */
function freshInstallConfig() {
  const config = {};
  for (const [key, leaf] of Object.entries(Config?.dict ?? {})) {
    const value = leaf?.meta?.default;
    if (value === undefined) continue;
    config[key] = Array.isArray(value) ? [...value] : value;
  }
  config.dataDir = tempDir;
  return config;
}

/** 「只勾了文件工具包」那份配置：可见性完全由「收起名单」决定，主代理规则是唯一的变量。
 *  ★ 收起名单口径（2026-12-07 task-29）：「只勾了那个包」= **别的工具全被收起**
 *    ⇒ 收起名单 = 工具全表里**不属于**那个包的那几个。
 *    （edit / write 归 dsh-tool-fs ⇒ 不在名单里 ⇒ 常驻；
 *      todo_write / zz_fake_cold_a 不归它 ⇒ 在名单里 ⇒ 被收起。） */
function onlyFsPackageConfig(extra = {}) {
  return {
    ...freshInstallConfig(),
    hiddenTools: ['todo_write', 'zz_fake_cold_a'],
    ...extra,
  };
}

/* ── 断言 ────────────────────────────────────────────────────────────── */

console.log('verify-main-agent-default：「主代理只读」默认关着，键还留着');
console.log('');

// ── ① 默认值自检（声明层） ────────────────────────────────────────────
const schemaReadOnly = Config?.dict?.mainAgentReadOnly?.meta?.default;
const schemaHidden = Config?.dict?.mainAgentHidden?.meta?.default;

check(
  'schema 里 mainAgentReadOnly 的默认值是 false（默认关着这条规则）',
  schemaReadOnly === false,
  `实际 ${JSON.stringify(schemaReadOnly)}`,
);
check(
  'schema 里 mainAgentHidden 的默认值是 []（默认不额外收起任何工具）',
  Array.isArray(schemaHidden) && schemaHidden.length === 0,
  `实际 ${JSON.stringify(schemaHidden)}`,
);
check(
  'lib/policy.js 的 DEFAULTS.mainAgentReadOnly 是 false',
  DEFAULTS.mainAgentReadOnly === false,
  `实际 ${JSON.stringify(DEFAULTS.mainAgentReadOnly)}`,
);
check(
  'lib/policy.js 的 DEFAULTS.mainAgentHidden 是 []',
  Array.isArray(DEFAULTS.mainAgentHidden) && DEFAULTS.mainAgentHidden.length === 0,
  `实际 ${JSON.stringify(DEFAULTS.mainAgentHidden)}`,
);

// ── ② 默认值自检（判定层：normalizeConfig 才是 runtime.config 的真身） ──
const normalizedEmpty = normalizeConfig({}, null);
check(
  'normalizeConfig({}).mainAgentReadOnly 是 false（没配 = 关）',
  normalizedEmpty.mainAgentReadOnly === false,
  `实际 ${JSON.stringify(normalizedEmpty.mainAgentReadOnly)}`,
);
check(
  '名单本身还在（normalizeConfig 落到 edit / write —— 开关打开时用得上）',
  JSON.stringify(normalizedEmpty.mainAgentHidden) === JSON.stringify(['edit', 'write']),
  `实际 ${JSON.stringify(normalizedEmpty.mainAgentHidden)}`,
);
check(
  '显式配 mainAgentReadOnly: true 时归一化成 true（键还能手动开）',
  normalizeConfig({ mainAgentReadOnly: true }, null).mainAgentReadOnly === true,
  `实际 ${JSON.stringify(normalizeConfig({ mainAgentReadOnly: true }, null).mainAgentReadOnly)}`,
);

// ── ③ 行为自检：全新装（无 profile 配置）⇒ 主代理能直接看到 edit / write ──
const fresh = denyFor(freshInstallConfig(), FAKE_MAINAGENT);
check(
  '全新装（profile 里什么都没配）⇒ 主代理的 deny 名单里没有 edit / write',
  fresh.deny !== null && !fresh.deny.includes('edit') && !fresh.deny.includes('write'),
  fresh.error ? `算不出 deny 名单：${fresh.error}` : `主代理 deny=${JSON.stringify(fresh.deny)}`,
);

// ── ④ 行为自检（隔离档）：可见性由「勾选」决定，主代理规则是唯一的变量 ──
const isolated = denyFor(onlyFsPackageConfig(), FAKE_MAINAGENT);
check(
  '只勾了文件工具包、没开只读开关 ⇒ 主代理的 deny 名单里没有 edit / write',
  isolated.deny !== null && !isolated.deny.includes('edit') && !isolated.deny.includes('write'),
  isolated.error ? `算不出 deny 名单：${isolated.error}` : `主代理 deny=${JSON.stringify(isolated.deny)}`,
);
check(
  `控制组：${MUST_DENY.join('、')} 确实被收（证明上面的 deny 名单不是空的、断言不是空转）`,
  isolated.deny !== null && MUST_DENY.every((name) => isolated.deny.includes(name)),
  isolated.error ? `算不出 deny 名单：${isolated.error}` : `主代理 deny=${JSON.stringify(isolated.deny)}`,
);

// ── ⑤ 回归：显式配 mainAgentReadOnly: true ⇒ 主代理仍然被收起 ──
const readOnlyOn = denyFor(onlyFsPackageConfig({ mainAgentReadOnly: true }), FAKE_MAINAGENT);
check(
  '显式配 mainAgentReadOnly: true ⇒ 主代理的 deny 名单里有 edit / write（键还留着、还能手动开）',
  readOnlyOn.deny !== null && readOnlyOn.deny.includes('edit') && readOnlyOn.deny.includes('write'),
  readOnlyOn.error ? `算不出 deny 名单：${readOnlyOn.error}` : `主代理 deny=${JSON.stringify(readOnlyOn.deny)}`,
);
check(
  '显式配 mainAgentReadOnly: true ⇒ 控制组仍然被收（不是「全都被收」这种糊弄）',
  readOnlyOn.deny !== null && MUST_DENY.every((name) => readOnlyOn.deny.includes(name)),
  readOnlyOn.error ? `算不出 deny 名单：${readOnlyOn.error}` : `主代理 deny=${JSON.stringify(readOnlyOn.deny)}`,
);

// ── ⑥ 子代理不受这条规则影响 ──
const readOnlyOnSub = denyFor(onlyFsPackageConfig({ mainAgentReadOnly: true }), FAKE_SUBAGENT);
check(
  '显式配 mainAgentReadOnly: true ⇒ 子代理的 deny 名单里**没有** edit / write（子代理照常能写文件）',
  readOnlyOnSub.deny !== null && !readOnlyOnSub.deny.includes('edit') && !readOnlyOnSub.deny.includes('write'),
  readOnlyOnSub.error ? `算不出 deny 名单：${readOnlyOnSub.error}` : `子代理 deny=${JSON.stringify(readOnlyOnSub.deny)}`,
);

/* ── ⑦ 残留扫描：代码 / 文档里不许再出现「默认开启」那套说法 ────────────────
 * ★ 为什么要把它做成自检（而不是只在收工时手 grep 一次）：
 *   「默认开启」这个口径一旦被谁抄回代码/文档里（注释、description、README、
 *   生成的 client.js），那套特殊规则就等于**没去掉** —— 而它只在真机上才显形。
 *   ⇒ 把它钉成一条自检，以后谁抄回去，自检当场红。
 * ★ 这个脚本**自己排除在外**：它必须把那两个字面量写出来才能搜。 */
const STALE_WORDS = ['主代理偏只读', '主代理看不见'];
const SCAN_DIRS = ['lib', 'scripts', 'docs'];
const SCAN_FILES = ['README.md', 'cordis.patch.yml'];
const SCAN_EXT = /\.(js|mjs|cjs|ts|md|yml|yaml|html)$/i;

function listFiles(dir, out) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      listFiles(full, out);
    } else if (SCAN_EXT.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const scanned = [];
for (const rel of SCAN_DIRS) listFiles(path.join(PLUGIN_ROOT, rel), scanned);
for (const rel of SCAN_FILES) {
  const full = path.join(PLUGIN_ROOT, rel);
  if (fs.existsSync(full)) scanned.push(full);
}

const staleHits = [];
const selfName = path.basename(fileURLToPath(import.meta.url));
for (const file of scanned) {
  if (path.basename(file) === selfName) continue;   // 本脚本自己不算（它必须写出那两个字面量才能搜）
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
  for (const word of STALE_WORDS) {
    if (text.includes(word)) staleHits.push(`${path.relative(PLUGIN_ROOT, file)}（含「${word}」）`);
  }
}
check(
  '代码 / 文档里不再出现「默认开启那套说法」的残留词（改成默认关闭后没人抄回去）',
  staleHits.length === 0,
  staleHits.length ? `还有 ${staleHits.length} 处：${staleHits.join('、')}` : '一个都没有',
);

console.log('');
console.log(`共 ${total} 条断言：通过 ${total - failures.length}，失败 ${failures.length}`);
if (failures.length) {
  console.error('失败的自检：');
  for (const text of failures) console.error(`  ✗ ${text}`);
  process.exit(1);
}
console.log('结论：PASS（「主代理只读」默认关着，键还留着，子代理不受影响）');
process.exit(0);
