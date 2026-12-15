/**
 * scripts/verify-packages.mjs —— 按插件包常驻 + 主代理隐藏名单的纯逻辑自检。
 *
 * 这条验证证明什么：
 *   1. lib/packages.js 的常驻判定按**插件包**走：ops / 目标 / 团队 / 代码图谱 / 本插件
 *      这几个包的工具一律常驻，而且配置能覆盖默认名单；
 *   2. 不属于任何包的普通工具（edit / write / vault_run）**不常驻** ——
 *      它们要么被收起，要么走 tool_visibility_invoke 代理调用；
 *   3. 工具名到包名的归类是对的（packageOf）；**显示名统一是完整包名**（describePackage）：
 *      插件名一律显示完整包名（与插件市场列表一致，手写中文名表已删），
 *      没登记的包也如实给出完整包名，只有空输入才返回 null；
 *   4. 主代理隐藏名单恰好是 edit / write，提示文案同时给出「派子代理」与「代理调用」两条路。
 *   5. 官方包判定**按作者标识**（`@deepseek-ai/` 前缀）、**不靠名单**（t5）：
 *      改前判成官方的包一个都不掉标记；唯一收敛的是「裸名也认」那一层；
 *      文档里不再有「名单会过期、要手工更新」那套旧说法。
 *
 * 失败意味着什么：
 *   要么该常驻的被收起来了（模型凭空少一批工具，会话当场失去行动能力 —— 真机上发生过），
 *   要么不该常驻的常驻了（token 白花，v4 简化方案白做），
 *   要么官方包的判定又退回「抄来的名单」那份会过期的口径。
 *
 * 安全约束：
 *   只读 —— 不碰 ctx、不写任何文件、不联网。
 *   ★ 第 ⑳ 组会**只读**仓库自己的源码（lib/official-bundles.js）、README 与
 *     git 历史（取「改前」那版实现做前后对比），以及本机 profile 的
 *     node_modules 目录清单（只列名字，不读包内容）；读不到就跳过并说明。
 *
 * 退出码：0 = 全部通过；1 = 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  isResident,
  packageOf,
  describePackage,
  canonicalPackage,
  MAIN_AGENT_HIDDEN,
  hiddenToolHint,
} from '../lib/packages.js';

import {
  isOfficialPackage,
  OFFICIAL_AUTHOR_SCOPE,
} from '../lib/official-bundles.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const PROFILE_NM = path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules');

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

/* ---------- ⑪⑫ 包的显示名（2026-12-09 t1：统一显示完整包名，不再有中文名） ---------- */

const teamInfo = describePackage('dsh-agent-teams');
const subagentInfo = describePackage('dsh-native-team-shell');

check(
  '11. 团队两个包的显示名都是**完整包名**（与插件市场列表一致，不再有中文名）',
  teamInfo?.name === 'dsh-agent-teams' && subagentInfo?.name === 'dsh-native-team-shell'
    && !Object.prototype.hasOwnProperty.call(teamInfo || {}, 'zh')
    && !Object.prototype.hasOwnProperty.call(subagentInfo || {}, 'zh'),
  'name=dsh-agent-teams / dsh-native-team-shell，且两个对象都没有 zh 字段',
  `dsh-agent-teams=${JSON.stringify(teamInfo)}, dsh-native-team-shell=${JSON.stringify(subagentInfo)}`,
);

const unknownInfo = describePackage('不存在的包');
check(
  '12. 未登记的包也如实返回完整包名（不编中文名，也不再返回 null）',
  unknownInfo?.name === '不存在的包' && !Object.prototype.hasOwnProperty.call(unknownInfo || {}, 'zh'),
  'name=不存在的包，且没有 zh 字段',
  JSON.stringify(unknownInfo),
);

eq('12b. describePackage 对空输入返回 null（识别不出包名才返回 null）',
  describePackage(''), null);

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

/* ---------- ⑳ 官方包判定：按**作者标识**，不靠名单（2026-12-09，t5） ---------- */

/**
 * ★ 这一组回答四个问题：
 *   ① 判定**只认作者标识**（包名以 `@deepseek-ai/` 开头）—— 没有任何名单参与；
 *   ② 改前（名单口径）判成官方的包，新口径下**仍然是官方**（不丢标记）——
 *      唯一收敛的是「裸名也认」那一层（第三方同名裸包不再被误标成官方）；
 *   ③ **假包**（带 `@deepseek-ai/` 前缀但其实不是官方）会怎么判 —— 明确记下来；
 *   ④ 文档里不再有「名单会过期、要手工更新」那种旧说法。
 *
 * ★ 「改前」的实现**从 git 历史里取**（不在脚本里再抄一份名单）：
 *   抄一份就等于把那份会过期的名单留在仓库里 —— 那正是这次要删掉的东西。
 */

