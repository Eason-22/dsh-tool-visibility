#!/usr/bin/env node
/**
 * scripts/verify-lock-ask-user-question.mjs —— 「ask_user_question 进锁」的自检（2026-12-05 task-53）。
 *
 * 这条验证证明四件事（任务单 task-53 的 ④，一条不多一条不少）：
 *
 *   ① **锁的优先级高于用户的收起名单**：
 *      造一份「显式 hiddenTools **不含** ask_user_question」的假配置
 *      ⇒ 宿主侧的常驻判定里**仍然有** ask_user_question（它被锁住了，用户的收起名单压不住）。
 *
 *   ② **回归（没把整条路径改坏）**：
 *      同一份配置下，**非锁的工具照常被收**（不在收起名单里 ⇒ 常驻；在里面 ⇒ 被收）。
 *
 *   ③ **设置页那一行是灰的**：
 *      渲染出来的 HTML 里，ask_user_question 那一行的勾选框带 disabled，
 *      徽章文字是「基础能力 · 不可收起」（英文版是 "Core capability · cannot be hidden"）。
 *
 *   ④ **锁名单正好 3 个工具**：
 *      tool_visibility_list / tool_visibility_invoke / ask_user_question
 *      —— 一个不多一个不少（用户 2026-12-05 拍板）。
 *
 * ★ 为什么「显式名单」这一档必须单独造夹具：
 *   默认配置（收起名单为空）⇒ 一个都不收起 ⇒ 什么都看得见 ⇒ 那条路证明不了任何事。
 *   ★ 收起名单口径（2026-12-07 task-29）：判定的唯一真相是 **hiddenTools**
 *     （不在里面 = 常驻，在里面 = 收起；锁名单永远常驻、压不住）。
 *     ⇒ 这条自检的夹具一律**直接给一份 hiddenTools 名单**（不再有老那两份名单）。
 *
 * ★ 为什么设置页那一行要用**真的渲染**（而不是查源码里有没有那句话）：
 *   判据要证明「用户看到的是灰的框 + 那枚徽章」——只有真的渲染一次才算数。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import {
  LOCKED_TOOL_NAMES,
  SELF_TOOL_NAME_PREFIX,
  isLockedToolName,
  isResident,
  setRuntimeOwnership,
} from '../lib/packages.js';
import {
  PAGE_COPY,
  PAGE_COPY_EN,
  buildGroups,
  buildViewModel,
  isLockedTool,
  lockedToolNote,
  renderToHtml,
  toolIsResident,
} from '../lib/settings-page.js';

/* ═══════════════ 断言小工具：失败时必须点名是哪一条没过 ═══════════════ */

const failures = [];
let total = 0;

function check(label, ok, expected, actual) {
  total += 1;
  if (ok) {
    console.log(`  [过] ${label}`);
    return true;
  }
  const text = `${label} —— 期望 ${expected}，实际 ${actual}`;
  failures.push(text);
  console.log(`  [FAIL] ${text}`);
  return false;
}

function finish(title) {
  if (failures.length === 0) {
    console.log(`\n${title}：${total} 条断言全部通过。`);
    process.exit(0);
  }
  console.log(`\n${title}：${failures.length}/${total} 条断言没过：`);
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}

/* ═══════════════ 常量 ═══════════════ */

/** 被锁的三个工具（用户 2026-12-05 拍板：一个不多一个不少）。 */
const LOCKED_THREE = Object.freeze([
  'tool_visibility_list',
  'tool_visibility_invoke',
  'ask_user_question',
]);

/** 对照组：非锁的工具（必须照常被收）。 */
const ORDINARY = 'zz_ordinary_tool';

/** 本插件自己的两个元工具（按**前缀**认，不在显式名单里）。 */
const SELF_TOOLS = Object.freeze([
  'tool_visibility_list',
  'tool_visibility_invoke',
]);

/* ═══════════════ 固定归属夹具（结果不许随「本机装了什么」变） ═══════════════ */

const FIXED_OWNERSHIP = {
  tools: {
    ask_user_question: '@deepseek-ai/dsh-tool-ask-user',
    [ORDINARY]: 'dsh-ordinary-plugin',
    ...Object.fromEntries(SELF_TOOLS.map((name) => [name, 'dsh-tool-visibility'])),
  },
  hostPackageTools: {},
  hostToolNames: [],
};
setRuntimeOwnership(FIXED_OWNERSHIP);

