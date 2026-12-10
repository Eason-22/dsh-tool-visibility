// t30 web 端实测 · 第 2 轮：★ 本版的核心行为（点统计才变数 / 改下拉框不自动统计 / 边界 / 常驻页跟随）
// 全程走真实入口：点真实按钮、读真实路由；数字与「真实路由返回的按天表」逐项对账。
import fs from 'node:fs';
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/.tmp/t30-web';
fs.mkdirSync(OUT, { recursive: true });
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

// 切到「调用统计」
await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /调用统计/.test(e.textContent || '')); if (t) t.click(); });
await waitFor(() => !!document.querySelector('.stats-summary, .stats-metrics, .stats-hint'), '统计面板', 30000);
await sleep(2500);

// ★ 真路由的按天表（页面自己也是这么读的）—— 作为对账基准
const route = await page.evaluate(async () => {
  const r = await fetch('/dsh-tool-visibility/stats?days=10', { headers: { accept: 'application/json' } });
  const b = await r.json();
  return { status: r.status, ok: b.ok, days: b.daily?.days || [], windowDays: b.daily?.windowDays, calls: b.daily?.calls, scan: b.scan };
});
console.log('【真实路由 /dsh-tool-visibility/stats?days=10】 status=' + route.status + ' ok=' + route.ok
  + ' windowDays=' + route.windowDays + ' calls=' + route.calls + ' scan=' + JSON.stringify(route.scan));
const sumLastN = (n) => route.days.slice(-n).reduce((a, d) => a + (d.calls || 0), 0);

const readPanel = () => page.evaluate(() => {
  const summary = document.querySelector('.stats-summary');
  const metrics = [...document.querySelectorAll('.stats-metric')].map((m) => ({
    label: (m.querySelector('.stats-metric-label')?.textContent || '').trim(),
    value: (m.querySelector('.stats-metric-value')?.textContent || '').trim(),
  }));
  const hints = [...document.querySelectorAll('.stats-hint, .stats-partial-hint')].map((h) => (h.textContent || '').replace(/\s+/g, ' ').trim());
  const sel = document.querySelector('#dt-stats-days');
  return {
    summary: (summary?.textContent || '').replace(/\s+/g, ' ').trim(),
    calls: Number((metrics.find((m) => /次调用/.test(m.label))?.value || '0').replace(/[^\d]/g, '')),
    tools: Number((metrics.find((m) => /个工具/.test(m.label))?.value || '0').replace(/[^\d]/g, '')),
    sessions: Number((metrics.find((m) => /个会话/.test(m.label))?.value || '0').replace(/[^\d]/g, '')),
    hints, days: sel?.value ?? null,
    stamp: (hints.find((h) => /快照时间/.test(h)) || ''),
    noDaily: !!document.querySelector('.stats-no-daily'),
    toolRows: document.querySelectorAll('.stats-table tbody tr, table tbody tr').length,
  };
});

const before = await readPanel();
console.log('\n【改任何东西之前的面板读数】' + JSON.stringify(before));
await page.screenshot({ path: OUT + '/r02-01-before.png' }).catch(() => {});

// ── N1：点「统计」才出数（统计面板出数）
await page.evaluate(() => { const b = document.querySelector('[data-action="stats-run"]'); if (b) b.click(); });
await sleep(6000);
const afterRun = await readPanel();
console.log('【点「统计」之后的面板读数】' + JSON.stringify(afterRun));
await page.screenshot({ path: OUT + '/r02-02-after-run.png' }).catch(() => {});
rec('N1 统计面板出数（点「统计」后 次调用 > 0）', afterRun.calls > 0 && !afterRun.noDaily, `次调用=${afterRun.calls} / 工具=${afterRun.tools} / 会话=${afterRun.sessions}`);
rec('N1b 面板数字与真实路由的按天表对得上（默认 5 天窗口）',
  afterRun.calls === sumLastN(5), `面板=${afterRun.calls} 路由按天表最近 5 天合计=${sumLastN(5)}`);
rec('N1c 摘要写明窗口天数（上次统计：N 天 …）', /上次统计：(\d+) 天/.test(afterRun.summary) && afterRun.summary.includes('次调用'), afterRun.summary);
rec('N1d 「快照时间」是**刚点出来**的（不是旧存档那个）', /快照时间：2026-12-1[0]T/.test(afterRun.stamp) && afterRun.stamp !== before.stamp, `${before.stamp} → ${afterRun.stamp}`);

// ── N2：改下拉框**不**自动统计（改完数字不变、时间不变）
await page.evaluate(() => {
  const sel = document.querySelector('#dt-stats-days');
  if (!sel) return;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
  setter.call(sel, '10');
  sel.dispatchEvent(new Event('change', { bubbles: true }));
});
await sleep(5000);
const afterDays = await readPanel();
console.log('【改下拉框为 10 天之后（没点统计）】' + JSON.stringify(afterDays));
rec('N2 改下拉框本身生效了（select 变成 10）', afterDays.days === '10', `select=${afterDays.days}`);
rec('N2b ★ 改下拉框**不自动统计**（数字没变、快照时间没变）',
  afterDays.calls === afterRun.calls && afterDays.stamp === afterRun.stamp,
  `次调用 ${afterRun.calls} → ${afterDays.calls}；${afterRun.stamp} → ${afterDays.stamp}`);
