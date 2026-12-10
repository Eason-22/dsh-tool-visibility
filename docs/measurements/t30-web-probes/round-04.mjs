// t30 web 端实测 · 第 4 轮：★ 失败路径（统计数据文件已被移走）
// 判据：页面**不许崩**；统计面板要如实说「表是空的/还没扫到」；工具清单照常能加载。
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
// ★ 重新载入页面（走真实入口：整页刷新）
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
await page.screenshot({ path: OUT + '/r04-01-tools.png' }).catch(() => {});

// 工具清单照常能加载（失败路径下页面不许半瘫）
const list = await page.evaluate(() => ({
  groups: document.querySelectorAll('.group-row').length,
  checkboxes: document.querySelectorAll('input[type=checkbox]').length,
  bodyLen: (document.body.textContent || '').length,
  hasErr: /出错了|加载失败|不能为 is not a function|unexpected token/i.test(document.body.textContent || ''),
}));
rec('F1a 失败路径下工具清单照常加载（分组/勾选框都在）', list.groups > 0 && list.checkboxes > 0, JSON.stringify(list));
rec('F1b 页面没有报错条', !list.hasErr, `hasErr=${list.hasErr}`);

// 统计面板：如实说「表是空的」
await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /调用统计/.test(e.textContent || '')); if (t) t.click(); });
await sleep(2500);
const panel = await page.evaluate(() => {
  const hints = [...document.querySelectorAll('.stats-hint, .stats-partial-hint')].map((h) => (h.textContent || '').replace(/\s+/g, ' ').trim());
  return {
    summary: (document.querySelector('.stats-summary')?.textContent || '').replace(/\s+/g, ' ').trim(),
    metrics: document.querySelectorAll('.stats-metric').length,
    noDaily: !!document.querySelector('.stats-no-daily'),
    hints,
    bodyText: (document.querySelector('.stats-body')?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300),
  };
});
console.log('【统计面板读数（文件已移走）】' + JSON.stringify(panel, null, 1));
await page.screenshot({ path: OUT + '/r04-02-stats-empty.png' }).catch(() => {});
rec('F1c 统计面板如实显示「表是空的」（没画指标区、给出异常/未扫到的说明）',
  panel.noDaily && panel.metrics === 0 && panel.hints.length > 0,
  `noDaily=${panel.noDaily} metrics=${panel.metrics} hints=${JSON.stringify(panel.hints)}`);

// 点「统计」在空表下也不许崩
await page.evaluate(() => { const b = document.querySelector('[data-action="stats-run"]'); if (b) b.click(); });
await sleep(5000);
const afterRun = await page.evaluate(() => ({
  summary: (document.querySelector('.stats-summary')?.textContent || '').replace(/\s+/g, ' ').trim(),
  metrics: document.querySelectorAll('.stats-metric').length,
  noDaily: !!document.querySelector('.stats-no-daily'),
  hints: [...document.querySelectorAll('.stats-hint, .stats-partial-hint')].map((h) => (h.textContent || '').replace(/\s+/g, ' ').trim()),
  hasErr: /出错了|加载失败|is not a function/i.test(document.body.textContent || ''),
}));
console.log('【空表下再点一次「统计」】' + JSON.stringify(afterRun));
rec('F1d 空表下点「统计」不崩、说明不变', !afterRun.hasErr && afterRun.noDaily, JSON.stringify({ noDaily: afterRun.noDaily, hints: afterRun.hints }));
await page.screenshot({ path: OUT + '/r04-03-stats-empty-after-run.png' }).catch(() => {});

// 真实路由的返回（原文）
const route = await page.evaluate(async () => {
  const r = await fetch('/dsh-tool-visibility/stats?days=10', { headers: { accept: 'application/json' } });
  const b = await r.json();
  return { status: r.status, ok: b.ok, windowDays: b.daily?.windowDays, calls: b.daily?.calls, daysLen: b.daily?.days?.length, day0: b.daily?.days?.[0] };
});
console.log('【真实路由（文件移走后）】' + JSON.stringify(route));
rec('F1e 真实路由在表为空时仍返回 200 + 空按天表（不 500）', route.status === 200 && route.ok === true && route.calls === 0,
  JSON.stringify(route));

const snap = await page.snapshot();
const t = typeof snap === 'string' ? snap : JSON.stringify(snap, null, 2);
const hit = t.split('\n').filter((l) => /工具调用统计表|还没统计过|快照时间|统计范围|没有记录到调用/.test(l)).slice(0, 16);
fs.writeFileSync(OUT + '/r04-snapshot.txt', hit.join('\n'));
console.log('\n=== snapshot 命中原文（失败路径） ===');
console.log(hit.join('\n'));

console.log('\n=== 本轮结果 ===');
console.log(results.map((r) => `${r.ok ? 'PASS' : 'FAIL'} · ${r.name}`).join('\n'));
console.log(`\n共 ${results.length} 条，失败 ${results.filter((r) => !r.ok).length} 条。`);
