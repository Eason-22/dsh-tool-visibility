#!/usr/bin/env node
/**
 * scripts/verify-stats-filter-ui.mjs —— 排行榜的「已移除」标记 + 筛选按钮组（task-35）。
 *
 * 这条验证证明什么（任务单 task-35 的六条，一条不少）：
 *   ① 榜里有「已移除」的工具 ⇒ 那一行带「已移除」徽标（用的是页面现有的 badge 样式）；
 *   ② 现存（还在当前工具表里）的那一行**没有任何多余徽标**（一个字都不许多写）；
 *   ③ 筛选按钮组渲染出来了，且**默认选中「所有工具」**；
 *   ④ 切到「当前生效工具」⇒ 带「已移除」的行**不出现**，且出现「已隐藏 N 个」说明；
 *   ⑤ 切回「所有工具」⇒ 行**全回来**，那句「已隐藏 N 个」说明**消失**；
 *   ⑥ 没有任何已移除工具时，筛选按钮组**仍显示**（切换无效果）。
 *
 * 外加五条守底线的：
 *   ⑦ 快照说明那行**字号比正文小一号**，且**位置不动**（还是 stats-scope-note 那行）；
 *   ⑧ 中英文案**两套都齐**（PAGE_COPY / PAGE_COPY_EN 各一份，且非空）；
 *   ⑨ 筛选是**纯前端过滤**：不改输入数据、不写配置、不请求服务端；
 *   ⑩ 按钮组就在**「调用最多的工具」那一行靠右**（位置钉死）；
 *   ⑪ 筛选按钮**带 data-action / data-value**（点了能接上处理器）。
 *
 * ★ 为什么用**假数据集**、不读真机数据：
 *   真机数据每次都在变（工具名、归属表都在变）⇒ 自检会时红时绿，变成噪声。
 *   这里的假数据集**答案写死在断言里**：谁把判定逻辑改坏了，这里立刻红。
 *   （归属靠 setRuntimeOwnership 注入假表，跑完立刻还原成 null，不留残留。）
 *
 * ★ 为什么从 **renderToHtml 出来的 HTML** 里验，而不是看视图模型：
 *   buildViewModel 返回的是**vdom 树**（不是结构化对象）⇒ 用户真正看到的东西
 *   只有渲染成 HTML 之后才说得清（本仓既有脚本都是这么验的）。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import {
  PAGE_COPY,
  PAGE_COPY_EN,
  PAGE_CSS,
  STATS_FILTER_ACTIVE,
  STATS_FILTER_ALL,
  applyStatsFilter,
  buildRows,
  buildViewModel,
  currentToolTable,
  isRemovedTool,
  renderToHtml,
} from '../lib/settings-page.js';
import { setRuntimeOwnership } from '../lib/packages.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ── 临时落点统一收口：每轮一个 DSH 专用沙箱根（~/.dsh-scratch/test-runs/dsh-tool-visibility/<runId>）──
//    之后 os.tmpdir()/mkdtemp 都落在本根的 os-temp 里；正常、断言失败、信号退出由共享守卫整根回收。
//    只用本仓受版本控制的副本 test/support/dsh-test-sandbox（规范源 support/dsh-test-sandbox，勿手改副本）。
//    变异自测会把本文件拷进临时仓库再跑：实仓副本不在场时，用调用方用 pathToFileURL 传下来的本仓副本地址。
import { existsSync as __dshExistsSync } from 'node:fs';
import __dshPath from 'node:path';
import { fileURLToPath as __dshFileURLToPath, pathToFileURL as __dshPathToFileURL } from 'node:url';
const __dshSandboxCopyPath = __dshPath.resolve(__dshPath.dirname(__dshFileURLToPath(import.meta.url)), '..', 'test', 'support', 'dsh-test-sandbox', 'index.mjs');
let __dshTestSandboxUrl = __dshExistsSync(__dshSandboxCopyPath) ? __dshPathToFileURL(__dshSandboxCopyPath).href : '';
if (!__dshTestSandboxUrl) __dshTestSandboxUrl = (process.env.DSH_TEST_SANDBOX_VENDOR_URL || '').trim();
if (!__dshTestSandboxUrl) throw new Error('本仓副本缺失：test/support/dsh-test-sandbox/index.mjs（用规范源 vendor.mjs sync 同步）');
process.env.DSH_TEST_SANDBOX_VENDOR_URL = __dshTestSandboxUrl;
const { createSandbox: __createSandbox } = await import(__dshTestSandboxUrl);
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-stats-filter-ui.mjs' });


let total = 0;
const failures = [];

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

/* ───────────────────────── 假数据集 ───────────────────────── */

