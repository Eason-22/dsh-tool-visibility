#!/usr/bin/env node
/**
 * registry-late-join.fixture.mjs —— 「工具在 agent 创建后才异步加入」的注册表线夹具。
 *
 * 为什么要有它（方案A 回归）：
 *   0.3.x 注册表宿主上，web_fetch / web_search 这类工具按会话、等凭据检查通过后
 *   才异步加入，而且挂在 preset 作用域（无参 getAll() 只给全局层，看不到它们）。
 *   插件在 agent/created 时如果只按「当前可见 ∪ 无参目录」算 deny，此刻它们还没出现
 *   ⇒ deny 漏掉 ⇒ 宿主随后加入后第一次请求露头，下一步 pre-step 才补收。
 *
 * 夹具做的事（全部走真路径：apply → agent/created → applyRestrict → tools.restrict）：
 *   ① 启动插件（config.hiddenTools 点名列出了还没出现的工具）；
 *   ② 触发 agent/created（此刻晚加入的工具尚未注册）；
 *   ③ 模拟宿主异步把工具加入该 agent 的 preset 作用域（不在无参全局目录里）；
 *   ④ 读「第一次请求」会看到的工具表（= 该 agent 当前可见集）；
 *   ⑤ 再触发几次 agent/pre-step，确认不再重建、不闪。
 *
 * 也顺带产出两个口径保护的读数：
 *   · 0.2.x view 老线：配置里有个宿主不认识的隐藏名字 ⇒ 只能 deny restrictableNames 内的。
 *   · 注册表线缺了锁定前缀工具时：锁定工具 / run_code 仍不得进 deny。
 *
 * 用法：node test/registry-late-join.fixture.mjs [libDir]
 *   输出：一行 `FIXTURE_RESULT <json>`（其余输出不参与断言）。
 *   退出码：0 = 夹具跑完并产出读数（行为对错由 test/registry-line.test.mjs 断言）。
 *           1 = 夹具自身异常（比如插件 apply 抛错）。
 *
 * 假红用法：把 lib/ 复制到临时目录，把 lib/index.js 里的
 *   `if (view.line === 'registry' && narrowOn) {`
 * 改成 `if (false && view.line === 'registry' && narrowOn) {`（关掉提前封禁），
 * 再把临时 lib 目录传给它 —— 同一夹具必须复现「先出现」。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ── 临时落点统一收口：每轮一个 DSH 专用沙箱根（~/.dsh-scratch/test-runs/dsh-tool-visibility/<runId>）──
//    之后 os.tmpdir()/mkdtemp 都落在本根的 os-temp 里；正常、断言失败、信号退出由共享守卫整根回收。
//    只用本仓受版本控制的副本 test/support/dsh-test-sandbox（规范源 support/dsh-test-sandbox，勿手改副本）。
//    变异自测会把本文件拷进临时仓库再跑：实仓副本不在场时，用调用方用 pathToFileURL 传下来的本仓副本地址。
import { existsSync as __dshExistsSync } from 'node:fs';
import __dshPath from 'node:path';
import { fileURLToPath as __dshFileURLToPath, pathToFileURL as __dshPathToFileURL } from 'node:url';
const __dshSandboxCopyPath = __dshPath.resolve(__dshPath.dirname(__dshFileURLToPath(import.meta.url)), 'support', 'dsh-test-sandbox', 'index.mjs');
let __dshTestSandboxUrl = __dshExistsSync(__dshSandboxCopyPath) ? __dshPathToFileURL(__dshSandboxCopyPath).href : '';
if (!__dshTestSandboxUrl) __dshTestSandboxUrl = (process.env.DSH_TEST_SANDBOX_VENDOR_URL || '').trim();
if (!__dshTestSandboxUrl) throw new Error('本仓副本缺失：test/support/dsh-test-sandbox/index.mjs（用规范源 vendor.mjs sync 同步）');
process.env.DSH_TEST_SANDBOX_VENDOR_URL = __dshTestSandboxUrl;
const { createSandbox: __createSandbox } = await import(__dshTestSandboxUrl);
__createSandbox({ owner: 'dsh-tool-visibility', label: 'test/registry-late-join.fixture.mjs' });


const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LIB = path.resolve(HERE, '..', 'lib');

function def(name) {
  return { name, description: `fixture tool ${name}`, parameters: { type: 'object', properties: {} } };
}

function rmDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响读数 */ }
}

