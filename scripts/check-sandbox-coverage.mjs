#!/usr/bin/env node
/**
 * check-sandbox-coverage.mjs —— 元级覆盖守卫：验证/测试入口必须接入共享沙箱，生产 lib 的临时目录只能是受审例外，旧 worktree 不得再被执行。
 *
 * 为什么要有它（AGENTS §13：新机制必须带「故意改坏 ⇒ 必红」的用例 + 真实扫描数量）：
 *   t5 给 40+ 个入口各放了一份接入样板；以后新增/漏改一个入口，它就会静默把临时夹具写回系统共享 Temp。
 *   2026-12-27（t3）补三处盲区：
 *     A. 入口审计（原有）：枚举 scripts/** + test/**（排除 vendored 副本）与存在的 docs/prove-q1.mjs，先把注释/字符串/正则字面量剥掉
 *        （scripts/lib/code-view.mjs），再找首个代码级临时创建点（mkdtempSync / mkdtemp( / os.tmpdir()；以及间接走助手库的
 *        createIsolatedHome( / tmpRoot(），要求它之前已出现 createSandbox(...) 调用。
 *     B. lib 运行期审计（新增）：lib/** 是生产代码，不依赖开发沙箱（test/support 不进发布包）。里面的任何 mkdtemp/os.tmpdir
 *        都算「运行期临时目录」，必须逐条登记在 RUNTIME_TMP_EXCEPTIONS：
 *          - 登记项必须仍然命中真实调用点（调用消失/改名/改前缀 ⇒「受审例外失效」）；
 *          - 受审调用必须在自己的 finally 里把该目录整根 rmSync 回收（缺回收 ⇒「受审例外缺回收」）；
 *          - 任何未登记的 lib 创建点（哪怕只是多加一行 mkdtempSync）⇒「未审运行期临时创建」。
 *        当前唯一受审例外：lib/policy.js 的 loadProtectedTools() 中间产物目录 dt-protect-*（只写临时目录，finally 整根回收，
 *        不写生产目录、不改变工具行为）。动态 0 残留由 test/sandbox-cleanup.test.mjs 在共享沙箱里真实调用后断言。
 *     C. 全部注册 worktrees 审计（新增）：用 `git worktree list --porcelain` 枚举与主仓同一 common dir 的全部注册 worktree，
 *        对主树以外的每个副本按 A/B 同样的规则扫描它自己的 scripts/test/lib。仍能执行旧验证脚本的陈旧副本（例如从旧 branch
 *        重新 `git worktree add` 出来的，或别处没更新到共享沙箱修复的检出）会被逐条报红并点名；已前进到受保护 master 的副本通过；
 *        已退役/不可执行（prunable）的注册项只记「跳过」不当作泄漏源。守卫只读扫描，不修改、不删除任何 worktree。
 *
 * 用法：
 *   node scripts/check-sandbox-coverage.mjs                 # 扫描真仓（入口 + lib + 注册 worktrees）+ 内建内存负例（可单独复跑）
 *   node scripts/check-sandbox-coverage.mjs --list          # 另列出每个入口的首个创建点与接入位置
 *   node scripts/check-sandbox-coverage.mjs --selftest      # 另在沙箱临时副本上实跑负例（漏接/裸写/lib 未审/缺回收/旧分支 worktree），要求 CLI exit≠0 并点名
 *   node scripts/check-sandbox-coverage.mjs --root <dir>    # 扫描指定仓库副本（供 --selftest 内部使用）
 *   node scripts/check-sandbox-coverage.mjs --no-selftest   # 跳过磁盘负例自测
 *
 * 退出码：0 = 真仓入口 0 违规、lib 0 违规、注册 worktrees 0 违规且内建负例全部被抓住；1 = 有违规或负例没抓住；2 = 参数错误。
 */

// ── 临时落点统一收口：每轮一个 DSH 专用沙箱根（~/.dsh-scratch/test-runs/dsh-tool-visibility/<runId>）──
//    本脚本 --selftest 会在沙箱 os-temp 里建临时副本与临时 git 仓库（含临时注册的 worktree）；正常、断言失败、信号退出由共享守卫整根回收。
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

/** 判断绑定/赋值来自 node:os 或 os；以及本仓 vendored 沙箱模块的规范相对路径。 */
const OS_SPECIFIERS = new Set(['os', 'node:os']);
const VENDORED_SANDBOX_REL = 'test/support/dsh-test-sandbox/index.mjs';
/** JS 关键字：不参与「import 的 URL 变量依赖链」反向追踪。 */
const JS_RESERVED = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum',
  'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'implements', 'import', 'in', 'instanceof',
  'interface', 'let', 'new', 'null', 'package', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch',
  'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'async', 'of', 'as', 'type',
]);

/**
 * 显式豁免（逐条写理由，不整目录豁免）：
 *   scripts/lib/isolation.mjs 不是入口，是被入口导入的隔离助手；它自身不调 createSandbox，
 *   但它唯一造目录的入口 createIsolatedHome → tmpRoot() 已被硬闸要求有效 DSH_SANDBOX_ROOT
 *   （t21：走共享 isSandboxRoot 判断，缺失/非法显式抛错、无 os.tmpdir 回退），故不会写共享 Temp。
 */
const EXEMPT_FILES = new Map([
  ['scripts/lib/isolation.mjs', '非入口辅助库（被入口导入）；不直接调 createSandbox，但 tmpRoot()/createIsolatedHome 已被 t21 硬闸要求有效 DSH_SANDBOX_ROOT（共享 isSandboxRoot 校验，缺失/非法直接报错，无 os.tmpdir 回退）'],
]);

/**
 * 生产 lib 的运行期临时目录：逐条受审例外（不是整文件/整目录豁免）。
 * 每条必须同时满足：
 *   ① file 里真实存在 `const|let|var <变量> = fs.mkdtempSync(path.join(os.tmpdir(), '<prefix>'))` 调用（不是注释/字符串伪装）；
 *   ② 该调用之后、同一函数作用域内存在 `finally { ... fs.rmSync(<变量>, { recursive: true, force: true }) ... }` 整根回收；
 *   ③ 运行期在共享沙箱里真实调用后 0 残留（test/sandbox-cleanup.test.mjs 动态断言）。
 * 不满足任一条 ⇒ 守卫红。新增任何未登记的 lib 临时目录 ⇒ 「未审运行期临时创建」红。
 * 为什么不在 lib 里引用 test/support/dsh-test-sandbox：那是开发测试专用、不进 npm 发布包，生产代码不能依赖它。
 */
const RUNTIME_TMP_EXCEPTIONS = Object.freeze([
  Object.freeze({
    file: 'lib/policy.js',
    api: 'mkdtempSync',
    prefix: 'dt-protect-',
    label: 'loadProtectedTools 运行期临时目录',
    purpose: '从磁盘计算当前受保护工具集合时，ownership 中间产物只落这个临时目录；不写真机 storages、不改生产目录',
    cleanup: '调用点之后自己的 finally 里 fs.rmSync(tmpDir, { recursive: true, force: true }) 整根回收；回收失败不掩盖原错误',
    runtimePolicy: '运行期允许一个受审例外 dt-protect-*；正常路径 finally 整根回收（清后 0 残留），崩溃残留由 sweep/清理口径兜底（仅宿主进程崩溃/被强杀时可能留下孤儿目录；不把开发沙箱依赖塞进生产 lib）',
    residualCriteria: '残留判定方法：在真实用户 Temp 顶层（OS 的 os.tmpdir()，不是 DSH 沙箱运行根的 os-temp）按名字筛 ^dt-protect-[A-Za-z0-9]{6}$ 的目录；正常情况下调用前后该前缀新增 0、进程存活时在调用窗口内不存在；只有该目录已存在、名字匹配且对应调用进程已不存活时才判为孤儿残留候选，不匹配该前缀的任何 Temp 条目都不算。清理口径：只处理上述候选（先确认无活动宿主进程占用/超过安全时限），同卷移入保留区或删除，绝不按通配动其它 Temp 条目。',
  }),
]);

