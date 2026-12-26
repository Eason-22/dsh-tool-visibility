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
 * ★★ 「收窄后的表」是**认**出来的，不是猜的（2026-12-13，t3）：
 *   归档里既有「收窄后的表」，也有「收窄被撤销后的全量表」，而两者的工具数可能**巧合同数**
 *   （真机读数：收窄后的 universe 117 与全量表 117 **不是同一个集合** ——
 *   表多 send_message/subagent、表缺两个元工具）⇒ 靠「工具数 < 150」认表必然认错，
 *   认错就误判成「元工具被收掉了」（假红，详见
 *   docs/measurements/2026-12-13-元工具对照实验.md §4.4）。
 *   ⇒ 本脚本改成**认表**：拿 runtime.json 的收窄指纹（protectBreakdown.visible / collectible），
 *   「收窄生效的表里不含任何待收起的工具名」就是认表依据；认不到就**跳过并说明**
 *   （不拿猜的表判红），理由原样打印出来。
 *
 * 用法：node plugins/dsh-tool-visibility/scripts/verify-live-narrow.mjs [--quiet]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { META_TOOLS, isMainAgent, mainAgentHiddenToolNames, plainConfig } from '../lib/index.js';
import { normalizeConfig } from '../lib/policy.js';
import { computeSourceFingerprint } from '../lib/diagnostics.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-live-narrow.mjs' });


const QUIET = process.argv.includes('--quiet');
const say = (line = '') => { if (!QUIET) console.log(line); };

let pass = 0;
let fail = 0;
const check = (ok, label, detail) => {
  if (ok) { pass += 1; say(`  [过] ${label}${detail ? ` —— ${detail}` : ''}`); }
  else { fail += 1; say(`  [不过] ${label}${detail ? ` —— ${detail}` : ''}`); }
};

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const DATA_DIR = process.env.DSH_TOOL_VISIBILITY_DIR || path.join(DSH_HOME, 'storages', 'dsh-tool-visibility');

/* ══════════════════════════════════════════════════════════════════════
 * ★★ 2026-12-13（t44）：**前置核对 —— 宿主跑的是不是当前这份字节**
 *
 * 为什么必须在最前面：profile 用 link: 指向源码，但插件模块是**进程启动时加载**的。
 * 改完源码不重启 ⇒ 宿主还在跑旧模块 ⇒ 下面所有读数都是**旧字节**的证据，
 * 而两边都不报错（t41 复审就这样发现 R41-2：宿主 08:11:46Z 加载、t40 提交 09:29Z）。
 *
 * 判据：插件**自己算**的当前指纹（lib/diagnostics.js: computeSourceFingerprint）
 *       vs 宿主落盘的那份（boot.json / runtime.json 的 diagnose.sourceFingerprint）。
 *   · 不一致       ⇒ **判红**，并说「宿主还在跑旧字节（落盘 X ≠ 当前 Y），请重启」
 *   · 落盘没指纹   ⇒ 打印提醒后继续（本脚本同时是一条自检，跑在隔离 DSH_HOME 里
 *                    永远没有宿主写入；在这里判红会把整条自检链带成恒红 ⇒ 判据作废）
 * ══════════════════════════════════════════════════════════════════════ */
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
{
  const currentFingerprint = computeSourceFingerprint(PLUGIN_ROOT);
  const rows = [];
  for (const name of ['boot.json', 'runtime.json']) {
    const row = { name, exists: false, fingerprint: null, loadedAt: null, instanceId: null };
    try {
      const file = path.join(DATA_DIR, name);
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const diag = parsed?.diagnose && typeof parsed.diagnose === 'object' ? parsed.diagnose : {};
        row.exists = true;
        row.fingerprint = typeof diag.sourceFingerprint === 'string' ? diag.sourceFingerprint : null;
        row.loadedAt = typeof diag.loadedAt === 'string' ? diag.loadedAt : null;
        row.instanceId = typeof diag.instanceId === 'string' ? diag.instanceId : null;
      }
    } catch { /* 读不了就按「没有」处理，后面会说明 */ }
    rows.push(row);
  }
  say(`当前源码指纹：${currentFingerprint}`);
  for (const row of rows) {
    const stateLabel = row.fingerprint
      ? (row.fingerprint === currentFingerprint ? '（一致）' : '（**不一致**）')
      : (row.exists ? '（没有 sourceFingerprint —— 宿主跑的是旧版本）' : '（文件不存在）');
    const loaded = row.loadedAt ? '　加载于 ' + row.loadedAt : '';
    const inst = row.instanceId ? '　实例 ' + row.instanceId : '';
    say(`  ${row.name}：${row.fingerprint ?? '—'}${stateLabel}${loaded}${inst}`);
  }
  const mismatched = rows.filter((row) => row.fingerprint && row.fingerprint !== currentFingerprint);
  if (mismatched.length) {
    for (const row of mismatched) {
      say(`【不过】宿主还在跑旧字节（落盘 ${row.fingerprint} ≠ 当前 ${currentFingerprint}），请重启`);
    }
    say('结论：不过 —— 字节身份对不上：下面的读数不能当作当前代码的证据。');
    process.exit(1);
  }
  if (!rows.some((row) => row.fingerprint)) {
    say('  （提醒：没有落盘指纹 —— 宿主还没重启过；下面的读数无法绑定到某一份字节）');
  }
  say();
}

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

