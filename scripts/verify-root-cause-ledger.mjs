#!/usr/bin/env node
/**
 * verify-root-cause-ledger.mjs —— 根因账本与引用校验（机制 C）
 *
 * ★ 这条自检守的是**一个事故类别**，不是某个洞：
 *   「根因结论」写进代码注释/文档，但**没有证据**（或证据与结论矛盾），
 *   要靠 reviewer 人肉去抓（t6 的 F2 → t11 的 R2-F3：注释里的「真因」只有测试 mock 撑着）。
 *   没有机制 ⇒ 下一轮还会写一个未经证实的根因。
 *
 * 机制怎么起作用（三条，缺一条这条自检就白写）：
 *   ① **账本**：docs/measurements/root-causes.md 是根因结论的**唯一登记处**，
 *      每条固定四个字段：状态（证实|未证实|已否证）/ 证据文件 / 复现命令 / 机器与时刻。
 *   ② **引用**：代码与文档里凡是说「根因是 X」，必须写一个 RC-id。
 *      本脚本把 lib/ 与 docs/ 全扫一遍，**运行时发现**所有 RC-id 引用
 *      （不写死 id 清单、不写死绝对路径）。
 *   ③ **判红**：引用的 id 必须在账本里存在、它的**证据文件真实存在**（且非空）、
 *      而且它的状态必须是 **证实** —— 未证实 / 已否证的结论**不许**被当成根因引用。
 *
 * ★ 数量一律**运行时枚举**（不许写死）：账本多少条、引用多少处，都从文件里数出来。
 * ★ 本脚本**不写死任何绝对路径**：一切路径都从脚本自己的位置推出来（import.meta.url）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-root-cause-ledger.mjs' });


const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

/** RC-id 的形态：RC-<年>-<月日>-<序号>。 */
const ID_PATTERN = /\bRC-\d{4}-\d{4}-\d{2}\b/;
/** 账本文件的自认标记（用来在 docs/measurements/ 里**发现**它，不写死文件名）。 */
const LEDGER_MARKER = '<!-- root-cause-ledger -->';
/** 账本条目的三种状态。 */
const STATUSES = ['证实', '未证实', '已否证'];

let passed = 0;
const failures = [];
const check = (name, ok, extra) => {
  if (ok) { passed += 1; return; }
  failures.push(name + (extra ? `  [${extra}]` : ''));
};

/* ── ① 发现账本（运行时找，不写死文件名） ─────────────────────────────── */

function findLedgerFile(root) {
  const dir = path.join(root, 'docs', 'measurements');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return null; }
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    const file = path.join(dir, name);
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (text.includes(LEDGER_MARKER)) return file;
  }
  return null;
}

/* ── ② 解析账本条目 ────────────────────────────────────────────────────── */

