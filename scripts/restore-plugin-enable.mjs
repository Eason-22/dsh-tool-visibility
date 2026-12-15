#!/usr/bin/env node
// 把 dsh-tool-visibility 从「应急停用态」恢复成崩溃前的启用态。
//
// ★ 背景：2026-12-05 13:41 DSH 启动崩溃，根因是 cordis.patch.yml 被**文本工具**改坏
//   （吞掉了 agent-default-model 条目的起始行 → 同一条目出现两个 name 键）。
//   应急处置双层停用了本插件：① patch 条目加 disabled: true ② package.json bundles 移除。
//   本脚本把这两处撤掉。
//
// ★ 铁律（吸取崩溃教训）：
//   1. 绝不用按行处理的文本工具改 YAML —— 一律走 YAML 解析器（Document API，保留注释与原排版）
//   2. 改之前先备份（带时间戳），改之后必须用 verify-profile-overlay.mjs 复验
//   3. 默认 --dry-run：不写任何文件，只报告「会改什么」
//
// 用法：
//   node scripts/restore-plugin-enable.mjs --dry-run     # 只看会改什么（默认）
//   node scripts/restore-plugin-enable.mjs --apply       # 真改（需用户点头）
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const APPLY = args.includes('--apply');
const profileDir = opt('--profile') || 'C:/Users/Administrator/.dsh/profiles/desktop';
const PLUGIN_ID = 'dsh-tool-visibility';

const overlayPath = path.join(profileDir, 'cordis.patch.yml');
const pkgPath = path.join(profileDir, 'package.json');

let YAML = null;
for (const base of [profileDir, process.cwd()]) {
  try {
    YAML = createRequire(path.join(base, 'noop.js'))('yaml');
    if (YAML) break;
  } catch (e) {
    /* 试下一个 */
  }
}
if (!YAML) {
  console.error('FAIL: 找不到 yaml 包');
  process.exit(2);
}

function say(s) {
  console.log(s);
}

function fail(msg) {
  console.error('FAIL: ' + msg);
  process.exit(1);
}

// ── 读 + 严格解析（改之前文件必须本来就是合法的）──────────────────────────
let overlayText;
try {
  overlayText = fs.readFileSync(overlayPath, 'utf8');
} catch (e) {
  fail('读不到 ' + overlayPath + '（' + e.code + '）');
}

const doc = YAML.parseDocument(overlayText, { uniqueKeys: true });
if (doc.errors.length) {
  fail('覆盖层当前就不合法，先修好再谈恢复：' + doc.errors[0].message.split('\n')[0]);
}
const arr = doc.toJS();
if (!Array.isArray(arr)) fail('覆盖层顶层不是数组');

const ids = arr.map((x) => x && x.id).filter(Boolean);
if (!ids.includes('agent-default-model')) {
  fail('覆盖层里没有 agent-default-model 条目 —— 上次崩溃的损坏还没修好，不许动');
}
if (!ids.includes(PLUGIN_ID)) fail('覆盖层里没有 ' + PLUGIN_ID + ' 条目');

// ── 改之前先跑一次守卫（基线）──────────────────────────────────────────
function runGuard(extra = []) {
  const script = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'verify-profile-overlay.mjs');
  const r = spawnSync(process.execPath, [script, '--profile', profileDir, ...extra], { windowsHide: true, encoding: 'utf8' });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

const before = runGuard(['--expect-entries', String(arr.length), '--require', 'agent-default-model,' + PLUGIN_ID]);
if (before.code !== 0) {
  fail('改之前的守卫就没过，不许动：\n' + before.out);
}
say('改前守卫：' + before.out.trim().split('\n')[0]);

// ── 找出要改的两处 ─────────────────────────────────────────────────────
const dtEntry = arr.find((x) => x && x.id === PLUGIN_ID);
const overlayHasDisabled = dtEntry.disabled === true;

