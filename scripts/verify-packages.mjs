/**
 * scripts/verify-packages.mjs —— 按插件包常驻 + 主代理隐藏名单的纯逻辑自检。
 *
 * 这条验证证明什么：
 *   1. lib/packages.js 的常驻判定按**插件包**走：ops / 目标 / 团队 / 代码图谱 / 本插件
 *      这几个包的工具一律常驻，而且配置能覆盖默认名单；
 *   2. 不属于任何包的普通工具（edit / write / vault_run）**不常驻** ——
 *      它们要么被收起，要么走 dynamic_tools_invoke 代理调用；
 *   3. 工具名到包名的归类是对的（packageOf），中文包名对得上（describePackage），
 *      没登记的包如实返回 null 而不是编一个；
 *   4. 主代理隐藏名单恰好是 edit / write，提示文案同时给出「派子代理」与「代理调用」两条路。
 *
 * 失败意味着什么：
 *   要么该常驻的被收起来了（模型凭空少一批工具，会话当场失去行动能力 —— 真机上发生过），
 *   要么不该常驻的常驻了（token 白花，v4 简化方案白做）。
 *
 * 安全约束：
 *   纯逻辑自检 —— 不读磁盘、不碰 ctx、不写任何文件、不联网。
 *
 * 退出码：0 = 全部通过；1 = 有断言没过。
 */

import {
  isResident,
  packageOf,
  describePackage,
  canonicalPackage,
  MAIN_AGENT_HIDDEN,
  hiddenToolHint,
} from '../lib/packages.js';

/* ---------- 归属的「运行时结果」夹具 ----------
 * ★ 归属现在**只认运行时算出来的结果**（三张静态表已删，task-69）——
 *   所以这些断言要喂一份运行时归属进去。
 *   这份是**夹具**（本脚本是纯逻辑自检，不读磁盘）；
 *   真实那一份由 scripts/verify-tool-ownership.mjs 在真机上跑出来核对。
 */
const RT = Object.freeze({
  degraded: false,
  tools: {
    ops_bash: 'dsh-ops',
    goal_contract: 'dsh-goal-contract',
    codekg_workflow: 'dsh-codekg',
    dynamic_tools_invoke: 'dsh-dynamic-tools',
  },
  hostPackageTools: {},
  hostToolNames: [],
});

/* ---------- 断言小工具：失败时必须点名是哪一条没过 + 期望值 + 实际值 ---------- */

const failures = [];
let total = 0;

function fmt(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return JSON.stringify(value);
  if (value === null) return 'null';
  return String(value);
}

function check(label, ok, expected, actual) {
  total += 1;
  if (ok) {
    console.log(`  [过] ${label}`);
    return true;
  }
  const text = `${label} —— 期望 ${fmt(expected)}，实际 ${fmt(actual)}`;
  failures.push(text);
  console.log(`  [不过] ${text}`);
  return false;
}

