#!/usr/bin/env node
/**
 * scripts/verify-tool-ownership.mjs —— 「运行时识别工具归属」自检（task-49）
 *
 * 这条验证证明什么：
 *   1) 机制能**自动认出「表里没有的工具」** —— 造一个假插件目录喂给运行时识别，
 *      不碰任何映射表（2026-12-02 起**根本没有表**了），faux_tool_xyz 就被认成那个假包的；
 *   2) 机制能**自动忘掉「已关掉的插件」** —— 同一个假包把 enabled 改成 false，
 *      重新识别，faux_tool_xyz 从映射里消失；
 *   3) 缓存**真的生效**：同一份清单第二次走缓存（**没有重扫源码**），清单改一处（版本号）
 *      第三次必须重扫；
 *   4) 本机真跑一遍：认出多少工具 / 多少包，跟「纯静态表」口径对比；
 *   5) 两条**悬空映射**（evidence_* / orchestrator_*）在机制上线后**自动消失**。
 *
 * ★ 这条脚本**不改任何映射表** —— 它只造临时目录、只读磁盘。
 *   如果发现要往某张映射表里加一条才能让某件事对上（表已删 ⇒ 这条路**封死**了），
 *   说明机制没做到位，回来报告，别自己补。
 *
 * 退出码：0 全过；1 有不过的项。
 *
 * 用法：node scripts/verify-tool-ownership.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { packageOf, resolveOwner, HOST_OWNED_PACKAGE } from '../lib/packages.js';
import {
  computeOwnership,
  loadOwnership,
  fingerprintOf,
  resolveInstalledPackages,
  VERDICT_ABSENT,
} from '../lib/tool-ownership.js';

const NODE_MODULES = process.env.DSH_NODE_MODULES
  || 'C:/Users/Administrator/.dsh/profiles/desktop/node_modules';

// ★ 宿主 app.asar 的位置 —— 归属链第 ③ 层「宿主自带包」的来源。
//   真机上是 Electron 主进程，process.resourcesPath 自带；
//   跑自检时是普通 node（拿不到 resourcesPath），所以给一个显式默认（DSH_HOST_ASAR 可覆盖）。
const HOST_ASAR = process.env.DSH_HOST_ASAR
  || 'C:/Users/Administrator/AppData/Local/Programs/DeepSeek Harness/resources/app.asar';
process.env.DSH_HOST_ASAR = HOST_ASAR;

const FAUX_PKG = 'dsh-faux-pkg';
const FAUX_TOOL = 'faux_tool_xyz';
/** 源码被改之后注册的那个工具名 —— 用来证明「重扫一定看得出源码变了」 */
const FAUX_TOOL_RENAMED = 'faux_tool_renamed';

let failed = 0;
const say = (s) => console.log(s);
const ok = (s) => say('  [PASS] ' + s);
const bad = (s) => { failed += 1; say('  [FAIL] ' + s); };

/* ────────────────────── 造一个假插件目录 ────────────────────── */

/**
 * 写假包的入口文件（**只写 index.js** —— package.json 不动，
 * 所以「包清单指纹」不变，变的只有源码本身）。
 */
function writeFauxSource(dir, toolName) {
  fs.writeFileSync(
    path.join(dir, 'index.js'),
    [
      'export function apply(ctx) {',
      '  ctx.tools.register({',
      `    name: '${toolName}',`,
      "    description: '假插件注册的工具 —— 用来验证运行时识别能认出表里没有的工具。',",
      "    parameters: { type: 'object', properties: {} },",
      '  });',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
}

function makeFauxPackage(root) {
  const dir = path.join(root, FAUX_PKG);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: FAUX_PKG,
      version: '0.0.1',
      type: 'module',
      main: 'index.js',
    }, null, 2) + '\n',
    'utf8',
  );
  writeFauxSource(dir, FAUX_TOOL);
  return { name: FAUX_PKG, dir, version: '0.0.1', enabled: true };
}

/* ────────────────────── 验收 4 / 5 / 6 ────────────────────── */

