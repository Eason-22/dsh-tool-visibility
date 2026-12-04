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
 *   __DT_VERDICTS_META__ —— 它的指纹 + 扫描时刻 + 条数。
 *                            没有它，产物里的判定表一旦过期就没人会发现；
 *                            scripts/verify-artifact-freshness.mjs 靠它比对磁盘与产物。
 *
 * 产物里还烘了**包描述**（2026-12-01，task-55）：
 *   __DT_PKG_DESCRIPTIONS__ —— 包名 → package.json 的 description。
 *                            lib/packages.js 的中文名有三档：
 *                              ① PACKAGE_INFO 表里有 ⇒ 用表里的；
 *                              ② 表里没有，但 description 能算出中文名 ⇒ 用算出来的；
 *                              ③ 都拿不到 ⇒ 显示包名本身（并由 scripts/verify-package-names.mjs 报出来）。
 *                            ② 需要 description，而**浏览器半侧拿不到文件系统** ——
 *                            所以它只能跟 __DT_VERDICTS__ 一样在构建时烘进去。
 *
 * 用法：
 *   node scripts/build-settings-client.mjs           生成
 *   node scripts/build-settings-client.mjs --check   只校验产物是否最新（不一致退出 1）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { locateProfileDir, resolveInstalledPackages } from '../lib/tool-ownership.js';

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
 * 读的是宿主启动时算好的那份（<DSH_HOME>/storages/dsh-dynamic-tools/tool-ownership.json）；
 * 读不到就退回「只看宿主清单」的老口径 —— 页面照常渲染，不白屏。
 */
/**
 * 读宿主算好的那份运行时归属（<DSH_HOME>/storages/dsh-dynamic-tools/tool-ownership.json）。
 * 读不到 ⇒ 空结果（浏览器半侧退回「没有归属」，**不猜**）。
 */
