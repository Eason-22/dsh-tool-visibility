#!/usr/bin/env node
/**
 * scripts/verify-rename-inference.mjs —— 证明「改名沿用旧状态」与「新工具默认值」真按口径走。
 *
 * ★ 这条自检钉的是 2026-12-07 用户拍板的两条口径（不许自己改）：
 *   ① **改名不算新增**：旧名常驻 → 新名常驻；旧名收起 → 新名收起；
 *   ② **新出现的工具默认值 = 常驻**（默认行为一个字都不变）。
 *
 * ★ 六条场景（每条都跑**真实的判定入口** resolveResidentSelection，不是跑中间变量）：
 *   ① 同包 1 出 1 进  → 判定为改名，新名继承收起状态；
 *   ② 同包 2 出 2 进  → 不猜，两个新名都进 ambiguous；
 *   ③ 跨包 1 出 1 进  → **不是**改名；
 *   ④ 全新包          → 该包所有新名进 ambiguous；
 *   ⑤ 第一次出现 + defaultNewToolResident=false → 进收起名单；
 *   ⑥ 第一次出现 + defaultNewToolResident=true  → 不进收起名单（现状不变）。
 *
 * ★ 另外钉一条「**已有的勾选/收起状态一条都不许变**」：
 *   默认值怎么改都不许动「以前就见过」的那些工具 —— 这条是上面两条的前提。
 *
 * 用法：node scripts/verify-rename-inference.mjs    （退出码 0 = 全部兑现）
 */

import { inferRenamedTools, resolveResidentSelection } from '../lib/packages.js';

let passed = 0;
let failed = 0;

/** 一条断言：条件为真算过，为假算挂（并把为什么摆出来）。 */
function check(label, cond, why) {
  if (cond) {
    console.log('  [OK] ' + label);
    passed += 1;
    return true;
  }
  console.log('  [FAIL] ' + label + ' —— ' + (why || '条件不成立'));
  failed += 1;
  return false;
}

/**
 * 造一份「运行时归属」：工具名 → 包名，外加改名上下文。
 * @param {Record<string,string>} tools 当前归属
 * @param {{renamed?: Record<string,string>, ambiguous?: string[], previous?: string[]}} extra
 */
function runtimeOf(tools, extra = {}) {
  return {
    tools,
    hostPackageTools: {},
    hostToolNames: Object.keys(tools),
    renamedTools: extra.renamed || {},
    ambiguousTools: extra.ambiguous || [],
    previousToolNames: extra.previous || [],
  };
}

/** 跑一遍判定入口，拿回收起名单（Set ⇒ 数组，方便比对）。 */
function hiddenOf(cfg, ctx) {
  const sel = resolveResidentSelection(cfg, ctx);
  return {
    hidden: [...sel.hiddenTools].sort(),
    ambiguous: [...(sel.ambiguous || [])].sort(),
    locked: [...sel.locked].sort(),
  };
}

console.log('== verify-rename-inference：改名沿用旧状态 + 新工具默认值 ==');

// ── ① 同包 1 出 1 进 ⇒ 改名，新名继承旧名的收起状态 ─────────────────────────
{
  const inferred = inferRenamedTools({
    knownToolNames: ['old_hidden', 'kept'],
    tools: { old_hidden: 'pkg_a', kept: 'pkg_a' },
    toolNames: ['new_hidden', 'kept'],
    currentTools: { new_hidden: 'pkg_a', kept: 'pkg_a' },
  });
  check('① 推断出这是改名（新名 → 旧名）',
    inferred.renamed.get('new_hidden') === 'old_hidden',
    'renamed=' + JSON.stringify([...inferred.renamed]));
  check('① 改名不算「说不准」⇒ ambiguous 为空',
    inferred.ambiguous.length === 0,
    'ambiguous=' + JSON.stringify(inferred.ambiguous));

  // 判定：用户把**旧名**收起了 ⇒ 新名必须跟着收起（走真实的判定入口）。
  const rt = runtimeOf(
    { new_hidden: 'pkg_a', kept: 'pkg_a' },
    { renamed: { new_hidden: 'old_hidden' }, previous: ['old_hidden', 'kept'] },
  );
  const out = hiddenOf(
    { hiddenTools: ['old_hidden'] },
    { toolNames: ['new_hidden', 'kept'], runtime: rt },
  );
  check('① 新名沿用旧名的收起状态（旧名收起 ⇒ 新名收起）',
    out.hidden.includes('new_hidden'),
    '收起名单=' + JSON.stringify(out.hidden));
  check('① 没被点名的工具不受影响（kept 仍常驻）',
    !out.hidden.includes('kept'),
    '收起名单=' + JSON.stringify(out.hidden));
}

