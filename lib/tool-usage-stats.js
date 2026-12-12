/**
 * lib/tool-usage-stats.js —— 工具调用统计（task-36 / t24 改名）。
 *
 * ★ 名字说清楚：**扫描是全量的**（每次都读窗口内全部会话文件），**结果按天存放**
 *   （每天每个工具多少次）—— 「按天」只描述结果的形状，不是扫描方式。
 *
 * 它做什么：
 *   1. **只读**扫描 `<DSH_HOME>/sessions` 下的会话存档（zstd 解压 + 逐行 JSONL，
 *      读法照抄 `scripts/audit-tools.mjs` —— 不重新发明解压逻辑）；
 *   2. 把每一次 `tool/call` 事件按**本机本地日期**分桶，落成一份「最近 10 天」的按天结果
 *      （`<dataDir>/tool-usage-stats.json`；旧名字 `stats-daily.json` 只读迁移）；
 *   3. **每次扫描都是全量重算**（2026-12-10 t17 拍板）：把窗口内（最近 N 天 mtime 内）的
 *      **全部**会话文件读一遍、从零重建按天表 —— 同一个会话扫两次不会翻倍（每次都从零算），
 *      一次扫歪了（扫出空表）下一次也能自己回到真实值。
 *
 * ★ **没有「增量」了**：以前的「每个会话的增量书签 / 全局水位线 / 按水位线筛文件的函数」
 *   已经整段删除（见 STORE_VERSION 与 normalizeStore 里的说明）—— 增量在真机上出过一次事故：
 *   水位线推到当天 0 点之后，窗口内的文件全被当成「没动过」跳过 ⇒ 扫出空表、还救不回来。
 *   全量重算是唯一的路径。
 *
 * 它不做什么（硬约束）：
 *   - 不删、不移动、不重命名、**不写入** `<DSH_HOME>/sessions` 下的任何东西 —— 全程只读；
 *   - 不读窗口外的会话文件（`mtime` 比窗口起点还老的那些，读了也只会落在窗口外）；
 *   - 不碰 `policy.json`（那是 `scripts/audit-tools.mjs` 的产物，只读）。
 *
 * ── 对外接口（设置页那张单用这两个就够） ──────────────────────────────
 *
 *   import { getRecentDays } from './tool-usage-stats.js';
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
 *   import { startToolUsageStatsScheduler } from './tool-usage-stats.js';
 *   const scheduler = startToolUsageStatsScheduler({ dataDir, dshHome, log });
 *   // 插件卸载时：scheduler.stop();
 *
 *   ★ 行为：过本地 0 点后 **+10 秒**跑一次；启动时按「今天跑过**且**上次扫得健康」判断 ——
 *     今天没扫过（含**首次安装**）⇒ 10 秒后补扫；今天扫过但**上次扫出空表 / 有读错误**
 *     ⇒ 10 秒后**全量重扫一次**自愈（同一天最多一次）。
 *   ★ 全异步、失败只 warn —— **绝不阻塞插件启动**（扫描在后台跑，不占 apply 的同步路径）。
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import v8 from 'node:v8';
import vm from 'node:vm';

// ★ 代理工具名从 lib/policy.js 来（**唯一出处**，这里不许再抄一遍字面量）。
//   依赖方向：tool-usage-stats.js → policy.js → packages.js → official-bundles.js；
//   这条链上没有任何文件 import 本模块（只有 lib/index.js import 它）⇒ 无环；
//   policy.js / packages.js 顶层只有常量与函数声明（无 IO）⇒ 不拖慢统计（统计是纯 node 侧）。
import { PROXY_TOOL_NAME } from './policy.js';

/**
 * zstd 异步解压（丢进 libuv 线程池 ⇒ 不占主线程的事件循环）。
 *
 * ★ 刻意**在调用时才**读 `zlib.zstdDecompress`（不 promisify 一次就锁死）：
 *   ① 宿主运行时如果没有这个 API（更老的 Node），每次调用都能如实探到并降级；
 *   ② 自检可以临时包一层来统计「同时在飞的解压任务数」，把并发上限钉住。
 */
export const ZSTD_FRAME_CONCURRENCY = 4;

/** 找 tool/call 用的字节标记（在 Buffer 上 indexOf，避免每帧 toString）。 */
const ZSTD_TOOL_MARKER_BYTES = Buffer.from('"tool/call"', 'utf8');

/**
 * 外部内存阈值：zlib 解出来的 Buffer **不在 V8 堆里**，堆不涨 V8 就懒得回收 ——
 * 实测 8110 帧（34MB 解压后）能一路堆到 40MB 才回收。这里每 16 帧看一眼
 * `arrayBuffers`，超过阈值就主动收一次，**峰值因此不随文件大小线性增长**。
 * ★ 拿 gc 的方式：v8.setFlagsFromString('--expose-gc') + vm.runInNewContext('gc')；
 *   拿不到就安静放弃（只是少了一次主动回收，不影响正确性）。
 */
const ZSTD_EXTERNAL_GC_THRESHOLD = 8 * 1024 * 1024;

/**
 * 帧数超过这个数才算「大文件」，才值得开主动回收。
 * ★ 为什么不一刀切全开：强制 GC 在大文件上很划算（一次 34MB 文件 4 次回收、约 0.8 秒），
 *   但全量扫描有 1519 个文件，每个都回收会把 17.9 秒拖到 40 秒以上（实测）。
 *   实测窗口内 >2000 帧的只有 16 个文件，只对它们开回收既有界又不拖慢整体。
 */
const ZSTD_BIG_FILE_FRAMES = 2000;
let forcedGc;
function collectIfExternalPressure() {
  // ★ 看**external** 而不是 arrayBuffers：不同运行时对同一批 zlib Buffer 的归类不一样
  //   （命令行 Node 算 arrayBuffers，Electron 的 Node 只算进 external，arrayBuffers 一直是 0）。
  if (process.memoryUsage().external < ZSTD_EXTERNAL_GC_THRESHOLD) return false;
  if (forcedGc === undefined) {
    try {
      v8.setFlagsFromString('--expose-gc');
      forcedGc = vm.runInNewContext('gc');
    } catch {
      forcedGc = null;
    }
  }
  if (typeof forcedGc !== 'function') return false;
  try {
    forcedGc();
    return true;
  } catch {
    forcedGc = null;
    return false;
  }
}

/**
 * 单个会话文件的**帧数硬上限**与**时间预算**（单文件保险）。
 *
 * ★ 为什么要有：真机上一份日志能有 3 万帧，恶意/损坏的文件可以有无限帧。
 *   超限就放弃这个文件并记一条日志（读错误计数里如实加上），**绝不把异常抛到扫描层**。
 */
