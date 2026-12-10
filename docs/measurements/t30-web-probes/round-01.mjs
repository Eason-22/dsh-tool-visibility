// t30 web 端实测 · 第 1 轮：走到插件设置页 + 正常路径（统计面板出数）+ 回归（0.1.0 老能力）
// 用法：ego-browser nodejs -e "await import('file:///C:/.../round-01.mjs')"   （URL 从环境变量 T30_URL 读）
import fs from 'node:fs';
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/.tmp/t30-web';
fs.mkdirSync(OUT, { recursive: true });
const URL = process.env.T30_URL;
if (!URL) { console.log('缺少 T30_URL'); process.exit(2); }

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
await sleep(2500);
await page.screenshot({ path: OUT + '/r01-01-main.png' }).catch(() => {});

// 走真实入口：账号菜单 → 设置 → 工具可见性
await page.evaluate(() => { const b = document.querySelector('[aria-label="账号菜单"]'); if (b) b.click(); });
await waitFor(() => [...document.querySelectorAll('button, [role=menuitem]')].some((e) => /设置/.test(e.textContent || '') && /Ctrl\+Alt/.test(e.textContent || '')), '设置菜单');
// ★ 点**账号菜单里**那个「设置」（带 Ctrl+Alt 快捷键提示的那个）——别点左侧栏里的同名页签
await page.evaluate(() => {
  const all = [...document.querySelectorAll('button, [role=menuitem]')].filter((e) => /设置/.test(e.textContent || ''));
  const hit = all.find((e) => /Ctrl\+Alt/.test(e.textContent || '')) || all[all.length - 1];
  if (hit) hit.click();
});
await waitFor(() => [...document.querySelectorAll('button, a, li, [role=tab]')].some((e) => (e.textContent || '').trim() === '工具可见性'), '设置列表');
await page.evaluate(() => { const h = [...document.querySelectorAll('button, a, li, [role=tab]')].find((e) => (e.textContent || '').trim() === '工具可见性'); if (h) h.click(); });
await waitFor(() => (document.body.textContent || '').includes('常驻勾选'), '工具可见性页', 40000);
await sleep(3500);
await page.screenshot({ path: OUT + '/r01-02-settings.png' }).catch(() => {});

// ── R1 回归：两个页签都在
const tabs = await page.evaluate(() => [...document.querySelectorAll('[role=tab]')].map((e) => ({ t: (e.textContent || '').trim().slice(0, 20), sel: e.getAttribute('aria-selected') })));
rec('R1 两个页签都在（调用统计 / 常驻勾选）', tabs.length >= 2 && tabs.some((x) => /调用统计/.test(x.t)) && tabs.some((x) => /常驻勾选/.test(x.t)), JSON.stringify(tabs));

// ── N4 正常路径：工具清单正常加载（常驻勾选页）
const listState = await page.evaluate(() => {
  const groups = [...document.querySelectorAll('.group-row .row-title')].map((g) => (g.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90));
  const checkboxes = document.querySelectorAll('input[type=checkbox]').length;
  const rows = document.querySelectorAll('.row-tool, .row').length;
  return { groups: groups.slice(0, 12), groupCount: groups.length, checkboxes, rows, bodyLen: (document.body.textContent || '').length };
});
rec('N4 工具清单正常加载（有分组 + 有勾选框 + 正文有内容）', listState.groupCount > 0 && listState.checkboxes > 0 && listState.bodyLen > 500, JSON.stringify({ groupCount: listState.groupCount, checkboxes: listState.checkboxes, bodyLen: listState.bodyLen }));
console.log('   分组标题原文：' + JSON.stringify(listState.groups.slice(0, 8)));

// ── R2 回归：分组标题是完整包名、没有手写中文名
const realGroup = listState.groups.find((g) => !/不可取消/.test(g)) || '';
rec('R2 分组标题是完整包名', /@[a-z0-9-]+\/[a-z0-9-]+|dsh-[a-z0-9-]+/.test(realGroup), realGroup);
rec('R3 没有手写中文插件名', !listState.groups.some((g) => /^(系统运维|智能体团队协作|代码知识图谱|目标契约|工具可见性)/.test(g)), listState.groupCount + ' 个分组');

// ── R4 回归：不可取消组头写出构成
const locked = await page.evaluate(() => {
  const hit = [...document.querySelectorAll('*')].find((e) => e.children.length === 0 && /共 \d+ 个：\d+ 个本插件必需/.test(e.textContent || ''));
  return hit ? (hit.textContent || '').replace(/\s+/g, ' ').trim() : '';
});
rec('R4 不可取消组头写出构成', /共 \d+ 个/.test(locked), locked || '(未找到)');

