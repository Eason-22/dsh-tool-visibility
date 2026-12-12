#!/usr/bin/env node
/**
 * verify-ownership-scope —— 归属表（tool-ownership.json）必须用**宿主全量工具表**。
 *
 * 这条验证证明什么：
 *   设置页读的是 <dataDir>/tool-ownership.json 的 hostToolNames。
 *   那份表由 refreshOwnerFromLiveTable 写盘，而它算 liveNames 的取数口径
 *   决定了「哪些工具出现在设置页上」。
 *
 *   口径错一次的后果（真机实测）：发布层工具（dsh-ops 的 ops_*、本插件的
 *   tool_visibility_*）落在**会话自己那一层**，而 restrictableNames **只收 inherited**
 *   （全局层 + 祖先层）—— 宿主 dsh-tools/src/index.ts:199-227 的 view()：
 *     for (const [name] of inherited) { knownNames.add(name); restrictableNames.add(name); ... }
 *     if (own !== undefined) { for (const [name] of own.tools.entries()) { knownNames.add(name); ... } }
 *   ⇒ knownNames = inherited ∪ own（**全量**），restrictableNames = inherited（**少一份**）。
 *   取错口径 ⇒ 那批工具没有归属 ⇒ 被当成非常驻收起 ⇒ 设置页上勾不到。
 *
 * 断言分三层：
 *   ① 行为层：collectAllNames 优先给全量那份；取不到才退回窄的那份；
 *      坏输入（null / {} / view() 返回 null）一律空数组、不抛错。
 *   ② 接线层：**真的把 refreshOwnerFromLiveTable 里那一行取数表达式取出来执行**，
 *      断言它给的是全量那份 —— 这一层是变异检验的靶子：
 *      把那一行注释掉 → 断言当场失败（自检变红）。
 *   ③ 结构层：新函数**只有一处**调用点；原函数 collectRestrictableNames 一字未动
 *      （它另有一处调用点算工具表签名，那边必须保持窄口径）。
 *
 * 退出码：0 = 全部通过；1 = 有断言失败。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectAllNames, collectRestrictableNames } from '../lib/index.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const INDEX_FILE = path.resolve(SCRIPT_DIR, '..', 'lib', 'index.js');

let pass = 0;
const fails = [];
const check = (name, cond, extra) => {
  if (cond) { pass += 1; console.log(`PASS  ${name}`); return; }
  fails.push(name + (extra ? ` —— ${extra}` : ''));
  console.log(`FAIL  ${name}${extra ? ' —— ' + extra : ''}`);
};

const src = fs.readFileSync(INDEX_FILE, 'utf8');

/**
 * 去掉注释（保留行号结构：注释整段换成空格）。
 * ★ 为什么必须去注释：变异检验会把「取数那一行」整行注释掉 ——
 *   不去注释的话，正则照样能在注释里找到那行文本，断言就**测不出变异**。
 */
function stripComments(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  let mode = 'code';
  while (i < n) {
    const ch = text[i];
    const nx = i + 1 < n ? text[i + 1] : '';
    if (mode === 'code') {
      if (ch === '/' && nx === '/') { mode = 'line'; i += 2; out += '  '; continue; }
      if (ch === '/' && nx === '*') { mode = 'block'; i += 2; out += '  '; continue; }
      if (ch === "'") { mode = 'sq'; out += ch; i += 1; continue; }
      if (ch === '"') { mode = 'dq'; out += ch; i += 1; continue; }
      if (ch === '`') { mode = 'tpl'; out += ch; i += 1; continue; }
      out += ch; i += 1; continue;
    }
    if (mode === 'line') {
      if (ch === '\n') { mode = 'code'; out += ch; }
      i += 1;
      continue;
    }
    if (mode === 'block') {
      if (ch === '*' && nx === '/') { mode = 'code'; i += 2; out += '  '; continue; }
      if (ch === '\n') out += '\n';
      i += 1;
      continue;
    }
    if (mode === 'sq' || mode === 'dq') {
      if (ch === '\\') { out += ch + nx; i += 2; continue; }
      if ((mode === 'sq' && ch === "'") || (mode === 'dq' && ch === '"')) mode = 'code';
      out += ch; i += 1; continue;
    }
    if (mode === 'tpl') {
      if (ch === '\\') { out += ch + nx; i += 2; continue; }
      if (ch === '`') mode = 'code';
      out += ch; i += 1; continue;
    }
  }
  return out;
}

