#!/usr/bin/env node
/**
 * scripts/verify-resident-consistency.mjs —— 「常驻口径」的自检（task-75）。
 *
 * 这条自检证明什么：
 *   两条**已经修好**的病，修复本身**一条自检都没钉着**：
 *     ① 空数组语义（task-69 修的）：两个名单都空（= 用户从没配过）⇒ 页面与判定层
 *        必须给出**同一个**答案（都是「默认全常驻」）。
 *        以前页面判「一个都没选」、判定层判「全都常驻」⇒ 用户看到的和真实发生的正好相反。
 *     ② 跨类泄漏（task-74 修的）：包这一类写了「全选」**不许**波及工具这一类。
 *        `residentPackages:['__all__'] + residentTools:[]` ⇒ 算不出归属包的工具**不许**常驻。
 *
 *   验收者 verifier-t14-crossclass **当时**用变异对照实证过：**修复前那批自检里一条都没钉住这两条**
 *   （control 与 mutant 各跑一遍当时全部自检，断言结果发生变化 = 0）⇒ 以后谁把那行删掉，
 *   全部自检全绿、泄漏原样回来。**这条自检就是补那个洞。**
 *
 * ★ 四组断言各有区分力（变异检验：node scripts/verify-resident-consistency.mjs --mutate）：
 *   M1「空数组那条的实现」= lib/packages.js 的 resolveCategoryAll 里 default 档那一行
 *   M2「跨类那条的实现」  = lib/packages.js 的 isResident ③ 档里「算不出归属包的 ⇒ 不常驻」那一行
 *   M3「正向那条的实现」  = lib/packages.js 的 isResident ① 档里「点名点到 ⇒ 常驻」那一行
 *   ★ 注释文本里**绝对不能出现被检查的标识符**（本仓踩过两次的坑）：
 *     一律用「/* 变异：这一行已删 *\/」这种不含任何标识符的写法。
 *
 * ★ 为什么用**假数据集**、不读真机数据：
 *   真机数据（宿主实时工具表 / 归属表）每次都在变 ⇒ 自检会时红时绿，变成噪声。
 *   这里的假数据集**答案写死在断言里**：谁把常驻口径改坏了，这里立刻红。
 *   （归属靠 setRuntimeOwnership 注入假表，跑完立刻还原成 null，不留残留。）
 *
 * ★ 铁律：不写死任何**真实**工具名。夹具里的工具名全是假的
 *   （zzq_* / some_random_tool / orphan_tool / named_probe）⇒
 *   判据是「有没有归属包」「有没有被点名」，不是「某个具体工具」。
 *
 * ★ 边角（验收者点名要钉住）：orphan_tool =「页面列出来了、但归属链算不出包」的那一枚。
 *   · 判定层：**算不出归属包的 ⇒ 不常驻**（这一条由 isResident ③ 档那一行承重）—— 本自检钉死它。
 *   · 页面层：在「包类是具体名单」时两边同答案（都说不常驻）—— 本自检钉死它。
 *   · 「包类是全选」时页面仍把页面上列出来的工具算成常驻（页面按组展开、判定层按归属包）
 *     ⇒ 那是**页面层**的已知缺口（修它要改 lib/settings-page.js，不在本单写区）；
 *     本自检**把它打印出来**（不判定、不锁死）⇒ 缺口一直可见，将来有人修了也不用改本自检。
 *
 * 安全约束：只读脚本 —— 不写仓库里的任何文件（--mutate 模式只在系统临时目录里做副本）、
 * 不装包、不碰宿主、不重启宿主。
 *
 * 退出码：0 全部通过；1 有断言没过（或脚本自己崩了，崩的原因会打印出来）。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  isResident,
  resolveOwner,
  resolveResidentModes,
  setRuntimeOwnership,
} from '../lib/packages.js';
import {
  buildGroups,
  materializeSelection,
  selectionFromConfig,
  toolIsResident,
} from '../lib/settings-page.js';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_NAME = path.basename(SCRIPT_PATH);

/* ═══════════════ 变异自测（--mutate）：证明下面那些断言不是摆设 ═══════════════ */

