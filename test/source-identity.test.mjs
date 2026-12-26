#!/usr/bin/env node
/**
 * test/source-identity.test.mjs —— 「字节身份覆盖集」本身的回归（t65）。
 *
 * 这条测试证明什么：
 *   ① **设置页源码在覆盖集里**：`lib/settings-page.js` 必须在 `SOURCE_IDENTITY_FILES`。
 *      背景（真事）：t65 改的全是设置页，提交前进、**插件指纹却没变**（还是 f04f751c…）
 *      ⇒ `verify-source-identity` 发现不了「宿主在跑旧页面」⇒ 真机读数可能来自旧模块。
 *   ② **清单是唯一来源**：脚本里**不许**再抄一份平行清单（以前 mutate() 硬编码了 5 个
 *      文件名 ⇒ 「清单漏了谁」这件事在自证里也看不出来）。
 *   ③ **每个在册文件都真的存在**（写错路径 ⇒ 指纹里会变成 unreadable:… ⇒ 天天误判）。
 *   ④ **构建产物不在清单里**：`lib/client.js` 由脚本生成且被 .gitignore 排除 ⇒
 *      拿它做指纹会在「干净 checkout / 忘了构建」时误判。
 *   ⑤ **改一个 bit 必然改变指纹**（对设置页与另外两个代表文件各验一次）。
 *
 * ★ 只用 node 内置模块（node:assert），不引第三方依赖；不写任何生产文件。
 * ★ 退出码：0 = 全部通过；1 = 有断言没过。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SOURCE_IDENTITY_FILES, computeSourceFingerprint } from '../lib/diagnostics.js';

// ── 临时落点统一收口：每轮一个 DSH 专用沙箱根（~/.dsh-scratch/test-runs/dsh-tool-visibility/<runId>）──
//    之后 os.tmpdir()/mkdtemp 都落在本根的 os-temp 里；正常、断言失败、信号退出由共享守卫整根回收。
//    只用本仓受版本控制的副本 test/support/dsh-test-sandbox（规范源 support/dsh-test-sandbox，勿手改副本）。
//    变异自测会把本文件拷进临时仓库再跑：实仓副本不在场时，用调用方用 pathToFileURL 传下来的本仓副本地址。
import { existsSync as __dshExistsSync } from 'node:fs';
import __dshPath from 'node:path';
import { fileURLToPath as __dshFileURLToPath, pathToFileURL as __dshPathToFileURL } from 'node:url';
const __dshSandboxCopyPath = __dshPath.resolve(__dshPath.dirname(__dshFileURLToPath(import.meta.url)), 'support', 'dsh-test-sandbox', 'index.mjs');
let __dshTestSandboxUrl = __dshExistsSync(__dshSandboxCopyPath) ? __dshPathToFileURL(__dshSandboxCopyPath).href : '';
if (!__dshTestSandboxUrl) __dshTestSandboxUrl = (process.env.DSH_TEST_SANDBOX_VENDOR_URL || '').trim();
if (!__dshTestSandboxUrl) throw new Error('本仓副本缺失：test/support/dsh-test-sandbox/index.mjs（用规范源 vendor.mjs sync 同步）');
process.env.DSH_TEST_SANDBOX_VENDOR_URL = __dshTestSandboxUrl;
const { createSandbox: __createSandbox } = await import(__dshTestSandboxUrl);
__createSandbox({ owner: 'dsh-tool-visibility', label: 'test/source-identity.test.mjs' });


const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-identity-test-'));

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  [过] ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  [不过] ${name} —— ${error && error.message ? error.message : error}`);
  }
}

console.log('test/source-identity.test.mjs：字节身份覆盖集');

// ① 设置页源码必须在覆盖集里
check('① lib/settings-page.js 在 SOURCE_IDENTITY_FILES 里（改页面 ⇒ 指纹必变）', () => {
  assert.ok(
    SOURCE_IDENTITY_FILES.includes('lib/settings-page.js'),
    `覆盖集里没有设置页：${JSON.stringify(SOURCE_IDENTITY_FILES)}`,
  );
});

// ② 清单是唯一来源：脚本里不许再抄一份
check('② scripts/verify-source-identity.mjs 里**没有**第二份文件清单（只 import 这一份）', () => {
  const src = fs.readFileSync(path.join(REPO, 'scripts', 'verify-source-identity.mjs'), 'utf8');
  assert.match(src, /import \{[^}]*SOURCE_IDENTITY_FILES[^}]*\} from '\.\.\/lib\/diagnostics\.js'/, '脚本没有 import 那一份清单');
  // 旧写法：for (const rel of ['package.json', 'lib/index.js', …])
  assert.equal(
    /for \(const rel of \[\s*'package\.json'/.test(src),
    false,
    "脚本里还留着硬编码的文件清单（for (const rel of ['package.json', …])）",
  );
  // 任何再抄一份「lib/index.js', 'lib/diagnostics.js'」的数组都不许
  assert.equal(
    /'lib\/index\.js',\s*'lib\/diagnostics\.js'/.test(src),
    false,
    '脚本里又出现了一份平行的文件名数组',
  );
});

// ③ 每个在册文件都真的存在
check('③ 覆盖集里每个文件都真的存在（写错路径会让指纹天天判红）', () => {
  const missing = SOURCE_IDENTITY_FILES.filter((rel) => !fs.existsSync(path.join(REPO, rel)));
  assert.deepEqual(missing, [], `这些文件不存在：${JSON.stringify(missing)}`);
});

// ④ 构建产物不在清单里（它是生成物，且被 .gitignore 排除）
check('④ lib/client.js（生成物、gitignore）**不在**覆盖集里 —— 换机器/未构建时会误判', () => {
  assert.equal(SOURCE_IDENTITY_FILES.includes('lib/client.js'), false, '把构建产物算进了字节身份');
});

// ⑤ 改一个 bit ⇒ 指纹必变（对设置页与两个代表文件各验一次）
function fingerprintWithTweaked(rel) {
  const root = path.join(tmpRoot, 'tweak-' + rel.replace(/[\\/.]/g, '_'));
  for (const f of SOURCE_IDENTITY_FILES) {
    const to = path.join(root, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(REPO, f), to);
  }
  const target = path.join(root, rel);
  const buf = fs.readFileSync(target);
  assert.ok(buf.length > 0, `${rel} 是空文件，翻不了 bit`);
  buf[Math.floor(buf.length / 2)] ^= 0x01;
  fs.writeFileSync(target, buf);
  return computeSourceFingerprint(root);
}

const baseline = computeSourceFingerprint(REPO);
for (const rel of ['lib/settings-page.js', 'lib/packages.js', 'lib/diagnostics.js']) {
  check(`⑤ 只改 ${rel} 一个 bit ⇒ 指纹必变`, () => {
    const tweaked = fingerprintWithTweaked(rel);
    assert.notEqual(tweaked, baseline, `${rel} 改了字节但指纹没变 —— 它其实没被覆盖`);
  });
}

// ⑥ 零变异对照：同一份字节算两次必须相同（确定性）
check('⑥ 零变异对照：同一份字节算两次完全相同（确定性）', () => {
  assert.equal(computeSourceFingerprint(REPO), baseline);
});

fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log('');
if (failures > 0) {
  console.log(`结论：FAIL —— ${failures} 条断言没过`);
  process.exit(1);
}
console.log('结论：PASS —— 覆盖集包含设置页、清单唯一、无生成物、改一 bit 必变');
