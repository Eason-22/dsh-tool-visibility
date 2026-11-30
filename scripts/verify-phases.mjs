/**
 * scripts/verify-phases.mjs —— 阶段门控内核自检（纯逻辑，不碰宿主、不碰磁盘）。
 *
 * 这条验证证明什么：
 *   1. **默认表是完整的**：五个阶段（triage/debug/delegate/implement/verify）齐全，每项都有
 *      label / allows / hint / exitWhen，退出条件只认 `phase_complete` 这个结构化字段；
 *   2. **状态推进只认结构化字段**：工具返回 `{phase_complete:'debug'}` 才推进；
 *      null / 空对象 / 无关字段 / 字符串 / 数组 / 深层嵌套缺失 一律返回 null 且不抛错；
 *   3. **推进语义正确（完成即前进）**：`phase_complete:X` 表示「X 阶段做完了」→ 退出 X、进入表中 X 的下一项
 *      （triage→debug→delegate→implement→verify）；提示换成新阶段的；最后一个阶段做完不再前进；
 *      收到不认识的值（含自然语言）→ 不推进；
 *   4. **保护名单永远赢**：任何阶段、任何输入，保护工具一个都不能少；
 *   5. **门控匹配两种写法**：`team_task_*` 前缀匹配、`'*'` 全放行；
 *   6. **配置坏掉不炸**：normalizePhases 对 null 返回默认表，对坏配置返回 error 字符串而不是抛；
 *   7. **纯函数**：模块源码里没有任何 import 宿主依赖 / 环境变量 / 磁盘访问。
 *
 * 失败意味着什么：
 *   门控会把该给模型的工具藏掉（会话失去行动能力），或者阶段乱跳、提示重复注入。
 *
 * 退出码：0 = 全部通过；1 = 有断言没过。
 */

import { readFileSync } from 'node:fs';

import * as phasesModule from '../lib/phases.js';
import {
  DEFAULT_PHASES,
  normalizePhases,
  initialPhase,
  allowedToolNames,
  readPhaseSignal,
  advancePhase,
  matchExit,
} from '../lib/phases.js';

/* ---------- 断言小工具：失败时必须点名是哪一条没过 ---------- */

const failures = [];
const names = [];
let total = 0;

function check(label, ok, detail = '') {
  total += 1;
  names.push(label);
  if (ok) {
    console.log(`  [过] ${label}`);
    return true;
  }
  const text = detail ? `${label} —— ${detail}` : label;
  failures.push(text);
  console.log(`  [不过] ${text}`);
  return false;
}

function finish(title) {
  console.log('');
  console.log(`断言条数：${total}`);
  console.log(`断言名单：\n${names.map((name) => `  - ${name}`).join('\n')}`);
  if (failures.length === 0) {
    console.log(`\n${title}：${total} 条断言全部通过。`);
    console.log('退出码：0');
    process.exit(0);
  }
  console.log(`\n${title}：${failures.length}/${total} 条断言没过：`);
  for (const item of failures) console.log(`  - ${item}`);
  console.log('退出码：1');
  process.exit(1);
}

/* ---------- 公共素材 ---------- */

/** 一份贴近真机的工具名清单（够长，覆盖各阶段的典型工具）。 */
const ALL_TOOLS = [
  'ops_bash', 'ops_grep', 'ops_glob', 'ops_inspect_local_file',
  'write', 'edit', 'read_image',
  'codekg_workflow', 'codekg_diff', 'codekg_impact',
  'debug_start', 'debug_hypothesis', 'debug_result',
  'subagent', 'subagent_fork',
  'team_task_create', 'team_task_get', 'team_task_update', 'team_task_list',
  'send_message', 'list_agents', 'wait_agent',
  'mnemon_recall', 'cua_driver_native__click',
];

/** 保护名单：这些工具任何阶段都不能被藏起来。 */
const PROTECT = ['ops_bash', 'write', 'edit', 'subagent', 'team_task_create'];

/** 兜底入口：triage 阶段只放行这些（常驻工具由接线侧无条件保留 + 一个能搜到其它工具的入口）。 */
const ENTRY_TOOLS = [
  'dynamic_tools_search',
  'dynamic_tools_inspect',
  'dynamic_tools_invoke',
  'dynamic_tools_status',
  'tool_search',
];

