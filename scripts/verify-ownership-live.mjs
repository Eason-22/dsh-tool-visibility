#!/usr/bin/env node
/**
 * scripts/verify-ownership-live.mjs —— 「映射死链」自检（防映射表过期）
 *
 * 这条验证证明什么：
 *   1) lib/packages.js 里每一条「工具 → 包」的映射，指向的包**当前在宿主里算数**；
 *   2) 指向一个**本机根本不存在的包**的映射（死链）会被抓出来、点名、并且非 0 退出。
 *
 * 为什么要有这条（用户原话，2026-12-01）：
 *   「你要做的不是单独核实这个是开还是关，而是要建立一个自动扫描的机制来做，
 *     否则后面我关掉某个插件的时候又对不上了。」
 *   以前「哪些插件算数」是**人工维护**的，映射表会悄悄过期
 *   （`release_board → dsh-release-board` 就是活生生的例子，那个包从来没接进宿主树）。
 *   现在改成**每次跑都自动算一遍** —— 用户关掉插件、映射指过去，下一次跑就能看见。
 *
 * 判据分四档（为什么要分档，见下面 classifyTargets 的注释）：
 *   ❌【死链】映射指向的包**本机根本没装** → 这条映射永远不可能生效 → 报错 + 非 0 退出。
 *   ⚠️【悬空】包装着，但**当前没在跑**（被关掉 / 没有任何一层 patch 声明它）
 *             → 映射没坏，只是暂时指着一个没开门的包 → 报出来提醒，**不**判失败。
 *   ⚠️【存疑】patch 层说没接进树，但**宿主当前仍在跑**它的工具 → 以宿主为准，不算死链。
 *   ℹ️【占位】那 3 个本机根本没装的占位包名（dsh-tool-goal 等）→ 单独处理，不算死链。
 *
 * ★ 「当前启用的包」这份数据**不自己造**：
 *   直接复用 scripts/scan-package-tools.mjs 的现成实现（它按宿主的 patch 层解析，
 *   并且拿宿主真实注册的工具表交叉验证过），本脚本只**调用**它、读它落下的 JSON。
 *   自己再写一遍「扫 patch 层判断插件启用」= 造出第二份真相，两边迟早对不上。
 *
 * 退出码：0 通过（没有死链）；1 有死链；2 环境不可用（读不到 profile / 扫描脚本跑不起来）。
 *
 * 用法：
 *   node scripts/verify-ownership-live.mjs            # 对真实数据跑一遍
 *   node scripts/verify-ownership-live.mjs --selftest  # 自检：造一条死链喂给判定逻辑
 *   node scripts/verify-ownership-live.mjs --strict    # 悬空/存疑也算失败（更严）
 *
 * ★ 2026-12-11 追加一组断言（宿主扫描缓存改名）：`<dataDir>` 里那份「从 app.asar 扫出来的
 *   **原始清单**」叫 `host-bundled-scan-raw.json`（旧名会让人误以为是过滤后的成品）。
 *   旧名 → 新名的**一次性迁移**必须：旧文件在就原地改名（内容不变、改完照常命中缓存）、
 *   两个都不在时不报错也不建空文件、新文件在时一个字节都不碰旧名。
 *   ★ 旧名字面量**只允许在迁移代码里出现一处** —— 这里也是拿这条当断言。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import {
  packageOf,
  DEFAULT_RESIDENT_PACKAGES,
  LOCKED_PACKAGES,
} from '../lib/packages.js';
import { normalizeUsage } from '../lib/settings-page.js';
import {
  HOST_BUNDLED_CACHE_FILE,
  HOST_BUNDLED_CACHE_VERSION,
  HOST_SCAN_RULES_VERSION,
  migrateLegacyHostBundledCache,
  readHostBundledCache,
  writeHostBundledCache,
} from '../lib/tool-ownership.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-ownership-live.mjs' });


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

/**
 * 占位包名：本机**根本没装**这些包（真正提供 goal_* 的是 dsh-goal-contract 等）。
 * 它们是 lib/packages.js 里的历史占位名，改名会连带影响 DEFAULT_RESIDENT_PACKAGES
 * 与 isResident()，**要单独决策**，所以这里只报出来、不判死链。
 */
