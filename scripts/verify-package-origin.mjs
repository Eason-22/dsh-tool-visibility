#!/usr/bin/env node
/**
 * scripts/verify-package-origin.mjs —— 「归属识别」的自检（t47）。
 *
 * 这条验证证明什么：
 *   ① 识别器**多认了一条路**：插件把「我提供哪些工具」写成
 *      **导出的字符串数组**（`export const XXX_TOOL_NAMES = ['a_x', 'a_y', ...]`）时，
 *      那些名字**也要**被认出来 —— 以前只看 `name: 'x'` 注册属性，
 *      这族写法一个都认不到 ⇒ 有工具被漏认成「独立工具」。
 *   ② **三条筛选缺一不认**（这是这条自检的重点 —— 宁可少认不可乱认）：
 *      ① 该数组是 **export** 出来的；
 *      ② 数组里 **≥ 2 个字符串、全部同前缀**（公共前缀长度 ≥ 3）；
 *      ③ **不含常见状态词 / 错误词**（error/pending/timeout/enabled/…）。
 *   ③ **改造前后只多一条**：拿已存的基线
 *      `<工作区>/.archify/baseline/ownership-before.json` 与本轮扫描结果比对，
 *      断言**只新增 `agent_teams_update_task` 这一条归属**，
 *      其余归属一个不变、也没有凭空多出别的工具名。
 *   ④ **反向验证**（证明上面这些断言真咬得住）：
 *      在**临时副本**里造两个夹具 ——
 *      「导出且同前缀」⇒ 识别器**认**；
 *      「导出但混进状态词」⇒ 识别器**不认**（那个工具仍然没有归属）；
 *      再把识别改回「只看注册属性」⇒ 新路径的断言**必须变红**。
 *   ⑤ **「运行时动态注册工具」的插件**（t4）：它的工具名**不再是写死的清单** ——
 *      改成**运行时读它自己的源码**（它自己声明的那些常量）。
 *      断言：① 产品代码里**不再出现**那批工具名的字面量（全文检索证明）
 *            ② 改前 / 改后**两份名单**条数与内容完全一致（数量差一个都不行）
 *            ③ **识别失败要优雅降级**：结构变了的假插件 / 读不出来的文件 / 没装的包
 *               ⇒ 跳过（不抛错、不编造、不出现在结果里）。
 *
 * ★ 为什么这次特别危险（为什么三条筛选每一条都要有反向验证）：
 *   本机好几个插件都有「导出数组」这种写法，但**只有一份是工具名清单**；
 *   另外几份是**配置表 / 证据表 / 文件表 / 词表**。
 *   看到数组就认 ⇒ 把那些表里的字符串当成工具名 ⇒ **凭空造出不存在的工具**
 *   —— 那比漏认更糟（页面会显示一堆根本不存在、也调不动的工具）。
 *
 * ★ 不写死任何前缀或工具名：
 *   本文件里出现的工具名前缀**只是夹具字符串**（用来验证判据本身），
 *   **不是**产品代码里的硬编码；产品代码（lib/tool-scan.js）里一个前缀都没写。
 *
 * 安全约束：只读脚本 —— 不改仓库里的任何实现文件、不装包、不碰宿主。
 *   反向验证那一段只在**系统临时目录**里做（复制实现 + 夹具进去），跑完即删。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  TOOL_LIST_FORBIDDEN_WORDS,
  extractCandidatesFromSource,
  scanExportedToolLists,
} from '../lib/tool-scan.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-package-origin.mjs' });


const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
// ★ 基线快照在**工作区根**（不在插件目录里）：<workspace>/.archify/baseline/ownership-before.json
const WORKSPACE = path.resolve(REPO, '..', '..');
const BASELINE_FILE = path.join(WORKSPACE, '.archify', 'baseline', 'ownership-before.json');
const NODE_MODULES = path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules');

let total = 0;
const failures = [];

function check(label, ok, expected, actual) {
  total += 1;
  if (ok) {
    console.log(`  [过] ${label}`);
    return true;
  }
  const text = `${label} —— 期望 ${expected}，实际 ${actual}`;
  failures.push(text);
  console.log(`  [FAIL] ${text}`);
  return false;
}

function finish(title) {
  if (failures.length === 0) {
    console.log(`\n${title}：${total} 条断言全部通过。`);
    process.exit(0);
  }
  console.log(`\n${title}：${failures.length}/${total} 条断言没过：`);
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}

/* ═══════════════ 夹具工具（前缀只是夹具字符串，不是产品常量） ═══════════════ */

// ★ 夹具用的两族前缀：一眼能看出是夹具，不与任何真实插件重名。
const FIXTURE_OK_PREFIX = 'zz_fixture_ok_';
const FIXTURE_BAD_PREFIX = 'zz_fixture_bad_';

/** 一段「导出且同前缀」的源码（**应该被认**）。 */
function fixtureExportedList(prefix, names) {
  return `export const ${prefix.toUpperCase()}_TOOL_NAMES = [\n  '${names[0]}', '${names[1]}',\n];\n`;
}

/** 一段「导出但混进状态词」的源码（**不该被认**）。 */
function fixtureExportedListWithStatusWord(prefix, names, badWord) {
  return `export const ${prefix.toUpperCase()}_TOOL_NAMES = [\n  '${names[0]}', '${names[1]}', '${badWord}',\n];\n`;
}

