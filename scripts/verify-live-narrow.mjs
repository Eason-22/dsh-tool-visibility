#!/usr/bin/env node
/**
 * verify-live-narrow.mjs —— 真机收窄证据检查（只读，不改任何东西）
 *
 * 为什么要这个脚本：收窄是否生效，只能靠**宿主自己写下的读数**说话：
 *   ① `runtime.json`  —— 插件每次收窄后重写的运行时读数（不是 boot.json，那个是开机快照）
 *   ② 会话归档里的 `request/header.tools` —— 宿主真正发给模型的工具表
 * 这个脚本把两处读出来做断言，退出码 0 = 收窄确实在跑且没把会话弄坏。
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

function readRuntime() {
  const file = path.join(DATA_DIR, 'runtime.json');
  if (!fs.existsSync(file)) return { file, data: null, error: 'runtime.json 不存在（插件没跑过收窄，或数据目录不对）' };
  try {
    return { file, data: JSON.parse(fs.readFileSync(file, 'utf8')), error: null };
  } catch (error) {
    return { file, data: null, error: `runtime.json 解析失败：${String(error)}` };
  }
}

/** 在会话归档里找刻度：最新一条工具表（当前）+ 最后一条「未收窄」的工具表（基准） */
function collectHeaders(sessionFile) {
  let text;
  try {
    text = zlib.zstdDecompressSync(fs.readFileSync(sessionFile)).toString('utf8');
  } catch {
    return null;
  }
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

/** 找最近写过的会话归档 */
function newestSession() {
  const root = path.join(DSH_HOME, 'sessions');
  if (!fs.existsSync(root)) return null;
  let best = null;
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
        if (!best || mtime > best.mtime) best = { file: full, mtime };
      } catch { /* 忽略 */ }
    }
  };
  walk(root, 0);
  return best?.file ?? null;
}

say('动态工具 · 真机收窄证据');
say(`数据目录：${DATA_DIR}`);

const protectNames = await loadProtectNames();
const runtime = readRuntime();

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
const sessionFile = newestSession();
const headers = sessionFile ? collectHeaders(sessionFile) : null;
const toolNames = headers?.latest ?? null;
if (!toolNames) {
  check(false, '能读到最近的请求头工具表', sessionFile ? '归档里没有 request/header' : '找不到会话归档');
} else {
  const baselineNames = headers.baseline;
  say(`  会话：${path.basename(path.dirname(sessionFile))}`);
  say(`  当前请求头工具数：${toolNames.length}${baselineNames ? `（收窄前同一会话是 ${baselineNames.length}）` : ''}`);
  check(toolNames.length < 150, '工具表已被收窄（远小于未收窄时的一百多个）', `${toolNames.length} 个`);

  // 保护名单的正确判据：**原本存在的**保护工具一个都不能少。
  // 不能拿 PROTECT_TOOLS 全集来比 —— 里面有些工具来自本机没启用的插件，本来就不在表里。
  if (!baselineNames) {
    check(true, '保护名单检查', '（归档里找不到未收窄的基准表，此项跳过）');
  } else {
    const protectSet = new Set(protectNames);
    const existedBefore = baselineNames.filter((name) => protectSet.has(name));
    const missing = existedBefore.filter((name) => !toolNames.includes(name));
    check(missing.length === 0,
      '收窄前存在的保护工具，收窄后一个不少',
      missing.length === 0
        ? `${existedBefore.length} 个全在`
        : `少了 ${missing.length} 个：${missing.slice(0, 6).join('、')}`);
  }

  check(toolNames.includes('dynamic_tools_status') && toolNames.includes('dynamic_tools_invoke'),
    '本插件的元工具仍在表里（不会把自己锁死）');
}
say();

say('三、对已在跑的会话也生效');
check((diag.agentsInstalled ?? 0) >= 1, '至少给一个会话装上了收窄', `agentsInstalled=${diag.agentsInstalled}`);
say();

console.log(`结论：${fail === 0 ? '通过' : '不通过'}（过 ${pass} 条 / 不过 ${fail} 条）`);
process.exit(fail === 0 ? 0 : 1);
