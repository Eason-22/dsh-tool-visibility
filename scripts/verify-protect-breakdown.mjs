#!/usr/bin/env node
/**
 * scripts/verify-protect-breakdown.mjs —— 诊断与真机行为必须说同一件事（task-83）。
 *
 * 这条验证证明什么：
 *   `runtime.diagnose.protectBreakdown.protected`（诊断报的保护集）
 *   **必须等于**真正喂给 decide() 的那份保护集。
 *
 * ★ 为什么要有这条（2026-12-02 task-83 的真机事故）：
 *   task-82 交付后，独立验收员实测「诊断报 41 个、真机保护 50 个」——
 *   差的是那 9 个 alwaysResident 宿主内置工具。
 *   原因是「集合算法」在两个文件里各写了一遍（lib/index.js 的 expandProtectedTools
 *   漏了 alwaysResident 分支，lib/policy.js 的 protectedToolsFrom 有），
 *   而**运行时喂给 decide() 的恰好是漏了的那一份**。
 *   真机行为是安全的（它们确实没进 deny 清单），但**诊断少报 9 个** ⇒
 *   以后谁靠这份诊断排查，就会被诊断带偏。
 *
 * ★ 这条断言防的是「病根」而不是「症状」：
 *   它直接比对**两份产出**（诊断里的名单 vs 判定层用的名单），
 *   只要它们再次分家（有人又写了第二份集合算法），这条立刻红。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import fs from 'node:fs';
import path from 'node:path';
import { protectedToolsFrom, isProtectedToolName, decide } from '../lib/policy.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-protect-breakdown.mjs' });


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

/* ---------- 造一份**确定的**归属表（不依赖真机状态） ---------- */

// 覆盖四类来源：受保护包 / 宿主内置 alwaysResident / 宿主原生工具 / 前缀族 / 普通插件。
const OWNERS = new Map([
  ['goal_query', 'dsh-goal-contract'],
  ['goal_contract', 'dsh-goal-contract'],
  ['codekg_workflow', 'dsh-codekg'],
  ['tool_visibility_list', 'dsh-tool-visibility'],
  ['continuum_restart', 'dsh-autorestart'],
  // 宿主内置（alwaysResident）—— 这 9 个正是 task-82 漏掉的那批
  ['subagent', 'dsh-native-team-shell'],
  ['subagent_fork', 'dsh-native-team-shell'],
  ['team_task_create', 'dsh-native-team-shell'],
  ['team_task_get', 'dsh-native-team-shell'],
  ['team_task_list', 'dsh-native-team-shell'],
  ['team_task_update', 'dsh-native-team-shell'],
  ['send_message', 'dsh-native-team-shell'],
  ['wait_agent', 'dsh-native-team-shell'],
  ['list_agents', 'dsh-native-team-shell'],
  // 宿主原生工具（没有包归属）
  ['edit', null],
  ['write', null],
  ['ops_bash', null],
  ['ops_grep', null],
  // 普通插件（**不该**受保护）
  ['mnemon_recall', 'dsh-mnemon'],
  ['context_lens_code', '@goodandready/dsh-context-lens'],
  ['cua_driver_native__click', 'dsh-cua-driver-indicator'],
]);

const TOOL_NAMES = [...OWNERS.keys()];

console.log('① 集合算法与逐名判定必须一致（同一份实现的两个出口）');

/* 集合算法那一份（lib/policy.js 的 protectedToolsFrom —— 运行时真正用的那份） */
const expanded = protectedToolsFrom({ owners: OWNERS, toolNames: TOOL_NAMES });
const setProtected = expanded.tools;

/* 逐名判定那一份（isProtectedToolName） */
const nameProtected = new Set(TOOL_NAMES.filter((t) => isProtectedToolName(t, OWNERS)));

const onlyInSet = [...setProtected].filter((n) => !nameProtected.has(n)).sort();
const onlyInNames = [...nameProtected].filter((n) => !setProtected.has(n)).sort();

check(
  '集合算法（protectedToolsFrom）与逐名判定（isProtectedToolName）对每个工具给出同一个答案',
  onlyInSet.length === 0 && onlyInNames.length === 0,
  '两个集合完全相等',
  `只在集合里=${onlyInSet.join('、') || '无'} ｜ 只在逐名里=${onlyInNames.join('、') || '无'}`
    + ` ｜ 集合 ${setProtected.size} 个 / 逐名 ${nameProtected.size} 个`,
);
check(
  '两个集合的**个数**也相等（诊断报数不许和真机保护数分家）',
  setProtected.size === nameProtected.size,
  '个数相等',
  `集合 ${setProtected.size} vs 逐名 ${nameProtected.size}`,
);

/* ---------- ② 官方协作工具那 9 个**不再**受保护（task-36） ---------- */

// ★ 2026-12-05（task-36）：这 9 个改前靠 HOST_BUILTIN_TOOLS[...].alwaysResident 受保护；
//   那个字段同时把设置页里的它们**锁死**（取消不了）⇒ task-36 删了它
//   （用户原话：只有本插件自己的 tool_visibility_* 才锁死，其它工具一律用户可取消）。
//   ⇒ 现在它们是「默认勾选、用户可取消」⇒ 保护集合里**不该**有它们。
//   ★ 锁死范围本身的钉子在 scripts/verify-lock-scope.mjs。
console.log('② 官方协作工具那 9 个不再受保护（用户可取消）');

