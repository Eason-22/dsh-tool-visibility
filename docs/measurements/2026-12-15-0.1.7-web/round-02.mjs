// round-02.mjs -- web 0.1.7 verification, round 2 (per dsh-ui-verify §2): open account menu -> 设置 -> 工具可见性, snapshot + screenshot.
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
let snap = String(await page.snapshot());
log('home has 账号菜单=' + snap.includes('账号菜单') + ' len=' + snap.length);

// 1) open account menu
await page.click('css:button[aria-label="账号菜单"]');
await page.waitForTimeout(2000);
snap = String(await page.snapshot());
log('menu snapshot lines with 设置:\n' + snap.split('\n').filter((l) => l.includes('设置') || l.includes('menuitem')).slice(0, 12).join('\n'));
log('shot-menu=' + await page.screenshot({ path: OUT + '/r02-shot-01-menu.png' }));

// 2) click 设置
await page.click('text=设置');
await page.waitForTimeout(3500);
snap = String(await page.snapshot());
log('dialog has 工具可见性=' + snap.includes('工具可见性'));
log('shot-settings=' + await page.screenshot({ path: OUT + '/r02-shot-02-settings.png' }));

// 3) click 工具可见性
await page.click('text=工具可见性');
await page.waitForFunction(() => document.querySelectorAll('input[data-action="toggle"][data-id]').length > 0, undefined, { timeout: 25000 });
await page.waitForTimeout(2500);
snap = String(await page.snapshot());
log('panel: toggle nodes in snapshot=' + snap.split('\n').filter((l) => l.includes('toggle') || l.includes('常驻')).slice(0, 5).join(' | '));
log('panel: has 常驻工具选择=' + snap.includes('常驻工具选择') + ' has 保存=' + snap.includes('保存'));
log('shot-panel=' + await page.screenshot({ path: OUT + '/r02-shot-03-panel.png' }));

const dom = await page.evaluate(() => ({
  tabs: [...document.querySelectorAll('.dt-tab')].map((t) => (t.innerText || '').replace(/\n/g, ' ').trim()),
  summary: (document.querySelector('.summary-bar')?.innerText || '').replace(/\n/g, ' | ').trim(),
  toggles: document.querySelectorAll('input[data-action="toggle"][data-id]').length,
  ticked: [...document.querySelectorAll('input[data-action="toggle"][data-id]')].filter((i) => i.checked).length,
  releaseBoard: (() => { const rb = document.querySelector('input[data-action="toggle"][data-id="release_board"]'); return rb ? { checked: rb.checked, disabled: rb.disabled } : null; })(),
  hasSearch: !!document.querySelector('#dt-resident-search'),
  hasStatsTab: !!document.querySelector('[data-pane="stats"]'),
  errorText: /(cannot get|undefined is not|TypeError|加载失败|Something went wrong)/i.test(document.body.innerText || ''),
}));
log('dom=' + JSON.stringify(dom));
fs.writeFileSync(OUT + '/r02-reading.json', JSON.stringify({ dom }, null, 2));
try { await task.finish({ keep: [] }); log('space finished'); } catch (e) { log('finishErr=' + String(e).slice(0, 160)); }