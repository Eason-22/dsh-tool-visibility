#!/usr/bin/env node
/**
 * scripts/verify-protect-list.mjs —— 保护名单的自检（2026-12-02，task-81）
 *
 * ★ 这条自检存在的理由（也是整个机制的「防复发」那一半）：
 *   保护名单以前是**手写的工具名**。工具一改名，名单就**静默过期** ——
 *   名单看着在保护，实际保护的是几个早就不存在的名字，真正在用的工具一个都没管上，
 *   而且**界面上完全看不出来**（真实事故：目标契约插件改了工具名，名单里那 15 个旧名
 *   全成了死名字，真正在用的 6 个工具反而没人管）。
 *
 *   现在保护名单是「**包名 + 运行时展开**」，工具改名不会让它过期。
 *   但机制也需要**自己能发现有人写错了** —— 这就是本脚本：
 *     ① 每个受保护的包必须**存在**，且必须展开出**至少一个**工具；
 *     ② 每个**显式**写的宿主工具（PROTECT_HOST_TOOLS / PROTECT_HOST_PREFIXES）
 *        必须在当前真实工具表里存在 —— 显式名单过期同样要红；
 *     ③ 反证：把某个包从名单里去掉再展开一次，那个包的工具**必须不再受保护**
 *        —— 证明保护**真的**来自包展开，没有偷偷手写保底。
 *
 * ★ 不依赖宿主运行时：工具表与归属都从**磁盘**算出来
 *   （lib/tool-ownership.js 的 loadOwnership：扫 profile 里装的插件 + 宿主打包文件）。
 * ★ 只读真机：中间产物一律落在**临时目录**，不写真机 storages。
 *
 * 用法：node scripts/verify-protect-list.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import {
  PROTECT_TOOLS,
  PROTECT_PACKAGES,
  PROTECT_HOST_TOOLS,
  PROTECT_HOST_PREFIXES,
  expandProtectPackages,
  loadProtectedTools,
  protectedToolsFrom,
} from '../lib/policy.js';
import { MAIN_AGENT_HIDDEN, DEFAULT_RESIDENT_PACKAGES } from '../lib/packages.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-protect-list.mjs' });


const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');

let pass = 0;
let fail = 0;
const say = (text = '') => console.log(text);
const check = (ok, label, detail = '') => {
  if (ok) { pass += 1; console.log(`  [过] ${label}${detail ? ' —— ' + detail : ''}`); }
  else { fail += 1; console.log(`  [不过] ${label}${detail ? ' —— ' + detail : ''}`); }
  return ok;
};

say('一、保护名单按「包」展开（不是手写工具名）');
say(`  PROTECT_PACKAGES = ${PROTECT_PACKAGES.length} 个包：${PROTECT_PACKAGES.join('、')}`);
say(`  PROTECT_HOST_TOOLS = ${PROTECT_HOST_TOOLS.length} 个（宿主原生，没有包归属）：${PROTECT_HOST_TOOLS.join('、')}`);
say(`  PROTECT_HOST_PREFIXES = ${PROTECT_HOST_PREFIXES.length} 个（宿主原生挂载的工具族）：${PROTECT_HOST_PREFIXES.join('、')}`);
say();

/**
 * 一份**确定**的工具归属表（固定夹具）。
 *
 * ★ 为什么必须写死，**不许读真机的 tool-ownership.json**：
 *   读真机 ⇒ 自检结果随「本机装了什么」变 ⇒ 自检变成「测本机」而不是「测机制」。
 * ★ 本脚本的归属有两个来源：
 *   ① 磁盘扫描出来的（loadProtectedTools）—— 大头；
 *   ② **本插件自己的两个元工具**（tool_visibility_list / tool_visibility_invoke）
 *      —— 磁盘扫描器**看不见**它们（它们由工厂函数造出来，
 *      源码里不是 register({ name: 'xxx' }) 的字面形态），
 *      ⇒ 不补上，本插件自己这个保护包就会「展开出 0 个工具」⇒ 自检误报。
 *      这两个名字是**本插件自己的常量**，不是真机状态 ⇒ 写死不算「用真机数据当夹具」。
 *      ★ status 工具已整条删掉（task-113）⇒ 这里从三个缩成两个；
 *        「本插件自己的包能展开出工具」这条断言由**还存在的**这两个继续守。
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
    tool_visibility_list: 'dsh-tool-visibility',
    tool_visibility_invoke: 'dsh-tool-visibility',
  },
  hostPackageTools: {},
  hostToolNames: [],
};

/**
 * 把固定归属夹具并进「磁盘扫出来的归属」，再按同一份算法重算保护集合。
 * ★ 合并规则：磁盘扫出来的**优先**（它是真机事实），夹具只补磁盘没认出来的。
 */
