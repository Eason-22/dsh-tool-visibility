// round-03.mjs -- web 0.1.7 verification, round 3: real UI click on release_board checkbox (uncheck) + Save, snapshot/screenshot before/after.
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

await page.click('css:button[aria-label="账号菜单"]');
await page.waitForTimeout(2000);
await page.click('text=设置');
await page.waitForTimeout(3500);
await page.click('text=工具可见性');
await page.waitForFunction(() => document.querySelectorAll('input[data-action="toggle"][data-id]').length > 0, undefined, { timeout: 25000 });
await page.waitForTimeout(2500);
log('panel open toggles=' + await page.evaluate(() => document.querySelectorAll('input[data-action="toggle"][data-id]').length));

const readState = () => page.evaluate(() => {
  const rb = document.querySelector('input[data-action="toggle"][data-id="release_board"]');
  const det = rb ? rb.closest('details') : null;
  const sum = document.querySelector('.summary-bar');
  const tab = document.querySelector('.dt-tab[data-pane="tools"]');
  const body = document.body.innerText || '';
  return {
    releaseChecked: rb ? rb.checked : null,
    releaseInDom: !!rb,
    groupOpen: det ? det.open : null,
    summary: (sum ? sum.innerText : '').replace(/\n/g, ' | ').trim(),
    toolsTab: tab ? (tab.innerText || '').replace(/\n/g, ' ').trim() : null,
    saveDisabled: (() => { const b = document.querySelector('button[data-action="save"]'); return b ? b.disabled : null; })(),
    statusLines: body.split('\n').map((s) => s.trim()).filter((s) => /已保存|保存失败|保存中|不可写|未找到|失败|已提交|已还原/.test(s)).slice(0, 6),
    errorText: /(cannot get|undefined is not|TypeError|加载失败|Something went wrong)/i.test(body),
  };
});
const snapLines = async (re) => {
  const snap = String(await page.snapshot());
  return snap.split('\n').filter((l) => re.test(l)).slice(0, 14);
};
log('before=' + JSON.stringify(await readState()));

// expand release_board group by clicking its <summary> (real click)
await page.click('xpath=//details[.//input[@data-id="release_board"]]/summary');
await page.waitForTimeout(1500);
const exp = await snapLines(/release_board|dsh-release-board|展开 1 个工具|收起 1 个工具/);
log('after-expand snapshot lines:\n' + exp.join('\n'));
log('afterExpand=' + JSON.stringify(await readState()));

// real click on the release_board checkbox
await page.click('css=input[data-action="toggle"][data-id="release_board"]');
await page.waitForTimeout(2000);
const afterToggle = await readState();
log('afterToggle=' + JSON.stringify(afterToggle));
log('toggle snapshot lines:\n' + (await snapLines(/release_board|dsh-release-board|隐藏 \d+ 个|已选 \d+/)).join('\n'));
log('shot-toggle=' + await page.screenshot({ path: OUT + '/r03-shot-04-release-off.png' }));

// search boundary: search nonsense → "没找到匹配"
await page.fill('css:#dt-resident-search', 'zzz_no_such_tool_017');
await page.waitForTimeout(1200);
const noMatch = await page.evaluate(() => /没找到匹配/.test(document.body.innerText || ''));
log('search-no-match=' + noMatch);
await page.fill('css:#dt-resident-search', '');
await page.waitForTimeout(1200);

// click save button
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
log('shot-saved=' + await page.screenshot({ path: OUT + '/r03-shot-05-saved.png' }));
fs.writeFileSync(OUT + '/r03-reading.json', JSON.stringify({ exp, afterToggle, afterSave, noMatch }, null, 2));
try { await task.finish({ keep: [] }); log('space finished'); } catch (e) { log('finishErr=' + String(e).slice(0, 160)); }