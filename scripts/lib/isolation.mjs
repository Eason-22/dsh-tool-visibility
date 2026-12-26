/**
 * scripts/lib/isolation.mjs —— 自检隔离基座（机制 A）
 *
 * ★ 这条基座解决的是**事故类别**，不是某个洞：
 *   自检脚本在真机上跑，把 mock 假读数写进**生产目录**
 *   （<DSH_HOME>/storages/dsh-tool-visibility）⇒ 真机排查时看到的是假数据（比没诊断更坏）。
 *   修法不是「每个脚本自己记得传 dataDir」（那是逐个打补丁，洞还会再来），
 *   而是**统一基座**：所有自检都在一个**隔离的 DSH_HOME** 里跑 ——
 *   生产目录只读；写只落在隔离目录里。
 *   scripts/verify-selftest-isolation.mjs 用「跑完全部自检后生产目录逐文件哈希不变」
 *   把这条基座钉死（机制自己有判据，不是靠自觉）。
 *
 * ★ 隔离 home 的构造（每一条都有理由）：
 *   · storages/dsh-tool-visibility —— **真目录**（不是联接！）⇒ 自检的写落在副本里；
 *   · sessions / profiles / plugins —— **联接**到真机（这几个只被读）⇒
 *     live 类自检（verify-live-narrow 等）仍能读到真机读数；
 *   · 生产存储目录的内容**复制**一份进隔离目录 ⇒ live 类自检读得到读数，但改不动原件。
 *
 * ★★ 安全铁律：**联接必须先 unlink，再删临时目录**。
 *   实测（Windows）：`fs.rmSync(dir, { recursive: true })` 会**跟着联接删掉目标里的内容**
 *   —— 真机上的 sessions/profiles 会被删光！⇒ 清理时逐个 unlink 联接（只删链接本身），
 *   再删剩下的临时目录。unlink 之后本文件还提供一层兜底扫描：
 *   删之前把临时目录里**所有**联接找出来先 unlink 掉（防脚本自己造了联接）。
 *
 * @module dsh-tool-visibility/scripts/lib/isolation
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 本插件在 DSH_HOME 下的存储目录（相对路径）。 */
export const PLUGIN_STORAGE_REL = path.join('storages', 'dsh-tool-visibility');

// 共享沙箱的**本仓 vendored 副本**（规范源 support/dsh-test-sandbox，勿手改）：
// 路径判断（isSandboxRoot/SCRATCH_ROOT）只认这一份，不另写第二套。
// 变异自测会把本文件拷进临时仓库：实仓副本不在场时，用入口用 pathToFileURL 传下来的本仓副本地址。
const __sandboxCopyPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'test', 'support', 'dsh-test-sandbox', 'index.mjs',
);
let __sandboxModuleUrl = fs.existsSync(__sandboxCopyPath) ? pathToFileURL(__sandboxCopyPath).href : '';
if (!__sandboxModuleUrl) __sandboxModuleUrl = (process.env.DSH_TEST_SANDBOX_VENDOR_URL || '').trim();
if (!__sandboxModuleUrl) {
  throw new Error('scripts/lib/isolation.mjs 找不到本仓 vendored dsh-test-sandbox 副本（test/support/dsh-test-sandbox/index.mjs）；用规范源 vendor.mjs sync 同步');
}
const { SCRATCH_ROOT: SANDBOX_SCRATCH_ROOT, isSandboxRoot } = await import(__sandboxModuleUrl);

