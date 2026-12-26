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
  assertRunRootGone,
  createSandbox,
  isSandboxRoot,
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
