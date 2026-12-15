#!/usr/bin/env node
/**
 * probe-tool-table.mjs —— 只读探针：把**宿主真正发给模型的工具表**读出来。
 *
 * ★ 数据源只有一个：会话归档 `<DSH_HOME>/sessions/**\/session.v4.jsonl.zstd` 里
 *   `request/header` 事件的 `data.header.tools[].name`。
 *   那是宿主发给模型的请求头 —— 也就是「模型看得见什么」的**唯一权威读数**。
 *
 * ★ 为什么不用 `cordis_inspect` 的 Tool.listTools：它返回每个工具的**完整 schema**，
 *   几百个工具会把上下文撑爆；这里只要**名字集合**，能直接回答
 *   「read / pwsh / 两个元工具在不在表里」。
 *
 * 用法：
 *   node docs/measurements/probes/probe-tool-table.mjs                # 扫全部会话（按 mtime 新→旧）
 *   node docs/measurements/probes/probe-tool-table.mjs --file <path>  # 只看某一份归档
 *   node docs/measurements/probes/probe-tool-table.mjs --names         # 打印名字集合
 *   node docs/measurements/probes/probe-tool-table.mjs --json         # 输出 JSON
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const SESSIONS_ROOT = path.join(DSH_HOME, 'sessions');

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const opt = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : null;
};

/** 本次实验要盯的那几个工具名 */
const WATCH = ['read', 'pwsh', 'tool_visibility_list', 'tool_visibility_invoke'];

/** 解 zstd 的**最长可解前缀**（归档是活文件，可能停在半个帧上）。 */
function decodeZstdPrefix(buf) {
  return new Promise((resolve) => {
    const dec = zlib.createZstdDecompress();
    const chunks = [];
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      resolve({
        text: Buffer.concat(chunks).toString('utf8'),
        error: error ? String(error.message || error) : null,
      });
    };
    dec.on('data', (chunk) => chunks.push(chunk));
    dec.on('error', (chunk) => finish(error));
    dec.on('end', () => finish(null));
    dec.on('close', () => finish(null));
    dec.end(buf);
  });
}

/** 列出全部会话归档（mtime 新→旧）。 */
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

/** 从归档正文里抽出所有 request/header 的工具名集合（按出现顺序）。 */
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
      at: event.at ?? event.timestamp ?? event.time ?? null,
      type: event.type ?? null,
      seq: event.seq ?? null,
      count: tools.length,
      names: tools.map((tool) => tool?.name).filter((n) => typeof n === 'string'),
    });
  }
  return rows;
}

/** 归档开头那条 session 事件（判主/子代理用）。 */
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

const only = opt('--file');
const wantNames = has('--names');
const asJson = has('--json');

const files = only
  ? [{ file: path.resolve(only), mtime: fs.existsSync(only) ? fs.statSync(only).mtimeMs : 0 }]
  : listSessions();

const report = [];
for (const item of files) {
  let buf;
  try { buf = fs.readFileSync(item.file); } catch { continue; }
  const { text, error } = await decodeZstdPrefix(buf);
  if (!text) continue;
  const header = parseSessionHeader(text);
  const rows = collectHeaders(text);
  report.push({
    file: item.file,
    rel: path.relative(DSH_HOME, item.file),
    mtime: new Date(item.mtime).toISOString(),
    truncated: Boolean(error),
    session: header,
    headers: rows,
  });
}

if (asJson) {
  console.log(JSON.stringify(report, null, 1));
  process.exit(0);
}

for (const entry of report) {
  const label = entry.rel.replace(/[\\/]/g, '\\');
  const kind = entry.session
    ? `origin=${entry.session.origin ?? '(root)'} depth=${entry.session.delegationDepth} id=${entry.session.id ?? '?'}`
    : 'session 头读不到';
  console.log(`\n=== ${label}`);
  console.log(`    ${kind} | mtime=${entry.mtime}${entry.truncated ? ' | 归档只解到前缀' : ''} | 请求头 ${entry.headers.length} 条`);
  if (!entry.headers.length) continue;
  for (const row of entry.headers) {
    const seen = WATCH.map((name) => `${name}=${row.names.includes(name) ? '在' : '缺'}`).join(' ');
    console.log(`    [${row.at ?? 'no-at'}] line=${row.line} 工具数=${row.count}  ${seen}`);
    if (wantNames) console.log('      ' + row.names.join(' '));
  }
}