function phaseById(id) {
  return DEFAULT_PHASES.find((item) => item.id === id);
}

function missingFrom(list, expected) {
  return expected.filter((name) => !list.includes(name));
}

console.log('== verify-phases：阶段门控内核自检 ==');

/* ---------- 1. 默认表 ---------- */

{
  const ids = DEFAULT_PHASES.map((item) => item.id);
  const expected = ['triage', 'debug', 'delegate', 'implement', 'verify'];
  check(
    '[默认表五个阶段 id 齐全]',
    ids.length === expected.length && expected.every((id) => ids.includes(id)),
    `实际 id：${JSON.stringify(ids)}`,
  );

  const noLabel = DEFAULT_PHASES.filter((item) => typeof item.label !== 'string' || !item.label.trim()).map((item) => item.id);
  const noAllows = DEFAULT_PHASES.filter((item) => !Array.isArray(item.allows)).map((item) => item.id);
  check(
    '[默认表每阶段都有 label 与 allows]',
    noLabel.length === 0 && noAllows.length === 0,
    `缺 label：${JSON.stringify(noLabel)}；缺 allows：${JSON.stringify(noAllows)}`,
  );

  const noHint = DEFAULT_PHASES.filter((item) => typeof item.hint !== 'string' || !item.hint.trim()).map((item) => item.id);
  check(
    '[默认表每阶段都有非空 hint]',
    noHint.length === 0,
    `缺 hint：${JSON.stringify(noHint)}`,
  );

  // 每个阶段的 exitWhen：要么是「结构化兜底」（有 tool + field + equals），
  // 要么是「显式宣告」（field === 'phase_complete'）。两种都不许缺。
  const badExit = DEFAULT_PHASES
    .filter((item) => {
      const ew = item.exitWhen;
      if (!ew || typeof ew.field !== 'string' || !ew.field.trim()) return true;
      if (ew.equals === undefined || ew.equals === null) return true;
      const hasTool = typeof ew.tool === 'string' && ew.tool.trim();
      const hasExplicit = ew.field === 'phase_complete';
      return !hasTool && !hasExplicit;
    })
    .map((item) => item.id);
  check(
    '[默认表五个阶段的 exitWhen 逐条有 tool 兜底或 phase_complete 显式宣告]',
    badExit.length === 0,
    `不合格：${JSON.stringify(badExit)}`,
  );

  const triageAllows = phaseById('triage').allows;
  const triageMissingEntry = Array.isArray(triageAllows)
    ? ENTRY_TOOLS.filter((name) => !triageAllows.includes(name))
    : ENTRY_TOOLS;
  check(
    '[默认表 triage 只放行常驻与搜索入口]',
    Array.isArray(triageAllows)
      && !triageAllows.includes('*')
      && triageMissingEntry.length === 0,
    `triage.allows = ${JSON.stringify(triageAllows)}；少了入口：${JSON.stringify(triageMissingEntry)}`,
  );
}

/* ---------- 2. readPhaseSignal：只认结构化字段 ---------- */

{
  check(
    '[readPhaseSignal 只读结构化 phase_complete 字段]',
    readPhaseSignal({ phase_complete: 'debug' }) === 'debug',
    `实际：${JSON.stringify(readPhaseSignal({ phase_complete: 'debug' }))}`,
  );

  check(
    '[readPhaseSignal 对 null 返回 null 不抛错]',
    readPhaseSignal(null) === null,
  );

  check(
    '[readPhaseSignal 对空对象返回 null]',
    readPhaseSignal({}) === null,
  );

  check(
    '[readPhaseSignal 对无关字段返回 null]',
    readPhaseSignal({ x: 1 }) === null,
  );

  check(
    '[readPhaseSignal 对字符串返回 null]',
    readPhaseSignal('phase_complete') === null,
  );

  check(
    '[readPhaseSignal 对数组返回 null]',
    readPhaseSignal([{ phase_complete: 'debug' }]) === null,
  );

  check(
    '[readPhaseSignal 对数字返回 null]',
    readPhaseSignal(42) === null,
  );

  check(
    '[readPhaseSignal 对深层嵌套里才有该字段返回 null]',
    readPhaseSignal({ result: { data: { phase_complete: 'debug' } } }) === null,
  );

  const nonString = [
    { phase_complete: 123 },
    { phase_complete: true },
    { phase_complete: ['debug'] },
    { phase_complete: { id: 'debug' } },
    { phase_complete: '' },
    { phase_complete: '   ' },
  ];
  const bad = nonString.filter((value) => readPhaseSignal(value) !== null);
  check(
    '[readPhaseSignal 对非字符串或空的 phase_complete 返回 null]',
    bad.length === 0,
    `这些输入没返回 null：${JSON.stringify(bad)}`,
  );
}