/** 注册表线假宿主（0.3.x 形状：只有 getAll / get / restrict / register；**没有** view/schemas/executable）。 */
function makeRegistryHost(globalNames) {
  const globalDefs = new Map(globalNames.map((n) => [n, def(n)]));
  /** @type {Map<string, Map<string, any>>} agentId → preset 作用域注册的晚加入工具 */
  const scopeDefs = new Map();
  /** @type {Map<string, Map<number, Set<string>>>} agentId → 生效中的限制 */
  const restrictions = new Map();
  const restrictCalls = [];
  const registerCalls = [];
  let seq = 0;
  let nextRestrictionId = 1;

  const scopeOf = (agentId) => {
    if (!scopeDefs.has(agentId)) scopeDefs.set(agentId, new Map());
    if (!restrictions.has(agentId)) restrictions.set(agentId, new Map());
    return { defs: scopeDefs.get(agentId), rests: restrictions.get(agentId) };
  };
  const deniedOf = (agentId) => {
    const out = new Set();
    const { rests } = scopeOf(agentId);
    for (const set of rests.values()) for (const name of set) out.add(name);
    return out;
  };
  const visibleNamesOf = (agentId) => {
    const denied = deniedOf(agentId);
    const names = [];
    const seen = new Set();
    for (const name of [...globalDefs.keys(), ...scopeOf(agentId).defs.keys()]) {
      if (seen.has(name) || denied.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    return names;
  };
  const register = (tool) => {
    const name = typeof tool === 'string' ? tool : tool?.name;
    if (typeof name !== 'string' || !name) throw new Error('fixture register: 缺少工具名');
    globalDefs.set(name, typeof tool === 'string' ? def(name) : tool);
    registerCalls.push(name);
    return () => { if (globalDefs.get(name) === tool) globalDefs.delete(name); };
  };

  const rootTools = {
    getAll(scope) {
      if (scope && typeof scope === 'object' && scope.id) {
        return visibleNamesOf(scope.id).map((n) => globalDefs.get(n) ?? scopeOf(scope.id).defs.get(n)).filter(Boolean);
      }
      // ★ 无参 = 全局层（真机形状）：preset 作用域里按会话加入的工具不在这里。
      return [...globalDefs.values()];
    },
    get(name) {
      if (globalDefs.has(name)) return globalDefs.get(name);
      for (const defs of scopeDefs.values()) if (defs.has(name)) return defs.get(name);
      return undefined;
    },
    register,
    restrict() { throw new Error('fixture: root restrict 不应被调用（必须作用在会话作用域上）'); },
  };

  const toolsFor = (agentId) => ({
    // ★ 带参 = 该会话当前可见（已应用限制后的表）；无参 = 全局层。
    getAll(scope) {
      if (scope && typeof scope === 'object') {
        return visibleNamesOf(agentId).map((n) => globalDefs.get(n) ?? scopeOf(agentId).defs.get(n)).filter(Boolean);
      }
      return [...globalDefs.values()];
    },
    get(name) {
      if (globalDefs.has(name)) return globalDefs.get(name);
      for (const defs of scopeDefs.values()) if (defs.has(name)) return defs.get(name);
      return undefined;
    },
    register,
    restrict(filter) {
      const deny = Array.isArray(filter?.deny) ? [...filter.deny] : null;
      if (!deny) throw new Error('fixture: restrict 需要 {deny: string[]}');
      restrictCalls.push({ agentId, deny: [...deny] });
      // 宿主保留名 run_code 不接受被 deny（宿主自己的拒绝口径；不许拖垮别的名字）。
      if (deny.includes('run_code')) throw new Error('fixture registry: run_code is reserved and cannot be denied');
      const id = nextRestrictionId++;
      scopeOf(agentId).rests.set(id, new Set(deny));
      return () => { scopeOf(agentId).rests.delete(id); };
    },
  });

  return {
    rootTools,
    addAgent(agentId) { scopeOf(agentId); return { id: agentId, ctx: { tools: toolsFor(agentId) } }; },
    lateJoin(agentId, names) {
      for (const name of names) scopeOf(agentId).defs.set(name, def(name));
    },
    requestTable(agentId) { return visibleNamesOf(agentId); },
    activeRestrictionCount(agentId) { return scopeOf(agentId).rests.size; },
    activeDeniedNames(agentId) { return [...deniedOf(agentId)].sort(); },
    restrictCalls,
    registerCalls,
  };
}

/** 0.2.x 老宿主（view 线）：restrict 对 restrictableNames 之外的名字抛错。 */
function makeViewHost(base) {
  const restrictable = new Set(base.restrictableNames);
  const registered = new Map();
  const restrictCalls = [];
  let active = 0;
  const defs = new Map(base.knownNames.map((n) => [n, def(n)]));
  const buildView = () => {
    const known = [...new Set([...base.knownNames, ...registered.keys()])];
    return {
      visible: [...new Set([...base.visible, ...registered.keys()])],
      registrations: new Map(known.map((n) => [n, registered.get(n) ?? defs.get(n) ?? def(n)])),
      knownNames: known,
      restrictableNames: [...restrictable],
    };
  };
  const tools = {
    view(scope) { return scope && typeof scope === 'object' ? buildView() : buildView(); },
    register(tool) {
      const name = typeof tool === 'string' ? tool : tool?.name;
      if (!name) throw new Error('fixture view register: 缺少工具名');
      registered.set(name, typeof tool === 'string' ? def(name) : tool);
      return () => { registered.delete(name); };
    },
    restrict(filter) {
      const deny = Array.isArray(filter?.deny) ? [...filter.deny] : null;
      if (!deny) throw new Error('fixture view: restrict 需要 {deny: string[]}');
      restrictCalls.push({ deny: [...deny] });
      // ★ 老宿主口径：名单里有一个它不认识的（不在 restrictableNames 内）就整体抛错。
      for (const name of deny) {
        if (!restrictable.has(name)) throw new Error(`fixture view: unknown or unrestrictable tool ${name}`);
      }
      active += 1;
      return () => { active -= 1; };
    },
  };
  return { tools, restrictCalls, activeCount: () => active, addAgent(agentId) { return { id: agentId, ctx: { tools } }; } };
}

function makeCtx(tools) {
  const handlers = new Map();
  return {
    handlers,
    ctx: {
      tools,
      logger: { warn() {}, info() {}, log() {}, debug() {} },
      on(event, handler) {
        if (!handlers.has(event)) handlers.set(event, []);
        handlers.get(event).push(handler);
        return () => {
          const list = handlers.get(event) ?? [];
          const index = list.indexOf(handler);
          if (index >= 0) list.splice(index, 1);
        };
      },
      effect(fn) {
        try {
          const r = fn();
          return typeof r === 'function' ? r : () => {};
        } catch { return () => {}; }
      },
      get(name) {
        if (name === 'systemPrompt') return { tools: () => () => {} };
        return undefined;
      },
    },
    async fire(event, payload, ...rest) {
      for (const handler of [...(handlers.get(event) ?? [])]) await handler(payload, ...rest);
    },
  };
}

function readDiagnose(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'runtime.json'), 'utf8'));
    const d = raw.diagnose ?? {};
    return {
      hostLine: d.hostLine ?? null,
      restrictApplied: d.restrictApplied ?? null,
      restrictRebuilt: d.restrictRebuilt ?? null,
      denyCount: d.denyCount ?? null,
      keptCount: d.keptCount ?? null,
      restrictFailed: d.restrictFailed ?? null,
      restrictSkipReason: d.restrictSkipReason ?? null,
      lastRestrictSource: d.lastRestrict?.source ?? null,
      lastRestrictDenyCount: d.lastRestrict?.denyCount ?? null,
      lastRestrictCounts: d.lastRestrict?.counts ?? null,
      protectCollectible: d.protectBreakdown?.collectible ?? null,
    };
  } catch (error) {
    return { readError: String(error) };
  }
}

