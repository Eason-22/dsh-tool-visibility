// probe-toggle-desktop.mjs —— 桌面端：pwsh 那一行**能不能勾**（**不点「保存」** —— 不写用户配置）
//
// 判据：
//   ① pwsh 在列表里（搜得到）—— 已经验过，这里再确认一次；
//   ② pwsh 那一行的勾选框**存在、没被灰掉**（能点）；
//   ③ 点一下 ⇒ 勾选态**真的翻了**（页面这一层生效）；
//   ★ **绝不点「保存」**：保存会改用户配置（属改已有数据 ⇒ 要用户点头）。
import fs from 'node:fs';

const task = await taskSpace('t5-toggle-desktop-' + Date.now());
const page = task.page('p1');
await page.goto('http://127.0.0.1:53305/?token=cMsnd4644HUnHXqkJqNa_OUaH0evRgO_FUeKZ2ZbswU', { timeout: 60000 }).catch(() => {});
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

// 搜索 pwsh（只读）
await page.evaluate(() => {
  const box = document.querySelector('input[data-action="search"]');
  if (!box) return;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(box, 'pwsh');
  box.dispatchEvent(new Event('input', { bubbles: true }));
});
await page.waitForTimeout(1500);

const before = await page.evaluate(() => {
  const box = document.querySelector('input[data-action="toggle"][data-id="pwsh"]');
  if (!box) return { found: false };
  return { found: true, checked: box.checked, disabled: box.disabled, indeterminate: box.indeterminate };
});
console.log('① pwsh 那一行的勾选框：' + JSON.stringify(before));

if (before.found && !before.disabled) {
  const after = await page.evaluate(() => {
    const box = document.querySelector('input[data-action="toggle"][data-id="pwsh"]');
    box.click();
    return { checked: box.checked, disabled: box.disabled };
  });
  await page.waitForTimeout(800);
  console.log('② 点一下之后：' + JSON.stringify(after) + '（勾选态翻了=' + (before.checked !== after.checked) + '）');
  console.log('   ★ **没有点「保存」** —— 配置一个字都没写（页面这一层的勾选态是临时的）。');
}

await task.finish({ keep: [] });
