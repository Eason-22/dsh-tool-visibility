#!/usr/bin/env node
/**
 * 自检：设置页的「插件包列表」改用宿主实时清单（pluginInventory.list()），并能安全降级。
 *
 * 这条验证证明什么：
 *   1) 包列表的来源**可以是宿主实时清单**（ctx.remote.pluginInventory.list()），
 *      而不是写死的常量清单；
 *   2) 宿主清单里没登记过的包，**如实显示完整包名**（插件名一律显示完整包名，
 *      与插件市场列表一致；手写中文名表已删，不再有「给包补中文名」这回事）；
 *   3) ★ 拿不到清单时（remote 没注入 / 调用抛错 / 宿主回 ok:false / 形状不认识）
 *      **不抛错**，页面退回分类标签那条兜底 —— **绝不白屏**。
 *
 * ★ 兜底条数**从 PACKAGE_INFO 现算**，不写死（2026-12-01，task-55）：
 *   以前这里写死「6 条」—— 那 6 是当时表里恰好只有 6 个包。
 *   ★ 2026-12-09（t1）：那张 53 条的**手写中文名表已删**，PACKAGE_INFO 现在只剩
 *     **分类标签**（`dsh-host` = 宿主内置，文案走 locale 词条）⇒ 兜底行就是
 *     「分类标签」那一条，同样**现算**、不写死条数。判据的**意思一个字没变**：
 *   兜底行 = 表里的条数，一个不少；表长几条，兜底就几条。
 *
 * 失败意味着什么：
 *   设置页要么又退回了写死清单（用户看不到没勾选的包），
 *   要么在宿主连不上时整页崩掉（白屏）。
 *
 * 退出码：0 通过；1 断言失败。
 */

import {
  fetchInventoryPackages,
  loadLiveRows,
  buildRows,
  registerSettingsSection,
} from '../lib/settings-page.js';
import { PACKAGE_INFO } from '../lib/packages.js';
import fs from 'node:fs';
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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-inventory.mjs' });


/** 兜底包行的条数 = PACKAGE_INFO 的条数（现算，不写死）。 */
const FALLBACK_COUNT = Object.keys(PACKAGE_INFO).length;

const usage = { merged: { ops_bash: 10, codekg_build: 5, ask_user_question: 3 } };

let passed = 0;
const failed = [];

function check(cond, label, detail) {
  if (cond) {
    passed += 1;
    console.log(`[过] ${label}`);
  } else {
    failed.push(label);
    console.log(`[不过] ${label}${detail ? ` —— ${detail}` : ''}`);
  }
}

/* ── ① 宿主清单是权威来源：能取到包名 ─────────────────────────────── */
const goodRemote = {
  remote: {
    pluginInventory: {
      list: async () => ({
        ok: true,
        value: {
          entries: [
            { moduleName: 'dsh-ops' },
            { moduleName: 'dsh-tool-goal' },
            { moduleName: 'dsh-not-in-table' },
            { moduleName: 'dsh-tool-visibility' },
          ],
        },
      }),
    },
  },
};

const ids = await fetchInventoryPackages(goodRemote);
check(Array.isArray(ids) && ids.length === 4,
  '宿主清单能取到包名数组',
  `实际 = ${JSON.stringify(ids)}`);
check(ids?.includes('dsh-not-in-table'),
  '清单里的包名原样带出（不靠前缀猜）',
  `实际 = ${JSON.stringify(ids)}`);

/* ── ② 宿主直接给数组的形状也认（向前兼容）───────────────────────── */
const arrayRemote = {
  remote: { pluginInventory: { list: async () => ({ ok: true, value: [{ moduleName: 'a' }, { moduleName: 'b' }] }) } },
};
const arrayIds = await fetchInventoryPackages(arrayRemote);
check(Array.isArray(arrayIds) && arrayIds.length === 2,
  '宿主直接给数组时也认（两种形状都兼容）',
  `实际 = ${JSON.stringify(arrayIds)}`);

