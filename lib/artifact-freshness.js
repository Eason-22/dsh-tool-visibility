/**
 * lib/artifact-freshness.js —— 设置页产物「有没有过期」的启动自检（task-54）。
 *
 * 背景：
 *   设置页用的包判定表（包名 → owner / absent / unknown）是**构建时**从
 *   `<dataDir>/tool-ownership.json` 烘进 `lib/client.js` 的：
 *     - `__DT_VERDICTS__`      —— 判定表本身；
 *     - `__DT_VERDICTS_META__` —— 它的 fingerprint / count（**不烘 scannedAt**：扫描时刻是易变数据，烘进去会让产物每次重启都假过期）。
 *   以后用户装/卸插件、开关插件，磁盘上那份判定表变了，**产物里烘的还是旧的**，
 *   页面安静地用错数据。以前只有 `scripts/verify-artifact-freshness.mjs` 能发现，
 *   而它**必须有人手动跑** —— 没人跑就没人知道。
 *
 * 这一层做的事：**插件启动时自己查一次**，对上了什么都不说，对不上打一条警告。
 *
 * 三条硬要求（比功能本身重要）：
 *   ① **绝不抛错** —— 读不到、解析不了、指纹缺失，全都静默跳过。
 *      插件加载失败的代价远大于「显示一份旧的包列表」。
 *   ② **不拖慢启动** —— 只读两个文件、比两个字符串；不扫目录、不发网络请求。
 *   ③ **只比指纹** —— 不重扫包、不重算归属（那是 installRuntimeOwnership 的活，
 *      要 1~2 秒，绝不能放进启动路径）。
 *
 * @module dsh-tool-visibility/artifact-freshness
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * 产物里烘指纹的那个变量名（scripts/build-settings-client.mjs 写进去的）。
 * 产物是 **classic script**（不是 ESM），宿主那边没法 import 它，
 * 所以只能从文本里把这一行抠出来 —— 见 readArtifactFingerprint。
 */
const META_MARKER = '__DT_VERDICTS_META__';

/**
 * 能直接粘的修法（给非程序员看的那一句）。
 * 与 scripts/build-settings-client.mjs / verify-artifact-freshness.mjs 用的是同一条。
 */
export const FRESHNESS_FIX_COMMAND = 'node scripts/build-settings-client.mjs';

/**
 * 产物文件（与本模块同目录的 lib/client.js）。
 *
 * ★ 为什么用 import.meta.url 而不是拼路径：
 *   本机插件是用 `link:` 装进 profile 的（软链），宿主解析软链后 import.meta.url
 *   指向的是**源码目录**，不是 node_modules 里的副本 —— 所以「相对本模块」永远是对的。
 */
export const ARTIFACT_FILE = fileURLToPath(new URL('./client.js', import.meta.url));

/**
 * 计时器（亚毫秒精度；老宿主没有 performance 时退回 Date.now）。
 * @returns {number} 毫秒
 */
function nowMs() {
  return typeof performance?.now === 'function' ? performance.now() : Date.now();
}

/**
 * 从 `{` 开始抠出一个**配平的** JSON 对象文本。
 *
 * ★ 为什么要配平而不是直接找第一个 `}`：
 *   产物里那行现在是扁平对象（`{"fingerprint":"...","count":320}`），
 *   第一个 `}` 恰好就是结尾。但 meta 以后长出嵌套字段时，直接找第一个 `}` 会截断，
 *   JSON.parse 失败 ⇒ 指纹读不到 ⇒ 静默跳过 ⇒ **过期了也不报**（静默失效）。
 *   配平扫描多写十几行，换来「以后加字段也不会静默失效」。
 *
 * @param {string} text
 * @param {number} start `{` 的下标
 * @returns {string|null} 对象文本（含首尾花括号）；找不到闭合返回 null
 */
