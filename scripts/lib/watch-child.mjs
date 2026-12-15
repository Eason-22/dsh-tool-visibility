#!/usr/bin/env node
/**
 * scripts/lib/watch-child.mjs —— 并发观察者（独立进程）
 *
 * ★ 为什么必须**独立进程**：跑自检用的是 spawnSync（**同步**）⇒ 主进程的
 *   事件循环在整轮跑批期间都被占住 ⇒ 同进程里的 setInterval 根本不会触发
 *   （实测：观察者记到 0 次变化，而跑批前后快照明明有变化）。
 *   ⇒ 观察者自己是一个子进程 ⇒ 它按自己的节奏采样，主进程同步跑批也不影响它。
 *
 * 用法：node watch-child.mjs <被盯的目录> <事件输出文件> [采样间隔毫秒]
 * 事件每行一条 JSON：{ t, file, kind, what? }
 */

import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2] ?? '';
const outFile = process.argv[3] ?? '';
const intervalMs = Number(process.argv[4] ?? 200);

/** 拍一份「只看 mtime + 体积」的快照（便宜 ⇒ 可以高频采样）。 */
function snapshot(current) {
  const out = new Map();
  const walk = (dirPath, depth) => {
    if (depth > 8) return;
    let entries = [];
    try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      let stat = null;
      try { stat = fs.lstatSync(full); } catch { continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) { walk(full, depth + 1); continue; }
      if (!stat.isFile()) continue;
      out.set(path.relative(dir, full).split(path.sep).join('/'), { mtimeMs: stat.mtimeMs, size: stat.size });
    }
  };
  walk(current, 0);
  return out;
}

function diff(before, after) {
  const added = [];
  const removed = [];
  const changed = [];
  for (const [file, info] of after) {
    if (!before.has(file)) { added.push(file); continue; }
    const prev = before.get(file);
    const what = [];
    if (prev.mtimeMs !== info.mtimeMs) what.push('mtime 变了');
    if (prev.size !== info.size) what.push(`体积变了(${prev.size}→${info.size})`);
    if (what.length) changed.push({ path: file, what });
  }
  for (const file of before.keys()) if (!after.has(file)) removed.push(file);
  return { added, removed, changed };
}

let previous = snapshot(dir);
const lines = [];
const timer = setInterval(() => {
  const now = snapshot(dir);
  const result = diff(previous, now);
  const at = Date.now();
  for (const file of result.added) lines.push(JSON.stringify({ t: at, file, kind: 'added' }));
  for (const file of result.removed) lines.push(JSON.stringify({ t: at, file, kind: 'removed' }));
  for (const item of result.changed) {
    lines.push(JSON.stringify({ t: at, file: item.path, kind: 'changed', what: item.what }));
  }
  if (lines.length) {
    try { fs.appendFileSync(outFile, lines.splice(0, lines.length).join('\n') + '\n', 'utf8'); } catch { /* 忽略 */ }
  }
  previous = now;
}, intervalMs);

// ★ 退出时把最后一批写出去（父进程 kill 之前会先停它）。
const flush = () => {
  if (lines.length) {
    try { fs.appendFileSync(outFile, lines.join('\n') + '\n', 'utf8'); } catch { /* 忽略 */ }
    lines.length = 0;
  }
};
process.on('SIGTERM', () => { flush(); process.exit(0); });
process.on('exit', flush);
