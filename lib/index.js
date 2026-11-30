/**
 * lib/index.js — dsh-dynamic-tools 的宿主接线层
 *
 * 这一层只做「接线」，不做判定：
 *   - 判定（谁该常驻、谁该按需）交给 lib/policy.js；
 *   - 检索（按能力找回被收起的工具）交给 lib/search.js；
 *   - 顺序提示（发现跳步时提一句）交给 lib/order.js。
 *
 * 本文件与宿主的四处接触点，以及为什么这么接：
 *
 *   ① `ctx.tools.restrict()` —— 收窄模型可见的工具列表（省 token）。★ **现在走这条**。
 *      ★★ 真机读数钉死了这件事（本宿主版本**没有「组装」环节在跑**）：
 *        三条 assemble 计数与 providerCalls 全为 0，请求头 204 个工具一个没少。
 *        所以 assemble 那条路作废，改成在**会话作用域**上一次性 restrict：
 *        `agent.ctx.tools.restrict({ deny })` —— 宿主自己的用法见
 *        `dsh-subagent/lib/index.js:395`。
 *        作用点：宿主下一轮组装时，dsh-tools 的 provider 读的是 view(scope).visible
 *        （`dsh-tools/lib/index.js:2802` + `:3069`）⇒ 收窄后的清单自然就进去了。
 *      ★★ **必须在会话作用域上调用**：restrict 看的是 scopeOf(this.ctx)，
 *        在插件自己的 ctx 上调会抛「requires a scoped context (agent.ctx)」。
 *      ★★ deny 名单只接受 view(scope).restrictableNames 里的名字（**全局层**的工具），
 *        名字不认识会抛错 —— 所以要先跟 restrictableNames 求交集。
 *      ★★ restrict 求交集、**不可逆** ⇒ deny 名单必须一次算对（来自 policy.json 的判定），
 *        并且必须保留 `narrow:false` 逃生口。
 *
 *      （下面这段 assemble 的说明保留：它记录了**试过并被真机读数证伪**的路子，
 *        免得下一轮又在那上面加东西。）
 *      ★ 真机读数（本插件自己的 boot.json → diagnose.assembleCalls）：挂在全局时
 *      **assembleCalls = 0**，一次都没被叫过 —— 收窄因此从未生效（请求头 199 个
 *      工具、256000 字符，一个没少）。
 *      ⚠️ 但那条 0 **结构上不能证明什么**：boot.json 只在插件启动时写两次
 *      （两处 writeBoot() 都在 apply() 里）⇒ 它是**开机快照**，运行时的计数永远到不了盘上。
 *      运行时读数在 **runtime.json**（每次组装/每次收窄后重写）。
 *      这里**必须 fail-open**：整段包 try/catch，任何异常都原样 `return assembly`。
 *      理由：让会话里的工具「凭空消失」是最严重的事故形态（本机真实事故：
 *      lazy-tools 收窄后 write/edit/subagent 一起不见，会话当场废掉）。
 *      一个字节都不改地放行，比「少省一点 token」重要一万倍。
 *   ② `tools/pre-execute` —— 观察工具调用，只观察、绝不拦截。
 *      这里**永远 `return next()`**：本插件只是「把工具收起来」，没有权力
 *      「因为工具被收起来了所以不许调」。模型凭记忆调了一个被收起的工具时，
 *      正确动作是把它放出来（并记住它），而不是拒绝。
 *
 *   ③ `agent/pre-step` —— 注入一句提示（顺序提示 / tool_search 唤起）。
 *      两个必须照抄的细节：
 *        - 注入的消息**必须带非空 `id`**（用 randomUUID）。缺了这个字段，
 *          宿主会把整场会话判成 corrupt，根本打不开。
 *        - 返回值**必须 spread 原 decision**（`{ ...decision, messages: [...] }`）。
 *          只回 `{ messages }` 会丢掉 decision 里的其它字段，一轮会被拆成多轮。
 *
 *   ④ 三个元工具（search / inspect / invoke）—— 照抄 rpgeeganage/lazy-tool 的
 *      search 模式：上游工具一个都不下发，只留几个元工具。**核心是
 *      `dynamic_tools_invoke`**：它按名字**代理执行**一个当前不在可见清单里的
 *      工具 —— 被收起的工具**不需要回到列表里也能用**。这是「藏起来还能用」的
 *      唯一硬证据，也是本插件不依赖「塞回列表」也能干活的原因。
 *
 * 全链路 fail-open：任何异常都不许让会话卡住或工具消失。每个 handler 自己 try/catch。
 *
 * @module dsh-dynamic-tools
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PROTECT_TOOLS,
  DEFAULTS as POLICY_DEFAULTS,
  normalizeConfig,
  normalizeLearned,
  decide,
  describeLearned,
  estimateTokens,
} from './policy.js';
import { searchTools } from './search.js';
import {
  createOrderState,
  observeToolCall,
  drainHints,
  describeProgress,
} from './order.js';
// ★ 阶段门控内核（task-17 接线用）。这一层是**纯函数**：阶段表、阶段可见集、
//   阶段信号读取、阶段推进都在 lib/phases.js 里；本文件只负责**接线**
//   （把阶段接到收窄、接到提示注入、接到状态工具上）。
import {
  normalizePhases,
  initialPhase,
  allowedToolNames,
  readPhaseSignal,
  advancePhase,
  matchExit,
} from './phases.js';

/** 插件名（宿主靠它加载）。 */
export const name = 'dsh-dynamic-tools';

/**
 * 需要注入的服务：只有 tools（所有工具都挂在 tools 上）。
 *
 * ★ `agents` **故意不进 inject**：`ctx.agents` 只是用来「枚举已经在跑的会话」，
 *   拿不到就退化成「只对新会话生效」，绝不让整个插件因为缺一个服务而加载不了。
 *   会话钩子本身走 `ctx.on('agent/created')`，不需要注入服务。
 */
export const inject = ['tools'];

/**
 * 元工具名：search 模式的常驻入口，永远不许被收起。
 *
 * ★ 照抄 rpgeeganage/lazy-tool 的 search 模式：它只暴露 5 个元工具
 *   （search_tools / inspect_capability / invoke_proxy_tool /
 *    get_proxy_prompt / read_proxy_resource），上游工具一个都不下发。
 *   本插件对应 3 个：搜索 / 看 schema / 代理执行（外加状态工具与旧的 tool_search）。
 */
export const META_TOOLS = Object.freeze([
  'dynamic_tools_search',
  'dynamic_tools_inspect',
  'dynamic_tools_invoke',
]);

/** 配置默认值：与 lib/policy.js 的 DEFAULTS 同形，宿主读它来渲染配置项。 */
export const DEFAULTS = Object.freeze({
  enabled: POLICY_DEFAULTS.enabled,
  narrow: POLICY_DEFAULTS.narrow,
  autoPolicy: POLICY_DEFAULTS.autoPolicy,
  orderHints: POLICY_DEFAULTS.orderHints,
  minCalls: POLICY_DEFAULTS.minCalls,
  minSessionRatio: POLICY_DEFAULTS.minSessionRatio,
  dataDir: POLICY_DEFAULTS.dataDir,
  resident: Object.freeze([]),
  dynamic: Object.freeze([]),
  // ★ 阶段门控（task-17）：
  //   phasesEnabled=false ⇒ 一键关掉门控，完全回到「只有统计收窄」的行为；
  //   phases=[] ⇒ 用内置默认表（triage → debug → delegate → implement → verify）。
  //   给了非空数组 ⇒ **整体替换**内置表（不是追加）。
  phasesEnabled: true,
  phases: Object.freeze([]),
});

/** 保护名单的快速集合（防御性兜底：万一判定层漏了，这里再挡一次）。 */
const PROTECT_SET = new Set(PROTECT_TOOLS);

/** 每个 Agent（= 每个会话）一份状态；取不到 Agent 时回落到进程级默认状态。 */
const states = new WeakMap();

/** 进程级默认状态：没有 Agent 上下文时用它，**不许抛错**。 */
let fallbackState = null;

/**
 * 造一份会话状态。
 * @returns {{activated: Set<string>, catalog: Array<object>, order: object, lastAssemble: object|null, hiddenNames: Set<string>, pendingHints: string[], nudgeSent: boolean}}
 */
function createState() {
  return {
    /** 已取回的工具名：本会话内永久可见（此后不再被收）。 */
    activated: new Set(),
    /** 最近一次 assemble 拿到的完整工具清单（收窄之前的），供 tool_search 检索。 */
    catalog: [],
    /** 顺序提示的状态机（lib/order.js 管）。 */
    order: createOrderState(),
    /** 上一次收窄的结果，给 dynamic_tools_status 展示。 */
    lastAssemble: null,
    /** 当前被收起的工具名：模型凭记忆调了它时，把它放出来。 */
    hiddenNames: new Set(),
    /** 待注入的短提示（一次性唤起）。 */
    pendingHints: [],
    /** 「本次有低频工具未展示」这条唤起**每个会话只发一次**。 */
    nudgeSent: false,
    /** 本会话当前**看得见**的工具名（收窄之后的结果）。 */
    visibleNames: new Set(),
    /** 本会话当前**常驻**的工具名（policy.json 判定 + 保护名单）。 */
    residentNames: new Set(),
    /** 本会话的 assemble 值到底带不带工具数组（false = 收窄降级）。 */
    assembleCarriesTools: null,
    /** 代理执行（dynamic_tools_invoke）的统计：调用数 / 成功数 / 最近一次。 */
    invokeCalls: 0,
    invokeOkCalls: 0,
    lastInvoke: null,
    // ★ 阶段门控（task-17）：
    /** 当前阶段 id。初始 = 阶段表第一项（内置表是 triage）。 */
    phase: initialPhase(null),
    /** 上一次切换阶段的时间（ISO 字符串）；还没切过就是 null。 */
    phaseChangedAt: null,
    /** 已经念过的阶段 id（**每个阶段只念一次**，阶段没变就不重复念，避免唠叨）。 */
    phasePromptShown: new Set(),
    /** 最近一次阶段推进的读数（signal / next / reason / 时间）。 */
    lastPhaseChange: null,
  };
}

/**
 * 取某个 Agent 的状态；没有 Agent（或 Agent 不是对象）时用进程级默认状态。
 * @param {unknown} agent
 * @returns {ReturnType<typeof createState>}
 */
function stateOf(agent) {
  if (agent !== null && (typeof agent === 'object' || typeof agent === 'function')) {
    let state = states.get(agent);
    if (state === undefined) {
      state = createState();
      states.set(agent, state);
    }
    return state;
  }
  if (fallbackState === null) fallbackState = createState();
  return fallbackState;
}

/**
 * 把宿主的 logger 包成两个安全的方法：宿主没有 logger 时也不许炸。
 * @param {any} ctx
 */
function makeLogger(ctx) {
  const logger = ctx?.logger;
  return {
    warn(message) {
      try {
        if (typeof logger?.warn === 'function') logger.warn(message);
      } catch { /* ignore：记日志失败不许反过来影响主流程 */ }
    },
    info(message) {
      try {
        if (typeof logger?.info === 'function') logger.info(message);
        else if (typeof logger?.log === 'function') logger.log(message);
      } catch { /* ignore */ }
    },
  };
}

/**
 * 读插件版本号；读不到就用 '0.0.0'（不许因此让插件加载失败）。
 * @returns {string}
 */
function readVersion() {
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
  } catch { /* ignore */ }
  return '0.0.0';
}

/**
 * 算数据目录：显式配置优先，否则 `<DSH_HOME>/storages/dsh-dynamic-tools`（**不带 profile 子目录**）。
 *
 * ★ 为什么**不再拼 profile 子目录**：
 *   宿主进程里 `DSH_PROFILE` 不可靠（真机上根本没设），统计脚本与插件各拼一份
 *   profile 目录，就会出现「统计写 desktop/、插件读 default/」这种**静默失配** ——
 *   症状是「统计跑完了，插件一 token 没省」（插件读不到统计 → 判定层退回「全部常驻」）。
 *   两边统一用同一个绝对路径，这类失配就不存在了。
 *
 * @param {{dataDir?: string}} config
 * @returns {string}
 */
function resolveDataDir(config) {
  const explicit = typeof config?.dataDir === 'string' ? config.dataDir.trim() : '';
  if (explicit) return explicit;
  const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
  return path.join(home, 'storages', 'dsh-dynamic-tools');
}

/**
 * 原子写 JSON：先写 .tmp 再 rename。写失败只 warn，**不许抛错**。
 * @param {string} file
 * @param {unknown} value
 * @param {{warn: (m: string) => void}} log
 */
