/**
 * lib/tool-ownership.js —— **运行时**算出「工具属于哪个包」。
 *
 * ## 为什么有这个文件（用户原话，2026-12-01）
 *
 *   「你这个是**识别机制**的问题，不要单独去修问题，**完善识别机制才是正理**。」
 *
 * 以前「某个工具属于哪个包」是**手抄**的：
 *   - lib/packages.js 里一张「工具名 → 包名」表（一个个手抄的工具名）；
 *   - lib/packages.js 里一张「前缀 → 包名」表（字符串前缀猜）。
 * 两个都靠人维护 ⇒ 装个新插件、关个旧插件、包改名，表就过期，且**过期了没人知道**。
 *
 * ★ 2026-12-02（task-69）：那两张表**删掉了** —— 兜底表是**猜的**，
 *   扫描器扫不动时它顶上去，页面看着正常但归属是编的。
 *   现在归属链每一档都有据可查（见 lib/packages.js 的 resolveOwner）：
 *     ① 用户显式配置 ② 运行时记账 ③ 磁盘缓存 ④ 扫源码找到的包
 *     ⑤ 宿主自带包 ⑥ 宿主牌子（工具确实在宿主工具表里，但算不出属于宿主哪个具体包）。
 *   ⑥ 那一层**不是手写名单**，是拿宿主工具表减出来的。
 *   ★ 2026-12-04（task-18）：**「归属层（layer）」与「未归属清单（unmapped）」整套机制删掉了**。
 *     算不出归属不再是「异常」—— 那是**独立工具**，设置页照常列出来、可勾选。
 *     归属这一层只留一个结论：**owner（它属于哪个包）**。
 *
 * ## 机制
 *
 * 工具属于哪个包，这事**本来就有确定答案，就在磁盘上** ——
 * 插件源码里写着 `ctx.tools.register({ name: 'xxx' })`。
 * 所以应该**读出来**，而不是手抄。
 *
 * 本文件做四件事：
 *   ① 算出「当前启用中的包清单」（每个包带一个 enabled 标记）；
 *   ② 扫这些包的源码，抽出它们注册了哪些工具名 → `{ 工具名: 包名 }`；
 *   ③ 读宿主 app.asar，算出「宿主自带包」注册了哪些工具 → `{ 工具名: 宿主包名 }`；
 *   ④ 把「在宿主工具表里、但算不出属于哪个包」的工具标成**独立工具**（owner 为 null）。
 *
 * ## 三档判定（verdict）—— 这是本机制的关键
 *
 * 对**每一个**包，运行时只能给出三档结论之一：
 *
 *   'owner'   启用中，且扫到了它的工具注册 ⇒ 它的工具归它。
 *   'absent'  装了，但**没被接进宿主树**（没有任何一层 patch 声明它）⇒
 *              它的工具**不存在**，它的归属**作废**。
 *   'unknown' 扫不动（入口解析不了 / 源码读不到）或压根没装 ⇒
 *              说不好 ⇒ 这时**如实认不出**（tools 里不登记它，不编一个归属），
 *              找得到就认，找不到就**如实说认不出**。
 *
 * ## 硬约束
 *   - 只用 Node 标准库；
 *   - 只读磁盘（除了自己的缓存文件），不联网、不 npm install、不改 profile；
 *   - 任何一步失败 ⇒ 降级成 'unknown' 或整体 degraded，**绝不抛错**。
 */

import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  listPackages,
  resolveEnabledPlugins,
  packageState,
  scanPackageToolNames,
  scanExportedToolLists,
  extractNamePrefixes,
  NAME_PREFIX_RE,
  readHostToolRegistry,
  toHostToolSet,
} from './tool-scan.js';

// 归属链的判定在 lib/packages.js 里（**唯一实现**）。
// 这里只取两样东西：resolveOwner（算归属）与宿主牌子的标识。
import { resolveOwner, HOST_OWNED_PACKAGE, inferRenamedTools } from './packages.js';

/** 缓存文件名（落在 <dataDir>/ 下）。 */
export const OWNERSHIP_CACHE_FILE = 'tool-ownership.json';


/* ─────────────── ⑤ 运行时动态注册工具的插件（t4：运行时识别，不写死工具名） ─────────────── */

/**
 * 「运行时动态注册工具」的插件 —— **只记包名，一个工具名都不写死**（2026-12-09，t4）。
 *
 * ★ 为什么需要知道「哪个包」：
 *   有些插件（如 dsh-ops）的工具名是 **前缀 + 裸名 运行时拼**出来的，
 *   源码里没有 `ctx.tools.register({ name: 'xxx' })` 那种常规注册写法 ⇒ 静态扫描认不出；
 *   更要命的是：这些工具虽然**能用**，却**不出现在任何可枚举的工具清单里**
 *   （restrictableNames / schemas / plugin-watch 都没有它们）。
 *
 * ★ 为什么**不再写死工具名**（这次要改的就是它）：
 *   以前这里抄了一份「这个插件声明了哪些工具名」的手写清单。
 *   插件一升级（加工具 / 改名），那份清单就过期 ⇒ 新工具认不出归属 ⇒
 *   跑到「独立工具」组里，而页面自己不会报错（那比报错更糟）。
 *   ⇒ 现在改成**运行时读它自己的源码**（见 detectRuntimePublisherTools）：
 *   工具名是**它自己声明的**，不是我们抄的；它升级了，我们下次就跟着变。
 *
 * ★ 读不到（没装 / 升级后结构变了 / 文件读不到）⇒ **跳过那个包**：
 *   不抛错、不编造工具名、不影响其它包。
 */
export const RUNTIME_PUBLISHER_PACKAGES = Object.freeze(['dsh-ops']);

/**
 * 「它自己声明工具名」的那几个**常量名**（是常量名，**不是工具名**）。
 *
 * ★ 来源：dsh-ops/lib/capabilities/registry.js —— 那三个常量是**它自己**的声明：
 *   NATIVE_FILE_TOOLS（原生文件类）/ IN_PROCESS_TOOLS（进程内）/ DISCOVERY_TOOL_NAME（发现类）。
 * ★ 读的是**它的值**，不是我们抄的值；插件改了结构 ⇒ 读不到 ⇒ 跳过（不猜）。
 */
const RUNTIME_DECLARATION_ARRAYS = Object.freeze(['NATIVE_FILE_TOOLS', 'IN_PROCESS_TOOLS']);
const RUNTIME_DECLARATION_SINGLES = Object.freeze(['DISCOVERY_TOOL_NAME']);

/** 扫包源码时跳过的目录（不是源码）。 */
const RUNTIME_SCAN_SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', 'docs', 'native', 'runtime', 'locale', 'presets',
]);

/**
 * 列出包里所有 .js 源文件（**排序固定** ⇒ 每次结果都一样，可复现）。
 *
 * @param {string} pkgDir 包目录
 * @param {number} [maxFiles] 最多读多少个文件（兜底，防超大包）
 * @returns {string[]}
 */
function listPackageJsFiles(pkgDir, maxFiles = 800) {
  const out = [];
  const walk = (dir, depth) => {
    if (out.length >= maxFiles || depth > 6) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (RUNTIME_SCAN_SKIP_DIRS.has(entry.name)) continue;
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        out.push(full);
      }
    }
  };
  walk(pkgDir, 0);
  out.sort();
  return out;
}

/**
 * 子进程探针：读一个模块的导出（require(ESM) 用不了时的第二条路）。
 *
 * ★ 为什么需要它：Node < 22.12 没有 require(ESM)；模块里有顶层 await 时也会失败。
 *   这时**换个子进程 import 一遍**照样能读到它自己声明的值（读不到就跳过，不猜）。
 */
const RUNTIME_CHILD_PROBE = [
  "import { pathToFileURL } from 'node:url';",
  "const mod = await import(pathToFileURL(process.argv[1]).href);",
  "const SENTINEL = '__DSH_PREFIX_PROBE__';",
  "const out = { arrays: {}, singles: {}, prefix: '' };",
  "for (const key of process.argv[2].split(',')) {",
  "  const value = mod[key];",
  "  if (Array.isArray(value)) out.arrays[key] = value.filter((x) => typeof x === 'string');",
  "  else if (typeof value === 'string') out.singles[key] = value;",
  "}",
  "if (typeof mod.TOOL_PREFIX === 'string' && mod.TOOL_PREFIX) out.prefix = mod.TOOL_PREFIX;",
  "else if (typeof mod.publicToolName === 'function') {",
  "  try {",
  "    const probe = mod.publicToolName(SENTINEL);",
  "    if (typeof probe === 'string' && probe.endsWith(SENTINEL)) out.prefix = probe.slice(0, probe.length - SENTINEL.length);",
  "  } catch { /* 取名函数坏了 ⇒ 当作没有前缀 */ }",
  "}",
  "console.log(JSON.stringify(out));",
].join('\n');

/**
 * 子进程里读一个模块（require(ESM) 失败时的退路）。
 *
 * @param {string} absPath 模块绝对路径
 * @returns {{arrays:object, singles:object, prefix:string}|null}
 */
function runChildProbe(absPath) {
  try {
    const names = [...RUNTIME_DECLARATION_ARRAYS, ...RUNTIME_DECLARATION_SINGLES];
    const res = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', RUNTIME_CHILD_PROBE, absPath, names.join(',')],
      {
                  windowsHide: true,encoding: 'utf8',
        timeout: 20000,
        maxBuffer: 8 * 1024 * 1024,
        // ★ Electron 里 process.execPath 是 electron.exe ⇒ 要 ELECTRON_RUN_AS_NODE 才是 node。
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      },
    );
    if (!res || res.status !== 0 || !res.stdout) return null;
    return JSON.parse(String(res.stdout).trim());
  } catch {
    return null;
  }
}

/**
 * 读一个模块里「它自己声明的东西」：那三个常量 + 前缀 / 取名函数。
 *
 * ★ 读的是**它的导出值**（它自己声明的），不是我们抄的字符串。
 *
 * @param {string} absPath 模块绝对路径
 * @returns {{rawNames:string[], prefix:string, publicToolName:Function|null}}
 */
function readDeclarationModule(absPath) {
  const out = { rawNames: [], prefix: '', publicToolName: null };
  let mod = null;
  try {
    // ★ 优先在**本进程**里读（Node ≥ 22.12 支持 require(ESM)；同一个文件只会加载一次）。
    const require = createRequire(import.meta.url);
    mod = require(absPath);
  } catch {
    // ★ 退路：子进程里 import 一遍（老 Node / 顶层 await 也能用）。
    const child = runChildProbe(absPath);
    if (!child) return out;
    for (const key of Object.keys(child.arrays || {})) {
      for (const value of child.arrays[key]) out.rawNames.push(value);
    }
    for (const key of Object.keys(child.singles || {})) {
      out.rawNames.push(child.singles[key]);
    }
    out.prefix = child.prefix || '';
    return out;
  }
  for (const key of RUNTIME_DECLARATION_ARRAYS) {
    const value = mod[key];
    if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string' && item) out.rawNames.push(item);
    }
  }
  for (const key of RUNTIME_DECLARATION_SINGLES) {
    const value = mod[key];
    if (typeof value === 'string' && value) out.rawNames.push(value);
  }
  if (typeof mod.TOOL_PREFIX === 'string' && mod.TOOL_PREFIX) out.prefix = mod.TOOL_PREFIX;
  if (typeof mod.publicToolName === 'function') out.publicToolName = mod.publicToolName;
  return out;
}

/**
 * 前缀也读不到时的最后一条路：**从宿主工具表反推**。
 *
 * ★ 宿主表里那个工具名就是它**发布**出来的名字 ⇒ 前缀 = 名字减去裸名。
 * ★ 只在**所有裸名推出的前缀一致**时才认；说不准 ⇒ 返回 ''（不猜）。
 *
 * @param {string[]} rawNames 裸名
 * @param {Iterable<string>} [hostTools] 宿主工具表
 * @returns {string} 前缀（认不出 ⇒ 空串）
 */
function derivePrefixFromHostTable(rawNames, hostTools) {
  const list = [];
  for (const tool of hostTools || []) {
    if (typeof tool === 'string' && tool) list.push(tool);
  }
  if (!list.length) return '';
  let found = '';
  for (const raw of rawNames) {
    const prefixes = new Set();
    for (const tool of list) {
      if (tool.length <= raw.length || !tool.endsWith(raw)) continue;
      const boundary = tool[tool.length - raw.length - 1];
      if (/[A-Za-z0-9]/.test(boundary)) continue;   // 边界必须是非字母数字（下划线那种分隔符）
      prefixes.add(tool.slice(0, tool.length - raw.length));
    }
    if (!prefixes.size) continue;
    if (prefixes.size > 1) return '';              // 说不准 ⇒ 不猜
    const prefix = [...prefixes][0];
    if (!prefix) continue;
    if (found && found !== prefix) return '';      // 不同裸名推出不同前缀 ⇒ 不猜
    found = prefix;
  }
  return found;
}

/**
 * 通用扫描：包里有没有「导出的工具名清单数组」（`export const X = ['a_x', ...]`）。
 * ★ 那三个常量读不到时的第二条路；认不出就返回空 ⇒ 跳过那个包。
 *
 * @param {string[]} files 源文件列表
 * @returns {string[]}
 */
function scanGenericToolLists(files) {
  const out = [];
  const seen = new Set();
  for (const file of files) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    let lists = [];
    try { lists = scanExportedToolLists(text); } catch { lists = []; }
    for (const list of lists || []) {
      for (const value of list.values || []) {
        if (typeof value !== 'string' || !value || seen.has(value)) continue;
        seen.add(value);
        out.push(value);
      }
    }
  }
  return out;
}

/**
 * 读一个包**自己声明**的工具名（运行时识别 —— t4 的核心）。
 *
 * ★ 三条路，按优先级：
 *   ① **它自己的声明文件**：包里哪个模块 `export const <那三个常量>` ⇒ 读它的值
 *      （只认「直接声明」的文件；re-export 的不重复算）。
 *   ② **它自己导出的前缀 / 取名函数** ⇒ 把裸名还原成它发布的工具名。
 *   ③ 兜底：**通用扫描**（导出的工具名清单数组）—— 读不到那三个常量时的第二条路。
 *
 * ★ 任何一步读不到 ⇒ 返回 null ⇒ 调用方**跳过这个包**（不抛错、不编造、不影响别的包）。
 *
 * @param {string} pkgDir 包目录
 * @param {{hostTools?:Iterable<string>}} [opts]
 * @returns {{tools:string[], raw:string[], prefix:string, source:string}|null}
 */
export function detectRuntimePublisherTools(pkgDir, opts = {}) {
  if (!pkgDir || typeof pkgDir !== 'string') return null;
  try {
    if (!fs.statSync(pkgDir).isDirectory()) return null;
  } catch {
    return null;   // ★ 没装 / 目录读不到 ⇒ 跳过（不抛错）
  }

  const files = listPackageJsFiles(pkgDir);
  if (!files.length) return null;

  // ① 找「它自己声明工具名」的那个文件。
  const declFiles = [];
  const prefixFiles = [];
  for (const file of files) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const declares = [...RUNTIME_DECLARATION_ARRAYS, ...RUNTIME_DECLARATION_SINGLES]
      .some((name) => new RegExp('export\\s+(?:const|let|var)\\s+' + name + '\\b').test(text));
    if (declares) declFiles.push(file);
    if (/export\s+(?:const|let|var)\s+TOOL_PREFIX\b/.test(text)
      || /export\s+(?:async\s+)?function\s+publicToolName\b/.test(text)) {
      prefixFiles.push(file);
    }
  }

  // ② 读那三个常量 —— 值是**它自己声明的**，不是我们抄的。
  const decls = new Map();
  const readDecl = (file) => {
    if (!decls.has(file)) decls.set(file, readDeclarationModule(file));
    return decls.get(file);
  };
  const rawNames = [];
  const seenRaw = new Set();
  const sourceFiles = [];
  for (const file of declFiles) {
    const decl = readDecl(file);
    if (!decl.rawNames.length) continue;
    for (const raw of decl.rawNames) {
      if (seenRaw.has(raw)) continue;
      seenRaw.add(raw);
      rawNames.push(raw);
    }
    sourceFiles.push(path.relative(pkgDir, file).split(path.sep).join('/'));
  }

  // ③ 前缀：它自己导出的常量 / 取名函数（**不写死任何前缀**）。
  let publicToolName = null;
  let prefix = '';
  for (const file of [...declFiles, ...prefixFiles]) {
    const decl = readDecl(file);
    if (!publicToolName && typeof decl.publicToolName === 'function') publicToolName = decl.publicToolName;
    if (!prefix && decl.prefix) prefix = decl.prefix;
  }
  if (!publicToolName && !prefix) {
    // ④ 前缀也读不到 ⇒ 从宿主工具表反推（宿主表里那个名字就是它发布的）。
    prefix = derivePrefixFromHostTable(rawNames, opts.hostTools);
  }

  if (!rawNames.length) {
    // ⑤ 兜底：通用扫描（导出的工具名清单数组）—— 那三个常量读不到时的第二条路。
    const generic = scanGenericToolLists(files);
    if (!generic.length) return null;
    return {
      tools: generic,
      raw: [],
      prefix: '（通用扫描：导出的工具名清单数组）',
      source: '通用扫描（导出的工具名清单数组）',
    };
  }
  if (!publicToolName && !prefix) return null;   // 认不出发布名 ⇒ 不编造

  const tools = [];
  for (const raw of rawNames) {
    let name = '';
    if (publicToolName) {
      try { name = publicToolName(raw); } catch { name = ''; }
    } else {
      name = prefix + raw;
    }
    if (typeof name === 'string' && name) tools.push(name);
  }
  if (!tools.length) return null;
  return {
    tools,
    raw: rawNames,
    prefix: publicToolName ? '（它自己的取名函数）' : prefix,
    source: sourceFiles.join('、') + ' 的 '
      + [...RUNTIME_DECLARATION_ARRAYS, ...RUNTIME_DECLARATION_SINGLES].join(' + '),
  };
}

/** 运行时识别的结果缓存（键 = 包目录 + 版本；插件升级 ⇒ 键变了 ⇒ 重算）。 */
const runtimePublisherCache = new Map();

/**
 * 扫一遍包清单，找出「运行时动态注册工具」的那些，并**读出它们声明的工具名**。
 *
 * @param {{name:string,dir:string,version?:string,enabled?:boolean}[]} packages 包清单
 * @param {{hostTools?:Iterable<string>}} [opts]
 * @returns {Map<string, {tools:string[], raw:string[], prefix:string, source:string}>}
 *   只含**真的读到了声明**的包；读不到的那些**不在里面** ⇒ 它们不出现在结果里。
 */
export function detectRuntimePublishers(packages, opts = {}) {
  const out = new Map();
  for (const pkg of packages || []) {
    if (!pkg || typeof pkg.name !== 'string' || !pkg.dir) continue;
    if (!RUNTIME_PUBLISHER_PACKAGES.includes(pkg.name)) continue;
    const key = pkg.dir + '@' + (pkg.version || '');
    let spec = null;
    if (runtimePublisherCache.has(key)) {
      spec = runtimePublisherCache.get(key);
    } else {
      try {
        spec = detectRuntimePublisherTools(pkg.dir, opts);
      } catch {
        spec = null;   // ★ 任何异常 ⇒ 当作「读不到」（跳过，不抛错）
      }
      runtimePublisherCache.set(key, spec);
    }
    if (spec && spec.tools.length) out.set(pkg.name, spec);
  }
  return out;
}

/**
 * 「已知运行时发布者」的**运行时视图**（保留这个导出名，是为了让既有自检脚本继续能用）。
 *
 * ★ 这里**没有任何写死的工具名**：每个包的工具名都是**当场读它自己的源码**算出来的；
 *   读不到 ⇒ 该包**不出现**（tools 为空）—— 不编造。
 */
export const KNOWN_RUNTIME_PUBLISHERS = buildKnownRuntimePublishersView();

function buildKnownRuntimePublishersView() {
  const view = {};
  for (const pkgName of RUNTIME_PUBLISHER_PACKAGES) {
    Object.defineProperty(view, pkgName, {
      enumerable: true,
      get() {
        const spec = runtimePublisherSpecByName(pkgName);
        return Object.freeze({
          source: spec ? spec.source : '（本机读不到这个包的声明 ⇒ 不登记任何工具）',
          tools: Object.freeze(spec ? spec.tools : []),
        });
      },
    });
  }
  return Object.freeze(view);
}

/**
 * 按包名找它的声明（读不到 ⇒ null）。
 * @param {string} pkgName 包名
 * @returns {{tools:string[], raw:string[], prefix:string, source:string}|null}
 */
function runtimePublisherSpecByName(pkgName) {
  const key = 'name:' + pkgName;
  if (runtimePublisherCache.has(key)) return runtimePublisherCache.get(key);
  let spec = null;
  try {
    const located = locateProfileDir();
    if (located && located.nodeModules) {
      spec = detectRuntimePublisherTools(path.join(located.nodeModules, pkgName), {});
    }
  } catch {
    spec = null;
  }
  runtimePublisherCache.set(key, spec);
  return spec;
}

/**
 * 把「运行时动态注册工具」的那些包，按它们**自己声明**的工具名记到名下。
 *
 * ★ 工具名**不是写死的**：是运行时读那个包自己的源码算出来的（读不到 ⇒ 压根没有这一条）。
 * ★ 只在那个包**真的装着且启用**时才生效（见下面的两个在场信号）。
 *
 * @param {object} params
 * @param {object} params.tools        工具名 → 包名（就地修改）
 * @param {object} params.packageTools 包名 → 工具名数组（就地修改）
 * @param {object} params.verdicts     包名 → 判定（就地修改）
 * @param {Array}  params.hostToolNames 宿主工具表
 * @param {Array}  params.packages     已安装的包列表
 * @param {Map}    [params.specs]      运行时识别出来的声明（不给就现算）
 * @param {string} [params.verdictOwner] VERDICT_OWNER 的值
 * @param {Function} [params.diagnostics] 诊断收集器
 * @returns {Array<{package: string, tools: string[]}>} 实际生效的条目
 */
