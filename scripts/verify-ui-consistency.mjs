#!/usr/bin/env node
/**
 * scripts/verify-ui-consistency.mjs —— **显示层**守卫自检（task-41）。
 *
 * 这条自检证明什么：
 *   现有 37 条自检**全在数据层**（算得对不对），**没有一条在显示层**（画出来没有）⇒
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
 * 四组断言（详见下面 ①②③④ 四段）：
 *   ① 统计条与列表口径一致：全选时隐藏=0、覆盖=100%；全不勾时常驻=0、覆盖=0；
 *     「已选 N 项」必须等于列表里实际勾上的项数；常驻+隐藏必须等于实时列表的工具总数。
 *   ② 算出来的必须画出来：每个分组（含独立工具组）的组头都要在渲染结果里找得到；
 *     每一行工具都要带调用次数。
 *   ③ 两种数据不许混：统计表必须来自统计快照；勾选列表必须来自实时工具表；
 *     快照里有、实时列表里已没有的工具（插件被关掉）不计入「隐藏」。
 *   ④ 口径必须写给人看：渲染结果里必须能找到「哪次统计 / 什么时间窗 / 快照时间」
 *     「不点统计它不会自己更新」「关掉插件后工具会从列表消失」。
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
  buildGroups,
  buildRows,
  buildViewModel,
  computeStats,
  renderToHtml,
} from '../lib/settings-page.js';
import { setRuntimeOwnership } from '../lib/packages.js';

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
 * ★ 只挑**注释掉之后代码仍然合法**的那一行（数组元素 / 对象字段 / if 语句 / 独立语句）：
 *   注释掉一个 const 声明会让后面引用它的地方直接 ReferenceError —— 那是崩，不是「变红」，
 *   证明不了断言本身有没有效。
 */
const MUTATIONS = [
  {
    name: 'M1 统计条算「隐藏工具数」的那一行（summarizeGroups）',
    needle: '    hiddenTools: totalTools - residentTools,',
    comment: '    /* 变异：这一行已删 */',
    expect: '全选时隐藏的工具数必须归零',
  },
  {
    name: 'M2 统计条算「常驻调用次数」的那一行（summarizeGroups）',
    needle: '      residentCalls += calls;',
    comment: '      /* 变异：这一行已删 */',
    expect: '全选时覆盖率必须是 100.0%',
  },
  {
    name: 'M3 统计条算「已选 N 项」的那一行（summarizeGroups）',
    needle: '    else selectedCount += groupResident;',
    comment: '    /* 变异：这一行已删 */',
    expect: '只勾 alpha_ 组里的一个工具时',
  },
  {
    name: 'M4 判定「这个工具是不是常驻」的那一行（summarizeGroups）',
    needle: '      if (!toolIsResident(name, selection, rows)) continue;',
    comment: '      /* 变异：这一行已删 */',
    expect: '全部不勾时常驻工具数必须是 0',
  },
  {
    name: 'M5 组头画前缀/组名的那一段（buildViewModel 的 groupRow）',
    needle: "    headerParts.push(el('span', { className: 'pkg-name group-prefix' },\n"
      + "      group.solo ? copy.soloGroupLabel\n"
      + "        : (group.prefix === '' ? copy.noPrefixGroupLabel : group.prefix)));",
    comment: '    /* 变异：这一行已删 */',
    expect: '每一个分组都必须在渲染结果里找到组头',
  },
  {
    name: 'M6 工具行画「调用次数」的那一段（buildViewModel 的 groupToolRow）',
    needle: "          el('span', { className: 'row-calls' },\n"
      + "            `${(Number(meta?.calls) || 0).toLocaleString('zh-CN')} ${copy.timesUnit}`),",
    comment: '          /* 变异：这一行已删 */',
    expect: '每一行工具都必须在渲染结果里带上调用次数',
  },
  {
    name: 'M7 统计表里画工具名的那一格（buildStatsPanel）',
    needle: "            el('td', { className: 'pkg-name' }, row.name),",
    comment: '            /* 变异：这一行已删 */',
    expect: '统计表必须来自统计快照',
  },
  {
    name: 'M8 统计条读快照调用次数的那一行（summarizeGroups）',
    needle: "    for (const item of statsResult.top) fromStats.set(String(item?.name || ''), Number(item?.calls) || 0);",
    comment: '      /* 变异：这一行已删 */',
    expect: '统计条的调用次数必须来自最近一次统计的快照',
  },
  {
    name: 'M9 写「关掉插件后工具会从列表消失」的那一段（buildViewModel）',
    needle: "    el('p', { className: 'summary-note summary-note-live' }, copy.summaryLiveNote),",
    comment: '    /* 变异：这一行已删 */',
    expect: '关掉插件后工具会从列表消失',
  },
  {
    name: 'M10 写「调用数来自哪次统计」的那一段（buildViewModel）',
    needle: "    el('p', { className: 'summary-note' }, statsResult\n"
      + "      ? copy.summarySourceNote\n"
      + "        .replace('{days}', String(statsResult.windowDays))\n"
      + "        .replace('{at}', String(statsResult.generatedAt || '未知'))\n"
      + "      : copy.summarySourceNoteNoRun.replace('{at}', String(snapshotAt || '未知'))),",
    comment: '    /* 变异：这一行已删 */',
    expect: '页面必须写清勾选状态是实时的',
  },
  {
    name: 'M11 写「哪次统计 / 什么时间窗 / 不点不会自己更新」的那一段（buildStatsPanel）',
    needle: "    el('p', { className: 'stats-note stats-scope-note' }, result\n"
      + "      ? copy.statsSnapshotNote\n"
      + "        .replace('{days}', String(result.windowDays))\n"
      + "        .replace('{at}', String(result.generatedAt || '未知'))\n"
      + "      : copy.statsNoRunNote.replace('{at}', String(state?.snapshotGeneratedAt || '未知'))),",
    comment: '    /* 变异：这一行已删 */',
    expect: '不点统计它不会自己更新',
  },
];

