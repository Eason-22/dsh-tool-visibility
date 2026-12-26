#!/usr/bin/env node
/**
 * scripts/verify-ui-consistency.mjs —— **显示层**守卫自检（task-41）。
 *
 * 这条自检证明什么：
 *   **写本条时**（2026-12-05，task-41）：当时的自检**全在数据层**（算得对不对），
 *   **没有一条在显示层**（画出来没有）⇒
 *   「数据层算对了、显示层没画出来」这一类回归自检全绿。今天出了 4 个同类的：
 *     ① 统计页只显示 7 行（容器高度写死 260 像素）
 *     ② 统计条读老数据结构、列表读新分组数据 ⇒ 全选了却显示「隐藏 213 个」
 *     ③ 独立工具组算出来了但没渲染
 *     ④ 勾单个工具勾不上
 *   这条自检专治这一类。**它是修机制，不是修某一个 bug。**
 *
 * ★★ 两种数据的性质（产品负责人亲自纠正过，**不许搞错**）：
 *   | 元素 | 数据性质 | 会不会变 |
 *   |---|---|---|
 *   | 统计表（调用次数排名） | 点「统计」那一刻的**快照** | **不变** —— 不点就不更新 |
 *   | 勾选列表（有哪些工具可勾） | **实时**（宿主实时工具表） | **会变** —— 关掉/装上插件立刻变 |
 *   | 统计条（覆盖% / 工具数 / 隐藏数） | **混合** —— 调用次数来自快照、勾选状态来自实时 | 随两者变 |
 *   ⇒ 所以本自检**绝不**断言「统计表必须等于实时数据」（统计表就该是快照），
 *     也**绝不**断言「勾选列表必须等于快照」（列表就该是实时的）。
 *
 * 六组断言（详见下面 ①②③④⑤⑥ 六段）：
 *   ① 统计条与列表口径一致：全选时隐藏=0、覆盖=100%；全不勾时常驻=0、覆盖=0；
 *     「已选 N 项」必须等于列表里实际勾上的项数；常驻+隐藏必须等于实时列表的工具总数。
 *   ② 算出来的必须画出来：每个分组（含独立工具组）的组头都要在渲染结果里找得到；
 *     每一行工具都要带调用次数。
 *   ③ 两种数据不许混：统计表必须来自统计快照；勾选列表必须来自实时工具表；
 *     快照里有、实时列表里已没有的工具（插件被关掉）不计入「隐藏」。
 *   ④ 口径必须写给人看：渲染结果里必须能找到「哪次统计 / 什么时间窗 / 快照时间」
 *     「已排除多少个已下线工具」「关掉插件后工具会从列表消失」；
 *     统计页**只有一条**口径备注（2026-12-08 task-39）：逐字钉死「不含当天 / 从昨天往前数」，
 *     t1 删掉的那几条旧备注**不许**再出现在页面上。
 *   ⑤ 点一下必须真的取消（2026-12-05 task-44 加的）：「全部勾选」状态下取消一个工具，
 *     框必须真的变成未勾选、它必须真的不再常驻 —— 通配态不许把它加回来；
 *     取消有前缀组里的一个时，同组其余工具仍常驻（不许整组被取消）。
 *   ⑥ 老配置（residentPackages 装的是**包名**）下取消一个工具，宿主侧也必须真的不常驻
 *     （2026-12-05 task-46 加的）：写回的配置里那个老包名必须被摘掉，
 *     同包其余工具逐个点名保留 —— 不许只改页面不改宿主。
 *
 * ★ 被测的是**页面实际走的那条口径**（不是已经没人用的老口径）：
 *   页面 buildViewModel 调的是 summarize(rows, sel, { source: 'groups' }) ⇒ 走 summarizeGroups（新口径）。
 *   老的 summarize（不传 source）只留给老自检用（那份自检不在本单写区里）—— 本自检**不测它**。
 *
 * ★ 变异检验：node scripts/verify-ui-consistency.mjs --mutate
 *   把 lib/ 复制一份到系统临时目录 → 在**副本**里注释掉被测的那一行 → 跑副本里的自检
 *   ⇒ 必须当场变红（退出码非 0 且报出预期的那条断言）。
 *   ★ 注释文本里**绝对不能出现被检查的标识符**（本仓踩过两次的坑）：
 *     一律用「/* 变异：这一行已删 *\/」这种不含任何标识符的写法。
 *
 * 安全约束：只读脚本 —— 不写仓库里的任何文件（只在系统临时目录里做副本）、不装包、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过（或脚本自己崩了，崩的原因会打印出来）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  PAGE_COPY,
  PAGE_COPY_EN,
  DISPLAY_ORDER_ROUTE_PATH,
  STATS_ROUTE_PATH,
  buildGroups,
  buildRows,
  buildViewModel,
  computeStats,
  copyForLanguage,
  currentToolTable,
  localTodayKey,
  materializeSelection,
  pageCopy,
  registerSettingsSection,
  renderToHtml,
  resolveLanguageTag,
  selectionFromConfig,
  selectionToConfig,
  shiftLocalDateKey,
  toggleSelection,
  toolIsResident,
} from '../lib/settings-page.js';
import { isResident, setRuntimeOwnership } from '../lib/packages.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-ui-consistency.mjs' });


const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_NAME = path.basename(SCRIPT_PATH);

/* ═══════════════ 变异自测（--mutate）：证明上面那些断言不是摆设 ═══════════════ */

/**
 * 变异表：每一行 = 「把实现里的哪一行注释掉」+「自检应该因为哪条断言而变红」。
 *
 * ★ 注释文本**绝对不能出现被检查的标识符**（本仓踩过两次的坑）：
 *   注释里写着某个关键词，自检里那句「渲染结果里必须能找到它」的断言就会误判成「还在」⇒ 假绿。
 *   所以这里一律用「/* 变异：这一行已删 *\/」这种不含任何标识符的写法。
 *
 * ★★ expect 必须是**失败行独有的整句**（2026-12-05 task-48 修的就是这个病）：
 *   失败行原文 = `标签 —— 期望 E，实际 A`；`[过]` 那行**只有标签**。
 *   ⇒ 只写标签的话，expect 恒出现在输出里 ⇒ out.includes(expect) 恒真 ⇒ 那处变异白测。
 *   所以下面每条 expect 都写成 `标签 —— 期望 E，实际`（含「—— 期望」这一截 ⇒ 只有失败行有）。
 *   同一条 expect 里还写清**它钉的是哪一条断言** —— 变异与断言不对应 = 白测（task-45 踩过）。
 *
 * ★ 只挑**注释掉之后代码仍然合法**的那一行（数组元素 / 对象字段 / if 语句 / 独立语句）：
 *   注释掉一个 const 声明会让后面引用它的地方直接 ReferenceError —— 那是崩，不是「变红」，
 *   证明不了断言本身有没有效。
 */
const MUTATIONS = [
  {
    name: 'M1 统计条算「隐藏工具数」的那一行（summarizeGroups）',
    needle: '    hiddenTools: totalTools - residentTools,',
    comment: '    /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**（`标签 —— 期望 E，实际 A`；只写标签 ⇒ 恒真 ⇒ 假绿）。
    //   needle 改的是「隐藏数」那一行 ⇒ 这条钉的是 ①.1（全选时隐藏的工具数必须归零）。
    expect: '①.1 全选时隐藏的工具数必须归零（用户亲眼见过「全选了却显示隐藏 N 个」） —— 期望 0，实际',
  },
  {
    name: 'M2 统计条算「常驻调用次数」的那一行（summarizeGroups）',
    needle: '      residentCalls += calls;',
    comment: '      /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**（`标签 —— 期望 E，实际 A`；只写标签 ⇒ 恒真 ⇒ 假绿）。
    //   needle 改的是「常驻调用次数」那一行 ⇒ 这条钉的是 ①.2（全选时覆盖率必须是 100.0%）。
    expect: '①.2 全选时覆盖率必须是 100.0% —— 期望 100.0%，实际',
  },
  {
    name: 'M3 「已选 N 个工具」的计数入口（summarizeGroups 的 residentTools 那一行）',
    // ★★ 2026-12-13（t47，用户拍板）：**工具为本体** ——
    //   「已选 N 个工具」数的是**工具**（整组勾上 ⇒ 该组每个工具各算 1），
    //   老口径那套「整组勾上算 1 项」（包数）连字段带算法一起删了。
    // ★ needle **绑两行**（标记行 + 计数那一行），不是绑某一行字面 ——
    //   将来重构把这块挪走或改名 ⇒ needle 找不到 ⇒ 脚本当场报「没找到要注释掉的那一行」
    //   （响亮地红），**不会**退化成一条「改了没影响」的假变异；
    //   脚本还会查 needle 在文件里**只出现一次**（多处命中 ⇒ 变异打错地方 ⇒ 直接判失败）。
    needle: '    // ★★ t47「工具为本体」：这一行是「已选 N 个工具」的计数入口 —— 整组勾上按**组内工具数**算（不是 1）。\n'
      + '    residentTools += groupResident;',
    // ★ 变异 = **改回包数**（整组勾上算 1 项）。
    //   同时把「总数」也设成同一个数 ⇒「隐藏数 / 覆盖率」不受影响 ——
    //   否则 ①.1（隐藏数归零）会先红，测到的就不是「已选数是工具数」这一条了。
    comment: '    /* 变异：改回「包数」口径（整组勾上算 1 项）。总数也设成同一个数 ⇒ 隐藏数不受影响。 */\n'
      + '    residentTools += (groupResident === names.length ? 1 : groupResident);\n'
      + '    totalTools = residentTools;',
    // ★ expect 用**失败行独有的整句**（`标签 —— 期望 E，实际 A`；只写标签 ⇒ 恒真 ⇒ 假绿）。
    //   这条钉的是 ①.5（页头药丸上的「已选 N 个工具」= 列表里实际勾上的工具数）。
    expect: '①.5 页头的「已选 N 个工具」必须等于列表里实际勾上的**工具数**',
  },
  {
    name: 'M4 判定「这个工具是不是常驻」的那一行（summarizeGroups）',
    needle: '      if (!toolIsResident(name, sel, rows)) continue;',
    comment: '      /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**（`标签 —— 期望 E，实际 A`；只写标签 ⇒ 恒真 ⇒ 假绿）。
    //   needle 改的是「这个工具是不是常驻」那一行 ⇒ 这条钉的是 ①.3（全不勾时常驻数必须是 0）。
    //   ★ 2026-12-08（t14）：勾选机制改成「收起名单」之后，summarizeGroups 先**归一化**
    //     （materializeSelection）⇒ 判定那一行的参数从 `selection` 变成了 `sel`
    //     ⇒ needle 跟着改（needle 失效 = 变异白测 ⇒ 必须响亮地红）。
    expect: '①.3 全部不勾时常驻工具数必须是 0 —— 期望 0，实际',
  },
  {
    name: 'M5 组头画包名的那一行（buildViewModel 的 groupRow）',
    // ★ 2026-12-09（t1/t2）：组头从「中文名 · 包名」两段改成**只有完整包名**一段 ⇒
    //   needle 重锚到那一行 push（注释掉它 ⇒ 组头一段都不画 ⇒ ②.1 先红）。
    needle: "    headerParts.push(el('span', { className: groupIsCategory ? 'pkg-category group-prefix' : 'pkg-name group-prefix' }, label));",
    comment: '    /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**（`标签 —— 期望 E，实际 A`；只写标签 ⇒ 恒真 ⇒ 假绿）。
    //   needle 改的是「组头画包名」那一行 ⇒ 这条钉的是 ②.1（组头必须画出来）。
    //   括号里是**第一个**组（包组 fa-pkg-alpha）—— 组按包名排序，它排在最前 ⇒ 它先红。
    expect: '②.1 每一个分组都必须在渲染结果里找到组头（fa-pkg-alpha） —— 期望 组头「fa-pkg-alpha」，实际',
  },
  {
    name: 'M6 工具行画「调用次数」的那一段（buildViewModel 的 groupToolRow）',
    needle: "          el('span', { className: 'row-calls' },\n"
      + "            `${(Number(meta?.calls) || 0).toLocaleString('zh-CN')} ${copy.timesUnit}`),",
    comment: '          /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**（`标签 —— 期望 E，实际 A`；只写标签 ⇒ 恒真 ⇒ 假绿）。
    //   needle 改的是「工具行画调用次数」那一段 ⇒ 这条钉的是 ②.4（每行都要带调用次数）。
    expect: '②.4 每一行工具都必须在渲染结果里带上调用次数 —— 期望 8 行，每行都有调用次数，实际',
  },
  {
    name: 'M7 统计表里画工具名的那一格（buildStatsPanel）',
    needle: "            el('td', { className: 'pkg-name' }, [\n"
      + "              row.name,\n"
      + "              isRemovedTool(String(row?.name ?? ''), toolTable)\n"
      + "                ? el('span', { className: 'badge badge-solid' }, copy.removedBadge)\n"
      + "                : null,\n"
      + "            ]),",
    comment: '            /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**（`标签 —— 期望 E，实际 A`；只写标签 ⇒ 恒真 ⇒ 假绿）。
    //   needle 改的是「统计表里画工具名」那一格 ⇒ 这条钉的是 ③.1（统计表必须来自统计快照）。
    //   ★ 2026-12-07（task-35）：那一格改成了「名字 + 已移除徽标」两段式
    //     （原来是 `el('td', { className: 'pkg-name' }, row.name)` 一行）⇒
    //     needle 跟着改成现在这段（needle 失效 = 变异白测 ⇒ 必须响亮地红）。
    //   ★ 2026-12-08（t3）：本单把这条**钉旧结构**的 needle 同步到现结构 ⇒ 变异重新被抓住。
    expect: '③.1 统计表必须来自统计快照（点「统计」那一刻的账，一行不多一行不少） —— 期望 5 行：ghost_tool、beta_one、beta_two、alpha_one、alpha_two，实际',
  },
  {
    name: 'M8 统计条读快照调用次数的那一行（summarizeGroups）',
    needle: "    for (const item of statsResult.top) fromStats.set(String(item?.name || ''), Number(item?.calls) || 0);",
    comment: '      /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**（`标签 —— 期望 E，实际 A`；只写标签 ⇒ 恒真 ⇒ 假绿）。
    //   needle 改的是「统计条读快照调用次数」那一行 ⇒ 这条钉的是 ①.8（调用次数必须来自统计快照）。
    expect: '①.8 统计条的调用次数必须来自最近一次统计的快照（不是采集快照） —— 期望 8.5%（快照口径），实际',
  },
  {
    name: 'M9 写「关掉插件后工具会从列表消失」的那一段（buildViewModel）',
    needle: "    el('p', { className: 'summary-note summary-note-live' }, copy.summaryLiveNote),",
    comment: '    /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**（`标签 —— 期望 E，实际 A`；只写标签 ⇒ 恒真 ⇒ 假绿）。
    //   needle 改的是「关掉插件后工具会从列表消失」那一行（summaryLiveNote）
    //   ⇒ 这条钉的是 ④.4（页面必须写清这句话）；这句话**只**在这一行里 ⇒ 删了它 ④.4 先红。
    expect: '④.4 页面必须写清「关掉插件后工具会从列表消失」 —— 期望 有一句说明「关掉插件后，它的工具会从列表里消失」，实际',
  },
  {
    name: 'M10 写「调用数来自哪次统计」的那一段（buildViewModel）',
    needle: "      .replace('{days}', String(statsResult.windowDays))\n",
    comment: '      /* 变异：这一行已删（{days} 不再被替换） */',
    // ★ expect 用**失败行独有的整句**（`标签 —— 期望 E，实际 A`；只写标签 ⇒ 恒真 ⇒ 假绿）。
    //   needle 改的是「哪次统计 / 什么时间窗 / 已排除多少个已下线工具」那句话里的**替换**
    //   （口径说明现在住在 ⓘ 弹层里 —— 见下面 htmlAllScope 的说明）。
    //   ★★ 2026-12-08（t40）：口径说明从正文搬进了「常驻覆盖」行右侧的 ⓘ 弹层 ⇒
    //     那段 `el('p', { className: 'summary-note' }, …)` 整个没了 ⇒ needle 重锚到
    //     **弹层正文里那句替换**（把 {days} 换成写死的 99 ⇒ 页面变成「近 99 天」⇒ ④.1 先红）。
    //   ★★ 2026-12-08（task-40）：「勾选状态是实时的」现在**有两处**（summarySourceNoteNoRun
    //     与 summaryLiveNote）⇒ 删掉这一段**不再**让 ④.5 变红 ⇒ 这条变异改钉 ④.1
    //     （④.1 才是这一段独有的那句话；钉 ④.5 就是白测）。
    expect: '④.1 页面必须写清统计范围（哪次统计 / 什么时间窗） —— 期望 「近 5 天」，实际',
  },
  {
    name: 'M11 写「统计面板的那一条口径备注」的那一段（buildStatsPanel）',
    // ★★ 2026-12-13（t50）：**needle 重锚** —— 这条 needle 长期是**假阴性**：
    //   那条备注的词条键已从 statsDailyNote 改成 **toolUsageStatsNote**（t14），
    //   needle 还钉着旧键 ⇒ 在实现里 **0 命中** ⇒ 变异根本没打进去（改的是空气），
    //   断言也不会红 —— 「变异在，但咬的是空气」。
    //   现在绑**两行**（元素那一行 + 词条那一行）⇒ 在实现里恰好命中 1 次；
    //   删掉它 ⇒ 那条备注（不含当天 / 从昨天往前数）从页面上消失 ⇒ ④.8 先红。
    //   ★ needle 命中次数由 harness 统一护栏把关（必须恰好 1 次，见 runMutationSelfTest）。
    needle: "    el('p', { className: 'stats-note stats-scope-note' },\n"
      + "      copy.toolUsageStatsNote || PAGE_COPY.toolUsageStatsNote),",
    comment: '    /* 变异：这一段已删 */',
    // ★ expect 用**失败行独有的整句**（`标签 —— 期望 E，实际 A`；只写标签 ⇒ 恒真 ⇒ 假绿）。
    //   这条备注（不含当天 / 从昨天往前数）**只**在这一段里 ⇒ 删了它 ④.8 先红。
    expect: '④.8 **有按天明细时**，统计面板的那条备注必须逐字等于新文案（含「不含当天」「从昨天往前数」）'
      + ' —— 期望 「每天 0 点后才会统计前一天的数据，不含当天数据。你选几天，就显示从昨天往前数几天的数据。」，实际',
  },
  {
    name: 'M12 取消「组里的单个工具」时记进取消集合的那一行（toggleSelection 的 group-tool 分支）',
    needle: '    else cancelled.add(name);',
    comment: '    /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**（带「期望…实际…」）——
    //   只写标签的话，标签在 [过] 那行里也出现 ⇒ 就算没变红也会被当成抓住了（假绿）。
    //   ★ 2026-12-08（t14）：老机制那一行是「关掉 allPackages 这个通配」；
    //     新机制（**收起名单**）里**没有通配**了 ⇒ 取消 = 「把这个工具名记进取消集合」，
    //     再由 done() 交给机制层（detachPackageNames）落到收起名单。
    //     ⇒ needle 改钉这一行：它没了 ⇒ 取消**根本没进取消集合** ⇒ ⑤.1 先红。
    expect: '⑤.1 全选态取消一个无前缀的工具 ⇒ 它的勾选框必须真的变成未勾选（真机：点了没反应，框还是勾着的）'
      + ' —— 期望 未勾选，实际 还是勾着的',
  },
  {
    name: 'M13 取消「整个组」时记进取消集合的那一行（toggleSelection 的 group 分支）',
    needle: '        cancelled.add(name);',
    comment: '        /* 变异：这一行已删 */',
    // ★ 2026-12-08（t14）：老机制那一行是「取消整组时关掉 allPackages 通配」；
    //   新机制（**收起名单**）里取消整组 = 把组内**每个工具名**逐个记进取消集合
    //   ⇒ needle 改钉这一行。
    //   它没了 ⇒ 整组取消**一个都没生效** ⇒ ⑤.8 先红
    //   （⑤.1 走的是 group-tool 分支，不受这一行影响 ⇒ 它不会抢在前面变红）。
    expect: '⑤.8 全选态取消整个独立工具组 ⇒ 组里的工具不许再常驻（组勾选框点了没反应就是这里）'
      + ' —— 期望 不常驻，实际 还是常驻',
  },
  {
    name: 'M14 「取消 = 加入收起名单」的那一行（detachPackageNames 机制层）',
    needle: '    next.hiddenTools.add(name);',
    comment: '    /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**（带「期望…实际…」）——
    //   只写标签的话，标签在 [过] 那行里也出现 ⇒ 就算没变红也会被当成抓住了（假绿）。
    //   ★ 2026-12-08（t14）：老机制那一行是「把那个**包名**从常驻名单里摘掉」
    //     （next.packages.delete(entry)）—— 新机制（**收起名单**）里**不再按包判定**，
    //     机制层只剩这一条路：「取消 = 把工具名**加入收起名单**」。
    //     ⇒ 它没了 ⇒ 取消**落不到收起名单**（取消进了集合也没用）⇒ ⑤.1 先红
    //     （⑤.1 是第一个用到「取消」的断言 ⇒ 它最先变红）。
    expect: '⑤.1 全选态取消一个无前缀的工具 ⇒ 它的勾选框必须真的变成未勾选（真机：点了没反应，框还是勾着的）'
      + ' —— 期望 未勾选，实际 还是勾着的',
  },
  /* ★★ 2026-12-13（t50）：**M15 整条删掉**（§14：测的是已删除的旧设计，就不留用例）。
   *
   *   它原来钉的是页面侧那一行「被减数 = 宿主本轮工具表 ∩ 页面列出的」：
   *       listedNames.filter((name) => toolTable.names.has(name)),
   *   —— 那是**页面自己算「收不掉」**的老机制（t28 整条删干净了：
   *   页面现在只读**判定层给的那份名单**，lib/index.js 的 judgedUnrestrictableNames
   *   与可被收名单同一次计算、同一个作用域）。
   *   ⇒ needle 在实现里 **0 命中**（HEAD 版本就已 0 命中）⇒ 这条变异长期是
   *     **假阴性**：改的是空气，断言也不会红（--mutate 一直 2/16 红就是它俩）。
   *
   *   为什么**不重锚**：现在「历史工具不许算收不掉」这件事**在页面侧没有那一行了** ——
   *   页面根本不再算（它连宿主工具表都不碰）⇒ 页面上**没有任何一行**能被变异成
   *   「又自己算起来了」。这条性质现在住在**判定层**（lib/index.js：全集 − 可被收 − 锁名单），
   *   由那边的守卫覆盖。
   *   ⇒ 留一条测不到东西的用例 = 让下一个人以为它在保护什么（§14.2：连名字一起删）。
   */
  {
    name: 'M16 「改天数下拉框」只记住天数的那一行（2026-12-10 t22）',
    needle: '          setStatsDays(next);',
    comment: '          /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**（带「期望…实际…」）——
    //   只写标签的话，标签在 [过] 那行里也出现 ⇒ 就算没变红也会被当成抓住了（假绿）。
    // ★ 这一行就是「改下拉框只记住天数」的**全部**实现 ——
    //   删了它 ⇒ 下拉框不再跟着变 ⇒ ⑩.3 先红（这一段钉的是「下拉框显示立刻跟着变」）。
    expect: '⑩.3 改了下拉框 ⇒ 下拉框显示必须立刻跟着变（不许等点统计） —— 期望 3，实际',
  },
];

