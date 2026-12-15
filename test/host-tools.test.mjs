#!/usr/bin/env node
/**
 * test/host-tools.test.mjs —— 宿主工具视图适配层（lib/host-tools.js）的自检。
 *
 * 这条测试证明什么：
 *   ① **两条线口径一致**：同一份逻辑工具表，老宿主线（tools.view）与新宿主线
 *      （getAll / get）算出来的「已知全集 known」与「可收名单 restrictable」
 *      **完全相同** ⇒ 同一个 deny 候选集（known − 常驻）。
 *      ★ 这是本层存在的全部理由：宿主换接口，**不能**顺带换掉「收哪些工具」的口径。
 *   ② **只走该走的那条接口**：
 *      · 新宿主线上**不碰** view / schemas / executable（新宿主已经删了这几个）；
 *      · 老宿主线上**不碰** getAll（老宿主没有它，新接口语义也不同，混用会算错）。
 *   ③ **fail-open**：view / getAll / get 抛错时，函数**返回** { line, error }，**不往外抛**
 *      （抛出去 = 会话当场崩掉；拿不到视图就当「不知道」，一个工具都不收）。
 *
 * ★ 用假数据（硬要求）：真机工具表每次升级都在变 ⇒ 读真机数据的自检必然不稳定。
 * ★ 只用 node 内置模块（node:assert），不引第三方依赖。
 *
 * 退出码：0 = 全部通过；1 = 有断言没过。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readHostToolView, detectHostLine, isRegistryLine, RESERVED_TOOL_NAMES } from '../lib/host-tools.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/* ── 断言小工具：失败时必须点名是哪一条没过 ─────────────────────────── */

const failures = [];
let total = 0;

function check(label, ok, detail = '') {
  total += 1;
  if (ok) {
    console.log(`  [过] ${label}`);
    return true;
  }
  const text = detail ? `${label} —— ${detail}` : label;
  failures.push(text);
  console.log(`  [不过] ${text}`);
  return false;
}

function finish(title) {
  console.log('');
  if (failures.length === 0) {
    console.log(`${title}：${total} 条断言全部通过。`);
    process.exit(0);
  }
  console.log(`${title}：${failures.length}/${total} 条断言没过：`);
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}

/* ── 同一份逻辑工具表（两条线共用） ──────────────────────────────────── */

const LOGICAL_TOOLS = ['alpha', 'beta', 'gamma', 'run_code'];
/** 「常驻」的那几个（两条线**同一个口径**）：宿主保留名 run_code + 本插件的两个元工具。 */
const RESIDENT = new Set(['run_code', 'tool_visibility_list', 'tool_visibility_invoke']);
/** deny 候选集 = 已知全集 − 常驻（这才是「可能收掉的那批」）。 */
function denyCandidates(known) {
  return known.filter((name) => !RESIDENT.has(name));
}

/**
 * 老宿主（0.2.x）的夹具：`tools.view(scope)`。
 * ★ 形状照着真机抄：visible / registrations / knownNames / restrictableNames。
 * ★ 这条线上**没有** getAll（老宿主没这个接口）—— 一旦被调用就说明走错线了。
 * ★ registrations 里的条目用真机形状 `{ when?, definition }`；`beta` 带 when（条件式注册）。
 * ★ 全局视图（tools.view() 无参）里多一个 `gamma` 的**完整描述** ——
 *   agent 视图里 gamma 的定义是空的 ⇒ 靠全局视图补缺（2026-12-12 修的那个 bug 的根因）。
 */