// ── ② 同包 2 出 2 进 ⇒ 不猜，两个新名都进 ambiguous ─────────────────────────
{
  const inferred = inferRenamedTools({
    knownToolNames: ['old_one', 'old_two'],
    tools: { old_one: 'pkg_a', old_two: 'pkg_a' },
    toolNames: ['new_one', 'new_two'],
    currentTools: { new_one: 'pkg_a', new_two: 'pkg_a' },
  });
  check('② 2 出 2 进不判定为改名',
    inferred.renamed.size === 0,
    'renamed=' + JSON.stringify([...inferred.renamed]));
  check('② 2 出 2 进 ⇒ 两个新名都进 ambiguous',
    inferred.ambiguous.includes('new_one') && inferred.ambiguous.includes('new_two'),
    'ambiguous=' + JSON.stringify(inferred.ambiguous));

  // 判定入口也要把这份清单带出来（设置页要消费它）。
  const rt = runtimeOf(
    { new_one: 'pkg_a', new_two: 'pkg_a' },
    { ambiguous: inferred.ambiguous, previous: ['old_one', 'old_two'] },
  );
  const out = hiddenOf({ hiddenTools: [] }, { toolNames: ['new_one', 'new_two'], runtime: rt });
  check('② 判定入口把 ambiguous 清单交出来（设置页要消费）',
    out.ambiguous.includes('new_one') && out.ambiguous.includes('new_two'),
    'ambiguous=' + JSON.stringify(out.ambiguous));
}

// ── ③ 跨包 1 出 1 进 ⇒ 不是改名 ───────────────────────────────────────────
{
  const inferred = inferRenamedTools({
    knownToolNames: ['moved_tool'],
    tools: { moved_tool: 'pkg_a' },
    toolNames: ['moved_tool'],
    currentTools: { moved_tool: 'pkg_b' },
  });
  check('③ 跨包（包 A 少了、包 B 多了）不算改名',
    inferred.renamed.size === 0,
    'renamed=' + JSON.stringify([...inferred.renamed]));
  check('③ 跨包 ⇒ 说不准，进 ambiguous（不猜）',
    inferred.ambiguous.includes('moved_tool'),
    'ambiguous=' + JSON.stringify(inferred.ambiguous));
}

// ── ④ 全新包 ⇒ 该包所有新名进 ambiguous ───────────────────────────────────
{
  const inferred = inferRenamedTools({
    knownToolNames: ['known_tool'],
    tools: { known_tool: 'pkg_a' },
    toolNames: ['known_tool', 'brand_new_one', 'brand_new_two'],
    currentTools: { known_tool: 'pkg_a', brand_new_one: 'pkg_new', brand_new_two: 'pkg_new' },
  });
  check('④ 全新包 ⇒ 判定不出改名',
    inferred.renamed.size === 0,
    'renamed=' + JSON.stringify([...inferred.renamed]));
  check('④ 全新包 ⇒ 该包所有新名进 ambiguous',
    inferred.ambiguous.includes('brand_new_one') && inferred.ambiguous.includes('brand_new_two'),
    'ambiguous=' + JSON.stringify(inferred.ambiguous));
  check('④ 全新包 ⇒ 以前就见过的工具不进 ambiguous',
    !inferred.ambiguous.includes('known_tool'),
    'ambiguous=' + JSON.stringify(inferred.ambiguous));
}

// ── ⑤ 第一次出现 + defaultNewToolResident=false ⇒ 进收起名单 ───────────────
{
  const rt = runtimeOf(
    { fresh_tool: 'pkg_a', kept: 'pkg_a' },
    { previous: ['kept'] },   // fresh_tool 以前没见过 ⇒ 第一次出现
  );
  const out = hiddenOf(
    { hiddenTools: [], defaultNewToolResident: false },
    { toolNames: ['fresh_tool', 'kept'], runtime: rt },
  );
  check('⑤ 第一次出现 + 默认收起 ⇒ 进收起名单',
    out.hidden.includes('fresh_tool'),
    '收起名单=' + JSON.stringify(out.hidden));
  check('⑤ 第一次出现 + 默认收起 ⇒ 以前就见过的工具不受影响',
    !out.hidden.includes('kept'),
    '收起名单=' + JSON.stringify(out.hidden));
}