/* ---------- 3. advancePhase：推进语义（完成即前进） ---------- */

{
  const step = advancePhase({ phases: DEFAULT_PHASES, current: 'triage', signal: 'triage' });
  check(
    '[advancePhase 收到 triage 完成推进到 debug]',
    step.next === 'debug' && step.changed === true,
    `实际：${JSON.stringify(step)}`,
  );

  check(
    '[advancePhase 推进后返回新阶段（下一项）的提示]',
    step.hint === phaseById('debug').hint,
    `实际 hint：${JSON.stringify(step.hint)}`,
  );

  const fromDebug = advancePhase({ phases: DEFAULT_PHASES, current: 'debug', signal: 'debug' });
  check(
    '[advancePhase 收到 debug 完成推进到 delegate]',
    fromDebug.next === 'delegate' && fromDebug.changed === true,
    `实际：${JSON.stringify(fromDebug)}`,
  );

  const atLast = advancePhase({ phases: DEFAULT_PHASES, current: 'verify', signal: 'verify' });
  check(
    '[advancePhase 最后一个阶段不再前进]',
    atLast.next === 'verify' && atLast.changed === false && atLast.hint === '',
    `实际：${JSON.stringify(atLast)}`,
  );

  check(
    '[advancePhase 最后一个阶段用 reason 说明不再前进]',
    atLast.reason === 'last-phase',
    `实际 reason：${JSON.stringify(atLast.reason)}`,
  );

  const unknown = advancePhase({ phases: DEFAULT_PHASES, current: 'triage', signal: 'not-a-phase' });
  check(
    '[advancePhase 收到不认识的值不推进]',
    unknown.changed === false && unknown.next === 'triage' && unknown.hint === '',
    `实际：${JSON.stringify(unknown)}`,
  );

  const natural = advancePhase({ phases: DEFAULT_PHASES, current: 'triage', signal: '我搞定了' });
  check(
    '[advancePhase 收到自然语言不推进]',
    natural.changed === false && natural.next === 'triage',
    `实际：${JSON.stringify(natural)}`,
  );

  const noSignal = advancePhase({ phases: DEFAULT_PHASES, current: 'debug', signal: null });
  check(
    '[advancePhase 收到 null 保持当前阶段]',
    noSignal.changed === false && noSignal.next === 'debug',
    `实际：${JSON.stringify(noSignal)}`,
  );

  const sameStage = advancePhase({ phases: DEFAULT_PHASES, current: 'debug', signal: 'triage' });
  check(
    '[advancePhase 下一项就是当前阶段时不重复推进]',
    sameStage.changed === false && sameStage.next === 'debug' && sameStage.hint === '',
    `实际：${JSON.stringify(sameStage)}`,
  );

  let emptyThrew = null;
  let emptyResult = null;
  try {
    emptyResult = advancePhase();
  } catch (error) {
    emptyThrew = error;
  }
  check(
    '[advancePhase 对空参数不抛错且退回 triage]',
    emptyThrew === null && emptyResult && emptyResult.next === 'triage' && emptyResult.changed === false,
    emptyThrew ? `抛错：${emptyThrew.message}` : `实际：${JSON.stringify(emptyResult)}`,
  );

  const customTable = [
    { id: 'plan', label: '计划', allows: ['read'], hint: '先写计划。', exitWhen: { field: 'phase_complete', equals: 'plan' } },
    { id: 'build', label: '开工', allows: ['write'], hint: '开始写。', exitWhen: { field: 'phase_complete', equals: 'build' } },
    { id: 'ship', label: '交付', allows: ['ops_bash'], hint: '交付。', exitWhen: { field: 'phase_complete', equals: 'ship' } },
  ];
  const custom = advancePhase({ phases: customTable, current: 'plan', signal: 'plan' });
  check(
    '[advancePhase 支持整体替换的自定义阶段表]',
    custom.next === 'build' && custom.changed === true && custom.hint === '开始写。',
    `实际：${JSON.stringify(custom)}`,
  );

  const customLast = advancePhase({ phases: customTable, current: 'ship', signal: 'ship' });
  check(
    '[advancePhase 自定义表的最后一个阶段同样不再前进]',
    customLast.next === 'ship' && customLast.changed === false && customLast.reason === 'last-phase',
    `实际：${JSON.stringify(customLast)}`,
  );

  const before = allowedToolNames(phaseById('triage'), ALL_TOOLS, PROTECT);
  const after = allowedToolNames(phaseById(step.next), ALL_TOOLS, PROTECT);
  check(
    '[阶段切换同时产出新可见集与提示]',
    step.changed === true && step.hint.length > 0 && JSON.stringify(before) !== JSON.stringify(after),
    `before=${JSON.stringify(before)}；after=${JSON.stringify(after)}`,
  );
}