function makeOldHost() {
  const calls = { view: 0, getAll: 0 };
  const agentRegistrations = new Map([
    ['alpha', { definition: { name: 'alpha', description: 'alpha 工具' } }],
    ['beta', { when: () => true, definition: { name: 'beta', description: 'beta 工具' } }],
    ['gamma', { definition: { name: 'gamma', description: '' } }],
    ['run_code', { definition: { name: 'run_code', description: '宿主保留' } }],
  ]);
  const globalRegistrations = new Map([
    ['alpha', { definition: { name: 'alpha', description: 'alpha 工具' } }],
    ['beta', { when: () => true, definition: { name: 'beta', description: 'beta 工具' } }],
    ['gamma', { definition: { name: 'gamma', description: 'gamma 的完整描述' } }],
    ['run_code', { definition: { name: 'run_code', description: '宿主保留' } }],
  ]);
  return {
    calls,
    tools: {
      view(scope) {
        calls.view += 1;
        if (scope === undefined) {
          // 全局视图（不限作用域 ⇒ 含被收起的那些）
          return {
            visible: new Map(globalRegistrations),
            registrations: globalRegistrations,
            knownNames: [...LOGICAL_TOOLS],
            restrictableNames: new Set(['alpha', 'beta', 'gamma']),
          };
        }
        assert.ok(scope, '老宿主 view 必须收到 scope（会话）');
        return {
          // 该会话当前看得见的（restrict 生效后的可见集）
          visible: new Set(['alpha', 'run_code']),
          // 完整注册表（Map<name, { when?, definition }>）
          registrations: agentRegistrations,
          // 宿主口径的全量已知名
          knownNames: [...LOGICAL_TOOLS],
          // 能被收的（run_code 是宿主保留名，不在里面）
          restrictableNames: new Set(['alpha', 'beta', 'gamma']),
        };
      },
      getAll() {
        calls.getAll += 1;
        throw new Error('老宿主线上不许调 getAll');
      },
    },
  };
}

/**
 * 新宿主（0.3.x 注册表）的夹具：`getAll(agent)` / `getAll()` / `get(name)`。
 * ★ 真机上 **view / schemas / executable 已经被删了** ⇒ 夹具里**不摆**这三个成员
 *   （摆了就等于造出一个假的老宿主，线都认错了）。
 *   「新线不许碰老接口」这条改用**源码级**断言（见 ②）。
 */
function makeNewHost() {
  const calls = { getAll: 0, get: 0 };
  // 目录条目用真机形状 { when?, definition }；beta 带 when（条件式注册）。
  const catalog = new Map([
    ['alpha', { definition: { name: 'alpha', description: 'alpha 工具' } }],
    ['beta', { when: () => true, definition: { name: 'beta', description: 'beta 工具' } }],
    ['gamma', { definition: { name: 'gamma', description: 'gamma 工具' } }],
    ['run_code', { definition: { name: 'run_code', description: '宿主保留' } }],
  ]);
  return {
    calls,
    tools: {
      getAll(scope) {
        calls.getAll += 1;
        // 带 scope = 该会话当前看得见的；不带 scope = 全量目录（连定义一起给）
        if (scope === undefined) return catalog;
        return new Set(['alpha', 'run_code']);
      },
      get(name) {
        calls.get += 1;
        const entry = catalog.get(name);
        return entry?.definition ?? null;
      },
    },
  };
}

/* ── ① 两条线口径一致 ─────────────────────────────────────────────────── */

console.log('① 两条线口径一致（同一份逻辑工具表）');

const oldHost = makeOldHost();
const oldView = readHostToolView(oldHost.tools, { id: 'agent-old' });
const newHost = makeNewHost();
const newView = readHostToolView(newHost.tools, { id: 'agent-new' });

check('老线认成 view 线', oldView.line === 'view', `line=${oldView.line}`);
check('新线认成 registry 线', newView.line === 'registry', `line=${newView.line}`);
check('老线没有报错', !oldView.error, String(oldView.error ?? ''));
check('新线没有报错', !newView.error, String(newView.error ?? ''));

check(
  '两条线的 known 完全相同',
  JSON.stringify([...oldView.known].sort()) === JSON.stringify([...newView.known].sort()),
  `old=${JSON.stringify(oldView.known)} new=${JSON.stringify(newView.known)}`,
);
check(
  '两条线的 restrictable 完全相同',
  JSON.stringify([...oldView.restrictable].sort()) === JSON.stringify([...newView.restrictable].sort()),
  `old=${JSON.stringify(oldView.restrictable)} new=${JSON.stringify(newView.restrictable)}`,
);

const oldDeny = denyCandidates(oldView.known);
const newDeny = denyCandidates(newView.known);
check(
  '两条线的 deny 候选集（known − 常驻）完全相同',
  JSON.stringify([...oldDeny].sort()) === JSON.stringify([...newDeny].sort()),
  `old=${JSON.stringify(oldDeny)} new=${JSON.stringify(newDeny)}`,
);
check(
  'deny 候选集不含常驻名 run_code',
  !oldDeny.includes('run_code') && !newDeny.includes('run_code'),
  `old=${JSON.stringify(oldDeny)} new=${JSON.stringify(newDeny)}`,
);

