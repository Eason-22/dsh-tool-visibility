#!/usr/bin/env node
/**
 * scripts/verify-ci-failure-summary.mjs —— 钉死「CI 失败时，失败原文 + 环境指纹进 GitHub 作业摘要」。
 *
 * 这条自检证明什么：
 *   1) 静态：ci.yml 里写摘要是**独立的步骤**（if 保证前一步失败时照样跑），跑自检那一步用 tee
 *      把输出落进 checks.log（放仓库外），摘要步骤读的就是这个文件；可执行的代码里没有 PIPESTATUS。
 *      （GitHub 的 `shell: bash` 实际执行 `bash --noprofile --norc -eo pipefail {0}`，
 *      `-e` 会在「上一步管道失败」的那一刻就中断同一个 run 块 ⇒ 同一个块里用 PIPESTATUS
 *      写摘要**根本走不到**，摘要从来没生效过。所以必须是两步：先 tee，再写摘要。）
 *   2) 口径一致：ci.yml 里捞失败行用的 awk，与 .github/scripts/run-ci-checks.sh 里的
 *      FAIL_LINE_RE **逐行比对**同一批样例行，命中必须一样（[FAIL] 与行首 FAIL 两种写法都覆盖）。
 *      ⇒ run-ci-checks.sh 改了失败行写法而 ci.yml 没跟着改时，这条自检会红（而不是悄悄捞不到）。
 *   3) 动态：**直接执行 ci.yml 里那段摘要脚本**（从 ci.yml 解析出来跑，不复制一份），
 *      模拟「自检失败 / 自检失败但捞不到 FAIL 行 / 自检通过 / 装依赖就红了」四种情形，
 *      断言摘要里到底有什么。
 *
 * 为什么动态部分要跑 ci.yml 里的原话：
 *   复制一份到自检里 ⇒ 两边各改各的，钉不住任何东西。这里跑的就是 CI 真正会跑的那段。
 *
 * ★ 动态部分为什么「脚本走 stdin、路径全用相对路径、变量用 export 传」：
 *   同一台机器上 `bash` 可能指三种东西：Git bash（Windows runner 上的那个）、
 *   MSYS bash、或 WSL bash（bash.exe 在 C:\\Windows\\System32）。WSL bash 看不懂
 *   `C:/Users/...` 这种 Windows 路径（它要 /mnt/c/...），也不转发 Windows 的环境变量
 *   （只转发 WSLENV 里点名的那些）。所以：① 脚本内容用 `bash -s` 从 stdin 喂进去；
 *   ② 脚本里引用的一切路径都是相对路径（相对子进程的 cwd）；
 *   ③ cwd 由 spawnSync 的 cwd 选项设置（操作系统层面设，各种 bash 都认）；
 *   ④ 要传给脚本的变量用 export 写在脚本开头（不靠进程环境）。
 *   这样 Windows / Linux / WSL 上跑出来的结果一致。
 *
 * ★ 已知限制（都是「坏了会红」的方向，写在这里免得下次误判）：
 *   1) 手写的 YAML 行解析只认 `run: |` / `run: >`；写成 `run: |-` / `run: >-` 整块解析不出来
 *      ⇒ 摘要步骤找不到 ⇒ 自检立刻红（方向对：配置坏了就该红）。
 *   2) 步骤边界按 `- name:` 行切；任何嵌套列表里出现 `- name:` 都会被当成新步骤。
 *   3) `if:` / `id:` 的正则要求行首有缩进（顶格写认不出来）。
 *   4) 动态部分需要 bash（Git Bash / MSYS / WSL 任一）；没有就只跑静态断言并打印提示（不红）。
 *
 * 失败意味着什么：
 *   钉不住 ⇒ 下次有人把摘要改回 PIPESTATUS 写法（或把 tee 删了、或把失败行口径改了一边），
 *   CI 红了也没人看得到原文。
 *
 * 用法：node scripts/verify-ci-failure-summary.mjs
 * 退出码：0 = 全部通过；1 = 有断言没兑现。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-ci-failure-summary.mjs' });


const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CI_YML = path.join(ROOT, '.github', 'workflows', 'ci.yml');
const RUN_CI_CHECKS = path.join(ROOT, '.github', 'scripts', 'run-ci-checks.sh');

// 「## ❌ 自检失败」这个标题（用转义写，免得本文件的编码在不同机器上出岔子）
const SUMMARY_MARKER = '## ' + '\u274c 自检失败';
const CROSS_MARK = '\u274c';
const EARLY_MARKER = '更早一步就红了';
const NO_FAIL_HINT = '没从 checks.log 里匹配到 FAIL 行';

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
const FAKE_FAIL_CHECKS = [
  '#!/usr/bin/env bash',
  'set -uo pipefail',
  'echo "PASS  verify-good.mjs"',
  'echo "FAIL  verify-bad.mjs（退出码 1）"',
  "printf '%s\\n' '  [FAIL] 断言：设置条目数应为 12，实际 9' | sed 's/^/      /'",
  'echo ""',
  'echo "共 2 条 CI 自检：通过 1，失败 1，跳过（需要宿主） 0"',
  'echo "结论：FAIL"',
  'exit 1',
  '',
].join('\n');

// 「红了但一条 FAIL 行都没留下」（自检脚本崩了 / tee 没写成文件）—— F1 那条路径
const FAKE_NO_FAIL_CHECKS = [
  '#!/usr/bin/env bash',
  'set -uo pipefail',
  'echo "PASS  verify-good.mjs"',
  'echo "（自检脚本自己崩了，一条 FAIL 行都没留下）"',
  'exit 1',
  '',
].join('\n');

const FAKE_OK_CHECKS = [
  '#!/usr/bin/env bash',
  'set -uo pipefail',
  'echo "PASS  verify-good.mjs"',
  'echo "PASS  verify-other.mjs"',
  'echo ""',
  'echo "共 2 条 CI 自检：通过 2，失败 0，跳过（需要宿主） 0"',
  'echo "结论：PASS"',
  'exit 0',
  '',
].join('\n');

// 口径比对用的样例行：两种失败行写法都要覆盖，再加几行**不该**命中的
const PARITY_SAMPLES = [
  'FAIL  verify-bad.mjs（退出码 1）',
  '  [FAIL] 断言：目录里的文件数应为 3，实际 5',
  '      [FAIL] 更深缩进的 [FAIL] 写法',
  'FAIL',
  'PASS  verify-good.mjs',
  '  [OK] 这行不是失败行',
  '结论：FAIL',
  'FAILURE 这一行不该算失败行',
];

// 逐行比对用的 bash 脚本（grep -E 的口径 vs ci.yml 里的 awk 程序）
const PARITY_SCRIPT = [
  '#!/usr/bin/env bash',
  'set -uo pipefail',
  'pattern="$FAIL_PATTERN"',
  'prog="$PROG_FILE"',
  'samples="$SAMPLES_FILE"',
  'work="$WORK_DIR"',
  'mismatch=0',
  'total=0',
  'hit=0',
  'while IFS= read -r line || [ -n "$line" ]; do',
  '  total=$((total + 1))',
  "  printf '%s\\n' \"$line\" > \"$work/one.txt\"",
  '  g=$(grep -cE "$pattern" "$work/one.txt" || true)',
  "  a=$(awk -f \"$prog\" \"$work/one.txt\" 2>/dev/null | wc -l | tr -d ' ' || true)",
  '  g=${g:-0}',
  '  a=${a:-0}',
  '  if [ "$g" -gt 0 ]; then',
  '    hit=$((hit + 1))',
  '  fi',
  '  if [ "$g" != "$a" ]; then',
  '    mismatch=$((mismatch + 1))',
  "    printf 'MISMATCH\\t%s\\tgrep=%s\\tawk=%s\\n' \"$line\" \"$g\" \"$a\"",
  '  else',
  "    printf 'SAME\\t%s\\t%s\\n' \"$line\" \"$g\"",
  '  fi',
  'done < "$samples"',
  "printf 'TOTAL=%s MISMATCH=%s HIT=%s\\n' \"$total\" \"$mismatch\" \"$hit\"",
  '',
].join('\n');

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

/** 进程起不来的原因（没有 bash 时最常见）—— 断言详情里要带上它。 */
function errOf(result) {
  return result && result.error ? result.error.message : '';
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
 * 把 ci.yml 按 step 切开（**不引第三方 yaml 依赖**，只按行看；已知限制见文件头）。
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
 * ★ 脚本走 stdin（`bash -s`）、路径全用相对路径、变量用 export 传（见文件头的说明）。
 */
function runBash(scriptText, options = {}) {
  const prefix = Object.entries(options.exports || {})
    .map(([k, v]) => 'export ' + k + "='" + String(v).replace(/'/g, "'\\''") + "'")
    .join('\n');
  const body = String(scriptText).replace(/\r\n/g, '\n');
  return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-s'], {
          windowsHide: true,cwd: options.cwd,
    encoding: 'utf8',
    input: prefix ? prefix + '\n' + body : body,
  });
}

function readIfExists(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

console.log('== verify-ci-failure-summary：CI 失败时的公开摘要（失败原文 + 环境指纹）==');

const ciText = fs.readFileSync(CI_YML, 'utf8');
const steps = parseSteps(ciText);

assert('ci.yml 解析得出步骤', steps.length > 0, '共 ' + steps.length + ' 步');

const summaryStep = steps.find((s) => s.if && /GITHUB_STEP_SUMMARY/.test(s.run));
assert('有一个独立写 GITHUB_STEP_SUMMARY 的摘要步骤', Boolean(summaryStep),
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
  // F1：失败分支里 fail_lines 为空时也必须写一句提示，不许留空块
  assert('失败分支里「捞不到 FAIL 行」时写的是提示而不是空代码块',
    summaryStep.run.includes(NO_FAIL_HINT) && /if \[ -n "\$fail_lines" \]; then/.test(summaryStep.run),
    '提示文案：' + NO_FAIL_HINT);
  // F3：两个块从同一个字节预算里扣（先给指纹留 8 KiB），不是各扣 1 MiB
  const headArgs = [...summaryStep.run.matchAll(/head -c "([^"]*)"/g)].map((m) => m[1]);
  assert('摘要是**总预算** ≤ 1 MiB（两个块共用一个计数器，指纹块先留 8 KiB）',
    /FP_RESERVE/.test(summaryStep.run) && headArgs.length > 0 && headArgs.every((a) => a !== '$LIMIT'),
    'head -c 的参数：' + (headArgs.join(' / ') || '（没有）'));
  // F4：作业被取消时不跑（步骤失败时照样跑）
  const ifValue = summaryStep.if ?? '';
  assert('摘要步骤用 `!cancelled()`（前一步失败时照样跑、作业被取消时不跑）',
    /!\s*cancelled\(\)/.test(ifValue),
    'if = ' + ifValue);
}

// F5：checks.log 放仓库外（GitHub 上 $RUNNER_TEMP 在工作区之外）
assert('跑自检那一步把 checks.log 放仓库外（$RUNNER_TEMP / $TMPDIR / /tmp）',
  Boolean(checkStep && /RUNNER_TEMP/.test(checkStep.run)),
  checkStep ? oneLine(checkStep.run.split('\n')[0]) : '（没找到跑自检的步骤）');
assert('摘要步骤与上一步用同一处算法找 checks.log（都看 $RUNNER_TEMP）',
  Boolean(summaryStep && /RUNNER_TEMP/.test(summaryStep.run)));

// 「装依赖」「构建」「跑自检」三步任一步红，摘要步骤都得能写出话 ⇒ 三步都要有 id 且被引用
const depsStep = steps.find((s) => s.name.includes('装依赖'));
const buildStep = steps.find((s) => s.name.includes('构建'));
const selfStep = steps.find((s) => s.name.includes('跑自检'));
const summaryRaw = summaryStep ? summaryStep.raw.join('\n') : '';
const outcomeRefs = [depsStep, buildStep, selfStep].map((s) => (s && s.id) ? 'steps.' + s.id + '.outcome' : null);
assert('装依赖/构建/跑自检三步都有 id，摘要步骤引用了它们各自的 outcome（三步失败都覆盖）',
  outcomeRefs.every((r) => r && summaryRaw.includes(r)),
  outcomeRefs.map((r) => r || '（该步骤没有 id）').join(' / '));

// 留证用：把 ci.yml 里「写作业摘要」那一步的 run 块原样打印出来
if (process.argv.includes('--print-summary-step')) {
  const dumpSteps = parseSteps(fs.readFileSync(CI_YML, 'utf8'));
  const dumpStep = dumpSteps.find((s) => s.if && /GITHUB_STEP_SUMMARY/.test(s.run));
  if (!dumpStep) {
    console.error('ci.yml 里没找到摘要步骤');
    process.exit(1);
  }
  console.log(dumpStep.run);
  process.exit(0);
}

// ── 动态部分需要 bash ────────────────────────────────────────────────────────
const bashProbe = spawnSync('bash', ['--noprofile', '--norc', '-c', 'exit 0'], { windowsHide: true, encoding: 'utf8' });
const bashAvailable = !bashProbe.error && bashProbe.status === 0;
if (!bashAvailable) {
  console.log('  [INFO] 本自检需要 bash（Git Bash / MSYS / WSL 任一）—— 本机没找到，跳过动态部分（静态断言已跑完）。');
  console.log('         ' + oneLine(errOf(bashProbe) || 'bash 探测失败（退出码 ' + bashProbe.status + '）'));
}

// ── 动态：跑 ci.yml 里那段摘要脚本（原话，不复制一份）────────────────────────
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ci-summary-'));
const leftovers = [];
try {
  if (bashAvailable) {
    const step1Template = checkStep ? checkStep.run : '';
    // 把 ci.yml 里那个真自检脚本换成假自检（名字保持相对路径，各种 bash 都认）
    const step1Text = step1Template.replace('./.github/scripts/run-ci-checks.sh', 'fake-checks.sh');

    // ── 口径一致：ci.yml 的 awk vs run-ci-checks.sh 的 FAIL_LINE_RE（F2）──────
    const checksScript = readIfExists(RUN_CI_CHECKS);
    const reMatch = checksScript.match(/FAIL_LINE_RE='([^']*)'/);
    const awkMatch = summaryStep ? summaryStep.run.match(/awk '([\s\S]*?)'/) : null;
    assert('能从 .github/scripts/run-ci-checks.sh 读出 FAIL_LINE_RE', Boolean(reMatch),
      reMatch ? reMatch[1] : '没读到 FAIL_LINE_RE');
    assert('能从 ci.yml 的摘要步骤里取出捞失败行的 awk 程序', Boolean(awkMatch));
    if (reMatch && awkMatch) {
      const workDir = path.join(tmpRoot, 'parity');
      fs.mkdirSync(workDir);
      fs.writeFileSync(path.join(workDir, 'prog.awk'), awkMatch[1], 'utf8');
      fs.writeFileSync(path.join(workDir, 'samples.txt'), PARITY_SAMPLES.join('\n') + '\n', 'utf8');
      fs.writeFileSync(path.join(workDir, 'parity.sh'), PARITY_SCRIPT, 'utf8');
      const parity = runBash('bash parity.sh', {
        cwd: workDir,
        exports: {
          FAIL_PATTERN: reMatch[1],
          PROG_FILE: 'prog.awk',
          SAMPLES_FILE: 'samples.txt',
          WORK_DIR: '.',
        },
      });
      const parityOut = parity.stdout || '';
      const total = (parityOut.match(/TOTAL=(\d+)/) || [])[1];
      const mismatch = (parityOut.match(/MISMATCH=(\d+)/) || [])[1];
      const hit = (parityOut.match(/HIT=(\d+)/) || [])[1];
      const sameLines = parityOut.split('\n').filter((l) => l.startsWith('SAME\t'));
      const matched = sameLines.filter((l) => l.endsWith('\t1')).map((l) => l.split('\t')[1]);
      const hasBracketFail = matched.some((l) => l.includes('[FAIL]'));
      const hasLineStartFail = matched.some((l) => /^FAIL\b/.test(l));
      assert('ci.yml 的 awk 与 run-ci-checks.sh 的 FAIL_LINE_RE 逐行命中一致',
        mismatch === '0' && total === String(PARITY_SAMPLES.length),
        '比对 ' + total + ' 行，不一致 ' + mismatch + ' 行' + (errOf(parity) ? '；' + errOf(parity) : ''));
      assert('两种失败行写法都被覆盖（[FAIL] 与行首 FAIL 都命中，且只有一边命中）',
        hasBracketFail && hasLineStartFail && Number(hit) >= 2,
        '命中 ' + hit + ' 行：' + matched.map((l) => l.trim()).join(' | '));
    }

    // ── 场景一：自检失败（有 FAIL 行）────────────────────────────────────────
    const failDir = path.join(tmpRoot, 'fail-case');
    fs.mkdirSync(path.join(failDir, 'runner-tmp'), { recursive: true });
    fs.writeFileSync(path.join(failDir, 'fake-checks.sh'), FAKE_FAIL_CHECKS, 'utf8');
    const r1 = runBash(step1Text, { cwd: failDir, exports: { RUNNER_TEMP: 'runner-tmp' } });
    assert('【自检失败】跑自检那一步退出码非 0（tee 没把红吞掉）',
      typeof r1.status === 'number' && r1.status !== 0,
      '退出码 ' + r1.status + (errOf(r1) ? '；' + errOf(r1) : '') + (r1.stderr ? '；' + oneLine(r1.stderr) : ''));

    const failSummaryFile = path.join(failDir, 'summary.md');
    const r2 = runBash(summaryStep.run, {
      cwd: failDir,
      exports: {
        GITHUB_STEP_SUMMARY: 'summary.md',
        RUNNER_TEMP: 'runner-tmp',
        DEPS_OUTCOME: 'success',
        BUILD_OUTCOME: 'success',
        CHECKS_OUTCOME: 'failure',
      },
    });
    assert('【自检失败】摘要步骤自己退出码 0（写摘要不该把作业再弄红）', r2.status === 0,
      '退出码 ' + r2.status + (errOf(r2) ? '；' + errOf(r2) : '') + (r2.stderr ? '；' + oneLine(r2.stderr) : ''));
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

    // ── 场景二：红了但一条 FAIL 行都没留下（F1 那条路径）─────────────────────
    const emptyDir = path.join(tmpRoot, 'no-fail-lines-case');
    fs.mkdirSync(path.join(emptyDir, 'runner-tmp'), { recursive: true });
    fs.writeFileSync(path.join(emptyDir, 'fake-checks.sh'), FAKE_NO_FAIL_CHECKS, 'utf8');
    const rEmpty1 = runBash(step1Text, { cwd: emptyDir, exports: { RUNNER_TEMP: 'runner-tmp' } });
    assert('【捞不到 FAIL 行】跑自检那一步退出码非 0',
      typeof rEmpty1.status === 'number' && rEmpty1.status !== 0,
      '退出码 ' + rEmpty1.status + (errOf(rEmpty1) ? '；' + errOf(rEmpty1) : ''));
    const emptySummaryFile = path.join(emptyDir, 'summary.md');
    const rEmpty2 = runBash(summaryStep.run, {
      cwd: emptyDir,
      exports: {
        GITHUB_STEP_SUMMARY: 'summary.md',
        RUNNER_TEMP: 'runner-tmp',
        DEPS_OUTCOME: 'success',
        BUILD_OUTCOME: 'success',
        CHECKS_OUTCOME: 'failure',
      },
    });
    assert('【捞不到 FAIL 行】摘要步骤自己退出码 0', rEmpty2.status === 0,
      '退出码 ' + rEmpty2.status + (errOf(rEmpty2) ? '；' + errOf(rEmpty2) : '') + (rEmpty2.stderr ? '；' + oneLine(rEmpty2.stderr) : ''));
    const emptySummary = readIfExists(emptySummaryFile);
    assert('【捞不到 FAIL 行】摘要里有提示，不留空代码块',
      emptySummary.includes(NO_FAIL_HINT) && !/```text\s*```/.test(emptySummary),
      emptySummary ? oneLine(emptySummary.split('\n').find((l) => l.includes(NO_FAIL_HINT)) || '') : '摘要文件没生成');

    // ── 场景三：自检通过 ────────────────────────────────────────────────────
    const okDir = path.join(tmpRoot, 'ok-case');
    fs.mkdirSync(path.join(okDir, 'runner-tmp'), { recursive: true });
    fs.writeFileSync(path.join(okDir, 'fake-checks.sh'), FAKE_OK_CHECKS, 'utf8');
    const r3 = runBash(step1Text, { cwd: okDir, exports: { RUNNER_TEMP: 'runner-tmp' } });
    assert('【自检通过】跑自检那一步退出码 0', r3.status === 0,
      '退出码 ' + r3.status + (errOf(r3) ? '；' + errOf(r3) : '') + (r3.stderr ? '；' + oneLine(r3.stderr) : ''));
    const okSummaryFile = path.join(okDir, 'summary.md');
    const r4 = runBash(summaryStep.run, {
      cwd: okDir,
      exports: {
        GITHUB_STEP_SUMMARY: 'summary.md',
        RUNNER_TEMP: 'runner-tmp',
        DEPS_OUTCOME: 'success',
        BUILD_OUTCOME: 'success',
        CHECKS_OUTCOME: 'success',
      },
    });
    assert('【自检通过】摘要步骤退出码 0', r4.status === 0,
      '退出码 ' + r4.status + (errOf(r4) ? '；' + errOf(r4) : '') + (r4.stderr ? '；' + oneLine(r4.stderr) : ''));
    const okSummary = readIfExists(okSummaryFile);
    assert('【自检通过】摘要里没有红块（没有「❌ 自检失败」）',
      !okSummary.includes(SUMMARY_MARKER) && !okSummary.includes(CROSS_MARK),
      okSummary ? '摘要 ' + okSummary.length + ' 字节' : '摘要文件没生成');
    assert('【自检通过】摘要里没有 FAIL 字样', !/FAIL/.test(okSummary),
      okSummary ? '摘要 ' + okSummary.length + ' 字节' : '摘要文件没生成');

    // ── 场景四：「装依赖」就红了（checks.log 根本不存在）────────────────────
    const earlyDir = path.join(tmpRoot, 'early-case');
    fs.mkdirSync(earlyDir);
    const earlyFile = path.join(earlyDir, 'summary.md');
    const r5 = runBash(summaryStep.run, {
      cwd: earlyDir,
      exports: {
        GITHUB_STEP_SUMMARY: 'summary.md',
        // 指向一个不存在的目录 ⇒ ci.yml 退回 $PWD ⇒ 本场景里没有 checks.log
        RUNNER_TEMP: 'no-such-dir',
        DEPS_OUTCOME: 'failure',
        BUILD_OUTCOME: 'skipped',
        CHECKS_OUTCOME: 'skipped',
      },
    });
    assert('【装依赖就红】摘要步骤退出码 0', r5.status === 0,
      '退出码 ' + r5.status + (errOf(r5) ? '；' + errOf(r5) : '') + (r5.stderr ? '；' + oneLine(r5.stderr) : ''));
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

    // ── 场景五：失败原文特别长 ⇒ 摘要总量仍 ≤ 1 MiB，且指纹没被挤掉（F3）─────
    const bigDir = path.join(tmpRoot, 'big-log-case');
    fs.mkdirSync(path.join(bigDir, 'runner-tmp'), { recursive: true });
    const bigLines = [];
    for (let i = 0; i < 30000; i += 1) bigLines.push('FAIL  verify-big-' + i + '.mjs（退出码 1）');
    fs.writeFileSync(path.join(bigDir, 'runner-tmp', 'checks.log'), bigLines.join('\n') + '\n', 'utf8');
    const bigSummaryFile = path.join(bigDir, 'summary.md');
    const rBig = runBash(summaryStep.run, {
      cwd: bigDir,
      exports: {
        GITHUB_STEP_SUMMARY: 'summary.md',
        RUNNER_TEMP: 'runner-tmp',
        DEPS_OUTCOME: 'success',
        BUILD_OUTCOME: 'success',
        CHECKS_OUTCOME: 'failure',
      },
    });
    assert('【失败原文超长】摘要步骤退出码 0', rBig.status === 0,
      '退出码 ' + rBig.status + (errOf(rBig) ? '；' + errOf(rBig) : ''));
    const bigBytes = fs.existsSync(bigSummaryFile) ? fs.statSync(bigSummaryFile).size : -1;
    const bigText = readIfExists(bigSummaryFile);
    assert('【失败原文超长】摘要总量 ≤ 1 MiB（两个块共用一个预算，不会各扣 1 MiB）',
      bigBytes > 0 && bigBytes <= 1024 * 1024,
      '摘要 ' + bigBytes + ' 字节（上限 ' + (1024 * 1024) + '）');
    assert('【失败原文超长】环境指纹仍完整（没被失败原文挤掉）',
      FINGERPRINT_LABELS.every((m) => bigText.includes(m)),
      '指纹项齐全：' + FINGERPRINT_LABELS.length + ' 项');
  }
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
  const marks = ['## ' + '\u274c 自检失败', 'FAIL', 'node -v:', 'npm -v:', 'git status --short:',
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