/** 宿主**此刻**的工具表（这三个都还在）。 */
const CURRENT_TOOLS = ['alpha_one', 'alpha_two', 'beta_one'];
/** 榜里有一个**已经不在工具表里**的工具（插件被卸了 / 工具改名了）。 */
const REMOVED_TOOL = 'ghost_tool';

const OWNERS = {
  alpha_one: 'pkg-alpha',
  alpha_two: 'pkg-alpha',
  beta_one: 'pkg-beta',
};
const VERDICTS = { 'pkg-alpha': 'owner', 'pkg-beta': 'owner' };
const INVENTORY = ['pkg-alpha', 'pkg-beta'];

/** 上一次统计的结果（形状与 computeStats 的返回值一致）。 */
const STATS_RESULT = {
  windowDays: 5,
  calls: 170,
  tools: 3,
  sessions: 7,
  top: [
    { name: 'alpha_one', calls: 100 },
    { name: REMOVED_TOOL, calls: 50 },
    { name: 'beta_one', calls: 20 },
  ],
  coverageDays: 5,
  generatedAt: '2026-12-07T00:00:00.000Z',
};

/** 没有已移除工具的那一份统计结果（用来验第 ⑥ 条）。 */
const STATS_RESULT_CLEAN = {
  windowDays: 5,
  calls: 120,
  tools: 2,
  sessions: 7,
  top: [
    { name: 'alpha_one', calls: 100 },
    { name: 'beta_one', calls: 20 },
  ],
  coverageDays: 5,
  generatedAt: '2026-12-07T00:00:00.000Z',
};

/** 把假归属表装进运行时槽位（跑完还原，不给后面的人留残留）。 */
function installOwnership(names) {
  const tools = {};
  for (const name of names) {
    if (OWNERS[name]) tools[name] = OWNERS[name];
  }
  setRuntimeOwnership({
    degraded: false,
    tools,
    hostPackageTools: {},
    hostToolNames: [...names],
    verdicts: { ...VERDICTS },
  });
}

/**
 * 一份假按天明细（最新那天 = 昨天；口径：窗口**不含当天**）。
 *
 * ★ 为什么这个自检要带 daily：
 *   2026-12-08（t12，队长拍板 F1）之后，统计页那**一条**口径说明（stats-scope-note）
 *   **只有有按天明细时才画**（没有按天明细 ⇒ 下拉框停用 ⇒ 那句承诺不成立 ⇒ 一条备注都不画）。
 *   ⇒ 钉「那行还在表格上方」这条断言时，夹具必须**有**按天明细（那才是真机常态）。
 */
function fakeDailySnapshot() {
  const days = [];
  const today = new Date();
  for (let k = 0; k < 5; k += 1) {
    const d = new Date(today.getTime() - (k + 1) * 86400000);   // k=0 → 昨天
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    days.push({ date, calls: 10 * (k + 1), sessions: k + 1, tools: { alpha_one: 10 * (k + 1) } });
  }
  return { windowDays: 5, days, updatedAt: '', lastRunAt: '' };
}

/**
 * 渲染整页（假数据 + 指定的排行榜状态）。
 * @param {string[]} names 当前工具表
 * @param {object} [state] 页面状态（statsResult / statsFilter …）
 * @param {object} [usage] 调用记录（**历史**）—— 默认空
 */
function renderPage(names, state = {}, usage = { merged: {} }) {
  installOwnership(names);
  const rows = buildRows(usage, INVENTORY, { ...VERDICTS });
  return renderToHtml(buildViewModel({
    rows,
    selection: { hiddenTools: [] },
    restrictableNames: [...names],
    // ★ t1 把「展开 / 收起」这个状态**整个删掉**了 ⇒ 这里**不再**传 statsExpanded
    //   （2026-12-08 t16：那个死参数顺手删掉）。
    activeTab: 'stats',
    // ★ 带按天明细 ⇒ 统计页那**一条**口径说明（stats-scope-note）会画出来
    //   （t12 F1：没有按天明细时它整个不画）⇒ ⑦ 那几条断言才有对象可钉。
    statsDaily: fakeDailySnapshot(),
    ...state,
  }));
}

/**
 * 渲染「常驻勾选」那一页（**历史里有那个已移除的工具**）。
 *
 * ★ 为什么历史里要放它：用户拍板的两页口径是
 *   「常驻勾选页**只显示当前存在的工具**」⇒ 历史里有它、当前工具表里没有它
 *   ⇒ 那一页**不许**出现它（而统计页要留着、并标「已移除」）。
 *
 * ★ 这一页（dt-pane-tools）在 DOM 里排在统计页**后面** ⇒ 取「从它到页尾」这一段
 *   就是常驻页的内容（页尾那几行不含工具名）。
 */
