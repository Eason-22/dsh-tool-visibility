#!/usr/bin/env node
/**
 * scripts/verify-stats-daily-ui.mjs —— 设置页的「按天统计」（task-37；口径按 task-39 改过）。
 *
 * 这条验证证明什么（任务单 task-37 的六条，一条不少）：
 *   ① 有按天明细（daily）时，天数下拉框**不带** disabled（恢复可用）；
 *   ② 选 3 天时排行合计 == **最近 3 天**之和（构造可控数据，断言具体数字）；
 *   ③ 选 10 天时合计 == **全部 10 天**之和；
 *   ④ **窗口最新那天（昨天）没数据**时，总量就是那几天的真实账（不拿别的天冒充），
 *      并标出「窗口最新那天没数据」；
 *   ⑤ 选的天数超过已有天数时，结果标出「实际有几天数据」，页面用 **.stats-hint** 写「实际只有 N 天」
 *      （它不是重复信息 —— 删了用户会以为缺的那几天是「0 次」—— 但它**不占备注位**）；
 *   ⑥ 没有 daily 时**退回旧行为**（下拉框停用 + 原有说明文字还在），而且
 *      那句承诺「你选几天就显示几天」的**备注整个不画**（下拉框停着 ⇒ 承诺不成立）。
 *
 * 外加五条：
 *   ⑦ 路由接线：`/dsh-tool-visibility/stats` 的 GET 把 daily 一起返回，
 *      `?days=N` **夹在 1~10**、缺省 5；读不到统计文件时不抛错；
 *      原有 snapshot / stats 两个字段一个字不变；返回的 daily **不含当天**（最后一天是昨天）；
 *   ⑧ 那**一条**口径说明**中英两套**都齐（中文逐字，英文非空且也说清「不含当天」）；
 *      「今天没统计」那个词条**已经删掉**；「实际只有 N 天」**留着**（只当 .stats-hint 用）；
 *   ⑨ 页面一次把 **10 天**都要过来 ⇒ 改天数**就地重算**（不必再请求服务端）；
 *   ⑩ 「昨天」按**本机本地日期**算（不是「数据里最新那天」）；窗口**不含今天**。
 *
 * ★★★ 2026-12-08（task-39，用户拍板）窗口口径改了 ——
 *   以前是「从今天往前数 N 天」（**含**当天），现在是**「从昨天往前数」**（**不含**当天）。
 *   为什么：每天 0 点后才统计**前一天**的数据 ⇒ 当天的账本来就没有。
 *   ⇒ 这条脚本里所有夹具跟着改：**最后一条 = 昨天**，窗口右端 = 昨天。
 *   ⇒ 「今天还没有统计结果」那句退休了；「实际只有 N 天」那条**留着**（t12 队长拍板 O1）。
 *
 * ★ 为什么用**假数据集**、不读真机数据：
 *   真机数据每次都在变 ⇒ 自检会时红时绿，变成噪声。
 *   这里的假数据集**答案写死在断言里**：谁把判定逻辑改坏了，这里立刻红。
 *
 * ★ 为什么日期是「相对今天」算出来的：
 *   「从昨天往前数 N 天」这条规则本身就是**相对今天**的 ⇒ 夹具必须跟着今天走，
 *   否则跨零点跑就会假红。**账的数字是写死的**（与日期无关）。
 *
 * 安全约束：只读真机数据；夹具只写**临时目录**（跑完删），不碰宿主、不碰真机文件。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  PAGE_COPY,
  PAGE_COPY_EN,
  STATS_SCAN_LONG_SECONDS,
  STATS_SCAN_POLL_MS,
  buildRows,
  buildViewModel,
  computeDailyStats,
  computeStats,
  dailyTableCalls,
  dailyWindow,
  fetchLiveStats,
  localTodayKey,
  normalizeLiveDaily,
  normalizeLiveScan,
  renderToHtml,
  shiftLocalDateKey,
  statsScanOverlayText,
  statsScanPollOutcome,
  statsScanRemaining,
  statsScanInterrupted,
  toolUsageStatsStamp,
} from '../lib/settings-page.js';
import { createStatsRouteHandler } from '../lib/index.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-stats-daily-ui.mjs' });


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
    console.log(`\\n${title}：${total} 条断言全部通过。`);
    process.exit(0);
  }
  console.log(`\\n${title}：${failures.length}/${total} 条断言没过：`);
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}

/* ───────────────────────── 假数据集 ───────────────────────── */

/** 今天（本机本地日期）。 */
const TODAY = localTodayKey();

/** 昨天 —— ★ 新口径的窗口右端就是它（不含当天）。 */
const YESTERDAY = shiftLocalDateKey(TODAY, -1);

/**
 * 造一份按天明细（**从早到晚**，最后一条就是**昨天**）。
 *
 * ★ 第 k 天（k 从 0 起，最老的那天）的账是**写死**的：
 *   tool_a = 10*(k+1)、tool_b = (k+1) ⇒ 那天的 calls = 11*(k+1)、sessions = k+1。
 *   （每天的 tools 合计 == 每天的 calls —— 与后端那份存储一个口径。）
 *
 * ★★ 口径（task-39）：统计窗口**不含当天** ⇒ 夹具的最后一条是**昨天**
 *   （老口径下这里是「今天」，整份夹具往前挪了**一天**）。
 *
 * @param {number} count 有几天
 * @param {{omitLatest?: boolean}} [options] omitLatest = **窗口最新那天（昨天）根本不在**
 *   （数据里最新那天是**前天** —— 0 点后的补扫还没跑就是这个形状）
 */
function makeDaily(count, options = {}) {
  const days = [];
  for (let k = 0; k < count; k += 1) {
    // k=0 → 最老的那天；k=count-1 → **昨天**（再往前一天就是今天，不在窗口里）。
    const date = shiftLocalDateKey(TODAY, -(count - k));
    const isLatest = k === count - 1;
    if (options.omitLatest === true && isLatest) continue;   // 昨天没有那条记录
    const toolA = 10 * (k + 1);
    const toolB = (k + 1);
    days.push({
      date,
      calls: toolA + toolB,
      sessions: k + 1,
      tools: { tool_a: toolA, tool_b: toolB },
    });
  }
  return {
    windowDays: count,
    days,
    updatedAt: '2026-12-08T00:00:00.000Z',
    lastRunAt: '2026-12-08T00:00:00.000Z',
  };
}

/** 10 天那份（② 与 ③ 都用它）：最新那天是**昨天**。 */
const DAILY10 = makeDaily(10);

/**
 * ★ 老口径的「今天没数据」在新口径下变成「**窗口最新那天（昨天）没数据**」——
 *   夹具跟着改：数据里最新那天是**前天**，窗口最后一天（昨天）是空的。
 *   （名字沿用 DAILY_NO_TODAY，指的是「**窗口里没有当天那条记录**」。）
 */
const DAILY_NO_TODAY = makeDaily(4, { omitLatest: true });

/** 只有 3 天数据那份（⑤ 用它）：最新那天是**昨天**。 */
const DAILY3 = makeDaily(3);

/* ───────────────────────── 渲染整页的小工具 ───────────────────────── */

const INVENTORY = ['pkg-alpha'];
const VERDICTS = { 'pkg-alpha': 'owner' };

/**
 * 渲染整页（假数据 + 指定的统计面板状态）。
 * @param {object} [state] 页面状态（toolUsageStats / statsDays / statsResult …）
 */
function renderPage(state = {}) {
  const rows = buildRows({ merged: {} }, INVENTORY, { ...VERDICTS });
  return renderToHtml(buildViewModel({
    rows,
    selection: { hiddenTools: [] },
    restrictableNames: ['alpha_one'],
    // ★ 统计页**永远展开**（task-39 删掉了展开/收起）⇒ 这里**不再**传 statsExpanded。
    activeTab: 'stats',
    ...state,
  }));
}

/** 那个天数下拉框的标签（整段 HTML）。 */
function daysSelectTag(html) {
  const m = html.match(/<select[^>]*id="dt-stats-days"[^>]*>/);
  return m ? m[0] : '';
}

/** 统计页那**一块**的 HTML（dt-pane-stats → dt-pane-tools 之间）。 */
function statsPaneHtml(html) {
  const start = html.indexOf('id="dt-pane-stats"');
  if (start < 0) return '';
  const end = html.indexOf('id="dt-pane-tools"', start);
  return end < 0 ? html.slice(start) : html.slice(start, end);
}

