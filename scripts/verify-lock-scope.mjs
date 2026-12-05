#!/usr/bin/env node
/**
 * scripts/verify-lock-scope.mjs —— 「锁死范围」的自检（2026-12-05 task-36）。
 *
 * 这条验证证明什么（用户原话：只有本插件自己的 dynamic_tools_* 才锁死不可取消，
 * 其它工具一律用户可取消）：
 *   ① **只有 dynamic_tools_* 锁死**：
 *      - 本插件自己的元工具 isLockedTool === true；
 *      - 官方协作工具那 9 个 isLockedTool === false（**可以取消**）；
 *      - lib/packages.js 的 HOST_BUILTIN_TOOLS 里**不再有** alwaysResident
 *        （表里不再声明「锁死」，锁只剩 SELF_TOOL_NAME_PREFIX 一条路）。
 *   ② 那 9 个官方协作工具**默认常驻**（isResident === true）**但可取消**
 *      （用户存了别的名单 ⇒ 它们不再被强制常驻 ⇒ 取消了就不常驻）。
 *   ③ **不许按包加**：DEFAULT_RESIDENT_PACKAGES 里**没有** dsh-native-team-shell
 *      （按包加会把 agent_teams_* 与 native_team_* 一起拖成常驻 ＝ 改了常驻语义）。
 *   ④ agent_teams_* / native_team_* 的常驻状态**没被这次改动改变**：
 *      点名那 9 个官方工具**不会**把它们带进来。
 *
 * ★ 根因（已查实，不要重新怀疑）：
 *   2026-12-03 的提交 df6a85d 给这 9 个加了 alwaysResident: true。
 *   那个字段干的是**两件事**：① 始终常驻；② 在设置页里**锁死（取消不了）**。
 *   目标只是 ①（别让「改前常驻的」被收起来），实现手段顺手把 ② 也做了
 *   ⇒ 剥夺了用户取消它们的权利。
 *
 * ★ 为什么这里断言的是**行为**、不是「某一行代码长什么样」：
 *   锁的判定实现在 lib/settings-page.js 的 isLockedTool，常驻的判定实现在
 *   lib/packages.js 的 isResident —— 两条都是**真判定**，自检直接问它们。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import {
  DEFAULT_RESIDENT_PACKAGES,
  DEFAULT_RESIDENT_TOOLS,
  HOST_BUILTIN_TOOLS,
  SELF_TOOL_NAME_PREFIX,
  isResident,
} from '../lib/packages.js';
import { isLockedTool } from '../lib/settings-page.js';

/* ═══════════════ 名单（逐个列出来，不写「等等」） ═══════════════ */

/**
 * 官方协作工具那 9 个（df6a85d 之前是「默认勾选、可取消」，那次被错做成「锁死」）。
 * 归属包：dsh-native-team-shell。
 */
const OFFICIAL_TEAM_TOOLS = Object.freeze([
  'subagent',
  'subagent_fork',
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
  'send_message',
  'wait_agent',
  'list_agents',
]);

/** 这 9 个的归属包（归属还得靠它 —— 锁死与否跟归属无关）。 */
const TEAM_SHELL_PACKAGE = 'dsh-native-team-shell';

/** 本插件自己的元工具（**唯一**该锁死的一类：收了就没有「把工具取回来」的通路）。 */
const SELF_TOOLS = Object.freeze([
  'dynamic_tools_invoke',
  'dynamic_tools_list',
  'dynamic_tools_search',
  'dynamic_tools_status',
]);

/**
 * 团队那两族（改前改后都应该是「非常驻」）：
 *   agent_teams_* → dsh-agent-teams；native_team_* → dsh-native-team-shell。
 */
const TEAM_FAMILY_TOOLS = Object.freeze([
  { name: 'agent_teams_status', owner: 'dsh-agent-teams' },
  { name: 'agent_teams_create_task', owner: 'dsh-agent-teams' },
  { name: 'agent_teams_send_message', owner: 'dsh-agent-teams' },
  { name: 'native_team_brief', owner: TEAM_SHELL_PACKAGE },
  { name: 'native_team_ping', owner: TEAM_SHELL_PACKAGE },
  { name: 'native_team_roles', owner: TEAM_SHELL_PACKAGE },
  { name: 'native_team_resolve', owner: TEAM_SHELL_PACKAGE },
  { name: 'native_team_dispatch', owner: TEAM_SHELL_PACKAGE },
]);

/* ═══════════════ 断言小工具：失败时必须点名是哪一条没过 ═══════════════ */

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
  console.log(`  [FAIL] ${text}`);
  return false;
}

