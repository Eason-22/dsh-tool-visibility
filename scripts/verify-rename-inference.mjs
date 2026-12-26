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
 * ★ ⑨ 段（2026-12-08 t36）：工具名历史改**累积并集**（只增不减）—— 手工拼 runtime。
 * ★ ⑩ 段（2026-12-08 t38）：**走真的 loadOwnership**（临时 dataDir + 假 packages/hostTools，跑两轮），
 *   钉住载荷接线：previousToolNames 写的是「到上一轮为止」的历史，**不含本轮**。
 *   （⑨ 段手工拼 runtime，抓不到「把载荷改成含本轮」这个变异 —— 这就是 ⑩ 段存在的理由。）
 * ★ 另外钉一条「**已有的勾选/收起状态一条都不许变**」：
 *   默认值怎么改都不许动「以前就见过」的那些工具 —— 这条是上面两条的前提。
 *
 * 用法：node scripts/verify-rename-inference.mjs    （退出码 0 = 全部兑现）
 */

import { inferRenamedTools, resolveResidentSelection } from '../lib/packages.js';
import { updateToolNameHistory, loadOwnership, OWNERSHIP_CACHE_FILE } from '../lib/tool-ownership.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-rename-inference.mjs' });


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

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const SELF_REL = 'scripts/verify-rename-inference.mjs';

/**
 * HEAD（已提交基线）里**本脚本的断言条数** —— 取不到就说「取不到」，不猜。
 *
 * ★ 为什么要有它（2026-12-08 t38）：「断言条数只增不减」这条验收**必须能一眼看到**，
 *   光说「变多了」不算数 —— 打印出「基线多少 ／ 现在多少」才可核对。
 */
/**
 * **本单改动前**（⑩ 段之前）的断言条数 —— 取不到就说「取不到」，不猜。
 *
 * ★ 「断言条数只增不减」要跟**改动前**比（本单接手时是 t36 收完的那份），
 *   HEAD 基线是更早的一层参照 —— 两个数都打出来，才看得出只增不减。
 */