const ALWAYS_RESIDENT = [
  'subagent', 'subagent_fork',
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  'send_message', 'wait_agent', 'list_agents',
];
const stillProtected = ALWAYS_RESIDENT.filter((n) => setProtected.has(n));
check(
  `这 ${ALWAYS_RESIDENT.length} 个官方协作工具**不在**保护集里（${ALWAYS_RESIDENT.join(', ')}）`,
  stillProtected.length === 0,
  '一个都不在',
  `仍然受保护 ${stillProtected.length} 个：${stillProtected.join('、') || '无'}`,
);

/* ---------- ③ 保护集不许写宽 ---------- */

console.log('③ 保护集不许写宽：低频工具必须不在里面');

const MUST_NOT_PROTECT = ['mnemon_recall', 'context_lens_code', 'cua_driver_native__click'];
const wronglyProtected = MUST_NOT_PROTECT.filter((n) => setProtected.has(n));
check(
  `这 ${MUST_NOT_PROTECT.length} 个低频工具不在保护集里（${MUST_NOT_PROTECT.join(', ')}）`,
  wronglyProtected.length === 0,
  '一个都不在',
  `被错误写进保护集：${wronglyProtected.join('、')}`,
);

/* ---------- ④ 关键工具必须受保护 ---------- */

console.log('④ 关键工具必须受保护');

const MUST_PROTECT = [
  'goal_query', 'goal_contract', 'codekg_workflow', 'tool_visibility_list',
  'continuum_restart', 'edit', 'write', 'ops_bash',
];
const missingMust = MUST_PROTECT.filter((n) => !setProtected.has(n));
check(
  `这 ${MUST_PROTECT.length} 个关键工具都在保护集里（${MUST_PROTECT.join(', ')}）`,
  missingMust.length === 0,
  '一个不少',
  `少了 ${missingMust.length} 个：${missingMust.join('、')}`,
);

/* ---------- ⑤ 反证：去掉一个包 ⇒ 它的工具必须失去保护 ---------- */

console.log('⑤ 反证：机制真的在按包展开（去掉一个包 ⇒ 它的工具失去保护）');

const withoutCodekg = protectedToolsFrom({
  owners: OWNERS,
  toolNames: TOOL_NAMES,
  packages: ['dsh-goal-contract', 'dsh-tool-visibility', 'dsh-autorestart'],
});
check(
  '去掉 dsh-codekg 后，codekg_workflow 失去保护（证明保护来自「按包展开」，不是写死的名单）',
  !withoutCodekg.tools.has('codekg_workflow') && withoutCodekg.tools.has('goal_query'),
  'codekg_workflow 不在、goal_query 还在',
  `codekg_workflow=${withoutCodekg.tools.has('codekg_workflow')} goal_query=${withoutCodekg.tools.has('goal_query')}`,
);

/* ---------- ⑥ 反证：注入一个不存在的包名 ⇒ 必须报错并点名 ---------- */

console.log('⑥ 反证：保护包名写错 ⇒ 必须报错并点名（不是静默保护了个不存在的东西）');

const bogus = protectedToolsFrom({
  owners: OWNERS,
  toolNames: TOOL_NAMES,
  packages: ['dsh-not-real-xyz'],
});
const bogusErrors = bogus.errors || [];
check(
  '不存在的包名产生一条 package-missing 错误并点名那个包',
  bogusErrors.length > 0
    && bogusErrors.some((e) => e.code === 'package-missing' && e.package === 'dsh-not-real-xyz'),
  '一条 package-missing 错误点名 dsh-not-real-xyz',
  '错误=' + (bogusErrors.map((e) => e.code + ':' + e.package).join('、') || '（无）'),
);

console.log('');
// ★ 官方协作工具那 9 个（lib/packages.js 的 HOST_BUILTIN_TOOLS）。
//   ★ 2026-12-05（task-36）起它们**不再**声明 alwaysResident ⇒ 不再受保护（用户可取消）。
//   模块作用域 —— 下面好几段断言都要用（放块里会被 TDZ 打断）。
const ALWAYS_RESIDENT_HOST = [
  'subagent', 'subagent_fork',
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  'send_message', 'wait_agent', 'list_agents',
];

console.log(`  [信息] 保护集合共 ${setProtected.size} 个工具：${[...setProtected].sort().join('、')}`);

/* ---------- ⑨ 端到端：驱动**真的** restrict 路径，比对诊断写的与实际做的 ---------- */

/**
 * 一份**确定**的工具归属表（固定夹具）。
 *
 * ★ 为什么必须写死，**不许读真机的 tool-ownership.json**：
 *   读真机 ⇒ 自检结果随「本机装了什么」变 ⇒ 自检变成「测本机」而不是「测机制」。
 * ★ 归属是从**模块级槽位**读的（lib/packages.js 的 resolveOwner → runtimeOwnership）：
 *   槽位空 ⇒ 工具算不出归属 ⇒ 被当「独立工具」⇒ 在「存过配置」档被收
 *   ⇒ 保护工具被误伤。自检必须**显式装**这份夹具。
 */
