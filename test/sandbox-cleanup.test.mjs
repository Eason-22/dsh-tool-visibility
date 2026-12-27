#!/usr/bin/env node
/**
 * test/sandbox-cleanup.test.mjs —— 本插件测试夹具的临时落点与回收回归。
 *
 * 证明什么：
 *   ① 本测试在模块顶层创建的一次性临时夹具（临时 HOME / 配置目录）落在
 *      本轮 DSH 专用沙箱根的 os-temp/ 里，不在系统共享 Temp 顶层；
 *   ② 本插件测试/验证脚本用的「正常退出 / 断言失败 / 超时信号」三条退出路径，
 *      都把整轮运行根回收干净（父进程用本仓 vendored 副本导出的 assertRunRootGone 核对，
 *      不另写一套「路径在不在」的比较器）；
 *   ③ 探针故意不手动删夹具 —— 回收只能来自共享守卫，不能靠某个脚本记得 rm。
 *   ④ scripts/lib/isolation.mjs 的 tmpRoot() 同样只认有效 DSH_SANDBOX_ROOT：
 *      无沙箱 / 非法值一律显式拒绝且不建任何目录（绝不回退 os.tmpdir）；有沙箱只返回本轮根内路径。
 *   ⑤ lib/policy.js 的运行期临时目录 dt-protect-* 是明确受审的生产例外（不在 lib 里塞开发沙箱依赖）：
 *      在共享沙箱里真实调用 loadProtectedTools() 成功走完该路径后，os-temp 里 dt-protect-* 0 残留、真实用户 Temp 顶层 0 新增。
 *   ⑥ 元级覆盖守卫（scripts/check-sandbox-coverage.mjs）纳入 lib 运行期例外审计与全部注册 worktrees 审计：
 *      主树与所有通过审计的已注册 worktree 通过（具体清单只作信息性输出，不写成断言）；--selftest 在沙箱临时副本里对植入裸写、禁用回收、
 *      从旧分支重新 git worktree add 出来的陈旧副本逐项实读「CLI exit≠0 且点名」；子进程退出后不留任何自有运行根/临时 worktree。
 *
 * 退出码：0 = 全部通过；1 = 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  SCRATCH_ROOT,
  assertNoNewSystemTempEntries,
  assertRunRootGone,
  createSandbox,
  isSandboxRoot,
  snapshotSystemTempTopLevel,
} from './support/dsh-test-sandbox/index.mjs';
import { cleanupIsolatedHome, createIsolatedHome, tmpRoot } from '../scripts/lib/isolation.mjs';

// 必须在创建任何临时目录之前接入共享沙箱（只改 TEMP/TMP/TMPDIR；HOME/DSH_HOME 保持真实值）。
const ORIGINAL_DSH_HOME = process.env.DSH_HOME;
const ORIGINAL_USERPROFILE = process.env.USERPROFILE;
const ORIGINAL_HOME = process.env.HOME;
const sandbox = createSandbox({ owner: 'dsh-tool-visibility', label: 'test/sandbox-cleanup.test.mjs' });

const here = path.dirname(fileURLToPath(import.meta.url));
const probe = path.join(here, 'fixtures', 'sandbox-cleanup-probe.mjs');

let failures = 0;
let checks = 0;
function check(name, ok, detail = '') {
  checks += 1;
  if (ok) {
    console.log(`  [过] ${name}`);
  } else {
    failures += 1;
    console.log(`  [不过] ${name}${detail ? ` —— ${detail}` : ''}`);
  }
}

/** 夹具（临时 HOME + 临时配置目录）故意留在沙箱里不手删，交给退出时的统一守卫整根回收。 */
const ownHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-cleanup-home-'));
const ownConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-cleanup-config-'));
fs.writeFileSync(path.join(ownHome, 'profile.json'), '{}', 'utf8');
fs.writeFileSync(path.join(ownConfig, 'settings.json'), '{}', 'utf8');

function isInsideSandboxTemp(dir) {
  const base = path.resolve(sandbox.tempDir);
  const resolved = path.resolve(dir);
  return resolved === base || resolved.startsWith(`${base}${path.sep}`);
}

