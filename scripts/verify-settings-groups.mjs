#!/usr/bin/env node
/**
 * scripts/verify-settings-groups.mjs —— 设置页「按插件包分组 + 展开逐个取消」的自检（task-2）。
 *
 * 这条验证证明什么（任务单 task-2 的三件事，一条不多一条不少）：
 *   ① 分组是**现算**的：组名、组成员、组数都由 groupToolNames 从这一页认识的工具名算出来，
 *      **不是写死的数字**。两份形状不同的假数据 ⇒ 两套不同的分组结果（组数、组名、成员都对得上）；
 *      真管线（buildRows）出来的组同样与 groupToolNames 现算的结果逐项一致。
 *      ★ 2026-12-07：分组口径从「按工具名前缀」改成「**按插件包**」——
 *        组 id / 组名 = **包名**；认不出归属的工具落「独立工具」组；
 *        一个包只有 1 个工具也照样成组（老口径「单工具前缀进 solo」那条规则已删）。
 *   ② 本插件自己的元工具组（按**包名** dsh-tool-visibility 识别）**取消不了**：
 *      组勾选框渲染成禁用态；点它、或者取消组里的单个工具，勾选状态都**一个都不许变**
 *      （收了就没有「把工具取回来」的通路）。
 *   ③ 展开后能**逐个取消**：每个组都有可展开的区块，区块里每个工具一个独立勾选框；
 *      取消其中一个 ⇒ 只有它被摘掉，同组的别的工具照旧常驻；
 *      它靠包常驻时，那个包必须被摘出常驻包名单（否则「取消」会被包规则拉回来，取消不生效）。
 *
 * 顺带守住**漂移哨兵**：页面那份 groupToolNames 与 lib/index.js 那份必须逐字一致。
 *   （页面跑在浏览器半侧，构建脚本会把 import 语句整段剥掉 ⇒ 只能各留一份副本，
 *     靠这条守住它们不漂；lib/settings-page.js 里那份哨兵是异步的、自检要能当场判。）
 *
 * ★ 为什么用**假数据集**、不读真机数据：
 *   真机数据（usage-raw.json / 归属表）每次都在变 ⇒ 自检会时红时绿，变成噪声。
 *   这里的假数据集**答案写死在断言里**：谁把分组逻辑改坏了，这里立刻红。
 *   （归属靠 setRuntimeOwnership 注入假表，跑完立刻还原成 null，不留残留。）
 *
 * ★ 为什么本插件元工具组只断言「禁用 + 取消不了」：
 *   真机上这一组里到底有几个工具名，取决于窗口期用过哪些（tool_visibility_invoke /
 *   tool_visibility_search / tool_visibility_status …），真注册的可能只有其中两个。
 *   ⇒ 断言「组里恰好是哪几个工具」会变成时红时绿；这条自检只钉**行为**（禁用、取消不了）。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-settings-groups.mjs' });


/**
 * 自检用的**临时数据目录**（诊断读数落这儿，退出前删掉）。
 *
 * ★★ 2026-12-13（t10 审查 F1）：注册路由时的诊断读数若按默认口径落盘，
 *   会写到**生产目录**（~/.dsh/storages/dsh-tool-visibility）⇒ 把真机那份诊断
 *   覆盖成自检的假读数 ⇒ 真机排查时看到的是假数据（比没有诊断更坏）。
 */