function writeJsonAtomic(file, value, log) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 写 ${file} 失败（已忽略）：${String(error)}`);
  }
}

/**
 * 读统计数据；坏了就当没有（判定层会因此退回「全部常驻」，绝不误收）。
 *
 * 查找顺序（**正式位置在前，旧位置只作保底**）：
 *   ① `<dataDir>/policy.json`               —— 正式位置（scripts/audit-tools.mjs 就写这里）
 *   ② `<dataDir>/<DSH_PROFILE>/policy.json` —— 旧版带 profile 子目录的位置（保底兼容）
 *   ③ `<dataDir>/desktop/policy.json`       —— 旧版真机实际用过的那份（保底兼容）
 *
 * ★ 保底兼容的意义：**已经跑过统计的机器不用重跑统计就能立刻省上 token**。
 *   读到旧位置时把来源记进 boot.json 的 `learnedSource`（形如 `legacy-desktop`），
 *   并 warn 一句提醒重跑统计。
 *
 * ★ 读不出来（不存在 / 是坏 JSON / 读失败）一律当「没有统计数据」：
 *   判定层因此退回「全部常驻」——安全，但一 token 不省。
 *
 * @param {string} dataDir
 * @param {{warn: (m: string) => void}} log
 * @returns {{learned: ReturnType<typeof normalizeLearned>, source: string|null}}
 */
function loadLearned(dataDir, log) {
  /** @type {Array<{file: string, source: string}>} */
  const candidates = [];
  const seen = new Set();
  const push = (file, source) => {
    if (seen.has(file)) return;
    seen.add(file);
    candidates.push({ file, source });
  };

  push(path.join(dataDir, 'policy.json'), 'canonical');
  // 旧版带 profile 子目录的位置：DSH_PROFILE 不可靠，所以多试几个常见名字。
  const profile = process.env.DSH_PROFILE?.trim();
  if (profile && /^[A-Za-z0-9._-]+$/.test(profile)) {
    push(path.join(dataDir, profile, 'policy.json'), `legacy-${profile}`);
  }
  push(path.join(dataDir, 'desktop', 'policy.json'), 'legacy-desktop');

  for (const candidate of candidates) {
    let exists = false;
    try {
      exists = fs.existsSync(candidate.file);
    } catch {
      exists = false;
    }
    if (!exists) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(candidate.file, 'utf8'));
      const learned = normalizeLearned(raw);
      if (learned === null) {
        log.warn(`dsh-dynamic-tools: ${candidate.file} 形状不认识，当作没有统计数据（全部常驻）`);
        return { learned: null, source: null };
      }
      if (candidate.source !== 'canonical') {
        log.warn(`dsh-dynamic-tools: 统计取自旧位置 ${candidate.file}（${candidate.source}）——重跑 scripts/audit-tools.mjs 会写进正式位置`);
      }
      return { learned, source: candidate.source };
    } catch (error) {
      log.warn(`dsh-dynamic-tools: 读 ${candidate.file} 失败，当作没有统计数据：${String(error)}`);
      return { learned: null, source: null };
    }
  }
  return { learned: null, source: null };
}

/**
 * 把一个工具定义整理成检索用的条目。
 * @param {any} tool
 * @returns {{name: string, description: string, parameters: unknown}|null}
 */
function toCatalogEntry(tool) {
  if (!tool || typeof tool !== 'object') return null;
  const toolName = typeof tool.name === 'string' ? tool.name.trim() : '';
  if (!toolName) return null;
  const description = typeof tool.description === 'string' ? tool.description : '';
  const parameters = tool.parameters ?? tool.inputSchema ?? tool.schema ?? null;
  return { name: toolName, description, parameters };
}

/**
 * 粗估一个工具定义占多少字符（用来估「省了多少 token」）。
 * @param {any} entry
 * @returns {number}
 */
function toolBytes(entry) {
  try {
    const text = JSON.stringify({
      name: entry?.name,
      description: entry?.description,
      parameters: entry?.parameters ?? null,
    });
    return typeof text === 'string' ? text.length : 0;
  } catch {
    return 0;
  }
}

/**
 * 组装一条注入消息。
 *
 * ★ `id` 必须是非空字符串：宿主用它做消息去重/回放，缺了会把整场会话
 *   判成 corrupt、根本打不开（真机踩过）。
 * ★ `source: { kind: 'system' }` 表明这条是系统注入，不是用户说的。
 * @param {string} text
 */
function makeInjectedMessage(text) {
  return {
    role: 'user',
    id: randomUUID(),
    source: { kind: 'system' },
    content: [{ type: 'text', text: String(text) }],
  };
}

/**
 * 「本次有低频工具未展示」的一次性唤起文案。
 *
 * 为什么要有这条：模型看不见被收起的工具，就永远不会想到去取它
 * （工作区规则 docs/model-guidance-first.md 第 3.1 节的实测结论：
 * 触发判据只写进工具 description 会翻车，判据必须每回合在场）。
 * 但每回合都喊一遍就成了噪音，所以**每个会话只喊一次**。
 * 措辞压在一句、约 60 字以内：注入预算只装得下「唤起」，装不下规格。
 * @param {number} count 本次真收起的工具数
 * @returns {string}
 */
function nudgeText(count) {
  return `提示（不拦）：本次有 ${count} 个低频工具未展示，需要时调 tool_search 查一句就能取回（取回后本会话一直可见）。`;
}

/**
 * 从宿主工具注册表兜底取一份清单（最近一次 assemble 没拿到时用）。
 * @param {any} ctx
 * @returns {Promise<Array<{name: string, description: string, parameters: unknown}>>}
 */
async function fallbackCatalog(ctx) {
  try {
    const schemas = ctx?.tools?.schemas?.();
    const list = schemas && typeof schemas.then === 'function' ? await schemas : schemas;
    if (!list) return [];
    const values = Array.isArray(list)
      ? list
      : (list instanceof Map ? [...list.values()] : Object.values(list));
    return values.map(toCatalogEntry).filter((entry) => entry !== null);
  } catch {
    return [];
  }
}

/**
 * 算「被收起的那些工具」占多少字符（用来算省了多少 token）。
 *
 * ★ 口径与 {@link narrowAssembly} 里算 savedTokens 时**完全一样**：
 *   被收起的工具的 schema 字符数 ÷ 3.5（estimateTokens）。
 *   读不到清单时返回 0 —— 上层据此**省掉**「省约 N tokens」这句话，
 *   绝不拿 0 冒充「省了 0 token」。
 * @param {object} runtime
 * @param {object} state 会话状态
 * @param {any} scope 会话作用域（取工具清单用）
 * @returns {number} 字符数
 */
function hiddenToolBytes(runtime, state, scope) {
  try {
    const hidden = state?.hiddenNames;
    if (!(hidden instanceof Set) || hidden.size === 0) return 0;
    const schemas = scopedSchemas(runtime?.ctx, scope);
    if (!Array.isArray(schemas) || schemas.length === 0) return 0;
    let bytes = 0;
    for (const schema of schemas) {
      const name = typeof schema?.name === 'string' ? schema.name.trim() : '';
      if (!name || !hidden.has(name)) continue;
      const entry = toCatalogEntry(schema);
      if (entry === null) continue;
      bytes += toolBytes(entry);
    }
    return bytes;
  } catch {
    // 读不到清单就说读不到（0），绝不影响状态自报。
    return 0;
  }
}

/**
 * 取「上次组装」的真实读数（**只读**：只取已经算好的读数，不改任何判定）。
 *
 * ★ 为什么不能只看 state.lastAssemble：
 *   本宿主版本的 assemble 值不带工具数组 → narrowAssembly 走降级分支，
 *   会话级 lastAssemble 永远是 null → 状态工具只能显示「? ? ?」与「省约 0 tokens」。
 *   真实的「可见 / 保留 / 收起」读数在 runtime.diagnose 里（provider 每轮组装都记）。
 *
 * 来源（按顺序取第一个有真数的）：
 *   1. 会话级 state.lastAssemble —— assemble 带工具数组时才有，三个数与 savedTokens 都是真数。
 *   2. 运行级 runtime.diagnose.lastAssemble —— 同上，但跨会话（runtime.json 里也有这一份）。
 *   3. 本会话当前读数 —— provider 刚算完的 visibleNames（保留）/ hiddenNames（收起）。
 *   4. runtime.diagnose.lastProvider —— provider 每轮组装的全局读数（total / visible / hidden）。
 *   都取不到 → null（渲染成「还没有组装记录」）。
 *
 * @param {object} runtime
 * @param {object} state 会话状态
 * @param {any} scope 会话作用域
 * @returns {{at: string|null, agentId: string|null, visible: number, kept: number, hidden: number, savedTokens: number}|null}
 */
function readAssembleReading(runtime, state, scope) {
  const count = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  const savedFromBytes = () => estimateTokens(hiddenToolBytes(runtime, state, scope));

  for (const record of [state?.lastAssemble ?? null, runtime?.diagnose?.lastAssemble ?? null]) {
    if (!record || typeof record !== 'object') continue;
    const visible = count(record.visible);
    const kept = count(record.kept);
    const hidden = count(record.hidden);
    if (visible === null || kept === null || hidden === null) continue;
    const saved = count(record.savedTokens);
    return {
      at: typeof record.at === 'string' ? record.at : null,
      agentId: typeof record.agentId === 'string' ? record.agentId : null,
      visible,
      kept,
      hidden,
      savedTokens: saved !== null ? saved : savedFromBytes(),
    };
  }

  // ③ 本会话当前读数（provider 每轮组装都算一遍）。
  const kept = state?.visibleNames instanceof Set ? state.visibleNames.size : 0;
  const hidden = state?.hiddenNames instanceof Set ? state.hiddenNames.size : 0;
  if (kept + hidden > 0) {
    return {
      at: null,
      agentId: agentIdOf(scope),
      visible: kept + hidden,
      kept,
      hidden,
      savedTokens: savedFromBytes(),
    };
  }

  // ④ 全局读数（最近一轮组装的）。
  const provider = runtime?.diagnose?.lastProvider;
  const providerKept = count(provider?.visible);
  const providerHidden = count(provider?.hidden);
  if (providerKept !== null && providerHidden !== null) {
    const total = count(provider?.total);
    return {
      at: typeof provider?.at === 'string' ? provider.at : null,
      agentId: null,
      visible: total !== null ? total : providerKept + providerHidden,
      kept: providerKept,
      hidden: providerHidden,
      savedTokens: savedFromBytes(),
    };
  }
  return null;
}

/**
 * dynamic_tools_status 的工具定义（只读，自报状态）。
 * @param {object} runtime
 */
// ★ 宿主 register() 要求 output 为 { schema, render }（见 dsh-tools 校验与 codekg 的 OUTPUT 常量）。
//   这里把已有的 output(裸 schema) + 顶层 render 合成宿主认的形状，业务逻辑一行不动。
function withOutputShape(tool) {
  return { ...tool, output: { schema: tool.output, render: tool.render } };
}

function makeStatusTool(runtime) {
  const { config, log, version, dataDir, learned, learnedSource } = runtime;
  return withOutputShape({
    name: 'dynamic_tools_status',
    description: '自报动态工具插件的当前状态：总开关与收窄开关、名单来源与新鲜度、上次收起了多少工具、省下多少 token、已取回哪些工具、顺序提示进度。不改任何状态，只读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: {
      type: 'object',
      description: '当前状态快照',
      properties: {
        enabled: { type: 'boolean', description: '插件总开关' },
        narrow: { type: 'boolean', description: '是否真的收窄工具列表' },
        orderHints: { type: 'boolean', description: '是否给顺序提示' },
        version: { type: 'string', description: '插件版本' },
        dataDir: { type: 'string', description: '数据目录' },
        learned: { type: 'object', description: '统计数据的来源与新鲜度' },
        learnedSource: { type: 'string', description: '统计取自哪儿：canonical（正式位置）/ legacy-*（旧位置保底）/ 空 = 没有数据' },
        lastAssemble: { type: 'object', description: '上一次收窄的结果' },
        visibleCount: { type: 'number', description: '本会话当前看得见的工具数' },
        hiddenCount: { type: 'number', description: '本会话当前被收起的工具数' },
        residentCount: { type: 'number', description: '本会话当前常驻（放行）的工具数' },
        invokeCalls: { type: 'number', description: 'dynamic_tools_invoke 代理执行的调用次数' },
        invokeOkCalls: { type: 'number', description: '其中成功执行的次数' },
        lastInvoke: { type: 'object', description: '最近一次代理执行的记录' },
        activated: { type: 'array', items: { type: 'string' }, description: '已取回的工具名' },
        order: { type: 'object', description: '顺序提示进度' },
        // ★ 阶段门控（task-17）：当前阶段 / 阶段表长度 / 上次切换时间。
        //   三个字段都声明成**非空**类型（宿主的 schema 校验器不支持 type 数组，
        //   也按声明类型校验取值）—— 没切过时 phaseChangedAt 是空串，不是 null。
        phase: { type: 'string', description: '当前阶段 id' },
        phaseCount: { type: 'number', description: '阶段表长度（门控表有几项）' },
        phaseChangedAt: { type: 'string', description: '上次切换阶段的时间（ISO）；没切过就是空串' },
        phaseInfo: { type: 'object', description: '阶段门控详情：阶段表、上次推进、信号读数' },
        // ★ task-20：三个「不许骗人」的读数。
        // ★ task-20 护栏 1：registrations 的**两态**（没尝试过 = null，尝试了 = {ok,error}）。
        phaseToolRegistration: { type: 'object', description: '阶段宣告工具的注册状态：null = 还没尝试过；{ok,error} = 尝试过了（ok=false 时 error 是原文）' },
        // ★ task-20 护栏 2：阶段信号命中第几层（0 = value，1 = value.data）。
        signalDepth: { type: 'integer', description: '阶段信号命中第几层：0 = result.value，1 = result.value.data；没命中就是空' },
        phaseLastResult: { type: 'object', description: '最近一次工具结果的真实形状（顶层键名）' },
      },
    },
    render: (_args, value) => {
      const status = value ?? {};
      const lines = [];
      lines.push(status.enabled === false
        ? '动态工具：已停用（enabled=false）——工具列表原样呈现，tool_search 也没注册。'
        : '动态工具：已启用。');
      lines.push(`收窄开关 narrow=${String(status.narrow)}，顺序提示 orderHints=${String(status.orderHints)}，版本 ${String(status.version)}。`);
      const learnedInfo = status.learned ?? {};
      lines.push(`名单来源：${typeof learnedInfo.text === 'string' && learnedInfo.text ? learnedInfo.text : '未知'}`);
      // 统计取自哪儿 —— 这一行就是「省没省上 token」的自证。
      const source = typeof status.learnedSource === 'string' && status.learnedSource ? status.learnedSource : '';
      lines.push(source === ''
        ? '统计文件：没读到（判定退回「全部常驻」——一 token 没省）'
        : `统计文件：${source === 'canonical' ? '正式位置' : `旧位置保底（${source}）`}`);
      // ★ 上次组装：只写真数。取不到真数就说「还没有组装记录」——
      //   写问号、或写「省约 0 tokens」，都是拿不知道冒充知道（真机上就这么骗过一轮）。
      const last = status.lastAssemble;
      const countOf = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
      const lastVisible = countOf(last?.visible);
      const lastKept = countOf(last?.kept);
      const lastHidden = countOf(last?.hidden);
      if (lastVisible !== null && lastKept !== null && lastHidden !== null) {
        const saved = countOf(last?.savedTokens);
        // 省 token 的数只写真数：量不出来就不写这一句（不拿 0 冒充「省了 0」）。
        const savedText = saved !== null && (saved > 0 || lastHidden === 0) ? `，省约 ${saved} tokens` : '';
        lines.push(`上次组装：可见 ${lastVisible} 个，保留 ${lastKept} 个，收起 ${lastHidden} 个${savedText}。`);
      } else {
        lines.push('上次组装：还没有组装记录。');
      }
      const activated = Array.isArray(status.activated) ? status.activated : [];
      lines.push(activated.length > 0
        ? `已取回（此后一直可见）：${activated.join(', ')}`
        : '已取回：还没有。');
      // ★ 本会话可见数 / 隐藏数 / 放行数 —— 「省没省上」的第一手读数。
      lines.push(`本会话：可见 ${status.visibleCount ?? 0} 个，常驻 ${status.residentCount ?? 0} 个，收起 ${status.hiddenCount ?? 0} 个。`);
      lines.push(`代理执行（dynamic_tools_invoke）：调用 ${status.invokeCalls ?? 0} 次，成功 ${status.invokeOkCalls ?? 0} 次。`);
      // 顺序进度来自 lib/order.js 的 describeProgress：{ done: string[], pending: string[] }。
      const order = status.order ?? {};
      const done = Array.isArray(order.done) ? order.done : [];
      const pending = Array.isArray(order.pending) ? order.pending : [];
      // 空的一侧写「（无）」——不许出现空括号，也不许出现空串（真机上「已做」后面是空的）。
      const doneText = done.length > 0 ? done.join('、') : '（无）';
      const pendingText = pending.length > 0 ? pending.join('、') : '（无）';
      lines.push(`顺序进度：已做：${doneText}；未做：${pendingText}。`);
      // ★ 阶段门控（task-17）：当前阶段 / 阶段表长度 / 上次切换时间。
      //   取不到就写「还没有切换过」，**不写问号、不拿 0 冒充**。
      const phaseInfo = status.phaseInfo ?? {};
      const phaseLabel = typeof phaseInfo.label === 'string' && phaseInfo.label ? phaseInfo.label : '';
      const phaseText = phaseLabel ? `${phaseLabel}（${String(status.phase ?? '')}）` : String(status.phase ?? '');
      const changedAt = typeof status.phaseChangedAt === 'string' ? status.phaseChangedAt : '';
      lines.push(phaseInfo.enabled === false
        ? '阶段门控：已关闭（phasesEnabled=false）—— 可见集只看统计收窄。'
        : `阶段门控：当前阶段 ${phaseText}，阶段表 ${status.phaseCount ?? 0} 项；上次切换：${changedAt || '还没有切换过'}。`);
      // ★ task-20 护栏 1：把「阶段宣告工具到底注册上没有」直接说出来。
      //   两态：null = 还没尝试过；{ok:true} = 注册成功；{ok:false,error} = 失败 + 原文。
      const toolReg = status.phaseToolRegistration;
      if (toolReg === null || toolReg === undefined) {
        lines.push('阶段宣告工具 dynamic_tools_phase：**还没尝试注册**（registrations 里是 null）。');
      } else if (toolReg.ok === true) {
        lines.push('阶段宣告工具 dynamic_tools_phase 已注册成功。');
      } else {
        lines.push(`阶段宣告工具 dynamic_tools_phase **注册失败**：${toolReg.error || '原因未记录'}`);
      }
      const depth = status.signalDepth;
      if (typeof depth === 'number') {
        lines.push(`阶段信号命中第 ${depth} 层（${depth === 1 ? 'result.value.data（信封里的负载）' : 'result.value（工具返回本身）'}）。`);
      }
      const lastRes = status.phaseLastResult;
      if (lastRes && typeof lastRes === 'object' && lastRes.tool) {
        const vk = Array.isArray(lastRes.valueKeys) ? lastRes.valueKeys.join(',') : '';
        lines.push(`最近一次工具结果（${lastRes.tool}）的 value 顶层键：${vk || '（没有结构化 value）'}`);
      }
      return [{ type: 'text', text: lines.join('\n') }];
    },
    async execute(_args = {}, exec) {
      try {
        const state = stateOf(exec?.agent);
        let progress = {};
        try {
          progress = describeProgress(state.order) ?? {};
        } catch { /* 顺序进度取不到不影响状态自报 */ }
        const last = readAssembleReading(runtime, state, exec?.agent ?? null);
        // ★ 阶段门控状态（task-17）：当前阶段 / 阶段表长度 / 上次切换时间。
        const phaseStatus = phaseStatusOf(runtime, state);
        return {
          enabled: config.enabled,
          narrow: config.narrow,
          orderHints: config.orderHints,
          version,
          dataDir,
          learned: describeLearned(learned, new Date()),
          learnedSource,
          // 必须是对象：宿主会拿 output schema 校验工具返回值，
          // null 会被判成非法（真机：value.lastAssemble must be an object），
          // 于是状态工具整个调用失败，反而读不到任何状态。
          // 三个数取不到就全是 null —— 渲染层据此写「还没有组装记录」，
          // 不再写问号、不再写「省约 0 tokens」。
          lastAssemble: {
            recorded: last !== null,
            at: last?.at ?? null,
            agentId: last?.agentId ?? null,
            visible: last?.visible ?? null,
            kept: last?.kept ?? null,
            hidden: last?.hidden ?? null,
            savedTokens: last?.savedTokens ?? null,
          },
          // ★ 本会话可见数 / 隐藏数 / 放行数（施工单要求 diagnose 段补上这三项）。
          visibleCount: state.visibleNames.size,
          hiddenCount: state.hiddenNames.size,
          residentCount: state.residentNames.size,
          // 代理执行（dynamic_tools_invoke）的读数：被藏起来的工具照样能跑。
          invokeCalls: state.invokeCalls,
          invokeOkCalls: state.invokeOkCalls,
          lastInvoke: state.lastInvoke ?? {},
          activated: [...state.activated],
          order: progress,
          // ★ 阶段门控（task-17）：当前阶段 / 阶段表长度 / 上次切换时间。
          phase: phaseStatus.current,
          phaseCount: phaseStatus.count,
          phaseChangedAt: phaseStatus.changedAt,
          phaseInfo: phaseStatus.info,
          // ★ task-20 护栏 1：registrations 的两态（null = 没尝试过，{ok,error} = 尝试过）。
          phaseToolRegistration: phaseStatus.info?.phaseToolRegistration ?? null,
          // ★ task-20 护栏 2：信号命中第几层（0 = value，1 = value.data）。
          signalDepth: phaseStatus.info?.signalDepth ?? null,
          phaseLastResult: phaseStatus.info?.phaseLastResult ?? null,
        };
      } catch (error) {
        log.warn(`dsh-dynamic-tools: dynamic_tools_status 失败（已忽略）：${String(error)}`);
        // ★ 兜底分支也必须给出阶段字段（schema 声明了就得给值，不许缺）。
        const phaseStatus = phaseStatusOf(runtime, null);
        return {
          enabled: config.enabled,
          narrow: config.narrow,
          orderHints: config.orderHints,
          version,
          dataDir,
          learned: describeLearned(learned, new Date()),
          learnedSource,
          // 兜底分支也必须是对象：null 会被宿主的 output schema 判成非法
          // （真机：value.lastAssemble must be an object）→ 整个状态工具调用失败。
          lastAssemble: {
            recorded: false,
            at: null,
            agentId: null,
            visible: null,
            kept: null,
            hidden: null,
            savedTokens: null,
          },
          visibleCount: state.visibleNames.size,
          hiddenCount: state.hiddenNames.size,
          residentCount: state.residentNames.size,
          invokeCalls: state.invokeCalls,
          invokeOkCalls: state.invokeOkCalls,
          lastInvoke: state.lastInvoke,
          activated: [],
          order: {},
          // ★ 阶段门控（task-17）：兜底分支也必须给这三个字段（schema 声明了就得给值）。
          phase: phaseStatus.current,
          phaseCount: phaseStatus.count,
          phaseChangedAt: phaseStatus.changedAt,
          phaseInfo: phaseStatus.info,
        };
      }
    },
  });
}

/**
 * tool_search 的工具定义：按能力把被收起的工具找回来，并在**本会话内永久激活**。
 * @param {any} ctx
 * @param {object} runtime
 */
function makeSearchTool(ctx, runtime) {
  const { log } = runtime;
  return withOutputShape({
    name: 'tool_search',
    description: [
      '取回当前被收起的工具（低频工具会被动态收起以省 token）。',
      '什么时候用：你想调用某个当前看不见的工具时，先用它把工具找回来。',
      '怎么填：query 写「你要找什么能力」，中英文都行（例如「截图」「发邮件」「查数据库」「压缩 PDF」）。',
      '取回后何时生效：命中的工具在本会话内永久可见，此后不再被收起，下一步就可以直接调用它。',
      '怎么读结果：loaded 是本次取回的工具名列表（没有就是没命中）；results 给出每个工具的匹配理由与 token 估算。',
      '没命中就换更具体的能力词再查一次；本工具只检索、不执行任何操作。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '你要找什么能力，中英文都行' },
      },
      required: ['query'],
    },
    output: {
      type: 'object',
      description: '检索结果与本次取回的工具名',
      properties: {
        ok: { type: 'boolean', description: '是否成功执行了检索' },
        query: { type: 'string', description: '本次查询词' },
        loaded: { type: 'array', items: { type: 'string' }, description: '本次取回的工具名' },
        results: {
          type: 'array',
          description: '每个命中工具的匹配理由与 token 估算',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '工具名' },
              reason: { type: 'string', description: '为什么匹配上了' },
              tokens: { type: 'number', description: '该工具定义大约占多少 token' },
            },
          },
        },
        note: { type: 'string', description: '一句话说明' },
      },
    },
    render: (_args, value) => {
      const result = value ?? {};
      const loaded = Array.isArray(result.loaded) ? result.loaded : [];
      const lines = [];
      if (loaded.length > 0) lines.push(`已取回 ${loaded.length} 个工具：${loaded.join(', ')}`);
      else lines.push(`没有取回任何工具${result.query ? `（查询「${result.query}」）` : ''}`);
      if (typeof result.note === 'string' && result.note) lines.push(result.note);
      for (const item of Array.isArray(result.results) ? result.results : []) {
        if (!item || typeof item.name !== 'string') continue;
        const reason = typeof item.reason === 'string' && item.reason ? `：${item.reason}` : '';
        const tokens = Number.isFinite(item.tokens) ? `（约 ${item.tokens} tokens）` : '';
        lines.push(`- ${item.name}${reason}${tokens}`);
      }
      return [{ type: 'text', text: lines.join('\n') }];
    },
    async execute(args = {}, exec) {
      try {
        const state = stateOf(exec?.agent);
        const query = typeof args?.query === 'string' ? args.query.trim() : '';
        if (!query) {
          return { ok: false, query: '', loaded: [], results: [], note: 'query 是空的：写一句你要找的能力（中英文都行），例如「截图」。' };
        }
        // 先用最近一次 assemble 拿到的清单；拿不到再向宿主兜底要一份。
        let catalog = Array.isArray(state.catalog) ? state.catalog : [];
        if (catalog.length === 0) catalog = await fallbackCatalog(ctx);
        if (catalog.length === 0) {
          return {
            ok: false,
            query,
            loaded: [],
            results: [],
            note: '取不到工具清单（本次还没组装过系统提示，宿主也没给出 schemas()）：等模型跑一轮后再查一次。',
          };
        }
        const hits = searchTools(catalog, query, { limit: 10 });
        const loaded = [];
        const results = [];
        for (const hit of Array.isArray(hits) ? hits : []) {
          if (!hit || typeof hit.name !== 'string' || !hit.name) continue;
          // ★ 取回 = 在本会话内永久激活：此后这个工具不再被收。
          state.activated.add(hit.name);
          loaded.push(hit.name);
          results.push({
            name: hit.name,
            reason: typeof hit.reason === 'string' ? hit.reason : '',
            tokens: estimateTokens(toolBytes(hit)),
          });
        }
        const note = loaded.length > 0
          ? `已取回 ${loaded.length} 个工具，本会话一直可见，下一步可直接调用。`
          : '没命中任何工具：换个更具体的能力词再查一次（例如把「处理文件」改成「压缩 PDF」）。';
        return { ok: true, query, loaded, results, note };
      } catch (error) {
        log.warn(`dsh-dynamic-tools: tool_search 失败（已忽略）：${String(error)}`);
        return {
          ok: false,
          query: typeof args?.query === 'string' ? args.query : '',
          loaded: [],
          results: [],
          note: `检索失败：${String(error)}`,
        };
      }
    },
  });
}

/**
 * 读某个会话作用域当前看得见的工具名（收窄之前的完整清单）。
 *
 * ★ 照抄 rpgeeganage/lazy-tool 的 catalog 概念：目录必须是**这个会话**的
 *   注册表视图（`ctx.tools.schemas(agent)`），不是全局视图 —— 全局视图在
 *   Web/Desktop 上读不到任何面向模型的工具（preset 把它们挂在会话作用域里）。
 * @param {any} ctx
 * @param {any} agent
 * @returns {string[]}
 */
function scopedToolNames(ctx, agent) {
  try {
    const schemas = ctx?.tools?.schemas?.(agent);
    if (!Array.isArray(schemas)) return [];
    const names = [];
    for (const schema of schemas) {
      const name = typeof schema?.name === 'string' ? schema.name.trim() : '';
      if (name) names.push(name);
    }
    return names;
  } catch {
    return [];
  }
}

/**
 * 按 policy.json 的统计算某个会话的「可见清单」。
 *
 * 判定层（lib/policy.js 的 decide）已经保证「保护名单永远赢」，这里再挡一次：
 * 保护工具一个都不许少，已取回（activated）的也不许再收。
 * @param {any} ctx
 * @param {any} agent
 * @param {object} runtime
 * @returns {{names: string[], resident: string[], hidden: Map<string, string>}}
 */
function computeVisibility(ctx, agent, runtime) {
  const names = scopedToolNames(ctx, agent);
  const state = stateOf(agent);
  const decision = decide({ toolNames: names, config: runtime.config, learned: runtime.learned });
  const hidden = new Map();
  for (const [toolName, reason] of decision.hidden) {
    if (PROTECT_SET.has(toolName)) continue;
    if (state.activated.has(toolName)) continue;
    hidden.set(toolName, reason);
  }
  return { names, resident: decision.resident, hidden };
}

/**
 * 收窄一次组装：按「本会话当前的放行集合 + 常驻名单」重算可见清单。
 *
 * ★ fail-open：任何异常都原样 `return assembly`（一个字节都不改地放行）。
 * @param {object} runtime
 * @param {any} agent
 * @param {any} assembly
 * @param {any} context
 * @returns {Promise<any>}
 */
async function narrowAssembly(runtime, agent, assembly, context) {
  try {
    runtime.diagnose.assembleCalls += 1;
    const scope = context?.scope ?? agent;
    const state = stateOf(scope);
    const assemblyTools = assembly && Array.isArray(assembly.tools) ? assembly.tools : null;
    if (assemblyTools === null) {
      // ★ 本宿主版本的 assemble 只带 presentation（没有工具数组）→ 降级。
      //   收窄退化为「不收窄」，但插件其余部分（搜索 / 代理执行）照常工作。
      state.assembleCarriesTools = false;
      runtime.diagnose.assembleCarriesTools = false;
      runtime.diagnose.lastAssemble = {
        at: new Date().toISOString(),
        hasToolsArray: false,
        visible: null,
        kept: null,
        hidden: null,
      };
      return assembly;
    }
    state.assembleCarriesTools = true;
    runtime.diagnose.assembleCarriesTools = true;
    const toolNames = [];
    for (const tool of assemblyTools) {
      const name = typeof tool?.name === 'string' ? tool.name.trim() : '';
      if (name) toolNames.push(name);
    }
    if (toolNames.length === 0) return assembly;

    const decision = decide({ toolNames, config: runtime.config, learned: runtime.learned });
    const hidden = new Map();
    for (const [toolName, reason] of decision.hidden) {
      if (NEVER_HIDDEN.has(toolName)) continue;  // 保护名单 + 我们的元工具都不算「被藏了」
      if (state.activated.has(toolName)) continue;
      hidden.set(toolName, reason);
    }
    // 沿用上一轮已经收起的：它们可能已经从组装清单里消失了（这正是「塞回列表」
    // 没生效时的样子），但「被藏了哪些」这个状态不能被下一轮冲掉。
    for (const toolName of state.hiddenNames) {
      if (PROTECT_SET.has(toolName)) continue;
      if (state.activated.has(toolName)) continue;
      if (!hidden.has(toolName)) hidden.set(toolName, 'previously-hidden');
    }

    // 清单（catalog）存「收窄之前」的完整列表：搜索工具要能从里面找回被收的工具。
    const merged = new Map();
    for (const entry of Array.isArray(state.catalog) ? state.catalog : []) {
      if (entry && typeof entry.name === 'string') merged.set(entry.name, entry);
    }
    for (const entry of assemblyTools.map(toCatalogEntry).filter((item) => item !== null)) {
      merged.set(entry.name, entry);
    }
    state.catalog = [...merged.values()];
    state.residentNames = new Set(decision.resident);
    state.hiddenNames = new Set(hidden.keys());
    state.visibleNames = new Set(toolNames.filter((name) => !hidden.has(name)));

    const kept = assemblyTools.filter((tool) => !hidden.has(tool?.name));
    let savedBytes = 0;
    for (const tool of assemblyTools) {
      if (hidden.has(tool?.name)) savedBytes += toolBytes(tool);
    }
    state.lastAssemble = {
      at: new Date().toISOString(),
      agentId: agentIdOf(scope),
      visible: toolNames.length,
      kept: kept.length,
      hidden: hidden.size,
      savedTokens: estimateTokens(savedBytes),
    };
    runtime.diagnose.lastAssemble = state.lastAssemble;
    // ★ 运行时的读数**当场落盘**：boot.json 只在启动写过一次，
    //   里面的 assembleCalls 永远是 0（那是开机快照，不是运行读数）。
    //   这次组装的读数写到 runtime.json —— 真机重启后读那个文件才知道跑到哪一步。
    writeRuntimeSnapshot(runtime);

    // 一次性唤起：模型看不见被收的工具就永远不会想到去取它。
    if (!state.nudgeSent && hidden.size > 0) {
      state.nudgeSent = true;
      state.pendingHints.push(nudgeText(hidden.size));
    }
    if (kept.length === assemblyTools.length) return assembly;
    return { ...assembly, tools: kept };
  } catch (error) {
    runtime.log.warn(`dsh-dynamic-tools: 收窄工具列表失败（已放行原列表）：${String(error)}`);
    return assembly;
  }
}

/**
 * 读某个会话作用域当前「宿主准备发布」的工具 schema 清单。
 *
 * ★ 用 `ctx.tools.schemas(agent)`（会话作用域视图），不是全局视图 ——
 *   全局视图在 Web/Desktop 上读不到任何面向模型的工具（preset 把它们挂在会话作用域里）。
 * @param {any} ctx
 * @param {any} agent
 * @returns {Array<{name: string}>}
 */
function scopedSchemas(ctx, agent) {
  const schemas = ctx?.tools?.schemas?.(agent);
  if (!Array.isArray(schemas)) return [];
  return schemas.filter((schema) => schema && typeof schema.name === 'string' && schema.name.trim());
}

/**
 * 算某个会话当前「该被收起的工具名」——收起的判定只在这一处做。
 *
 * 判定层（lib/policy.js 的 decide）已经保证「保护名单永远赢」，这里再挡一次：
 * 保护工具一个都不许少，已放行（activated）的也不许再收。
 * @param {any} ctx
 * @param {any} agent
 * @param {object} runtime
 * @param {object} state
 * @returns {{names: string[], hidden: Set<string>, schemas: Array<object>}}
 */
function hiddenNamesFor(ctx, agent, runtime, state) {
  const schemas = scopedSchemas(ctx, agent);
  const names = schemas.map((schema) => schema.name);
  const hidden = new Set();
  if (names.length === 0) return { names, hidden, schemas };
  const decision = decide({ toolNames: names, config: runtime.config, learned: runtime.learned });
  for (const toolName of decision.hidden.keys()) {
    if (NEVER_HIDDEN.has(toolName)) continue;   // 保护名单 + 我们的元工具都不算「被藏了」
    if (state.activated.has(toolName)) continue;
    hidden.add(toolName);
  }
  return { names, hidden, schemas };
}

/**
 * 造「工具声明提供者」：**每轮组装时按当前会话重算可见清单**。
 *
 * ★ 官方入口（cordis_inspect 的 systemPrompt 服务契约）：
 *   `tools(provider: (context: AssembleContext) => ToolProviderResult): () => void`
 *   `ToolProviderResult = { schemas: readonly ToolSchema[], knownNames?: readonly string[] }`
 *   —— provider 在**每次组装**时被调用，`context.scope` 就是那一轮所属的会话。
 *   所以「每轮重算」与「逐步释放」都是天然的：放行过的工具下一轮就出现在清单里。
 *
 * ★ fail-open：provider 抛异常时**返回全部 schema**（一个工具都不许少）。
 *   让会话失去工具比多花一点 token 严重得多。
 * @param {any} ctx
 * @param {object} runtime
 * @param {any} agent 该 provider 所属的会话（注册在会话作用域上）
 */
/**
 * 取一个「可能不存在」的服务。
 *
 * ★ cordis 的硬规矩：**不写进 `inject` 的服务不能用 `ctx.xxx` 直接取**，
 *   否则抛 `cannot get property "xxx" without inject`（真机读数：上一版就是
 *   `ctx.agents` 抛错，把整个 effect（含 provider 注册）一起带坏了）。
 *   `ctx.get(name)` 是可选访问，取不到返回 undefined，不抛。
 * @param {any} ctx
 * @param {string} name
 * @returns {any}
 */
function optionalService(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') {
      const service = ctx.get(name);
      if (service !== undefined && service !== null) return service;
      // strict=false 兜底：strict=true 要求提供方 fiber 处于 active 状态，
      // 否则取不到（真机读数：agents service unavailable）。
      const relaxed = ctx.get(name, false);
      if (relaxed !== undefined && relaxed !== null) return relaxed;
    }
  } catch { /* ignore */ }
  try {
    const service = ctx?.[name];
    if (service !== undefined && service !== null) return service;
  } catch { /* ignore */ }
  return undefined;
}

/**
 * 造「工具声明提供者」：**每轮组装时按当前会话重算可见清单**。
 *
 * ★ 官方入口（cordis_inspect 的 systemPrompt 服务契约）：
 *   `tools(provider: (context: AssembleContext) => ToolProviderResult): () => void`
 *   provider 在**每次组装**时被调用，`context.scope` 就是那一轮所属的会话。
 *   所以「每轮重算」与「逐步放行」都是天然的。
 *
 * ★ ★ **provider 的结果是并集，删不掉东西** —— 这是宿主的事实，不是我们的选择：
 *   宿主自己在 `dsh-tools/lib/index.js:2802` 注册了一个**全局** provider
 *   （`ctx.systemPrompt.tools((context) => this.wireSchemas(context.scope))`），
 *   它每轮发布该作用域 `view(scope).visible` 的**全部**工具（`:2932-2944`）；
 *   而 `SystemPrompt.assemble()` 对多个 provider 的结果是**并集**
 *   （`dsh-system-prompt/lib/index.js:365-378`：`collected.push(...schemas)`）。
 *   → 在这里发布一份「收窄后的清单」只会造成**重复声明**，模型看到的还是一个都没少。
 *   → 真正能让模型少看到工具的，是 `system-prompt/assemble` 的 **waterfall 值**：
 *     `dsh-system-prompt/lib/index.js:395-398` —— assembly 带 `tools`，
 *     waterfall 的返回值就是 agent loop 用来发请求的那份
 *     （`dsh-agent-loop/lib/index.js:1075` 用 `assembly.tools` 建请求头）。
 *     这正是 dsh-lazy-tools 用的机制（`plugins/dsh-lazy-tools-studyzy/src/index.ts:575-587`）。
 *
 * ★ 所以本 provider 的职责是：**每轮按 scope 重算 + 记账**（diagnose）；
 *   真正的裁剪由 {@link narrowAssembly}（assemble waterfall）完成。
 *   `schemas: []` = 不往并集里再加东西（避免重复声明）。
 *
 * ★ fail-open：provider 内部任何异常都不许影响组装（返回空 schemas = 不加不减）。
 * @param {object} runtime
 */
function makeToolProvider(runtime) {
  return (context) => {
    const scope = context?.scope ?? runtime.fallbackScope;
    const state = stateOf(scope);
    try {
      runtime.diagnose.providerCalls += 1;
      const { names, hidden } = hiddenNamesFor(runtime.ctx, scope, runtime, state);
      const resident = names.filter((name) => !hidden.has(name));
      state.hiddenNames = hidden;
      state.residentNames = new Set(resident);
      state.visibleNames = state.residentNames;
      runtime.diagnose.lastProvider = {
        at: new Date().toISOString(),
        scope: scope?.id ?? null,
        total: names.length,
        visible: resident.length,
        hidden: hidden.size,
        protectedKept: names.filter((name) => PROTECT_SET.has(name)).length,
        mechanism: 'assemble-waterfall',
      };
      // schemas 为空 = 不往并集里再加东西（避免重复声明）；knownNames 给出全量名字。
      return { schemas: [], knownNames: names };
    } catch (error) {
      runtime.log.warn(`dsh-dynamic-tools: 工具声明提供者失败（已放行全部工具）：${String(error)}`);
      runtime.diagnose.providerError = String(error);
      return { schemas: [], knownNames: [] };
    }
  };
}

/**
 * 把**运行时**读数写进 runtime.json。
 *
 * ★ 为什么要有这个文件：boot.json 只在插件启动时写两次（apply() 里），
 *   里面的 assembleCalls / providerCalls **永远是开机那一刻的值**（0）。
 *   把它当「运行读数」读会得出完全错误的结论 —— 这一条已经坑过一轮。
 *   runtime.json 每次组装后重写，装的才是**当下**的读数。
 * @param {object} runtime
 */
function writeRuntimeSnapshot(runtime) {
  try {
    writeJsonAtomic(path.join(runtime.dataDir, 'runtime.json'), {
      at: new Date().toISOString(),
      version: runtime.version,
      diagnose: runtime.diagnose,
    }, runtime.log);
  } catch {
    // 读数写不下去也不许影响会话（收窄比读数重要）。
  }
}

/**
 * 记一次代理调用并**立刻**落盘。
 *
 * ★ 为什么要单独写：`dynamic_tools_status` 里那句「代理执行：调用 0 次」不可信 ——
 *   计数只活在内层 state 里，而快照只写 runtime.diagnose，于是永远是 0。
 *   排障时这直接导致「分不清是没调用还是调用失败」。
 */
function recordInvoke(runtime, patch) {
  try {
    const diagnose = runtime.diagnose;
    diagnose.invokeCalls = (diagnose.invokeCalls ?? 0) + 1;
    if (patch.ok) diagnose.invokeOk = (diagnose.invokeOk ?? 0) + 1;
    diagnose.lastInvoke = { at: new Date().toISOString(), ...patch };
    writeRuntimeSnapshot(runtime);
  } catch {
    // 记账失败不许影响代理调用本身。
  }
}

/**
 * 我们自己的工具名（**永远不进 deny 名单**）。
 *
 * ★ 为什么单独钉一份：deny 名单里一旦出现 dynamic_tools_invoke，
 *   模型就再也找不回被收起的工具 —— 插件把自己锁死。
 *   这份名单是**结构上**的保险，与 PROTECT_TOOLS 的内容无关。
 */
const OWN_TOOL_NAMES = new Set([
  'dynamic_tools_search',
  'dynamic_tools_inspect',
  'dynamic_tools_invoke',
  'dynamic_tools_status',
  'dynamic_tools_phase',
  'tool_search',
]);

/**
 * **永远不会被收起**的工具全集 = 内置保护名单 ∪ 我们自己的工具。
 *
 * ★ 为什么要在接线侧再拼一次：
 *   lib/policy.js 的 PROTECT_TOOLS 是**另一个文件**（本单写区只有 lib/index.js），
 *   而我们的元工具**必须**留在模型面前 —— 尤其 dynamic_tools_phase：
 *   它是「宣告阶段完成」的唯一入口，被收掉 = 模型永远换不了阶段。
 *   所以凡是要判断「这个工具是不是被藏了」的地方一律用这个集合，
 *   而不是只看 PROTECT_TOOLS（否则 dynamic_tools_phase 会被算成「按需工具」，
 *   在阶段收窄时被收掉，或者被误判成「模型凭记忆调了被藏的工具」而弹一句废话）。
 */
const NEVER_HIDDEN = new Set([...PROTECT_SET, ...OWN_TOOL_NAMES]);

/**
 * 把一个异常变成**可读原文**（不许只写 '[object Object]'）。
 *
 * ★ 为什么单独抽一个函数：读数里必须能看到「到底抛的什么」。
 *   静默吞掉错误是这一层最不能犯的错（真机上就栽过：插件加载了、boot.json 写了，
 *   三个注册点全失败却一点痕迹都没留下）。
 * @param {unknown} error
 * @returns {string}
 */
function errorText(error) {
  try {
    if (error === null || error === undefined) return String(error);
    if (typeof error === 'string') return error;
    if (typeof error.message === 'string' && error.message) return error.message;
    return String(error);
  } catch {
    return '未知错误';
  }
}

/**
 * 取某个阶段 id 对应的阶段定义。
 *
 * ★ 找不到就回落到 id 字符串：lib/phases.js 对「不认识的阶段」是 fail-open
 *   （全放行），所以阶段表写错**不会**把工具藏掉 —— 宁可这次不门控。
 * @param {object} runtime
 * @param {string} phaseId
 * @returns {object|string}
 */
function phaseDefOf(runtime, phaseId) {
  const table = Array.isArray(runtime?.phases) ? runtime.phases : [];
  const found = table.find((item) => item && typeof item === 'object' && item.id === phaseId);
  return found ?? phaseId;
}

/**
 * 汇总「阶段门控」的状态，给 dynamic_tools_status 用。
 *
 * ★ 三个字段（当前阶段 / 阶段表长度 / 上次切换时间）都声明成**非空**类型：
 *   宿主的 schema 校验器不支持 type 数组（dsh-tools/lib/types/json-schema.js:245
 *   「type arrays are not supported」），写成 `type: ['string','null']` 会让
 *   **整个工具报废**。所以「没切过」用**空串**表达，不写 null。
 * @param {object} runtime
 * @param {object|null} state 会话状态
 * @returns {{current: string, count: number, changedAt: string, info: object}}
 */
function phaseStatusOf(runtime, state) {
  const table = Array.isArray(runtime?.phases) ? runtime.phases : [];
  const current = (typeof state?.phase === 'string' && state.phase.trim())
    ? state.phase.trim()
    : initialPhase(state);
  const def = table.find((item) => item && typeof item === 'object' && item.id === current);
  const label = def && typeof def.label === 'string' ? def.label : '';
  const changedAt = typeof state?.phaseChangedAt === 'string' ? state.phaseChangedAt : '';
  const diagnose = runtime?.diagnose ?? {};
  return {
    current,
    count: table.length,
    changedAt,
    info: {
      enabled: runtime?.phasesEnabled === true,
      current,
      label,
      count: table.length,
      changedAt,
      table: table.map((item) => ({ id: item?.id ?? '', label: item?.label ?? '' })),
      lastChange: state?.lastPhaseChange ?? null,
      // ★ 钩子触发次数：宿主上「工具结果」的钩子到底被叫到了没有，看这个数。
      postExecuteCalls: diagnose.postExecuteCalls ?? 0,
      phaseSignalReads: diagnose.phaseSignalReads ?? 0,
      phaseSignals: diagnose.phaseSignals ?? 0,
      phaseChanges: diagnose.phaseChanges ?? 0,
      phaseToolCalls: diagnose.phaseToolCalls ?? 0,
      // ★ task-20 护栏 1：registrations 的两态（null = 没尝试过，{ok,error} = 尝试过）。
      phaseToolRegistration: diagnose.registrations?.phaseTool ?? null,
      // ★ task-20 护栏 2：信号命中第几层（0 = value，1 = value.data）。
      signalDepth: typeof diagnose.signalDepth === 'number' ? diagnose.signalDepth : null,
      phaseLastResult: diagnose.phaseLastResult ?? null,
      phasesConfigError: runtime?.phasesConfigError ?? null,
    },
  };
}

/**
 * 算一个会话的 deny 名单（**只收全局层的工具**）。
 *
 * ★ 关键约束（宿主源码 dsh-tools/lib/index.js:2991-3005）：
 *   tools.restrict({deny}) 只接受 view(scope).restrictableNames 里的名字 ——
 *   也就是全局层（+ 祖先层）的工具；会话自己那一层注册的工具**收不掉**
 *   （view():3071-3073 把 own 层无条件加进 visible）。
 *   名字不认识会**抛错**，所以名单必须先跟 restrictableNames 求交集。
 *
 * ★ 阶段门控（task-17）：可见集 = **常驻 ∪ 当前阶段 allows ∪ 保护名单**。
 *   常驻来自 lib/policy.js 的 decide()（统计口径，**一个字都没改**）；
 *   阶段允许来自 lib/phases.js 的 allowedToolNames（保护名单无条件并入）；
 *   三者取并集后，剩下��就是本轮要收的。
 *   —— 阶段门控只是**在统计收窄之上再多收一点**，不是另写一套判定。
 *
 * @param {object} runtime
 * @param {any} scopeCtx 会话作用域的 ctx（agent.ctx）
 * @param {any} agent
 * @param {string} [phaseId] 当前阶段 id；不给 = 不做阶段门控
 * @returns {{deny?: string[], total?: number, error?: string}}
 */
function computeDenyList(runtime, scopeCtx, agent, phaseId) {
  const tools = scopeCtx?.tools;
  if (!tools || typeof tools.view !== 'function') {
    return { error: '会话 ctx 上没有 tools 服务' };
  }
  let view = null;
  try {
    view = tools.view(agent);
  } catch (error) {
    return { error: 'tools.view 失败：' + String(error) };
  }
  const restrictable = [...(view?.restrictableNames ?? [])];
  if (restrictable.length === 0) return { error: '没有可收的全局工具' };
  const decision = decide({
    toolNames: restrictable,
    config: runtime.config,
    learned: runtime.learned,
  });

  // ★ 保护名单（内置保护 + 我们自己的工具 + 宿主保留名）永远算「可见」。
  //   allowedToolNames 会把 protectNames **无条件并入**返回集（lib/phases.js 的铁律）。
  const protectNames = [...PROTECT_SET, ...OWN_TOOL_NAMES, 'run_code'];
  // ★ 门控总开关：关掉时**阶段一个字都不参与** ⇒ 完全回到「只有统计收窄」的行为。
  //   （`phasesEnabled:false` 就是这个一键回退口。）
  const phaseAllowed = runtime.phasesEnabled === true
    ? new Set(allowedToolNames(phaseDefOf(runtime, phaseId), restrictable, protectNames))
    : new Set();
  // 可见 = 常驻 ∪ 阶段允许 ∪ 保护名单
  const visible = new Set([...decision.resident, ...phaseAllowed]);
  for (const name of protectNames) visible.add(name);

  const deny = [];
  for (const name of restrictable) {
    if (NEVER_HIDDEN.has(name)) continue;     // 保护名单 + 我们的元工具永不收
    if (name === 'run_code') continue;        // 宿主保留的传输名（restrict 会拒）
    if (visible.has(name)) continue;          // 常驻 ∪ 阶段允许 ⇒ 看得见
    deny.push(name);
  }
  return { deny, total: restrictable.length };
}

/**
 * 对一个会话**一次性**收窄：在会话作用域上 deny 掉非常驻工具。
 *
 * ★ 为什么是 restrict 而不是 assemble：
 *   本宿主版本**没有「组装」环节在跑**（真机读数：三条 assemble 计数与 providerCalls 全 0），
 *   工具表直接从注册表出去。restrict 作用在**会话作用域的可见性**上，
 *   宿主下一轮组装时读到的就是收窄后的清单（dsh-tools 的 provider 读 view(scope).visible）。
 *   参照宿主自己的用法：dsh-subagent/lib/index.js:395
 *   「childCtx.tools.restrict(composition.toolFilter)」。
 *
 * ★★ **阶段切换就是靠 dispose 换一套可见集**（宿主源码 dsh-tools/lib/index.js:446-467）：
 *   `restrict()` 的注释原文写着「@returns the exact disposer that **lifts this
 *   restriction**」；限制只有在**同时存活**时才求交集
 *   （ToolLayer.admits：每一条 restriction 都要放行这个名字）。
 *   所以「先 dispose 旧的、再 restrict 新的」= **换一套**，
 *   而不是「只能越收越紧」。phaseSwitch=true 时走的就是这条路。
 *
 * ★ 任何一步抛错 → 记原文到 runtime.diagnose，并以「**放行全部工具**」收场：
 *   这一轮不收窄（deny 为空），绝不让会话变成「工具全没」。
 *   （本机真实事故：lazy-tools 收窄后 write/edit/subagent 一起不见，会话当场废掉。）
 *
 * @param {object} runtime
 * @param {any} agent
 * @param {string} source 触发来源（写进读数，便于判断哪条路生效）
 * @param {{phaseSwitch?: boolean}} [options] phaseSwitch=true ⇒ 先撤旧收窄再重算
 * @returns {boolean} 是否真的收窄了
 */
function applyRestrict(runtime, agent, source, options = {}) {
  const d = runtime.diagnose;
  const phaseSwitch = options.phaseSwitch === true;
  try {
    // 逃生口：narrow:false 时一个都不收（也不许调 restrict）。
    if (runtime.config.narrow !== true) {
      d.restrictSkipReason = 'narrow 关闭（逃生口）';
      return false;
    }
    if (!agent || typeof agent !== 'object') {
      d.restrictSkipReason = '没有 agent';
      return false;
    }
    // 去重：同一个会话只收一次（restrict 求交集，重复调没有意义）。
    // ★ 阶段切换是**例外**：它就是要换一套可见集，所以要走下面的 dispose 分支。
    if (!phaseSwitch && runtime.restrictedAgents.has(agent)) return false;
    const scopeCtx = agent.ctx;
    if (!scopeCtx) {
      d.restrictSkipReason = 'agent 没有 ctx';
      return false;
    }
    // ★ 必须是**会话作用域上**的 tools：restrict 看的是 scopeOf(this.ctx)，
    //   在插件自己的 ctx 上调会抛「requires a scoped context」。
    const tools = scopeCtx.tools;
    if (!tools || typeof tools.restrict !== 'function') {
      d.restrictSkipReason = '会话 ctx 上没有 tools.restrict';
      return false;
    }

    const state = stateOf(agent);
    const phaseId = state.phase || initialPhase(state);

    // ★ 阶段切换：先撤销上一次的收窄。
    if (phaseSwitch) {
      const prev = runtime.restrictDisposeByAgent.get(agent);
      if (prev) {
        // 先从总表里摘掉，免得插件卸载时重复 dispose。
        const index = runtime.restrictDisposers.indexOf(prev);
        if (index >= 0) runtime.restrictDisposers.splice(index, 1);
        try {
          prev();
          d.phaseRestrictDisposed += 1;
        } catch (error) {
          // ★ 撤不掉就**放行全部工具**（这一轮不收窄），绝不越收越紧。
          runtime.restrictDisposeByAgent.delete(agent);
          runtime.restrictedAgents.delete(agent);
          d.phaseRestrictError = errorText(error);
          d.phaseRestrictErrorAt = new Date().toISOString();
          d.phaseDeny = [];
          d.phaseDenyCount = 0;
          d.restrictSkipReason = '撤销旧收窄失败，已放行全部工具：' + errorText(error);
          runtime.log.warn('dsh-dynamic-tools: 撤销旧收窄失败（已放行全部工具）：' + errorText(error));
          writeRuntimeSnapshot(runtime);
          return false;
        }
      }
      runtime.restrictDisposeByAgent.delete(agent);
      runtime.restrictedAgents.delete(agent);
    }

    const computed = computeDenyList(runtime, scopeCtx, agent, phaseId);
    if (computed.error) {
      // ★ 走到这里说明：旧收窄已被 dispose（上面 phaseSwitch 分支），新收窄**还没建立**。
      //   结果是「放行全部工具」——这是**失败导致的放行**，必须显式标记，
      //   否则读数上会跟「当前阶段本来就该全放行」混为一谈，排查时被误导。
      if (phaseSwitch) {
        d.phaseRestrictError = '算可见集失败，已放行全部工具：' + computed.error;
        d.phaseRestrictErrorAt = new Date().toISOString();
        d.phaseDeny = [];
        d.phaseDenyCount = 0;
        runtime.log.warn('dsh-dynamic-tools: 阶段切换时算可见集失败（已放行全部工具）：' + computed.error);
      } else {
        d.restrictSkipReason = computed.error;
      }
      return false;
    }
    // ★ 这一轮算出来的 deny 名单（读数用；出错时这里是空数组 = 放行全部）。
    d.phaseDeny = computed.deny;
    d.phaseDenyCount = computed.deny.length;
    if (!computed.deny || computed.deny.length === 0) {
      // 没有该收的（无数据 / 全是常驻 / 当前阶段全放行）⇒ 记下来，但**不**标记成已收窄，
      // 这样等数据到位后还能再试一次。
      d.restrictSkipReason = '没有该收的工具（无数据 / 全是常驻 / 当前阶段全放行）';
      d.denyCount = 0;
      d.keptCount = computed.total;
      writeRuntimeSnapshot(runtime);
      return false;
    }
    try {
      const dispose = tools.restrict({ deny: computed.deny });
      runtime.restrictedAgents.add(agent);
      if (typeof dispose === 'function') {
        runtime.restrictDisposers.push(dispose);
        runtime.restrictDisposeByAgent.set(agent, dispose);
      }
      d.restrictApplied += 1;
      d.denyCount = computed.deny.length;
      d.keptCount = computed.total - computed.deny.length;
      d.restrictFailed = null;
      d.restrictSkipReason = null;
      d.lastRestrict = {
        at: new Date().toISOString(),
        agentId: agentIdOf(agent),
        source: String(source ?? ''),
        phase: phaseId,
        denyCount: computed.deny.length,
        keptCount: computed.total - computed.deny.length,
      };
      writeRuntimeSnapshot(runtime);
      return true;
    } catch (error) {
      // restrict 抛错（名字不认识 / 作用域不对）—— 记原文，**不许静默**。
      // ★ 以「放行全部工具」收场：这一轮不收窄，绝不让会话工具全没。
      d.restrictFailed = errorText(error);
      d.restrictSkipReason = 'restrict 调用失败：' + errorText(error);
      d.phaseDeny = [];
      d.phaseDenyCount = 0;
      writeRuntimeSnapshot(runtime);
      runtime.log.warn('dsh-dynamic-tools: tools.restrict 失败（已忽略，不影响会话）：' + errorText(error));
      return false;
    }
  } catch (error) {
    d.restrictSkipReason = '收窄时抛错：' + errorText(error);
    return false;
  }
}

/**
 * 数一个字符串的**码点**个数（不是 UTF-16 长度）。
 *
 * ★ 为什么要专门数：引导文档（docs/model-guidance-first.md 第 3 节）给每回合注入
 *   的上限是「200 码点」。中文一个字就是一个码点，emoji 才是两个 ——
 *   用 String.length 数会把带 emoji 的串算长，用码点才算准。
 * @param {string} text
 * @returns {number}
 */
function countCodePoints(text) {
  try {
    return Array.from(String(text ?? '')).length;
  } catch {
    return 0;
  }
}

/**
 * 造**当前阶段**的短唤起提示（每回合注入通道里放的那一句）。
 *
 * ★ 这句话按 docs/model-guidance-first.md 第 2 节的六条手法写，三条要素一个都不能少：
 *   手法 1「先讲原则，再提要求」→ 先说「工具按阶段释放」；
 *   手法 2「说清后果」→ 说不宣告会怎样（下一阶段的工具一直看不到）；
 *   手法 3「白名单 + 黑名单成对」→ 说清什么时候**不该**宣告。
 *   （第 3 节还规定：长规格不能塞进这一句，规格全部放工具 description。）
 *
 * @param {object} runtime
 * @param {object} state 会话状态
 * @returns {string} 提示原文（空串 = 没有可念的阶段）
 */
function stagePromptText(runtime, state) {
  const info = phaseStatusOf(runtime, state);
  const id = info.current;
  if (!id) return '';
  const label = typeof info.info?.label === 'string' && info.info.label ? info.info.label : id;
  const text = `阶段：${label}(${id})。工具按阶段释放：做完就调 dynamic_tools_phase(complete="${id}") —— 下一阶段的工具只有宣告后才会出现在你面前，不宣告就一直看不到；还没动手或只是想知道有哪些工具时不要调。`;
  if (countCodePoints(text) <= 200) return text;
  // ★ 超长时的兜底：先砍修饰词，**绝不砍「不宣告会怎样」那半句** ——
  //   那是模型唯一能知道「为什么要宣告」的地方，砍了这次引导就白发了。
  return `阶段：${id}。做完就调 dynamic_tools_phase(complete="${id}") —— 下一阶段的工具只有宣告后才会出现，不宣告就一直看不到；还没动手时不要调。`;
}

/**
 * 把「阶段推进」真正落地：记状态 → 按新阶段重应用收窄。
 *
 * ★ 提示**不在这里排**：阶段提示由 agent/pre-step 那条通道按「每阶段只念一次」
 *   的规则现算现注入（见 stagePromptText），不在这里塞进 pendingHints ——
 *   否则同一个阶段的提示会被念两遍。
 *
 * @param {object} runtime
 * @param {any} agent
 * @param {object} state 会话状态
 * @param {{next: string, changed: boolean, hint?: string, reason: string}} advanced
 * @param {string} signal 命中信号（刚完成的那个阶段 id）
 * @param {string} source 来源（读数用）
 */
function applyPhaseSwitch(runtime, agent, state, advanced, signal, source) {
  const d = runtime.diagnose;
  const previousPhase = state.phase;
  state.phase = advanced.next;
  state.phaseChangedAt = new Date().toISOString();
  state.lastPhaseChange = {
    at: state.phaseChangedAt,
    from: previousPhase,
    to: advanced.next,
    signal: signal ?? '',
    reason: advanced.reason,
    source: source ?? '',
  };
  d.phaseChanges += 1;
  // 可见集随阶段流动：dispose 旧收窄 → 按新阶段重算 deny → 重新 restrict。
  if (agent) {
    try {
      applyRestrict(runtime, agent, 'phase:' + advanced.next, { phaseSwitch: true });
    } catch (error) {
      d.phaseRestrictError = errorText(error);
      d.phaseRestrictErrorAt = new Date().toISOString();
    }
  }
  writeRuntimeSnapshot(runtime);
}

/**
 * 记一次**真实工具结果的形状**（顶层键名）。
 *
 * ★ 为什么必须有它：真机读数出现过「phase_signal_reads=61 但 phase_signals=0」——
 *   光看计数根本分不清「字段不存在」还是「字段在更深一层」。把 result / result.value
 *   的顶层键名落到 runtime.diagnose，重启后一眼就能看到真实形状，不必再猜。
 *
 * @param {object} runtime
 * @param {any} exec
 * @param {any} result
 */
function recordResultShape(runtime, exec, result) {
  try {
    const d = runtime.diagnose;
    const toolName = typeof exec?.name === 'string' ? exec.name : '';
    const topKeys = result && typeof result === 'object' && !Array.isArray(result)
      ? Object.keys(result).slice(0, 12)
      : [];
    const value = result?.value;
    const valueKeys = value && typeof value === 'object' && !Array.isArray(value)
      ? Object.keys(value).slice(0, 12)
      : [];
    d.phaseLastResult = {
      at: new Date().toISOString(),
      tool: toolName,
      resultKeys: topKeys,
      valueKeys,
    };
    // 每个工具留一份形状（最多 8 个），方便对照「哪个工具的返回长什么样」。
    if (!d.phaseResultShapes || typeof d.phaseResultShapes !== 'object') d.phaseResultShapes = {};
    const key = toolName || '(unknown)';
    if (!d.phaseResultShapes[key]) {
      d.phaseResultShapes[key] = { at: d.phaseLastResult.at, resultKeys: topKeys, valueKeys };
      const names = Object.keys(d.phaseResultShapes);
      if (names.length > 8) delete d.phaseResultShapes[names[0]];
    }
  } catch {
    // 记形状失败不许影响主流程。
  }
}

/**
 * 观察一次工具结果里的**结构化**阶段信号，必要时推进阶段并重应用收窄。
 *
 * ★ 「状态推进只认结构化字段」是整套方案唯一不能妥协的地方：
 *   **不解析自然语言、不从调用顺序推断**。
 *
 * ★ 两级判定（顺序不能反）：
 *   ① 显式宣告：readPhaseSignal(result.value) 读顶层 `phase_complete`；
 *   ② 结构化兜底：matchExit({phases, current, toolName, value}) ——
 *      用当前阶段自己的 exitWhen 去比对这次工具返回的结构化字段。
 *      ★ matchExit 的 tool 约束是**硬隔离**（同一次返回只对当前阶段生效），
 *        所以传进去的 current 必须是**真实当前阶段**，传错会读到别的阶段的 exitWhen。
 *
 * @param {object} runtime
 * @param {any} exec 宿主这次调用的 exec 对象（取 agent / name）
 * @param {any} result 宿主这次调用的结果（取 value）
 */
function observePhaseSignal(runtime, exec, result) {
  const d = runtime.diagnose;
  if (!runtime.phasesEnabled) {
    d.phaseSignalIgnored += 1;
    return;
  }
  d.phaseSignalReads += 1;
  const agent = exec?.agent ?? null;
  const state = stateOf(agent);
  const current = state.phase;

  // ★★ 记录**这次工具结果的真实形状**（顶层键名）。
  //   为什么必须记：phase_signal_reads=61 但 phase_signals=0 时，光看计数根本不知道
  //   「是没命中字段」还是「字段在更深一层」。把 result / result.value 的顶层键名
  //   落到 runtime.diagnose，重启后一眼就能看出该往哪取值 —— 不靠猜。
  recordResultShape(runtime, exec, result);

  // ★★ 阶段信号在**哪一层**（task-20 护栏 2）：
  //   宿主契约：result.value **就是**工具 execute 的返回对象本身（只拆一层）。
  //   但 dsh-ops 发布的 ops_* 工具走投影层，值被包成 `{ status, data }` 信封 ——
  //   真正的负载在 value.data 里（两层）。
  //   所以我们同时试 result.value（depth 0）和 result.value.data（depth 1），
  //   并把**命中第几层**记进 diagnose.signalDepth（读数不许骗人）。
  const value = result?.value;
  const data = (value && typeof value === 'object' && !Array.isArray(value)
    && value.data && typeof value.data === 'object' && !Array.isArray(value.data))
    ? value.data
    : undefined;

  // ① 显式宣告（dynamic_tools_phase 返回的 phase_complete）。
  let signal = null;
  let signalDepth = null;
  let source = 'explicit';
  const direct = readPhaseSignal(value);
  if (direct) {
    signal = direct;
    signalDepth = 0;
    d.phaseSignalExplicit += 1;
  } else {
    const nested = readPhaseSignal(data);
    if (nested) {
      signal = nested;
      signalDepth = 1;
      d.phaseSignalExplicit += 1;
    }
  }
  if (!signal) {
    // ② 结构化兜底：拿当前阶段的 exitWhen 去比这次工具返回。
    //    ★ matchExit 的 tool 约束是硬隔离：current 必须是**真实当前阶段**，
    //      传错会读到别的阶段的 exitWhen。
    //    ★ data（第 1 层）一起传进去：matchExit 自己管层深与「信封 status 不算数」的规则。
    let hit = null;
    try {
      hit = matchExit({
        phases: runtime.phases,
        current,
        toolName: exec?.name,
        value,
        data,
      });
    } catch {
      hit = null;
    }
    if (hit && hit.completed && hit.phaseId) {
      signal = hit.phaseId;
      signalDepth = typeof hit.depth === 'number' ? hit.depth : null;
      source = 'matchExit';
      d.phaseSignalFallback += 1;
    }
  }
  if (!signal) return;                       // 没有结构化信号 = 不推进
  d.phaseSignals += 1;
  d.signalDepth = signalDepth;

  const advanced = advancePhase({
    phases: runtime.phases,
    current,
    signal,
  });
  d.lastPhaseAdvance = {
    at: new Date().toISOString(),
    signal,
    source,
    foundAt: signalDepth === 1 ? 'value.data' : 'value',
    next: advanced.next,
    changed: advanced.changed,
    reason: advanced.reason,
  };
  if (!advanced.changed) {
    d.phaseAdvanceNoChange += 1;
    // ★ 这里也要落盘：不然「推进了但没切」（unknown-phase / last-phase / no-change）
    //   这条读数就永远看不到 —— 读数漏了等于没发生（这层的老毛病）。
    writeRuntimeSnapshot(runtime);
    return;
  }

  applyPhaseSwitch(runtime, agent, state, advanced, signal, source);
}

/**
 * dynamic_tools_phase：显式宣告「当前阶段已完成」。
 *
 * ★ 为什么要有这个工具（引导文档 docs/model-guidance-first.md 第 3 节：
 *   「长规格放工具 description，短唤起放每回合注入」）：
 *   阶段门控的**规格**（每个阶段做完的判据、什么时候不该宣告、调错了会怎样）
 *   全放这里；每回合只念一句短唤起（见 stagePromptText）。
 *
 * ★ 这个工具**只宣告、不改状态**：真正的推进由 tools/post-execute 钩子做
 *   （它读到返回里的 phase_complete 才推进）。这样「宣告」和「推进」只有一条路，
 *   不会出现工具推进一次、钩子又推进一次的重复。
 *
 * @param {object} runtime
 */
function makePhaseTool(runtime) {
  return withOutputShape({
    name: 'dynamic_tools_phase',
    description: [
      '宣告「当前阶段已完成」，把会话推进到下一个阶段。',
      '',
      '为什么要有这个工具：工具是按阶段释放的 —— 下一阶段的工具只有在你宣告之后才会出现在你的工具表里；不宣告，你就一直只能看见当前阶段的工具。',
      '',
      '每个阶段「做完」的判据：',
      '- 分诊(triage)：已经判断出这是什么活（报障 / 做功能 / 查资料），并知道下一步干什么；',
      '- 排障(debug)：根因已定位（有证据，不是「猜到了」）；',
      '- 派活(delegate)：该派的活都派出去了；',
      '- 实现(implement)：改动已完成且自检跑过；',
      '- 验收(verify)：验收通过。',
      '',
      '什么时候不要调：',
      '- 还在当前阶段干活的时候（没做完就宣告 = 当前阶段该用的工具会立刻消失）；',
      '- 只是想看看有哪些工具的时候（那用 dynamic_tools_search，不要用这个）。',
      '',
      '调错了会怎样：阶段只能前进、不能回退。提早宣告会让当前阶段的工具立刻消失，而新阶段的工具你可能还用不上；宣告一个不是当前阶段的 id 会被拒绝、不生效。',
      '',
      '参数：',
      '- complete（必填）：当前阶段的 id，必须逐字取当前阶段（例如 "triage"）；',
      '- reason（可选）：一句话说明凭什么算这个阶段做完了，会记进读数。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        complete: { type: 'string', description: '当前阶段的 id（必填，逐字取当前阶段，例如 "triage"）' },
        reason: { type: 'string', description: '一句话说明凭什么算这个阶段做完了（可选，会记进读数）' },
      },
      required: ['complete'],
    },
    output: {
      type: 'object',
      description: '宣告阶段完成的结果',
      properties: {
        ok: { type: 'boolean', description: '是否真的推进了阶段' },
        changed: { type: 'boolean', description: '阶段是否发生变化' },
        phase: { type: 'string', description: '当前阶段 id（宣告之后）' },
        previousPhase: { type: 'string', description: '宣告之前的阶段 id' },
        reason: { type: 'string', description: '调用方给的理由（没给就是空串）' },
        hint: { type: 'string', description: '新阶段的一句话提示（没有就是空串）' },
        message: { type: 'string', description: '一句话说明发生了什么' },
        phase_complete: { type: 'string', description: '给阶段推进钩子读的信号（没推进就是空串）' },
      },
    },
    render: (_args, value) => {
      const v = value ?? {};
      const lines = [];
      if (v.ok === true) {
        lines.push(`已从「${v.previousPhase}」推进到「${v.phase}」。${v.message ?? ''}`);
      } else {
        lines.push(`没有推进阶段：${v.message ?? ''}`);
      }
      if (typeof v.hint === 'string' && v.hint) lines.push(v.hint);
      return [{ type: 'text', text: lines.join('\n') }];
    },
    async execute(args = {}, exec) {
      const d = runtime.diagnose;
      const state = stateOf(exec?.agent);
      const current = state.phase;
      const complete = typeof args?.complete === 'string' ? args.complete.trim() : '';
      const reason = typeof args?.reason === 'string' ? args.reason.trim() : '';
      const base = {
        ok: false,
        changed: false,
        phase: current,
        previousPhase: current,
        reason,
        hint: '',
        phase_complete: '',
      };
      if (!runtime.phasesEnabled) {
        return { ...base, message: '阶段门控已关闭（phasesEnabled=false），本工具不生效。' };
      }
      if (!complete) {
        return { ...base, message: `没给 complete。当前阶段是「${current}」，请用 complete="${current}"。` };
      }
      if (complete !== current) {
        return {
          ...base,
          message: `complete 写的是「${complete}」，但当前阶段是「${current}」—— 阶段只能前进不能回退，所以没有推进。`,
        };
      }
      // 预演一次（advancePhase 是纯函数，不改状态）：真正的推进由 tools/post-execute 钩子做。
      const advanced = advancePhase({ phases: runtime.phases, current, signal: current });
      if (!advanced.changed) {
        const message = advanced.reason === 'last-phase'
          ? `已经是最后一个阶段「${current}」，没有下一阶段了。`
          : `没能从「${current}」推进（${advanced.reason}）。`;
        return { ...base, message };
      }
      d.phaseToolCalls = (d.phaseToolCalls ?? 0) + 1;
      return {
        ok: true,
        changed: true,
        phase: advanced.next,
        previousPhase: current,
        reason,
        hint: typeof advanced.hint === 'string' ? advanced.hint : '',
        message: `已宣告「${current}」完成，下一阶段是「${advanced.next}」。`,
        // ★ 这一个字段就是「显式宣告」的信号：tools/post-execute 钩子读到它才推进阶段
        //   （lib/phases.js 的 readPhaseSignal 只读顶层的 phase_complete）。
        phase_complete: current,
      };
    },
  });
}

/**
 * 从下游工具的返回里抽出**给模型看的文本**。
 *
 * ★ 为什么不能只看 content：
 *   实测（dsh-tools 真实包）下游返回的形状是 { isError, content: [...], value }，
 *   其中 content 里是**文本块**，而**结构化数据在 value 里，content 可能是空的**
 *   （工具自己没写文本时）。只看 content 就会把数据整段丢掉 —— 这正是
 *   「代理调用只回一句『已执行完成』」的根因。
 *
 * @param {any[]} content 下游的内容块数组
 * @param {any} value 下游的值
 * @returns {string}
 */
function extractDownstreamText(content, value) {
  const parts = [];
  try {
    for (const block of Array.isArray(content) ? content : []) {
      if (!block || typeof block !== 'object') continue;
      if (typeof block.text === 'string' && block.text) parts.push(block.text);
    }
    if (parts.length === 0 && value !== null && value !== undefined) {
      if (typeof value === 'string') {
        if (value) parts.push(value);
      } else {
        const json = JSON.stringify(value);
        if (json && json !== '{}' && json !== 'null') parts.push(json);
      }
    }
  } catch {
    // 取不出来就返回空串，绝不因为取值失败把整个代理调用搞挂。
  }
  return parts.join('\n');
}

/**
 * 从下游工具的返回里抽出**错误原文**。
 *
 * ★ 下游自己报的错必须让调用方看到原文（参数错 / 权限错 / 业务错），
 *   不许被外层包装吞掉。
 *
 * @param {any} result 下游返回的结果
 * @returns {string}
 */
function extractDownstreamError(result) {
  try {
    const error = result?.error;
    if (typeof error === 'string' && error) return error;
    if (error && typeof error === 'object') {
      const message = typeof error.message === 'string' ? error.message : '';
      const code = error.info && typeof error.info.code === 'string' ? ` [${error.info.code}]` : '';
      const name = typeof error.info?.name === 'string' ? ` (${error.info.name})` : '';
      const text = `${message}${code}${name}`;
      if (text.trim()) return text;
    }
    // 有些工具把错误写在文本块里。
    const blocks = Array.isArray(result?.content) ? result.content : [];
    const texts = [];
    for (const block of blocks) {
      if (block && typeof block.text === 'string' && block.text) texts.push(block.text);
    }
    if (texts.length > 0) return texts.join('\n');
  } catch {
    // 取不出来就返回空串。
  }
  return '';
}

/**
 * 判断一个工具调用结果是不是「工具根本没跑」（可以换形状重试）。
 *
 * ★ 只在这种情况下才允许降级（去掉 agent 再调一次）：
 *   被 restrict 收掉的工具在本会话里读起来像不存在（dsh-tools 的 view(scope).visible）。
 *   其它错误（参数不对、工具自己报错、权限拒绝）一律原样报错，不许降级。
 * @param {any} result
 * @returns {boolean}
 */
function isUnreachableToolError(result) {
  try {
    const info = result?.error?.info;
    if (info && typeof info.code === "string" && info.code.includes("UNKNOWN_TOOL")) return true;
    const message = String(result?.error?.message ?? "");
    if (message.includes("unknown tool")) return true;
    // 参数形状不对 ⇒ 宿主没能把这次调用变成可执行的样子 ⇒ 工具**根本没跑**。
    if (message.includes("losslessly JSON-serializable")) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * 取会话 id 的前 8 位（读数用；取不到就是 null，不许抛）。
 * @param {any} scope
 * @returns {string|null}
 */
function agentIdOf(scope) {
  try {
    const raw = scope?.id ?? scope?.agent?.id ?? scope?.session?.id ?? null;
    if (typeof raw !== 'string' || raw.length === 0) return null;
    return raw.slice(0, 8);
  } catch {
    return null;
  }
}

/**
 * 给一个会话装上收窄钩子。
 *
 * ★ 照抄 dsh-lazy-tools 的 install(agent)：钩子挂在**会话自己的作用域**上
 *   （`plugins/dsh-lazy-tools-studyzy/src/index.ts:517-555`）。宿主自己也是这么做的
 *   （`dsh-agent/lib/index.js:166-180`）。
 *   全局 ctx 上那条作为兜底（计数 + 本会话没被覆盖时补裁一次）。
 *
 * ★ **handler 必须 `await next()`**：宿主对 system-prompt/assemble 派发的是
 *   **waterfall**（`cordis/lib/index.js:317-325`），不调用 next() 会**否决**
 *   后面所有监听器（包括 dsh-agent 的模型选择、dsh-working-directory 等）。
 *   正确姿势：先拿到下游结果，再在它上面裁剪 tools。
 * @param {object} runtime
 * @param {any} agent
 */
function installAgent(runtime, agent) {
  if (!agent || (typeof agent !== 'object' && typeof agent !== 'function')) return;
  if (runtime.installedAgents.has(agent)) return;
  const scopeCtx = agent.ctx;
  if (!scopeCtx || typeof scopeCtx.on !== 'function') return;
  runtime.installedAgents.add(agent);
  try {
    const remove = scopeCtx.on('system-prompt/assemble', async (assembly, context, next) => {
      runtime.diagnose.perAgentAssembleCalls += 1;
      const downstream = typeof next === 'function' ? await next() : assembly;
      return narrowAssembly(runtime, agent, downstream, context);
    });
    runtime.agentDisposers.push({ agent, remove });
    runtime.diagnose.agentsInstalled += 1;
  } catch (error) {
    runtime.log.warn(`dsh-dynamic-tools: 给会话挂 assemble 钩子失败（已忽略）：${String(error)}`);
  }
}

/**
 * 卸掉一个会话上的钩子。
 * @param {object} runtime
 * @param {any} agent
 */
function uninstallAgent(runtime, agent) {
  // 卸掉钩子就等于「没人管这个会话了」—— 必须从 installedAgents 里去掉，
  // 否则全局那条会以为有人裁过而跳过收窄（这个会话的收窄就悄悄失效了）。
  runtime.installedAgents.delete(agent);
  const index = runtime.agentDisposers.findIndex((entry) => entry.agent === agent);
  if (index < 0) return;
  const entry = runtime.agentDisposers.splice(index, 1)[0];
  try { entry.remove(); } catch { /* ignore */ }
}

/**
 * dynamic_tools_search —— 按能力找出「当前看不见」的工具（search 模式入口）。
 *
 * ★ 照抄 rpgeeganage/lazy-tool 的 search 模式 + `fallback: passthrough`：
 *   **零命中时返回安全网**（最接近的 N 个 + 明确提示改用通用通道），绝不留空 ——
 *   一次空结果会让模型彻底失去「找工具」的能力。
 * @param {any} ctx
 * @param {object} runtime
 */
function makeMetaSearchTool(ctx, runtime) {
  return withOutputShape({
    name: 'dynamic_tools_search',
    description: [
      '找出当前看不见的工具（低频工具被收起以省 token）。',
      '什么时候用：你要用某个能力，但当前工具表里没有对应工具时，先用它找一次。',
      '怎么填：query 写「你要找什么能力」，中英文都行（例如「截图」「发邮件」「查数据库」）。',
      '找到之后怎么用：用 dynamic_tools_invoke 按名字调用它（不需要它回到工具表）。',
      '没命中怎么办：本工具会返回安全网清单（最接近的几个 + 通用通道提示），不会空手而归。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '你要找什么能力，中英文都行' },
        limit: { type: 'integer', description: '最多返回几条（默认 8，上限 30）' },
      },
      required: ['query'],
    },
    output: {
      type: 'object',
      description: '检索结果与安全网',
      properties: {
        ok: { type: 'boolean', description: '是否成功执行了检索' },
        query: { type: 'string', description: '本次查询词' },
        matches: {
          type: 'array',
          description: '命中的候选工具',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              reason: { type: 'string' },
              tokens: { type: 'number' },
            },
          },
        },
        fallback: {
          type: 'array',
          description: '零命中时的安全网清单',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              description: { type: 'string' },
            },
          },
        },
        note: { type: 'string', description: '一句话说明' },
      },
    },
    render: (_args, value) => {
      const result = value ?? {};
      const matches = Array.isArray(result.matches) ? result.matches : [];
      const fallback = Array.isArray(result.fallback) ? result.fallback : [];
      const lines = [];
      if (typeof result.note === 'string' && result.note) lines.push(result.note);
      for (const item of matches) {
        if (!item || typeof item.name !== 'string') continue;
        const reason = typeof item.reason === 'string' && item.reason ? `：${item.reason}` : '';
        const tokens = Number.isFinite(item.tokens) ? `（约 ${item.tokens} tokens）` : '';
        lines.push(`- ${item.name}${reason}${tokens}`);
      }
      if (fallback.length > 0) {
        lines.push('安全网（可改用通用通道 ops_bash / ops_grep / ops_glob）：');
        for (const item of fallback) {
          if (!item || typeof item.name !== 'string') continue;
          const description = typeof item.description === 'string' && item.description ? `：${item.description}` : '';
          lines.push(`- ${item.name}${description}`);
        }
      }
      return [{ type: 'text', text: lines.join('\n') }];
    },
    async execute(args = {}, exec) {
      try {
        const state = stateOf(exec?.agent);
        const query = typeof args?.query === 'string' ? args.query.trim() : '';
        const rawLimit = Number(args?.limit);
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(30, Math.floor(rawLimit)) : 8;
        if (!query) {
          return { ok: false, query: '', matches: [], fallback: [], note: 'query 是空的：写一句你要找的能力（中英文都行），例如「截图」。' };
        }
        let catalog = Array.isArray(state.catalog) ? state.catalog : [];
        if (catalog.length === 0) catalog = await fallbackCatalog(ctx);
        if (catalog.length === 0) {
          return {
            ok: false,
            query,
            matches: [],
            fallback: [],
            note: '取不到工具清单（本次还没组装过系统提示，宿主也没给出 schemas()）：等模型跑一轮后再查一次。',
          };
        }
        // 只搜「被收起的」那些 —— 这才是 search 模式的入口。
        const hiddenPool = catalog.filter((entry) => state.hiddenNames.has(entry.name));
        const pool = hiddenPool.length > 0 ? hiddenPool : catalog;
        const hits = searchTools(pool, query, { limit });
        const matches = [];
        for (const hit of Array.isArray(hits) ? hits : []) {
          if (!hit || typeof hit.name !== 'string' || !hit.name) continue;
          matches.push({
            name: hit.name,
            reason: typeof hit.reason === 'string' ? hit.reason : '',
            tokens: estimateTokens(toolBytes(hit)),
          });
        }
        // ★ fallback: passthrough —— 零命中时给安全网，**绝不留空**。
        let fallback = [];
        if (matches.length === 0) {
          const near = searchTools(catalog, query, { limit: 5 });
          for (const hit of Array.isArray(near) ? near : []) {
            if (!hit || typeof hit.name !== 'string' || !hit.name) continue;
            const entry = catalog.find((candidate) => candidate.name === hit.name);
            fallback.push({ name: hit.name, description: entry?.description ?? '' });
          }
          if (fallback.length === 0) {
            const sorted = [...catalog].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
            for (const entry of sorted.slice(0, 5)) {
              fallback.push({ name: entry.name, description: entry.description ?? '' });
            }
          }
        }
        // ★ 命中即放行：被收起的工具从这一刻起回到可见清单
        //   （provider 每轮重算 → 下一轮组装它就出现了，这就是「逐步释放」）。
        for (const match of matches) state.activated.add(match.name);
        const note = matches.length > 0
          ? `找到 ${matches.length} 个候选并已放行：下一轮它们就出现在工具表里；也可以直接用 dynamic_tools_invoke 按名字调用（不必等下一轮）。`
          : `没命中「${query}」。下面是目录里最接近的几个；也可以直接用通用通道（ops_bash / ops_grep / ops_glob）绕过去。`;
        return { ok: true, query, matches, fallback, note };
      } catch (error) {
        runtime.log.warn(`dsh-dynamic-tools: dynamic_tools_search 失败（已忽略）：${String(error)}`);
        return {
          ok: false,
          query: typeof args?.query === 'string' ? args.query : '',
          matches: [],
          fallback: [],
          note: `检索失败：${String(error)}`,
        };
      }
    },
  });
}

/**
 * dynamic_tools_inspect —— 看一个工具的完整参数说明（调之前先看 schema）。
 * @param {any} ctx
 * @param {object} runtime
 */
function makeMetaInspectTool(ctx, runtime) {
  return withOutputShape({
    name: 'dynamic_tools_inspect',
    description: [
      '看一个工具的完整参数说明（调之前先看 schema）。',
      '什么时候用：dynamic_tools_search 找到了候选，但你不确定它要哪些参数时，先用它看一次。',
      '怎么填：tool 写工具的准确名字（从 dynamic_tools_search 的结果里原样抄）。',
      '看完之后怎么用：用 dynamic_tools_invoke 按名字和参数调用它。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tool: { type: 'string', description: '工具的准确名字' },
      },
      required: ['tool'],
    },
    output: {
      type: 'object',
      description: '工具的完整定义',
      properties: {
        ok: { type: 'boolean', description: '是否找到了这个工具' },
        tool: { type: 'string', description: '工具名' },
        description: { type: 'string', description: '工具描述' },
        parameters: { type: 'object', description: '工具的参数 schema' },
        hidden: { type: 'boolean', description: '当前是否被收起' },
        resident: { type: 'boolean', description: '当前是否常驻' },
        note: { type: 'string', description: '一句话说明' },
      },
    },
    render: (_args, value) => {
      const result = value ?? {};
      const lines = [];
      if (typeof result.note === 'string' && result.note) lines.push(result.note);
      if (typeof result.description === 'string' && result.description) lines.push(result.description);
      if (result.parameters && typeof result.parameters === 'object') {
        try {
          lines.push(JSON.stringify(result.parameters));
        } catch { /* ignore */ }
      }
      return [{ type: 'text', text: lines.join('\n') }];
    },
    async execute(args = {}, exec) {
      try {
        const state = stateOf(exec?.agent);
        const name = typeof args?.tool === 'string' ? args.tool.trim() : '';
        if (!name) {
          return { ok: false, tool: '', note: 'tool 是空的：写工具的准确名字。' };
        }
        let catalog = Array.isArray(state.catalog) ? state.catalog : [];
        if (catalog.length === 0) catalog = await fallbackCatalog(ctx);
        const entry = catalog.find((candidate) => candidate.name === name) ?? null;
        // 向宿主要这个会话作用域里的完整定义（拿不到就退回目录里的那份）。
        let definition = null;
        try {
          const agent = exec?.agent;
          definition = ctx?.tools?.get?.(name, agent) ?? ctx?.tools?.get?.(name) ?? null;
        } catch { definition = null; }
        if (!definition && !entry) {
          return { ok: false, tool: name, note: `没有叫「${name}」的工具：用 dynamic_tools_search 查一次，或直接用通用通道。` };
        }
        const description = typeof definition?.description === 'string' ? definition.description : (entry?.description ?? '');
        const parameters = definition?.parameters ?? entry?.parameters ?? null;
        return {
          ok: true,
          tool: name,
          description,
          parameters,
          hidden: state.hiddenNames.has(name),
          resident: state.residentNames.has(name),
          note: `用 dynamic_tools_invoke 按名字调用「${name}」即可（不需要它回到工具表）。`,
        };
      } catch (error) {
        runtime.log.warn(`dsh-dynamic-tools: dynamic_tools_inspect 失败（已忽略）：${String(error)}`);
        return {
          ok: false,
          tool: typeof args?.tool === 'string' ? args.tool : '',
          note: `取 schema 失败：${String(error)}`,
        };
      }
    },
  });
}

/**
 * dynamic_tools_invoke —— **按名字代理执行**一个当前不在可见清单里的工具。
 *
 * ★ 照抄 rpgeeganage/lazy-tool 的 `invoke_proxy_tool`：代理转发。
 *   工具**不出现在模型工具表里也能被执行** —— 所以「被收起的工具能不能再
 *   出现」这个问题根本不需要回答。这是「藏起来还能用」的唯一硬证据。
 *
 * 执行路径走宿主自己的 `ctx.tools.execute(...)`（完整的 pre-policy / guards /
 * around-dispatch 管线），**不自己调工具实现** —— 自己调会绕过守卫与审批。
 * @param {any} ctx
 * @param {object} runtime
 */
function makeMetaInvokeTool(ctx, runtime) {
  return withOutputShape({
    name: 'dynamic_tools_invoke',
    description: [
      '按名字执行一个当前看不见的工具（代理调用）。',
      '什么时候用：dynamic_tools_search / dynamic_tools_inspect 给了工具名之后，用它把活干掉。',
      '怎么填：tool 写工具的准确名字；arguments 写该工具的参数对象（按 dynamic_tools_inspect 给的 schema 填）。',
      '为什么能调看不见的工具：它是代理转发 —— 工具不需要回到工具表也能被执行。',
      '注意：调用会真的产生副作用（写文件、跑命令等），参数要照 schema 填。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tool: { type: 'string', description: '要执行的工具的准确名字' },
        arguments: { type: 'object', description: '该工具的参数对象（没有参数就省略）' },
      },
      required: ['tool'],
    },
    output: {
      type: 'object',
      description: '被代理工具的真实执行结果',
      properties: {
        ok: { type: 'boolean', description: '代理调用本身是否跑成了（工具执行过）' },
        tool: { type: 'string', description: '被执行的工具名' },
        isError: { type: 'boolean', description: '被代理工具自己报的错' },
        content: { type: 'array', items: { type: 'object' }, description: '被代理工具返回的内容块（原样透传）' },
        value: { description: '被代理工具返回的值（原样透传，结构化结果在这里）' },
        text: { type: 'string', description: '被代理工具返回的文本（内容块里的文本；没有文本块时是 value 的序列化）' },
        error: { type: 'string', description: '被代理工具自己报的错的**原文**（没报错时是空字符串）' },
        note: { type: 'string', description: '一句话说明' },
      },
      required: ['ok', 'tool', 'isError', 'content', 'value', 'text', 'error', 'note'],
    },
    render: (_args, value) => {
      const result = value ?? {};
      const lines = [];
      if (typeof result.note === 'string' && result.note) lines.push(result.note);
      // ★ 下游的**真实内容**必须在最前面 —— 不能只剩一句「已执行完成」。
      //   text 里已经装了内容块的文本（或 value 的序列化），这里直接透传。
      const pick = (candidate) => {
        if (candidate === null || candidate === undefined) return '';
        if (typeof candidate === 'string') return candidate;
        try {
          return JSON.stringify(candidate, null, 2);
        } catch {
          return String(candidate);
        }
      };
      const text = typeof result.text === 'string' ? result.text : '';
      let body = text.trim() ? text : '';
      // ★ 抄参考实现（lazy-tool 的 invoke_proxy_tool / Dify 的 MCP 代理）的做法：
      //   **整块透传上游结果**，而不是只挑文本。三层兜底，哪层有东西就输出哪层：
      //     ① text（内容块文本，或 value 的序列化）
      //     ② value 的结构化 JSON（工具只回结构化数据时，数据就在这里）
      //     ③ content 原始块的 JSON（连 value 都没有时的最后一道）
      if (!body) body = pick(result.value);
      if (!body && Array.isArray(result.content) && result.content.length > 0) body = pick(result.content);
      if (body) lines.push(body);
      const error = typeof result.error === 'string' ? result.error : '';
      if (error.trim()) lines.push(`下游错误原文：${error}`);
      if (lines.length === 0) lines.push(`工具：${result.tool ?? ''}（下游没有返回内容）`);
      return [{ type: 'text', text: lines.join('\n') }];
    },
    async execute(args = {}, exec) {
      const state = stateOf(exec?.agent);
      const name = typeof args?.tool === 'string' ? args.tool.trim() : '';
      const callArgs = args?.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
        ? args.arguments
        : {};
      if (!name) {
        return { ok: false, tool: '', isError: false, content: [], value: null, text: '', error: '', note: 'tool 是空的：写工具的准确名字。' };
      }
      state.invokeCalls += 1;
      try {
        // ★ 三种调用形状依次试，谁**真的跑成了**用谁。
        //   形状 1：批量（宿主契约 ToolBatchInput；arguments 按契约给 JSON 字符串）
        //   形状 2：单次带 agent（老版宿主形状；arguments 给**对象**）
        //   形状 3：单次**不带 agent** —— 被 restrict 收掉的工具只有这条路能跑通
        //   （实测 dsh-tools 真实包：带 agent → unknown tool；不带 agent 走全局视图 → 能跑）
        //
        // ★★ 安全底线：**只有「工具根本没跑」的错误才允许换下一个形状**。
        //   工具自己报错（参数不对、权限拒绝、执行失败）时**立刻停手**，
        //   否则同一个有副作用的工具会被跑两遍（写两次文件、跑两次命令）。
        const signal = exec?.signal ?? new AbortController().signal;
        const agent = exec?.agent;
        const shapes = [
          () => ctx.tools.execute({
            calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(callArgs) }],
            signal,
            ...(agent ? { agent } : {}),
          }),
          () => ctx.tools.execute({
            name,
            arguments: callArgs,
            callId: randomUUID(),
            signal,
            ...(agent ? { agent } : {}),
          }),
          () => ctx.tools.execute({
            name,
            arguments: callArgs,
            callId: randomUUID(),
            signal,
          }),
        ];
        let first = null;
        let isError = true;
        let lastText = '';
        let usedShape = -1;
        for (let index = 0; index < shapes.length; index++) {
          let raw = null;
          try {
            raw = await shapes[index]();
          } catch (error) {
            // 抛错 = 这次调用**没跑成**（形状不对 / 宿主不认这个形状）→ 换下一个。
            lastText = String(error?.message ?? error);
            continue;
          }
          const results = Array.isArray(raw?.results) ? raw.results : [];
          /**
           * ★★ 实测真机（runtime.json 的 lastInvoke.shape 读数）：
           *   批量形状 `ctx.tools.execute({calls:[...]})` 返回的每一项是
           *   `{ callId, result }` —— **真正的下游结果包在 result 里**。
           *   之前把外层当成结果本身，于是 content 恒为空、value 恒 undefined，
           *   模型永远只能看到一句「已执行完成」。数据一直在，错在少拆一层。
           */
          const unwrap = (item) => {
            if (!item || typeof item !== 'object') return item ?? null;
            const inner = item.result;
            if (inner && typeof inner === 'object'
              && (inner.content !== undefined || inner.value !== undefined || inner.isError !== undefined)) {
              return inner;
            }
            return item;
          };
          const candidate = unwrap(results[0] ?? (raw && raw.isError !== undefined ? raw : null));
          if (candidate && candidate.isError !== true) {
            first = candidate;
            isError = false;
            usedShape = index;
            if (index === 2) {
              runtime.log.warn('dsh-dynamic-tools: 「' + name + '」在本会话被收窄了，已改用不带会话上下文的全局调用执行');
            }
            break;
          }
          first = candidate ?? first;
          lastText = JSON.stringify(candidate ?? raw ?? '').slice(0, 300);
          // 工具**自己**报错了 ⇒ 它跑过了 ⇒ 停手，把错误如实报出去，不许重跑。
          if (!isUnreachableToolError(candidate)) break;
        }
        if (isError && usedShape < 0 && lastText) {
          runtime.log.warn('dsh-dynamic-tools: 代理调用「' + name + '」没跑成（' + lastText + '）');
        }
        state.invokeOkCalls += 1;
        const invokeShape = {
          usedShape,
          keys: first && typeof first === 'object' ? Object.keys(first) : [],
          contentLen: Array.isArray(first?.content) ? first.content.length : -1,
          valueType: first?.value === null ? 'null' : typeof first?.value,
        };
        state.lastInvoke = { at: new Date().toISOString(), tool: name, ok: !isError, shape: invokeShape };
        // ★ 立刻落盘：排障时「分不清是没调用还是调用失败」就是记账没写出去造成的。
        recordInvoke(runtime, { tool: name, ok: !isError, shape: invokeShape });
        // ★ 把下游的**真实结果**透传出去（这是本工具存在的意义）。
        //   实测（dsh-tools 真实包）：execute 直接回结果本身（不是 {results:[...]}），
        //   形状是 { isError, content: [...], value, error? }。
        //   content 里是**文本块**；结构化数据在 value 里，而 content 可能**是空的**。
        //   ⇒ 文本要同时看 content 与 value，否则模型拿不到任何数据。
        const content = Array.isArray(first?.content) ? first.content : [];
        const value = first?.value ?? null;
        const text = extractDownstreamText(content, value);
        const error = isError ? extractDownstreamError(first) : '';
        return {
          ok: !isError,
          tool: name,
          isError,
          content,
          value,
          text,
          error,
          note: isError
            ? `「${name}」自己报了错：看 error（原文）与 content。`
            : `「${name}」已执行完成（代理调用），下面是它的真实返回。`,
        };
      } catch (error) {
        runtime.log.warn(`dsh-dynamic-tools: dynamic_tools_invoke 失败（已忽略）：${String(error)}`);
        state.lastInvoke = { at: new Date().toISOString(), tool: name, ok: false, error: String(error) };
        return {
          ok: false,
          tool: name,
          isError: true,
          content: [],
          value: null,
          text: '',
          error: String(error?.message ?? error),
          note: `代理执行失败：${String(error)}`,
        };
      }
    },
  });
}

/**
 * 插件入口。
 *
 * @param {any} ctx 宿主注入的上下文（工具、事件、日志都在这里）。
 * @param {Record<string, unknown>} [config] profile 里写的配置。
 */
export function apply(ctx, config = {}) {
  const log = makeLogger(ctx);
  const normalized = normalizeConfig(config, log);
  // ★ 阶段门控配置（task-17）。
  //   policy.js 的 normalizeConfig 只认它自己那几个键，所以这两个**单独读原始 config**。
  //   phases：给了就**整体替换**内置表（不是追加）；没给 / 给空数组 = 用内置默认表。
  //   phasesEnabled：false ⇒ 一键关掉门控，完全回到「只有统计收窄」的行为。
  const rawConfig = (config && typeof config === 'object') ? config : {};
  const phasesEnabled = rawConfig.phasesEnabled !== false;
  const phaseTable = normalizePhases(rawConfig.phases);
  if (phaseTable.error) {
    log.warn(`dsh-dynamic-tools: 阶段表配置有问题（已退回内置默认表）：${phaseTable.error}`);
  }
  const version = readVersion();
  const dataDir = resolveDataDir(normalized);
  const { learned, source: learnedSource } = loadLearned(dataDir, log);

  // 启动记录：原子写一份，失败只 warn（不许抛错，更不许因此让插件加载失败）。
  // ★ boot.json 落在 `<dataDir>/boot.json` —— **不带 profile 子目录**，与 policy.json 同级。
  const learnedAgeHours = (() => {
    try {
      const described = describeLearned(learned, new Date());
      return typeof described?.ageHours === 'number' ? described.ageHours : null;
    } catch {
      return null;
    }
  })();
  // ★ diagnose —— 开机自检记录（task-8）。
  // 为什么要有这一段：五个注册点各自被 try/catch 吞成 log.warn，而宿主的 log.warn
  // 在这台机器上不落盘，于是「插件加载了、boot.json 写了」却「两个工具和收窄全没生效」
  // 这件事**一点痕迹都没留下**。这里把宿主 API 的形状和每一步的真实错误原文记进
  // boot.json，重启后读一个文件就知道卡在哪一步、抛的什么。
  const diagnose = {
    typeofEffect: typeof ctx?.effect,
    typeofOn: typeof ctx?.on,
    typeofTools: typeof ctx?.tools,
    typeofRegister: typeof ctx?.tools?.register,
    typeofLogger: typeof ctx?.logger,
    ctxKeys: (() => { try { return Object.keys(ctx ?? {}).slice(0, 40); } catch { return []; } })(),
    registrations: {
      statusTool: null, searchTool: null, assembleHook: null, preExecuteHook: null, preStepHook: null,
      metaSearchTool: null, metaInspectTool: null, metaInvokeTool: null,
      // ★ 阶段门控：宿主上「工具结果」钩子（tools/post-execute）的注册结果。
      postExecuteHook: null,
      // ★ 阶段宣告工具（dynamic_tools_phase）的注册结果。
      phaseTool: null,
    },
    assembleCalls: 0,
    // ★ restrict 收窄的读数（本宿主真正干活的那条路）。
    //   restrictApplied = 成功收窄了几次；denyCount/keptCount = 最近一次的规模。
    restrictApplied: 0,
    // restrict 调用失败时的**错误原文**（不许静默）。
    restrictFailed: null,
    // 最近一次「没收成」的原因（narrow 关闭 / 无数据 / 作用域不对 …）。
    restrictSkipReason: null,
    denyCount: 0,
    keptCount: 0,
    // 最近一次成功收窄的详情：{ at, agentId, source, denyCount, keptCount }。
    lastRestrict: null,
    // 插件加载时 agents.list() 里有多少个会话。
    agentsSeen: 0,
    // 全局 ctx 上那条 assemble 监听被叫到的次数（只做记账）。
    globalAssembleCalls: 0,
    // 会话作用域上那条（真正裁剪的那条）被叫到的次数。
    perAgentAssembleCalls: 0,
    // ★ 本宿主版本的 assemble 值带不带工具数组：false = 收窄降级为「不收窄」。
    assembleCarriesTools: null,
    // 已经装上收窄钩子的会话数（>0 说明「已经在跑的会话」也接管了）。
    agentsInstalled: 0,
    // 已经挂上「工具声明提供者」的会话数（官方入口，每轮组装按 scope 重算可见清单）。
    providerRegistered: 0,
    providerCalls: 0,
    lastProvider: null,
    // provider 没挂上时的原因（**不许静默**）：'systemPrompt unavailable' 等。
    providerSkipReason: null,
    // provider 内部抛错的原文。
    providerError: null,
    // 枚举「已经在跑的会话」失败时的原因原文（agents 服务是可选的）。
    agentsSkipReason: null,
    lastAssemble: null,
    // ★ 阶段门控（task-17）的读数。
    //   postExecuteCalls = 宿主上「工具结果」钩子被叫到了几次。
    //   ★ 钩子名是**实测**出来的，不是猜的 —— 宿主源码 dsh-tools/lib/pipeline.js:668：
    //     `this.ctx.waterfall(scopeTarget(this.tools, exec.agent), "tools/post-execute", exec, result, ...)`
    //   ★ 如果这个数一直是 0，说明这个钩子在真机上没被派发：那就**照实说**，
    //     绝不许改回「从调用顺序推断」，也不许自己发明第三个钩子名字。
    postExecuteCalls: 0,
    // 读到结构化 phase_complete 字段的次数 / 其中真的带着阶段信号的次数。
    phaseSignalReads: 0,
    phaseSignals: 0,
    // 阶段门控（task-19）：显式宣告（phase_complete）还是结构化兜底（matchExit）。
    phaseSignalExplicit: 0,
    phaseSignalFallback: 0,
    // ★ dynamic_tools_phase 被调了几次（显式宣告的入口）。
    phaseToolCalls: 0,
    // ★ task-20 护栏 2：最近一次阶段信号命中第几层（0 = value，1 = value.data；null = 没命中）。
    signalDepth: null,
    // ★ 最近一次看到的**真实工具结果形状**（顶层键名）——排查取值路径用，不靠猜。
    phaseLastResult: null,
    phaseResultShapes: {},
    // 阶段真的切换了几次 / 推进了但没切（unknown-phase / last-phase / no-change / no-signal）。
    phaseChanges: 0,
    phaseAdvanceNoChange: 0,
    // 门控关着时跳过的次数（phasesEnabled=false）。
    phaseSignalIgnored: 0,
    // 最近一次阶段推进的详情：{ at, signal, next, changed, reason }。
    lastPhaseAdvance: null,
    // 阶段门控这一轮算出来的 deny 名单（出错时是**空数组** = 放行全部工具）。
    phaseDeny: [],
    phaseDenyCount: 0,
    // 阶段切换时成功撤掉旧收窄的次数 / 撤旧收窄时的**错误原文**（不许静默）。
    phaseRestrictDisposed: 0,
    phaseRestrictError: null,
    phaseRestrictErrorAt: null,
  };

  // reg：给一次注册包一层，记下成功/失败（错误**原文** + stack 前 600 字符），然后**原样抛出**。
  // 外层原来的 try/catch 继续吃 —— 行为一个字都不变，变的只是失败原因被记下来了。
  const reg = (key, fn) => {
    try {
      const out = fn();
      diagnose.registrations[key] = { ok: true, error: null };
      return out;
    } catch (error) {
      diagnose.registrations[key] = {
        ok: false,
        error: (error && error.message) ? String(error.message) : String(error),
        stack: (error && error.stack) ? String(error.stack).slice(0, 600) : null,
      };
      throw error;
    }
  };

  // 写 boot.json（开机记录）。注册全部跑完后会**再写一次**（覆盖），
  // 那时的 registrations 才是「注册后的真实结果」。
  const writeBoot = () => {
    try {
      writeJsonAtomic(path.join(dataDir, 'boot.json'), {
        at: new Date().toISOString(),
        version,
        enabled: normalized.enabled,
        narrow: normalized.narrow,
        orderHints: normalized.orderHints,
        dataDir,
        learnedReady: learned !== null,
        learnedAgeHours,
        // 统计取自哪儿：canonical（正式位置）/ legacy-*（旧位置保底）/ null（没有数据）。
        learnedSource,
        diagnose,
      }, log);
    } catch {
      // 开机记录写不下去也不许影响插件加载。
    }
  };
  writeBoot();

  const runtime = {
    ctx,
    /** 没有 scope 时用的兜底会话状态（provider 在全局作用域被调用时）。 */
    fallbackScope: null,
    config: normalized,
    log,
    version,
    dataDir,
    learned,
    learnedSource,
    diagnose,
    /** 已经装过钩子的会话（一个会话只装一次）。 */
    installedAgents: new WeakSet(),
    /** 已经 restrict 过的会话（restrict 求交集不可逆，重复调没有意义）。 */
    restrictedAgents: new WeakSet(),
    /** restrict 的 disposer（插件卸载时把限制撤掉）。 */
    restrictDisposers: [],
    /**
     * ★ 每个会话**当前**的收窄 disposer（阶段门控用）。
     *   阶段一变：先调它把旧收窄撤掉，再按新阶段重新 restrict —— 这样才是「换一套」，
     *   而不是「新旧两条限制同时活着」（那会求交集，只会越收越紧）。
     */
    restrictDisposeByAgent: new WeakMap(),
    /** 每个会话的钩子 disposer（会话销毁时摘掉）。 */
    agentDisposers: [],
    // ★ 阶段门控（task-17）：
    /** 阶段表（规整后的；给了配置就整体替换，没给就是内置默认表）。 */
    phases: phaseTable.phases,
    /** 门控总开关：false = 完全回到「只有统计收窄」的行为。 */
    phasesEnabled,
    /** 阶段表配置有问题时的原因（不许静默）。 */
    phasesConfigError: phaseTable.error ?? null,
  };
  const disposers = [];
  const track = (disposer) => {
    if (typeof disposer === 'function') disposers.push(disposer);
  };

  // 状态工具**永远注册**：插件停用时它要能说明「自己是停用的」。
  try {
    track(reg('statusTool', () => ctx.effect(() => ctx.tools.register(makeStatusTool(runtime)), 'dsh-dynamic-tools: status tool')));
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 注册 dynamic_tools_status 失败（已忽略）：${String(error)}`);
  }

  if (!normalized.enabled) {
    log.info('dsh-dynamic-tools: enabled=false —— 两条链都不挂，只留 dynamic_tools_status。');
    return () => { for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* ignore */ } } };
  }

  try {
    track(reg('searchTool', () => ctx.effect(() => ctx.tools.register(makeSearchTool(ctx, runtime)), 'dsh-dynamic-tools: tool_search')));
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 注册 tool_search 失败（已忽略）：${String(error)}`);
  }

  // ★★ 三个元工具（照抄 rpgeeganage/lazy-tool 的 search 模式）：上游工具一个都
  //   不下发，只留元工具。**dynamic_tools_invoke 是「藏起来还能用」的唯一通路** ——
  //   它按名字代理执行一个当前不在可见清单里的工具，被收起的工具因此**不需要
  //   回到列表里**也能用。这三个工具在 lib/policy.js 的保护名单里，永不收。
  try {
    track(reg('metaSearchTool', () => ctx.effect(() => ctx.tools.register(makeMetaSearchTool(ctx, runtime)), 'dsh-dynamic-tools: dynamic_tools_search')));
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 注册 dynamic_tools_search 失败（已忽略）：${String(error)}`);
  }
  try {
    track(reg('metaInspectTool', () => ctx.effect(() => ctx.tools.register(makeMetaInspectTool(ctx, runtime)), 'dsh-dynamic-tools: dynamic_tools_inspect')));
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 注册 dynamic_tools_inspect 失败（已忽略）：${String(error)}`);
  }
  try {
    track(reg('metaInvokeTool', () => ctx.effect(() => ctx.tools.register(makeMetaInvokeTool(ctx, runtime)), 'dsh-dynamic-tools: dynamic_tools_invoke')));
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 注册 dynamic_tools_invoke 失败（已忽略）：${String(error)}`);
  }
  // ★ 阶段宣告工具（task-19）：显式宣告「当前阶段已完成」。
  //   它进 OWN_TOOL_NAMES ⇒ 任何阶段都不会被收窄（它被收掉 = 模型永远换不了阶段）。
  //
  //   ★ task-20 护栏 1：写法与 statusTool / metaSearchTool 等**完全同构**（都用 reg()），
  //     但**多包一层 try/catch**：reg() 只看得到「挂上 effect」这一步，
  //     如果 cordis 的 ctx.effect 是**延后**执行回调体，回调体里 ctx.tools.register 抛的错
  //     reg() 抓不到 —— 读数会写成 {ok:true} 而工具其实没注册上（读数在骗人）。
  //     这层 try/catch 把**真实失败原文**记进 registrations.phaseTool，两种语义下读数都真。
  try {
    track(reg('phaseTool', () => ctx.effect(() => {
      try {
        return ctx.tools.register(makePhaseTool(runtime));
      } catch (error) {
        runtime.diagnose.registrations.phaseTool = {
          ok: false,
          error: errorText(error),
          stack: (error && error.stack) ? String(error.stack).slice(0, 600) : null,
        };
        throw error;
      }
    }, 'dsh-dynamic-tools: dynamic_tools_phase')));
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 注册 dynamic_tools_phase 失败（已忽略）：${String(error)}`);
  }

  // ① 收窄工具列表 —— ★ **最先注册**：provider 是收窄的真正入口，
  //    它必须排在任何可能抛错的补挂逻辑之前（上一版就是被 `ctx.agents` 抛错
  //    连带带坏的：真机读数 providerRegistered=0，收窄零生效）。
  //
  //   ★ provider 注册在**全局** systemPrompt 上：它每轮被调用一次，
  //     `context.scope` 就是那一轮所属的会话 → 一个注册覆盖所有会话
  //     （连我们没枚举到的长寿会话也覆盖得到）。
  //   ★ 取法：`ctx.get?.('systemPrompt')` —— `ctx.systemPrompt` 直接取在
  //     没写进 inject 时会抛（cordis 硬规矩），所以两路都走 try/catch。
  try {
    track(reg('providerHook', () => ctx.effect(() => {
      const systemPrompt = optionalService(ctx, 'systemPrompt');
      if (!systemPrompt || typeof systemPrompt.tools !== 'function') {
        // ★ 不许静默：取不到就把原因写进 boot.json 的 diagnose。
        runtime.diagnose.providerSkipReason = 'systemPrompt unavailable';
        runtime.log.warn('dsh-dynamic-tools: 取不到 systemPrompt 服务（工具声明提供者没挂上，收窄降级为不收窄）');
        return () => {};
      }
      const removeProvider = systemPrompt.tools(makeToolProvider(runtime));
      runtime.diagnose.providerRegistered += 1;
      runtime.diagnose.providerSkipReason = null;
      return removeProvider;
    }, 'dsh-dynamic-tools: tool schema provider')));
  } catch (error) {
    runtime.diagnose.providerSkipReason = `provider registration failed: ${String(error)}`;
    runtime.log.warn(`dsh-dynamic-tools: 注册工具声明提供者失败（已忽略）：${String(error)}`);
  }

  // ② 兜底通道：assemble 监听 + 给已经在跑的会话补挂钩子。
  //
  //   ★ 真机读数（上一版）：`ctx.agents` 未 inject 就访问 → 抛
  //     "cannot get property \"agents\" without inject" → 整个 effect 挂掉。
  //     现在：**① `ctx.get?.('agents')`（可选访问，取不到就跳过补挂）；
  //     ② 这一整段**独立包 try/catch** —— 补挂失败绝不许影响 provider 注册。
  try {
    track(reg('assembleHook', () => ctx.effect(() => {
      // ★ 同一个 handler 挂两处，互为备份：
      //   (a) **全局 ctx** —— 老宿主把 assemble 派发到根作用域时走这条；
      //       scripts/verify-narrow.mjs 等自检也从这里取 handler。
      //   (b) **每个会话自己的作用域**（installAgent）—— 本宿主对 assemble 做
      //       **作用域过滤派发**（@deepseek-ai/dsh-scope：scoped listeners
      //       receive only that scope's assemblies），只有挂在会话作用域上的
      //       监听器才会被叫到。挂在全局上一次都不会被叫（真机读数：请求头
      //       199 个工具、256000 字符，一个没少 —— 收窄从未生效）。
      //   两条路用同一个 handler，重复触发也是幂等的：第二轮算出的「已收起
      //   集合」只会沿用上一轮，不会把状态冲掉。
      const handler = async (assembly, context, next) => {
        runtime.diagnose.globalAssembleCalls += 1;
        const downstream = typeof next === 'function' ? await next() : assembly;
        const scope = context?.scope ?? null;
        // 这个会话没有 per-agent 钩子时，全局这条兜底裁一次；
        // 有钩子就交给钩子裁（避免同一个会话被裁两遍）。
        const covered = scope !== null && runtime.installedAgents.has(scope);
        if (!covered) return narrowAssembly(runtime, scope, downstream, context);
        return downstream;
      };
      const removeGlobal = ctx.on('system-prompt/assemble', handler);

      // ★ 补挂「已经在跑的会话」：agents 服务是**可选**的，取不到就跳过。
      let agents = null;
      try {
        agents = optionalService(ctx, 'agents');
      } catch (error) {
        runtime.diagnose.agentsSkipReason = `agents unavailable: ${String(error)}`;
      }
      if (!agents || typeof agents.list !== 'function') {
        runtime.diagnose.agentsSkipReason = runtime.diagnose.agentsSkipReason ?? 'agents service unavailable';
      } else {
        try {
          const live = agents.list();
          for (const agent of Array.isArray(live) ? live : []) {
            try {
              installAgent(runtime, agent);
            } catch (error) {
              runtime.log.warn(`dsh-dynamic-tools: 给已有会话补挂钩子失败（已忽略）：${String(error)}`);
            }
          }
        } catch (error) {
          runtime.diagnose.agentsSkipReason = `agents.list() failed: ${String(error)}`;
          runtime.log.warn(`dsh-dynamic-tools: 枚举已有会话失败（已忽略）：${String(error)}`);
        }
      }

      const removeCreated = ctx.on('agent/created', (payload) => {
        try {
          installAgent(runtime, payload?.agent);
        } catch (error) {
          runtime.log.warn(`dsh-dynamic-tools: 给新会话挂钩子失败（已忽略）：${String(error)}`);
        }
      });
      const removeDisposed = ctx.on('agent/disposed', (payload) => {
        try {
          uninstallAgent(runtime, payload?.agent);
        } catch { /* ignore */ }
        // 会话没了，它的收窄记录也该清掉（限制本身随作用域层一起消失）。
        try {
          runtime.restrictedAgents.delete(payload?.agent);
        } catch { /* ignore */ }
      });
      return () => {
        try { removeGlobal(); } catch { /* ignore */ }
        try { removeCreated(); } catch { /* ignore */ }
        try { removeDisposed(); } catch { /* ignore */ }
        for (const entry of runtime.agentDisposers.splice(0)) {
          try { entry.remove(); } catch { /* ignore */ }
        }
      };
    }, 'dsh-dynamic-tools: narrow tools (per-agent scope)')));
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 挂 system-prompt/assemble 失败（已忽略）：${String(error)}`);
  }

  // ①-b 会话级收窄 —— ★ **本宿主真正干活的那条路**。
  //
  //   真机读数钉死了这件事：三条 assemble 计数与 providerCalls 全为 0，
  //   请求头 204 个工具一个没少 ⇒ 本宿主版本**没有「组装」环节在跑**，
  //   工具表直接从注册表出去。assemble 这条路作废。
  //
  //   改用宿主自己的做法（dsh-subagent/lib/index.js:395）：
  //   「childCtx.tools.restrict(composition.toolFilter)」——
  //   在**会话作用域**上一次性 deny 掉非常驻工具。
  //   作用点：宿主下一轮组装时，dsh-tools 的 provider 读的是 view(scope).visible
  //   （dsh-tools/lib/index.js:2802 + 3069），收窄后的清单自然就进去了。
  //
  //   ★ 时机很重要：必须**早于第一次组装**。所以：
  //     ① 新会话 → agent/created 事件（宿主创建会话时就派发）；
  //     ② 已在跑的会话 → agents.list() 逐个补；
  //     ③ 兜底 → agent/pre-step（每步都带 agent；漏掉的会话从第二步起生效）。
  try {
    track(reg('restrictHook', () => ctx.effect(() => {
      // 新会话：创建时就收窄。
      const removeCreated = ctx.on('agent/created', (payload) => {
        try {
          applyRestrict(runtime, payload?.agent, 'agent/created');
        } catch (error) {
          runtime.log.warn('dsh-dynamic-tools: 给新会话收窄失败（已忽略）：' + String(error));
        }
      });
      // 已经在跑的会话：逐个补上。
      let agents = null;
      try {
        agents = optionalService(ctx, 'agents');
      } catch (error) {
        runtime.diagnose.agentsSkipReason = 'agents 读取失败：' + String(error);
      }
      if (!agents || typeof agents.list !== 'function') {
        runtime.diagnose.agentsSkipReason = runtime.diagnose.agentsSkipReason ?? 'agents 服务不可用';
      } else {
        try {
          const live = agents.list();
          const list = Array.isArray(live) ? live : [];
          runtime.diagnose.agentsSeen = list.length;
          for (const agent of list) {
            try {
              applyRestrict(runtime, agent, 'agents.list()');
            } catch (error) {
              runtime.log.warn('dsh-dynamic-tools: 给已有会话收窄失败（已忽略）：' + String(error));
            }
          }
          if (list.length === 0) {
            // ★ 不许静默：列表为空本身就是一个**读数**
            //   （说明插件加载时还没有会话；新会话靠 agent/created 事件）。
            runtime.diagnose.agentsSkipReason =
              'agents.list() 返回 0 个会话（插件加载时还没有会话；新会话靠 agent/created 事件）';
          }
        } catch (error) {
          runtime.diagnose.agentsSkipReason = 'agents.list() 失败：' + String(error);
          runtime.log.warn('dsh-dynamic-tools: 枚举已有会话失败（已忽略）：' + String(error));
        }
      }
      return () => {
        try { removeCreated(); } catch { /* ignore */ }
        for (const dispose of runtime.restrictDisposers.splice(0)) {
          try { dispose(); } catch { /* ignore */ }
        }
      };
    }, 'dsh-dynamic-tools: restrict tools per agent scope')));
  } catch (error) {
    runtime.log.warn('dsh-dynamic-tools: 挂 restrict 收窄失败（已忽略）：' + String(error));
  }

  // ② 观察工具调用 —— 只观察，永远 return next()。
  try {
    track(reg('preExecuteHook', () => ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
      try {
        const toolName = typeof exec?.name === 'string' ? exec.name.trim() : '';
        if (toolName) {
          const state = stateOf(exec?.agent);
          const args = exec?.args ?? exec?.arguments ?? {};
          observeToolCall(state.order, { tool: toolName, args });
          // ★ 安全底线：模型凭记忆调了一个当前被收起的工具 —— 把它放出来（并记住它），
          //   绝不允许因为「工具被收起来了」而拒绝这次调用。
          //   ★ 同时给一句提示（走 pre-step 注入通道，下一轮模型看得见）：
          //   「直接调用了一个被收起的工具」这件事本身值得告诉模型一次。
          if (state.hiddenNames.has(toolName)) {
            state.activated.add(toolName);
            state.pendingHints.push(`提示（不拦）：「${toolName}」刚才被直接调用，已放出来（此后本会话一直可见）；下次可以先用 tool_search / dynamic_tools_search 提前找它。`);
          }
        }
      } catch (error) {
        log.warn(`dsh-dynamic-tools: 观察工具调用失败（已忽略）：${String(error)}`);
      }
      // ★ 永远放行：这一层没有拒绝权。
      return next();
    }), 'dsh-dynamic-tools: observe tool calls')));
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 挂 tools/pre-execute 失败（已忽略）：${String(error)}`);
  }

  // ②-b 阶段推进 —— 监听**工具结果**，只认结构化字段。
  //
  //   ★★ 钩子名是**实测**出来的，不是猜的：
  //     宿主源码 dsh-tools/lib/pipeline.js:668
  //       `this.ctx.waterfall(scopeTarget(this.tools, exec.agent), "tools/post-execute", exec, result, () => Promise.resolve({ kind: "accept" }))`
  //     ⇒ 事件名就是 **'tools/post-execute'**，监听器签名是 (exec, result, next)。
  //   ★ 为什么挂在**全局** ctx 上也会被叫到：
  //     宿主用 scopeTarget(...) 派发，而 dsh-scope/src/index.ts:170-185 的过滤器是
  //       `const tag = scopeOf(ctx); if (tag === undefined) return true;`
  //     —— **没有作用域标签**的 ctx（插件自己那个就是）一律放行；
  //     带标签的（会话作用域上的）也会被叫到，因为事件沿作用域链向上流。
  //   ★ 这一层**没有拒绝权**：永远把下游的决定原样透传出去（return next()）。
  //   ★ 如果真机上 postExecuteCalls 一直是 0，说明这个钩子没被派发 ——
  //     那就**照实说**，绝不改回「从调用顺序推断」，也不许自己发明第三个钩子名字。
  try {
    track(reg('postExecuteHook', () => ctx.effect(() => ctx.on('tools/post-execute', async (exec, result, next) => {
      try {
        runtime.diagnose.postExecuteCalls += 1;
        observePhaseSignal(runtime, exec, result);
      } catch (error) {
        runtime.log.warn(`dsh-dynamic-tools: 观察工具结果失败（已忽略）：${String(error)}`);
      }
      // ★ 永远透传下游决定：这一层没有拒绝权。
      return typeof next === 'function' ? next() : { kind: 'accept' };
    }), 'dsh-dynamic-tools: phase signals (tools/post-execute)')));
  } catch (error) {
    runtime.log.warn(`dsh-dynamic-tools: 挂 tools/post-execute 失败（已忽略）：${String(error)}`);
  }

  // ③ 注入提示 —— 必须 spread 原 decision，注入消息必须带 id。
  try {
    track(reg('preStepHook', () => ctx.effect(() => ctx.on('agent/pre-step', async (payload, next) => {
      // ★ 兜底：漏掉 agent/created 的会话，在这里补一次收窄。
      //   pre-step 每步都带 agent；补上的收窄从**下一步**的组装起生效
      //   （本宿主 assemble 在 pre-step 之前跑：dsh-agent-loop/lib/index.js:907 → :909）。
      try {
        applyRestrict(runtime, payload?.agent, 'agent/pre-step');
      } catch (error) {
        runtime.log.warn('dsh-dynamic-tools: pre-step 补收窄失败（已忽略）：' + String(error));
      }
      const decision = await next();
      try {
        if (!decision || typeof decision !== 'object') return decision;
        if (decision.kind === 'reject') return decision;
        const messages = decision.messages;
        // messages 不是数组时原样返回（fail-open）。
        if (!Array.isArray(messages)) return decision;

        const state = stateOf(payload?.agent);
        const injected = [];

        // ★ 阶段提示（走每回合通道）：**每个阶段只念一次**，阶段没变就不重复念（避免唠叨）。
        //   这句话必须讲清三件事：为什么要宣告（手法 1 先讲原则）、不宣告会怎样（手法 2 说清后果）、
        //   什么时候不该宣告（手法 3 白名单+黑名单成对）—— 见 docs/model-guidance-first.md 第 2 节。
        //   规格（每阶段做完的判据等）放在 dynamic_tools_phase 的 description 里（第 3 节）。
        if (runtime.phasesEnabled) {
          const phaseId = state.phase;
          if (phaseId && !state.phasePromptShown.has(phaseId)) {
            state.phasePromptShown.add(phaseId);
            const prompt = stagePromptText(runtime, state);
            if (prompt) injected.push(makeInjectedMessage(prompt));
          }
        }

        // 顺序提示：发现跳步时提一句，从不拦截。
        if (normalized.orderHints) {
          const hints = drainHints(state.order, { orderHints: normalized.orderHints });
          const list = Array.isArray(hints) ? hints : (typeof hints === 'string' ? [hints] : []);
          for (const hint of list) {
            if (typeof hint === 'string' && hint.trim()) injected.push(makeInjectedMessage(hint));
          }
        }

        // 一次性唤起（tool_search）。
        while (state.pendingHints.length > 0) {
          const hint = state.pendingHints.shift();
          if (typeof hint === 'string' && hint.trim()) injected.push(makeInjectedMessage(hint));
        }

        if (injected.length === 0) return decision;
        // ★ 必须 spread 原 decision：只回 { messages } 会把一轮拆成多轮。
        return { ...decision, messages: [...messages, ...injected] };
      } catch (error) {
        log.warn(`dsh-dynamic-tools: 注入提示失败（已放行原 decision）：${String(error)}`);
        return decision;
      }
    }), 'dsh-dynamic-tools: order hints')));
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 挂 agent/pre-step 失败（已忽略）：${String(error)}`);
  }

  // ★ 注册全部跑完后**再写一次** boot.json：这一次里的 diagnose.registrations
  // 才是「注册后的真实结果」（成功是 ok:true，失败带错误原文 + stack 前 600 字符）。
  writeBoot();

  // ★★ 再排一个**延后**的补写：cordis 的 ctx.effect 回调可能在 apply() 之后才跑，
  //   那时上面那次 writeBoot 记的还是「还没注册」的快照 —— 读数会骗人
  //   （曾经就骗过一次：registrations 里少了 phaseTool，看不出是没注册还是没跑）。
  //   setTimeout(0) 排在所有 effect 回调之后，届时 diagnose 里的真实结果才写进盘。
  setTimeout(() => {
    try { writeBoot(); } catch { /* 写不下去也不许影响插件 */ }
  }, 0);

  return () => { for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* ignore */ } } };
}