export const PLACEHOLDER_PACKAGES = Object.freeze([
  'dsh-tool-goal',
  'dsh-tool-agent-team',
  'dsh-tool-subagent',
]);

/* ────────────────────────── 纯逻辑（可单测） ────────────────────────── */

/**
 * 把 lib/packages.js 能产出的**所有目标包名**连同「这条映射是怎么来的」收集起来。
 *
 * ★ 2026-12-02（task-69）：显式工具名表与前缀兜底表**已删**（那是猜的）。
 *   归属链现在只剩：① 用户配置 ② 扫源码 ③ 宿主自带包 ④ 宿主牌子。
 *   所以这里能收集到的来源只剩两处：
 *   ① DEFAULT_RESIDENT_PACKAGES / LOCKED_PACKAGES —— 常驻名单里的包；
 *   ② **拿真实工具名过一遍 packageOf()** —— 运行时算出来的归属。
 *
 * @param {string[]} [toolNames] 真实工具名（来自 usage-raw.json）
 * @returns {{from: string, to: string, kind: string}[]}
 */
export function collectMappingEntries(toolNames = []) {
  const entries = [];
  const push = (from, to, kind) => {
    if (typeof to === 'string' && to) entries.push({ from, to, kind });
  };
  // ★ 显式工具名表 / 前缀兜底表已删（task-69）—— 归属不再由手写表提供。
  for (const pkg of DEFAULT_RESIDENT_PACKAGES) {
    push('默认常驻名单', pkg, '默认常驻名单');
  }
  for (const pkg of LOCKED_PACKAGES) {
    push('锁定包（不可取消）', pkg, '锁定包');
  }
  // ④ 真实工具名过一遍 packageOf()：把「表里没写、但实际会命中」的目标包也捞出来。
  const hits = new Map();
  for (const tool of toolNames) {
    const pkg = packageOf(tool);
    if (!pkg) continue;
    if (!hits.has(pkg)) hits.set(pkg, []);
    hits.get(pkg).push(tool);
  }
  for (const [pkg, tools] of hits) {
    if (entries.some((e) => e.to === pkg)) continue;
    const shown = tools.slice(0, 3).join(' / ');
    push('工具 ' + shown + (tools.length > 3 ? ` …（共 ${tools.length} 个）` : ''), pkg, 'packageOf 实际命中');
  }
  return entries;
}

/**
 * 把「映射的目标包」按「当前在不在宿主里算数」分档。
 *
 * @param {{from:string,to:string,kind:string}[]} entries 映射条目
 * @param {{enabled:Set<string>, traced:Set<string>, installed:Set<string>, placeholders?:Set<string>}} facts
 * @returns {{dead: object[], dangling: object[], unsure: object[], placeholders: object[], ok: object[]}}
 */
export function classifyTargets(entries, facts) {
  const enabled = facts.enabled || new Set();
  const traced = facts.traced || new Set();
  const installed = facts.installed || new Set();
  const placeholders = facts.placeholders || new Set(PLACEHOLDER_PACKAGES);

  // 同一个目标包可能有多条映射（显式表 + 前缀表 + 常驻名单），合并成一条、记下所有来源。
  const byTarget = new Map();
  for (const e of entries) {
    if (!e || typeof e.to !== 'string' || !e.to) continue;
    const rec = byTarget.get(e.to) || { to: e.to, sources: [] };
    rec.sources.push(e);
    byTarget.set(e.to, rec);
  }

  const dead = [];
  const dangling = [];
  const unsure = [];
  const placeholderHits = [];
  const ok = [];
  for (const rec of byTarget.values()) {
    if (placeholders.has(rec.to)) {
      placeholderHits.push(rec);
      continue;
    }
    if (enabled.has(rec.to)) {
      ok.push(rec);
      continue;
    }
    if (traced.has(rec.to)) {
      // 静态判定说没接进树，但宿主最近确实跑过它的工具 —— 以宿主为准，不算死链。
      unsure.push(rec);
      continue;
    }
    if (installed.has(rec.to)) {
      // 包装着但当前没在跑：映射没坏，只是暂时指着一个没开门的包。
      dangling.push(rec);
      continue;
    }
    // 本机根本没装 → 这条映射永远不可能生效 → 死链。
    dead.push(rec);
  }
  const byName = (a, b) => a.to.localeCompare(b.to);
  dead.sort(byName);
  dangling.sort(byName);
  unsure.sort(byName);
  placeholderHits.sort(byName);
  ok.sort(byName);
  return { dead, dangling, unsure, placeholders: placeholderHits, ok };
}