check(
  '老线的 visible 来自 view(agent).visible',
  oldView.visible.length === 2 && oldView.visible.includes('alpha'),
  JSON.stringify(oldView.visible),
);
check(
  '新线的 visible 来自 getAll(agent)',
  newView.visible.length === 2 && newView.visible.includes('alpha'),
  JSON.stringify(newView.visible),
);
check(
  '两条线的 definitions 都拿到了 4 个定义',
  oldView.definitions.size === LOGICAL_TOOLS.length && newView.definitions.size === LOGICAL_TOOLS.length,
  `old=${oldView.definitions.size} new=${newView.definitions.size}`,
);

/* ── ② 只走该走的那条接口 ────────────────────────────────────────────── */

console.log('② 只走该走的那条接口');

check('新线确实调了 getAll', newHost.calls.getAll > 0, JSON.stringify(newHost.calls));
check('老线没有调 getAll', oldHost.calls.getAll === 0, JSON.stringify(oldHost.calls));
check('老线确实调了 view', oldHost.calls.view > 0, JSON.stringify(oldHost.calls));
check('新线的宿主上根本没有 view/schemas/executable 成员（真机事实）',
  !('view' in newHost.tools) && !('schemas' in newHost.tools) && !('executable' in newHost.tools));

// 源码级补证：**按分支**查（lib/host-tools.js 用 `// @@BRANCH <线名>` 标出每条线的代码块）。
//  · 新线（registry）代码里不出现 .view( / .schemas( / .executable(
//    —— 新宿主把这三个删了，碰了就崩；
//  · 老线（view）代码里不出现 getAll —— 老宿主没这个接口，新接口语义也不同，混用会算错；
//  · schemas 兜底**只允许出现在老线的分支里**（schemas 在新宿主上不存在）。
const source = fs.readFileSync(path.join(here, '..', 'lib', 'host-tools.js'), 'utf8');
const branchOf = (name) => {
  const start = source.indexOf(`// @@BRANCH ${name}`);
  if (start < 0) return '';
  const rest = source.slice(start + 1);
  const end = rest.indexOf('\n// @@BRANCH ', 1);
  const stop = end < 0 ? rest.indexOf('\nexport function readHostToolView') : end;
  return rest.slice(0, stop < 0 ? rest.length : stop);
};
const viewBranch = branchOf('view');
const registryBranch = branchOf('registry');
const schemasBranch = branchOf('schemas');

check('找到了新线的代码块', registryBranch.length > 0);
check('新线代码里不出现 .view(', !registryBranch.includes('.view('));
check('新线代码里不出现 .schemas(', !registryBranch.includes('.schemas('));
check('新线代码里不出现 .executable(', !registryBranch.includes('.executable('));
check('新线代码里不出现 executable(', !registryBranch.includes('executable('));
check('老线代码里不调用 getAll', !viewBranch.includes('getAll'));
check('schemas 兜底只出现在 schemas 分支里（新线与 view 分支都不许有）',
  !registryBranch.includes('.schemas(') && !viewBranch.includes('.schemas(') && schemasBranch.includes('.schemas('));

/* ── ③ fail-open：宿主调用抛错时返回 { line, error }，不往外抛 ────────── */

console.log('③ fail-open（宿主抛错不炸会话）');

const throwingView = (() => {
  try {
    return readHostToolView({ view: () => { throw new Error('boom-view'); } }, { id: 'a' });
  } catch (error) {
    return { threw: String(error) };
  }
})();
check('view 抛错 ⇒ 返回 error 而不是抛出去', !throwingView.threw && typeof throwingView.error === 'string',
  JSON.stringify(throwingView));
check('view 抛错 ⇒ line 仍是 view', throwingView.line === 'view', String(throwingView.line));

const throwingGetAll = (() => {
  try {
    return readHostToolView({ getAll: () => { throw new Error('boom-getAll'); } }, { id: 'a' });
  } catch (error) {
    return { threw: String(error) };
  }
})();
check('getAll 抛错 ⇒ 返回 error 而不是抛出去', !throwingGetAll.threw && typeof throwingGetAll.error === 'string',
  JSON.stringify(throwingGetAll));
