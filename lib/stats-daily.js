/**
 * lib/stats-daily.js —— 「按天明细」的工具调用统计（task-36）。
 *
 * 它做什么：
 *   1. **只读**扫描 `<DSH_HOME>/sessions` 下的会话存档（zstd 解压 + 逐行 JSONL，
 *      读法照抄 `scripts/audit-tools.mjs` —— 不重新发明解压逻辑）；
 *   2. 把每一次 `tool/call` 事件按**本机本地日期**分桶，落成一份「最近 10 天」的明细
 *      （`<dataDir>/stats-daily.json`）；
 *   3. **书签式增量**：每个会话记一条「上次读到的事件时间」，下次只算比它新的事件
 *      ⇒ 同一个会话扫两次**不重复计数**、**不丢数据**。
 *
 * 它不做什么（硬约束）：
 *   - 不删、不移动、不重命名、**不写入** `<DSH_HOME>/sessions` 下的任何东西 —— 全程只读；
 *   - 不做全量扫：磁盘上 6114 个会话文件，全量解压要 1 分钟+（用户明确要求增量）。
 *     这里只处理「最近 N 天 mtime 内」且「上次扫描之后被动过」的那一批；
 *   - 不碰 `policy.json`（那是 `scripts/audit-tools.mjs` 的产物，只读）。
 *
 * ── 对外接口（设置页那张单用这两个就够） ──────────────────────────────
 *
 *   import { getRecentDays } from './stats-daily.js';
 *
 *   // 给定天数 N（1~10），返回最近 N 天（**不含当天**：从昨天往前数 N 天）的明细与合计：
 *   //   {
 *   //     windowDays: N,
 *   //     days: [{ date: '2026-12-08', calls: 123, sessions: 7, tools: { ops_bash: 80 } }, ...],
 *   //     calls: 合计调用次数,
 *   //     tools: { 工具名: 合计次数 },
 *   //     sessions: 合计（各天会话数之和）,
 *   //     distinctSessions: 去重后的会话数,
 *   //     updatedAt, lastRunAt,   // 这份统计是什么时候算的
 *   //   }
 *   const daily = getRecentDays(dataDir, 5);
 *
 *   ★ 它**自己**截取最近 N 天（不是把 10 天全丢给调用方自己切）；
 *     ★ 读不到统计文件时返回**空结构**（不抛错、不返回 null）——
 *       页面拿不到数据时显示「还没统计过」，不白屏。
 *
 * ── 定时刷新（插件启动时接上） ────────────────────────────────────────
 *
 *   import { startStatsDailyScheduler } from './stats-daily.js';
 *   const scheduler = startStatsDailyScheduler({ dataDir, dshHome, log });
 *   // 插件卸载时：scheduler.stop();
 *
 *   ★ 行为：过本地 0 点后 +60 秒跑一次；启动时若「当天还没刷过」⇒ 60 秒后补跑一次。
 *   ★ 全异步、失败只 warn —— **绝不阻塞插件启动**（扫描在后台跑，不占 apply 的同步路径）。
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import zlib from 'node:zlib';

/** zstd 异步解压（丢进 libuv 线程池 ⇒ 不占主线程的事件循环）。 */
const zstdDecompressAsync = util.promisify(zlib.zstdDecompress);

/** 落盘文件名（与 policy.json 同级，在 `<dataDir>` 里）。 */
export const STATS_DAILY_FILE = 'stats-daily.json';

/**
 * 存储结构版本。
 *   v1 = 按天窗口**含当天**（老口径：当天也记、书签也会越过当天的最后事件）；
 *   v2 = 按天窗口**不含当天**（新口径：当天延后到第二天记账）。
 * ★ 旧库由 `migrateStore` 一次性迁移（见那里的说明）。
 */
export const STORE_VERSION = 2;

/** 默认窗口：最近 10 天（用户 2026-12-08 拍板：下拉框上限 = 10 天）。 */
export const DEFAULT_WINDOW_DAYS = 10;

/** 窗口上限（存 10 天，也只允许取 10 天）。 */
export const MAX_WINDOW_DAYS = 10;

/** 窗口下限。 */
export const MIN_WINDOW_DAYS = 1;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 过 0 点之后延迟多少毫秒再跑（避开 0 点那一秒的写入高峰）。 */
const MIDNIGHT_DELAY_MS = 60 * 1000;

/** 启动补跑延迟（宿主启动后 60 秒再跑，不抢启动那一秒）。 */
const STARTUP_CATCHUP_DELAY_MS = 60 * 1000;

/** 并发解压的会话文件数（多了会抢磁盘，少了慢）。 */
const DEFAULT_CONCURRENCY = 6;

/**
 * 模块级并发闸：**同一时刻只允许一个扫描在跑**。
 *
 * ★ 为什么是模块级而不是每次调用传进来的：
 *   两个调用方（定时器 + 路由）各扫一次 ⇒ 两边都往同一个文件写 ⇒ 计数会翻倍。
 *   闸放在模块级 ⇒ 第二个调用直接被拒（返回 `{ skipped: true }`），绝不同时写盘。
 */
let scanInFlight = false;

/* ───────────────────────────── 日期工具（本地时区） ───────────────────────────── */

