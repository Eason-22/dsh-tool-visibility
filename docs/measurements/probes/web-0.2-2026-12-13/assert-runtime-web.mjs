/**
 * web 侧收窄读数断言（只读，WSL 里跑）—— 证明 0.2.x 老宿主线上收窄真的在跑
 *
 * 用法（WSL 内）：
 *   node assert-runtime-web.mjs
 *   （DSH_HOME 默认 /home/fg/.dsh；插件数据目录 = DSH_HOME/storages/dsh-tool-visibility）
 *
 * 断言口径与 lib/index.js 生产判定同源：
 *   restrictApplied > 0 / denyCount > 0 / restrictSkipReason === null
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const file = path.join(DSH_HOME, 'storages', 'dsh-tool-visibility', 'runtime.json');
const d = JSON.parse(fs.readFileSync(file, 'utf8'));
const g = d.diagnose || {};

let fail = 0;
const check = (ok, label, detail) => {
  console.log((ok ? '  [过] ' : '  [不过] ') + label + (detail ? ' —— ' + detail : ''));
  if (!ok) fail += 1;
};

console.log('runtime.json =', file);
console.log('version =', d.version, ' at =', d.at);
check(d.version === '0.1.4', '插件版本是 0.1.4', 'version=' + d.version);
check((g.restrictApplied ?? 0) > 0, 'restrict 至少执行过一次', 'restrictApplied=' + g.restrictApplied);
check((g.denyCount ?? 0) > 0, '确实收掉了一批工具', 'denyCount=' + g.denyCount);
check((g.keptCount ?? 0) > 0, '同时也留下了一批常驻工具', 'keptCount=' + g.keptCount);
check(g.restrictSkipReason == null, '没有被静默跳过', String(g.restrictSkipReason));
check(g.restrictFailed == null, '没有失败记录', String(g.restrictFailed));
check((g.agentsInstalled ?? 0) > 0, '至少给一个会话装上了收窄', 'agentsInstalled=' + g.agentsInstalled);
console.log('lastRestrict =', JSON.stringify(g.lastRestrict));
process.exit(fail === 0 ? 0 : 1);
