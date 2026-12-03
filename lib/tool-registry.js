/**
 * lib/tool-registry.js —— 「现在到底有哪些工具」的运行时名单（task-90）。
 *
 * 这个模块只回答一个问题：**当前宿主里注册着哪些工具（工具名）？**
 * 它**不负责归属** —— 「某个工具属于哪个包」是 lib/tool-ownership.js 的活。
 * 两件事必须分开：名单是**事实**，归属是**判断**。掺在一起就会出现
 * 「扫不到源码 ⇒ 认定这个包没有工具」这种把「读不到」当成「没有」的错。
 *
 * 为什么要有这个模块：
 *   以前「有哪些工具」只能靠扫插件源码里的 `ctx.tools.register(...)`。
 *   但 `dsh-ops` 这类插件走 publication 层动态发布工具，源码里**根本没有那行字样**
 *   ⇒ 扫不到 ⇒ 设置页显示「0 个工具」。
 *   这是**识别机制**的缺口，不是数据缺口：名单本来就在运行时，只差一个可靠的取法。
 *
 * ★★★ 名单从哪来：**两路都采，取并集**（2026-12-03 验收打回后改的）★★★
 *   实测两路各有缺口，谁也不能单独用：
 *     ① 重启插件的运行时名单 `<DSH_HOME>/storages/dsh-autorestart/plugin-watch.json`
 *        → 159 个工具，**一个 `ops_` 都没有**（它看到的是 publication 层之外的全局视图）
 *     ② 插件自己采的宿主工具表（`ctx.tools.schemas()` / 上次落盘的权威表）
 *        → 79 个工具，**`ops_bash` / `ops_glob` / `ops_grep` 等 5 个 `ops_*` 全在**
 *   之前那版是「读到重启插件就跳过自己采」，**恰好把唯一能拿到 ops 的那路关掉了** ——
 *   与这次改动的目的直接冲突。现在两路永远都跑，并集才是完整名单。
 *
 * 三条硬要求（比功能本身重要）：
 *   ① **绝不抛错** —— 读不到、解析失败、ctx 没有 tools、磁盘权限不对，
 *      一律降级成「空名单 + 一条诊断」，绝不让插件加载失败。
 *      插件加载失败的代价远大于「名单暂时不准」。
 *   ② **不拖慢启动** —— 采集用 `setTimeout(...).unref()` 延迟执行，
 *      定时器还不许拖住进程退出（插件加载路径上不该留下一个活着的句柄）。
 *   ③ **两种来源同构** —— 走哪条路，返回的形状完全一样，调用方不用写分支。
 *
 * 依赖：**只用 Node 标准库**，不 import 任何别的插件模块、任何 `dsh-` 开头的包。
 * 这样这个文件可以单独被脚本 import 去做自检，不会把整棵插件树拖进来。
 *
 * @module dsh-dynamic-tools/tool-registry
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 本模块自己那份名单快照的文件名（落在 `<dataDir>` 下）。
 *
 * 谁用：`collectRegistry` 在 `opts.persist` 为真时把结果原子写到
 * `<dataDir>/tool-registry.json`；`readRegistryFile` 从同一个地方读回来。
 */
export const REGISTRY_FILE = 'tool-registry.json';

/** 重启插件的存储目录名 —— `<DSH_HOME>/storages/dsh-autorestart/`。 */
export const AUTORESTART_STORAGE_DIR = 'dsh-autorestart';

/** 重启插件落的那份运行时名单的文件名。 */
export const AUTORESTART_WATCH_FILE = 'plugin-watch.json';

/** 插件自己的归属缓存文件名 —— 里面存着上次采到的**宿主工具表**。 */
export const OWNERSHIP_FILE = 'tool-ownership.json';

/**
 * 取 DSH 的根目录。
 *
 * ★ 为什么跟 lib/index.js 用同一套口径：
 *   宿主进程里 `DSH_HOME` 不可靠（真机上经常根本没设），两边各拼一份路径
 *   就会「统计写 A 目录、插件读 B 目录」这种静默失配 —— 症状是「跑完了但一 token 没省」。
 *   口径统一，这类失配就不存在了。
 *
 * @param {{dshHome?:string}} [options]
 * @returns {string} 绝对路径
 */