/**
 * 变异自测：把实现**复制**一份到临时目录 → 在副本里注释掉一行 → 跑副本里的自检 →
 * 断言它当场变红（退出码非 0 且**第一条红**就是预期的那条断言）。
 *
 * ★ 为什么在**副本**上做（而不是改仓库里的实现）：
 *   仓库里的 lib/settings-page.js 是别人已验收的未提交改动，一个字节都不能动。
 *   在副本上做，跑完删掉临时目录，仓库文件从头到尾没被碰过。
 *
 * ★★★ 三条「不许假绿」的硬规矩（2026-12-05 task-48；同一个病 task-45 已在
 *   scripts/verify-settings-groups.mjs 里治好，这里照抄那一份已验证的实现）：
 *   ① **零变异对照**：什么都不改先跑一次副本 ⇒ 必须退出码 0、0 条 [FAIL]。
 *      没有这一条，副本「红了」证明不了是变异造成的（恒红 ⇒ 恒过 = 假绿）。
 *   ② **expect 用失败行独有的整句**：失败行原文是 `标签 —— 期望 E，实际 A`，
 *      `[过]` 那行只有标签 ⇒ 只写标签的话 out.includes(expect) 恒真 ⇒ 又是假绿。
 *   ③ **只认第一条 [FAIL]**：第一条才是「最先被变异打红的那条断言」。
 *      expect 出现在后面某一行里也算数的话 ⇒ 变异与断言不对应也能算数（白测）。
 */
function runMutationSelfTest() {
  const repo = path.resolve(path.dirname(SCRIPT_PATH), '..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-uic-'));
  let bad = 0;
  let controlOk = false;
  try {
    fs.cpSync(path.join(repo, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    // ★ 2026-12-09（t2）：settings-page.js 现在从 ../locale/*.json 读词条
    //   ⇒ 副本必须带上 locale/，否则副本一启动就 import 失败（恒红 ⇒ 变异全假绿）。
    fs.cpSync(path.join(repo, 'locale'), path.join(tmp, 'locale'), { recursive: true });
    // ★ scripts/ 要拷**全量**（不是只拷这一个脚本）：
    //   副本里只放 1 个脚本 ⇒ 「数文件」那类断言必然红 ⇒ 副本恒红 ⇒
    //   「抓住变异」这件事跟变异无关（恒红 ⇒ 恒过 = 假绿）。
    fs.cpSync(path.join(repo, 'scripts'), path.join(tmp, 'scripts'), { recursive: true });
    const target = path.join(tmp, 'lib/settings-page.js');
    const orig = fs.readFileSync(target, 'utf8');

    /** 跑副本里那一份自检（cwd 放在副本里 ⇒ 它数的是副本自带的那份 scripts/）。 */
    const runCopy = () => spawnSync(
      process.execPath,
      [path.join(tmp, 'scripts', SCRIPT_NAME)],
      { windowsHide: true, encoding: 'utf8', cwd: tmp, maxBuffer: 32 * 1024 * 1024 },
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

    console.log('== 变异自测：在临时副本上弄坏被测的那些行，看自检会不会当场变红 ==');
    console.log(`临时目录：${tmp}`);

    // ★ 零变异对照（**先**跑）：什么都不改直接跑副本 ⇒ 必须退出码 0、0 条 [FAIL]。
    const control = runCopy();
    const controlOut = `${control.stdout ?? ''}${control.stderr ?? ''}`;
    const controlFailCount = countFailLines(controlOut);
    controlOk = control.status === 0 && controlFailCount === 0;
    console.log(
      `  [${controlOk ? '过' : '不过'}] 零变异对照：什么都不改直接跑副本 —— 退出码 ${control.status}，[FAIL] ${controlFailCount} 条`,
    );
    if (!controlOk) console.log(controlOut);

    for (const m of MUTATIONS) {
      // ★★ 2026-12-13（t47 加护栏 / t50 补「每条都打」）：needle 必须**恰好命中一次** ——
      //   · 0 次 ⇒ 实现改了、needle 失效 ⇒ 变异会变成「改了没影响」的假变异（白测）⇒ 直接判失败；
      //   · ≥2 次 ⇒ 变异会打在不 intended 的那一处 ⇒ 同样判失败。
      //   （findIndex 取的是第一处 ⇒ needle 指错地方 = 变异与断言不对应 = 白测。）
      //   ★ **命中次数每条都打出来**（不只是失败的那些）—— 一眼能看出哪条 needle 已经失效。
      const hitCount = orig.split(m.needle).length - 1;
      if (hitCount !== 1) {
        console.log(
          `  [FAIL] ${m.name} —— needle 在实现里出现 ${hitCount} 次（必须恰好 1 次：`
          + `${hitCount === 0 ? '实现改了？自检该同步改' : '指错地方了'}）`,
        );
        bad += 1;
        continue;
      }
      const idx = orig.indexOf(m.needle);
      fs.writeFileSync(target, orig.slice(0, idx) + m.comment + orig.slice(idx + m.needle.length));
      const run = runCopy();
      const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
      const failLines = out.split('\n').filter((l) => l.includes('[FAIL]'));
      // ★ 只认**第一条** [FAIL]（最先被变异打红的那条断言）。
      const firstFail = failLines[0] ?? '';
      const red = run.status !== 0 && firstFail.includes(m.expect);
      console.log(`  [${red ? '过' : '不过'}] ${m.name} —— needle 命中 ${hitCount} 次；注释掉那一段后，自检退出码 ${run.status}`);
      console.log(`      第一条红：${firstFail.trim() || '（一条 [FAIL] 都没有）'}`);
      for (const line of failLines) {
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

if (process.argv.includes('--mutate')) {
  runMutationSelfTest();
}

/* ═══════════════ 断言小工具：失败时必须点名是哪一条没过 ═══════════════ */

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

/* ═══════════════ 假数据集（答案写死在断言里） ═══════════════ */

/** 快照时间（假数据，但格式跟真机一致）。 */
const SNAPSHOT_AT = '2026-12-05T12:00:00.000Z';
/** 统计窗口（天）。 */
const STATS_DAYS = 5;

/**
 * 数据集 A：显示层主数据集（手写行 ⇒ 里面**没有**锁死的工具，
 * 「全部不勾时常驻工具数必须是 0」这条才成立得起来）。
 *
 * ★ 分组口径（2026-12-07：**按插件包**分组，不是按工具名前缀）：
 *   fa-pkg-alpha（3 个工具）· fa-pkg-beta（2 个工具）· 「独立工具」组（3 个认不出归属的工具）
 *   「独立工具」组 = **认不出归属包**的那一批（组名固定是「独立工具」，组 id = SOLO_GROUP_ID）。
 *   ⇒ 现在**只有一种**独立工具组（老口径里的「空前缀组」与「独立工具组」已合并成它）。
 *   ⇒ 断言组头时必须按**组头那一句**找（工具行里也会画归属包名 ⇒ 光找包名会糊过去）。
 */
const ROWS_A = {
  packages: [
    {
      kind: 'package', id: 'fa-pkg-alpha', title: 'fa-pkg-alpha', sub: 'fa-pkg-alpha',
      tools: ['alpha_one', 'alpha_two', 'alpha_three'], calls: 45, locked: false,
    },
    {
      kind: 'package', id: 'fa-pkg-beta', title: 'fa-pkg-beta', sub: 'fa-pkg-beta',
      tools: ['beta_one', 'beta_two'], calls: 9, locked: false,
    },
  ],
  tools: [
    { kind: 'tool', id: 'gamma_one', title: 'gamma_one', sub: '', tools: ['gamma_one'], calls: 6, locked: false },
    { kind: 'tool', id: 'noPrefixOne', title: 'noPrefixOne', sub: '', tools: ['noPrefixOne'], calls: 12, locked: false },
    { kind: 'tool', id: 'noPrefixTwo', title: 'noPrefixTwo', sub: '', tools: ['noPrefixTwo'], calls: 3, locked: false },
  ],
  anomalies: [],
  toolCalls: {
    alpha_one: 30, alpha_two: 10, alpha_three: 5,
    beta_one: 8, beta_two: 1,
    gamma_one: 6, noPrefixOne: 12, noPrefixTwo: 3,
  },
  toolOwners: {
    alpha_one: 'fa-pkg-alpha', alpha_two: 'fa-pkg-alpha', alpha_three: 'fa-pkg-alpha',
    beta_one: 'fa-pkg-beta', beta_two: 'fa-pkg-beta',
  },
  balance: null,
  hasStats: true,
};

/**
 * 按天表夹具：把「一天的各工具调用数」摊成**从昨天往前数 N 天**的按天表。
 *
 * ★★ 2026-12-10（t14，用户拍板）：**统计只有一个数据源 = 按天表** ——
 *   以前这里造的是「采集快照（sessions[] + mtime）」，那条数据路径已经删掉
 *   （computeStats 不再读它）⇒ 夹具跟着换成按天表，**数字一个都不改**
 *   （断言里那些期望值仍然成立，改的只是「数从哪来」）。
 * ★ 日期按**本机本地日期**算（与 dailyWindow 同一口径：窗口右端 = 昨天，往回数 N 天）：
 *   把全部调用放在**昨天**那一天，其余几天记 0 次。
 *
 * @param {Record<string, number>} freq 昨天的「工具 → 调用次数」
 */
function dailyTableFrom(freq) {
  const today = localTodayKey();
  const calls = Object.values(freq).reduce((sum, n) => sum + (Number(n) || 0), 0);
  const days = [];
  for (let i = STATS_DAYS; i >= 1; i -= 1) {
    const isYesterday = i === 1;
    days.push({
      date: shiftLocalDateKey(today, -i),
      calls: isYesterday ? calls : 0,
      sessions: isYesterday ? 1 : 0,
      tools: isYesterday ? { ...freq } : {},
    });
  }
  return { windowDays: STATS_DAYS, days, lastRunAt: SNAPSHOT_AT, updatedAt: SNAPSHOT_AT };
}

/**
 * 统计表的夹具 A：**调用次数故意跟采集快照不一样**（alpha_ 这一族在按天表里是 5 次，
 * 在采集快照里是 45 次）⇒ 「统计条的调用次数来自哪一边」是可以判出来的，
 * 不是「两边数字碰巧一样、怎么算都对」。
 */
const SNAPSHOT_A = dailyTableFrom({
  alpha_one: 3, alpha_two: 1, alpha_three: 1,
  beta_one: 30, beta_two: 10,
  gamma_one: 5, noPrefixOne: 8, noPrefixTwo: 1,
});

/** 快照 A 里全部调用的总数（= 59）。 */
const SNAPSHOT_A_TOTAL = 59;
/** 快照 A 里 alpha_ 这一族的调用总数（= 5）。 */
const SNAPSHOT_A_ALPHA = 5;

/**
 * 数据集 B：真管线（buildRows）+ **实时工具表**。
 *
 * ★ 这里的判据是「两种数据不许混」：
 *   · 实时工具表（hostToolNames）= alpha_one / alpha_two / beta_one / beta_two；
 *   · 采集快照（usage.merged）里**多一个 ghost_tool**（插件已经被关掉了）；
 *   · 统计快照里也有 ghost_tool（它当时的调用次数还记着）。
 *   ⇒ 列表（实时）**不该**有 ghost_tool；统计表（快照）**该**有它。
 */
const LIVE_TOOLS = ['alpha_one', 'alpha_two', 'beta_one', 'beta_two'];
const GHOST_TOOL = 'ghost_tool';

const SNAPSHOT_B = dailyTableFrom({
  alpha_one: 3, alpha_two: 1,
  beta_one: 30, beta_two: 10,
  [GHOST_TOOL]: 100,
});

/** 真管线的行清单（宿主实时工具表 ⇒ 列表里只有活着的工具）。 */
function buildLiveRows() {
  setRuntimeOwnership({
    tools: {
      alpha_one: 'fa-pkg-alpha', alpha_two: 'fa-pkg-alpha',
      beta_one: 'fa-pkg-beta', beta_two: 'fa-pkg-beta',
    },
    hostToolNames: [...LIVE_TOOLS],
  });
  try {
    return buildRows(
      { merged: { alpha_one: 30, alpha_two: 10, beta_one: 8, beta_two: 1, [GHOST_TOOL]: 100 } },
      ['fa-pkg-alpha', 'fa-pkg-beta'],
      { 'fa-pkg-alpha': 'owner', 'fa-pkg-beta': 'owner' },
    );
  } finally {
    // 归属表是全局槽位 ⇒ 用完立刻还原成 null，不给后面的断言留残留。
    setRuntimeOwnership(null);
  }
}

/* ═══════════════ 看渲染结果的小工具 ═══════════════ */

/** 渲染出来的 HTML 里，某个勾选框标签原文（按 kind + id 找）。 */
function inputTag(html, kind, id) {
  for (const match of String(html).matchAll(/<input[^>]*>/g)) {
    const tag = match[0];
    if (tag.includes(`data-kind="${kind}"`) && tag.includes(`data-id="${id}"`)) return tag;
  }
  return null;
}

/**
 * 勾选框是不是勾上了。
 * ★ 只认**独立**的 checked 属性：aria-checked="mixed" 里那个 checked 前面是「-」不是空格，
 *   不能算「勾上了」（半选 ≠ 勾上）。
 */
function isChecked(tag) {
  return /\schecked(?=[\s>])/.test(String(tag || ''));
}

/** 渲染结果里的「组」分区（按组勾选框切成一段一段）。 */
function groupSections(html) {
  const marks = [...String(html).matchAll(/<input[^>]*data-kind="group"[^>]*>/g)];
  const out = [];
  for (let i = 0; i < marks.length; i += 1) {
    const start = marks[i].index;
    const end = i + 1 < marks.length ? marks[i + 1].index : html.length;
    out.push({
      id: /data-id="([^"]*)"/.exec(marks[i][0])?.[1] ?? '',
      checked: isChecked(marks[i][0]),
      section: html.slice(start, end),
    });
  }
  return out;
}

/** 一个分区里那些工具勾选框。 */
function toolCheckboxesIn(section) {
  const out = [];
  for (const m of String(section).matchAll(/<input[^>]*data-kind="group-tool"[^>]*>/g)) {
    out.push({
      id: /data-id="([^"]*)"/.exec(m[0])?.[1] ?? '',
      checked: isChecked(m[0]),
    });
  }
  return out;
}

/** 渲染结果里的工具行（工具名 + 它画出来的调用次数）。 */
function toolRowsIn(html) {
  return String(html).split('<div class="row row-tool">').slice(1).map((chunk) => ({
    id: /data-id="([^"]*)"[^>]*data-kind="group-tool"/.exec(chunk)?.[1] ?? '',
    calls: /<span class="row-calls">([^<]*)<\/span>/.exec(chunk)?.[1] ?? null,
  }));
}

