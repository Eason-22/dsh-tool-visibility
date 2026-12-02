/**
 * 守住「输出 schema 严格校验」这个坑：status 工具返回的对象里不许有 null 值。
 *
 * 为什么要有这个脚本：
 *   宿主的工具输出 schema 是严格校验的——`{ type: 'integer' }` 只表示「有值时必须是整数」，
 *   它**不接受 null**。所以在返回值里塞 `x ?? null` 会让**整个工具**在运行时报废：
 *     · value.lastAssemble must be an object   （第一次踩）
 *     · value.signalDepth must be an integer   （第二次踩；那个字段后来随旧机制删了）
 *   两次都是「单测全绿、读代码也看不出问题」，只有真机调用才炸。
 *   这个脚本把那次真机炸点变成一次离线断言。
 *
 * 判据（每条都必须过）：
 *   1. 模拟 status 的实际返回形状（含 lastInvoke=null / lastAssemble 里嵌套 null 的真实分支），
 *      过 pruneNulls 之后**不含任何 null 值**（顶层与嵌套都查）；
 *   2. pruneNulls 不破坏正常值：数字 0 / false / 空字符串 / 空数组 / 空对象都要留；
 *   3. pruneNulls 不碰非普通对象（Buffer/Date 之类原样返回）；
 *   4. 源码里 status 工具的两个 return 都经过 pruneNulls（防以后有人加分支忘了包）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '../lib/index.js');
const code = fs.readFileSync(SRC, 'utf8');

let pass = 0;
const fails = [];
const check = (name, cond, extra) => {
  if (cond) { pass += 1; return; }
  fails.push(name + (extra ? `  [${extra}]` : ''));
};

/** 从源码里把 pruneNulls 抠出来单独跑（不加载整个插件，避免副作用）。 */
function loadPruneNulls() {
  const start = code.indexOf('function pruneNulls(');
  if (start < 0) return null;
  // 找到函数结束：从 start 起数大括号
  const open = code.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  if (end < 0) return null;
  const src = code.slice(start, end);
  // eslint-disable-next-line no-new-func
  const fn = new Function(`${src}; return pruneNulls;`)();
  return fn;
}

const prune = loadPruneNulls();
check('源码里存在 pruneNulls 函数', typeof prune === 'function');

if (typeof prune === 'function') {
  // ① 真实会出现的 null 分支 → 清理后必须彻底没有 null
  const realShape = {
    enabled: true,
    narrow: true,
    version: '0.2.2',
    learned: { calls: 10, source: 'canonical' },
    lastAssemble: { recorded: false, at: null, agentId: null, visible: null },
    visibleCount: 3,
    lastInvoke: null,              // ← 顶层 null：真机炸点 1 的同类
    order: {},                     // ← 非 null 的字段，原样保留
  };
  const cleaned = prune(realShape);

  const findNullPaths = (value, prefix = '') => {
    const out = [];
    if (value === null) { out.push(prefix || '<root>'); return out; }
    if (Array.isArray(value)) {
      value.forEach((item, i) => out.push(...findNullPaths(item, `${prefix}[${i}]`)));
      return out;
    }
    if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
      for (const [k, v] of Object.entries(value)) out.push(...findNullPaths(v, prefix ? `${prefix}.${k}` : k));
    }
    return out;
  };

  const nullPaths = findNullPaths(cleaned);
  check('清理后顶层与嵌套都不含 null', nullPaths.length === 0, nullPaths.join(', '));
  check('null 的键被删掉（lastInvoke 不在结果里）', !('lastInvoke' in cleaned));
  check('嵌套里的 null 也被删掉', !('at' in cleaned.lastAssemble));
  check('非 null 的字段原样保留', cleaned.enabled === true && cleaned.visibleCount === 3);

  // ② 合法假值一个都不许被误删
  const falsy = { zero: 0, no: false, empty: '', list: [], map: {} };
  const kept = prune(falsy);
  check('数字 0 保留', kept.zero === 0);
  check('false 保留', kept.no === false);
  check('空字符串保留', kept.empty === '');
  check('空数组保留', Array.isArray(kept.list) && kept.list.length === 0);
  check('空对象保留', kept.map && typeof kept.map === 'object' && Object.keys(kept.map).length === 0);

  // ③ 非普通对象原样返回
  const d = new Date(0);
  check('Date 原样返回（不被拆成空对象）', prune({ at: d }).at === d);

  // ④ 两个 return 都包了 pruneNulls
  const wrapped = (code.match(/return pruneNulls\(\{/g) || []).length;
  check('status 工具两处 return 都过 pruneNulls', wrapped === 2, `实际 ${wrapped} 处`);
}

if (fails.length) {
  console.error('verify-status-schema（输出严格 schema 闸）：失败');
  for (const f of fails) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`verify-status-schema（输出严格 schema 闸）：${pass} 条断言全部通过。`);
process.exit(0);
