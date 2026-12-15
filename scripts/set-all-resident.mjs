#!/usr/bin/env node
// 把 profile 里 dsh-tool-visibility 的常驻名单改成「全部勾选」。
//
// ★ 为什么（2026-12-05）：用户拍板「这个插件要发插件市场，默认就是全部勾选，
//   让用户自己看统计后取消不勾的」。但当时 profile 里存的是**窄名单**
//   （residentTools 1 条 + residentPackages 5 个包名）——
//   非空名单 = 「用户存过配置」⇒ lib/packages.js 的 isResident() 认定「按名单字面算」
//   ⇒ 「没存过配置 ⇒ 全部常驻」这条默认被关掉，只剩点名的常驻。
//
// ★ 「全部勾选」在配置里的正式写法（不猜，抄设置页自己的序列化）：
//   lib/settings-page.js:1530-1532 ——「全选」写成 ['__all__']（ALL_SELECTED），
//   那是**不设限**的意思：以后再装一个插件，它也照样常驻。
//   （写成展开名单 = 把当时的包名冻结下来，那不是「全选」的意思。）
//
// ★ 铁律（吸取 2026-12-05 13:41 崩溃的教训）：
//   1. 绝不用按行处理的文本工具改 YAML —— 一律走 YAML 解析器（Document API，保留注释与原排版）
//   2. 改之前先备份（带时间戳），改之后必须用 verify-profile-overlay.mjs 复验
//   3. 默认 --dry-run：不写任何文件，只报告「会改什么」
//
// 用法：
//   node scripts/set-all-resident.mjs --dry-run     # 只看会改什么（默认）
//   node scripts/set-all-resident.mjs --apply       # 真改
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
const ALL_SELECTED = '__all__';

const overlayPath = path.join(profileDir, 'cordis.patch.yml');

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

// ── 读 + 严格解析 ───────────────────────────────────────────────────────
let overlayText;
try {
  overlayText = fs.readFileSync(overlayPath, 'utf8');
} catch (e) {
  fail('读不到 ' + overlayPath + '（' + e.code + '）');
}

const doc = YAML.parseDocument(overlayText, { uniqueKeys: true });
if (doc.errors.length) fail('覆盖层当前就不合法，先修好再动：' + doc.errors[0].message.split('\n')[0]);
const arr = doc.toJS();
if (!Array.isArray(arr)) fail('覆盖层顶层不是数组');

const ids = arr.map((x) => x && x.id).filter(Boolean);
for (const need of ['agent-default-model', PLUGIN_ID]) {
  if (!ids.includes(need)) fail(`覆盖层里没有 ${need} 条目 —— 上次崩溃的损坏还没修好，不许动`);
}

// ── 改之前先跑一次守卫（基线）──────────────────────────────────────────
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
function runGuard(extra = []) {
  const r = spawnSync(process.execPath, [path.join(here, 'verify-profile-overlay.mjs'), '--profile', profileDir, ...extra], {
          windowsHide: true,encoding: 'utf8',
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}
const before = runGuard(['--expect-entries', String(arr.length), '--require', 'agent-default-model,' + PLUGIN_ID]);
if (before.code !== 0) fail('改之前的守卫就没过，不许动：\n' + before.out);
say('改前守卫：' + before.out.trim().split('\n')[0]);

// ── 找出要改的两处 ─────────────────────────────────────────────────────
const idx = arr.findIndex((x) => x && x.id === PLUGIN_ID);
const dt = arr[idx];
const cfg = (dt && dt.config) || {};
const beforeTools = JSON.stringify(cfg.residentTools ?? null);
const beforePkgs = JSON.stringify(cfg.residentPackages ?? null);
const needTools = JSON.stringify(cfg.residentTools) !== JSON.stringify([ALL_SELECTED]);
const needPkgs = JSON.stringify(cfg.residentPackages) !== JSON.stringify([ALL_SELECTED]);

say('');
say('当前配置：');
say('  residentTools    = ' + beforeTools);
say('  residentPackages = ' + beforePkgs);
say('要改成：');
say(`  residentTools    = ["${ALL_SELECTED}"]  ${needTools ? '← 要改' : '（已经是了）'}`);
say(`  residentPackages = ["${ALL_SELECTED}"]  ${needPkgs ? '← 要改' : '（已经是了）'}`);

if (!needTools && !needPkgs) {
  say('');
  say('两处都已经是「全部勾选」，无需改动。');
  process.exit(0);
}

// ── 用 Document API 原地改（保留注释与原排版）────────────────────────────
const node = doc.getIn([idx]);
if (!node || typeof node.set !== 'function') {
  fail('取到的不是映射节点，放弃（不猜）：' + Object.prototype.toString.call(node));
}
const cfgNode = node.get('config');
if (!cfgNode || typeof cfgNode.set !== 'function') fail('该条目没有 config 节点，放弃（不猜）');

if (needTools) cfgNode.set('residentTools', [ALL_SELECTED]);
if (needPkgs) cfgNode.set('residentPackages', [ALL_SELECTED]);
const newOverlayText = doc.toString();

// ── 复验（内存里先验，不落盘）──────────────────────────────────────────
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
  const c2 = (dt2 && dt2.config) || {};
  if (JSON.stringify(c2.residentTools) !== JSON.stringify([ALL_SELECTED])) fail('改后 residentTools 不是全选，拒绝落盘');
  if (JSON.stringify(c2.residentPackages) !== JSON.stringify([ALL_SELECTED])) fail('改后 residentPackages 不是全选，拒绝落盘');
  for (const key of Object.keys(cfg)) {
    if (key === 'residentTools' || key === 'residentPackages') continue;
    if (JSON.stringify(c2[key]) !== JSON.stringify(cfg[key])) {
      fail(`改后 ${key} 变了（${JSON.stringify(cfg[key])} → ${JSON.stringify(c2[key])}），拒绝落盘`);
    }
  }
  const admBefore = arr.find((x) => x && x.id === 'agent-default-model');
  const admAfter = arr2.find((x) => x && x.id === 'agent-default-model');
  if (JSON.stringify(admAfter) !== JSON.stringify(admBefore)) fail('改后 agent-default-model 变了，拒绝落盘');
  say('');
  say('改后复验（内存里先验）：YAML 合法、条目数不变、两个必需条目都在、');
  say('  两个名单都是全选、其它配置项一字未动、默认模型条目一字未动');
}

if (!APPLY) {
  say('');
  say('—— 这是 --dry-run，一个字节都没写。确认无误后用 --apply 真改。');
  process.exit(0);
}

// ── 真改：先备份，再落盘 ───────────────────────────────────────────────
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
const bak = overlayPath + '.bak-before-allresident-' + stamp;
fs.copyFileSync(overlayPath, bak);
say('');
say('已备份：' + bak);

fs.writeFileSync(overlayPath, newOverlayText, 'utf8');

const after = runGuard([
  '--expect-entries', String(arr.length),
  '--require', 'agent-default-model,' + PLUGIN_ID,
  '--require-enabled', PLUGIN_ID,
  '--expect-resident-tools', ALL_SELECTED,
  '--expect-resident-packages', ALL_SELECTED,
]);
say('');
say('落盘后守卫：' + after.out.trim());
if (after.code !== 0) {
  say('');
  say('★ 落盘后守卫没过 —— 立刻回滚到备份。');
  fs.copyFileSync(bak, overlayPath);
  fail('已回滚到备份，配置未改变。');
}

say('');
say('完成：两个名单都已是「全部勾选」（不设限，以后新装的插件也照样常驻）。');
say('现在重启 DSH 生效；之后你在设置页取消不勾的工具即可。');
process.exit(0);