/** 受审调用的形状：同步 mkdtemp，第一参数就是 path.join(os.tmpdir(), '<literal prefix>')。 */
const APPROVED_TMP_CALL_SOURCE = String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*fs\.mkdtempSync\(\s*path\.join\(\s*os\.tmpdir\(\)\s*,\s*(['"])([^'"]+)\2\s*\)\s*\)`;

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function posixRel(root, full) {
  return path.relative(root, full).split(path.sep).join('/');
}

function samePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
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

/** lib/** 生产代码（.js/.mjs/.cjs），跳过 node_modules。 */
function listLibFiles(root) {
  const start = path.join(root, 'lib');
  const found = [];
  if (!fs.existsSync(start)) return found;
  const stack = [start];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        stack.push(full);
        continue;
      }
      if (entry.isFile() && /\.(mjs|cjs|js)$/.test(entry.name)) found.push(posixRel(root, full));
    }
  }
  return found.sort();
}

function lineOf(code, index) {
  return code.slice(0, index).split('\n').length;
}

/** 解析静态 ESM import 声明（原文读绑定名/模块说明符；code 视图核对确实是代码不是注释/字符串）。 */
function collectStaticModuleImports(source, code) {
  const imports = [];
  const re = /\bimport\s+([^;]*?)\s+from\s+(['"])([^'"]+)\2/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    if (!code.startsWith('import', m.index)) continue;
    const clause = m[1];
    const named = [];
    const braces = /\{([\s\S]*?)\}/.exec(clause);
    if (braces) {
      for (const rawItem of braces[1].split(',')) {
        let item = rawItem.trim();
        if (!item) continue;
        item = item.replace(/^type\s+/, '');
        const parts = item.split(/\s+as\s+/);
        const imported = parts[0].trim();
        const local = (parts[1] || parts[0]).trim();
        if (imported && local) named.push({ imported, local });
      }
    }
    const ns = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause);
    let defaultName = null;
    const withoutNs = clause.replace(/\*\s+as\s+[A-Za-z_$][\w$]*/, '').replace(/\{[\s\S]*?\}/, '');
    const dm = /^\s*,?\s*([A-Za-z_$][\w$]*)\s*,?\s*$/.exec(withoutNs);
    if (dm) defaultName = dm[1];
    imports.push({
      start: m.index,
      specifier: m[3],
      named,
      namespace: ns ? ns[1] : null,
      defaultName,
    });
  }
  return imports;
}

/** 模块说明符是否指向本仓受版本控制的 vendored 沙箱入口（相对路径按当前被扫文件解析）。 */
function resolvesToVendoredSandbox(specifier, rel) {
  const raw = String(specifier ?? '').trim();
  if (!raw) return false;
  if (raw.startsWith('.')) {
    const normalized = path.posix.normalize(path.posix.join(path.posix.dirname(rel.split(path.sep).join('/')), raw.split('\\').join('/')));
    return normalized === VENDORED_SANDBOX_REL;
  }
  if (/^file:/i.test(raw)) {
    try {
      return fileURLToPath(raw).replace(/\\/g, '/').endsWith(`/${VENDORED_SANDBOX_REL}`);
    } catch {
      return false;
    }
  }
  const normalized = raw.replace(/\\/g, '/');
  return normalized.endsWith(`/${VENDORED_SANDBOX_REL}`);
}

/**
 * 从 seeds（import() 的参数或其中的标识符）出发，反向收集变量声明/赋值的 RHS 原文证据。
 * 仅用于「这个动态 import 的 URL 变量是否真的由 …/support/dsh-test-sandbox/index.mjs 推导出来」。
 * 例：__dshTestSandboxUrl ← __dshSandboxCopyPath ← __dshPath.resolve(…, 'support', 'dsh-test-sandbox', 'index.mjs')。
 */
function collectIdentifierEvidence(source, code, seeds) {
  const visited = new Set();
  const queue = [];
  for (const seed of seeds) {
    if (/^[A-Za-z_$][\w$]*$/.test(seed) && !JS_RESERVED.has(seed)) queue.push(seed);
  }
  let evidence = '';
  while (queue.length && visited.size < 200) {
    const id = queue.shift();
    if (visited.has(id)) continue;
    visited.add(id);
    const re = new RegExp(`\\b${escapeRegExp(id)}\\s*=(?![=>])`, 'g');
    let m;
    while ((m = re.exec(source)) !== null) {
      if (code.slice(m.index, m.index + id.length) !== id) continue; // 注释/字符串里的赋值不算
      const from = m.index + m[0].length;
      const tailOrig = source.slice(from, from + 600);
      const tailCode = code.slice(from, from + 600);
      const stop = /[;\r\n]/.exec(tailCode);
      const end = stop ? stop.index : tailCode.length;
      const rhsCode = tailCode.slice(0, end);
      evidence += ` ${tailOrig.slice(0, end)}`;
      for (const token of (rhsCode.match(/[A-Za-z_$][\w$]*/g) || [])) {
        if (!JS_RESERVED.has(token) && !visited.has(token)) queue.push(token);
      }
    }
  }
  return { evidence, visited };
}

/** 动态 import() 的参数是否可证来自 vendored 沙箱入口（字面量路径，或 URL 变量依赖链里同时出现 support / dsh-test-sandbox / index.mjs）。 */
function isTrustedSandboxArg(argRaw, source, code, rel) {
  const expr = String(argRaw ?? '').trim();
  if (!expr) return false;
  const quote = expr[0];
  if ((quote === '"' || quote === "'") && expr.length >= 2 && expr.endsWith(quote) && expr.indexOf(quote, 1) === expr.length - 1) {
    const literal = expr.slice(1, -1);
    return resolvesToVendoredSandbox(literal, rel)
      || /(?:^|[\\/])support[\\/]dsh-test-sandbox[\\/]index\.mjs$/i.test(literal.replace(/\\/g, '/'));
  }
  const seeds = expr.match(/[A-Za-z_$][\w$]*/g) || [];
  if (seeds.length === 0) return false;
  const { evidence } = collectIdentifierEvidence(source, code, seeds);
  return /\bsupport\b/.test(evidence) && /\bdsh-test-sandbox\b/.test(evidence) && /index\.mjs/.test(evidence);
}

/** 本地同名函数/变量声明会遮蔽 import 绑定（空桩 createSandbox 不算接入）。 */
function hasLocalShadow(code, name) {
  const escaped = escapeRegExp(name);
  return new RegExp(`\\b(?:function|class)\\s+${escaped}\\b`).test(code)
    || new RegExp(`\\b(?:const|let|var)\\s+${escaped}\\s*=`).test(code);
}

/**
 * 收集「可证来自 vendored dsh-test-sandbox/index.mjs 的 createSandbox 绑定」：
 *   ① 静态 import：import { createSandbox[ as X] } / import * as ns from '…dsh-test-sandbox/index.mjs'；
 *   ② 动态 import 解构：const { createSandbox[: X] } = await import(受信 URL 变量或字面量)；
 *   ③ 动态 import 命名空间：const ns = await import(受信 URL)；调用 ns.createSandbox(...)。
 * 本地 function createSandbox() {} / const createSandbox = … / 字符串、注释里的字样都不会进这张表。
 */
function collectTrustedSandboxBindings(source, code, rel) {
  const bindings = new Map();
  const namespaces = new Map();
  for (const imp of collectStaticModuleImports(source, code)) {
    if (!resolvesToVendoredSandbox(imp.specifier, rel)) continue;
    for (const item of imp.named) {
      if (item.imported === 'createSandbox') {
        bindings.set(item.local, { kind: 'static-import', from: imp.specifier });
      }
    }
    if (imp.namespace) namespaces.set(imp.namespace, { kind: 'static-namespace', from: imp.specifier });
  }

  const destructuringRe = /\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*(?:await\s+)?import\s*\(\s*([^)]+?)\s*\)/g;
  let m;
  while ((m = destructuringRe.exec(source)) !== null) {
    const keyword = /^(const|let|var)/.exec(m[0]);
    if (!keyword || !code.startsWith(keyword[1], m.index)) continue;
    let local = null;
    for (const rawItem of m[1].split(',')) {
      const item = rawItem.trim();
      if (!item) continue;
      const parts = item.split(/\s*:\s*/);
      if (parts[0].replace(/^type\s+/, '').trim() === 'createSandbox') local = (parts[1] || parts[0]).trim();
    }
    if (!local) continue;
    if (!isTrustedSandboxArg(m[2], source, code, rel)) continue;
    bindings.set(local, { kind: 'dynamic-import', from: m[2].trim().slice(0, 100) });
  }

  const namespaceDynamicRe = /\b([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?import\s*\(\s*([^)]+?)\s*\)/g;
  while ((m = namespaceDynamicRe.exec(source)) !== null) {
    if (code.slice(m.index, m.index + m[1].length) !== m[1]) continue;
    const before = code.slice(Math.max(0, m.index - 2), m.index);
    if (/\.\s*$/.test(before)) continue; // 对象属性赋值不算模块绑定
    if (!isTrustedSandboxArg(m[2], source, code, rel)) continue;
    namespaces.set(m[1], { kind: 'dynamic-namespace', from: m[2].trim().slice(0, 100) });
  }

  for (const name of [...bindings.keys()]) if (hasLocalShadow(code, name)) bindings.delete(name);
  for (const name of [...namespaces.keys()]) if (hasLocalShadow(code, name)) namespaces.delete(name);
  return { bindings, namespaces };
}

/** 找出实际调用受信绑定的位置（本地空桩、同名 function 声明、注释/字符串里的名字都不算）。 */
function findTrustedSandboxCalls(code, bindings, namespaces) {
  const calls = [];
  for (const [name, via] of bindings) {
    const re = new RegExp(`\\b${escapeRegExp(name)}\\s*\\(`, 'g');
    let m;
    while ((m = re.exec(code)) !== null) {
      const before = code.slice(Math.max(0, m.index - 40), m.index);
      if (/\bfunction\s*$/.test(before) || /\.\s*$/.test(before)) continue;
      calls.push({ index: m.index, line: lineOf(code, m.index), via, name });
    }
  }
  for (const [ns, via] of namespaces) {
    const re = new RegExp(`\\b${escapeRegExp(ns)}\\s*\\.\\s*createSandbox\\s*\\(`, 'g');
    let m;
    while ((m = re.exec(code)) !== null) {
      calls.push({ index: m.index, line: lineOf(code, m.index), via, name: `${ns}.createSandbox` });
    }
  }
  calls.sort((a, b) => a.index - b.index);
  return calls;
}

/** 收集从 os/node:os 导入的 tmpdir 绑定（named，含别名）与命名空间/默认导入（如 os、import * as o、require('os')）。 */
function collectOsTempBindings(source, code) {
  const named = new Set();
  const namespaces = new Set();
  for (const imp of collectStaticModuleImports(source, code)) {
    if (!OS_SPECIFIERS.has(imp.specifier)) continue;
    for (const item of imp.named) if (item.imported === 'tmpdir') named.add(item.local);
    if (imp.namespace) namespaces.add(imp.namespace);
    if (imp.defaultName) namespaces.add(imp.defaultName);
  }
  const keywordAt = (index) => code.startsWith('const', index) || code.startsWith('let', index) || code.startsWith('var', index);
  const addDestructured = (inner) => {
    for (const rawItem of inner.split(',')) {
      const item = rawItem.trim();
      if (!item) continue;
      const parts = item.split(/\s*:\s*/);
      if (parts[0].replace(/^type\s+/, '').trim() === 'tmpdir') named.add((parts[1] || parts[0]).trim());
    }
  };
  let m;
  const reqDestructuring = /\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*require\s*\(\s*(['"])(?:node:)?os\2\s*\)/g;
  while ((m = reqDestructuring.exec(source)) !== null) if (keywordAt(m.index)) addDestructured(m[1]);
  const reqDefault = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*(['"])(?:node:)?os\2\s*\)/g;
  while ((m = reqDefault.exec(source)) !== null) if (keywordAt(m.index)) namespaces.add(m[1]);
  const dynDestructuring = /\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*(?:await\s+)?import\s*\(\s*(['"])(?:node:)?os\2\s*\)/g;
  while ((m = dynDestructuring.exec(source)) !== null) if (keywordAt(m.index)) addDestructured(m[1]);
  const dynDefault = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?import\s*\(\s*(['"])(?:node:)?os\2\s*\)/g;
  while ((m = dynDefault.exec(source)) !== null) if (keywordAt(m.index)) namespaces.add(m[1]);
  return { named, namespaces };
}

/** 文本/表达式里是否出现 TEMP 类临时根：os.tmpdir()（任意命名空间/默认导入别名）、named tmpdir()、require('os').tmpdir()、process.env.TEMP/TMP/TMPDIR 或下标形式。 */
function containsTempRoot(codeText, origText, osBindings) {
  if (/\bprocess\s*\.\s*env\s*\.\s*(?:TEMP|TMP|TMPDIR)\b/.test(codeText)) return true;
  for (const ns of new Set(['os', ...osBindings.namespaces])) {
    if (new RegExp(`\\b${escapeRegExp(ns)}\\s*\\.\\s*tmpdir\\s*\\(`).test(codeText)) return true;
  }
  for (const name of osBindings.named) {
    if (new RegExp(`\\b${escapeRegExp(name)}\\s*\\(`).test(codeText)) return true;
  }
  const reqInline = /require\s*\(\s*(['"])(?:node:)?os\1\s*\)\s*\.\s*tmpdir\s*\(/g;
  const bracketEnv = /process\s*\.\s*env\s*\[\s*(['"])(TEMP|TMP|TMPDIR)\1\s*\]/g;
  let m;
  while ((m = reqInline.exec(origText)) !== null) if (codeText.slice(m.index, m.index + 7) === 'require') return true;
  while ((m = bracketEnv.exec(origText)) !== null) if (codeText.slice(m.index, m.index + 7) === 'process') return true;
  return false;
}

/** 找局部变量里「持有 TEMP 根或由 mkdtemp/tmpRoot 创建出来」的名字（传递闭包，最多迭代到不动点）。 */
function findTempTaintedNames(source, code, osBindings) {
  const tainted = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    const declRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*/g;
    let m;
    while ((m = declRe.exec(source)) !== null) {
      const keyword = /^(const|let|var)/.exec(m[0]);
      if (!keyword || !code.startsWith(keyword[1], m.index)) continue;
      const name = m[1];
      if (tainted.has(name)) continue;
      const rhsStart = m.index + m[0].length;
      const tailCode = code.slice(rhsStart, rhsStart + 800);
      const tailOrig = source.slice(rhsStart, rhsStart + 800);
      const stop = /[;\r\n]/.exec(tailCode);
      const end = stop ? stop.index : tailCode.length;
      const rhsCode = tailCode.slice(0, end);
      const rhsOrig = tailOrig.slice(0, end);
      let hit = containsTempRoot(rhsCode, rhsOrig, osBindings)
        || /\bmkdtemp(?:Sync)?\s*\(/.test(rhsCode)
        || /\b(?:__)?createIsolatedHome\s*\(/.test(rhsCode)
        || /\btmpRoot\s*\(/.test(rhsCode);
      if (!hit) {
        for (const prior of tainted) {
          if (new RegExp(`\\b${escapeRegExp(prior)}\\b`).test(rhsCode)) { hit = true; break; }
        }
      }
      if (hit) { tainted.add(name); changed = true; }
    }
    const envDestructureRe = /\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*process\.env\b/g;
    while ((m = envDestructureRe.exec(source)) !== null) {
      const keyword = /^(const|let|var)/.exec(m[0]);
      if (!keyword || !code.startsWith(keyword[1], m.index)) continue;
      for (const rawItem of m[1].split(',')) {
        const item = rawItem.trim();
        if (!item) continue;
        const parts = item.split(/\s*:\s*/);
        const sourceName = parts[0].trim();
        const local = (parts[1] || parts[0]).trim();
        if ((sourceName === 'TEMP' || sourceName === 'TMP' || sourceName === 'TMPDIR') && local && !tainted.has(local)) {
          tainted.add(local);
          changed = true;
        }
      }
    }
  }
  return tainted;
}

function findMatchingParen(code, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 找出「代码级临时目录/文件触碰点」：不再靠固定的 mkdtemp/os.tmpdir 拼写白名单，而是覆盖实际 API 面：
 *   · 无条件：mkdtemp/mkdtempSync（本身就造临时目录）、隔离助手 createIsolatedHome/tmpRoot；
 *   · 目录创建 API：mkdir/mkdirSync（含 fs.mkdirSync、fsp.mkdir、named import、fs.promises.mkdir 等）落点与 TEMP 根/持有 TEMP 的变量相连；
 *   · 文件写入/打开 API：writeFile/writeFileSync/createWriteStream/appendFile/open/copyFile/rename（含 promises/named import）落到 TEMP 类路径；
 *   · 直接 TEMP 根 API：os.tmpdir()（含命名空间别名）、import { tmpdir } 的任意别名调用、require('os').tmpdir()；
 *   · process.env.TEMP/TMP/TMPDIR 本身作为 TEMP 根来源参与上面的 API 落点判定（含 { TEMP } = process.env 解构与变量传递）。
 * 注释/字符串里的字样已由 code-view 抹掉，不产生触碰点。
 */
function findTempTouchOccurrences(rel, source) {
  const code = toCodeOnly(source);
  const osBindings = collectOsTempBindings(source, code);
  const tainted = findTempTaintedNames(source, code, osBindings);
  const found = new Map();
  const add = (index, type) => {
    if (!Number.isInteger(index) || index < 0) return;
    const key = `${index}:${type}`;
    if (!found.has(key)) found.set(key, { type, index, line: lineOf(code, index) });
  };
  let m;

  const mkdtempRe = /\b(mkdtempSync|mkdtemp)\s*\(/g;
  while ((m = mkdtempRe.exec(code)) !== null) add(m.index, m[1]);

  const fsApiRe = /\b(mkdirSync|mkdir|writeFileSync|writeFile|createWriteStream|appendFileSync|appendFile|openSync|open|copyFileSync|copyFile|renameSync|rename)\s*\(/g;
  while ((m = fsApiRe.exec(code)) !== null) {
    const before = code.slice(Math.max(0, m.index - 24), m.index);
    if (/\bfunction\s*$/.test(before)) continue;
    const openIdx = m.index + m[0].lastIndexOf('(');
    const closeIdx = findMatchingParen(code, openIdx);
    if (closeIdx < 0) continue;
    const argsCode = code.slice(openIdx + 1, closeIdx);
    const argsOrig = source.slice(openIdx + 1, closeIdx);
    let linked = containsTempRoot(argsCode, argsOrig, osBindings);
    if (!linked) {
      for (const name of tainted) {
        if (new RegExp(`\\b${escapeRegExp(name)}\\b`).test(argsCode)) { linked = true; break; }
      }
    }
    if (linked) add(m.index, `${m[1]}→TEMP`);
  }

  for (const ns of new Set(['os', ...osBindings.namespaces])) {
    const nsTmpRe = new RegExp(`\\b${escapeRegExp(ns)}\\s*\\.\\s*tmpdir\\s*\\(`, 'g');
    while ((m = nsTmpRe.exec(code)) !== null) add(m.index, 'os.tmpdir');
  }
  for (const name of osBindings.named) {
    const namedTmpRe = new RegExp(`\\b${escapeRegExp(name)}\\s*\\(`, 'g');
    while ((m = namedTmpRe.exec(code)) !== null) add(m.index, 'tmpdir');
  }
  const reqTmpRe = /require\s*\(\s*(['"])(?:node:)?os\1\s*\)\s*\.\s*tmpdir\s*\(/g;
  while ((m = reqTmpRe.exec(source)) !== null) if (code.startsWith('require', m.index)) add(m.index, 'os.tmpdir');

  const helperRes = [
    { type: 'createIsolatedHome', re: /\b(?:__)?createIsolatedHome\s*\(/g },
    { type: 'tmpRoot', re: /\btmpRoot\s*\(/g },
  ];
  for (const { type, re } of helperRes) {
    while ((m = re.exec(code)) !== null) add(m.index, type);
  }
  return [...found.values()].sort((a, b) => a.index - b.index || a.type.localeCompare(b.type));
}

/** 纯函数：分析一份源码里的首个临时目录/文件触碰点，以及首个来自 vendored 沙箱 import 的 createSandbox 调用。 */
function analyzeSource(rel, source) {
  const code = toCodeOnly(source);
  const firstCreation = findTempTouchOccurrences(rel, source)[0] || null;
  const { bindings, namespaces } = collectTrustedSandboxBindings(source, code, rel);
  const firstSandbox = findTrustedSandboxCalls(code, bindings, namespaces)[0] || null;
  const mentionsSandboxCall = /\bcreateSandbox\s*\(/.test(code);
  return { rel, firstCreation, firstSandbox, mentionsSandboxCall, bindings: [...bindings.keys()], namespaces: [...namespaces.keys()] };
}

function violationFor(analysis) {
  const { rel, firstCreation, firstSandbox } = analysis;
  if (!firstCreation) return null;
  if (!firstSandbox) {
    if (analysis.mentionsSandboxCall) {
      return `漏接：${rel} 的首个代码级临时目录/文件触碰点 [${firstCreation.type}] 在第 ${firstCreation.line} 行；文件里的 createSandbox(...) 是本地同名声明/空桩或字符串字面量，不是从 vendored ${VENDORED_SANDBOX_REL} import/dynamic import 的绑定`;
    }
    return `漏接：${rel} 的首个代码级临时目录/文件触碰点 [${firstCreation.type}] 在第 ${firstCreation.line} 行，之前没有任何从 vendored ${VENDORED_SANDBOX_REL} import/dynamic import 的 createSandbox(...) 调用`;
  }
  if (firstSandbox.index > firstCreation.index) {
    return `顺序错：${rel} 在第 ${firstCreation.line} 行先用 [${firstCreation.type}] 触碰临时目录/文件，第 ${firstSandbox.line} 行才调 createSandbox(...)（vendored import 的绑定 ${firstSandbox.name}）`;
  }
  return null;
}

/**
 * 找出源码里「受审形状」的 mkdtemp 调用（注释/字符串里写样的不算）。
 * toCodeOnly 保留偏移与换行但抹掉字面量内容，所以形状正则跑在原文上，再用 code 视图核对命中起点确实是代码。
 */
function findApprovedTmpCalls(source, code) {
  const global = new RegExp(APPROVED_TMP_CALL_SOURCE, 'g');
  const calls = [];
  let m;
  while ((m = global.exec(source)) !== null) {
    if (code.slice(m.index, m.index + 8).trim() === '') continue; // 命中落在注释/字符串里（code 视图为空）
    calls.push({
      index: m.index,
      end: m.index + m[0].length,
      line: source.slice(0, m.index).split('\n').length,
      varName: m[1],
      prefix: m[3],
    });
  }
  return calls;
}

/** lib 单文件审计：全部创建点逐个核对受审登记 + 受审调用点的 finally 整根回收义务。 */
function auditLibSource(rel, source) {
  const code = toCodeOnly(source);
  const occurrences = findTempTouchOccurrences(rel, source);
  const approvedCalls = findApprovedTmpCalls(source, code);
  const violations = [];
  const approved = [];
  const covered = new Set();
  for (const call of approvedCalls) {
    for (const occ of occurrences) {
      if (occ.index >= call.index && occ.index < call.end) covered.add(occ.index);
    }
    const exception = RUNTIME_TMP_EXCEPTIONS.find((item) => item.file === rel && item.api === 'mkdtempSync' && item.prefix === call.prefix);
    if (!exception) {
      violations.push(`未审运行期临时创建：${rel}:${call.line} [mkdtempSync] 前缀 ${call.prefix} 不在 RUNTIME_TMP_EXCEPTIONS 登记表里（lib 不得静默裸建系统临时目录；请登记受审例外或迁回共享沙箱入口）`);
      continue;
    }
    const cleanupRe = new RegExp(`finally\\s*\\{[\\s\\S]{0,1200}?\\brmSync\\(\\s*${escapeRegExp(call.varName)}\\s*,\\s*\\{\\s*recursive\\s*:\\s*true\\s*,\\s*force\\s*:\\s*true\\s*,?\\s*\\}\\s*\\)`);
    const cleaned = cleanupRe.test(code.slice(call.end));
    if (!cleaned) {
      violations.push(`受审例外缺回收：${rel}:${call.line} [${exception.label}] 没有在自己的 finally 里 fs.rmSync(${call.varName}, { recursive: true, force: true }) 整根回收（受审例外必须清后 0 残留）`);
    }
    approved.push({
      rel,
      line: call.line,
      varName: call.varName,
      prefix: call.prefix,
      api: 'mkdtempSync',
      cleaned,
      label: exception.label,
      runtimePolicy: exception.runtimePolicy,
      residualCriteria: exception.residualCriteria,
    });
  }
  for (const occ of occurrences) {
    if (covered.has(occ.index)) continue;
    violations.push(`未审运行期临时创建：${rel}:${occ.line} [${occ.type}] 未在 RUNTIME_TMP_EXCEPTIONS 登记（禁止静默裸建；生产 lib 不得依赖开发沙箱）`);
  }
  return { occurrences, approved, violations };
}

/** lib 全量审计：新增未登记创建点、登记失效、缺回收，三类都红；返回真实扫描数量。 */
function auditLib(root) {
  const files = listLibFiles(root);
  const audit = { files, scanned: files.length, creationCount: 0, approved: [], violations: [] };
  const matched = new Set();
  for (const rel of files) {
    let source = '';
    try {
      source = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch (error) {
      audit.violations.push(`读不了：${rel} —— ${error && error.message ? error.message : error}`);
      continue;
    }
    const one = auditLibSource(rel, source);
    audit.creationCount += one.occurrences.length;
    audit.approved.push(...one.approved);
    audit.violations.push(...one.violations);
    for (const item of one.approved) matched.add(`${item.rel}|${item.api}|${item.prefix}`);
  }
  for (const exception of RUNTIME_TMP_EXCEPTIONS) {
    if (!matched.has(`${exception.file}|${exception.api}|${exception.prefix}`)) {
      audit.violations.push(`受审例外失效：${exception.file} 找不到已登记的 ${exception.api}(path.join(os.tmpdir(), '${exception.prefix}')) 调用点（代码改了请同步 RUNTIME_TMP_EXCEPTIONS；不允许留下失效的「已审」豁免）`);
    }
  }
  return audit;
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

/** 纯解析：git worktree list --porcelain → [{ path, head, branch, detached, bare, locked, prunable }]。 */
function parseWorktreePorcelain(text) {
  const entries = [];
  let current = null;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      if (current) { entries.push(current); current = null; }
      continue;
    }
    const space = line.indexOf(' ');
    const key = space < 0 ? line : line.slice(0, space);
    const value = space < 0 ? '' : line.slice(space + 1);
    if (key === 'worktree') {
      if (current) entries.push(current);
      current = { path: value, head: null, branch: null, detached: false, bare: false, locked: false, prunable: false };
      continue;
    }
    if (!current) continue;
    if (key === 'HEAD') current.head = value;
    else if (key === 'branch') current.branch = value.replace(/^refs\/heads\//, '');
    else if (key === 'detached') current.detached = true;
    else if (key === 'bare') current.bare = true;
    else if (key === 'locked') current.locked = true;
    else if (key === 'prunable') current.prunable = true;
  }
  if (current) entries.push(current);
  return entries;
}

/** 只读列出与 root 同一 common dir 的全部注册 worktree。root 不是 git 检出（例如自测用普通副本）时标记 unavailable 而非失败。 */
function listRegisteredWorktrees(root) {
  if (!fs.existsSync(path.join(root, '.git'))) {
    return { available: false, failed: false, reason: 'root 不是 git 检出（无 .git；自测普通副本仅扫描自身）', entries: [] };
  }
  const result = spawnSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.error || result.status !== 0) {
    return {
      available: false,
      failed: true,
      reason: `git worktree list 失败：status=${result.status}${result.error ? ` error=${result.error.message}` : ''}${result.stderr ? ` stderr=${String(result.stderr).trim().slice(0, 300)}` : ''}`,
      entries: [],
    };
  }
  return { available: true, failed: false, reason: '', entries: parseWorktreePorcelain(result.stdout) };
}

/**
 * 审计全部注册 worktrees：主树本身按 A/B 已扫；其他每个仍可执行的注册副本按同一规则扫描它自己的入口与 lib，
 * 任一违规都归因到该副本路径/分支/HEAD 并计入总违规。只读，不修改或删除任何副本。
 */
function auditRegisteredWorktrees(root) {
  const listing = listRegisteredWorktrees(root);
  const report = { available: listing.available, failed: listing.failed, reason: listing.reason, total: 0, others: [], violations: [] };
  if (!listing.available) {
    if (listing.failed) report.violations.push(`worktree 审计失败：${listing.reason}`);
    return report;
  }
  report.total = listing.entries.length;
  for (const entry of listing.entries) {
    if (samePath(entry.path, root)) continue;
    const wt = {
      path: path.resolve(entry.path),
      branch: entry.branch || (entry.detached ? '(detached)' : '(bare)'),
      head: entry.head || '',
      locked: entry.locked,
      missing: false,
      reason: '',
      files: 0,
      entries: 0,
      violations: [],
    };
    if (entry.prunable || entry.bare || !fs.existsSync(wt.path)) {
      wt.missing = true;
      wt.reason = entry.prunable ? 'prunable（git 标记不可用）' : entry.bare ? 'bare（无工作树可执行）' : '目录不存在';
      report.others.push(wt);
      continue;
    }
    let scan;
    let lib;
    try {
      scan = scanTree(wt.path);
      lib = auditLib(wt.path);
    } catch (error) {
      wt.violations.push(`扫描失败：${error && error.message ? error.message : error}`);
      for (const violation of wt.violations) {
        report.violations.push(`注册 worktree ${wt.path}（分支 ${wt.branch}，HEAD ${wt.head ? wt.head.slice(0, 7) : '?'}）：${violation}`);
      }
      report.others.push(wt);
      continue;
    }
    wt.files = scan.files.length;
    wt.entries = scan.entries.length;
    wt.violations = [...scan.violations, ...lib.violations];
    for (const violation of wt.violations) {
      report.violations.push(`注册 worktree ${wt.path}（分支 ${wt.branch}，HEAD ${wt.head ? wt.head.slice(0, 7) : '?'}）：${violation}`);
    }
    report.others.push(wt);
  }
  return report;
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
  push(`正例：真实入口 ${realRel} 本身通过（vendored import 的 createSandbox 在首个创建点之前）`,
    Boolean(baseline.firstCreation) && Boolean(baseline.firstSandbox) && !violationFor(baseline));

  const removed = removeBootstrap(realSource);
  const removedAnalysis = analyzeSource(realRel, removed);
  const removedViolation = violationFor(removedAnalysis) || '';
  push(`漏接：删掉 ${realRel} 的接入样板 ⇒ 必须点名该文件`,
    removed !== realSource && Boolean(removedAnalysis.firstCreation) && !removedAnalysis.firstSandbox
    && removedViolation.includes('漏接') && removedViolation.includes(realRel), removedViolation);

  const orderRel = 'scripts/negative-order-bad.mjs';
  const orderSource = "import fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\nimport { createSandbox } from '../test/support/dsh-test-sandbox/index.mjs';\nconst d = fs.mkdtempSync(path.join(os.tmpdir(), 'x-'));\ncreateSandbox({ owner: 'dsh-tool-visibility' });\n";
  const orderViolation = violationFor(analyzeSource(orderRel, orderSource)) || '';
  push('顺序错：vendored import 的 createSandbox 若排在 mkdtempSync 之后 ⇒ 必须报顺序错并点名',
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

  // ── 正例来源必须是 vendored dsh-test-sandbox 的 import/dynamic import，而不是同名文字 ──
  const stubRel = 'scripts/negative-local-stub-bad.mjs';
  const stubSource = "import fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\nfunction createSandbox() { /* 本地同名空桩 */ }\ncreateSandbox();\nconst d = fs.mkdtempSync(path.join(os.tmpdir(), 'stub-'));\n";
  const stubAnalysis = analyzeSource(stubRel, stubSource);
  const stubViolation = violationFor(stubAnalysis) || '';
  push('同名空桩（内存）：本地 function createSandbox(){} 不算接入 ⇒ 必须报漏接、点名并说明本地同名声明/空桩',
    Boolean(stubAnalysis.firstCreation) && !stubAnalysis.firstSandbox
    && stubViolation.includes('漏接') && stubViolation.includes(stubRel) && stubViolation.includes('本地同名'), stubViolation);

  const stubArrowRel = 'scripts/negative-local-arrow-bad.mjs';
  const stubArrowSource = "import fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\nconst createSandbox = () => {};\ncreateSandbox({ owner: 'x' });\nconst d = fs.mkdirSync(path.join(os.tmpdir(), 'stub-'), { recursive: true });\n";
  const stubArrowAnalysis = analyzeSource(stubArrowRel, stubArrowSource);
  const stubArrowViolation = violationFor(stubArrowAnalysis) || '';
  push('同名空桩（内存，箭头函数字面量）：const createSandbox = () => {} 不算接入 ⇒ 必须报漏接并点名',
    Boolean(stubArrowAnalysis.firstCreation) && !stubArrowAnalysis.firstSandbox
    && stubArrowViolation.includes('漏接') && stubArrowViolation.includes(stubArrowRel), stubArrowViolation);

  // ── 实际 API 面：named-import tmpdir + mkdirSync / TEMP 环境变量 + writeFileSync / createWriteStream ──
  const tmpdirMkdirRel = 'scripts/negative-tmpdir-mkdir-bad.mjs';
  const tmpdirMkdirSource = "import fs from 'node:fs';\nimport path from 'node:path';\nimport { tmpdir } from 'node:os';\nconst d = fs.mkdirSync(path.join(tmpdir(), 'w-'), { recursive: true });\n";
  const tmpdirMkdirAnalysis = analyzeSource(tmpdirMkdirRel, tmpdirMkdirSource);
  const tmpdirMkdirViolation = violationFor(tmpdirMkdirAnalysis) || '';
  push('实际 API 面（内存）：import { tmpdir } + fs.mkdirSync(path.join(tmpdir(), …)) ⇒ 必须识别为临时触碰点并报漏接点名（不能当辅助文件）',
    Boolean(tmpdirMkdirAnalysis.firstCreation) && /mkdirSync/.test(tmpdirMkdirAnalysis.firstCreation.type)
    && tmpdirMkdirViolation.includes('漏接') && tmpdirMkdirViolation.includes(tmpdirMkdirRel), tmpdirMkdirViolation || JSON.stringify(tmpdirMkdirAnalysis.firstCreation));

  const envWriteRel = 'scripts/negative-env-write-bad.mjs';
  const envWriteSource = "import fs from 'node:fs';\nimport path from 'node:path';\nconst base = process.env.TEMP;\nfs.writeFileSync(path.join(base, 'leak.txt'), 'x');\n";
  const envWriteAnalysis = analyzeSource(envWriteRel, envWriteSource);
  const envWriteViolation = violationFor(envWriteAnalysis) || '';
  push('实际 API 面（内存）：process.env.TEMP 传入 fs.writeFileSync ⇒ 必须识别为 writeFileSync→TEMP 并报漏接点名',
    Boolean(envWriteAnalysis.firstCreation) && envWriteAnalysis.firstCreation.type === 'writeFileSync→TEMP'
    && envWriteViolation.includes('漏接') && envWriteViolation.includes(envWriteRel), envWriteViolation || JSON.stringify(envWriteAnalysis.firstCreation));

  const streamWriteRel = 'scripts/negative-tmpdir-stream-bad.mjs';
  const streamWriteSource = "import fs from 'node:fs';\nimport path from 'node:path';\nimport { tmpdir as tempBase } from 'node:os';\nfs.createWriteStream(path.join(tempBase(), 'leak.txt'));\n";
  const streamWriteAnalysis = analyzeSource(streamWriteRel, streamWriteSource);
  const streamWriteViolation = violationFor(streamWriteAnalysis) || '';
  push('实际 API 面（内存）：import { tmpdir as tempBase } + fs.createWriteStream ⇒ 必须识别为 createWriteStream→TEMP 并报漏接点名',
    Boolean(streamWriteAnalysis.firstCreation) && streamWriteAnalysis.firstCreation.type === 'createWriteStream→TEMP'
    && streamWriteViolation.includes('漏接') && streamWriteViolation.includes(streamWriteRel), streamWriteViolation || JSON.stringify(streamWriteAnalysis.firstCreation));

  const promisesMkdirRel = 'scripts/negative-fsp-mkdir-bad.mjs';
  const promisesMkdirSource = "import fsp from 'node:fs/promises';\nimport path from 'node:path';\nimport os from 'node:os';\nawait fsp.mkdir(path.join(os.tmpdir(), 'w-'), { recursive: true });\n";
  const promisesMkdirAnalysis = analyzeSource(promisesMkdirRel, promisesMkdirSource);
  const promisesMkdirViolation = violationFor(promisesMkdirAnalysis) || '';
  push('实际 API 面（内存）：fsp.mkdir(path.join(os.tmpdir(), …)) ⇒ 必须识别为 mkdir→TEMP 并报漏接点名',
    Boolean(promisesMkdirAnalysis.firstCreation) && promisesMkdirAnalysis.firstCreation.type === 'mkdir→TEMP'
    && promisesMkdirViolation.includes('漏接') && promisesMkdirViolation.includes(promisesMkdirRel), promisesMkdirViolation || JSON.stringify(promisesMkdirAnalysis.firstCreation));

  const namedFalsePositiveRel = 'scripts/negative-plain-helper.mjs';
  const namedFalsePositiveSource = "import fs from 'node:fs';\nimport path from 'node:path';\n// 笑话：注释里的 tmpdir() / os.tmpdir() / fs.mkdirSync('x') 不算代码\nfunction makeDir(root) { return fs.mkdirSync(path.join(root, 'cache'), { recursive: true }); }\nconst note = 'tmpdir() fs.writeFileSync os.tmpdir()';\nvoid note; void makeDir;\n";
  const namedFalsePositiveAnalysis = analyzeSource(namedFalsePositiveRel, namedFalsePositiveSource);
  push('不误报（内存）：普通非 TEMP 目录的 fs.mkdirSync(root/cache) 与注释/字符串里的 tmpdir 字样 ⇒ 不算临时触碰点',
    namedFalsePositiveAnalysis.firstCreation === null, JSON.stringify(namedFalsePositiveAnalysis.firstCreation));

  // ── lib 运行期审计正反例 ─────────────────────────────────────────────
  const policyRel = 'lib/policy.js';
  const policySource = fs.readFileSync(path.join(PLUGIN_ROOT, policyRel), 'utf8');
  const policyAudit = auditLibSource(policyRel, policySource);
  push(`正例：真实 ${policyRel} 的运行期 dt-protect- mkdtemp 已登记受审例外且 finally 整根回收`,
    policyAudit.violations.length === 0 && policyAudit.approved.length === 1
    && policyAudit.approved[0].cleaned === true && policyAudit.approved[0].prefix === 'dt-protect-',
    policyAudit.violations.join(' | ') || JSON.stringify(policyAudit.approved));

  const plantedLib = `${policySource}\nexport function __plantedLeak() { const plantedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-planted-')); return plantedTmp; }\n`;
  const plantedAudit = auditLibSource(policyRel, plantedLib);
  push('植入裸写：lib/policy.js 追加未登记 mkdtempSync(os.tmpdir(), dtv-planted-) ⇒ 必须报未审运行期创建并点名',
    plantedAudit.violations.some((v) => v.includes('未审运行期临时创建') && v.includes('lib/policy.js') && v.includes('dtv-planted-')),
    plantedAudit.violations.join(' | '));

  const libNoCleanup = policySource.replace('fs.rmSync(tmpDir, { recursive: true, force: true });', '/* cleanup removed */');
  const noCleanupAudit = auditLibSource(policyRel, libNoCleanup);
  push('缺回收：删掉受审例外的 finally rmSync(tmpDir, …) ⇒ 必须报受审例外缺回收并点名',
    libNoCleanup !== policySource && noCleanupAudit.violations.some((v) => v.includes('受审例外缺回收') && v.includes('lib/policy.js')),
    noCleanupAudit.violations.join(' | '));

  const renamedLib = policySource.replace("'dt-protect-'", "'dt-other-'");
  const renamedAudit = auditLibSource(policyRel, renamedLib);
  push('改名绕过：把受审前缀改成 dt-other- ⇒ 新调用点必须报未审运行期创建（不是按文件整份放行）',
    renamedLib !== policySource && renamedAudit.violations.some((v) => v.includes('未审运行期临时创建') && v.includes('dt-other-')),
    renamedAudit.violations.join(' | '));

  const commentedLib = `${policySource}\n// fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-comment-only-'))\n`;
  const commentedAudit = auditLibSource(policyRel, commentedLib);
  push('注释不算：lib 里注释写着 mkdtempSync/os.tmpdir ⇒ 不得误报',
    commentedAudit.violations.length === 0, commentedAudit.violations.join(' | '));

  // ── worktree porcelain 解析 ─────────────────────────────────────────
  // 夹具只用与机器无关的占位路径（不写盘符/用户目录；本仓 verify-no-local-paths 会扫这一段源码）。
  const porcelain = 'worktree /sandbox/main-checkout\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/master\n\nworktree /sandbox/old-checkout\nHEAD 2222222222222222222222222222222222222222\nbranch refs/heads/t46-ledger\nlocked reason\n\n';
  const parsed = parseWorktreePorcelain(porcelain);
  push('worktrees：porcelain 解析列出主树与旧副本（路径/分支/HEAD/locked）',
    parsed.length === 2 && parsed[0].path === '/sandbox/main-checkout' && parsed[0].branch === 'master'
    && parsed[1].path === '/sandbox/old-checkout' && parsed[1].branch === 't46-ledger' && parsed[1].locked === true
    && parsed[1].head === '2222222222222222222222222222222222222222', JSON.stringify(parsed));
  return results;
}

/** 磁盘负例自测（--selftest）：在沙箱里复制一份插件，故意改坏副本（含真实 git 仓库与旧分支 worktree），跑真实 CLI 看退出码与点名。 */
function runFilesystemSelfTests(root) {
  const results = [];
  const push = (label, ok, detail) => results.push({ label, ok: Boolean(ok), detail });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-coverage-selftest-'));
  const copyRoot = path.join(work, 'repo');
  const legacyWorktree = path.join(work, 'legacy-wt');
  const gitRun = (args, cwd = copyRoot) => spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const gitIdentity = ['-c', 'user.name=DSH Coverage Selftest', '-c', 'user.email=selftest@example.invalid', '-c', 'commit.gpgsign=false'];
  try {
    fs.mkdirSync(copyRoot, { recursive: true });
    fs.cpSync(path.join(root, 'scripts'), path.join(copyRoot, 'scripts'), { recursive: true });
    fs.cpSync(path.join(root, 'test'), path.join(copyRoot, 'test'), { recursive: true });
    fs.cpSync(path.join(root, 'lib'), path.join(copyRoot, 'lib'), { recursive: true });
    if (fs.existsSync(path.join(root, 'docs', 'prove-q1.mjs'))) {
      fs.mkdirSync(path.join(copyRoot, 'docs'), { recursive: true });
      fs.copyFileSync(path.join(root, 'docs', 'prove-q1.mjs'), path.join(copyRoot, 'docs', 'prove-q1.mjs'));
    }
    const runCopy = () => spawnSync(process.execPath, [SELF_PATH, '--root', copyRoot, '--no-selftest'], { encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 32 * 1024 * 1024 });
    const outputOf = (run) => `${run.stdout || ''}${run.stderr || ''}`;
    const baseline = runCopy();
    push('对照：未改坏的临时副本（尚无 git 注册）⇒ CLI exit 0', baseline.status === 0,
      `status=${baseline.status} ${outputOf(baseline).split(/\r?\n/).slice(-3).join(' | ').slice(0, 300)}`);

    // ── 真实 git 临时仓库（在沙箱内）：作为注册 worktree 审计的对照与旧分支负例的宿主 ──
    const gInit = gitRun(['init', '-q', '-b', 'master']);
    const gAdd = gitRun(['add', '-A']);
    const gCommit = gitRun([...gitIdentity, 'commit', '-q', '-m', 'guarded baseline']);
    push('自测夹具：沙箱内临时 git 仓库初始化并提交受保护基线', gInit.status === 0 && gAdd.status === 0 && gCommit.status === 0,
      `${gInit.status}/${gAdd.status}/${gCommit.status} ${String(gCommit.stderr || '').trim().slice(0, 240)}`);
    const withGit = runCopy();
    push('对照：临时仓库自身是唯一注册 worktree ⇒ CLI exit 0（不误报自己）', withGit.status === 0,
      `status=${withGit.status} ${outputOf(withGit).split(/\r?\n/).slice(-3).join(' | ').slice(0, 300)}`);

    const targetRel = 'scripts/verify-save-fallback.mjs';
    const target = path.join(copyRoot, targetRel);
    const pristine = fs.readFileSync(target, 'utf8');
    fs.writeFileSync(target, removeBootstrap(pristine), 'utf8');
    const broken = runCopy();
    const brokenOut = outputOf(broken);
    push(`漏接：删掉副本 ${targetRel} 的接入样板 ⇒ CLI exit≠0 且点名该文件`,
      broken.status !== 0 && brokenOut.includes(targetRel) && brokenOut.includes('漏接'),
      `status=${broken.status} 是否点名=${brokenOut.includes(targetRel)}`);
    fs.writeFileSync(target, pristine, 'utf8');

    const orderRel = 'scripts/verify-order-bad.mjs';
    const orderFile = path.join(copyRoot, orderRel);
    fs.writeFileSync(orderFile, "import fs from 'node:fs';\nimport { createSandbox } from '../test/support/dsh-test-sandbox/index.mjs';\nconst d = fs.mkdtempSync('x');\ncreateSandbox({ owner: 'dsh-tool-visibility' });\n", 'utf8');
    const order = runCopy();
    const orderOut = outputOf(order);
    push(`顺序错：副本新增先创建后接 vendored createSandbox 的 ${orderRel} ⇒ CLI exit≠0 且报顺序错并点名`,
      order.status !== 0 && orderOut.includes(orderRel) && orderOut.includes('顺序错'),
      `status=${order.status} 是否点名=${orderOut.includes(orderRel)}`);
    fs.rmSync(orderFile, { force: true });

    const rawRel = 'scripts/verify-planted-raw.mjs';
    const rawFile = path.join(copyRoot, rawRel);
    fs.writeFileSync(rawFile, "import fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\nconst d = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-planted-raw-'));\n", 'utf8');
    const rawRun = runCopy();
    const rawOut = outputOf(rawRun);
    push(`植入裸写：副本新增未接沙箱的 ${rawRel}（直接 mkdtempSync(os.tmpdir())） ⇒ CLI exit≠0、报漏接并点名`,
      rawRun.status !== 0 && rawOut.includes(rawRel) && rawOut.includes('漏接'),
      `status=${rawRun.status} 是否点名=${rawOut.includes(rawRel)} 报漏接=${rawOut.includes('漏接')}`);
    fs.rmSync(rawFile, { force: true });

    const stubRel = 'scripts/verify-local-stub-bad.mjs';
    const stubFile = path.join(copyRoot, stubRel);
    fs.writeFileSync(stubFile, "import fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\nfunction createSandbox() { /* 本地同名空桩 */ }\ncreateSandbox();\nconst d = fs.mkdtempSync(path.join(os.tmpdir(), 'stub-'));\n", 'utf8');
    const stubRun = runCopy();
    const stubOut = outputOf(stubRun);
    push(`植入同名空桩：副本新增 ${stubRel}（本地 function createSandbox(){} 空桩） ⇒ CLI exit≠0、报漏接并点名该文件与本地同名声明`,
      stubRun.status !== 0 && stubOut.includes(stubRel) && stubOut.includes('漏接') && stubOut.includes('本地同名'),
      `status=${stubRun.status} 点名=${stubOut.includes(stubRel)} 报漏接=${stubOut.includes('漏接')} 本地同名=${stubOut.includes('本地同名')}`);
    fs.rmSync(stubFile, { force: true });

    const tmpdirMkdirRel = 'scripts/verify-tmpdir-mkdir-bad.mjs';
    const tmpdirMkdirFile = path.join(copyRoot, tmpdirMkdirRel);
    fs.writeFileSync(tmpdirMkdirFile, "import fs from 'node:fs';\nimport path from 'node:path';\nimport { tmpdir } from 'node:os';\nfs.mkdirSync(path.join(tmpdir(), 'w-'), { recursive: true });\n", 'utf8');
    const tmpdirMkdirRun = runCopy();
    const tmpdirMkdirOut = outputOf(tmpdirMkdirRun);
    push(`实际 API 面（磁盘）：副本新增 ${tmpdirMkdirRel}（import { tmpdir } + fs.mkdirSync） ⇒ CLI exit≠0、按 mkdirSync→TEMP 报漏接并点名`,
      tmpdirMkdirRun.status !== 0 && tmpdirMkdirOut.includes(tmpdirMkdirRel) && tmpdirMkdirOut.includes('mkdirSync→TEMP') && tmpdirMkdirOut.includes('漏接'),
      `status=${tmpdirMkdirRun.status} 点名=${tmpdirMkdirOut.includes(tmpdirMkdirRel)} 识别mkdirSync→TEMP=${tmpdirMkdirOut.includes('mkdirSync→TEMP')}`);
    fs.rmSync(tmpdirMkdirFile, { force: true });

    // ── lib 运行期例外：植入未审裸写 / 删回收 / 改名绕过，三种都必须红 ──
    const copyPolicy = path.join(copyRoot, 'lib', 'policy.js');
    const copyPolicyPristine = fs.readFileSync(copyPolicy, 'utf8');
    fs.writeFileSync(copyPolicy, `${copyPolicyPristine}\nexport function __plantedLeak() { const plantedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-planted-lib-')); return plantedTmp; }\n`, 'utf8');
    const libPlanted = runCopy();
    const libPlantedOut = outputOf(libPlanted);
    push("植入裸写：副本 lib/policy.js 追加未登记 mkdtempSync(path.join(os.tmpdir(), 'dtv-planted-lib-')) ⇒ CLI exit≠0 且点名「未审运行期临时创建：lib/policy.js」",
      libPlanted.status !== 0 && libPlantedOut.includes('未审运行期临时创建：lib/policy.js') && libPlantedOut.includes('dtv-planted-lib-'),
      `status=${libPlanted.status} 点名lib=${libPlantedOut.includes('lib/policy.js')} 报未审=${libPlantedOut.includes('未审运行期临时创建')}`);
    fs.writeFileSync(copyPolicy, copyPolicyPristine, 'utf8');

    const libNoCleanupSource = copyPolicyPristine.replace('fs.rmSync(tmpDir, { recursive: true, force: true });', '/* cleanup removed for selftest */');
    fs.writeFileSync(copyPolicy, libNoCleanupSource, 'utf8');
    const libNoCleanup = runCopy();
    const libNoCleanupOut = outputOf(libNoCleanup);
    push('禁用回收：删掉副本 lib/policy.js 受审调用的 finally rmSync(tmpDir, …) ⇒ CLI exit≠0 且报「受审例外缺回收」并点名 lib/policy.js',
      libNoCleanupSource !== copyPolicyPristine && libNoCleanup.status !== 0 && libNoCleanupOut.includes('受审例外缺回收') && libNoCleanupOut.includes('lib/policy.js'),
      `status=${libNoCleanup.status} 报缺回收=${libNoCleanupOut.includes('受审例外缺回收')}`);
    fs.writeFileSync(copyPolicy, copyPolicyPristine, 'utf8');

    const libRenamedSource = copyPolicyPristine.replace("'dt-protect-'", "'dt-other-'");
    fs.writeFileSync(copyPolicy, libRenamedSource, 'utf8');
    const libRenamed = runCopy();
    const libRenamedOut = outputOf(libRenamed);
    push('改名绕过：把副本 lib/policy.js 受审前缀改成 dt-other- ⇒ CLI exit≠0，同时报「未审运行期临时创建」与「受审例外失效」',
      libRenamedSource !== copyPolicyPristine && libRenamed.status !== 0
      && libRenamedOut.includes('未审运行期临时创建：lib/policy.js') && libRenamedOut.includes('dt-other-') && libRenamedOut.includes('受审例外失效：lib/policy.js'),
      `status=${libRenamed.status} 未审=${libRenamedOut.includes('未审运行期临时创建')} 失效=${libRenamedOut.includes('受审例外失效')}`);
    fs.writeFileSync(copyPolicy, copyPolicyPristine, 'utf8');

    const afterLibRestored = runCopy();
    push('恢复：lib/policy.js 还原、坏例移除后 ⇒ CLI 再次 exit 0', afterLibRestored.status === 0,
      `status=${afterLibRestored.status} ${outputOf(afterLibRestored).split(/\r?\n/).slice(-3).join(' | ').slice(0, 260)}`);

    // ── 退回旧副本：在临时仓库里提交一个旧版（未接沙箱）分支，再真实 git worktree add 注册出来 ──
    fs.writeFileSync(target, removeBootstrap(pristine), 'utf8');
    const br = gitRun(['checkout', '-q', '-b', 'legacy-raw']);
    const lAdd = gitRun(['add', '-A']);
    const lCommit = gitRun([...gitIdentity, 'commit', '-q', '-m', 'legacy raw temp verify (pre shared sandbox)']);
    push('自测夹具：临时仓库提交 legacy-raw 旧分支（verify-save-fallback 无沙箱接入）', br.status === 0 && lAdd.status === 0 && lCommit.status === 0,
      `${br.status}/${lAdd.status}/${lCommit.status} ${String(br.stderr || '').trim().slice(0, 200)} ${String(lCommit.stderr || '').trim().slice(0, 200)}`);
    const back = gitRun(['checkout', '-q', '--force', 'master']);
    push('自测夹具：临时仓库切回受保护 master', back.status === 0, String(back.stderr || '').trim().slice(0, 240));
    const addWt = gitRun(['worktree', 'add', legacyWorktree, 'legacy-raw']);
    push('自测夹具：从旧分支 legacy-raw 真实 git worktree add 注册副本', addWt.status === 0 && fs.existsSync(legacyWorktree),
      `status=${addWt.status} ${String(addWt.stderr || '').trim().slice(0, 300)}`);
    if (addWt.status === 0) {
      const oldRun = runCopy();
      const oldOut = outputOf(oldRun);
      push('退回旧副本：从旧 branch 重新创建的注册 worktree ⇒ CLI exit≠0，报「陈旧/未覆盖 worktree」并点名副本路径与漏接文件',
        oldRun.status !== 0 && oldOut.includes('陈旧/未覆盖 worktree') && oldOut.includes('legacy-wt') && oldOut.includes('漏接：scripts/verify-save-fallback.mjs'),
        `status=${oldRun.status} 点名副本=${oldOut.includes('legacy-wt')} 点名漏接=${oldOut.includes('漏接：scripts/verify-save-fallback.mjs')} 尾部=${oldOut.split(/\r?\n/).slice(-8).join(' | ').slice(0, 360)}`);
      const wtRemove = gitRun(['worktree', 'remove', legacyWorktree]);
      push('恢复：官方 git worktree remove（无 force）退役旧分支副本成功', wtRemove.status === 0 && !fs.existsSync(legacyWorktree),
        `status=${wtRemove.status} ${String(wtRemove.stderr || '').trim().slice(0, 240)}`);
      const afterRemove = runCopy();
      push('恢复：旧分支副本移除后 ⇒ CLI 再次 exit 0', afterRemove.status === 0,
        `status=${afterRemove.status} ${outputOf(afterRemove).split(/\r?\n/).slice(-3).join(' | ').slice(0, 260)}`);
    }
  } finally {
    try { gitRun(['worktree', 'remove', '--force', legacyWorktree]); } catch { /* 仅清理自测夹具 */ }
    try { gitRun(['worktree', 'prune']); } catch { /* 仅清理自测夹具 */ }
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
    '  default       扫描真仓入口 + lib 运行期例外审计 + 全部注册 worktrees 审计 + 内建内存负例',
    '  --list        另列出每个入口的首个创建点/接入位置',
    '  --selftest    在沙箱临时副本（含临时 git 仓库/旧分支 worktree）上实跑负例，必须 exit≠0 并点名文件',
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
  const libAudit = auditLib(options.root);
  const worktreeAudit = auditRegisteredWorktrees(options.root);
  console.log('check-sandbox-coverage：入口必须在首个代码级临时创建点之前接入共享沙箱；lib 临时创建只能是受审例外；注册的旧 worktrees 不得仍可执行未接沙箱的验证脚本（注释/字符串/正则不算代码）');
  console.log(`扫描目录：${options.root}`);
  console.log(`扫描文件：${scan.files.length} 个（scripts/** + test/**，排除 vendored 副本 ${VENDORED_PREFIX}/**；另含存在的 docs/prove-q1.mjs）`);
  console.log(`入口（有代码级临时创建点、需先接入共享沙箱）：${scan.entries.length} 个`);
  console.log(`辅助文件（无临时创建点，不要求接沙箱）：${scan.auxiliaries.length} 个`);
  console.log(`显式豁免：${scan.exemptions.length} 个`);
  for (const item of scan.exemptions) console.log(`  · ${item.rel}:${item.line} [${item.type}] —— ${item.reason}`);
  console.log(`入口违规：${scan.violations.length} 个`);
  for (const violation of scan.violations) console.log(`  [不过] ${violation}`);
  if (options.list) {
    for (const entry of scan.entries) {
      console.log(`  · ${entry.rel}:${entry.firstCreation.line} [${entry.firstCreation.type}] ← ${entry.firstSandbox ? `vendored ${entry.firstSandbox.via.kind} createSandbox@${entry.firstSandbox.line}` : '缺失（无受信 sandbox import）'}`);
    }
    for (const rel of scan.auxiliaries) console.log(`  · （辅助/无创建点）${rel}`);
  }

  console.log('');
  console.log(`lib 运行期审计：扫描 ${libAudit.scanned} 个文件；创建点 ${libAudit.creationCount} 个；受审例外 ${libAudit.approved.length} 个；违规 ${libAudit.violations.length} 个`);
  for (const item of libAudit.approved) {
    console.log(`  · 受审例外：${item.rel}:${item.line} [${item.api}] 前缀 ${item.prefix}，finally 内 fs.rmSync(${item.varName}, { recursive: true, force: true }) 整根回收 —— ${item.label}`);
    if (item.runtimePolicy) console.log(`      运行期口径：${item.runtimePolicy}`);
    if (item.residualCriteria) console.log(`      ${item.residualCriteria}`);
  }
  for (const violation of libAudit.violations) console.log(`  [不过] ${violation}`);

  console.log('');
  if (worktreeAudit.available) {
    console.log(`注册 worktrees 审计（git worktree list --porcelain）：共 ${worktreeAudit.total} 个（主树 1 + 其他注册 ${worktreeAudit.others.length}）`);
    for (const wt of worktreeAudit.others) {
      const tag = `分支 ${wt.branch}，HEAD ${wt.head ? wt.head.slice(0, 7) : '?'}`;
      if (wt.missing) {
        console.log(`  · [跳过] 其他注册 worktree ${wt.path}（${tag}）：${wt.reason}，无可执行副本`);
        continue;
      }
      if (wt.violations.length === 0) {
        console.log(`  [过] 其他注册 worktree ${wt.path}（${tag}）：扫描 ${wt.files} 文件 / 入口 ${wt.entries} / 违规 0 —— 已接入共享沙箱`);
      } else {
        const entryViolationCount = wt.violations.filter((v) => v.includes('漏接：') || v.includes('顺序错：')).length;
        console.log(`  [不过] 陈旧/未覆盖 worktree ${wt.path}（${tag}）：${entryViolationCount} 个入口未受控，共 ${wt.violations.length} 条违规 —— 仍可执行旧验证脚本且未接入共享沙箱（用 git worktree remove 无 force 退役，或迁到共享沙箱后才可再执行）`);
      }
    }
    console.log(`注册 worktrees 违规：${worktreeAudit.violations.length} 个`);
    for (const violation of worktreeAudit.violations.slice(0, 40)) console.log(`  [不过] ${violation}`);
    if (worktreeAudit.violations.length > 40) console.log(`  …… 另有 ${worktreeAudit.violations.length - 40} 条违规未逐条打印`);
  } else {
    console.log(`注册 worktrees 审计：${worktreeAudit.failed ? '失败' : '跳过'} —— ${worktreeAudit.reason}`);
    for (const violation of worktreeAudit.violations) console.log(`  [不过] ${violation}`);
  }

  if (scan.violations.length > 0 || libAudit.violations.length > 0 || worktreeAudit.violations.length > 0) failed = true;

  const pure = runPureSelfTests();
  const purePass = pure.filter((item) => item.ok).length;
  console.log('');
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
    console.log(`结论：FAIL —— 入口扫描 ${scan.files.length} 文件 / 入口 ${scan.entries.length} / 违规 ${scan.violations.length}；lib 扫描 ${libAudit.scanned} 文件 / 违规 ${libAudit.violations.length}；注册 worktrees ${worktreeAudit.total} 个 / 违规 ${worktreeAudit.violations.length}；内存负例 ${purePass}/${pure.length}${diskTotal ? `；磁盘负例 ${diskPass}/${diskTotal}` : ''}`);
    process.exit(1);
  }
  console.log(`结论：PASS —— 入口扫描 ${scan.files.length} 文件 / 入口 ${scan.entries.length} / 违规 0 / 豁免 ${scan.exemptions.length} / 辅助 ${scan.auxiliaries.length}；lib ${libAudit.scanned} 文件 / 创建点 ${libAudit.creationCount} / 受审例外 ${libAudit.approved.length} / 违规 0；注册 worktrees ${worktreeAudit.total} 个 / 违规 0；内存负例 ${purePass}/${pure.length}${diskTotal ? `；磁盘负例 ${diskPass}/${diskTotal}` : ''}`);
  process.exit(0);
} catch (error) {
  console.error(`check-sandbox-coverage: ${error && error.stack ? error.stack : error}`);
  process.exit(1);
}
