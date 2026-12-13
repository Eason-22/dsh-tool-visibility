#!/usr/bin/env node
/**
 * scripts/verify-settings-count.mjs —— 设置页「计数」的自检（task-101）。
 *
 * 这条验证证明什么：
 *   1) summarize(rows, selection) 返回的**总数**与**各行工具数之和**一致（不多不少）；
 *   2) 「包行工具数 + 归属异常数 + 独立工具数 === 全量工具数」这个等式成立；
 *   3) 传入一个**已知答案的假数据集**，算出来的**每个数字**都等于预期值；
 *   4) 页面上显示的那几个数字（覆盖率 / 每轮工具数 / 隐藏数 / 已选项数）
 *      就是 summarize 算出来的那几个（页面与算法不许各算各的）。
 *
 * 为什么要有这条（task-101）：
 *   设置页上那些数字（工具数、调用量、三类之和）**本来一条自检都没有** ——
 *   而最近三个提交（41ef503 / 43c0c13 / cf81f9d）全在修设置页计数的 bug，
 *   每轮都靠人打开真浏览器才发现。
 *
 * ★ 为什么用**假数据集**、不读真机数据：
 *   真机数据（usage-raw.json / tool-ownership.json）每次都在变 ⇒ 自检会时红时绿，
 *   变成噪声。这里的假数据集**答案写死在断言里**：谁把计数逻辑改坏了，这里立刻红。
 *   （归属用 setRuntimeOwnership 注入假表，跑完立刻还原成 null，不留残留。）
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import { buildRows, summarize, buildViewModel, PAGE_COPY } from '../lib/settings-page.js';
import { setRuntimeOwnership } from '../lib/packages.js';

/* ---------- 断言小工具：失败时必须点名是哪一条没过 ---------- */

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
  console.log(`  [不过] ${text}`);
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

/* ---------- 小工具：按 summarize 的口径数「各行工具数之和」 ---------- */

/**
 * 各行工具数之和（**照抄 summarize 的口径**：一行没有工具时按 1 个算）。
 * @param {{packages: object[], tools: object[], anomalies: object[]}} rows
 */
function rowToolTotal(rows) {
  const all = [...(rows?.packages || []), ...(rows?.tools || []), ...(rows?.anomalies || [])];
  return all.reduce((sum, row) => sum + (row.tools?.length || 1), 0);
}

/** 各行调用数之和。 */
function rowCallTotal(rows) {
  const all = [...(rows?.packages || []), ...(rows?.tools || []), ...(rows?.anomalies || [])];
  return all.reduce((sum, row) => sum + (Number(row.calls) || 0), 0);
}

/**
 * 列表（分组）里的工具数之和 —— **统计条的口径**（常驻 + 隐藏 === 列表里的工具总数）。
 * ★ 为什么不能拿「各行工具数之和」当总数（2026-12-07 按包分组）：
 *   各行里有一行是**本插件自己那个锁定包**（一个工具都没有），
 *   老口径把「一行没有工具」按 1 个算 ⇒ 那个 1 是**行**、不是列表里的一项
 *   ⇒ 统计条按分组算（列表同源）时它不该被算进去。
 */
function groupToolTotal(rows) {
  const groups = rows?.groups || [];
  return groups.reduce((sum, group) => sum + (group?.names?.length || 0), 0);
}

/** 视图模型里某个 class 的节点（页面上的数字就住在这些节点里）。 */
function findByClass(node, className) {
  if (!node || typeof node !== 'object') return null;
  if (node.props?.className === className) return node;
  for (const child of node.children || []) {
    const hit = findByClass(child, className);
    if (hit) return hit;
  }
  return null;
}

/** 视图模型节点里的纯文本。 */
function textOf(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node !== 'object') return '';
  return (node.children || []).map(textOf).join('');
}

console.log('== verify-settings-count：设置页计数自检 ==');

/* ═══════════════ ① 手写的假行：summarize 的总数与各行工具数之和一致 ═══════════════ */

console.log('');
console.log('① summarize：总数与各行工具数之和一致（手写假行，答案写死）');

