#!/usr/bin/env node
/**
 * 生成设置页的浏览器半侧与 HTML 预览。
 *
 * 为什么要有这个脚本（而不是手写两份）：
 *   宿主的浏览器半侧是**classic script**（window.__ModuleLoader__.load({ id, factory })），
 *   不能用 ESM import，所以它没法直接 import lib/packages.js。
 *   如果手写一份，就会出现「两份插件包映射」——迟早漂移。
 *   所以这里把 lib/packages.js + lib/settings-page.js **转换成** classic script 再拼起来：
 *   源码只有一份，产物是它的投影。映射、默认名单、文案永远同源。
 *
 * 产物：
 *   lib/client.js            —— 浏览器半侧（package.json 的 exports["./client"] 指向它）
 *   docs/settings-preview.html —— 可直接双击打开的预览（同一份视图模型渲染）
 *
 * 产物里烘了两份包判定表数据：
 *   __DT_VERDICTS__      —— 判定表本身（包名 → owner / absent / unknown）
 *   __DT_VERDICTS_META__ —— 它的指纹 + 条数。
 *                            没有它，产物里的判定表一旦过期就没人会发现；
 *                            scripts/verify-artifact-freshness.mjs 靠它比对磁盘与产物。
 *                            ★ **只烘指纹，不烘扫描时刻**：扫描时刻是**易变数据**（宿主每次
 *                              重扫判定表都会刷新它），烘进产物会让产物在**每次重启后**
 *                              都判「过期」—— 假红，而且永远红。指纹才是「内容变没变」的判据。
 *
 * 产物里还烘了**设置页词条**（2026-12-09，t2）：
 *   ZH_DICTIONARY / EN_DICTIONARY —— locale/zh.json 与 locale/en.json 的内容。
 *                           文案的**真身是那两个 JSON**（代码里不再有中英两套常量）；
 *                           浏览器半侧拿不到文件系统 ⇒ 构建时把同一份 JSON 烘成常量，
 *                           settings-page.js 里被剥掉的两行 JSON import 正好由它们补上。
 *                           ★ 读不到 / 两边键不一致 ⇒ 构建**直接失败**（页面裸键名比构建失败更糟）。
 *
 * 产物里还烘了**运行时归属的容器**（__DT_OWNERSHIP__）：
 *   __DT_OWNERSHIP__ —— 运行时归属（工具 → 包名）的容器。
 *                       ★ **只烘稳定的那部分**（判定表），运行时字段一律留空：
 *                         它们由页面挂载后现问宿主覆盖
 *                         （loadLiveRows → fetchLiveOwnership → applyLiveOwnership
 *                           → setRuntimeOwnership），烘进去只有坏处：
 *                         ① 产物每次重启都变 ⇒ --check 每次都假红（内容其实没错）；
 *                         ② 装到别的机器上，页面显示的还是构建那台机器的名单。
 *
 * 用法：
 *   node scripts/build-settings-client.mjs           生成
 *   node scripts/build-settings-client.mjs --check   只校验产物是否最新（不一致退出 1）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';


const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const LIB = path.join(ROOT, 'lib');
const DOCS = path.join(ROOT, 'docs');
const SCRIPTS = path.join(ROOT, 'scripts');

const OUT_CLIENT = path.join(LIB, 'client.js');
const OUT_PREVIEW = path.join(DOCS, 'settings-preview.html');

const usagePath = path.join(SCRIPTS, 'usage-raw.json');

/**
 * ★ 运行时扫描的包判定表（包名 → 'owner' | 'absent' | 'unknown'）的缓存文件。
 *
 * 设置页靠它判「这个包装在这台机器上吗」——
 *   **宿主清单里没有 ≠ 包不存在**（dsh-ops 装着、跑着，只是它的入口有 40 多条
 *   exports，扫描器读不动 ⇒ verdict = 'unknown'）。以前设置页只看宿主清单，
 *   于是 ops_bash 这类工具被误判成「归属异常：ops_bash → dsh-ops」。
 *
 * 读的是宿主启动时算好的那份（<DSH_HOME>/storages/dsh-tool-visibility/tool-ownership.json）；
 * 读不到就退回「只看宿主清单」的老口径 —— 页面照常渲染，不白屏。
 */
/**
 * 读宿主算好的那份运行时归属（<DSH_HOME>/storages/dsh-tool-visibility/tool-ownership.json）。
 * 读不到 ⇒ 空结果（浏览器半侧退回「没有归属」，**不猜**）。
 */
function readOwnershipPayload(verdictsOverride = null) {
  const empty = { degraded: true, tools: {}, hostPackageTools: {}, hostToolNames: [], verdicts: {} };
  // ★ t36：`--check` 时用产物里烘好的判定表，**不读**宿主实时文件 ——
  //   否则 __DT_OWNERSHIP__.verdicts 还会跟着宿主重扫变（这是第二处活数据通道，实测踩到）。
  if (verdictsOverride) {
    return { degraded: false, tools: {}, hostPackageTools: {}, hostToolNames: [], verdicts: verdictsOverride };
  }
  try {
    if (!fs.existsSync(ownershipPath)) return empty;
    const parsed = JSON.parse(readText(ownershipPath));
    return {
      degraded: parsed?.degraded === true,
      tools: parsed?.tools && typeof parsed.tools === 'object' ? parsed.tools : {},
      hostPackageTools: parsed?.hostPackageTools && typeof parsed.hostPackageTools === 'object' ? parsed.hostPackageTools : {},
      hostToolNames: Array.isArray(parsed?.hostToolNames) ? parsed.hostToolNames : [],
      verdicts: parsed?.verdicts && typeof parsed.verdicts === 'object' ? parsed.verdicts : {},
    };
  } catch {
    return empty;
  }
}