/* ═══════════════ ① 锁名单：正好 3 个 ═══════════════ */

console.log('== verify-lock-ask-user-question：ask_user_question 进锁 ==');
console.log('');
console.log('① 锁名单：正好 3 个工具（用户拍板：一个不多一个不少）');

check(
  `显式锁名单正好是那 1 个（${LOCKED_TOOL_NAMES.join('、')}）`,
  LOCKED_TOOL_NAMES.length === 1 && LOCKED_TOOL_NAMES.includes('ask_user_question'),
  '1 个且含 ask_user_question',
  `${LOCKED_TOOL_NAMES.length} 个：${LOCKED_TOOL_NAMES.join('、') || '无'}`,
);

check(
  `锁认得那 3 个（${LOCKED_THREE.join('、')}）`,
  LOCKED_THREE.every((name) => isLockedToolName(name) === true),
  '3 个都锁',
  LOCKED_THREE.map((n) => `${n}:${isLockedToolName(n)}`).join('、'),
);

check(
  `本插件自己的两个元工具是按**前缀**认的（${SELF_TOOL_NAME_PREFIX}）`,
  SELF_TOOLS.every((name) => name.startsWith(SELF_TOOL_NAME_PREFIX)),
  `都以 ${SELF_TOOL_NAME_PREFIX} 开头`,
  SELF_TOOLS.join('、'),
);

check(
  `非锁的工具**不**锁（${ORDINARY}）`,
  isLockedToolName(ORDINARY) === false && isLockedToolName('') === false,
  'false',
  `${ORDINARY}:${isLockedToolName(ORDINARY)} / '':${isLockedToolName('')}`,
);

// ★ 另外 4 个受保护工具**不许**被锁（用户拍板：只锁 ask_user_question 一个）。
//   它们收掉只是要走代理转发，不会静默失败 ⇒ 不进锁名单。
const NOT_LOCKED = Object.freeze(['edit', 'write', 'todo_write', 'skill']);
check(
  `另外 4 个受保护工具**不在锁名单里**（${NOT_LOCKED.join('、')}）`,
  NOT_LOCKED.every((name) => isLockedToolName(name) === false)
    && NOT_LOCKED.every((name) => !LOCKED_TOOL_NAMES.includes(name)),
  '4 个都不锁',
  NOT_LOCKED.map((n) => `${n}:${isLockedToolName(n)}`).join('、'),
);

/* ═══════════════ ② 锁的优先级：显式名单压不住它 ═══════════════ */

console.log('');
console.log('② 锁的优先级：用户显式配了名单（不含它）⇒ 它仍然常驻');

// 用户**显式**配了收起名单：收起了 ordinary + ops_bash，**没有**收起 ask_user_question。
const EXPLICIT_CFG = {
  hiddenTools: [ORDINARY, 'ops_bash'],
};

check(
  `isResident('ask_user_question', 显式收起名单=${JSON.stringify(EXPLICIT_CFG.hiddenTools)}) 为 true`,
  isResident('ask_user_question', EXPLICIT_CFG) === true,
  'true（锁赢过用户的收起名单）',
  String(isResident('ask_user_question', EXPLICIT_CFG)),
);

check(
  `同一份配置下，非锁工具 ${ORDINARY} 照常**不常驻**（回归：没把整条路径改坏）`,
  isResident(ORDINARY, EXPLICIT_CFG) === false,
  'false',
  String(isResident(ORDINARY, EXPLICIT_CFG)),
);

// 「把这一轮知道的都收起」那一档（最激进的那份）也一样压不住它。
const NONE_CFG = { hiddenTools: [ORDINARY, 'ops_bash', 'zz_other_tool'] };
check(
  "isResident('ask_user_question', 全部收起) 为 true",
  isResident('ask_user_question', NONE_CFG) === true,
  'true',
  String(isResident('ask_user_question', NONE_CFG)),
);
check(
  `同一份「全部收起」配置下，${ORDINARY} 照常**不常驻**`,
  isResident(ORDINARY, NONE_CFG) === false,
  'false',
  String(isResident(ORDINARY, NONE_CFG)),
);

