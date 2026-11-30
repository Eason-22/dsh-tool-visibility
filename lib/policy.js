/**
 * lib/policy.js — 「常驻 / 按需」名单的判定层（纯逻辑，零 IO）
 *
 * 这一层只回答一个问题：给定「这次请求里有哪些工具」+「统计出来的历史调用数据」，
 * 哪些该留在外面（常驻）、哪些该收起来（按需）。
 *
 * 四条设计约束：
 *   1. **保护名单永远赢**：文件/命令/派活/回答用户/自愈/收口这些工具一旦被收，会话会直接失去行动能力
 *      （本机真实事故：lazy-tools 收窄后 write/edit/subagent 一起消失，会话当场废掉）。判定第一步就跳过它们。
 *   2. **没有数据就不收**：统计数据缺失时一律常驻（fail-safe）。宁可这次不省 token，也不能凭空收掉一个工具。
 *   3. **任何输入都不抛错**：配置写错、统计数据损坏、工具名是空的 —— 全部按「常驻」兜底。
 *   4. **只读**：本文件不写盘、不改状态；落盘与接线在 index.js。
 *
 * @module dsh-dynamic-tools/policy
 */

/**
 * 永不被收起来的工具。命中即常驻，配置里写 dynamic 也压不住它。
 *
 * 分组对应「会话失去它就没法干活」的五条腿：读写文件 / 跑命令 / 派活 / 回答用户 / 自愈与收口。
 */
export const PROTECT_TOOLS = Object.freeze([
  // 本插件自己的入口：tool_search 是取回按需工具的唯一出口，收掉它等于把钥匙锁进箱子。
  // ★ task-9 新增三个元工具（照抄 rpgeeganage/lazy-tool 的 search 模式）：
  //   搜索 / 看 schema / 代理执行 —— 它们是「藏起来也能用」的唯一通路，必须常驻。
  'tool_search',
  'dynamic_tools_status',
  'dynamic_tools_search',
  'dynamic_tools_inspect',
  'dynamic_tools_invoke',

  // 交互与调度
  'ask_user_question',
  'todo_write',
  'skill',

  // 读写文件 / 跑命令（dsh-ops 与内置工具两套名字都护住：换插件不该让会话瘫痪）
  'write',
  'edit',
  'read',
  'ops_bash',
  'ops_inspect_local_file',
  'ops_write_file',
  'ops_edit_file',
  'ops_grep',
  'ops_glob',
  'glob',
  'grep',
  'bash',

  // 派活与团队
  'subagent',
  'subagent_fork',
  'list_agents',
  'send_message',
  'wait_agent',
  'team_task_create',
  'team_task_update',
  'team_task_get',
  'team_task_list',

  // 需求质询与目标契约（工程活的入口与账本，被收掉会让流程直接断在第一环）
  'intake_elicit',
  'intake_ask',
  'intake_card',
  'intake_cards',
  'intake_confirm',
  'goal_declare',
  'goal_status',
  'goal_accept',
  'goal_amend',
  'goal_complete',
  'goal_settle',
  'goal_owe',
  'goal_debts',
  'goal_round',
  'goal_route',
  'goal_ack',
  'goal_history',
  'goal_milestone',
  'goal_contract_claim',
  'goal_settle_queue',
  'get_goal',
  'update_goal',
  'create_goal',

  // 改码前后与派活复核
  'codekg_workflow',
  'debug_start',
  'debug_result',
  'debug_hypothesis',
  'debug_history',

  // 自愈：会话卡住时靠它重启 / 交接，被收掉就只能人工干预
  'continuum_restart',
  'continuum_status',
  'continuum_recover_now',
  'continuum_handoff',
  'continuum_park_goal',

  // 密钥动作：必须是显式点头的事，不该因为「看不见」而变成「用不了」
  'vault_run',
  'vault_approve',
  'vault_list',
].map((name) => name.trim()).filter(Boolean));

/** 保护名单的快速查询表。 */
const PROTECT_SET = new Set(PROTECT_TOOLS);

/** 判定用的默认值（配置里缺哪一项就用哪一项）。 */
export const DEFAULTS = Object.freeze({
  enabled: true,
  narrow: true,
  autoPolicy: true,
  orderHints: true,
  minCalls: 20,
  minSessionRatio: 0.02,
  dataDir: '',
  resident: Object.freeze([]),
  dynamic: Object.freeze([]),
});

/** 粗估 token：中英混排的 JSON 大致 3.5 个字符一个 token。只用于「省了多少」的展示，不参与判定。 */
const CHARS_PER_TOKEN = 3.5;