/**
 * 临时根目录（**不写死任何绝对路径**）。
 *
 * ★ 唯一口径：必须是本轮 dsh-test-sandbox 运行根（DSH_SANDBOX_ROOT）内的 os-temp/。
 *   缺失或不在 `~/.dsh-scratch/(test-runs|work)/<合法 id>/<合法 id>` 形状 ⇒ 显式抛错。
 *   **绝不**回退 os.tmpdir() / TEMP / TMP / 家目录 .tmp —— 非沙箱调用者直接用它也不能再写共享 Temp。
 *   路径判断复用共享沙箱导出的 isSandboxRoot（不另写一套）；本函数纯校验，不创建任何目录。
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function tmpRoot(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const raw = typeof source.DSH_SANDBOX_ROOT === 'string' ? source.DSH_SANDBOX_ROOT.trim() : '';
  if (!raw) {
    const error = new Error('[isolation] tmpRoot 必须在 dsh-test-sandbox 运行根内调用：缺少 DSH_SANDBOX_ROOT（入口先调用共享 createSandbox()）；绝不回退系统共享 Temp');
    error.code = 'ERR_TMP_ROOT_NO_SANDBOX';
    throw error;
  }
  const sandboxRoot = path.resolve(raw);
  if (!path.isAbsolute(raw) || !isSandboxRoot(sandboxRoot)) {
    const error = new Error(`[isolation] tmpRoot 拒绝 DSH_SANDBOX_ROOT=${JSON.stringify(raw)}：不是 ${SANDBOX_SCRATCH_ROOT} 下合法的 test-runs/<owner>/<runId> 或 work/<task>/<runId> 运行根；绝不回退系统共享 Temp`);
    error.code = 'ERR_TMP_ROOT_BAD_SANDBOX';
    throw error;
  }
  return path.join(sandboxRoot, 'os-temp');
}

/** 真机的 DSH_HOME（与生产代码同一口径：env 优先，否则 ~/.dsh）。 */
export function realDshHome(env = process.env) {
  return env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
}

/** 生产目录（真机那份，自检**只许读**）。 */
export function productionStorageDir(home = realDshHome()) {
  return path.join(home, PLUGIN_STORAGE_REL);
}

/**
 * 拍一份目录快照：相对路径（POSIX 分隔）→ { sha256, mtimeMs, size }。
 *
 * ★ 为什么既有哈希又有 mtime：内容一样但 mtime 变了也算**变化**
 *   （自检把生产文件重写了一遍、内容碰巧相同 —— 照样是事故）。
 *
 * ★ hash=false 时只记 mtime + 体积（**便宜**）：用来逐条自检**归因**
 *   （哪条自检动了生产目录）—— 生产目录是**活目录**（宿主自己一直在写），
 *   归因要的是「谁动的」，不是「内容变没变」。
 *
 * @param {string} dir
 * @param {{hash?: boolean}} [options]
 * @returns {Map<string, {sha256: string, mtimeMs: number, size: number}>}
 */
