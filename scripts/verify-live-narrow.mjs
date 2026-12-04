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
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { META_TOOLS } from '../lib/index.js';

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
  // ★ everSeen：这个会话里**曾经出现过**的工具名（所有请求头的并集）。
  //   用途：判断「宿主工具表里本来就有没有它」——
  //   宿主保留名 run_code 有时根本不出现在请求头里，那时不强求它必须留下。
  const everSeen = new Set();
  for (const line of text.split('\n')) {
    if (!line.includes('"request/header"')) continue;
    try {
      const event = JSON.parse(line);
      const tools = event?.data?.header?.tools;
      if (!Array.isArray(tools) || tools.length === 0) continue;
      // ★ 这一行是变异检验的靶子（见文件末尾的 --mutate）：
      //   注释掉它 ⇒ 观测到的工具表变空 ⇒ 下面「结构上不可收的那几个」那条断言必须当场变红。
      const names = tools.map((tool) => tool.name);
      for (const name of names) everSeen.add(name);
      latest = names;
      // 未收窄时的工具表通常有一两百个；用它当「原本存在哪些工具」的基准
      if (names.length > 150) baseline = names;
    } catch { /* 跳过坏行 */ }
  }
  return { latest, baseline, everSeen: [...everSeen] };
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

  // ★ 方向一（不变）：主代理隐藏名单里的工具，对主代理就该看不见 ——
  //   「隐藏」是**另一种语义**（只对主代理收起、子代理保留），与「勾选决定常驻」无关。
  //   不能拿 PROTECT_TOOLS 全集来比 —— 里面有些工具来自本机没启用的插件，本来就不在表里。
  if (!baselineNames) {
    check(true, '主代理隐藏名单检查', '（归档里找不到未收窄的基准表，此项跳过）');
  } else {
    const protectSet = new Set(protectNames);
    const hiddenSet = new Set(hiddenNames);
    const existedBefore = baselineNames.filter((name) => protectSet.has(name));

    // 主代理隐藏名单里的工具，对主代理就该看不见 —— 还在表里说明隐藏失效了
    const shouldHide = existedBefore.filter((name) => hiddenSet.has(name));
    const stillVisible = shouldHide.filter((name) => toolNames.includes(name));
    check(stillVisible.length === 0,
      '主代理隐藏名单里的工具确实不在主代理表里',
      stillVisible.length === 0
        ? `${shouldHide.length} 个都不在（${shouldHide.join('、') || '名单为空'}）`
        : `这些该隐藏却还在：${stillVisible.join('、')}`);
  }
}

// ★★★ 方向二（2026-12-04 task-105，用户拍板的新口径）★★★
//
//   用户原话：「保护名单就是勾选名单，这两个是一个东西，所以只留第二道关卡就好了，
//   **不勾的就不保护**」⇒「可见」只由三样东西组成：
//     ① 勾选的包/工具（packageVisible）② 手动常驻名单（manualResident）
//     ③ 本插件自己的元工具 + 宿主保留名 run_code（结构上不能收，见 isNeverHidden）
//
//   ★ 保护名单**不再是第二道关**：PROTECT_HOST_TOOLS 里那些宿主原生工具
//     （edit / write / todo_write / ask_user_question / skill）**不勾就不保护** ——
//     被收走是**正常**的，**不能拿来判红**（旧口径就是这么误判的：
//     少了 skill、todo_write 就报「少了不该少的 2 个」）。
//   必须一个不少的是「结构上不可收」的那几个：本插件元工具 + 宿主保留名 run_code。
//     依据：lib/index.js 的 isNeverHidden()（OWN_TOOL_NAMES ∪ run_code）
//           与 computeDenyList() 里的 protectNames = [...OWN_TOOL_NAMES, 'run_code']。
//   ★ 期望集合从生产代码取（lib/index.js 导出的 META_TOOLS），不写死名字 ——
//     生产改了元工具的名字，这条自检自动跟上。
//   ★ 这一段**故意放在 if/else 外面**：工具表读不到时也照样判
//     （读不到 ≠ 没问题；旧口径在这里会「跳过」，等于放过）。
const structuralNames = [...META_TOOLS, 'run_code'];
//   run_code 是「宿主保留的传输名」：宿主表里本来就没有它 ⇒ 不强求
//   （不能要求宿主造一个不存在的工具）。判据：这个会话的请求头里**出现过**它。
const everSeen = new Set(headers?.everSeen ?? []);
const mustStay = structuralNames.filter((name) => (name === 'run_code' ? everSeen.has(name) : true));
const observed = new Set(toolNames ?? []);
const missingStructural = mustStay.filter((name) => !observed.has(name));
check(missingStructural.length === 0,
  '结构上不可收的那几个（本插件元工具 + 宿主保留名）收窄后一个不少',
  missingStructural.length === 0
    ? `${mustStay.length} 个全在：${mustStay.join('、')}`
    : `少了 ${missingStructural.length} 个：${missingStructural.join('、')}`);

