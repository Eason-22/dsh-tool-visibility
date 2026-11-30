/**
 * lib/phases.js — 阶段门控内核（纯函数，零 IO、零宿主依赖）
 *
 * 这一层只回答一个问题：**当前处在哪个编排阶段，这个阶段该看见哪些工具、该被提示什么。**
 *
 * 四条设计约束（照抄方案文档 `G:/桌面/插件工具编排器方案.md`）：
 *   1. **状态推进只认工具返回的结构化字段**（文档第 19 行：这是整个方案唯一不能妥协的地方）。
 *      本模块只从工具返回的结构化 value 里读 `exitWhen.field` 指定的字段（默认 `phase_complete`），
 *      **不解析自然语言、不从调用顺序推断**。靠提示词让 Agent「自觉报告进度」不可靠，
 *      门禁必须落在机械可校验的证据上。
 *   2. **门控表配置化**（文档第 21 行）：默认表内置，但调用方可以整体替换（`normalizePhases`）。
 *   3. **切换要同时产出「可见集 + 提示」**（文档第 30 行：旧工具移除、新工具与提示同时注入）：
 *      `advancePhase` 一次给出 `{ next, changed, hint }`，`allowedToolNames` 给出该阶段的可见集 ——
 *      接线时把两者一起注入。
 *   4. **保护名单永远赢**：不管哪个阶段，`allowedToolNames` 的返回集必然包含 `protectNames`。
 *      阶段门控是「少给模型看几个工具」，绝不能变成「把会话干活要用的工具藏了」。
 *
 * 两条通用纪律（与 lib/policy.js 同一套口径）：
 *   - **任何输入都不许抛错**：null / 非对象 / 缺字段 → 安全默认（保持当前阶段、signal 为 null、全部放行）。
 *   - **纯函数**：不读磁盘、不碰 ctx、不读环境变量；同一输入永远同一输出。
 *
 * @module dsh-dynamic-tools/phases
 */

/**
 * 内置默认阶段表。**只读**：调用方要改用 `normalizePhases` 拿到自己的副本，不要就地改这份。
 *
 * `allows` 支持三种写法：
 *   - `'*'`：全部可见（不门控）；
 *   - `'team_task_*'`：结尾带 `*` 的前缀匹配；
 *   - `'write'`：完整工具名。
 *
 * `exitWhen` 描述的是「哪个结构化字段的什么值表示**这个阶段已经做完**」：
 * 工具返回 `{ phase_complete: 'debug' }` 表示 debug 阶段做完了 ⇒ **退出 debug、进入表里 debug 的下一项**
 * （方案文档第 26 行：「退出条件：debug 工具返回 phase_complete: debug」），并注入新阶段的提示。
 */
export const DEFAULT_PHASES = Object.freeze([
  Object.freeze({
    id: 'triage',
    label: '分诊',
    // triage = 「还没判断出是什么活」：此时只需要常驻工具（由接线侧无条件保留）
    // + 一个能搜到其它工具的兜底入口。
    // ★ 绝不能写成 ['*']：那会让开局阶段完全不收窄，真机工具表会从几十个弹回 200+，
    //   省 token 的效果整个被吞掉（方案文档第 25 行：TRIAGE 的可见集是「常驻工具 + search_tools」）。
    allows: Object.freeze([
      'dynamic_tools_search',
      'dynamic_tools_inspect',
      'dynamic_tools_invoke',
      'dynamic_tools_status',
      'tool_search',
    ]),
    hint: '先判断这次是什么活：报障、做功能、还是查资料。',
    exitWhen: Object.freeze({ field: 'phase_complete', equals: 'triage' }),
  }),
  Object.freeze({
    id: 'debug',
    label: '排障',
    allows: Object.freeze(['debug_*', 'codekg_*', 'read_image']),
    hint: '先定位根因，不要直接改代码。',
    exitWhen: Object.freeze({ field: 'phase_complete', equals: 'debug' }),
  }),
  Object.freeze({
    id: 'delegate',
    label: '派活',
    allows: Object.freeze(['subagent', 'subagent_fork', 'team_task_*', 'send_message', 'list_agents', 'wait_agent']),
    hint: '优先派活，无依赖的部分并行。',
    exitWhen: Object.freeze({ field: 'phase_complete', equals: 'delegate' }),
  }),
  Object.freeze({
    id: 'implement',
    label: '实现',
    allows: Object.freeze(['write', 'edit', 'ops_bash', 'ops_grep', 'ops_glob', 'ops_inspect_local_file', 'codekg_workflow']),
    hint: '按计划实现；改完必须跑自检。',
    exitWhen: Object.freeze({ field: 'phase_complete', equals: 'implement' }),
  }),
  Object.freeze({
    id: 'verify',
    label: '验收',
    allows: Object.freeze(['read_image', 'ops_bash', 'ops_inspect_local_file', 'codekg_*', 'subagent']),
    hint: '以实测证据为准，不要用推断代替验收。',
    exitWhen: Object.freeze({ field: 'phase_complete', equals: 'verify' }),
  }),
]);