export function snapshotDir(dir, options = {}) {
  const hash = options.hash !== false;
  const out = new Map();
  const walk = (current, depth) => {
    if (depth > 8) return;
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      let stat = null;
      try { stat = fs.lstatSync(full); } catch { continue; }
      if (stat.isSymbolicLink()) continue;              // 联接不看内容（也不许被当文件比对）
      if (stat.isDirectory()) { walk(full, depth + 1); continue; }
      if (!stat.isFile()) continue;
      let sha256 = '';
      if (hash) {
        try {
          sha256 = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        } catch { sha256 = `unreadable:${stat.size}`; }
      }
      out.set(path.relative(dir, full).split(path.sep).join('/'), {
        sha256,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
    }
  };
  walk(dir, 0);
  return out;
}

/**
 * 比两份快照，列出变化（新增 / 删除 / 改动）。
 *
 * @param {Map<string, object>} before
 * @param {Map<string, object>} after
 * @returns {{added: string[], removed: string[], changed: Array<{path: string, what: string[]}>, total: number}}
 */
export function diffSnapshots(before, after) {
  const added = [];
  const removed = [];
  const changed = [];
  for (const [file, info] of after) {
    if (!before.has(file)) { added.push(file); continue; }
    const prev = before.get(file);
    const what = [];
    if (prev.sha256 !== info.sha256) what.push('内容变了');
    if (prev.mtimeMs !== info.mtimeMs) what.push('mtime 变了');
    if (prev.size !== info.size) what.push(`体积变了(${prev.size}→${info.size})`);
    if (what.length) changed.push({ path: file, what });
  }
  for (const file of before.keys()) if (!after.has(file)) removed.push(file);
  return { added, removed, changed, total: added.length + removed.length + changed.length };
}

/**
 * 递归复制一个目录（文件 → 文件）。联接**不复制**（也不跟随）。
 *
 * @param {string} src
 * @param {string} dest
 * @returns {number} 复制的文件数
 */
export function copyTree(src, dest) {
  let copied = 0;
  const walk = (from, to, depth) => {
    if (depth > 8) return;
    let entries = [];
    try { entries = fs.readdirSync(from, { withFileTypes: true }); } catch { return; }
    try { fs.mkdirSync(to, { recursive: true }); } catch { return; }
    for (const entry of entries) {
      const source = path.join(from, entry.name);
      const target = path.join(to, entry.name);
      let stat = null;
      try { stat = fs.lstatSync(source); } catch { continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) { walk(source, target, depth + 1); continue; }
      if (!stat.isFile()) continue;
      try {
        fs.copyFileSync(source, target);
        copied += 1;
      } catch { /* 读不到就跳过（隔离目录少一个文件不影响隔离本身） */ }
    }
  };
  walk(src, dest, 0);
  return copied;
}

/**
 * 造一个**隔离的 DSH_HOME**。
 *
 * @param {{home?: string, label?: string, copyProduction?: boolean}} [options]
 * @returns {{root: string, storageDir: string, links: string[], copiedFiles: number,
 *            env: NodeJS.ProcessEnv, cleanup: () => void}}
 */
export function createIsolatedHome(options = {}) {
  const home = options.home ?? realDshHome();
  const label = options.label ?? 'dsh-selftest-iso';
  const copyProduction = options.copyProduction !== false;
  // ★ tmpRoot() 强制要求有效 DSH_SANDBOX_ROOT：缺失/非法直接抛错，不退回系统 Temp。
  const tmp = tmpRoot();
  try { fs.mkdirSync(tmp, { recursive: true }); } catch { /* 建不了就让 mkdtemp 报真错 */ }
  const root = fs.mkdtempSync(path.join(tmp, `${label}-`));
  const storageDir = path.join(root, PLUGIN_STORAGE_REL);
  fs.mkdirSync(storageDir, { recursive: true });

  // ① 真机只读的那几块。
  const links = [];
  // ①a sessions：整体联接过去（只被读）。
  for (const name of ['sessions', 'plugins']) {
    const real = path.join(home, name);
    if (!fs.existsSync(real)) continue;
    const link = path.join(root, name);
    try {
      fs.symlinkSync(real, link, 'junction');
      links.push(link);
    } catch {
      // ★ 联接不成就不联：读不到就读不到，**绝不**退回真机目录去写。
    }
  }
  // ①b profiles：**不能**整体联接（真机踩过的坑）。
  //   profile 的 node_modules 里有一批 **`link:` 装的软链**（目标是**相对**路径），
  //   穿过联接之后相对基准变了 ⇒ existsSync 全部失败（实测：
  //   locateProfileDir 找不到 profile ⇒「已知运行时发布者」读成空 ⇒ 自检误红）。
  //   ⇒ 做法：每个 profile 建一个**真目录**，profile 自己的文件拷进去，
  //     node_modules 里的每一项用**绝对联接**逐项指过去（软链项用 realpath 解析后的绝对路径）。
  const profilesReal = path.join(home, 'profiles');
  if (fs.existsSync(profilesReal)) {
    const profilesIso = path.join(root, 'profiles');
    fs.mkdirSync(profilesIso, { recursive: true });
    let profileEntries = [];
    try { profileEntries = fs.readdirSync(profilesReal, { withFileTypes: true }); } catch { profileEntries = []; }
    for (const profile of profileEntries) {
      if (!profile.isDirectory()) continue;
      const realProfile = path.join(profilesReal, profile.name);
      const isoProfile = path.join(profilesIso, profile.name);
      fs.mkdirSync(isoProfile, { recursive: true });
      // profile 自己的文件（cordis.patch.yml 等）拷进去（自检要读它）。
      let files = [];
      try { files = fs.readdirSync(realProfile, { withFileTypes: true }); } catch { files = []; }
      for (const file of files) {
        if (!file.isFile()) continue;
        try { fs.copyFileSync(path.join(realProfile, file.name), path.join(isoProfile, file.name)); } catch { /* 忽略 */ }
      }
      // node_modules：逐项**绝对联接**（软链项先 realpath 解析 ⇒ 相对目标不再是问题）。
      const realNm = path.join(realProfile, 'node_modules');
      if (!fs.existsSync(realNm)) continue;
      const isoNm = path.join(isoProfile, 'node_modules');
      fs.mkdirSync(isoNm, { recursive: true });
      let nmEntries = [];
      try { nmEntries = fs.readdirSync(realNm, { withFileTypes: true }); } catch { nmEntries = []; }
      for (const entry of nmEntries) {
        const source = path.join(realNm, entry.name);
        let target = '';
        try { target = fs.realpathSync(source); } catch { target = ''; }
        if (!target) continue;
        try {
          fs.symlinkSync(target, path.join(isoNm, entry.name), 'junction');
          links.push(path.join(isoNm, entry.name));
        } catch { /* 这一项联接不成就不联（读不到就读不到） */ }
      }
    }
  }

  // ② 生产存储目录的**副本**：live 类自检读得到真机读数，但写只落在副本里。
  let copiedFiles = 0;
  if (copyProduction) {
    const prod = productionStorageDir(home);
    if (fs.existsSync(prod)) copiedFiles = copyTree(prod, storageDir);
  }

  const env = {
    ...process.env,
    // ★ 注入隔离 home：自检凡是按 <DSH_HOME>/... 找数据目录的，都落进隔离目录。
    DSH_HOME: root,
    // ★ 显式指一下插件自己的数据目录（verify-live-narrow 等认这个变量）。
    DSH_TOOL_VISIBILITY_DIR: storageDir,
    // ★ 把**真机 home** 也带上去：嵌套跑时（例如 run-all-checks 隔离着跑 meta-check，
    //   而 meta-check 又要隔离着跑自检）最里层要知道「真生产目录」在哪 ⇒ 不能只看被改写的 DSH_HOME。
    DSH_SELFTEST_REAL_HOME: home,
  };

  const cleanup = () => cleanupIsolatedHome({ root, links });
  return { root, storageDir, links, copiedFiles, env, cleanup };
}

/**
 * 清理隔离 home（**先 unlink 联接，再删目录**）。
 *
 * ★★ 见文件头「安全铁律」：直接 rmSync 会把真机 sessions/profiles 删光。
 *
 * @param {{root: string, links?: string[]}} isolated
 */
export function cleanupIsolatedHome(isolated) {
  const root = isolated?.root;
  if (!root) return;
  // ① 已知联接：逐个 unlink（只删链接本身）
  for (const link of isolated.links ?? []) {
    try { fs.unlinkSync(link); } catch { /* 已经不在了就算了 */ }
  }
  // ② 兜底：把临时目录里**所有**联接先摘掉（防脚本自己造了联接指回真机）
  const stripLinks = (dir, depth) => {
    if (depth > 8) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      let stat = null;
      try { stat = fs.lstatSync(full); } catch { continue; }
      if (stat.isSymbolicLink()) {
        try { fs.unlinkSync(full); } catch { /* ignore */ }
        continue;
      }
      if (stat.isDirectory()) stripLinks(full, depth + 1);
    }
  };
  stripLinks(root, 0);
  // ③ 删剩下的临时目录（此时里面已经没有联接了）
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ }
}

