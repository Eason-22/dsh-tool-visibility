#!/usr/bin/env node
/**
 * docs/verify-desktop-0.1.3.mjs —— 0.1.3 桌面端真机读数（可重跑）
 *
 * 它读三份**宿主自己写下**的文件，给出三项读数，不改任何东西：
 *   ① boot.json        → 宿主实际加载的插件版本（证明新代码真的生效，不是只看源码）
 *   ② stats-snapshot.json → 点插件自己的「统计」之后写下的真实调用数（证明统计出数）
 *   ③ 会话存档 + 插件自己的 buildListDetail → 同一批工具上搜「密钥 vault」的命中数
 *      （对照：只写「密钥」时的命中数 —— 证明中英双语关键词真的扩大了命中）
 *
 * 用法：node docs/verify-desktop-0.1.3.mjs
 * 退出码：0 = 三项读数都拿到且符合预期；1 = 有项不符
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DATA = path.join(os.homedir(), '.dsh', 'storages', 'dsh-tool-visibility');

let failed = 0;
const check = (label, ok, detail) => {
  console.log(`  ${ok ? '[过]' : '[FAIL]'} ${label}${detail ? ` —— ${detail}` : ''}`);
  if (!ok) failed += 1;
};

/* ① 宿主实际加载的版本 */
console.log('① 宿主实际加载的插件版本（boot.json，宿主自己写的）');
const boot = JSON.parse(fs.readFileSync(path.join(DATA, 'boot.json'), 'utf8'));
console.log(`     version=${boot.version}  narrow=${boot.narrow}  写入=${boot.at || boot.generatedAt || '?'}`);
check('宿主加载的是 0.1.3（不是只看源码的 package.json）', boot.version === '0.1.3', `实读 ${boot.version}`);

/* ② 统计快照 */
console.log('\n② 统计快照（点插件自己的「统计」后写下的）');
const snapPath = path.join(DATA, 'stats-snapshot.json');
let snap = null;
if (fs.existsSync(snapPath)) snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
if (!snap) {
  check('stats-snapshot.json 存在', false);
} else {
  console.log(`     窗口=${snap.windowDays} 天  调用=${snap.calls} 次  工具=${snap.tools} 个  会话=${snap.sessions} 个`);
  console.log(`     本次统计时刻（statsGeneratedAt）=${snap.statsGeneratedAt}`);
  console.log(`     数据覆盖时刻（generatedAt）=${snap.generatedAt}`);
  const top = (snap.top || []).slice(0, 5).map((r) => `${r.name}=${r.calls}`).join('  ');
  console.log(`     前 5 名：${top}`);
  const jobOut = (snap.top || []).find((r) => r.name === 'job_output');
  console.log(`     job_output = ${jobOut ? jobOut.calls : '(不在榜上)'}${jobOut ? ' 次' : ''}`);
  check('统计出数（调用数 > 0）', Number(snap.calls) > 0, `${snap.calls} 次`);
  check('工具数 > 100（代理调用被正确归到真实工具头上）', Number(snap.tools) > 100, `${snap.tools} 个`);
  // ★ 关键：这次统计必须发生在**宿主最近一次启动之后**（证明是重启后的真机行为）
  const bootAt = Date.parse(boot.at || boot.generatedAt || '');
  const statAt = Date.parse(snap.statsGeneratedAt || '');
  check('本次统计发生在宿主最近一次启动之后（重启后的真机读数）',
    Number.isFinite(bootAt) && Number.isFinite(statAt) && statAt > bootAt,
    `boot=${boot.at || boot.generatedAt} < stats=${snap.statsGeneratedAt}`);
}

/* ③ 搜索：同一批真实工具上，中英双语 vs 只写中文 */
console.log('\n③ 搜索读数（同一批真实工具，插件自己的 buildListDetail）');
const stats = await import(`file://${path.join(ROOT, 'lib', 'tool-usage-stats.js').replace(/\\/g, '/')}`);
const index = await import(`file://${path.join(ROOT, 'lib', 'index.js').replace(/\\/g, '/')}`);

