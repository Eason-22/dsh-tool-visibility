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

import {
  inferRenamedTools, resolveResidentSelection, getRuntimeOwnership, setRuntimeOwnership,
} from '../lib/packages.js';
import {
  updateToolNameHistory, loadOwnership, OWNERSHIP_CACHE_FILE, saveOwnershipDecisionState, DECISION_STATE_VERSION,
} from '../lib/tool-ownership.js';
import {
  applyOwnershipDecisions, flushPendingHiddenTools, handleUserConfigSaved, reconcilePendingWithLiveHidden,
  applyRestrict, computeDenyList, createSettingsRuntimeBridge, signatureOfResidentConfig,
} from '../lib/index.js';
import { registerSettingsRoute } from '../lib/settings-route.js';
import { saveViaHostForm, refreshSettingsSnapshot, fetchLiveOwnership } from '../lib/settings-page.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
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


// ══════════════════════════════════════════════════════════════════════════
// ⑪ t1（2026-12-26）：新工具默认收起 / 改名继承隐藏**落账**的回归 + 变异保护
//
// ★ 这一段走真实链路部件：
//   loadOwnership（真载荷/真重扫/真重启） → resolveResidentSelection（判定层）
//   → applyOwnershipDecisions（收窄层落帐） → flushPendingHiddenTools
//   → 与设置页保存同一条串行 writer（这里用真实 registerSettingsRoute 的 runConfigWrite/POST）。
// ★ 钉住的根因：
//   ① 旧实现只把新工具/改名继承临时加进返回值，从不写回 hiddenTools ⇒ 下一轮回到常驻；
//   ② 观测历史（只增不减）被当成「见过就算老工具」⇒ 首次状态被启动/重扫提前消耗；
//   ③ 写回失败若不保留待定、或提前定档 ⇒ 下一次计算静默变常驻。
// ★★★ t13（2026-12-26，review t5 返工）：
//   · ⑬-D/⑬-E 经**真实 applyRestrict**（最小 agent 桩 ctx.tools.view/restrict + 真实 runtime + 真实
//     registerSettingsRoute/host editor + 真实 bridge）驱动：成功写回、configSig 刷新、第二轮短路不重复写、
//     失败后下一轮短路前重试；并直接断言 computeDenyList(...).ownershipDecisions 与调用后 inFlight 非空。
//   · ⑬-B runtime 未就绪时保存信号暂存、setRuntime 后重放；handleUserConfigSaved(null) 也能定档落盘。
//   · ⑬-C 旧载荷只在两个新字段都真的缺失时迁移；显式空数组是真实空集；锁定工具不进 pending/settled 输出，
//     commit 边界同样过滤（⑬-C.4/⑬-C.5）。
//   · ⑪.28c/⑪.36/⑪.45/⑪.48 等改为经真实 loadOwnership(force=true 且 hostTools 变化) 直接断言**返回值**；
//     ⑪.30/⑪.31 明确标注为语义说明（非 mutation coverage）。
//   · t13 对抗性变异实测（临时副本逐条改坏源码，全部 exit=1）：M1 重扫丢两字段→⑪.8d/28c/29 红；
//     M2 仅丢 pending→⑪.8d/28c/36 红；M3 仅丢 settled→11 条红；M4 去调度→31 条红；M5 去 applyOwnershipDecisions 调用→⑬-D.1/3/4/5 红；
//     M6 去 configSig 刷新→6 条红；M7 去短路前重试→⑬-E.4/5/6 红；M8 去 epoch 保护→⑬-A.3/4 红；
//     M9 去 locked 过滤→⑬-C.4/5 红；M10 空 settled 回退 known→⑬-C.2/3 红；M11 去刷新信号→⑬-A.4 红；M12 去 apply() 接线→⑬-F.1 红。
// ★★★ t16（2026-12-26，review t14 返工）：
//   · 保存信号收紧：只有 saveViaHostForm 成功写入 hiddenTools 字段后的刷新才带 afterSave=hiddenTools
//     （refreshSettingsSnapshot 的 options.afterSaveFields 仅由 saveViaHostForm 传 written）；GET ?refresh=1 无旗标/空/错误值不触发
//     onUserConfigSaved。⑬-A.4 页面打开/后台刷新不改 epoch/pending；⑬-A.4b P1 探针 pending 保留→flush 写入 fresh_page；
//     ⑬-A.5 saveViaHostForm(hiddenTools) 才推进；⑬-A.6 只存开关键不推进、pending 保留、合并保留开关键；⑬-F.3 静态守卫。
//   · attempt 级 epoch 快照：applyOwnershipDecisions 为每批 pending 维护自动快照 batch={names,epoch}（集合变化才刷新纪元）；
//     flush 在进入 runConfigWrite 前固化 attempt.startEpoch，之后只用该局部快照；E1 队列内预检查、E2 updater 兜底任一处
//     runtime.userSaveEpoch !== attempt.startEpoch 都整批 cancelled 不追加。⑬-G P2 延迟 editor；⑬-H.1 R2-F2 进入 edit 后 +1；
//     ⑬-H.2 E1 连 editor.edit 都不调用；handleUserConfigSaved/reconcile 只更新 pending/epoch，不在 inFlight 时动批次快照。
//   · handleUserConfigSaved 区分完整 hiddenTools 保存（changes 自带 hiddenTools → userSaveEpoch+1、按新名单定档 pending）与
//     其他键（只 otherSaveEpoch+1，pending 保留，功能式合并保留其他键）；恢复 ⑫.8–⑫.11；⑫.12–14 reconcile；
//     ⑬-I 真实 applyRestrict 触发 reconcile；⑬-J flush locked 防御分支；⑬-A.7 用户完整保存后新待定 fresh_new 自带新纪元。
//   · t16 对抗性变异实测（临时副本逐条改坏源码，全部 exit=1）：
//     T1 settings-page 去 afterSave 旗标→red6（⑬-A.5/5b/6b/7、G.1、F.3）；T2 路由把任意 refresh 当保存→red6（A.4/4b/6/6b/7、F.3）；
//     T3 handle 把任意保存当 hiddenTools 保存→red5（⑫.8/8a/9/10/11）；T4 去 updater E2 兜底→red2（G.1、H.1）；
//     T5 去队列内 E1 预检查→red1（H.2 edits 增加）；T6 去进入 runConfigWrite 前检查→red1（A.3 writerCalls=1）；
//     T7 新 pending 继承旧批次→red1（A.7 批次快照仍旧）；T8 去 updater locked 防御→red1（J.1 写入 locked）；
//     T9 去 applyRestrict 里 reconcile 调用→red1（I.1）；T10 saveViaHostForm 不传 written 字段→red6（A.5/5b/6b/7、G.1、F.3）。
// ══════════════════════════════════════════════════════════════════════════
{
  const SILENT_LOG = { warn() {}, info() {}, debug() {}, error() {} };
  const LEDGER_PKG = { name: '@test/pkg-ledger', version: '1.0.0', description: 'ledger fixture' };

  /** 假宿主配置 + 与宿主同形的串行 writer（异步提交、可注入失败）。 */
  function makeFakeConfigHost(initialConfig = {}) {
    let raw = { hiddenTools: [], defaultNewToolResident: false, ...initialConfig };
    const stats = { edits: 0, failuresLeft: 0, failMessage: 'simulated configEditor.edit failure' };
    let tail = Promise.resolve();
    const runConfigWrite = (task) => {
      const run = tail.then(() => task(async (derive) => {
        stats.edits += 1;
        if (stats.failuresLeft > 0) { stats.failuresLeft -= 1; throw new Error(stats.failMessage); }
        const current = JSON.parse(JSON.stringify(raw));
        const next = derive(current, current);
        await Promise.resolve(); // 模拟宿主异步 reconcile
        raw = next;
        return {
          value: { hiddenTools: [...(next.hiddenTools || [])], defaultNewToolResident: next.defaultNewToolResident },
          cached: { ...next },
        };
      }));
      tail = run.then(() => undefined, () => undefined);
      return run;
    };
    return {
      get config() { return raw; },
      stats,
      runConfigWrite,
      setHidden(list) { raw = { ...raw, hiddenTools: [...list] }; },
      setDefault(value) { raw = { ...raw, defaultNewToolResident: value }; },
    };
  }

  /** 收窄层运行时（只含落帐/补记需要的最小字段；配置走活值 getter 通道）。 */
  function makeLedgerRuntime(dir, host) {
    return {
      dataDir: dir,
      log: SILENT_LOG,
      diagnose: {},
      settingsRoute: host,
      configSource: {
        get hiddenTools() { return host.config.hiddenTools; },
        get defaultNewToolResident() { return host.config.defaultNewToolResident; },
        get packageOverrides() { return {}; },
        get narrow() { return true; },
      },
      config: {
        hiddenTools: [...(host.config.hiddenTools || [])],
        defaultNewToolResident: host.config.defaultNewToolResident !== false,
        packageOverrides: {},
        narrow: true,
      },
      configSig: '',
      userSaveEpoch: 0,
      otherSaveEpoch: 0,
      autoHiddenWrite: { inFlight: null, batch: null },
    };
  }

  /**
   * ★★★ t13：真实 loadOwnership 重扫（force=true + hostTools 变化）后，回读**返回值**里的
   * pending/settled 字段（不读原始 JSON）。用于证明重扫不会把未落账/已定档状态冲掉。
   */
  function rescanAndRead({ dir, packages, hostTools }) {
    return loadOwnership({ dataDir: dir, packages, hostTools, force: true, log: SILENT_LOG });
  }

  /**
   * ★★★ t13：真实 registerSettingsRoute + 假宿主 configEditor（exclusive 串行、在锁内拿最新 current
   *   调功能式 updater、异步 reconcile）+ 真实 createSettingsRuntimeBridge。
   *   路由 POST（设置页保存）与 saveViaHostForm 之后的 refresh GET 都经真实路由 handler 驱动。
   */
  function makeSettingsHarness({ dir, initial = {}, delayMs = 15 } = {}) {
    const raw = { hiddenTools: [], defaultNewToolResident: false, ...initial };
    const entry = { options: { id: 'dsh-tool-visibility', config: raw } };
    const stats = { edits: 0, revisions: [], failuresLeft: 0 };
    let hostTail = Promise.resolve();
    const editor = {
      entries: () => [entry],
      edit: (target, updater) => {
        const run = hostTail.then(async () => {
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
          stats.edits += 1;
          if (stats.failuresLeft > 0) {
            stats.failuresLeft -= 1;
            throw new Error('simulated configEditor.edit failure');
          }
          // ★ t16：E2 测试钩子 —— 已经进入 editor.edit（exclusive 锁内、异步 reconcile 之前）但尚未调用 updater。
          if (typeof stats.beforeUpdater === 'function') {
            const hook = stats.beforeUpdater;
            stats.beforeUpdater = null;
            await hook();
          }
          const current = JSON.parse(JSON.stringify(raw));
          const next = updater(current, current);
          raw.hiddenTools = Array.isArray(next.hiddenTools) ? [...next.hiddenTools] : [];
          if (typeof next.defaultNewToolResident === 'boolean') raw.defaultNewToolResident = next.defaultNewToolResident;
          entry.options.config = raw;
          stats.revisions.push({ hiddenTools: [...raw.hiddenTools], defaultNewToolResident: raw.defaultNewToolResident });
          await Promise.resolve();
          return { ...raw };
        });
        hostTail = run.then(() => undefined, () => undefined);
        return run;
      },
    };
    const ctx = {
      get(key) {
        if (key === 'configEditor') return editor;
        if (key === 'webServer') return { register: () => () => {} };
        if (key === 'connection') return { requestRejection: () => undefined };
        return undefined;
      },
      fiber: { entry, get config() { return raw; } },
      effect: (fn) => { try { return fn(); } catch { return () => {}; } },
      logger: SILENT_LOG,
    };
    const bridge = createSettingsRuntimeBridge();
    const route = registerSettingsRoute({
      ctx,
      current: { hiddenTools: [...raw.hiddenTools], defaultNewToolResident: raw.defaultNewToolResident },
      packageName: 'dsh-tool-visibility',
      instanceId: 'verify-t13-' + Math.random().toString(36).slice(2, 10),
      dataDir: dir,
      warn: () => {},
      info: () => {},
      onUserConfigWritten: (info) => bridge.onUserConfigWritten(info),
      onUserConfigSaved: (info) => bridge.onUserConfigSaved(info),
    });
    const request = (method, url, body) => new Promise((resolve) => {
      const req = new EventEmitter();
      req.method = method;
      req.url = url;
      req.headers = method === 'POST' ? { 'content-type': 'application/json' } : {};
      req.socket = { remoteAddress: '127.0.0.1' };
      let status = 200;
      let out = '';
      const res = {
        statusCode: 200,
        setHeader() {},
        writeHead(code) { status = Number(code) || status; res.statusCode = status; },
        end(chunk) {
          if (chunk !== undefined) out += String(chunk);
          let parsed = null;
          try { parsed = out ? JSON.parse(out) : null; } catch { parsed = out; }
          resolve({ status: status || res.statusCode, body: parsed });
        },
      };
      route.handler(req, res);
      if (method === 'POST') setImmediate(() => { req.emit('data', JSON.stringify({ changes: body })); req.emit('end'); });
    });
    return {
      raw, entry, editor, ctx, stats, bridge, route,
      get config() { return raw; },
      postSettings: (changes) => request('POST', '/dsh-tool-visibility/settings', changes),
      request,
      getRefresh: () => request('GET', '/dsh-tool-visibility/settings?refresh=1'),
      setHiddenRaw(list) { raw.hiddenTools = [...list]; },
      setDefaultRaw(value) { raw.defaultNewToolResident = value; },
    };
  }

  /** 把 harness 的真实 route/bridge 挂到收窄层 runtime（桥在 setRuntime 时把 runtime 就绪前暂存的信号重放）。 */
  function makeHarnessRuntime(dir, harness) {
    const runtime = {
      dataDir: dir,
      log: SILENT_LOG,
      diagnose: {},
      settingsRoute: harness.route,
      configSource: {
        get hiddenTools() { return harness.raw.hiddenTools; },
        get defaultNewToolResident() { return harness.raw.defaultNewToolResident; },
        get packageOverrides() { return {}; },
        get narrow() { return true; },
      },
      config: {
        hiddenTools: [...harness.raw.hiddenTools],
        defaultNewToolResident: harness.raw.defaultNewToolResident !== false,
        packageOverrides: {},
        narrow: true,
      },
      configSig: '',
      userSaveEpoch: 0,
      otherSaveEpoch: 0,
      autoHiddenWrite: { inFlight: null, batch: null },
      restrictedAgents: new WeakMap(),
      restrictDisposers: [],
      ownerLiveSig: null,
      version: 'verify-t13',
    };
    harness.bridge.setRuntime(runtime);
    return runtime;
  }

  /** 把 settings-page 的 fetch 调用接到真实路由 handler（返回标准 Response 形状 {status, ok, json}）。 */
  function makeRouteFetch(harness) {
    return async (url, init = {}) => {
      const method = String(init.method || 'GET').toUpperCase();
      let changes;
      if (method === 'POST') {
        try { changes = JSON.parse(String(init.body || '{}')).changes; } catch { changes = {}; }
      }
      const r = await harness.request(method, String(url), changes);
      return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body };
    };
  }

  /** 宿主表单桩（configForms）：模拟宿主表单 set 直接改活配置；saveViaHostForm 会走它再刷新快照。 */
  function makeFormCtx(harness) {
    const writtenFields = [];
    return {
      writtenFields,
      configForms: {
        get() {
          return {
            async set(field, value) {
              if (field === 'hiddenTools') harness.raw.hiddenTools = Array.isArray(value) ? [...value] : [];
              else if (field === 'defaultNewToolResident') harness.raw.defaultNewToolResident = value === true;
              else harness.raw[field] = value;
              writtenFields.push(field);
              return true;
            },
            getSnapshot() { return { value: { ...harness.raw } }; },
          };
        },
      },
    };
  }

  /** 最小 agent 桩：够真实 collectRestrictableNames / collectAllNames / computeVisibleSets / tools.restrict 用。 */
  function makeAgentStub(id, names, restrictableNames = names) {
    const restrictCalls = [];
    const registrations = new Map(names.map((name) => [name, { name, description: name + ' fixture' }]));
    const view = {
      visible: new Map(names.map((name) => [name, { name, description: name + ' fixture' }])),
      registrations,
      knownNames: [...names],
      restrictableNames: [...restrictableNames],
    };
    const tools = {
      view(scope) { return view; },
      restrict(options) {
        restrictCalls.push(Array.isArray(options?.deny) ? [...options.deny] : []);
        return () => {};
      },
    };
    return { agent: { id, ctx: { tools } }, restrictCalls, view };
  }

  function readDiskPayload(dir) {
    try { return JSON.parse(fs.readFileSync(path.join(dir, OWNERSHIP_CACHE_FILE), 'utf8')); } catch { return null; }
  }

  /** 一轮宿主循环：真 loadOwnership → 真判定 → 落帐 → 等自动补记（若有）跑完。 */
  async function hostRound({ runtime, packages, hostTools, force = false }) {
    const host = runtime.settingsRoute;
    const loaded = loadOwnership({
      dataDir: runtime.dataDir, packages, hostTools, force, log: SILENT_LOG,
    });
    setRuntimeOwnership(loaded);
    const cfg = {
      hiddenTools: [...host.config.hiddenTools],
      defaultNewToolResident: host.config.defaultNewToolResident,
    };
    const sel = resolveResidentSelection(cfg, { toolNames: [...hostTools], runtime: getRuntimeOwnership() });
    applyOwnershipDecisions(runtime, {
      pendingHiddenTools: sel.pendingHiddenTools,
      settledToolNames: sel.settledToolNames,
      configuredHiddenTools: sel.configuredHiddenTools,
    });
    if (runtime.autoHiddenWrite && runtime.autoHiddenWrite.inFlight) await runtime.autoHiddenWrite.inFlight;
    return { sel, loaded };
  }

  /** 写一个真的能被 tool-scan 扫出工具名的临时包（改名测试用）。 */
  function writeToolPackage(dir, name, toolNames) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name, version: '1.0.0', description: 'rename fixture', main: 'index.js',
    }), 'utf8');
    const literals = toolNames.map((n) => `{ name: '${n}', description: '${n} fixture', parameters: {} }`).join(', ');
    fs.writeFileSync(path.join(dir, 'index.js'), `export const tools = [${literals}];\n`, 'utf8');
    return { name, version: '1.0.0', dir, enabled: true };
  }

  /* ── ⑪-A 默认收起：首次判定即收起 → 连续多轮 → 重启 → 用户改回常驻保持 ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-ledger-default-hidden-'));
    try {
      const host = makeFakeConfigHost({ hiddenTools: [], defaultNewToolResident: false });
      const runtime = makeLedgerRuntime(dir, host);
      const packages = [LEDGER_PKG];

      // 轮 1：首次扫描只有 A、B ⇒ 建立基线，不把全量既有工具当新工具收掉。
      const r1 = await hostRound({ runtime, packages, hostTools: ['A', 'B'] });
      check('⑪.1 首次扫描只建基线：A/B 不被默认收起',
        !r1.sel.hiddenTools.has('A') && !r1.sel.hiddenTools.has('B'),
        'hidden=' + JSON.stringify([...r1.sel.hiddenTools]));
      check('⑪.2 基线后 A/B 已定档、没有待定',
        r1.sel.settledToolNames.includes('A') && r1.sel.settledToolNames.includes('B')
          && r1.sel.pendingHiddenTools.length === 0,
        'settled=' + JSON.stringify(r1.sel.settledToolNames) + ' pending=' + JSON.stringify(r1.sel.pendingHiddenTools));
      check('⑪.3 基线不写配置（不把既有工具写进 hiddenTools）',
        host.stats.edits === 0 && host.config.hiddenTools.length === 0,
        'edits=' + host.stats.edits + ' hidden=' + JSON.stringify(host.config.hiddenTools));
      const disk1 = readDiskPayload(dir);
      check('⑪.3b 基线定档已持久化到归属缓存（与观测历史分开的字段）',
        Array.isArray(disk1?.settledToolNames) && disk1.settledToolNames.includes('A')
          && Array.isArray(disk1?.pendingHiddenToolNames) && disk1.pendingHiddenToolNames.length === 0,
        'disk settled=' + JSON.stringify(disk1?.settledToolNames) + ' pending=' + JSON.stringify(disk1?.pendingHiddenToolNames));

      // 轮 2：新工具 C 出现（强制重扫，模拟真实 refreshOwnerFromLiveTable）。
      const r2 = await hostRound({ runtime, packages, hostTools: ['A', 'B', 'C'], force: true });
      check('⑪.4 新工具 C 首次判定即被收起（hiddenTools 含 C）',
        r2.sel.hiddenTools.has('C'),
        'hidden=' + JSON.stringify([...r2.sel.hiddenTools]));
      check('⑪.5 C 在写回确认前是待定（pendingHiddenTools 含 C）',
        r2.sel.pendingHiddenTools.includes('C'),
        'pending=' + JSON.stringify(r2.sel.pendingHiddenTools));
      check('⑪.6 C 写回确认前不标记已定档（settled 不含 C）',
        !r2.sel.settledToolNames.includes('C'),
        'settled=' + JSON.stringify(r2.sel.settledToolNames));
      check('⑪.7 自动补记经宿主 writer 写回成功：配置 hiddenTools 只追加了 C',
        host.stats.edits === 1 && JSON.stringify(host.config.hiddenTools) === JSON.stringify(['C']),
        'edits=' + host.stats.edits + ' hidden=' + JSON.stringify(host.config.hiddenTools));
      const disk2 = readDiskPayload(dir);
      check('⑪.8 写回确认后 C 移出待定、进入已定档（进程槽位）',
        getRuntimeOwnership().settledToolNames.includes('C')
          && !getRuntimeOwnership().pendingHiddenToolNames.includes('C'),
        'slot settled=' + JSON.stringify(getRuntimeOwnership().settledToolNames)
          + ' pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames));
      check('⑪.8b 写回确认后 C 移出待定、进入已定档（磁盘载荷，重启也认得）',
        disk2.settledToolNames.includes('C') && !disk2.pendingHiddenToolNames.includes('C')
          && disk2.decisionStateVersion === DECISION_STATE_VERSION,
        'disk settled=' + JSON.stringify(disk2.settledToolNames) + ' pending=' + JSON.stringify(disk2.pendingHiddenToolNames)
          + ' decisionStateVersion=' + String(disk2.decisionStateVersion));
      // ★ t13：经真实 loadOwnership(force=true + hostTools 变化触发重扫)，直接断言**返回值**里的状态仍在。
      const rescannedAfterWrite = rescanAndRead({ dir, packages, hostTools: ['A', 'B', 'C', 'rescan_probe'] });
      check('⑪.8d 真 loadOwnership 强制重扫（hostTools 变化）返回值：C 仍在 settledToolNames、不在 pendingHiddenToolNames',
        rescannedAfterWrite.cacheHit === false
          && Array.isArray(rescannedAfterWrite.settledToolNames) && rescannedAfterWrite.settledToolNames.includes('C')
          && Array.isArray(rescannedAfterWrite.pendingHiddenToolNames) && !rescannedAfterWrite.pendingHiddenToolNames.includes('C'),
        'cacheHit=' + rescannedAfterWrite.cacheHit
          + ' returned settled=' + JSON.stringify(rescannedAfterWrite.settledToolNames)
          + ' pending=' + JSON.stringify(rescannedAfterWrite.pendingHiddenToolNames));
      check('⑪.8c 写回后同步刷新内存配置（所有会话按新隐藏名单收窄）',
        Array.isArray(runtime.config.hiddenTools) && runtime.config.hiddenTools.includes('C')
          && typeof runtime.configSig === 'string' && runtime.configSig.includes('hidden:'),
        'runtime.config.hiddenTools=' + JSON.stringify(runtime.config.hiddenTools));

      // 轮 3：连续第二轮（再次强制重扫）—— C 仍收起，且不重复写。
      const r3 = await hostRound({ runtime, packages, hostTools: ['A', 'B', 'C'], force: true });
      check('⑪.9 连续第二轮（重扫）C 仍收起，不会回到常驻',
        r3.sel.hiddenTools.has('C') && !r3.sel.hiddenTools.has('A') && !r3.sel.hiddenTools.has('B'),
        'hidden=' + JSON.stringify([...r3.sel.hiddenTools]));
      check('⑪.10 第二轮不再有待定、不重复写配置（幂等）',
        r3.sel.pendingHiddenTools.length === 0 && host.stats.edits === 1
          && host.config.hiddenTools.filter((n) => n === 'C').length === 1,
        'pending=' + JSON.stringify(r3.sel.pendingHiddenTools) + ' edits=' + host.stats.edits
          + ' hidden=' + JSON.stringify(host.config.hiddenTools));
      check('⑪.11 第二轮判定结果与首轮一致（C 收起；已有 A/B 状态不变）',
        r3.sel.hiddenTools.has('C') && r3.sel.settledToolNames.includes('A') && r3.sel.settledToolNames.includes('B'),
        'settled=' + JSON.stringify(r3.sel.settledToolNames));

      // 重启：清空进程槽位 + 真 loadOwnership 读回缓存（非 force 命中缓存）。
      setRuntimeOwnership(null);
      const r4 = await hostRound({ runtime, packages, hostTools: ['A', 'B', 'C'], force: false });
      check('⑪.12 重启（清槽位 + 真 loadOwnership 读回）后 C 仍收起',
        r4.loaded.cacheHit === true && r4.sel.hiddenTools.has('C'),
        'cacheHit=' + r4.loaded.cacheHit + ' hidden=' + JSON.stringify([...r4.sel.hiddenTools]));
      check('⑪.13 重启后 C 不是待定、不重复写配置',
        r4.sel.pendingHiddenTools.length === 0 && host.stats.edits === 1,
        'pending=' + JSON.stringify(r4.sel.pendingHiddenTools) + ' edits=' + host.stats.edits);
      check('⑪.13b 重启后观测历史仍只增不减（C 在 knownToolNames 里）',
        Array.isArray(r4.loaded.knownToolNames) && r4.loaded.knownToolNames.includes('C'),
        'known=' + JSON.stringify(r4.loaded.knownToolNames));

      // 用户把 C 勾成常驻并保存（配置 hiddenTools 变空）⇒ 不再收起、不被自动加回。
      host.setHidden([]);
      const r5 = await hostRound({ runtime, packages, hostTools: ['A', 'B', 'C'], force: true });
      check('⑪.14 用户改回常驻并保存后：C 不再被收起、不再有待定',
        !r5.sel.hiddenTools.has('C') && r5.sel.pendingHiddenTools.length === 0,
        'hidden=' + JSON.stringify([...r5.sel.hiddenTools]) + ' pending=' + JSON.stringify(r5.sel.pendingHiddenTools));
      check('⑪.15 用户改回常驻后不被自动重加：配置保持为空、没有新的写回',
        host.config.hiddenTools.length === 0 && host.stats.edits === 1,
        'hidden=' + JSON.stringify(host.config.hiddenTools) + ' edits=' + host.stats.edits);
      check('⑪.16 C 仍是已定档（用户显式常驻优先，不会因历史变化被再判成新工具）',
        r5.sel.settledToolNames.includes('C'),
        'settled=' + JSON.stringify(r5.sel.settledToolNames));
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑪-B 默认常驻对照：行为不变，且后来改默认值也不动已定档常驻的工具 ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-ledger-default-resident-'));
    try {
      const host = makeFakeConfigHost({ hiddenTools: [], defaultNewToolResident: true });
      const runtime = makeLedgerRuntime(dir, host);
      const packages = [LEDGER_PKG];
      await hostRound({ runtime, packages, hostTools: ['A', 'B'] });
      const r2 = await hostRound({ runtime, packages, hostTools: ['A', 'B', 'C'], force: true });
      check('⑪.17 默认常驻对照：新工具 C 不进 hiddenTools / 不是待定',
        !r2.sel.hiddenTools.has('C') && r2.sel.pendingHiddenTools.length === 0,
        'hidden=' + JSON.stringify([...r2.sel.hiddenTools]) + ' pending=' + JSON.stringify(r2.sel.pendingHiddenTools));
      check('⑪.18 默认常驻：C 直接定档、不写配置（edits=0）',
        r2.sel.settledToolNames.includes('C') && host.stats.edits === 0 && host.config.hiddenTools.length === 0,
        'settled=' + JSON.stringify(r2.sel.settledToolNames) + ' edits=' + host.stats.edits);
      const r3 = await hostRound({ runtime, packages, hostTools: ['A', 'B', 'C'], force: true });
      check('⑪.19 默认常驻连续第二轮：C 仍常驻',
        !r3.sel.hiddenTools.has('C') && host.stats.edits === 0,
        'hidden=' + JSON.stringify([...r3.sel.hiddenTools]) + ' edits=' + host.stats.edits);
      host.setDefault(false);
      const r4 = await hostRound({ runtime, packages, hostTools: ['A', 'B', 'C'], force: true });
      check('⑪.20 之后把默认值改成收起：已定档常驻的 C 仍常驻（老工具状态不动）',
        !r4.sel.hiddenTools.has('C') && r4.sel.pendingHiddenTools.length === 0,
        'hidden=' + JSON.stringify([...r4.sel.hiddenTools]) + ' pending=' + JSON.stringify(r4.sel.pendingHiddenTools));
      const r5 = await hostRound({ runtime, packages, hostTools: ['A', 'B', 'C', 'D'], force: true });
      check('⑪.21 默认值改成收起后：只有真正新出现的 D 被收起并写回，C 仍常驻',
        r5.sel.hiddenTools.has('D') && !r5.sel.hiddenTools.has('C')
          && JSON.stringify(host.config.hiddenTools) === JSON.stringify(['D']) && host.stats.edits === 1,
        'hidden=' + JSON.stringify([...r5.sel.hiddenTools]) + ' config=' + JSON.stringify(host.config.hiddenTools)
          + ' edits=' + host.stats.edits);
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑪-C 锁定工具永不写入（即使默认收起、即使出现在本轮工具表） ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-ledger-locked-'));
    try {
      const host = makeFakeConfigHost({ hiddenTools: [], defaultNewToolResident: false });
      const runtime = makeLedgerRuntime(dir, host);
      const packages = [LEDGER_PKG];
      await hostRound({ runtime, packages, hostTools: ['A', 'B'] });
      const r2 = await hostRound({
        runtime, packages, force: true,
        hostTools: ['A', 'B', 'tool_visibility_list', 'ask_user_question', 'fresh_c'],
      });
      check('⑪.22 锁定工具（tool_visibility_list / ask_user_question）永不被收起',
        !r2.sel.hiddenTools.has('tool_visibility_list') && !r2.sel.hiddenTools.has('ask_user_question'),
        'hidden=' + JSON.stringify([...r2.sel.hiddenTools]));
      check('⑪.23 待定清单只含真正的新工具 fresh_c，不含锁定工具',
        JSON.stringify(r2.sel.pendingHiddenTools) === JSON.stringify(['fresh_c']),
        'pending=' + JSON.stringify(r2.sel.pendingHiddenTools));
      check('⑪.24 写回配置只追加 fresh_c，锁定工具一个都没写进 hiddenTools',
        JSON.stringify(host.config.hiddenTools) === JSON.stringify(['fresh_c']) && host.stats.edits === 1,
        'config=' + JSON.stringify(host.config.hiddenTools) + ' edits=' + host.stats.edits);
      const pure = hiddenOf(
        { hiddenTools: ['tool_visibility_list', 'ask_user_question', 'normal_hidden'], defaultNewToolResident: false },
        { toolNames: ['tool_visibility_list', 'ask_user_question', 'normal_hidden'], runtime: runtimeOf({}, { previous: ['old_seen'] }) },
      );
      check('⑪.25 已有 hiddenTools 里混入锁定工具也保持常驻（只收 normal_hidden）',
        pure.hidden.includes('normal_hidden') && !pure.hidden.includes('tool_visibility_list')
          && !pure.hidden.includes('ask_user_question'),
        'hidden=' + JSON.stringify(pure.hidden));
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑪-D 写回失败：当前仍收起、保持待定；下一轮/启动重试成功；变异断言 ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-ledger-write-fail-'));
    try {
      const host = makeFakeConfigHost({ hiddenTools: [], defaultNewToolResident: false });
      const runtime = makeLedgerRuntime(dir, host);
      const packages = [LEDGER_PKG];
      await hostRound({ runtime, packages, hostTools: ['A', 'B'] });
      host.stats.failuresLeft = 1;
      const r2 = await hostRound({ runtime, packages, hostTools: ['A', 'B', 'C'], force: true });
      check('⑪.26 写回失败的那一轮：判定仍收起 C（不静默变常驻）',
        r2.sel.hiddenTools.has('C'), 'hidden=' + JSON.stringify([...r2.sel.hiddenTools]));
      check('⑪.27 写回失败：配置里没有 C、确实尝试过一次写回',
        !host.config.hiddenTools.includes('C') && host.stats.edits === 1,
        'config=' + JSON.stringify(host.config.hiddenTools) + ' edits=' + host.stats.edits);
      const slot = getRuntimeOwnership();
      const diskFail = readDiskPayload(dir);
      check('⑪.28 写回失败：C 保持待定、未定档（进程槽位）',
        slot.pendingHiddenToolNames.includes('C') && !slot.settledToolNames.includes('C'),
        'slot pending=' + JSON.stringify(slot.pendingHiddenToolNames) + ' settled=' + JSON.stringify(slot.settledToolNames));
      check('⑪.28b 写回失败：待定状态已落盘（重启后仍可重试，不会变成老工具）',
        diskFail.pendingHiddenToolNames.includes('C') && !diskFail.settledToolNames.includes('C')
          && diskFail.decisionStateVersion === DECISION_STATE_VERSION,
        'disk pending=' + JSON.stringify(diskFail.pendingHiddenToolNames) + ' settled=' + JSON.stringify(diskFail.settledToolNames));
      // ★★★ t13：经真实 loadOwnership(force=true 且 hostTools 变化触发重扫) 看**返回值**：待定 C 仍在。
      const rescannedFail = rescanAndRead({ dir, packages, hostTools: ['A', 'B', 'C', 'rescan_fail_probe'] });
      check('⑪.28c 真 loadOwnership 强制重扫返回值：待定 C 仍在 pendingHiddenToolNames、不在 settledToolNames',
        rescannedFail.cacheHit === false
          && Array.isArray(rescannedFail.pendingHiddenToolNames) && rescannedFail.pendingHiddenToolNames.includes('C')
          && Array.isArray(rescannedFail.settledToolNames) && !rescannedFail.settledToolNames.includes('C'),
        'cacheHit=' + rescannedFail.cacheHit + ' returned pending=' + JSON.stringify(rescannedFail.pendingHiddenToolNames)
          + ' settled=' + JSON.stringify(rescannedFail.settledToolNames));
      const cfgFail = { hiddenTools: [...host.config.hiddenTools], defaultNewToolResident: false };
      // ★ 真实代码路径：用重扫返回值当 runtime 跑真实判定入口 ⇒ 下一轮仍收起 C 且仍是待定（可直接重试）。
      const rescanDecision = resolveResidentSelection(cfgFail, { toolNames: ['A', 'B', 'C'], runtime: rescannedFail });
      check('⑪.29 真实路径：重扫后的返回值喂给真实判定入口 ⇒ C 仍收起且仍是待定（不是老工具、不静默变常驻）',
        rescanDecision.hiddenTools.has('C') && rescanDecision.pendingHiddenTools.includes('C')
          && !rescanDecision.settledToolNames.includes('C'),
        'hidden=' + JSON.stringify([...rescanDecision.hiddenTools]) + ' pending=' + JSON.stringify(rescanDecision.pendingHiddenTools)
          + ' settled=' + JSON.stringify(rescanDecision.settledToolNames));
      // ── 以下两条是**语义说明**（用真实重扫返回值做投影），不是 mutation coverage；
      //    真实的「删掉即红」对抗性变异实测见脚本头注释与 t1/t13 报告。
      const semanticHistoryAsSettled = {
        ...rescannedFail,
        // 旧口径：观测历史里的名字都算已定档、没有 pending 字段
        settledToolNames: [...rescannedFail.knownToolNames],
        pendingHiddenToolNames: [],
      };
      const semanticNext = hiddenOf(cfgFail, { toolNames: ['A', 'B', 'C'], runtime: semanticHistoryAsSettled });
      check('⑪.30 [语义说明·非 mutation coverage] 若把观测历史当定档（旧口径）⇒ 重扫见过的 C 不再收起（复位成常驻）',
        !semanticNext.hidden.includes('C'), 'semantic hidden=' + JSON.stringify(semanticNext.hidden));
      const semanticPremature = {
        ...rescannedFail,
        settledToolNames: [...rescannedFail.settledToolNames, 'C'],
        pendingHiddenToolNames: [],
      };
      const prematureNext = hiddenOf(cfgFail, { toolNames: ['A', 'B', 'C'], runtime: semanticPremature });
      check('⑪.31 [语义说明·非 mutation coverage] 若写回未确认就把 C 提前标成已定档（不在 hiddenTools 里）⇒ C 不再收起',
        !prematureNext.hidden.includes('C'), 'semantic hidden=' + JSON.stringify(prematureNext.hidden));
      // ★ 仅丢 pending 的投影（保留真实 settled）：新口径下 C 仍是尚未定档的新工具 ⇒ 会被重新判成待定隐藏（自愈，不会静默常驻）。
      const onlyPendingDropped = {
        ...rescannedFail,
        pendingHiddenToolNames: [],
      };
      const redropNext = hiddenOf(cfgFail, { toolNames: ['A', 'B', 'C'], runtime: onlyPendingDropped });
      check('⑪.31b 仅丢 pending 投影：新口径不靠历史定档 ⇒ C 被重新判成待定隐藏（不会静默变常驻；真实重扫返回值里有 pending ⇒ ⑪.28c 可抓到丢 pending 的变异）',
        redropNext.hidden.includes('C')
          && resolveResidentSelection(cfgFail, { toolNames: ['A', 'B', 'C'], runtime: onlyPendingDropped }).pendingHiddenTools.includes('C'),
        'projected hidden=' + JSON.stringify(redropNext.hidden));

      // 下一轮重试：失败计数已清零 ⇒ 写回成功并定档。
      const r3 = await hostRound({ runtime, packages, hostTools: ['A', 'B', 'C'], force: true });
      check('⑪.32 后续回合重试成功：C 仍收起且已写回 hiddenTools',
        r3.sel.hiddenTools.has('C') && host.config.hiddenTools.includes('C'),
        'hidden=' + JSON.stringify([...r3.sel.hiddenTools]) + ' config=' + JSON.stringify(host.config.hiddenTools));
      check('⑪.33 重试成功后 C 才移入已定档、移出待定（edits=2：一次失败一次成功）',
        host.stats.edits === 2 && getRuntimeOwnership().settledToolNames.includes('C')
          && !getRuntimeOwnership().pendingHiddenToolNames.includes('C'),
        'edits=' + host.stats.edits + ' slot pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames)
          + ' settled=' + JSON.stringify(getRuntimeOwnership().settledToolNames));
      const r4 = await hostRound({ runtime, packages, hostTools: ['A', 'B', 'C'], force: true });
      check('⑪.34 重试成功后再多轮：C 仍收起、不再写（幂等）',
        r4.sel.hiddenTools.has('C') && host.stats.edits === 2 && r4.sel.pendingHiddenTools.length === 0,
        'hidden=' + JSON.stringify([...r4.sel.hiddenTools]) + ' edits=' + host.stats.edits);
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑪-E 启动重试：写回失败后「重启」（清槽位 + 真 loadOwnership 读回缓存）仍收起并补记成功 ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-ledger-startup-retry-'));
    try {
      const host = makeFakeConfigHost({ hiddenTools: [], defaultNewToolResident: false });
      const runtime1 = makeLedgerRuntime(dir, host);
      const packages = [LEDGER_PKG];
      await hostRound({ runtime: runtime1, packages, hostTools: ['A', 'B'] });
      host.stats.failuresLeft = 1;
      await hostRound({ runtime: runtime1, packages, hostTools: ['A', 'B', 'C'], force: true });
      check('⑪.35 启动重试前置：失败后配置仍无 C、磁盘待定含 C',
        !host.config.hiddenTools.includes('C')
          && readDiskPayload(dir).pendingHiddenToolNames.includes('C'),
        'config=' + JSON.stringify(host.config.hiddenTools) + ' diskPending=' + JSON.stringify(readDiskPayload(dir).pendingHiddenToolNames));

      // 模拟重启：进程槽位清空，新 runtime，真实 loadOwnership(force=true 且 hostTools 变化触发重扫)；
      // ★ t13：直接断言**返回值**里的 pending/settled（不靠读原始 JSON），证明重扫不会冲掉未落账待定。
      setRuntimeOwnership(null);
      const runtime2 = makeLedgerRuntime(dir, host);
      const loaded2 = loadOwnership({ dataDir: dir, packages, hostTools: ['A', 'B', 'C', 'startup_rescan_probe'], force: true, log: SILENT_LOG });
      setRuntimeOwnership(loaded2);
      const sel2 = resolveResidentSelection(
        { hiddenTools: [], defaultNewToolResident: false },
        { toolNames: ['A', 'B', 'C'], runtime: getRuntimeOwnership() },
      );
      check('⑪.36 重启后强制重扫返回值里待定 C 仍在（pending 含 C / settled 不含 C）⇒ 决定层仍识别为收起，不是老工具',
        loaded2.cacheHit === false
          && Array.isArray(loaded2.pendingHiddenToolNames) && loaded2.pendingHiddenToolNames.includes('C')
          && Array.isArray(loaded2.settledToolNames) && !loaded2.settledToolNames.includes('C')
          && sel2.hiddenTools.has('C') && sel2.pendingHiddenTools.includes('C'),
        'cacheHit=' + loaded2.cacheHit + ' returned pending=' + JSON.stringify(loaded2.pendingHiddenToolNames)
          + ' settled=' + JSON.stringify(loaded2.settledToolNames)
          + ' hidden=' + JSON.stringify([...sel2.hiddenTools]) + ' pending=' + JSON.stringify(sel2.pendingHiddenTools));
      applyOwnershipDecisions(runtime2, {
        pendingHiddenTools: sel2.pendingHiddenTools,
        settledToolNames: sel2.settledToolNames,
        configuredHiddenTools: sel2.configuredHiddenTools,
      });
      if (runtime2.autoHiddenWrite.inFlight) await runtime2.autoHiddenWrite.inFlight;
      check('⑪.37 启动后的首次收窄触发重试并写回成功：配置 hiddenTools 含 C',
        host.config.hiddenTools.includes('C') && host.stats.edits === 2,
        'config=' + JSON.stringify(host.config.hiddenTools) + ' edits=' + host.stats.edits);
      const rescannedAfterRetry = rescanAndRead({ dir, packages, hostTools: ['A', 'B', 'C', 'startup_retry_probe'] });
      check('⑪.38 启动重试成功后再真 loadOwnership 强制重扫：返回值 settled 含 C、pending 不含 C（重启后无需重写）',
        rescannedAfterRetry.cacheHit === false
          && rescannedAfterRetry.settledToolNames.includes('C')
          && !rescannedAfterRetry.pendingHiddenToolNames.includes('C'),
        'returned settled=' + JSON.stringify(rescannedAfterRetry.settledToolNames)
          + ' pending=' + JSON.stringify(rescannedAfterRetry.pendingHiddenToolNames));
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑪-F 改名继承隐藏/常驻：走真 loadOwnership + 真包扫描 + 多轮 + 重启 ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-ledger-rename-'));
    try {
      const host = makeFakeConfigHost({ hiddenTools: ['old_hidden'], defaultNewToolResident: false });
      const runtime = makeLedgerRuntime(dir, host);
      const pkgDirA = path.join(dir, 'pkgs', 'rename-a');
      const pkgDirB = path.join(dir, 'pkgs', 'rename-b');
      const pkgA = writeToolPackage(pkgDirA, '@test/pkg-rename-a', ['old_hidden']);
      const pkgB = writeToolPackage(pkgDirB, '@test/pkg-rename-b', ['old_keep']);
      const packages = [pkgA, pkgB];
      const r1 = await hostRound({ runtime, packages, hostTools: ['old_hidden', 'old_keep', 'common'] });
      check('⑪.39 夹具：真包扫描把两个旧名归到各自包（旧名收起/常驻各一个）',
        r1.loaded.tools?.old_hidden === '@test/pkg-rename-a' && r1.loaded.tools?.old_keep === '@test/pkg-rename-b'
          && r1.sel.hiddenTools.has('old_hidden') && !r1.sel.hiddenTools.has('old_keep'),
        'tools=' + JSON.stringify(r1.loaded.tools) + ' hidden=' + JSON.stringify([...r1.sel.hiddenTools]));
      check('⑪.40 改名前置：第一轮不写配置、无待定',
        host.stats.edits === 0 && r1.sel.pendingHiddenTools.length === 0 && host.config.hiddenTools.includes('old_hidden'),
        'edits=' + host.stats.edits + ' pending=' + JSON.stringify(r1.sel.pendingHiddenTools));

      // 两个包各 1 出 1 进 ⇒ 真 loadOwnership 推断出改名：new_hidden→old_hidden（继承隐藏）、new_keep→old_keep（继承常驻）。
      writeToolPackage(pkgDirA, '@test/pkg-rename-a', ['new_hidden']);
      writeToolPackage(pkgDirB, '@test/pkg-rename-b', ['new_keep']);
      const r2 = await hostRound({ runtime, packages, hostTools: ['new_hidden', 'new_keep', 'common'], force: true });
      check('⑪.41 真 loadOwnership 推断出改名映射（new_hidden→old_hidden / new_keep→old_keep）',
        r2.loaded.renamedTools?.new_hidden === 'old_hidden' && r2.loaded.renamedTools?.new_keep === 'old_keep',
        'renamed=' + JSON.stringify(r2.loaded.renamedTools));
      check('⑪.42 改名继承隐藏：旧名收起 ⇒ 新名 new_hidden 被收起且是待定',
        r2.sel.hiddenTools.has('new_hidden') && r2.sel.pendingHiddenTools.includes('new_hidden'),
        'hidden=' + JSON.stringify([...r2.sel.hiddenTools]) + ' pending=' + JSON.stringify(r2.sel.pendingHiddenTools));
      check('⑪.43 改名继承常驻：旧名常驻 ⇒ 新名 new_keep 仍常驻（不是待定）',
        !r2.sel.hiddenTools.has('new_keep') && !r2.sel.pendingHiddenTools.includes('new_keep')
          && r2.sel.settledToolNames.includes('new_keep'),
        'hidden=' + JSON.stringify([...r2.sel.hiddenTools]) + ' settled=' + JSON.stringify(r2.sel.settledToolNames));
      check('⑪.44 改名继承隐藏经自动补记写回：hiddenTools 保留旧名并追加 new_hidden（不删用户已有）',
        host.stats.edits === 1
          && JSON.stringify([...host.config.hiddenTools].sort()) === JSON.stringify(['new_hidden', 'old_hidden']),
        'edits=' + host.stats.edits + ' hidden=' + JSON.stringify(host.config.hiddenTools));
      const rescannedRename = rescanAndRead({ dir, packages, hostTools: ['new_hidden', 'new_keep', 'common', 'rename_probe'] });
      check('⑪.45 写回确认后真实 loadOwnership 强制重扫返回值：new_hidden 在 settledToolNames、不在 pendingHiddenToolNames',
        rescannedRename.cacheHit === false
          && Array.isArray(rescannedRename.settledToolNames) && rescannedRename.settledToolNames.includes('new_hidden')
          && Array.isArray(rescannedRename.pendingHiddenToolNames) && !rescannedRename.pendingHiddenToolNames.includes('new_hidden'),
        'returned settled=' + JSON.stringify(rescannedRename.settledToolNames)
          + ' pending=' + JSON.stringify(rescannedRename.pendingHiddenToolNames));

      // 连续第二轮：这轮已没有改名映射可比（新旧同名）—— 继承结果靠「已写入 hiddenTools + 已定档」保持。
      const r3 = await hostRound({ runtime, packages, hostTools: ['new_hidden', 'new_keep', 'common'], force: true });
      check('⑪.46 改名继承隐藏跨轮保持：第二轮（改名映射已消失）new_hidden 仍收起',
        r3.sel.hiddenTools.has('new_hidden') && !r3.sel.hiddenTools.has('new_keep'),
        'hidden=' + JSON.stringify([...r3.sel.hiddenTools]) + ' renamed=' + JSON.stringify(r3.loaded.renamedTools));
      check('⑪.47 改名继承跨轮不重复写、new_keep 仍常驻',
        host.stats.edits === 1 && r3.sel.pendingHiddenTools.length === 0
          && !r3.sel.hiddenTools.has('new_keep'),
        'edits=' + host.stats.edits + ' pending=' + JSON.stringify(r3.sel.pendingHiddenTools));

      // 重启：清槽位 + 真 loadOwnership(force=true 且 hostTools 变化触发重扫)；断言返回值与真实判定。
      setRuntimeOwnership(null);
      //   hostTools 变化用**以前见过的旧名 old_hidden**（它已在 hiddenTools 里）：触发真实重扫，又不引入全新工具。
      const r4 = await hostRound({ runtime, packages, hostTools: ['new_hidden', 'new_keep', 'common', 'old_hidden'], force: true });
      check('⑪.48 重启后强制重扫：返回值 settled 含 new_hidden、pending 空；新名仍收起、new_keep 常驻、不重复写',
        r4.loaded.cacheHit === false
          && Array.isArray(r4.loaded.settledToolNames) && r4.loaded.settledToolNames.includes('new_hidden')
          && Array.isArray(r4.loaded.pendingHiddenToolNames) && r4.loaded.pendingHiddenToolNames.length === 0
          && r4.sel.hiddenTools.has('new_hidden') && !r4.sel.hiddenTools.has('new_keep')
          && r4.sel.pendingHiddenTools.length === 0 && host.stats.edits === 1,
        'cacheHit=' + r4.loaded.cacheHit + ' returned settled=' + JSON.stringify(r4.loaded.settledToolNames)
          + ' pending=' + JSON.stringify(r4.loaded.pendingHiddenToolNames)
          + ' hidden=' + JSON.stringify([...r4.sel.hiddenTools]) + ' edits=' + host.stats.edits);

      // 用户把继承隐藏的新名改回常驻 ⇒ 不被自动加回。
      host.setHidden(['old_hidden']);
      const r5 = await hostRound({ runtime, packages, hostTools: ['new_hidden', 'new_keep', 'common', 'old_hidden'], force: true });
      check('⑪.49 用户把改名继承隐藏的 new_hidden 改回常驻并保存 ⇒ 保持常驻、不被自动重加',
        !r5.sel.hiddenTools.has('new_hidden') && r5.sel.pendingHiddenTools.length === 0
          && host.stats.edits === 1,
        'hidden=' + JSON.stringify([...r5.sel.hiddenTools]) + ' pending=' + JSON.stringify(r5.sel.pendingHiddenTools)
          + ' edits=' + host.stats.edits);
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑪-G 无法判断（ambiguous）⇒ 不猜改名，按新工具默认值处理 ── */
  {
    const ambRt = runtimeOf(
      { amb_a: 'pkg_new', amb_b: 'pkg_new', old_known: 'pkg_old' },
      { ambiguous: ['amb_a', 'amb_b'], previous: ['old_known'] },
    );
    const ambHidden = hiddenOf(
      { hiddenTools: [], defaultNewToolResident: false },
      { toolNames: ['amb_a', 'amb_b', 'old_known'], runtime: ambRt },
    );
    check('⑪.50 无法判断是否改名（ambiguous）+ 默认收起 ⇒ 不猜，按新工具默认收起并待定',
      ambHidden.hidden.includes('amb_a') && ambHidden.hidden.includes('amb_b')
        && !ambHidden.hidden.includes('old_known')
        && Array.isArray(resolveResidentSelection({ hiddenTools: [], defaultNewToolResident: false }, { toolNames: ['amb_a', 'amb_b', 'old_known'], runtime: ambRt }).pendingHiddenTools)
        && resolveResidentSelection({ hiddenTools: [], defaultNewToolResident: false }, { toolNames: ['amb_a', 'amb_b', 'old_known'], runtime: ambRt }).pendingHiddenTools.length === 2,
      'hidden=' + JSON.stringify(ambHidden.hidden));
    const ambResident = hiddenOf(
      { hiddenTools: [], defaultNewToolResident: true },
      { toolNames: ['amb_a', 'amb_b', 'old_known'], runtime: ambRt },
    );
    check('⑪.51 无法判断是否改名 + 默认常驻 ⇒ 不猜，按新工具默认常驻（不进收起/待定）',
      !ambResident.hidden.includes('amb_a') && !ambResident.hidden.includes('amb_b')
        && resolveResidentSelection({ hiddenTools: [], defaultNewToolResident: true }, { toolNames: ['amb_a', 'amb_b', 'old_known'], runtime: ambRt }).pendingHiddenTools.length === 0,
      'hidden=' + JSON.stringify(ambResident.hidden));
  }

  /* ── ⑫ 自动补记 与 用户设置页保存：同一条串行配置写入，不互相覆盖、用户常驻优先 ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-ledger-shared-writer-'));
    try {
      const allNames = ['keep_hidden', 'fresh_tool', 'user_tool', 'fresh_two', 'user_tool2', 'fresh_three', 'fresh_four'];
      const loaded = loadOwnership({
        dataDir: dir, packages: [], hostTools: allNames, force: false, log: SILENT_LOG,
      });
      setRuntimeOwnership(loaded);
      // ★ t13：真实 registerSettingsRoute + 真实 bridge（onUserConfigWritten / onUserConfigSaved），runtime 就绪后挂上。
      const harness = makeSettingsHarness({ dir, initial: { hiddenTools: ['keep_hidden'], defaultNewToolResident: false } });
      const runtime = makeHarnessRuntime(dir, harness);
      const raw = harness.raw;
      const route = harness.route;
      const hostStats = harness.stats;
      const postSettings = harness.postSettings;
      check('⑫.0 真实 registerSettingsRoute 暴露共享写入入口 runConfigWrite（POST/refresh 回调走真实 bridge）',
        typeof route.runConfigWrite === 'function' && typeof route.handler === 'function'
          && harness.bridge.runtime === runtime && typeof harness.bridge.onUserConfigSaved === 'function',
        'runConfigWrite=' + typeof route.runConfigWrite);
      const setOwnershipState = (settled, pending) => {
        const saved = saveOwnershipDecisionState({
          dataDir: dir, settledToolNames: settled, pendingHiddenToolNames: pending, log: SILENT_LOG,
        });
        if (!saved.ok) throw new Error('seed failed: ' + saved.error);
        const own = getRuntimeOwnership();
        own.settledToolNames = [...settled];
        own.pendingHiddenToolNames = [...pending];
      };

      // 场景 1：自动补记先入队（写 fresh_tool），用户随后保存 hiddenTools（勾回 fresh_tool 常驻 + 自己选 user_tool）。
      setOwnershipState(['keep_hidden'], ['fresh_tool']);
      const autoFirst = flushPendingHiddenTools(runtime);
      const userAfter = postSettings({ hiddenTools: ['keep_hidden', 'user_tool'] });
      const [autoRes, userRes] = await Promise.all([autoFirst, userAfter]);
      check('⑫.1 自动补记经共享写入队列成功追加 fresh_tool（先入队先执行；随后用户保存再写一次）',
        autoRes.ok === true && autoRes.written.includes('fresh_tool') && hostStats.edits === 2,
        'autoRes=' + JSON.stringify(autoRes) + ' edits=' + hostStats.edits);
      check('⑫.1b 用户随后经真实路由 POST 保存成功（与自动补记串行，不并发写坏）',
        userRes.status === 200 && userRes.body?.ok === true && hostStats.edits === 2,
        'status=' + userRes.status + ' body=' + JSON.stringify(userRes.body) + ' edits=' + hostStats.edits);
      check('⑫.2 用户明确保存的常驻选择优先：fresh_tool 被移出 hiddenTools，用户选的 user_tool 保留',
        JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden', 'user_tool']),
        'raw.hiddenTools=' + JSON.stringify(raw.hiddenTools));
      check('⑫.3 用户保存后定档状态同步：fresh_tool/user_tool 已定档、待定清空（不会被下一次自动补记加回）',
        Array.isArray(getRuntimeOwnership().settledToolNames)
          && getRuntimeOwnership().settledToolNames.includes('fresh_tool')
          && getRuntimeOwnership().settledToolNames.includes('user_tool')
          && getRuntimeOwnership().pendingHiddenToolNames.length === 0,
        'slot settled=' + JSON.stringify(getRuntimeOwnership().settledToolNames)
          + ' pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames));
      const again = await flushPendingHiddenTools(runtime);
      check('⑫.4 再跑一次自动补记：没有待定 ⇒ 不写配置、不把 fresh_tool 加回',
        again.ok === true && again.written.length === 0 && hostStats.edits === 2
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden', 'user_tool']),
        'again=' + JSON.stringify(again) + ' edits=' + hostStats.edits + ' hidden=' + JSON.stringify(raw.hiddenTools));

      // 场景 2：用户先经真实路由保存完整隐藏名单（含另一个新勾选的 user_tool2，不含待定 fresh_two）⇒ 待定 fresh_two 归用户常驻，优先。
      setOwnershipState(['keep_hidden', 'fresh_tool', 'user_tool'], ['fresh_two']);
      const userFirst = await postSettings({ hiddenTools: ['keep_hidden', 'user_tool', 'user_tool2'] });
      check('⑫.5 用户先保存成功：hiddenTools 含用户刚选的 user_tool2',
        userFirst.status === 200 && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden', 'user_tool', 'user_tool2']),
        'status=' + userFirst.status + ' hidden=' + JSON.stringify(raw.hiddenTools));
      check('⑫.6 用户保存的完整名单未含待定 fresh_two ⇒ 即定为常驻：fresh_two 定档、待定清空',
        getRuntimeOwnership().settledToolNames.includes('fresh_two')
          && !getRuntimeOwnership().pendingHiddenToolNames.includes('fresh_two'),
        'slot settled=' + JSON.stringify(getRuntimeOwnership().settledToolNames)
          + ' pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames));
      const autoAfterUser = await flushPendingHiddenTools(runtime);
      check('⑫.7 用户保存之后自动补记：fresh_two 不被加回，用户刚保存的其他选择原样保留',
        autoAfterUser.ok === true && autoAfterUser.written.length === 0
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden', 'user_tool', 'user_tool2'])
          && hostStats.edits === 3,
        'auto=' + JSON.stringify(autoAfterUser) + ' hidden=' + JSON.stringify(raw.hiddenTools) + ' edits=' + hostStats.edits);

      // 场景 3（t16 恢复原语义）：只保存开关键（changes 自己不带 hiddenTools）⇒ 只记录 otherSaveEpoch；
      //   userSaveEpoch 不动、待定 fresh_three 保留，随后自动补记以最新 current 为底追加并保留开关键。
      const epochBeforeSwitch = runtime.userSaveEpoch;
      const otherBeforeSwitch = Number.isFinite(runtime.otherSaveEpoch) ? runtime.otherSaveEpoch : 0;
      const editsBeforeSwitch = hostStats.edits;
      setOwnershipState([...getRuntimeOwnership().settledToolNames], ['fresh_three']);
      runtime.autoHiddenWrite.batch = { names: ['fresh_three'], epoch: runtime.userSaveEpoch, determinedAt: new Date().toISOString() };
      const userSwitch = await postSettings({ defaultNewToolResident: true });
      check('⑫.8 用户只保存开关键成功：只记录 otherSaveEpoch+1；userSaveEpoch 不动、在途待定 fresh_three 保留（不当作 hiddenTools 定档）',
        userSwitch.status === 200 && raw.defaultNewToolResident === true
          && runtime.userSaveEpoch === epochBeforeSwitch
          && runtime.otherSaveEpoch === otherBeforeSwitch + 1
          && getRuntimeOwnership().pendingHiddenToolNames.includes('fresh_three')
          && !getRuntimeOwnership().settledToolNames.includes('fresh_three')
          && hostStats.edits === editsBeforeSwitch + 1,
        'status=' + userSwitch.status + ' default=' + raw.defaultNewToolResident + ' epoch=' + runtime.userSaveEpoch
          + ' other=' + runtime.otherSaveEpoch
          + ' pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames)
          + ' settled=' + JSON.stringify(getRuntimeOwnership().settledToolNames));
      check('⑫.8a 只保存开关键后 batch 快照未被清/未被篡改（待定仍在原批次 epoch）',
        runtime.autoHiddenWrite.batch && runtime.autoHiddenWrite.batch.epoch === epochBeforeSwitch
          && Array.isArray(runtime.autoHiddenWrite.batch.names) && runtime.autoHiddenWrite.batch.names.includes('fresh_three'),
        'batch=' + JSON.stringify(runtime.autoHiddenWrite.batch));
      const merged = await flushPendingHiddenTools(runtime);
      check('⑫.9 只保存开关键后自动补记继续：fresh_three 被追加，功能式合并保留用户刚改的开关键与其他 hiddenTools',
        merged.ok === true && merged.written.includes('fresh_three')
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden', 'user_tool', 'user_tool2', 'fresh_three'])
          && raw.defaultNewToolResident === true
          && runtime.userSaveEpoch === epochBeforeSwitch,
        'merged=' + JSON.stringify(merged) + ' hidden=' + JSON.stringify(raw.hiddenTools)
          + ' default=' + raw.defaultNewToolResident + ' epoch=' + runtime.userSaveEpoch);
      check('⑫.10 合并写回后 fresh_three 定档、待定清空；只多写这一次（开关键保存 1 次 + 自动补记 1 次），批次清空',
        getRuntimeOwnership().settledToolNames.includes('fresh_three')
          && getRuntimeOwnership().pendingHiddenToolNames.length === 0
          && hostStats.edits === editsBeforeSwitch + 2 && runtime.autoHiddenWrite.batch === null,
        'slot pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames)
          + ' edits=' + hostStats.edits + ' batch=' + JSON.stringify(runtime.autoHiddenWrite.batch));
      check('⑫.11 自动补记后同步刷新内存配置（运行时看到追加后的 hiddenTools 与保留的开关键）',
        Array.isArray(runtime.config.hiddenTools) && runtime.config.hiddenTools.includes('fresh_three')
          && runtime.config.defaultNewToolResident === true,
        'runtime.config.hiddenTools=' + JSON.stringify(runtime.config.hiddenTools)
          + ' default=' + runtime.config.defaultNewToolResident);

      // 场景 4：不经路由的宿主表单保存（只改开关键 vs 改了 hiddenTools）——由配置变更检测按同一口径定档。
      setOwnershipState([...getRuntimeOwnership().settledToolNames], ['fresh_gate']);
      runtime.config = { ...runtime.config, hiddenTools: [...raw.hiddenTools] };
      reconcilePendingWithLiveHidden(runtime, {
        live: true, hidden: [...raw.hiddenTools], defaultNewToolResident: true,
      });
      check('⑫.12 只改了别的键（hiddenTools 没变）⇒ 待定 fresh_gate 保留，仍会被自动补记',
        getRuntimeOwnership().pendingHiddenToolNames.includes('fresh_gate'),
        'slot pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames));
      reconcilePendingWithLiveHidden(runtime, {
        live: true, hidden: ['keep_hidden'], defaultNewToolResident: true,
      });
      check('⑫.13 宿主表单保存了新的 hiddenTools（不含待定 fresh_gate）⇒ 即定为用户常驻：移出待定、进入已定档',
        !getRuntimeOwnership().pendingHiddenToolNames.includes('fresh_gate')
          && getRuntimeOwnership().settledToolNames.includes('fresh_gate'),
        'slot pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames)
          + ' settled=' + JSON.stringify(getRuntimeOwnership().settledToolNames));
      const afterGate = await flushPendingHiddenTools(runtime);
      check('⑫.14 用户表单保存后自动补记不再把 fresh_gate 加回',
        afterGate.ok === true && afterGate.written.length === 0 && !raw.hiddenTools.includes('fresh_gate'),
        'auto=' + JSON.stringify(afterGate) + ' hidden=' + JSON.stringify(raw.hiddenTools));
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑬-A t16：确定性保存信号 —— 只有用户显式保存 hiddenTools 才推进 userSaveEpoch/pending；页面刷新不算 ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-t16-epoch-save-signals-'));
    try {
      const harness = makeSettingsHarness({
        dir, delayMs: 5, initial: { hiddenTools: ['keep_hidden'], defaultNewToolResident: false },
      });
      const runtime = makeHarnessRuntime(dir, harness);
      const raw = harness.raw;
      const names = ['keep_hidden', 'fresh_same', 'fresh_same2', 'fresh_page', 'fresh_same3', 'user_pick', 'fresh_other', 'fresh_new'];
      const loaded = loadOwnership({ dataDir: dir, packages: [], hostTools: names, force: false, log: SILENT_LOG });
      setRuntimeOwnership(loaded);
      const seed = (settled, pending) => {
        saveOwnershipDecisionState({ dataDir: dir, settledToolNames: settled, pendingHiddenToolNames: pending, log: SILENT_LOG });
        loaded.settledToolNames = [...settled];
        loaded.pendingHiddenToolNames = [...pending];
      };
      // 待定 fresh_same 产生于 epoch E；用户随后经路由 POST 保存的 hiddenTools 与定档时的基线**同名集**（['keep_hidden']）。
      seed(['keep_hidden'], ['fresh_same']);
      runtime.autoHiddenWrite.batch = { names: ['fresh_same'], epoch: runtime.userSaveEpoch, determinedAt: new Date().toISOString() };
      const epoch0 = runtime.userSaveEpoch;
      const sameRes = await harness.postSettings({ hiddenTools: ['keep_hidden'] });
      check('⑬-A.1 用户显式保存 hiddenTools（changes 带 hiddenTools）：真实路由 POST 成功、userSaveEpoch +1（即便与 base 同名集，也不靠名单差异推断）',
        sameRes.status === 200 && sameRes.body?.ok === true && runtime.userSaveEpoch === epoch0 + 1
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden']),
        'status=' + sameRes.status + ' body=' + JSON.stringify(sameRes.body) + ' epoch=' + runtime.userSaveEpoch
          + ' hidden=' + JSON.stringify(raw.hiddenTools));
      check('⑬-A.2 同名集保存后：待定 fresh_same 让位（清除待定、按用户名单定档为常驻）；配置里没有被追加，也没有多余写入',
        !getRuntimeOwnership().pendingHiddenToolNames.includes('fresh_same')
          && getRuntimeOwnership().settledToolNames.includes('fresh_same')
          && harness.stats.edits === 1 && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden']),
        'slot settled=' + JSON.stringify(getRuntimeOwnership().settledToolNames)
          + ' pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames)
          + ' edits=' + harness.stats.edits + ' hidden=' + JSON.stringify(raw.hiddenTools));
      const afterSame = await flushPendingHiddenTools(runtime);
      check('⑬-A.2b 同名集保存后再跑自动补记：不追加 fresh_same、不写配置',
        afterSame.ok === true && afterSame.written.length === 0 && harness.stats.edits === 1
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden']),
        'auto=' + JSON.stringify(afterSame) + ' edits=' + harness.stats.edits + ' hidden=' + JSON.stringify(raw.hiddenTools));

      // ★ 直接检验 flush 的 attempt.startEpoch 保护（不依赖路由回调提前清待定）：宿主表单已推进纪元、状态清理尚未发生，
      //   最新 current.hiddenTools 仍与基线同名集 ⇒ 整批取消（cancelled，不是 written）、连 edit 都不调用。
      const epochBeforeGuard = runtime.userSaveEpoch;
      seed(['keep_hidden', 'fresh_same'], ['fresh_same2']);
      runtime.autoHiddenWrite.batch = { names: ['fresh_same2'], epoch: epochBeforeGuard, determinedAt: new Date().toISOString() };
      runtime.userSaveEpoch = epochBeforeGuard + 1; // 模拟保存信号已把纪元 +1，但待定状态尚未来得及清
      // ★ t16：用计数包装钉住「进入 runConfigWrite 之前」就固化并让位 —— 写队列入口都不应被调用（更不调用 edit）。
      const guardBaseWriter = runtime.settingsRoute;
      let guardWriterCalls = 0;
      runtime.settingsRoute = {
        runConfigWrite: (task) => { guardWriterCalls += 1; return guardBaseWriter.runConfigWrite(task); },
        runConfigWriteProbeOnly: true,
      };
      const guarded = await flushPendingHiddenTools(runtime);
      runtime.settingsRoute = guardBaseWriter;
      check('⑬-A.3 ★ 确定性保护：进入尝试前（进入 runConfigWrite 之前）userSaveEpoch 已不等于批次纪元 ⇒ 整批 cancelled、不追加、不调用写队列/editor.edit（同名集也取消）',
        guarded.ok === true && guarded.written.length === 0
          && Array.isArray(guarded.cancelled) && guarded.cancelled.includes('fresh_same2')
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden'])
          && harness.stats.edits === 1 && guardWriterCalls === 0
          && !getRuntimeOwnership().pendingHiddenToolNames.includes('fresh_same2')
          && getRuntimeOwnership().settledToolNames.includes('fresh_same2')
          && runtime.autoHiddenWrite.batch === null,
        'guarded=' + JSON.stringify(guarded) + ' hidden=' + JSON.stringify(raw.hiddenTools)
          + ' edits=' + harness.stats.edits + ' writerCalls=' + guardWriterCalls
          + ' pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames)
          + ' settled=' + JSON.stringify(getRuntimeOwnership().settledToolNames));

      // ── ⑬-A.4（t16 改写）页面打开/后台刷新不得改变 epoch/pending；P1 探针：pending 保留、随后 flush 写入 fresh_page ──
      const epochBeforePageRefresh = runtime.userSaveEpoch;
      const editsBeforePageRefresh = harness.stats.edits;
      seed([...getRuntimeOwnership().settledToolNames], ['fresh_page']);
      runtime.autoHiddenWrite.batch = { names: ['fresh_page'], epoch: runtime.userSaveEpoch, determinedAt: new Date().toISOString() };
      const refreshRes = await harness.getRefresh(); // GET ?refresh=1（无 afterSave 旗标）：页面首屏之后/后台刷新
      const refreshNoMarker = await harness.request('GET', '/dsh-tool-visibility/settings?refresh=1&afterSave=');
      const refreshWrongMarker = await harness.request('GET', '/dsh-tool-visibility/settings?refresh=1&afterSave=defaultNewToolResident');
      const capturedUrls = [];
      const captureFetch = async (url) => { capturedUrls.push(String(url)); return { status: 200, json: async () => ({ ok: false }) }; };
      await refreshSettingsSnapshot({}, { fetch: captureFetch }); // 直接刷新快照（非保存路径）：不带 afterSave
      await fetchLiveOwnership({ refresh: true, fetch: captureFetch }); // loadLiveRows 的首屏/后台刷新：?refresh=1 无 afterSave
      check('⑬-A.4 ★ 页面打开/后台刷新（GET ?refresh=1 / 空或错误 afterSave / refreshSettingsSnapshot / fetchLiveOwnership）均不触发保存信号：epoch 不变、pending fresh_page 保留、无编辑',
        refreshRes.status === 200 && refreshNoMarker.status === 200 && refreshWrongMarker.status === 200
          && runtime.userSaveEpoch === epochBeforePageRefresh
          && getRuntimeOwnership().pendingHiddenToolNames.includes('fresh_page')
          && !getRuntimeOwnership().settledToolNames.includes('fresh_page')
          && harness.stats.edits === editsBeforePageRefresh
          && capturedUrls.length === 2
          && capturedUrls[0].includes('refresh=1') && !capturedUrls[0].includes('afterSave')
          && capturedUrls[1].includes('refresh=1') && !capturedUrls[1].includes('afterSave'),
        'epoch=' + runtime.userSaveEpoch + ' before=' + epochBeforePageRefresh
          + ' pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames)
          + ' edits=' + harness.stats.edits + ' urls=' + JSON.stringify(capturedUrls));
      // P1 探针：页面刷新之后 pending 仍在 ⇒ 随后 flush 应把它写进 hiddenTools（保留 keep_hidden）。
      const p1Flush = await flushPendingHiddenTools(runtime);
      check('⑬-A.4b P1 探针：页面刷新不消耗 pending，随后自动补记 flush 成功写入 fresh_page（hiddenTools 追加、不写其他键）',
        p1Flush.ok === true && p1Flush.written.includes('fresh_page')
          && JSON.stringify([...raw.hiddenTools].sort()) === JSON.stringify(['fresh_page', 'keep_hidden'])
          && harness.stats.edits === editsBeforePageRefresh + 1
          && getRuntimeOwnership().settledToolNames.includes('fresh_page')
          && getRuntimeOwnership().pendingHiddenToolNames.length === 0
          && runtime.userSaveEpoch === epochBeforePageRefresh,
        'flush=' + JSON.stringify(p1Flush) + ' hidden=' + JSON.stringify(raw.hiddenTools)
          + ' edits=' + harness.stats.edits + ' epoch=' + runtime.userSaveEpoch);

      // ── ⑬-A.5 仅 saveViaHostForm 成功写入 hiddenTools 后的刷新才带 afterSave=hiddenTools 并推进 epoch ──
      const epochBeforeHostSave = runtime.userSaveEpoch;
      const editsBeforeHostSave = harness.stats.edits;
      seed([...getRuntimeOwnership().settledToolNames], ['fresh_same3']);
      runtime.autoHiddenWrite.batch = { names: ['fresh_same3'], epoch: runtime.userSaveEpoch, determinedAt: new Date().toISOString() };
      const formCtxA = makeFormCtx(harness);
      const routeFetchA = makeRouteFetch(harness);
      const savedHiddenUrls = [];
      const recordingFetchA = async (url, init) => { savedHiddenUrls.push(String(url)); return routeFetchA(url, init); };
      const hostSaveHidden = await saveViaHostForm(formCtxA, { hiddenTools: ['keep_hidden', 'user_pick'] }, {
        fetch: recordingFetchA, hostLine: 'registry',
      });
      check('⑬-A.5 saveViaHostForm 成功写入 hiddenTools 后：刷新 URL 带 refresh=1&afterSave=hiddenTools；路由据此推进 userSaveEpoch+1、按用户新名单定档（fresh_same3 让位、user_pick 定档）、不追加',
        hostSaveHidden.ok === true && hostSaveHidden.channel === 'config-form'
          && savedHiddenUrls.length === 1 && savedHiddenUrls[0].includes('refresh=1') && savedHiddenUrls[0].includes('afterSave=hiddenTools')
          && runtime.userSaveEpoch === epochBeforeHostSave + 1
          && !getRuntimeOwnership().pendingHiddenToolNames.includes('fresh_same3')
          && getRuntimeOwnership().settledToolNames.includes('fresh_same3')
          && getRuntimeOwnership().settledToolNames.includes('user_pick')
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden', 'user_pick'])
          && harness.stats.edits === editsBeforeHostSave,
        'result=' + JSON.stringify(hostSaveHidden) + ' urls=' + JSON.stringify(savedHiddenUrls)
          + ' epoch=' + runtime.userSaveEpoch + ' before=' + epochBeforeHostSave
          + ' pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames)
          + ' hidden=' + JSON.stringify(raw.hiddenTools));
      const afterHostSame = await flushPendingHiddenTools(runtime);
      check('⑬-A.5b 保存 hiddenTools 后再跑自动补记：pending 已清空，不再追加 fresh_same3',
        afterHostSame.ok === true && afterHostSame.written.length === 0
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden', 'user_pick']),
        'auto=' + JSON.stringify(afterHostSame) + ' hidden=' + JSON.stringify(raw.hiddenTools));

      // ── ⑬-A.6 saveViaHostForm 只写其他键（开关键）：不发送 afterSave 旗标、不推进 userSaveEpoch、pending fresh_other 保留；
      //     随后 flush 功能式合并写入 fresh_other，并保留用户刚改的开关键与 hiddenTools ──
      const epochBeforeHostOther = runtime.userSaveEpoch;
      const otherBeforeHostOther = Number.isFinite(runtime.otherSaveEpoch) ? runtime.otherSaveEpoch : 0;
      const editsBeforeHostOther = harness.stats.edits;
      seed([...getRuntimeOwnership().settledToolNames], ['fresh_other']);
      runtime.autoHiddenWrite.batch = { names: ['fresh_other'], epoch: runtime.userSaveEpoch, determinedAt: new Date().toISOString() };
      const formCtxB = makeFormCtx(harness);
      const otherSaveUrls = [];
      const recordingFetchB = async (url, init) => { otherSaveUrls.push(String(url)); return routeFetchA(url, init); };
      const hostSaveSwitch = await saveViaHostForm(formCtxB, { defaultNewToolResident: true }, {
        fetch: recordingFetchB, hostLine: 'registry',
      });
      check('⑬-A.6 saveViaHostForm 只保存开关键：刷新 URL 不带 afterSave、userSaveEpoch 不动、pending fresh_other 保留、批次快照未被清',
        hostSaveSwitch.ok === true && raw.defaultNewToolResident === true
          && otherSaveUrls.length === 1 && otherSaveUrls[0].includes('refresh=1') && !otherSaveUrls[0].includes('afterSave')
          && runtime.userSaveEpoch === epochBeforeHostOther
          && runtime.otherSaveEpoch === otherBeforeHostOther
          && getRuntimeOwnership().pendingHiddenToolNames.includes('fresh_other')
          && !getRuntimeOwnership().settledToolNames.includes('fresh_other')
          && harness.stats.edits === editsBeforeHostOther
          && runtime.autoHiddenWrite.batch && runtime.autoHiddenWrite.batch.epoch === epochBeforeHostOther,
        'result=' + JSON.stringify(hostSaveSwitch) + ' urls=' + JSON.stringify(otherSaveUrls)
          + ' epoch=' + runtime.userSaveEpoch + ' before=' + epochBeforeHostOther
          + ' pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames)
          + ' batch=' + JSON.stringify(runtime.autoHiddenWrite.batch));
      const mergedAfterOther = await flushPendingHiddenTools(runtime);
      check('⑬-A.6b 只保存开关键后自动补记继续：fresh_other 追加进 hiddenTools，功能式合并保留用户刚改的 defaultNewToolResident=true 与用户名单',
        mergedAfterOther.ok === true && mergedAfterOther.written.includes('fresh_other')
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden', 'user_pick', 'fresh_other'])
          && raw.defaultNewToolResident === true
          && runtime.userSaveEpoch === epochBeforeHostOther
          && harness.stats.edits === editsBeforeHostOther + 1,
        'merged=' + JSON.stringify(mergedAfterOther) + ' hidden=' + JSON.stringify(raw.hiddenTools)
          + ' default=' + raw.defaultNewToolResident + ' epoch=' + runtime.userSaveEpoch);

      // ── ⑬-A.7（t16 第 5 条）用户完整保存之后到达的新待定拥有自己的批次纪元，不受旧批次让位影响 ──
      const epochBeforeNewBatch = runtime.userSaveEpoch; // 已因 hiddenTools 保存推进过
      // 模拟旧批次快照仍残留（例如它属于已被用户保存让位/清理的旧待定 fresh_same3，纪元是旧 epochBeforeHostSave）。
      //   新待定 fresh_new 到来时 applyOwnershipDecisions 必须发现 pending 集合变化并刷新批次纪元；若沿用旧批次会被误让位。
      runtime.autoHiddenWrite.batch = { names: ['fresh_same3'], epoch: epochBeforeHostSave, determinedAt: new Date().toISOString() };
      applyOwnershipDecisions(runtime, {
        settledToolNames: [...getRuntimeOwnership().settledToolNames],
        pendingHiddenTools: ['fresh_new'],
        configuredHiddenTools: [...raw.hiddenTools],
      });
      const newBatchSnapshot = runtime.autoHiddenWrite.batch ? { ...runtime.autoHiddenWrite.batch, names: [...runtime.autoHiddenWrite.batch.names] } : null;
      const newInflight = runtime.autoHiddenWrite.inFlight;
      const newBatchResult = newInflight ? await newInflight : null;
      check('⑬-A.7 新判定批次自带 epoch 快照：用户完整保存之后产生的待定 fresh_new 不被旧批次让位吞掉，自动补记写入且保留用户名单/开关键',
        newBatchSnapshot && newBatchSnapshot.epoch === epochBeforeNewBatch
          && newBatchSnapshot.names.includes('fresh_new')
          && newBatchResult && newBatchResult.ok === true && newBatchResult.written.includes('fresh_new')
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden', 'user_pick', 'fresh_other', 'fresh_new'])
          && raw.defaultNewToolResident === true
          && getRuntimeOwnership().settledToolNames.includes('fresh_new')
          && getRuntimeOwnership().pendingHiddenToolNames.length === 0
          && runtime.autoHiddenWrite.batch === null,
        'batchAtDecision=' + JSON.stringify(newBatchSnapshot) + ' result=' + JSON.stringify(newBatchResult)
          + ' hidden=' + JSON.stringify(raw.hiddenTools) + ' default=' + raw.defaultNewToolResident
          + ' settled=' + JSON.stringify(getRuntimeOwnership().settledToolNames));
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑬-B t13：onUserConfigWritten 在 runtime 未就绪时暂存、就绪后重放；handleUserConfigSaved(null) 也能定档 ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-t13-bridge-early-save-'));
    try {
      const loaded = loadOwnership({
        dataDir: dir, packages: [], hostTools: ['keep_hidden', 'user_early', 'fresh_early', 'fresh_null'], force: false, log: SILENT_LOG,
      });
      setRuntimeOwnership(loaded);
      const seedSlot = (settled, pending) => {
        saveOwnershipDecisionState({ dataDir: dir, settledToolNames: settled, pendingHiddenToolNames: pending, log: SILENT_LOG });
        loaded.settledToolNames = [...settled];
        loaded.pendingHiddenToolNames = [...pending];
      };
      seedSlot(['keep_hidden'], ['fresh_early']);
      const bridge = createSettingsRuntimeBridge();
      const earlyInfo = { changes: { hiddenTools: ['keep_hidden', 'user_early'] }, value: { hiddenTools: ['keep_hidden', 'user_early'] } };
      bridge.onUserConfigWritten(earlyInfo); // runtime 尚未就绪
      check('⑬-B.1 runtime 未就绪时 onUserConfigWritten 只暂存、不改定档状态（pendingCount=1，待定仍在）',
        bridge.pendingCount() === 1 && bridge.runtime === null
          && getRuntimeOwnership().pendingHiddenToolNames.includes('fresh_early')
          && !getRuntimeOwnership().settledToolNames.includes('user_early'),
        'pendingCount=' + bridge.pendingCount() + ' pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames));
      const earlyRuntime = { dataDir: dir, log: SILENT_LOG, userSaveEpoch: 0, otherSaveEpoch: 0, autoHiddenWrite: { inFlight: null, batch: { names: ['fresh_early'], epoch: 0 } } };
      bridge.setRuntime(earlyRuntime); // 重放
      check('⑬-B.2 runtime 赋值后立即重放：epoch +1、用户保存的 user_early 已定档、待定 fresh_early 让位并定档（进程槽位与落盘都更新）',
        bridge.pendingCount() === 0 && earlyRuntime.userSaveEpoch === 1
          && getRuntimeOwnership().settledToolNames.includes('user_early')
          && getRuntimeOwnership().settledToolNames.includes('fresh_early')
          && getRuntimeOwnership().pendingHiddenToolNames.length === 0
          && JSON.stringify(readDiskPayload(dir).settledToolNames) === JSON.stringify(getRuntimeOwnership().settledToolNames)
          && readDiskPayload(dir).pendingHiddenToolNames.length === 0,
        'pendingCount=' + bridge.pendingCount() + ' epoch=' + earlyRuntime.userSaveEpoch
          + ' slot settled=' + JSON.stringify(getRuntimeOwnership().settledToolNames)
          + ' disk settled=' + JSON.stringify(readDiskPayload(dir).settledToolNames));
      // handleUserConfigSaved 对 null runtime 也不依赖 runtime 参数：仍更新归属槽位并按槽位 cacheFile 落盘。
      seedSlot([...getRuntimeOwnership().settledToolNames], ['fresh_null']);
      const nullResult = handleUserConfigSaved(null, { changes: { hiddenTools: ['keep_hidden', 'user_early'] }, value: { hiddenTools: ['keep_hidden', 'user_early'] } });
      check('⑬-B.3 handleUserConfigSaved(null, info) 不抛错：仍把待定 fresh_null 按用户名单定档为常驻并落盘（不依赖 runtime 参数）',
        nullResult && nullResult.pendingHiddenToolNames.length === 0
          && getRuntimeOwnership().settledToolNames.includes('fresh_null')
          && getRuntimeOwnership().pendingHiddenToolNames.length === 0
          && readDiskPayload(dir).settledToolNames.includes('fresh_null')
          && readDiskPayload(dir).pendingHiddenToolNames.length === 0,
        'result=' + JSON.stringify(nullResult) + ' slot=' + JSON.stringify(getRuntimeOwnership().settledToolNames));
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑬-C t13：只在字段真的缺失时迁移；显式空数组是真实空集；锁定工具不进 pending/settled 输出 ── */
  {
    const baseHistory = { tools: {}, hostPackageTools: {}, hostToolNames: ['A', 'B'], previousToolNames: ['A', 'B'], knownToolNames: ['A', 'B'] };
    const cfgDefaultHidden = { hiddenTools: [], defaultNewToolResident: false };
    const oldPayload = { ...baseHistory };
    const migrated = resolveResidentSelection(cfgDefaultHidden, { toolNames: ['A', 'B', 'C'], runtime: oldPayload });
    check('⑬-C.1 旧载荷（settled/pending 两字段都真的缺失 + 观测历史非空）⇒ 迁移一次：A/B 视为已定档老工具，只有新 C 被收起并待定',
      migrated.settledToolNames.includes('A') && migrated.settledToolNames.includes('B')
        && !migrated.pendingHiddenTools.includes('A') && !migrated.pendingHiddenTools.includes('B')
        && JSON.stringify(migrated.pendingHiddenTools) === JSON.stringify(['C'])
        && migrated.hiddenTools.has('C') && !migrated.hiddenTools.has('A'),
      'settled=' + JSON.stringify(migrated.settledToolNames) + ' pending=' + JSON.stringify(migrated.pendingHiddenTools)
        + ' hidden=' + JSON.stringify([...migrated.hiddenTools]));
    const explicitEmpty = {
      ...baseHistory, decisionStateVersion: DECISION_STATE_VERSION, settledToolNames: [], pendingHiddenToolNames: [],
    };
    const realEmpty = resolveResidentSelection(cfgDefaultHidden, { toolNames: ['A', 'B', 'C'], runtime: explicitEmpty });
    check('⑬-C.2 显式空数组是真实空集：settledToolNames=[] 不再用 known 兜底 ⇒ A/B 未被定档、按新工具默认值重新判定（A、B、C 都进待定）',
      JSON.stringify(realEmpty.pendingHiddenTools) === JSON.stringify(['A', 'B', 'C'])
        && JSON.stringify(realEmpty.settledToolNames) === JSON.stringify([]),
      'settled=' + JSON.stringify(realEmpty.settledToolNames) + ' pending=' + JSON.stringify(realEmpty.pendingHiddenTools));
    const settledOnlyEmpty = {
      ...baseHistory, decisionStateVersion: DECISION_STATE_VERSION, settledToolNames: [], pendingHiddenToolNames: ['C'],
    };
    const withPendingEmptySettled = resolveResidentSelection(cfgDefaultHidden, { toolNames: ['A', 'B', 'C'], runtime: settledOnlyEmpty });
    check('⑬-C.3 settled 显式为 [] 而 pending 存在（新字段存在）⇒ 同样不走旧口径迁移：A/B 进待定，C 保持旧待定',
      withPendingEmptySettled.pendingHiddenTools.includes('A') && withPendingEmptySettled.pendingHiddenTools.includes('B')
        && withPendingEmptySettled.pendingHiddenTools.includes('C') && withPendingEmptySettled.settledToolNames.length === 0,
      'settled=' + JSON.stringify(withPendingEmptySettled.settledToolNames) + ' pending=' + JSON.stringify(withPendingEmptySettled.pendingHiddenTools));
    const lockedPayload = {
      ...baseHistory, decisionStateVersion: DECISION_STATE_VERSION,
      settledToolNames: ['A', 'B', 'ask_user_question', 'tool_visibility_list'],
      pendingHiddenToolNames: ['C', 'ask_user_question', 'tool_visibility_list'],
    };
    const lockedOut = resolveResidentSelection(cfgDefaultHidden, {
      toolNames: ['A', 'B', 'C', 'ask_user_question', 'tool_visibility_list'], runtime: lockedPayload,
    });
    check('⑬-C.4 锁定工具即使混进 settled/pending 载荷也被过滤：pendingHiddenTools 只含 C；settledToolNames 不含任何 locked 名',
      JSON.stringify(lockedOut.pendingHiddenTools) === JSON.stringify(['C'])
        && !lockedOut.settledToolNames.includes('ask_user_question') && !lockedOut.settledToolNames.includes('tool_visibility_list')
        && lockedOut.settledToolNames.includes('A') && lockedOut.settledToolNames.includes('B')
        && !lockedOut.hiddenTools.has('ask_user_question'),
      'pending=' + JSON.stringify(lockedOut.pendingHiddenTools) + ' settled=' + JSON.stringify(lockedOut.settledToolNames)
        + ' hidden=' + JSON.stringify([...lockedOut.hiddenTools]));
    // commit 边界同样过滤：applyOwnershipDecisions 收到的清单里混入锁定名，落盘/槽位/自动补记都不应包含它们。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-t13-locked-filter-'));
    try {
      const harness = makeSettingsHarness({ dir, delayMs: 5, initial: { hiddenTools: [], defaultNewToolResident: false } });
      const runtime = makeHarnessRuntime(dir, harness);
      loadOwnership({ dataDir: dir, packages: [], hostTools: ['A', 'B', 'C'], force: false, log: SILENT_LOG });
      // 用刚加载的槽位（setRuntimeOwnership 未调用时仍为旧值）：显式设置。
      const loaded = loadOwnership({ dataDir: dir, packages: [], hostTools: ['A', 'B', 'C'], force: false, log: SILENT_LOG });
      setRuntimeOwnership(loaded);
      applyOwnershipDecisions(runtime, {
        settledToolNames: ['A', 'B', 'tool_visibility_list', 'C'],
        pendingHiddenTools: ['C', 'ask_user_question', 'tool_visibility_list'],
        configuredHiddenTools: [],
      });
      if (runtime.autoHiddenWrite.inFlight) await runtime.autoHiddenWrite.inFlight;
      const slot = getRuntimeOwnership();
      check('⑬-C.5 commit 边界过滤锁定工具：槽位 settled/pending 与 hiddenTools 均不含 tool_visibility_list/ask_user_question（settledToolNames 输出不含任何 locked 名）',
        JSON.stringify(slot.settledToolNames) === JSON.stringify(['A', 'B', 'C'])
          && slot.pendingHiddenToolNames.length === 0
          && JSON.stringify(harness.raw.hiddenTools) === JSON.stringify(['C']),
        'slot settled=' + JSON.stringify(slot.settledToolNames) + ' pending=' + JSON.stringify(slot.pendingHiddenToolNames)
          + ' hidden=' + JSON.stringify(harness.raw.hiddenTools));
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑬-D t13：经**真实 applyRestrict** 驱动（最小 agent 桩 + 真实 runtime + 真实 settingsRoute/host editor + 真实 bridge） ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-t13-real-restrict-success-'));
    try {
      const harness = makeSettingsHarness({
        dir, delayMs: 8, initial: { hiddenTools: ['keep_hidden'], defaultNewToolResident: false },
      });
      const runtime = makeHarnessRuntime(dir, harness);
      const raw = harness.raw;
      const baseNames = ['keep_hidden', 'A', 'B'];
      const loaded0 = loadOwnership({ dataDir: dir, packages: [LEDGER_PKG], hostTools: baseNames, force: false, log: SILENT_LOG });
      setRuntimeOwnership(loaded0);
      const stub = makeAgentStub('verify-t13-real-agent', baseNames);
      const oldSig = runtime.configSig;
      // 轮 1：真实 applyRestrict 建立基线并按已有 hiddenTools 收窄（keep_hidden 被 deny ⇒ 宿主 restrict 被调用一次）。
      const r1 = applyRestrict(runtime, stub.agent, 'agent/created');
      await Promise.resolve();
      check('⑬-D.1 真实 applyRestrict 首轮：基线定档 A/B、按已有 hiddenTools 收窄 keep_hidden（仅 1 次 restrict、0 次配置写）',
        r1 === true && stub.restrictCalls.length === 1
          && stub.restrictCalls[0].includes('keep_hidden')
          && harness.stats.edits === 0
          && JSON.stringify(getRuntimeOwnership().settledToolNames) === JSON.stringify(['A', 'B', 'keep_hidden']),
        'r1=' + r1 + ' restrictCalls=' + JSON.stringify(stub.restrictCalls)
          + ' edits=' + harness.stats.edits + ' slot settled=' + JSON.stringify(getRuntimeOwnership().settledToolNames));

      // 宿主工具表出现新工具 C：真 loadOwnership(force=true + hostTools 变化) 模拟 refreshOwnerFromLiveTable 重扫。
      stub.view.knownNames.push('C');
      stub.view.restrictableNames.push('C');
      stub.view.visible.set('C', { name: 'C', description: 'C fixture' });
      stub.view.registrations.set('C', { name: 'C', description: 'C fixture' });
      const loaded1 = loadOwnership({
        dataDir: dir, packages: [LEDGER_PKG], hostTools: [...baseNames, 'C'], force: true, log: SILENT_LOG,
      });
      setRuntimeOwnership(loaded1);
      // computeDenyList(...).ownershipDecisions 直接断言（判定层产出待定隐藏 C，不写配置）。
      const computed = computeDenyList(runtime, stub.agent.ctx, stub.agent);
      check('⑬-D.2 computeDenyList(...).ownershipDecisions 直接断言：pendingHiddenTools 含 C、settledToolNames 不含 C、configuredHiddenTools 为当前配置快照',
        computed && computed.ownershipDecisions
          && Array.isArray(computed.ownershipDecisions.pendingHiddenTools)
          && computed.ownershipDecisions.pendingHiddenTools.includes('C')
          && !computed.ownershipDecisions.settledToolNames.includes('C')
          && Array.isArray(computed.ownershipDecisions.configuredHiddenTools)
          && computed.ownershipDecisions.configuredHiddenTools.includes('keep_hidden')
          && harness.stats.edits === 0,
        'decisions=' + JSON.stringify(computed?.ownershipDecisions) + ' edits=' + harness.stats.edits);

      // 轮 2：真实 applyRestrict 触发落帐与自动补记。调用返回后立刻断言 runtime.autoHiddenWrite.inFlight 非空。
      const sigBeforeAuto = runtime.configSig;
      const r2 = applyRestrict(runtime, stub.agent, 'agent/pre-step');
      const inflight = runtime.autoHiddenWrite.inFlight;
      check('⑬-D.3 真实 applyRestrict 调用后 runtime.autoHiddenWrite.inFlight 立即非空（自动补记已入共享串行队列、尚未完成）；宿主 restrict 已包含 C',
        r2 === true && inflight && typeof inflight.then === 'function'
          && stub.restrictCalls.length === 2 && stub.restrictCalls[1].includes('C')
          && stub.restrictCalls[1].includes('keep_hidden') && harness.stats.edits === 0,
        'r2=' + r2 + ' inflight=' + typeof inflight + ' restrictCalls=' + JSON.stringify(stub.restrictCalls)
          + ' edits=' + harness.stats.edits);
      const autoResult = await inflight;
      check('⑬-D.4 自动补记经真实 settingsRoute/host editor 写回成功：host.config.hiddenTools 追加 C 且保留 keep_hidden；inFlight 结束后清空',
        autoResult && autoResult.ok === true && autoResult.written.includes('C')
          && JSON.stringify([...raw.hiddenTools].sort()) === JSON.stringify(['C', 'keep_hidden'])
          && harness.stats.edits === 1 && runtime.autoHiddenWrite.inFlight === null,
        'result=' + JSON.stringify(autoResult) + ' hidden=' + JSON.stringify(raw.hiddenTools)
          + ' edits=' + harness.stats.edits + ' inFlight=' + String(runtime.autoHiddenWrite.inFlight));
      check('⑬-D.5 写回后 runtime.configSig 刷新：config.hiddenTools 含 C，configSig === signatureOfResidentConfig(runtime.config) 且不同于旧值',
        Array.isArray(runtime.config.hiddenTools) && runtime.config.hiddenTools.includes('C')
          && runtime.config.hiddenTools.includes('keep_hidden')
          && runtime.configSig !== sigBeforeAuto && runtime.configSig !== oldSig
          && runtime.configSig === signatureOfResidentConfig(runtime.config),
        'config.hiddenTools=' + JSON.stringify(runtime.config.hiddenTools) + ' configSig=' + runtime.configSig
          + ' expected=' + signatureOfResidentConfig(runtime.config) + ' oldSig=' + oldSig);
      check('⑬-D.6 写回确认后才定档：槽位与真实 loadOwnership(force=true + hostTools 再变化) 返回值 settled 含 C、pending 不含 C',
        (() => {
          const slot = getRuntimeOwnership();
          const rescanned = loadOwnership({
            dataDir: dir, packages: [LEDGER_PKG], hostTools: [...baseNames, 'C', 'rescan_probe'], force: true, log: SILENT_LOG,
          });
          return slot.settledToolNames.includes('C') && !slot.pendingHiddenToolNames.includes('C')
            && Array.isArray(rescanned.settledToolNames) && rescanned.settledToolNames.includes('C')
            && Array.isArray(rescanned.pendingHiddenToolNames) && !rescanned.pendingHiddenToolNames.includes('C');
        })(),
        'slot settled=' + JSON.stringify(getRuntimeOwnership().settledToolNames)
          + ' pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames));

      // 轮 3：表与配置都没变 ⇒ 真实 applyRestrict 短路，不重建 restrict、不重复写配置。
      const r3 = applyRestrict(runtime, stub.agent, 'agent/pre-step');
      await new Promise((resolve) => setTimeout(resolve, 20));
      check('⑬-D.7 第二轮（真实 applyRestrict）短路：返回 false、restrict 不重建（仍 2 次）、自动补记不重复写（edits 仍 1）',
        r3 === false && stub.restrictCalls.length === 2 && harness.stats.edits === 1
          && runtime.autoHiddenWrite.inFlight === null,
        'r3=' + r3 + ' restrictCalls=' + stub.restrictCalls.length + ' edits=' + harness.stats.edits
          + ' inFlight=' + String(runtime.autoHiddenWrite.inFlight));
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑬-E t13：经真实 applyRestrict 的**写回失败 → 下一轮短路前重试**（真实 runtime/settingsRoute/host editor） ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-t13-real-restrict-fail-retry-'));
    try {
      const harness = makeSettingsHarness({
        dir, delayMs: 8, initial: { hiddenTools: ['keep_hidden'], defaultNewToolResident: false },
      });
      const runtime = makeHarnessRuntime(dir, harness);
      const raw = harness.raw;
      const baseNames = ['keep_hidden', 'A', 'B'];
      loadOwnership({ dataDir: dir, packages: [LEDGER_PKG], hostTools: baseNames, force: false, log: SILENT_LOG });
      setRuntimeOwnership(loadOwnership({ dataDir: dir, packages: [LEDGER_PKG], hostTools: baseNames, force: false, log: SILENT_LOG }));
      const stub = makeAgentStub('verify-t13-retry-agent', baseNames);
      const r1 = applyRestrict(runtime, stub.agent, 'agent/created');
      const sigBeforeFail = runtime.configSig;
      // 新工具 C 出现 + 注入一次宿主 editor.edit 失败。
      stub.view.knownNames.push('C');
      stub.view.restrictableNames.push('C');
      stub.view.visible.set('C', { name: 'C', description: 'C fixture' });
      stub.view.registrations.set('C', { name: 'C', description: 'C fixture' });
      setRuntimeOwnership(loadOwnership({
        dataDir: dir, packages: [LEDGER_PKG], hostTools: [...baseNames, 'C'], force: true, log: SILENT_LOG,
      }));
      harness.stats.failuresLeft = 1;
      const r2 = applyRestrict(runtime, stub.agent, 'agent/pre-step');
      const inflightFail = runtime.autoHiddenWrite.inFlight;
      check('⑬-E.1 真实 applyRestrict 失败轮：inFlight 非空；宿主仍 restrict 了 C（本进程继续按收起处理）',
        r1 === true && r2 === true && inflightFail && typeof inflightFail.then === 'function'
          && stub.restrictCalls.length === 2 && stub.restrictCalls[1].includes('C'),
        'r1=' + r1 + ' r2=' + r2 + ' inflight=' + typeof inflightFail + ' restrictCalls=' + JSON.stringify(stub.restrictCalls));
      const failedResult = await inflightFail;
      check('⑬-E.2 写回失败（editor.edit 抛错）：自动补记返回 ok:false；host.config.hiddenTools 未变（无 C）；configSig 未刷新（不假装成功）',
        failedResult && failedResult.ok === false && harness.stats.edits === 1
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden'])
          && runtime.configSig === sigBeforeFail && runtime.autoHiddenWrite.inFlight === null,
        'result=' + JSON.stringify(failedResult) + ' edits=' + harness.stats.edits
          + ' hidden=' + JSON.stringify(raw.hiddenTools) + ' sig=' + runtime.configSig + ' before=' + sigBeforeFail);
      check('⑬-E.3 写回失败后待定未丢：C 仍在 pendingHiddenToolNames、不在 settledToolNames（槽位 + 真实重扫返回值都如此）',
        (() => {
          const slot = getRuntimeOwnership();
          const rescanned = loadOwnership({
            dataDir: dir, packages: [LEDGER_PKG], hostTools: [...baseNames, 'C', 'fail_rescan_probe'], force: true, log: SILENT_LOG,
          });
          return slot.pendingHiddenToolNames.includes('C') && !slot.settledToolNames.includes('C')
            && rescanned.pendingHiddenToolNames.includes('C') && !rescanned.settledToolNames.includes('C');
        })(),
        'slot pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames)
          + ' settled=' + JSON.stringify(getRuntimeOwnership().settledToolNames));

      // 下一轮：真实 applyRestrict 应在**短路之前**重试自动补记（表/配置/归属条目都和上次一致 ⇒ 若只靠短路判断就会永远不重试）。
      const r3 = applyRestrict(runtime, stub.agent, 'agent/pre-step');
      const inflightRetry = runtime.autoHiddenWrite.inFlight;
      const shortsBefore = stub.restrictCalls.length;
      check('⑬-E.4 失败后的下一轮真实 applyRestrict：在短路分支里仍发起重试（inFlight 非空）、本次不重建 restrict（仍 2 次）',
        r3 === false && shortsBefore === 2 && inflightRetry && typeof inflightRetry.then === 'function',
        'r3=' + r3 + ' restrictCalls=' + shortsBefore + ' inflight=' + typeof inflightRetry);
      const retryResult = await inflightRetry;
      check('⑬-E.5 重试成功：host.config.hiddenTools 追加 C 并保留 keep_hidden（edits=2：一次失败一次成功）；C 定档、待定清空；configSig 现在刷新',
        retryResult && retryResult.ok === true && retryResult.written.includes('C')
          && harness.stats.edits === 2
          && JSON.stringify([...raw.hiddenTools].sort()) === JSON.stringify(['C', 'keep_hidden'])
          && runtime.autoHiddenWrite.inFlight === null
          && runtime.configSig !== sigBeforeFail && runtime.configSig === signatureOfResidentConfig(runtime.config)
          && getRuntimeOwnership().settledToolNames.includes('C')
          && !getRuntimeOwnership().pendingHiddenToolNames.includes('C'),
        'result=' + JSON.stringify(retryResult) + ' edits=' + harness.stats.edits + ' hidden=' + JSON.stringify(raw.hiddenTools)
          + ' sig=' + runtime.configSig + ' slot settled=' + JSON.stringify(getRuntimeOwnership().settledToolNames)
          + ' pending=' + JSON.stringify(getRuntimeOwnership().pendingHiddenToolNames));
      const r4 = applyRestrict(runtime, stub.agent, 'agent/pre-step');
      await new Promise((resolve) => setTimeout(resolve, 20));
      check('⑬-E.6 重试成功后再多轮：真实 applyRestrict 回到短路（返回 false）、restrict 仍 2 次、不再写（edits 仍 2）',
        r4 === false && stub.restrictCalls.length === 2 && harness.stats.edits === 2
          && runtime.autoHiddenWrite.inFlight === null,
        'r4=' + r4 + ' restrictCalls=' + stub.restrictCalls.length + ' edits=' + harness.stats.edits);
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑬-G t16（P2）：延迟 editor 复现「自动补记写回尝试进行中，宿主表单保存 hiddenTools 的刷新信号到达」 ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-t16-p2-delayed-editor-'));
    try {
      const harness = makeSettingsHarness({
        dir, delayMs: 35, initial: { hiddenTools: ['keep_hidden'], defaultNewToolResident: false },
      });
      const runtime = makeHarnessRuntime(dir, harness);
      const raw = harness.raw;
      const loaded = loadOwnership({ dataDir: dir, packages: [], hostTools: ['keep_hidden', 'fresh_c', 'user_pick'], force: false, log: SILENT_LOG });
      setRuntimeOwnership(loaded);
      saveOwnershipDecisionState({ dataDir: dir, settledToolNames: ['keep_hidden'], pendingHiddenToolNames: ['fresh_c'], log: SILENT_LOG });
      loaded.settledToolNames = ['keep_hidden'];
      loaded.pendingHiddenToolNames = ['fresh_c'];
      runtime.autoHiddenWrite.batch = { names: ['fresh_c'], epoch: runtime.userSaveEpoch, determinedAt: new Date().toISOString() };
      const epochBefore = runtime.userSaveEpoch;
      const editsBefore = harness.stats.edits;
      const flushP = flushPendingHiddenTools(runtime); // 自动补记尝试进入串行队列/延迟 editor
      const formCtx = makeFormCtx(harness);
      const routeFetch = makeRouteFetch(harness);
      // 延迟 editor 写回期间：saveViaHostForm 成功 set hiddenTools 新名单（含用户选中项 user_pick），并发出带 afterSave=hiddenTools 的刷新信号。
      const saveP = saveViaHostForm(formCtx, { hiddenTools: ['keep_hidden', 'user_pick'] }, { fetch: routeFetch, hostLine: 'registry' });
      const [flushRes, saveRes] = await Promise.all([flushP, saveP]);
      const slot = getRuntimeOwnership();
      check('⑬-G.1 ★ P2：延迟 editor 尝试进行中收到宿主表单保存 hiddenTools 的刷新信号 ⇒ flush 整批取消（written=[]、cancelled 含 fresh_c），hiddenTools 保持用户名单（无 fresh_c），pending 清空并定档',
        flushRes.ok === true && Array.isArray(flushRes.written) && flushRes.written.length === 0
          && Array.isArray(flushRes.cancelled) && flushRes.cancelled.includes('fresh_c')
          && saveRes.ok === true
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden', 'user_pick'])
          && slot.pendingHiddenToolNames.length === 0
          && slot.settledToolNames.includes('fresh_c')
          && slot.settledToolNames.includes('user_pick')
          && runtime.userSaveEpoch === epochBefore + 1
          && harness.stats.edits === editsBefore + 1,
        'flush=' + JSON.stringify(flushRes) + ' save=' + JSON.stringify(saveRes)
          + ' hidden=' + JSON.stringify(raw.hiddenTools) + ' pending=' + JSON.stringify(slot.pendingHiddenToolNames)
          + ' settled=' + JSON.stringify(slot.settledToolNames) + ' epoch=' + runtime.userSaveEpoch
          + ' edits=' + harness.stats.edits);
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑬-H t16（R2-F2 + E1）：updater 内 attempt.startEpoch 局部兜底；进入 edit 后再 +1 必整批取消 ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-t16-e2-updater-fallback-'));
    try {
      const harness = makeSettingsHarness({
        dir, delayMs: 10, initial: { hiddenTools: ['keep_hidden'], defaultNewToolResident: false },
      });
      const runtime = makeHarnessRuntime(dir, harness);
      const raw = harness.raw;
      const loaded = loadOwnership({ dataDir: dir, packages: [], hostTools: ['keep_hidden', 'fresh_e2'], force: false, log: SILENT_LOG });
      setRuntimeOwnership(loaded);
      saveOwnershipDecisionState({ dataDir: dir, settledToolNames: ['keep_hidden'], pendingHiddenToolNames: ['fresh_e2'], log: SILENT_LOG });
      loaded.settledToolNames = ['keep_hidden'];
      loaded.pendingHiddenToolNames = ['fresh_e2'];
      runtime.autoHiddenWrite.batch = { names: ['fresh_e2'], epoch: runtime.userSaveEpoch, determinedAt: new Date().toISOString() };
      const epochBefore = runtime.userSaveEpoch;
      const editsBefore = harness.stats.edits;
      // ★ 只在「已经进入 editor.edit、即将真正调用 updater 之前」把 runtime.userSaveEpoch +1（不改 pending、不走 handler）。
      //   E1 的入队前检查已通过（当时 epoch 相等），唯一能挡住追加的是 updater 内 attempt.startEpoch 局部兜底。
      harness.stats.beforeUpdater = async () => { runtime.userSaveEpoch = runtime.userSaveEpoch + 1; };
      const res = await flushPendingHiddenTools(runtime);
      const slot = getRuntimeOwnership();
      check('⑬-H.1 ★ R2-F2：进入 edit 之后、updater 执行之前 userSaveEpoch +1 ⇒ updater 内 attempt.startEpoch 兜底整批取消（written=[], cancelled 含 fresh_e2, hiddenTools 原样、pending 清空定档）',
        res.ok === true && Array.isArray(res.written) && res.written.length === 0
          && Array.isArray(res.cancelled) && res.cancelled.includes('fresh_e2')
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden'])
          && harness.stats.edits === editsBefore + 1
          && runtime.userSaveEpoch === epochBefore + 1
          && slot.pendingHiddenToolNames.length === 0
          && slot.settledToolNames.includes('fresh_e2')
          && runtime.autoHiddenWrite.batch === null,
        'res=' + JSON.stringify(res) + ' hidden=' + JSON.stringify(raw.hiddenTools)
          + ' edits=' + harness.stats.edits + ' epoch=' + runtime.userSaveEpoch
          + ' pending=' + JSON.stringify(slot.pendingHiddenToolNames) + ' settled=' + JSON.stringify(slot.settledToolNames));
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-t16-e1-queued-yield-'));
    try {
      const harness = makeSettingsHarness({
        dir, delayMs: 0, initial: { hiddenTools: ['keep_hidden'], defaultNewToolResident: false },
      });
      const runtime = makeHarnessRuntime(dir, harness);
      const raw = harness.raw;
      const loaded = loadOwnership({ dataDir: dir, packages: [], hostTools: ['keep_hidden', 'fresh_e1'], force: false, log: SILENT_LOG });
      setRuntimeOwnership(loaded);
      saveOwnershipDecisionState({ dataDir: dir, settledToolNames: ['keep_hidden'], pendingHiddenToolNames: ['fresh_e1'], log: SILENT_LOG });
      loaded.settledToolNames = ['keep_hidden'];
      loaded.pendingHiddenToolNames = ['fresh_e1'];
      runtime.autoHiddenWrite.batch = { names: ['fresh_e1'], epoch: runtime.userSaveEpoch, determinedAt: new Date().toISOString() };
      const epochBefore = runtime.userSaveEpoch;
      const editsBefore = harness.stats.edits;
      // 写入队列口被延迟：attempt 已开始（startEpoch 已固化）但任务尚未进入 edit；期间 epoch +1。
      const baseWriter = harness.route;
      runtime.settingsRoute = {
        runConfigWrite: (task) => new Promise((resolve, reject) => {
          setTimeout(() => { Promise.resolve(baseWriter.runConfigWrite(task)).then(resolve, reject); }, 15);
        }),
      };
      const pendingFlush = flushPendingHiddenTools(runtime);
      setTimeout(() => { runtime.userSaveEpoch = runtime.userSaveEpoch + 1; }, 3);
      const res = await pendingFlush;
      const slot = getRuntimeOwnership();
      check('⑬-H.2 ★ E1：attempt 开始后、进入 edit 前 userSaveEpoch 已变 ⇒ 队列内预检查整批取消，连 editor.edit 都不调用（edits 不增），hiddenTools 保持用户名单',
        res.ok === true && Array.isArray(res.written) && res.written.length === 0
          && Array.isArray(res.cancelled) && res.cancelled.includes('fresh_e1')
          && harness.stats.edits === editsBefore
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden'])
          && runtime.userSaveEpoch === epochBefore + 1
          && slot.pendingHiddenToolNames.length === 0
          && slot.settledToolNames.includes('fresh_e1'),
        'res=' + JSON.stringify(res) + ' edits=' + harness.stats.edits + ' hidden=' + JSON.stringify(raw.hiddenTools)
          + ' epoch=' + runtime.userSaveEpoch + ' pending=' + JSON.stringify(slot.pendingHiddenToolNames));
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑬-I t16：reconcile 纳入真实 applyRestrict 测试（stub configSource 把 live hiddenTools 改成用户新名单） ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-t16-reconcile-real-restrict-'));
    try {
      const harness = makeSettingsHarness({
        dir, delayMs: 5, initial: { hiddenTools: ['keep_hidden'], defaultNewToolResident: false },
      });
      const runtime = makeHarnessRuntime(dir, harness);
      const raw = harness.raw;
      const baseNames = ['keep_hidden', 'A', 'B'];
      loadOwnership({ dataDir: dir, packages: [LEDGER_PKG], hostTools: baseNames, force: false, log: SILENT_LOG });
      setRuntimeOwnership(loadOwnership({ dataDir: dir, packages: [LEDGER_PKG], hostTools: baseNames, force: false, log: SILENT_LOG }));
      const stub = makeAgentStub('verify-t16-reconcile-agent', baseNames);
      const r1 = applyRestrict(runtime, stub.agent, 'agent/created');
      const epochBefore = runtime.userSaveEpoch;
      // 模拟此前已有一个待定隐藏项 fresh_pending（真实路径里由新工具判定产生）。
      const seeded = saveOwnershipDecisionState({
        dataDir: dir, settledToolNames: [...getRuntimeOwnership().settledToolNames], pendingHiddenToolNames: ['fresh_pending'], log: SILENT_LOG,
      });
      if (!seeded.ok) throw new Error('seed failed: ' + seeded.error);
      const slot0 = getRuntimeOwnership();
      slot0.pendingHiddenToolNames = ['fresh_pending'];
      runtime.autoHiddenWrite.batch = { names: ['fresh_pending'], epoch: runtime.userSaveEpoch, determinedAt: new Date().toISOString() };
      // 用户经宿主表单保存了新的 hiddenTools（含用户选中的 user_pick）——不经路由回调，直接让活配置/hidden 变化；
      // 下一次真实 applyRestrict 的 cfgSig 变化分支应调用 reconcilePendingWithLiveHidden。
      harness.raw.hiddenTools = ['keep_hidden', 'user_pick'];
      const r2 = applyRestrict(runtime, stub.agent, 'agent/pre-step');
      await new Promise((resolve) => setTimeout(resolve, 20));
      const slot = getRuntimeOwnership();
      check('⑬-I.1 ★ 真实 applyRestrict 触发 reconcile：live hiddenTools 改成用户新名单（含 user_pick）⇒ epoch+1、pending 清零并按新名单定档（fresh_pending 定档、user_pick 吸收进已定档）、runtime.config 刷新',
        r1 === true && r2 === true
          && runtime.userSaveEpoch === epochBefore + 1
          && slot.pendingHiddenToolNames.length === 0
          && slot.settledToolNames.includes('fresh_pending')
          && slot.settledToolNames.includes('user_pick')
          && Array.isArray(runtime.config.hiddenTools)
          && runtime.config.hiddenTools.includes('user_pick')
          && !runtime.config.hiddenTools.includes('fresh_pending')
          && runtime.configSig === signatureOfResidentConfig(runtime.config)
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden', 'user_pick'])
          && harness.stats.edits === 0,
        'r1=' + r1 + ' r2=' + r2 + ' epoch=' + runtime.userSaveEpoch + ' before=' + epochBefore
          + ' pending=' + JSON.stringify(slot.pendingHiddenToolNames) + ' settled=' + JSON.stringify(slot.settledToolNames)
          + ' runtime.config.hiddenTools=' + JSON.stringify(runtime.config.hiddenTools)
          + ' raw.hiddenTools=' + JSON.stringify(raw.hiddenTools) + ' edits=' + harness.stats.edits);
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑬-J t16：flush 的 locked 防御分支 —— 绕过 resolver 构造只含 locked 名的 pending，伪 writer 钉住「永不被写入」 ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-t16-locked-defensive-flush-'));
    try {
      const harness = makeSettingsHarness({
        dir, delayMs: 0, initial: { hiddenTools: ['keep_hidden'], defaultNewToolResident: false },
      });
      const runtime = makeHarnessRuntime(dir, harness);
      const raw = harness.raw;
      loadOwnership({ dataDir: dir, packages: [], hostTools: ['keep_hidden'], force: false, log: SILENT_LOG });
      setRuntimeOwnership(loadOwnership({ dataDir: dir, packages: [], hostTools: ['keep_hidden'], force: false, log: SILENT_LOG }));
      const lockedPending = ['ask_user_question', 'tool_visibility_list'];
      saveOwnershipDecisionState({ dataDir: dir, settledToolNames: ['keep_hidden'], pendingHiddenToolNames: lockedPending, log: SILENT_LOG });
      const slot = getRuntimeOwnership();
      slot.settledToolNames = ['keep_hidden'];
      // 直接绕过 resolver 构造只含 locked 名的待定（resolver 正常路径会过滤它们，这里专门钉住 flush 自己的防御分支）。
      slot.pendingHiddenToolNames = [...lockedPending];
      runtime.autoHiddenWrite.batch = { names: [...lockedPending], epoch: runtime.userSaveEpoch, determinedAt: new Date().toISOString() };
      const editsBefore = harness.stats.edits;
      const res = await flushPendingHiddenTools(runtime);
      check('⑬-J.1 flush locked 防御分支：只含 locked 名的 pending 被 cancelled（不是 written），hiddenTools/host.config 原样不含 locked，settled 输出也不含 locked，pending 清空',
        res.ok === true && Array.isArray(res.written) && res.written.length === 0
          && Array.isArray(res.cancelled) && res.cancelled.includes('ask_user_question') && res.cancelled.includes('tool_visibility_list')
          && JSON.stringify(raw.hiddenTools) === JSON.stringify(['keep_hidden'])
          && harness.stats.edits === editsBefore + 1
          && slot.pendingHiddenToolNames.length === 0
          && !slot.settledToolNames.includes('ask_user_question') && !slot.settledToolNames.includes('tool_visibility_list')
          && slot.settledToolNames.includes('keep_hidden')
          && runtime.autoHiddenWrite.batch === null,
        'res=' + JSON.stringify(res) + ' hidden=' + JSON.stringify(raw.hiddenTools)
          + ' edits=' + harness.stats.edits + ' pending=' + JSON.stringify(slot.pendingHiddenToolNames)
          + ' settled=' + JSON.stringify(slot.settledToolNames));
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      setRuntimeOwnership(null);
    }
  }

  /* ── ⑬-F t13/t16：apply() 与保存信号接线（静态结构断言；删掉任一接线即红） ── */
  {
    const indexSource = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
    const routeSource = fs.readFileSync(new URL('../lib/settings-route.js', import.meta.url), 'utf8');
    check('⑬-F.1 apply() 真实接线：路由 onUserConfigWritten 与 onUserConfigSaved 均接到 settingsRuntimeBridge，runtime 构造后立即 setRuntime(runtime) 重放（删掉回调即红）',
      /onUserConfigWritten:\s*\(info\)\s*=>\s*\{\s*settingsRuntimeBridge\.onUserConfigWritten\(info\);\s*\},/.test(indexSource)
        && /onUserConfigSaved:\s*\(info\)\s*=>\s*\{\s*settingsRuntimeBridge\.onUserConfigSaved\(info\);\s*\},/.test(indexSource)
        && /settingsRuntimeBridge\.setRuntime\(runtime\);/.test(indexSource)
        && /userSaveEpoch:\s*0,/.test(indexSource),
      '缺少 apply() 到 settingsRuntimeBridge 的接线之一');
    check('⑬-F.2 串行写入唯一入口：设置页 POST 与自动补记共用 enqueueConfigWrite/editConfigNow（runConfigWrite 暴露给收窄层）',
      /runConfigWrite:\s*\(task\)\s*=>\s*enqueueConfigWrite\(\(\)\s*=>\s*task\(\(derive\)\s*=>\s*editConfigNow\(derive\)\)\)/.test(routeSource)
        && /saved\s*=\s*await enqueueConfigWrite\(async\s*\(\)\s*=>\s*\{/.test(routeSource)
        && /editConfigNow\(\(current\)\s*=>\s*\(\{\s*\.\.\.\(current \?\? \{\}\),\s*\.\.\.changes\s*\}\)\)/.test(routeSource),
      '设置页保存或自动补记可能绕过了同一条串行配置写入队列');
    const pageSource = fs.readFileSync(new URL('../lib/settings-page.js', import.meta.url), 'utf8');
    check('⑬-F.3 保存来源旗标只由 saveViaHostForm 置位：refreshSettingsSnapshot 仅在 afterSaveFields 含 hiddenTools 时才带 afterSave=hiddenTools；两处 saveViaHostForm 刷新均显式传 written；路由只认 wantsFresh && afterSaveField === hiddenTools（旧的无鉴别 refresh 通知已删）',
      /const savedHiddenTools = savedFields\.includes\('hiddenTools'\);/.test(pageSource)
        && /savedHiddenTools \? '&afterSave=hiddenTools' : ''/.test(pageSource)
        && pageSource.split('afterSaveFields: written').length - 1 === 2
        && /const savedHiddenToolsByHostForm = wantsFresh && afterSaveField === 'hiddenTools';/.test(routeSource)
        && !/if \(wantsFresh && typeof options\.onUserConfigSaved/.test(routeSource)
        && /const url = options\.refresh[\s\S]{0,160}refresh=1/.test(pageSource),
      '保存旗标置位或路由校验与 t16 约定不符');
  }
}

console.log('');
if (failed > 0) {
  console.log('结论：不过 —— ' + failed + ' 项断言没兑现');
  process.exit(1);
}
console.log('  [信息] 本脚本断言条数：' + (passed + failed) + ' ／ HEAD 基线：' + headBaselineCount() + ' 条（条数只增不减）');
console.log('结论：通过 —— ' + passed + ' 项断言全部兑现（本单改动前 ' + countBeforeSection10() + ' 条 ／ HEAD 基线 ' + headBaselineCount() + ' 条；条数只增不减）');
