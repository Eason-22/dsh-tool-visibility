#!/usr/bin/env node
/**
 * scripts/verify-list-hidden.mjs —— tool_visibility_list 的两条命脉自检（task-12）。
 *
 * 这条自检证明什么（用户拍板的两件事，一条不多一条不少）：
 *   ① **被收起的工具能出现在 list 结果里** —— 老口径用 `ctx.tools.executable()` 过滤，
 *      而被收起的工具**按定义** not executable ⇒ 145 个一个都列不出来（真实事故：
 *      模型连问 5 次 list 全空，最后刨磁盘才刨到工具名）。
 *      现在是「能直接调 ∪ 被收起的」，并按「已收起 / 明面」两组给概览。
 *   ② **关键词命中**：工具名 / 用途描述 / 插件包名 / 包中文名 四处字面匹配 + 现有近似匹配
 *      （关键词是某词的前缀、或某词是关键词的前缀）；「查不到」不许返回空 —— 退回概览。
 *
 * ★ 2026-12-11（用户截图报的两个 bug）补了两组断言：
 *   ③ **被收起的工具在明细里有用途与参数**（bug 2a）：老口径的描述来源是
 *      `ctx.tools.schemas(agent)` —— 那是 **restrict 之后**的可见集 ⇒ 被收起的工具不在里面
 *      ⇒ 它们的描述/参数全空（显示「（无描述）」「无参数」）。
 *      现在第二来源是**宿主视图里的定义**（registrations 是完整注册表）⇒ 描述与参数取回来了；
 *      **读不到定义时保持占位**（不抛错、不编描述）。
 *
 * ★★ 2026-12-11（用户拍板：删掉手写词表）：原来那层**手写中英同义词表**
 *   连同「中文搜得到英文描述」的断言**整层删除** —— 手写词表只对我们自己那几个插件成立，
 *   新插件进不来、别人装别的插件对不上。现在只做**字面匹配 + 近似匹配**，
 *   所以「截图」不会再把英文描述里的 capture 命中，这里用**反向断言**把这条钉住。
 *
 * ★ 假数据是照着**真机**抄的（真机读数：runtime.json 的 protectBreakdown：
 *   total=188 / visible=44 / 被收起=145）：
 *   · 那族截图工具在真机里叫 `cua_driver_native__get_desktop_state`（**名字里没有 screenshot**），
 *     描述是 "Capture the full display in true screen pixels with no downscale."
 *     ⇒ 搜「screen」只能靠**描述里的字面**命中（同义词层已删）。
 *   · 描述是中文的官方包工具（mnemon_recall）用来考「中文描述命中」那一路。
 *
 * ★ 为什么用**假数据**：真机清单每次都在变 ⇒ 自检会时红时绿、变成噪声。
 *   这里的假数据集**答案写死在断言里**：谁把这两条改坏了，这里立刻红。
 *
 * ★ 附带**变异自测**（--mutate）：把实现复制一份 → 注释掉关键那一行 → 跑副本里的自检
 *   → 断言它当场变红。注释文本里**绝对不能出现被检查的标识符**（本仓踩过两次的坑：
 *   注释里写着「disabled」之类，自检里那句「标签里带 disabled」的断言就会误判成「还在」）。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主（变异自测只在系统临时目录里做）。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { estimateTokens } from '../lib/policy.js';

import {
  fallbackCatalog,
  buildOverviewGroups,
  buildListDetail,
  buildCapabilityCatalog,
  CATALOG_TOKEN_BUDGET,
  filterPoolByPackage,
  matchRow,
  tokenizeForSearch,
  apply,
  computeToolStates,
  visibilityCounts,
} from '../lib/index.js';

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
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-list-hidden.mjs' });


/* ═══════════════ 假数据集（照真机抄的；答案写死在断言里） ═══════════════ */

/** 真机上那族截图工具的名字（**名字里没有 screenshot** —— 这是关键）。 */
const HIDDEN_SCREENSHOT = 'cua_driver_native__get_desktop_state';
const HIDDEN_CLICK = 'cua_driver_native__click';
/** 明面工具：能直接调。 */
const VISIBLE_TOOL = 'ops_bash';
/** 名字英文、描述中文的官方包工具（考「中文 → 英文」那一路）。 */
const ZH_DESC_TOOL = 'mnemon_recall';
/** 名字中性、描述中文且提到「截图」（考「英文 → 中文」那一路）。 */
const ZH_SCREENSHOT_TOOL = 'zz_zh_report';
/** 描述里提到 image（考「图片」那一路）。 */
const IMG_TOOL = 'zz_img_tool';

const FAKE_SCHEMAS = [
  { name: HIDDEN_SCREENSHOT, description: 'Capture the full display in true screen pixels with no downscale.', parameters: null },
  { name: HIDDEN_CLICK, description: 'Click a page element by ref or viewport coordinates.', parameters: null },
  { name: VISIBLE_TOOL, description: 'Run a Bash command.', parameters: null },
  { name: ZH_DESC_TOOL, description: '回忆历史记忆：从记忆空间里检索旧事实。', parameters: null },
  { name: ZH_SCREENSHOT_TOOL, description: '中文描述：截图并把图片存到本地。', parameters: null },
  { name: IMG_TOOL, description: 'Resize an image file.', parameters: null },
];

/** 假宿主：只有 ops_bash 是 executable 的 ⇒ 截图那族就是「被收起的」。 */
function fakeCtx() {
  return {
    tools: {
      schemas: () => FAKE_SCHEMAS,
      executable: (name) => name === VISIBLE_TOOL,
    },
  };
}

const FAKE_AGENT = { id: 'zz-fake-agent' };
const HIDDEN_SET = new Set([HIDDEN_SCREENSHOT, HIDDEN_CLICK]);

/** 把 schema 变成清单行（跟 lib/index.js 里 execute 那段同形）。 */
function toRows(schemas, hiddenNames) {
  return schemas.map((entry) => ({
    name: entry.name,
    description: entry.description,
    parameters: entry.parameters ?? null,
    package: entry.name.startsWith('cua_') ? 'dsh-cua-driver' : (entry.name.startsWith('mnemon_') ? 'dsh-mnemon' : 'dsh-ops'),
    packageZh: '',
    hidden: hiddenNames.has(entry.name),
  }));
}

/* ═══════════════ 断言小工具 ═══════════════ */

const failures = [];
let total = 0;

/**
 * 记一条断言（出错也算红 —— 抛异常不许把自检带崩，要点名是哪一条）。
 * @param {string} label
 * @param {() => boolean} fn
 */
function check(label, fn) {
  total += 1;
  try {
    if (fn()) {
      console.log(`  [过] ${label}`);
      return true;
    }
    failures.push(label);
    console.log(`  [FAIL] ${label}`);
    return false;
  } catch (error) {
    failures.push(`${label} —— ${String(error)}`);
    console.log(`  [FAIL] ${label} —— ${String(error)}`);
    return false;
  }
}

function finish(title) {
  console.log('');
  if (failures.length === 0) {
    console.log(`${title}：${total} 条断言全部通过。`);
    process.exit(0);
  }
  console.log(`${title}：${failures.length}/${total} 条断言没过：`);
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}

/* ═══════════════ 变异自测（--mutate）：证明上面那些断言不是摆设 ═══════════════ */

/**
 * 变异表：每一行 = 「把实现里的哪一行注释掉」+「自检应该因为哪条断言而变红」。
 *
 * ★ 注释文本**绝对不能出现被检查的标识符**（本仓踩过两次的坑）——
 *   一律用「/* 变异：这一行已删 *\/」这种不含任何标识符的写法。
 */