/** 统计页里有几条 .stats-note（口径说明那种「备注」——★ 有按天明细时只有一条）。 */
function countStatsNotes(html) {
  return (statsPaneHtml(html).match(/class="stats-note/g) || []).length;
}

/**
 * 「常驻勾选」那块面板的**视图模型**（用来核对 DOM 顺序，不看 HTML 字符串）。
 *
 * ★ 为什么用视图模型而不是渲染出来的 HTML：
 *   HTML 里数「最后一个孩子」得靠字符串对齐，脆；视图模型里就是 children 数组 ⇒ 直接看最后一个。
 *
 * @param {object} [state] 页面状态
 * @returns {object} 那个 .panel 的视图模型节点
 */
function toolsPanelVm(state = {}) {
  const rows = buildRows({ merged: {} }, INVENTORY, { ...VERDICTS });
  const vm = buildViewModel({
    rows,
    selection: { hiddenTools: [] },
    restrictableNames: ['alpha_one'],
    activeTab: 'tools',
    ...state,
  });
  const pane = vm.children.find((c) => c.props?.id === 'dt-pane-tools');
  return pane?.children?.[0] || null;
}

/* ───────────────────────── ① 有 daily 时下拉框恢复可用 ───────────────────────── */

const htmlWithDaily = renderPage({
  toolUsageStats: DAILY10,
  statsDays: 5,
  // ★ 2026-12-10（t14）：statsAggregate / statsAggregateDays 两个槽位**已删** ——
  //   汇总快照那条数据路径不存在了，带不带它们都该是一模一样的一屏（下面那条断言钉着）。
  statsResult: computeStats(DAILY10, 5),
});
const selectWithDaily = daysSelectTag(htmlWithDaily);
check(
  '①-a 有按天明细时，天数下拉框**不带** disabled（恢复可用）',
  selectWithDaily.includes('id="dt-stats-days"') && !/\bdisabled\b/.test(selectWithDaily),
  '<select id="dt-stats-days" …>（没有 disabled）',
  selectWithDaily || '（没找到那个下拉框）',
);
check(
  '①-b 页面写出了那**一条**口径说明（含「不含当天」+「从昨天往前数」）',
  htmlWithDaily.includes(PAGE_COPY.toolUsageStatsNote)
    && PAGE_COPY.toolUsageStatsNote.includes('不含当天')
    && PAGE_COPY.toolUsageStatsNote.includes('昨天'),
  PAGE_COPY.toolUsageStatsNote,
  htmlWithDaily.includes(PAGE_COPY.toolUsageStatsNote) ? '在' : '不在',
);
check(
  '①-c 统计页**只有一条** .stats-note（别的提示一律是 .stats-hint）',
  countStatsNotes(htmlWithDaily) === 1,
  1,
  countStatsNotes(htmlWithDaily),
);

/* ───────────────────────── ② 选 3 天 = 最近 3 天之和（不含当天） ───────────────────────── */

// 10 天那份里，最后 3 天是 k=7 / 8 / 9 ⇒ calls = 88 + 99 + 110 = 297
//   （窗口右端 = **昨天**：k=9 那条就是昨天，**今天根本不在窗口里**）
const stat3 = computeStats(DAILY10, 3);
check(
  '②-a 选 3 天时，次调用合计 == 最近 3 天之和（88 + 99 + 110）',
  stat3.calls === 297,
  297,
  stat3.calls,
);
check(
  '②-b 选 3 天时，榜首是 tool_a，270 次（80 + 90 + 100）',
  stat3.top[0]?.name === 'tool_a' && stat3.top[0]?.calls === 270,
  'tool_a / 270',
  `${stat3.top[0]?.name} / ${stat3.top[0]?.calls}`,
);
check(
  '②-c 选 3 天时，第二名是 tool_b，27 次（8 + 9 + 10）',
  stat3.top[1]?.name === 'tool_b' && stat3.top[1]?.calls === 27,
  'tool_b / 27',
  `${stat3.top[1]?.name} / ${stat3.top[1]?.calls}`,
);
check(
  '②-d 选 3 天时，窗口标的就是 3 天',
  stat3.windowDays === 3,
  3,
  stat3.windowDays,
);

/* ───────────────────────── ③ 选 10 天 = 全部 10 天之和 ───────────────────────── */

// 11 * (1 + 2 + … + 10) = 11 * 55 = 605；tool_a = 10 * 55 = 550；tool_b = 55
const stat10 = computeStats(DAILY10, 10);
check(
  '③-a 选 10 天时，次调用合计 == 全部 10 天之和（605）',
  stat10.calls === 605,
  605,
  stat10.calls,
);
check(
  '③-b 选 10 天时，榜首 tool_a 550 次、次席 tool_b 55 次',
  stat10.top[0]?.name === 'tool_a' && stat10.top[0]?.calls === 550
    && stat10.top[1]?.name === 'tool_b' && stat10.top[1]?.calls === 55,
  'tool_a 550 / tool_b 55',
  `${stat10.top[0]?.name} ${stat10.top[0]?.calls} / ${stat10.top[1]?.name} ${stat10.top[1]?.calls}`,
);
check(
  '③-c 选 10 天比选 3 天多（窗口真的变了，不是同一份数据）',
  stat10.calls > stat3.calls,
  `> ${stat3.calls}`,
  stat10.calls,
);

/* ───────────────────────── ④ 窗口最新那天（昨天）没数据：不许拿别的天冒充 ───────────────────────── */

// DAILY_NO_TODAY：today-4 = 11、today-3 = 22、today-2 = 33；**昨天（today-1）没记录**
// 正确口径（从昨天往前数 3 天 ⇒ today-3、today-2、today-1）⇒ 22 + 33 + 0 = 55
// 「拿数据里最新那天（today-2）当窗口右端」⇒ 11 + 22 + 33 = 66 ⇒ 会被这条抓住
// 「还按老口径从今天往前数」⇒ today-2 + 0 + 0 = 33 ⇒ 也会被抓住
const statNoToday = computeStats(DAILY_NO_TODAY, 3);
check(
  '④-a 窗口最新那天没数据时，次调用合计 == 从昨天往前 3 天的真实账（22 + 33 + 0 = 55）',
  statNoToday.calls === 55,
  55,
  statNoToday.calls,
);
check(
  '④-b 窗口最新那天没数据时，**不**拿别的天冒充（不是 66 / 33）',
  statNoToday.calls !== 66 && statNoToday.calls !== 33,
  '不是 66 / 33',
  statNoToday.calls,
);
check(
  '④-c 窗口最新那天没数据时，结果标了「最新那天没数据」',
  statNoToday.dailyLatestMissing === true,
  true,
  statNoToday.dailyLatestMissing,
);
const htmlNoToday = renderPage({
  toolUsageStats: DAILY_NO_TODAY,
  statsDays: 3,
  statsResult: statNoToday,
});
check(
  '④-d 页面上**不再**写「今天还没有统计结果」（窗口里根本没有今天，那句话退休了）',
  !htmlNoToday.includes('今天还没有统计结果'),
  '不出现「今天还没有统计结果」',
  htmlNoToday.includes('今天还没有统计结果') ? '出现了' : '没出现',
);
check(
  '④-e 页面上写的是那**一条**新口径说明（不含当天 / 从昨天往前数）',
  htmlNoToday.includes(PAGE_COPY.toolUsageStatsNote),
  PAGE_COPY.toolUsageStatsNote,
  htmlNoToday.includes(PAGE_COPY.toolUsageStatsNote) ? '在' : '不在',
);
check(
  '④-f 统计页**仍然只有一条** .stats-note（没有多出来的按天说明）',
  countStatsNotes(htmlNoToday) === 1,
  1,
  countStatsNotes(htmlNoToday),
);

/* ───────────────────────── ⑤ 选的天数超过已有天数 ───────────────────────── */

// DAILY3 只有 3 天数据（最新那天是昨天）⇒ 选 10 天 ⇒ 窗口里只有 3 天有账
const statPartial = computeStats(DAILY3, 10);
check(
  '⑤-a 选 10 天但只有 3 天数据时，结果标了「实际有 3 天的数据」',
  statPartial.dailyAvailableDays === 3 && statPartial.coverageDays === 3,
  3,
  `${statPartial.dailyAvailableDays} / ${statPartial.coverageDays}`,
);
const htmlPartial = renderPage({
  toolUsageStats: DAILY3,
  statsDays: 10,
  statsResult: statPartial,
});
/* ⑤-b 那句「实际只有 N 天」（2026-12-08 t16 F3）
 *
 * ★ 场景必须是「**窗口 10 天但只有 2 天有账**」⇒ 那句提示才会出现
 *   （数据够的那几种场景里它根本不画 ⇒ 断言钉不到东西）。
 * ★ 断言**不许**再用「同一套单次 replace」去拼期望值 ——
 *   那等于「断言和实现犯同一个错」⇒ 实现漏替换时断言照样绿（本轮的真 bug）。
 *   ⇒ 期望值写死成**两个占位符都替换后**的完整句子，另外单独钉「页面上没有残留的 {n}」。 */
const PARTIAL_DAILY = makeDaily(2);            // 只有 2 天有账（最新那天 = 昨天）
const statPartial2 = computeStats(PARTIAL_DAILY, 10);
const htmlPartial2 = renderPage({
  toolUsageStats: PARTIAL_DAILY,
  statsDays: 10,
  statsResult: statPartial2,
});
const htmlPartial2En = renderPage({
  toolUsageStats: PARTIAL_DAILY,
  statsDays: 10,
  statsResult: statPartial2,
  copy: { ...PAGE_COPY, ...PAGE_COPY_EN },     // ★ 英文版那一遍
});
const PARTIAL_TEXT_ZH = '实际只有 2 天的数据，先按 2 天显示。';
const PARTIAL_TEXT_EN = 'Only 2 days of data exist, so it shows 2 days for now.';
check(
  '⑤-b-1 页面上那句「实际只有 N 天」**不含残留的 {n}**（漏替换当场露馅）',
  !/\{n\}/.test(statsPaneHtml(htmlPartial2)),
  '统计页里没有 {n} 字面量',
  /\{n\}/.test(statsPaneHtml(htmlPartial2)) ? '有残留（不对）' : '没有残留',
);
check(
  '⑤-b-2 完整替换后的**中文**句子在页面上（两个 {n} 都换成 2）',
  htmlPartial2.includes(PARTIAL_TEXT_ZH),
  PARTIAL_TEXT_ZH,
  htmlPartial2.includes(PARTIAL_TEXT_ZH) ? '在' : '不在',
);
check(
  '⑤-b-3 **英文版**同样：没有残留 {n} + 完整句子在页面上',
  !/\{n\}/.test(statsPaneHtml(htmlPartial2En)) && htmlPartial2En.includes(PARTIAL_TEXT_EN),
  PARTIAL_TEXT_EN,
  `${/\{n\}/.test(statsPaneHtml(htmlPartial2En)) ? '有残留 ' : '无残留 '}`
  + `${htmlPartial2En.includes(PARTIAL_TEXT_EN) ? '在' : '不在'}`,
);
check(
  '⑤-b-4 它是 **.stats-hint**（不是 .stats-note，不占备注位）',
  !/class="stats-note[^"]*"[^>]*>[^<]*实际只有/.test(statsPaneHtml(htmlPartial2)),
  '它不是 .stats-note',
  /class="stats-note[^"]*"[^>]*>[^<]*实际只有/.test(statsPaneHtml(htmlPartial2)) ? '是（不对）' : '不是',
);
check(
  '⑤-c 有 10 天数据时**不**写「实际只有 N 天」（数据够 ⇒ 那句不出现）',
  !renderPage({ toolUsageStats: DAILY10, statsDays: 10, statsResult: stat10 }).includes('实际只有'),
  '不出现「实际只有」',
  '没出现',
);
check(
  '⑤-d 统计页**只有一条** .stats-note（不管有没有「实际只有」那句）',
  countStatsNotes(htmlPartial) === 1,
  1,
  countStatsNotes(htmlPartial),
);

/* ────────── ⑥ 按天表是唯一数据源：表空是异常（插件漏洞），不退回旧数据 ────────── */

