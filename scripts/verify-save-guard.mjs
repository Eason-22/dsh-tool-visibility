#!/usr/bin/env node
/**
 * scripts/verify-save-guard.mjs —— 保存闸的自检（2026-12-05 task-33）。
 *
 * 这条验证证明什么：
 *   实时归属数据**没到**时，保存必须**被拒绝**并说清原因，而且**一个字都不许写出去**
 *   （绝不静默写）；数据**到了**时保存照常走通；数据**被降级清空**
 *   （setRuntimeOwnership(null)）之后仍然**不许存**；数据**到了之后又被宿主换掉一份**
 *   （lib/index.js 直接调 setRuntimeOwnership，2026-12-05 task-34 的漏洞）同样**不许存**。
 *
 * 为什么要有这条（那天出的是真事故）：
 *   2026-12-05：产物 lib/client.js 里 __DT_OWNERSHIP__ 的运行时字段被清空（task-32），
 *   设置页首帧据此把「哪些工具该显示成已勾选」判错 → 用户点保存 →
 *   页面把「此刻显示为勾选的」原样写回配置 → 收起名单从 1 条变成 66 条。
 *   根因不是「某一行算错了」，而是**保存时没有确认页面上显示的东西是真的**
 *   ⇒ 这次加保存闸（liveOwnershipGuard / saveResidentConfigGuarded）。
 *
 * ★ 判定口径 = **来源**（这份数据是不是现问宿主来的），不是「表空不空」：
 *   「产物里的空骨架」与「宿主真的没有工具」都可能是空的 ⇒ 判空会误判。
 *   所以这里专门造一个「实时但空」的载荷，断言它**照样算到了**。
 *
 * ★ 按钮层也要钉住：实时数据没到时，保存按钮**置灰**并把原因摆出来。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import {
  applyLiveOwnership,
  buildRows,
  buildViewModel,
  liveOwnershipGuard,
  renderToHtml,
  saveResidentConfigGuarded,
  selectionFromConfig,
} from '../lib/settings-page.js';
import { setRuntimeOwnership } from '../lib/packages.js';

/* ---------- 断言小工具：失败时必须点名是哪一条没过 ---------- */

const failures = [];
let total = 0;

function check(label, ok, expected, actual) {
  total += 1;
  if (ok) {
    console.log(`  [过] ${label}`);
    return true;
  }
  const text = `${label} —— 期望 ${expected}，实际 ${actual}`;
  failures.push(text);
  console.log(`  [不过] ${text}`);
  return false;
}

function finish(title) {
  if (failures.length === 0) {
    console.log(`\n${title}：${total} 条断言全部通过。`);
    process.exit(0);
  }
  console.log(`\n${title}：${failures.length}/${total} 条断言没过：`);
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}

/* ---------- 假的宿主上下文 ---------- */

/** 每次写入都记一笔 —— 用来证明「一个字都没写出去」。 */
const writes = [];

const ctx = {
  configForms: {
    get: () => ({
      set: async (key, value) => {
        writes.push({ channel: 'config-form', key, value });
        return true;
      },
    }),
  },
  fiber: { entry: 'dsh-tool-visibility' },
  get: () => undefined,
};

const selection = { packages: ['dsh-codekg'], tools: ['ops_bash'] };

/** 本地退路也记一笔（万一闸漏了，这条也会被看见）。 */
const fallbackWrite = async (values) => {
  writes.push({ channel: 'local-config', values });
  return { ok: true, path: '<tmp>/config.json' };
};

/** 页面上那个「保存」按钮的标签（渲染成 HTML 之后长这样）。 */
function saveButtonOf(html) {
  const hit = String(html).match(/<button[^>]*data-action="save"[^>]*>/);
  return hit ? hit[0] : '';
}

/* ═══════════════ ① 实时数据**没到** ⇒ 拒绝保存 + 按钮置灰 ═══════════════ */

console.log('== verify-save-guard：实时归属数据没到时，保存必须被拒绝 ==');

console.log('');
console.log('① 实时数据没到：闸判「不许存」，保存被拒绝，一个字都不写');

// 假行：只为把页面渲染出来（按钮那一层要验），不参与判定。
const rows = buildRows({ merged: { 'fa-alpha-1': 5, 'fa-solo-1': 4 } }, ['fa-pkg-alpha'], undefined);

