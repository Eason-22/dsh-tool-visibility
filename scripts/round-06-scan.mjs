// 列出页面所有 script src + 直接探测宿主有没有提供我的 client
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/docs';
const FS = await import('node:fs');
const acc = JSON.parse(FS.readFileSync('C:/Users/Administrator/.dsh/storages/dsh-autorestart/access.json', 'utf8'));

const task = await taskSpace('verify-dyntools-scan');
const page = task.page('p1');
await page.goto(acc.url);
await page.waitForTimeout(12000);

const scripts = await page.evaluate(() => {
  return [...document.querySelectorAll('script')].map((s) => s.src || ('[inline len=' + (s.textContent || '').length + ']'));
}).catch((e) => ['err:' + e]);
console.log('=== 页面 script 标签 ===');
scripts.forEach((s) => console.log('  ', String(s).replace(/token=[^&]+/, 'token=***')));

// 页面里有没有设置入口的关键字（不只是按钮）
const textProbe = await page.evaluate(() => {
  const t = document.body?.innerText || '';
  return {
    len: t.length,
    hasShezhi: t.includes('设置'),
    hasPreferences: /preferences/i.test(t),
    // 打印所有含「设置」的片段
    snippets: (t.match(/.{0,30}设置.{0,30}/g) || []).slice(0, 8),
  };
}).catch((e) => ({ err: String(e) }));
console.log('\n=== 正文探测 ===', JSON.stringify(textProbe, null, 1));

// 直接问宿主：这些路径哪个能拿到我的 client
const probePaths = [
  '/dsh/client-modules',
  '/dsh/client-modules/manifest',
  '/dsh/client/manifest',
  '/dsh/plugins',
  '/dsh/api/plugins',
  '/__dsh_client_modules',
];
console.log('\n=== 宿主 client 清单端点探测 ===');
for (const p of probePaths) {
  const r = await page.evaluate(async (url) => {
    try {
      const res = await fetch(url, { credentials: 'include' });
      const txt = await res.text();
      return { status: res.status, head: txt.slice(0, 400) };
    } catch (e) { return { err: String(e) }; }
  }, p).catch((e) => ({ err: String(e) }));
  console.log(p, '->', JSON.stringify(r).slice(0, 500));
}

const spaces = await listTaskSpaces();
for (const s of spaces.filter((x) => /verify-dyntools-scan/.test(String(x.name)))) {
  const t = await taskSpace(s.id);
  console.log(await t.finish({ keep: [] }));
}