/* ---------- 4. allowedToolNames：可见集与保护名单 ---------- */

{
  const debugPhase = phaseById('debug');
  const visible = allowedToolNames(debugPhase, ALL_TOOLS, PROTECT);
  const lost = missingFrom(visible, PROTECT);
  check(
    '[debug 阶段保护工具一个不少]',
    lost.length === 0,
    `少了：${JSON.stringify(lost)}`,
  );

  const perPhase = DEFAULT_PHASES
    .map((item) => ({ id: item.id, lost: missingFrom(allowedToolNames(item, ALL_TOOLS, PROTECT), PROTECT) }))
    .filter((row) => row.lost.length > 0);
  check(
    '[每个阶段保护工具一个不少]',
    perPhase.length === 0,
    JSON.stringify(perPhase),
  );

  const notInAll = allowedToolNames(debugPhase, ALL_TOOLS, ['ops_bash', '从未出现过的保护工具']);
  check(
    '[保护名单即使不在全部工具里也必须出现在可见集]',
    notInAll.includes('从未出现过的保护工具'),
    `实际：${JSON.stringify(notInAll)}`,
  );

  const debugOnly = allowedToolNames(debugPhase, ALL_TOOLS, []);
  const debugExtra = debugOnly.filter((name) => !/^debug_/.test(name) && !/^codekg_/.test(name) && name !== 'read_image');
  check(
    '[debug 阶段只放行 debug_/codekg_/read_image]',
    debugExtra.length === 0,
    `多出来的：${JSON.stringify(debugExtra)}`,
  );

  const triageUniverse = [...ALL_TOOLS, ...ENTRY_TOOLS, 'cold_tool'];
  const triageVisible = allowedToolNames(phaseById('triage'), triageUniverse, PROTECT);
  const triageLostProtect = missingFrom(triageVisible, PROTECT);
  const triageLostEntry = missingFrom(triageVisible, ENTRY_TOOLS);
  check(
    '[triage 阶段只放行兜底入口与保护名单]',
    !triageVisible.includes('cold_tool')
      && triageLostProtect.length === 0
      && triageLostEntry.length === 0,
    `可见集=${JSON.stringify(triageVisible)}；少了保护：${JSON.stringify(triageLostProtect)}；少了入口：${JSON.stringify(triageLostEntry)}`,
  );

  const delegateVisible = allowedToolNames(phaseById('delegate'), ALL_TOOLS, []);
  const delegateMissing = missingFrom(delegateVisible, ['team_task_create', 'team_task_get', 'team_task_update', 'team_task_list']);
  check(
    '[delegate 阶段支持 team_task_* 前缀匹配]',
    delegateMissing.length === 0,
    `少了：${JSON.stringify(delegateMissing)}`,
  );

  const delegateLeaks = delegateVisible.filter((name) => name === 'write' || name === 'edit');
  check(
    '[delegate 阶段不露 write/edit]',
    delegateLeaks.length === 0,
    `多出来的：${JSON.stringify(delegateLeaks)}`,
  );

  const implementVisible = allowedToolNames(phaseById('implement'), ALL_TOOLS, []);
  const implementMissing = missingFrom(implementVisible, ['write', 'edit', 'ops_bash']);
  const implementLeaks = implementVisible.filter((name) => name === 'subagent' || name === 'cua_driver_native__click');
  check(
    '[implement 阶段含 write/edit/ops_bash 且不漏派活与桌面工具]',
    implementMissing.length === 0 && implementLeaks.length === 0,
    `少了：${JSON.stringify(implementMissing)}；多了：${JSON.stringify(implementLeaks)}`,
  );

  const verifyVisible = allowedToolNames(phaseById('verify'), ALL_TOOLS, []);
  const verifyMissing = missingFrom(verifyVisible, ['ops_bash', 'codekg_workflow', 'codekg_diff', 'subagent', 'read_image']);
  const verifyLeaks = verifyVisible.filter((name) => name === 'write' || name === 'edit');
  check(
    '[verify 阶段含 ops_bash/codekg_*/subagent/read_image 且不露 write/edit]',
    verifyMissing.length === 0 && verifyLeaks.length === 0,
    `少了：${JSON.stringify(verifyMissing)}；多了：${JSON.stringify(verifyLeaks)}`,
  );

  const failOpen = allowedToolNames({ id: 'x', label: 'x' }, ALL_TOOLS, []);
  check(
    '[allowedToolNames 对认不清的阶段 fail-open 全部放行]',
    failOpen.length === ALL_TOOLS.length,
    `放行 ${failOpen.length} / ${ALL_TOOLS.length}`,
  );

  let nullPhaseThrew = null;
  let nullPhaseResult = null;
  try {
    nullPhaseResult = allowedToolNames(null, ALL_TOOLS, PROTECT);
  } catch (error) {
    nullPhaseThrew = error;
  }
  check(
    '[allowedToolNames 对 null 阶段不抛错且返回保护名单]',
    nullPhaseThrew === null && missingFrom(nullPhaseResult || [], PROTECT).length === 0,
    nullPhaseThrew ? `抛错：${nullPhaseThrew.message}` : `实际：${JSON.stringify(nullPhaseResult)}`,
  );

  let nullToolsThrew = null;
  let nullToolsResult = null;
  try {
    nullToolsResult = allowedToolNames(phaseById('debug'), null, PROTECT);
  } catch (error) {
    nullToolsThrew = error;
  }
  check(
    '[allowedToolNames 对 null 工具表不抛错且仍返回保护名单]',
    nullToolsThrew === null && missingFrom(nullToolsResult || [], PROTECT).length === 0,
    nullToolsThrew ? `抛错：${nullToolsThrew.message}` : `实际：${JSON.stringify(nullToolsResult)}`,
  );
}

