#!/usr/bin/env node
/**
 * 自检：设置页的「插件包列表」改用宿主实时清单（pluginInventory.list()），并能安全降级。
 *
 * 这条验证证明什么：
 *   1) 包列表的来源**可以是宿主实时清单**（ctx.remote.pluginInventory.list()），
 *      而不是写死的常量清单；
 *   2) 宿主清单里没登记过的包，**如实显示包名本身**（不编中文名）；
 *   3) ★ 拿不到清单时（remote 没注入 / 调用抛错 / 宿主回 ok:false / 形状不认识）
 *      **不抛错**，页面退回 PACKAGE_INFO 那批兜底 —— **绝不白屏**。
 *
 * ★ 兜底条数**从 PACKAGE_INFO 现算**，不写死（2026-12-01，task-55）：
 *   以前这里写死「6 条」—— 那 6 是当时表里恰好只有 6 个包。
 *   表会随着「给新装的包补中文名」不断变长，写死的数字每补一次名就过期一次
 *   （自检会误报「兜底行数不对」）。判据的**意思一个字没变**：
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
check(known?.title === '系统运维',
  '已登记包仍显示中文名（PACKAGE_INFO 降级成补充表）',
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

async function renderSettingsPage(remote) {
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
  registerSettingsSection(ctx, { React: R, snapshot: usage });
  if (!Component) return { initial: null, after: null };
  Component({ config: null, ctx });
  for (const fn of effects) fn();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const initial = inits[inits.length - 1];   // 最后一个 useState 就是 rows
  const after = sets.length ? sets[sets.length - 1] : initial;
  return { initial, after };
}

const degraded = await renderSettingsPage(undefined);
check(degraded.initial?.packages?.length === FALLBACK_COUNT,
  `端到端：remote 缺失 → 页面先渲染 ${FALLBACK_COUNT} 条兜底（不白屏）`,
  `实际 = ${degraded.initial?.packages?.length}`);
check(degraded.after === degraded.initial,
  '端到端：remote 缺失 → 不会被换成空列表',
  '兜底行被覆盖了');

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