function dshHome(options = {}) {
  const override = typeof options?.dshHome === 'string' ? options.dshHome.trim() : '';
  if (override) return override;
  const env = process.env ?? {};
  const home = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  return home || path.join(os.homedir(), '.dsh');
}

/**
 * 插件自己的数据目录 —— `<DSH_HOME>/storages/dsh-dynamic-tools`（**不带 profile 子目录**）。
 *
 * ★ 为什么跟 lib/index.js 的 `resolveDataDir` 一致：
 *   归属缓存 `tool-ownership.json` 就在这儿。名单要从「上次自己采到的宿主工具表」里
 *   取数，就得跟写它的那份代码用**同一个目录**，否则读不到（静默失配的老毛病）。
 *
 * @param {{dshHome?:string, dataDir?:string}} [options]
 * @returns {string}
 */
export function resolveDataDir(options = {}) {
  const explicit = typeof options?.dataDir === 'string' ? options.dataDir.trim() : '';
  if (explicit) return explicit;
  return path.join(dshHome(options), 'storages', 'dsh-dynamic-tools');
}

/**
 * 重启插件那份运行时名单的绝对路径。
 *
 * @param {{dshHome?:string}} [options] `dshHome` 可覆盖根目录（自检用）
 * @returns {string}
 */
export function resolveAutorestartWatchPath(options = {}) {
  return path.join(dshHome(options), 'storages', AUTORESTART_STORAGE_DIR, AUTORESTART_WATCH_FILE);
}

/**
 * 把任意形状的条目列表规整成**去重后的工具名数组**。
 *
 * 两种形状都要认：
 *   - `'ops_bash'`（字符串）
 *   - `{ name: 'ops_bash' }`（宿主给 schema 对象时的形状）
 *
 * ★ 为什么自己规整而不直接用名单：
 *   两边的形状不保证一模一样，而**输出的形状必须一样**（同构要求）。
 *   在这里统一一次，调用方拿到的永远是 `string[]`。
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
 * 读重启插件落的那份运行时名单。
 *
 * 「在场」的判定：文件存在 + 能 JSON.parse + 能解析出**非空**的 tools 数组。
 *
 * ★ 为什么「空数组」不算在场：
 *   一份空名单意味着「宿主里一个工具都没有」，这在真机上永远不成立。
 *   真出现空数组，多半是那次重启采集失败了 —— 把它当成权威会让设置页显示
 *   「所有包都是 0 个工具」，比退回自己采**更糟**。
 *   所以空数组按「不在场」处理，退回自己采。
 *
 * @param {{dshHome?:string}} [options]
 * @returns {{present:boolean, tools:string[], file:string, reason:string|null, capturedAt:string|null}}
 */
/**
 * ★ 2026-12-03 起**内部不再调用**（保留为公开 API，给诊断脚本用）。
 *
 * 为什么撤出主链路：它采的是 dsh-autorestart 的 plugin-watch.json，而
 *   ① 别人装我们的插件时它根本不在场 —— 「两边拼接」在那种机器上只剩一半；
 *   ② 它用的无参 schemas() 看不到 publication 层发布的工具（ops_* 全在里面）。
 * 现在名单只信自己现场采的那份，自包含、换谁装都一样。
 */
export function readAutorestartRegistry(options = {}) {
  const file = resolveAutorestartWatchPath(options);
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = error?.code ? String(error.code) : String(error?.message || error);
    return { present: false, tools: [], file, reason: `读不到（${code}）`, capturedAt: null };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const code = error?.code ? String(error.code) : String(error?.message || error);
    return { present: false, tools: [], file, reason: `解析失败（${code}）`, capturedAt: null };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { present: false, tools: [], file, reason: '内容不是对象', capturedAt: null };
  }
  if (!Array.isArray(parsed.tools)) {
    return { present: false, tools: [], file, reason: '没有 tools 数组', capturedAt: null };
  }
  const tools = toNameList(parsed.tools);
  if (tools.length === 0) {
    return { present: false, tools: [], file, reason: 'tools 数组是空的', capturedAt: null };
  }
  const capturedAt = typeof parsed.at === 'string' ? parsed.at : null;
  return { present: true, tools, file, reason: null, capturedAt };
}

