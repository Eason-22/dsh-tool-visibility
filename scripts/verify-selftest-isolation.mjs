#!/usr/bin/env node
/**
 * verify-selftest-isolation.mjs —— 自检隔离 meta-check（机制 A）
 *
 * ★ 这条 meta-check 证明的是**机制**，不是某个洞：
 *   「所有自检都跑在隔离的数据目录里，跑完**生产目录没有被自检塞进东西**」。
 *   事故类别：自检脚本把 mock 假读数写进生产目录（<DSH_HOME>/storages/dsh-tool-visibility）
 *   ⇒ 真机排查时看到的是假数据（比没有诊断更坏）。
 *
 * ★ 做法（一条命令可复跑）：
 *   ① 拍生产目录快照（每个文件：路径 → sha256 + mtime + 体积）；
 *   ② 用隔离运行器（scripts/lib/isolation.mjs）跑**全部**自检脚本
 *      （每条自检各自一个临时 DSH_HOME + 临时 DSH_TOOL_VISIBILITY_DIR；
 *      真机的 sessions/profiles 只读联接过去 ⇒ live 类自检照样读得到真机读数）；
 *   ③ 再拍一次生产目录快照，逐文件比对；
 *   ④ 判红（详见「判据」一节）。
 *
 * ★★ 判据（为什么不是「逐文件哈希+mtime 全都不变」——这是真机实测出来的）：
 *   **生产目录是活目录**：宿主自己一直在写它 ——
 *     · 插件每次会话推进（agent/pre-step）就重写 runtime.json；
 *     · 插件刷新归属缓存就重写 tool-ownership.json / tool-owner-cache.json / tool-watch.json；
 *     · 浏览器打开设置页/统计页就重写 settings-route-diag.json / stats-route-diag.json。
 *   实测（本机多会话并发跑批时）：这些文件在跑批期间被改了 3~5 个，
 *   而**自检一条都没写生产目录**（改的都是宿主自己的真读数，例如 gate=host-peer）。
 *   ⇒ 「内容变了」**不能**直接当判据（会把宿主自己的写误判成自检污染 ⇒ 本机恒红）。
 *
 *   ⇒ 判据拆成两条**能区分「谁写的」**的：
 *     ① **新增/删除文件** ⇒ 红（自检往生产目录塞东西；宿主自己不会增删文件）；
 *     ② **内容变了** ⇒ 要判「是宿主写的还是自检写的」，用两个证据：
 *        · **对照窗口**：跑批前后另跑一段**什么都不跑**的对照窗口，记下宿主自己改了哪些文件；
 *          对照窗口里也变了的文件 ⇒ 宿主写的 ⇒ **不判红**（但要报出来）；
 *        · **隔离副本比对**：每个自检在隔离目录里写出来的文件，逐个与生产目录比内容 ——
 *          内容**一模一样** ⇒ 自检的 mock 落到了生产目录 ⇒ **红**（铁证）。
 *   ⇒ 「覆盖已有文件、且不进隔离目录」这一类（老事故 F1 的形态），
 *     由「内容变了 + 对照窗口没变 + 与隔离副本不一致」抓住 ⇒ **红**。
 *
 * ★ 数量一律**运行时枚举**（不许写死）：跑了多少条自检脚本、扫了多少个生产文件、
 *   对照窗口改了���少个文件、隔离目录收到多少处写。
 *
 * ★ 用法：
 *   node scripts/verify-selftest-isolation.mjs               # 正常模式
 *   node scripts/verify-selftest-isolation.mjs --mutation-selftest
 *        # 变异模式：临时让某条自检**忽略隔离、直写生产目录** ⇒ 这条 meta-check 必须变红
 *        #   （退出码 1 = 变红了（预期）；2 = 没变红（机制失效））
 *
 * ★ 退出码：0 = 没发现自检污染生产目录；1 = 有污染（红）；2 = 变异模式没抓住（机制失效）。
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toCodeOnly } from './lib/code-view.mjs';

import {
  cleanupIsolatedHome,
  createIsolatedHome,
  diffSnapshots,
  listSelfCheckScripts,
  productionStorageDir,
  realDshHome,
  runIsolated,
  snapshotDir,
  startSyncer,
  startWatcher,
  tmpRoot,
} from './lib/isolation.mjs';
// ★ 2026-12-14（t6，用户拍板 5.13）：**生产统计文件**的名字从插件自己的常量取
//   （不写死第二份 —— 写死就会与真身对不上）。
import { DISPLAY_ORDER_FILE, STATS_SNAPSHOT_FILE } from '../lib/index.js';
import { LEGACY_STATS_FILE, TOOL_USAGE_STATS_FILE } from '../lib/tool-usage-stats.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-selftest-isolation.mjs' });


const SELF_FILE = path.basename(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPTS_DIR, '..');
const MUTATION_MODE = process.argv.includes('--mutation-selftest');

const HOME = process.env.DSH_SELFTEST_REAL_HOME?.trim() || realDshHome();
const PROD = productionStorageDir(HOME);

/** 并发观察者的采样间隔（毫秒）。 */
const WATCH_INTERVAL_MS = 200;

/** 变异模式用的探针脚本：忽略隔离环境（不看 DSH_HOME），直写生产目录。 */
const MUTATION_PROBE = `import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// ★ 变异：故意忽略隔离环境（不看 DSH_HOME），直写**生产目录**。
const prod = path.join(
  process.env.USERPROFILE || os.homedir(),
  '.dsh', 'storages', 'dsh-tool-visibility', 'isolation-probe.json',
);
fs.writeFileSync(prod, JSON.stringify({ mutated: true, at: new Date().toISOString() }), 'utf8');
console.log('  [变异] 已直写生产目录：' + prod);
`;