// ★ 假数据集（手写，不来自真机）：行形状 = { kind, id, tools: string[], calls }
//   包行 α：3 个工具、10 次调用   包行 β：1 个工具、4 次调用
//   独立工具：1 个、6 次调用     归属异常：1 个、2 次调用
const FAKE_ROWS = {
  packages: [
    { kind: 'package', id: 'fa-pkg-alpha', tools: ['fa-a1', 'fa-a2', 'fa-a3'], calls: 10 },
    { kind: 'package', id: 'fa-pkg-beta', tools: ['fa-b1'], calls: 4 },
  ],
  tools: [
    { kind: 'tool', id: 'fa-solo-1', tools: ['fa-solo-1'], calls: 6 },
  ],
  anomalies: [
    { kind: 'tool', id: 'fa-ghost-1', tools: ['fa-ghost-1'], calls: 2 },
  ],
};
// 勾选了：包 α（3 个工具）+ 独立工具 fa-solo-1（1 个工具）
const FAKE_SELECTION = { packages: ['fa-pkg-alpha'], tools: ['fa-solo-1'] };

const sum1 = summarize(FAKE_ROWS, FAKE_SELECTION);
const fakeRowTools = rowToolTotal(FAKE_ROWS);   // 3 + 1 + 1 + 1 = 6
const fakeRowCalls = rowCallTotal(FAKE_ROWS);   // 10 + 4 + 6 + 2 = 22

check(
  '①.1 常驻工具数 + 隐藏工具数 === 各行工具数之和',
  sum1.residentTools + sum1.hiddenTools === fakeRowTools,
  fakeRowTools,
  sum1.residentTools + sum1.hiddenTools,
);
check(
  '①.2 总调用数 === 各行 calls 之和',
  sum1.totalCalls === fakeRowCalls,
  fakeRowCalls,
  sum1.totalCalls,
);
// ★★ 2026-12-13（t47，用户拍板）：**工具为本体** —— 「已选」数的是**工具**，不是包。
//   老口径那个「已选项数」（整组勾上算 1 项）连字段带算法一起删了，
//   现在**只有 residentTools 一个数**（页头药丸、页签、统计条用的都是它）。
check('①.3 ★ 已选的**工具数** === 4（包 α 覆盖 3 个工具 + 独立工具 1 个）—— 不是包数 2',
  sum1.residentTools === 4 && sum1.residentTools !== 2, 4, sum1.residentTools);
check('①.4 常驻调用数 === 16（包 α 的 10 + 独立工具的 6）', sum1.residentCalls === 16, 16, sum1.residentCalls);
check('①.5 常驻工具数 === 4（包 α 的 3 + 独立工具的 1）', sum1.residentTools === 4, 4, sum1.residentTools);
check('①.6 隐藏工具数 === 2（包 β 的 1 + 归属异常的 1）', sum1.hiddenTools === 2, 2, sum1.hiddenTools);
check(
  '①.7 覆盖率 === 常驻调用 / 总调用（16/22）',
  Math.abs(sum1.coverage - 16 / 22) < 1e-12,
  16 / 22,
  sum1.coverage,
);
check('①.8 有统计数据时 hasStats === true', sum1.hasStats === true, true, sum1.hasStats);

/* ═══════════════ ①' 「已选 N 个工具」= 工具**去重**数（t47）═══════════════ */

console.log('');
console.log("①' 「已选 N 个工具」：按工具算、且**去重**（夹具自带重叠）");

// ★★ 2026-12-13（t47，用户拍板）：产品的本体是**工具**，包只是方便一次多选的手段
//   ⇒ 页头那个计数必须是「已勾上的**工具去重数**」，不是「勾了几个包」。
// ★ 夹具**故意**让 3 个包覆盖的工具有重叠（2/14/14，其中 1 个工具两边都有）：
//   · 不去重 ⇒ 30（多算）
//   · 按包算 ⇒ 3（老口径 —— 用户报错的那套）
//   · 去重后 ⇒ 29 ✔
const OVERLAP_GROUPS = [
  {
    id: 'fa-pkg-a', prefix: 'fa-pkg-a', package: 'fa-pkg-a', solo: false, locked: false,
    names: ['fa-a1', 'fa-a2'],
    tools: [{ id: 'fa-a1', calls: 1 }, { id: 'fa-a2', calls: 1 }],
  },
  {
    id: 'fa-pkg-b', prefix: 'fa-pkg-b', package: 'fa-pkg-b', solo: false, locked: false,
    names: Array.from({ length: 14 }, (_, i) => `fa-b${i + 1}`),
    tools: Array.from({ length: 14 }, (_, i) => ({ id: `fa-b${i + 1}`, calls: 1 })),
  },
  {
    id: 'fa-pkg-c', prefix: 'fa-pkg-c', package: 'fa-pkg-c', solo: false, locked: false,
    // ★ 首个工具 fa-b14 与 fa-pkg-b 重叠（同一个工具被两个组都报了）。
    names: ['fa-b14', ...Array.from({ length: 13 }, (_, i) => `fa-c${i + 1}`)],
    tools: [{ id: 'fa-b14', calls: 1 }, ...Array.from({ length: 13 }, (_, i) => ({ id: `fa-c${i + 1}`, calls: 1 }))],
  },
];
const OVERLAP_ROWS = { packages: [], tools: [], anomalies: [], groups: OVERLAP_GROUPS };
const overlapNames = OVERLAP_GROUPS.flatMap((group) => group.names);
const overlapSlots = overlapNames.length;                                   // 30（不去重会算出来的数）
const overlapDistinct = new Set(overlapNames).size;                         // 29（真正不同的工具数）
const overlapSum = summarize(OVERLAP_ROWS, { hiddenTools: [] }, { source: 'groups' });