function sessionArchives() {
  const root = path.join(os.homedir(), '.dsh', 'sessions');
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name === 'session.v4.jsonl.zstd') {
        try { found.push({ p, m: fs.statSync(p).mtimeMs }); } catch { /* 忽略 */ }
      }
    }
  };
  walk(root, 0);
  found.sort((a, b) => b.m - a.m);
  return found;
}

/** 从存档里抽出这一份会话见过的**最大**工具表（每个会话自己一步的快照）。 */
function toolListOf(file, statsModule) {
  let buf;
  try { buf = fs.readFileSync(file); } catch { return null; }
  let text = '';
  try {
    for (const [s, e] of statsModule.splitZstdFrames(buf).frames) {
      try { text += zlib.zstdDecompressSync(buf.subarray(s, e)).toString('utf8'); } catch { /* 跳过坏帧 */ }
    }
  } catch { return null; }
  let tools = null;
  for (const line of text.split('\n')) {
    if (!line.includes('"request/header"')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    const list = ev.data?.header?.tools;
    if (Array.isArray(list) && list.length > (tools?.length || 0)) tools = list;
  }
  return tools;
}

// ★ 取「工具池最大」的那份存档：不同会话的工具表不一样（子代理更小），
//   要找含 vault_* 的那一份才验得出中英双语的效果。
let tools = null;
let archiveUsed = null;
for (const f of sessionArchives().slice(0, 80)) {
  const list = toolListOf(f.p, stats);
  if (list && list.length > (tools?.length || 0)) { tools = list; archiveUsed = f.p; }
}
if (!tools) {
  check('找到会话存档里的工具表', false);
} else {
  const rows = tools.map((t) => ({ name: t.name, description: t.description || '', package: '', packageZh: '' }));
  const zhOnly = index.buildListDetail(rows, '密钥', 50);
  const both = index.buildListDetail(rows, '密钥 vault', 50);
  console.log(`     取自 ${path.basename(path.dirname(archiveUsed))}`);
  console.log(`     工具池 ${rows.length} 个`);
  console.log(`     只写「密钥」      → ${(zhOnly.tools || []).length} 个命中`);
  console.log(`     写「密钥 vault」  → ${(both.tools || []).length} 个命中`);
  check('中英双语比只写中文命中更多', (both.tools || []).length > (zhOnly.tools || []).length,
    `${(zhOnly.tools || []).length} → ${(both.tools || []).length}`);
}

/* ④ 被收起工具的描述：读宿主真实返回的转存件，断言「有描述」且「不是（无描述）」 */
console.log('\n④ 被收起工具的描述（宿主真实返回的转存件）');
const OUTPUT_FILE = path.join(HERE, 'measurements', '2026-12-12-tool-output.txt');
if (!fs.existsSync(OUTPUT_FILE)) {
  check('宿主输出转存件存在', false);
} else {
  const raw = fs.readFileSync(OUTPUT_FILE, 'utf8');
  const line = raw.split('\n').find((l) => l.startsWith('vault_apply ——'));
  const params = raw.split('\n').find((l) => l.trim().startsWith('参数：dir'));
  console.log(`     描述行：${(line || '(缺)').slice(0, 110)}`);
  console.log(`     参数行：${(params || '(缺)').slice(0, 110)}`);
  check('被收起工具有真实描述（不是「（无描述）」）',
    Boolean(line) && !line.includes('（无描述）') && line.length > 30);
  check('被收起工具有真实参数（不是「无参数」）',
    Boolean(params) && !params.includes('无参数'));
}

console.log(`\n${failed === 0 ? '结论：四项读数全部符合预期' : `结论：${failed} 项不符`}`);
process.exit(failed === 0 ? 0 : 1);