function renderToolsPage(names) {
  installOwnership(names);
  const rows = buildRows({ merged: { alpha_one: 100, [REMOVED_TOOL]: 50 } }, INVENTORY, { ...VERDICTS });
  return renderToHtml(buildViewModel({
    rows,
    selection: { hiddenTools: [] },
    restrictableNames: [...names],
    activeTab: 'tools',
    statsResult: STATS_RESULT,
    statsFilter: STATS_FILTER_ALL,
  }));
}

/** 「常驻勾选」那一页的 HTML（从 dt-pane-tools 到页尾）。 */
function toolsPaneChunk(html) {
  const start = html.indexOf('id="dt-pane-tools"');
  return start === -1 ? '' : html.slice(start);
}

/* ───────────────────────── 看 HTML 的小工具 ───────────────────────── */

/** 统计表（排行榜）那一块 HTML。 */
function leaderboardChunk(html) {
  const start = html.indexOf('class="stats-table"');
  if (start === -1) return '';
  const end = html.indexOf('</table>', start);
  return html.slice(start, end === -1 ? html.length : end);
}

/** 排行榜里的每一行（{ name, cell, html }）。 */
function leaderboardRows(html) {
  const chunk = leaderboardChunk(html);
  const out = [];
  for (const m of chunk.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
    const cell = m[1].match(/<td class="pkg-name">([\s\S]*?)<\/td>/);
    if (!cell) continue;                       // 表头那一行没有 pkg-name
    const name = cell[1].split('<')[0].trim();  // 名字 = 第一个标签之前的文字
    out.push({ name, cell: cell[0], html: m[0] });
  }
  return out;
}

/** 某一个工具在榜里的那一行。 */
function rowOf(html, toolName) {
  return leaderboardRows(html).find((r) => r.name === toolName) || null;
}

/** 筛选按钮组里的两个按钮（{ value, pressed, active, label }）。 */
function filterButtons(html) {
  const out = [];
  for (const m of html.matchAll(/<button[^>]*data-action="stats-filter"[^>]*>([\s\S]*?)<\/button>/g)) {
    const tag = m[0];
    out.push({
      value: (tag.match(/data-value="([^"]*)"/) || [])[1] || '',
      pressed: /aria-pressed="true"/.test(tag),
      active: /class="stats-filter-btn is-active"/.test(tag),
      label: m[1].replace(/<[^>]*>/g, '').trim(),
    });
  }
  return out;
}

/** 统计面板上那个指标块的数字（按标签取：次调用 / 个工具 / 个会话）。 */
function metricValue(html, label) {
  const re = new RegExp(
    `<span class="stats-metric-label">${label}</span><span class="stats-metric-value">([^<]*)</span>`,
  );
  const m = html.match(re);
  return m ? m[1] : null;
}

/* ───────────────────────── 页面三态 ───────────────────────── */

const htmlAll = renderPage(CURRENT_TOOLS, { statsResult: STATS_RESULT, statsFilter: STATS_FILTER_ALL });
const htmlActive = renderPage(CURRENT_TOOLS, { statsResult: STATS_RESULT, statsFilter: STATS_FILTER_ACTIVE });
const htmlClean = renderPage(CURRENT_TOOLS, { statsResult: STATS_RESULT_CLEAN, statsFilter: STATS_FILTER_ALL });
const htmlCleanActive = renderPage(CURRENT_TOOLS, { statsResult: STATS_RESULT_CLEAN, statsFilter: STATS_FILTER_ACTIVE });

/* ───────────────────────── ① 已移除的那一行带徽标 ───────────────────────── */

const removedRow = rowOf(htmlAll, REMOVED_TOOL);

check(
  '①.1 榜里「已移除」的工具那一行带「已移除」徽标',
  Boolean(removedRow) && removedRow.cell.includes(PAGE_COPY.removedBadge),
  `那一行里有「${PAGE_COPY.removedBadge}」`,
  removedRow ? (removedRow.cell.includes(PAGE_COPY.removedBadge) ? '有' : '没有') : '榜里没有这一行',
);

