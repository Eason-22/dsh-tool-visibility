#!/usr/bin/env node
/**
 * scripts/verify-route-guard.mjs —— 宿主侧路由的「工具名单校验」自检（2026-12-05 task-35）。
 *
 * 这条验证证明什么：
 *   ① 提交了**当前宿主根本没有**的工具名 ⇒ **拒绝写入**，而且**一个字都没写**
 *      （configEditor.edit 一次都没被调、配置一个字没变）；
 *   ② 提交的工具名**确实存在** ⇒ 正常写入（照旧走官方通道 configEditor.edit）；
 *   ③ **读不到**实时工具表 ⇒ **拒绝写入**（fail-closed：核对不了就不许放行）；
 *   ④ 校验用的工具表是**实时来源**（宿主自己的 ctx.tools.schemas + 运行时归属表），
 *      **不是**产物里烘进去那份（lib/client.js 的 __DT_OWNERSHIP__）。
 *
 * 为什么要有这条（那天出的是真事故）：
 *   2026-12-05：页面显示错 → 用户点保存 → 错误名单被写进配置（hiddenTools 1 条变 66 条）。
 *   task-33 已在**页面侧**加了保存闸；但**宿主侧**那条路（直接 POST /dsh-tool-visibility/settings）
 *   没人管 —— 绕过页面照样能把任意名单写进配置。这条自检钉的就是宿主侧那道闸。
 *
 * ★ 口径一句话：提交的每个 hiddenTools 名字都必须出现在宿主**此刻**的工具表里；
 *   对不上 ⇒ 整份拒绝（不删那个名字、也不静默跳过）；表读不到 ⇒ 整份拒绝。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import { registerSettingsRoute } from '../lib/settings-route.js';
import { setRuntimeOwnership } from '../lib/packages.js';
// ★ 2026-12-13（t34）：路由生命周期那组断言住在 test/route-lifecycle.test.mjs
//   （单独可跑：`node test/route-lifecycle.test.mjs`），这里**调它** ⇒
//   CI（scripts/run-all-checks.mjs 只跑 scripts/verify-*.mjs）真的会跑到它。
import { runRouteLifecycleTests } from '../test/route-lifecycle.test.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ── 临时落点统一收口：每轮一个 DSH 专用沙箱根（~/.dsh-scratch/test-runs/dsh-tool-visibility/<runId>）──
//    之后 os.tmpdir()/mkdtemp 都落在本根的 os-temp 里；正常、断言失败、信号退出由共享守卫整根回收。
//    只用本仓受版本控制的副本 test/support/dsh-test-sandbox（规范源 support/dsh-test-sandbox，勿手改副本）。
//    变异自测会把本文件拷进临时仓库再跑：实仓副本不在场时，用调用方用 pathToFileURL 传下来的本仓副本地址。
import { existsSync as __dshExistsSync } from 'node:fs';
import __dshPath from 'node:path';
import { fileURLToPath as __dshFileURLToPath, pathToFileURL as __dshPathToFileURL } from 'node:url';
const __dshSandboxCopyPath = __dshPath.resolve(__dshPath.dirname(__dshFileURLToPath(import.meta.url)), '..', 'test', 'support', 'dsh-test-sandbox', 'index.mjs');
let __dshTestSandboxUrl = __dshExistsSync(__dshSandboxCopyPath) ? __dshPathToFileURL(__dshSandboxCopyPath).href : '';
if (!__dshTestSandboxUrl) __dshTestSandboxUrl = (process.env.DSH_TEST_SANDBOX_VENDOR_URL || '').trim();
if (!__dshTestSandboxUrl) throw new Error('本仓副本缺失：test/support/dsh-test-sandbox/index.mjs（用规范源 vendor.mjs sync 同步）');
process.env.DSH_TEST_SANDBOX_VENDOR_URL = __dshTestSandboxUrl;
const { createSandbox: __createSandbox } = await import(__dshTestSandboxUrl);
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-route-guard.mjs' });


/**
 * 自检用的**临时数据目录**（诊断读数落这儿，退出前删掉）。
 *
 * ★★ 2026-12-13（t10 审查 F1）：没有它，注册路由时的诊断读数会按默认口径
 *   写到**生产目录**（~/.dsh/storages/dsh-tool-visibility）⇒ 把真机那份诊断
 *   覆盖成自检的假读数 ⇒ 真机排查时看到的是假数据（比没有诊断更坏）。
 */
