#!/usr/bin/env node
/**
 * test/fixtures/sandbox-cleanup-probe.mjs —— 沙箱回收探针（供 test/sandbox-cleanup.test.mjs 使用）。
 *
 * 每个场景都在自己的运行根里造一个一次性的「临时 HOME/配置」夹具（**故意不手动删**）：
 *   normal             正常退出（exit 0）
 *   assertion-failure  未捕获断言异常（exit 1）
 *   timeout-signal     超时信号路径（process.emit('SIGTERM') ⇒ 守卫回收后按 128+signal 退出）
 * 统一守卫必须在进程结束时把整个运行根回收；父进程用规范源导出 assertRunRootGone(root) 核对。
 *
 * ★ 只用 node 内置模块；不写生产目录、不改仓库文件。
 */

import fs from 'node:fs'
import os from 'node:os';
import path from 'node:path';

import { createSandbox } from '../support/dsh-test-sandbox/index.mjs';

const scenario = process.argv[2] ?? 'normal';
const sandbox = createSandbox({ owner: 'dsh-tool-visibility', label: `test/fixtures/sandbox-cleanup-probe.mjs#${scenario}` });

// 一次性临时 HOME/配置夹具：模块顶层（createSandbox 之后）创建，故意不注册任何手写清理。
const fixtureHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-probe-home-'));
const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-probe-fixture-'));
fs.writeFileSync(path.join(fixtureHome, 'config.json'), JSON.stringify({ scenario }), 'utf8');
fs.writeFileSync(path.join(fixtureDir, 'data.json'), JSON.stringify({ ok: true }), 'utf8');

const tempDirResolved = path.resolve(sandbox.tempDir);
const inside = [fixtureHome, fixtureDir].every((dir) => {
  const resolved = path.resolve(dir);
  return resolved === tempDirResolved || resolved.startsWith(`${tempDirResolved}${path.sep}`);
});

// fs.writeSync(1, ...) 保证在 process.exit 之前写出（管道 stdout 的 console.log 可能是异步的）。
fs.writeSync(1, `PROBE_ROOT ${sandbox.root}\n`);
fs.writeSync(1, `PROBE_FIXTURES_INSIDE ${inside}\n`);

if (scenario === 'normal') {
  process.exit(0);
} else if (scenario === 'assertion-failure') {
  throw new Error('simulated assertion failure');
} else if (scenario === 'timeout-signal') {
  process.emit('SIGTERM');
} else {
  throw new Error(`unknown scenario: ${scenario}`);
}