function eq(label, actual, expected) {
  return check(label, Object.is(actual, expected), expected, actual);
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

/* ---------- ①~⑨ 常驻判定 ---------- */

eq('1. isResident("ops_bash") 为 true（dsh-ops 包常驻）', isResident('ops_bash', { runtime: RT }), true);
eq('2. isResident("goal_contract") 为 true（dsh-goal-contract 包常驻）', isResident('goal_contract', { runtime: RT }), true);
eq('3. isResident("subagent") 为 true（dsh-native-team-shell 包常驻）', isResident('subagent', { runtime: RT }), true);
eq('4. isResident("send_message") 为 true（dsh-native-team-shell 包常驻）', isResident('send_message', { runtime: RT }), true);
eq('5. isResident("codekg_workflow") 为 true（dsh-codekg 包常驻）', isResident('codekg_workflow', { runtime: RT }), true);
eq('6. isResident("dynamic_tools_invoke") 为 true（本插件自身常驻）', isResident('dynamic_tools_invoke', { runtime: RT }), true);
eq('7. isResident("ask_user_question") 为 true（独立工具白名单）', isResident('ask_user_question'), true);

check(
  '8. isResident("edit") 与 isResident("write") 都为 false（不属于任何常驻包）',
  isResident('edit') === false && isResident('write') === false,
  'edit=false, write=false',
  `edit=${isResident('edit')}, write=${isResident('write')}`,
);

eq('9. isResident("vault_run") 为 false（不在任何常驻包）', isResident('vault_run'), false);

/* ---------- ⑩ 工具名 → 包名归类 ---------- */

check(
  '10. packageOf 把四个工具归到正确的插件包（真包名，不是占位名）',
  packageOf('ops_bash', undefined, RT) === 'dsh-ops'
    && packageOf('goal_contract', undefined, RT) === 'dsh-goal-contract'
    && packageOf('subagent', undefined, RT) === 'dsh-native-team-shell'
    && packageOf('send_message', undefined, RT) === 'dsh-native-team-shell',
  'ops_bash→dsh-ops, goal_contract→dsh-goal-contract, subagent→dsh-native-team-shell, send_message→dsh-native-team-shell',
  `ops_bash→${packageOf('ops_bash', undefined, RT)}, goal_contract→${packageOf('goal_contract', undefined, RT)}, `
    + `subagent→${packageOf('subagent', undefined, RT)}, send_message→${packageOf('send_message', undefined, RT)}`,
);

/* ---------- ⑯ 别名机制：旧名还能用，两个方向都成立 ---------- */

check(
  '16. 别名表已删：旧占位名原样返回，不再翻译成本机真装的包',
  canonicalPackage('dsh-tool-goal') === 'dsh-tool-goal'
    && canonicalPackage('dsh-tool-agent-team') === 'dsh-tool-agent-team'
    && canonicalPackage('dsh-tool-subagent') === 'dsh-tool-subagent',
  'dsh-tool-goal→dsh-tool-goal, dsh-tool-agent-team→dsh-tool-agent-team, dsh-tool-subagent→dsh-tool-subagent',
  `dsh-tool-goal→${canonicalPackage('dsh-tool-goal')}, `
    + `dsh-tool-agent-team→${canonicalPackage('dsh-tool-agent-team')}, `
    + `dsh-tool-subagent→${canonicalPackage('dsh-tool-subagent')}`,
);

check(
  '17. 别名表已删：配置里写旧名不再算常驻（旧名不是本机真装的包）',
  isResident('goal_contract', { residentPackages: ['dsh-tool-goal'], runtime: RT }) === false
    && isResident('goal_contract', {
      residentPackages: ['dsh-goal-contract'],
      packageOverrides: { goal_contract: 'dsh-tool-goal' },
      runtime: RT,
    }) === false,
  '两种写法都是 false（旧名不再被翻译）',
  `旧名配置=${isResident('goal_contract', { residentPackages: ['dsh-tool-goal'], runtime: RT })}, `
    + `反向=${isResident('goal_contract', {
      residentPackages: ['dsh-goal-contract'],
      packageOverrides: { goal_accept: 'dsh-tool-goal' },
    })}`,
);

/* ---------- ⑱ 归属不再返回占位名 ---------- */

const PLACEHOLDER_NAMES = ['dsh-tool-goal', 'dsh-tool-agent-team', 'dsh-tool-subagent'];
const STILL_PLACEHOLDER = [
  'goal_accept', 'create_goal', 'goal_complete', 'goal_status',
  'subagent', 'subagent_fork', 'team_task_create', 'team_task_list',
  'send_message', 'wait_agent', 'list_agents',
  'agent_teams_create', 'native_team_ping',
].filter((t) => PLACEHOLDER_NAMES.includes(packageOf(t)));

check(
  '18. packageOf 对所有相关工具都不再返回 3 个占位包名',
  STILL_PLACEHOLDER.length === 0,
  '0 个工具仍返回占位名',
  `${STILL_PLACEHOLDER.length} 个仍返回占位名${STILL_PLACEHOLDER.length ? '：' + STILL_PLACEHOLDER.join(', ') : ''}`,
);

/* ---------- ⑪⑫ 包的中文名 ---------- */

const teamZh = describePackage('dsh-agent-teams')?.zh;
const subagentZh = describePackage('dsh-native-team-shell')?.zh;

check(
  '11. 团队两个包的中文名都是「智能体团队协作」',
  teamZh === '智能体团队协作' && subagentZh === '智能体团队协作',
  'dsh-agent-teams.zh=智能体团队协作, dsh-native-team-shell.zh=智能体团队协作',
  `dsh-agent-teams.zh=${teamZh}, dsh-native-team-shell.zh=${subagentZh}`,
);

eq('12. describePackage 对未登记的包返回 null', describePackage('不存在的包'), null);

/* ---------- ⑬ 主代理隐藏提示 ---------- */

const editHint = hiddenToolHint('edit');
const hintHasInvoke = typeof editHint === 'string' && editHint.includes('dynamic_tools_invoke');
const hintHasDispatch = typeof editHint === 'string' && editHint.includes('派子代理');

check(
  '13. hiddenToolHint("edit") 同时包含 dynamic_tools_invoke 与「派子代理」',
  hintHasInvoke && hintHasDispatch,
  '包含 dynamic_tools_invoke=true, 包含 派子代理=true',
  `包含 dynamic_tools_invoke=${hintHasInvoke}, 包含 派子代理=${hintHasDispatch}`,
);

/* ---------- ⑭ 主代理隐藏名单 ---------- */

check(
  '14. MAIN_AGENT_HIDDEN 恰好是 ["edit","write"]',
  Array.isArray(MAIN_AGENT_HIDDEN)
    && MAIN_AGENT_HIDDEN.length === 2
    && MAIN_AGENT_HIDDEN[0] === 'edit'
    && MAIN_AGENT_HIDDEN[1] === 'write',
  '["edit","write"]',
  JSON.stringify(MAIN_AGENT_HIDDEN),
);

/* ---------- ⑮ 配置覆盖 ---------- */

const overrideCfg = { residentPackages: ['dsh-ops'], residentTools: [] , runtime: RT };

check(
  '15. 配置覆盖生效：只留 dsh-ops 时 edit 不常驻、ops_bash 仍常驻',
  isResident('edit', overrideCfg) === false && isResident('ops_bash', overrideCfg) === true,
  'edit=false, ops_bash=true',
  `edit=${isResident('edit', overrideCfg)}, ops_bash=${isResident('ops_bash', overrideCfg)}`,
);

finish('verify-packages（按插件包常驻 + 主代理隐藏）');
