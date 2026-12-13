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

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const verbose = process.argv.includes('--verbose');

// 本脚本自己叫 run-all-checks.mjs，不匹配 verify-*.mjs，天然不会把自己跑进去。
const files = fs.readdirSync(SCRIPT_DIR)
  .filter((name) => /^verify-.*\.mjs$/.test(name) || name === 'verify-client-load.cjs')
  .sort();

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

console.log('');
cleanupIsolatedHome(isolated);
console.log(`共 ${files.length} 条自检：通过 ${passed}，失败 ${failed.length}`);
if (failed.length) {
  console.error('失败的自检：');
  for (const f of failed) console.error(`  ✗ ${f.name}（退出码 ${f.statusText}）`);
  process.exit(1);
}
console.log('结论：PASS（全部自检零 FAIL）');
process.exit(0);
