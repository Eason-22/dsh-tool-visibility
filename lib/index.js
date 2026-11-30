/**
 * lib/index.js — dsh-dynamic-tools 的宿主接线层
 *
 * 这一层只做「接线」，不做判定：
 *   - 判定（谁该常驻、谁该按需）交给 lib/policy.js；
 *   - 检索（按能力找回被收起的工具）交给 lib/search.js；
 *   - 顺序提示（发现跳步时提一句）交给 lib/order.js。
 *
 * 本文件与宿主的三处接触点，以及为什么这么接：
 *
 *   ① `system-prompt/assemble` —— 收窄模型可见的工具列表（省 token）。
 *      这里**必须 fail-open**：整段包 try/catch，任何异常都原样 `return assembly`。
 *      理由：让会话里的工具「凭空消失」是最严重的事故形态（本机真实事故：
 *      lazy-tools 收窄后 write/edit/subagent 一起不见，会话当场废掉）。
 *      一个字节都不改地放行，比「少省一点 token」重要一万倍。
 *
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

/** 插件名（宿主靠它加载）。 */
export const name = 'dsh-dynamic-tools';

/** 需要注入的服务：只有 tools（两个工具都挂在 tools 上）。 */
export const inject = ['tools'];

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
        activated: { type: 'array', items: { type: 'string' }, description: '已取回的工具名' },
        order: { type: 'object', description: '顺序提示进度' },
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
      const last = status.lastAssemble;
      if (last && typeof last === 'object') {
        lines.push(`上次组装：可见 ${last.visible ?? '?'} 个，保留 ${last.kept ?? '?'} 个，收起 ${last.hidden ?? '?'} 个，省约 ${last.savedTokens ?? 0} tokens。`);
      } else {
        lines.push('上次组装：还没有记录。');
      }
      const activated = Array.isArray(status.activated) ? status.activated : [];
      lines.push(activated.length > 0
        ? `已取回（此后一直可见）：${activated.join(', ')}`
        : '已取回：还没有。');
      // 顺序进度来自 lib/order.js 的 describeProgress：{ done: string[], pending: string[] }。
      const order = status.order ?? {};
      const done = Array.isArray(order.done) ? order.done : [];
      const pending = Array.isArray(order.pending) ? order.pending : [];
      lines.push(`顺序进度：已做 ${done.length > 0 ? done.join('、') : '（还没做）'}；未做 ${pending.length > 0 ? pending.join('、') : '（没有欠项）'}。`);
      return [{ type: 'text', text: lines.join('\n') }];
    },
    async execute(_args = {}, exec) {
      try {
        const state = stateOf(exec?.agent);
        let progress = {};
        try {
          progress = describeProgress(state.order) ?? {};
        } catch { /* 顺序进度取不到不影响状态自报 */ }
        const last = state.lastAssemble;
        return {
          enabled: config.enabled,
          narrow: config.narrow,
          orderHints: config.orderHints,
          version,
          dataDir,
          learned: describeLearned(learned, new Date()),
          learnedSource,
          lastAssemble: last
            ? {
                at: last.at,
                visible: last.visible,
                kept: last.kept,
                hidden: last.hidden,
                savedTokens: last.savedTokens,
              }
            : null,
          activated: [...state.activated],
          order: progress,
        };
      } catch (error) {
        log.warn(`dsh-dynamic-tools: dynamic_tools_status 失败（已忽略）：${String(error)}`);
        return {
          enabled: config.enabled,
          narrow: config.narrow,
          orderHints: config.orderHints,
          version,
          dataDir,
          learned: describeLearned(learned, new Date()),
          learnedSource,
          lastAssemble: null,
          activated: [],
          order: {},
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
 * 插件入口。
 *
 * @param {any} ctx 宿主注入的上下文（工具、事件、日志都在这里）。
 * @param {Record<string, unknown>} [config] profile 里写的配置。
 */
export function apply(ctx, config = {}) {
  const log = makeLogger(ctx);
  const normalized = normalizeConfig(config, log);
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
    },
    assembleCalls: 0,
    lastAssemble: null,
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

  const runtime = { config: normalized, log, version, dataDir, learned, learnedSource };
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

  // ① 收窄工具列表 —— fail-open，异常时一个字节都不改地放行。
  try {
    track(reg('assembleHook', () => ctx.effect(() => ctx.on('system-prompt/assemble', async (assembly, context) => {
      try {
        if (!assembly || !Array.isArray(assembly.tools) || assembly.tools.length === 0) return assembly;
        const agent = context?.scope;
        const state = stateOf(agent);

        const toolNames = [];
        for (const tool of assembly.tools) {
          const toolName = typeof tool?.name === 'string' ? tool.name.trim() : '';
          if (toolName) toolNames.push(toolName);
        }
        if (toolNames.length === 0) return assembly;

        const decision = decide({ toolNames, config: normalized, learned });

        // 判定层已经保证「保护名单永远赢」，这里再挡一次：保护工具一个都不许少。
        const hidden = new Map();
        for (const [toolName, reason] of decision.hidden) {
          if (PROTECT_SET.has(toolName)) continue;
          // 已取回的工具不再收（取回 = 本会话永久可见）。
          if (state.activated.has(toolName)) continue;
          hidden.set(toolName, reason);
        }

        // 清单存的是「收窄之前」的完整列表：tool_search 要能从里面找回被收的工具。
        state.catalog = assembly.tools.map(toCatalogEntry).filter((entry) => entry !== null);
        state.hiddenNames = new Set(hidden.keys());

        if (hidden.size === 0) {
          state.lastAssemble = {
            at: new Date().toISOString(),
            visible: toolNames.length,
            kept: toolNames.length,
            hidden: 0,
            savedTokens: 0,
          };
          return assembly;
        }

        const kept = assembly.tools.filter((tool) => !hidden.has(tool?.name));
        let savedBytes = 0;
        for (const tool of assembly.tools) {
          if (hidden.has(tool?.name)) savedBytes += toolBytes(tool);
        }
        state.lastAssemble = {
          at: new Date().toISOString(),
          visible: toolNames.length,
          kept: kept.length,
          hidden: hidden.size,
          savedTokens: estimateTokens(savedBytes),
        };

        // 一次性唤起：模型看不见被收的工具就永远不会想到去取它。
        // ★ 只排进待发队列，不在这里改 messages —— 注入统一走 pre-step 通道。
        if (!state.nudgeSent) {
          state.nudgeSent = true;
          state.pendingHints.push(nudgeText(hidden.size));
        }

        return { ...assembly, tools: kept };
      } catch (error) {
        // ★ fail-open：原样返回，一个字节都不改。
        log.warn(`dsh-dynamic-tools: 收窄工具列表失败（已放行原列表）：${String(error)}`);
        return assembly;
      }
    }), 'dsh-dynamic-tools: narrow tools')));
  } catch (error) {
    log.warn(`dsh-dynamic-tools: 挂 system-prompt/assemble 失败（已忽略）：${String(error)}`);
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
          if (state.hiddenNames.has(toolName)) state.activated.add(toolName);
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

  // ③ 注入提示 —— 必须 spread 原 decision，注入消息必须带 id。
  try {
    track(reg('preStepHook', () => ctx.effect(() => ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next();
      try {
        if (!decision || typeof decision !== 'object') return decision;
        if (decision.kind === 'reject') return decision;
        const messages = decision.messages;
        // messages 不是数组时原样返回（fail-open）。
        if (!Array.isArray(messages)) return decision;

        const state = stateOf(payload?.agent);
        const injected = [];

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

  return () => { for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* ignore */ } } };
}
