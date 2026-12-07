#!/usr/bin/env node
/**
 * scripts/verify-catalog-scope.mjs —— 清单只列「本会话工具池」里的工具（task-30）。
 *
 * 这条自检证明什么（真事故，一条不多一条不少）：
 *   ① tool_visibility_list 的清单**不许出现本会话根本不存在**的工具。
 *      真事故：清单里冒出 exit_plan_mode —— 它是**条件式注册**的
 *      （宿主 executable() 对带 when 条件的工具一律返回空；这一步它根本不在
 *      本会话的可用集合里）。模型拿清单里的名字去调只会得到 unknown tool
 *      —— 那是清单在骗人。
 *   ② 读不到本会话工具池时（view() 读不到）**兜底**：清单不许整个清空
 *      —— 空清单比「多几项可能调不通的名字」更糟。
 *   ③ 反过来：「本会话真被收走的」工具**必须还在**清单里
 *      （它们能经 tool_visibility_invoke 调 —— 这是这个插件存在的意义）。
 *
 * ★ 假数据照着**真机**的形状抄（宿主 tools.view 的真实返回）：
 *   { visible: Map, registrations: Map, knownNames: Set, restrictableNames: Set }
 *   条件式注册 = registrations.get(name).when 有值。
 *   假 ctx 的 schemas() 给**所有注册过的**名字（比本会话多）—— 那正是 bug 的源头。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import { fallbackCatalog } from '../lib/index.js';

/* ═══════════════ 假数据集 ═══════════════ */

/** 本会话明面、这一步真能调的工具。 */
const VISIBLE_TOOL = 'ops_bash';
/** 条件式注册的工具（只在计划模式才有）—— 这一步不在本会话的可用集合里。 */
const OUT_OF_POOL_TOOL = 'exit_plan_mode';
/** 本会话真被收走的工具（能被 tool_visibility_invoke 调）。 */
const HIDDEN_TOOL = 'zz_hidden_tool';

const SCHEMAS = [
  { name: VISIBLE_TOOL, description: 'Run a Bash command.', parameters: null },
  { name: OUT_OF_POOL_TOOL, description: 'Exit plan mode.', parameters: null },
  { name: HIDDEN_TOOL, description: 'A tool that is currently hidden.', parameters: null },
];

/**
 * 造一个假宿主（形状照真机抄）。
 * @param {object} [options]
 * @param {any} [options.viewResult] view() 的返回值（undefined = 读不到）
 * @param {boolean} [options.hasView] 宿主有没有 view() 这个 API
 * @param {string[]} [options.names] schemas() 给哪些名字（默认全给）
 */
function makeCtx({ viewResult, hasView = true, names } = {}) {
  const picked = names ? SCHEMAS.filter((item) => names.includes(item.name)) : SCHEMAS;
  const ctx = {
    tools: {
      // schemas() 给的是「所有注册过的」名字 —— 比本会话多（bug 的源头之一）
      schemas: () => picked,
      // 只有 ops_bash 这一步真能调（宿主口径：条件式注册的调不了）
      executable: (name) => name === VISIBLE_TOOL,
    },
  };
  if (hasView) ctx.tools.view = () => viewResult;
  return ctx;
}

/**
 * 造一个假会话（agent 上带 ctx —— 真机上 agent.ctx 就是宿主 ctx）。
 * @param {any} ctx
 */
function makeAgent(ctx) {
  return { id: 'zz-fake-agent', ctx };
}

/** 宿主视图：真机形状（Map / Set）。 */
function hostView({ visible, conditional = [], restrictable = [] }) {
  const visibleMap = new Map();
  const registrationsMap = new Map();
  for (const name of visible) {
    const definition = { name };
    visibleMap.set(name, definition);
    registrationsMap.set(name, { definition });
  }
  for (const name of conditional) {
    // 条件式注册：宿主 register(definition, { when }) —— executable() 对它一律返回空
    const definition = { name };
    visibleMap.set(name, definition);
    registrationsMap.set(name, { definition, when: () => true });
  }
  return {
    visible: visibleMap,
    registrations: registrationsMap,
    knownNames: new Set([...visible, ...conditional]),
    restrictableNames: new Set(restrictable),
  };
}

/* ═══════════════ 断言小工具 ═══════════════ */

const failures = [];
let total = 0;

/**
 * 记一条断言（出错也算红 —— 抛异常不许把自检带崩，要点名是哪一条）。
 * @param {string} label
 * @param {() => boolean} fn
 */
function check(label, fn) {
  total += 1;
  try {
    if (fn()) {
      console.log(`  [过] ${label}`);
      return true;
    }
    failures.push(label);
    console.log(`  [FAIL] ${label}`);
    return false;
  } catch (error) {
    failures.push(`${label} —— ${String(error)}`);
    console.log(`  [FAIL] ${label} —— ${String(error)}`);
    return false;
  }
}

function namesOf(catalog) {
  return catalog.map((entry) => entry.name);
}

/* ═══════════════ ① 清单只列本会话工具池里的名字 ═══════════════ */