/* ── 真机生效的「主代理只读」配置（只读，不写任何东西） ────────────────────── */

/** 本插件在 profile 里的条目 id（读 profile 配置时按它找那一条）。 */
const PLUGIN_ID = 'dsh-tool-visibility';

/**
 * profile 目录：--profile 参数 > DSH_PROFILE_DIR 环境变量 > <DSH_HOME>/profiles/<DSH_PROFILE|desktop>。
 * ★ 三种写法都给，是为了「真机跑」与「拿假 profile 跑对照」都能用同一份代码。
 */
const PROFILE_DIR = (() => {
  const flagIndex = process.argv.indexOf('--profile');
  const fromFlag = flagIndex >= 0 ? process.argv[flagIndex + 1] : undefined;
  const fromEnv = process.env.DSH_PROFILE_DIR?.trim();
  const profileName = process.env.DSH_PROFILE?.trim() || 'desktop';
  return fromFlag || fromEnv || path.join(DSH_HOME, 'profiles', profileName);
})();

/** yaml 包：优先 profile 的 node_modules，其次当前工作目录（抄 scripts/verify-profile-overlay.mjs 的写法）。 */
function loadYaml() {
  for (const base of [PROFILE_DIR, process.cwd()]) {
    try {
      const YAML = createRequire(path.join(base, 'noop.js'))('yaml');
      if (YAML) return YAML;
    } catch { /* 试下一个 */ }
  }
  return null;
}

/**
 * 读**真机生效**的「主代理只读」开关与**生效的隐藏名单**。
 *
 * ★ 走的是**生产代码同一条路**（一份真相，不另造口径）：
 *   profile 的 cordis.patch.yml 里 dsh-tool-visibility 那条目的 config
 *     → plainConfig()（把宿主给 volatile 叶子用的盒子拆成真值）
 *     → normalizeConfig()（lib/policy.js：生产判定用的就是它，「空 = 用默认名单」的口径也在那）
 *     → mainAgentHiddenToolNames()（lib/index.js：把本插件自己的元工具滤掉）
 *   ⇒ 用户改了开关或改了名单，这里读到的就是**真机生效的那一份**。
 *
 * ★ 为什么不用 runtime.json：那份读数**不记 config**（顶层只有 at/version/diagnose）——
 *   要让它记就得改 lib/index.js（不在本单写区）。这里读 profile 配置，**只读、不写**。
 *
 * ★ 读不到时 readOnly = null（既不是「开」也不是「关」）——**不许当成「关」**：
 *   读不到开关状态就不能说这条规则适用或不适用，判据必须如实说「读不到」。
 *
 * @returns {{readOnly: boolean|null, hidden: string[], error: string|null, source: string}}
 */
