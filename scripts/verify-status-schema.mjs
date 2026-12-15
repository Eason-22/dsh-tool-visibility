/**
 * 守住「输出 schema 严格校验」这个坑：**工具返回值里不许有 null 值**。
 *
 * ★ 为什么这个脚本还在（原来守的那个「状态」工具被删之后）：
 *   坑**没有**跟着那个工具一起消失 —— 宿主对工具输出 schema 是**严格校验**的：
 *   属性一旦声明了 type 却又拿到 null，整个工具会在**运行时**被判废
 *   （单测全绿、读代码也看不出问题，只有真机调用才炸）。真踩过两次：
 *     · value.lastAssemble must be an object
 *     · value.signalDepth must be an integer
 *   现在插件还活着、还在被改的工具有两个：
 *     · tool_visibility_list   —— 列出工具清单（概览 / 明细）
 *     · tool_visibility_invoke —— 按名字代理执行一个当前看不见的工具
 *   所以这个脚本改成守这两个工具：**它们的每一个对象字面量 return 都必须过 pruneNulls**。
 *   （文件名里的 "status" 是历史包袱 —— 那个工具没了，但这个坑还在，别按名字猜它守什么。）
 *
 * ★ 宿主的判定规则（读宿主 dsh-tools/src/json-schema.ts 的 checkValue 得到的，别凭印象改）：
 *   1. 属性**声明了 type** → null 不合法（报 "value.x" must be a string / an object …）。
 *   2. 属性**没声明 type** → 只要求「是合法 JSON」，null 合法。
 *   3. required 里的键必须**存在**（缺了报 missing required property）。
 *   ⇒ 推论：**自己造的字段**（schema 里声明了类型）不能有 null；
 *     **原样透传下游的字段**（schema 里没声明类型）可以是 null。
 *
 * 判据（每条都必须过）：
 *   1. pruneNulls 还在，且语义没变：数字 0 / false / 空串 / 空数组 / 空对象都留；
 *      Buffer / Date 这类非普通对象原样返回；值为 null 的键被删掉。
 *   2. tool_visibility_list 的 4 个 return 全过 pruneNulls，且没有一个裸的对象字面量 return。
 *   3. tool_visibility_invoke 的 4 个 return 全过 pruneNulls，且没有一个裸的对象字面量 return。
 *   4. 用这两个工具的**真实返回形状**过一遍 pruneNulls：
 *      自己造的字段里一个 null 都不剩；透传字段（value / content）一个字节都没被动过。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '../lib/index.js');
const code = fs.readFileSync(SRC, 'utf8');

let pass = 0;
const fails = [];
const check = (name, cond, extra) => {
  if (cond) { pass += 1; return; }
  fails.push(name + (extra ? `  [${extra}]` : ''));
};

/**
 * 从源码里把一个具名函数抠出来（不加载整个插件，避免副作用）。
 * 函数结尾用大括号配平找 —— 不靠正则猜。
 * @param {string} name
 * @returns {string|null}
 */
function extractFunction(name) {
  const start = code.indexOf(`function ${name}(`);
  if (start < 0) return null;
  const open = code.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) { end = i + 1; break; }
    }
  }
  if (end < 0) return null;
  return code.slice(start, end);
}