/** 统计条上的三个数（覆盖率% / 常驻工具数 / 隐藏工具数）。 */
function summaryBarNumbers(html) {
  const bar = String(html).split('<div class="summary-bar">')[1]?.split('</div>')[0] ?? '';
  const nums = [...bar.matchAll(/class="summary-num">([^<]*)</g)].map((m) => m[1]);
  return { coverage: nums[0], residentTools: nums[1], hiddenTools: nums[2], all: nums };
}

/** 「已选 N 个工具」那个药丸（页头右上角）里的数字。 */
function selectedCountFromHtml(html) {
  const m = /id="dt-resident-count"[^>]*>([^<]*)</.exec(String(html));
  if (!m) return null;
  const n = /(\d+)/.exec(m[1]);
  return n ? Number(n[1]) : null;
}

/** 统计表里的行（排名 / 工具名 / 调用次数 / 占比）。 */
function statsTableRows(html) {
  const tbody = /<tbody>([\s\S]*?)<\/tbody>/.exec(String(html))?.[1] ?? '';
  const out = [];
  for (const m of tbody.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
    const cells = [...m[1].matchAll(/<td[^>]*>([^<]*)<\/td>/g)].map((c) => c[1]);
    out.push({ rank: cells[0], name: cells[1], calls: cells[2], share: cells[3] });
  }
  return out;
}

/**
 * 组头画出来的名字（跟页面 buildViewModel 的算法一模一样）。
 * ★ 2026-12-07 按包分组：包组画**包名**，「独立工具」组画固定文案（「独立工具」）。
 */
function groupHeaderLabel(group) {
  if (group.solo) return PAGE_COPY.noPrefixGroupLabel;
  return group.package || group.id || group.prefix || '';
}

/**
 * 渲染结果里的**组头那一句**（组头是独立的一个 span：class="pkg-name group-prefix"）。
 * ★ 为什么不能只找「>包名<」：工具行里也会画归属包名（row-meta 的 pkg-name）
 *   ⇒ 只找包名的话，组头压根没画出来也会「找到」⇒ 断言变弱、变异测不出来。
 */
function groupHeaderSpan(html, label) {
  return String(html).includes(`<span class="pkg-name group-prefix">${label}</span>`);
}

/**
 * 「列表里实际勾上了几个**工具**」——**从渲染结果里数**（不看算法内部变量）。
 *
 * ★★ 2026-12-13（t47，用户拍板）：口径 = **工具数**（勾着的工具行有几个就是几个）。
 *   老口径是「整组都勾上算 1 项、零散那组按勾上的工具数算」——那是**包数**口径，
 *   连字段带算法一起删了（产品的本体是工具，包只是方便一次多选的手段）。
 */
function selectedCountFromList(html) {
  let n = 0;
  for (const sec of groupSections(html)) {
    const tools = toolCheckboxesIn(sec.section);
    n += tools.filter((t) => t.checked).length;
  }
  return n;
}

/** 渲染整页（列表 + 统计面板）。 */
function renderPage(rows, selection, statsResult, extra = {}) {
  const vm = buildViewModel({
    rows,
    selection,
    query: '',
    statsResult: statsResult ?? null,
    // ★ 2026-12-10（t14）：snapshotGeneratedAt 这个槽位已删 —— 口径说明里的时间
    //   只认 statsResult.generatedAt（采集快照那条数据路径没了）。
    statsDays: STATS_DAYS,
    // ★ 2026-12-08（task-39）：统计页**永远展开** ⇒ 「展开 / 收起」这个状态
    //   （statsExpanded）连同对应动作**整个删了** ⇒ 这里**不许**再传它
    //   （传了也是死参数 ⇒ 留着只会让人以为还有折叠这回事）。
    // ★ extra = 页面状态里别的槽位（例如 statsDaily；statsAggregate 已删）。
    ...extra,
  });
  return renderToHtml(vm);
}

/**
 * 假「按天明细」快照（**有**按天明细时，页面才画那条口径备注）。
 *
 * ★ 2026-12-08（t12，队长拍板 F1）：统计页那条口径备注
 *   （「每天 0 点后才会统计前一天的数据，不含当天数据。你选几天，就显示从昨天往前数几天的数据。」）
 *   **只有有按天明细时才画** —— 没有明细时「选几天就显示几天」这句**不成立**
 *   ⇒ 那时**一条备注都不许有**（跟旁边「按天筛不了」那行小提示不能互相矛盾）。
 *   ⇒ 自检必须**两种都测**：有明细 ⇒ 备注逐字在；没明细 ⇒ 一条备注都没有。
 *
 * ★ 日期按**本机本地日期**算（与实现里的 dailyWindow 同一口径）：
 *   窗口 = 从昨天往前数 N 天（今天-N … 今天-1），每天都有账
 *   ⇒ 不触发「实际只有 N 天的数据」那行小提示（那是另一种情况）。
 */
function fakeDailySnapshot(days = STATS_DAYS) {
  const today = localTodayKey();
  const out = [];
  for (let i = 1; i <= days; i += 1) {
    out.push({
      date: shiftLocalDateKey(today, -i),
      calls: 10,
      sessions: 4,
      tools: {},
    });
  }
  return { days: out, lastRunAt: SNAPSHOT_AT, updatedAt: SNAPSHOT_AT };
}

/* ═══════════════ 假 React + 假宿主：把设置页组件**跑起来**（测「事件 → 行为」） ═══════════════ */

/**
 * 一个**够用就好**的 React 替身 —— 只实现这个设置页用到的四个钩子。
 *
 * ★ 为什么要有它（2026-12-10 t22，报障单 D-20261210-8854）：
 *   「改下拉框会不会触发统计」这件事住在**组件的事件处理器**里 ——
 *   只测纯函数（buildViewModel / computeStats）**测不到**它（那两条路都不经过处理器）。
 *   ★ 它不是 React：只是让组件能跑起来、把处理器交出来给我们调用。
 * ★ 多一个钩子都不实现（这个组件只用了 createElement / useState / useEffect / useRef）。
 *
 * @returns {object} React 替身 + 挂载 / 重渲染的把手
 */
function createFakeReact() {
  const state = [];        // useState 的值（按调用顺序）
  const refs = [];         // useRef 的 { current }
  const effectDeps = [];   // 每个 effect 上一次的依赖
  const effectCleanups = []; // 每个 effect 上一次的清理函数
  let stateCursor = 0;
  let refCursor = 0;
  let effectCursor = 0;
  let pending = [];        // 这一轮要跑的 effects
  let dirty = false;       // 有 setState ⇒ 需要再渲染一次
  let component = null;
  let componentProps = null;
  let lastTree = null;

  const React = {
    createElement(tag, props, ...children) {
      return { tag, props: props || {}, children: children.flat(Infinity) };
    },
    useState(initial) {
      const i = stateCursor++;
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
      const setValue = (next) => {
        const value = typeof next === 'function' ? next(state[i]) : next;
        if (Object.is(value, state[i])) return;
        state[i] = value;
        dirty = true;
      };
      return [state[i], setValue];
    },
    useRef(initial) {
      const i = refCursor++;
      if (!(i in refs)) refs[i] = { current: initial };
      return refs[i];
    },
    useEffect(fn, deps) {
      const i = effectCursor++;
      const prev = effectDeps[i];
      const changed = !prev || !deps || deps.some((d, k) => !Object.is(d, prev[k]));
      effectDeps[i] = deps ? deps.slice() : null;
      if (!changed) return;
      // ★ 依赖变了 ⇒ 先跑上一次的清理（与 React 一致）—— 轮询那个 effect 的定时器才不会被留下。
      if (typeof effectCleanups[i] === 'function') {
        try { effectCleanups[i](); } catch { /* 清理失败不许连累渲染 */ }
        effectCleanups[i] = null;
      }
      pending.push({ index: i, fn });
    },
  };

  function render() {
    stateCursor = 0;
    refCursor = 0;
    effectCursor = 0;
    pending = [];
    dirty = false;
    lastTree = component(componentProps);
    // effects 在「提交之后」才跑（与 React 一致）。
    const effects = pending;
    pending = [];
    for (const item of effects) {
      const cleanup = item.fn();
      if (typeof cleanup === 'function') effectCleanups[item.index] = cleanup;
    }
    return lastTree;
  }

  /** 渲染到「没有待处理的 state 变化」为止。 */
  function flush() {
    let tree = render();
    let guard = 0;
    while (dirty && guard < 20) {
      guard += 1;
      tree = render();
    }
    return tree;
  }

  /**
   * 异步版：等 await 里的 continuation 跑完
   * （挂载时取数据、点「统计」时算 + 落盘，都是异步的）。
   */
  async function flushAsync(rounds = 8) {
    let tree = flush();
    for (let i = 0; i < rounds; i += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      tree = flush();
    }
    return tree;
  }

  return {
    React,
    mount(fn, props) { component = fn; componentProps = props; return flush(); },
    flush,
    flushAsync,
    tree() { return lastTree; },
  };
}

/**
 * 假 React 树里按条件找节点（深度优先）。
 *
 * ★ 两处都要走：`node.children`（createElement 的第 2+ 个参数）
 *   与 `node.props.children`（**视图模型渲染器把子节点塞在这里** ——
 *   createReactRenderer 是 `h(vm.tag, props)`，子节点早就在 props 里了）。
 *   只走一处 ⇒ 只能看见根节点，整棵树都找不着。
 */
function findNodes(node, predicate, out = [], seen = new WeakSet()) {
  if (node == null || node === false) return out;
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, predicate, out, seen);
    return out;
  }
  if (typeof node !== 'object') return out;
  if (seen.has(node)) return out;
  seen.add(node);
  if (predicate(node)) out.push(node);
  for (const child of node.children || []) findNodes(child, predicate, out, seen);
  if (node.props && 'children' in node.props) findNodes(node.props.children, predicate, out, seen);
  return out;
}

/** 假 React 树里某个节点的文字（字符串叶子拼起来）。 */
function textOf(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  const fromProps = node.props && 'children' in node.props ? textOf(node.props.children) : '';
  const fromKids = (node.children || []).map(textOf).join('');
  return `${fromProps}${fromKids}`;
}

/** 这个节点有没有那个 class（className 可能是 'row row-tool' 这种多个）。 */
function hasClass(node, cls) {
  return String(node?.props?.className || '').split(/\s+/).includes(cls);
}

/** 某个节点的子节点（两处都算：`node.children` 与 `node.props.children`）。 */
function childrenOf(node) {
  const out = [...(node?.children || [])];
  const fromProps = node?.props?.children;
  if (fromProps !== undefined && fromProps !== null) {
    if (Array.isArray(fromProps)) out.push(...fromProps);
    else out.push(fromProps);
  }
  return out;
}

/** 工具行（class="row row-tool"）的 id 与调用次数。 */
function toolRowsInTree(tree) {
  return findNodes(tree, (n) => n.props?.className === 'row row-tool').map((row) => {
    const input = findNodes(row, (n) => n.props?.['data-kind'] === 'group-tool')[0];
    const calls = findNodes(row, (n) => hasClass(n, 'row-calls'))[0];
    return { id: input?.props?.['data-id'] ?? '', calls: calls ? textOf(calls) : null };
  });
}

/** 某个工具行的调用次数（找不到就是 null）。 */
function rowCalls(rows, id) {
  const hit = rows.find((r) => r.id === id);
  return hit ? hit.calls : null;
}

