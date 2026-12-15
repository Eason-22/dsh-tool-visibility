// 2026-12-15-0.1.7-web/probe.mjs -- hosted web 0.1.7 release check (read-only; no save / no stats click).
// Usage: run inside ego-browser nodejs with the current access URL as process.argv[2].
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const URL_ = process.argv[2];
if (!URL_) throw new Error('missing token URL');
const OUT = path.dirname(fileURLToPath(import.meta.url));
const SPACE = 'tv-017-web-' + Date.now();

const task = await taskSpace(SPACE);
const page = task.page('p1');
await page.goto(URL_, { timeout: 60000 }).catch((e) => console.log('goto err: ' + String(e).slice(0, 160)));
await page.waitForTimeout(9000);

const clickText = (src) => page.evaluate((s) => {
  const rx = new RegExp(s);
  const n = [...document.querySelectorAll('*')].filter((e) => e.children.length === 0 && e.textContent && rx.test(e.textContent.trim()));
  if (!n.length) return 'no-node';
  (n[0].closest('button, [role="menuitem"], [role="tab"], a, li') || n[0]).click();
  return 'ok';
}, src);

const openSection = async () => {
  for (let a = 1; a <= 4; a += 1) {
    await page.click('css:button[aria-label="\u8d26\u53f7\u83dc\u5355"]').catch(() => {});
    await page.waitForTimeout(2000);
    await clickText('^\u8bbe\u7f6e$');
    await page.waitForTimeout(3000);
    await clickText('\u5de5\u5177\u53ef\u89c1\u6027');
    for (let i = 0; i < 80; i += 1) {
      if (await page.evaluate(() => document.querySelectorAll('input[data-action="toggle"][data-id]').length) > 0) break;
      await page.waitForTimeout(150);
    }
    await page.waitForTimeout(2000);
    const has = await page.evaluate(() => document.querySelectorAll('input[data-action="toggle"][data-id]').length);
    if (has > 0) return true;
  }
  return false;
};

const opened = await openSection();
console.log('[web017] settings-open=' + opened);

const payload = await page.evaluate(async () => {
  const r = await fetch('/dsh-tool-visibility/settings', { headers: { accept: 'application/json' } });
  const j = await r.json().catch(() => null);
  const own = j?.ownership || {};
  return {
    status: r.status,
    ok: j?.ok === true,
    names: (own.hostToolNames || []).length,
    visible: (own.visibleToolNames || []).length,
    restrictable: (j?.restrictableNames || []).length,
  };
});
console.log('[web017] payload=' + JSON.stringify(payload));

const dom = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('.dt-resident .group-row')];
  const ticks = [...document.querySelectorAll('.dt-resident input[data-action="toggle"][data-id]')];
  const body = document.body.innerText || '';
  return {
    panelFound: !!document.querySelector('.dt-resident .panel'),
    groupRows: rows.length,
    toolRows: ticks.length,
    ticked: ticks.filter((i) => i.checked).length,
    hasTabs: /\u5e38\u9a7b\u52fe\u9009/.test(body) && /\u8c03\u7528\u7edf\u8ba1/.test(body),
    hasErrorText: /(cannot get|undefined is not|TypeError|\u52a0\u8f7d\u5931\u8d25|error:)/i.test(body),
  };
});
console.log('[web017] dom=' + JSON.stringify(dom));
await page.screenshot({ path: OUT + '/web-resident.png' }).catch((e) => console.log('shot1 err ' + String(e).slice(0, 120)));

const tab = await page.evaluate(() => {
  const el = document.querySelector('[data-pane="stats"]');
  if (el) { el.click(); return 'clicked'; }
  return 'no-tab-node';
});
await page.waitForTimeout(2000);
const stats = await page.evaluate(() => {
  const body = document.body.innerText || '';
  return { hasStatsTitle: /\u8c03\u7528\u7edf\u8ba1|\u7edf\u8ba1\u8303\u56f4/.test(body), hasRemovedWord: /\u5df2\u79fb\u9664/.test(body) };
});
console.log('[web017] statsTab=' + tab + ' ' + JSON.stringify(stats));
await page.screenshot({ path: OUT + '/web-stats.png' }).catch((e) => console.log('shot2 err ' + String(e).slice(0, 120)));

fs.writeFileSync(OUT + '/web-reading.json', JSON.stringify({ opened, payload, dom, statsTab: tab, stats }, null, 2));
try { await task.finish({ keep: [] }); } catch (e) { console.log('finish err ' + String(e).slice(0, 100)); }
console.log('[web017] done');