check(
  '①.2 徽标用的是**页面现有**的 badge 样式（badge badge-solid），没新造样式',
  Boolean(removedRow) && /class="badge badge-solid"/.test(removedRow.cell),
  'class="badge badge-solid"',
  removedRow ? (removedRow.cell.match(/class="[^"]*"/g) || []).join(' ') : '（无这一行）',
);

check(
  '①.3 徽标在**名字后面**（同一个单元格里，徽标排在工具名之后）',
  Boolean(removedRow) && removedRow.cell.indexOf(REMOVED_TOOL) < removedRow.cell.indexOf(PAGE_COPY.removedBadge),
  '工具名在前、徽标在后',
  removedRow ? removedRow.cell : '（无这一行）',
);

/* ───────────────────────── ② 现存工具那行没有多余徽标 ───────────────────────── */

const aliveRow = rowOf(htmlAll, 'alpha_one');

check(
  '②.1 现存（还在当前工具表里）的那一行**没有任何徽标**',
  Boolean(aliveRow) && !/class="badge/.test(aliveRow.cell),
  '那一行里没有 badge',
  aliveRow ? (aliveRow.cell.includes('badge') ? '有 badge' : '没有 badge') : '榜里没有这一行',
);

check(
  '②.2 现存工具那行**一个字都不多写**（只有工具名本身）',
  Boolean(aliveRow) && aliveRow.cell === `<td class="pkg-name">alpha_one</td>`,
  '<td class="pkg-name">alpha_one</td>',
  aliveRow ? aliveRow.cell : '（无这一行）',
);

/* ───────────────────────── ③ 按钮组 + 默认「所有工具」 ───────────────────────── */

const buttonsAll = filterButtons(htmlAll);

check(
  '③.1 筛选按钮组渲染出来了（两个选项：所有工具 / 当前生效工具）',
  buttonsAll.length === 2
    && buttonsAll.some((b) => b.value === STATS_FILTER_ALL && b.label === PAGE_COPY.statsFilterAll)
    && buttonsAll.some((b) => b.value === STATS_FILTER_ACTIVE && b.label === PAGE_COPY.statsFilterActive),
  '2 个按钮，文案对得上',
  buttonsAll.map((b) => `${b.value}:${b.label}`).join(' | ') || '（没有按钮）',
);

check(
  '③.2 **默认选中「所有工具」**（老视图不变，老用户看不出变化）',
  buttonsAll.filter((b) => b.value === STATS_FILTER_ALL).every((b) => b.pressed && b.active)
    && buttonsAll.filter((b) => b.value === STATS_FILTER_ACTIVE).every((b) => !b.pressed && !b.active),
  '「所有工具」按下、「当前生效工具」没按',
  buttonsAll.map((b) => `${b.value}:pressed=${b.pressed},active=${b.active}`).join(' | ') || '（没有按钮）',
);

check(
  '③.3 按钮组带 data-action / data-value（点了能接上处理器）',
  buttonsAll.length === 2 && buttonsAll.every((b) => b.value !== ''),
  '两个按钮都有 data-value',
  buttonsAll.map((b) => b.value || '（空）').join(' | ') || '（没有按钮）',
);

/* ───────────────────────── ④ 切到「当前生效工具」 ───────────────────────── */

const rowsActive = leaderboardRows(htmlActive);

check(
  '④.1 切到「当前生效工具」⇒ 带「已移除」的行**不出现**',
  rowsActive.length === 2 && !rowsActive.some((r) => r.name === REMOVED_TOOL),
  '2 行，且没有 ghost_tool',
  `${rowsActive.length} 行｜${rowsActive.map((r) => r.name).join(' | ')}`,
);

check(
  '④.2 出现「已隐藏 N 个已移除的工具」的小字',
  htmlActive.includes(PAGE_COPY.statsFilterHidden.replace('{n}', '1')),
  `页面里有「${PAGE_COPY.statsFilterHidden.replace('{n}', '1')}」`,
  htmlActive.includes(PAGE_COPY.statsFilterHidden.replace('{n}', '1')) ? '有' : '没有',
);

check(
  '④.3 统计数字**跟着变**（次调用合计 / 工具数只算筛剩下的：120 次 / 2 个）',
  metricValue(htmlActive, PAGE_COPY.statsCalls) === '120'
    && metricValue(htmlActive, PAGE_COPY.statsTools) === '2',
  '120 次调用 / 2 个工具',
  `${metricValue(htmlActive, PAGE_COPY.statsCalls)} 次调用 / ${metricValue(htmlActive, PAGE_COPY.statsTools)} 个工具`,
);

check(
  '④.4 切到「当前生效工具」后，按钮组自己换档（当前生效工具按下）',
  (() => {
    const list = filterButtons(htmlActive);
    return list.filter((b) => b.value === STATS_FILTER_ACTIVE).every((b) => b.pressed && b.active)
      && list.filter((b) => b.value === STATS_FILTER_ALL).every((b) => !b.pressed);
  })(),
  '「当前生效工具」按下',
  filterButtons(htmlActive).map((b) => `${b.value}:pressed=${b.pressed}`).join(' | '),
);

/* ───────────────────────── ⑤ 切回「所有工具」 ───────────────────────── */

const rowsBack = leaderboardRows(htmlAll);

check(
  '⑤.1 切回「所有工具」⇒ 行**全回来**（3 行，含已移除那一行）',
  rowsBack.length === 3 && rowsBack.some((r) => r.name === REMOVED_TOOL),
  '3 行，含 ghost_tool',
  `${rowsBack.length} 行｜${rowsBack.map((r) => r.name).join(' | ')}`,
);

check(
  '⑤.2 切回「所有工具」⇒ 「已隐藏 N 个」那句**消失**',
  !htmlAll.includes(PAGE_COPY.statsFilterHidden.replace('{n}', '1')),
  '页面里没有那句话',
  htmlAll.includes(PAGE_COPY.statsFilterHidden.replace('{n}', '1')) ? '有' : '没有',
);

check(
  '⑤.3 切回「所有工具」⇒ 统计数字回到全部（170 次 / 3 个）',
  metricValue(htmlAll, PAGE_COPY.statsCalls) === '170'
    && metricValue(htmlAll, PAGE_COPY.statsTools) === '3',
  '170 次调用 / 3 个工具',
  `${metricValue(htmlAll, PAGE_COPY.statsCalls)} 次调用 / ${metricValue(htmlAll, PAGE_COPY.statsTools)} 个工具`,
);

/* ───────────────────────── ⑥ 没有已移除工具时 ───────────────────────── */

const buttonsClean = filterButtons(htmlClean);

check(
  '⑥.1 没有任何已移除工具时，筛选按钮组**仍显示**（本单选的就是这一档）',
  buttonsClean.length === 2
    && buttonsClean.some((b) => b.label === PAGE_COPY.statsFilterAll)
    && buttonsClean.some((b) => b.label === PAGE_COPY.statsFilterActive),
  '2 个按钮，还在',
  buttonsClean.map((b) => `${b.value}:${b.label}`).join(' | ') || '（没有按钮）',
);

check(
  '⑥.2 没有任何已移除工具时，切到「当前生效工具」**没有副作用**（行与数字都不变）',
  leaderboardRows(htmlCleanActive).length === leaderboardRows(htmlClean).length
    && metricValue(htmlCleanActive, PAGE_COPY.statsCalls) === metricValue(htmlClean, PAGE_COPY.statsCalls)
    && metricValue(htmlCleanActive, PAGE_COPY.statsTools) === metricValue(htmlClean, PAGE_COPY.statsTools)
    && !htmlCleanActive.includes(PAGE_COPY.statsFilterHidden.replace('{n}', '1')),
  '两态完全一样（行数 / 数字 / 都没有「已隐藏」说明）',
  `${leaderboardRows(htmlCleanActive).length} 行｜${metricValue(htmlCleanActive, PAGE_COPY.statsCalls)} 次｜`
  + `${metricValue(htmlCleanActive, PAGE_COPY.statsTools)} 个｜`
  + `说明${htmlCleanActive.includes(PAGE_COPY.statsFilterHidden.replace('{n}', '1')) ? '有' : '无'}`,
);

check(
  '⑥.3 没有任何已移除工具时，榜里**一个「已移除」徽标都没有**',
  leaderboardRows(htmlClean).every((r) => !r.cell.includes(PAGE_COPY.removedBadge)),
  '0 个徽标',
  leaderboardRows(htmlClean).filter((r) => r.cell.includes(PAGE_COPY.removedBadge)).length,
);

/* ───────────────────────── ⑦ 快照说明那行：字号变小、位置不动 ───────────────────────── */

const scopeRule = (PAGE_CSS.match(/\.dt-resident \.stats-scope-note \{([^}]*)\}/) || [])[1] || '';
const noteRule = (PAGE_CSS.match(/\.dt-resident \.stats-note \{([^}]*)\}/) || [])[1] || '';
const scopeSize = Number((scopeRule.match(/font-size:\s*([0-9.]+)rem/) || [])[1]);
const noteSize = Number((noteRule.match(/font-size:\s*([0-9.]+)rem/) || [])[1]);