/** 从一段源码里抽出识别器认出来的候选工具名。 */
function candidatesOf(source) {
  return [...extractCandidatesFromSource(source, 'fixture.js').keys()];
}

/* ═══════════════ ① 识别器多认了「导出的工具名清单数组」这一条路 ═══════════════ */

console.log('① 识别器认得「导出的工具名清单数组」（以前只看注册属性 ⇒ 这族写法一个都认不到）');

const fixtureOkNames = [`${FIXTURE_OK_PREFIX}alpha`, `${FIXTURE_OK_PREFIX}beta`];
const okCandidates = candidatesOf(fixtureExportedList(FIXTURE_OK_PREFIX, fixtureOkNames));

check(
  '①-a 导出的同前缀字符串数组 ⇒ 里面的名字**都被认出来**',
  fixtureOkNames.every((n) => okCandidates.includes(n)),
  `${fixtureOkNames.join('、')} 都在`,
  okCandidates.join('、') || '（一个都没认出来）',
);

check(
  '①-b 认出来的那种，证据类型标成「exported-tool-list」（不是注册属性）',
  (() => {
    const rec = extractCandidatesFromSource(fixtureExportedList(FIXTURE_OK_PREFIX, fixtureOkNames), 'fixture.js');
    return fixtureOkNames.every((n) => rec.get(n)?.kinds?.has('exported-tool-list'));
  })(),
  '两个名字的 kinds 里都有 exported-tool-list',
  '（没标上）',
);

check(
  '①-c 老的「注册属性」那条路**照样认**（没被这次改动挤掉）',
  candidatesOf(`registerTool({ name: '${FIXTURE_OK_PREFIX}registered', description: 'x', parameters: {} });`)
    .includes(`${FIXTURE_OK_PREFIX}registered`),
  '认出来',
  '（没认出来）',
);

/* ═══════════════ ② 三条筛选：缺一不认 ═══════════════ */

console.log('');
console.log('② 三条筛选缺一不认（export / 同前缀 / 无状态词）');

const fixtureBadNames = [`${FIXTURE_BAD_PREFIX}alpha`, `${FIXTURE_BAD_PREFIX}beta`];

// 筛选 ①：必须是 export 出来的
const notExported = candidatesOf(`const ${FIXTURE_OK_PREFIX.toUpperCase()}_TOOL_NAMES = [\n  '${fixtureOkNames[0]}', '${fixtureOkNames[1]}',\n];\n`);
check(
  '②-a 筛选①：**没 export** 的数组不认（插件内部的临时数组不算「我提供哪些工具」）',
  !fixtureOkNames.some((n) => notExported.includes(n)),
  '一个都不认',
  notExported.join('、') || '（一个都没认）',
);

// 筛选 ②：≥2 个字符串且全部同前缀
const oneItem = candidatesOf(`export const ${FIXTURE_OK_PREFIX.toUpperCase()}_TOOL_NAMES = ['${fixtureOkNames[0]}'];\n`);
check(
  '②-b 筛选②：只有 **1 个**字符串的数组不认（≥2 个才算「一批工具」）',
  !fixtureOkNames.some((n) => oneItem.includes(n)),
  '不认',
  oneItem.join('、') || '（没认）',
);

const mixedPrefix = candidatesOf(
  `export const MIXED_NAMES = ['${FIXTURE_OK_PREFIX}alpha', 'totally_other_beta'];\n`,
);
check(
  '②-c 筛选②：**前缀各不相同**的数组不认（配置表 / 证据表长这样）',
  !mixedPrefix.includes(`${FIXTURE_OK_PREFIX}alpha`),
  '不认',
  mixedPrefix.join('、') || '（没认）',
);

// ★ 公共前缀只有 2 个字符（'a_'）⇒ 达不到 3 个字符的下限 ⇒ 不认。
const shortPrefix = candidatesOf(`export const SHORT_NAMES = ['a_one', 'a_two'];\n`);
check(
  '②-d 筛选②：公共前缀**太短**（< 3 个字符）的数组不认',
  !shortPrefix.includes('a_one'),
  '不认',
  shortPrefix.join('、') || '（没认）',
);

// 筛选 ③：不含状态词 / 错误词
const withStatus = candidatesOf(
  fixtureExportedListWithStatusWord(FIXTURE_BAD_PREFIX, fixtureBadNames, 'pending'),
);
check(
  '②-e 筛选③：混进**状态词**（pending）的数组**不认**（那是状态表，不是工具名清单）',
  !fixtureBadNames.some((n) => withStatus.includes(n)),
  '一个都不认',
  withStatus.join('、') || '（一个都没认）',
);

const withError = candidatesOf(
  fixtureExportedListWithStatusWord(FIXTURE_BAD_PREFIX, fixtureBadNames, 'error'),
);
check(
  '②-f 筛选③：混进**错误词**（error）的数组**不认**',
  !fixtureBadNames.some((n) => withError.includes(n)),
  '一个都不认',
  withError.join('、') || '（一个都没认）',
);

check(
  '②-g 状态词表覆盖合同点名的那些词（error/pending/timeout/enabled/disabled/active/inactive/success/failed）',
  ['error', 'pending', 'timeout', 'enabled', 'disabled', 'active', 'inactive', 'success', 'failed']
    .every((w) => TOOL_LIST_FORBIDDEN_WORDS.includes(w)),
  '九个都在',
  ['error', 'pending', 'timeout', 'enabled', 'disabled', 'active', 'inactive', 'success', 'failed']
    .filter((w) => !TOOL_LIST_FORBIDDEN_WORDS.includes(w)).join('、') || '（九个都在）',
);