export function applyKnownRuntimePublishers({
  tools,
  packageTools,
  verdicts,
  hostToolNames,
  packages,
  verdictOwner,
  diagnostics,
  specs,
}) {
  const applied = [];
  const installed = new Set(
    (Array.isArray(packages) ? packages : [])
      .filter((p) => p && typeof p.name === 'string' && p.enabled === true)
      .map((p) => p.name),
  );
  // ★ 第二个在场信号（2026-12-04）：**看宿主工具表**。
  //   为什么必须有它：dsh-ops 的工具落在 Agent 自己的层，它**不出现在插件清单
  //   （packages）里**——只用 packages 判断，永远命中不了，整套逻辑形同虚设
  //   （实测：packages=0 条，而宿主工具表里有几个 ops_*）。
  //   判据：只要在宿主工具表里**见到这个包的任何一个工具**，就认为它在场。
  //   这比「翻目录看装没装」更准 —— 目录里有不代表宿主加载了它。
  const hostToolSet = new Set(
    (Array.isArray(hostToolNames) ? hostToolNames : []).map((n) => String(n)),
  );
  // ★ t4：这份「谁声明了哪些工具」**不再是写死的清单** —— 是运行时读它自己的源码算出来的。
  const known = specs instanceof Map
    ? specs
    : detectRuntimePublishers(Array.isArray(packages) ? packages : [], { hostTools: hostToolNames });
  for (const [pkgName, spec] of known) {
    if (!installed.has(pkgName)) {
      const seen = spec.tools.some((t) => hostToolSet.has(t));
      if (!seen) continue; // ★ 两个信号都没有 ⇒ 真的不在场，什么都不做，不伪造
    }
    const added = [];
    for (const name of spec.tools) {
      if (tools[name]) continue; // 前面几层已经算准的，不覆盖
      tools[name] = pkgName;
      added.push(name);
    }
    if (added.length === 0) continue;
    if (!packageTools[pkgName]) packageTools[pkgName] = [];
    for (const name of added) {
      if (!packageTools[pkgName].includes(name)) packageTools[pkgName].push(name);
    }
    // ★ 已知运行时发布者：扫描器必然读不动它的入口（工具名是运行时拼的），
    //   那种 verdict=unknown 不代表「数不出来」，而是「扫描器用错了方法」。
    //   这里**强行**改成 owner —— 界面那一行的小字与工具数都看这个值，
    //   不改就会一边显示归属、一边显示「可能不全」+ 扫描器数到的零星几个。
    //   （2026-12-03 真机实测发现：只改归属、不改 verdict，界面仍是旧的错数字。）
    if (verdictOwner) verdicts[pkgName] = verdictOwner;
    applied.push({ package: pkgName, tools: added });
    if (Array.isArray(diagnostics)) {
      diagnostics.push({
        package: pkgName,
        level: 'info',
        message: '这个插件的工具名是运行时拼的、宿主不枚举，已按「它自己源码声明的 '
          + spec.tools.length + ' 个工具」记到它名下（来源：' + spec.source + '）。'
          + '注意：实际按会话按需发布，本机此刻未必全部可用。',
      });
    }
  }
  return applied;
}



/**
 * 归属缓存文件（task-73）：**注册那一刻**记下的「工具名 → 插件名」落盘。
 *
 * ★ 为什么要有它：
 *   本插件加载**之前**已经注册的工具抓不到（那时还没人记账）；
 *   而 DSH 重启后所有插件会**重新注册** ⇒ 第二次启动起，
 *   磁盘上已经有上一轮的完整记录 ⇒ 归属不用再靠扫源码猜。
 *
 * ★ 失效判断（必须有）：缓存里记的插件如果**已经不在当前启用列表里**
 *   （被卸载/禁用了），这条归属就作废 —— 否则卸载的插件还赖在缓存里。
 *   宿主自带的插件（app.asar 里的）不在 profile 清单里，
 *   所以每条记录都带一个 scope 标明它是 profile 插件还是宿主自带。
 */
export const OWNER_CACHE_FILE = 'tool-owner-cache.json';
export const OWNER_CACHE_VERSION = 2;

/**
 * 来源三档 —— 「**这个包/工具是哪来的**」（2026-12-03，task-91）。
 *
 * ★ 为什么单独分这一层（用户原话）：
 *   「判断『内置还是第三方』这件事，**根本不需要扫源码找工具注册点** ——
 *     只看包在哪个目录就够了。」
 *   所以这一层**只认目录/包名的存在性**：包在哪儿，就是哪一档。**不扫源码。**
 *
 *   'user'       第三方（用户装的）—— 目录落在某个 profile 的 node_modules 下
 *   'builtin'    内置 —— 宿主 app.asar 自带的包（@deepseek-ai/* 宿主包）
 *   'standalone' 独立 —— 既不在 profile，也不在宿主 app.asar（宿主牌子 / 独立工具）
 */
export const ORIGIN_USER = 'user';
export const ORIGIN_BUILTIN = 'builtin';
export const ORIGIN_STANDALONE = 'standalone';

/**
 * 环境指纹：宿主 `@deepseek-ai/*` 包名集合 + profile 插件 `name@version`。
 *
 * ★ 为什么要有它（2026-12-02，task-74）：
 *   上一版缓存**只记 generatedAt**，全仓没有一处拿它做过期判定 ——
 *   于是「插件升级后改了工具清单」，旧条目会一直留着骗人。
 *   现在改成**用当前事实核对**：环境（宿主包集合 + 插件版本）一变，指纹就不一样，
 *   **整份缓存作废重记**。**不用时间到期**（TTL 那种「过期就算了」不算核对）。
 *
 * @param {{hostPackages?:string[], profilePlugins?:string[]}} opts
 * @returns {{hostPackages:string[], profilePlugins:string[], hash:string}}
 */
export function computeOwnerEnvFingerprint(opts = {}) {
  const hostPackages = [...(opts.hostPackages || [])].filter(Boolean).sort();
  const profilePlugins = [...(opts.profilePlugins || [])].filter(Boolean).sort();
  const hash = createHash('sha256')
    .update('host:' + hostPackages.join(',') + '|profile:' + profilePlugins.join(','), 'utf8')
    .digest('hex').slice(0, 32);
  // ★ known：这一项**是真读到的**吗？读不到 ⇒ 比较时**跳过这一项**
  //   （不许把「读不到」当成「环境变了」）。
  return {
    hostPackages,
    profilePlugins,
    hash,
    known: {
      hostPackages: opts.hostPackagesKnown !== false,
      profilePlugins: opts.profileKnown !== false,
    },
  };
}

/**
 * 采集「当前事实」：宿主自带包名集合 / 宿主工具表 / profile 插件清单。
 *
 * ★ 这三样都是**当前**的状态，不是缓存里的旧记录 —— 过期判定全靠它们。
 * ★ 进程内记一份（memo）：同一进程里 save/load 必须看到**同一份**事实，
 *   否则刚写进去的缓存会被自己判成「指纹对不上」。
 */
let ownerHostEnvMemo = null;
export function ownerHostEnv() {
  if (ownerHostEnvMemo) return ownerHostEnvMemo;
  const located = locateProfileDir();
  const installed = located && located.nodeModules
    ? resolveInstalledPackages({ nodeModules: located.nodeModules })
    : { packages: [] };
  const packages = installed.packages || [];
  // ★ 只取**插件**（enabled 的那些），不是 node_modules 里所有 npm 依赖 ——
  //   否则装个无关依赖就会让指纹变、缓存整份作废。
  const profilePlugins = packages
    .filter((p) => p.enabled !== false)
    .map((p) => `${p.name}@${p.version || ''}`);
  let hostPackages = [];
  let hostPackageError = null;
  let hostPackagesKnown = false;
  // ★ 定位诊断（每个候选的实际值 + 命中情况）——成功失败都有，绝不静默。
  let hostPackageDiag = '';
  try {
    const bundled = readHostBundledPackages({});
    hostPackages = (bundled.packages || []).map((p) => p.name);
    hostPackageDiag = bundled.diag || '';
    hostPackageError = bundled.error || null;
    // ★ **清单已知** = 真读到了宿主自带包（不是「没报错」）。
    //   「读到 0 个」也算**未知** —— 那多半是找错了 asar（机器上可能还装着别的 Electron 应用）。
    hostPackagesKnown = bundled.packagesKnown === true;
    if (!hostPackagesKnown && !hostPackageError) {
      hostPackageError = '定位到的 app.asar 里没有带工具注册点的 @deepseek-ai/* 宿主包（多半不是 DSH 宿主那份）';
    }
  } catch (error) {
    hostPackageError = String(error && error.message ? error.message : error);
    hostPackagesKnown = false;
  }
  // ★ dsh-autorestart 的 plugin-watch.json（若它可用）：又一份工具清单。
  //   实测那份 161 个工具里**没有**那几个「前缀_裸名」式的工具
  //   （只有 34 个 cua_driver_native__*）⇒ 它**不能替代**我们自己的来源，只能**并进来**。
  const watch = readAutorestartWatch({ dshHome: dshHome() });
  let hostTools = new Set();
  for (const n of watch.tools) hostTools.add(n);
  let hostTableAvailable = false;
  try {
    const registry = readHostToolRegistry({ dshHome: dshHome(), lookbackHours: 72, maxSessionFiles: 120 });
    if (registry) {
      // ★ 用**并集**：主代理当前纪元 ∪ 当前纪元全集 ∪ 每个会话最新一份的并集。
      //   只看主代理那一张会误杀两种**合法**工具：
      //     ① 懒注册 / 按需（deferLoading）—— 当前表里没有，但它确实注册了；
      //     ② 只在**子代理作用域**可见的工具。
      //   宁可宽松（多留一条），也别误杀（丢了归属 ⇒ 工具掉常驻）。
      for (const set of [registry.names, registry.union, registry.epochNames]) {
        if (set && typeof set.forEach === 'function') for (const n of set) hostTools.add(n);
      }
      hostTableAvailable = hostTools.size > 0;
    }
  } catch {
    // ★ 读不到工具表 ⇒ hostTableAvailable=false ⇒ 归属**未核验**，
    //   **不是**「工具没了」（见 loadOwnerCache 里的处理）。
  }
  // ★ 「这一项真读到了吗」标记 —— 指纹只拿**真读到的事实**去比；
  //   **读不到的那一项不许当成「变了」**（否则环境不全的进程会把好缓存判死）。
  const profileKnown = !!(located && located.nodeModules) && !installed.degraded && packages.length > 0;
  ownerHostEnvMemo = {
    packages, profilePlugins, hostPackages, hostTools, hostTableAvailable, hostPackageError,
    hostPackageDiag, hostPackagesKnown, profileKnown, watch,
  };
  return ownerHostEnvMemo;
}

/**
 * 把「工具名名单」统一成 string[]（接受 Set / 数组 / 杂七杂八）。
 * @param {*} list
 * @returns {string[]}
 */
export function normalizeToolNameList(list) {
  if (!list) return [];
  const out = [];
  const push = (v) => { if (typeof v === 'string' && v) out.push(v); };
  if (list instanceof Set) { for (const v of list) push(v); return out; }
  if (Array.isArray(list)) {
    for (const item of list) {
      if (typeof item === 'string') push(item);
      else if (item && typeof item === 'object' && typeof item.name === 'string') push(item.name);
    }
    return out;
  }
  if (typeof list[Symbol.iterator] === 'function') {
    for (const item of list) {
      if (typeof item === 'string') push(item);
      else if (item && typeof item === 'object' && typeof item.name === 'string') push(item.name);
    }
  }
  return out;
}

/**
 * 把任意形状的条目列表规整成**去重后的工具名数组**（逐字搬自已删除的名单模块）。
 *
 * 两种形状都要认：
 *   - `'前缀_裸名'`（字符串）
 *   - `{ name: '前缀_裸名' }`（宿主给 schema 对象时的形状）
 *
 * ★ 为什么不能直接用上面的 `normalizeToolNameList`：
 *   那一个**不去重、不 trim**；这一个**去重且 trim**。
 *   差在边界上很要命：`['   ']`（全空白）在前者得到 `['   ']`（长度 1 ⇒ 判「在场」），
 *   在后者得到 `[]`（长度 0 ⇒ 判「不在场」）。两者对同一份文件的结论是相反的。
 *   「在场 / 不在场」会直接决定这批工具算不算数，所以这里保持原样，**不许合并**。
 *
 * @param {unknown} list
 * @returns {string[]} 去重、保序
 */
function toNameList(list) {
  const names = [];
  if (!Array.isArray(list)) return names;
  const seen = new Set();
  for (const item of list) {
    let name = null;
    if (typeof item === 'string') name = item;
    else if (item && typeof item === 'object' && typeof item.name === 'string') name = item.name;
    if (typeof name !== 'string') continue;
    const trimmed = name.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    names.push(trimmed);
  }
  return names;
}

/**
 * 工具名名单 → **去重 + 排序**（快照要能逐字节比对 ⇒ 顺序必须固定）。
 *
 * ★ 为什么排序：快照 `knownToolNames` 是拿来做「上一次 vs 这一次」比对的，
 *   两份快照的顺序必须一样，否则同一个集合会算出不同的字节 ⇒ 白比。
 *
 * @param {unknown} list
 * @returns {string[]}
 */
function sortedToolNames(list) {
  return [...new Set(toNameList(Array.isArray(list) ? list : []))].sort();
}

/**
 * 「工具名历史」更新 —— 一次算完三样东西。
 *
 * ★★★ 2026-12-08（task-36）：历史改成**累积并集**，**只增不减**。
 *   ★ 这份历史是**观测记录**（用于改名推断里「上一轮见过谁 / 哪个旧名消失了」的比较），
 *     **不是**「定档凭据」—— 2026-12-26（t1）起，「新工具是否仍按默认/改名规则处理」只看
 *     `settledToolNames` / `pendingHiddenToolNames`（见 saveOwnershipDecisionState），
 *     所以工具名一被扫到就进历史，也不会再把还没落账的首次状态消耗掉。
 *   ★ 历史仍必须只增不减：工具表变窄（插件被关掉、子代理会话看不到某些工具、
 *     宿主工具表那一轮读窄了）时，名字若从历史里消失，改名比较的基准就跟着丢；
 *     而且「插件关掉再打开」不算新工具（用户 2026-12-08 拍板）。
 *   ⇒ 新一份历史 = 旧历史 ∪ 本次三份来源（tools / hostPackageTools / hostToolNames）。
 *
 * @param {object|null} cached 上一次落盘的载荷（**读回来的那份**；没有就传 null）
 * @param {{tools?:object, hostPackageTools?:object, hostToolNames?:string[]}} observed 本轮看到的
 * @returns {{observed: string[], historyBefore: string[], accumulated: string[]}}
 *        · observed      —— 本轮看到的三份来源的并集（**本轮**的快照）；
 *        · historyBefore —— **到上一轮为止**的历史（改名推断的比较基准）；
 *        · accumulated   —— 本轮结束后的历史 = historyBefore ∪ observed（**只增不减**）。
 */
export function updateToolNameHistory(cached, observed = {}) {
  const src = observed && typeof observed === 'object' ? observed : {};
  const seen = sortedToolNames([
    ...Object.keys(src.tools && typeof src.tools === 'object' ? src.tools : {}),
    ...Object.keys(src.hostPackageTools && typeof src.hostPackageTools === 'object' ? src.hostPackageTools : {}),
    ...(Array.isArray(src.hostToolNames) ? src.hostToolNames : []),
  ]);
  // ★ 「到上一轮为止」的历史 = 缓存里那份（**累积的**）∪ 上次的归属表 ∪ 上次的宿主工具表。
  //   （三份是同一件事的三面：历史管「有没有见过」，归属表管「见过它属于哪个包」，
  //    宿主工具表管那些**认不出归属**的工具。）
  const before = sortedToolNames([
    ...(cached && Array.isArray(cached.knownToolNames) ? cached.knownToolNames : []),
    ...Object.keys((cached && cached.tools && typeof cached.tools === 'object') ? cached.tools : {}),
    ...(cached && Array.isArray(cached.hostToolNames) ? cached.hostToolNames : []),
  ]);
  return { observed: seen, historyBefore: before, accumulated: sortedToolNames([...before, ...seen]) };
}

/**
 * 把「已定档 / 待定隐藏」写回归属缓存（★★ 2026-12-26 t1）。
 *
 * ★ 为什么要有它：`loadOwnership` 只在重新扫描时整份重写缓存；而「新工具按默认/改名规则定档」
 *   发生在会话收窄时（`resolveResidentSelection` → 宿主写回配置之后）。那份状态必须独立落盘：
 *   · 写回配置失败/进程重启 ⇒ `pendingHiddenToolNames` 还在 ⇒ 继续收起并重试，不会变成老工具放回常驻；
 *   · 写回配置成功 ⇒ 名字从待定移到已定档 ⇒ 下一轮不会再写第二次（幂等）。
 * ★ 只改这两个字段，其余载荷（工具表、观测历史、改名推断…）原样保留；原子写。
 * ★ 不碰观测历史：`knownToolNames` 继续只增不减，两者是两份状态。
 *
 * @param {{dataDir?:string, cacheFile?:string, settledToolNames?:string[], pendingHiddenToolNames?:string[],
 *          log?:{warn?:Function}}} opts
 * @returns {{ok:boolean, changed:boolean, file:string, settledToolNames:string[], pendingHiddenToolNames:string[], error?:string}}
 */
export function saveOwnershipDecisionState({ dataDir, cacheFile, settledToolNames, pendingHiddenToolNames, log } = {}) {
  const file = cacheFile || path.join(dataDir || path.join(os.homedir(), '.dsh'), OWNERSHIP_CACHE_FILE);
  const nextSettled = sortedToolNames(Array.isArray(settledToolNames) ? settledToolNames : []);
  const nextPending = sortedToolNames(Array.isArray(pendingHiddenToolNames) ? pendingHiddenToolNames : []);
  const current = readJson(file);
  if (!current || typeof current !== 'object' || Array.isArray(current)) {
    return { ok: false, changed: false, file, settledToolNames: nextSettled, pendingHiddenToolNames: nextPending, error: '归属缓存不存在或读不出来' };
  }
  const same = (key, next) => Array.isArray(current[key])
    && current[key].length === next.length
    && current[key].every((value, index) => value === next[index]);
  if (same('settledToolNames', nextSettled) && same('pendingHiddenToolNames', nextPending)) {
    return { ok: true, changed: false, file, settledToolNames: nextSettled, pendingHiddenToolNames: nextPending };
  }
  const next = {
    ...current,
    decisionStateVersion: DECISION_STATE_VERSION,
    settledToolNames: nextSettled,
    pendingHiddenToolNames: nextPending,
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, changed: true, file, settledToolNames: nextSettled, pendingHiddenToolNames: nextPending };
  } catch (error) {
    const message = String(error && error.message ? error.message : error);
    if (typeof log?.warn === 'function') log.warn(`dsh-tool-visibility: 写归属定档状态失败：${message}`);
    try { fs.unlinkSync(`${file}.tmp-${process.pid}`); } catch { /* 清理失败不掩盖原错 */ }
    return { ok: false, changed: false, file, settledToolNames: nextSettled, pendingHiddenToolNames: nextPending, error: message };
  }
}

/**
 * 插件自己的数据目录 —— `<DSH_HOME>/storages/dsh-tool-visibility`（**不带 profile 子目录**）。
 *
 * ★ 口径必须跟 lib/index.js 的 `resolveDataDir` 一致：
 *   归属缓存 `tool-ownership.json` 就在这儿。名单要从「上次自己采到的宿主工具表」里
 *   取数，就得跟写它的那份代码用**同一个目录**，否则读不到（静默失配的老毛病）。
 *
 * @param {{dataDir?:string, dshHome?:string}} [options]
 * @returns {string}
 */
function resolveOwnershipDataDir(options = {}) {
  const explicit = typeof options?.dataDir === 'string' ? options.dataDir.trim() : '';
  if (explicit) return explicit;
  return path.join(dshHome(options?.dshHome), 'storages', 'dsh-tool-visibility');
}

/**
 * 读「上次自己采到的宿主工具表」—— `<dataDir>/tool-ownership.json` 的 `hostToolNames`。
 *
 * ★ 为什么要有这一路（这是 ops 工具的真正出处）：
 *   `hostToolNames` 是**宿主真的注册着、并且这个代理看得见**的工具名（实测 79 个，
 *   那几个 `前缀_裸名` 式的工具都在里面）。重启插件那份 159 个里**一个这种前缀的都没有**。
 *   所以「自己采」这一路必须**永远都跑**，而且现场采不到时还有这份落盘的兜底。
 *
 * ★ 为什么读缓存而不是只信现场：
 *   现场那份宿主工具视图的可见范围随 scope 变化（有的插件看得到 publication
 *   层的工具，有的看不到）。落盘那份是上一次按**权威口径**采到的，稳。
 *   两边都取、并集 —— 宁可多几个名字（多出来的名字只是「没归到包」），也不能少
 *   （少一个就等于把这个工具收起来，用户再也调不到）。
 *
 * ★ 2026-12-04（task-102）：从已删除的名单模块**逐字搬过来**。
 *   那个模块 479 行里只有这一个函数接在主链路上，其余采集链整体不可达 ⇒ 整个删掉。
 *   搬家只搬这一条链真正需要的部分，**行为一个字不许变**
 *   （搬家前后在 14 种输入下的返回值逐字节比对过，一致）。
 *   文件名常量**复用**本模块已有的 `OWNERSHIP_CACHE_FILE`（同一个值），
 *   不再另定义一份 —— 否则同一个文件名会变成三处定义。
 *
 * @param {{dataDir?:string, dshHome?:string}} [options]
 * @returns {{present:boolean, tools:string[], file:string, reason:string|null}}
 */
export function readPersistedHostToolNames(options = {}) {
  const file = path.join(resolveOwnershipDataDir(options), OWNERSHIP_CACHE_FILE);
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = error?.code ? String(error.code) : String(error?.message || error);
    return { present: false, tools: [], file, reason: `读不到（${code}）` };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const code = error?.code ? String(error.code) : String(error?.message || error);
    return { present: false, tools: [], file, reason: `解析失败（${code}）` };
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.hostToolNames)) {
    return { present: false, tools: [], file, reason: '没有 hostToolNames 数组' };
  }
  const tools = toNameList(parsed.hostToolNames);
  if (tools.length === 0) {
    return { present: false, tools: [], file, reason: 'hostToolNames 是空的' };
  }
  return { present: true, tools, file, reason: null };
}

/**
 * dsh-autorestart 的 plugin-watch.json —— **又一份工具清单**。
 *
 * ★ 「它在不在」怎么判（**不能只看文件** —— 文件可能是上一版留下的陈旧物）：
 *   判据写在这个函数里，用**两个信号**：
 *     ① 文件信号：文件在不在、能不能解析、tools 是不是数组；
 *     ② 插件信号：dsh-autorestart 在不在当前 profile 的**启用名单**里。
 *   两个信号都成立 ⇒ present=true ⇒ **退避**（自己不写重复文件）。
 *   插件不在（文件是陈旧物）或文件不可用 ⇒ present=false ⇒ **自己造一份**。
 *
 * @param {{dshHome?:string, enabledPlugins?:Set<string>|string[]}} opts
 * @returns {{present:boolean, usable:boolean, tools:string[], file:string, reason:string|null}}
 */
export function readAutorestartWatch(opts = {}) {
  const home = opts.dshHome || dshHome();
  const file = path.join(home, 'storages', 'dsh-autorestart', 'plugin-watch.json');
  const enabled = opts.enabledPlugins instanceof Set
    ? opts.enabledPlugins
    : new Set(Array.isArray(opts.enabledPlugins) ? opts.enabledPlugins : []);
  const pluginEnabled = enabled.size === 0 ? null : enabled.has('dsh-autorestart');
  let parsed = null;
  let fileOk = false;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    fileOk = !!(parsed && Array.isArray(parsed.tools));
  } catch { fileOk = false; }
  const present = fileOk && pluginEnabled !== false;
  return {
    present,
    usable: present,
    tools: present ? normalizeToolNameList(parsed.tools) : [],
    file,
    reason: present ? null
      : (pluginEnabled === false ? 'dsh-autorestart 插件不在启用名单里 ⇒ 那份文件是陈旧物' : '没有可用的 plugin-watch.json'),
  };
}