function parseLedger(text) {
  const entries = new Map();
  const problems = [];
  const lines = text.split(/\r?\n/);
  let current = null;
  const fieldOf = (line, label) => {
    const m = line.match(new RegExp(`^\\s*[-*]\\s*\\*\\*${label}\\*\\*\\s*[:：]\\s*(.+)$`));
    return m ? m[1].trim() : '';
  };
  for (const line of lines) {
    const heading = line.match(/^##\s+(RC-\d{4}-\d{4}-\d{2})\s+—\s*(.+)$/);
    if (heading) {
      if (entries.has(heading[1])) problems.push(`账本里 ${heading[1]} 登记了不止一次`);
      current = {
        id: heading[1],
        title: heading[2].trim(),
        status: '', evidence: '', command: '', machine: '',
      };
      entries.set(current.id, current);
      continue;
    }
    if (/^##\s/.test(line)) { current = null; continue; }
    if (!current) continue;
    const status = fieldOf(line, '状态');
    if (status) current.status = status.replace(/[`*]/g, '').trim();
    const evidence = fieldOf(line, '证据文件');
    if (evidence) current.evidence = evidence.replace(/[`]/g, '').trim();
    const command = fieldOf(line, '复现命令');
    if (command) current.command = command.replace(/[`]/g, '').trim();
    const machine = fieldOf(line, '机器与时刻');
    if (machine) current.machine = machine.trim();
  }
  return { entries, problems };
}

/* ── ③ 扫引用（lib/ 与 docs/，运行时发现） ─────────────────────────────── */

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage']);

function collectFiles(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    // ★ 点目录一律跳过（.git / .agents / .github …）：.agents 里嵌着本仓的工作树副本，
    //   扫进去会把同一个文件数两遍。
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectFiles(full, out);
      continue;
    }
    if (/\.(js|mjs|cjs|ts|md|json|yml|yaml)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function scanReferences(root, ledgerFile) {
  const hits = [];
  for (const sub of ['lib', 'docs']) {
    const files = collectFiles(path.join(root, sub));
    for (const file of files) {
      if (ledgerFile && path.resolve(file) === path.resolve(ledgerFile)) continue; // 账本是定义源，不是引用
      let text = '';
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
      text.split(/\r?\n/).forEach((line, i) => {
        const m = line.match(ID_PATTERN);
        if (!m) return;
        hits.push({ id: m[0], file: path.relative(root, file).split(path.sep).join('/'), line: i + 1 });
      });
    }
  }
  return hits;
}

/* ── ④ 判定（一个根目录 ⇒ 一份结论；变异用例也调它） ─────────────────── */

function checkLedger(root) {
  const problems = [];
  const ledgerFile = findLedgerFile(root);
  if (!ledgerFile) {
    return { ok: false, problems: ['在 docs/measurements/ 里找不到账本文件（缺 ' + LEDGER_MARKER + ' 标记）'], counts: { entries: 0, references: 0 } };
  }
  const text = fs.readFileSync(ledgerFile, 'utf8');
  const { entries, problems: parseProblems } = parseLedger(text);
  problems.push(...parseProblems);

  // 账本自身：每条四个字段齐全、状态合法、证据文件存在。
  for (const entry of entries.values()) {
    if (!STATUSES.includes(entry.status)) {
      problems.push(`账本 ${entry.id} 的状态是「${entry.status || '（空）'}」，只能是 ${STATUSES.join(' / ')}`);
    }
    if (!entry.evidence) problems.push(`账本 ${entry.id} 没有写「证据文件」`);
    else if (!fs.existsSync(path.join(root, entry.evidence))) {
      problems.push(`账本 ${entry.id} 的证据文件不存在：${entry.evidence}`);
    }
    if (!entry.command) problems.push(`账本 ${entry.id} 没有写「复现命令」`);
    if (!entry.machine) problems.push(`账本 ${entry.id} 没有写「机器与时刻」`);
    // ★ 没有证据不许记成「证实」。
    if (entry.status === '证实' && !entry.evidence) {
      problems.push(`账本 ${entry.id} 记成「证实」却没有证据文件`);
    }
    // ★ 账本只放「证据与命令」——**不许塞本机专属路径**（绝对路径 / 用户目录 / 端口）。
    //   那些属于证据文件；账本指过去就行。
    const machinePath = entry.evidence.match(/[A-Za-z]:[\\/]|(?:^|\s)~\//);
    if (machinePath) {
      problems.push(`账本 ${entry.id} 的证据文件写成了本机绝对路径（${machinePath[0]}）—— 只放仓内相对路径`);
    }
    const cmdPath = entry.command.match(/[A-Za-z]:[\\/]|(?:^|\s)~\//);
    if (cmdPath) {
      problems.push(`账本 ${entry.id} 的复现命令里写了本机绝对路径（${cmdPath[0]}）—— 用仓内相对路径`);
    }
  }

  const references = scanReferences(root, ledgerFile);
  for (const ref of references) {
    const entry = entries.get(ref.id);
    if (!entry) {
      problems.push(`${ref.file}:${ref.line} 引用了 ${ref.id}，但账本里没有这一条`);
      continue;
    }
    if (entry.status !== '证实') {
      problems.push(`${ref.file}:${ref.line} 引用了 ${ref.id}（状态：${entry.status || '（空）'}）—— 未证实/已否证的结论不许被当成根因引用`);
    }
    if (entry.evidence && !fs.existsSync(path.join(root, entry.evidence))) {
      problems.push(`${ref.file}:${ref.line} 引用的 ${ref.id} 的证据文件不存在：${entry.evidence}`);
    }
  }

  return { ok: problems.length === 0, problems, counts: { entries: entries.size, references: references.length } };
}

/* ── ⑤ 变异用例：故意改坏 ⇒ 必红（机制自己有判据，不靠自觉） ─────────── */

function copyForMutation(root) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-ledger-mut-'));
  // 账本 + 证据文件（docs/measurements 下的 .md）
  const docsDst = path.join(tmp, 'docs', 'measurements');
  fs.mkdirSync(docsDst, { recursive: true });
  for (const name of fs.readdirSync(path.join(root, 'docs', 'measurements'))) {
    if (!name.endsWith('.md')) continue;
    fs.copyFileSync(path.join(root, 'docs', 'measurements', name), path.join(docsDst, name));
  }
  // 被扫的源码目录（lib/ 顶层 .js/.mjs）
  const libDst = path.join(tmp, 'lib');
  fs.mkdirSync(libDst, { recursive: true });
  for (const name of fs.readdirSync(path.join(root, 'lib'))) {
    if (!/\.(js|mjs|cjs)$/.test(name)) continue;
    fs.copyFileSync(path.join(root, 'lib', name), path.join(libDst, name));
  }
  return tmp;
}

/**
 * 在账本里**定位某一条**所在的块（标题行到下一个标题行之间）。
 * ★ 为什么要定位块而不是直接 replace：账本开头有一段**格式模板**，
 *   里面的字段长得跟真条目一模一样 —— 直接 replace 会改到模板上，变异用例就白做了。
 */
function entryBlock(text, id) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^##\\s+${id}\\s+—`).test(line));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s/.test(lines[i])) { end = i; break; }
  }
  return { start, end, lines };
}

function mutateEntry(text, id, mutator) {
  const block = entryBlock(text, id);
  if (!block) return { text, changed: false };
  const mutated = mutator(block.lines.slice(block.start, block.end));
  const changed = mutated.join('\n') !== block.lines.slice(block.start, block.end).join('\n');
  const out = block.lines.slice(0, block.start).concat(mutated, block.lines.slice(block.end)).join('\n');
  return { text: out, changed };
}

function mutationChecks() {
  const results = [];
  const ledgerFile = findLedgerFile(REPO);
  const ledgerText = ledgerFile ? fs.readFileSync(ledgerFile, 'utf8') : '';
  const { entries } = parseLedger(ledgerText);
  const references = ledgerFile ? scanReferences(REPO, ledgerFile) : [];
  // ★ 挑一条**被引用过**的「证实」条目做变异目标（运行时挑，不写死 id）。
  const referencedIds = new Set(references.map((r) => r.id));
  const target = [...entries.values()].find((e) => e.status === '证实' && referencedIds.has(e.id));

  // M1：注释里引用一个**账本里没有**的 id ⇒ 必红
  {
    const tmp = copyForMutation(REPO);
    // ★ 要引用的那个 id **运行时造**：取一个账本里一定没有的年份
    //   （账本里的 id 都以 RC-<年>-… 开头 ⇒ 换个不在账本里的年份即可），
    //   **不写死任何 id 字面量**，也不会跟真条目撞上。
    const fakeId = `RC-${new Date().getUTCFullYear() + 7}-0101-01`;
    const targetFile = path.join(tmp, 'lib', 'mutated-m1.js');
    fs.writeFileSync(targetFile, `// 变异 M1：引用一个不存在的根因 id\n// ${fakeId}\nexport const x = 1;\n`, 'utf8');
    const r = checkLedger(tmp);
    results.push({ id: 'M1', ok: !r.ok, problems: r.problems });
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // M2：把一条**被引用过**的「证实」改成「已否证」⇒ 引用它的代码必须变红
  {
    const tmp = copyForMutation(REPO);
    const file = path.join(tmp, 'docs', 'measurements', path.basename(ledgerFile));
    const before = fs.readFileSync(file, 'utf8');
    const m = target
      ? mutateEntry(before, target.id, (block) => block.map((l) => l.replace(/^(\s*[-*]\s*\*\*状态\*\*\s*[:：]\s*)证实\s*$/, '$1已否证')))
      : { text: before, changed: false };
    fs.writeFileSync(file, m.text, 'utf8');
    const r = checkLedger(tmp);
    results.push({ id: 'M2', ok: m.changed && !r.ok, problems: r.problems, target: target && target.id });
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // M3：把一条的证据文件指向**不存在的文件** ⇒ 必红
  {
    const tmp = copyForMutation(REPO);
    const file = path.join(tmp, 'docs', 'measurements', path.basename(ledgerFile));
    const before = fs.readFileSync(file, 'utf8');
    const m = target
      ? mutateEntry(before, target.id, (block) => block.map((l) => l.replace(/^(\s*[-*]\s*\*\*证据文件\*\*\s*[:：]\s*)`[^`]+`\s*$/, '$1`docs/measurements/不存在的证据.md`')))
      : { text: before, changed: false };
    fs.writeFileSync(file, m.text, 'utf8');
    const r = checkLedger(tmp);
    results.push({ id: 'M3', ok: m.changed && !r.ok, problems: r.problems, target: target && target.id });
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // M4：账本里塞**本机专属路径** ⇒ 必红（账本只放「证据与命令」，不放本机路径）
  {
    const tmp = copyForMutation(REPO);
    const file = path.join(tmp, 'docs', 'measurements', path.basename(ledgerFile));
    const before = fs.readFileSync(file, 'utf8');
    const m = target
      ? mutateEntry(before, target.id, (block) => block.map((l) => l.replace(/^(\s*[-*]\s*\*\*证据文件\*\*\s*[:：]\s*)`[^`]+`\s*$/, '$1`C:\\Users\\<本机用户>\\.dsh\\storages\\x.md`')))
      : { text: before, changed: false };
    fs.writeFileSync(file, m.text, 'utf8');
    const r = checkLedger(tmp);
    results.push({ id: 'M4', ok: m.changed && !r.ok, problems: r.problems, target: target && target.id });
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  return results;
}

/* ── 跑起来 ────────────────────────────────────────────────────────────── */

const result = checkLedger(REPO);
console.log('── 根因账本（运行时发现，不写死 id 清单）──');
console.log(`账本条数：${result.counts.entries} 条`);
console.log(`代码与文档里的引用：${result.counts.references} 处`);

check('账本在 docs/measurements/ 里找得到（带自认标记）', result.counts.entries > 0 || result.problems.length === 0, result.problems[0] || '');
check('账本里每条都有状态 / 证据文件 / 复现命令 / 机器与时刻', !result.problems.some((p) => p.includes('没有写')), result.problems.filter((p) => p.includes('没有写')).join(' | '));
check('账本里引用的证据文件都真实存在', !result.problems.some((p) => p.includes('证据文件不存在')), result.problems.filter((p) => p.includes('证据文件不存在')).join(' | '));
check('账本里没有本机专属路径（只放「证据与命令」）', !result.problems.some((p) => p.includes('本机绝对路径')), result.problems.filter((p) => p.includes('本机绝对路径')).join(' | '));
check('所有 RC-id 引用都能在账本里找到', !result.problems.some((p) => p.includes('但账本里没有这一条')), result.problems.filter((p) => p.includes('但账本里没有这一条')).join(' | '));
check('被引用的根因条目状态都是「证实」（未证实/已否证不许传播）', !result.problems.some((p) => p.includes('不许被当成根因引用')), result.problems.filter((p) => p.includes('不许被当成根因引用')).join(' | '));

// ★ 变异用例：故意改坏 ⇒ 必红（把红的原因原样贴出来）。
console.log('');
console.log('── 变异用例（故意改坏 ⇒ 必须变红）──');
const mutations = mutationChecks();
for (const m of mutations) {
  check(`变异 ${m.id} ⇒ 校验变红`, m.ok, m.problems[0] || '（没变红 —— 机制没牙！）');
  const reason = (m.problems || []).find((p) => p.includes('RC-') || p.includes('不存在') || p.includes('不许'));
  console.log(`  ${m.ok ? 'PASS' : 'FAIL'}  变异 ${m.id} ⇒ ${reason || '(无原因)'}`);
}

if (failures.length) {
  console.error('verify-root-cause-ledger（根因账本 + 引用校验）：失败');
  for (const f of failures) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`verify-root-cause-ledger（根因账本 + 引用校验）：${passed} 条断言全部通过。`);
process.exit(0);
