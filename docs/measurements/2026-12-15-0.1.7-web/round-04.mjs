// round-04.mjs -- web 0.1.7 verification, round 4: failure path via real plugin route (bad POSTs must be rejected, config untouched), then restore release_board to resident via real UI clicks + Save.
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

// --- failure path (API level, read-only attempt: must be rejected and not persist):
const bad = await page.evaluate(async () => {
  const call = async (body, contentType = 'application/json') => {
    const r = await fetch('/dsh-tool-visibility/settings', { method: 'POST', headers: { 'content-type': contentType }, body });
    let j = null; try { j = await r.json(); } catch { /* ignore */ }
    return { status: r.status, ok: j && j.ok, error: j && j.error, detail: j && j.detail ? String(j.detail).slice(0, 120) : null };
  };
  return {
    badShape: await call(JSON.stringify({ changes: { hiddenTools: 'not-an-array' } })),
    unknownKeyOnly: await call(JSON.stringify({ changes: { nope: 1 } })),
    wrongContentType: await call(JSON.stringify({ changes: { hiddenTools: [] } }), 'text/plain'),
  };
});
log('badPost=' + JSON.stringify(bad));

// --- restore via UI
await page.click('css:button[aria-label="账号菜单"]');
await page.waitForTimeout(2000);
await page.click('text=设置');
await page.waitForTimeout(3500);
await page.click('text=工具可见性');
await page.waitForFunction(() => document.querySelectorAll('input[data-action="toggle"][data-id]').length > 0, undefined, { timeout: 25000 });
await page.waitForTimeout(2500);

const readState = () => page.evaluate(() => {
  const rb = document.querySelector('input[data-action="toggle"][data-id="release_board"]');
  const det = rb ? rb.closest('details') : null;
  const sum = document.querySelector('.summary-bar');
  const tab = document.querySelector('.dt-tab[data-pane="tools"]');
  const body = document.body.innerText || '';
  return {
    releaseChecked: rb ? rb.checked : null,
    groupOpen: det ? det.open : null,
    summary: (sum ? sum.innerText : '').replace(/\n/g, ' | ').trim(),
    toolsTab: tab ? (tab.innerText || '').replace(/\n/g, ' ').trim() : null,
    statusLines: body.split('\n').map((s) => s.trim()).filter((s) => /已保存|保存失败|保存中|不可写|未找到|失败|已提交|已还原/.test(s)).slice(0, 6),
    errorText: /(cannot get|undefined is not|TypeError|加载失败|Something went wrong)/i.test(body),
  };
});
const snapLines = async (re) => String(await page.snapshot()).split('\n').filter((l) => re.test(l)).slice(0, 14);

log('before-restore=' + JSON.stringify(await readState()));
log('shot-before-restore=' + await page.screenshot({ path: OUT + '/r04-shot-06-before-restore.png' }));
await page.click('xpath=//details[.//input[@data-id="release_board"]]/summary');
await page.waitForTimeout(1500);
await page.click('css=input[data-action="toggle"][data-id="release_board"]');
await page.waitForTimeout(2000);
log('after-restore-toggle=' + JSON.stringify(await readState()));
log('restore snapshot lines:\n' + (await snapLines(/release_board|隐藏 \d+ 个|已选 \d+/)).join('\n'));

await page.click('css=button[data-action="save"]');
let afterSave = null;
for (let i = 0; i < 50; i += 1) {
  await page.waitForTimeout(500);
  const st = await readState();
  if (st.statusLines.some((l) => /已保存|保存失败/.test(l))) { afterSave = st; break; }
  if (i === 49) afterSave = st;
}
log('afterSave=' + JSON.stringify(afterSave));
log('save snapshot lines:\n' + (await snapLines(/已保存|保存失败|宿主表单|下一轮对话|隐藏 \d+ 个|常驻覆盖/)).join('\n'));
log('shot-restored=' + await page.screenshot({ path: OUT + '/r04-shot-07-restored-saved.png' }));
fs.writeFileSync(OUT + '/r04-reading.json', JSON.stringify({ bad, afterRestoreToggle: await readState(), afterSave }, null, 2));
try { await task.finish({ keep: [] }); log('space finished'); } catch (e) { log('finishErr=' + String(e).slice(0, 160)); }