/**
 * 自己造一份同构快照（**仅当 dsh-autorestart 那份不能用时**）。
 * @param {{dataDir:string, tools:string[], packages?:string[], clientModules?:string[]}} opts
 * @returns {{file:string, written:boolean, count:number, error:string|null}}
 */
export function writeOwnToolWatch(opts = {}) {
  const dataDir = opts.dataDir || path.join(os.homedir(), '.dsh', 'storages', 'dsh-tool-visibility');
  const file = path.join(dataDir, 'tool-watch.json');
  const payload = {
    at: Date.now(),
    tools: [...(opts.tools || [])].sort(),
    clientModules: [...(opts.clientModules || [])].sort(),
    packages: [...(opts.packages || [])].sort(),
  };
  const tmp = file + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
    return { file, written: true, count: payload.tools.length, error: null };
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* 清理失败无所谓 */ }
    return { file, written: false, count: 0, error: String(error && error.message ? error.message : error) };
  }
}

/**
 * 汇总「当前事实」+ 启用插件名单。
 * @param {{enabledPlugins?:Set<string>|string[], env?:object}} opts
 */
export function currentOwnerEnv(opts = {}) {
  if (opts.env && typeof opts.env === 'object') {
    const env = opts.env;
    // ★ enabledPlugins 可以在 env 里给，也可以单独传（两个都给时 env 优先）。
    const raw = env.enabledPlugins !== undefined ? env.enabledPlugins : opts.enabledPlugins;
    const enabled = raw instanceof Set
      ? raw
      : new Set(Array.isArray(raw) ? raw : []);
    // ★ 第四路来源（task-76）：「本插件自己那份宿主工具视图看到的那一份」
    //   （口径由 lib/host-tools.js 统一：老宿主 view / 新宿主注册表 getAll）。
    //   它**只加不改** —— 只往并集里添名字，判据方向一动不动。
    const own = env.ownTools !== undefined ? env.ownTools : opts.ownTools;
    // ★ **复制**一份再并 —— 不许就地改调用方传进来的 Set
    //   （那个 Set 可能就是 ownerHostEnv() 的 memo，就地改会把上一轮的 ownTools
    //     漏进下一轮，并集条数也会越滚越大）。
    const hostTools = new Set(env.hostTools instanceof Set ? env.hostTools : (env.hostTools || []));
    for (const n of normalizeToolNameList(own)) hostTools.add(n);
    return {
      enabledPlugins: enabled,
      profilePlugins: env.profilePlugins || [],
      hostPackages: env.hostPackages || [],
      hostTools,
      // ★ hostTableAvailable 仍然**只由注册表决定** —— ownTools 只是「多知道几个名字」，
      //   不是「拿到了能判存亡的表」。表读不到时依然走「未核验、不丢弃」那条路。
      hostTableAvailable: env.hostTableAvailable !== false,
      hostPackageError: env.hostPackageError || null,
      hostPackageDiag: env.hostPackageDiag || '',
      hostPackagesKnown: env.hostPackagesKnown !== false,
      profileKnown: env.profileKnown !== false,
      watch: env.watch || null,
    };
  }
  const host = ownerHostEnv();
  const enabled = opts.enabledPlugins instanceof Set
    ? opts.enabledPlugins
    : new Set(Array.isArray(opts.enabledPlugins)
      ? opts.enabledPlugins
      : host.packages.filter((p) => p.enabled !== false).map((p) => p.name));
  // ★ 第四路来源（task-76）：本插件自己那份宿主工具视图看到的那一份。
  //   不同插件能看到的范围不一样（宿主的工具视图按 scope 走，
  //   「scope」是**看的人**，不是全局视图）—— 所以「全局视图」不是全量，
  //   只有把「自己看到的」也并进来，才不会把别人的工具误判成「已删除」。
  const ownTools = new Set(host.hostTools);
  for (const n of normalizeToolNameList(opts.ownTools)) ownTools.add(n);
  return {
    enabledPlugins: enabled,
    profilePlugins: host.profilePlugins,
    hostPackages: host.hostPackages,
    hostTools: ownTools,
    // ★ 仍然只由注册表决定（ownTools 不把它变成 true）。
    hostTableAvailable: host.hostTableAvailable,
    hostPackageError: host.hostPackageError,
    hostPackageDiag: host.hostPackageDiag || '',
    hostPackagesKnown: host.hostPackagesKnown !== false,
    profileKnown: host.profileKnown !== false,
    watch: host.watch || null,
  };
}

/**
 * 读归属缓存，**每一条都用当前事实核对**。
 *
 * ★ 判定顺序（2026-12-02，task-74）：
 *   0. 读不到启用插件名单（enabledPlugins 为空）⇒ **整份作废**（禁止 fail-open）；
 *   1. 环境指纹对不上（宿主升级 / 插件增删改版本）⇒ **整份作废重记**；
 *   2. 逐条核对：
 *      · scope='profile'  ⇒ owner 还在启用列表里 **且** 这个工具名**当前还在宿主工具表里**；
 *      · scope='external' ⇒ owner 还在**当前宿主自带包清单**里。
 *     任一条不满足 ⇒ 丢弃。
 *
 * @param {{dataDir?:string, enabledPlugins?:Set<string>|string[], env?:object, log?:object}} opts
 * @returns {{owners:Record<string,{owner:string,scope:string}>, generatedAt:string|null,
 *            covered:number, dropped:number, file:string, error:string|null,
 *            fingerprint:object, invalidated:boolean, reason:string|null,
 *            hostTableAvailable:boolean}}
 */
export function loadOwnerCache(opts = {}) {
  const dataDir = opts.dataDir || path.join(os.homedir(), '.dsh');
  const file = path.join(dataDir, OWNER_CACHE_FILE);
  const env = currentOwnerEnv(opts);
  const fingerprint = computeOwnerEnvFingerprint({
    hostPackages: env.hostPackages,
    profilePlugins: env.profilePlugins,
    // ★ known 标记必须一起传 —— 不传的话默认全是「已知」，
    //   下面「环境不全就不写」那道闸就**永远不生效**（我自己踩过：
    //   环境不全的进程照样把真机缓存覆盖了）。
    hostPackagesKnown: env.hostPackagesKnown !== false,
    profileKnown: env.profileKnown !== false,
  });
  const base = {
    owners: {}, generatedAt: null, covered: 0, dropped: 0, unverified: 0,
    file, error: null,
    fingerprint, invalidated: false, reason: null,
    hostTableAvailable: env.hostTableAvailable,
    // ★ 宿主包定位的**完整报告**（每个候选的实际值 + 命中情况）。
    //   它落在 hostPackageError 这个通道上，是因为 runtime.json 的 diagnose 里
    //   只有 hostPackageError / hostPackagesKnown 能带宿主包定位的信息
    //   （lib/index.js 是别人的写区，本单不能碰）。
    //   **有没有错看 hostPackagesKnown**；这个字段带的是「报告」，不是「错误」。
    hostPackageError: env.hostPackageDiag || env.hostPackageError || null,
    hostPackageDiag: env.hostPackageDiag || '',
    hostPackagesKnown: env.hostPackagesKnown !== false,
  };

  // ★ 读不到启用名单 ⇒ 整份作废（**不 fail-open**）。
  if (!env.enabledPlugins || env.enabledPlugins.size === 0) {
    return {
      ...base,
      invalidated: true,
      reason: '读不到启用的插件名单（enabledPlugins 为空）⇒ 整份缓存作废，不放行任何旧归属',
    };
  }

  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch {
    return { ...base, reason: '还没有缓存文件（第一次启动）' };
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (error) {
    return {
      ...base, invalidated: true,
      reason: '缓存文件不是合法 JSON ⇒ 整份作废：' + String(error && error.message ? error.message : error),
    };
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.owners || typeof parsed.owners !== 'object') {
    return { ...base, invalidated: true, reason: '缓存文件结构不对 ⇒ 整份作废' };
  }

  // ★ 指纹对不上 ⇒ 整份作废重记（环境变了：宿主升级 / 插件增删或改版本）。
  const cachedFingerprint = parsed.fingerprint && typeof parsed.fingerprint === 'object'
    ? parsed.fingerprint : null;
  const fpParts = [
    { key: 'hostPackages', known: fingerprint.known && fingerprint.known.hostPackages },
    { key: 'profilePlugins', known: fingerprint.known && fingerprint.known.profilePlugins },
  ];
  let mismatch = null;
  let compared = 0;
  for (const part of fpParts) {
    if (!part.known) continue;                 // ★ 读不到 ⇒ 不拿它比
    compared += 1;
    const cachedList = cachedFingerprint[part.key];
    if (!Array.isArray(cachedList)) { mismatch = part.key + '（缓存里没有这一项）'; break; }
    const now = fingerprint[part.key] || [];
    if (cachedList.join('\n') !== now.join('\n')) { mismatch = part.key; break; }
  }
  if (mismatch) {
    return { ...base, invalidated: true, reason: '环境指纹的 ' + mismatch + ' 对不上 ⇒ 整份缓存作废重记' };
  }
  if (compared === 0) {
    // ★ 一项都比不了（这份环境什么都读不到）⇒ **不能判死**，也不能当「没变」——
    //   走「未核验」那条路：保留条目，标明这一轮核对不了。
    const kept = parsed.owners && typeof parsed.owners === 'object' ? parsed.owners : {};
    return {
      ...base, owners: kept, covered: Object.keys(kept).length, unverified: Object.keys(kept).length,
      generatedAt: typeof parsed.generatedAt === 'string' ? parsed.generatedAt : null,
      reason: '环境指纹这一项都没读到（读不到 ≠ 变了）⇒ 本轮按「未核验」处理，归属沿用',
    };
  }

  const owners = {};
  const reasons = [];
  let dropped = 0;
  let unverified = 0;
  // ★★ **归属名校验**（task-78）：owner 必须是一个**真实存在的东西**，
  //   否则（`scope` / `tool-fs` 这种半截名）**不许**当成归属。
  //   合法 owner 只有三种：① 当前启用的插件 ② 真实的宿主包名 ③ 我们的「宿主」标记。
  //   ★ **不补任何名单/映射表** —— 判据就是这两个既有来源。
  const known = {
    enabledPlugins: env.enabledPlugins instanceof Set ? env.enabledPlugins : new Set(),
    hostPackages: Array.isArray(env.hostPackages) ? env.hostPackages : [],
    hostPackagesKnown: env.hostPackagesKnown !== false,
  };
  for (const [tool, value] of Object.entries(parsed.owners)) {
    if (typeof tool !== 'string' || !tool) continue;
    const owner = value && typeof value === 'object' ? value.owner : value;
    if (typeof owner !== 'string' || !owner) continue;
    const storedScope = value && value.scope === 'external' ? 'external' : 'profile';
    // ★ **归属名先校验**（不是先看 scope）：
    //   校验不过 ⇒ 这一层**算不出归属**（**不算丢**：工具还在，后面几层还能再算），
    //   归「未核对」，**不显示错的名字**。
    if (!isKnownOwnerName(owner, known)) {
      unverified += 1;
      reasons.push(tool + '←' + owner + '（归属名**不是真实存在的包** ⇒ 不采用，按「未核对」处理）');
      continue;
    }
    // ★ **归属的「身份」按事实定，不按缓存里那个 scope 字段定**：
    //   存下来的 scope 可能是**旧的**（插件当时被禁用 ⇒ 记成 external；
    //   后来又启用了 ⇒ 字段没跟着更新）。按事实重新判：
    //     · owner 在**当前启用名单**里 ⇒ 它是个 profile 插件（走 profile 的判据）
    //     · 否则 ⇒ 它是宿主自带包（走 external 的判据）
    const scope = known.enabledPlugins.has(owner) ? 'profile' : 'external';
    if (scope === 'profile') {
      if (!env.enabledPlugins.has(owner)) {
        dropped += 1;
        reasons.push(tool + '←' + owner + '（插件已不在启用列表）');
        continue;
      }
      // ★ 工具名现在还在不在宿主工具表里 —— 插件改了工具名/删了工具时丢弃。
      // ★★ 但「表读不到」（hostTableAvailable=false）**不等于**「工具没了」：
      //     读不到时**不丢**，只标「未核验」（unverified）。
      //     否则表一读不到，整个缓存层对 profile 插件集体失效 ——
      //     跨重启后那类工具又掉常驻（那是回归，不是修复）。
      if (env.hostTableAvailable) {
        if (!env.hostTools.has(tool)) {
          dropped += 1;
          reasons.push(tool + '←' + owner + '（宿主工具表〔主代理纪元 ∪ 子代理并集〕里没有这个工具名）');
          continue;
        }
      } else {
        unverified += 1;
      }
    } else {
      // ★ 宿主自带包：owner 必须在**当前**宿主包清单里（宿主升级改名/下线就丢）。
      // ★★ 但「宿主包清单**未知**」（定位不到宿主打包文件 / 读到 0 个包）
      //     **不等于**「这个包没了」—— 读不到时**不许丢**，标「未核验」，归属沿用。
      //     否则一个环境不全的进程会把 external 归属整片判死
      //     （实测：宿主重启后 hostPackages 读成 0 ⇒ 113 条 external 全被判「已删除」）。
      if (!env.hostPackagesKnown) {
        unverified += 1;
        reasons.push(tool + '←' + owner + '（宿主包清单未知 ⇒ 沿用归属，未核验）');
        owners[tool] = { owner, scope };
        continue;
      }
      if (!env.hostPackages.includes(owner)) {
        dropped += 1;
        reasons.push(tool + '←' + owner + '（当前宿主已无这个包）');
        continue;
      }
    }
    owners[tool] = { owner, scope };
  }
  const parts = [];
  if (dropped > 0) {
    parts.push('丢弃 ' + dropped + ' 条：' + reasons.slice(0, 8).join('；'));
  }
  if (unverified > 0) {
    parts.push('另有 ' + unverified + ' 条归属**未核验**'
      + '（宿主工具表读不到、或归属名不是真实存在的包 ⇒ 这一轮核对不了，不作废；工具还在，归属**未核对**）');
  }
  return {
    ...base,
    owners,
    covered: Object.keys(owners).length,
    dropped,
    unverified,
    generatedAt: typeof parsed.generatedAt === 'string' ? parsed.generatedAt : null,
    reason: parts.length > 0 ? parts.join('｜') : null,
  };
}

/**
 * 写归属缓存（原子写：先写临时文件再改名），并**记下环境指纹**。
 * @param {{dataDir?:string, owners:Record<string,{owner:string,scope:string}>, env?:object, log?:object}} opts
 * @returns {{file:string, count:number, generatedAt:string, error:string|null, fingerprint:object}}
 */
/**
 * 读现有缓存文件里的条目（**只读**；读不到就当空）。
 * @param {string} file
 * @returns {Record<string,{owner:string,scope:string}>}
 */
function readExistingOwners(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed.owners !== 'object' || !parsed.owners) return {};
    const out = {};
    for (const [k, v] of Object.entries(parsed.owners)) {
      if (typeof k !== 'string' || !k) continue;
      const owner = v && typeof v === 'object' ? v.owner : v;
      if (typeof owner !== 'string' || !owner) continue;
      out[k] = { owner, scope: v && v.scope === 'external' ? 'external' : 'profile' };
    }
    return out;
  } catch { return {}; }
}

/**
 * 「这个名字是不是真的存在」——归属名校验（2026-12-02，task-78）。
 *
 * ★ 核心：**算出来的归属必须是一个「真实存在的东西」**，否则就当没算出来。
 *   实测真机缓存里出现过 `scope`（根本不是任何东西的名字）、
 *   `tool-fs` / `tool-agent-team` / `tool-goal`（缺前缀的半截名）——
 *   那是宿主给自带工具包起的**内部短名**，被当成了包名。
 *
 * ★ 合法 owner 只有三种（**不补任何名单/映射表**，只用这两个真实来源）：
 *   ① 当前启用的插件名（profile 插件）
 *   ② 真实的宿主包名（在宿主包清单里）
 *      —— **清单读不到时这条跳过**：读不到的那份清单既不能证明、也不能否证任何名字，
 *         所以「来源不明」的名字一律**不算归属**（落到未核对，而不是显示一个可能错的名字）。
 *   ③ 我们自己的「宿主」标记（HOST_OWNED_PACKAGE）—— 这是有意的标记，不是名字。
 *
 * @param {unknown} owner
 * @param {{enabledPlugins?:Set<string>|Iterable<string>, hostPackages?:Set<string>|Iterable<string>,
 *          hostPackagesKnown?:boolean}} ctx
 * @returns {boolean} 这个 owner 是不是一个真实存在的名字
 */
export function isKnownOwnerName(owner, ctx = {}) {
  if (typeof owner !== 'string') return false;
  const name = owner.trim();
  if (!name) return false;
  if (name === HOST_OWNED_PACKAGE) return true;
  const enabled = ctx.enabledPlugins instanceof Set
    ? ctx.enabledPlugins
    : new Set(Array.isArray(ctx.enabledPlugins) ? ctx.enabledPlugins : []);
  if (enabled.has(name)) return true;
  // ★ 宿主包清单读不到 ⇒ 这一条**跳过**（不许因此把一个真名字判无效，
  //   但也不许拿它去**证明**任何名字）。
  if (ctx.hostPackagesKnown === false) return false;
  const host = ctx.hostPackages instanceof Set
    ? ctx.hostPackages
    : new Set(Array.isArray(ctx.hostPackages) ? ctx.hostPackages : []);
  return host.has(name);
}

/**
 * 把「当前环境里真实存在的包名」这件事整理成校验用的上下文。
 * @param {object} env ownerHostEnv() 的结果
 * @returns {{enabledPlugins:Set<string>, hostPackages:Set<string>, hostPackagesKnown:boolean}}
 */
export function knownOwnerContext(env = {}) {
  // ★ 优先用调用方**明确给**的启用名单；没有才从已安装包列表里推。
  const explicit = env.enabledPlugins instanceof Set
    ? env.enabledPlugins
    : new Set(Array.isArray(env.enabledPlugins) ? env.enabledPlugins : []);
  const packages = Array.isArray(env.packages) ? env.packages : [];
  const enabledPlugins = explicit.size > 0
    ? explicit
    : new Set(packages.filter((p) => p && p.enabled !== false && typeof p.name === 'string').map((p) => p.name));
  return {
    enabledPlugins,
    hostPackages: new Set(Array.isArray(env.hostPackages) ? env.hostPackages : []),
    hostPackagesKnown: env.hostPackagesKnown !== false,
  };
}

/**
 * 过滤掉「owner 不是真实存在的名字」的条目。
 * ★ 被过滤掉的**工具不丢**：它们只是这一层算不出归属，
 *   后面还有「扫源码 / 宿主包 / 宿主牌子」几层可以再算 —— 算不出来就是未核对。
 *
 * @param {Record<string,{owner?:string,scope?:string}>} entries
 * @param {{enabledPlugins?:Set<string>|Iterable<string>, hostPackages?:Set<string>|Iterable<string>,
 *          hostPackagesKnown?:boolean}} ctx
 * @returns {{owners:Record<string,{owner:string,scope:string}>, invalid:{tool:string,owner:string|null}[], invalidCount:number}}
 */
export function sanitizeOwnerEntries(entries, ctx = {}) {
  const owners = {};
  const invalid = [];
  for (const [tool, value] of Object.entries(entries || {})) {
    if (typeof tool !== 'string' || !tool) continue;
    const owner = value && typeof value === 'object' ? value.owner : value;
    const scope = value && typeof value === 'object' && value.scope === 'external' ? 'external' : 'profile';
    if (!isKnownOwnerName(owner, ctx)) {
      invalid.push({ tool, owner: typeof owner === 'string' ? owner : null });
      continue;
    }
    owners[tool] = { owner: String(owner).trim(), scope };
  }
  return { owners, invalid, invalidCount: invalid.length };
}

export function saveOwnerCache(opts = {}) {
  const dataDir = opts.dataDir || path.join(os.homedir(), '.dsh');
  const file = path.join(dataDir, OWNER_CACHE_FILE);
  const owners = opts.owners && typeof opts.owners === 'object' ? opts.owners : {};
  const env = currentOwnerEnv(opts);
  const fingerprint = computeOwnerEnvFingerprint({
    hostPackages: env.hostPackages,
    profilePlugins: env.profilePlugins,
  });
  // ★ **环境不全就不写**：宿主包清单/插件清单读不到时，我们手里的视图是**残缺的**，
  //   写出去会把别的好数据盖掉（实测踩过：一个环境不全的自检脚本把真机缓存从 10 条写成 5 条）。
  //   「读不到」⇒ **不作数**（不写），不是「当成没有」。
  if (fingerprint.known && (fingerprint.known.hostPackages === false || fingerprint.known.profilePlugins === false)) {
    const missing = [
      fingerprint.known.hostPackages === false ? '宿主包清单' : null,
      fingerprint.known.profilePlugins === false ? '插件清单' : null,
    ].filter(Boolean).join('、');
    return { file, count: 0, generatedAt: null, error: null, fingerprint, skipped: true,
      reason: '环境不全（' + missing + ' 读不到）⇒ 本轮不写缓存（残缺视图不许覆盖已有数据）' };
  }
  // ★★ **合并语义**：写出去的是「已有 ∪ 本次」，**绝不覆盖**。
  //   同 key 时以**本次**的 owner 为准（同一次运行里看到的更可信），
  //   但**本次没看到的 key 一个都不许删** ——
  //   删除只由 loadOwnerCache 的失效判据来做（那是经过核对的删除），
  //   不能由一次不完整的写入顺手删掉。
  const existing = readExistingOwners(file);
  const base = (opts.validatedOwners && typeof opts.validatedOwners === 'object')
    ? opts.validatedOwners
    : existing;
  const merged = { ...base };
  for (const [k, v] of Object.entries(owners)) merged[k] = v;
  const existingCount = Object.keys(existing).length;
  const seenCount = Object.keys(owners).length;
  const mergedCount = Object.keys(merged).length;
  // ★ 本次看到的东西明显比已有少 ⇒ 喊出来（残缺视图要让人看见）。
  const thin = existingCount > 0 && seenCount < existingCount / 2
    ? '本次只看到 ' + seenCount + ' 个工具（已有 ' + existingCount + ' 个）⇒ 本次视图偏残缺，已按合并语义保留原有条目'
    : null;

  // ★★ **写出去之前再校验一次归属名**（task-78）：
  //   合并语义会把「已有」的条目也带进来 —— 那些旧条目里可能存着
  //   `scope` / `tool-fs` 这种**不是真实存在的名字**（老版本写进去的）。
  //   不许它们继续躺在文件里 ⇒ 校验不过的**剔掉**（算「未核对」，工具不丢）。
  const writeKnown = knownOwnerContext(env);
  const writeSanitized = sanitizeOwnerEntries(merged, writeKnown);
  const invalidCount = writeSanitized.invalidCount;
  if (invalidCount > 0) {
    const names = [...new Set(writeSanitized.invalid.map((x) => x.owner).filter(Boolean))].slice(0, 5);
    opts.log?.warn?.('dsh-tool-visibility: 归属缓存里有 ' + invalidCount
      + ' 条归属名不是真实存在的包（' + names.join('、') + '）⇒ 已剔掉，不写进文件');
  }
  const finalOwners = writeSanitized.owners;

  const generatedAt = new Date().toISOString();
  const payload = { version: OWNER_CACHE_VERSION, generatedAt, fingerprint, owners: finalOwners };
  const tmp = file + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
    return { file, count: Object.keys(finalOwners).length, mergedFrom: existingCount, seen: seenCount,
      generatedAt, error: null, fingerprint, thin, invalid: invalidCount };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 清理失败无所谓 */ }
    return { file, count: 0, generatedAt, error: String(e && e.message ? e.message : e), fingerprint };
  }
}

