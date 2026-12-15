// probe-refresh.mjs —— 连着几次强制刷新设置路由，看「完整注册表」读数稳不稳（**只读**）
import fs from 'node:fs';

const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/docs/measurements/2026-12-14-t5';
const DIAG = 'C:/Users/Administrator/.dsh/storages/dsh-tool-visibility/settings-route-diag.json';

const task = await taskSpace('t5-probe-refresh-' + Date.now());
const page = task.page('p1');
await page.goto('http://127.0.0.1:53305/?token=cMsnd4644HUnHXqkJqNa_OUaH0evRgO_FUeKZ2ZbswU', { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(9000);

for (let i = 1; i <= 6; i += 1) {
  const r = await page.evaluate(async () => {
    const res = await fetch('/dsh-tool-visibility/settings?refresh=1', { headers: { accept: 'application/json' } });
    const j = await res.json();
    const names = j?.ownership?.hostToolNames || [];
    const visible = j?.ownership?.visibleToolNames || [];
    return { status: res.status, total: names.length, visible: visible.length, hasPwsh: names.includes('pwsh'), fromSnapshot: j?.fromSnapshot === true };
  });
  let diag = {};
  try { diag = JSON.parse(fs.readFileSync(DIAG, 'utf8')); } catch { /* 没读到 */ }
  console.log('#' + i + ' ' + JSON.stringify(r)
    + ' | diag: complete=' + diag.completeNames + ' visible=' + diag.visibleNames
    + ' sessions=' + diag.registrySessions + ' liveKnown=' + diag.liveKnown
    + ' liveVisible=' + diag.liveVisible + ' runtimeHost=' + diag.runtimeHostToolNames);
  await page.waitForTimeout(1500);
}
await task.finish({ keep: [] });