const SELF_CHECK_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dtv-settings-groups-'));
process.on('exit', () => {
  try { fs.rmSync(SELF_CHECK_DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
});

import {
  PAGE_COPY,
  buildGroups,
  buildRows,
  buildViewModel,
  computeDisplayOrder,
  computePageDisplayOrder,
  fetchLiveOwnership,
  filterGroups,
  getHostRestrictableNames,
  getHostUnrestrictableNames,
  groupToolNames,
  renderToHtml,
  selectionToConfig,
  setHostRestrictableNames,
  setHostUnrestrictableNames,
  toggleSelection,
  loadLiveRows,
  getOwnershipSource,
  ownerOfTool,
  materializeSelection,
  LOCKED_GROUP_ID,
  SELF_META_TOOLS,
  SELF_TOOL_PREFIX,
} from '../lib/settings-page.js';
import { setRuntimeOwnership } from '../lib/packages.js';
import { registerSettingsRoute } from '../lib/settings-route.js';

/* ═══════════════ 可选的变异自测（--mutate）：证明上面那些断言不是摆设 ═══════════════ */

/**
 * 变异表：每一行 = 「把实现里的哪一行注释掉」+「自检应该因为哪条断言而变红」。
 *
 * ★ 注释文本**绝对不能出现被检查的标识符**（本仓踩过两次的坑）：
 *   注释里写着「disabled」之类，自检里那句「标签里带 disabled」的断言就会误判成「还在」⇒ 假绿。
 *   所以这里一律用「/* 变异：这一行已删 *\/」这种不含任何标识符的写法。
 */
const MUTATIONS = [
  {
    name: 'M1 组勾选框的禁用态（buildViewModel 渲染层）',
    // ★ 2026-12-07（task-28）：这一行**跟着新分组结构改了** ——
    //   组头除了「本插件自己的元工具（locked）」、「不可取消」那一组（unremovable），
    //   **整组都是🟡「收不掉」**时也灰掉（点组头没有可见效果）。
    //   needle 必须跟着实现一起更新，找不到这一行时脚本会当场报 [FAIL]、不会假装绿。
    needle: '          disabled: group.locked === true || group.unremovable === true || groupIsAllUnrestrictable(group),',
    comment: '          /* 变异：这一行已删 */',
    // ★ expect 必须是**失败行独有的整句**（失败行的原文是 `标签 —— 期望 E，实际 A`）：
    //   只写断言标签的话，标签在 `[过]` 那行里也会出现 ⇒ out.includes(expect) 恒真 ⇒ 又是假绿。
    expect: '「不可取消」组（收不掉的工具都收在这一组）的勾选框是禁用态（点不动） —— 期望 标签里带 disabled，实际',
  },
  {
    name: 'M2 组里单个工具的取消（toggleSelection 的 group-tool 分支）',
    // ★ needle 必须指到**真正被测的那一处**：alpha_two 有前缀 ⇒ 走的是「有前缀」那一支
    //   （它上面那行注释是「这个工具从点名单里摘掉…」），
    //   不是「没有前缀的独立工具」那一支（8 空格缩进、上面是「没有前缀（独立工具）：直接点名。」）。
    //   indexOf 取的是**第一处** ⇒ needle 指错地方 = 变异与断言不对应（白测）。
    needle: '    else cancelled.add(name);',
    comment: '    else { /* 变异：这一行已删 */ }',
    expect: '取消 alpha_two：alpha_two 不在常驻工具名单里了 —— 期望 不含 alpha_two，实际',
  },
  {
    name: 'M3 包组整体的禁用标记（buildGroups 的 locked 计算）',
    // ★ 按包分组后，**包组**的 locked 由 groupIsLocked(pkg, tools) 算
    //   （「独立工具」组那一行 tools.every(...) 是另一处，不是被测的那一处）。
    //   注释掉这一行 ⇒ 包组的 locked 变成 undefined ⇒ 本插件元工具组不再被锁。
    needle: '      locked: groupIsLocked(pkg, tools),',
    comment: '      /* 变异：这一行已删 */',
    expect: '本插件元工具组（包名 dsh-tool-visibility）整体标记为「一个都取消不了」 —— 期望 true，实际',
  },
  {
    name: 'M4 整组取消（toggleSelection 的 group 分支）',
    // ★ needle 指到「有前缀的整组被取消」那一支（for 循环里 10 空格缩进的 next.tools.delete(name)）——
    //   不是「独立工具组」那一支（8 空格缩进、else 分支）—— alpha_ 有前缀，走的是前者。
    //   （2026-12-05：task-46 把这一支从「一行式 for」改成了「带花括号的多行 for」，
    //     needle 跟着实现一起更新 —— 找不到这一行时脚本会当场报 [FAIL]、不会假装绿。）
    needle: '        cancelled.add(name);',
    comment: '        /* 变异：这一行已删 */',
    expect: '取消整组 fa-pkg-alpha：两个工具都被摘掉 —— 期望 两个都不在，实际',
  },
  {
    name: 'M5 认不出归属的工具进「独立工具」组那一行（groupToolNames 的 solo.push）',
    // ★ 2026-12-07（按包分组）：老口径那条「只有 1 个工具的前缀进独立工具组」
    //   （`else solo.push(names[0]);`）已被整条删掉 ⇒ 变异靶子换成**新口径**的那一行：
    //   「归属算不出来 ⇒ 进独立工具组」。
    // ★ 注释掉这一行 ⇒ 那个工具既不进独立工具组、也不进任何包组（被整个丢掉）
    //   ⇒ 「认不出归属的工具进独立工具组」那条断言当场变红。
    needle: '      solo.push(name);',
    comment: '      /* 变异：这一行已删 */',
    expect: '数据集 A：认不出归属的工具进「独立工具」组 —— 期望 ["lonely_tool"]，实际',
  },
  // ★★ 2026-12-06（单 4 收尾）：下面三处 = 用户拍板的那三件事
  //   （🟡 强制勾上 / 统计把🟡算进常驻 / 整组都是🟡时组头也灰掉）。
  //   ★ 每一处都必须**当场变红** —— 否则这三件事就只是「代码里写了」，没有守卫。
  {
    name: 'M6 🟡「收不掉」那一行强制勾上（buildViewModel 的 groupToolRow）',
    needle: '        checked: locked || unrestrictable ? true : (configPending ? false : toolIsResident(name, selection, rows)),',
    comment: '        /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**（`标签 —— 期望 E，实际 A`；只写标签 ⇒ 恒真 ⇒ 假绿）。
    //   needle 改的是「那一行勾上不上」⇒ 这条钉的是 ⑨.4（🟡 那一行必须是勾上态）。
    expect: '⑨.4 🟡 那一行的勾选框是勾上态（收不掉 = 常驻，用户 2026-12-06 拍板） —— 期望 标签里带 checked，实际',
  },
  {
    name: 'M7 组头「已勾 n」把 🟡「收不掉」算进去（buildViewModel 的 groupRow residentCount）',
    needle: '    const residentCount = names.filter((name) => unrestrictableSet.has(name) || toolIsResident(name, selection, rows)).length;',
    comment: '    const residentCount = names.filter((name) => toolIsResident(name, selection, rows)).length; // 变异：🟡 不算进「已勾 n」',
    // ★ expect 用**失败行独有的整句**。
    //   ★★★ 2026-12-14（t6）：靶子换成了**组头「已勾 n」**那一行 ——
    //     以前瞄的是 buildViewModel 里那份 residentNames（它**喂不到**统计条：
    //     统计条走 summarizeGroups → toolIsResident，而那一路认的是收起名单）
    //     ⇒ 老变异是**空转**的（删了它自检照样全绿 = 假绿）。
    //   ★ 现在钉的是真在实现「🟡 算进常驻」的那半句（组头「已勾 n」的口径），
    //     配 ⑨.11 那个夹具（🟡 在收起名单里）⇒ 删掉它 ⑨.11 当场变红。
    expect: '⑨.11 组头「已勾 n」把**藏在收起名单里**的🟡也算进去（不可取消组是 2，不是 1） —— 期望 2，实际',
  },
  {
    name: 'M8 整组都是🟡时组头也灰掉（buildViewModel 的 groupIsAllUnrestrictable）',
    needle: '    return names.length > 0 && names.every((name) => unrestrictableSet.has(name));',
    comment: '    /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**。
    //   ★ 2026-12-07（task-28）：这一处变异现在打红的是**组头底下那句话**
    //     （⑨.8）—— 因为「不可取消」那一组的组头禁用态改由它自己的标记决定
    //     （group.unremovable），不再依赖 groupIsAllUnrestrictable。
    expect: '⑨.8 整组都是🟡时组头底下写清了原因 —— 期望 页面里有那句话，实际',
  },
  // ★★★ 2026-12-14（t10，F3）：组头两段文字之间的分隔符。
  //   注释掉它 ⇒ 「已勾 n」与「共 N 个」连成一句 ⇒ ⑨.12 当场变红。
  {
    name: 'M10 组头里「已勾 n」与「共 N 个」之间的分隔符',
    needle: "            unremovable ? el('span', {}, '·') : null,\n",
    comment: '            /* 变异：这一行已删 */\n',
    expect: '⑨.12 组头里「已勾 n」与「共 N 个」之间**有分隔符**（不然连成「已勾 3共 3 个」一句） —— 期望 组头第二行里有「·共 N 个」，实际',
  },
  {
    name: 'M9 搜索时又排一遍（把「套快照」换成「按筛过的组重算」）',
    // ★ 2026-12-09（t10 / F2，验收人指出）：这条变异就是「搜索时会重排」那个 bug 本身 ——
    //   它必须被 ⑪.7 当场抓住（⑪.7 的判据是「搜索后顺序是未搜索顺序的子序列」，与具体数据无关）。
    //   ⚠ 这里替换进去的**不是注释**（字段名叫 comment，但内容会被原样写回文件）：
    //     写一行与 needle 等价的「按筛过的组重算」的代码。
    needle: '  const sortedGroups = applyDisplayOrder(filteredGroups, displayOrder);',
    comment: '  const sortedGroups = applyDisplayOrder(filteredGroups, computeDisplayOrder(filteredGroups.map((group) => ({ ...group, allNames: group.names })), rows, selection, { unrestrictable: unrestrictableSet }));',
    expect: '⑪.7 搜索只筛不重排：搜索后的组顺序必须是未搜索顺序的**子序列**（且确实筛到了 ≥2 组） —— 期望',
  },
  // ★★★ 2026-12-14（t26，复核 t23-F1）：**前缀组不进 `packages`**（t16 引入的那条规则）。
  //   ★ 这条变异就是复核者实测的那个洞：删掉这一行，`materializeSelection` 的 `packages`
  //     从 `[]` 变成 `['canvas_', 'web_']`（凭空编出不存在的包名）。
  //   ★ 在补 ⑳.8 之前，删掉这一行**本脚本 118 条照样全绿**（规则没有守卫）。
  //     现在删掉它 ⇒ ⑳.8 当场变红 ⇒ 这条规则被钉住了。
  //   ★ expect 用**失败行独有的整句**（标签 + 「 —— 期望 …」）：只写标签的话，
  //     `[过]` 那行里也有标签 ⇒ out.includes(expect) 恒真 ⇒ 假绿。
  {
    name: 'M11 前缀组也能进 `packages`（t16 那条规则被改回去）',
    needle: '    if (group.byPrefix) continue;',
    comment: '    /* 变异：这一行已删 */',
    expect: '⑳.8 前缀组**不进 materializeSelection 的 packages**（那份是包名清单，把 `web_` 塞进去就是编了一个不存在的包） —— 期望 [](空数组)，实际',
  },
  // ★★★ 2026-12-27（t2，用户拍板）：组头只保留「已勾合计 K 次调用」，不再单独显示整组总调用次数。
  //   下面五处单点变异分别证明新守卫咬得住：恢复旧的两数并排、误显示全组总数、误动排序、误动工具行、
  //   无统计结果时拿采集数据冒充「已勾合计」。
  {
    name: 'M12 恢复重复的整组总调用次数（组头又显示两个数）',
    needle: "            el('span', {}, copy.groupCheckedLabel.replace('{n}', String(residentCount))),",
    comment: [
      "            el('span', {}, group.calls.toLocaleString('zh-CN') + ' ' + copy.groupCallsUnit),",
      "            el('span', {}, '·'),",
      "            el('span', {}, copy.groupCheckedLabel.replace('{n}', String(residentCount))),",
    ].join('\n'),
    expect: '㉑.1 全勾样例（14 个工具、全组=已勾合计 2,169）：组头只出现一次「2,169 次调用」 —— 期望',
  },
  {
    name: 'M13 误把整组总调用当作已勾合计显示（pickedCalls 把未勾工具也算进去）',
    needle: '          if (!picked) continue;',
    comment: '          if (false) continue; // 变异：整组总调用也算进已勾合计',
    expect: '㉑.3 未勾工具也有调用时：组头只显示已勾合计 100，不显示未勾工具的调用数或含它们的全组总数（1,000） —— 期望',
  },
  {
    name: 'M14 误动排序：包层改用整组所有工具之和（不再按已勾合计）',
    needle: '      sum: hasCalls ? (pickedNames.length > 0 ? sumCalls(pickedNames) : sumCalls(names)) : 0,',
    comment: '      sum: hasCalls ? sumCalls(names) : 0, // 变异：排序改用整组所有工具之和',
    expect: '㉑.7 有统计结果时排序规则不变：有勾选的组按已勾合计降序在前，全未勾组随后按整组之和降序；组内已勾在上按次数降序 —— 期望',
  },
  {
    name: 'M15 误动工具行：工具行的调用次数不再显示各自次数（一律显示 0 次）',
    needle: "          el('span', { className: 'row-calls' },\n            `${(Number(meta?.calls) || 0).toLocaleString('zh-CN')} ${copy.timesUnit}`),",
    comment: "          el('span', { className: 'row-calls' }, '0 ' + copy.timesUnit), // 变异：工具行次数不再显示各自次数",
    expect: '㉑.6 工具行仍显示各自的调用次数（已勾 / 未勾 / 全未勾组里的工具都照旧显示并计入） —— 期望',
  },
  {
    name: 'M16 无统计结果时拿采集数据冒充已勾合计（effectiveCalls 退回 rows.toolCalls）',
    needle: '  const effectiveCalls = effectiveToolCalls(state?.statsResult);',
    comment: '  const effectiveCalls = effectiveToolCalls(state?.statsResult) || (rows.toolCalls || null); // 变异：无统计时拿采集数据冒充',
    expect: '㉑.8 无统计结果 ⇒ 组头不显示「已勾合计」、不拿采集数据冒充（只有工具数与已勾 n） —— 期望',
  },
];

/**
 * 变异自测：把实现**复制**一份到临时目录 → 在副本里注释掉一行 → 跑副本里的自检 →
 * 断言它当场变红（退出码非 0 且报出预期的那条断言）。
 *
 * ★ 为什么在**副本**上做（而不是改仓库里的实现）：
 *   仓库里的 lib/settings-page.js 是别人已验收的未提交改动，一个字节都不能动。
 *   在副本上做，跑完删掉临时目录，仓库文件从头到尾没被碰过（sha256 可核）。
 *
 * @returns {Promise<number>} 0 = 每一处变异都让自检变红；1 = 有变异没被抓到
 */
async function runMutationSelfTest() {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const cp = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mut-'));
  let bad = 0;
  let controlOk = false;
  try {
    fs.cpSync(path.join(repo, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    // ★★ 2026-12-09（t2）：settings-page.js 现在从 ../locale/*.json 读词条
    //   （真身 locale/zh.json + locale/en.json）⇒ 副本必须带上 locale/，
    //   否则副本一 import 就失败 ⇒ 零变异对照恒红（变异自测整个失效）。
    fs.cpSync(path.join(repo, 'locale'), path.join(tmp, 'locale'), { recursive: true });
    // ★ scripts/ 要拷**全量**（不是只拷这一个脚本）：
    //   本自检里有「⑥.1 自检脚本一共 38 条」这种**数文件**的断言 ——
    //   副本里只放 1 个脚本 ⇒ 它必然红 ⇒ 副本退出码恒为 1 ⇒
    //   「抓住变异」这件事跟变异无关（恒红 ⇒ 恒过 = 假绿）。
    fs.cpSync(path.join(repo, 'scripts'), path.join(tmp, 'scripts'), { recursive: true });
    const target = path.join(tmp, 'lib/settings-page.js');
    const orig = fs.readFileSync(target, 'utf8');

    /** 跑副本里那一份自检（cwd 放在副本里 ⇒ 它数的是副本自带的那份 scripts/）。 */
    const runCopy = () => cp.spawnSync(
      process.execPath,
      [path.join(tmp, 'scripts/verify-settings-groups.mjs')],
      { encoding: 'utf8', cwd: tmp, maxBuffer: 32 * 1024 * 1024 },
    );

    /** 数一条输出里有几行 [FAIL]（不用正则 ⇒ 不用跟引号/转义较劲）。 */
    const countFailLines = (text) => {
      const s = String(text);
      let n = 0;
      let at = s.indexOf('[FAIL]');
      while (at >= 0) {
        n += 1;
        at = s.indexOf('[FAIL]', at + 1);
      }
      return n;
    };
    console.log(`== 变异自测：在临时副本上弄坏被测的那些行，看自检会不会当场变红 ==`);
    console.log(`临时目录：${tmp}`);

    // ★ 零变异对照（**先**跑）：什么都不改直接跑副本 ⇒ 必须退出码 0、0 条 [FAIL]。
    //   没有这一条，副本「红了」证明不了是变异造成的（恒红 = 恒过 = 假绿）。
    const control = runCopy();
    const controlOut = `${control.stdout ?? ''}${control.stderr ?? ''}`;
    const controlFailCount = countFailLines(controlOut);
    controlOk = control.status === 0 && controlFailCount === 0;
    console.log(
      `  [${controlOk ? '过' : '不过'}] 零变异对照：什么都不改直接跑副本 —— 退出码 ${control.status}，[FAIL] ${controlFailCount} 条`,
    );
    if (!controlOk) {
      console.log(controlOut);
    }

    for (const m of MUTATIONS) {
      const idx = orig.indexOf(m.needle);
      if (idx < 0) {
        console.log(`  [FAIL] ${m.name} —— 没找到要注释掉的那一行（实现改了？自检该同步改）`);
        bad += 1;
        continue;
      }
      fs.writeFileSync(target, orig.slice(0, idx) + m.comment + orig.slice(idx + m.needle.length));
      const run = runCopy();
      const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
      const red = run.status !== 0 && out.includes(m.expect);
      console.log(`  [${red ? '过' : '不过'}] ${m.name} —— 注释掉那一行后，自检退出码 ${run.status}`);
      for (const line of out.split('\n').filter((l) => l.includes('[FAIL]'))) {
        console.log(`      ${line.trim()}`);
      }
      if (!red) bad += 1;
    }
    fs.writeFileSync(target, orig);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('');
  if (bad === 0 && controlOk) {
    console.log(`变异自测：零变异对照通过，${MUTATIONS.length} 处变异全部被自检抓住（每一处都当场变红）。`);
    process.exit(0);
  }
  console.log(
    `变异自测：${bad}/${MUTATIONS.length} 处变异没被抓住，零变异对照${controlOk ? '通过' : '没通过'}`
    + ' —— 断言漏了/太弱，或副本本身就是红的。',
  );
  process.exit(1);
}

// 这个模式是「证明断言不是摆设」的旁证：把实现复制一份、注释掉一行、看自检会不会红。
// 不带这个参数时走下面的正常自检（run-all-checks 跑的就是它）。
if (process.argv.includes('--mutate')) {
  await runMutationSelfTest();
}


/* ---------- 断言小工具：失败时必须点名是哪一条没过 ---------- */

const failures = [];
let total = 0;

/**
 * 记一条断言。
 * @param {string} label 这条断言在钉什么
 * @param {boolean} ok 断言成立吗
 * @param {any} expected 期望值（失败时原样打出来）
 * @param {any} actual 实际值（失败时原样打出来）
 */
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

function finish(title) {
  if (failures.length === 0) {
    console.log(`\n${title}：${total} 条断言全部通过。`);
    process.exit(0);
  }
  console.log(`\n${title}：${failures.length}/${total} 条断言没过：`);
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}

/* ---------- 小工具：造假行 / 看视图模型 ---------- */

/** 假包行。 */
function pkgRow(id, tools, calls) {
  return { kind: 'package', id, title: id, sub: id, tools, calls, locked: false };
}

/** 假独立工具行（一个工具一行）。 */
function toolRow(id, calls) {
  return { kind: 'tool', id, title: id, sub: '', tools: [id], calls, locked: false };
}

/** 这一页认识的全部工具名（包内 + 独立 + 归属异常）。 */
function allToolNames(rows) {
  const names = [];
  for (const row of rows?.packages || []) for (const t of row.tools || []) names.push(t);
  for (const row of rows?.tools || []) names.push(row.id);
  for (const row of rows?.anomalies || []) names.push(row.id);
  return names;
}

/** 非 solo 的组（**包组** —— 组 id / 组名 = 包名）。
 *  ★ 2026-12-14（t16）：按前缀归并出来的那一组**不算包组**（它的组名是前缀，不是包名）。 */
function prefixGroups(groups) {
  return (groups || []).filter((g) => !g.solo && !g.byPrefix);
}

/** 「按前缀归并」出来的组（组名 = **前缀原文**，绝不冒充包名）。 */
function byPrefixGroups(groups) {
  return (groups || []).filter((g) => g.byPrefix);
}

/** solo 组（「独立工具」组 —— 认不出归属的那些工具全归到这一组）。 */
function soloGroup(groups) {
  return (groups || []).find((g) => g.solo) || null;
}

/**
 * 这一份行清单里「某个工具归哪个包」—— **与 buildGroups 同一口径**：
 *   包行上的 id 优先（buildGroups 里 meta.owner 就是 row.id），
 *   其次走 ownerOfTool（运行时归属 → 行清单里的 toolOwners → 兜底）。
 *
 * ★ 为什么夹具必须自己喂归属（groupToolNames 的第二个参数）：
 *   现在的分组是**按包**的 ⇒ 不给归属来源就**全都**落「独立工具」组
 *   （退化不抛错，但那份结果没有意义）。
 */
function rowsOwnerOf(rows) {
  const pkgOf = new Map();
  for (const row of rows?.packages || []) {
    for (const t of row.tools || []) if (!pkgOf.has(t)) pkgOf.set(t, row.id);
  }
  return (name) => pkgOf.get(name) || ownerOfTool(name, rows) || null;
}

/** 视图模型里所有节点（按 tag 过滤）。 */
function collectNodes(node, out = []) {
  if (node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  if (typeof node.tag === 'string') out.push(node);
  for (const child of node.children || []) collectNodes(child, out);
  return out;
}

/** 视图模型里所有 tag === tagName 的节点。 */
function nodesWithTag(node, tagName) {
  return collectNodes(node).filter((n) => n.tag === tagName);
}

/** 渲染出的 HTML 里，某个 kind + id 的勾选框标签原文。 */
function inputTag(html, kind, id) {
  for (const match of String(html).matchAll(/<input[^>]*>/g)) {
    const tag = match[0];
    if (tag.includes(`data-kind="${kind}"`) && tag.includes(`data-id="${id}"`)) return tag;
  }
  return null;
}

/**
 * 某个**组**的组头「已勾 n」里那个数（取不到 ⇒ null）。
 *
 * ★ 为什么单独写一个：组头那一行是扁平的 HTML 串 ⇒ 光看全文分不清
 *   「已勾 2」是哪个组的（一个页面里有好几个组）⇒ 必须**从那个组的 input 往后找**。
 */
function groupMetaAfterInput(html, groupId) {
  const tag = inputTag(html, 'group', groupId);
  if (!tag) return '';
  const at = String(html).indexOf(tag) + tag.length;
  const after = String(html).slice(at, at + 4000);
  const meta = after.match(/<div class="row-meta">([\s\S]*?)<\/div>/);
  return meta ? meta[1].replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim() : '';
}

function groupCheckedCount(html, groupId) {
  const m = groupMetaAfterInput(html, groupId).match(/已勾 (\d+)/);
  return m ? Number(m[1]) : null;
}

/**
 * 某个**工具行**右侧显示的调用次数原文（取不到 ⇒ ''）。
 *
 * ★ 从那个工具的勾选框往后找 `.row-calls` —— 工具行的次数在 row-title-split 的右端，
 *   与组头的 row-meta 是两处（组头不再显示整组总调用次数，工具行照旧显示各自的次数）。
 */
function toolRowCallsAfterInput(html, toolName) {
  const tag = inputTag(html, 'group-tool', toolName);
  if (!tag) return '';
  const at = String(html).indexOf(tag) + tag.length;
  const after = String(html).slice(at, at + 3000);
  const m = after.match(/<span class="row-calls">([^<]*)<\/span>/);
  return m ? m[1].trim() : '';
}

/* ═══════════════ 假数据集（答案写死在断言里） ═══════════════ */

/** 数据集 A：1 个前缀组（2 个工具）+ 1 个单工具前缀。 */
const ROWS_A = {
  packages: [pkgRow('fa-pkg-alpha', ['alpha_one', 'alpha_two'], 40)],
  tools: [toolRow('lonely_tool', 6)],
  anomalies: [],
  toolCalls: { alpha_one: 30, alpha_two: 10, lonely_tool: 6 },
};

/**
 * 数据集 B：3 个**包组**（3 + 2 + 1 个工具）+ 1 个认不出归属的工具（形状与 A **不同**）。
 *
 * ★ fa-pkg-single 只有 **1 个**工具 —— 用它钉「一个包只有 1 个工具也照样成组」
 *   （老口径那条「只有 1 个工具的前缀进独立工具组」的规则已删）。
 */
const ROWS_B = {
  packages: [
    pkgRow('fa-pkg-alpha', ['alpha_one', 'alpha_two', 'alpha_three'], 40),
    pkgRow('fa-pkg-beta', ['beta_one', 'beta_two'], 9),
    pkgRow('fa-pkg-single', ['single_tool'], 3),
  ],
  tools: [toolRow('lonely_tool', 6)],
  anomalies: [],
  toolCalls: {
    alpha_one: 30, alpha_two: 10, alpha_three: 0,
    beta_one: 8, beta_two: 1, single_tool: 3, lonely_tool: 6,
  },
};

/**
 * 数据集 D：一个普通**包组** + 本插件自己的元工具组（按**包名**识别）+ 一个认不出归属的工具。
 * 归属写在自己的行上（toolOwners），不依赖全局归属表 ⇒ 判定结果确定。
 *
 * ★ 2026-12-07（按包分组）：本插件元工具组**按包名**（dsh-tool-visibility）成组，
 *   不再靠 tool_ 前缀 —— 锁也按包名认（那个包在 LOCKED_PACKAGES 里）⇒ 整组取消不了。
 */
const ROWS_D = {
  packages: [
    pkgRow('fa-pkg-alpha', ['alpha_one', 'alpha_two'], 40),
    pkgRow('dsh-tool-visibility', [
      'tool_visibility_list', 'tool_visibility_invoke',
      'tool_visibility_search', 'tool_visibility_status',
    ], 25),
  ],
  tools: [toolRow('lonely_tool', 6)],
  anomalies: [],
  toolCalls: {
    alpha_one: 30, alpha_two: 10, lonely_tool: 6,
    tool_visibility_list: 0, tool_visibility_invoke: 17,
    tool_visibility_search: 1, tool_visibility_status: 7,
  },
  toolOwners: { alpha_one: 'fa-pkg-alpha', alpha_two: 'fa-pkg-alpha' },
};

/**
 * 数据集 E：一个**包组**，包名写的是一个**真实存在的插件包**（dsh-mnemon）。
 *
 * ★ 为什么单独造这一份：搜索要验「组名 = **完整包名**」那条规则，
 *   而组名（group.label）就是组对应的那个包名 ——
 *   （2026-12-09 起手写中文名表已删，不再有 group.zh 这个字段，也不再有「中文名能搜」那条规则。）
 */
const ROWS_E = {
  packages: [pkgRow('dsh-mnemon', ['mnemon_alpha', 'mnemon_beta'], 40)],
  tools: [toolRow('lonely_tool', 6)],
  anomalies: [],
  toolCalls: { mnemon_alpha: 30, mnemon_beta: 10, lonely_tool: 6 },
};

console.log('== verify-settings-groups：设置页「按前缀分组 + 展开逐个取消」自检 ==');

/* ═══════════════ ① 分组是现算的，不是写死的数字 ═══════════════ */

console.log('');
console.log('① 分组现算：组名 / 组成员 / 组数都从这一页认识的工具名算出来');

const groupsA = buildGroups(ROWS_A);
const groupsB = buildGroups(ROWS_B);

check(
  '数据集 A：包组只有 fa-pkg-alpha 一个（组 id = 包名，不是工具名前缀）',
  JSON.stringify(prefixGroups(groupsA).map((g) => g.prefix)) === JSON.stringify(['fa-pkg-alpha']),
  '["fa-pkg-alpha"]',
  JSON.stringify(prefixGroups(groupsA).map((g) => g.prefix)),
);

// ★ 下面取成员一律用可选链：分组结果被改坏时**报断言失败**，而不是自己先崩掉
//   （崩掉虽然也是红，但看不出是哪一条断言坏了 —— 失败信息才是证据）。
check(
  '数据集 A：fa-pkg-alpha 组的成员是 alpha_one + alpha_two',
  JSON.stringify(prefixGroups(groupsA)[0]?.names) === JSON.stringify(['alpha_one', 'alpha_two']),
  '["alpha_one","alpha_two"]',
  JSON.stringify(prefixGroups(groupsA)[0]?.names),
);

check(
  '数据集 A：认不出归属的工具进「独立工具」组',
  JSON.stringify(soloGroup(groupsA)?.names) === JSON.stringify(['lonely_tool']),
  '["lonely_tool"]',
  JSON.stringify(soloGroup(groupsA)?.names),
);

check(
  '数据集 B：包组是 fa-pkg-alpha + fa-pkg-beta + fa-pkg-single 三个（组数跟着数据走，不是写死的）',
  JSON.stringify(prefixGroups(groupsB).map((g) => g.prefix)) === JSON.stringify(['fa-pkg-alpha', 'fa-pkg-beta', 'fa-pkg-single']),
  '["fa-pkg-alpha","fa-pkg-beta","fa-pkg-single"]',
  JSON.stringify(prefixGroups(groupsB).map((g) => g.prefix)),
);

check(
  '数据集 B：fa-pkg-beta 组的成员是 beta_one + beta_two',
  JSON.stringify(prefixGroups(groupsB)[1]?.names) === JSON.stringify(['beta_one', 'beta_two']),
  '["beta_one","beta_two"]',
  JSON.stringify(prefixGroups(groupsB)[1]?.names),
);

check(
  '数据集 B：只有一个工具的包照样成组（fa-pkg-single / single_tool），不进「独立工具」组',
  JSON.stringify(prefixGroups(groupsB)[2]?.names) === JSON.stringify(['single_tool'])
    && !(soloGroup(groupsB)?.names || []).includes('single_tool'),
  '["single_tool"]（且不在独立工具组里）',
  JSON.stringify(prefixGroups(groupsB)[2]?.names)
    + ' / 独立工具组=' + JSON.stringify(soloGroup(groupsB)?.names),
);

check(
  '两份形状不同的数据 ⇒ 两套不同的分组结果（组数不写死）',
  prefixGroups(groupsA).length !== prefixGroups(groupsB).length,
  'A 与 B 的包组数不相等',
  `A=${prefixGroups(groupsA).length} / B=${prefixGroups(groupsB).length}`,
);

// 分组结果与 groupToolNames 现算的结果逐项对上（组名 + 成员）。
// ★ 第二参数是**归属来源**（按包分组必需）：不给就全都落「独立工具」组。
for (const [tag, rows, groups] of [['A', ROWS_A, groupsA], ['B', ROWS_B, groupsB]]) {
  const expected = groupToolNames(allToolNames(rows), rowsOwnerOf(rows));
  // ★ 2026-12-14（t16）：groupToolNames 现在多给两样（prefixGroups / lone）——
  //   前缀归并是**展示层**的细分，必须与包组、独立工具组一起逐项对账，
  //   否则「前缀归并接走了谁」这件事没有任何断言盯着（改坏了不会红）。
  const actual = {
    groups: prefixGroups(groups).map((g) => ({ prefix: g.prefix, names: g.names })),
    solo: soloGroup(groups)?.names || [],
    prefixGroups: byPrefixGroups(groups).map((g) => ({ prefix: g.prefix, names: g.names })),
    lone: [...(soloGroup(groups)?.names || [])].sort(),
  };
  check(
    `数据集 ${tag}：分组结果与 groupToolNames 现算的结果逐项一致`,
    JSON.stringify(actual) === JSON.stringify(expected),
    JSON.stringify(expected),
    JSON.stringify(actual),
  );
}

// 真管线（buildRows）也要现算：两份数据 ⇒ 两套不同的组。
// ★ 本插件自己的元工具按**包名**归到 dsh-tool-visibility（真机上就是这样）⇒ 它们成组。
setRuntimeOwnership({
  tools: {
    alpha_one: 'fa-pkg-alpha', alpha_two: 'fa-pkg-alpha', alpha_three: 'fa-pkg-alpha',
    beta_one: 'fa-pkg-beta', beta_two: 'fa-pkg-beta',
    ...Object.fromEntries(SELF_META_TOOLS.map((name) => [name, 'dsh-tool-visibility'])),
  },
});
const rowsBig = buildRows(
  {
    merged: {
      alpha_one: 30, alpha_two: 10, alpha_three: 5,
      beta_one: 8, beta_two: 1, lonely_tool: 6,
      tool_visibility_invoke: 17, tool_visibility_search: 1, tool_visibility_status: 7,
    },
  },
  ['fa-pkg-alpha', 'fa-pkg-beta'],
  { 'fa-pkg-alpha': 'owner', 'fa-pkg-beta': 'owner' },
);

setRuntimeOwnership({ tools: { alpha_one: 'fa-pkg-alpha', alpha_two: 'fa-pkg-alpha' } });
const rowsSmall = buildRows(
  { merged: { alpha_one: 30, alpha_two: 10, lonely_tool: 6 } },
  ['fa-pkg-alpha'],
  { 'fa-pkg-alpha': 'owner' },
);
// 归属表是全局槽位 ⇒ 用完立刻还原成 null，不给后面的断言留残留。
setRuntimeOwnership(null);

check(
  '真管线（buildRows）：小数据集的包组只有 fa-pkg-alpha 一个（组 id = 包名）',
  JSON.stringify(prefixGroups(rowsSmall.groups).map((g) => g.prefix)) === JSON.stringify(['fa-pkg-alpha']),
  '["fa-pkg-alpha"]',
  JSON.stringify(prefixGroups(rowsSmall.groups).map((g) => g.prefix)),
);

check(
  '真管线（buildRows）：大数据集的包组是 dsh-tool-visibility + fa-pkg-alpha + fa-pkg-beta 三个',
  JSON.stringify(prefixGroups(rowsBig.groups).map((g) => g.prefix))
    === JSON.stringify(['dsh-tool-visibility', 'fa-pkg-alpha', 'fa-pkg-beta']),
  '["dsh-tool-visibility","fa-pkg-alpha","fa-pkg-beta"]',
  JSON.stringify(prefixGroups(rowsBig.groups).map((g) => g.prefix)),
);

check(
  '真管线（buildRows）：两份数据 ⇒ 两套不同的组数（不是写死的）',
  (rowsSmall.groups?.length ?? 0) !== (rowsBig.groups?.length ?? 0),
  '小数据集与大数据集的组数不相等',
  `小=${rowsSmall.groups?.length ?? 0} / 大=${rowsBig.groups?.length ?? 0}`,
);

check(
  '真管线（buildRows）：fa-pkg-alpha 组成员与 groupToolNames 现算结果一致',
  JSON.stringify(
    prefixGroups(rowsBig.groups).find((g) => g.prefix === 'fa-pkg-alpha')?.names,
  ) === JSON.stringify(['alpha_one', 'alpha_three', 'alpha_two']),
  '["alpha_one","alpha_three","alpha_two"]',
  JSON.stringify(prefixGroups(rowsBig.groups).find((g) => g.prefix === 'fa-pkg-alpha')?.names),
);

/* ═══════════════ ② tool_ 组取消不了 ═══════════════ */

console.log('');
console.log('② 本插件自己的 tool_ 组：勾选框禁用，取消不了');

const groupsD = buildGroups(ROWS_D);
// ★ 组 id = **包名**：本插件元工具组按包名（dsh-tool-visibility）认，不再靠 tool_ 前缀。
const toolGroup = groupsD.find((g) => g.id === 'dsh-tool-visibility');
const alphaGroup = groupsD.find((g) => g.id === 'fa-pkg-alpha');

check(
  '本插件元工具组存在（按包名 dsh-tool-visibility 成组）',
  !!toolGroup,
  '存在',
  toolGroup ? '存在' : '没有',
);
check(
  '本插件元工具组的成员全是本插件自己的元工具',
  !!toolGroup && toolGroup.tools.every((t) => String(t.id).startsWith(SELF_TOOL_PREFIX)),
  `全部以 ${SELF_TOOL_PREFIX} 开头`,
  JSON.stringify(toolGroup?.tools.map((t) => t.id)),
);
check(
  '本插件元工具组（包名 dsh-tool-visibility）整体标记为「一个都取消不了」',
  toolGroup?.locked === true,
  true,
  toolGroup?.locked,
);

const selectionD = {
  packages: [],
  tools: ['alpha_one', 'alpha_two', 'tool_visibility_invoke', 'tool_visibility_search', 'tool_visibility_status'],
  allPackages: false,
  allTools: false,
};

const vmD = buildViewModel({
  rows: { ...ROWS_D, groups: groupsD, balance: null, hasStats: true },
  selection: selectionD,
});
const htmlD = renderToHtml(vmD);

// ★ 2026-12-07（task-28）：本插件自己的元工具**也是「不可取消」的**（它们在锁名单里）⇒
//   它们被收进「不可取消」那一组，**按包名 dsh-tool-visibility 的那一组整组不显示**。
//   （分组表 rows.groups 里那一组还在 —— 那是「机制层」的分组；页面上的分组表才是拆过的。）
const lockedGroupInput = inputTag(htmlD, 'group', LOCKED_GROUP_ID);
const oldToolGroupInput = inputTag(htmlD, 'group', 'dsh-tool-visibility');
const alphaGroupInput = inputTag(htmlD, 'group', 'fa-pkg-alpha');

check(
  '「不可取消」组（收不掉的工具都收在这一组）的勾选框渲染出来了',
  !!lockedGroupInput,
  '有',
  lockedGroupInput ? '有' : '没有',
);
check(
  '「不可取消」组（收不掉的工具都收在这一组）的勾选框是禁用态（点不动）',
  !!lockedGroupInput && lockedGroupInput.includes('disabled='),
  '标签里带 disabled',
  lockedGroupInput,
);
check(
  '本插件元工具那一组（包名 dsh-tool-visibility）整组不显示（工具全被收进「不可取消」组）',
  !oldToolGroupInput,
  '没有',
  oldToolGroupInput ? '有' : '没有',
);
check(
  '普通组的勾选框不是禁用态（否则整页都点不动）',
  !!alphaGroupInput && !alphaGroupInput.includes('disabled='),
  '标签里不带 disabled',
  alphaGroupInput,
);
check(
  '本插件元工具组里每个工具的勾选框也是禁用态',
  ['tool_visibility_list', 'tool_visibility_invoke', 'tool_visibility_search', 'tool_visibility_status']
    .every((name) => {
      const tag = inputTag(htmlD, 'group-tool', name);
      return !!tag && tag.includes('disabled=');
    }),
  '四个都是禁用态',
  JSON.stringify(['tool_visibility_list', 'tool_visibility_invoke', 'tool_visibility_search', 'tool_visibility_status']
    .map((name) => inputTag(htmlD, 'group-tool', name))),
);

const afterToolGroupOff = toggleSelection(selectionD, toolGroup, false, ROWS_D);
check(
  '取消本插件元工具组：组里的工具一个都没被摘掉（取消不了）',
  JSON.stringify(afterToolGroupOff.tools) === JSON.stringify(selectionD.tools),
  JSON.stringify(selectionD.tools),
  JSON.stringify(afterToolGroupOff.tools),
);

const afterDynamicToolOff = toggleSelection(
  selectionD,
  { kind: 'group-tool', id: 'tool_visibility_invoke' },
  false,
  ROWS_D,
);
check(
  '取消本插件元工具组里的单个工具：那个工具没有被摘掉（取消不了）',
  JSON.stringify(afterDynamicToolOff.tools) === JSON.stringify(selectionD.tools),
  JSON.stringify(selectionD.tools),
  JSON.stringify(afterDynamicToolOff.tools),
);

/* ═══════════════ ③ 展开后能逐个取消 ═══════════════ */

console.log('');
console.log('③ 展开后能逐个取消：每个工具一个独立勾选框，取消只摘掉那一个');

const detailsNodes = nodesWithTag(vmD, 'details');
check(
  '每个组都有一个可展开区块（details）',
  detailsNodes.length === groupsD.length,
  `${groupsD.length} 个`,
  `${detailsNodes.length} 个`,
);
check(
  '每个可展开区块都有展开标题（summary）',
  nodesWithTag(vmD, 'summary').length === groupsD.length,
  `${groupsD.length} 个`,
  `${nodesWithTag(vmD, 'summary').length} 个`,
);

const groupToolInputs = [...htmlD.matchAll(/<input[^>]*>/g)]
  .map((m) => m[0])
  .filter((tag) => tag.includes('data-kind="group-tool"'));
const totalToolCount = groupsD.reduce((sum, g) => sum + (g.names?.length || 0), 0);
check(
  '展开后每个工具一个独立勾选框',
  groupToolInputs.length === totalToolCount,
  `${totalToolCount} 个`,
  `${groupToolInputs.length} 个`,
);

check(
  '每个可展开区块里装的正好是这一组的工具（顺序对得上）',
  detailsNodes.every((node, index) => {
    const ids = collectNodes(node)
      .filter((n) => n.tag === 'input' && n.props?.['data-kind'] === 'group-tool')
      .map((n) => n.props['data-id'])
      .sort();
    return JSON.stringify(ids) === JSON.stringify([...(groupsD[index]?.names || [])].sort());
  }),
  JSON.stringify(groupsD.map((g) => [...g.names].sort())),
  JSON.stringify(detailsNodes.map((node) => collectNodes(node)
    .filter((n) => n.tag === 'input' && n.props?.['data-kind'] === 'group-tool')
    .map((n) => n.props['data-id'])
    .sort())),
);

// 取消组里的单个工具：只有它被收起，同组别的工具照旧常驻。
// ★ 收起名单口径（2026-12-07 task-25）：「取消勾选」= 把这个工具**加入收起名单**；
//   「勾上」= 把它**移出**收起名单。老那两份名单（packages / tools）不再参与判定。
const selectionP = { hiddenTools: [] };
const afterOneToolOff = toggleSelection(
  selectionP,
  { kind: 'group-tool', id: 'alpha_two' },
  false,
  ROWS_D,
);

check(
  '取消 alpha_two：alpha_two 不在常驻工具名单里了',
  !afterOneToolOff.tools.includes('alpha_two'),
  '不含 alpha_two',
  JSON.stringify(afterOneToolOff.tools),
);
check(
  '取消 alpha_two：同组的 alpha_one 还在常驻工具名单里（只摘掉那一个）',
  afterOneToolOff.tools.includes('alpha_one'),
  '含 alpha_one',
  JSON.stringify(afterOneToolOff.tools),
);
check(
  '取消 alpha_two：它靠的包 fa-pkg-alpha 不再算「整组常驻」（组里有一个被收起了）',
  !afterOneToolOff.packages.includes('fa-pkg-alpha'),
  '不含 fa-pkg-alpha',
  JSON.stringify(afterOneToolOff.packages),
);
check(
  '取消 alpha_two：allTools 标志变成 false（从「全选」落回具体名单）',
  afterOneToolOff.allTools === false,
  false,
  afterOneToolOff.allTools,
);

// 写进配置的那一个键也要如实反映「只取消了一个」。
const configAfter = selectionToConfig(afterOneToolOff);
check(
  '写进配置的收起名单（hiddenTools）里有 alpha_two（取消真的落到了配置上）',
  configAfter.hiddenTools.includes('alpha_two'),
  '含 alpha_two',
  JSON.stringify(configAfter.hiddenTools),
);
check(
  '写进配置的收起名单里**没有** alpha_one（同组别的工具不许连坐）',
  !configAfter.hiddenTools.includes('alpha_one'),
  '不含 alpha_one',
  JSON.stringify(configAfter.hiddenTools),
);
check(
  '写进配置的键只有收起名单一个（老那两份名单不再写 —— 两份真相会各说各话）',
  JSON.stringify(Object.keys(configAfter).sort()) === '["hiddenTools"]',
  '["hiddenTools"]',
  JSON.stringify(Object.keys(configAfter).sort()),
);

// ★ 机制层那条路径单独钉一遍（收起名单口径，2026-12-07 task-25）：
//   取消其中一个之后，机制层 detachPackageNames 必须：
//     ① 把被取消的那个**加入收起名单**（它不再常驻）；
//     ② 同包**其余**工具**一个字都不许动**（不许连坐）——
//        新模型里每个工具各自独立，没有「包规则」会把谁拉回来。
//   ★ 老模型那套「摘包名 + 逐个点名保留」在新模型里**结构上不存在**
//     ⇒ 这里按新口径钉：被取消的那个进了收起名单，同包其余的没被连坐。
const selectionP2 = { hiddenTools: [] };
const afterOneToolOff2 = toggleSelection(
  selectionP2,
  { kind: 'group-tool', id: 'alpha_two' },
  false,
  ROWS_D,
);
check(
  '取消 alpha_two：同包的 alpha_one 还在常驻工具名单里（不许连坐）',
  afterOneToolOff2.tools.includes('alpha_one'),
  '含 alpha_one',
  JSON.stringify(afterOneToolOff2.tools),
);
const configAfterOneToolOff2 = selectionToConfig(afterOneToolOff2);
check(
  '取消 alpha_two：写回的配置里被取消的那个进了收起名单、同包其余的没被连坐',
  configAfterOneToolOff2.hiddenTools.includes('alpha_two')
    && !configAfterOneToolOff2.hiddenTools.includes('alpha_one'),
  '含 alpha_two、不含 alpha_one',
  JSON.stringify(configAfterOneToolOff2.hiddenTools),
);

// 整组勾上 / 整组取消。
// ★ 收起名单口径：勾上 = 把组里的工具**移出**收起名单；取消 = **加入**收起名单。
const afterGroupOn = toggleSelection(
  { hiddenTools: [] },
  alphaGroup,
  true,
  ROWS_D,
);
check(
  '勾上整组 fa-pkg-alpha：两个工具都进常驻工具名单',
  afterGroupOn.tools.includes('alpha_one') && afterGroupOn.tools.includes('alpha_two'),
  '含 alpha_one 与 alpha_two',
  JSON.stringify(afterGroupOn.tools),
);
// ★ 新口径（收起名单）：整组勾上 ⇒ 这一组的工具**都不在收起名单里**。
//   （老口径那条「写进常驻**包**名单的是包名」在新模型里没有对应物 ——
//     写回的是工具名数组，老那两份名单不再写。）
const configAfterGroupOn = selectionToConfig(afterGroupOn);
check(
  '勾上整组 fa-pkg-alpha：写回的配置里这一组的两个工具都不在收起名单里（整组常驻）',
  !configAfterGroupOn.hiddenTools.includes('alpha_one')
    && !configAfterGroupOn.hiddenTools.includes('alpha_two'),
  '两个都不在收起名单里',
  JSON.stringify(configAfterGroupOn.hiddenTools),
);

const afterGroupOff = toggleSelection(
  { hiddenTools: [] },
  alphaGroup,
  false,
  ROWS_D,
);
check(
  '取消整组 fa-pkg-alpha：两个工具都被摘掉',
  !afterGroupOff.tools.includes('alpha_one') && !afterGroupOff.tools.includes('alpha_two'),
  '两个都不在',
  JSON.stringify(afterGroupOff.tools),
);
// ★ 新口径（收起名单）：取消整组 ⇒ 这一组的工具**都进了收起名单**。
const configAfterGroupOff = selectionToConfig(afterGroupOff);
check(
  '取消整组 fa-pkg-alpha：写回的配置里这一组的两个工具都进了收起名单',
  configAfterGroupOff.hiddenTools.includes('alpha_one')
    && configAfterGroupOff.hiddenTools.includes('alpha_two'),
  '两个都在收起名单里',
  JSON.stringify(configAfterGroupOff.hiddenTools),
);

/* ═══════════════ ④ 漂移哨兵：页面那份与宿主那份必须一致 ═══════════════ */

console.log('');
console.log('④ 漂移哨兵：页面那份分组算法与 lib/index.js 那份逐字一致');

const hostIndex = await import('../lib/index.js');
const driftSample = ['ops_bash', 'ops_grep', 'web_search', 'todo_write', 'ask_user_question', 'x_y_z'];
check(
  '页面那份分组算法与 lib/index.js 那份结果一致（两份副本没漂移）',
  typeof hostIndex.groupToolNames === 'function'
    && JSON.stringify(hostIndex.groupToolNames(driftSample)) === JSON.stringify(groupToolNames(driftSample)),
  JSON.stringify(groupToolNames(driftSample)),
  typeof hostIndex.groupToolNames === 'function'
    ? JSON.stringify(hostIndex.groupToolNames(driftSample))
    : 'lib/index.js 没有导出这个函数',
);

/* ═══════════════ ⑤ 名单来源：宿主实时工具表（2026-12-04 task-8） ═══════════════ */

console.log('');
console.log('⑤ 名单来源：宿主实时全量工具表（历史调用记录只用来显示次数）');

/**
 * 假「宿主实时工具表」：宿主每轮探一次工具表，签名变了就重算并落盘
 * （tool-ownership.json 的 hostToolNames）。页面上的名单**以它为准**。
 *
 * 这里的四个名字各代表一件事：
 *   live_a_one / live_a_two  真实存在、也调用过、还归同一个包
 *   live_b_one               真实存在、调用过、但没有任何归属（独立工具）
 *   never_called_tool        **真实存在、但窗口期一次都没调用过** ⇒ 必须出现在页面上
 *   deleted_tool             **已经删掉了**，只在历史调用记录里还留着 ⇒ 必须不在页面上
 */
const LIVE_TABLE = ['live_a_one', 'live_a_two', 'live_b_one', 'never_called_tool'];
setRuntimeOwnership({
  degraded: false,
  tools: {
    live_a_one: 'fa-pkg-live', live_a_two: 'fa-pkg-live',
    // ★ 本插件自己的元工具按**包名**归到 dsh-tool-visibility（真机上就是这样）。
    ...Object.fromEntries(SELF_META_TOOLS.map((name) => [name, 'dsh-tool-visibility'])),
  },
  hostPackageTools: {},
  hostToolNames: LIVE_TABLE,
  verdicts: { 'fa-pkg-live': 'owner' },
});
const liveRows = buildRows(
  {
    merged: {
      live_a_one: 5, live_a_two: 3, live_b_one: 2,
      deleted_tool: 9,          // ← 已删的工具：历史记录里有，实时表里没有
      never_called_tool: 0,     // ← 真实存在，但没调用过
    },
  },
  ['fa-pkg-live'],
  { 'fa-pkg-live': 'owner' },
);
setRuntimeOwnership(null);   // 还原：不留残留给后面的断言

const liveNames = new Set(allToolNames(liveRows));
const livePrefixGroups = prefixGroups(liveRows.groups);

check(
  '⑤.1 实时表里有的、窗口期没调用过的工具出现在页面上（never_called_tool）',
  liveNames.has('never_called_tool'),
  '在页面上',
  liveNames.has('never_called_tool') ? '在页面上' : '不在页面上',
);
check(
  '⑤.2 已删掉的工具不在页面上（deleted_tool：历史记录里有、实时表里没有）',
  !liveNames.has('deleted_tool'),
  '不在页面上',
  liveNames.has('deleted_tool') ? '还在页面上（错）' : '不在页面上',
);
check(
  '⑤.3 本插件自己的两个元工具在页面上（宿主工具表里可能没有它们）',
  SELF_META_TOOLS.every((name) => liveNames.has(name)),
  JSON.stringify(SELF_META_TOOLS),
  JSON.stringify(SELF_META_TOOLS.filter((name) => liveNames.has(name))),
);
check(
  '⑤.4 实时表里同包的工具成组（live_a_one / live_a_two 都归 fa-pkg-live ⇒ 一组；组 id = 包名）',
  JSON.stringify(livePrefixGroups.map((g) => g.prefix))
    === JSON.stringify(['dsh-tool-visibility', 'fa-pkg-live']),
  '["dsh-tool-visibility","fa-pkg-live"]',
  JSON.stringify(livePrefixGroups.map((g) => g.prefix)),
);
check(
  '⑤.5 组数是现算的（宿主表 + 两个元工具 ⇒ 6 个工具、2 个包组 + 独立工具组）',
  liveRows.groups.length === 3 && liveRows.balance.totalTools === 6,
  '3 组（2 包组 + 独立工具组）/ 全量 6 个工具',
  `${liveRows.groups.length} 组 / 全量 ${liveRows.balance.totalTools} 个工具`,
);
check(
  '⑤.6 平衡校验成立（包内 + 异常 + 独立 === 全量）',
  liveRows.balance.ok === true && liveRows.balance.diff === 0,
  'ok=true diff=0',
  `ok=${liveRows.balance.ok} diff=${liveRows.balance.diff}`,
);
check(
  '⑤.7 「窗口期调用过几个」按**名单**算（已删的工具不计入）',
  liveRows.balance.usedTools === 3,
  3,
  liveRows.balance.usedTools,
);
const liveToolGroup = liveRows.groups.find((g) => g.id === 'dsh-tool-visibility');
check(
  '⑤.8 本插件自己那组（按包名 dsh-tool-visibility）是锁定的（勾选框禁用，取消不了）',
  !!liveToolGroup && liveToolGroup.locked === true,
  'locked=true',
  liveToolGroup ? `locked=${liveToolGroup.locked}` : '没有这一组',
);

/* ═══════════════ ⑥ 自检条数：钉住「一共多少条」 ═══════════════ */

console.log('');
console.log('⑥ 自检条数：钉住条数（基线就红的那一条是 verify-live-narrow）');

/**
 * 自检脚本条数 —— 与 scripts/run-all-checks.mjs 的枚举口径**逐字一致**：
 *   /^verify-.*\.mjs$/ 或 verify-client-load.cjs（run-all-checks 自己也这么数）。
 *
 * ★ 为什么要有这条：
 *   「37 条自检」这句话，**没有自检钉着就会悄悄变** ——
 *   有人加一条、删一条，数字就漂了，而报告里引用的还是旧数字。
 *   这里把条数钉死，并且把**基线就红的那一条**点名（verify-live-narrow），
 *   以后有人说「自检 37 条」时，这里能当场核。
 *
 * ★ 变更记录：
 *   35 → 36（2026-12-05）：新增 scripts/verify-profile-overlay.mjs
 *   —— 校验 profile 覆盖层能被宿主安全加载（重复键 / 条目被吞 / 必需 id 缺失）。
 *     起因为 2026-12-05 13:41 的启动崩溃：cordis.patch.yml 被文本工具改坏
 *     （吞掉 agent-default-model 条目起始行 → 同条目出现两个 name 键），
 *     宿主在 profile 加载阶段解析失败，整个 DSH 起不来，此时任何自检都跑不了。
 *   36 → 37（2026-12-05）：新增 scripts/verify-default-all-resident.mjs
 *   —— 「默认全常驻」那条默认口径的自检。
 *   38 → 39（2026-12-05，task-52）：新增 scripts/verify-protected-priority.mjs
 *   —— 受保护的底线工具「优先级高于用户常驻名单」+「代理调用受保护工具时当场拒绝」。
 *   39 → 40（2026-12-05，task-53）：新增 scripts/verify-lock-ask-user-question.mjs
 *   —— 「ask_user_question 进锁」的自检（锁的优先级 / 回归 / 设置页灰框与徽章 / 锁名单正好 3 个）。
 *   40 → 41（2026-12-06，task-54）：新增 scripts/verify-main-agent-default.mjs
 *   —— 「主代理只读」默认关着（键还留着、还能手动开）的自检。
 *   41 → 40（2026-12-06，task-56）：**删掉** scripts/verify-protected-priority.mjs
 *   —— 它守的是「5 个受保护工具永不收起」（2026-12-05 task-52 加的），
 *     那份机制已被用户拍板**回退**（锁只有 3 个）。
 *     回退后的契约改由这两条守：
 *       · scripts/verify-lock-scope.mjs  —— 锁的范围 + 另外 4 个能被收起 + 代理拒绝口径
 *       · scripts/verify-protect.mjs     —— 「不勾就照常被收」+ 锁住的那几个不被收
 *   41 → 42（2026-12-06，单 1「删死代码」的守卫）：新增 scripts/verify-host-restrict-report.mjs
 *   —— 守住「宿主拒绝收窄」那条路（三个函数：报出来 + 剔掉重试 + 整体不收）
 *      与「老字段读时迁移」的分档（含「全选」哨兵那档）。
 *   40 → 41（2026-12-06，P1「代理自锁」第二次复发）：新增 scripts/verify-proxy-channel.mjs
 *   —— 「代理通道」的回归守卫：**读源码里那个调用点的条件表达式并真的求值一遍**，
 *     断言「代理拒绝」那条判据按**可见性**判：元工具（tool_visibility_invoke /
 *     tool_visibility_list）常驻可见 ⇒ 判据为**真** ⇒ 代理调它们被拦（外层那次调用是原生的，
 *     不受影响）；被收起的工具 ⇒ 判据为**假** ⇒ 放行。并且「收不掉」那层照旧认元工具
 *     （两层判据不许互相污染）。
 *     ★ 为什么不能只靠 verify-lock-scope.mjs 那几条**按函数名**断言：
 *       那些断言问的是「isHostBaseToolName 这个函数对元工具返回什么」，
 *       而**调用点换成别的函数时它们照样绿**（函数本身没变）⇒ 看着绿、其实没守住。
 *       这一条读的是**调用点本身**，改名、搬家、换实现都照样咬得住。
 *   42 → 43（2026-12-06，task-75）：新增 scripts/verify-resident-consistency.mjs
 *   —— 「常驻口径」的回归守卫：两个名单都空（从没配过）时页面与判定层必须同答案；
 *     「包类全选」不许波及「工具类」（算不出归属包的 ⇒ 不常驻）；
 *     「工具名单点名的」照常常驻；外加「页面列出来但算不出归属包」那条边角。
 *     ★ 起因：验收者 verifier-t14-crossclass **当时**变异对照实证过 —— 那时全部自检里
 *       **一条都没钉住**这两条修复（control 与 mutant 各跑一遍全部自检，断言结果发生变化 = 0）⇒
 *       以后谁把那行删掉，42 条全绿、泄漏原样回来。
 */
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const checkFiles = fs.readdirSync(scriptDir)
  .filter((name) => /^verify-.*\.mjs$/.test(name) || name === 'verify-client-load.cjs')
  .sort();
// ★ 2026-12-07：自检脚本的条数跟着走 —— 本单新增 verify-rename-inference.mjs，
//   设置页那张单新增 verify-settings-newtool-ui.mjs ⇒ 43 → 45；
//   排行榜筛选那张单新增 verify-stats-filter-ui.mjs ⇒ 45 → 46；
//   统计数据源那张单新增 verify-stats-source.mjs ⇒ 46 → 47；
//   按天统计那张单新增 verify-stats-daily.mjs ⇒ 47 → 48；
//   按天统计（页面）那张单新增 verify-stats-daily-ui.mjs ⇒ 48 → 49。
//   （这条断言的意图是「谁新增了自检就得把计数改对」，不是钉死某个数字。）
check(
  // ★ 2026-12-08（用户拍板「改成自动数」）：条数不再写死 —— 本行只断言清单非空，
  //   真实条数由目录枚举得出，「文档里写的数字对不对」交给文档条数守卫（且它只提醒、不判红）。
  '⑥.1 自检脚本清单非空（条数由目录自动枚举，不写死）',
  checkFiles.length > 0,
  '>0',
  checkFiles.length,
);
check(
  '⑥.2 基线就红的那一条在名单里：verify-live-narrow.mjs（其余全过）',
  checkFiles.includes('verify-live-narrow.mjs'),
  '在名单里',
  checkFiles.includes('verify-live-narrow.mjs') ? '在名单里' : '不在名单里（名单变了）',
);

/* ═══════════════ ⑦ 名单从哪来：页面打开时向宿主要（实时），拿不到退回烘进去那份 ═══════════════ */

console.log('');
console.log('⑦ 名单来源：页面打开那一刻向宿主要实时表；拿不到就退回构建期那份（不白屏）');

/**
 * 假的「构建期烘进去那份」（= 降级兜底）：只有 baked_one。
 * 页面刚打开时槽位里装的就是它（产物里 setRuntimeOwnership(__DT_OWNERSHIP__) 装的）。
 */
const BAKED = {
  degraded: false,
  tools: { baked_one: 'fa-pkg-baked' },
  hostPackageTools: {},
  hostToolNames: ['baked_one'],
  verdicts: { 'fa-pkg-baked': 'owner' },
};

/** 假的「宿主此刻那份」：只有 live_one。 */
const LIVE = {
  degraded: false,
  tools: { live_one: 'fa-pkg-live' },
  hostPackageTools: {},
  hostToolNames: ['live_one'],
  verdicts: { 'fa-pkg-live': 'owner' },
};

/** 假的宿主客户端 ctx：能给实时包清单。 */
const fakeCtx = {
  remote: {
    pluginInventory: {
      list: async () => ({
        ok: true,
        value: { entries: [{ moduleName: 'fa-pkg-live', enabled: true }] },
      }),
    },
  },
};

// ① 降级：fetch 拿不到 ⇒ 页面照常用烘进去那份（名单不为空、不白屏、不返回 null）。
setRuntimeOwnership(BAKED);
const degradedRows = await loadLiveRows(fakeCtx, { merged: {} }, BAKED.verdicts, {
  fetch: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:63666'); },
});
const degradedNames = new Set(allToolNames(degradedRows || {}));
check(
  '⑦.1 fetch 拿不到时页面**照常有工具列表**（不白屏、不返回 null）',
  degradedRows !== null && degradedNames.size > 0,
  '非 null 且名单非空',
  `rows=${degradedRows === null ? 'null' : '有'}，名单 ${degradedNames.size} 个`,
);
check(
  '⑦.2 fetch 拿不到时用的是**构建期那份**（baked_one 在、宿主的 live_one 不在）',
  degradedNames.has('baked_one') && !degradedNames.has('live_one'),
  'baked_one 在 / live_one 不在',
  [...degradedNames].join(','),
);
check(
  '⑦.3 fetch 拿不到时判定是「降级」',
  getOwnershipSource() === 'baked',
  getOwnershipSource(),
);

// ② 实时：fetch 拿到 ⇒ 用宿主此刻那份（baked_one 让位给 live_one）。
const liveRowsNow = await loadLiveRows(fakeCtx, { merged: {} }, BAKED.verdicts, {
  fetch: async () => ({
    status: 200,
    json: async () => ({ ok: true, value: {}, routeRegistered: true, ownership: LIVE }),
  }),
});
const liveNamesNow = new Set(allToolNames(liveRowsNow || {}));
check(
  '⑦.4 拿到宿主那份时页面上是**实时的**名单（live_one 在、baked_one 不在）',
  liveNamesNow.has('live_one') && !liveNamesNow.has('baked_one'),
  'live_one 在 / baked_one 不在',
  [...liveNamesNow].join(','),
);
check(
  '⑦.5 拿到宿主那份时判定是「实时」',
  getOwnershipSource() === 'live',
  getOwnershipSource(),
);
check(
  '⑦.6 实时名单里本插件自己的两个元工具仍然在',
  SELF_META_TOOLS.every((name) => liveNamesNow.has(name)),
  JSON.stringify(SELF_META_TOOLS),
  JSON.stringify(SELF_META_TOOLS.filter((name) => liveNamesNow.has(name))),
);
setRuntimeOwnership(null);   // 还原：不留残留给后面的人

/* ═══════════════ ⑧ 搜索：工具名命中只出那一个；组名/前缀/中文包名命中才出整组 ═══════════════ */

console.log('');
console.log('⑧ 搜索：搜工具名只出命中的那些；搜**完整包名**才出整组（用户 2026-12-06 报障）');

// ★ 用户截图那条 bug 的判据（真机实证）：
//   搜 `run` ⇒ 列出来的是 mnemon_document_create / mnemon_forget / mnemon_link —— 一个都不含 run。
//   根因：老口径「组里**任一**工具名命中 ⇒ **整组**返回」。
//   ⇒ 口径改成（用户拍板的方案 A）：
//     ① 工具名命中 ⇒ 该组**只保留命中的那些工具**；
//     ② 组名（= **包名**）/ 中文包名命中、而组内**没有**工具名命中 ⇒ 整组返回。

// ── ① 搜一个**只在某个工具名里**的词（three 只出现在 alpha_three 里）──
const hitsThree = filterGroups(groupsB, 'three');
check(
  '⑧.1 搜只在工具名里的词 three：只出 fa-pkg-alpha 那一组',
  hitsThree.length === 1 && hitsThree[0]?.id === 'fa-pkg-alpha',
  '1 组（fa-pkg-alpha）',
  `${hitsThree.length} 组（${hitsThree.map((g) => g.id).join(', ')}）`,
);
check(
  '⑧.2 搜 three：fa-pkg-alpha 组里只剩命中的那个工具（不是整组 3 个）',
  JSON.stringify(hitsThree[0]?.names) === JSON.stringify(['alpha_three']),
  '["alpha_three"]',
  JSON.stringify(hitsThree[0]?.names),
);
const returnedThree = hitsThree.flatMap((g) => g.names || []);
check(
  '⑧.3 搜 three：返回的每一个工具名都含 three（用户截图那条 bug 的判据）',
  returnedThree.length > 0 && returnedThree.every((n) => String(n).toLowerCase().includes('three')),
  '每一个都含 three',
  JSON.stringify(returnedThree),
);

// ── ② 搜一个**在某组包名里**的词（beta）──
//   ★ 为什么这条恒成立：包名（fa-pkg-beta）与那一族工具名里的那段（beta_*）同源，
//     所以包名里的任何一段都能搜到那一组。
//     但这条断言照样要钉：口径改成「只保留命中的工具」之后，它仍是必须成立的不变量。
const hitsBeta = filterGroups(groupsB, 'beta');
check(
  '⑧.4 搜包名里的词 beta：出 fa-pkg-beta 那一组（整组都在）',
  hitsBeta.length === 1 && hitsBeta[0]?.id === 'fa-pkg-beta',
  '1 组（fa-pkg-beta）',
  `${hitsBeta.length} 组（${hitsBeta.map((g) => g.id).join(', ')}）`,
);
const returnedBeta = hitsBeta.flatMap((g) => g.names || []);
check(
  '⑧.5 搜 beta：返回的每一个工具名都含 beta',
  returnedBeta.length > 0 && returnedBeta.every((n) => String(n).toLowerCase().includes('beta')),
  '每一个都含 beta',
  JSON.stringify(returnedBeta),
);

// ── ③ 搜**组名**、而组内没有任何工具名命中 ⇒ 整组返回 ──
const hitsSolo = filterGroups(groupsB, '独立');
check(
  '⑧.6 搜组名「独立」（组内没有工具名命中）：整组返回',
  hitsSolo.length === 1 && hitsSolo[0]?.solo === true
    && JSON.stringify(hitsSolo[0]?.names) === JSON.stringify(['lonely_tool']),
  '1 组（独立工具组，含 lonely_tool）',
  `${hitsSolo.length} 组（${hitsSolo.map((g) => g.id).join(', ')}），成员 ${JSON.stringify(hitsSolo[0]?.names)}`,
);

// ── ④ 组头**只显示完整包名**（2026-12-09：手写中文名表已删，「中文名 · 包名」两段改成一段）──
const groupsE = buildGroups(ROWS_E);
const mnemonGroupE = groupsE.find((g) => g.id === 'dsh-mnemon');
check(
  '⑧.7 组头显示**完整包名**：group.label === 包名，且组对象上不再有 zh 字段',
  mnemonGroupE?.label === 'dsh-mnemon' && mnemonGroupE?.id === 'dsh-mnemon'
    && !Object.prototype.hasOwnProperty.call(mnemonGroupE || {}, 'zh'),
  "label='dsh-mnemon' 且没有 zh 字段",
  JSON.stringify({ label: mnemonGroupE?.label, zh: mnemonGroupE?.zh }),
);
// ★ 反面也钉住：认不出来的包名**不许编**任何名字出来（组头上只有包名本身）。
const fakePkgGroupA = prefixGroups(groupsA).find((g) => g.prefix === 'fa-pkg-alpha');
check(
  '⑧.7b 认不出来的包名不编任何名字（没有 zh 字段，label 就是包名本身）',
  !Object.prototype.hasOwnProperty.call(fakePkgGroupA || {}, 'zh')
    && fakePkgGroupA?.label === 'fa-pkg-alpha',
  "没有 zh 字段且 label='fa-pkg-alpha'",
  JSON.stringify({ label: fakePkgGroupA?.label, zh: fakePkgGroupA?.zh }),
);
const hitsZh = filterGroups(groupsE, '记忆');
check(
  '⑧.8 搜旧中文名「记忆」不再命中任何组（手写中文名表已删，中文名搜索规则一并删掉 —— 不留死代码）',
  hitsZh.length === 0,
  '0 组',
  `${hitsZh.length} 组（${hitsZh.map((g) => g.id).join(', ')}）`,
);
const hitsPackageE = filterGroups(groupsE, 'dsh-mnemon');
check(
  '⑧.8b 搜**完整包名** dsh-mnemon：整组返回（包名是现在唯一的组名来源）',
  hitsPackageE.length === 1 && hitsPackageE[0]?.id === 'dsh-mnemon'
    && JSON.stringify(hitsPackageE[0]?.names) === JSON.stringify(['mnemon_alpha', 'mnemon_beta']),
  '1 组（dsh-mnemon，含两个工具）',
  `${hitsPackageE.length} 组，成员 ${JSON.stringify(hitsPackageE[0]?.names)}`,
);

// ── ⑤ 收窄后仍带着**整组**名单 ⇒ 组级勾选框按整组判定（显示与动作对得上）──
//   ★ 组里的工具名是**排好序**的（groupToolNames 里 names.sort()）⇒ 比集合不比顺序。
check(
  '⑧.9 收窄后的组仍带着整组名单（allNames）：组级勾选框按整组算，不是按看得见的那几个',
  JSON.stringify([...(hitsThree[0]?.allNames || [])].sort()) === JSON.stringify(['alpha_one', 'alpha_three', 'alpha_two']),
  '["alpha_one","alpha_three","alpha_two"]（排序后）',
  JSON.stringify([...(hitsThree[0]?.allNames || [])].sort()),
);

// ── ⑥ 渲染层：搜索态下只画命中的工具行 ──
const vmSearch = buildViewModel({
  rows: { ...ROWS_B, groups: groupsB, balance: null, hasStats: true },
  selection: { packages: [], tools: [], allPackages: false, allTools: false },
  query: 'three',
});
const htmlSearch = renderToHtml(vmSearch);
check(
  '⑧.10 搜索态渲染：命中的那个工具有勾选框',
  !!inputTag(htmlSearch, 'group-tool', 'alpha_three'),
  '有',
  String(inputTag(htmlSearch, 'group-tool', 'alpha_three')),
);
const notMatched = ['alpha_one', 'alpha_two', 'beta_one', 'beta_two', 'single_tool', 'lonely_tool'];
check(
  '⑧.11 搜索态渲染：没命中的工具**一个都不出现**',
  notMatched.every((name) => !inputTag(htmlSearch, 'group-tool', name)),
  '六个都不出现',
  JSON.stringify(notMatched.filter((name) => !!inputTag(htmlSearch, 'group-tool', name))),
);
const groupInputSearch = inputTag(htmlSearch, 'group', 'fa-pkg-alpha');
check(
  '⑧.12 搜索态：组头写的是「1 个工具」（与画出来的行数一致）',
  !!groupInputSearch && groupInputSearch.includes('（1 个工具）'),
  '标签里带 （1 个工具）',
  String(groupInputSearch),
);

// ── ⑦ 组级勾选框按**整组**判定（它的动作是整组：toggleSelection 走 rows.groups）──
//   ★ 怎么判「是不是勾上态」：标签里的 checked 属性是**裸属性**（前面是空格）。
//     `aria-checked="mixed"` 里的 checked 前面是「-」⇒ 不算（别拿 includes('checked') 判）。
const isFullyChecked = (tag) => /(^|\s)checked(\s|=|>)/.test(String(tag || ''));
const vmSearchPartial = buildViewModel({
  rows: { ...ROWS_B, groups: groupsB, balance: null, hasStats: true },
  selection: { packages: [], tools: ['alpha_three'], allPackages: false, allTools: false },
  query: 'three',
});
const groupInputPartial = inputTag(renderToHtml(vmSearchPartial), 'group', 'fa-pkg-alpha');
check(
  '⑧.13 搜索态：组级勾选框按**整组**判定（整组 3 个只勾了 1 个 ⇒ 半选态，不是勾上态）',
  !!groupInputPartial && !isFullyChecked(groupInputPartial) && groupInputPartial.includes('aria-checked="mixed"'),
  '标签里是半选态（aria-checked="mixed"）且没有裸 checked 属性',
  String(groupInputPartial),
);
const vmSearchAll = buildViewModel({
  rows: { ...ROWS_B, groups: groupsB, balance: null, hasStats: true },
  selection: { packages: [], tools: ['alpha_one', 'alpha_two', 'alpha_three'], allPackages: false, allTools: false },
  query: 'three',
});
const groupInputAll = inputTag(renderToHtml(vmSearchAll), 'group', 'fa-pkg-alpha');
check(
  '⑧.14 搜索态：整组都常驻时组级勾选框才是勾上态',
  !!groupInputAll && isFullyChecked(groupInputAll),
  '标签里带裸 checked 属性',
  String(groupInputAll),
);

/* ═══════════════ ⑨ 🟡「收不掉」那一类（2026-12-06 单 4 收尾） ═══════════════ */

console.log('');
console.log('⑨ 🟡「收不掉」：**判定层**给的那份名单 → 页面灰掉 + 强制勾上 + 算进常驻 + 组头也灰掉');

/*
 * ★★★ 2026-12-13（t28）：判据换了 —— 不再由页面拿两份名单相减。
 *   以前：页面算「(页面列出的工具 ∩ 宿主本轮工具表) − 宿主说可收的」
 *     ⇒ 两份名单**不同源** ⇒ 真机上 12 个工具被误标成「DSH 不让藏」。
 *   现在：**判定层**（lib/index.js 的 judgedUnrestrictableNames）算的那份逐名名单，
 *     与可收名单**同一次计算、同一个作用域** ⇒ 页面只负责显示。
 *   ⇒ 下面的夹具分两份：可收的那份（宿主给的）与判定层那份（**故意不同源**）。
 */
const HOST_RESTRICTABLE = ['alpha_one', 'alpha_two', 'alpha_three', 'alpha_four'];
// ★ 判定层给的那份：只有 beta_one / beta_two 是「宿主不让收」的。
const JUDGED_UNRESTRICTABLE = ['beta_one', 'beta_two'];

// 数据集 F：3 个用户勾的（🟢）+ 1 个用户没勾的（🔵）+ 2 个宿主不让收的（🟡）。
const ROWS_F = {
  packages: [
    pkgRow('fa-pkg-alpha', ['alpha_one', 'alpha_two', 'alpha_three', 'alpha_four'], 100),
    pkgRow('fa-pkg-beta', ['beta_one', 'beta_two'], 20),
  ],
  tools: [],
  anomalies: [],
  toolCalls: {
    alpha_one: 60, alpha_two: 30, alpha_three: 10, alpha_four: 4,
    beta_one: 12, beta_two: 8,
  },
};
// ★ 收起名单口径（2026-12-07 task-25）：勾选状态 = **收起名单**。
//   这一份里：alpha_one / alpha_two / alpha_three 常驻（不在名单里），
//   alpha_four 被收起（在名单里）；
//   🟡「收不掉」的 beta_one / beta_two **根本不该出现在收起名单里**
//   （宿主不让收 ⇒ 一直看得见 ⇒ 语义上就是常驻）。
const SELECTION_F = { hiddenTools: ['alpha_four'] };

// ── 接线：宿主那条 GET 路由（lib/settings-route.js）真的回 restrictableNames ──
// ★ 假的 ctx：给一个能立刻注册成功的 webServer（不给 ⇒ 路由会每 2 秒重试 30 次，进程退不出来）。
// ★★ 2026-12-10：还得给一道**假的宿主准入闸**（connection.requestRejection 返回 undefined = 放行）——
//   真宿主上这条路由归宿主那道闸管（裸 webServer 上的 exact 路由，宿主自己的 /api 围栏看不到它；
//   门锁本身怎么验 ⇒ scripts/verify-route-admit.mjs）。
const fakeRouteCtx = {
  webServer: { register: () => {} },
  connection: { requestRejection: () => undefined },
  // ★★ 2026-12-13（t29）：**名单只有一份** —— 路由的主名单 = 宿主此刻的工具表。
  //   夹具必须给出这张表（注册表线最小的形状），否则路由会判「快照不可用」，
  //   可收/不可收两份名单都会被过滤成空（那是**对的**，夹具得跟上）。
  tools: {
    getAll: () => ['alpha_one', 'alpha_two', 'alpha_three', 'alpha_four', 'beta_one', 'beta_two']
      .map((name) => ({ name })),
    get: (name) => ['alpha_one', 'alpha_two', 'alpha_three', 'alpha_four', 'beta_one', 'beta_two']
      .map((n2) => ({ name: n2 })).find((d) => d.name === name),
  },
};
const fakeRoute = registerSettingsRoute({
  ctx: fakeRouteCtx,
  current: { hiddenTools: [] },
  // ★★ 2026-12-13（t10 审查 F1）：自检一律给**临时目录** ——
  //   注册路由会往 <dataDir>/settings-route-diag.json 落诊断读数；
  //   不给就会按默认口径写到**生产目录**，把真机那份诊断覆盖成假读数。
  dataDir: SELF_CHECK_DATA_DIR,
  // ★ 这一份就是 lib/index.js 每轮从 tools.view(scope) 取来的那份（接线的那一头）。
  getRestrictableNames: () => HOST_RESTRICTABLE,
  // ★★ 2026-12-13（t28）：**判定层**给的那份「宿主不让收」的逐名名单
  //   （与上面那份**故意不同源** —— 正是当年误标的形状）。
  //   页面**不再自己相减** ⇒ 页面标的「不让藏」就是这一份。
  getUnrestrictableNames: () => JUDGED_UNRESTRICTABLE,
});

/** 调一次那条 GET 路由，把响应体抓出来。 */
function callSettingsGet() {
  return new Promise((resolve) => {
    let raw = '';
    const res = {
      statusCode: 0,
      setHeader() {},
      end(payload) { raw = payload; resolve(JSON.parse(raw)); },
    };
    fakeRoute.handler(
      { method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: {} },
      res,
    );
  });
}

const settingsBody = await callSettingsGet();
check(
  '⑨.1 宿主那条 GET 路由的回包里带着「可被收」名单（接线通）',
  Array.isArray(settingsBody.restrictableNames)
    && settingsBody.restrictableNames.length === 4
    && settingsBody.restrictableNames.includes('alpha_one')
    && !settingsBody.restrictableNames.includes('beta_one'),
  JSON.stringify(HOST_RESTRICTABLE),
  JSON.stringify(settingsBody.restrictableNames),
);

// ── 设置页真的拿得到它（fetch → 模块级槽位）──
// ★ 这一步走的是页面**真正**的那条路（fetchLiveOwnership）：路由回什么，页面就收什么。
setHostRestrictableNames(null);
setHostUnrestrictableNames(null);
await fetchLiveOwnership({
  fetch: async () => ({ status: 200, json: async () => settingsBody }),
});
const gotNames = getHostRestrictableNames();
const gotJudged = getHostUnrestrictableNames();
check(
  '⑨.2 设置页真的拿到了宿主那份「可被收」名单（fetch → 槽位）',
  Array.isArray(gotNames) && gotNames.length === 4 && gotNames.includes('alpha_one')
    && !gotNames.includes('beta_one'),
  JSON.stringify(HOST_RESTRICTABLE),
  JSON.stringify(gotNames),
);
check(
  '⑨.2b 设置页也拿到了**判定层**那份「不让收」名单（fetch → 槽位；逐名一致）',
  Array.isArray(gotJudged)
    && gotJudged.length === JUDGED_UNRESTRICTABLE.length
    && JUDGED_UNRESTRICTABLE.every((n) => gotJudged.includes(n)),
  JSON.stringify(JUDGED_UNRESTRICTABLE),
  JSON.stringify(gotJudged),
);

// ── 页面：拿这份名单渲染（**不**在 state 里直接传 ⇒ 走的是槽位那条真路）──
// ★ 2026-12-08（t45）：判「收不掉」现在**要求宿主本轮工具表已知**
//   （拿不到 ⇒ 一个都不判，与 isRemovedTool 同一条原则）⇒ 这一段的夹具必须把
//   **宿主此刻有哪些工具**也装上（真实页面里「可被收名单」与「工具表」是一起来的）⇒ known=true。
setRuntimeOwnership({
  tools: {
    alpha_one: 'fa-pkg-alpha', alpha_two: 'fa-pkg-alpha',
    alpha_three: 'fa-pkg-alpha', alpha_four: 'fa-pkg-alpha',
    beta_one: 'fa-pkg-beta', beta_two: 'fa-pkg-beta',
  },
  hostToolNames: [
    'alpha_one', 'alpha_two', 'alpha_three', 'alpha_four', 'beta_one', 'beta_two',
  ],
});
const groupsF = buildGroups(ROWS_F);
const vmF = buildViewModel({
  rows: { ...ROWS_F, groups: groupsF, balance: null, hasStats: true },
  selection: SELECTION_F,
});
const htmlF = renderToHtml(vmF);
setRuntimeOwnership(null);   // 还原：不留残留给后面的断言

const yellowRowF = inputTag(htmlF, 'group-tool', 'beta_one');
// ★ 2026-12-07（task-28）：整组都是🟡「收不掉」的那一组 —— 现在它们被收进
//   **「不可取消」那一组**（原 fa-pkg-beta 那个组整组不显示了）。
const yellowGroupF = inputTag(htmlF, 'group', LOCKED_GROUP_ID);
const greenRowF = inputTag(htmlF, 'group-tool', 'alpha_one');
const blueRowF = inputTag(htmlF, 'group-tool', 'alpha_four');
const greenGroupF = inputTag(htmlF, 'group', 'fa-pkg-alpha');
// 统计条上的三个数（覆盖率 / 常驻工具数 / 隐藏工具数）。
const summaryNumsF = [...htmlF.matchAll(/<span class="summary-num">([^<]*)<\/span>/g)].map((m) => m[1]);

check(
  '⑨.3 🟡 那一行是禁用态（灰掉、点不动）',
  !!yellowRowF && yellowRowF.includes('disabled='),
  '标签里带 disabled',
  String(yellowRowF),
);
check(
  '⑨.4 🟡 那一行的勾选框是勾上态（收不掉 = 常驻，用户 2026-12-06 拍板）',
  !!yellowRowF && isFullyChecked(yellowRowF),
  '标签里带 checked',
  String(yellowRowF),
);
check(
  '⑨.5 🟡 那一行底下写清了「为什么灰着」（2026-12-09 t46：按**原因**写 —— 这一档是「DSH 不让藏」）',
  htmlF.includes(PAGE_COPY.unrestrictableReasonHostHint),
  PAGE_COPY.unrestrictableReasonHostHint,
  htmlF.includes(PAGE_COPY.unrestrictableReasonHostHint) ? '有' : '没有',
);
check(
  '⑨.6 常驻工具数必须把🟡「收不掉」的那两个也算进去（3 个常驻 + 2 个🟡 = 5）',
  summaryNumsF[1] === '5',
  5,
  String(summaryNumsF[1]),
);
check(
  '⑨.6b 隐藏工具数是 1（只有那个没勾的 alpha_four；🟡 一直看得见，不算被藏）',
  summaryNumsF[2] === '1',
  1,
  String(summaryNumsF[2]),
);
check(
  '⑨.7 整组都是🟡「收不掉」时组头也是禁用态（点它没有可见效果）',
  !!yellowGroupF && yellowGroupF.includes('disabled='),
  '标签里带 disabled',
  String(yellowGroupF),
);
check(
  '⑨.8 整组都是🟡时组头底下写清了原因',
  htmlF.includes('这一组的工具程序都不让收'),
  '页面里有那句话',
  htmlF.includes('这一组的工具程序都不让收') ? '有' : '没有',
);
check(
  '⑨.9 组头「已勾 n」把🟡算进去了（fa-pkg-beta 组是 2，不是 0）',
  /已勾 2/.test(htmlF),
  '页面里有「已勾 2」',
  (htmlF.match(/已勾 \d+/g) || []).join(' | '),
);
check(
  '⑨.10 🟢 那一行没被误伤：勾着、没灰（用户仍能取消）',
  !!greenRowF && isFullyChecked(greenRowF) && !greenRowF.includes('disabled='),
  '勾上 + 没灰',
  String(greenRowF),
);

// ── ⑨.11（t6 补闸）：🟡「收不掉」的工具**即使被写进收起名单**，组头「已勾 n」也要算上它 ──
//   ★ 为什么要有这一条（老守卫是软的）：老夹具里 beta_one / beta_two **压根不在收起名单里**
//     ⇒「把🟡算进常驻」那半句实现（unrestrictableSet.has(name) || …）在老夹具下是**空转**的
//     ⇒ 变异把它删掉，自检照样全绿（**假绿**：守卫存在但不咬人）。
//   ★ 这一条让它**可观察**：把 beta_one 写进收起名单 ⇒ 组头仍必须说「已勾 2」。
//   ★ 这场景**本来不该发生**（判定层不会把🟡写进收起名单）—— 正是「不该发生」才要有守卫。
const SELECTION_F2 = { hiddenTools: ['alpha_four', 'beta_one'] };
const vmF2 = buildViewModel({
  rows: { ...ROWS_F, groups: groupsF, balance: null, hasStats: true },
  selection: SELECTION_F2,
});
const htmlF2 = renderToHtml(vmF2);
setRuntimeOwnership(null);   // 还原：不留残留给后面的断言
const lockedCheckedF2 = groupCheckedCount(htmlF2, LOCKED_GROUP_ID);
check(
  '⑨.11 组头「已勾 n」把**藏在收起名单里**的🟡也算进去（不可取消组是 2，不是 1）',
  lockedCheckedF2 === 2,
  2,
  String(lockedCheckedF2),
);
// ── ⑨.12（t10，F3）：组头里两段文字之间**必须有分隔符** ──
//   ★ 症状：真机渲染成「已勾合计 2,052 次调用共 3 个：…」—— 「次调用」与「共 3 个」连成一句，
//     读不出来那半句说的是什么。（2026-12-27 t2 后组头只到「已勾 3」：没有分隔符会连成「已勾 3共 3 个」。）
//   ★ 判据：「不可取消」那一组的组头第二行里，「共 N 个」前面**必须有** '·'。
const lockedMetaF = groupMetaAfterInput(htmlF, LOCKED_GROUP_ID);
check(
  '⑨.12 组头里「已勾 n」与「共 N 个」之间**有分隔符**（不然连成「已勾 3共 3 个」一句）',
  /·共 \d+ 个/.test(lockedMetaF) && !/已勾 \d+共/.test(lockedMetaF),
  '组头第二行里有「·共 N 个」',
  lockedMetaF || '（没读到组头第二行）',
);
check(
  '⑨.11 🔵 那一行没被误伤：没勾、没灰（用户仍能勾上）',
  !!blueRowF && !isFullyChecked(blueRowF) && !blueRowF.includes('disabled='),
  '没勾 + 没灰',
  String(blueRowF),
);
check(
  '⑨.12 普通组的组头没被误伤（没灰）',
  !!greenGroupF && !greenGroupF.includes('disabled='),
  '标签里不带 disabled',
  String(greenGroupF),
);
check(
  '⑨.13 🟢 / 🔵 仍可勾可取消（取消逻辑没被🟡那档污染）',
  toggleSelection(SELECTION_F, { kind: 'group-tool', id: 'alpha_four' }, true, ROWS_F).tools.includes('alpha_four')
    && !toggleSelection(SELECTION_F, { kind: 'group-tool', id: 'alpha_one' }, false, ROWS_F).tools.includes('alpha_one'),
  '勾上 alpha_four 生效 / 取消 alpha_one 生效',
  JSON.stringify({
    afterCheck: toggleSelection(SELECTION_F, { kind: 'group-tool', id: 'alpha_four' }, true, ROWS_F).tools,
    afterUncheck: toggleSelection(SELECTION_F, { kind: 'group-tool', id: 'alpha_one' }, false, ROWS_F).tools,
  }),
);

/* ═══════════════ ⑩ 「不可取消」那一组：组头写构成 + 行内按原因标注（t46） ═══════════════ */

console.log('');
console.log('⑩ 「不可取消」组：组头写清构成，展开后每一行按**原因**分别标注');

/*
 * ★ 2026-12-09（t46，用户拍板）：「不拆组，只把构成写在组头上；……展开的细节里面区分清楚就好了，
 *   比如 ask 那个工具，是因为别的工具的依赖问题，我们自己插件的工具就是原工具，
 *   然后剩下的其他的就标记为 dsh 不让藏之类的」。
 * ⇒ 这一段用三类各一个工具做夹具：
 *   · tool_visibility_list / tool_visibility_invoke = 本插件元工具（插件自己的常量）⇒「本插件必需」
 *   · ask_user_question                             = 锁名单里的依赖类       ⇒「其他功能依赖」
 *   · host_only_tool                                = 宿主不让收（兜底）      ⇒「DSH 不让藏」
 */

const REASON_SELF = 'tool_visibility_list';
const REASON_SELF2 = 'tool_visibility_invoke';
const REASON_DEP = 'ask_user_question';
const REASON_HOST = 'host_only_tool';
const REASON_PLAIN = 'plain_tool';

const ROWS_G = {
  packages: [
    pkgRow('fa-pkg-g', [REASON_SELF, REASON_SELF2, REASON_DEP, REASON_HOST, REASON_PLAIN], 30),
  ],
  tools: [],
  anomalies: [],
  toolCalls: {
    [REASON_SELF]: 3, [REASON_SELF2]: 2, [REASON_DEP]: 1, [REASON_HOST]: 5, [REASON_PLAIN]: 4,
  },
};
const groupsG = buildGroups(ROWS_G);

// 宿主本轮的工具表（known=true）：五个都在。
setRuntimeOwnership({
  tools: {},
  hostToolNames: [REASON_SELF, REASON_SELF2, REASON_DEP, REASON_HOST, REASON_PLAIN],
});
const htmlG = renderToHtml(buildViewModel({
  rows: { ...ROWS_G, groups: groupsG, balance: null, hasStats: true },
  selection: { hiddenTools: [] },
  // ★ 2026-12-13（t28）：**判定层**给的那份（页面不再相减）。
  //   host_only_tool 是「DSH 不让藏」的那个；其余三个是锁名单（self/self2/dependency）。
  unrestrictableNames: [REASON_HOST],
}));
// ★ 判定层说「0 个」⇒ 组里只剩静态锁名单那 3 个（构成照算：host 那一段是 0）。
setRuntimeOwnership({ tools: {}, hostToolNames: [] });
const htmlGNoTable = renderToHtml(buildViewModel({
  rows: { ...ROWS_G, groups: groupsG, balance: null, hasStats: true },
  selection: { hiddenTools: [] },
  unrestrictableNames: [],
}));
// ★ 判定层那份名单**没拿到**（null）⇒ 组里同样只剩锁名单那 3 个，
//   但组头那一段显示「未知」（**不是**假的 0 个 —— 那会被读成「DSH 没有不让藏的工具」）。
const htmlGUnknown = renderToHtml(buildViewModel({
  rows: { ...ROWS_G, groups: groupsG, balance: null, hasStats: true },
  selection: { hiddenTools: [] },
  unrestrictableNames: null,
}));
setRuntimeOwnership(null);   // 还原：不留残留给后面的断言

/** 从渲染结果里取某个工具**那一行**（徽标 + 说明）。 */
function reasonRowOf(html, name) {
  const at = String(html).indexOf(`data-id="${name}"`);
  if (at < 0) return { badge: null, note: null, found: false };
  const chunk = html.slice(at, at + 900);
  return {
    badge: (chunk.match(/class="badge badge-solid">([^<]*)</) || [])[1] || null,
    note: (chunk.match(/class="row-note">([^<]*)</) || [])[1] || null,
    found: true,
  };
}

const compositionG = (htmlG.match(/class="group-composition">([^<]*)</) || [])[1] || '';
const compositionGNoTable = (htmlGNoTable.match(/class="group-composition">([^<]*)</) || [])[1] || '';
const selfRow = reasonRowOf(htmlG, REASON_SELF);
const self2Row = reasonRowOf(htmlG, REASON_SELF2);
const depRow = reasonRowOf(htmlG, REASON_DEP);
const hostRow = reasonRowOf(htmlG, REASON_HOST);

check(
  '⑩.1 组头写清构成（三个数量，按实际动态算）',
  compositionG.includes('共 4 个')
    && compositionG.includes('2 个本插件必需')
    && compositionG.includes('1 个其他功能依赖')
    && compositionG.includes('1 个 DSH 不让藏'),
  '共 4 个：2 个本插件必需 · 1 个其他功能依赖 · 1 个 DSH 不让藏',
  compositionG || '（组头没有这句）',
);
check(
  '⑩.2 组头那三个数量**相加等于总数**（不许少算也不许多算）',
  (() => {
    const nums = [...compositionG.matchAll(/(\d+) 个/g)].map((m) => Number(m[1]));
    const total = (compositionG.match(/共 (\d+) 个/) || [])[1];
    if (!total || nums.length < 4) return false;
    const parts = nums.slice(1, 4);
    return parts.reduce((a, b) => a + b, 0) === Number(total);
  })(),
  '2 + 1 + 1 = 4',
  compositionG || '（组头没有这句）',
);
check(
  '⑩.3 本插件元工具那两行标「本插件必需」',
  selfRow.badge === PAGE_COPY.unrestrictableReasonSelfBadge
    && self2Row.badge === PAGE_COPY.unrestrictableReasonSelfBadge,
  PAGE_COPY.unrestrictableReasonSelfBadge,
  `${selfRow.badge || '（没有）'} / ${self2Row.badge || '（没有）'}`,
);
check(
  '⑩.4 ask_user_question 那行标「其他功能依赖」',
  depRow.badge === PAGE_COPY.unrestrictableReasonDependencyBadge,
  PAGE_COPY.unrestrictableReasonDependencyBadge,
  depRow.badge || '（没有）',
);
check(
  '⑩.5 宿主不让收的那行标「DSH 不让藏」（不按前缀猜、不写死名字）',
  hostRow.badge === PAGE_COPY.unrestrictableReasonHostBadge,
  PAGE_COPY.unrestrictableReasonHostBadge,
  hostRow.badge || '（没有）',
);
check(
  '⑩.6 三类各自的说明各写一句人话（写在对应那一行底下）',
  selfRow.note === PAGE_COPY.unrestrictableReasonSelfHint
    && depRow.note === PAGE_COPY.unrestrictableReasonDependencyHint
    && hostRow.note === PAGE_COPY.unrestrictableReasonHostHint,
  '三句说明各归各行',
  `本插件必需：${selfRow.note || '（没有）'}｜其他功能依赖：${depRow.note || '（没有）'}｜DSH：${hostRow.note || '（没有）'}`,
);
check(
  '⑩.7 判定层说「0 个」时，组头仍**只有锁名单那 3 个**（构成照算）',
  compositionGNoTable.includes('共 3 个')
    && compositionGNoTable.includes('2 个本插件必需')
    && compositionGNoTable.includes('1 个其他功能依赖')
    && compositionGNoTable.includes('0 个 DSH 不让藏'),
  '共 3 个：2 个本插件必需 · 1 个其他功能依赖 · 0 个 DSH 不让藏',
  compositionGNoTable || '（组头没有这句）',
);
check(
  '⑩.7b ★ 判定层那份名单**没拿到** ⇒ 组头那一段显示「未知」（不许显示假的 0 个）',
  (() => {
    const text = (htmlGUnknown.match(/class="group-composition">([^<]*)</) || [])[1] || '';
    return text.includes('共 3 个')
      && text.includes('数量未知')
      && !text.includes('0 个 DSH 不让藏');
  })(),
  '共 3 个：2 个本插件必需 · 1 个其他功能依赖 · 数量未知',
  (htmlGUnknown.match(/class="group-composition">([^<]*)</) || [])[1] || '（组头没有这句）',
);
check(
  '⑩.8 「不可取消」**仍然是一组**（没被拆成三组）',
  (htmlG.match(/class="pkg-name group-prefix">不可取消</g) || []).length === 1,
  '组头只有 1 个「不可取消」',
  `${(htmlG.match(/class="pkg-name group-prefix">不可取消</g) || []).length} 个`,
);

// 还原：不给后面的人留残留。
setHostRestrictableNames(null);
setHostUnrestrictableNames(null);

/* ═══════════ ⑪ 显示顺序：按**「统计」那份**的调用次数排（2026-12-14 t6，用户拍板 F1） ═══════════ */

console.log('');
console.log('⑪ 显示顺序：包三段按调用次数、包内两段按调用次数；快照是**输入**（勾选/数据刷新都不重算）');

// 夹具：五个包，调用数故意拉开 —— pkg-a 的**全部**之和最大（2100），但**已勾选**之和很小（100）。
const ROWS_ORDER = {
  packages: [
    pkgRow('pkg-a', ['a1', 'a2', 'a3'], 2100),
    pkgRow('pkg-b', ['b1', 'b2'], 505),
    pkgRow('pkg-c', ['c1'], 57),
    pkgRow('pkg-e', ['e1', 'e0', 'e2'], 57),
    pkgRow('pkg-z', ['z0', 'z9'], 0),
  ],
  tools: [],
  anomalies: [],
  toolCalls: {
    a1: 100, a2: 1000, a3: 1000,
    b1: 500, b2: 5,
    c1: 57,
    e1: 50, e0: 0, e2: 7,
    z0: 0, z9: 0,
  },
};
// 勾选：pkg-b 全勾；pkg-a 只勾 a1（a2/a3 收起）；pkg-c / pkg-e / pkg-z 一个都没勾。
const SEL_ORDER = { hiddenTools: ['a2', 'a3', 'c1', 'e0', 'e1', 'e2', 'z0', 'z9'] };
// 全都不勾（用来验「重新打开后按新的勾选状态重算」）。
const SEL_ALL_OFF = { hiddenTools: ['a1', 'a2', 'a3', 'b1', 'b2', 'c1', 'e0', 'e1', 'e2', 'z0', 'z9'] };

const groupsOrder = buildGroups(ROWS_ORDER);
const order1 = computeDisplayOrder(groupsOrder, ROWS_ORDER.toolCalls, SEL_ORDER, { rows: ROWS_ORDER });

check(
  '⑪.1 包三段：有勾选的包在前（按已勾选之和降序），一个都没勾的在后（按全部之和降序）',
  JSON.stringify(order1.packages) === JSON.stringify(['pkg-b', 'pkg-a', 'pkg-c', 'pkg-e', 'pkg-z']),
  '["pkg-b","pkg-a","pkg-c","pkg-e","pkg-z"]',
  JSON.stringify(order1.packages),
);
check(
  '⑪.2 部分勾选的包按「**已勾选**工具之和」排，不是按全部之和（pkg-a 全部 2100，已勾选只有 100）',
  order1.packages.indexOf('pkg-b') < order1.packages.indexOf('pkg-a'),
  'pkg-b（已勾选 505）排在 pkg-a（已勾选 100）前面',
  `pkg-b 第 ${order1.packages.indexOf('pkg-b')} 名 / pkg-a 第 ${order1.packages.indexOf('pkg-a')} 名`,
);
check(
  '⑪.3 包内两段：已勾选的在上（次数降序），未勾选的在下（次数降序）；并列按名字，0 次沉底',
  JSON.stringify(order1.tools['pkg-a']) === JSON.stringify(['a1', 'a2', 'a3'])
    && JSON.stringify(order1.tools['pkg-b']) === JSON.stringify(['b1', 'b2'])
    && JSON.stringify(order1.tools['pkg-e']) === JSON.stringify(['e1', 'e2', 'e0'])
    && JSON.stringify(order1.tools['pkg-z']) === JSON.stringify(['z0', 'z9']),
  'pkg-a=[a1,a2,a3]（a1 已勾选排最前，a2/a3 各 1000 次也只能在下段）/ pkg-e=[e1,e2,e0]（0 次沉底）/ pkg-z=[z0,z9]',
  JSON.stringify(order1.tools),
);

/** 渲染结果里组头的顺序（组头那一句 span）。 */
const groupHeaderOrder = (html) => {
  const out = [];
  const re = /<span class="(?:pkg-name|pkg-category) group-prefix">([^<]*)<\/span>/g;
  let hit = null;
  const text = String(html || '');
  while ((hit = re.exec(text)) !== null) out.push(hit[1]);
  return out;
};

// ★★★ 2026-12-14（t1，用户拍板）：顺序快照 = **整页一份**，由**调用方给**（state.displayOrder）。
//   这一段验的是「**用**」那一半：给了就用、没给就不重排、换了数据也不重算。
//   「**算**」那一半（打开时的兜底 / 点「统计」「保存」后的重算 + 落盘）
//   在 scripts/verify-display-order.mjs 里（那边还有变异自测）。
const vmOrderA = buildViewModel({ rows: ROWS_ORDER, selection: SEL_ORDER, query: '', displayOrder: order1 });
const htmlOrderA = renderToHtml(vmOrderA);
const orderRenderedA = groupHeaderOrder(htmlOrderA);
check(
  '⑪.4 渲染出来的组顺序 = 传入的排序快照（pkg-b 在最前，pkg-z 沉底）',
  JSON.stringify(orderRenderedA) === JSON.stringify(['pkg-b', 'pkg-a', 'pkg-c', 'pkg-e', 'pkg-z']),
  '与快照逐项一致',
  JSON.stringify(orderRenderedA),
);

// ★ 关键：模拟一次勾选（把 a1 也收起）⇒ 顺序**一个都不许动**（这是用户最在意的「不要跳」）。
const vmOrderB = buildViewModel({ rows: ROWS_ORDER, selection: { hiddenTools: [...SEL_ORDER.hiddenTools, 'a1'] }, query: '', displayOrder: order1 });
const orderRenderedB = groupHeaderOrder(renderToHtml(vmOrderB));
check(
  '⑪.5 勾选变化后顺序**完全没动**（快照是**输入**，勾选不触发重算）',
  JSON.stringify(orderRenderedB) === JSON.stringify(orderRenderedA),
  '与勾选前完全一致',
  JSON.stringify(orderRenderedB),
);

// ★ 没有快照 ⇒ **不重排**（原样渲染）—— 这一页**不许**自己现算
//   （现算 = 打开就重算 = 用户明确不要的「会拖慢打开」）。
const vmOrderNoSnapshot = buildViewModel({ rows: ROWS_ORDER, selection: SEL_ORDER, query: '' });
const orderRenderedNoSnapshot = groupHeaderOrder(renderToHtml(vmOrderNoSnapshot));
check(
  '⑪.6 没有快照时**不重排**（原样渲染；页面不许在渲染时现算顺序）',
  JSON.stringify(orderRenderedNoSnapshot) === JSON.stringify(['pkg-a', 'pkg-b', 'pkg-c', 'pkg-e', 'pkg-z']),
  '["pkg-a","pkg-b","pkg-c","pkg-e","pkg-z"]（原始顺序，未重排）',
  JSON.stringify(orderRenderedNoSnapshot),
);

// ★★ F2（2026-12-09，验收人指出）：旧写法把「搜索后的组顺序」写死成一份具体数组 ——
//   搜索后各组按调用数重算**碰巧**也是那个顺序，于是「搜索时又排一遍」这个错误照样全绿。
//   现在改成**不依赖具体数据**的判据：搜索后的相对顺序必须是**未搜索顺序的子序列**。
//   夹具只负责让搜索**确实筛掉一些组、又留下 ≥2 组**（否则断言空转），顺序由判据说了算。
const ROWS_SEARCH = {
  packages: [
    pkgRow('pkg-a', ['a_high', 'a_hidden'], 1005),
    pkgRow('pkg-b', ['b_hidden_pick', 'b_other'], 501),
    pkgRow('pkg-c', ['c_side'], 1),
  ],
  tools: [],
  anomalies: [],
  toolCalls: { a_high: 1000, a_hidden: 5, b_hidden_pick: 500, b_other: 1, c_plain: 1 },
};
// 勾选：a_high / b_hidden_pick 已勾选，其余收起。
// ⇒ 未搜索时：pkg-a（已勾选 1000）→ pkg-b（已勾选 500）→ pkg-c（一个没勾，全部 1）。
const SEL_SEARCH = { hiddenTools: ['a_hidden', 'b_other', 'c_side'] };

/** 判「子序列」：subset 的每一项都按顺序出现在 full 里。 */
const isSubsequence = (subset, full) => {
  let at = 0;
  for (const item of subset) {
    while (at < full.length && full[at] !== item) at += 1;
    if (at >= full.length) return false;
    at += 1;
  }
  return true;
};

const groupsSearch = buildGroups(ROWS_SEARCH);
// ★ 快照 = **输入**（2026-12-14 t1）：这一段先算一份快照，两次渲染都用**同一份**。
const orderSearch = computeDisplayOrder(groupsSearch, ROWS_SEARCH.toolCalls, SEL_SEARCH, { rows: ROWS_SEARCH });
const orderNoSearch = groupHeaderOrder(renderToHtml(
  buildViewModel({ rows: ROWS_SEARCH, selection: SEL_SEARCH, query: '', displayOrder: orderSearch }),
));
// 搜 'n'：只命中 a_hidden / b_hidden_pick（pkg-a、pkg-b 各留 1 个工具；pkg-c 整组不出现）。
const orderSearched = groupHeaderOrder(renderToHtml(
  buildViewModel({ rows: ROWS_SEARCH, selection: SEL_SEARCH, query: 'n', displayOrder: orderSearch }),
));
check(
  '⑪.7 搜索只筛不重排：搜索后的组顺序必须是未搜索顺序的**子序列**（且确实筛到了 ≥2 组）',
  orderSearched.length >= 2
    && orderSearched.length < orderNoSearch.length
    && isSubsequence(orderSearched, orderNoSearch),
  `≥2 组、比未搜索少、且是 [${orderNoSearch.join(',')}] 的子序列`,
  `[${orderSearched.join(',')}]（未搜索 [${orderNoSearch.join(',')}]）`,
);
// ★★ 反向验证（证明这条判据不是空转）：故意按**筛过的组**再排一遍（=那个 bug 的做法），
//   顺序就不再是未搜索顺序的子序列 ⇒ ⑪.7 会红。M9 变异进一步证明：在实现里真这么改，
//   --mutate 跑出来就是 ⑪.7 变红（不是只在这段代码里自说自话）。
//   ★ 「搜索时又排一遍」在实现里的写法 = 拿**筛过的组**重算；而筛过的组只剩「看得见的」
//     那几个工具（allNames 也只剩它们）⇒ 部分勾选的包会被算成「一个都没勾」，段位就变了。
const narrowedVisible = filterGroups(groupsSearch, 'n').map((g) => ({ ...g, allNames: g.names }));
const wrongSearchedOrder = computeDisplayOrder(narrowedVisible, ROWS_SEARCH.toolCalls, SEL_SEARCH, { rows: ROWS_SEARCH });
check(
  '⑪.7b 反向验证：搜索时若又排一遍（按筛过的组重算），顺序就不再是子序列 —— 这条判据咬得住',
  wrongSearchedOrder.packages.length >= 2
    && !isSubsequence(wrongSearchedOrder.packages, orderNoSearch),
  `重算顺序 [${[...wrongSearchedOrder.packages].join(',')}] 不是子序列（⑪.7 会红）`,
  `[${[...wrongSearchedOrder.packages].join(',')}]（未搜索 [${orderNoSearch.join(',')}]）`,
);

// ★ 「不可取消」组：固定第一；组内的工具也按调用数降序（不是按名字）。
const rowsLockedCalls = {
  ...ROWS_ORDER,
  toolCalls: { ...ROWS_ORDER.toolCalls, lk1: 2, lk2: 9, lk3: 0 },
};
const groupsLocked = [
  ...groupsOrder,
  {
    kind: 'group', id: LOCKED_GROUP_ID, prefix: '', package: '', label: '不可取消',
    solo: false, unremovable: true,
    names: ['lk1', 'lk2', 'lk3'],
    allNames: ['lk1', 'lk2', 'lk3'],
    tools: [{ id: 'lk1', calls: 2 }, { id: 'lk2', calls: 9 }, { id: 'lk3', calls: 0 }],
    calls: 11, toolCount: 3, locked: false,
  },
];
const orderLocked = computeDisplayOrder(groupsLocked, rowsLockedCalls.toolCalls, SEL_ORDER, { rows: rowsLockedCalls });
check(
  '⑪.8 「不可取消」固定第一，组内也按调用数降序（lk2 9 次 > lk1 2 次 > lk3 0 次）',
  orderLocked.packages[0] === LOCKED_GROUP_ID
    && JSON.stringify(orderLocked.tools[LOCKED_GROUP_ID]) === JSON.stringify(['lk2', 'lk1', 'lk3']),
  `「不可取消」第一 + 组内 [lk2,lk1,lk3]`,
  `第一=${orderLocked.packages[0]} / 组内=${JSON.stringify(orderLocked.tools[LOCKED_GROUP_ID])}`,
);

// ★★★ 2026-12-14（t1，用户拍板）：「**数据后到顺序不变**」的判据（这一条是本轮的核心）。
//   以前快照挂在**数据对象**上 ⇒ 宿主换了一份 rows（数据刷新 / 数据后到）就重算一次
//   ⇒ 顺序在数据到达那一刻变一次（正是「数据后到 ⇒ 顺序停在全 0 次 = 按名字排」的根因）。
//   ⇒ 现在快照是**输入**：数据换了、快照没换 ⇒ 渲染顺序**一个字都不许动**。
const refreshedRows = {
  ...ROWS_ORDER,
  toolCalls: { ...ROWS_ORDER.toolCalls, a1: 99999, b1: 88888, c1: 77777 },
};
const orderAfterDataRefresh = groupHeaderOrder(renderToHtml(
  buildViewModel({ rows: refreshedRows, selection: SEL_ORDER, query: '', displayOrder: order1 }),
));
check(
  '⑪.9 **数据后到顺序不变**（换了数据也不许重算 —— 快照是输入，不是挂在数据对象上的）',
  JSON.stringify(orderAfterDataRefresh) === JSON.stringify(orderRenderedA),
  '与数据刷新前完全一致',
  JSON.stringify(orderAfterDataRefresh),
);

// ★ 反向验证（证明这条判据不是空转）：如果**按新数据重算**，顺序就会变
//   （pkg-a 的 a1 从 100 涨到 99999 ⇒ 已勾选之和 100 → 99999 ⇒ 排到第一）。
const orderIfRecomputed = computeDisplayOrder(buildGroups(refreshedRows), refreshedRows.toolCalls, SEL_ORDER, { rows: refreshedRows });
check(
  '⑪.9b 反向验证：若在数据刷新时重算，顺序**就会变**（pkg-a 变成第一）—— 这条判据咬得住',
  orderIfRecomputed.packages[0] === 'pkg-a' && JSON.stringify(orderIfRecomputed.packages) !== JSON.stringify(order1.packages),
  `重算后 [${[...orderIfRecomputed.packages].join(',')}] ≠ 快照 [${[...order1.packages].join(',')}]`,
  `重算=[${[...orderIfRecomputed.packages].join(',')}] / 快照=[${[...order1.packages].join(',')}]`,
);

// ★ computePageDisplayOrder = 「按当前数据算一份」（纯函数）。
//   ★ 它**只**在三个时机被调：打开时的兜底（不落盘）、点「统计」成功后、点「保存」成功后。
//   ★ 这一条钉住「它算出来的就是按次数倒序」—— 「统计/保存」那两条在
//   scripts/verify-display-order.mjs 里（那边还有变异自测 + 落盘读回）。
// ★ 2026-12-14（t6，用户拍板 F1）：排序的次数**只认「统计」那份** ⇒ 这里给一份统计结果。
const ORDER_STATS = { top: Object.entries(ROWS_ORDER.toolCalls).map(([name, calls]) => ({ name, calls })) };
const pageOrder = computePageDisplayOrder({ rows: ROWS_ORDER, selection: SEL_ORDER, statsResult: ORDER_STATS });
check(
  '⑪.10 computePageDisplayOrder 算出来的就是「按次数倒序」那份（pkg-b 505 在 pkg-a 100 前）',
  JSON.stringify(pageOrder.packages) === JSON.stringify(order1.packages)
    && JSON.stringify(pageOrder.tools['pkg-a']) === JSON.stringify(['a1', 'a2', 'a3']),
  '与 computeDisplayOrder 同一份口径',
  `${JSON.stringify(pageOrder.packages)} / pkg-a=${JSON.stringify(pageOrder.tools['pkg-a'])}`,
);

/* ── ⑳ 前缀归并兜底（2026-12-14，t16；用户报的「分组错乱」第 3 条）────────────
 * 症状：`web_search` / `web_fetch` 这种**明显是一族**的工具，认不出包时
 *   和真正孤立的工具（`skill`）一起堆在「独立工具」组里 —— 看不出是一族。
 * 口径（三条，彼此独立，改坏任何一条这里就红）：
 *   ① 同前缀 **≥2 个**才成组（1 个不成组：组名没有信息量，只会把列表打散）；
 *   ② 组名 = **前缀原文**（`canvas_`），`package` 留空 ⇒ **绝不冒充包名**；
 *   ③ 锁死的工具**不参与**前缀归并（它们走「不可取消」那一组），
 *      被滤下来的名字一个都不能丢（回到「独立工具」）。
 * ★ 变红自测：把 splitSoloByPrefix 的 PREFIX_GROUP_MIN 改回 1，或者
 *   把 buildGroups 里那段 byPrefix 的 push 删掉 ⇒ 本段必红。
 */
setRuntimeOwnership({ tools: {}, hostPackageTools: {} });
const T16_ROWS_PREFIX = {
  packages: [],
  // ★ 全部**没有归属**（这就是「兜底」的场景），交给前缀归并去细分。
  tools: ['canvas_alpha', 'canvas_beta', 'lonely_tool', 'skill', 'web_fetch', 'web_search']
    .map((id) => ({ kind: 'tool', id, title: id, sub: '', tools: [id], calls: 0, locked: false })),
  anomalies: [],
  toolCalls: {},
};
const t16GroupsPrefix = buildGroups(T16_ROWS_PREFIX);
const t16Pg = byPrefixGroups(t16GroupsPrefix);
check(
  '⑳.1 同前缀 ≥2 个 ⇒ 单独成组（canvas_ / web_ 各一组）',
  JSON.stringify(t16Pg.map((g) => g.prefix)) === JSON.stringify(['canvas_', 'web_'])
    && JSON.stringify(t16Pg.map((g) => g.names))
      === JSON.stringify([['canvas_alpha', 'canvas_beta'], ['web_fetch', 'web_search']]),
  '[canvas_(2), web_(2)]',
  JSON.stringify(t16Pg.map((g) => [g.prefix, g.names])),
);
check(
  '⑳.2 前缀组的**组名就是前缀原文**，且 package 留空 —— 绝不冒充包名',
  t16Pg.every((g) => g.label === g.prefix && g.package === '' && g.solo !== true)
    && t16Pg.every((g) => g.id.startsWith('__prefix__:')),
  'label===prefix 且 package===""',
  JSON.stringify(t16Pg.map((g) => ({ id: g.id, label: g.label, package: g.package }))),
);
check(
  '⑳.3 前缀组里的工具**不再**落在「独立工具」组（一个工具只能在一处）',
  t16Pg.every((g) => g.names.every((n) => !(soloGroup(t16GroupsPrefix)?.names || []).includes(n))),
  '前缀组的成员不在独立工具组里',
  JSON.stringify(soloGroup(t16GroupsPrefix)?.names || []),
);
check(
  '⑳.4 无前缀的单名（skill）与「不足 2 个」的族（lonely_）仍落「独立工具」',
  JSON.stringify(soloGroup(t16GroupsPrefix)?.names) === JSON.stringify(['lonely_tool', 'skill']),
  '["lonely_tool","skill"]',
  JSON.stringify(soloGroup(t16GroupsPrefix)?.names),
);
check(
  '⑳.5 工具一个都不许丢（组内合计 === 输入个数）',
  t16GroupsPrefix.reduce((n, g) => n + (g.names || []).length, 0) === T16_ROWS_PREFIX.tools.length,
  String(T16_ROWS_PREFIX.tools.length),
  String(t16GroupsPrefix.reduce((n, g) => n + (g.names || []).length, 0)),
);
// ★ 锁死的工具不参与前缀归并：本插件自己的 tool_visibility_* 不能造出 `tool_` 组。
const T16_LOCKED_PAIR = (SELF_META_TOOLS || []).slice(0, 2);
check(
  '⑳.6 夹具立住：本插件自己的元工具 ≥2 个（不然下一条是空转）',
  T16_LOCKED_PAIR.length === 2,
  '2',
  String(T16_LOCKED_PAIR.length),
);
const t16GroupsLocked = buildGroups({
  packages: [],
  tools: T16_LOCKED_PAIR.map((id) => ({ kind: 'tool', id, title: id, sub: '', tools: [id], calls: 0, locked: false })),
  anomalies: [],
  toolCalls: {},
});
check(
  '⑳.7 锁死的工具**不**按前缀自成一组（不许造出 `tool_` 这种组名），也一个都不丢',
  byPrefixGroups(t16GroupsLocked).length === 0
    && JSON.stringify((soloGroup(t16GroupsLocked)?.names || []).slice().sort())
      === JSON.stringify([...T16_LOCKED_PAIR].sort()),
  '没有前缀组 + 两个都在独立工具组里',
  JSON.stringify({ byPrefix: byPrefixGroups(t16GroupsLocked).map((g) => g.prefix), solo: soloGroup(t16GroupsLocked)?.names }),
);

// ★★★ ⑳.8（2026-12-14，t26；复核 t23-F1 的 medium）：**前缀组不进 `packages`**。
//   这是 t16 那条规则（lib/settings-page.js 里 `if (group.byPrefix) continue;`）的守卫。
//   复核实测（t23-F1）：删掉那一行，本脚本**118 条照样全绿** —— 也就是说那条规则
//   当时只写在代码里、没有任何东西拦着它被改回去。按 AGENTS.md §13（每条新机制必须带
//   「故意改坏 ⇒ 必红」的用例），这里补上。
//   ★ 洞是什么：`materializeSelection` 返回的 `packages` 是「**整组常驻的包名**」，
//     而前缀组的组名是**前缀原文**（`web_`）不是包名 ⇒ 一旦漏进 `packages`，
//     就等于凭空编了一个叫 `web_` 的包（目前无用户可见损害 —— 写回配置只写 hiddenTools，
//     但口径已经错了，下游谁把 packages 当包名用就会踩到）。
//   ★ 判据（不依赖任何手写清单）：`packages` 里**既不许有前缀名**，**也不许有 `__prefix__:` 开头项**。
//   ★ 变异 M11 把那一行换成注释 ⇒ 本断言当场变红（已接进上面的变异框架，不是手工跑一次）。
{
  const t16PrefixSelection = materializeSelection({ groups: t16GroupsPrefix }, { hiddenTools: [] });
  const t16PrefixPkgList = Array.isArray(t16PrefixSelection?.packages) ? t16PrefixSelection.packages : [];
  const t16PrefixNames = t16Pg.map((g) => g.prefix);
  const t16Leaked = t16PrefixPkgList.filter((pkg) => t16PrefixNames.includes(pkg)
    || String(pkg).startsWith('__prefix__:'));
  check(
    '⑳.8 前缀组**不进 materializeSelection 的 packages**（那份是包名清单，把 `web_` 塞进去就是编了一个不存在的包）',
    t16Leaked.length === 0 && t16PrefixPkgList.length === 0,
    '[](空数组)',
    JSON.stringify(t16PrefixPkgList),
  );
}

/* ═══════════ ㉑ 组头调用合计：只保留「已勾合计」（2026-12-27 t2，用户拍板） ═══════════ */

console.log('');
console.log('㉑ 组头调用合计：去掉重复的整组总调用次数，只保留「已勾合计」；工具行/排序/统计口径不变');

{
  const toolsOf = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}${String(i + 1).padStart(2, '0')}`);
  // 四类勾选形态（+ 一个全未勾对照组，用来钉「全未勾组之间仍按整组之和排」这条既有规则）：
  //   · fa-pkg-all      —— 全勾：14 个工具，整组之和 = 已勾合计 = 2,169
  //   · fa-pkg-partzero —— 部分勾且未勾工具 0 调用：14 个工具，已勾 6 个合计 110
  //   · fa-pkg-mixed    —— 部分勾且未勾工具也有调用：6 个工具，已勾 2 个合计 100；未勾 4 个合计 900；全组 1,000
  //   · fa-pkg-none     —— 全未勾：4 个工具，整组 700；已勾合计 0
  //   · fa-pkg-aaa-none —— 全未勾对照组：2 个工具，整组 10；已勾合计 0（包名排序在 none 前，按次数则应排在 none 后）
  const ALL_TOOLS = toolsOf('t2all_', 14);
  const PZ_TOOLS = toolsOf('t2pz_', 14);
  const MX_TOOLS = toolsOf('t2mx_', 6);
  const NN_TOOLS = toolsOf('t2nn_', 4);
  const AAA_TOOLS = toolsOf('t2aaa_', 2);

  // 统计结果（生效的那份）：只放正数（与 effectiveToolCalls 的口径一致）。
  const STAT_CALLS = {
    t2all_01: 2000, t2all_02: 100, t2all_03: 30, t2all_04: 20, t2all_05: 10,
    t2all_06: 5, t2all_07: 2, t2all_08: 2,
    t2pz_01: 40, t2pz_02: 25, t2pz_03: 15, t2pz_04: 12, t2pz_05: 10, t2pz_06: 8,
    t2mx_01: 70, t2mx_02: 30, t2mx_04: 510, t2mx_05: 300, t2mx_03: 90,
    t2nn_01: 400, t2nn_02: 200, t2nn_03: 100,
    t2aaa_01: 5, t2aaa_02: 5,
  };
  // 采集快照（rows.toolCalls）：**故意与统计那份不同且非零** ——
  //   无统计结果时组头若拿它冒充「已勾合计」，㉑.8 当场变红；有统计结果时若读错成它，㉑.1～㉑.5 也会红。
  const COLLECTED_CALLS = {};
  for (const name of ALL_TOOLS) COLLECTED_CALLS[name] = 7;
  for (const name of PZ_TOOLS) COLLECTED_CALLS[name] = 1;
  for (const name of MX_TOOLS) COLLECTED_CALLS[name] = 2;
  for (const name of NN_TOOLS) COLLECTED_CALLS[name] = 1;
  for (const name of AAA_TOOLS) COLLECTED_CALLS[name] = 1;
  const sumFor = (calls, names) => names.reduce((sum, name) => sum + (Number(calls[name]) || 0), 0);

  const T2_ROWS = {
    // 行顺序故意不是字母序 ⇒ 「无统计结果按名称排」是真按名称排出来的，不是碰巧原样。
    packages: [
      pkgRow('fa-pkg-partzero', PZ_TOOLS, sumFor(COLLECTED_CALLS, PZ_TOOLS)),
      pkgRow('fa-pkg-none', NN_TOOLS, sumFor(COLLECTED_CALLS, NN_TOOLS)),
      pkgRow('fa-pkg-all', ALL_TOOLS, sumFor(COLLECTED_CALLS, ALL_TOOLS)),
      pkgRow('fa-pkg-mixed', MX_TOOLS, sumFor(COLLECTED_CALLS, MX_TOOLS)),
      pkgRow('fa-pkg-aaa-none', AAA_TOOLS, sumFor(COLLECTED_CALLS, AAA_TOOLS)),
    ],
    tools: [],
    anomalies: [],
    toolCalls: COLLECTED_CALLS,
  };
  // 已勾 = 不在收起名单里：all 全勾；pz 只勾前 6 个；mx 只勾前 2 个；none / aaa-none 全未勾。
  const T2_SELECTION = {
    hiddenTools: [
      ...PZ_TOOLS.slice(6),
      ...MX_TOOLS.slice(2),
      ...NN_TOOLS,
      ...AAA_TOOLS,
    ],
  };
  const T2_STATS = {
    generatedAt: '2026-12-27T12:00:00.000Z',
    statsGeneratedAt: '2026-12-27T12:00:00.000Z',
    windowDays: 5,
    calls: sumFor(STAT_CALLS, Object.keys(STAT_CALLS)),
    tools: ALL_TOOLS.length + PZ_TOOLS.length + MX_TOOLS.length + NN_TOOLS.length + AAA_TOOLS.length,
    sessions: 1,
    top: Object.entries(STAT_CALLS).map(([name, calls]) => ({ name, calls })),
  };
  const T2_STATE = { rows: T2_ROWS, selection: T2_SELECTION, unrestrictableNames: [] };
  const groupIds = ['fa-pkg-all', 'fa-pkg-partzero', 'fa-pkg-mixed', 'fa-pkg-none', 'fa-pkg-aaa-none'];
  const callsPhraseCount = (text) => (String(text).match(/次调用/g) || []).length;

  check(
    '㉑.0 夹具自检：统计那份与采集那份故意不同（全勾组 2,169 vs 采集 98；混合组已勾 100 / 未勾 900 / 全组 1,000）',
    T2_STATS.calls === 3989 && T2_STATS.tools === 40
      && sumFor(STAT_CALLS, ALL_TOOLS) === 2169 && sumFor(COLLECTED_CALLS, ALL_TOOLS) === 98
      && sumFor(STAT_CALLS, MX_TOOLS) === 1000 && sumFor(STAT_CALLS, MX_TOOLS.slice(0, 2)) === 100
      && sumFor(STAT_CALLS, NN_TOOLS) === 700 && sumFor(STAT_CALLS, AAA_TOOLS) === 10,
    '统计 3,989 次 / 40 个工具；全勾组统计 2,169、采集 98；混合组已勾 100、未勾 900、全组 1,000；全未勾组 700 / 10',
    `统计 ${T2_STATS.calls} 次 / ${T2_STATS.tools} 个工具；全勾组统计 ${sumFor(STAT_CALLS, ALL_TOOLS)}、采集 ${sumFor(COLLECTED_CALLS, ALL_TOOLS)}；混合组已勾 ${sumFor(STAT_CALLS, MX_TOOLS.slice(0, 2))} / 全组 ${sumFor(STAT_CALLS, MX_TOOLS)}；全未勾组 ${sumFor(STAT_CALLS, NN_TOOLS)} / ${sumFor(STAT_CALLS, AAA_TOOLS)}`,
  );

  const t2OrderWithStats = computePageDisplayOrder({ ...T2_STATE, statsResult: T2_STATS });
  const t2OrderNoStats = computePageDisplayOrder({ ...T2_STATE });
  const t2HtmlWithStats = renderToHtml(buildViewModel({ ...T2_STATE, statsResult: T2_STATS, displayOrder: t2OrderWithStats }));
  const t2HtmlNoStats = renderToHtml(buildViewModel({ ...T2_STATE, displayOrder: t2OrderNoStats }));
  const T2_STATS_EMPTY_TOP = { ...T2_STATS, calls: 0, tools: 0, sessions: 0, top: [] };
  const t2HtmlEmptyTop = renderToHtml(buildViewModel({
    ...T2_STATE, statsResult: T2_STATS_EMPTY_TOP, displayOrder: t2OrderNoStats,
  }));

  const metaWithStats = {};
  for (const id of groupIds) metaWithStats[id] = groupMetaAfterInput(t2HtmlWithStats, id);

  check(
    '㉑.1 全勾样例（14 个工具、全组=已勾合计 2,169）：组头只出现一次「2,169 次调用」',
    metaWithStats['fa-pkg-all'] === '14 个工具·已勾 14·已勾合计 2,169 次调用'
      && callsPhraseCount(metaWithStats['fa-pkg-all']) === 1
      && metaWithStats['fa-pkg-all'].split('2,169 次调用').length - 1 === 1,
    '14 个工具·已勾 14·已勾合计 2,169 次调用（「次调用」与「2,169 次调用」各只出现 1 次）',
    metaWithStats['fa-pkg-all'] || '（没读到组头第二行）',
  );
  check(
    '㉑.2 部分勾选且未勾工具 0 调用（14 个工具、已勾 6、110）：组头只出现一次「110 次调用」',
    metaWithStats['fa-pkg-partzero'] === '14 个工具·已勾 6·已勾合计 110 次调用'
      && callsPhraseCount(metaWithStats['fa-pkg-partzero']) === 1
      && metaWithStats['fa-pkg-partzero'].split('110 次调用').length - 1 === 1,
    '14 个工具·已勾 6·已勾合计 110 次调用（「次调用」与「110 次调用」各只出现 1 次）',
    metaWithStats['fa-pkg-partzero'] || '（没读到组头第二行）',
  );
  check(
    '㉑.3 未勾工具也有调用时：组头只显示已勾合计 100，不显示未勾工具的调用数或含它们的全组总数（1,000）',
    metaWithStats['fa-pkg-mixed'] === '6 个工具·已勾 2·已勾合计 100 次调用'
      && callsPhraseCount(metaWithStats['fa-pkg-mixed']) === 1
      && !metaWithStats['fa-pkg-mixed'].includes('1,000')
      && !metaWithStats['fa-pkg-mixed'].includes('900')
      && !metaWithStats['fa-pkg-mixed'].includes('510')
      && !metaWithStats['fa-pkg-mixed'].includes('300')
      && !metaWithStats['fa-pkg-mixed'].includes('90'),
    '6 个工具·已勾 2·已勾合计 100 次调用（不含 1,000 / 900 / 510 / 300 / 90）',
    metaWithStats['fa-pkg-mixed'] || '（没读到组头第二行）',
  );
  check(
    '㉑.4 全未勾组只显示「已勾合计 0 次调用」，不显示全组总调用（700 / 10）',
    metaWithStats['fa-pkg-none'] === '4 个工具·已勾 0·已勾合计 0 次调用'
      && metaWithStats['fa-pkg-aaa-none'] === '2 个工具·已勾 0·已勾合计 0 次调用'
      && callsPhraseCount(metaWithStats['fa-pkg-none']) === 1
      && callsPhraseCount(metaWithStats['fa-pkg-aaa-none']) === 1
      && !metaWithStats['fa-pkg-none'].includes('700')
      && !metaWithStats['fa-pkg-none'].includes('400')
      && !metaWithStats['fa-pkg-none'].includes('200')
      && !metaWithStats['fa-pkg-none'].includes('100')
      && !metaWithStats['fa-pkg-aaa-none'].includes('10 次调用')
      && !metaWithStats['fa-pkg-aaa-none'].includes('5 次调用'),
    '4 个工具·已勾 0·已勾合计 0 次调用 / 2 个工具·已勾 0·已勾合计 0 次调用',
    `${metaWithStats['fa-pkg-none'] || '（缺）'} / ${metaWithStats['fa-pkg-aaa-none'] || '（缺）'}`,
  );
  {
    const expectedMetas = [
      '14 个工具·已勾 14·已勾合计 2,169 次调用',
      '14 个工具·已勾 6·已勾合计 110 次调用',
      '6 个工具·已勾 2·已勾合计 100 次调用',
      '4 个工具·已勾 0·已勾合计 0 次调用',
      '2 个工具·已勾 0·已勾合计 0 次调用',
    ];
    const actualMetas = groupIds.map((id) => metaWithStats[id]);
    check(
      '㉑.5 有统计结果时五组组头都只有一个调用合计（工具数 · 已勾 n · 已勾合计 K 次调用）',
      JSON.stringify(actualMetas) === JSON.stringify(expectedMetas)
        && actualMetas.every((meta) => callsPhraseCount(meta) === 1),
      JSON.stringify(expectedMetas),
      JSON.stringify(actualMetas),
    );
  }
  {
    const rowChecks = [
      ['t2all_01', '2,000 次'],
      ['t2mx_01', '70 次'],
      ['t2mx_04', '510 次'],
      ['t2mx_03', '90 次'],
      ['t2nn_01', '400 次'],
      ['t2pz_07', '0 次'],
    ];
    const actualRows = rowChecks.map(([name]) => toolRowCallsAfterInput(t2HtmlWithStats, name));
    check(
      '㉑.6 工具行仍显示各自的调用次数（已勾 / 未勾 / 全未勾组里的工具都照旧显示并计入）',
      rowChecks.every(([, expected], i) => actualRows[i] === expected),
      JSON.stringify(rowChecks.map(([, expected]) => expected)),
      JSON.stringify(actualRows),
    );
  }
  {
    const expectedOrder = ['fa-pkg-all', 'fa-pkg-partzero', 'fa-pkg-mixed', 'fa-pkg-none', 'fa-pkg-aaa-none'];
    const renderedOrder = groupHeaderOrder(t2HtmlWithStats);
    const mixedTools = t2OrderWithStats.tools['fa-pkg-mixed'] || [];
    check(
      '㉑.7 有统计结果时排序规则不变：有勾选的组按已勾合计降序在前，全未勾组随后按整组之和降序；组内已勾在上按次数降序',
      JSON.stringify(t2OrderWithStats.packages) === JSON.stringify(expectedOrder)
        && JSON.stringify(renderedOrder) === JSON.stringify(expectedOrder)
        && JSON.stringify(mixedTools) === JSON.stringify(['t2mx_01', 't2mx_02', 't2mx_04', 't2mx_05', 't2mx_03', 't2mx_06']),
      `packages=${JSON.stringify(expectedOrder)} / mixed tools=[t2mx_01,t2mx_02,t2mx_04,t2mx_05,t2mx_03,t2mx_06]`,
      `packages=${JSON.stringify(t2OrderWithStats.packages)} / rendered=${JSON.stringify(renderedOrder)} / mixed tools=${JSON.stringify(mixedTools)}`,
    );
  }
  {
    const expectedNoStats = [
      '14 个工具·已勾 14',
      '14 个工具·已勾 6',
      '6 个工具·已勾 2',
      '4 个工具·已勾 0',
      '2 个工具·已勾 0',
    ];
    const actualNoStats = groupIds.map((id) => groupMetaAfterInput(t2HtmlNoStats, id));
    check(
      '㉑.8 无统计结果 ⇒ 组头不显示「已勾合计」、不拿采集数据冒充（只有工具数与已勾 n）',
      JSON.stringify(actualNoStats) === JSON.stringify(expectedNoStats)
        && actualNoStats.every((meta) => !meta.includes('已勾合计') && !meta.includes('次调用')),
      JSON.stringify(expectedNoStats),
      JSON.stringify(actualNoStats),
    );
    check(
      '㉑.8b 无统计结果时工具行仍按旧口径显示采集快照里的各自次数（组头不显示已勾合计 ≠ 改工具行）',
      toolRowCallsAfterInput(t2HtmlNoStats, 't2all_01') === '7 次'
        && toolRowCallsAfterInput(t2HtmlNoStats, 't2mx_04') === '2 次',
      't2all_01=7 次 / t2mx_04=2 次',
      `t2all_01=${toolRowCallsAfterInput(t2HtmlNoStats, 't2all_01') || '（缺）'} / t2mx_04=${toolRowCallsAfterInput(t2HtmlNoStats, 't2mx_04') || '（缺）'}`,
    );
    const emptyTopMetas = groupIds.map((id) => groupMetaAfterInput(t2HtmlEmptyTop, id));
    check(
      '㉑.10 统计结果为空榜（top 为空）⇒ 同样算无统计结果：组头不显示「已勾合计」（不是显示 0 次调用）',
      JSON.stringify(emptyTopMetas) === JSON.stringify(expectedNoStats)
        && emptyTopMetas.every((meta) => !meta.includes('已勾合计') && !meta.includes('次调用')),
      JSON.stringify(expectedNoStats),
      JSON.stringify(emptyTopMetas),
    );
  }
  {
    const expectedNoStatsOrder = ['fa-pkg-aaa-none', 'fa-pkg-all', 'fa-pkg-mixed', 'fa-pkg-none', 'fa-pkg-partzero'];
    const renderedNoStatsOrder = groupHeaderOrder(t2HtmlNoStats);
    check(
      '㉑.9 无统计结果 ⇒ 排序按名称（组按包名、组内按工具名；不用采集数据那份次数）',
      JSON.stringify(t2OrderNoStats.packages) === JSON.stringify(expectedNoStatsOrder)
        && JSON.stringify(renderedNoStatsOrder) === JSON.stringify(expectedNoStatsOrder)
        && JSON.stringify(t2OrderNoStats.tools['fa-pkg-mixed']) === JSON.stringify(['t2mx_01', 't2mx_02', 't2mx_03', 't2mx_04', 't2mx_05', 't2mx_06']),
      `packages=${JSON.stringify(expectedNoStatsOrder)} / mixed tools=[t2mx_01,t2mx_02,t2mx_03,t2mx_04,t2mx_05,t2mx_06]`,
      `packages=${JSON.stringify(t2OrderNoStats.packages)} / rendered=${JSON.stringify(renderedNoStatsOrder)} / mixed tools=${JSON.stringify(t2OrderNoStats.tools['fa-pkg-mixed'])}`,
    );
  }
}

finish('verify-settings-groups');
