#!/usr/bin/env node
/**
 * scripts/verify-stats-daily.mjs —— 「按天统计」（task-36）的自检。
 *
 * 这条验证证明什么（任务单逐条列的，一条不少）：
 *   ① 首次扫描产出**按天结构**，`days` 里每条的 `tools` 合计等于该条 `calls`；
 *   ② **只保留 10 天**：塞 11 天后第 11 天被裁掉；
 *   ③ **书签生效**：同一个会话连扫两次，第二次的新增计数为 0（不重复计数）；
 *   ④ **增量正确**：会话追加新事件后，只增记增量部分
 *      （「昨天 100 次 + 今天 50 次」⇒ 昨天仍是 100、今天 50）；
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

import {
  DEFAULT_WINDOW_DAYS,
  MAX_WINDOW_DAYS,
  STATS_DAILY_FILE,
  clampWindow,
  createStatsDailyScheduler,
  defaultDshHome,
  getRecentDays,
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
// ★ 夹具里的事件时间一律放在**过去**（真机上的事件一定发生在写入时）。
//   取「今天零点」与「一分钟前」里较晚的那个 ⇒ 一定是今天、且一定是过去。
const TODAY_BASE = Math.max(TODAY_START, NOW - 60_000);
const YESTERDAY_BASE = YESTERDAY_START + 3600_000;   // 昨天 01:00（必定在过去）

/* ───────────────── ① 首次扫描产出按天结构 ───────────────── */