// ── ⑳-a 规则形状：只有「以 @deepseek-ai/ 开头」这一条 ──
const RULE_CASES = [
  ['@deepseek-ai/dsh-cua-bundle', true, '官方作者发布的包'],
  ['@deepseek-ai/dsh', true, '官方作者发布的包（宿主本体）'],
  ['  @deepseek-ai/dsh-x  ', true, '前后空白先 trim 再判'],
  ['dsh-cua-bundle', false, '裸名（去掉 scope 后的名字）不再算官方'],
  ['dsh-ops', false, '第三方包'],
  ['@nanmicoder/dsh-agent-teams', false, '第三方 scope'],
  ['@deepseek-ai', false, '只有 scope、没有斜杠 ⇒ 不是包名'],
  ['@deepseek-ai-extra/foo', false, '前缀必须一模一样'],
  ['x@deepseek-ai/foo', false, '前缀必须在开头'],
  ['', false, '空输入'],
  [null, false, 'null'],
];
const ruleWrong = RULE_CASES.filter(([name, want]) => isOfficialPackage(name) !== want);
eq(
  '⑳-a 判定只认「包名以 @deepseek-ai/ 开头」这一条（11 个形状用例全对）',
  ruleWrong.length,
  0,
);

// ── ⑳-b 假的「带 @deepseek-ai/ 前缀但不是官方」的包 ⇒ 明确记录它会怎么判 ──
const FAKE_OFFICIAL = '@deepseek-ai/dsh-not-really-official';
const fakeVerdict = isOfficialPackage(FAKE_OFFICIAL);
console.log(`      · 假包「${FAKE_OFFICIAL}」⇒ 判成${fakeVerdict ? '**官方**' : '非官方'}`
  + '（作者标识口径；npm 的 scope 是账号级受控的 ⇒ 第三方**发不出**这个前缀的包，'
  + '所以「带这个前缀」就等于「官方作者发布的」；真出现这种包说明账号本身出了问题）');
eq('⑳-b 假包（带 @deepseek-ai/ 前缀）的判定结果被明确记录为「官方」', fakeVerdict, true);

// ── ⑳-c 手写名单整体删掉了（模块导出 + 文件正文都不许再有）──
const officialSrc = fs.readFileSync(path.join(REPO, 'lib', 'official-bundles.js'), 'utf8');
const officialMod = await import('../lib/official-bundles.js');
const listExports = ['OPTIONAL_BUNDLES', 'ON_DEMAND_BUNDLES', 'OFFICIAL_BUNDLES', 'officialBundleKind'];
const stillExported = listExports.filter((name) => Object.prototype.hasOwnProperty.call(officialMod, name));
eq(
  '⑳-c 手写名单相关的导出**一个都不剩**（OPTIONAL_BUNDLES / ON_DEMAND_BUNDLES / OFFICIAL_BUNDLES / officialBundleKind）',
  stillExported.join(','),
  '',
);

// ── ⑳-d 改前 vs 改后：**逐包**对比（改前实现从 git 历史里取）──
let oldMod = null;
try {
  const oldSrc = execFileSync('git', ['show', 'HEAD:lib/official-bundles.js'], {
          windowsHide: true,cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  });
  // ★ 用 data: URL 载入 —— 不落临时文件（这条自检不写任何文件）。
  oldMod = await import('data:text/javascript;base64,' + Buffer.from(oldSrc, 'utf8').toString('base64'));
} catch {
  oldMod = null;
}

// ★ 2026-12-09（t8）：HEAD 现在**本身就是新口径**（「官方包判定改成按作者标识」那次改动已提交）
//   ⇒ `git show HEAD:...` 取到的是新实现，既没有旧名单（OFFICIAL_BUNDLES）也没有旧函数
//   （isOfficialBundle）。这不是「改后坏了」，而是**没有「改前」可比** ——
//   按下面那句「取不到改前版本 ⇒ 跳过」处理，不许在这里抛 TypeError。
if (oldMod && typeof oldMod.isOfficialBundle !== 'function' && !Array.isArray(oldMod.OFFICIAL_BUNDLES)) {
  oldMod = null;
}