/**
 * 变异表：每一行 = 「把实现里的哪一行注释掉」+「自检应该因为哪条断言而变红」。
 *
 * ★ 注释文本**绝对不能出现被检查的标识符**（本仓踩过两次的坑）：
 *   注释里写着某个关键词，自检里那句「它必须还在」的断言就会误判成「还在」⇒ 假绿。
 *   所以这里一律用「/* 变异：这一行已删 *\/」这种不含任何标识符的写法。
 *
 * ★★ expect 必须是**失败行独有的整句**（2026-12-05 task-45/task-48 修的就是这个病）：
 *   失败行原文 = `标签 —— 期望 E，实际 A`；`[过]` 那行**只有标签**。
 *   ⇒ 只写标签的话，expect 恒出现在输出里 ⇒ out.includes(expect) 恒真 ⇒ 那处变异白测。
 *   所以下面每条 expect 都写成 `标签 —— 期望 E，实际`（含「—— 期望」这一截 ⇒ 只有失败行有）。
 *
 * ★ 只挑**注释掉之后代码仍然合法**的那一行（都是独立的 if 语句）：
 *   注释掉一个 const 声明会让后面引用它的地方直接 ReferenceError —— 那是崩，不是「变红」，
 *   证明不了断言本身有没有效。
 */
const MUTATIONS = [
  {
    name: 'M1 「空数组那条的实现」（resolveCategoryAll 里 default 档那一行）',
    needle: "  if (list.mode === 'default') return !saved;",
    comment: '  /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**。
    //   needle 改的是「这一类没给 / 给了空数组 ⇒ 看全局」那一行 ⇒ 这条钉的是 ②.2
    //   （两个名单都空时，页面必须也说「全都常驻」）。
    expect: '②.2 页面层：两个名单都空（用户从没配过）⇒ 页面列出来的每个工具都必须常驻 —— 期望 全部常驻，实际',
  },
  {
    name: 'M2 「跨类那条的实现」（isResident ③ 档里「算不出归属包的 ⇒ 不常驻」那一行）',
    needle: '    if (!owner) return false;',
    comment: '    /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**。
    //   needle 改的是「包类全选」那一档里承重的那一行 ⇒ 这条钉的是 ③.1
    //   （算不出归属包的探针不许常驻 ⇒ 包类全选不许波及工具类）。
    expect: '③.1 判定层：算不出归属包的探针不许常驻（包类全选不许波及工具类） —— 期望 不常驻，实际',
  },
  {
    name: 'M3 「正向那条的实现」（isResident ① 档里「点名点到 ⇒ 常驻」那一行）',
    needle: '  if (tools.items.has(name)) return true;',
    comment: '  /* 变异：这一行已删 */',
    // ★ expect 用**失败行独有的整句**。
    //   needle 改的是「工具名单里点名的 ⇒ 常驻」那一行 ⇒ 这条钉的是 ④.1
    //   （工具名单点名的照常常驻 ⇒ 别把修好的改成另一个 bug）。
    expect: '④.1 判定层：工具名单里点名的工具仍然常驻（别把修好的改成另一个 bug） —— 期望 常驻，实际',
  },
];

/**
 * 变异自测：把实现**复制**一份到临时目录 → 在副本里注释掉一行 → 跑副本里的自检 →
 * 断言它当场变红（退出码非 0 且**第一条红**就是预期的那条断言）。
 *
 * ★ 为什么在**副本**上做（而不是改仓库里的实现）：
 *   仓库里的 lib/packages.js 有别人已验收的未提交改动，一个字节都不能动。
 *   在副本上做，跑完删掉临时目录，仓库文件从头到尾没被碰过。
 *
 * ★★★ 三条「不许假绿」的硬规矩（照抄 scripts/verify-ui-consistency.mjs 已验证的实现）：
 *   ① **零变异对照**：什么都不改先跑一次副本 ⇒ 必须退出码 0、0 条 [FAIL]。
 *      没有这一条，副本「红了」证明不了是变异造成的（恒红 ⇒ 恒过 = 假绿）。
 *   ② **expect 用失败行独有的整句**（见上面的注释）。
 *   ③ **只认第一条 [FAIL]**：第一条才是「最先被变异打红的那条断言」。
 */
