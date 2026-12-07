// 重启后验证 v2：不点按钮，直接在 DOM 里找「工具可见性」设置页
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/docs';
const FS = await import('node:fs');
const acc = JSON.parse(FS.readFileSync('C:/Users/Administrator/.dsh/storages/dsh-autorestart/access.json', 'utf8'));

const task = await taskSpace('verify-dyntools-v2');
const page = task.page('p1');

console.log('pid =', acc.pid, ' port =', acc.port);
await page.goto(acc.url);
await page.waitForTimeout(12000);

// 1) 我的模块被加载了吗？遍历 ModuleLoader 内部可读状态
const loaderState = await page.evaluate(() => {
  const ml = window.__ModuleLoader__;
  const out = { mode: ml?.mode, keys: Object.keys(ml || {}) };
  // pendingQueue 可能是 Promise 或数组
  try { out.pending = Array.isArray(ml?.pendingQueue) ? ml.pendingQueue.length : typeof ml?.pendingQueue; } catch {}
  // 找所有可能记录模块 id 的地方
  const ids = new Set();
  const scan = (obj, depth) => {
    if (!obj || depth > 2) return;
    try {
      for (const k of Object.keys(obj)) {
        const v = obj[k];
        if (typeof v === 'string' && /dsh-/.test(v)) ids.add(v);
        else if (v && typeof v === 'object') scan(v, depth + 1);
      }
    } catch {}
  };
  scan(ml, 0);
  out.foundIds = [...ids].slice(0, 40);
  return out;
}).catch((e) => ({ err: String(e) }));
console.log('\n[1] ModuleLoader:', JSON.stringify(loaderState, null, 1));

// 2) DOM 里到底有没有我的东西
const domProbe = await page.evaluate(() => {
  const bodyText = document.body?.innerText || '';
  const pick = (needle) => bodyText.includes(needle);
  // 找所有 button 的 aria-label / textContent，看有没有设置入口
  const buttons = [...document.querySelectorAll('button')]
    .map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim())
    .filter(Boolean);
  return {
    hasDyntools: pick('工具可见性'),
    hasResident: pick('常驻工具选择'),
    hasStats: pick('工具调用次数统计'),
    hasOpsZh: pick('系统运维'),
    hasDshOps: pick('dsh-ops'),
    buttonsContainingSettings: buttons.filter((t) => /设置|Settings/.test(t)).slice(0, 10),
    totalButtons: buttons.length,
  };
}).catch((e) => ({ err: String(e) }));
console.log('\n[2] DOM 探测:', JSON.stringify(domProbe, null, 1));

await page.screenshot({ path: OUT + '/real-04-main.png' });

// 3) 试着打开设置：用 aria-label 精确点
const opened = await page.evaluate(() => {
  const btn = [...document.querySelectorAll('button')]
    .find((b) => /^(设置|Settings)$/.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
  if (!btn) return 'no-settings-button';
  btn.click();
  return 'clicked:' + (btn.getAttribute('aria-label') || btn.textContent).trim();
}).catch((e) => 'err:' + String(e));
console.log('\n[3] 点设置:', opened);
await page.waitForTimeout(4000);

const afterSettings = await page.evaluate(() => {
  const bodyText = document.body?.innerText || '';
  const buttons = [...document.querySelectorAll('button')]
    .map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim())
    .filter(Boolean);
  return {
    hasDyntools: bodyText.includes('工具可见性'),
    hasResident: bodyText.includes('常驻工具选择'),
    hasStats: bodyText.includes('工具调用次数统计'),
    hasOpsZh: bodyText.includes('系统运维'),
    // 设置面板左侧导航项
    navItems: buttons.filter((t) => t.length > 0 && t.length < 20).slice(0, 40),
  };
}).catch((e) => ({ err: String(e) }));
console.log('\n[4] 设置面板:', JSON.stringify(afterSettings, null, 1));

await page.screenshot({ path: OUT + '/real-05-settings.png' });

const spaces = await listTaskSpaces();
for (const s of spaces.filter((x) => /verify-dyntools-v2/.test(String(x.name)))) {
  const t = await taskSpace(s.id);
  console.log(await t.finish({ keep: [] }));
}