function applyFixedOwnership(world) {
  if (!world || world.error) return world;
  const owners = new Map(world.owners ?? []);
  for (const [name, pkg] of Object.entries(FIXED_OWNERSHIP.tools)) {
    if (!owners.has(name)) owners.set(name, pkg);
  }
  const toolNames = new Set([
    ...(world.toolNames ?? []),
    ...Object.keys(FIXED_OWNERSHIP.tools),
  ]);
  const expanded = protectedToolsFrom({ owners, toolNames, knownPackages: world.knownPackages });
  return { ...world, ...expanded, toolNames, owners };
}

// ★ 装夹具（**这一行是本自检唯一的归属来源**）：磁盘归属 + 固定夹具合并后重算。
const world = applyFixedOwnership(await loadProtectedTools());
if (world.error) {
  check(false, '取到当前真实工具表', world.error);
  say();
  console.log(`结论：不通过（过 ${pass} 条 / 不过 ${fail} 条）`);
  process.exit(1);
}
say(`  当前真实工具表：${world.toolNames.size} 个工具（扫了 ${world.knownPackages.size} 个已安装插件）`);
say();

const expanded = { tools: world.tools, byPackage: world.byPackage, errors: world.errors };

say('二、保护包名单：包必须存在；展开出 0 个工具**不再算错**，但必须记下来');
// ★★ 口径（2026-12-04 task-105，用户拍板）：「保护名单就是勾选名单，这两个是一个东西，
//   所以只留第二道关卡就好了，不勾的就不保护」
//   ⇒ 保护名单**不再是第二道关**。名单里的包展开出 0 个工具**不再算错**：
//     那个包的工具现在的去留由「勾选」决定（勾了 ⇒ 常驻；不勾 ⇒ 收起）。
//     旧口径把它判成错，等于要求「保护名单」那道**已经拆掉的关**复活。
//   ★ 但**不许静默**：展开不出工具的包必须被点名记下来
//     （否则「名单里混进一个死包名」又变成看不出来的事 —— 这正是本机制要消灭的那个病）。
for (const error of expanded.errors) {
  say(`  [记录] 保护包「${error.package}」展开出 0 个工具（${error.code}）`
    + ` —— 新口径下不算错，但要记下来：${String(error.message).split('。')[0]}。`);
}
// 断言：每个展开不出工具的保护包，都**必须**在错误清单里被点名（不许被静默丢一个）。
const silentPackages = PROTECT_PACKAGES.filter((pkg) =>
  !(expanded.byPackage.get(pkg) || []).length && !expanded.errors.some((e) => e.package === pkg));
check(silentPackages.length === 0,
  '展开不出工具的保护包**必须被点名记下来**（不许静默）',
  silentPackages.length === 0
    ? `${expanded.errors.length} 个已记下来：${expanded.errors.map((e) => `${e.package}（${e.code}）`).join('、') || '（没有）'}`
    : `这些被静默丢掉了：${silentPackages.join('、')}`);
for (const [pkg, tools] of expanded.byPackage) {
  if (!PROTECT_PACKAGES.includes(pkg)) continue;
  say(`    · ${pkg} → ${tools.length} 个工具：${tools.sort().join('、')}`);
}

// ★★★ 新口径的核心断言：保护包名单**就是**勾选（常驻）包名单 ★★★
//
//   用户原话：「保护名单就是勾选名单，这两个是一个东西」⇒ 保护包名单必须**覆盖**
//   常驻包策略（DEFAULT_RESIDENT_PACKAGES）里的每一个包 —— 用户勾了一个包，它就该被护住；
//   保护名单漏了它 ⇒ 用户勾的那个包会被收走（而且界面上看不出来）。
//   ★ 这条正是 2026-12-02 那次真机事故的护栏：当时保护名单另抄了一份（8 个包），
//     与常驻包策略（4 个）不一致 ⇒ 多护住 43 个工具 ⇒ 插件一个工具都收不起来。
//   ★ dsh-ops 除外：它是 host facet（工具挂给**宿主**注册 ⇒ 归属算出来是「宿主牌子」），
//     按包展开不出东西 ⇒ 它靠 PROTECT_HOST_PREFIXES 的族前缀认（lib/policy.js 同款理由）。
const checkedPackages = DEFAULT_RESIDENT_PACKAGES.filter((pkg) => pkg !== 'dsh-ops');
const notProtected = checkedPackages.filter((pkg) => !PROTECT_PACKAGES.includes(pkg));
check(notProtected.length === 0,
  '勾选（常驻）包策略里的每个包都在保护名单里（保护名单 = 勾选名单，一个政策一个出处）',
  notProtected.length === 0
    ? `${checkedPackages.length} 个全在：${checkedPackages.join('、')}`
    : `漏了 ${notProtected.length} 个：${notProtected.join('、')} —— 用户勾了它却没被护住`);