function runMutationSelfTest() {
  const repo = path.resolve(path.dirname(SCRIPT_PATH), '..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-res-'));
  let bad = 0;
  let controlOk = false;
  try {
    fs.cpSync(path.join(repo, 'lib'), path.join(tmp, 'lib'), { recursive: true });
    // ★ scripts/ 要拷**全量**（不是只拷这一个脚本）：
    //   副本里只放 1 个脚本 ⇒ 「数文件」那类断言必然红 ⇒ 副本恒红 ⇒
    //   「抓住变异」这件事跟变异无关（恒红 ⇒ 恒过 = 假绿）。
    fs.cpSync(path.join(repo, 'scripts'), path.join(tmp, 'scripts'), { recursive: true });
    const target = path.join(tmp, 'lib/packages.js');
    const orig = fs.readFileSync(target, 'utf8');

    /** 跑副本里那一份自检（cwd 放在副本里 ⇒ 它数的是副本自带的那份 scripts/）。 */
    const runCopy = () => spawnSync(
      process.execPath,
      [path.join(tmp, 'scripts', SCRIPT_NAME)],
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

    console.log('== 变异自测：在临时副本上弄坏被守的那几行，看自检会不会当场变红 ==');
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
      const idx = orig.indexOf(m.needle);
      if (idx < 0) {
        // ★ needle 失效必须**响亮**失败：找不到那一行 ⇒ 整轮判失败，不许假装绿。
        console.log(`  [FAIL] ${m.name} —— 没找到要注释掉的那一行（实现改了？自检该同步改）`);
        bad += 1;
        continue;
      }
      if (orig.indexOf(m.needle, idx + 1) >= 0) {
        console.log(`  [FAIL] ${m.name} —— 要注释掉的那一行不唯一（改实现了吗？）`);
        bad += 1;
        continue;
      }
      fs.writeFileSync(target, orig.slice(0, idx) + m.comment + orig.slice(idx + m.needle.length));
      const run = runCopy();
      const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
      const failLines = out.split('\n').filter((l) => l.includes('[FAIL]'));
      // ★ 只认**第一条** [FAIL]（最先被变异打红的那条断言）。
      const firstFail = failLines[0] ?? '';
      const red = run.status !== 0 && firstFail.includes(m.expect);
      console.log(`  [${red ? '过' : '不过'}] ${m.name} —— 注释掉那一行后，自检退出码 ${run.status}`);
      console.log(`      第一条红：${firstFail.trim() || '（一条 [FAIL] 都没有）'}`);
      for (const line of failLines) {
        console.log(`      ${line.trim()}`);
      }
      if (!red) bad += 1;
      fs.writeFileSync(target, orig);
    }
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

/* ═══════════════ 假数据集（答案写死在断言里；不碰真机数据） ═══════════════ */

/**
 * 假的运行时归属表：工具名 → 包名。
 * ★ 判定层与页面看到的是**同一个**世界（都从这张表算归属）⇒ 两边才有可比性。
 */
const OWNED = {
  zzq_alpha: 'zzq_pkg_a',
  zzq_beta: 'zzq_pkg_a',
  zzq_gamma: 'zzq_pkg_b',
};
/** 有归属包的探针。 */
const OWNED_PROBES = Object.keys(OWNED);
/** 页面列出来了、但归属链算不出包的探针（验收者点名的那个边角）。 */
const ORPHAN = 'orphan_tool';
/** 本机压根不存在、也不在页面上、也算不出归属包的探针。 */
const UNKNOWN = 'some_random_tool';
/** 「工具名单里点名的、但归属链算不出包」的探针（正向那条的承重探针）。 */
const NAMED = 'named_probe';

setRuntimeOwnership({
  tools: { ...OWNED },
  hostToolNames: [...OWNED_PROBES],
  hostPackageTools: {},
  degraded: false,
});

/** 页面那一侧的行清单（照 verify-ui-consistency.mjs 的形状）。 */
const ROWS = {
  packages: [
    {
      kind: 'package', id: 'zzq_pkg_a', title: 'zzq_pkg_a', sub: '',
      tools: ['zzq_alpha', 'zzq_beta'], calls: 30, locked: false,
    },
    {
      kind: 'package', id: 'zzq_pkg_b', title: 'zzq_pkg_b', sub: '',
      tools: ['zzq_gamma'], calls: 20, locked: false,
    },
  ],
  tools: [
    {
      kind: 'tool', id: ORPHAN, title: ORPHAN, sub: '',
      tools: [ORPHAN], calls: 5, locked: false,
    },
  ],
  anomalies: [],
  toolCalls: {},
  toolOwners: { ...OWNED },
  balance: null,
  hasStats: false,
};
const ROWS_FULL = { ...ROWS, groups: buildGroups(ROWS) };

const PROBES = [...OWNED_PROBES, ORPHAN, UNKNOWN, NAMED];

/**
 * **页面列得出来的**那些工具。
 *
 * ★ 为什么只比这些：页面只对它**列出来的**工具有答案（没列的工具连行都没有 ⇒
 *   页面给不出「勾没勾」这个状态）。拿页面没列的工具去比，等于拿一个不存在的
 *   问题去比 —— 那是比法不对，不是实现不对。
 *   而这恰恰就是**用户看得见**的那一面（设置页上那几行勾没勾）⇒ 用户看到的那层
 *   必须和判定层一致。
 */
const PAGE_KNOWN = ROWS_FULL.groups.flatMap((g) => g.names || []);

/**
 * 四个夹具（每个只改一个维度，答案都能算出来）：
 *   empty       两个名单都空（= 用户从没配过）
 *   pkgAll      包类全选 + 工具类空
 *   pkgAllNamed 包类全选 + 工具名单点名
 *   pkgList     包类是具体名单（用户只勾了一个前缀组）
 */
const FIXTURES = {
  empty: { residentPackages: [], residentTools: [] },
  pkgAll: { residentPackages: ['__all__'], residentTools: [] },
  pkgAllNamed: { residentPackages: ['__all__'], residentTools: ['zzq_alpha', NAMED] },
  pkgList: { residentPackages: ['zzq_'], residentTools: [] },
};

/** 一个夹具下，判定层与页面层各自的答案（逐个探针）。 */
function viewOf(cfg) {
  const modes = resolveResidentModes(cfg);
  const sel = selectionFromConfig(cfg);
  const mat = materializeSelection(ROWS_FULL, sel);
  const judge = {};
  const page = {};
  for (const name of PROBES) {
    judge[name] = isResident(name, cfg) === true;
    page[name] = toolIsResident(name, mat, ROWS_FULL) === true;
  }
  return { modes, sel, judge, page };
}

/** 两个答案不一致的探针（页面层 vs 判定层）。 */
function disagreements(view, names) {
  return names.filter((n) => view.page[n] !== view.judge[n]);
}

/** 判定层说「不常驻」的探针。 */
function notResident(view, names) {
  return names.filter((n) => !view.judge[n]);
}

/* ═══════════════ ① 夹具自检（护栏：下面那些断言不许是空转） ═══════════════ */

console.log('');
console.log('① 夹具自检：这些探针真的分成了「有归属包」与「算不出归属包」两类');

{
  const ownedOk = OWNED_PROBES.every((n) => resolveOwner(n).owner);
  const ownerlessOk = [ORPHAN, UNKNOWN, NAMED].every((n) => !resolveOwner(n).owner);
  check(
    '①.1 有归属包的三枚算得出归属包，无归属包的三枚算不出（判据才立得住）',
    ownedOk && ownerlessOk,
    '有归属包的三枚算得出、无归属包的三枚算不出',
    `算得出归属包的：${OWNED_PROBES.filter((n) => resolveOwner(n).owner).join('、') || '（无）'}`
    + `；算不出的：${[ORPHAN, UNKNOWN, NAMED].filter((n) => !resolveOwner(n).owner).join('、') || '（无）'}`,
  );
  const onPage = ROWS_FULL.groups.some((g) => (g.names || []).includes(ORPHAN));
  check(
    '①.2 orphan_tool 真的在页面上列得出来（否则边角那组断言就是空转）',
    onPage,
    '在页面上列得出来',
    onPage ? '在页面上列得出来' : '页面根本没列它',
  );
}

/* ═══════════════ ② 空数组语义一致（两个名单都空） ═══════════════ */

console.log('');
console.log('② 空数组语义：两个名单都空（用户从没配过）⇒ 页面与判定层必须同答案');

{
  const view = viewOf(FIXTURES.empty);
  const judgeFalse = notResident(view, PROBES);
  check(
    '②.1 判定层：两个名单都空（用户从没配过）⇒ 每个工具都必须常驻',
    judgeFalse.length === 0,
    '全部常驻',
    judgeFalse.length ? `不常驻的：${judgeFalse.join('、')}` : '全部常驻',
  );
  const pageFalse = PAGE_KNOWN.filter((n) => !view.page[n]);
  check(
    '②.2 页面层：两个名单都空（用户从没配过）⇒ 页面列出来的每个工具都必须常驻',
    pageFalse.length === 0,
    '全部常驻',
    pageFalse.length ? `不常驻的：${pageFalse.join('、')}` : '全部常驻',
  );
  const dis = disagreements(view, PAGE_KNOWN);
  check(
    '②.3 两个名单都空 ⇒ 页面与判定层必须给出同一个答案（不许各说各话）',
    dis.length === 0,
    '0 条分歧',
    dis.length ? `分歧：${dis.join('、')}` : '0 条分歧',
  );
  check(
    '②.4 「默认全常驻」这个口径只有一个出处 ⇒ 两个名单都空时两类都算全选',
    view.modes.allPackages === true && view.modes.allTools === true,
    '包类与工具类都算全选',
    `包类=${view.modes.allPackages} 工具类=${view.modes.allTools}`,
  );
}

/* ═══════════════ ③ 跨类不泄漏（包类全选不许波及工具类） ═══════════════ */

console.log('');
console.log('③ 跨类不泄漏：包类全选 + 工具类空 ⇒ 算不出归属包的探针不许常驻');

{
  const view = viewOf(FIXTURES.pkgAll);
  const ownerless = [ORPHAN, UNKNOWN];
  const leaked = ownerless.filter((n) => view.judge[n]);
  check(
    '③.1 判定层：算不出归属包的探针不许常驻（包类全选不许波及工具类）',
    leaked.length === 0,
    '不常驻',
    leaked.length ? `常驻（泄漏了）：${leaked.join('、')}` : '不常驻',
  );
  check(
    '③.2 页面层：同一个探针也不许常驻',
    view.page[UNKNOWN] === false,
    '不常驻',
    view.page[UNKNOWN] ? '常驻' : '不常驻',
  );
  const dis = disagreements(view, OWNED_PROBES);
  check(
    '③.3 页面与判定层对**有归属包的**探针必须逐个同答案',
    dis.length === 0,
    '0 条分歧',
    dis.length ? `分歧：${dis.join('、')}` : '0 条分歧',
  );
  const ownedResident = OWNED_PROBES.every((n) => view.judge[n]);
  check(
    '③.4 对照：有归属包的照常常驻、无归属包的不常驻（判据是「有没有归属包」，不是「包类全选就全都常驻」）',
    ownedResident && leaked.length === 0,
    '有归属包的常驻、无归属包的不常驻',
    `有归属包的常驻=${ownedResident}；无归属包的不常驻=${leaked.length === 0}`,
  );
}

/* ═══════════════ ④ 正向那条（工具名单点名的照常常驻） ═══════════════ */

console.log('');
console.log('④ 正向那条：包类全选 + 工具名单点名 ⇒ 点名的照常常驻、没点名的不许跟着常驻');

{
  const view = viewOf(FIXTURES.pkgAllNamed);
  const named = FIXTURES.pkgAllNamed.residentTools;
  const judgeFalse = named.filter((n) => !view.judge[n]);
  check(
    '④.1 判定层：工具名单里点名的工具仍然常驻（别把修好的改成另一个 bug）',
    judgeFalse.length === 0,
    '常驻',
    judgeFalse.length ? `不常驻的：${judgeFalse.join('、')}` : '常驻',
  );
  const pageFalse = named.filter((n) => !view.page[n]);
  check(
    '④.2 页面层：工具名单里点名的工具仍然常驻',
    pageFalse.length === 0,
    '常驻',
    pageFalse.length ? `不常驻的：${pageFalse.join('、')}` : '常驻',
  );
  check(
    '④.3 判定层：没被点名、又算不出归属包的探针不许跟着常驻（点名不许把整类带成全选）',
    view.judge[UNKNOWN] === false,
    '不常驻',
    view.judge[UNKNOWN] ? '常驻' : '不常驻',
  );
  const scope = [...OWNED_PROBES, ...named];
  const dis = disagreements(view, scope);
  check(
    '④.4 页面与判定层对**有归属包的 + 被点名的**探针必须逐个同答案',
    dis.length === 0,
    '0 条分歧',
    dis.length ? `分歧：${dis.join('、')}` : '0 条分歧',
  );
}

/* ═══════════════ ⑤ 边角：页面列出来、但归属链算不出包的那一枚 ═══════════════ */

console.log('');
console.log('⑤ 边角：orphan_tool（页面列出来了，但归属链算不出包）');

{
  const viewAll = viewOf(FIXTURES.pkgAll);
  const viewList = viewOf(FIXTURES.pkgList);
  check(
    '⑤.1 判定层：页面列出来但算不出归属包的那一枚 ⇒ 不常驻（它不属于任何包）',
    viewAll.judge[ORPHAN] === false,
    '不常驻',
    viewAll.judge[ORPHAN] ? '常驻' : '不常驻',
  );
  const dis = disagreements(viewList, [ORPHAN, UNKNOWN]);
  check(
    '⑤.2 包类是具体名单时 ⇒ 页面与判定层对这一枚必须同答案（都说不常驻）',
    dis.length === 0,
    '0 条分歧',
    dis.length ? `分歧：${dis.join('、')}` : '0 条分歧',
  );
  // ★ 只打印、不判定：包类全选时页面仍把页面上列出来的工具算成常驻（页面按组展开、
  //   判定层按归属包）⇒ 那是**页面层**的已知缺口，修它要改 lib/settings-page.js（不在本单写区）。
  //   把它打印出来 ⇒ 缺口一直可见；将来有人修了页面层，这里也不用改（不锁死现状）。
  console.log(`      〔现状读数·只看不判〕包类全选时：判定层=${viewAll.judge[ORPHAN] ? '常驻' : '不常驻'}`
    + ` / 页面=${viewAll.page[ORPHAN] ? '常驻' : '不常驻'}`
    + '（页面按组展开、判定层按归属包 ⇒ 这一枚两边会脱节；修它要改页面层，本单不许碰）');
}

/* 跑完立刻把运行时归属还原成 null（不留残留）。 */
setRuntimeOwnership(null);

finish('verify-resident-consistency');