/**
 * 变异自测：把实现**复制**一份到临时目录 → 在副本里注释掉一行 → 跑副本里的自检 →
 * 断言它当场变红（退出码非 0 且报出预期的那条断言）。
 *
 * ★ 为什么在**副本**上做（而不是改仓库里的实现）：
 *   仓库里的 lib/settings-page.js 是别人已验收的未提交改动，一个字节都不能动。
 *   在副本上做，跑完删掉临时目录，仓库文件从头到尾没被碰过。
 */
function runMutationSelfTest() {
  const repo = path.resolve(path.dirname(SCRIPT_PATH), '..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-uic-'));
  let bad = 0;
  try {
    fs.cpSync(path.join(repo, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    fs.copyFileSync(SCRIPT_PATH, path.join(tmp, 'scripts', SCRIPT_NAME));
    const target = path.join(tmp, 'lib/settings-page.js');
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
        [path.join(tmp, 'scripts', SCRIPT_NAME)],
        { encoding: 'utf8', cwd: tmp, maxBuffer: 32 * 1024 * 1024 },
      );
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
  if (bad === 0) {
    console.log(`变异自测：${MUTATIONS.length} 处变异全部被自检抓住（每一处都当场变红）。`);
    process.exit(0);
  }
  console.log(`变异自测：${bad}/${MUTATIONS.length} 处变异没被抓住 —— 断言漏了或太弱。`);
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
 * 形状刻意做成四种组各一组：
 *   alpha_（3 个工具）· beta_（2 个工具）· 空前缀组「独立工具」（2 个工具）· 独立工具组（1 个工具）
 * ★ 空前缀组和独立工具组是**两回事**：
 *   空前缀组 = 工具名里没有下划线（组名显示「独立工具」）；
 *   独立工具组 = 只有 1 个工具的前缀（组名显示「独立工具组」）。
 *   两者名字互相包含 ⇒ 断言时必须按「>组名<」这种整段文本找，不能用 includes 糊过去。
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
 * 统计快照 A：**调用次数故意跟采集快照不一样**（alpha_ 这一族在快照里是 5 次，
 * 在采集快照里是 45 次）⇒ 「统计条的调用次数来自哪一边」是可以判出来的，
 * 不是「两边数字碰巧一样、怎么算都对」。
 */
const SNAPSHOT_A = {
  generatedAt: SNAPSHOT_AT,
  windowDays: STATS_DAYS,
  sessions: [
    {
      mtime: Date.parse('2026-12-05T11:00:00.000Z'),
      freq: {
        alpha_one: 3, alpha_two: 1, alpha_three: 1,
        beta_one: 30, beta_two: 10,
        gamma_one: 5, noPrefixOne: 8, noPrefixTwo: 1,
      },
    },
  ],
};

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

const SNAPSHOT_B = {
  generatedAt: SNAPSHOT_AT,
  windowDays: STATS_DAYS,
  sessions: [
    {
      mtime: Date.parse('2026-12-05T11:00:00.000Z'),
      freq: {
        alpha_one: 3, alpha_two: 1,
        beta_one: 30, beta_two: 10,
        [GHOST_TOOL]: 100,
      },
    },
  ],
};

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

/** 「已选 N 项」那个药丸里的数字。 */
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

/** 组头画出来的名字（跟页面 buildViewModel 的算法一模一样）。 */
function groupHeaderLabel(group) {
  if (group.solo) return PAGE_COPY.soloGroupLabel;
  if (group.prefix === '') return PAGE_COPY.noPrefixGroupLabel;
  return group.prefix;
}

/**
 * 「列表里实际勾上了几项」——**从渲染结果里数**（不看算法内部变量）。
 * 口径：整组都勾上了算 1 项；只勾了一部分的那组，按勾上的工具个数算。
 */
function selectedCountFromList(html) {
  let n = 0;
  for (const sec of groupSections(html)) {
    const tools = toolCheckboxesIn(sec.section);
    if (!tools.length) continue;
    const on = tools.filter((t) => t.checked).length;
    n += (on === tools.length) ? 1 : on;
  }
  return n;
}

/** 渲染整页（列表 + 统计面板）。 */
function renderPage(rows, selection, statsResult) {
  const vm = buildViewModel({
    rows,
    selection,
    query: '',
    statsResult: statsResult ?? null,
    snapshotGeneratedAt: SNAPSHOT_AT,
    statsDays: STATS_DAYS,
    statsExpanded: true,
  });
  return renderToHtml(vm);
}

/* ═══════════════ 主体 ═══════════════ */

function runAssertions() {
  console.log('== verify-ui-consistency：显示层一致性守卫自检 ==');
  console.log('（统计表 = 快照；勾选列表 = 实时；统计条 = 混合。两种数据不许混。）');

  /* ───────────────── 数据集 A：手写行（没有锁死的工具） ───────────────── */

  const groupsA = buildGroups(ROWS_A);
  const rowsA = { ...ROWS_A, groups: groupsA };
  const statsA = computeStats(SNAPSHOT_A, STATS_DAYS);

  const SEL_ALL = { packages: [], tools: [], allPackages: true, allTools: true };
  const SEL_NONE = { packages: [], tools: [], allPackages: false, allTools: false };
  const SEL_ALPHA = { packages: ['alpha_'], tools: [], allPackages: false, allTools: false };
  // ★ 只点名勾 alpha_ 组里的**一个**工具 ⇒ 这一组是「半选」：
  //   「已选 N 项」必须按**勾上的工具个数**算（= 1），不能按组数算（= 1 也不对，是 1 个工具）。
  const SEL_PARTIAL = { packages: [], tools: ['alpha_one'], allPackages: false, allTools: false };

  const htmlAll = renderPage(rowsA, SEL_ALL, statsA);
  const htmlNone = renderPage(rowsA, SEL_NONE, statsA);
  const htmlAlpha = renderPage(rowsA, SEL_ALPHA, statsA);
  const htmlPartial = renderPage(rowsA, SEL_PARTIAL, statsA);
  const htmlNoRun = renderPage(rowsA, SEL_ALL, null);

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
    '①.5 统计条上的「已选 N 项」必须等于列表里实际勾上的项数（全选时 = 组数 4）',
    selectedCountFromHtml(htmlAll) === selectedCountFromList(htmlAll)
      && selectedCountFromHtml(htmlAll) === groupsA.length,
    `列表里实际勾上 ${selectedCountFromList(htmlAll)} 项`,
    `统计条显示 ${selectedCountFromHtml(htmlAll)} 项`,
  );

  check(
    '①.6 统计条上的「已选 N 项」必须等于列表里实际勾上的项数（只勾 alpha_ 组时 = 1）',
    selectedCountFromHtml(htmlAlpha) === selectedCountFromList(htmlAlpha)
      && selectedCountFromHtml(htmlAlpha) === 1,
    `列表里实际勾上 ${selectedCountFromList(htmlAlpha)} 项`,
    `统计条显示 ${selectedCountFromHtml(htmlAlpha)} 项`,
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
    '①.9 统计条上的「已选 N 项」必须等于列表里实际勾上的项数（只勾 alpha_ 组里的一个工具时 = 1）',
    selectedCountFromHtml(htmlPartial) === selectedCountFromList(htmlPartial)
      && selectedCountFromHtml(htmlPartial) === 1,
    `列表里实际勾上 ${selectedCountFromList(htmlPartial)} 项`,
    `统计条显示 ${selectedCountFromHtml(htmlPartial)} 项`,
  );

  /* ═══════════════ ② 算出来的必须画出来 ═══════════════ */

  console.log('');
  console.log('② 算出来的必须画出来（每个组头、每行调用次数都要在渲染结果里）');

  for (const group of groupsA) {
    const label = groupHeaderLabel(group);
    const tag = inputTag(htmlAll, 'group', group.id);
    check(
      `②.1 每一个分组都必须在渲染结果里找到组头（${label}）`,
      !!tag && htmlAll.includes(`>${label}<`),
      `组头「${label}」`,
      tag ? (htmlAll.includes(`>${label}<`) ? `组头「${label}」` : '组勾选框在、组头文字不在') : '这个组压根没渲染',
    );
  }

  const soloGroup = groupsA.find((g) => g.solo);
  check(
    '②.2 独立工具组必须在渲染结果里出现（组名整段找，不许被「独立工具」糊过去）',
    !!soloGroup
      && htmlAll.includes(`>${PAGE_COPY.soloGroupLabel}<`)
      && !!inputTag(htmlAll, 'group', soloGroup.id),
    `「${PAGE_COPY.soloGroupLabel}」`,
    soloGroup ? (htmlAll.includes(`>${PAGE_COPY.soloGroupLabel}<`) ? '在' : '不在') : '数据集里没有独立工具组',
  );

  const noPrefixGroup = groupsA.find((g) => !g.solo && g.prefix === '');
  check(
    '②.3 空前缀组（组名「独立工具」）必须在渲染结果里出现',
    !!noPrefixGroup
      && htmlAll.includes(`>${PAGE_COPY.noPrefixGroupLabel}<`),
    `「${PAGE_COPY.noPrefixGroupLabel}」`,
    noPrefixGroup ? (htmlAll.includes(`>${PAGE_COPY.noPrefixGroupLabel}<`) ? '在' : '不在') : '数据集里没有空前缀组',
  );

  const rowsRendered = toolRowsIn(htmlAll);
  check(
    '②.4 每一行工具都必须在渲染结果里带上调用次数',
    rowsRendered.length === liveToolNames.length
      && rowsRendered.every((row) => row.calls !== null && row.calls !== ''),
    `${liveToolNames.length} 行，每行都有调用次数`,
    `${rowsRendered.length} 行，缺次数的：${JSON.stringify(rowsRendered.filter((r) => !r.calls).map((r) => r.id))}`,
  );

  const badCalls = [];
  for (const row of rowsRendered) {
    const expected = `${(Number(ROWS_A.toolCalls[row.id]) || 0).toLocaleString('zh-CN')} ${PAGE_COPY.timesUnit}`;
    if (row.calls !== expected) badCalls.push(`${row.id}: 期望「${expected}」实际「${row.calls}」`);
  }
  check(
    '②.5 每行画出来的调用次数必须跟数据里的调用次数一致',
    badCalls.length === 0,
    '每行都对得上',
    badCalls.join('；') || '都对得上',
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

  const snapshotAtRe = new RegExp(`快照生成于\\s*${SNAPSHOT_AT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);

  check(
    '④.1 页面必须写清统计范围（哪次统计 / 什么时间窗）',
    /统计范围\s*5\s*天/.test(htmlAll),
    '「统计范围 5 天」',
    /统计范围\s*5\s*天/.test(htmlAll) ? '在' : '不在',
  );

  check(
    '④.2 页面必须写清快照时间',
    snapshotAtRe.test(htmlAll),
    `「快照生成于 ${SNAPSHOT_AT}」`,
    snapshotAtRe.test(htmlAll) ? '在' : '不在',
  );

  check(
    '④.3 页面必须写清「不点统计它不会自己更新」',
    /不点[^。]{0,12}不会自己更新/.test(htmlAll),
    '有一句说明「不点「统计」它不会自己更新」',
    /不点[^。]{0,12}不会自己更新/.test(htmlAll) ? '有' : '没有',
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
    '④.6 还没点过统计时，页面必须说清现在显示的是采集快照的账',
    /还没统计过/.test(htmlNoRun) && /采集快照/.test(htmlNoRun),
    '有一句说明「还没统计过……采集快照」',
    /还没统计过/.test(htmlNoRun) && /采集快照/.test(htmlNoRun) ? '有' : '没有',
  );

  check(
    '④.7 还没点过统计时，统计条也必须算得对（全选时隐藏仍然是 0）',
    summaryBarNumbers(htmlNoRun).hiddenTools === '0',
    '0',
    summaryBarNumbers(htmlNoRun).hiddenTools,
  );

  finish('verify-ui-consistency');
}

try {
  runAssertions();
} catch (err) {
  console.log('');
  console.log('[FAIL] 自检自己崩了 —— 下面是崩的原因（这也算红，不算通过）：');
  console.log(`  ${err && err.stack ? err.stack : err}`);
  process.exit(1);
}