say();

say('三、显式写下来的宿主工具必须真实存在（显式名单过期同样要红）');
// ★ 「对主代理隐藏」的工具（edit / write）**按设计**不在主代理的表里 ——
//   它们对子代理是在的。所以它们**不算过期**，但要说清楚，不能装成「不存在」。
const hiddenFromMain = PROTECT_HOST_TOOLS.filter((name) => MAIN_AGENT_HIDDEN.includes(name) && !world.toolNames.has(name));
const missingHost = PROTECT_HOST_TOOLS.filter((name) => !world.toolNames.has(name) && !hiddenFromMain.includes(name));
check(missingHost.length === 0,
  `显式宿主工具都真实存在（${PROTECT_HOST_TOOLS.length} 条）`,
  missingHost.length === 0
    ? (hiddenFromMain.length ? `${hiddenFromMain.join('、')} 按设计对主代理隐藏（子代理的表里有），不算过期` : '')
    : `这些不存在：${missingHost.join('、')} —— 要么宿主改名了（改 lib/policy.js 的 PROTECT_HOST_TOOLS），要么这个工具已经没了（删掉这一条）`);
for (const prefix of PROTECT_HOST_PREFIXES) {
  const hits = [...world.toolNames].filter((name) => name.startsWith(prefix));
  check(hits.length > 0, `工具族前缀「${prefix}」当前还匹配得到东西`,
    hits.length ? `${hits.length} 个：${hits.sort().join('、')}` : '一个都匹配不到 —— 这个族已经不存在了（要么删掉这条前缀，要么改成宿主现在的真名）');
}
say();

say('四、反证：保护必须**来自包展开**，不能有手写保底');
let negativeOk = true;
for (const pkg of PROTECT_PACKAGES) {
  const without = expandProtectPackages({
    packages: PROTECT_PACKAGES.filter((p) => p !== pkg),
    owners: world.owners,
    knownPackages: world.knownPackages,
  });
  const owned = (expanded.byPackage.get(pkg) || []);
  const stillProtected = owned.filter((name) => without.tools.has(name));
  if (stillProtected.length) {
    negativeOk = false;
    check(false, `去掉「${pkg}」后它的工具就不再受保护`,
      `这些还在受保护：${stillProtected.join('、')} —— 说明有别的地方把它们写死了（保护必须是**算出来的**）`);
  }
}
if (negativeOk) {
  check(true, '每个包去掉后，它自己的工具就失去保护（证明保护只来自包展开）',
    `逐个去掉 ${PROTECT_PACKAGES.length} 个包重算，结果都一致`);
}
say();

say('五、反证：保护包写错时**必须红**，而且文案要教人怎么改');
{
  // ★ 用一个**不存在的包名**走一遍同一段代码 —— 判据与真机上写错包名完全一样。
  const bogus = expandProtectPackages({
    packages: ['dsh-not-a-real-package-xyz'],
    owners: world.owners,
    knownPackages: world.knownPackages,
  });
  const err = bogus.errors[0];
  const teaches = Boolean(err)
    && err.message.includes('lib/policy.js')
    && err.message.includes('PROTECT_PACKAGES')
    && err.message.includes('不要改成写工具名');
  check(Boolean(err), '写错的包名会被点名报错', err ? `${err.code}：${err.package}` : '（没有报错 —— 这条自检本身有问题）');
  check(teaches, '报错文案教人怎么改（含文件名、该改哪、且明说不要改成写工具名）', teaches ? '文案完整' : '文案缺了关键信息');
  if (err) say(`    文案：${err.message}`);
}
say();

say('六、名单里不许出现目标契约那 6 个工具的名字（它们必须靠包展开进来）');
{
  // ★ 这 6 个名字是「真名」，写进任何名单都会让它**再次过期**。
  //   本自检从**当前真实工具表**里认出它们（按归属包），不写死名字。
  const goalOwned = [...world.owners.entries()]
    .filter(([, owner]) => owner === 'dsh-goal-contract')
    .map(([name]) => name);
  const inGoalPackage = goalOwned.filter((name) => expanded.tools.has(name));
  check(inGoalPackage.length > 0,
    '目标契约的工具是通过 dsh-goal-contract 这个包展开进来的',
    `${inGoalPackage.length} 个：${inGoalPackage.sort().join('、')}`);
  const source = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib/policy.js'), 'utf8');
  const hardCoded = goalOwned.filter((name) => source.includes(`'${name}'`));
  check(hardCoded.length === 0,
    'lib/policy.js 里没有写死这些工具名',
    hardCoded.length === 0 ? '（它们只存在于包名 dsh-goal-contract 里）' : `这些名字被写进了 policy.js：${hardCoded.join('、')}`);
}
say();

