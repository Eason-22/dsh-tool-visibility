#!/usr/bin/env node
/**
 * scripts/lib/sync-child.mjs —— 隔离副本的同步器（独立进程）
 *
 * ★ 干什么：把**源目录**（真机生产目录）里变了的文件复制到**目标目录**（隔离副本）。
 *   ⇒ 隔离副本里的读数**跟着真机走**（不会落后一代），
 *     而自检的**写**只落在副本里（写不穿回真机 —— 副本是拷贝）。
 *
 * ★ 为什么必须独立进程：跑自检用的是 spawnSync（同步）⇒ 主进程事件循环被占住
 *   ⇒ 同进程的定时器不会触发（与 scripts/lib/watch-child.mjs 同一个理由）。
 *
 * 用法：node sync-child.mjs <源目录> <目标目录> [间隔毫秒]
 */

import fs from 'node:fs';
import path from 'node:path';

const src = process.argv[2] ?? '';
const dest = process.argv[3] ?? '';
const intervalMs = Number(process.argv[4] ?? 300);

/** 记一份「只看 mtime + 体积」的快照（便宜）。 */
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
      out.set(path.relative(dirPath, full).split(path.sep).join('/'), { mtimeMs: stat.mtimeMs, size: stat.size, full });
    }
  };
  walk(current, 0);
  return out;
}

let previous = snapshot(src);
const timer = setInterval(() => {
  const now = snapshot(src);
  for (const [rel, info] of now) {
    const prev = previous.get(rel);
    if (prev && prev.mtimeMs === info.mtimeMs && prev.size === info.size) continue;
    const target = path.join(dest, ...rel.split('/'));
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(info.full, target);
    } catch { /* 读不到/写不了就跳过（同步器只管尽力而为） */ }
  }
  // 源里没了的文件 ⇒ 副本里也删掉（保持两边一致）
  for (const rel of previous.keys()) {
    if (now.has(rel)) continue;
    try { fs.rmSync(path.join(dest, ...rel.split('/')), { force: true }); } catch { /* 忽略 */ }
  }
  previous = now;
}, intervalMs);
if (timer.unref) timer.unref();

process.on('SIGTERM', () => process.exit(0));
process.on('exit', () => { clearInterval(timer); });
