#!/usr/bin/env node
/**
 * verify-host-table-epoch.mjs —— 宿主工具表「纪元口径」自检（只读，不改任何东西）
 *
 * 为什么有这个脚本：`readHostToolRegistry` 要从会话存档里挑出**宿主当前真的注册了**
 * 哪些工具。这件事有三个坑，每一个都会让「本该常驻的工具」从归属映射里消失：
 *
 *   ① 窗口里最新的一份请求头**可能是子代理的窄表**（实测只有 9 个工具），
 *      拿它当权威 ⇒ dsh-goal-contract / dsh-autorestart 的 19 个常驻工具全没。
 *   ② 上一个宿主纪元的表**工具更多**（实测 90 / 216 个，里面还有已注销的
 *      goal_ack / goal_contract_claim），拿它当权威 ⇒ 老工具回来。
 *   ③ 窗口里**一个主代理会话都没有**（只有子代理跑过）⇒ 没有可信的表，
 *      必须**报错并拒绝采信**，不许拿窄表顶上、也不许静默。
 *
 * 这个脚本**造假的会话存档**（假的只是存档，代码路径是真的），
 * 然后走真正的 `readHostToolRegistry` → `computeOwnership`，逐个场景断言。
 *
 * 用法：node scripts/verify-host-table-epoch.mjs
 * 退出码：0 = 全部通过；1 = 有断言没过（会打印是哪一条）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readHostToolRegistry, scanPackageToolNames } from '../lib/tool-scan.js';
import { computeOwnership, detectRuntimePublishers, KNOWN_RUNTIME_PUBLISHERS, locateProfileDir } from '../lib/tool-ownership.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-host-table-epoch.mjs' });


const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * DSH 根目录：环境变量优先，否则「当前用户的家目录/.dsh」。
 * ★ 不写死本机路径（插件要发市场，别人装上必须照样能跑）。
 */
function dshHome() {
  const fromEnv = (process.env.DSH_HOME || '').trim();
  return fromEnv || path.join(os.homedir(), '.dsh');
}

/**
 * 读真会话存档用的根目录：环境变量指的那个 home 下面**有 sessions** 才用它；
 * 没有就退回家目录下的 .dsh（真机存档就在那儿）——
 * 这样「换个临时 DSH_HOME 跑」也不会因为没带存档而误判。
 */
function sessionHome() {
  const fromEnv = (process.env.DSH_HOME || '').trim();
  const fallback = path.join(os.homedir(), '.dsh');
  if (fromEnv && fs.existsSync(path.join(fromEnv, 'sessions'))) return fromEnv;
  if (fs.existsSync(path.join(fallback, 'sessions'))) return fallback;
  return fromEnv || fallback;
}

/**
 * 装着那几个包的 profile 的 node_modules 在哪儿。
 * 依次试：lib/tool-ownership.js 的 locateProfileDir()（它已经会按
 * DSH_PROFILE/DSH_HOME/软链去找）→ DSH_HOME 下的 profile → 家目录下的 profile。
 * ★ 同样不写死「哪台机器的哪个 profile」。
 * ★ 判据是「那几个包都在那儿」而不是「目录存在」——
 *   （一台机器上有好几个 profile，只有一个装着这几个包。）
 */
function nodeModulesDir() {
  const profile = (process.env.DSH_PROFILE || '').trim() || 'desktop';
  const candidates = [];
  const located = locateProfileDir();
  if (located && located.nodeModules) candidates.push(located.nodeModules);
  candidates.push(path.join(dshHome(), 'profiles', profile, 'node_modules'));
  candidates.push(path.join(os.homedir(), '.dsh', 'profiles', profile, 'node_modules'));
  let fallback = candidates[0];
  for (const candidate of candidates) {
    try { if (!fs.existsSync(candidate)) continue; } catch { continue; }
    if (!fallback) fallback = candidate;
    const hasAll = PKGS.every((name) => fs.existsSync(path.join(candidate, name, 'package.json')));
    if (hasAll) return candidate;
  }
  return fallback;
}

const PKGS = ['dsh-goal-contract', 'dsh-ops', 'dsh-autorestart', 'dsh-mnemon'];
const NM = nodeModulesDir();

let pass = 0;
let fail = 0;
const check = (ok, label, detail) => {
  console.log((ok ? '  [过] ' : '  [不过] ') + label + (detail ? ' —— ' + detail : ''));
  if (ok) pass += 1; else fail += 1;
};