check('getAll 抛错 ⇒ line 仍是 registry', throwingGetAll.line === 'registry', String(throwingGetAll.line));

const throwingGet = (() => {
  // getAll() 只给**名字**（不给定义）⇒ 适配层必须逐个问 get(name) 要定义 ⇒ get 抛错。
  try {
    return readHostToolView({
      getAll: (scope) => (scope === undefined ? ['alpha'] : new Set(['alpha'])),
      get: () => { throw new Error('boom-get'); },
    }, { id: 'a' });
  } catch (error) {
    return { threw: String(error) };
  }
})();
check('get 抛错 ⇒ 返回 error 而不是抛出去', !throwingGet.threw && typeof throwingGet.error === 'string',
  JSON.stringify(throwingGet));
check('get 抛错 ⇒ line 仍是 registry', throwingGet.line === 'registry', String(throwingGet.line));

const noTools = readHostToolView(undefined, { id: 'a' });
check('没有 tools 服务 ⇒ line=none', noTools.line === 'none', String(noTools.line));

/* ── ④ 新增能力：conditional / resolvedDefinitions / schemas 兜底 ──────── */

console.log('④ 新增能力（conditional / 解包+全局补缺 / schemas 兜底）');

// ① conditional：条件式注册的那批（两条线都要认出来，且**一致**）。
check(
  '两条线的 conditional 都是 beta',
  oldView.conditional.length === 1 && oldView.conditional[0] === 'beta'
    && newView.conditional.length === 1 && newView.conditional[0] === 'beta',
  `old=${JSON.stringify(oldView.conditional)} new=${JSON.stringify(newView.conditional)}`,
);

// ② resolvedDefinitions：解包后的定义（registration.definition ?? registration）。
check(
  '老线 resolvedDefinitions 里是**解包后的定义**（不是 registration 外壳）',
  oldView.resolvedDefinitions.get('alpha')?.description === 'alpha 工具',
  JSON.stringify(oldView.resolvedDefinitions.get('alpha')),
);
check(
  '新线 resolvedDefinitions 里是**解包后的定义**',
  newView.resolvedDefinitions.get('alpha')?.description === 'alpha 工具',
  JSON.stringify(newView.resolvedDefinitions.get('alpha')),
);
check(
  '老线 resolvedDefinitions 拿到了 4 条',
  oldView.resolvedDefinitions.size === LOGICAL_TOOLS.length,
  String(oldView.resolvedDefinitions.size),
);
check(
  '新线 resolvedDefinitions 拿到了 4 条',
  newView.resolvedDefinitions.size === LOGICAL_TOOLS.length,
  String(newView.resolvedDefinitions.size),
);

// ③ ★ 全局视图补缺：agent 视图里 gamma 的定义是**空描述**，全局视图那份有完整描述
//   ⇒ 补缺后必须是「gamma 的完整描述」（空描述不许占位）。
check(
  '老线用全局视图补上了被收起工具的完整描述（空描述不许占位）',
  oldView.resolvedDefinitions.get('gamma')?.description === 'gamma 的完整描述',
  JSON.stringify(oldView.resolvedDefinitions.get('gamma')),
);

// ④ schemas 兜底：老宿主没有 view / view 抛错 ⇒ 退回 schemas 取目录。
const schemasOnlyHost = {
  calls: { schemas: 0 },
  tools: {
    schemas(scope) {
      schemasOnlyHost.calls.schemas += 1;
      const all = [
        { name: 'alpha', description: 'alpha 工具', parameters: {} },
        { name: 'beta', description: 'beta 工具', parameters: {} },
      ];
      return scope === undefined ? all : all.slice(0, 1);
    },
  },
};
const schemasView = readHostToolView(schemasOnlyHost.tools, { id: 'a' });
check('schemas 兜底：拿得到工具目录（known 不许为空）', schemasView.known.length > 0, JSON.stringify(schemasView.known));
check('schemas 兜底：source 标成 schemas', schemasView.source === 'schemas', String(schemasView.source));
check('schemas 兜底：definitions 也拿到了',
  schemasView.definitions.get('alpha')?.description === 'alpha 工具',
  JSON.stringify([...schemasView.definitions]));
check('schemas 兜底：resolvedDefinitions 也拿到了',
  schemasView.resolvedDefinitions.get('alpha')?.description === 'alpha 工具',
  JSON.stringify([...schemasView.resolvedDefinitions]));