/**
 * 粗估一段 JSON 文本占多少 token。
 * @param {number} bytes 字符数（不是字节数；对中文会略低估，够展示用）
 * @returns {number}
 */
export function estimateTokens(bytes) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size <= 0) return 0;
  return Math.round(size / CHARS_PER_TOKEN);
}

/** 字符串归一：非字符串/空白一律返回空串，调用方据此跳过。 */
function asName(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 把只有一个 `*` 通配的写法编译成匹配函数。
 * 只支持「结尾一个 *」或「中间一个 *」；不做正则，坏输入一律按字面量匹配。
 * @param {string} pattern
 * @returns {(name: string) => boolean}
 */
export function compilePattern(pattern) {
  const text = asName(pattern);
  if (!text) return () => false;
  if (text === '*') return () => true;
  if (!text.includes('*')) return (name) => name === text;
  const escaped = text
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  let regex;
  try {
    regex = new RegExp(`^${escaped}$`);
  } catch {
    return (name) => name === text;
  }
  return (name) => regex.test(name);
}

/**
 * 把一串名字/通配编译成「是否命中」的判定器。
 * @param {readonly string[] | undefined} patterns
 * @returns {(name: string) => boolean}
 */
export function toMatcher(patterns) {
  const list = Array.isArray(patterns) ? patterns.map(compilePattern).filter(Boolean) : [];
  if (list.length === 0) return () => false;
  return (name) => list.some((match) => match(name));
}

/** 只收非空字符串，去重并 trim；其它类型直接丢弃（配置写坏不该让插件加载失败）。 */
function nameList(raw, label, log) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    if (typeof log?.warn === 'function') log.warn(`dsh-dynamic-tools: ${label} 被忽略（收到 ${typeof raw}）：只接受字符串数组`);
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const name = asName(item);
    if (!name || name.includes(' ')) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** 取一个有限数值；非法时用兜底值。 */
function numberOr(value, fallback, min = 0) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return num < min ? min : num;
}

/**
 * 把插件配置规整成内部形状。**永不抛错**：任何一项写错都只回落默认值。
 * @param {Record<string, unknown>} raw
 * @param {{ warn?: (message: string) => void }} [log]
 * @returns {{enabled: boolean, narrow: boolean, autoPolicy: boolean, orderHints: boolean, minCalls: number, minSessionRatio: number, dataDir: string, resident: string[], dynamic: string[]}}
 */
export function normalizeConfig(raw, log) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: source.enabled !== false,
    narrow: source.narrow !== false,
    autoPolicy: source.autoPolicy !== false,
    orderHints: source.orderHints !== false,
    minCalls: numberOr(source.minCalls, DEFAULTS.minCalls, 0),
    minSessionRatio: Math.min(1, numberOr(source.minSessionRatio, DEFAULTS.minSessionRatio, 0)),
    dataDir: typeof source.dataDir === 'string' ? source.dataDir.trim() : '',
    resident: nameList(source.resident, 'resident', log),
    dynamic: nameList(source.dynamic, 'dynamic', log),
  };
}

/**
 * 把 audit 脚本产出的统计结果整理成判定要用的形状。
 *
 * 传入的 `raw` 形状（tools 是「工具名 -> {calls, sessions}」）：
 * `{ generatedAt, windowDays, totalSessions, tools: { "ops_bash": { calls: 11761, sessions: 210 } } }`
 *
 * 任何一项不认识都当「没有数据」处理 —— 判定层会因此退回「全部常驻」。
 * @param {unknown} raw
 * @returns {{generatedAt: string, windowDays: number, totalSessions: number, tools: Record<string, {calls: number, sessions: number}>} | null}
 */
export function normalizeLearned(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const source = /** @type {Record<string, unknown>} */ (raw);
  const toolsRaw = source.tools;
  if (!toolsRaw || typeof toolsRaw !== 'object') return null;
  const tools = {};
  for (const [key, value] of Object.entries(/** @type {Record<string, unknown>} */ (toolsRaw))) {
    const name = asName(key);
    if (!name || !value || typeof value !== 'object') continue;
    const entry = /** @type {Record<string, unknown>} */ (value);
    const calls = Number(entry.calls);
    const sessions = Number(entry.sessions);
    tools[name] = {
      calls: Number.isFinite(calls) && calls > 0 ? calls : 0,
      sessions: Number.isFinite(sessions) && sessions > 0 ? sessions : 0,
    };
  }
  const totalSessions = Number(source.totalSessions);
  return {
    generatedAt: typeof source.generatedAt === 'string' ? source.generatedAt : '',
    windowDays: Number.isFinite(Number(source.windowDays)) ? Number(source.windowDays) : 0,
    totalSessions: Number.isFinite(totalSessions) && totalSessions > 0 ? totalSessions : 0,
    tools,
  };
}