if (!oldMod) {
  console.log('  [跳过] ⑳-d：git 历史里取不到「改前」那版实现（已提交）⇒ 没法做前后逐包对比');
} else {
  const oldList = Array.isArray(oldMod.OFFICIAL_BUNDLES) ? oldMod.OFFICIAL_BUNDLES : [];
  const oldJudge = (name) => oldMod.isOfficialBundle(name);

  // ① 改前名单里的每一个名字，新口径下**仍然是官方**（不丢标记）。
  const lost = oldList.filter((name) => oldJudge(name) && !isOfficialPackage(name));
  check(
    '⑳-d 改前（名单口径）判成官方的每一个包，新口径下**仍然是官方**（一个都不丢标记）',
    lost.length === 0,
    '0 个丢标记',
    lost.length ? lost.join('、') : `（改前 ${oldList.length} 个全部仍是官方）`,
  );

  // ② 唯一收敛的那一层：裸名（去掉 scope 之后的同名包）不再算官方。
  const bareNames = oldList.map((name) => (name.startsWith('@') ? name.split('/').slice(1).join('/') : name));
  const bareStillOfficial = bareNames.filter((name) => isOfficialPackage(name));
  check(
    '⑳-d 唯一收敛的一层：**裸名不再算官方**（第三方发布的同名裸包不会被误标成官方）',
    bareStillOfficial.length === 0,
    '0 个裸名仍算官方',
    bareStillOfficial.length ? bareStillOfficial.join('、') : `（${bareNames.length} 个裸名全部判成非官方）`,
  );

  // ③ 真机逐包对比：把本机装着的每一个包按改前/改后各判一次，**逐条报差异**。
  const installed = [];
  try {
    for (const entry of fs.readdirSync(PROFILE_NM, { withFileTypes: true })) {
      if (entry.name.startsWith('@')) {
        let inner = [];
        try { inner = fs.readdirSync(path.join(PROFILE_NM, entry.name), { withFileTypes: true }); } catch { continue; }
        for (const sub of inner) {
          if (sub.isDirectory() || sub.isSymbolicLink()) installed.push(`${entry.name}/${sub.name}`);
        }
      } else if (entry.isDirectory() || entry.isSymbolicLink()) {
        installed.push(entry.name);
      }
    }
  } catch {
    installed.length = 0;
  }
  if (!installed.length) {
    console.log('  [跳过] ⑳-d 逐包对比：本机读不到 profile 的 node_modules ⇒ 没有可比对的包');
  } else {
    const diffs = installed
      .map((name) => ({ name, old: oldJudge(name), neu: isOfficialPackage(name) }))
      .filter((d) => d.old !== d.neu);
    // ★ 每一处差异都必须能用**规则**解释：新判定 == 「以 @deepseek-ai/ 开头」。
    const unexplained = diffs.filter((d) => d.neu !== d.name.startsWith(OFFICIAL_AUTHOR_SCOPE));
    // ★ 而且**不许**出现「改前官方 → 改后非官方」（除了裸名那一层，上面已单独断言）。
    const dropped = diffs.filter((d) => d.old && !d.neu && !d.name.startsWith('@'));
    check(
      '⑳-d 真机逐包对比：每一处差异都能用「作者标识」这条规则解释（没有别的暗门）',
      unexplained.length === 0,
      '0 处解释不了',
      unexplained.length ? unexplained.map((d) => d.name).join('、') : `（${diffs.length} 处差异全部可解释）`,
    );
    check(
      '⑳-d 真机逐包对比：没有任何一个**改前判成官方**的包在新口径下掉标记（裸名那一层除外）',
      dropped.length === 0,
      '0 个掉标记',
      dropped.length ? dropped.map((d) => d.name).join('、') : '（没有）',
    );
    const gained = diffs.filter((d) => !d.old && d.neu);
    const lostList = diffs.filter((d) => d.old && !d.neu);
    console.log(`      · 本机 ${installed.length} 个包逐个对比：改前官方 ${installed.filter(oldJudge).length} 个`
      + ` → 改后官方 ${installed.filter(isOfficialPackage).length} 个`);
    console.log(`      · 差异 ${diffs.length} 处：`
      + `新增标记 ${gained.length} 个（都是带 @deepseek-ai/ 前缀的官方作者包：`
      + `${gained.slice(0, 6).map((d) => d.name).join('、')}${gained.length > 6 ? ' …' : ''}）`
      + `；掉标记 ${lostList.length} 个`
      + `（${lostList.length ? lostList.map((d) => d.name).join('、') : '没有'}）`);
  }
}