/* ---------- 内部小工具（不导出） ---------- */

/** 只认「非 null 的普通对象」：数组、字符串、数字一律不算。 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 把任意输入收成「字符串数组」：不是字符串的一律丢掉，null 当空数组。 */
function toNameArray(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const item of input) {
    if (typeof item === 'string' && item.trim()) out.push(item.trim());
  }
  return out;
}

/** 深拷贝一份阶段表，调用方改自己的那份，不会污染内置默认表。 */
function clonePhases(phases) {
  return phases.map((phase) => ({
    id: phase.id,
    label: phase.label,
    allows: phase.allows.slice(),
    hint: phase.hint,
    exitWhen: { field: phase.exitWhen.field, equals: phase.exitWhen.equals },
  }));
}

/**
 * 把一个阶段定义修成「能安全使用」的形状。
 *
 * 修的哲学是 **fail-open**：宁可少门控一点，也不能因为配置写错就把工具藏掉。
 * 所以：allows 缺失/为空 → 按「全部放行」兜底；exitWhen 不完整 → 按标准形状兜底。
 */
function repairPhase(raw, id, errors) {
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : id;

  let allows;
  if (Array.isArray(raw.allows)) {
    allows = toNameArray(raw.allows);
    if (allows.length === 0) {
      allows = ['*'];
      errors.push(`阶段 ${id} 的 allows 是空数组，已按「全部放行」兜底`);
    }
  } else {
    allows = ['*'];
    if (raw.allows !== undefined) {
      errors.push(`阶段 ${id} 的 allows 不是数组，已按「全部放行」兜底`);
    }
  }

  const hint = typeof raw.hint === 'string' ? raw.hint : '';

  let exitWhen;
  if (
    isPlainObject(raw.exitWhen)
    && typeof raw.exitWhen.field === 'string'
    && raw.exitWhen.field.trim()
    && raw.exitWhen.equals !== undefined
    && raw.exitWhen.equals !== null
  ) {
    exitWhen = { field: raw.exitWhen.field.trim(), equals: raw.exitWhen.equals };
  } else {
    exitWhen = { field: 'phase_complete', equals: id };
    errors.push(`阶段 ${id} 的 exitWhen 不完整，已按 { field: 'phase_complete', equals: '${id}' } 兜底`);
  }

  return { id, label, allows, hint, exitWhen };
}

/* ---------- 对外 API ---------- */

/**
 * 校验并补默认：把调用方给的阶段表修成一份能安全用的表。
 *
 * 行为约定：
 *   - `null` / `undefined` → 返回内置默认表，`error` 为 null（这不是错误，是「没配」）；
 *   - 不是数组 → 返回内置默认表，并给出 `error` 字符串（**不抛错**）；
 *   - 数组里有坏条目（不是对象 / 缺 id / id 重复）→ 丢掉坏条目、保住好条目，同时给出 `error`；
 *   - 全表都坏 → 退回内置默认表并给出 `error`。
 *
 * @param {unknown} input 调用方给的阶段表（通常来自配置）
 * @returns {{ phases: Array<object>, error: string|null }}
 */