/* ---------- 5. normalizePhases：配置坏了不炸 ---------- */

{
  const fromNull = normalizePhases(null);
  check(
    '[normalizePhases 对 null 返回内置默认表]',
    Array.isArray(fromNull.phases) && fromNull.phases.length === DEFAULT_PHASES.length
      && fromNull.phases.every((item, index) => item.id === DEFAULT_PHASES[index].id),
    `实际：${JSON.stringify((fromNull.phases || []).map((item) => item.id))}`,
  );

  check(
    '[normalizePhases 对 null 不算错误]',
    fromNull.error === null,
    `实际 error：${JSON.stringify(fromNull.error)}`,
  );

  let badThrew = null;
  let badResult = null;
  try {
    badResult = normalizePhases({ phases: '这不是数组' });
  } catch (error) {
    badThrew = error;
  }
  check(
    '[normalizePhases 对坏配置返回 error 字符串而不是抛错]',
    badThrew === null && typeof badResult.error === 'string' && badResult.error.length > 0
      && Array.isArray(badResult.phases) && badResult.phases.length === DEFAULT_PHASES.length,
    badThrew ? `抛错：${badThrew.message}` : `实际：${JSON.stringify(badResult.error)}`,
  );

  const custom = normalizePhases([
    { id: 'plan', label: '计划', allows: ['read'], hint: '先写计划。', exitWhen: { field: 'phase_complete', equals: 'plan' } },
  ]);
  check(
    '[normalizePhases 支持整体替换自定义阶段表]',
    custom.error === null && custom.phases.length === 1 && custom.phases[0].id === 'plan',
    `实际：${JSON.stringify(custom)}`,
  );

  const withBadEntry = normalizePhases([
    { id: 'plan', allows: ['read'] },
    { label: '没有 id 的坏条目' },
    '字符串条目',
  ]);
  check(
    '[normalizePhases 丢掉缺 id 的坏条目并给出 error]',
    withBadEntry.phases.length === 1 && withBadEntry.phases[0].id === 'plan'
      && typeof withBadEntry.error === 'string' && withBadEntry.error.length > 0,
    `实际：${JSON.stringify(withBadEntry)}`,
  );

  const emptyAllows = normalizePhases([{ id: 'plan', allows: [] }]);
  check(
    '[normalizePhases 把空 allows 按全部放行兜底]',
    emptyAllows.phases.length === 1 && emptyAllows.phases[0].allows.includes('*'),
    `实际：${JSON.stringify(emptyAllows.phases[0] && emptyAllows.phases[0].allows)}`,
  );

  const badExit = normalizePhases([{ id: 'plan', allows: ['read'], exitWhen: { equals: 'plan' } }]);
  check(
    '[normalizePhases 修 exitWhen 不完整的阶段]',
    badExit.phases.length === 1
      && badExit.phases[0].exitWhen.field === 'phase_complete'
      && badExit.phases[0].exitWhen.equals === 'plan'
      && typeof badExit.error === 'string',
    `实际：${JSON.stringify(badExit.phases[0] && badExit.phases[0].exitWhen)}`,
  );

  const before = JSON.stringify(DEFAULT_PHASES);
  normalizePhases([{ id: 'plan', allows: ['read'], hint: '改我' }]);
  const after = JSON.stringify(DEFAULT_PHASES);
  check(
    '[normalizePhases 不污染内置默认表]',
    before === after,
  );
}

