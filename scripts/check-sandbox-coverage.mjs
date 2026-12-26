#!/usr/bin/env node
/**
 * check-sandbox-coverage.mjs —— 元级覆盖守卫：每个入口在首个代码级临时创建点之前已接入共享沙箱。
 *
 * 为什么要有它（AGENTS §13：新机制必须带「故意改坏 ⇒ 必红」的用例 + 真实扫描数量）：
 *   t5 给 40+ 个入口各放了一份接入样板；以后新增/漏改一个入口，它就会静默把临时夹具写回系统共享 Temp。
 *   本检查运行时枚举本插件入口，先把注释/字符串/正则字面量剥掉（scripts/lib/code-view.mjs），
 *   再找首个代码级临时创建点（mkdtempSync / mkdtemp( / os.tmpdir()；以及间接走助手库的
 *   createIsolatedHome( / tmpRoot(），要求它之前已出现 createSandbox(...) 调用。
 *
 * 用法：
 *   node scripts/check-sandbox-coverage.mjs                 # 扫描真仓 + 内建内存负例（可单独复跑）
 *   node scripts/check-sandbox-coverage.mjs --list          # 另列出每个入口的首个创建点与接入位置
 *   node scripts/check-sandbox-coverage.mjs --selftest      # 另在临时副本上故意删样板/挪顺序，要求 CLI exit≠0 并点名文件
 *   node scripts/check-sandbox-coverage.mjs --root <dir>    # 扫描指定仓库副本（供 --selftest 内部使用）
 *   node scripts/check-sandbox-coverage.mjs --no-selftest   # 跳过磁盘负例自测
 *
 * 退出码：0 = 真仓全量 0 违规且内建负例全部被抓住；1 = 有违规或负例没抓住；2 = 参数错误。
 */

// ── 临时落点统一收口：每轮一个 DSH 专用沙箱根（~/.dsh-scratch/test-runs/dsh-tool-visibility/<runId>）──
//    本脚本 --selftest 会在沙箱 os-temp 里建临时副本；正常、断言失败、信号退出由共享守卫整根回收。
//    只用本仓受版本控制的副本 test/support/dsh-test-sandbox（规范源 support/dsh-test-sandbox，勿手改副本）。
import { existsSync as __dshExistsSync } from 'node:fs';
import __dshPath from 'node:path';
import { fileURLToPath as __dshFileURLToPath, pathToFileURL as __dshPathToFileURL } from 'node:url';
const __dshSandboxCopyPath = __dshPath.resolve(__dshPath.dirname(__dshFileURLToPath(import.meta.url)), '..', 'test', 'support', 'dsh-test-sandbox', 'index.mjs');
let __dshTestSandboxUrl = __dshExistsSync(__dshSandboxCopyPath) ? __dshPathToFileURL(__dshSandboxCopyPath).href : '';
if (!__dshTestSandboxUrl) __dshTestSandboxUrl = (process.env.DSH_TEST_SANDBOX_VENDOR_URL || '').trim();
if (!__dshTestSandboxUrl) throw new Error('本仓副本缺失：test/support/dsh-test-sandbox/index.mjs（用规范源 vendor.mjs sync 同步）');
process.env.DSH_TEST_SANDBOX_VENDOR_URL = __dshTestSandboxUrl;
const { createSandbox: __createSandbox } = await import(__dshTestSandboxUrl);
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/check-sandbox-coverage.mjs' });

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { toCodeOnly } from './lib/code-view.mjs';

const SELF_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SELF_PATH);
const PLUGIN_ROOT = path.resolve(SCRIPT_DIR, '..');
const VENDORED_PREFIX = 'test/support/dsh-test-sandbox';

