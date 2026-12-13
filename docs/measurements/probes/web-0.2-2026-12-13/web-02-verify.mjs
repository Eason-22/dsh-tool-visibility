/**
 * 托管 web 旧宿主（0.2.x）线上验证探针 —— dsh-tool-visibility 0.1.4
 *
 * 用途：在托管 web 实例（WSL 里的 dsh web）上，**用真实浏览器**验两件事：
 *   ① 「工具可见性」设置页能打开、能勾选、能保存（插件自己写的保存通道 → 宿主表单接受）
 *   ② 改完勾选后跑一轮真实对话 ⇒ 宿主侧收窄真的发生（runtime.json 里 restrictApplied/denyCount 上涨）
 *
 * ★ 为什么不是 ego-browser：本次实测时 ego lite 报 "Please complete the onboarding process first"，
 *   且子任务里拿不到桌面应用授权（APP_APPROVAL_UNAVAILABLE）⇒ 改用 **360ChromeX + CDP** 自带真实 Chromium，
 *   截图/点击（Input.dispatchMouseEvent）都是浏览器原生事件，口径与 ego 一致。
 *
 * 用法（token 每次重启都变，必须现读）：
 *   1) WSL 侧：cat /home/fg/.dsh/storages/dsh-autorestart/access.json  → 里面的 url
 *   2) node web-02-verify.mjs "<access.json 里的 url>"
 *
 * 配套：linecheck.mjs（在 WSL 里跑，验宿主是 view 线还是 registry 线）。
 */
import { connect } from './cdp.mjs';

const URL = process.argv[2];
if (!URL) { console.error('用法：node web-02-verify.mjs "<实例 url>"'); process.exit(2); }
const OUT = 'C:/Users/Administrator/AppData/Local/Temp/dsh-verify/web02';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const api = await connect(9333);

async function state() {
  return api.eval(`(() => {
    const e = [...document.querySelectorAll('input[type=checkbox]')].find(x => x.getAttribute('data-id') === 'release_board');
    const t = document.body.innerText;
    return { checked: e ? e.checked : null, hidden: (t.match(/隐藏[^\\n]*/g) || []), sel: (t.match(/常驻勾选[^\\n]*/g) || []) };
  })()`);
}
async function clickTool(toolId) {
  const p = await api.eval(`(() => {
    const e = [...document.querySelectorAll('input[type=checkbox]')].find(x => x.getAttribute('data-id') === '${toolId}');
    if (!e) return null;
    e.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = e.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!p) throw new Error('找不到工具 ' + toolId);
  await api.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, buttons: 0 });
  await sleep(120);
  await api.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1, buttons: 1 });
  await api.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1, buttons: 0 });
  await sleep(2000);
  return p;
}

await api.goto(URL, 10000);
console.log('URL=' + await api.eval('location.href'));

// ① 账号菜单 → 设置 → 工具可见性
await api.clickSelector('document.querySelector(\'[aria-label="账号菜单"]\')', 'account menu');
await sleep(2000);
await api.clickSelector(`(() => { const els=[...document.querySelectorAll('*')].filter(e=>e.children.length===0 && (e.textContent||'').trim()==='设置' && (e.offsetWidth||e.offsetHeight)); return els[0]||null; })()`, '设置');
await sleep(5000);
await api.clickSelector(`(() => { const els=[...document.querySelectorAll('*')].filter(e=>e.children.length===0 && (e.textContent||'').trim()==='工具可见性' && (e.offsetWidth||e.offsetHeight)); return els[0]||null; })()`, '工具可见性');
await sleep(8000);
await api.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 2400, deviceScaleFactor: 1, mobile: false });
await sleep(1500);
console.log('面板已打开：', (await api.bodyText()).includes('常驻工具选择'));

// ② 展开 1 个工具的分组（dsh-release-board），点它的勾选框（真实鼠标点击）
await api.clickSelector(`document.querySelectorAll('details.group-details')[4].querySelector('summary')`, 'expand group');
await sleep(1500);
console.log('点击前：', JSON.stringify(await state()));
console.log('真实鼠标点击位置：', JSON.stringify(await clickTool('release_board')));
console.log('点击后：', JSON.stringify(await state()));

// ③ 点「保存」
const sp = await api.eval(`(() => { const b=[...document.querySelectorAll('button')].filter(x=>(x.innerText||'').trim()==='保存' && (x.offsetWidth||x.offsetHeight)); if(!b.length) return null; const el=b[b.length-1]; el.scrollIntoView({block:'center',behavior:'instant'}); const r=el.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
await api.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sp.x, y: sp.y, button: 'left', clickCount: 1, buttons: 1 });
await api.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: sp.x, y: sp.y, button: 'left', clickCount: 1, buttons: 0 });
await sleep(9000);
const body = await api.bodyText();
console.log('保存反馈：', (body.split('\n').filter((l) => /已保存|保存中|宿主表单/.test(l))).join(' | '));
await api.shot(OUT + '/shot-saved.png');

// ④ 新建会话，跑一轮真实对话（触发宿主侧收窄）
await api.clickSelector(`(() => { const els=[...document.querySelectorAll('button')].filter(e=>(e.innerText||'').trim()==='关闭' && (e.offsetWidth||e.offsetHeight)); return els[0]||null; })()`, 'close settings');
await sleep(2500);
await api.clickSelector('document.querySelector(\'[aria-label="新建会话"]\')', 'new session');
await sleep(4000);
const inp = await api.eval(`(() => { const el=document.querySelector('textarea')||document.querySelector('[contenteditable="true"]'); if(!el) return null; const r=el.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
await api.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: inp.x, y: inp.y, button: 'left', clickCount: 1, buttons: 1 });
await api.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: inp.x, y: inp.y, button: 'left', clickCount: 1, buttons: 0 });
await sleep(600);
await api.send('Input.insertText', { text: 'ping' });
await sleep(1000);
await api.clickSelector('document.querySelector(\'[aria-label="发送消息"]\')', 'send');
await sleep(25000);
const tail = (await api.bodyText()).slice(-400);
console.log('对话结果片段：', tail.replace(/\n+/g, ' | '));
await api.shot(OUT + '/shot-turn.png');

console.log('\n接着读 WSL 侧 runtime.json：');
console.log('  python3 -c "import json;d=json.load(open(\'/home/fg/.dsh/storages/dsh-tool-visibility/runtime.json\'));g=d[\'diagnose\'];print({k:g.get(k) for k in [\'restrictApplied\',\'denyCount\',\'keptCount\',\'restrictSkipReason\']})"');
api.close();
