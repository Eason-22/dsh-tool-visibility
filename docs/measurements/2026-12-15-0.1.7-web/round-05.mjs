// round-05.mjs -- web 0.1.7 verification, round 5: failure path PUT->405, and final read-only regression snapshot after restore (release_board back to resident).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const OUT = path.dirname(fileURLToPath(import.meta.url));
const URL_ = process.argv[2] || 'http://127.0.0.1:5601/?token=cttJTg07fA0SkHDDxxuUhSlCiP3KqAccvgWRewW-XJU';
const task = await taskSpace('verify dsh-tool-visibility 0.1.7 web');
const page = task.page('p1');
const log = (...a) => console.log(...a);
await page.goto(URL_, { timeout: 60000 });
await page.waitForTimeout(9000);
log('url=' + (await page.url()).replace(/token=[^&]+/, 'token=***'));

const badMethod = await page.evaluate(async () => {
  const r = await fetch('/dsh-tool-visibility/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' });
  let j = null; try { j = await r.json(); } catch { /* ignore */ }
  return { status: r.status, ok: j && j.ok, error: j && j.error, allow: r.headers.get('allow') };
});
log('putMethod=' + JSON.stringify(badMethod));

await page.click('css:button[aria-label="账号菜单"]');
await page.waitForTimeout(2000);
await page.click('text=设置');
await page.waitForTimeout(3500);
await page.click('text=工具可见性');
await page.waitForFunction(() => document.querySelectorAll('input[data-action="toggle"][data-id]').length > 0, undefined, { timeout: 25000 });
await page.waitForTimeout(2500);

// open 调用统计 tab (read-only) — regression: both panes render
const statsTab = await page.evaluate(() => {
  const t = document.querySelector('.dt-tab[data-pane="stats"]');
  if (!t) return { found: false };
  t.click();
  return { found: true, text: (t.innerText || '').replace(/\n/g, ' ').trim() };
});
await page.waitForTimeout(2000);
const statsPane = await page.evaluate(() => {
  const pane = document.querySelector('#dt-pane-stats');
  const body = pane ? pane.innerText || '' : '';
  return { paneOpen: !!pane && pane.offsetHeight > 0, hasTitle: /调用统计|统计范围|上次统计/.test(body), bodyHead: body.replace(/\n/g, ' | ').slice(0, 240) };
});
log('statsTab=' + JSON.stringify(statsTab));
log('statsPane=' + JSON.stringify(statsPane));
log('shot-stats=' + await page.screenshot({ path: OUT + '/r05-shot-08-stats.png' }));

// switch back to 常驻勾选
await page.evaluate(() => document.querySelector('.dt-tab[data-pane="tools"]')?.click());
await page.waitForTimeout(2000);
const final = await page.evaluate(() => {
  const rb = document.querySelector('input[data-action="toggle"][data-id="release_board"]');
  const det = rb ? rb.closest('details') : null;
  if (det) det.querySelector('summary')?.click();
  const ticks = [...document.querySelectorAll('input[data-action="toggle"][data-id]')];
  const sum = document.querySelector('.summary-bar');
  const body = document.body.innerText || '';
  return {
    releaseChecked: rb ? rb.checked : null,
    toggles: ticks.length,
    ticked: ticks.filter((i) => i.checked).length,
    summary: (sum ? sum.innerText : '').replace(/\n/g, ' | ').trim(),
    toolsTab: (document.querySelector('.dt-tab[data-pane="tools"]')?.innerText || '').replace(/\n/g, ' ').trim(),
    errorText: /(cannot get|undefined is not|TypeError|加载失败|Something went wrong)/i.test(body),
  };
});
log('final=' + JSON.stringify(final));
log('shot-final=' + await page.screenshot({ path: OUT + '/r05-shot-09-final-restored.png' }));
fs.writeFileSync(OUT + '/r05-reading.json', JSON.stringify({ badMethod, statsTab, statsPane, final }, null, 2));
try { await task.finish({ keep: [] }); log('space finished'); } catch (e) { log('finishErr=' + String(e).slice(0, 160)); }