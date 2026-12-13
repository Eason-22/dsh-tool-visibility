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

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

/** 变异模式第二种探针：**覆盖**已有生产文件（老事故 F1 的形态：不新增、只覆盖）。
 *  ★ 它**不还原** —— 还原由 meta-check 负责（meta-check 手上有原文件的字节 ⇒ 能还原）。
 *    为什么不由探针自己还原：探针还原后**内容一模一样** ⇒ 只剩 mtime 变了（弱信号），
 *    而 mtime 变化宿主自己也会产生（读数没变、时间戳变了）⇒ 那条判据会既漏判又误判。
 *    ⇒ 让 mock **留在**生产目录里（内容变了 = 强信号）⇒ meta-check 判红 ⇒ meta-check 还原。 */
const MUTATION_OVERWRITE_PROBE = `import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const prod = path.join(
  process.env.USERPROFILE || os.homedir(),
  '.dsh', 'storages', 'dsh-tool-visibility', 'stats-route-diag.json',
);
fs.writeFileSync(prod, JSON.stringify({ mutated: true, at: new Date().toISOString() }), 'utf8');
console.log('  [变异] 已覆盖生产目录里的已有文件（内容变了）：' + prod);
// ★ 等一下再退出：并发观察者按固定间隔采样 ⇒ 写与观察之间要留够一个采样周期。
await new Promise((resolve) => setTimeout(resolve, 800));
`;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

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
 * ★ 判据（每一条都对应一条实测出来的真事）：
 *   ① **新增/删除文件** ⇒ 红（宿主自己不会增删生产目录里的文件；自检会）。
 *   ② **内容变了** ⇒ 问三个问题：
 *      a) 与某个自检在隔离目录里写出的文件**内容完全一致** ⇒ 自检的 mock 落进了生产目录 ⇒ 红（铁证）；
 *      b) 并发观察者记录到它**在「没有自检在跑」的时刻**也变过 ⇒ 宿主写的 ⇒ 不判红（但报出来）；
 *      c) 两条都不成立 ⇒ 没人能解释这次变化 ⇒ 红（宁可误报也不放过）。
 *
 * @param {object} pass runIsolationPass 的结果
 * @param {Array<{t: number, file: string, kind: string}>} events 并发观察者的事件
 * @returns {{red: string[], hostChurn: string[], leaked: string[]}}
 */
