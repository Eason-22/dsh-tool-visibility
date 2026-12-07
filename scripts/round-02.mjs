// 深挖：设置面板里到底有哪些 section？我的插件在哪一步断了？
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/docs';
const FS = await import('node:fs');
const acc = JSON.parse(FS.readFileSync('C:/Users/Administrator/.dsh/storages/dsh-autorestart/access.json', 'utf8'));

const task = await taskSpace('verify-dyntools-settings');
const page = task.page('p1');
await page.goto(acc.url);
await page.waitForTimeout(8000);

// 打开设置：找设置按钮
const snap0 = String(await page.snapshot());
console.log('=== 找设置入口 ===');
const settingLines = snap0.split('\n').filter(l => /设置|Settings|齿轮|gear/i.test(l));
settingLines.forEach(l => console.log(l.trim().slice(0, 180)));

// 直接看浏览器控制台里有没有我插件的加载错误
const errs = await page.evaluate(() => {
  return (window.__dshClientErrors || []).slice(-20);
}).catch(() => 'n/a');
console.log('\n=== 客户端错误 ===', JSON.stringify(errs));

// 看 window 上有没有我的模块
const myMod = await page.evaluate(() => {
  const out = {};
  out.hasModuleLoader = typeof window.__ModuleLoader__ !== 'undefined';
  try {
    out.loadedIds = Object.keys(window.__ModuleLoader__?.__modules || window.__ModuleLoader__?.modules || {});
  } catch (e) { out.loadedIds = 'err:' + e.message; }
  return out;
}).catch(e => 'eval失败:' + e.message);
console.log('\n=== ModuleLoader 状态 ===', JSON.stringify(myMod, null, 1));

await page.screenshot({ path: OUT + '/real-02-settings-search.png' });