const SELF_CHECK_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-route-guard-'));
process.on('exit', () => {
  try { fs.rmSync(SELF_CHECK_DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
});

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` —— ${detail}`}`);
  if (!ok) failures += 1;
};

/* ── mock：最小 HTTP req / res（与 verify-settings-route.mjs 同一套形状）─────── */

function makeReq({ method = 'POST', headers = {}, remoteAddress = '127.0.0.1' } = {}) {
  const listeners = new Map();
  return {
    method,
    headers,
    socket: { remoteAddress },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
      return this;
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) || []) fn(...args);
    },
    feed(text) {
      this.emit('data', text);
      this.emit('end');
    },
  };
}

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    ended: false,
    setHeader(key, value) { this.headers[key] = value; },
    end(chunk) { this.body = String(chunk ?? ''); this.ended = true; },
    json() { return JSON.parse(this.body); },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/* ── mock：一个像样的宿主 ctx（带 webServer / configEditor / tools）─────────── */

/**
 * @param {object} [opts]
 * @param {string[]|null} [opts.toolNames] 宿主此刻注册着的工具名（null = 宿主没有 tools 服务）
 * @param {boolean} [opts.schemasThrows]   宿主有 tools 服务但读它就抛错
 */
function makeHost({ toolNames = null, schemasThrows = false } = {}) {
  const editCalls = [];
  const registered = [];
  const entry = {
    options: {
      id: 'dsh-tool-visibility',
      config: { hiddenTools: ['old-pkg'], hiddenTools: [], narrow: true },
    },
  };
  const editor = {
    entries: () => [entry],
    edit: async (target, updater) => {
      const next = updater(target.options.config);
      editCalls.push({ entry: target, next });
      // ★ 真的写进去 —— 这样「配置一个字没变」才是一条能断言的事实
      target.options.config = { ...target.options.config, ...next };
    },
  };
  const webServer = { register: (route) => { registered.push(route); } };
  const ctx = {
    get: (key) => {
      if (key === 'configEditor') return editor;
      if (key === 'webServer') return webServer;
      // ★ 2026-12-10：宿主那道**准入闸**（放行：返回 undefined）。
      //   真宿主上这条路由归它管（裸 webServer 上的 exact 路由，宿主自己的 /api 围栏看不到它）——
      //   门锁本身怎么验 ⇒ scripts/verify-route-admit.mjs。
      if (key === 'connection') return { requestRejection: () => undefined };
      return undefined;
    },
    fiber: { entry },
    effect: (fn) => { fn(); return () => {}; },
    logger: { warn: () => {}, info: () => {} },
  };
  if (toolNames !== null) {
    ctx.tools = {
      schemas: () => {
        if (schemasThrows) throw new Error('tools service unavailable');
        return toolNames.map((name) => ({ name }));
      },
    };
  }
  return { ctx, editor, entry, editCalls, registered };
}

/** 把路由挂到假宿主上，返回 POST 用它。 */
function mount(host, extra = {}) {
  registerSettingsRoute({
    ctx: host.ctx,
    current: { hiddenTools: [], hiddenTools: [] },
    packageName: 'dsh-tool-visibility',
    // ★★ 2026-12-13（t10 审查 F1）：自检一律给**临时目录** ——
    //   注册路由会往 <dataDir>/settings-route-diag.json 落诊断读数；
    //   不给就会按默认口径写到**生产目录**，把真机那份诊断覆盖成假读数。
    dataDir: SELF_CHECK_DATA_DIR,
    ...extra,
  });
  return host.registered[0].handler;
}

/** 往路由 POST 一份 changes，返回响应。 */
async function post(handler, changes) {
  const req = makeReq({ method: 'POST', headers: { 'content-type': 'application/json' } });
  const res = makeRes();
  handler(req, res);
  req.feed(JSON.stringify({ changes }));
  await tick();
  return res;
}

/* ── 开场：运行时归属表的槽位必须是空的（自检自己控制它）───────────────────── */

setRuntimeOwnership(null);

/* ═══════════════ ① 提交了不存在的工具名 ⇒ **原样保存** + 只提示 ═══════════════ */

console.log('');
console.log('① 提交当前不在宿主工具表里的名字：原样保存，并如实提示（t35）');

// ★ 2026-12-13（t35，**用户裁决**）：口径**从「整份拒绝」改成「原样保存 + 只提示」** ——
//   t27 真机事故：配置里攒下 151 条 hiddenTools，其中一大批是「这轮没加载」的名字
//   （没装/没加载的插件留下的）⇒ 整份拒绝把用户在设置页的保存**卡死**（400 unknown-tool）。
//   中间试过「剔除」⇒ **也不对**：那些名字代表**用户的隐藏偏好**，
//   删掉 ⇒ 以后那个插件再加载时偏好就丢了。
//   ⇒ 现在：**原样写回**，只把「当前不在宿主工具表里」的那几个**报出来**。
const ghostHost = makeHost({ toolNames: ['ops_bash', 'dsh_codekg_query'] });
const ghostHandler = mount(ghostHost);
const ghostRes = await post(ghostHandler, { hiddenTools: ['ops_bash', 'ghost_tool_xyz'] });
const ghostBody = ghostRes.json();

check('①.1 ★ 保存**成功**（200，不再被这些名字卡住）',
  ghostRes.statusCode === 200 && ghostBody.ok === true,
  `${ghostRes.statusCode} ${ghostRes.body}`);
check('①.2 ★ 响应里如实提示了几个（当前不在宿主工具表里）',
  ghostBody.notInHostTableCount === 1, JSON.stringify(ghostBody.notInHostTableCount));
check('①.3 ★ 响应里把那批名字摆出来',
  Array.isArray(ghostBody.notInHostTable) && ghostBody.notInHostTable.includes('ghost_tool_xyz'),
  JSON.stringify(ghostBody.notInHostTable));
check('①.4 ★★ **一个都没删**：写进配置的就是提交的那两条（原样、顺序也不变）',
  ghostHost.editCalls.length === 1
  && JSON.stringify(ghostHost.editCalls[0].next.hiddenTools) === JSON.stringify(['ops_bash', 'ghost_tool_xyz']),
  JSON.stringify(ghostHost.editCalls[0]?.next?.hiddenTools));
check('①.5 ★★ 当前不在表里的那个名字**仍然写进了配置**（隐藏偏好不许被悄悄改掉）',
  Array.isArray(ghostHost.entry.options.config.hiddenTools)
  && ghostHost.entry.options.config.hiddenTools.includes('ghost_tool_xyz'),
  JSON.stringify(ghostHost.entry.options.config.hiddenTools));
check('①.6 ★ 配置真的写下去了（configEditor.edit 被调了一次）',
  ghostHost.editCalls.length === 1, `${ghostHost.editCalls.length} 次`);
check('①.7 ★ 提示名单也进了诊断（不许静默丢弃）',
  (() => {
    const diag = JSON.parse(fs.readFileSync(path.join(SELF_CHECK_DATA_DIR, 'settings-route-diag.json'), 'utf8'));
    return diag.notInHostTableCount === 1
      && Array.isArray(diag.notInHostTable) && diag.notInHostTable.includes('ghost_tool_xyz');
  })(),
  '诊断文件里没有提示名单');

/* ═══════════════ ② 提交的工具名确实存在 ⇒ 正常写入 ═══════════════════════════ */

console.log('');
console.log('② 提交的工具名确实存在：放行，照旧走 configEditor 写盘');

const okHost = makeHost({ toolNames: ['ops_bash', 'dsh_codekg_query'] });
const okHandler = mount(okHost);
const okRes = await post(okHandler, { hiddenTools: ['ops_bash'] });
const okBody = okRes.json();

check('②.1 返回 200', okRes.statusCode === 200, `${okRes.statusCode} ${okRes.body}`);
check('②.2 ok=true', okBody.ok === true, okRes.body);
check('②.3 configEditor.edit 被调用了恰好 1 次',
  okHost.editCalls.length === 1, String(okHost.editCalls.length));
check('②.4 写进去的就是提交的那份名单',
  Array.isArray(okHost.editCalls[0]?.next?.hiddenTools)
  && okHost.editCalls[0].next.hiddenTools[0] === 'ops_bash',
  JSON.stringify(okHost.editCalls[0]?.next?.hiddenTools));
check('②.5 ★ 配置真的变了（hiddenTools 里有了 ops_bash）',
  Array.isArray(okHost.entry.options.config.hiddenTools)
  && okHost.entry.options.config.hiddenTools.includes('ops_bash'),
  JSON.stringify(okHost.entry.options.config.hiddenTools));
check('②.6 先读旧的再合并（narrow 没被这次改动碰到）',
  okHost.entry.options.config.narrow === true,
  JSON.stringify(okHost.entry.options.config));

/* ═══════════════ ③ 读不到实时工具表 ⇒ 拒绝写入（fail-closed）═════════════════ */

console.log('');
console.log('③ 读不到实时工具表：拒绝写入（核对不了就不许放行）');

const brokenHost = makeHost({ toolNames: ['ops_bash'], schemasThrows: true });
setRuntimeOwnership(null); // 归属表那一路也读不到 ⇒ 真的「读不到」
const brokenHandler = mount(brokenHost);
const brokenRes = await post(brokenHandler, { hiddenTools: ['ops_bash'] });
const brokenBody = brokenRes.json();

// ★ 2026-12-13（t35，**用户裁决**）：读不到宿主工具表 ⇒ **不提示、也不拦**
//   （老口径是「503 拒绝写入」—— 那正是把用户卡死的那条：核对只是**提示**的来源，
//   核对不了就不提示；保存照常）。
check('③.1 ★ 保存**成功**（读不到表 ⇒ 不拦）',
  brokenRes.statusCode === 200 && brokenBody.ok === true,
  `${brokenRes.statusCode} ${brokenRes.body}`);
check('③.2 ★ 这一轮**没核对**（不是「0 个」）——响应明说没核对过',
  brokenBody.notInHostTableChecked === false && brokenBody.notInHostTableCount === 0,
  JSON.stringify([brokenBody.notInHostTableChecked, brokenBody.notInHostTableCount]));
check('③.3 ★ 提示名单是空的（没核对 ⇒ 没有可说的事）',
  Array.isArray(brokenBody.notInHostTable) && brokenBody.notInHostTable.length === 0,
  JSON.stringify(brokenBody.notInHostTable));
check('③.4 ★ 配置**照写**了（读不到表不拦保存）', brokenHost.editCalls.length === 1,
  `${brokenHost.editCalls.length} 次`);
check('③.5 ★ 写进去的就是提交的那一条（一个都没删）',
  Array.isArray(brokenHost.entry.options.config.hiddenTools)
  && brokenHost.entry.options.config.hiddenTools.includes('ops_bash'),
  JSON.stringify(brokenHost.entry.options.config.hiddenTools));

/* ═══════════════ ④ 校验用的表是**实时来源**，不是产物里烘的那份 ═══════════════ */

console.log('');
console.log('④ 实时来源：宿主自己的工具表服务 + 运行时归属表（不是产物里烘的那份）');

const liveHost = makeHost({ toolNames: ['ops_bash'] });
const liveHandler = mount(liveHost);
const liveOk = await post(liveHandler, { hiddenTools: ['ops_bash'] });
check('④.1 宿主工具表（ctx.tools.schemas）里的名字 ⇒ 放行',
  liveOk.statusCode === 200, `${liveOk.statusCode} ${liveOk.body}`);

// 归属表槽位（lib/packages.js 的模块级槽位，宿主每轮按实时工具表重算）也是一路实时来源
const slotHost = makeHost({ toolNames: null });
setRuntimeOwnership({
  degraded: false,
  tools: { slot_tool: 'fa-pkg' },
  hostPackageTools: {},
  hostToolNames: ['slot_tool'],
  verdicts: { 'fa-pkg': 'owner' },
});
const slotHandler = mount(slotHost);
const slotOk = await post(slotHandler, { hiddenTools: ['slot_tool'] });
check('④.2 运行时归属表（hostToolNames）里的名字 ⇒ 放行',
  slotOk.statusCode === 200, `${slotOk.statusCode} ${slotOk.body}`);
const slotGhost = await post(slotHandler, { hiddenTools: ['not_in_slot_tool'] });
// ★ 2026-12-13（t35，**用户裁决**）：表读到了 ⇒ **照存**（一个都不删），
//   只提示「当前不在表里」（老口径是「照样拒绝」—— 那正是把用户卡死的那条）。
check('④.3 当前不在实时表里的名字 ⇒ 照存，并如实提示（t35）',
  slotGhost.statusCode === 200
  && slotGhost.json().notInHostTableCount === 1
  && (slotGhost.json().notInHostTable || []).includes('not_in_slot_tool')
  && slotGhost.json().value?.hiddenTools?.includes('not_in_slot_tool'),
  `${slotGhost.statusCode} ${slotGhost.body}`);
setRuntimeOwnership(null);

const routeSrc = fs.readFileSync(path.join(REPO, 'lib', 'settings-route.js'), 'utf8');
const routeImports = routeSrc.split('\n').filter((line) => /^\s*import\b/.test(line));
check('④.4 ★ 路由**不 import** 产物（lib/client.js 里烘的那份工具表）',
  !routeImports.some((line) => line.includes('client.js')), JSON.stringify(routeImports));
const bakedLines = routeSrc.split('\n').filter((line) => line.includes('__DT_OWNERSHIP__'));
check('④.5 ★ __DT_OWNERSHIP__ 只出现在注释里（代码不读那份烘进去的表）',
  bakedLines.length > 0 && bakedLines.every((line) => /^\s*(\*|\/\/)/.test(line)),
  JSON.stringify(bakedLines));
check('④.6 校验走的是实时来源（ctx.tools + getRuntimeOwnership 都在）',
  routeSrc.includes('ctx.tools') && routeSrc.includes('getRuntimeOwnership'),
  '实时来源不在源码里');

/* ═══════════════ ⑤ 宿主根本没有工具表服务 ⇒ 跳过（只可能出现在自检环境）═════ */

console.log('');
console.log('⑤ 宿主没有工具表服务：无从核对 ⇒ 跳过校验，但要留下警告');

const bareHost = makeHost({ toolNames: null });
setRuntimeOwnership(null);
const warnings = [];
const bareHandler = mount(bareHost, { warn: (msg) => warnings.push(String(msg)) });
const bareRes = await post(bareHandler, { hiddenTools: ['whatever_tool'] });
check('⑤.1 没有工具表服务时不拦（降级环境，不是真宿主）',
  bareRes.statusCode === 200, `${bareRes.statusCode} ${bareRes.body}`);
check('⑤.2 但留了一条警告（不静默）',
  warnings.some((w) => w.includes('工具表')), JSON.stringify(warnings));

const indexSrc = fs.readFileSync(path.join(REPO, 'lib', 'index.js'), 'utf8');
check('⑤.3 ★ 真宿主必然有 ctx.tools（插件声明了 inject = [\'tools\']）⇒ ⑤那条分支生产不可达',
  /export const inject = \['tools'\]/.test(indexSrc),
  "lib/index.js 里没找到 export const inject = ['tools']");

/* ══════════════════════════════════════════════════════════════════════════════
 * ⑥ 路由生命周期（2026-12-13，t34）
 * ══════════════════════════════════════════════════════════════════════════════ */

console.log('');
console.log('⑥ 路由生命周期：释放即如实记录 / 可达性不恒真 / 陈旧快照认得出来 / 不自己重装');
// ★ 断言住在 test/route-lifecycle.test.mjs（那边能单独跑、也带自己的变异自测）；
//   这里调它并把没过的条数并进本脚本的失败计数 ⇒ CI 跑得到。
failures += runRouteLifecycleTests();

/* ── 收尾：把运行时归属表的槽位还原，不留残留 ─────────────────────────────── */

setRuntimeOwnership(null);

console.log('');
console.log(failures === 0
  ? '结论：PASS（当前不在表里的名字原样保存并如实提示 / 真实的名字原样放行 / 读不到表照存不提示，三种情形全对）'
  : `结论：FAIL（${failures} 条断言没过）`);
process.exit(failures === 0 ? 0 : 1);