/** 取某个顶层函数的源码（下一个顶格 function 之前）。 */
function functionSource(text, name) {
  const marker = `function ${name}(`;
  const start = text.indexOf(marker);
  if (start < 0) return '';
  const rest = text.slice(start + marker.length);
  const next = rest.indexOf('\nfunction ');
  return next < 0 ? text.slice(start) : text.slice(start, start + marker.length + next);
}

// ── 假宿主：全局层（可被收）3 个 + 会话自己那一层 7 个 ──────────────────
const GLOBAL_LAYER = ['ops_bash', 'ops_grep', 'ops_glob'];
const OWN_LAYER = [
  'ops_discover_tools', 'ops_inspect_local_file',
  'tool_visibility_list', 'tool_visibility_invoke',
  'continuum_restart', 'continuum_status',
  'goal_contract',
];
const FULL_TABLE = [...GLOBAL_LAYER, ...OWN_LAYER];

const fakeAgent = (view) => ({ ctx: { tools: { view } } });
const fullView = () => ({
  restrictableNames: new Set(GLOBAL_LAYER),
  knownNames: new Set(FULL_TABLE),
  visible: new Set(GLOBAL_LAYER),
});

// ── ① 行为层 ────────────────────────────────────────────────────────────
check(
  'collectAllNames 优先给全量口径（knownNames），不是窄的那份（restrictableNames）',
  (() => {
    try {
      const got = collectAllNames(fakeAgent(fullView));
      return Array.isArray(got)
        && got.length === FULL_TABLE.length
        && FULL_TABLE.every((n) => got.includes(n));
    } catch { return false; }
  })(),
  '全量应是 ' + FULL_TABLE.length + ' 个（全局层 ' + GLOBAL_LAYER.length + ' + 会话自己那一层 ' + OWN_LAYER.length + '）',
);

check(
  '原函数 collectRestrictableNames 仍然是窄口径（全局层那 3 个）—— 证明两个口径确实不同',
  (() => {
    try {
      const got = collectRestrictableNames(fakeAgent(fullView));
      return Array.isArray(got) && got.length === GLOBAL_LAYER.length
        && GLOBAL_LAYER.every((n) => got.includes(n))
        && !got.includes('tool_visibility_invoke');
    } catch { return false; }
  })(),
);

check(
  'knownNames 取不到时退回 restrictableNames（宿主没给 knownNames 的老版本）',
  (() => {
    try {
      const got = collectAllNames(fakeAgent(() => ({ restrictableNames: new Set(GLOBAL_LAYER) })));
      return Array.isArray(got) && got.length === GLOBAL_LAYER.length
        && GLOBAL_LAYER.every((n) => got.includes(n));
    } catch { return false; }
  })(),
);

check(
  'knownNames 是空集合时退回 restrictableNames（不退化成空表）',
  (() => {
    try {
      const got = collectAllNames(fakeAgent(() => ({
        restrictableNames: new Set(GLOBAL_LAYER),
        knownNames: new Set([]),
      })));
      return Array.isArray(got) && got.length === GLOBAL_LAYER.length;
    } catch { return false; }
  })(),
);

check(
  'knownNames 是数组（不是 Set）也吃',
  (() => {
    try {
      const got = collectAllNames(fakeAgent(() => ({
        restrictableNames: GLOBAL_LAYER,
        knownNames: FULL_TABLE,
      })));
      return Array.isArray(got) && got.length === FULL_TABLE.length;
    } catch { return false; }
  })(),
);