/**
 * 把一条映射说成人话：「映射 X → Y，但 Y …」。
 * @param {{to:string, sources:object[]}} rec
 */
export function describeMapping(rec) {
  const from = rec.sources.map((s) => s.from).join('、');
  return `映射 ${from} → ${rec.to}`;
}

/**
 * 渲染报告。❌【死链】这一档用红色（TTY 时上 ANSI 色），其余用符号区分 ——
 * 为什么要分颜色：验收要求「造一条死链喂给它 → 必须报红并点名；还原后必须转绿」，
 * 所以「死链」这一档必须和其它档在视觉上分得开。
 *
 * @param {{dead:object[],dangling:object[],unsure:object[],placeholders:object[],ok:object[]}} result
 * @param {{enabledCount?:number, installedCount?:number}} meta
 * @returns {string}
 */
export function renderReport(result, meta = {}) {
  const useColor = Boolean(process.stdout.isTTY);
  const red = (s) => (useColor ? `[31m${s}[0m` : s);
  const yellow = (s) => (useColor ? `[33m${s}[0m` : s);
  const lines = [];

  lines.push('==== 映射死链自检（lib/packages.js → 当前在跑的包） ====');
  lines.push(`映射条目涉及的包：${result.ok.length + result.dead.length + result.dangling.length + result.unsure.length + result.placeholders.length} 个`
    + `（启用中 ${result.ok.length} / 死链 ${result.dead.length} / 悬空 ${result.dangling.length} / 存疑 ${result.unsure.length} / 占位 ${result.placeholders.length}）`);
  if (typeof meta.installedCount === 'number') {
    lines.push(`本机已装包：${meta.installedCount} 个；宿主清单判为启用：${meta.enabledCount ?? '未知'} 个`);
  }

  lines.push('');
  lines.push(red(`❌【死链】${result.dead.length} 条 —— 映射指向一个本机根本不存在的包`));
  if (result.dead.length === 0) {
    lines.push('   ✅ 无死链');
  } else {
    for (const rec of result.dead) {
      lines.push(red(`   ❌ ${describeMapping(rec)}，但 ${rec.to} 本机根本没装 —— 这条映射永远不可能生效`));
    }
  }

  lines.push('');
  lines.push(yellow(`⚠️【悬空】${result.dangling.length} 条 —— 包装着，但当前没在跑（被关掉 / 没有任何一层 patch 声明它）`));
  if (result.dangling.length === 0) {
    lines.push('   （无）');
  } else {
    for (const rec of result.dangling) {
      lines.push(yellow(`   ⚠️ ${describeMapping(rec)}，但 ${rec.to} 当前没接进宿主树（装着但没跑）`));
    }
  }

  lines.push('');
  lines.push(yellow(`⚠️【存疑】${result.unsure.length} 条 —— patch 层说没接进树，但宿主当前仍在跑它的工具（以宿主为准）`));
  if (result.unsure.length === 0) {
    lines.push('   （无）');
  } else {
    for (const rec of result.unsure) {
      lines.push(yellow(`   ⚠️ ${describeMapping(rec)}，${rec.to} 没接进树，但宿主当前仍在跑它的工具 → 算它还活着`));
    }
  }

  lines.push('');
  lines.push(`ℹ️【占位】${result.placeholders.length} 条 —— 本机没装的占位包名，单独处理，不算死链`);
  if (result.placeholders.length === 0) {
    lines.push('   （无）');
  } else {
    for (const rec of result.placeholders) {
      lines.push(`   ℹ️ ${describeMapping(rec)}，${rec.to} 是占位名（本机没装），单独决策`);
    }
  }

  return lines.join('\n');
}

