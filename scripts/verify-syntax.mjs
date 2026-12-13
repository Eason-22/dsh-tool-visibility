#!/usr/bin/env node
/**
 * 自检：三个关键源文件都能被 Node 解析（node --check）。
 *
 * 这条验证证明什么：
 *   lib/settings-page.js（浏览器半侧源码）、lib/index.js（宿主入口）、lib/policy.js（判定层）
 *   三个文件语法都成立 —— 任何一个写坏了，插件都起不来（宿主入口坏 ⇒ 插件加载失败；
 *   设置页源码坏 ⇒ 浏览器半侧构建出来的 classic script 直接报错）。
 *
 * 失败意味着什么：
 *   某个文件解析失败 ⇒ 这一版不能装、不能跑。
 *
 * 退出码：0 = 三个都通过；1 = 有文件解析失败。
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// ★ lib/settings-route.js 是宿主侧设置路由（task-59 新增）——它写坏了插件也起不来
//   （lib/index.js import 它），所以一并纳入这条自检。
const FILES = [
  'lib/settings-page.js',
  'lib/index.js',
  'lib/policy.js',
  'lib/settings-route.js',
];

let failures = 0;
for (const file of FILES) {
  const target = path.join(ROOT, file);
  try {
    execFileSync(process.execPath, ['--check', target], { windowsHide: true, stdio: 'pipe' });
    console.log(`PASS  node --check ${file}`);
  } catch (error) {
    failures += 1;
    const detail = String(error.stderr || error.message).split('\n')[0];
    console.log(`FAIL  node --check ${file} —— ${detail}`);
  }
}

console.log('');
console.log(failures === 0 ? '结论：PASS（三个文件都能解析）' : `结论：FAIL（${failures} 个文件解析失败）`);
process.exit(failures === 0 ? 0 : 1);