// ── ⑥ 第一次出现 + defaultNewToolResident=true ⇒ 不进收起名单（现状不变）──
{
  const rt = runtimeOf(
    { fresh_tool: 'pkg_a', kept: 'pkg_a' },
    { previous: ['kept'] },
  );
  const out = hiddenOf(
    { hiddenTools: [], defaultNewToolResident: true },
    { toolNames: ['fresh_tool', 'kept'], runtime: rt },
  );
  check('⑥ 第一次出现 + 默认常驻 ⇒ 不进收起名单（现状不变）',
    !out.hidden.includes('fresh_tool'),
    '收起名单=' + JSON.stringify(out.hidden));
  check('⑥ 第一次出现 + 默认常驻 ⇒ 以前就见过的工具也不受影响',
    !out.hidden.includes('kept'),
    '收起名单=' + JSON.stringify(out.hidden));
}

// ── ⑦「已有的勾选/收起状态一条都不许变」 ────────────────────────────────
{
  // 以前就见过的三个工具：一个收起了、一个常驻、一个改名了（另有第二对改名：旧名常驻）。
  const rt = runtimeOf(
    { renamed_old: 'pkg_a', renamed_new: 'pkg_a', resident_old: 'pkg_a', res_old: 'pkg_a', res_new: 'pkg_a' },
    {
      renamed: { renamed_new: 'renamed_old', res_new: 'res_old' },
      previous: ['renamed_old', 'resident_old', 'res_old'],
    },
  );
  const out = hiddenOf(
    { hiddenTools: ['renamed_old'] },
    { toolNames: ['renamed_old', 'renamed_new', 'resident_old', 'res_old', 'res_new'], runtime: rt },
  );
  check('⑦ 以前就收起过的工具仍被收起',
    out.hidden.includes('renamed_old'),
    '收起名单=' + JSON.stringify(out.hidden));
  check('⑦ 以前就常驻的工具仍常驻（默认收起也不动它）',
    !out.hidden.includes('resident_old'),
    '收起名单=' + JSON.stringify(out.hidden));
  // ★ 默认「收起」也不许动以前就见过的工具 ⇒ 换成 defaultNewToolResident=false 再跑一遍。
  const out2 = hiddenOf(
    { hiddenTools: ['renamed_old'], defaultNewToolResident: false },
    { toolNames: ['renamed_old', 'renamed_new', 'resident_old', 'res_old', 'res_new'], runtime: rt },
  );
  check('⑦ 默认值改成「收起」也不动以前就见过的工具',
    !out2.hidden.includes('resident_old'),
    '收起名单=' + JSON.stringify(out2.hidden));
  check('⑦ 默认值改成「收起」也不动改名的新名（新名沿用旧名：旧名收起 ⇒ 新名收起）',
    out2.hidden.includes('renamed_new'),
    '收起名单=' + JSON.stringify(out2.hidden));
  check('⑦ 旧名常驻 ⇒ 新名常驻（默认值改成「收起」也不动它）',
    !out2.hidden.includes('res_new'),
    '收起名单=' + JSON.stringify(out2.hidden));
}

// ── ⑧ 没有历史快照 ⇒ 一律不动（不猜） ───────────────────────────────────
{
  const rt = runtimeOf({ any_tool: 'pkg_a' }, { previous: [] });
  const out = hiddenOf(
    { hiddenTools: [], defaultNewToolResident: false },
    { toolNames: ['any_tool'], runtime: rt },
  );
  check('⑧ 没有历史快照 ⇒ 不把工具当成「第一次出现」（不猜）',
    !out.hidden.includes('any_tool'),
    '收起名单=' + JSON.stringify(out.hidden));
}

console.log('');
if (failed > 0) {
  console.log('结论：不过 —— ' + failed + ' 项断言没兑现');
  process.exit(1);
}
console.log('结论：通过 —— ' + passed + ' 项断言全部兑现');