function readOwnershipPayload() {
  const empty = { degraded: true, tools: {}, hostPackageTools: {}, hostToolNames: [], verdicts: {} };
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
  'storages', 'dsh-dynamic-tools', 'tool-ownership.json');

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
      let end = i;
      if (!/\bfrom\s+['"][^'"]+['"];?\s*$/.test(line)) {
        while (end + 1 < lines.length && !/\bfrom\s+['"][^'"]+['"];?\s*$/.test(lines[end + 1])) {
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
 * 读「已启用插件包的 description」（包名 → package.json 的 description）。
 *
 * ★ 为什么要有它（task-55 的降级机制）：
 *   lib/packages.js 的 PACKAGE_INFO 是**人工维护**的中文名表 ——
 *   以后装一个新插件，它必然不在表里，页面就会显示英文包名。
 *   降级做法：从这个包自己的 description 里**算**一个中文名顶着。
 *   但浏览器半侧**拿不到文件系统**（它是 classic script，跑在浏览器里），
 *   所以 description 只能像 __DT_VERDICTS__ 那样**在构建时烘进去**。
 *
 * ★ 取哪些包：profile 里**启用中**的那些（与页面上的包列表同源，
 *   口径见 lib/tool-ownership.js 的 resolveInstalledPackages）。
 *   拿不到 profile / 读不到清单 ⇒ 烘一份空表（页面退回到「显示包名本身」，
 *   **不白屏、不报错**），并打一条 warn。
 *
 * @returns {Record<string,string>} 包名 → description
 */
function collectPackageDescriptions() {
  const located = locateProfileDir();
  if (!located || !located.nodeModules) {
    console.warn('[build-settings-client] 定位不到 profile/node_modules，页面不带包描述（降级取名用不了）');
    return {};
  }
  const installed = resolveInstalledPackages({ nodeModules: located.nodeModules });
  if (installed.degraded) {
    console.warn(`[build-settings-client] 读不到已安装的插件清单，页面不带包描述：${installed.notes.join('; ')}`);
    return {};
  }
  /** @type {Record<string,string>} */
  const descriptions = {};
  for (const pkg of installed.packages) {
    if (!pkg.enabled) continue;
    let json = null;
    try {
      json = JSON.parse(readText(path.join(pkg.dir, 'package.json')));
    } catch {
      continue;
    }
    const description = json && typeof json.description === 'string' ? json.description.trim() : '';
    if (description) descriptions[pkg.name] = description;
  }
  console.log(`[build-settings-client] 已带上包描述：${Object.keys(descriptions).length} 个包（profile：${located.profileDir}）`);
  return descriptions;
}

async function main() {
  const checkOnly = process.argv.includes('--check');

  const { DEFAULTS } = await import(pathToFileURL(path.join(LIB, 'policy.js')).href);
  const { officialBundleSourceNote } = await import(pathToFileURL(path.join(LIB, 'official-bundles.js')).href);
  // ★ 官方组合包名单是**硬编码**的（运行时读不到宿主 app.asar 里那个官方包，
  //   原因见 lib/official-bundles.js 的文件头注释），随 DSH 升级会过期 ——
  //   所以每次构建/自检都提醒一句，让人知道该去核对名单。
  console.log(`[build-settings-client] ${officialBundleSourceNote()}`);
  console.log('[build-settings-client] 提醒：官方组合包名单是硬编码的，随 DSH 升级可能过期 —— 需要时重新核对 lib/official-bundles.js');
  const { PAGE_CSS, buildRows, buildViewModel, renderToHtml, selectionFromConfig } =
    await import(pathToFileURL(path.join(LIB, 'settings-page.js')).href);
  // ★ 运行时归属（宿主实时工具表 + 包归属表）：**装进模块级槽位**，
  //   否则构建进程里的 buildRows 拿不到它 —— 页面的名单就会退回老口径
  //   （历史调用记录），预览页的初始 HTML 与浏览器里那一版对不上。
  //   ★ 与 lib/settings-page.js 里 import './packages.js' 指向**同一个模块实例**
  //   （ESM 按解析后的文件 URL 缓存）⇒ 槽位是共享的。
  const { setRuntimeOwnership } = await import(pathToFileURL(path.join(LIB, 'packages.js')).href);

  let snapshot = null;
  if (fs.existsSync(usagePath)) {
    try {
      snapshot = JSON.parse(readText(usagePath));
    } catch (error) {
      console.warn(`[build-settings-client] usage-raw.json 读不了，按「没有统计数据」处理：${error.message}`);
      snapshot = null;
    }
  } else {
    console.warn('[build-settings-client] 找不到 scripts/usage-raw.json，按「没有统计数据」处理');
  }

  // ★ 包判定表（verdicts）：包名 → owner / absent / unknown。
  //   设置页靠它判「这个包装在这台机器上吗」——
  //   **宿主清单里没有 ≠ 包不存在**（dsh-ops 装着、跑着，只是它的入口有 40 多条
  //   exports，扫描器读不动 ⇒ verdict = 'unknown'）。以前设置页只看宿主清单，
  //   于是 ops_bash 这类工具被误判成「归属异常：ops_bash → dsh-ops」。
  let verdicts = null;
  // ★ 指纹 + 扫描时刻：**一起烘进产物**。
  //   只烘判定表不带指纹 ⇒ 产物一旦过期就**没有任何东西能发现它**，
  //   页面会安静地用错数据。烘进去之后，
  //   scripts/verify-artifact-freshness.mjs 才有得比。
  //   老文件没有这两个字段 ⇒ 写 null（**不报错**），
  //   自检那边会把它当成「没法核对」而不是「过期」。
  let ownershipFingerprint = null;
  let ownershipScannedAt = null;
  if (fs.existsSync(ownershipPath)) {
    try {
      const parsed = JSON.parse(readText(ownershipPath));
      verdicts = parsed && typeof parsed.verdicts === 'object' ? parsed.verdicts : null;
      ownershipFingerprint = typeof parsed?.fingerprint === 'string' && parsed.fingerprint.trim() ? parsed.fingerprint : null;
      ownershipScannedAt = typeof parsed?.scannedAt === 'string' && parsed.scannedAt.trim() ? parsed.scannedAt : null;
      console.log(`[build-settings-client] 已带上包判定表：${verdicts ? Object.keys(verdicts).length + ' 个包' : '（文件里没有 verdicts）'}`);
      console.log(`[build-settings-client] 判定表指纹：${ownershipFingerprint ?? '（文件里没有 fingerprint）'}`);
      console.log(`[build-settings-client] 判定表扫描时刻：${ownershipScannedAt ?? '（文件里没有 scannedAt）'}`);
    } catch (error) {
      console.warn(`[build-settings-client] tool-ownership.json 读不了，设置页退回「只看宿主清单」口径：${error.message}`);
      verdicts = null;
    }
  } else {
    console.warn('[build-settings-client] 找不到 tool-ownership.json，设置页退回「只看宿主清单」口径');
  }

  /**
   * 烘进产物的判定表元信息：指纹 + 扫描时刻 + 条数。
   * scripts/verify-artifact-freshness.mjs 靠它比对磁盘与产物，判断产物是否过期。
   */
  // ★ 运行时归属结果（工具 → 包名）：浏览器半侧**没有文件系统**，
  //   跟判定表一样在构建时烘进去 ——
  //   否则浏览器半侧的 packageOf() 一律返回 null（设置页按包分组会全散）。
  const ownershipPayload = readOwnershipPayload();
  const verdictsMeta = {
    fingerprint: ownershipFingerprint,
    scannedAt: ownershipScannedAt,
    count: verdicts ? Object.keys(verdicts).length : 0,
  };

  // ★ 包描述（包名 → package.json 的 description）：**降级取中文名**的原料。
  //   浏览器半侧拿不到文件系统 ⇒ 跟 __DT_VERDICTS__ 一样在构建时烘进去。
  const packageDescriptions = collectPackageDescriptions();

  // ★ 把运行时归属装进模块级槽位（构建进程里也要有实时工具表 —— 见上面那句说明）。
  //   放在这里是因为 ownershipPayload 在上面才算出来。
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
    ' * 源：lib/packages.js + lib/settings-page.js（数据：scripts/usage-raw.json）',
    ' * 重新生成：node scripts/build-settings-client.mjs',
    ' */',
  ].join('\n');

  /* ── 浏览器半侧 ────────────────────────────────────────────── */
  const client = [
    banner,
    '(function () {',
    "'use strict';",
    `const __DT_DEFAULTS__ = ${jsonLiteral(DEFAULTS)};`,
    `const __DT_SNAPSHOT__ = ${jsonLiteral(snapshot)};`,
    `const __DT_VERDICTS__ = ${jsonLiteral(verdicts)};`,
    `const __DT_VERDICTS_META__ = ${jsonLiteral(verdictsMeta)};`,
    `const __DT_OWNERSHIP__ = ${jsonLiteral(ownershipPayload)};`,
    `const __DT_PKG_DESCRIPTIONS__ = ${jsonLiteral(packageDescriptions)};`,
    'const DEFAULTS = __DT_DEFAULTS__;',
    '',
    '/* ---- lib/official-bundles.js（classic script 形态）---- */',
    officialBundlesSrc,
    '',
    '/* ---- lib/packages.js（classic script 形态）---- */',
    packagesSrc,
    '',
    '/* ---- 装入包描述：表里没有的包靠它算中文名（降级）---- */',
    'setPackageDescriptions(__DT_PKG_DESCRIPTIONS__);',
    'setRuntimeOwnership(__DT_OWNERSHIP__);',
    '',
    '/* ---- lib/settings-page.js（classic script 形态）---- */',
    pageSrc,
    '',
    '/* ---- 宿主装载：window.__ModuleLoader__.load({ id, factory }) ---- */',
    'window.__ModuleLoader__.load(createClientModule({ snapshot: __DT_SNAPSHOT__, verdicts: __DT_VERDICTS__ }));',
    '})();',
    '',
  ].join('\n');

  /* ── HTML 预览 ────────────────────────────────────────────── */
  const rows = buildRows(snapshot, undefined, verdicts);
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
    `const __DT_SNAPSHOT__ = ${jsonLiteral(snapshot)};`,
    `const __DT_VERDICTS__ = ${jsonLiteral(verdicts)};`,
    `const __DT_VERDICTS_META__ = ${jsonLiteral(verdictsMeta)};`,
    `const __DT_OWNERSHIP__ = ${jsonLiteral(ownershipPayload)};`,
    `const __DT_PKG_DESCRIPTIONS__ = ${jsonLiteral(packageDescriptions)};`,
    'const DEFAULTS = __DT_DEFAULTS__;',
    '',
    officialBundlesSrc,
    '',
    packagesSrc,
    '',
    '/* ---- 装入包描述：表里没有的包靠它算中文名（降级）---- */',
    'setPackageDescriptions(__DT_PKG_DESCRIPTIONS__);',
    'setRuntimeOwnership(__DT_OWNERSHIP__);',
    '',
    pageSrc,
    '',
    '/* ---- 预览交互：与 React 版共用同一套视图模型 ---- */',
    'const __rows = buildRows(__DT_SNAPSHOT__, undefined, __DT_VERDICTS__);',
    'let __selection = selectionFromConfig({});',
    'let __query = \'\';',
    'let __status = \'\';',
    'let __statsDays = 5;',
    'let __statsExpanded = false;',
    'let __statsResult = null;',
    'let __statsAttempted = false;',
    'const __app = document.getElementById(\'app\');',
    'function __render() {',
    '  const vm = buildViewModel({',
    '    rows: __rows, selection: __selection, query: __query, status: __status,',
    '    statsDays: __statsDays, statsExpanded: __statsExpanded,',
    '    statsResult: __statsResult, statsAttempted: __statsAttempted,',
    '  });',
    '  const active = document.activeElement;',
    "  const keepSearch = !!active && active.id === 'dt-resident-search';",
    '  const caret = keepSearch ? active.selectionStart : 0;',
    '  __app.innerHTML = renderToHtml(vm);',
    '  if (keepSearch) {',
    "    const box = document.getElementById('dt-resident-search');",
    '    if (box) { box.focus(); try { box.setSelectionRange(caret, caret); } catch (e) {} }',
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
    "  if (action === 'stats-toggle') { __statsExpanded = !__statsExpanded; __render(); return; }",
    "  if (action === 'stats-run') {",
    '    __statsResult = computeStats(__DT_SNAPSHOT__, __statsDays);',
    '    __statsAttempted = true;',
    '    __statsExpanded = true;',
    '    __render();',
    '    return;',
    '  }',
    "  if (action === 'save') { __status = '预览：勾选已切换（真实页面会写进宿主配置，下回合生效）'; __render(); return; }",
    "  if (action === 'reset') { __selection = selectionFromConfig({}); __status = '已恢复默认（未保存）'; __render(); }",
    '});',
    '__render();',
    '})();',
    '',
  ].join('\n');

  const bodyCss = 'body { margin: 0; padding: 0; background: oklch(0.985 0.002 260); }';

  const preview = [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="UTF-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
    '<title>动态工具 · 常驻选择（预览）</title>',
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