await page.screenshot({ path: OUT + '/r02-03-days-changed.png' }).catch(() => {});

// ── N3：点「统计」才变数（改成 10 天窗口后再点一次）
await page.evaluate(() => { const b = document.querySelector('[data-action="stats-run"]'); if (b) b.click(); });
await sleep(6000);
const afterRun10 = await readPanel();
console.log('【再点「统计」之后】' + JSON.stringify(afterRun10));
rec('N3 ★ 点「统计」才变数（10 天窗口）', afterRun10.calls === sumLastN(10) && afterRun10.calls !== afterRun.calls,
  `面板=${afterRun10.calls} 路由 10 天合计=${sumLastN(10)}（改下拉框前是 ${afterRun.calls}）`);
rec('N3b 摘要天数跟着变成 10 天', /上次统计：10 天/.test(afterRun10.summary), afterRun10.summary);
await page.screenshot({ path: OUT + '/r02-04-run-10d.png' }).catch(() => {});

// ── B1：边界 选 1 天
await page.evaluate(() => {
  const sel = document.querySelector('#dt-stats-days');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
  setter.call(sel, '1');
  sel.dispatchEvent(new Event('change', { bubbles: true }));
});
await sleep(2500);
await page.evaluate(() => { const b = document.querySelector('[data-action="stats-run"]'); if (b) b.click(); });
await sleep(6000);
const oneDay = await readPanel();
console.log('【选 1 天 + 点统计】' + JSON.stringify(oneDay));
rec('B1 边界：选 1 天 ⇒ 数字 = 按天表最后 1 天', oneDay.calls === sumLastN(1) && oneDay.calls > 0,
  `面板=${oneDay.calls} 路由最后 1 天=${sumLastN(1)}（摘要：${oneDay.summary}）`);
await page.screenshot({ path: OUT + '/r02-05-one-day.png' }).catch(() => {});

// ── B2：边界 选 10 天
await page.evaluate(() => {
  const sel = document.querySelector('#dt-stats-days');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
  setter.call(sel, '10');
  sel.dispatchEvent(new Event('change', { bubbles: true }));
});
await sleep(2500);
await page.evaluate(() => { const b = document.querySelector('[data-action="stats-run"]'); if (b) b.click(); });
await sleep(6000);
const tenDay = await readPanel();
console.log('【选 10 天 + 点统计】' + JSON.stringify(tenDay));
rec('B2 边界：选 10 天 ⇒ 数字 = 按天表 10 天合计', tenDay.calls === sumLastN(10),
  `面板=${tenDay.calls} 路由 10 天合计=${sumLastN(10)}（摘要：${tenDay.summary}）`);
await page.screenshot({ path: OUT + '/r02-06-ten-day.png' }).catch(() => {});

// ── N4：常驻页次数跟随统计结果（fb50d29）
await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /常驻勾选/.test(e.textContent || '')); if (t) t.click(); });
await sleep(4000);
const resident = await page.evaluate(() => {
  const notes = [...document.querySelectorAll('.summary-note, .summary-note-live, .summary-bar')].map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const rows = [...document.querySelectorAll('.row-tool')].map((r) => ({
    name: (r.querySelector('.row-tool-name')?.textContent || '').trim(),
    calls: Number((r.querySelector('.row-calls')?.textContent || '0').replace(/[^\d]/g, '')),
  })).filter((r) => r.name);
  const groups = [...document.querySelectorAll('.group-row .row-title')].map((g) => (g.textContent || '').replace(/\s+/g, ' ').trim());
  return { notes: notes.slice(0, 6), rows: rows.slice(0, 12), groups: groups.slice(0, 8), toolCount: rows.length };
});
console.log('\n【常驻勾选页】' + JSON.stringify(resident));
const srcNote = resident.notes.find((n) => /点「统计」的榜|近 \d+ 天/.test(n));
rec('N4 常驻页说明改成「用你上次…点「统计」的榜（近 N 天）」', !!srcNote, srcNote || JSON.stringify(resident.notes));
rec('N4b 常驻页工具行的调用次数有非零值（跟随统计结果）', resident.rows.some((r) => r.calls > 0),
  `前 6 行：${JSON.stringify(resident.rows.slice(0, 6).map((r) => r.name + '=' + r.calls))}`);
await page.screenshot({ path: OUT + '/r02-07-resident.png' }).catch(() => {});

// ── 落盘副作用（宿主真的写了这个结果）
const snap = await page.snapshot();
const snapText = typeof snap === 'string' ? snap : JSON.stringify(snap, null, 2);
const hit = snapText.split('\n').filter((l) => /上次统计|次调用|个工具|个会话|快照时间|统计范围|近 \d+ 天|点「统计」的榜/.test(l)).slice(0, 26);
fs.writeFileSync(OUT + '/r02-snapshot.txt', hit.join('\n'));
console.log('\n=== snapshot 命中原文 ===');
console.log(hit.join('\n'));

console.log('\n=== 本轮结果 ===');
console.log(results.map((r) => `${r.ok ? 'PASS' : 'FAIL'} · ${r.name}`).join('\n'));
console.log(`\n共 ${results.length} 条，失败 ${results.filter((r) => !r.ok).length} 条。`);
