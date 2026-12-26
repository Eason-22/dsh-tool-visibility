/**
 * scripts/verify-artifact-freshness.mjs —— 产物是不是**由当前源码构建出来的**。
 *
 * ★★ 2026-12-13（t36）判据重做：**产物新鲜度必须确定性**，不许随宿主实时状态变。
 *
 *   旧判据的病（真实踩到，CI 里就是随机炸弹）：
 *     它拿「磁盘上的包判定表」和「产物里烘的判定表」比指纹。而那份磁盘文件是**宿主实时写的**
 *     （装/卸插件、宿主升级带进新官方包…都会重扫 ⇒ 实测 168 → 173 个包、指纹随之变）。
 *     ⇒ 代码与词条一个字没改，`--check` 也会报「产物过期」；跑一次 build 又变绿。
 *     这种「会自己红、又会自己绿」的检查等于没有判据 —— 下次发版红，人只会怀疑产物。
 *
 *   现在的判据（**只依赖编译输入与产物**）：
 *     ① 「源码一致性」= 让构建脚本按**同样的输入**重建一遍再比字节（build --check）。
 *        唯一会随宿主变的那份输入（包判定表）在 --check 时**取自已入库的产物**，
 *        不读宿主实时扫描结果 ⇒ 同一份源码两次跑出的结果逐字节一致。
 *     ② 「判定表是否比磁盘新」= **只提示，不判红**。它是运行期数据新鲜度问题：
 *        页面在运行时本来就会拿实时归属覆盖首帧（t29/t34），产物只是首帧兜底。
 *        把它做成红判据 = 让一条会随宿主状态变的检查进 CI。
 *
 *   一句话：**红 ⟺ 编译输入变了而产物没重建**（确定性）；其余一律提示。
 *
 * 还能抓住的（反向变异自证，见 --selftest / --fixtures）：
 *   · 真改一个编译输入（lib/settings-page.js、locale/*.json、构建脚本逻辑）而不重建 ⇒ 红
 *   · 产物文件缺失 / 读不了 ⇒ 红（别让检查假装通过）
 * 抓不住的（故意的）：
 *   · 宿主重扫判定表（168 → 173 个包）⇒ **不红**（--fixtures 夹具证明）
 *
 * 用法：
 *   node scripts/verify-artifact-freshness.mjs             正常跑（确定性判据）
 *   node scripts/verify-artifact-freshness.mjs --selftest   自证「改一个输入不重建 ⇒ 会红」
 *   node scripts/verify-artifact-freshness.mjs --fixtures   夹具：宿主包数 168 vs 173 ⇒ 不许红
 *
 * ★ 这份脚本还管**第二件事：文档里写的自检条数**（见下面「文档条数守卫」那一段）。
 *
 * 退出码：0 = 通过（含「判定表比磁盘旧」这种只提示的情况）；1 = 源码一致性不过 / 检查跑不通。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-artifact-freshness.mjs' });


const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

/** 要检查的产物：构建时烘了 __DT_VERDICTS_META__ 的那两个文件。 */
const ARTIFACTS = [
  { label: '浏览器半侧', file: path.join(ROOT, 'lib', 'client.js'), rel: 'lib/client.js' },
  { label: 'HTML 预览', file: path.join(ROOT, 'docs', 'settings-preview.html'), rel: 'docs/settings-preview.html' },
];

/** 磁盘上宿主启动时算好的那份判定表。 */
const ownershipPath = path.join(
  process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh'),
  'storages', 'dsh-tool-visibility', 'tool-ownership.json');

/** 能直接粘的修法。 */
const FIX_COMMAND = 'node scripts/build-settings-client.mjs';

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function asString(value) {
  return typeof value === 'string' && value.trim() ? value : null;
}

/**
 * 读磁盘上的判定表文件（**只读**，一个字都不写）。
 * @returns {{exists:boolean, broken:boolean, error:string|null,
 *            fingerprint:string|null, scannedAt:string|null, count:number}}
 */
function readDisk(file = ownershipPath) {
  if (!fs.existsSync(file)) {
    return { exists: false, broken: false, error: null, fingerprint: null, scannedAt: null, count: 0 };
  }
  let parsed;
  try {
    parsed = JSON.parse(readText(file));
  } catch (error) {
    return {
      exists: true, broken: true, error: error.message,
      fingerprint: null, scannedAt: null, count: 0,
    };
  }
  const verdicts = parsed && typeof parsed.verdicts === 'object' && parsed.verdicts !== null ? parsed.verdicts : null;
  return {
    exists: true,
    broken: false,
    error: null,
    fingerprint: asString(parsed?.fingerprint),
    scannedAt: asString(parsed?.scannedAt),
    count: verdicts ? Object.keys(verdicts).length : 0,
  };
}

/**
 * 从产物里读出 __DT_VERDICTS_META__（构建时烘进去的那行）。
 * @returns {{exists:boolean, broken:boolean, error:string|null,
 *            fingerprint:string|null, scannedAt:string|null, count:number|null}}
 */
function readArtifact(file) {
  if (!fs.existsSync(file)) {
    return { exists: false, broken: true, error: '产物文件不存在', fingerprint: null, scannedAt: null, count: null };
  }
  let text;
  try {
    text = readText(file);
  } catch (error) {
    return { exists: true, broken: true, error: `产物读不了：${error.message}`, fingerprint: null, scannedAt: null, count: null };
  }
  const line = text.split('\n').find((l) => l.trim().startsWith('const __DT_VERDICTS_META__ ='));
  if (!line) {
    return {
      exists: true, broken: false, error: null,
      fingerprint: null, scannedAt: null, count: null,
    };
  }
  const start = line.indexOf('{');
  const end = line.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return {
      exists: true, broken: true, error: '产物里的 __DT_VERDICTS_META__ 解析不了',
      fingerprint: null, scannedAt: null, count: null,
    };
  }
  try {
    const meta = JSON.parse(line.slice(start, end + 1));
    return {
      exists: true,
      broken: false,
      error: null,
      fingerprint: asString(meta?.fingerprint),
      scannedAt: asString(meta?.scannedAt),
      count: typeof meta?.count === 'number' ? meta.count : null,
    };
  } catch (error) {
    return {
      exists: true, broken: true, error: `产物里的 __DT_VERDICTS_META__ 不是合法 JSON：${error.message}`,
      fingerprint: null, scannedAt: null, count: null,
    };
  }
}

/**
 * 三档判定 —— **唯一一处**决定「过 / 不过」的地方。
 * @returns {{status:'fresh'|'stale'|'unverifiable'|'error', reason:string|null,
 *            countMismatch:boolean}}
 */
function decide(disk, artifact) {
  if (!artifact.exists) return { status: 'error', reason: '产物文件不存在', countMismatch: false };
  if (artifact.broken) return { status: 'error', reason: artifact.error, countMismatch: false };
  if (!disk.fingerprint || !artifact.fingerprint) {
    const which = !disk.fingerprint && !artifact.fingerprint
      ? '两边都没有指纹'
      : (!disk.fingerprint ? '磁盘上没有指纹' : '产物里没有指纹');
    return { status: 'unverifiable', reason: `${which}，没法核对（**不是**过期）`, countMismatch: false };
  }
  if (disk.fingerprint === artifact.fingerprint) {
    return { status: 'fresh', reason: null, countMismatch: disk.count !== artifact.count };
  }
  // ★ t36：指纹不同**不是**产物过期 —— 它是「磁盘上的判定表比产物里那份新」（运行期数据），
  //   只提示、不判红。产物过期由「源码一致性（build --check）」判定。
  return { status: 'runtime-ahead', reason: '判定表比产物新（运行期数据，不是产物过期）', countMismatch: false };
}

function printDisk(disk) {
  if (!disk.exists) {
    console.log('磁盘指纹：（没有 —— 磁盘上还没有判定表文件）');
    console.log('磁盘扫描时刻：（没有）');
    console.log('磁盘判定表条数：0');
    return;
  }
  if (disk.broken) {
    console.log('磁盘指纹：（读不了）');
    console.log('磁盘扫描时刻：（读不了）');
    console.log('磁盘判定表条数：（读不了）');
    return;
  }
  console.log(`磁盘指纹：${disk.fingerprint ?? '（没有 —— 老文件里没这个字段）'}`);
  console.log(`磁盘扫描时刻：${disk.scannedAt ?? '（没有 —— 老文件里没这个字段）'}`);
  console.log(`磁盘判定表条数：${disk.count}`);
}

function printArtifact(artifact, disk) {
  console.log(`  产物指纹：${artifact.fingerprint ?? '（没有 —— 老产物里没烘指纹）'}`);
  console.log('  产物烘焙时刻：（产物不再烘时刻 —— 判据只看指纹）');
  console.log(`  产物判定表条数：${artifact.count ?? '（没有）'}`);

  const verdict = decide(disk, artifact);
  if (verdict.status === 'runtime-ahead') {
    console.log('  提示：磁盘上的判定表比产物里那份新（**不是产物过期**，不判红）');
    console.log(`    产物里的指纹：${artifact.fingerprint ?? '（没有）'}（${artifact.count ?? 0} 个包）`);
    console.log(`    磁盘上的指纹：${disk.fingerprint ?? '（没有）'}（${disk.count} 个包）`);
    console.log('    为什么不算过期：判定表是宿主实时重扫出来的；页面运行时用实时归属覆盖首帧，产物只是兜底。');
    console.log(`    想顺手刷新产物：${FIX_COMMAND}`);
    return verdict;
  }
  if (verdict.status === 'error') {
    console.log(`  对不上：检查跑不通 —— ${verdict.reason}`);
    return verdict;
  }
  if (verdict.status === 'unverifiable') {
    console.log(`  对不上：${verdict.reason}`);
    return verdict;
  }
  console.log('  对不上：没有 —— 指纹相同，产物是最新的');
  if (verdict.countMismatch) {
    console.log(`  提醒：判定表条数不一样（磁盘 ${disk.count} / 产物 ${artifact.count}），值得看一眼`);
  }
  return verdict;
}

/* =====================================================================
 * ★ 文档条数守卫（这一份脚本里的第二件事）
 *
 * 为什么要它：
 *   「现在有 N 条自检」这个数字，仓库里好几个文档各写一份。改一处漏三处，
 *   以前全靠人一遍遍扫才发现 —— 同一个毛病已经出过三次。
 *   根子是「手写数字」。修法不是把数字一个个改对，而是**让数字对不上就红**：
 *   谁再写错、或者忘了跟着改，这条自检当场判红，并点名
 *   「哪个文件第几行写的、原文是什么、真实数字是多少」。
 *
 * 它守三件事：
 *   ① 数字断言：扫仓库里所有 Markdown，**以及非 Markdown 文件里的注释**
 *      （CI 脚本、源码文件头注释也在其内），找出每一处「声称当前自检条数」的行
 *      （中英文都认），断言它写的数字 == 磁盘上真实条数。
 *   ② 清单断言：docs/arch-review.md §6.1 那张表列的脚本名，必须与真实清单
 *      **逐条一一对应**（只比个数会漏掉「多一个 / 少一个 / 名字写错」）。
 *   ③ 守卫自失效：一处「声称条数」的行都没扫到 ⇒ 判红（守卫瞎了就必须有人知道）。
 *
 * ★ 扫描面为什么不是「只有 .md」：
 *   「本插件有 N 条自检」这句话不只写在 Markdown 里 —— CI 脚本的注释、源码的
 *   文件头注释里也写着同样的数字。只扫 .md ⇒ 那些地方写错了没人知道。
 *   ★ 但**代码里的数字不是文档声明**（`files.length === N` 是断言，不是声明），
 *   所以扫非 .md 文件时**只看注释**，代码行一律不看。
 *
 * ★ 「举例 / 解释」不算声明：
 *   「「N 条自检」= 总条数」这种是在**解释规则**，「「N 条自检」这句话」这种是在
 *   **引用**一句话 —— 两者都不是「声称当前条数」。不区分就会满屏误红。
 *
 * 历史快照必须放过：带「当时 / 快照」字样的句子，以及文件名带日期的
 * 交接 / 实测 / CHANGELOG 这类「某一次的历史记录」文档，都不参与当前口径的判定。
 * ★ 放过规则**按标记判断，不按行号**（把过期行号写死 = 手修 = 会漏）。
 *
 * ★ 为什么加在这份脚本里、而不是新建一个 verify-*.mjs：
 *   往**已有**脚本里加断言，自检总条数不变（本仓已知：加断言不新增 verify-*.mjs）。
 *   新建一条会让总数从 N 变成 N+1 —— 那就等于又造一轮「所有文档里的数字都得改一遍」的新债。
 * ================================================================== */

