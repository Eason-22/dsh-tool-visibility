#!/usr/bin/env node
/**
 * scripts/verify-host-compat.mjs —— 宿主 0.4.0 线兼容守卫（0.4.0-alpha.1/.2/.3、0.4.0-rc.1 与 0.4.0 正式版矩阵、客户端清单与旧点号、历史脚本清理、运行时、设置页包标题口径、文档口径；离线、确定性）。
 *
 * 事实基线（2026-12-26 回修第 2 轮按宿主真实口径重写）：
 *   宿主在 @deepseek-ai/dsh-app-boot 的 src/plugin-compatibility.ts 里判定 engines.dsh：
 *     semver.satisfies(runtimeVersion, range, { includePrerelease: true })
 *   该文件在已发布的 0.3.0-rc.5、0.4.0-alpha.1、0.4.0-alpha.2 三个包里逐字节相同。
 *   所以本守卫的自建匹配器实现的是 includePrerelease: true 的口径（预发布按优先级直接比较），
 *   不是 node-semver 的默认口径。按真实口径：
 *     · 0.1.7 的旧三段声明本来就放行 0.4.0-alpha.1 / alpha.2（以及全部 0.4.0 预发布），
 *       它的问题是过窄：拒绝 0.4.0 正式版与后续 0.4.x；
 *     · 上一版草稿的 `>=0.4.0-alpha.1 <0.5.0` 上界在宿主口径下会放行 0.5.0-alpha.1；
 *     · 0.1.8 采用队长批准的保守范围：0.2.2 / 0.2.3 两线原样，0.3.x 段收紧为
 *       `>=0.3.0-0 <0.4.0-0`，新增 `>=0.4.0-alpha.1 <0.4.1-0`。
 *
 * 它守住五组事实：
 *   ① 版本声明矩阵（宿主口径 includePrerelease: true）：旧声明的真实放行/拒绝、草稿上界的反例、
 *      收紧后的 0.3.x 段与新段各自单独的结果、0.1.8 整张放行/拒绝矩阵。
 *   ② 浏览器客户端 inject 仍声明旧式点号子服务名 `remote.pluginInventory`：
 *      alpha.1/alpha.2 的 Cordis（4.2.2-alpha.3 / alpha.4）仍静默把旧点号规范化成冒号；
 *      0.3.x 的 Cordis 4.2.1 只认点号 ⇒ 本版不许偷换成冒号写法。
 *      同时守住客户端清单（package.json 的 dsh.client.inject）：旧设置包
 *      `@deepseek-ai/dsh-client-ui-settings-plugins` 早已被宿主删除（0.2.2-rc.3 升级说明已移除，
 *      真实 0.4.0-rc.1 安装里不存在该包），0.1.8 的过期声明已清理，清单里不得再出现它；
 *      实际使用的四个客户端注入包（ui-slots / locale / ui-settings / api-remotes）必须保留。
 *      守卫自带纯内存变异自检（把旧名加回清单副本 ⇒ 同一条禁令必须报违规）；另有临时副本上的
 *      整脚本变异演练作为验收证据，真仓与真实 profile 一个字都不写。
 *      ②-c 同步守住清理结果：会写回旧声明且写死主仓路径的历史一次性脚本 scripts/fix-client-inject.cjs
 *      必须不存在；scripts/verify-no-local-paths.mjs 不得再引用它，它的 LEGACY-SCRATCH 白名单例外已移除
 *      （其余 18 条白名单保留）。
 *   ③ 运行时源码对 0.4.0-alpha.2 三类变更的「不受影响」事实（读 lib/*.js 源码，去注释后检测）：
 *      插件服务注入只有 ['tools']，不访问 ctx.setTimeout / ctx.timer / std:timer；
 *      全部 ctx.on(...) 调用都没有第三参；运行时代码不创建代理（无 agentLoop / agents.create 等）。
 *   ④ 文档口径精确锚定（不是关键词出现就算数）：
 *      - README.md / docs/README.zh.md 的顶部宿主支持段落必须包含指定的原句（宿主口径、旧声明本来就放行、
 *        声明过窄、隔离无头装载烟测的已做事实与「仅无头/无 UI、未做完整真机验收」边界），并用否定断言
 *        禁止任何「已在真机验证」或「完整真机/界面验收已通过」类措辞；
 *      - docs/upgrade-host-0.4.0.md §1 必须写明真实口径与「旧声明本来就放行 alpha」，旧表格行不得回退；
 *        §3 影响矩阵的 Cordis 行必须同时含「**保留旧式点号写法**，不改 `remote:pluginInventory`」原文；
 *        §5「已经做的 / 没有做的」两个小节分别锚定具体条目：已经做的必须写明「本版 lib 改动属于新工具
 *        默认收起修复、0.4.0-alpha 兼容项本身不改运行时」并记录隔离无头装载烟测（两 alpha 加载成功、
 *        8 个注册全部 ok、无 LLM 凭据/无 Web 设置页交互、restrictApplied=0）；没有做的第一条必须是
 *        「未做完整真机 / 界面 / 收窄 / 代理全链路验收」，且不得把烟测写成完整真机验收或已验完整功能；
 *      - docs/platform-matrix.md 必须写明 2026-12-26 / 0.1.8，两行 0.4.0-alpha 如实分层：
 *        加载列记「隔离无头装载烟测通过（仅启动加载/注册…不是完整真机验收）」，收窄列与 UI 列仍为「未验」
 *        （无 LLM 凭据故 restrictApplied=0/agentsSeen=0；无头、无 Web/设置页交互）；
 *      - README.md / docs/README.zh.md / docs/upgrade-host-0.4.0.md / docs/platform-matrix.md 不得出现旧口径
 *        （only the 0.3.x line / 只支持 0.3.x 线 / 不到 0.4.0 等）；
 *      - CHANGELOG.md 顶部 0.1.8 完整中文段 + 英文段，覆盖宿主兼容（含 includePrerelease / 新上界）与本次修复，
 *        且不含旧的错误叙事；回归/变异断言数字必须为最终实证值「新增 116 条 / 基线 46 条 / 最终 162 条」
 *        （t13/t16 三轮根因返工后的实际输出：162 项全部兑现、HEAD 基线 46），中英文一致，任何旧值
 *        （如 72 / 118 / 150 或与 162−46 不符的表述）必红；保存信号与竞态的用户口径也必须两段都写明：
 *        只有真正保存了工具常驻名单才按用户名单定档；只改开关键或打开/刷新页面不会误取消待定；
 *        自动补记途中用户保存则整批在途补记作废、不覆盖用户刚保存的名单。
 *      - t4（2026-12-27）新增锚点：
 *        · 设置页包标题新口径：README 中英文只写「有统计时 N 个工具 · 已勾 n · 已勾合计 K 次调用，
 *          无统计时只到已勾 n」，不再显示整组总调用次数；旧模板（M calls / M 次调用）出现即红；
 *        · 宿主事实：本机实际安装并运行的是 DSH 0.4.0-rc.1（候选版，不是 0.4.0 正式版；用户所说的 0.4.0），
 *          boot.json / runtime.json 读数（version=0.1.8、restrictApplied=41、denyCount=189、keptCount=38、
 *          agentsInstalled=6 等）；engines.dsh 不变，矩阵接受 alpha.1/.2/.3、rc.1 与 0.4.0 正式版，
 *          拒绝 0.4.1 预发布及所有 0.5；alpha.1/.2 仅隔离无头装载、alpha.3 未单独启动、rc.1 为当前
 *          真机加载环境、0.4.0 正式版仅矩阵可接受未安装；集成后重载与网页端最终点验由队长收尾；
 *        · 旧点号 remote.pluginInventory 是 0.3 兼容需要且 rc.1 仍接受，属未来迁移风险不是当前故障；
 *        · 客户端清单不再声明已被宿主删除的旧设置客户端包；会写回它的脚本与白名单例外已删除；
 *        · CHANGELOG 0.1.8 中英两段补本轮三项合并内容与「尚未推送远端的合并补丁、仍为 0.1.8」；
 *        · 新增实测记录 docs/measurements/2026-12-27-0.1.8-宿主0.4与包标题简化.md 及索引。
 *      - t11（2026-12-27）新增 ⑤ 插件图标资源守卫：
 *        · 仓库根 icon.svg = 用户选定的方案9「工具箱 + 对勾」彩色母版（36×36、透明底、自包含、≤256 KiB）：
 *          根 xmlns/width=36/height=36/viewBox="0 0 36 36"；仅白名单标签（无 script/style/text/image/foreignObject 等）；
 *          无事件处理器/内联 style/href/外部 url()/javascript:/整画布底板；保留 title/desc；
 *          两个渐变 id（tv-tb-body / tv-tb-gold）、蓝箱暖金勾配色与提手/圆角箱体/箱口线/对勾/两颗铆钉几何都在；
 *        · package.json 无 BOM、可解析、version 仍 0.1.8；exports["./icon"] === "./icon.svg"，files 含 icon.svg
 *          且原有打包项保留；同时保留 ② 的旧式点号服务键、②-b 的旧设置包清理与 ②-c 的旧脚本删除断言；
 *        · 纯内存变异自检覆盖：删导出/改指向/files 漏项；注入 script/style/text/image/href/外链 url()/整画布底板、
 *          超 256 KiB、改小尺寸、改渐变 id、对勾几何换成旧滑杆路径。
 *        · 设置页导航图标（createNavIcon）回退旧双滑杆由 scripts/verify-settings-newtool-ui.mjs ⑬ 守卫。
 *
 * 为什么不用 npm 的 semver 包：本脚本必须离线确定性运行、不装包不联网；自建匹配器只覆盖本仓
 * engines.dsh 用到的语法（比较符 + 空格合取 + || 析取）。开发时已用 node-semver 7.8.5 按
 * **同一口径** `{ includePrerelease: true }` 对过下面整张矩阵。
 *
 * 用法：node scripts/verify-host-compat.mjs
 * 退出码：0 = 全部断言通过；1 = 有断言未兑现（或读取失败）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

let passed = 0;
const failures = [];

function check(label, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  [PASS] ${label}${detail ? ' —— ' + detail : ''}`);
  } else {
    failures.push(label);
    console.log(`  [FAIL] ${label}${detail ? ' —— ' + detail : ''}`);
  }
}

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function readOptional(rel) {
  try { return readText(rel); } catch { return null; }
}

/* ───────────────────────── semver：解析、比较、范围匹配（无依赖，宿主口径） ───────────────────────── */

const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function parseSemver(input) {
  const m = SEMVER_RE.exec(String(input).trim());
  if (!m) throw new Error(`不是合法的 semver 版本：${input}`);
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

function comparePrereleaseIdentifier(a, b) {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) return Math.sign(Number(a) - Number(b));
  if (aNumeric) return -1;
  if (bNumeric) return 1;
  return a === b ? 0 : (a < b ? -1 : 1);
}

/** semver 优先级比较（build metadata 不参与）。返回 -1 / 0 / 1。 */
function compareSemver(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  const ap = a.prerelease;
  const bp = b.prerelease;
  if (ap.length === 0 && bp.length === 0) return 0;
  if (ap.length === 0) return 1;   // 正式版 > 同号预发布版
  if (bp.length === 0) return -1;
  const len = Math.max(ap.length, bp.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= ap.length) return -1;
    if (i >= bp.length) return 1;
    const c = comparePrereleaseIdentifier(ap[i], bp[i]);
    if (c !== 0) return c;
  }
  return 0;
}

const COMPARATOR_RE = /^(<=|>=|<|>|=)?\s*(.+)$/;

function parseComparatorSet(alternative) {
  return alternative.trim().split(/\s+/).filter(Boolean).map((token) => {
    const m = COMPARATOR_RE.exec(token);
    if (!m) throw new Error(`不支持的 semver 比较符：${token}`);
    return { op: m[1] || '=', version: parseSemver(m[2]) };
  });
}

function comparatorHolds(version, comparator) {
  const cmp = compareSemver(version, comparator.version);
  switch (comparator.op) {
    case '>': return cmp > 0;
    case '>=': return cmp >= 0;
    case '<': return cmp < 0;
    case '<=': return cmp <= 0;
    case '=': return cmp === 0;
    default: throw new Error(`不支持的 semver 比较符：${comparator.op}`);
  }
}

/**
 * 宿主真实口径的 semver.satisfies 等价实现（{ includePrerelease: true }）：
 * 预发布版本按优先级直接参与比较，不套用默认口径里的「同一 major.minor.patch 才放行预发布」限制。
 * 范围只支持本仓 engines.dsh 用到的语法：比较符 + 空格合取 + `||` 析取。
 */
function satisfiesHost(versionText, rangeText) {
  const version = parseSemver(versionText);
  const alternatives = String(rangeText).split('||').map((part) => part.trim()).filter(Boolean);
  for (const alternative of alternatives) {
    const set = parseComparatorSet(alternative);
    if (set.every((comparator) => comparatorHolds(version, comparator))) return true;
  }
  return false;
}

/* ───────────────────────── ① 版本声明：宿主口径 includePrerelease: true 的真实矩阵 ───────────────────────── */

// 0.1.7 真实发布过的旧三段声明（原样照抄，用于对照）。
const OLD_DECLARED_RANGE = '>=0.2.2-0 <0.3.0 || >=0.2.3-0 <0.3.0 || >=0.3.0-0 <0.4.0';
// 队长批准的 0.1.8 保守范围：旧两线原样，0.3.x 段上界收紧，新段只覆盖已批准的 0.4.0 线。
// ★ 完整的新范围字面量不在本文件里拼接成一行（verify-route-admit ⑧.1 要求原值全仓只在 package.json 出现）。
const TIGHTENED_THIRD_SEGMENT = '>=0.3.0-0 <0.4.0-0';
const APPROVED_NEW_SEGMENT = '>=0.4.0-alpha.1 <0.4.1-0';
const EXPECTED_DECLARED_RANGE = `>=0.2.2-0 <0.3.0 || >=0.2.3-0 <0.3.0 || ${TIGHTENED_THIRD_SEGMENT} || ${APPROVED_NEW_SEGMENT}`;
// 上一版草稿用过的上界（反例，证明不能用它）。
const NAIVE_DRAFT_RANGE = `${OLD_DECLARED_RANGE} || >=0.4.0-alpha.1 <0.5.0`;
const EXPECTED_VERSION = '0.1.8';

console.log('== ① 版本声明：宿主口径 includePrerelease: true 下的旧声明 / 草稿反例 / 0.1.8 矩阵 ==');

let pkg = null;
try {
  pkg = JSON.parse(readText('package.json'));
} catch (error) {
  check('读得到并解析得了 package.json', false, String(error?.message ?? error));
}
const declaredRange = typeof pkg?.engines?.dsh === 'string' ? pkg.engines.dsh : '';

check('package.json 的 version 是 0.1.8', pkg?.version === EXPECTED_VERSION, `实际 ${JSON.stringify(pkg?.version)}`);
check(
  'engines.dsh 是批准的保守范围：0.2.2/0.2.3 两线原样 + 0.3.x 段收紧为 >=0.3.0-0 <0.4.0-0 + 新段 >=0.4.0-alpha.1 <0.4.1-0',
  declaredRange === EXPECTED_DECLARED_RANGE,
  `实际 ${JSON.stringify(declaredRange)}`,
);
check('engines.node 仍是 >=24.9.0（未误删旧宿主声明）', pkg?.engines?.node === '>=24.9.0', `实际 ${JSON.stringify(pkg?.engines?.node)}`);

// —— 第一层：0.1.7 旧声明在宿主口径下的真实结果 ——
const OLD_ACCEPTED = [
  ['0.2.2-0', '0.2.2 线预发布起点'],
  ['0.2.2-rc.1', '0.2.2 预发布'],
  ['0.2.2', '0.2.2 正式版'],
  ['0.2.3-alpha.1', '0.2.3 预发布（第二段存在的原因）'],
  ['0.2.9', '0.2.x 正式版'],
  ['0.3.0-0', '0.3.x 预发布起点'],
  ['0.3.0-rc.5', '0.3.x 线桌面宿主（历史）'],
  ['0.3.0', '0.3.0 正式版'],
  ['0.3.9', '0.3.x 正式版'],
  ['0.4.0-0', '0.4.0 优先级最低的预发布'],
  ['0.4.0-alpha.0', '比 alpha.1 更早的 0.4.0 预发布'],
  ['0.4.0-alpha.1', '旧第三段顺带放行的 alpha.1'],
  ['0.4.0-alpha.2', '旧第三段顺带放行的 alpha.2'],
  ['0.4.0-alpha.3', '旧第三段顺带放行的 alpha.3'],
  ['0.4.0-rc.1', '0.4.0 候选版（本机当前真机加载环境，不是正式版）'],
];
for (const [version, why] of OLD_ACCEPTED) {
  const actual = satisfiesHost(version, OLD_DECLARED_RANGE);
  check(`旧声明（0.1.7）按宿主口径本来就放行 ${version}（${why}）`, actual === true, `satisfies=${actual}`);
}
const OLD_REJECTED = [
  ['0.2.1', '0.2.2 之前的老宿主'],
  ['0.4.0', '0.4.0 正式版 —— 旧声明的真正缺口'],
  ['0.4.1-alpha.0', '0.4.1 预发布'],
  ['0.4.1-alpha.1', '0.4.1 预发布'],
  ['0.4.1', '0.4.1 正式版'],
  ['0.5.0-alpha.1', '0.5.0 预发布'],
  ['0.5.0', '0.5.0 正式版'],
];
for (const [version, why] of OLD_REJECTED) {
  const actual = satisfiesHost(version, OLD_DECLARED_RANGE);
  check(`旧声明（0.1.7）按宿主口径拒绝 ${version}（${why}）`, actual === false, `satisfies=${actual}`);
}
check('旧声明的问题被定性为「声明过窄 → 0.4.0 正式版/后续 0.4.x 装不上」，不是挡住了两个 alpha',
  satisfiesHost('0.4.0-alpha.1', OLD_DECLARED_RANGE) === true
  && satisfiesHost('0.4.0-alpha.2', OLD_DECLARED_RANGE) === true
  && satisfiesHost('0.4.0', OLD_DECLARED_RANGE) === false
  && satisfiesHost('0.4.1', OLD_DECLARED_RANGE) === false);

// —— 第二层：旧第三段单独就放行全部 0.4.0 预发布（证明确实是「旧段顺带接受」）——
for (const version of ['0.4.0-0', '0.4.0-alpha.0', '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-alpha.3', '0.4.0-rc.1']) {
  const actual = satisfiesHost(version, '>=0.3.0-0 <0.4.0');
  check(`旧第三段 \`>=0.3.0-0 <0.4.0\` 单独就放行 ${version}（0.4.0 预发布被旧段顺带接受）`, actual === true, `satisfies=${actual}`);
}
check('旧第三段 \`>=0.3.0-0 <0.4.0\` 单独拒绝 0.4.0 正式版', satisfiesHost('0.4.0', '>=0.3.0-0 <0.4.0') === false);
check('旧第三段 \`>=0.3.0-0 <0.4.0\` 单独拒绝 0.4.1-alpha.1', satisfiesHost('0.4.1-alpha.1', '>=0.3.0-0 <0.4.0') === false);

// —— 第三层：草稿上界的反例（宿主口径下会放行 0.5.0 预发布 / 0.4.1 预发布）——
check('反例：草稿上界 `<0.5.0` 在宿主口径下会放行 0.5.0-alpha.1（已废弃，不能再用）',
  satisfiesHost('0.5.0-alpha.1', NAIVE_DRAFT_RANGE) === true);
check('反例：草稿上界 `<0.5.0` 在宿主口径下也会放行 0.4.1-alpha.1',
  satisfiesHost('0.4.1-alpha.1', NAIVE_DRAFT_RANGE) === true);

