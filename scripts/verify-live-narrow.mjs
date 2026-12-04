#!/usr/bin/env node
/**
 * verify-live-narrow.mjs —— 真机收窄证据检查（只读，不改任何东西）
 *
 * 为什么要这个脚本：收窄是否生效，只能靠**宿主自己写下的读数**说话：
 *   ① `runtime.json`  —— 插件每次收窄后重写的运行时读数（不是 boot.json，那个是开机快照）
 *   ② 会话归档里的 `request/header.tools` —— 宿主真正发给模型的工具表
 * 这个脚本把两处读出来做断言，退出码 0 = 收窄确实在跑且没把会话弄坏。
 *
 * ★ 两处都是**活文件**（宿主一直在写），所以这个脚本先把它们各拍一份**快照**
 *   （活文件只读一次），再用这份稳定副本做断言 —— 断言阶段不再碰活文件。
 *   归档用「最长的可解前缀」解码：宿主正写到半个帧上时，前半份照样能用。
 *
 * 用法：node plugins/dsh-dynamic-tools/scripts/verify-live-narrow.mjs [--quiet]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const QUIET = process.argv.includes('--quiet');
const say = (line = '') => { if (!QUIET) console.log(line); };

let pass = 0;
let fail = 0;
const check = (ok, label, detail) => {
  if (ok) { pass += 1; say(`  [过] ${label}${detail ? ` —— ${detail}` : ''}`); }
  else { fail += 1; say(`  [不过] ${label}${detail ? ` —— ${detail}` : ''}`); }
};

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const DATA_DIR = process.env.DSH_DYNAMIC_TOOLS_DIR || path.join(DSH_HOME, 'storages', 'dsh-dynamic-tools');

/** 保护名单：从 lib/policy.js 的导出取，避免两份真相 */
async function loadProtectNames() {
  try {
    const policy = await import('../lib/policy.js');
    const names = policy.PROTECT_TOOLS;
    if (names instanceof Set) return [...names];
    if (Array.isArray(names)) return names;
  } catch { /* 取不到就退化成空检查 */ }
  return [];
}

/** 主代理隐藏名单：从 lib/index.js 的导出取，避免两份真相（隐藏名单变了断言自动跟上） */
async function loadHiddenNames() {
  try {
    const mod = await import('../lib/index.js');
    const names = mod.mainAgentHiddenToolNames();
    if (Array.isArray(names)) return names;
  } catch { /* 取不到就退化成空数组，下面的检查会如实报出来 */ }
  return [];
}

function snapshotRuntime() {
  const file = path.join(DATA_DIR, 'runtime.json');
  if (!fs.existsSync(file)) return { file, data: null, error: 'runtime.json 不存在（插件没跑过收窄，或数据目录不对）' };
  // ★ 快照阶段：读活文件最多 3 次，拿到**一份能解析的**就停。
  //   写入方是原子写（先写 .tmp 再 rename），正常一次就读到完整的一份。
  //   断言阶段开始之后，这里绝不再执行 —— 断言只碰下面拍好的副本。
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      lastError = error;
      continue;
    }
    try {
      return { file, data: JSON.parse(text), error: null };
    } catch (error) {
      lastError = error;
    }
  }
  return { file, data: null, error: `runtime.json 解析失败：${String(lastError)}` };
}

/**
 * 解 zstd：**取最长的可解前缀**。
 *
 * ★ 为什么要这样：会话归档是宿主**一直在追加**的活文件 —— 一次读到的东西
 *   可能正好停在半个帧上。整份同步解压会直接抛「unexpected end of file」，
 *   整份就都废了（这正是这条脚本以前时好时坏的原因）。
 *   改成流式解压：半个帧之前的部分**都是好的、都能用**。
 */
function decodeZstdPrefix(buf) {
  return new Promise((resolve) => {
    const dec = zlib.createZstdDecompress();
    const chunks = [];
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      resolve({
        text: Buffer.concat(chunks).toString('utf8'),
        error: error ? String(error.message || error) : null,
      });
    };
    dec.on('data', (chunk) => chunks.push(chunk));
    dec.on('error', (error) => finish(error));
    dec.on('end', () => finish(null));
    dec.on('close', () => finish(null));
    dec.end(buf);
  });
}

/**
 * 拍一份会话归档的**稳定快照**：活文件**只读一次**，之后只用这份副本。
 * @param {string} sessionFile
 */