/** 统计「过了 pruneNulls 的对象字面量 return」有几处。 */
const countWrapped = (src) => (src.match(/return\s+pruneNulls\(\{/g) || []).length;
/** 统计「裸的对象字面量 return」有几处（这种 return 一定是漏网的）。 */
const countBare = (src) => (src.match(/return\s*\{/g) || []).length;

/** 找出值里所有 null 的路径（顶层与嵌套都查）。 */
const findNullPaths = (value, prefix = '') => {
  const out = [];
  if (value === null) { out.push(prefix || '<root>'); return out; }
  if (Array.isArray(value)) {
    value.forEach((item, i) => out.push(...findNullPaths(item, `${prefix}[${i}]`)));
    return out;
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    for (const [k, v] of Object.entries(value)) out.push(...findNullPaths(v, prefix ? `${prefix}.${k}` : k));
  }
  return out;
};

// ── pruneNulls：抠出来单独跑 ──
const pruneSrc = extractFunction('pruneNulls');
const prune = pruneSrc
  // eslint-disable-next-line no-new-func
  ? new Function(`${pruneSrc}; return pruneNulls;`)()
  : null;
check('源码里存在 pruneNulls 函数', typeof prune === 'function');

if (typeof prune === 'function') {
  // ── ① pruneNulls 的语义没变 ──
  const falsy = { zero: 0, no: false, empty: '', list: [], map: {} };
  const kept = prune(falsy);
  check('数字 0 保留', kept.zero === 0);
  check('false 保留', kept.no === false);
  check('空字符串保留', kept.empty === '');
  check('空数组保留', Array.isArray(kept.list) && kept.list.length === 0);
  check('空对象保留', kept.map && typeof kept.map === 'object' && Object.keys(kept.map).length === 0);

  const d = new Date(0);
  check('Date 原样返回（不被拆成空对象）', prune({ at: d }).at === d);
  const buf = Buffer.from('dsh');
  check('Buffer 原样返回（不被拆成空对象）', prune({ b: buf }).b === buf);

  // 值为 null 的键必须被删掉 —— 这正是宿主那条规则的正解：
  // 「取不到值就填 null」会让整个工具被判废，正确做法是干脆不放这个键。
  const dropped = prune({ lastError: null, ok: 1 });
  check('值为 null 的键被删掉', !('lastError' in dropped) && dropped.ok === 1);

  // ── ②③ 两个工具的 return 全过 pruneNulls ──
  const listSrc = extractFunction('makeMetaListTool');
  const invokeSrc = extractFunction('makeMetaInvokeTool');
  check('源码里存在 makeMetaListTool（列表工具）', typeof listSrc === 'string');
  check('源码里存在 makeMetaInvokeTool（代理执行工具）', typeof invokeSrc === 'string');

  if (listSrc) {
    check(
      // ★ 2026-12-13（t40）：判据从**写死 4** 改成「**至少**那 4 条已知拒绝路径还在」。
      //   代理工具新增了拒绝路径（参数类型不对 / 字符串不是合法 JSON）⇒ 写死数字会误伤；
      //   真正要守的是「没有一个裸的对象字面量 return」（下面那条断言）＋「已知路径不许少」。
      'tool_visibility_list 的 4 个已知 return 都过 pruneNulls',
      countWrapped(listSrc) >= 4,
      `实际 ${countWrapped(listSrc)} 处`,
    );
    check(
      'tool_visibility_list 没有裸的对象字面量 return',
      countBare(listSrc) === 0,
      `实际 ${countBare(listSrc)} 处`,
    );
  }
  if (invokeSrc) {
    check(
      // ★ 2026-12-05（task-52）：第 4 个 return 是「受保护的底线工具不许走代理」那条拒绝路径
      //   （edit / write / todo_write / ask_user_question / skill —— 代理调用不产生
      //   宿主会话事件里的 tool/call ⇒ 下游插件核验同意会永远失败 ⇒ 必须原生调用）。
      // ★ 2026-12-13（t40）：同上 —— 新增的拒绝路径（参数类型检查）也必须过 pruneNulls，
      //   所以「条数」只会增不会减；写死 4 会把合法新增判成红。
      'tool_visibility_invoke 的 4 个已知 return 都过 pruneNulls',
      countWrapped(invokeSrc) >= 4,
      `实际 ${countWrapped(invokeSrc)} 处`,
    );
    check(
      'tool_visibility_invoke 没有裸的对象字面量 return',
      countBare(invokeSrc) === 0,
      `实际 ${countBare(invokeSrc)} 处`,
    );
  }

  // ── ④ 用两个工具的真实返回形状过一遍 ──
  // tool_visibility_list 的四个分支（照 lib/index.js 的源码抄的形状）
  const listShapes = {
    '取不到清单': {
      ok: false, mode: 'detail', keyword: '记忆', package: '', total: 0, matched: 0,
      groups: [], tools: [], note: '取不到工具清单：等模型跑一轮后再查一次。',
    },
    '概览': {
      ok: true, mode: 'overview', keyword: '', package: '', total: 214, matched: 0,
      groups: [
        { package: 'dsh-codekg', zh: '代码图谱', byPrefix: false, count: 3, names: ['codekg_build', 'codekg_diff', 'codekg_query'] },
        { package: 'ops＊', zh: '', byPrefix: true, count: 12, names: ['ops_bash', 'ops_grep'] },
      ],
      tools: [], note: '共 214 个工具，分在 12 组里。',
    },
    '明细': {
      ok: true, mode: 'detail', keyword: '记忆', package: '', total: 214, matched: 1, groups: [],
      tools: [
        { name: 'mnemon_recall', purpose: '回忆历史记忆', params: 'query（必填，记忆检索词）', package: 'dsh-memory', matchedBy: '工具名命中' },
      ],
      note: '与「记忆」相关的工具 1 个：',
    },
    '出错': {
      ok: false, mode: 'overview', keyword: '', package: '', total: 0, matched: 0,
      groups: [], tools: [], note: '列出失败：boom',
    },
  };
  for (const [name, shape] of Object.entries(listShapes)) {
    const cleaned = prune(shape);
    const nulls = findNullPaths(cleaned);
    check(`tool_visibility_list 的「${name}」返回里没有 null`, nulls.length === 0, nulls.join(', '));
  }
  const cleanedDetail = prune(listShapes['明细']);
  check(
    'tool_visibility_list 的字段值原样保留',
    cleanedDetail.total === 214
      && cleanedDetail.matched === 1
      && cleanedDetail.tools[0].name === 'mnemon_recall'
      && cleanedDetail.tools[0].package === 'dsh-memory'
      && cleanedDetail.tools[0].matchedBy === '工具名命中',
  );

  // tool_visibility_invoke 的四个分支（value / content 是**下游原样透传**，不许动）
  const PASSTHROUGH = ['value', 'content'];
  const invokeShapes = {
    'tool 是空的': {
      ok: false, tool: '', isError: false, content: [], value: null,
      text: '', error: '', note: 'tool 是空的：写工具的准确名字。',
    },
    '成功但下游没有结构化结果': {
      ok: true, tool: 'ops_bash', isError: false, content: [{ type: 'text', text: 'hi' }],
      value: null, text: 'hi', error: '', note: '「ops_bash」已执行完成（代理调用），下面是它的真实返回。',
    },
    '成功且下游结构化结果里带 null': {
      ok: true, tool: 'x', isError: false, content: [],
      value: { ok: true, extra: null }, text: '{"ok":true}', error: '', note: '「x」已执行完成（代理调用）。',
    },
    '下游自己报错': {
      ok: false, tool: 'x', isError: true, content: [{ type: 'text', text: 'boom' }],
      value: null, text: 'boom', error: 'boom', note: '「x」自己报了错：看 error（原文）与 content。',
    },
    // ★ 2026-12-05（task-52）：第 5 个分支 —— 受保护的底线工具不许走代理。
    //   代理调用不产生宿主会话事件里的 tool/call ⇒ 下游插件（dsh-secret-vault）
    //   靠那条事件核验「用户同意了」⇒ 代理调用永远 not-approved ⇒ 必须原生调用。
    '受保护工具被拒': {
      ok: false, tool: 'ask_user_question', isError: true, content: [], value: null,
      text: '「ask_user_question」是受保护的宿主工具，必须原生调用，不能走代理。',
      error: '', note: '已拒绝：「ask_user_question」必须原生调用（它是受保护的宿主工具）。',
    },
  };
  for (const [name, shape] of Object.entries(invokeShapes)) {
    const cleaned = prune(shape, PASSTHROUGH);
    // 只看「自己造的字段」—— 透传字段（value / content）不在这一轮里。
    const envelope = { ...cleaned };
    delete envelope.value;
    delete envelope.content;
    const nulls = findNullPaths(envelope);
    check(`tool_visibility_invoke 的「${name}」自己造的字段里没有 null`, nulls.length === 0, nulls.join(', '));
    check(
      `tool_visibility_invoke 的「${name}」原样透传 value`,
      cleaned.value === shape.value,
      'value 被改动了',
    );
    check(
      `tool_visibility_invoke 的「${name}」原样透传 content`,
      JSON.stringify(cleaned.content) === JSON.stringify(shape.content),
      'content 被改动了',
    );
  }
  // 透传字段里的 null 必须**留着**：它在 schema 里没声明 type，宿主那边 null 是合法的。
  const keptPassthrough = prune(invokeShapes['成功且下游结构化结果里带 null'], PASSTHROUGH);
  check(
    '透传字段里的 null 原样留着（schema 没声明 type，null 合法）',
    !!keptPassthrough.value && keptPassthrough.value.extra === null,
    '下游的 null 被删掉了 —— 那是在篡改别人的数据',
  );
}

if (fails.length) {
  console.error('verify-status-schema（输出严格 schema 闸）：失败');
  for (const f of fails) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`verify-status-schema（输出严格 schema 闸）：${pass} 条断言全部通过。`);
process.exit(0);
