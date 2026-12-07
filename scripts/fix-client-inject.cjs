// 修 package.json：补上 dsh-client-ui-slots（我代码里调 ctx.slots 却没声明依赖）
// 严禁 PowerShell —— 用 Node 写，保证无 BOM
const fs = require('node:fs');
const P = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/package.json';

const raw = fs.readFileSync(P, 'utf8');
const j = JSON.parse(raw);
const before = JSON.stringify(j.dsh.client.inject);

const need = '@deepseek-ai/dsh-client-ui-slots';
if (!j.dsh.client.inject.includes(need)) j.dsh.client.inject.unshift(need);
// settings-plugins 让设置页知道要渲染本插件的配置表单，workbuddy 也注入了它
const need2 = '@deepseek-ai/dsh-client-ui-settings-plugins';
if (!j.dsh.client.inject.includes(need2)) j.dsh.client.inject.push(need2);

fs.writeFileSync(P, JSON.stringify(j, null, 2) + '\n', { encoding: 'utf8' });

// 立刻验：无 BOM + 可解析
const buf = fs.readFileSync(P);
const hasBOM = buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
JSON.parse(fs.readFileSync(P, 'utf8'));

console.log('before:', before);
console.log('after :', JSON.stringify(j.dsh.client.inject));
console.log('BOM   :', hasBOM ? '有 BOM（坏！）' : '无 BOM ✓');
console.log('JSON  : 可解析 ✓');