check(
  "①'.1 夹具真的重叠了（三个组的工具名加起来 30 个，但**不同的**工具只有 29 个）",
  overlapSlots === 30 && overlapDistinct === 29,
  '30 个名 / 29 个不同',
  `${overlapSlots} / ${overlapDistinct}`,
);
check(
  "①'.2 ★★ 已勾的工具数 === 29（3 个包覆盖 2/14/14 个工具，其中 1 个重叠 ⇒ **去重**）",
  overlapSum.residentTools === 29,
  29,
  overlapSum.residentTools,
);
check(
  "①'.3 ★★ 不许按包算（3 个包 ≠ 29 个工具；也不许不去重算成 30）",
  overlapSum.residentTools !== 3 && overlapSum.residentTools !== 30,
  '29（不是 3、不是 30）',
  overlapSum.residentTools,
);
check("①'.4 隐藏工具数 === 0（全勾上）", overlapSum.hiddenTools === 0, 0, overlapSum.hiddenTools);

// ★ 混选（包 + 单个工具）不许重复计数：收起 1 个工具 ⇒ 29 − 1 = 28。
const mixedSum = summarize(OVERLAP_ROWS, { hiddenTools: ['fa-c1'] }, { source: 'groups' });
check(
  "①'.5 ★ 工具与包混选**不许重复计数**（单独收起 1 个工具 ⇒ 29 − 1 = 28）",
  mixedSum.residentTools === 28,
  28,
  mixedSum.residentTools,
);

// ★ 取消勾选一个包 ⇒ 数字同步下降：收起 fa-pkg-c 的 13 个**独有**工具
//   （fa-b14 也在 fa-pkg-b 里 ⇒ 它仍然常驻）⇒ 29 − 13 = 16。
const pkgCTools = OVERLAP_GROUPS[2].names.filter((name) => name !== 'fa-b14');
const uncheckedSum = summarize(OVERLAP_ROWS, { hiddenTools: pkgCTools }, { source: 'groups' });
check(
  "①'.6 ★ 取消勾选一个包 ⇒ 数字同步下降（收起 fa-pkg-c 的 13 个独有工具 ⇒ 29 − 13 = 16）",
  uncheckedSum.residentTools === 16,
  16,
  uncheckedSum.residentTools,
);

/* ═══════════════ ② buildRows：三类之和 === 全量 ═══════════════ */

console.log('');
console.log('② buildRows：包行工具数 + 归属异常数 + 独立工具数 === 全量工具数');

// ★ 假归属表（注入模块级槽位）——跑完立刻还原，不留残留：
//   fa-alpha-1/2/3 → fa-pkg-alpha（这个包装着：verdict=owner + 在宿主清单里）
//   fa-ghost-1     → fa-pkg-ghost（这个包**不存在**：清单里没有、verdicts 里也没有）
//   fa-solo-1      → 没有任何归属 ⇒ 独立工具
setRuntimeOwnership({
  degraded: false,
  tools: {
    'fa-alpha-1': 'fa-pkg-alpha',
    'fa-alpha-2': 'fa-pkg-alpha',
    'fa-alpha-3': 'fa-pkg-alpha',
    'fa-ghost-1': 'fa-pkg-ghost',
  },
  verdicts: { 'fa-pkg-alpha': 'owner' },
  hostPackageTools: {},
  hostToolNames: [],
});

