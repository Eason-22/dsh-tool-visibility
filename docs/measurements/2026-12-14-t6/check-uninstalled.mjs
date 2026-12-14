// check-uninstalled.mjs —— 只读验收（t12）：被卸载插件的工具**不许**再出现在载荷里
//
// 验收环境：本机真实卸载了 dsh-harness-one（**不要装回去**）。
// 判据：
//   ① 设置页载荷（快照路径 + ?refresh=1 现场重建两条）**都不含** feishu_doc_read / feishu_doc_write；
//   ② 那批真实存在的会话层工具（job_*/web_search/present/glob/grep/goal_*/todo_write/subagent/apply_patch…）
//      **一个都不能少**；
//   ③ 统计页把那两个标「已移除」。
import fs from 'node:fs';

const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/docs/measurements/2026-12-14-t6';
const GHOSTS = ['feishu_doc_read', 'feishu_doc_write'];
// ★ 真机那批**真实存在**的工具（宿主自带 / 会话层）—— 一个都不能被剪掉。
const MUST_KEEP = [
  'job_output', 'job_list', 'job_kill', 'present', 'glob', 'grep',
  'get_goal', 'create_goal', 'update_goal', 'todo_write', 'subagent', 'subagent_fork',
  'web_search', 'web_fetch', 'apply_patch', 'read', 'pwsh', 'write', 'edit',
  'send_message', 'list_agents', 'wait_agent', 'schedule_create', 'schedule_list',
  'skill', 'workflow', 'cua_run_code', 'list_subagent_models',
];

const task = await taskSpace('t12-check-' + Date.now());
const page = task.page('p1');
await page.goto('http://127.0.0.1:53305/?token=cMsnd4644HUnHXqkJqNa_OUaH0evRgO_FUeKZ2ZbswU', { timeout: 60000 })
  .catch((e) => console.log('goto err: ' + String(e).slice(0, 120)));
await page.waitForTimeout(9000);

const payload = async (q) => page.evaluate(async (query) => {
  const r = await fetch('/dsh-tool-visibility/settings' + query, { headers: { accept: 'application/json' } });
  return await r.json();
}, q);

const snap = await payload('');
const fresh = await payload('?refresh=1');
const snapNames = snap?.ownership?.hostToolNames || [];
const freshNames = fresh?.ownership?.hostToolNames || [];

console.log('快照路径：' + snapNames.length + ' 条；含幽灵？ ' + GHOSTS.filter((g) => snapNames.includes(g)).join(',') || '（无）');
console.log('现场重建：' + freshNames.length + ' 条；含幽灵？ ' + GHOSTS.filter((g) => freshNames.includes(g)).join(',') || '（无）');
const lost = MUST_KEEP.filter((n) => !freshNames.includes(n));
console.log('真实工具丢了哪些：' + (lost.length ? lost.join(',') : '（一个都没丢）') + '（应保留 ' + MUST_KEEP.length + ' 个）');

// 统计页：被移除的工具标「已移除」
const stats = await page.evaluate(async () => {
  const r = await fetch('/dsh-tool-visibility/stats', { headers: { accept: 'application/json' } });
  return await r.json();
});
const top = Array.isArray(stats?.stats?.top) ? stats.stats.top : [];
console.log('统计页 top 条数：' + top.length);
for (const g of GHOSTS) {
  const row = top.find((t) => t && t.name === g);
  console.log('  ' + g + '：' + (row ? ('在榜上（calls=' + row.calls + '）⇒ 页面该标「已移除」') : '不在榜上（统计里本来就没有它）'));
}

try { fs.mkdirSync(OUT, { recursive: true }); } catch { /* 已存在 */ }
fs.writeFileSync(OUT + '/t12-uninstalled.json', JSON.stringify({
  snapshotCount: snapNames.length,
  freshCount: freshNames.length,
  ghostsInSnapshot: GHOSTS.filter((g) => snapNames.includes(g)),
  ghostsInFresh: GHOSTS.filter((g) => freshNames.includes(g)),
  lostRealTools: lost,
  statsTop: top.length,
}, null, 2));