// —— 第四层：收紧后的 0.3.x 段与新段各自单独的结果 ——
for (const version of ['0.3.0-0', '0.3.0-rc.5', '0.3.0', '0.3.9']) {
  const actual = satisfiesHost(version, TIGHTENED_THIRD_SEGMENT);
  check(`收紧后的 0.3.x 段 \`>=0.3.0-0 <0.4.0-0\` 仍放行 ${version}`, actual === true, `satisfies=${actual}`);
}
for (const version of ['0.4.0-0', '0.4.0-alpha.0', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0']) {
  const actual = satisfiesHost(version, TIGHTENED_THIRD_SEGMENT);
  check(`收紧后的 0.3.x 段单独拒绝 ${version}（旧段不再顺带接受 0.4.0 预发布，也不接受 0.4.0 正式版）`, actual === false, `satisfies=${actual}`);
}
const NEW_SEGMENT_EXPECT = [
  ['0.4.0-0', false, '优先级最低的 0.4.0 预发布，低于新段下界'],
  ['0.4.0-alpha.0', false, '早于 alpha.1 的预发布被新段下界拒绝'],
  ['0.4.0-alpha.1', true, '已核实的 alpha.1'],
  ['0.4.0-alpha.2', true, '已核实的 alpha.2'],
  ['0.4.0-alpha.3', true, '已批准的 alpha.3（未单独启动，只核对版本矩阵）'],
  ['0.4.0-rc.1', true, '0.4.0 候选版（本机当前真机加载环境）'],
  ['0.4.0', true, '0.4.0 正式版（仅矩阵可接受，本机未安装）'],
  ['0.4.1-alpha.0', false, '0.4.1 预发布被上界 <0.4.1-0 拒绝'],
  ['0.4.1-alpha.1', false, '0.4.1 预发布被上界 <0.4.1-0 拒绝'],
  ['0.4.1-rc.1', false, '0.4.1 候选版被上界 <0.4.1-0 拒绝'],
  ['0.4.1', false, '0.4.1 正式版不在已批准范围'],
  ['0.5.0-0', false, '0.5.0 最低预发布也被拒绝'],
  ['0.5.0-alpha.0', false, '0.5.0 预发布被拒绝'],
  ['0.5.0-alpha.1', false, '0.5.0 预发布被拒绝'],
  ['0.5.0-rc.1', false, '0.5.0 候选版被拒绝'],
  ['0.5.0', false, '0.5.0 正式版被拒绝'],
];
for (const [version, expected, why] of NEW_SEGMENT_EXPECT) {
  const actual = satisfiesHost(version, APPROVED_NEW_SEGMENT);
  check(`新段 \`${APPROVED_NEW_SEGMENT}\` 单独${expected ? '放行' : '拒绝'} ${version}（${why}）`, actual === expected, `satisfies=${actual}`);
}

// —— 第五层：0.1.8 整条声明（package.json 现读）的放行 / 拒绝矩阵 ——
const ACCEPTED = [
  ['0.2.2-0', '0.2.2 线预发布起点'],
  ['0.2.2-rc.1', '0.2.2 预发布'],
  ['0.2.2', '0.2.2 正式版'],
  ['0.2.3-alpha.1', '0.2.3 预发布（第二段存在的原因）'],
  ['0.2.9', '0.2.x 正式版'],
  ['0.3.0-0', '0.3.x 预发布起点'],
  ['0.3.0-rc.5', '0.3.x 线桌面宿主（历史）'],
  ['0.3.0', '0.3.0 正式版'],
  ['0.3.9', '0.3.x 正式版'],
  ['0.4.0-alpha.1', '本次新增支持的 alpha.1（仅隔离无头装载烟测）'],
  ['0.4.0-alpha.2', '本次新增支持的 alpha.2（仅隔离无头装载烟测）'],
  ['0.4.0-alpha.3', '已批准支持的 alpha.3（未单独启动，只核对版本矩阵）'],
  ['0.4.0-rc.1', '本机当前真机加载环境（候选版，不是正式版；用户所说的 0.4.0）'],
  ['0.4.0', '0.4.0 正式版（仅矩阵可接受，本机未安装；旧声明拒绝、新声明放行）'],
];
for (const [version, why] of ACCEPTED) {
  const actual = satisfiesHost(version, declaredRange);
  const matchesApproved = satisfiesHost(version, EXPECTED_DECLARED_RANGE);
  check(`0.1.8 放行 ${version}（${why}）`, actual === true && matchesApproved === true, `package.json=${actual} 期望范围=${matchesApproved}`);
}

const REJECTED = [
  ['0.2.1', '0.2.2 之前的老宿主'],
  ['0.4.0-0', '0.4.0 最低预发布（旧声明曾顺带放行，0.1.8 不再放行）'],
  ['0.4.0-alpha.0', '早于 alpha.1 的 0.4.0 预发布（旧声明曾顺带放行，0.1.8 不再放行）'],
  ['0.4.1-alpha.0', '0.4.1 预发布'],
  ['0.4.1-alpha.1', '0.4.1 预发布（草稿 <0.5.0 会误放）'],
  ['0.4.1-rc.1', '0.4.1 候选版（上界 <0.4.1-0 必须拒绝）'],
  ['0.4.1', '0.4.1 正式版（不在已批准范围）'],
  ['0.5.0-0', '0.5.0 最低预发布'],
  ['0.5.0-alpha.0', '0.5.0 预发布'],
  ['0.5.0-alpha.1', '下一主线的预发布，必须拒绝'],
  ['0.5.0-rc.1', '0.5.0 候选版（必须拒绝）'],
  ['0.5.0', '下一主线的正式版，必须拒绝'],
];
for (const [version, why] of REJECTED) {
  const actual = satisfiesHost(version, declaredRange);
  const matchesApproved = satisfiesHost(version, EXPECTED_DECLARED_RANGE);
  check(`0.1.8 拒绝 ${version}（${why}）`, actual === false && matchesApproved === false, `package.json=${actual} 期望范围=${matchesApproved}`);
}

// —— 第六层：t4 汇总断言（把「矩阵接受哪些、拒绝哪些」钉成一张可一眼核对的清单）——
const REQUIRED_ACCEPTED_040 = ['0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-alpha.3', '0.4.0-rc.1', '0.4.0'];
check(
  't4 版本矩阵汇总：0.4.0 线接受 alpha.1 / alpha.2 / alpha.3 / rc.1 / 0.4.0 正式版（package.json 现读与期望范围一致）',
  REQUIRED_ACCEPTED_040.every((version) => satisfiesHost(version, declaredRange) === true && satisfiesHost(version, EXPECTED_DECLARED_RANGE) === true),
  REQUIRED_ACCEPTED_040.map((version) => `${version}=${satisfiesHost(version, declaredRange)}`).join(' '),
);
const REQUIRED_REJECTED_040 = ['0.4.1-alpha.0', '0.4.1-alpha.1', '0.4.1-rc.1', '0.4.1', '0.5.0-0', '0.5.0-alpha.0', '0.5.0-alpha.1', '0.5.0-rc.1', '0.5.0'];
check(
  't4 版本矩阵汇总：拒绝 0.4.1 预发布/候选版/正式版与所有 0.5（含 0.5.0-rc.1）',
  REQUIRED_REJECTED_040.every((version) => satisfiesHost(version, declaredRange) === false && satisfiesHost(version, EXPECTED_DECLARED_RANGE) === false),
  REQUIRED_REJECTED_040.map((version) => `${version}=${satisfiesHost(version, declaredRange)}`).join(' '),
);
// 变异自检：把上界放宽成 <0.5.0（放 0.5 进来的典型改法）时，同一条汇总判据必须报出违规版本（守卫有牙）。
const laxRange = declaredRange.replace('<0.4.1-0', '<0.5.0');
const laxViolations = REQUIRED_REJECTED_040.filter((version) => satisfiesHost(version, laxRange) !== false);
check(
  't4 版本矩阵变异自检：把上界放宽为 <0.5.0 后，同一张拒绝清单会抓出 0.4.1 预发布与 0.5 预发布被误放行（守卫有牙）',
  laxRange !== declaredRange && laxViolations.includes('0.5.0-alpha.1') && laxViolations.includes('0.4.1-alpha.1') && laxViolations.includes('0.5.0-rc.1'),
  `被误放行：${JSON.stringify(laxViolations)}`,
);

/* ───────────────────────── JS 源码扫描工具（只读，去注释后检测） ───────────────────────── */

/**
 * 把 JS 源码里的注释替换成空格（换行保留），字符串 / 模板串 / 正则字面量原样保留。
 * 只用于「去注释后看可执行代码里有没有某种调用」，不执行任何输入。
 */
function stripJsComments(src) {
  const n = src.length;
  let out = '';
  let i = 0;
  let state = 'code'; // code | line | block | str
  let quote = '';
  let lastSig = '';
  let lastWord = '';
  let wordBuf = '';
  const REGEX_PREV_CHARS = new Set(['=', '(', '[', '{', ',', ';', ':', '!', '&', '|', '?', '%', '^', '<', '>', '}']);
  const REGEX_PREV_WORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'case', 'do', 'else', 'yield', 'await', 'throw']);
  const regexAllowed = () => lastSig === '' || REGEX_PREV_CHARS.has(lastSig) || REGEX_PREV_WORDS.has(lastWord);

  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (state === 'code') {
      if (c === '/' && d === '/') { state = 'line'; out += '  '; i += 2; continue; }
      if (c === '/' && d === '*') { state = 'block'; out += '  '; i += 2; continue; }
      if (c === "'" || c === '"' || c === '`') { state = 'str'; quote = c; out += c; i += 1; lastSig = c; lastWord = ''; wordBuf = ''; continue; }
      if (c === '/' && regexAllowed()) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        for (; j < n; j += 1) {
          const ch = src[j];
          if (ch === '\\') { j += 1; continue; }
          if (ch === '\n') break;
          if (inClass) { if (ch === ']') inClass = false; continue; }
          if (ch === '[') { inClass = true; continue; }
          if (ch === '/') { closed = true; break; }
        }
        if (closed) {
          j += 1;
          while (j < n && /[A-Za-z]/.test(src[j])) j += 1;
          out += src.slice(i, j);
          lastSig = src[j - 1];
          lastWord = '';
          wordBuf = '';
          i = j;
          continue;
        }
      }
      out += c;
      if (/[A-Za-z0-9_$]/.test(c)) {
        wordBuf += c;
        lastSig = c;
      } else {
        if (!/\s/.test(c)) lastSig = c;
        if (wordBuf) { lastWord = wordBuf; wordBuf = ''; }
      }
      i += 1;
      continue;
    }
    if (state === 'line') {
      if (c === '\n') { out += '\n'; state = 'code'; } else { out += ' '; }
      i += 1;
      continue;
    }
    if (state === 'block') {
      if (c === '*' && d === '/') { out += '  '; state = 'code'; i += 2; } else { out += (c === '\n' ? '\n' : ' '); i += 1; }
      continue;
    }
    // state === 'str'
    out += c;
    if (c === '\\') { out += src[i + 1] ?? ''; i += 2; continue; }
    if (c === quote) { state = 'code'; lastSig = quote; lastWord = ''; wordBuf = ''; }
    i += 1;
  }
  return out;
}

/** 解析形如 ['a', "b", `c`] 的纯字符串数组字面量。 */
function parseStringArrayLiteral(literal) {
  const inner = literal.trim().replace(/^\[/, '').replace(/\]$/, '');
  if (inner.trim() === '') return [];
  const out = [];
  const re = /\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*(,|$)/gy;
  let consumed = 0;
  let m;
  while ((m = re.exec(inner)) !== null) {
    consumed = re.lastIndex;
    out.push(m[2]);
    if (m[3] === '') break;
  }
  if (inner.slice(consumed).trim() !== '') throw new Error(`数组字面量里有多余内容：${inner.slice(consumed)}`);
  return out;
}