/**
 * 毫秒时间戳 → **本机本地日期**（`YYYY-MM-DD`）。
 *
 * ★ 为什么要本地时区而不是 UTC：
 *   用户看到的是「今天」；按 UTC 分桶的话，中国用户的「今天」从早上 8 点才开始 ——
 *   页面上「今天」那一栏会是错的。分桶一律用本地日期。
 *
 * @param {number} timeMs 毫秒时间戳
 * @returns {string} `YYYY-MM-DD`
 */
export function localDateKey(timeMs) {
  const d = new Date(timeMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 本地某一天 0 点的毫秒时间戳（`offsetDays` = 往前推几天）。
 * @param {number} nowMs
 * @param {number} [offsetDays]
 * @returns {number}
 */
export function localDayStartMs(nowMs, offsetDays = 0) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  if (offsetDays) d.setDate(d.getDate() - offsetDays);
  return d.getTime();
}

/**
 * 日期键加减天数（`YYYY-MM-DD` 是**日历日**，不是时刻 ⇒ 用 UTC 做算术最稳）。
 * @param {string} key `YYYY-MM-DD`
 * @param {number} delta 正数 = 往后，负数 = 往前
 * @returns {string}
 */
export function shiftDateKey(key, delta) {
  const parts = String(key).split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return key;
  const t = Date.UTC(parts[0], parts[1] - 1, parts[2]) + delta * DAY_MS;
  const d = new Date(t);
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${d.getUTCFullYear()}-${m}-${day}`;
}

/**
 * 最近 n 天的日期键（**从早到晚**：最老的一天 → **昨天**）。
 *
 * ★ 口径：**不含当天**。今天还没过完，这一天的数据永远是不完整的
 *   （用户此刻看到的「今天」会一路被改写），所以按天窗口从**昨天**开始数：
 *   `recentDateKeys(5)` = 今天-5 … 今天-1（**昨天**），一共 5 天。
 *
 * @param {number} n
 * @param {number} [nowMs]
 * @returns {string[]}
 */
export function recentDateKeys(n, nowMs = Date.now()) {
  const count = clampWindow(n);
  const keys = [];
  // 偏移 1 = 昨天 …… 偏移 count = 最老的那天（倒着推 ⇒ 结果仍从早到晚）。
  for (let i = count; i >= 1; i -= 1) keys.push(localDateKey(localDayStartMs(nowMs, i)));
  return keys;
}

/**
 * 把天数夹到 [1, 10]。
 * @param {number} n
 * @returns {number}
 */
export function clampWindow(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return DEFAULT_WINDOW_DAYS;
  return Math.min(MAX_WINDOW_DAYS, Math.max(MIN_WINDOW_DAYS, Math.floor(v)));
}

/* ───────────────────────────── 存储结构 ───────────────────────────── */

/**
 * 空存储（从零开始的样子）。
 *
 * ★ 结构说明：
 *   - `days[date]` = `{ calls, sessions, tools }` —— 某一天的明细；
 *   - `bookmarks[sessionKey]` = 该会话「上次读到的事件时间」（毫秒）—— **增量书签**；
 *   - `sessionDays[sessionKey]` = 该会话在窗口内**有活动的日子**（用来算「每天有几个会话」
 *     并且增量地维护它：同一天不重复计会话数）；
 *   - `lastScanStartedAt` = 上一次扫描**那天 0 点**（本地）—— 全局水位线（见 shouldScan）。
 *     ★ 它**不是**扫描开始的时刻：窗口外（当天）的事件是**延后记账**的，
 *       水位线若按「扫描开始时刻」算，会把「当天改过、之后没再动」的文件跳过 ⇒ 丢一整天。
 *
 * @returns {object}
 */
export function emptyStore() {
  return {
    version: STORE_VERSION,
    windowDays: DEFAULT_WINDOW_DAYS,
    days: {},
    bookmarks: {},
    sessionDays: {},
    updatedAt: '',
    lastRunAt: '',
    lastScanStartedAt: 0,
    scannedFiles: 0,
    totalCalls: 0,
  };
}

/**
 * 把读进来的（可能被人手改坏的）数据规整成**认得的样子**。
 *
 * ★ 坏数据不许原样喂给页面：每一项都校验，认不出的丢掉。
 * ★ `days[date].calls` **永远等于**该条 `tools` 的合计（按工具数是真相）——
 *   这样「每天的工具次数加起来 = 每天的总次数」这条恒等式永远成立。
 *
 * @param {unknown} raw
 * @returns {object}
 */
export function normalizeStore(raw) {
  const store = emptyStore();
  if (!raw || typeof raw !== 'object') return store;

  const version = Number(raw.version);
  if (Number.isFinite(version) && version > 0) store.version = Math.floor(version);

  const windowDays = Number(raw.windowDays);
  if (Number.isFinite(windowDays) && windowDays > 0) {
    store.windowDays = Math.min(MAX_WINDOW_DAYS, Math.floor(windowDays));
  }

  const days = raw.days && typeof raw.days === 'object' ? raw.days : {};
  for (const [date, entry] of Object.entries(days)) {
    if (!isDateKey(date)) continue;
    if (!entry || typeof entry !== 'object') continue;
    const tools = entry.tools && typeof entry.tools === 'object' ? entry.tools : {};
    /** @type {Record<string, number>} */
    const cleanTools = {};
    let sum = 0;
    for (const [name, count] of Object.entries(tools)) {
      if (typeof name !== 'string' || !name.trim()) continue;
      const n = Number(count);
      if (!Number.isFinite(n) || n <= 0) continue;
      const v = Math.floor(n);
      cleanTools[name] = v;
      sum += v;
    }
    const sessions = Number(entry.sessions);
    store.days[date] = {
      calls: sum,
      sessions: Number.isFinite(sessions) && sessions > 0 ? Math.floor(sessions) : 0,
      tools: cleanTools,
    };
  }

  const bookmarks = raw.bookmarks && typeof raw.bookmarks === 'object' ? raw.bookmarks : {};
  for (const [key, t] of Object.entries(bookmarks)) {
    if (!key) continue;
    const n = Number(t);
    if (!Number.isFinite(n) || n < 0) continue;
    store.bookmarks[key] = Math.floor(n);
  }

  const sessionDays = raw.sessionDays && typeof raw.sessionDays === 'object' ? raw.sessionDays : {};
  for (const [key, list] of Object.entries(sessionDays)) {
    if (!key || !Array.isArray(list)) continue;
    const days2 = [];
    for (const d of list) {
      if (!isDateKey(d)) continue;
      if (!days2.includes(d)) days2.push(d);
    }
    if (days2.length) store.sessionDays[key] = days2;
  }

  store.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : '';
  store.lastRunAt = typeof raw.lastRunAt === 'string' ? raw.lastRunAt : '';
  const scanAt = Number(raw.lastScanStartedAt);
  store.lastScanStartedAt = Number.isFinite(scanAt) && scanAt > 0 ? Math.floor(scanAt) : 0;
  const scanned = Number(raw.scannedFiles);
  store.scannedFiles = Number.isFinite(scanned) && scanned > 0 ? Math.floor(scanned) : 0;
  const total = Number(raw.totalCalls);
  store.totalCalls = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
  return store;
}

/**
 * 旧库迁移（**只做一次**：v1「窗口含当天」→ v2「窗口不含当天」）。
 *
 * ★ 为什么必须迁移：v1 的库里
 *   - `days[今天]` 是**不完整**的一天（老口径把当天也记了）；
 *   - 书签可能**已经越过**今天的最后事件（老口径读了就推进书签）。
 *   新口径下当天的调用要**第二天**才进窗口记账 ⇒ 不迁移的话：
 *   - `days[今天]` 会被 prune 掉（当天不在窗口）⇒ 那一天的数据**永久丢失**；
 *   - 书签已经越过今天 ⇒ 明天读不到今天的事件 ⇒ 同样**丢一整天**（升级当天显示 0 次）。
 *
 * ★ 迁移做四件事（**不重复计数**：旧的半截计数丢掉，靠重算拿回完整的那天）：
 *   ① 丢掉旧的 `days[今天]`（它是不完整的一天；新口径会重算一遍）；
 *   ② 把「已经越过今天 0 点」的书签**退回**到今天 0 点之前 ⇒ 今天的事件能被重算；
 *   ③ `sessionDays` 里的「今天」删掉（新口径从不记当天）；
 *   ④ 水位线换成新口径（那天的 0 点，而不是扫描开始的时刻）。
 *
 * @param {object} store
 * @param {number} [nowMs]
 * @returns {object} 同一个 store（就地迁移）
 */
export function migrateStore(store, nowMs = Date.now()) {
  if (!store || typeof store !== 'object') return store;
  const version = Number(store.version) || 1;
  if (version >= STORE_VERSION) return store;   // 已经是新口径 ⇒ 什么都不做

  const todayStart = localDayStartMs(nowMs);
  const todayKey = localDateKey(todayStart);

  // ① 旧的「今天」是不完整的一天 ⇒ 丢掉（重算才拿得到完整的那天）。
  if (store.days && typeof store.days === 'object') delete store.days[todayKey];

  // ② 书签已经越过今天 ⇒ 退回到今天 0 点之前（今天的事件明天能被重算一遍）。
  if (store.bookmarks && typeof store.bookmarks === 'object') {
    for (const [key, bm] of Object.entries(store.bookmarks)) {
      const t = Number(bm);
      if (Number.isFinite(t) && t >= todayStart) store.bookmarks[key] = todayStart - 1;
    }
  }

  // ③ sessionDays 里的「今天」在新口径下不存在。
  if (store.sessionDays && typeof store.sessionDays === 'object') {
    for (const [key, list] of Object.entries(store.sessionDays)) {
      const kept = (Array.isArray(list) ? list : []).filter((d) => d !== todayKey);
      if (kept.length) store.sessionDays[key] = kept;
      else delete store.sessionDays[key];
    }
  }

  // ④ 水位线换成新口径（那天的 0 点，而不是扫描开始的时刻）。
  const watermark = Number(store.lastScanStartedAt) || 0;
  if (watermark > 0) store.lastScanStartedAt = localDayStartMs(watermark);

  store.version = STORE_VERSION;
  return store;
}

/**
 * 日期键长得对不对。
 * @param {unknown} key
 * @returns {boolean}
 */
export function isDateKey(key) {
  return typeof key === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(key);
}

/**
 * 裁剪存储：**只保留最近 N 天**。
 *
 *   - `days` 里窗口外的那天直接删掉；
 *   - `sessionDays` 里窗口外的天删掉；一个会话在窗口内一天都不剩 ⇒ 整条删掉；
 *   - `bookmarks` 只保留「最近 N 天内有活动」的会话（否则它会无限增长）。
 *
 * @param {object} store
 * @param {{windowDays?:number, nowMs?:number}} [options]
 * @returns {object} 同一个 store（就地裁剪）
 */
export function pruneStore(store, options = {}) {
  const windowDays = clampWindow(options.windowDays ?? store?.windowDays ?? DEFAULT_WINDOW_DAYS);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const keep = new Set(recentDateKeys(windowDays, nowMs));

  for (const date of Object.keys(store.days)) {
    if (!keep.has(date)) delete store.days[date];
  }
  for (const [key, list] of Object.entries(store.sessionDays)) {
    const kept = list.filter((d) => keep.has(d));
    if (kept.length) store.sessionDays[key] = kept;
    else delete store.sessionDays[key];
  }
  for (const key of Object.keys(store.bookmarks)) {
    // 「最近 N 天内有活动」= 它在窗口内至少有一天被记过账。
    const active = (store.sessionDays[key] || []).some((d) => keep.has(d));
    if (!active) delete store.bookmarks[key];
  }
  store.windowDays = windowDays;
  return store;
}

/**
 * 把存储汇总成「最近 N 天」的对外形状。
 *
 * ★ 它**自己**截取最近 N 天（**不含当天**：从昨天往前数 N 天）——
 *   调用方拿到手的就是它要的那几天，不多不少。
 * ★ 窗口内没有记录的那天也会给一条（calls=0 / sessions=0 / tools={}）——
 *   页面画图需要连续的天轴。
 *
 * @param {object} store
 * @param {number} n 天数（1~10）
 * @param {{nowMs?:number}} [options]
 * @returns {{windowDays:number, days:Array<{date:string,calls:number,sessions:number,tools:Record<string,number>}>,
 *            calls:number, tools:Record<string,number>, sessions:number, distinctSessions:number,
 *            updatedAt:string, lastRunAt:string, storedDays:number}}
 */
export function summarizeStore(store, n = DEFAULT_WINDOW_DAYS, options = {}) {
  const windowDays = clampWindow(n);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const safe = store && typeof store === 'object' ? store : emptyStore();
  const keys = recentDateKeys(windowDays, nowMs);

  const days = keys.map((date) => {
    const day = safe.days && safe.days[date];
    return {
      date,
      calls: day ? day.calls : 0,
      sessions: day ? day.sessions : 0,
      tools: day && day.tools ? { ...day.tools } : {},
    };
  });

  /** @type {Record<string, number>} */
  const tools = {};
  let calls = 0;
  let sessions = 0;
  const sessionKeys = new Set();
  for (const day of days) {
    calls += day.calls;
    sessions += day.sessions;
    for (const [name, n2] of Object.entries(day.tools)) tools[name] = (tools[name] || 0) + n2;
  }
  for (const [key, list] of Object.entries(safe.sessionDays || {})) {
    if (list.some((d) => keys.includes(d))) sessionKeys.add(key);
  }

  return {
    windowDays,
    days,
    calls,
    tools,
    sessions,
    distinctSessions: sessionKeys.size,
    updatedAt: typeof safe.updatedAt === 'string' ? safe.updatedAt : '',
    lastRunAt: typeof safe.lastRunAt === 'string' ? safe.lastRunAt : '',
    storedDays: Object.keys(safe.days || {}).length,
  };
}

/* ───────────────────────────── 落盘 ───────────────────────────── */

/**
 * 统计文件的位置。
 * @param {string} dataDir
 * @returns {string}
 */
export function statsDailyPath(dataDir) {
  return path.join(dataDir, STATS_DAILY_FILE);
}

/**
 * 读存储（**三种情况都不许崩**）：
 *   ① 文件不存在 ⇒ 空存储（正常路径：还没统计过）；
 *   ② 坏 JSON    ⇒ 空存储 + warn 一句（不许静默吞：用户会以为统计没存上）；
 *   ③ 形状不认识 ⇒ 空存储（由 normalizeStore 逐项兜底）。
 *
 * @param {string} dataDir
 * @param {{warn?:Function}} [log]
 * @returns {object}
 */
export function loadStore(dataDir, log) {
  const file = statsDailyPath(dataDir);
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return emptyStore();   // 不存在 = 还没统计过（正常路径，不吵）
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    log?.warn?.(`dsh-tool-visibility: ${file} 是坏 JSON，按天统计从零开始：${String(error)}`);
    return emptyStore();
  }
  return normalizeStore(parsed);
}

/**
 * 写存储（原子写：先写 .tmp 再 rename）。写失败只 warn，**不许抛错**。
 * @param {string} dataDir
 * @param {object} store
 * @param {{warn?:Function}} [log]
 * @returns {boolean}
 */
export function saveStore(dataDir, store, log) {
  const file = statsDailyPath(dataDir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (error) {
    log?.warn?.(`dsh-tool-visibility: 写 ${file} 失败（按天统计没存上）：${String(error)}`);
    return false;
  }
}

/**
 * 对外主入口：取「最近 n 天」的按天明细。
 *
 * ★ 读不到就是**空结构**（不是 null、不是抛错）—— 页面拿不到数据时显示
 *   「还没统计过」，不白屏。
 *
 * @param {string} dataDir
 * @param {number} [n] 天数（1~10，超范围自动夹）
 * @param {{log?:object, nowMs?:number}} [options]
 * @returns {ReturnType<typeof summarizeStore>}
 */
export function getRecentDays(dataDir, n = DEFAULT_WINDOW_DAYS, options = {}) {
  const store = loadStore(dataDir, options.log);
  return summarizeStore(store, n, { nowMs: options.nowMs });
}

/* ───────────────────────────── 扫描（只读会话存档） ───────────────────────────── */

/**
 * 默认的 DSH 状态目录。
 * @returns {string}
 */
export function defaultDshHome() {
  return process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
}

/**
 * 列出**窗口内**的会话存档文件（**只读**：只 stat，不动任何东西）。
 *
 * ★ 为什么按 mtime 砍掉窗口外的文件：
 *   事件一定写在文件里 ⇒ 文件的 mtime ≥ 事件时间。
 *   mtime 早于窗口起点的文件，它的事件**必然**在窗口外 ⇒ 扫它纯属浪费。
 *   （磁盘上 6114 个文件，窗口内只有一小部分 —— 这一刀就是「不全量扫」的兑现。）
 *
 * @param {string} dshHome
 * @param {number} windowStartMs 窗口起点（毫秒）
 * @returns {Array<{file:string, mtime:number, size:number, key:string}>}
 */
export function listSessionFiles(dshHome, windowStartMs) {
  const root = path.join(dshHome, 'sessions');
  /** @type {Array<{file:string,mtime:number,size:number,key:string}>} */
  const out = [];
  let projects = [];
  try {
    projects = fs.readdirSync(root);
  } catch {
    return out;   // 没有 sessions 目录 ⇒ 没得扫（不是错误）
  }
  for (const project of projects) {
    const projectDir = path.join(root, project);
    let projectStat = null;
    try { projectStat = fs.statSync(projectDir); } catch { continue; }
    if (!projectStat.isDirectory()) continue;
    let sessions = [];
    try {
      sessions = fs.readdirSync(projectDir);
    } catch { continue; }
    for (const session of sessions) {
      const file = path.join(projectDir, session, 'session.v4.jsonl.zstd');
      let st = null;
      try { st = fs.statSync(file); } catch { continue; }
      if (!st.isFile()) continue;
      if (st.mtimeMs < windowStartMs) continue;
      out.push({ file, mtime: st.mtimeMs, size: st.size, key: `${project}/${session}` });
    }
  }
  return out;
}

/**
 * 这个会话文件要不要**再读一遍**。
 *
 * ★ 三条判据（从上到下，先命中先返回）：
 *   ① **全局水位线**：`mtime < lastScanStartedAt` ⇒ 这个文件在**上一次扫描那天 0 点之前**
 *      就定型了、之后没被动过 ⇒ 读它也读不出新东西 ⇒ 直接跳过（这是「提速的关键」：
 *      几千个文件里通常只有个位数会落到下面两条）。
 *      ★ 水位线取的是「上一次扫描**那天的 0 点**」，**不是**扫描开始的时刻：
 *        窗口外（当天）的事件是**延后记账**的（第二天才进窗口）—— 水位线若按
 *        「扫描开始时刻」算，「当天改过、之后没再动」的文件会被跳过 ⇒ 那天丢一整天。
 *   ② **任务原文的规则**：`mtime <= bookmark` ⇒ 文件比「上次读到的事件时间」还旧
 *      ⇒ 不可能有更新的事件 ⇒ 跳过。
 *   ③ 其它情况 ⇒ 要读（读的时候再按 `time > bookmark` 逐事件过滤）。
 *
 * @param {{mtime:number, key:string}} file
 * @param {object} store
 * @returns {boolean}
 */
export function shouldScan(file, store) {
  const watermark = Number(store?.lastScanStartedAt) || 0;
  if (watermark > 0 && file.mtime < watermark) return false;
  const bookmark = store?.bookmarks?.[file.key];
  if (bookmark !== undefined && file.mtime <= bookmark) return false;
  return true;
}

/**
 * 并发跑一批任务（固定并发数，不一次全开）。
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = [];
  const width = Math.max(1, Math.min(limit, items.length));
  for (let i = 0; i < width; i += 1) {
    runners.push((async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) break;
        results[index] = await worker(items[index], index);
      }
    })());
  }
  await Promise.all(runners);
  return results;
}

/**
 * 读一个会话文件，抽出里面的 `tool/call` 事件。
 *
 * ★ 读法照抄 `scripts/audit-tools.mjs`：zstd 解压 → 逐行 → 先用子串筛 → 再 JSON.parse；
 *   坏帧跳过，不中断整体扫描。
 *
 * @param {{file:string, mtime:number, key:string}} entry
 * @param {number|undefined} bookmark 该会话上次读到的事件时间（没有 = 第一次扫）
 * @param {Set<string>|null} [keepDates] 窗口内的日期；给了就**只**读窗口内的天
 * @returns {Promise<{key:string, counts:Map<string,Map<string,number>>, maxTime:number, calls:number, noTime:number}>}
 */
export async function readSessionCalls(entry, bookmark, keepDates = null) {
  const empty = { key: entry.key, counts: new Map(), maxTime: 0, calls: 0, noTime: 0 };
  let text = '';
  try {
    const buf = await fsp.readFile(entry.file);
    text = (await zstdDecompressAsync(buf)).toString('utf8');
  } catch {
    // 正在写入的会话可能读到半截帧 / 坏帧 ⇒ 跳过这个文件（不推进书签，下次重试）。
    return { ...empty, failed: true };
  }

  /** @type {Map<string, Map<string, number>>} */
  const counts = new Map();
  let maxTime = 0;
  let calls = 0;
  let noTime = 0;
  // 「没有 time 的事件」只在**第一次**扫这个会话时计（用文件 mtime 兜底分桶）。
  // 之后一律不计 ⇒ 同一个会话扫两次不会因为兜底而重复计数。
  const countNoTime = bookmark === undefined;

  for (const line of text.split('\n')) {
    if (!line.includes('"tool/call"')) continue;
    let event = null;
    try { event = JSON.parse(line); } catch { continue; }
    if (!event || event.type !== 'tool/call') continue;
    const name = event?.data?.name;
    if (typeof name !== 'string' || name.length === 0) continue;

    let at = Number(event.time);
    if (!Number.isFinite(at)) {
      noTime += 1;
      if (!countNoTime) continue;
      at = entry.mtime;   // 兜底：用文件 mtime 分桶
    }
    if (bookmark !== undefined && at <= bookmark) continue;   // ★ 增量闸：已算过的不再算

    const date = localDateKey(at);
    // ★ 窗口外的天（**今天**与更早）**不记、也不推进书签** ——
    //   否则今天的事件被书签跳过，明天（它变成「昨天」）就再也补不回来了。
    if (keepDates && !keepDates.has(date)) continue;
    let byTool = counts.get(date);
    if (!byTool) { byTool = new Map(); counts.set(date, byTool); }
    byTool.set(name, (byTool.get(name) || 0) + 1);
    calls += 1;
    if (at > maxTime) maxTime = at;
  }
  return { key: entry.key, counts, maxTime, calls, noTime, failed: false };
}

/**
 * 把一个会话文件的计数并进存储。
 * @param {object} store
 * @param {{key:string, counts:Map<string,Map<string,number>>, maxTime:number}} result
 * @param {Set<string>} keepDates 窗口内的日期
 * @returns {number} 记进去的调用次数
 */
export function applySessionCounts(store, result, keepDates) {
  const key = result.key;
  const prevDays = new Set(store.sessionDays[key] || []);
  const added = [];
  let addedCalls = 0;
  for (const [date, byTool] of result.counts) {
    if (!keepDates.has(date)) continue;
    let day = store.days[date];
    if (!day) {
      day = { calls: 0, sessions: 0, tools: {} };
      store.days[date] = day;
    }
    for (const [tool, n] of byTool) day.tools[tool] = (day.tools[tool] || 0) + n;
    day.calls = 0;
    for (const v of Object.values(day.tools)) day.calls += v;
    addedCalls += [...byTool.values()].reduce((a, b) => a + b, 0);
    if (!prevDays.has(date)) {
      day.sessions += 1;
      added.push(date);
    }
  }
  if (added.length) {
    const all = new Set([...(store.sessionDays[key] || []), ...added]);
    store.sessionDays[key] = [...all].sort();
  }
  // 书签只往前往：**只**记「比上次读到的事件时间更新」的那些事件的最大值。
  const prev = store.bookmarks[key];
  if (result.maxTime > 0 && (prev === undefined || result.maxTime > prev)) {
    store.bookmarks[key] = result.maxTime;
  }
  return addedCalls;
}

/**
 * 扫描进度（**只读给外面看**：设置页浮窗靠它算「还剩约 N 秒」）。
 *
 * ★ 为什么单独记一份：扫描本身的**行为一个字都不改** ——
 *   只是把「已经读到第几个文件」顺手记下来 ⇒ 外面能看见进度。
 * ★ 并发闸拒绝第二次调用时**不动**这份状态
 *   （正在跑的那一次的进度不能被第二次调用清掉）。
 *
 * @type {{inProgress:boolean, processed:number, total:number, startedAt:number|null}}
 */
let scanProgress = { inProgress: false, processed: 0, total: 0, startedAt: null };

/**
 * 当前扫描进度（**只读**；调用它不会改变扫描的任何行为）。
 *
 * @returns {{inProgress:boolean, processed:number, total:number, startedAt:number|null}}
 *   inProgress = 此刻有没有扫描在跑（没有 ⇒ false）；
 *   processed   = 已经读完的文件数；
 *   total       = 本次**要读**的文件总数（被跳过的那些不算 —— 它们根本不会被读）；
 *   startedAt   = 本次扫描的开始时刻（毫秒时间戳；空闲时是上一次扫描的时刻，没扫过就是 null）。
 */
export function getScanProgress() {
  return {
    inProgress: scanProgress.inProgress,
    processed: scanProgress.processed,
    total: scanProgress.total,
    startedAt: scanProgress.startedAt,
  };
}

/**
 * 扫一遍会话存档，把「最近 N 天」的按天明细更新进存储并落盘。
 *
 * ★ 全程**只读**会话存档；只有 `<dataDir>/stats-daily.json` 被写。
 * ★ 并发闸在模块级（`scanInFlight`）：第二次并发调用**直接被拒**，绝不两次同时写盘。
 * ★ 扫描进行中的进度用 `getScanProgress()` 读（**只读**，不改扫描行为）。
 *
 * @param {{dataDir:string, dshHome?:string, log?:object, windowDays?:number,
 *          nowMs?:number, concurrency?:number, persist?:boolean}} [options]
 * @returns {Promise<object>} 扫描读数
 */
export async function scanDailyStats(options = {}) {
  const started = Date.now();
  if (scanInFlight) {
    // ★ 并发闸拒绝第二次调用：**一个字都不改** scanProgress
    //   （正在跑的那一次的进度不能被这次拒绝清掉 —— 清掉了浮窗就会显示成「没在跑」）。
    return {
      skipped: true,
      reason: 'already-running',
      durationMs: 0,
      filesTotal: 0,
      filesScanned: 0,
      filesSkipped: 0,
      readErrors: 0,
      callsCounted: 0,
      noTimeEvents: 0,
      fullRecompute: false,
      store: null,
    };
  }
  scanInFlight = true;
  // ★ 扫描开始 ⇒ 进度状态复位成「这一次扫描的」（inProgress=true / processed=0）。
  scanProgress = { inProgress: true, processed: 0, total: 0, startedAt: started };
  try {
    const dataDir = options.dataDir;
    const dshHome = options.dshHome || defaultDshHome();
    const log = options.log || null;
    const windowDays = clampWindow(options.windowDays ?? DEFAULT_WINDOW_DAYS);
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const concurrency = Math.max(1, Number(options.concurrency) || DEFAULT_CONCURRENCY);

    const store = loadStore(dataDir, log);
    // ★ 旧库（口径含当天）**先迁移一次**：否则旧库里 days[今天] 那半截会被 prune 掉，
    //   而旧书签又已经越过今天 ⇒ 升级那天的一整天数据永久丢失（见 migrateStore）。
    migrateStore(store, nowMs);
    // ★ 窗口 = 「昨天往前数 windowDays 天」⇒ 最老的一天是**今天往前数 windowDays 天**
    //   （**不是** windowDays - 1 —— 少一天就等于把最老那天的会话文件漏在窗口外）。
    const windowStartMs = localDayStartMs(nowMs, windowDays);
    const keepDates = new Set(recentDateKeys(windowDays, nowMs));

    // ★ 一天内的**第一次**扫描 ⇒ **全量重算**（数字每天自己回到真实值）：
    //   · 删掉的会话不再留痕（旧库里的计数被清掉重算）；
    //   · 删掉再以**新会话 id** 恢复的同一批调用**只算一遍**（增量会算两遍）。
    //   判据 = 库里 lastRunAt 的**本地日期**（ranToday）—— **不靠调用方传参猜**：
    //   不管是 0 点定时器还是启动补跑，谁先跑谁就是「当天的第一次」。
    const fullRecompute = !ranToday(store, nowMs);
    if (fullRecompute) {
      store.days = {};
      store.sessionDays = {};
      store.bookmarks = {};
      store.totalCalls = 0;
    }

    const files = listSessionFiles(dshHome, windowStartMs);
    const todo = [];
    let filesSkipped = 0;
    for (const file of files) {
      // ★ 全量重算：**所有**窗口内的会话文件都读（不走水位线、也不走书签判断）。
      if (fullRecompute || shouldScan(file, store)) todo.push(file);
      else filesSkipped += 1;
    }

    // ★ 总数 = 本次**要读**的文件数（被水位线/书签跳过的那些不算 —— 它们根本不会被读）。
    scanProgress.total = todo.length;

    const results = await mapWithConcurrency(todo, concurrency, async (entry) => {
      try {
        return await readSessionCalls(entry, fullRecompute ? undefined : store.bookmarks[entry.key], keepDates);
      } finally {
        // ★ 读完一个文件（成功或失败都算）就 +1 ⇒ 外面能看见「读到第几个了」。
        //   ★ JS 单线程 ⇒ 这个自增**不会**丢也不会重（6 路并发下也一样）。
        scanProgress.processed += 1;
      }
    });

    let callsCounted = 0;
    let readErrors = 0;
    let noTimeEvents = 0;
    for (const result of results) {
      if (!result) continue;
      if (result.failed) { readErrors += 1; continue; }
      noTimeEvents += result.noTime || 0;
      callsCounted += applySessionCounts(store, result, keepDates);
    }

    // 水位线 = **本次扫描那天的 0 点**（不是扫描开始的时刻）：
    //   窗口外（当天）的事件是**延后**到第二天记账的 ⇒ 水位线若用「扫描开始时刻」，
    //   「当天改过、之后没再动」的文件会被 shouldScan 跳过 ⇒ 那天丢一整天。
    store.lastScanStartedAt = localDayStartMs(nowMs);
    store.windowDays = windowDays;
    store.scannedFiles = todo.length;
    store.totalCalls = Object.values(store.days).reduce((sum, day) => sum + day.calls, 0);
    store.updatedAt = new Date(nowMs).toISOString();
    store.lastRunAt = new Date(nowMs).toISOString();
    pruneStore(store, { windowDays, nowMs });

    if (options.persist !== false) saveStore(dataDir, store, log);

    return {
      skipped: false,
      reason: null,
      durationMs: Date.now() - started,
      filesTotal: files.length,
      filesScanned: todo.length,
      filesSkipped,
      readErrors,
      callsCounted,
      noTimeEvents,
      fullRecompute,
      store,
    };
  } finally {
    scanInFlight = false;
    // ★ 扫完了（成功或失败）⇒ 不再说「在跑」；进度数字**留着**
    //   （浮窗可以顺势显示「刚扫完 N 个文件」）。
    scanProgress.inProgress = false;
  }
}

/* ───────────────────────────── 定时触发 ───────────────────────────── */

/**
 * 到下一个本地 0 点还有多少毫秒。
 * @param {number} [nowMs]
 * @returns {number}
 */
export function msUntilNextLocalMidnight(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
  return next.getTime() - nowMs;
}

/**
 * 「今天是不是已经刷过了」（看 lastRunAt 的**本地日期**）。
 * @param {object} store
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function ranToday(store, nowMs = Date.now()) {
  const at = store?.lastRunAt;
  if (typeof at !== 'string' || !at) return false;
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return false;
  return localDateKey(t) === localDateKey(nowMs);
}

/**
 * 造一个「按天统计」的定时器。
 *
 * ★ 三条行为：
 *   ① **过 0 点 +60 秒**跑一次（算到下一个本地 0 点的毫秒数，到点后再等 60 秒）；
 *   ② **启动补跑**：今天还没刷过 ⇒ 启动后 60 秒跑一次；
 *   ③ 全异步、失败只 warn —— **绝不阻塞插件启动**，也绝不抛到调用方。
 *
 * @param {{dataDir:string, dshHome?:string, log?:object, windowDays?:number,
 *          timers?:{setTimeout:Function, clearTimeout:Function}, now?:Function}} [options]
 */
export function createStatsDailyScheduler(options = {}) {
  const dataDir = options.dataDir;
  const dshHome = options.dshHome || defaultDshHome();
  const log = options.log || null;
  const windowDays = clampWindow(options.windowDays ?? DEFAULT_WINDOW_DAYS);
  const timers = options.timers || { setTimeout, clearTimeout };
  const now = typeof options.now === 'function' ? options.now : () => Date.now();

  let stopped = false;
  let midnightTimer = null;
  let catchupTimer = null;

  /**
   * 跑一次扫描（带并发闸：上一次还没跑完就跳过这一次）。
   * @param {string} reason
   */
  const run = async (reason) => {
    if (stopped) return { skipped: true, reason: 'stopped' };
    try {
      const result = await scanDailyStats({ dataDir, dshHome, log, windowDays, nowMs: now() });
      if (result.skipped) {
        log?.debug?.(`dsh-tool-visibility: 按天统计跳过（${result.reason}）`);
      } else {
        log?.info?.(`dsh-tool-visibility: 按天统计已刷新（${reason}）：`
          + `扫描 ${result.filesScanned}/${result.filesTotal} 个会话，新增 ${result.callsCounted} 次调用，`
          + `耗时 ${result.durationMs} ms`);
      }
      return result;
    } catch (error) {
      // ★ 失败只 warn：统计刷不出来不该把插件拖垮。
      log?.warn?.(`dsh-tool-visibility: 按天统计刷新失败（已忽略）：${String(error)}`);
      return { skipped: true, reason: 'error', error: String(error) };
    }
  };

  const scheduleMidnight = () => {
    if (stopped) return;
    const delay = msUntilNextLocalMidnight(now()) + MIDNIGHT_DELAY_MS;
    midnightTimer = timers.setTimeout(() => {
      midnightTimer = null;
      void run('midnight').then(() => scheduleMidnight());
    }, delay);
    // 不许因为这个定时器把宿主进程吊着不退出。
    if (midnightTimer && typeof midnightTimer.unref === 'function') midnightTimer.unref();
  };

  const start = () => {
    if (stopped) return;
    scheduleMidnight();
    // ★ 启动补跑：今天还没刷过 ⇒ 60 秒后跑一次。
    let store = null;
    try {
      store = loadStore(dataDir, log);
    } catch {
      store = null;
    }
    if (!ranToday(store, now())) {
      catchupTimer = timers.setTimeout(() => {
        catchupTimer = null;
        void run('startup-catchup');
      }, STARTUP_CATCHUP_DELAY_MS);
      if (catchupTimer && typeof catchupTimer.unref === 'function') catchupTimer.unref();
    }
  };

  const stop = () => {
    stopped = true;
    if (midnightTimer) { timers.clearTimeout(midnightTimer); midnightTimer = null; }
    if (catchupTimer) { timers.clearTimeout(catchupTimer); catchupTimer = null; }
  };

  return {
    start,
    stop,
    run,
    get stopped() { return stopped; },
  };
}

/**
 * 造一个定时器并**立刻启动**（插件启动时用这个）。
 *
 * ★ 用法：
 *   const scheduler = startStatsDailyScheduler({ dataDir, dshHome, log });
 *   // 插件卸载时：scheduler.stop();
 *
 * @param {object} [options] 同 createStatsDailyScheduler
 * @returns {ReturnType<typeof createStatsDailyScheduler>}
 */
export function startStatsDailyScheduler(options = {}) {
  const scheduler = createStatsDailyScheduler(options);
  try {
    scheduler.start();
  } catch (error) {
    // ★ 启动定时器失败也不许拖垮插件。
    options?.log?.warn?.(`dsh-tool-visibility: 按天统计定时器启动失败（已忽略）：${String(error)}`);
  }
  return scheduler;
}
