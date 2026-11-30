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
 * `exitWhen` 描述的是「哪个结构化字段的什么值表示**这个阶段已经做完**」，有**两种形状**：
 *   - **显式宣告**：`{ field: 'phase_complete', equals: 'debug' }`
 *     任何工具的结果里读到 `phase_complete` 且值等于 `equals`，就算这个阶段做完了。
 *   - **结构化兜底**：`{ tool: 'codekg_workflow', field: 'verdict', equals: 'ok' }`
 *     **只有该工具**的结果里读到 `field` 且值等于 `equals` 才算完成
 *     （`equals: '*'` = 该字段存在即算完成）。
 *     用来兜住「模型不会主动宣告 phase_complete」：兜底信号全部取自那些工具**本来就有的**结构化返回
 *     （codekg_workflow 的 verdict、team_task_update 的 status、team_task_create 的 id），
 *     **不靠调用顺序推断、不认自然语言**（方案文档第 19 行：状态推进只认工具返回的结构化字段）。
 *
 * 阶段做完了 ⇒ **退出该阶段、进入表里它的下一项**（方案文档第 26 行：
 * 「退出条件：debug 工具返回 phase_complete: debug」），并注入新阶段的提示。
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
    // 兜底信号：**建了第一张单 = 已经判断出这是什么活**。
    // 取自 team_task_create 本来就有的结构化返回（id 字段），不依赖模型记得宣告。
    exitWhen: Object.freeze({ tool: 'team_task_create', field: 'id', equals: '*' }),
  }),
  Object.freeze({
    id: 'debug',
    label: '排障',
    allows: Object.freeze(['debug_*', 'codekg_*', 'read_image']),
    hint: '先定位根因，不要直接改代码。',
    // 兜底信号：codekg_workflow 收口本来就返回 verdict（ok = 这一步自检过了）。
    exitWhen: Object.freeze({ tool: 'codekg_workflow', field: 'verdict', equals: 'ok' }),
  }),
  Object.freeze({
    id: 'delegate',
    label: '派活',
    allows: Object.freeze(['subagent', 'subagent_fork', 'team_task_*', 'send_message', 'list_agents', 'wait_agent']),
    hint: '优先派活，无依赖的部分并行。',
    // 兜底信号：team_task_update 本来就返回 status（completed = 活干完了）。
    //
    // ★ task-20 实测（不是猜）：宿主 dsh-tool-agent-team 的 team_task_update 用
    //   `output: jsonOutput(TASK_VIEW_SCHEMA)` ⇒ 它的 value **就是任务视图本身**，
    //   顶层就有 status（枚举 pending/in_progress/completed/deleted），**没有 data 层**。
    //   所以这里读**顶层 status**（depth 0）——改成 data.status 会让 delegate 永远匹配不到。
    //   真正的风险（信封的传输层 status 每个成功工具都满足）由 matchExit 的
    //   「信封形状 ⇒ 深度 0 的 status 不参与匹配」规则挡住，两件事分开管。
    exitWhen: Object.freeze({ tool: 'team_task_update', field: 'status', equals: 'completed', depth: 0 }),
  }),
  Object.freeze({
    id: 'implement',
    label: '实现',
    allows: Object.freeze(['write', 'edit', 'ops_bash', 'ops_grep', 'ops_glob', 'ops_inspect_local_file', 'codekg_workflow']),
    hint: '按计划实现；改完必须跑自检。',
    // 兜底信号：codekg_workflow 收口本来就返回 verdict（ok = 这一步自检过了）。
    exitWhen: Object.freeze({ tool: 'codekg_workflow', field: 'verdict', equals: 'ok' }),
  }),
  Object.freeze({
    id: 'verify',
    label: '验收',
    allows: Object.freeze(['read_image', 'ops_bash', 'ops_inspect_local_file', 'codekg_*', 'subagent']),
    hint: '以实测证据为准，不要用推断代替验收。',
    // 最后一步没有结构化兜底：只能靠显式宣告 phase_complete（显式宣告是唯一能表达「验收通过」的信号）。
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
    exitWhen: cloneExitWhen(phase.exitWhen),
  }));
}

/**
 * 深拷贝一份 exitWhen。
 *
 * ★ 必须把 `tool` 一起带上：它是「只认某个工具的结果」这条约束。丢了它，
 * 兜底信号就退化成「任何工具的结果都算」——门控会在第一个随便什么工具返回时就误推进。
 */