check(
  '⑦.1 快照说明那行（stats-scope-note）的字号**比正文小一号**',
  Boolean(scopeSize) && Boolean(noteSize) && scopeSize < noteSize,
  `字号 < 正文（${noteSize}rem）`,
  `说明行 ${scopeSize || '（没写）'}rem｜正文 ${noteSize || '（没写）'}rem`,
);

check(
  '⑦.2 字号用 rem（**不写死 px**），且走的是**已有的** stats-scope-note 类',
  /font-size:\s*[0-9.]+rem/.test(scopeRule) && !/\dpx/.test(scopeRule) && scopeRule.includes('margin'),
  'rem + 复用已有类',
  scopeRule || '（没有这条规则）',
);

check(
  '⑦.3 **位置不动**：那行还是原来那个 stats-scope-note（还在统计面板里、还在表格上方）',
  htmlAll.includes('class="stats-note stats-scope-note"')
    && htmlAll.indexOf('class="stats-note stats-scope-note"') < htmlAll.indexOf('class="stats-table"'),
  'stats-note stats-scope-note，且在统计表上方',
  `说明行位置 ${htmlAll.indexOf('class="stats-note stats-scope-note"')}｜`
  + `统计表位置 ${htmlAll.indexOf('class="stats-table"')}`,
);

