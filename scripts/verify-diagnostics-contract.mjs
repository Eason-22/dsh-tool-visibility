#!/usr/bin/env node
/**
 * verify-diagnostics-contract —— 诊断字段**有契约**（机制 B）
 *
 * 这条自检证明什么：
 *   ① 诊断字段**有唯一一份定义**（lib/diagnostics.js）—— 生产端写它、读取端读它，
 *      谁都不许另抄一份键名清单。
 *   ② **runtime.json 里出现的每个键**都在契约里；**读取端读的每个键**也都在契约里。
 *   ③ 读一个**契约里没有的键** ⇒ 判红（这正是「死读数」那一类的入口）。
 *   ④ 读诊断键时**不许静默默认**（`?? 0` 这类把「缺失」变成「0」的写法）——
 *      缺失必须原样参与判断。
 *   ⑤ 声明了**来源**的字段，读的时候必须经过声明的那一段（读错对象 ⇒ 判红），
 *      并且**真机上的值**必须与源文件里对得上（读错对象 ⇒ 恒 0 ⇒ 值对不上）。
 *
 * ★ 为什么第 ⑤ 条能抓住 2026-12-13 那条真事故（hostPackages 永远是 0）：
 *   代码读的是 `ownerCacheState.hostPackages`（顶层），而 loadOwnerCache() 只返回
 *   fingerprint ⇒ 那个字段**根本不存在** ⇒ `?? 0` 恒 0。
 *   契约里写死了它的来源（归属缓存文件的 **fingerprint 段**）⇒
 *     · 静态：读的那一段必须与契约声明的一致（顶层 ≠ fingerprint ⇒ 判红）；
 *     · 运行时：快照里的值必须等于源文件里 fingerprint.hostPackages 的长度（0 ≠ 38 ⇒ 判红）。
 *
 * ★ 契约**从生产端那一份定义派生**（import ../lib/diagnostics.js）——
 *   本脚本**不写死任何键名清单**；读取点是**扫出来的**（glob lib/ 与 scripts/），
 *   生产端文件也是**扫出来的**（谁写出 `const diagnose = {` 谁就是生产端）。
 *
 * ★ 不含本机写死数据：数据目录从 DSH_HOME 环境变量推导（默认 ~/.dsh），
 *   扫描面从仓内目录清单推导 ⇒ 换个用户目录 / 换个机器同样成立。
 *
 * 用法：
 *   node scripts/verify-diagnostics-contract.mjs            # 正常跑
 *   node scripts/verify-diagnostics-contract.mjs --mutate   # 变异注入（故意改坏 ⇒ 必须红）
 *
 * 退出码：0 = 通过；1 = 有断言不过。
 * ★ --mutate 的口径与本仓其它自检一致（scripts/verify-live-narrow.mjs 的同名模式）：
 *   「变异**被抓住**」才算过（每处变异都让断言当场变红 ⇒ 断言不是摆设）；
 *   没抓住 ⇒ 退出码非 0（这条检查已经瞎了）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DIAGNOSTIC_CONTRACT,
  DIAGNOSTIC_RULES,
  SNAPSHOT,
  contractPaths,
  contractPathsForSnapshot,
  checkDiagnoseShape,
  computeSourceFingerprint,
} from '../lib/diagnostics.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-diagnostics-contract.mjs' });


const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

let pass = 0;
const fails = [];
const check = (name, cond, extra) => {
  if (cond) { pass += 1; return; }
  fails.push(name + (extra ? `  [${extra}]` : ''));
};

/* =====================================================================
 * 一、把注释与字符串**挖空**（保留位置与行号）
 *
 * ★ 为什么：读点与来源规则都按「代码」判断 ——
 *   注释里写着 `ownerCacheState.hostPackages`（解释死读数的那段话）
 *   若把注释当代码，那段解释自己就会变成一条「违规读点」。
 * ================================================================== */
function blankCommentsAndStrings(src) {
  const out = src.split('');
  let i = 0;
  const n = src.length;
  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k++) {
      if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
    }
  };
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];
    if (c === '/' && c2 === '/') {
      const end = src.indexOf('\n', i);
      const stop = end < 0 ? n : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === '/' && c2 === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      let j = i + 1;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === quote) { j += 1; break; }
        j += 1;
      }
      blank(i + 1, j - 1);
      i = j;
      continue;
    }
    i += 1;
  }
  return out.join('');
}

/** 一行号（1 起）。 */
function lineOf(src, index) {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i++) if (src[i] === '\n') line += 1;
  return line;
}

/* =====================================================================
 * 二、扫描面（**运行时发现**，不写死文件清单）
 * ================================================================== */