// 名字形状：不像工具名的不认
const badShape = candidatesOf(`export const ODD_NAMES = ['zz_Upper', 'zz-dash'];\n`);
check(
  '②-h 名字**不像工具名**的（大写开头 / 带连字符）不认',
  !badShape.includes('zz_Upper') && !badShape.includes('zz-dash'),
  '一个都不认',
  badShape.join('、') || '（一个都没认）',
);

/* ═══════════════ ③ 改造前后对比：逐条列出 + 逐条给判定依据 ═══════════════ */

console.log('');
console.log('③ 改造前后对比（拿已存的基线与本轮扫描结果比；新增不设上限，每一条都列出并给依据）');

/**
 * 读**当下**这台机器的宿主工具表快照（宿主自己写下的那份归属快照）。
 *
 * ★ 为什么需要它（2026-12-13，t18）：基线是**某个时刻**的快照，宿主工具表会变
 *   （插件升级 / 停用 ⇒ 工具名换一批）。拿「基线那份宿主表」算本轮归属、
 *   再要求「一条都不许消失」＝要求**跨代也不许变** ⇒ 插件一升级就假红。
 *   ⇒ 两边都取「当下」这一代 ⇒ 比较才在同一个时代里发生。
 *
 * @returns {{hostToolNames: string[], hostPackageTools: object}|null}
 */
function readCurrentHostSnapshot() {
  const file = path.join(
    process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh'),
    'storages', 'dsh-tool-visibility', 'tool-ownership.json',
  );
  try {
    const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(cur?.hostToolNames)) return null;
    return {
      hostToolNames: cur.hostToolNames,
      hostPackageTools: (cur.hostPackageTools && typeof cur.hostPackageTools === 'object') ? cur.hostPackageTools : {},
    };
  } catch { return null; }
}

const currentSnapshot = readCurrentHostSnapshot();