// ★★★ 2026-12-10（t14，用户拍板）：以前这里是「没有 daily ⇒ 退回汇总快照那一套」
//   （下拉框停用 + 「按天筛不了」说明）。**那套已经删掉** —— 汇总快照这条数据路径
//   不存在了，那些分支走不到。现在测的是新口径：
//   ① 天数下拉框**永远可用**（只有一条路，没什么可停用的）；
//   ② 按天表空 ⇒ **异常口径**（这是插件漏洞；t18 改：不许再说「还没扫到数据，每天过 0 点
//      自动扫，扫完再点统计就有了」—— 用户明确否掉了把一个不该出现的状态当正常流程），
//      但**仍然不显示一排误导性的 0**（不画指标区）；
//   ③ 旧模型的词条（汇总 / 采集快照 / 按天筛不了）**一个字都不许再出现**。
const EMPTY_DAILY = {
  windowDays: 5,
  days: Array.from({ length: 5 }, (_, i) => ({
    date: shiftLocalDateKey(YESTERDAY, -i),
    calls: 0,
    sessions: 0,
    tools: {},
  })),
  lastRunAt: '2026-12-08T00:00:00.000Z',
  updatedAt: '2026-12-08T00:00:00.000Z',
};

check(
  '⑥-0 判据是「整张按天表的调用次数 > 0」，不是「days 数组非空」：空表（5 个日期、每天 0 次）⇒ computeStats 返回 null',
  dailyTableCalls(EMPTY_DAILY) === 0
    && computeStats(EMPTY_DAILY, 5) === null
    && EMPTY_DAILY.days.length === 5
    && computeStats(DAILY10, 5) !== null,
  '空表 ⇒ null（虽然 days 长度是 5）；有账的表 ⇒ 有结果',
  `dailyTableCalls=${dailyTableCalls(EMPTY_DAILY)} / computeStats(空表)=${String(computeStats(EMPTY_DAILY, 5))}`,
);

const htmlNoDaily = renderPage({
  toolUsageStats: EMPTY_DAILY,
  statsDays: 5,
  statsAttempted: true,
  // ★ 就算调用方还传着旧槽位，也不许改变这一屏（它们已经没有读者了）。
  statsAggregate: true,
  statsAggregateDays: 7,
});
const selectNoDaily = daysSelectTag(htmlNoDaily);
check(
  '⑥-a 按天表空时，天数下拉框**仍然可用**（只有一个数据源 ⇒ 没有「按天筛不了」这回事）',
  selectNoDaily.includes('id="dt-stats-days"') && !/\bdisabled\b/.test(selectNoDaily),
  '<select id="dt-stats-days" …>（没有 disabled）',
  selectNoDaily || '（没找到那个下拉框）',
);
// ★★★ 2026-12-10（t18，用户拍板）：**按天表为空不该存在**（首次安装第一时间就扫、每天过 0 点
//   也扫）⇒ 文案改成**异常口径**（这是插件漏洞），不许再写成「还没扫到数据…自动扫…就有了」
//   那种把它当正常流程的说法。用户原话：「这个没道理，不存在这种场景……就是我们插件的漏洞」。
check(
  '⑥-b 按天表空时，文案是**异常口径**（插件漏洞），不再是「还没扫到数据」那种正常流程说法',
  htmlNoDaily.includes(PAGE_COPY.statsEmptyAnomaly)
    && PAGE_COPY.statsEmptyAnomaly.includes('不该出现')
    && PAGE_COPY.statsEmptyAnomaly.includes('漏洞')
    && PAGE_COPY.statsEmptyAnomaly.includes('反馈')
    && !statsPaneHtml(htmlNoDaily).includes('还没扫到数据'),
  PAGE_COPY.statsEmptyAnomaly,
  htmlNoDaily.includes(PAGE_COPY.statsEmptyAnomaly) ? '在' : '不在',
);
check(
  '⑥-b-2 旧口径那两个词条**已从词条表里删掉**（中英都不许留）',
  !('statsNoDailyYet' in PAGE_COPY) && !('statsNoDailyShort' in PAGE_COPY)
    && !('statsNoDailyYet' in PAGE_COPY_EN) && !('statsNoDailyShort' in PAGE_COPY_EN),
  'statsNoDailyYet / statsNoDailyShort 中英四个都不在',
  ['statsNoDailyYet', 'statsNoDailyShort']
    .filter((k) => (k in PAGE_COPY) || (k in PAGE_COPY_EN)).join(',') || '都不在',
);
// ★ 判据看**表**，不看用户点没点过「统计」：表空就是不正常，一次没点过也一样。
const htmlNoDailyNotAttempted = renderPage({
  toolUsageStats: EMPTY_DAILY,
  statsDays: 5,
});
check(
  '⑥-b-3 **一次都没点过统计**时，空表也走异常口径（表空本身就是异常，与点没点过无关）',
  htmlNoDailyNotAttempted.includes(PAGE_COPY.statsEmptyAnomaly)
    && !htmlNoDailyNotAttempted.includes(PAGE_COPY.statsNeverRun),
  '异常口径在，且不再说「还没有统计过」',
  htmlNoDailyNotAttempted.includes(PAGE_COPY.statsEmptyAnomaly) ? '异常口径在' : '没走异常口径',
);
check(
  '⑥-b-4 **还没拿到表**（宿主还没回 / 页面刚挂载）时不算异常：不许把「还不知道」喊成「插件漏洞」',
  !renderPage({ toolUsageStats: null, statsDays: 5 }).includes(PAGE_COPY.statsEmptyAnomaly)
    && renderPage({ toolUsageStats: null, statsDays: 5 }).includes(PAGE_COPY.statsNeverRun),
  '没表 ⇒ 说「还没有统计过」（中性），不说异常',
  renderPage({ toolUsageStats: null, statsDays: 5 }).includes(PAGE_COPY.statsEmptyAnomaly) ? '喊了异常（不对）' : '没喊异常',
);
check(
  '⑥-c 按天表空时**绝不显示一排误导性的 0**：指标区（次调用合计 / 工具数）整个不画',
  !htmlNoDaily.includes('stats-metric-value')
    && !/class="stats-metric/.test(htmlNoDaily),
  '没有 .stats-metric（不画 0）',
  /class="stats-metric/.test(htmlNoDaily) ? '画了（不对）' : '没画',
);
check(
  '⑥-d 旧模型那套词条**一个字都不许再出现**（采集快照 / 汇总 / 按天筛不了 / 下拉框已停用）',
  !htmlNoDaily.includes('采集快照')
    && !htmlNoDaily.includes('汇总')
    && !htmlNoDaily.includes('按天筛不了')
    && !htmlNoDaily.includes('下拉框已停用')
    && !('statsAggregateNote' in PAGE_COPY)
    && !('statsAggregateDaysLabel' in PAGE_COPY)
    && !('statsCoverageNote' in PAGE_COPY)
    && !('statsNoResult' in PAGE_COPY),
  '四条旧词条都不在页面上、四个键都从词条表里删了',
  `页面：采集快照=${htmlNoDaily.includes('采集快照')} / 汇总=${htmlNoDaily.includes('汇总')}`
    + ` / 按天筛不了=${htmlNoDaily.includes('按天筛不了')}`
    + ` / 词条残留=${['statsAggregateNote', 'statsAggregateDaysLabel', 'statsCoverageNote', 'statsNoResult'].filter((k) => k in PAGE_COPY).join(',') || '无'}`,
);
check(
  '⑥-h 表空时，按钮右侧写的是**异常短句**（不是「还没统计过」，也不是旧的「还没扫到数据」）',
  !statsPaneHtml(htmlNoDaily).includes(PAGE_COPY.statsNotRunYet)
    && statsPaneHtml(htmlNoDaily).includes(PAGE_COPY.statsEmptyAnomalyShort),
  `按钮右侧写「${PAGE_COPY.statsEmptyAnomalyShort}」`,
  statsPaneHtml(htmlNoDaily).includes(PAGE_COPY.statsEmptyAnomalyShort) ? '写的是异常短句' : '不是异常短句',
);

check(
  '⑥-e 按天表空时，那条口径备注**照旧在**（按天表是唯一数据源 ⇒ 「选几天就显示几天」永远成立）',
  countStatsNotes(htmlNoDaily) === 1 && htmlNoDaily.includes(PAGE_COPY.toolUsageStatsNote),
  '1 条 .stats-note + 那句承诺在',
  `${countStatsNotes(htmlNoDaily)} 条 + ${htmlNoDaily.includes(PAGE_COPY.toolUsageStatsNote) ? '那句在' : '那句不在（不对）'}`,
);
check(
  '⑥-f 按天表空时**不**出现「这个范围内没有记录到调用」（那是「窗口里真是 0 次」，不是「还没扫到」）',
  !htmlNoDaily.includes(PAGE_COPY.statsNoData),
  '不出现 statsNoData',
  htmlNoDaily.includes(PAGE_COPY.statsNoData) ? '出现了（不对）' : '没出现',
);
/* ───────────────────────── ⑥-附 面板结构：固定条 + 它下面的两行口径说明 ───────────────────────── */

// ★ 2026-12-08（t12，队长拍板 F2）：那两行口径说明**不真挪**（固定条留在它们上面）——
//   面板占满可视高度、外层不滚 ⇒ 固定条本来就贴在可视区底部，sticky 不会盖住谁。
//   ⇒ 这里钉的是**真实顺序**：固定条（panel-foot）之后紧跟着那两行 .summary-note。
const panelChildren = (toolsPanelVm()?.children || []).map((c) => c.props?.className || '');
const footAt = panelChildren.indexOf('panel-foot');
check(
  '⑥-g 面板里固定条（panel-foot）之后紧跟着「勾选状态是实时的」那行（它在固定条**外面**，sticky 盖不住）',
  footAt >= 0 && panelChildren[footAt + 1] === 'summary-note summary-note-live',
  '固定条 → summary-note summary-note-live',
  panelChildren.join(' | '),
);
// ★ 2026-12-10（t14）：原来这里有一条「没有 daily 时 computeStats 走老路（汇总快照 ⇒
//   aggregate:true）」。**汇总快照这条数据路径已删** ⇒ 这条断言本身就在钉一个不存在的分支，
//   删掉它，换成上面 ⑥-0（判据是整张按天表的调用次数 > 0，空表 ⇒ null）。
check(
  '⑥-g 旧的汇总快照形状（aggregate:true + merged）喂进来 ⇒ computeStats **不会**再当数据源（返回 null）',
  computeStats({ aggregate: true, windowDays: 7, merged: { alpha_one: 3 }, generatedAt: 'x' }, 5) === null,
  'null（不认采集快照）',
  String(computeStats({ aggregate: true, windowDays: 7, merged: { alpha_one: 3 }, generatedAt: 'x' }, 5)),
);

/* ───────────────────────── ⑦ 路由接线：GET 一起返回 daily ───────────────────────── */

function makeTempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-stats-daily-ui-${tag}-`));
}

function makeLogger() {
  const warnings = [];
  return { warnings, warn: (m) => { warnings.push(String(m)); }, info: () => {} };
}

/** 调一次 GET，拿回解析好的 body。 */
function callGet(handler, url) {
  return new Promise((resolve, reject) => {
    const req = {
      method: 'GET',
      url,
      socket: { remoteAddress: '127.0.0.1' },
      on() {},
    };
    const res = {
      statusCode: 0,
      setHeader() {},
      end(text) {
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
        resolve({ status: this.statusCode, body: parsed });
      },
    };
    try {
      handler(req, res);
    } catch (error) {
      reject(error);
    }
  });
}

// 临时目录里放一份 10 天的统计文件（**只写临时目录**，真机那份一个字都不碰）。
//   ★ 新口径：数据本身也**不含当天** —— 最新那天是**昨天**（today-10 … today-1）。
const tmpDir = makeTempDir('route');
const storeDays = {};
for (let k = 0; k < 10; k += 1) {
  storeDays[shiftLocalDateKey(TODAY, -(10 - k))] = {   // k=0 → 最老；k=9 → **昨天**
    sessions: k + 1,
    tools: { tool_a: 10 * (k + 1), tool_b: k + 1 },
  };
}
fs.writeFileSync(
  path.join(tmpDir, 'tool-usage-stats.json'),
  JSON.stringify({ version: 1, windowDays: 10, days: storeDays, bookmarks: {}, sessionDays: {} }, null, 2),
  'utf8',
);

const handler = createStatsRouteHandler({ dataDir: tmpDir, log: makeLogger() });
const got3 = await callGet(handler, '/dsh-tool-visibility/stats?days=3');
check(
  '⑦-a GET 返回里带上了 daily',
  got3.body && got3.body.ok === true && got3.body.daily && Array.isArray(got3.body.daily.days),
  'ok:true + daily.days',
  JSON.stringify(got3.body?.daily ? '有 daily' : '没有 daily'),
);
check(
  '⑦-b ?days=3 ⇒ 只给 3 天',
  got3.body?.daily?.days?.length === 3 && got3.body?.daily?.windowDays === 3,
  '3 天',
  `${got3.body?.daily?.days?.length} 天`,
);
const got99 = await callGet(handler, '/dsh-tool-visibility/stats?days=99');
check(
  '⑦-c ?days=99 ⇒ **夹到 10**（不许越界）',
  got99.body?.daily?.days?.length === 10,
  '10 天',
  `${got99.body?.daily?.days?.length} 天`,
);
const got0 = await callGet(handler, '/dsh-tool-visibility/stats?days=0');
check(
  '⑦-d ?days=0 ⇒ **夹到 1**（不许是 0 天）',
  got0.body?.daily?.days?.length === 1,
  '1 天',
  `${got0.body?.daily?.days?.length} 天`,
);
const gotNone = await callGet(handler, '/dsh-tool-visibility/stats');
check(
  '⑦-e 不带 ?days ⇒ 缺省 5 天',
  gotNone.body?.daily?.days?.length === 5,
  '5 天',
  `${gotNone.body?.daily?.days?.length} 天`,
);
check(
  // ★ 2026-12-10（t18）：路由 GET 的 snapshot 键已收（死字段），「原有字段」变成 stats/daily/scan。
  '⑦-f 活字段一个不少（stats / daily / scan 都在），死字段 snapshot 已收',
  'stats' in (got3.body || {})
    && 'daily' in (got3.body || {})
    && 'scan' in (got3.body || {})
    && !('snapshot' in (got3.body || {})),
  'stats + daily + scan 都在，snapshot 不在',
  Object.keys(got3.body || {}).join(','),
);
const routeDates = (got3.body?.daily?.days || []).map((d) => d?.date);
check(
  '⑦-g GET 返回的 daily **不含当天**（最后一天是昨天，窗口里没有今天）',
  routeDates.length === 3
    && routeDates[routeDates.length - 1] === YESTERDAY
    && !routeDates.includes(TODAY),
  `最后一天 = ${YESTERDAY}，且没有今天（${TODAY}）`,
  JSON.stringify(routeDates),
);
// 读不到统计文件 ⇒ 空结构，**不抛错**。
//   ★ 「空结构」的准确含义：窗口那几天**全是 0**（不是没有 days 数组，
//     也不是编出来的数）—— 后端 summarizeStore 永远给满窗口的天数，缺的那天填 0。
const emptyDir = makeTempDir('empty');
const gotEmpty = await callGet(createStatsRouteHandler({ dataDir: emptyDir, log: makeLogger() }), '/dsh-tool-visibility/stats?days=5');
const emptyDays = gotEmpty.body?.daily?.days || [];
check(
  '⑦-h 读不到统计文件时**不抛错**，daily 是**空结构**（全是 0，不编数字）',
  gotEmpty.status === 200 && gotEmpty.body?.ok === true
    && Array.isArray(emptyDays)
    && emptyDays.length === 5
    && emptyDays.every((d) => d.calls === 0 && d.sessions === 0 && Object.keys(d.tools || {}).length === 0)
    && gotEmpty.body?.daily?.calls === 0
    && !('snapshot' in (gotEmpty.body || {})),
  '200 + 每天都是 0 + 没有 snapshot 键',
  `${gotEmpty.status} + ${emptyDays.length} 天 + calls=${gotEmpty.body?.daily?.calls}`,
);
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.rmSync(emptyDir, { recursive: true, force: true });

/* ───────────────────────── ⑧ 那一条口径说明：中英两套 + 旧词条已删 ───────────────────────── */

check(
  '⑧-a 中文那一条口径说明逐字一致（含「不含当天」+「从昨天往前数」）',
  PAGE_COPY.toolUsageStatsNote === '每天 0 点后才会统计前一天的数据，不含当天数据。你选几天，就显示从昨天往前数几天的数据。',
  '逐字一致',
  PAGE_COPY.toolUsageStatsNote,
);
check(
  '⑧-b 「今天没统计」那个词条**已经删掉**；「实际只有 N 天」**留着**（它不是重复信息，但要当 .stats-hint 用）',
  !('toolUsageStatsTodayMissing' in PAGE_COPY)
    && !('toolUsageStatsTodayMissing' in PAGE_COPY_EN)
    && typeof PAGE_COPY.toolUsageStatsPartialNote === 'string'
    && PAGE_COPY.toolUsageStatsPartialNote.includes('{n}')
    && typeof PAGE_COPY_EN.toolUsageStatsPartialNote === 'string'
    && PAGE_COPY_EN.toolUsageStatsPartialNote.includes('{n}'),
  '今天没统计 已删 + 实际只有 N 天 留着',
  JSON.stringify({
    zhTodayMissing: 'toolUsageStatsTodayMissing' in PAGE_COPY,
    enTodayMissing: 'toolUsageStatsTodayMissing' in PAGE_COPY_EN,
    zhPartial: PAGE_COPY.toolUsageStatsPartialNote,
    enPartial: PAGE_COPY_EN.toolUsageStatsPartialNote,
  }),
);
check(
  '⑧-c 英文那一条非空，且也说清「不含当天 / 从昨天往前数」',
  typeof PAGE_COPY_EN.toolUsageStatsNote === 'string' && PAGE_COPY_EN.toolUsageStatsNote.length > 0
    && PAGE_COPY_EN.toolUsageStatsNote.includes('current day is not included')
    && PAGE_COPY_EN.toolUsageStatsNote.includes('yesterday'),
  '非空 + 含 current day is not included + 含 yesterday',
  PAGE_COPY_EN.toolUsageStatsNote,
);

/* ───────────────────────── ⑨ 一次要 10 天 ⇒ 改天数就地重算 ───────────────────────── */

let requestedUrl = '';
const fetched = await fetchLiveStats({
  route: '/dsh-tool-visibility/stats',
  fetch: async (url) => {
    requestedUrl = String(url);
    return { json: async () => ({ ok: true, snapshot: null, stats: null, daily: DAILY10 }) };
  },
});
check(
  '⑨-a 页面一次把 10 天都要过来（?days=10）',
  requestedUrl.includes('days=10'),
  '?days=10',
  requestedUrl,
);
check(
  '⑨-b 拿回来的 daily 能直接喂给 computeStats（不用再请求）',
  fetched?.daily?.days?.length === 10
    && computeStats(fetched.daily, 3).calls === 297
    && computeStats(fetched.daily, 10).calls === 605,
  '3 天 = 297 / 10 天 = 605',
  `${computeStats(fetched.daily, 3).calls} / ${computeStats(fetched.daily, 10).calls}`,
);

/* ───────────────────────── ⑩ 「昨天」按本地日期算，窗口不含当天 ───────────────────────── */

const win = dailyWindow(DAILY_NO_TODAY, 3);
check(
  '⑩-a 窗口的右端是**昨天**（从昨天往前数 3 天）',
  win.yesterdayKey === YESTERDAY && win.days[win.days.length - 1].date === YESTERDAY,
  YESTERDAY,
  `${win.yesterdayKey} / 末位 ${win.days[win.days.length - 1].date}`,
);
check(
  '⑩-b 窗口里**一天都没有今天**（todayKey 仍是本机今天，但它不在窗口里）',
  win.todayKey === TODAY && win.days.every((d) => d.date !== TODAY),
  `todayKey = ${TODAY}，窗口里没有今天`,
  `${win.todayKey} / 窗口 ${win.days.map((d) => d.date).join(',')}`,
);
check(
  '⑩-c 窗口最新那天（昨天）没数据时：末位 0 次 + latestMissing',
  win.days[win.days.length - 1].calls === 0 && win.latestMissing === true,
  '0 次 + latestMissing',
  `${win.days[win.days.length - 1].calls} 次 + ${win.latestMissing}`,
);
check(
  '⑩-d computeDailyStats 与 computeStats 走 daily 时**结果一致**（同一份实现）',
  computeDailyStats(DAILY10, 3).calls === computeStats(DAILY10, 3).calls
    && computeDailyStats(DAILY10, 3).top[0].name === computeStats(DAILY10, 3).top[0].name,
  '两处一致',
  `${computeDailyStats(DAILY10, 3).calls} / ${computeStats(DAILY10, 3).calls}`,
);
check(
  '⑩-e 规整坏数据时**不喂给页面**（没有一天 ⇒ null ⇒ 退回老行为）',
  normalizeLiveDaily({ days: [] }) === null
    && normalizeLiveDaily(null) === null
    && normalizeLiveDaily({ days: [{ date: '', calls: 1 }] }) === null
    && normalizeLiveDaily({ days: [{ date: TODAY, calls: 5, tools: { tool_a: 5 } }] })?.days.length === 1,
  '坏的 ⇒ null，好的 ⇒ 有',
  JSON.stringify(normalizeLiveDaily({ days: [] })),
);

/* ───────────────────────── ⑪ 统计页新结构：永远展开 / 没有标题行 / tab 置顶 ───────────────────────── */

const paneWithDaily = statsPaneHtml(htmlWithDaily);
check(
  '⑪-a 统计页**没有**展开/收起按钮（stats-toggle / stats-collapse 都不在 DOM 里）',
  !paneWithDaily.includes('stats-toggle') && !paneWithDaily.includes('stats-collapse'),
  '两个都不出现',
  [paneWithDaily.includes('stats-toggle') ? '有 stats-toggle' : '', paneWithDaily.includes('stats-collapse') ? '有 stats-collapse' : '']
    .filter(Boolean).join(' + ') || '两个都没有',
);
check(
  '⑪-b 统计页**没有**「工具调用次数统计」那个标题（词条也一并删了）',
  !paneWithDaily.includes('工具调用次数统计') && !('statsTitle' in PAGE_COPY),
  '标题不在页面上，词条也删了',
  `页面上：${paneWithDaily.includes('工具调用次数统计') ? '有' : '没有'} / 词条：${'statsTitle' in PAGE_COPY ? '还在' : '已删'}`,
);
const statsBodyTag = (paneWithDaily.match(/<div class="stats-body"[^>]*>/) || [''])[0];
check(
  '⑪-c 统计结果**永远展开**（.stats-body 不带 hidden）',
  statsBodyTag.includes('id="dt-stats-body"') && !/\bhidden\b/.test(statsBodyTag),
  '<div class="stats-body" …>（没有 hidden）',
  statsBodyTag || '（没找到统计结果区）',
);
const tabsAt = htmlWithDaily.indexOf('class="dt-tabs"');
const paneAt = htmlWithDaily.indexOf('id="dt-pane-stats"');
const tabStatsAt = htmlWithDaily.indexOf('id="dt-tab-stats"');
const tabToolsAt = htmlWithDaily.indexOf('id="dt-tab-tools"');
check(
  '⑪-d tab 条渲染在两个面板**之前**（置顶的结构前提），且统计 tab 在工具 tab 前面',
  tabsAt >= 0 && tabsAt < paneAt && tabStatsAt >= 0 && tabStatsAt < tabToolsAt,
  'dt-tabs 在 dt-pane-stats 之前，且 dt-tab-stats 在 dt-tab-tools 之前',
  `tabs@${tabsAt} / pane@${paneAt} / tab-stats@${tabStatsAt} / tab-tools@${tabToolsAt}`,
);

/* ───────────────────────── ⑫ 全量重算进行中：页内浮窗（2026-12-08 task-24） ───────────────────────── */

// ★ 浮窗只在「宿主正在全量重算」时出现；剩余秒数按 (已用时间 ÷ processed) × (total − processed) 推。
//   「现在」被钉死（SCAN_NOW）⇒ 断言不随跑的那一刻变。
const SCAN_NOW = 1700000000000;
const SCAN_RUNNING = { inProgress: true, processed: 2, total: 10, startedAt: SCAN_NOW - 4000 };
/** 扫完那一刻的样子（宿主还在报，但 inProgress 已经是 false）。 */
const SCAN_DONE = { inProgress: false, processed: 10, total: 10, startedAt: SCAN_NOW - 5000 };

/** 渲染一张指定扫描进度的统计页。 */
function renderScanning(scan, now = SCAN_NOW) {
  return renderPage({
    toolUsageStats: DAILY10,
    statsDays: 5,
    statsResult: computeStats(DAILY10, 5),
    statsScan: scan,
    statsScanNow: now,
  });
}

const htmlScanning = renderScanning(SCAN_RUNNING);
const paneScanning = statsPaneHtml(htmlScanning);
check(
  '⑫-a 扫描中点「统计」⇒ 弹**页内浮窗**（.stats-scan-overlay，不是浏览器 alert）',
  paneScanning.includes('class="stats-scan-overlay"') && !paneScanning.includes('alert('),
  '.stats-scan-overlay 出现，且没有 alert(',
  `${paneScanning.includes('class="stats-scan-overlay"') ? '有浮窗' : '没浮窗'} / ${paneScanning.includes('alert(') ? '有 alert(' : '没有 alert('}`,
);
check(
  '⑫-b 浮窗文案含「正在重新生成截至昨天的数据」',
  paneScanning.includes('正在重新生成截至昨天的数据'),
  PAGE_COPY.statsScanRunning,
  paneScanning.includes('正在重新生成截至昨天的数据') ? '在' : '不在',
);
check(
  '⑫-c 浮窗上有「知道了」可以关掉（动作名 stats-scan-dismiss）',
  paneScanning.includes('data-action="stats-scan-dismiss"') && paneScanning.includes(PAGE_COPY.statsScanDismiss),
  `data-action="stats-scan-dismiss" + 「${PAGE_COPY.statsScanDismiss}」`,
  `${paneScanning.includes('data-action="stats-scan-dismiss"') ? '有按钮' : '没按钮'} / ${paneScanning.includes(PAGE_COPY.statsScanDismiss) ? '有文案' : '没文案'}`,
);
const rem16 = statsScanRemaining(SCAN_RUNNING, SCAN_NOW);
check(
  '⑫-d 剩余秒数算得对：(已用 4 秒 ÷ 处理 2 个) × (10 − 2) = 16 秒',
  rem16?.mode === 'seconds' && rem16?.seconds === 16 && paneScanning.includes('还剩约 16 秒'),
  '16 秒（页面文案「还剩约 16 秒」）',
  `${rem16?.mode} / ${rem16?.seconds} / 页面：${paneScanning.includes('还剩约 16 秒') ? '有' : '没有'}`,
);
const remWait = statsScanRemaining({ ...SCAN_RUNNING, processed: 0 }, SCAN_NOW);
const paneWait = statsPaneHtml(renderScanning({ ...SCAN_RUNNING, processed: 0 }));
check(
  '⑫-e processed = 0 ⇒ 显示「请稍等几秒」（**不**给出荒唐的数）',
  remWait?.mode === 'wait' && paneWait.includes('请稍等几秒')
    && !paneWait.includes('Infinity') && !paneWait.includes('NaN'),
  'mode=wait + 页面「请稍等几秒」，且没有 Infinity / NaN',
  `${remWait?.mode} / 页面：${paneWait.includes('请稍等几秒') ? '有' : '没有'} / Infinity:${paneWait.includes('Infinity')} NaN:${paneWait.includes('NaN')}`,
);
const longScan = { ...SCAN_RUNNING, startedAt: SCAN_NOW - (STATS_SCAN_LONG_SECONDS + 1) * 1000 };
const remLong = statsScanRemaining(longScan, SCAN_NOW);
const paneLong = statsPaneHtml(renderScanning(longScan));
check(
  '⑫-f 已经跑了超过 60 秒 ⇒ 显示「还要一会儿」（不再给一个越来越不准的数）',
  remLong?.mode === 'long' && paneLong.includes('还要一会儿') && !paneLong.includes('还剩约'),
  'mode=long + 页面「还要一会儿」，且没有「还剩约 N 秒」',
  `${remLong?.mode} / 页面：${paneLong.includes('还要一会儿') ? '有' : '没有'} / 还剩约：${paneLong.includes('还剩约')}`,
);
const paneDone = statsPaneHtml(renderScanning(SCAN_DONE));
const paneNoScan = statsPaneHtml(renderPage({
  toolUsageStats: DAILY10,
  statsDays: 5,
  statsResult: computeStats(DAILY10, 5),
}));
check(
  '⑫-g 扫描完成（或压根没有 scan）⇒ 浮窗**自动消失**（页面上不再有那一块）',
  !paneDone.includes('stats-scan-overlay') && !paneNoScan.includes('stats-scan-overlay'),
  '两块里都没有 .stats-scan-overlay',
  `扫完：${paneDone.includes('stats-scan-overlay') ? '还有' : '没了'} / 没 scan：${paneNoScan.includes('stats-scan-overlay') ? '还有' : '没了'}`,
);
check(
  '⑫-h 浮窗**不阻塞**页面其它操作（下拉框与「统计」按钮照常可用，也没有遮罩层）',
  !/\bdisabled\b/.test(daysSelectTag(htmlScanning)) && htmlScanning.includes('data-action="stats-run"')
    && !paneScanning.includes('stats-scan-backdrop') && !paneScanning.includes('stats-scan-modal'),
  '下拉框可点 + 「统计」按钮还在 + 没有遮罩层',
  `disabled:${/\bdisabled\b/.test(daysSelectTag(htmlScanning))} / stats-run:${htmlScanning.includes('data-action="stats-run"')} / 遮罩:${paneScanning.includes('stats-scan-backdrop')}`,
);
const outcomeDone = statsScanPollOutcome(SCAN_DONE);
const outcomeNone = statsScanPollOutcome(null);
const outcomeWait = statsScanPollOutcome(SCAN_RUNNING);
check(
  '⑫-i 扫完 ⇒ 页面**自动**重新拉一次统计（轮询判定：done + refresh）',
  outcomeDone?.action === 'done' && outcomeDone?.refresh === true
    && outcomeNone?.action === 'done' && outcomeNone?.refresh === true
    && outcomeWait?.action === 'wait' && outcomeWait?.refresh === false,
  '扫完 / 没有进度 ⇒ done + refresh；在扫 ⇒ wait + 不刷新',
  `${JSON.stringify(outcomeDone)} / ${JSON.stringify(outcomeNone)} / ${JSON.stringify(outcomeWait)}`,
);
check(
  '⑫-j 浮窗上的秒数**每秒**刷新一次（轮询间隔 = 1000 毫秒）',
  STATS_SCAN_POLL_MS === 1000,
  1000,
  STATS_SCAN_POLL_MS,
);
check(
  '⑫-k 英文文案也给了（含 regenerating data up to yesterday）',
  PAGE_COPY_EN.statsScanRunning.includes('regenerating data up to yesterday')
    && PAGE_COPY_EN.statsScanDismiss.length > 0
    && PAGE_COPY_EN.statsScanRemaining.includes('{n}')
    && PAGE_COPY_EN.statsScanWait.length > 0
    && PAGE_COPY_EN.statsScanLong.length > 0,
  '英文那条含 regenerating data up to yesterday，其余四段非空',
  PAGE_COPY_EN.statsScanRunning,
);
const pageSource = fs.readFileSync(new URL('../lib/settings-page.js', import.meta.url), 'utf8');
const pollUsesExported = pageSource.includes('}, STATS_SCAN_POLL_MS);');
check(
  '⑫-l 组件里的轮询用的是导出的 STATS_SCAN_POLL_MS（源码核对：真的每秒一次）',
  pollUsesExported && pageSource.includes('setInterval('),
  'setInterval(…, STATS_SCAN_POLL_MS)',
  `${pollUsesExported ? '命中' : '没命中'} / setInterval:${pageSource.includes('setInterval(')}`,
);

/* ─── ⑫ 扫描进度的那些语义（2026-12-08 task-24，按队长给的 7 条） ─── */

// ★ total = 0 = 增量扫描**没有文件要读**（不是「还没列完」—— 列文件是同步段）。
const NOTHING_SCAN = { inProgress: true, processed: 0, total: 0, startedAt: SCAN_NOW - 1000 };
const remNone = statsScanRemaining(NOTHING_SCAN, SCAN_NOW);
const paneNone = statsPaneHtml(renderScanning(NOTHING_SCAN));
check(
  '⑫-m total = 0（增量扫描没有文件要读）⇒ 显示「没有需要更新的内容」（**绝不** 0/0 的 NaN）',
  remNone?.mode === 'none' && paneNone.includes('没有需要更新的内容')
    && !paneNone.includes('NaN') && !paneNone.includes('还剩约') && !paneNone.includes('请稍等几秒'),
  'mode=none + 页面「没有需要更新的内容」，且没有 NaN / 还剩约 / 请稍等几秒',
  `${remNone?.mode} / 页面：${paneNone.includes('没有需要更新的内容') ? '有' : '没有'} / NaN:${paneNone.includes('NaN')}`,
);

// ★ 上一次扫描抛错 ⇒ processed < total（空闲时这两个数是上一次的快照）。
const BROKEN_SCAN = { inProgress: false, processed: 3, total: 10, startedAt: SCAN_NOW - 5000 };
const remIdle = statsScanRemaining(SCAN_DONE, SCAN_NOW);
check(
  '⑫-n 空闲时**不画进度**（processed/total 是上一次的快照）；上次扫描**中断**要能认出来',
  remIdle === null && statsScanInterrupted(BROKEN_SCAN) === true && statsScanInterrupted(SCAN_DONE) === false,
  '空闲 ⇒ 不返回剩余时间；中断 ⇒ interrupted=true；正常扫完 ⇒ false',
  `空闲剩余:${remIdle} / 中断:${statsScanInterrupted(BROKEN_SCAN)} / 正常:${statsScanInterrupted(SCAN_DONE)}`,
);
check(
  '⑫-o 「数据有没有更新」看**落盘时间戳**（lastRunAt/updatedAt），不是看 processed',
  statsScanPollOutcome(SCAN_DONE, { lastStamp: 'A', stamp: 'B' })?.refresh === true
    && statsScanPollOutcome(SCAN_DONE, { lastStamp: 'A', stamp: 'A' })?.refresh === false
    && toolUsageStatsStamp({ lastRunAt: '2026-12-08T00:00:00.000Z' }) === '2026-12-08T00:00:00.000Z'
    && toolUsageStatsStamp({ updatedAt: 'U' }) === 'U'
    && toolUsageStatsStamp(null) === '',
  '戳变了 ⇒ refresh；没变 ⇒ 不 refresh；stamp 取 lastRunAt / updatedAt',
  JSON.stringify([
    statsScanPollOutcome(SCAN_DONE, { lastStamp: 'A', stamp: 'B' })?.refresh,
    statsScanPollOutcome(SCAN_DONE, { lastStamp: 'A', stamp: 'A' })?.refresh,
    toolUsageStatsStamp({ lastRunAt: '2026-12-08T00:00:00.000Z' }),
  ]),
);
// ★ 2026-12-08（t29，N3）：降级这条**包 try/catch** ——
//   实现抛错时**判红并把错误打出来**，而不是让整个自检脚本崩掉
//   （崩掉的话退出码 1 + 一大段栈，看不出是哪条断言坏了 ⇒ 也没法做变异自测）。
let degradeOk = false;
let degradeDetail = '';
try {
  degradeOk = normalizeLiveScan(undefined) === null
    && normalizeLiveScan(null) === null
    && normalizeLiveScan('坏形状') === null
    && normalizeLiveScan({ inProgress: 'yes' }).inProgress === false
    && normalizeLiveScan({ skipped: true, reason: 'already-running', processed: 0, total: 0 }).inProgress === false
    && !paneNoScan.includes('stats-scan-overlay');
  degradeDetail = JSON.stringify({
    undefined: normalizeLiveScan(undefined),
    字符串: normalizeLiveScan('坏形状'),
    坏inProgress: normalizeLiveScan({ inProgress: 'yes' }),
    被闸拒绝: normalizeLiveScan({ skipped: true, reason: 'already-running', processed: 0, total: 0 }),
  });
} catch (error) {
  degradeOk = false;
  degradeDetail = `实现抛错（判红，不崩脚本）：${String((error && error.stack) || error).replace(/\s+/g, ' ')}`;
}
check(
  '⑫-p 路由没给 scan 字段 / 形状不对 / 是「并发闸拒绝」的形状 ⇒ **不抛错、不弹浮窗**（老宿主降级）',
  degradeOk,
  '四种坏输入都不抛错、都不弹浮窗',
  degradeDetail,
);
check(
  '⑫-q 上次扫描**中断** ⇒ 轮询结果带 interrupted（页面据此说明，不许显示 100%）',
  statsScanPollOutcome(BROKEN_SCAN)?.interrupted === true
    && statsScanPollOutcome(SCAN_DONE)?.interrupted === false,
  '中断 ⇒ interrupted:true；正常扫完 ⇒ false',
  `${statsScanPollOutcome(BROKEN_SCAN)?.interrupted} / ${statsScanPollOutcome(SCAN_DONE)?.interrupted}`,
);

/* ─── ⑫-续 浮窗那三条语义（N1 / N2，源码级核对，2026-12-08 t29） ─── */

/**
 * 从源码里截出「从 startNeedle 起、到 endNeedle 之前」的那一段。
 *
 * ★ 为什么要按锚点截而不是整段搜：这几条要钉的是「**某一个具体 handler / effect** 里
 *   有没有写错」，整段搜会互相盖住（页面里别处也有 setStatsScan / clearInterval）。
 *
 * @param {string} source 源码全文
 * @param {string} startNeedle 起点锚
 * @param {string} endNeedle 终点锚（找不到就截到文末）
 * @returns {string} 截出来的那一段（没找到起点 ⇒ 空串）
 */
function sourceSlice(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  if (start < 0) return '';
  const end = source.indexOf(endNeedle, start + startNeedle.length);
  return source.slice(start, end < 0 ? source.length : end);
}

// N1：「知道了」只隐藏 ⇒ dismiss handler 里**不许**停轮询（setStatsScan(null) 之类）。
//   ★ 锚点带**冒号**（'stats-scan-dismiss':）⇒ 只命中 handler 的**定义**那处；
//   浮窗按钮里那处是 handlers['stats-scan-dismiss']（没有冒号）⇒ 不会被误当成 handler。
const dismissSnippet = sourceSlice(pageSource, "'stats-scan-dismiss':", "\n        toggle:");
check(
  '⑫-r 「知道了」只隐藏、**不停轮询**（dismiss handler 里不许出现 setStatsScan(null) 之类的停轮询写法）',
  dismissSnippet.includes('setStatsScanDismissed(true)') && !/setStatsScan\(/.test(dismissSnippet),
  '只调 setStatsScanDismissed(true)，一个字都不碰 setStatsScan',
  dismissSnippet.trim().replace(/\s+/g, ' ').slice(0, 140),
);

// N1：浮窗的渲染门控**同时**依赖 scanRunning 与 statsScanDismissed。
const gateSnippet = sourceSlice(pageSource, 'statsScan: scanRunning', '\n');
check(
  '⑫-s 浮窗的渲染门控**同时**依赖 scanRunning 与 statsScanDismissed（知道了只是隐藏，扫完照样自动刷新）',
  /scanRunning\s*&&\s*!statsScanDismissed/.test(gateSnippet),
  'scanRunning && !statsScanDismissed ? statsScan : null',
  gateSnippet.trim(),
);

// N2：轮询 effect 的 cleanup 必须 clearInterval(timer) + alive = false（不许漏定时器）。
const pollEffectSnippet = sourceSlice(
  pageSource,
  'const scanRunning = !!(statsScan && statsScan.inProgress);',
  '}, [scanRunning, statsDays]);',
);
const cleanupSnippet = sourceSlice(pollEffectSnippet, 'return () => {', '}');
check(
  '⑫-t 轮询 effect 的 cleanup **必须**同时有 alive = false 与 clearInterval(timer)（定时器不许漏掉）',
  cleanupSnippet.includes('alive = false') && cleanupSnippet.includes('clearInterval(timer)'),
  'alive = false + clearInterval(timer)',
  cleanupSnippet.trim(),
);

// N2：effect 的入口必须被 scanRunning 门控（没在扫就别开定时器）。
const effectEntrySnippet = sourceSlice(pollEffectSnippet, 'React.useEffect(() => {', 'let alive = true;');
check(
  '⑫-u 轮询 effect 的入口**必须**被 scanRunning 门控（没在扫就别开定时器）',
  /if \(!scanRunning\) return undefined;/.test(effectEntrySnippet),
  'if (!scanRunning) return undefined;',
  effectEntrySnippet.trim().replace(/\s+/g, ' '),
);

/* ─── ⑭ 面板底部收尾（2026-12-08 t39：删滚动提示 + 「勾选状态是实时的」贴底） ─── */

const htmlToolsTab = renderPage({ activeTab: 'tools' });
const notesInTools = htmlToolsTab.match(/<p class="summary-note[^"]*">[^<]*<\/p>/g) || [];
const lastNote = notesInTools[notesInTools.length - 1] || '';
check(
  '⑭-a 面板最底下那行滚动提示**删干净了**（中文、英文、.dt-foot 节点、footHint 词条全都不在）',
  !htmlToolsTab.includes('滚轮 / 拖动右侧滚动条可看更多')
    && !htmlToolsTab.includes('Scroll or drag the right-hand scrollbar')
    && !htmlToolsTab.includes('dt-foot')
    && !('footHint' in PAGE_COPY)
    && !('footHint' in PAGE_COPY_EN)
    && !pageSource.includes('.dt-resident .dt-foot'),
  '页面里没有这行提示，词条与 CSS 也删了',
  `中文:${htmlToolsTab.includes('滚轮 / 拖动右侧滚动条可看更多') ? '还在' : '不在'}`
  + ` / 英文:${htmlToolsTab.includes('Scroll or drag the right-hand scrollbar') ? '还在' : '不在'}`
  + ` / dt-foot:${htmlToolsTab.includes('dt-foot') ? '还在' : '不在'}`
  + ` / 词条:${('footHint' in PAGE_COPY) || ('footHint' in PAGE_COPY_EN) ? '还在' : '不在'}`,
);
check(
  '⑭-b 面板里**最后一条** .summary-note 就是「勾选状态是实时的…」那条',
  lastNote.includes('summary-note-live') && lastNote.includes(PAGE_COPY.summaryLiveNote),
  `最后一条 = ${PAGE_COPY.summaryLiveNote}`,
  lastNote || '（一条 .summary-note 都没有）',
);
check(
  '⑭-c 那行是面板的**最后一个元素**（它下面没有任何文字/提示，紧贴面板下边缘）',
  /<\/p><\/div><\/div><\/div>$/.test(htmlToolsTab),
  '页面以「</p></div></div></div>」结尾（说明行 → 面板 → 面板容器 → 页面）',
  htmlToolsTab.slice(-60),
);
const footAt2 = htmlToolsTab.indexOf('class="foot-actions"');
const lastNoteAt = htmlToolsTab.lastIndexOf('class="summary-note summary-note-live"');
check(
  '⑭-d 底部按钮行（全选 / 保存）**仍在**那行说明的上方，点击与禁用逻辑没动',
  footAt2 > 0 && lastNoteAt > footAt2
    && htmlToolsTab.includes('data-action="reset"')
    && htmlToolsTab.includes('data-action="save"'),
  'foot-actions 在前、summary-note-live 在后，两个按钮都还在',
  `foot-actions@${footAt2} / summary-note-live@${lastNoteAt}`,
);
const summaryNoteRule = (pageSource.match(/\.dt-resident \.summary-note \{([^}]*)\}/) || [])[1] || '';
const lastNoteRule = (pageSource.match(/\.dt-resident \.panel > \.summary-note:last-child \{([^}]*)\}/) || [])[1] || '';
check(
  '⑭-e 说明行之间的留白**收紧**了，且最后一行的下外边距是 0（不许靠加高容器假装贴底）',
  /margin:\s*0\.15rem/.test(summaryNoteRule) && /margin-bottom:\s*0/.test(lastNoteRule),
  '行间距 0.15rem + 最后一行 margin-bottom: 0',
  `${summaryNoteRule.trim()} ｜ ${lastNoteRule.trim()}`,
);

/* ─── ⑮ 口径说明收进「常驻覆盖」行右侧的 ⓘ 弹层（2026-12-08 t40） ─── */

const htmlToolsClosed = renderPage({ activeTab: 'tools' });
const htmlToolsOpen = renderPage({
  activeTab: 'tools',
  summaryScopeOpen: true,
  summaryScopePos: { left: 120, top: 340 },
});
const statsResultA = computeStats(DAILY10, 5);
const htmlToolsOpenWithStats = renderPage({
  activeTab: 'tools',
  summaryScopeOpen: true,
  summaryScopePos: { left: 120, top: 340 },
  statsResult: statsResultA,
});
const SCOPE_TEXT_WITH_STATS = PAGE_COPY.summarySourceNote
  .replace('{days}', String(statsResultA.windowDays))
  .replace('{at}', String(statsResultA.generatedAt || '未知'))
  .replace('{removed}', '0');
const SCOPE_TEXT_NO_RUN = PAGE_COPY.summarySourceNoteNoRun.replace('{at}', '未知');

check(
  '⑮-a 口径说明那整行**不在正文里**了（页面默认不显示它）',
  !htmlToolsClosed.includes(SCOPE_TEXT_WITH_STATS)
    && !htmlToolsClosed.includes('用你上次')
    && !htmlToolsClosed.includes('class="summary-note"')
    && !htmlToolsClosed.includes('summary-scope-pop'),
  '正文里既没有那句话，也没有那行 .summary-note',
  `用你上次:${htmlToolsClosed.includes('用你上次') ? '还在' : '不在'}`
  + ` / summary-note:${htmlToolsClosed.includes('class="summary-note"') ? '还在' : '不在'}`
  + ` / 卡片:${htmlToolsClosed.includes('summary-scope-pop') ? '开着（不该）' : '没开（对）'}`,
);
check(
  '⑮-b 「常驻覆盖」那一行最右侧有**圆形信息图标**：真 button、aria-label「口径说明」、可聚焦（Tab 能到）',
  /<button[^>]*class="summary-scope-info"[^>]*aria-label="口径说明"/.test(htmlToolsClosed)
    && htmlToolsClosed.includes('id="dt-summary-scope-info"')
    && /aria-expanded="false"/.test(htmlToolsClosed),
  '<button class="summary-scope-info" … aria-label="口径说明" aria-expanded="false">',
  (htmlToolsClosed.match(/<button[^>]*summary-scope-info[^>]*>/) || ['（没找到那个按钮）'])[0],
);
check(
  '⑮-c 图标是**手型 + 轻微高亮**，不用原生 title 糊弄',
  /\.dt-resident \.summary-scope-info \{[^}]*cursor: pointer/.test(pageSource)
    && /\.dt-resident \.summary-scope-info:hover \{[^}]*background/.test(pageSource)
    && !/summary-scope-info[^>]*title=/.test(htmlToolsClosed),
  'CSS: cursor:pointer + :hover 高亮；标签上没有 title 属性',
  `cursor:${/\.dt-resident \.summary-scope-info \{[^}]*cursor: pointer/.test(pageSource) ? '有' : '无'}`
  + ` / hover:${/\.dt-resident \.summary-scope-info:hover \{[^}]*background/.test(pageSource) ? '有' : '无'}`
  + ` / title 属性:${/summary-scope-info[^>]*title=/.test(htmlToolsClosed) ? '有（不该）' : '没有'}`,
);
check(
  '⑮-d 点开图标 ⇒ 浮出小卡片：白底细边圆角、**position: fixed**（不是 absolute，会被 overflow: clip 裁掉）',
  htmlToolsOpen.includes('class="summary-scope-pop"')
    && htmlToolsOpen.includes('id="dt-summary-scope-pop"')
    && /\.dt-resident \.summary-scope-pop \{[^}]*position: fixed/.test(pageSource)
    && /\.dt-resident \.summary-scope-pop \{[^}]*border: 1px solid var\(--border\)/.test(pageSource)
    && /\.dt-resident \.summary-scope-pop \{[^}]*border-radius/.test(pageSource),
  '卡片是 fixed + 白底 + 细边 + 圆角',
  `fixed:${/\.dt-resident \.summary-scope-pop \{[^}]*position: fixed/.test(pageSource) ? '是' : '否'}`
  + ` / 白底:${/background: var\(--card\)/.test(pageSource) ? '是' : '否'}`,
);
check(
  '⑮-e 卡片标题是「这个百分比怎么算的」，正文**逐字**是原来那整句（含动态数字）',
  htmlToolsOpenWithStats.includes('这个百分比怎么算的')
    && htmlToolsOpenWithStats.includes(SCOPE_TEXT_WITH_STATS)
    && htmlToolsOpenWithStats.includes('summary-scope-pop-title')
    && htmlToolsOpenWithStats.includes('summary-scope-pop-body'),
  SCOPE_TEXT_WITH_STATS,
  htmlToolsOpenWithStats.includes(SCOPE_TEXT_WITH_STATS) ? '逐字在' : '不在',
);
check(
  '⑮-f 从没点过统计（没有快照）时，卡片也有内容（显示「还没点过统计」那一版，不空白不报错）',
  htmlToolsOpen.includes(SCOPE_TEXT_NO_RUN) && htmlToolsOpen.includes('这个百分比怎么算的'),
  SCOPE_TEXT_NO_RUN,
  htmlToolsOpen.includes(SCOPE_TEXT_NO_RUN) ? '在' : '不在',
);
check(
  '⑮-g 三种关闭方式齐全：**点外面**、**Esc**、**再点一次图标**（源码级核对）',
  /summary-scope-toggle/.test(pageSource)                                        // 再点一次图标
    && /addEventListener\('keydown'/.test(pageSource) && /Escape/.test(pageSource)  // Esc
    && /addEventListener\('mousedown'/.test(pageSource)                            // 点外面
    && /setSummaryScopeOpen\(false\)/.test(pageSource),
  'toggle 动作 + keydown(Esc) + mousedown(点外面) 三条路都在',
  `toggle:${/summary-scope-toggle/.test(pageSource) ? '有' : '无'}`
  + ` / Esc:${/Escape/.test(pageSource) ? '有' : '无'}`
  + ` / 点外面:${/addEventListener\('mousedown'/.test(pageSource) ? '有' : '无'}`,
);
check(
  '⑮-h 卡片**不挡页面其它操作**（没有全屏遮罩层）',
  !/class="[^"]*overlay[^"]*"/.test(htmlToolsOpen)
    && !/position: fixed[^}]*inset: 0/.test(pageSource),
  '没有遮罩层（卡片之外没有挡住页面的东西）',
  `遮罩:${/class="[^"]*overlay[^"]*"/.test(htmlToolsOpen) ? '有（不该）' : '没有'}`,
);
check(
  '⑮-i 卡片**不会被面板边缘裁掉**：溢出时向上/向内翻转，且夹在窗口里',
  /anchor\.top - box\.height - gap/.test(pageSource)      // 下面放不下 ⇒ 向上翻
    && /vw - box\.width - gap/.test(pageSource)            // 右边放不下 ⇒ 向内挪
    && /if \(left < gap\) left = gap;/.test(pageSource)     // 夹进窗口
    && /if \(top < gap\) top = gap;/.test(pageSource),
  '向上翻 + 向内挪 + 夹进视口（三个都在）',
  `向上翻:${/anchor\.top - box\.height - gap/.test(pageSource) ? '有' : '无'}`
  + ` / 向内挪:${/vw - box\.width - gap/.test(pageSource) ? '有' : '无'}`,
);
check(
  '⑮-j 键盘可用：图标是**真 button**（Tab 能聚焦、Enter/空格开合），Esc 收起',
  /<button[^>]*type="button"[^>]*summary-scope-info/.test(htmlToolsClosed)
    && !/summary-scope-info[^>]*tabindex="-1"/.test(htmlToolsClosed)
    && /Escape/.test(pageSource),
  '真 button + 没有 tabindex=-1 + Esc 有处理',
  `button:${/<button[^>]*summary-scope-info/.test(htmlToolsClosed) ? '是' : '否'}`
  + ` / tabindex:-1:${/summary-scope-info[^>]*tabindex="-1"/.test(htmlToolsClosed) ? '有（不该）' : '没有'}`,
);

/* ────────── ⑯ 统计只有一个数据源 = 按天表（2026-12-10 t14，源码级钉死） ────────── */

// ★★★ 这一段的判据全是**源码里搜不搜得到**，不是「看起来对不对」：
//   用户拍板的是一句硬话：**统计只有一个数据源**，另外两条（采集快照 / 构建期烘进产物）
//   必须整条路都搜不到，否则下一个人会照着残渣把旧路径接回来。
const clientSource = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const buildSource = fs.readFileSync(new URL('../scripts/build-settings-client.mjs', import.meta.url), 'utf8');

check(
  '⑯-a computeStats 的签名只有一个数据源（按天表）：export function computeStats(daily, days, options = {})',
  pageSource.includes('export function computeStats(daily, days, options = {})')
    && !pageSource.includes('export function computeStats(snapshot, days, daily)'),
  'export function computeStats(daily, days, options = {})',
  (pageSource.match(/export function computeStats\([^)]*\)/) || ['（没找到）'])[0],
);
check(
  '⑯-b 源码里**没有**采集快照那条路的定义（snapshotHasDailyDistribution / snapshotCoverageDays / normalizeLiveSnapshot）',
  !pageSource.includes('export function snapshotHasDailyDistribution')
    && !pageSource.includes('export function snapshotCoverageDays')
    && !pageSource.includes('export function normalizeLiveSnapshot'),
  '三个函数都搜不到',
  ['snapshotHasDailyDistribution', 'snapshotCoverageDays', 'normalizeLiveSnapshot']
    .filter((name) => pageSource.includes(`export function ${name}`)).join(',') || '都搜不到',
);
check(
  '⑯-c 源码里没有 aggregate 兜底分支（不再返回 aggregate:true 那种「这是汇总」的结果）',
  !pageSource.includes('aggregate: true')
    && !pageSource.includes('if (snapshot && typeof snapshot === \'object\' && snapshot.aggregate === true)'),
  '搜不到 aggregate: true / 那条 if',
  pageSource.includes('aggregate: true') ? '还搜得到 aggregate: true' : '搜不到',
);
check(
  '⑯-d 页面侧 fetchLiveStats **不再**读路由的 snapshot 键（body.snapshot 搜不到）',
  !pageSource.includes('normalizeLiveSnapshot(body.snapshot)')
    && !pageSource.includes('snapshot: normalizeLiveSnapshot('),
  '搜不到 body.snapshot',
  pageSource.includes('body.snapshot') ? '还搜得到 body.snapshot' : '搜不到',
);
check(
  '⑯-e 构建期不再把 usage-raw.json 烘成 __DT_SNAPSHOT__（构建脚本与产物里都没有那个常量定义）',
  !buildSource.includes('const __DT_SNAPSHOT__')
    && !clientSource.includes('const __DT_SNAPSHOT__')
    && !buildSource.includes('createClientModule({ snapshot: __DT_SNAPSHOT__'),
  '构建脚本与 lib/client.js 都没有 const __DT_SNAPSHOT__',
  `build:${buildSource.includes('const __DT_SNAPSHOT__')} / client:${clientSource.includes('const __DT_SNAPSHOT__')}`,
);
check(
  '⑯-f 产物里装载设置页只传判定表（没有 snapshot 这个数据源）',
  buildSource.includes('createClientModule({ verdicts: __DT_VERDICTS__ })')
    && clientSource.includes('createClientModule({ verdicts: __DT_VERDICTS__ })')
    && !clientSource.includes('createClientModule({ snapshot:'),
  'createClientModule({ verdicts: __DT_VERDICTS__ })',
  (clientSource.match(/createClientModule\(\{[^}]*\}\)/) || ['（没找到）'])[0],
);
check(
  '⑯-g 工具列表的调用次数也来自按天表（页面里喂给 buildRows 的是 mergedFromDaily）',
  pageSource.includes('mergedFromDaily(liveDaily)')
    && pageSource.includes('export function mergedFromDaily(daily)'),
  'mergedFromDaily(liveDaily) 在挂载那一段里',
  pageSource.includes('mergedFromDaily(liveDaily)') ? '在' : '不在',
);
const statsRunSnippet = sourceSlice(pageSource, "'stats-run': () => {", "'stats-scan-dismiss':");
check(
  '⑯-h 点「统计」**只读按天表算数、不触发扫描**（handler 里没有扫描路由 / 没有 POST）',
  statsRunSnippet.includes('computeStats(daily, statsDays)')
    && !statsRunSnippet.includes('method: \'POST\'')
    && !/['"`][^'"`]*\/scan/.test(pageSource),
  'computeStats(daily, statsDays) + 没有 POST + 全页没有 /scan 路由',
  `computeStats:${statsRunSnippet.includes('computeStats(daily, statsDays)')}`
    + ` / POST:${statsRunSnippet.includes("method: 'POST'")} / scan 路由:${/['"`][^'"`]*\/scan/.test(pageSource)}`,
);