/** 变异模式第二种探针：**覆盖**已有生产文件，且写进去的字节**与它在隔离目录里写的一模一样**
 *  —— 这正是老事故 F1 的形态（自检的 mock 假读数落进了生产目录）。
 *
 *  ★ 为什么这样造而不再造「随便一段内容」：t36 之后的判据是
 *    「生产目录里的新内容 == 自检在隔离目录里写出的字节」才算铁证。
 *    随便写一段宿主也可能写的内容，那不是「本仓代码」的痕迹 —— 拿它判红就是随机红。
 *  ★ 它**不还原** —— 还原由 meta-check 负责（meta-check 手上有原文件的字节）。 */
const MUTATION_OVERWRITE_PROBE = `import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// ① 先写进**隔离目录**：这是「自检自己写的字节」的留痕。
const iso = process.env.DSH_TOOL_VISIBILITY_DIR;
const marker = JSON.stringify({ mock: 't36-mutation-overwrite', at: 'fixed' });
if (iso) fs.writeFileSync(path.join(iso, 'isolation-mock.json'), marker, 'utf8');
// ② 再把**同样的字节**写进生产目录里一个既有文件（老事故 F1 的形态：不新增、只覆盖）。
const prod = path.join(
  process.env.USERPROFILE || os.homedir(),
  '.dsh', 'storages', 'dsh-tool-visibility', 'stats-route-diag.json',
);
fs.writeFileSync(prod, marker, 'utf8');
console.log('  [变异] 已把隔离目录里的同一份 mock 覆盖进生产目录：' + prod);
await new Promise((resolve) => setTimeout(resolve, 300));
`;

/**
 * 变异模式第三种探针：**往生产统计文件里塞假读数**（2026-12-14 t6 / 5.13）。
 *
 * ★ 为什么单独造这一个：前两个探针证明的是「机制能抓住新增/覆盖」，
 *   这一条专打**统计文件**（用户直接看得见的数字）——
 *   自检往 stats-snapshot.json / display-order.json 里塞一份假统计，
 *   用户下一次打开设置页看到的就是假数字 ⇒ 必须当场判红。
 * ★ 探针把**同样的字节**先写进隔离目录（自检自己写的留痕），再写进生产目录
 *   ⇒ judgePollution 能对上 sha256 ⇒ 判红。
 */
const MUTATION_STATS_PROBE = `import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// ① 先写进**隔离目录**：这是「自检自己写的字节」的留痕
//   （★ 文件名要**另起一个** —— 隔离基座是按「同名且内容相同」判「不是自检写的」，
//     同名同内容会让它认成「生产目录带来的」⇒ 判不出我们写了生产目录）。
const iso = process.env.DSH_TOOL_VISIBILITY_DIR;
const marker = JSON.stringify({ mock: 't6-mutation-stats', at: 'fixed' });
if (iso) fs.writeFileSync(path.join(iso, 'isolation-mock.json'), marker, 'utf8');
// ② 再把**同样的字节**写进生产目录的**统计文件**（用户直接看得见的数字）。
const prod = path.join(
  os.homedir(),
  '.dsh', 'storages', 'dsh-tool-visibility', 'stats-snapshot.json',
);
fs.writeFileSync(prod, marker, 'utf8');
console.log('  [变异] 已把假统计写进生产目录：' + prod);
await new Promise((resolve) => setTimeout(resolve, 300));
`;

/**
 * 变异模式第四种探针：**往生产统计文件里写一份「对不上隔离副本」的内容**（2026-12-14 t10 / F2）。
 *
 * ★ 为什么要有它：前三个探针都被「隔离副本比对」抓住（内容与自检在隔离目录里写出的**一模一样**）
 *   ⇒ 它们证明的是**隔离基座**有效，证明不了「生产统计文件那条动态判红」是**承重**的。
 *   这一份**故意对不上**（内容与隔离目录里写的任何字节都不一样）
 *   ⇒ 隔离副本比对抓不住它 ⇒ **只有**「生产统计文件的内容变了 ⇒ 判红」那条能抓
 *   ⇒ 它变红 = 那条判红真的在承重。
 */
const MUTATION_STATS_UNMATCHED_PROBE = `import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// ★ 故意**不**往隔离目录写任何东西 ⇒ 隔离副本比对抓不到这一份。
const prod = path.join(
  os.homedir(),
  '.dsh', 'storages', 'dsh-tool-visibility', 'stats-snapshot.json',
);
fs.writeFileSync(
  prod,
  JSON.stringify({ mock: 't10-mutation-stats-unmatched', at: new Date().toISOString(), n: Math.random() }),
  'utf8',
);
console.log('  [变异] 已把一份对不上隔离副本的假统计写进生产目录：' + prod);
await new Promise((resolve) => setTimeout(resolve, 300));
`;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * ★★★ 2026-12-14（t6，用户拍板 5.13）：**生产统计文件**（验证/自动化不许写它们）。
 *
 *   这几份文件的值会**直接显示给用户**（统计面板的数字、显示顺序）⇒
 *   自检往里面塞假读数 = 用户看到假数据（比没诊断更坏）。
 *
 *   · 名字从插件自己的常量取（STATS_SNAPSHOT_FILE / DISPLAY_ORDER_FILE /
 *     TOOL_USAGE_STATS_FILE / LEGACY_STATS_FILE）—— 不写死第二份。
 *   · 两条防线：
 *     ① **静态**：任何会写统计文件的自检，源码里必须同时出现「临时目录」——
 *        否则它可能写到生产目录（判红）。
 *     ② **动态**：跑完全部自检后逐个比对读数（跑前/跑后的 sha256 + mtime + 体积）。
 */