/* ── ③ 未登记的包：如实显示包名本身 ─────────────────────────────── */
const liveRows = buildRows(usage, ids);
const unknown = liveRows.packages.find((r) => r.id === 'dsh-not-in-table');
check(liveRows.packages.length === 4,
  '实时清单有几个包，页面就有几个包行',
  `实际 = ${liveRows.packages.length}`);
check(unknown?.title === 'dsh-not-in-table',
  '未登记包显示包名本身（不编中文名）',
  `实际 title = ${JSON.stringify(unknown?.title)}`);
const known = liveRows.packages.find((r) => r.id === 'dsh-ops');
check(known?.title === 'dsh-ops',
  '已登记包显示**完整包名**（2026-12-09 t1：手写中文名表已删，与插件市场列表一致）',
  `实际 title = ${JSON.stringify(known?.title)}`);

/* ── ④ ★ 降级：拿不到清单时不抛错、退回 PACKAGE_INFO 那批兜底 ───────────── */
const fallbackRows = buildRows(usage);
check(fallbackRows.packages.length === FALLBACK_COUNT,
  `兜底是 PACKAGE_INFO 那 ${FALLBACK_COUNT} 条（remote 拿不到时的下限）`,
  `实际 = ${fallbackRows.packages.length}`);

const brokenRemotes = [
  ['ctx 整个是 undefined', undefined],
  ['ctx.remote 没有 pluginInventory', { remote: {} }],
  ['list 抛错', { remote: { pluginInventory: { list: async () => { throw new Error('宿主连不上'); } } } }],
  ['宿主回 ok:false', { remote: { pluginInventory: { list: async () => ({ ok: false, error: 'x' }) } } }],
  ['宿主回不认识的结果', { remote: { pluginInventory: { list: async () => ({ ok: true, value: 42 }) } } }],
  ['清单是空数组', { remote: { pluginInventory: { list: async () => ({ ok: true, value: { entries: [] } }) } } }],
];

for (const [label, ctx] of brokenRemotes) {
  let result;
  let threw = null;
  try {
    result = await fetchInventoryPackages(ctx);
  } catch (error) {
    threw = error;
  }
  check(threw === null && result === null,
    `降级：${label} → 不抛错、返回 null`,
    threw ? `抛错了：${threw.message}` : `实际 = ${JSON.stringify(result)}`);
}

const liveNull = await loadLiveRows(undefined, usage);
check(liveNull === null,
  '降级：loadLiveRows(无 remote) 返回 null（调用方据此保留兜底行）',
  `实际 = ${JSON.stringify(liveNull)}`);

/* ── ⑤ 端到端：真的渲染设置页组件，两条路都验 ────────────────────── */

/**
 * 扫源码，把组件里 **useState 的声明顺序与名字** 抓出来。
 *
 * ★ 为什么要扫源码：组件里每个状态都是 `const [名字, set名字] = React.useState(…)`，
 *   而假 React 只知道「第几个 useState 被调用了」⇒ 以前只能靠「最后一个就是 rows」这种
 *   **顺序假设**（加个新状态就得往前塞，否则自检红 —— 纯技术债）。
 *   ⇒ 现在按**名字**找：扫出声明顺序 ⇒ 第 i 个 useState 对应第 i 个名字 ⇒ 按名字取。
 *
 * @param {string} source lib/settings-page.js 的源码
 * @returns {string[]} 状态名（声明顺序）
 */
function scanStateNames(source) {
  const names = [];
  const re = /const\s*\[\s*(\w+)\s*,\s*set\w+\s*\]\s*=\s*React\.useState\s*\(/g;
  let m = re.exec(source);
  while (m) {
    names.push(m[1]);
    m = re.exec(source);
  }
  return names;
}

const SETTINGS_PAGE_SOURCE = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'settings-page.js'),
  'utf8',
);
const STATE_NAMES = scanStateNames(SETTINGS_PAGE_SOURCE);