// ★★★ 2026-12-14（t10，复核 F1）：抬到 4 —— 载荷里多了两份新东西
//   （「工具→包」的累积映射 + 已安装清单）⇒ 老缓存缺这两份 ⇒ 抬版本让它们重算一次。
export const OWNERSHIP_CACHE_VERSION = 4;

/**
 * ★★★ 2026-12-26（t13）：定档状态载荷的版本标记 —— 区分「新字段存在」与「旧载荷真的缺字段」。
 *   · 新代码写出的载荷带 `decisionStateVersion: 1`（loadOwnership 重扫继承、saveOwnershipDecisionState 落盘）；
 *   · 既有缓存版本号 OWNERSHIP_CACHE_VERSION 保持不变（不因新字段强制整份重算旧缓存）；
 *   · 判定层只在 `settledToolNames` / `pendingHiddenToolNames` 两个字段**都真的缺失**时按旧口径迁移一次；
 *     显式空数组（含 `decisionStateVersion: 1` 的空集）是真实空集，不再用观测历史兜底。
 */
export const DECISION_STATE_VERSION = 1;

/** verdict：启用中且扫到注册 ⇒ 归属成立。 */
export const VERDICT_OWNER = 'owner';
/** verdict：装了但没接进宿主树 ⇒ 指向它的兜底映射作废。 */
export const VERDICT_ABSENT = 'absent';
/** verdict：扫不动 / 没装 ⇒ 说不好，交给静态兜底。 */
export const VERDICT_UNKNOWN = 'unknown';

const DEFAULTS = Object.freeze({
  maxFilesPerPackage: 800,
  maxFileBytes: 4 * 1024 * 1024,
  maxDepth: 6,
});

/* ────────────────────────────── 小工具 ────────────────────────────── */

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// crypto 是 ESM 里没有顶层 require 的模块，这里用静态 import 更干净。
import { createHash } from 'node:crypto';

/**
 * 原子写 JSON：先写 .tmp 再 rename。写失败只 warn，**不许抛错**。
 * @param {string} file
 * @param {unknown} value
 * @param {{warn?: (m: string) => void}} [log]
 */
export function writeJsonAtomic(file, value, log) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    const warn = typeof log?.warn === 'function' ? log.warn : () => {};
    warn(`dsh-tool-visibility: 写 ${file} 失败（已忽略）：${String(error)}`);
  }
}

/* ────────────────────── ① 启用中的包清单 ────────────────────── */

/**
 * 从宿主清单条目里读出「启用 / 关闭」。
 *
 * 口径**只有一个**：宿主给的 `enabled` 字段（与 lib/settings-page.js 的
 * selectEnabledPackages 完全一致 —— 那边是客户端通道，这边是同一个口径）。
 *
 *   - `enabled === false` → 关掉；
 *   - `enabled` 缺失 / 不是 false → 当成启用（老宿主没这字段时宁可多算）。
 *
 * @param {unknown[]} [entries] 宿主清单条目
 * @returns {Map<string, boolean>} 包名 → enabled
 */
export function inventoryEnabledMap(entries) {
  const map = new Map();
  const list = Array.isArray(entries) ? entries : [];
  for (const entry of list) {
    const id = String(entry?.moduleName || entry?.entryId || '').trim();
    if (!id || map.has(id)) continue;
    map.set(id, entry?.enabled !== false);
  }
  return map;
}

/**
 * 算出「本机装了哪些包 + 每个包当前启用没有」。
 *
 * 启用判定有两条路，**宿主清单优先**：
 *   ① 宿主清单（inventory）—— 权威（settings-page.js 那边就是这么用的）；
 *   ② 宿主的 patch 层（profile / bundle 的 cordis.patch.yml）——
 *      服务端拿不到 ctx.remote.pluginInventory 时的等价口径，
 *      与 scripts/scan-package-tools.mjs 用的是**同一份**实现（lib/tool-scan.js）。
 *
 * @param {{nodeModules:string, inventory?:unknown[]}} opts
 * @returns {{packages:{name:string,dir:string,version:string,enabled:boolean,state:string,reason:string}[],
 *            nodeModules:string, notes:string[], degraded:boolean}}
 */
export function resolveInstalledPackages({ nodeModules, inventory } = {}) {
  const notes = [];
  const nm = nodeModules ? path.resolve(nodeModules) : '';
  if (!nm) {
    return { packages: [], nodeModules: '', notes: ['没给 node_modules'], degraded: true };
  }
  const installed = listPackages(nm);
  if (installed.length === 0) {
    notes.push('node_modules 下没枚举到任何包：' + nm);
    return { packages: [], nodeModules: nm, notes, degraded: true };
  }

  const invMap = inventoryEnabledMap(inventory);
  let enabledInfo = null;
  try {
    enabledInfo = resolveEnabledPlugins({ nodeModules: nm }, installed);
  } catch (error) {
    notes.push('解析 patch 层失败（' + String(error) + '）：启用判定退回「装了就当启用」');
  }

  const packages = installed.map((pkg) => {
    const pkgJson = readJson(path.join(pkg.dir, 'package.json'));
    const version = typeof pkgJson?.version === 'string' ? pkgJson.version : '';
    let state = 'unknown';
    let reason = '没查到启用信息';
    if (invMap.has(pkg.name)) {
      state = invMap.get(pkg.name) ? 'enabled' : 'disabled';
      reason = '宿主清单说 ' + (state === 'enabled' ? '启用' : '关掉');
    } else if (enabledInfo) {
      const st = packageState(pkg.name, enabledInfo);
      state = st.state;
      reason = st.reason;
    } else {
      state = 'enabled';
      reason = '拿不到启用信息：装了就当启用（宁可多算，不藏工具）';
    }
    return {
      name: pkg.name,
      dir: pkg.dir,
      version,
      enabled: state === 'enabled',
      state,
      reason,
    };
  });

  return { packages, nodeModules: nm, notes, degraded: false };
}

/**
 * **当前这一轮**装着的包名清单（现场扫 + 短 TTL 缓存）。
 *
 * ★★★ 2026-12-14（t12，真机实测）：这份清单**必须只认当前**。
 *   以前设置路由拿的是「本轮 ∪ 落盘那份」⇒ **曾经装过的包永远算「已安装」**
 *   ⇒ 幽灵剪枝那条判据（归属包不在已安装清单里）**永远不成立**
 *   ⇒ 插件被**卸载**之后它的工具永远留在页面上
 *   （真机：dsh-harness-one 卸了，feishu_doc_read / feishu_doc_write 还在载荷里）。
 *   这跟当初「累积表只增不减」是**同一个病**，只是搬到了上一层。
 *
 * ★ 现场扫一次要几十毫秒（读每个包的 package.json + 解析 patch 层）⇒ **短 TTL 缓存**
 *   （默认 10 秒）：卸载后最多 10 秒就能被看见，不会每次 GET 都付这个钱。
 *   ★ 扫不到 / 读不出包清单 ⇒ **返回空数组** ⇒ 调用方按 fail-open 处理
 *     （不按「不在清单里」剪 —— 宁可少剪，也不误杀真工具）。
 *
 * @param {{ttlMs?: number, force?: boolean}} [options]
 * @returns {string[]} 当前装着的包名（读不到 ⇒ 空数组）
 */
let liveInstalledCache = { at: 0, names: [] };
export function liveInstalledPackageNames(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : 10 * 1000;
  const now = Date.now();
  if (options.force !== true && liveInstalledCache.names.length > 0 && (now - liveInstalledCache.at) <= ttlMs) {
    return liveInstalledCache.names;
  }
  let names = [];
  try {
    const located = locateProfileDir();
    if (located && located.nodeModules) {
      const installed = resolveInstalledPackages({ nodeModules: located.nodeModules });
      if (!installed.degraded && Array.isArray(installed.packages) && installed.packages.length > 0) {
        names = installed.packages
          .map((pkg) => (pkg && typeof pkg.name === 'string' ? pkg.name : ''))
          .filter(Boolean)
          .sort();
      }
    }
  } catch {
    names = [];   // ★ 读不到 ⇒ 空 ⇒ 调用方 fail-open（不剪）
  }
  liveInstalledCache = { at: now, names };
  return names;
}

/* ────────────────────── ② 扫源码算归属 ────────────────────── */

/**
 * 从一个**工具名**里取「能当族前缀」的那一段（最后一个 `_` 之前，**含** `_`）。
 *
 * ★ 门槛直接复用 lib/tool-scan.js 的 {@link NAME_PREFIX_RE} —— 全仓只有一套
 *   「什么算前缀」的判断，扫描侧与推断侧不会各说各话。
 * ★ 没有 `_` 的名字（`skill` / `workflow`）⇒ 没有前缀 ⇒ 返回 null，**不猜**。
 *
 * @param {string} name
 * @returns {string|null}
 */
export function toolNamePrefix(name) {
  const s = typeof name === 'string' ? name : '';
  const cut = s.lastIndexOf('_');
  // `_foo` / `x_` 这种切出来没有意义的，一律不要（前缀至少要有一个字符再跟 `_`）。
  if (cut <= 0) return null;
  const prefix = s.slice(0, cut + 1);
  return NAME_PREFIX_RE.test(prefix) ? prefix : null;
}

/**
 * ⑥ **唯一映射推断**：拿「已经认领成功的同族工具」反推「这个前缀属于哪个包」，
 *    再把这个前缀下**还没归属**的工具补给它 —— **只认唯一映射**。
 *
 * ## 为什么要这一轮（2026-12-14，t16；用户报的「分组错乱」第 3 条）
 *
 *   有一类工具的名字**是字面量**，但注册点隔了一层（`const tool = defineTool({name:'x'})`
 *   写在一个闭包里，后文 `ctx.tools.register(tool)`）—— 静态扫描的「紧邻形状」正则
 *   看不见它 ⇒ 那个工具没有归属 ⇒ 设置页落进「独立工具」组，和真正孤立的工具混在一起。
 *   实测真机：`timeline_tasks` 就是这样（同族的 `timeline_pull/read/reply/tree` 都认得出
 *   属于 `@deepseek-ai/dsh-timeline`，只有它落单）。
 *
 *   ⇒ 证据就在**已经算出来的归属**里：`timeline_` 这个前缀只被 `dsh-timeline` 用过
 *     ⇒ `timeline_tasks` 也是它的。这是**推断**，不是手抄，也不是猜 ——
 *     映射表是每次运行时由磁盘上的真实归属现算的，装个新插件它自己就变。
 *
 * ## 为什么**只认唯一映射**（这条是硬规矩）
 *
 *   同一个前缀被**两个及以上**的包用过 ⇒ 前缀说明不了归属（`web_` 可能是 A 也可能是 B）
 *   ⇒ **一个都不补**，让它们照旧按「认不出」处理。宁可少认，不可乱认：
 *   认错了会把工具塞进别人的包里（用户看到的包名是错的，还查不出来为什么）。
 *
 * ## 三条不许碰
 *
 *   ① 已经有归属的（profile 字面量 / 宿主自带包字面量 / 前缀认领）—— **一个都不动**；
 *   ② 已知运行时发布者自己声明的工具名（`reservedTools`）—— 那是硬证据，推断不许盖；
 *   ③ 宿主工具表里没有的名字 —— 不存在的东西不推断（不造工具）。
 *
 * @param {{tools:object, toolOwner:Map, packageTools:object, verdicts:object,
 *          diagnostics:Array, hostTools:Set<string>|null,
 *          hostPackageTools:object, hostPrefixes?:Map<string,string[]>|Record<string,string[]>,
 *          reservedTools?:Set<string>}} p
 * ★ 导出理由：自检要能**直接喂夹具**验证「歧义不补 / 保留名不盖」这两条硬规矩
 *   （它们在生产路径上很难造出来）。生产调用点只有 computeOwnership 里那两处。
 * @returns {{claimed:number, ambiguousPrefixes:Map<string,string[]>, byPackage:Map<string,string[]>}}
 */
export function applyUniquePrefixInference(p) {
  const {
    tools, toolOwner, packageTools, verdicts, diagnostics,
    hostTools, hostPackageTools, hostPrefixes, reservedTools,
  } = p;
  const out = { claimed: 0, ambiguousPrefixes: new Map(), byPackage: new Map() };
  if (!hostTools) return out;
  // ★ 池子：前缀 → 用过它的包名集合。**只从已经认领成功的结果**里建 ——
  //   这张表就是「磁盘上的事实」，不是手写名单。
  /** @type {Map<string, Set<string>>} */
  const prefixOwners = new Map();
  const note = (name, pkg) => {
    if (typeof name !== 'string' || !name) return;
    if (typeof pkg !== 'string' || !pkg || pkg === HOST_OWNED_PACKAGE) return;
    const prefix = toolNamePrefix(name);
    if (!prefix) return;
    let set = prefixOwners.get(prefix);
    if (!set) { set = new Set(); prefixOwners.set(prefix, set); }
    set.add(pkg);
  };
  for (const [name, pkg] of Object.entries(tools)) note(name, pkg);
  for (const [name, pkg] of Object.entries(hostPackageTools || {})) note(name, pkg);
  if (prefixOwners.size === 0) return out;
  // ★ 「这个包名属于宿主那一侧吗」—— 决定补进哪张表。
  //   判据只有两处来源（都是现算的）：宿主包的前缀表、宿主包工具表的**值**。
  const hostPkgNames = new Set();
  for (const [pkgName] of prefixEntriesOf(hostPrefixes)) if (typeof pkgName === 'string') hostPkgNames.add(pkgName);
  for (const pkgName of Object.values(hostPackageTools || {})) {
    if (typeof pkgName === 'string' && pkgName) hostPkgNames.add(pkgName);
  }
  const reserved = new Set(reservedTools || []);
  const claimedInfo = [];
  for (const tool of [...hostTools].sort()) {
    if (tools[tool]) continue;                                  // ① 已有归属（profile 字面量 / 前缀认领）
    if (hostPackageTools && hostPackageTools[tool]) continue;     // ① 已有归属（宿主包）
    if (reserved.has(tool)) continue;                            // ② 运行时发布者的硬证据
    const prefix = toolNamePrefix(tool);
    if (!prefix) continue;
    const owners = prefixOwners.get(prefix);
    if (!owners || owners.size === 0) continue;
    if (owners.size > 1) {
      // ★ 唯一映射不成立 ⇒ **不猜**（记一条，但不逐工具刷屏：同前缀只记一次）。
      out.ambiguousPrefixes.set(prefix, [...owners].sort());
      continue;
    }
    const pkgName = [...owners][0];
    if (hostPkgNames.has(pkgName)) {
      if (hostPackageTools && typeof hostPackageTools === 'object') hostPackageTools[tool] = pkgName;
    } else {
      tools[tool] = pkgName;
      toolOwner.set(tool, pkgName);
      if (!packageTools[pkgName]) packageTools[pkgName] = [];
      if (!packageTools[pkgName].includes(tool)) packageTools[pkgName].push(tool);
      if (verdicts[pkgName] !== VERDICT_OWNER) verdicts[pkgName] = VERDICT_OWNER;
    }
    if (!out.byPackage.has(pkgName)) out.byPackage.set(pkgName, []);
    out.byPackage.get(pkgName).push(tool);
    out.claimed += 1;
    claimedInfo.push({ tool, pkgName, prefix });
  }
  // ★ 诊断：认领逐条给（这是「为什么它现在有归属了」的唯一线索），歧义每个前缀一条。
  for (const one of claimedInfo) {
    diagnostics.push({
      package: one.pkgName,
      level: 'info',
      message: '工具 ' + one.tool + ' 按**唯一映射**补进了 ' + one.pkgName
        + '（前缀「' + one.prefix + '」在已认出的归属里只被这一个包用过）',
      tools: [one.tool],
    });
  }
  for (const [prefix, owners] of [...out.ambiguousPrefixes.entries()].sort()) {
    diagnostics.push({
      package: owners.join(' / '),
      level: 'warn',
      message: '前缀「' + prefix + '」被多个包用过（' + owners.join('、')
        + '）—— 唯一映射不成立 ⇒ 这个前缀下的工具**不推断**（照旧按「认不出」处理）',
    });
  }
  return out;
}

/**
 * 扫启用中的包，算出「工具名 → 包名」。
 *
 * @param {{packages:{name:string,dir:string,version?:string,enabled:boolean}[],
 *          maxFilesPerPackage?:number, maxFileBytes?:number, maxDepth?:number}} opts
 * @returns {{tools:Record<string,string>, verdicts:Record<string,string>,
 *            packageTools:Record<string,string[]>, conflicts:{tool:string,packages:string[]}[],
 *            degraded:boolean, stats:object}}
 */
/* ────────────────────── ③ 宿主自带包（app.asar 里的 @deepseek-ai/*） ────────────────────── */

/**
 * ★★ 宿主里读 app.asar 用的那个 fs —— **不能直接用 node:fs**（2026-12-02 真机读数）。
 *
 * DSH 桌面版宿主（Electron 44.7 / Node 24.21，`ELECTRON_RUN_AS_NODE=1` 起进程）：
 *   fs.statSync('<DSH>/resources/app.asar').isFile()      === false  ← 它被当成**目录**！
 *   fs.statSync('<DSH>/resources/app.asar').isDirectory() === true
 *   fs.statSync('<DSH>/resources/app.asar').size          === 0
 *   fs.existsSync('<DSH>/resources/app.asar')             === true
 *   fs.openSync('<DSH>/resources/app.asar', 'r')          → ENOENT
 *   fs.readdirSync('<DSH>/resources/app.asar/dsh/node_modules/@deepseek-ai') → **正常**（338 项）
 *
 * 原因：Electron 把 app.asar 装成**虚拟目录**（asar 里的路径当普通目录使）。
 * 于是老判据 `statSync(c).isFile()` 在宿主里**恒为 false** ⇒
 * 三条候选全被判「不是文件」⇒ 只剩一句「都没指到」，谁也查不出问题。
 *
 * 绕法（Electron 官方）：`original-fs` —— 绕过 asar 虚拟层、直读磁盘。
 * 拿不到 original-fs（普通 node 环境）就用 node:fs。
 *
 * @returns {typeof fs} 能直读磁盘的那个 fs
 */
let hostFsImpl = null;
export function hostFs() {
  if (hostFsImpl) return hostFsImpl;
  hostFsImpl = fs;
  try {
    const require = createRequire(import.meta.url);
    const original = require('original-fs');
    if (original && typeof original.openSync === 'function' && typeof original.readSync === 'function') {
      hostFsImpl = original;
    }
  } catch { /* 不是 Electron 环境（或拿不到 original-fs）→ 用 node:fs */ }
  return hostFsImpl;
}

/** 探一个候选路径：存在吗？stat 出来像什么？（**不拿 isFile 当判据** —— 见 hostFs 的说明） */
function probeAsarCandidate(p) {
  const hfs = hostFs();
  const out = { path: p, exists: false, stat: 'missing', note: '' };
  if (!p) { out.note = '（没有这个值）'; return out; }
  try {
    out.exists = hfs.existsSync(p) === true;
  } catch (error) {
    out.stat = 'existsSync 抛错：' + String(error && error.code ? error.code : error);
    return out;
  }
  if (!out.exists) { out.note = '磁盘上没有这个路径'; return out; }
  try {
    const st = hfs.statSync(p);
    if (st.isFile()) { out.stat = '文件'; return out; }
    if (st.isDirectory()) {
      out.stat = '**目录**（size=' + st.size + '）';
      out.note = 'Electron 把 app.asar 装成虚拟目录：isFile() 恒为 false，所以不能用 isFile() 当判据';
      return out;
    }
    out.stat = '其它类型';
    return out;
  } catch (error) {
    out.stat = '存在但 stat 失败：' + String(error && error.code ? error.code : error);
    return out;
  }
}

/**
 * 找出宿主的 app.asar（Electron 把宿主打成 asar 包）—— **带完整诊断**。
 *
 * ★ 候选依次试，谁先指到真实存在的就用谁：
 *   ① 环境变量 DSH_HOST_ASAR（自检/脚本可以显式指一个）；
 *   ② process.resourcesPath + /app.asar（Electron 有这个属性）；
 *   ③ process.execPath 的同级 resources/app.asar；
 *   ④ 从 execPath / cwd / argv[1] **逐级往上**找 <祖先>/resources/app.asar
 *      （宿主把 node 放在别处时，只有往上找才找得到）。
 *
 * ★ **判据是「路径存在」，不是「isFile()」** —— 见 hostFs() 的真机读数。
 *
 * @returns {{path:string|null, source:string, candidates:{label:string,raw:string,path:string,exists:boolean,stat:string,note:string}[],
 *            env:string|undefined, execPath:string|undefined, resourcesPath:string|undefined}}
 */