const MAX_ZSTD_FRAMES_PER_FILE = 200000;
const MAX_ZSTD_FILE_BUDGET_MS = 60 * 1000;
function zstdDecompressAsync(buf) {
  return new Promise((resolve, reject) => {
    zlib.zstdDecompress(buf, (error, out) => (error ? reject(error) : resolve(out)));
  });
}

/** 运行时到底有没有 zstd 解压能力（**每次现探**，不缓存 —— 与运行时版本解耦）。 */
export function canDecompressZstd() {
  return typeof zlib.zstdDecompress === 'function' && typeof zlib.zstdDecompressSync === 'function';
}

/* ─────────── zstd **多帧**拆解（t19：根因修复） ───────────
 *
 * ★ 病是什么：会话日志 `<session>/session.v4.jsonl.zstd` 是**一帧一帧追加**出来的
 *   （每写一批就来一帧，实测一个文件能有 2 万多帧）。Node 的 zstd 解压遇到
 *   **多帧拼接**时**只解第一帧、而且不抛错**（v24.15.0 实测：34340937 字节的日志
 *   只解出 252 字节）。宿主（Electron 带的旧 Node）就是这种表现 ⇒ 统计扫描
 *   callsCounted=0、readErrors=0（因为它“成功”了）；而自检跑在命令行新 Node 上永远绿。
 *
 * ★ 解法：**按 zstd 帧结构**把文件切成一帧一帧，逐帧解压再拼起来。
 *   **不靠扫 magic 字节硬切** —— 压缩块里完全可能出现同样的字节序列，扫到就切会把
 *   帧切坏。必须走结构：magic → 帧头（FHD / Window_Descriptor / Dictionary_ID /
 *   Frame_Content_Size）→ 逐块（3 字节块头：末块标志 + 块类型 + 块大小）直到末块，
 *   帧头里带 Content_Checksum 的再跳过 4 字节校验和。
 *
 * ★ 可跳过帧（magic 0x184D2A50~0x184D2A5F）：后面跟 4 字节长度 + 内容，按长度整段跳过
 *   （它不属于任何帧的内容，不能算进解压结果）。
 */

/** 标准 zstd 帧的 magic（小端读出来是 0xFD2FB528）。 */
const ZSTD_MAGIC = 0xfd2fb528;
/** 可跳过帧的 magic 区间。 */
const ZSTD_SKIPPABLE_MIN = 0x184d2a50;
const ZSTD_SKIPPABLE_MAX = 0x184d2a5f;

/**
 * 从 `start`（指向 magic）往后走完**一个** zstd 帧，返回帧尾偏移（不含）。
 * @param {Buffer} buf
 * @param {number} start
 * @returns {number} 帧尾偏移；结构不认得（截断 / 保留位 / 保留块类型）返回 -1
 */
function zstdFrameEnd(buf, start) {
  let pos = start + 4;                       // 跳过 magic
  if (pos >= buf.length) return -1;
  const fhd = buf[pos];
  pos += 1;
  const fcsFlag = (fhd >> 6) & 0x3;          // Frame_Content_Size_flag
  const singleSegment = (fhd >> 5) & 0x1;    // Single_Segment_flag
  const checksumFlag = (fhd >> 2) & 0x1;     // Content_Checksum_flag
  const dictIdFlag = fhd & 0x3;              // Dictionary_ID_flag
  if ((fhd & 0x18) !== 0) return -1;         // bit4 unused / bit3 reserved 必须为 0
  if (!singleSegment) pos += 1;              // Window_Descriptor
  pos += [0, 1, 2, 4][dictIdFlag];           // Dictionary_ID
  pos += fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag];
  if (pos > buf.length) return -1;
  for (;;) {
    if (pos + 3 > buf.length) return -1;
    const header = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16);
    pos += 3;
    const last = header & 0x1;
    const type = (header >> 1) & 0x3;
    const size = header >>> 3;
    if (type === 3) return -1;               // 保留块类型 ⇒ 这不是我们认得的帧
    pos += type === 1 ? 1 : size;            // RLE 块（type=1）只占 1 字节
    if (pos > buf.length) return -1;
    if (last === 1) break;
  }
  if (checksumFlag) pos += 4;
  return pos <= buf.length ? pos : -1;
}

/**
 * 按帧结构把一个 zstd 文件切成若干帧的偏移区间（含可跳过帧的跳过处理）。
 *
 * @param {Buffer} buf
 * @returns {{frames: Array<[number, number]>, trailing: number}}
 *   frames   = 每个标准帧的 [start, end)；
 *   trailing = 认不出来之后剩下的字节数（尾部垃圾 / 半截帧，**不猜、不切**）。
 */
export function splitZstdFrames(buf) {
  /** @type {Array<[number, number]>} */
  const frames = [];
  if (!Buffer.isBuffer(buf) || buf.length === 0) return { frames, trailing: 0 };
  let offset = 0;
  while (offset + 4 <= buf.length) {
    const magic = buf.readUInt32LE(offset);
    if (magic >= ZSTD_SKIPPABLE_MIN && magic <= ZSTD_SKIPPABLE_MAX) {
      if (offset + 8 > buf.length) break;
      const payload = buf.readUInt32LE(offset + 4);
      const next = offset + 8 + payload;
      if (next > buf.length) break;
      offset = next;
      continue;
    }
    if (magic !== ZSTD_MAGIC) break;
    const end = zstdFrameEnd(buf, offset);
    if (end <= offset) break;
    frames.push([offset, end]);
    offset = end;
  }
  return { frames, trailing: buf.length - offset };
}

/**
 * 按帧**逐帧**解压，把每帧解出来的文本依次交出去（**不把整份内容拼起来**）。
 *
 * ★ 为什么不能「一次性全部解压再拼」：会话日志能有上万帧，扫描又是 6 个文件并发 ——
 *   那样会把几万个解压任务同时压进 libuv 线程池（默认只有 4 个线程），
 *   真机上直接把宿主原生崩了（0xffff7003）。这里两道保险：
 *   ① **并发硬上限 4**（常量，调用方放大不了）；
 *   ② **有序消费**：最多 4 个解压在飞，解出来一个就交出去、马上丢弃 ——
 *      内存峰值从「整份 34MB 文本」降到「几帧 × 约 117KB」。
 *
 * ★ 单帧 / 认不出帧结构时退回 Node 原生解压（与改动前行为一致）。
 * ★ 某一帧坏了只跳过那一帧（**不崩**、也不污染其它帧）。
 *
 * @param {Buffer} buf
 * @yields {string} 每一帧解出来的文本（UTF-8）
 */
