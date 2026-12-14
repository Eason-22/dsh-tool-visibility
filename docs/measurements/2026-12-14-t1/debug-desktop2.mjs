// debug-desktop2.mjs —— 找设置页的入口（账号菜单 / 设置 / 工具可见性）
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/docs/measurements/2026-12-14-t1';
const task = await taskSpace('t1-debug2-desktop-' + Date.now());
const page = task.page('p1');
const url = 'http://127.0.0.1:53305/?token=cMsnd4644HUnHXqkJqNa_OUaH0evRgO_FUeKZ2ZbswU';
await page.goto(url, { timeout: 60000 }).catch((e) => console.log('goto err: ' + String(e).slice(0, 160)));
await page.waitForTimeout(9000);
const snap = String(await page.snapshot());
console.log('=== 含「账号 / 设置 / 工具可见性」的行 ===');
for (const line of snap.split('\n')) {
  if (/账号|设置|工具可见性|偏好|配置/.test(line)) console.log('  ' + line.trim());
}
console.log('=== 按钮清单 ===');
const buttons = await page.evaluate(() => [...document.querySelectorAll('button')].map((b) => ({
  label: b.getAttribute('aria-label') || '', text: (b.textContent || '').trim().slice(0, 20), cls: b.className,
})));
for (const b of buttons) console.log('  ' + JSON.stringify(b));
await task.finish({ keep: [] });