try {
  console.log('test/sandbox-cleanup.test.mjs：一次性临时夹具只落本轮 DSH 沙箱，三条退出路径都整根回收');
  check('本轮运行根是合法的 DSH 自有沙箱根', isSandboxRoot(sandbox.root) && sandbox.root.startsWith(path.resolve(SCRATCH_ROOT)),
    sandbox.root);
  check('模块顶层创建的临时 HOME 落在本轮沙箱 os-temp 内', isInsideSandboxTemp(ownHome), ownHome);
  check('模块顶层创建的临时配置目录落在本轮沙箱 os-temp 内', isInsideSandboxTemp(ownConfig), ownConfig);
  check('默认沙箱不改 DSH_HOME / HOME / USERPROFILE（真实 DSH_HOME 对照不空转）',
    process.env.DSH_HOME === ORIGINAL_DSH_HOME
    && process.env.USERPROFILE === ORIGINAL_USERPROFILE
    && process.env.HOME === ORIGINAL_HOME);

  // ── tmpRoot：有合法沙箱只返回本轮根内路径；缺失/非法一律拒绝且不回落系统共享 Temp ──
  check('有沙箱：tmpRoot() 只返回本轮运行根内的 os-temp', path.resolve(tmpRoot()) === path.resolve(sandbox.tempDir), tmpRoot());
  const decoyTemp = path.join(sandbox.stateDir, 'decoy-temp');
  check('有沙箱：tmpRoot 忽略 TEMP/TMP/TMPDIR 诱饵，仍只返回本轮根内路径',
    path.resolve(tmpRoot({ ...process.env, TEMP: decoyTemp, TMP: decoyTemp, TMPDIR: decoyTemp })) === path.resolve(sandbox.tempDir));

  let missingCode = '';
  let missingMessage = '';
  try {
    tmpRoot({});
  } catch (error) {
    missingCode = error.code || '';
    missingMessage = error.message || '';
  }
  check('缺 DSH_SANDBOX_ROOT：tmpRoot 显式报错 ERR_TMP_ROOT_NO_SANDBOX（不回退）',
    missingCode === 'ERR_TMP_ROOT_NO_SANDBOX' && /DSH_SANDBOX_ROOT/.test(missingMessage), `${missingCode} ${missingMessage}`);

  const invalidRoots = [
    ['相对路径', 'relative/not-a-run-root'],
    ['草稿区内但运行根形状非法', path.join(sandbox.tempDir, 'not-a-run-root')],
    ['草稿区外绝对路径', path.join(path.parse(sandbox.root).root, 'Windows', 'Temp')],
  ];
  for (const [label, value] of invalidRoots) {
    let code = '';
    let message = '';
    try {
      tmpRoot({ DSH_SANDBOX_ROOT: value });
    } catch (error) {
      code = error.code || '';
      message = error.message || '';
    }
    check(`非法 DSH_SANDBOX_ROOT（${label}）：tmpRoot 显式报错 ERR_TMP_ROOT_BAD_SANDBOX`,
      code === 'ERR_TMP_ROOT_BAD_SANDBOX' && /DSH_SANDBOX_ROOT/.test(message), `${code} ${message}`);
  }

  // 真正无沙箱的子进程：不给 DSH_SANDBOX_ROOT，并把 TEMP/TMP/TMPDIR 指向可观测诱饵目录。
  // tmpRoot（含传入 process.env）与 createIsolatedHome 都必须拒绝，诱饵目录里一个条目都不许多。
  const canary = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-nosandbox-canary-'));
  const isolationFile = path.join(here, '..', 'scripts', 'lib', 'isolation.mjs');
  const childCode = [
    "import path from 'node:path';",
    `import { tmpRoot, createIsolatedHome } from ${JSON.stringify(pathToFileURL(isolationFile).href)};`,
    'const codes = [];',
    "const attempt = (fn) => { try { const value = fn(); codes.push('UNEXPECTED_OK:' + String(value)); } catch (error) { codes.push(String(error && error.code || 'NO_CODE')); } };",
    'attempt(() => tmpRoot({}));',
    'attempt(() => tmpRoot(process.env));',
    "attempt(() => tmpRoot({ DSH_SANDBOX_ROOT: 'relative/not-a-run-root' }));",
    "attempt(() => createIsolatedHome({ home: path.join(process.env.TEMP, 'fake-real-home'), copyProduction: false }));",
    "const expected = ['ERR_TMP_ROOT_NO_SANDBOX', 'ERR_TMP_ROOT_NO_SANDBOX', 'ERR_TMP_ROOT_BAD_SANDBOX', 'ERR_TMP_ROOT_NO_SANDBOX'];",
    "if (JSON.stringify(codes) !== JSON.stringify(expected)) { process.stderr.write('UNEXPECTED ' + JSON.stringify(codes) + '\\n'); process.exit(2); }",
    "process.stdout.write('NO_SANDBOX_REJECTED ' + codes.length + '\\n');",
  ].join('\n');
  const childEnv = { ...process.env, TEMP: canary, TMP: canary, TMPDIR: canary };
  delete childEnv.DSH_SANDBOX_ROOT;
  delete childEnv.DSH_TEST_SANDBOX_VENDOR_URL;
  const noSandbox = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
    encoding: 'utf8', windowsHide: true, timeout: 60000, env: childEnv,
  });
  const noSandboxOut = `${noSandbox.stdout ?? ''}${noSandbox.stderr ?? ''}`;
  check('无沙箱子进程：tmpRoot（含传入 process.env）与 createIsolatedHome 全部显式拒绝',
    noSandbox.status === 0 && /NO_SANDBOX_REJECTED 4/.test(noSandboxOut), `status=${noSandbox.status} ${noSandboxOut.slice(0, 300)}`);
  check('无沙箱子进程：拒绝后没有创建任何目录（诱饵目录仍为空）',
    fs.readdirSync(canary).length === 0, fs.readdirSync(canary).join(', '));

  // ── createIsolatedHome：有合法沙箱时照常工作，隔离 home 建在本轮运行根内、清理后消失 ──
  const isolated = createIsolatedHome({
    home: path.join(sandbox.stateDir, 'fake-real-home'),
    label: 'dtv-cleanup-iso',
    copyProduction: false,
  });
  check('有沙箱：createIsolatedHome 把本轮隔离 home 建在本轮运行根内', isInsideSandboxTemp(isolated.root), isolated.root);
  cleanupIsolatedHome(isolated);
  check('有沙箱：cleanupIsolatedHome 后隔离 home 目录已删除', !fs.existsSync(isolated.root), isolated.root);

  const cases = [
    { scenario: 'normal', label: '正常退出（exit 0）', code: 0 },
    { scenario: 'assertion-failure', label: '断言失败（未捕获异常）', code: 1 },
    { scenario: 'timeout-signal', label: '超时信号（SIGTERM 守卫）', code: 143 },
  ];

  for (const item of cases) {
    const run = spawnSync(process.execPath, [probe, item.scenario], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60000,
    });
    const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
    const rootMatch = /^PROBE_ROOT (.+)$/m.exec(out);
    const root = rootMatch ? rootMatch[1].trim() : '';
    check(`${item.label}：探针创建了自己的合法运行根`, Boolean(root) && isSandboxRoot(root) && root.startsWith(path.resolve(SCRATCH_ROOT)),
      root || out.slice(0, 200));
    check(`${item.label}：探针的临时 HOME/配置夹具都在它的 os-temp 内`, /^PROBE_FIXTURES_INSIDE true$/m.test(out));
    check(`${item.label}：退出码符合预期（${item.code}）`, run.status === item.code, `实际 ${run.status}${run.error ? `（${run.error.message}）` : ''}`);
    let gone = false;
    let goneDetail = '';
    if (root) {
      try {
        assertRunRootGone(root);
        gone = true;
      } catch (error) {
        goneDetail = `${error.code || ''} ${error.message}`;
      }
    }
    check(`${item.label}：整轮运行根已回收（assertRunRootGone）`, gone, goneDetail);
  }

  // ── ⑤ lib/policy.js 受审运行期临时目录：在共享沙箱里真实调用 loadProtectedTools（不是桩），清后 0 残留、真实 Temp 0 新增 ──
  const policyTempBefore = snapshotSystemTempTopLevel();
  const osTempRoot = os.tmpdir();
  const protectEntriesBefore = fs.readdirSync(osTempRoot).filter((name) => name.startsWith('dt-protect-'));
  let protectedTools = null;
  let protectedToolsError = '';
  try {
    const policyModule = await import('../lib/policy.js');
    protectedTools = await policyModule.loadProtectedTools();
  } catch (error) {
    protectedToolsError = `${error && error.stack ? error.stack : error}`;
  }
  const protectEntriesAfter = fs.readdirSync(osTempRoot).filter((name) => name.startsWith('dt-protect-'));
  check('lib/policy loadProtectedTools 在真实环境下成功返回受保护集合（确实走到运行期临时目录路径，不是早退错误）',
    !protectedToolsError && Boolean(protectedTools) && !protectedTools.error && protectedTools.tools instanceof Set && protectedTools.tools.size > 0,
    protectedToolsError || (protectedTools && protectedTools.error) || 'empty result');
  check('lib/policy 受审运行期临时目录 dt-protect-*：调用前后沙箱 os-temp 均 0 残留',
    protectEntriesBefore.length === 0 && protectEntriesAfter.length === 0,
    `before=${JSON.stringify(protectEntriesBefore)} after=${JSON.stringify(protectEntriesAfter)}`);
  let policyRealTempClean = false;
  let policyRealTempDetail = '';
  try {
    assertNoNewSystemTempEntries(policyTempBefore);
    policyRealTempClean = true;
  } catch (error) {
    policyRealTempDetail = error.message;
  }
  check('lib/policy 运行期临时目录没有写到真实用户 Temp：顶层新增 0', policyRealTempClean, policyRealTempDetail);

  // ── ⑥ 元级覆盖守卫：真仓（入口 + lib + 全部注册 worktrees）+ 内存/磁盘负例（含真实临时 git 仓库/旧分支 worktree） ──
  const guardScript = path.join(here, '..', 'scripts', 'check-sandbox-coverage.mjs');
  const runsDir = path.join(SCRATCH_ROOT, 'test-runs', 'dsh-tool-visibility');
  const ownRunName = path.basename(sandbox.root);
  const listOtherOwnRuns = () => {
    try {
      return fs.readdirSync(runsDir).filter((name) => name !== ownRunName).sort();
    } catch {
      return [];
    }
  };
  const guardRunsBefore = listOtherOwnRuns();
  const guardRun = spawnSync(process.execPath, [guardScript, '--selftest'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 240000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const guardOut = `${guardRun.stdout ?? ''}${guardRun.stderr ?? ''}`;
  const guardRunsAfter = listOtherOwnRuns();
  check('元级覆盖守卫 --selftest 整体通过（真仓入口+lib+注册 worktrees 审计，及内存/磁盘负例）', guardRun.status === 0,
    `status=${guardRun.status} 尾部=${guardOut.split(/\r?\n/).slice(-6).join(' | ').slice(0, 500)}`);
  const libSummary = /lib 运行期审计：扫描 (\d+) 个文件；创建点 (\d+) 个；受审例外 (\d+) 个；违规 0 个/.exec(guardOut);
  const libExceptionLine = /受审例外：lib\/policy\.js:\d+ \[mkdtempSync\] 前缀 dt-protect-，finally 内 fs\.rmSync\(tmpDir, \{ recursive: true, force: true \}\) 整根回收/.test(guardOut);
  check('覆盖守卫如实列出并审过 lib/policy.js 的运行期 mkdtemp 例外（受审例外 ≥1 个、仍点名 dt-protect- 例外行；不是静默漏报）',
    Boolean(libSummary) && Number(libSummary[3]) >= 1 && libExceptionLine,
    guardOut.split(/\r?\n/).filter((line) => line.includes('lib 运行期审计') || line.includes('受审例外：')).join(' | ').slice(0, 400));
  const worktreeAuditSection = (/注册 worktrees 审计（git worktree list --porcelain）：共 \d+ 个（主树 1 \+ 其他注册 \d+）[\s\S]*?注册 worktrees 违规：\d+ 个/.exec(guardOut) || [''])[0];
  const listedWorktreeLines = worktreeAuditSection.split(/\r?\n/).filter((line) => /worktree/.test(line) && !/^注册 worktrees (?:审计|违规)/.test(line.trim()));
  const everyListedWorktreePassOrSkip = listedWorktreeLines.every((line) => /^\s*(?:\[过\]|·\s*\[跳过\])/.test(line));
  check('覆盖守卫审计全部注册 worktrees：违规 0 个，且输出里列出的每个 worktree 都是 [过] 或 [跳过]（不依赖本机注册数量/名字）',
    Boolean(worktreeAuditSection)
    && /注册 worktrees 违规：0 个/.test(worktreeAuditSection)
    && everyListedWorktreePassOrSkip,
    `审计段=${Boolean(worktreeAuditSection)} 违规0=${/注册 worktrees 违规：0 个/.test(worktreeAuditSection)} 列出=${listedWorktreeLines.length} 每行过或跳过=${everyListedWorktreePassOrSkip} ${listedWorktreeLines.slice(0, 4).join(' | ').slice(0, 300)}`);
  // 信息性输出（不参与任何 check）：具体注册了哪些 worktree 随机器/时间变化，只打印给人看。
  console.log(`  [信息] 覆盖守卫本轮枚举到的其他注册 worktree（${listedWorktreeLines.length} 个；不参与断言）：${listedWorktreeLines.length ? listedWorktreeLines.map((line) => line.trim()).join(' || ') : '（无，仅主树）'}`);
  const pureMatch = /内建负例自测（内存变异）：(\d+)\/(\d+) 被正确处理/.exec(guardOut);
  const diskMatch = /磁盘负例自测（临时副本上跑真实 CLI）：(\d+)\/(\d+) 被正确处理/.exec(guardOut);
  check('覆盖守卫负例实读：内存与磁盘负例全部过，且同名空桩 / named-import tmpdir+mkdirSync / 植入 lib 裸写 / 禁用回收 / 退回旧分支 worktree 均实读 exit≠0 并点名',
    Boolean(pureMatch) && Number(pureMatch[2]) >= 18 && pureMatch[1] === pureMatch[2]
    && Boolean(diskMatch) && Number(diskMatch[2]) >= 18 && diskMatch[1] === diskMatch[2]
    && /\[过\] 植入同名空桩：[^\n]*⇒ CLI exit≠0/.test(guardOut)
    && /\[过\] 实际 API 面（磁盘）：[^\n]*import \{ tmpdir \} \+ fs\.mkdirSync[^\n]*⇒ CLI exit≠0/.test(guardOut)
    && /\[过\] 植入裸写：副本 lib\/policy\.js 追加未登记[^\n]*⇒ CLI exit≠0/.test(guardOut)
    && /\[过\] 禁用回收：删掉副本 lib\/policy\.js 受审调用的 finally rmSync[^\n]*⇒ CLI exit≠0/.test(guardOut)
    && /\[过\] 退回旧副本：从旧 branch 重新创建的注册 worktree ⇒ CLI exit≠0/.test(guardOut),
    `内存=${pureMatch ? `${pureMatch[1]}/${pureMatch[2]}` : '无'} 磁盘=${diskMatch ? `${diskMatch[1]}/${diskMatch[2]}` : '无'}`);
  check('覆盖守卫 --selftest 自测中的临时注册 worktree/运行根未残留（dsh-tool-visibility 自有运行根在子进程结束后无新增残留）',
    JSON.stringify(guardRunsBefore) === JSON.stringify(guardRunsAfter),
    `before=${guardRunsBefore.length} after=${guardRunsAfter.length} added=${JSON.stringify(guardRunsAfter.filter((name) => !guardRunsBefore.includes(name)))}`);
} catch (error) {
  failures += 1;
  console.log(`  [不过] 测试执行中抛出异常 —— ${error && error.stack ? error.stack : error}`);
} finally {
  // 主动回收本测试自己的运行根；回收失败必须可见（dispose 返回 ok:false / stderr 有 cleanup-failed）。
  const disposed = sandbox.dispose();
  check('本测试自己的运行根 dispose 成功', disposed.ok === true, (disposed.errors || []).join('; '));
  let ownGone = false;
  let ownDetail = '';
  try {
    assertRunRootGone(sandbox.root);
    ownGone = true;
  } catch (error) {
    ownDetail = error.message;
  }
  check('本测试自己的运行根已回收（assertRunRootGone）', ownGone, ownDetail);
  console.log('');
  console.log(failures === 0
    ? `结论：PASS —— ${checks} 条断言全过（正常 / 断言失败 / 超时信号三条路径都整根回收）`
    : `结论：FAIL —— ${failures}/${checks} 条断言没过`);
  process.exit(failures === 0 ? 0 : 1);
}