async function* iterateZstdFrameBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return;
  const { frames } = splitZstdFrames(buf);
  if (frames.length === 0) {
    yield await zstdDecompressAsync(buf);
    return;
  }
  /** @type {Map<number, Promise<Buffer|null>>} 下标 → 已排队的解压（最多 4 个） */
  const pending = new Map();
  let nextToStart = 0;
  for (let index = 0; index < frames.length; index += 1) {
    while (nextToStart < frames.length && pending.size < ZSTD_FRAME_CONCURRENCY) {
      const [start, end] = frames[nextToStart];
      pending.set(nextToStart, zstdDecompressAsync(buf.subarray(start, end)).catch(() => null));
      nextToStart += 1;
    }
    const promise = pending.get(index);
    pending.delete(index);
    if (!promise) continue;
    const out = await promise;
    if (out) yield out;               // ★ 交出去的是 Buffer（不 toString：那是每帧一次 4KB 垃圾）
  }
}
/** 落盘文件名（与 policy.json 同级，在 `<dataDir>` 里）。 */
export const TOOL_USAGE_STATS_FILE = 'tool-usage-stats.json';

/**
 * 旧文件名（t24 之前的名字）：**只读不写** —— 用户升级上来时只有这个文件，
 * 读它把数据接过来，下一次扫描写成新名字（旧文件原样留着，不删）。
 */
export const LEGACY_STATS_FILE = 'stats-daily.json';

/**
 * 存储结构版本。
 *   v1 = 按天窗口**含当天**（老口径：当天也记、书签也会越过当天的最后事件）；
 *   v2 = 按天窗口**不含当天**（新口径：当天延后到第二天记账）；
 *   v3 = **去掉增量机制**（2026-12-10 t17）：不再有「每个会话的增量书签」和「全局水位线」
 *        这两个字段，每次扫描都全量重算 ⇒ 旧库里这两个字段读进来直接丢掉（见 normalizeStore）。
 *
 * ★ 为什么不需要「迁移函数」：v1→v2 那次要迁移，是因为旧库里的「当天半截数据」和
 *   「已经越过的书签」**不迁移就会丢一整天**；而现在每次扫描都从会话存档从零重算，
 *   **第一次扫描就把旧库全部覆盖成真实值** —— 迁移这件事本身已经没有意义了。
 */
export const STORE_VERSION = 3;

/** 默认窗口：最近 10 天（用户 2026-12-08 拍板：下拉框上限 = 10 天）。 */
export const DEFAULT_WINDOW_DAYS = 10;

/** 窗口上限（存 10 天，也只允许取 10 天）。 */
export const MAX_WINDOW_DAYS = 10;

/** 窗口下限。 */
export const MIN_WINDOW_DAYS = 1;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 过 0 点之后延迟多少毫秒再跑（避开 0 点那一秒的写入高峰）。
 *
 * ★ 2026-12-10 用户拍板：**从 60 秒改成 10 秒**，与启动补扫保持一致
 *   （原话：「0点的也改成10秒，保持一致」）。两种触发用同一个延迟，
 *   用户就不用记「这个 10 秒、那个 60 秒」。
 */
const MIDNIGHT_DELAY_MS = 10 * 1000;

/**
 * 启动补跑延迟（宿主启动后多久补扫一次）。
 *
 * ★ 2026-12-10 用户拍板：**从 60 秒改成 10 秒**（原话：「这个有点太久了，你改成10秒吧」）——
 *   装了插件要等一分钟才看到统计，太久了；10 秒既避开启动那一秒的争抢，又不用干等。
 */
const STARTUP_CATCHUP_DELAY_MS = 10 * 1000;

/**
 * 同时读几个会话文件。
 *
 * ★ t19 把默认值从 6 降到 **1**：帧级解压已经占满 libuv 线程池（4 个），多开文件
 *   不再提速，只是把几份压缩日志**同时**压进内存。真机实测（1519 个窗口文件 / 1114MB）：
 *     6 路 → 20.7s / 内存峰值 622MB
 *     3 路 → 20.3s / 490MB
 *     2 路 → 20.4s / 416MB
 *     1 路 → 22.1s / **371MB**
 *   耗时几乎一样，内存差了 250MB —— 宿主刚因为并发压垮线程池原生崩过一次
 *   （0xffff7003），这里选保守的那一档。
 */
const DEFAULT_CONCURRENCY = 1;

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
 * ★ 结构说明（**这里只有结果数据和自愈读数，没有任何增量状态**）：
 *   - `days[date]` = `{ calls, sessions, tools }` —— 某一天的明细（结果：每天每个工具多少次、
 *     有几个会话）；
 *   - `sessionDays[sessionKey]` = 该会话在窗口内**有活动的日子**（结果：用来算
 *     `distinctSessions` 去重会话数，UI 要用）。★ 它**不是**增量书签：每次扫描都从零重建；
 *   - `lastScan` = 上一次扫描的**读数**（filesTotal / filesScanned / filesSkipped / readErrors /
 *     callsCounted / daysWithData / fullRecompute / at）—— 启动时要靠它判断「上次扫得健不健康」
 *     （见 isLastScanHealthy）。**以前只记 lastRunAt，只能知道「跑过没有」，不知道「扫出东西没有」**
 *     ⇒ 真机上出现过 0 点那次扫出空表，之后每次重启都被「今天跑过了」挡住，一整天都是空表。
 *   - `lastRetryDay` = 上一次**自愈重试**那天的本地日期键（`YYYY-MM-DD`）——
 *     同一天最多重试一次，避免每次重启都重扫（见 planStartupCatchup）。
 *
 * ★ 已删除（t17，增量机制的残留，**这里不该再出现**）：
 *   增量书签（每个会话「上次读到的事件时间」）与全局水位线（「扫描那天的 0 点」）。
 *   它们连同「按水位线筛这个文件要不要读」的那个函数一起删掉了 —— 全量扫描不需要它们。
 *
 * @returns {object}
 */