/* ───────────────────────── ⑧ 中英文案两套都齐 ───────────────────────── */

const NEW_KEYS = [
  'removedBadge',
  'statsFilterLabel',
  'statsFilterAll',
  'statsFilterActive',
  'statsFilterHidden',
];

check(
  '⑧ 中英文案两套都齐（PAGE_COPY / PAGE_COPY_EN 各一份，且都不是空串）',
  NEW_KEYS.every((key) => typeof PAGE_COPY[key] === 'string' && PAGE_COPY[key].trim() !== ''
    && typeof PAGE_COPY_EN[key] === 'string' && PAGE_COPY_EN[key].trim() !== ''),
  `${NEW_KEYS.length} 个键中英都有`,
  NEW_KEYS.filter((key) => !(typeof PAGE_COPY[key] === 'string' && PAGE_COPY[key].trim()
    && typeof PAGE_COPY_EN[key] === 'string' && PAGE_COPY_EN[key].trim())).join(' | ') || '（无缺）',
);

/* ───────────────────────── ⑨ 纯前端过滤：不动数据、不写配置 ───────────────────────── */

const before = JSON.stringify(STATS_RESULT);
const filtered = applyStatsFilter(STATS_RESULT, STATS_FILTER_ACTIVE, currentToolTable());

check(
  '⑨.1 过滤是**纯前端**的：输入的那份统计结果**一个字节都没被改**',
  JSON.stringify(STATS_RESULT) === before,
  '输入对象原样',
  JSON.stringify(STATS_RESULT) === before ? '原样' : '被改了',
);

check(
  '⑨.2 过滤只产出**这一屏显示什么**（行 + 数字 + 藏了几个），不碰别的东西',
  filtered.mode === STATS_FILTER_ACTIVE
    && filtered.filtered === true
    && filtered.top.length === 2
    && filtered.calls === 120
    && filtered.tools === 2
    && filtered.hiddenRemoved === 1,
  '2 行 / 120 次 / 2 个 / 藏了 1 个',
  `${filtered.top.length} 行｜${filtered.calls} 次｜${filtered.tools} 个｜藏了 ${filtered.hiddenRemoved} 个`,
);

check(
  '⑨.3 工具表**判不出来**时（还没拿到）⇒ 一个都不标「已移除」（宁可少标也不指控）',
  isRemovedTool('ghost_tool', { names: new Set(), known: false }) === false
    && isRemovedTool('alpha_one', { names: new Set(), known: false }) === false,
  '两个都是 false',
  `ghost_tool=${isRemovedTool('ghost_tool', { names: new Set(), known: false })}`
  + `｜alpha_one=${isRemovedTool('alpha_one', { names: new Set(), known: false })}`,
);

check(
  '⑨.4 「已移除」的判定只看**在不在当前工具表**里（不写死任何工具名）',
  isRemovedTool('ghost_tool', { names: new Set(['alpha_one']), known: true }) === true
    && isRemovedTool('alpha_one', { names: new Set(['alpha_one']), known: true }) === false,
  '在表外=true、在表内=false',
  `ghost_tool=${isRemovedTool('ghost_tool', { names: new Set(['alpha_one']), known: true })}`
  + `｜alpha_one=${isRemovedTool('alpha_one', { names: new Set(['alpha_one']), known: true })}`,
);

/* ───────────────────────── ⑪ 别把用户锁死：筛空了也要能切回来 ───────────────────────── */

/** 榜里**全部**都是已移除工具的那一份统计结果。 */
const STATS_RESULT_ALL_REMOVED = {
  windowDays: 5,
  calls: 50,
  tools: 1,
  sessions: 3,
  top: [{ name: REMOVED_TOOL, calls: 50 }],
  coverageDays: 5,
  generatedAt: '2026-12-07T00:00:00.000Z',
};
const htmlAllRemovedActive = renderPage(CURRENT_TOOLS, {
  statsResult: STATS_RESULT_ALL_REMOVED,
  statsFilter: STATS_FILTER_ACTIVE,
});