const guard1 = liveOwnershipGuard();
check('①.1 实时数据没到时，闸判「不许存」', guard1.ok === false, 'ok=false', `ok=${guard1.ok}`);
check('①.2 闸给出明确原因（非空）',
  typeof guard1.reason === 'string' && guard1.reason.trim() !== '', '非空原因', JSON.stringify(guard1.reason));
check('①.3 原因点名「实时归属数据」（让人知道差什么）',
  String(guard1.reason).includes('实时归属数据'), '含「实时归属数据」', guard1.reason);

const r1 = await saveResidentConfigGuarded(ctx, selection, { write: fallbackWrite });
check('①.4 保存被拒绝（ok=false）', r1.ok === false, 'ok=false', `ok=${r1.ok}`);
check('①.5 拒绝理由是闸给的（channel=guard），不是通道诊断',
  r1.channel === 'guard' && String(r1.reason).includes('实时归属数据'),
  'channel=guard 且理由点名实时数据', `${r1.channel} / ${r1.reason}`);
check('①.6 ★ 一个字都没写出去（宿主表单与本地退路都没被碰过）',
  writes.length === 0, '0 次写入', `${writes.length} 次：${JSON.stringify(writes)}`);

// —— 按钮层：置灰 + 说清原因 ——
const htmlBlocked = renderToHtml(buildViewModel({
  rows, selection: selectionFromConfig({}), query: '', saveGuard: guard1,
}));
const buttonBlocked = saveButtonOf(htmlBlocked);
check('①.7 实时数据没到时保存按钮置灰',
  /disabled="true"/.test(buttonBlocked), '按钮带 disabled="true"', buttonBlocked || '(没找到保存按钮)');
check('①.8 按钮上带着原因（title 里说清为什么不给存）',
  buttonBlocked.includes('title=') && buttonBlocked.includes('实时归属数据'),
  'title 里点名实时数据', buttonBlocked || '(没找到保存按钮)');
check('①.9 页面底部提示把原因摆出来（不许只置灰不说话）',
  String(htmlBlocked).includes(guard1.reason), '页面里含闸给的理由', '(没找到)');

/* ═══════════════ ② 实时数据**到了** ⇒ 照常保存 + 按钮恢复可点 ═══════════════ */

console.log('');
console.log('② 实时数据到了：闸放行，保存走通，按钮恢复可点');

const LIVE = {
  degraded: false,
  tools: { ops_bash: 'dsh-ops', dsh_codekg_query: 'dsh-codekg' },
  hostPackageTools: {},
  hostToolNames: ['ops_bash', 'dsh_codekg_query'],
  verdicts: { 'dsh-ops': 'owner', 'dsh-codekg': 'owner' },
};
const applied = applyLiveOwnership(LIVE);
check('②.1 applyLiveOwnership 装得上实时表', applied === true, 'true', String(applied));

const guard2 = liveOwnershipGuard();
check('②.2 实时数据到了 ⇒ 闸放行', guard2.ok === true, 'ok=true', `ok=${guard2.ok}（${guard2.reason}）`);

const before2 = writes.length;
// ★ t58：保存成功后还会**刷新一次插件路由**（GET ?refresh=1）⇒ 这里给一个
//   「刷新成功」的 fetch 替身（这条自检关心的是**保存闸**，不是路由）。
const refreshOk = async () => ({ status: 200, json: async () => ({ ok: true }) });
const r2 = await saveResidentConfigGuarded(ctx, selection, { write: fallbackWrite, fetch: refreshOk });
check('②.3 能正常保存（走宿主表单那条路）',
  r2.ok === true && r2.channel === 'config-form', 'ok=true channel=config-form', `${r2.ok} / ${r2.channel} / ${r2.reason}`);
check('②.4 真的写进去了（新口径只有收起名单这一个键）',
  writes.length === before2 + 1
  && writes[before2].key === 'hiddenTools',
  '多出 1 次写入（hiddenTools）', JSON.stringify(writes.slice(before2)));