/**
 * 找「怎么把 node 跑起来」。
 *
 * ★ 为什么需要这个：自检有时是**被宿主（Electron）带起来**的 ——
 *   那时 process.execPath 指向的是宿主可执行文件（不是 node），
 *   直接 spawn 它去跑 .mjs 会**跑不起来**（实测：观察者子进程静默不工作，
 *   记到 0 次变化 —— 那是**漏判**，不是「没变化」）。
 *   ⇒ Electron 系：加 ELECTRON_RUN_AS_NODE=1 让它以 node 模式跑脚本；
 *   ⇒ 其它情况（本来就是 node）：直接用 process.execPath。
 *
 * @returns {{cmd: string, env: NodeJS.ProcessEnv}}
 */
export function nodeCommand() {
  const exec = process.execPath || '';
  const base = path.basename(exec).toLowerCase();
  const isNode = base === 'node' || base === 'node.exe' || base === 'nodejs.exe';
  if (isNode) return { cmd: exec, env: {} };
  // Electron / 宿主可执行文件：以 node 模式跑脚本。
  return { cmd: exec, env: { ELECTRON_RUN_AS_NODE: '1' } };
}

/**
 * 在**隔离环境**里跑一条自检脚本。
 *
 * @param {string} scriptPath
 * @param {{env?: NodeJS.ProcessEnv, cwd?: string, timeoutMs?: number}} [options]
 * @returns {{status: number|null, stdout: string, stderr: string, error: string|null, ms: number}}
 */
export function runIsolated(scriptPath, options = {}) {
  const started = Date.now();
  const node = nodeCommand();
  const result = spawnSync(node.cmd, [scriptPath], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    cwd: options.cwd ?? process.cwd(),
    env: { ...(options.env ?? process.env), ...node.env },
    timeout: options.timeoutMs ?? 600000,
    // ★ windowsHide：不让每个子进程在桌面上弹控制台黑框
    //   （用户问「那个黑框是什么」——是子进程的控制台窗口；跑完就没了，
    //     实测跑完整轮后 tasklist 里 node.exe 一个都不剩 ⇒ 不是常驻进程）。
    windowsHide: true,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ? String(result.error.message || result.error) : null,
    ms: Date.now() - started,
  };
}