function sliceJsonObject(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') { depth += 1; continue; }
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * 从产物文本里读出 `__DT_VERDICTS_META__.fingerprint`。
 *
 * ★ 为什么只能「读文本抠一行」而不是 import 产物：
 *   `lib/client.js` 是给浏览器用的 **classic script**（`window.__ModuleLoader__.load(...)`），
 *   不是 ESM，Node 侧 import 不了它。而判定表本身有 319 个条目，import 进来还得先求值一遍。
 *   抠一行是这里最省事、最不会出错的做法。
 *
 * @param {string} text 产物文件全文
 * @returns {string|null} 指纹；没有 / 解析不了 / 不是字符串 ⇒ null
 */
export function extractMetaFingerprint(text) {
  if (typeof text !== 'string' || !text) return null;
  const at = text.indexOf(META_MARKER);
  if (at < 0) return null;
  const open = text.indexOf('{', at);
  if (open < 0) return null;
  const raw = sliceJsonObject(text, open);
  if (!raw) return null;
  let meta;
  try {
    meta = JSON.parse(raw);
  } catch {
    return null;
  }
  const fp = meta?.fingerprint;
  return typeof fp === 'string' && fp.trim() ? fp.trim() : null;
}

/**
 * 读产物里烘的指纹（读不到 / 读坏了 ⇒ null，绝不抛错）。
 * @param {string} [artifactFile]
 * @returns {string|null}
 */
export function readArtifactFingerprint(artifactFile = ARTIFACT_FILE) {
  try {
    return extractMetaFingerprint(fs.readFileSync(artifactFile, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 读磁盘上判定表缓存里的指纹（文件不存在 / 坏了 ⇒ null，绝不抛错）。
 * @param {string} diskFile
 * @returns {string|null}
 */
export function readDiskFingerprint(diskFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(diskFile, 'utf8'));
    const fp = parsed?.fingerprint;
    return typeof fp === 'string' && fp.trim() ? fp.trim() : null;
  } catch {
    return null;
  }
}

/**
 * 过期时打的那条警告（大白话 + 能粘的修法）。
 * @param {string} artifactFingerprint 产物里烘的指纹
 * @param {string} diskFingerprint 磁盘上现在的指纹
 * @returns {string}
 */
export function formatStaleWarning(artifactFingerprint, diskFingerprint) {
  const baked = String(artifactFingerprint ?? '').slice(0, 8);
  const current = String(diskFingerprint ?? '').slice(0, 8);
  return `dsh-tool-visibility: 设置页的包判定表已过期：产物里烘的是 ${baked}，磁盘上现在是 ${current}。`
    + `页面可能显示旧的包列表。重新构建即可：\`${FRESHNESS_FIX_COMMAND}\``;
}

/**
 * 三档判定 —— **唯一一处**决定「报 / 不报」的地方（纯函数，好验证）。
 *
 *   - 两边都有、相同 ⇒ fresh（产物是最新的）
 *   - 两边都有、不同 ⇒ stale（**产物过期**）→ 出警告
 *   - 任一边没有   ⇒ unknown（**没法核对，不是过期**）→ 静默
 *
 * @param {{artifactFingerprint?:string|null, diskFingerprint?:string|null}} input
 * @returns {{status:'fresh'|'stale'|'unknown', message:string|null, reason:string|null}}
 */
export function evaluateFreshness({ artifactFingerprint, diskFingerprint } = {}) {
  const baked = typeof artifactFingerprint === 'string' && artifactFingerprint.trim()
    ? artifactFingerprint.trim()
    : null;
  const current = typeof diskFingerprint === 'string' && diskFingerprint.trim()
    ? diskFingerprint.trim()
    : null;
  if (!baked || !current) {
    const which = !baked && !current
      ? '产物和磁盘上都没有指纹'
      : (!baked ? '产物里没有指纹' : '磁盘上没有指纹');
    return { status: 'unknown', message: null, reason: `${which}，没法核对（不是过期）` };
  }
  if (baked === current) {
    return { status: 'fresh', message: null, reason: null };
  }
  return {
    status: 'stale',
    message: formatStaleWarning(baked, current),
    reason: '指纹不同 —— 产物已过期',
  };
}

/**
 * 启动自检本体：**读两个文件、比两个字符串**。
 *
 * ★ 绝不抛错：整个函数体包在 try/catch 里；出任何岔子都退化成
 *   `{status:'unknown'}` —— 不 warn、不 error、不 throw。
 * ★ 不阻塞：两次同步读 + 两次字符串比较，个位数毫秒。
 *
 * @param {{artifactFile?:string, diskFile?:string, log?:{warn?:Function, debug?:Function}}} opts
 * @returns {{status:'fresh'|'stale'|'unknown', message:string|null, reason:string|null,
 *            artifactFingerprint:string|null, diskFingerprint:string|null, durationMs:number}}
 */
export function checkArtifactFreshness({ artifactFile = ARTIFACT_FILE, diskFile, log } = {}) {
  const started = nowMs();
  try {
    const artifactFingerprint = readArtifactFingerprint(artifactFile);
    const diskFingerprint = readDiskFingerprint(diskFile);
    const verdict = evaluateFreshness({ artifactFingerprint, diskFingerprint });
    if (verdict.status === 'stale') {
      // ★ 只有这一种情况才出声（用户必须看到）。
      log?.warn?.(verdict.message);
    } else if (verdict.status === 'unknown') {
      // 没法核对 ≠ 过期：只在 debug 里留一句痕，不打扰用户。
      log?.debug?.(`dsh-tool-visibility: 产物新鲜度自检：没法核对（${verdict.reason}）`);
    }
    // 'fresh' ⇒ **一个字都不说**（这是正常启动路径，安静最重要）。
    return { ...verdict, artifactFingerprint, diskFingerprint, durationMs: nowMs() - started };
  } catch (error) {
    // ★ 连自检本身都跑不通 ⇒ 静默跳过。**不许 log.error、不许 throw** ——
    //   插件加载失败的代价远大于显示一份旧的包列表。
    return {
      status: 'unknown',
      message: null,
      reason: `自检本身跑不通：${String(error)}`,
      artifactFingerprint: null,
      diskFingerprint: null,
      durationMs: nowMs() - started,
    };
  }
}