/* ───────────────── ⑬ 变异自测：把实现改坏，N1 / N2 / N3 必须变红 ───────────────── */

console.log('\n⑬ 变异自测（这几条要真的咬得住，不许是「怎么改都绿」）');
if (process.env.STATS_DAILY_UI_SKIP_MUTANTS === '1') {
  console.log('     （这是变异副本里跑的，跳过本段，避免递归）');
} else {
  const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptsDir, '..');
  const mutantRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stats-ui-mutants-'));
  const mutantLib = path.join(mutantRoot, 'lib');
  const mutantScripts = path.join(mutantRoot, 'scripts');
  // ★ 整个 lib / scripts 都拷过去（副本里的脚本还要 import lib/index.js、读 usage-raw.json）。
  fs.cpSync(path.join(repoRoot, 'lib'), mutantLib, { recursive: true });
  fs.cpSync(path.join(repoRoot, 'scripts'), mutantScripts, { recursive: true });
  // ★★ 2026-12-09（t2）：settings-page.js 现在从 ../locale/*.json 读词条
  //   （真身是 locale/zh.json + locale/en.json）⇒ 副本必须带上 locale/，
  //   否则副本一 import 就失败 ⇒ 下面每一条变异都报「没找到该行」（假红/白测）。
  fs.cpSync(path.join(repoRoot, 'locale'), path.join(mutantRoot, 'locale'), { recursive: true });
  const implPath = path.join(mutantLib, 'settings-page.js');
  const copyPath = path.join(mutantScripts, 'verify-stats-daily-ui.mjs');
  const realImpl = path.join(repoRoot, 'lib', 'settings-page.js');

  /**
   * 在**副本**上把实现改坏、跑副本的断言 ⇒ 仓里的实现一个字节都不动。
   *
   * @param {string} label 断言名
   * @param {string} needle 要改掉的原文
   * @param {string} replacement 改成什么
   * @param {string} expectLabel 变异后必须变红的那条断言
   * @returns {string} 副本的完整输出（用来判「脚本有没有崩」）
   */
  const runMutant = (label, needle, replacement, expectLabel) => {
    const impl = fs.readFileSync(implPath, 'utf8');
    const mutated = impl.replace(needle, replacement);
    if (mutated === impl) {
      check(
        label,
        false,
        `变异后「${expectLabel}…」必须变红`,
        '没找到变异点（实现的形状变了 ⇒ 请同步更新这条变异自测）',
      );
      return '';
    }
    fs.writeFileSync(implPath, mutated);
    const res = spawnSync(process.execPath, [copyPath], {
              windowsHide: true,encoding: 'utf8',
      env: { ...process.env, STATS_DAILY_UI_SKIP_MUTANTS: '1' },
      timeout: 180000,
    });
    const out = `${res.stdout || ''}\n${res.stderr || ''}`;
    const hit = out.split('\n').find((line) => line.includes(expectLabel)) || '';
    const red = hit.includes('[FAIL]');
    check(
      label,
      red,
      `变异后「${expectLabel}…」必须变红`,
      red ? '该断言已变红（咬住了）' : `该断言仍是绿的（没咬住）：${hit || '（没找到该行）'}`,
    );
    fs.copyFileSync(realImpl, implPath);   // 还原副本，下一个变异重新改
    return out;
  };

  runMutant(
    '⑬-a 「知道了」里加 setStatsScan(null)（顺手停了轮询）⇒ N1 必须变红',
    "'stats-scan-dismiss': () => setStatsScanDismissed(true),",
    "'stats-scan-dismiss': () => { setStatsScanDismissed(true); setStatsScan(null); },",
    '⑫-r 「知道了」只隐藏',
  );
  runMutant(
    '⑬-b 删掉 cleanup 里的 clearInterval（定时器泄漏）⇒ N2 必须变红',
    'return () => { alive = false; clearInterval(timer); };',
    'return () => { alive = false; };',
    '⑫-t 轮询 effect 的 cleanup',
  );
  const outC = runMutant(
    '⑬-c 让降级路径抛错 ⇒ N3 必须**判红**（而不是把整个脚本搞崩）',
    '  const processed = Number(value.processed);',
    "  throw new Error('变异：降级路径故意抛错');\n  const processed = Number(value.processed);",
    '⑫-p 路由没给 scan 字段',
  );
  check(
    '⑬-d 降级路径抛错时**脚本没有崩**：后面的断言（⑫-q）照样跑完 ⇒ 只是判红，不是退出',
    outC.includes('[过] ⑫-q'),
    '⑫-q 仍然 [过]（脚本没崩）',
    outC.includes('[过] ⑫-q') ? '⑫-q [过]' : '没跑到 ⑫-q（脚本崩了）',
  );
  runMutant(
    '⑬-e 把小卡片改成 position: absolute（会被面板裁掉）⇒ ⑮-d 必须变红',
    'position: fixed; z-index: 60;',
    'position: absolute; z-index: 60;',
    '⑮-d 点开图标 ⇒ 浮出小卡片',
  );
  runMutant(
    '⑬-f 删掉 Esc 的处理 ⇒ ⑮-g 必须变红（三种关闭方式少了一种）',
    "if (event && event.key === 'Escape') setSummaryScopeOpen(false);",
    '// 变异：Esc 不再收起',
    '⑮-g 三种关闭方式齐全',
  );
  fs.rmSync(mutantRoot, { recursive: true, force: true });
}

finish('按天统计（设置页）自检');