// ── R5 回归：ⓘ 口径说明按钮 + 点开弹卡片
const info = await page.evaluate(() => {
  const b = [...document.querySelectorAll('button')].find((e) => (e.getAttribute('aria-label') || '').includes('口径说明'));
  return b ? { found: true, expanded: b.getAttribute('aria-expanded') } : { found: false };
});
if (info.found) {
  await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((e) => (e.getAttribute('aria-label') || '').includes('口径说明')); if (b) b.click(); });
  await sleep(1200);
  const pop = await page.evaluate(() => ({ title: /这个百分比怎么算的/.test(document.body.textContent || ''), body: /点「统计」的榜/.test(document.body.textContent || '') }));
  rec('R5 点 ⓘ 弹出「这个百分比怎么算的」卡片', pop.title && pop.body, JSON.stringify(pop));
  await page.screenshot({ path: OUT + '/r01-03-popover.png' }).catch(() => {});
  // ★ 不要按 Escape（会把整个设置面板关掉）—— 再点一次 ⓘ 把卡片收回去
  await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((e) => (e.getAttribute('aria-label') || '').includes('口径说明')); if (b) b.click(); });
  await sleep(800);
} else {
  rec('R5 点 ⓘ 弹出「这个百分比怎么算的」卡片', false, '找不到 ⓘ 按钮');
}

// ── R6 回归：底部「勾选状态是实时的…」
const live = await page.evaluate(() => {
  const notes = [...document.querySelectorAll('.summary-note-live')].map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim());
  return { count: notes.length, hit: notes.some((n) => /勾选状态是实时的/.test(n)), notes: notes.slice(0, 3) };
});
rec('R6 底部有「勾选状态是实时的…」', live.hit, JSON.stringify(live));

// ── N1 正常路径：切到「调用统计」页签，统计面板出数
await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /调用统计/.test(e.textContent || '')); if (t) t.click(); });
await waitFor(() => !!document.querySelector('.stats-summary, .stats-metrics, .stats-hint'), '统计面板', 30000);
await sleep(3000);
await page.screenshot({ path: OUT + '/r01-04-stats.png' }).catch(() => {});

const stats1 = await page.evaluate(() => {
  const summary = document.querySelector('.stats-summary');
  const metrics = [...document.querySelectorAll('.stats-metric')].map((m) => ({
    label: (m.querySelector('.stats-metric-label')?.textContent || '').trim(),
    value: (m.querySelector('.stats-metric-value')?.textContent || '').trim(),
  }));
  const days = document.querySelector('#dt-stats-days');
  const hints = [...document.querySelectorAll('.stats-hint, .stats-partial-hint')].map((h) => (h.textContent || '').replace(/\s+/g, ' ').trim());
  const noDaily = !!document.querySelector('.stats-no-daily');
  const tableRows = document.querySelectorAll('.stats-table tbody tr, table tbody tr').length;
  return { summary: (summary?.textContent || '').replace(/\s+/g, ' ').trim(), metrics, daysValue: days?.value ?? null, hints, noDaily, tableRows };
});
console.log('   统计面板读数：' + JSON.stringify(stats1));
const callsMetric = stats1.metrics.find((m) => /次调用/.test(m.label));
const callsVal = Number((callsMetric?.value || '0').replace(/[^\d]/g, ''));
rec('N1 统计面板出数（次调用 > 0）', !stats1.noDaily && callsVal > 0, `次调用=${callsMetric?.value} / 工具=${stats1.metrics.find((m) => /个工具/.test(m.label))?.value} / 会话=${stats1.metrics.find((m) => /个会话/.test(m.label))?.value}`);
rec('N1b 统计面板显示「上次统计：N 天 …」摘要', /上次统计/.test(stats1.summary) && /\d+ 天/.test(stats1.summary), stats1.summary);

// snapshot 原文（贴进实测记录）
const snap = await page.snapshot();
const snapText = typeof snap === 'string' ? snap : JSON.stringify(snap, null, 2);
const lines = snapText.split('\n');
const hitLines = lines.filter((l) => /上次统计|次调用|个工具|个会话|快照时间|统计范围|统计$/.test(l)).slice(0, 24);
fs.writeFileSync(OUT + '/r01-stats-snapshot.txt', hitLines.join('\n'));
console.log('\n=== snapshot 命中原文（统计面板） ===');
console.log(hitLines.join('\n'));

console.log('\n=== 本轮结果 ===');
console.log(results.map((r) => `${r.ok ? 'PASS' : 'FAIL'} · ${r.name}`).join('\n'));
console.log(`\n共 ${results.length} 条，失败 ${results.filter((r) => !r.ok).length} 条。`);
