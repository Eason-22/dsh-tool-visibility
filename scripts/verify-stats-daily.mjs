#!/usr/bin/env node
/**
 * scripts/verify-stats-daily.mjs —— 「按天统计」（task-36）的自检。
 *
 * 这条验证证明什么（任务单逐条列的，一条不少）：
 *   ① 首次扫描产出**按天结构**，`days` 里每条的 `tools` 合计等于该条 `calls`；
 *   ② **只保留 10 天**：塞 11 天后第 11 天被裁掉；
 *   ③ **书签生效**：同一个会话连扫两次，第二次的新增计数为 0（不重复计数）；
 *   ④ **增量正确**：会话追加新事件后，只增记增量部分
 *      （「昨天 100 次 + 更晚的 50 次」⇒ 昨天 150；**今天**的事件不记、也不推进书签，
 *        第二天补记得回来）；
 *   ⑤ **按本地时区分桶**：构造跨 0 点的两个事件，落在两个不同日期；
 *   ⑥ `getRecentDays(5)` 只返回**最近 5 天**且合计正确；
 *   ⑦ 坏 JSON / 文件不存在 ⇒ **从空开始**，不抛错；
 *   ⑧ **并发保护**：同时调两次扫描，第二次被拒（不许两次同时写盘）。
 *
 * 外加五条守底线的：
 *   ⑨ 分桶用**本地日期**不是 UTC（跨日界那一小时差一天）；
 *   ⑩ 坏帧（解压成功但某一行不是合法 JSON）跳过，不影响其它事件；
 *   ⑪ 定时器：过 0 点 **+60 秒**跑一次；启动补跑 **60 秒**（当天刷过就不排）；
 *   ⑫ 会话存档**全程只读**（扫描前后文件的大小 / mtime 一模一样）；
 *   ⑬ 书签体积可报（条数 + 字节数），且窗口外的会话书签会被裁掉。
 *
 * ★ 所有落盘测试都在**临时目录**里做，跑完即删；
 *   ★ 性能实测（`--perf`）**只读**真机会话目录：它用**硬链接**在临时目录里造一份
 *     镜像（内容一模一样、文件数一模一样），要追加事件的那几份改成**独立副本**再改 ——
 *     真机那份一个字都不碰。
 *
 * ── 按天窗口的口径 ──────────────────────────────────────────────────────
 *   ★ **不含当天**：今天还没过完，这一天的数据永远是不完整的 ⇒ 窗口 = 「从昨天往前数 N 天」，
 *     最后一天永远是**昨天**。所以夹具里落在**今天**的事件一律**不该**被记进 `days`，
 *     也**不该**推进书签（不然第二天就补记不回来了）。
 *
 * 用法：
 *   node scripts/verify-stats-daily.mjs            # 只跑断言
 *   node scripts/verify-stats-daily.mjs --perf     # 追加性能实测（只读真机目录）
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_WINDOW_DAYS,
  MAX_WINDOW_DAYS,
  STATS_DAILY_FILE,
  clampWindow,
  createStatsDailyScheduler,
  defaultDshHome,
  getRecentDays,
  getScanProgress,
  listSessionFiles,
  loadStore,
  localDateKey,
  localDayStartMs,
  msUntilNextLocalMidnight,
  pruneStore,
  recentDateKeys,
  scanDailyStats,
  shiftDateKey,
  shouldScan,
  summarizeStore,
} from '../lib/stats-daily.js';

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

/**
 * 本脚本自己的源码 —— 用来断言「不许靠改会话文件的 mtime 让测试通过」
 * （那句话本身不能直接写出那个函数名，否则会自命中 ⇒ 拼起来查）。
 */
const SELF_SOURCE = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');

/* ───────────────────────── 小工具 ───────────────────────── */

function makeTempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-stats-daily-${tag}-`));
}

function makeLogger() {
  const warnings = [];
  return {
    warnings,
    warn: (message) => { warnings.push(String(message)); },
    info: () => {},
    debug: () => {},
  };
}

/** 一条 `tool/call` 事件（形状与真机一致：type + time + data.name）。 */
function toolCall(time, name) {
  return JSON.stringify({ type: 'tool/call', seq: 1, time, data: { name } });
}

/** 一条**不是**工具调用的事件（用来把文件 mtime 顶上去，不该被计数）。 */
function otherEvent(time) {
  return JSON.stringify({ type: 'user/message', seq: 1, time, data: { text: 'hi' } });
}

/** 造一个会话存档（zstd 压缩的 JSONL）。 */
function writeSession(home, project, session, lines) {
  const dir = path.join(home, 'sessions', project, session);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  const text = lines.length ? `${lines.join('\n')}\n` : '';
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(text, 'utf8')));
  return file;
}

/** 往一个会话存档**追加**内容（模拟宿主继续写这个会话）。 */
function appendSession(file, lines) {
  const text = zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8');
  const next = text + lines.map((line) => `${line}\n`).join('');
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(next, 'utf8')));
}

/** 递归列一个目录（路径 + 大小 + mtime），用来证明「全程只读」。 */
function snapshotTree(root) {
  const out = [];
  const walk = (dir, prefix) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { walk(full, rel); continue; }
      let st = null;
      try { st = fs.statSync(full); } catch { continue; }
      out.push(`${rel}|${st.size}|${st.mtimeMs}`);
    }
  };
  walk(root, '');
  return out.sort().join('\n');
}

const NOW = Date.now();
const TODAY_START = localDayStartMs(NOW);
const YESTERDAY_START = localDayStartMs(NOW, 1);
const TODAY = localDateKey(TODAY_START);
// ★ 「昨天」要用**昨天的本地零点**取，不能用 NOW-1（那只是「1 毫秒前」，还在今天）。
const YESTERDAY = localDateKey(YESTERDAY_START);
const DAY2_START = localDayStartMs(NOW, 2);
const DAY2 = localDateKey(DAY2_START);
// ★ 夹具里的事件时间一律放在**过去**（真机上的事件一定发生在写入时）。
//   取「今天零点」与「一分钟前」里较晚的那个 ⇒ 一定是今天、且一定是过去。
const TODAY_BASE = Math.max(TODAY_START, NOW - 60_000);
const YESTERDAY_BASE = YESTERDAY_START + 3600_000;   // 昨天 01:00（必定在过去）
const DAY2_BASE = DAY2_START + 3600_000;              // 前天 01:00（必定在过去）

/* ───────────────── ① 首次扫描产出按天结构 ───────────────── */

console.log('\n① 首次扫描产出按天结构');
{
  const home = makeTempDir('first');
  const dataDir = makeTempDir('first-data');
  const log = makeLogger();
  // 一个会话：昨天 10 次 ops_bash、前天 1 次 ops_grep、**今天 3 次**（今天不该被记）。
  const lines = [];
  for (let i = 0; i < 10; i += 1) lines.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  lines.push(toolCall(DAY2_BASE, 'ops_grep'));
  for (let i = 0; i < 3; i += 1) lines.push(toolCall(TODAY_BASE + i * 1000, 'ops_bash'));
  writeSession(home, 'proj', 'sess-a', lines);

  const result = await scanDailyStats({ dataDir, dshHome: home, log });
  const store = loadStore(dataDir, log);

  check(
    '①-a 首次扫描把**窗口内**的 11 次调用都记下来了（今天的 3 次不算）',
    result.callsCounted === 11,
    11,
    result.callsCounted,
  );
  check(
    '①-b 按天分桶：昨天 10 次、前天 1 次',
    store.days[YESTERDAY]?.calls === 10 && store.days[DAY2]?.calls === 1,
    `昨天 10 / 前天 1`,
    `昨天 ${store.days[YESTERDAY]?.calls} / 前天 ${store.days[DAY2]?.calls}`,
  );
  check(
    '①-b2 **当天**的事件**没有**写进 days（窗口不含今天）',
    store.days[TODAY] === undefined,
    '没有今天这一条',
    `今天 ${store.days[TODAY] ? JSON.stringify(store.days[TODAY]) : '（不存在）'}`,
  );
  const bad = Object.entries(store.days)
    .filter(([, day]) => Object.values(day.tools).reduce((a, b) => a + b, 0) !== day.calls)
    .map(([date]) => date);
  check(
    '①-c 每一天的 `tools` 合计 **等于**该条的 `calls`',
    bad.length === 0,
    '每一天都相等',
    bad.length ? `不相等的日子：${bad.join(',')}` : '都相等',
  );
  check(
    '①-d 工具名分桶正确（昨天只有 ops_bash、前天只有 ops_grep）',
    store.days[YESTERDAY]?.tools?.ops_bash === 10 && store.days[DAY2]?.tools?.ops_grep === 1
      && Object.keys(store.days[YESTERDAY]?.tools || {}).length === 1,
    '昨天 {ops_bash:10} / 前天 {ops_grep:1}',
    `昨天 ${JSON.stringify(store.days[YESTERDAY]?.tools)} / 前天 ${JSON.stringify(store.days[DAY2]?.tools)}`,
  );
  check(
    '①-e 每个会话的「会话数」按天各记 1（不重复计）',
    store.days[YESTERDAY]?.sessions === 1 && store.days[DAY2]?.sessions === 1,
    '昨天 1 / 前天 1',
    `昨天 ${store.days[YESTERDAY]?.sessions} / 前天 ${store.days[DAY2]?.sessions}`,
  );
  check(
    '①-f 书签写进去了（会话键 → 上次读到的事件时间；**今天**的事件不推进书签）',
    Object.keys(store.bookmarks).length === 1
      && typeof store.bookmarks['proj/sess-a'] === 'number'
      && store.bookmarks['proj/sess-a'] === YESTERDAY_BASE + 9 * 1000,
    'proj/sess-a → 昨天最后一次调用的时间',
    JSON.stringify(store.bookmarks),
  );
  check(
    '①-g 统计文件落在 <dataDir>/stats-daily.json',
    fs.existsSync(path.join(dataDir, STATS_DAILY_FILE)),
    '文件存在',
    fs.existsSync(path.join(dataDir, STATS_DAILY_FILE)) ? '存在' : '不存在',
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ② 只保留 10 天 ───────────────── */

console.log('\n② 只保留 10 天');
{
  const pruneDir = makeTempDir('prune-empty');
  const store = loadStore(pruneDir);
  // 11 天：昨天 … 11 天前（**不含今天**）—— 故意跨出 10 天窗口。
  for (let i = 0; i < 11; i += 1) {
    const date = shiftDateKey(TODAY, -(i + 1));
    store.days[date] = { calls: i + 1, sessions: 1, tools: { ops_bash: i + 1 } };
    store.sessionDays[`proj/sess-${i}`] = [date];
    store.bookmarks[`proj/sess-${i}`] = localDayStartMs(NOW, i + 1) + 1000;
  }
  // 再塞一个**今天**（窗口不含当天 ⇒ 应当被裁掉）。
  store.days[TODAY] = { calls: 99, sessions: 1, tools: { ops_bash: 99 } };
  store.sessionDays['proj/sess-today'] = [TODAY];
  store.bookmarks['proj/sess-today'] = localDayStartMs(NOW, 0) + 1000;
  pruneStore(store, { windowDays: MAX_WINDOW_DAYS, nowMs: NOW });
  const dates = Object.keys(store.days).sort();
  check(
    '②-a 塞 12 天（含今天）后只剩 10 天',
    dates.length === 10,
    10,
    dates.length,
  );
  check(
    '②-b 被裁掉的是**最老**的那一天',
    !store.days[shiftDateKey(TODAY, -11)] && !!store.days[shiftDateKey(TODAY, -10)],
    '第 11 天（最老）没了，第 10 天还在',
    `最老还在？${!!store.days[shiftDateKey(TODAY, -11)]}`,
  );
  check(
    '②-b2 **当天**被裁掉（按天窗口不含今天）',
    !store.days[TODAY],
    '今天这一条没了',
    `今天还在？${!!store.days[TODAY]}`,
  );
  check(
    '②-c 窗口外的会话书签也一起裁掉（否则无限增长）',
    store.bookmarks['proj/sess-10'] === undefined && store.bookmarks['proj/sess-9'] !== undefined
      && store.bookmarks['proj/sess-today'] === undefined,
    'sess-10（最老）与 sess-today（今天）的书签没了、sess-9 的还在',
    `sess-10=${store.bookmarks['proj/sess-10']} sess-9=${store.bookmarks['proj/sess-9']} sess-today=${store.bookmarks['proj/sess-today']}`,
  );
  fs.rmSync(pruneDir, { recursive: true, force: true });
}

/* ───────────────── ③ 书签生效：不重复计数 ───────────────── */

console.log('\n③ 书签生效（同一个会话扫两次不重复计数）');
{
  const home = makeTempDir('bookmark');
  const dataDir = makeTempDir('bookmark-data');
  const log = makeLogger();
  const lines = [];
  for (let i = 0; i < 5; i += 1) lines.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  const file = writeSession(home, 'proj', 'sess-b', lines);

  const first = await scanDailyStats({ dataDir, dshHome: home, log });
  const afterFirst = loadStore(dataDir, log);

  // ★ 关键：让文件「变新」——追加一条**不是**工具调用的事件（真实世界里的常见情形：
  //   宿主继续写这个会话，但没有新的工具调用）。
  appendSession(file, [otherEvent(YESTERDAY_BASE + 30_000)]);

  const second = await scanDailyStats({ dataDir, dshHome: home, log });
  const afterSecond = loadStore(dataDir, log);

  check(
    '③-a 第一次扫描记了 5 次',
    first.callsCounted === 5 && afterFirst.days[YESTERDAY]?.calls === 5,
    '5 次',
    `首次 ${first.callsCounted} 次，库里 ${afterFirst.days[YESTERDAY]?.calls} 次`,
  );
  check(
    '③-b 第二次扫描**新增计数为 0**（没重复计数）',
    second.callsCounted === 0,
    0,
    second.callsCounted,
  );
  check(
    '③-c 第二次扫描后总数**还是 5**（没翻倍）',
    afterSecond.days[YESTERDAY]?.calls === 5,
    5,
    afterSecond.days[YESTERDAY]?.calls,
  );
  check(
    '③-d 第二次扫描**确实又读了那个文件**（所以「不重复」是书签干的，不是「没读」蒙对的）',
    second.filesScanned === 1,
    1,
    second.filesScanned,
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ④ 增量正确：昨天 100 + 更晚的 50 + 今天的 50 ───────────────── */

console.log('\n④ 增量正确（追加新事件只增记增量部分）');
{
  const home = makeTempDir('delta');
  const dataDir = makeTempDir('delta-data');
  const log = makeLogger();
  const lines = [];
  for (let i = 0; i < 100; i += 1) lines.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  const file = writeSession(home, 'proj', 'sess-c', lines);

  await scanDailyStats({ dataDir, dshHome: home, log });
  const afterFirst = loadStore(dataDir, log);

  // 追加两批：
  //   ① 昨天**更晚**的 50 次（还在窗口内 ⇒ 只增记增量）；
  //   ② **今天**的 50 次（窗口不含当天 ⇒ 不记、**也不推进书签**，明天要能补记回来）。
  const more = [];
  for (let i = 0; i < 50; i += 1) more.push(toolCall(YESTERDAY_BASE + 3600_000 + i * 1000, 'ops_grep'));
  for (let i = 0; i < 50; i += 1) more.push(toolCall(TODAY_BASE + i * 1000, 'ops_bash'));
  appendSession(file, more);

  const second = await scanDailyStats({ dataDir, dshHome: home, log });
  const afterSecond = loadStore(dataDir, log);

  check(
    '④-a 第一次扫描：昨天 100 次、今天 0 次',
    afterFirst.days[YESTERDAY]?.calls === 100 && (afterFirst.days[TODAY]?.calls || 0) === 0,
    '昨天 100 / 今天 0',
    `昨天 ${afterFirst.days[YESTERDAY]?.calls} / 今天 ${afterFirst.days[TODAY]?.calls}`,
  );
  check(
    '④-b 追加之后：昨天是 **150**（旧的 100 没被重复计入）',
    afterSecond.days[YESTERDAY]?.calls === 150,
    150,
    afterSecond.days[YESTERDAY]?.calls,
  );
  check(
    '④-c 追加之后：**当天**仍然没有记录（窗口不含今天）',
    afterSecond.days[TODAY] === undefined,
    '今天这一条不存在',
    `今天 ${afterSecond.days[TODAY] ? JSON.stringify(afterSecond.days[TODAY]) : '（不存在）'}`,
  );
  check(
    '④-d 本次新增计数 = 50（增量闸按 `time > bookmark` 判的；今天的 50 次不算）',
    second.callsCounted === 50,
    50,
    second.callsCounted,
  );
  check(
    '④-e 工具分桶各归各的（昨天 ops_bash 100 + ops_grep 50）',
    afterSecond.days[YESTERDAY]?.tools?.ops_bash === 100
      && afterSecond.days[YESTERDAY]?.tools?.ops_grep === 50,
    '昨天 {ops_bash:100, ops_grep:50}',
    `昨天 ${JSON.stringify(afterSecond.days[YESTERDAY]?.tools)}`,
  );
  check(
    '④-f 书签**没有**被今天的事件推进（否则明天补记不回来）',
    afterSecond.bookmarks['proj/sess-c'] === YESTERDAY_BASE + 3600_000 + 49 * 1000,
    '书签停在昨天最后一次被记下的调用',
    JSON.stringify(afterSecond.bookmarks),
  );

  // ④-g 模拟「第二天」：今天变成昨天 ⇒ 今天那 50 次必须**补记**进来。
  //   ★ **不许改会话文件的 mtime**（那只是把洞盖住，不是修好）：真机上文件的 mtime
  //     就是它最后一次被写的时间，所以这里必须原样交给扫描器。
  const tomorrowMs = localDayStartMs(NOW, -1) + 3600_000;    // 明天 01:00
  const mtimeBefore = fs.statSync(file).mtimeMs;
  const third = await scanDailyStats({ dataDir, dshHome: home, log, nowMs: tomorrowMs });
  const afterThird = loadStore(dataDir, log);
  check(
    '④-g 到了第二天，今天的 50 次**补记进**那一天（没被书签跳过、也没靠改 mtime）',
    third.fullRecompute === true && afterThird.days[TODAY]?.calls === 50,
    '50 次（第二次扫描是全量重算 ⇒ 新增数是窗口总量，不是增量）',
    `全量重算=${third.fullRecompute}，新增 ${third.callsCounted}，库里 ${afterThird.days[TODAY]?.calls}`,
  );
  check(
    '④-h 会话文件的 mtime **一个字节都没动**（不许靠改 mtime 把洞盖住）',
    fs.statSync(file).mtimeMs === mtimeBefore,
    'mtime 不变',
    `扫之前 ${mtimeBefore} / 扫之后 ${fs.statSync(file).mtimeMs}`,
  );
  check(
    '④-i 本自检脚本里**没有**用改 mtime 的手段（`fs.utime` + `sSync` 拼起来查，避开自命中）',
    !SELF_SOURCE.includes(`fs.utime${'sSync'}`),
    '脚本里没有改 mtime 的调用',
    SELF_SOURCE.includes(`fs.utime${'sSync'}`) ? '脚本里出现了改 mtime 的调用' : '没有',
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ⑤ 跨 0 点分桶 ───────────────── */

console.log('\n⑤ 按本地时区分桶（跨 0 点落在两个不同日期）');
{
  const home = makeTempDir('midnight');
  const dataDir = makeTempDir('midnight-data');
  const log = makeLogger();
  const beforeMidnight = YESTERDAY_START - 1;   // 前天 23:59:59.999
  const afterMidnight = YESTERDAY_START;        // 昨天 00:00:00.000
  writeSession(home, 'proj', 'sess-d', [
    toolCall(beforeMidnight, 'ops_bash'),
    toolCall(afterMidnight, 'ops_bash'),
  ]);

  await scanDailyStats({ dataDir, dshHome: home, log });
  const store = loadStore(dataDir, log);

  check(
    '⑤-a 跨 0 点的两个事件落在**两个不同日期**',
    store.days[DAY2]?.calls === 1 && store.days[YESTERDAY]?.calls === 1,
    `前天 1 / 昨天 1`,
    `前天 ${store.days[DAY2]?.calls} / 昨天 ${store.days[YESTERDAY]?.calls}`,
  );
  check(
    '⑤-b 分桶用的是**本地日期**（不是 UTC）',
    localDateKey(beforeMidnight) === DAY2 && localDateKey(afterMidnight) === YESTERDAY,
    `本地：${DAY2} / ${YESTERDAY}`,
    `本地：${localDateKey(beforeMidnight)} / ${localDateKey(afterMidnight)}`,
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ⑥ getRecentDays(5) ───────────────── */

console.log('\n⑥ getRecentDays(5) 只返回最近 5 天且合计正确');
{
  const home = makeTempDir('recent');
  const dataDir = makeTempDir('recent-data');
  const log = makeLogger();
  const lines = [];
  // 6 天，每天 10 次（故意跨出 5 天窗口，验证「只取最近 5 天」）；**今天**不写。
  for (let d = 6; d >= 1; d -= 1) {
    const base = localDayStartMs(NOW, d);
    for (let i = 0; i < 10; i += 1) lines.push(toolCall(base + 3600_000 + i * 1000, 'ops_bash'));
  }
  writeSession(home, 'proj', 'sess-e', lines);
  await scanDailyStats({ dataDir, dshHome: home, log });

  const recent = getRecentDays(dataDir, 5, { log });
  const sum = recent.days.reduce((a, d) => a + d.calls, 0);
  check(
    '⑥-a 只返回 5 天',
    recent.days.length === 5,
    5,
    recent.days.length,
  );
  check(
    '⑥-b 天轴是「从昨天往前数 5 天」（最老一天 = 今天-5，最新一天 = **昨天**）',
    recent.days[0]?.date === shiftDateKey(TODAY, -5) && recent.days[4]?.date === YESTERDAY,
    `${shiftDateKey(TODAY, -5)} … ${YESTERDAY}`,
    `${recent.days[0]?.date} … ${recent.days[4]?.date}`,
  );
  check(
    '⑥-c 合计正确（5 天 × 10 次 = 50；第 6 天那 10 次**不算**）',
    recent.calls === 50 && sum === 50,
    50,
    `calls=${recent.calls}，days 求和=${sum}`,
  );
  check(
    '⑥-d 按工具合计正确（ops_bash = 50）',
    recent.tools?.ops_bash === 50,
    50,
    recent.tools?.ops_bash,
  );
  check(
    '⑥-e 窗口外的第 6 天**没有**出现在返回里',
    !recent.days.some((d) => d.date === shiftDateKey(TODAY, -6)),
    '不含今天-6',
    recent.days.map((d) => d.date).join(','),
  );
  check(
    '⑥-f 天数被夹在 1~10（传 99 也只给 10 天）',
    getRecentDays(dataDir, 99, { log }).days.length === MAX_WINDOW_DAYS
      && getRecentDays(dataDir, 0, { log }).days.length === 1
      && clampWindow(7) === 7,
    '99 → 10 天；0 → 1 天；7 → 7',
    `99 → ${getRecentDays(dataDir, 99, { log }).days.length}；0 → ${getRecentDays(dataDir, 0, { log }).days.length}`,
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ⑦ 坏 JSON / 文件不存在 ───────────────── */

console.log('\n⑦ 坏 JSON / 文件不存在 ⇒ 从空开始，不抛错');
{
  const dataDir = makeTempDir('broken');
  const log = makeLogger();
  let threw = null;
  let store = null;
  try {
    fs.writeFileSync(path.join(dataDir, STATS_DAILY_FILE), '{ 这不是 JSON', 'utf8');
    store = loadStore(dataDir, log);
  } catch (error) {
    threw = error;
  }
  check('⑦-a 坏 JSON **不抛错**', threw === null, '不抛错', threw ? String(threw) : '没抛');
  check(
    '⑦-b 坏 JSON ⇒ 从空开始（没有任何天）',
    store && Object.keys(store.days).length === 0,
    '0 天',
    store ? `${Object.keys(store.days).length} 天` : '（没有 store）',
  );
  check(
    '⑦-c 坏 JSON 会 **warn 一句**（不许静默吞）',
    log.warnings.length >= 1,
    '至少 1 条 warn',
    log.warnings.length,
  );

  const emptyDir = makeTempDir('missing');
  let threw2 = null;
  let recent = null;
  try {
    recent = getRecentDays(emptyDir, 5, { log });
  } catch (error) {
    threw2 = error;
  }
  check('⑦-d 文件不存在 **不抛错**', threw2 === null, '不抛错', threw2 ? String(threw2) : '没抛');
  check(
    '⑦-e 文件不存在 ⇒ 返回**空结构**（不是 null、不白屏）',
    recent && Array.isArray(recent.days) && recent.days.length === 5 && recent.calls === 0,
    '5 天的空结构 + calls=0',
    recent ? `days=${recent.days.length} calls=${recent.calls}` : '（没有返回）',
  );
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(emptyDir, { recursive: true, force: true });
}

/* ───────────────── ⑧ 并发保护 ───────────────── */

console.log('\n⑧ 并发保护（同一时刻只允许一个扫描在跑）');
{
  const home = makeTempDir('concurrent');
  const dataDir = makeTempDir('concurrent-data');
  const log = makeLogger();
  const lines = [];
  for (let i = 0; i < 3; i += 1) lines.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  writeSession(home, 'proj', 'sess-f', lines);

  // ★ 同时调两次（不 await 第一个）—— 第二个必须被拒。
  const first = scanDailyStats({ dataDir, dshHome: home, log });
  const second = scanDailyStats({ dataDir, dshHome: home, log });
  const [a, b] = await Promise.all([first, second]);
  const skipped = [a, b].filter((r) => r && r.skipped);
  check(
    '⑧-a 第二次调用被**拒**了（skipped=true）',
    skipped.length === 1,
    '恰好 1 次被拒',
    `${skipped.length} 次被拒`,
  );
  check(
    '⑧-b 被拒的原因是「already-running」',
    skipped[0]?.reason === 'already-running',
    'already-running',
    skipped[0]?.reason,
  );
  const store = loadStore(dataDir, log);
  check(
    '⑧-c 两次并发**没有把计数写重**（还是 3 次）',
    store.days[YESTERDAY]?.calls === 3,
    3,
    store.days[YESTERDAY]?.calls,
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ⑨ 本地时区（不是 UTC） ───────────────── */

console.log('\n⑨ 分桶用本地日期，不是 UTC');
{
  const home = makeTempDir('tz');
  const dataDir = makeTempDir('tz-data');
  const log = makeLogger();
  // 昨天凌晨 1 点 —— 在 UTC+8 这类时区里，它的 UTC 日期是**前天**。
  const t = YESTERDAY_START + 3600_000;
  const localKey = localDateKey(t);
  const utcKey = new Date(t).toISOString().slice(0, 10);
  writeSession(home, 'proj', 'sess-g', [toolCall(t, 'ops_bash')]);
  await scanDailyStats({ dataDir, dshHome: home, log });
  const store = loadStore(dataDir, log);
  check(
    '⑨-a 那个时刻落在**本地日期**那天',
    store.days[localKey]?.calls === 1,
    `${localKey} 有 1 次`,
    Object.keys(store.days).join(','),
  );
  check(
    '⑨-b 本地日期与 UTC 日期**确实不同**（所以这一条真的验了「不是 UTC」）',
    localKey !== utcKey || new Date(t).getTimezoneOffset() === 0,
    `本地 ${localKey} ≠ UTC ${utcKey}`,
    `本地 ${localKey} / UTC ${utcKey}${localKey === utcKey ? '（本机在 UTC 时区，本地与 UTC 同日，这一条自动成立）' : ''}`,
  );
  check(
    '⑨-c recentDateKeys(5) 是「**从昨天往前数 5 天**」（从早到晚，**不含今天**）',
    JSON.stringify(recentDateKeys(5, NOW)) === JSON.stringify([
      shiftDateKey(TODAY, -5), shiftDateKey(TODAY, -4), shiftDateKey(TODAY, -3), shiftDateKey(TODAY, -2), YESTERDAY,
    ]),
    JSON.stringify([shiftDateKey(TODAY, -5), shiftDateKey(TODAY, -4), shiftDateKey(TODAY, -3), shiftDateKey(TODAY, -2), YESTERDAY]),
    JSON.stringify(recentDateKeys(5, NOW)),
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ⑩ 坏帧跳过 ───────────────── */

console.log('\n⑩ 坏帧跳过，不影响其它事件');
{
  const home = makeTempDir('badframe');
  const dataDir = makeTempDir('badframe-data');
  const log = makeLogger();
  writeSession(home, 'proj', 'sess-h', [
    toolCall(YESTERDAY_BASE, 'ops_bash'),
    '{ 这行不是合法 JSON',
    '',
    toolCall(YESTERDAY_START + 3600_001, 'ops_grep'),
  ]);
  const result = await scanDailyStats({ dataDir, dshHome: home, log });
  const store = loadStore(dataDir, log);
  check(
    '⑩-a 坏帧被跳过，好的两条都记上了',
    result.callsCounted === 2 && store.days[YESTERDAY]?.calls === 2,
    '2 次',
    `新增 ${result.callsCounted}，库里 ${store.days[YESTERDAY]?.calls}`,
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ⑪ 定时器 ───────────────── */

console.log('\n⑪ 定时器（过 0 点 +60 秒 / 启动补跑 60 秒）');
{
  const dataDir = makeTempDir('timer');
  const log = makeLogger();
  const makeFakeTimers = () => {
    const scheduled = [];
    return {
      scheduled,
      setTimeout(fn, delay) {
        scheduled.push({ fn, delay });
        return { id: scheduled.length, unref() {} };
      },
      clearTimeout() {},
    };
  };

  // ① 当天**没刷过** ⇒ 应当排一个 60 秒的补跑 + 一个到 0 点的定时器。
  const timersA = makeFakeTimers();
  const timerHomeA = makeTempDir('timer-home');
  const schedA = createStatsDailyScheduler({ dataDir, dshHome: timerHomeA, log, timers: timersA, now: () => NOW });
  schedA.start();
  const catchupA = timersA.scheduled.find((s) => s.delay === 60_000);
  const midnightA = timersA.scheduled.find((s) => s.delay === msUntilNextLocalMidnight(NOW) + 60_000);
  check(
    '⑪-a 当天没刷过 ⇒ 排了**启动补跑**（60 秒）',
    !!catchupA,
    '有一个 60 秒的定时器',
    timersA.scheduled.map((s) => s.delay).join(','),
  );
  check(
    '⑪-b 排了**过 0 点 +60 秒**的定时器',
    !!midnightA,
    `${msUntilNextLocalMidnight(NOW) + 60_000} ms`,
    timersA.scheduled.map((s) => s.delay).join(','),
  );
  schedA.stop();

  // ② 当天**已经刷过** ⇒ 不该排补跑。
  const timersB = makeFakeTimers();
  const timerHomeB = makeTempDir('timer-home2');
  fs.writeFileSync(
    path.join(dataDir, STATS_DAILY_FILE),
    JSON.stringify({ version: 1, days: {}, bookmarks: {}, sessionDays: {}, lastRunAt: new Date(NOW).toISOString() }),
    'utf8',
  );
  const schedB = createStatsDailyScheduler({ dataDir, dshHome: timerHomeB, log, timers: timersB, now: () => NOW });
  schedB.start();
  check(
    '⑪-c 当天已经刷过 ⇒ **不排**启动补跑',
    !timersB.scheduled.some((s) => s.delay === 60_000),
    '没有 60 秒的定时器',
    timersB.scheduled.map((s) => s.delay).join(','),
  );
  check(
    '⑪-d 到下一个本地 0 点的毫秒数算得对（落点正好是本地 0 点）',
    (() => {
      const d = new Date(NOW + msUntilNextLocalMidnight(NOW));
      return d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0 && d.getMilliseconds() === 0;
    })(),
    '落点是本地 00:00:00.000',
    new Date(NOW + msUntilNextLocalMidnight(NOW)).toString(),
  );
  schedB.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(timerHomeA, { recursive: true, force: true });
  fs.rmSync(timerHomeB, { recursive: true, force: true });
}

/* ───────────────── ⑫ 会话存档全程只读 ───────────────── */

console.log('\n⑫ 会话存档全程只读');
{
  const home = makeTempDir('readonly');
  const dataDir = makeTempDir('readonly-data');
  const log = makeLogger();
  const lines = [];
  for (let i = 0; i < 4; i += 1) lines.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  writeSession(home, 'proj', 'sess-i', lines);
  const before = snapshotTree(path.join(home, 'sessions'));
  await scanDailyStats({ dataDir, dshHome: home, log });
  await scanDailyStats({ dataDir, dshHome: home, log });
  const after = snapshotTree(path.join(home, 'sessions'));
  check(
    '⑫-a 扫两遍之后，会话目录的**大小与 mtime 一个字节都没变**',
    before === after,
    '完全一致',
    before === after ? '完全一致' : `变了：\n--- 前 ---\n${before}\n--- 后 ---\n${after}`,
  );
  check(
    '⑫-b 统计文件写在 <dataDir>，不在会话目录里',
    fs.existsSync(path.join(dataDir, STATS_DAILY_FILE))
      && !fs.existsSync(path.join(home, 'sessions', STATS_DAILY_FILE)),
    '写在 dataDir',
    fs.existsSync(path.join(dataDir, STATS_DAILY_FILE)) ? '写在 dataDir' : '没写',
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ⑬ 书签体积可报 ───────────────── */

console.log('\n⑬ 书签体积可报');
{
  const home = makeTempDir('bm-size');
  const dataDir = makeTempDir('bm-size-data');
  const log = makeLogger();
  for (let s = 0; s < 5; s += 1) {
    writeSession(home, 'proj', `sess-${s}`, [toolCall(YESTERDAY_BASE + s * 1000, 'ops_bash')]);
  }
  await scanDailyStats({ dataDir, dshHome: home, log });
  const raw = fs.readFileSync(path.join(dataDir, STATS_DAILY_FILE), 'utf8');
  const store = loadStore(dataDir, log);
  console.log(`     书签条数 = ${Object.keys(store.bookmarks).length}，统计文件字节数 = ${raw.length}`);
  check(
    '⑬-a 书签条数 = 会话数（5 个会话 5 条书签）',
    Object.keys(store.bookmarks).length === 5,
    5,
    Object.keys(store.bookmarks).length,
  );
  check(
    '⑬-b 统计文件不大（5 个会话 ⇒ 不到 4 KB）',
    raw.length < 4096,
    '< 4096 字节',
    `${raw.length} 字节`,
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ⑭ 升级过渡：旧库（含当天）→ 新库（不含当天） ───────────────── */

console.log('\n⑭ 升级过渡（旧库是「含当天」口径 → 新库「不含当天」）');
{
  const home = makeTempDir('upgrade');
  const dataDir = makeTempDir('upgrade-data');
  const log = makeLogger();
  // 一个会话：昨天 10 次 ops_bash、今天 50 次 ops_grep。
  const lines = [];
  for (let i = 0; i < 10; i += 1) lines.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  for (let i = 0; i < 50; i += 1) lines.push(toolCall(TODAY_BASE + i * 1000, 'ops_grep'));
  writeSession(home, 'proj', 'sess-u', lines);

  // ★ 旧版（口径含当天）扫完之后的库：当天那 50 次已计数、书签**已经越过**今天的最后事件。
  fs.writeFileSync(path.join(dataDir, STATS_DAILY_FILE), JSON.stringify({
    version: 1,
    windowDays: DEFAULT_WINDOW_DAYS,
    days: {
      [TODAY]: { calls: 50, sessions: 1, tools: { ops_grep: 50 } },
      [YESTERDAY]: { calls: 10, sessions: 1, tools: { ops_bash: 10 } },
    },
    bookmarks: { 'proj/sess-u': TODAY_BASE + 49 * 1000 },
    sessionDays: { 'proj/sess-u': [YESTERDAY, TODAY] },
    updatedAt: '', lastRunAt: new Date(TODAY_START + 1000).toISOString(),
    // ★ 旧口径的水位线 = 扫描开始的时刻；lastRunAt 是**今天** ⇒ 新版的第一次扫描走**增量**
    //   （迁移的三个动作——丢半截的今天、退书签——这才能被看见）。
    lastScanStartedAt: TODAY_START + 300_000,
    scannedFiles: 1,
    totalCalls: 60,
  }), 'utf8');

  // 新版第 1 次扫描（升级当天）。
  await scanDailyStats({ dataDir, dshHome: home, log });
  const st1 = loadStore(dataDir, log);
  check(
    '⑭-a 旧库被迁移到新版本（版本号抬上来了）',
    st1.version === 2,
    'version = 2',
    `version = ${st1.version}`,
  );
  check(
    '⑭-b 旧库那**半截**的「今天」没被当成完整的一天留着（否则明天会重复计数）',
    st1.days[TODAY] === undefined,
    '今天这一条不存在',
    `今天 ${st1.days[TODAY] ? JSON.stringify(st1.days[TODAY]) : '（不存在）'}`,
  );
  check(
    '⑭-c 升级当天**昨天**的数据还在（用户看到的数不是 0）',
    st1.days[YESTERDAY]?.calls === 10,
    10,
    st1.days[YESTERDAY]?.calls ?? '（无）',
  );
  check(
    '⑭-d 旧书签被**退回**到今天 0 点之前（今天的事件明天才能被重算一遍）',
    (st1.bookmarks['proj/sess-u'] ?? Infinity) < TODAY_START,
    '书签 < 今天 0 点',
    `书签 = ${st1.bookmarks['proj/sess-u']}（今天 0 点 = ${TODAY_START}）`,
  );

  // 新版第 2 次扫描（第二天）：今天变成昨天 ⇒ 升级那天的 50 次必须补记回来。
  const tomorrowMs = localDayStartMs(NOW, -1) + 3600_000;
  const second = await scanDailyStats({ dataDir, dshHome: home, log, nowMs: tomorrowMs });
  const st2 = loadStore(dataDir, log);
  check(
    '⑭-e 第二天：升级那天的 50 次**补记回来**（没被旧书签跳过）',
    second.fullRecompute === true && st2.days[TODAY]?.calls === 50,
    '50 次（全量重算 ⇒ 新增数是窗口总量）',
    `全量重算=${second.fullRecompute}，新增 ${second.callsCounted}，库里 ${st2.days[TODAY]?.calls ?? '（无）'}`,
  );
  check(
    '⑭-f 第二天：**昨天**（旧库里的 10 次）没被重复计（仍是 10）',
    st2.days[YESTERDAY]?.calls === 10,
    10,
    st2.days[YESTERDAY]?.calls ?? '（无）',
  );

  // 再扫一次：迁移与记账都必须是幂等的（不能翻倍）。
  const third = await scanDailyStats({ dataDir, dshHome: home, log, nowMs: tomorrowMs });
  const st3 = loadStore(dataDir, log);
  check(
    '⑭-g 再扫一次**不翻倍**（迁移与记账都幂等）',
    third.callsCounted === 0 && st3.days[TODAY]?.calls === 50 && st3.days[YESTERDAY]?.calls === 10,
    '新增 0 次；今天 50 / 昨天 10',
    `新增 ${third.callsCounted}，今天 ${st3.days[TODAY]?.calls} / 昨天 ${st3.days[YESTERDAY]?.calls}`,
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ⑮ 每天第一次扫描 = 全量重算（数字每天自愈） ───────────────── */

console.log('\n⑮ 每天第一次扫描走全量重算（数字自愈、删除/恢复不翻倍）');
{
  const home = makeTempDir('full');
  const dataDir = makeTempDir('full-data');
  const log = makeLogger();
  // 两个会话：sess-x 昨天 10 次 ops_bash、sess-y 昨天 5 次 ops_grep。
  const linesX = [];
  for (let i = 0; i < 10; i += 1) linesX.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  const linesY = [];
  for (let i = 0; i < 5; i += 1) linesY.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_grep'));
  writeSession(home, 'proj', 'sess-x', linesX);
  writeSession(home, 'proj', 'sess-y', linesY);

  // ★ 预置一份「昨天写下的库」，把两条判据都造成**真的会咬人**的样子：
  //   - `lastScanStartedAt`（水位线）设成**明天 0 点**（在将来）⇒ 现有文件天然满足
  //     `mtime < 水位线` ⇒ 走 shouldScan 会被**跳过**（全量模式必须照样读）。
  //     ★ 不碰文件的 mtime：一个字节都不改（改 mtime 会把 ④-i 那条门重新打开）。
  //   - `bookmarks` 里有两条**陈旧书签**：
  //       'proj/sess-x' —— 会话真实存在，但书签比它的最后一次事件还晚
  //                        （增量扫描会把它的调用**全跳过**）；
  //       'proj/ghost' —— 指向一个**压根不存在**的会话（这种书签不该留着）。
  //     全量重算后书签必须**清空重建**：ghost 消失，sess-x 的调用被重新计一遍。
  fs.writeFileSync(path.join(dataDir, STATS_DAILY_FILE), JSON.stringify({
    version: 2,
    windowDays: DEFAULT_WINDOW_DAYS,
    days: { [YESTERDAY]: { calls: 999, sessions: 9, tools: { ops_bash: 999 } } },
    bookmarks: {
      'proj/sess-x': TODAY_BASE + 10_000_000,      // 陈旧：比它的最后一次事件还晚
      'proj/ghost': TODAY_BASE + 20_000_000,       // 陈旧：会话压根不存在
    },
    sessionDays: {},
    updatedAt: '', lastRunAt: new Date(localDayStartMs(NOW, 1)).toISOString(),
    lastScanStartedAt: localDayStartMs(NOW, -1),   // 水位线 = **明天** 0 点（比所有文件都新）
    scannedFiles: 0, totalCalls: 999,
  }), 'utf8');

  // ① 今天的第一次扫描 ⇒ 全量重算。
  const first = await scanDailyStats({ dataDir, dshHome: home, log });
  const st1 = loadStore(dataDir, log);
  check(
    '⑮-a 今天的第一次扫描是**全量重算**（库里那笔错的 999 被冲掉，数字回到真实值）',
    first.fullRecompute === true && st1.days[YESTERDAY]?.calls === 15,
    '15 次（10 + 5）',
    `全量重算=${first.fullRecompute}，库里 ${st1.days[YESTERDAY]?.calls}`,
  );
  check(
    '⑮-b 全量重算把**所有**窗口内的会话文件都读了 —— 连「水位线在将来（mtime 比它老）+ 有陈旧书签」的 sess-x 也读了（它的 10 次调用被计进了昨天）',
    first.filesScanned === 2
      && first.filesTotal === 2
      && st1.days[YESTERDAY]?.tools?.ops_bash === 10,
    '2 个文件都读；那个「会被水位线跳过」的会话的 10 次 ops_bash 也计进来了',
    `读了 ${first.filesScanned}/${first.filesTotal}；昨天 ops_bash = ${st1.days[YESTERDAY]?.tools?.ops_bash}`,
  );
  check(
    '⑮-c 全量重算后书签**清空重建**：陈旧书签消失（ghost 不在），sess-x 的书签回到真实的事件时间',
    Object.keys(st1.bookmarks).length === 2
      && !('proj/ghost' in st1.bookmarks)
      && st1.bookmarks['proj/sess-x'] === YESTERDAY_BASE + 9 * 1000,
    '2 条书签、不含 proj/ghost、sess-x 的书签 = 最后一次被记下的事件时间',
    `${Object.keys(st1.bookmarks).length} 条：${Object.keys(st1.bookmarks).join(',')}；sess-x 书签=${st1.bookmarks['proj/sess-x']}`,
  );

  // ② 同一天再扫 ⇒ 走增量，不翻倍。
  const more = [];
  for (let i = 0; i < 5; i += 1) more.push(toolCall(YESTERDAY_BASE + 10_000 + i * 1000, 'ops_bash'));
  appendSession(path.join(home, 'sessions', 'proj', 'sess-x', 'session.v4.jsonl.zstd'), more);
  const second = await scanDailyStats({ dataDir, dshHome: home, log });
  const st2 = loadStore(dataDir, log);
  check(
    '⑮-d 同一天第二次扫描走**增量**（不清空、只加新增的那 5 次 ⇒ 不翻倍）',
    second.fullRecompute === false && st2.days[YESTERDAY]?.calls === 20,
    '20 次（15 + 5）',
    `全量重算=${second.fullRecompute}，库里 ${st2.days[YESTERDAY]?.calls}`,
  );

  // ③ 删掉一个会话文件 ⇒ 下一次全量重算后，那部分调用数相应减少。
  fs.rmSync(path.join(home, 'sessions', 'proj', 'sess-y'), { recursive: true, force: true });
  const tomorrowMs = localDayStartMs(NOW, -1) + 3600_000;
  const third = await scanDailyStats({ dataDir, dshHome: home, log, nowMs: tomorrowMs });
  const st3 = loadStore(dataDir, log);
  check(
    '⑮-e 删掉一个会话文件后再全量重算 ⇒ 那部分调用数**相应减少**（数字回到真实值）',
    third.fullRecompute === true && st3.days[YESTERDAY]?.calls === 15,
    '15 次（被删那个会话的 5 次没了）',
    `全量重算=${third.fullRecompute}，库里 ${st3.days[YESTERDAY]?.calls}`,
  );

  // ④ 删掉的会话以**新会话 id** 恢复 ⇒ 同一批调用只算一次（不翻倍）。
  const restored = [];
  for (let i = 0; i < 15; i += 1) restored.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  fs.rmSync(path.join(home, 'sessions', 'proj', 'sess-x'), { recursive: true, force: true });
  writeSession(home, 'proj', 'sess-x2', restored);
  const dayAfterMs = localDayStartMs(NOW, -2) + 3600_000;
  const fourth = await scanDailyStats({ dataDir, dshHome: home, log, nowMs: dayAfterMs });
  const st4 = loadStore(dataDir, log);
  check(
    '⑮-f 会话删掉再以**新会话 id** 恢复，全量重算后同一批调用**只算一次**（不翻倍）',
    fourth.fullRecompute === true && st4.days[YESTERDAY]?.calls === 15,
    '15 次（不是 30）',
    `全量重算=${fourth.fullRecompute}，库里 ${st4.days[YESTERDAY]?.calls}`,
  );

  // ⑤ 全量重算中途抛错 ⇒ **不落盘**，上一次的库原样还能用。
  const beforeFail = fs.readFileSync(path.join(dataDir, STATS_DAILY_FILE), 'utf8');
  let threw = null;
  try {
    // 故意给一个非法 dshHome ⇒ 扫描在列文件那一步就抛错（库已经清空、但还没写盘）
    await scanDailyStats({ dataDir, dshHome: 12345, log, nowMs: localDayStartMs(NOW, -3) + 3600_000 });
  } catch (error) {
    threw = error;
  }
  const afterFail = fs.readFileSync(path.join(dataDir, STATS_DAILY_FILE), 'utf8');
  const st5 = loadStore(dataDir, log);
  check(
    '⑮-g 全量重算中途抛错 ⇒ **不落盘**（上一次的库原样还在，下次启动还能用）',
    threw !== null && afterFail === beforeFail && st5.days[YESTERDAY]?.calls === 15,
    '抛错 + 库文件一个字节都没变 + 昨天仍 15 次',
    `抛错=${threw !== null}，库文件变了=${afterFail !== beforeFail}，昨天 ${st5.days[YESTERDAY]?.calls}`,
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ⑯ 变异自测：把实现改坏，相关断言必须变红 ───────────────── */

console.log('\n⑯ 变异自测（这些断言要真的咬得住，不许是「怎么改都绿」）');
if (process.env.STATS_DAILY_SKIP_MUTANTS === '1') {
  console.log('     （这是变异副本里跑的，跳过本段，避免递归）');
} else {
  const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptsDir, '..');
  const mutantRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-stats-mutants-'));
  const mutantLib = path.join(mutantRoot, 'lib');
  const mutantScripts = path.join(mutantRoot, 'scripts');
  fs.mkdirSync(mutantLib, { recursive: true });
  fs.mkdirSync(mutantScripts, { recursive: true });
  const implPath = path.join(mutantLib, 'stats-daily.js');
  const copyPath = path.join(mutantScripts, 'verify-stats-daily.mjs');
  const realImpl = path.join(repoRoot, 'lib', 'stats-daily.js');
  fs.copyFileSync(realImpl, implPath);
  fs.copyFileSync(path.join(scriptsDir, 'verify-stats-daily.mjs'), copyPath);

  /**
   * 在**副本**上把实现改坏、跑副本的断言 ⇒ 仓里的实现一个字节都不动。
   * @param {string} label 断言名
   * @param {string} needle 要改掉的原文
   * @param {string} replacement 改成什么
   * @param {string} expectLabel 变异后必须变红的那条断言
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
      return;
    }
    fs.writeFileSync(implPath, mutated);
    const res = spawnSync(process.execPath, [copyPath], {
      encoding: 'utf8',
      env: { ...process.env, STATS_DAILY_SKIP_MUTANTS: '1' },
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
  };

  runMutant(
    '⑯-a 去掉「全量时清空 bookmarks」⇒ ⑮-c 必须变红',
    '      store.bookmarks = {};\n',
    '',
    '⑮-c 全量重算后书签',
  );
  runMutant(
    '⑯-b 把「全量也走 shouldScan」改回 shouldScan ⇒ ⑮-b 必须变红',
    'if (fullRecompute || shouldScan(file, store)) todo.push(file);',
    'if (shouldScan(file, store)) todo.push(file);',
    '⑮-b 全量重算把',
  );
  fs.rmSync(mutantRoot, { recursive: true, force: true });
}

/* ───────────────── ⑰ 扫描进度对外可见（getScanProgress） ───────────────── */

console.log('\n⑰ 扫描进度对外可见（设置页浮窗靠它算「还剩约 N 秒」）');
{
  const home = makeTempDir('progress');
  const dataDir = makeTempDir('progress-data');
  const log = makeLogger();
  // ★ 6 个会话文件（配合 6 路并发 ⇒ 进度自增不许丢也不许重）。
  const SESSION_COUNT = 6;
  for (let i = 0; i < SESSION_COUNT; i += 1) {
    const lines = [];
    for (let k = 0; k < 3; k += 1) lines.push(toolCall(YESTERDAY_BASE + k * 1000, 'ops_bash'));
    writeSession(home, 'proj', `sess-p${i}`, lines);
  }

  // ① 没有扫描在跑时 ⇒ inProgress 必须是 false。
  const idle = getScanProgress();
  check(
    '⑰-a 没有扫描在跑时，getScanProgress() 说「没在跑」（inProgress=false）',
    idle.inProgress === false,
    'inProgress=false',
    `inProgress=${idle.inProgress}`,
  );

  // ② 扫描开始后：inProgress=true、total=本次要读的文件数、processed=0、startedAt=开始时刻。
  //   ★ 扫描的「列文件 + 起跑」这段是**同步**的 ⇒ 调用返回时进度已经是「在跑」的状态。
  const scanPromise = scanDailyStats({ dataDir, dshHome: home, log, concurrency: 6 });
  const during0 = getScanProgress();
  check(
    '⑰-b 扫描进行中：inProgress=true、total=本次要读的文件数、processed=0、startedAt 是开始时刻',
    during0.inProgress === true
      && during0.total === SESSION_COUNT
      && during0.processed === 0
      && typeof during0.startedAt === 'number' && during0.startedAt > 0,
    `inProgress=true / total=${SESSION_COUNT} / processed=0 / startedAt>0`,
    `inProgress=${during0.inProgress} / total=${during0.total} / processed=${during0.processed} / startedAt=${during0.startedAt}`,
  );

  // ③ 扫描进行中再调一次 ⇒ 被并发闸拒绝 ⇒ **正在跑的进度一个字都不许被清掉**。
  //   ★ 注意：processed 在这期间**可以**往前走（扫描还在跑）⇒ 断的是
  //     「状态被重置」这件事：startedAt / total 必须还是**同一个扫描**的，
  //     inProgress 必须还是 true，processed 只许前进不许倒退。
  const beforeReject = getScanProgress();
  const rejected = await scanDailyStats({ dataDir, dshHome: home, log, concurrency: 6 });
  const afterReject = getScanProgress();
  check(
    '⑰-c 并发闸拒绝第二次调用时，**正在跑的进度保持原样**（不被清掉、不被重置）',
    rejected.skipped === true
      && rejected.reason === 'already-running'
      && afterReject.inProgress === true
      && afterReject.startedAt === beforeReject.startedAt
      && afterReject.total === beforeReject.total
      && afterReject.processed >= beforeReject.processed,
    'skipped + 进度还是同一个扫描的（startedAt/total 不变、processed 不倒退）',
    `skipped=${rejected.skipped} / ${JSON.stringify(beforeReject)} → ${JSON.stringify(afterReject)}`,
  );

  // ④ 一路采样：进度必须**单调不降**，最后正好到 total（6 路并发下不丢不重）。
  //   ★ 2026-12-08（t26）：采样循环**必须有上限** ——
  //     万一有人把「inProgress 归 false」那行改坏了，这个 `while` 会永远转下去
  //     ⇒ 自检变成「挂死」（跑出来是超时、退出码 null），而不是干脆报红。
  //     ⇒ 到上限就**直接判失败**，并说清「进度状态没有归位」。
  const SAMPLE_LIMIT_MS = 10_000;          // 最多等 10 秒
  const SAMPLE_INTERVAL_MS = 5;            // 每 5 毫秒采一次（让出事件循环，别空转烧 CPU）
  const samples = [];
  const samplingStartedAt = Date.now();
  let sampleTimedOut = false;
  let s = getScanProgress();
  while (s.inProgress) {
    samples.push(s.processed);
    if (Date.now() - samplingStartedAt >= SAMPLE_LIMIT_MS) { sampleTimedOut = true; break; }
    await new Promise((resolve) => setTimeout(resolve, SAMPLE_INTERVAL_MS));
    s = getScanProgress();
  }
  samples.push(s.processed);
  await scanPromise;
  const monotonic = samples.every((v, i) => i === 0 || v >= samples[i - 1]);
  check(
    '⑰-d 进度**单调不降**（每读完一个文件 +1，不会倒退）',
    monotonic && samples.length >= 1,
    '单调不降',
    samples.join(' → '),
  );
  const after = getScanProgress();
  check(
    '⑰-e 扫完之后：processed === total（6 路并发下不丢不重）+ inProgress 归 false',
    after.processed === after.total && after.total === SESSION_COUNT && after.inProgress === false,
    `processed=${SESSION_COUNT} / total=${SESSION_COUNT} / inProgress=false`,
    `processed=${after.processed} / total=${after.total} / inProgress=${after.inProgress}`,
  );
  // ★ 2026-12-08（t26）：采样循环**有上限** ⇒ 进度状态没归位时**报红**，不是挂死。
  check(
    `⑰-f 采样循环**有上限**：进度状态在 ${SAMPLE_LIMIT_MS / 1000} 秒内归位（没归位就报红，不许挂死）`,
    !sampleTimedOut,
    `${SAMPLE_LIMIT_MS / 1000} 秒内 inProgress 归 false`,
    sampleTimedOut
      ? `进度状态没有归位（采样 ${SAMPLE_LIMIT_MS}ms 后 inProgress 仍是 true）`
      : `${samples.length} 次采样后 inProgress 归 false`,
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── 性能实测（--perf，只读真机目录） ───────────────── */

if (process.argv.includes('--perf')) {
  console.log('\n⑭ 性能实测（只读真机会话目录）');
  await runPerf();
}

finish('按天统计自检');

/* ───────────────────────── 性能实测实现 ───────────────────────── */

/**
 * 在**临时目录**里用硬链接造一份真机会话目录的镜像（内容、文件数一模一样），
 * 要追加事件的那几份改成**独立副本** —— 真机那份一个字都不碰。
 * @param {string} realHome
 */
function makeMirror(realHome) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-perf-mirror-'));
  const src = path.join(realHome, 'sessions');
  const dstRoot = path.join(root, 'sessions');
  let linked = 0;
  let failed = 0;
  /** @type {Array<{src:string, dst:string, mtime:number}>} */
  const candidates = [];
  for (const project of fs.readdirSync(src)) {
    const pdir = path.join(src, project);
    let pst = null;
    try { pst = fs.statSync(pdir); } catch { continue; }
    if (!pst.isDirectory()) continue;
    for (const session of fs.readdirSync(pdir)) {
      const file = path.join(pdir, session, 'session.v4.jsonl.zstd');
      let st = null;
      try { st = fs.statSync(file); } catch { continue; }
      const dstDir = path.join(dstRoot, project, session);
      fs.mkdirSync(dstDir, { recursive: true });
      const dst = path.join(dstDir, 'session.v4.jsonl.zstd');
      try {
        fs.linkSync(file, dst);
        linked += 1;
        candidates.push({ src: file, dst, mtime: st.mtimeMs });
      } catch {
        failed += 1;
      }
    }
  }
  return { root, home: root, linked, failed, candidates };
}

async function runPerf() {
  const realHome = defaultDshHome();
  const windowStart = localDayStartMs(Date.now(), DEFAULT_WINDOW_DAYS - 1);
  const mirror = makeMirror(realHome);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-perf-data-'));
  const log = makeLogger();

  console.log(`     真机会话目录：${realHome}`);
  console.log(`     镜像：硬链接 ${mirror.linked} 份（建链接失败 ${mirror.failed} 份）`);
  console.log(`     统计落盘目录（临时）：${dataDir}`);

  const total = listSessionFiles(realHome, windowStart).length;
  console.log(`     窗口内（mtime ≥ 窗口起点）的会话文件：${total}`);

  // ① 首次建库
  const t1 = Date.now();
  const r1 = await scanDailyStats({ dataDir, dshHome: mirror.home, log });
  const ms1 = Date.now() - t1;
  console.log('');
  console.log(`     [1] 首次建库：${ms1} ms`
    + `（枚举 ${r1.filesTotal} 个窗口内文件，解压扫描 ${r1.filesScanned} 个，新增 ${r1.callsCounted} 次调用，读失败 ${r1.readErrors} 个）`);

  // ② 增量：没有变化
  const t2 = Date.now();
  const r2 = await scanDailyStats({ dataDir, dshHome: mirror.home, log });
  const ms2 = Date.now() - t2;
  console.log(`     [2] 第二次增量（无变化）：${ms2} ms`
    + `（枚举 ${r2.filesTotal} 个，扫描 ${r2.filesScanned} 个，新增 ${r2.callsCounted} 次）`);

  // ③ 增量：有少量变化 —— 把最近改动的几个会话换成**独立副本**再追加事件。
  const windowFiles = mirror.candidates
    .filter((c) => c.mtime >= windowStart)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 3);
  for (const c of windowFiles) {
    try {
      fs.unlinkSync(c.dst);          // 删掉硬链接，换成独立副本
      fs.copyFileSync(c.src, c.dst);  // ★ 改的是副本，真机那份一个字都不碰
    } catch { /* 换不成就跳过这个 */ }
  }
  for (const c of windowFiles) {
    try {
      const lines = [];
      for (let i = 0; i < 5; i += 1) lines.push(toolCall(Date.now(), 'ops_bash'));
      appendSession(c.dst, lines);
    } catch { /* 追加失败就跳过 */ }
  }
  const t3 = Date.now();
  const r3 = await scanDailyStats({ dataDir, dshHome: mirror.home, log });
  const ms3 = Date.now() - t3;
  console.log(`     [3] 第二次增量（少量变化：${windowFiles.length} 个会话有新事件）：${ms3} ms`
    + `（枚举 ${r3.filesTotal} 个，扫描 ${r3.filesScanned} 个，新增 ${r3.callsCounted} 次）`);

  const store = loadStore(dataDir, log);
  console.log('');
  console.log(`     书签条数 = ${Object.keys(store.bookmarks).length}`);
  console.log(`     统计文件字节数 = ${fs.statSync(path.join(dataDir, STATS_DAILY_FILE)).size}`);
  console.log(`     记了几天 = ${Object.keys(store.days).length}（窗口 ${DEFAULT_WINDOW_DAYS} 天）`);

  fs.rmSync(mirror.root, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}
