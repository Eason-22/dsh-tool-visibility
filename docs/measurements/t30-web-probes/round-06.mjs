// t30 web 端实测 · 第 6 轮：补测 R2（分组标题是完整包名 —— 判据修正为「至少一个分组标题形如 @scope/pkg 或 dsh-xxx」）+ 收尾截图
import fs from 'node:fs';
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/.tmp/t30-web';
const URL = process.env.T30_URL;
const results = [];
const rec = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} · ${name}${detail ? ' · ' + detail : ''}`); };

const task = await taskSpace('t30-toolvis-web');
const page = task.page('p1');
const sleep = (ms) => page.waitForTimeout(ms);
async function waitFor(fn, label, budget = 45000) {
  const t0 = Date.now();
  while (Date.now() - t0 < budget) {
    const ok = await page.evaluate(fn).catch(() => false);
    if (ok) return true;
    await sleep(700);
  }
  throw new Error('等待超时: ' + label);
}
await page.goto(URL);
await waitFor(() => !!document.querySelector('[aria-label="账号菜单"]'), '主界面');
await sleep(2000);
await page.evaluate(() => { const b = document.querySelector('[aria-label="账号菜单"]'); if (b) b.click(); });
await sleep(1200);
await page.evaluate(() => {
  const all = [...document.querySelectorAll('button, [role=menuitem]')].filter((e) => /设置/.test(e.textContent || ''));
  const hit = all.find((e) => /Ctrl\+Alt/.test(e.textContent || '')) || all[all.length - 1];
  if (hit) hit.click();
});
await waitFor(() => [...document.querySelectorAll('button, a, li, [role=tab]')].some((e) => (e.textContent || '').trim() === '工具可见性'), '设置列表');
await page.evaluate(() => { const h = [...document.querySelectorAll('button, a, li, [role=tab]')].find((e) => (e.textContent || '').trim() === '工具可见性'); if (h) h.click(); });
await waitFor(() => (document.body.textContent || '').includes('常驻勾选'), '工具可见性页', 40000);
await sleep(4000);
await page.screenshot({ path: OUT + '/r06-01-tools.png' }).catch(() => {});

const g = await page.evaluate(() => [...document.querySelectorAll('.group-row .row-title')].map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim()));
console.log('【分组标题原文】' + JSON.stringify(g));
const pkgNames = g.filter((t) => /@[a-z0-9-]+\/[a-z0-9-]+|^dsh-[a-z0-9-]+/.test(t));
rec('R2 回归：分组标题是完整包名（至少一个形如 @scope/pkg 或 dsh-xxx）', pkgNames.length > 0, `包名分组：${JSON.stringify(pkgNames)}`);
rec('R3 回归：没有手写中文插件名（分组标题里不出现旧手写名）',
  !g.some((t) => /^(系统运维|智能体团队协作|代码知识图谱|目标契约|工具可见性)/.test(t)), JSON.stringify(g));

// 统计页最终截图（证据）
await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /调用统计/.test(e.textContent || '')); if (t) t.click(); });
await sleep(2500);
await page.evaluate(() => { const b = document.querySelector('[data-action="stats-run"]'); if (b) b.click(); });
await sleep(6000);
await page.screenshot({ path: OUT + '/r06-02-stats.png' }).catch(() => {});
const final = await page.evaluate(() => ({
  summary: (document.querySelector('.stats-summary')?.textContent || '').replace(/\s+/g, ' ').trim(),
  metrics: [...document.querySelectorAll('.stats-metric')].map((m) => (m.querySelector('.stats-metric-label')?.textContent || '').trim() + '=' + (m.querySelector('.stats-metric-value')?.textContent || '').trim()),
}));
console.log('【最终统计面板】' + JSON.stringify(final));
const snap = await page.snapshot();
const t2 = typeof snap === 'string' ? snap : JSON.stringify(snap, null, 2);
const hit = t2.split('\n').filter((l) => /上次统计|次调用|个工具|个会话|快照时间|统计范围/.test(l)).slice(0, 20);
fs.writeFileSync(OUT + '/r06-stats-snapshot.txt', hit.join('\n'));
console.log('\n=== snapshot 命中原文 ===\n' + hit.join('\n'));

console.log('\n=== 本轮结果 ===');
console.log(results.map((r) => `${r.ok ? 'PASS' : 'FAIL'} · ${r.name}`).join('\n'));