check(
  '⑪.1 「当前生效工具」把榜**全筛空**时，按钮组**仍在**（用户还能切回「所有工具」）',
  filterButtons(htmlAllRemovedActive).length === 2
    && filterButtons(htmlAllRemovedActive).some((b) => b.value === STATS_FILTER_ALL),
  '2 个按钮，还在',
  filterButtons(htmlAllRemovedActive).map((b) => b.value).join(' | ') || '（没有按钮）',
);

check(
  '⑪.2 筛空时那行「已隐藏 N 个已移除的工具」**说清藏了几个**（不是空提示）',
  htmlAllRemovedActive.includes(PAGE_COPY.statsFilterHidden.replace('{n}', '1')),
  `页面里有「${PAGE_COPY.statsFilterHidden.replace('{n}', '1')}」`,
  htmlAllRemovedActive.includes(PAGE_COPY.statsFilterHidden.replace('{n}', '1')) ? '有' : '没有',
);

check(
  '⑪.3 筛空时**不画**「共 0 行 · 下面还有」那种骗人的表脚',
  !htmlAllRemovedActive.includes('stats-table-foot'),
  '页面里没有表脚那行',
  htmlAllRemovedActive.includes('stats-table-foot') ? '有' : '没有',
);

/* ───────────────────────── ⑫ 按钮组的位置 ───────────────────────── */

const topHead = (htmlAll.match(/<th class="stats-top-head">([\s\S]*?)<\/th>/) || [])[1] || '';

check(
  '⑩ 按钮组就在**「调用最多的工具」那一行**（同一个表头单元格里，靠右）',
  topHead.includes(PAGE_COPY.statsTopTitle)
    && topHead.includes('data-action="stats-filter"')
    && topHead.indexOf(PAGE_COPY.statsTopTitle) < topHead.indexOf('data-action="stats-filter"'),
  '同一个 th 里，标题在前、按钮在后',
  topHead ? topHead.slice(0, 160) : '（没有 stats-top-head 这个表头）',
);

/* ───────────────────────── ⑬ 两页口径（用户拍板） ─────────────────────────
 *
 *   ① 「常驻勾选」页**只显示当前存在的工具**（已移除的历史名字一个都不许出现）；
 *   ② 「统计」页**保留历史**，并把已移除的那些**标「已移除」**。
 *
 *   ★ 两页口径**不一样是故意的**：常驻页管「现在能勾什么」⇒ 列一个不存在的工具没意义
 *     （用户勾了也调不到）；统计页管「过去用过什么」⇒ 历史必须留着，但标出来。
 *   ★ 这两条以前**没有断言钉住** ⇒ 谁改回去都没人发现（t13 复核 F5）。
 *   ★ 变异（--mutate）：① 常驻页混进已移除的历史名字 ⇒ ⑬.2 必红；
 *     ② 统计页把历史抹掉 ⇒ ⑬.2 必红；③ 「已移除」不标了 ⇒ ⑬.2 必红。
 */

const toolsHtml = renderToolsPage(CURRENT_TOOLS);
const toolsChunk = toolsPaneChunk(toolsHtml);

check(
  '⑬.1 ★★ 「常驻勾选」页**列得出当前存在的工具**（不许把整页清空了来「通过」）',
  toolsChunk.includes('alpha_one') && toolsChunk.includes('beta_one'),
  'alpha_one / beta_one 都在那一页里',
  toolsChunk.length
    ? `常驻页里有 alpha_one=${toolsChunk.includes('alpha_one')}、beta_one=${toolsChunk.includes('beta_one')}`
    : '（没找到常驻勾选页）',
);

check(
  '⑬.2 ★★★ 两页口径（用户拍板）：同一个**已移除**的名字 —— 常驻勾选页**不列**，'
  + '统计页**列着并标「已移除」**',
  toolsChunk.length > 0
    && !toolsChunk.includes(REMOVED_TOOL)
    && Boolean(removedRow)
    && removedRow.cell.includes(PAGE_COPY.removedBadge),
  `常驻页里没有 ${REMOVED_TOOL}；统计页里它那一行带「${PAGE_COPY.removedBadge}」`,
  `常驻页：${toolsChunk.length ? (toolsChunk.includes(REMOVED_TOOL) ? `出现了 ${REMOVED_TOOL}` : '没有它') : '（没找到常驻页）'}`
  + `｜统计页：${removedRow ? (removedRow.cell.includes(PAGE_COPY.removedBadge) ? '有那一行且带徽标' : '有那一行但没徽标') : '没有那一行'}`,
);

/* 还原：不给后面的人留残留。 */
setRuntimeOwnership(null);