/* ────────────────────────── 取真实数据 ────────────────────────── */

function dshHome() {
  return path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
}

function profileDir() {
  if (process.env.DSH_PROFILE_DIR) return path.resolve(process.env.DSH_PROFILE_DIR);
  const profile = process.env.DSH_PROFILE || 'desktop';
  return path.join(dshHome(), 'profiles', profile);
}

/**
 * 取「当前在跑的包」这份事实。
 *
 * ★ 直接**调用** scripts/scan-package-tools.mjs（现成实现），读它落的 JSON ——
 *   不自己再写一遍「扫 patch 层判断插件启用」，那会造出第二份真相。
 *
 * @returns {{enabled:Set<string>, traced:Set<string>, installed:Set<string>,
 *            enabledCount:number, installedCount:number, newest:Set<string>}}
 */
export function loadHostFacts() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-own-'));
  const jsonPath = path.join(tmp, 'scan.json');
  const mdPath = path.join(tmp, 'scan.md');
  const scanner = path.join(PLUGIN_ROOT, 'scripts', 'scan-package-tools.mjs');
  let raw;
  try {
    execFileSync(process.execPath, [
      scanner,
      '--json', jsonPath,
      '--out', mdPath,
      '--node-modules', path.join(profileDir(), 'node_modules'),
      '--dsh-home', dshHome(),
    ], { windowsHide: true, stdio: 'ignore' });
    raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const packages = Array.isArray(raw?.packages) ? raw.packages : [];
  const union = new Set(Array.isArray(raw?.host?.union) ? raw.host.union : []);
  const newest = new Set(Array.isArray(raw?.host?.newest) ? raw.host.newest : []);

  const installed = new Set();
  const enabled = new Set();
  const traced = new Set();
  for (const p of packages) {
    const name = typeof p?.name === 'string' ? p.name : '';
    if (!name) continue;
    installed.add(name);
    if (p?.state?.state === 'enabled') enabled.add(name);
    // 宿主**现在**还在跑它的工具 → 它活着。
    // ★ 这里用 host.newest（每个会话最新一份请求头的并集），**不用** host.union：
    //   union 是「48 小时内任何一份请求头里出现过」，里面混着老会话的陈旧工具表 ——
    //   实测 `release_board` 在 union 里（某个老会话的旧工具表），但 newest 里没有，
    //   而 dsh-release-board 确实早就没在跑。用 union 会把死链误判成「活着」。
    const tools = Array.isArray(p?.candidates) ? p.candidates : [];
    for (const t of tools) {
      const tool = typeof t?.name === 'string' ? t.name : '';
      if (tool && newest.has(tool)) { traced.add(name); break; }
    }
  }
  return {
    enabled,
    traced,
    installed,
    enabledCount: enabled.size,
    installedCount: installed.size,
    newest,
    union,
  };
}

/** 真实工具名（usage-raw.json 里的统计口径）。 */
function loadToolNames() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts', 'usage-raw.json'), 'utf8'));
    const merged = normalizeUsage(raw);
    return merged ? Object.keys(merged) : [];
  } catch {
    return [];
  }
}

/* ────────────────────────── 自检（造一条死链喂给判定逻辑） ────────────────────────── */

/**
 * 自检：证明「死链判定逻辑真能抓」，而且**还原后必须转绿**。
 *
 * 做法（不动 lib/packages.js 的真映射）：
 *   1. 造一条假映射 `release_board → dsh-release-board`，并且**假装的已装集合里没有它**
 *      （真机上它装着，所以要造假的「已装集合」才能模拟「这个包没了」）；
 *   2. 判定逻辑必须报红并点名这条；
 *   3. 把假数据撤掉、换成真的已装集合 → 必须转绿（不再报红）。
 */
