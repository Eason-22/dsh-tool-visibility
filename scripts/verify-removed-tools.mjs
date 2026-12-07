#!/usr/bin/env node
/**
 * scripts/verify-removed-tools.mjs —— 证明「已经被删掉的工具」真的没在注册。
 *
 * 背景：验收里有几条是「证明某样东西不存在」（插件不再注册 tool_search /
 * tool_visibility_search / tool_visibility_inspect；invoke 的描述不再叫模型去调
 * inspect）。这种断言用「文件里包含某段文字」这种证据形式证明不了——文件
 * 证据只能证明「有什么」，证明不了「没有什么」。所以在这里把它写成可执行
 * 断言：跑这条，退出码 0 就表示这几项都不存在。
 *
 * ★ 已整条删掉的那个 status 工具（task-113）：本文件**故意不点名**它，
 *   「它不许复活」由下面「工具数恰好 2」那条钉住 —— 那条比单点名更严：
 *   任何第三个元工具（不管是它还是别的）都会当场变红。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const src = fs.readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8');

let passed = 0;
let failed = 0;

/** 数一段代码里出现某个工具注册的次数（用 name: 'xxx' 形式数）。 */
function countRegistered(srcText, toolName) {
  const re = new RegExp("name:\\s*['\"]" + toolName + "['\"]", 'g');
  return (srcText.match(re) || []).length;
}

function assertAbsent(label, toolName, why) {
  const count = countRegistered(src, toolName);
  if (count === 0) {
    console.log('  [OK] ' + label + '：0 处注册（' + why + '）');
    passed += 1;
  } else {
    console.log('  [FAIL] ' + label + '：还有 ' + count + ' 处注册 —— ' + why + ' 没有兑现');
    failed += 1;
  }
}

console.log('== verify-removed-tools：已删掉的工具真的没在注册 ==');

assertAbsent('不注册工具 tool_search', 'tool_search', '宿主的搜索工具不该由本插件注册');
assertAbsent('不注册工具 tool_visibility_search', 'tool_visibility_search', '搜不准的那个已按用户要求删除');
assertAbsent('不注册工具 tool_visibility_inspect', 'tool_visibility_inspect', 'inspect 已合并进 list');
// ★ 已整条删掉的那个 status 工具（task-113）**不在这里点名**：
//   「它不许复活」由下面「工具数恰好 2」那条钉住 —— 那条比单点名更严，
//   任何第三个元工具（不管是它还是别的）都会当场变红 ⇒ 不是放水。

// 只看 invoke 自己的描述段，不扫全文（list 的说明本来就会提到 inspect）
const invokeAt = src.indexOf("name: 'tool_visibility_invoke'");
if (invokeAt === -1) {
  console.log('  [FAIL] 找不到 tool_visibility_invoke 的定义');
  failed += 1;
} else {
  const descStart = src.indexOf('description:', invokeAt);
  const descEnd = src.indexOf('parameters:', descStart);
  const desc = src.slice(descStart, descEnd);
  if (desc.includes('inspect')) {
    console.log('  [FAIL] tool_visibility_invoke 的描述里还在叫模型去调 inspect');
    failed += 1;
  } else {
    console.log('  [OK] tool_visibility_invoke 的描述不提 inspect（指向 tool_visibility_list 了）');
    passed += 1;
  }
}

// 本插件只注册三个工具
const registered = [...src.matchAll(/name:\s*'(tool_visibility_[a-z_]+)'/g)].map((m) => m[1]);
const unique = [...new Set(registered)].sort();
console.log('  [INFO] 本插件注册的工具：' + unique.join(' / '));
// 本插件现在只注册两个元工具（status 工具已整条删掉，task-113）
if (unique.length !== 2) {
  console.log('  [FAIL] 工具数应为 2，实际 ' + unique.length);
  failed += 1;
} else {
  passed += 1;
}

console.log('');
if (failed > 0) {
  console.log('结论：不过 —— ' + failed + ' 项断言没兑现');
  process.exit(1);
}
console.log('结论：通过 —— ' + passed + ' 项断言全部兑现');