const FIXED_OWNERSHIP = {
  tools: {
    edit: '@deepseek-ai/dsh-tool-fs',
    write: '@deepseek-ai/dsh-tool-fs',
    todo_write: '@deepseek-ai/dsh-tool-todo',
    ask_user_question: '@deepseek-ai/dsh-tool-ask-user',
    skill: 'dsh-host',
    ops_bash: 'dsh-ops',
    ops_grep: 'dsh-ops',
    subagent: 'dsh-native-team-shell',
    subagent_fork: 'dsh-native-team-shell',
    team_task_create: 'dsh-native-team-shell',
    team_task_get: 'dsh-native-team-shell',
    team_task_list: 'dsh-native-team-shell',
    team_task_update: 'dsh-native-team-shell',
    send_message: 'dsh-native-team-shell',
    wait_agent: 'dsh-native-team-shell',
    list_agents: 'dsh-native-team-shell',
    create_goal: 'dsh-goal-contract',
    get_goal: 'dsh-goal-contract',
    update_goal: 'dsh-goal-contract',
  },
  hostPackageTools: {},
  hostToolNames: [],
};


// ★ 这条才是「诊断不许和真机各说各话」的守门人。
//   前面 ①②⑦⑧ 只验了 policy.js 的两个出口 —— **没有验 index.js 实际写进
//   runtime.json 的那份**。2026-12-02 的真机事故就是这么溜过去的：
//     · 诊断那段引用了未定义的 protectedSet ⇒ 抛 ReferenceError
//       ⇒ 诊断整段被外层 catch 吞掉 ⇒ runtime.json 里是**上一轮的旧值**；
//     · 而所有自检都只跑 policy.js ⇒ 一路绿灯。
//   ⇒ 这里**驱动插件真的跑一遍 restrict**（造一个带 tools.view / tools.restrict
//     的假会话 ctx，触发 agent/created），然后读它写出来的 runtime.json，
//     把「诊断写的」与「实际 deny 的」逐名对上。
//
// ★ 为什么这能抓住 ReferenceError 那种坑：
//   诊断那段一抛异常 ⇒ protectBreakdown **压根没被更新**（还是旧值/没有）
//   ⇒ 与实际 deny 名单对不上 ⇒ 这条红。

