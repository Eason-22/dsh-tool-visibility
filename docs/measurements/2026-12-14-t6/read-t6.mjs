// read-t6.mjs —— t6 真机读数（**只读**：打开设置页、读 DOM、读载荷；**不点「保存」、不点「统计」**）
//
// 读什么（用户能看见的东西）：
//   ① 设置页**不空白**：组行数、工具行数、面板在不在；
//   ② **排序依据可见**：组头那一行里有没有「已勾合计」（= 排序用的已勾之和）；
//   ③ 组顺序（打开时是按名字的默认顺序）；
//   ④ 顺序快照文件**打开前后不变**（打开只读、不落盘）。
//
// 用法：ego-browser nodejs -e "await import('file:///C:/.../read-t6.mjs')"
import fs from 'node:fs';

export const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/docs/measurements/2026-12-14-t6';
export const ORDER_FILE = 'C:/Users/Administrator/.dsh/storages/dsh-tool-visibility/display-order.json';

export async function readRound(options) {
  const { which, url } = options;
  const task = await taskSpace('t6-read-' + which + '-' + Date.now());
  const page = task.page('p1');

  await page.goto(url, { timeout: 60000 }).catch((e) => console.log('  goto err: ' + String(e).slice(0, 120)));
  await page.waitForTimeout(9000);

  // ★ 打开设置页之前，先记下顺序快照文件（证明「打开只读、不落盘」）。
  const orderBefore = fs.existsSync(ORDER_FILE) ? fs.readFileSync(ORDER_FILE, 'utf8') : '(没有这个文件)';

  const fetchJson = async (path, method) => page.evaluate(async ([p, m]) => {
    try {
      const r = await fetch(p, { method: m || 'GET', headers: { accept: 'application/json' } });
      const text = await r.text();
      let j = null;
      try { j = JSON.parse(text); } catch { /* 非 JSON */ }
      return { status: r.status, ok: r.ok, json: j };
    } catch (e) {
      return { status: -1, ok: false, json: null };
    }
  }, [path, method]);

  console.log('=== [' + which + '] ① 设置页载荷 ===');
  const settings = await fetchJson('/dsh-tool-visibility/settings', 'GET');
  console.log('  status=' + settings.status + ' ok=' + settings.ok);
  if (settings.json) {
    const own = settings.json.ownership || {};
    const names = Array.isArray(own.hostToolNames) ? own.hostToolNames : [];
    const visible = Array.isArray(own.visibleToolNames) ? own.visibleToolNames : [];
    console.log('  工具全集（宿主完整注册表）=' + names.length + '；至少一个会话看得见=' + visible.length);
    console.log('  diag.namesSource=' + (settings.json.diag?.namesSource ?? own.namesSource));
  }

  const clickText = (re) => page.evaluate((src) => {
    const rx = new RegExp(src);
    const n = [...document.querySelectorAll('*')].filter((e) => e.children.length === 0 && e.textContent && rx.test(e.textContent.trim()));
    if (!n.length) return 'no-node';
    (n[0].closest('button, [role="menuitem"], [role="tab"], a, li') || n[0]).click();
    return 'ok';
  }, re.source);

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

  const opened = await openSection();
  await page.waitForTimeout(4000);
  console.log('  设置页打开了：' + opened);

  const dom = await page.evaluate(() => {
    const panel = document.querySelector('.dt-resident .panel');
    const rows = [...document.querySelectorAll('.dt-resident .group-row')];
    const groups = [];
    for (const row of rows) {
      const name = (row.querySelector('.group-prefix')?.textContent || '').trim();
      const meta = (row.querySelector('.row-meta')?.textContent || '').trim().replace(/\s+/g, ' ');
      groups.push({ name, meta });
    }
    return {
      panelFound: !!panel,
      groupRows: rows.length,
      toolRows: document.querySelectorAll('input[data-action="toggle"][data-kind="group-tool"]').length,
      hasSortBasis: groups.some((g) => g.meta.includes('已勾合计')),
      groups: groups.slice(0, 10),
    };
  });

  console.log('\n=== [' + which + '] ② 设置页 DOM ===');
  console.log('  面板在不在=' + dom.panelFound + '；组行数=' + dom.groupRows + '；工具行数=' + dom.toolRows);
  console.log('  组头里有「已勾合计」（排序依据可见）=' + dom.hasSortBasis);
  for (const g of dom.groups) console.log('    · ' + g.name + ' → ' + g.meta);

  const orderAfter = fs.existsSync(ORDER_FILE) ? fs.readFileSync(ORDER_FILE, 'utf8') : '(没有这个文件)';
  console.log('\n=== [' + which + '] ③ 顺序快照文件（打开只读、不落盘）===');
  console.log('  打开前 ' + orderBefore.length + ' 字节 → 打开后 ' + orderAfter.length + ' 字节；内容一字不差=' + (orderBefore === orderAfter));

  try { fs.mkdirSync(OUT, { recursive: true }); } catch { /* 目录已存在 */ }
  fs.writeFileSync(OUT + '/dom-' + which + '.json', JSON.stringify(dom, null, 2));
  return dom;
}
