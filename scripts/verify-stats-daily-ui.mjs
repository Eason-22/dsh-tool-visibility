#!/usr/bin/env node
/**
 * scripts/verify-stats-daily-ui.mjs —— 设置页的「按天统计」（task-37）。
 *
 * 这条验证证明什么（任务单 task-37 的六条，一条不少）：
 *   ① 有按天明细（daily）时，天数下拉框**不带** disabled（恢复可用）；
 *   ② 选 3 天时排行合计 == **最近 3 天**之和（构造可控数据，断言具体数字）；
 *   ③ 选 10 天时合计 == **全部 10 天**之和；
 *   ④ **今天**没数据时显示「今天还没有统计结果」，且总量**不含**昨天冒充；
 *   ⑤ 选的天数超过已有天数时显示「实际只有 N 天的数据」；
 *   ⑥ 没有 daily 时**退回旧行为**（下拉框停用 + 原有说明文字还在）。
 *
 * 外加五条：
 *   ⑦ 路由接线：`/dsh-tool-visibility/stats` 的 GET 把 daily 一起返回，
 *      `?days=N` **夹在 1~10**、缺省 5；读不到统计文件时不抛错；
 *      原有 snapshot / stats 两个字段一个字不变；
 *   ⑧ 三句文案**中英两套**都齐（中文逐字，英文非空）；
 *   ⑨ 页面一次把 **10 天**都要过来 ⇒ 改天数**就地重算**（不必再请求服务端）；
 *   ⑩ 「今天」按**本机本地日期**算，不是「数据里最新那天」。
 *
 * ★ 为什么用**假数据集**、不读真机数据：
 *   真机数据每次都在变 ⇒ 自检会时红时绿，变成噪声。
 *   这里的假数据集**答案写死在断言里**：谁把判定逻辑改坏了，这里立刻红。
 *
 * ★ 为什么日期是「相对今天」算出来的：
 *   「今天往前数 N 天」这条规则本身就是**相对今天**的 ⇒ 夹具必须跟着今天走，
 *   否则跨零点跑就会假红。**账的数字是写死的**（与日期无关）。
 *
 * 安全约束：只读真机数据；夹具只写**临时目录**（跑完删），不碰宿主、不碰真机文件。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PAGE_COPY,
  PAGE_COPY_EN,
  buildRows,
  buildViewModel,
  computeDailyStats,
  computeStats,
  dailyWindow,
  fetchLiveStats,
  localTodayKey,
  normalizeLiveDaily,
  renderToHtml,
  shiftLocalDateKey,
} from '../lib/settings-page.js';
import { createStatsRouteHandler } from '../lib/index.js';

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

/** 今天（本机本地日期）。 */
const TODAY = localTodayKey();

/**
 * 造一份按天明细（**从早到晚**，最后一条就是今天）。
 *
 * ★ 第 k 天（k 从 0 起，最老的那天）的账是**写死**的：
 *   tool_a = 10*(k+1)、tool_b = (k+1) ⇒ 那天的 calls = 11*(k+1)、sessions = k+1。
 *   （每天的 tools 合计 == 每天的 calls —— 与后端那份存储一个口径。）
 *
 * @param {number} count 有几天
 * @param {{omitToday?: boolean}} [options] omitToday = **今天那条根本不在**
 *   （数据里最新那天是**昨天** —— 凌晨还没补扫时就是这个形状）
 */