{
  const os = await import('node:os');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-breakdown-'));
  process.env.DSH_HOME = tmpHome;   // ★ 诊断与 runtime.json 都落这里（绝不碰真机）

  const { setRuntimeOwnership, isLockedToolName } = await import('../lib/packages.js');
  const plugin = await import('../lib/index.js');
  // ★ 本插件元工具的**唯一出处**（lib/index.js 导出的 META_TOOLS）——
  //   断言从这里现取，**不写死任何工具名**（方案铁律）。
  const { META_TOOLS } = plugin;

  // 造一份**确定的**工具表：受保护的 + 常驻的 + 该被收的。
  const ALL_NAMES = [
    // 受保护（按包）
    'goal_query', 'goal_contract', 'codekg_workflow', 'tool_visibility_list', 'continuum_restart',
    // ★ 宿主声明 alwaysResident 的 9 个（task-82 漏掉的就是这批）
    'subagent', 'subagent_fork',
    'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
    'send_message', 'wait_agent', 'list_agents',
    // 宿主原生（无包归属）
    'edit', 'write', 'ops_bash',
    // 普通插件（**该被收**）
    'cold_tool', 'another_cold_tool',
  ];
  const OWNERS_MAP = new Map([
    ['goal_query', 'dsh-goal-contract'], ['goal_contract', 'dsh-goal-contract'],
    ['codekg_workflow', 'dsh-codekg'], ['tool_visibility_list', 'dsh-tool-visibility'],
    ['continuum_restart', 'dsh-autorestart'],
    ['subagent', 'dsh-native-team-shell'], ['subagent_fork', 'dsh-native-team-shell'],
    ['team_task_create', 'dsh-native-team-shell'], ['team_task_get', 'dsh-native-team-shell'],
    ['team_task_list', 'dsh-native-team-shell'], ['team_task_update', 'dsh-native-team-shell'],
    ['send_message', 'dsh-native-team-shell'], ['wait_agent', 'dsh-native-team-shell'],
    ['list_agents', 'dsh-native-team-shell'],
    ['edit', null], ['write', null], ['ops_bash', null],
    ['cold_tool', 'dsh-some-plugin'], ['another_cold_tool', 'dsh-some-plugin'],
  ]);

  const denied = [];
  const handlers = new Map();
  let providerRef = null;   // ★ provider 路径的入口（systemPrompt.tools 注册的）
  const fakeAgent = {
    session: { header: { origin: 'user' } },
    ctx: {
      tools: {
        view() { return { restrictableNames: [...ALL_NAMES] }; },
        restrict({ deny }) { denied.push(...deny); },
        schemas() { return []; },
        register() { return () => {}; },
      },
    },
  };
  const fakeCtx = {
    on(event, handler) { handlers.set(event, handler); return () => {}; },
    effect(fn) { const r = fn(); return typeof r === 'function' ? r : () => {}; },
    tools: {
      register() { return () => {}; },
      // ★ provider 路径走 ctx.tools.schemas(agent) 拿「这个会话的全部工具名」
      schemas() { return ALL_NAMES.map((n) => ({ name: n })); },
    },
    logger: { warn() {}, info() {}, log() {} },
    get(name) {
      // ★ systemPrompt 服务：宿主用它拿「工具声明提供者」
      if (name === 'systemPrompt') {
        return { tools: (provider) => { providerRef = provider; return () => {}; } };
      }
      return undefined;
    },
  };

  // ★ mainAgentReadOnly: true —— 「主代理隐藏」那条规则**默认关着**了（2026-12-05 task-54），
  //   而本单要验的正是「那条规则开着时 edit / write 对主代理被收」这件事 ⇒ 必须**显式打开**。
  plugin.apply(fakeCtx, { narrow: true, packageResident: true, mainAgentReadOnly: true });
  // ★ 归属必须**在 apply 之后**再设（apply 内部会算一遍并写进全局槽位）。
  // ★ 固定归属夹具（FIXED_OWNERSHIP）与本脚本自己的 OWNERS_MAP **合并**：
  //   OWNERS_MAP 更具体（含 goal_* / codekg_* / continuum_restart 这些本脚本专用工具名），
  //   所以它覆盖夹具；夹具补上夹具里那 22 个工具（edit/write/ops_bash/…）的归属。
  setRuntimeOwnership({
    tools: { ...FIXED_OWNERSHIP.tools, ...Object.fromEntries(OWNERS_MAP) },
    hostPackageTools: {},
    hostToolNames: ALL_NAMES,
  });

  // 触发「新会话 ⇒ 收窄」这条真路径
  const onCreated = handlers.get('agent/created');
  check(
    '插件注册了 agent/created 钩子（restrict 路径的入口）',
    typeof onCreated === 'function',
    '有一个 handler',
    typeof onCreated,
  );
  if (typeof onCreated === 'function') {
    onCreated({ agent: fakeAgent });
  }

  // 读它写出来的 runtime.json
  const runtimePath = path.join(tmpHome, 'storages', 'dsh-tool-visibility', 'runtime.json');
  let diag = null;
  try {
    diag = JSON.parse(fs.readFileSync(runtimePath, 'utf8')).diagnose || null;
  } catch { /* 下面判据会红 */ }
  const pb = diag?.protectBreakdown;

  check(
    'restrict 跑完后，runtime.json 里确实写了 protectBreakdown（诊断没被异常吞掉）',
    Boolean(pb && Array.isArray(pb.protected) && Array.isArray(pb.collectible)),
    '有 protectBreakdown.protected / .collectible',
    pb ? '有' : '没有（诊断那段抛异常了，或根本没跑到）',
  );

  // ★ 这两个集合在下面的 provider 段也要用 ⇒ 提到块级（原来在 if (pb) 里面）。
  const diagProtected = new Set(pb?.protected || []);
  const diagCollectible = new Set(pb?.collectible || []);
  // ★ 例外（用户定的规则，lib/packages.js 的 MAIN_AGENT_HIDDEN）：
  //   edit / write 对**主代理**是要收起的（「主代理只读」开关打开时，逼它派活）。
  const MAIN_AGENT_ONLY = new Set(['edit', 'write']);

  if (pb) {
    const actualDenied = new Set(denied);

    // ★★ 核心判据：诊断说的「可收集」必须**逐名等于**实际被 deny 的。
    const onlyDiag = [...diagCollectible].filter((n) => !actualDenied.has(n)).sort();
    const onlyActual = [...actualDenied].filter((n) => !diagCollectible.has(n)).sort();
    check(
      '诊断写的「可收集」逐名等于**实际被 deny** 的工具（诊断不许与真机各说各话）',
      onlyDiag.length === 0 && onlyActual.length === 0,
      '两个集合逐名相等',
      `只在诊断里=${onlyDiag.join('、') || '无'} ｜ 只在真机里=${onlyActual.join('、') || '无'} ｜ 诊断 ${diagCollectible.size} 个 / 真机 ${actualDenied.size} 个`,
    );

    // ★★ 核心判据（**2026-12-06 三态口径**）：
    //   诊断报的「受保护集合」= 三态里 **🟢 常驻中锁住的那批**（本插件自己的元工具）。
    //   ★ 期望集合**从代码里现取**（lib/index.js 的 META_TOOLS —— 本插件元工具的唯一出处），
    //     **不写死任何工具名**（方案铁律：不许写死工具名或前缀）。
    //     旧口径那份手写的名字清单（含宿主保留的传输名）已随「删死代码」那批一起作废 ——
    //     照抄它 = 把一个已经不存在的东西钉死在这儿。
    //   ★ 再加一条**锁口径**断言：受保护的每一个都必须满足 isLockedToolName
    //     （lib/packages.js 的唯一口径）⇒ 它们确实落在「🟢 常驻里锁住的那批」，
    //     而不是「碰巧被算成受保护」。
    //   ★ 不是把断言放松了：期望集合仍然要求**不多不少**，
    //     只是期望值从「手写名单」改成「代码里的唯一出处 + 锁口径」。
    const EXPECTED_PROTECTED = new Set(META_TOOLS);
    const missingProtected = [...EXPECTED_PROTECTED].filter((n) => !diagProtected.has(n));
    const extraProtected = [...diagProtected].filter((n) => !EXPECTED_PROTECTED.has(n)).sort();
    check(
      `诊断报的受保护集合恰好是本插件自己的元工具（三态里 🟢 常驻中锁住的那批，共 ${EXPECTED_PROTECTED.size} 个）`,
      missingProtected.length === 0 && extraProtected.length === 0,
      '不多不少',
      `少了 ${missingProtected.length} 个：${missingProtected.join('、') || '无'}｜多了 ${extraProtected.length} 个：${extraProtected.join('、') || '无'}`,
    );
    const notLocked = [...diagProtected].filter((n) => !isLockedToolName(n)).sort();
    check(
      '诊断报的受保护集合逐名都满足锁口径（isLockedToolName）⇒ 它们就是「🟢 常驻里锁住的那批」',
      notLocked.length === 0,
      '一个都锁着',
      `没锁住的 ${notLocked.length} 个：${notLocked.join('、') || '无'}`,
    );

    // ★★ 安全性质：受保护的**一个都不许**真被 deny。
    //   ★ 例外（用户定的规则，lib/packages.js 的 MAIN_AGENT_HIDDEN）：
    //     edit / write 对**主代理**是要收起的（「主代理只读」开关打开时，逼它派活），
    //     它们虽在保护名单里（对子代理可见），主代理这边照样被收。
    //     ⇒ 这两个不算「保护没赢」，它们走的是另一条规则。
    const protectedDenied = [...diagProtected]
      .filter((n) => actualDenied.has(n) && !MAIN_AGENT_ONLY.has(n))
      .sort();
    const mainAgentHidden = [...actualDenied].filter((n) => MAIN_AGENT_ONLY.has(n)).sort();
    check(
      '诊断标为「受保护」的工具，除了「主代理专收的 edit/write」外，实际一个都没被 deny（保护真的赢了）',
      protectedDenied.length === 0,
      '零个冲突',
      `冲突 ${protectedDenied.length} 个：${protectedDenied.join('、') || '无'}`
        + `｜ 主代理专收（按设计）：${mainAgentHidden.join('、') || '无'}`,
    );
    // 顺带确认：那两个确实被收了（证明上面那个例外不是放水）
    check(
      'edit / write 对主代理确实被收起（MAIN_AGENT_HIDDEN 的设计，不是保护失效）',
      mainAgentHidden.includes('edit') && mainAgentHidden.includes('write'),
      'edit 与 write 都在 deny 名单里',
      `主代理专收的：${mainAgentHidden.join('、') || '无'}`,
    );

    // 计数与名单必须一致（防止只改 count 不改名单那种「数字对上了、名单是错的」）
    check(
      'protectedCount 与 protected 名单长度一致（不能只改数字）',
      pb.protectedCount === (pb.protected || []).length,
      'count == 名单长度',
      `count=${pb.protectedCount} 名单长度=${(pb.protected || []).length}`,
    );
  }

  // ---------- ⑩ provider 路径：protectedKept 与它的名字集合必须一致 ----------

  if (typeof providerRef === 'function') {
    providerRef({ scope: fakeAgent });
    // ★ provider 路径的 writeRuntimeSnapshot 发生在**写 lastProvider 之前**
    //   （hiddenNamesFor 先落盘，makeToolProvider 才设 lastProvider）
    //   ⇒ 刚落盘的那份还没有 lastProvider。再跑一次收窄，逼它重写一次。
    if (typeof onCreated === 'function') onCreated({ agent: fakeAgent });
    let lp = null;
    try {
      lp = JSON.parse(fs.readFileSync(runtimePath, 'utf8')).diagnose?.lastProvider || null;
    } catch { /* 下面判据会红 */ }

    check(
      'provider 路径也跑过了（lastProvider 有读数）',
      Boolean(lp && typeof lp.protectedKept === 'number'),
      'lastProvider.protectedKept 有值',
      lp ? '有' : '没有',
    );

    if (lp) {
      check(
        'lastProvider.protectedKept 与它自己的名字集合长度一致（数字对得上名单）',
        lp.protectedKept === (lp.protectedNames || []).length,
        'count == 名单长度',
        `count=${lp.protectedKept} 名单长度=${(lp.protectedNames || []).length}`,
      );

      const lpNames = new Set(lp.protectedNames || []);
      const lpStillProtected = ALWAYS_RESIDENT_HOST.filter((n) => lpNames.has(n));
      check(
        `provider 路径的保护集里**不含**那 ${ALWAYS_RESIDENT_HOST.length} 个官方协作工具（用户可取消）`,
        lpStillProtected.length === 0,
        '一个都不含',
        `仍含 ${lpStillProtected.length} 个：${lpStillProtected.join('、') || '无'}`,
      );

      // ★★ 两边的保护集**逐名**对照：
      //   provider 作用域与 restrict 作用域的名字不同（不同口径），
      //   但「同一个名字在两边都算受保护」这件事必须成立 ——
      //   否则说明两份算法又分家了（task-83 的老毛病）。
      const diagNames = new Set(pb?.protected || []);
      const both = [...lpNames].filter((n) => diagNames.has(n));
      const onlyProvider = [...lpNames].filter((n) => !diagNames.has(n));
      const onlyDiagnose = [...diagNames].filter((n) => !lpNames.has(n));
      console.log(`  [信息] provider 保护集 ${lpNames.size} 个 / 诊断保护集 ${diagNames.size} 个 / 交集 ${both.length} 个`);
      console.log(`  [信息] 只在 provider 里：${onlyProvider.join('、') || '无'}`);
      console.log(`  [信息] 只在诊断里：${onlyDiagnose.join('、') || '无'}`);
      // ★★ 两边的保护集**不再是同一份**（2026-12-04 task-105 之后）：
      //   · 诊断报的 protected = 「结构上不可收」的那几个（**本插件自己的元工具**；
      //     2026-12-06 单 1 起那个宿主保留的传输名**不再写死** ⇒ 宿主不让收的那些
      //     一律由宿主自己的口径认出来，落在三态的「🟡 收不掉」那一类里）；
      //   · provider 的 protectedNames = 宿主那套「保护名单」口径（逐名 isProtectedTool）。
      //   lib/index.js 的 diagnose 注释里写明了：两者**不要互相校**（口径不同）。
      //   ⇒ 这里改钉**真正要成立的那条**：不存在「一边算保护、另一边算可收」的工具 ——
      //     例外只有主代理专收的 edit / write（按设计，MAIN_AGENT_HIDDEN）。
      const providerCollected = [...lpNames]
        .filter((n) => diagCollectible.has(n) && !MAIN_AGENT_ONLY.has(n))
        .sort();
      check(
        'provider 标成受保护的工具，诊断里一个都没被标成可收集（主代理专收的 edit/write 除外）',
        providerCollected.length === 0,
        '零个冲突',
        `冲突 ${providerCollected.length} 个：${providerCollected.join('、') || '无'}`,
      );
    }
  }

  fs.rmSync(tmpHome, { recursive: true, force: true });
}