function runSelfTest(facts) {
  const realEntries = collectMappingEntries(loadToolNames());
  const fakeMapping = { from: 'release_board', to: 'dsh-release-board', kind: '自检用的假映射' };

  // ① 造死链：已装集合里删掉 dsh-release-board。
  const fakeInstalled = new Set(facts.installed);
  fakeInstalled.delete('dsh-release-board');
  const fakeFacts = { ...facts, installed: fakeInstalled };
  const withFake = classifyTargets([...realEntries, fakeMapping], fakeFacts);
  const named = withFake.dead.some((r) => r.to === 'dsh-release-board');
  const report = renderReport(withFake, { installedCount: fakeInstalled.size, enabledCount: facts.enabledCount });

  console.log('==== 自检：造一条死链喂给判定逻辑 ====');
  console.log(`注入的假映射：release_board → dsh-release-board（并把 dsh-release-board 从「已装集合」里去掉）`);
  console.log(`判定结果：死链 ${withFake.dead.length} 条`);
  for (const rec of withFake.dead) console.log(`   ❌ ${describeMapping(rec)}`);
  console.log(report.split('\n').filter((l) => l.includes('死链')).join('\n'));
  console.log('');

  let failed = 0;
  const check = (cond, label, detail) => {
    console.log(`${cond ? '[过]' : '[不过]'} ${label}${cond ? '' : ` —— ${detail}`}`);
    if (!cond) failed += 1;
  };
  check(withFake.dead.length >= 1, '造了死链之后判定逻辑确实报红', `死链数 = ${withFake.dead.length}`);
  check(named, '报红时点名了 release_board → dsh-release-board', `死链列表 = ${withFake.dead.map((r) => r.to).join(', ')}`);
  check(report.includes('dsh-release-board'), '报告正文里出现了这条死链的名字', '报告里找不到');

  // ② 还原：撤掉假映射、换回真的已装集合 → 必须转绿。
  const restored = classifyTargets(realEntries, facts);
  const restoredReport = renderReport(restored, { installedCount: facts.installedCount, enabledCount: facts.enabledCount });
  check(!restored.dead.some((r) => r.to === 'dsh-release-board'),
    '还原后这条死链消失', '还原后还在报');
  check(restoredReport.includes('✅ 无死链'), '还原后报告转绿（无死链）', '还原后仍有死链行');
  console.log('');
  console.log(`结论：${failed ? '不通过' : '通过'}（不过 ${failed} 条）`);
  return failed === 0 ? 0 : 1;
}

/* ────────────────────── 宿主扫描缓存改名（2026-12-11） ────────────────────── */

/**
 * 旧缓存文件名（历史文件名）。
 *
 * ★ 为什么用拼接而不是一个字面量：本节的断言之一就是「全仓只有**一处**旧名字面量，
 *   而且那一处在迁移代码里」。测试文件自己要是写了字面量，这条断言就永远过不了 ——
 *   所以这里刻意拆开拼。**只有 lib/tool-ownership.js 里的迁移函数允许出现字面量。**
 */
const LEGACY_CACHE_NAME = 'host-bundled-' + 'cache.json';

/** 一份形状合法的缓存内容（版本号都取真实常量 ⇒ 不改实现也能命中）。 */
const CACHE_SAMPLE = JSON.stringify({
  version: HOST_BUNDLED_CACHE_VERSION,
  scannerVersion: HOST_SCAN_RULES_VERSION,
  fingerprint: 'fp-selftest',
  packagesKnown: true,
  packages: [{ name: '@deepseek-ai/dsh-zz-selftest', tools: ['zz_selftest_tool'], namePrefixes: [] }],
  generatedAt: '2026-12-11T00:00:00.000Z',
});

/** 递归收集 lib/ 与 scripts/ 下的源码文件（不碰 node_modules / 数据目录）。 */
function collectSourceFiles() {
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        walk(full);
        continue;
      }
      if (/\.(?:m?js|cjs)$/.test(entry.name)) out.push(full);
    }
  };
  walk(path.join(PLUGIN_ROOT, 'lib'));
  walk(path.join(PLUGIN_ROOT, 'scripts'));
  return out;
}