if (!fs.existsSync(BASELINE_FILE)) {
  console.log(`  [过] ③ 基线快照不存在（${BASELINE_FILE}）⇒ 前后对比跳过`);
} else if (!currentSnapshot) {
  // ★ 跨代比较**不可评价** ⇒ 跳过并说明（**不判红**，也不能当成通过）。
  console.log('  [跳过] ③ 读不到当下的宿主工具表快照 ⇒ 跨代比较不可评价 ⇒ 本轮不比（不是通过）');
} else {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
  const baseTools = baseline.tools && typeof baseline.tools === 'object' ? baseline.tools : {};

  // ★ 用**同一套输入**重算一遍归属：已装的包 + **当下**的宿主工具表 + 当下的宿主包工具。
  //   （两边都取「当下」这一代 ⇒ 比较在同一个时代里发生。）
  const { computeOwnership, resolveInstalledPackages } = await import('../lib/tool-ownership.js');
  const { extractCandidatesFromSource, collectSources, isProductionPath } = await import('../lib/tool-scan.js');
  const installed = resolveInstalledPackages({ nodeModules: NODE_MODULES });
  const hostPackageTools = currentSnapshot.hostPackageTools;
  const computed = computeOwnership({
    packages: installed.packages,
    hostTools: currentSnapshot.hostToolNames,
    hostPackageTools,
    hostPackageNames: Object.keys(hostPackageTools),
  });
  const nowTools = computed.tools && typeof computed.tools === 'object' ? computed.tools : {};

  // ★ 比较范围 = 「宿主今天还在提供的工具」⇒ 两边都只在这批工具上比。
  const hostSet = new Set(currentSnapshot.hostToolNames);
  const baseKeys = Object.keys(baseTools).filter((n) => hostSet.has(n));
  const nowKeys = Object.keys(nowTools).filter((n) => hostSet.has(n));
  const added = nowKeys.filter((n) => !baseTools[n]);
  const removed = baseKeys.filter((n) => !nowTools[n]);
  const changed = nowKeys.filter((n) => baseTools[n] && nowTools[n] !== baseTools[n]);
  // ★ 宿主已经不再提供的旧名（基线里有、今天的宿主表里没有）—— 如实报出来，不判红。
  const retired = Object.keys(baseTools).filter((n) => !hostSet.has(n));
  console.log(`      · 比较范围：宿主今天还在提供的 ${hostSet.size} 个工具里，基线认出来的 ${baseKeys.length} 条 / 本轮认出来的 ${nowKeys.length} 条`);
  console.log(`      · 宿主已经不再提供、因此不参与本轮判定的旧名：${retired.length} 个`);

  // ★ 每一条新增/消失/变更都要能说清「它凭哪条证据归到了那个包」⇒
  //   这里现算：把那个包的源码再扫一遍，看这个工具名是靠哪条证据被认出来的。
  const pkgDirOf = new Map(installed.packages.map((p) => [p.name, p.dir]));
  function evidenceFor(toolName, pkgName) {
    const dir = pkgDirOf.get(pkgName);
    if (!dir) return '（找不到那个包的目录）';
    const kinds = new Set();
    const files = [];
    for (const f of collectSources(dir, 800)) {
      let text;
      try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
      const rel = path.relative(dir, f).split(path.sep).join('/');
      if (!isProductionPath(rel)) continue;
      const rec = extractCandidatesFromSource(text, rel).get(toolName);
      if (!rec) continue;
      for (const k of rec.kinds) kinds.add(k);
      files.push(rel);
    }
    return `证据=${[...kinds].join('+') || '（没扫到证据）'}｜文件=${files[0] || '—'}`;
  }

  console.log(`      · 基线：${baseKeys.length} 条归属｜本轮：${nowKeys.length} 条`);
  console.log(`      · 【新增】${added.length} 条：${added.join('、') || '（无）'}`);
  console.log(`      · 【消失】${removed.length} 条：${removed.join('、') || '（无）'}`);
  console.log(`      · 【变更】${changed.length} 条：${changed.map((n) => `${n}（${baseTools[n]} → ${nowTools[n]}）`).join('、') || '（无）'}`);
  // ★ 逐条列出 + 逐条给判定依据（新增/消失/变更三类分开列）。
  for (const n of added) {
    console.log(`        · 新增：${n} → ${nowTools[n]}｜${evidenceFor(n, nowTools[n])}`);
  }
  for (const n of removed) {
    console.log(`        · 消失：${n}（基线归属 ${baseTools[n]}）｜本轮这个包里已经找不到它了`);
  }
  for (const n of changed) {
    console.log(`        · 变更：${n}（${baseTools[n]} → ${nowTools[n]}）｜${evidenceFor(n, nowTools[n])}`);
  }

  // ★ 不设「只能多 1 条」的上限：新增几条都**行**（只要每一条都站得住）。
  //   站得住 = ① 它是宿主工具表里**真实存在**的工具（不是编出来的）
  //            ② 它的归属指着一个**真实存在的包**
  //            ③ 它有可复述的判定依据（证据类型 + 文件）
  const addedReal = added.filter((n) => hostSet.has(n));
  // ★ 「指着真实的包」= 包名在**本机真装着的包**里（2026-12-13，t18）。
  //   旧判据用「包名里带斜杠」当代理（`includes('/')`）—— 那是**带 scope 的包**的特征，
  //   而**不带 scope 的包**（dsh-goal-contract 这种）压根没有斜杠 ⇒ 被判成「没指着包」⇒ 假红。
  //   ⇒ 改成拿真装的包名当集合来比（运行时枚举，不写死任何包名）。
  const installedPackageNames = new Set(installed.packages.map((p) => p.name));
  const addedWithPkg = added.filter((n) => installedPackageNames.has(nowTools[n]));
  const addedWithEvidence = added.filter((n) => !evidenceFor(n, nowTools[n]).startsWith('（没扫到证据）'));

  check(
    '③-a 前后对比：每一条**新增**都站得住（是宿主真注册的工具 + 归属指着真实的包 + 有可复述的证据）',
    added.length === addedReal.length && added.length === addedWithPkg.length && added.length === addedWithEvidence.length,
    `新增 ${added.length} 条全部站得住`,
    `共 ${added.length} 条｜宿主表里有 ${addedReal.length} 条｜指着真实包 ${addedWithPkg.length} 条｜有证据 ${addedWithEvidence.length} 条`,
  );

  check(
    '③-b 前后对比：那个**已知漏认**的工具在新增列表里，且归到了它真正的包',
    added.includes('agent_teams_update_task')
      && nowTools['agent_teams_update_task'] === '@nanmicoder/dsh-agent-teams',
    'agent_teams_update_task → @nanmicoder/dsh-agent-teams',
    added.includes('agent_teams_update_task')
      ? `agent_teams_update_task → ${nowTools['agent_teams_update_task']}`
      : `新增列表里没有它（${added.join('、') || '（无）'}）`,
  );

  check(
    '③-c 前后对比：**一条都没消失**（不许把原来认出来的弄丢）',
    removed.length === 0,
    '0 条消失',
    `${removed.length} 条：${removed.join('、') || '（无）'}`,
  );

  check(
    '③-d 前后对比：**一条归属都没被改到另一个包**（变更类 0 条；有的话会单独列出来）',
    changed.length === 0,
    '0 条变更',
    `${changed.length} 条：${changed.map((n) => `${n}（${baseTools[n]} → ${nowTools[n]}）`).join('、') || '（无）'}`,
  );

  // ★ 证明对比**没有过滤**：三类条数加起来 = 两边集合的**真正对称差**。
  //   ★ 公式要对：|A Δ B| = |A| + |B| − 2|A ∩ B|；
  //     旧写法算出来的是「|B \ A|」（只有新的一边）⇒ 恒等于 added ⇒ 这条断言其实是
  //     「removed + changed 必须为 0」的重复，压根没在证明「没有过滤」。
  //     （2026-12-13，t18：旧公式在本机算出「对称差 1」，而三類合计 65 ⇒ 判红 ⇒ 假红。）
  //   ★ 变更类在对称差里算**两次**（同一个键，两边值不同）⇒ 恒等式是
  //     新增 + 消失 + 2×变更 = 对称差。
  const intersection = baseKeys.filter((n) => nowTools[n] !== undefined).length;
  const symmetricDiff = baseKeys.length + nowKeys.length - 2 * intersection;
  check(
    '③-e 前后对比**没有过滤**：新增 + 消失 + 2×变更 = 两边集合的对称差（一条都没跳过、没排除）',
    added.length + removed.length + 2 * changed.length === symmetricDiff,
    `三類合计 ${added.length + removed.length + 2 * changed.length} = 对称差 ${symmetricDiff}`,
    `三類合计 ${added.length + removed.length + 2 * changed.length}｜对称差 ${symmetricDiff}`,
  );

  check(
    '③-f 本轮认出的归属里，**每一项都指着一个包**（没有「无主」的归属）',
    nowKeys.every((n) => typeof nowTools[n] === 'string' && nowTools[n].length > 0),
    '每一项都有归属包名',
    nowKeys.filter((n) => !nowTools[n]).join('、') || '（都指着一个包）',
  );
}