/* ---------- ⑦ 诊断写的那个集合，必须与判定层实际用的集合逐名相等 ---------- */

// ★ 这条是 task-84 的核心断言。2026-12-02 的真机事故：
//   runtime.json 的 diagnose.protectBreakdown.protected 报 41，
//   而 diagnose.lastProvider.protectedKept 报 68 —— 差 27 个，
//   而且 41 里**没有**那 9 个 alwaysResident 宿主内置工具。
//   根因（两个叠加）：
//     ① 诊断那段引用了一个**根本没定义的** protectedSet（只是 decide() 的属性键），
//        ⇒ 抛 ReferenceError ⇒ 诊断整段被外层 catch 吞掉
//        ⇒ runtime.json 里留下的是**上一轮的旧值**，看着像「改了没生效」；
//     ② 宿主算 protectedKept 用的是 **isProtectedTool() 逐名判定**，
//        诊断报的却是 **按包展开的集合** —— 两个口径，天然可能不等。
//   ⇒ 现在判据是：**诊断报的集合，逐名等于判定层实际用的那份**，
//     而且**必须包含**宿主声明 alwaysResident 的那 9 个。
//
// ★ 怎么验「判定层实际用的那份」？不猜、不抄一份 ——
//   直接问**判定层自己**：decide() 收到 protectedSet 后，
//   它会把 protectedNames 原样吐出来（policy.js 的 decide 返回 protectedNames）。
//   所以这里跑一遍真的 decide()，拿它认下来的 protectedNames 当真值。
{
  // 用**判定层**跑一遍：喂进去 protectedSet，看它认下来哪些。
  const decision = decide({
    toolNames: TOOL_NAMES,
    config: { narrow: true, hiddenTools: [] },
    learned: { totalSessions: 10, tools: {} },
    protectedSet: setProtected,
  });
  const judged = new Set(decision.protectedNames || []);
  const onlyJudged = [...judged].filter((n) => !setProtected.has(n)).sort();
  const onlySet = [...setProtected].filter((n) => !judged.has(n)).sort();

  check(
    '判定层（decide）认下来的保护工具，逐名等于诊断写的那份',
    onlyJudged.length === 0 && onlySet.length === 0,
    '两个集合逐名相等',
    `只在判定层里=${onlyJudged.join('、') || '无'} ｜ 只在诊断里=${onlySet.join('、') || '无'} ｜ 判定层 ${judged.size} 个 / 诊断 ${setProtected.size} 个`,
  );

  // ★ 这条才是「诊断与判定层不许分家」的真判据（口径翻了个面）：
  //   task-36 起官方协作工具那 9 个**不再**受保护 ⇒ 判定层与诊断都必须**不认**它们。
  //   ★ 关键不是「都不认」，而是「**两边都不认**」—— 两边分家才是病根。
  const judgedHas = ALWAYS_RESIDENT_HOST.filter((n) => judged.has(n));
  const diagHas = ALWAYS_RESIDENT_HOST.filter((n) => setProtected.has(n));
  check(
    `官方协作工具那 ${ALWAYS_RESIDENT_HOST.length} 个，诊断与判定层都**不认**（${ALWAYS_RESIDENT_HOST.join(', ')}）`,
    judgedHas.length === 0 && diagHas.length === 0,
    '两边一个都不认',
    `判定层认了 ${judgedHas.length} 个（${judgedHas.join('、') || '无'}）｜ 诊断认了 ${diagHas.length} 个（${diagHas.join('、') || '无'}）`,
  );
}

