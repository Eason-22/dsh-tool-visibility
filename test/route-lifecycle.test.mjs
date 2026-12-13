#!/usr/bin/env node
/**
 * test/route-lifecycle.test.mjs —— 路由注册的「生命周期」自检（2026-12-13，t34）。
 *
 * 这条测试证明什么：
 *   ① **释放即如实记录**：注册它的 effect 被销毁（= 插件被卸载）⇒ 诊断落盘必须写
 *      `registered:false` / `reachable:false` / `reason:'route-released'`。
 *      ★ 为什么必须记：诊断是**文件快照**，插件一走就没人再更新它 ⇒ 它会一直留着
 *        旧实例写的 `registered:true` ⇒ **「诊断绿、实际 404」**。
 *   ② **可达性不是恒真**：释放之前 true、释放之后 false（恒真 ⇒ 必红）。
 *   ③ **陈旧快照认得出来**：上一份落盘诊断属于**已退出的实例**（instanceId 不同）⇒
 *      这一轮必须显式标出来，**不许**把旧快照当现状。
 *   ④ **不自己重装**：释放之后**不**把路由偷偷装回去（官方路径下重新 apply 会重新注册）。
 *
 * ★ 为什么这条测试存在：路由注册是官方文档写明的生命周期资源
 *   （cordis-tutorial/02-lifecycle-and-effects.md：「resources managed outside those APIs
 *   must be wrapped in ctx.effect()」）⇒ 卸载时宿主把路由一并摘掉
 *   （「Cordis then invokes that release during unloading, including hot reload」）。
 *   我们改不了官方生命周期，但**能保证诊断不骗人**。
 *
 * ★ 只用 node 内置模块（node:assert），不引第三方依赖。
 * ★ 变异自测（--mutate）：把上面三条判据逐个改坏 ⇒ 守卫必须当场变红
 *   （注入只在**临时副本**里做，真仓一个字不改）。
 *
 * 退出码：0 = 全部通过；1 = 有断言没过。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  registerSettingsRoute,
  SETTINGS_ROUTE_PATH,
  SETTINGS_ROUTE_DIAG_FILE,
} from '../lib/settings-route.js';

const here = path.dirname(fileURLToPath(import.meta.url));

let failures = 0;
let checks = 0;
const check = (name, ok, detail) => {
  checks += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` —— ${detail}`}`);
  if (!ok) failures += 1;
};

/* ── mock：最小 HTTP req / res（与 scripts/ 下那几套同一形状）────────────── */