function makeFakeReact() {
  const inits = [];
  const effects = [];
  const sets = [];
  return {
    R: {
      createElement: (type, props, ...kids) => ({ type, props, kids }),
      useState: (v) => {
        const value = typeof v === 'function' ? v() : v;
        inits.push(value);
        return [value, (next) => sets.push(next)];
      },
      useEffect: (fn) => { effects.push(fn); },
      useMemo: (fn) => fn(),
      useRef: (v) => ({ current: v }),
      useCallback: (fn) => fn,
    },
    inits,
    effects,
    sets,
  };
}

/**
 * 真渲染一次设置页组件，按**名字**取 rows。
 *
 * ★ 参数化是为了让「反向验证」能走**同一条代码路径**：
 *   主断言用真的 registerSettingsSection + 真的源码扫描结果；
 *   ⑥-c 用副本里挪过顺序的组件 + 副本的扫描结果 ⇒ 两条路走的是同一段取状态的代码。
 *
 * @param {Function} registerFn registerSettingsSection 的实现
 * @param {string[]} stateNames 组件里 useState 的声明顺序（名字）
 * @param {object|undefined} remote 宿主实时清单（undefined = 缺失 ⇒ 走兜底）
 * @returns {Promise<{initial:any, after:any, rowsIndex:number, stateCount:number}>}
 */
async function renderWith(registerFn, stateNames, remote) {
  const { R, inits, effects, sets } = makeFakeReact();
  let Component = null;
  const ctx = {
    remote,
    slots: {
      inject: (_name, fn) => fn(),
      register: (_def, Comp) => { Component = Comp; return () => {}; },
    },
    effect: (fn) => { fn(); },
    locale: { register: () => {} },
    configForms: { get: () => undefined },
    get: () => undefined,
  };
  registerFn(ctx, { React: R, snapshot: usage });
  if (!Component) return { initial: null, after: null, rowsIndex: -1, stateCount: 0 };
  Component({ config: null, ctx });
  for (const fn of effects) fn();
  await new Promise((resolve) => setTimeout(resolve, 30));
  // ★ **按名字**取 rows（不再依赖「最后一个 useState 是什么」这种顺序假设）。
  const rowsIndex = stateNames.indexOf('rows');
  const initial = rowsIndex >= 0 ? inits[rowsIndex] : null;
  const after = sets.length ? sets[sets.length - 1] : initial;
  return { initial, after, rowsIndex, stateCount: inits.length };
}

async function renderSettingsPage(remote) {
  return renderWith(registerSettingsSection, STATE_NAMES, remote);
}

const degraded = await renderSettingsPage(undefined);
check(degraded.initial?.packages?.length === FALLBACK_COUNT,
  `端到端：remote 缺失 → 页面先渲染 ${FALLBACK_COUNT} 条兜底（不白屏）`,
  `实际 = ${degraded.initial?.packages?.length}`);
check(degraded.after === degraded.initial,
  '端到端：remote 缺失 → 不会被换成空列表',
  '兜底行被覆盖了');

/* ── ⑥ 「按名字找 rows」这条判定本身也得被钉住 ─────────────────── */

/*
 * ★ 2026-12-08（t42）：以前这里靠「组件里**最后一个** useState 一定是 rows」这种
 *   **顺序假设** —— 加一个新状态就得把它塞到 rows 前面，否则这里会红（纯技术债）。
 *   ⇒ 现在改成**按名字**找（扫源码拿声明顺序 ⇒ 按名字取）。
 *   下面三条把「按名字」这件事本身钉住：找得到、条数对得上、**顺序无关**。
 */
check(degraded.rowsIndex >= 0,
  '⑥-a 按名字能找到 rows 那个 useState（不再依赖声明顺序）',
  `扫到 rows（位置 ${STATE_NAMES.indexOf('rows')}）`,
  degraded.rowsIndex >= 0 ? `位置 ${degraded.rowsIndex}` : '扫不到（STATE_NAMES 里没有 rows）');
check(degraded.stateCount === STATE_NAMES.length,
  '⑥-b 组件实际跑的 useState 条数 == 源码里扫出来的条数（两边不许错位）',
  `${STATE_NAMES.length} 条`,
  `实际跑了 ${degraded.stateCount} 条｜扫到 ${STATE_NAMES.length} 条`);