export function normalizePhases(input) {
  if (input === null || input === undefined) {
    return { phases: clonePhases(DEFAULT_PHASES), error: null };
  }

  if (!Array.isArray(input)) {
    return {
      phases: clonePhases(DEFAULT_PHASES),
      error: 'phases 配置必须是一个数组，已退回内置默认表',
    };
  }

  const errors = [];
  const phases = [];

  input.forEach((raw, index) => {
    if (!isPlainObject(raw)) {
      errors.push(`第 ${index + 1} 项不是对象，已丢弃`);
      return;
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id) {
      errors.push(`第 ${index + 1} 项缺 id，已丢弃`);
      return;
    }
    if (phases.some((item) => item.id === id)) {
      errors.push(`第 ${index + 1} 项 id 重复（${id}），已丢弃`);
      return;
    }
    phases.push(repairPhase(raw, id, errors));
  });

  if (phases.length === 0) {
    const detail = errors.length ? `${errors.join('；')}；` : '';
    return {
      phases: clonePhases(DEFAULT_PHASES),
      error: `${detail}阶段表是空的，已退回内置默认表`,
    };
  }

  return { phases, error: errors.length ? errors.join('；') : null };
}

/**
 * 取「这次会话现在处在哪个阶段」。
 *
 * 认得三种输入：字符串、含 `phase` / `phaseId` / `current` / `currentPhase` 字段的对象、其它一律取不到。
 * 取不到就退回内置默认表的第一阶段（triage）。
 *
 * 注意：这里**不判断 id 是否在默认表里**——调用方可能配了自定义阶段表，
 * 这里的任务只是「把状态里的阶段 id 报出来」，不认识就原样报。
 *
 * @param {unknown} state 会话状态
 * @returns {string} 阶段 id
 */
export function initialPhase(state) {
  const raw = extractPhaseId(state);
  return raw || DEFAULT_PHASES[0].id;
}

