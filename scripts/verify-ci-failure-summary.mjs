#!/usr/bin/env node
/**
 * scripts/verify-ci-failure-summary.mjs —— 钉死「CI 失败时，失败原文 + 环境指纹进 GitHub 作业摘要」。
 *
 * 这条自检证明什么：
 *   1) 静态：ci.yml 里写摘要是**独立的 `if: always()` 步骤**，跑自检那一步用 tee 把输出落进
 *      checks.log，摘要步骤读的就是这个文件；可执行的代码里没有 PIPESTATUS 那种写法。
 *      （GitHub 的 `shell: bash` 实际执行 `bash --noprofile --norc -eo pipefail {0}`，
 *      `-e` 会在「上一步管道失败」的那一刻就中断同一个 run 块 ⇒ 同一个块里用 PIPESTATUS
 *      写摘要**根本走不到**，摘要从来没生效过。所以必须是两步：先 tee，再 always 写摘要。）
 *   2) 动态：**直接执行 ci.yml 里那段摘要脚本**（从 ci.yml 解析出来跑，不复制一份），
 *      模拟「自检失败 / 自检通过 / 装依赖就红了」三种情形，断言摘要里到底有什么。
 *
 * 为什么动态部分要跑 ci.yml 里的原话：
 *   复制一份到自检里 ⇒ 两边各改各的，钉不住任何东西。这里跑的就是 CI 真正会跑的那段。
 *
 * ★ 动态部分为什么「脚本走 stdin、路径全用相对路径」：
 *   同一台机器上 `bash` 可能指三种东西：Git bash（Windows runner 上的那个）、
 *   MSYS bash、或 WSL bash（bash.exe 在 C:\\Windows\\System32）。WSL bash 看不懂
 *   `C:/Users/...` 这种 Windows 路径（它要 /mnt/c/...），一遇到就「文件不存在」。
 *   所以：① 脚本内容用 `bash -s` 从 stdin 喂进去（不传脚本路径）；
 *   ② 脚本里引用的一切路径都是相对路径（相对子进程的 cwd）；
 *   ③ cwd 由 spawnSync 的 cwd 选项设置（操作系统层面设，两种 bash 都认）。
 *   这样 Windows / Linux / WSL 上跑出来的结果一致。
 *
 * 失败意味着什么：
 *   钉不住 ⇒ 下次有人把摘要改回 PIPESTATUS 写法（或把 tee 删了），CI 红了也没人看得到原文。
 *
 * 用法：node scripts/verify-ci-failure-summary.mjs
 * 退出码：0 = 全部通过；1 = 有断言没兑现。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CI_YML = path.join(ROOT, '.github', 'workflows', 'ci.yml');

// 「## ❌ 自检失败」这个标题（用转义写，免得本文件的编码在不同机器上出岔子）
const SUMMARY_MARKER = '## ' + '\u274c 自检失败';
const CROSS_MARK = '\u274c';
const EARLY_MARKER = '更早一步就红了';

// 环境指纹里必须有的命令（照 ci.yml 的口径抄）
const FINGERPRINT_COMMANDS = [
  'node -v',
  'npm -v',
  'uname -a',
  'pwd',
  'git rev-parse HEAD',
  'git status --short',
  'navigator.language',
  'locale 2>/dev/null || true',
  "ls package-lock.json 2>/dev/null || echo 'no lock'",
];

// 环境指纹在摘要里必须留下的痕迹
const FINGERPRINT_LABELS = [
  'node -v:',
  'npm -v:',
  'uname -a:',
  'pwd:',
  'git rev-parse HEAD:',
  'git status --short:',
  'navigator.language',
  'locale',
  'package-lock.json:',
];

// 假的「自检集合」：输出格式照 .github/scripts/run-ci-checks.sh（FAIL 行 + 缩进原文）
const FAKE_FAIL_CHECKS = String.raw`#!/usr/bin/env bash
set -uo pipefail
echo "PASS  verify-good.mjs"
echo "FAIL  verify-bad.mjs（退出码 1）"
printf '%s\n' '  [FAIL] 断言：设置条目数应为 12，实际 9' | sed 's/^/      /'
echo ""
echo "共 2 条 CI 自检：通过 1，失败 1，跳过（需要宿主） 0"
echo "结论：FAIL"
exit 1
`;

const FAKE_OK_CHECKS = String.raw`#!/usr/bin/env bash
set -uo pipefail
echo "PASS  verify-good.mjs"
echo "PASS  verify-other.mjs"
echo ""
echo "共 2 条 CI 自检：通过 2，失败 0，跳过（需要宿主） 0"
echo "结论：PASS"
exit 0
`;

let passed = 0;
let failed = 0;
// 失败场景真跑出来的摘要（留证用：--print-generated-summary 会把命中的行打出来）
let generatedSummary = '';

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function assert(label, condition, detail) {
  if (condition) {
    passed += 1;
    console.log('  [PASS] ' + label + (detail ? ' —— ' + oneLine(detail) : ''));
  } else {
    failed += 1;
    console.log('  [FAIL] ' + label + (detail ? ' —— ' + oneLine(detail) : ''));
  }
}

/** 删临时目录：Windows 上可能刚被进程占着 ⇒ 删不掉就重试，别让自检因为清理失败而变红。 */
function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    return true;
  } catch {
    return false;
  }
}

