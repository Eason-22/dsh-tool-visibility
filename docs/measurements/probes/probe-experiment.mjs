#!/usr/bin/env node
/**
 * probe-experiment.mjs —— 对照实验的**一个面**：读「此刻生效的工具表」。
 *
 * ★ 读数有两个来源，两个都要看：
 *   ① 模型工具表：会话归档里 `request/header` 的 `data.header.tools[].name`
 *      —— 这是**宿主真正发给模型**的工具表（模型看得见什么 = 这里）。
 *   ② 插件运行时读数：<DSH_HOME>/storages/dsh-tool-visibility/runtime.json 的 diagnose
 *      —— 插件自己写的（收窄执行了几次、收掉几个、留几个）。
 *
 * 用法：
 *   node docs/measurements/probes/probe-experiment.mjs --session <会话目录名>   # 只看某个会话
 *   node docs/measurements/probes/probe-experiment.mjs --label "narrow:false"     # 给这一轮打标签
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const SESSIONS_ROOT = path.join(DSH_HOME, 'sessions');
const DATA_DIR = path.join(DSH_HOME, 'storages', 'dsh-tool-visibility');

const argv = process.argv.slice(2);
const opt = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : null; };
const sessionFilter = opt('--session');
const label = opt('--label') ?? '(无标签)';

const WATCH = ['read', 'pwsh', 'tool_visibility_list', 'tool_visibility_invoke'];

function decodeZstdPrefix(buf) {
  return new Promise((resolve) => {
    const dec = zlib.createZstdDecompress();
    const chunks = [];
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      resolve({ text: Buffer.concat(chunks).toString('utf8'), error: error ? String(error.message || error) : null });
    };
    dec.on('data', (c) => chunks.push(c));
    dec.on('error', (e) => finish(e));
    dec.on('end', () => finish(null));
    dec.on('close', () => finish(null));
    dec.end(buf);
  });
}

function listSessions() {
  if (!fs.existsSync(SESSIONS_ROOT)) return [];
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full, depth + 1); continue; }
      if (entry.name !== 'session.v4.jsonl.zstd') continue;
      try { found.push({ file: full, mtime: fs.statSync(full).mtimeMs }); } catch { /* 忽略 */ }
    }
  };
  walk(SESSIONS_ROOT, 0);
  found.sort((a, b) => b.mtime - a.mtime);
  return found;
}

function parseSessionHeader(text) {
  const lines = text.split('\n');
  if (!text.endsWith('\n')) lines.pop();
  for (const line of lines) {
    if (!line.includes('"type":"session"')) continue;
    try {
      const event = JSON.parse(line);
      if (event?.type !== 'session') continue;
      return {
        origin: typeof event.origin === 'string' ? event.origin : null,
        delegationDepth: Number.isSafeInteger(event.delegationDepth) ? event.delegationDepth : 0,
        id: typeof event.id === 'string' ? event.id : null,
      };
    } catch { /* 坏行 */ }
  }
  return null;
}

function collectHeaders(text) {
  const rows = [];
  let idx = 0;
  for (const line of text.split('\n')) {
    idx += 1;
    if (!line.includes('"request/header"')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const tools = event?.data?.header?.tools;
    if (!Array.isArray(tools) || tools.length === 0) continue;
    rows.push({
      line: idx,
      time: event.time ?? null,
      iso: Number.isSafeInteger(event.time) ? new Date(event.time).toISOString() : null,
      seq: event.seq ?? null,
      reason: event?.data?.reason ?? null,
      count: tools.length,
      names: tools.map((t) => t?.name).filter((n) => typeof n === 'string'),
    });
  }
  return rows;
}

console.log(`### 对照实验读数 · ${label}`);
console.log(`### 采集时刻：${new Date().toISOString()}`);

// ② 插件运行时读数
for (const file of ['runtime.json', 'boot.json']) {
  const full = path.join(DATA_DIR, file);
  if (!fs.existsSync(full)) { console.log(`\n[${file}] 不存在`); continue; }
  let json;
  try { json = JSON.parse(fs.readFileSync(full, 'utf8')); } catch (e) { console.log(`\n[${file}] 解析失败：${e.message}`); continue; }
  const d = json.diagnose ?? {};
  console.log(`\n[${file}] at=${json.at} version=${json.version} narrow=${json.narrow ?? '(未记录)'}`);
  console.log(`  hostLine=${d.hostLine ?? '(缺失)'}  restrictApplied=${d.restrictApplied}  denyCount=${d.denyCount}  keptCount=${d.keptCount}`);
  console.log(`  restrictSkipReason=${JSON.stringify(d.restrictSkipReason ?? null)}  restrictFailed=${JSON.stringify(d.restrictFailed ?? null)}  agentsInstalled=${d.agentsInstalled}`);
  console.log(`  lastProvider=${JSON.stringify(d.lastProvider ?? null)}  providerRegistered=${d.providerRegistered}  providerCalls=${d.providerCalls}`);
  console.log(`  protectBreakdown=${JSON.stringify(d.protectBreakdown ?? null)}`);
  console.log(`  lastRestrict=${JSON.stringify(d.lastRestrict ?? null)}`);
}

// ① 模型工具表
const files = listSessions().filter((item) => !sessionFilter || item.file.includes(sessionFilter));
for (const item of files.slice(0, 6)) {
  let buf;
  try { buf = fs.readFileSync(item.file); } catch { continue; }
  const { text } = await decodeZstdPrefix(buf);
  if (!text) continue;
  const header = parseSessionHeader(text);
  const rows = collectHeaders(text);
  if (!rows.length) continue;
  console.log(`\n=== 会话 ${path.basename(path.dirname(item.file))}（${header?.origin ?? '(root)'} depth=${header?.delegationDepth ?? '?'}）`);
  const last = rows[rows.length - 1];
  console.log(`  最新一条 request/header：${last.iso}（line=${last.line}，共 ${rows.length} 条）`);
  console.log(`  工具数=${last.count}`);
  for (const name of WATCH) console.log(`    ${name.padEnd(26)} ${last.names.includes(name) ? '在表里' : '不在表里'}`);
  console.log(`  工具名集合：${last.names.join(' ')}`);
}