const ownershipPath = path.join(
  process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh'),
  'storages', 'dsh-tool-visibility', 'tool-ownership.json');

/**
 * 把一个 ES module 源码转成可以直接当 classic script 用的源码：
 *   - 去掉 import 语句（**含跨多行的** `import {\n a,\n b\n } from '...'`；数据由本脚本内联提供）
 *   - 去掉 export 关键字（函数与常量留在同一个作用域里）
 * 只支持本仓这几个文件用到的写法：import（单行或多行）+ `export const/function/let/class`。
 */
function toClassicScript(source, file) {
  const lines = source.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*import\s/.test(line)) {
      // 多行 import：从 import 那一行一直吃到含 from '...' 的那一行。
      // ★ 2026-12-09（t2）：也要认「带 import attributes」的写法
      //   （`import X from '../locale/zh.json' with { type: 'json' };`）——
      //   不认它就会以为这一行没写完，把后面的源码一起吃进去。
      const isImportEnd = (text) => /\bfrom\s+['"][^'"]+['"](?:\s+with\s*\{[^}]*\})?;?\s*$/.test(text);
      let end = i;
      if (!isImportEnd(line)) {
        while (end + 1 < lines.length && !isImportEnd(lines[end + 1])) {
          end += 1;
        }
        if (end + 1 < lines.length) end += 1;
        else throw new Error(`${file}: 第 ${i + 1} 行的 import 没有收尾`);
      }
      i = end;
      continue;
    }
    if (/^\s*export\s*\{/.test(line)) {
      throw new Error(`${file}: 不支持 export { ... } 形式，请改成 export const / export function`);
    }
    out.push(line.replace(/^(\s*)export\s+(async\s+function|const|function|let|var|class)\b/, '$1$2'));
  }
  return out.join('\n');
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function jsonLiteral(value) {
  return JSON.stringify(value);
}

/**
 * 读设置页的**词条文件**（locale/zh.json + locale/en.json）。
 *
 * ★★ 2026-12-09（t2，用户拍板）：文案的真身是那两个 JSON 文件（与 dsh-autorestart 一致），
 *   代码里不再有中英两套常量。浏览器半侧拿不到文件系统 ⇒ 构建时把**同一份 JSON**
 *   烘成常量（与 __DT_VERDICTS__ 同一个套路），页面 script 里那两行
 *   `import … from '../locale/*.json'` 被剥掉后正好由这里补上同名常量。
 *
 * ★ 读不到就**直接报错退出**（不是静默烘空表）：文案没了页面会变成裸键名，
 *   那比构建失败严重得多 —— 构建失败至少有人当场发现。
 *
 * @returns {{zh: Record<string,string>, en: Record<string,string>}} 两个语言包
 */
function loadLocaleDictionaries() {
  const read = (name) => {
    const file = path.join(ROOT, 'locale', name);
    try {
      return JSON.parse(readText(file));
    } catch (error) {
      throw new Error(`[build-settings-client] 读不到词条文件 ${file}：${error.message}`);
    }
  };
  const zh = read('zh.json');
  const en = read('en.json');
  // ★ 键必须完全一一对应（少一个键 ⇒ 另一边退回中文兜底；多一个键 ⇒ 永远用不上）。
  const zhKeys = Object.keys(zh).sort().join('\n');
  const enKeys = Object.keys(en).sort().join('\n');
  if (zhKeys !== enKeys) {
    throw new Error('[build-settings-client] locale/zh.json 与 locale/en.json 的键不一致 —— 先补齐再来构建');
  }
  console.log(`[build-settings-client] 已带上词条：${Object.keys(zh).length} 个键 × 2 种语言（locale/*.json）`);
  return { zh, en };
}

/**
 * 从产物源码里取出某个 `const NAME = <JSON>;` 的值。
 *
 * ★ 为什么不能只写一条正则：JSON 字符串里可能出现 `;`、`{`、`}`。
 *   所以这里定位到标记之后的**第一个 `{`**，再做括号配对（跳过字符串），最后 JSON.parse。
 *
 * @param {string} source 产物源码
 * @param {string} name 常量名（如 '__DT_VERDICTS__'）
 * @returns {any|null} 解析不出来 ⇒ null（调用方按「产物里没有」处理）
 */