function makeReq({ method = 'GET', headers = {}, remoteAddress = '127.0.0.1' } = {}) {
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

/**
 * 一个**像宿主**的假 ctx（2026-12-13，t34）。
 *
 * ★ 照抄宿主的真实形状：
 *   · `ctx.effect(execute, label)` 把 execute 返回的 disposer **收起来**
 *     （cordis 卸载 fiber 时按逆序跑它们 ⇒ 路由被摘掉）；
 *   · `webServer.register(route)` 对重复的 (kind,path) 抛 duplicate
 *     （dsh-host-webserver/src/index.ts:380），成功时返回一份 disposer。
 */
function makeHost({ dataDir }) {
  const effectDisposers = [];
  const registered = [];
  const entry = { options: { id: 'dsh-tool-visibility', config: { hiddenTools: [] } } };
  const editor = { entries: () => [entry], edit: async () => {} };
  const webServer = {
    register: (route) => {
      if (registered.some((r) => r.kind === route.kind && r.path === route.path)) {
        throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
      }
      registered.push(route);
      return () => {
        const index = registered.indexOf(route);
        if (index >= 0) registered.splice(index, 1);
      };
    },
  };
  const ctx = {
    get: (key) => {
      if (key === 'configEditor') return editor;
      if (key === 'webServer') return webServer;
      if (key === 'connection') return { requestRejection: () => undefined };
      return undefined;
    },
    fiber: { entry },
    effect: (execute) => { const disposer = execute(); effectDisposers.push(disposer); return disposer; },
    logger: { warn: () => {}, info: () => {} },
  };
  return {
    ctx,
    webServer,
    effectDisposers,
    registeredCount: () => registered.length,
    /** 模拟「插件被卸载」⇒ cordis 跑 effect 的 disposer ⇒ 宿主把路由摘掉。 */
    dispose: () => { for (const disposer of effectDisposers.splice(0)) disposer(); },
  };
}

/**
 * 这条测试的主体（被 scripts/verify-route-guard.mjs import 时也走这里）。
 * @returns {number} 没过的断言条数
 */
export function runRouteLifecycleTests() {
  failures = 0;
  checks = 0;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-route-lifecycle-'));
  const diagFile = path.join(dataDir, SETTINGS_ROUTE_DIAG_FILE);
  // ★ 落盘次数是**数出来的**（内容变了几次），不许写死。
  let diagChanges = 0;
  let lastDiag = null;
  const readDiag = () => {
    const raw = fs.readFileSync(diagFile, 'utf8');
    if (raw !== lastDiag) { diagChanges += 1; lastDiag = raw; }
    return JSON.parse(raw);
  };

  try {
    console.log('');
    console.log('── 路由生命周期：释放即如实记录 / 可达性不恒真 / 陈旧快照认得出来 ──');

    /* ── ① 注册成功：注册由 effect 拥有，诊断带着实例标识 ─────────────────── */

    const host = makeHost({ dataDir });
    const route = registerSettingsRoute({
      ctx: host.ctx,
      current: { hiddenTools: [] },
      packageName: 'dsh-tool-visibility',
      dataDir,
    });
    const afterRegister = readDiag();
    check('①.1 注册成功（registered=true）', route.registered === true, String(route.reason));
    check('①.2 ★ 注册由 ctx.effect 拥有（effect 收着那份 disposer）',
      host.effectDisposers.length === 1, `${host.effectDisposers.length} 个`);
    check('①.3 路由真的在宿主那张表里', host.registeredCount() === 1, String(host.registeredCount()));
    check('①.4 ★ 诊断落盘里写着这一轮的实例标识',
      typeof afterRegister.instanceId === 'string' && afterRegister.instanceId.length > 0,
      JSON.stringify(afterRegister.instanceId));
    check('①.5 实例标识是 pid + 启动时刻 + 序号',
      /^[^@]+@.+\.\d+Z#\d+$/.test(afterRegister.instanceId), afterRegister.instanceId);
    check('①.6 释放之前 reachable=true', route.reachable === true, String(route.reachable));

    /* ── ② effect 被销毁（= 插件卸载）⇒ 如实记录「路由没了」 ─────────────── */

    host.dispose();
    const afterRelease = readDiag();
    check('②.1 路由真的被摘掉了（宿主那张表里没了）', host.registeredCount() === 0,
      String(host.registeredCount()));
    check('②.2 ★ 释放那一刻诊断如实写 registered=false',
      afterRelease.registered === false, JSON.stringify(afterRelease.registered));
    check('②.3 ★ 释放那一刻诊断如实写 reachable=false',
      afterRelease.reachable === false, JSON.stringify(afterRelease.reachable));
    check('②.4 ★ 释放那一刻诊断写清了原因',
      afterRelease.reason === 'route-released', JSON.stringify(afterRelease.reason));
    check('②.5 ★ 释放那一刻诊断标了 kind=route-released',
      afterRelease.kind === 'route-released', JSON.stringify(afterRelease.kind));
    check('②.6 ★ 释放那一刻诊断带着同一个实例标识（认得出是同一轮写的）',
      afterRelease.instanceId === afterRegister.instanceId,
      `${afterRelease.instanceId} ≠ ${afterRegister.instanceId}`);
    check('②.7 实时 getter 也说「不可达」',
      route.registered === false && route.reachable === false,
      `${route.registered}/${route.reachable}`);
    check('②.8 实时 getter 说清了原因', route.reason === 'route-released', String(route.reason));

    /* ── ③ 释放之后**不自己重装**（官方路径下重新 apply 会重新注册）──────── */

    check('③.1 ★ 释放之后没有把路由偷偷装回去（插件不自己重装）',
      host.registeredCount() === 0, `宿主那张表里还有 ${host.registeredCount()} 条`);

    /* ── ④ 上一份落盘诊断属于**已退出的实例** ⇒ 这一轮必须标出来 ─────────── */

    const staleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-route-stale-'));
    const staleFile = path.join(staleDir, SETTINGS_ROUTE_DIAG_FILE);
    const departedId = '999999@2026-01-01T00:00:00.000Z#1';
    fs.writeFileSync(staleFile, JSON.stringify({
      at: '2026-01-01T00:00:00.000Z',
      kind: 'registered',
      instanceId: departedId,
      registered: true,
      reachable: true,
      reason: null,
    }, null, 2), 'utf8');
    const staleHost = makeHost({ dataDir: staleDir });
    const staleRoute = registerSettingsRoute({
      ctx: staleHost.ctx,
      current: { hiddenTools: [] },
      packageName: 'dsh-tool-visibility',
      dataDir: staleDir,
    });
    check('④.1 ★ 认出「上一份快照来自已退出的实例」',
      staleRoute.snapshotStale === true, String(staleRoute.snapshotStale));
    check('④.2 ★ 那个已退出的实例标识被如实记下',
      staleRoute.snapshotFrom === departedId, String(staleRoute.snapshotFrom));

    const req = makeReq({ method: 'GET' });
    const res = makeRes();
    staleRoute.handler(req, res);
    const body = res.json();
    check('④.3 ★ 响应里带着「陈旧快照」的标记（页面据此显示，不许显示绿）',
      body.snapshotStale === true, JSON.stringify(body.snapshotStale));
    check('④.4 ★ 响应里带着这一轮自己的实例标识（与那个退出的不是同一个）',
      typeof body.instanceId === 'string' && body.instanceId !== departedId, String(body.instanceId));
    // ★ 「上一份快照是谁写的」只落在**诊断文件**里，不进响应
    //   （它的类型会随「有没有陈旧快照」变 ⇒ 进了响应，页面侧两代宿主线就得改）。
    const staleDiag = JSON.parse(fs.readFileSync(path.join(staleDir, SETTINGS_ROUTE_DIAG_FILE), 'utf8'));
    check('④.5 ★ 诊断文件里点明「上一份快照是谁写的」',
      staleDiag.snapshotFrom === departedId, JSON.stringify(staleDiag.snapshotFrom));
    check('④.6 诊断文件里这一轮的实例标识与那个退出的不是同一个',
      staleDiag.instanceId !== departedId, String(staleDiag.instanceId));

    /* ── 读数（真实条数，不写死）────────────────────────────────────────── */

    console.log('');
    console.log(`  读数｜断言 ${checks} 条  落盘内容变化 ${diagChanges} 次  陈旧实例=${departedId}`);
  } finally {
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  return failures;
}

/**
 * 变异自测：把「释放即如实记录 / 可达性 / 陈旧快照」三处改坏，守卫必须当场红。
 *
 * ★ 注入只在**临时副本**里做（lib/ + test/ 复制一份），真仓一个字不改。
 */
async function runLifecycleMutations() {
  const cp = await import('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-route-lifecycle-mutate-'));
  const copyDir = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const src = path.join(from, entry.name);
      const dst = path.join(to, entry.name);
      if (entry.isDirectory()) copyDir(src, dst);
      else if (entry.isFile()) fs.copyFileSync(src, dst);
    }
  };
  const results = [];
  try {
    copyDir(path.join(here, '..', 'lib'), path.join(tmp, 'lib'));
    copyDir(path.join(here, '..', 'test'), path.join(tmp, 'test'));
    fs.copyFileSync(path.join(here, '..', 'package.json'), path.join(tmp, 'package.json'));
    const routeFile = path.join(tmp, 'lib', 'settings-route.js');
    const pristine = fs.readFileSync(routeFile, 'utf8');
    const runCopy = () => cp.spawnSync(process.execPath, [path.join(tmp, 'test', 'route-lifecycle.test.mjs')], {
      cwd: tmp, encoding: 'utf8', timeout: 120000, windowsHide: true,
    });

    // ① 去掉「释放时如实记录」
    {
      const mutated = pristine.replace(
        'finally { markRouteReleased(); }',
        'finally { /* 变异：去掉「释放时如实记录」 */ }',
      );
      results.push({
        name: '① 去掉「释放时如实记录」',
        applied: mutated !== pristine,
        run: () => { fs.writeFileSync(routeFile, mutated, 'utf8'); return runCopy(); },
      });
    }
    // ② reachable 恒真
    {
      const mutated = pristine.replace(
        'get reachable() { return state.registered === true && !released; }',
        'get reachable() { return true; }',
      );
      results.push({
        name: '② reachable 恒真',
        applied: mutated !== pristine,
        run: () => { fs.writeFileSync(routeFile, mutated, 'utf8'); return runCopy(); },
      });
    }
    // ③ 认不出「已退出的实例」
    {
      const mutated = pristine.replace(
        'if (from && from !== instanceId) {',
        'if (false) {',
      );
      results.push({
        name: '③ 认不出「已退出的实例」（陈旧快照当现状）',
        applied: mutated !== pristine,
        run: () => { fs.writeFileSync(routeFile, mutated, 'utf8'); return runCopy(); },
      });
    }

    let bad = 0;
    console.log('');
    console.log('== 变异自测：把「路由生命周期」改坏，看守卫会不会当场变红 ==');
    for (const item of results) {
      if (!item.applied) {
        console.log(`  [不过] ${item.name} —— 变异点没找到（实现变了？先修变异脚本）`);
        bad += 1;
        continue;
      }
      const r = item.run();
      const output = (r.stdout || '') + (r.stderr || '');
      const red = r.status !== 0 && /FAIL/.test(output);
      console.log(`  [${red ? '过' : '不过'}] ${item.name} —— 守卫退出码 ${r.status}`);
      if (!red) bad += 1;
    }
    fs.writeFileSync(routeFile, pristine, 'utf8');
    console.log('');
    if (bad === 0) {
      console.log(`变异自测：${results.length} 处改坏全部被抓住（每一处都当场变红）。`);
      process.exitCode = 0;
    } else {
      console.log(`变异自测：${bad}/${results.length} 处改坏没被抓住 —— 守卫漏了。`);
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 独立运行时才自己跑（被 scripts/verify-route-guard.mjs import 时不跑）。
const standalone = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (standalone) {
  if (process.argv.includes('--mutate')) {
    await runLifecycleMutations();
  } else {
    const failed = runRouteLifecycleTests();
    console.log('');
    console.log(failed === 0
      ? '结论：PASS（释放即如实记录 / 可达性不恒真 / 陈旧快照认得出来 / 不自己重装，全对）'
      : `结论：FAIL（${failed} 条断言没过）`);
    process.exit(failed === 0 ? 0 : 1);
  }
}
