// round-01.mjs -- web 0.1.7 verification, round 1 (per dsh-ui-verify §2): open hosted WSL web, read snapshot, try screenshot once.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const OUT = path.dirname(fileURLToPath(import.meta.url));
const URL_ = 'http://127.0.0.1:5601/?token=cttJTg07fA0SkHDDxxuUhSlCiP3KqAccvgWRewW-XJU';
const task = await taskSpace('verify dsh-tool-visibility 0.1.7 web');
const page = task.page('p1');
console.log('space=' + task.spaceId + ' page=' + page.label);
let gotoErr = null;
try { await page.goto(URL_, { timeout: 60000 }); } catch (e) { gotoErr = String(e).slice(0, 300); }
console.log('gotoErr=' + gotoErr);
await page.waitForTimeout(9000);
let st = null;
for (let i = 0; i < 6; i += 1) {
  try { st = await page.evaluate(() => ({ href: location.href.replace(/token=[^&]+/, 'token=***'), title: document.title, ready: document.readyState, w: innerWidth, h: innerHeight, text: document.body ? document.body.innerText.slice(0, 120).replace(/\n/g, ' | ') : '' })); break; } catch (e) { console.log('eval retry ' + i + ': ' + String(e).slice(0, 160)); await page.waitForTimeout(1500); }
}
console.log('state=' + JSON.stringify(st));
let snap = '';
try { snap = String(await page.snapshot()); } catch (e) { console.log('snapErr=' + String(e).slice(0, 300)); }
console.log('snapLen=' + snap.length);
console.log('snapHead=\n' + snap.split('\n').slice(0, 40).join('\n'));
try { const p = await page.screenshot({ path: OUT + '/r01-shot-home.png' }); console.log('screenshot=' + p); } catch (e) { console.log('screenshotErr=' + String(e).slice(0, 300)); }
try { await task.finish({ keep: [] }); console.log('space finished'); } catch (e) { console.log('finishErr=' + String(e).slice(0, 160)); }