function makeDaily(count, options = {}) {
  const days = [];
  for (let k = 0; k < count; k += 1) {
    const date = shiftLocalDateKey(TODAY, -(count - 1 - k));
    const isToday = k === count - 1;
    if (options.omitToday === true && isToday) continue;   // 今天没有那条记录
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

/** 10 天那份（② 与 ③ 都用它）。 */
const DAILY10 = makeDaily(10);

/** 今天没数据那份（④ 用它）：4 天的位置，**今天那条不在**（数据里最新那天是昨天）。 */
const DAILY_NO_TODAY = makeDaily(4, { omitToday: true });

/** 只有 3 天数据那份（⑤ 用它）：今天**有**数据。 */
const DAILY3 = makeDaily(3);

/* ───────────────────────── 渲染整页的小工具 ───────────────────────── */

const INVENTORY = ['pkg-alpha'];
const VERDICTS = { 'pkg-alpha': 'owner' };

/**
 * 渲染整页（假数据 + 指定的统计面板状态）。
 * @param {object} [state] 页面状态（statsDaily / statsDays / statsAggregate …）
 */
function renderPage(state = {}) {
  const rows = buildRows({ merged: {} }, INVENTORY, { ...VERDICTS });
  return renderToHtml(buildViewModel({
    rows,
    selection: { hiddenTools: [] },
    restrictableNames: ['alpha_one'],
    statsExpanded: true,
    activeTab: 'stats',
    ...state,
  }));
}

/** 那个天数下拉框的标签（整段 HTML）。 */
function daysSelectTag(html) {
  const m = html.match(/<select[^>]*id="dt-stats-days"[^>]*>/);
  return m ? m[0] : '';
}

/* ───────────────────────── ① 有 daily 时下拉框恢复可用 ───────────────────────── */

const htmlWithDaily = renderPage({
  statsDaily: DAILY10,
  statsDays: 5,
  statsAggregate: true,          // 磁盘上那份**仍然是**汇总（有 daily 时不该再停用）
  statsAggregateDays: 7,
  statsResult: computeStats(null, 5, DAILY10),
});
const selectWithDaily = daysSelectTag(htmlWithDaily);
check(
  '①-a 有按天明细时，天数下拉框**不带** disabled（恢复可用）',
  selectWithDaily.includes('id="dt-stats-days"') && !/\bdisabled\b/.test(selectWithDaily),
  '<select id="dt-stats-days" …>（没有 disabled）',
  selectWithDaily || '（没找到那个下拉框）',
);
check(
  '①-b 有按天明细时，页面写出了「数据每天更新一次…」那句说明',
  htmlWithDaily.includes(PAGE_COPY.statsDailyNote),
  PAGE_COPY.statsDailyNote,
  htmlWithDaily.includes(PAGE_COPY.statsDailyNote) ? '在' : '不在',
);

/* ───────────────────────── ② 选 3 天 = 最近 3 天之和 ───────────────────────── */

// 10 天那份里，最后 3 天是 k=7 / 8 / 9 ⇒ calls = 88 + 99 + 110 = 297
const stat3 = computeStats(null, 3, DAILY10);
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
const stat10 = computeStats(null, 10, DAILY10);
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

/* ───────────────────────── ④ 今天没数据：不许拿昨天冒充 ───────────────────────── */

// DAILY_NO_TODAY：today-3 = 11、today-2 = 22、today-1 = 33、今天 = 0
// 正确口径（今天往前数 3 天）⇒ 22 + 33 + 0 = 55
// 「拿数据里最新那天（today-1）当今天」⇒ 11 + 22 + 33 = 66 ⇒ 会被这条抓住
const statNoToday = computeStats(null, 3, DAILY_NO_TODAY);
check(
  '④-a 今天没数据时，次调用合计 == 今天往前 3 天的真实账（22 + 33 + 0 = 55）',
  statNoToday.calls === 55,
  55,
  statNoToday.calls,
);
check(
  '④-b 今天没数据时，**不含**昨天的数字冒充今天（不是 66 / 88）',
  statNoToday.calls !== 66 && statNoToday.calls !== 88,
  '不是 66 / 88',
  statNoToday.calls,
);
check(
  '④-c 今天没数据时，结果标了「今天没有统计」',
  statNoToday.dailyTodayMissing === true,
  true,
  statNoToday.dailyTodayMissing,
);
const htmlNoToday = renderPage({
  statsDaily: DAILY_NO_TODAY,
  statsDays: 3,
  statsResult: statNoToday,
});
check(
  '④-d 页面上写着「今天还没有统计结果（凌晨 1 点会自动补一次）。」',
  htmlNoToday.includes(PAGE_COPY.statsDailyTodayMissing),
  PAGE_COPY.statsDailyTodayMissing,
  htmlNoToday.includes(PAGE_COPY.statsDailyTodayMissing) ? '在' : '不在',
);
check(
  '④-e 今天没数据时，**不**写「实际只有 N 天」（那句话说的是另一种情况）',
  !htmlNoToday.includes('实际只有'),
  '不出现「实际只有」',
  htmlNoToday.includes('实际只有') ? '出现了' : '没出现',
);

/* ───────────────────────── ⑤ 选的天数超过已有天数 ───────────────────────── */

// DAILY3 只有 3 天数据（今天有）⇒ 选 10 天 ⇒ 「实际只有 3 天的数据」
const statPartial = computeStats(null, 10, DAILY3);
check(
  '⑤-a 选 10 天但只有 3 天数据时，结果标了「实际只有 3 天」',
  statPartial.dailyAvailableDays === 3,
  3,
  statPartial.dailyAvailableDays,
);
const htmlPartial = renderPage({
  statsDaily: DAILY3,
  statsDays: 10,
  statsResult: statPartial,
});
check(
  '⑤-b 页面上写着「实际只有 3 天的数据，先按 3 天显示。」',
  htmlPartial.includes(PAGE_COPY.statsDailyPartialNote.replace('{n}', '3')),
  PAGE_COPY.statsDailyPartialNote.replace('{n}', '3'),
  htmlPartial.includes(PAGE_COPY.statsDailyPartialNote.replace('{n}', '3')) ? '在' : '不在',
);
check(
  '⑤-c 有 10 天数据时**不**写「实际只有 N 天」',
  !renderPage({ statsDaily: DAILY10, statsDays: 10, statsResult: stat10 }).includes('实际只有'),
  '不出现「实际只有」',
  '没出现',
);

/* ───────────────────────── ⑥ 没有 daily ⇒ 退回旧行为 ───────────────────────── */

const htmlNoDaily = renderPage({
  statsAggregate: true,
  statsAggregateDays: 7,
});
const selectNoDaily = daysSelectTag(htmlNoDaily);
check(
  '⑥-a 没有按天明细时，天数下拉框**停用**（带 disabled）',
  /\bdisabled\b/.test(selectNoDaily),
  '<select … disabled>',
  selectNoDaily || '（没找到那个下拉框）',
);
check(
  '⑥-b 没有按天明细时，原有的说明文字还在（按天筛选对它不生效）',
  htmlNoDaily.includes(PAGE_COPY.statsAggregateNote.replace('{days}', '7')),
  PAGE_COPY.statsAggregateNote.replace('{days}', '7'),
  htmlNoDaily.includes(PAGE_COPY.statsAggregateNote.replace('{days}', '7')) ? '在' : '不在',
);
check(
  '⑥-c 没有按天明细时，**不**写那三句按天说明',
  !htmlNoDaily.includes(PAGE_COPY.statsDailyNote)
    && !htmlNoDaily.includes(PAGE_COPY.statsDailyTodayMissing)
    && !htmlNoDaily.includes('实际只有'),
  '一句都不出现',
  '出现了',
);
check(
  '⑥-d 没有按天明细时，computeStats 走老路（汇总快照 ⇒ aggregate:true）',
  computeStats({ aggregate: true, windowDays: 7, merged: { alpha_one: 3 }, generatedAt: 'x' }, 5, null)?.aggregate === true,
  'aggregate:true',
  String(computeStats({ aggregate: true, windowDays: 7, merged: { alpha_one: 3 }, generatedAt: 'x' }, 5, null)?.aggregate),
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
const tmpDir = makeTempDir('route');
const storeDays = {};
for (let k = 0; k < 10; k += 1) {
  storeDays[shiftLocalDateKey(TODAY, -(9 - k))] = {
    sessions: k + 1,
    tools: { tool_a: 10 * (k + 1), tool_b: k + 1 },
  };
}
fs.writeFileSync(
  path.join(tmpDir, 'stats-daily.json'),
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
  '⑦-f 原有字段一个字不变（snapshot / stats 还在）',
  'snapshot' in (got3.body || {}) && 'stats' in (got3.body || {}),
  'snapshot + stats 都在',
  Object.keys(got3.body || {}).join(','),
);
// 读不到统计文件 ⇒ 空结构，**不抛错**。
//   ★ 「空结构」的准确含义：窗口那几天**全是 0**（不是没有 days 数组，
//     也不是编出来的数）—— 后端 summarizeStore 永远给满窗口的天数，缺的那天填 0。
const emptyDir = makeTempDir('empty');
const gotEmpty = await callGet(createStatsRouteHandler({ dataDir: emptyDir, log: makeLogger() }), '/dsh-tool-visibility/stats?days=5');
const emptyDays = gotEmpty.body?.daily?.days || [];
check(
  '⑦-g 读不到统计文件时**不抛错**，daily 是**空结构**（全是 0，不编数字）',
  gotEmpty.status === 200 && gotEmpty.body?.ok === true
    && Array.isArray(emptyDays)
    && emptyDays.length === 5
    && emptyDays.every((d) => d.calls === 0 && d.sessions === 0 && Object.keys(d.tools || {}).length === 0)
    && gotEmpty.body?.daily?.calls === 0
    && 'snapshot' in (gotEmpty.body || {}),
  '200 + 每天都是 0 + snapshot 还在',
  `${gotEmpty.status} + ${emptyDays.length} 天 + calls=${gotEmpty.body?.daily?.calls}`,
);
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.rmSync(emptyDir, { recursive: true, force: true });

/* ───────────────────────── ⑧ 三句文案：中英两套 ───────────────────────── */

check(
  '⑧-a 中文三句逐字都在（数据说明 / 今天没结果 / 实际只有 N 天）',
  PAGE_COPY.statsDailyNote === '数据每天更新一次：过 0 点后自动统计，共保存最近 10 天。你选几天，就显示从今天往前数几天。'
    && PAGE_COPY.statsDailyTodayMissing === '今天还没有统计结果（凌晨 1 点会自动补一次）。'
    && PAGE_COPY.statsDailyPartialNote === '实际只有 {n} 天的数据，先按 {n} 天显示。',
  '三句逐字一致',
  JSON.stringify([PAGE_COPY.statsDailyNote, PAGE_COPY.statsDailyTodayMissing, PAGE_COPY.statsDailyPartialNote]),
);
check(
  '⑧-b 英文三句都在且非空',
  typeof PAGE_COPY_EN.statsDailyNote === 'string' && PAGE_COPY_EN.statsDailyNote.length > 0
    && typeof PAGE_COPY_EN.statsDailyTodayMissing === 'string' && PAGE_COPY_EN.statsDailyTodayMissing.length > 0
    && typeof PAGE_COPY_EN.statsDailyPartialNote === 'string' && PAGE_COPY_EN.statsDailyPartialNote.length > 0,
  '三句非空',
  JSON.stringify([PAGE_COPY_EN.statsDailyNote, PAGE_COPY_EN.statsDailyTodayMissing, PAGE_COPY_EN.statsDailyPartialNote]),
);
check(
  '⑧-c 英文那句也带 {n} 占位（不然「实际只有 N 天」填不上）',
  PAGE_COPY_EN.statsDailyPartialNote.includes('{n}'),
  '含 {n}',
  PAGE_COPY_EN.statsDailyPartialNote,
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
    && computeStats(null, 3, fetched.daily).calls === 297
    && computeStats(null, 10, fetched.daily).calls === 605,
  '3 天 = 297 / 10 天 = 605',
  `${computeStats(null, 3, fetched.daily).calls} / ${computeStats(null, 10, fetched.daily).calls}`,
);

/* ───────────────────────── ⑩ 「今天」按本地日期算，不是数据里最新那天 ───────────────────────── */

const win = dailyWindow(DAILY_NO_TODAY, 3);
check(
  '⑩-a 窗口的右端是**本机今天**（不是数据里最新那天）',
  win.todayKey === TODAY && win.days[win.days.length - 1].date === TODAY,
  TODAY,
  `${win.todayKey} / 末位 ${win.days[win.days.length - 1].date}`,
);
check(
  '⑩-b 窗口里今天那条是 0 次（数据里最新那天是昨天，它没被当成今天）',
  win.days[win.days.length - 1].calls === 0 && win.todayMissing === true,
  '0 次 + todayMissing',
  `${win.days[win.days.length - 1].calls} 次 + ${win.todayMissing}`,
);
check(
  '⑩-c computeDailyStats 与 computeStats 走 daily 时**结果一致**（同一份实现）',
  computeDailyStats(DAILY10, 3).calls === computeStats(null, 3, DAILY10).calls
    && computeDailyStats(DAILY10, 3).top[0].name === computeStats(null, 3, DAILY10).top[0].name,
  '两处一致',
  `${computeDailyStats(DAILY10, 3).calls} / ${computeStats(null, 3, DAILY10).calls}`,
);
check(
  '⑩-d 规整坏数据时**不喂给页面**（没有一天 ⇒ null ⇒ 退回老行为）',
  normalizeLiveDaily({ days: [] }) === null
    && normalizeLiveDaily(null) === null
    && normalizeLiveDaily({ days: [{ date: '', calls: 1 }] }) === null
    && normalizeLiveDaily({ days: [{ date: TODAY, calls: 5, tools: { tool_a: 5 } }] })?.days.length === 1,
  '坏的 ⇒ null，好的 ⇒ 有',
  JSON.stringify(normalizeLiveDaily({ days: [] })),
);

finish('按天统计（设置页）自检');
