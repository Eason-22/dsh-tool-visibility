/**
 * scripts/verify-packages.mjs —— 按插件包常驻 + 主代理隐藏名单的纯逻辑自检。
 *
 * 这条验证证明什么：
 *   1. lib/packages.js 的常驻判定按**插件包**走：ops / 目标 / 团队 / 代码图谱 / 本插件
 *      这几个包的工具一律常驻，而且配置能覆盖默认名单；
 *   2. 不属于任何包的普通工具（edit / write / vault_run）**不常驻** ——
 *      它们要么被收起，要么走 tool_visibility_invoke 代理调用；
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
    tool_visibility_invoke: 'dsh-tool-visibility',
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
eq('6. isResident("tool_visibility_invoke") 为 true（本插件自身常驻）', isResident('tool_visibility_invoke', { runtime: RT }), true);
eq('7. isResident("ask_user_question") 为 true（独立工具白名单）', isResident('ask_user_question'), true);

/* ---------- ⑧⑨ 独立工具（不属于任何常驻包）在**两档口径**下的常驻判定 ----------
 * ★ 口径分两档（2026-12-04 task-109，用户拍板的新口径「默认把所有插件打开」）：
 *   ① **用户没存过勾选配置** ⇒ 默认口径 ⇒ **全部常驻**（一个都不收）。
 *      ⇒ edit / write / vault_run 在这一档**都常驻**（true）。
 *   ② **用户存过勾选配置** ⇒ 严格按名单字面来 ⇒ 这三个不属于任何被勾的包
 *      ⇒ 在这一档**都不常驻**（false）。
 *
 * ★ 为什么两档都要断言（别只断言一档）：
 *   只断言 ① ⇒ 锁住了新默认，但**再也拦不住**「用户存了配置却被默认值覆盖」这种回归；
 *   只断言 ② ⇒ 锁住了「存过的配置不被覆盖」，但**拦不住**新默认哪天被改回「默认一个都不开」。
 *   两档都断言 ⇒ 两条回归路都堵死。
 *   ⚠️ ②这一档必须**显式存一份选择**（照第 15 条的形状：residentPackages 给 ['dsh-ops']），
 *     不能靠「不传配置」——不传配置落在 ① 那一档（默认全开），测不到 ②。
 */
const SAVED_CFG = { residentPackages: ['dsh-ops'], residentTools: [], runtime: RT };

check(
  '8. edit 与 write：没存过配置时默认常驻（true），存过配置时不常驻（false）',
  isResident('edit') === true && isResident('write') === true
    && isResident('edit', SAVED_CFG) === false && isResident('write', SAVED_CFG) === false,
  '默认 edit=true, write=true；存过 edit=false, write=false',
  `默认 edit=${isResident('edit')}, write=${isResident('write')}；`
    + `存过 edit=${isResident('edit', SAVED_CFG)}, write=${isResident('write', SAVED_CFG)}`,
);

check(
  '9. vault_run：没存过配置时默认常驻（true），存过配置时不常驻（false）',
  isResident('vault_run') === true && isResident('vault_run', SAVED_CFG) === false,
  '默认 vault_run=true；存过 vault_run=false',
  `默认 vault_run=${isResident('vault_run')}；存过 vault_run=${isResident('vault_run', SAVED_CFG)}`,
);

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

/* ---------- ⑲「没给的那一类 = 一个都不留」 ---------- */

/* ---------- ⑲ 存过配置时，没给的那一类**不回落成默认值** ----------
 * ★ 它守的是用户那句「**你就不要改我的目前配好的值了**」。
 *
 * ★ 为什么第 8/9 条替不了它（两条互补，谁也替不了谁）：
 *   - 第 8/9 条守的是**没有归属包**的工具（edit / write / vault_run）——
 *     它们的 packageOf() 返回 null ⇒ 永远走 `if (!pkg)` 那条分支 ⇒ 只读 tools.mode。
 *   - 第 19 条守的是**有归属包**的工具（ops_bash）——
 *     它走 packages.mode 那一分支；「存过配置被默认值覆盖」这条回归**只发生在这条分支上**。
 *   ⇒ 两条都留着，才把「默认口径」和「存过的配置不被覆盖」两头都锁死。
 *
 * ★ 为什么 residentTools 要给一个**非空**内容（['ask_user_question']）：
 *   「存过没有」是**全局**信号（两个名单任一非空 = 存过）。
 *   若两个名单都空 ⇒ 落在「没存过」那一档（默认全开）⇒ 测不到这一档。
 *   两类给**不同内容**才能测出「包里那一类没给 ⇒ 那一个都不留」。
 */
const TOOLS_ONLY_CFG = { residentPackages: [], residentTools: ['ask_user_question'], runtime: RT };

check(
  '19. 存过配置时，没给的那一类 = 一个都不留（不回落成默认全开）',
  isResident('ops_bash', TOOLS_ONLY_CFG) === false,
  'ops_bash=false（包那一类没给 ⇒ dsh-ops 里的工具也不常驻）',
  `ops_bash=${isResident('ops_bash', TOOLS_ONLY_CFG)}`,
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
const hintHasInvoke = typeof editHint === 'string' && editHint.includes('tool_visibility_invoke');
const hintHasDispatch = typeof editHint === 'string' && editHint.includes('派子代理');

check(
  '13. hiddenToolHint("edit") 同时包含 tool_visibility_invoke 与「派子代理」',
  hintHasInvoke && hintHasDispatch,
  '包含 tool_visibility_invoke=true, 包含 派子代理=true',
  `包含 tool_visibility_invoke=${hintHasInvoke}, 包含 派子代理=${hintHasDispatch}`,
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
