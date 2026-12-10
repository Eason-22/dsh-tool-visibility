// t30 web 端实测 · 第 5 轮：★ 页面「重新可用」（数据文件放回来 ⇒ 数字回来了）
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
await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /调用统计/.test(e.textContent || '')); if (t) t.click(); });
await sleep(2500);
await page.evaluate(() => { const b = document.querySelector('[data-action="stats-run"]'); if (b) b.click(); });
await sleep(6000);
const panel = await page.evaluate(() => ({
  summary: (document.querySelector('.stats-summary')?.textContent || '').replace(/\s+/g, ' ').trim(),
  calls: Number((document.querySelector('.stats-metric-value')?.textContent || '0').replace(/[^\d]/g, '')),
  noDaily: !!document.querySelector('.stats-no-daily'),
  rows: document.querySelectorAll('.stats-table tbody tr, table tbody tr').length,
}));
console.log('【恢复后点「统计」】' + JSON.stringify(panel));
rec('★ 页面重新可用（数据放回来 ⇒ 数字回来、异常提示消失）', panel.calls > 0 && !panel.noDaily,
  `次调用=${panel.calls} 表格行=${panel.rows}`);
await page.screenshot({ path: OUT + '/r05-01-recovered.png' }).catch(() => {});

const route = await page.evaluate(async () => {
  const r = await fetch('/dsh-tool-visibility/stats?days=10', { headers: { accept: 'application/json' } });
  const b = await r.json();
  return { status: r.status, calls: b.daily?.calls, days: b.daily?.days?.map((d) => d.date + ':' + d.calls) };
});
console.log('【恢复后真实路由】' + JSON.stringify(route));
rec('真实路由恢复：10 天合计 = 1270', route.calls === 1270, JSON.stringify(route.calls));

console.log('\n=== 本轮结果 ===');
console.log(results.map((r) => `${r.ok ? 'PASS' : 'FAIL'} · ${r.name}`).join('\n'));
console.log(`\n共 ${results.length} 条，失败 ${results.filter((r) => !r.ok).length} 条。`);
