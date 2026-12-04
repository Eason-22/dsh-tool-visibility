/**
 * verify-phase-removal —— 守住两件事（task-60）：
 *
 * ① **旧机制一个不剩**：lib/ 与 scripts/ 全树里，再也搜不到「阶段门控」的任何痕迹
 *    （工具名、两个配置项、五个内核导出、以及那两个字的中文说法）。
 *    ★ 注意：本文件的注释里也不许出现任何完整关键词 —— 否则它自己就会被那条 grep 命中。
 * ② **可见集只有三个来源**：① 勾选的包/工具 ② 手动常驻名单 ③ 本插件元工具 + run_code
 *    —— 阶段那一项已经整个拿掉；统计常驻（decision.resident）也**不再**参与可见性。
 *
 * 背景（为什么第 ② 条这么重要）：
 *   旧的阶段门控把每个阶段的 allows **并进**可见集（visible = packageVisible ∪
 *   decision.resident ∪ phaseAllowed）。因为是**并集**，它不是「在统计收窄之上再多收一点」
 *   （那段注释与实现对不上），而是**把按插件包常驻的新方案收起来的工具又放出来** ——
 *   也就是说，阶段门控一直在抵消新方案。删掉它之后，可见集只剩两个来源。
 *
 * 失败意味着：旧机制（或它的残留）又开始参与判定，新方案被抵消。
 *
 * ★ 为什么第 ① 条的关键词是**拆开拼**的：
 *   本文件自己也在 scripts/ 里，如果把关键词原样写出来，它自己就会被那条 grep 命中，
 *   于是「搜不到任何痕迹」这句话永远为假。拆开拼 ⇒ 本文件不含任何完整关键词。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(here, '..');

let pass = 0;
const fails = [];
const check = (name, cond, extra) => {
  if (cond) { pass += 1; return; }
  fails.push(name + (extra ? `  [${extra}]` : ''));
};

// 关键词拆开拼：保证本文件不含任何完整关键词（否则它自己就会被命中）。
const FORBIDDEN = [
  'dynamic_tools' + '_phase',
  'phases' + 'Enabled',
  'DEFAULT_' + 'PHASES',
  'advance' + 'Phase',
  'match' + 'Exit',
  '分' + '诊',
];

/** 递归扫一个目录，返回所有命中「文件:行:内容」列表。 */
function scanDir(dir) {
  const hits = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      hits.push(...scanDir(full));
      continue;
    }
    if (!/\.(js|mjs|cjs|json)$/.test(entry.name)) continue;
    let text = '';
    try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
    text.split(/\r?\n/).forEach((line, i) => {
      for (const kw of FORBIDDEN) {
        if (line.includes(kw)) hits.push(`${path.relative(PLUGIN, full)}:${i + 1}: ${kw}`);
      }
    });
  }
  return hits;
}

// ── ① 全树零痕迹 ───────────────────────────────────────────────────────────
const hits = [...scanDir(path.join(PLUGIN, 'lib')), ...scanDir(path.join(PLUGIN, 'scripts'))];
check('lib/ 与 scripts/ 全树里搜不到旧机制的任何痕迹', hits.length === 0, hits.slice(0, 10).join(' | '));

// ── ② 可见集只展开两个来源 ───────────────────────────────────────────────
const SRC = path.join(PLUGIN, 'lib', 'index.js');
const code = fs.readFileSync(SRC, 'utf8');

// ── ①b lib/index.js 里一个阶段字样都不剩 ─────────────────────────────────
//   （旧机制留下的注释 —— 比如「阶段门控只是再多收一点」——与参数都必须清干净。）
const indexPhaseHits = code.split(/\r?\n/)
  .map((line, i) => ({ line, no: i + 1 }))
  .filter(({ line }) => /phase/i.test(line))
  .map(({ no, line }) => `${no}: ${line.trim().slice(0, 70)}`);
check('lib/index.js 里没有任何阶段字样（旧的注释与参数都清干净了）',
  indexPhaseHits.length === 0, indexPhaseHits.slice(0, 5).join(' | '));

// ★★ 取数方法必须换（2026-12-04 task-105 之后）：
//   旧写法是「一行两个展开」—— new Set([...packageVisible, ...decision.resident])；
//   现在是「空 Set + 三个 for 循环」（lib/index.js 的 computeDenyList），
//   那一行里**一个展开项都没有** ⇒ 只看一行数展开项，恒为 0。
//   ⇒ 这里取**整块构造区**（从 const visible = new Set( 到 const deny = [ 之前）。
const ls = code.split(/\r?\n/);
const start = ls.findIndex((line) => /const visible = new Set\(/.test(line));
check('找得到可见集构造区', start >= 0, '没找到 `const visible = new Set(`');
let end = start;
for (let i = Math.max(start, 0); i < ls.length; i++) {
  if (/const deny = \[\]/.test(ls[i])) { end = i - 1; break; }
}
const block = ls.slice(Math.max(start, 0), end + 1).join('\n');

// ★ 三个来源（2026-12-04 task-105 之后的口径）：
//   ① packageVisible —— 勾选的包/工具（按插件包常驻）
//   ② manualResident —— 手动常驻名单（config.resident）
//   ③ protectNames   —— 本插件元工具 + 宿主保留名 run_code
//   ★ decision.resident（统计常驻）**不再**参与可见性 —— 它混着统计，
//     同一份勾选会因调用次数不同而收出不同的名单。
const sources = ['packageVisible', 'manualResident', 'protectNames'].filter((name) => block.includes(name));
check('可见集恰好由三个来源填充', sources.length === 3, `实际来源：${sources.join(', ')}`);
check(
  '来源是 packageVisible（勾选的包/工具）/ manualResident（手动常驻名单）/ protectNames（元工具 + run_code）',
  sources.includes('packageVisible') && sources.includes('manualResident') && sources.includes('protectNames'),
  sources.join(', '),
);
check('decision.resident 不再参与可见集', !block.includes('decision.resident'), '构造区里仍然出现 decision.resident');

// ── ③ computeDenyList 不再收阶段参数 ─────────────────────────────────────
const sigLine = code.split(/\r?\n/).find((line) => /function computeDenyList\(/.test(line)) ?? '';
check('找得到 computeDenyList 的定义', sigLine.length > 0, '没找到 function computeDenyList(');
check('computeDenyList 的签名里没有旧机制的参数', !/phase/i.test(sigLine), sigLine.trim());

console.log('── 可见集构造区（证据）──');
console.log(block.trim());
console.log(`── 三个来源：${sources.join(' + ')} ──`);

if (fails.length) {
  console.error('verify-phase-removal（旧机制零痕迹 + 可见集三个来源）：失败');
  for (const f of fails) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`verify-phase-removal（旧机制零痕迹 + 可见集三个来源）：${pass} 条断言全部通过。`);
process.exit(0);