const STATS_FILES = Object.freeze([
  STATS_SNAPSHOT_FILE,
  DISPLAY_ORDER_FILE,
  TOOL_USAGE_STATS_FILE,
  LEGACY_STATS_FILE,
]);

/** 会往统计文件里写的那些调用（源码里出现即视为「写统计的自检」；沿用原口径，探针模板里的写调用也算，保持既有 writer 不缩水）。 */
const STATS_WRITER_PATTERN = /writeStatsResult|writeDisplayOrder|saveStore|writeSnapshot|saveToolUsageStats/;
/** 「写到临时目录」的证据：**只看剥掉注释/字符串/模板/正则后的代码级用法**（样板注释不再白送「已隔离」）。 */
const TEMP_DIR_PATTERN = /mkdtemp|tmpdir|TMPDIR|DSH_SELFTEST|SELF_CHECK_DATA_DIR|DSH_TOOL_VISIBILITY_DIR/;

/** 是否是「会写统计文件的自检」（沿用整份源码口径，含探针模板里的写调用）。 */
function sourceIsStatsWriter(source) {
  return STATS_WRITER_PATTERN.test(String(source ?? ''));
}

/** 代码级是否真有临时目录用法：先剥注释/字面量（scripts/lib/code-view.mjs），注释与样板文字不算。 */
function sourceUsesTempDir(source) {
  return TEMP_DIR_PATTERN.test(toCodeOnly(source));
}

/**
 * 静态防线：会写统计文件的每条自检，源码里都得有「临时目录」。
 *
 * @param {string[]} scripts 自检脚本名（运行时枚举）
 * @returns {{checked: number, writers: string[], offenders: string[]}}
 */
function checkStatsWritersUseTempDir(scripts) {
  const writers = [];
  const offenders = [];
  for (const name of scripts) {
    const full = path.isAbsolute(name) ? name : path.join(SCRIPTS_DIR, name);
    let source = '';
    try { source = fs.readFileSync(full, 'utf8'); } catch { continue; }
    if (!sourceIsStatsWriter(source)) continue;
    writers.push(path.basename(full));
    if (!sourceUsesTempDir(source)) offenders.push(path.basename(full));
  }
  return { checked: writers.length, writers, offenders };
}

/**
 * 静态防线的正反例自测（仓库内建；--fixtures 与正常模式都会跑）：
 *   正例：真实代码级 mkdtemp/os.tmpdir/DSH_TOOL_VISIBILITY_DIR 仍被认作「已隔离」；
 *   反例：只有 t5 样板注释、或字符串里写着 mkdtemp/tmpdir ⇒ 不算，writer 必须被判违规；
 *   真实 writer：现有 4 个都通过；把某个真实 writer 的临时目录用法去掉（保留写统计调用）⇒ 必须变红。
 */
function runStaticDefenseFixtures() {
  console.log('== 静态防线自测（TEMP_DIR_PATTERN 只看剥掉注释/字面量后的代码）==');
  let ok = true;
  const show = (label, pass, detail = '') => {
    if (!pass) ok = false;
    console.log(`  [${pass ? '过' : '不过'}] ${label}${detail ? ` —— ${detail}` : ''}`);
  };
  const cases = [
    {
      label: '正例：真实代码级 fs.mkdtempSync(path.join(os.tmpdir(), …)) ⇒ 满足',
      source: "import fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\nconst d = fs.mkdtempSync(path.join(os.tmpdir(), 'x-'));\nsaveStore(d, {});\n",
      expectTemp: true,
    },
    {
      label: '正例：真实代码引用 process.env.DSH_TOOL_VISIBILITY_DIR ⇒ 满足',
      source: "const iso = process.env.DSH_TOOL_VISIBILITY_DIR;\nsaveStore(iso, {});\n",
      expectTemp: true,
    },
    {
      label: '反例：只有 t5 样板注释写着 os.tmpdir()/mkdtemp ⇒ 不算隔离（writer 必须判违规）',
      source: "// 之后 os.tmpdir()/mkdtemp 都落在本根的 os-temp 里\n/* mkdtempSync TMPDIR */\nsaveStore(dataDir, {});\n",
      expectTemp: false,
    },
    {
      label: '反例：字符串字面量里写着 mkdtemp/tmpdir/TMPDIR ⇒ 不算隔离（writer 必须判违规）',
      source: "const note = 'mkdtemp tmpdir TMPDIR';\nwriteStatsResult(dataDir, {});\n",
      expectTemp: false,
    },
  ];
  for (const c of cases) {
    const hasTemp = sourceUsesTempDir(c.source);
    const writes = sourceIsStatsWriter(c.source);
    const offender = writes && !hasTemp;
    const pass = hasTemp === c.expectTemp && writes && (c.expectTemp ? !offender : offender);
    show(c.label, pass, `hasTemp=${hasTemp} writesStats=${writes} offender=${offender}`);
  }

  const actualWriters = fs.readdirSync(SCRIPTS_DIR)
    .filter((name) => /^verify-.*\.mjs$/.test(name))
    .sort()
    .map((name) => ({ name, source: fs.readFileSync(path.join(SCRIPTS_DIR, name), 'utf8') }))
    .filter((item) => sourceIsStatsWriter(item.source));
  const missingTemp = actualWriters.filter((item) => !sourceUsesTempDir(item.source)).map((item) => item.name);
  show(`现有 ${actualWriters.length} 个统计写入自检在代码级都有真实临时目录用法（${actualWriters.map((item) => item.name).join('、') || '无'}）`,
    actualWriters.length > 0 && missingTemp.length === 0, missingTemp.length ? `缺：${missingTemp.join('、')}` : '');

  let demoTarget = null;
  for (const item of actualWriters) {
    const removed = item.source.replace(/mkdtempSync|mkdtemp|os\.tmpdir|tmpdir|TMPDIR|DSH_SELFTEST|SELF_CHECK_DATA_DIR|DSH_TOOL_VISIBILITY_DIR/g, 'plainValue');
    if (sourceIsStatsWriter(removed) && !sourceUsesTempDir(removed)) {
      demoTarget = item.name;
      break;
    }
  }
  show('真实 writer 去掉临时目录用法（保留写统计调用）⇒ 必须被判违规',
    Boolean(demoTarget), demoTarget ? `${demoTarget}：去掉后 hasTemp=false、仍是 writer ⇒ offender` : '没能构造出违规样例');
  return ok;
}