/**
 * 扫描 Markdown 时跳过的目录（依赖 / 产物 / 版本库 / **嵌套工作树副本**）。
 *
 * ★ 2026-12-13（t18）：加上 `.agents` 与 `.agent-teams` ——
 *   仓里会嵌一份**同一份代码**的副本（`.agents/worktrees/...` 是本仓的工作树），
 *   扫进去 ⇒ 同一个文件被数两遍 ⇒ 文档条数守卫拿**副本里那份声明**去对**主检出的真实条数**
 *   ⇒ 假红（本机实测：FAIL 行指向 `.agents/worktrees/host-0.3-compat/CONTRIBUTING.md`）。
 *   同一份代码不能被当成第二份 ⇒ 副本整个排除（与仓里其它仓级扫描同一口径）。
 *   `.agent-teams` 是团队编排的运行期状态（仓里 .gitignore 已写明「不是产品代码」）。
 */
const DOC_SCAN_SKIP_DIRS = new Set(['node_modules', '.git', '.agents', '.agent-teams', 'storages', 'dist', 'build', 'coverage']);

/**
 * 真实自检清单。
 * ★ **口径必须与 scripts/run-all-checks.mjs 完全一致**
 *   （那边是 `/^verify-.*\.mjs$/` + `verify-client-load.cjs`，见 run-all-checks.mjs:31-34）。
 *   两边必须一模一样 —— 改这里的口径之前先改那边，
 *   checkRunnerEnumeration() 会盯着这件事，漂了当场判红。
 */
function enumerateSelfChecks() {
  return fs.readdirSync(HERE)
    .filter((name) => /^verify-.*\.mjs$/.test(name) || name === 'verify-client-load.cjs')
    .sort();
}

/**
 * 一次扫描把 JS 源码分成几份：**代码**、**注释**、以及**字面量**（字符串 / 正则）。
 *
 * ★ 为什么要认得**正则字面量**：
 *   正则里可以带引号（`/['"]/` 这种）。老的状态机把正则里的 `'` 当成「字符串开头」，
 *   于是后面整段源码都被当成字符串 —— **注释不再被剥掉** ⇒ 守卫会去求值
 *   **注释里的假表达式** ⇒ 误红，并点名几十个文件（实测踩过）。
 *   正则字面量里**不可能**出现裸 `//`（第二个 `/` 就结束字面量），
 *   所以认得它不会把真注释吞进正则里；字符串里的 `//` 仍按原样保留（那一段本来是对的）。
 *
 * ★ 「这个 `/` 是正则还是除号」怎么判：
 *   看**上一个有效代码字符**：落在 `= ( [ { , ; : ! & | ? % ^ < > }` 后面，
 *   或者前一个词是 `return / typeof / case / new / ...` 这类关键字 ⇒ 正则；否则是除号。
 *   判错的后果是「把真注释当成除号的一部分」⇒ 注释没被剥掉（宁可多剥，不可少剥）。
 *
 * @param {string} src
 * @returns {{code:string, comments:{line:number,text:string}[],
 *            strings:string[], regexes:{source:string,flags:string}[]}}
 */
function scanJsSource(src) {
  const n = src.length;
  const codeLines = [];
  const commentLines = [];
  const strings = [];
  const regexes = [];
  let state = 'code'; // code | line | block | sq | dq | tpl
  let cur = { code: '', comment: '' };
  let lastSig = '';    // 上一个非空白的代码字符
  let lastWord = '';   // 上一个标识符（代码态）
  let wordBuf = '';
  let stringBuf = '';

  /** 上一个有效代码字符后面能不能起一个正则字面量。 */
  const REGEX_PREV_CHARS = new Set(['=', '(', '[', '{', ',', ';', ':', '!', '&', '|', '?', '%', '^', '<', '>', '}']);
  const REGEX_PREV_WORDS = new Set([
    'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
    'case', 'do', 'else', 'yield', 'await', 'throw',
  ]);
  const regexAllowed = () => {
    if (lastSig === '') return true;
    if (REGEX_PREV_CHARS.has(lastSig)) return true;
    if (lastWord && REGEX_PREV_WORDS.has(lastWord)) return true;
    return false;
  };

  /**
   * 从 src[start]（必须是一个 `/`）往后找正则字面量的结束位置（含标志位）。
   * 不是正则（跨行 / 找不到结尾）就返回 -1。
   */
  const findRegexEnd = (start) => {
    let j = start + 1;
    let inClass = false;
    for (; j < n; j += 1) {
      const ch = src[j];
      if (ch === '\\') { j += 1; continue; }   // 转义：下一个字符是字面量
      if (ch === '\n') return -1;               // 正则不跨行
      if (inClass) { if (ch === ']') inClass = false; continue; }
      if (ch === '[') { inClass = true; continue; }
      if (ch === '/') break;
    }
    if (j >= n) return -1;
    let k = j + 1;
    while (k < n && /[a-z]/.test(src[k])) k += 1;
    return k;
  };

  const flush = () => {
    codeLines.push(cur.code);
    commentLines.push(cur.comment);
    cur = { code: '', comment: '' };
  };

  for (let i = 0; i < n; i += 1) {
    const c = src[i];
    const c2 = src[i + 1];

    if (state === 'code') {
      if (c === '\n') { flush(); continue; }
      if (c === '/' && c2 === '/') { state = 'line'; i += 1; continue; }
      if (c === '/' && c2 === '*') { state = 'block'; i += 1; continue; }
      if (c === '/' && regexAllowed()) {
        const end = findRegexEnd(i);
        if (end > 0) {
          const literal = src.slice(i, end);
          const slash = literal.lastIndexOf('/');
          regexes.push({ source: literal.slice(1, slash), flags: literal.slice(slash + 1) });
          cur.code += literal;          // 正则原样保留（后面要拿它求值）
          lastSig = literal[literal.length - 1];
          lastWord = '';
          wordBuf = '';
          i = end - 1;
          continue;
        }
      }
      if (c === "'" || c === '"' || c === '`') {
        state = c === "'" ? 'sq' : (c === '"' ? 'dq' : 'tpl');
        stringBuf = c;
        cur.code += c;
        lastSig = c;
        lastWord = '';
        wordBuf = '';
        continue;
      }
      cur.code += c;
      if (/[A-Za-z0-9_$]/.test(c)) {
        wordBuf += c;
        lastSig = c;
      } else {
        // ★ 空白**不算**有效字符：`= /re/` 里的 `/` 前面是 `=`，不是空格
        if (!/\s/.test(c)) lastSig = c;
        if (wordBuf) { lastWord = wordBuf; wordBuf = ''; }
      }
      continue;
    }

    if (state === 'line') {
      if (c === '\n') { flush(); state = 'code'; continue; }
      cur.comment += c;
      continue;
    }

    if (state === 'block') {
      if (c === '\n') { flush(); continue; }
      if (c === '*' && c2 === '/') { state = 'code'; i += 1; continue; }
      cur.comment += c;
      continue;
    }

    // sq / dq / tpl —— 字符串原样保留（字符串里的 // 本来就是对的，别改坏）
    cur.code += c;
    stringBuf += c;
    if (c === '\\') {
      const next = src[i + 1] ?? '';
      cur.code += next;
      stringBuf += next;
      i += 1;
      continue;
    }
    if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"') || (state === 'tpl' && c === '`')) {
      strings.push(stringBuf.slice(1, -1));
      state = 'code';
      lastSig = c;
      lastWord = '';
      wordBuf = '';
      continue;
    }
  }
  flush();

  return {
    code: codeLines.join('\n'),
    comments: commentLines.map((text, index) => ({ line: index + 1, text })),
    strings,
    regexes,
  };
}

/**
 * 去掉 JS 源码里的注释（**字符串与正则原样保留**）。
 * ★ 为什么要它：run-all-checks.mjs 的**文件头注释里**也写着 `verify-client-load.cjs`
 *   和 `/^verify-.*\.mjs$/` —— 用全文子串判断口径的话，
 *   「注释里提过」就当成「代码里真这么枚举」，口径真漂了反而没人知道。
 *   去掉注释之后，剩下的才是**执行行**。
 */
function stripJsComments(src) {
  return scanJsSource(src).code;
}

/**
 * 只取 JS 源码里的**注释**（每行一条）—— 扫非 .md 文件时用得上：
 * 声明写在注释里，代码里的数字不是文档声明。
 */
function jsCommentLines(src) {
  return scanJsSource(src).comments.filter((c) => c.text.trim().length > 0);
}


/**
 * 从**去掉注释后的代码**里，把所有 `.filter(...)` 的参数原样抠出来。
 * 括号配对时跳过字符串 / 模板串，避免被字符串里的括号带偏。
 */