function printSection(title) {
  console.log(`\n${title}`);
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

/* ═══════════════ ① 只有 dynamic_tools_* 锁死 ═══════════════ */

printSection('① 锁死：只有本插件自己的 dynamic_tools_*');

check(
  '锁死的那把钥匙还是 dynamic_tools_ 前缀',
  SELF_TOOL_NAME_PREFIX === 'dynamic_tools_',
  "'dynamic_tools_'",
  JSON.stringify(SELF_TOOL_NAME_PREFIX),
);

for (const name of SELF_TOOLS) {
  check(
    `本插件元工具 ${name} 锁死（取消不了）`,
    isLockedTool(name, 'dsh-dynamic-tools') === true,
    'locked === true',
    `locked === ${String(isLockedTool(name, 'dsh-dynamic-tools'))}`,
  );
}

for (const name of OFFICIAL_TEAM_TOOLS) {
  const locked = isLockedTool(name, TEAM_SHELL_PACKAGE);
  check(
    `官方协作工具 ${name} **不锁死**（用户能取消）`,
    locked === false,
    'locked === false',
    `locked === ${String(locked)}`,
  );
}

/* ★ 表里**不再声明** alwaysResident —— 那才是 df6a85d 留下的锁死入口。 */
const stillDeclared = Object.keys(HOST_BUILTIN_TOOLS)
  .filter((name) => HOST_BUILTIN_TOOLS[name] && HOST_BUILTIN_TOOLS[name].alwaysResident);
check(
  'HOST_BUILTIN_TOOLS 里没有任何一条还声明 alwaysResident',
  stillDeclared.length === 0,
  '0 条',
  `${stillDeclared.length} 条（${stillDeclared.join(', ') || '无'}）`,
);

/* ★ 归属必须还在（锁不锁与归属无关，归属还得靠 pkg）。 */
for (const name of OFFICIAL_TEAM_TOOLS) {
  const entry = HOST_BUILTIN_TOOLS[name];
  check(
    `${name} 的归属还在（pkg === ${TEAM_SHELL_PACKAGE}）`,
    !!entry && entry.pkg === TEAM_SHELL_PACKAGE,
    TEAM_SHELL_PACKAGE,
    JSON.stringify(entry ?? null),
  );
}

/* ═══════════════ ② 那 9 个：默认常驻，但可取消 ═══════════════ */

printSection('② 官方协作工具那 9 个：默认勾选（常驻），但用户能取消');

for (const name of OFFICIAL_TEAM_TOOLS) {
  check(
    `${name} 在 DEFAULT_RESIDENT_TOOLS 里（默认勾选，逐个点名）`,
    DEFAULT_RESIDENT_TOOLS.includes(name),
    '名单里有',
    '名单里没有',
  );
}

for (const name of OFFICIAL_TEAM_TOOLS) {
  const resident = isResident(name, {});
  check(
    `${name} 默认常驻（没存过勾选配置 ⇒ isResident 为 true）`,
    resident === true,
    'isResident === true',
    `isResident === ${String(resident)}`,
  );
}

for (const name of OFFICIAL_TEAM_TOOLS) {
  const resident = isResident(name, { residentTools: ['ask_user_question'], residentPackages: [] });
  check(
    `${name} 可取消（用户存了别的名单 ⇒ 不再被强制常驻）`,
    resident === false,
    'isResident === false',
    `isResident === ${String(resident)}`,
  );
}

for (const name of OFFICIAL_TEAM_TOOLS) {
  const resident = isResident(name, { residentTools: [name], residentPackages: [] });
  check(
    `${name} 被点名要留时确实常驻（点名仍然有效）`,
    resident === true,
    'isResident === true',
    `isResident === ${String(resident)}`,
  );
}

/* ═══════════════ ③ 不许按包加 ═══════════════ */

printSection('③ 不许按包加（按包加会把团队那两族一起拖成常驻）');

check(
  `DEFAULT_RESIDENT_PACKAGES 里没有 ${TEAM_SHELL_PACKAGE}`,
  !DEFAULT_RESIDENT_PACKAGES.includes(TEAM_SHELL_PACKAGE),
  '不在这份名单里',
  DEFAULT_RESIDENT_PACKAGES.join(', '),
);

check(
  'DEFAULT_RESIDENT_PACKAGES 里没有 dsh-agent-teams',
  !DEFAULT_RESIDENT_PACKAGES.includes('dsh-agent-teams'),
  '不在这份名单里',
  DEFAULT_RESIDENT_PACKAGES.join(', '),
);

const packageLikeInTools = DEFAULT_RESIDENT_TOOLS.filter(
  (name) => name.startsWith('dsh-') || name.includes('.'),
);
check(
  'DEFAULT_RESIDENT_TOOLS 里没有包名（只放工具名）',
  packageLikeInTools.length === 0,
  '0 条',
  `${packageLikeInTools.length} 条（${packageLikeInTools.join(', ') || '无'}）`,
);

const teamFamilyInTools = DEFAULT_RESIDENT_TOOLS.filter(
  (name) => name.startsWith('agent_teams_') || name.startsWith('native_team_'),
);
check(
  'DEFAULT_RESIDENT_TOOLS 里没有 agent_teams_* / native_team_*',
  teamFamilyInTools.length === 0,
  '0 条',
  `${teamFamilyInTools.length} 条（${teamFamilyInTools.join(', ') || '无'}）`,
);

/* ═══════════════ ④ 团队那两族的常驻状态没被改 ═══════════════ */

printSection('④ agent_teams_* / native_team_*：常驻状态没被这次改动改变');

for (const { name, owner } of TEAM_FAMILY_TOOLS) {
  const resident = isResident(name, {
    residentTools: [...OFFICIAL_TEAM_TOOLS],
    residentPackages: [],
  });
  check(
    `${name} 不会因为「点名那 9 个官方工具」而变成常驻`,
    resident === false,
    'isResident === false',
    `isResident === ${String(resident)}`,
  );
}

for (const { name, owner } of TEAM_FAMILY_TOOLS) {
  const locked = isLockedTool(name, owner);
  check(
    `${name} 不锁死`,
    locked === false,
    'locked === false',
    `locked === ${String(locked)}`,
  );
}

for (const { name } of TEAM_FAMILY_TOOLS) {
  check(
    `${name} 不在 DEFAULT_RESIDENT_TOOLS 里`,
    !DEFAULT_RESIDENT_TOOLS.includes(name),
    '名单里没有',
    '名单里没有',
  );
}

finish('verify-lock-scope');