export function locateHostAsarDetail() {
  /** @type {{label:string,raw:string,path:string,exists:boolean,stat:string,note:string}[]} */
  const candidates = [];
  const seen = new Set();
  /**
   * 记一个候选。
   * @param {string} label 候选的名字（①②③④…）
   * @param {string} raw   这个候选的**原始值**（环境变量的值 / 进程属性的值）
   * @param {string} p     拼出来的路径（没有就传空串）
   * @param {{dedupe?:boolean}} [opts] dedupe=false ⇒ 即使路径跟别的候选重复也要记下来
   *   （①②③ 是**三条不同的路**，可能指向同一个文件 —— 但诊断必须把三条都列出来）
   */
  const push = (label, raw, p, opts = {}) => {
    const key = String(p || '');
    if (key && opts.dedupe !== false && seen.has(key)) return;
    if (key) seen.add(key);
    if (!key) {
      candidates.push({ label, raw: String(raw ?? ''), path: '', exists: false, stat: 'missing', note: '（这个候选没有可用路径）' });
      return;
    }
    candidates.push({ label, raw: String(raw ?? ''), ...probeAsarCandidate(key) });
  };

  const env = process.env.DSH_HOST_ASAR?.trim() || undefined;
  const execPath = process.execPath || undefined;
  const resourcesPath = process.resourcesPath || undefined;

  // ★ ①②③ 三条路**都要出现在诊断里**（哪怕没命中、哪怕路径重复）。
  push('① 环境变量 DSH_HOST_ASAR', env ?? '（未设置）', env ?? '', { dedupe: false });
  push('② process.resourcesPath + /app.asar',
    resourcesPath ?? '（这个进程没有 resourcesPath）',
    resourcesPath ? path.join(resourcesPath, 'app.asar') : '', { dedupe: false });
  push('③ process.execPath 同级 resources/app.asar',
    execPath ?? '（拿不到 execPath）',
    execPath ? path.join(path.dirname(execPath), 'resources', 'app.asar') : '', { dedupe: false });

  // ★ ④ 逐级往上找（宿主把 node/脚本放在别处时，只有往上找才找得到）。
  const roots = [];
  if (execPath) roots.push(['execPath', execPath]);
  try { if (process.argv && process.argv[1]) roots.push(['argv[1]', process.argv[1]]); } catch { /* ignore */ }
  try { if (process.cwd && process.cwd()) roots.push(['cwd', process.cwd()]); } catch { /* ignore */ }
  for (const [rootLabel, root] of roots) {
    let dir = root;
    try { dir = path.dirname(root); } catch { /* ignore */ }
    for (let up = 1; up <= 5 && dir; up++) {
      const p = path.join(dir, 'resources', 'app.asar');
      push(`④ 从 ${rootLabel} 往上第 ${up} 级`, dir, p);
      const parent = path.dirname(dir);
      if (!parent || parent === dir) break;
      dir = parent;
    }
  }

  const hit = candidates.find((c) => c.exists) || null;
  return {
    path: hit ? hit.path : null,
    source: hit ? hit.label : '',
    candidates,
    env,
    execPath,
    resourcesPath,
  };
}

/**
 * 找出宿主的 app.asar —— 兼容旧调用方（只要路径）。
 * @returns {string|null} app.asar 的绝对路径；找不到返回 null
 */
export function locateHostAsar() {
  const detail = locateHostAsarDetail();
  return detail.path || null;
}

/**
 * 把定位诊断拼成**人能读**的报告（进 runtime.json 的 diagnose / 缓存文件）。
 * 成功时说清「命中哪个候选 + 路径」；失败时**逐条**列出每个候选为什么不行。
 *
 * @param {ReturnType<typeof locateHostAsarDetail>} detail
 * @returns {string}
 */
export function formatHostAsarDiag(detail) {
  const lines = [];
  const head = detail.path
    ? `宿主包定位：命中 ${detail.source} → ${detail.path}`
    : `宿主包定位：失败（已试 ${detail.candidates.length} 个候选，都没指到真实存在的 app.asar）`;
  lines.push(head);
  lines.push(`  进程真实值：execPath=${detail.execPath ?? '（拿不到）'}`);
  lines.push(`              resourcesPath=${detail.resourcesPath ?? '（这个进程没有）'}`);
  lines.push(`              DSH_HOST_ASAR=${detail.env ?? '（未设置）'}`);
  for (const c of detail.candidates) {
    if (!c.path) {
      lines.push(`  ${c.label}：${c.raw} —— 没有可用路径`);
      continue;
    }
    lines.push(`  ${c.label}：${c.path} → ${c.exists ? '存在' : '不存在'}（stat: ${c.stat}）${c.note ? '；' + c.note : ''}`);
  }
  return lines.join('\n');
}

/**
 * 读 asar 的头部索引（纯 Node、零依赖）。
 *
 * asar 是「8 字节头 + JSON 索引 + 文件体」的简单容器：
 *   4B(4) + 4B(headerPickleSize) + 4B(headerStringSize) + 4B(jsonLen) + JSON
 * 文件体起始偏移 = 8 + headerPickleSize；每个文件的 offset 都是相对它的偏移。
 *
 * @param {string} asarFile
 * @returns {{files:{path:string,size:number,offset:any}[], readAt:(f:any)=>string|null}}
 */
export function readAsarIndex(asarFile) {
  // ★ 必须用 hostFs()（original-fs）：宿主里 node:fs 的 fs.openSync(asar) 直接 ENOENT
  //   —— Electron 把 app.asar 装成虚拟目录，只有 original-fs 能直读磁盘上的归档本体。
  const hfs = hostFs();
  const fd = hfs.openSync(asarFile, 'r');
  try {
    const pre = Buffer.alloc(16);
    hfs.readSync(fd, pre, 0, 16, 0);
    const headerPickleSize = pre.readUInt32LE(4);
    const jsonLen = pre.readUInt32LE(12);
    const dataStart = 8 + headerPickleSize;
    const jsonBuf = Buffer.alloc(jsonLen);
    hfs.readSync(fd, jsonBuf, 0, jsonLen, 16);
    const header = JSON.parse(jsonBuf.toString('utf8'));
    const files = [];
    const walk = (node, prefix) => {
      if (!node || !node.files) return;
      for (const [name, child] of Object.entries(node.files)) {
        const p = prefix ? prefix + '/' + name : name;
        if (child.files) walk(child, p);
        else files.push({ path: p, size: child.size || 0, offset: child.offset });
      }
    };
    walk(header, '');
    const readAt = (f) => {
      const off = Number(f.offset);
      if (!Number.isFinite(off)) return null;
      const buf = Buffer.alloc(f.size);
      hfs.readSync(fd, buf, 0, f.size, dataStart + off);
      return buf.toString('utf8');
    };
    return { files, readAt, dataStart, close: () => { try { hfs.closeSync(fd); } catch { /* ignore */ } } };
  } catch (error) {
    try { hfs.closeSync(fd); } catch { /* ignore */ }
    throw error;
  }
}

