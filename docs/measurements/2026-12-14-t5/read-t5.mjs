// read-t5.mjs —— t5 真机读数（**只读**：打开页面、读载荷、读列表；**不点「保存」、不点「统计」**）
//
// 读什么：
//   ① GET /dsh-tool-visibility/settings  → 页面载荷（ownership.hostToolNames / visibleToolNames / diag）
//   ② GET /dsh-tool-visibility/stats     → 统计载荷（调用最多的工具那张表）
//   ③ 页面 DOM：工具清单里有没有 pwsh 等「只在别的会话作用域里」的工具；搜索能不能搜到；
//      统计页 pwsh 有没有「已移除」徽标、ops_bash 有没有。
//
// 用法：ego-browser nodejs -e "await import('file:///C:/.../read-t5.mjs')"
import fs from 'node:fs';

export const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/docs/measurements/2026-12-14-t5';
export const OWN = 'C:/Users/Administrator/.dsh/storages/dsh-tool-visibility/tool-ownership.json';

/** 这批工具在真机上**只在会话层**（宿主自己的那一层）⇒ 修好之前它们在页面上一条都没有。 */
export const SESSION_LAYER_TOOLS = [
  'pwsh', 'read', 'present', 'job_list', 'web_search', 'terminal_open', 'list_agents',
];