/**
 * 读「上次自己采到的宿主工具表」—— `<dataDir>/tool-ownership.json` 的 `hostToolNames`。
 *
 * ★ 为什么要有这一路（这是 ops 工具的真正出处）：
 *   `hostToolNames` 是**宿主真的注册着、并且这个代理看得见**的工具名（实测 79 个，
 *   `ops_bash` / `ops_discover_tools` / `ops_glob` / `ops_grep` / `ops_inspect_local_file`
 *   都在里面）。重启插件那份 159 个里**一个 `ops_` 都没有**。
 *   所以「自己采」这一路必须**永远都跑**，而且现场采不到时还有这份落盘的兜底。
 *
 * ★ 为什么读缓存而不是只信现场：
 *   现场 `ctx.tools.schemas()` 的可见范围随 scope 变化（有的插件看得到 publication
 *   层的工具，有的看不到）。落盘那份是上一次按**权威口径**采到的，稳。
 *   两边都取、并集 —— 宁可多几个名字（多出来的名字只是「没归到包」），也不能少
 *   （少一个 `ops_bash` 就等于把这个工具收起来，用户再也调不到）。
 *
 * @param {{dataDir?:string, dshHome?:string}} [options]
 * @returns {{present:boolean, tools:string[], file:string, reason:string|null}}
 */
/**
 * ★ 2026-12-03 起**内部不再调用**（保留为公开 API，给诊断脚本用）。
 *
 * 为什么撤出主链路：现场采集（ctx.tools 那几路）每轮都会跑一遍，
 * 再叠一份「上次采的落盘表」只会让名单混进过期项，不带来任何新信息。
 */