// ---------- ⑧ 反证：故意让「诊断写的那份」与判定层用的那份分家，必须红 ----------

{
  // ★ 反证：把诊断那份**换成一份不同的集合**（少一个、多个假的），
  //   判定「诊断 == 判定层实际用的集合」这条**必须**红。
  //   —— 这是 task-83 漏掉的那类 bug 的守门人：
  //   「诊断写错一份」以前没人断言过，所以它错了整整两轮没人发现。
  const tampered = new Set(setProtected);
  tampered.delete('goal_query');            // 少一个真的
  tampered.add('fake_protected_tool');      // 多一个假的
  const decision = decide({
    toolNames: TOOL_NAMES,
    config: { narrow: true, hiddenTools: [] },
    learned: { totalSessions: 10, tools: {} },
    protectedSet: setProtected,
  });
  const judged = new Set(decision.protectedNames || []);
  const tamperedDiffers = [...judged].filter((n) => !tampered.has(n)).length > 0
    || [...tampered].filter((n) => !judged.has(n)).length > 0;
  check(
    '反证：诊断若写错一份（少一个 / 多一个假的），「逐名相等」这条判据能抓住',
    tamperedDiffers,
    '判据说「不相等」⇒ 会被抓住',
    tamperedDiffers
      ? '判据正确地报告了不相等 ✔'
      : '判据没抓住（它说相等，但两份确实不同）',
  );
  // 附带确认：篡改的那份确实与判定层认的不一样
  check(
    '反证：篡改后的集合与判定层认的**确实**不是同一份',
    [...judged].filter((n) => !tampered.has(n)).length > 0
      && [...tampered].filter((n) => !judged.has(n)).length > 0,
    '既少了 goal_query，又多了 fake_protected_tool',
    `少=${[...judged].filter((n) => !tampered.has(n)).join('、') || '无'} 多=${[...tampered].filter((n) => !judged.has(n)).join('、') || '无'}`,
  );
}

