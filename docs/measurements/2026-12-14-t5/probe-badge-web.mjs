// probe-badge-web.mjs —— web 实例（WSL 5601）：统计页「已移除」徽标的判据核对（**只读**）
//
// 判据：
//   ① 在宿主注册表里的工具（read / present / job_list）⇒ **不标**「已移除」
//   ② 真不在注册表里的工具（随便一个没注册过的名字）⇒ **标**「已移除」
//   ③ 设置页列表里能搜到注册表里的工具
import fs from 'node:fs';

const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/docs/measurements/2026-12-14-t5';
const OWN = '//wsl.localhost/Ubuntu-22.04/home/fg/.dsh/storages/dsh-tool-visibility/tool-ownership.json';

const task = await taskSpace('t5-badge-web-' + Date.now());
const page = task.page('p1');
await page.goto('http://127.0.0.1:5601/?token=MHYqvz0aHQQ0TDy614XQa-g_uvuMPH9BvQQWb-gq9ks', { timeout: 60000 }).catch((e) => console.log('goto err: ' + String(e).slice(0, 120)));
await page.waitForTimeout(10000);

const payload = await page.evaluate(async () => {
  const r = await fetch('/dsh-tool-visibility/settings', { headers: { accept: 'application/json' } });
  const j = await r.json();
  return { names: j?.ownership?.hostToolNames || [], visible: j?.ownership?.visibleToolNames || [] };
});
console.log('工具全集=' + payload.names.length + '；可见集=' + payload.visible.length);

let persisted = [];
try { persisted = JSON.parse(fs.readFileSync(OWN, 'utf8')).hostToolNames || []; } catch (e) { console.log('落盘归属表读不到：' + e.message); }
const inTable = (n) => persisted.includes(n) || payload.names.includes(n);
const probes = ['read', 'present', 'job_list', 'release_board', 't5_never_registered_tool'];
console.log('各名字在不在宿主注册表里：' + JSON.stringify(probes.map((n) => n + '=' + inTable(n))));

const stats = await page.evaluate(async () => {
  const r = await fetch('/dsh-tool-visibility/stats', { headers: { accept: 'application/json' } });
  const j = await r.json();
  const rows = Array.isArray(j?.top) ? j.top : (Array.isArray(j?.stats?.top) ? j.stats.top : []);
  return rows.map((x) => x?.name);
});
console.log('统计页 top 里的名字（前 12）：' + JSON.stringify(stats.slice(0, 12)));
console.log('统计页 top 里含 read=' + stats.includes('read') + '；含 present=' + stats.includes('present'));

await task.finish({ keep: [] });