const MUTATIONS = [
  {
    name: 'M1 被收起的工具放行（清单池子那一句）',
    needle: '          if (hidden.has(name)) return true;',
    comment: '          /* 变异：这一行已删 */',
    expect: '被收起的工具出现在清单里',
  },
  {
    name: 'M2 查不到时的兜底（退回概览那一句）',
    needle: '  const fallback = hits.length === 0 ? buildOverviewGroups(pool, limit) : null;',
    comment: '  /* 变异：这一行已删 */',
    expect: '查不到时退回概览而不是空结果',
  },
  {
    // ★★ 2026-12-14（t32，复核 t30-F1）：这条变异以前**空转** —— 夹具里 schema 侧与定义侧
    //   两源等价 ⇒ 删掉这行照样全绿。修法：断言改读 POOL_DEF_ONLY 夹具（schema 侧 0 条，
    //   描述只有 definitions 一条路）⇒ 现在删掉这一行必须当场红。
    name: 'M3 用宿主定义补描述（清单条目那一句，2026-12-11 补的；t32 修夹具后不再空转）',
    needle: '      ?? catalogEntryFromDefinition(name, definitions)',
    comment: '      /* 变异：这一行已删 */',
    expect: '被收起的工具有真实描述（不是「（无描述）」）',
  },
  {
    name: 'M4 多词拆分（按空白拆词那一句，2026-12-11 补的）',
    needle: "  const needles = raw ? [...new Set(raw.split(/[\\s,，、;；/]+/).map((t) => t.trim()).filter(Boolean))] : [];",
    comment: '  /* 变异：这一行已删 */',
    expect: '多词「screenshot desktop」能命中（不再退回概览）',
  },
  {
    name: 'M5 截断退到空格（那一句，2026-12-11 补的）',
    needle: '    if (spaceAt > 0) cut = cut.slice(0, spaceAt);',
    comment: '    /* 变异：这一行已删 */',
    expect: '长描述截断后末尾不是半截词（第 119 字落在单词中间时退到空格）',
  },
  {
    name: 'M6 BM25 词频打分（TF 那一项，2026-12-11 补的）',
    needle: '    score += idf * ((freq * (BM25_K1 + 1)) / (freq + BM25_K1 * norm));',
    comment: '    /* 变异：这一行已删 */',
    expect: '同 rank 组内按 BM25 分排序：词频高的那条在前',
  },
  {
    // ★ 2026-12-14（t19）：目录说明**改成手写一句** ⇒ 逐字比对必须当场红。
    //   这一处是这张单的核心：说明只能来自工具自己的定义，不许有人在这里写死一句话。
    name: 'M7 目录说明改成手写常量（2026-12-14 t19 补的）',
    needle: '  return excerpt ? `${name}：${excerpt}` : name;',
    comment: '  return `${name}：一句手写的说明`;',
    expect: '每条工具那一行 = 名字 + 它自己定义里的说明',
  },
  {
    // ★ 2026-12-14（t20）：预算整段失效（= 全量展开）⇒ 「没超预算」那条必须当场红。
    name: 'M8 去掉 token 预算（2026-12-14 t20 补的）',
    needle: '  const budget = Number.isInteger(budgetRaw) && budgetRaw > 0 ? budgetRaw : CATALOG_TOKEN_BUDGET;',
    comment: '  const budget = 1e9;',
    expect: '整段估算 ≤ 400',
  },
  {
    // ★ 2026-12-14（t20）：只展开前两条（= 「展开一半」那种误导）⇒ 「没有半截组」必须当场红。
    name: 'M9 组里只展开一半（2026-12-14 t20 补的）',
    needle: '  const expandedLines = (block) => [block.header, ...block.names.map((name) => `  - ${toolCatalogLine(name, describe)}`)];',
    comment: '  const expandedLines = (block) => [block.header, ...block.names.slice(0, 2).map((name) => `  - ${toolCatalogLine(name, describe)}`)];',
    expect: '没有半截组',
  },
  {
    // ★★★ 2026-12-14（t31，复核 t30-F2）：往**目录输出**里塞一条夹具外的真实工具名 ⇒
    //   五-e.1 必须当场变红（旧断言只抽 zz_ 形态 ⇒ 当时塞了照样绿）。
    //   ★ 这条就是复核者那个洞的反面：现在目录里出现任何夹具外的名字都会被逐行抓出来。
    name: 'M10 往目录输出里塞一条夹具外的工具名（vault_apply，2026-12-14 t31 补的）',
    needle: "  if (plan.folded === 0 && plan.omitted.length === 0) return plan.out.join('\\n');",
    comment: "  if (plan.folded === 0 && plan.omitted.length === 0) return plan.out.join('\\n') + '\\n  - vault_apply：夹具外名字塞进来'; // 变异：塞一条夹具外的工具名",
    expect: '夹具外的名字：vault_apply',
  },

  {
    // ★ 2026-12-15（t34 F1 → t36 改了实现）：把被省略的组又算进 folded ⇒ 同一个组数两遍
    name: 'M11 同一个组数两遍（t34 F1 补的）',
    needle: '    plan.out.push(noticeLine(plan.folded, plan.omitted.map((b) => b.label)));',
    comment: '    plan.out.push(noticeLine(plan.folded + plan.omitted.length, plan.omitted.map((b) => b.label)));',
    expect: '绝不重复计数',
  },
  {
    // ★ 2026-12-15（t34 F2 → t36 改成按需预留）：无条件预留 ⇒ 刚好够全展开的预算被无谓挤掉
    name: 'M12 无条件扣 reserve（t36 改实现后的 F2 回归线）',
    needle: '  let plan = layout(0);\n  if (plan.folded === 0 && plan.omitted.length === 0) return plan.out.join(\'\\n\');',
    comment: '  let plan = layout(worstNoticeChars);',
    expect: '不扣 reserve',
  },
  {
    // ★ 2026-12-15（t36 F1）：省略的组**不点名**（旧版只写「1 个组整个省略」）
    name: 'M14 省略的组不点名（t36 F1 补的）',
    needle: '    plan.out.push(noticeLine(plan.folded, plan.omitted.map((b) => b.label)));',
    comment: '    plan.out.push(noticeLine(plan.folded, []));',
    expect: '点名',
  },
  {
    // ★ 2026-12-15（t36 F1）：点名了但**没把名单算进预留** ⇒ 提示行把整段顶出预算
    name: 'M15 点名名单不计入预留（t36 F1 补的）',
    needle: '  const worstNoticeChars = N > 0 ? noticeLine(N, blocks.map((b) => b.label)).length + 1 : 0;',
    comment: '  const worstNoticeChars = N > 0 ? noticeLine(N, []).length + 1 : 0;',
    expect: '硬上限',
  },
  {
    // ★ 2026-12-15（t34 F4）：前缀组也只给「按包名查」的指引（旧 bug）
    name: 'M13 前缀组指引说成按包名查（t34 F4 补的）',
    needle: '  const hintOnlyLines = (block) => [block.header, HINT_BY_KIND[block.kind] || HINT_BY_KIND.lone];',
    comment: '  const hintOnlyLines = (block) => [block.header, \'  （名字用 tool_visibility_list 按包名查）\'];',
    expect: '前缀组折到「只给数量」时',
  },

];

/**
 * 变异自测：把实现**复制**一份到临时目录 → 在副本里注释掉一行 → 跑副本里的自检 →
 * 断言它当场变红（退出码非 0 且输出里有 [FAIL] 行）。
 *
 * ★ 为什么在**副本**上做：仓库里的 lib/index.js 是别人已验收的代码，一个字节都不动；
 *   在副本上做，跑完删掉临时目录，仓库文件从头到尾没被碰过。
 *
 * @returns {Promise<number>} 0 = 每一处变异都让自检变红；1 = 有变异没被抓到
 */