/** 宿主自带包里「注册工具」那行长什么样：`ctx.tools.register(defineTool({ name: 'xxx'`。 */
const HOST_REGISTER_TOOL_RE = /register\s*\(\s*defineTool\s*\(\s*\{[\s\S]{0,400}?name:\s*['"]([A-Za-z0-9_.-]+)['"]/g;

/**
 * ★ 「这个包注册了工具」的**判据**：源码里真的出现了 `tools.register(` 这个调用。
 *
 * ★ 为什么判据从「包名长什么样」改成「文件里有没有这个调用」：
 *   宿主 app.asar 里 @deepseek-ai/ 下有三百多个包，**注册工具的不只工具族那一类**
 *   （还有插件管理器、终端面板、工作树这类非工具族的宿主包 —— 它们也真的注册了工具）。
 *   靠包名前缀挑 = 漏掉一堆**确实注册了**的工具；
 *   靠「文件里真的调用了 tools.register」挑 = 认的是**磁盘上的事实**，不是名字的形状。
 */
const HOST_REGISTER_CALL_MARK = 'tools.register(';

/**
 * 宿主 app.asar 里 @deepseek-ai/* 包的**源码文件**（src 下任意深度的 .ts）。
 *
 * ★ 口径 = 「任意 @deepseek-ai/* 宿主包」，与下面 HOST_BUNDLED_PKG_DIR_RE **同一族**。
 *   限在 `src/**.ts`（不是整个包的全文）—— 宿主 @deepseek-ai/ 底下三百多个包、
 *   几百 MB，全量读会把启动拖垮；只读候选源码文件才量级可控。
 */
const HOST_PKG_SRC_TS_RE = /^dsh\/node_modules\/(@deepseek-ai\/[^/]+)\/src\/.+\.ts$/;

/* ──────────────────── 宿主侧扫描缓存（task-17） ──────────────────── */

/**
 * 宿主包扫描结果的**原始清单文件名**（落在 `<dataDir>/host-bundled-scan-raw.json`）。
 *
 * ★★ 2026-12-11 改名（旧名会骗人：它带着 cache 二字，可装的是**原始扫描结果**）：这个文件里装的是
 *   **从宿主 app.asar 扫出来的原始结果**（没按宿主工具表过滤，真机约 57 条）；
 *   **成品**是同目录 `tool-ownership.json` 里的 `hostPackageTools`（已过滤，真机约 45 条）。
 *   两者差的那些是宿主这一版**没注册**的工具 —— 「原料 → 成品」的正常分工，不是矛盾。
 *   ★ 过滤发生在**读之后**（applyHostBundledPackages）⇒ 宿主工具表变了、asar 没变时缓存照样有效。
 *
 * ★ 落盘位置 = **插件自己的状态目录**（`~/.dsh/storages/dsh-tool-visibility`），
 *   跟 resolveOwnershipDataDir() 一致 —— **绝不写进插件仓**（那是源码，会被 git 管、会被发版）。
 *
 * ★ 旧名只由 {@link migrateLegacyHostBundledCache} 处理：一次性改名成新名，
 *   **新代码不许再引用旧名**（旧名字面量只出现在 legacyHostBundledCachePath 一处）。
 */
export const HOST_BUNDLED_CACHE_FILE = 'host-bundled-scan-raw.json';

/**
 * 缓存文件的**形状**版本（改了缓存结构就 +1）。
 * 读的时候版本对不上 ⇒ **当没缓存**（宁可重扫一次，也不吃形状不对的旧数据）。
 */
export const HOST_BUNDLED_CACHE_VERSION = 1;

/**
 * 扫描规则版本 —— **扫描口径变了就 +1**。
 *
 * ★ 口径全在这几个常量里（动了它们，扫出来的东西就变了）：
 *   HOST_PKG_SRC_TS_RE（哪些文件算候选）/ HOST_REGISTER_CALL_MARK（有没有注册点）
 *   / HOST_REGISTER_TOOL_RE（工具名怎么认）/ extractNamePrefixes 的门槛。
 * ★ 2026-12-07 task-2/5/7 刚改过一轮口径 ⇒ 这份缓存**从 1 起算**
 *   （老缓存没有这个字段，一律当没缓存处理）。
 * ★ 2026-12-14（t16）：前缀的**证据标记**从 1 条放宽成 2 条
 *   （tools.register( + defineTool(，见 tool-scan 的 NAME_PREFIX_REGISTER_MARKS）⇒ +1 到 **2**。
 *   不抬这一号，旧缓存会把「没扫到前缀」的结论一直顶下去 —— 放宽就永远不生效。
 */
export const HOST_SCAN_RULES_VERSION = 2;

/**
 * asar **目录索引**的指纹 —— 「这个 asar 还是上次那个吗？」的判据。
 *
 * ★ 怎么算：把索引里每个文件的 `path|size|offset` 拼起来**排序**后做一次 sha256，
 *   取前 32 位十六进制。
 *   - **稳定**：同一份 asar 每次算出来一模一样（排序 ⇒ 与索引里的枚举顺序无关）。
 *   - **敏感**：任何一个文件的大小或位置变了，指纹就变。
 *
 * ★ 为什么**不读源文件**就能判「还是不是同一个」：
 *   宿主 app.asar 是**打包归档**，里面的文件不会单独变 —— 要么整个 asar 被换掉
 *   （DSH 升级），要么完全没变。而读索引**本来就是要做的事**（不读索引根本不知道
 *   有哪些文件）⇒ 这个判断几乎零成本。
 *
 * ★ 为什么**不能**复用 computeOwnerEnvFingerprint()：
 *   它算的是「宿主包名清单 + 你装的插件清单」的哈希 —— DSH 升级前后包名可能一模一样
 *   但源码变了，它发现不了。索引指纹看的是**文件本身的位置与大小**。
 *
 * @param {{path:string,size:number,offset:any}[]} files readAsarIndex 返回的 files
 * @returns {string} 32 位十六进制
 */
export function computeAsarIndexFingerprint(files) {
  const lines = (Array.isArray(files) ? files : []).map((f) => {
    const p = String(f?.path ?? '');
    const size = Number(f?.size);
    const offset = Number(f?.offset);
    return `${p}|${Number.isFinite(size) ? size : 0}|${Number.isFinite(offset) ? offset : 0}`;
  });
  lines.sort();
  return createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex').slice(0, 32);
}

/**
 * 旧缓存文件的完整路径（**历史文件名，只用于一次性迁移，不要在新代码里引用**）。
 *
 * ★ 为什么要单独一个函数而不是散着写：旧名字面量**只允许出现在这一处** ——
 *   散着写就会出现「改了一处漏了一处」，下一个人还以为旧名还在用。
 *
 * @param {string} file 新文件名（完整路径）
 * @returns {string} 旧文件名的完整路径（同目录）；file 为空 ⇒ 返回空串
 */
function legacyHostBundledCachePath(file) {
  const target = typeof file === 'string' ? file.trim() : '';
  if (!target) return '';
  return path.join(path.dirname(target), 'host-bundled-cache.json');
}

/**
 * 旧缓存文件名 → 新文件名的一次性迁移（**只在这个函数里出现旧名**）。
 *
 * ★ 为什么要有它（2026-12-11 改名）：旧名会让使用者以为那是「过滤后的成品」，
 *   其实它是**原始扫描结果**。改名后老版本留下的文件不能丢 ——
 *   丢了就得重扫一遍 app.asar（慢），而且用户看不出区别；所以**原地改名**一次。
 *
 * 口径（三条，都要成立）：
 *   ① 新名已在 ⇒ **直接用新名，一个字节都不碰旧名**（已经迁移过 / 本来就没有旧文件）；
 *   ② 新名不在、旧名在 ⇒ `fs.renameSync` **原子改名**（旧名消失、新名出现、内容不变）；
 *   ③ 改名失败（跨盘 / 权限 / 文件被占）⇒ **照样用旧名读到的内容**，只 warn 不抛 ——
 *      迁移是优化，不是功能前提，绝不能因为改名失败就把归属算错。
 *   两个都不在 ⇒ 原样返回新名（调用方读不到 ⇒ 当没缓存 ⇒ 重扫，绝不凭空建空文件）。
 *
 * @param {{file:string, log?:object}} opts file = 新文件名的完整路径
 * @returns {string} 实际应该去读的文件路径（新名、或改名失败时的旧名）
 */
export function migrateLegacyHostBundledCache({ file, log } = {}) {
  const target = typeof file === 'string' ? file.trim() : '';
  if (!target) return target;
  const legacy = legacyHostBundledCachePath(target);
  try {
    if (fs.existsSync(target)) return target;
    if (!legacy || !fs.existsSync(legacy)) return target;
    fs.renameSync(legacy, target);
    const info = typeof log?.info === 'function' ? log.info : null;
    if (info) info(`dsh-tool-visibility: 旧缓存已改名为 ${path.basename(target)}，不用重扫。`);
    return target;
  } catch (error) {
    const warn = typeof log?.warn === 'function' ? log.warn : null;
    if (warn) warn(`dsh-tool-visibility: 旧缓存改名失败（本次照样按旧文件读，不影响归属）：${String(error)}`);
    try {
      if (legacy && fs.existsSync(legacy)) return legacy;
    } catch { /* 读不到就当没旧文件 */ }
    return target;
  }
}

/**
 * 删掉可能残留的旧名文件（**写完新缓存之后**才调用）。
 *
 * ★ 极端情况才会用到：迁移改名失败（跳到上面那条 catch），随后这次扫描又成功写了新缓存
 *   ⇒ 目录里会同时留着旧文件。旧文件已经没用了，删掉以免下次启动又读到旧的那份。
 * ★ 删不掉只 warn：它只是垃圾文件，不是功能前提。
 *
 * @param {string} file 新文件名的完整路径
 * @param {object} [log]
 */
function removeLegacyHostBundledCache(file, log) {
  const legacy = legacyHostBundledCachePath(file);
  if (!legacy) return;
  try {
    if (!fs.existsSync(legacy)) return;
    fs.unlinkSync(legacy);
  } catch (error) {
    const warn = typeof log?.warn === 'function' ? log.warn : null;
    if (warn) warn(`dsh-tool-visibility: 旧缓存文件删不掉（不影响功能，可手动删）：${String(error)}`);
  }
}

/**
 * 读宿主自带包的扫描缓存。
 *
 * ★ 命中要**三样都对**：
 *   ① `version` = 缓存形状版本（形状变了 ⇒ 旧缓存作废）；
 *   ② `scannerVersion` = 扫描规则版本（口径变了 ⇒ 旧缓存作废）；
 *   ③ `fingerprint` = 当前 asar 的索引指纹（宿主换了 asar ⇒ 旧缓存作废）。
 * ★ 任何一样不对、或文件读不到/解析失败/形状不对 ⇒ **当没缓存**（回落到全量扫描）。
 *
 * ★ 缓存里存的是**未过滤的原始名字集合**（宿主工具表可能在两次启动之间变，
 *   但 asar 没变 ⇒ 源码里能认出的名字集合没变）⇒ 过滤这一步放在**读缓存之后**做。
 *
 * @param {{file:string, fingerprint:string}} opts
 * @returns {{hit:boolean, reason:string, packages:{name:string,tools:string[],namePrefixes:string[]}[]}}
 */
export function readHostBundledCache({ file, fingerprint } = {}) {
  const miss = (reason) => ({ hit: false, reason, packages: [] });
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = error?.code ? String(error.code) : String(error?.message || error);
    return miss('读不到（' + code + '）');
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const code = error?.code ? String(error.code) : String(error?.message || error);
    return miss('解析失败（' + code + '）');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return miss('不是一个对象');
  if (parsed.version !== HOST_BUNDLED_CACHE_VERSION) return miss('缓存版本对不上（' + String(parsed.version) + '）');
  if (parsed.scannerVersion !== HOST_SCAN_RULES_VERSION) return miss('扫描规则版本对不上（' + String(parsed.scannerVersion) + '）');
  if (parsed.fingerprint !== fingerprint) return miss('asar 索引指纹对不上');
  if (!Array.isArray(parsed.packages)) return miss('packages 不是数组');
  const packages = [];
  for (const p of parsed.packages) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return miss('packages 里有形状不对的条目');
    if (typeof p.name !== 'string' || !p.name) return miss('packages 里有形状不对的 name');
    if (!Array.isArray(p.tools) || p.tools.some((n) => typeof n !== 'string')) return miss('packages 里有形状不对的 tools');
    if (!Array.isArray(p.namePrefixes) || p.namePrefixes.some((n) => typeof n !== 'string')) return miss('packages 里有形状不对的 namePrefixes');
    packages.push({ name: p.name, tools: [...p.tools], namePrefixes: [...p.namePrefixes] });
  }
  return { hit: true, reason: '', packages };
}

/**
 * 写宿主自带包的扫描缓存（**写失败只降级，绝不抛错**）。
 *
 * ★ 写盘失败 ⇒ 只是这次没缓存上 ⇒ 下次启动重扫一遍 ——
 *   启动**绝不能**因为缓存写不下去就失败（同「记账失败绝不影响注册」那套做法）。
 *
 * @param {{file:string, fingerprint:string, packages:object[], packagesKnown?:boolean, log?:object}} opts
 */
export function writeHostBundledCache({ file, fingerprint, packages, packagesKnown, log } = {}) {
  try {
    writeJsonAtomic(file, {
      version: HOST_BUNDLED_CACHE_VERSION,
      scannerVersion: HOST_SCAN_RULES_VERSION,
      fingerprint: String(fingerprint || ''),
      packagesKnown: packagesKnown === true,
      packages: Array.isArray(packages) ? packages : [],
      generatedAt: new Date().toISOString(),
    }, log);
    // ★ 新缓存已经写成 ⇒ 旧名那份（极端情况下迁移没改成名才会留着）**直接删掉**，
    //   否则下次启动会先读到旧的那份 —— 两份文件谁新谁旧就说不清了。
    removeLegacyHostBundledCache(file, log);
  } catch { /* 写缓存失败绝不影响启动 */ }
}

/**
 * 把「每个宿主包认出了哪些名字」组装成结果（**过滤在这一步做**）。
 *
 * ★ 为什么要单独一个函数：**扫描路径与缓存路径必须走同一段代码** ——
 *   否则「缓存命中」和「现扫」的结果就可能差一点点（工具名少一个、包顺序变了）。
 *   两边都把「未过滤的原始名单」喂给它，它统一做过滤 + 组装 ⇒ 结果必然一致。
 *
 * @param {object} out 结果对象（就地改）
 * @param {{name:string,tools:string[],namePrefixes:string[]}[]} rawPackages 未过滤的原始名单
 * @param {Set<string>|null} host 宿主工具表（null ⇒ 不过滤）
 */
function applyHostBundledPackages(out, rawPackages, host) {
  out.packages = [];
  out.tools = Object.create(null);
  out.prefixes = Object.create(null);
  for (const pkg of rawPackages) {
    // ★ 「宿主工具表里真有的名字才算」——过滤**只在这一处**做（缓存路径也走这儿）。
    const names = (pkg.tools || []).filter((n) => (host ? host.has(n) : true));
    const prefixes = [...(pkg.namePrefixes || [])].sort();
    out.packages.push({ name: pkg.name, tools: names, namePrefixes: prefixes });
    for (const n of names) if (!out.tools[n]) out.tools[n] = pkg.name;
    if (prefixes.length > 0) out.prefixes[pkg.name] = prefixes;
  }
  // ★ 清单「已知」= **确实读到了宿主自带包**（读到 0 个 ⇒ 不算已知）。
  out.packagesKnown = out.packages.length > 0;
}

/**
 * 这一轮落盘的「宿主自带包归属」该写哪一份？
 *
 * ★ 判据只有一条：**扫到了没有**。
 *   · 扫到了（scanKnown=true）⇒ 写**这一轮**的结果
 *     （哪怕是空 —— 那意思是「扫到了、但宿主此刻的工具表里一条都不算数」）。
 *   · 没扫到（**不知道**）⇒ 写**上一轮落盘的那份**（previous）。
 *     ★ **不用这一轮的扫描结果兜底**：扫描失败时它同样是空的 ⇒ 兜了等于没兜
 *       （这正是 2026-12-14 复核 F1 揪出来的那处：老写法
 *        `result.hostPackageTools || hostPackageTools` 兜的正是本轮那份）。
 *
 * ★ 为什么这么要紧（2026-12-14，t13 复核 F1）：这份映射是设置路由那份
 *   「宿主自带包 ⇒ 永不剪」的**排除名单**。它被清成 {} ⇒ 规则②
 *   （归属包不在已安装清单里就剪）会把那 30 个真实宿主工具
 *   （read / write / pwsh / present / job_* / goal_* / session_* …）当成幽灵剪掉
 *   ⇒ 它们从页面消失、统计页还标「已移除」（比缺 29 个工具更严重）。
 *
 * @param {{scanKnown?: boolean, scanned?: object, previous?: object}} input
 * @returns {object} 工具名 → 宿主包名
 */
export function pickHostPackageTools({ scanKnown, scanned, previous } = {}) {
  if (scanKnown === true) return (scanned && typeof scanned === 'object') ? scanned : {};
  return (previous && typeof previous === 'object') ? previous : {};
}

/**
 * 读宿主 app.asar 里自带的包（**所有** @deepseek-ai/* 宿主包），
 * 算出「它们各自注册了哪些工具」⇒ 工具名 → 宿主自带包名。
 *
 * ★ 为什么能用**真包名**：宿主把 @deepseek-ai/* 这些包**打进 app.asar** 了，
 *   它们的 package.json 里写着 name（@deepseek-ai/dsh-tool-fs 等），
 *   源码里写着它们注册了哪些工具 —— 两边都是磁盘上的确定答案。
 *   工具名只认**宿主工具表里真有的**（宿主没注册的名字不算）。
 *
 * ★ 「名字是**拼出来的**」那种工具（2026-12-07，task-7）：
 *   有些宿主包把工具名写成 `前缀${变量}` ⇒ 源码里没有字面量。
 *   这里**照样把前缀认出来**（判据与 profile 那边**完全一致**：
 *   同一个 extractNamePrefixes、同样的四道门槛），
 *   `${` 后面那截**不猜** —— 运行时才知道，只用常量前缀。
 *
 * @param {{hostTools?:Set<string>|string[]}} [opts]
 * @returns {{tools:Record<string,string>, packages:{name:string,tools:string[],namePrefixes:string[]}[],
 *            prefixes:Record<string,string[]>, source:string, error:string|null}}
 */
export function readHostBundledPackages({ hostTools, dataDir, dshHome: dshHomeOption, cacheFile, log } = {}) {
  const out = {
    tools: Object.create(null), packages: [], source: '', error: null,
    // ★ 「包名 → 它声明的名字前缀」（工具名是 `前缀${变量}` 拼出来的那种）。
    prefixes: Object.create(null),
    // ★ 「宿主包清单**已知**吗」——
    //   定位失败（连 asar 都没找到）⇒ unknown；
    //   找到了 asar 但里面**一个带工具注册点的宿主包都没有**⇒ **也是 unknown**：
    //   那种 asar 多半不是 DSH 宿主那份（同一台机器上可能还装着别的 Electron 应用），
    //   拿它当「宿主没有自带包」会把所有 external 归属判死。
    packagesKnown: false,
    // ★ 定位诊断（**永远有**）：每个候选的实际值 + 命中情况。
    diag: '',
    sourceLabel: '',
  };
  const detail = locateHostAsarDetail();
  out.diag = formatHostAsarDiag(detail);
  out.sourceLabel = detail.source || '';
  if (!detail.path) {
    // ★ 不再只说「都没指到」——逐条列出每个候选是什么、为什么不行。
    out.error = '找不到宿主 app.asar。\n' + out.diag;
    return out;
  }
  out.source = detail.path;
  let index;
  try {
    index = readAsarIndex(detail.path);
  } catch (error) {
    out.error = '读 app.asar 头部失败：' + String(error) + '\n' + out.diag;
    return out;
  }
  try {
  const host = hostTools instanceof Set ? hostTools : (Array.isArray(hostTools) ? new Set(hostTools) : null);
  // ★ asar **索引指纹**：「这个 asar 还是上次那个吗？」
  //   —— 读索引**本来就是要做的事**（不读索引根本不知道有哪些文件）⇒ 这个判断几乎零成本，
  //   **一个源文件都不用读**。
  const fingerprint = computeAsarIndexFingerprint(index.files);
  const cachePath = cacheFile || path.join(
    resolveOwnershipDataDir({ dataDir, dshHome: dshHomeOption }),
    HOST_BUNDLED_CACHE_FILE,
  );
  // ★ 缓存命中 ⇒ **一个源文件都不读**，直接用上次的扫描结果。
  //   （缓存里存的是**未过滤**的原始名单，过滤在下面统一做 ⇒ 宿主工具表变了缓存照样有效。）
  // ★ 读之前先做**旧名一次性迁移**（旧名只出现在 migrateLegacyHostBundledCache 里）：
  //   老版本留下的文件改名成新名，内容一个字节不变 ⇒ 不用重扫。
  const readCachePath = migrateLegacyHostBundledCache({ file: cachePath, log });
  const cached = readHostBundledCache({ file: readCachePath, fingerprint });
  if (cached.hit) {
    applyHostBundledPackages(out, cached.packages, host);
    return out;
  }
  // ★ 缓存没命中（没有 / 指纹变了 / 坏了 / 版本对不上）⇒ 走全量扫描（下面这段逻辑一个字没改）。
  const rawPackages = [];
  // ★ 一遍扫索引，把「每个宿主包的 src/*.ts」分好组 ——
  //   别对每个包再把整份索引扫一遍（宿主索引两万多个文件，包有三百多个）。
  const byPkg = new Map();
  for (const f of index.files) {
    const m = f.path.match(HOST_PKG_SRC_TS_RE);
    if (!m) continue;
    let list = byPkg.get(m[1]);
    if (!list) { list = []; byPkg.set(m[1], list); }
    list.push(f);
  }
  for (const pkgName of [...byPkg.keys()].sort()) {
    const toolNames = new Set();
    // ★ 「名字是 `前缀${变量}` 拼出来的」那种工具的前缀（同一个包可能好几个文件）。
    const prefixNames = new Set();
    let hasRegisterPoint = false;
    for (const f of byPkg.get(pkgName)) {
      const text = index.readAt(f);
      if (!text) continue;
      // ★ 前缀认领：判据与 profile 那边**完全一致**（同一个 extractNamePrefixes、
      //   同样的门槛：同文件有注册标记 / 长度 ≥ 3 / 不含空格 / 字符集限制）。
      //   只取**常量**前缀，模板串 `${` 后面那截**不猜**。
      //   ★ 2026-12-14（t16）：这一句必须在「有没有注册点」的分支**之前**跑 ——
      //     定义与注册分居两个文件时，声明前缀的那个文件里往往**没有** tools.register(
      //     （前缀证据现在是 tools.register( + defineTool(，见 tool-scan 的
      //      NAME_PREFIX_REGISTER_MARKS）。放到分支后面就等于没放宽。
      for (const prefix of extractNamePrefixes(text)) prefixNames.add(prefix);
      // ★ 判据：文件里**真的**出现 tools.register( 才算「这个包注册了工具」。
      //   ★ 这一条**没有**放宽（t13/t15 的口径）：defineTool( 只用来声明**前缀**，
      //     不足以说明「这个包真的把工具注册进了宿主」——
      //     放宽它会让一批只在客户端定义 UI 组件的包挤进宿主包清单。
      if (!text.includes(HOST_REGISTER_CALL_MARK)) continue;
      hasRegisterPoint = true;
      HOST_REGISTER_TOOL_RE.lastIndex = 0;
      let mm;
      while ((mm = HOST_REGISTER_TOOL_RE.exec(text)) !== null) {
        const n = mm[1];
        // 'tool:read' 这种是**策略名**（MessageSourceMap），不是工具名 —— 排除。
        if (!n || n.includes(':')) continue;
        toolNames.add(n);
      }
    }
    // ★ 只有**读到注册点**的包才进清单（源码里没注册工具的包不算「宿主自带包」）。
    if (!hasRegisterPoint) continue;
    // ★ 存**未过滤**的原始名单（过滤统一在 applyHostBundledPackages 里做 ——
    //   宿主工具表变了但 asar 没变时，这份缓存照样有效）。
    const prefixes = [...prefixNames].sort();
    rawPackages.push({ name: pkgName, tools: [...toolNames].sort(), namePrefixes: prefixes });
  }
  // ★ 组装结果（**扫描路径与缓存路径走同一段代码** ⇒ 结果必然逐条一致）。
  //   「清单已知」= **确实读到了宿主自带包**；
  //   读到 0 个 ⇒ 这份 asar 里没有带工具注册点的 @deepseek-ai/* 包（多半不是 DSH 宿主那份）⇒ 不算已知。
  applyHostBundledPackages(out, rawPackages, host);
  // ★ 扫完把结果 + 指纹写进缓存（**写失败只降级，绝不影响启动**）。
  //   只有「清单已知」时才写 —— 认不出的 asar 不缓存，下次照样如实说认不出。
  if (out.packagesKnown) {
    writeHostBundledCache({ file: cachePath, fingerprint, packages: rawPackages, packagesKnown: out.packagesKnown, log });
  }
  } finally {
    if (index && typeof index.close === 'function') index.close();
  }
  return out;
}


/* ────────────────────── ④ 来源层：内置 / 第三方 / 独立 ────────────────────── */

/**
 * 宿主自带包在 app.asar 里的**目录**长什么样。
 *
 * ★ 与 readHostBundledPackages 里那份正则**同一个族**（@deepseek-ai/* 宿主包），
 *   但这里只要求「**这个包的目录存在**」，不要求它下面一定有 src/*.ts ——
 *   判据是**目录存在性**，不是「源码里有没有工具注册点」。
 */
const HOST_BUNDLED_PKG_DIR_RE = /^dsh\/node_modules\/(@deepseek-ai\/[^/]+)\//;

/** 在 PATH 上找宿主启动器用的名字（宿主安装目录自带 CLI）。 */
const HOST_LAUNCHER_NAMES = ['dsh.cmd', 'dsh.exe', 'dsh.bat', 'dsh'];

/** 宿主自带包名集合的缓存（一次进程只读一次 asar）。 */
let hostPkgNameCache = null;

/** profile 的 node_modules 目录清单的缓存。 */
let profileNodeModulesCache = null;

/** 「包名 → 它装在哪」的缓存（profile 的 node_modules 枚举一次就够）。 */
let installedPkgDirCache = null;

/**
 * 从 **PATH 上的 dsh 启动器**反推宿主安装目录里的 app.asar。
 *
 * ★ 为什么要有这条路（2026-12-03，task-91）：
 *   locateHostAsarDetail() 那几条路（resourcesPath / execPath 同级 / 逐级往上找）
 *   **只在宿主进程里成立** —— 普通 node（自检脚本、命令行）里 process.execPath 是
 *   node.exe、拿不到 resourcesPath ⇒ 一条都指不到 ⇒ 「宿主自带包集合」根本读不出来。
 *   而宿主安装目录**自己把 CLI 放进了 PATH**（<安装目录>/resources/runtime/cli/bin/dsh.cmd），
 *   从那个启动器往上找 resources/app.asar 就能找到 —— **不写死任何绝对路径**。
 *
 * @returns {string|null} app.asar 的绝对路径；找不到返回 null
 */
function findHostAsarFromPath() {
  const dirs = String(process.env.PATH || '')
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const dir of dirs) {
    for (const name of HOST_LAUNCHER_NAMES) {
      const launcher = path.join(dir, name);
      let exists = false;
      try { exists = fs.existsSync(launcher); } catch { exists = false; }
      if (!exists) continue;
      let cur = path.dirname(launcher);
      for (let up = 0; up < 6; up += 1) {
        const candidate = path.join(cur, 'resources', 'app.asar');
        try { if (fs.existsSync(candidate)) return candidate; } catch { /* ignore */ }
        const parent = path.dirname(cur);
        if (!parent || parent === cur) break;
        cur = parent;
      }
    }
  }
  return null;
}

/** 宿主 app.asar 路径的缓存（一次进程只找一次）。 */
let hostAsarPathCache = undefined;

/**
 * 找出宿主 app.asar —— **在标准定位之外补一条「PATH 上的 dsh 启动器」**。
 *
 * @returns {string|null} app.asar 的绝对路径；找不到返回 null
 */
export function discoverHostAsarPath() {
  if (hostAsarPathCache !== undefined) return hostAsarPathCache || null;
  const standard = locateHostAsar();
  hostAsarPathCache = standard || findHostAsarFromPath() || '';
  return hostAsarPathCache || null;
}

/**
 * 宿主自带包的**包名集合**（app.asar 里 @deepseek-ai/* 宿主包这一族）。
 *
 * ★ 判据只有一条：**这个包的目录在 app.asar 里存在**（读 asar 的目录索引，
 *   不碰源码内容、不找工具注册点）。
 *
 * @param {{asarPath?:string, hostPackageNames?:string[]|Set<string>}} [opts]
 * @returns {{names:Set<string>, known:boolean, source:string, error:string|null}}
 */
export function hostBundledPackageNames(opts = {}) {
  const provided = opts.hostPackageNames;
  if (provided) {
    const names = provided instanceof Set ? new Set(provided) : new Set(provided);
    return { names, known: names.size > 0, source: opts.hostPackageSource || '', error: null };
  }
  const asar = opts.asarPath || discoverHostAsarPath();
  if (!asar) {
    return { names: new Set(), known: false, source: '', error: '找不到宿主 app.asar' };
  }
  if (hostPkgNameCache && hostPkgNameCache.key === asar) return hostPkgNameCache.value;

  const names = new Set();
  let error = null;
  let index = null;
  try {
    index = readAsarIndex(asar);
    for (const f of index.files) {
      const m = f.path.match(HOST_BUNDLED_PKG_DIR_RE);
      if (m) names.add(m[1]);
    }
  } catch (e) {
    error = '读 app.asar 索引失败：' + String(e);
  } finally {
    if (index && typeof index.close === 'function') index.close();
  }
  const value = { names, known: names.size > 0, source: asar, error };
  hostPkgNameCache = { key: asar, value };
  return value;
}

/**
 * profile 的 node_modules 目录清单（**所有 profile** + 定位到的那一个）。
 * @returns {string[]}
 */
function profileNodeModulesDirs() {
  if (profileNodeModulesCache) return profileNodeModulesCache;
  const out = [];
  const push = (dir) => {
    if (!dir) return;
    if (out.includes(dir)) return;
    out.push(dir);
  };
  const profilesDir = path.join(dshHome(), 'profiles');
  let entries = [];
  try { entries = fs.readdirSync(profilesDir, { withFileTypes: true }); } catch { entries = []; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    push(path.join(profilesDir, e.name, 'node_modules'));
  }
  try {
    const located = locateProfileDir();
    if (located?.nodeModules) push(located.nodeModules);
  } catch { /* 定位失败就只用上面扫到的 */ }
  profileNodeModulesCache = out;
  return out;
}

/**
 * child 是不是在 parent 目录**里面**（不含「就是 parent 自己」）。
 * @param {string} child @param {string} parent
 */
function isInsideDir(child, parent) {
  if (!child || !parent) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  if (!rel) return false;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith('..' + path.sep);
}

/**
 * 这个目录是不是落在 **profile 的 node_modules** 下（= 用户自己装的第三方）。
 * @param {string} dir
 */
function isUserInstalledDir(dir) {
  if (!dir) return false;
  for (const nm of profileNodeModulesDirs()) {
    if (isInsideDir(dir, nm)) return true;
  }
  return false;
}

/**
 * 「包名 → 它装在哪」（profile 的 node_modules 里找；找不到就没有）。
 * @returns {Map<string,string>}
 */
function installedPackageDirs() {
  if (installedPkgDirCache) return installedPkgDirCache;
  const map = new Map();
  for (const nm of profileNodeModulesDirs()) {
    let list = [];
    try { list = listPackages(nm); } catch { list = []; }
    for (const p of list) {
      if (!map.has(p.name)) map.set(p.name, p.dir);
    }
  }
  installedPkgDirCache = map;
  return map;
}

/**
 * 从目录反推包名（认 scope：node_modules/@scope/name）。
 * @param {string} dir
 */
function packageNameFromDir(dir) {
  const base = path.basename(dir);
  const parent = path.basename(path.dirname(dir));
  if (parent.startsWith('@')) return parent + '/' + base;
  return base;
}

/**
 * 算「这个包/工具是**哪来的**」—— **只看目录/包名的存在性，不扫源码**。
 *
 * ★ 判定顺序（**目录说了算**，因为「包在哪儿」是事实，源码里写了什么只是猜测）：
 *   ① 目录落在宿主 app.asar 里            ⇒ 'builtin'（内置）
 *   ② 目录落在某个 profile 的 node_modules 下 ⇒ 'user'（用户装的第三方）
 *   ③ 名字在宿主自带包集合里（app.asar）      ⇒ 'builtin'
 *   ④ 其它                                ⇒ 'standalone'（独立工具）
 *
 * @param {string|{name?:string,dir?:string}} target 包名 / 目录 / {name,dir}
 * @param {{asarPath?:string, hostPackageNames?:string[]|Set<string>}} [opts]
 * @returns {'user'|'builtin'|'standalone'}
 */
export function resolvePackageOrigin(target, opts = {}) {
  let name = '';
  let dir = '';
  if (target && typeof target === 'object') {
    name = typeof target.name === 'string' ? target.name.trim() : '';
    dir = typeof target.dir === 'string' ? target.dir.trim() : '';
  } else if (typeof target === 'string') {
    const raw = target.trim();
    if (!raw) return ORIGIN_STANDALONE;
    // ★ 目录还是包名？
    //   - 绝对路径 ⇒ 目录；
    //   - 带分隔符但**不以 @ 开头** ⇒ 目录（'node_modules/dsh-ops' 这种）；
    //   - **以 @ 开头** ⇒ scoped 包名（'@scope/pkg' 里那个 '/' **不是**路径分隔符）；
    //   - 最后再看一眼磁盘上有没有这个目录（相对路径）。
    const hasSep = raw.includes('/') || raw.includes('\\');
    let isDir = path.isAbsolute(raw) || (hasSep && !raw.startsWith('@'));
    if (!isDir) {
      try { isDir = fs.existsSync(raw) && fs.statSync(raw).isDirectory(); } catch { isDir = false; }
    }
    if (isDir) {
      dir = path.resolve(raw);
      name = packageNameFromDir(dir);
    } else {
      name = raw;
    }
  } else {
    return ORIGIN_STANDALONE;
  }

  // ① 目录说了算。
  if (dir) {
    const asar = opts.asarPath || discoverHostAsarPath();
    if (asar && isInsideDir(dir, asar)) return ORIGIN_BUILTIN;
    if (isUserInstalledDir(dir)) return ORIGIN_USER;
  }

  // ② 只给了包名 ⇒ 去 profile 的 node_modules 里找它装在哪。
  if (!dir && name) {
    const found = installedPackageDirs().get(name);
    if (found) {
      if (isUserInstalledDir(found)) return ORIGIN_USER;
      dir = found;
    }
  }

  // ③ 名字在宿主自带包集合里 ⇒ 内置。
  if (name && hostBundledPackageNames(opts).names.has(name)) return ORIGIN_BUILTIN;

  return ORIGIN_STANDALONE;
}

/**
 * 「这个包是哪来的」——对外的异步入口（**返回 Promise**，调用方 await 即可）。
 *
 * ★ 为什么是 async：它要读磁盘（宿主 app.asar 的目录索引 + profile 的 node_modules），
 *   对外承诺一个 Promise 比让每个调用方自己 try/catch 同步异常更稳。
 *   判定本身（resolvePackageOrigin）是同步的，内部复用。
 *
 * @param {string|{name?:string,dir?:string}} target 包名 / 目录 / {name,dir}
 * @param {{asarPath?:string, hostPackageNames?:string[]|Set<string>}} [opts]
 * @returns {Promise<'user'|'builtin'|'standalone'>}
 */
export async function packageOrigin(target, opts = {}) {
  return resolvePackageOrigin(target, opts);
}


/* ────────────────────── ⑤ 名字是**拼出来的**（模板串前缀） ────────────────────── */

/**
 * 把「工具名是 `前缀${变量}` 拼出来的」那种工具归到声明它的那个包。
 *
 * ★ 判据只有一条：**已注册的工具名**以某包声明的**前缀**开头。
 *   `${` 后面那截**不猜**（运行时才知道）—— 只用常量前缀。
 *
 * ★ 三条硬规矩（宁可少认不可乱认）：
 *   ① **字面量优先**：已经被字面量精确认领的工具、宿主自带包认领的工具、
 *      已知运行时发布者登记过的工具 —— 前缀规则**一律不碰**。
 *   ② **最长前缀优先**：多个包的前缀都能匹配 ⇒ 取**最长**的那个。
 *   ③ 仍然并列（一样长、不同包）⇒ **不猜**：记一条 warn，
 *      那个工具按「认不出」处理（既不归这个包，也不归那个包）。
 *
 * ★ 两路前缀（profile 里的包 / 宿主自带的包）**放进同一个池子**比
 *   （2026-12-07，task-7）：分开比的话，同一个工具名两边都匹配上时
 *   会各认各的 ⇒ 归属打架。池子按**包名**去重：同一个包名两边都有 ⇒ 算一个。
 *
 * @param {{tools:object, packageTools:object, verdicts:object, toolOwner:Map,
 *          diagnostics:Array, prefixes:Map<string,string[]>,
 *          hostTools:Set<string>|null, alreadyClaimed:object,
 *          hostPrefixes?:Map<string,string[]>|Record<string,string[]>,
 *          hostPackageTools?:object}} p
 * @returns {{claimed:number, conflicts:number, byPackage:Map<string,string[]>}}
 */
function applyNamePrefixOwnership(p) {
  const {
    tools, packageTools, verdicts, toolOwner, diagnostics,
    prefixes, hostTools, alreadyClaimed,
    hostPrefixes, hostPackageTools, reservedTools,
  } = p;
  const out = { claimed: 0, conflicts: 0, byPackage: new Map() };
  // ★ 池子：包名 → { 前缀集合, 归属哪一侧 }。
  //   'host' = 宿主自带包（app.asar 里那些）⇒ 认领结果记到**宿主包归属表**；
  //   'profile' = profile 里装的包 ⇒ 记到 profile 侧的归属表。
  const pool = new Map();
  const addTo = (pkgName, list, kind) => {
    if (!pkgName || !Array.isArray(list) || list.length === 0) return;
    const cur = pool.get(pkgName);
    if (!cur) {
      // ★ 第一次进池子 ⇒ 前缀**必须当场装进去**。
      //   以前这里建了个**空集合**就把 list 丢掉了（只有「同一个包名第二次进来」
      //   才会 add）⇒ 池子里每个包的前缀都是空的 ⇒ 前缀归属**一条都认领不到**
      //   （症状：扫描阶段认出了前缀，归属阶段却一条没落进表）。
      const prefixes = new Set();
      for (const one of list) prefixes.add(one);
      pool.set(pkgName, { pkgName, prefixes, kind });
    } else {
      for (const one of list) cur.prefixes.add(one);
      // 同一个包名两边都有 ⇒ 算一个（宿主那份优先 —— 前缀就是从它源码里读出来的）。
      if (kind === 'host') cur.kind = 'host';
    }
  };
  for (const [pkgName, list] of prefixes || new Map()) addTo(pkgName, list, 'profile');
  for (const [pkgName, list] of prefixEntriesOf(hostPrefixes)) addTo(pkgName, list, 'host');
  const sources = [...pool.values()].sort((a, b) => String(a.pkgName).localeCompare(String(b.pkgName)));
  if (sources.length === 0 || !hostTools) return out;
  // ★ 已知运行时发布者（dsh-ops 那类）的工具名是**它自己声明的** ——
  //   它们比「前缀猜」硬 ⇒ 前缀规则不许碰（否则就是拿猜的盖了真的）。
  //   ★ t4：这份名单**不再是写死的**，是运行时读它自己的源码算出来的（见 detectRuntimePublishers）。
  const reserved = new Set(reservedTools || []);
  for (const tool of hostTools) {
    if (tools[tool]) continue;                               // ① 字面量先认领的
    if (alreadyClaimed && alreadyClaimed[tool]) continue;     // ① 宿主自带包认领的
    if (reserved.has(tool)) continue;                        // ① 已知运行时发布者登记的
    const hits = [];
    for (const src of sources) {
      for (const prefix of src.prefixes) {
        if (tool.startsWith(prefix)) hits.push({ pkgName: src.pkgName, prefix, kind: src.kind });
      }
    }
    if (hits.length === 0) continue;
    // ② 最长前缀优先
    let bestLen = 0;
    for (const h of hits) if (h.prefix.length > bestLen) bestLen = h.prefix.length;
    const best = hits.filter((h) => h.prefix.length === bestLen);
    const pkgs = [...new Set(best.map((h) => h.pkgName))];
    if (pkgs.length > 1) {
      // ③ 并列 ⇒ 不猜
      diagnostics.push({
        package: pkgs.join(' / '),
        level: 'warn',
        message: '工具 ' + tool + ' 被多个包的名字前缀同时匹配上（'
          + best.map((h) => h.pkgName + ' 的前缀「' + h.prefix + '」').join('、')
          + '）—— 一样长、分不出来 ⇒ 按「认不出」处理（不归任何包），**不猜**',
        tools: [tool],
      });
      out.conflicts += 1;
      continue;
    }
    const pkgName = pkgs[0];
    const kind = best.find((h) => h.pkgName === pkgName).kind;
    if (kind === 'host') {
      // ★ 宿主自带包：记到「宿主包的归属」那张表（归属链第 ⑤ 层看它）——
      //   **不进** profile 侧那张表（那是「profile 里的包」认领的）。
      if (hostPackageTools && typeof hostPackageTools === 'object') hostPackageTools[tool] = pkgName;
    } else {
      tools[tool] = pkgName;
      toolOwner.set(tool, pkgName);
      if (!packageTools[pkgName]) packageTools[pkgName] = [];
      if (!packageTools[pkgName].includes(tool)) packageTools[pkgName].push(tool);
      if (verdicts[pkgName] !== VERDICT_OWNER) verdicts[pkgName] = VERDICT_OWNER;
    }
    if (!out.byPackage.has(pkgName)) out.byPackage.set(pkgName, []);
    out.byPackage.get(pkgName).push(tool);
    out.claimed += 1;
  }
  return out;
}

/** 「包名 → 前缀数组」两种形状（Map / 普通对象）都认，统一成条目数组。 */
function prefixEntriesOf(source) {
  if (!source) return [];
  if (source instanceof Map) return [...source.entries()];
  if (typeof source === 'object') return Object.entries(source);
  return [];
}

/**
 * 扫启用中的包，算出「工具名 → 包名」。
 *
 * ★★ **只认宿主真的注册了的那一批**（2026-12-01，task-61）：
 *   以前这里把「源码里长得像工具名的字符串」直接当结论 ——
 *   dsh-goal-contract 因此多算了 goal_ack / goal_contract_claim / goal_query
 *   这 3 个宿主早就不注册的名字（17 vs 14）。
 *   现在候选名要与**宿主工具表**求过交集才算数。
 *
 * @param {{packages:{name:string,dir:string,version?:string,enabled:boolean}[],
 *          hostTools?:Set<string>|string[],
 *          maxFilesPerPackage?:number, maxFileBytes?:number, maxDepth?:number}} opts
 * @returns {{tools:Record<string,string>, verdicts:Record<string,string>,
 *            packageTools:Record<string,string[]>, conflicts:{tool:string,packages:string[]}[],
 *            diagnostics:{package:string,level:string,message:string,tools?:string[]}[],
 *            degraded:boolean, stats:object}}
 */
export function computeOwnership({ packages, hostTools, hostRegistry, hostPackageTools, hostPackagePrefixes, ...opts } = {}) {
  const list = Array.isArray(packages) ? packages : [];
  const tools = Object.create(null);
  const verdicts = Object.create(null);
  const packageTools = Object.create(null);
  const conflicts = [];
  const diagnostics = [];
  const toolOwner = new Map();
  // ★ 扫不到工具的包：第二轮去**它们自己的源码**里找字面量证据（不是手写兜底表）。
  const zeroToolPkgs = [];
  // ★ 宿主工具表：给了就当**权威口径**，只认宿主真的注册了的那一批。
  const host = toHostToolSet(hostTools);
  // ★ 宿主自带包（app.asar 里那些 @deepseek-ai/*）认出来的工具 ——
  //   字面量认领的 ⇒ 前缀规则一律不碰（字面量优先）；
  //   **前缀**认领的（工具名是 `前缀${变量}` 拼出来的，2026-12-07 task-7）
  //   也记进这张表 —— 它就是「宿主包的归属」那张表（归属链第 ⑤ 层看它）。
  const hostPkgTools = hostPackageTools && typeof hostPackageTools === 'object' ? hostPackageTools : {};
  // ★ 每个包声明的「名字前缀」（工具名是 `前缀${变量}` 拼出来的那种）。
  const pkgPrefixes = new Map();

  // ★ 窄表自检（2026-12-01，task-61 返工）：
  //   宿主表「比最新那份请求头小很多」= 拿到了子代理的窄表（只有 9 个工具）。
  //   这种情况**拒绝采信**：窄表会让 19 个常驻工具（14 goal + 5 continuum）
  //   从归属映射里消失 —— 正好是「本该常驻的被收起」这个最坏后果。
  //   报错、点名、并**改用本纪元的并集**顶上（并集里仍有那 19 个）。
  // ★ 窄表自检（2026-12-01，task-61 第三轮返工）—— 三种情况**一律报 error**：
  //   ① 窗口里**一个主代理会话都没有** ⇒ 宿主表不可信（只有子代理的窄表）
  //      ⇒ **拒绝采信**，而且**不再按它过滤**（宁可多算，别把常驻工具弄丢）。
  //   ② 最新那份比权威表小很多 ⇒ 最新那份是子代理窄表（权威表本身可用，继续用它）。
  //   ③ **权威表自己**比窗口里最宽的那份小很多 ⇒ 它自己也可能是窄表
  //      （以前这里什么都不查，锚点选错时 latest === authority ⇒ 判据空转 ⇒ 静默）。
  //   ★ 兜底**只用当前纪元的表**（registry.epochNames），**绝不用全局并集** ——
  //     并集里含上一个宿主纪元的表，已注销的老工具就是这么回来的。
  let hostRejected = false;
  let hostUsed = host;
  let narrowNote = '';
  const registry = hostRegistry || null;
  if (registry?.noMainTable) {
    hostRejected = true;
    hostUsed = null;   // 没有可信的表 ⇒ 不过滤（多算好过把常驻工具弄丢）
    narrowNote = '窗口里没有任何**主代理**会话的请求头（只有 ' + (registry.subSessions || 0)
      + ' 个子代理会话的窄表）—— 宿主工具表不可信，已拒绝采信，也不再按它过滤';
  } else if (registry?.narrowSuspect) {
    const ns = registry.narrowSuspect;
    if (ns.reason === 'latest-narrow') {
      narrowNote = '最新那份是窄表（' + ns.latestCount + ' 个 / 本纪元权威那份 ' + ns.authorityCount
        + ' 个）—— 已改用主代理会话的权威表';
    } else if (ns.reason === 'authority-narrow') {
      narrowNote = '权威表自己就偏窄（' + ns.authorityCount + ' 个 / 窗口里最宽的那份 ' + ns.globalMax
        + ' 个）—— 宿主工具表可能不完整';
    }
  }

  if (list.length === 0) {
    // ★ 空包清单也要跑前缀归属（2026-12-07，task-7）——
    //   宿主自带包的前缀认领跟 profile 里有没有装包**无关**。
    applyNamePrefixOwnership({
      tools,
      packageTools,
      verdicts,
      toolOwner,
      diagnostics,
      prefixes: new Map(),
      hostTools: hostUsed,
      alreadyClaimed: hostPkgTools,
      hostPrefixes: hostPackagePrefixes,
      hostPackageTools: hostPkgTools,
    });
    // ★ ⑥ 唯一映射推断（2026-12-14，t16）：没有 profile 包也要跑 ——
    //   它的证据是**宿主包之间**的族关系（宿主自带包的归属表本身就是一份现算的映射）。
    applyUniquePrefixInference({
      tools, toolOwner, packageTools, verdicts, diagnostics,
      hostTools: hostUsed,
      hostPackageTools: hostPkgTools,
      hostPrefixes: hostPackagePrefixes,
      reservedTools: new Set(),
    });
    return {
      tools, verdicts, packageTools, conflicts, diagnostics,
      hostPackageTools: hostPkgTools,
      hostToolNames: hostUsed ? [...hostUsed] : [],
      degraded: true,
      // ★ 来源层（task-91）：空结果也把这几个字段给全 —— **返回形状不因数据多少而变**。
      origins: Object.create(null),
      toolOrigins: Object.create(null),
      standaloneTools: [],
      stats: {
        packages: 0, owners: 0, absent: 0, unknown: 0, toolCount: 0, packageCount: 0, filesScanned: 0,
        originUser: 0, originBuiltin: 0, originStandalone: 0, standaloneToolCount: 0,
      },
    };
  }

  // 包名排序 —— 同一个工具被多个包注册时，先到先得，且顺序稳定。
  const ordered = [...list].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  let filesScanned = 0;

  // ★★ t4（2026-12-09）：「运行时动态注册工具」的插件 ⇒ 工具名**当场读它自己的源码**。
  //   ★ 不再有一份「某插件声明了哪些工具」的手写清单（插件一升级那份清单就过期）。
  //   ★ 读不到（没装 / 结构变了）⇒ 那个包**不出现在结果里**（不报错、不编造）。
  const runtimePublishers = detectRuntimePublishers(ordered, { hostTools: hostUsed });
  const runtimePublisherTools = new Set();
  for (const spec of runtimePublishers.values()) {
    for (const name of spec.tools) runtimePublisherTools.add(name);
  }

  const claim = (toolNames, pkgName) => {
    for (const tool of toolNames) {
      const prev = toolOwner.get(tool);
      if (prev) {
        if (!conflicts.some((c) => c.tool === tool)) {
          conflicts.push({ tool, packages: [prev, pkgName] });
        }
        continue;
      }
      toolOwner.set(tool, pkgName);
      tools[tool] = pkgName;
    }
  };

  for (const pkg of ordered) {
    if (!pkg || typeof pkg.name !== 'string' || !pkg.name) continue;
    if (pkg.enabled !== true) {
      // 没启用 ⇒ 它的工具不在宿主工具表里 ⇒ 指向它的兜底映射作废。
      verdicts[pkg.name] = VERDICT_ABSENT;
      continue;
    }
    const pkgJson = readJson(path.join(pkg.dir, 'package.json'));
    if (!pkgJson) {
      verdicts[pkg.name] = VERDICT_UNKNOWN;
      diagnostics.push({
        package: pkg.name, level: 'warn',
        message: '包 ' + pkg.name + ' 读不到 package.json，扫不了',
      });
      continue;
    }
    let res;
    try {
      res = scanPackageToolNames(pkg.dir, pkgJson, {
        maxFiles: opts.maxFilesPerPackage ?? DEFAULTS.maxFilesPerPackage,
        maxFileBytes: opts.maxFileBytes ?? DEFAULTS.maxFileBytes,
        maxDepth: opts.maxDepth ?? DEFAULTS.maxDepth,
        hostTools: hostUsed,
      });
    } catch (error) {
      verdicts[pkg.name] = VERDICT_UNKNOWN;
      diagnostics.push({
        package: pkg.name, level: 'warn',
        message: '包 ' + pkg.name + ' 扫描抛错：' + String(error),
      });
      continue;
    }
    filesScanned += res.filesScanned;
    // ★ 记下这个包声明的「名字前缀」（工具名是 `前缀${变量}` 拼出来的那种）。
    //   ★ 字面量一个都扫不到的包**也**可能有前缀 —— 那正是这一轮要认的。
    if (Array.isArray(res.namePrefixes) && res.namePrefixes.length > 0) {
      pkgPrefixes.set(pkg.name, res.namePrefixes.slice());
    }
    if (res.status !== 'ok' || res.tools.length === 0) {
      // ★★ 兜底自检（2026-12-01，task-61；2026-12-02 task-69 换了兜底来源）：
      //   启用中的包，宿主工具表说它有工具，但我们**一个都没扫到** ——
      //   这时候绝不能静默返回空（改严之后漏扫 ⇒ 本该常驻的工具被收起）。
      //   ★ 兜底**不再来自手写表**（那三张表已删）—— 改成第二轮：
      //     **不猜** —— 认不出就如实认不出。
      //     找得到 ⇒ 认；找不到 ⇒ 如实说认不出（进 unmapped 清单）。
      zeroToolPkgs.push({ pkg, res });
      verdicts[pkg.name] = VERDICT_UNKNOWN;
      continue;
    }
    verdicts[pkg.name] = VERDICT_OWNER;
    packageTools[pkg.name] = res.tools;
    claim(res.tools, pkg.name);
  }

  /* ── ⑤ 前缀归属：名字是**拼出来的**那些工具（2026-12-07，task-5）──
   *
   * ★ 这一轮跑在**字面量认领之后** ⇒ 字面量优先，前缀规则**不覆盖**。
   * ★ 判据只有一条：已注册的工具名以某包声明的**前缀**开头。
   * ★ 并列（一样长、不同包）⇒ 不猜 ⇒ 记 warn ⇒ 那个工具按「认不出」处理。
   * ★ 2026-12-07（task-7）：**宿主自带包**声明的前缀也进这一轮
   *   （同一个池子比 ⇒ 两边不会各认各的）；认领结果记进「宿主包的归属」那张表。
   */
  const prefixOwnership = applyNamePrefixOwnership({
    tools,
    packageTools,
    verdicts,
    toolOwner,
    diagnostics,
    prefixes: pkgPrefixes,
    hostTools: hostUsed,
    alreadyClaimed: hostPkgTools,
    hostPrefixes: hostPackagePrefixes,
    hostPackageTools: hostPkgTools,
    reservedTools: runtimePublisherTools,
  });

  /* ── ⑥ 唯一映射推断：拿「已认领的同族工具」反推前缀归属（2026-12-14，t16）──
   *
   * ★ 为什么在⑤后面：⑤只认**包自己声明的**前缀（模板串里那截常量）；
   *   这里认的是「**从已算出的归属**反推出来的」前缀 —— 覆盖那些名字是字面量、
   *   只是注册点隔了一层（const t = defineTool({name:'x'}) + 后文 register(t)）
   *   所以静态扫描看不见的工具。实测真机：timeline_tasks 落单，同族四个都认得出。
   * ★ 为什么在字面量之后：已有的归属**一个都不动**（硬规矩见函数注释）。
   * ★ 只认**唯一映射**：一个前缀被两个及以上包用过 ⇒ 不推断（宁可少认不可乱认）。
   */
  applyUniquePrefixInference({
    tools,
    toolOwner,
    packageTools,
    verdicts,
    diagnostics,
    hostTools: hostUsed,
    hostPackageTools: hostPkgTools,
    hostPrefixes: hostPackagePrefixes,
    reservedTools: runtimePublisherTools,
  });

  /* ── 扫不到工具的包：**如实认不出**（2026-12-02，task-70）──
   *
   * ★ 这里原来有一轮「去这个包自己的源码里找字面量」的兜底 ——
   *   它把「这个包源码里**提到**过这个工具名」当成「这个包**注册**了它」。
   *   实测后果（task-70 验收员抓到的）：
   *     dsh-better-sidebar 的 `['todo_write','create_goal','update_goal','get_goal']`
   *     这一句**顺带提到**，就被判成「侧栏插件注册了 create_goal」；
   *     dsh-ops 的工具名反而只在**注释**里出现，被当成注册点认领了。
   *   「提到」当「注册」= 另一种猜 —— **删掉**。
   *
   * ★ 现在：扫不到就是扫不到 ⇒ 它的工具名进 unmapped 清单（**显式报错**），
   *   归属链落到 ④ 宿主牌子，**不猜**。
   */
  for (const { pkg, res } of zeroToolPkgs) {
    // ★ 已知运行时发布者（2026-12-03，用户拍板）：这个包的工具名是运行时拼的、
    //   宿主不枚举，静态扫到 0 个是**预期行为**，不是异常。它已经在下面用一条
    //   info 说明「按源码声明的 N 个工具记到它名下」——再推一条「扫到 0 个工具」
    //   的 warn 就是**重复报警**，用户明确要求不要（「没在场不用报警」同理：
    //   已知原因的场景不该报警）。所以这里跳过它。
    // ★ t4：这份判断改成「**运行时识别**出来的声明」里有没有它（不再是写死的名单）。
    const knownSpec = runtimePublishers.get(pkg.name);
    if (knownSpec) continue;
    // ★ 它确实是运行时动态注册工具的包，但这次**读不到它的声明**
    //   （文件读不到 / 升级后结构变了）⇒ 如实说认不出（不猜、不编造）。
    if (RUNTIME_PUBLISHER_PACKAGES.includes(pkg.name)) {
      diagnostics.push({
        package: pkg.name,
        level: 'warn',
        message: '包 ' + pkg.name + ' 是运行时动态注册工具的插件，但**读不到它自己声明的工具名**'
          + '（文件读不到 / 结构变了）⇒ 它的工具归属按「认不出」处理（不猜、不编造）',
      });
      continue;
    }
    // ★ 有名字前缀的包：归属在**前缀那一轮**里算（2026-12-07，task-5）——
    //   认出来了 ⇒ verdict 已经是 owner ⇒ **不该**再报「扫到 0 个、认不出」。
    const prefixes = pkgPrefixes.get(pkg.name) || [];
    const claimedByPrefix = (prefixOwnership.byPackage.get(pkg.name) || []).length;
    if (claimedByPrefix > 0) continue;
    if (prefixes.length > 0) {
      // ★ 有前缀，但宿主当前没注册任何以它开头的工具 ⇒ 仍然「认不出」，
      //   但要说清楚**为什么**（不是「扫不动」，是「宿主没注册」）。
      diagnostics.push({
        package: pkg.name,
        level: 'warn',
        message: '包 ' + pkg.name + ' 扫到 0 个工具（' + (res.note || res.status)
          + '）—— 源码里认出了 ' + prefixes.length + ' 个名字前缀（' + prefixes.join('、')
          + '），但宿主当前没注册任何以它们开头的工具 ⇒ 归属按「认不出」处理，**不猜**',
      });
      continue;
    }
    diagnostics.push({
      package: pkg.name,
      level: 'warn',
      message: '包 ' + pkg.name + ' 扫到 0 个工具（' + (res.note || res.status)
        + '）—— 它的工具名不是源码里的字面量（运行时拼出来的），静态认不出 '
        + '⇒ 归属按「认不出」处理（相关工具进 unmapped 清单），**不猜**',
    });
  }

  // ★ 2026-12-04（task-18）：**未归属清单（unmapped）整套删掉了**。
  //   算不出归属的工具不再是「异常」—— 它们是**独立工具**（owner = null），
  //   设置页照常列出来、可单独勾选（见 lib/settings-page.js 的 classifyOwnership）。
  //   「不许静默」这件事由**来源层三档**（user / builtin / standalone）继续保证：
  //   每个工具在 toolOrigins 里都有明确的一档，没有「说不清」的情况。

  // ★ 窄表 ⇒ **报 error**（不是 warn）：宿主表被换成子代理的窄表时，
  //   19 个常驻工具（14 goal + 5 continuum）会从归属映射里消失 ——
  //   正好是「本该常驻的被收起」这个最坏后果，必须叫出来。
  if (narrowNote) {
    diagnostics.push({
      package: '(宿主工具表)', level: 'error',
      message: '【宿主工具表自检失败】' + narrowNote
        + ' —— 窄表会让本该常驻的工具从归属映射里消失（后果比多算严重得多），已叫出来',
    });
  }
  const ownerCount = Object.values(verdicts).filter((v) => v === VERDICT_OWNER).length;
  const absentCount = Object.values(verdicts).filter((v) => v === VERDICT_ABSENT).length;
  const unknownCount = Object.values(verdicts).filter((v) => v === VERDICT_UNKNOWN).length;

  /* ── ④ 来源层（task-91）：这个包/工具是**哪来的** ──
   *
   * ★ 判据只有「**目录/包名的存在性**」，**不扫源码找工具注册点**：
   *   - 目录在 profile 的 node_modules 下 ⇒ 'user'（用户自己装的第三方）
   *   - 名字在宿主 app.asar 自带包集合里 ⇒ 'builtin'（宿主内置）
   *   - 其它 ⇒ 'standalone'（独立工具：不属于任何包）
   */
  const originOpts = {
    asarPath: opts.asarPath,
    hostPackageNames: opts.hostPackageNames,
    hostPackageSource: opts.hostPackageSource,
  };
  const hostBundledNames = hostBundledPackageNames(originOpts).names;
  // ★ hostPkgTools 已在函数开头算好（那里要用它做「字面量优先」的判断）。

  // ★ ⑤ 已知运行时发布者（2026-12-03）：有些插件（dsh-ops）的工具名是运行时拼的、
  //   宿主不枚举它们 ⇒ 前面几层永远认不出。这里在**确实装着**那个包时，按它源码
  //   声明的清单把工具记到它名下；没装就完全不动。
  applyKnownRuntimePublishers({
    tools,
    packageTools,
    verdicts,
    hostToolNames: hostUsed ? [...hostUsed] : null,
    packages: ordered,
    specs: runtimePublishers,
    verdictOwner: VERDICT_OWNER,
    diagnostics,
  });
  const origins = Object.create(null);
  // 宿主自带的包 ⇒ 内置。
  for (const n of hostBundledNames) origins[n] = ORIGIN_BUILTIN;
  // profile 里的包 ⇒ 按**它装在哪**判（目录说了算，包名只是兜底）。
  for (const pkg of ordered) {
    if (!pkg || typeof pkg.name !== 'string' || !pkg.name) continue;
    origins[pkg.name] = resolvePackageOrigin(pkg, originOpts);
  }
  // 工具的来源跟着它的包走；不属于任何包的 ⇒ 独立工具。
  const toolOrigins = Object.create(null);
  for (const [tool, pkgName] of Object.entries(tools)) {
    toolOrigins[tool] = origins[pkgName] || ORIGIN_STANDALONE;
  }
  for (const [tool, pkgName] of Object.entries(hostPkgTools)) {
    if (!toolOrigins[tool]) toolOrigins[tool] = origins[pkgName] || ORIGIN_BUILTIN;
  }
  const standaloneTools = [];
  for (const name of hostUsed || []) {
    if (tools[name]) continue;
    if (hostPkgTools[name]) continue;
    standaloneTools.push(name);
    toolOrigins[name] = ORIGIN_STANDALONE;
  }
  const originUserCount = Object.values(origins).filter((v) => v === ORIGIN_USER).length;
  const originBuiltinCount = Object.values(origins).filter((v) => v === ORIGIN_BUILTIN).length;
  const originStandaloneCount = Object.values(origins).filter((v) => v === ORIGIN_STANDALONE).length;

  return {
    tools,
    verdicts,
    packageTools,
    conflicts,
    diagnostics,
    // ★ ④ 来源层（task-91）：包名 → 'user' | 'builtin' | 'standalone'
    origins,
    // ★ 工具名 → 同样的三档（独立工具记 'standalone'）。
    toolOrigins,
    // ★ 不属于任何包的工具（宿主牌子那些）。
    standaloneTools,
    // ★ ③ 宿主自带包（app.asar 里自带的 @deepseek-ai/* 宿主包）认出来的归属。
    //   （字面量认领的 + **前缀**认领的，2026-12-07 task-7）
    hostPackageTools: hostPkgTools,
    // ★ 宿主真的注册了哪些工具（④ 宿主牌子就是拿它减出来的）。
    hostToolNames: hostUsed ? [...hostUsed] : [],
    degraded: false,
    stats: {
      packages: ordered.length,
      owners: ownerCount,
      absent: absentCount,
      unknown: unknownCount,
      toolCount: Object.keys(tools).length,
      packageCount: new Set(Object.values(tools)).size,
      filesScanned,
      hostTableSize: hostUsed ? hostUsed.size : null,
      hostTableRejected: hostRejected,
      hostTableNote: narrowNote,
      errors: diagnostics.filter((d) => d.level === 'error').length,
      // ★ 来源层的三档计数（task-91）：包按来源分三类；独立工具另计。
      originUser: originUserCount,
      originBuiltin: originBuiltinCount,
      originStandalone: originStandaloneCount,
      standaloneToolCount: standaloneTools.length,
    },
  };
}

/* ────────────────────── ③ 指纹 + 缓存 ────────────────────── */

/**
 * 算「插件清单指纹」：包名 + 版本 + enabled 标记。
 *
 * ★ 为什么这三样都要进指纹：
 *   - 包名：装/卸一个包 ⇒ 重扫；
 *   - 版本：同一个包升级了（工具可能变了）⇒ 重扫；
 *   - enabled：**关掉一个包 ⇒ 必须重扫**（否则缓存里还留着它的工具，
 *     机制就退化成「表」，用户一关插件又对不上 —— 那正是要消灭的病）。
 *
 * @param {{name:string,version?:string,enabled:boolean}[]} packages
 * @returns {string} sha256 十六进制
 */
export function fingerprintOf(packages) {
  const list = Array.isArray(packages) ? packages : [];
  const shape = list
    .map((p) => `${p?.name || ''}@${p?.version || ''}:${p?.enabled === true ? 'on' : 'off'}`)
    .sort()
    .join('\n');
  return createHash('sha256').update(shape, 'utf8').digest('hex');
}

/**
 * 取（必要时算）运行时归属结果，带缓存。
 *
 * 缓存落在 `<dataDir>/tool-ownership.json`；指纹没变就直接读缓存，不重扫。
 * 任何一步失败都**降级**（degraded=true / 空结果），**绝不抛错**。
 *
 * ★ 缓存指纹现在**包含宿主工具表**（2026-12-01，task-61）：
 *   归属是「源码候选 ∩ 宿主工具表」，宿主那张表变了，归属就得重算 ——
 *   否则宿主新注册/注销了工具，缓存里的归属还是老的。
 *
 * @param {{dataDir?:string, cacheFile?:string, packages:object[],
 *          force?:boolean, log?:object, hostTools?:Set<string>|string[],
 *          hostRegistry?:object}} opts
 */
export function loadOwnership({ dataDir, cacheFile, packages, force = false, log, hostTools, hostRegistry, currentHostToolNames } = {}) {
  const list = Array.isArray(packages) ? packages : [];
  const packageFingerprint = fingerprintOf(list);
  const file = cacheFile || path.join(dataDir || path.join(os.homedir(), '.dsh'), OWNERSHIP_CACHE_FILE);

  // ★★ 2026-12-14（t6，t5 复核 F1）：**当前**的那份宿主工具表（**不累积**）。
  //   · `hostToolNames` 那份是**累积**的（旧表 ∪ 本次表，只增不减）
  //     ⇒ 插件停用/卸载后它的工具名永远被当成「存在」⇒ **不许**拿它当存在性判据；
  //   · 这一份 = **此刻**这张表（当前作用域的已知/可收/可见三份取并）
  //     ⇒ 设置路由拿它当「宿主此刻注册着它」的判据之一，并**落盘**（插件刚起来、
  //     还没跑过一轮会话时，路由也读得到它 —— 不靠「等一轮」）。
  const currentHostNames = toHostToolSet(currentHostToolNames);

  // ★ 宿主真的注册的工具表（权威口径）。读不到 ⇒ 不做过滤（老行为）。
  let registry = hostRegistry || null;
  let host = toHostToolSet(hostTools);
  if (!host) {
    try {
      registry = readHostToolRegistry({ dshHome: dshHome(), lookbackHours: 72, maxSessionFiles: 120 });
      host = registry.names && registry.names.size > 0 ? registry.names : null;
    } catch {
      registry = null;
      host = null;
    }
  }  const hostFingerprint = host
    ? createHash('sha256').update([...host].sort().join('\n'), 'utf8').digest('hex').slice(0, 16)
    : 'no-host-table';

  // ★ 旧快照（本次要跟它比）：缓存文件里那一份。
  //   ★ force 只是「不信任缓存命中判定」，**照样要读旧快照** —— 改名推断比的就是它。
  const cached = readJson(file);
  // ★ 上一次落盘的「当前表」（这一轮没给新的 ⇒ 沿用上一次，别把它抹掉）。
  const previousCurrent = Array.isArray(cached && cached.currentHostToolNames) ? cached.currentHostToolNames : [];

  if (!force) {
    // ★ 缓存命中要**两个指纹都对**：
    //   `fingerprint` = 包清单指纹（**保持老格式**：浏览器半侧产物烘的就是它，
    //   改了它 lib/client.js 立刻过期，而那不是本单能碰的文件）；
    //   `hostFingerprint` = 宿主工具表指纹（宿主那张表变了，归属就得重算）。
    if (cached && cached.version === OWNERSHIP_CACHE_VERSION
      && cached.fingerprint === packageFingerprint
      && cached.hostFingerprint === hostFingerprint) {
      return {
        ...cached,
        cacheHit: true,
        cacheFile: file,
        durationMs: 0,
        currentHostToolNames: currentHostNames ? [...currentHostNames].sort() : previousCurrent,
      };
    }
  }

  // ★ ③ 宿主自带包：读宿主 app.asar，算出「哪些工具是宿主自带包注册的」。
  //   读不到就当没有（**如实说**，不猜）—— 那部分工具会落进 unmapped 清单。
  const hostBundled = readHostBundledPackages({ hostTools: host, log });
  const hostPackageTools = hostBundled.tools || {};

  const started = Date.now();
  let result;
  try {
    result = computeOwnership({
      packages: list, hostTools: host, hostRegistry: registry, hostPackageTools,
      // ★ 宿主自带包声明的「名字前缀」（工具名是 `前缀${变量}` 拼出来的那种）——
      //   2026-12-07 task-7：跟 profile 包的前缀**同一个池子**里比（不各认各的）。
      hostPackagePrefixes: hostBundled.prefixes || {},
      // ★ 来源层（task-91）：宿主自带包名**已经读到了** ⇒ 直接传进去，
      //   不用再读一次 app.asar（省一次磁盘读）。
      hostPackageNames: (hostBundled.packages || []).map((p) => p.name),
      hostPackageSource: hostBundled.source || '',
    });
  } catch (error) {
    const warn = typeof log?.warn === 'function' ? log.warn : () => {};
    warn(`dsh-tool-visibility: 算工具归属失败（已降级）：${String(error)}`);
    result = {
      tools: {}, verdicts: {}, packageTools: {}, conflicts: [], diagnostics: [],
      hostPackageTools, hostToolNames: host ? [...host] : [],
      degraded: true,
      origins: {}, toolOrigins: {}, standaloneTools: [],
      stats: {
        packages: 0, owners: 0, absent: 0, unknown: 0, toolCount: 0, packageCount: 0, filesScanned: 0,
        originUser: 0, originBuiltin: 0, originStandalone: 0, standaloneToolCount: 0,
      },
    };
  }

  // ★ 兜底自检的结果必须**说出来**：哪个包扫到 0 个、宿主那边有几个、顶上来的是哪几个。
  const errorLevel = (result.diagnostics || []).filter((d) => d.level === 'error');
  if (errorLevel.length > 0) {
    const report = typeof log?.error === 'function' ? log.error : log?.warn;
    if (typeof report === 'function') {
      for (const d of errorLevel) report('dsh-tool-visibility: 【工具归属自检失败】' + d.message);
    }
  }

  // ★★ 2026-12-07（task-31）：「工具名历史」+ 改名推断。
  //   ★ 为什么必须有历史：判定「某个工具名是不是第一次出现」**必须有历史可比**，
  //     没有它就只能靠猜（猜出来的改名是编的）。
  //   ★★★ 2026-12-08（task-36）：历史改成**累积并集**（**只增不减**）——
  //     「新一份 = 旧历史 ∪ 本次三份来源（tools / hostPackageTools / hostToolNames）」，
  //     任何一次工具表变窄都**不许**把名字从历史里删掉。
  //     （以前存的是「上一次看到的工具表」⇒ 工具表一窄，那些名字就从历史里消失；
  //      再回来时被判成「第一次出现」⇒ 被「新工具默认收起」收掉 ⇒ 永远回不来。
  //      真机事故：skill / subagent / agent_teams_update_task。）
  const history = updateToolNameHistory(cached, {
    tools: result.tools || {},
    hostPackageTools: result.hostPackageTools || hostPackageTools || {},
    hostToolNames: result.hostToolNames || (host ? [...host] : []),
  });
  const currentNames = history.observed;
  const previousNames = history.historyBefore;
  const renameInfo = inferRenamedTools({
    knownToolNames: previousNames,
    tools: (cached && cached.tools && typeof cached.tools === 'object') ? cached.tools : {},
    toolNames: currentNames,
    currentTools: result.tools || {},
  });

  // ★★★ 2026-12-14（t10，复核 F1）：「工具 → 包」映射的**累积**那份（**不裁剪**）。
  //   · 上一轮缓存里那份（可能有**已经卸载**的包留下的归属）；
  //   · 上一轮缓存里那份 tools（卸载那一刻它还在 ⇒ 归属保得住）；
  //   · 这一轮扫出来的 tools（当前在场的包）；
  //   · 宿主自带包的归属（hostPackageTools）—— 它们永远在（宿主应用的一部分）。
  const toolOwnersEverSeen = { ...(cached && cached.toolOwnersEverSeen && typeof cached.toolOwnersEverSeen === 'object' ? cached.toolOwnersEverSeen : {}) };
  for (const map of [
    (cached && cached.tools && typeof cached.tools === 'object') ? cached.tools : {},
    (cached && cached.hostPackageTools && typeof cached.hostPackageTools === 'object') ? cached.hostPackageTools : {},
    result.tools || {},
    result.hostPackageTools || hostPackageTools || {},
  ]) {
    for (const [tool, pkg] of Object.entries(map)) {
      if (typeof tool !== 'string' || !tool) continue;
      if (typeof pkg !== 'string' || !pkg) continue;
      toolOwnersEverSeen[tool] = pkg;
    }
  }
  // ★ 这一轮**已安装清单**（包名）—— 剪枝判据的第二条腿：「归属包不在清单里 ⇒ 卸载了」。
  const installedPackageNames = list
    .filter((pkg) => pkg && typeof pkg.name === 'string' && pkg.name)
    .map((pkg) => pkg.name)
    .sort();
  const payload = {
    version: OWNERSHIP_CACHE_VERSION,
    // ★ `fingerprint` 保持**老格式**（只有包清单指纹）：浏览器半侧产物烘的就是它，
    //   换了格式 lib/client.js 立刻过期，而那不是本单能碰的文件。
    fingerprint: packageFingerprint,
    packageFingerprint,
    hostFingerprint,
    hostToolCount: host ? host.size : 0,
    hostToolSource: registry?.note || (host ? '外部传入' : '读不到宿主工具表'),
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    tools: result.tools,
    verdicts: result.verdicts,
    packageTools: result.packageTools,
    conflicts: result.conflicts,
    diagnostics: result.diagnostics || [],
    // ★★★ 2026-12-14（t10，复核 F1）：「工具 → 包」映射的**累积**那份（**不裁剪**）。
    //   ★ 为什么要有它：上面那份 `tools` 每轮按**当前装着的包**重算 ⇒
    //     某个包被**卸载**之后，它的工具名就从这份里消失了 ⇒ 剪枝看不见它
    //     ⇒ 它留在累积的 hostToolNames 里，页面上还列得出来（用户能勾一个
    //     根本不存在的工具，统计页也不标「已移除」）。
    //   ★ 这一份**只增不减**：每次扫描把「上一轮那份」并进来 ⇒
    //     卸载那一刻（包清单变了 ⇒ 缓存失效 ⇒ 重新扫描）正好把它的归属**留下来**。
    //   ★ 宿主自带包的归属也在里面（hostPackageTools）⇒ 设置页据此把它们排除在剪枝之外。
    toolOwnersEverSeen: toolOwnersEverSeen,
    // ★★ 这一轮**已安装清单**里的包名（剪枝判据用：「归属包不在清单里 ⇒ 卸载了」）。
    //   ★ 存进缓存是为了：插件刚起来、运行时槽位还没填上时，路由也读得到这份清单。
    installedPackages: installedPackageNames,
    // ★ ③ 宿主自带包的归属（工具 → @deepseek-ai/* 宿主包名），**能用包名就用包名**。
    // ★★★ 2026-12-14（t13，复核 F1）：宿主包扫描**失败**时**不许**把上一轮那份覆盖成空。
    //   ★ 判据与理由见 pickHostPackageTools（纯函数，好单独钉住）。
    hostPackageTools: pickHostPackageTools({
      scanKnown: hostBundled.packagesKnown === true,
      scanned: result.hostPackageTools,
      previous: cached && cached.hostPackageTools,
    }),
    hostPackageSource: hostBundled.source || '',
    hostPackageError: hostBundled.error || null,
    hostPackageDiag: hostBundled.diag || '',
    // ★★★ 2026-12-14（t13，复核 F1）：「宿主包清单**知不知道**」——
    //   扫描失败（读不到 asar / 定位不到 / 里面一个宿主包都没有）⇒ **false**。
    //   ★ 设置路由的幽灵剪枝靠它 fail-safe：**不知道就不按「不在已安装清单里」剪**
    //     （那 30 个宿主自带工具全靠这份排除名单才不被误剪）。
    hostPackagesKnown: hostBundled.packagesKnown === true,
    hostPackageCount: (hostBundled.packages || []).length,
    // ★ ④ 宿主工具表（宿主牌子就是拿它减出来的，**不是手写名单**）。
    hostToolNames: result.hostToolNames || (host ? [...host] : []),
    // ★★ 2026-12-14（t6，t5 复核 F1）：**当前**的那份宿主工具表（**不累积**）——
    //   「存在性判据」认它；上面那份累积表只给归属映射用（它的幽灵不许进名单）。
    currentHostToolNames: currentHostNames ? [...currentHostNames].sort() : previousCurrent,
    // ★★ 2026-12-07（task-31）：「工具名历史」（**排序**，便于逐字节比对）。
    //   ★★★ 2026-12-26（t1）：它只是**观测记录**（改名推断的比较基准），**不再兼作定档凭据**。
    //   ★★★ 2026-12-08（task-36）：**累积并集，只增不减** ——
    //     存的是「到本轮为止见过的全部工具名」，不是「本轮看到的那一批」。
    //     ⇒ 工具表变窄（插件被关掉 / 子代理会话看不到）**不会**把名字从历史里删掉。
    knownToolNames: history.accumulated,
    // ★ **到上一轮为止**的观测历史（改名推断用它算「哪个旧名消失了 / 这个新名是不是改名来的」）。
    //   ★ 为什么**不含本轮**：本轮新出现的名字要被 inferRenamedTools 认成「appeared」，才能推断改名。
    //   ★ 它**不再**决定「还算不算新工具」：那由下面的 settledToolNames / pendingHiddenToolNames 决定；
    //     旧载荷没有那两个字段时才按它读一次迁移基线。
    previousToolNames: previousNames,
    // ★ 改名推断的结果：新名 → 旧名（判定层拿它让新名沿用旧名的状态）。
    renamedTools: Object.fromEntries(renameInfo.renamed),
    // ★ 说不准是不是改名的那些新名（按「新工具默认值」处理 + 供设置页展示）。
    ambiguousTools: renameInfo.ambiguous,
    // ★★★ 2026-12-26（t1）：观测历史（knownToolNames / previousToolNames）只用于改名比较；
    //   「按默认/改名规则定档」是**另一份状态**，单独持久化，与历史分开：
    //   · settledToolNames —— 已定档（基线老工具 / 默认或改名判常驻 / 已写回 hiddenTools 的）；
    //   · pendingHiddenToolNames —— 判定为收起但还没确认写回 hiddenTools 的（写回失败/重启后重试）。
    //   两份都由宿主收窄层算完判定后经 saveOwnershipDecisionState 原子更新；这里只做原样携带，
    //   这样 loadOwnership 重扫不会把未落账的待定状态冲掉（旧载荷没有这两个字段 ⇒ 不写，读时按旧口径迁移）。
    decisionStateVersion: DECISION_STATE_VERSION,
    ...(cached && Array.isArray(cached.settledToolNames)
      ? { settledToolNames: sortedToolNames(cached.settledToolNames) }
      : {}),
    ...(cached && Array.isArray(cached.pendingHiddenToolNames)
      ? { pendingHiddenToolNames: sortedToolNames(cached.pendingHiddenToolNames) }
      : {}),
    // ★ 来源层（task-91）**故意不写进缓存载荷**：
    //   载荷形状一变 ⇒ 缓存版本就得抬 ⇒ 运行时缓存被整份重算重写（scannedAt 变了）
    //   ⇒ 浏览器半侧烘出来的产物（lib/client.js / docs/settings-preview.html）立刻过期
    //   ⇒ 要让它重新一致就得**改那两个产物文件** —— 那是**另一张单**的事
    //   （接线 + 重烘产物），不在本单「只改 lib/tool-ownership.js」的范围里。
    //   来源层活在 computeOwnership() 的返回值里 —— 要用它的人从那儿取。
    degraded: result.degraded,
    stats: result.stats,
  };
  writeJsonAtomic(file, payload, log);
  return { ...payload, cacheHit: false, cacheFile: file };
}

/* ────────────────────── 定位 profile / node_modules ────────────────────── */

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));