/**
 * 把 ci.yml 按 step 切开（**不引第三方 yaml 依赖**，只按行看）。
 * 每个 step 只要四样：name / id / if / run。
 */
function parseSteps(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const steps = [];
  let current = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const nameMatch = line.match(/^\s*-\s+name:\s*(.+?)\s*$/);
    if (nameMatch) {
      current = { name: nameMatch[1], id: null, if: null, run: '', raw: [] };
      steps.push(current);
      continue;
    }
    if (!current) continue;
    current.raw.push(line);

    // run: | / run: > 的块标量：整块吃掉（里面的内容不再当 YAML 关键字看）
    const blockMatch = line.match(/^(\s*)run:\s*[|>]\s*$/);
    if (blockMatch) {
      const baseIndent = blockMatch[1].length;
      const body = [];
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        const l = lines[j];
        if (l.trim() === '') { body.push(''); continue; }
        const indent = l.length - l.trimStart().length;
        if (indent <= baseIndent) break;
        body.push(l);
      }
      const indents = body.filter((l) => l.trim() !== '').map((l) => l.length - l.trimStart().length);
      const minIndent = indents.length ? Math.min(...indents) : 0;
      current.run = body.map((l) => (l.trim() === '' ? '' : l.slice(minIndent))).join('\n');
      current.raw.push(...body);
      i = j - 1;
      continue;
    }

    const inlineRun = line.match(/^\s*run:\s*(.+?)\s*$/);
    if (inlineRun) { current.run = inlineRun[1]; continue; }
    const idMatch = line.match(/^\s+id:\s*(\S+)\s*$/);
    if (idMatch) { current.id = idMatch[1]; continue; }
    const ifMatch = line.match(/^\s+if:\s*(.+?)\s*$/);
    if (ifMatch) { current.if = ifMatch[1]; continue; }
  }
  return steps;
}

/**
 * 按 GitHub 的口径跑一段 bash：`bash --noprofile --norc -eo pipefail`。
 * ★ 必须带 `-e` 和 `pipefail` —— 那正是「老写法（同块里用 PIPESTATUS 写摘要）会失效」的原因。
 * ★ 脚本走 stdin（`bash -s`）、路径全用相对路径：WSL bash 看不懂 Windows 的绝对路径。
 */
function runBash(scriptText, options = {}) {
  // ★ 变量用 export 传（不靠进程环境）：WSL bash 不会把 Windows 的环境变量带进发行版
  //   （只转发 WSLENV 里点名的那些）⇒ 靠环境变量会出现「设了却看不见」。
  const prefix = Object.entries(options.exports || {})
    .map(([k, v]) => 'export ' + k + "='" + String(v).replace(/'/g, "'\\''") + "'")
    .join('\n');
  const body = String(scriptText).replace(/\r\n/g, '\n');
  return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-s'], {
    cwd: options.cwd,
    encoding: 'utf8',
    input: prefix ? prefix + '\n' + body : body,
  });
}

