#!/usr/bin/env node
/**
 * 打印桌面 runtime.json 的关键读数（只读）。
 * 为什么单独一个脚本：会话侧的图谱调用容易抢走工具选择，脚本由外部命令直接跑。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = os.homedir();
const candidates = [
  path.join(home, '.dsh', 'storages', 'dsh-tool-visibility', 'runtime.json'),
  path.join(home, '.dsh', 'storages', 'dsh-tool-visibility', 'boot.json'),
];

for (const file of candidates) {
  if (!fs.existsSync(file)) {
    console.log(`missing: ${file}`);
    continue;
  }
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  const d = json.diagnose ?? {};
  console.log(JSON.stringify({
    file: path.basename(file),
    at: json.at,
    version: json.version,
    hostLine: d.hostLine ?? '(absent)',
    restrictApplied: d.restrictApplied,
    denyCount: d.denyCount,
    keptCount: d.keptCount,
    restrictSkipReason: d.restrictSkipReason,
    restrictFailed: d.restrictFailed,
    agentsInstalled: d.agentsInstalled,
    lastRestrict: d.lastRestrict,
  }, null, 1));
}