/* ═══════════════ 变异自测（--mutate）：证明上面那些断言不是摆设 ═══════════════ */

/**
 * 变异自测：把实现**复制**一份到临时目录 → 在副本里改掉被测的那一行 → 跑副本里的自检 →
 * 断言它当场变红（退出码非 0 且输出里有失败行）。
 *
 * ★ 注入只发生在**临时副本**里，真仓一个字不改。
 *
 * @returns {Promise<number>} 0 = 变异全被抓住；非 0 = 有变异漏了
 */
async function runMutationSelfTest() {
  const cp = await import('node:child_process');
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-stats-filter-mut-'));
  let bad = 0;
  try {
    fs.cpSync(path.join(repo, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    fs.cpSync(path.join(repo, 'locale'), path.join(tmp, 'locale'), { recursive: true });
    fs.cpSync(path.join(repo, 'scripts'), path.join(tmp, 'scripts'), { recursive: true });
    fs.cpSync(path.join(repo, 'package.json'), path.join(tmp, 'package.json'));
    const target = path.join(tmp, 'lib/settings-page.js');
    const orig = fs.readFileSync(target, 'utf8');
    const runCopy = () => cp.spawnSync(
      process.execPath,
      [path.join(tmp, 'scripts/verify-stats-filter-ui.mjs')],
      { encoding: 'utf8', cwd: tmp, maxBuffer: 32 * 1024 * 1024 },
    );

    // ★ 零变异对照：先证明副本自己**是绿的**（否则后面「变红」可能是副本本来就坏）。
    const control = runCopy();
    if (control.status !== 0) {
      console.log('  [FAIL] 零变异对照就红了 ⇒ 变异自测整个失效（不是变异抓到的）');
      console.log((`${control.stdout || ''}${control.stderr || ''}`).slice(-1500));
      return 1;
    }

    const mutations = [
      {
        name: '⑬-M1 「常驻勾选」页混进**已移除的历史名字**（用户勾了也调不到）',
        needle: '    ? [...new Set([...hostNames, ...SELF_META_TOOLS])]',
        mutant: '    ? [...new Set([...hostNames, ...SELF_META_TOOLS, ...Object.keys(merged || {})])] // 变异：把历史也列进去',
      },
      {
        name: '⑬-M2 「统计」页把**历史抹掉**（已移除的那一行不见了）',
        needle: '    return {\n      top,\n      calls,\n      tools: Number(result.tools) || 0,',
        mutant: '    return {\n      top: top.filter((row) => !isRemovedTool(String(row?.name ?? \'\'), table)), // 变异：历史被抹掉\n      calls,\n      tools: Number(result.tools) || 0,',
      },
      {
        name: '⑬-M3 「已移除」**不标了**（历史行还在，但看不出它已经没了）',
        needle: "  return !table.names.has(key);",
        mutant: '  return false; // 变异：永远不标「已移除」',
      },
    ];

    for (const m of mutations) {
      if (!orig.includes(m.needle)) {
        console.log(`  [FAIL] 变异基座失效：实现里找不到那一行（${m.name}）`);
        bad += 1;
        continue;
      }
      fs.writeFileSync(target, orig.replace(m.needle, m.mutant), 'utf8');
      const mutated = runCopy();
      const output = `${mutated.stdout || ''}${mutated.stderr || ''}`;
      // ★ 不许只看「有红」就当抓住了 —— 必须是**钉这条口径的那条断言**（⑬.2）先红。
      const red = mutated.status !== 0
        && /\[FAIL\]|FAIL\b/.test(output)
        && output.includes(m.expect || '⑬.2');
      if (!red) {
        console.log(`  [FAIL] 变异没被抓住（${m.name} ⇒ 自检仍然全绿）`);
        console.log(output.slice(-1500));
        bad += 1;
      } else {
        console.log(`  [过] 变异被抓住：${m.name} ⇒ ⑬.2 当场变红`);
      }
      fs.writeFileSync(target, orig, 'utf8');   // ★ 必须还原（否则后面几处变异互相污染）
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  return bad;
}

if (process.argv.includes('--mutate')) {
  console.log('');
  console.log('⑬ 变异自测：把两页口径改坏 ⇒ 必红');
  const bad = await runMutationSelfTest();
  console.log('');
  console.log(bad === 0
    ? '变异自测：全部被抓住（每一处都当场变红）。'
    : `变异自测：${bad} 处改坏没被抓住 —— 守卫漏了。`);
  // ★ 退出码 = 普通断言**且**变异全抓住（两样都要过；只跑 --mutate 时也一样）。
  process.exit(failures.length === 0 && bad === 0 ? 0 : 1);
}

finish('verify-stats-filter-ui');