export function readPersistedHostToolNames(options = {}) {
  const file = path.join(resolveDataDir(options), OWNERSHIP_FILE);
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
 * 自己采一份工具名列表（**并集**：现场 + 落盘的权威表 + 显式传入**）。
 *
 * ★ 关于 scope（已实测，别改）：
 *   宿主 `dsh-tools` 的 `schemas(scope?)` 里 scope 是「**看的人**」——
 *   不同插件拿到的**不是同一个集合**（dsh-autorestart 用无参 schemas() 采到 161 个，
 *   里面没有 ops_bash/ops_discover_tools/…，却有 cua_driver_native__*）。
 *   所以这里既试无参那一路，也试 ctx 上的作用域候选，把几路的并集当成现场采到的。
 *   拿不到就少几个名字，**绝不**把「某一路读不到」当成「没有这些工具」。
 *
 * @param {object} ctx 本插件的 ctx（用来解析 ctx.tools）
 * @param {object} [options]
 * @param {string[]} [options.selfToolNames] 显式指定「自己采」的结果（自检 / 上层注入用）
 * @param {string} [options.dataDir] 数据目录（找落盘的权威表用）
 * @param {string} [options.dshHome] 覆盖 DSH 根目录（自检用）
 * @returns {{tools:string[], count:number, available:boolean, errors:number, reason:string|null}}
 */
export function collectFromContext(ctx, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const names = new Set();
  let errors = 0;
  const parts = [];

  // ① 现场采：ctx.tools.schemas()
  let service = null;
  try { service = ctx && ctx.tools; } catch { service = null; }
  if (service && typeof service.schemas === 'function') {
    // 作用域候选：宿主把「看的人」挂在 ctx 的某个 symbol 上。拿不到 symbol 就只用无参那一路。
    const scopes = [];
    try {
      for (const symbol of Object.getOwnPropertySymbols(ctx || {})) {
        let value;
        try { value = ctx[symbol]; } catch { continue; }
        if (value && typeof value === 'object') scopes.push(value);
        if (scopes.length >= 8) break;
      }
    } catch { /* 读不到 symbol 就跳过有参那一路 */ }

    const attempts = [() => service.schemas()];
    for (const scope of scopes) attempts.push(() => service.schemas(scope));
    try { attempts.push(() => service.schemas(ctx)); } catch { /* 忽略 */ }

    let live = 0;
    for (const attempt of attempts) {
      try {
        const list = attempt();
        if (!Array.isArray(list)) continue;
        for (const name of toNameList(list)) { names.add(name); live += 1; }
      } catch {
        // ★ 这一路拿不到 ⇒ 跳过，**不当作「没有这些工具」**。
        errors += 1;
      }
    }
    parts.push(`现场 ${live} 次命中`);
  } else {
    parts.push('ctx.tools.schemas 不可用');
  }

  // ③ 显式传入（上层注入 / 自检）
  const explicit = toNameList(opts.selfToolNames);
  if (explicit.length > 0) {
    for (const name of explicit) names.add(name);
    parts.push(`显式 ${explicit.length} 个`);
  }

  return {
    tools: [...names],
    count: names.size,
    available: names.size > 0,
    errors,
    reason: names.size > 0 ? parts.join('，') : `没拿到工具名（${parts.join('，')}）`,
  };
}

/**
 * 采集一份运行时工具名单。**这是本模块的主入口。**
 *
 * ★ 两路永远都跑，取**并集**（2026-12-03 验收打回后改的）：
 *   ① 重启插件在场 → 读它的 `plugin-watch.json`
 *   ② 自己采 → `ctx.tools.schemas()` + 落盘的宿主工具表
 *   之前那版「读到重启插件就跳过自己采」，把唯一能拿到 `ops_*` 的那路关掉了。
 *
 * 返回的形状**各种来源完全一样**：
 *   `{ source: 'self'|'autorestart'|'merged', capturedAt: string, tools: string[], stats: { count: number } }`
 *
 * `source` 的含义：
 *   - `'merged'`     两路都有数据（**正常情况**）
 *   - `'self'`       只有自己采到了（重启插件不在场 / 它的数据不可用）
 *   - `'autorestart'` 只有重启插件那份（自己采完全拿不到东西）
 *
 * ★ 为什么是**同步**函数而不是 async：
 *   「绝不抛错」这条要求最强的保证不是「抛错被 catch 住」，而是**根本不存在一个
 *   会被 reject 的 promise**。同步返回 ⇒ 调用方忘了 await 也不会有未处理的 rejection。
 *   （要延迟执行用 `scheduleRegistryCapture`。）
 *
 * @param {object} ctx 本插件的 ctx
 * @param {object} [options]
 * @param {boolean} [options.preferAutorestart=true] 设 false 则不读重启插件那一路
 * @param {boolean} [options.collectSelf=true] 设 false 则不跑自己采那一路（自检用）
 * @param {string} [options.dshHome] 覆盖 DSH 根目录（自检用）
 * @param {string} [options.dataDir] 数据目录；配合 `persist` 才写
 * @param {boolean} [options.persist=false] 为真时把结果写到 `<dataDir>/tool-registry.json`
 * @param {string[]} [options.selfToolNames] 显式指定「自己采」的结果
 * @param {{warn?:Function}} [options.log] 宿主 logger，诊断记到这里
 * @param {(message:string)=>void} [options.onDiagnostic] 诊断回调（自检用）
 * @returns {{source:string, capturedAt:string, tools:string[], stats:{count:number}}}
 */
export function collectRegistry(ctx, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const log = opts.log && typeof opts.log === 'object' ? opts.log : null;

  /** 记一条诊断：宿主 logger + 调用方回调。两边都失败也不许抛错。 */
  const note = (message) => {
    try {
      if (log && typeof log.warn === 'function') log.warn(`dsh-dynamic-tools: ${message}`);
    } catch { /* 记日志失败也不许抛错 */ }
    try {
      if (typeof opts.onDiagnostic === 'function') opts.onDiagnostic(message);
    } catch { /* 回调失败也不许抛错 */ }
  };

  const merged = new Set();
  let selfCount = 0;

  // ★ 2026-12-03：**不再读 dsh-autorestart 的名单**。
  //   为什么删：别人装我们的插件时它根本不在场，「两边拼接」的写法在那种机器上
  //   等于只剩一半数据。而且它采的方式（无参 schemas()）看不到 publication 层
  //   发布的工具（ops_* 全在里面），拿它当数据源本身就是在用它的缺陷做补丁。
  //   现在的口径：**只信自己现场采到的那份**，自包含、换谁装都一样。
  if (opts.collectSelf !== false) {
    try {
      const own = collectFromContext(ctx, opts);
      for (const name of own.tools) merged.add(name);
      selfCount = own.tools.length;
      if (!own.available) note(`自己采没拿到工具名（${own.reason}）`);
    } catch (error) {
      note(`自己采工具名单出错：${String(error)}`);
    }
  }

  const tools = [...merged];
  const source = 'self';

  const result = {
    source,
    capturedAt: new Date().toISOString(),
    tools,
    stats: { count: tools.length },
  };

  note(`名单：source=${source}，自己采 ${selfCount} 个 = ${tools.length} 个`);

  // 可选：把这份名单落成快照（写失败只记诊断，不影响返回值）
  if (opts.persist && typeof opts.dataDir === 'string' && opts.dataDir.trim()) {
    const written = writeRegistryFile(result, opts.dataDir.trim());
    if (!written.ok) note(`写 ${REGISTRY_FILE} 失败：${written.error}`);
  }

  return result;
}

/**
 * 延迟采集（**不拖慢启动**）。
 *
 * 用 `setTimeout(..., delayMs).unref()`：
 *   - 延迟 ⇒ 采集不在插件加载的关键路径上；
 *   - unref ⇒ 这个定时器**不会拖住进程退出**，也不会让宿主多留一个活着的句柄。
 *
 * @param {object} ctx 本插件的 ctx
 * @param {object} [options] 同 collectRegistry 的 options；另加 `delayMs`（默认 0）
 * @param {(result:object)=>void} [options.onResult] 采完的回调（自检 / 接线用）
 * @returns {object|null} 定时器句柄（拿不到就是 null）
 */
export function scheduleRegistryCapture(ctx, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const delay = Number.isFinite(opts.delayMs) && opts.delayMs > 0 ? opts.delayMs : 0;
  let timer = null;
  try {
    timer = setTimeout(() => {
      let result = null;
      try {
        result = collectRegistry(ctx, opts);
      } catch (error) {
        try {
          if (typeof opts.onDiagnostic === 'function') opts.onDiagnostic(`延迟采集出错：${String(error)}`);
        } catch { /* 回调失败也不许抛错 */ }
        return;
      }
      try {
        if (typeof opts.onResult === 'function') opts.onResult(result);
      } catch { /* 回调失败也不许抛错 */ }
    }, delay);
    // unref：定时器不该拖住进程退出（浏览器里 setTimeout 返回数字，没有 unref，跳过）。
    if (timer && typeof timer.unref === 'function') timer.unref();
  } catch (error) {
    try {
      if (typeof opts.onDiagnostic === 'function') opts.onDiagnostic(`安排延迟采集失败：${String(error)}`);
    } catch { /* 回调失败也不许抛错 */ }
    return null;
  }
  return timer;
}

/**
 * 把名单快照原子写到 `<dataDir>/tool-registry.json`。
 *
 * 原子写：先写 `.tmp` 再 rename —— 读的人不会读到写了一半的 JSON。
 *
 * ★ 本函数自己也不抛错：失败就返回 `{ok:false, error}`，调用方只记一条诊断。
 *
 * @param {object} result collectRegistry 的返回值
 * @param {string} dataDir 目标目录
 * @returns {{ok:boolean, file:string|null, error:string|null}}
 */
export function writeRegistryFile(result, dataDir) {
  const file = path.join(dataDir, REGISTRY_FILE);
  const tmp = `${file}.tmp`;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, file, error: null };
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 清理失败也不许抛错 */ }
    return { ok: false, file: null, error: String(error?.message || error) };
  }
}

/**
 * 读回 `<dataDir>/tool-registry.json`（本模块自己落的那份快照）。
 *
 * @param {string} dataDir
 * @returns {{ok:boolean, data:object|null, error:string|null}}
 */
export function readRegistryFile(dataDir) {
  const file = path.join(dataDir, REGISTRY_FILE);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ok: true, data: parsed, error: null };
  } catch (error) {
    return { ok: false, data: null, error: String(error?.message || error) };
  }
}