function cloneExitWhen(exitWhen) {
  if (!isPlainObject(exitWhen)) return { field: 'phase_complete', equals: '' };
  const out = { field: exitWhen.field, equals: exitWhen.equals };
  if (typeof exitWhen.tool === 'string' && exitWhen.tool.trim()) out.tool = exitWhen.tool.trim();
  return out;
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
    // ★ 同样要保住 `tool`：自定义表里写了「只认某工具」，修表不能把它抹掉。
    if (typeof raw.exitWhen.tool === 'string' && raw.exitWhen.tool.trim()) {
      exitWhen.tool = raw.exitWhen.tool.trim();
    }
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

/** 在表里按 id 找阶段；找不到返回 null。 */
function findPhaseById(table, id) {
  if (!Array.isArray(table)) return null;
  for (const item of table) {
    if (isPlainObject(item) && item.id === id) return item;
  }
  return null;
}

/**
 * 判定「当前阶段是不是做完了」——读工具返回的**结构化字段**，两种信号源都认。
 *
 * - **显式宣告**（`exitWhen` 没有 `tool`）：任何工具的结果里读到 `field` 且值等于 `equals` 就算完成。
 *   这条是老行为，`verify` 阶段用的就是它（`phase_complete`）。
 * - **结构化兜底**（`exitWhen` 有 `tool`）：**只有该工具**的结果里读到 `field` 且值等于 `equals` 才算完成；
 *   `equals: '*'` = 该字段存在（且是非空字符串）即算完成。
 *
 * 兜底信号全部取自工具**本来就有的**结构化返回（`codekg_workflow.verdict`、`team_task_update.status`、
 * `team_task_create.id`），**不靠调用顺序推断、不认自然语言**（方案文档第 19 行：
 * 状态推进必须由工具返回的结构化字段驱动）。
 *
 * 任何输入异常（null / 非对象 / 字段缺失 / 值不是对象）一律按「没完成」返回，**绝不抛错**。
 *
 * @param {{phases?: Array<object>, current?: string, toolName?: string, value?: unknown}} input
 * @returns {{completed: boolean, phaseId: string|null, field: string, matchedValue: string}}
 */
export function matchExit({ phases, current, toolName, value, data } = {}) {
  const table = Array.isArray(phases) && phases.length > 0 ? phases : DEFAULT_PHASES;

  const wanted = typeof current === 'string' && current.trim() ? current.trim() : '';
  let phase = wanted ? findPhaseById(table, wanted) : null;
  // current 认不出（没给 / 表里没有这个 id）就退回 triage。
  if (!phase) phase = findPhaseById(table, 'triage');

  const exitWhen = phase && isPlainObject(phase.exitWhen) ? phase.exitWhen : null;
  const field = exitWhen && typeof exitWhen.field === 'string' ? exitWhen.field : '';
  const miss = { completed: false, phaseId: null, field, matchedValue: '', depth: null };
  if (!phase || !exitWhen || !field) return miss;

  // exitWhen 限定了工具：只有那个工具的结果算数（别的工具返回同样字段也不算数）。
  if (typeof exitWhen.tool === 'string' && exitWhen.tool.trim()) {
    const name = toolName === undefined || toolName === null ? '' : String(toolName).trim();
    if (exitWhen.tool.trim() !== name) return miss;
  }

  // ★★ 层深（depth）：我们最多看**两层**。
  //   第 0 层 = 工具返回的结构化 value 本身（宿主契约：result.value 就是 execute 的返回对象）。
  //   第 1 层 = value.data —— dsh-ops 发布的 ops_* 工具走投影层，值被包成
  //   `{ status, data }` 信封，真正的负载在 data 里。
  //   `exitWhen.depth` 可以钉死看哪一层（0 / 1）；没写就是「自动」：先看第 0 层，
  //   第 0 层没有这个字段再看第 1 层。
  const wantDepth = exitWhen.depth === 0 ? 0 : exitWhen.depth === 1 ? 1 : 'auto';

  // ★★ 传输层状态**不算**完成信号。
  //   信封形状（value 里有 status、且 data 是对象）时，第 0 层的 `status` 是**传输层**
  //   状态（每个成功的工具都有 completed/ok 之类）——拿它当「阶段完成」等于
  //   「任何一次成功的工具调用都算完成」，那是噪音不是完成信号。
  //   所以信封形状下第 0 层的 status 一律不参与匹配（要匹配就去 data.status）。
  const envelope = isPlainObject(value)
    && isPlainObject(data)
    && Object.prototype.hasOwnProperty.call(value, 'status');

  const layers = wantDepth === 1
    ? [{ depth: 1, source: data }]
    : [{ depth: 0, source: value }, { depth: 1, source: data }];

  for (const layer of layers) {
    // 只读**顶层**字段：工具返回的结构化 value 就在最外层。
    if (!isPlainObject(layer.source)) continue;
    if (!Object.prototype.hasOwnProperty.call(layer.source, field)) continue;
    // 信封的传输层 status 不算（见上）。
    if (layer.depth === 0 && envelope && field === 'status') continue;
    const raw = layer.source[field];
    if (raw === null || raw === undefined) continue;

    const want = exitWhen.equals;
    if (want === '*') {
      // 「该字段存在即算完成」：值必须是非空字符串。
      if (typeof raw !== 'string' || !raw.trim()) continue;
      return { completed: true, phaseId: phase.id, field, matchedValue: raw, depth: layer.depth };
    }

    if (want === undefined || want === null) continue;
    const text = String(raw);
    if (text !== String(want)) continue;
    return { completed: true, phaseId: phase.id, field, matchedValue: text, depth: layer.depth };
  }
  return miss;
}