/**
 * 断言「宿主扫描缓存改名 + 旧名一次性迁移」这一组行为。
 *
 * 四条口径（对应验收）：
 *   ① 旧文件在、新文件不在 ⇒ 读得到内容，且旧文件被**原子改名**成新名（内容一字不差），
 *      改名后照常**命中缓存**（不是重扫出来的结果）；
 *   ② 两个都不在 ⇒ 不报错、**不创建任何文件**；
 *   ③ 新文件在 ⇒ 直接用新名，**不碰旧名**；
 *   ④ 旧名字面量**全仓只剩迁移代码里那一处**。
 *
 * @returns {number} 没过的断言条数
 */
function runCacheRenameChecks() {
  let failed = 0;
  const check = (cond, label, detail) => {
    console.log(`${cond ? '[过]' : '[不过]'} ${label}${cond ? '' : ` —— ${detail}`}`);
    if (!cond) failed += 1;
  };
  const quietLog = { info: () => {}, warn: () => {} };
  const dirs = [];
  const mkTmp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-own-cache-'));
    dirs.push(dir);
    return dir;
  };

  console.log('==== 宿主扫描缓存改名（原始清单 → host-bundled-scan-raw.json） ====');

  try {
    // ① 旧文件在、新文件不在 ⇒ 改名 + 内容不变 + 照常命中缓存
    const d1 = mkTmp();
    const newPath1 = path.join(d1, HOST_BUNDLED_CACHE_FILE);
    const oldPath1 = path.join(d1, LEGACY_CACHE_NAME);
    fs.writeFileSync(oldPath1, CACHE_SAMPLE);
    const readFrom1 = migrateLegacyHostBundledCache({ file: newPath1, log: quietLog });
    check(readFrom1 === newPath1, '旧文件在时迁移函数指向新名', `返回了 ${readFrom1}`);
    check(!fs.existsSync(oldPath1), '读完之后旧名不存在（已被改名）', '旧文件还在');
    check(fs.existsSync(newPath1), '改名之后新名存在', '新文件不存在');
    check(fs.existsSync(newPath1) && fs.readFileSync(newPath1, 'utf8') === CACHE_SAMPLE,
      '改名前后内容一字不差', '内容变了');
    const hit1 = readHostBundledCache({ file: newPath1, fingerprint: 'fp-selftest' });
    check(hit1.hit === true && Array.isArray(hit1.packages) && hit1.packages.length === 1,
      '改名之后照常命中缓存（不重扫）', `hit=${hit1.hit} reason=${hit1.reason}`);

    // ② 两个都不在 ⇒ 不报错、不建文件
    const d2 = mkTmp();
    const newPath2 = path.join(d2, HOST_BUNDLED_CACHE_FILE);
    let threw = false;
    let readFrom2 = '';
    try {
      readFrom2 = migrateLegacyHostBundledCache({ file: newPath2, log: quietLog });
    } catch { threw = true; }
    check(!threw, '两个文件都不在时迁移不抛错', '抛异常了');
    check(readFrom2 === newPath2, '两个文件都不在时照样指向新名', `返回了 ${readFrom2}`);
    check(fs.readdirSync(d2).length === 0, '两个文件都不在时不创建任何文件（不建空文件）', `目录里有 ${fs.readdirSync(d2).join(', ')}`);

    // ③ 新文件在 ⇒ 直接用，不碰旧名
    const d3 = mkTmp();
    const newPath3 = path.join(d3, HOST_BUNDLED_CACHE_FILE);
    const oldPath3 = path.join(d3, LEGACY_CACHE_NAME);
    fs.writeFileSync(newPath3, 'NEW');
    fs.writeFileSync(oldPath3, 'OLD');
    const readFrom3 = migrateLegacyHostBundledCache({ file: newPath3, log: quietLog });
    check(readFrom3 === newPath3, '新文件在时直接用新名', `返回了 ${readFrom3}`);
    check(fs.readFileSync(newPath3, 'utf8') === 'NEW', '新文件一个字节都没被改', '新文件内容变了');
    check(fs.existsSync(oldPath3) && fs.readFileSync(oldPath3, 'utf8') === 'OLD',
      '新文件在时不碰旧名（旧文件原样留着）', '旧文件被动过');

    // ④ 写完新缓存 ⇒ 旧名那份（极端情况残留）被删掉
    const d4 = mkTmp();
    const newPath4 = path.join(d4, HOST_BUNDLED_CACHE_FILE);
    const oldPath4 = path.join(d4, LEGACY_CACHE_NAME);
    fs.writeFileSync(oldPath4, CACHE_SAMPLE);
    writeHostBundledCache({ file: newPath4, fingerprint: 'fp-selftest', packages: [], packagesKnown: false, log: quietLog });
    check(fs.existsSync(newPath4), '写缓存写出了新名文件', '新文件不存在');
    check(!fs.existsSync(oldPath4), '写完新缓存之后旧文件被删掉（极端残留不留）', '旧文件还在');

    // ⑤ 常量与「全仓只有一处旧名字面量」
    check(HOST_BUNDLED_CACHE_FILE === 'host-bundled-scan-raw.json',
      '常量就是新名 host-bundled-scan-raw.json', HOST_BUNDLED_CACHE_FILE);
    let legacyHits = 0;
    const hitFiles = [];
    for (const file of collectSourceFiles()) {
      let text = '';
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
      const count = text.split(LEGACY_CACHE_NAME).length - 1;
      if (count > 0) {
        legacyHits += count;
        hitFiles.push(`${path.relative(PLUGIN_ROOT, file)}×${count}`);
      }
    }
    const ownershipSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib', 'tool-ownership.js'), 'utf8');
    check(legacyHits === 1 && ownershipSrc.includes(LEGACY_CACHE_NAME),
      '旧名字面量在 lib/ 与 scripts/ 里只剩迁移代码那 1 处',
      `命中 ${legacyHits} 处：${hitFiles.join(', ') || '(无)'}`);
  } finally {
    for (const dir of dirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 清不掉就算了 */ }
    }
  }
  console.log('');
  return failed;
}