// ⑤ schemas 兜底也接「view 抛错」这一路。
const viewBrokenSchemasOk = readHostToolView({
  view: () => { throw new Error('boom-view'); },
  schemas: () => [{ name: 'alpha', description: 'alpha 工具' }],
}, { id: 'a' });
check('view 抛错 ⇒ 退回 schemas 兜底（清单不许整个空掉）',
  viewBrokenSchemasOk.known.length === 1 && viewBrokenSchemasOk.known[0] === 'alpha',
  JSON.stringify(viewBrokenSchemasOk.known));
check('view 抛错但 schemas 兜底成功 ⇒ 仍然没有 error',
  !viewBrokenSchemasOk.error, String(viewBrokenSchemasOk.error ?? ''));

// ⑥ schemas 也抛 ⇒ 返回 {line,error}，不抛出去。
const allBroken = (() => {
  try {
    return readHostToolView({
      view: () => { throw new Error('boom-view'); },
      schemas: () => { throw new Error('boom-schemas'); },
    }, { id: 'a' });
  } catch (error) {
    return { threw: String(error) };
  }
})();
check('view 与 schemas 都抛 ⇒ 返回 error 而不是抛出去',
  !allBroken.threw && typeof allBroken.error === 'string', JSON.stringify(allBroken));

// ⑦ ★ executableNames：「宿主说真能调起来」的那份名单（**只有 schemas 兜底那条路会填**）。
//   · 老宿主有 executable ⇒ 数组（逐个问宿主；问不动的当调不起来）；
//   · 0.3.x 形状（没有 executable）⇒ null（= 不可知，不筛）；
//   · view 线（视图读得到）⇒ null（那条路本来就不按 executable 筛）。
const schemasWithExecutable = readHostToolView({
  schemas: () => [
    { name: 'alpha', description: 'alpha 工具' },
    { name: 'beta', description: 'beta 工具' },
    { name: 'gamma', description: 'gamma 工具' },
  ],
  executable: (name) => {
    if (name === 'beta') throw new Error('beta 问不动');
    return name !== 'gamma';
  },
}, { id: 'a' });
check('schemas 兜底 + 有 executable ⇒ executableNames 只含真能调起来的那些',
  Array.isArray(schemasWithExecutable.executableNames)
    && schemasWithExecutable.executableNames.length === 1
    && schemasWithExecutable.executableNames[0] === 'alpha',
  JSON.stringify(schemasWithExecutable.executableNames));

const schemasNoExecutable = readHostToolView({
  schemas: () => [{ name: 'alpha', description: 'alpha 工具' }],
}, { id: 'a' });
check('没有 executable（0.3.x 形状）⇒ executableNames === null',
  schemasNoExecutable.executableNames === null,
  JSON.stringify(schemasNoExecutable.executableNames));

check('view 线（视图读得到）⇒ executableNames === null',
  oldView.executableNames === null, JSON.stringify(oldView.executableNames));
check('注册表线 ⇒ executableNames === null（0.3.x 没有这个接口）',
  newView.executableNames === null, JSON.stringify(newView.executableNames));

/* ── ⑤ 辅助导出 ──────────────────────────────────────────────────────── */

console.log('⑤ 辅助导出');

check('detectHostLine 认得两条线',
  detectHostLine({ view: () => ({}) }) === 'view' && detectHostLine({ getAll: () => [] }) === 'registry');
check('isRegistryLine 只对新线为真',
  isRegistryLine({ getAll: () => [] }) === true && isRegistryLine({ view: () => ({}) }) === false);
check('RESERVED_TOOL_NAMES 含 run_code', RESERVED_TOOL_NAMES.has('run_code'));

/* ── 读数（两条线各自的工具数） ──────────────────────────────────────── */

console.log('');
console.log(`  读数｜老宿主线(view)：known=${oldView.known.length} visible=${oldView.visible.length} restrictable=${oldView.restrictable.length} definitions=${oldView.definitions.size} deny候选=${oldDeny.length}`);
console.log(`  读数｜新宿主线(registry)：known=${newView.known.length} visible=${newView.visible.length} restrictable=${newView.restrictable.length} definitions=${newView.definitions.size} deny候选=${newDeny.length}`);

finish('host-tools 自检');