// 本插件自己的两个元工具当然也仍然常驻（它们本来就锁着）。
for (const name of SELF_TOOLS) {
  check(
    `isResident('${name}', 显式收起名单) 为 true（本插件自己的元工具）`,
    isResident(name, EXPLICIT_CFG) === true,
    'true',
    String(isResident(name, EXPLICIT_CFG)),
  );
}

/* ═══════════════ ③ 设置页那一行：灰的框 + 那枚徽章 ═══════════════ */

console.log('');
console.log('③ 设置页：ask_user_question 那一行的勾选框是灰的，徽章是「基础能力 · 不可收起」');

// 造一份页面行清单（两个元工具 + ask_user_question + 一个普通工具）。
const PAGE_ROWS = {
  packages: [],
  tools: [
    { kind: 'tool', id: 'tool_visibility_list', title: 'tool_visibility_list', sub: '', tools: ['tool_visibility_list'], calls: 1, locked: false },
    { kind: 'tool', id: 'tool_visibility_invoke', title: 'tool_visibility_invoke', sub: '', tools: ['tool_visibility_invoke'], calls: 2, locked: false },
    { kind: 'tool', id: 'ask_user_question', title: 'ask_user_question', sub: '', tools: ['ask_user_question'], calls: 3, locked: false },
    { kind: 'tool', id: ORDINARY, title: ORDINARY, sub: '', tools: [ORDINARY], calls: 4, locked: false },
  ],
  anomalies: [],
  toolCalls: {
    tool_visibility_list: 1,
    tool_visibility_invoke: 2,
    ask_user_question: 3,
    [ORDINARY]: 4,
  },
  toolOwners: {
    tool_visibility_list: 'dsh-tool-visibility',
    tool_visibility_invoke: 'dsh-tool-visibility',
    ask_user_question: '@deepseek-ai/dsh-tool-ask-user',
    [ORDINARY]: 'dsh-ordinary-plugin',
  },
  balance: null,
  hasStats: true,
};

const groups = buildGroups(PAGE_ROWS);
const rows = { ...PAGE_ROWS, groups };

/** 渲染一次页面，返回 HTML 字符串。 */
function renderPage(copy) {
  const vm = buildViewModel({
    rows,
    selection: { packages: [], tools: [], allPackages: false, allTools: false },
    query: '',
    copy,
  });
  return renderToHtml(vm);
}

/** 渲染出的 HTML 里，某个 kind + id 的勾选框标签原文。 */
function inputTag(html, kind, id) {
  for (const match of String(html).matchAll(/<input[^>]*>/g)) {
    const tag = match[0];
    if (tag.includes(`data-kind="${kind}"`) && tag.includes(`data-id="${id}"`)) return tag;
  }
  return null;
}

const htmlZh = renderPage(PAGE_COPY);
const htmlEn = renderPage({ ...PAGE_COPY, ...PAGE_COPY_EN });

const tagAsk = inputTag(htmlZh, 'group-tool', 'ask_user_question');
check(
  'ask_user_question 那一行的勾选框渲染成**禁用态**（disabled）',
  !!tagAsk && /\sdisabled/.test(tagAsk),
  '带 disabled',
  tagAsk ? (/\sdisabled/.test(tagAsk) ? '带 disabled' : '没带 disabled') : '这一行压根没渲染',
);

const tagOrdinary = inputTag(htmlZh, 'group-tool', ORDINARY);
check(
  '普通工具那一行的勾选框**不是**禁用态（对照组：只有锁住的才灰）',
  !!tagOrdinary && !/\sdisabled/.test(tagOrdinary),
  '没带 disabled',
  tagOrdinary ? (/\sdisabled/.test(tagOrdinary) ? '带 disabled' : '没带 disabled') : '这一行压根没渲染',
);

// ★ 2026-12-09（t46，用户拍板）：「不可取消」组里每一行改挂**按原因**的徽标 ⇒
//   ask_user_question 属于「其他功能依赖」那一类（别的功能靠它的调用记录确认用户点过同意）。
//   ★ 断言的**意图**没变（这一行要标出为什么收不掉），只是标签换成了原因徽章。
check(
  '中文页面里 ask_user_question 那一行带徽章「其他功能依赖」（2026-12-09 t46：按原因标）',
  htmlZh.includes(PAGE_COPY.unrestrictableReasonDependencyBadge),
  PAGE_COPY.unrestrictableReasonDependencyBadge,
  htmlZh.includes(PAGE_COPY.unrestrictableReasonDependencyBadge) ? '有' : '没有',
);