const htmlReady = renderToHtml(buildViewModel({
  rows, selection: selectionFromConfig({}), query: '', saveGuard: guard2,
}));
const buttonReady = saveButtonOf(htmlReady);
check('②.5 实时数据到了以后保存按钮恢复可点',
  !buttonReady.includes('disabled'), '按钮不带 disabled', buttonReady || '(没找到保存按钮)');

/* ═══════════════ ③ 降级（setRuntimeOwnership(null)）⇒ 仍然不许存 ═══════════════ */

console.log('');
console.log('③ 降级（setRuntimeOwnership(null)）：不算「数据到了」，保存仍被拒');

setRuntimeOwnership(null);
const guard3 = liveOwnershipGuard();
check('③.1 降级后闸判「不许存」', guard3.ok === false, 'ok=false', `ok=${guard3.ok}`);
check('③.2 原因点名「降级」（让人知道是降级，不是没加载）',
  String(guard3.reason).includes('降级'), '含「降级」', guard3.reason);

const before3 = writes.length;
const r3 = await saveResidentConfigGuarded(ctx, selection, { write: fallbackWrite });
check('③.3 降级后保存仍被拒绝',
  r3.ok === false && r3.channel === 'guard', 'ok=false channel=guard', `${r3.ok} / ${r3.channel}`);
check('③.4 ★ 降级后还是没写出去',
  writes.length === before3, `${before3} 次（没多）`, `${writes.length} 次`);

/* ═══════════════ ④ 「实时但空」也算到了 ⇒ 不许靠判空误判 ═══════════════ */

console.log('');
console.log('④ 实时但空的载荷：照样算「到了」（不许靠判空判断）');

applyLiveOwnership({ degraded: false, tools: {}, hostPackageTools: {}, hostToolNames: [], verdicts: {} });
const guard4 = liveOwnershipGuard();
check('④.1 「实时但空」也算数据到了（判据是来源，不是空不空）',
  guard4.ok === true, 'ok=true', `ok=${guard4.ok}（${guard4.reason}）`);

/* ═══════════════ ⑤ 到了之后宿主又换了一份 ⇒ 不许存（2026-12-05 task-34） ═══════════════ */

console.log('');
console.log('⑤ 实时数据到过、随后宿主又换了一份：闸判「不许存」，一个字都不写');

// 先回到「实时数据已到」的状态（对照组）。
applyLiveOwnership(LIVE);
const guard5before = liveOwnershipGuard();
check('⑤.1 换之前闸是放行的（对照组：证明拒的是「被换掉」这件事）',
  guard5before.ok === true, 'ok=true', `ok=${guard5before.ok}（${guard5before.reason}）`);

// 模拟 lib/index.js 那两处：宿主重算 / 扫描之后**直接**调 packages.js 的 setRuntimeOwnership
// —— 它绕过了 settings-page.js，2026-12-05 的漏洞就在这儿。
const HOST_REPLACED = {
  degraded: false,
  tools: { some_other_tool: 'dsh-ops' },
  hostPackageTools: {},
  hostToolNames: ['some_other_tool'],
  verdicts: { 'dsh-ops': 'owner' },
};
setRuntimeOwnership(HOST_REPLACED);

const guard5 = liveOwnershipGuard();
check('⑤.2 宿主换掉之后闸判「不许存」', guard5.ok === false, 'ok=false', 'ok=' + guard5.ok);
check('⑤.3 原因点名「换」（让人知道是数据被换了，不是没加载）',
  String(guard5.reason).includes('换'), '含「换」', guard5.reason);
check('⑤.4 原因说清「重新加载」（告诉用户下一步做什么）',
  String(guard5.reason).includes('重新加载'), '含「重新加载」', guard5.reason);

const before5 = writes.length;
const r5 = await saveResidentConfigGuarded(ctx, selection, { write: fallbackWrite });
check('⑤.5 保存被拒绝（ok=false，channel=guard）',
  r5.ok === false && r5.channel === 'guard', 'ok=false channel=guard', r5.ok + ' / ' + r5.channel);
check('⑤.6 ★ 一个字都没写出去（宿主表单与本地退路都没被碰过）',
  writes.length === before5, before5 + ' 次（没多）',
  writes.length + ' 次：' + JSON.stringify(writes.slice(before5)));

/* ---------- 收尾：还原槽位，不留残留 ---------- */
setRuntimeOwnership(null);

finish('verify-save-guard：保存闸');
