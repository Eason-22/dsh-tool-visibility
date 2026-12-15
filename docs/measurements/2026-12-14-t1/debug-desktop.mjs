// debug-desktop.mjs —— 桌面端页面到底打开没有（先看 snapshot）
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/docs/measurements/2026-12-14-t1';
const task = await taskSpace('t1-debug-desktop-' + Date.now());
const page = task.page('p1');
const url = 'http://127.0.0.1:53305/?token=cMsnd4644HUnHXqkJqNa_OUaH0evRgO_FUeKZ2ZbswU';
console.log('goto…');
await page.goto(url, { timeout: 60000 }).catch((e) => console.log('goto err: ' + String(e).slice(0, 200)));
await page.waitForTimeout(8000);
console.log('url=' + await page.url());
console.log('title=' + await page.title());
const snap = await page.snapshot().catch((e) => 'snapshot err: ' + String(e).slice(0, 200));
console.log('--- snapshot head ---');
console.log(String(snap).split('\n').slice(0, 50).join('\n'));
await page.screenshot({ path: OUT + '/shot-debug-desktop.png' }).catch((e) => console.log('shot err: ' + String(e).slice(0, 120)));
await task.finish({ keep: [] });
