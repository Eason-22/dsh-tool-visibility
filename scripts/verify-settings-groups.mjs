#!/usr/bin/env node
/**
 * scripts/verify-settings-groups.mjs —— 设置页「按前缀分组 + 展开逐个取消」的自检（task-2）。
 *
 * 这条验证证明什么（任务单 task-2 的三件事，一条不多一条不少）：
 *   ① 分组是**现算**的：组名、组成员、组数都由 groupToolNames 从这一页认识的工具名算出来，
 *      **不是写死的数字**。两份形状不同的假数据 ⇒ 两套不同的分组结果（组数、组名、成员都对得上）；
 *      真管线（buildRows）出来的组同样与 groupToolNames 现算的结果逐项一致。
 *   ② 本插件自己的 dynamic_ 组**取消不了**：组勾选框渲染成禁用态；点它、或者取消组里的
 *      单个工具，勾选状态都**一个都不许变**（收了就没有「把工具取回来」的通路）。
 *   ③ 展开后能**逐个取消**：每个组都有可展开的区块，区块里每个工具一个独立勾选框；
 *      取消其中一个 ⇒ 只有它被摘掉，同组的别的工具照旧常驻；
 *      它靠包常驻时，那个包必须被摘出常驻包名单（否则「取消」会被包规则拉回来，取消不生效）。
 *
 * 顺带守住**漂移哨兵**：页面那份 groupToolNames 与 lib/index.js 那份必须逐字一致。
 *   （页面跑在浏览器半侧，构建脚本会把 import 语句整段剥掉 ⇒ 只能各留一份副本，
 *     靠这条守住它们不漂；lib/settings-page.js 里那份哨兵是异步的、自检要能当场判。）
 *
 * ★ 为什么用**假数据集**、不读真机数据：
 *   真机数据（usage-raw.json / 归属表）每次都在变 ⇒ 自检会时红时绿，变成噪声。
 *   这里的假数据集**答案写死在断言里**：谁把分组逻辑改坏了，这里立刻红。
 *   （归属靠 setRuntimeOwnership 注入假表，跑完立刻还原成 null，不留残留。）
 *
 * ★ 为什么 dynamic_ 组只断言「禁用 + 取消不了」：
 *   真机上这一组里到底有几个工具名，取决于窗口期用过哪些（dynamic_tools_invoke /
 *   dynamic_tools_search / dynamic_tools_status …），真注册的可能只有其中两个。
 *   ⇒ 断言「组里恰好是哪几个工具」会变成时红时绿；这条自检只钉**行为**（禁用、取消不了）。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildGroups,
  buildRows,
  buildViewModel,
  groupToolNames,
  renderToHtml,
  selectionToConfig,
  toggleSelection,
  loadLiveRows,
  getOwnershipSource,
  SELF_META_TOOLS,
  SELF_TOOL_PREFIX,
} from '../lib/settings-page.js';
import { setRuntimeOwnership } from '../lib/packages.js';

/* ═══════════════ 可选的变异自测（--mutate）：证明上面那些断言不是摆设 ═══════════════ */

/**
 * 变异表：每一行 = 「把实现里的哪一行注释掉」+「自检应该因为哪条断言而变红」。
 *
 * ★ 注释文本**绝对不能出现被检查的标识符**（本仓踩过两次的坑）：
 *   注释里写着「disabled」之类，自检里那句「标签里带 disabled」的断言就会误判成「还在」⇒ 假绿。
 *   所以这里一律用「/* 变异：这一行已删 *\/」这种不含任何标识符的写法。
 */
const MUTATIONS = [
  {
    name: 'M1 组勾选框的禁用态（buildViewModel 渲染层）',
    needle: '          disabled: group.locked === true,',
    comment: '          /* 变异：这一行已删 */',
    expect: 'dynamic_ 组的勾选框是禁用态（点不动）',
  },
  {
    name: 'M2 组里单个工具的取消（toggleSelection 的 group-tool 分支）',
    needle: '      next.tools.delete(name);',
    comment: '      /* 变异：这一行已删 */',
    expect: '取消 alpha_two：alpha_two 不在常驻工具名单里了',
  },
  {
    name: 'M3 组整体的禁用标记（buildGroups 的 locked 计算）',
    needle: '      locked: tools.length > 0 && tools.every((t) => t.locked),',
    comment: '      /* 变异：这一行已删 */',
    expect: 'dynamic_ 组整体标记为「一个都取消不了」',
  },
  {
    name: 'M4 整组取消（toggleSelection 的 group 分支）',
    needle: '      else next.tools.delete(name);',
    comment: '      /* 变异：这一行已删 */',
    expect: '取消整组 alpha_：两个工具都被摘掉',
  },
  {
    name: 'M5 单工具前缀进「独立工具组」那一行（groupToolNames 的 else 分支）',
    needle: '    else solo.push(names[0]);',
    comment: '    /* 变异：这一行已删 */',
    expect: '只有 1 个工具的前缀进「独立工具组」',
  },
];