// ── ⑳-e 文档与**提示文案**口径：旧说法（名单会过期 / 要手工更新）不许再出现 ──
/**
 * ★ 扫哪些文件（**逐份**扫，命中就点名是哪一份、哪一个词）：
 *   · 两份 README（用户看得到的地方）；
 *   · docs/arch-review.md（模块地图 + 死代码清单）；
 *   · docs/package-names-verify.md（存着构建输出的真实样例）；
 *   · scripts/build-settings-client.mjs（构建时**打印**给用户看的那句话）。
 *
 * ★ 为什么连构建脚本一起扫：那句话是**每次构建都会打印**的 ——
 *   代码改成自动判断、打印还在说「名单会过期、要手工核对」，那是最容易被当成
 *   「还没改完」的一处。
 */
const DOC_STALE_PHRASES = [
  '官方组合包名单',            // 旧机制的名字（现在没有名单了）
  '名单会过期',                // 旧说法：这份名单会过期
  '名单是硬编码的',             // 旧说法：名单是硬编码的
  '随 DSH 升级可能过期',         // 旧说法：随升级会过期
  '需要时重新核对',              // 旧说法：要去手工核对名单
  '名单过期时红灯',              // 旧说法：自检靠名单过期来报警
  'OPTIONAL_BUNDLES',          // 旧名单的两个常量名
  'ON_DEMAND_BUNDLES',
  'this list goes',            // 旧说法（英文）：this list goes stale
  'How to add a new one',      // 旧说法：手工往名单里加一条
  '怎么加新的',                 // 旧说法（中文）：手工往名单里加一条
  'KNOWN_RUNTIME_PUBLISHERS',  // 旧机制的实现名（现在运行时读它自己的声明）
];
const DOCS = [
  path.join(REPO, 'README.md'),
  path.join(REPO, 'docs', 'README.zh.md'),
  path.join(REPO, 'docs', 'arch-review.md'),
  path.join(REPO, 'docs', 'package-names-verify.md'),
  path.join(REPO, 'scripts', 'build-settings-client.mjs'),
];
const docHits = [];
for (const file of DOCS) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
  for (const phrase of DOC_STALE_PHRASES) {
    if (text.includes(phrase)) docHits.push(path.basename(file) + ' ← ' + phrase);
  }
}
check(
  '⑳-e 文档与提示文案（README ×2 / arch-review / package-names-verify / 构建脚本）里'
    + '不再出现「名单会过期 / 要手工更新」那套旧说法',
  docHits.length === 0,
  '一处都不出现',
  docHits.length ? docHits.join('；') : '（一处都没有）',
);

// ★ 模块地图那一行必须与**真实导出**一致：既不列已删的，也不漏现有的。
{
  const archDoc = fs.readFileSync(path.join(REPO, 'docs', 'arch-review.md'), 'utf8');
  const row = archDoc.split('\n').find((l) => l.trim().startsWith('|') && l.includes('`lib/official-bundles.js`'));
  const listed = row
    ? [...row.split('|')[3].matchAll(/`([^`]+)`/g)].map((m) => m[1])
    : [];
  const real = Object.keys(officialMod).sort();
  const ghost = listed.filter((n) => !real.includes(n));
  const missing = real.filter((n) => !listed.includes(n));
  check(
    '⑳-e 模块地图里 lib/official-bundles.js 那一行的导出与**真实导出**完全一致（不列已删的、也不漏现有的）',
    ghost.length === 0 && missing.length === 0,
    '一一对应',
    `列了 ${listed.length} 个（${listed.join('、')}）｜真实 ${real.length} 个（${real.join('、')}）`
      + `${ghost.length ? '｜多列（已删）：' + ghost.join('、') : ''}${missing.length ? '｜漏列：' + missing.join('、') : ''}`,
  );
}
check(
  '⑳-e 文档里写的是**新机制**：按作者标识判断、不维护名单',
  DOCS.every((file) => {
    try {
      const text = fs.readFileSync(file, 'utf8');
      return text.includes('@deepseek-ai/') && /作者标识|author identifier/i.test(text);
    } catch {
      return false;
    }
  }),
  '两份文档都写了新机制',
  DOCS.map((file) => path.basename(file)).join('、'),
);

finish('verify-packages（按插件包常驻 + 主代理隐藏）');