function extractBakedJson(source, name) {
  const marker = 'const ' + name + ' = ';
  const at = source.indexOf(marker);
  if (at < 0) return null;
  // ★ 2026-12-15：没有归属表时产物里烘的是字面量 null（`const __DT_VERDICTS__ = null;`）。
  //   不认它、直接找后面的 '{' 会抓到别的常量（实测抓到 2 个包），--check 据此重建出
  //   与普通构建不同的内容 ⇒ CI 上（无宿主数据）刚 build 完就判「产物过期」。
  if (source.slice(at + marker.length).trimStart().startsWith('null')) return null;
  const start = source.indexOf('{', at + marker.length);
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '"') {                       // 跳过字符串（JSON 只有双引号）
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '"') break;
        i += 1;
      }
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(source.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

/**
 * `--check` 时把「判定表」这个**唯一会随宿主实时状态变的输入**钉住：
 * 从**已入库的产物**里读回它当初烘的 verdicts 与 meta。
 *
 * ★ 为什么必须这么做（2026-12-13 t36，CI 随机红）：
 *   判定表来自宿主实时写的 `<DSH_HOME>/storages/dsh-tool-visibility/tool-ownership.json`。
 *   宿主每重扫一次（装了/卸了插件、宿主升级带进新官方包…），那份文件的 verdicts 与
 *   fingerprint 就会变（实测 168 → 173 个包）⇒ `--check` 重跑构建会得到不同的输出
 *   ⇒ 报「产物过期」——而**代码与词条一个字都没改**。在 CI 里这就是随机炸弹，
 *   下一次发版红，别人会误判成产物问题。
 *
 *   ⇒ `--check` 只回答一个问题：**编译输入（源码 / 词条 / 构建逻辑）变了吗**？
 *     所以它把「随时会变的那个输入」换回产物里那份，再比字节。
 *     判定表本身是否比磁盘新，是**运行期数据新鲜度**问题，不参与这里的判定
 *     （页面在运行时本来就会拿实时归属覆盖首帧）。
 *
 * @returns {{verdicts: object|null, fingerprint: string|null, source: string}|null}
 *   产物不存在 / 没烘过 ⇒ null（调用方退回读实时文件，与以前一致）
 */
function readBakedOwnershipFromArtifact() {
  try {
    if (!fs.existsSync(OUT_CLIENT)) return null;
    const source = readText(OUT_CLIENT);
    const verdicts = extractBakedJson(source, '__DT_VERDICTS__');
    const meta = extractBakedJson(source, '__DT_VERDICTS_META__');
    if (verdicts === null && meta === null) return null;
    return {
      verdicts: verdicts && typeof verdicts === 'object' ? verdicts : null,
      fingerprint: meta && typeof meta.fingerprint === 'string' ? meta.fingerprint : null,
      source: path.relative(ROOT, OUT_CLIENT).split(path.sep).join('/'),
    };
  } catch {
    return null;
  }
}

async function main() {
  const checkOnly = process.argv.includes('--check');
  const { DEFAULTS } = await import(pathToFileURL(path.join(LIB, 'policy.js')).href);
  const { officialBundleSourceNote } = await import(pathToFileURL(path.join(LIB, 'official-bundles.js')).href);
  // ★ 官方包判定按**作者标识**（包名以 @deepseek-ai/ 开头）——
  //   不维护名单：宿主升级带进新的官方包时自动就认（见 lib/official-bundles.js）。
  console.log(`[build-settings-client] ${officialBundleSourceNote()}`);
  const { PAGE_CSS, buildRows, buildViewModel, renderToHtml, selectionFromConfig } =
    await import(pathToFileURL(path.join(LIB, 'settings-page.js')).href);
  // ★ 运行时归属（宿主实时工具表 + 包归属表）：**装进模块级槽位**，
  //   否则构建进程里的 buildRows 拿不到它 —— 页面的名单就会退回老口径
  //   （历史调用记录），预览页的初始 HTML 与浏览器里那一版对不上。
  //   ★ 与 lib/settings-page.js 里 import './packages.js' 指向**同一个模块实例**
  //   （ESM 按解析后的文件 URL 缓存）⇒ 槽位是共享的。
  const { setRuntimeOwnership } = await import(pathToFileURL(path.join(LIB, 'packages.js')).href);

  // ★★ 2026-12-10（t14，用户拍板）：**统计只有一个数据源 = 按天表**（宿主每天过 0 点扫出来的
  //   stats-daily 表，运行期由页面现问宿主）。
  //   ⇒ 构建期**不再把 usage-raw.json 烘进浏览器产物**（__DT_SNAPSHOT__ 整个删掉）：
  //     统计与工具列表的调用次数都从按天表来；烘一份「构建那台机器、构建那一刻」的旧数据进产物，
  //     就是把数据路径留成两条（用户原话：残留永远清不干净）。
  //   ★ 它还剩**唯一一个用途**：docs/settings-preview.html 的**示例数据** ——
  //     预览页是一份静态演示（不是运行时页面），不给数据就是一张空表，看不出排版。
  //     所以这里只给预览用（demoUsage），**不**再进 lib/client.js。
  let demoUsage = null;
  if (fs.existsSync(usagePath)) {
    try {
      demoUsage = JSON.parse(readText(usagePath));
    } catch (error) {
      console.warn(`[build-settings-client] usage-raw.json 读不了，预览页按「没有示例数据」处理：${error.message}`);
      demoUsage = null;
    }
  } else {
    console.warn('[build-settings-client] 找不到 scripts/usage-raw.json，预览页按「没有示例数据」处理');
  }

  // ★ 包判定表（verdicts）：包名 → owner / absent / unknown。
  //   设置页靠它判「这个包装在这台机器上吗」——
  //   **宿主清单里没有 ≠ 包不存在**（dsh-ops 装着、跑着，只是它的入口有 40 多条
  //   exports，扫描器读不动 ⇒ verdict = 'unknown'）。以前设置页只看宿主清单，
  //   于是 ops_bash 这类工具被误判成「归属异常：ops_bash → dsh-ops」。
  let verdicts = null;
  // ★ 指纹：**烘进产物**。
  //   只烘判定表不带指纹 ⇒ 产物一旦过期就**没有任何东西能发现它**，
  //   页面会安静地用错数据。烘进去之后，
  //   scripts/verify-artifact-freshness.mjs 才有得比。
  //   老文件没有这个字段 ⇒ 写 null（**不报错**），
  //   自检那边会把它当成「没法核对」而不是「过期」。
  //   ★ 扫描时刻（scannedAt）**只打印、不烘进产物**：它是易变数据
  //     （宿主每次重扫判定表都会刷新），烘进去会让产物在每次重启后都判「过期」。
  let ownershipFingerprint = null;
  // ★★ 2026-12-13（t36）：`--check` 时**不读**宿主实时扫描结果，改用产物里已经烘好的那份。
  //   不这样做的后果（真实踩到）：宿主重扫一次判定表（168 → 173 个包）⇒ `--check` 判「产物过期」，
  //   而代码与词条一个字都没改 ⇒ CI 里随机红，下一次发版会被误判成产物问题。
  //   ⇒ `--check` 只回答「编译输入变了吗」，判定表的新鲜度归运行期（页面会用实时归属覆盖首帧）。
  const bakedForCheck = checkOnly ? readBakedOwnershipFromArtifact() : null;
  if (bakedForCheck) {
    verdicts = bakedForCheck.verdicts;
    ownershipFingerprint = bakedForCheck.fingerprint;
    console.log(`[build-settings-client] --check：判定表输入取自已入库的产物（${bakedForCheck.source}），不读宿主实时扫描结果`);
    console.log(`[build-settings-client]   取回的判定表：${verdicts ? Object.keys(verdicts).length + ' 个包' : '（产物里没有 verdicts）'}；指纹：${ownershipFingerprint ?? '（产物里没有 fingerprint）'}`);
  } else if (fs.existsSync(ownershipPath)) {
    try {
      const parsed = JSON.parse(readText(ownershipPath));
      verdicts = parsed && typeof parsed.verdicts === 'object' ? parsed.verdicts : null;
      ownershipFingerprint = typeof parsed?.fingerprint === 'string' && parsed.fingerprint.trim() ? parsed.fingerprint : null;
      // ★ 扫描时刻只用来打日志（构建日志里有参考价值），**不烘进产物**。
      const ownershipScannedAt = typeof parsed?.scannedAt === 'string' && parsed.scannedAt.trim() ? parsed.scannedAt : null;
      console.log(`[build-settings-client] 已带上包判定表：${verdicts ? Object.keys(verdicts).length + ' 个包' : '（文件里没有 verdicts）'}`);
      console.log(`[build-settings-client] 判定表指纹：${ownershipFingerprint ?? '（文件里没有 fingerprint）'}`);
      console.log(`[build-settings-client] 判定表扫描时刻（只打印，不烘进产物）：${ownershipScannedAt ?? '（文件里没有 scannedAt）'}`);
    } catch (error) {
      console.warn(`[build-settings-client] tool-ownership.json 读不了，设置页退回「只看宿主清单」口径：${error.message}`);
      verdicts = null;
    }
  } else {
    console.warn('[build-settings-client] 找不到 tool-ownership.json，设置页退回「只看宿主清单」口径');
  }

  /**
   * 烘进产物的判定表元信息：指纹 + 条数。
   * scripts/verify-artifact-freshness.mjs 靠它比对磁盘与产物，判断产物是否过期。
   *
   * ★ **为什么只有指纹和条数、没有扫描时刻**：
   *   扫描时刻是**易变数据** —— 宿主每次重扫判定表都会把它刷新成新的时刻，
   *   而判定表内容可能一个字都没变。把它烘进产物，产物就变成「只由时刻决定」：
   *   宿主每重启一次、自检就报一次「产物过期」，而内容其实是对的（假红）。
   *   指纹才是「内容变没变」的判据 —— 内容不变，指纹就不变，产物也就不会假过期。
   */
  /**
   * ★ 烘进产物的运行时归属（__DT_OWNERSHIP__）：**只烘稳定的那部分**。
   *
   * 为什么运行时字段一律留空：
   *   产物里的 __DT_OWNERSHIP__ **只是首帧初始值**，页面挂载后必被实时数据覆盖 ——
   *     loadLiveRows() → fetchLiveOwnership() → applyLiveOwnership() → setRuntimeOwnership()
   *   （见 lib/settings-page.js 的同名函数；产物里那份是它的 classic script 投影）。
   *   所以下面这几个字段（tools / hostPackageTools / hostToolNames / degraded）
   *   烘进产物只有坏处，没有好处：
   *     ① 它们是**易变数据** —— hostToolNames 是「宿主此刻可见的工具名」，
   *        宿主每重启一次就可能变几个（装/卸插件、开关插件都会变）⇒
   *        烘进去 ⇒ 产物每次重启都变 ⇒ scripts/build-settings-client.mjs --check
   *        每次都报「产物过期」⇒ **每次重启假红**，而内容其实一个字都没错；
   *     ② 它们是**构建那台机器的数据** —— 同一份产物装到托管实例上，
   *        页面显示的还是另一台机器的名单（这正是当初加「页面现问宿主」要修的毛病）。
   *   ⇒ 运行时字段留空，由页面挂载后现问宿主；拿不到就降级（**不白屏、不报错**）。
   *
   * 稳定的那部分只有 verdicts（包判定表）：它由**内容**决定（包名 → owner/absent/unknown），
   *   内容不变指纹就不变（见上面 __DT_VERDICTS_META__ 的说明）。
   */
  const live = readOwnershipPayload(bakedForCheck && bakedForCheck.verdicts ? bakedForCheck.verdicts : null);
  const ownershipPayload = {
    degraded: false,         // 不烘运行时降级态（那也是运行时的）
    tools: {},               // 运行时数据 —— 由 loadLiveRows() 填
    hostPackageTools: {},    // 同上
    hostToolNames: [],       // 同上（这个正是每次重启都变的那一个）
    verdicts: live.verdicts, // 稳定：包判定表，由内容决定
  };
  const verdictsMeta = {
    fingerprint: ownershipFingerprint,
    count: verdicts ? Object.keys(verdicts).length : 0,
  };

  // ★ 包描述（包名 → package.json 的 description）：**降级取中文名**的原料。
  //   浏览器半侧拿不到文件系统 ⇒ 跟 __DT_VERDICTS__ 一样在构建时烘进去。
  // ★ 2026-12-09（t2）：词条的真身是 locale/*.json —— 烘进产物，页面按宿主语言取。
  const locale = loadLocaleDictionaries();

  // ★ 把归属表装进模块级槽位（构建进程里的 buildRows 也要看得见它）。
  //   放在这里是因为 ownershipPayload 在上面才算出来。
  //   ★ 装进去的是**稳定那份**（判定表 + 空的运行时字段）——
  //   这里若装实时那份，预览页的初始 HTML 会跟着宿主运行时数据变，
  //   docs/settings-preview.html 就每次重启都变 ⇒ --check 每次都假红。
  setRuntimeOwnership(ownershipPayload);

  // 顺序很重要：official-bundles.js 必须排在 packages.js / settings-page.js **前面** ——
  // 这两个文件的 import 语句会被剥掉，靠的是同一个作用域里的同名变量。
  const officialBundlesSrc = toClassicScript(readText(path.join(LIB, 'official-bundles.js')), 'lib/official-bundles.js');
  const packagesSrc = toClassicScript(readText(path.join(LIB, 'packages.js')), 'lib/packages.js');
  const pageSrc = toClassicScript(readText(path.join(LIB, 'settings-page.js')), 'lib/settings-page.js');

  const banner = [
    '/* eslint-disable */',
    '/*',
    ' * 自动生成，**不要手改**。',
    ' * 源：lib/packages.js + lib/settings-page.js（预览页示例数据：scripts/usage-raw.json）',
    ' * 重新生成：node scripts/build-settings-client.mjs',
    ' */',
  ].join('\n');

  /* ── 浏览器半侧 ────────────────────────────────────────────── */
  const client = [
    banner,
    '(function () {',
    "'use strict';",
    `const __DT_DEFAULTS__ = ${jsonLiteral(DEFAULTS)};`,
    `const __DT_VERDICTS__ = ${jsonLiteral(verdicts)};`,
    `const __DT_VERDICTS_META__ = ${jsonLiteral(verdictsMeta)};`,
    `const __DT_OWNERSHIP__ = ${jsonLiteral(ownershipPayload)};`,
    'const DEFAULTS = __DT_DEFAULTS__;',
    '/* ---- 设置页词条（真身 locale/*.json，构建时烘进来）---- */',
    `const ZH_DICTIONARY = ${jsonLiteral(locale.zh)};`,
    `const EN_DICTIONARY = ${jsonLiteral(locale.en)};`,
    '',
    '/* ---- lib/official-bundles.js（classic script 形态）---- */',
    officialBundlesSrc,
    '',
    '/* ---- lib/packages.js（classic script 形态）---- */',
    packagesSrc,
    '',
    'setRuntimeOwnership(__DT_OWNERSHIP__);',
    '',
    '/* ---- lib/settings-page.js（classic script 形态）---- */',
    pageSrc,
    '',
    '/* ---- 宿主装载：window.__ModuleLoader__.load({ id, factory }) ---- */',
    'window.__ModuleLoader__.load(createClientModule({ verdicts: __DT_VERDICTS__ }));',
    '})();',
    '',
  ].join('\n');

  /* ── HTML 预览 ────────────────────────────────────────────── */
  // ★ 预览页的**示例数据**（只影响 docs/settings-preview.html 这份静态演示，不进浏览器产物）。
  const rows = buildRows(demoUsage, undefined, verdicts);
  const selection = selectionFromConfig({});
  const initialHtml = renderToHtml(buildViewModel({
    rows,
    selection,
    query: '',
    copy: undefined,
    status: '',
    statsDays: 5,
    statsExpanded: false,
    statsResult: null,
    statsAttempted: false,
    activeTab: 'tools',
  }));

  const previewScript = [
    banner,
    '(function () {',
    "'use strict';",
    // ★ DEFAULTS 必须**在这里也定义一遍**（2026-12-04 修）：
    //   下面有一行 'const DEFAULTS = __DT_DEFAULTS__;'，而 __DT_DEFAULTS__
    //   只在客户端产物里定义过 —— 预览页没有 ⇒ 脚本在第一行就抛
    //   ReferenceError ⇒ **整个预览页的交互全死**（搜索、统计、勾选框，一个都不动）。
    //   症状看着像「勾选框点不动」，真因是脚本压根没跑起来。
    `const __DT_DEFAULTS__ = ${jsonLiteral(DEFAULTS)};`,
    // ★ 2026-12-10（t14）：预览页的**示例数据**（只是演示排版；真实页面从按天表取数）。
    `const __DT_DEMO_USAGE__ = ${jsonLiteral(demoUsage)};`,
    `const __DT_VERDICTS__ = ${jsonLiteral(verdicts)};`,
    `const __DT_VERDICTS_META__ = ${jsonLiteral(verdictsMeta)};`,
    `const __DT_OWNERSHIP__ = ${jsonLiteral(ownershipPayload)};`,
    'const DEFAULTS = __DT_DEFAULTS__;',
    '/* ---- 设置页词条（真身 locale/*.json，构建时烘进来）---- */',
    `const ZH_DICTIONARY = ${jsonLiteral(locale.zh)};`,
    `const EN_DICTIONARY = ${jsonLiteral(locale.en)};`,
    '',
    officialBundlesSrc,
    '',
    packagesSrc,
    '',
    'setRuntimeOwnership(__DT_OWNERSHIP__);',
    '',
    pageSrc,
    '',
    '/* ---- 预览交互：与 React 版共用同一套视图模型 ---- */',
    'const __rows = buildRows(__DT_DEMO_USAGE__, undefined, __DT_VERDICTS__);',
    'let __selection = selectionFromConfig({});',
    'let __query = \'\';',
    'let __status = \'\';',
    'let __statsDays = 5;',
    // ★ 2026-12-08（task-39/t30）：**__statsExpanded 这个状态整个没了** ——
    //   统计页永远展开（产品页那边 t1 已经把 statsExpanded / 展开动作删干净了）
    //   ⇒ 预览壳不许再留一个没人读的变量（留着就是「预览跟产品页不一样」的暗坑）。
    'let __statsResult = null;',
    'let __statsAttempted = false;',
    // ★ 2026-12-05（task-40）：标签页 / 一键勾选 / 自动展开 / 统计表铺开
    'let __activeTab = \'tools\';',
    'let __quickPick = 0;',
    'let __quickPickNote = \'\';',
    'let __expandedGroupIds = [];',
    'let __statsAllOpen = false;',
    // ★ 2026-12-08（t41）：**口径说明的 ⓘ 弹层**（与真实设置页同一套行为）。
    //   ★ 真实页（React 版）点 ⓘ 能弹卡片，预览页以前不行 ⇒ 两处行为不一致
    //     （这正是本插件一直在反对的事）⇒ 这里补齐：同一份视图模型 + 同样的三种关闭。
    'let __summaryScopeOpen = false;',
    'let __summaryScopePos = { left: 0, top: 0 };',
    'const __app = document.getElementById(\'app\');',
    // ★ 卡片挂上之后**量一次真实尺寸**：下面放不下就向上翻、右边放不下就向内挪，
    //   最后夹进窗口里（与真实设置页那段 effect 同一套口径）。
    'function __scopeFixPosition() {',
    '  if (!__summaryScopeOpen) return;',
    "  const card = document.getElementById('dt-summary-scope-pop');",
    "  const trigger = document.getElementById('dt-summary-scope-info');",
    '  if (!card || !trigger) return;',
    '  const box = card.getBoundingClientRect();',
    '  const anchor = trigger.getBoundingClientRect();',
    '  const gap = 8;',
    '  const vw = window.innerWidth || 0;',
    '  const vh = window.innerHeight || 0;',
    '  let top = box.top;',
    '  if (vh && box.bottom > vh - gap) top = anchor.top - box.height - gap;',
    '  let left = box.left;',
    '  if (vw && box.right > vw - gap) left = vw - box.width - gap;',
    '  if (left < gap) left = gap;',
    '  if (top < gap) top = gap;',
    '  if (Math.round(left) === Math.round(box.left) && Math.round(top) === Math.round(box.top)) return;',
    '  __summaryScopePos = { left, top };',
    "  card.style.left = left + 'px';",
    "  card.style.top = top + 'px';",
    '}',
    'function __render() {',
    '  const vm = buildViewModel({',
    '    rows: __rows, selection: __selection, query: __query, status: __status,',
    '    statsDays: __statsDays,',
    '    statsResult: __statsResult, statsAttempted: __statsAttempted,',
    '    activeTab: __activeTab, quickPick: __quickPick, quickPickNote: __quickPickNote,',
    '    expandedGroupIds: __expandedGroupIds, statsAllOpen: __statsAllOpen,',
    // ★ t41：口径说明弹层的状态（开没开 + fixed 坐标）—— 与真实设置页**同一份视图模型**。
    '    summaryScopeOpen: __summaryScopeOpen, summaryScopePos: __summaryScopePos,',
    '  });',
    '  const active = document.activeElement;',
    "  const keepSearch = !!active && active.id === 'dt-resident-search';",
    '  const caret = keepSearch ? active.selectionStart : 0;',
    // ★ 2026-12-05（task-40）：重画之后**焦点不许丢、滚动不许跳、手动展开的组不许收起来**。
    "  const focusKind = active && active.getAttribute ? active.getAttribute('data-kind') : null;",
    "  const focusId = active && active.getAttribute ? active.getAttribute('data-id') : null;",
    "  const listBefore = document.getElementById('dt-resident-list');",
    '  const listTop = listBefore ? listBefore.scrollTop : 0;',
    '  const openGroupIds = [];',
    "  __app.querySelectorAll('details.group-details[open]').forEach((d) => {",
    '    const box = d.parentElement ? d.parentElement.querySelector(\'input[data-kind="group"]\') : null;',
    "    if (box) openGroupIds.push(box.getAttribute('data-id'));",
    '  });',
    '  __app.innerHTML = renderToHtml(vm);',
    // ★ t41：卡片画上之后量一次尺寸（向上翻 / 向内挪 / 夹进视口）。
    '  __scopeFixPosition();',
    // ★★ 半选态（2026-12-05 task-43）：indeterminate **不是 HTML 属性** ——
    //   renderToHtml 只能把它记成 data-indeterminate="true"，
    //   真正的 DOM 属性必须在这里（元素已经挂到页面上）设上去。
    //   ⚠ 两个方向都设（true / false）：只设 true 的话，从「半选」变成「全选」
    //     之后那个 true 会留在节点上（框里还是一道横线）。
    '  __app.querySelectorAll(\'input[data-kind="group"]\').forEach((box) => {',
    "    box.indeterminate = box.getAttribute('data-indeterminate') === 'true';",
    '  });',
    "  __app.querySelectorAll('details.group-details').forEach((d) => {",
    '    const box = d.parentElement ? d.parentElement.querySelector(\'input[data-kind="group"]\') : null;',
    "    if (box && openGroupIds.indexOf(box.getAttribute('data-id')) >= 0) d.open = true;",
    '  });',
    "  const listAfter = document.getElementById('dt-resident-list');",
    '  if (listAfter && listTop) listAfter.scrollTop = listTop;',
    '  if (keepSearch) {',
    "    const box = document.getElementById('dt-resident-search');",
    '    if (box) { box.focus(); try { box.setSelectionRange(caret, caret); } catch (e) {} }',
    '  } else if (focusKind && focusId) {',
    "    const boxes = __app.querySelectorAll('input[data-kind][data-id]');",
    '    for (const box of boxes) {',
    "      if (box.getAttribute('data-kind') === focusKind && box.getAttribute('data-id') === focusId) { box.focus(); break; }",
    '    }',
    '  }',
    '}',
    'function __actionOf(target) {',
    '  const node = target && target.closest ? target.closest(\'[data-action]\') : null;',
    "  return node ? node.getAttribute('data-action') : null;",
    '}',
    "__app.addEventListener('input', (event) => {",
    "  if (__actionOf(event.target) === 'search') { __query = event.target.value; __render(); }",
    '});',
    "__app.addEventListener('change', (event) => {",
    '  const action = __actionOf(event.target);',
    "  if (action === 'stats-days') { __statsDays = Number(event.target.value) || 5; __render(); return; }",
    // ★ 一键勾选前 N 名（**绝不自动保存** —— 只改勾选状态，不写配置）
    "  if (action === 'quick-pick') {",
    '    const want = Number(event.target.value) || 0;',
    '    if (!want) return;',
    '    const names = rankedToolNames(__rows, __statsResult, want);',
    '    if (!names.length) { __quickPickNote = PAGE_COPY.quickPickNoData; __render(); return; }',
    '    __selection = applyQuickPick(__selection, __rows, names);',
    '    __quickPick = want;',
    // ★★ 2026-12-05（task-43）：**不再自动展开相关分组** ——
    //   产品负责人：「都不用默认展开，都是默认折叠」。
    //   （以前这里 __expandedGroupIds = groupIdsForTools(__rows, names);）
    "    __quickPickNote = PAGE_COPY.quickPickDone.replace('{n}', String(want)).replace('{count}', String(names.length));",
    '    __status = __quickPickNote;',
    '    __render();',
    '    return;',
    '  }',
    "  if (action === 'toggle') {",
    '    const box = event.target;',
    "    const id = box.getAttribute('data-id');",
    "    const kind = box.getAttribute('data-kind');",
    '    // ★ 行有四种：package / tool / group（组行）/ group-tool（组里那一行）。',
    '    //   以前这里只认 package / tool ⇒ **组勾选框点了没反应**（找不到行就 return）。',
    '    //   口径与真实设置页（registerSettingsSection 的 handlers.toggle）保持一致。',
    "    const row = kind === 'group'",
    "      ? (__rows.groups || []).find((g) => g.id === id)",
    "      : kind === 'group-tool'",
    "        ? { kind: 'group-tool', id }",
    '        : (kind === \'package\' ? __rows.packages : __rows.tools).find((r) => r.id === id);',
    '    if (!row) return;',
    '    __selection = toggleSelection(__selection, row, box.checked, __rows);',
    '    __render();',
    '  }',
    '});',
    "__app.addEventListener('click', (event) => {",
    '  const action = __actionOf(event.target);',
    // ★ 2026-12-08（task-39/t30）：**'stats-toggle' 分派器删掉** ——
    //   统计页永远展开 ⇒ 产物里 data-action="stats-toggle" 出现 0 次
    //   ⇒ 这个分派器是**死代码**（留着就等于预览页里还认一个已经不存在的动作）。
    // ★ 标签切换（方案 A）：点哪个下面显示哪一块，另一块整个收起。
    "  if (action === 'tab') {",
    '    const node = event.target && event.target.closest ? event.target.closest(\'[data-pane]\') : null;',
    "    const pane = node ? node.getAttribute('data-pane') : null;",
    "    if (pane !== 'stats' && pane !== 'tools') return;",
    '    __activeTab = pane;',
    '    __render();',
    '    return;',
    '  }',
    "  if (action === 'stats-expand-all') { __statsAllOpen = !__statsAllOpen; __render(); return; }",
    // ★ 2026-12-08（t41）：口径说明的 ⓘ —— 点一下弹卡片，再点一下收起（与真实设置页同一个动作名）。
    "  if (action === 'summary-scope-toggle') {",
    '    const trigger = event.target && event.target.closest ? event.target.closest(\'[data-action="summary-scope-toggle"]\') : null;',
    '    const rect = trigger && trigger.getBoundingClientRect ? trigger.getBoundingClientRect() : null;',
    '    if (!__summaryScopeOpen) {',
    '      const width = 320;',
    '      const left = rect ? rect.right - width : 16;',
    '      const top = rect ? rect.bottom + 8 : 16;',
    '      __summaryScopePos = { left: Math.max(8, left), top: Math.max(8, top) };',
    '    }',
    '    __summaryScopeOpen = !__summaryScopeOpen;',
    '    __render();',
    '    return;',
    '  }',
    "  if (action === 'stats-run') {",
    // ★ 2026-12-10（t14）：统计只认**按天表**；预览页没有宿主的按天表 ⇒ 老实地算不出结果
    //   （走「还没扫到数据」那条如实说明），不再拿示例快照顶上去冒充统计。
    '    __statsResult = computeStats(null, __statsDays);',
    '    __statsAttempted = true;',
    '    __render();',
    '    return;',
    '  }',
    "  if (action === 'save') { __status = '预览：勾选已切换（真实页面会写进宿主配置，下回合生效）'; __render(); return; }",
    // ★ 2026-12-08（task-39/t30）：**文案不许写死** ——
    //   产品页那边 t1 已经把 copy.reset / copy.resetDone 删了，
    //   预览壳却还写死「已恢复默认（未保存）」⇒ 同一个动作（点「全选」）
    //   在两个地方说不一样的话（产品页是「已全选（未保存）」）⇒ 最容易被当成 bug 报回来。
    //   ⇒ 统一用 PAGE_COPY.selectAllDone（与产品页**同一份文案**）。
    "  if (action === 'reset') { __selection = selectionFromConfig({}); __status = PAGE_COPY.selectAllDone; __render(); }",
    '});',
    // ★ 2026-12-08（t41）：口径说明弹层的另外两种关闭方式（与真实设置页一样）：
    //   ① **Esc** 收起；② **点卡片外面**收起（点图标不算 —— 那个由 toggle 动作处理）。
    //   ★ 监听挂在 document 上 ⇒ 点页面任何地方（包括卡片外面）都能收起。
    'document.addEventListener(\'keydown\', (event) => {',
    '  if (!__summaryScopeOpen) return;',
    "  if (event.key === 'Escape') { __summaryScopeOpen = false; __render(); }",
    '});',
    'document.addEventListener(\'click\', (event) => {',
    '  if (!__summaryScopeOpen) return;',
    '  const node = event.target;',
    '  if (!node || typeof node.closest !== \'function\') return;',
    '  if (node.closest(\'[data-action="summary-scope-toggle"]\')) return;',
    '  if (node.closest(\'[data-summary-scope-pop]\')) return;',
    '  __summaryScopeOpen = false;',
    '  __render();',
    '});',
    '__render();',
    '})();',
    '',
  ].join('\n');

  const bodyCss = 'body { margin: 0; padding: 0; background: oklch(0.985 0.002 260); }';

  // ★★ 2026-12-08（task-39/t30）：**产物里不许再出现这些已删符号的代码** ——
  //   统计页去折叠（stats-toggle / stats-collapse）、顶部说明删掉（dt-intro / note-box）、
  //   「工具调用次数统计」标题删掉、「恢复默认」按钮删掉之后，
  //   预览壳里就不该再有它们的**代码**了。
  //   ★ 上一次就是这么漏出去的（壳里还留着 'stats-toggle' 死分派器 + 写死的「已恢复默认（未保存）」）
  //     ⇒ 现在**构建时当场拦住**：发现了直接报错，不让带残留的产物生成出去。
  //   ★ 只查**代码行**：壳里的注释提到那些旧名字是**文档**（说明「为什么删了」），不算残留。
  const REMOVED_UI_SYMBOLS = [
    'stats-collapse', 'stats-toggle', 'dt-intro', 'note-box', '工具调用次数统计', '恢复默认',
  ];
  for (const symbol of REMOVED_UI_SYMBOLS) {
    const hit = previewScript.split('\n').find((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return false;
      return line.includes(symbol);
    });
    if (hit) {
      throw new Error(
        `预览壳里还有已删符号「${symbol}」的残留：${hit.trim()}`
        + ' —— 那是上一版的残留（死代码 / 写死的旧文案），先删掉再构建',
      );
    }
  }

  const preview = [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="UTF-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
    '<title>工具可见性 · 常驻选择（预览）</title>',
    '<style>',
    bodyCss,
    PAGE_CSS,
    '</style>',
    '</head>',
    '<body>',
    '<div id="app">',
    initialHtml,
    '</div>',
    '<script>',
    previewScript,
    '</script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');

  const outputs = [
    [OUT_CLIENT, client],
    [OUT_PREVIEW, preview],
  ];

  let drift = false;
  for (const [file, content] of outputs) {
    const current = fs.existsSync(file) ? readText(file) : null;
    if (current === content) {
      console.log(`[build-settings-client] 未变化：${path.relative(ROOT, file)}`);
      continue;
    }
    if (checkOnly) {
      drift = true;
      console.error(`[build-settings-client] 产物过期：${path.relative(ROOT, file)}`);
      continue;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
    console.log(`[build-settings-client] 已写入：${path.relative(ROOT, file)}（${content.length} 字符）`);
  }

  if (drift) {
    console.error('[build-settings-client] 跑一次不带 --check 的命令来更新产物');
    process.exit(1);
  }
}

main().catch((error) => {
  console.error('[build-settings-client] 失败：', error);
  process.exit(1);
});