/**
 * 变异自测：把实现**复制**一份到临时目录 → 在副本里注释掉一行 → 跑副本里的自检 →
 * 断言它当场变红（退出码非 0 且报出预期的那条断言）。
 *
 * ★ 为什么在**副本**上做（而不是改仓库里的实现）：
 *   仓库里的 lib/settings-page.js 是别人已验收的未提交改动，一个字节都不能动。
 *   在副本上做，跑完删掉临时目录，仓库文件从头到尾没被碰过（sha256 可核）。
 *
 * @returns {Promise<number>} 0 = 每一处变异都让自检变红；1 = 有变异没被抓到
 */
async function runMutationSelfTest() {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const cp = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mut-'));
  let bad = 0;
  try {
    fs.cpSync(path.join(repo, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    fs.copyFileSync(
      path.join(repo, 'scripts/verify-settings-groups.mjs'),
      path.join(tmp, 'scripts/verify-settings-groups.mjs'),
    );
    const target = path.join(tmp, 'lib/settings-page.js');
    const orig = fs.readFileSync(target, 'utf8');
    console.log(`== 变异自测：在临时副本上注释掉被测的那些行，看自检会不会当场变红 ==`);
    console.log(`临时目录：${tmp}`);
    for (const m of MUTATIONS) {
      const idx = orig.indexOf(m.needle);
      if (idx < 0) {
        console.log(`  [FAIL] ${m.name} —— 没找到要注释掉的那一行（实现改了？自检该同步改）`);
        bad += 1;
        continue;
      }
      fs.writeFileSync(target, orig.slice(0, idx) + m.comment + orig.slice(idx + m.needle.length));
      const run = cp.spawnSync(
        process.execPath,
        [path.join(tmp, 'scripts/verify-settings-groups.mjs')],
        { encoding: 'utf8', cwd: repo },
      );
      const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
      const red = run.status !== 0 && out.includes(m.expect);
      console.log(`  [${red ? '过' : '不过'}] ${m.name} —— 注释掉那一行后，自检退出码 ${run.status}`);
      for (const line of out.split('\n').filter((l) => l.includes('[FAIL]'))) {
        console.log(`      ${line.trim()}`);
      }
      if (!red) bad += 1;
    }
    fs.writeFileSync(target, orig);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('');
  if (bad === 0) {
    console.log(`变异自测：${MUTATIONS.length} 处变异全部被自检抓住（每一处都当场变红）。`);
    process.exit(0);
  }
  console.log(`变异自测：${bad}/${MUTATIONS.length} 处变异没被抓住 —— 断言漏了或太弱。`);
  process.exit(1);
}

// 这个模式是「证明断言不是摆设」的旁证：把实现复制一份、注释掉一行、看自检会不会红。
// 不带这个参数时走下面的正常自检（run-all-checks 跑的就是它）。
if (process.argv.includes('--mutate')) {
  await runMutationSelfTest();
}


/* ---------- 断言小工具：失败时必须点名是哪一条没过 ---------- */

const failures = [];
let total = 0;

/**
 * 记一条断言。
 * @param {string} label 这条断言在钉什么
 * @param {boolean} ok 断言成立吗
 * @param {any} expected 期望值（失败时原样打出来）
 * @param {any} actual 实际值（失败时原样打出来）
 */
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

/* ---------- 小工具：造假行 / 看视图模型 ---------- */

/** 假包行。 */
function pkgRow(id, tools, calls) {
  return { kind: 'package', id, title: id, sub: id, tools, calls, locked: false };
}

/** 假独立工具行（一个工具一行）。 */
function toolRow(id, calls) {
  return { kind: 'tool', id, title: id, sub: '', tools: [id], calls, locked: false };
}

/** 这一页认识的全部工具名（包内 + 独立 + 归属异常）。 */
function allToolNames(rows) {
  const names = [];
  for (const row of rows?.packages || []) for (const t of row.tools || []) names.push(t);
  for (const row of rows?.tools || []) names.push(row.id);
  for (const row of rows?.anomalies || []) names.push(row.id);
  return names;
}

/** 非 solo 的组（前缀组）。 */
function prefixGroups(groups) {
  return (groups || []).filter((g) => !g.solo);
}

/** solo 组（只有 1 个工具的前缀全归到这一组）。 */
function soloGroup(groups) {
  return (groups || []).find((g) => g.solo) || null;
}

/** 视图模型里所有节点（按 tag 过滤）。 */
function collectNodes(node, out = []) {
  if (node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  if (typeof node.tag === 'string') out.push(node);
  for (const child of node.children || []) collectNodes(child, out);
  return out;
}

/** 视图模型里所有 tag === tagName 的节点。 */
function nodesWithTag(node, tagName) {
  return collectNodes(node).filter((n) => n.tag === tagName);
}

/** 渲染出的 HTML 里，某个 kind + id 的勾选框标签原文。 */
function inputTag(html, kind, id) {
  for (const match of String(html).matchAll(/<input[^>]*>/g)) {
    const tag = match[0];
    if (tag.includes(`data-kind="${kind}"`) && tag.includes(`data-id="${id}"`)) return tag;
  }
  return null;
}

/* ═══════════════ 假数据集（答案写死在断言里） ═══════════════ */

/** 数据集 A：1 个前缀组（2 个工具）+ 1 个单工具前缀。 */
const ROWS_A = {
  packages: [pkgRow('fa-pkg-alpha', ['alpha_one', 'alpha_two'], 40)],
  tools: [toolRow('lonely_tool', 6)],
  anomalies: [],
  toolCalls: { alpha_one: 30, alpha_two: 10, lonely_tool: 6 },
};

/** 数据集 B：2 个前缀组（3 + 2 个工具）+ 1 个单工具前缀（形状与 A **不同**）。 */
const ROWS_B = {
  packages: [
    pkgRow('fa-pkg-alpha', ['alpha_one', 'alpha_two', 'alpha_three'], 40),
    pkgRow('fa-pkg-beta', ['beta_one', 'beta_two'], 9),
  ],
  tools: [toolRow('lonely_tool', 6)],
  anomalies: [],
  toolCalls: {
    alpha_one: 30, alpha_two: 10, alpha_three: 0,
    beta_one: 8, beta_two: 1, lonely_tool: 6,
  },
};

/**
 * 数据集 D：一个普通前缀组 + 本插件自己的 dynamic_ 组 + 一个单工具前缀。
 * 归属写在自己的行上（toolOwners），不依赖全局归属表 ⇒ 判定结果确定。
 */
const ROWS_D = {
  packages: [pkgRow('fa-pkg-alpha', ['alpha_one', 'alpha_two'], 40)],
  tools: [
    toolRow('lonely_tool', 6),
    toolRow('dynamic_tools_list', 0),
    toolRow('dynamic_tools_invoke', 17),
    toolRow('dynamic_tools_search', 1),
    toolRow('dynamic_tools_status', 7),
  ],
  anomalies: [],
  toolCalls: {
    alpha_one: 30, alpha_two: 10, lonely_tool: 6,
    dynamic_tools_list: 0, dynamic_tools_invoke: 17,
    dynamic_tools_search: 1, dynamic_tools_status: 7,
  },
  toolOwners: { alpha_one: 'fa-pkg-alpha', alpha_two: 'fa-pkg-alpha' },
};

console.log('== verify-settings-groups：设置页「按前缀分组 + 展开逐个取消」自检 ==');

/* ═══════════════ ① 分组是现算的，不是写死的数字 ═══════════════ */

console.log('');
console.log('① 分组现算：组名 / 组成员 / 组数都从这一页认识的工具名算出来');

const groupsA = buildGroups(ROWS_A);
const groupsB = buildGroups(ROWS_B);

check(
  '数据集 A：前缀组只有 alpha_ 一个',
  JSON.stringify(prefixGroups(groupsA).map((g) => g.prefix)) === JSON.stringify(['alpha_']),
  '["alpha_"]',
  JSON.stringify(prefixGroups(groupsA).map((g) => g.prefix)),
);

// ★ 下面取成员一律用可选链：分组结果被改坏时**报断言失败**，而不是自己先崩掉
//   （崩掉虽然也是红，但看不出是哪一条断言坏了 —— 失败信息才是证据）。
check(
  '数据集 A：alpha_ 组的成员是 alpha_one + alpha_two',
  JSON.stringify(prefixGroups(groupsA)[0]?.names) === JSON.stringify(['alpha_one', 'alpha_two']),
  '["alpha_one","alpha_two"]',
  JSON.stringify(prefixGroups(groupsA)[0]?.names),
);

check(
  '数据集 A：只有 1 个工具的前缀进「独立工具组」',
  JSON.stringify(soloGroup(groupsA)?.names) === JSON.stringify(['lonely_tool']),
  '["lonely_tool"]',
  JSON.stringify(soloGroup(groupsA)?.names),
);

check(
  '数据集 B：前缀组是 alpha_ + beta_ 两个（组数跟着数据走，不是写死的）',
  JSON.stringify(prefixGroups(groupsB).map((g) => g.prefix)) === JSON.stringify(['alpha_', 'beta_']),
  '["alpha_","beta_"]',
  JSON.stringify(prefixGroups(groupsB).map((g) => g.prefix)),
);

check(
  '数据集 B：beta_ 组的成员是 beta_one + beta_two',
  JSON.stringify(prefixGroups(groupsB)[1]?.names) === JSON.stringify(['beta_one', 'beta_two']),
  '["beta_one","beta_two"]',
  JSON.stringify(prefixGroups(groupsB)[1]?.names),
);

check(
  '两份形状不同的数据 ⇒ 两套不同的分组结果（组数不写死）',
  prefixGroups(groupsA).length !== prefixGroups(groupsB).length,
  'A 与 B 的前缀组数不相等',
  `A=${prefixGroups(groupsA).length} / B=${prefixGroups(groupsB).length}`,
);

// 分组结果与 groupToolNames 现算的结果逐项对上（组名 + 成员）。
for (const [tag, rows, groups] of [['A', ROWS_A, groupsA], ['B', ROWS_B, groupsB]]) {
  const expected = groupToolNames(allToolNames(rows));
  const actual = {
    groups: prefixGroups(groups).map((g) => ({ prefix: g.prefix, names: g.names })),
    solo: soloGroup(groups)?.names || [],
  };
  check(
    `数据集 ${tag}：分组结果与 groupToolNames 现算的结果逐项一致`,
    JSON.stringify(actual) === JSON.stringify(expected),
    JSON.stringify(expected),
    JSON.stringify(actual),
  );
}

// 真管线（buildRows）也要现算：两份数据 ⇒ 两套不同的组。
setRuntimeOwnership({
  tools: {
    alpha_one: 'fa-pkg-alpha', alpha_two: 'fa-pkg-alpha', alpha_three: 'fa-pkg-alpha',
    beta_one: 'fa-pkg-beta', beta_two: 'fa-pkg-beta',
  },
});
const rowsBig = buildRows(
  {
    merged: {
      alpha_one: 30, alpha_two: 10, alpha_three: 5,
      beta_one: 8, beta_two: 1, lonely_tool: 6,
      dynamic_tools_invoke: 17, dynamic_tools_search: 1, dynamic_tools_status: 7,
    },
  },
  ['fa-pkg-alpha', 'fa-pkg-beta'],
  { 'fa-pkg-alpha': 'owner', 'fa-pkg-beta': 'owner' },
);

setRuntimeOwnership({ tools: { alpha_one: 'fa-pkg-alpha', alpha_two: 'fa-pkg-alpha' } });
const rowsSmall = buildRows(
  { merged: { alpha_one: 30, alpha_two: 10, lonely_tool: 6 } },
  ['fa-pkg-alpha'],
  { 'fa-pkg-alpha': 'owner' },
);
// 归属表是全局槽位 ⇒ 用完立刻还原成 null，不给后面的断言留残留。
setRuntimeOwnership(null);

check(
  '真管线（buildRows）：小数据集的前缀组只有 alpha_ 一个',
  JSON.stringify(prefixGroups(rowsSmall.groups).map((g) => g.prefix)) === JSON.stringify(['alpha_']),
  '["alpha_"]',
  JSON.stringify(prefixGroups(rowsSmall.groups).map((g) => g.prefix)),
);

check(
  '真管线（buildRows）：大数据集的前缀组是 alpha_ + beta_ + dynamic_ 三个',
  JSON.stringify(prefixGroups(rowsBig.groups).map((g) => g.prefix)) === JSON.stringify(['alpha_', 'beta_', 'dynamic_']),
  '["alpha_","beta_","dynamic_"]',
  JSON.stringify(prefixGroups(rowsBig.groups).map((g) => g.prefix)),
);

check(
  '真管线（buildRows）：两份数据 ⇒ 两套不同的组数（不是写死的）',
  (rowsSmall.groups?.length ?? 0) !== (rowsBig.groups?.length ?? 0),
  '小数据集与大数据集的组数不相等',
  `小=${rowsSmall.groups?.length ?? 0} / 大=${rowsBig.groups?.length ?? 0}`,
);

check(
  '真管线（buildRows）：alpha_ 组成员与 groupToolNames 现算结果一致',
  JSON.stringify(
    prefixGroups(rowsBig.groups).find((g) => g.prefix === 'alpha_')?.names,
  ) === JSON.stringify(['alpha_one', 'alpha_three', 'alpha_two']),
  '["alpha_one","alpha_three","alpha_two"]',
  JSON.stringify(prefixGroups(rowsBig.groups).find((g) => g.prefix === 'alpha_')?.names),
);

/* ═══════════════ ② dynamic_ 组取消不了 ═══════════════ */

console.log('');
console.log('② 本插件自己的 dynamic_ 组：勾选框禁用，取消不了');

const groupsD = buildGroups(ROWS_D);
const dynamicGroup = groupsD.find((g) => g.prefix === 'dynamic_');
const alphaGroup = groupsD.find((g) => g.prefix === 'alpha_');

check('dynamic_ 组存在（页面上有一组本插件自己的元工具）', !!dynamicGroup, '存在', dynamicGroup ? '存在' : '没有');
check(
  'dynamic_ 组的成员全是本插件自己的元工具',
  !!dynamicGroup && dynamicGroup.tools.every((t) => String(t.id).startsWith(SELF_TOOL_PREFIX)),
  `全部以 ${SELF_TOOL_PREFIX} 开头`,
  JSON.stringify(dynamicGroup?.tools.map((t) => t.id)),
);
check(
  'dynamic_ 组整体标记为「一个都取消不了」',
  dynamicGroup?.locked === true,
  true,
  dynamicGroup?.locked,
);

const selectionD = {
  packages: [],
  tools: ['alpha_one', 'alpha_two', 'dynamic_tools_invoke', 'dynamic_tools_search', 'dynamic_tools_status'],
  allPackages: false,
  allTools: false,
};

const vmD = buildViewModel({
  rows: { ...ROWS_D, groups: groupsD, balance: null, hasStats: true },
  selection: selectionD,
});
const htmlD = renderToHtml(vmD);

const dynamicGroupInput = inputTag(htmlD, 'group', 'dynamic_');
const alphaGroupInput = inputTag(htmlD, 'group', 'alpha_');

check('dynamic_ 组的勾选框渲染出来了', !!dynamicGroupInput, '有', dynamicGroupInput ? '有' : '没有');
check(
  'dynamic_ 组的勾选框是禁用态（点不动）',
  !!dynamicGroupInput && dynamicGroupInput.includes('disabled='),
  '标签里带 disabled',
  dynamicGroupInput,
);
check(
  '普通组的勾选框不是禁用态（否则整页都点不动）',
  !!alphaGroupInput && !alphaGroupInput.includes('disabled='),
  '标签里不带 disabled',
  alphaGroupInput,
);
check(
  'dynamic_ 组里每个工具的勾选框也是禁用态',
  ['dynamic_tools_list', 'dynamic_tools_invoke', 'dynamic_tools_search', 'dynamic_tools_status']
    .every((name) => {
      const tag = inputTag(htmlD, 'group-tool', name);
      return !!tag && tag.includes('disabled=');
    }),
  '四个都是禁用态',
  JSON.stringify(['dynamic_tools_list', 'dynamic_tools_invoke', 'dynamic_tools_search', 'dynamic_tools_status']
    .map((name) => inputTag(htmlD, 'group-tool', name))),
);

const afterDynamicGroupOff = toggleSelection(selectionD, dynamicGroup, false, ROWS_D);
check(
  '取消 dynamic_ 组：组里的工具一个都没被摘掉（取消不了）',
  JSON.stringify(afterDynamicGroupOff.tools) === JSON.stringify(selectionD.tools),
  JSON.stringify(selectionD.tools),
  JSON.stringify(afterDynamicGroupOff.tools),
);

const afterDynamicToolOff = toggleSelection(
  selectionD,
  { kind: 'group-tool', id: 'dynamic_tools_invoke' },
  false,
  ROWS_D,
);
check(
  '取消 dynamic_ 组里的单个工具：那个工具没有被摘掉（取消不了）',
  JSON.stringify(afterDynamicToolOff.tools) === JSON.stringify(selectionD.tools),
  JSON.stringify(selectionD.tools),
  JSON.stringify(afterDynamicToolOff.tools),
);

/* ═══════════════ ③ 展开后能逐个取消 ═══════════════ */

console.log('');
console.log('③ 展开后能逐个取消：每个工具一个独立勾选框，取消只摘掉那一个');

const detailsNodes = nodesWithTag(vmD, 'details');
check(
  '每个组都有一个可展开区块（details）',
  detailsNodes.length === groupsD.length,
  `${groupsD.length} 个`,
  `${detailsNodes.length} 个`,
);
check(
  '每个可展开区块都有展开标题（summary）',
  nodesWithTag(vmD, 'summary').length === groupsD.length,
  `${groupsD.length} 个`,
  `${nodesWithTag(vmD, 'summary').length} 个`,
);

const groupToolInputs = [...htmlD.matchAll(/<input[^>]*>/g)]
  .map((m) => m[0])
  .filter((tag) => tag.includes('data-kind="group-tool"'));
const totalToolCount = groupsD.reduce((sum, g) => sum + (g.names?.length || 0), 0);
check(
  '展开后每个工具一个独立勾选框',
  groupToolInputs.length === totalToolCount,
  `${totalToolCount} 个`,
  `${groupToolInputs.length} 个`,
);

check(
  '每个可展开区块里装的正好是这一组的工具（顺序对得上）',
  detailsNodes.every((node, index) => {
    const ids = collectNodes(node)
      .filter((n) => n.tag === 'input' && n.props?.['data-kind'] === 'group-tool')
      .map((n) => n.props['data-id'])
      .sort();
    return JSON.stringify(ids) === JSON.stringify([...(groupsD[index]?.names || [])].sort());
  }),
  JSON.stringify(groupsD.map((g) => [...g.names].sort())),
  JSON.stringify(detailsNodes.map((node) => collectNodes(node)
    .filter((n) => n.tag === 'input' && n.props?.['data-kind'] === 'group-tool')
    .map((n) => n.props['data-id'])
    .sort())),
);

// 取消组里的单个工具：只有它被摘掉，同组别的工具照旧常驻。
const selectionP = {
  packages: ['fa-pkg-alpha'],
  tools: ['alpha_one', 'alpha_two'],
  allPackages: false,
  allTools: false,
};
const afterOneToolOff = toggleSelection(
  selectionP,
  { kind: 'group-tool', id: 'alpha_two' },
  false,
  ROWS_D,
);

check(
  '取消 alpha_two：alpha_two 不在常驻工具名单里了',
  !afterOneToolOff.tools.includes('alpha_two'),
  '不含 alpha_two',
  JSON.stringify(afterOneToolOff.tools),
);
check(
  '取消 alpha_two：同组的 alpha_one 还在常驻工具名单里（只摘掉那一个）',
  afterOneToolOff.tools.includes('alpha_one'),
  '含 alpha_one',
  JSON.stringify(afterOneToolOff.tools),
);
check(
  '取消 alpha_two：它靠的包 fa-pkg-alpha 被摘出常驻包名单（否则取消会被包规则拉回来）',
  !afterOneToolOff.packages.includes('fa-pkg-alpha'),
  '不含 fa-pkg-alpha',
  JSON.stringify(afterOneToolOff.packages),
);
check(
  '取消 alpha_two：allTools 标志变成 false（从「全选」落回具体名单）',
  afterOneToolOff.allTools === false,
  false,
  afterOneToolOff.allTools,
);

// 写进配置的那两个键也要如实反映「只取消了一个」。
const configAfter = selectionToConfig(afterOneToolOff);
check(
  '写进配置的 residentTools 里没有 alpha_two',
  !configAfter.residentTools.includes('alpha_two'),
  '不含 alpha_two',
  JSON.stringify(configAfter.residentTools),
);
check(
  '写进配置的 residentTools 里还有 alpha_one',
  configAfter.residentTools.includes('alpha_one'),
  '含 alpha_one',
  JSON.stringify(configAfter.residentTools),
);
check(
  '写进配置的 residentPackages 里没有 fa-pkg-alpha（取消真的落到了配置上）',
  !configAfter.residentPackages.includes('fa-pkg-alpha'),
  '不含 fa-pkg-alpha',
  JSON.stringify(configAfter.residentPackages),
);

// 整组勾上 / 整组取消。
const afterGroupOn = toggleSelection(
  { packages: [], tools: [], allPackages: false, allTools: false },
  alphaGroup,
  true,
  ROWS_D,
);
check(
  '勾上整组 alpha_：两个工具都进常驻工具名单',
  afterGroupOn.tools.includes('alpha_one') && afterGroupOn.tools.includes('alpha_two'),
  '含 alpha_one 与 alpha_two',
  JSON.stringify(afterGroupOn.tools),
);

const afterGroupOff = toggleSelection(
  { packages: [], tools: ['alpha_one', 'alpha_two'], allPackages: false, allTools: false },
  alphaGroup,
  false,
  ROWS_D,
);
check(
  '取消整组 alpha_：两个工具都被摘掉',
  !afterGroupOff.tools.includes('alpha_one') && !afterGroupOff.tools.includes('alpha_two'),
  '两个都不在',
  JSON.stringify(afterGroupOff.tools),
);

/* ═══════════════ ④ 漂移哨兵：页面那份与宿主那份必须一致 ═══════════════ */

console.log('');
console.log('④ 漂移哨兵：页面那份分组算法与 lib/index.js 那份逐字一致');

const hostIndex = await import('../lib/index.js');
const driftSample = ['ops_bash', 'ops_grep', 'web_search', 'todo_write', 'ask_user_question', 'x_y_z'];
check(
  '页面那份分组算法与 lib/index.js 那份结果一致（两份副本没漂移）',
  typeof hostIndex.groupToolNames === 'function'
    && JSON.stringify(hostIndex.groupToolNames(driftSample)) === JSON.stringify(groupToolNames(driftSample)),
  JSON.stringify(groupToolNames(driftSample)),
  typeof hostIndex.groupToolNames === 'function'
    ? JSON.stringify(hostIndex.groupToolNames(driftSample))
    : 'lib/index.js 没有导出这个函数',
);

/* ═══════════════ ⑤ 名单来源：宿主实时工具表（2026-12-04 task-8） ═══════════════ */

console.log('');
console.log('⑤ 名单来源：宿主实时全量工具表（历史调用记录只用来显示次数）');

/**
 * 假「宿主实时工具表」：宿主每轮探一次工具表，签名变了就重算并落盘
 * （tool-ownership.json 的 hostToolNames）。页面上的名单**以它为准**。
 *
 * 这里的四个名字各代表一件事：
 *   live_a_one / live_a_two  真实存在、也调用过、还归同一个包
 *   live_b_one               真实存在、调用过、但没有任何归属（独立工具）
 *   never_called_tool        **真实存在、但窗口期一次都没调用过** ⇒ 必须出现在页面上
 *   deleted_tool             **已经删掉了**，只在历史调用记录里还留着 ⇒ 必须不在页面上
 */
const LIVE_TABLE = ['live_a_one', 'live_a_two', 'live_b_one', 'never_called_tool'];
setRuntimeOwnership({
  degraded: false,
  tools: { live_a_one: 'fa-pkg-live', live_a_two: 'fa-pkg-live' },
  hostPackageTools: {},
  hostToolNames: LIVE_TABLE,
  verdicts: { 'fa-pkg-live': 'owner' },
});
const liveRows = buildRows(
  {
    merged: {
      live_a_one: 5, live_a_two: 3, live_b_one: 2,
      deleted_tool: 9,          // ← 已删的工具：历史记录里有，实时表里没有
      never_called_tool: 0,     // ← 真实存在，但没调用过
    },
  },
  ['fa-pkg-live'],
  { 'fa-pkg-live': 'owner' },
);
setRuntimeOwnership(null);   // 还原：不留残留给后面的断言

const liveNames = new Set(allToolNames(liveRows));
const livePrefixGroups = prefixGroups(liveRows.groups);

check(
  '⑤.1 实时表里有的、窗口期没调用过的工具出现在页面上（never_called_tool）',
  liveNames.has('never_called_tool'),
  '在页面上',
  liveNames.has('never_called_tool') ? '在页面上' : '不在页面上',
);
check(
  '⑤.2 已删掉的工具不在页面上（deleted_tool：历史记录里有、实时表里没有）',
  !liveNames.has('deleted_tool'),
  '不在页面上',
  liveNames.has('deleted_tool') ? '还在页面上（错）' : '不在页面上',
);
check(
  '⑤.3 本插件自己的两个元工具在页面上（宿主工具表里可能没有它们）',
  SELF_META_TOOLS.every((name) => liveNames.has(name)),
  JSON.stringify(SELF_META_TOOLS),
  JSON.stringify(SELF_META_TOOLS.filter((name) => liveNames.has(name))),
);
check(
  '⑤.4 实时表里同前缀的工具成组（live_ 一组；前缀 = 到第一个下划线为止）',
  JSON.stringify(livePrefixGroups.map((g) => g.prefix)) === JSON.stringify(['dynamic_', 'live_']),
  '["dynamic_","live_"]',
  JSON.stringify(livePrefixGroups.map((g) => g.prefix)),
);
check(
  '⑤.5 组数是现算的（宿主表 + 两个元工具 ⇒ 6 个工具、2 个前缀组 + 独立工具组）',
  liveRows.groups.length === 3 && liveRows.balance.totalTools === 6,
  '3 组（2 前缀组 + 独立工具组）/ 全量 6 个工具',
  `${liveRows.groups.length} 组 / 全量 ${liveRows.balance.totalTools} 个工具`,
);
check(
  '⑤.6 平衡校验成立（包内 + 异常 + 独立 === 全量）',
  liveRows.balance.ok === true && liveRows.balance.diff === 0,
  'ok=true diff=0',
  `ok=${liveRows.balance.ok} diff=${liveRows.balance.diff}`,
);
check(
  '⑤.7 「窗口期调用过几个」按**名单**算（已删的工具不计入）',
  liveRows.balance.usedTools === 3,
  3,
  liveRows.balance.usedTools,
);
const liveDynamic = liveRows.groups.find((g) => g.prefix === 'dynamic_');
check(
  '⑤.8 本插件自己那组是锁定的（勾选框禁用，取消不了）',
  !!liveDynamic && liveDynamic.locked === true,
  'locked=true',
  liveDynamic ? `locked=${liveDynamic.locked}` : '没有这一组',
);

/* ═══════════════ ⑥ 自检条数：钉住「一共多少条」 ═══════════════ */

console.log('');
console.log('⑥ 自检条数：钉住条数（基线就红的那一条是 verify-live-narrow）');

/**
 * 自检脚本条数 —— 与 scripts/run-all-checks.mjs 的枚举口径**逐字一致**：
 *   /^verify-.*\.mjs$/ 或 verify-client-load.cjs（run-all-checks 自己也这么数）。
 *
 * ★ 为什么要有这条：
 *   「37 条自检」这句话，**没有自检钉着就会悄悄变** ——
 *   有人加一条、删一条，数字就漂了，而报告里引用的还是旧数字。
 *   这里把条数钉死，并且把**基线就红的那一条**点名（verify-live-narrow），
 *   以后有人说「自检 37 条」时，这里能当场核。
 *
 * ★ 变更记录：
 *   35 → 36（2026-12-05）：新增 scripts/verify-profile-overlay.mjs
 *   —— 校验 profile 覆盖层能被宿主安全加载（重复键 / 条目被吞 / 必需 id 缺失）。
 *     起因为 2026-12-05 13:41 的启动崩溃：cordis.patch.yml 被文本工具改坏
 *     （吞掉 agent-default-model 条目起始行 → 同条目出现两个 name 键），
 *     宿主在 profile 加载阶段解析失败，整个 DSH 起不来，此时任何自检都跑不了。
 *   36 → 37（2026-12-05）：新增 scripts/verify-default-all-resident.mjs
 *   —— 「默认全常驻」那条默认口径的自检。
 */
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const checkFiles = fs.readdirSync(scriptDir)
  .filter((name) => /^verify-.*\.mjs$/.test(name) || name === 'verify-client-load.cjs')
  .sort();
check(
  '⑥.1 自检脚本一共 38 条（run-all-checks 的枚举口径）',
  checkFiles.length === 38,
  37,
  checkFiles.length,
);
check(
  '⑥.2 基线就红的那一条在名单里：verify-live-narrow.mjs（其余全过）',
  checkFiles.includes('verify-live-narrow.mjs'),
  '在名单里',
  checkFiles.includes('verify-live-narrow.mjs') ? '在名单里' : '不在名单里（名单变了）',
);

/* ═══════════════ ⑦ 名单从哪来：页面打开时向宿主要（实时），拿不到退回烘进去那份 ═══════════════ */

console.log('');
console.log('⑦ 名单来源：页面打开那一刻向宿主要实时表；拿不到就退回构建期那份（不白屏）');

/**
 * 假的「构建期烘进去那份」（= 降级兜底）：只有 baked_one。
 * 页面刚打开时槽位里装的就是它（产物里 setRuntimeOwnership(__DT_OWNERSHIP__) 装的）。
 */
const BAKED = {
  degraded: false,
  tools: { baked_one: 'fa-pkg-baked' },
  hostPackageTools: {},
  hostToolNames: ['baked_one'],
  verdicts: { 'fa-pkg-baked': 'owner' },
};

/** 假的「宿主此刻那份」：只有 live_one。 */
const LIVE = {
  degraded: false,
  tools: { live_one: 'fa-pkg-live' },
  hostPackageTools: {},
  hostToolNames: ['live_one'],
  verdicts: { 'fa-pkg-live': 'owner' },
};

/** 假的宿主客户端 ctx：能给实时包清单。 */
const fakeCtx = {
  remote: {
    pluginInventory: {
      list: async () => ({
        ok: true,
        value: { entries: [{ moduleName: 'fa-pkg-live', enabled: true }] },
      }),
    },
  },
};

// ① 降级：fetch 拿不到 ⇒ 页面照常用烘进去那份（名单不为空、不白屏、不返回 null）。
setRuntimeOwnership(BAKED);
const degradedRows = await loadLiveRows(fakeCtx, { merged: {} }, BAKED.verdicts, {
  fetch: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:63666'); },
});
const degradedNames = new Set(allToolNames(degradedRows || {}));
check(
  '⑦.1 fetch 拿不到时页面**照常有工具列表**（不白屏、不返回 null）',
  degradedRows !== null && degradedNames.size > 0,
  '非 null 且名单非空',
  `rows=${degradedRows === null ? 'null' : '有'}，名单 ${degradedNames.size} 个`,
);
check(
  '⑦.2 fetch 拿不到时用的是**构建期那份**（baked_one 在、宿主的 live_one 不在）',
  degradedNames.has('baked_one') && !degradedNames.has('live_one'),
  'baked_one 在 / live_one 不在',
  [...degradedNames].join(','),
);
check(
  '⑦.3 fetch 拿不到时判定是「降级」',
  getOwnershipSource() === 'baked',
  getOwnershipSource(),
);

// ② 实时：fetch 拿到 ⇒ 用宿主此刻那份（baked_one 让位给 live_one）。
const liveRowsNow = await loadLiveRows(fakeCtx, { merged: {} }, BAKED.verdicts, {
  fetch: async () => ({
    status: 200,
    json: async () => ({ ok: true, value: {}, routeRegistered: true, ownership: LIVE }),
  }),
});
const liveNamesNow = new Set(allToolNames(liveRowsNow || {}));
check(
  '⑦.4 拿到宿主那份时页面上是**实时的**名单（live_one 在、baked_one 不在）',
  liveNamesNow.has('live_one') && !liveNamesNow.has('baked_one'),
  'live_one 在 / baked_one 不在',
  [...liveNamesNow].join(','),
);
check(
  '⑦.5 拿到宿主那份时判定是「实时」',
  getOwnershipSource() === 'live',
  getOwnershipSource(),
);
check(
  '⑦.6 实时名单里本插件自己的两个元工具仍然在',
  SELF_META_TOOLS.every((name) => liveNamesNow.has(name)),
  JSON.stringify(SELF_META_TOOLS),
  JSON.stringify(SELF_META_TOOLS.filter((name) => liveNamesNow.has(name))),
);
setRuntimeOwnership(null);   // 还原：不留残留给后面的人

finish('verify-settings-groups');