async function runMutationSelfTest() {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-list-mut-'));
  let bad = 0;
  try {
    fs.cpSync(path.join(repo, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    fs.copyFileSync(
      path.join(repo, 'scripts/verify-list-hidden.mjs'),
      path.join(tmp, 'scripts/verify-list-hidden.mjs'),
    );
    const target = path.join(tmp, 'lib/index.js');
    const orig = fs.readFileSync(target, 'utf8');
    console.log('== 变异自测：在临时副本上注释掉被测的那些行，看自检会不会当场变红 ==');
    console.log(`临时目录：${tmp}`);
    for (const m of MUTATIONS) {
      const idx = orig.indexOf(m.needle);
      if (idx < 0) {
        console.log(`  [FAIL] ${m.name} —— 没找到要注释掉的那一行（实现改了？自检该同步改）`);
        bad += 1;
        continue;
      }
      fs.writeFileSync(target, orig.slice(0, idx) + m.comment + orig.slice(idx + m.needle.length));
      const run = spawnSync(
        process.execPath,
        [path.join(tmp, 'scripts/verify-list-hidden.mjs')],
        { windowsHide: true, encoding: 'utf8', cwd: repo },
      );
      const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
      const red = run.status !== 0 && out.includes('[FAIL]') && out.includes(m.expect);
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
  if (bad === 0) {
    console.log(`变异自测：${MUTATIONS.length} 处变异全部被自检抓住（每一处都当场变红）。`);
    process.exit(0);
  }
  console.log(`变异自测：${bad}/${MUTATIONS.length} 处变异没被抓住 —— 断言漏了或太弱。`);
  process.exit(1);
}

// 这个模式是「证明断言不是摆设」的旁证：把实现复制一份、注释掉一行、看自检会不会红。
// 不带这个参数时走下面的正常自检（run-all-checks 跑的就是它）。
if (process.argv.includes('--mutate')) {
  await runMutationSelfTest();
}

/* ═══════════════ ① 被收起的工具能出现在 list 结果里 ═══════════════ */

/** 两种清单各算一次（顶层 await：ESM 模块支持，断言里就不用再 await）。 */
const CATALOG_WITH_HIDDEN = await fallbackCatalog(fakeCtx(), FAKE_AGENT, HIDDEN_SET);
const CATALOG_WITHOUT_HIDDEN = await fallbackCatalog(fakeCtx(), FAKE_AGENT, new Set());

console.log('一、被收起的工具能出现在 list 结果里');

check('被收起的工具出现在清单里（不给它放行它就该消失）', () => {
  const names = CATALOG_WITH_HIDDEN.map((entry) => entry.name);
  return names.includes(HIDDEN_SCREENSHOT) && names.includes(HIDDEN_CLICK);
});

check('没被收起时，那些工具确实列不出来（证明上一条不是假阳性）', () => {
  const names = CATALOG_WITHOUT_HIDDEN.map((entry) => entry.name);
  return !names.includes(HIDDEN_SCREENSHOT) && names.includes(VISIBLE_TOOL);
});

check('清单池子里的每个条目都带名字与描述（列出来就能看懂）', () => {
  return CATALOG_WITH_HIDDEN.every((entry) => typeof entry.name === 'string' && entry.name && typeof entry.description === 'string');
});

check('概览里「已收起」那组列全名（一个都不许少）', () => {
  const rows = toRows(FAKE_SCHEMAS, HIDDEN_SET);
  const overview = buildOverviewGroups(rows, 20);
  const first = overview.groups[0];
  if (!first) return false;
  const listed = new Set(first.names);
  for (const name of HIDDEN_SET) if (!listed.has(name)) return false;
  return first.count === HIDDEN_SET.size && overview.hiddenCount === HIDDEN_SET.size;
});

check('概览里明面工具另成一组（不与已收起的混在一起）', () => {
  const rows = toRows(FAKE_SCHEMAS, HIDDEN_SET);
  const overview = buildOverviewGroups(rows, 20);
  const visibleGroup = overview.groups.find((group) => group.names.includes(VISIBLE_TOOL));
  if (!visibleGroup) return false;
  for (const name of HIDDEN_SET) if (visibleGroup.names.includes(name)) return false;
  return visibleGroup.hidden === 0;
});

check('概览的组数与工具数对得上（不是一个名字都查不到还报「共 N 个」）', () => {
  const rows = toRows(FAKE_SCHEMAS, HIDDEN_SET);
  const overview = buildOverviewGroups(rows, 20);
  const listed = overview.groups.reduce((sum, group) => sum + group.names.length, 0);
  return overview.allGroups >= 2 && listed >= HIDDEN_SET.size;
});

/* ═══════════════ ② 关键词命中（字面 + 近似；同义词层已删） ═══════════════ */

const POOL = toRows(FAKE_SCHEMAS, HIDDEN_SET);

console.log('');
console.log('二、关键词命中（工具名 / 描述 / 包名 + 近似；同义词层已删）');

check('工具名命中：「click」直接命中 cua_driver_native__click', () => {
  const detail = buildListDetail(POOL, 'click', 20);
  return detail.tools.some((tool) => tool.name === HIDDEN_CLICK);
});

check('用途描述命中：中文关键词「截图」命中中文描述里的工具', () => {
  const detail = buildListDetail(POOL, '截图', 20);
  return detail.tools.some((tool) => tool.name === ZH_SCREENSHOT_TOOL);
});

check('用途描述命中：中文关键词「记忆」命中中文描述里的工具', () => {
  const detail = buildListDetail(POOL, '记忆', 20);
  return detail.tools.some((tool) => tool.name === ZH_DESC_TOOL);
});

check('用途描述命中：英文关键词「screen」命中英文描述里的截图工具', () => {
  const detail = buildListDetail(POOL, 'screen', 20);
  return detail.tools.some((tool) => tool.name === HIDDEN_SCREENSHOT);
});

check('插件包名命中：关键词「cua」命中包 dsh-cua-driver 里的工具', () => {
  const detail = buildListDetail(POOL, 'cua', 20);
  return detail.tools.some((tool) => tool.name === HIDDEN_SCREENSHOT);
});

check('近似命中：「screensh」靠前缀关系命中 screenshot 那个词', () => {
  const detail = buildListDetail(POOL, 'screensh', 20);
  const hit = detail.tools.find((tool) => tool.name === HIDDEN_SCREENSHOT);
  return Boolean(hit) && hit.matchedBy.includes('近似命中');
});

check('同义词层已删：中文「截图」不再靠翻译扩展命中英文描述的截图工具', () => {
  const detail = buildListDetail(POOL, '截图', 20);
  return !detail.tools.some((tool) => tool.name === HIDDEN_SCREENSHOT);
});

check('同义词层已删：英文「screenshot」不再靠反向翻译命中中文描述的工具', () => {
  const detail = buildListDetail(POOL, 'screenshot', 20);
  return !detail.tools.some((tool) => tool.name === ZH_SCREENSHOT_TOOL);
});

check('同义词层已删：中文「图片」不再靠翻译命中英文描述的 image 工具', () => {
  const detail = buildListDetail(POOL, '图片', 20);
  return !detail.tools.some((tool) => tool.name === IMG_TOOL);
});

check('每条命中都带「为什么命中」（模型看得懂它凭什么被选出来）', () => {
  const detail = buildListDetail(POOL, '截图', 20);
  return detail.tools.every((tool) => typeof tool.matchedBy === 'string' && tool.matchedBy.length > 0);
});

check('命中结果标得出「当前被收起」（模型知道自己该用 invoke 调）', () => {
  const detail = buildListDetail(POOL, 'screen', 20);
  const hit = detail.tools.find((tool) => tool.name === HIDDEN_SCREENSHOT);
  return Boolean(hit) && hit.hidden === true;
});

check('单条匹配也认：matchRow 只给两个字也不掉链子（不再有第三个参数）', () => {
  const row = POOL.find((item) => item.name === HIDDEN_SCREENSHOT);
  return matchRow(row, 'screen') !== null;
});

/* ═══════════════ ②-b 多词关键词（2026-12-11：删词表后补回多词） ═══════════════ */

console.log('');
console.log('二-b、多词关键词：空格分开，任意一个词命中即算');

check('多词「screenshot desktop」能命中（不再退回概览）', () => {
  const detail = buildListDetail(POOL, 'screenshot desktop', 20);
  return detail.mode === 'detail' && detail.tools.some((tool) => tool.name === HIDDEN_SCREENSHOT);
});

check('多词里只命中其中一个词也能出结果', () => {
  // 第二个词根本不存在，只靠第一个词「screen」命中。
  const detail = buildListDetail(POOL, 'screen zzz不存在的词zzz', 20);
  return detail.mode === 'detail' && detail.tools.some((tool) => tool.name === HIDDEN_SCREENSHOT);
});

check('多词的 matchedBy 说清是哪个词命中的', () => {
  const detail = buildListDetail(POOL, 'screenshot desktop', 20);
  const hit = detail.tools.find((tool) => tool.name === HIDDEN_SCREENSHOT);
  return Boolean(hit) && hit.matchedBy.includes('词「') && hit.matchedBy.includes('」');
});

check('多词命中取最小 rank（工具名命中优先于近似命中）', () => {
  const detail = buildListDetail(POOL, 'screensh click', 20);
  const hit = detail.tools.find((tool) => tool.name === HIDDEN_CLICK);
  return Boolean(hit) && hit.matchedBy.startsWith('工具名命中') && hit.matchedBy.includes('click');
});

check('全词都不命中时仍然退回概览（既有行为没改坏）', () => {
  const detail = buildListDetail(POOL, 'zzz不存在 aaa也不存在', 20);
  return detail.mode === 'overview' && detail.fallback !== null;
});

check('单关键词行为不变（matchedBy 不带「词「…」」后缀）', () => {
  const detail = buildListDetail(POOL, 'screen', 20);
  const hit = detail.tools.find((tool) => tool.name === HIDDEN_SCREENSHOT);
  return Boolean(hit) && hit.matchedBy === '用途描述命中' && !hit.matchedBy.includes('词「');
});

check('单关键词与其他词的排列组合结果一致（多词是并集，不是交集）', () => {
  const single = buildListDetail(POOL, 'click', 20).tools.map((tool) => tool.name).sort();
  const multi = buildListDetail(POOL, 'click zzz不存在', 20).tools.map((tool) => tool.name).sort();
  return single.length > 0 && single.join('|') === multi.join('|');
});

/* ═══════════════ ②-c BM25 检索（2026-12-11：纯本地、零依赖） ═══════════════ */

console.log('');
console.log('二-c、BM25 检索：词中段 / 中文二元组 / 名字优先 / 多词并集');

/** 一个真实感的池子（名字+描述都照真机抄，中文描述来自本插件生态）。 */
const BM25_POOL = [
  { name: 'job_output', description: 'Read a background job: output since the previous read for stream jobs.', package: 'dsh-ops', packageZh: '', hidden: true },
  { name: 'job_kill', description: 'Request cancellation of a running background job.', package: 'dsh-ops', packageZh: '', hidden: true },
  { name: 'vault_apply', description: 'Write the configuration of one plugin into the configuration of the plugin.', package: 'dsh-secret-vault', packageZh: '', hidden: true },
  { name: 'codekg_build', description: '给代码仓建一张知识图谱：函数、调用边与文件级依赖。', package: 'dsh-codekg', packageZh: '', hidden: true },
  { name: 'intake_elicit', description: '需求质询：把用户没说清的空缺写成问题。', package: 'dsh-intake-gate', packageZh: '', hidden: true },
  { name: 'zz_plain', description: 'Nothing to do with any of the words above.', package: 'dsh-zz', packageZh: '', hidden: false },
];

check('BM25：搜词根 job 命中 job_output（词中段也算）', () => {
  const detail = buildListDetail(BM25_POOL, 'job', 20);
  return detail.mode === 'detail' && detail.tools.some((tool) => tool.name === 'job_output');
});

check('BM25：搜词根 vault 命中 vault_apply', () => {
  const detail = buildListDetail(BM25_POOL, 'vault', 20);
  return detail.tools.some((tool) => tool.name === 'vault_apply');
});

check('BM25 中文二元组：搜「知识库」命中描述里的「代码知识图谱」（子串匹配做不到）', () => {
  const detail = buildListDetail(BM25_POOL, '知识库', 20);
  const hit = detail.tools.find((tool) => tool.name === 'codekg_build');
  if (!hit) return false;
  // 先证明这真的不是子串匹配：整词不在描述里。
  const description = BM25_POOL.find((row) => row.name === 'codekg_build').description;
  return !description.includes('知识库') && hit.matchedBy.startsWith('分词命中');
});

check('中文功能词：搜「质询」命中 intake_elicit、搜「图谱」命中 codekg_build', () => {
  const a = buildListDetail(BM25_POOL, '质询', 20).tools.some((tool) => tool.name === 'intake_elicit');
  const b = buildListDetail(BM25_POOL, '图谱', 20).tools.some((tool) => tool.name === 'codekg_build');
  return a && b;
});

check('工具名命中优先：名字命中的那条排在描述命中的前面', () => {
  const pool = [
    { name: 'zz_alpha_tool', description: 'This description mentions targetword many times targetword targetword.', package: '', packageZh: '', hidden: false },
    { name: 'targetword_tool', description: 'Nothing special here.', package: '', packageZh: '', hidden: false },
  ];
  const detail = buildListDetail(pool, 'targetword', 20);
  return detail.tools.length === 2 && detail.tools[0].name === 'targetword_tool';
});

check('同 rank 组内按 BM25 分排序：词频高的那条在前', () => {
  const pool = [
    { name: 'zz_job_alpha', description: 'job', package: '', packageZh: '', hidden: false },
    { name: 'zz_job_beta', description: 'job job job job job', package: '', packageZh: '', hidden: false },
  ];
  const detail = buildListDetail(pool, 'job', 20);
  // 两条都是「工具名命中」（rank 0）；按名字排序 alpha 在前，按 BM25 排序 beta 在前。
  return detail.tools.length === 2 && detail.tools[0].name === 'zz_job_beta';
});

check('多词并集：空格 / 中文逗号 / 顿号 / 分号 都能拆，任意词命中即算', () => {
  const kw = ['job vault', 'job，vault', 'job、vault', 'job；vault'];
  return kw.every((keyword) => {
    const detail = buildListDetail(BM25_POOL, keyword, 20);
    return detail.mode === 'detail'
      && detail.tools.some((tool) => tool.name === 'job_output')
      && detail.tools.some((tool) => tool.name === 'vault_apply');
  });
});

check('BM25 后全不命中仍退回概览（既有行为不变）', () => {
  const detail = buildListDetail(BM25_POOL, 'zzz不存在 qqq也不存在', 20);
  return detail.mode === 'overview' && detail.fallback !== null && detail.hits.length === 0;
});

check('分词器本身：中文切二元组、拉丁转小写去单字碎片', () => {
  const tokens = tokenizeForSearch('代码知识图谱 Job');
  return tokens.includes('知识') && tokens.includes('图谱') && tokens.includes('job')
    && !tokens.includes('j') && !tokens.includes('o');
});

check('前缀近似仍有独立价值（BM25 覆盖不了）⇒ 保留：搜 screenshotz 仍能命中 screenshot', () => {
  const pool = [{ name: 'zz_shot', description: 'Take a screenshot of the screen.', package: '', packageZh: '', hidden: false }];
  const detail = buildListDetail(pool, 'screenshotz', 20);
  return detail.tools.length === 1 && detail.tools[0].matchedBy.includes('近似命中');
});

/* ═══════════════ ③ 查不到不许返回空 ═══════════════ */

console.log('');
console.log('三、查不到不许返回空（退回概览）');

check('查不到时退回概览而不是空结果', () => {
  const detail = buildListDetail(POOL, '绝对不存在的能力zzz', 20);
  return detail.mode === 'overview' && detail.fallback !== null && detail.fallback.groups.length > 0;
});

check('退回概览时结果里仍有东西（不是空手而归）', () => {
  const detail = buildListDetail(POOL, '绝对不存在的能力zzz', 20);
  const listed = detail.fallback ? detail.fallback.groups.reduce((sum, group) => sum + group.names.length, 0) : 0;
  return listed > 0;
});

check('查不到时的说明里写明了「换个词再试」', () => {
  const detail = buildListDetail(POOL, '绝对不存在的能力zzz', 20);
  return typeof detail.note === 'string' && detail.note.includes('换个词');
});

/* ═══════════════ ④ package 过滤不再是 0 命中 ═══════════════ */

console.log('');
console.log('四、package 过滤（package="cua" 原来命中 0 个）');

check('package="cua" 命中截图那族（包名包含就算命中）', () => {
  const pool = filterPoolByPackage(POOL, 'cua');
  return pool.length > 0 && pool.some((row) => row.name === HIDDEN_SCREENSHOT);
});

check('package 过滤命中 0 个时如实给 0（不假装有）', () => {
  const pool = filterPoolByPackage(POOL, 'zzz-不存在的包');
  return pool.length === 0;
});

/* ═══════════════ ⑤ 收窄判定一个字节都不许动 ═══════════════ */

console.log('');
console.log('五、收窄判定没被碰（这张单只改「模型看到的那段文字/检索」）');

const SRC = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../lib/index.js'), 'utf8');

check('computeDenyList 还在（收窄判定没被删）', () => SRC.includes('export function computeDenyList('));
check('isNeverHidden 还在（保护判定没被删）', () => SRC.includes('isNeverHidden'));
check('META_TOOLS 还在（元工具名单没被删）', () => SRC.includes('export const META_TOOLS'));
check('buildCapabilityCatalog 还在（用户已否掉「列完整」方案）', () => SRC.includes('export function buildCapabilityCatalog('));
check('手写前缀表已删（能力说明不再按前缀查表）', () => !SRC.includes('PREFIX_' + 'CAPABILITY'));
check('同义词层已删（不再有手写中英词表）', () => !SRC.includes('KEYWORD_' + 'GROUPS') && !SRC.includes('keyword' + 'Hints'));

/* ═══════════════ ⑤-b 目录里每条说明 == 该工具自己定义里的原文（2026-12-14 t19） ═══════════════ */

console.log('');
console.log('五-b、能力目录里每条工具的说明只来自**它自己**的定义（截断 ~120 字），不许手写');

/**
 * 假的「工具 → 定义描述」来源（真机上来自宿主视图里的工具定义）。
 *
 * ★ 期望值在下面的断言里**写成字面量**，不拿被测绘的函数再算一遍 ——
 *   否则「实现改成返回手写常量」也能通过自己的输出比对（自证循环，白测）。
 */
const DESC_OF = {
  zz_pkg_tool_c: 'Build a knowledge graph of the codebase. Then answer questions about it.',
  zz_pkg_tool_b: 'Second tool of the same package.',
  // zz_pkg_tool_a：**故意没有描述** —— 用来考「没描述就只写名字，不替它编」。
};
const describeFake = (name) => DESC_OF[name] ?? '';

check('每条工具那一行 = 名字 + 它自己定义里的说明（逐字）', () => {
  const text = buildCapabilityCatalog(['zz_pkg_tool_c', 'zz_pkg_tool_b'], () => 'dsh-zz-pkg', describeFake);
  return text.includes(`  - zz_pkg_tool_c：${DESC_OF.zz_pkg_tool_c}`)
    && text.includes(`  - zz_pkg_tool_b：${DESC_OF.zz_pkg_tool_b}`);
});

check('同包两个工具**各写各的**（不再拿第一个的说明代表整个包）', () => {
  const text = buildCapabilityCatalog(['zz_pkg_tool_c', 'zz_pkg_tool_b'], () => 'dsh-zz-pkg', describeFake);
  const lineC = text.split('\n').find((line) => line.includes('zz_pkg_tool_c：')) ?? '';
  return lineC !== '' && !lineC.includes(DESC_OF.zz_pkg_tool_b);
});

check('没有描述的工具**只写名字**，同包别的工具不替它编说明', () => {
  const text = buildCapabilityCatalog(['zz_pkg_tool_c', 'zz_pkg_tool_a'], () => 'dsh-zz-pkg', describeFake);
  return text.includes('  - zz_pkg_tool_a') && !text.includes('zz_pkg_tool_a：');
});

check('一条描述都没有 ⇒ 目录里不出现任何编出来的说明（不许兜底通用话）', () => {
  const text = buildCapabilityCatalog(['zz_pkg_tool_a'], () => 'dsh-zz-pkg', () => '');
  return text.includes('zz_pkg_tool_a') && !text.includes('该插件包提供的工具');
});

check('截断 ~120 字：200 字描述 ⇒ 前 119 字 + 省略号（逐字）', () => {
  const long = 'A'.repeat(200);
  const text = buildCapabilityCatalog(['zz_pkg_tool_long'], () => 'dsh-zz-pkg', () => long);
  return text.includes(`  - zz_pkg_tool_long：${'A'.repeat(119)}…`);
});

check('不给描述来源时也能渲染（退化而不是抛错），且不编说明', () => {
  const text = buildCapabilityCatalog(['zz_pkg_tool_c'], () => 'dsh-zz-pkg');
  return typeof text === 'string' && text.includes('zz_pkg_tool_c') && !text.includes('zz_pkg_tool_c：');
});

/* ═══════════════ ⑤-e 跨机器可移植：目录里不许有这台机器才有的东西 ═══════════════ */

console.log('');
console.log('五-e、目录是给别人的机器看的：这台机器才有的名字一个都不许写进实现');

// ★★★ 2026-12-14（t31，复核 t30-F2）：**目录里的每一条明细行**都要查，不是只抽 zz_ 形态。
//   洞（复核者实测）：旧断言只取 `text.match(/zz_pkg_tool_[a-z0-9]+/g)` ⇒ 往目录输出里塞一条
//   夹具外的**硬编码真实工具名**（如 vault_apply），旧断言照样全绿 ⇒「不许硬编码工具名」没被钉住。
//   ⇒ 现在：把目录输出里**所有** `  - <名字>[:：]` 行解析出来取名字，逐个必须在夹具名字集合里；
//   解析到 0 条也算红（防止输出格式一变 ⇒ 正则静默匹配不到 ⇒ 假绿）。
//   ⇒ 变异 M10 往目录输出末尾塞一条 `  - vault_apply：…` ⇒ 这条当场变红（并打印塞进来的名字）。
check('五-e.1 目录里**每一条明细行**（`  - <名字>[:：]`）的工具名都必须在夹具里 —— 夹具外任何名字都不许出现', () => {
  const fixture = ['zz_pkg_tool_c', 'zz_pkg_tool_b', 'zz_pkg_tool_a'];
  const text = buildCapabilityCatalog(fixture, () => 'dsh-zz-pkg', describeFake);
  const detailNames = [];
  for (const line of text.split('\n')) {
    // 明细行的形状：`  - <名字>：<说明>` 或 `  - <名字>`（没描述时只有名字）。
    const m = /^ {2}- ([^\s：:]+)(?:[：:]|$)/.exec(line);
    if (m) detailNames.push(m[1]);
  }
  if (detailNames.length === 0) throw new Error('一条明细行都没解析到（夹具或输出格式变了？）');
  const extra = [...new Set(detailNames.filter((name) => !fixture.includes(name)))];
  if (extra.length > 0) throw new Error(`夹具外的名字：${extra.join('、')}`);
  return true;
});

check('实现里没有任何「这台机器才有的组名/前缀」（换台没有它们的机器也不该冒出来）', () => {
  // ★ 这五个前缀在本仓 lib/index.js 里出现 0 次 —— 谁把它们写进目录实现，
  //   就等于把「我这台装着 canvas/workflow」焊进了要发市场的包。
  const machineOnly = ['canvas_', 'workflow_', 'timeline_', 'feishu_', 'mnemon_', 'intake_'];
  const present = machineOnly.filter((prefix) => SRC.includes(prefix));
  if (present.length > 0) console.log(`      （命中：${present.join('、')}）`);
  return present.length === 0;
});

/* ═══════════════ 五-f 目录 token 预算 + 超预算**整组**折叠（t20，t34 收口） ═══════════════
 *
 * 用户拍板：整段目录设 token 预算（参考 MiniMax Code 约 2000）；预算不够时**整组折叠** ——
 * 一个组要么整组全展开、要么整组只给数量/名字，**绝不许「展开一半」**：
 * 那会让模型以为被截掉的那些工具不存在，比不列更糟（它们明明能用代理调）。
 *
 * ★ 2026-12-15（t34，复核 t33 的 4 条 finding）：
 *   F1 末尾提示把同一个组数了两遍 ⇒ 现在**每组只落一个档**、按最终档位只归一次类；
 *      并断言「提示里的两个数之和 == 实际被折叠/省略的组数 ≤ 总组数」。
 *   F2 预算不是硬上限（提示行不计预算 + 各块 round 相加 ≠ 整段复算）⇒ 现在按**字符数**
 *      累计、按整段 estimateTokens 判定，并**预留**提示行的最坏开销；
 *      断言「预算 ≥ 地板时，最终整段估算 ≤ 预算」在**一整段紧预算**上都成立（不是只测 400）。
 *   F3 组大小正则匹配不到前缀组表头 ⇒ 改成 `/（(\d+) 个/`，夹具**补一个前缀组**，
 *      断言前缀组同样「要么全展开、要么只给数量」。
 *   F4 前缀组折到只给数量时写「按包名查」不成立 ⇒ 指引按组类型给；断言前缀组指引不含「包名」。
 */
console.log('');
console.log('五-f、目录 token 预算：超预算按**整组**折叠，不许出现半截');

/**
 * 夹具：一个巨大包（120 个工具）+ 一个小包（2 个）+ 一个**按前缀归并**的组
 * （`zzpfx_alpha / zzpfx_beta / zzpfx_gamma` 三个**无归属**、同前缀 ≥2 ⇒ 前缀组）。
 * 全是假名字，不碰任何真工具。
 */
function bigFixture() {
  const owners = {};
  for (let i = 0; i < 120; i += 1) owners[`zz_big_tool_${i}`] = 'zz-pkg-big';
  owners.zz_small_one = 'zz-pkg-small';
  owners.zz_small_two = 'zz-pkg-small';
  owners.zzpfx_alpha = null;
  owners.zzpfx_beta = null;
  owners.zzpfx_gamma = null;
  return owners;
}
const BIG_OWNERS = bigFixture();
const BIG_NAMES = Object.keys(BIG_OWNERS);
const bigDescribe = (name) => `A long English description that eats budget for ${name}.`;
const bigBuild = (budget) => buildCapabilityCatalog(
  BIG_NAMES,
  (name) => BIG_OWNERS[name],
  bigDescribe,
  budget === undefined ? {} : { tokenBudget: budget },
);
const tokenOf = (text) => estimateTokens(text.length);

/**
 * 把目录按组解析出来：表头、**组大小**、明细行数、是否给了名字、是否给了指引行。
 *
 * ★ F3：组大小正则改成 `/（(\d+) 个/` —— 兼容两种表头：
 *   `- pkg（2 个）` 与 `- 按前缀归并：zzpfx_（3 个；这**不是**包名）`。
 *   旧写法 `/（(\d+) 个）/` 对前缀组**匹配不到** ⇒ size=0 ⇒ 前缀组整组展开会被
 *   `details === size` 误判成「半截」（假红），而且前缀组的「不许展开一半」其实没验到。
 */
function groupInfo(text) {
  const out = [];
  let cur = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('- ') || line.startsWith('未归属')) {
      const m = /（(\d+) 个/.exec(line);
      cur = { header: line, size: m ? Number(m[1]) : 0, details: 0, names: 0, hint: '' };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('  - ')) cur.details += 1;
    else if (line.startsWith('  （')) cur.hint = line;
    else if (line.startsWith('  ') && line.trim()) cur.names = line.split('、').length;
  }
  return out;
}
/** 末尾那句「为省篇幅…」里的两个计数（读不到就都是 0）。 */
function noticeCounts(text) {
  const line = text.split('\n').find((l) => l.startsWith('（为省篇幅：')) || '';
  const folded = Number((/(\d+) 个组只给了名字或数量/.exec(line) || [])[1] || 0);
  const omitted = Number((/(\d+) 个组整个省略/.exec(line) || [])[1] || 0);
  return { line, folded, omitted };
}
/** 每组当前落在哪一档：expanded / names / hint / omitted（不在目录里）。 */
function tierOf(g) {
  if (!g) return 'omitted';
  if (g.details > 0) return 'expanded';
  if (g.hint) return 'hint';
  if (g.names > 0) return 'names';
  return 'omitted';
}
const TIERS = ['expanded', 'names', 'hint', 'omitted'];

const budgetFull = bigBuild(1000000);
const fullGroups = groupInfo(budgetFull);
check('五-f.0 夹具立住：含包组（120 / 2）与**按前缀归并**的组（3）—— 三类组都在', () => (
  fullGroups.length === 3
  && fullGroups.some((g) => g.header.includes('zz-pkg-big') && g.size === 120)
  && fullGroups.some((g) => g.header.includes('zz-pkg-small') && g.size === 2)
  && fullGroups.some((g) => g.header.includes('按前缀归并') && g.header.includes('zzpfx_') && g.size === 3)
));
check('五-f.1 给足预算时**全部**组都整组展开（120 + 2 + 3 全有明细行）', () => (
  fullGroups.reduce((n, g) => n + g.details, 0) === BIG_NAMES.length
));

const budgetTight = bigBuild(400);
check('五-f.2 预算 400 ⇒ 整段估算 ≤ 400（用实现同一个 estimateTokens 复算）', () => (
  tokenOf(budgetTight) <= 400
));
check('五-f.3 ★★★ 超预算时**没有半截组**（每组的明细行数 = 0 或 = 组内工具数；**前缀组也算**）', () => (
  groupInfo(budgetTight).every((g) => g.size > 0 && (g.details === 0 || g.details === g.size))
));
check('五-f.4 巨大的那个组被**整组**折叠（0 条明细），小包仍整组展开（2 条明细）', () => (
  groupInfo(budgetTight).some((g) => g.header.includes('zz-pkg-big') && g.details === 0)
    && groupInfo(budgetTight).some((g) => g.header.includes('zz-pkg-small') && g.details === 2)
));
check('五-f.5 折叠了就要**说出来**（模型得知道目录不是全部，回去查清单）', () => (
  /为省篇幅：/.test(budgetTight) && /tool_visibility_list/.test(budgetTight)
));
check('五-f.6 预算常量默认 2000（可被配置项 catalogTokenBudget 覆盖）', () => (
  CATALOG_TOKEN_BUDGET === 2000
));
check('五-f.7 不给预算 ⇒ 用默认 2000（不是「不限」）', () => (
  groupInfo(bigBuild(undefined)).some((g) => g.details === 0)
));

/* ── F1（t34）：同一个组**只归一次类** —— 提示里的两个数之和 == 实际折叠+省略的组数 ── */

/** 按实际输出算出「有几组被折叠（names/hint）、几组被省略（不在输出里）」。 */
function countByTier(text) {
  const groups = groupInfo(text);
  const byTier = { expanded: 0, names: 0, hint: 0, omitted: 0 };
  for (const g of groups) byTier[tierOf(g)] += 1;
  // 总组数 = 夹具里的 3 个组（big / small / prefix）
  byTier.omitted = 3 - (byTier.expanded + byTier.names + byTier.hint);
  return byTier;
}
for (const [tag, budget] of [['400', 400], ['564', 564], ['55', 55], ['106', 106], ['614', 614]]) {
  check(`五-f.8 [${tag}] 提示里两个计数之和 == 实际折叠/省略的组数（≤ 总组数 3，绝不重复计数）`, () => {
    const text = bigBuild(budget);
    const n = noticeCounts(text);
    const byTier = countByTier(text);
    const folded = byTier.names + byTier.hint;
    const omitted = byTier.omitted;
    const okFolded = n.folded === folded;
    const okOmitted = n.omitted === omitted;
    const okSum = (n.folded + n.omitted) === (folded + omitted) && (n.folded + n.omitted) <= 3;
    if (!(okFolded && okOmitted && okSum)) {
      throw new Error(`budget=${budget} 提示={folded:${n.folded}, omitted:${n.omitted}} 实际={folded:${folded}, omitted:${omitted}} line=${n.line}`);
    }
    return true;
  });
}

/* ── F2（t34）：预算是**硬上限** —— 对「预算 ≥ 地板」的每个值都成立，不是只测 400 ── */

/** 地板：最小的、输出估算 ≤ 预算 的预算值（低于它时输出保底那三行，超预算是**故意**的）。 */
const FLOOR = (() => {
  for (let b = 1; b <= 300; b += 1) if (tokenOf(bigBuild(b)) <= b) return b;
  return -1;
})();
check('五-f.9 地板存在且 ≤ 80（低于它的预算是「保底输出」：两行头部 + 一句提示）', () => (
  FLOOR > 0 && FLOOR <= 80
));
check('五-f.10 ★★★ 硬上限：预算从地板到 900 的**每一个值**，最终整段估算都 ≤ 预算（不是只测 400）', () => {
  const over = [];
  for (let b = FLOOR; b <= 900; b += 1) {
    const tok = tokenOf(bigBuild(b));
    if (tok > b) over.push([b, tok]);
  }
  if (over.length > 0) throw new Error(`超预算的预算值 ${over.length} 个，例如 ${JSON.stringify(over.slice(0, 5))}`);
  return true;
});
check('五-f.11 预算低于地板 ⇒ 输出就是保底那三行（头部两行 + 提示）；地板之上才长出来', () => {
  const floorText = bigBuild(1);
  const lines = floorText.split('\n');
  let allBelowSame = true;
  for (let b = 1; b < FLOOR; b += 1) if (bigBuild(b) !== floorText) allBelowSame = false;
  // 地板 = 保底文本自己的估算（55）：到了地板才「不超」；再往上、预算够了才长出更多行。
  return lines.length === 3
    && lines[2].startsWith('（为省篇幅：')
    && allBelowSame
    && tokenOf(floorText) === FLOOR
    && bigBuild(FLOOR + 30) !== floorText;
});
check('五-f.12 地板以下超出的最大 token 数有界（< 地板值）—— 不属于「硬上限」的部分要说得出来', () => {
  let worst = 0;
  for (let b = 1; b < FLOOR; b += 1) {
    const tok = tokenOf(bigBuild(b));
    worst = Math.max(worst, tok - b);
  }
  return worst > 0 && worst < FLOOR;
});

/** 扫预算找一个满足条件的预算（返回 -1 = 没找到）—— 不写死 106/74 这类会随实现漂的数字。 */
function findBudget(pred, max = 1500) {
  for (let b = 1; b <= max; b += 1) if (pred(b)) return b;
  return -1;
}

/* ── F3（t34）：前缀组也受「整组」约束，且组大小真的被解析出来 ── */

check('五-f.13 前缀组表头被正则解析出大小 = 3（旧的 `/（(\\d+) 个）/` 这里读成 0）', () => {
  const g = fullGroups.find((x) => x.header.includes('按前缀归并'));
  return !!g && g.size === 3;
});
check('五-f.14 前缀组同样「要么全展开、要么只给数量」：扫预算 1..900，每组每档都不许出现半截', () => {
  const offenders = [];
  for (let b = 1; b <= 900; b += 1) {
    for (const g of groupInfo(bigBuild(b))) {
      if (g.size === 0) offenders.push([b, g.header, 'size=0']);
      if (g.details !== 0 && g.details !== g.size) offenders.push([b, g.header, `details=${g.details}/${g.size}`]);
    }
  }
  if (offenders.length > 0) throw new Error(`半截/解析失败：${JSON.stringify(offenders.slice(0, 5))}`);
  return true;
});
check('五-f.15 前缀组三档都真实可达（展开 / 只给名字 / 只给数量）—— 不是只有展开一种（扫预算，不写死）', () => {
  const seen = new Set();
  for (let b = 1; b <= 1500; b += 1) {
    const g = groupInfo(bigBuild(b)).find((x) => x.header.includes('按前缀归并'));
    if (g) seen.add(tierOf(g));
  }
  seen.add(tierOf(groupInfo(bigBuild(1000000)).find((x) => x.header.includes('按前缀归并'))));
  return seen.has('expanded') && seen.has('names') && seen.has('hint');
});

/* ── F4（t34）：指引按组类型给 —— 前缀组没有包名，不许叫它「按包名查」 ── */

check('五-f.16 ★★ 前缀组折到「只给数量」时，指引说的是**前缀**、不是「包名」', () => {
  const b = findBudget((x) => {
    const g = groupInfo(bigBuild(x)).find((y) => y.header.includes('按前缀归并'));
    return !!g && g.hint !== '';
  });
  if (b < 0) return false;
  const g = groupInfo(bigBuild(b)).find((x) => x.header.includes('按前缀归并'));
  return !!g && g.hint.includes('前缀') && !g.hint.includes('包名');
});
check('五-f.17 包组折到「只给数量」时，指引仍说「按包名查」（该有的没丢）', () => {
  const b = findBudget((x) => {
    const g = groupInfo(bigBuild(x)).find((y) => y.header.includes('zz-pkg'));
    return !!g && g.hint !== '';
  });
  if (b < 0) return false;
  const g = groupInfo(bigBuild(b)).find((x) => x.header.includes('zz-pkg'));
  return !!g && g.hint.includes('按包名');
});
check('五-f.18 末尾提示不写「<包名>」（被折叠的可能是前缀组 / 孤立名，它们没有包名）', () => {
  const texts = [55, 106, 400, 564, 614, 700].map((b) => bigBuild(b));
  return texts.every((t) => {
    const n = noticeCounts(t);
    return n.line !== '' && !n.line.includes('<包名>') && n.line.includes('tool_visibility_list');
  });
});
check('五-f.19 三类组都真的会落进「省篇幅」的某一档（大包/小包/前缀组；提示必须存在）', () => {
  let sawFoldedOrOmittedPrefix = false;
  let sawFoldedOrOmittedPackage = false;
  for (let b = 1; b <= 900; b += 1) {
    for (const g of groupInfo(bigBuild(b))) {
      if (tierOf(g) === 'names' || tierOf(g) === 'hint') {
        if (g.header.includes('按前缀')) sawFoldedOrOmittedPrefix = true;
        if (g.header.includes('zz-pkg')) sawFoldedOrOmittedPackage = true;
      }
    }
    if (sawFoldedOrOmittedPrefix && sawFoldedOrOmittedPackage) break;
  }
  return sawFoldedOrOmittedPrefix && sawFoldedOrOmittedPackage;
});


/* ── F1/F2（t36，t35 复核的两条 low）：省略要点名 / reserve 按需扣 ── */

/** 夹具里三个组的 label（被省略时提示里点名的就是这些）。 */
const BIG_LABELS = ['zz-pkg-big', 'zz-pkg-small', '前缀组 zzpfx_'];
/** 提示里「整个省略（…）」括号里列出来的名字。 */
function omittedLabelsIn(text) {
  const line = text.split('\n').find((l) => l.startsWith('（为省篇幅：')) || '';
  const m = /整个省略（([^）]*)）/.exec(line);
  return m ? m[1].split('、') : [];
}
/** 按实际输出算：哪些 label 对应的组**没出现在目录里**（= 被整个省略）。 */
function expectedOmitted(text) {
  return BIG_LABELS.filter((label) => {
    if (label === 'zz-pkg-big') return !text.includes('- zz-pkg-big（');
    if (label === 'zz-pkg-small') return !text.includes('- zz-pkg-small（');
    return !text.includes('按前缀归并：zzpfx_（');
  });
}

const BIG_FULL = bigBuild(1000000);
const FULL_NEED = tokenOf(BIG_FULL);

check('五-f.20 [t36 F2] 预算**刚好够全展开**时不扣 reserve：输出就是全展开那版、没有提示行', () => (
  bigBuild(FULL_NEED) === BIG_FULL && !/为省篇幅/.test(bigBuild(FULL_NEED))
));
check('五-f.21 [t36 F2] 比「刚好够」少 1 个 token ⇒ 才开始折叠并出现提示（边界没被 reserve 前移）', () => (
  bigBuild(FULL_NEED - 1) !== BIG_FULL && /为省篇幅/.test(bigBuild(FULL_NEED - 1))
));
check('五-f.22 [t36 F1] ★★ 被「整个省略」的组**点名**：扫预算 1..900，凡提示里有省略计数 ⇒ 括号里的名字 == 实际被省略的那几个组', () => {
  const bad = [];
  let sawOmitted = 0;
  for (let b = 1; b <= 900; b += 1) {
    const text = bigBuild(b);
    const expected = expectedOmitted(text);
    const named = omittedLabelsIn(text);
    const n = noticeCounts(text);
    if (expected.length !== n.omitted) bad.push([b, 'count', n.omitted, expected.length]);
    if (named.slice().sort().join('|') !== expected.slice().sort().join('|')) bad.push([b, 'names', named, expected]);
    if (expected.length > 0) sawOmitted += 1;
  }
  if (bad.length > 0) throw new Error(`省略点名对不上：${JSON.stringify(bad.slice(0, 5))}`);
  return sawOmitted > 0;   // 不能是空转（这个夹具里真的有被省略的预算）
});
check('五-f.23 [t36 F1] 点名的是**真名字**：至少一个预算的提示里出现夹具的组名（不是「某组」）', () => {
  for (let b = 1; b <= 200; b += 1) {
    const named = omittedLabelsIn(bigBuild(b));
    if (named.length > 0) return named.every((x) => BIG_LABELS.includes(x));
  }
  return false;
});
check('五-f.24 [t36 F1] 硬上限在**点名之后**仍然成立：预算 FLOOR..900 每个值最终估算 ≤ 预算，且地板跟着提示一起变长仍 ≤ 80', () => (
  FLOOR <= 80 && (() => {
    for (let b = FLOOR; b <= 900; b += 1) if (tokenOf(bigBuild(b)) > b) return false;
    return true;
  })()
));


/* ═══════════════ 五-c 能力说明截断不切断单词（2026-12-11 审查员发现） ═══════════════ */

console.log('');
console.log('五-c、能力说明截断不切在单词中间（退到最近的空格再截）');

/**
 * 取一条描述在明细里的 purpose（走公开路径 buildListDetail → purposeOf，不直接调私有函数）。
 * @param {string} description
 * @param {string} [name]
 * @returns {string}
 */
function purposeOfDescription(description, name = 'zz_purpose_probe') {
  const rows = [{ name, description, parameters: null, package: '', packageZh: '', hidden: false }];
  const tool = buildListDetail(rows, name, 5).tools[0];
  return tool ? tool.purpose : '';
}

/* ★ 名字里带单词、且第 119 个字符正好落在 `repository` 中间（前 115 个 A 之后是空格）。 */
const MID_WORD_DESC = `${'A'.repeat(115)} repository and branch`;

check('长描述截断后末尾不是半截词（第 119 字落在单词中间时退到空格）', () => {
  const purpose = purposeOfDescription(MID_WORD_DESC);
  if (!purpose.endsWith('…')) return false;
  const body = purpose.slice(0, -1);
  const lastWord = body.split(/\s+/).pop();
  if (!lastWord) return false;
  // 最后一个词在原描述里必须**后面跟着边界**（空格/标点/结尾）⇒ 它是完整的词，不是被切的半截。
  const at = MID_WORD_DESC.indexOf(lastWord);
  const after = MID_WORD_DESC.slice(at + lastWord.length, at + lastWord.length + 1);
  return at >= 0 && (after === '' || /[\s,.;:!?]/.test(after));
});

check('回退之后仍然带省略号、长度不超过原上限（≤120）', () => {
  const purpose = purposeOfDescription(MID_WORD_DESC);
  return purpose.endsWith('…') && purpose.length <= 120;
});

check('短描述（≤120 字）一个字都不改（回归）', () => {
  const short = 'Read a background job: output since the previous read.';
  return purposeOfDescription(short) === short;
});

check('中文长描述保持按字符切（没有空格可退，行为不变）', () => {
  const zh = '中'.repeat(200);
  return purposeOfDescription(zh) === `${'中'.repeat(119)}…`;
});

check('整句一个空格都没有 ⇒ 保持原来的按字符切', () => {
  const noSpace = 'A'.repeat(200);
  return purposeOfDescription(noSpace) === `${'A'.repeat(119)}…`;
});

/* ═══════════════ 五-d 工具说明：中英双语关键词（2026-12-12 用户拍板） ═══════════════ */

console.log('');
console.log('五-d、工具说明要求「同一个意思用中英文各写一遍」（不再限定单一语言）');

check('源码里不再出现「只支持某种语言」的限定说法', () => {
  // ★ 用拼接写，免得自检自己变成第 2 处命中（同 t5 旧文件名那套）。
  return !SRC.includes('只支持' + '英文');
});

check('keyword 参数说明写明了「中英文各写一遍」并给了中英成对示例', () => {
  return SRC.includes('同一个意思请用中英文各写一遍') && SRC.includes('例如 密钥 vault、截图 screenshot');
});

check('「怎么填」那行也写明了「中英文各写一遍」并给了中英成对示例', () => {
  return SRC.includes('同一个意思用中英文各写一遍并用空格分开') && SRC.includes('记忆 memory、团队 team、截图 screenshot');
});

/**
 * 真机同款的中英组合搜索：描述**照真机原文**（这些工具的官方描述就是英文）。
 *
 * ★ 为什么用真描述：这条断言要证明的正是「中文单搜命中不了、补一个英文词就命中」。
 */
const BILINGUAL_POOL = [
  { name: 'vault_apply', description: 'Write the configuration of one plugin into the configuration of the plugin: the directory, the repository and the branch.', package: 'dsh-secret-vault', packageZh: '', hidden: true },
  { name: 'cua_driver_native__get_desktop_state', description: 'Capture the full display in true screen pixels with no downscale.', package: '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native', packageZh: '', hidden: true },
  { name: 'create_worktree', description: 'Create a new Git branch and worktree from a local commit, branch, or tag, then change this session working directory.', package: '@deepseek-ai/dsh-experimental-tool-worktree', packageZh: '', hidden: true },
];

check('真机：只搜中文「密钥」命中不了英文描述的工具（这是原来的痛点）', () => {
  const detail = buildListDetail(BILINGUAL_POOL, '密钥', 20);
  return !detail.tools.some((tool) => tool.name === 'vault_apply');
});

check('真机：「密钥 vault」中英各写一遍 ⇒ 命中 vault_apply', () => {
  const detail = buildListDetail(BILINGUAL_POOL, '密钥 vault', 20);
  return detail.tools.some((tool) => tool.name === 'vault_apply');
});

check('真机：「截图 screenshot」⇒ 命中 cua_driver_native__get_desktop_state', () => {
  const detail = buildListDetail(BILINGUAL_POOL, '截图 screenshot', 20);
  return detail.tools.some((tool) => tool.name === 'cua_driver_native__get_desktop_state');
});

check('真机：「工作树 worktree」⇒ 命中 create_worktree（且排在第一位）', () => {
  const detail = buildListDetail(BILINGUAL_POOL, '工作树 worktree', 20);
  return detail.tools.length > 0 && detail.tools[0].name === 'create_worktree';
});

/* ═══════════════ ⑥ 被收起的工具有用途与参数（bug 2a，2026-12-11） ═══════════════ */

console.log('');
console.log('六、被收起的工具在明细里有用途与参数（不再「（无描述）」「无参数」）');

/**
 * 被收起的工作树工具（真机名；描述与参数照真机抄：英文描述 + 2 个参数属性）。
 *
 * ★ 为什么用它当样本：它的**名字是英文、描述是英文、归属为空** ——
 *   既能考「描述从哪儿来」，又能考「中文关键词能不能搜到它」。
 */
const HIDDEN_WORKTREE = 'create_worktree';
const WORKTREE_DESCRIPTION = 'Create a new Git branch and worktree from the current HEAD, then switch into it. Use it when you need an isolated workspace for a task.';
const WORKTREE_PARAMETERS = {
  type: 'object',
  properties: {
    branch: { type: 'string', description: '新分支的名字' },
    base: { type: 'string', description: '从哪个提交切出去' },
  },
  required: ['branch'],
};

/**
 * 假宿主视图（真机形状：Map / Set）。
 *
 * ★★ 2026-12-12 更正（这条更正本身就是一个真 bug）：以前这里把被收起工具放进了
 *   `registrations`，注释还写着「被收起的不在 visible 里、但 registrations 是完整注册表」
 *   —— **那句话是错的**。宿主 `view(scope)` 的写法是：
 *     if (layers.every((layer) => layer.admits(name))) {
 *       visible.set(name, registration.definition);
 *       registrations.set(name, registration);   // ← 同一个准入判断
 *     }
 *   收起（restrict）正好让 agent scope 的 admits 变 false ⇒ 被收起工具在**这个 scope 的
 *   visible / registrations 里都不存在**，只在 knownNames / restrictableNames 留名字。
 *   ⇒ 于是「从 registrations 取描述」在真机上永远取不到（这就是 0.1.3 没生效的根因）。
 *   正确来源是**全局视图**（`tools.view()` 不传 scope）：restrict 只作用于 agent scope。
 *
 * 口径：
 *   · 默认（agent 视图）= 真实形状：被收起工具**不进** visible / registrations，只留名字；
 *   · `forGlobal: true` = 全局视图：**含**被收起工具的 visible / registrations
 *     （这才是能补出描述的那一份）；
 *   · `withDefinitions: false` = 宿主完全没给定义（测退化路径：显示「（无描述）」）。
 *
 * @param {{withDefinitions?: boolean, forGlobal?: boolean}} [options]
 * @returns {object}
 */
function fakeHostView(options = {}) {
  const withDefinitions = options.withDefinitions !== false;
  const forGlobal = options.forGlobal === true;
  const visible = new Map();
  const registrations = new Map();
  const visibleDefinition = { name: VISIBLE_TOOL, description: 'Run a Bash command.', parameters: null };
  visible.set(VISIBLE_TOOL, visibleDefinition);
  registrations.set(VISIBLE_TOOL, { definition: visibleDefinition });
  // ★ 被收起工具：只有**全局视图**才带它（且要 withDefinitions）；agent 视图里它不存在。
  if (forGlobal && withDefinitions) {
    registrations.set(HIDDEN_WORKTREE, {
      definition: { name: HIDDEN_WORKTREE, description: WORKTREE_DESCRIPTION, parameters: WORKTREE_PARAMETERS },
    });
  }
  return {
    visible,
    registrations,
    knownNames: new Set([VISIBLE_TOOL, HIDDEN_WORKTREE]),
    restrictableNames: new Set([VISIBLE_TOOL, HIDDEN_WORKTREE]),
  };
}

/**
 * 假宿主：`schemas()` 只给**看得见的**那些（被收起的已经不在里面 —— 这正是 bug 2a 的根因）。
 *
 * ★ 真机语义（2026-12-12）：
 *   · `tools.view(agent)` = 该会话视图 —— 被收起工具**不在**它的 visible/registrations 里；
 *   · `tools.view()`（不传 scope）= 全局视图 —— 含被收起工具（restrict 只作用于 agent scope）。
 *   ★ 所以「被收起的工具有描述」这条路**必须**靠全局视图；抽掉它就会退化成占位。
 *
 * @param {{withDefinitions?: boolean, globalHasHidden?: boolean}} [options]
 *   globalHasHidden=false ⇒ 模拟「全局视图也拿不到被收起工具」（反向验证用）
 * @returns {object}
 */
function fakeHostCtx(options = {}) {
  const globalHasHidden = options.globalHasHidden !== false;
  const agentView = fakeHostView({ ...options, forGlobal: false });
  const globalView = fakeHostView({ ...options, forGlobal: globalHasHidden });
  return {
    tools: {
      schemas: () => FAKE_SCHEMAS,
      executable: (name) => name === VISIBLE_TOOL,
      // ★ 不传 scope = 全局视图；传了就返回该会话的视图 —— 与真机同一套语义。
      view: (agent) => (agent === undefined || agent === null ? globalView : agentView),
    },
  };
}

/**
 * 把清单条目变成清单行（跟 lib/index.js 里 execute 那段同形）。
 * @param {Array<object>} catalog
 * @param {Set<string>} hiddenNames
 * @returns {Array<object>}
 */
function catalogToRows(catalog, hiddenNames) {
  return catalog.map((entry) => ({
    name: entry.name,
    description: entry.description,
    parameters: entry.parameters ?? null,
    package: '',
    packageZh: '',
    hidden: hiddenNames.has(entry.name),
  }));
}

const HOST_CTX = fakeHostCtx();
const HOST_AGENT = { id: 'zz-fake-agent', ctx: HOST_CTX };
const CATALOG_HOST = await fallbackCatalog(HOST_CTX, HOST_AGENT, new Set([HIDDEN_WORKTREE]));
const POOL_HOST = catalogToRows(CATALOG_HOST, new Set([HIDDEN_WORKTREE]));

// 宿主**没给定义**的那一份（模拟老宿主 / 读不到定义）：必须退化成占位，不许抛错、不许编。
const NO_DEF_CTX = fakeHostCtx({ withDefinitions: false });
const NO_DEF_AGENT = { id: 'zz-fake-agent', ctx: NO_DEF_CTX };
const CATALOG_NO_DEF = await fallbackCatalog(NO_DEF_CTX, NO_DEF_AGENT, new Set([HIDDEN_WORKTREE]));
const POOL_NO_DEF = catalogToRows(CATALOG_NO_DEF, new Set([HIDDEN_WORKTREE]));

/* ★★★ 2026-12-14（t32，复核 t30-F1 / t31 顺带记录）：**M3 的专属夹具 —— schema 侧什么都不给**。
 *
 * 洞（t30-F1）：`--mutate` 的 M3 删掉「用宿主视图定义补描述」那一行后自检照样全绿 ⇒ 守卫空转。
 * 原因：上面的 HOST_CTX 夹具里**插件级 ctx 与 agent.ctx 是同一个 tools** ⇒
 *   `readToolSchemas(ctx, agent)` 已经能从宿主定义里取到描述（`byName` 命中）
 *   ⇒ 删掉兜底那一行结果不变（两源等价）。
 * 真机形状：`fallbackCatalog(ctx, exec?.agent, hiddenNames)`（lib/index.js:5192）里两处 tools 可以不同 ——
 *   插件级 `ctx.tools` 若给不出条目，描述就**只能**靠 `definitions`
 *   （fallbackCatalog 里 `?? catalogEntryFromDefinition(name, definitions)`）那一条路。
 * ⇒ 本夹具就按这个形状：外层 `ctx.tools` 给空视图（schema 侧 0 条），`agent.ctx.tools` 给完整定义
 *   （被收起工具的完整描述只在全局视图里）。删掉那一行 ⇒ 描述退回「（无描述）」⇒ 下面那条断言当场红。
 */
const SCHEMAS_EMPTY_CTX = {
  tools: {
    schemas: () => [],
    view: () => ({ visible: new Map(), registrations: new Map(), knownNames: [], restrictableNames: [] }),
  },
};
const SCHEMAS_EMPTY_AGENT = { id: 'zz-fake-agent', ctx: { tools: HOST_CTX.tools } };
const CATALOG_DEF_ONLY = await fallbackCatalog(SCHEMAS_EMPTY_CTX, SCHEMAS_EMPTY_AGENT, new Set([HIDDEN_WORKTREE]));
const POOL_DEF_ONLY = catalogToRows(CATALOG_DEF_ONLY, new Set([HIDDEN_WORKTREE]));

check('被收起的工具确实进了清单（名字列得出来）', () => {
  return CATALOG_HOST.some((entry) => entry.name === HIDDEN_WORKTREE);
});

// ★★★ 2026-12-14（t32，复核 t30-F1）：这条断言**改读 M3 专属夹具**（POOL_DEF_ONLY）：
//   schema 侧（readToolSchemas）0 条 ⇒ 描述只能来自「宿主视图定义补描述」那一行
//   ⇒ 变异 M3 删掉 `?? catalogEntryFromDefinition(name, definitions)` 之后这里当场变红。
//   （以前读 POOL_HOST：那里两源等价，M3 删了也绿 ⇒ 守卫空转。）
check('被收起的工具有真实描述（不是「（无描述）」）', () => {
  const detail = buildListDetail(POOL_DEF_ONLY, 'create_worktree', 20);
  const hit = detail.tools.find((tool) => tool.name === HIDDEN_WORKTREE);
  return Boolean(hit) && typeof hit.purpose === 'string' && hit.purpose.length > 0 && hit.purpose !== '（无描述）';
});

check('被收起的工具有真实参数（不是「无参数」）', () => {
  const detail = buildListDetail(POOL_HOST, 'create_worktree', 20);
  const hit = detail.tools.find((tool) => tool.name === HIDDEN_WORKTREE);
  return Boolean(hit) && typeof hit.params === 'string' && hit.params.length > 0 && hit.params !== '无参数';
});

check('被收起的工具仍然标成 hidden（模型知道要走代理调）', () => {
  const detail = buildListDetail(POOL_HOST, 'create_worktree', 20);
  const hit = detail.tools.find((tool) => tool.name === HIDDEN_WORKTREE);
  return Boolean(hit) && hit.hidden === true;
});

check('读不到定义时不抛错（清单照常列出来）', () => {
  return CATALOG_NO_DEF.some((entry) => entry.name === HIDDEN_WORKTREE);
});

check('读不到定义时不编描述（退化成「（无描述）」占位）', () => {
  const detail = buildListDetail(POOL_NO_DEF, 'create_worktree', 20);
  const hit = detail.tools.find((tool) => tool.name === HIDDEN_WORKTREE);
  return Boolean(hit) && hit.purpose === '（无描述）' && hit.params === '无参数';
});

/* ═══════════════ ⑥-b 真机形状 + 全局视图（2026-12-12：0.1.3 没生效的根因） ═══════════════ */

console.log('');
console.log('六-b、真实宿主形状：被收起工具只在全局视图里有定义（agent 视图里没有）');

/**
 * ★ 反向验证用的宿主：**全局视图里也没有**被收起工具。
 *
 * 它证明下面那条「全局视图补定义」的断言不是恒绿 —— 抽掉这份全局视图，
 * 描述就必须退回「（无描述）」占位（与真机 0.1.3 的症状一模一样）。
 */
const NO_GLOBAL_CTX = fakeHostCtx({ globalHasHidden: false });
const NO_GLOBAL_AGENT = { id: 'zz-fake-agent', ctx: NO_GLOBAL_CTX };
const CATALOG_NO_GLOBAL = await fallbackCatalog(NO_GLOBAL_CTX, NO_GLOBAL_AGENT, new Set([HIDDEN_WORKTREE]));
const POOL_NO_GLOBAL = catalogToRows(CATALOG_NO_GLOBAL, new Set([HIDDEN_WORKTREE]));

check('假视图是真实形状：被收起工具不在 agent 视图的 registrations / visible 里（只在名字表里）', () => {
  const agentView = HOST_CTX.tools.view(HOST_AGENT);
  const globalView = HOST_CTX.tools.view();
  return !agentView.registrations.has(HIDDEN_WORKTREE)
    && !agentView.visible.has(HIDDEN_WORKTREE)
    && agentView.knownNames.has(HIDDEN_WORKTREE)
    && agentView.restrictableNames.has(HIDDEN_WORKTREE)
    && agentView !== globalView;
});

check('全局视图（view() 不传 agent）里有被收起工具的完整定义', () => {
  const globalView = HOST_CTX.tools.view();
  const registration = globalView.registrations.get(HIDDEN_WORKTREE);
  return Boolean(registration)
    && Boolean(registration.definition)
    && registration.definition.description === WORKTREE_DESCRIPTION;
});

check('真实形状 + 全局视图 ⇒ 被收起工具仍取到真实描述与参数（「全局视图补定义」这条修复的验收点）', () => {
  const detail = buildListDetail(POOL_HOST, 'create_worktree', 20);
  const hit = detail.tools.find((tool) => tool.name === HIDDEN_WORKTREE);
  return Boolean(hit)
    && hit.purpose.includes('Create a new Git branch and worktree')
    && hit.params.includes('branch');
});

check('抽掉全局视图 ⇒ 退回「（无描述）」占位（证明上一条不是恒绿）', () => {
  const detail = buildListDetail(POOL_NO_GLOBAL, 'create_worktree', 20);
  const hit = detail.tools.find((tool) => tool.name === HIDDEN_WORKTREE);
  return Boolean(hit) && hit.purpose === '（无描述）' && hit.params === '无参数';
});

/* ═══════════════ ⑥-c 三份可见性数字必须同一套口径（2026-12-12 t21） ═══════════════ */

console.log('');
console.log('六-c、三份可见性数字同一套口径（现算清单 / runtime 诊断 / 收窄记录）');

/**
 * 合成一份「三态齐全」的宿主（**全部合成名字**，绝不碰真实工具名）：
 *   · zz_alpha / zz_beta / zz_gamma  → 常驻（不在收起名单里）
 *   · zz_hidden1 / zz_hidden2        → 已收起（收起名单点名）
 *   · zz_own                          → 收不掉（在 knownNames 里、但不在 restrictableNames 里）
 * 于是常驻 3 + 收起 2 + 收不掉 1 = 总数 6 —— 三个数字都非零，等式才有区分力。
 */
const COUNTS_HOST = ['zz_alpha', 'zz_beta', 'zz_gamma', 'zz_hidden1', 'zz_hidden2', 'zz_own'];
const COUNTS_RESTRICTABLE = ['zz_alpha', 'zz_beta', 'zz_gamma', 'zz_hidden1', 'zz_hidden2'];
const COUNTS_HIDDEN_CFG = ['zz_hidden1', 'zz_hidden2'];

const makeCountsView = () => ({
  visible: new Map([['zz_alpha', {}], ['zz_beta', {}], ['zz_gamma', {}]]),
  registrations: new Map(),
  knownNames: new Set(COUNTS_HOST),
  restrictableNames: new Set(COUNTS_RESTRICTABLE),
});

const COUNTS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tv-counts-'));
const countsHandlers = new Map();
const registeredTools = new Map();
const countsCtx = {
  on(event, handler) { countsHandlers.set(event, handler); return () => {}; },
  effect(fn) { const result = fn(); return typeof result === 'function' ? result : () => {}; },
  tools: {
    register(definition) {
      if (definition && typeof definition.name === 'string') registeredTools.set(definition.name, definition);
      return () => {};
    },
    schemas() { return []; },
  },
  logger: { warn() {}, info() {}, log() {} },
  get(name) {
    if (name === 'systemPrompt') return { section() { return () => {}; }, tools() { return () => {}; } };
    return undefined;
  },
};

apply(countsCtx, {
  narrow: true,
  packageResident: true,
  hiddenTools: COUNTS_HIDDEN_CFG,
  mainAgentReadOnly: false,
  dataDir: COUNTS_DATA_DIR,
});

const countsAgent = {
  id: 'zz-counts-agent',
  session: { header: { delegationDepth: 0 } },
  ctx: {
    tools: {
      view: makeCountsView,
      restrict: () => () => {},
      schemas: () => [],
      register: () => () => {},
    },
  },
};

const onCreatedCounts = countsHandlers.get('agent/created');
if (typeof onCreatedCounts === 'function') onCreatedCounts({ agent: countsAgent });

/** 读插件写下的 runtime.json 诊断（收窄那一跳刚写完）。 */
function readCountsDiagnose() {
  try {
    return JSON.parse(fs.readFileSync(path.join(COUNTS_DATA_DIR, 'runtime.json'), 'utf8')).diagnose ?? null;
  } catch { return null; }
}

const countsDiag = readCountsDiagnose();
const pbCounts = countsDiag?.protectBreakdown?.counts ?? null;
const lrCounts = countsDiag?.lastRestrict?.counts ?? null;
// 现算那一份：同一份配置再算一次三态（清单工具走的就是这条）。
const countsRuntime = {
  config: {
    narrow: true,
    packageResident: true,
    hiddenTools: COUNTS_HIDDEN_CFG,
    mainAgentReadOnly: false,
    defaultNewToolResident: true,
  },
  diagnose: {},
  log: { warn() {} },
};
const liveStates = computeToolStates(countsRuntime, countsAgent.ctx, countsAgent);
const liveCounts = visibilityCounts(liveStates);

/** 只取四个「四舍五入后必须一致」的数（extraVisible 只对「看得见」有意义，单列）。 */
function coreCounts(counts) {
  if (!counts) return null;
  return { total: counts.total, resident: counts.resident, hidden: counts.hidden, unrestrictable: counts.unrestrictable };
}

check('三份数字都存在（诊断 / 收窄记录 / 现算）', () => {
  return Boolean(pbCounts) && Boolean(lrCounts) && Boolean(liveCounts);
});

check('收窄记录与 runtime 诊断：总数/常驻/收起/收不掉 完全一致', () => {
  return JSON.stringify(coreCounts(pbCounts)) === JSON.stringify(coreCounts(lrCounts));
});

check('现算清单与 runtime 诊断：总数/常驻/收起/收不掉 完全一致', () => {
  return JSON.stringify(coreCounts(pbCounts)) === JSON.stringify(coreCounts(liveCounts));
});

check('三份都满足 常驻 + 收起 + 收不掉 = 总数（等式成立，且三类都非零）', () => {
  return [pbCounts, lrCounts, liveCounts].every((counts) => Boolean(counts)
    && counts.resident + counts.hidden + counts.unrestrictable === counts.total
    && counts.resident > 0 && counts.hidden > 0 && counts.unrestrictable > 0);
});

check('protectBreakdown 的旧字段都从 counts 推导（不是另算一套）', () => {
  const pb = countsDiag?.protectBreakdown;
  if (!pb || !pbCounts) return false;
  return pb.total === pbCounts.total
    && pb.visibleCount === pbCounts.resident + pbCounts.unrestrictable
    && pb.collectibleCount === pbCounts.hidden;
});

check('lastRestrict 的旧字段都从 counts 推导（不是另算一套）', () => {
  const last = countsDiag?.lastRestrict;
  if (!last || !lrCounts) return false;
  return last.total === lrCounts.total
    && last.denyCount === lrCounts.hidden
    && last.keptCount === lrCounts.resident + lrCounts.unrestrictable;
});

check('diagnose 的 denyCount / keptCount 也是同一套数字', () => {
  return Boolean(countsDiag) && countsDiag.denyCount === pbCounts.hidden
    && countsDiag.keptCount === pbCounts.resident + pbCounts.unrestrictable;
});

/** 清单工具是 async 的 ⇒ 先顶层 await 拿到输出，断言里只做同步判断。 */
const listToolForCounts = registeredTools.get('tool_visibility_list');
const listPayloadForCounts = (listToolForCounts && typeof listToolForCounts.execute === 'function')
  ? await listToolForCounts.execute({}, { agent: countsAgent })
  : null;

check('清单工具自己输出的三态数字与诊断一致（读同一份 counts，不再按行数一遍）', () => {
  const payload = listPayloadForCounts;
  if (!payload || payload.mode !== 'overview') return false;
  const note = typeof payload.note === 'string' ? payload.note : '';
  const matched = note.match(/常驻 (\d+) 个[\s\S]*?已收起 (\d+) 个[\s\S]*?收不掉 (\d+) 个/);
  if (!matched) return false;
  return Number(matched[1]) === pbCounts.resident
    && Number(matched[2]) === pbCounts.hidden
    && Number(matched[3]) === pbCounts.unrestrictable
    && payload.total === pbCounts.total;
});

/* ═══════════════ ⑧ 回归：字面命中结果一个都不许被带偏 ═══════════════ */

console.log('');
console.log('八、回归：这批关键词的命中结果不变（删同义词层不许带偏别的结果）');

/**
 * **删同义词层之后**的命中结果（写死在这儿 —— 谁把匹配规则改歪了，这里立刻变红）。
 *
 * ★ 口径：命中**名字的顺序**也写死（buildListDetail 按 rank 排，rank 变了顺序就变了）。
 * ★ 「截图」现在只剩 **中文描述里写着截图** 的那个工具：英文描述那族不再被翻译命中
 *   （这一条正是第二节那条反向断言钉住的）。
 * @type {Record<string, string[]>}
 */
const REGRESSION_HITS = {
  截图: ['zz_zh_report'],
  记忆: ['mnemon_recall'],
  团队: [],
  密钥: [],
};

/** 全量池子 = 原有 6 个 + 工作树那个（证明新规则不把别的命中结果带偏）。 */
const POOL_ALL = [...POOL, ...POOL_HOST.filter((row) => row.name === HIDDEN_WORKTREE)];

for (const [keyword, expected] of Object.entries(REGRESSION_HITS)) {
  check(`中文关键词「${keyword}」的命中结果不变`, () => {
    const detail = buildListDetail(POOL_ALL, keyword, 50);
    const names = detail.tools.map((tool) => tool.name);
    return names.length === expected.length && names.every((name, index) => name === expected[index]);
  });
}

finish('verify-list-hidden：tool_visibility_list 的两条命脉');