// ★ 这两个路径都是**推出来的**（环境变量 / 家目录 / lib 里的定位器），
//   不写死本机路径 ⇒ 换台机器、换个 profile 同样成立。
console.log('  [信息] profile 的 node_modules：' + NM);
console.log('  [信息] 读真会话存档用的 DSH 根目录：' + sessionHome());

// ---------------------------------------------------------------- 造假存档
let seq = 0;
function writeSession(root, sessionId, tools, opts = {}) {
  const dir = path.join(root, 'sessions', 'fake-project', sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const lines = [];
  const push = (type, data, time) => {
    seq += 1;
    lines.push(JSON.stringify({ type, seq, time, data }));
  };
  push('session', { sessionId, version: 4 }, opts.at || Date.now());
  if (opts.subagent) {
    // 子代理开的会话：事件流里有 subagent/descriptor（provider:'spawn'）
    push('subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'fake' }, opts.at || Date.now());
  }
  if (tools && tools.length) {
    push('request/header', { header: { tools: tools.map((name) => ({ name })) } }, opts.at || Date.now());
  }
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), lines.join('\n') + '\n', 'utf8');
}

// 工具名宇宙：主代理的核心工具 + 子代理才有的工具 + 纪元标记工具
const core = (n) => Array.from({ length: n }, (_, i) => 'core_tool_' + String(i).padStart(3, '0'));
const subOnly = (n) => Array.from({ length: n }, (_, i) => 'sub_only_tool_' + String(i).padStart(2, '0'));
const oldEpoch = (n) => Array.from({ length: n }, (_, i) => 'old_epoch_tool_' + String(i).padStart(3, '0'));

function freshRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-epoch-check-'));
}
function readRegistry(root) {
  return readHostToolRegistry({ dshHome: root, lookbackHours: 72, maxSessionFiles: 120 });
}

// ================================================================ T4
// 窗口里只有子代理的窄表（主代理表不在窗口内）⇒ 必须报错 + 拒绝采信
{
  console.log('\n【T4】窗口里只有窄表（主代理表不在窗口内）');
  const root = freshRoot();
  writeSession(root, 'sub-1', subOnly(9), { subagent: true, at: Date.now() - 1000 });
  writeSession(root, 'sub-2', subOnly(9), { subagent: true, at: Date.now() - 2000 });
  const r = readRegistry(root);
  console.log('  权威表 =', r.authority ? r.authority.count : '(无)', '| 主代理会话 =', r.mainSessions,
    '| 子代理会话 =', r.subSessions, '| noMainTable =', r.noMainTable);
  check(r.noMainTable === true, '识别出「窗口里没有主代理会话」', 'noMainTable=' + r.noMainTable);
  check(r.authority === null, '不给窄表兜底（authority 为空）', 'authority=' + (r.authority ? r.authority.count : 'null'));
  // 走归属这一侧：必须报 error，而且**不过滤**（宁可多算，别把常驻工具弄丢）
  const own = computeOwnership({ packages: fakePackages(), hostTools: r.names, hostRegistry: r });
  const errs = own.diagnostics.filter((d) => d.level === 'error');
  check(errs.length > 0, '报 error（不是 warn）', errs.map((d) => d.message).join(' | ').slice(0, 120));
  check(own.stats.hostTableRejected === true, '标记「宿主表被拒绝采信」');
  check(Object.keys(own.tools).length > 0, '没有把工具全部丢掉（宁可多算）', '归属条数=' + Object.keys(own.tools).length);
  fs.rmSync(root, { recursive: true, force: true });
}

// ================================================================ T7 / T8
// 主代理表 + 子代理表（子代理那份更大 / 恰好等于 1/3）⇒ 权威表必须是**主代理**那份
for (const tc of [
  { id: 'T7', main: 30, sub: 20, desc: '子代理表 20 ≥ 30/3（旧口径会把它当锚点）' },
  { id: 'T8', main: 27, sub: 9, desc: '子代理表 9 恰好 = 27/3（旧口径也会当锚点）' },
]) {
  console.log('\n【' + tc.id + '】主代理 ' + tc.main + ' 个 + 子代理 ' + tc.sub + ' 个 —— ' + tc.desc);
  const root = freshRoot();
  const mainTools = core(tc.main);
  const subTools = subOnly(tc.sub);
  writeSession(root, 'sub-latest', subTools, { subagent: true, at: Date.now() - 1000 });
  writeSession(root, 'main-older', mainTools, { at: Date.now() - 5000 });
  const r = readRegistry(root);
  console.log('  权威表 =', r.authority ? r.authority.count : '(无)', '| 主代理会话 =', r.mainSessions,
    '| 子代理会话 =', r.subSessions, '| narrowSuspect =', JSON.stringify(r.narrowSuspect));
  check(r.authority !== null && r.authority.count === tc.main,
    '权威表 = 主代理那份（' + tc.main + ' 个），不是子代理那份', 'authority=' + (r.authority ? r.authority.count : 'null'));
  const hasSubOnly = r.authority ? r.authority.names.some((n) => n.startsWith('sub_only_tool_')) : false;
  check(hasSubOnly === false, '权威表里没有子代理专属工具', 'hasSubOnly=' + hasSubOnly);
  fs.rmSync(root, { recursive: true, force: true });
}