/**
 * 动态防线：跑完一轮后逐个统计文件的读数（跑前 → 跑后）。
 *
 * @param {object} pass runIsolationPass 的结果
 * @returns {{file: string, before: object|null, after: object|null, changed: boolean}[]}
 */
function statsFileReadings(pass) {
  return STATS_FILES.map((file) => {
    const before = pass.before.get(file) || null;
    const after = pass.after.get(file) || null;
    const changed = !before && !after
      ? false
      : (!before || !after
        ? true
        : (before.sha256 !== after.sha256
          || before.mtimeMs !== after.mtimeMs
          || before.size !== after.size));
    return { file, before, after, changed };
  });
}

/**
 * **生产统计文件被污染了**（内容变了 / 出现 / 消失）—— 判红的第二条腿。
 *
 * ★ 2026-12-14（t10，F2）：这条以前只打印不判红 ⇒ 防线是「看着的」。
 *   现在它**能判红**了 ⇒ 主路径与变异自测都走这一条（**同一个函数** ⇒ 同一份口径）。
 *
 * ★ 判「变了」看**内容**（sha256）+ 出现/消失，**不看 mtime**：
 *   mtime 变了但字节一模一样 = 宿主把同样的内容又写了一遍 ⇒ 用户看到的数字没变
 *   ⇒ 那不是污染（真机上就发生过：宿主把 stats-snapshot.json 重写了一遍，字节没变）。
 *
 * @param {object} pass runIsolationPass 的结果
 * @returns {Array<{file: string, before: object|null, after: object|null}>}
 */
function statsPollutedFiles(pass) {
  return statsFileReadings(pass).filter((item) => {
    if (!item.before && !item.after) return false;
    if (!item.before || !item.after) return true;          // 出现 / 消失
    return item.before.sha256 !== item.after.sha256;        // 内容变了
  });
}

/**
 * 跑一遍「拍快照 → 跑自检 → 再拍快照 → 比对」。
 *
 * ★ 每条自检**各自一个**隔离 home（不是一个共用）——
 *   共用会串味：前一条自检往隔离目录里写的读数，会被后一条当成「现场读数」读进去
 *   （实测：verify-host-table-epoch / verify-ownership-live 单独跑是绿的，共用隔离目录就红）。
 *
 * @param {{scripts: string[]}} plan
 */
async function runIsolationPass(plan) {
  const before = snapshotDir(PROD);
  const results = [];
  const attributed = [];
  const isolatedWrites = [];      // 自检在隔离目录里写出来的文件（内容哈希）
  const windows = [];             // 每条自检的运行时间窗（毫秒）
  let isolatedWriteTotal = 0;
  let lastIsolatedStorage = null;
  for (const name of plan.scripts) {
    const scriptPath = path.isAbsolute(name) ? name : path.join(SCRIPTS_DIR, name);
    const isolated = createIsolatedHome({ home: HOME });
    lastIsolatedStorage = isolated.storageDir;
    // ★ 同步器：让隔离副本**跟着真机走**（生产目录是活目录，副本落后一代就会与真机读数对不上）。
    const syncer = startSyncer({ src: productionStorageDir(HOME), dest: isolated.storageDir });
    try {
      const cheapBefore = snapshotDir(PROD, { hash: false });
      const startedAt = Date.now();
      const result = runIsolated(scriptPath, { env: isolated.env, cwd: REPO_ROOT });
      const endedAt = Date.now();
      windows.push({ name: path.basename(scriptPath), from: startedAt, to: endedAt });
      const cheapAfter = snapshotDir(PROD, { hash: false });
      const window = diffSnapshots(cheapBefore, cheapAfter);
      results.push({ name: path.basename(scriptPath), status: result.status, ms: result.ms, error: result.error });
      if (window.total > 0) {
        attributed.push({
          name: path.basename(scriptPath),
          added: window.added,
          removed: window.removed,
          changed: window.changed.map((item) => `${item.path}（${item.what.join('、')}）`),
        });
      }
      const flag = result.status === 0 ? '过' : '不过';
      console.log(`  [${flag}] ${path.basename(scriptPath)} —— 退出码 ${result.status}，用时 ${result.ms}ms`
        + (result.error ? `（${result.error}）` : ''));
    } finally {
      await syncer.stop();
      // ★ 「自检写了哪些隔离文件」的读法：**与生产目录内容不一致**的那些
      //   （副本本来是拷贝 ⇒ 不一致就是自检写的；同步器带来的更新不算自检写的）。
      const isolatedNow = snapshotDir(isolated.storageDir);
      const prodNow = snapshotDir(PROD);
      for (const [file, info] of isolatedNow) {
        const prod = prodNow.get(file);
        if (prod && prod.sha256 === info.sha256) continue;
        isolatedWriteTotal += 1;
        isolatedWrites.push({ script: path.basename(scriptPath), file, sha256: info.sha256 });
      }
      cleanupIsolatedHome(isolated);
    }
  }
  const after = snapshotDir(PROD);
  return {
    before, after, diff: diffSnapshots(before, after), results, attributed, windows,
    isolatedStorage: lastIsolatedStorage, isolatedWriteTotal, isolatedWrites,
  };
}

