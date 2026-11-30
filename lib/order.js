/**
 * lib/order.js — 开发流程的顺序提示（纯逻辑，零 IO，**只提示、永不拦截**）
 *
 * 这一层只回答一个问题：模型这次的动作顺序对不对？如果不对，**提醒一句**该怎么走，
 * 但动作照放行 —— 拦下来会直接废掉会话（真事故：工具被收窄后 write/edit 一起消失，
 * 会话当场失去行动能力）。所以这一层永远只产出「提示文本」，由调用方决定塞到哪。
 *
 * 为什么这样设计：
 *   1. **每条规则只提醒一次**：同一个会话里反复说同一件事就是唠叨，模型会学会无视提示。
 *      所以命中过的规则会被记进 state，之后不再重复。
 *   2. **规则只认「见过什么」，不猜「为什么」**：本层只看工具名和参数，看不到模型意图。
 *      任何拿不准的输入都按「没做过」处理 —— 宁可多提醒一次，也不要漏掉一次流程断点。
 *   3. **状态是普通对象**：state 只有一个纯 JSON 可序列化的结构（seen 标志位 + hinted 标志位 +
 *      待发提示队列），便于随会话一起存下来、也能整份序列化排查。
 *   4. **任何输入都不抛错**：state 为 null、事件不是对象、args 不是对象 —— 一律静默 no-op。
 *      提示层抛错没有意义，只会把会话带崩。
 *
 * @module dsh-dynamic-tools/order
 */

/** 规则 id：每条规则在每个 state 里最多提示一次。 */
const RULE_BASELINE_BEFORE_EDIT = 'baseline-before-edit';
const RULE_BASELINE_BEFORE_CLOSE = 'baseline-before-close';
const RULE_TASK_BEFORE_DISPATCH = 'task-before-dispatch';
const RULE_INTAKE_BEFORE_PLUGIN_WRITE = 'intake-before-plugin-write';

/** 四条规则各自的提示文本（原文照发，不改写 —— 提示是给模型看的，一句话讲清做法）。 */
const HINTS = Object.freeze({
  [RULE_BASELINE_BEFORE_EDIT]: '提示（不拦）：改代码前通常先 codekg_workflow(action="start") 拍基线，否则完工时 codekg_workflow(action="finish") 会因为没基线出不了结论。',
  [RULE_BASELINE_BEFORE_CLOSE]: '提示（不拦）：这次 finish 之前没拍过基线，verdict 会是 unknown。下次先 start 再 finish。',
  [RULE_TASK_BEFORE_DISPATCH]: '提示（不拦）：派活前通常先 team_task_create 写清目标与验收，干完再派一个只读子代理复核。',
  [RULE_INTAKE_BEFORE_PLUGIN_WRITE]: '提示（不拦）：改插件源码前通常先 intake_elicit + intake_card，把口径记下来再动手。',
});

/** 会改文件的工具名。 */
const WRITE_TOOLS = new Set(['write', 'edit']);

/** 会派活的工具名。 */
const DISPATCH_TOOLS = new Set(['subagent', 'subagent_fork']);

/**
 * 判断一个路径是不是落在插件目录里。
 *
 * 口径：把反斜杠归一成斜杠后按路径段判断，等价于「包含 /plugins/ 或 \plugins\」，
 * 另外覆盖相对路径写法（plugins/...）。命中任一即算插件源码。
 * @param {unknown} value 候选路径
 * @returns {boolean}
 */
function isPluginPath(value) {
  if (typeof value !== 'string' || !value) return false;
  const normalized = value.replace(/\\/g, '/');
  return normalized.split('/').includes('plugins');
}

/**
 * 把传入的 state 补齐成内部形状（缺字段就地补上）。
 * @param {unknown} state 会话状态
 * @returns {Record<string, any> | null} 可用的 state；不是对象时返回 null
 */
function ensureState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
  if (!state.seen || typeof state.seen !== 'object' || Array.isArray(state.seen)) state.seen = {};
  if (!state.hinted || typeof state.hinted !== 'object' || Array.isArray(state.hinted)) state.hinted = {};
  if (!Array.isArray(state.hints)) state.hints = [];
  return state;
}

/**
 * 建一个空的顺序状态。
 *
 * 形状（纯 JSON，可整份序列化）：
 * - `seen`   —— 本会话「见过什么」的标志位
 * - `hinted` —— 每条规则是否已经提示过
 * - `hints`  —— 待发提示队列
 *
 * @returns {{seen: Record<string, boolean>, hinted: Record<string, boolean>, hints: string[]}}
 */
export function createOrderState() {
  return {
    seen: {
      codekgWorkflow: false, // 见过 codekg_workflow（不管什么 action）
      baselineStart: false, // 见过 codekg_workflow(action="start")
      codekgFinish: false, // 见过 codekg_workflow(action="finish")
      teamTaskCreate: false, // 见过 team_task_create
      intakeCard: false, // 见过 intake_card
      intakeElicit: false, // 见过 intake_elicit
    },
    hinted: {
      [RULE_BASELINE_BEFORE_EDIT]: false,
      [RULE_BASELINE_BEFORE_CLOSE]: false,
      [RULE_TASK_BEFORE_DISPATCH]: false,
      [RULE_INTAKE_BEFORE_PLUGIN_WRITE]: false,
    },
    hints: [],
  };
}

