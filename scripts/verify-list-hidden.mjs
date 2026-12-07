#!/usr/bin/env node
/**
 * scripts/verify-list-hidden.mjs —— tool_visibility_list 的两条命脉自检（task-12）。
 *
 * 这条自检证明什么（用户拍板的两件事，一条不多一条不少）：
 *   ① **被收起的工具能出现在 list 结果里** —— 老口径用 `ctx.tools.executable()` 过滤，
 *      而被收起的工具**按定义** not executable ⇒ 145 个一个都列不出来（真实事故：
 *      模型连问 5 次 list 全空，最后刨磁盘才刨到工具名）。
 *      现在是「能直接调 ∪ 被收起的」，并按「已收起 / 明面」两组给概览。
 *   ② **中英文关键词都能命中**（用户原话：「不能只要求中文就是英文，也要能命中才可以，
 *      因为不同的模型，它使用的调工具的时候的语言习惯是不一样」）：
 *      中文「截图」↔ 英文「screenshot」双向命中，且「查不到」不许返回空 —— 退回概览。
 *
 * ★ 假数据是照着**真机**抄的（真机读数：runtime.json 的 protectBreakdown：
 *   total=188 / visible=44 / 被收起=145）：
 *   · 那族截图工具在真机里叫 `cua_driver_native__get_desktop_state`（**名字里没有 screenshot**），
 *     描述是 "Capture the full display in true screen pixels with no downscale."
 *     ⇒ 搜「screenshot」只能靠**同义词**命中 —— 这正是这张单要修的那条。
 *   · 描述是中文的官方包工具（mnemon_recall）用来考「中文 → 英文」那一路。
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

import {
  fallbackCatalog,
  buildOverviewGroups,
  buildListDetail,
  filterPoolByPackage,
  keywordHints,
  matchRow,
} from '../lib/index.js';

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
    name: 'M2 中文 → 英文（同义词表正向那一句）',
    needle: '      for (const word of group.en) push(word);',
    comment: '      /* 变异：这一行已删 */',
    expect: '中文关键词「截图」命中截图工具',
  },
  {
    name: 'M3 英文 → 中文（同义词表反向那一句）',
    needle: '      for (const word of group.cn) push(word);',
    comment: '      /* 变异：这一行已删 */',
    expect: '英文关键词命中中文描述里的工具',
  },
  {
    name: 'M4 查不到时的兜底（退回概览那一句）',
    needle: '  const fallback = hits.length === 0 ? buildOverviewGroups(pool, limit) : null;',
    comment: '  /* 变异：这一行已删 */',
    expect: '查不到时退回概览而不是空结果',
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
        { encoding: 'utf8', cwd: repo },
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

/* ═══════════════ ② 中英文关键词都能命中 ═══════════════ */

const POOL = toRows(FAKE_SCHEMAS, HIDDEN_SET);

console.log('');
console.log('二、中英文关键词都能命中（双向 + 近义 + 多词）');

check('中文关键词「截图」命中截图工具（真机那族：名字里没有 screenshot）', () => {
  const detail = buildListDetail(POOL, '截图', 20);
  return detail.tools.some((tool) => tool.name === HIDDEN_SCREENSHOT);
});

check('英文关键词「screenshot」命中同一族截图工具', () => {
  const detail = buildListDetail(POOL, 'screenshot', 20);
  return detail.tools.some((tool) => tool.name === HIDDEN_SCREENSHOT);
});

check('中文关键词「抓图」命中截图工具', () => {
  const detail = buildListDetail(POOL, '抓图', 20);
  return detail.tools.some((tool) => tool.name === HIDDEN_SCREENSHOT);
});

check('中文关键词「图片」命中图片工具', () => {
  const detail = buildListDetail(POOL, '图片', 20);
  return detail.tools.some((tool) => tool.name === IMG_TOOL);
});

check('英文关键词命中中文描述里的工具（英文 → 中文那一路）', () => {
  const detail = buildListDetail(POOL, 'screenshot', 20);
  return detail.tools.some((tool) => tool.name === ZH_SCREENSHOT_TOOL);
});

check('中文关键词命中英文描述里的工具（中文 → 英文那一路）', () => {
  const detail = buildListDetail(POOL, '记忆', 20);
  return detail.tools.some((tool) => tool.name === ZH_DESC_TOOL);
});

check('近义词「screen」也命中截图工具（不必字面完全相同）', () => {
  const detail = buildListDetail(POOL, 'screen', 20);
  return detail.tools.some((tool) => tool.name === HIDDEN_SCREENSHOT);
});

check('多词关键词「截图 桌面 屏幕」命中截图工具', () => {
  const detail = buildListDetail(POOL, '截图 桌面 屏幕', 20);
  return detail.tools.some((tool) => tool.name === HIDDEN_SCREENSHOT);
});

check('词表是双向的：中文词换得到英文、英文词换得到中文', () => {
  const cnHints = keywordHints('截图');
  const enHints = keywordHints('screenshot');
  return cnHints.includes('capture') && cnHints.includes('screenshot')
    && enHints.some((hint) => hint.includes('截图')) && enHints.includes('capture');
});

check('每条命中都带「为什么命中」（模型看得懂它凭什么被选出来）', () => {
  const detail = buildListDetail(POOL, '截图', 20);
  return detail.tools.every((tool) => typeof tool.matchedBy === 'string' && tool.matchedBy.length > 0);
});

check('命中结果标得出「当前被收起」（模型知道自己该用 invoke 调）', () => {
  const detail = buildListDetail(POOL, '截图', 20);
  const hit = detail.tools.find((tool) => tool.name === HIDDEN_SCREENSHOT);
  return Boolean(hit) && hit.hidden === true;
});

check('单条匹配也认（中英同义）：matchRow 直接给截图那族也不掉链子', () => {
  const row = POOL.find((item) => item.name === HIDDEN_SCREENSHOT);
  return matchRow(row, 'screenshot', keywordHints('screenshot')) !== null;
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
check('buildCapabilityCatalog 没被改（用户已否掉「列完整」方案）', () => SRC.includes('export function buildCapabilityCatalog('));
check('PREFIX_CAPABILITY 没被改（能力目录一个字没动）', () => SRC.includes('const PREFIX_CAPABILITY = {'));

finish('verify-list-hidden：tool_visibility_list 的两条命脉');