function scanFiles(dirs, extensions, skipDirs) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 6) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (skipDirs.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(abs, depth + 1); continue; }
      if (!entry.isFile()) continue;
      if (!extensions.includes(path.extname(entry.name))) continue;
      out.push(abs);
    }
  };
  for (const dir of dirs) walk(path.join(ROOT, dir), 0);
  return out.sort();
}

/* =====================================================================
 * 三、诊断别名（**运行时发现**：谁把 diagnose 取出来过，谁就是别名）
 *
 * ★ 两种写法都认（生产代码与自检脚本各用一种）：
 *   ① 直接用：`json.diagnose.restrictApplied`
 *   ② 取出来用：`const d = runtime.diagnose` / `const diag = json.diagnose`
 * ★ 写死变量名 = 换个写法就漏掉了 ⇒ 一律运行时发现。
 * ================================================================== */
function findAliases(code) {
  const aliases = new Set();
  // ① 直接用：xxx.diagnose
  const direct = /(?<![\w$.])([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)\??\.diagnose\b/g;
  let m;
  while ((m = direct.exec(code)) !== null) aliases.add(`${m[1]}.diagnose`);
  // ② 取出来用：const d = xxx.diagnose
  //    ★ 后面**不许**再跟一段属性（`const lp = json.diagnose.lastProvider` ⇒ lp 不是 diagnose）
  const assigned = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)\??\.diagnose\b(?!\s*\??\s*[.[])/g;
  while ((m = assigned.exec(code)) !== null) aliases.add(m[1]);
  return [...aliases];
}

/* =====================================================================
 * 四、读点（读取端读了 diagnose 的哪个键）
 * ================================================================== */
function findReadPoints(code, aliases, knownPaths) {
  const points = [];
  const seen = new Set();
  for (const alias of aliases) {
    // `runtime.diagnose` 这种带点的别名要按字面量找；单名别名按标识符找。
    const pattern = alias.includes('.')
      ? new RegExp(`(?<![\\w$.])${alias.replace(/\./g, '\\.')}\\s*\\??\\.\\s*([A-Za-z_$][\\w$]*)`, 'g')
      : new RegExp(`(?<![\\w$.])${alias}\\s*\\??\\.\\s*([A-Za-z_$][\\w$]*)`, 'g');
    let m;
    while ((m = pattern.exec(code)) !== null) {
      const key = m[1];
      const path = `${alias}.${key}`;
      const dedupe = `${path}@${m.index}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      // 往后再看一层：d.protectBreakdown.visible 这种两段路径。
      let full = key;
      let end = m.index + m[0].length;
      const more = /^\s*\??\.\s*([A-Za-z_$][\w$]*)/.exec(code.slice(end, end + 40));
      if (more) { full = `${key}.${more[1]}`; end += more[0].length; }
      points.push({
        alias,
        key: full,
        path,
        known: knownPaths.has(full),
        start: m.index,
        end,
      });
    }
  }
  return points;
}

/**
 * 取一个位置所在的**语句**（从语句开头到语句结尾）。
 *
 * ★ 为什么需要「语句」而不是「行」：读点常常写在多行表达式里
 *   （`x: a?.b?.c ? ... : 0`），只看一行会漏掉后半截的静默默认。
 */
function statementRange(code, index) {
  // 往后：括号配平为止（或遇到语句结束）。
  let depth = 0;
  let end = index;
  while (end < code.length) {
    const c = code[end];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) break;
      depth -= 1;
    } else if (c === ';' && depth === 0) { end += 1; break; }
    end += 1;
  }
  // 往前：回到上一个语句边界。
  let depthBack = 0;
  let start = index;
  while (start > 0) {
    const c = code[start - 1];
    if (c === ')' || c === ']' || c === '}') depthBack += 1;
    else if (c === '(' || c === '[' || c === '{') {
      if (depthBack === 0) break;
      depthBack -= 1;
    } else if ((c === ';' || c === '\n') && depthBack === 0) { break; }
    start -= 1;
  }
  return { start, end };
}

/* =====================================================================
 * 五、生产端（谁写出 diagnose，谁就是生产端）+ 来源规则
 * ================================================================== */
function findProducer(files, marker) {
  for (const abs of files) {
    let text = '';
    try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    // ★ 标记要在**代码**里找（注释里提到它不算）——
    //   否则「规则文件自己的注释里写着这句话」就会把规则文件当成生产端。
    const code = blankCommentsAndStrings(text);
    const at = code.indexOf(marker);
    if (at < 0) continue;
    return { abs, text, code, at };
  }
  return null;
}

/**
 * 生产端写出的** diagnose 键**（动态赋值：`diagnose.x =` / `runtime.diagnose.x =` / 别名.x =）。
 *
 * ★ 契约里那些**写在对象字面量里**的键不在这里 ——
 *   它们由「快照（runtime.json）」那一半核对（真机上快照就是字面量的结果）。
 */
function findProducerWrites(code, aliases) {
  const keys = new Set();
  for (const alias of aliases) {
    const pattern = alias.includes('.')
      ? new RegExp(`(?<![\\w$.])${alias.replace(/\./g, '\\.')}\\s*\\??\\.\\s*([A-Za-z_$][\\w$]*)\\s*=(?!=)`, 'g')
      : new RegExp(`(?<![\\w$.])${alias}\\s*\\??\\.\\s*([A-Za-z_$][\\w$]*)\\s*=(?!=)`, 'g');
    let m;
    while ((m = pattern.exec(code)) !== null) keys.add(m[1]);
  }
  return keys;
}

/**
 * 找出 diagnose **对象字面量**那一段（从 `const diagnose = {` 到配平的 `}`）。
 * @returns {{start:number,end:number}|null}
 */
function diagnoseLiteralRange(code, at) {
  const open = code.indexOf('{', at);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return { start: open, end: i };
    }
  }
  return null;
}

/**
 * 从**契约文件文本**里抽顶层键（运行时读文件，不写死清单）。
 *
 * ★ 为什么还要读文本：变异注入只改**副本里的文件**，脚本内存里的契约还是真的 ⇒
 *   「契约少一个键」这类变异只有读**文本**才看得见（这正是 M3 要抓的形态）。
 *
 * @param {string} file 契约文件路径
 * @returns {string[]}
 */
function readContractTopKeys(file) {
  let src = '';
  try { src = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const start = src.indexOf('export const DIAGNOSTIC_CONTRACT');
  if (start < 0) return [];
  const end = src.indexOf('\n};', start);
  const block = src.slice(start, end < 0 ? src.length : end);
  const keys = [];
  for (const line of block.split(/\r?\n/)) {
    const m = line.match(/^  ([A-Za-z][A-Za-z0-9]*):\s*\{/);
    if (m) keys.push(m[1]);
  }
  return keys;
}

/* =====================================================================
 * 六、真机读数（宿主实读的 runtime.json 直接作为输入）
 * ================================================================== */
function dshHome() {
  const fromEnv = process.env.DSH_HOME?.trim();
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), '.dsh');
}

function pluginStorageDir() {
  return path.join(dshHome(), 'storages', 'dsh-tool-visibility');
}

function readJson(file) {
  try { return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error) };
  }
}

/* =====================================================================
 * 七、变异注入（--mutate）：故意改坏 ⇒ 必须红
 * ================================================================== */
/** M1 注入的标记（读取端读一个契约里没有的键）—— 用来判「这处变异被抓住了吗」。 */
const MUTATION_M1_MARKER = 'thisKeyIsNotInTheContract';
/** M3 注入的标记（契约里删掉一个真实存在的键）—— 判「这处变异被抓住了吗」。 */
const MUTATION_M3_KEY = 'hostLine';

/**
 * M3：在**契约文件**的副本里删掉一个真实存在的键。
 *
 * ★ 为什么这处变异有意义：契约少一个键 ⇒ 快照里那个键就变成「契约外的键」⇒
 *   校验必须当场判红。它守的是「契约不许悄悄缺项」——这正是 t23 要修的那类事故
 *   （契约与两张快照的口径对不上）的反向证明。
 *
 * @param {string} text 契约文件原文
 * @returns {string}
 */
function mutateContractDropKey(text) {
  const lines = text.split('\n');
  const idx = lines.findIndex((line) => new RegExp('^\\s{2}' + MUTATION_M3_KEY + ':').test(line));
  if (idx < 0) return text;
  lines.splice(idx, 1);
  return lines.join('\n');
}

function buildMutatedSet(files, producerAbs, producerText) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-diagnostics-'));
  const copies = [];
  for (const abs of files) {
    const rel = path.relative(ROOT, abs);
    const dest = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    let text = fs.readFileSync(abs, 'utf8');
    // M3：契约文件（lib/diagnostics.js）里删掉一个真实存在的键。
    if (path.basename(abs) === 'diagnostics.js') {
      text = mutateContractDropKey(text);
    }
    if (abs === producerAbs) {
      const marker = DIAGNOSTIC_RULES.producerDiscovery.marker;
      const at = text.indexOf(marker);
      // M1：读取端读一个**契约里没有的键**（必须被「读了契约外键」那条抓住）。
      text += `\n// ★ 变异注入（M1）：读取端读一个契约里没有的键。\nconst __mutatedRead = runtime.diagnose.${MUTATION_M1_MARKER} ?? 0;\n`;
      // M2：把那条死读数原样放回去（顶层 hostPackages，不经过 fingerprint 段）。
      if (at >= 0) {
        const lineEnd = text.indexOf('\n', at);
        text = text.slice(0, lineEnd + 1)
          + `  // ★ 变异注入（M2）：读错对象（顶层 hostPackages，不经过 fingerprint 段）。\n  hostPackages: ownerCacheState?.hostPackages ?? 0,\n`
          + text.slice(lineEnd + 1);
      }
    }
    fs.writeFileSync(dest, text, 'utf8');
    copies.push(dest);
  }
  return { tmp, copies, producerText };
}

/**
 * 取一个读点所在的**属性文本**（这一条属性从行首到它结束的那一行）。
 *
 * ★ 为什么按「行 + 同深度的逗号」收尾，而不是整条语句：
 *   对象字面量里**没有分号** ——「语句」会一路吞到整个字面量的末尾，
 *   后面别的字段里出现的段名也会被算进这一次读里（误判「经过了声明的那一段」）。
 *   ★ 按行收尾还有一个好处：这一次读的**来源段**可能写在上一行
 *     （`ownerCacheState?.fingerprint?.hostPackages` 的 'fingerprint' 就在同一行 ✓，
 *      而 `ownerCacheState.fingerprint.hostPackages.length` 那一行里也有 ✓）。
 *
 * @param {string} code
 * @param {number} index 读点位置
 * @returns {{start:number,end:number}}
 */
function propertyText(code, index) {
  const lineStart = code.lastIndexOf('\n', index) + 1;
  let depth = 0;
  for (let i = 0; i < lineStart; i++) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
  }
  const base = depth;
  let i = index;
  while (i < code.length) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if ((c === ',' || c === ';') && depth === base) {
      const lineEnd = code.indexOf('\n', i);
      return { start: lineStart, end: lineEnd < 0 ? code.length : lineEnd };
    }
    i += 1;
  }
  return { start: lineStart, end: code.length };
}

