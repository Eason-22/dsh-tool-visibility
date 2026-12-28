#!/usr/bin/env node
/**
 * scripts/verify-stats-daily.mjs —— 「工具调用统计」（task-36，2026-12-10 t24 改名）的自检。
 *
 * ★ 名字说清楚：**扫描是全量的**（每次读窗口内全部会话文件），**结果按天存放**（每天每个工具多少次）。
 *
 * 这条验证证明什么（任务单逐条列的，一条不少）：
 *   ① 首次扫描产出**按天结构**，`days` 里每条的 `tools` 合计等于该条 `calls`；
 *   ② **只保留 10 天**：塞 11 天后第 11 天被裁掉（窗口外的会话活动日也一起裁）；
 *   ③ **每次扫描都是全量**：同一个会话连扫两次，第二次**仍读全部文件**、且不翻倍；
 *   ④ **追加事件后重扫**：数字跟着变（昨天 100 + 更晚的 50 ⇒ 150；**今天**的不记，
 *      第二天补记得回来）；
 *   ⑤ **按本地时区分桶**：构造跨 0 点的两个事件，落在两个不同日期；
 *   ⑥ `getRecentDays(5)` 只返回**最近 5 天**且合计正确；
 *   ⑦ 坏 JSON / 文件不存在 ⇒ **从空开始**，不抛错；
 *   ⑧ **并发保护**：同时调两次扫描，第二次被拒（不许两次同时写盘）。
 *
 * 外加五条守底线的：
 *   ⑨ 分桶用**本地日期**不是 UTC（跨日界那一小时差一天）；
 *   ⑩ 坏帧（解压成功但某一行不是合法 JSON）跳过，不影响其它事件；
 *   ⑪ 定时器：过 0 点 **+10 秒**跑一次；启动补扫 **10 秒**（当天刷过**且上次健康**才不排）；
 *      两个延迟都是 10 秒（2026-12-10 用户拍板「保持一致」）；
 *   ⑫ 会话存档**全程只读**（扫描前后文件的大小 / mtime 一模一样）；
 *   ⑬ 统计文件体积可报，库里**只有结果数据**（没有增量残留字段），窗口外的天会被裁。
 *
 * ★ 后来加的（t13：扫完必须留一条日志，否则查不出「为什么是 0」）：
 *   ⑱ 每次扫描收尾**都**写一条结构化日志（filesTotal / filesScanned / filesSkipped /
 *      readErrors / callsCounted / fullRecompute / daysWithData / windowDays）；
 *      空窗口那次**一眼看出是 0**（不经只有「完成」两个字），正常窗口那次带**非零调用数**；
 *      日志走宿主 logger（info 优先、没有 info 就 warn），**不自己写文件、不加依赖**。
 *
 * ★ 再后来加的（t16：扫出空表要能自愈，不能一整天用空表）：
 *   ⑲ 上次扫描的读数（filesScanned / callsCounted / readErrors / daysWithData / at）落进存储；
 *      启动补扫判据 = 「今天跑过 **且** 上次扫得健康」，不健康（扫了文件却一条没记 / 有读错误 /
 *      压根没记过读数）⇒ 启动后 10 秒**重试一次**（重试就是再全量扫一遍）；同一天最多一次
 *      （lastRetryDay）；首次安装（存储不存在）仍立刻补扫。
 *
 * ★ 最后加的（t17：清掉「按天增量扫描」残留，全量扫描成为唯一路径）：
 *   ⑭ 旧格式存储（带增量书签 / 全局水位线 / 未知字段）**读得进来、不抛错**，写回去是新形状；
 *   ⑮ 全量是唯一路径：库里那笔错的数字被冲掉、窗口内文件**全读**、同一天连扫不翻倍、
 *      删会话数字回落、删除再以新 id 恢复只算一次、扫描中途抛错不落盘。
 *
 * ★ 最新的（t19：多帧 zstd 的根因 + 并发上限）：
 *   ⑳ 会话日志是**上万帧拼起来**的，旧运行时的 zstd 解压**只解第一帧还不报错**
 *      ⇒ 宿主里统计永远 callsCounted=0 而自检永远绿。两处（tool-usage-stats 异步版 /
 *      tool-scan 同步版）都改成「**按帧结构切分 → 逐帧解压 → 逐帧解析**」：
 *      解出一帧就计数、马上丢弃（不拼整份内容，内存峰值几帧 × 117KB），
 *      并且**同时在飞的解压任务硬上限 4**（一次性全帧并发会把 libuv 线程池压垮、
 *      真机上把宿主原生崩了）；单文件帧数/耗时超限就放弃该文件并记日志；
 *      运行时连 zstd 都没有时降级：记一条 warn、跳过文件、插件照常可用。
 *      断言：3 帧文件切出 3 帧且解出全部原文、单帧/坏帧/空文件/可跳过帧、
 *      并发峰值 ≤ 4、超限标 too-many-frames、无 zstd 时降级不崩。
 *
 * ★ 所有落盘测试都在**临时目录**里做，跑完即删；
 *   ★ 性能实测（`--perf`）**只读**真机会话目录：它用**硬链接**在临时目录里造一份
 *     镜像（内容一模一样、文件数一模一样），要追加事件的那几份改成**独立副本**再改 ——
 *     真机那份一个字都不碰。
 *
 * ── 按天窗口的口径 ──────────────────────────────────────────────────────
 *   ★ **不含当天**：今天还没过完，这一天的数据永远是不完整的 ⇒ 窗口 = 「从昨天往前数 N 天」，
 *     最后一天永远是**昨天**。所以夹具里落在**今天**的事件一律**不该**被记进 `days`；
 *     第二天（它变成「昨天」）由下一次**全量扫描**补记进来。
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
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_WINDOW_DAYS,
  MAX_WINDOW_DAYS,
  LEGACY_STATS_FILE,
  TOOL_USAGE_STATS_FILE,
  STORE_VERSION,
  clampWindow,
  createToolUsageStatsScheduler,
  defaultDshHome,
  getRecentDays,
  getScanProgress,
  isLastScanHealthy,
  listSessionFiles,
  loadStore,
  localDateKey,
  localDayStartMs,
  msUntilNextLocalMidnight,
  normalizeStore,
  planStartupCatchup,
  pruneStore,
  ranRetryToday,
  readSessionCalls,
  recentDateKeys,
  scanToolUsage,
  shiftDateKey,
  summarizeStore,
} from '../lib/tool-usage-stats.js';

// ★ 代理工具名从 lib/policy.js import（**测试里不抄第二遍字面量** —— 单一真相）。
import { PROXY_TOOL_NAME } from '../lib/policy.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-stats-daily.mjs' });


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
const SELF_PATH = fileURLToPath(import.meta.url);
const SELF_SOURCE = fs.readFileSync(SELF_PATH, 'utf8');
// ★ 仓库根按**脚本自身位置**算（import.meta.url），不按 cwd —— 否则从别的目录跑就会解析错。
const REPO_ROOT = path.resolve(path.dirname(SELF_PATH), '..');

/* ───────────────────────── 小工具 ───────────────────────── */

function makeTempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-tool-usage-${tag}-`));
}

function makeLogger() {
  const warnings = [];
  const infos = [];
  return {
    warnings,
    infos,
    warn: (message) => { warnings.push(String(message)); },
    info: (message) => { infos.push(String(message)); },
    debug: () => {},
  };
}

/**
 * 只给 warn、**没有 info** 的 logger（验证「info 优先、没有 info 就用 warn」）。
 */
function makeWarnOnlyLogger() {
  const warnings = [];
  return {
    warnings,
    warn: (message) => { warnings.push(String(message)); },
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

  const result = await scanToolUsage({ dataDir, dshHome: home, log });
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
    '①-f 会话活动日写进去了（sessionDays：每个会话在窗口内有活动的日子；不含今天）',
    JSON.stringify(store.sessionDays['proj/sess-a']) === JSON.stringify([DAY2, YESTERDAY]),
    `proj/sess-a → ["${DAY2}","${YESTERDAY}"]`,
    JSON.stringify(store.sessionDays),
  );
  check(
    '①-f2 库里**没有增量残留字段**（书签 / 水位线都不该再出现）',
    !('bookmarks' in store) && !('lastScanStartedAt' in store),
    '没有 bookmarks / lastScanStartedAt',
    Object.keys(store).join(','),
  );
  check(
    '①-g 统计文件落在 <dataDir>/tool-usage-stats.json',
    fs.existsSync(path.join(dataDir, TOOL_USAGE_STATS_FILE)),
    '文件存在',
    fs.existsSync(path.join(dataDir, TOOL_USAGE_STATS_FILE)) ? '存在' : '不存在',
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
  }
  // 再塞一个**今天**（窗口不含当天 ⇒ 应当被裁掉）。
  store.days[TODAY] = { calls: 99, sessions: 1, tools: { ops_bash: 99 } };
  store.sessionDays['proj/sess-today'] = [TODAY];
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
    '②-c 窗口外的会话活动日也一起裁掉（sessionDays 不留窗口外的天，否则无限增长）',
    !('proj/sess-10' in store.sessionDays)
      && JSON.stringify(store.sessionDays['proj/sess-9']) === JSON.stringify([shiftDateKey(TODAY, -10)])
      && !('proj/sess-today' in store.sessionDays),
    'sess-10（最老）与 sess-today（今天）整条没了、sess-9 的还在',
    `keys=${Object.keys(store.sessionDays).join(',')}`,
  );
  fs.rmSync(pruneDir, { recursive: true, force: true });
}

/* ───────────────── ③ 全量扫描：连扫两次仍读全部文件、不翻倍 ───────────────── */

console.log('\n③ 全量扫描：同一个会话连扫两次，第二次**仍读全部文件**且不翻倍');
{
  const home = makeTempDir('rescan');
  const dataDir = makeTempDir('rescan-data');
  const log = makeLogger();
  const lines = [];
  for (let i = 0; i < 5; i += 1) lines.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  const file = writeSession(home, 'proj', 'sess-b', lines);

  const first = await scanToolUsage({ dataDir, dshHome: home, log });
  const afterFirst = loadStore(dataDir, log);

  // ★ 让文件「变新」——追加一条**不是**工具调用的事件（真实世界里的常见情形：
  //   宿主继续写这个会话，但没有新的工具调用）。以前这种文件会被书签 / 水位线跳过。
  appendSession(file, [otherEvent(YESTERDAY_BASE + 30_000)]);

  const second = await scanToolUsage({ dataDir, dshHome: home, log });
  const afterSecond = loadStore(dataDir, log);

  check(
    '③-a 第一次扫描记了 5 次',
    first.callsCounted === 5 && afterFirst.days[YESTERDAY]?.calls === 5,
    '5 次',
    `首次 ${first.callsCounted} 次，库里 ${afterFirst.days[YESTERDAY]?.calls} 次`,
  );
  check(
    '③-b 第二次扫描**仍然读了全部文件**（不再有书签 / 水位线能让它跳过）',
    second.filesScanned === 1 && second.filesTotal === 1 && second.filesSkipped === 0,
    '1/1 个文件都读、跳过 0 个',
    `读了 ${second.filesScanned}/${second.filesTotal}，跳过 ${second.filesSkipped}`,
  );
  check(
    '③-c 第二次把同一批 5 次**重新算了一遍**（全量：本次读数就是总量，不是「新增 0」）',
    second.callsCounted === 5,
    5,
    second.callsCounted,
  );
  check(
    '③-d 连扫两次后按天表**还是 5**（每次都从零重建 ⇒ 不会翻倍）',
    afterSecond.days[YESTERDAY]?.calls === 5 && afterSecond.totalCalls === 5,
    '昨天 5 次 / 总计 5 次',
    `昨天 ${afterSecond.days[YESTERDAY]?.calls} / 总计 ${afterSecond.totalCalls}`,
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ④ 追加事件后重扫：数字跟着变、旧的不翻倍 ───────────────── */

console.log('\n④ 追加事件后重扫（全量重算：昨天的 100 + 更晚的 50，今天的 50 不算）');
{
  const home = makeTempDir('delta');
  const dataDir = makeTempDir('delta-data');
  const log = makeLogger();
  const lines = [];
  for (let i = 0; i < 100; i += 1) lines.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  const file = writeSession(home, 'proj', 'sess-c', lines);

  await scanToolUsage({ dataDir, dshHome: home, log });
  const afterFirst = loadStore(dataDir, log);

  // 追加两批：
  //   ① 昨天**更晚**的 50 次（还在窗口内 ⇒ 会被算进昨天）；
  //   ② **今天**的 50 次（窗口不含当天 ⇒ 不记；第二天变成昨天后才补记进来）。
  const more = [];
  for (let i = 0; i < 50; i += 1) more.push(toolCall(YESTERDAY_BASE + 3600_000 + i * 1000, 'ops_grep'));
  for (let i = 0; i < 50; i += 1) more.push(toolCall(TODAY_BASE + i * 1000, 'ops_bash'));
  appendSession(file, more);

  const second = await scanToolUsage({ dataDir, dshHome: home, log });
  const afterSecond = loadStore(dataDir, log);

  check(
    '④-a 第一次扫描：昨天 100 次、今天 0 次',
    afterFirst.days[YESTERDAY]?.calls === 100 && (afterFirst.days[TODAY]?.calls || 0) === 0,
    '昨天 100 / 今天 0',
    `昨天 ${afterFirst.days[YESTERDAY]?.calls} / 今天 ${afterFirst.days[TODAY]?.calls}`,
  );
  check(
    '④-b 追加之后：昨天是 **150**（旧的 100 没被重复计入 —— 从零重建）',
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
    '④-d 本次读到的调用数 = 150（全量重算：窗口内全部调用，不是「新增 50」）',
    second.callsCounted === 150 && second.filesScanned === 1,
    '150（1 个文件）',
    `${second.callsCounted}（${second.filesScanned} 个文件）`,
  );
  check(
    '④-e 工具分桶各归各的（昨天 ops_bash 100 + ops_grep 50）',
    afterSecond.days[YESTERDAY]?.tools?.ops_bash === 100
      && afterSecond.days[YESTERDAY]?.tools?.ops_grep === 50,
    '昨天 {ops_bash:100, ops_grep:50}',
    `昨天 ${JSON.stringify(afterSecond.days[YESTERDAY]?.tools)}`,
  );

  // ④-f 模拟「第二天」：今天变成昨天 ⇒ 今天那 50 次必须**补记**进来。
  //   ★ **不许改会话文件的 mtime**（那只是把洞盖住，不是修好）：真机上文件的 mtime
  //     就是它最后一次被写的时间，所以这里必须原样交给扫描器。
  const tomorrowMs = localDayStartMs(NOW, -1) + 3600_000;    // 明天 01:00
  const mtimeBefore = fs.statSync(file).mtimeMs;
  const third = await scanToolUsage({ dataDir, dshHome: home, log, nowMs: tomorrowMs });
  const afterThird = loadStore(dataDir, log);
  check(
    '④-f 到了第二天，今天的 50 次**补记进**那一天（没被任何残留状态跳过）',
    third.fullRecompute === true && afterThird.days[TODAY]?.calls === 50,
    '50 次',
    `全量重算=${third.fullRecompute}，库里 ${afterThird.days[TODAY]?.calls}`,
  );
  check(
    '④-g 会话文件的 mtime **一个字节都没动**（不许靠改 mtime 把洞盖住）',
    fs.statSync(file).mtimeMs === mtimeBefore,
    'mtime 不变',
    `扫之前 ${mtimeBefore} / 扫之后 ${fs.statSync(file).mtimeMs}`,
  );
  check(
    '④-h 本自检脚本里**没有**用改 mtime 的手段（`fs.utime` + `sSync` 拼起来查，避开自命中）',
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

  await scanToolUsage({ dataDir, dshHome: home, log });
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
  await scanToolUsage({ dataDir, dshHome: home, log });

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
    fs.writeFileSync(path.join(dataDir, TOOL_USAGE_STATS_FILE), '{ 这不是 JSON', 'utf8');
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
  const first = scanToolUsage({ dataDir, dshHome: home, log });
  const second = scanToolUsage({ dataDir, dshHome: home, log });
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
  await scanToolUsage({ dataDir, dshHome: home, log });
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
  const result = await scanToolUsage({ dataDir, dshHome: home, log });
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

console.log('\n⑪ 定时器（过 0 点 +10 秒 / 启动补扫 10 秒 —— 用户拍板「保持一致」）');
{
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

  // ① 首次安装（存储文件不存在）⇒ 排一个 **10 秒** 的启动补扫 + 一个「到 0 点 + 10 秒」的定时器。
  const dataDirA = makeTempDir('timer');
  const timersA = makeFakeTimers();
  const timerHomeA = makeTempDir('timer-home');
  const schedA = createToolUsageStatsScheduler({ dataDir: dataDirA, dshHome: timerHomeA, log, timers: timersA, now: () => NOW });
  schedA.start();
  const catchupA = timersA.scheduled.find((s) => s.delay === 10_000);
  const midnightA = timersA.scheduled.find((s) => s.delay === msUntilNextLocalMidnight(NOW) + 10_000);
  check(
    '⑪-a **首次安装**（存储文件不存在）⇒ 排了启动补扫，延迟是 **10 秒**',
    !!catchupA && catchupA.delay === 10 * 1000,
    '一个 10000 ms 的定时器',
    timersA.scheduled.map((s) => s.delay).join(','),
  );
  check(
    '⑪-b 过 0 点那次也排了，延迟是「到 0 点的毫秒数 + **10 秒**」（两个延迟一致）',
    !!midnightA && midnightA.delay === msUntilNextLocalMidnight(NOW) + 10 * 1000,
    `${msUntilNextLocalMidnight(NOW) + 10_000} ms`,
    timersA.scheduled.map((s) => s.delay).join(','),
  );
  schedA.stop();

  // ② 当天**已经刷过且健康** ⇒ 不该排补扫（只剩 0 点那个定时器）。
  const dataDirB = makeTempDir('timer-data2');
  const timersB = makeFakeTimers();
  const timerHomeB = makeTempDir('timer-home2');
  fs.writeFileSync(
    path.join(dataDirB, TOOL_USAGE_STATS_FILE),
    JSON.stringify({
      version: 2,
      days: { [YESTERDAY]: { calls: 500, sessions: 1, tools: { ops_bash: 500 } } },
      sessionDays: { 'proj/sess-a': [YESTERDAY] },
      lastRunAt: new Date(NOW).toISOString(),
      totalCalls: 500,
      lastScan: {
        at: new Date(NOW).toISOString(),
        filesTotal: 100,
        filesScanned: 100,
        filesSkipped: 0,
        readErrors: 0,
        callsCounted: 500,
        fullRecompute: true,
        daysWithData: 1,
      },
    }),
    'utf8',
  );
  const schedB = createToolUsageStatsScheduler({ dataDir: dataDirB, dshHome: timerHomeB, log, timers: timersB, now: () => NOW });
  schedB.start();
  check(
    '⑪-c 当天已经刷过**且上次健康** ⇒ **不排**启动补扫（只剩 0 点那个 10 秒定时器）',
    timersB.scheduled.length === 1 && timersB.scheduled[0].delay === msUntilNextLocalMidnight(NOW) + 10_000,
    '只有 1 个定时器（0 点那次）',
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
  fs.rmSync(dataDirA, { recursive: true, force: true });
  fs.rmSync(dataDirB, { recursive: true, force: true });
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
  await scanToolUsage({ dataDir, dshHome: home, log });
  await scanToolUsage({ dataDir, dshHome: home, log });
  const after = snapshotTree(path.join(home, 'sessions'));
  check(
    '⑫-a 扫两遍之后，会话目录的**大小与 mtime 一个字节都没变**',
    before === after,
    '完全一致',
    before === after ? '完全一致' : `变了：\n--- 前 ---\n${before}\n--- 后 ---\n${after}`,
  );
  check(
    '⑫-b 统计文件写在 <dataDir>，不在会话目录里',
    fs.existsSync(path.join(dataDir, TOOL_USAGE_STATS_FILE))
      && !fs.existsSync(path.join(home, 'sessions', TOOL_USAGE_STATS_FILE)),
    '写在 dataDir',
    fs.existsSync(path.join(dataDir, TOOL_USAGE_STATS_FILE)) ? '写在 dataDir' : '没写',
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ⑬ 统计文件体积 + 窗口外裁剪 ───────────────── */

console.log('\n⑬ 统计文件体积可报，且库里只有结果数据（没有增量残留字段）');
{
  const home = makeTempDir('bm-size');
  const dataDir = makeTempDir('bm-size-data');
  const log = makeLogger();
  for (let s = 0; s < 5; s += 1) {
    writeSession(home, 'proj', `sess-${s}`, [toolCall(YESTERDAY_BASE + s * 1000, 'ops_bash')]);
  }
  await scanToolUsage({ dataDir, dshHome: home, log });
  const raw = fs.readFileSync(path.join(dataDir, TOOL_USAGE_STATS_FILE), 'utf8');
  const onDisk = JSON.parse(raw);
  const store = loadStore(dataDir, log);
  console.log(`     会话条数 = ${Object.keys(store.sessionDays).length}，统计文件字节数 = ${raw.length}`);
  check(
    '⑬-a 统计文件不大（5 个会话 ⇒ 不到 4 KB）',
    raw.length < 4096,
    '< 4096 字节',
    `${raw.length} 字节`,
  );
  check(
    '⑬-b 落盘文件里**没有增量残留字段**（只有按天结果 + 会话活动日 + 自愈读数）',
    !('bookmarks' in onDisk)
      && !('lastScanStartedAt' in onDisk)
      && typeof onDisk.days === 'object'
      && typeof onDisk.sessionDays === 'object'
      && typeof onDisk.lastScan === 'object',
    '没有 bookmarks / lastScanStartedAt，其余都在',
    Object.keys(onDisk).join(','),
  );
  // ★ 窗口外的天：pruneStore 必须把它裁掉（不靠扫描路径，纯裁剪函数）。
  const stale30 = shiftDateKey(TODAY, -30);
  const fake = {
    windowDays: 3,
    days: {
      [stale30]: { calls: 7, sessions: 1, tools: { ops_bash: 7 } },
      [YESTERDAY]: { calls: 1, sessions: 1, tools: { ops_bash: 1 } },
    },
    sessionDays: { 'proj/old': [stale30], 'proj/new': [stale30, YESTERDAY] },
  };
  pruneStore(fake, { windowDays: 3, nowMs: NOW });
  check(
    '⑬-c pruneStore 把窗口外的天裁掉（days 与 sessionDays 都裁）',
    Object.keys(fake.days).length === 1
      && fake.days[YESTERDAY]?.calls === 1
      && JSON.stringify(fake.sessionDays) === JSON.stringify({ 'proj/new': [YESTERDAY] }),
    'days 只剩昨天；proj/old 整条消失；proj/new 只剩昨天',
    `days=${Object.keys(fake.days).join(',')} sessionDays=${JSON.stringify(fake.sessionDays)}`,
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ⑭ 旧格式存储：读得进来、写回去是新形状 ───────────────── */

console.log('\n⑭ 旧格式存储（t17：残留字段丢掉、不报错、写回新形状）');
{
  const home = makeTempDir('oldstore');
  const dataDir = makeTempDir('oldstore-data');
  const log = makeLogger();
  const lines = [];
  for (let i = 0; i < 10; i += 1) lines.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  writeSession(home, 'proj', 'sess-u', lines);

  // ★ 一份「升级前」的库：版本 2、带增量书签 / 全局水位线、还有一堆认不出的脏东西。
  const TODAY_ISO = new Date(TODAY_START + 1000).toISOString();
  fs.writeFileSync(path.join(dataDir, TOOL_USAGE_STATS_FILE), JSON.stringify({
    version: 2,
    windowDays: DEFAULT_WINDOW_DAYS,
    days: {
      [TODAY]: { calls: 50, sessions: 1, tools: { ops_grep: 50 } },
      [YESTERDAY]: { calls: 10, sessions: 1, tools: { ops_bash: 10 } },
      'not-a-date': { calls: 999, sessions: 9, tools: { bad: 999 } },
    },
    bookmarks: { 'proj/sess-u': TODAY_BASE + 49 * 1000, 'proj/ghost': 12345 },
    sessionDays: { 'proj/sess-u': [YESTERDAY, TODAY], 'proj/ghost': ['1999-01-01'] },
    lastScanStartedAt: TODAY_START + 300_000,
    extraWeirdField: { whatever: true },
    updatedAt: '', lastRunAt: TODAY_ISO,
    scannedFiles: 1, totalCalls: 60,
  }), 'utf8');

  let threw = null;
  let loaded = null;
  try {
    loaded = loadStore(dataDir, log);
  } catch (error) {
    threw = String(error);
  }
  check(
    '⑭-a 旧格式文件**读得进来、不抛错**（昨天的 10 次读得对）',
    threw === null && !!loaded && loaded.days[YESTERDAY]?.calls === 10,
    '不抛错 + 昨天 10 次',
    threw === null ? `昨天 ${loaded?.days?.[YESTERDAY]?.calls}` : `抛出：${threw}`,
  );
  check(
    '⑭-b 读的时候就把残留字段丢掉了（书签 / 水位线 / 未知字段 / 不是日期的键都不在）',
    !('bookmarks' in loaded)
      && !('lastScanStartedAt' in loaded)
      && !('extraWeirdField' in loaded)
      && !('not-a-date' in loaded.days),
    '四个脏东西都不在',
    `keys=${Object.keys(loaded).join(',')} days=${Object.keys(loaded.days).join(',')}`,
  );

  // 扫一次 ⇒ 磁盘上那份被整份重写成新形状。
  await scanToolUsage({ dataDir, dshHome: home, log });
  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, TOOL_USAGE_STATS_FILE), 'utf8'));
  const st = loadStore(dataDir, log);
  check(
    '⑭-c 扫完写回磁盘的是**新形状**：没有残留字段、版本抬到 3',
    !('bookmarks' in onDisk)
      && !('lastScanStartedAt' in onDisk)
      && !('extraWeirdField' in onDisk)
      && onDisk.version === STORE_VERSION,
    `version=${STORE_VERSION}，没有 bookmarks / lastScanStartedAt / extraWeirdField`,
    `version=${onDisk.version}，keys=${Object.keys(onDisk).join(',')}`,
  );
  check(
    '⑭-d 旧库里那笔「今天」与不是日期的脏键都被真实值取代（昨天 10 次、今天没有）',
    st.days[TODAY] === undefined && st.days[YESTERDAY]?.calls === 10 && !('not-a-date' in st.days),
    '昨天 10 / 今天没有 / 脏键没有',
    `昨天 ${st.days[YESTERDAY]?.calls} / 今天 ${st.days[TODAY] ? '有' : '没有'}`,
  );
  check(
    '⑭-e 老库里的幽灵会话（proj/ghost）不会留下（sessionDays 只留真实会话）',
    JSON.stringify(Object.keys(st.sessionDays)) === JSON.stringify(['proj/sess-u']),
    '["proj/sess-u"]',
    JSON.stringify(Object.keys(st.sessionDays)),
  );
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

/* ───────────────── ⑮ 全量是唯一路径（数字自愈、删除/恢复不翻倍） ───────────────── */

console.log('\n⑮ 全量是唯一路径（同一天连扫不翻倍、删会话数字回落、删除再恢复只算一次）');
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

  // ★ 预置一份「昨天写下的库」，里面有三样东西，全量扫描必须全部冲掉：
  //   - 一笔**错的** 999 次（真值只有 15）；
  //   - 复位残留的增量字段：水位线在「明天 0 点」（比所有文件都新）、陈旧书签；
  //   - 一个幽灵会话。
  fs.writeFileSync(path.join(dataDir, TOOL_USAGE_STATS_FILE), JSON.stringify({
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

  const first = await scanToolUsage({ dataDir, dshHome: home, log });
  const st1 = loadStore(dataDir, log);
  check(
    '⑮-a 扫描把库里那笔错的 999 冲掉，数字回到真实值（14+1=15）',
    first.fullRecompute === true && st1.days[YESTERDAY]?.calls === 15,
    '15 次（10 + 5）',
    `全量重算=${first.fullRecompute}，库里 ${st1.days[YESTERDAY]?.calls}`,
  );
  check(
    '⑮-b **所有**窗口内的会话文件都被读了 —— 连「库里有水位线在将来 + 陈旧书签」的 sess-x 也读了',
    first.filesScanned === 2
      && first.filesTotal === 2
      && first.filesSkipped === 0
      && st1.days[YESTERDAY]?.tools?.ops_bash === 10,
    '2 个文件都读、跳过 0 个；sess-x 的 10 次 ops_bash 计进来了',
    `读了 ${first.filesScanned}/${first.filesTotal}，跳过 ${first.filesSkipped}；昨天 ops_bash = ${st1.days[YESTERDAY]?.tools?.ops_bash}`,
  );
  check(
    '⑮-c 残留字段**没有写回**（书签 / 水位线 / 幽灵会话都没了）',
    !('bookmarks' in st1)
      && !('lastScanStartedAt' in st1)
      && !('proj/ghost' in st1.sessionDays)
      && Object.keys(st1.sessionDays).length === 2,
    '没有 bookmarks / lastScanStartedAt，sessionDays 只有两个真实会话',
    `keys=${Object.keys(st1).join(',')} sessionDays=${Object.keys(st1.sessionDays).join(',')}`,
  );

  // ② 同一天再扫（会话追加了 5 次）⇒ **仍然是全量**：数字 = 10 + 5 + 5 = 20（不是 40）。
  const more = [];
  for (let i = 0; i < 5; i += 1) more.push(toolCall(YESTERDAY_BASE + 10_000 + i * 1000, 'ops_bash'));
  appendSession(path.join(home, 'sessions', 'proj', 'sess-x', 'session.v4.jsonl.zstd'), more);
  const second = await scanToolUsage({ dataDir, dshHome: home, log });
  const st2 = loadStore(dataDir, log);
  check(
    '⑮-d 同一天第二次扫描**仍是全量**（不清空重算就会翻倍；这里是 20 不是 40）',
    second.fullRecompute === true
      && st2.days[YESTERDAY]?.calls === 20
      && second.filesScanned === 2,
    '20 次（10 + 5 + 5），2 个文件都读',
    `全量重算=${second.fullRecompute}，读了 ${second.filesScanned} 个，库里 ${st2.days[YESTERDAY]?.calls}`,
  );

  // ③ 删掉一个会话文件 ⇒ 下一次扫描后，那部分调用数相应减少。
  fs.rmSync(path.join(home, 'sessions', 'proj', 'sess-y'), { recursive: true, force: true });
  const third = await scanToolUsage({ dataDir, dshHome: home, log });
  const st3 = loadStore(dataDir, log);
  check(
    '⑮-e 删掉一个会话文件后再扫 ⇒ 那部分调用数**相应减少**（数字回到真实值）',
    third.fullRecompute === true && st3.days[YESTERDAY]?.calls === 15 && third.filesScanned === 1,
    '15 次（被删那个会话的 5 次没了）',
    `全量重算=${third.fullRecompute}，读了 ${third.filesScanned} 个，库里 ${st3.days[YESTERDAY]?.calls}`,
  );

  // ④ 删掉的会话以**新会话 id** 恢复 ⇒ 同一批调用只算一次（不翻倍）。
  const restored = [];
  for (let i = 0; i < 15; i += 1) restored.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  fs.rmSync(path.join(home, 'sessions', 'proj', 'sess-x'), { recursive: true, force: true });
  writeSession(home, 'proj', 'sess-x2', restored);
  const fourth = await scanToolUsage({ dataDir, dshHome: home, log });
  const st4 = loadStore(dataDir, log);
  check(
    '⑮-f 会话删掉再以**新会话 id** 恢复，扫描后同一批调用**只算一次**（不翻倍）',
    fourth.fullRecompute === true && st4.days[YESTERDAY]?.calls === 15,
    '15 次（不是 30）',
    `全量重算=${fourth.fullRecompute}，库里 ${st4.days[YESTERDAY]?.calls}`,
  );

  // ⑤ 扫描中途抛错 ⇒ **不落盘**，上一次的库原样还能用。
  const beforeFail = fs.readFileSync(path.join(dataDir, TOOL_USAGE_STATS_FILE), 'utf8');
  let threw = null;
  try {
    // 故意给一个非法 dshHome ⇒ 扫描在列文件那一步就抛错（库已经清空、但还没写盘）
    await scanToolUsage({ dataDir, dshHome: 12345, log, nowMs: localDayStartMs(NOW, -3) + 3600_000 });
  } catch (error) {
    threw = error;
  }
  const afterFail = fs.readFileSync(path.join(dataDir, TOOL_USAGE_STATS_FILE), 'utf8');
  const st5 = loadStore(dataDir, log);
  check(
    '⑮-g 扫描中途抛错 ⇒ **不落盘**（上一次的库原样还在，下次启动还能用）',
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
  const implPath = path.join(mutantLib, 'tool-usage-stats.js');
  const copyPath = path.join(mutantScripts, 'verify-stats-daily.mjs');
  // ★ t28：把**整个 lib/** 拷过去（不是只拷 tool-usage-stats.js）——
  //   副本里的自检还要 import ../lib/tool-scan.js（⑳ 段用它验同步版那条路），
  //   只拷一个文件的话副本会在 ⑳ 段之前就崩掉 ⇒ 后面的断言根本跑不到。
  fs.cpSync(path.join(repoRoot, 'lib'), mutantLib, { recursive: true });
  fs.copyFileSync(path.join(scriptsDir, 'verify-stats-daily.mjs'), copyPath);

  /**
   * 在**副本**上把实现改坏、跑副本的断言 ⇒ 仓里的实现一个字节都不动。
   * @param {string} label 断言名
   * @param {string} needle 要改掉的原文
   * @param {string} replacement 改成什么
   * @param {string} expectLabel 变异后必须变红的那条断言
   * @param {string} [targetFile] 要改哪个文件（默认 = lib/tool-usage-stats.js）
   */
  const runMutant = (label, needle, replacement, expectLabel, targetFile = implPath) => {
    const orig = fs.readFileSync(targetFile, 'utf8');
    const mutated = orig.replace(needle, replacement);
    if (mutated === orig) {
      check(
        label,
        false,
        `变异后「${expectLabel}…」必须变红`,
        '没找到变异点（实现的形状变了 ⇒ 请同步更新这条变异自测）',
      );
      return;
    }
    fs.writeFileSync(targetFile, mutated);
    const res = spawnSync(process.execPath, [copyPath], {
              windowsHide: true,encoding: 'utf8',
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
      red ? `该断言已变红（咬住了；副本退出码 ${res.status}）` : `该断言仍是绿的（没咬住）：${hit || '（没找到该行）'}`,
    );
    fs.writeFileSync(targetFile, orig);   // 还原副本，下一个变异重新改
  };

  // ★ t17：把「每次扫描都从零重建」拿掉 ⇒ ⑮-d 必须变红（同一天第二次扫描会翻倍成 40）。
  runMutant(
    '⑯-a 去掉「每次扫描清空 days / sessionDays」⇒ ⑮-d 必须变红（会翻倍）',
    '    store.days = {};\n    store.sessionDays = {};\n',
    '',
    '⑮-d 同一天第二次扫描',
  );
  // ★ 扫描只读第一个文件（「偷懒」的写法）⇒ ⑮-b 必须变红（窗口内文件必须**全读**）。
  runMutant(
    '⑯-b 只读第一个会话文件 ⇒ ⑮-b 必须变红（全量必须读全部窗口内文件）',
    '    const files = listSessionFiles(dshHome, windowStartMs);',
    '    const files = listSessionFiles(dshHome, windowStartMs).slice(0, 1);',
    '⑮-b **所有**窗口内的会话文件',
  );
  // ★ t13：日志这两条也要真的咬得住 —— 把「扫完写日志」整条去掉 ⇒ ⑱-a 必须变红。
  runMutant(
    '⑯-c 去掉扫描收尾那条日志 ⇒ ⑱-a 必须变红',
    '    logScanSummary(log, {',
    '    if (false) logScanSummary(log, {',
    '⑱-a 空窗口扫描',
  );
  // ★ 把「空结果」的判据写死成 false（永远说「有数据」）⇒ ⑱-c 必须变红。
  runMutant(
    '⑯-d 把「空结果」判据写死成 false ⇒ ⑱-c 必须变红',
    'const empty = daysWithData === 0;',
    'const empty = false;',
    '⑱-c 空窗口那条日志',
  );
  // ★ t16：自愈那两条闸也要真的咬得住。
  //   去掉「同一天最多重试一次」的闸 ⇒ ⑲-h 必须变红（重试过还会再排）。
  runMutant(
    '⑯-e 去掉「同一天最多重试一次」的闸 ⇒ ⑲-h 必须变红',
    'if (ranRetryToday(store, nowMs)) {',
    'if (false) {',
    '⑲-h 同一天已经重试过',
  );
  // ★ 不把「今天重试过」记下来 ⇒ ⑲-p 必须变红（每次启动都会重扫）。
  runMutant(
    '⑯-f 不记「今天重试过」⇒ ⑲-p 必须变红',
    "    if (plan.reason === 'unhealthy-last-scan') markRetryAttempt(dataDir, log, now());",
    '    if (false) markRetryAttempt(dataDir, log, now());',
    '⑲-p 「今天重试过」',
  );
  // ★★ t28：**多帧那两条路**也必须真的咬得住 ——
  //   把「按帧结构切分」改回「**整份一次性交给运行时解压**」（t19 修掉的老实现形状）。
  //   ★★ 注意：在**命令行的 Node** 上这个变异只让 `frames` 变 1，**调用数还是 6**（Node 能解多帧）
  //     ⇒ 老断言（⑳-c / ⑳-e）**咬不住**它 —— 这正是 t28 说的盲区。
  //     ⇒ 真正抓住它的是 ⑳-p…⑳-s 那组「**坏运行时**」断言（模拟只解第一帧的老运行时）。
  runMutant(
    '⑯-g 异步版改回「整份一次性交给运行时解压」⇒ ⑳-q 必须变红（只解第一帧的老运行时下只读到 3 次）',
    '  const { frames } = splitZstdFrames(buf);',
    '  const { frames } = { frames: [[0, buf.length]] };   // 变异：整份当成一帧',
    '⑳-q **坏运行时**（只解第一帧）下 readSessionCalls',
  );
  // ★ 同步版（lib/tool-scan.js）那条路同理 —— 它也必须不依赖运行时的多帧能力。
  runMutant(
    '⑯-h 同步版改回「整份一次性交给运行时解压」⇒ ⑳-s 必须变红（同步版也只解出第一帧）',
    '  const { frames } = splitZstdFrames(buf)',
    '  const { frames } = { frames: [[0, buf.length]] }   // 变异：整份当成一帧',
    '⑳-s **坏运行时**下同步版（lib/tool-scan.js）',
    path.join(mutantLib, 'tool-scan.js'),
  );
  // ★ 2026-12-11（bug 1）：代理调用那条新路也要真的咬得住 ——
  //   把「代理调用也给真实工具记一笔」拿掉 ⇒ ㉒-a 必须变红。
  runMutant(
    '⑯-i 去掉「代理调用也给真实工具记一笔」⇒ ㉒-a 必须变红（真实工具又不算到自己头上）',
    '    if (name === PROXY_TOOL_NAME) {',
    '    if (false) {',
    '㉒-a 代理调用：代理工具与被代理的真实工具**各记一笔**',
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
  const scanPromise = scanToolUsage({ dataDir, dshHome: home, log, concurrency: 6 });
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
  const rejected = await scanToolUsage({ dataDir, dshHome: home, log, concurrency: 6 });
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

/* ───────────────── ⑱ 每次扫描收尾都留一条日志（t13） ───────────────── */

console.log('\n⑱ 每次扫描收尾都写一条结构化日志（扫了多少 / 记了多少 / 为什么是 0）');
{
  // ① 空窗口：一个会话文件都没有 ⇒ 这次就是「扫出来是 0」。
  //   ★ 真机上出现过「scannedFiles 有数、按天表全空、totalCalls=0」却查不出原因的那次，
  //     就是缺这一条日志 —— 所以空结果这一路必须有断言盯着。
  const emptyHome = makeTempDir('log-empty-home');
  const emptyData = makeTempDir('log-empty-data');
  const emptyLog = makeLogger();
  await scanToolUsage({ dataDir: emptyData, dshHome: emptyHome, log: emptyLog });
  const emptyText = emptyLog.infos.join('\n');
  check(
    '⑱-a 空窗口扫描**也写了一条日志**（不许一声不响）',
    emptyLog.infos.length === 1 && emptyLog.warnings.length === 0,
    '恰好 1 条 info、0 条 warn',
    `info=${emptyLog.infos.length} / warn=${emptyLog.warnings.length}`,
  );
  check(
    '⑱-b 空窗口那条日志里**文件数与调用数两个数字都在**（扫了 0 个、记了 0 次）',
    /filesScanned=0(\s|$)/.test(emptyText) && /callsCounted=0(\s|$)/.test(emptyText),
    '带 filesScanned=0 与 callsCounted=0',
    emptyText,
  );
  check(
    '⑱-c 空窗口那条日志**一眼看得出是 0**（有「空结果」这类话，不是只写「完成」）',
    emptyText.includes('空结果') && emptyText.includes('没有任何有数据的天'),
    '含「空结果」与「没有任何有数据的天」',
    emptyText,
  );
  check(
    '⑱-d 日志是**结构化**的：八个字段一个不少',
    ['filesTotal=', 'filesScanned=', 'filesSkipped=', 'readErrors=', 'callsCounted=',
      'fullRecompute=', 'daysWithData=', 'windowDays='].every((key) => emptyText.includes(key)),
    '八个字段都在',
    emptyText,
  );

  // ② 正常窗口：11 次调用（昨天 10 + 前天 1）⇒ 日志里必须带**非零**调用数与有数据天数。
  const home = makeTempDir('log-home');
  const dataDir = makeTempDir('log-data');
  const log = makeLogger();
  const lines = [];
  for (let i = 0; i < 10; i += 1) lines.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  lines.push(toolCall(DAY2_BASE, 'ops_grep'));
  writeSession(home, 'proj', 'sess-log', lines);
  const result = await scanToolUsage({ dataDir, dshHome: home, log });
  const text = log.infos.join('\n');
  check(
    '⑱-e 正常窗口扫描的日志带**非零调用数**（数字与扫描结果一致）',
    result.callsCounted > 0 && text.includes(`callsCounted=${result.callsCounted}`),
    `含 callsCounted=${result.callsCounted}（非零）`,
    text,
  );
  check(
    '⑱-f 正常窗口扫描的日志带「窗口内有几天非零」（daysWithData=2/10）',
    text.includes('daysWithData=2/10'),
    'daysWithData=2/10',
    text,
  );
  check(
    '⑱-g 正常窗口扫描的日志**不**说「空结果」（有数据就不许误报成 0）',
    !text.includes('空结果'),
    '不含「空结果」',
    text,
  );

  // ③ 宿主只给了 warn（没有 info）⇒ 日志**改用 warn**，不许丢、不许抛。
  const warnHome = makeTempDir('log-warn-home');
  const warnData = makeTempDir('log-warn-data');
  const warnLog = makeWarnOnlyLogger();
  let threw = null;
  try {
    await scanToolUsage({ dataDir: warnData, dshHome: warnHome, log: warnLog });
  } catch (error) {
    threw = String(error);
  }
  check(
    '⑱-h 宿主只有 warn（没有 info）⇒ 日志落到 warn 里，且不抛错',
    threw === null && warnLog.warnings.some((m) => m.includes('callsCounted=')),
    'warn 里有结构化日志、无异常',
    threw === null ? warnLog.warnings.join(' | ') : `抛出：${threw}`,
  );

  // ④ 不许自己写日志文件、不许引入新依赖（静态核对 tool-usage-stats.js 本身）。
  const statsSource = fs.readFileSync(new URL('../lib/tool-usage-stats.js', import.meta.url), 'utf8');
  const importLines = statsSource.split('\n').filter((line) => /^import\s/.test(line.trim()));
  // ★ 2026-12-11（bug 1）：口径**没有放宽到「可以随便引包」**——
  //   允许的是**本插件自己的相对模块**（当前只有 './policy.js'：代理工具名的唯一出处），
  //   其余仍然必须是 node: 内置模块；**第三方依赖（裸模块名）一条都不许有**。
  const thirdPartyImports = importLines
    .filter((line) => !/from\s+'node:/.test(line) && !/from\s+'\.\//.test(line));
  check(
    '⑱-i tool-usage-stats.js 的 import 只有 node: 内置模块 + 本插件自己的相对模块（没有引入任何第三方依赖）',
    importLines.length > 0 && thirdPartyImports.length === 0,
    `没有第三方依赖（import 共 ${importLines.length} 条）`,
    thirdPartyImports.length ? `第三方依赖：${thirdPartyImports.join(' | ')}` : importLines.join(' | '),
  );
  check(
    '⑱-j tool-usage-stats.js **不自己写日志文件**（没有 .log 文件名、没有 appendFile）',
    !/\.log['"`]/.test(statsSource) && !/appendFile/.test(statsSource),
    '没有 .log 文件、没有 appendFile',
    (statsSource.match(/\.log['"`]|appendFile/g) || []).join(','),
  );

  for (const dir of [emptyHome, emptyData, home, dataDir, warnHome, warnData]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ───────────────── ⑲ 自愈：扫出空表要能重试，不能一整天用空表（t16） ───────────────── */

console.log('\n⑲ 自愈：上次扫出空表 ⇒ 启动补扫重试一次（同一天最多一次）');
{
  const NOW_ISO = new Date(NOW).toISOString();
  /** 造一份「今天已经扫过」的存储（默认是**坏的那份**：扫了文件、表全空）。 */
  const makeStore = (over = {}) => ({
    version: STORE_VERSION,
    windowDays: 10,
    days: {},
    sessionDays: {},
    updatedAt: NOW_ISO,
    lastRunAt: NOW_ISO,
    scannedFiles: 100,
    totalCalls: 0,
    lastScan: {
      at: NOW_ISO,
      filesTotal: 100,
      filesScanned: 100,
      filesSkipped: 0,
      readErrors: 0,
      callsCounted: 0,
      fullRecompute: false,
      daysWithData: 0,
    },
    lastRetryDay: '',
    ...over,
  });

  // ① 真机那份坏库：今天跑过、读了 100 个文件、按天表全空。
  const broken = normalizeStore(makeStore());
  check(
    '⑲-a 「扫了 100 个文件却一条没记 + 按天表全空」⇒ 判**不健康**',
    isLastScanHealthy(broken) === false,
    'false',
    String(isLastScanHealthy(broken)),
  );
  const planBroken = planStartupCatchup(broken, NOW);
  check(
    '⑲-b 这种库 ⇒ 启动**会重试**（重试就是再全量扫一遍 —— t17 之后没有增量路径了）',
    planBroken.schedule === true && planBroken.reason === 'unhealthy-last-scan',
    'schedule=true / reason=unhealthy-last-scan',
    JSON.stringify(planBroken),
  );

  // ② 正常库：扫了 100 个、记了 500 次。
  const good = normalizeStore(makeStore({
    days: { [YESTERDAY]: { calls: 500, sessions: 1, tools: { ops_bash: 500 } } },
    sessionDays: { 'proj/sess-a': [YESTERDAY] },
    totalCalls: 500,
    lastScan: {
      at: NOW_ISO,
      filesTotal: 100,
      filesScanned: 100,
      filesSkipped: 0,
      readErrors: 0,
      callsCounted: 500,
      fullRecompute: false,
      daysWithData: 1,
    },
  }));
  check(
    '⑲-c 「扫了 100 个记了 500 次」⇒ 判**健康**',
    isLastScanHealthy(good) === true,
    'true',
    String(isLastScanHealthy(good)),
  );
  const planGood = planStartupCatchup(good, NOW);
  check(
    '⑲-d 健康库 ⇒ 启动**不重试**（reason=ran-today-healthy）',
    planGood.schedule === false && planGood.reason === 'ran-today-healthy',
    'schedule=false / reason=ran-today-healthy',
    JSON.stringify(planGood),
  );

  // ③ 上次扫描有读错误 ⇒ 不健康（那次本来就不完整）。
  const withErrors = normalizeStore(makeStore({
    days: { [YESTERDAY]: { calls: 7, sessions: 1, tools: { ops_bash: 7 } } },
    totalCalls: 7,
    lastScan: {
      at: NOW_ISO, filesTotal: 5, filesScanned: 5, filesSkipped: 0,
      readErrors: 2, callsCounted: 7, fullRecompute: false, daysWithData: 1,
    },
  }));
  check(
    '⑲-e 上次扫描**有读错误**（readErrors=2）⇒ 不健康 ⇒ 会重试',
    isLastScanHealthy(withErrors) === false && planStartupCatchup(withErrors, NOW).schedule === true,
    '不健康 + schedule=true',
    `healthy=${isLastScanHealthy(withErrors)} / plan=${JSON.stringify(planStartupCatchup(withErrors, NOW))}`,
  );

  // ④ 增量扫描「这次没新增」但表里有数据 ⇒ 健康（不许把正常情况误报成漏洞）。
  const incrementalZero = normalizeStore(makeStore({
    days: { [YESTERDAY]: { calls: 500, sessions: 1, tools: { ops_bash: 500 } } },
    totalCalls: 500,
    lastScan: {
      at: NOW_ISO, filesTotal: 8, filesScanned: 5, filesSkipped: 3,
      readErrors: 0, callsCounted: 0, fullRecompute: false, daysWithData: 1,
    },
  }));
  check(
    '⑲-f 增量这次没新增（callsCounted=0）但**表里有数据** ⇒ 判健康（不许误报）',
    isLastScanHealthy(incrementalZero) === true,
    'true',
    String(isLastScanHealthy(incrementalZero)),
  );

  // ⑤ 老库：今天跑过，但**根本没有 lastScan 读数**（真机现场就是这种）⇒ 不健康 ⇒ 会重试。
  const legacy = normalizeStore({
    version: 2,
    days: {},
    bookmarks: {},
    sessionDays: {},
    lastRunAt: NOW_ISO,
    lastScanStartedAt: TODAY_START,
    scannedFiles: 1489,
    totalCalls: 0,
  });
  check(
    '⑲-g 老库没有 lastScan 读数（真机现场：lastRunAt 有、表全空）⇒ 不健康 ⇒ 会重试',
    isLastScanHealthy(legacy) === false && planStartupCatchup(legacy, NOW).schedule === true,
    '不健康 + schedule=true',
    `healthy=${isLastScanHealthy(legacy)} / plan=${JSON.stringify(planStartupCatchup(legacy, NOW))}`,
  );

  // ⑥ 同一天已经重试过 ⇒ 不再重试（用户要求「同一天最多一次」）。
  const retried = normalizeStore(makeStore({ lastRetryDay: TODAY }));
  const planRetried = planStartupCatchup(retried, NOW);
  check(
    '⑲-h 同一天已经重试过 ⇒ **不再重试**（reason=already-retried-today）',
    planRetried.schedule === false && planRetried.reason === 'already-retried-today',
    'schedule=false / reason=already-retried-today',
    JSON.stringify(planRetried),
  );
  check(
    '⑲-i 到了第二天 ⇒ 重试闸重新打开（上一天的 lastRetryDay 不算今天）',
    ranRetryToday(retried, NOW) === true
      && ranRetryToday(retried, localDayStartMs(NOW, -1) + 60_000) === false
      && planStartupCatchup(retried, localDayStartMs(NOW, -1) + 60_000).schedule === true,
    '今天=true / 明天=false / 明天会补扫',
    `今天=${ranRetryToday(retried, NOW)} / 明天=${ranRetryToday(retried, localDayStartMs(NOW, -1) + 60_000)}`,
  );

  // ⑦ 首次安装（存储文件不存在 ⇒ 空库）⇒ 立刻补扫，这条老行为不许被改坏。
  const fresh = normalizeStore(null);
  check(
    '⑲-j **首次安装**（空库）⇒ 立刻补扫（schedule=true，reason=not-run-today）',
    planStartupCatchup(fresh, NOW).schedule === true
      && planStartupCatchup(fresh, NOW).reason === 'not-run-today',
    'schedule=true / reason=not-run-today',
    JSON.stringify(planStartupCatchup(fresh, NOW)),
  );

  // ⑧ 端到端：真机那种局面 —— 库里**残留着升级前的旧字段**（水位线在将来 + 陈旧书签），
  //   以前这会让增量扫描把一个文件都跳过、扫出空表且救不回来；
  //   现在全量是唯一路径 ⇒ **旧字段挡不住**，所有窗口内文件照样读、数字直接回到真实值。
  //   ★ 全程**不改文件的 mtime**（④-h 明令禁止）。
  const homeH = makeTempDir('heal-home');
  const dataDirH = makeTempDir('heal-data');
  const healLog = makeLogger();
  const linesH = [];
  for (let i = 0; i < 10; i += 1) linesH.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  writeSession(homeH, 'proj', 'sess-heal', linesH);
  fs.writeFileSync(
    path.join(dataDirH, TOOL_USAGE_STATS_FILE),
    JSON.stringify(makeStore({
      scannedFiles: 1,
      // ★ 旧格式残留（正常读进来会被丢掉）：水位线在将来 + 陈旧书签。
      lastScanStartedAt: localDayStartMs(NOW, -1),
      bookmarks: { 'proj/sess-heal': YESTERDAY_BASE + 10_000_000 },
    })),
    'utf8',
  );

  const healScan = await scanToolUsage({ dataDir: dataDirH, dshHome: homeH, log: healLog });
  check(
    '⑲-k 旧字段**挡不住**这次扫描：窗口内的文件照样全读（扫 1 个、记 10 次）',
    healScan.filesScanned === 1 && healScan.callsCounted === 10,
    'filesScanned=1 / callsCounted=10',
    `filesScanned=${healScan.filesScanned} / callsCounted=${healScan.callsCounted}`,
  );

  const healedStore = loadStore(dataDirH, healLog);
  check(
    '⑲-l 数字回到真实值、且旧字段没有写回（老库一升级就自愈）',
    healedStore.days[YESTERDAY]?.calls === 10
      && !('bookmarks' in healedStore)
      && !('lastScanStartedAt' in healedStore),
    '昨天 10 次 / 没有 bookmarks 与 lastScanStartedAt',
    `昨天 ${healedStore.days[YESTERDAY]?.calls} / keys=${Object.keys(healedStore).join(',')}`,
  );

  const after = loadStore(dataDirH, healLog);
  check(
    '⑲-m 上次扫描的读数**真的写进了存储**（filesScanned / callsCounted / readErrors / daysWithData / at 都在）',
    after.lastScan.filesScanned === 1
      && after.lastScan.callsCounted === 10
      && after.lastScan.readErrors === 0
      && after.lastScan.daysWithData === 1
      && !!after.lastScan.at,
    'filesScanned=1 / callsCounted=10 / readErrors=0 / daysWithData=1 / at 非空',
    JSON.stringify(after.lastScan),
  );
  check(
    '⑲-n 救回来之后再启动 ⇒ 判**健康**、**不再重试**（不会无限重扫）',
    isLastScanHealthy(after) === true && planStartupCatchup(after, NOW).schedule === false,
    'healthy=true / schedule=false',
    `healthy=${isLastScanHealthy(after)} / plan=${JSON.stringify(planStartupCatchup(after, NOW))}`,
  );

  // ⑨ 调度器端到端：不健康的库 ⇒ 排 10 秒自愈补扫，且**先**把「今天重试过」写进存储；
  //   定时器真跑起来时**带 forceFull**（把数救回来）；同一天再启动就不再排。
  const dataDirS = makeTempDir('heal-sched-data');
  const healHome = homeH;   // 复用上面那份会话文件
  fs.writeFileSync(
    path.join(dataDirS, TOOL_USAGE_STATS_FILE),
    JSON.stringify(makeStore({ scannedFiles: 1, lastScanStartedAt: localDayStartMs(NOW, -1) })),
    'utf8',
  );
  const timersS = {
    scheduled: [],
    setTimeout(fn, delay) { this.scheduled.push({ fn, delay }); return { unref() {} }; },
    clearTimeout() {},
  };
  const schedS = createToolUsageStatsScheduler({ dataDir: dataDirS, dshHome: healHome, log: healLog, timers: timersS, now: () => NOW });
  schedS.start();
  const catchupS = timersS.scheduled.filter((s) => s.delay === 10_000);
  check(
    '⑲-o 不健康的库 ⇒ 启动排了**10 秒**的自愈补扫（不是 60 秒）',
    catchupS.length === 1 && catchupS[0].delay === 10 * 1000,
    '1 个 10000 ms 的定时器',
    timersS.scheduled.map((s) => s.delay).join(','),
  );
  const markedStore = loadStore(dataDirS, healLog);
  check(
    '⑲-p 「今天重试过」在**排定时器时**就写进了存储（崩了也不会反复重扫）',
    markedStore.lastRetryDay === TODAY,
    `lastRetryDay=${TODAY}`,
    `lastRetryDay=${JSON.stringify(markedStore.lastRetryDay)}`,
  );

  // 让那个定时器真的跑起来，等它把数救回来（有上限，不挂死）。
  if (catchupS.length === 1) void catchupS[0].fn();
  const healStartedAt = Date.now();
  let healed = null;
  while (Date.now() - healStartedAt < 10_000) {
    healed = loadStore(dataDirS, healLog);
    if (healed.lastScan.at && healed.lastScan.callsCounted === 10) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  check(
    '⑲-q 定时器真跑起来**带了 forceFull**：自愈后按天表里是 10 次调用（不是 0）',
    !!healed && healed.lastScan.callsCounted === 10 && healed.totalCalls === 10,
    'callsCounted=10 / totalCalls=10',
    `callsCounted=${healed && healed.lastScan.callsCounted} / totalCalls=${healed && healed.totalCalls}`,
  );

  schedS.stop();
  const timersS2 = {
    scheduled: [],
    setTimeout(fn, delay) { this.scheduled.push({ fn, delay }); return { unref() {} }; },
    clearTimeout() {},
  };
  const schedS2 = createToolUsageStatsScheduler({ dataDir: dataDirS, dshHome: healHome, log: healLog, timers: timersS2, now: () => NOW });
  schedS2.start();
  check(
    '⑲-r 同一天第二次启动 ⇒ **不再排**自愈补扫（同一天最多重试一次）',
    timersS2.scheduled.filter((s) => s.delay === 10_000).length === 0,
    '没有 10000 ms 的定时器',
    timersS2.scheduled.map((s) => s.delay).join(','),
  );
  schedS2.stop();

  for (const dir of [homeH, dataDirH, dataDirS]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ───────────────── ⑳ zstd 多帧：只解第一帧的根因（t19） ───────────────── */

console.log('\n⑳ zstd 多帧解压（旧运行时只解第一帧且不报错 ⇒ 逐帧解压、逐帧解析、并发上限 4）');
{
  const { splitZstdFrames, canDecompressZstd, ZSTD_FRAME_CONCURRENCY } = await import('../lib/tool-usage-stats.js');
  const toolScan = await import('../lib/tool-scan.js');

  /** 造一个标准 zstd 帧（每次 zstdCompressSync 就是一帧）。 */
  const frameOf = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'));
  /** 造一个可跳过帧（magic 0x184D2A50~0x184D2A5F + 4 字节长度 + 内容）。 */
  const skippableFrame = (payload) => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(0x184d2a50, 0);
    head.writeUInt32LE(payload.length, 4);
    return Buffer.concat([head, payload]);
  };

  const home = makeTempDir('mf-home');
  const dataDir = makeTempDir('mf-data');
  const log = makeLogger();
  const lines1 = [];
  for (let i = 0; i < 3; i += 1) lines1.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  const lines2 = [];
  for (let i = 0; i < 2; i += 1) lines2.push(toolCall(YESTERDAY_BASE + 60_000 + i * 1000, 'ops_grep'));
  const lines3 = [toolCall(DAY2_BASE, 'ops_read'), otherEvent(YESTERDAY_BASE + 120_000)];
  const part1 = `${lines1.join('\n')}\n`;
  const part2 = `${lines2.join('\n')}\n`;
  const part3 = `${lines3.join('\n')}\n`;
  const threeFrames = Buffer.concat([frameOf(part1), frameOf(part2), frameOf(part3)]);
  const threePath = path.join(home, 'sessions', 'proj', 'sess-mf', 'session.v4.jsonl.zstd');
  fs.mkdirSync(path.dirname(threePath), { recursive: true });
  fs.writeFileSync(threePath, threeFrames);

  const split3 = splitZstdFrames(threeFrames);
  check(
    '⑳-a 3 帧拼接的文件被切成**正好 3 帧**（不是 1 帧、也没有把帧切坏）',
    split3.frames.length === 3 && split3.trailing === 0,
    '3 帧、尾部 0 字节',
    `${split3.frames.length} 帧、尾部 ${split3.trailing} 字节`,
  );
  check(
    '⑳-b 切出来的 3 段**首尾相接、正好覆盖整个文件**（按结构走，不是猜字节切）',
    split3.frames[0][0] === 0
      && split3.frames.every(([, end], i) => i === split3.frames.length - 1 || end === split3.frames[i + 1][0])
      && split3.frames[split3.frames.length - 1][1] === threeFrames.length,
    '第一帧从 0 开始、最后一帧到文件尾、中间无缝无重叠',
    JSON.stringify(split3.frames),
  );

  // ★ 生产路径（readSessionCalls）必须解出**全部 3 帧**的调用：3 + 2 + 1 = 6 次。
  const mfResult = await readSessionCalls({ file: threePath, mtime: NOW, key: 'proj/sess-mf' }, null);
  check(
    '⑳-c 3 帧的调用**一个不少**（3 + 2 + 1 = 6 次；只解第一帧的话只有 3 次）',
    mfResult.failed === false && mfResult.calls === 6 && mfResult.frames === 3,
    'calls=6 / frames=3',
    `calls=${mfResult.calls} / frames=${mfResult.frames} / failed=${mfResult.failed}`,
  );
  check(
    '⑳-d 三帧分别落到正确的日期（昨天 5 次、前天 1 次）',
    (mfResult.counts.get(YESTERDAY)?.get('ops_bash') || 0) === 3
      && (mfResult.counts.get(YESTERDAY)?.get('ops_grep') || 0) === 2
      && (mfResult.counts.get(DAY2)?.get('ops_read') || 0) === 1,
    '昨天 {ops_bash:3, ops_grep:2} / 前天 {ops_read:1}',
    JSON.stringify(Object.fromEntries([...mfResult.counts].map(([d, m]) => [d, Object.fromEntries(m)]))),
  );
  const mfScan = await scanToolUsage({ dataDir, dshHome: home, log });
  const mfStore = loadStore(dataDir, log);
  check(
    '⑳-e 统计扫描端到端：按天表记下 6 次（3 帧全读到，旧实现只会记 3 次）',
    mfScan.callsCounted === 6
      && mfStore.days[YESTERDAY]?.calls === 5
      && mfStore.days[DAY2]?.calls === 1,
    'callsCounted=6 / 昨天 5 / 前天 1',
    `callsCounted=${mfScan.callsCounted} / 昨天 ${mfStore.days[YESTERDAY]?.calls} / 前天 ${mfStore.days[DAY2]?.calls}`,
  );

  // ② lib/tool-scan.js 的**同步**版也必须解多帧（两处都修）。
  const syncParts = [];
  const handled = toolScan.forEachZstdFrameTextSync(threeFrames, (text) => syncParts.push(text));
  check(
    '⑳-f lib/tool-scan.js 的同步版也解出**全部 3 帧**（两处都修了）',
    handled === true && syncParts.join('') === part1 + part2 + part3,
    '三帧原文逐字拼接',
    `${syncParts.join('').length} 字节 vs 期望 ${(part1 + part2 + part3).length} 字节`,
  );
  check(
    '⑳-g 同步版切帧数同样是 3',
    toolScan.splitZstdFrames(threeFrames).frames.length === 3,
    3,
    toolScan.splitZstdFrames(threeFrames).frames.length,
  );

  // ③ 单帧文件：照常解。
  const oneFrame = frameOf(`${lines1.join('\n')}\n`);
  const onePath = path.join(home, 'sessions', 'proj', 'sess-one', 'session.v4.jsonl.zstd');
  fs.mkdirSync(path.dirname(onePath), { recursive: true });
  fs.writeFileSync(onePath, oneFrame);
  const oneResult = await readSessionCalls({ file: onePath, mtime: NOW, key: 'proj/sess-one' }, null);
  check(
    '⑳-h **单帧**文件照常解（3 次调用；帧数 = 1）',
    oneResult.calls === 3 && splitZstdFrames(oneFrame).frames.length === 1,
    'calls=3 / frames=1',
    `calls=${oneResult.calls} / frames=${splitZstdFrames(oneFrame).frames.length}`,
  );

  // ④ 坏帧：第 2 帧的块数据被改坏（结构还在、解压会失败）⇒ 只跳过那一帧，不崩。
  const badFrames = Buffer.concat([frameOf(part1), frameOf(part2)]);
  const splitBad = splitZstdFrames(badFrames);
  const secondStart = splitBad.frames[1][0];
  for (let i = 9; i < 24 && secondStart + i < badFrames.length; i += 1) {
    badFrames[secondStart + i] = 0xff;
  }
  const badPath = path.join(home, 'sessions', 'proj', 'sess-bad', 'session.v4.jsonl.zstd');
  fs.mkdirSync(path.dirname(badPath), { recursive: true });
  fs.writeFileSync(badPath, badFrames);
  let badThrew = null;
  let badResult = null;
  try {
    badResult = await readSessionCalls({ file: badPath, mtime: NOW, key: 'proj/sess-bad' }, null);
  } catch (error) {
    badThrew = String(error);
  }
  check(
    '⑳-i **坏帧**只跳过那一帧、不崩（第 1 帧的 3 次照常读到）',
    badThrew === null && badResult && badResult.failed === false && badResult.calls === 3,
    '不抛错 / calls=3（坏的那帧被跳过）',
    badThrew ? `抛出：${badThrew}` : `calls=${badResult && badResult.calls}`,
  );
  let syncBadThrew = null;
  const syncBadParts = [];
  try {
    toolScan.forEachZstdFrameTextSync(badFrames, (text) => syncBadParts.push(text));
  } catch (error) {
    syncBadThrew = String(error);
  }
  check(
    '⑳-j 同步版遇到坏帧同样只跳那一帧、不崩（结果 = 第 1 帧原文）',
    syncBadThrew === null && syncBadParts.join('') === part1,
    '不抛错、结果就是第 1 帧原文',
    syncBadThrew ? `抛出：${syncBadThrew}` : `${syncBadParts.join('').length} 字节`,
  );

  // ⑤ 空文件：返回空（不是抛错）。
  const emptyPath = path.join(home, 'sessions', 'proj', 'sess-empty', 'session.v4.jsonl.zstd');
  fs.mkdirSync(path.dirname(emptyPath), { recursive: true });
  fs.writeFileSync(emptyPath, Buffer.alloc(0));
  const emptyResult = await readSessionCalls({ file: emptyPath, mtime: NOW, key: 'proj/sess-empty' }, null);
  check(
    '⑳-k **空文件**返回空、不抛错（0 帧 / 0 次调用 / failed=false）',
    splitZstdFrames(Buffer.alloc(0)).frames.length === 0
      && emptyResult.failed === false
      && emptyResult.calls === 0,
    '0 帧 / calls=0 / failed=false',
    `frames=${splitZstdFrames(Buffer.alloc(0)).frames.length} / calls=${emptyResult.calls} / failed=${emptyResult.failed}`,
  );

  // ⑥ 可跳过帧：夹在两帧中间，必须整段跳过。
  const withSkip = Buffer.concat([frameOf(part1), skippableFrame(Buffer.from('随便什么字节\u0000\u0001', 'utf8')), frameOf(part2)]);
  const splitSkip = splitZstdFrames(withSkip);
  const skipParts = [];
  toolScan.forEachZstdFrameTextSync(withSkip, (text) => skipParts.push(text));
  check(
    '⑳-l **可跳过帧**（magic 0x184D2A50~5F）按长度整段跳过：只认 2 个标准帧、解出两帧原文',
    splitSkip.frames.length === 2 && splitSkip.trailing === 0 && skipParts.join('') === part1 + part2,
    '2 帧 / 尾部 0 / 原文 = 第 1 帧 + 第 2 帧',
    `${splitSkip.frames.length} 帧 / 尾部 ${splitSkip.trailing} / ${skipParts.join('').length} 字节`,
  );

  // ⑦ 并发硬上限：把 zlib.zstdDecompress 包一层数「同时在飞的解压数」，峰值不许超过 4。
  const manyLines = [];
  for (let i = 0; i < 40; i += 1) manyLines.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  const manyFrames = Buffer.concat(manyLines.map((line) => frameOf(`${line}\n`)));
  const manyPath = path.join(home, 'sessions', 'proj', 'sess-many', 'session.v4.jsonl.zstd');
  fs.mkdirSync(path.dirname(manyPath), { recursive: true });
  fs.writeFileSync(manyPath, manyFrames);
  const realDecompress = zlib.zstdDecompress;
  let inFlight = 0;
  let peakInFlight = 0;
  zlib.zstdDecompress = (buf, cb) => {
    inFlight += 1;
    if (inFlight > peakInFlight) peakInFlight = inFlight;
    return realDecompress(buf, (error, out) => { inFlight -= 1; cb(error, out); });
  };
  let manyResult = null;
  let manyThrew = null;
  try {
    manyResult = await readSessionCalls({ many: true, file: manyPath, mtime: NOW, key: 'proj/sess-many' }, null);
  } catch (error) {
    manyThrew = String(error);
  } finally {
    zlib.zstdDecompress = realDecompress;
  }
  check(
    '⑳-m0 并发上限是**固定常量 4**（对外可读，调用方放大不了）',
    ZSTD_FRAME_CONCURRENCY === 4,
    4,
    ZSTD_FRAME_CONCURRENCY,
  );
  check(
    '⑳-m **并发硬上限 4**（计数探针）：40 帧全部解完，同时在飞的解压任务峰值 ≤ 4',
    manyThrew === null
      && manyResult && manyResult.calls === 40
      && peakInFlight >= 1 && peakInFlight <= 4,
    'calls=40 / 峰值并发在 1~4 之间',
    manyThrew ? `抛出：${manyThrew}` : `calls=${manyResult && manyResult.calls} / 峰值并发=${peakInFlight}`,
  );

  // ⑧ 单文件保险：帧数超上限 ⇒ 放弃该文件（reason=too-many-frames），不抛错。
  const cappedResult = await readSessionCalls(
    { file: manyPath, mtime: NOW, key: 'proj/sess-many' },
    null,
    { maxFrames: 5 },
  );
  check(
    '⑳-n **单文件保险**：帧数超上限 ⇒ 放弃该文件并标 too-many-frames（不抛错、不半途而废）',
    cappedResult.failed === true && cappedResult.reason === 'too-many-frames',
    'failed=true / reason=too-many-frames',
    `failed=${cappedResult.failed} / reason=${cappedResult.reason}`,
  );

  // ⑨ 能力探测与降级：运行时连 zlib.zstdDecompress 都没有 ⇒ 记日志、跳过文件、
  //    扫描不崩、模块照常可用（设置页那条路不会因为缺 zstd 而加载失败）。
  const degHome = makeTempDir('deg-home');
  const degData = makeTempDir('deg-data');
  const degPath = path.join(degHome, 'sessions', 'proj', 'sess-deg', 'session.v4.jsonl.zstd');
  fs.mkdirSync(path.dirname(degPath), { recursive: true });
  fs.writeFileSync(degPath, threeFrames);
  const degScript = path.join(degHome, 'deg-probe.mjs');
  fs.writeFileSync(degScript, [
    "import fs from 'node:fs';",
    "import zlib from 'node:zlib';",
    "for (const key of ['zstdDecompress', 'zstdDecompressSync']) {",
    "  try { Object.defineProperty(zlib, key, { value: undefined, configurable: true, writable: true }); } catch {}",
    '}',
    `const mod = await import(${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'lib', 'tool-usage-stats.js')).href)});`,
    'const warns = [];',
    'const log = { info: () => {}, warn: (m) => warns.push(String(m)) };',
    'let threw = null;',
    'let result = null;',
    'try {',
    `  result = await mod.scanToolUsage({ dataDir: ${JSON.stringify(degData)}, dshHome: ${JSON.stringify(degHome)}, log });`,
    '} catch (error) { threw = String(error); }',
    'console.log(JSON.stringify({',
    '  canZstd: mod.canDecompressZstd(),',
    '  threw,',
    '  readErrors: result && result.readErrors,',
    '  callsCounted: result && result.callsCounted,',
    '  warnCount: warns.length,',
    '  warnHasZstd: warns.some((m) => m.includes("zstd")),',
    '  moduleUsable: typeof mod.getScanProgress === "function" && mod.getScanProgress().inProgress === false,',
    '}));',
  ].join('\n'));
  const degRun = spawnSync(process.execPath, [degScript], { windowsHide: true, encoding: 'utf8', timeout: 120000 });
  let degOut = null;
  try { degOut = JSON.parse((degRun.stdout || '').trim().split('\n').pop()); } catch { degOut = null; }
  check(
    '⑳-o **能力降级**：运行时没有 zlib zstd ⇒ 不抛错、该文件记读错误、记一条 warn、模块仍可用（设置页不会因此挂）',
    !!degOut
      && degOut.canZstd === false
      && degOut.threw === null
      && degOut.readErrors === 1
      && degOut.callsCounted === 0
      && degOut.warnHasZstd === true
      && degOut.moduleUsable === true,
    'canZstd=false / 不抛错 / readErrors=1 / warn 里有 zstd / 模块可用',
    degRun.status !== 0
      ? `子进程退出码 ${degRun.status}：${(degRun.stderr || '').slice(0, 200)}`
      : JSON.stringify(degOut),
  );

  /* ── ⑳-p…：模拟「旧运行时只解第一帧、而且不报错」（t28 补的盲区） ──
   *
   * ★★ 为什么必须有这一段（**这才是 ⑳ 段原来的盲区**）：
   *   ⑳ 段其它断言都跑在**命令行的 Node** 上 —— 它的 zlib **能**解多帧（整份丢进去也能全解出来）。
   *   ⇒ 有人把实现改回「整份一次性交给运行时解压」时，**自检照样全绿**，
   *     可真机（宿主那个只解第一帧、还不报错的运行时）又会变回「0 次调用」。
   *   ⇒ 这里把 zlib 的解压函数**包一层**：喂给它多帧 ⇒ 它只还回第一帧、且**不报错**
   *     （这正是旧运行时的脾气）⇒ 插件仍必须读到**全部 6 次调用**。
   *
   * ★ 模拟只用**标准库**（node:zlib + 字节比较）：不碰真机、不依赖宿主环境，
   *   任意机器 / 任意 Node 版本都能跑（与这条自检平常的跑法一致）。
   * ★ 第 1 帧的**压缩后字节**由夹具自己算（**不借**被测实现的切帧器 ——
   *   借它就变成「自己证明自己」）。
   * ★ 这一段跑完必须把 zlib 的函数**还原**（后面还有别的段要用真的解压）。
   */
  const frame1Bytes = frameOf(part1);
  /**
   * 把 zlib 的解压函数包一层，模拟「旧运行时：只解第一帧、而且不报错」。
   * @param {Function} real 原来的那个解压函数
   * @returns {Function} 包过一层的那个
   */
  const firstFrameOnly = (real) => (buf, ...rest) => {
    const input = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    // 喂进来的是**多帧整份**（本夹具那 3 帧拼起来的）⇒ 只解第 1 帧，剩下的丢掉、**不报错**。
    const isMultiFrame = input.length > frame1Bytes.length
      && input.subarray(0, frame1Bytes.length).equals(frame1Bytes);
    return real(isMultiFrame ? frame1Bytes : input, ...rest);
  };

  const badHome = makeTempDir('badrt-home');
  const badDataDir = makeTempDir('badrt-data');
  const realAsyncDecompress = zlib.zstdDecompress;
  const realSyncDecompress = zlib.zstdDecompressSync;
  zlib.zstdDecompress = firstFrameOnly(realAsyncDecompress);
  zlib.zstdDecompressSync = firstFrameOnly(realSyncDecompress);
  try {
    // ① 先证明「这个模拟真的是坏的」：整份多帧丢进去，只解出第 1 帧、而且不报错。
    const badWhole = zlib.zstdDecompressSync(threeFrames).toString('utf8');
    check(
      '⑳-p **模拟本身是「坏的」**：整份多帧丢给运行时，只解出第 1 帧、而且不报错',
      badWhole === part1,
      '只还回第 1 帧原文（不报错）',
      `${badWhole.length} 字节 vs 第 1 帧 ${part1.length} 字节`,
    );

    // ② 异步生产路径（readSessionCalls）：仍必须读到**全部 6 次调用**。
    const badResult = await readSessionCalls({ file: threePath, mtime: NOW, key: 'proj/sess-mf' }, null);
    check(
      '⑳-q **坏运行时**（只解第一帧）下 readSessionCalls 仍读到**全部 6 次调用**（3+2+1）',
      badResult.failed === false && badResult.calls === 6 && badResult.frames === 3,
      'calls=6 / frames=3 / failed=false',
      `calls=${badResult.calls} / frames=${badResult.frames} / failed=${badResult.failed}`,
    );

    // ③ 端到端：统计扫描在坏运行时下仍把 6 次记进按天表。
    const badPath = path.join(badHome, 'sessions', 'proj', 'sess-badrt', 'session.v4.jsonl.zstd');
    fs.mkdirSync(path.dirname(badPath), { recursive: true });
    fs.writeFileSync(badPath, threeFrames);
    const badScan = await scanToolUsage({ dataDir: badDataDir, dshHome: badHome, log });
    const badStore = loadStore(badDataDir, log);
    check(
      '⑳-r **坏运行时**下统计扫描仍记下 6 次（按天表：昨天 5 / 前天 1）',
      badScan.callsCounted === 6
        && badStore.days[YESTERDAY]?.calls === 5
        && badStore.days[DAY2]?.calls === 1,
      'callsCounted=6 / 昨天 5 / 前天 1',
      `callsCounted=${badScan.callsCounted} / 昨天 ${badStore.days[YESTERDAY]?.calls} / 前天 ${badStore.days[DAY2]?.calls}`,
    );

    // ④ 同步版（lib/tool-scan.js 的逐帧路径）：同样只解第一帧的运行时下，仍解出全部 3 帧。
    const badSyncParts = [];
    toolScan.forEachZstdFrameTextSync(threeFrames, (text) => badSyncParts.push(text));
    check(
      '⑳-s **坏运行时**下同步版（lib/tool-scan.js）仍解出**全部 3 帧**',
      badSyncParts.join('') === part1 + part2 + part3,
      '三帧原文逐字拼接',
      `${badSyncParts.join('').length} 字节 vs 期望 ${(part1 + part2 + part3).length} 字节`,
    );
  } finally {
    zlib.zstdDecompress = realAsyncDecompress;
    zlib.zstdDecompressSync = realSyncDecompress;
    fs.rmSync(badHome, { recursive: true, force: true });
    fs.rmSync(badDataDir, { recursive: true, force: true });
  }

  for (const dir of [home, dataDir, degHome, degData]) fs.rmSync(dir, { recursive: true, force: true });
}

/* ───────────────── ㉑ 旧文件名迁移：stats-daily.json → tool-usage-stats.json ───────────────── */

console.log('\n㉑ 旧文件名迁移（只有旧文件时照常读、下次扫描写成新名字，不删旧的、不报错）');
{
  const home = makeTempDir('mig-home');
  const dataDir = makeTempDir('mig-data');
  const log = makeLogger();
  // 真实的一份统计（昨天 7 次 ops_bash、前天 3 次 ops_grep）
  const lines = [];
  for (let i = 0; i < 7; i += 1) lines.push(toolCall(YESTERDAY_BASE + i * 1000, 'ops_bash'));
  for (let i = 0; i < 3; i += 1) lines.push(toolCall(DAY2_BASE + i * 1000, 'ops_grep'));
  writeSession(home, 'proj', 'sess-mig', lines);

  // ★ 先造一份「旧名字」的统计文件（模拟用户从旧版本升上来），内容与真实存档对得上。
  const legacyStore = {
    version: 3,
    windowDays: 10,
    days: {
      [YESTERDAY]: { calls: 7, sessions: 1, tools: { ops_bash: 7 } },
      [DAY2]: { calls: 3, sessions: 1, tools: { ops_grep: 3 } },
    },
    sessionDays: { 'proj/sess-mig': [DAY2, YESTERDAY] },
    updatedAt: new Date(NOW).toISOString(),
    lastRunAt: new Date(NOW).toISOString(),
    scannedFiles: 1,
    totalCalls: 10,
    lastScan: {
      at: new Date(NOW).toISOString(), filesTotal: 1, filesScanned: 1, filesSkipped: 0,
      readErrors: 0, callsCounted: 10, fullRecompute: true, daysWithData: 2,
    },
    lastRetryDay: '',
  };
  fs.writeFileSync(path.join(dataDir, LEGACY_STATS_FILE), JSON.stringify(legacyStore, null, 2), 'utf8');
  check(
    '㉑-a 旧文件名常量确实是 stats-daily.json，新文件名常量是 tool-usage-stats.json',
    LEGACY_STATS_FILE === 'stats-daily.json' && TOOL_USAGE_STATS_FILE === 'tool-usage-stats.json',
    'stats-daily.json → tool-usage-stats.json',
    `${LEGACY_STATS_FILE} → ${TOOL_USAGE_STATS_FILE}`,
  );

  let threw = null;
  let loaded = null;
  try {
    loaded = loadStore(dataDir, log);
  } catch (error) {
    threw = String(error);
  }
  check(
    '㉑-b **只有旧文件时读得进来、不抛错，数字一个不少**（昨天 7 / 前天 3 / 总计 10）',
    threw === null
      && loaded.days[YESTERDAY]?.calls === 7
      && loaded.days[DAY2]?.calls === 3
      && loaded.totalCalls === 10,
    '不抛错；7 / 3 / 10',
    threw ? `抛出：${threw}` : `${loaded.days[YESTERDAY]?.calls} / ${loaded.days[DAY2]?.calls} / ${loaded.totalCalls}`,
  );
  const recent = getRecentDays(dataDir, 5, { log });
  check(
    '㉑-c 对外读数（getRecentDays）也走旧文件，合计数一致（10 次）',
    recent.calls === 10 && recent.days.length === 5,
    10,
    recent.calls,
  );

  // ★ 扫一次：应该写成**新名字**；旧文件原样留着（不删数据）。
  const scan = await scanToolUsage({ dataDir, dshHome: home, log });
  check(
    '㉑-d 扫描仍然是全量（读全部会话文件），结果与旧库一致（10 次）',
    scan.callsCounted === 10 && scan.filesScanned === 1,
    'callsCounted=10 / filesScanned=1',
    `callsCounted=${scan.callsCounted} / filesScanned=${scan.filesScanned}`,
  );
  check(
    '㉑-e 扫完**写出新名字**（tool-usage-stats.json 出现），且数字一致（10 次）',
    fs.existsSync(path.join(dataDir, TOOL_USAGE_STATS_FILE))
      && loadStore(dataDir, log).totalCalls === 10,
    '新文件存在、totalCalls=10',
    `新文件=${fs.existsSync(path.join(dataDir, TOOL_USAGE_STATS_FILE))}`,
  );
  check(
    '㉑-f 旧文件**原样留着**（不删用户的数据），内容没被动过',
    fs.existsSync(path.join(dataDir, LEGACY_STATS_FILE))
      && JSON.parse(fs.readFileSync(path.join(dataDir, LEGACY_STATS_FILE), 'utf8')).totalCalls === 10,
    '旧文件还在、totalCalls 仍是 10',
    `旧文件=${fs.existsSync(path.join(dataDir, LEGACY_STATS_FILE))}`,
  );
  // ★ 让两个文件**内容不同**：旧文件里「昨天」那格写成哨兵值 999999，totalCalls 也写 999999。
  //   这样「读的是哪一份」才**看得出来**——两份内容一样时，断言等于没断言（t25 的意见）。
  const sentinel = JSON.parse(JSON.stringify(legacyStore));
  sentinel.days[YESTERDAY] = { calls: 999999, sessions: 999, tools: { ops_bash: 999999 } };
  sentinel.totalCalls = 999999;
  fs.writeFileSync(path.join(dataDir, LEGACY_STATS_FILE), JSON.stringify(sentinel, null, 2), 'utf8');
  const bothLoaded = loadStore(dataDir, log);
  check(
    '㉑-g 两个文件都在、**内容不同** ⇒ 读的是**新文件**（旧文件「昨天」那格是 999999，没被读进来）',
    bothLoaded.totalCalls === 10 && bothLoaded.days[YESTERDAY]?.calls === 7,
    'totalCalls=10、昨天=7（旧文件里是 999999）',
    `totalCalls=${bothLoaded.totalCalls}、昨天=${bothLoaded.days[YESTERDAY]?.calls}`,
  );
  const oneDay = getRecentDays(dataDir, 1, { log });
  check(
    '㉑-h 读数同样来自新文件：1 天窗口里「昨天」是 7 次（不是旧文件的 999999）',
    oneDay.calls === 7 && oneDay.days[0]?.calls === 7,
    '1 天 = 7 次',
    `1 天 = ${oneDay.calls} 次`,
  );
  // ★ 再狠一点：把旧文件**改成坏 JSON**，读数必须一点不受影响。
  fs.writeFileSync(path.join(dataDir, LEGACY_STATS_FILE), '{ 这不是 JSON', 'utf8');
  let badThrew = null;
  let badLoaded = null;
  try {
    badLoaded = loadStore(dataDir, log);
  } catch (error) {
    badThrew = String(error);
  }
  const badRecent = getRecentDays(dataDir, 5, { log });
  check(
    '㉑-i 旧文件**被改坏**时读数不受影响（新文件照常读：10 次 / 昨天 7 次，不抛错）',
    badThrew === null && badLoaded.totalCalls === 10 && badLoaded.days[YESTERDAY]?.calls === 7
      && badRecent.calls === 10,
    '不抛错；10 / 7 / 10',
    badThrew ? `抛出：${badThrew}` : `${badLoaded.totalCalls} / ${badLoaded.days[YESTERDAY]?.calls} / ${badRecent.calls}`,
  );

  for (const dir of [home, dataDir]) fs.rmSync(dir, { recursive: true, force: true });
}

/* ───────────────── ㉒ 代理调用：代理工具与真实工具**各记一笔**（2026-12-11 bug 1） ───────────────── */

console.log('\n㉒ 代理调用：代理工具与被代理的真实工具各记一笔（bug 1：两边都算）');
{
  /**
   * 一条**代理调用**的 tool/call（真机形状：名字是代理工具自己，被代理的真实工具藏在 arguments 里）。
   * @param {number} time
   * @param {unknown} argumentsValue event.data.arguments 的值（字符串 / 对象都能试）
   */
  const proxyCall = (time, argumentsValue) => JSON.stringify({
    type: 'tool/call',
    seq: 1,
    time,
    data: { name: PROXY_TOOL_NAME, arguments: argumentsValue },
  });
  /** 代理参数（真机形状）：arguments 是 **JSON 字符串**，字符串里才有 tool / arguments。 */
  const proxyArgs = (innerTool, innerArgs = '{"jobId":"job-1"}') =>
    JSON.stringify({ tool: innerTool, arguments: innerArgs });

  // ① 真机形状（arguments 是 JSON 字符串）⇒ 代理工具 +1、被代理的真实工具 +1。
  {
    const home = makeTempDir('proxy');
    const dataDir = makeTempDir('proxy-data');
    const log = makeLogger();
    writeSession(home, 'proj', 'sess-proxy', [
      toolCall(YESTERDAY_BASE, 'ops_bash'),
      proxyCall(YESTERDAY_BASE + 1000, proxyArgs('job_output')),
    ]);
    const result = await scanToolUsage({ dataDir, dshHome: home, log });
    const store = loadStore(dataDir, log);
    const tools = store.days[YESTERDAY]?.tools || {};
    check(
      '㉒-a 代理调用：代理工具与被代理的真实工具**各记一笔**（真机形状：arguments 是 JSON 字符串）',
      tools[PROXY_TOOL_NAME] === 1 && tools.job_output === 1 && store.days[YESTERDAY]?.calls === 3,
      '代理 1 / job_output 1 / 当天合计 3 次',
      `代理 ${tools[PROXY_TOOL_NAME]} / job_output ${tools.job_output} / 合计 ${store.days[YESTERDAY]?.calls}`,
    );
    check(
      '㉒-a2 代理那笔**也算进 callsCounted**（两笔都算调用，不是一笔）',
      result.callsCounted === 3,
      3,
      result.callsCounted,
    );

    // ⑦ 同一天连扫两次**不翻倍**（代理调用也一样：每次全量重算）。
    const second = await scanToolUsage({ dataDir, dshHome: home, log });
    const store2 = loadStore(dataDir, log);
    const tools2 = store2.days[YESTERDAY]?.tools || {};
    check(
      '㉒-g 同一天连扫两次**不翻倍**（代理调用也只算一份）',
      second.callsCounted === 3
        && tools2[PROXY_TOOL_NAME] === 1 && tools2.job_output === 1
        && store2.days[YESTERDAY]?.calls === 3,
      '第二次仍是 代理 1 / job_output 1 / 合计 3',
      `代理 ${tools2[PROXY_TOOL_NAME]} / job_output ${tools2.job_output} / 合计 ${store2.days[YESTERDAY]?.calls}`,
    );

    for (const dir of [home, dataDir]) fs.rmSync(dir, { recursive: true, force: true });
  }

  // ② arguments 已经是**对象**（另一种形状）⇒ 同样两笔。
  {
    const home = makeTempDir('proxy-obj');
    const dataDir = makeTempDir('proxy-obj-data');
    const log = makeLogger();
    writeSession(home, 'proj', 'sess-proxy-obj', [
      proxyCall(YESTERDAY_BASE, { tool: 'session_event_read', arguments: { sessionId: 's-1' } }),
    ]);
    await scanToolUsage({ dataDir, dshHome: home, log });
    const store = loadStore(dataDir, log);
    const tools = store.days[YESTERDAY]?.tools || {};
    check(
      '㉒-b arguments 已经是**对象**时也一样两笔（两种形状都要收）',
      tools[PROXY_TOOL_NAME] === 1 && tools.session_event_read === 1,
      '代理 1 / session_event_read 1',
      `代理 ${tools[PROXY_TOOL_NAME]} / session_event_read ${tools.session_event_read}`,
    );
    for (const dir of [home, dataDir]) fs.rmSync(dir, { recursive: true, force: true });
  }

  // ③ arguments 是**坏 JSON** ⇒ 只有代理那一笔，且**不抛错**。
  {
    const home = makeTempDir('proxy-bad');
    const dataDir = makeTempDir('proxy-bad-data');
    const log = makeLogger();
    writeSession(home, 'proj', 'sess-proxy-bad', [
      proxyCall(YESTERDAY_BASE, '{"tool":"job_output",'),
    ]);
    let threw = null;
    try {
      await scanToolUsage({ dataDir, dshHome: home, log });
    } catch (error) {
      threw = String(error);
    }
    const store = loadStore(dataDir, log);
    const tools = store.days[YESTERDAY]?.tools || {};
    check(
      '㉒-c arguments 是**坏 JSON** ⇒ 只有代理工具那一笔，且不抛错',
      threw === null && tools[PROXY_TOOL_NAME] === 1 && Object.keys(tools).length === 1,
      '不抛错；只有代理 1 笔；没有别的工具名',
      threw ? `抛出：${threw}` : `代理 ${tools[PROXY_TOOL_NAME]}；工具名集合 ${JSON.stringify(Object.keys(tools))}`,
    );
    for (const dir of [home, dataDir]) fs.rmSync(dir, { recursive: true, force: true });
  }

  // ④ arguments 里**没有 tool 字段** ⇒ 只有代理那一笔（不猜）。
  {
    const home = makeTempDir('proxy-notool');
    const dataDir = makeTempDir('proxy-notool-data');
    const log = makeLogger();
    writeSession(home, 'proj', 'sess-proxy-notool', [
      proxyCall(YESTERDAY_BASE, '{"arguments":"{\\"jobId\\":\\"job-1\\"}"}'),
    ]);
    let threw = null;
    try {
      await scanToolUsage({ dataDir, dshHome: home, log });
    } catch (error) {
      threw = String(error);
    }
    const store = loadStore(dataDir, log);
    const tools = store.days[YESTERDAY]?.tools || {};
    check(
      '㉒-d arguments 里**没有 tool 字段** ⇒ 只有代理工具那一笔，且不抛错',
      threw === null && tools[PROXY_TOOL_NAME] === 1 && Object.keys(tools).length === 1,
      '不抛错；只有代理 1 笔；没有别的工具名',
      threw ? `抛出：${threw}` : `代理 ${tools[PROXY_TOOL_NAME]}；工具名集合 ${JSON.stringify(Object.keys(tools))}`,
    );
    for (const dir of [home, dataDir]) fs.rmSync(dir, { recursive: true, force: true });
  }

  // ⑤ **自指**（代理调的是代理工具自己）⇒ 只有代理那一笔（不重复计）。
  {
    const home = makeTempDir('proxy-self');
    const dataDir = makeTempDir('proxy-self-data');
    const log = makeLogger();
    writeSession(home, 'proj', 'sess-proxy-self', [
      proxyCall(YESTERDAY_BASE, proxyArgs(PROXY_TOOL_NAME)),
    ]);
    await scanToolUsage({ dataDir, dshHome: home, log });
    const store = loadStore(dataDir, log);
    const tools = store.days[YESTERDAY]?.tools || {};
    check(
      '㉒-e 代理调**代理自己**（自指）⇒ 只记一笔，不重复计',
      tools[PROXY_TOOL_NAME] === 1 && store.days[YESTERDAY]?.calls === 1,
      '代理 1 / 合计 1',
      `代理 ${tools[PROXY_TOOL_NAME]} / 合计 ${store.days[YESTERDAY]?.calls}`,
    );
    for (const dir of [home, dataDir]) fs.rmSync(dir, { recursive: true, force: true });
  }

  // ⑥ **回归**：不含代理调用的普通样本 ⇒ 计数与改动前**完全一致**。
  {
    const home = makeTempDir('plain');
    const dataDir = makeTempDir('plain-data');
    const log = makeLogger();
    writeSession(home, 'proj', 'sess-plain', [
      toolCall(YESTERDAY_BASE, 'ops_bash'),
      toolCall(YESTERDAY_BASE + 1000, 'ops_bash'),
      toolCall(YESTERDAY_BASE + 2000, 'ops_grep'),
      toolCall(YESTERDAY_BASE + 3000, 'ask_user_question'),
    ]);
    const result = await scanToolUsage({ dataDir, dshHome: home, log });
    const store = loadStore(dataDir, log);
    const tools = store.days[YESTERDAY]?.tools || {};
    check(
      '㉒-f **回归**：不含代理调用的样本，计数与改动前完全一致（4 次 / 3 个工具名 / 一个不多）',
      result.callsCounted === 4
        && store.days[YESTERDAY]?.calls === 4
        && tools.ops_bash === 2 && tools.ops_grep === 1 && tools.ask_user_question === 1
        && Object.keys(tools).length === 3,
      'callsCounted 4 / 当天 4 / ops_bash 2 / ops_grep 1 / ask_user_question 1（工具名正好 3 个）',
      `callsCounted ${result.callsCounted} / 当天 ${store.days[YESTERDAY]?.calls} / ${JSON.stringify(tools)}`,
    );
    for (const dir of [home, dataDir]) fs.rmSync(dir, { recursive: true, force: true });
  }

  // ⑦ 「代理工具名只有一份真相」：统计侧不许再抄一遍字面量。
  const statsSrc = fs.readFileSync(new URL('../lib/tool-usage-stats.js', import.meta.url), 'utf8');
  const policySrc = fs.readFileSync(new URL('../lib/policy.js', import.meta.url), 'utf8');
  const literal = PROXY_TOOL_NAME;   // ★ 从常量拿，测试里**不抄第二遍字面量**
  const policyHits = policySrc.split('\n').filter((line) => line.includes(`'${literal}'`));
  const statsHits = statsSrc.split('\n').filter((line) => line.includes(literal));
  check(
    '㉒-h 代理工具名**只有一份真相**：lib/policy.js 里定义一次，lib/tool-usage-stats.js 里 0 处字面量',
    policyHits.length === 1 && statsHits.length === 0,
    'policy.js 1 处（定义）、tool-usage-stats.js 0 处',
    `policy.js ${policyHits.length} 处 / tool-usage-stats.js ${statsHits.length} 处`
      + (statsHits.length ? `：${statsHits.join(' | ')}` : ''),
  );
}

/* ───────────────── 性能实测（--perf，只读真机目录） ───────────────── */

if (process.argv.includes('--perf')) {
  console.log('\n⑭ 性能实测（只读真机会话目录）');
  await runPerf();
}

finish('工具调用统计自检');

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
  const r1 = await scanToolUsage({ dataDir, dshHome: mirror.home, log });
  const ms1 = Date.now() - t1;
  console.log('');
  console.log(`     [1] 首次建库：${ms1} ms`
    + `（枚举 ${r1.filesTotal} 个窗口内文件，解压扫描 ${r1.filesScanned} 个，新增 ${r1.callsCounted} 次调用，读失败 ${r1.readErrors} 个）`);

  // ② 增量：没有变化
  const t2 = Date.now();
  const r2 = await scanToolUsage({ dataDir, dshHome: mirror.home, log });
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
  const r3 = await scanToolUsage({ dataDir, dshHome: mirror.home, log });
  const ms3 = Date.now() - t3;
  console.log(`     [3] 第二次增量（少量变化：${windowFiles.length} 个会话有新事件）：${ms3} ms`
    + `（枚举 ${r3.filesTotal} 个，扫描 ${r3.filesScanned} 个，新增 ${r3.callsCounted} 次）`);

  const store = loadStore(dataDir, log);
  console.log('');
  console.log(`     书签条数 = ${Object.keys(store.bookmarks).length}`);
  console.log(`     统计文件字节数 = ${fs.statSync(path.join(dataDir, TOOL_USAGE_STATS_FILE)).size}`);
  console.log(`     记了几天 = ${Object.keys(store.days).length}（窗口 ${DEFAULT_WINDOW_DAYS} 天）`);

  fs.rmSync(mirror.root, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
}
