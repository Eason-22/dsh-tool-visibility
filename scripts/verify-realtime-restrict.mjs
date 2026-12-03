#!/usr/bin/env node
/**
 * verify-realtime-restrict —— 收窄判据必须跟得上「运行中启停插件」（2026-12-03）。
 *
 * 这条验证证明什么：
 *   DSH 在运行中启停插件时会实时重注册工具（下个回合就生效）。插件如果还按
 *   「同一个会话只收窄一次」去重，当前会话就会一直停在旧工具表上：
 *     关掉的插件 → 它的工具还留在可见清单里；
 *     新启用的插件 → 它的工具没有归属，被当成非常驻收起来。
 *
 *   所以判据必须是「工具表变了没有」，而不是「这个会话做过了没有」。
 *
 * 断言分两层：
 *   ① 行为层：signatureOfNames 对「同一集合不同顺序」给同一个签名（不然每步都重建）、
 *      对「数量相同但换了工具」给不同签名（不然关一个开一个就漏了）。
 *   ② 结构层：applyRestrict 里的去重判据必须是签名比较，且记录容器是 WeakMap。
 *      —— 这一层防的是「以后有人把它改回去」，那种改动行为层测不出来。
 *
 * 退出码：0 = 全部通过；1 = 有断言失败。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { signatureOfNames, collectRestrictableNames } from '../lib/index.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const INDEX_FILE = path.resolve(SCRIPT_DIR, '..', 'lib', 'index.js');

let pass = 0;
const fails = [];
const check = (name, cond, extra) => {
  if (cond) { pass += 1; console.log(`PASS  ${name}`); return; }
  fails.push(name + (extra ? ` —— ${extra}` : ''));
  console.log(`FAIL  ${name}${extra ? ' —— ' + extra : ''}`);
};

// ── ① 行为层 ────────────────────────────────────────────────────────────
const a = ['ops_bash', 'read', 'write'];
const b = ['write', 'ops_bash', 'read'];   // 同一集合，换了顺序
check(
  '同一工具集合、顺序不同 ⇒ 签名相同（否则每步都重建 restrict）',
  signatureOfNames(a) === signatureOfNames(b),
  `a=${signatureOfNames(a).slice(0, 40)} b=${signatureOfNames(b).slice(0, 40)}`,
);

const c = ['read', 'write', 'glob'];        // 数量与 a 相同（3），但换了一个工具
check(
  '数量相同但换了工具 ⇒ 签名不同（关一个开一个必须算变）',
  signatureOfNames(a) !== signatureOfNames(c),
  'ops_bash 换成 glob 后签名却相同 ⇒ 收窄不会重建',
);

check(
  '空数组 ⇒ 空签名（且等于「拿不到」的签名）',
  signatureOfNames([]) === '',
);
check(
  '非数组 ⇒ 空签名（不抛错）',
  signatureOfNames(null) === '' && signatureOfNames(undefined) === '' && signatureOfNames('x') === '',
);

// 数量也被编进签名：纯靠拼接的话 ['a'] 与 ['a'] 一样，但 [] 与 [''] 都可能是空串
check(
  '单个工具 vs 空 ⇒ 签名不同',
  signatureOfNames(['ops_bash']) !== signatureOfNames([]),
);

// ── ② 结构层（防改回去）────────────────────────────────────────────────
const src = fs.readFileSync(INDEX_FILE, 'utf8');

check(
  'restrictedAgents 是 WeakMap（存「上次的签名」需要键值对，WeakSet 存不了）',
  /restrictedAgents:\s*new WeakMap\(\)/.test(src),
  '仍是 WeakSet ⇒ 只能记「见过」，记不住工具表长什么样',
);

check(
  '去重判据是「签名相同才跳过」，不是「见过这个 agent 就跳过」',
  /prevRestrict\s*&&\s*prevRestrict\.sig\s*===\s*tableSig/.test(src),
  '找不到 prevRestrict.sig === tableSig 这句',
);

check(
  '旧判据已彻底移除（不许两套判据并存）',
  !/restrictedAgents\.has\(agent\)/.test(src),
  '源码里还有 restrictedAgents.has(agent)',
);

check(
  '表变了会先撤销上一次的 restrict（否则新旧限制叠加，新启用的工具永远出不来）',
  /prevRestrict\s*&&\s*typeof\s*prevRestrict\.dispose\s*===\s*'function'/.test(src),
  '找不到撤销旧 restrict 的分支',
);

check(
  '工具表从 tools.view(agent).restrictableNames 取（宿主实时视图）',
  /tools\.view\(agent\)/.test(src) && /restrictableNames/.test(src),
);

// collectRestrictableNames 拿不到东西时必须是空数组（fail-open 的前提）
check(
  'collectRestrictableNames 对坏输入返回空数组、不抛错',
  (() => {
    try {
      const r1 = collectRestrictableNames(null);
      const r2 = collectRestrictableNames({});
      const r3 = collectRestrictableNames({ ctx: { tools: { view: () => null } } });
      return Array.isArray(r1) && r1.length === 0
        && Array.isArray(r2) && r2.length === 0
        && Array.isArray(r3) && r3.length === 0;
    } catch {
      return false;
    }
  })(),
);

// ── 结论 ───────────────────────────────────────────────────────────────
console.log('');
if (fails.length === 0) {
  console.log(`verify-realtime-restrict：全部通过（${pass} 条）`);
  process.exit(0);
}
console.log(`verify-realtime-restrict：${pass} 条通过，${fails.length} 条失败`);
for (const f of fails) console.log('  ✗ ' + f);
process.exit(1);