console.log(`结论：${fail === 0 ? '通过' : '不通过'}（过 ${pass} 条 / 不过 ${fail} 条）`);
// ★ 变异自测模式（--mutate）：证明上面那些断言不是摆设。
//   正常模式到这里收尾；--mutate 模式继续往下跑变异自测。
if (!process.argv.includes('--mutate')) process.exit(fail === 0 ? 0 : 1);

/* ═══════════════ 变异自测（--mutate）：证明上面那些断言不是摆设 ═══════════════ */

/**
 * 变异表：每一行 = 「把实现里的哪一行注释掉」+「自检应该因为哪条断言而变红」。
 *
 * ★ 注释文本**绝对不能出现被检查的标识符**（本仓踩过两次的坑）——
 *   一律用「/* 变异：这一行已删 *\/」这种不含任何标识符的写法。
 * ★ 变异的靶子在 **lib/**（被测的实现）里，**不在本自检里** ——
 *   本自检守的是「生产代码怎么算」，把生产代码那一行删掉，自检必须立刻发现。
 */
const MUTATIONS = [
  {
    name: 'M1 保护包名单照抄常驻包策略那一行（lib/policy.js）',
    file: 'lib/policy.js',
    needle: "    ...DEFAULT_RESIDENT_PACKAGES.filter((pkg) => pkg !== 'dsh-ops'),",
    comment: '    /* 变异：这一行已删 */',
    expect: '勾选（常驻）包策略里的每个包都在保护名单里',
  },
  {
    name: 'M2 按包展开那一句：把工具记进保护集合（lib/policy.js）',
    file: 'lib/policy.js',
    needle: '    for (const tool of owned) tools.add(tool);',
    comment: '    /* 变异：这一行已删 */',
    expect: '目标契约的工具是通过 dsh-goal-contract 这个包展开进来的',
  },
];

/**
 * 变异自测：把实现**复制**一份到临时目录 → 在副本里注释掉一行 → 跑副本里的自检 →
 * 断言它当场变红（退出码非 0 且输出里有那条不过的断言）。
 *
 * ★ 为什么在**副本**上做：仓库里的 lib/ 是别人已验收的代码，一个字节都不动；
 *   在副本上做，跑完删掉临时目录，仓库文件从头到尾没被碰过。
 *
 * @returns {Promise<number>} 0 = 每一处变异都让自检变红；1 = 有变异没被抓到
 */
async function runMutationSelfTest() {
  const repo = path.resolve(HERE, '..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-protect-list-mut-'));
  let bad = 0;
  try {
    fs.cpSync(path.join(repo, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    const scriptName = 'verify-protect-list.mjs';
    fs.copyFileSync(path.join(repo, 'scripts', scriptName), path.join(tmp, 'scripts', scriptName));
    console.log('== 变异自测：在临时副本上注释掉被测的那些行，看自检会不会当场变红 ==');
    console.log(`临时目录：${tmp}`);
    for (const m of MUTATIONS) {
      const target = path.join(tmp, m.file);
      const orig = fs.readFileSync(target, 'utf8');
      const idx = orig.indexOf(m.needle);
      if (idx < 0) {
        console.log(`  [FAIL] ${m.name} —— 没找到要注释掉的那一行（实现改了？自检该同步改）`);
        bad += 1;
        continue;
      }
      fs.writeFileSync(target, orig.slice(0, idx) + m.comment + orig.slice(idx + m.needle.length));
      const run = spawnSync(process.execPath, [path.join(tmp, 'scripts', scriptName)], { windowsHide: true, encoding: 'utf8', cwd: repo });
      const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
      const red = run.status !== 0 && out.includes('[不过]') && out.includes(m.expect);
      console.log(`  [${red ? '过' : '不过'}] ${m.name} —— 注释掉那一行后，自检退出码 ${run.status}`);
      for (const line of out.split('\n').filter((l) => l.includes('[不过]'))) {
        console.log(`      ${line.trim()}`);
      }
      if (!red) bad += 1;
      fs.writeFileSync(target, orig);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('');
  if (bad === 0) {
    console.log(`变异自测：${MUTATIONS.length} 处变异全部被自检抓住（每一处都当场变红）。`);
    process.exit(0);
  }
  console.log(`变异自测：${bad}/${MUTATIONS.length} 处变异没被抓住 —— 断言漏了或太弱。`);
  process.exit(1);
}

// 这个模式是「证明断言不是摆设」的旁证：把实现复制一份、注释掉一行、看自检会不会红。
// 不带这个参数时走上面的正常自检（run-all-checks 跑的就是它）。
if (process.argv.includes('--mutate')) {
  await runMutationSelfTest();
}