function readIfExists(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

// 留证/人工核对用：把 ci.yml 里「写作业摘要」那一步的 run 块原样打印出来。
//   （只打印，不做任何判定；默认跑法不受影响。）
if (process.argv.includes('--print-summary-step')) {
  const dumpSteps = parseSteps(fs.readFileSync(CI_YML, 'utf8'));
  const dumpStep = dumpSteps.find((s) => s.if && /always\(\)/.test(s.if) && /GITHUB_STEP_SUMMARY/.test(s.run));
  if (!dumpStep) {
    console.error('ci.yml 里没找到摘要步骤');
    process.exit(1);
  }
  console.log(dumpStep.run);
  process.exit(0);
}
console.log('== verify-ci-failure-summary：CI 失败时的公开摘要（失败原文 + 环境指纹）==');

const ciText = fs.readFileSync(CI_YML, 'utf8');
const steps = parseSteps(ciText);

assert('ci.yml 解析得出步骤', steps.length > 0, '共 ' + steps.length + ' 步');

const summaryStep = steps.find((s) => s.if && /always\(\)/.test(s.if) && /GITHUB_STEP_SUMMARY/.test(s.run));
assert('有一个独立的「if: always() 且写 GITHUB_STEP_SUMMARY」的摘要步骤', Boolean(summaryStep),
  summaryStep ? '步骤名：' + summaryStep.name : '没找到这样的步骤');

const checkStep = steps.find((s) => /run-ci-checks\.sh/.test(s.run));
assert('跑自检那一步用 tee 把输出落成 checks.log',
  Boolean(checkStep && /\btee\b/.test(checkStep.run) && /checks\.log/.test(checkStep.run)),
  checkStep ? '步骤名：' + checkStep.name : '没找到跑自检的步骤');

// ★ 只查「会被执行的部分」：各步骤的 run 块 + 去掉注释行后的全文
//   （注释里提到 PIPESTATUS 是解释「为什么不能那么写」，不是写法本身）
const runBlocks = steps.map((s) => s.run).join('\n');
const ciCode = ciText.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
assert('ci.yml 的 run 块里没有 PIPESTATUS 写法（-e 会让那种写法根本走不到）',
  !/PIPESTATUS/.test(runBlocks),
  'run 块共 ' + steps.length + ' 段');
assert('ci.yml 全文（去掉注释行）没有 PIPESTATUS 写法', !/PIPESTATUS/.test(ciCode));

// 步骤不该被复制出重复（同名步骤各只应有一个）
const dupNames = ['装依赖', '构建浏览器半侧产物', '跑自检']
  .map((n) => n + '×' + steps.filter((s) => s.name === n).length)
  .join(' / ');
assert('装依赖 / 构建 / 跑自检各只有一个步骤（没被复制出重复步骤）',
  ['装依赖', '构建浏览器半侧产物', '跑自检'].every((n) => steps.filter((s) => s.name === n).length === 1),
  dupNames);

if (summaryStep) {
  assert('摘要步骤读的是 tee 出来的 checks.log', /checks\.log/.test(summaryStep.run));
  const missing = FINGERPRINT_COMMANDS.filter((m) => !summaryStep.run.includes(m));
  assert('环境指纹命令都写在摘要步骤里（不是只 echo 到日志）', missing.length === 0,
    missing.length ? '缺：' + missing.join('、') : '共 ' + FINGERPRINT_COMMANDS.length + ' 项');
  assert('摘要步骤不 dump 环境变量（没有 printenv / env | / set |）',
    !/(printenv|^\s*env\s*\||^\s*set\s*\|)/m.test(summaryStep.run));
}

// 「装依赖」「构建」「跑自检」三步任一步红，摘要步骤都得能写出话 ⇒ 三步都要有 id 且被引用
const depsStep = steps.find((s) => s.name.includes('装依赖'));
const buildStep = steps.find((s) => s.name.includes('构建'));
const selfStep = steps.find((s) => s.name.includes('跑自检'));
const summaryRaw = summaryStep ? summaryStep.raw.join('\n') : '';
const outcomeRefs = [depsStep, buildStep, selfStep].map((s) => (s && s.id) ? 'steps.' + s.id + '.outcome' : null);
assert('装依赖/构建/跑自检三步都有 id，摘要步骤引用了它们各自的 outcome（三步失败都覆盖）',
  outcomeRefs.every((r) => r && summaryRaw.includes(r)),
  outcomeRefs.map((r) => r || '（该步骤没有 id）').join(' / '));

// ── 动态：跑 ci.yml 里那段摘要脚本（原话，不复制一份）────────────────────────
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ci-summary-'));
const leftovers = [];
try {
  const step1Template = checkStep ? checkStep.run : '';
  // 把 ci.yml 里那个真自检脚本换成假自检（名字保持相对路径，任何 bash 都认）
  const step1Text = step1Template.replace('./.github/scripts/run-ci-checks.sh', 'fake-checks.sh');

  // 场景一：自检失败
  const failDir = path.join(tmpRoot, 'fail-case');
  fs.mkdirSync(failDir);
  fs.writeFileSync(path.join(failDir, 'fake-checks.sh'), FAKE_FAIL_CHECKS, 'utf8');
  const r1 = runBash(step1Text, { cwd: failDir });
  assert('【自检失败】跑自检那一步退出码非 0（tee 没把红吞掉）',
    typeof r1.status === 'number' && r1.status !== 0,
    '退出码 ' + r1.status + (r1.error ? '；' + r1.error.message : '') + (r1.stderr ? '；' + oneLine(r1.stderr) : ''));

  const failSummaryFile = path.join(failDir, 'summary.md');
  const r2 = runBash(summaryStep.run, {
    cwd: failDir,
    exports: {
      // ★ 相对路径：WSL bash / Git bash / Linux bash 都认（都相对各自的 cwd）
      GITHUB_STEP_SUMMARY: 'summary.md',
      DEPS_OUTCOME: 'success',
      BUILD_OUTCOME: 'success',
      CHECKS_OUTCOME: 'failure',
    },
  });
  assert('【自检失败】摘要步骤自己退出码 0（写摘要不该把作业再弄红）', r2.status === 0,
    '退出码 ' + r2.status + (r2.stderr ? '；' + oneLine(r2.stderr) : ''));
  const failSummary = readIfExists(failSummaryFile);
  generatedSummary = failSummary;
  assert('【自检失败】摘要里有「## ❌ 自检失败」', failSummary.includes(SUMMARY_MARKER),
    failSummary ? '摘要 ' + failSummary.length + ' 字节' : '摘要文件没生成');
  assert('【自检失败】摘要里有 FAIL 原文（自检名字 + 断言原文）',
    failSummary.includes('verify-bad.mjs') && failSummary.includes('设置条目数应为 12'),
    failSummary ? '摘要 ' + failSummary.length + ' 字节' : '摘要文件没生成');
  const missingLabels = FINGERPRINT_LABELS.filter((m) => !failSummary.includes(m));
  assert('【自检失败】摘要里有环境指纹（node -v / navigator.language / git status --short / lock 在不在）',
    missingLabels.length === 0,
    missingLabels.length ? '缺：' + missingLabels.join('、') : '共 ' + FINGERPRINT_LABELS.length + ' 项');

  // 场景二：自检通过
  const okDir = path.join(tmpRoot, 'ok-case');
  fs.mkdirSync(okDir);
  fs.writeFileSync(path.join(okDir, 'fake-checks.sh'), FAKE_OK_CHECKS, 'utf8');
  const r3 = runBash(step1Text, { cwd: okDir });
  assert('【自检通过】跑自检那一步退出码 0', r3.status === 0,
    '退出码 ' + r3.status + (r3.error ? '；' + r1.error.message : '') + (r3.stderr ? '；' + oneLine(r3.stderr) : ''));
  const okSummaryFile = path.join(okDir, 'summary.md');
  const r4 = runBash(summaryStep.run, {
    cwd: okDir,
    exports: {
      GITHUB_STEP_SUMMARY: 'summary.md',
      DEPS_OUTCOME: 'success',
      BUILD_OUTCOME: 'success',
      CHECKS_OUTCOME: 'success',
    },
  });
  assert('【自检通过】摘要步骤退出码 0', r4.status === 0,
    '退出码 ' + r4.status + (r4.stderr ? '；' + oneLine(r4.stderr) : ''));
  const okSummary = readIfExists(okSummaryFile);
  assert('【自检通过】摘要里没有红块（没有「❌ 自检失败」）',
    !okSummary.includes(SUMMARY_MARKER) && !okSummary.includes(CROSS_MARK),
    okSummary ? '摘要 ' + okSummary.length + ' 字节' : '摘要文件没生成');
  assert('【自检通过】摘要里没有 FAIL 字样', !/FAIL/.test(okSummary),
    okSummary ? '摘要 ' + okSummary.length + ' 字节' : '摘要文件没生成');

  // 场景三：「装依赖」就红了（checks.log 根本不存在）
  const earlyDir = path.join(tmpRoot, 'early-case');
  fs.mkdirSync(earlyDir);
  const earlyFile = path.join(earlyDir, 'summary.md');
  const r5 = runBash(summaryStep.run, {
    cwd: earlyDir,
    exports: {
      GITHUB_STEP_SUMMARY: 'summary.md',
      DEPS_OUTCOME: 'failure',
      BUILD_OUTCOME: 'skipped',
      CHECKS_OUTCOME: 'skipped',
    },
  });
  assert('【装依赖就红】摘要步骤退出码 0', r5.status === 0,
    '退出码 ' + r5.status + (r5.stderr ? '；' + oneLine(r5.stderr) : ''));
  const earlySummary = readIfExists(earlyFile);
  assert('【装依赖就红】（没有 checks.log）摘要仍写得出「更早一步就红了」的说明',
    earlySummary.includes(EARLY_MARKER),
    earlySummary ? '摘要 ' + earlySummary.length + ' 字节' : '摘要文件没生成');
  assert('【装依赖就红】摘要里带三步各自的结论（failure / skipped）',
    earlySummary.includes('failure') && earlySummary.includes('skipped'),
    earlySummary ? '摘要 ' + earlySummary.length + ' 字节' : '摘要文件没生成');
  const earlyMissing = FINGERPRINT_LABELS.filter((m) => !earlySummary.includes(m));
  assert('【装依赖就红】摘要里仍带环境指纹', earlyMissing.length === 0,
    earlyMissing.length ? '缺：' + earlyMissing.join('、') : '共 ' + FINGERPRINT_LABELS.length + ' 项');
} finally {
  if (!removeDir(tmpRoot)) leftovers.push(tmpRoot);
}
// 仓库里不该留下任何临时产物
const repoJunk = ['checks.log', 'summary.md'].filter((f) => fs.existsSync(path.join(ROOT, f)));
assert('没往仓库里写临时文件', repoJunk.length === 0,
  repoJunk.length ? '仓库里有：' + repoJunk.join('、') : '仓库根干净');
assert('临时文件清理干净（os.tmpdir 下的临时目录已删）', leftovers.length === 0 && !fs.existsSync(tmpRoot),
  leftovers.length ? '删不掉：' + leftovers.join('、') : '已清理');

// 留证用：把「真跑出来的摘要」里命中的行打出来（每行加 [命中] 前缀，
//   这样不会被 run-all-checks.mjs 的 FAIL 行识别误判成失败）
if (process.argv.includes('--print-generated-summary')) {
  console.log('');
  console.log('== 失败场景真跑出来的摘要里，下列行是命中的 ==');
  const marks = ['## \u274c 自检失败', 'FAIL', 'node -v:', 'npm -v:', 'git status --short:',
    'navigator.language', 'package-lock.json:'];
  for (const mark of marks) {
    const hits = generatedSummary.split('\n').filter((l) => l.includes(mark));
    if (hits.length === 0) {
      console.log('  [命中] ' + mark + ' → （摘要里没有这一行）');
      continue;
    }
    for (const line of hits) console.log('  [命中] ' + mark + ' → ' + line.trim());
  }
}

console.log('');
if (failed > 0) {
  console.log('结论：不过 —— ' + failed + ' 条断言没兑现（共 ' + (passed + failed) + ' 条）');
  process.exit(1);
}
console.log('verify-ci-failure-summary：' + passed + ' 条断言全部通过。');
process.exit(0);