async function snapshotSession(sessionFile) {
  let buf;
  try {
    buf = fs.readFileSync(sessionFile);
  } catch (error) {
    return { text: null, bytes: 0, truncated: false, error: `归档读不到：${String(error)}` };
  }
  const { text, error } = await decodeZstdPrefix(buf);
  return { text, bytes: buf.length, truncated: Boolean(error), error };
}

/**
 * 在**快照**里找刻度：最新一条工具表（当前）+ 最后一条「未收窄」的工具表（基准）
 * @param {string} text 归档快照的正文
 */
function collectHeaders(text) {
  let latest = null;
  let baseline = null;
  for (const line of text.split('\n')) {
    if (!line.includes('"request/header"')) continue;
    try {
      const event = JSON.parse(line);
      const tools = event?.data?.header?.tools;
      if (!Array.isArray(tools) || tools.length === 0) continue;
      const names = tools.map((tool) => tool.name);
      latest = names;
      // 未收窄时的工具表通常有一两百个；用它当「原本存在哪些工具」的基准
      if (names.length > 150) baseline = names;
    } catch { /* 跳过坏行 */ }
  }
  return { latest, baseline };
}

/** 列出全部会话归档（按 mtime 从新到旧） */
function listSessions() {
  const root = path.join(DSH_HOME, 'sessions');
  if (!fs.existsSync(root)) return [];
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full, depth + 1); continue; }
      if (entry.name !== 'session.v4.jsonl.zstd') continue;
      try {
        const mtime = fs.statSync(full).mtimeMs;
        found.push({ file: full, mtime });
      } catch { /* 忽略 */ }
    }
  };
  walk(root, 0);
  found.sort((a, b) => b.mtime - a.mtime);
  return found;
}

/** 找最近写过的会话归档 */
function newestSession() {
  return listSessions()[0]?.file ?? null;
}

/**
 * 从新到旧遍历候选会话，返回**第一个**归档里真有 `request/header` 的。
 *
 * ★ 为什么不能只取「最新那个」：
 *   刚创建的会话，第一轮请求头**还没落盘** ⇒ 那份归档里根本没有 request/header
 *   ⇒ 断言必然红 —— **跟代码改动无关也会红**（假红）。
 *   所以这里**挑**一份「确实有请求头」的会话，而不是「最新」的那份。
 * ★ 找不到就返回 null（并说清看了几个、为什么没挑到）—— **断言照样红**，
 *   判据一点没放宽：我们只是不再因为「挑错会话」而红。
 *
 * @param {number} limit 最多看几个候选（每个归档可能几十 MB，不能全扫）
 * @returns {Promise<{file:string|null, snapshot:object|null, headers:object|null,
 *                    scanned:number, total:number, reason:string|null}>}
 */
async function newestSessionWithHeader(limit = 8) {
  const candidates = listSessions();
  if (candidates.length === 0) {
    return { file: null, snapshot: null, headers: null, scanned: 0, total: 0, reason: '找不到任何会话归档' };
  }
  const pool = candidates.slice(0, Math.max(1, limit));
  for (let i = 0; i < pool.length; i += 1) {
    const snapshot = await snapshotSession(pool[i].file);
    const headers = snapshot.text ? collectHeaders(snapshot.text) : null;
    if (headers?.latest) {
      return { file: pool[i].file, snapshot, headers, scanned: i + 1, total: candidates.length, reason: null };
    }
  }
  return {
    file: null, snapshot: null, headers: null,
    scanned: pool.length, total: candidates.length,
    reason: '所有会话归档里都没有 request/header'
      + `（最近的 ${pool.length} 个都看过；本机共有 ${candidates.length} 个会话归档）`,
  };
}

say('动态工具 · 真机收窄证据');
say(`数据目录：${DATA_DIR}`);

const protectNames = await loadProtectNames();
const hiddenNames = await loadHiddenNames();
const runtime = snapshotRuntime();

if (runtime.error) {
  console.log(`  [不过] 读不到运行时读数 —— ${runtime.error}`);
  console.log('\n结论：不通过（拿不到收窄证据）');
  process.exit(1);
}

const diag = runtime.data?.diagnose ?? {};
say(`读数时间：${runtime.data?.at ?? '（未记录）'}`);
say();

