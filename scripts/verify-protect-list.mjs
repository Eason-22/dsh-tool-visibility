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

import {
  PROTECT_TOOLS,
  PROTECT_PACKAGES,
  PROTECT_HOST_TOOLS,
  PROTECT_HOST_PREFIXES,
  expandProtectPackages,
  loadProtectedTools,
} from '../lib/policy.js';
import { MAIN_AGENT_HIDDEN } from '../lib/packages.js';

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

const world = await loadProtectedTools();
if (world.error) {
  check(false, '取到当前真实工具表', world.error);
  say();
  console.log(`结论：不通过（过 ${pass} 条 / 不过 ${fail} 条）`);
  process.exit(1);
}
say(`  当前真实工具表：${world.toolNames.size} 个工具（扫了 ${world.packages} 个已安装插件）`);
say();

const expanded = { tools: world.tools, byPackage: world.byPackage, errors: world.errors };

say('二、每个受保护的包都必须存在、且展开出至少一个工具');
for (const error of expanded.errors) {
  check(false, `保护包「${error.package}」`, error.message);
}
if (!expanded.errors.length) {
  check(true, '全部保护包都对得上', `${PROTECT_PACKAGES.length} 个包，展开出 ${expanded.tools.size} 个受保护工具`);
}
for (const [pkg, tools] of expanded.byPackage) {
  if (!PROTECT_PACKAGES.includes(pkg)) continue;
  say(`    · ${pkg} → ${tools.length} 个工具：${tools.sort().join('、')}`);
}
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
process.exit(fail === 0 ? 0 : 1);