// 假调用统计：4 个工具被调用过（其中 fa-alpha-3 声明了但没调用）
const FAKE_USAGE = { merged: { 'fa-alpha-1': 5, 'fa-alpha-2': 3, 'fa-ghost-1': 2, 'fa-solo-1': 4 } };
// 假宿主清单：只装了 fa-pkg-alpha
const FAKE_INVENTORY = ['fa-pkg-alpha'];

let rows = null;
try {
  rows = buildRows(FAKE_USAGE, FAKE_INVENTORY, undefined);
} finally {
  setRuntimeOwnership(null);   // 还原：不留假归属给后面的人用
}

const balance = rows.balance;
check(
  '②.1 平衡成立：包内 + 归属异常 + 独立 === 全量（balance.ok）',
  balance.ok === true && balance.sum === balance.totalTools && balance.diff === 0,
  `sum === total === ${balance.totalTools}`,
  `sum=${balance.sum} total=${balance.totalTools} diff=${balance.diff} ok=${balance.ok}`,
);
check('②.2 包内工具数 === 3', balance.inPackageTools === 3, 3, balance.inPackageTools);
check('②.3 归属异常数 === 1', balance.anomalyTools === 1, 1, balance.anomalyTools);
check('②.4 独立工具数 === 1', balance.standaloneTools === 1, 1, balance.standaloneTools);
check('②.5 声明了但没调用过的工具数 === 1（fa-alpha-3）', balance.declaredNotUsed === 1, 1, balance.declaredNotUsed);
check('②.6 全量工具数 === 5（4 个用过 + 1 个只声明）', balance.totalTools === 5, 5, balance.totalTools);
check('②.7 用过的工具数 === 4', balance.usedTools === 4, 4, balance.usedTools);

/* ═══════════════ ③ 已知答案：每一行、每一个数都对得上 ═══════════════ */

console.log('');
console.log('③ 已知答案的假数据集：每个数都等于预期值');

const alphaRow = rows.packages.find((row) => row.id === 'fa-pkg-alpha');
check('③.1 包行 fa-pkg-alpha 的工具 === 那三个', JSON.stringify(alphaRow?.tools) === JSON.stringify(['fa-alpha-1', 'fa-alpha-2', 'fa-alpha-3']), '["fa-alpha-1","fa-alpha-2","fa-alpha-3"]', JSON.stringify(alphaRow?.tools));
check('③.2 包行 fa-pkg-alpha 的调用量 === 8（5 + 3）', alphaRow?.calls === 8, 8, alphaRow?.calls);
check('③.3 独立工具只有 fa-solo-1，且调用量 4', rows.tools.length === 1 && rows.tools[0].id === 'fa-solo-1' && rows.tools[0].calls === 4, 'fa-solo-1 / 4 次', `${rows.tools.map((r) => `${r.id}:${r.calls}`).join(', ')}`);
check('③.4 归属异常只有 fa-ghost-1，指向 fa-pkg-ghost，调用量 2', rows.anomalies.length === 1 && rows.anomalies[0].id === 'fa-ghost-1' && rows.anomalies[0].anomaly === 'fa-pkg-ghost' && rows.anomalies[0].calls === 2, 'fa-ghost-1 → fa-pkg-ghost / 2 次', `${rows.anomalies.map((r) => `${r.id}→${r.anomaly}:${r.calls}`).join(', ')}`);
// 三类互不重叠（同一个工具不会既在包内又在独立工具里）
const alphaTools = new Set(alphaRow?.tools || []);
const standaloneIds = rows.tools.map((row) => row.id);
const anomalyIds = rows.anomalies.map((row) => row.id);
check(
  '③.5 三类互不重叠（包内 / 独立 / 异常 没有同一个工具名）',
  standaloneIds.every((id) => !alphaTools.has(id)) && anomalyIds.every((id) => !alphaTools.has(id))
    && standaloneIds.every((id) => !anomalyIds.includes(id)),
  '三类之间没有重复',
  `包内=${[...alphaTools].join(',')} 独立=${standaloneIds.join(',')} 异常=${anomalyIds.join(',')}`,
);

/* ═══════════════ ④ 页面上的数字 = summarize 算出来的数字 ═══════════════ */

console.log('');
console.log('④ 页面显示的数字就是 summarize 算出来的数字');