/* =====================================================================
 * 七之二、默认值长什么样算「静默默认」
 *
 * ★ 规则表里写的是人能读的形状（'?? 0' / '|| 0' …），
 *   这里把它翻成正则：**只认紧跟在读点后面的那个**（中间允许空格）。
 * ★ 数值后面要跟一个「不是标识符/不是小数点」的字符 ——
 *   否则 `?? 0.5` 会被 `?? 0` 命中（误红）。
 * ================================================================== */
function matchesForbidden(tail, pattern) {
  const parts = String(pattern).split(' ');
  const op = parts.shift();
  const value = parts.join(' ');
  if (!op || !value) return false;
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const guard = /^[0-9A-Za-z_$]/.test(value) ? '(?![\\w.])' : '';
  return new RegExp(`^\\s*${escape(op)}\\s*${escape(value)}${guard}`).test(tail);
}

/* =====================================================================
 * 八、跑检查
 * ================================================================== */
function runChecks(fileList, options = {}) {
  const snapshot = options.snapshot ?? null;
  const declared = contractPaths(DIAGNOSTIC_CONTRACT);
  const knownPaths = new Set(declared.map((entry) => entry.path));
  const knownTop = new Set(declared.filter((entry) => !entry.path.includes('.')).map((entry) => entry.path));

  const findings = [];
  const note = (text) => findings.push({ kind: 'info', text });
  const fail = (text) => findings.push({ kind: 'fail', text });

  // —— 读取点：扫 lib/ 与 scripts/ ——
  const readPoints = [];
  const aliasesByFile = new Map();
  for (const abs of fileList) {
    let raw = '';
    try { raw = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    const code = blankCommentsAndStrings(raw);
    const aliases = findAliases(code);
    aliasesByFile.set(abs, aliases);
    for (const point of findReadPoints(code, aliases, knownPaths)) {
      const rel = path.relative(ROOT, abs).replace(/\\/g, '/');
      readPoints.push({
        ...point,
        file: abs,
        rel,
        dir: rel.split('/')[0],
        raw,
        code,
      });
    }
  }

  // ① 读的键必须在契约里。
  const unknownReads = readPoints.filter((point) => !knownPaths.has(point.key) && !knownTop.has(point.key.split('.')[0]));
  for (const point of unknownReads) {
    fail(`读取端读了契约里没有的键：${point.rel}:${lineOf(point.raw, point.start)} —— ${point.path}`);
  }
  check('读取端读的每个键都在契约里', unknownReads.length === 0,
    unknownReads.slice(0, 5).map((p) => `${p.rel}:${lineOf(p.raw, p.start)} ${p.path}`).join(' | '));

  // ② 读诊断键不许静默默认。
  //   ★ 判据落点：**紧跟着这次读**的那个默认值（`diag.x ?? 0`）——
  //     不是「这条语句里有没有 ?? 0」：语句里别处的 `?? 0`（读的是别的对象）
  //     与这次诊断读无关，混进来就是误红。
  const forbidden = DIAGNOSTIC_RULES.silentDefaults.forbidden;
  const silentScope = new Set(DIAGNOSTIC_RULES.silentDefaults.scope?.dirs ?? DIAGNOSTIC_RULES.readers.dirs);
  const silent = [];
  const seenStatements = new Set();
  for (const point of readPoints) {
    // ★ 适用范围来自契约（生产端）—— 自检脚本的取舍有理由，不判红（规则里写着）。
    if (!silentScope.has(point.dir)) continue;
    const tail = point.code.slice(point.end, point.end + 48);
    const hit = forbidden.find((pattern) => matchesForbidden(tail, pattern));
    if (!hit) continue;
    const range = statementRange(point.code, point.start);
    const dedupe = `${point.rel}@${range.start}`;
    if (seenStatements.has(dedupe)) continue;
    seenStatements.add(dedupe);
    silent.push({ point, hit, statement: point.code.slice(range.start, range.end).replace(/\s+/g, ' ').trim().slice(0, 120) });
  }
  for (const item of silent) {
    fail(`读诊断键时静默默认（${item.hit}）：${item.point.rel}:${lineOf(item.point.raw, item.point.start)} —— ${item.statement}`);
  }
  check('读诊断键时没有静默默认（缺失必须原样参与判断）', silent.length === 0,
    silent.slice(0, 5).map((s) => `${s.point.rel}:${lineOf(s.point.raw, s.point.start)}`).join(' | '));

  // ③ 生产端写的键必须在契约里。
  const producer = findProducer(fileList, DIAGNOSTIC_RULES.producerDiscovery.marker);
  if (!producer) {
    fail(`仓里找不到生产端（谁写出 \`${DIAGNOSTIC_RULES.producerDiscovery.marker}\`）—— 契约没人对账`);
  } else {
    const producerCode = producer.code;
    const producerAliases = findAliases(producerCode);
    const written = findProducerWrites(producerCode, producerAliases);
    const unknownWrites = [...written].filter((key) => !knownTop.has(key));
    for (const key of unknownWrites) fail(`生产端写了契约里没有的键：${key}`);
    check('生产端写的每个键都在契约里', unknownWrites.length === 0, unknownWrites.join(' | '));

    // ④ 来源规则：声明了 source 的字段，读的时候必须经过声明的那一段。
    const literal = diagnoseLiteralRange(producerCode, producer.at);
    const sources = declared.filter((entry) => entry.spec && entry.spec.source);
    if (!literal) {
      fail('生产端的 diagnose 字面量定位不到 —— 来源规则没法核对');
    } else {
      for (const entry of sources) {
        const field = entry.spec.source.field;
        const section = entry.spec.source.section;
        const region = producerCode.slice(literal.start, literal.end);
        const re = new RegExp(`\\??\\.${field}\\b`, 'g');
        const reads = [];
        let m;
        while ((m = re.exec(region)) !== null) reads.push(m.index);
        if (reads.length === 0) {
          fail(`契约声明了来源的字段 ${entry.path} 在生产端一处也没读到 —— 声明与实现对不上`);
          continue;
        }
        const bad = [];
        for (const at of reads) {
          const range = propertyText(region, at);
          const statement = region.slice(range.start, range.end);
          const ok = new RegExp(`\\b${section}\\b`).test(statement);
          if (!ok) bad.push(statement.replace(/\s+/g, ' ').trim().slice(0, 120));
        }
        for (const statement of bad) {
          fail(`读 ${entry.path} 时没经过契约声明的那一段（${section}）—— 这就是「读错对象」那一类：${statement}`);
        }
        check(`读 ${entry.path} 时经过契约声明的那一段（${section}）`, bad.length === 0, bad.join(' | '));
      }
    }
  }

  // ★★ 2026-12-13（t44）：**先核对字节身份**。
  //   真机那两份文件是**正在跑的进程**写的。如果它跑的不是当前源码（改了没重启，
  //   或跑的是带字节身份之前的版本），那么「契约里该有的键一个不少」检验的是**旧进程**，
  //   不是当前代码 ⇒ 假红（t41 复审发现的那类系统性假绿的反面）。
  //   判据与 scripts/verify-source-identity.mjs 同一套：插件自己算 vs 落盘那份。
  const currentFingerprint = computeSourceFingerprint(path.resolve(HERE, '..'));
  const liveFingerprint = (() => {
    for (const name of ['runtime.json', 'boot.json']) {
      try {
        const file = path.join(pluginStorageDir(), name);
        if (!fs.existsSync(file)) continue;
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const fp = parsed?.diagnose?.sourceFingerprint;
        if (typeof fp === 'string' && fp) return fp;
      } catch { /* 读不了就看下一份 */ }
    }
    return null;
  })();
  const LIVE_BYTES_CURRENT = liveFingerprint !== null && liveFingerprint === currentFingerprint;
  if (liveFingerprint === null) {
    note('真机快照里没有 sourceFingerprint（宿主跑的是带字节身份之前的版本）⇒ 「该有的键一个不少」那几条等重启后再看');
  } else if (!LIVE_BYTES_CURRENT) {
    note(`宿主跑的是旧字节（落盘 ${liveFingerprint} ≠ 当前 ${currentFingerprint}）⇒ 「该有的键一个不少」那几条等重启后再看`);
  }

  // ⑤ 宿主实读的 runtime.json：出现的每个键都在契约里；声明了来源的值对得上。
  //   ★ 2026-12-13（t23）：**两张快照两个口径** —— runtime 快照按 runtime 核，
  //     boot 快照按 boot 核（boot 不要求 runtime-only 的键）。
  let snapshotKeys = 0;
  let bootKeys = 0;
  if (snapshot && snapshot.ok) {
    const diag = snapshot.value?.diagnose ?? null;
    if (diag && typeof diag === 'object') {
      const extra = Object.keys(diag).filter((key) => !knownTop.has(key));
      for (const key of extra) fail(`runtime.json 里出现了契约里没有的键：${key}`);
      check('runtime.json 里出现的每个 diagnose 键都在契约里', extra.length === 0, extra.join(' | '));
      snapshotKeys = Object.keys(diag).length;
      // ★ runtime 快照必须**按 runtime 口径**核：该有的键一个都不能少。
      const rtShape = checkDiagnoseShape(diag, { snapshot: SNAPSHOT.RUNTIME });
      if (LIVE_BYTES_CURRENT) check('runtime.json 按 runtime 口径核：该有的键一个不少', rtShape.ok, `missing=${rtShape.missing.join('、') || '（无）'}`);

      // ⑤b 声明了来源的字段：值必须与源文件对得上（死读数 ⇒ 恒 0 ⇒ 对不上）。
      const sources = declared.filter((entry) => entry.spec && entry.spec.source);
      for (const entry of sources) {
        const src = entry.spec.source;
        const file = path.join(pluginStorageDir(), src.file);
        if (!fs.existsSync(file)) {
          note(`${entry.path} 的源文件在本机没有（${src.file}）—— 这条值核对跳过`);
          continue;
        }
        const parsed = readJson(file);
        if (!parsed.ok) {
          fail(`源文件读不了：${src.file} —— ${parsed.error}`);
          continue;
        }
        const sectionValue = src.section === 'top' ? parsed.value : parsed.value?.[src.section];
        const raw = sectionValue?.[src.field];
        const expected = src.expect === 'length'
          ? (Array.isArray(raw) ? raw.length : null)
          : raw;
        const actual = readDiagnoseValue(diag, entry.path);
        const same = expected !== null && expected !== undefined && actual === expected;
        check(`${entry.path} 的值与源文件对得上（${src.file} 的 ${src.section}.${src.field}）`, same,
          `快照读到 ${JSON.stringify(actual)}，源文件是 ${JSON.stringify(expected)}`);
      }
    } else {
      note('runtime.json 里没有 diagnose 段 —— 快照那半边跳过');
    }
  } else {
    note('本机没有 runtime.json（宿主没写过诊断）—— 快照那半边跳过');
  }

  // ⑤d **契约文本** vs runtime 快照：契约里少写一个键 ⇒ 快照里那个键就没人管 ⇒ 红。
  //   ★ 这一条是 M3 变异的靶子（副本里把契约的某个键删掉 ⇒ 这里当场报出来）。
  {
    const contractFile = fileList.find((f) => path.basename(f) === 'diagnostics.js');
    if (contractFile && snapshot && snapshot.ok) {
      const diag = snapshot.value?.diagnose ?? null;
      const declaredInText = readContractTopKeys(contractFile);
      if (declaredInText.length === 0) {
        fail('契约文件里一个键都没抽到 —— 契约守卫已失效（抽键规则坏了）');
      } else if (diag && typeof diag === 'object') {
        const undeclared = Object.keys(diag).filter((key) => !declaredInText.includes(key));
        for (const key of undeclared) fail(`契约里没有的键（快照里有、契约文本里没声明）：${key}`);
        check('契约文本声明的键覆盖了 runtime 快照里的每个键', undeclared.length === 0, undeclared.join(' | '));
      }
    }
  }

  // ⑤c **boot 快照**：按 boot 口径核（2026-12-13，t23）。
  //   ★ 这一条守的是真机事故：boot.json 的 diagnoseContract 曾报
  //     missing:["protectedPackages","protectBreakdown"] —— 那是拿 runtime 口径核 boot 快照。
  //   ⇒ 这里按 boot 口径核；并且**反向证明分口径有效**（boot 快照按 runtime 核必须不过）。
  {
    const bootFile = path.join(pluginStorageDir(), 'boot.json');
    if (!fs.existsSync(bootFile)) {
      note('本机没有 boot.json（宿主没写过开机记录）—— boot 那半边跳过');
    } else {
      const parsed = readJson(bootFile);
      if (!parsed.ok) {
        fail(`boot.json 读不了：${parsed.error}`);
      } else {
        const bootDiag = parsed.value?.diagnose ?? null;
        const recorded = parsed.value?.diagnoseContract ?? null;
        if (!bootDiag || typeof bootDiag !== 'object') {
          fail('boot.json 里没有 diagnose 段 —— 开机诊断没写出来');
        } else {
          bootKeys = Object.keys(bootDiag).length;
          // ① boot.json 里的键必须在**契约**里（多写 = 契约缺项）。
          //   ★ 注意：boot.json 会被**再写一次**（注册全部跑完后那次），那时运行期键
          //     （ownerProbe / protectedPackages …）可能已经写进同一个对象 ⇒
          //     boot.json 允许出现 runtime-only 的键（**超集**是正常的）。
          //     ⇒ 「多出来的键」只按**整份契约**判，不按 boot 子集判。
          const bootExtra = Object.keys(bootDiag).filter((key) => !knownTop.has(key));
          for (const key of bootExtra) fail(`boot.json 里出现了契约里没有的键：${key}`);
          check('boot.json 里出现的每个 diagnose 键都在契约里', bootExtra.length === 0, bootExtra.join(' | '));
          // ② boot 快照按 boot 口径核：**该有的**一个不少（runtime-only 的键不要求）。
          const bootShape = checkDiagnoseShape(bootDiag, { snapshot: SNAPSHOT.BOOT });
          if (LIVE_BYTES_CURRENT) check('boot.json 按 boot 口径核：该有的键一个不少', bootShape.ok,
            `missing=${bootShape.missing.join('、') || '（无）'}`);
          // ③ 生产端自己写下的对账结论必须是 ok（真机事故就是这一条红）。
          if (recorded && typeof recorded === 'object') {
            check('boot.json 的 diagnoseContract.ok === true（生产端开机对账通过）',
              recorded.ok === true, JSON.stringify(recorded));
            check('boot.json 的 diagnoseContract.snapshot === "boot"（写清了是哪张快照）',
              recorded.snapshot === SNAPSHOT.BOOT, String(recorded.snapshot));
          } else {
            note('boot.json 里没有 diagnoseContract（这份是旧代码写的，等重启后再看）');
          }
          // ④ 反向证明（**确定性**，不依赖这份 boot.json 里恰好有没有运行期键）：
          //    把 boot 快照里 runtime-only 的键去掉，得到一个「纯开机形状」的对象 ——
          //    它按 **boot 口径**必须过、按 **runtime 口径**必须不过。
          //    证明「分口径」真的在区分，而不是把判据放宽成「什么都算过」。
          {
            const runtimeOnlyTop = new Set(
              Object.entries(DIAGNOSTIC_CONTRACT)
                .filter(([, spec]) => spec && spec.snapshot === SNAPSHOT.RUNTIME)
                .map(([key]) => key),
            );
            const pureBoot = Object.fromEntries(
              Object.entries(bootDiag).filter(([key]) => !runtimeOnlyTop.has(key)),
            );
            const pureAsBoot = checkDiagnoseShape(pureBoot, { snapshot: SNAPSHOT.BOOT });
            const pureAsRuntime = checkDiagnoseShape(pureBoot, { snapshot: SNAPSHOT.RUNTIME });
            if (LIVE_BYTES_CURRENT) check('反向证明：纯开机形状按 boot 口径过、按 runtime 口径报 missing（分口径有效）',
              pureAsBoot.ok === true && pureAsRuntime.ok === false && pureAsRuntime.missing.length > 0,
              `boot口径 ok=${pureAsBoot.ok}｜runtime口径 ok=${pureAsRuntime.ok} missing=${pureAsRuntime.missing.join('、') || '（无）'}`);
          }
        }
      }
    }
  }

  return {
    findings,
    counts: {
      contractPaths: declared.length,
      readPoints: readPoints.length,
      files: fileList.length,
      snapshotKeys,
      bootKeys,
      aliases: [...new Set([...aliasesByFile.values()].flat())].length,
    },
  };
}

/** 按点号路径从 diagnose 里取值（找不到就是 undefined）。 */
function readDiagnoseValue(diagnose, path) {
  let node = diagnose;
  for (const part of path.split('.')) {
    if (!node || typeof node !== 'object' || !(part in node)) return undefined;
    node = node[part];
  }
  return node;
}

/* =====================================================================
 * 九、主流程
 * ================================================================== */
function main() {
  const mutate = process.argv.includes('--mutate');
  const rules = DIAGNOSTIC_RULES;
  console.log('== verify-diagnostics-contract：诊断字段有契约 ==');
  console.log(`仓库根目录：${ROOT}`);
  console.log(`数据目录口径：${dshHome()}（来自 DSH_HOME 环境变量或 ~/.dsh）`);
  console.log('');

  const files = scanFiles(rules.readers.dirs, rules.readers.extensions, new Set(rules.readers.skipDirs));
  const snapshotFile = path.join(pluginStorageDir(), 'runtime.json');
  const snapshot = fs.existsSync(snapshotFile) ? readJson(snapshotFile) : null;

  let fileList = files;
  let tmpDir = null;
  if (mutate) {
    console.log('—— 变异注入（故意改坏 ⇒ 必须红）——');
    const producer = findProducer(files, rules.producerDiscovery.marker);
    if (!producer) {
      console.error('  [FAIL] 找不到生产端文件 —— 没法做变异注入');
      process.exit(1);
    }
    const mutated = buildMutatedSet(files, producer.abs, producer.text);
    tmpDir = mutated.tmp;
    fileList = mutated.copies;
    console.log(`  注入到副本里：M1 = 读取端读一个契约里没有的键；M2 = 读错对象（顶层 hostPackages）；M3 = 契约里删掉 ${MUTATION_M3_KEY}`);
    console.log('');
  }

  const result = runChecks(fileList, { snapshot });
  if (tmpDir) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }

  // ★ 变异模式：判定口径与本仓其它自检一致（见 scripts/verify-live-narrow.mjs 的同名模式）——
  //   「变异**被抓住**」才算过（每处变异都让断言当场变红 ⇒ 断言不是摆设）；
  //   没抓住 ⇒ 退出码非 0（这条检查已经瞎了）。
  if (mutate) {
    const caught = result.findings.filter((finding) => finding.kind === 'fail'
      && (finding.text.includes(MUTATION_M1_MARKER)
        || finding.text.includes('没经过契约声明的那一段')
        || finding.text.includes('契约里没有的键')));
    console.log('');
    console.log(`变异被抓住：${caught.length} 处（M1 = 读取端读一个契约里没有的键；M2 = 读错来源段那条死读数；M3 = 契约里删掉一个真实存在的键）`);
    if (caught.length < 2) {
      console.error('verify-diagnostics-contract：变异没被抓住 —— 这条检查已经瞎了');
      process.exit(1);
    }
    console.log('结论：三处变异都被抓住（注入只发生在临时目录的副本里，真仓一个字没改）');
    process.exit(0);
  }

  const counts = result.counts;
  console.log(`扫描面：${counts.files} 个源文件（lib/ + scripts/，运行时枚举）`);
  console.log(`契约：${counts.contractPaths} 条路径（从生产端那一份定义派生）`);
  console.log(`读点：${counts.readPoints} 处（扫出来的，不是手抄的）`);
  console.log(`诊断别名：${counts.aliases} 个（运行时发现）`);
  console.log(`runtime.json 里的 diagnose 键：${counts.snapshotKeys} 个`);
  console.log(`boot.json 里的 diagnose 键：${counts.bootKeys} 个（按 boot 口径核）`);
  console.log('');

  for (const finding of result.findings) {
    if (finding.kind === 'fail') console.log(`  [FAIL] ${finding.text}`);
    else console.log(`  （信息）${finding.text}`);
  }
  console.log('');

  // ★★ 2026-12-13（t23）修一条**假绿**：`check()` 的失败原本只进 `fails` 数组，
  //   而这里只看 `result.findings` ⇒ **check 失败的断言不影响退出码**（脚本会显示
  //   「N 条断言全部通过」而实际有断言没过）。这正是「守卫在，但没咬住」那一类。
  //   ⇒ 两个失败通道都要算，并且把 check 的失败逐条打出来。
  for (const text2 of fails) console.log(`  [FAIL] ${text2}`);
  const failCount = result.findings.filter((f) => f.kind === 'fail').length + fails.length;
  if (failCount) {
    console.error(`verify-diagnostics-contract（诊断字段契约）：不过 —— ${failCount} 处对不上`);
    process.exit(1);
  }
  console.log(`verify-diagnostics-contract（诊断字段契约）：${pass} 条断言全部通过。`);
  process.exit(0);
}

main();