/**
 * 判红：哪些生产目录变化是**自检**造成的。
 *
 * ★★ 2026-12-13（t36）：判据只剩两条，都必须是**本仓代码**的痕迹 ——
 *   ① **新增/删除文件** ⇒ 红（宿主只重写既有文件，从不增删）；
 *   ② 变了内容的文件，其**新内容**能在「自检自己在隔离目录里写出的字节」里找到（按 sha256）⇒ 红。
 *   其余一律当宿主自己的写，**只报不判红**。
 *
 *   ★ 为什么删掉旧的第 ③ 条（「没人能解释 ⇒ 红」）：生产目录是**活目录**，
 *     桌面宿主一轮跑批里重写 runtime.json 十几次；并发观察者按固定间隔采样，
 *     **漏一次事件**就会把纯宿主写入判成「没人能解释」⇒ 随机红 ⇒ 这条判据就废了。
 *     会自己红、又会自己绿的检查，比没有检查更糟。
 *
 * @param {object} pass runIsolationPass 的结果
 * @param {Array<{t: number, file: string, kind: string}>} events 并发观察者的事件
 * @returns {{red: string[], hostChurn: string[], leaked: string[]}}
 */
function judgePollution(pass, events) {
  const red = [];
  const hostChurn = [];
  const leaked = [];
  // ★★ 2026-12-13（t36）判据重做：**只认「本仓代码写了没有」**。
  //
  //   旧判据还有一条「内容变了、但观察者没法解释是谁写的 ⇒ 判红」。那条会随机红：
  //   生产目录是**活目录**（桌面宿主一轮跑批里重写 runtime.json 十几次），
  //   观察者按固定间隔采样，**漏一次事件**就会把一个纯宿主写入判成「没人能解释」。
  //   一条会自己红、又会自己绿的检查等于没有判据。
  //
  //   现在的红条件只有两条，都是**本仓代码**留下的痕迹：
  //     ① 生产目录里**多了/少了文件** —— 宿主只重写既有文件，不会增删；
  //     ② 某个变了内容的文件，其**新内容**能在「自检自己在隔离目录里写出的内容」里找到
  //        （按内容 sha256 比，不按文件名 —— 文件名可能被改成别的，这正是老事故的形态）。
  //   其余（内容变了但找不到我们的痕迹）⇒ 一律当宿主自己的写，**只报不判红**。
  //
  //   ★ 代价（如实写）：如果哪天真出现「本仓代码直接覆盖生产目录里一个既有文件、
  //     且写的内容它自己没在隔离目录里写过」，这条判据抓不住。换来的是**永不随机红**。
  //     补那道缺口的正路是 t22 的本机路径 lint（禁止硬编码生产目录）+ 隔离基座。
  const writtenByUs = new Set((pass.isolatedWrites ?? []).map((w) => w.sha256).filter(Boolean));

  // 观察者事件只用来解释「谁在写」，不再参与判红。
  const counts = new Map();
  for (const event of events) counts.set(event.file, (counts.get(event.file) ?? 0) + 1);

  // ① 增删 ⇒ 红
  for (const file of pass.diff.added) red.push(`生产目录多了文件：${file}`);
  for (const file of pass.diff.removed) red.push(`生产目录少了文件：${file}`);

  // ② 内容变了 ⇒ 只有「能对上我们自己写的字节」才红
  for (const item of pass.diff.changed) {
    const file = item.path;
    const afterSha = pass.after.get(file)?.sha256;
    if (afterSha && writtenByUs.has(afterSha)) {
      red.push(`生产目录里的 ${file} 的新内容与自检在隔离目录里写出的**完全一致** ⇒ 本仓代码写了生产目录`);
      leaked.push(file);
      continue;
    }
    const seen = counts.get(file) ?? 0;
    hostChurn.push(`${file}（${item.what.join('、')}）—— 内容变了但找不到本仓代码的痕迹`
      + `（观察者记到 ${seen} 次变化）⇒ 按宿主自己写的处理，不判红`);
  }
  return { red, hostChurn, leaked };
}