check(
  '英文页面里 ask_user_question 那一行带徽章 "Another feature depends on it"',
  htmlEn.includes(PAGE_COPY_EN.unrestrictableReasonDependencyBadge),
  PAGE_COPY_EN.unrestrictableReasonDependencyBadge,
  htmlEn.includes(PAGE_COPY_EN.unrestrictableReasonDependencyBadge) ? '有' : '没有',
);

// ★ 说明文字：ask_user_question 用**用户拍板的 A 版文案**；
//   本插件自己的两个元工具**保留它原来的说明**（理由不同，见 lockedToolNote）。
check(
  'ask_user_question 的说明文字是用户拍板的 A 版中文文案',
  lockedToolNote('ask_user_question', PAGE_COPY)
    === '这个工具属于宿主的基础能力：别的功能靠它确认「用户真的点过同意」。收起来之后，点了同意也会被判定成没点，所以它永远保持常驻。',
  '与用户拍板的文案逐字相同',
  JSON.stringify(lockedToolNote('ask_user_question', PAGE_COPY)),
);

check(
  'ask_user_question 的说明文字是用户拍板的 A 版英文文案',
  lockedToolNote('ask_user_question', { ...PAGE_COPY, ...PAGE_COPY_EN })
    === "This tool is part of the host's core: other features rely on it to confirm that you really approved something. If it were hidden, a click you made could be treated as if it never happened — so it always stays available.",
  '与用户拍板的文案逐字相同',
  JSON.stringify(lockedToolNote('ask_user_question', { ...PAGE_COPY, ...PAGE_COPY_EN })),
);

check(
  '本插件自己的元工具**保留原来的说明文字**（groupLockedHint），不用 A 版那段',
  lockedToolNote('tool_visibility_list', PAGE_COPY) === PAGE_COPY.groupLockedHint
    && lockedToolNote('tool_visibility_list', PAGE_COPY) !== PAGE_COPY.lockedHint,
  '等于 groupLockedHint 且不等于 lockedHint',
  JSON.stringify(lockedToolNote('tool_visibility_list', PAGE_COPY)),
);

check(
  '普通工具没有说明文字（lockedToolNote 返回 null）',
  lockedToolNote(ORDINARY, PAGE_COPY) === null,
  'null',
  JSON.stringify(lockedToolNote(ORDINARY, PAGE_COPY)),
);

// 设置页侧的锁判定与宿主侧同口径（两份都从 lib/packages.js 取）。
check(
  "设置页侧 isLockedTool('ask_user_question') === true（与宿主侧同口径）",
  isLockedTool('ask_user_question', '@deepseek-ai/dsh-tool-ask-user') === true,
  'true',
  String(isLockedTool('ask_user_question', '@deepseek-ai/dsh-tool-ask-user')),
);
check(
  `设置页侧 isLockedTool('${ORDINARY}') === false（对照：只有锁住的才灰）`,
  isLockedTool(ORDINARY, 'dsh-ordinary-plugin') === false,
  'false',
  String(isLockedTool(ORDINARY, 'dsh-ordinary-plugin')),
);

/* ═══════════════ ④ 页面显示的常驻状态与宿主侧一致 ═══════════════ */

console.log('');
console.log('④ 页面显示的「常驻」与宿主侧说同一件事（锁住的永远显示常驻）');

check(
  "toolIsResident('ask_user_question', 空名单, rows) === true（锁住的永远常驻）",
  toolIsResident('ask_user_question', { packages: [], tools: [] }, rows) === true,
  'true',
  String(toolIsResident('ask_user_question', { packages: [], tools: [] }, rows)),
);
check(
  `toolIsResident('${ORDINARY}', 空名单, rows) === false（没勾就是不常驻）`,
  toolIsResident(ORDINARY, { packages: [], tools: [] }, rows) === false,
  'false',
  String(toolIsResident(ORDINARY, { packages: [], tools: [] }, rows)),
);

/* ═══════════════ 收尾 ═══════════════ */

console.log('');
finish('verify-lock-ask-user-question：ask_user_question 进锁');
