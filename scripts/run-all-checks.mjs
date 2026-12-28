#!/usr/bin/env node
/**
 * run-all-checks —— 一条命令跑完本插件的全部自检，逐条报过/挂，末尾给总数。
 *
 * 这条命令证明什么：
 *   每个自检脚本（scripts/verify-*.mjs + scripts/verify-client-load.cjs）
 *   都跑一遍，谁退出码非 0 或输出里有 FAIL 行，就算这条挂。
 *   「全部零 FAIL」这句话必须是**一条可重跑的命令**，不能靠嘴说。
 *
 *   挂了的时候直接把**失败行原文**摆出来（最多 5 条），人不用再单跑一遍
 *   才知道是哪条断言挂了 —— 这是这次修的核心（老口径抓不到缩进的 [FAIL] 行）。
 *
 * 失败意味着什么：
 *   任何一条挂 ⇒ 这一版不能装、不能跑（自检是发布前的闸）。
 *
 * 用法：node scripts/run-all-checks.mjs            # 只跑（安静模式，只报挂的）
 *       node scripts/run-all-checks.mjs --verbose  # 顺带把每条的输出也打出来
 *
 * 退出码：0 = 全部通过；1 = 有自检挂了。
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { cleanupIsolatedHome, createIsolatedHome } from './lib/isolation.mjs';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/run-all-checks.mjs' });


const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const verbose = process.argv.includes('--verbose');

// 本脚本自己叫 run-all-checks.mjs，不匹配 verify-*.mjs，天然不会把自己跑进去。
// 新增的自检（例如 scripts/verify-host-compat.mjs）只要文件名匹配 verify-*.mjs 就会被这里自动收集，无需手工登记。
const files = fs.readdirSync(SCRIPT_DIR)
  .filter((name) => /^verify-.*\.mjs$/.test(name) || name === 'verify-client-load.cjs')
  .sort();

// ★★ 2026-12-13（t38）：把**单元测试**（test/*.test.mjs）也接进这条入口。
//
//   为什么：test/ 下这些用例以前**没人跑** —— CI 不跑、npm test 也不跑，
//   于是它们绿不绿没人知道（实测有若干条早就红了，也没人发现）。
//   一条没人跑的测试等于没有测试；而「它们全绿」这句话必须是**一条可重跑的命令**。
//
//   ★ 为什么与自检**分开统计**、不并进上面那个 files：
//     自检条数（verify-*.mjs + verify-client-load.cjs）是文档守卫**逐名核对**的集合，
//     往里塞测试文件会把「文档里写的条数 / §6.1 清单」一并搞错。
//     所以这一段的规矩是：**数量分开报，任何一条失败都让整轮失败**。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const TEST_DIR = path.join(REPO_ROOT, 'test');
const testFiles = fs.existsSync(TEST_DIR)
  ? fs.readdirSync(TEST_DIR).filter((name) => /\.test\.mjs$/.test(name)).sort()
  : [];

// 一次最多摆 5 条失败行：够看清是哪条断言挂了，又不至于刷屏
const MAX_FAIL_LINES = 5;

// 失败行的识别口径（**为什么不用 startsWith('FAIL')**）：
//   各 verify 脚本打印的失败行是**带缩进**的 `  [FAIL] 断言说明……`，
//   而 startsWith('FAIL') 要求行首就是 F ⇒ 缩进开头的行一条都匹配不上，
//   计数恒为 0（那个「0 条 FAIL」是假的，脚本明明挂了却显示零条失败）。
//   现在用一条正则同时认两种写法，都锚在行首：
//     ^\s*\[FAIL\] —— 带缩进的方括号写法（verify-tool-ownership 等用的就是这种）
//     ^\s*FAIL\b  —— 行首就是 FAIL 的老写法（verify-syntax / verify-save-* 等还在用）
//   刻意**不**认 `✗`：实测多个 verify 脚本**通过时**也会打印 `  ✗ …`（说明性列表，不是失败），
//   拿它当失败标记会把好脚本判成永远不通过。
const FAIL_LINE_RE = /^\s*(?:\[FAIL\]|FAIL\b)/;

// 脚本挂了、但一条失败行都没打印时（它自己崩了 / 启动就挂），把输出尾部摆出来当证据，
// 免得又出现「只有一句退出码、没有细节」的情况。
function outputTail(output, limit) {
  const lines = output.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  return lines.slice(-limit);
}

let passed = 0;
const failed = [];

// ★★ 机制 A（t15）：自检一律在**隔离的 DSH_HOME** 里跑。
//   为什么：自检脚本在真机上跑时，可能把 mock 假读数写进**生产目录**
//   （<DSH_HOME>/storages/dsh-tool-visibility）⇒ 真机排查时看到的是假数据（比没有诊断更坏）。
//   隔离基座见 scripts/lib/isolation.mjs（注入临时 DSH_HOME + 临时 DSH_TOOL_VISIBILITY_DIR；
//   真机的 sessions/profiles 以只读联接指过去 ⇒ live 类自检照样读得到真机读数）。
//   「跑完全部自检后生产目录没被自检塞进东西」由 scripts/verify-selftest-isolation.mjs 证明
//   （它也在这一批里跑 ⇒ 自动纳入，不写死清单）。
const isolated = createIsolatedHome();

// ── 元级覆盖守卫（scripts/check-sandbox-coverage.mjs）──────────────────────
//   它检查「每个入口是否已在首个代码级临时创建点前接入共享沙箱」，不是业务自检：
//   名字不带 verify- 前缀，不进 files / 文档里逐名核对的 58 条清单；这里单独跑、单独报，失败同样让整轮 exit 1。
let metaGuardFailed = false;
{
  const name = 'check-sandbox-coverage.mjs';
  const started = Date.now();
  const result = spawnSync(process.execPath, [path.join(SCRIPT_DIR, name)], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    env: isolated.env,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const guardFailLines = output.split('\n').filter((line) => FAIL_LINE_RE.test(line));
  const ok = result.status === 0 && guardFailLines.length === 0;
  if (ok) {
    console.log(`PASS  元级覆盖守卫（${name}，${Date.now() - started} ms）`);
  } else {
    metaGuardFailed = true;
    console.log(`FAIL  元级覆盖守卫（${name}；退出码 ${result.status ?? 'null'}，${guardFailLines.length} 条 FAIL 行）`);
    for (const line of guardFailLines.slice(0, MAX_FAIL_LINES)) console.log(`      ${line.trim()}`);
    if (!guardFailLines.length) {
      for (const line of outputTail(output, MAX_FAIL_LINES)) console.log(`      ${line}`);
    }
    if (result.error) console.log(`      ${result.error.message}`);
  }
}

for (const name of files) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [path.join(SCRIPT_DIR, name)], {
          windowsHide: true,encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: isolated.env,          // ★ 自检在隔离的 DSH_HOME 里跑（机制 A 的落地点）
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  // 失败行判定见上面 FAIL_LINE_RE 的注释（老口径 startsWith('FAIL') 抓不到缩进的 [FAIL] 行）
  const failLines = output.split('\n').filter((line) => FAIL_LINE_RE.test(line));
  // 「退出码非 0 也算失败」这条保留不动：退出码和失败行是两个独立条件，任一不满足就算挂
  const ok = result.status === 0 && failLines.length === 0;
  // 进程被信号杀掉 / 根本没起来时 status 是 null，直接打印「null」会让人看不懂
  const statusText = result.status === null || result.status === undefined
    ? '无（进程没起来或被信号终止）'
    : String(result.status);
  const ms = Date.now() - started;

  if (ok) {
    passed += 1;
    if (verbose) console.log(`PASS  ${name}（${ms} ms）`);
    else console.log(`PASS  ${name}`);
  } else {
    failed.push({ name, statusText, failLines });
    if (failLines.length) {
      console.log(`FAIL  ${name}（退出码 ${statusText}，${failLines.length} 条 FAIL）`);
      // 失败行原文直接摆出来（最多 5 条，防刷屏）——人不用再单跑一遍才知道哪条断言挂了
      for (const line of failLines.slice(0, MAX_FAIL_LINES)) console.log(`      ${line}`);
      if (failLines.length > MAX_FAIL_LINES) {
        console.log(`      …… 还有 ${failLines.length - MAX_FAIL_LINES} 条，单跑 node scripts/${name} 看全部`);
      }
    } else {
      // 退出码非 0 却一条失败行都没匹配到：**不要再打印「0 条 FAIL」那种假象**，
      // 把输出尾部摆出来（脚本自己崩了 / 一启动就挂，也能看见原因）
      console.log(`FAIL  ${name}（退出码 ${statusText}，没匹配到 [FAIL] 行——脚本挂了，输出尾部如下）`);
      for (const line of outputTail(output, MAX_FAIL_LINES)) console.log(`      ${line}`);
    }
    if (result.error) console.log(`      ${result.error.message}`);
  }
}

/* ── 单元测试（test/*.test.mjs）─────────────────────────────────────────────
 *
 * 用 `node --test <文件…>` 一次跑完：比逐个 spawn 快，而且它自己会给
 * 「ℹ tests / ℹ pass / ℹ fail」这三行统计 —— 我们直接读那三行，不猜退出码含义。
 *
 * ★ 环境与自检一致（隔离 DSH_HOME）：测试也不许写到真机生产目录。
 * ★ `--test-concurrency=1`：test/*.test.mjs 共用 test-runs/dsh-tool-visibility 这一个运行根目录；
 *   sandbox-cleanup.test.mjs 在跑覆盖守卫前后会对比该目录，其他测试文件并发创建/回收自己的运行根
 *   会被误判成它的残留（2026-12-28 实测 6 文件并发时稳定复现）。文件之间串行跑，单文件内部不变。
 * ★ 失败时把 `✖` 行摆出来（最多 5 条），别只丢一个退出码。
 */