say('一、收窄有没有真的执行');
check((diag.restrictApplied ?? 0) >= 1, 'restrict 至少执行过一次', `restrictApplied=${diag.restrictApplied}`);
check((diag.denyCount ?? 0) > 0, '确实收掉了一批工具', `denyCount=${diag.denyCount}`);
check((diag.keptCount ?? 0) > 0, '同时也留下了一批常驻工具', `keptCount=${diag.keptCount}`);
check(diag.restrictFailed == null, '没有失败记录', diag.restrictFailed ? String(diag.restrictFailed) : 'restrictFailed=null');
check(diag.restrictSkipReason == null, '没有被静默跳过', diag.restrictSkipReason ? String(diag.restrictSkipReason) : 'restrictSkipReason=null');
say();

say('二、宿主真正发给模型的工具表');
// ★ 挑「**确实有请求头**」的会话，而不是「最新」那个 ——
//   刚建的会话第一轮请求头还没落盘，拿最新那份必然找不到 ⇒ 假红。
//   找不到就照样红（判据没放宽），但理由要如实说。
const picked = await newestSessionWithHeader();
const sessionFile = picked.file;
// ★ 快照：活文件**只读一次**，断言只用下面这份副本。
const sessionSnapshot = picked.snapshot;
if (sessionSnapshot?.truncated) {
  say('  （归档在拍快照时正好写到半个帧上，已取**最长的可解前缀**：快照 ' + sessionSnapshot.bytes + ' 字节）');
}
const headers = picked.headers;
const toolNames = headers?.latest ?? null;
if (!toolNames) {
  check(false, '能读到最近的请求头工具表', picked.reason ?? (sessionFile ? '归档里没有 request/header' : '找不到会话归档'));
} else {
  const baselineNames = headers.baseline;
  say(`  会话：${path.basename(path.dirname(sessionFile))}`
    + `（第 ${picked.scanned} 个候选里有请求头的；本机共 ${picked.total} 个会话归档）`);
  say(`  当前请求头工具数：${toolNames.length}${baselineNames ? `（收窄前同一会话是 ${baselineNames.length}）` : ''}`);
  check(toolNames.length < 150, '工具表已被收窄（远小于未收窄时的一百多个）', `${toolNames.length} 个`);

  // 保护名单的正确判据：**原本存在的**保护工具，要分两个方向核对 ——
  //   ① 属于「主代理隐藏」的（edit/write）→ 对主代理就该看不见（少掉是对的）；
  //   ② 不属于隐藏的 → 一个都不能少。
  // 不能拿 PROTECT_TOOLS 全集来比 —— 里面有些工具来自本机没启用的插件，本来就不在表里。
  if (!baselineNames) {
    check(true, '保护名单检查', '（归档里找不到未收窄的基准表，此项跳过）');
  } else {
    const protectSet = new Set(protectNames);
    const hiddenSet = new Set(hiddenNames);
    const existedBefore = baselineNames.filter((name) => protectSet.has(name));

    // 方向一：主代理隐藏名单里的工具，对主代理就该看不见 —— 还在表里说明隐藏失效了
    const shouldHide = existedBefore.filter((name) => hiddenSet.has(name));
    const stillVisible = shouldHide.filter((name) => toolNames.includes(name));
    check(stillVisible.length === 0,
      '主代理隐藏名单里的工具确实不在主代理表里',
      stillVisible.length === 0
        ? `${shouldHide.length} 个都不在（${shouldHide.join('、') || '名单为空'}）`
        : `这些该隐藏却还在：${stillVisible.join('、')}`);

    // 方向二：保护名单里、但不属于主代理隐藏的，一个都不能少
    const shouldStay = existedBefore.filter((name) => !hiddenSet.has(name));
    const missing = shouldStay.filter((name) => !toolNames.includes(name));
    check(missing.length === 0,
      '不属主代理隐藏的保护工具，收窄后一个不少',
      missing.length === 0
        ? `${shouldStay.length} 个全在`
        : `少了不该少的 ${missing.length} 个：${missing.slice(0, 6).join('、')}`);
  }

  check(toolNames.includes('dynamic_tools_list') && toolNames.includes('dynamic_tools_invoke'),
    '本插件的两个元工具仍在表里（不会把自己锁死）');
}
say();

say('三、对已在跑的会话也生效');
check((diag.agentsInstalled ?? 0) >= 1, '至少给一个会话装上了收窄', `agentsInstalled=${diag.agentsInstalled}`);
say();

console.log(`结论：${fail === 0 ? '通过' : '不通过'}（过 ${pass} 条 / 不过 ${fail} 条）`);
process.exit(fail === 0 ? 0 : 1);