function countBeforeSection10() {
  try {
    const src = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
    const cut = src.indexOf('\u2469 \u8d70');
    if (cut <= 0) return '取不到';
    return String((src.slice(0, cut).match(/\n\s*check\(/g) || []).length);
  } catch {
    return '取不到';
  }
}
function headBaselineCount() {
  try {
    const src = execFileSync('git', ['show', 'HEAD:' + SELF_REL], { windowsHide: true, cwd: REPO_ROOT, encoding: 'utf8' });
    return String((src.match(/\n\s*check\(/g) || []).length);
  } catch {
    return '取不到（git 不可用或没有基线）';
  }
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

// ── ⑨ 工具名历史 = 累积并集（只增不减） ────────────────────────────────────
//
// ★ 2026-12-08（task-36）：「以前见过的工具名」以前存的是「**上一次**看到的工具表」——
//   工具表一变窄（插件被关掉 / 子代理会话看不到某些工具 / 宿主工具表那一轮读窄了），
//   那些名字就从历史里**消失**；等它们再回来，历史里没有 ⇒ 又被判成「第一次出现」
//   ⇒ 被「新工具默认收起」收掉 ⇒ **永远回不来**
//   （真机事故：skill / subagent / agent_teams_update_task 消失了）。
// ★ 按设计（用户 2026-12-08 拍板）：「插件关掉再打开」**不算新工具**，
//   要恢复它原本的常驻/收起状态 ⇒ 历史必须**只增不减**。
// ★ 这一段钉的是**真修法**：lib/tool-ownership.js 的 updateToolNameHistory（累积并集）。
//   判定层跑的是**真实入口** resolveResidentSelection（不是跑中间变量）。

{
  // 一轮「看到的东西」= 三份来源：归属表 / 宿主自带包归属表 / 宿主工具表。
  const observedOf = (names) => ({
    tools: Object.fromEntries(names.map((n) => [n, 'pkg_a'])),
    hostPackageTools: {},
    hostToolNames: [...names],
  });
  // 造一份「运行时归属载荷」，形状跟归属缓存里那份一样（判定层只认这几个字段）。
  const runtimeOfHistory = (historyBefore, accumulated, names) => ({
    tools: Object.fromEntries(names.map((n) => [n, 'pkg_a'])),
    hostPackageTools: {},
    hostToolNames: [...names],
    renamedTools: {},
    ambiguousTools: [],
    previousToolNames: historyBefore,
    knownToolNames: accumulated,
  });

  // 第 1 轮：见到 A、B。
  const r1 = updateToolNameHistory(null, observedOf(['A', 'B']));
  // 第 2 轮：只见到 A（B 消失 —— 工具表变窄）。
  const r2 = updateToolNameHistory({ knownToolNames: r1.accumulated }, observedOf(['A']));
  // 第 3 轮：B 回来。
  const r3 = updateToolNameHistory({ knownToolNames: r2.accumulated }, observedOf(['A', 'B']));

  check('⑨.1 第 1 轮之后历史里有 A 和 B',
    r1.accumulated.includes('A') && r1.accumulated.includes('B'),
    'accumulated=' + JSON.stringify(r1.accumulated));
  check('⑨.2 第 2 轮（工具表变窄，B 消失）之后，历史里 B **仍在**（不许被删掉）',
    r2.accumulated.includes('B'),
    'accumulated=' + JSON.stringify(r2.accumulated));
  check('⑨.3 第 2 轮的历史是第 1 轮的超集（只增不减）',
    r1.accumulated.every((n) => r2.accumulated.includes(n)),
    'r1=' + JSON.stringify(r1.accumulated) + ' r2=' + JSON.stringify(r2.accumulated));
  check('⑨.4 第 3 轮 B 回来时，「到上一轮为止的历史」里有 B ⇒ 它**不算「第一次出现」**',
    r3.historyBefore.includes('B'),
    'historyBefore=' + JSON.stringify(r3.historyBefore));
  check('⑨.5 第 3 轮之后历史仍然是第 2 轮的超集（连续多轮只增不减）',
    r2.accumulated.every((n) => r3.accumulated.includes(n)),
    'r2=' + JSON.stringify(r2.accumulated) + ' r3=' + JSON.stringify(r3.accumulated));
  check('⑨.6 新一份历史 = 旧历史 ∪ 本轮三份来源（并集语义，不多不少）',
    JSON.stringify(r3.accumulated)
      === JSON.stringify([...new Set([...r3.historyBefore, ...r3.observed])].sort()),
    'accumulated=' + JSON.stringify(r3.accumulated) + ' 期望='
      + JSON.stringify([...new Set([...r3.historyBefore, ...r3.observed])].sort()));

  // ── 判定层：B 回来 ⇒ 按原本的勾选状态恢复（不是「新工具」那一档）──────────
  {
    const rt = runtimeOfHistory(r3.historyBefore, r3.accumulated, ['A', 'B']);
    const out = hiddenOf(
      { hiddenTools: [], defaultNewToolResident: false },
      { toolNames: ['A', 'B'], runtime: rt },
    );
    check('⑨.7 B 回来时**不被**「新工具默认收起」收掉（它在历史里 ⇒ 不是新工具）',
      !out.hidden.includes('B'),
      '收起名单=' + JSON.stringify(out.hidden));
    check('⑨.8 B 回来时原本是常驻 ⇒ 仍常驻（状态一条都不许变）',
      !out.hidden.includes('A'),
      '收起名单=' + JSON.stringify(out.hidden));
  }
  {
    // 原本被用户收起过的工具，回来后仍收起（状态一条都不许变）。
    const rt = runtimeOfHistory(r3.historyBefore, r3.accumulated, ['A', 'B']);
    const out = hiddenOf(
      { hiddenTools: ['B'], defaultNewToolResident: false },
      { toolNames: ['A', 'B'], runtime: rt },
    );
    check('⑨.9 B 回来时原本被收起 ⇒ 仍被收起（按原本的勾选状态恢复）',
      out.hidden.includes('B'),
      '收起名单=' + JSON.stringify(out.hidden));
  }
  {
    // ★ 真正全新的工具（历史里从来没有）仍按 defaultNewToolResident 处理 ——
    //   累积历史**不许**把「真全新的工具」误判成老工具（这一档不许被放宽）。
    const fresh = ['A', 'B', 'brand_new'];
    const rt = runtimeOfHistory(r3.historyBefore, r3.accumulated, fresh);
    const hiddenNew = hiddenOf(
      { hiddenTools: [], defaultNewToolResident: false },
      { toolNames: fresh, runtime: rt },
    );
    check('⑨.10 真正全新的工具（历史里从来没有）+ 默认收起 ⇒ 仍进收起名单',
      hiddenNew.hidden.includes('brand_new'),
      '收起名单=' + JSON.stringify(hiddenNew.hidden));
    const residentNew = hiddenOf(
      { hiddenTools: [], defaultNewToolResident: true },
      { toolNames: fresh, runtime: rt },
    );
    check('⑨.11 真正全新的工具 + 默认常驻 ⇒ 不进收起名单（老行为一个字不变）',
      !residentNew.hidden.includes('brand_new'),
      '收起名单=' + JSON.stringify(residentNew.hidden));
    check('⑨.12 真正全新的工具不影响历史里那两个（老工具仍按原状态）',
      !hiddenNew.hidden.includes('A') && !hiddenNew.hidden.includes('B'),
      '收起名单=' + JSON.stringify(hiddenNew.hidden));
  }

  // ── 缓存落盘再读回来（= 模拟重启）⇒ 历史不缩水 ───────────────────────────
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-history-'));
    const cacheFile = path.join(dir, 'tool-ownership.json');
    try {
      // 落盘：写的就是归属缓存那份载荷（knownToolNames = 累积历史）。
      fs.writeFileSync(cacheFile, JSON.stringify({
        version: 3,
        knownToolNames: r2.accumulated,
        previousToolNames: r2.historyBefore,
        tools: { A: 'pkg_a' },
        hostToolNames: ['A'],
      }), 'utf8');
      // 重启：读回来当「上一份缓存」。
      const reread = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      const after = updateToolNameHistory(reread, observedOf(['A']));
      check('⑨.13 缓存落盘再读回来，历史**不缩水**（重启也不丢）',
        after.accumulated.includes('B') && after.accumulated.length >= r2.accumulated.length,
        '落盘前=' + JSON.stringify(r2.accumulated) + ' 读回后=' + JSON.stringify(after.accumulated));
      check('⑨.14 重启后 B 回来仍**不算「第一次出现」**（端到端：读缓存 → 算历史 → 判定层）',
        (() => {
          const rt = runtimeOfHistory(after.historyBefore, after.accumulated, ['A', 'B']);
          const out = hiddenOf(
            { hiddenTools: [], defaultNewToolResident: false },
            { toolNames: ['A', 'B'], runtime: rt },
          );
          return !out.hidden.includes('B');
        })(),
        'B 被当成新工具收掉了');
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清不掉也不影响结论 */ }
    }
  }
}


// ── ⑩ 走**真 loadOwnership**：钉住载荷接线（previousToolNames 不含本轮） ────────
//
// ★ 2026-12-08（t37 审查发现、t38 补）：⑨ 段用的是**手工拼的 runtime**，
//   从头到尾没走真载荷 ⇒ 把载荷里 previousToolNames 改成含本轮观测，⑨ 段**一条都不红**。
//   ★ 这一段走**真的 loadOwnership**（临时 dataDir + 假 packages + 假 hostTools，跑两轮）：
//     第 1 轮宿主看得见 [A,B]、第 2 轮 [A,C] ⇒ C 是「本轮才出现」的名字。
//   ★ 接线要钉的是：载荷的 previousToolNames 写的是**到上一轮为止**的历史（不含本轮），
//     否则真·新工具永远判不出来、defaultNewToolResident 那一档彻底失效。
//   ★ 落盘那一层也要钉：断言读的是**磁盘上的那份载荷**（不是内存里的返回值）。

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-loadown-'));
  try {
    // 假包清单 + 假宿主工具表：归属算不出来没关系 —— 这一段只关心**历史**与**载荷接线**。
    const FAKE_PKG = { name: '@test/pkg-wire', version: '1.0.0', description: 'x', tools: ['alpha_one'] };
    const NOOP_LOG = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} };
    const runRound = (hostToolNames) => loadOwnership({
      dataDir: dir,
      packages: [FAKE_PKG],
      hostTools: hostToolNames,
      force: true,
      log: NOOP_LOG,
    });

    console.log('  [信息] ⑩ 段夹具：临时 dataDir=' + dir + ' ／ 假包清单=' + JSON.stringify([FAKE_PKG.name])
      + ' ／ 第 1 轮 hostTools=[A,B] ／ 第 2 轮 hostTools=[A,C]');
    // 第 1 轮：宿主看得见 A、B。
    const round1 = runRound(['A', 'B']);
    // 第 2 轮：宿主看得见 A、C（B 没了、C 是本轮才出现的）。
    const round2 = runRound(['A', 'C']);
    console.log('  [信息] ⑩ 第 1 轮：knownToolNames=' + JSON.stringify(round1.knownToolNames)
      + ' previousToolNames=' + JSON.stringify(round1.previousToolNames));
    // ★ 读**磁盘上落盘的那份**载荷（这一层最容易接线接错）。
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, OWNERSHIP_CACHE_FILE), 'utf8'));

    console.log('  [信息] ⑩ 第 2 轮（落盘文件 ' + OWNERSHIP_CACHE_FILE + '）：knownToolNames=' + JSON.stringify(onDisk.knownToolNames)
      + ' previousToolNames=' + JSON.stringify(onDisk.previousToolNames));
    check('⑩.1 第 1 轮 previousToolNames 为空（还没有历史 ⇒ 判定层不动任何工具）',
      Array.isArray(round1.previousToolNames) && round1.previousToolNames.length === 0,
      'previousToolNames=' + JSON.stringify(round1.previousToolNames));
    check('⑩.2 第 2 轮 previousToolNames 含 A、B（到上一轮为止的历史在）',
      onDisk.previousToolNames.includes('A') && onDisk.previousToolNames.includes('B'),
      'previousToolNames=' + JSON.stringify(onDisk.previousToolNames));
    check('⑩.3 ★ 第 2 轮 previousToolNames **不含** C（C 是本轮才出现的）',
      !onDisk.previousToolNames.includes('C'),
      'previousToolNames=' + JSON.stringify(onDisk.previousToolNames));
    check('⑩.4 第 2 轮 knownToolNames 含 C（历史是**累积**的 ⇒ 本轮见过的都进去）',
      onDisk.knownToolNames.includes('C'),
      'knownToolNames=' + JSON.stringify(onDisk.knownToolNames));
    check('⑩.5 第 2 轮 knownToolNames 仍含 A、B（历史没缩水）',
      onDisk.knownToolNames.includes('A') && onDisk.knownToolNames.includes('B'),
      'knownToolNames=' + JSON.stringify(onDisk.knownToolNames));

    // ★ 用**真载荷**跑真实判定入口：C 是真·新工具 ⇒ 默认收起时仍被收起。
    const realHidden = hiddenOf(
      { hiddenTools: [], defaultNewToolResident: false },
      { toolNames: ['A', 'C'], runtime: onDisk },
    );
    check('⑩.6 ★ 用真载荷判定：C 在 defaultNewToolResident=false 时**仍被收起**（真·新工具判定没被破坏）',
      realHidden.hidden.includes('C'),
      '收起名单=' + JSON.stringify(realHidden.hidden));
    check('⑩.7 用真载荷判定：历史里的 A 不被默认值收掉（老工具状态一条都不许变）',
      !realHidden.hidden.includes('A'),
      '收起名单=' + JSON.stringify(realHidden.hidden));

    // ── 反向验证：假设实现把 previousToolNames 接成「含本轮观测」 ──────────
    const mutated = { ...onDisk, previousToolNames: [...onDisk.knownToolNames] };
    check('⑩.8 反向验证：载荷里 previousToolNames 含本轮 ⇒ ⑩.3 那条断言会红（能抓住这个变异）',
      mutated.previousToolNames.includes('C'),
      '变异载荷 previousToolNames=' + JSON.stringify(mutated.previousToolNames));
    const mutatedHidden = hiddenOf(
      { hiddenTools: [], defaultNewToolResident: false },
      { toolNames: ['A', 'C'], runtime: mutated },
    );
    check('⑩.9 反向验证：同一变异下 ⑩.6 那条也会红（C 不再被收起 ⇒ 真·新工具判定被破坏）',
      !mutatedHidden.hidden.includes('C'),
      '变异载荷下的收起名单=' + JSON.stringify(mutatedHidden.hidden));
    // ★ ⑨ 段那种「手工拼 runtime」：previousToolNames 是自己写死的 ⇒ 实现怎么变它都不动 ⇒ 抓不到。
    const handRt = (payload) => ({ ...payload, previousToolNames: ['A', 'B'], knownToolNames: ['A', 'B'] });
    const handBefore = hiddenOf(
      { hiddenTools: [], defaultNewToolResident: false },
      { toolNames: ['A', 'C'], runtime: handRt(onDisk) },
    );
    const handAfter = hiddenOf(
      { hiddenTools: [], defaultNewToolResident: false },
      { toolNames: ['A', 'C'], runtime: handRt(mutated) },
    );
    check('⑩.10 反向验证：⑨ 段那种手工拼 runtime 的判定在变异前后**逐字相同** ⇒ ⑨ 段抓不到这个变异（这正是要补 ⑩ 段走真载荷的理由）',
      handAfter.hidden.includes('C')
        && JSON.stringify(handBefore.hidden) === JSON.stringify(handAfter.hidden),
      '变异前手工 runtime 收起名单=' + JSON.stringify(handBefore.hidden)
        + ' ／ 变异后=' + JSON.stringify(handAfter.hidden));
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清不掉也不影响结论 */ }
  }
}


console.log('');
if (failed > 0) {
  console.log('结论：不过 —— ' + failed + ' 项断言没兑现');
  process.exit(1);
}
console.log('  [信息] 本脚本断言条数：' + (passed + failed) + ' ／ HEAD 基线：' + headBaselineCount() + ' 条（条数只增不减）');
console.log('结论：通过 —— ' + passed + ' 项断言全部兑现（本单改动前 ' + countBeforeSection10() + ' 条 ／ HEAD 基线 ' + headBaselineCount() + ' 条；条数只增不减）');
