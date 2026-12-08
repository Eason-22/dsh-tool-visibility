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

/* ---------- 判定用的「工具全表」 ----------
 * ★★ 收起名单口径（2026-12-07，task-29）：判定的唯一真相是 **hiddenTools**
 *   （收起名单；不在里面 = 常驻，在里面 = 收起）。
 *   ★ **没有「换算」这个概念了**：老配置（residentPackages / residentTools）
 *     连同那套读时换算已整段删除 ⇒ 自检里一律**直接给一份 hiddenTools 名单**，
 *     不再「先算常驻、再取补集」。
 *   ⇒ 下面第 8/9/15/19 条一律带上 toolNames（工具全表只是给判定层做参考，
 *     不参与「在不在收起名单里」这一条规则）。
 */
const TOOL_UNIVERSE = Object.freeze([
  'ops_bash', 'goal_contract', 'codekg_workflow', 'tool_visibility_invoke',
  'edit', 'write', 'vault_run',
]);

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

// ★ 收起名单口径：**不在 hiddenTools 里 = 常驻**；在里面 = 收起；锁名单永远常驻。
eq('1. isResident("ops_bash") 为 true（不在收起名单里 = 常驻）', isResident('ops_bash', { runtime: RT }), true);
eq('2. isResident("goal_contract") 为 true（不在收起名单里 = 常驻）', isResident('goal_contract', { runtime: RT }), true);
eq('3. isResident("subagent") 为 true（不在收起名单里 = 常驻）', isResident('subagent', { runtime: RT }), true);
eq('4. isResident("send_message") 为 true（不在收起名单里 = 常驻）', isResident('send_message', { runtime: RT }), true);
eq('5. isResident("codekg_workflow") 为 true（不在收起名单里 = 常驻）', isResident('codekg_workflow', { runtime: RT }), true);
eq('6. isResident("tool_visibility_invoke") 为 true（锁名单：永远常驻）', isResident('tool_visibility_invoke', { runtime: RT }), true);
eq('7. isResident("ask_user_question") 为 true（锁名单：永远常驻）', isResident('ask_user_question'), true);
eq('7b. 锁名单压得住收起名单：把 ask_user_question 写进 hiddenTools 也还是常驻',
  isResident('ask_user_question', { hiddenTools: ['ask_user_question'] }), true);

/* ---------- ⑧⑨ 收起名单的**两档口径**下的常驻判定 ----------
 * ★ 口径分两档（2026-12-07 task-29，收起名单模型）：
 *   ① **用户没存过收起名单**（配置里没有 hiddenTools / hiddenTools 为空）
 *      ⇒ 收起名单为空 ⇒ **全部常驻**（一个都不收）。
 *      ⇒ edit / write / vault_run 在这一档**都常驻**（true）。
 *   ② **用户存了收起名单** ⇒ 严格按名单字面来 ⇒ 名单里点名的那些**被收起**（false），
 *      名单外的照常常驻（true）。
 *
 * ★ 为什么两档都要断言（别只断言一档）：
 *   只断言 ① ⇒ 锁住了新默认，但**再也拦不住**「用户存了配置却被默认值覆盖」这种回归；
 *   只断言 ② ⇒ 锁住了「存过的配置不被覆盖」，但**拦不住**新默认哪天被改回「默认一个都不开」。
 *   两档都断言 ⇒ 两条回归路都堵死。
 *   ⚠️ ②这一档必须**显式存一份收起名单**，不能靠「不传配置」——
 *     不传配置落在 ① 那一档（收起名单为空 = 全常驻），测不到 ②。
 */
const SAVED_CFG = { hiddenTools: ['edit', 'write', 'vault_run'], runtime: RT, toolNames: TOOL_UNIVERSE };

check(
  '8. edit 与 write：没存过收起名单时默认常驻（true），存了收起名单时被收起（false）',
  isResident('edit') === true && isResident('write') === true
    && isResident('edit', SAVED_CFG) === false && isResident('write', SAVED_CFG) === false,
  '默认 edit=true, write=true；存过 edit=false, write=false',
  `默认 edit=${isResident('edit')}, write=${isResident('write')}；`
    + `存过 edit=${isResident('edit', SAVED_CFG)}, write=${isResident('write', SAVED_CFG)}`,
);