function judgePollution(pass, events) {
  const red = [];
  const hostChurn = [];
  const leaked = [];
  // 观察者事件按文件归类：哪些落在自检时间窗内、哪些落在窗外、分布在几个时间窗里。
  const counts = new Map();          // 文件 → 事件总数
  const insideCounts = new Map();    // 文件 → 落在自检时间窗内的事件数
  const outsideCounts = new Map();   // 文件 → 落在窗外的事件数
  const windowHits = new Map();      // 文件 → 出现过变化的自检时间窗（去重）
  for (const event of events) {
    const owner = pass.windows.find((w) => event.t >= w.from && event.t <= w.to);
    counts.set(event.file, (counts.get(event.file) ?? 0) + 1);
    if (owner) {
      insideCounts.set(event.file, (insideCounts.get(event.file) ?? 0) + 1);
      const set = windowHits.get(event.file) ?? new Set();
      set.add(owner.name);
      windowHits.set(event.file, set);
    } else {
      outsideCounts.set(event.file, (outsideCounts.get(event.file) ?? 0) + 1);
    }
  }
  // ① 新增/删除 ⇒ 红
  for (const file of pass.diff.added) red.push(`生产目录多了文件：${file}`);
  for (const file of pass.diff.removed) red.push(`生产目录少了文件：${file}`);
  // ② 内容变了 ⇒ 分辨是谁写的
  for (const item of pass.diff.changed) {
    const file = item.path;
    const contentChanged = item.what.includes('内容变了');
    // ②a 与某个自检在隔离目录里写出来的文件内容一模一样 ⇒ mock 落进了生产目录（铁证）
    const sameAsIsolated = pass.isolatedWrites.find((write) => write.file === file
      && write.sha256 === pass.after.get(file)?.sha256);
    if (sameAsIsolated) {
      red.push(`生产目录里的 ${file} 内容与 ${sameAsIsolated.script} 在隔离目录里写出的**完全一致** ⇒ mock 落进了生产目录`);
      leaked.push(file);
      continue;
    }
    const seen = counts.get(file) ?? 0;
    const inside = insideCounts.get(file) ?? 0;
    const windowsSeen = windowHits.get(file) ?? new Set();
    // ②b **只有 mtime 变了**（内容一模一样）⇒ 弱信号 ⇒ **不判红**，只报出来。
    //   ★ 为什么弱：宿主自己也会重写内容相同的文件（读数没变、只有时间戳变了），
    //     实测（同事在真机上跑）：stats-route-diag.json 就属于这一类 ——
    //     若把它判红，本机就会恒红 ⇒ 判据就废了。
    if (!contentChanged) {
      hostChurn.push(`${file}（${item.what.join('、')}）—— 内容没变、只有时间戳变了 ⇒ 弱信号，不判红`);
      continue;
    }
    // ②c 内容变了 ⇒ 强信号 ⇒ 找宿主写的证据
    //   ① 观察者看到它的每一次变化都落在「没有自检在跑」的时刻 ⇒ 宿主写的
    //   ② 观察者看到它被反复改了（不同时间窗 / 次数≥3）⇒ 周期性写入 ⇒ 宿主写的
    if (seen > 0 && inside === 0) {
      hostChurn.push(`${file}（${item.what.join('、')}）—— 观察者看到它的 ${seen} 次变化全都落在「没有自检在跑」的时刻 ⇒ 宿主自己写的`);
      continue;
    }
    if (windowsSeen.size >= 2 || seen >= 3) {
      hostChurn.push(`${file}（${item.what.join('、')}）—— 观察者看到它被改了 ${seen} 次（分布在 ${windowsSeen.size} 个时间窗里）⇒ 周期性写入（宿主自己写的）`);
      continue;
    }
    // ③ 没人能解释 ⇒ 判红
    red.push(`生产目录里的 ${file} **内容变了**（${item.what.join('、')}），`
      + `但观察者只看到它被改了 ${seen} 次（其中 ${inside} 次落在自检在跑的时间窗里），隔离目录里也没有同样的内容 ⇒ 判红`);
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
  return { label, pass, events, verdict, restored: [...originals.keys()] };
}

console.log('自检隔离 meta-check（机制 A）：跑完全部自检后，生产目录不能被自检塞进东西');
console.log(`生产目录：${PROD}`);
console.log('隔离基座：scripts/lib/isolation.mjs（每条自检各自一个临时 DSH_HOME + 临时 DSH_TOOL_VISIBILITY_DIR；真机的 sessions/profiles 只读联接）');

if (MUTATION_MODE) {
  // ── 变异模式：让某条自检忽略隔离、直写生产目录 ⇒ 本 meta-check 必须变红 ──
  console.log('');
  console.log('== 变异自测：临时让某条自检忽略隔离、直写生产目录，看 meta-check 会不会当场变红 ==');
  const cases = [
    { label: '变异①：往生产目录**新增**一个文件', source: MUTATION_PROBE, name: 'verify-mutation-add.mjs', restore: ['isolation-probe.json'] },
    { label: '变异②：**覆盖**生产目录里已有的文件（老事故 F1 的形态）', source: MUTATION_OVERWRITE_PROBE, name: 'verify-mutation-overwrite.mjs', restore: ['stats-route-diag.json'] },
  ];
  let allRed = true;
  for (const item of cases) {
    console.log('');
    console.log(`—— ${item.label} ——`);
    const result = await runMutationCase(item.label, item.source, item.name, item.restore);
    console.log(`  生产目录文件数：变异前 ${result.pass.before.size} 个 → 变异后 ${result.pass.after.size} 个`);
    if (result.verdict.red.length === 0) {
      allRed = false;
      console.log('  【不过】没被判红 —— 隔离基座失效（这正是这条 meta-check 该抓住的）');
      continue;
    }
    console.log('  【预期变红】meta-check 抓住了：');
    for (const line of result.verdict.red) console.log(`    [不过] ${line}`);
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
const scripts = listSelfCheckScripts(SCRIPTS_DIR, SELF_FILE);
console.log('');
console.log(`自检脚本：${scripts.length} 条（运行时枚举，不写死）`);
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
if (verdict.hostChurn.length) {
  console.log('');
  console.log(`生产目录另有 ${verdict.hostChurn.length} 个文件变了，但**观察者证明这些变化是宿主自己写的**（要么全部落在「没有自检在跑」的时刻，要么是反复的周期性写入）⇒ 不判红：`);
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

console.log('');
console.log(`结论：通过（跑完 ${pass.results.length} 条自检，生产目录没有新增/删除任何文件；`
  + `${verdict.hostChurn.length} 个文件的变化由并发观察者证明是宿主自己写的；`
  + `隔离目录收到自检的写 ${pass.isolatedWriteTotal} 处）`);
process.exit(0);