const pkgBuf = fs.readFileSync(pkgPath);
const hasBom = pkgBuf[0] === 0xef && pkgBuf[1] === 0xbb && pkgBuf[2] === 0xbf;
if (hasBom) fail('package.json 带 BOM，按规矩必须先剥掉再动');
const pkg = JSON.parse(pkgBuf.toString('utf8'));
const bundles = (pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || [];
const bundleMissing = !bundles.includes(PLUGIN_ID);

say('');
say('要改的地方：');
say(`  ① cordis.patch.yml 里 ${PLUGIN_ID} 的 disabled: true  —— ${overlayHasDisabled ? '存在，要删' : '本来就没有，不用改'}`);
say(`  ② package.json 的 bundles 里 ${PLUGIN_ID}       —— ${bundleMissing ? '缺失，要加回' : '已在，不用改'}`);

if (!overlayHasDisabled && !bundleMissing) {
  say('');
  say('两处都已经是启用态了，无需恢复。');
  process.exit(0);
}

// ── 生成改后的内容 ─────────────────────────────────────────────────────
let newOverlayText = overlayText;
if (overlayHasDisabled) {
  // 用 Document API 原地删键：保留注释与原排版，不整篇重排
  const idx = arr.findIndex((x) => x && x.id === PLUGIN_ID);
  if (idx < 0) fail('条目下标没找到，放弃（不猜）');
  const node = doc.getIn([idx]);
  if (!node || typeof node.delete !== 'function' || typeof node.has !== 'function') {
    fail('取到的不是映射节点，放弃（不猜）：' + Object.prototype.toString.call(node));
  }
  if (!node.has('disabled')) fail('该条目节点上没有 disabled 键，放弃（不猜）');
  node.delete('disabled');
  const done = true;
  if (!done) fail('解析后没找到可删的 disabled 键，放弃（不猜）');
  newOverlayText = doc.toString();
}

let newPkgText = null;
if (bundleMissing) {
  const next = [...bundles, PLUGIN_ID];
  pkg.dsh.profile.bundles = next;
  newPkgText = JSON.stringify(pkg, null, 2) + '\n';
}

// ── 复验（拿改后的内容在内存里先验一遍，不落盘）──────────────────────────
{
  const check = YAML.parseAllDocuments(newOverlayText, { uniqueKeys: true });
  const errs = [];
  check.forEach((d, i) => d.errors.forEach((e) => errs.push(`doc${i}: ${e.message.split('\n')[0]}`)));
  if (errs.length) fail('改后的 YAML 不合法，拒绝落盘：\n  ' + errs.join('\n  '));
  const arr2 = check[0].toJS();
  if (arr2.length !== arr.length) fail(`改后条目数 ${arr2.length} ≠ 改前 ${arr.length}，拒绝落盘`);
  const ids2 = arr2.map((x) => x && x.id).filter(Boolean);
  for (const need of ['agent-default-model', PLUGIN_ID]) {
    if (!ids2.includes(need)) fail(`改后丢了条目 ${need}，拒绝落盘`);
  }
  const dt2 = arr2.find((x) => x && x.id === PLUGIN_ID);
  if (dt2 && dt2.disabled === true) fail('改后 disabled 还在，拒绝落盘');
  const adm = arr2.find((x) => x && x.id === 'agent-default-model');
  if (!adm || !adm.config || adm.config.model !== (arr.find((x) => x && x.id === 'agent-default-model') || {}).config?.model) {
    fail('改后 agent-default-model 的模型配置变了，拒绝落盘');
  }
  say('');
  say('改后复验（内存里先验）：YAML 合法、条目数不变、两个必需条目都在、模型配置没变');
}

if (!APPLY) {
  say('');
  say('—— 这是 --dry-run，一个字节都没写。确认无误后用 --apply 真改。');
  process.exit(0);
}

// ── 真改：先备份，再落盘 ───────────────────────────────────────────────
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
const bakOverlay = overlayPath + '.bak-before-enable-' + stamp;
const bakPkg = pkgPath + '.bak-before-enable-' + stamp;
fs.copyFileSync(overlayPath, bakOverlay);
fs.copyFileSync(pkgPath, bakPkg);
say('');
say('已备份：');
say('  ' + bakOverlay);
say('  ' + bakPkg);

if (overlayHasDisabled) fs.writeFileSync(overlayPath, newOverlayText, 'utf8');
if (bundleMissing) fs.writeFileSync(pkgPath, newPkgText, 'utf8');

const after = runGuard(['--expect-entries', String(arr.length), '--require', 'agent-default-model,' + PLUGIN_ID, '--require-enabled', PLUGIN_ID]);
say('');
say('落盘后守卫：' + after.out.trim());
if (after.code !== 0) {
  say('');
  say('★ 落盘后守卫没过 —— 立刻回滚到备份。');
  fs.copyFileSync(bakOverlay, overlayPath);
  fs.copyFileSync(bakPkg, pkgPath);
  fail('已回滚到备份，配置未改变。');
}

say('');
say('恢复完成。现在可以重启 DSH，然后确认：');
say('  · DSH 能起来、logs 目录没有新的 crash-*-host.log');
say('  · 设置页里能看到「工具可见性」这一项');
process.exit(0);