console.log('一、清单只列本会话工具池里的名字（exit_plan_mode 那类不许出现）');

// 真事故的复现：全局 deny 名单（hidden）里带着 exit_plan_mode ⇒
// 老口径「凡是 hidden 里的名字无条件放行」会把它列进清单。
const GLOBAL_HIDDEN = new Set([OUT_OF_POOL_TOOL]);

const ctxHostShape = makeCtx({
  viewResult: hostView({ visible: [VISIBLE_TOOL], restrictable: [VISIBLE_TOOL] }),
});
const catalogHostShape = await fallbackCatalog(ctxHostShape, makeAgent(ctxHostShape), GLOBAL_HIDDEN);

check('本会话只有 ops_bash 时，清单里只有 ops_bash', () => {
  const names = namesOf(catalogHostShape);
  return names.length === 1 && names[0] === VISIBLE_TOOL;
});

check('本会话根本没有的工具（exit_plan_mode）不许出现在清单里', () => {
  return !namesOf(catalogHostShape).includes(OUT_OF_POOL_TOOL);
});

// 同一件事，用「数组形状」的 view 也得对（别只认一种形状）
const ctxArrayShape = makeCtx({
  viewResult: { visible: [VISIBLE_TOOL], restrictableNames: [VISIBLE_TOOL] },
});
const catalogArrayShape = await fallbackCatalog(ctxArrayShape, makeAgent(ctxArrayShape), GLOBAL_HIDDEN);

check('view() 给数组形状时，结论也一样（只含 ops_bash）', () => {
  const names = namesOf(catalogArrayShape);
  return names.length === 1 && names[0] === VISIBLE_TOOL;
});

// 真机口径：条件式注册的工具在 visible 里、但这一步调不了
const ctxConditional = makeCtx({
  viewResult: hostView({
    visible: [VISIBLE_TOOL],
    conditional: [OUT_OF_POOL_TOOL],
    restrictable: [VISIBLE_TOOL, OUT_OF_POOL_TOOL],
  }),
});
const catalogConditional = await fallbackCatalog(ctxConditional, makeAgent(ctxConditional), GLOBAL_HIDDEN);

check('条件式注册的工具（visible 里但这一步调不了）不进清单', () => {
  const names = namesOf(catalogConditional);
  return names.includes(VISIBLE_TOOL) && !names.includes(OUT_OF_POOL_TOOL);
});

/* ═══════════════ ② 读不到本会话工具池 ⇒ 兜底，不许清空清单 ═══════════════ */

console.log('');
console.log('二、view() 读不到时的兜底（清单不许整个清空）');

const ctxNoView = makeCtx({ viewResult: undefined });
const catalogNoView = await fallbackCatalog(ctxNoView, makeAgent(ctxNoView), GLOBAL_HIDDEN);

check('view() 返回 undefined 时，清单不为空', () => {
  return catalogNoView.length > 0;
});

check('view() 返回 undefined 时，本会话真能调的工具还在清单里', () => {
  return namesOf(catalogNoView).includes(VISIBLE_TOOL);
});

const ctxNoViewApi = makeCtx({ hasView: false });
const catalogNoViewApi = await fallbackCatalog(ctxNoViewApi, makeAgent(ctxNoViewApi), GLOBAL_HIDDEN);

check('宿主连 view() 都没有时，清单也不为空（兜底不是只挡一种读不到）', () => {
  return catalogNoViewApi.length > 0;
});

/* ═══════════════ ③ 本会话真被收走的工具必须还在清单里 ═══════════════ */

console.log('');
console.log('三、本会话真被收走的工具必须还在（它们能经 invoke 调）');

const ctxHidden = makeCtx({
  viewResult: hostView({
    visible: [VISIBLE_TOOL],
    restrictable: [VISIBLE_TOOL, HIDDEN_TOOL],
  }),
});
const catalogHidden = await fallbackCatalog(ctxHidden, makeAgent(ctxHidden), new Set([HIDDEN_TOOL]));

check('被收起的工具出现在清单里（不然模型永远找不到它的名字）', () => {
  return namesOf(catalogHidden).includes(HIDDEN_TOOL);
});

check('被收起的工具不影响明面工具也在清单里', () => {
  return namesOf(catalogHidden).includes(VISIBLE_TOOL);
});

/* ═══════════════ ④ 读不到 agent / 没有会话 ⇒ 不许整个清空 ═══════════════ */

console.log('');
console.log('四、没有会话信息时的兜底');

const catalogNoAgent = await fallbackCatalog(makeCtx({ hasView: false }), null, new Set());

check('没有 agent 时清单不为空（旧行为不许被改没）', () => {
  return catalogNoAgent.length > 0;
});

/* ═══════════════ 收尾 ═══════════════ */

console.log('');
if (failures.length === 0) {
  console.log(`verify-catalog-scope：${total} 条断言全部通过。`);
  process.exit(0);
}
console.log(`verify-catalog-scope：${failures.length}/${total} 条断言没过：`);
for (const item of failures) console.log(`  - ${item}`);
process.exit(1);