/**
 * 统计面板此刻的样子：下拉框选中的天数 + 面板上显示的那些字。
 *
 * ★ 为什么要**整个面板**一起比（而不是只比一个数）：
 *   用户看见的是一整块面板 —— 「上次统计：N 天」、三个指标、那句「实际只有 N 天」、
 *   排行榜表格。任何一块跟着下拉框变了，都是「改下拉框就动了统计结果」。
 */
function statsPanelState(tree) {
  const panel = findNodes(tree, (n) => hasClass(n, 'stats-panel'))[0] || tree;
  const select = findNodes(panel, (n) => n.tag === 'select' && n.props?.id === 'dt-stats-days')[0] || null;
  const days = select
    ? String(childrenOf(select).find((o) => o?.props?.selected)?.props?.value ?? '')
    : '';
  const summary = findNodes(panel, (n) => hasClass(n, 'stats-summary'))[0] || null;
  return {
    days,
    summary: summary ? textOf(summary) : null,
    metrics: findNodes(panel, (n) => hasClass(n, 'stats-metric-value')).map(textOf),
    hints: findNodes(panel, (n) => hasClass(n, 'stats-hint')).map(textOf),
    table: findNodes(panel, (n) => n.tag === 'tr').map(textOf),
  };
}

/* ── 夹具：按天摊开的账（每个窗口的结果**故意不一样**） ── */

/**
 * 按天表夹具：**按天摊开**（不是把所有调用堆在昨天）——
 * 这样「窗口 5 天」与「窗口 3 天」的结果**必然不同** ⇒
 * 「改了下拉框但没点统计」这件事有没有偷偷重算，一眼就看得出来。
 *
 * 布局（从昨天往前数，一共 10 天）：
 *   昨天(-1)：alpha_one 10 次
 *   前天(-2)：alpha_one 5 次
 *   -3：beta_one 7 次
 *   -4：beta_one 2 次
 *   -5、-6：没有调用
 *   -7：gamma_one 3 次
 *   -8 ~ -10：没有调用
 *
 * ⇒ 窗口 5 天 = 10+5+7+2 = **24** 次调用 / 2 个工具 / 4 天有账
 *   ⇒ 那句「实际只有 4 天的数据，先按 4 天显示」**会出现**（4 < 5）
 * ⇒ 窗口 3 天 = 10+5+7 = **22** 次调用 / 2 个工具 / 3 天有账（那句提示**不出现**）
 *   ⇒ 两个窗口的**数字和那句提示都不同** ⇒ 「有没有偷偷重算」判得出来。
 *
 * @param {string} stamp 落盘时间戳（变了 ⇒ 宿主那边「数据真的变了」）
 */
function dailySpread(stamp = SNAPSHOT_AT) {
  const today = localTodayKey();
  const perDay = [
    { alpha_one: 10 },
    { alpha_one: 5 },
    { beta_one: 7 },
    { beta_one: 2 },
    {},
    {},
    { gamma_one: 3 },
    {},
    {},
    {},
  ];
  const days = perDay.map((tools, i) => {
    const calls = Object.values(tools).reduce((sum, n) => sum + n, 0);
    return {
      date: shiftLocalDateKey(today, -(i + 1)),
      calls,
      sessions: calls > 0 ? 1 : 0,
      tools: { ...tools },
    };
  });
  return { windowDays: 10, days, lastRunAt: stamp, updatedAt: stamp };
}

/** 夹具里的三个工具（次数 999 = 故意跟按天表对不上，好判「次数来自哪一边」）。 */
const STATS_TEST_SNAPSHOT = { merged: { alpha_one: 999, beta_one: 999, gamma_one: 999 } };

/**
 * 把设置页组件**挂起来**（假 React + 假宿主 + 假 fetch）。
 *
 * @param {object} options
 * @param {object} options.daily 宿主给的按天表（假 fetch 按它回）
 * @param {object} [options.snapshot] 构建期那份调用次数种子（首屏骨架用）
 * @param {object|null} [options.scan] 宿主报的扫描进度（null = 没在扫）
 * @returns {Promise<object>} 页面把手（改天数 / 点统计 / 看结果 / 收尾）
 */