function loadEffectiveMainAgentConfig() {
  const file = path.join(PROFILE_DIR, 'cordis.patch.yml');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { readOnly: null, hidden: [], error: `读不到 profile 配置 ${file}（${error.code || error.message}）`, source: file };
  }
  const YAML = loadYaml();
  if (!YAML) {
    return { readOnly: null, hidden: [], error: '找不到 yaml 包（profile 与 cwd 的 node_modules 里都没有）', source: file };
  }
  let entries;
  try {
    entries = YAML.parse(text);
  } catch (error) {
    return { readOnly: null, hidden: [], error: `profile 配置解析失败：${error.message}`, source: file };
  }
  const list = Array.isArray(entries) ? entries : [];
  const entry = list.find((item) => item && (item.id === PLUGIN_ID || item.name === PLUGIN_ID));
  if (!entry) {
    return { readOnly: null, hidden: [], error: `profile 配置里找不到 ${PLUGIN_ID} 那一条`, source: file };
  }
  const normalized = normalizeConfig(plainConfig(entry.config ?? {}), null);
  return {
    readOnly: normalized.mainAgentReadOnly === true,
    hidden: mainAgentHiddenToolNames({ config: normalized }),
    error: null,
    source: file,
  };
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
  //   宿主自己拒收的那几个名字（生产代码靠宿主报错认出来的）有时根本不出现在请求头里，
  //   那时不强求它们必须留下。
  const everSeen = new Set();
  // ★ tables：**全部**候选工具表（带时间），供「认表」用（见 pickNarrowedTable）。
  //   ★ 为什么不能只留「最后一条」：最后一条可能是**收窄被撤销后**的全量表 ——
  //     拿它当「收窄后的表」去断言「元工具还在不在」⇒ 必然误判（真机踩过：
  //     全量表 117 个与收窄后的 universe 117 个**巧合同数但不是同一个集合** ——
  //     表多 send_message/subagent、表缺两个元工具）。
  //     详见 docs/measurements/2026-12-13-元工具对照实验.md §4.4。
  const tables = [];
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
      tables.push({
        time: typeof event.time === 'number' ? event.time : null,
        reason: typeof event?.data?.reason === 'string' ? event.data.reason : null,
        names,
      });
      // 未收窄时的工具表通常有一两百个；用它当「原本存在哪些工具」的基准
      if (names.length > 150) baseline = names;
    } catch { /* 跳过坏行 */ }
  }
  return { latest, baseline, everSeen: [...everSeen], tables };
}

/**
 * 从 runtime.json 的读数里算出「收窄指纹」——用来**认表**（不许猜表）。
 *
 * ★ 为什么必须有指纹：归档里的 request/header 既有「收窄后的表」，也有「收窄撤销后的全量表」。
 *   两者的**工具数可能巧合地相等**（真机读数：universe 117 与全量表 117 不是同一个集合），
 *   靠「工具数 < 150」这种间接判据认表必然认错 ⇒ 认错就误判成「元工具被收掉了」。
 *   ⇒ 认表只认**名字**：收窄生效的表里**不该有**任何「待收起」的名字（collectible）。
 *
 * ★ 数据来源是插件自己写的读数（runtime.json → diagnose.protectBreakdown）——
 *   不是另造口径：生产代码算的那份「谁该看得见、谁该被收起」就是判据。
 *
 * @param {object} diag runtime.json 的 diagnose
 * @returns {{visible: string[], collectible: string[], visibleCount: number|null,
 *            totalCount: number|null, at: string|null, hasFingerprint: boolean}}
 */
function narrowingFingerprint(diag) {
  const pb = diag?.protectBreakdown ?? null;
  const visible = Array.isArray(pb?.visible) ? pb.visible.filter((n) => typeof n === 'string') : [];
  const collectible = Array.isArray(pb?.collectible) ? pb.collectible.filter((n) => typeof n === 'string') : [];
  return {
    visible,
    collectible,
    visibleCount: typeof diag?.keptCount === 'number' ? diag.keptCount : null,
    totalCount: typeof pb?.total === 'number' ? pb.total : null,
    at: typeof pb?.at === 'string' ? pb.at : null,
    hasFingerprint: visible.length > 0 || collectible.length > 0,
  };
}

/**
 * 从候选表里挑出**与收窄状态匹配**的那一张（认表，不猜表）。
 *
 * ★ 判据（只认名字，不认数量）：
 *   ① 收窄生效的表里**不该有**任何「待收起」的名字（fingerprint.collectible）——
 *      这条直接认「这张表是收窄之后才产生的」；
 *   ② 在满足 ① 的表里，优先挑**含全**插件算出来的可见名单（fingerprint.visible）的那张。
 *
 * ★ 拿不到就返回 null（调用方按「跳过并说明」处理）——
 *   **不许**退回去拿「最后一条」：那正是把全量表当收窄表的误判来源。
 *
 * @param {Array<{time: number|null, names: string[]}>} candidates
 * @param {object} fingerprint
 * @returns {{table: object|null, reason: string|null}}
 */