check(
  '坏输入返回空数组、不抛错（null / {} / view() 返回 null）',
  (() => {
    try {
      const r1 = collectAllNames(null);
      const r2 = collectAllNames({});
      const r3 = collectAllNames({ ctx: { tools: { view: () => null } } });
      const r4 = collectAllNames({ ctx: { tools: {} } });
      return Array.isArray(r1) && r1.length === 0
        && Array.isArray(r2) && r2.length === 0
        && Array.isArray(r3) && r3.length === 0
        && Array.isArray(r4) && r4.length === 0;
    } catch { return false; }
  })(),
);

// ── ② 接线层：真的执行 refreshOwnerFromLiveTable 里那一行取数 ────────────
const stripped = stripComments(src);
const refreshBody = functionSource(stripped, 'refreshOwnerFromLiveTable');
const liveDecl = refreshBody.match(/const\s+liveNames\s*=\s*([^;]+);/);

check(
  'refreshOwnerFromLiveTable 里存在「取 liveNames」那一行（变异检验的靶子）',
  !!liveDecl,
  '找不到 `const liveNames = ...;` —— 取数那一行被删/被注释了',
);

check(
  '那一行取数给的是**全量**口径（真跑生产代码里的那个表达式）',
  (() => {
    if (!liveDecl) return false;
    try {
      const expr = liveDecl[1].trim();
      const runner = new Function(
        'agent', 'collectAllNames', 'collectRestrictableNames',
        `return (${expr});`,
      );
      const got = runner(fakeAgent(fullView), collectAllNames, collectRestrictableNames);
      return Array.isArray(got)
        && got.length === FULL_TABLE.length
        && FULL_TABLE.every((n) => got.includes(n));
    } catch { return false; }
  })(),
  liveDecl ? `取数表达式 = ${liveDecl[1].trim()}` : '（取数那一行不存在）',
);

check(
  'refreshOwnerFromLiveTable 里不再用窄口径那份算 liveNames',
  (() => {
    if (!liveDecl) return false;
    const expr = liveDecl[1];
    return !/collectRestrictableNames/.test(expr);
  })(),
);

// ── ③ 结构层（防改回去）──────────────────────────────────────────────────
const allNamesCallCount = (stripped.match(/collectAllNames\(/g) || []).length;
check(
  'collectAllNames 在 lib/index.js 里只有一处调用点（定义 + 1 处调用 = 2 次）',
  allNamesCallCount === 2,
  `实际 ${allNamesCallCount} 次`,
);

const restrictableCallCount = (stripped.match(/collectRestrictableNames\(/g) || []).length;
check(
  'collectRestrictableNames 仍是「定义 + 2 处调用」（收窄层算工具表签名 1 处 + 缓存签名 1 处；两处读同一份口径，没另起取数）',
  restrictableCallCount === 3,
  `实际 ${restrictableCallCount} 次`,
);

const collectRestrictableBody = functionSource(stripped, 'collectRestrictableNames');
check(
  '原函数改成走适配层（不再直接读宿主 view.restrictableNames）',
  /hostViewOf\(|readHostToolView\(/.test(collectRestrictableBody)
    && !/view\.restrictableNames/.test(collectRestrictableBody),
  'collectRestrictableNames 的取数行变了 —— 应走 hostViewOf/readHostToolView（宿主工具表唯一入口）',
);

check(
  '收窄判定那几处没被碰（computeDenyList / isNeverHidden / META_TOOLS / decide 仍在）',
  /function\s+computeDenyList\s*\(/.test(src)
    && /function\s+isNeverHidden\s*\(/.test(src)
    && /META_TOOLS/.test(src)
    && /\bdecide\s*\(/.test(src),
);

// ── 结论 ────────────────────────────────────────────────────────────────
console.log('');
if (fails.length === 0) {
  console.log(`verify-ownership-scope：全部通过（${pass} 条）`);
  process.exit(0);
}
console.log(`verify-ownership-scope：${pass} 条通过，${fails.length} 条失败`);
for (const f of fails) console.log('  [FAIL] ' + f);
process.exit(1);