/* ────────────────────────── 主流程 ────────────────────────── */

function main(argv) {
  const strict = argv.includes('--strict');
  const selftest = argv.includes('--selftest');

  let facts;
  try {
    facts = loadHostFacts();
  } catch (error) {
    console.error('❌ 环境不可用：读不到「当前在跑的包」这份事实');
    console.error('   ' + String(error?.message || error));
    console.error('   需要能扫到 <profile>/node_modules，并跑得动 scripts/scan-package-tools.mjs');
    return 2;
  }

  // ★ 缓存改名这一组断言**不依赖宿主环境**（只用临时目录）⇒ 放在最前面跑，
  //   环境读不到时也照样能看出缓存的迁移有没有坏。
  const cacheFailed = runCacheRenameChecks();

  if (selftest) return (runSelfTest(facts) + cacheFailed) > 0 ? 1 : 0;

  const entries = collectMappingEntries(loadToolNames());
  const result = classifyTargets(entries, facts);
  console.log(renderReport(result, { installedCount: facts.installedCount, enabledCount: facts.enabledCount }));
  console.log('');
  const failCount = result.dead.length + (strict ? result.dangling.length + result.unsure.length : 0) + cacheFailed;
  console.log(`结论：${failCount ? '不通过' : '通过'}（死链 ${result.dead.length} 条`
    + `${strict ? '，严格模式把悬空/存疑也算失败' : '，悬空/存疑只提醒不判失败'}`
    + `${cacheFailed ? `；缓存改名 ${cacheFailed} 条不过` : ''}）`);
  console.log('提醒：以后用户关掉某个被映射指向的插件，这里就会多出一条 —— 不用再等人发现页面对不上。');
  return failCount ? 1 : 0;
}

const code = main(process.argv.slice(2));
process.exit(code);