export async function readRound(options) {
  const { which, url } = options;
  const task = await taskSpace('t5-read-' + which + '-' + Date.now());
  const page = task.page('p1');

  await page.goto(url, { timeout: 60000 }).catch((e) => console.log('  goto err: ' + String(e).slice(0, 120)));
  await page.waitForTimeout(9000);

  const fetchJson = async (path, method) => page.evaluate(async ([p, m]) => {
    try {
      const r = await fetch(p, { method: m || 'GET', headers: { accept: 'application/json' } });
      const text = await r.text();
      let j = null;
      try { j = JSON.parse(text); } catch { /* 非 JSON */ }
      return { status: r.status, ok: r.ok, json: j, textHead: text.slice(0, 200) };
    } catch (e) {
      return { status: -1, ok: false, json: null, textHead: String(e).slice(0, 200) };
    }
  }, [path, method]);

  console.log('=== [' + which + '] ① 设置页载荷 ===');
  const settings = await fetchJson('/dsh-tool-visibility/settings', 'GET');
  console.log('  status=' + settings.status + ' ok=' + settings.ok);
  if (settings.json) {
    fs.writeFileSync(OUT + '/payload-' + which + '.json', JSON.stringify(settings.json, null, 2));
    const own = settings.json.ownership || {};
    const names = Array.isArray(own.hostToolNames) ? own.hostToolNames : [];
    const visible = Array.isArray(own.visibleToolNames) ? own.visibleToolNames : [];
    console.log('  工具全集（宿主完整注册表）=' + names.length + '；收窄后可见集=' + visible.length);
    console.log('  会话层工具在全集里吗：' + JSON.stringify(
      SESSION_LAYER_TOOLS.map((n) => n + '=' + names.includes(n))));
    console.log('  diag=' + JSON.stringify(settings.json.diag));

    let persisted = [];
    try { persisted = JSON.parse(fs.readFileSync(OWN, 'utf8')).hostToolNames || []; } catch { /* 无归属表 */ }
    const set = new Set(names);
    const missing = persisted.filter((n) => !set.has(n));
    console.log('  落盘归属表 hostToolNames=' + persisted.length + '；页面里没有的=' + missing.length
      + '（' + JSON.stringify(missing.slice(0, 12)) + '）');
  } else {
    console.log('  载荷不是 JSON：' + settings.textHead);
  }

  console.log('\n=== [' + which + '] ② 统计页载荷 ===');
  let stats = await fetchJson('/dsh-tool-visibility/stats', 'GET');
  if (!stats.ok || !stats.json) stats = await fetchJson('/dsh-tool-visibility/stats', 'POST');
  console.log('  status=' + stats.status + ' ok=' + stats.ok);
  if (stats.json) {
    fs.writeFileSync(OUT + '/stats-' + which + '.json', JSON.stringify(stats.json, null, 2));
    const rows = Array.isArray(stats.json.top) ? stats.json.top : (Array.isArray(stats.json.stats?.top) ? stats.json.stats.top : []);
    console.log('  top 行数=' + rows.length + '；有 pwsh=' + rows.some((r) => r?.name === 'pwsh')
      + '；有 ops_bash=' + rows.some((r) => r?.name === 'ops_bash'));
  }

  console.log('\n=== [' + which + '] ③ 页面 DOM（打开设置 → 工具可见性）===');
  const clickText = (re) => page.evaluate((src) => {
    const rx = new RegExp(src);
    const n = [...document.querySelectorAll('*')].filter((e) => e.children.length === 0 && e.textContent && rx.test(e.textContent.trim()));
    if (!n.length) return 'no-node';
    (n[0].closest('button, [role="menuitem"], [role="tab"], a, li') || n[0]).click();
    return 'ok';
  }, re.source);

  // 打开：账号菜单 → 设置 → 工具可见性
  // ★ 开**两次**：第一次打开时路由还在用「上次那份快照」，页面后台那次刷新才把新表写回去；
  //   第二次打开拿到的才是新表（真机口径：改完插件后的第一次打开看��旧名单）。
  const openSection = async () => {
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
      const has = await page.evaluate(() => document.querySelectorAll('input[data-action="toggle"][data-id]').length);
      if (has > 0) return true;
    }
    return false;
  };

  await openSection();
  await page.waitForTimeout(4000);
  // ★ 重开一次：这一次的首屏载荷就是「刷新过的那份」。
  await page.goto(url, { timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(9000);
  await openSection();

  const listState = await page.evaluate((names) => {
    const toolIds = [...document.querySelectorAll('input[data-action="toggle"][data-kind="group-tool"]')].map((i) => i.getAttribute('data-id'));
    const groupIds = [...document.querySelectorAll('input[data-action="toggle"][data-kind="group"]')].map((i) => i.getAttribute('data-id'));
    const out = { toolRows: toolIds.length, groupRows: groupIds.length, present: {} };
    for (const n of names) out.present[n] = toolIds.includes(n);
    return out;
  }, SESSION_LAYER_TOOLS);
  console.log('  工具行数=' + listState.toolRows + '；组行数=' + listState.groupRows
    + '；会话层工具在列表里吗：' + JSON.stringify(listState.present));

  // ★ 搜索框里填 pwsh（**只读**：不点保存）⇒ 看还剩哪些行。
  //   ★ 用原生 setter 赋值：React 受控输入框只认 native setter 派发的 input 事件。
  await page.evaluate(() => {
    const box = document.querySelector('input[data-action="search"]');
    if (!box) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(box, 'pwsh');
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.waitForTimeout(1500);
  const searchState = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('input[data-action="toggle"][data-kind="group-tool"]')]
      .filter((i) => i.offsetParent !== null)
      .map((i) => i.getAttribute('data-id'));
    const names = [...document.querySelectorAll('.row-tool-name')].map((e) => (e.textContent || '').trim());
    return { visibleRows: rows.length, hasPwsh: rows.includes('pwsh'), visibleNames: names.slice(0, 12) };
  });
  console.log('  搜 pwsh 后可见行=' + searchState.visibleRows + '；含 pwsh=' + searchState.hasPwsh
    + '；可见的名字=' + JSON.stringify(searchState.visibleNames));

  // 统计页：「已移除」徽标
  await page.evaluate(() => {
    const b = document.querySelector('button[data-action="tab"][data-pane="stats"]');
    if (b) b.click();
  });
  await page.waitForTimeout(2500);
  const badgeState = await page.evaluate(() => {
    const read = (name) => {
      const cells = [...document.querySelectorAll('td.pkg-name')];
      const cell = cells.find((c) => (c.textContent || '').trim().startsWith(name));
      if (!cell) return { found: false };
      return { found: true, removed: /已移除/.test(cell.textContent || ''), text: (cell.textContent || '').trim().slice(0, 40) };
    };
    return { pwsh: read('pwsh'), ops_bash: read('ops_bash'), ops_grep: read('ops_grep') };
  });
  console.log('  统计页徽标：pwsh=' + JSON.stringify(badgeState.pwsh)
    + '；ops_bash=' + JSON.stringify(badgeState.ops_bash)
    + '；ops_grep=' + JSON.stringify(badgeState.ops_grep));

  await task.finish({ keep: [] });
}
