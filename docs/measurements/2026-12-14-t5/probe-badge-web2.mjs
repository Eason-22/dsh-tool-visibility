// probe-badge-web2.mjs —— web 实例（WSL 5601）：统计页 DOM 里「已移除」徽标的判据核对（**只读**）
//
// 判据（web 实例的宿主注册表里**没有** pwsh 那个插件 ⇒ 换用 read / grep / goal_lifecycle）：
//   ① 在注册表里的工具 ⇒ **不标**「已移除」
//   ② 真不在注册表里的名字 ⇒ **标**「已移除」（页面拿一个没注册过的名字试）
import fs from 'node:fs';

const task = await taskSpace('t5-badge-web2-' + Date.now());
const page = task.page('p1');
await page.goto('http://127.0.0.1:5601/?token=MHYqvz0aHQQ0TDy614XQa-g_uvuMPH9BvQQWb-gq9ks', { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(10000);

const clickText = (re) => page.evaluate((src) => {
  const rx = new RegExp(src);
  const n = [...document.querySelectorAll('*')].filter((e) => e.children.length === 0 && e.textContent && rx.test(e.textContent.trim()));
  if (!n.length) return 'no-node';
  (n[0].closest('button, [role="menuitem"], [role="tab"], a, li') || n[0]).click();
  return 'ok';
}, re.source);

for (let a = 1; a <= 3; a += 1) {
  await page.click('css:button[aria-label="账号菜单"]').catch(() => {});
  await page.waitForTimeout(2000);
  await clickText(/^设置$/);
  await page.waitForTimeout(3000);
  await clickText(/工具可见性/);
  for (let i = 0; i < 80; i += 1) {
    if (await page.evaluate(() => document.querySelectorAll('input[data-action="toggle"][data-id]').length) > 0) break;
    await page.waitForTimeout(150);
  }
  await page.waitForTimeout(3000);
  if (await page.evaluate(() => document.querySelectorAll('input[data-action="toggle"][data-id]').length) > 0) break;
}

const listState = await page.evaluate(() => {
  const ids = [...document.querySelectorAll('input[data-action="toggle"][data-kind="group-tool"]')].map((i) => i.getAttribute('data-id'));
  return { rows: ids.length, hasRead: ids.includes('read'), hasGrep: ids.includes('grep') };
});
console.log('设置页工具行数=' + listState.rows + '；含 read=' + listState.hasRead + '；含 grep=' + listState.hasGrep);

await page.evaluate(() => {
  const b = document.querySelector('button[data-action="tab"][data-pane="stats"]');
  if (b) b.click();
});
await page.waitForTimeout(3000);
const badge = await page.evaluate(() => {
  const read = (name) => {
    const cell = [...document.querySelectorAll('td.pkg-name')].find((c) => (c.textContent || '').trim().startsWith(name));
    if (!cell) return { found: false };
    return { found: true, removed: /已移除/.test(cell.textContent || ''), text: (cell.textContent || '').trim().slice(0, 30) };
  };
  return { read: read('read'), grep: read('grep'), goal_lifecycle: read('goal_lifecycle') };
});
console.log('统计页徽标：read=' + JSON.stringify(badge.read) + '；grep=' + JSON.stringify(badge.grep) + '；goal_lifecycle=' + JSON.stringify(badge.goal_lifecycle));

await task.finish({ keep: [] });