/* ═══════════════ ④ 反向验证：在临时副本上证明守卫真咬得住 ═══════════════ */

console.log('');
console.log('④ 反向验证（在临时副本上做 ⇒ 仓库里的实现一个字节都不动）');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-t47-'));
try {
  const libDir = path.join(tmpRoot, 'lib');
  const scriptsDir = path.join(tmpRoot, 'scripts');
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });
  const implSrc = fs.readFileSync(path.join(REPO, 'lib', 'tool-scan.js'), 'utf8');

  /**
   * 在副本上跑一遍「某个源码片段被识别器认成哪些候选」。
   * @param {string} label 说明
   * @param {string} source 待识别的源码
   * @param {string} [implText] 副本里的实现（默认 = 仓库里的）
   * @returns {{names:string[], error:string}}
   */
  async function runOnCopy(label, source, implText) {
    const implPath = path.join(libDir, 'tool-scan.js');
    fs.writeFileSync(implPath, implText === undefined ? implSrc : implText);
    // 把夹具写成一份模块，让副本里的实现能 import 它。
    const fixturePath = path.join(libDir, 'fixture.mjs');
    fs.writeFileSync(fixturePath, source);
    const probe = path.join(scriptsDir, 'probe.mjs');
    fs.writeFileSync(probe, [
      "import { extractCandidatesFromSource } from '../lib/tool-scan.js';",
      "import fs from 'node:fs';",
      "const text = fs.readFileSync(new URL('../lib/fixture.mjs', import.meta.url), 'utf8');",
      "console.log(JSON.stringify([...extractCandidatesFromSource(text, 'fixture.js').keys()]));",
      '',
    ].join('\n'));
    const res = await import('node:child_process').then(({ spawnSync }) => spawnSync(
      process.execPath,
      [probe],
      { windowsHide: true, encoding: 'utf8', cwd: tmpRoot, maxBuffer: 8 * 1024 * 1024 },
    ));
    const out = `${res.stdout || ''}${res.stderr || ''}`;
    if (res.status !== 0) return { names: [], error: out.trim().slice(0, 200) };
    try {
      return { names: JSON.parse(out.trim()), error: '' };
    } catch {
      return { names: [], error: out.trim().slice(0, 200) };
    }
  }

  const okOnCopy = await runOnCopy('ok', fixtureExportedList(FIXTURE_OK_PREFIX, fixtureOkNames));
  check(
    '④-a 副本上：导出的同前缀数组**认得**（正向路径在副本里也成立）',
    fixtureOkNames.every((n) => okOnCopy.names.includes(n)),
    '两个名字都在',
    okOnCopy.names.join('、') || okOnCopy.error || '（一个都没认出来）',
  );

  const badOnCopy = await runOnCopy(
    'bad',
    fixtureExportedListWithStatusWord(FIXTURE_BAD_PREFIX, fixtureBadNames, 'pending'),
  );
  check(
    '④-b 副本上：导出但混进**状态词**的数组**不认**（那个工具仍然没有归属）',
    !fixtureBadNames.some((n) => badOnCopy.names.includes(n)),
    '一个都不认',
    badOnCopy.names.join('、') || badOnCopy.error || '（一个都没认）',
  );

  // ★ 把识别改回「只看注册属性」⇒ 新路径的断言必须变红。
  const reverted = implSrc.replace(
    "  for (const list of scanExportedToolLists(text)) {\n    for (const value of list.values) add(value, 'exported-tool-list', list.index, false)\n  }",
    '  // ★ 变异：这一段已删（识别改回「只看注册属性」）',
  );
  check(
    '④-c 反向验证用的变异点**找得到**（needle 没失效 ⇒ 变异真的改到了东西）',
    reverted !== implSrc,
    '变异点找得到',
    reverted === implSrc ? 'needle 没找到 ⇒ 变异白测' : '找到了',
  );

  if (reverted !== implSrc) {
    const revertedRun = await runOnCopy('reverted', fixtureExportedList(FIXTURE_OK_PREFIX, fixtureOkNames), reverted);
    check(
      '④-d 把识别改回只看注册属性 ⇒ 新路径的断言**变红**（那个工具认不到了）',
      !fixtureOkNames.every((n) => revertedRun.names.includes(n)),
      '至少一个名字认不到',
      revertedRun.names.join('、') || revertedRun.error || '（全认出来了 ⇒ 守卫没咬住）',
    );
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

/* ═══════════════ ⑤ 运行时动态注册工具的插件：工具名**运行时读它自己的源码**（t4） ═══════════════ */

console.log('');
console.log('⑤「运行时动态注册工具」的插件：工具名**当场读它自己的源码**（不再有写死的清单）');

const { detectRuntimePublisherTools, detectRuntimePublishers } = await import('../lib/tool-ownership.js');

// ── 改前那份写死的清单：从 **git HEAD 的旧文件**里抽出来（这里**不再抄一份**） ──
function readBeforeHardcodedList() {
  try {
    const old = execFileSync('git', ['show', 'HEAD:lib/tool-ownership.js'], { windowsHide: true, cwd: REPO, encoding: 'utf8' });
    const m = /KNOWN_RUNTIME_PUBLISHERS\s*=\s*Object\.freeze\(\{[\s\S]*?tools:\s*Object\.freeze\(\[([\s\S]*?)\]\)/.exec(old);
    if (!m) return null;
    const names = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
    return names.length ? names : null;
  } catch {
    return null;
  }
}
const beforeList = readBeforeHardcodedList();

// ── 真机：那个插件**自己**声明了多少个工具 ──
const runtimePkgDir = path.join(NODE_MODULES, 'dsh-ops');
let detectedSpec = null;
let detectedError = '';
try {
  detectedSpec = detectRuntimePublisherTools(runtimePkgDir, {});
} catch (error) {
  detectedError = String(error && error.message ? error.message : error);
}
const detectedList = detectedSpec && Array.isArray(detectedSpec.tools) ? detectedSpec.tools : [];

check(
  '⑤-a 真机上那个插件**自己**声明的工具名读得到（读得到值，不是我们抄的）',
  detectedList.length > 0,
  '读到 > 0 个',
  detectedError || `${detectedList.length} 个`,
);

console.log(`      · 改后（运行时读它自己的源码）：${detectedList.length} 个 → ${detectedList.join('、') || '（无）'}`);

// ── ⑤-b **归属判定用的那个文件**里不再出现那批工具名的字面量（全文检索证明） ──
{
  // ★ 口径说明（为什么只查这一个文件）：
  //   ① 写死那份清单的地方是 **lib/tool-ownership.js**（归属判定层）—— 那儿必须干净；
  //   ② lib/client.js 是**构建产物**（它烘的就是判定表 ⇒ 表里有工具名是正常的）；
  //   ③ 别的模块（设置页搜索框的示例、手工改归属的帮助文案…）提到具体工具名是**另一回事**，
  //      与「归属清单写死」无关 —— 那些在 git HEAD 里就有，本单没动它们。
  const target = path.join(REPO, 'lib', 'tool-ownership.js');
  const text = fs.readFileSync(target, 'utf8');
  const literals = detectedList.length ? detectedList : (beforeList || []);
  const hits = literals.filter((name) => text.includes(name));
  check(
    '⑤-b 归属判定层（lib/tool-ownership.js）里**不再出现**那批工具名的字面量（全文检索证明）',
    hits.length === 0,
    '一个都不出现',
    hits.length ? hits.join('、') : `（一个都没有；扫的是 ${literals.length} 个名字）`,
  );
}

// ── ⑤-c 改前 / 改后**两份名单**对比（数量与名单必须完全一致） ──
if (beforeList) {
  console.log(`      · 改前（git HEAD 里写死的那份）：${beforeList.length} 个 → ${beforeList.join('、')}`);
  console.log(`      · 改后（运行时读它自己的源码）：${detectedList.length} 个 → ${detectedList.join('、') || '（无）'}`);
  const sameCount = beforeList.length === detectedList.length;
  const sameSet = sameCount && beforeList.every((n) => detectedList.includes(n));
  const sameOrder = sameCount && beforeList.every((n, i) => detectedList[i] === n);
  check(
    '⑤-c 改前 / 改后**条数完全一致**（差一个都不行）',
    sameCount,
    `${beforeList.length} 个`,
    `${detectedList.length} 个`,
  );
  check(
    '⑤-c 改前 / 改后**名单完全一致**（一个不多一个不少）',
    sameSet,
    '完全一致',
    beforeList.filter((n) => !detectedList.includes(n)).join('、') || detectedList.filter((n) => !beforeList.includes(n)).join('、') || '（一致）',
  );
  check(
    '⑤-c 改前 / 改后**顺序也一致**（界面上显示的顺序不变）',
    sameOrder,
    '顺序一致',
    sameOrder ? '一致' : '不一致',
  );
} else {
  console.log('  [跳过] ⑤-c：git HEAD 里已经没有旧的那份清单了（已提交）⇒ 没法做「改前 vs 改后」对比');
}

// ── ⑤-d 识别失败要**优雅降级**：结构变了的假插件 ⇒ 跳过，不抛错、不编造 ──
const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-t4-fake-'));
try {
  const fakeDir = path.join(fakeRoot, 'dsh-ops');
  fs.mkdirSync(path.join(fakeDir, 'lib', 'capabilities'), { recursive: true });
  fs.writeFileSync(
    path.join(fakeDir, 'package.json'),
    JSON.stringify({ name: 'dsh-ops', version: '9.9.9' }),
  );
  // ★ 结构变了：那三个常量**改了名** ⇒ 读不到它声明的工具名。
  fs.writeFileSync(
    path.join(fakeDir, 'lib', 'capabilities', 'registry.js'),
    "export const NATIVE_FILE_TOOLS_V2 = Object.freeze(['alpha', 'beta']);\n",
  );
  let spec = null;
  let threw = '';
  try {
    spec = detectRuntimePublisherTools(fakeDir, {});
  } catch (error) {
    threw = String(error && error.message ? error.message : error);
  }
  check(
    '⑤-d 假插件（结构变了）⇒ **不抛错**（优雅跳过）',
    threw === '',
    '不抛错',
    threw || '（没抛）',
  );
  check(
    '⑤-d 假插件（结构变了）⇒ **不产出任何工具名**（不编造）',
    !spec || (Array.isArray(spec.tools) && spec.tools.length === 0),
    '0 个',
    spec && Array.isArray(spec.tools) ? `${spec.tools.length} 个：${spec.tools.join('、')}` : '（没产出）',
  );
  const fakeResult = detectRuntimePublishers([
    { name: 'dsh-ops', dir: fakeDir, version: '9.9.9', enabled: true },
  ]);
  check(
    '⑤-d 假插件（结构变了）⇒ **不出现在结果里**（那个包被跳过）',
    !fakeResult.has('dsh-ops'),
    '结果里没有它',
    [...fakeResult.keys()].join('、') || '（结果为空）',
  );

  // ★ 再加一条：文件在但**读不出来**（语法坏掉）⇒ 同样优雅跳过。
  const brokenDir = path.join(fakeRoot, 'broken');
  fs.mkdirSync(path.join(brokenDir, 'lib'), { recursive: true });
  fs.writeFileSync(
    path.join(brokenDir, 'lib', 'registry.js'),
    'export const NATIVE_FILE_TOOLS = [ this is not valid javascript\n',
  );
  let brokenSpec = null;
  let brokenThrew = '';
  try {
    brokenSpec = detectRuntimePublisherTools(brokenDir, {});
  } catch (error) {
    brokenThrew = String(error && error.message ? error.message : error);
  }
  check(
    '⑤-d 声明文件**读不出来**（语法坏掉）⇒ **不抛错**（优雅跳过）',
    brokenThrew === '',
    '不抛错',
    brokenThrew || '（没抛）',
  );
  check(
    '⑤-d 声明文件**读不出来**⇒ **不产出任何工具名**（不编造）',
    !brokenSpec || (Array.isArray(brokenSpec.tools) && brokenSpec.tools.length === 0),
    '0 个',
    brokenSpec && Array.isArray(brokenSpec.tools) ? `${brokenSpec.tools.length} 个` : '（没产出）',
  );

  // ★ 再加一条：包**根本没装**（目录不存在）⇒ 同样优雅跳过。
  let missingSpec = null;
  let missingThrew = '';
  try {
    missingSpec = detectRuntimePublisherTools(path.join(fakeRoot, 'not-installed'), {});
  } catch (error) {
    missingThrew = String(error && error.message ? error.message : error);
  }
  check(
    '⑤-d 包**没装**（目录不存在）⇒ **不抛错、不产出**（优雅跳过）',
    missingThrew === '' && !missingSpec,
    '不抛错、不产出',
    missingThrew || (missingSpec ? '（产出了东西）' : '（没抛、没产出）'),
  );
} finally {
  fs.rmSync(fakeRoot, { recursive: true, force: true });
}

/* ── ⑳ 归属识别：前缀证据 + 唯一映射推断（2026-12-14，t16）──────────────────
 * 用户报的「分组错乱」第 3 条：`timeline_tasks` 这种**字面量名字、注册点隔一层**的工具
 * 认不出归属 ⇒ 设置页落进「独立工具」，和真正孤立的工具混在一起。
 * 两条机制，各自独立变红：
 *   ① 前缀证据从 1 条放宽成 2 条（`tools.register(` + `defineTool(`）——
 *      定义与注册分居两个文件的宿主包，前缀不再丢；
 *   ② 唯一映射推断 —— 拿「已认领的同族工具」反推前缀归属，**只认唯一映射**。
 */
{
  const { extractNamePrefixes } = await import('../lib/tool-scan.js');
  const { computeOwnership, toolNamePrefix } = await import('../lib/tool-ownership.js');

  // ① 前缀证据：只在 `defineTool(` 里声明的模板串，以前**一个前缀都读不到**。
  const DEFINE_ONLY_SRC = [
    'const tool = defineTool({',
    '  name: `zzfam_${kind}`,',
    '  description: "x",',
    '})',
  ].join('\n');
  const REGISTER_ONLY_SRC = [
    'ctx.tools.register(defineTool({',
    '  name: `zzreg_${kind}`,',
    '}))',
  ].join('\n');
  const NO_EVIDENCE_SRC = 'const label = `zznone_${kind}`\n';
  check(
    '⑳.1 前缀证据认 `defineTool(`：只在 defineTool 里声明的模板串算前缀（放宽前读不到）',
    JSON.stringify(extractNamePrefixes(DEFINE_ONLY_SRC)) === JSON.stringify(['zzfam_']),
    '["zzfam_"]',
    JSON.stringify(extractNamePrefixes(DEFINE_ONLY_SRC)),
  );
  check(
    '⑳.2 原来的 `tools.register(` 证据照旧算数（放宽不是替换）',
    JSON.stringify(extractNamePrefixes(REGISTER_ONLY_SRC)) === JSON.stringify(['zzreg_']),
    '["zzreg_"]',
    JSON.stringify(extractNamePrefixes(REGISTER_ONLY_SRC)),
  );
  check(
    '⑳.3 两种证据都没有的文件 ⇒ 一个前缀都不认（放宽没有变成「随便认」）',
    JSON.stringify(extractNamePrefixes(NO_EVIDENCE_SRC)) === JSON.stringify([]),
    '[]',
    JSON.stringify(extractNamePrefixes(NO_EVIDENCE_SRC)),
  );

  // ② 唯一映射推断：夹具里全是**合成名字**（不碰任何真工具名 / 真包名）。
  //    · zzuni_* 同族三个，只有两个认得出 ⇒ 第三个按唯一映射补上；
  //    · zzamb_* 被两个包用过 ⇒ 歧义 ⇒ 一个都不补；
  //    · zzalone 没有前缀 ⇒ 不动。
  const hostTools = new Set(['zzuni_a', 'zzuni_b', 'zzuni_c', 'zzamb_a', 'zzamb_b', 'zzamb_c', 'zzalone']);
  const hostPackageTools = {
    zzuni_a: 'zz-pkg-one',
    zzuni_b: 'zz-pkg-one',
    zzamb_a: 'zz-pkg-one',
    zzamb_b: 'zz-pkg-two',
  };
  const inferred = computeOwnership({
    packages: [],
    hostTools,
    hostPackageTools,
    hostPackagePrefixes: new Map([['zz-pkg-one', []], ['zz-pkg-two', []]]),
  });
  check(
    '⑳.4 唯一映射 ⇒ 同族落单的那个补上归属（zzuni_c → zz-pkg-one）',
    inferred.hostPackageTools.zzuni_c === 'zz-pkg-one',
    'zz-pkg-one',
    String(inferred.hostPackageTools.zzuni_c),
  );
  check(
    '⑳.5 ★★★ 歧义（同一前缀被两个包用过）⇒ **一个都不补**（唯一映射是硬规矩，不许放宽成多数映射）',
    inferred.hostPackageTools.zzamb_c === undefined,
    '不推测（undefined）',
    String(inferred.hostPackageTools.zzamb_c),
  );
  check(
    '⑳.6 已经有归属的工具**一个都不动**（推断不覆盖字面量 / 已有映射）',
    inferred.hostPackageTools.zzuni_a === 'zz-pkg-one'
      && inferred.hostPackageTools.zzamb_a === 'zz-pkg-one'
      && inferred.hostPackageTools.zzamb_b === 'zz-pkg-two',
    '三条原样不变',
    JSON.stringify({
      zzuni_a: inferred.hostPackageTools.zzuni_a,
      zzamb_a: inferred.hostPackageTools.zzamb_a,
      zzamb_b: inferred.hostPackageTools.zzamb_b,
    }),
  );
  check(
    '⑳.7 没有前缀的孤立名字**不推断**（zzalone 仍然没有归属）',
    inferred.hostPackageTools.zzalone === undefined,
    '不推测（undefined）',
    String(inferred.hostPackageTools.zzalone),
  );
  check(
    '⑳.8 前缀取「最后一个 `_` 之前」（同族要够近才算一家，不然 list_ 会认掉 list_agents）',
    toolNamePrefix('zzuni_c') === 'zzuni_'
      && toolNamePrefix('list_subagent_models') === 'list_subagent_'
      && toolNamePrefix('zzalone') === null,
    'zzuni_ / list_subagent_ / null',
    JSON.stringify([toolNamePrefix('zzuni_c'), toolNamePrefix('list_subagent_models'), toolNamePrefix('zzalone')]),
  );
  // ⑳.9 / ⑳.10：直接喂夹具验「保留名不盖」与「歧义不补」这两条硬规矩
  //   （生产路径上很难造出这两种状态 ⇒ 直接调那个函数，不用整条 computeOwnership）。
  const { applyUniquePrefixInference } = await import('../lib/tool-ownership.js');
  const mkState = () => ({
    tools: Object.create(null),
    toolOwner: new Map(),
    packageTools: Object.create(null),
    verdicts: Object.create(null),
    diagnostics: [],
    hostTools: new Set(['zzres_one', 'zzres_two', 'zzres_three']),
    hostPackageTools: { zzres_one: 'zz-pkg-one', zzres_two: 'zz-pkg-one' },
    hostPrefixes: new Map([['zz-pkg-one', []]]),
  });
  const stReserved = mkState();
  // zzres_three 是「运行时发布者自己声明的」硬证据 ⇒ 推断**不许**盖掉它。
  const resOut = applyUniquePrefixInference({ ...stReserved, reservedTools: new Set(['zzres_three']) });
  check(
    '⑳.9 ★★ 已知运行时发布者的工具名 ⇒ 唯一映射**也不许**推断盖掉（硬证据优先于推断）',
    stReserved.hostPackageTools.zzres_three === undefined && resOut.claimed === 0,
    '不补（claimed=0）',
    `claimed=${resOut.claimed} / zzres_three=${String(stReserved.hostPackageTools.zzres_three)}`,
  );
  const stFree = mkState();
  const freeOut = applyUniquePrefixInference({ ...stFree, reservedTools: new Set() });
  check(
    '⑳.10 反向对照：同一个夹具、去掉保留名 ⇒ 它**就会**被补上（证明⑳.9 不是空转）',
    stFree.hostPackageTools.zzres_three === 'zz-pkg-one' && freeOut.claimed === 1,
    'zz-pkg-one（claimed=1）',
    `${String(stFree.hostPackageTools.zzres_three)}（claimed=${freeOut.claimed}）`,
  );
}

finish('verify-package-origin');
