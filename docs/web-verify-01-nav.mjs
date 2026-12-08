// web 端实测第 1 轮：打开 WSL 托管实例 → 设置 → 核「工具可见性」这一栏在不在
// 判据（可判定）：设置导航里出现文字精确等于「工具可见性」的按钮
const fs = await import('node:fs/promises');

const acc = JSON.parse(await fs.readFile('\\\\wsl.localhost\\Ubuntu-22.04\\home\\fg\\.dsh\\storages\\dsh-autorestart\\access.json', 'utf8'));
const base = 'http://127.0.0.1:' + acc.port;
console.log('实例端口 = ' + acc.port);

const task = await taskSpace('verify tv on wsl web');
const page = task.page('p1');
await page.goto(base + '/?token=' + acc.token);
await page.waitForTimeout(9000);

// ① 真实鼠标点账号菜单
const b1 = await page.evaluate(() => {
  const hit = Array.from(document.querySelectorAll('button')).find((e) => (e.getAttribute('aria-label') || '') === '账号菜单');
  if (!hit) return null;
  const r = hit.getBoundingClientRect();
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
});
console.log('账号菜单 = ' + JSON.stringify(b1));
if (b1) await page.mouse.click(b1.x, b1.y);
await page.waitForTimeout(3000);

// ② 真实鼠标点「设置」
const b2 = await page.evaluate(() => {
  const hit = Array.from(document.querySelectorAll('[role=menuitem]')).find((e) => (e.textContent || '').trim().startsWith('设置'));
  if (!hit) return null;
  const r = hit.getBoundingClientRect();
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
});
console.log('设置项 = ' + JSON.stringify(b2));
if (b2) await page.mouse.click(b2.x, b2.y);
await page.waitForTimeout(7000);

// ③ 读设置导航：有没有「工具可见性」
const nav = await page.evaluate(() => {
  const t = document.body.innerText || '';
  const btns = Array.from(document.querySelectorAll('button')).map((b) => (b.textContent || '').trim()).filter(Boolean);
  const tvBtn = btns.find((x) => x === '工具可见性');
  return {
    hasTvInText: /工具可见性/.test(t),
    tvButtonFound: !!tvBtn,
    navButtons: btns.filter((x) => x.length <= 14).slice(0, 25),
  };
});

console.log('');
console.log('=== ★ 核心判据：设置导航里有没有「工具可见性」 ===');
console.log('页面文字里有「工具可见性」 = ' + nav.hasTvInText);
console.log('★ 精确匹配到导航按钮 = ' + nav.tvButtonFound + (nav.tvButtonFound ? '  ✅ 通过' : '  ★不通过'));
console.log('');
console.log('设置导航里的按钮（前 25 个）：');
for (const b of nav.navButtons) console.log('   ' + b);

// ④ 截图留证
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/docs/measurements';
await page.screenshot({ path: OUT + '/2026-12-07-web-settings-nav.png' });
console.log('');
console.log('截图已存：docs/measurements/2026-12-07-web-settings-nav.png');