export function emptyStore() {
  return {
    version: STORE_VERSION,
    windowDays: DEFAULT_WINDOW_DAYS,
    days: {},
    sessionDays: {},
    updatedAt: '',
    lastRunAt: '',
    scannedFiles: 0,
    totalCalls: 0,
    lastScan: {
      at: '',
      filesTotal: 0,
      filesScanned: 0,
      filesSkipped: 0,
      readErrors: 0,
      callsCounted: 0,
      fullRecompute: false,
      daysWithData: 0,
    },
    lastRetryDay: '',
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

  // ★ 版本号**一律盖成当前版本**：读到旧库时我们只认「认得的那几个键」，
  //   写回去就是新形状 —— 老库里的版本号没有保留的意义（t17）。
  store.version = STORE_VERSION;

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

  // ★ 旧库里的「增量书签」字段**故意不读**：它是 t17 删掉的增量机制残留，
  //   读它没有用（每次扫描都全量重算），留着它只会让新库又长回旧形状。
  //   ★ 读旧文件**不许报错**：认不出的字段一律忽略，`normalizeStore` 只拷贝认得的那几个键
  //     ⇒ 旧文件读得进来，写回去就是新形状（残留字段自然消失）。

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
  // ★ 旧库里的「全局水位线」字段同样**故意不读** —— 它是 t17 删掉的
  //   增量机制残留；现在没有任何代码会按它筛文件（每次都是全量）。
  const scanned = Number(raw.scannedFiles);
  store.scannedFiles = Number.isFinite(scanned) && scanned > 0 ? Math.floor(scanned) : 0;
  const total = Number(raw.totalCalls);
  store.totalCalls = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;

  // ★ 上一次扫描的读数：**认不出就整块当「没记过」**（空读数）——
  //   启动时会据此判「不健康 ⇒ 重试一次」；宁可多扫一次，也不要拿一份来历不明的读数当健康。
  const lastScan = raw.lastScan && typeof raw.lastScan === 'object' ? raw.lastScan : {};
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
  store.lastScan = {
    at: typeof lastScan.at === 'string' ? lastScan.at : '',
    filesTotal: num(lastScan.filesTotal),
    filesScanned: num(lastScan.filesScanned),
    filesSkipped: num(lastScan.filesSkipped),
    readErrors: num(lastScan.readErrors),
    callsCounted: num(lastScan.callsCounted),
    fullRecompute: lastScan.fullRecompute === true,
    daysWithData: num(lastScan.daysWithData),
  };
  store.lastRetryDay = isDateKey(raw.lastRetryDay) ? raw.lastRetryDay : '';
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
 *   - `sessionDays` 里窗口外的天删掉；一个会话在窗口内一天都不剩 ⇒ 整条删掉。
 *
 * ★ 以前还有一条「增量书签只保留最近 N 天内有活动的会话」—— 那套增量机制在 t17
 *   被整段删掉了，所以这条裁剪规则跟着消失。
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
export function toolUsageStatsPath(dataDir) {
  return path.join(dataDir, TOOL_USAGE_STATS_FILE);
}

/** 旧文件的位置（迁移只读）。 */
export function legacyStatsPath(dataDir) {
  return path.join(dataDir, LEGACY_STATS_FILE);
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
  const file = toolUsageStatsPath(dataDir);
  let raw = '';
  let usedLegacy = false;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    // ★ 迁移（t24）：旧名字的统计文件就当新文件读 —— 数据一点不丢。
    //   下一次扫描会把它写成新名字（旧文件原样留着，不删、不报错）。
    const legacy = legacyStatsPath(dataDir);
    try {
      raw = fs.readFileSync(legacy, 'utf8');
      usedLegacy = true;
      log?.info?.(`dsh-tool-visibility: 读到旧统计文件 ${legacy}，本次照常使用（下次扫描写成 ${file}）`);
    } catch {
      return emptyStore();   // 两个都不存在 = 还没统计过（正常路径，不吵）
    }
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    log?.warn?.(`dsh-tool-visibility: ${usedLegacy ? legacyStatsPath(dataDir) : file} 是坏 JSON，统计从零开始：${String(error)}`);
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
  const file = toolUsageStatsPath(dataDir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (error) {
    log?.warn?.(`dsh-tool-visibility: 写 ${file} 失败（统计没存上）：${String(error)}`);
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
 * 从**代理调用**的 arguments 里取出「被代理的那个真实工具名」。
 *
 * ★ 为什么需要它（2026-12-11，bug 1）：
 *   代理调用在会话日志里**只有一条** tool/call，名字是代理工具自己；
 *   被代理的真实工具名写在 `arguments` 里，宿主**不为它另发** tool/call
 *   ⇒ 只按 `data.name` 计 ⇒ 真实工具一次都没算到自己头上（真机上 job_output 少算 8.8 倍）。
 *
 * ★ arguments 有两种形状，**两种都要收**：
 *   ① JSON 字符串（真机实测 14986 条 tool/call 全是这个形状）：
 *      `'{"tool":"job_output","arguments":"{\\"jobId\\":\\"…\\"}"}'`；
 *   ② 已经是对象：`{ tool: 'job_output', arguments: { … } }`。
 *
 * ★ 拿不到就**老实说没有**（返回 null）：解析失败、没有 tool 字段、tool 不是非空字符串、
 *   或者 tool 就是代理工具自己（自指，重复计没有意义）
 *   ⇒ 调用方**只记代理工具那一笔**。**不抛错、不猜。**
 *
 * @param {unknown} raw event.data.arguments
 * @returns {string|null} 真实工具名；拿不到返回 null
 */
function resolveProxyTargetName(raw) {
  let args = raw;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return null; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const tool = args.tool;
  if (typeof tool !== 'string') return null;
  const name = tool.trim();
  if (!name) return null;
  if (name === PROXY_TOOL_NAME) return null;   // ★ 自指：代理自己调自己 ⇒ 不重复计
  return name;
}

/**
 * 读一个会话文件，抽出里面的 `tool/call` 事件。
 *
 * ★ 读法照抄 `scripts/audit-tools.mjs`：zstd 解压 → 逐行 → 先用子串筛 → 再 JSON.parse；
 *   坏帧跳过，不中断整体扫描。
 *
 * @param {{file:string, mtime:number, key:string}} entry
 * @param {Set<string>|null} [keepDates] 窗口内的日期；给了就**只**读窗口内的天
 * @returns {Promise<{key:string, counts:Map<string,Map<string,number>>, calls:number, noTime:number}>}
 *
 * ★ t17：以前这里还有一个 `bookmark` 参数（增量书签：只算比它新的事件）。
 *   全量扫描之后**每次都是第一次读**，这个参数和它的 `maxTime` 返回值一起删掉了。
 */
export async function readSessionCalls(entry, keepDates = null, limits = {}) {
  const empty = { key: entry.key, counts: new Map(), calls: 0, noTime: 0 };

  // ★ ① 能力探测（**每次现探**，与运行时版本解耦）：宿主运行时连 zstd 都没有 ⇒
  //   记一条日志（由调用方 scanToolUsage 统一打）、跳过这个文件、**不抛错**，
  //   插件照常加载、设置页照常打开。
  if (!canDecompressZstd()) return { ...empty, failed: true, reason: 'no-zstd' };

  /** @type {Map<string, Map<string, number>>} */
  const counts = new Map();
  let calls = 0;
  let noTime = 0;

  /** 一帧里只把**含 tool/call 的那几行**切出来解析（别的行连字符串都不分配）。 */
  function handleLine(line) {
    if (!line.includes('"tool/call"')) return;
    let event = null;
    try { event = JSON.parse(line); } catch { return; }
    if (!event || event.type !== 'tool/call') return;
    const name = event?.data?.name;
    if (typeof name !== 'string' || name.length === 0) return;

    let at = Number(event.time);
    if (!Number.isFinite(at)) {
      // ★ 没有 time 的事件用**文件 mtime** 兜底分桶。全量扫描每次都是「第一次读」，
      //   所以每次都计入（不会像以前那样「只有第一次算」⇒ 也不会翻倍：每次从零重建）。
      noTime += 1;
      at = entry.mtime;
    }

    const date = localDateKey(at);
    // ★ 窗口外的天（**今天**等）不记：当天还没过完，它的数据第二天才进窗口
    //   （那天会被下一次全量扫描重新算进去 —— 因为每次都从零重建，不需要「书签别越过」）。
    if (keepDates && !keepDates.has(date)) return;
    let byTool = counts.get(date);
    if (!byTool) { byTool = new Map(); counts.set(date, byTool); }
    byTool.set(name, (byTool.get(name) || 0) + 1);
    calls += 1;

    // ★ 代理调用（2026-12-11，bug 1）：代理工具与被代理的真实工具**各记一笔**（A 方案：两边都算）。
    //   代理调用在日志里**只有这一条** tool/call ⇒ 真实工具在别处不会被记到
    //   ⇒ 这里补上，否则真实工具一次都没算到自己头上。
    //   ★ 内层那笔走**同一套分桶**：同一个事件 ⇒ 同一个本地日期、同一个 keepDates 窗口过滤
    //     （上面已经判过窗口 ⇒ 内层天然也在窗口内）⇒ **不绕过窗口**、不分桶两套口径。
    //   ★ 拿不到内层名字就**只记代理工具那一笔**（不抛错、不猜，见 resolveProxyTargetName）。
    if (name === PROXY_TOOL_NAME) {
      const inner = resolveProxyTargetName(event?.data?.arguments);
      if (inner) {
        byTool.set(inner, (byTool.get(inner) || 0) + 1);
        calls += 1;
      }
    }
  }

  /**
   * 在**字节**上找标记、只切命中的行。
   *
   * ★ 为什么不在字符串上 split：一帧约 4KB、8110 帧 ⇒ 每帧一次 toString + split 就是
   *   34MB 的字符串垃圾（实测 heapUsed 峰值 +14.5MB）；改成字节查找后只有真正含
   *   tool/call 的那几十行会分配字符串。
   */
  function consumeBytes(chunk, from, to) {
    let index = chunk.indexOf(ZSTD_TOOL_MARKER_BYTES, from);
    while (index !== -1 && index < to) {
      const lineStart = chunk.lastIndexOf(0x0a, index) + 1;
      let lineEnd = chunk.indexOf(0x0a, index);
      if (lineEnd === -1 || lineEnd > to) lineEnd = to;
      handleLine(chunk.toString('utf8', lineStart, lineEnd));
      index = chunk.indexOf(ZSTD_TOOL_MARKER_BYTES, lineEnd);
    }
  }

  const startedAt = Date.now();
  let decompressedBytes = 0;
  let carry = Buffer.alloc(0);
  let frames = 0;
  try {
    // ★ ② 单文件保险：帧数超过硬上限就直接放弃这个文件（不解析、不抛错）。
    const buf = await fsp.readFile(entry.file);
    const split = splitZstdFrames(buf);
    const maxFrames = Number.isFinite(limits.maxFrames) && limits.maxFrames > 0
      ? Math.floor(limits.maxFrames)
      : MAX_ZSTD_FRAMES_PER_FILE;
    if (split.frames.length > maxFrames) {
      return { ...empty, failed: true, reason: 'too-many-frames' };
    }
    // ★ 只有**大文件**才开主动回收（见 collectIfExternalPressure 的说明）：
    //   小文件让常规 GC 管就行，否则全量扫描会被成千上万次强制 GC 拖慢一倍。
    const bigFile = split.frames.length > ZSTD_BIG_FILE_FRAMES;
    // ★ ③ 逐帧解压 + **逐帧解析**：解出一帧就按行计数、马上丢弃，
    //   绝不把整份内容拼起来（那会把内存峰值从几帧 × 117KB 抬到整份 34MB）。
    for await (const frameBuf of iterateZstdFrameBuffer(buf)) {
      frames += 1;
      // ★ 单文件超时保险：异常大的文件不许把整次扫描卡死。
      if (Date.now() - startedAt > MAX_ZSTD_FILE_BUDGET_MS) {
        return { ...empty, failed: true, reason: 'file-timeout' };
      }
      decompressedBytes += frameBuf.length;
      // ★ 只处理到**最后一个换行**为止：末行可能被帧边界切断，留给下一帧拼（carry）。
      // ★ 不拼「整份内容」：只在 carry（上一帧被切断的末行）非空时拷一份「这一帧 + 那一行」。
      //   直接手动 copy —— 全仓都不出现 Buffer.concat（拿它拼过 34MB 的那种写法正是要消灭的）。
      let chunk = frameBuf;
      if (carry.length > 0) {
        chunk = Buffer.allocUnsafe(carry.length + frameBuf.length);
        carry.copy(chunk, 0);
        frameBuf.copy(chunk, carry.length);
      }
      const lastNewline = chunk.lastIndexOf(0x0a);
      if (lastNewline === -1) { carry = Buffer.from(chunk); continue; }
      carry = Buffer.from(chunk.subarray(lastNewline + 1));
      consumeBytes(chunk, 0, lastNewline + 1);
      // ★ 外部内存保险：zlib 解出来的 Buffer 不在 V8 堆里，堆不涨 V8 就不回收 ——
      //   实测 8110 帧能一路堆到 40MB。每 16 帧看一眼外部内存，超过阈值就收一次。
      if (bigFile && (frames & 15) === 0) collectIfExternalPressure();
    }
    if (carry.length) handleLine(carry.toString('utf8'));
  } catch {
    // 正在写入的会话可能读到半截帧 / 坏帧 ⇒ 跳过这个文件（下一次全量扫描会重读它）。
    return { ...empty, failed: true, reason: 'read-error' };
  }
  return { key: entry.key, counts, calls, noTime, failed: false, frames, decompressedBytes };
}

/**
 * 把一个会话文件的计数并进存储。
 *
 * ★ t17 简化：以前要跟「上一次的 sessionDays」做并集（增量去重），现在每次扫描
 *   **都从零重建** `days` / `sessionDays`，所以「同一天不重复计会话数」是天然的：
 *   `result.counts` 是 `date → 工具计数` 的 Map，一个会话一天只有一条 ⇒ `sessions` 加一次。
 *
 * @param {object} store
 * @param {{key:string, counts:Map<string,Map<string,number>>}} result
 * @param {Set<string>} keepDates 窗口内的日期
 * @returns {number} 记进去的调用次数
 */
export function applySessionCounts(store, result, keepDates) {
  const key = result.key;
  const dates = [];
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
    day.sessions += 1;          // 一个会话一天只出现一次 ⇒ 天然不重复
    dates.push(date);
  }
  if (dates.length) store.sessionDays[key] = dates.sort();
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
 * 窗口内有数据的天数（**calls > 0** 的那天才算「有数据」）。
 *
 * ★ 为什么单独数一遍：按天表为空时，光看「扫了多少文件」看不出「到底记进去了没有」——
 *   这个数字就是「窗口里有几天真的有数据」（0 ⇒ 按天表是空的）。
 *
 * @param {object} store 存储
 * @param {Iterable<string>} dates 窗口内的日期键
 * @returns {number} 有数据的天数
 */
function countDaysWithCalls(store, dates) {
  let n = 0;
  for (const date of dates) {
    const day = store?.days?.[date];
    if (day && Number(day.calls) > 0) n += 1;
  }
  return n;
}

/**
 * 扫完之后写一条**结构化**日志（走宿主传进来的 logger —— **不自己写日志文件**）。
 *
 * ★ 为什么必须有这条：以前扫完**什么也不记** ⇒ 真机上出现过
 *   「tool-usage-stats.json 里 lastRunAt 有、scannedFiles 有，但按天表全空、totalCalls=0」，
 *   而同样的代码手动跑一次能扫出几万次调用 —— **查不出那次为什么是 0**。
 *   有了它，「扫了多少 / 记了多少 / 窗口里有几天真的有数据」一眼就能对上。
 *
 * ★ 记到 0 的时候**不许只写「完成」**：消息里必须能一眼看出「这次扫出来是 0」。
 *
 * ★ 等级：**info 优先**；宿主只给了 warn 就用 warn（不自己开文件、不加依赖）。
 *
 * @param {{info?:Function, warn?:Function}|null} log 宿主传进来的 logger
 * @param {{filesTotal:number, filesScanned:number, filesSkipped:number, readErrors:number,
 *          callsCounted:number, fullRecompute:boolean, daysWithData:number, windowDays:number}} summary
 * @returns {void}
 */
function logScanSummary(log, summary) {
  if (!log) return;
  const hasInfo = typeof log.info === 'function';
  const hasWarn = typeof log.warn === 'function';
  if (!hasInfo && !hasWarn) return;
  const {
    filesTotal,
    filesScanned,
    filesSkipped,
    readErrors,
    callsCounted,
    fullRecompute,
    daysWithData,
    windowDays,
  } = summary;
  const fields = `filesTotal=${filesTotal} filesScanned=${filesScanned} filesSkipped=${filesSkipped}`
    + ` readErrors=${readErrors} callsCounted=${callsCounted} fullRecompute=${fullRecompute}`
    + ` daysWithData=${daysWithData}/${windowDays} windowDays=${windowDays}`;
  // ★ 窗口内**一天数据都没有** ⇒ 这就是「这次扫出来是 0」⇒ 消息里直说，不许含糊。
  const empty = daysWithData === 0;
  const message = empty
    ? `dsh-tool-visibility: 工具调用统计扫描完成（空结果：这次扫了 ${filesScanned} 个会话文件，`
      + `记了 ${callsCounted} 次调用，窗口 ${windowDays} 天里没有任何有数据的天）：${fields}`
    : `dsh-tool-visibility: 工具调用统计扫描完成：${fields}`;
  if (hasInfo) log.info(message);
  else log.warn(message);
}

/**
 * 扫一遍会话存档，把「最近 N 天」的按天明细更新进存储并落盘。
 *
 * ★ 全程**只读**会话存档；只有 `<dataDir>/tool-usage-stats.json` 被写（旧名字 `stats-daily.json` 只读、不删）。
 * ★ **每次都是全量重算**：窗口内的全部会话文件都读、按天表从零重建（t17）。
 * ★ 并发闸在模块级（`scanInFlight`）：第二次并发调用**直接被拒**，绝不两次同时写盘。
 * ★ 扫描进行中的进度用 `getScanProgress()` 读（**只读**，不改扫描行为）。
 *
 * @param {{dataDir:string, dshHome?:string, log?:object, windowDays?:number,
 *          nowMs?:number, concurrency?:number, persist?:boolean}} [options]
 * @returns {Promise<object>} 扫描读数
 */
export async function scanToolUsage(options = {}) {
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
    // ★ 窗口 = 「昨天往前数 windowDays 天」⇒ 最老的一天是**今天往前数 windowDays 天**
    //   （**不是** windowDays - 1 —— 少一天就等于把最老那天的会话文件漏在窗口外）。
    const windowStartMs = localDayStartMs(nowMs, windowDays);
    const keepDates = new Set(recentDateKeys(windowDays, nowMs));

    // ★★★ 每次扫描**都是全量重算**（2026-12-10 t17：全量是唯一路径）★★★
    //   旧设计是「今天第一次扫才全量、之后转增量」—— 那条分支已经在真机上出过事故：
    //   0 点那次把水位线推到当天 0 点，之后所有窗口内文件都被当成「没动过」跳过
    //   ⇒ 扫出空表，而且增量重试**永远**救不回来（一个文件都不读）。
    //   现在每次都从零重建：删掉的会话不留痕，删掉再用新 id 恢复的同一批调用只算一遍，
    //   一次扫歪了下一次自己回到真实值。**没有分支，也就没有「走错路」的可能。**
    const fullRecompute = true;
    store.days = {};
    store.sessionDays = {};
    store.totalCalls = 0;

    // ★ 窗口内的**全部**会话文件都要读（不再按水位线 / 书签筛）。
    const files = listSessionFiles(dshHome, windowStartMs);
    const todo = files;
    const filesSkipped = 0;

    // ★ 总数 = 本次要读的文件数（现在就是窗口内的全部文件）。
    scanProgress.total = todo.length;

    const results = await mapWithConcurrency(todo, concurrency, async (entry) => {
      try {
        return await readSessionCalls(entry, keepDates);
      } finally {
        // ★ 读完一个文件（成功或失败都算）就 +1 ⇒ 外面能看见「读到第几个了」。
        //   ★ JS 单线程 ⇒ 这个自增**不会**丢也不会重（6 路并发下也一样）。
        scanProgress.processed += 1;
      }
    });

    let callsCounted = 0;
    let readErrors = 0;
    let noTimeEvents = 0;
    let framesScanned = 0;
    /** @type {Record<string, number>} 失败原因分类（降级/超限要能一眼看出来） */
    const failReasons = {};
    for (const result of results) {
      if (!result) continue;
      if (result.failed) {
        readErrors += 1;
        const reason = result.reason || 'read-error';
        failReasons[reason] = (failReasons[reason] || 0) + 1;
        continue;
      }
      noTimeEvents += result.noTime || 0;
      framesScanned += result.frames || 0;
      callsCounted += applySessionCounts(store, result, keepDates);
    }
    // ★ 能力降级：运行时没有 zstd ⇒ 只记一条日志、跳过那些文件，插件继续跑（不崩）。
    if (failReasons['no-zstd']) {
      log?.warn?.(
        `dsh-tool-visibility: 当前运行时（node ${process.versions?.node || '?'}）没有 zlib zstd 解压能力 `
        + `⇒ 跳过 ${failReasons['no-zstd']} 个会话日志，统计结果会是空的。插件其它功能不受影响。`,
      );
    }
    // ★ 单文件保险触发：也如实说一声（不静默吞）。
    for (const key of ['too-many-frames', 'file-timeout']) {
      if (failReasons[key]) {
        log?.warn?.(`dsh-tool-visibility: ${failReasons[key]} 个会话日志因 ${key} 被跳过（读不动/太慢）`);
      }
    }

    store.windowDays = windowDays;
    store.scannedFiles = todo.length;
    store.totalCalls = Object.values(store.days).reduce((sum, day) => sum + day.calls, 0);
    store.updatedAt = new Date(nowMs).toISOString();
    store.lastRunAt = new Date(nowMs).toISOString();
    pruneStore(store, { windowDays, nowMs });

    // ★ 把**这次扫描的读数**落进存储（下次启动靠它判「上次扫得健不健康」）：
    //   只记 lastRunAt 只能回答「今天跑过没有」，回答不了「扫出东西没有」——
    //   真机上就是靠这个缺口，0 点那次扫出空表后一整天都不再重扫。
    //   ★ 必须在 pruneStore 之后数天数：窗口外的天已经被裁掉了。
    const daysWithData = countDaysWithCalls(store, keepDates);
    store.lastScan = {
      at: new Date(nowMs).toISOString(),
      filesTotal: files.length,
      filesScanned: todo.length,
      filesSkipped,
      readErrors,
      callsCounted,
      fullRecompute,
      daysWithData,
    };

    if (options.persist !== false) saveStore(dataDir, store, log);

    // ★ 每次扫完**都写一条**：扫了多少 / 记了多少 / 有没有读错误 / 是不是全量重算 /
    //   最终按天表里有几天真的有数据。**以前这里什么都不记** ⇒ 真机上出现过
    //   「scannedFiles=1489 但按天表全空、totalCalls=0」，却查不出那次为什么是 0。
    //   ★ 日志走宿主传进来的 logger（info 优先、没有 info 用 warn），**不自己写文件**。
    logScanSummary(log, {
      filesTotal: files.length,
      filesScanned: todo.length,
      filesSkipped,
      readErrors,
      callsCounted,
      fullRecompute,
      daysWithData,
      windowDays,
    });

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
      framesScanned,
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
 * 上一次扫描**健不健康**（启动补扫要不要重试，就看这个）。
 *
 * ★ 为什么需要它：`ranToday()` 只能回答「今天跑过没有」，回答不了「扫出东西没有」。
 *   真机上就是靠这个缺口：0 点那次跑过（lastRunAt=12-10 00:01）但按天表全空、
 *   totalCalls=0，之后每次重启都被「今天跑过了」挡住 ⇒ **一整天都用这份空表**。
 *
 * ★ 判据（不健康 = 需要重试一次）：
 *   ① **没记过读数**（`lastScan.at` 为空 —— 老库 / 从没扫过 / 读数坏了）⇒ 不健康：
 *      不能拿「不知道」当「健康」，宁可多扫一次；
 *   ② **有读错误**（`readErrors > 0`）⇒ 不健康：那次扫描本来就不完整；
 *   ③ **扫了文件却一条都没记进去**（`filesScanned > 0 && callsCounted === 0`）
 *      **且按天表里空空如也**（`daysWithData === 0 || totalCalls === 0`）⇒ 不健康。
 *      ★ 后半截那个条件不能省：增量扫描「这次没新增调用」是**正常**的
 *      （表里前几天已经有数据），那不是漏洞；漏洞是**表里一条都没有**。
 *
 * @param {object} store
 * @returns {boolean} true = 上次扫描是健康的
 */
export function isLastScanHealthy(store) {
  const last = store && typeof store === 'object' ? store.lastScan : null;
  if (!last || typeof last !== 'object') return false;
  if (typeof last.at !== 'string' || !last.at) return false;   // ① 没记过读数
  const readErrors = Number(last.readErrors) || 0;
  if (readErrors > 0) return false;                            // ② 有读错误
  const filesScanned = Number(last.filesScanned) || 0;
  const callsCounted = Number(last.callsCounted) || 0;
  const daysWithData = Number(last.daysWithData) || 0;
  const totalCalls = Number(store.totalCalls) || 0;
  if (filesScanned > 0 && callsCounted === 0 && (daysWithData === 0 || totalCalls === 0)) {
    return false;                                              // ③ 扫了文件却一条都没记进去
  }
  return true;
}

/**
 * 「今天是不是已经**自愈重试**过了」（看 `lastRetryDay` 的本地日期）。
 *
 * ★ 用户要求「同一天最多重试一次」：不设这道闸的话，只要上次读数一直不健康，
 *   每次重启都会重扫一遍（一天重启十次就扫十次）。
 *
 * @param {object} store
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function ranRetryToday(store, nowMs = Date.now()) {
  const day = store?.lastRetryDay;
  if (typeof day !== 'string' || !day) return false;
  return day === localDateKey(nowMs);
}

/**
 * 启动时要不要补扫（**纯函数**：只读 store，不改任何东西 —— 好断言、好复现）。
 *
 * 四种结果：
 *   · 今天没扫过            → `{schedule:true,  reason:'not-run-today'}`
 *     （**首次安装**就是这一路：存储文件不存在 ⇒ lastRunAt 为空 ⇒ 立刻补扫。这条不许改坏。）
 *   · 今天扫过 且 上次健康  → `{schedule:false, reason:'ran-today-healthy'}`
 *   · 今天扫过 但不健康，今天还没重试过 → `{schedule:true, reason:'unhealthy-last-scan'}`
 *     ★ 重试就是**再全量扫一遍**（t17 之后全量是唯一路径，不需要再额外带「强制全量」的旗标）。
 *   · 今天扫过 但不健康，今天已经重试过 → `{schedule:false, reason:'already-retried-today'}`
 *
 * @param {object} store
 * @param {number} [nowMs]
 * @returns {{schedule:boolean, reason:string}}
 */
export function planStartupCatchup(store, nowMs = Date.now()) {
  if (!ranToday(store, nowMs)) {
    return { schedule: true, reason: 'not-run-today' };
  }
  if (isLastScanHealthy(store)) {
    return { schedule: false, reason: 'ran-today-healthy' };
  }
  if (ranRetryToday(store, nowMs)) {
    return { schedule: false, reason: 'already-retried-today' };
  }
  return { schedule: true, reason: 'unhealthy-last-scan' };
}

/**
 * 记下「今天已经重试过一次了」（**在排定时器之前**写，不是扫完才写）。
 *
 * ★ 为什么提前写：万一定时器还没跑宿主就崩了，重启后仍然算「今天重试过」——
 *   否则「崩 → 重启 → 慌张重扫」会变成死循环。丢的那一次由**第二天 0 点那次**补上。
 *
 * @param {string} dataDir
 * @param {object} [log]
 * @param {number} [nowMs]
 * @returns {boolean} 写成功了吗（写不成只 warn，不许抛）
 */
export function markRetryAttempt(dataDir, log, nowMs = Date.now()) {
  try {
    const store = loadStore(dataDir, log);
    store.lastRetryDay = localDateKey(nowMs);
    return saveStore(dataDir, store, log);
  } catch (error) {
    log?.warn?.(`dsh-tool-visibility: 记「今天已重试过」失败（已忽略）：${String(error)}`);
    return false;
  }
}

/**
 * 造一个「工具调用统计」的定时器。
 *
 * ★ 三条行为：
 *   ① **过 0 点 +10 秒**跑一次（算到下一个本地 0 点的毫秒数，到点后再等 10 秒）；
 *   ② **启动补跑**：按 `planStartupCatchup()` 决定 —— 今天没扫过 ⇒ 10 秒后补扫；
 *      今天扫过但**上次扫描不健康**（扫出空表 / 有读错误）⇒ 10 秒后**全量重扫一次**
 *      （同一天最多一次，记在 `lastRetryDay`）；健康就不排；
 *   ③ 全异步、失败只 warn —— **绝不阻塞插件启动**，也绝不抛到调用方。
 *
 * ★ 两个延迟都是 **10 秒**（2026-12-10 用户拍板「保持一致」）。
 *
 * @param {{dataDir:string, dshHome?:string, log?:object, windowDays?:number,
 *          timers?:{setTimeout:Function, clearTimeout:Function}, now?:Function}} [options]
 */
export function createToolUsageStatsScheduler(options = {}) {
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
   * ★ 每次都是全量（t17）—— 「自愈重试」也只是**再全量扫一遍**，不需要额外参数。
   * @param {string} reason
   */
  const run = async (reason) => {
    if (stopped) return { skipped: true, reason: 'stopped' };
    try {
      const result = await scanToolUsage({ dataDir, dshHome, log, windowDays, nowMs: now() });
      if (result.skipped) {
        log?.debug?.(`dsh-tool-visibility: 工具调用统计跳过（${result.reason}）`);
      } else {
        log?.info?.(`dsh-tool-visibility: 工具调用统计已刷新（${reason}）：`
          + `扫描 ${result.filesScanned}/${result.filesTotal} 个会话，新增 ${result.callsCounted} 次调用，`
          + `耗时 ${result.durationMs} ms`);
      }
      return result;
    } catch (error) {
      // ★ 失败只 warn：统计刷不出来不该把插件拖垮。
      log?.warn?.(`dsh-tool-visibility: 工具调用统计刷新失败（已忽略）：${String(error)}`);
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
    // ★ 启动补扫：**今天跑过 且 上次扫得健康**才不排；不健康就自愈重试一次（同一天最多一次）。
    let store = null;
    try {
      store = loadStore(dataDir, log);
    } catch {
      store = null;
    }
    let plan = null;
    try {
      plan = planStartupCatchup(store, now());
    } catch {
      // 判据自己出问题 ⇒ 退回「今天没扫过」这条老行为（宁可补扫一次）。
      plan = { schedule: true, reason: 'not-run-today' };
    }
    if (!plan.schedule) return;
    // ★ 自愈重试：**先**把「今天重试过」写进存储，**再**排定时器 ——
    //   定时器还没跑就崩了也不会每次重启都重扫。
    if (plan.reason === 'unhealthy-last-scan') markRetryAttempt(dataDir, log, now());
    catchupTimer = timers.setTimeout(() => {
      catchupTimer = null;
      void run('startup-catchup');
    }, STARTUP_CATCHUP_DELAY_MS);
    if (catchupTimer && typeof catchupTimer.unref === 'function') catchupTimer.unref();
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
 *   const scheduler = startToolUsageStatsScheduler({ dataDir, dshHome, log });
 *   // 插件卸载时：scheduler.stop();
 *
 * @param {object} [options] 同 createToolUsageStatsScheduler
 * @returns {ReturnType<typeof createToolUsageStatsScheduler>}
 */
export function startToolUsageStatsScheduler(options = {}) {
  const scheduler = createToolUsageStatsScheduler(options);
  try {
    scheduler.start();
  } catch (error) {
    // ★ 启动定时器失败也不许拖垮插件。
    options?.log?.warn?.(`dsh-tool-visibility: 工具调用统计定时器启动失败（已忽略）：${String(error)}`);
  }
  return scheduler;
}