const SELECTION2 = { packages: ['fa-pkg-alpha'], tools: ['fa-solo-1'] };
// ★ 2026-12-07 按包分组：**页面走的就是 summarize 的分组口径**（source: 'groups'）
//   ⇒ 这里的参照物必须用**同一份口径**（拿老口径比 ⇒ 页面说「隐藏 1 个」、老口径说「隐藏 2 个」
//   ⇒ 两条路各说各话，正是这条自检要治的病）。
const sum2 = summarize(rows, SELECTION2, { source: 'groups' });

check('④.1 已知答案：总调用数 === 14（8 + 0 + 4 + 2）', sum2.totalCalls === 14, 14, sum2.totalCalls);
check('④.2 已知答案：常驻调用数 === 12（8 + 4）', sum2.residentCalls === 12, 12, sum2.residentCalls);
check('④.3 已知答案：常驻工具数 === 4（包 α 的 3 + 独立工具的 1）', sum2.residentTools === 4, 4, sum2.residentTools);
// ★ 统计条与列表同源 ⇒ 「总数」= **列表（分组）里**的工具数之和（不是各行工具数之和：
//   本插件自己那个锁定包行**一个工具都没有** ⇒ 老口径把它按 1 个算 ⇒ 那是行、不是列表里的一项）。
const rowTools2 = groupToolTotal(rows);
check(
  '④.4 常驻工具数 + 隐藏工具数 === 列表（分组）里的工具数之和',
  sum2.residentTools + sum2.hiddenTools === rowTools2,
  rowTools2,
  sum2.residentTools + sum2.hiddenTools,
);
check('④.5 已知答案：隐藏工具数 === 1（只有归属异常那个工具没被勾上）', sum2.hiddenTools === 1, 1, sum2.hiddenTools);
// ★★ 2026-12-13（t47）：「已选」数的是**工具**（去重），不是包。
check('④.6 ★ 已知答案：已选的工具数 === 4（**按工具**算，不是包数 2）',
  sum2.residentTools === 4 && sum2.residentTools !== 2, 4, sum2.residentTools);
check(
  '④.7 已知答案：覆盖率 === 12/14',
  Math.abs(sum2.coverage - 12 / 14) < 1e-12,
  12 / 14,
  sum2.coverage,
);

const vm = buildViewModel({ rows, selection: SELECTION2, query: '' });
const barText = textOf(findByClass(vm, 'summary-bar'));
const pillText = textOf(findByClass(vm, 'count-pill'));
check(
  '④.8 页面摘要条上的覆盖率 === 85.7%（12/14）',
  barText.includes(`${((12 / 14) * 100).toFixed(1)}%`),
  `${((12 / 14) * 100).toFixed(1)}%`,
  barText || '(摘要条没找到)',
);
check(
  '④.9 页面摘要条上的每轮工具数 === 4',
  barText.includes(`${PAGE_COPY.toolsPerTurn} 4 ${PAGE_COPY.toolsUnit}`),
  `${PAGE_COPY.toolsPerTurn} 4 ${PAGE_COPY.toolsUnit}`,
  barText || '(摘要条没找到)',
);
check(
  '④.10 页面摘要条上的隐藏数 === 1',
  barText.includes(`${PAGE_COPY.hiddenLabel} 1 ${PAGE_COPY.hiddenUnit}`),
  `${PAGE_COPY.hiddenLabel} 1 ${PAGE_COPY.hiddenUnit}`,
  barText || '(摘要条没找到)',
);
// ★★ 2026-12-13（t47）：药丸上的数字是**工具数**（去重）——
//   文案必须是「已选 N 个工具」，不是「已选 N 项」（项 = 包，是老口径）。
check(
  '④.11 ★★ 页面上的药丸 === 「已选 4 个工具」（工具数，不是「已选 2 项」）',
  pillText.includes(`${PAGE_COPY.selectedLabel} 4 ${PAGE_COPY.toolsUnitShort}`),
  `${PAGE_COPY.selectedLabel} 4 ${PAGE_COPY.toolsUnitShort}`,
  pillText || '(没找到)',
);
// ★ 页签上的计数与页头药丸**同一个数、同一个口径**（t47）。
check(
  '④.12 ★★ 页签上的计数 === 「已选 4 个工具」（与页头药丸同一个数）',
  textOf(findByClass(vm, 'dt-tab-count')).includes(PAGE_COPY.tabToolsCount.replace('{n}', '4')),
  PAGE_COPY.tabToolsCount.replace('{n}', '4'),
  textOf(findByClass(vm, 'dt-tab-count')) || '(没找到)',
);

finish('verify-settings-count');