//   保护名单里的宿主原生工具**被收走是正常的**（不勾就不保护）——
//   这里只做记录，不判红（判红的是上面那条：结构上不可收的一个都不能少）。
const collapsedHostTools = protectNames.filter((name) => !observed.has(name));
if (collapsedHostTools.length) {
  say(`  （信息）保护名单里的 ${collapsedHostTools.length} 个宿主原生工具没留在表里：`
    + `${collapsedHostTools.join('、')} —— 新口径下这是**正常**的（不勾就不保护）`);
}
say();

say('三、对已在跑的会话也生效');
check((diag.agentsInstalled ?? 0) >= 1, '至少给一个会话装上了收窄', `agentsInstalled=${diag.agentsInstalled}`);
say();

console.log(`结论：${fail === 0 ? '通过' : '不通过'}（过 ${pass} 条 / 不过 ${fail} 条）`);
// ★ 变异自测模式（--mutate）：证明上面那些断言不是摆设。
//   正常模式到这里收尾；--mutate 模式继续往下跑变异自测。
if (!process.argv.includes('--mutate')) process.exit(fail === 0 ? 0 : 1);

/* ═══════════════ 变异自测（--mutate）：证明上面那些断言不是摆设 ═══════════════ */

/**
 * 变异表：每一行 = 「把实现里的哪一行注释掉」+「自检应该因为哪条断言而变红」。
 *
 * ★ 注释文本**绝对不能出现被检查的标识符**（本仓踩过两次的坑）——
 *   一律用「/* 变异：这一行已删 *\/」这种不含任何标识符的写法。
 */
const MUTATIONS = [
  {
    name: 'M1 观测工具表那一行（请求头 → 工具名）',
    needle: '      const names = tools.map((tool) => tool.name);',
    comment: '      /* 变异：这一行已删 */',
    expect: '结构上不可收的那几个',
  },
];

/**
 * 变异自测：把实现**复制**一份到临时目录 → 在副本里注释掉一行 → 跑副本里的自检 →
 * 断言它当场变红（退出码非 0 且输出里有那条不过的断言）。
 *
 * ★ 为什么在**副本**上做：仓库里的脚本与 lib/ 是别人已验收的代码，一个字节都不动；
 *   在副本上做，跑完删掉临时目录，仓库文件从头到尾没被碰过。
 *
 * @returns {Promise<number>} 0 = 每一处变异都让自检变红；1 = 有变异没被抓到
 */
async function runMutationSelfTest() {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-live-narrow-mut-'));
  let bad = 0;
  try {
    fs.cpSync(path.join(repo, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    const scriptName = 'verify-live-narrow.mjs';
    const target = path.join(tmp, 'scripts', scriptName);
    fs.copyFileSync(path.join(repo, 'scripts', scriptName), target);
    const orig = fs.readFileSync(target, 'utf8');
    console.log('== 变异自测：在临时副本上注释掉被测的那些行，看自检会不会当场变红 ==');
    console.log(`临时目录：${tmp}`);
    for (const m of MUTATIONS) {
      const idx = orig.indexOf(m.needle);
      if (idx < 0) {
        console.log(`  [FAIL] ${m.name} —— 没找到要注释掉的那一行（实现改了？自检该同步改）`);
        bad += 1;
        continue;
      }
      fs.writeFileSync(target, orig.slice(0, idx) + m.comment + orig.slice(idx + m.needle.length));
      const run = spawnSync(process.execPath, [target], { encoding: 'utf8', cwd: repo });
      const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
      const red = run.status !== 0 && out.includes('[不过]') && out.includes(m.expect);
      console.log(`  [${red ? '过' : '不过'}] ${m.name} —— 注释掉那一行后，自检退出码 ${run.status}`);
      for (const line of out.split('\n').filter((l) => l.includes('[不过]'))) {
        console.log(`      ${line.trim()}`);
      }
      if (!red) bad += 1;
      fs.writeFileSync(target, orig);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('');
  if (bad === 0) {
    console.log(`变异自测：${MUTATIONS.length} 处变异全部被自检抓住（每一处都当场变红）。`);
    process.exit(0);
  }
  console.log(`变异自测：${bad}/${MUTATIONS.length} 处变异没被抓住 —— 断言漏了或太弱。`);
  process.exit(1);
}

// 这个模式是「证明断言不是摆设」的旁证：把实现复制一份、注释掉一行、看自检会不会红。
// 不带这个参数时走上面的正常自检（run-all-checks 跑的就是它）。
if (process.argv.includes('--mutate')) {
  await runMutationSelfTest();
}