// ================================================================ T9 / T10
// 当前纪元（最新、窄）+ 上一个纪元（更旧、工具更多、含已注销老工具）
// ⇒ 权威表必须落在**当前纪元**，老工具不许回来
for (const tc of [
  { id: 'T9', cur: 20, old: 90 },
  { id: 'T10', cur: 48, old: 216 },
]) {
  console.log('\n【' + tc.id + '】当前纪元 ' + tc.cur + ' 个（最新）+ 上一纪元 ' + tc.old + ' 个（含老工具）');
  const root = freshRoot();
  const curTools = core(tc.cur);
  const oldTools = [...core(tc.cur), ...oldEpoch(tc.old - tc.cur)];
  writeSession(root, 'main-current', curTools, { at: Date.now() - 1000 });
  writeSession(root, 'main-old-epoch', oldTools, { at: Date.now() - 600000 });
  const r = readRegistry(root);
  const names = r.authority ? r.authority.names : [];
  const old = names.filter((n) => n.startsWith('old_epoch_tool_'));
  console.log('  权威表 =', r.authority ? r.authority.count : '(无)', '| 纪元数 =', r.epochCount,
    '| 权威表里的老工具 =', old.length);
  check(r.authority !== null && r.authority.count === tc.cur,
    '权威表落在当前纪元（' + tc.cur + ' 个）', 'authority=' + (r.authority ? r.authority.count : 'null'));
  check(old.length === 0, '老工具没有回来', 'oldEpochTools=' + old.length);
  fs.rmSync(root, { recursive: true, force: true });
}

// ================================================================ T11
// 边界：**恰好 3.00×** 的超集应当**留在同一纪元**（守卫是「宽差不超过 3 倍」）。
// 这条断言是 2026-12-02 那次漏检的直接原因：守卫写成了 `ref.count`（Set 没有
// .count ⇒ undefined ⇒ NaN ⇒ 恒 false），于是「更宽的超集」一律被当成另一个纪元。
for (const tc of [
  { id: 'T11a', cur: 40, old: 120 },   // 恰好 3.00×
  { id: 'T11b', cur: 60, old: 180 },   // 恰好 3.00×
  { id: 'T11c', cur: 50, old: 151 },   // 3.02×（超过 3 倍 ⇒ 另一个纪元）
]) {
  console.log('\n【' + tc.id + '】当前纪元 ' + tc.cur + ' 个（最新）+ 上一纪元 ' + tc.old
    + ' 个（超集，' + (tc.old / tc.cur).toFixed(2) + '×）');
  const root = freshRoot();
  const curTools = core(tc.cur);
  const oldTools = [...core(tc.cur), ...oldEpoch(tc.old - tc.cur)];
  writeSession(root, 'main-current', curTools, { at: Date.now() - 1000 });
  writeSession(root, 'main-old-epoch', oldTools, { at: Date.now() - 600000 });
  const r = readRegistry(root);
  console.log('  权威表 =', r.authority ? r.authority.count : '(无)', '| 纪元数 =', r.epochCount);
  const expectSameEpoch = tc.old / tc.cur <= 3;
  check(r.epochCount === (expectSameEpoch ? 1 : 2),
    (expectSameEpoch ? '恰好/未超 3 倍 ⇒ 同一纪元' : '超过 3 倍 ⇒ 另一个纪元'),
    '纪元数=' + r.epochCount + '（期望 ' + (expectSameEpoch ? 1 : 2) + '）');
  fs.rmSync(root, { recursive: true, force: true });
}

