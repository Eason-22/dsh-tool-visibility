// 抓网络 + console：看宿主到底请求了我的 client.js 没有，报了什么错
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/docs';
const FS = await import('node:fs');
const acc = JSON.parse(FS.readFileSync('C:/Users/Administrator/.dsh/storages/dsh-autorestart/access.json', 'utf8'));

const task = await taskSpace('verify-dyntools-net');
const page = task.page('p1');

const reqs = [];
const errs = [];
const logs = [];
page.on('request', (r) => { try { reqs.push(r.url()); } catch {} });
page.on('console', (m) => { try { logs.push(m.type() + ': ' + m.text()); } catch {} });
page.on('pageerror', (e) => { try { errs.push(String(e)); } catch {} });

await page.goto(acc.url);
await page.waitForTimeout(14000);

console.log('=== 所有请求里含 dynamic 的 ===');
reqs.filter((u) => /dynamic/i.test(u)).forEach((u) => console.log('  ', u.replace(/token=[^&]+/, 'token=***')));
console.log('\n=== 所有 JS/插件类请求（去重前 40 条）===');
[...new Set(reqs.filter((u) => /\.js|plugin|client|module/i.test(u)))].slice(0, 40)
  .forEach((u) => console.log('  ', u.replace(/token=[^&]+/, 'token=***')));

console.log('\n=== pageerror ===');
errs.slice(0, 20).forEach((e) => console.log('  !', e.slice(0, 300)));

console.log('\n=== console error/warn ===');
logs.filter((l) => /^error|^warn/.test(l)).slice(0, 25).forEach((l) => console.log('  ', l.slice(0, 300)));

console.log('\n请求总数:', reqs.length);

const spaces = await listTaskSpaces();
for (const s of spaces.filter((x) => /verify-dyntools-net/.test(String(x.name)))) {
  const t = await taskSpace(s.id);
  console.log(await t.finish({ keep: [] }));
}
