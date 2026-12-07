// 直接实测：设置页里「工具可见性」在不在
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/docs';
const FS = await import('node:fs');
const acc = JSON.parse(FS.readFileSync('C:/Users/Administrator/.dsh/storages/dsh-autorestart/access.json', 'utf8'));

const task = await taskSpace('verify-dyntools-settings');
const page = task.page('p1');

console.log('pid=', acc.pid, ' port=', acc.port);
await page.goto(acc.url);
await page.waitForTimeout(10000);

const snap = await page.snapshot();
const s = String(snap);
await page.screenshot({ path: OUT + '/real-01-home.png' });

const has = (t) => s.includes(t);
console.log('=== 首屏判据 ===');
console.log('有「设置」        :', has('设置'));
console.log('有「工具可见性」    :', has('工具可见性'));
console.log('有 required service 错误:', has('cannot get required service'));

// 打印所有出现「设置」的行 + 上下文，看导航里有什么
const lines = s.split('\n');
console.log('\n=== 含「设置」的行 ===');
lines.forEach((l, i) => { if (l.includes('设置')) console.log(i, l.slice(0, 200)); });

console.log('\n=== 前 40 行 ===');
console.log(lines.slice(0, 40).join('\n'));
