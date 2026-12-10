// t30 web 端实测 · 第 3 轮：N4 常驻页说明（ⓘ 弹层里）+ 失败路径前的基线读数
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

// ── 先在「调用统计」页点一次「统计」，让常驻页有可跟随的结果
await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /调用统计/.test(e.textContent || '')); if (t) t.click(); });
await sleep(2000);
await page.evaluate(() => { const b = document.querySelector('[data-action="stats-run"]'); if (b) b.click(); });
await sleep(6000);
const statsAfterRun = await page.evaluate(() => ({
  summary: (document.querySelector('.stats-summary')?.textContent || '').replace(/\s+/g, ' ').trim(),
  calls: Number((document.querySelector('.stats-metric-value')?.textContent || '0').replace(/[^\d]/g, '')),
}));
console.log('【统计页点过一次统计】' + JSON.stringify(statsAfterRun));

// ── 回常驻勾选页：点 ⓘ 读弹层里的口径说明（N4）
await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /常驻勾选/.test(e.textContent || '')); if (t) t.click(); });
await sleep(3000);
await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((e) => (e.getAttribute('aria-label') || '').includes('口径说明')); if (b) b.click(); });
await sleep(1500);
const pop = await page.evaluate(() => {
  const body = document.querySelector('.summary-scope-pop-body');
  const title = document.querySelector('.summary-scope-pop-title');
  return {
    hasPop: !!body,
    title: (title?.textContent || '').trim(),
    body: (body?.textContent || '').replace(/\s+/g, ' ').trim(),
  };
});
console.log('【ⓘ 弹层原文】' + JSON.stringify(pop, null, 1));
await page.screenshot({ path: OUT + '/r03-01-scope-note.png' }).catch(() => {});
rec('N4 ★ 常驻页口径说明指向「上次点『统计』的那份榜（近 N 天）」',
  /点「统计」的榜/.test(pop.body) && /近 \d+ 天/.test(pop.body),
  pop.body || '(弹层没打开)');
rec('N4b 常驻页口径说明**不再**说「每天过 0 点自动扫」', !/每天过 0 点自动扫|来自按天表/.test(pop.body), pop.body);

// 弹层里的原文（写进证据）
fs.writeFileSync(OUT + '/r03-scope-note.txt', pop.body || '(空)');
console.log('\n=== 本轮结果 ===');
console.log(results.map((r) => `${r.ok ? 'PASS' : 'FAIL'} · ${r.name}`).join('\n'));
console.log(`\n共 ${results.length} 条，失败 ${results.filter((r) => !r.ok).length} 条。`);
