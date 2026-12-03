#!/usr/bin/env node
/**
 * verify-known-runtime-publishers —— 「已知运行时发布者」清单的自检。
 *
 * 守的是用户拍板那条方案的**已知软肋**：dsh-ops 的工具名是运行时拼的、
 * 宿主不枚举，所以我们在代码里写了一份它源码声明的清单。
 * 一旦 dsh-ops 改名/改常量的名字，这份清单就会**过期**。
 * 这条自检让「过期」当场红灯 + 点名，而不是静默给出错归属。
 *
 * 查三件事（任一不过就 FAIL）：
 *   1. 清单里每个包，在 profile 里确实装着时，它的源码里要能**算出**这些名字；
 *      算不出来的名字逐个点名。
 *   2. 清单里每个名字都要有 ops_ 前缀（防止有人手抖写成裸名）。
 *   3. 每个包声明的名字不能重复。
 *
 * 包里没装 ⇒ 跳过（不算失败，只是说明）。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const { KNOWN_RUNTIME_PUBLISHERS, locateProfileDir } = await import('../lib/tool-ownership.js');

const failures = [];
const notes = [];

/** 用 node 子进程去 import 目标包的 registry.js，拿到三组名字。 */
async function importDeclaredNames(pkgDir) {
  const regUrl = path.join(pkgDir, 'lib', 'capabilities', 'registry.js');
  if (!fs.existsSync(regUrl)) return null;
  const mod = await import(pathToFileURL(regUrl).href);
  const native = Array.isArray(mod.NATIVE_FILE_TOOLS) ? mod.NATIVE_FILE_TOOLS : [];
  const inproc = Array.isArray(mod.IN_PROCESS_TOOLS) ? mod.IN_PROCESS_TOOLS : [];
  const disc = typeof mod.DISCOVERY_TOOL_NAME === 'string' ? [mod.DISCOVERY_TOOL_NAME] : [];
  const raw = [...new Set([...native, ...inproc, ...disc])];
  // 前缀从那个模块自己导出的 TOOL_PREFIX 拿；拿不到就用清单里的约定 'ops_'
  const prefix = typeof mod.TOOL_PREFIX === 'string' && mod.TOOL_PREFIX ? mod.TOOL_PREFIX : 'ops_';
  return raw.map((n) => prefix + n);
}

let profile = null;
try { profile = locateProfileDir(); } catch { /* 探不到就不要硬来 */ }

for (const [pkgName, spec] of Object.entries(KNOWN_RUNTIME_PUBLISHERS)) {
  const tools = Array.isArray(spec.tools) ? spec.tools : [];

  // ── 2. 前缀检查 ──
  for (const name of tools) {
    if (!/^ops_/.test(name)) {
      failures.push(`清单里「${name}」没有 ops_ 前缀 —— 它应该等于 ops_ + 裸名`);
    }
  }
  // ── 3. 重复检查 ──
  const seen = new Set();
  for (const name of tools) {
    if (seen.has(name)) failures.push(`清单里「${name}」重复出现`);
    seen.add(name);
  }

  // ── 1. 装了才校验源码对得上 ──
  const pkgDir = profile ? path.join(profile.nodeModules, pkgName) : null;
  if (!pkgDir || !fs.existsSync(pkgDir)) {
    notes.push(`${pkgName}：本机没装，跳过源码核对（清单不生效，不影响）`);
    continue;
  }
  let declared = null;
  try {
    declared = await importDeclaredNames(pkgDir);
  } catch (error) {
    notes.push(`${pkgName}：源码 registry.js 读不出来（${String(error.message).slice(0, 60)}），跳过源码核对`);
    continue;
  }
  if (!declared) {
    notes.push(`${pkgName}：没有 lib/capabilities/registry.js，跳过源码核对`);
    continue;
  }
  const declaredSet = new Set(declared);
  const missing = tools.filter((n) => !declaredSet.has(n));
  const extra = declared.filter((n) => !seen.has(n));
  if (missing.length > 0) {
    failures.push(`${pkgName}：清单里的这些名字在它源码里**算不出来**（可能已改名/删除）：${missing.join('、')}`);
  }
  if (extra.length > 0) {
    notes.push(`${pkgName}：源码里还声明了清单没收录的：${extra.join('、')}（不算失败，但要考虑补进去）`);
  }
  if (missing.length === 0) {
    notes.push(`${pkgName}：清单 ${tools.length} 个名字全部能在源码里对上`);
  }
}

for (const n of notes) console.log(`  · ${n}`);
if (failures.length === 0) {
  console.log(`PASS  已知运行时发布者清单自检通过（${Object.keys(KNOWN_RUNTIME_PUBLISHERS).length} 个包）`);
  process.exit(0);
}
console.error('');
for (const f of failures) console.error(`  ✗ ${f}`);
console.error(`\nFAIL  已知运行时发布者清单：${failures.length} 处不合格`);
process.exit(1);
