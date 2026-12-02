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
    ], { stdio: 'ignore' });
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

  if (selftest) return runSelfTest(facts);

  const entries = collectMappingEntries(loadToolNames());
  const result = classifyTargets(entries, facts);
  console.log(renderReport(result, { installedCount: facts.installedCount, enabledCount: facts.enabledCount }));
  console.log('');
  const failCount = result.dead.length + (strict ? result.dangling.length + result.unsure.length : 0);
  console.log(`结论：${failCount ? '不通过' : '通过'}（死链 ${result.dead.length} 条`
    + `${strict ? '，严格模式把悬空/存疑也算失败' : '，悬空/存疑只提醒不判失败'}）`);
  console.log('提醒：以后用户关掉某个被映射指向的插件，这里就会多出一条 —— 不用再等人发现页面对不上。');
  return failCount ? 1 : 0;
}

const code = main(process.argv.slice(2));
process.exit(code);