/** 代码级临时创建点（按出现位置取最早的一个）。 */
const CREATION_PATTERNS = Object.freeze([
  { type: 'mkdtempSync', re: /\bmkdtempSync\s*\(/ },
  { type: 'mkdtemp', re: /\bmkdtemp\s*\(/ },
  { type: 'os.tmpdir', re: /\bos\s*\.\s*tmpdir\s*\(/ },
  { type: 'createIsolatedHome', re: /\b(?:__)?createIsolatedHome\s*\(/ },
  { type: 'tmpRoot', re: /\btmpRoot\s*\(/ },
]);
const SANDBOX_CALL_RE = /\b(?:__)?createSandbox\s*\(/;

/**
 * 显式豁免（逐条写理由，不整目录豁免）：
 *   scripts/lib/isolation.mjs 不是入口，是被入口导入的隔离助手；它自身不调 createSandbox，
 *   但它唯一造目录的入口 createIsolatedHome → tmpRoot() 已被硬闸要求有效 DSH_SANDBOX_ROOT
 *   （t21：走共享 isSandboxRoot 判断，缺失/非法显式抛错、无 os.tmpdir 回退），故不会写共享 Temp。
 */
const EXEMPT_FILES = new Map([
  ['scripts/lib/isolation.mjs', '非入口辅助库（被入口导入）；不直接调 createSandbox，但 tmpRoot()/createIsolatedHome 已被 t21 硬闸要求有效 DSH_SANDBOX_ROOT（共享 isSandboxRoot 校验，缺失/非法直接报错，无 os.tmpdir 回退）'],
]);

function posixRel(root, full) {
  return path.relative(root, full).split(path.sep).join('/');
}

function listTargetFiles(root) {
  const found = [];
  const walk = (startDir, excludePrefix) => {
    if (!fs.existsSync(startDir)) return;
    const stack = [startDir];
    while (stack.length) {
      const current = stack.pop();
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        const rel = posixRel(root, full);
        if (excludePrefix && (rel === excludePrefix || rel.startsWith(`${excludePrefix}/`))) continue;
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        if (!/\.(mjs|cjs|js)$/.test(entry.name)) continue;
        found.push(rel);
      }
    }
  };
  walk(path.join(root, 'scripts'), null);
  walk(path.join(root, 'test'), VENDORED_PREFIX);
  // docs/prove-q1.mjs 不在 scripts/ 或 test/：若存在则作为显式额外扫描对象（F4 已接入共享沙箱）。
  if (fs.existsSync(path.join(root, 'docs', 'prove-q1.mjs'))) found.push('docs/prove-q1.mjs');
  return [...new Set(found)].sort();
}

function firstMatch(code, patterns) {
  let best = null;
  for (const { type, re } of patterns) {
    const m = re.exec(code);
    if (!m) continue;
    if (!best || m.index < best.index) best = { type, index: m.index };
  }
  if (!best) return null;
  return { ...best, line: code.slice(0, best.index).split('\n').length };
}

/** 纯函数：分析一份源码里的首个临时创建点与首个 createSandbox 调用（都已剥注释/字面量）。 */
function analyzeSource(rel, source) {
  const code = toCodeOnly(source);
  const firstCreation = firstMatch(code, CREATION_PATTERNS);
  const sandboxMatch = SANDBOX_CALL_RE.exec(code);
  const firstSandbox = sandboxMatch
    ? { index: sandboxMatch.index, line: code.slice(0, sandboxMatch.index).split('\n').length }
    : null;
  return { rel, firstCreation, firstSandbox };
}

function violationFor(analysis) {
  const { rel, firstCreation, firstSandbox } = analysis;
  if (!firstCreation) return null;
  if (!firstSandbox) {
    return `漏接：${rel} 的首个代码级临时创建点 [${firstCreation.type}] 在第 ${firstCreation.line} 行，之前没有任何 createSandbox(...) 调用`;
  }
  if (firstSandbox.index > firstCreation.index) {
    return `顺序错：${rel} 在第 ${firstCreation.line} 行先用 [${firstCreation.type}] 创建临时目录，第 ${firstSandbox.line} 行才调 createSandbox(...)`;
  }
  return null;
}

function scanTree(root) {
  const files = listTargetFiles(root);
  const entries = [];
  const auxiliaries = [];
  const exemptions = [];
  const violations = [];
  for (const rel of files) {
    let source = '';
    try {
      source = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch (error) {
      violations.push(`读不了：${rel} —— ${error && error.message ? error.message : error}`);
      continue;
    }
    const analysis = analyzeSource(rel, source);
    if (EXEMPT_FILES.has(rel)) {
      if (analysis.firstCreation) {
        exemptions.push({ rel, line: analysis.firstCreation.line, type: analysis.firstCreation.type, reason: EXEMPT_FILES.get(rel) });
      }
      continue;
    }
    if (!analysis.firstCreation) {
      auxiliaries.push(rel);
      continue;
    }
    entries.push(analysis);
    const violation = violationFor(analysis);
    if (violation) violations.push(violation);
  }
  return { files, entries, auxiliaries, exemptions, violations };
}

/** 去掉一个入口里 t5 插入的样板段（从注释首行到 __createSandbox(...) 那一行），供负例使用。 */
function removeBootstrap(source) {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((line) => line.includes('// ── 临时落点统一收口'));
  if (start < 0) return source;
  let end = start;
  while (end < lines.length && !lines[end].includes('__createSandbox({')) end += 1;
  if (end >= lines.length) return source;
  return [...lines.slice(0, start), ...lines.slice(end + 1)].join('\n');
}

/** 内存负例自测：每次正常扫描都跑（不落盘）。 */
function runPureSelfTests() {
  const results = [];
  const push = (label, ok, detail) => results.push({ label, ok: Boolean(ok), detail });
  const realRel = 'scripts/verify-save-fallback.mjs';
  const realSource = fs.readFileSync(path.join(PLUGIN_ROOT, realRel), 'utf8');
  const baseline = analyzeSource(realRel, realSource);
  push(`正例：真实入口 ${realRel} 本身通过（createSandbox 在首个创建点之前）`,
    Boolean(baseline.firstCreation) && Boolean(baseline.firstSandbox) && !violationFor(baseline));

  const removed = removeBootstrap(realSource);
  const removedAnalysis = analyzeSource(realRel, removed);
  const removedViolation = violationFor(removedAnalysis) || '';
  push(`漏接：删掉 ${realRel} 的接入样板 ⇒ 必须点名该文件`,
    removed !== realSource && Boolean(removedAnalysis.firstCreation) && !removedAnalysis.firstSandbox
    && removedViolation.includes('漏接') && removedViolation.includes(realRel), removedViolation);

  const orderRel = 'scripts/negative-order-bad.mjs';
  const orderSource = "import fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\nconst d = fs.mkdtempSync(path.join(os.tmpdir(), 'x-'));\ncreateSandbox({ owner: 'dsh-tool-visibility' });\n";
  const orderViolation = violationFor(analyzeSource(orderRel, orderSource)) || '';
  push('顺序错：先 mkdtempSync 后 createSandbox ⇒ 必须报顺序错并点名',
    orderViolation.includes('顺序错') && orderViolation.includes(orderRel), orderViolation);

  const commentRel = 'scripts/negative-comment-only-bad.mjs';
  const commentSource = "// createSandbox({ owner: 'dsh-tool-visibility' });\n/* createSandbox({ owner: 'dsh-tool-visibility' }); */\nconst d = fs.mkdtempSync('x');\n";
  const commentViolation = violationFor(analyzeSource(commentRel, commentSource)) || '';
  push('注释伪装：createSandbox 只出现在行/块注释里 ⇒ 不算接入，必须报漏接',
    commentViolation.includes('漏接') && commentViolation.includes(commentRel), commentViolation);

  const stringRel = 'scripts/negative-string-only-bad.mjs';
  const stringSource = "const fake = \"createSandbox({ owner: 'dsh-tool-visibility' })\";\nconst d = fs.mkdtempSync('x');\n";
  const stringViolation = violationFor(analyzeSource(stringRel, stringSource)) || '';
  push('字符串伪装：createSandbox 只出现在字符串字面量里 ⇒ 不算接入，必须报漏接',
    stringViolation.includes('漏接') && stringViolation.includes(stringRel), stringViolation);
  return results;
}

/** 磁盘负例自测（--selftest）：在沙箱里复制一份插件入口，故意改坏副本，跑真实 CLI 看退出码与点名。 */
function runFilesystemSelfTests(root) {
  const results = [];
  const push = (label, ok, detail) => results.push({ label, ok: Boolean(ok), detail });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-coverage-selftest-'));
  const copyRoot = path.join(work, 'repo');
  try {
    fs.mkdirSync(copyRoot, { recursive: true });
    fs.cpSync(path.join(root, 'scripts'), path.join(copyRoot, 'scripts'), { recursive: true });
    fs.cpSync(path.join(root, 'test'), path.join(copyRoot, 'test'), { recursive: true });
    if (fs.existsSync(path.join(root, 'docs', 'prove-q1.mjs'))) {
      fs.mkdirSync(path.join(copyRoot, 'docs'), { recursive: true });
      fs.copyFileSync(path.join(root, 'docs', 'prove-q1.mjs'), path.join(copyRoot, 'docs', 'prove-q1.mjs'));
    }
    const runCopy = () => spawnSync(process.execPath, [SELF_PATH, '--root', copyRoot, '--no-selftest'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    const baseline = runCopy();
    push('对照：未改坏的临时副本 ⇒ CLI exit 0', baseline.status === 0,
      `status=${baseline.status} ${String(baseline.stdout || baseline.stderr || '').split(/\r?\n/).slice(-3).join(' | ').slice(0, 300)}`);

    const targetRel = 'scripts/verify-save-fallback.mjs';
    const target = path.join(copyRoot, targetRel);
    const pristine = fs.readFileSync(target, 'utf8');
    fs.writeFileSync(target, removeBootstrap(pristine), 'utf8');
    const broken = runCopy();
    const brokenOut = `${broken.stdout || ''}${broken.stderr || ''}`;
    push(`漏接：删掉副本 ${targetRel} 的接入样板 ⇒ CLI exit≠0 且点名该文件`,
      broken.status !== 0 && brokenOut.includes(targetRel) && brokenOut.includes('漏接'),
      `status=${broken.status} 是否点名=${brokenOut.includes(targetRel)}`);
    fs.writeFileSync(target, pristine, 'utf8');

    const orderRel = 'scripts/verify-order-bad.mjs';
    const orderFile = path.join(copyRoot, orderRel);
    fs.writeFileSync(orderFile, "import fs from 'node:fs';\nconst d = fs.mkdtempSync('x');\ncreateSandbox({ owner: 'dsh-tool-visibility' });\n", 'utf8');
    const order = runCopy();
    const orderOut = `${order.stdout || ''}${order.stderr || ''}`;
    push(`顺序错：副本新增先创建后接沙箱的 ${orderRel} ⇒ CLI exit≠0 且报顺序错并点名`,
      order.status !== 0 && orderOut.includes(orderRel) && orderOut.includes('顺序错'),
      `status=${order.status} 是否点名=${orderOut.includes(orderRel)}`);
    fs.rmSync(orderFile, { force: true });

    const restored = runCopy();
    push('恢复：还原样板并移除坏例后 ⇒ CLI 再次 exit 0', restored.status === 0, `status=${restored.status}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return results;
}

function parseArgs(argv) {
  const options = { root: PLUGIN_ROOT, list: false, selftest: false, noSelftest: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') options.list = true;
    else if (arg === '--selftest') options.selftest = true;
    else if (arg === '--no-selftest') options.noSelftest = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--root') {
      const value = argv[i + 1];
      if (!value) throw new Error('--root requires a directory');
      options.root = path.resolve(value);
      i += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function usage() {
  return [
    'usage: node scripts/check-sandbox-coverage.mjs [--list] [--selftest] [--root <dir>] [--no-selftest]',
    '  default       扫描真仓入口 + 内建内存负例',
    '  --list        另列出每个入口的首个创建点/接入位置',
    '  --selftest    在沙箱临时副本上实跑「漏接/顺序错」CLI 负例，必须 exit≠0 并点名文件',
  ].join('\n');
}

let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(`check-sandbox-coverage: ${error.message}\n${usage()}`);
  process.exit(2);
}
if (options.help) {
  console.log(usage());
  process.exit(0);
}
if (!fs.existsSync(options.root)) {
  console.error(`check-sandbox-coverage: root does not exist: ${options.root}`);
  process.exit(2);
}

let failed = false;
try {
  const scan = scanTree(options.root);
  console.log('check-sandbox-coverage：每个入口必须在首个代码级临时创建点之前接入共享沙箱（注释/字符串/正则不算代码）');
  console.log(`扫描目录：${options.root}`);
  console.log(`扫描文件：${scan.files.length} 个（scripts/** + test/**，排除 vendored 副本 ${VENDORED_PREFIX}/**；另含存在的 docs/prove-q1.mjs）`);
  console.log(`入口（有代码级临时创建点、需先接入共享沙箱）：${scan.entries.length} 个`);
  console.log(`辅助文件（无临时创建点，不要求接沙箱）：${scan.auxiliaries.length} 个`);
  console.log(`显式豁免：${scan.exemptions.length} 个`);
  for (const item of scan.exemptions) console.log(`  · ${item.rel}:${item.line} [${item.type}] —— ${item.reason}`);
  if (options.list) {
    for (const entry of scan.entries) {
      console.log(`  · ${entry.rel}:${entry.firstCreation.line} [${entry.firstCreation.type}] ← createSandbox@${entry.firstSandbox ? entry.firstSandbox.line : '缺失'}`);
    }
    for (const rel of scan.auxiliaries) console.log(`  · （辅助/无创建点）${rel}`);
  }
  console.log(`违规：${scan.violations.length} 个`);
  for (const violation of scan.violations) console.log(`  [不过] ${violation}`);
  if (scan.violations.length > 0) failed = true;

  const pure = runPureSelfTests();
  const purePass = pure.filter((item) => item.ok).length;
  console.log(`内建负例自测（内存变异）：${purePass}/${pure.length} 被正确处理`);
  for (const item of pure) console.log(`  [${item.ok ? '过' : '不过'}] ${item.label}${item.ok ? '' : ` —— ${item.detail}`}`);
  if (purePass !== pure.length) failed = true;

  let diskPass = 0;
  let diskTotal = 0;
  if (options.selftest && !options.noSelftest) {
    const disk = runFilesystemSelfTests(options.root);
    diskTotal = disk.length;
    diskPass = disk.filter((item) => item.ok).length;
    console.log(`磁盘负例自测（临时副本上跑真实 CLI）：${diskPass}/${disk.length} 被正确处理`);
    for (const item of disk) console.log(`  [${item.ok ? '过' : '不过'}] ${item.label}${item.ok ? '' : ` —— ${item.detail}`}`);
    if (diskPass !== disk.length) failed = true;
  }

  console.log('');
  if (failed) {
    console.log(`结论：FAIL —— 扫描 ${scan.files.length} 文件 / 入口 ${scan.entries.length} / 违规 ${scan.violations.length}；内存负例 ${purePass}/${pure.length}${diskTotal ? `；磁盘负例 ${diskPass}/${diskTotal}` : ''}`);
    process.exit(1);
  }
  console.log(`结论：PASS —— 扫描 ${scan.files.length} 文件 / 入口 ${scan.entries.length} / 违规 0 / 豁免 ${scan.exemptions.length} / 辅助 ${scan.auxiliaries.length}；内存负例 ${purePass}/${pure.length}${diskTotal ? `；磁盘负例 ${diskPass}/${diskTotal}` : ''}`);
  process.exit(0);
} catch (error) {
  console.error(`check-sandbox-coverage: ${error && error.stack ? error.stack : error}`);
  process.exit(1);
}