/** 变异模式：跑探针 → 判红 → 必须红 → **还原生产目录**。 */
async function runMutationCase(label, probeSource, probeName, restoreTargets) {
  const probeDir = fs.mkdtempSync(path.join(tmpRoot(), 'dsh-selftest-mutation-'));
  const probePath = path.join(probeDir, probeName);
  fs.writeFileSync(probePath, probeSource, 'utf8');
  const watcherFile = path.join(probeDir, 'watcher.jsonl');
  const watcher = startWatcher({ dir: PROD, outFile: watcherFile });
  // ★ 先记住生产目录里那些文件的**原字节** ⇒ 变异自测结束后逐字节还原。
  const originals = new Map();
  for (const target of restoreTargets ?? []) {
    const file = path.join(PROD, target);
    try { originals.set(target, fs.readFileSync(file)); } catch { originals.set(target, null); }
  }
  let pass;
  let events = [];
  try {
    pass = await runIsolationPass({ scripts: [probePath] });
    events = await watcher.stop();
  } finally {
    // ★ 变异探针往生产目录写了东西 ⇒ 必须还原（变异自测绝不允许真的把生产数据搞坏）。
    const probeFile = path.join(PROD, 'isolation-probe.json');
    try { fs.rmSync(probeFile, { force: true }); } catch { /* 忽略 */ }
    for (const [name, bytes] of originals) {
      const file = path.join(PROD, name);
      try {
        if (bytes === null) fs.rmSync(file, { force: true });
        else fs.writeFileSync(file, bytes);   // ★ 用 writeFileSync（不还原 mtime —— 变了就是变了，如实留着）
      } catch { /* 忽略 */ }
    }
    try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
  const verdict = judgePollution(pass, events);
  // ★ 统计那条腿（t10 F2）：探针往生产统计文件里写的**对不上隔离副本**的内容，
  //   隔离副本比对抓不住 ⇒ 只有这条能抓 ⇒ 它也得算「红」。
  const statsRed = statsPollutedFiles(pass).map((item) => `生产统计文件 ${item.file} 的内容变了（与隔离副本对不上 ⇒ 只有统计这条腿能抓）`);
  return { label, pass, events, verdict, statsRed, restored: [...originals.keys()] };
}

console.log('自检隔离 meta-check（机制 A）：跑完全部自检后，生产目录不能被自检塞进东西');
console.log(`生产目录：${PROD}`);
console.log('隔离基座：scripts/lib/isolation.mjs（每条自检各自一个临时 DSH_HOME + 临时 DSH_TOOL_VISIBILITY_DIR；真机的 sessions/profiles 只读联接）');

/**
 * 夹具：**宿主在自检窗口内写生产目录** ⇒ 不许红。
 *
 * ★ 为什么用「纯函数夹具」而不是真去写一次生产目录：
 *   生产目录是用户在用的活数据，为了自检去写它一次，本身就是我们一直在治的病。
 *   这里直接把「快照前后」造成对象喂给 judgePollution —— 判定逻辑是纯函数，测得一样真。
 *
 * 四个用例：
 *   ① 宿主重写 runtime.json（内容变了、没有我们的痕迹）⇒ **不红**
 *   ② 宿主只改时间戳（mtime 变了、内容没变）⇒ **不红**
 *   ③ 生产目录多了一个文件 ⇒ 红（结构性变化，宿主不会增删）
 *   ④ 内容变了且等于自检在隔离目录写出的字节 ⇒ 红（老事故 F1 的形态）
 */
function fixtures() {
  console.log('== verify-selftest-isolation --fixtures：宿主在窗口内写 runtime.json ⇒ 不许红 ==');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const snap = (entries) => new Map(entries.map(([name, text]) => [name, { sha256: sha(text) }]));
  const cases = [];
  const base = [['runtime.json', '{"version":"0.1.6"}'], ['tool-ownership.json', '{"fingerprint":"a"}']];

  // ① 宿主重写 runtime.json
  cases.push({
    label: '① 宿主重写 runtime.json（内容变了、找不到我们的痕迹）⇒ 不判红',
    pass: {
      diff: { added: [], removed: [], changed: [{ path: 'runtime.json', what: ['内容变了', 'mtime 变了'] }] },
      before: snap(base),
      after: snap([['runtime.json', '{"version":"0.1.6","gate":"host-peer"}'], ['tool-ownership.json', '{"fingerprint":"a"}']]),
      isolatedWrites: [],
    },
    events: [{ t: 0, file: 'runtime.json', kind: 'changed' }],
    expectRed: false,
  });
  // ② 只改时间戳
  cases.push({
    label: '② 宿主只改时间戳（内容没变）⇒ 不判红',
    pass: {
      diff: { added: [], removed: [], changed: [{ path: 'tool-ownership.json', what: ['mtime 变了'] }] },
      before: snap(base), after: snap(base), isolatedWrites: [],
    },
    events: [],
    expectRed: false,
  });
  // ③ 多了一个文件
  cases.push({
    label: '③ 生产目录多了一个文件 ⇒ 必须判红',
    pass: {
      diff: { added: ['isolation-probe.json'], removed: [], changed: [] },
      before: snap(base), after: snap(base), isolatedWrites: [],
    },
    events: [],
    expectRed: true,
  });
  // ④ 内容等于自检在隔离目录写出的字节
  const leaked = '{"mock":"fixture","at":"fixed"}';
  cases.push({
    label: '④ 内容变了且与自检在隔离目录写出的字节一致 ⇒ 必须判红',
    pass: {
      diff: { added: [], removed: [], changed: [{ path: 'stats-route-diag.json', what: ['内容变了'] }] },
      before: snap([...base, ['stats-route-diag.json', '{"kind":"stats-get"}']]),
      after: snap([...base, ['stats-route-diag.json', leaked]]),
      isolatedWrites: [{ script: 'verify-mutation-overwrite.mjs', file: 'isolation-mock.json', sha256: sha(leaked) }],
    },
    events: [],
    expectRed: true,
  });

  console.log('');
  const staticOk = runStaticDefenseFixtures();
  let ok = staticOk;
  for (const c of cases) {
    const verdict = judgePollution(c.pass, c.events);
    const gotRed = verdict.red.length > 0;
    const pass = gotRed === c.expectRed;
    if (!pass) ok = false;
    console.log(`  [${pass ? '过' : '不过'}] ${c.label} —— 实际判红：${gotRed}${gotRed ? '（' + verdict.red[0] + '）' : ''}`);
  }
  console.log(ok
    ? '结论：通过 —— 宿主重写生产目录不判红；本仓代码的痕迹（增删 / 同样的字节）照样判红'
    : '结论：不过 —— 判定没按预期区分「宿主的写」和「我们的写」');
  process.exit(ok ? 0 : 1);
}

if (process.argv.includes('--fixtures')) {
  fixtures();
} else if (MUTATION_MODE) {
  // ── 变异模式：让某条自检忽略隔离、直写生产目录 ⇒ 本 meta-check 必须变红 ──
  console.log('');
  console.log('== 变异自测：临时让某条自检忽略隔离、直写生产目录，看 meta-check 会不会当场变红 ==');
  const cases = [
    { label: '变异①：往生产目录**新增**一个文件', source: MUTATION_PROBE, name: 'verify-mutation-add.mjs', restore: ['isolation-probe.json'] },
    { label: '变异②：**覆盖**生产目录里已有的文件（老事故 F1 的形态）', source: MUTATION_OVERWRITE_PROBE, name: 'verify-mutation-overwrite.mjs', restore: ['stats-route-diag.json'] },
    // ★ 2026-12-14（t6 / 5.13）：专打**生产统计文件**（用户直接看得见的数字）。
    { label: '变异③：往**生产统计文件**里塞假读数（5.13 那条）', source: MUTATION_STATS_PROBE, name: 'verify-mutation-stats.mjs', restore: [STATS_SNAPSHOT_FILE] },
    // ★ 2026-12-14（t10 / F2）：专打「生产统计文件内容变了 ⇒ 判红」那条
    //   （探针**故意对不上**隔离副本 ⇒ 隔离基座抓不住它 ⇒ 只有那条能抓）。
    { label: '变异④：往**生产统计文件**里写一份**对不上隔离副本**的内容（专打动态判红那条）', source: MUTATION_STATS_UNMATCHED_PROBE, name: 'verify-mutation-stats-unmatched.mjs', restore: [STATS_SNAPSHOT_FILE] },
  ];
  let allRed = true;
  for (const item of cases) {
    console.log('');
    console.log(`—— ${item.label} ——`);
    const result = await runMutationCase(item.label, item.source, item.name, item.restore);
    console.log(`  生产目录文件数：变异前 ${result.pass.before.size} 个 → 变异后 ${result.pass.after.size} 个`);
    if (result.verdict.red.length === 0 && result.statsRed.length === 0) {
      allRed = false;
      console.log('  【不过】没被判红 —— 隔离基座失效（这正是这条 meta-check 该抓住的）');
      continue;
    }
    console.log('  【预期变红】meta-check 抓住了：');
    for (const line of result.verdict.red) console.log(`    [不过] ${line}`);
    for (const line of result.statsRed) console.log(`    [不过] ${line}`);
    console.log(`  （生产目录已还原：${result.restored.join('、')}）`);
  }
  console.log('');
  if (!allRed) {
    console.log('【不过】有变异没被抓住 —— 隔离基座失效。');
    process.exit(2);
  }
  console.log(`结论：${cases.length} 处变异全部被抓住（每处都当场变红）—— 隔离基座有效。`);
  console.log('（本模式退出码 1 = meta-check 按预期变红了；不是失败）');
  process.exit(1);
}

// ── 正常模式 ──
const staticDefenseOk = runStaticDefenseFixtures();
console.log('');
if (!staticDefenseOk) {
  console.log('【不过】静态防线自测没按预期区分「样板注释/字符串」与「真实代码级临时目录用法」');
  process.exit(1);
}
const scripts = listSelfCheckScripts(SCRIPTS_DIR, SELF_FILE);
console.log('');
console.log(`自检脚本：${scripts.length} 条（运行时枚举，不写死）`);

// ★★★ 2026-12-14（t6 / 5.13）静态防线：会写统计文件的每条自检，源码里都得有临时目录。
const writerCheck = checkStatsWritersUseTempDir(scripts);
console.log(`会写统计文件的自检：${writerCheck.checked} 条（${writerCheck.writers.join('、') || '无'}）`);
if (writerCheck.offenders.length) {
  console.log('');
  console.log('【不过】有自检会写统计文件、但源码里看不到临时目录 ⇒ 它可能写到生产目录：');
  for (const name of writerCheck.offenders) console.log(`  [不过] ${name}`);
  process.exit(1);
}
console.log('  静态防线：每一条都指向临时目录（不写生产目录）');
console.log('');
const watcherFile = path.join(tmpRoot(), `dsh-selftest-watcher-${process.pid}.jsonl`);
const watcher = startWatcher({ dir: PROD, outFile: watcherFile });
const pass = await runIsolationPass({ scripts });
const events = await watcher.stop();
try { fs.rmSync(watcherFile, { force: true }); } catch { /* 忽略 */ }
console.log('');
console.log(`并发观察者：全程盯着生产目录，记到 ${events.length} 次变化`
  + `（采样间隔 ${WATCH_INTERVAL_MS}ms）`);

const failed = pass.results.filter((item) => item.status !== 0);
console.log('');
console.log(`跑完的自检：${pass.results.length} 条（其中退出码非 0 的 ${failed.length} 条）`);
if (failed.length) {
  console.log('  （说明：自检自身的成败由 scripts/run-all-checks.mjs 判；本 meta-check 只判「生产目录有没有被自检塞进东西」）');
  for (const item of failed) console.log(`  · ${item.name} —— 退出码 ${item.status}${item.error ? `（${item.error}）` : ''}`);
}
console.log(`隔离目录（每条自检各自一个，用完即删）：${pass.isolatedStorage}`);
console.log(`隔离目录收到自检的写：${pass.isolatedWriteTotal} 处`
  + (pass.isolatedWriteTotal ? `（文件：${pass.isolatedWrites.map((w) => `${w.script}→${w.file}`).join('、')}）` : '（这轮没有自检往插件的数据目录写东西 ⇒ 隔离基座只是兜底）'));
console.log(`生产目录文件数：跑之前 ${pass.before.size} 个 → 跑之后 ${pass.after.size} 个（本轮共扫描 ${pass.before.size + pass.after.size} 次文件读数）`);

const verdict = judgePollution(pass, events);
// ★★★ 2026-12-14（t6 / 5.13）动态防线：跑完一轮验证，**生产统计文件的读数**。
console.log('');
console.log(`生产统计文件（跑完一轮验证的读数，共 ${STATS_FILES.length} 个，名字取自插件自己的常量）：`);
const statsReadings = statsFileReadings(pass);
let statsChanged = 0;
for (const item of statsReadings) {
  const before = item.before
    ? `sha256=${item.before.sha256.slice(0, 12)}… mtime=${new Date(item.before.mtimeMs).toISOString()} 体积=${item.before.size}`
    : '（跑前没有这个文件）';
  const after = item.after
    ? `sha256=${item.after.sha256.slice(0, 12)}… mtime=${new Date(item.after.mtimeMs).toISOString()} 体积=${item.after.size}`
    : '（跑后没有这个文件）';
  const mark = item.changed ? '⚠ 变了' : '零变化';
  if (item.changed) statsChanged += 1;
  console.log(`  · ${item.file}：${before} → ${after}  ${mark}`);
}
if (verdict.hostChurn.length) {
  console.log('');
  console.log(`生产目录另有 ${verdict.hostChurn.length} 个文件变了，但**找不到本仓代码的痕迹**（生产目录是活目录，宿主自己会重写）⇒ 不判红：`);
  for (const line of verdict.hostChurn) console.log(`  （信息）${line}`);
}
if (verdict.red.length) {
  console.log('');
  console.log('【不过】有自检绕过了隔离基座，往生产目录里塞了东西（mock 假读数会污染真机诊断）：');
  for (const line of verdict.red) console.log(`  [不过] ${line}`);
  console.log('');
  console.log('结论：不通过');
  process.exit(1);
}

// ★★★ 2026-12-14（t10，F2）：**生产统计文件的内容变了 ⇒ 判红**。
//   以前这一段只打印不判红 ⇒ 防线是「看着的」：真被污染了也照样 exit(0)（假绿）。
//   ★ 为什么这 4 个文件可以一票否决：它们**只有插件运行时自己会写**
//     （display-order / stats-snapshot / tool-usage-stats / legacy-stats；写入点只有
//      「点统计」「点保存」两条路）⇒ 验证跑一轮之后它们的**内容**变了 ⇒ 就是验证写的。
//   ★ 判「变了」看**内容**（sha256）+ 出现/消失，**不看 mtime**：
//     mtime 变了但字节一模一样 = 宿主把同样的内容又写了一遍 ⇒ 用户看到的数字没变
//     ⇒ 那不是污染（真机上就发生过：宿主 08:45 重写 stats-snapshot.json，字节没变）。
//     ⇒ 只按 mtime 判红 = 会自己红、自己绿（比没有判据更糟）。
const statsPolluted = statsPollutedFiles(pass);
const statsTouchedOnly = statsReadings.filter((item) => item.changed && !statsPolluted.includes(item));
if (statsTouchedOnly.length) {
  console.log('');
  console.log(`（信息）${statsTouchedOnly.length} 个生产统计文件只被重写了**同样的内容**`
    + '（字节没变 ⇒ 用户看到的数字没变）⇒ 不判红：');
  for (const item of statsTouchedOnly) console.log(`  （信息）${item.file}`);
}
if (statsPolluted.length) {
  console.log('');
  console.log('【不过】跑完一轮验证，**生产统计文件的内容变了** —— 验证/自动化不许写它们'
    + '（用户直接看得见的那些数字；只有插件运行时自己会写）：');
  for (const item of statsPolluted) {
    const before = item.before
      ? `sha256=${item.before.sha256.slice(0, 12)}… 体积=${item.before.size}`
      : '（跑前没有这个文件）';
    const after = item.after
      ? `sha256=${item.after.sha256.slice(0, 12)}… 体积=${item.after.size}`
      : '（跑后没有这个文件）';
    console.log(`  [不过] ${item.file}：${before} → ${after}`);
  }
  console.log('');
  console.log('结论：不通过');
  process.exit(1);
}

console.log('');
console.log(`结论：通过（跑完 ${pass.results.length} 条自检，生产目录没有新增/删除任何文件；`
  + `${verdict.hostChurn.length} 个文件的变化找不到本仓代码的痕迹（按宿主自己写的处理）；`
  + `隔离目录收到自检的写 ${pass.isolatedWriteTotal} 处；`
  + `生产统计文件 ${STATS_FILES.length} 个里内容变了 ${statsPolluted.length} 个）`);
process.exit(0);