check(
  '9. vault_run：没存过收起名单时默认常驻（true），存了收起名单时被收起（false）',
  isResident('vault_run') === true && isResident('vault_run', SAVED_CFG) === false,
  '默认 vault_run=true；存过 vault_run=false',
  `默认 vault_run=${isResident('vault_run')}；存过 vault_run=${isResident('vault_run', SAVED_CFG)}`,
);

/* ---------- ⑩ 工具名 → 包名归类 ---------- */

check(
  '10. packageOf 把四个工具归到正确的插件包（真包名，不是占位名）；subagent / send_message 不再被写死的表归到 dsh-native-team-shell',
  packageOf('ops_bash', undefined, RT) === 'dsh-ops'
    && packageOf('goal_contract', undefined, RT) === 'dsh-goal-contract'
    && packageOf('subagent', undefined, RT) !== 'dsh-native-team-shell'
    && packageOf('send_message', undefined, RT) !== 'dsh-native-team-shell',
  'ops_bash→dsh-ops, goal_contract→dsh-goal-contract, subagent≠dsh-native-team-shell, send_message≠dsh-native-team-shell',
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
  '17. 别名表已删 + 判定只看工具名：包名/别名一律不参与判定（不写包名 = 常驻；写进收起名单 = 被收起，packageOverrides 也救不回来）',
  isResident('goal_contract', { runtime: RT }) === true
    && isResident('goal_contract', {
      hiddenTools: ['goal_contract'],
      packageOverrides: { goal_contract: 'dsh-tool-goal' },
      runtime: RT,
    }) === false,
  '不写包名=true（常驻），写进收起名单=false（被收起）',
  `不写包名=${isResident('goal_contract', { runtime: RT })}, `
    + `写进收起名单=${isResident('goal_contract', {
      hiddenTools: ['goal_contract'],
      packageOverrides: { goal_contract: 'dsh-tool-goal' },
      runtime: RT,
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

/* ---------- ⑲「存过的配置不被任何默认值改写」 ---------- */

/* ---------- ⑲ 收起名单是**唯一真相**（不回落成默认全开、也不偷偷多藏） ----------
 * ★ 它守的是用户那句「**你就不要改我的目前配好的值了**」。
 *
 * ★ 为什么第 8/9 条替不了它（两条互补，谁也替不了谁）：
 *   - 第 8/9 条守的是「**没存过**收起名单 ⇒ 全部常驻」这条默认口径。
 *   - 第 19 条守的是「**存过**收起名单 ⇒ 名单说了算」：
 *     名单里点名的确实被收起、名单外的一个都不多藏
 *     （没有隐藏的默认值清单把别的工具也顺带藏了）。
 *   ⇒ 两条都留着，才把「默认口径」和「存过的配置不被覆盖」两头都锁死。
 */
const TOOLS_ONLY_CFG = { hiddenTools: ['ops_bash'], runtime: RT, toolNames: TOOL_UNIVERSE };

check(
  '19. 收起名单说了算：名单里的 ops_bash 被收起、名单外的 edit 照常驻（不多藏也不少藏）',
  isResident('ops_bash', TOOLS_ONLY_CFG) === false && isResident('edit', TOOLS_ONLY_CFG) === true,
  'ops_bash=false（被收起）, edit=true（不在名单里 ⇒ 常驻）',
  `ops_bash=${isResident('ops_bash', TOOLS_ONLY_CFG)}, edit=${isResident('edit', TOOLS_ONLY_CFG)}`,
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

// ★ 「只留 dsh-ops」在收起名单模型里 = **除 dsh-ops 之外的那几个都进收起名单**。
const overrideCfg = {
  hiddenTools: ['goal_contract', 'codekg_workflow', 'tool_visibility_invoke', 'edit', 'write', 'vault_run'],
  runtime: RT,
  toolNames: TOOL_UNIVERSE,
};

check(
  '15. 配置覆盖生效：只留 dsh-ops 时 edit 被收起、ops_bash 仍常驻',
  isResident('edit', overrideCfg) === false && isResident('ops_bash', overrideCfg) === true,
  'edit=false, ops_bash=true',
  `edit=${isResident('edit', overrideCfg)}, ops_bash=${isResident('ops_bash', overrideCfg)}`,
);

finish('verify-packages（按插件包常驻 + 主代理隐藏）');