export async function runLateJoinFixture(libDir = DEFAULT_LIB) {
  const lib = path.resolve(libDir);
  const index = await import(pathToFileURL(path.join(lib, 'index.js')).href);
  const policy = await import(pathToFileURL(path.join(lib, 'policy.js')).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-registry-late-join-'));
  const dataDir = path.join(tmp, 'registry');
  const viewDataDir = path.join(tmp, 'view');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(viewDataDir, { recursive: true });

  // ── ① 注册表线端到端：apply → agent/created → 晚加入 → 第一次请求 → pre-step ──
  const HIDDEN_LATE = ['zz_late_hidden_a', 'zz_late_hidden_b'];
  const RESIDENT_LATE = ['zz_late_keep'];
  const host = makeRegistryHost(['zz_keep_global', 'zz_hidden_global', 'run_code', 'ask_user_question', 'edit']);
  const fake = makeCtx(host.rootTools);
  const hiddenConfig = [
    'zz_hidden_global',
    ...HIDDEN_LATE,
    'run_code',
    'ask_user_question',
    'tool_visibility_list',
    'tool_visibility_invoke',
  ];
  index.apply(fake.ctx, {
    enabled: true,
    narrow: true,
    hiddenTools: hiddenConfig,
    packageResident: true,
    defaultNewToolResident: true,
    mainAgentReadOnly: false,
    dataDir,
  });
  const agent = host.addAgent('fixture-late-join-agent');
  await fake.fire('agent/created', { agent });

  const restrictCallsAfterCreated = host.restrictCalls.length;
  const denyFromCreated = restrictCallsAfterCreated > 0
    ? [...host.restrictCalls[restrictCallsAfterCreated - 1].deny].sort()
    : [];
  const activeDeniedAfterCreated = host.activeDeniedNames(agent.id);
  const diagAfterCreated = readDiagnose(dataDir);

  // 宿主随后异步把两个隐藏工具加入该 agent 的 preset 作用域。
  // （无参 getAll() 仍然只返回全局层 —— 不假设它们出现在全局目录里。）
  host.lateJoin(agent.id, [...HIDDEN_LATE]);
  const globalCatalogAfterLateJoin = host.rootTools.getAll().map((t) => t?.name);

  const firstRequestTable = host.requestTable(agent.id);
  const hiddenLeakedAtFirstRequest = HIDDEN_LATE.filter((n) => firstRequestTable.includes(n));

  // 隐藏工具加入之后继续走步（真路径）：它们被提前 deny，本就不进可见集 ⇒
  // 已知工具表签名不变 ⇒ 后续步必须短路，不重建、不闪。
  for (let i = 0; i < 2; i += 1) {
    await fake.fire('agent/pre-step', { agent }, async () => ({ kind: 'continue', messages: [] }));
  }
  const restrictCallsAfterHiddenLateSteps = host.restrictCalls.length;
  const activeRestrictionsAfterHiddenLateSteps = host.activeRestrictionCount(agent.id);
  const tableAfterHiddenLateSteps = host.requestTable(agent.id);
  const hiddenLeakedAfterHiddenLateSteps = HIDDEN_LATE.filter((n) => tableAfterHiddenLateSteps.includes(n));
  const diagAfterHiddenLateSteps = readDiagnose(dataDir);

  // 之后另一个常驻工具（用户勾了常驻）也晚加入 preset 作用域：它不在隐藏名单里 ⇒
  // 必须照常出现、不被 deny；这会让工具表真的变一次 ⇒ 允许重建一次，
  // 但之后每一步都必须短路（restrict 调用数不再增长）。
  host.lateJoin(agent.id, [...RESIDENT_LATE]);
  const residentLateShownAtFirstRequest = RESIDENT_LATE.filter((n) => host.requestTable(agent.id).includes(n));
  const restrictCallsAfterResidentJoin = restrictCallsAfterHiddenLateSteps + 1;
  for (let i = 0; i < 4; i += 1) {
    await fake.fire('agent/pre-step', { agent }, async () => ({ kind: 'continue', messages: [] }));
  }
  const restrictCallsAfterPreSteps = host.restrictCalls.length;
  const activeRestrictionsAfterPreSteps = host.activeRestrictionCount(agent.id);
  const tableAfterPreSteps = host.requestTable(agent.id);
  const hiddenLeakedAfterPreSteps = HIDDEN_LATE.filter((n) => tableAfterPreSteps.includes(n));
  const residentLateShownAfterPreSteps = RESIDENT_LATE.filter((n) => tableAfterPreSteps.includes(n));
  const diagAfterPreSteps = readDiagnose(dataDir);

  const metaRegistered = host.registerCalls.filter((n) => n.startsWith('tool_visibility_')).sort();

  // ── ② 0.2.x view 老线：未知隐藏名字不得进 deny、不得让老宿主抛错 ──
  const viewHost = makeViewHost({
    knownNames: ['zz_view_hidden', 'zz_view_keep', 'run_code', 'ask_user_question'],
    visible: ['zz_view_hidden', 'zz_view_keep', 'run_code', 'ask_user_question'],
    restrictableNames: ['zz_view_hidden', 'zz_view_keep'],
  });
  const fakeView = makeCtx(viewHost.tools);
  index.apply(fakeView.ctx, {
    enabled: true,
    narrow: true,
    hiddenTools: ['zz_view_hidden', 'zz_view_absent_unknown', 'run_code'],
    packageResident: true,
    defaultNewToolResident: true,
    mainAgentReadOnly: false,
    dataDir: viewDataDir,
  });
  const viewAgent = viewHost.addAgent('fixture-old-view-agent');
  await fakeView.fire('agent/created', { agent: viewAgent });
  const viewDiag = readDiagnose(viewDataDir);
  const viewDenies = viewHost.restrictCalls.map((c) => [...c.deny].sort());

  // ── ③ 注册表线缺了锁定前缀工具时：锁定工具与 run_code 仍不得进 deny ──
  //    （直接调 computeDenyList：假宿主全局目录故意不含 tool_visibility_list / _invoke / ask_user_question。）
  const bareHost = makeRegistryHost(['zz_bare_keep', 'run_code']);
  const bareAgent = bareHost.addAgent('fixture-bare-agent');
  const bareRuntime = {
    config: policy.normalizeConfig({
      enabled: true,
      narrow: true,
      hiddenTools: [
        'zz_never_registered_hidden',
        'run_code',
        'ask_user_question',
        'tool_visibility_list',
        'tool_visibility_invoke',
      ],
      packageResident: true,
      defaultNewToolResident: true,
      mainAgentReadOnly: false,
      dataDir: path.join(tmp, 'bare'),
    }, null),
    diagnose: {},
    log: { warn() {}, info() {}, error() {} },
  };
  fs.mkdirSync(path.join(tmp, 'bare'), { recursive: true });
  const bareComputed = index.computeDenyList(bareRuntime, bareAgent.ctx, bareAgent);
  const bareDeny = Array.isArray(bareComputed.deny) ? [...bareComputed.deny].sort() : null;

  return {
    lib: lib,
    registry: {
      hiddenConfig,
      hiddenLate: HIDDEN_LATE,
      residentLate: RESIDENT_LATE,
      metaRegistered,
      globalCatalogAfterLateJoin,
      denyFromCreated,
      activeDeniedAfterCreated,
      restrictCallsAfterCreated,
      firstRequestTable: [...firstRequestTable].sort(),
      hiddenLeakedAtFirstRequest,
      restrictCallsAfterHiddenLateSteps,
      activeRestrictionsAfterHiddenLateSteps,
      tableAfterHiddenLateSteps: [...tableAfterHiddenLateSteps].sort(),
      hiddenLeakedAfterHiddenLateSteps,
      diagAfterHiddenLateSteps,
      residentLateShownAtFirstRequest,
      restrictCallsAfterResidentJoin,
      restrictCallsAfterPreSteps,
      activeRestrictionsAfterPreSteps,
      tableAfterPreSteps: [...tableAfterPreSteps].sort(),
      hiddenLeakedAfterPreSteps,
      residentLateShownAfterPreSteps,
      diagAfterCreated,
      diagAfterPreSteps,
    },
    view: {
      denies: viewDenies,
      activeCount: viewHost.activeCount(),
      diag: viewDiag,
    },
    bareRegistry: {
      deny: bareDeny,
      error: bareComputed.error ?? null,
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const libDir = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_LIB;
  try {
    const result = await runLateJoinFixture(libDir);
    console.log(`FIXTURE_RESULT ${JSON.stringify(result)}`);
    process.exit(0);
  } catch (error) {
    console.error(`FIXTURE_ERROR ${error && error.stack ? error.stack : String(error)}`);
    process.exit(1);
  }
}