/** 从会话状态里把阶段 id 掏出来；掏不到返回空串。 */
function extractPhaseId(state) {
  if (typeof state === 'string') return state.trim();
  if (!isPlainObject(state)) return '';
  const candidates = [state.phase, state.phaseId, state.current, state.currentPhase];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

/**
 * 算某个阶段的可见工具集。
 *
 * 三条规矩：
 *   1. **保护名单永远赢**：返回集**必然包含** `protectNames`（哪怕它不在 `allNames` 里、哪怕它跟本阶段无关）。
 *      阶段门控只负责「少给看几个工具」，不能把会话干活要用的工具藏了。
 *   2. **认不清就全放行**：`phase` 不是对象、或者它没有 `allows` 字段 → 返回全部工具（fail-open）。
 *   3. **任何输入都不许抛错**。
 *
 * @param {object|string} phase 阶段对象，或阶段 id（id 只在内置默认表里能解析）
 * @param {string[]} allNames 当前全部工具名
 * @param {string[]} protectNames 保护名单（永远可见）
 * @returns {string[]} 该阶段允许可见的工具名
 */
export function allowedToolNames(phase, allNames, protectNames) {
  const names = toNameArray(allNames);
  const protect = toNameArray(protectNames);
  const allows = resolveAllows(phase);

  const result = [];
  const seen = new Set();
  const push = (name) => {
    if (!seen.has(name)) {
      seen.add(name);
      result.push(name);
    }
  };

  if (allows === null) {
    // 阶段认不清 → 不门控，全部放行（宁可这次不省 token，也不能凭空收掉工具）。
    names.forEach(push);
  } else if (allows.some((item) => item === '*')) {
    names.forEach(push);
  } else {
    const exact = allows.filter((item) => !item.endsWith('*'));
    const prefixes = allows
      .filter((item) => item.endsWith('*') && item.length > 1)
      .map((item) => item.slice(0, -1));
    for (const name of names) {
      if (exact.includes(name) || prefixes.some((prefix) => name.startsWith(prefix))) push(name);
    }
  }

  // ★ 保护名单永远赢：不管上面怎么门控，保护工具一个都不能少。
  protect.forEach(push);

  return result;
}

/**
 * 取某个阶段的 allows 列表；取不到（阶段不认识 / 没有 allows 字段）返回 null（= fail-open 全放行）。
 */
function resolveAllows(phase) {
  if (typeof phase === 'string') {
    const found = DEFAULT_PHASES.find((item) => item.id === phase.trim());
    return found ? found.allows.slice() : null;
  }
  if (!isPlainObject(phase)) return null;
  if (!Array.isArray(phase.allows)) return null;
  return toNameArray(phase.allows);
}

/**
 * 从工具返回的结构化 value 里读出阶段信号。
 *
 * 只认顶层那个结构化字段（默认字段名 `phase_complete`）：
 *   - 读到的必须是**非空字符串**才认；
 *   - `null` / 非对象 / 数组 / 字符串 / 字段缺失 / 字段在深层嵌套里缺失 / 字段不是字符串 → 一律返回 null；
 *   - **绝不抛错**。
 *
 * 这里就是「状态推进只认结构化字段」的落点：自然语言里出现「我搞定了」不算数。
 *
 * @param {unknown} value 工具返回的结构化 value
 * @returns {string|null} 阶段信号（阶段 id），没有就是 null
 */
export function readPhaseSignal(value) {
  if (!isPlainObject(value)) return null;
  const raw = value.phase_complete;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

/**
 * 推进阶段。
 *
 * 语义是「**完成即前进**」（方案文档第 26 行：「退出条件：debug 工具返回 phase_complete: debug」）：
 *   - `signal` 是某个阶段的 id（内置表里 `exitWhen.equals` 恰好也等于这个 id）⇒
 *     **这个阶段已经做完** ⇒ 退出它，进入表里它的**下一项**，`changed = true`，
 *     `hint` 是**新阶段**的提示（进入新阶段要念新阶段的规矩）。
 *   - 完成的正好是表里**最后一项**（内置表是 verify）⇒ 不再前进：`next` 保持当前阶段、
 *     `changed = false`、`hint` 为空串，`reason = 'last-phase'`。
 *   - `signal` 对不上任何阶段 id（乱值 / 自然语言 / null）⇒ **不推进**：
 *     `changed = false`、`next` 保持当前阶段、`hint` 为空串。
 *
 * 「下一项」按 `DEFAULT_PHASES`（或调用方替换后的表）的**数组顺序**取，
 * 不硬编码 if-else 链 —— 自定义表换了顺序也能正确前进。
 *
 * @param {{phases?: Array<object>, current?: string, signal?: string}} input
 * @returns {{next: string, changed: boolean, hint: string, reason: string}}
 */
export function advancePhase({ phases, current, signal } = {}) {
  const table = Array.isArray(phases) && phases.length > 0 ? normalizePhases(phases).phases : clonePhases(DEFAULT_PHASES);
  const fallbackId = table[0] ? table[0].id : DEFAULT_PHASES[0].id;
  const currentId = typeof current === 'string' && current.trim() ? current.trim() : fallbackId;

  const rawSignal = typeof signal === 'string' ? signal.trim() : '';
  if (!rawSignal) {
    return { next: currentId, changed: false, hint: '', reason: 'no-signal' };
  }

  // signal 的含义是「这个阶段做完了」⇒ 用阶段 id 匹配，匹配到就取表里的下一项。
  const index = table.findIndex((item) => isPlainObject(item) && item.id === rawSignal);
  if (index < 0) {
    return { next: currentId, changed: false, hint: '', reason: 'unknown-phase' };
  }

  const nextPhase = table[index + 1];
  if (!nextPhase) {
    // 已经是表里最后一个阶段：没有下一项了，不再前进。
    return { next: currentId, changed: false, hint: '', reason: 'last-phase' };
  }

  if (nextPhase.id === currentId) {
    // 下一项就是当前所在阶段 ⇒ 没有变化，不重复注入提示。
    return { next: currentId, changed: false, hint: '', reason: 'no-change' };
  }

  return {
    next: nextPhase.id,
    changed: true,
    hint: typeof nextPhase.hint === 'string' ? nextPhase.hint : '',
    reason: 'advanced',
  };
}