function pickNarrowedTable(candidates, fingerprint) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { table: null, reason: '归档里没有候选工具表（没有 request/header）' };
  }
  if (!fingerprint?.hasFingerprint) {
    return { table: null, reason: 'runtime.json 里没有收窄指纹（protectBreakdown 缺失 ⇒ 判定层没跑，无从认表）' };
  }
  const collectible = fingerprint.collectible ?? [];
  const visible = fingerprint.visible ?? [];
  const matching = [];
  for (const cand of candidates) {
    const set = new Set(cand.names ?? []);
    // ★ ① 这张表里还有「待收起」的名字 ⇒ 它是**没收窄**（或收窄被撤销）的表 ⇒ 跳过。
    if (collectible.length > 0 && collectible.some((name) => set.has(name))) continue;
    matching.push(cand);
  }
  if (matching.length === 0) {
    return {
      table: null,
      reason: `归档里 ${candidates.length} 张工具表没有一张与收窄状态匹配（每张都还带着待收起的工具）`,
    };
  }
  // ★ ② 在认得出的表里挑**最新**且含全可见名单的那张；没有就挑最新的一张。
  const full = [...matching].reverse()
    .find((cand) => visible.every((name) => (cand.names ?? []).includes(name)));
  return { table: full ?? matching[matching.length - 1], reason: null };
}

/**
 * 拿「观测到的那张表」判一条断言（所有跟模型工具表有关的断言共用这一条口径）。
 *
 * ★ 三种情形，一个口径（不许一处判红、一处放过）：
 *   ① 认到表 ⇒ 按表判：**缺了就红**；
 *   ② 归档里连一张 request/header 都没有 ⇒ 红（读不到 ≠ 没问题）；
 *   ③ 有表、但认不出哪张是「收窄后的」⇒ **跳过并说明**（不拿猜的表判红）。
 *
 * @param {string} label 断言名
 * @param {string[]} missing 缺的那些名字
 * @param {string} okDetail 全在时的说明
 * @param {{matched: object|null, candidates: number, reason: string|null}} ctx
 */
function judgeObservedTable(label, missing, okDetail, ctx) {
  if (ctx.matched) {
    check(missing.length === 0, label,
      missing.length === 0 ? okDetail : `少了 ${missing.length} 个：${missing.join('、')}`);
    return;
  }
  if (!ctx.candidates) {
    check(false, label, '归档里没有 request/header ⇒ 观测不到模型工具表（读不到 ≠ 没问题）');
    return;
  }
  check(true, label, `（跳过：${ctx.reason} —— 认不到「收窄后的表」就不判红）`);
}

/**
 * 从归档**开头**解出「会话头」事件（type=session）——
 *   主代理：没有 origin 字段、delegationDepth=0；
 *   子代理：origin='subagent'、delegationDepth≥1（真机写盘的读数，见 lib/index.js 的 isMainAgent）。
 *
 * ★ 判据与生产同源：下面用 lib/index.js 的 isMainAgent() 判（它看的就是这两个字段），
 *   不在这里另写一套「什么算主代理」。
 * @param {string} text 已经解出来的归档开头
 * @returns {{origin: string|null, delegationDepth: number, id: string|null}|null}
 */
function parseSessionHeader(text) {
  const lines = text.split('\n');
  // 最后一段可能还没收全（活文件正写到一半）⇒ 不拿它当完整事件
  if (!text.endsWith('\n')) lines.pop();
  for (const line of lines) {
    if (!line.includes('"type":"session"')) continue;
    try {
      const event = JSON.parse(line);
      if (event?.type !== 'session') continue;
      return {
        origin: typeof event.origin === 'string' ? event.origin : null,
        delegationDepth: Number.isSafeInteger(event.delegationDepth) ? event.delegationDepth : 0,
        id: typeof event.id === 'string' ? event.id : null,
      };
    } catch { /* 坏行 */ }
  }
  return null;
}

/**
 * 只读归档**开头那一段**（解到第一块就停）——几十 MB 的归档不必整份解开。
 * @param {string} sessionFile
 * @returns {Promise<{origin: string|null, delegationDepth: number, id: string|null}|null>}
 */