/**
 * 判定这次请求要把哪些工具收起来。
 *
 * @param {object} input
 * @param {readonly string[]} input.toolNames 这次请求里模型可见的全部工具名
 * @param {ReturnType<typeof normalizeConfig>} input.config 规整后的配置
 * @param {ReturnType<typeof normalizeLearned>} [input.learned] 统计数据（可为 null）
 * @returns {{resident: string[], hidden: Map<string, string>, protectedNames: string[], hiddenCount: number}}
 */
export function decide(input = {}) {
  const config = input.config && typeof input.config === 'object'
    ? { ...DEFAULTS, ...input.config }
    : { ...DEFAULTS };
  const learned = input.learned && typeof input.learned === 'object' ? input.learned : null;
  const names = [];
  const seen = new Set();
  for (const raw of Array.isArray(input.toolNames) ? input.toolNames : []) {
    const name = asName(raw);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }

  const resident = [];
  const hidden = new Map();
  const protectedNames = [];
  const explicitResident = toMatcher(config.resident);
  const explicitDynamic = toMatcher(config.dynamic);
  const totalSessions = learned && learned.totalSessions > 0 ? learned.totalSessions : 0;
  // ★ 守卫：learned 是个对象但**没有 tools 键**（或 tools 不是对象）时，
  //   `learned.tools[name]` 会抛 TypeError。文件头承诺「任何输入都不抛错」，必须兑现。
  //   缺 tools 等价于「没有任何工具的统计数据」——每个工具都算「从没被调用过」。
  const learnedTools = learned
    && learned.tools
    && typeof learned.tools === 'object'
    && !Array.isArray(learned.tools)
    ? learned.tools
    : {};

  for (const name of names) {
    // ① 保护名单永远赢：连显式 dynamic 都压不住它。
    if (PROTECT_SET.has(name)) {
      protectedNames.push(name);
      resident.push(name);
      continue;
    }
    // ② 显式常驻优先于显式按需（用户写了两边时按「留」处理，宁可多留）。
    if (explicitResident(name)) {
      resident.push(name);
      continue;
    }
    // ③ 总开关关掉 = 全部常驻。
    if (config.narrow !== true) {
      resident.push(name);
      continue;
    }
    if (explicitDynamic(name)) {
      hidden.set(name, 'explicit');
      continue;
    }
    // ④ 自动推导：没有统计数据就不收（fail-safe）。
    if (config.autoPolicy !== true || !learned || totalSessions === 0) {
      resident.push(name);
      continue;
    }
    const stat = learnedTools[name];
    if (!stat) {
      hidden.set(name, 'no-usage');
      continue;
    }
    const ratio = stat.sessions / totalSessions;
    if (stat.calls >= config.minCalls || ratio >= config.minSessionRatio) {
      resident.push(name);
      continue;
    }
    hidden.set(name, 'low-usage');
  }

  // `hiddenCount` 是**个数**（不是 token 数）——名字别再写成 savedTokens…，那会误导调用方。
  return { resident, hidden, protectedNames, hiddenCount: hidden.size };
}

/**
 * 给 `dynamic_tools_status` 用的一句话诊断：这份统计数据是怎么来的、够不够新。
 * @param {ReturnType<typeof normalizeLearned>} learned
 * @param {Date} [now]
 */
export function describeLearned(learned, now = new Date()) {
  if (!learned) {
    return { ready: false, text: '还没有统计数据 —— 判定按「全部常驻」处理（不省 token，但绝不误收）。先跑 scripts/audit-tools.mjs。' };
  }
  const at = learned.generatedAt ? new Date(learned.generatedAt) : null;
  const ageHours = at && Number.isFinite(at.getTime()) ? Math.round(((now.getTime() - at.getTime()) / 3600000) * 10) / 10 : null;
  const stale = ageHours !== null && ageHours > 24 * 14;
  return {
    ready: true,
    generatedAt: learned.generatedAt,
    ageHours,
    stale,
    text: `统计于 ${learned.generatedAt || '未知时间'}（窗口 ${learned.windowDays} 天，${learned.totalSessions} 个会话）`
      + (stale ? ' —— 已超过两周，建议重跑 audit-tools.mjs 刷新' : ''),
  };
}