/** 本插件自己的包名（lib/ 的上一级 package.json）。 */
function selfPackageName() {
  const pj = readJson(path.resolve(SELF_DIR, '..', 'package.json'));
  return typeof pj?.name === 'string' ? pj.name : '';
}

function realpathOrSelf(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/**
 * DSH 根目录 —— `<DSH_HOME>`，没设就 `~/.dsh`。
 *
 * ★ `override`（可选）：自检/单元测试用，显式指定根目录。
 *   优先级 **override > 环境变量 > ~/.dsh**，与已删除的名单模块当年那套口径一致。
 *   不传参数时行为与以前完全一样（现有调用点一个都没改）。
 *
 * @param {string} [override]
 * @returns {string}
 */
function dshHome(override) {
  const explicit = typeof override === 'string' ? override.trim() : '';
  if (explicit) return explicit;
  return process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
}

/**
 * 找出「当前这个宿主进程在用的 profile 的 node_modules」。
 *
 * ★ 为什么不能用「本文件往上找 node_modules」这一条路：
 *   本机插件是用 `link:` 装进 profile 的（软链），**宿主解析软链后**
 *   `import.meta.url` 指向的是**源码目录**（工作区里），不在任何 node_modules 下面。
 *   只认软链路径 ⇒ 永远定位不到 ⇒ 机制在真机上等于没上线。
 *
 * 所以这里按**三条路**依次试，谁先给出真实的 node_modules 就用谁：
 *   ① 环境变量 DSH_PROFILE + DSH_HOME —— 宿主进程里带的，最直接；
 *   ② 本文件往上找最近的 node_modules —— 没被软链解析时走这条；
 *   ③ 扫 <DSH_HOME>/profiles 下面每个 profile 的 node_modules，找**装着本插件**的那个
 *      （用 realpath 比对，能认出软链装的）；认不出就取第一个装着本插件的。
 *
 * 三条都失败 ⇒ 返回 null（调用方降级回静态表，**不猜**）。
 *
 * @param {string} [moduleFile] import.meta.url 或 __filename
 * @returns {{profileDir:string, nodeModules:string, how:string}|null}
 */
export function locateProfileDir(moduleFile) {
  /** @type {{nodeModules:string, how:string}[]} */
  const found = [];
  const push = (nodeModules, how) => {
    if (!nodeModules) return;
    if (found.some((f) => f.nodeModules === nodeModules)) return;
    try { if (!fs.statSync(nodeModules).isDirectory()) return; } catch { return; }
    found.push({ nodeModules, how });
  };

  // ① 环境变量
  const profile = process.env.DSH_PROFILE?.trim();
  if (profile && /^[A-Za-z0-9._-]+$/.test(profile)) {
    push(path.join(dshHome(), 'profiles', profile, 'node_modules'), 'env:DSH_PROFILE=' + profile);
  }

  // ② 本文件往上找 node_modules
  let file = '';
  try { file = moduleFile || fileURLToPath(import.meta.url); } catch { file = ''; }
  if (file) {
    let dir = path.dirname(file);
    for (let i = 0; i < 8; i += 1) {
      if (path.basename(dir) === 'node_modules') { push(dir, 'module-path'); break; }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  // ③ profiles/* 里认领（软链装的走这条）
  const selfName = selfPackageName();
  if (selfName) {
    const profilesDir = path.join(dshHome(), 'profiles');
    let entries = [];
    try { entries = fs.readdirSync(profilesDir, { withFileTypes: true }); } catch { entries = []; }
    const selfReal = realpathOrSelf(path.resolve(SELF_DIR, '..'));
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const nm = path.join(profilesDir, e.name, 'node_modules');
      const candidate = path.join(nm, selfName);
      if (!fs.existsSync(candidate)) continue;
      if (realpathOrSelf(candidate) === selfReal) {
        // 软链指向的正是这份源码 —— 它就是装了这个插件的那个 profile，排最前。
        found.unshift({ nodeModules: nm, how: 'profiles-scan(realpath):' + e.name });
      } else {
        push(nm, 'profiles-scan:' + e.name);
      }
    }
  }

  if (found.length === 0) return null;
  const chosen = found[0];
  return {
    profileDir: path.dirname(chosen.nodeModules),
    nodeModules: chosen.nodeModules,
    how: chosen.how,
  };
}