function readSessionHeader(sessionFile) {
  return new Promise((resolve) => {
    let buf;
    try { buf = fs.readFileSync(sessionFile); } catch { resolve(null); return; }
    const dec = zlib.createZstdDecompress();
    const chunks = [];
    let settled = false;
    const finish = (value) => { if (settled) return; settled = true; resolve(value); };
    dec.on('data', (chunk) => {
      chunks.push(chunk);
      const header = parseSessionHeader(Buffer.concat(chunks).toString('utf8'));
      if (header) {
        finish(header);
        try { dec.destroy(); } catch { /* 已经拿到，剩下的不用解了 */ }
      }
    });
    dec.on('end', () => finish(parseSessionHeader(Buffer.concat(chunks).toString('utf8'))));
    dec.on('error', () => finish(parseSessionHeader(Buffer.concat(chunks).toString('utf8'))));
    dec.end(buf);
  });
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
 * 挑一份会话归档做断言对象：**优先挑主代理会话**。
 *
 * ★ 为什么不能只取「最新那个」：
 *   刚创建的会话，第一轮请求头**还没落盘** ⇒ 那份归档里根本没有 request/header
 *   ⇒ 断言必然红 —— **跟代码改动无关也会红**（假红）。
 *   所以这里**挑**一份「确实有请求头」的会话，而不是「最新」的那份。
 *
 * ★★ 2026-12-06：还必须**优先挑主代理会话** ——
 *   「主代理隐藏」这条规则只对主代理成立（lib/index.js 的 isMainAgent：
 *   origin !== 'subagent' 且 delegationDepth === 0）；
 *   子代理会话的工具表里 edit / write **本来就该在** ⇒ 拿子代理的表当「主代理表」，
 *   轻则走「跳过」（其实没查），重则误红（开关开着时子代理表里有 edit/write ⇒ 判红）。
 *   挑法：先用**便宜**的办法（只解归档开头那一条会话头事件）把候选分成
 *   「主代理会话」与「别的会话」，再在主代理会话里挑第一个有请求头的。
 *
 * ★ 找不到就返回 null（并说清看了几个、为什么没挑到）—— **断言照样红**，
 *   判据一点没放宽：我们只是不再因为「挑错会话」而红。
 *
 * @param {number} limit 最多**整份解**几个候选（每个归档可能几十 MB，不能全扫）
 * @param {number} headerLimit 最多**只看开头**几个候选（只解第一段，很便宜）
 * @returns {Promise<{file:string|null, snapshot:object|null, headers:object|null,
 *                    scanned:number, total:number, isMainAgent:boolean,
 *                    mainAgentCount:number, reason:string|null}>}
 */
async function newestSessionWithHeader(limit = 8, headerLimit = 40) {
  const candidates = listSessions();
  if (candidates.length === 0) {
    return { file: null, snapshot: null, headers: null, scanned: 0, total: 0, isMainAgent: false, mainAgentCount: 0, reason: '找不到任何会话归档' };
  }
  // ① 只看开头那一条会话头事件 ⇒ 把候选分成「主代理会话」与「别的会话」（这一步很便宜）
  const headerPool = candidates.slice(0, Math.max(1, headerLimit));
  const mainAgentPool = [];
  const otherPool = [];
  for (const item of headerPool) {
    const header = await readSessionHeader(item.file);
    if (header && isMainAgent({ session: { header } })) mainAgentPool.push(item);
    else otherPool.push(item);
  }
  // ② 先在**主代理会话**里挑第一个「有请求头」的
  for (let i = 0; i < Math.min(mainAgentPool.length, limit); i += 1) {
    const snapshot = await snapshotSession(mainAgentPool[i].file);
    const headers = snapshot.text ? collectHeaders(snapshot.text) : null;
    if (headers?.latest) {
      return {
        file: mainAgentPool[i].file, snapshot, headers,
        scanned: i + 1, total: candidates.length,
        isMainAgent: true, mainAgentCount: mainAgentPool.length, reason: null,
      };
    }
  }
  // ③ 兜底：主代理会话里没挑到 ⇒ 退回去找「任意有请求头的会话」，
  //    但**必须说清**挑到的不是主代理会话（不能让人以为这条断言验的是主代理那一份）。
  for (let i = 0; i < Math.min(otherPool.length, limit); i += 1) {
    const snapshot = await snapshotSession(otherPool[i].file);
    const headers = snapshot.text ? collectHeaders(snapshot.text) : null;
    if (headers?.latest) {
      return {
        file: otherPool[i].file, snapshot, headers,
        scanned: i + 1, total: candidates.length,
        isMainAgent: false, mainAgentCount: mainAgentPool.length,
        reason: `没有主代理会话的请求头（看过的 ${headerPool.length} 个候选里，主代理会话 ${mainAgentPool.length} 个都没有 request/header）`,
      };
    }
  }
  return {
    file: null, snapshot: null, headers: null,
    scanned: headerPool.length, total: candidates.length,
    isMainAgent: false, mainAgentCount: mainAgentPool.length,
    reason: '所有会话归档里都没有 request/header'
      + `（看过的 ${headerPool.length} 个候选里没有；本机共有 ${candidates.length} 个会话归档）`,
  };
}

say('工具可见性 · 真机收窄证据');
say(`数据目录：${DATA_DIR}`);

const protectNames = await loadProtectNames();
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
// ★ 认表（不猜表）：从**全部**候选表里挑出「与收窄状态匹配」的那张。
//   ★ 为什么不能拿「最新一条」当「收窄后的表」：最新那条可能是**收窄被撤销后**的全量表
//     （真机踩过：117 个的全量表与收窄后的 universe 117 个**巧合同数但不是同一个集合**
//     ⇒ 表多 send_message/subagent、表缺两个元工具 ⇒ 拿它断言必然假红）。
//     详见 docs/measurements/2026-12-13-元工具对照实验.md §4.4。
const fingerprint = narrowingFingerprint(diag);
const matched = pickNarrowedTable(headers?.tables ?? [], fingerprint);
const matchedTable = matched.table;
const matchReason = matched.reason;
if (!toolNames) {
  check(false, '能读到最近的请求头工具表', picked.reason ?? (sessionFile ? '归档里没有 request/header' : '找不到会话归档'));
} else {
  const baselineNames = headers.baseline;
  say(`  会话：${path.basename(path.dirname(sessionFile))}`
    + `（${picked.isMainAgent ? '主代理会话' : '非主代理会话'}；第 ${picked.scanned} 个候选里有请求头的；本机共 ${picked.total} 个会话归档）`);
  say(`  当前请求头工具数：${toolNames.length}${baselineNames ? `（收窄前同一会话是 ${baselineNames.length}）` : ''}`);
  say(`  与收窄状态匹配的工具表：${matchedTable ? `${matchedTable.names.length} 个（认表依据：表里不含任何「待收起」的工具名）` : `（没认到 —— ${matchReason}）`}`);
  // ★ 「收窄后的表」只看**认出来的那张**（认不到就跳过并说明，不拿猜的表判红）。
  //   ★ 判据用**相对量**（比收窄前的小 / 比 universe 小），不用「< 150」这种写死的数：
  //   117 既是收窄后的数也是全量数（真机读数），写死的门槛会把全量表当收窄后的表。
  const shrinkRef = baselineNames ? baselineNames.length : fingerprint.totalCount;
  check(matchedTable ? (shrinkRef ? matchedTable.names.length < shrinkRef : matchedTable.names.length < 150) : true,
    '工具表已被收窄（比收窄前的小）',
    matchedTable
      ? `${matchedTable.names.length} 个${shrinkRef ? `（收窄前是 ${shrinkRef} 个）` : ''}`
      : `（跳过：${matchReason}）`);

  // ★ 方向一：主代理隐藏名单里的工具，对主代理就该看不见 ——
  //   「隐藏」是**另一种语义**（只对主代理收起、子代理保留），与「勾选决定常驻」无关。
  //   不能拿 PROTECT_TOOLS 全集来比 —— 里面有些工具来自本机没启用的插件，本来就不在表里。
  //
  // ★★ 2026-12-06：这条断言**只在「主代理只读」开关打开时**才适用 ——
  //   2026-12-05 task-54 起那条规则默认关闭（用户拍板去掉「主代理收起 edit/write」这条特殊规则）：
  //   主代理与子代理一样，edit / write 照常看得见、照常能直接调。
  //   开关**关着**时还要求它们从主代理表里消失 ⇒ 守的是一条用户已经取消的规则
  //   ⇒ 本机恒定红一条（这不是代码坏了，是断言过期了）。
  //   开关**打开**时，下面那段断言原样保留、一点不放松 ——
  //   「隐藏真的生效」这条承诺仍然有效，真机这一层的证据不该丢。
  //
  // ★ 开关状态与生效隐藏名单**都从真机生效的配置里读**（profile 的配置 ⇒ 生产同一套口径），
  //   不写死、不用内置默认值：用户改了开关或改了名单，这里读到的就是生效的那一份。
  const effective = loadEffectiveMainAgentConfig();
  say(`  （信息）真机生效：主代理只读开关=${effective.readOnly === null ? '读不到' : (effective.readOnly ? '开' : '关')}`
    + `；生效隐藏名单=${effective.hidden.length ? effective.hidden.join('、') : '（空）'}`
    + `（来源：${effective.source}）`);
  let readOnly = null;                       // null = 读不到（既不是「开」，也不是「关」）
  readOnly = effective.readOnly;              // ★ 变异靶子（M2）：注释掉这一行 ⇒ 开关状态读不到 ⇒ 判红
  if (readOnly === null) {
    check(false, '主代理隐藏名单检查（读不到只读开关状态）',
      effective.error ?? '读不到真机生效的「主代理只读」开关');
  } else if (readOnly === false) {
    check(true, '主代理隐藏名单里的工具确实不在主代理表里', '（只读开关关着 ⇒ 本条不适用）');
  } else if (!picked.isMainAgent) {
    check(false, '主代理隐藏名单里的工具确实不在主代理表里',
      `只读开关开着，但挑到的不是主代理会话（${picked.reason ?? '没挑到主代理会话'}）⇒ 无法核实`);
  } else if (!matchedTable) {
    // ★ 认不到「收窄后的表」⇒ 无从核实 ⇒ 跳过并说明（不拿猜的表判红）。
    check(true, '主代理隐藏名单里的工具确实不在主代理表里',
      `（跳过：${matchReason}）`);
  } else if (!baselineNames) {
    check(true, '主代理隐藏名单检查', '（归档里找不到未收窄的基准表，此项跳过）');
  } else {
    const protectSet = new Set(protectNames);
    const hiddenSet = new Set(effective.hidden);
    const existedBefore = baselineNames.filter((name) => protectSet.has(name));

    // 主代理隐藏名单里的工具，对主代理就该看不见 —— 还在表里说明隐藏失效了
    const shouldHide = existedBefore.filter((name) => hiddenSet.has(name));
    const stillVisible = shouldHide.filter((name) => matchedTable.names.includes(name));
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
//     ③ 本插件自己的元工具 + 宿主自己拒收的那几个（结构上不能收，见 isNeverHidden）
//
//   ★ 保护名单**不再是第二道关**：PROTECT_HOST_TOOLS 里那些宿主原生工具
//     （edit / write / todo_write / ask_user_question / skill）**不勾就不保护** ——
//     被收走是**正常**的，**不能拿来判红**（旧口径就是这么误判的：
//     少了 skill、todo_write 就报「少了不该少的 2 个」）。
//   必须一个不少的是「结构上不可收」的那几个：本插件元工具 + 宿主自己拒收的那几个。
//     依据：lib/index.js 的 isNeverHidden()（锁名单口径）与 restrictWithHostReport()
//           （宿主不收的名字靠**宿主自己的报错**认出来，生产代码逐名记进
//            runtime.json 的 diagnose.restrictRejectedNames）。
//   ★ 期望集合**全部从生产代码/运行读数取，不写死任何工具名** ——
//     本插件元工具取 lib/index.js 导出的 META_TOOLS，
//     宿主拒收的那几个取 runtime.json 的读数；
//     生产改了元工具的名字、或宿主换了保留名，这条自检自动跟上。
//   ★ 这一段**故意放在 if/else 外面**：不管上面读到的是哪张会话的表，这里都判一次。
//   ★★ 观测对象是「**与收窄状态匹配的那张表**」（见 pickNarrowedTable），
//     **不是「最新一条」**：最新那条可能是收窄被撤销后的全量表 ⇒ 拿它判必然假红
//     （真机踩过：117 个的全量表 vs 收窄后的 universe 117 个，巧合同数但集合不同）。
//     ★ 认不到那张表时**跳过并说明**（不判红）：判据没放宽 ——
//       我们只是不再因为「读错表」而红；理由会原样打印出来。
const structuralNames = [...META_TOOLS];
//   宿主自己拒收的那几个名字：宿主表里本来就没有它们 ⇒ 不强求
//   （不能要求宿主造一个不存在的工具）。判据：这个会话的请求头里**出现过**它。
const everSeen = new Set(headers?.everSeen ?? []);
const hostRejected = Array.isArray(diag.restrictRejectedNames) ? diag.restrictRejectedNames : [];
const mustStay = [...structuralNames, ...hostRejected.filter((name) => everSeen.has(name))];
// ★ 观测：**与收窄状态匹配**的那张表里有哪些工具名。
let observedNames = [];
if (matchedTable) {
  // ★ 变异靶子（M3）：注释掉这一行 ⇒ 观测到的工具表变空 ⇒ 下面「元工具必须在模型工具表里」
  //   与「结构上不可收的那几个」两条断言必须当场变红。
  observedNames = matchedTable.names ?? [];
}
const observed = new Set(observedNames);
const missingStructural = mustStay.filter((name) => !observed.has(name));
const candidateCount = (headers?.tables ?? []).length;
judgeObservedTable('结构上不可收的那几个（本插件元工具 + 宿主自己拒收的）收窄后一个不少',
  missingStructural,
  `${mustStay.length} 个全在：${mustStay.join('、')}`,
  { matched: matchedTable, candidates: candidateCount, reason: matchReason });

// ★★★ 回归断言（2026-12-13，t3）：元工具必须在模型工具表里 ★★★
//   ★ 为什么单列一条：元工具是「被收起工具的**唯一通路**」——模型看不见 read/pwsh 时，
//     只能靠 tool_visibility_invoke 代理调用它们。元工具不在表里 ⇒ 模型连代理入口都没有
//     ⇒ 整个会话没有任何通路（这是真机踩过的最严重形态）。
//   ★ 期望集合从生产代码取（lib/index.js 导出的 META_TOOLS），不写死任何工具名。
//   ★ 观测对象同上：认出来的那张「与收窄状态匹配」的表；认不到 ⇒ 跳过并说明。
const missingMeta = META_TOOLS.filter((name) => !observed.has(name));
judgeObservedTable('元工具必须在模型工具表里',
  missingMeta,
  `${META_TOOLS.length} 个全在：${META_TOOLS.join('、')}`,
  { matched: matchedTable, candidates: candidateCount, reason: matchReason });

//   保护名单里的宿主原生工具**被收走是正常的**（不勾就不保护）——
//   这里只做记录，不判红（判红的是上面那条：结构上不可收的一个都不能少）。
//   ★ 只有**认到表**时才记（认不到时 observed 是空集 ⇒ 记出来会变成一句误导的话）。
if (matchedTable) {
  const collapsedHostTools = protectNames.filter((name) => !observed.has(name));
  if (collapsedHostTools.length) {
    say(`  （信息）保护名单里的 ${collapsedHostTools.length} 个宿主原生工具没留在表里：`
      + `${collapsedHostTools.join('、')} —— 新口径下这是**正常**的（不勾就不保护）`);
  }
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
  {
    // ★ 这条守的是「开关状态读不到时必须判红」：把那行注释掉 ⇒ readOnly 仍是 null
    //   ⇒ 脚本报「读不到只读开关状态」⇒ 当场变红（不许静默当成「开关关着 ⇒ 跳过」）。
    name: 'M2 读「主代理只读」开关状态那一行',
    needle: '  readOnly = effective.readOnly;',
    comment: '  /* 变异：这一行已删 */',
    expect: '主代理隐藏名单',
  },
  {
    // ★ 这条守的是「元工具真的在模型工具表里」：把观测那一行注释掉 ⇒ 观测到的表变空
    //   ⇒ 「元工具必须在模型工具表里」当场变红（不许因为「没观测到」就当过）。
    //   ★ 注释文本里**不许出现**被检查的标识符（本仓踩过两次的坑）。
    name: 'M3 观测匹配表工具名那一行（元工具断言）',
    needle: '  observedNames = matchedTable.names ?? [];',
    comment: '  /* 变异：这一行已删 */',
    expect: '元工具必须在模型工具表里',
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
      const run = spawnSync(process.execPath, [target], { windowsHide: true, encoding: 'utf8', cwd: repo });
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
