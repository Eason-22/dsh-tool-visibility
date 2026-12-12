/**
 * 托管 web 端复验探针（可重跑）——dsh-tool-visibility
 *
 * 这次实测用到的探针已整理成这一个文件；原始 25 个逐步调试脚本与 12 张截图是
 * 过程产物，未入库（关键读数已抄进 ../2026-12-12-0.1.3-web-verify.md）。
 *
 * 它验三件事：
 *   ① 设置页能打开、工具可见性面板在
 *   ② 点插件自己的「统计」→ 快照时间与调用数真的变了
 *   ③ 搜关键词能命中工具
 *
 * 用法（token 每次重启都变，必须现读）：
 *   1) 读当前 token：~/.dsh/storages/dsh-autorestart/access.json 里的 url
 *   2) ego-browser nodejs -e "await import('file:///<绝对路径>/verify-toolvis-web.mjs')"
 *
 * ⚠️ 地址就是 127.0.0.1，不要改 host（dsh-superagent 要求 loopback）。
 */

const ACCESS_FILE = 'C:/Users/Administrator/.dsh/storages/dsh-autorestart/access.json';

/** 现读实例 URL（token 每次重启都变）。 */
async function readUrl() {
  const fs = await import('node:fs');
  const j = JSON.parse(fs.readFileSync(ACCESS_FILE, 'utf8'));
  if (!j.url) throw new Error('access.json 里没有 url');
  return j.url;
}

/** 设置页打开不稳定（偶发点了没反应）⇒ 最多重试 4 次。 */
async function openToolVisibilityPanel(page, url) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await page.goto(url);
    await page.waitForTimeout(9000);
    await page.click('css:button[aria-label="账号菜单"]');
    await page.waitForTimeout(2500);
    await page.click('text=设置');
    await page.waitForTimeout(5000);
    const snap = await page.snapshot();
    if (!snap.includes('dialog "设置"')) continue;
    try {
      await page.click('role:button[name="工具可见性"]');
    } catch {
      continue;
    }
    await page.waitForTimeout(6000);
    const panel = await page.snapshot();
    if (panel.includes('常驻工具选择')) return panel;
  }
  return null;
}

const url = await readUrl();
const task = await taskSpace('verify-toolvis-0.1.3');
let page;
try {
  page = task.page('p1');
} catch {
  page = await task.newPage();
}

const panel = await openToolVisibilityPanel(page, url);
console.log(panel ? '① 设置页 + 工具可见性面板：打开成功' : '① 打开失败');
if (!panel) process.exit(1);

// ② 点插件自己的「统计」，看快照时间是否刷新
await page.click('role:tab[name="调用统计"]');
await page.waitForTimeout(3500);
let snap = await page.snapshot();
const before = snap.split('\n').filter((l) => /上次统计|快照时间/.test(l));
console.log('② 统计前：\n' + before.join('\n'));
await page.click('role:button[name="统计"]');
for (let i = 0; i < 20; i += 1) {
  await page.waitForTimeout(3000);
  snap = await page.snapshot();
  if (!snap.includes('统计中') && !snap.includes('正在重新生成')) break;
}
const after = snap.split('\n').filter((l) => /上次统计|快照时间/.test(l));
console.log('② 统计后：\n' + after.join('\n'));

// ③ 搜关键词
const box = snap.match(/searchbox[^\n]*/);
if (box) {
  const loc = (box[0].match(/loc=(css:[^\]]+)/) || [])[1];
  await page.fill(loc, 'vault_run');
  await page.waitForTimeout(3000);
  const searched = await page.snapshot();
  const hit = searched.split('\n').filter((l) => /vault_run|次调用/.test(l)).slice(0, 6);
  console.log('③ 搜 vault_run：\n' + hit.join('\n'));
}

console.log('\n判据：② 的快照时间必须变成今天；③ 必须出现 vault_run 与其调用数。');