say('【验收 4】机制能自动认出「表里没有的工具」（不碰任何映射表）');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ownership-'));
try {
  const faux = makeFauxPackage(tmpRoot);

  say('  假插件目录：' + faux.dir);
  say('  假包名：' + FAUX_PKG + '（版本 ' + faux.version + '，enabled=true）');

  // 前提自检：这工具名**不可能**被静态表认出来 ——
  // 2026-12-02（task-69）起**根本没有静态表**了（别名表 / 显式表 / 前缀表全删），
  // 所以「认出来」只可能来自运行时扫描。
  const staticOwner = packageOf(FAUX_TOOL, undefined, null);
  if (staticOwner === null) {
    ok('前提成立：' + FAUX_TOOL + ' 在「没有运行时结果」的口径下认不出归属（静态表已全删）');
  } else {
    bad('前提不成立：' + FAUX_TOOL + ' 在没有运行时结果时居然认出了 ' + staticOwner);
  }

  // 只把「这个假包 + enabled」喂给运行时识别，别的一概不给。
  const runtimeOn = computeOwnership({ packages: [faux] });
  const scannedTo = runtimeOn.tools[FAUX_TOOL];
  if (scannedTo === FAUX_PKG) {
    ok('运行时扫描认出：' + FAUX_TOOL + ' → ' + scannedTo);
  } else {
    bad('运行时扫描没认出（得到 ' + JSON.stringify(scannedTo) + '）');
  }

  // 走完整的 packageOf()：用户覆盖 > 虚构包名规则 > 运行时 > 静态表 > 前缀
  const viaPackageOf = packageOf(FAUX_TOOL, undefined, runtimeOn);
  if (viaPackageOf === FAUX_PKG) {
    ok('packageOf() 认定：' + FAUX_TOOL + ' → ' + viaPackageOf);
  } else {
    bad('packageOf() 没认出（得到 ' + JSON.stringify(viaPackageOf) + '）');
  }

  // 对照：纯静态表口径下它认不出来（这正是「靠手抄的表认不出新插件」的现场）。
  const viaStatic = packageOf(FAUX_TOOL, undefined, null);
  if (viaStatic === null) {
    ok('对照：纯静态表口径下认不出（返回 null）⇒ 认出它靠的是运行时机制，不是表');
  } else {
    bad('对照异常：纯静态表口径居然认出了 ' + viaStatic);
  }

  /* ────────────────────── 验收 5 ────────────────────── */
  say('');
  say('【验收 5】机制能自动忘掉「已关掉的插件」');

  const fauxOff = { ...faux, enabled: false };
  const runtimeOff = computeOwnership({ packages: [fauxOff] });
  const stillThere = Object.prototype.hasOwnProperty.call(runtimeOff.tools, FAUX_TOOL);
  if (!stillThere) {
    ok('enabled 改成 false 后，' + FAUX_TOOL + ' 从映射里消失了');
  } else {
    bad(FAUX_TOOL + ' 还在映射里（机制没忘掉关掉的插件）');
  }
  const verdict = runtimeOff.verdicts[FAUX_PKG];
  if (verdict === VERDICT_ABSENT) {
    ok('包判定 = ' + verdict + '（装了但没接进宿主树 ⇒ 指向它的兜底映射作废）');
  } else {
    bad('包判定不对：' + verdict + '（应为 ' + VERDICT_ABSENT + '）');
  }
  const viaPackageOfOff = packageOf(FAUX_TOOL, undefined, runtimeOff);
  if (viaPackageOfOff === null) {
    ok('packageOf() 也认不出了（返回 null）');
  } else {
    bad('packageOf() 仍返回 ' + viaPackageOfOff);
  }

  /* ────────────────────── 验收 6 ────────────────────── */
  say('');
  say('【验收 6】缓存真的生效且不会卡死');

  const cacheDir = path.join(tmpRoot, 'cache');
  const cacheFile = path.join(cacheDir, 'tool-ownership.json');
  const listA = [faux];

  // ★ 这三条调用都传**同一张写死的宿主工具表**（就那一个假工具）：
  //   hostFingerprint 因此是稳定的，缓存命中与否只由「包清单指纹」决定，
  //   不会因为宿主那边工具表变了而翻面。
  //   （【本机真跑】那一段仍然用真实宿主工具表，两边互不干扰。）
  const hostTools = [FAUX_TOOL];

  const t0 = Date.now();
  const run1 = loadOwnership({ cacheFile, packages: listA, hostTools });
  const ms1 = Date.now() - t0;
  say('  第 1 次（应现扫）：cacheHit=' + run1.cacheHit + '  用时 ' + ms1 + 'ms  指纹 ' + String(run1.fingerprint).slice(0, 16) + '…');

  // ★★ 判据换成**看事实**（2026-12-02，task-66）：
  //   原来这里比的是「现扫多少毫秒 vs 走缓存多少毫秒」——
  //   两次调用都含同一份「读宿主工具表」的耗时（实测各约 1.6 秒），
  //   差值只剩几毫秒，机器一忙就翻面（连跑 3 次挂 2 次）。
  //   现在直接问事实：**走缓存那条路有没有重新读源码？**
  //   做法：把假包的源码改掉（package.json 版本不动 ⇒ 清单指纹不变）——
  //        若第 2 次真去重扫，它就认不出那个已经删掉的工具；
  //        若它走的是缓存，给回来的还是**上一次算好的那一份**。
  writeFauxSource(faux.dir, FAUX_TOOL_RENAMED);
  say('  假包源码已改：' + FAUX_TOOL + ' 不再注册（package.json 版本没动 ⇒ 指纹不变）');

  const t1 = Date.now();
  const run2 = loadOwnership({ cacheFile, packages: listA, hostTools });
  const ms2 = Date.now() - t1;
  say('  第 2 次（应走缓存）：cacheHit=' + run2.cacheHit + '  用时 ' + ms2 + 'ms  指纹 ' + String(run2.fingerprint).slice(0, 16) + '…');

  if (run1.cacheHit === false && run2.cacheHit === true) {
    ok('第 2 次走了缓存（第 1 次现扫、第 2 次命中）');
  } else {
    bad('缓存判定不对：run1.cacheHit=' + run1.cacheHit + ' run2.cacheHit=' + run2.cacheHit);
  }
  // ★ 替掉原来那条「耗时对比」的判据：看「源码有没有被重新读」这个事实。
  if (run2.cacheHit === true && run2.tools?.[FAUX_TOOL] === FAUX_PKG) {
    ok('走缓存那条路**没有重扫源码**：源码里已经没有 ' + FAUX_TOOL + ' 了，它给回来的仍是上次算好的那一份');
  } else {
    bad('走缓存那条路重扫了源码（cacheHit=' + run2.cacheHit + '，认出的工具=' + JSON.stringify(run2.tools || {}) + '）');
  }
  if (fs.existsSync(cacheFile)) {
    ok('缓存文件已落盘：' + cacheFile);
  } else {
    bad('缓存文件没落盘：' + cacheFile);
  }

  // 清单改一处（版本号）⇒ 指纹变 ⇒ 必须重扫
  const listB = [{ ...faux, version: '0.0.2' }];
  const t2 = Date.now();
  const run3 = loadOwnership({ cacheFile, packages: listB, hostTools });
  const ms3 = Date.now() - t2;
  say('  第 3 次（清单版本号改成 0.0.2，应重扫）：cacheHit=' + run3.cacheHit + '  用时 ' + ms3 + 'ms  指纹 ' + String(run3.fingerprint).slice(0, 16) + '…');
  if (run3.cacheHit === false) {
    ok('清单改了一处 ⇒ 指纹变了 ⇒ 第 3 次重扫（没被旧缓存糊弄过去）');
  } else {
    bad('清单改了却还在走缓存（指纹没把版本号算进去）');
  }
  if (fingerprintOf(listA) !== fingerprintOf(listB)) {
    ok('指纹确实随版本号变化');
  } else {
    bad('版本号改了指纹没变');
  }
  // ★ 对照组：证明上一条「没有重扫源码」不是空判 —— 真重扫就认不出那个工具了。
  if (run3.tools?.[FAUX_TOOL] === undefined) {
    ok('对照组：真重扫（清单改了指纹那次）认不出 ' + FAUX_TOOL + ' 了 ⇒ 上一条判据确实有牙齿');
  } else {
    bad('对照组异常：重扫之后居然还认得出 ' + FAUX_TOOL + '（判据可能失灵）');
  }
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

/* ────────────────────── 本机真跑 + 悬空映射 ────────────────────── */

say('');
say('【本机真跑】扫启用中的插件源码，算出「工具 → 包」');

const installed = resolveInstalledPackages({ nodeModules: NODE_MODULES });
say('  扫描目录：' + NODE_MODULES);
say('  装了 ' + installed.packages.length + ' 个包，其中启用 ' + installed.packages.filter((p) => p.enabled).length + ' 个');

const dataDir = path.join(os.homedir(), '.dsh', 'storages', 'dsh-dynamic-tools');
const real = loadOwnership({ dataDir, packages: installed.packages });
const st = real.stats || {};
say('  认出：' + st.toolCount + ' 个工具 / ' + st.packageCount + ' 个包'
  + '（owner ' + st.owners + ' / absent ' + st.absent + ' / unknown ' + st.unknown + '）');
say('  缓存文件：' + real.cacheFile);
say('  宿主 app.asar：' + (real.hostPackageSource || '（没找到）'));
say('  宿主自带包：' + (real.hostPackageCount ?? 0) + ' 个；它们认出的工具：'
  + Object.keys(real.hostPackageTools || {}).length + ' 个'
  + (real.hostPackageError ? '（读失败：' + real.hostPackageError + '）' : ''));
if (Object.keys(real.hostPackageTools || {}).length) {
  say('    例：' + Object.entries(real.hostPackageTools).slice(0, 6)
    .map(([t, p]) => t + '→' + p).join('、'));
}
say('  本次：' + (real.cacheHit ? '走缓存' : '现扫') + '，用时 ' + real.durationMs + 'ms');

const tools = Object.keys(real.tools || {});
// 对照口径：同一批工具，纯静态表能认出几个？
let staticCount = 0;
const staticPkgs = new Set();
for (const t of tools) {
  const p = packageOf(t, undefined, null);
  if (p) { staticCount += 1; staticPkgs.add(p); }
}
say('  对照（同一批 ' + tools.length + ' 个工具，**没有运行时结果**的口径）：认出 ' + staticCount + ' 个 / ' + staticPkgs.size + ' 个包');
say('  新口径（运行时优先）：认出 ' + tools.length + ' 个 / ' + st.packageCount + ' 个包');

say('');
say('【归属链只剩四层】用户配置 → 扫源码 → 宿主自带包 → 宿主牌子');
const layers = new Set();
for (const t of Object.keys(real.tools || {})) layers.add(resolveOwner(t, undefined, real).layer);
for (const t of Object.keys(real.hostPackageTools || {})) layers.add(resolveOwner(t, undefined, real).layer);
for (const t of (real.unmapped || [])) layers.add(resolveOwner(t.tool, undefined, real).layer);
say('  本机这批工具命中的层：' + [...layers].sort().join('、'));
if (layers.has('scanned') && !layers.has('extra')) {
  ok('归属层正确：扫源码那一层在起作用，没有凭空多出用户覆盖');
} else {
  bad('归属层不对：' + [...layers].sort().join('、'));
}

say('');
say('【未归属清单】在宿主工具表里、但前三层都算不出来的工具');
const unmapped = real.unmapped || [];
say('  unmapped 条数：' + unmapped.length);
say('  前 10 个：' + (unmapped.slice(0, 10).map((u) => u.tool).join('、') || '（无）'));
if (Array.isArray(real.unmapped)) {
  ok('tool-ownership.json 里有 unmapped 字段（数组，长度 ' + real.unmapped.length + '）');
} else {
  bad('tool-ownership.json 里没有 unmapped 字段');
}
const badgeOk = unmapped.every((u) => typeof u.tool === 'string' && u.tool && typeof u.reason === 'string' && u.reason);
if (badgeOk) {
  ok('unmapped 每一项都有 tool + reason（为什么算不出来）');
} else {
  bad('unmapped 里有缺 tool / reason 的条目');
}
const badgeSample = unmapped[0];
if (!badgeSample) {
  ok('本机没有未归属工具（宿主工具表里的工具都算出了归属）');
} else {
  const r = resolveOwner(badgeSample.tool, undefined, real);
  if (r.owner === HOST_OWNED_PACKAGE && r.layer === 'host-badge') {
    ok('未归属工具 ' + badgeSample.tool + ' 归到「宿主」牌子（' + HOST_OWNED_PACKAGE + '），不是静默消失');
  } else {
    bad('未归属工具 ' + badgeSample.tool + ' 的归属层不对：' + JSON.stringify(r));
  }
}

/* ────────────────────── 收口 ────────────────────── */

say('');
if (failed === 0) {
  say('全部通过（0 FAIL）。');
  process.exit(0);
} else {
  say('有 ' + failed + ' 项没过。');
  process.exit(1);
}