/**
 * 起一个**同步器**：把源目录里变了的文件**复制**到目标目录（独立子进程）。
 *
 * ★ 为什么需要它（真机实测出来的）：隔离目录里放的是生产目录的**副本**，
 *   而生产目录是**活目录**（宿主一直在重写 runtime.json / tool-ownership.json）。
 *   副本一旦落后于真机读数，两边就对不上了 ——
 *   实测：verify-host-table-epoch 在隔离下红（dsh-ops 的归属 18 个里有几个不在「当前纪元」的宿主表里），
 *   原因就是副本里的 hostToolNames 是上一代的，而真机归档里的权威表已经是新的一代。
 *   ⇒ 同步器让副本**跟着真机走**（默认 300ms 一次）⇒ 读数与真机一致，
 *     而**写**仍然只落在副本里（副本是拷贝，写不穿回真机）。
 *
 * @param {{src: string, dest: string, intervalMs?: number}} options
 * @returns {{stop: () => Promise<void>}}
 */
export function startSyncer(options) {
  const { src, dest } = options;
  const intervalMs = options.intervalMs ?? 300;
  const childPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sync-child.mjs');
  const node = nodeCommand();
  const child = spawn(node.cmd, [childPath, src, dest, String(intervalMs)], {
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true,
    env: { ...process.env, ...node.env },
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  return { stop };
}

/**
 * 列出全部自检脚本（**运行时枚举**，不许写死数量）。
 *
 * ★ 口径与 scripts/run-all-checks.mjs 一致：verify-*.mjs + verify-client-load.cjs。
 * ★ 排除自己（否则自己跑自己 ⇒ 无限递归）。
 *
 * @param {string} scriptsDir
 * @param {string} [selfName]
 * @returns {string[]}
 */
export function listSelfCheckScripts(scriptsDir, selfName = '') {
  let entries = [];
  try { entries = fs.readdirSync(scriptsDir, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => (/^verify-.*\.mjs$/.test(name) || name === 'verify-client-load.cjs') && name !== selfName)
    .sort();
}

/**
 * 起一个**并发观察者**（独立子进程）：连续盯着生产目录，把「谁在什么时候改了哪个文件」记成事件。
 *
 * ★ 为什么需要它：生产目录是**活目录**（宿主自己一直在写 runtime.json 等）。
 *   要判「这次变化是自检写的还是宿主写的」，光看跑批前后的快照**分不出来**
 *   （时间窗对不上：宿主的写落在哪一刻与自检无关）。
 *   ⇒ 观察者**全程连续**采样（默认 200ms 一次）：
 *     · 变化发生在**没有自检在跑**的时刻 ⇒ 铁证是宿主写的；
 *     · 变化只发生在某条自检在跑的时间窗里 ⇒ 嫌疑在那条自检。
 *
 * ★★ 为什么是**独立进程**（scripts/lib/watch-child.mjs）：
 *   跑自检用的是 spawnSync（**同步**）⇒ 主进程的事件循环在整轮跑批期间都被占住
 *   ⇒ 同进程里的 setInterval 根本不会触发（实测：观察者记到 0 次变化，
 *     而跑批前后的快照明明有变化 —— 那是**漏判**，不是「没变化」）。
 *
 * @param {{dir: string, outFile: string, intervalMs?: number}} options
 * @returns {{stop: () => Promise<Array<object>>}}
 */
export function startWatcher(options) {
  const { dir, outFile } = options;
  const intervalMs = options.intervalMs ?? 200;
  const childPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'watch-child.mjs');
  const node = nodeCommand();
  const child = spawn(node.cmd, [childPath, dir, outFile, String(intervalMs)], {
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true,
    env: { ...process.env, ...node.env },
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return [];
    stopped = true;
    try { child.kill('SIGTERM'); } catch { /* 忽略 */ }
    // ★ 等它把最后一批事件写出来（最多等 2 秒）。
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    let text = '';
    try { text = fs.readFileSync(outFile, 'utf8'); } catch { text = ''; }
    return text.split('\n').filter((line) => line.trim()).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  };
  return { stop };
}