/**
 * 命中规则时把提示推进待发队列；同一条规则在同一个 state 里只推一次。
 * @param {Record<string, any>} state 会话状态
 * @param {string} rule 规则 id
 * @param {boolean} fired 这次是否命中
 */
function pushHint(state, rule, fired) {
  if (!fired) return;
  if (state.hinted[rule]) return;
  state.hinted[rule] = true;
  state.hints.push(HINTS[rule]);
}

/**
 * 观察一次工具调用，更新「见过什么」并判断有没有需要提醒的顺序问题。
 *
 * **永不抛错**：state 为 null、事件不是对象、args 不是对象 —— 静默 no-op。
 *
 * @param {unknown} state 由 createOrderState 建的会话状态（就地更新）
 * @param {unknown} event 事件，形如 `{tool: string, args?: object}`
 * @returns {void}
 */
export function observeToolCall(state, event) {
  const target = ensureState(state);
  if (!target) return;
  if (!event || typeof event !== 'object' || Array.isArray(event)) return;

  const tool = typeof event.tool === 'string' ? event.tool.trim() : '';
  const args = event.args && typeof event.args === 'object' && !Array.isArray(event.args) ? event.args : {};

  // ① 先记「见过什么」。codekg_workflow 的 action 只从 args.action 取；
  //    取不到就既不算 start 也不算 finish，只记「见过这个工具」。
  if (tool === 'codekg_workflow') {
    target.seen.codekgWorkflow = true;
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    if (action === 'start') target.seen.baselineStart = true;
    if (action === 'finish') target.seen.codekgFinish = true;
  } else if (tool === 'team_task_create') {
    target.seen.teamTaskCreate = true;
  } else if (tool === 'intake_card') {
    target.seen.intakeCard = true;
  } else if (tool === 'intake_elicit') {
    target.seen.intakeElicit = true;
  }

  // ② 再判四条规则（各判各的，命中几条就推几条提示）。
  const isWrite = WRITE_TOOLS.has(tool);
  const action = typeof args.action === 'string' ? args.action.trim() : '';
  const targetPath = args.file_path ?? args.path;

  pushHint(target, RULE_BASELINE_BEFORE_EDIT, isWrite && !target.seen.baselineStart);
  pushHint(target, RULE_BASELINE_BEFORE_CLOSE, tool === 'codekg_workflow' && action === 'finish' && !target.seen.baselineStart);
  pushHint(target, RULE_TASK_BEFORE_DISPATCH, DISPATCH_TOOLS.has(tool) && !target.seen.teamTaskCreate);
  pushHint(target, RULE_INTAKE_BEFORE_PLUGIN_WRITE, isWrite && isPluginPath(targetPath) && !target.seen.intakeCard);
}

/**
 * 取出并清空待发提示。
 *
 * `options.orderHints` 为 false 时直接返回空数组，**且不清空队列** ——
 * 关掉提示不等于丢掉已经攒下的提示。
 *
 * @param {unknown} state 由 createOrderState 建的会话状态
 * @param {{orderHints?: boolean}} [options] 选项；orderHints 默认 true
 * @returns {string[]} 待发提示文本
 */
export function drainHints(state, options) {
  const target = ensureState(state);
  if (!target) return [];
  const enabled = !(options && typeof options === 'object' && options.orderHints === false);
  if (!enabled) return [];
  if (!Array.isArray(target.hints)) return [];
  const out = target.hints.slice();
  target.hints.length = 0;
  return out;
}

/**
 * 汇报「这一步的流程已经走到哪」，给状态工具用。
 *
 * 四个维度用英文 id 表示：
 * - `baseline` —— 拍过基线（codekg_workflow(action="start")）
 * - `dispatch` —— 建过任务单（team_task_create）
 * - `intake`   —— 走过需求质询（intake_elicit 或 intake_card 任一）
 * - `close`    —— 收过口（codekg_workflow(action="finish")）
 *
 * @param {unknown} state 由 createOrderState 建的会话状态
 * @returns {{done: string[], pending: string[]}} 已做与未做的维度 id
 */
export function describeProgress(state) {
  const source = state && typeof state === 'object' && state.seen && typeof state.seen === 'object' ? state.seen : {};
  const done = [];
  const pending = [];
  const mark = (id, finished) => {
    if (finished) done.push(id);
    else pending.push(id);
  };
  mark('baseline', Boolean(source.baselineStart));
  mark('dispatch', Boolean(source.teamTaskCreate));
  mark('intake', Boolean(source.intakeCard || source.intakeElicit));
  mark('close', Boolean(source.codekgFinish));
  return { done, pending };
}