/* ---------- 6. initialPhase：拿当前阶段 ---------- */

{
  check(
    '[initialPhase 对空状态返回 triage]',
    initialPhase(null) === 'triage' && initialPhase({}) === 'triage' && initialPhase(undefined) === 'triage',
    `实际：${JSON.stringify([initialPhase(null), initialPhase({}), initialPhase(undefined)])}`,
  );

  check(
    '[initialPhase 读到状态里的阶段 id]',
    initialPhase({ phase: 'debug' }) === 'debug' && initialPhase('implement') === 'implement',
    `实际：${JSON.stringify([initialPhase({ phase: 'debug' }), initialPhase('implement')])}`,
  );
}

/* ---------- 7. 纯函数与导出面 ---------- */

{
  const source = readFileSync(new URL('../lib/phases.js', import.meta.url), 'utf8');
  const codeLines = source
    .split('\n')
    .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
    .join('\n');
  const hasImport = /^\s*import\s/m.test(codeLines);
  const hasRequire = /\brequire\s*\(/m.test(codeLines);
  const hasNodeBuiltin = /node:[a-z_]+/i.test(codeLines);
  const hasEnv = /process\s*\.\s*env/.test(codeLines);
  check(
    '[纯函数：模块源码没有 import 宿主依赖、不读环境变量]',
    !hasImport && !hasRequire && !hasNodeBuiltin && !hasEnv,
    `import=${hasImport} require=${hasRequire} node 内置=${hasNodeBuiltin} 读环境变量=${hasEnv}`,
  );

  const exported = Object.keys(phasesModule).sort();
  // task-18 起多了 matchExit（只新增、不删改既有导出）。
  const expected = ['DEFAULT_PHASES', 'advancePhase', 'allowedToolNames', 'initialPhase', 'matchExit', 'normalizePhases', 'readPhaseSignal'].sort();
  check(
    '[导出名齐全且不多不少]',
    JSON.stringify(exported) === JSON.stringify(expected),
    `实际导出：${JSON.stringify(exported)}`,
  );
}

/* ---------- 8. matchExit：两种信号源（显式宣告 + 结构化兜底） ---------- */

{
  // 一张自定义表：每个阶段各自指定「哪个工具的哪个字段」算完成。
  const TABLE = [
    { id: 'plan', label: '计划', allows: ['read'], hint: '先写计划。', exitWhen: { tool: 'team_task_create', field: 'id', equals: '*' } },
    { id: 'build', label: '实现', allows: ['write'], hint: '开始写。', exitWhen: { tool: 'codekg_workflow', field: 'verdict', equals: 'ok' } },
    { id: 'ship', label: '交付', allows: ['ops_bash'], hint: '交付。', exitWhen: { field: 'phase_complete', equals: 'ship' } },
  ];

  const wrongTool = matchExit({ phases: TABLE, current: 'build', toolName: 'team_task_update', value: { verdict: 'ok' } });
  check(
    '[matchExit 工具不匹配时不完成]',
    wrongTool.completed === false && wrongTool.phaseId === null,
    `实际：${JSON.stringify(wrongTool)}`,
  );

  const hit = matchExit({ phases: TABLE, current: 'build', toolName: 'codekg_workflow', value: { verdict: 'ok' } });
  check(
    '[matchExit 工具匹配且字段值相等时完成]',
    hit.completed === true,
    `实际：${JSON.stringify(hit)}`,
  );

  check(
    '[matchExit 完成时 phaseId 是当前阶段 id]',
    hit.phaseId === 'build' && hit.field === 'verdict' && hit.matchedValue === 'ok',
    `实际：${JSON.stringify(hit)}`,
  );

  const wrongValue = matchExit({ phases: TABLE, current: 'build', toolName: 'codekg_workflow', value: { verdict: 'unexpected' } });
  check(
    '[matchExit 字段值不等时不完成]',
    wrongValue.completed === false && wrongValue.phaseId === null,
    `实际：${JSON.stringify(wrongValue)}`,
  );

  const noField = matchExit({ phases: TABLE, current: 'build', toolName: 'codekg_workflow', value: { other: 'ok' } });
  check(
    '[matchExit 字段缺失时不完成]',
    noField.completed === false,
    `实际：${JSON.stringify(noField)}`,
  );

  const wildcardHit = matchExit({ phases: TABLE, current: 'plan', toolName: 'team_task_create', value: { id: 'task-18' } });
  check(
    '[matchExit equals 为 * 时字段存在即完成]',
    wildcardHit.completed === true && wildcardHit.matchedValue === 'task-18',
    `实际：${JSON.stringify(wildcardHit)}`,
  );

  const wildcardMiss = matchExit({ phases: TABLE, current: 'plan', toolName: 'team_task_create', value: { other: 'task-18' } });
  check(
    '[matchExit equals 为 * 时字段缺失即不完成]',
    wildcardMiss.completed === false,
    `实际：${JSON.stringify(wildcardMiss)}`,
  );

  const badValues = [null, 'ok', ['ok'], 42, undefined];
  const badHits = badValues.filter(
    (value) => matchExit({ phases: TABLE, current: 'build', toolName: 'codekg_workflow', value }).completed !== false,
  );
  check(
    '[matchExit value 为 null/字符串/数组/数字/未定义时一律不完成且不抛错]',
    badHits.length === 0,
    `这些值没返回未完成：${JSON.stringify(badHits)}`,
  );

  const explicit = matchExit({ phases: TABLE, current: 'ship', toolName: 'any_tool', value: { phase_complete: 'ship' } });
  check(
    '[matchExit 没有 tool 约束时任何工具的 phase_complete 都算显式宣告]',
    explicit.completed === true && explicit.phaseId === 'ship',
    `实际：${JSON.stringify(explicit)}`,
  );

  const explicitMiss = matchExit({ phases: TABLE, current: 'ship', toolName: 'any_tool', value: { phase_complete: 'other' } });
  check(
    '[matchExit 显式宣告的字段值不等时不完成]',
    explicitMiss.completed === false,
    `实际：${JSON.stringify(explicitMiss)}`,
  );

  const fallbackCurrent = matchExit({ current: '不存在的阶段', toolName: 'team_task_create', value: { id: 'task-18' } });
  check(
    '[matchExit current 认不出时退回默认表的 triage]',
    fallbackCurrent.completed === true && fallbackCurrent.phaseId === 'triage',
    `实际：${JSON.stringify(fallbackCurrent)}`,
  );

  const noTriage = matchExit({ phases: TABLE, current: '不存在的阶段', toolName: 'team_task_create', value: { id: 'task-18' } });
  check(
    '[matchExit 表里没有 triage 时不猜、不完成]',
    noTriage.completed === false && noTriage.phaseId === null,
    `实际：${JSON.stringify(noTriage)}`,
  );

  let emptyThrew = null;
  let emptyResult = null;
  try {
    emptyResult = matchExit();
  } catch (error) {
    emptyThrew = error;
  }
  check(
    '[matchExit 对空参数不抛错且返回未完成]',
    emptyThrew === null && emptyResult && emptyResult.completed === false && emptyResult.phaseId === null,
    emptyThrew ? `抛错：${emptyThrew.message}` : `实际：${JSON.stringify(emptyResult)}`,
  );

  const triageExit = phaseById('triage').exitWhen;
  check(
    '[默认表 triage 的兜底是 team_task_create.id 存在即完成]',
    triageExit.tool === 'team_task_create' && triageExit.field === 'id' && triageExit.equals === '*',
    `实际：${JSON.stringify(triageExit)}`,
  );

  const debugExit = phaseById('debug').exitWhen;
  const implementExit = phaseById('implement').exitWhen;
  check(
    '[默认表 debug 与 implement 的兜底是 codekg_workflow.verdict == ok]',
    debugExit.tool === 'codekg_workflow'
      && debugExit.field === 'verdict'
      && debugExit.equals === 'ok'
      && implementExit.tool === 'codekg_workflow'
      && implementExit.field === 'verdict'
      && implementExit.equals === 'ok',
    `debug=${JSON.stringify(debugExit)}；implement=${JSON.stringify(implementExit)}`,
  );

  const delegateExit = phaseById('delegate').exitWhen;
  check(
    '[默认表 delegate 的兜底是 team_task_update.status == completed]',
    delegateExit.tool === 'team_task_update' && delegateExit.field === 'status' && delegateExit.equals === 'completed',
    `实际：${JSON.stringify(delegateExit)}`,
  );

  const verifyExit = phaseById('verify').exitWhen;
  check(
    '[默认表 verify 保留 phase_complete 显式宣告]',
    !verifyExit.tool && verifyExit.field === 'phase_complete' && verifyExit.equals === 'verify',
    `实际：${JSON.stringify(verifyExit)}`,
  );

  const triageDone = matchExit({ current: 'triage', toolName: 'team_task_create', value: { id: 'task-19' } });
  check(
    '[matchExit 用默认表时 triage 的 team_task_create.id 兜底生效]',
    triageDone.completed === true && triageDone.phaseId === 'triage',
    `实际：${JSON.stringify(triageDone)}`,
  );

  const verifyDone = matchExit({ current: 'verify', toolName: 'codekg_workflow', value: { verdict: 'ok' } });
  check(
    '[matchExit 用默认表时 verify 只认 phase_complete 不认 codekg_workflow.verdict]',
    verifyDone.completed === false,
    `实际：${JSON.stringify(verifyDone)}`,
  );

  // 兜底信号不能被 normalizePhases 抹掉：抹掉就退化成「任何工具都算」，门控会误推进。
  const normalized = normalizePhases([
    { id: 'plan', allows: ['read'], exitWhen: { tool: 'team_task_create', field: 'id', equals: '*' } },
  ]);
  const normalizedExit = normalized.phases[0].exitWhen;
  check(
    '[normalizePhases 不会把 exitWhen 里的 tool 约束抹掉]',
    normalizedExit.tool === 'team_task_create' && normalizedExit.field === 'id' && normalizedExit.equals === '*',
    `实际：${JSON.stringify(normalizedExit)}`,
  );
}

finish('verify-phases');