/** 找出代码里所有 `ctx.on(...)` 调用，返回每个调用的顶层实参文本。 */
function extractCtxOnCalls(code) {
  const calls = [];
  const re = /\bctx\s*\.\s*on\s*\(/g;
  let m;
  while ((m = re.exec(code)) !== null) {
    const args = [];
    const stack = ['('];
    let argStart = re.lastIndex;
    let i = re.lastIndex;
    let quote = null;
    for (; i < code.length && stack.length > 0; i += 1) {
      const c = code[i];
      if (quote) {
        if (c === '\\') { i += 1; continue; }
        if (c === quote) quote = null;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
      if (c === '(' || c === '[' || c === '{') { stack.push(c); continue; }
      if (c === ')' || c === ']' || c === '}') {
        stack.pop();
        if (stack.length === 0) { args.push(code.slice(argStart, i).trim()); break; }
        continue;
      }
      if (c === ',' && stack.length === 1) { args.push(code.slice(argStart, i).trim()); argStart = i + 1; }
    }
    calls.push({ args, end: i });
    re.lastIndex = i;
  }
  return calls;
}

/* ───────────────────────── ② 浏览器客户端 inject：保留旧式点号子服务名 ───────────────────────── */

console.log('');
console.log('== ② 浏览器客户端 inject：仍声明旧式点号 remote.pluginInventory，不是仅新式冒号 ==');

const settingsPageSrc = readText('lib/settings-page.js');
// 去注释后再找：文件头注释里举例写着 `inject: [...]`，不能把它当成第二个声明。
const settingsPageCode = stripJsComments(settingsPageSrc);
const injectLiterals = [...settingsPageCode.matchAll(/\binject\s*:\s*(\[[^\]]*\])/g)].map((m) => m[1]);
let clientInject = [];
let injectParseError = null;
try {
  check('lib/settings-page.js 里恰好有一个数组字面量 inject（客户端插件的服务声明）', injectLiterals.length === 1, `找到 ${injectLiterals.length} 个`);
  if (injectLiterals.length === 1) clientInject = parseStringArrayLiteral(injectLiterals[0]);
} catch (error) {
  injectParseError = String(error?.message ?? error);
  clientInject = [];
}
if (injectParseError) check('客户端 inject 数组字面量解析得了', false, injectParseError);

const EXPECTED_CLIENT_INJECT = ['slots', 'locale', 'configForms', 'remote', 'remote.pluginInventory'];
check(
  '客户端 inject 逐项等于 [slots, locale, configForms, remote, remote.pluginInventory]',
  JSON.stringify(clientInject) === JSON.stringify(EXPECTED_CLIENT_INJECT),
  JSON.stringify(clientInject),
);
check("客户端 inject 仍含旧式点号子服务名 'remote.pluginInventory'", clientInject.includes('remote.pluginInventory'), JSON.stringify(clientInject));
check("客户端 inject 仍含基础服务 'remote'（子服务名的另一半）", clientInject.includes('remote'));
check("客户端 inject 不含仅新式冒号键 'remote:pluginInventory'", !clientInject.includes('remote:pluginInventory'));
check('客户端 inject 里没有任何带冒号的服务键（0.3.x Cordis 4.2.1 只认点号）', clientInject.every((entry) => !entry.includes(':')), JSON.stringify(clientInject.filter((entry) => entry.includes(':'))));

/* ───────────────────────── ②-b 客户端清单（package.json 的 dsh.client.inject）：已被宿主删除的旧设置包不得回流 ───────────────────────── */

/*
 * 历史说明（为什么这里专门点名一个「不能出现」的包，而不是只做一次清理）：
 *   · `@deepseek-ai/dsh-client-ui-settings-plugins` 是宿主 0.2.x 时代的设置页插件包；按宿主 0.2.2-rc.3
 *     的升级说明，该包早已被宿主删除，真实 0.4.0-rc.1 安装里已不存在它。
 *   · 本插件 0.1.8 的 package.json 曾长期保留这条过期声明（0.3 旧清单的遗留，不是运行时实际依赖：
 *     设置页的槽位/表单/远端取数分别由 lib/settings-page.js 的 inject（slots / locale / configForms /
 *     remote / remote.pluginInventory）与下面四个真实客户端包承担）。
 *   · 清理只从 package.json 的 dsh.client.inject 删掉这一个旧包名；lib/settings-page.js 里的旧式点号
 *     服务键写法保持不动（0.3.x 需要、0.4.0-rc.1 仍兼容，见上文 ②）。version 仍为 0.1.8，engines.dsh 不变。
 *   · 光删一次不够：用同一个判定函数做变异自检 —— 把旧名加回清单副本，禁令必须报违规；否则这条检查就是摆设。
 */

const OBSOLETE_CLIENT_INJECT_PACKAGE = '@deepseek-ai/dsh-client-ui-settings-plugins';
// 实际仍在使用的四个客户端注入包（按 package.json 现值的逐项顺序）；被删的旧包之外，少一个都不行。
const EXPECTED_CLIENT_MANIFEST_INJECT = [
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-locale',
  '@deepseek-ai/dsh-client-ui-settings',
  '@deepseek-ai/dsh-api-remotes',
];

/**
 * 客户端清单禁令：返回 dsh.client.inject 里违规的条目。
 * 清单不是数组本身也算违规（返回一条说明），免得 package.json 写坏时这条检查静默变绿。
 */
function obsoleteClientInjectViolations(manifest) {
  const list = manifest?.dsh?.client?.inject;
  if (!Array.isArray(list)) return ['dsh.client.inject 不是数组'];
  return list.filter((entry) => entry === OBSOLETE_CLIENT_INJECT_PACKAGE);
}

const manifestClientInject = pkg?.dsh?.client?.inject;
const manifestInjectViolations = obsoleteClientInjectViolations(pkg);
check(
  'package.json 的 dsh.client.inject 是字符串数组',
  Array.isArray(manifestClientInject) && manifestClientInject.every((entry) => typeof entry === 'string'),
  JSON.stringify(manifestClientInject),
);
check(
  'package.json 的客户端 inject 清单逐项等于实际使用的四个客户端包 [ui-slots, locale, ui-settings, api-remotes]',
  Array.isArray(manifestClientInject) && JSON.stringify(manifestClientInject) === JSON.stringify(EXPECTED_CLIENT_MANIFEST_INJECT),
  JSON.stringify(manifestClientInject),
);
check(
  `package.json 的客户端 inject 清单不含已被宿主删除的旧设置包 ${OBSOLETE_CLIENT_INJECT_PACKAGE}`,
  manifestInjectViolations.length === 0,
  `违规项：${JSON.stringify(manifestInjectViolations)}`,
);
for (const dependency of EXPECTED_CLIENT_MANIFEST_INJECT) {
  check(
    `package.json 的客户端 inject 清单仍保留实际依赖 ${dependency}`,
    Array.isArray(manifestClientInject) && manifestClientInject.includes(dependency),
    JSON.stringify(manifestClientInject),
  );
}
// 纯内存变异自检：把已删除的旧名加回清单的副本（三种常见回流的写法都试），同一条禁令必须变红。
const manifestInjectMutations = {
  '追加到末尾': [...EXPECTED_CLIENT_MANIFEST_INJECT, OBSOLETE_CLIENT_INJECT_PACKAGE],
  '插到开头': [OBSOLETE_CLIENT_INJECT_PACKAGE, ...EXPECTED_CLIENT_MANIFEST_INJECT],
  '替换掉 ui-settings': EXPECTED_CLIENT_MANIFEST_INJECT.map((entry) => (entry === '@deepseek-ai/dsh-client-ui-settings' ? OBSOLETE_CLIENT_INJECT_PACKAGE : entry)),
};
for (const [how, list] of Object.entries(manifestInjectMutations)) {
  const violations = obsoleteClientInjectViolations({ dsh: { client: { inject: list } } });
  check(
    `变异自检（${how}）：把已删除的旧设置包加回清单副本时，禁令必须报违规（守卫有牙）`,
    violations.length === 1 && violations[0] === OBSOLETE_CLIENT_INJECT_PACKAGE,
    `违规项：${JSON.stringify(violations)}`,
  );
}
check(
  '变异自检对照：四个真实使用的客户端包都保留时，同一条禁令不报违规（不是一律报红）',
  obsoleteClientInjectViolations({ dsh: { client: { inject: [...EXPECTED_CLIENT_MANIFEST_INJECT] } } }).length === 0,
);

/* ───────────────────────── ②-c 历史一次性脚本与本地路径白名单例外：不得回流 ───────────────────────── */

/*
 * t3 清掉旧设置客户端包声明后，历史一次性脚本 scripts/fix-client-inject.cjs 仍会把它 push 回 package.json
 * （还硬编码主仓绝对路径）；t10 删除了该脚本，并移除 scripts/verify-no-local-paths.mjs 里给它的 LEGACY-SCRATCH
 * 白名单例外。这里把清理结果钉住：脚本不存在、本地路径守卫不再引用它/旧包名，否则回退必红。
 */
const FIX_CLIENT_INJECT_SCRIPT = 'scripts/fix-client-inject.cjs';
check(
  `会写回旧设置客户端包且写死主仓路径的历史一次性脚本 ${FIX_CLIENT_INJECT_SCRIPT} 已删除（不得回流）`,
  !fs.existsSync(path.join(ROOT, FIX_CLIENT_INJECT_SCRIPT)),
  fs.existsSync(path.join(ROOT, FIX_CLIENT_INJECT_SCRIPT)) ? '脚本仍在' : '不存在',
);
const noLocalPathsSrc = readOptional('scripts/verify-no-local-paths.mjs');
check('scripts/verify-no-local-paths.mjs 存在（本地路径守卫在）', typeof noLocalPathsSrc === 'string' && noLocalPathsSrc.length > 0);
check(
  'scripts/verify-no-local-paths.mjs 不再引用 fix-client-inject（它的 LEGACY-SCRATCH 白名单例外已随脚本删除）',
  typeof noLocalPathsSrc === 'string' && !noLocalPathsSrc.includes('fix-client-inject'),
  typeof noLocalPathsSrc === 'string' ? (noLocalPathsSrc.match(/[^\n]*fix-client-inject[^\n]*/g) ?? []).join(' | ') : '读不到',
);
check(
  `scripts/verify-no-local-paths.mjs 不再残留旧设置客户端包名 ${OBSOLETE_CLIENT_INJECT_PACKAGE} 的白名单豁免`,
  typeof noLocalPathsSrc === 'string' && !noLocalPathsSrc.includes(OBSOLETE_CLIENT_INJECT_PACKAGE),
);
check(
  'scripts/verify-no-local-paths.mjs 的白名单条目仍然保留（t10 后其余 18 条原样；守卫没有借清理之名把整张白名单删空）',
  typeof noLocalPathsSrc === 'string' && (noLocalPathsSrc.match(/marker:\s*'/g) ?? []).length >= 18,
  typeof noLocalPathsSrc === 'string' ? `${(noLocalPathsSrc.match(/marker:\s*'/g) ?? []).length} 条白名单 marker` : '读不到',
);

/* ───────────────────────── ③ 运行时源码：alpha.2 三类变更不受影响 ───────────────────────── */

console.log('');
console.log('== ③ 运行时源码（去注释后）：无宿主 timer 注入、ctx.on 无第三参、不创建代理 ==');

const runtimeFiles = fs.readdirSync(path.join(ROOT, 'lib'))
  .filter((name) => /\.(?:js|mjs|cjs)$/.test(name) && name !== 'client.js')
  .sort();
const runtimeSources = runtimeFiles.map((name) => ({ name, code: stripJsComments(readText(`lib/${name}`)) }));
check('扫描到 lib/ 下的运行时源码文件', runtimeSources.length > 0, runtimeFiles.join(', '));

const indexCode = runtimeSources.find((entry) => entry.name === 'index.js')?.code ?? '';
const injectMatch = /export\s+const\s+inject\s*=\s*(\[[^\]]*\])/.exec(indexCode);
let runtimeInject = null;
try {
  runtimeInject = injectMatch ? parseStringArrayLiteral(injectMatch[1]) : null;
} catch {
  runtimeInject = null;
}
check(
  "lib/index.js 的服务注入只有 ['tools']（没有 timer / agents / agentLoop 宿主服务）",
  JSON.stringify(runtimeInject) === JSON.stringify(['tools']),
  `实际 ${JSON.stringify(runtimeInject)}`,
);

function findHits(pattern) {
  const hits = [];
  for (const { name, code } of runtimeSources) {
    const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
    let m;
    while ((m = re.exec(code)) !== null) {
      const line = code.slice(0, m.index).split('\n').length;
      hits.push(`${name}:${line}:${m[0]}`);
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }
  return hits;
}

const TIMER_PATTERNS = [
  /\bstd:timer\b/,
  /\bctx\s*(?:\?\.|\.)\s*(?:setTimeout|setInterval|clearTimeout|clearInterval|timer)\b/,
  /\bctx\s*\[\s*['"]timer['"]\s*\]/,
  /\boptionalService\s*\(\s*ctx\s*,\s*['"](?:timer|std:timer)['"]\s*\)/,
];
const timerHits = TIMER_PATTERNS.flatMap((pattern) => findHits(pattern));
check('可执行代码里没有 std:timer / ctx.setTimeout / ctx.timer / optionalService(ctx,timer)（不受 std:timer 变更影响）', timerHits.length === 0, timerHits.length ? timerHits.join(' | ') : `扫了 ${runtimeSources.length} 个文件，0 命中`);

const AGENT_PATTERNS = [
  /\bagentLoop\b/,
  /\bctx\s*(?:\?\.|\.)\s*agents\s*(?:\?\.|\.)\s*(?:create|spawn|fork)\b/,
  /\boptionalService\s*\(\s*ctx\s*,\s*['"]agentLoop['"]\s*\)/,
];
const agentHits = AGENT_PATTERNS.flatMap((pattern) => findHits(pattern));
check('可执行代码里没有 agentLoop / agents.create / agents.spawn / agents.fork（不创建代理，不受 agentLoop.create 变更影响）', agentHits.length === 0, agentHits.length ? agentHits.join(' | ') : `扫了 ${runtimeSources.length} 个文件，0 命中`);

const onCalls = runtimeSources.flatMap(({ name, code }) => extractCtxOnCalls(code).map((call) => ({ name, ...call })));
check('检测到 ctx.on(...) 调用（不是空集导致的假绿）', onCalls.length >= 1, `${onCalls.length} 个：${onCalls.map((call) => call.args[0]).join(' / ')}`);
const onShapeProblems = onCalls.filter((call) => call.args.length !== 2 || !/^(['"])(?:\\.|(?!\1).)*\1$/.test(call.args[0] ?? ''));
check(
  '全部 ctx.on(...) 调用恰好两个实参（事件名 + 监听器），没有第三参、更没有布尔第三参（不受事件选项变更影响）',
  onCalls.length >= 1 && onShapeProblems.length === 0,
  onShapeProblems.length
    ? onShapeProblems.map((call) => `${call.name}: 实参 ${call.args.length} 个（${call.args[0] ?? ''}）`).join(' | ')
    : onCalls.map((call) => `${call.name}: ${call.args[0]}`).join(' / '),
);

/* ───────────────────────── ④ 文档口径：精确锚定到原句原文 ───────────────────────── */

console.log('');
console.log('== ④ 文档口径：版本一致、事实记录精确锚定、否定断言禁止把未验证写成已验 ==');

const readme = readOptional('README.md') ?? '';
const readmeZh = readOptional('docs/README.zh.md') ?? '';
const upgradeDoc = readOptional('docs/upgrade-host-0.4.0.md') ?? '';
const platformMatrix = readOptional('docs/platform-matrix.md') ?? '';
const changelog = readOptional('CHANGELOG.md') ?? '';
check('README.md / docs/README.zh.md / docs/platform-matrix.md / docs/upgrade-host-0.4.0.md / CHANGELOG.md 全部存在且非空',
  [readme, readmeZh, platformMatrix, upgradeDoc, changelog].every((text) => text.trim().length > 0));

/** 取以 `startWith` 开头、到下一个空行（或文件尾）的整段。 */
function topParagraph(text, startWith) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(startWith));
  if (start < 0) return null;
  const out = [lines[start]];
  for (let i = start + 1; i < lines.length && lines[i].trim() !== ''; i += 1) out.push(lines[i]);
  return out.join('\n');
}

/** 取某个 `## ` 小节的正文（含标题行），到下一个同级或更高级标题为止。 */
function sectionBody(markdown, headingPattern) {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((line) => headingPattern.test(line));
  if (start < 0) return null;
  const level = (/^(#+)\s/.exec(lines[start]) ?? ['', '#'])[1].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const m = /^(#+)\s/.exec(lines[i]);
    if (m && m[1].length <= level) { end = i; break; }
  }
  return { heading: lines[start], lines: lines.slice(start, end), body: lines.slice(start, end).join('\n') };
}

// 否定断言：任何「已在真机验证 / verified on a real host」类措辞都不许出现在对外口径段落里。
// （0.1.4 在真机验证过 0.2.x 是真实的历史事实，措辞是 "verified against the 0.2.x line on a real machine" /
//  「最后一次在真机验证 0.2.x 线」，不是下面的正向断言，不会被误伤。）
const EN_REAL_CLAIM_PATTERNS = [
  ['verified/tested/validated/passed on a real host', /\b(?:verified|tested|validated|passed)\s+(?:on|against)\s+(?:a\s+|the\s+)?real(?:\s+host|\s+machine|\s+0\.4[\w.-]*)?\b/i],
  ['real-host verified', /\breal[- ]host\s+(?:verified|tested|validated|passed)\b/i],
  ['has/have been verified/tested/validated/run on a real host', /\b(?:has|have)\s+been\s+(?:verified|tested|validated|run)\s+on\s+a\s+real\b/i],
  ['0.4 alpha is/was/has been verified/tested/validated', /\b0\.4(?:\.0)?(?:-alpha(?:\.\d+)?)?\b[^\n]{0,40}\b(?:is|was|has been)\s+(?:verified|tested|validated)\b/i],
  ['works/runs/passes on a real host or 0.4 alpha（排除 "has not been run on a real …" 的否定式）', /(?<!not been )(?<!never been )\b(?:works?|runs?|passes)\s+on\s+(?:a\s+)?real\s+(?:0\.4|host)/i],
  // —— t19：隔离无头烟测只能写成「加载/注册烟测」；把它说成完整真机 / 界面 / 全链路验收通过一律判红 ——
  ['full/complete real-host/UI/narrowing/proxy acceptance verified or passed', /\b(?:full|complete|end-to-end)\s+(?:real[- ]host|real[- ]machine|UI|narrowing|proxy|on-device)\b[^\n.]{0,60}\b(?:verified|passed|validated|accepted|completed|confirmed|succeeded)\b/i],
  ['verified/passed full or complete acceptance/functionality', /\b(?:verified|passed|validated|accepted|completed|confirmed|succeeded)\b[^\n.]{0,35}\b(?:full|complete|end-to-end)\s+(?:real[- ]host|real[- ]machine|UI|narrowing|proxy|on-device|acceptance|functionality)\b/i],
  ['full/complete acceptance verified or passed on a real host', /\b(?:full|complete)\s+(?:acceptance|verification|validation|functionality)\b[^\n.]{0,35}\b(?:passed|verified|completed|succeeded|confirmed)\b/i],
  ['real-host/UI acceptance or verification passed', /\b(?:real[- ]host|on-device|end-to-end|UI)\s+(?:acceptance|verification|validation|testing)\b[^\n.]{0,35}\b(?:passed|succeeded|completed|verified|confirmed)\b/i],
  ['fully/completely verified', /\b(?:fully|completely)\s+(?:verified|validated|tested|accepted)\b/i],
  ['smoke test presented as full/real-host acceptance', /\b(?:headless\s+)?smoke\s+test\b[^\n.]{0,50}\b(?:is|was|counts as|equals|means|proves)\b[^\n.]{0,25}\b(?:full|complete|real[- ]host)\b/i],
];
const ZH_REAL_CLAIM_PATTERNS = [
  ['已在…真机/实机', /已在[^\n]{0,40}(?:真机|实机)/],
  ['已(经)真机/实机验证、运行、实测、测试或通过', /已经?(?:在|于)?\s*(?:0\.4[\w.-]*\s*)?(?:真机|实机)(?:上)?(?:验证|运行|实测|测试|通过)/],
  ['已通过真机/实机验证', /已通过[^\n]{0,20}(?:真机|实机)(?:验证|实测|测试)/],
  ['真机/实机验证（实测/测试）通过或成功', /(?:真机|实机)(?:验证|实测|测试)(?:通过|成功)/],
  // —— t19：禁止把隔离无头烟测说成完整真机 / 界面 / 功能验收通过 ——
  ['完整真机（验收）通过', /完整真机(?:验收)?(?:已)?通过/],
  ['完整真机/界面/收窄/代理/全链路 验收通过', /完整(?:真机|实机|界面|全链路|端到端)(?:[^\n。；]{0,24})?(?:验收|验证|测试)[^\n。；]{0,6}(?:已)?通过/],
  ['已（经）完成/通过完整真机/界面/全链路验收', /已经?(?:完成|通过)[^\n。；]{0,12}(?:完整|全链路|端到端)[^\n。；]{0,8}(?:真机|界面|验收|验证|测试)/],
  ['完整/全部功能已验 / 全链路已验 / 已验完整功能', /(?:完整|全部)功能(?:已|都|均)?验|已验(?:完整|全部)(?:功能)?|(?:全链路|端到端)(?:已|都)验(?:证)?/],
  ['界面/收窄/代理/取数已验或已通过', /(?:界面|收窄|代理|取数)[^\n。；]{0,12}(?:已经?|都|均)(?:验|通过|实测)/],
];
function realClaimHits(text, patterns) {
  return patterns.filter(([, re]) => re.test(text)).map(([label]) => label);
}

// —— README.md 顶部段落 ——
const readmeTop = topParagraph(readme, 'Requires DeepSeek Harness 0.2.2 or newer.');
const readmeZhTop = topParagraph(readmeZh, '需要 DeepSeek Harness 0.2.2 或更新版本。');
check('README.md 顶部版本行是 Current version: 0.1.8', /^Current version: 0\.1\.8\s*$/m.test(readme));
check('docs/README.zh.md 顶部版本行是 当前版本：0.1.8', /^当前版本：0\.1\.8\s*$/m.test(readmeZh));
check('README.md 顶部宿主支持段落找得到', typeof readmeTop === 'string' && readmeTop.length > 400, readmeTop ? `${readmeTop.length} 字符` : '没找到');
check('docs/README.zh.md 顶部宿主支持段落找得到', typeof readmeZhTop === 'string' && readmeZhTop.length > 300, readmeZhTop ? `${readmeZhTop.length} 字符` : '没找到');

const README_EN_ANCHORS = [
  ['宿主口径 { includePrerelease: true }', '`{ includePrerelease: true }`'],
  ['引用宿主源码调用 semver.satisfies(..., includePrerelease: true)', 'semver.satisfies(runtimeVersion, range, { includePrerelease: true })'],
  ['声明权威指向 engines.dsh', 'The declared range is `engines.dsh` in `package.json` (the authoritative value)'],
  ['新段原文 >=0.4.0-alpha.1 <0.4.1-0', '`>=0.4.0-alpha.1 <0.4.1-0`'],
  ['收紧后的 0.3.x 段 <0.4.0-0', '<0.4.0-0'],
  ['旧声明本来就放行 alpha.1/alpha.2 的原句', 'the 0.1.7 declaration already admitted `0.4.0-alpha.1` and `0.4.0-alpha.2`'],
  ['旧段顺带放行包括 0.4.0-alpha.0 在内的 0.4.0 预发布', 'and every other 0.4.0 prerelease, `0.4.0-alpha.0` included'],
  ['旧声明的问题是过窄（拒绝 0.4.0 正式版与后续 0.4.x）', 'what the old declaration rejected was the 0.4.0 final release and every later 0.4.x release (declaration too narrow)'],
  ['明确拒绝 0.5.0-alpha.1 等 0.5.0 预发布与 0.5.0', 'rejects `0.4.0-alpha.0`, 0.4.1 prereleases such as `0.4.1-alpha.1`, and every 0.5.0 prerelease such as `0.5.0-alpha.1` and `0.5.0` itself'],
  ['保留旧点号 remote.pluginInventory 的原句', 'the old dotted Cordis sub-service name `remote.pluginInventory` in the browser client'],
  ['三层核对包含隔离无头装载烟测', 'the offline deterministic guard, and an isolated headless load smoke test'],
  ['两 alpha 在隔离 DSH_HOME 下分别安装、profile link 本仓源码', '`@deepseek-ai/dsh` 0.4.0-alpha.1 and 0.4.0-alpha.2 were each installed under an isolated DSH_HOME with a profile linking this source tree'],
  ['两宿主都成功加载插件 0.1.8，boot.json 七项读数原句', 'both hosts loaded plugin 0.1.8 (boot.json: `version=0.1.8`, `enabled=true`, `narrow=true`, `hostLine=registry`, all 8 registrations ok, `restrictFailed=null`, `ownership.ready=true`)'],
  ['烟测无 LLM 凭据、无 Web/设置页交互，restrictApplied=0', 'The smoke test had no LLM credentials and no Web/settings-page interaction, so `restrictApplied=0`'],
  ['收窄未实际触发，首条收窄请求/设置页UI/路由/浏览器端取数都未测', 'narrowing was not actually triggered, and the first narrowed request, settings-page UI, routes and browser-side plugin-inventory fetch were not exercised'],
  ['只是隔离无头装载烟测，不是完整真机/UI/收窄/代理验收', 'It is an isolated headless load smoke test only, not full real-host, UI, narrowing or proxy acceptance'],
  ['平台矩阵对这些未测列仍标未验', 'remain「未验」(not yet verified) in `docs/platform-matrix.md` for those untested columns'],
  ['0.2.x 真机验证归 0.1.4 的真实历史事实', '0.1.4 is the last release verified against the 0.2.x line on a real machine'],
];
for (const [label, anchor] of README_EN_ANCHORS) {
  check(`README.md 顶部段落锚点：${label}`, typeof readmeTop === 'string' && readmeTop.includes(anchor));
}

const README_ZH_ANCHORS = [
  ['宿主口径 { includePrerelease: true }', '`{ includePrerelease: true }`'],
  ['引用宿主源码调用 semver.satisfies(..., includePrerelease: true)', 'semver.satisfies(runtimeVersion, range, { includePrerelease: true })'],
  ['声明权威指向 engines.dsh', '声明的范围以 `package.json` 里的 `engines.dsh` 为权威'],
  ['新段原文 >=0.4.0-alpha.1 <0.4.1-0', '`>=0.4.0-alpha.1 <0.4.1-0`'],
  ['收紧后的 0.3.x 段 <0.4.0-0', '<0.4.0-0'],
  ['旧声明本来就放行 alpha.1/alpha.2 的原句', '0.1.7 的旧声明（`>=0.3.0-0 <0.4.0`）本来就放行 `0.4.0-alpha.1` 与 `0.4.0-alpha.2`'],
  ['旧段顺带放行包括 0.4.0-alpha.0 在内的 0.4.0 预发布', '也放行包括 `0.4.0-alpha.0` 在内的全部 0.4.0 预发布'],
  ['旧声明的问题是过窄（拒绝 0.4.0 正式版与后续 0.4.x）', '旧声明真正装不上的是 0.4.0 正式版以及之后的所有 0.4.x 版本（声明过窄）'],
  ['明确拒绝 0.5.0-alpha.1 等 0.5.0 预发布与 0.5.0', '拒绝 `0.4.0-alpha.0`、`0.4.1-alpha.1` 这类 0.4.1 预发布以及所有 0.5.0 预发布（`0.5.0-alpha.1`、`0.5.0` 本身都在外）'],
  ['保留旧点号 remote.pluginInventory 的原句', '浏览器客户端里的旧式点号 Cordis 子服务名 `remote.pluginInventory`'],
  ['三层核对包含隔离无头装载烟测', '对已发布宿主包的静态核对、离线确定性守卫，以及隔离无头装载烟测'],
  ['烟测在隔离 DSH_HOME 下安装两 alpha、profile link 本仓源码、两宿主都成功加载 0.1.8', '在隔离的 `DSH_HOME` 下分别安装 `@deepseek-ai/dsh` 0.4.0-alpha.1 与 0.4.0-alpha.2，profile 用 link 指向本仓源码，两个宿主都成功加载插件 0.1.8'],
  ['boot.json 实读七项读数原句', 'boot.json 实读：`version=0.1.8`、`enabled=true`、`narrow=true`、`hostLine=registry`、8 个注册全部 ok、`restrictFailed=null`、`ownership.ready=true`'],
  ['烟测无 LLM 凭据、无 Web/设置页交互，restrictApplied=0、agentsSeen=0', '该烟测没有 LLM 凭据、也没有 Web/设置页交互，故 `restrictApplied=0`、`agentsSeen=0`'],
  ['收窄未实际触发，首条收窄请求/设置页UI/设置统计路由/浏览器端取数都未验', '收窄没有实际触发，首条收窄请求、设置页 UI、设置/统计路由与浏览器端取数都未验'],
  ['只是隔离无头装载烟测，不是完整真机/界面/收窄/代理全链路验收', '它只是隔离无头装载烟测，不是完整真机、界面、收窄或代理全链路验收'],
  ['平台矩阵对这些未测列仍标未验', '在 `docs/platform-matrix.md` 里对这些未测列仍标「未验」'],
  ['0.2.x 真机验证归 0.1.4 的真实历史事实', '0.1.4 是最后一次在真机验证 0.2.x 线的版本'],
];
for (const [label, anchor] of README_ZH_ANCHORS) {
  check(`docs/README.zh.md 顶部段落锚点：${label}`, typeof readmeZhTop === 'string' && readmeZhTop.includes(anchor));
}

// —— t4：本机实际宿主事实（0.4.0-rc.1 候选版，不是 0.4.0 正式版）与客户端清单/历史脚本清理口径 ——
const README_T4_EN_ANCHORS = [
  ['本机实际安装运行的桌面宿主是 DSH 0.4.0-rc.1 候选版、不是 0.4.0 正式版（用户所说的 0.4.0）', 'the desktop host installed and running here is actually DSH 0.4.0-rc.1 — a release candidate, not the 0.4.0 final release (the user calls it 0.4.0)'],
  ['运行中的宿主从主仓检出加载了插件 0.1.8', 'the running host loaded plugin 0.1.8 from the main checkout'],
  ['桌面应用本体 app.asar / primary-runtime 与已安装的 dsh 系列包均为 0.4.0-rc.1（t8 更正：本机没有 dsh-desktop-runtime / dsh-desktop 已安装包名）', 'the desktop application itself — its `app.asar` and `primary-runtime` — and the installed packages `@deepseek-ai/dsh`, `dsh-app-boot`, `dsh-base`, `dsh-web-app` and `dsh-desktop-host` are all 0.4.0-rc.1'],
  ['boot.json / runtime.json 实读读数', 'boot.json and runtime.json read `version=0.1.8`, `hostLine=registry`, `restrictFailed=null`, `restrictApplied=41`, `denyCount=189`, `keptCount=38`, `agentsInstalled=6`'],
  ['运行期计数标明为加载时刻实读快照、非固定值', 'the runtime counters are a snapshot read at the load recorded in `loadedAt=2026-12-27T11:36:29.427Z`, change as sessions run and are not fixed values'],
  ['本轮改动仍需队长集成、重载宿主与网页端点验', "the settings-page wording and the client-manifest/dependency cleanup in this round still need the captain's integration, a host reload and the final Web-side point check"],
  ['版本门槛是另一件事，engines.dsh 范围未改', 'The version gate checked by the offline guard is a separate matter and the `engines.dsh` range is unchanged'],
  ['矩阵接受 alpha.1/.2/.3/rc.1/0.4.0 正式版并拒绝 0.4.1 预发布与所有 0.5', 'the accepted matrix covers `0.4.0-alpha.1`, `0.4.0-alpha.2`, `0.4.0-alpha.3`, `0.4.0-rc.1` and `0.4.0` final, and rejects 0.4.1 prereleases and every 0.5 release'],
  ['alpha.1/.2 只做过隔离无头装载烟测（仅启动/注册，无 UI、无收窄）', '`0.4.0-alpha.1` and `0.4.0-alpha.2` were only isolated headless load smoke tests (boot/registration only, no UI or narrowing)'],
  ['alpha.3 未单独启动，只有离线守卫版本矩阵核对', "`0.4.0-alpha.3` was not launched separately, so for it only the offline guard's version matrix check exists"],
  ['rc.1 是当前真机加载环境', '`0.4.0-rc.1` is the current real-machine load described above'],
  ['0.4.0 正式版仅矩阵可接受、未安装', '`0.4.0` final is accepted by the matrix only and is not installed'],
  ['旧点号保留原因：0.3.x 需要、rc.1 仍接受；是未来迁移风险不是当前故障', '0.3.x needs the dotted form and 0.4.0-rc.1 still accepts it; it is a migration risk for a future host, not a current failure'],
  ['客户端清单不再声明已被宿主删除的旧设置包，只保留四个实际包', 'no longer declares the removed old settings client package `@deepseek-ai/dsh-client-ui-settings-plugins`; it lists only the four packages actually used (`ui-slots`, `locale`, `ui-settings`, `api-remotes`)'],
  ['会写回旧声明的历史一次性脚本与本地路径白名单例外已删除（其余 18 条保留）', "The historical one-off script `scripts/fix-client-inject.cjs`, which would have pushed that old declaration back and hardcoded the main checkout's absolute path, has been deleted together with its whitelist exception in `scripts/verify-no-local-paths.mjs` (the other 18 whitelist entries stay)"],
];
for (const [label, anchor] of README_T4_EN_ANCHORS) {
  check(`README.md 顶部段落 t4 锚点：${label}`, typeof readmeTop === 'string' && readmeTop.includes(anchor));
}
const README_T4_ZH_ANCHORS = [
  ['本机安装并运行的桌面宿主实际是 DSH 0.4.0-rc.1 候选版、不是正式版（用户所说的 0.4.0）', '本机安装并正在运行的桌面宿主实际是 DSH 0.4.0-rc.1（候选版，不是 0.4.0 正式版；也就是用户所说的 0.4.0）'],
  ['桌面应用本体 app.asar / primary-runtime 与已安装的 dsh 系列包均为 0.4.0-rc.1（t8 更正：本机没有 dsh-desktop-runtime / dsh-desktop 已安装包名）', '桌面应用本体（`app.asar` 与 `primary-runtime`）以及已安装的 `@deepseek-ai/dsh`、`dsh-app-boot`、`dsh-base`、`dsh-web-app`、`dsh-desktop-host` 等包均为 0.4.0-rc.1'],
  ['运行中的宿主从主仓检出加载了插件 0.1.8', '运行中的宿主从主仓检出加载了插件 0.1.8'],
  ['boot.json / runtime.json 实读读数', '`version=0.1.8`、`hostLine=registry`、`restrictFailed=null`、`restrictApplied=41`、`denyCount=189`、`keptCount=38`、`agentsInstalled=6`'],
  ['运行期计数标明为 t1 在加载时刻实读的时点快照、非固定值', '其中 `restrictApplied=41`、`denyCount=189`、`keptCount=38`、`agentsInstalled=6` 是 t1 在 `loadedAt=2026-12-27T11:36:29.427Z` 加载时刻实读的时点快照，运行期计数会随会话变化，不是固定值'],
  ['本轮改动仍需队长集成回主仓、重载宿主并在网页端最终点验，尚未完成', '还需队长集成回主仓、重载宿主并在网页端做最终点验，尚未完成'],
  ['engines.dsh 声明范围未改，矩阵接受 alpha.1/.2/.3/rc.1/0.4.0 正式版、拒绝 0.4.1 预发布与所有 0.5', '`engines.dsh` 声明范围未改：矩阵接受 `0.4.0-alpha.1`、`0.4.0-alpha.2`、`0.4.0-alpha.3`、`0.4.0-rc.1` 与 `0.4.0` 正式版，拒绝 0.4.1 预发布与所有 0.5'],
  ['alpha.1/.2 只做过隔离无头装载烟测、alpha.3 未单独启动、rc.1 是当前真机加载环境、0.4.0 正式版仅矩阵可接受未安装', '`0.4.0-alpha.1` 与 `0.4.0-alpha.2` 只做过隔离无头装载烟测（仅启动加载/注册，无 UI、无收窄），`0.4.0-alpha.3` 未单独启动、只有离线守卫的版本矩阵核对，`0.4.0-rc.1` 是当前真机加载环境，`0.4.0` 正式版仅矩阵可接受、未安装'],
  ['旧点号保留原因：0.3.x 需要、rc.1 仍接受；是未来迁移风险不是当前故障', '0.3.x 需要点号写法，0.4.0-rc.1 仍接受它，这属于将来升级宿主的迁移风险，不是当前故障'],
  ['客户端清单不再声明已被宿主删除的旧设置包，只保留四个实际包', '不再声明已被宿主删除的旧设置客户端包 `@deepseek-ai/dsh-client-ui-settings-plugins`，只保留实际使用的四个包（`ui-slots`、`locale`、`ui-settings`、`api-remotes`）'],
  ['会写回旧声明的历史一次性脚本与本地路径白名单例外已删除（其余 18 条保留）', '会把旧声明写回且写死主仓绝对路径的历史一次性脚本 `scripts/fix-client-inject.cjs` 已删除，`scripts/verify-no-local-paths.mjs` 里它的白名单例外也一并移除（其余 18 条白名单保留）'],
];
for (const [label, anchor] of README_T4_ZH_ANCHORS) {
  check(`docs/README.zh.md 顶部段落 t4 锚点：${label}`, typeof readmeZhTop === 'string' && readmeZhTop.includes(anchor));
}

// —— t4：设置页包标题新口径（只保留已勾合计，不再重复整组总调用次数）——
const README_UI_EN_ANCHORS = [
  ['有统计结果时的组头模板只含已勾合计', 'Chinese package name · prefix · N tools · n selected · ticked total K calls'],
  ['无统计结果时组头到 n selected 为止、不显示调用合计', 'Without a stats result the header stops after `n selected` and shows no call total.'],
  ['已勾合计只在有统计结果时显示，是已勾工具次数之和', '**ticked total K calls** — shown only when a stats result is in effect: the sum of call counts of the **ticked** tools in the group.'],
  ['组头不再单独显示整组总调用次数及原因', 'The group header no longer shows a separate whole-group total call count: with everything ticked it would repeat the same number, and with a partial tick or nothing ticked it would count tools you did not tick.'],
  ['工具行次数、排序、统计、显隐不变', 'Call counts on the tool rows, sorting, statistics and visibility rules are unchanged.'],
];
for (const [label, anchor] of README_UI_EN_ANCHORS) {
  check(`README.md 设置页包标题新口径锚点：${label}`, readme.includes(anchor));
}
const README_UI_ZH_ANCHORS = [
  ['有统计结果时的组头模板只含已勾合计', '中文包名 · 前缀 · N 个工具 · 已勾 n · 已勾合计 K 次调用'],
  ['无统计结果时组头到已勾 n 为止、不显示调用合计', '没有统计结果时，组头到「已勾 n」为止，不显示调用合计。'],
  ['已勾合计只在有统计结果时显示，是已勾选工具次数之和', '**已勾合计 K 次调用** —— 只在有生效统计结果时显示：组内**已勾选**工具的调用次数之和。'],
  ['组头不再单独显示整组总调用次数及原因', '组头不再单独显示整组总调用次数：全勾时它会和已勾合计重复成同一个数，部分勾选或全未勾时它还会把没勾的工具算进来。'],
  ['工具行次数、排序、统计、显隐不变', '工具行各自的调用次数、排序口径、统计与显隐规则都不变。'],
];
for (const [label, anchor] of README_UI_ZH_ANCHORS) {
  check(`docs/README.zh.md 设置页包标题新口径锚点：${label}`, readmeZh.includes(anchor));
}
for (const [rel, text, oldForms] of [
  ['README.md', readme, ['N tools · M calls', 'N tools / M calls']],
  ['docs/README.zh.md', readmeZh, ['N 个工具 · M 次调用', 'N 个工具 / M 次调用']],
]) {
  for (const oldForm of oldForms) {
    check(`${rel} 不再出现旧组头模板「${oldForm}」（只保留已勾合计，不重复整组总次数）`, !text.includes(oldForm), oldForm);
  }
}

// —— t4：宿主事实口径的禁回退断言（把 rc.1 写成 0.4.0 正式版既验 ⇒ 必红；与正向锚点互补）——
const RC_AS_FINAL_ZH = /(?:0\.4\.0-rc\.1|rc\.1)[^\n。；]{0,16}(?:就是|即|等同于|属于|(?<!不)(?<!非)是)[`\s]*(?:DSH[`\s]*)?(?:0\.4\.0)?[`\s]*正式版/;
const RC_AS_FINAL_EN = /\b0\.4\.0-rc\.1\b[^\n.]{0,30}\b(?:is|as)\s+(?:the\s+)?(?:0\.4\.0\s+)?final(?:\s+release)?\b/i;
check('t4 否定断言自检：把 rc.1 写成 0.4.0 正式版的中文句子会被判红', RC_AS_FINAL_ZH.test('0.4.0-rc.1 就是 0.4.0 正式版') && RC_AS_FINAL_ZH.test('本机实际宿主 rc.1 即 0.4.0 正式版'));
check('t4 否定断言对照：候选版不是正式版的中文句子不误伤', !RC_AS_FINAL_ZH.test('DSH 0.4.0-rc.1（候选版，不是 0.4.0 正式版；用户所说的 0.4.0）'));
check('t4 否定断言自检：把 rc.1 写成 0.4.0 final 的英文句子会被判红', RC_AS_FINAL_EN.test('DSH 0.4.0-rc.1 is the 0.4.0 final release'));
check('t4 否定断言对照：a release candidate, not the 0.4.0 final release 不误伤', !RC_AS_FINAL_EN.test('the host is actually DSH 0.4.0-rc.1 — a release candidate, not the 0.4.0 final release'));
// 否定断言：顶部段落不得出现任何正向「已在真机验证」措辞。
for (const [label, re] of EN_REAL_CLAIM_PATTERNS) {
  check(`README.md 顶部段落否定断言：不出现「${label}」类措辞`, typeof readmeTop === 'string' && !re.test(readmeTop));
}
for (const [label, re] of ZH_REAL_CLAIM_PATTERNS) {
  check(`docs/README.zh.md 顶部段落否定断言：不出现「${label}」类措辞`, typeof readmeZhTop === 'string' && !re.test(readmeZhTop));
}
// 顶部段落的「离线确定性守卫」限定语不能被替换成别的验证说法后仍算通过：
// 允许出现的 verified / 验证 字样只限于：0.1.4 对 0.2.x 线的真实历史、0.1.5 起对 0.3.x 线的真实维护声明、
// 以及紧挨着「未验」的否定式 "not yet verified"。除此之外任何 verified / 验证 字样都算回退。
const readmeTopResidualEn = typeof readmeTop === 'string'
  ? readmeTop
    .replace('0.1.4 is the last release verified against the 0.2.x line on a real machine', '')
    .replace('0.1.5 onward is maintained and verified on the 0.3.x line', '')
    .replace('(not yet verified)', '')
  : null;
check('README.md 顶部段落除「0.1.4 对 0.2.x 真机验证」「0.1.5 起在 0.3.x 线维护验证」与否定式「not yet verified」外，不出现 verified 字样',
  readmeTopResidualEn !== null && !/\bverified\b/i.test(readmeTopResidualEn),
  readmeTopResidualEn && (readmeTopResidualEn.match(/.{0,30}\bverified\b.{0,30}/i) || [''])[0]);
const readmeZhTopResidual = typeof readmeZhTop === 'string'
  ? readmeZhTop
    .replace('0.1.4 是最后一次在真机验证 0.2.x 线的版本', '')
    .replace('0.1.5 起在 0.3.x 线上维护与验证', '')
  : null;
check('docs/README.zh.md 顶部段落除「0.1.4 对 0.2.x 真机验证」与「0.1.5 起在 0.3.x 线维护验证」的真实历史外，不出现「验证」字样',
  readmeZhTopResidual !== null && !/验证/.test(readmeZhTopResidual),
  readmeZhTopResidual && (readmeZhTopResidual.match(/.{0,20}验证.{0,20}/) || [''])[0]);
// t19：旧的「只靠静态核对+离线守卫、尚未在真机运行」口径已被「三层核对（含隔离无头装载烟测）」取代，不许回退。
check('README.md 顶部段落不再出现旧的「只靠静态+离线、未在真机运行」口径',
  !/offline deterministic checks only|it has not been run on a real 0\.4\.0-alpha host|has not been run on a real 0\.4\.0-alpha/i.test(readmeTop ?? ''));
check('docs/README.zh.md 顶部段落不再出现旧的「只来自静态核对与离线守卫、尚未在真机运行」口径',
  !/只来自对已发布宿主包的静态核对与离线确定性守卫|尚未在 0\.4\.0-alpha 真机上运行/.test(readmeZhTop ?? ''));

// —— docs/platform-matrix.md：事实来源同步 + 旧口径清理 ——
const matrixDateOk = /^最后更新：\*\*2026-12-27\*\*（对应 0\.1\.8；/m.test(platformMatrix);
check('docs/platform-matrix.md「最后更新」是 2026-12-27（对应 0.1.8，含 rc.1 实机加载补记）', matrixDateOk);
const matrixDateLine = platformMatrix.split(/\r?\n/).find((line) => line.startsWith('最后更新：**2026-12-27**（对应 0.1.8；')) ?? '';
for (const [label, anchor] of [
  ['本机桌面实际安装并运行的是 DSH 0.4.0-rc.1（候选版，不是 0.4.0 正式版；用户所说的 0.4.0）', '本机桌面实际安装并运行的是 DSH 0.4.0-rc.1（候选版，不是 0.4.0 正式版；用户所说的 0.4.0）'],
  ['运行中的宿主从主仓检出加载了插件 0.1.8，boot/runtime 实读六项', '运行中的宿主从主仓检出加载了插件 0.1.8，boot.json / runtime.json 实读 version=0.1.8、hostLine=registry、restrictFailed=null、restrictApplied=41、denyCount=189、keptCount=38、agentsInstalled=6'],
  ['本轮 worktree 改动集成后的重载与网页端最终点验尚未进行，由队长收尾', '本轮 worktree 改动集成后的重载与网页端最终点验尚未进行，由队长收尾'],
]) {
  check(`docs/platform-matrix.md 最后更新行 t4 锚点：${label}`, matrixDateLine.includes(anchor));
}
// t19：platform-matrix 两行必须如实分层 —— 加载列只记隔离无头装载烟测（仅启动加载/注册，不是完整真机验收），
// 收窄列与 UI 列仍为「未验」（无 LLM 凭据/无 Web 设置页交互）。任何一列被改回「从未运行」或写成「完整已验」都必红。
const SMOKE_LOAD_CELL = '隔离无头装载烟测通过（仅启动加载/注册：boot.json version=0.1.8、enabled/narrow=true、hostLine=registry、8 个注册全部 ok、restrictFailed=null、ownership.ready=true；不是完整真机验收）';
const SMOKE_NARROW_CELL = '未验（无 LLM 凭据：restrictApplied=0、agentsSeen=0；收窄首请求未触发、未验）';
const SMOKE_UI_CELL = '未验（无头、无 Web/设置页交互；设置/统计路由未点，浏览器端取数未验）';
const matrixAlphaRows = [];
for (const alpha of ['0.4.0-alpha.1', '0.4.0-alpha.2']) {
  const prefix = `| **DSH ${alpha}（0.4.0 线；隔离无头装载烟测已做，非完整真机验收）** |`;
  const row = platformMatrix.split(/\r?\n/).find((line) => line.startsWith(prefix));
  const cells = row ? row.split('|').slice(1, -1).map((cell) => cell.trim()) : [];
  if (row) matrixAlphaRows.push(row);
  check(`docs/platform-matrix.md 有 ${alpha} 的隔离无头烟测分层行`, Boolean(row), row ?? '缺行');
  check(`docs/platform-matrix.md ${alpha} 行装法列如实写隔离 DSH_HOME + profile link 本仓源码（无 LLM 凭据、无 Web；未在真实桌面 profile 安装）`,
    cells.length === 5 && cells[1] === '隔离 DSH_HOME + profile link 本仓源码（无 LLM 凭据、无 Web；未在真实桌面 profile 安装）', cells[1] ?? '缺行');
  check(`docs/platform-matrix.md ${alpha} 行「插件能被宿主加载」列如实写隔离无头装载烟测通过（仅启动加载/注册…不是完整真机验收）`,
    cells.length === 5 && cells[2] === SMOKE_LOAD_CELL, cells[2] ?? '缺行');
  check(`docs/platform-matrix.md ${alpha} 行「收窄真的生效」列仍为未验（无 LLM 凭据：restrictApplied=0、agentsSeen=0；收窄首请求未触发、未验）`,
    cells.length === 5 && cells[3] === SMOKE_NARROW_CELL, cells[3] ?? '缺行');
  check(`docs/platform-matrix.md ${alpha} 行「设置页 UI 实际点过」列仍为未验（无头、无 Web/设置页交互；设置/统计路由未点，浏览器端取数未验）`,
    cells.length === 5 && cells[4] === SMOKE_UI_CELL, cells[4] ?? '缺行');
}
for (const [label, phrase] of [
  ['从未在隔离/真机安装的旧句「未在真机或隔离宿主实际安装」', '未在真机或隔离宿主实际安装'],
  ['只做静态/离线的旧句「仅静态核对与离线守卫，未在真机运行」', '仅静态核对与离线守卫，未在真机运行'],
  ['从未启动的旧句「尚未在 0.4.0-alpha.1 / 0.4.0-alpha.2 真机上运行过本插件」', '尚未在 0.4.0-alpha.1 / 0.4.0-alpha.2 真机上运行过本插件'],
  ['旧总结「只做了静态核对与离线守卫」', '只做了静态核对与离线守卫'],
]) {
  check(`docs/platform-matrix.md 不再出现「${label}」旧口径`, !platformMatrix.includes(phrase));
}
check('docs/platform-matrix.md 旧口径「0.1.5 起只支持 0.3.x」已改写为新声明口径',
  !/(?:只|仅)支持\s*0\.3\.x/.test(platformMatrix) && platformMatrix.includes('0.1.8 起声明范围继续保留 0.2.2 / 0.2.3 旧线与 0.3.x 线'));
const matrixBoundaryLine = platformMatrix.split(/\r?\n/).find((line) => line.startsWith('> **0.1.8 的读数边界（重要）**')) ?? '';
check('docs/platform-matrix.md 0.1.8 读数边界写明已完成隔离无头装载烟测（两 alpha 加载成功）', matrixBoundaryLine.includes('两个宿主均成功加载插件 0.1.8') && matrixBoundaryLine.includes('隔离无头装载烟测'));
for (const [label, anchor] of [
  ['无 LLM 凭据、无 Web/设置页交互：restrictApplied=0、agentsSeen=0', '该烟测无 LLM 凭据、无 Web/设置页交互：restrictApplied=0、agentsSeen=0'],
  ['收窄没有实际触发；首条收窄请求/设置页 UI/设置统计路由/浏览器端取数都未验', '收窄没有实际触发；首条收窄请求、设置页 UI、设置/统计路由与浏览器端取数都未验'],
  ['未做完整真机/界面/收窄/代理全链路验收', '未做完整真机/界面/收窄/代理全链路验收'],
  ['不得把隔离无头烟测当作完整真机/界面/收窄/代理验收结论', '不得把隔离无头烟测当作完整真机/界面/收窄/代理验收结论'],
]) {
  check(`docs/platform-matrix.md 0.1.8 读数边界锚点：${label}`, matrixBoundaryLine.includes(anchor));
}
check('docs/platform-matrix.md 0.1.8 边界段写明「声明覆盖不等于完整真机验收」并说明两行分层记录',
  platformMatrix.includes('**声明覆盖不等于完整真机验收**') && platformMatrix.includes('上表两行只在「插件能被宿主加载」列记隔离无头烟测事实'));
const matrixClaimText = `${matrixAlphaRows.join('\n')}\n${matrixBoundaryLine}`;
const matrixClaimHits = realClaimHits(matrixClaimText, ZH_REAL_CLAIM_PATTERNS).concat(realClaimHits(matrixClaimText, EN_REAL_CLAIM_PATTERNS));
check('docs/platform-matrix.md 两 alpha 行与 0.1.8 边界段否定断言：不出现完整真机/界面/全链路验收通过等过称措辞', matrixClaimHits.length === 0, matrixClaimHits.join(' | '));

// —— t4：rc.1 本机真机加载行、alpha.3 未单独启动行、0.4.0 正式版仅矩阵可接受行 ——
const findMatrixRow = (prefix) => platformMatrix.split(/\r?\n/).find((line) => line.startsWith(prefix)) ?? '';
const matrixCellsOf = (row) => (row ? row.split('|').slice(1, -1).map((cell) => cell.trim()) : []);
const MATRIX_RC_PREFIX = '| **DSH 0.4.0-rc.1（0.4.0 线候选版；本机当前真实桌面加载环境，2026-12-27 读数）** |';
const matrixRcRow = findMatrixRow(MATRIX_RC_PREFIX);
const matrixRcCells = matrixCellsOf(matrixRcRow);
check('docs/platform-matrix.md 有 DSH 0.4.0-rc.1 本机当前真实桌面加载行', Boolean(matrixRcRow), matrixRcRow || '缺行');
check('docs/platform-matrix.md rc.1 行装法列如实写真实桌面 profile link: 主仓检出、当前加载主仓 93a6f5d 的 0.1.8 字节、本轮 worktree 改动未集成重载',
  matrixRcCells.length === 5 && matrixRcCells[1] === '真实桌面 profile `link:` 主仓检出（当前加载的是主仓 `93a6f5d` 的 0.1.8 字节；本轮 worktree 改动尚未集成重载）', matrixRcCells[1] ?? '缺行');
check('docs/platform-matrix.md rc.1 行加载列如实写「已验（rc.1 真机加载读数）」、boot/runtime 实读、源码指纹一致、是候选版不是正式版、集成后重载与最终点验尚未进行',
  matrixRcCells.length === 5 && matrixRcCells[2].startsWith('**已验（rc.1 真机加载读数）**')
  && matrixRcCells[2].includes('`version=0.1.8`、`hostLine=registry`、`restrictFailed=null`、`restrictApplied=41`、`denyCount=189`、`keptCount=38`、`agentsInstalled=6`')
  && matrixRcCells[2].includes('`verify-source-identity.mjs --require` 退出码 0')
  && matrixRcCells[2].includes('这是 rc.1 候选版上的当前真机加载，不是 0.4.0 正式版')
  && matrixRcCells[2].includes('集成本轮改动后的重载与网页端最终点验由队长收尾、尚未进行'), matrixRcCells[2] ?? '缺行');
check('docs/platform-matrix.md rc.1 行收窄列如实标未验（仅运行时诊断计数已落盘且标明为加载时刻实读快照、非固定值，会话请求头/首条收窄请求未逐条复验）',
  matrixRcCells.length === 5 && matrixRcCells[3] === '未验（仅运行时诊断计数：`restrictApplied=41`、`denyCount=189`、`keptCount=38`、`restrictFailed=null` 为加载时刻实读快照、非固定值、已落盘；会话请求头/首条收窄请求未逐条复验）', matrixRcCells[3] ?? '缺行');
check('docs/platform-matrix.md rc.1 行设置页 UI 列如实标未验（rc.1 设置页实际点选尚未做；本轮集成后的网页端最终点验由队长收尾、尚未进行）',
  matrixRcCells.length === 5 && matrixRcCells[4] === '未验（rc.1 设置页实际点选尚未做；本轮包标题简化集成后的网页端最终点验由队长收尾、尚未进行）', matrixRcCells[4] ?? '缺行');

const MATRIX_ALPHA3_PREFIX = '| **DSH 0.4.0-alpha.3（0.4.0 线；未单独启动，仅离线版本矩阵核对）** |';
const matrixAlpha3Cells = matrixCellsOf(findMatrixRow(MATRIX_ALPHA3_PREFIX));
check('docs/platform-matrix.md 有 DSH 0.4.0-alpha.3 行并如实写未单独启动、仅离线版本矩阵核对（仅矩阵接受，未启动加载；收窄/UI 未验）',
  matrixAlpha3Cells.length === 5 && matrixAlpha3Cells[1].startsWith('—（未单独安装') && matrixAlpha3Cells[2] === '未验（仅离线守卫的版本矩阵接受；未启动加载）'
  && matrixAlpha3Cells[3] === '未验（未启动）' && matrixAlpha3Cells[4] === '未验（未启动）', matrixAlpha3Cells.join(' | ') || '缺行');
const MATRIX_040FINAL_PREFIX = '| **DSH 0.4.0 正式版（0.4.0 线；仅矩阵可接受，本机未安装）** |';
const matrix040FinalCells = matrixCellsOf(findMatrixRow(MATRIX_040FINAL_PREFIX));
check('docs/platform-matrix.md 有 DSH 0.4.0 正式版行并如实写本机未安装、仅矩阵可接受（未安装/未加载；收窄/UI 未验）',
  matrix040FinalCells.length === 5 && matrix040FinalCells[1].startsWith('—（本机未安装）') && matrix040FinalCells[2] === '未验（仅离线守卫的版本矩阵接受；未安装、未加载）'
  && matrix040FinalCells[3] === '未验（未安装）' && matrix040FinalCells[4] === '未验（未安装）', matrix040FinalCells.join(' | ') || '缺行');

// 新边界段仍属 matrixClaimText 的否定断言范围；另钉 rc.1 加载读数、版本门槛/实际加载区分、旧点号与清理口径。
for (const [label, anchor] of [
  ['rc.1 当前真机加载读数（不是完整真机验收；集成后重载与网页端最终点验由队长收尾、尚未进行）', '运行中的宿主从主仓检出加载了插件 0.1.8（boot.json / runtime.json 实读 version=0.1.8、hostLine=registry、restrictFailed=null、restrictApplied=41、denyCount=189、keptCount=38、agentsInstalled=6）—— 这是 rc.1 上当前真机加载的读数，不是完整真机验收；本轮 worktree 改动集成后的重载与网页端设置页最终点验尚未进行，由队长收尾'],
  ['版本门槛与实际加载分开看：矩阵接受 alpha.1/.2/.3/rc.1/0.4.0 正式版，拒绝 0.4.1 预发布及所有 0.5', '离线守卫矩阵接受 0.4.0-alpha.1、0.4.0-alpha.2、0.4.0-alpha.3、0.4.0-rc.1 与 0.4.0 正式版，拒绝 0.4.1 预发布及所有 0.5'],
  ['实际加载分层：alpha.1/.2 仅隔离无头装载，alpha.3 未单独启动，rc.1 当前真机加载，0.4.0 正式版仅矩阵可接受未安装', '实际加载上 0.4.0-alpha.1 / alpha.2 只做过隔离无头装载烟测，alpha.3 未单独启动，rc.1 是本机当前真机加载环境，0.4.0 正式版仅矩阵可接受、未安装'],
  ['旧点号保留是 0.3 兼容需要且 rc.1 仍接受，属未来迁移风险而非当前故障', '旧式点号服务键 remote.pluginInventory 保留是 0.3 兼容需要且 0.4.0-rc.1 仍接受它，属于未来迁移风险而非当前故障'],
  ['旧设置包声明、会写回它的历史脚本与本地路径白名单例外均已删除（其余 18 条保留）', '客户端清单不再保留已被宿主删除的旧设置包声明；会把它写回且写死主仓路径的历史一次性脚本 scripts/fix-client-inject.cjs 已删除，scripts/verify-no-local-paths.mjs 的本地路径白名单例外也已移除（其余 18 条白名单保留）'],
]) {
  check(`docs/platform-matrix.md 0.1.8 读数边界 t4 锚点：${label}`, matrixBoundaryLine.includes(anchor));
}
const matrixT4Text = `${matrixRcRow}\n${matrixBoundaryLine}`;
const matrixT4ClaimHits = realClaimHits(matrixT4Text, ZH_REAL_CLAIM_PATTERNS).concat(realClaimHits(matrixT4Text, EN_REAL_CLAIM_PATTERNS));
check('docs/platform-matrix.md rc.1 行与边界段 t4 否定断言：不出现完整真机/界面/全链路验收通过等过称措辞', matrixT4ClaimHits.length === 0, matrixT4ClaimHits.join(' | '));

// —— 旧口径扫描：README.md / docs/README.zh.md / docs/upgrade-host-0.4.0.md / docs/platform-matrix.md ——
const OLD_SCOPE_PHRASES = [
  /up to,? but not including,? 0\.4\.0/i,
  /not including,? 0\.4\.0/i,
  /不到\s*0\.4\.0/,
  /\bonly the 0\.3\.x line\b/i,
  /\b0\.3\.x line only\b/i,
  /\bonly (?:the )?0\.3\.x\b/i,
  /\bonly supports? (?:the )?0\.3\.x\b/i,
  /\b0\.3\.x[- ]only\b/i,
  /\b0\.3\.x only\b/i,
  /(?:只|仅)支持\s*0\.3\.x(?:\s*线)?/,
  /0\.3\.x\s*线?\s*(?:只|仅)支持/,
  /最高(?:只)?到\s*0\.4/,
  /最多(?:只)?支持到?\s*0\.3/,
];
for (const [rel, text] of [
  ['README.md', readme],
  ['docs/README.zh.md', readmeZh],
  ['docs/upgrade-host-0.4.0.md', upgradeDoc],
  ['docs/platform-matrix.md', platformMatrix],
]) {
  const stale = OLD_SCOPE_PHRASES.filter((pattern) => pattern.test(text)).map((pattern) => pattern.source);
  check(`${rel}：没有「最高只到 0.4 之前 / 只支持 0.3.x 线 / only the 0.3.x line」等旧口径`, stale.length === 0, stale.join(' | '));
}
// 专项负例：明确覆盖评审指出的 README 回退写法和 platform-matrix 第 24 行旧句。
check('README.md 顶部段落没有把宿主线写回 "only the 0.3.x line" 等旧说法', /\bonly the 0\.3\.x line\b/i.test(readmeTop ?? '') === false && /\b0\.3\.x only\b/i.test(readmeTop ?? '') === false);
check('docs/platform-matrix.md 不再出现「0.1.5 起只支持 0.3.x」旧句', !/0\.1\.5\s*起\s*(?:只|仅)支持\s*0\.3\.x/.test(platformMatrix));

// —— docs/upgrade-host-0.4.0.md：按小节锚定原文 ——
const up1 = sectionBody(upgradeDoc, /^##\s+1\.\s/);
const up3 = sectionBody(upgradeDoc, /^##\s+3\.\s/);
const up5 = sectionBody(upgradeDoc, /^##\s+5\.\s/);
check('docs/upgrade-host-0.4.0.md 有 §1（真实口径）、§3（影响矩阵）、§5（验证边界）三个小节', Boolean(up1 && up3 && up5));

const UP1_ANCHORS = [
  ['宿主真实调用 semver.satisfies(..., { includePrerelease: true })', 'semver.satisfies(runtimeVersion, range, { includePrerelease: true })'],
  ['三份已发布包（0.3.0-rc.5 / 0.4.0-alpha.1 / 0.4.0-alpha.2）源码逐字节相同', '该文件在已解包的 0.3.0-rc.5、0.4.0-alpha.1、0.4.0-alpha.2 三个已发布包里逐字节相同'],
  ['承认首版默认口径结论是错的', '**首版修复草稿与守卫用了 node-semver 默认口径，得出的「0.1.7 因版本声明拒绝加载 0.4.0-alpha」结论是错的。**'],
  ['旧段本来就放行 alpha.1/alpha.2', '**本来就放行 `0.4.0-alpha.1` 与 `0.4.0-alpha.2`**'],
  ['旧段顺带放行全部 0.4.0 预发布（含 alpha.0）', '所有 0.4.0 预发布（含 `0.4.0-alpha.0`、`0.4.0-rc.1`）'],
  ['旧声明的问题是「声明过窄 → 正式版/后续 0.4.x 装不上」', '属于「声明过窄 → 正式版/后续 0.4.x 装不上」'],
  ['草稿上界 <0.5.0 在宿主口径下接受 0.5.0-alpha.1', '在宿主口径下**接受 `0.5.0-alpha.1`**'],
  ['结论口径：0.1.7 本来就放行；本版为覆盖 0.4.0 正式版与已批准的 0.4.0 线', '**结论口径：** 0.1.7 的声明在宿主口径下本来就放行 `0.4.0-alpha.1` / `0.4.0-alpha.2`；本版扩范围是为了覆盖 0.4.0 正式版与已批准的 0.4.0 线'],
  ['0.1.8 的 0.3.x 段收紧为 >=0.3.0-0 <0.4.0-0', '`>=0.3.0-0 <0.4.0-0`'],
  ['0.1.8 新段 >=0.4.0-alpha.1 <0.4.1-0', '`>=0.4.0-alpha.1 <0.4.1-0`'],
];
for (const [label, anchor] of UP1_ANCHORS) {
  check(`升级对照 §1 锚点：${label}`, Boolean(up1 && up1.body.includes(anchor)));
}
check('升级对照 §1 不再出现「按 semver 都是 false / 宿主直接拒绝加载」等按错误口径写的旧句',
  Boolean(up1) && !/按 semver 对|都是 `?false`?|直接拒绝加载/.test(up1.body));
check('升级对照全文不出现「硬阻断」旧叙事', !/硬阻断/.test(upgradeDoc));
check('升级对照全文不出现旧的「0.1.7 行两处 false —— 版本声明硬阻断」', !/false`? —— 版本声明硬阻断/.test(upgradeDoc));

const up1OldRow = up1?.lines.find((line) => line.startsWith('| 0.1.7（旧） |'));
check('升级对照 §1 版本表 0.1.7 行：alpha.1 / alpha.2 为 true（旧声明本来就放行）、0.4.0 正式版为 false（声明过窄）',
  Boolean(up1OldRow && up1OldRow.includes('| `true`（旧声明本来就放行） | `true`（旧声明本来就放行） | `false`（声明过窄，正式版装不上） | `false` |')),
  up1OldRow ?? '缺 0.1.7 行');
const up1NewRow = up1?.lines.find((line) => line.startsWith('| 0.1.8（本版） |'));
check('升级对照 §1 版本表 0.1.8 行：alpha.1 / alpha.2 / 0.4.0 正式版为 true、0.5.0-alpha.1 为 false',
  Boolean(up1NewRow && up1NewRow.includes('| `true` | `true` | `true` | `false`')),
  up1NewRow ?? '缺 0.1.8 行');

const s3Text = up3?.body ?? '';
const dotRow = up3?.lines.find((line) => line.startsWith('| Cordis 关联子服务名改冒号'));
check('升级对照 §3 影响矩阵有「Cordis 关联子服务名改冒号」行', Boolean(dotRow));
check('升级对照 §3 该行结论锚定原文：**保留旧式点号写法**，不改 `remote:pluginInventory`',
  Boolean(dotRow && dotRow.includes('**保留旧式点号写法**，不改 `remote:pluginInventory`')),
  dotRow ? dotRow.slice(0, 200) : '');
check('升级对照 §3 该行没有写反结论（不出现「改用新式冒号写法」）', Boolean(dotRow) && !/改用[^\n|]{0,12}冒号/.test(dotRow));
check('升级对照 §3 该行仍写明客户端现状注入含 remote.pluginInventory', Boolean(dotRow && dotRow.includes("'remote.pluginInventory'")));
const enginesRow = up3?.lines.find((line) => line.startsWith('| 宿主按 `includePrerelease: true` 判定 `engines.dsh`'));
check('升级对照 §3 有宿主引擎口径行', Boolean(enginesRow));
check('升级对照 §3 引擎口径行写明「旧声明本来就放行 alpha.1/alpha.2，但声明过窄 → 0.4.0 正式版与后续 0.4.x 装不上」',
  Boolean(enginesRow && enginesRow.includes('旧声明本来就放行 0.4.0-alpha.1/alpha.2') && enginesRow.includes('**声明过窄 → 0.4.0 正式版与后续 0.4.x 装不上**')));
check('升级对照 §3 引擎口径行写明新段收紧且拒绝 0.4.1 预发布与所有 0.5', Boolean(enginesRow && enginesRow.includes('`>=0.4.0-alpha.1 <0.4.1-0`') && enginesRow.includes('0.4.1 预发布与所有 0.5 均为 `false`')));
check('升级对照 §3 没有任何「硬阻断」措辞', !/硬阻断/.test(s3Text));
for (const [rowStart, label] of [
  ['| `std:timer` 变更 |', 'std:timer'],
  ['| 事件选项变更（`ctx.on` 第三参） |', '事件选项（ctx.on 第三参）'],
  ['| `agentLoop.create` 变更 |', 'agentLoop.create'],
]) {
  const row = up3?.lines.find((line) => line.startsWith(rowStart));
  check(`升级对照 §3 矩阵行「${label}」的影响判断为 **不影响**`, Boolean(row && row.includes('| **不影响** |')), row ? row.slice(0, 160) : '缺行');
}

// §5：锚到「已经做的 / 没有做的」小节的具体条目，去掉可被同段其它句子顶替的宽松正则。
const s5Text = up5?.body ?? '';
const DONE_MARKER = '**已经做的（离线、确定性，可重跑，以及一次隔离无头装载烟测）：**';
const NOT_DONE_MARKER = '**没有做的（如实写明）：**';
const doneAt = s5Text.indexOf(DONE_MARKER);
const notDoneAt = s5Text.indexOf(NOT_DONE_MARKER);
check('升级对照 §5 同时有「已经做的（离线、确定性，可重跑，以及一次隔离无头装载烟测）」与「没有做的（如实写明）」两个小节，且先后有序', doneAt >= 0 && notDoneAt > doneAt);
const donePart = doneAt >= 0 && notDoneAt > doneAt ? s5Text.slice(doneAt + DONE_MARKER.length, notDoneAt).trim() : '';
const notDonePart = notDoneAt >= 0 ? s5Text.slice(notDoneAt + NOT_DONE_MARKER.length).trim() : '';
const doneBullets = donePart.split(/\r?\n/).filter((line) => line.startsWith('- '));
const notDoneBullets = notDonePart.split(/\r?\n/).filter((line) => line.startsWith('- '));
check('升级对照 §5「已经做的」第一条锚定离线守卫命令与宿主口径', Boolean(doneBullets[0] && doneBullets[0].startsWith('- `node scripts/verify-host-compat.mjs`：按宿主口径（`includePrerelease: true`）断言版本声明矩阵')), doneBullets[0]?.slice(0, 120));

// t19 修正 1：0.1.8 并非完全没改运行时 —— 必须区分「兼容项本身不改运行时」与「同版本 lib 改动属于新工具默认收起修复」。
check('升级对照全文不再出现旧的错句「本版不修改 lib/*.js 运行时源码」',
  !/本版不修改[^\n。；]{0,20}运行时源码/.test(upgradeDoc) && !/本版未改/.test(upgradeDoc));
check('升级对照 §5「已经做的」写明本版确实改了 lib/*.js 运行时源码（新工具默认收起持久化与保存竞态修复，与 0.4.0-alpha 兼容无关）',
  donePart.includes('**本版确实改了 `lib/*.js` 运行时源码，但那是「新工具默认收起」持久化与保存竞态修复（见 CHANGELOG 0.1.8），与 0.4.0-alpha 兼容无关；0.4.0-alpha 兼容项本身不改运行时**'));
check('升级对照 §5「已经做的」写明保留旧点号不需要改 lib/settings-page.js、也没有为 alpha 改动任何运行时源码',
  donePart.includes('保留旧点号写法不需要改 `lib/settings-page.js`，也没有为 alpha 改动任何运行时源码'));
check('升级对照 §6 对 lib/settings-page.js 的口径同步：兼容项不需要改它，同版本对它的改动属于新工具默认收起修复',
  upgradeDoc.includes('0.4.0-alpha 兼容项本身不需要改它（保留 `remote.pluginInventory`）；同版本对该文件的改动属于「新工具默认收起」保存竞态修复，与本兼容项无关'));

// t19 修正 2：隔离无头装载烟测已做（两 alpha 加载成功、8 注册 ok），但不是完整真机验收。
const SMOKE_DONE_ANCHORS = [
  ['隔离无头装载烟测（已执行）', '**隔离无头装载烟测（已执行）**'],
  ['隔离 DSH_HOME 下分别安装两 alpha、profile link 本仓源码', '在隔离的 `DSH_HOME` 下分别安装 `@deepseek-ai/dsh` 0.4.0-alpha.1 与 0.4.0-alpha.2，profile 用 link 指向本仓源码'],
  ['两个 alpha 宿主都成功加载插件 0.1.8', '两个 alpha 宿主都成功加载插件 0.1.8'],
  ['boot.json 实读 version=0.1.8、enabled=true、narrow=true、hostLine=registry', '`version=0.1.8`、`enabled=true`、`narrow=true`、`hostLine=registry`'],
  ['8 个注册全部 ok 及八个注册名', '8 个注册全部 ok（`sessionRegistryHook`、`preExecuteHook`、`preStepHook`、`metaListTool`、`metaInvokeTool`、`catalogSectionHook`、`providerHook`、`restrictHook`）'],
  ['restrictFailed=null、ownership.ready=true（tools=3、packages=1、errors=0、degraded=false）', '`restrictFailed=null`、`ownership.ready=true`（`tools=3`、`packages=1`、`errors=0`、`degraded=false`）'],
  ['烟测没有 LLM 凭据、没有 Web/设置页交互', '**没有 LLM 凭据、没有 Web/设置页交互**'],
  ['restrictApplied=0、agentsSeen=0', '`restrictApplied=0`、`agentsSeen=0`'],
  ['收窄没有实际触发', '收窄没有实际触发'],
  ['设置页/统计路由未点（not-tried、no-webServer），浏览器端取数未验', '设置页/统计路由未点（not-tried、no-webServer），浏览器端取数未验'],
];
for (const [label, anchor] of SMOKE_DONE_ANCHORS) {
  check(`升级对照 §5「已经做的」隔离无头烟测读数锚点：${label}`, donePart.includes(anchor));
}
check('升级对照 §5「没有做的」第一条（原文锚定）是「**未做完整真机 / 界面 / 收窄 / 代理全链路验收。**」',
  Boolean(notDoneBullets[0] && notDoneBullets[0].startsWith('- **未做完整真机 / 界面 / 收窄 / 代理全链路验收。**')),
  notDoneBullets[0]?.slice(0, 140) ?? '缺条目');
for (const [label, anchor] of [
  ['烟测只证明装得上、启动加载得出、注册全成（8 个注册全部 ok）', '隔离无头装载烟测只证明「装得上、启动加载得出、注册全成」（8 个注册全部 ok）'],
  ['烟测无 LLM 凭据/无 Web 交互，restrictApplied=0、agentsSeen=0', '它没有 LLM 凭据也没有 Web/设置页交互，`restrictApplied=0`、`agentsSeen=0`'],
  ['收窄没有实际触发，首条收窄请求/设置页 UI/设置统计路由/浏览器端取数/代理全链路都未验', '因此收窄没有实际触发，首条收窄请求、设置页 UI、设置/统计路由、浏览器端取数以及代理全链路都未验'],
  ['不得把隔离无头烟测当作完整真机验收结论', '不得把这次隔离无头烟测当作完整真机验收结论'],
  ['不得据此声称界面、收窄、代理等未测项已获验收', '也不得据此声称界面、收窄、代理等未测项已获验收'],
]) {
  check(`升级对照 §5「没有做的」边界锚点：${label}`, notDonePart.includes(anchor));
}
check('升级对照 §5「没有做的」保留后续条目（静态核对结论≠真机验收结论、0.1.7 真机证据仍属旧版本、隔离烟测确认可加载）',
  notDoneBullets.length >= 4 && notDonePart.includes('不是真机验收结论') && notDonePart.includes('0.3.x 线的真机证据以既往版本记录为准') && notDonePart.includes('隔离无头烟测确认可加载'));
check('升级对照全文不再出现「从未在隔离/真机启动」「没有在隔离环境或真机上启动」旧口径',
  !/从未在[^\n]{0,16}(?:真机|隔离)|没有在隔离环境或真机上启动/.test(upgradeDoc));
const s5NotDoneHits = realClaimHits(notDonePart, ZH_REAL_CLAIM_PATTERNS).concat(realClaimHits(notDonePart, EN_REAL_CLAIM_PATTERNS));
check('升级对照 §5「没有做的」否定断言：不出现「已在真机验证/通过」「完整真机/界面验收通过」「已验完整功能」类过称措辞', s5NotDoneHits.length === 0, s5NotDoneHits.join(' | '));
const s5DoneHits = realClaimHits(donePart, ZH_REAL_CLAIM_PATTERNS).concat(realClaimHits(donePart, EN_REAL_CLAIM_PATTERNS));
check('升级对照 §5「已经做的」没有出现「真机」或任何完整真机/界面已验过称措辞', !/真机/.test(donePart) && s5DoneHits.length === 0, s5DoneHits.join(' | '));
const upgradeOverclaimHits = realClaimHits(upgradeDoc, ZH_REAL_CLAIM_PATTERNS).concat(realClaimHits(upgradeDoc, EN_REAL_CLAIM_PATTERNS));
check('升级对照全文否定断言：不出现任何真机已验/完整验收通过类过称措辞', upgradeOverclaimHits.length === 0, upgradeOverclaimHits.join(' | '));

// —— t4：§7 rc.1 本机实际加载补记、版本门槛/实际加载分层、旧点号与客户端清单/历史脚本清理、包标题新口径 ——
const up7 = sectionBody(upgradeDoc, /^##\s+7\.\s/);
check('升级对照有 §7（2026-12-27 补记：本机实际升级到 DSH 0.4.0-rc.1 与客户端清单清理）', Boolean(up7 && up7.heading.includes('2026-12-27 补记：本机实际升级到 DSH 0.4.0-rc.1（用户所说的 0.4.0）与客户端清单清理')), up7 ? up7.heading : '缺 §7');
const UP7_ANCHORS = [
  ['桌面应用本体与已安装的 dsh 系列包均为 0.4.0-rc.1（候选版，不是 0.4.0 正式版；t8 更正：本机没有 dsh-desktop-runtime / dsh-desktop 已安装包名）', '本机桌面应用本体（`app.asar` 与 `primary-runtime`）以及已安装的 `@deepseek-ai/dsh`、`dsh-app-boot`、`dsh-base`、`dsh-web-app`、`dsh-desktop-host` 等包均为 `0.4.0-rc.1`（候选版，不是 `0.4.0` 正式版；t8 复核更正：本机没有名为 `dsh-desktop-runtime` / `dsh-desktop` 的已安装包名）'],
  ['profile link: 主仓检出、宿主加载 0.1.8、lib/index.js sha256 与软链逐字节一致', 'profile 里 `dsh-tool-visibility` 以 `link:` 指向主仓检出，运行中的宿主加载的是插件 `0.1.8`（`lib/index.js` 与 profile 软链逐字节一致，sha256 `CE5D0A41EF68AC8BE71F6EC3A87201F499E5E79BAE9587CD468BB698B7877FC`）'],
  ['boot.json / runtime.json 实读（version/sourceFingerprint/loadedAt/instanceId/hostLine/restrictFailed/restrictApplied/denyCount/keptCount/agentsInstalled）', 'boot.json / runtime.json 实读：`version=0.1.8`、`sourceFingerprint=sha256:2fde16f4f574ddb4890cc10f448592f3bc8de008f555944929515540e78747c8`、`loadedAt=2026-12-27T11:36:29.427Z`、`instanceId=11992@2026-12-27T11:36:28.627Z#1`、`hostLine=registry`、`restrictFailed=null`、`restrictApplied=41`、`denyCount=189`、`keptCount=38`、`agentsInstalled=6`'],
  ['verify-source-identity.mjs --require 经共享沙箱退出码 0', '`verify-source-identity.mjs --require` 经共享沙箱退出码 0（boot/runtime 落盘指纹均与当前源码一致）'],
  ['当前是主仓 93a6f5d 的字节；本轮 worktree 改动尚未集成、尚未重载', '这是主仓 `93a6f5d` 的字节；本轮 worktree 里的设置页文案与客户端清单改动尚未集成、尚未重载，宿主当前加载的还不是本轮改动后的字节'],
  ['集成后的真机重载、网页端设置页最终点验由队长收尾，尚未进行，不预先声称通过', '集成后的真机重载、网页端设置页最终点验由队长收尾，尚未进行，本记录不预先声称通过'],
  ['engines.dsh 保持原值不改动', '`engines.dsh` 保持原值不改动，仍为 0.2.2 / 0.2.3 两线原样 + 0.3.x 段 `>=0.3.0-0 <0.4.0-0` + 新段 `>=0.4.0-alpha.1 <0.4.1-0`'],
  ['矩阵接受 alpha.1/.2/.3/rc.1 与 0.4.0 正式版；拒绝 0.4.1-alpha.0/.1/rc.1/正式版与 0.5.0-0/alpha.0/alpha.1/rc.1/正式版', '接受 `0.4.0-alpha.1`、`0.4.0-alpha.2`、`0.4.0-alpha.3`、`0.4.0-rc.1` 与 `0.4.0` 正式版；拒绝 `0.4.1-alpha.0`、`0.4.1-alpha.1`、`0.4.1-rc.1`、`0.4.1` 等 0.4.1 预发布/正式版以及 `0.5.0-0`、`0.5.0-alpha.0`、`0.5.0-alpha.1`、`0.5.0-rc.1`、`0.5.0` 等所有 0.5'],
  ['alpha.1/.2 只做隔离无头装载烟测（仅启动/注册，无 LLM 凭据、无 Web/设置页交互）', '`0.4.0-alpha.1` 与 `0.4.0-alpha.2` 只在隔离 `DSH_HOME` 下做过无头装载烟测（仅启动加载与注册，无 LLM 凭据、无 Web/设置页交互）'],
  ['alpha.3 未单独启动，只有离线守卫的版本矩阵核对', '`0.4.0-alpha.3` 未单独启动，只有离线守卫的版本矩阵核对'],
  ['rc.1 是本机当前真机加载环境', '`0.4.0-rc.1` 是本机当前真机加载环境'],
  ['0.4.0 正式版仅矩阵可接受、本机未安装未加载；0.4.1 预发布及 0.5 被拒绝', '`0.4.0` 正式版仅矩阵可接受，本机未安装、未加载；`0.4.1` 预发布及 0.5 被声明范围拒绝'],
  ['旧点号保留是 0.3 兼容需要且 rc.1 仍接受（实际加载带旧点号声明的 0.1.8，restrictApplied=41），是未来迁移风险不是当前故障', '0.3.x 的 Cordis 4.2.1 只认点号，保留它是 0.3 兼容的需要；本机 0.4.0-rc.1 实际加载了带该旧点号声明的 0.1.8（boot.json 读数见上，`restrictApplied=41`），与「0.4 仍接受旧点号」的静态结论一致。这是将来升级到不再兼容点号的新宿主时必须迁移的未来风险，不是当前故障，本轮不改'],
  ['客户端清单不再保留已被宿主删除的旧设置客户端包', '`package.json` 的 `dsh.client.inject` 不再保留早已被宿主删除的旧设置客户端包 `@deepseek-ai/dsh-client-ui-settings-plugins`'],
  ['四个实际客户端包', '只保留实际使用的四个客户端包 `@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-locale`、`@deepseek-ai/dsh-client-ui-settings`、`@deepseek-ai/dsh-api-remotes`'],
  ['历史一次性脚本 scripts/fix-client-inject.cjs 已删除；白名单例外已移除（其余 18 条原样）', '历史一次性脚本 `scripts/fix-client-inject.cjs` 已删除；`scripts/verify-no-local-paths.mjs` 里它的 LEGACY-SCRATCH 白名单例外已移除（其余 18 条白名单原样）'],
  ['守卫增加客户端清单守卫：禁旧包回流、禁脚本回流、保留四个实际依赖逐项断言', '`scripts/verify-host-compat.mjs` 增加客户端清单守卫，禁止旧包名回流、禁止该脚本回流，并保留四个实际依赖的逐项断言'],
  ['包标题新口径：有统计只显示 N 个工具 · 已勾 n · 已勾合计 K 次调用，无统计只显示 N 个工具 · 已勾 n；工具行/排序/统计/显隐/保存不变', '有生效统计结果时只显示「N 个工具 · 已勾 n · 已勾合计 K 次调用」，没有统计结果时只显示「N 个工具 · 已勾 n」。工具行调用次数、排序口径、统计行为、显隐判定与保存逻辑不变'],
];
for (const [label, anchor] of UP7_ANCHORS) {
  check(`升级对照 §7 锚点：${label}`, Boolean(up7 && up7.body.includes(anchor)));
}
check('升级对照 §7 否定断言：不把 rc.1 写成 0.4.0 正式版', Boolean(up7) && !RC_AS_FINAL_ZH.test(up7.body) && !RC_AS_FINAL_EN.test(up7.body));
const up7ClaimHits = realClaimHits(up7?.body ?? '', ZH_REAL_CLAIM_PATTERNS).concat(realClaimHits(up7?.body ?? '', EN_REAL_CLAIM_PATTERNS));
check('升级对照 §7 否定断言：不出现真机已验/完整验收通过类过称措辞（只写实际加载读数与待验证边界）', up7ClaimHits.length === 0, up7ClaimHits.join(' | '));
const s5NotDoneT4Hits = [['补记的待验证边界仍不得写成已通过', !/尚未进行[^\n。；]{0,20}(?:已|均)?通过|待验证边界[^\n。；]{0,10}通过/.test(notDonePart)]];
for (const [label, ok] of s5NotDoneT4Hits) check(`升级对照 §5「没有做的」t4 边界：${label}`, ok);
check('升级对照 §5「没有做的」包含 2026-12-27 补记（rc.1 真实加载只是当前主仓字节的读数；集成后重载与网页端最终点验由队长收尾、尚未进行；alpha.3 未单独启动、0.4.0 正式版未安装）',
  notDonePart.includes('2026-12-27 补记：本机真实的桌面宿主是 DSH 0.4.0-rc.1（候选版，不是 0.4.0 正式版；用户所说的 0.4.0）')
  && notDonePart.includes('本轮 worktree 里的设置页包标题简化与客户端清单/依赖清理改动尚未集成回主仓、尚未重载宿主，集成后的真机重载与网页端设置页最终点验由队长收尾、尚未进行')
  && notDonePart.includes('`0.4.0-alpha.3` 未单独启动、只有离线守卫的版本矩阵核对，`0.4.0` 正式版仅矩阵可接受、未安装'));

// —— CHANGELOG.md：0.1.8 中英文完整段与事实口径 ——
const changelogTitle = /^## 0\.1\.8 - 2026-12-26\s*$/m.exec(changelog);
check('CHANGELOG.md 顶部有 0.1.8（2026-12-26）条目', changelogTitle !== null && changelog.slice(0, changelogTitle.index).trim().split(/\r?\n/).length <= 8, changelogTitle ? `在第 ${changelog.slice(0, changelogTitle.index).split('\n').length} 行` : '没找到');
let changelogZh = '';
let changelogEn = '';
if (changelogTitle) {
  const rest = changelog.slice(changelogTitle.index + changelogTitle[0].length);
  const nextHeading = /^## /m.exec(rest);
  const section = nextHeading ? rest.slice(0, nextHeading.index) : rest;
  const zhAt = section.indexOf('### 中文');
  const enAt = section.indexOf('### English');
  check('0.1.8 条目先写「### 中文」、再写「### English」（两段都在）', zhAt >= 0 && enAt > zhAt, `中文@${zhAt} 英文@${enAt}`);
  if (zhAt >= 0 && enAt > zhAt) {
    changelogZh = section.slice(zhAt + '### 中文'.length, enAt);
    changelogEn = section.slice(enAt + '### English'.length);
  }
}
const cjkCount = (changelogZh.match(/[\u4e00-\u9fff]/g) || []).length;
const enWords = (changelogEn.match(/[A-Za-z][A-Za-z0-9'-]*/g) || []).length;
check('CHANGELOG 0.1.8 中文段有实质内容（≥ 300 个汉字）', cjkCount >= 300, `${cjkCount} 个汉字`);
check('CHANGELOG 0.1.8 英文段是完整英文段（≥ 180 个英文词）', enWords >= 180, `${enWords} 个英文词`);
for (const [lang, text] of [['中文段', changelogZh], ['英文段', changelogEn]]) {
  check(`CHANGELOG 0.1.8 ${lang}覆盖两个新支持的 alpha`, /0\.4\.0-alpha\.1/.test(text) && /0\.4\.0-alpha\.2/.test(text));
  check(`CHANGELOG 0.1.8 ${lang}说明版本声明变化（engines.dsh）`, /engines\.dsh/.test(text));
  check(`CHANGELOG 0.1.8 ${lang}说明旧点号写法与 0.3.x 兼容`, /remote\.pluginInventory/.test(text) && /0\.3\.x/.test(text));
  check(`CHANGELOG 0.1.8 ${lang}如实写明 0.4 alpha 隔离无头装载烟测已做（两 alpha 加载成功），不是完整真机验收`,
    lang === '中文段'
      ? (text.includes('隔离无头装载烟测') && text.includes('两个宿主都成功加载插件 0.1.8') && text.includes('不是完整真机/界面/收窄/代理全链路验收结论'))
      : (text.includes('isolated headless load smoke test') && text.includes('both hosts loaded plugin 0.1.8 successfully') && text.includes('not full real-host, UI, narrowing or proxy end-to-end acceptance')));
}
// 宿主口径修正后的 CHANGELOG 必须两段都写对：includePrerelease、旧声明本来就放行、声明过窄、新上界。
check('CHANGELOG 0.1.8 中文段写明宿主 includePrerelease: true 口径', /includePrerelease: true/.test(changelogZh) && /plugin-compatibility\.ts/.test(changelogZh));
check('CHANGELOG 0.1.8 中文段写明旧声明本来就放行 alpha.1/alpha.2、问题是过窄（正式版/后续 0.4.x 装不上）', /本来就放行/.test(changelogZh) && /过窄/.test(changelogZh) && /而不是把两个 alpha 挡在门外/.test(changelogZh));
check('CHANGELOG 0.1.8 中文段写明新段 >=0.4.0-alpha.1 <0.4.1-0 与收紧后的 0.3.x 段 >=0.3.0-0 <0.4.0-0', changelogZh.includes('>=0.4.0-alpha.1 <0.4.1-0') && changelogZh.includes('>=0.3.0-0 <0.4.0-0'));
check('CHANGELOG 0.1.8 中文段不再出现旧的错误叙事（「因版本声明直接拒绝加载」「都是 false」「硬阻断」）', !/直接拒绝加载|都是 false|硬阻断/.test(changelogZh));
check('CHANGELOG 0.1.8 英文段写明宿主 includePrerelease: true 口径', /includePrerelease: true/.test(changelogEn) && /plugin-compatibility\.ts/.test(changelogEn));
check('CHANGELOG 0.1.8 英文段写明旧声明本来就放行 alpha.1/alpha.2、问题是过窄（正式版/后续 0.4.x 装不上）', /already admitted/.test(changelogEn) && /too narrow/.test(changelogEn) && /not blocking the two alphas/.test(changelogEn));
check('CHANGELOG 0.1.8 英文段写明新段 >=0.4.0-alpha.1 <0.4.1-0 与收紧后的 0.3.x 段 >=0.3.0-0 <0.4.0-0', changelogEn.includes('>=0.4.0-alpha.1 <0.4.1-0') && changelogEn.includes('>=0.3.0-0 <0.4.0-0'));
check('CHANGELOG 0.1.8 英文段不再出现旧的错误叙事（refused to load ... version declaration / evaluated to false / hard block）', !/refused to load the plugin on the version declaration|evaluated to false|hard block/i.test(changelogEn));

// —— t19：CHANGELOG 两段也必须同步「隔离无头装载烟测已做但不是完整真机验收」「兼容项不改运行时、同版本 lib 改动属于新工具默认收起修复」——
const CHANGELOG_T19_ZH = [
  ['隔离无头装载烟测已做（静态核对 + 离线守卫 + 隔离烟测三层）', '这些 0.4.0-alpha 结论来自对已发布宿主包的静态核对、离线确定性守卫与隔离无头装载烟测'],
  ['隔离 DSH_HOME 下分别安装两 alpha、profile link 本仓源码', '在隔离的 `DSH_HOME` 下分别安装 `@deepseek-ai/dsh` 0.4.0-alpha.1 与 0.4.0-alpha.2，profile 用 link 指向本仓源码'],
  ['两个宿主都成功加载插件 0.1.8', '两个宿主都成功加载插件 0.1.8'],
  ['boot.json 实读七项读数', 'boot.json` 实读：`version=0.1.8`、`enabled=true`、`narrow=true`、`hostLine=registry`、8 个注册全部 ok、`restrictFailed=null`、`ownership.ready=true`'],
  ['无 LLM 凭据、无 Web/设置页交互，restrictApplied=0、agentsSeen=0', '这次烟测没有 LLM 凭据、也没有 Web/设置页交互，故 `restrictApplied=0`、`agentsSeen=0`'],
  ['收窄没有实际触发，首条收窄请求/设置页 UI/设置统计路由/浏览器端取数都未验', '收窄没有实际触发，首条收窄请求、设置页 UI、设置/统计路由与浏览器端取数都未验'],
  ['只是隔离无头装载烟测，仅证明装得上/启动加载得出/注册全成，不是完整真机/界面/收窄/代理全链路验收结论', '它只是隔离无头装载烟测，仅证明「装得上、启动加载得出、注册全成」，不是完整真机/界面/收窄/代理全链路验收结论'],
  ['不得据此宣称完整真机验收或界面/收窄/代理全链路已获验收', '不得据此宣称完整真机验收或界面/收窄/代理全链路已获验收'],
  ['兼容项本身不改运行时；同版本 lib/*.js 改动属于新工具默认收起修复，与本兼容项无关', '0.4.0-alpha 兼容项本身不改运行时，同版本 `lib/*.js` 的改动属于新工具默认收起修复，与本兼容项无关'],
  ['这一项兼容不需要改 lib/settings-page.js，也没有为 0.4.0-alpha 改动任何运行时源码', '这一项兼容不需要改 `lib/settings-page.js`，也没有为 0.4.0-alpha 改动任何运行时源码'],
];
for (const [label, anchor] of CHANGELOG_T19_ZH) check(`CHANGELOG 0.1.8 中文段 t19 口径：${label}`, changelogZh.includes(anchor));
const CHANGELOG_T19_EN = [
  ['静态核对 + 离线守卫 + 隔离无头装载烟测三层', 'static analysis of the released host packages, the offline deterministic guard and an isolated headless load smoke test'],
  ['两 alpha 在隔离 DSH_HOME 下分别安装、profile link 本仓源码', '`@deepseek-ai/dsh` 0.4.0-alpha.1 and 0.4.0-alpha.2 were each installed under an isolated `DSH_HOME` with a profile linking this source tree'],
  ['两宿主都成功加载插件 0.1.8', 'both hosts loaded plugin 0.1.8 successfully'],
  ['boot.json 七项读数原句', 'boot.json: `version=0.1.8`, `enabled=true`, `narrow=true`, `hostLine=registry`, all 8 registrations ok, `restrictFailed=null`, `ownership.ready=true`'],
  ['无 LLM 凭据、无 Web/设置页交互，restrictApplied=0、agentsSeen=0', 'That smoke test had no LLM credentials and no Web/settings-page interaction: `restrictApplied=0` and `agentsSeen=0`'],
  ['收窄没有实际触发；首条收窄请求/设置页 UI/设置统计路由/浏览器端取数都未测', 'narrowing was not actually triggered, and the first narrowed request, settings-page UI, settings/stats routes and browser-side fetch remain untested'],
  ['只是隔离无头装载烟测，不是完整真机/界面/收窄/代理端到端验收', 'It is an isolated headless load smoke test only — it shows the plugin installs, boots and registers (all 8 registrations ok), and it is not full real-host, UI, narrowing or proxy end-to-end acceptance'],
  ['不得据此声称 UI/收窄/代理端到端覆盖，也不得当作完整真机验收', 'no claim of UI, narrowing or proxy end-to-end coverage may be based on it, and it must not be presented as full real-host acceptance'],
  ['兼容项本身不改运行时；同版本 lib/*.js 改动属于新工具默认收起修复，与本兼容项无关', 'the 0.4.0-alpha compatibility item itself changes no runtime code, and the `lib/*.js` changes in this same release belong to the new-tool default-hidden bug fix, unrelated to this compatibility work'],
  ['这一项兼容不需要改 lib/settings-page.js，也没有为 0.4.0-alpha 改动任何运行时源码', 'this compatibility item requires no change to `lib/settings-page.js`, and no runtime source was changed for 0.4.0-alpha'],
];
for (const [label, anchor] of CHANGELOG_T19_EN) check(`CHANGELOG 0.1.8 英文段 t19 口径：${label}`, changelogEn.includes(anchor));
check('CHANGELOG 0.1.8 中文段不再出现旧的「尚未在 0.4.0-alpha…真机」「本版不修改」口径',
  !/尚未在[^\n]{0,20}真机|本版不修改|没有在隔离环境|从未在隔离/.test(changelogZh));
check('CHANGELOG 0.1.8 英文段不再出现旧的 "not been run on a real … host" / "this release does not modify runtime" 口径',
  !/not been run on a real|this release (?:does not|doesn't|did not|has not) (?:modify|change)|no runtime source was changed in this (?:release|version)/i.test(changelogEn));
const changelogOverclaimHits = realClaimHits(changelogZh, ZH_REAL_CLAIM_PATTERNS).concat(realClaimHits(changelogEn, EN_REAL_CLAIM_PATTERNS));
check('CHANGELOG 0.1.8 中英两段否定断言：不出现完整真机/界面/全链路验收通过、已验完整功能等过称措辞', changelogOverclaimHits.length === 0, changelogOverclaimHits.join(' | '));

// 本次修复的用户视角变化也必须两段都写清楚（不能只写宿主兼容）。
const fixFactsZh = [
  ['新工具默认收起', /新工具[^\n]{0,20}收起|默认设为收起|默认收起/],
  ['真正落账到 hiddenTools', /hiddenTools/],
  ['下一轮/新会话/重启会复现的旧行为已修', /重启/],
  ['改名继承隐藏', /改名[^\n]{0,20}(?:继承|沿用)|继承[^\n]{0,20}隐藏/],
  ['写回失败重试', /写回失败/],
];
const fixFactsEn = [
  ['new tools default-hidden', /new tools?[^\n]{0,20}(?:default-hidden|default hidden)/i],
  ['actually recorded in hiddenTools', /hiddenTools/],
  ['next round / new session / restart behaviour fixed', /restart/i],
  ['renamed tool inherits the hidden state', /renam[^\n]{0,40}inherit|inherit[^\n]{0,40}hidden/i],
  ['failed write-back is retried', /write fails|failed write-back/i],
];
for (const [label, pattern] of fixFactsZh) check(`CHANGELOG 0.1.8 中文段覆盖本次修复：${label}`, pattern.test(changelogZh));
for (const [label, pattern] of fixFactsEn) check(`CHANGELOG 0.1.8 英文段覆盖本次修复：${label}`, pattern.test(changelogEn));

// —— 0.1.8 最终回归断言数字（t13 / t16 根因返工后的实证值）与保存信号 / 竞态的用户口径 ——
// 实测（沙箱内 `node scripts/verify-rename-inference.mjs`）输出：
//   [信息] 本脚本断言条数：162 ／ HEAD 基线：46 条
//   结论：通过 —— 162 项断言全部兑现（本单改动前 36 条 ／ HEAD 基线 46 条）
// 因此相对 HEAD 基线新增 = 162 − 46 = 116 条。这里只锁 CHANGELOG 里写的回归断言数字（不把守卫自己的断言数写进 CHANGELOG）。
const REGRESSION_BASELINE = 46;
const REGRESSION_ADDED = 116;
const REGRESSION_FINAL = 162;
check('回归断言数字自洽：基线 46 + 新增 116 = 最终 162', REGRESSION_BASELINE + REGRESSION_ADDED === REGRESSION_FINAL);
const zhRegressionAnchor = '仓库内还补了 116 条回归与变异断言（`scripts/verify-rename-inference.mjs` 的断言从基线 46 条增至 162 条）';
check('CHANGELOG 0.1.8 中文段回归断言数字锚定最终实证值（新增 116 / 基线 46 / 最终 162）', changelogZh.includes(zhRegressionAnchor));
const enRegressionAnchor = 'The repository adds 116 regression and mutation assertions (the assertion count of `scripts/verify-rename-inference.mjs` rises from a baseline of 46 to 162)';
check('CHANGELOG 0.1.8 英文段回归断言数字与中文段一致（adds 116 / baseline 46 to 162）', changelogEn.includes(enRegressionAnchor));
const STALE_REGRESSION_PATTERNS = [
  ['旧值 72 条 / adds 72 / 72 regression', /72\s*条(?:回归|变异)|(?:adds?|added)\s+72\s+regression|72\s+regression and mutation/i],
  ['旧总数/旧新增 118（t1 中间态）', /增至\s*118\s*条|\bto\s+118\b|(?:新增|adds?|added)\s*118\s*(?:条|regression|assertions?)/i],
  ['中间态 150（t13 后、t16 前）', /增至\s*150\s*条|\bto\s+150\b|(?:新增|adds?|added)\s*150\s*(?:条|regression|assertions?)/i],
  ['「新增 N 条回归与变异断言」的 N 不是 116', /(?:新增|adds?|added)\s*(?!116(?:\D|$))\d+\s*(?:条回归与变异断言|regression and mutation assertions?)/i],
  ['「从基线 N 条增至 M 条」不是 46 → 162', /从基线\s*(?!46(?:\D|$))\d+\s*条增至|from a baseline of\s+(?!46(?:\D|$))\d+\s+to\s+(?!162(?:\D|$))\d+/i],
];
for (const [label, re] of STALE_REGRESSION_PATTERNS) {
  check(`CHANGELOG 0.1.8 两段都不含过期回归计数（${label}）`, !re.test(changelogZh) && !re.test(changelogEn));
}

const SAVE_SEMANTICS_ZH = [
  ['只有真正保存工具常驻名单才按用户名单定档', '只有你真正保存了工具常驻名单（隐藏名单 `hiddenTools` 成功写入），插件才按你的名单定档并让待定项让位'],
  ['明确存为常驻的工具不会再被自动补回隐藏名单', '你明确存为常驻的工具不会再被自动补回隐藏名单'],
  ['只改开关键或打开/刷新设置页不会误取消待定', '只改「新出现的工具默认」开关、或只是打开/刷新设置页，不会误取消还在等待自动补记的新工具'],
  ['只改开关/刷新页面后新工具照常补记且不覆盖刚保存的开关', '它们之后照常补记，你刚保存的开关也不会被覆盖'],
  ['自动补记途中用户保存则整批在途补记作废', '这一批在途补记整批作废'],
  ['整批作废不覆盖用户刚保存的名单', '不会覆盖你刚保存的名单'],
  ['已存为常驻的不加回隐藏名单', '也不会把已存为常驻的工具再加回隐藏名单'],
  ['之后新出现的工具按新规则继续补记', '之后新出现的工具再按新规则继续补记'],
];
for (const [label, anchor] of SAVE_SEMANTICS_ZH) {
  check(`CHANGELOG 0.1.8 中文段保存信号/竞态口径：${label}`, changelogZh.includes(anchor));
}
const SAVE_SEMANTICS_EN = [
  ['only actually saving the tool resident list settles pending against the user list', 'Only when you actually save the tool resident list (the hidden list `hiddenTools` is successfully written) does the plugin settle pending items against your list'],
  ['tools explicitly saved as resident are never added back', 'tools you explicitly saved as resident are never added back to the hidden list'],
  ['changing only the switch or opening/refreshing the page does not accidentally cancel pending backfill', 'Changing only the "new tools default" switch, or simply opening or refreshing the settings page, does not accidentally cancel new tools that are still waiting for automatic backfill'],
  ['those tools are still backfilled and the saved switch is not overwritten', 'they are backfilled as usual and the switch you just saved is not overwritten'],
  ['in-flight batch is discarded on user save', 'that whole in-flight batch is discarded'],
  ['discarded batch does not overwrite the list the user just saved', 'does not overwrite the list you just saved'],
  ['tool saved as resident is not added back to the hidden list', 'does not add a tool you saved as resident back to the hidden list'],
  ['tools appearing later are backfilled under the new state', 'tools that appear later are backfilled under the new state'],
];
for (const [label, anchor] of SAVE_SEMANTICS_EN) {
  check(`CHANGELOG 0.1.8 英文段保存信号/竞态口径：${label}`, changelogEn.includes(anchor));
}
const STALE_SAVE_SEMANTICS = [
  ['只改开关键也清待定 / 只保存开关也会取消待定', /(?:只|仅)(?:改|保存)(?:开关键|开关)[^\n]{0,16}(?:也|就)?(?:会)?(?:清(?:空)?|取消)[^\n]{0,6}待定/],
  ['saving only the switch clears/cancels pending', /(?:changing|saving) only (?:the )?switch[^\n]{0,40}(?:clears?|cancels?)[^\n]{0,20}pending/i],
  ['opening/refreshing the page counts as a user save', /(?:打开|刷新)(?:页面|设置页)[^\n]{0,20}(?:算作|视为|等于)用户保存|opening or refreshing the (?:settings )?page[^\n]{0,30}(?:counts? as|cancels?)[^\n]{0,20}(?:user save|pending)/i],
];
for (const [label, re] of STALE_SAVE_SEMANTICS) {
  check(`CHANGELOG 0.1.8 两段都不含过时的保存语义（${label}）`, !re.test(changelogZh) && !re.test(changelogEn));
}

// —— t4：CHANGELOG 0.1.8 中英两段补本轮三项合并内容与「尚未推送远端的合并补丁、仍为 0.1.8」——
const CHANGELOG_T4_ZH = [
  ['本轮合并补丁日期与版本仍为 0.1.8', '本轮合并补丁（2026-12-27，版本仍为 0.1.8）'],
  ['有统计时只显示「N 个工具 · 已勾 n · 已勾合计 K 次调用」，无统计时只显示「N 个工具 · 已勾 n」', '有生效统计结果时是「N 个工具 · 已勾 n · 已勾合计 K 次调用」，没有统计结果时是「N 个工具 · 已勾 n」'],
  ['全勾 14 个工具时已勾合计 2,169 只出现一次', '全勾 14 个工具时「已勾合计 2,169 次调用」只出现一次'],
  ['部分勾选 14 个工具已勾 6 个时显示已勾合计 110', '部分勾选 14 个工具、已勾 6 个时显示「已勾合计 110 次调用」'],
  ['全未勾显示已勾合计 0 次调用', '全未勾时显示「已勾合计 0 次调用」'],
  ['工具行次数、排序、统计计算缓存、显隐判定与保存不变', '工具行各自的调用次数、排序口径、统计计算与缓存、显隐判定和勾选保存都不变'],
  ['客户端清单删除旧设置包 @deepseek-ai/dsh-client-ui-settings-plugins', '`dsh.client.inject` 删除了 `@deepseek-ai/dsh-client-ui-settings-plugins`'],
  ['清单只保留四个实际客户端包', '清单只保留实际使用的四个客户端包：`@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-locale`、`@deepseek-ai/dsh-client-ui-settings`、`@deepseek-ai/dsh-api-remotes`'],
  ['旧点号保留：0.3.x 需要、0.4.0-rc.1 仍接受；是迁移风险不是当前故障', '0.3.x 需要它、0.4.0-rc.1 仍接受它，这是将来迁移宿主时的风险，不是当前故障'],
  ['本机实际安装并运行的是 0.4.0-rc.1 候选版、不是 0.4.0 正式版', '本机实际安装并运行的是 DSH 0.4.0-rc.1（候选版，用户所说的 0.4.0），不是 0.4.0 正式版'],
  ['删除 scripts/fix-client-inject.cjs', '删除 `scripts/fix-client-inject.cjs`'],
  ['从 verify-no-local-paths 的 LEGACY-SCRATCH 白名单移除它的豁免条目（其余 18 条保留）', '同时从 `scripts/verify-no-local-paths.mjs` 的 LEGACY-SCRATCH 白名单里移除它的豁免条目（其余 18 条白名单保留）'],
  ['版本保持 0.1.8、不抬为 0.1.9', '0.1.8 版本号保持不变，不抬为 0.1.9'],
  ['是尚未推送远端的合并补丁', '这是一个尚未推送远端的合并补丁'],
  ['尚未推送到远端仓库、也未发布到 npm', '目前尚未推送到远端仓库、也未发布到 npm'],
];
for (const [label, anchor] of CHANGELOG_T4_ZH) check(`CHANGELOG 0.1.8 中文段 t4 口径：${label}`, changelogZh.includes(anchor));
const CHANGELOG_T4_EN = [
  ['Merged patch date and still version 0.1.8', 'Merged patch for this round (2026-12-27, still version 0.1.8)'],
  ['有统计读 N tools · n selected · ticked total K calls，无统计读 N tools · n selected', 'with a stats result in effect it reads `N tools · n selected · ticked total K calls`, and without a stats result it reads `N tools · n selected` with no call total at all'],
  ['全勾 14 个工具时 ticked total 2,169 calls 只出现一次', 'with all 14 tools ticked, `ticked total 2,169 calls` appears exactly once'],
  ['部分勾选 6/14 时 ticked total 110 calls', 'with a partial tick of 6 out of 14 tools it shows `ticked total 110 calls`'],
  ['全未勾时 ticked total 0 calls', 'with nothing ticked it shows `ticked total 0 calls`'],
  ['工具行次数、排序、统计计算缓存、显隐判定与保存不变', 'Call counts on the tool rows, the sorting rule, statistics calculation and caching, visibility decisions and saving a selection are all unchanged'],
  ['客户端清单 drops 旧设置包 @deepseek-ai/dsh-client-ui-settings-plugins', '`dsh.client.inject` drops `@deepseek-ai/dsh-client-ui-settings-plugins`'],
  ['清单只保留四个实际客户端包', 'the list keeps only the four client packages actually used: `@deepseek-ai/dsh-client-ui-slots`, `@deepseek-ai/dsh-client-locale`, `@deepseek-ai/dsh-client-ui-settings` and `@deepseek-ai/dsh-api-remotes`'],
  ['旧点号保留：0.3.x 需要、0.4.0-rc.1 仍接受；是迁移风险不是当前故障', '0.3.x needs it and 0.4.0-rc.1 still accepts it, so it is a migration risk for a future host upgrade, not a current failure'],
  ['本机实际安装并运行的是 0.4.0-rc.1 候选版、不是 0.4.0 正式版', 'The host actually installed and running on this machine is DSH 0.4.0-rc.1 (a release candidate, what the user calls 0.4.0), not the 0.4.0 final release'],
  ['删除 scripts/fix-client-inject.cjs', '`scripts/fix-client-inject.cjs` is removed'],
  ['从 verify-no-local-paths 的 LEGACY-SCRATCH 白名单移除它的豁免条目（其余 18 条保留）', 'Its LEGACY-SCRATCH whitelist exception is removed from `scripts/verify-no-local-paths.mjs` as well (the other 18 whitelist entries stay)'],
  ['版本保持 0.1.8、不抬为 0.1.9', 'The version stays 0.1.8 and is not bumped to 0.1.9'],
  ['是尚未推送远端的合并补丁', 'This is a merged patch not yet pushed to a remote'],
  ['尚未推送到远端仓库、也未发布到 npm', 'has not yet been pushed to a remote repository and has not been published to npm'],
];
for (const [label, anchor] of CHANGELOG_T4_EN) check(`CHANGELOG 0.1.8 英文段 t4 口径：${label}`, changelogEn.includes(anchor));
check('CHANGELOG 0.1.8 中英两段都不再出现旧组头模板（N 个工具 · M 次调用 / N tools · M calls）',
  !changelogZh.includes('N 个工具 · M 次调用') && !changelogEn.includes('N tools · M calls'));
check('CHANGELOG 0.1.8 中英两段都不把 rc.1 写成 0.4.0 正式版', !RC_AS_FINAL_ZH.test(changelogZh) && !RC_AS_FINAL_EN.test(changelogEn));

// —— t4：宿主事实口径的禁回退断言（各文档都不得把 rc.1 写成 0.4.0 正式版；与正向锚点互补）——
const HOST_FACT_DOCS = [
  ['README.md 顶部', readmeTop ?? ''],
  ['docs/README.zh.md 顶部', readmeZhTop ?? ''],
  ['docs/upgrade-host-0.4.0.md', upgradeDoc],
  ['docs/platform-matrix.md', platformMatrix],
  ['CHANGELOG 0.1.8 中文段', changelogZh],
  ['CHANGELOG 0.1.8 英文段', changelogEn],
];
for (const [rel, text] of HOST_FACT_DOCS) {
  check(`t4 宿主事实否定断言：${rel} 不把 0.4.0-rc.1 写成 0.4.0 正式版`, !RC_AS_FINAL_ZH.test(text) && !RC_AS_FINAL_EN.test(text));
}

// —— t4：本轮实测记录与索引 ——
const T4_MEASUREMENT_REL = 'docs/measurements/2026-12-27-0.1.8-宿主0.4与包标题简化.md';
const t4Measurement = readOptional(T4_MEASUREMENT_REL);
const measurementIndex = readOptional('docs/measurements/README.md') ?? '';
check(`本轮实测记录 ${T4_MEASUREMENT_REL} 存在且非空`, typeof t4Measurement === 'string' && t4Measurement.trim().length > 500, typeof t4Measurement === 'string' ? `${t4Measurement.length} 字符` : '不存在');
check('docs/measurements/README.md 索引已收录本轮记录（文件名 + 主题含 0.4.0-rc.1 与包标题简化）',
  measurementIndex.includes('`2026-12-27-0.1.8-宿主0.4与包标题简化.md`') && measurementIndex.includes('0.4.0-rc.1') && measurementIndex.includes('包标题'));
const T4_MEASUREMENT_ANCHORS = [
  ['只写实测读数、待验证边界：集成后真机重载与网页端最终点验尚未进行，由队长收尾', '集成后真机重载与网页端最终点验尚未进行，由队长收尾'],
  ['本机实际宿主 DSH 0.4.0-rc.1 候选版（用户所说的 0.4.0）', 'DSH 0.4.0-rc.1'],
  ['rc.1 boot/runtime 实读（version=0.1.8、hostLine=registry、restrictFailed=null、restrictApplied=41、denyCount=189、keptCount=38、agentsInstalled=6）', '`version=0.1.8`、`hostLine=registry`、`restrictFailed=null`、`restrictApplied=41`、`denyCount=189`、`keptCount=38`、`agentsInstalled=6`'],
  ['t2 全勾 14 工具已勾合计 2,169 只显示一次', '2,169'],
  ['t2 部分勾选 14/6 已勾合计 110', '110'],
  ['t2 变异 16/16 被抓住', '16/16'],
  ['t3 守卫 330/330、原位变异 exit 1', '330/330'],
  ['t10 删脚本与白名单例外、verify-no-local-paths 100 文本文件/未豁免命中 0 处/白名单 18 条', '100 个文本文件'],
  ['尚未推送远端、版本保持 0.1.8', '尚未推送远端'],
];
for (const [label, anchor] of T4_MEASUREMENT_ANCHORS) {
  check(`本轮实测记录锚点：${label}`, typeof t4Measurement === 'string' && t4Measurement.includes(anchor));
}
if (typeof t4Measurement === 'string') {
  const t4MeasurementClaimHits = realClaimHits(t4Measurement, ZH_REAL_CLAIM_PATTERNS).concat(realClaimHits(t4Measurement, EN_REAL_CLAIM_PATTERNS));
  check('本轮实测记录否定断言：不把未做的集成后重载/网页端最终点验写成已通过，不出现过称措辞', t4MeasurementClaimHits.length === 0, t4MeasurementClaimHits.join(' | '));
  check('本轮实测记录明确写出待验证边界句子', t4Measurement.includes('集成后真机重载与网页端最终点验尚未进行，由队长收尾'));
}

// —— t12：用户选定图标（方案 9「工具箱 + 对勾」）的文档口径；真机页面显示只写待补验，不预先声称已显示 ——
const README_ICON_EN_ANCHORS = [
  ['有插件图标小节', '## Plugin icon'],
  ['icon.svg 是用户选定的原创图标（方案 9 工具箱 + 对勾）', '`icon.svg` at the repository root is the original plugin icon chosen by the user (option 9, "toolbox + checkmark")'],
  ['透明底 36×36 SVG、蓝色工具箱配暖金提手与对勾', 'a transparent-background 36×36 SVG with a blue toolbox, a warm-gold handle and a warm-gold checkmark'],
  ['Plugin Manager 通过 ./icon 导出读取', 'Plugin Manager reads the icon via the `./icon` export'],
  ['设置页导航用同母题 currentColor 单色线性版', 'monochrome line version of the same toolbox + checkmark in `currentColor`'],
  ['真机显示未点验、留待队长集成重载后补验', "whether the real Plugin Manager list and settings page actually show the icon on screen has not been checked yet and is left to the captain's point check after integration and host reload"],
];
for (const [label, anchor] of README_ICON_EN_ANCHORS) check(`README.md t12 图标说明锚点：${label}`, readme.includes(anchor));
const README_ICON_ZH_ANCHORS = [
  ['有插件图标小节', '## 插件图标'],
  ['icon.svg 是用户选定的原创图标（方案 9 工具箱 + 对勾）', '仓库根的 `icon.svg` 是用户选定的原创插件图标（方案 9「工具箱 + 对勾」）：透明底 36×36 SVG，蓝色工具箱配暖金提手与暖金对勾'],
  ['Plugin Manager 通过 ./icon 导出读取', 'Plugin Manager 因此可以经 `./icon` 导出读取图标'],
  ['设置页导航用同母题 currentColor 单色线性版、旧双滑杆已删', '设置页导航入口使用同一母题的单色线性版本（`currentColor`，由 `createNavIcon` 绘制），旧的双滑杆图标已删除'],
  ['真机显示未点验、留待队长集成并重载宿主后补验', '真机插件列表与设置页里图标在屏幕上实际显示成什么样，尚未点验，留待队长在集成并重载宿主后补验'],
];
for (const [label, anchor] of README_ICON_ZH_ANCHORS) check(`docs/README.zh.md t12 图标说明锚点：${label}`, readmeZh.includes(anchor));
const CHANGELOG_T12_ZH = [
  ['新增由用户选定的原创插件图标「工具箱 + 对勾」', '新增由用户选定的原创插件图标「工具箱 + 对勾」'],
  ['用户从多个方案中选定的方案 9', '用户从多个方案中选定的方案 9'],
  ['透明底 36×36 SVG，蓝色工具箱配暖金提手与对勾', '透明底 36×36 SVG**，蓝色工具箱配暖金提手与对勾'],
  ['package.json 新增 exports["./icon"] 指向 ./icon.svg 并列入 files', '`package.json` 新增 `exports["./icon"]` 指向 `./icon.svg`，并把 `icon.svg` 列入 `files`'],
  ['Plugin Manager 通过 ./icon 导出读取', 'Plugin Manager 通过 `./icon` 导出读取它'],
  ['设置页导航改为同母题单色线性版（currentColor、24×24、默认 16px、旧双滑杆已删）', '设置页导航入口改为同一母题的单色线性版本（`currentColor`、`viewBox 0 0 24 24`、默认 16 px，旧的「两根滑杆」图标已删）'],
  ['真机图标肉眼显示尚未点验，待队长集成重载后补验', '真机插件列表/设置页里的图标肉眼显示尚未点验，待队长集成重载后补验'],
];
for (const [label, anchor] of CHANGELOG_T12_ZH) check(`CHANGELOG 0.1.8 中文段 t12 图标口径：${label}`, changelogZh.includes(anchor));
const CHANGELOG_T12_EN = [
  ['New original plugin icon chosen by the user — toolbox + checkmark', 'New original plugin icon chosen by the user — "toolbox + checkmark"'],
  ['option 9 selected by the user from several proposals', 'option 9 selected by the user from several proposals'],
  ['transparent-background 36×36 SVG, blue toolbox with warm-gold handle and checkmark', 'a **transparent-background 36×36 SVG** showing a blue toolbox with a warm-gold handle and a warm-gold checkmark'],
  ['package.json adds exports["./icon"] and lists icon.svg in files', '`package.json` adds `exports["./icon"]` pointing at `./icon.svg` and lists `icon.svg` in `files`'],
  ['Plugin Manager reads the icon through the ./icon export', 'Plugin Manager reads the icon through the `./icon` export'],
  ['settings-page navigation switches to monochrome line version of same motif', 'the settings-page navigation entry switches to a monochrome line version of the same motif (`currentColor`, `viewBox 0 0 24 24`, default 16 px, with the old "two sliders" glyph removed)'],
  ['on-screen appearance not checked yet; captain will verify after integration and host reload', 'The actual on-screen appearance of the icon in the real plugin list and settings page has not been checked yet; the captain will verify it after integration and host reload'],
];
for (const [label, anchor] of CHANGELOG_T12_EN) check(`CHANGELOG 0.1.8 英文段 t12 图标口径：${label}`, changelogEn.includes(anchor));
if (typeof t4Measurement === 'string') {
  const T12_MEASUREMENT_ANCHORS = [
    ['有「选定图标与验证」一节', '## 7. 选定图标与验证'],
    ['用户选定方案 9「工具箱 + 对勾」', '方案 9「工具箱 + 对勾」'],
    ['原稿/最终 icon.svg 1,367 字节与 sha256', '**1,367 字节**，sha256 `64e9ce91a8c11fa28c1cae35e7f385bbc4c1bc44fdff4f3a4a8e50cd6eeaaf1e`'],
    ['透明底 36×36 SVG 与自包含说明', '**透明底 36×36 SVG**'],
    ['package.json exports["./icon"] 与 files 含 icon.svg', '`exports["./icon"]` = `"./icon.svg"`'],
    ['files 含 icon.svg', '`files` 含 `"icon.svg"`'],
    ['新产物 lib/client.js 492,909 B 与 sha256', '`lib/client.js` **492,909 B** sha256 `0a9decfcff3e5e21e3979041124b43e33094159771e6e585ae556b86736c40bf`'],
    ['新产物 docs/settings-preview.html 533,996 B 与 sha256', '`docs/settings-preview.html` **533,996 B** sha256 `64d3bc7d3204f9a4fb56fb6b03e289a3a610a27a2eda9409cf402e8442e53fad`'],
    ['host-compat 新总数 502', '**502 条断言通过**'],
    ['newtool-ui 新总数 43', '**43 条断言通过**'],
    ['t11 整脚本变异 7/7 CAUGHT', '**7/7 CAUGHT**'],
    ['t8 复核更正宿主来源措辞', 't8 复核更正：本机没有名为 `dsh-desktop-runtime` / `dsh-desktop` 的已安装包名'],
    ['真机插件列表/设置页图标肉眼显示尚未进行、由队长集成重载后补验，当前只完成资源/产物/自动化验证', '真机插件列表 / 设置页图标的肉眼显示尚未进行，由队长在集成重载后补验；当前只完成资源、生成产物与自动化验证，不预先声称真机页面已显示该图标'],
  ];
  for (const [label, anchor] of T12_MEASUREMENT_ANCHORS) check(`本轮实测记录 t12 图标/措辞锚点：${label}`, t4Measurement.includes(anchor));
  check('本轮实测记录 t12：旧的不精确宿主来源措辞 dsh-desktop-runtime / dsh-desktop 只出现在更正说明里，不再被写成已安装包',
    !/本机实际安装 `@deepseek-ai\/dsh` \/ `dsh-desktop-runtime` \/ `dsh-desktop` 均为/.test(t4Measurement)
    && !/^- 安装包：`@deepseek-ai\/dsh`、`dsh-desktop-runtime`、`dsh-desktop` 均/m.test(t4Measurement));
}

/* ───────────────────────── ⑤ 插件图标资源：方案9「工具箱 + 对勾」icon.svg 与 package.json 导出/打包清单（2026-12-27 t11） ───────────────────────── */

/*
 * 用户选定的插件图标：仓库根 icon.svg = 方案9“工具箱 + 打勾”（彩色母版，36×36，透明底）。
 *   · 自包含：只用白名单 SVG 标签；无 script/style/text/image/foreignObject 等，无事件处理器/内联 style，
 *     无 href、无外部 url()；无覆盖整画布的底板 rect；体积 ≤ 256 KiB；
 *   · 保留 <title>/<desc>，含选定方案的两个渐变 id（tv-tb-body / tv-tb-gold）与特征几何/配色；
 *   · package.json 必须用 exports["./icon"] 指向它，并把它列进 files（随 npm 包发布）。
 * 同时用纯内存变异自检证明守卫有牙（删导出/改指向/files 漏项；注入 script/style/text/href/外链 url()/
 * 整画布底板/超 256KiB/改小尺寸/改掉特征几何或渐变 id）—— 真仓与真实 profile 一个字都不写。
 * 旧双滑杆导航图标的回退由 scripts/verify-settings-newtool-ui.mjs ⑬ 守卫（见该脚本）。
 */

console.log('');
console.log('== ⑤ 插件图标资源：icon.svg（方案9 工具箱+对勾，36×36 自包含）+ package.json 的 ./icon 导出与 files ==');

const ICON_SVG_REL = 'icon.svg';
const ICON_SVG_MAX_BYTES = 256 * 1024;
const ICON_SVG_ALLOWED_TAGS = new Set(['svg', 'title', 'desc', 'defs', 'lineargradient', 'stop', 'path', 'rect', 'circle']);
const ICON_SVG_ALLOWED_URL_REFS = new Set(['#tv-tb-body', '#tv-tb-gold']);

/** 取一段标签属性里的值（双/单引号均可；取不到 ⇒ null）。 */
function iconAttr(attrs, name) {
  const m = String(attrs).match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']([^"']*)["']`, 'i'));
  return m ? m[1] : null;
}

/**
 * icon.svg 结构/安全违规清单（空数组 = 通过）。
 * 覆盖：体积上限、根声明（xmlns / 36×36 / viewBox 0 0 36 36）、标签白名单、事件处理器、
 * 内联 style、href、url() 只许引用两个内部渐变、javascript:/@import、整画布底板 rect。
 */
function iconSvgViolations(svgText, bytes) {
  const text = String(svgText ?? '');
  const issues = [];
  if (Number(bytes) > ICON_SVG_MAX_BYTES) issues.push(`体积 ${bytes} 字节超过 256 KiB（${ICON_SVG_MAX_BYTES}）`);
  const root = text.match(/<svg\b([^>]*)>/i);
  if (!root) {
    issues.push('没有 <svg> 根');
    return issues;
  }
  const rootAttrs = root[1];
  if (iconAttr(rootAttrs, 'xmlns') !== 'http://www.w3.org/2000/svg') issues.push('根缺 xmlns="http://www.w3.org/2000/svg"');
  if (iconAttr(rootAttrs, 'width') !== '36') issues.push(`根 width 不是 36（实际 ${JSON.stringify(iconAttr(rootAttrs, 'width'))}）`);
  if (iconAttr(rootAttrs, 'height') !== '36') issues.push(`根 height 不是 36（实际 ${JSON.stringify(iconAttr(rootAttrs, 'height'))}）`);
  if (iconAttr(rootAttrs, 'viewBox') !== '0 0 36 36') issues.push(`根 viewBox 不是 "0 0 36 36"（实际 ${JSON.stringify(iconAttr(rootAttrs, 'viewBox'))}）`);
  for (const m of text.matchAll(/<\s*\/?\s*([A-Za-z][\w:-]*)\b/g)) {
    const tag = m[1].toLowerCase();
    if (!ICON_SVG_ALLOWED_TAGS.has(tag)) issues.push(`出现不允许的标签 <${m[1]}>`);
  }
  if (/\son[a-z]+\s*=/i.test(text)) issues.push('出现事件处理器属性 on*=…');
  if (/\sstyle\s*=/i.test(text)) issues.push('出现内联 style 属性');
  if (/\s(?:xlink:)?href\s*=/i.test(text)) issues.push('出现 href / xlink:href（不允许任何外链或引用）');
  for (const m of text.matchAll(/url\(\s*['"]?([^)'"]*)['"]?\s*\)/gi)) {
    const target = String(m[1] || '').trim();
    if (!ICON_SVG_ALLOWED_URL_REFS.has(target)) issues.push(`url() 引用了非内部渐变（${target || '空'}）`);
  }
  if (/javascript\s*:/i.test(text)) issues.push('出现 javascript:');
  if (/@import/i.test(text)) issues.push('出现 @import');
  for (const m of text.matchAll(/<rect\b([^>]*)>/gi)) {
    const attrs = m[1];
    const w = Number.parseFloat(iconAttr(attrs, 'width') ?? '');
    const h = Number.parseFloat(iconAttr(attrs, 'height') ?? '');
    if (Number.isFinite(w) && Number.isFinite(h) && w >= 36 && h >= 36) issues.push('出现覆盖整画布的 rect（自带底板）');
  }
  return issues;
}

/** 选定方案9（icon.svg 母版）的特征：两个渐变 id、蓝箱/暖金勾配色、提手/圆角箱体/箱口线/对勾/两颗铆钉、title/desc。 */
const ICON_SVG_FEATURE_MARKERS = [
  ['渐变 id tv-tb-body', 'id="tv-tb-body"'],
  ['渐变 id tv-tb-gold', 'id="tv-tb-gold"'],
  ['蓝色箱体渐变起点 #4F8CFF', 'stop-color="#4F8CFF"'],
  ['蓝色箱体渐变终点 #1F55DE', 'stop-color="#1F55DE"'],
  ['暖金提手/对勾渐变起点 #FFD15C', 'stop-color="#FFD15C"'],
  ['暖金提手/对勾渐变终点 #F59E0B', 'stop-color="#F59E0B"'],
  ['提手路径 M12.8 13V10.9…', 'M12.8 13V10.9C12.8 8.75 14.35 7.2 16.5 7.2H19.5C21.65 7.2 23.2 8.75 23.2 10.9V13'],
  ['圆角箱体 rect', 'x="5.1" y="12" width="25.8" height="19" rx="5"'],
  ['箱口横线 M5.2 17.3H30.8', 'M5.2 17.3H30.8'],
  ['箱身中央对勾 M11.2 23.1L15.5 27.2L24.2 18.5', 'M11.2 23.1L15.5 27.2L24.2 18.5'],
  ['深蓝细节描边 #153EAE', 'stroke="#153EAE"'],
  ['左侧铆钉 (7.5,14.6) r=1.1', 'cx="7.5" cy="14.6" r="1.1"'],
  ['右侧铆钉 (28.5,14.6) r=1.1', 'cx="28.5" cy="14.6" r="1.1"'],
];

function iconFeatureViolations(svgText) {
  const text = String(svgText ?? '');
  const issues = [];
  for (const [label, marker] of ICON_SVG_FEATURE_MARKERS) {
    if (!text.includes(marker)) issues.push(`缺特征：${label}`);
  }
  const title = (text.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '';
  const desc = (text.match(/<desc>([\s\S]*?)<\/desc>/) || [])[1] || '';
  if (!title.trim() || !/工具箱/.test(title) || !/勾/.test(title)) issues.push('<title> 缺失或未写明工具箱/勾选');
  if (!desc.trim() || !/工具箱/.test(desc) || !/对勾/.test(desc)) issues.push('<desc> 缺失或未写明工具箱/对勾');
  return issues;
}

/** package.json 的图标导出/打包违规清单：exports["./icon"] 必须指向 ./icon.svg，files 必须含 icon.svg。 */
function iconManifestViolations(manifest) {
  const issues = [];
  if (manifest?.exports?.['./icon'] !== './icon.svg') issues.push("exports['./icon'] 未指向 './icon.svg'");
  if (!Array.isArray(manifest?.files) || !manifest.files.includes('icon.svg')) issues.push("files 缺 'icon.svg'");
  return issues;
}

const iconSvgPath = path.join(ROOT, ICON_SVG_REL);
let iconStat = null;
try { iconStat = fs.statSync(iconSvgPath); } catch { iconStat = null; }
const iconSvgExists = Boolean(iconStat && iconStat.isFile());
const iconSvgBuf = iconSvgExists ? fs.readFileSync(iconSvgPath) : Buffer.alloc(0);
const iconSvgText = iconSvgBuf.toString('utf8');

check(
  `icon.svg 存在且为仓库根普通文件 ${ICON_SVG_REL}，体积 ≤ 256 KiB（${ICON_SVG_MAX_BYTES} 字节）`,
  iconSvgExists && iconSvgBuf.length > 0 && iconSvgBuf.length <= ICON_SVG_MAX_BYTES,
  iconSvgExists ? `${iconSvgBuf.length} 字节` : '不存在',
);
const iconStructuralIssues = iconSvgExists ? iconSvgViolations(iconSvgText, iconSvgBuf.length) : ['icon.svg 不存在'];
check(
  'icon.svg 是自包含 36×36 SVG：xmlns / width=36 / height=36 / viewBox="0 0 36 36"；仅白名单标签（无 script/style/text/image/foreignObject 等），无事件处理器/style 属性/href/外部 url()/javascript:，无覆盖整画布的底板',
  iconSvgExists && iconStructuralIssues.length === 0,
  iconStructuralIssues.join(' | ') || '通过',
);
const iconFeatureIssues = iconSvgExists ? iconFeatureViolations(iconSvgText) : ['icon.svg 不存在'];
check(
  'icon.svg 是选定方案9「工具箱 + 对勾」：两个渐变 id（tv-tb-body / tv-tb-gold）+ 蓝箱暖金勾配色 + 提手/圆角箱体/箱口线/对勾/两颗铆钉几何 + 非空 <title>/<desc>',
  iconSvgExists && iconFeatureIssues.length === 0,
  iconFeatureIssues.join(' | ') || '通过',
);

// —— package.json：无 BOM、可解析、版本仍 0.1.8 + 图标导出与 files 补齐 ——
const pkgBuf = fs.readFileSync(path.join(ROOT, 'package.json'));
const pkgHasBom = pkgBuf.length >= 3 && pkgBuf[0] === 0xEF && pkgBuf[1] === 0xBB && pkgBuf[2] === 0xBF;
check(
  'package.json 无 BOM（前 3 字节不是 EF BB BF）且 JSON 可解析，version 仍 0.1.8',
  !pkgHasBom && pkg !== null && pkg?.version === EXPECTED_VERSION,
  `BOM=${pkgHasBom ? '有' : '无'} / version=${JSON.stringify(pkg?.version)}`,
);
const iconExportValue = pkg?.exports?.['./icon'];
check(
  "package.json exports['./icon'] 指向 './icon.svg'（图标可被宿主/包消费方按导出取用）",
  iconExportValue === './icon.svg',
  `实际 ${JSON.stringify(iconExportValue)}`,
);
const iconInFiles = Array.isArray(pkg?.files) && pkg.files.includes('icon.svg');
check(
  "package.json files 含 'icon.svg'（随包发布，不是只留在仓库）",
  iconInFiles,
  JSON.stringify(pkg?.files),
);
const EXISTING_PACK_FILES = ['lib', 'locale', 'cordis.patch.yml', 'README.md', 'CHANGELOG.md'];
check(
  'package.json files 仍保留原有打包项 [lib, locale, cordis.patch.yml, README.md, CHANGELOG.md]',
  Array.isArray(pkg?.files) && EXISTING_PACK_FILES.every((entry) => pkg.files.includes(entry)),
  JSON.stringify(pkg?.files),
);

// —— 纯内存变异自检：清单（删导出 / 改指向 / files 漏项）——
const iconManifestMutants = [
  ['对照：当前合法清单', pkg, false],
  ['删掉 ./icon 导出', { ...pkg, exports: Object.fromEntries(Object.entries(pkg?.exports || {}).filter(([key]) => key !== './icon')) }, true],
  ["exports['./icon'] 改指向 ./icon.png", { ...pkg, exports: { ...(pkg?.exports || {}), './icon': './icon.png' } }, true],
  ['files 移除 icon.svg', { ...pkg, files: (pkg?.files || []).filter((entry) => entry !== 'icon.svg') }, true],
];
for (const [label, manifest, shouldFail] of iconManifestMutants) {
  const issues = iconManifestViolations(manifest);
  check(
    `图标清单变异（${label}）⇒ ${shouldFail ? '守卫必须报违规' : '对照不得误报'}`,
    shouldFail ? issues.length > 0 : issues.length === 0,
    issues.join(' | ') || '无违规',
  );
}

// —— 纯内存变异自检：SVG（script/style/text/href/外链 url()/底板/超限/尺寸/渐变 id/特征几何）——
const iconSvgMutants = [
  ['对照：原始 icon.svg', iconSvgText, iconSvgBuf.length, false],
  ['加入 <script>', iconSvgText.replace('</svg>', '<script>alert(1)</script></svg>'), iconSvgBuf.length, true],
  ['加入 <style>', iconSvgText.replace('</svg>', '<style>path{fill:red}</style></svg>'), iconSvgBuf.length, true],
  ['根上加入 style 属性', iconSvgText.replace('<svg ', '<svg style="background:#fff" '), iconSvgBuf.length, true],
  ['加入 <text>', iconSvgText.replace('</svg>', '<text x="1" y="1">x</text></svg>'), iconSvgBuf.length, true],
  ['加入 <image>', iconSvgText.replace('</svg>', '<image href="https://evil.example/x.png" width="36" height="36"/></svg>'), iconSvgBuf.length, true],
  ['根上加外链 href', iconSvgText.replace('<svg ', '<svg href="https://evil.example/x.svg" '), iconSvgBuf.length, true],
  ['url() 改成外链', iconSvgText.replace('url(#tv-tb-body)', 'url(https://evil.example/x.svg#g)'), iconSvgBuf.length, true],
  ['加入覆盖整画布的底板 rect', iconSvgText.replace('</svg>', '<rect x="0" y="0" width="36" height="36" fill="#ffffff"/></svg>'), iconSvgBuf.length, true],
  ['体积超过 256 KiB', iconSvgText, ICON_SVG_MAX_BYTES + 1, true],
  ['改小尺寸为 24×24', iconSvgText.replace('width="36" height="36"', 'width="24" height="24"'), iconSvgBuf.length, true],
  ['改掉渐变 id tv-tb-body', iconSvgText.replaceAll('tv-tb-body', 'tv-legacy-body'), iconSvgBuf.length, true],
  ['对勾几何换成旧滑杆路径', iconSvgText.replace('M11.2 23.1L15.5 27.2L24.2 18.5', 'M4 8h10M18 8h2'), iconSvgBuf.length, true],
];
for (const [label, text, bytes, shouldFail] of iconSvgMutants) {
  const issues = [...iconSvgViolations(text, bytes), ...iconFeatureViolations(text)];
  check(
    `图标 SVG 变异（${label}）⇒ ${shouldFail ? '守卫必须报违规' : '对照不得误报'}`,
    shouldFail ? issues.length > 0 : issues.length === 0,
    issues.slice(0, 4).join(' | ') || '无违规',
  );
}

/* ───────────────────────── 汇总 ───────────────────────── */

console.log('');
if (failures.length > 0) {
  console.log(`verify-host-compat：不过 —— ${failures.length} 条断言没兑现（共 ${passed + failures.length} 条）`);
  for (const label of failures) console.log(`  失败：${label}`);
  process.exit(1);
}
console.log(`verify-host-compat：${passed} 条断言全部通过（宿主 0.4.0 线兼容守卫：alpha.1/.2/.3、rc.1 与 0.4.0 正式版矩阵、客户端清单清理、旧点号、设置页包标题口径、插件图标资源与文档口径；离线确定性，semver 口径 includePrerelease: true）。`);
process.exit(0);