console.log('\n① 首次扫描产出按天结构');
{
  const home = makeTempDir('first');
  const dataDir = makeTempDir('first-data');
  const log = makeLogger();
  // 一个会话：今天 10 次 ops_bash，昨天 1 次 ops_grep。
  const lines = [];
  for (let i = 0; i < 10; i += 1) lines.push(toolCall(TODAY_BASE + i * 1000, 'ops_bash'));
  lines.push(toolCall(YESTERDAY_BASE, 'ops_grep'));
  writeSession(home, 'proj', 'sess-a', lines);

  const result = await scanDailyStats({ dataDir, dshHome: home, log });
  const store = loadStore(dataDir, log);

  check(
    '①-a 首次扫描把 11 次调用都记下来了',
    result.callsCounted === 11,
    11,
    result.callsCounted,
  );
  check(
    '①-b 按天分桶：今天 10 次、昨天 1 次',
    store.days[TODAY]?.calls === 10 && store.days[YESTERDAY]?.calls === 1,
    `今天 10 / 昨天 1`,
    `今天 ${store.days[TODAY]?.calls} / 昨天 ${store.days[YESTERDAY]?.calls}`,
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
    '①-d 工具名分桶正确（今天只有 ops_bash、昨天只有 ops_grep）',
    store.days[TODAY]?.tools?.ops_bash === 10 && store.days[YESTERDAY]?.tools?.ops_grep === 1
      && Object.keys(store.days[TODAY]?.tools || {}).length === 1,
    '今天 {ops_bash:10} / 昨天 {ops_grep:1}',
    `今天 ${JSON.stringify(store.days[TODAY]?.tools)} / 昨天 ${JSON.stringify(store.days[YESTERDAY]?.tools)}`,
  );
  check(
    '①-e 每个会话的「会话数」按天各记 1（不重复计）',
    store.days[TODAY]?.sessions === 1 && store.days[YESTERDAY]?.sessions === 1,
    '今天 1 / 昨天 1',
    `今天 ${store.days[TODAY]?.sessions} / 昨天 ${store.days[YESTERDAY]?.sessions}`,
  );
  check(
    '①-f 书签写进去了（会话键 → 上次读到的事件时间）',
    Object.keys(store.bookmarks).length === 1
      && typeof store.bookmarks['proj/sess-a'] === 'number'
      && store.bookmarks['proj/sess-a'] === TODAY_BASE + 9 * 1000,
    'proj/sess-a → 今天最后一次调用的时间',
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
  const store = loadStore(makeTempDir('prune-empty'));
  for (let i = 0; i < 11; i += 1) {
    const date = shiftDateKey(TODAY, -i);
    store.days[date] = { calls: i + 1, sessions: 1, tools: { ops_bash: i + 1 } };
    store.sessionDays[`proj/sess-${i}`] = [date];
    store.bookmarks[`proj/sess-${i}`] = localDayStartMs(NOW, i) + 1000;
  }
  pruneStore(store, { windowDays: MAX_WINDOW_DAYS, nowMs: NOW });
  const dates = Object.keys(store.days).sort();
  check(
    '②-a 塞 11 天后只剩 10 天',
    dates.length === 10,
    10,
    dates.length,
  );
  check(
    '②-b 被裁掉的是**最老**的那一天',
    !store.days[shiftDateKey(TODAY, -10)] && !!store.days[shiftDateKey(TODAY, -9)],
    '第 11 天（最老）没了，第 10 天还在',
    `最老还在？${!!store.days[shiftDateKey(TODAY, -10)]}`,
  );
  check(
    '②-c 窗口外的会话书签也一起裁掉（否则无限增长）',
    store.bookmarks['proj/sess-10'] === undefined && store.bookmarks['proj/sess-9'] !== undefined,
    'sess-10 的书签没了、sess-9 的还在',
    `sess-10=${store.bookmarks['proj/sess-10']} sess-9=${store.bookmarks['proj/sess-9']}`,
  );
}

/* ───────────────── ③ 书签生效：不重复计数 ───────────────── */

console.log('\n③ 书签生效（同一个会话扫两次不重复计数）');
{
  const home = makeTempDir('bookmark');
  const dataDir = makeTempDir('bookmark-data');
  const log = makeLogger();
  const lines = [];
  for (let i = 0; i < 5; i += 1) lines.push(toolCall(TODAY_BASE + i * 1000, 'ops_bash'));
  const file = writeSession(home, 'proj', 'sess-b', lines);

  const first = await scanDailyStats({ dataDir, dshHome: home, log });
  const afterFirst = loadStore(dataDir, log);

  // ★ 关键：让文件「变新」——追加一条**不是**工具调用的事件（真实世界里的常见情形：
  //   宿主继续写这个会话，但没有新的工具调用）。
  appendSession(file, [otherEvent(TODAY_BASE + 30_000)]);

  const second = await scanDailyStats({ dataDir, dshHome: home, log });
  const afterSecond = loadStore(dataDir, log);

  check(
    '③-a 第一次扫描记了 5 次',
    first.callsCounted === 5 && afterFirst.days[TODAY]?.calls === 5,
    '5 次',
    `首次 ${first.callsCounted} 次，库里 ${afterFirst.days[TODAY]?.calls} 次`,
  );
  check(
    '③-b 第二次扫描**新增计数为 0**（没重复计数）',
    second.callsCounted === 0,
    0,
    second.callsCounted,
  );
  check(
    '③-c 第二次扫描后总数**还是 5**（没翻倍）',
    afterSecond.days[TODAY]?.calls === 5,
    5,
    afterSecond.days[TODAY]?.calls,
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

/* ───────────────── ④ 增量正确：昨天 100 + 今天 50 ───────────────── */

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

  const more = [];
  for (let i = 0; i < 50; i += 1) more.push(toolCall(TODAY_BASE + i * 1000, 'ops_grep'));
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
    '④-b 追加 50 次之后：昨天**仍是 100**（旧的没被重复计入）',
    afterSecond.days[YESTERDAY]?.calls === 100,
    100,
    afterSecond.days[YESTERDAY]?.calls,
  );
  check(
    '④-c 追加 50 次之后：今天**正好 50**（只增记增量）',
    afterSecond.days[TODAY]?.calls === 50,
    50,
    afterSecond.days[TODAY]?.calls,
  );
  check(
    '④-d 本次新增计数 = 50（增量闸按 `time > bookmark` 判的）',
    second.callsCounted === 50,
    50,
    second.callsCounted,
  );
  check(
    '④-e 两天的工具分桶各归各的（昨天 ops_bash、今天 ops_grep）',
    afterSecond.days[YESTERDAY]?.tools?.ops_bash === 100
      && afterSecond.days[TODAY]?.tools?.ops_grep === 50,
    '昨天 {ops_bash:100} / 今天 {ops_grep:50}',
    `昨天 ${JSON.stringify(afterSecond.days[YESTERDAY]?.tools)} / 今天 ${JSON.stringify(afterSecond.days[TODAY]?.tools)}`,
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
  const beforeMidnight = TODAY_START - 1;     // 昨天 23:59:59.999
  const afterMidnight = TODAY_START;          // 今天 00:00:00.000
  writeSession(home, 'proj', 'sess-d', [
    toolCall(beforeMidnight, 'ops_bash'),
    toolCall(afterMidnight, 'ops_bash'),
  ]);

  await scanDailyStats({ dataDir, dshHome: home, log });
  const store = loadStore(dataDir, log);

  check(
    '⑤-a 跨 0 点的两个事件落在**两个不同日期**',
    store.days[YESTERDAY]?.calls === 1 && store.days[TODAY]?.calls === 1,
    `昨天 1 / 今天 1`,
    `昨天 ${store.days[YESTERDAY]?.calls} / 今天 ${store.days[TODAY]?.calls}`,
  );
  check(
    '⑤-b 分桶用的是**本地日期**（不是 UTC）',
    localDateKey(beforeMidnight) === YESTERDAY && localDateKey(afterMidnight) === TODAY,
    `本地：${YESTERDAY} / ${TODAY}`,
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
  // 6 天，每天 10 次（故意跨出 5 天窗口，验证「只取最近 5 天」）。
  for (let d = 5; d >= 0; d -= 1) {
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
    '⑥-b 天轴是「从今天往前数 5 天」（最老一天 = 今天-4，最新一天 = 今天）',
    recent.days[0]?.date === shiftDateKey(TODAY, -4) && recent.days[4]?.date === TODAY,
    `${shiftDateKey(TODAY, -4)} … ${TODAY}`,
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
    !recent.days.some((d) => d.date === shiftDateKey(TODAY, -5)),
    '不含今天-5',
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
  for (let i = 0; i < 3; i += 1) lines.push(toolCall(TODAY_BASE + i * 1000, 'ops_bash'));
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
    store.days[TODAY]?.calls === 3,
    3,
    store.days[TODAY]?.calls,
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
  // 本地今天凌晨 1 点 —— 在 UTC+8 这类时区里，它的 UTC 日期是**昨天**。
  const t = TODAY_START + 3600_000;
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
    '⑨-c recentDateKeys(5) 是「今天往前数 5 天」（从早到晚）',
    JSON.stringify(recentDateKeys(5, NOW)) === JSON.stringify([
      shiftDateKey(TODAY, -4), shiftDateKey(TODAY, -3), shiftDateKey(TODAY, -2), shiftDateKey(TODAY, -1), TODAY,
    ]),
    JSON.stringify([shiftDateKey(TODAY, -4), shiftDateKey(TODAY, -3), shiftDateKey(TODAY, -2), shiftDateKey(TODAY, -1), TODAY]),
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
    toolCall(TODAY_BASE, 'ops_bash'),
    '{ 这行不是合法 JSON',
    '',
    toolCall(TODAY_START + 3600_001, 'ops_grep'),
  ]);
  const result = await scanDailyStats({ dataDir, dshHome: home, log });
  const store = loadStore(dataDir, log);
  check(
    '⑩-a 坏帧被跳过，好的两条都记上了',
    result.callsCounted === 2 && store.days[TODAY]?.calls === 2,
    '2 次',
    `新增 ${result.callsCounted}，库里 ${store.days[TODAY]?.calls}`,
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
  const schedA = createStatsDailyScheduler({ dataDir, dshHome: makeTempDir('timer-home'), log, timers: timersA, now: () => NOW });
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
  fs.writeFileSync(
    path.join(dataDir, STATS_DAILY_FILE),
    JSON.stringify({ version: 1, days: {}, bookmarks: {}, sessionDays: {}, lastRunAt: new Date(NOW).toISOString() }),
    'utf8',
  );
  const schedB = createStatsDailyScheduler({ dataDir, dshHome: makeTempDir('timer-home2'), log, timers: timersB, now: () => NOW });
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
}

/* ───────────────── ⑫ 会话存档全程只读 ───────────────── */

console.log('\n⑫ 会话存档全程只读');
{
  const home = makeTempDir('readonly');
  const dataDir = makeTempDir('readonly-data');
  const log = makeLogger();
  const lines = [];
  for (let i = 0; i < 4; i += 1) lines.push(toolCall(TODAY_BASE + i * 1000, 'ops_bash'));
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
    writeSession(home, 'proj', `sess-${s}`, [toolCall(TODAY_BASE + s * 1000, 'ops_bash')]);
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