// ================================================================ 真机
// 真机会话存档 + 四个包：归属集合必须 == 「候选 ∩ 宿主权威表」
{
  console.log('\n【真机】读真会话存档 + 四个真包');
  const r = readRegistry(sessionHome());
  console.log('  权威表 =', r.authority ? r.authority.count : '(无)', '| 主代理会话 =', r.mainSessions,
    '| 子代理会话 =', r.subSessions, '| 纪元数 =', r.epochCount, '| globalMax =', r.globalMax);
  check(r.authority !== null && r.authority.count > 0, '从真存档里挑出了权威表');
  const packages = fakePackages();
  const own = computeOwnership({ packages, hostTools: r.names, hostRegistry: r });
  for (const pkg of packages) {
    const attributed = new Set(own.packageTools[pkg.name] || []);
    const res = scanPackageToolNames(pkg.dir, JSON.parse(fs.readFileSync(path.join(pkg.dir, 'package.json'), 'utf8')), {
      hostTools: r.names,
    });
    const expected = new Set((res.tools || []).filter((n) => r.names.has(n)));
    if (expected.size === 0 && attributed.size > 0) {
      // 这个包**源码里没有工具名字面量**（dsh-ops 的名字是运行时拼的），
      // 归属里的工具来自静态兜底表 ⇒ 只能断言「兜底出来的工具确实在宿主表里」。
      // ★ 2026-12-03（用户拍板）：dsh-ops 这类插件的工具名是**运行时拼**的，
      //   宿主权威表里本来就没有它们。所以「没凭空造」的口径放宽成：
      //   要么在权威表里，**要么在 KNOWN_RUNTIME_PUBLISHERS 里登记过来源**。
      //   没登记的照样抓——这条断言依然是「不许乱造」的闸，只是承认已知例外。
      // ★ 「已知运行时发布者」用 **detectRuntimePublishers(packages)** 现算：
      //   它读的是**每个包自己的源码**（包目录我们已经自己定位好了），
      //   不依赖「从 DSH_HOME 里再找一遍 profile」⇒ 换个临时 DSH_HOME 跑也认得出 dsh-ops。
      //   KNOWN_RUNTIME_PUBLISHERS 那份是按 profile 反查的（profile 找不到就空）⇒ 只当兜底。
      const detected = detectRuntimePublishers(packages);
      const knownRuntime = new Set([
        ...[...detected.values()].flatMap((spec) => spec.tools || []),
        ...Object.values(KNOWN_RUNTIME_PUBLISHERS).flatMap((spec) => spec.tools || []),
      ]);
      const allInHost = [...attributed].every((n) => r.names.has(n) || knownRuntime.has(n));
      check(allInHost, pkg.name + ' 的兜底工具全都在宿主权威表里、或在已登记的运行时发布者清单里（没凭空造）',
        '归属 ' + attributed.size + ' 个');
    } else {
      const same = attributed.size === expected.size && [...attributed].every((n) => expected.has(n));
      check(same, pkg.name + ' 的归属集合 == 候选 ∩ 宿主权威表',
        '归属 ' + attributed.size + ' / 期望 ' + expected.size);
    }
  }
  const goal = new Set(own.packageTools['dsh-goal-contract'] || []);
  for (const dead of ['goal_ack', 'goal_contract_claim']) {
    check(!goal.has(dead), 'dsh-goal-contract 的归属里没有 ' + dead);
  }
}

// ---------------------------------------------------------------- 工具
function fakePackages() {
  return PKGS.map((p) => {
    const dir = path.join(NM, p);
    const pkgFile = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgFile)) {
      // ★ 找不到就说清楚是「哪个路径下没有哪个包」——不许抛一堆 ENOENT 让人猜。
      throw new Error(
        '找不到包 ' + p + '（期望在 ' + dir + '）\n'
        + '  ⇒ 本机 profile 的 node_modules 不在这儿。\n'
        + '  ⇒ 装本插件的 profile 由 DSH_PROFILE / DSH_HOME 决定（没设就用家目录下的 .dsh/profiles）。\n'
        + '  ⇒ 请在装了本插件的那个 profile 里跑这条自检，或先把 DSH_HOME/DSH_PROFILE 指过去。',
      );
    }
    return {
      name: p,
      dir,
      version: JSON.parse(fs.readFileSync(pkgFile, 'utf8')).version,
      enabled: true,
    };
  });
}

console.log('\n结论：' + (fail === 0 ? 'PASS（' + pass + ' 条断言全过）' : 'FAIL（' + fail + ' 条不过 / 共 ' + (pass + fail) + ' 条）'));
process.exit(fail === 0 ? 0 : 1);