/* ---------- ⑪ 三态判定：每个工具恰好一个状态（互斥且完备）+ 判定顺序 + 🟡 零写死名字 ---------- */

console.log('⑪ 三态判定（🟢 常驻 / 🔵 已收起 / 🟡 收不掉）：互斥、完备、判定顺序、🟡 零写死名字');

{
  const { computeToolStates } = await import('../lib/index.js');
  const { SELF_TOOL_NAME_PREFIX } = await import('../lib/packages.js');

  // ★ 全部用**合成名字**（仓里任何地方都没有这些名字）——
  //   守卫**不许写死任何真实工具名或前缀**（方案铁律：不许写死工具名或前缀）。
  //   「锁住」那一档靠**前缀规则**造出来（自己插件的前缀 + 一个合成后缀），
  //   「宿主不让收」那一档靠**把名字排除在宿主可收名单之外**造出来 —— 两档都不是写死的名单。
  const LOCKED_ONLY = `${SELF_TOOL_NAME_PREFIX}zzz_guard_locked`;
  const LOCKED_AND_HOST = `${SELF_TOOL_NAME_PREFIX}zzz_guard_locked_and_host`;
  const HOST_ONLY = 'zzz_guard_host_only';
  const HOST_AND_PICKED = 'zzz_guard_host_and_picked';
  const PICKED_ONLY = 'zzz_guard_picked_only';
  const PLAIN = 'zzz_guard_plain';

  const UNIVERSE = [LOCKED_ONLY, LOCKED_AND_HOST, HOST_ONLY, HOST_AND_PICKED, PICKED_ONLY, PLAIN];
  const RESTRICTABLE = [LOCKED_ONLY, LOCKED_AND_HOST, PICKED_ONLY, PLAIN];

  /**
   * 一份**最小**的假 runtime（判定层要的那几样：config / log / diagnose）。
   * ★ 收起名单口径（2026-12-07 task-29）：参数是**收起名单**（要被收起的那些工具名）。
   *   不在名单里 = 常驻（🟢）⇒ 「用户勾了 ⇒ 🟢」这一档现在表达成
   *   「**没被写进收起名单** ⇒ 🟢」。
   */
  const fakeRuntime = (hiddenTools) => ({
    config: {
      narrow: true,
      packageResident: true,
      mainAgentReadOnly: false,
      hiddenTools: [...hiddenTools],
      packageOverrides: {},
    },
    log: { warn() {}, info() {}, log() {}, debug() {} },
    diagnose: {},
    protectErrorsLogged: false,
  });
  /** 一份**最小**的假会话 ctx：tools.view(agent) 就是宿主那一轮的视图。 */
  const fakeScopeCtx = (restrictableNames, knownNames) => ({
    tools: {
      view: () => ({ restrictableNames: [...restrictableNames], knownNames: [...knownNames] }),
    },
  });
  const fakeAgent = { id: 'zzz-guard-agent', session: { header: { origin: 'subagent' } } };

  // ★ 收起名单 = [PLAIN] ⇒ PICKED_ONLY 不在里面 ⇒ 🟢 常驻；PLAIN 在里面 ⇒ 🔵 已收起。
  const states = computeToolStates(
    fakeRuntime([PLAIN]),
    fakeScopeCtx(RESTRICTABLE, UNIVERSE),
    fakeAgent,
  );
  const R = states?.resident instanceof Set ? states.resident : new Set();
  const H = states?.hidden instanceof Set ? states.hidden : new Set();
  const U = states?.unrestrictable instanceof Set ? states.unrestrictable : new Set();
  const universe = new Set(Array.isArray(states?.universe) ? states.universe : []);

  check(
    '三态判定跑通了（没有算错、没有报错）',
    !states?.error && universe.size > 0,
    '没有 error',
    `error=${states?.error ?? '（无）'}｜全集 ${universe.size} 个`,
  );

  // ① 互斥：同一个工具不会同时落进两类。
  const overlapRH = [...R].filter((n) => H.has(n));
  const overlapRU = [...R].filter((n) => U.has(n));
  const overlapHU = [...H].filter((n) => U.has(n));
  check(
    '三态**互斥**（同一个工具不会同时落进两类）',
    overlapRH.length === 0 && overlapRU.length === 0 && overlapHU.length === 0,
    '三对交集全空',
    `常驻∩收起=${overlapRH.join('、') || '无'}｜常驻∩收不掉=${overlapRU.join('、') || '无'}｜收起∩收不掉=${overlapHU.join('、') || '无'}`,
  );

  // ② 完备：三类加起来 = 宿主这一轮报出来的工具全集（一个不多、一个不少）。
  const notClassified = [...universe].filter((n) => !(R.has(n) || H.has(n) || U.has(n)));
  const notInUniverse = [...R, ...H, ...U].filter((n) => !universe.has(n));
  check(
    '三态**完备**（三类加起来 = 宿主报出来的工具全集，一个不多一个不少）',
    notClassified.length === 0 && notInUniverse.length === 0,
    '并集 == 全集',
    `没归类的 ${notClassified.length} 个：${notClassified.join('、') || '无'}｜不在全集里的 ${notInUniverse.length} 个：${notInUniverse.join('、') || '无'}｜三类 ${R.size + H.size + U.size} / 全集 ${universe.size}`,
  );

  // ③ 判定顺序：① 锁名单 → ② 宿主不让收 → ③ 用户勾了 → ④ 都没命中。
  check(
    '① 锁名单里的 → 🟢 常驻（哪怕宿主说它收不掉，也仍然是 🟢，**不是** 🟡）',
    R.has(LOCKED_AND_HOST) && !U.has(LOCKED_AND_HOST),
    '落在常驻里',
    `常驻=${R.has(LOCKED_AND_HOST)}｜收不掉=${U.has(LOCKED_AND_HOST)}`,
  );
  check(
    '② 宿主不让收的 → 🟡 收不掉（用户勾了也仍然是 🟡，**不是** 🟢）',
    U.has(HOST_AND_PICKED) && !R.has(HOST_AND_PICKED),
    '落在收不掉里',
    `收不掉=${U.has(HOST_AND_PICKED)}｜常驻=${R.has(HOST_AND_PICKED)}`,
  );
  check(
    '③ 不在收起名单里（= 用户勾了）→ 🟢 常驻',
    R.has(PICKED_ONLY) && !H.has(PICKED_ONLY),
    '落在常驻里',
    `常驻=${R.has(PICKED_ONLY)}｜收起=${H.has(PICKED_ONLY)}`,
  );
  check(
    '④ 都没命中 → 🔵 已收起',
    H.has(PLAIN) && !R.has(PLAIN) && !U.has(PLAIN),
    '落在收起里',
    `收起=${H.has(PLAIN)}｜常驻=${R.has(PLAIN)}｜收不掉=${U.has(PLAIN)}`,
  );

  // ⑤ 🟡 零写死名字：**同一批合成名字**，宿主这次说「能收」⇒ 它变成 🔵；
  //    宿主说「不能收」⇒ 它变成 🟡 ⇒ 判定完全跟着宿主口径走，代码里没有任何写死的名字。
  // ★ 这一轮宿主改口说 HOST_ONLY 能收了 ⇒ 收起名单里也要有它 ⇒ 它变 🔵。
  const states2 = computeToolStates(
    fakeRuntime([PLAIN, HOST_ONLY]),
    fakeScopeCtx([...RESTRICTABLE, HOST_ONLY, HOST_AND_PICKED], UNIVERSE),
    fakeAgent,
  );
  const H2 = states2?.hidden instanceof Set ? states2.hidden : new Set();
  const U2 = states2?.unrestrictable instanceof Set ? states2.unrestrictable : new Set();
  check(
    '🟡 那一类**零写死工具名**（同一批合成名字：宿主说能收 ⇒ 变 🔵，说不能收 ⇒ 变 🟡 ⇒ 全跟着宿主口径走）',
    H2.has(HOST_ONLY) && !U2.has(HOST_ONLY),
    '宿主说能收 ⇒ 它进收起',
    `收起=${H2.has(HOST_ONLY)}｜收不掉=${U2.has(HOST_ONLY)}（第一轮它是收不掉的：${U.has(HOST_ONLY)}）`,
  );
  check(
    '🟡 那一类**只由宿主口径决定**（宿主没报进可收名单的那些，**全部**落在 🟡 里，一个不落进 🔵）',
    [...U].every((n) => !R.has(n) && !H.has(n))
      && [...H].every((n) => RESTRICTABLE.includes(n)),
    '🟡 与 🔵 互不重叠，且 🔵 全在宿主可收名单里',
    `🟡=${[...U].join('、') || '无'}｜🔵=${[...H].join('、') || '无'}｜宿主可收名单=${RESTRICTABLE.join('、')}`,
  );
}

if (failures.length) {
  console.log('');
  console.log(`结论：不通过（过 ${total - failures.length} 条 / 不过 ${failures.length} 条）`);
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
}
console.log('');
console.log(`结论：通过（${total} 条断言全部通过）。`);