async function mountStatsPage(options = {}) {
  const host = createFakeReact();
  const posts = [];
  const requests = [];
  const originalFetch = globalThis.fetch;
  let daily = options.daily ?? null;
  let scan = options.scan ?? null;

  globalThis.fetch = async (url, init = {}) => {
    const method = String(init?.method || 'GET').toUpperCase();
    const target = String(url);
    requests.push({ method, url: target });
    if (method === 'POST' && target.startsWith(STATS_ROUTE_PATH)) {
      let payload = null;
      try { payload = JSON.parse(init?.body || '{}').result ?? null; } catch { payload = null; }
      posts.push(payload);
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (method === 'GET' && target.startsWith(STATS_ROUTE_PATH)) {
      return { ok: true, json: async () => ({ ok: true, stats: null, daily, scan }) };
    }
    // 其它路由（设置路由等）一律当「拿不到」⇒ 页面走兜底，也不去动任何全局槽位。
    return { ok: true, json: async () => ({ ok: false }) };
  };

  // 归属表是模块级槽位 ⇒ 用完必须还原（不给后面的断言留残留）。
  setRuntimeOwnership({ tools: {}, hostToolNames: ['alpha_one', 'beta_one', 'gamma_one'] });
  const restoreOwnership = () => setRuntimeOwnership(null);

  let Component = null;
  const ctx = {
    slots: {
      inject(name, factory) {
        const disposer = factory();
        return () => { if (typeof disposer === 'function') disposer(); };
      },
      register(descriptor, component) {
        if (descriptor?.name === 'settings.section') Component = component;
        return () => {};
      },
    },
    effect(fn) { try { fn(); } catch { /* 注册失败不许连累页面 */ } },
    // ★★ 2026-12-10（t35）：**把页面语言钉死成中文**。
    //   不钉的话语言是「按环境推断」的：pageCopy → resolveLanguageTag 会去看
    //   `navigator.language`，而 **Node 21+ 自带 navigator**（值来自系统 locale）。
    //   ⇒ 同一份代码：维护者机器（zh-CN）页面是中文、GitHub runner（en-US）页面是英文，
    //     而 ⑩ 段那几条断言比的是中文原文 ⇒ 本地全绿、CI 必红
    //     （实测：WSL/Linux en-US 上 ⑩.1/⑩.2/⑩.9/⑩.12/⑩.15/⑩.16 六条红）。
    //   ★ 钉住语言只是让断言**确定**，不改变被测行为（语言分支由 ⑨.4/⑨.5 单独覆盖；
    //     ⑨.10 钉的是「钉住之后就不再读 navigator.language」这条：浏览器语言伪造成
    //     en-US 时，页面文案仍按这里给的 zh-CN）。
    locale: { register() {}, bind: () => '', getLocale: () => ({ locale: 'zh-CN' }) },
    configForms: { get: () => null },
    get: () => undefined,
  };

  try {
    registerSettingsSection(ctx, {
      React: host.React,
      snapshot: options.snapshot ?? STATS_TEST_SNAPSHOT,
      verdicts: options.verdicts,
    });
    if (typeof Component !== 'function') throw new Error('设置页组件没注册上（假宿主不合格）');
    host.mount(Component, { ctx, config: null, rows: null, copy: pageCopy(ctx), ambiguous: [] });
    await host.flushAsync();

    return {
      tree: () => host.tree(),
      posts,
      requests,
      setDaily(next) { daily = next; },
      setScan(next) { scan = next; },
      /** 改天数下拉框（**不点统计**）。 */
      async changeDays(days) {
        const select = findNodes(host.tree(), (n) => n.tag === 'select' && n.props?.id === 'dt-stats-days')[0];
        if (!select || typeof select.props.onChange !== 'function') {
          throw new Error('找不到天数下拉框的处理器');
        }
        select.props.onChange({ target: { value: String(days) } });
        await host.flushAsync();
        return host.tree();
      },
      /** 点「统计」。 */
      async clickStatsRun() {
        const button = findNodes(host.tree(), (n) => n.tag === 'button' && n.props?.['data-action'] === 'stats-run')[0];
        if (!button || typeof button.props.onClick !== 'function') {
          throw new Error('找不到「统计」按钮的处理器');
        }
        button.props.onClick();
        await host.flushAsync();
        return host.tree();
      },
      async rerender() { await host.flushAsync(); return host.tree(); },
      dispose() {
        globalThis.fetch = originalFetch;
        restoreOwnership();
      },
    };
  } catch (err) {
    globalThis.fetch = originalFetch;
    restoreOwnership();
    throw err;
  }
}

/* ═══════════════ 主体 ═══════════════ */

async function runAssertions() {
  console.log('== verify-ui-consistency：显示层一致性守卫自检 ==');
  console.log('（统计表 = 快照；勾选列表 = 实时；统计条 = 混合。两种数据不许混。）');

  /* ───────────────── 数据集 A：手写行（没有锁死的工具） ───────────────── */

  const groupsA = buildGroups(ROWS_A);
  const rowsA = { ...ROWS_A, groups: groupsA };
  const statsA = computeStats(SNAPSHOT_A, STATS_DAYS);

  const SEL_ALL = { packages: [], tools: [], allPackages: true, allTools: true };
  const SEL_NONE = { packages: [], tools: [], allPackages: false, allTools: false };
  // ★ 2026-12-07 按包分组：packages 里装的是**包名**（不是工具名前缀）⇒ 这就是「勾一个包组」。
  const SEL_ALPHA = { packages: ['fa-pkg-alpha'], tools: [], allPackages: false, allTools: false };
  // ★ 只点名勾 fa-pkg-alpha 组里的**一个**工具 ⇒ 这一组是「半选」：
  //   「已选 N 个工具」必须按**勾上的工具个数**算（= 1）—— 一个工具就是一个工具，
  //   不能按组数算（t47：工具为本体，包只是方便一次多选的手段）。
  const SEL_PARTIAL = { packages: [], tools: ['alpha_one'], allPackages: false, allTools: false };

  const htmlAll = renderPage(rowsA, SEL_ALL, statsA);
  const htmlNone = renderPage(rowsA, SEL_NONE, statsA);
  const htmlAlpha = renderPage(rowsA, SEL_ALPHA, statsA);
  const htmlPartial = renderPage(rowsA, SEL_PARTIAL, statsA);
  const htmlNoRun = renderPage(rowsA, SEL_ALL, null);
  // ★★ 2026-12-08（t40）：口径说明（「用你上次…的榜…」）从**正文**搬进了
  //   「常驻覆盖」行右侧的 ⓘ 弹层（用户拍板，省一行空间）⇒ 默认渲染里**没有**那句话了。
  //   ⇒ ④.1/④.2/④.3/④.6 这几条「口径必须写给人看」要**开着弹层**才看得见 ⇒ 用下面这两份。
  const SCOPE_OPEN = { summaryScopeOpen: true, summaryScopePos: { left: 0, top: 0 } };
  const htmlAllScope = renderPage(rowsA, SEL_ALL, statsA, SCOPE_OPEN);
  const htmlNoRunScope = renderPage(rowsA, SEL_ALL, null, SCOPE_OPEN);

  const barAll = summaryBarNumbers(htmlAll);
  const barNone = summaryBarNumbers(htmlNone);
  const barAlpha = summaryBarNumbers(htmlAlpha);

  const listToolCount = toolRowsIn(htmlAll).length;   // 实时列表里的工具总数
  const liveToolNames = groupsA.flatMap((g) => g.names || []);

  /* ═══════════════ ① 统计条与列表口径一致 ═══════════════ */

  console.log('');
  console.log('① 统计条与列表口径一致（统计条读的就是列表那套数据）');

  check(
    '①.1 全选时隐藏的工具数必须归零（用户亲眼见过「全选了却显示隐藏 N 个」）',
    barAll.hiddenTools === '0',
    '0',
    barAll.hiddenTools,
  );

  check(
    '①.2 全选时覆盖率必须是 100.0%',
    barAll.coverage === '100.0%',
    '100.0%',
    barAll.coverage,
  );

  check(
    '①.3 全部不勾时常驻工具数必须是 0',
    barNone.residentTools === '0',
    '0',
    barNone.residentTools,
  );

  check(
    '①.4 全部不勾时覆盖率必须是 0.0%',
    barNone.coverage === '0.0%',
    '0.0%',
    barNone.coverage,
  );

  check(
    `①.5 页头的「已选 N 个工具」必须等于列表里实际勾上的**工具数**（全选时 = ${listToolCount}）`,
    selectedCountFromHtml(htmlAll) === selectedCountFromList(htmlAll)
      && selectedCountFromHtml(htmlAll) === listToolCount,
    `列表里实际勾上 ${selectedCountFromList(htmlAll)} 个工具`,
    `页头药丸显示 ${selectedCountFromHtml(htmlAll)} 个工具`,
  );

  check(
    '①.6 页头的「已选 N 个工具」必须等于列表里实际勾上的**工具数**（只勾 fa-pkg-alpha 组时 = 3）',
    selectedCountFromHtml(htmlAlpha) === selectedCountFromList(htmlAlpha)
      && selectedCountFromHtml(htmlAlpha) === 3,
    `列表里实际勾上 ${selectedCountFromList(htmlAlpha)} 个工具`,
    `页头药丸显示 ${selectedCountFromHtml(htmlAlpha)} 个工具`,
  );

  check(
    '①.7 常驻工具数 + 隐藏工具数必须等于实时列表里的工具总数（8）',
    Number(barAll.residentTools) + Number(barAll.hiddenTools) === listToolCount
      && listToolCount === liveToolNames.length,
    `列表里 ${listToolCount} 个工具`,
    `统计条 ${barAll.residentTools} + ${barAll.hiddenTools}`,
  );

  check(
    '①.8 统计条的调用次数必须来自最近一次统计的快照（不是采集快照）',
    barAlpha.coverage === `${((SNAPSHOT_A_ALPHA / SNAPSHOT_A_TOTAL) * 100).toFixed(1)}%`
      && barAlpha.coverage !== '60.0%',
    `${((SNAPSHOT_A_ALPHA / SNAPSHOT_A_TOTAL) * 100).toFixed(1)}%（快照口径）`,
    `${barAlpha.coverage}（采集快照口径会是 60.0%）`,
  );

  check(
    '①.9 页头的「已选 N 个工具」必须等于列表里实际勾上的**工具数**（只点名 fa-pkg-alpha 组里的一个工具时 = 1）',
    selectedCountFromHtml(htmlPartial) === selectedCountFromList(htmlPartial)
      && selectedCountFromHtml(htmlPartial) === 1,
    `列表里实际勾上 ${selectedCountFromList(htmlPartial)} 个工具`,
    `页头药丸显示 ${selectedCountFromHtml(htmlPartial)} 个工具`,
  );

  /* ═══════════════ ② 算出来的必须画出来 ═══════════════ */

  console.log('');
  console.log('② 算出来的必须画出来（每个组头、每行调用次数都要在渲染结果里）');

  for (const group of groupsA) {
    const label = groupHeaderLabel(group);
    const tag = inputTag(htmlAll, 'group', group.id);
    check(
      `②.1 每一个分组都必须在渲染结果里找到组头（${label}）`,
      !!tag && groupHeaderSpan(htmlAll, label),
      `组头「${label}」`,
      tag ? (groupHeaderSpan(htmlAll, label) ? `组头「${label}」` : '组勾选框在、组头文字不在') : '这个组压根没渲染',
    );
  }

  // ★ 2026-12-07 按包分组：**只有一种**独立工具组（组名固定「独立工具」，组 id = SOLO_GROUP_ID）。
  //   老口径里的「空前缀组」与「独立工具组」已合并成它 ⇒ 原来的两条断言（②.2 / ②.3）
  //   变成了同一条 ⇒ 合成一条**更严**的：组头 + 组勾选框 + 组里的工具**都得在**。
  const soloGroup = groupsA.find((g) => g.solo);
  const soloNames = soloGroup?.names || [];
  const soloToolsRendered = toolRowsIn(htmlAll).filter((r) => soloNames.includes(r.id)).length;
  check(
    '②.2 「独立工具」组必须在渲染结果里出现（组头 + 组勾选框 + 组里的工具都在）',
    !!soloGroup
      && groupHeaderSpan(htmlAll, PAGE_COPY.noPrefixGroupLabel)
      && !!inputTag(htmlAll, 'group', soloGroup.id)
      && soloToolsRendered === soloNames.length,
    `组头「${PAGE_COPY.noPrefixGroupLabel}」+ 组里 ${soloNames.length} 个工具都在`,
    !soloGroup
      ? '数据集里没有独立工具组'
      : `组头${groupHeaderSpan(htmlAll, PAGE_COPY.noPrefixGroupLabel) ? '在' : '不在'}`
        + ` / 组勾选框${inputTag(htmlAll, 'group', soloGroup.id) ? '在' : '不在'}`
        + ` / 工具 ${soloToolsRendered}/${soloNames.length} 个`,
  );

  const rowsRendered = toolRowsIn(htmlAll);
  check(
    '②.4 每一行工具都必须在渲染结果里带上调用次数',
    rowsRendered.length === liveToolNames.length
      && rowsRendered.every((row) => row.calls !== null && row.calls !== ''),
    `${liveToolNames.length} 行，每行都有调用次数`,
    `${rowsRendered.length} 行，缺次数的：${JSON.stringify(rowsRendered.filter((r) => !r.calls).map((r) => r.id))}`,
  );

  // ★★ 2026-12-10（用户报「点统计后常驻页每个包的调用次数不变」的回归门）：
  //   次数来源 = **最近一次统计结果**（带着用户选的窗口），不是行数据里那份整表累加。
  const statsTopCalls = new Map((statsA?.top || []).map((it) => [String(it.name), Number(it.calls) || 0]));
  const badCalls = [];
  for (const row of rowsRendered) {
    const expected = `${(statsTopCalls.get(row.id) || 0).toLocaleString('zh-CN')} ${PAGE_COPY.timesUnit}`;
    if (row.calls !== expected) badCalls.push(`${row.id}: 期望「${expected}」实际「${row.calls}」`);
  }
  check(
    '②.5 每行画出来的调用次数必须跟**最近一次统计结果**一致（点统计就变）',
    badCalls.length === 0,
    '每行都对得上',
    badCalls.join('；') || '都对得上',
  );

  // ★★ 2026-12-10：补一条退化断言 —— 还没跑过统计（statsResult = null）时，
  //   次数要退回行数据那份（不许全 0、不许崩）。比原来只测一条更严。
  const rowsNoRun = toolRowsIn(htmlNoRun);
  const badNoRun = [];
  for (const row of rowsNoRun) {
    const expected = `${(Number(ROWS_A.toolCalls[row.id]) || 0).toLocaleString('zh-CN')} ${PAGE_COPY.timesUnit}`;
    if (row.calls !== expected) badNoRun.push(`${row.id}: 期望「${expected}」实际「${row.calls}」`);
  }
  check(
    '②.6 没跑过统计时次数退回行数据那份（不许全 0 / 不许崩）',
    rowsNoRun.length > 0 && badNoRun.length === 0,
    `${rowsNoRun.length} 行都对得上`,
    badNoRun.join('；') || `一行都没渲染出来（${rowsNoRun.length} 行）`,
  );

  /* ═══════════════ ③ 两种数据不许混 ═══════════════ */

  console.log('');
  console.log('③ 两种数据不许混（统计表 = 快照；勾选列表 = 实时）');

  const rowsB = buildLiveRows();
  const statsB = computeStats(SNAPSHOT_B, STATS_DAYS);
  const htmlB = renderPage(rowsB, SEL_ALL, statsB);
  const barB = summaryBarNumbers(htmlB);
  const listNamesB = toolRowsIn(htmlB).map((r) => r.id);
  const tableB = statsTableRows(htmlB);

  check(
    '③.1 统计表必须来自统计快照（点「统计」那一刻的账，一行不多一行不少）',
    tableB.length === statsB.top.length
      && tableB.every((row, i) => row.name === statsB.top[i].name
        && row.calls === statsB.top[i].calls.toLocaleString('zh-CN')),
    `${statsB.top.length} 行：${statsB.top.map((t) => t.name).join('、')}`,
    `${tableB.length} 行：${tableB.map((t) => t.name).join('、') || '（空）'}`,
  );

  check(
    '③.2 统计表必须来自统计快照（快照里有、实时列表里已没有的工具照样在表里）',
    tableB.some((row) => row.name === GHOST_TOOL),
    `统计表里有「${GHOST_TOOL}」`,
    tableB.some((row) => row.name === GHOST_TOOL) ? '有' : '没有',
  );

  check(
    '③.3 勾选列表必须来自实时工具表（关掉的插件的工具不该出现在列表里）',
    !listNamesB.includes(GHOST_TOOL),
    `列表里没有「${GHOST_TOOL}」`,
    listNamesB.includes(GHOST_TOOL) ? `列表里混进了「${GHOST_TOOL}」` : '没有',
  );

  check(
    '③.4 勾选列表必须来自实时工具表（活着的工具都得在列表里）',
    LIVE_TOOLS.every((name) => listNamesB.includes(name)),
    `列表里有 ${LIVE_TOOLS.join('、')}`,
    `列表里是 ${listNamesB.join('、')}`,
  );

  check(
    '③.5 快照里有、实时列表里已没有的工具不计入「隐藏」（全选时隐藏仍然是 0）',
    barB.hiddenTools === '0',
    '0',
    barB.hiddenTools,
  );

  check(
    '③.6 统计条的常驻+隐藏必须等于实时列表里的工具总数（不把快照里的历史工具算进去）',
    Number(barB.residentTools) + Number(barB.hiddenTools) === listNamesB.length,
    `列表里 ${listNamesB.length} 个工具`,
    `统计条 ${barB.residentTools} + ${barB.hiddenTools}`,
  );

  /* ═══════════════ ④ 口径必须写给人看 ═══════════════ */

  console.log('');
  console.log('④ 口径必须写给人看（这些数是哪来的，页面上必须写清楚）');

  const snapshotAtRe = new RegExp(`用你上次\\s*${SNAPSHOT_AT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);

  check(
    '④.1 页面必须写清统计范围（哪次统计 / 什么时间窗）',
    /近\s*5\s*天/.test(htmlAllScope),
    '「近 5 天」',
    /近\s*5\s*天/.test(htmlAllScope) ? '在' : '不在',
  );

  check(
    '④.2 页面必须写清快照时间',
    snapshotAtRe.test(htmlAllScope),
    `「用你上次 ${SNAPSHOT_AT}」`,
    snapshotAtRe.test(htmlAllScope) ? '在' : '不在',
  );

  check(
    '④.3 页面必须写清「已排除多少个已下线工具」',
    /已排除/.test(htmlAllScope) && /个已下线工具/.test(htmlAllScope),
    '有一句说明「已排除 N 个已下线工具」',
    /已排除/.test(htmlAllScope) && /个已下线工具/.test(htmlAllScope) ? '有' : '没有',
  );

  check(
    '④.4 页面必须写清「关掉插件后工具会从列表消失」',
    /关掉插件后[^。]{0,30}会从列表里消失/.test(htmlAll),
    '有一句说明「关掉插件后，它的工具会从列表里消失」',
    /关掉插件后[^。]{0,30}会从列表里消失/.test(htmlAll) ? '有' : '没有',
  );

  check(
    '④.5 页面必须写清勾选状态是实时的',
    /勾选状态是实时的/.test(htmlAll),
    '有一句说明「勾选状态是实时的」',
    /勾选状态是实时的/.test(htmlAll) ? '有' : '没有',
  );

  check(
    '④.6 还没点过统计时，页面必须说清调用数的来源是**工具调用统计表**（不是采集快照）',
    /还没统计过/.test(htmlNoRunScope) && /工具调用统计表/.test(htmlNoRunScope)
      && !/采集快照/.test(htmlNoRunScope),
    '有一句说明「还没统计过……工具调用统计表」，且不再提采集快照',
    `还没统计过:${/还没统计过/.test(htmlNoRunScope)} / 工具调用统计表:${/工具调用统计表/.test(htmlNoRunScope)}`
      + ` / 采集快照:${/采集快照/.test(htmlNoRunScope) ? '还在（不对）' : '不在'}`,
  );

  check(
    '④.7 还没点过统计时，统计条也必须算得对（全选时隐藏仍然是 0）',
    summaryBarNumbers(htmlNoRun).hiddenTools === '0',
    '0',
    summaryBarNumbers(htmlNoRun).hiddenTools,
  );

  // ★★ 2026-12-08（task-39，t1 改完设置页之后）：统计页的口径备注**合成了一条**
  //   （原来那几条说的是同一件事）⇒ 这一条同时说清两件事：
  //   ① 每天 0 点后才统计**前一天**的数据、**不含当天**；
  //   ② 选几天 = 显示**从昨天往前数**几天（跟按天窗口的口径一致）。
  //   ★ **逐字钉死**：这句话是用户拍板的口径，改一个字都要有人拍板。
  const STATS_DAILY_NOTE = '每天 0 点后才会统计前一天的数据，不含当天数据。你选几天，就显示从昨天往前数几天的数据。';
  // ★ t1 删掉的那几条旧备注 —— **一个字都不许再出现在页面上**。
  //   ★ 2026-12-08（t12，队长拍板 O1）：「实际只有 N 天的数据，先按 N 天显示。」
  //     那一条**被队长拍板恢复了**（但它占的是 .stats-hint 小提示位，不是备注位）
  //     ⇒ 它不再算「被删掉的旧备注」⇒ 不在这份清单里。
  const REMOVED_NOTES = [
    '每天 0 点后才可以统计前一天的数据',   // 老 statsSnapshotNote（口径说明）
    '下面显示的是采集快照',                 // 老 statsNoRunNote
    '数据每天更新一次',                     // 老 statsDailyNote
    '从今天往前数',                         // 老口径窗口（现在是「从昨天往前数」）
    '今天还没有统计结果',                   // 老 statsDailyTodayMissing
  ];

  // ★ 2026-12-08（t12，队长拍板 F1）：那条口径备注**只有有按天明细时才画**
  //   （没有明细 ⇒「选几天就显示几天」不成立 ⇒ 一条备注都不许有）
  //   ⇒ 两种页面**各测一次**：有明细 ⇒ 备注逐字在；没明细 ⇒ 一条备注都没有。
  const htmlDaily = renderPage(rowsA, SEL_ALL, statsA, { statsDaily: fakeDailySnapshot() });
  const htmlAggregate = renderPage(rowsA, SEL_ALL, statsA, {
    statsAggregate: true,
    statsAggregateDays: STATS_DAYS,
  });

  check(
    '④.8 **有按天明细时**，统计面板的那条备注必须逐字等于新文案（含「不含当天」「从昨天往前数」）',
    htmlDaily.includes(STATS_DAILY_NOTE),
    `「${STATS_DAILY_NOTE}」`,
    htmlDaily.includes(STATS_DAILY_NOTE) ? '在' : '不在',
  );

  const statsNoteCount = (html) => (html.match(/class="stats-note/g) || []).length;
  const noteCountAll = statsNoteCount(htmlAll);
  const noteCountAggregate = statsNoteCount(htmlAggregate);

  // ★★ 2026-12-10（t14）：按天表成了**唯一**数据源 ⇒ 「你选几天就显示几天」这句
  //   在**任何**页面状态下都成立 ⇒ 那一条备注**永远画**（不再分「有明细 / 汇总模式」）。
  check(
    '④.9 没有点过统计时，统计面板**照旧**有那一条口径备注（按天表是唯一数据源 ⇒ 这句话永远成立）',
    noteCountAll === 1 && noteCountAggregate === 1,
    '1 条 .stats-note（没点过统计 / 传了旧的汇总状态，都是 1 条）',
    `普通模式 ${noteCountAll} 条 / 汇总模式 ${noteCountAggregate} 条`,
  );

  const stillOld = REMOVED_NOTES.filter((t) => htmlAll.includes(t) || htmlDaily.includes(t));

  check(
    '④.10 t1 删掉的那几条旧备注**不许**再出现在页面上',
    stillOld.length === 0,
    `${REMOVED_NOTES.length} 条旧备注全都不在`,
    stillOld.join(' | ') || '（都不在）',
  );

  check(
    '④.11 **有按天明细时**，统计面板**恰好那一条备注**（别的提示一律是 .stats-hint）',
    statsNoteCount(htmlDaily) === 1,
    '1 条 .stats-note',
    `${statsNoteCount(htmlDaily)} 条`,
  );

  /* ═══════════════ ⑤ 点一下必须真的取消（通配态不许把它加回来） ═══════════════ */

  console.log('');
  console.log('⑤ 点一下必须真的取消（「全部勾选」状态下取消一个工具，框必须真的变成未勾选）');

  // ★ 数据集 A（按**插件包**分组）里的三个组：
  //   fa-pkg-alpha（alpha_one/alpha_two/alpha_three）· fa-pkg-beta（beta_one/beta_two）
  //   ·「独立工具」组（gamma_one/noPrefixOne/noPrefixTwo —— **认不出归属**的那一批）
  //   「独立工具」组是**点名式组** —— 全选时它们是**逐个点名**加回来的（不靠包名）。
  //   ⇒ 取消它们里面的某一个时，必须把「全部勾选」这个通配关掉，否则它立刻被加回来
  //     （真机表现：点了没反应，框还是勾着的 —— task-44 修的就是这个）。
  const NO_PREFIX_TOOL = 'noPrefixOne';
  const NO_PREFIX_SIBLING = 'noPrefixTwo';
  const SOLO_TOOL = 'gamma_one';
  const PREFIX_TOOL = 'alpha_one';
  const PREFIX_SIBLINGS = ['alpha_two', 'alpha_three'];
  // ★ 另一个**包组**里的工具（取消整个「独立工具」组时，它必须不受影响）。
  const OTHER_GROUP_TOOL = 'beta_one';
  const soloGroupA = groupsA.find((g) => g.solo);

  // ── 全选态 + 取消一个**无前缀**的工具 ──
  const afterNoPrefixOff = toggleSelection(SEL_ALL, { kind: 'group-tool', id: NO_PREFIX_TOOL }, false, rowsA);
  const matNoPrefixOff = materializeSelection(rowsA, afterNoPrefixOff);
  const htmlNoPrefixOff = renderPage(rowsA, afterNoPrefixOff, statsA);
  const tagNoPrefixOff = inputTag(htmlNoPrefixOff, 'group-tool', NO_PREFIX_TOOL);

  check(
    '⑤.1 全选态取消一个无前缀的工具 ⇒ 它的勾选框必须真的变成未勾选（真机：点了没反应，框还是勾着的）',
    !!tagNoPrefixOff && !isChecked(tagNoPrefixOff),
    '未勾选',
    tagNoPrefixOff ? (isChecked(tagNoPrefixOff) ? '还是勾着的' : '未勾选') : '这一行压根没渲染',
  );
  check(
    '⑤.2 全选态取消一个无前缀的工具 ⇒ 它不许再被「全部勾选」的通配加回来（不许再常驻）',
    !toolIsResident(NO_PREFIX_TOOL, matNoPrefixOff, rowsA),
    '不常驻',
    toolIsResident(NO_PREFIX_TOOL, matNoPrefixOff, rowsA) ? '还是常驻' : '不常驻',
  );
  check(
    '⑤.3 全选态取消一个无前缀的工具 ⇒ 同一组里其余工具仍常驻（不许连坐）',
    toolIsResident(NO_PREFIX_SIBLING, matNoPrefixOff, rowsA),
    '仍常驻',
    toolIsResident(NO_PREFIX_SIBLING, matNoPrefixOff, rowsA) ? '仍常驻' : '跟着丢了',
  );
  const cfgNoPrefixOff = selectionToConfig(afterNoPrefixOff);
  check(
    '⑤.4 保存后读回配置 ⇒ 被取消的那个工具不在常驻名单里（同组其余还在）',
    !isResident(NO_PREFIX_TOOL, cfgNoPrefixOff) && isResident(NO_PREFIX_SIBLING, cfgNoPrefixOff),
    `被取消的不常驻 / ${NO_PREFIX_SIBLING} 仍常驻`,
    `isResident(${NO_PREFIX_TOOL})=${isResident(NO_PREFIX_TOOL, cfgNoPrefixOff)}`
      + ` / isResident(${NO_PREFIX_SIBLING})=${isResident(NO_PREFIX_SIBLING, cfgNoPrefixOff)}`,
  );

  // ── 全选态 + 取消一个**有前缀组**里的工具（task-42 的行为不许被破坏）──
  const afterPrefixOff = toggleSelection(SEL_ALL, { kind: 'group-tool', id: PREFIX_TOOL }, false, rowsA);
  const matPrefixOff = materializeSelection(rowsA, afterPrefixOff);
  const cfgPrefixOff = selectionToConfig(afterPrefixOff);

  check(
    '⑤.5 全选态取消一个有前缀组里的工具 ⇒ 它不许再常驻',
    !toolIsResident(PREFIX_TOOL, matPrefixOff, rowsA),
    '不常驻',
    toolIsResident(PREFIX_TOOL, matPrefixOff, rowsA) ? '还是常驻' : '不常驻',
  );
  check(
    '⑤.6 全选态取消一个有前缀组里的工具 ⇒ 同组其余工具仍常驻（不许整组被取消）',
    PREFIX_SIBLINGS.every((n) => toolIsResident(n, matPrefixOff, rowsA)),
    `同组其余（${PREFIX_SIBLINGS.join('、')}）都仍常驻`,
    PREFIX_SIBLINGS.filter((n) => !toolIsResident(n, matPrefixOff, rowsA)).join('、') || '都仍常驻',
  );
  check(
    '⑤.7 保存后读回配置 ⇒ 被取消的有前缀工具不在常驻名单里，同组其余还在',
    !isResident(PREFIX_TOOL, cfgPrefixOff) && PREFIX_SIBLINGS.every((n) => isResident(n, cfgPrefixOff)),
    `被取消的不常驻 / 同组其余都常驻`,
    `isResident(${PREFIX_TOOL})=${isResident(PREFIX_TOOL, cfgPrefixOff)}`
      + ` / ${PREFIX_SIBLINGS.map((n) => `isResident(${n})=${isResident(n, cfgPrefixOff)}`).join(' ')}`,
  );

  // ── 全选态 + 取消**整个独立工具组**（组勾选框；同一个根因）──
  const afterSoloGroupOff = toggleSelection(SEL_ALL, soloGroupA, false, rowsA);
  const matSoloOff = materializeSelection(rowsA, afterSoloGroupOff);

  check(
    '⑤.8 全选态取消整个独立工具组 ⇒ 组里的工具不许再常驻（组勾选框点了没反应就是这里）',
    !toolIsResident(SOLO_TOOL, matSoloOff, rowsA),
    '不常驻',
    toolIsResident(SOLO_TOOL, matSoloOff, rowsA) ? '还是常驻' : '不常驻',
  );
  check(
    '⑤.9 全选态取消整个独立工具组 ⇒ 别的组不受影响（不许整片清空）',
    toolIsResident(PREFIX_TOOL, matSoloOff, rowsA) && toolIsResident(OTHER_GROUP_TOOL, matSoloOff, rowsA),
    '别的组仍常驻',
    `isResident(${PREFIX_TOOL})=${toolIsResident(PREFIX_TOOL, matSoloOff, rowsA)}`
      + ` / isResident(${OTHER_GROUP_TOOL})=${toolIsResident(OTHER_GROUP_TOOL, matSoloOff, rowsA)}`,
  );

  // ── 点名态（非通配）下的取消照旧生效（这次改动不许破坏它）──
  // ★ packages 里装的是**包名**（2026-12-07 按包分组），tools 里是点名的工具名。
  const SEL_NAMED = { packages: ['fa-pkg-alpha'], tools: ['noPrefixTwo'], allPackages: false, allTools: false };
  const afterNamedOff = toggleSelection(SEL_NAMED, { kind: 'group-tool', id: NO_PREFIX_SIBLING }, false, rowsA);
  const matNamedOff = materializeSelection(rowsA, afterNamedOff);

  check(
    '⑤.10 点名态（非通配）取消一个无前缀的工具 ⇒ 照旧生效（这次改动不许破坏它）',
    !toolIsResident(NO_PREFIX_SIBLING, matNamedOff, rowsA) && toolIsResident(PREFIX_TOOL, matNamedOff, rowsA),
    `被取消的不常驻 / ${PREFIX_TOOL} 仍常驻`,
    `isResident(${NO_PREFIX_SIBLING})=${toolIsResident(NO_PREFIX_SIBLING, matNamedOff, rowsA)}`
      + ` / isResident(${PREFIX_TOOL})=${toolIsResident(PREFIX_TOOL, matNamedOff, rowsA)}`,
  );

  // ── 本插件自己的 tool_ 组仍然锁死 ──
  const ROWS_LOCK = {
    ...ROWS_A,
    tools: [{
      kind: 'tool', id: 'tool_visibility_list', title: 'tool_visibility_list', sub: '',
      tools: ['tool_visibility_list'], calls: 1, locked: true,
    }],
    toolCalls: { ...ROWS_A.toolCalls, tool_visibility_list: 1 },
  };
  const rowsLock = { ...ROWS_LOCK, groups: buildGroups(ROWS_LOCK) };
  const tagLock = inputTag(renderPage(rowsLock, SEL_ALL, statsA), 'group-tool', 'tool_visibility_list');

  check(
    '⑤.11 tool_ 锁定组的勾选框仍然禁用（点不动）',
    !!tagLock && /\sdisabled/.test(tagLock),
    '带 disabled',
    tagLock ? (/\sdisabled/.test(tagLock) ? '带 disabled' : '没带 disabled') : '这一行压根没渲染',
  );

  /* ═══════════════ ⑥ 老配置（存的是包名）下取消 ⇒ 宿主侧必须真的不常驻 ═══════════════ */

  console.log('');
  console.log('⑥ 老配置（residentPackages 装的是**包名**）下取消一个工具 ⇒ 宿主侧必须真的不常驻');

  // ★ 数据集 E：配置里存着**包名**的那个包（'fa-pkg-plain'）。
  //   ★ 2026-12-07：判定层 resolveResidentSelection 把「**不以 `_` 结尾的条目**」当**老包名**
  //     （legacyPackages：原样保留 + 换算成包名）⇒ 这一组测的就是那条路：
  //     取消一个工具时，那个老包名必须被摘掉，同包其余工具逐个点名保留（不许连坐）。
  //   plainTool    = **无前缀**的工具（这次被取消的那个）
  //   plainSibling = 同包同组的另一个无前缀工具（不许连坐）
  //   alpha_one    = 同包的**有前缀**工具（对照组：前缀那一路早就是好的）
  //   alpha_two    = 同包的另一个有前缀工具
  const ROWS_E = {
    packages: [
      {
        kind: 'package', id: 'fa-pkg-plain', title: 'fa-pkg-plain', sub: 'fa-pkg-plain',
        tools: ['plainTool', 'plainSibling', 'alpha_one', 'alpha_two'], calls: 30, locked: false,
      },
    ],
    tools: [],
    anomalies: [],
    toolCalls: { plainTool: 12, plainSibling: 6, alpha_one: 8, alpha_two: 4 },
    toolOwners: {
      plainTool: 'fa-pkg-plain', plainSibling: 'fa-pkg-plain',
      alpha_one: 'fa-pkg-plain', alpha_two: 'fa-pkg-plain',
    },
    balance: null,
    hasStats: true,
  };
  const rowsE = { ...ROWS_E, groups: buildGroups(ROWS_E) };
  // 宿主侧读配置时带的归属数据（②b 老包名兜底档靠它才认得出「这个工具归那个包」）。
  const RUNTIME_E = {
    tools: { ...ROWS_E.toolOwners },
    hostToolNames: ['plainTool', 'plainSibling', 'alpha_one', 'alpha_two'],
  };
  const hostCfgE = (cfg) => ({ ...cfg, runtime: RUNTIME_E });
  // ★ 老配置：residentPackages 里装的是**包名**（不是前缀）。
  const OLD_CFG_E = { residentPackages: ['fa-pkg-plain'] };
  // 页面侧读这份老配置：归属数据不在手上 ⇒ 读出来只剩那个老包名
  //   （这就是验收者那次看到的读数：packages=["fa-pkg-plain"]）。
  setRuntimeOwnership(null);
  const selLegacyE = selectionFromConfig(OLD_CFG_E);

  const afterLegacyOff = toggleSelection(selLegacyE, { kind: 'group-tool', id: 'plainTool' }, false, rowsE);
  const matLegacyOff = materializeSelection(rowsE, afterLegacyOff);
  const cfgLegacyOff = selectionToConfig(afterLegacyOff);

  check(
    '⑥.1 老包名配置下取消一个无前缀的工具 ⇒ 页面侧它不许再常驻（框必须真的变成未勾选）',
    !toolIsResident('plainTool', matLegacyOff, rowsE),
    '不常驻',
    toolIsResident('plainTool', matLegacyOff, rowsE) ? '还是常驻' : '不常驻',
  );
  check(
    '⑥.2 老包名配置下取消一个无前缀的工具 ⇒ 宿主侧读回配置后它不许再常驻（老用户点了取消必须真生效）',
    !isResident('plainTool', hostCfgE(cfgLegacyOff)),
    '不常驻',
    isResident('plainTool', hostCfgE(cfgLegacyOff)) ? '还是常驻' : '不常驻',
  );
  check(
    '⑥.3 老包名配置下取消一个无前缀的工具 ⇒ 写回的配置里那个工具进了**收起名单**（取消真的落到了配置上）',
    (cfgLegacyOff.hiddenTools || []).includes('plainTool'),
    '含 plainTool',
    JSON.stringify(cfgLegacyOff.hiddenTools),
  );
  check(
    '⑥.4 老包名配置下取消一个无前缀的工具 ⇒ 同包**其余**工具仍常驻（不许连坐）',
    isResident('plainSibling', hostCfgE(cfgLegacyOff)),
    '仍常驻',
    isResident('plainSibling', hostCfgE(cfgLegacyOff)) ? '仍常驻' : '跟着丢了',
  );

  // ── 对照组：老包名配置下取消**有前缀**的工具（那一路早就是好的，不许被改坏）──
  const cfgLegacyPrefix = selectionToConfig(
    toggleSelection(selLegacyE, { kind: 'group-tool', id: 'alpha_one' }, false, rowsE),
  );
  check(
    '⑥.5 对照组：老包名配置下取消一个**有前缀**的工具 ⇒ 宿主侧它不许再常驻（那一路早就是好的）',
    !isResident('alpha_one', hostCfgE(cfgLegacyPrefix)),
    '不常驻',
    isResident('alpha_one', hostCfgE(cfgLegacyPrefix)) ? '还是常驻' : '不常驻',
  );
  check(
    '⑥.6 对照组：老包名配置下取消一个**有前缀**的工具 ⇒ 它同前缀的兄弟仍常驻（不许整组被取消）',
    isResident('alpha_two', hostCfgE(cfgLegacyPrefix)),
    '仍常驻',
    isResident('alpha_two', hostCfgE(cfgLegacyPrefix)) ? '仍常驻' : '跟着丢了',
  );

  // ── 整组取消（老包名配置下）也要真生效（组勾选框也是同一个根因）──
  //   ★ 2026-12-07 按包分组：ROWS_E 里 4 个工具都归 'fa-pkg-plain' ⇒ 只有**一个包组**
  //     （老口径里那个「空前缀组」已经不存在了）⇒ 「取消整组」= 取消这个**包组**。
  const packageGroupE = rowsE.groups.find((g) => !g.solo);
  const groupNamesE = packageGroupE?.names || [];
  const cfgLegacyGroup = selectionToConfig(
    toggleSelection(selLegacyE, { kind: 'group', ...packageGroupE }, false, rowsE),
  );
  const stillResidentE = groupNamesE.filter((n) => isResident(n, hostCfgE(cfgLegacyGroup)));
  check(
    '⑥.7 老包名配置下取消**整组** ⇒ 宿主侧组里的工具都不常驻（组勾选框点了没反应也是这里）',
    groupNamesE.length > 0 && stillResidentE.length === 0,
    '都不常驻',
    groupNamesE.length === 0 ? '数据集里没有包组' : (stillResidentE.join('、') || '都不常驻'),
  );

  // ── 「什么都不动」不许改用户的配置（不许偷偷改用户存过的东西）──
  // ★ 收起名单口径（2026-12-07 task-25）：写回的是**收起名单**（工具名数组），
  //   老那两份名单（residentPackages / residentTools）**不再写回**
  //   ⇒ 「老包名原样留着」在新模型里没法照抄（那个键压根不再写）。
  //   这条断言的**意图**是「不许偷偷改用户存过的东西」⇒ 改写成：
  //   **保存前后读出来的常驻集合必须一模一样**（收起的工具一个不多、一个不少）。
  const cfgUntouched = selectionToConfig(selLegacyE);
  const residentBeforeE = [...materializeSelection(rowsE, selLegacyE).tools].sort();
  const residentAfterE = [...materializeSelection(rowsE, selectionFromConfig(cfgUntouched)).tools].sort();
  check(
    '⑥.8 打开页面什么都不动就保存 ⇒ 常驻的工具一个都没变（不许偷偷改用户存过的东西）',
    JSON.stringify(residentBeforeE) === JSON.stringify(residentAfterE),
    `常驻集合不变（${residentBeforeE.length} 个：${residentBeforeE.join('、')}）`,
    `保存前=${JSON.stringify(residentBeforeE)} 保存后=${JSON.stringify(residentAfterE)}`,
  );

  /* ═══════════════ ⑦ 「不可取消」那一组：只算**判定层**给的那份（t28） ═══════════════ */

  console.log('');
  console.log('⑦ 「不可取消」组只算**判定层**给的那份「宿主不让收」（页面不再自己相减）');

  /*
   * ★★★ 2026-12-13（t28）：这一段的判据**换了**。
   *   以前：页面自己算「(页面列出的工具 ∩ 宿主本轮工具表) − 宿主说可收的」
   *     —— 那两份名单**不同源**（页面列出的 = runtime+live+persisted 并集；
   *     可收的 = 注入的那份）⇒ 差集被撑大 ⇒ 真机上 12 个工具被误标成「DSH 不让藏」
   *     （＋锁死 3 个＝用户看到的 15/36）。
   *   现在：**判据只有一份** —— 判定层（lib/index.js 的 judgedUnrestrictableNames）
   *     算出来的那份逐名名单，与可收名单**同一次计算、同一个作用域**。
   *   ⇒ 下面的夹具改成「判定层给了哪几个」；页面若还相减，本段会红。
   */

  /** 「不可取消」组里的工具（按**组头那一句**找，不是按工具名）。 */
  function lockedGroupToolIds(html) {
    for (const section of groupSections(html)) {
      if (section.section.includes(`<span class="pkg-name group-prefix">${PAGE_COPY.lockedGroupLabel}</span>`)) {
        return toolCheckboxesIn(section.section).map((t) => t.id);
      }
    }
    return [];
  }

  const HIST_TOOL = 'hist_tool';                 // 归属表里有，**宿主本轮没注册**（历史/已下线）
  const HOST_KEEP_TOOL = 'host_keep_tool';       // 宿主本轮注册了，但宿主说**收不掉**
  const PLAIN_TOOL = 'plain_tool';               // 宿主本轮注册了，且宿主说**可收**
  const LOCKED_THREE = ['tool_visibility_list', 'tool_visibility_invoke', 'ask_user_question'];

  /**
   * ★ 夹具用**手写的 rows**（不走 buildRows）：buildRows 的名单口径 = 宿主本轮工具表
   *   ⇒ 用它造不出「归属表里有、宿主本轮工具表里没有」的工具（那正是本单要验的那一种）。
   */
  const ROWS_LOCKED = {
    packages: [
      {
        kind: 'package', id: 'fa-pkg-alpha', title: 'fa-pkg-alpha', sub: 'fa-pkg-alpha',
        tools: [HIST_TOOL, HOST_KEEP_TOOL, PLAIN_TOOL, ...LOCKED_THREE], calls: 20, locked: false,
      },
    ],
    tools: [],
    anomalies: [],
    toolCalls: {
      [HIST_TOOL]: 5, [HOST_KEEP_TOOL]: 7, [PLAIN_TOOL]: 3,
      tool_visibility_list: 2, tool_visibility_invoke: 2, ask_user_question: 1,
    },
    toolOwners: {
      [HIST_TOOL]: 'fa-pkg-alpha', [HOST_KEEP_TOOL]: 'fa-pkg-alpha', [PLAIN_TOOL]: 'fa-pkg-alpha',
      tool_visibility_list: 'fa-pkg-alpha', tool_visibility_invoke: 'fa-pkg-alpha',
      ask_user_question: 'fa-pkg-alpha',
    },
    balance: null,
    hasStats: true,
  };
  const rowsLocked = { ...ROWS_LOCKED, groups: buildGroups(ROWS_LOCKED) };

  // ① 宿主本轮真的注册了的工具表（**历史那个不在里面**）。
  const hostNow = [HOST_KEEP_TOOL, PLAIN_TOOL, ...LOCKED_THREE];
  setRuntimeOwnership({
    tools: { ...ROWS_LOCKED.toolOwners },
    hostToolNames: [...hostNow],
  });
  const htmlLocked = renderPage(rowsLocked, SEL_ALL, statsA, {
    // ★ 2026-12-13（t28）：**判定层**给的那份（不是「页面列出的 − 可被收的」）。
    unrestrictableNames: [HOST_KEEP_TOOL],
  });
  const lockedIds = lockedGroupToolIds(htmlLocked);

  check(
    '⑦.1 归属表里有、但**宿主本轮工具表里没有**的历史工具 ⇒ 不许算「收不掉」（不进「不可取消」组）',
    !lockedIds.includes(HIST_TOOL),
    `「不可取消」组里没有 ${HIST_TOOL}`,
    `组里：${lockedIds.join('、') || '（空）'}`,
  );
  check(
    '⑦.2 锁名单那 3 个（tool_visibility_list / tool_visibility_invoke / ask_user_question）仍在「不可取消」组里',
    LOCKED_THREE.every((name) => lockedIds.includes(name)),
    `组里有 ${LOCKED_THREE.join('、')}`,
    `组里：${lockedIds.join('、') || '（空）'}`,
  );
  check(
    '⑦.3 宿主本轮**真的注册**、且宿主说收不掉的工具 ⇒ 仍算「不可取消」（正常行为没被放宽）',
    lockedIds.includes(HOST_KEEP_TOOL),
    `组里有 ${HOST_KEEP_TOOL}`,
    `组里：${lockedIds.join('、') || '（空）'}`,
  );
  check(
    '⑦.4 宿主说**可收**的工具不进「不可取消」组（别把它算进去）',
    !lockedIds.includes(PLAIN_TOOL),
    `组里没有 ${PLAIN_TOOL}`,
    `组里：${lockedIds.join('、') || '（空）'}`,
  );

  /* ── ⑦-附 ① 输入合法性守卫：被判「收不掉」的名字必须**在判定层那份名单里** ── */

  /*
   * ★★★ 2026-12-13（t28）：这条守卫的**判据换了**。
   *   以前守的是「被判收不掉的每个名字都在宿主本轮工具表里」（防历史工具混进来）。
   *   现在**判据只有一份**（判定层给的那份名单）⇒ 守的是：
   *   **组里每一个名字，要么在判定层那份名单里，要么是锁名单那几个**
   *   —— 一个都不许是页面自己算出来的（相减那份实现已删干净）。
   */
  const judgedNames = [HOST_KEEP_TOOL];
  const illegalIds = lockedIds.filter((id) => !judgedNames.includes(id) && !LOCKED_THREE.includes(id));
  check(
    '⑦.6 输入合法性：被判「收不掉」的每个工具都必须**在判定层那份名单里**（或锁名单那几个）',
    illegalIds.length === 0,
    '一个来路不明的名字都不许混进来',
    illegalIds.length
      ? `这些既不在判定层名单里、也不是锁名单：${illegalIds.join('、')}`
      : `组里 ${lockedIds.length} 个：判定层 ${judgedNames.length} 个 + 锁名单 ${LOCKED_THREE.length} 个`,
  );

  // ⑤ 判定层那份名单**没拿到**（null）⇒ **不判「收不掉」**（与 isRemovedTool 同一条原则：
  //   「判不出来就不指控」—— 判不出「宿主不让收哪些」时，任何「收不掉」都是瞎猜）。
  setRuntimeOwnership({ tools: { ...ROWS_LOCKED.toolOwners }, hostToolNames: [] });
  const htmlNoTable = renderPage(rowsLocked, SEL_ALL, statsA, { unrestrictableNames: null });
  const lockedIdsNoTable = lockedGroupToolIds(htmlNoTable);
  setRuntimeOwnership(null);   // 归属表是全局槽位 ⇒ 用完立刻还原，不给后面的断言留残留
  check(
    '⑦.5 判定层那份名单没拿到 ⇒ **不判「收不掉」**：组里恰好只有锁名单那 3 个（一个猜出来的名字都不许有）',
    lockedIdsNoTable.length === LOCKED_THREE.length
      && LOCKED_THREE.every((name) => lockedIdsNoTable.includes(name)),
    `组里恰好是 ${LOCKED_THREE.join('、')}`,
    `组里：${lockedIdsNoTable.join('、') || '（空）'}`,
  );

  /* ═══════════════ ⑧ 真实快照回归（读磁盘上真实的工具表，t44） ═══════════════ */

  /*
   * ★ 2026-12-08（t44）：上面那些断言的夹具都是**自己造**的 ⇒ 天生自洽
   *   （列出的工具与可收名单配套造 ⇒ 口径错配看不出来）。
   *   这一段用**磁盘上真实的那份**：真实的宿主工具表（hostToolNames）+ 真实的历史全集
   *   （knownToolNames）⇒ 把「本次 bug 的形状」原样造一遍，看守卫会不会抓。
   *
   * ★ 快照不存在（别人的机器 / 没跑过插件）⇒ **优雅跳过**，不算失败。
   */

  const dshHome = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
  const realDir = path.join(dshHome, 'storages', 'dsh-tool-visibility');
  const ownershipFile = path.join(realDir, 'tool-ownership.json');
  const runtimeFile = path.join(realDir, 'runtime.json');

  if (!fs.existsSync(ownershipFile)) {
    console.log(`  [过] ⑧ 真实快照不存在（${ownershipFile}）⇒ 真实快照回归跳过`);
  } else {
    let realOwnership = null;
    let realRuntime = null;
    try {
      realOwnership = JSON.parse(fs.readFileSync(ownershipFile, 'utf8'));
    } catch { realOwnership = null; }
    try {
      realRuntime = fs.existsSync(runtimeFile) ? JSON.parse(fs.readFileSync(runtimeFile, 'utf8')) : null;
    } catch { realRuntime = null; }

    const realHostNames = Array.isArray(realOwnership?.hostToolNames)
      ? realOwnership.hostToolNames.filter((n) => typeof n === 'string' && n.trim())
      : [];
    const realKnownNames = Array.isArray(realOwnership?.knownToolNames)
      ? realOwnership.knownToolNames.filter((n) => typeof n === 'string' && n.trim())
      : [];
    const realLocked = Array.isArray(realRuntime?.diagnose?.protectBreakdown?.locked)
      ? realRuntime.diagnose.protectBreakdown.locked.filter((n) => typeof n === 'string' && n.trim())
      : [];

    if (!realHostNames.length) {
      console.log('  [过] ⑧ 真实快照里没有宿主工具表（hostToolNames 为空）⇒ 真实快照回归跳过');
    } else {
      // ★ 页面这一轮**列出来**的工具 = 真实的历史全集（knownToolNames，含已消失的老工具）
      //   —— 这正是本次 bug 的被减数口径。
      const listedReal = [...new Set([...realKnownNames, ...realHostNames])];
      const rowsReal = {
        packages: [
          {
            kind: 'package', id: 'fa-pkg-real', title: 'fa-pkg-real', sub: 'fa-pkg-real',
            tools: listedReal, calls: 0, locked: false,
          },
        ],
        tools: [],
        anomalies: [],
        toolCalls: {},
        toolOwners: {},
        balance: null,
        hasStats: true,
      };
      const groupsReal = buildGroups(rowsReal);
      // ★ 宿主「可被收」名单这一档取**宿主本轮工具表里除锁名单之外的全部**
      //   （真实世界就是这个样子：宿主允许收起绝大多数工具，只有自己那层不让收）。
      //   ★ 不写死任何工具名（锁名单那 3 个是本来就有的常量）。
      const lockedReal = new Set(realLocked.length ? realLocked : LOCKED_THREE);
      const restrictableReal = realHostNames.filter((n) => !lockedReal.has(n));
      setRuntimeOwnership({
        tools: { ...(realOwnership?.tools || {}) },
        hostToolNames: [...realHostNames],
      });
      const htmlReal = renderPage(
        { ...rowsReal, groups: groupsReal },
        SEL_ALL,
        statsA,
        { restrictableNames: restrictableReal },
      );
      const realGroupIds = lockedGroupToolIds(htmlReal);
      setRuntimeOwnership(null);   // 归属表是全局槽位 ⇒ 用完立刻还原
      const vmReal = buildViewModel({
        rows: { ...rowsReal, groups: groupsReal },
        selection: { hiddenTools: [] },
        restrictableNames: restrictableReal,
      });

      console.log(`      · 真实宿主工具表：${realHostNames.length} 个｜历史全集：${realKnownNames.length} 个｜页面上列出：${listedReal.length} 个`);
      console.log(`      · 真实回归里「不可取消」组：${realGroupIds.length} 个 → ${realGroupIds.join('、') || '（空）'}`);

      check(
        '⑧.1 真实快照回归：「不可取消」组数量 ≤ 12（锁名单 3 个 + 正常收不掉的一小撮；超出即失败）',
        realGroupIds.length <= 12,
        '≤ 12 个',
        `${realGroupIds.length} 个：${realGroupIds.join('、') || '（空）'}`,
      );
      const realTable = new Set(realHostNames);
      const realIllegal = realGroupIds.filter((id) => !realTable.has(id));
      check(
        '⑧.2 真实快照回归：被判「收不掉」的每个名字都在**宿主本轮工具表**里（历史工具一个都不许混进来）',
        realIllegal.length === 0,
        '一个都不在',
        realIllegal.length ? `这些是历史工具，不该被算成收不掉：${realIllegal.join('、')}` : '都在表里',
      );
      check(
        '⑧.3 真实快照回归：锁名单那 3 个一定在「不可取消」组里',
        [...lockedReal].every((name) => realGroupIds.includes(name)),
        `组里有 ${[...lockedReal].join('、')}`,
        `组里：${realGroupIds.join('、') || '（空）'}`,
      );

      // ② 三类（常驻 / 收起 / 收不掉）互斥，且并集 = 当前工具表里的工具数。
      //   ★ 三类都**在当前工具表这个框架里**算（表外的历史工具不算任何一类）。
      const hiddenReal = new Set((vmReal.selection?.hiddenTools || []).map((n) => String(n)));
      const unrestrictableReal = new Set(realGroupIds);
      const residentReal = new Set(realHostNames.filter(
        (n) => !hiddenReal.has(n) && !unrestrictableReal.has(n),
      ));
      const overlapResident = [...residentReal].filter((n) => unrestrictableReal.has(n));
      const overlapHidden = [...hiddenReal].filter((n) => unrestrictableReal.has(n) || residentReal.has(n));
      const unionSize = new Set([...residentReal, ...hiddenReal, ...unrestrictableReal]).size;
      check(
        '⑧.4 真实快照回归：三类（常驻 / 收起 / 收不掉）**互斥**，且并集 = 当前工具表里的工具数',
        overlapResident.length === 0
          && overlapHidden.length === 0
          && unionSize === realHostNames.length,
        `互斥且并集 = ${realHostNames.length}`,
        `常驻∩收不掉：${overlapResident.join('、') || '（无）'}`
        + `｜收起与其余两类重叠：${overlapHidden.join('、') || '（无）'}`
        + `｜并集 = ${unionSize}｜当前工具表 = ${realHostNames.length}`,
      );
    }
  }

  /* ═══════════ ⑨ 文案词条：真身在 locale/*.json，语言由宿主语言服务定，缺键有兜底 ═══════════ */

  console.log('');
  console.log('⑨ 文案词条：真身在 locale/zh.json + locale/en.json，运行时按宿主语言取，缺键有兜底');

  const localeDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'locale');
  const readLocale = (name) => JSON.parse(fs.readFileSync(path.join(localeDir, name), 'utf8'));
  const zhFile = readLocale('zh.json');
  const enFile = readLocale('en.json');
  const zhKeys = Object.keys(zhFile).sort();
  const enKeys = Object.keys(enFile).sort();

  check(
    '⑨.1 两份词条的键**完全一一对应**（少一个 / 多一个都判失败）',
    zhKeys.length > 0 && zhKeys.join('\n') === enKeys.join('\n'),
    `${zhKeys.length} 个键完全一致`,
    `zh ${zhKeys.length} 键 / en ${enKeys.length} 键`,
  );

  const zhMismatch = zhKeys.filter((key) => PAGE_COPY[key] !== zhFile[key]);
  const enMismatch = enKeys.filter((key) => PAGE_COPY_EN[key] !== enFile[key]);
  check(
    '⑨.2 运行时词条表与 locale 文件**逐键逐字相同**（抽取是纯搬家，没改一个字）',
    zhMismatch.length === 0 && enMismatch.length === 0,
    '0 处不同',
    `zh 不同 ${zhMismatch.length} 处 / en 不同 ${enMismatch.length} 处`,
  );

  const badValues = zhKeys.filter((key) => {
    const zh = zhFile[key];
    const en = enFile[key];
    return typeof zh !== 'string' || zh === '' || zh === key
      || typeof en !== 'string' || en === '' || en === key;
  });
  check(
    '⑨.3 没有空值、也没有裸键名（值非空且不等于键名本身）',
    badValues.length === 0,
    '0 个',
    JSON.stringify(badValues.slice(0, 10)),
  );

  const enCtx = { locale: { getLocale: () => ({ locale: 'en-US' }) } };
  const zhCtx = { locale: { getLocale: () => ({ locale: 'zh-CN' }) } };
  check(
    '⑨.4 宿主说英文 ⇒ 页面取英文词条（标题是英文那份，不是代码里写死的）',
    pageCopy(enCtx).title === PAGE_COPY_EN.title && pageCopy(enCtx).title !== PAGE_COPY.title,
    PAGE_COPY_EN.title,
    pageCopy(enCtx).title,
  );
  check(
    '⑨.5 宿主说中文 ⇒ 页面取中文词条',
    pageCopy(zhCtx).title === PAGE_COPY.title,
    PAGE_COPY.title,
    pageCopy(zhCtx).title,
  );

  const brokenCtx = { locale: { getLocale: () => { throw new Error('locale service down'); } } };
  const brokenCopy = pageCopy(brokenCtx);
  const brokenEmpty = zhKeys.filter((key) => typeof brokenCopy[key] !== 'string' || brokenCopy[key] === '');
  check(
    '⑨.6 降级：语言服务抛错 ⇒ 退回内置词条，一个空值都没有（不抛错、不空白）',
    // ★ 2026-12-09：原来还要求 brokenCopy.title === PAGE_COPY.title（必须是中文）。
    //   但设计是「跟随语言、兜底中文」——CI 的浏览器语言是英文，降级到英文词条是**正确行为**，
    //   用「必须中文」当判据会在英文环境下假红。真正要守的是：有值、且不是键名本身。
    brokenEmpty.length === 0
      && typeof brokenCopy.title === 'string'
      && brokenCopy.title.trim().length > 0
      && brokenCopy.title !== 'title',
    '全部有值、且不是裸键名（语言跟随宿主/浏览器，兜底中文）',
    `空值 ${brokenEmpty.length} 个；title=${JSON.stringify(brokenCopy.title).slice(0, 40)}`,
  );
  check(
    '⑨.7 降级：认不出的语言 / 没有语言服务 ⇒ 退回中文默认（copyForLanguage）',
    copyForLanguage('xx').title === PAGE_COPY.title
      && copyForLanguage(undefined).title === PAGE_COPY.title
      && copyForLanguage('en').title === PAGE_COPY_EN.title,
    '未知语言 = 中文，en = 英文',
    `${copyForLanguage('xx').title} / ${copyForLanguage('en').title}`,
  );

  // ★ 原本「某句话写死在代码里」的检查 → 改成「该键在 locale 文件里且值相同」（用户拍板的口径）。
  const settingsSource = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'settings-page.js'),
    'utf8',
  );
  check(
    '⑨.8 文案不在代码里：PAGE_COPY 只剩导入（没有对象字面量），句子在 locale/zh.json 里逐字有',
    !/export const PAGE_COPY = Object\.freeze\(\{\s*\n/.test(settingsSource)
      && settingsSource.includes('export const PAGE_COPY = Object.freeze({ ...ZH_DICTIONARY });')
      && settingsSource.includes('export const PAGE_COPY_EN = Object.freeze({ ...EN_DICTIONARY });')
      && zhFile.title === '哪些工具常驻？'
      && zhFile.navLabel === '工具可见性'
      && zhFile.categoryHostBuiltin === '宿主内置',
    '源码里只有导入、locale/zh.json 里逐字有那三句',
    `字面量残留=${/export const PAGE_COPY = Object\.freeze\(\{\s*\n/.test(settingsSource)}, 导入=${settingsSource.includes('...ZH_DICTIONARY')}`,
  );

  const enVm = buildViewModel({
    rows: ROWS_A,
    copy: PAGE_COPY_EN,
    selection: selectionFromConfig({}),
    query: '',
  });
  const enHtml = renderToHtml(enVm);
  check(
    '⑨.9 英文词条真的画进页面（列表标题 / 搜索提示是英文），页面里没有出现任何词条键名',
    enHtml.includes(PAGE_COPY_EN.listTitle)
      && enHtml.includes(PAGE_COPY_EN.searchPlaceholder)
      && !enHtml.includes(PAGE_COPY.listTitle)
      && !enHtml.includes(PAGE_COPY.searchPlaceholder)
      && !enHtml.includes('residentAria')
      && !enHtml.includes('groupResidentAria')
      && !enHtml.includes('categoryHostBuiltin'),
    '英文文案在、中文文案与 3 个键名都不在',
    `英文在=${enHtml.includes(PAGE_COPY_EN.listTitle)}, 中文泄漏=${
      enHtml.includes(PAGE_COPY.listTitle) || enHtml.includes(PAGE_COPY.searchPlaceholder)}, 键名泄漏=${
      ['residentAria', 'groupResidentAria', 'categoryHostBuiltin'].filter((key) => enHtml.includes(key)).join(',') || '无'}`,
  );

  /* ── ⑨.10 浏览器语言不许决定页面语言（本地全绿 / CI 必红的根因） ── */
  //   ★ 2026-12-10（t2）：Node 21+ **自带 navigator**（值来自系统 locale）
  //     ⇒ 维护者机（zh-CN）页面是中文、GitHub runner（en-US）页面是英文
  //     ⇒ 同一份断言本地全绿、CI 必红。假宿主给了 locale 服务（zh-CN）之后，
  //     页面语言**只**听 locale 服务的（不读 navigator）—— 这条把它钉死。
  //   ★ navigator 在 Node 上是全局只读 getter ⇒ 用 defineProperty **局部**伪造，
  //     跑完在 finally 里**原样恢复**（不许给后面的断言留残留，也不许永久改全局）。
  const navDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let navOriginal = '(拿不到)';
  try {
    navOriginal = String(globalThis.navigator?.language ?? '(拿不到)');
  } catch {
    // 拿不到就记着（下面那条断言照样会因为「没伪造成功」而红，不许假装通过）。
  }
  let navNote = '覆盖失败（这个 Node 上 navigator 改不动）';
  let langUnderEnUS = '';
  let zhTitleUnderEnUS = '';
  let treeHasZhListTitle = false;
  let treeHasEnListTitle = false;
  try {
    try {
      Object.defineProperty(globalThis, 'navigator', {
        value: { language: 'en-US' },
        configurable: true,
        writable: true,
      });
      navNote = `已伪造成 en-US（原本 ${navOriginal}）`;
    } catch {
      navNote = `覆盖失败（这个 Node 上 navigator 改不动；原本 ${navOriginal}）`;
    }
    // ★ 假 navigator 在场时读的语言与文案 —— 必须还是宿主语言服务给的那份（zh-CN）。
    langUnderEnUS = resolveLanguageTag(zhCtx);
    zhTitleUnderEnUS = pageCopy(zhCtx).title;
    // ★ 再把**页面本身**挂起来看一眼（真跑一遍组件，不是看源码字面量）。
    const pageEnUS = await mountStatsPage({ daily: dailySpread() });
    try {
      const treeText = textOf(pageEnUS.tree());
      treeHasZhListTitle = treeText.includes(PAGE_COPY.listTitle);
      treeHasEnListTitle = treeText.includes(PAGE_COPY_EN.listTitle);
    } finally {
      pageEnUS.dispose();
    }
  } finally {
    // ★ 原样恢复（不许把全局 navigator 永久改掉影响别的断言）。
    if (navDescriptor) Object.defineProperty(globalThis, 'navigator', navDescriptor);
    else delete globalThis.navigator;
  }
  check(
    '⑨.10 浏览器语言伪造成 en-US ⇒ 页面文案仍按宿主语言服务给的 zh-CN（不读 navigator）',
    navNote.startsWith('已伪造')
      && langUnderEnUS === 'zh'
      && zhTitleUnderEnUS === PAGE_COPY.title
      && treeHasZhListTitle
      && !treeHasEnListTitle,
    `页面是中文「${PAGE_COPY.listTitle}」，没有英文「${PAGE_COPY_EN.listTitle}」`,
    `${navNote}；语言=${JSON.stringify(langUnderEnUS)}；pageCopy.title=${JSON.stringify(zhTitleUnderEnUS)}`
      + `；页面里有中文=${treeHasZhListTitle}、有英文=${treeHasEnListTitle}`,
  );

  /* ═══════════════ ⑩ 改天数下拉框**不许**自动统计（D-20261210-8854） ═══════════════ */

  console.log('');
  console.log('⑩ 改天数下拉框**不许**自动统计（必须点「统计」才算数）');
  console.log('（这一段把设置页组件真跑起来：假 React + 假宿主 + 假 fetch ⇒ 测的是**行为**，不是源码字面量。）');

  /* ── ⑩.1 只改下拉框、不点统计 ⇒ 统计结果没变、落盘没被调用 ── */
  const pageA = await mountStatsPage({ daily: dailySpread() });
  try {
    // 先点一次「统计」（默认 5 天）⇒ 页面有「上次统计」那份结果了。
    await pageA.clickStatsRun();
    const before = statsPanelState(pageA.tree());
    const rowsBefore = toolRowsInTree(pageA.tree());
    const postsBefore = pageA.posts.length;
    const requestsBefore = pageA.requests.length;

    check(
      '⑩.1 点过「统计」之后，页面显示的就是那次的结果（5 天 / 24 次调用）',
      String(before.summary).includes('5 天') && String(before.summary).includes('24 次调用'),
      '「上次统计：5 天 / 24 次调用 …」',
      before.summary,
    );
    check(
      '⑩.2 常驻页的次数跟「最近一次统计结果」走（15 / 9，不是行数据里那份 999）',
      rowCalls(rowsBefore, 'alpha_one') === '15 次' && rowCalls(rowsBefore, 'beta_one') === '9 次',
      'alpha_one=15 次，beta_one=9 次',
      `alpha_one=${rowCalls(rowsBefore, 'alpha_one')}，beta_one=${rowCalls(rowsBefore, 'beta_one')}`,
    );

    // ★★ 只改下拉框（3 天），**不点统计**。
    await pageA.changeDays(3);
    const after = statsPanelState(pageA.tree());
    const rowsAfter = toolRowsInTree(pageA.tree());

    check(
      '⑩.3 改了下拉框 ⇒ 下拉框显示必须立刻跟着变（不许等点统计）',
      after.days === '3',
      '3',
      after.days,
    );
    check(
      '⑩.4 改了下拉框、没点统计 ⇒ 统计面板上的数字与「上次统计」必须一动不动',
      after.summary === before.summary
        && JSON.stringify(after.metrics) === JSON.stringify(before.metrics)
        && JSON.stringify(after.table) === JSON.stringify(before.table)
        && JSON.stringify(after.hints) === JSON.stringify(before.hints),
      '与改之前逐字相同',
      `summary=${after.summary} / metrics=${JSON.stringify(after.metrics)} / hints=${JSON.stringify(after.hints)}`,
    );
    check(
      '⑩.5 改了下拉框、没点统计 ⇒ 落盘一次都不许多（不许偷偷 POST 统计路由）',
      pageA.posts.length === postsBefore,
      `${postsBefore} 次`,
      `${pageA.posts.length} 次`,
    );
    check(
      '⑩.6 改了下拉框、没点统计 ⇒ 连请求都不许发（不许偷偷重读按天表）',
      pageA.requests.length === requestsBefore,
      `${requestsBefore} 次`,
      `${pageA.requests.length} 次`,
    );
    check(
      '⑩.7 改了下拉框、没点统计 ⇒ 常驻页每行的调用次数必须不变（还是「最近一次统计结果」那份）',
      JSON.stringify(rowsAfter) === JSON.stringify(rowsBefore),
      JSON.stringify(rowsBefore),
      JSON.stringify(rowsAfter),
    );
    check(
      '⑩.8 改了下拉框、没点统计 ⇒ 统计面板不许空窗（不许退回「还没统计过」）',
      after.metrics.length === 3 && !after.hints.includes(PAGE_COPY.statsNotRunYet),
      '三个指标都在，且没有「还没统计过」',
      `指标 ${after.metrics.length} 个；提示 ${JSON.stringify(after.hints)}`,
    );
    // ★ 读数（人看的）：改下拉框之后**页面此刻**到底是什么样 ——
    //   验收员/下一个人不用去猜，直接看这一行就知道「数字没动、没落盘、次数没变」。
    console.log(`  · 读数（只改下拉框、未点统计）：下拉框选中=${after.days} 天`
      + `｜「上次统计」=${after.summary}`
      + `｜指标=${JSON.stringify(after.metrics)}`
      + `｜提示=${JSON.stringify(after.hints)}`
      + `｜落盘=${pageA.posts.length} 份｜请求=${pageA.requests.length} 次`
      + `｜常驻页 beta_one=${rowCalls(rowsAfter, 'beta_one')}`);
  } finally {
    pageA.dispose();
  }

  /* ── ⑩.2 改了天数后再点「统计」⇒ 结果按新天数算出来 ── */
  const pageB = await mountStatsPage({ daily: dailySpread() });
  try {
    await pageB.clickStatsRun();                       // 5 天
    const before = statsPanelState(pageB.tree());
    const rowsBefore = toolRowsInTree(pageB.tree());
    await pageB.changeDays(3);                         // ★ 只改下拉框
    await pageB.clickStatsRun();                       // ★ 再点一次「统计」
    const after = statsPanelState(pageB.tree());
    const rowsAfter = toolRowsInTree(pageB.tree());
    const expected = computeStats(dailySpread(), 3);

    check(
      '⑩.9 改了天数再点「统计」⇒ 结果必须按新天数算出来（3 天 / 22 次调用）',
      String(after.summary).includes('3 天')
        && String(after.summary).includes('22 次调用')
        && after.summary !== before.summary,
      '「上次统计：3 天 / 22 次调用 …」',
      after.summary,
    );
    check(
      '⑩.10 改了天数再点「统计」⇒ 面板上的指标必须就是新天数那份',
      JSON.stringify(after.metrics) === JSON.stringify([String(expected.calls), String(expected.tools), String(expected.sessions)]),
      JSON.stringify([String(expected.calls), String(expected.tools), String(expected.sessions)]),
      JSON.stringify(after.metrics),
    );
    check(
      '⑩.11 改了天数再点「统计」⇒ 落盘的那份必须就是新天数这份（重开页面读回的就是它）',
      pageB.posts.length === 2
        && pageB.posts[1]?.windowDays === 3
        && pageB.posts[1]?.calls === expected.calls,
      `2 份，最后一份 windowDays=3 calls=${expected.calls}`,
      `${pageB.posts.length} 份，最后一份 windowDays=${pageB.posts[pageB.posts.length - 1]?.windowDays}`
        + ` calls=${pageB.posts[pageB.posts.length - 1]?.calls}`,
    );
    check(
      '⑩.12 改了天数再点「统计」⇒ 常驻页次数这时才跟着变（beta_one 9 → 7）',
      rowCalls(rowsBefore, 'beta_one') === '9 次' && rowCalls(rowsAfter, 'beta_one') === '7 次',
      'beta_one：9 次 → 7 次',
      `${rowCalls(rowsBefore, 'beta_one')} → ${rowCalls(rowsAfter, 'beta_one')}`,
    );
    // ★ 读数（人看的）：改了天数再点「统计」之后页面是什么样。
    console.log(`  · 读数（改了天数再点统计）：下拉框选中=${after.days} 天`
      + `｜「上次统计」=${after.summary}`
      + `｜指标=${JSON.stringify(after.metrics)}`
      + `｜落盘=${pageB.posts.length} 份`
      + `｜最后落盘那份 windowDays=${pageB.posts[pageB.posts.length - 1]?.windowDays} calls=${pageB.posts[pageB.posts.length - 1]?.calls}`
      + `｜常驻页 beta_one=${rowCalls(rowsAfter, 'beta_one')}`);
  } finally {
    pageB.dispose();
  }

  /* ── ⑩.3 点「统计」本身不许退化：读按天表算数、不触发扫描、算完落盘 ── */
  const pageC = await mountStatsPage({ daily: dailySpread() });
  try {
    const requestsBefore = pageC.requests.length;
    await pageC.clickStatsRun();
    const newRequests = pageC.requests.slice(requestsBefore);
    const panel = statsPanelState(pageC.tree());
    const reads = newRequests.filter((r) => r.method === 'GET');
    const writes = newRequests.filter((r) => r.method === 'POST');
    const others = newRequests.filter((r) => r.method !== 'GET' && r.method !== 'POST');
    // ★ 2026-12-14（t1，用户拍板）：点「统计」成功后**还要**落盘一次**顺序快照**
    //   （POST 显示顺序路由）⇒ 这一条现在允许**两个** POST：
    //   ① 统计结果（stats 路由）② 顺序快照（display-order 路由）。
    //   ★ 仍然**不许**有别的请求（尤其不许触发扫描）。
    const statWrites = writes.filter((r) => r.url.startsWith(STATS_ROUTE_PATH));
    const orderWrites = writes.filter((r) => r.url.startsWith(DISPLAY_ORDER_ROUTE_PATH));

    check(
      '⑩.13 点「统计」⇒ 只读按天表一次（GET 统计路由）、落盘一次（统计）+ 落盘一次（顺序快照），不许有别的请求（不触发扫描）',
      reads.length === 1
        && reads[0].url.startsWith(STATS_ROUTE_PATH)
        && statWrites.length === 1
        && orderWrites.length === 1
        && writes.length === 2
        && others.length === 0,
      `1 条 GET + 2 条 POST（${STATS_ROUTE_PATH} 与 ${DISPLAY_ORDER_ROUTE_PATH}）`,
      JSON.stringify(newRequests),
    );
    check(
      '⑩.14 点「统计」⇒ 算完必须落盘一次（POST 统计路由）',
      pageC.posts.length === 1 && pageC.posts[0]?.windowDays === 5,
      '1 份（windowDays=5）',
      `${pageC.posts.length} 份`,
    );
    check(
      '⑩.15 点「统计」⇒ 数字来自按天表（24 次），不是行数据里那份 999',
      String(panel.summary).includes('24 次调用')
        && rowCalls(toolRowsInTree(pageC.tree()), 'alpha_one') === '15 次',
      '24 次调用 / alpha_one=15 次',
      `${panel.summary} / ${rowCalls(toolRowsInTree(pageC.tree()), 'alpha_one')}`,
    );
  } finally {
    pageC.dispose();
  }

  /* ── ⑩.4 扫描进行中点「统计」⇒ 仍走浮窗 + 轮询那条路 ── */
  const pageD = await mountStatsPage({
    daily: dailySpread(),
    scan: { inProgress: true, processed: 1, total: 3, startedAt: Date.now() },
  });
  try {
    await pageD.clickStatsRun();
    const overlay = findNodes(pageD.tree(), (n) => hasClass(n, 'stats-scan-overlay'))[0] || null;

    check(
      '⑩.16 扫描进行中点「统计」⇒ 弹浮窗（不是浏览器弹框），不立刻算数',
      Boolean(overlay) && String(textOf(overlay)).includes(PAGE_COPY.statsScanRunning),
      PAGE_COPY.statsScanRunning,
      overlay ? textOf(overlay) : '没有浮窗',
    );
    check(
      '⑩.17 扫描进行中点「统计」⇒ 不许落盘（还没算出来就不许写）',
      pageD.posts.length === 0,
      '0 份',
      `${pageD.posts.length} 份`,
    );

    // 扫完了（数据也真的变了）⇒ 轮询那一拍自动把新数字刷出来并落盘（用户不用再点一次）。
    pageD.setScan(null);
    pageD.setDaily(dailySpread('2026-12-10T18:00:00.000Z'));
    const deadline = Date.now() + 5000;
    while (pageD.posts.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      await pageD.rerender();
    }
    check(
      '⑩.18 扫完之后 ⇒ 轮询自动把新数字刷出来并落盘（不用再点一次「统计」）',
      pageD.posts.length >= 1 && pageD.posts[0]?.windowDays === 5,
      '1 份（windowDays=5）',
      `${pageD.posts.length} 份`,
    );
  } finally {
    pageD.dispose();
  }

  finish('verify-ui-consistency');
}

try {
  await runAssertions();
} catch (err) {
  console.log('');
  console.log('[FAIL] 自检自己崩了 —— 下面是崩的原因（这也算红，不算通过）：');
  console.log(`  ${err && err.stack ? err.stack : err}`);
  process.exit(1);
}
