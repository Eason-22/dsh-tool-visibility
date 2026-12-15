// round-t1.mjs —— 真机读数：设置页「显示顺序快照」（t1）
//
// 判据（用户 2026-12-14 拍板）：
//   ① 打开页面**只读**上次落盘的那份；没有 ⇒ 默认顺序（按名字）—— **不计算、不落盘**
//   ② 点「统计」成功后 ⇒ 重算顺序并落盘
//   ③ 点「保存」成功后 ⇒ 重算顺序并落盘
//   ④ 切页签 / 勾选 / 数据刷新 ⇒ 都不重算
//
// 用法：ego-browser nodejs -e "await import('file:///C:/.../round-t1.mjs')"
//   本文件由 round-t1-desktop.mjs / round-t1-web.mjs 复用（同一份逻辑，两个入口）。
import fs from 'node:fs';

export const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/docs/measurements/2026-12-14-t1';

/** 顺序快照文件在磁盘上的状态（存在？什么时候写的？内容？）。 */
export function snapState(file) {
  try {
    const st = fs.statSync(file);
    return {
      exists: true,
      mtime: new Date(st.mtimeMs).toISOString(),
      size: st.size,
      content: fs.readFileSync(file, 'utf8').slice(0, 600),
    };
  } catch (error) {
    return { exists: false, mtime: null, size: 0, content: '', err: String(error.code || error.message) };
  }
}

/**
 * 跑一轮真机读数。
 * @param {{which: string, url: string, snapFile: string}} options
 */
export async function runRound(options) {
  const { which, url, snapFile } = options;
  const task = await taskSpace('t1-display-order-' + which + '-' + Date.now());
  const page = task.page('p1');

  const clickText = (re) => page.evaluate((src) => {
    const rx = new RegExp(src);
    const n = [...document.querySelectorAll('*')].filter((e) => e.children.length === 0 && e.textContent && rx.test(e.textContent.trim()));
    if (!n.length) return 'no-node';
    (n[0].closest('button, [role="menuitem"], [role="tab"], a, li') || n[0]).click();
    return 'ok';
  }, re.source);

  /** 打开设置页 → 工具可见性那一节。 */
  const openSection = async () => {
    await page.goto(url, { timeout: 60000 }).catch((e) => console.log('  goto err: ' + String(e).slice(0, 120)));
    await page.waitForTimeout(10000);
    for (let a = 1; a <= 3; a += 1) {
      await page.click('css:button[aria-label="账号菜单"]').catch((e) => console.log('  账号菜单点击失败: ' + String(e).slice(0, 80)));
      await page.waitForTimeout(2500);
      console.log('  账号菜单点了=' + a + '，菜单里有「设置」吗：' + await page.evaluate(() => {
        const n = [...document.querySelectorAll('*')].filter((e) => e.children.length === 0 && (e.textContent || '').trim() === '设置');
        return n.length ? '有' : '没有';
      }));
      await clickText(/^设置$/);
      await page.waitForTimeout(4000);
      console.log('  点设置后有「工具可见性」吗：' + await page.evaluate(() => {
        const n = [...document.querySelectorAll('*')].filter((e) => e.children.length === 0 && /工具可见性/.test((e.textContent || '').trim()));
        return n.length ? '有' : '没有';
      }));
      await clickText(/工具可见性/);
      for (let i = 0; i < 80; i += 1) {
        if (await page.evaluate(() => document.querySelectorAll('input[data-action="toggle"][data-id]').length) > 0) {
          await page.waitForTimeout(4000);   // ★ 等「待定 → 确定」稳定
          return true;
        }
        await page.waitForTimeout(150);
      }
    }
    return false;
  };

  /** 页面上的组顺序（组头那一段）。 */
  const readOrder = () => page.evaluate(() => [...document.querySelectorAll('.group-prefix')].map((e) => e.textContent.trim()));

  /** 点「统计」。 */
  const clickStats = () => page.evaluate(() => {
    const b = document.querySelector('button[data-action="stats-run"]');
    if (!b) return 'no-button';
    b.click();
    return 'clicked';
  });

  /** 宿主那条显示顺序路由（GET）。 */
  const readRoute = () => page.evaluate(async () => {
    const r = await fetch('/dsh-tool-visibility/display-order', { headers: { accept: 'application/json' } });
    const j = await r.json();
    return { status: r.status, ok: j?.ok === true, packages: Array.isArray(j?.order?.packages) ? j.order.packages : null };
  });

  console.log('=== [' + which + '] ① 打开（只读落盘那份，不重算、不写盘）===');
  const before = snapState(snapFile);
  console.log('  打开前 落盘文件：' + JSON.stringify(before));
  const opened = await openSection();
  console.log('  打开成功=' + opened);
  const orderOpen = await readOrder();
  const afterOpen = snapState(snapFile);
  console.log('  打开后 落盘文件：' + JSON.stringify(afterOpen));
  console.log('  打开后 组顺序：' + JSON.stringify(orderOpen));

  console.log('\n=== [' + which + '] ② 点「统计」⇒ 重算 + 落盘 ===');
  console.log('  点击=' + await clickStats());
  await page.waitForTimeout(4000);
  const orderStats = await readOrder();
  const afterStats = snapState(snapFile);
  console.log('  点完 组顺序：' + JSON.stringify(orderStats));
  console.log('  点完 落盘文件：' + JSON.stringify(afterStats));
  const routeAfterStats = await readRoute();
  console.log('  路由读数：' + JSON.stringify(routeAfterStats));
  await page.screenshot({ path: OUT + '/shot-t1-' + which + '-stats.png' }).catch((e) => console.log('  （截图失败，不影响读数）：' + String(e).slice(0, 90)));

  console.log('\n=== [' + which + '] ③ 整页重载（打开 ⇒ 只读落盘那份）===');
  await openSection();
  const orderReload = await readOrder();
  const afterReload = snapState(snapFile);
  console.log('  重载后 组顺序：' + JSON.stringify(orderReload));
  console.log('  重载后 落盘文件：' + JSON.stringify(afterReload));

  await page.screenshot({ path: OUT + '/shot-t1-' + which + '.png' }).catch((e) => console.log('  （截图失败，不影响读数）：' + String(e).slice(0, 90)));
  const summary = {
    which,
    url,
    snapFile,
    before,
    orderOpen,
    afterOpen,
    orderStats,
    afterStats,
    routeAfterStats,
    orderReload,
    afterReload,
  };
  fs.writeFileSync(OUT + '/reading-t1-' + which + '.json', JSON.stringify(summary, null, 2), 'utf8');
  console.log('\n★ 汇总：' + JSON.stringify(summary));
  await task.finish({ keep: [] });
  return summary;
}