let testSummary = null;
let testFailed = false;
if (testFiles.length) {
  const startedAt = Date.now();
  const result = spawnSync(
    process.execPath,
    ['--test', '--test-concurrency=1', ...testFiles.map((name) => path.join(TEST_DIR, name))],
    {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      cwd: REPO_ROOT,
      env: isolated.env,          // ★ 与自检同一套隔离环境
      windowsHide: true,
    },
  );
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const stat = (label) => {
    const m = new RegExp(`\u2139 ${label} (\\d+)`).exec(output);
    return m ? Number(m[1]) : null;
  };
  const total = stat('tests');
  const passCount = stat('pass');
  const failCount = stat('fail');
  const ms = Date.now() - startedAt;
  testSummary = { files: testFiles.length, total, pass: passCount, fail: failCount, ms };
  // ★ 不许只看退出码：这些测试是**普通脚本**（自己的 check/finish 决定退出码）。
  //   万一哪天有人把 finish 里的 process.exit 删了 / 用 try 包住了，断言失败但 exit 0
  //   就会变成假绿。⇒ 输出里出现失败行，同样算失败（与自检同一套 FAIL_LINE_RE）。
  const testFailLines = output.split('\n').filter((line) => FAIL_LINE_RE.test(line));
  if (result.status === 0 && testFailLines.length > 0) {
    testFailed = true;
    console.log(`FAIL  单元测试（退出码 0 但输出里有 ${testFailLines.length} 条失败行 —— 退出码没说真话）`);
    for (const line of testFailLines.slice(0, MAX_FAIL_LINES)) console.log(`      ${line.trim()}`);
  }
  if (result.status === 0 && testFailLines.length === 0) {
    console.log(`PASS  单元测试（${testFiles.length} 个文件 / ${total ?? '?'} 条用例，${ms} ms）`);
  } else if (result.status !== 0) {
    testFailed = true;
    console.log(`FAIL  单元测试（${testFiles.length} 个文件；退出码 ${result.status}；`
      + `用例 ${total ?? '?'}：通过 ${passCount ?? '?'} / 失败 ${failCount ?? '?'}，${ms} ms）`);
    const bad = output.split('\n').filter((line) => /^\s*✖ /.test(line)).map((line) => line.trim());
    for (const line of bad.slice(0, MAX_FAIL_LINES)) console.log(`      ${line}`);
    if (bad.length > MAX_FAIL_LINES) {
      console.log(`      …… 还有 ${bad.length - MAX_FAIL_LINES} 条，单跑 node --test "test/*.test.mjs" 看全部`);
    }
    if (!bad.length) {
      // 一条 ✖ 都没匹配到（进程没起来 / 崩在解析阶段）⇒ 把输出尾部摆出来
      for (const line of outputTail(output, MAX_FAIL_LINES)) console.log(`      ${line}`);
    }
    if (result.error) console.log(`      ${result.error.message}`);
  }
}

console.log('');
cleanupIsolatedHome(isolated);
console.log(`共 ${files.length} 条自检：通过 ${passed}，失败 ${failed.length}`);
console.log(`元级覆盖守卫：${metaGuardFailed ? 'FAIL' : 'PASS'}（不计入上面逐名核对的业务自检条数）`);
if (testSummary) {
  console.log(`单元测试：${testSummary.files} 个文件 / ${testSummary.total ?? '?'} 条用例：`
    + `通过 ${testSummary.pass ?? '?'}，失败 ${testSummary.fail ?? '?'}`);
}
if (failed.length || testFailed || metaGuardFailed) {
  if (failed.length) {
    console.error('失败的自检：');
    for (const f of failed) console.error(`  ✗ ${f.name}（退出码 ${f.statusText}）`);
  }
  if (testFailed) console.error('失败的单元测试：见上面 FAIL 单元测试 那一段（✖ 行是具体用例）');
  if (metaGuardFailed) console.error('失败的元级覆盖守卫：scripts/check-sandbox-coverage.mjs');
  process.exit(1);
}
console.log('结论：PASS（全部自检零 FAIL；单元测试全过）');
process.exit(0);