function extractFilterArguments(code) {
  const found = [];
  const re = /\.filter\s*\(/g;
  let m;
  while ((m = re.exec(code)) !== null) {
    let depth = 1;
    let i = re.lastIndex;
    let quote = null;
    while (i < code.length && depth > 0) {
      const c = code[i];
      if (quote) {
        if (c === '\\') { i += 2; continue; }
        if (c === quote) quote = null;
        i += 1;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') { quote = c; i += 1; continue; }
      if (c === '(') depth += 1;
      else if (c === ')') { depth -= 1; if (depth === 0) break; }
      i += 1;
    }
    found.push(code.slice(re.lastIndex, i));
    re.lastIndex = i + 1;
  }
  return found;
}

/**
 * 运行器真正执行的枚举口径 == 本守卫的枚举口径吗？
 *
 * ★ 做法（不是全文子串！）：把**运行器自己的枚举表达式**从去掉注释的代码里抠出来，
 *   在同一份 `scripts/` 目录清单上求值，比两边**选出来的文件集合**是不是一模一样。
 *   —— 少一条 / 多一条 / 换个名字，都能立刻指出是哪几条。
 *   （把运行器的表达式抽出来求值，是因为本单**不能改** run-all-checks.mjs；
 *     求值的是本仓自己仓里的源码，不是外部输入。）
 *
 * ★ 返回值里带 `picked`（它选出来的清单）：守卫要靠它**交叉核对**，
 *   光看一个 ok / not ok 不够（把结论改成 ok 就能骗过只看结论的守卫）。
 */
function checkRunnerEnumeration() {
  const runnerPath = path.join(HERE, 'run-all-checks.mjs');
  let code;
  try {
    code = stripJsComments(readText(runnerPath));
  } catch (error) {
    return { ok: false, reason: `读不到 run-all-checks.mjs：${error.message}`, picked: null };
  }
  const candidates = extractFilterArguments(code).filter((arg) => arg.includes('verify'));
  if (candidates.length === 0) {
    return { ok: false, reason: 'run-all-checks.mjs 里找不到枚举用的 .filter(...) —— 枚举口径没法核对', picked: null };
  }
  const arg = candidates[0];
  let pick;
  try {
    const asFn = new Function('name', `return (${arg})(name);`);
    asFn('__probe__');
    pick = asFn;
  } catch {
    try {
      const asBool = new Function('name', `return (${arg});`);
      pick = (name) => Boolean(asBool(name));
    } catch (error) {
      return { ok: false, reason: `run-all-checks.mjs 的枚举表达式求值失败：${error.message}`, picked: null };
    }
  }
  let runnerPicked;
  try {
    runnerPicked = fs.readdirSync(HERE).filter((name) => Boolean(pick(name))).sort();
  } catch (error) {
    return { ok: false, reason: `run-all-checks.mjs 的枚举表达式跑不动：${error.message}`, picked: null };
  }
  const mine = enumerateSelfChecks();
  const onlyRunner = runnerPicked.filter((name) => !mine.includes(name));
  const onlyMine = mine.filter((name) => !runnerPicked.includes(name));
  if (onlyRunner.length === 0 && onlyMine.length === 0) {
    return { ok: true, reason: null, runnerCount: runnerPicked.length, picked: runnerPicked };
  }
  const parts = [];
  if (onlyRunner.length) parts.push(`运行器会算、这守卫没算 ${onlyRunner.length} 条：${onlyRunner.join('、')}`);
  if (onlyMine.length) parts.push(`这守卫会算、运行器不会算 ${onlyMine.length} 条：${onlyMine.join('、')}`);
  return {
    ok: false,
    reason: `枚举口径与 run-all-checks.mjs 不一致 —— ${parts.join('；')}`,
    picked: runnerPicked,
  };
}

/**
 * ★ 第二条路（**不求值**运行器的表达式）：把运行器源码里**写着的字面量**抠出来自己套上去。
 *   —— 与上面那条路**互不依赖**：任何一条路被摘掉、或被改成「永远 ok」，
 *   另一条路仍会算出真实的集合 ⇒ 三方对不上 ⇒ 当场判红。
 */
function independentRunnerPicks() {
  const runnerPath = path.join(HERE, 'run-all-checks.mjs');
  let scan;
  try {
    scan = scanJsSource(readText(runnerPath));
  } catch (error) {
    return { ok: false, reason: `读不到 run-all-checks.mjs：${error.message}`, picked: null };
  }
  const regexes = [];
  for (const r of scan.regexes) {
    if (!/verify-/.test(r.source)) continue;
    try {
      regexes.push(new RegExp(r.source, r.flags.replace(/[gy]/g, '')));
    } catch {
      // 不是合法正则就跳过（抠不出来就当没抠到）
    }
  }
  const names = scan.strings.filter((s) => s === 'verify-client-load.cjs');
  if (regexes.length === 0 && names.length === 0) {
    return { ok: false, reason: 'run-all-checks.mjs 里抠不出枚举用的字面量 —— 交叉核对没法做', picked: null };
  }
  let picked;
  try {
    picked = fs.readdirSync(HERE)
      .filter((name) => names.includes(name) || regexes.some((re) => re.test(name)))
      .sort();
  } catch (error) {
    return { ok: false, reason: `列 scripts/ 目录失败：${error.message}`, picked: null };
  }
  return { ok: true, reason: null, picked };
}

/**
 * 枚举口径的**结论**：运行器选出来的清单、**独立推导**出来的清单、这守卫自己的清单，
 * 三者必须一模一样；而且那条检查本身必须**真的跑了**。
 *
 * ★ 为什么要有这一层：把调用 `checkRunnerEnumeration()` 的那一行注释掉，
 *   再让运行器口径漂移 —— 守卫就会报「枚举口径一致：是」、结论通过、退出码 0（**假绿**）。
 *   所以这里不只问「检查说什么」，还问「检查**跑没跑**」「它选的清单**对不对**」。
 */
function runnerEnumerationVerdict() {
  let picked = null;
  let reason = null;
  try {
    const result = checkRunnerEnumeration();
    if (!result || !Array.isArray(result.picked)) {
      reason = (result && result.reason)
        ? result.reason
        : '枚举口径检查没给出它选出来的清单 —— 守卫自己那条检查被摘掉了';
    } else {
      picked = result.picked;
      if (!result.ok) reason = result.reason;
    }
  } catch (error) {
    reason = `枚举口径检查跑不起来：${error.message}`;
  }
  if (picked === null) {
    return { ok: false, reason: reason || '枚举口径检查没跑起来 —— 守卫瞎了', picked: null };
  }
  // ★ 交叉核对那条检查**自己被摘掉 / 跑不起来**时（定义被删 ⇒ ReferenceError），
  //   这里要给出**干净的 FAIL**，不能让它一路崩到栈 —— 读日志的人得看到
  //   「这条守卫失效了」，而不是一屏堆栈。
  let independent;
  try {
    independent = independentRunnerPicks();
  } catch (error) {
    return { ok: false, reason: `交叉核对检查跑不起来：${error.message} —— 这条守卫失效了`, picked };
  }
  if (!independent || typeof independent !== 'object') {
    return { ok: false, reason: '交叉核对检查没给出结论 —— 这条守卫失效了', picked };
  }
  if (!independent.ok) {
    return { ok: false, reason: independent.reason, picked };
  }
  const mine = enumerateSelfChecks();
  const only = (a, b) => a.filter((x) => !b.includes(x));
  const onlyRunner = only(picked, independent.picked);
  const onlyIndependent = only(independent.picked, picked);
  const onlyMine = only(mine, picked);
  if (onlyRunner.length || onlyIndependent.length || onlyMine.length) {
    const parts = [];
    if (onlyRunner.length) parts.push(`运行器选了、交叉核对没选 ${onlyRunner.length} 个：${onlyRunner.join('、')}`);
    if (onlyIndependent.length) parts.push(`交叉核对选了、运行器没选 ${onlyIndependent.length} 个：${onlyIndependent.join('、')}`);
    if (onlyMine.length) parts.push(`这守卫自己的口径多出 ${onlyMine.length} 个：${onlyMine.join('、')}`);
    return { ok: false, reason: `枚举口径三方对不上 —— ${parts.join('；')}`, picked };
  }
  return { ok: reason === null, reason, picked };
}

/**
 * 守卫自己的关键检查**还在不在**。
 *
 * ★ 为什么要它：守卫自己那条「枚举口径」检查是可以被摘掉的 ——
 *   把调用它的那一行注释掉，再让运行器口径漂移，守卫就会全绿（假绿）。
 *   所以守卫必须**自证完整**：自己的源码里那些关键调用点必须还在。
 *   ★ 按**符号**找，不写死行号（写死行号 = 手修 = 换个版本就失效）。
 */
function selfCheckIntegrity() {
  const symbols = [
    'checkRunnerEnumeration',
    'independentRunnerPicks',
    'stripJsComments',
    'extractFilterArguments',
    'scanJsSource',
    // ★ 下面这些是「文档条数守卫」自己的关键守卫。
    //   把它们的**定义**或**调用点**删掉 ⇒ 这里立刻发现 ⇒ 当场判红。
    'guardMarkdownScanNotEmpty',
    'guardNonMdScanNotEmpty',
    'guardArchTableCompared',
    'guardSelfCheckAlive',
    'guardNonMdExtCoverage',
    'guardSentencePatterns',
  ];
  let code;
  try {
    code = stripJsComments(readText(fileURLToPath(import.meta.url)));
  } catch (error) {
    return { ok: false, reason: `读不到守卫自己的源码：${error.message} —— 自证没法做`, missing: symbols };
  }
  // 把「检查完整性」这个函数自己的源码抠掉 —— 它自己调用那些函数不算数。
  const own = functionBodyRange(code, 'selfCheckIntegrity');
  const others = own ? `${code.slice(0, own.start)}\n${code.slice(own.end)}` : code;
  const missing = [];
  for (const name of symbols) {
    const defs = (others.match(new RegExp(`function\\s+${name}\\s*\\(`)) || []).length;
    const calls = (others.match(new RegExp(`(?<![\\w$.])${name}\\s*\\(`, 'g')) || []).length;
    if (defs === 0) {
      missing.push(`${name}（定义不见了）`);
    } else if (calls - defs < 1) {
      missing.push(`${name}（没有调用点了 —— 那条检查被人摘掉了？）`);
    }
  }
  if (missing.length) {
    return { ok: false, reason: `守卫自己的关键检查缺了：${missing.join('、')}`, missing };
  }
  return { ok: true, reason: null, missing };
}

/**
 * 在源码里找出某个函数体的大括号范围（**按符号找，不写死行号**）。
 * @returns {{start:number,end:number}|null}
 */
function functionBodyRange(code, name) {
  const m = new RegExp(`function\\s+${name}\\s*\\(`).exec(code);
  if (!m) return null;
  const open = code.indexOf('{', m.index);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    const c = code[i];
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return { start: open, end: i + 1 };
    }
  }
  return null;
}


/**
 * 递归收集仓库里所有 Markdown（**只读**）。
 * ★ 顺带把「路径叫 X.md 但**不是普通文件**」的（目录、坏链接）记成异常 ——
 *   那种东西同样「没法核对」，静默跳过就是**假绿**（实测踩过：
 *   让 CONTRIBUTING.md 读不出来，守卫只说「少扫到 1 处」却照样全绿）。
 * @returns {{files:string[], anomalies:{rel:string, reason:string}[]}}
 */
function collectMarkdownFiles(dir, out = [], anomalies = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.toLowerCase().endsWith('.md')) {
        anomalies.push({
          rel: path.relative(ROOT, abs).replace(/\\/g, '/'),
          reason: '它是个目录，不是 Markdown 文档',
        });
        continue;
      }
      if (DOC_SCAN_SKIP_DIRS.has(entry.name)) continue;
      collectMarkdownFiles(abs, out, anomalies);
    } else if (entry.name.toLowerCase().endsWith('.md')) {
      out.push(abs);
    }
  }
  return { files: out, anomalies };
}
/**
 * 非 .md 文件里也可能写着「自检条数」（CI 脚本的注释、源码的文件头注释）。
 * ★ 只收**注释**：代码里的数字是断言、不是文档声明。
 * ★ 收的后缀：脚本（.sh/.bash）、工作流（.yml/.yaml）、源码（.js/.cjs/.mjs）、
 *   配置（.cfg/.toml）、纯文本（.txt）、Markdown 方言（.mdx）。
 *   ★ .txt / .cfg / .toml / .mdx **也可能有注释声明自检条数** ——
 *     以前这四种没扫，那半边的声明写错了没人知道（独立验收者查出来的真缺陷）。
 *   HTML 是产物 / 设计稿、JSON 是配置与数据 —— 里面的数字不是条数声明。
 */
const NON_MD_SCAN_EXT = new Map([
  ['.sh', 'hash'], ['.bash', 'hash'], ['.yml', 'hash'], ['.yaml', 'hash'],
  ['.js', 'js'], ['.cjs', 'js'], ['.mjs', 'js'],
  ['.cfg', 'cfg'], ['.toml', 'hash'], ['.txt', 'text'], ['.mdx', 'md'],
]);
/**
 * ★ **必须**被扫到的后缀（钉死一份清单，不靠「顺手加」）。
 *   谁把它删了 / 漏了，guardNonMdExtCoverage() 当场判红 ——
 *   少了任何一种，那一类文件里的条数声明就没人核对了（而守卫还装作全都核对过了）。
 */
const REQUIRED_NON_MD_SCAN_EXT = [
  '.sh', '.bash', '.yml', '.yaml', '.js', '.cjs', '.mjs',
  '.txt', '.cfg', '.toml', '.mdx',
];
/** 扫非 .md 文件时额外跳过的目录（临时产物 / 抓屏记录，不是文档）。 */
const NON_MD_SCAN_SKIP_DIRS = new Set([...DOC_SCAN_SKIP_DIRS, 'tmp-webverify']);

/**
 * 递归收集**非 .md** 文件（**只读**）。
 * @returns {{abs:string, rel:string, kind:string}[]}
 */
function collectNonMdFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (NON_MD_SCAN_SKIP_DIRS.has(entry.name)) continue;
      collectNonMdFiles(abs, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const kind = NON_MD_SCAN_EXT.get(path.extname(entry.name).toLowerCase());
    if (!kind) continue;
    out.push({ abs, rel: path.relative(ROOT, abs).replace(/\\/g, '/'), kind });
  }
  return out;
}

/**
 * 一个文件里**值得核对条数声明的行**。
 * ★ .md / .mdx / .txt：全部行（围栏代码块另作标记 —— 那是命令输出，不是声明）。
 * ★ .sh/.yml/.toml：只取 `#` 注释行。
 * ★ .cfg：只取 `#` 或 `;` 注释行。
 * ★ .js/.cjs/.mjs：只取**注释**行（代码行不是文档声明）。
 * @returns {{line:number, text:string, inFence:boolean}[]}
 */
function candidateLines(abs, kind) {
  const text = readText(abs);
  const out = [];
  if (kind === 'md' || kind === 'text') {
    let inFence = false;
    text.split(/\r?\n/).forEach((line, index) => {
      if (/^\s*(?:```|~~~)/.test(line)) { inFence = !inFence; return; }
      out.push({ line: index + 1, text: line, inFence });
    });
    return out;
  }
  if (kind === 'hash') {
    text.split(/\r?\n/).forEach((line, index) => {
      const m = /^\s*#(.*)$/.exec(line);
      if (m) out.push({ line: index + 1, text: m[1], inFence: false });
    });
    return out;
  }
  if (kind === 'cfg') {
    text.split(/\r?\n/).forEach((line, index) => {
      const m = /^\s*[#;](.*)$/.exec(line);
      if (m) out.push({ line: index + 1, text: m[1], inFence: false });
    });
    return out;
  }
  for (const c of jsCommentLines(text)) {
    out.push({ line: c.line, text: c.text, inFence: false });
  }
  return out;
}


/** 中文计数单位（条 / 個 / 项 / 支 / 只 / 枚）—— 数自检时它们一视同仁。 */
const COUNT_UNITS = '条|條|个|個|项|項|支|只|枚';
/** 「自检」这一族被数对象（verify- 开头的脚本文件也算）。 */
const SELF_CHECK_NOUN = /^(?:自检|自檢|self-?checks?$|verify-)/i;
/** 明确**不是**自检条数的被数对象 —— 数的是别的东西，就不算。 */
const NOT_SELF_CHECK_NOUNS = [
  '文件', '工具', '包', '断言', '规则', '导出', '符号', '条目', '行', '表', '状态',
  '改动', '提交', '步骤', '版本', '依赖', '插件', '模块', '字段', '键', '值', '列表',
  '集合', '特性', '代码', '函数', '类', '方法', '接口', '页面', '文档', '组', '批次',
  '截图', '图片', '名字', '处', '次', '点', '句', '子项', '任务', '问题', '分支', '特征',
  '写入', '读入', '缓存', '记录', '读数',
];

/**
 * 数字右边紧跟着的那个词 —— 就是**被数的对象**。
 * @returns {string}（没有就返回空串）
 */
function rightObject(text, from) {
  const rest = text.slice(from).replace(/^[\s"'`「『（(【《》」』）)】、，,。；;：:*]+/, '');
  const m = rest.match(/^[^\s，。；;、（）()「」『』【】"'`]{1,12}/);
  return m ? m[0] : '';
}

/** 这个被数的对象是不是「明确不是自检」的东西（「工具名」也算「工具」）。 */
function isKnownOtherObject(word) {
  if (!word) return false;
  return NOT_SELF_CHECK_NOUNS.some((known) => word === known || word.startsWith(known));
}

/** 数字落在哪一段引号里（返回闭合引号的位置）。 */
function quotedSpan(text, start, end) {
  const closers = { '「': '」', '『': '』', '“': '”', '"': '"' };
  let open = -1;
  let closer = '';
  for (let i = start - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (closers[ch]) { open = i; closer = closers[ch]; break; }
  }
  if (open < 0) return null;
  const close = text.indexOf(closer, end);
  if (close < 0) return null;
  return { open, close };
}

/**
 * 这一处**算不算「在声明当前条数」**？
 * ★ 三种「不算」：
 *   ① 图例：「「N 条自检」= 总条数」—— 那是**在解释规则**，不是在报条数。
 *   ② 引用：「「N 条自检」这句话」/「…这种断言」—— 引号里的是**被提到的话**。
 *   ③ 举例：前面不远处有「举例 / 例如 / 比如」。
 * ★ ② ③ 按**数字的位置**判断（不是整句的开头）—— 「本自检里有「…N 条」这种断言」
 *   这种句子里，引号在数字前面、数字也在引号里面。
 */
function isExampleOrLegend(text, matchStart, matchEnd, numStart, numEnd) {
  // ① 图例：这一处后面紧跟「=」
  const tail = text.slice(matchEnd);
  if (/^[\s」』）)\]】》*＊]{0,4}[=＝]/.test(tail)) return true;
  // ② 引用：闭合引号后面跟着「这句话 / 这种 / 之类 / 时」这类指代词
  const quoted = quotedSpan(text, numStart, numEnd);
  if (quoted) {
    const after = text.slice(quoted.close + 1);
    if (/^\s*(?:[，,、。；;：:*][*＊]*)?\s*(?:这句话|这句|这种|这类|这种说法|这个说法|之类|之类的话|时|时候|的话)/.test(after)) {
      return true;
    }
  }
  // ③ 举例
  const before = text.slice(Math.max(0, numStart - 14), numStart);
  if (/举例|例如|比如|举个例/.test(before)) return true;
  return false;
}

/**
 * 这个数字是不是「变化量」而不是「当前条数」？
 * 「从 N 条写成 M 条」里的 N 是**改之前**的条数，不是现在的条数。
 */
function isDeltaCount(text, numStart) {
  const before = text.slice(Math.max(0, numStart - 4), numStart).replace(/[\s*＊]/g, '');
  return /[从由]$/.test(before);
}

/**
 * 一行里「声称当前自检条数」的地方。
 * kind: total=自检总条数 / mjs=verify-*.mjs 子集条数 / cjs=verify-client-load.cjs 子集条数。
 *
 * ★ 三种口径分开，是因为文档里的话本来就是三种意思：
 *   「N 条自检」= 总条数；「M 个 verify-*.mjs」= .mjs 子集条数；
 *   把子集条数也拿去跟总条数比，会让一句**完全正确**的话被判红。
 *
 * ★ 量词不只「条 / 個」：项 / 支 / 只 这些中文计数单位一样在数自检。
 * ★ 被数的对象也可能是「自检脚本」；数字还可能写在名词**前面**
 *   （「自检脚本一共 N 个」）或**后面**（「自检总数 N」）。
 */
function extractCountClaims(line, options = {}) {
  const claims = [];
  const push = (kind, n) => claims.push({ kind, n });
  // ★ 归一化：去掉 markdown 粗体（** / __）。
  //   「There are now **N** self-checks」这种数字和名词之间夹着强调号的句式，
  //   不去掉就永远认不出来（实测漏过：那一行的总数从来没被核对过）。
  //   反引号**保留**（子集口径 `verify-*.mjs` 靠它认）。
  const norm = line.replace(/\*\*/g, '').replace(/__/g, '');
  const units = `(?:${COUNT_UNITS})`;
  const mjsGlob = '`verify-\\*\\.mjs`';
  const cjsGlob = '`verify-client-load\\.cjs`';
  // 一处匹配里，**数字**的位置（用来判断引号 / 举例 / 变化量）
  const numAt = (m) => {
    const at = m.index + m[0].indexOf(m[1]);
    return { start: at, end: at + m[1].length };
  };
  const skip = (m) => {
    const n = numAt(m);
    if (isDeltaCount(norm, n.start)) return true;
    return isExampleOrLegend(norm, m.index, m.index + m[0].length, n.start, n.end);
  };

  // ① 中文：N 条 / 个 / 项 / 支 自检（被数的对象也可能是「自检脚本」）
  for (const m of norm.matchAll(new RegExp(`(\\d+)\\s*${units}\\s*(?:全部\\s*)?(?:自检|自檢)(?:脚本|腳本)?`, 'g'))) {
    if (skip(m)) continue;
    push('total', Number(m[1]));
  }
  // ② 英文：N self-checks
  for (const m of norm.matchAll(/(\d+)\s+self-?checks?\b/gi)) push('total', Number(m[1]));
  // ③ 子集：N 个/条 `verify-*.mjs`
  for (const m of norm.matchAll(new RegExp(`(\\d+)\\s*${units}?\\s*${mjsGlob}`, 'g'))) push('mjs', Number(m[1]));
  // ④ 子集：N 个/条 `verify-client-load.cjs`
  for (const m of norm.matchAll(new RegExp(`(\\d+)\\s*${units}?\\s*${cjsGlob}`, 'g'))) push('cjs', Number(m[1]));
  // ⑤ 「自检」在前、后面跟「N 条」（历史快照常这么写）
  //    ★ 这里只认「条 / 條」：把「个 / 项」也算进来的话，
  //      「自检通过（1 个包）」这种句子会被误抓（实测踩过）。
  //    ★ 中间隔的字**不超过 8 个**、且数字前面不是「从 / 由」——
  //      否则「自检脚本把缓存从 N 条写成 M 条」这种句子会被误抓。
  for (const m of norm.matchAll(/(?:自检|自檢)[^。；;]{0,8}?(\d+)\s*(?:条|條)/g)) {
    if (skip(m)) continue;
    push('total', Number(m[1]));
  }
  // ⑥ 「自检」在前、后面跟「N/M」（比如「自检：**25/25 全过**」）
  for (const m of norm.matchAll(/(?:自检|自檢)[^。；;]{0,16}?(\d+)\s*\/\s*(\d+)/g)) {
    if (skip(m)) continue;
    push('total', Number(m[1]));
  }
  // ⑦ 「共 N 条」——**本行提到自检 / verify 文件时才算数**
  //    （「共 N 个导出」这种讲的是别的东西，不算）
  if (/自检|自檢|self-?check|verify-\*\.mjs|verify-client-load|run-all-checks|npm\s+test/i.test(norm)) {
    for (const m of norm.matchAll(new RegExp(`共\\s*\\**\\s*(\\d+)\\s*\\**\\s*(?:条|條)`, 'g'))) {
      if (skip(m)) continue;
      push('total', Number(m[1]));
    }
  }
  // ⑧ ★「自检」在前、中间只隔着「共 / 一共 / 有 / 是 …」这类连接词、后面跟「N 个 / 项 / 支」
  //    （「自检脚本一共 N 个」「自检一共 N 条」这种写法）
  const filler = '(?:总共|一共|共计|共有|合计|总计|共|列有|仓库里|目录里|目前有|现在有|目前|现在|已经|已|到底|里|中|有|是|为|的|了|时)';
  for (const m of norm.matchAll(new RegExp(`(?:自检|自檢)(?:脚本|腳本)?\\s*(?:${filler}\\s*)*?(\\d+)\\s*${units}`, 'g'))) {
    if (skip(m)) continue;
    const obj = rightObject(norm, m.index + m[0].length);
    if (isKnownOtherObject(obj)) continue;   // 数的是别的东西
    push('total', Number(m[1]));
  }
  // ⑨ ★「自检总数 N」—— 没有量词后缀的写法
  //    ★ 「总数」与数字之间也可以隔着「是 / 为」（「自检总数是 N」）。
  for (const m of norm.matchAll(/(?:自检|自檢)(?:脚本|腳本)?\s*(?:总数|總數|数量|數量|个数|個數|条数|條數)\s*(?:是|为|為|[:：=])?\s*(\d+)/g)) {
    if (skip(m)) continue;
    push('total', Number(m[1]));
  }
  // ⑩ ★裸数字（这一行没写「自检」两个字）：
  //    只有当这一行**提到跑自检的那条命令**（npm test / run-all-checks）时才算数；
  //    「共 N 条」这种「总数」写法也放行（那个数必须**紧跟在「共」后面**、量词是「条 / 條」）。
  //    ★ 一行里数了好几样东西 ⇒ 那不是在报「自检总条数」（放过）。
  const counts = [...norm.matchAll(new RegExp(`(\\d+)\\s*${units}`, 'g'))];
  const unresolved = [];
  counts.forEach((m, i) => {
    const obj = rightObject(norm, m.index + m[0].length);
    if (SELF_CHECK_NOUN.test(obj)) return;      // 已经有专门口径认过了
    if (isKnownOtherObject(obj)) return;         // 数的是别的东西
    unresolved.push(i);
  });
  const mentionsRunner = /npm\s+test|run-all-checks/i.test(norm);
  const candidateIdx = [];
  if (mentionsRunner) candidateIdx.push(...unresolved);
  counts.forEach((m, i) => {
    if (!unresolved.includes(i)) return;
    if (!/共\s*\**\s*$/.test(norm.slice(0, m.index))) return;   // 必须紧跟在「共」后面
    if (!/(?:条|條)\s*$/.test(m[0])) return;                      // 只认「条 / 條」
    if (!candidateIdx.includes(i)) candidateIdx.push(i);
  });
  if (unresolved.length === 1 && candidateIdx.length === 1) {
    const m = counts[candidateIdx[0]];
    if (!skip(m)) push('total', Number(m[1]));
  }
  // ⑪ 「N 条是 `ls scripts/verify-*` 的清单」——取它前面最近的那个数字
  const globAt = norm.search(/ls\s+scripts\/verify-\*/);
  if (globAt >= 0) {
    const before = norm.slice(0, globAt);
    const nums = [...before.matchAll(/\d+/g)];
    if (nums.length) push('total', Number(nums[nums.length - 1][0]));
  }
  // ⑫ 「`scripts/` 下实际 N 条」——被数的对象就是 scripts/ 下的自检脚本。
  //    间隔里**不许含数字**（否则会跳过前面的数字去认后面的那个）；
  //    后面紧跟 `verify-*.mjs` 的不算（那是 .mjs 子集口径，交给 ③ 认）。
  for (const m of norm.matchAll(/scripts\/[^0-9。；;]{0,12}?(\d+)\s*(?:条|條|个|個)(?!\s*`?verify-\*)/g)) {
    push('total', Number(m[1]));
  }
  // ⑬ 「N 条」与磁盘上真实存在的文件一一对应 —— 被数的对象是磁盘上的自检脚本。
  //    数字与「与磁盘…」之间只允许夹右括号 / 右引号（夹左括号说明说的是别的东西）。
  for (const m of norm.matchAll(/(\d+)\s*(?:条|條|个|個)\s*[」』）)\]】》]{0,3}\s*(?:与|和)\s*(?:磁盘|disk)[^。；;]{0,14}?(?:文件|脚本|自检)/g)) {
    push('total', Number(m[1]));
  }
  // ⑭ ★「自检：N」「自检 = N」「自检为 N」「自检是 N」「自检一共 N」——
  //    「自检」在**前面**、数字**没有量词**（或量词在连接词后面）的写法。
  //    ★ 前面 ⑤⑧⑨ 都要求「条 / 個」或「总数」这类词 ⇒ 这几种说法以前认不出来。
  //    ★ 数字后面不许跟「/」（那是「N/M」口径，交给 ⑥）；「从 N 改成 M」交给 isDeltaCount。
  //    ★ 数的是**别的东西**（包 / 工具 / 文件……）⇒ 放过（同 ⑧）。
  const selfCheckLead = '(?:自检|自檢)(?:脚本|腳本)?\\s*(?:[:：=＝]|为|為|是|系|总共|一共|共计|共有|合计|总计|共|列有|有)\\s*(\\d+)(?!\\d)(?!\\s*\\/)\\s*(?:条|條|个|個|项|項|支|只|枚)?';
  for (const m of norm.matchAll(new RegExp(selfCheckLead, 'g'))) {
    if (skip(m)) continue;
    const obj = rightObject(norm, m.index + m[0].length);
    // ★ 数的是**时间 / 次数**而不是条数（「自检是 N 秒」这种）⇒ 放过。
    if (/^(?:秒|分钟|小时|天|毫秒|周|年|次|遍|回)/.test(obj)) continue;
    if (isKnownOtherObject(obj)) continue;   // 数的是别的东西
    push('total', Number(m[1]));
  }
  // ⑮ ★**不带反引号**的子集口径：「N 个 verify-*.mjs」「M 个 verify-client-load.cjs」。
  //    ★ ③④ 只认带反引号的写法；不带反引号时 ⑩ 会把它当成「已经有专门口径认过了」而放过 ⇒ 漏核。
  for (const m of norm.matchAll(new RegExp(`(\\d+)\\s*${units}?\\s*verify-\\*\\.mjs`, 'g'))) push('mjs', Number(m[1]));
  for (const m of norm.matchAll(new RegExp(`(\\d+)\\s*${units}?\\s*verify-client-load\\.cjs`, 'g'))) push('cjs', Number(m[1]));
  // ⑯ ★「N 个 verify 脚本」—— 被数的是「verify 脚本」这一族（不是某个具体文件）。
  for (const m of norm.matchAll(new RegExp(`(\\d+)\\s*${units}?\\s*verify\\s*(?:脚本|腳本|文件)`, 'g'))) {
    const obj = rightObject(norm, m.index + m[0].length);
    if (isKnownOtherObject(obj)) continue;
    push('total', Number(m[1]));
  }
  // 同一行、同一个口径、同一个数字只算一次
  const seen = new Set();
  return claims.filter((c) => {
    const key = `${c.kind}:${c.n}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}


/** 行内就写明「这是历史快照」的标记（放过规则按标记判断，不按行号）。 */
const HISTORICAL_LINE_MARKERS = /当时|那時|當時|快照|历史快照|歷史快照|at the time|historically|back then/i;
/** 文件名就写明「这是某一次的历史记录」的标记（带日期的交接 / 实测 / CHANGELOG）。 */
const HISTORICAL_FILE_MARKERS = /\d{4}-\d{2}-\d{2}|changelog|snapshot/i;

/**
 * §6.1 清单对照：docs/arch-review.md 里「N 条自检各自覆盖什么」那张表，
 * 必须与真实清单**逐条一一对应**（只比个数会漏掉「多一个 / 少一个 / 名字写错」）。
 */
function checkArchReviewTable(realList) {
  const file = path.join(ROOT, 'docs', 'arch-review.md');
  if (!fs.existsSync(file)) {
    return { ok: false, reason: 'docs/arch-review.md 不存在 —— §6.1 清单没法核对' };
  }
  const lines = readText(file).split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const heading = /^(#{2,4})\s*(.*)$/.exec(lines[i]);
    if (!heading) continue;
    const title = heading[2].trim();
    if (/^6\.1\b/.test(title) || /各自覆盖什么/.test(title)) { start = i; break; }
  }
  if (start < 0) {
    return { ok: false, reason: 'docs/arch-review.md 里找不到 §6.1 小节 —— 清单没法核对' };
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^#{1,4}\s/.test(lines[i])) { end = i; break; }
  }
  const listed = new Set();
  for (const line of lines.slice(start, end)) {
    for (const m of line.matchAll(/`(verify-[A-Za-z0-9._-]+\.(?:mjs|cjs))`/g)) listed.add(m[1]);
  }
  if (listed.size === 0) {
    return { ok: false, reason: '§6.1 小节里一条脚本名都没扫到 —— 清单没法核对' };
  }
  const missing = realList.filter((name) => !listed.has(name));
  const extra = [...listed].filter((name) => !realList.includes(name));
  return {
    ok: missing.length === 0 && extra.length === 0,
    listed: [...listed],
    missing,
    extra,
    section: `${start + 1}-${end}`,
  };
}

/* =====================================================================
 * ★ 守卫组：文档条数守卫**自己的**关键检查
 *
 * 为什么要「每一条都单独成函数」：
 *   守卫自己的检查是可以被摘掉的 —— 把调用它的那一行注释掉，守卫就少查一样东西，
 *   而它自己还全绿（假绿）。所以每条关键检查都必须：
 *     ① 有自己的名字（能被「源码自检」按符号找到）；
 *     ② 有一个明确的调用点（调用点被删 ⇒ selfCheckIntegrity() 当场判红）；
 *     ③ 跑不起来时给出**干净的 FAIL**，不是抛异常把整个脚本带崩。
 * ================================================================== */

/**
 * ② Markdown 那半边：**一个文档都没扫到** ⇒ 判红。
 * ★ 以前只有「真实清单是空的」那条下界断言；Markdown 扫不到文件时那半边整个不干活，
 *   守卫却照样 exit 0 —— 假绿。
 */
function guardMarkdownScanNotEmpty(mdFiles) {
  if (!Array.isArray(mdFiles)) {
    return { ok: false, reason: 'Markdown 扫描结果不是一个列表 —— 守卫已失效' };
  }
  if (mdFiles.length === 0) {
    return { ok: false, reason: '一个 Markdown 文档都没扫到 —— 文档条数守卫已失效（扫描规则坏了，或仓库里没有文档）' };
  }
  return { ok: true, reason: null };
}

/**
 * ① 非 Markdown 那半边：**一个文件都没扫到** ⇒ 判红。
 * ★ 非 .md 的注释（CI 脚本 / 源码文件头）里同样写着条数声明；那半边扫不到文件时，
 *   守卫却照样 exit 0 —— 假绿。
 */
function guardNonMdScanNotEmpty(nonMdFiles) {
  if (!Array.isArray(nonMdFiles)) {
    return { ok: false, reason: '非 Markdown 扫描结果不是一个列表 —— 守卫已失效' };
  }
  if (nonMdFiles.length === 0) {
    return { ok: false, reason: '一个非 Markdown 文件都没扫到 —— 非 Markdown 注释里的条数声明没人核对，守卫已失效' };
  }
  return { ok: true, reason: null };
}

/**
 * ③ §6.1 清单对照：**空结果不算通过**。
 * ★ 以前调用方只读 `table.reason` 与 `table.listed`：对照检查一旦什么都不返回
 *   （或者返回一个空壳），那一整块 if 全部跳过 ⇒ 守卫不吭声 ⇒ 假绿。
 */
function guardArchTableCompared(table, realList) {
  if (!Array.isArray(realList) || realList.length === 0) {
    return { ok: false, reason: '真实清单是空的 —— §6.1 清单没法核对（守卫已失效）' };
  }
  if (!table || typeof table !== 'object') {
    return { ok: false, reason: '§6.1 清单对照没跑起来（没返回结果）—— 守卫已失效' };
  }
  if (table.reason) {
    return { ok: false, reason: table.reason };
  }
  if (!Array.isArray(table.listed) || table.listed.length === 0) {
    return { ok: false, reason: '§6.1 清单对照一条脚本名都没给出来 —— 空结果不算通过，守卫已失效' };
  }
  if (!Array.isArray(table.missing) || !Array.isArray(table.extra)) {
    return { ok: false, reason: '§6.1 清单对照没给出逐条差异（缺 missing / extra）—— 守卫已失效' };
  }
  if (table.ok !== true && table.missing.length === 0 && table.extra.length === 0) {
    return { ok: false, reason: '§6.1 清单对照没通过，但也没指出差在哪 —— 守卫已失效' };
  }
  return { ok: true, reason: null };
}

/**
 * ④ 守卫自己那条「自证完整」检查**跑不起来 / 没给出结论**时 ⇒ 干净的 FAIL（不是崩）。
 * ★ 它只**验结论**，不自己再去调一次那条检查 ——
 *   「哪些关键守卫的调用点还在」的那次调用必须**就地**发生（见 checkDocCounts），
 *   否则中间那层一被摘掉，就再没人发现别人被摘掉了（假绿）。
 * ★ 跑不起来时给出**干净的 FAIL**，而不是抛 ReferenceError 让整个脚本带栈崩掉 ——
 *   读日志的人得看到「这条守卫失效了」，不是一屏堆栈。
 */
function guardSelfCheckAlive(integrity) {
  let reason = null;
  if (!integrity || typeof integrity !== 'object') {
    reason = '自证完整检查没给出结论 —— 这条守卫失效了';
  } else if (integrity.ok !== true) {
    reason = integrity.reason || '自证完整检查没通过，也没给出原因 —— 这条守卫失效了';
  }
  return { ok: reason === null, reason };
}

/**
 * ⑤ 非 .md 扫描的后缀表**不许被悄悄改小**。
 * ★ 少一种后缀 = 那一类文件里的条数声明没人核对，而守卫还装作全都核对过了。
 */
function guardNonMdExtCoverage() {
  const missing = REQUIRED_NON_MD_SCAN_EXT.filter((ext) => !NON_MD_SCAN_EXT.has(ext));
  if (missing.length) {
    return { ok: false, reason: `非 Markdown 扫描的后缀表漏了 ${missing.length} 个：${missing.join('、')} —— 那一类文件的条数声明就没人核对了` };
  }
  return { ok: true, reason: null };
}

/**
 * ⑥ 已知句式样本（**钉死一份清单**）。
 * ★ 谁把 extractCountClaims() 里的某条句式删了，guardSentencePatterns() 当场判红。
 * ★ ★ 这里只钉住「**已经知道的**说法」；说法是无穷的，**这份清单不代表穷尽**。
 *   还没覆盖到的说法见交付说明（不假装穷尽）。
 */
const SENTENCE_PATTERN_SAMPLES = [
  ['本插件现在有 41 条自检', 'total', 41],
  ['41 条自检脚本', 'total', 41],
  ['There are now 41 self-checks', 'total', 41],
  ['共 41 条自检', 'total', 41],
  ['自检：**41/41 全过**', 'total', 41],
  ['自检总数 41', 'total', 41],
  ['自检脚本一共 41 个', 'total', 41],
  ['自检：41', 'total', 41],
  ['自检 = 41', 'total', 41],
  ['自检为 41', 'total', 41],
  ['自检是 41', 'total', 41],
  ['自检总共 41', 'total', 41],
  ['自检脚本：41 个', 'total', 41],
  ['自检总数是 41', 'total', 41],
  ['41 个 verify-*.mjs', 'mjs', 41],
  ['2 个 verify-client-load.cjs', 'cjs', 2],
  ['41 个 verify 脚本', 'total', 41],
];

/** 反向样本：这些说法**不该**被当成「声明当前条数」（认错了就是误红）。 */
const SENTENCE_PATTERN_NEGATIVE_SAMPLES = [
  '例如 5 条自检',
  '自检通过（41 个包）',
  '本插件有 3 个导出',
];

/**
 * ⑥ 句式覆盖自检：上面那两份样本必须**条条对得上**。
 * ★ 正向样本认不出来 = 句式被删了；反向样本被认出来 = 句式认得太宽（会误红）。
 */
function guardSentencePatterns() {
  const bad = [];
  for (const [text, kind, n] of SENTENCE_PATTERN_SAMPLES) {
    const found = extractCountClaims(text, {});
    if (!found.some((c) => c.kind === kind && c.n === n)) {
      bad.push(`${text}（期望 ${kind}=${n}，实际 ${JSON.stringify(found)}）`);
    }
  }
  for (const text of SENTENCE_PATTERN_NEGATIVE_SAMPLES) {
    const found = extractCountClaims(text, {});
    if (found.length) {
      bad.push(`${text}（不该算声明，却认出了 ${JSON.stringify(found)}）`);
    }
  }
  if (bad.length) {
    return { ok: false, reason: `句式覆盖不对：${bad.length} 个已知句式没被认对 —— ${bad.join('；')}` };
  }
  return { ok: true, reason: null };
}

/**
 * 文档条数守卫：文档里写的自检条数 == 磁盘上真实条数。
 * @returns {{ok:boolean, failures:string[]}}
 */
/**
 * 入口文档必须指向脚本输出（**不许再写死条数**）。
 *
 * ★ 2026-12-13（t23）机制修正：以前「条数写死 16 处」，每加一条自检就要改 16 个文件。
 *   ⇒ 判据换成：入口文档里必须有这句指针（`--counts`），条数以脚本输出为准。
 *   ★ 这不是放宽：数字若又被人写回去，下面的逐处核对照旧会红（防回潮）。
 *
 * @returns {{ok: boolean, reasons: string[]}}
 */
function guardCountPointer() {
  const token = 'verify-artifact-freshness.mjs --counts';
  const required = ['README.md', 'docs/README.zh.md', 'CONTRIBUTING.md'];
  const reasons = [];
  for (const rel of required) {
    let text = '';
    try { text = fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch { reasons.push(`读不到 ${rel}（指针没法核对）`); continue; }
    if (!text.includes(token)) {
      reasons.push(`${rel} 里没有条数指针（应写「条数以 \`node scripts/${token}\` 的输出为准」，而不是写死数字）`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * README 的「单跑某一条」清单必须与真实清单**逐名一致**。
 *
 * ★ 为什么按名字而不是按数字：数字会漂（加一条自检就全错），名字不会 ——
 *   少列一条 / 多列一条都能当场指出来。
 *
 * @param {string} rel 相对路径（README.md / docs/README.zh.md）
 * @param {string[]} realList 真实清单
 * @returns {{ok: boolean, listed: number, reasons: string[]}}
 */
function checkReadmeList(rel, realList) {
  const reasons = [];
  let text = '';
  try { text = fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch { return { ok: false, listed: 0, reasons: [`读不到 ${rel}（清单没法核对）`] }; }
  const lines = text.split(/\r?\n/);
  // 清单起点：中文/英文两种说法（运行时发现，不写死整句）。
  const startMarker = rel.includes('.zh.') ? '要单跑某一条' : 'To run one on its own';
  const start = lines.findIndex((line) => line.includes(startMarker));
  if (start < 0) return { ok: false, listed: 0, reasons: [`${rel}：找不到清单起点（${startMarker}）`] };
  let i = start;
  while (i < lines.length && !/^\s*```/.test(lines[i])) i += 1;
  if (i >= lines.length) return { ok: false, listed: 0, reasons: [`${rel}：清单起点之后没有代码块`] };
  i += 1;
  const listed = new Set();
  for (; i < lines.length && !/^\s*```/.test(lines[i]); i += 1) {
    const m = lines[i].match(/node\s+scripts\/(verify-[\w.-]+\.mjs|verify-client-load\.cjs)/);
    if (m) listed.add(m[1]);
  }
  const missing = realList.filter((name) => !listed.has(name));
  const extra = [...listed].filter((name) => !realList.includes(name));
  if (missing.length) reasons.push(`${rel} 的清单少列 ${missing.length} 条：${missing.join('、')}`);
  if (extra.length) reasons.push(`${rel} 的清单多列 ${extra.length} 条（磁盘上不存在）：${extra.join('、')}`);
  return { ok: reasons.length === 0, listed: listed.size, reasons };
}

function checkDocCounts() {
  const failures = [];
  console.log('== 文档条数守卫：文档里写的自检条数 == 磁盘上真实条数 ==');
  console.log('');

  // —— 真实数字（唯一真相）——
  const realList = enumerateSelfChecks();
  const truth = {
    total: realList.length,
    mjs: realList.filter((n) => n.endsWith('.mjs')).length,
    cjs: realList.filter((n) => n.endsWith('.cjs')).length,
  };
  console.log(`真实清单（口径与 run-all-checks.mjs 一致）：${truth.total} 条（${truth.mjs} 个 verify-*.mjs + ${truth.cjs} 个 verify-client-load.cjs）`);

  // —— 口径有没有漂（运行器选的 / 交叉核对推的 / 这守卫自己算的，三方必须一样）——
  const runner = runnerEnumerationVerdict();
  console.log(`枚举口径与 run-all-checks.mjs 一致：${runner.ok ? '是' : '否'}`);
  if (!runner.ok) {
    console.log(`  [FAIL] ${runner.reason}`);
    failures.push(runner.reason);
  }
  if (truth.total === 0) {
    const reason = '真实清单算出来是空的 —— 守卫已失效';
    console.log(`  [FAIL] ${reason}`);
    failures.push(reason);
  }

  // —— 守卫自己那条检查还在不在（自证完整：被人摘掉就判红）——
  // ★ 两条路互相兜底，谁被摘掉另一条都还在：
  //   ① selfCheckIntegrity() —— 「哪些关键守卫的调用点还在」的唯一真相。
  //      ★ 它**就地**调（不经中间函数）：走中间函数的话，中间那层一被摘掉，
  //        就再没人发现别人被摘掉了（假绿）。
  //   ② guardSelfCheckAlive() —— 验 ① 的结论；① 自己跑不起来（定义被删 ⇒
  //      ReferenceError）时给出**干净的 FAIL**，而不是让整个脚本带栈崩掉
  //      （读日志的人得看到「这条守卫失效了」，不是一屏堆栈）。
  let integrity = { ok: true, reason: null };
  let integritySafe = { ok: true, reason: null };
  try {
    integrity = selfCheckIntegrity();
    integritySafe = guardSelfCheckAlive(integrity);
  } catch (error) {
    integritySafe = { ok: false, reason: `自证完整检查跑不起来：${error.message} —— 这条守卫失效了（不是脚本坏了）` };
  }
  console.log(`守卫自身的关键检查仍在：${integrity.ok && integritySafe.ok ? '是' : '否'}`);
  for (const r of [integrity, integritySafe]) {
    if (!r.ok && !failures.includes(r.reason)) {
      console.log(`  [FAIL] ${r.reason}`);
      failures.push(r.reason);
    }
  }

  // —— ⑤ 非 .md 扫描的后缀表不许被悄悄改小 ——
  const extGuard = guardNonMdExtCoverage();
  console.log(`非 Markdown 扫描的后缀表完整：${extGuard.ok ? '是' : '否'}`);
  if (!extGuard.ok) {
    console.log(`  [FAIL] ${extGuard.reason}`);
    failures.push(extGuard.reason);
  }

  // —— ⑥ 句式覆盖自检（钉死的样本必须条条认对）——
  const sentenceGuard = guardSentencePatterns();
  console.log(`句式覆盖自检：${sentenceGuard.ok ? '通过' : '不过'}`);
  if (!sentenceGuard.ok) {
    console.log(`  [FAIL] ${sentenceGuard.reason}`);
    failures.push(sentenceGuard.reason);
  }

  // —— 逐处核对「声称条数」——
  const claims = [];
  const { files: mdFiles, anomalies } = collectMarkdownFiles(ROOT);
  // 路径叫 X.md 但不是普通文件（目录 / 坏链接）⇒ 同样「没法核对」，判红
  for (const a of anomalies) {
    const reason = `${a.rel}：${a.reason} —— 这一份文档没法核对，不许当没事发生`;
    console.log(`  [FAIL] ${reason}`);
    failures.push(reason);
  }
  // ★ 非 .md 文件也一样要核对：CI 脚本的注释、源码的文件头注释里都写着条数声明。
  const nonMdFiles = collectNonMdFiles(ROOT);
  console.log(`（扫描面：${mdFiles.length} 个 Markdown 文档 + ${nonMdFiles.length} 个非 Markdown 文件的注释）`);
  // ★ ② Markdown 那半边**一个文件都没扫到** ⇒ 判红。
  //   以前只有「真实清单是空的」那条下界断言；Markdown 扫不到文件时那半边整个不干活，
  //   守卫却照样 exit 0 —— 假绿。
  const mdGuard = guardMarkdownScanNotEmpty(mdFiles);
  if (!mdGuard.ok) {
    console.log(`  [FAIL] ${mdGuard.reason}`);
    failures.push(mdGuard.reason);
  }
  // ★ ① 非 Markdown 那半边**一个文件都没扫到** ⇒ 判红。
  const nonMdGuard = guardNonMdScanNotEmpty(nonMdFiles);
  if (!nonMdGuard.ok) {
    console.log(`  [FAIL] ${nonMdGuard.reason}`);
    failures.push(nonMdGuard.reason);
  }
  const targets = [
    ...mdFiles.map((abs) => ({ abs, kind: 'md' })),
    ...nonMdFiles.map((f) => ({ abs: f.abs, kind: f.kind })),
  ];
  for (const target of targets) {
    const rel = path.relative(ROOT, target.abs).replace(/\\/g, '/');
    const fileHistorical = HISTORICAL_FILE_MARKERS.test(path.basename(target.abs));
    let lines;
    try {
      lines = candidateLines(target.abs, target.kind);
    } catch (error) {
      // ★ 读不到就判红，**不许静默跳过**：跳过等于「这一份文件没被核对」，
      //   而守卫却装作全都核对过了 —— 那是**假绿**（实测踩过：让某个 md 读不出来，
      //   再把它的条数改错，守卫照样全绿）。
      const reason = `读不到 ${rel}：${error.message} —— 这一份文件没被核对，不许当没事发生`;
      console.log(`  [FAIL] ${reason}`);
      failures.push(reason);
      continue;
    }
    for (const cand of lines) {
      const found = extractCountClaims(cand.text, { inFence: cand.inFence });
      if (!found.length) continue;
      const historical = fileHistorical || HISTORICAL_LINE_MARKERS.test(cand.text);
      for (const c of found) {
        claims.push({ rel, lineNo: cand.line, text: cand.text.trim(), kind: c.kind, n: c.n, historical });
      }
    }
  }

  console.log('');
  console.log(`逐处核对（文档声称的条数 vs 真实数字，共扫到 ${claims.length} 处声明）：`);
  const kindLabel = {
    total: '自检总条数',
    mjs: 'verify-*.mjs 条数',
    cjs: 'verify-client-load.cjs 条数',
  };
  for (const c of claims) {
    const t = truth[c.kind];
    if (c.historical) {
      console.log(`  [放过·历史快照] ${c.rel}:${c.lineNo}  声称 ${c.n}（${kindLabel[c.kind]}）  真实 ${t}`);
      console.log(`      原文：${c.text.slice(0, 160)}`);
      continue;
    }
    if (c.n === t) {
      console.log(`  [对得上] ${c.rel}:${c.lineNo}  声称 ${c.n}（${kindLabel[c.kind]}）  真实 ${t}`);
      continue;
    }
    const reason = `${c.rel}:${c.lineNo} 声称 ${c.n} 条（${kindLabel[c.kind]}），真实是 ${t} 条`;
    console.log(`  [FAIL] ${reason}`);
    console.log(`      原文：${c.text.slice(0, 200)}`);
    failures.push(reason);
  }

  // —— 守卫自己不许瞎掉（2026-12-13 t23：条数改成**以脚本输出为准**）——
  //   ★ 为什么不再要求「文档里必须写数字」：每加一条自检就要改 16 个文件，
  //     那是**机制缺陷**（写死的数字迟早写错，且改漏一处就变成假话）。
  //   ⇒ 现在要求的是**指针**：入口文档必须指向脚本输出（不许再写死数字）。
  //     数字若又被人写回去 ⇒ 下面那一段照旧逐处核对（防回潮）。
  const pointer = guardCountPointer();
  console.log(`条数指针（入口文档指向脚本输出，不写死数字）：${pointer.ok ? '在' : '缺'}`);
  if (!pointer.ok) {
    for (const reason of pointer.reasons) {
      console.log(`  [FAIL] ${reason}`);
      failures.push(reason);
    }
  }
  if (claims.length === 0) {
    // ★ 连历史快照都没有 ⇒ 扫描规则坏了（历史文档里不可能一条都没有）。
    const reason = '一处「声称条数」的行都没扫到（连历史快照都没有）—— 守卫已失效（扫描规则坏了）';
    console.log(`  [FAIL] ${reason}`);
    failures.push(reason);
  }

  // —— §6.1 清单逐条一一对应 ——
  console.log('');
  console.log('§6.1 清单对照（docs/arch-review.md）：');
  const table = checkArchReviewTable(realList);
  // ★ ③ 空结果**不算通过**：对照检查没跑起来 / 没给出任何脚本名 / 缺逐条差异，一律判红。
  //   （改前这里只读 table.reason 与 table.listed：对照检查一旦什么都不返回，
  //     下面那一整块 if 全部跳过 ⇒ 守卫不吭声 ⇒ 假绿。）
  const tableGuard = guardArchTableCompared(table, realList);
  if (!tableGuard.ok) {
    console.log(`  [FAIL] ${tableGuard.reason}`);
    failures.push(tableGuard.reason);
  }
  if (table && Array.isArray(table.listed) && table.listed.length) {
    console.log(`  小节范围：第 ${table.section} 行；表里列了 ${table.listed.length} 条，真实清单 ${realList.length} 条`);
    const missing = Array.isArray(table.missing) ? table.missing : [];
    const extra = Array.isArray(table.extra) ? table.extra : [];
    if (missing.length) {
      const reason = `§6.1 的表少列 ${missing.length} 条：${missing.join('、')}`;
      console.log(`  [FAIL] ${reason}`);
      failures.push(reason);
    }
    if (extra.length) {
      const reason = `§6.1 的表多列 ${extra.length} 条（磁盘上不存在）：${extra.join('、')}`;
      console.log(`  [FAIL] ${reason}`);
      failures.push(reason);
    }
    if (!missing.length && !extra.length) {
      console.log('  逐条一一对应：通过');
    }
  }

  // —— README 清单逐名核对（2026-12-13 t23：判据从「数字相等」升级成「逐名一致」）——
  console.log('');
  console.log('README 清单对照（README.md / docs/README.zh.md）：');
  for (const rel of ['README.md', 'docs/README.zh.md']) {
    const listCheck = checkReadmeList(rel, realList);
    if (!listCheck.ok) {
      for (const reason of listCheck.reasons) {
        console.log(`  [FAIL] ${reason}`);
        failures.push(reason);
      }
      continue;
    }
    console.log(`  ${rel}：列了 ${listCheck.listed} 条，与真实清单逐名一致（缺 0 / 多 0）`);
  }

  console.log('');
  if (failures.length) {
    console.log(`结论：不过 —— 文档条数守卫有 ${failures.length} 处对不上（详见上面 [FAIL] 行）`);
    return { ok: false, failures };
  }
  console.log('结论：通过 —— 文档里写的自检条数与磁盘上真实条数一致');
  return { ok: true, failures };
}


/**
 * 变异自测（--doc-mutate）：三种「把文档改错」都必须红。
 *
 * ★ 2026-12-13（t23）：判据升级成「逐名一致」之后，必须证明它**真的会红** ——
 *   否则「守卫在」只是句空话。
 *   ① 把一个**错数字**写回文档（防回潮：数字若又写回来，必须与真实条数一致）
 *   ② 从 §6.1 表里删掉一行（清单必须与磁盘逐名一致）
 *   ③ 从 README 清单里删掉一行（同上）
 *   ★ 注入只在临时副本里做（仓复制一份），真仓一个字不改；跑完即删。
 */
function docMutate() {
  // os / fs / path 都在文件头 import 过了（ESM 里没有 require）。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-doc-mutate-'));
  const skip = new Set(['node_modules', '.git', '.agents', '.agent-teams', 'dist', 'build', 'coverage']);
  const copyDir = (src, dst) => {
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const s = path.join(src, entry.name);
      const d = path.join(dst, entry.name);
      if (entry.isDirectory()) { fs.mkdirSync(d, { recursive: true }); copyDir(s, d); }
      else if (entry.isFile()) fs.copyFileSync(s, d);
    }
  };
  const results = [];
  try {
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    copyDir(ROOT, repo);
    const script = path.join(repo, 'scripts', 'verify-artifact-freshness.mjs');
    const runGuard = () => spawnSync(process.execPath, [script, '--doc-counts'], { windowsHide: true, encoding: 'utf8', cwd: repo, timeout: 300000 });

    // ① 写回一个错数字
    {
      const file = path.join(repo, 'CONTRIBUTING.md');
      const original = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, original + '\n<!-- 变异注入：写回一个错数字 -->\n自检一共 999 条。\n', 'utf8');
      const r = runGuard();
      const out = (r.stdout || '') + (r.stderr || '');
      results.push({ name: '① 写回一个错数字（999 条）', red: r.status !== 0 && out.includes('[FAIL]'), status: r.status });
      fs.writeFileSync(file, original, 'utf8');
    }
    // ② §6.1 表删一行
    {
      const file = path.join(repo, 'docs', 'arch-review.md');
      const original = fs.readFileSync(file, 'utf8');
      const lines = original.split(/\r?\n/);
      const idx = lines.findIndex((line) => /^\|\s*`verify-[^`]+\.(mjs|cjs)`/.test(line));
      if (idx >= 0) lines.splice(idx, 1);
      fs.writeFileSync(file, lines.join('\n'), 'utf8');
      const r = runGuard();
      const out = (r.stdout || '') + (r.stderr || '');
      results.push({ name: '② §6.1 表删一行', red: r.status !== 0 && out.includes('少列'), status: r.status });
      fs.writeFileSync(file, original, 'utf8');
    }
    // ③ README 清单删一行
    {
      const file = path.join(repo, 'README.md');
      const original = fs.readFileSync(file, 'utf8');
      const lines = original.split(/\r?\n/);
      // ★ 必须删**清单块里面**的那一行：清单块之前的示例里也有 verify-* 命令，
      //   删那里不影响清单 ⇒ 守卫不该红（实测踩过：第一版删的是块外的行，假绿）。
      const marker = lines.findIndex((line) => line.includes('To run one on its own'));
      let fence = marker;
      while (fence >= 0 && fence < lines.length && !/^\s*```/.test(lines[fence])) fence += 1;
      let idx = -1;
      if (fence >= 0 && fence < lines.length) {
        for (let k = fence + 1; k < lines.length && !/^\s*```/.test(lines[k]); k += 1) {
          if (/node\s+scripts\/verify-[\w.-]+\.mjs/.test(lines[k])) { idx = k; break; }
        }
      }
      if (idx >= 0) lines.splice(idx, 1);
      fs.writeFileSync(file, lines.join('\n'), 'utf8');
      const r = runGuard();
      const out = (r.stdout || '') + (r.stderr || '');
      results.push({ name: '③ README 清单删一行', red: r.status !== 0 && out.includes('少列'), status: r.status });
      fs.writeFileSync(file, original, 'utf8');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('== 变异自测：把文档改错，看条数/清单守卫会不会当场变红 ==');
  let bad = 0;
  for (const r of results) {
    console.log(`  [${r.red ? '过' : '不过'}] ${r.name} —— 守卫退出码 ${r.status}`);
    if (!r.red) bad += 1;
  }
  console.log('');
  if (bad === 0) {
    console.log(`变异自测：${results.length} 处改坏全部被抓住（每一处都当场变红）。`);
    process.exit(0);
  }
  console.log(`变异自测：${bad}/${results.length} 处改坏没被抓住 —— 守卫漏了。`);
  process.exit(1);
}

function main() {
  console.log('== verify-artifact-freshness：产物里的包判定表是不是最新的 ==');
  console.log(`磁盘文件：${ownershipPath}`);
  console.log(`修法（产物过期时跑这条）：${FIX_COMMAND}`);
  console.log('');

  // ★ 这份脚本还管第二件事：文档里写的自检条数 == 磁盘上真实条数。
  //   放在最前面跑，是为了让它的报告**一定**出现在输出里（后面任何一步红了，
  //   人也能看到文档条数这边到底对不对）。
  const docGuard = checkDocCounts();
  console.log('');

  // ★ 再补一道更严的判据：让构建脚本自己回答「产物是不是和当前源码一致」。
  //   上面那道只比「包判定表指纹」——只改了别的代码（比如加个过滤逻辑）它照样通过，
  //   设置页会安静地用旧产物。实测踩过一次：index.js 改了、client.js 没重建，
  //   自检全绿而 --check 报过期。
  {
    const r = spawnSync(process.execPath, [path.join(HERE, 'build-settings-client.mjs'), '--check'], { windowsHide: true, encoding: 'utf8' });
    if (r.status !== 0) {
      console.log('源码一致性：不过 —— 产物与当前源码不一致（build --check 退出码 ' + r.status + '）');
      const detail = ((r.stderr || '') + (r.stdout || '')).trim();
      if (detail) console.log(detail);
      console.log('修法：' + FIX_COMMAND);
      process.exit(1);
    }
    console.log('源码一致性：通过（build --check 退出码 0）');
    console.log('');
  }

  const disk = readDisk();
  printDisk(disk);
  console.log('');

  let runtimeAhead = 0; // 判定表比产物新（运行期数据，只提示）
  let unverifiable = 0; // 有一边没指纹（没法核对，不是过期）
  let broken = 0;       // 检查本身跑不通

  for (const artifact of ARTIFACTS) {
    console.log(`产物：${artifact.rel}（${artifact.label}）`);
    const meta = readArtifact(artifact.file);
    if (!meta.exists) {
      console.log('  产物指纹：（产物文件不存在）');
      console.log('  产物烘焙时刻：（产物文件不存在 —— 判据只看指纹）');
      console.log('  产物判定表条数：（没有）');
    } else if (meta.broken) {
      console.log('  产物指纹：（读不了）');
      console.log('  产物烘焙时刻：（产物读不了 —— 判据只看指纹）');
      console.log('  产物判定表条数：（读不了）');
    }
    const verdict = printArtifact(meta, disk);
    if (verdict.status === 'runtime-ahead') runtimeAhead += 1;
    else if (verdict.status === 'unverifiable') unverifiable += 1;
    else if (verdict.status === 'error') broken += 1;
    console.log('');
  }

  // ★ t36：判定表比产物新**不判红**（它会随宿主实时重扫而变）。产物过期由上面的「源码一致性」判定。
  if (runtimeAhead > 0) {
    console.log(`提示：有 ${runtimeAhead} 个产物的判定表比磁盘旧 —— **不是产物过期，不判红**`);
    console.log('      判定表是宿主实时重扫出来的；页面运行时会用实时归属覆盖首帧。');
    console.log(`      想顺手刷新：${FIX_COMMAND}`);
  }
  if (broken > 0) {
    console.log(`结论：不过 —— 检查本身跑不通（${broken} 处读不了），没法证明产物是新的`);
    process.exit(1);
  }
  if (unverifiable > 0) {
    console.log('结论：通过但提醒 —— 有一边没有指纹，没法核对（**不是**过期）');
    console.log(`想让它可核对：跑一次 ${FIX_COMMAND} 把指纹烘进产物，再重扫一次判定表`);
    process.exit(0); // ★ 2026-12-08 用户拍板「改成自动数」：文档条数不一致只提醒，不判红
  }
  console.log(docGuard.ok
    ? '结论：通过 —— 产物与当前源码一致（确定性判据）'
    : '结论：通过但提醒 —— 产物是最新的；文档里写的自检条数与实际不一致（见上面「文档条数守卫」）');
  process.exit(0); // ★ 2026-12-08 用户拍板「改成自动数」：文档条数不一致只提醒，不判红
}

/**
 * 自证「真的能报过期」—— **反向变异**：改一个编译输入而不重建 ⇒ 必须红。
 *
 * ★ t36 改法：不再靠「改产物里的指纹」造过期（指纹不同已经不是过期了，
 *   那是运行期数据新鲜度）。现在**真的改一个编译输入**：
 *   在临时副本里往 lib/settings-page.js 加一行注释 ⇒ `build --check` 必须 exit 非 0；
 *   还原后再跑 ⇒ 必须 exit 0。
 *   只动临时目录里的副本，真仓一个字不改。
 */
function selftest() {
  console.log('== verify-artifact-freshness --selftest：改一个编译输入而不重建 ⇒ 必须红 ==');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-freshness-selftest-'));
  const runCheck = () => spawnSync(process.execPath, [path.join(tmp, 'scripts', 'build-settings-client.mjs'), '--check'], { windowsHide: true, encoding: 'utf8' });
  try {
    // ① 复制构建需要的输入与产物（不复制整仓：这几个就是全部输入）。
    for (const rel of [
      'lib/settings-page.js', 'lib/packages.js', 'lib/official-bundles.js', 'lib/policy.js',
      'lib/client.js', 'locale/zh.json', 'locale/en.json', 'docs/settings-preview.html',
      'scripts/build-settings-client.mjs', 'scripts/usage-raw.json',
    ]) {
      const from = path.join(ROOT, rel);
      if (!fs.existsSync(from)) continue;
      const to = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }

    const before = runCheck();
    console.log('① 副本原样（未改任何输入）→ build --check 退出码 ' + before.status);
    if (before.status !== 0) {
      console.log('  说明：副本基线就不是绿的 —— 真实仓库的产物本身就过期了，先跑一次构建再来自证。');
      console.log(((before.stderr || '') + (before.stdout || '')).trim().slice(0, 800));
      process.exit(1);
    }

    // ② 真改一个编译输入（加一行注释），不重建 ⇒ 必须红
    const inputFile = path.join(tmp, 'lib', 'settings-page.js');
    const original = fs.readFileSync(inputFile, 'utf8');
    fs.writeFileSync(inputFile, original + '\n// t36 selftest：故意改一个编译输入，不重建\n', 'utf8');
    const after = runCheck();
    const afterText = ((after.stderr || '') + (after.stdout || '')).trim();
    const flagged = after.status !== 0 && afterText.includes('产物过期');
    console.log('② 改了 lib/settings-page.js 一行、不重建 → build --check 退出码 ' + after.status
      + '；输出里点名「产物过期」：' + (afterText.includes('产物过期') ? '是' : '否'));

    // ③ 还原 ⇒ 必须回到绿
    fs.writeFileSync(inputFile, original, 'utf8');
    const restored = runCheck();
    console.log('③ 还原后 → build --check 退出码 ' + restored.status);

    const ok = flagged && restored.status === 0;
    console.log(ok
      ? '结论：通过 —— 改一个编译输入不重建会被判成过期；还原后回到绿（判定既能报错、又不是永远绿）'
      : '结论：不过 —— 判定没按预期区分「改了输入」和「没改」');
    process.exit(ok ? 0 : 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * 夹具：**宿主包数 168 vs 173**（真实踩到的那次）⇒ 不许红。
 *
 * 造两份 `tool-ownership.json`（verdicts 条数与指纹都不同），分别当「磁盘上的判定表」：
 *   ① 直接喂给 decide()：两档都必须判成 runtime-ahead（**不许**是 stale / error）；
 *   ② 端到端：把整份仓库复制到临时目录，用 DSH_HOME 指向夹具目录跑真实脚本 ⇒ 必须 exit 0。
 * 只动临时目录，真仓与真磁盘一个字节都不碰。
 */
function fixtures() {
  console.log('== verify-artifact-freshness --fixtures：宿主包数 168 vs 173 ⇒ 不许红 ==');
  const real = readArtifact(ARTIFACTS[0].file);
  if (!real.exists || real.broken || !real.fingerprint) {
    console.log('产物不可用（不存在/读不了/没有指纹），没法做夹具 —— 先跑一次 node scripts/build-settings-client.mjs');
    process.exit(1);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-freshness-fixtures-'));
  let allOk = true;
  try {
    const cases = [
      { label: '宿主包数 168', n: 168, fingerprint: 'fixture-fp-168' },
      { label: '宿主包数 173', n: 173, fingerprint: 'fixture-fp-173' },
    ];
    for (const c of cases) {
      const dir = path.join(tmp, 'home-' + c.n, 'storages', 'dsh-tool-visibility');
      fs.mkdirSync(dir, { recursive: true });
      const verdicts = {};
      for (let i = 0; i < c.n; i += 1) verdicts['pkg_' + i] = i % 3 === 0 ? 'owner' : (i % 3 === 1 ? 'absent' : 'unknown');
      const payload = { fingerprint: c.fingerprint, scannedAt: new Date().toISOString(), verdicts };
      const file = path.join(dir, 'tool-ownership.json');
      fs.writeFileSync(file, JSON.stringify(payload), 'utf8');

      const disk = readDisk(file);
      const verdict = decide(disk, real);
      const notRed = verdict.status !== 'stale' && verdict.status !== 'error';
      console.log(`  ${c.label}：磁盘指纹 ${disk.fingerprint} / 条数 ${disk.count} ⇒ 判定 ${verdict.status}（不判红：${notRed ? '是' : '否'}）`);
      if (!notRed) allOk = false;

      // 端到端：同一条结论在真实脚本上也必须成立（exit 0）
      const repoCopy = path.join(tmp, 'repo-' + c.n);
      fs.cpSync(ROOT, repoCopy, {
        recursive: true,
        filter: (src) => !['.git', '.agents', 'node_modules', '.agent-teams'].includes(path.basename(src)),
      });
      const r = spawnSync(process.execPath, [path.join(repoCopy, 'scripts', 'verify-artifact-freshness.mjs')], {
        windowsHide: true, encoding: 'utf8',
        env: { ...process.env, DSH_HOME: path.join(tmp, 'home-' + c.n) },
      });
      console.log(`    端到端（DSH_HOME 指向该夹具）：exit ${r.status}`);
      if (r.status !== 0) {
        allOk = false;
        console.log('    ' + ((r.stdout || '') + (r.stderr || '')).trim().split('\n').slice(-6).join('\n    '));
      }
    }
    console.log(allOk
      ? '结论：通过 —— 宿主包数从 168 变到 173，这条检查不红（它不再拿宿主实时状态当判据）'
      : '结论：不过 —— 宿主实时状态还在影响判定');
    process.exit(allOk ? 0 : 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv.includes('--counts')) {
  // ★ 只打印那一行（2026-12-13，t23）：文档里要引用的就是它 —— 条数以脚本输出为准。
  const list = enumerateSelfChecks();
  const mjs = list.filter((n) => n.endsWith('.mjs')).length;
  const cjs = list.filter((n) => n.endsWith('.cjs')).length;
  console.log(`自检条数：${list.length} 条（${mjs} 个 verify-*.mjs + ${cjs} 个 verify-client-load.cjs）`);
  process.exit(0);
} else if (process.argv.includes('--doc-mutate')) {
  // ★ 变异自测（2026-12-13，t23）：证明「条数/清单」这两道守卫真的咬得住。
  //   三种改坏方式都必须红；注入只在**临时副本**里做，真仓一个字不改。
  docMutate();
} else if (process.argv.includes('--doc-counts')) {
  // 只跑文档条数守卫（不碰产物新鲜度那套）。
  // 给「在临时副本上做正向证明」用：把仓库复制到临时目录、改坏副本里的数字，
  // 然后 `node <副本>/scripts/verify-artifact-freshness.mjs --doc-counts` 跑这一条。
  const result = checkDocCounts();
  process.exit(result.ok ? 0 : 1);
} else if (process.argv.includes('--fixtures')) {
  fixtures();
} else if (process.argv.includes('--selftest')) {
  selftest();
} else {
  main();
}