// ★ 关于「不许悄悄加状态」这条守卫**为什么用「两边对账」而不是「写死一份名单」**：
//   写死名单 = 每加一个状态就得改这个脚本 ⇒ 而设置页组件（lib/settings-page.js）是**多人并行改**的
//   ⇒ 别人加个状态就会把这条自检弄红，他还得去动一个可能不在他写区里的文件 ⇒ 白白增加摩擦。
//   真正会出错的场景是「**扫出来的顺序与实际调用顺序错位**」（例如把某个 useState 放进条件里），
//   ⑥-b 那条对账正好抓这个 ⇒ 检查能力没放松，摩擦也没有。

/*
 * ★ 反向验证：把 rows 的 useState **挪到别的 useState 之前** ⇒ 仍然全绿（顺序无关）。
 *   ★ 在**临时副本**上做（仓库里的实现一个字节都不动）。
 */
let orderIndependent = false;
let orderDetail = '';
{
  const os = await import('node:os');
  const fsp = await import('node:fs/promises');
  const { pathToFileURL } = await import('node:url');
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-inv-order-'));
  try {
    const libDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib');
    await fsp.cp(libDir, path.join(tmpRoot, 'lib'), { recursive: true });
    // ★ 2026-12-09（t2）：settings-page.js 从 ../locale/*.json 读词条 ⇒ 副本要带上 locale/，
    //   否则副本 import 就失败（这条反向验证会变成「跑副本失败」而不是「顺序无关」）。
    await fsp.cp(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'locale'),
      path.join(tmpRoot, 'locale'), { recursive: true });
    const copyPath = path.join(tmpRoot, 'lib', 'settings-page.js');
    const src = await fsp.readFile(copyPath, 'utf8');
    const rowsDecl = '      const [rows, setRows] = React.useState(() => fallbackRows);\n';
    const queryDecl = '      const [query, setQuery] = React.useState(\'\');\n';
    if (!src.includes(rowsDecl) || !src.includes(queryDecl)) {
      orderDetail = '没找到要挪的那两行（实现的形状变了 ⇒ 请同步更新这条反向验证）';
    } else {
      // ★ 把 rows 的声明**挪到 query 之前**（顺序变了，名字没变）。
      const mutated = src.replace(rowsDecl, '').replace(queryDecl, rowsDecl + queryDecl);
      await fsp.writeFile(copyPath, mutated, 'utf8');
      const copyModule = await import(pathToFileURL(copyPath).href);
      const copyNames = scanStateNames(mutated);
      // ★ 用**同一条代码路径**（renderWith）在副本上跑 ⇒ 走的是主断言那段取状态的代码。
      const copied = await renderWith(copyModule.registerSettingsSection, copyNames, undefined);
      orderIndependent = copied.rowsIndex >= 0
        && copied.rowsIndex === 0
        && copied.initial?.packages?.length === FALLBACK_COUNT;
      orderDetail = `rows 挪到了第 ${copied.rowsIndex} 个｜按名字取到的兜底行 = ${copied.initial?.packages?.length}`;
    }
  } catch (error) {
    orderDetail = `跑副本失败：${String(error?.message || error)}`;
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
}
check(orderIndependent,
  '⑥-c **顺序无关**：把 rows 的 useState 挪到别的 useState 之前，按名字照样找得到（反向验证）',
  '挪了顺序仍能找到 rows 的兜底行',
  orderDetail);

const live = await renderSettingsPage(goodRemote.remote);
check(live.after?.packages?.length === 4,
  '端到端：remote 可用 → 换成宿主实时清单（4 个包）',
  `实际 = ${live.after?.packages?.length}`);

/* ── 汇总 ───────────────────────────────────────────────────────── */
console.log('');
console.log(`结论：${failed.length ? '不通过' : '通过'}（过 ${passed} 条 / 不过 ${failed.length} 条）`);
if (failed.length) {
  for (const label of failed) console.log(`  不过：${label}`);
  process.exit(1);
}
process.exit(0);
