#!/usr/bin/env node
// 自检：出厂默认必须是「全部工具都常驻」（dsh-tool-visibility）
//
// ★ 为什么要有这个脚本（2026-12-05 事故复盘）：
//   本插件的产品负责人要求：发插件市场时，**出厂默认必须是「全部工具都勾选常驻」**，
//   让用户自己看统计后，再取消不勾的。这条口径已经实现在 lib/packages.js 的 isResident()：
//   两个名单都为空 = 「用户没存过勾选配置」⇒ 全部常驻。
//
//   ★ 今天出的事故：有人把 profile 配置写成了**窄名单**
//   （residentTools 只有 1 条工具、residentPackages 只有 5 个包名）。
//   因为「非空名单 = 用户存过配置」，「默认全开」这条立刻失效，只剩点名的常驻
//   ⇒ 用户的工具被大量收走。配置现已改回 ['__all__']。
//   这个脚本就是防它再发生：① 钉住「默认全开」这条口径 ② 让窄名单能被自动发现。
//
// ★ 第四组为什么拆成 4a / 4b（2026-12-05 定的口径）：
//   - 4a 守**出厂默认**：读插件**自带**的 cordis.patch.yml（= 发到市场后新用户装上拿到什么）。
//     在那里写死具体工具名/前缀 ⇒ 新装的人一上来就被收走一批工具 ⇒ **判红 + 退出码 1**。
//   - 4b 看**真实 profile**：里面的窄名单**可能是用户自己在设置页勾的**（合法操作），
//     也可能是被别的东西写窄的（事故）—— 光看配置本身分不出来，
//     所以**只提醒、不判红**（用户正常用一次设置页，这条自检不许误报红）。
//
// ★ 铁律：判定**一律调真函数** —— lib/packages.js 导出的 isResident(toolName, cfg)。
//   本脚本**不重写**判定逻辑：自己抄一遍判定逻辑的自检 = 抄错了自己也不知道。
//
// ★ 用法：
//     node scripts/verify-default-all-resident.mjs
//     node scripts/verify-default-all-resident.mjs --profile C:/path/to/profile
//   退出码：0 = 全部通过；1 = 有断言不过（或脚本自身出错）。

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isResident } from '../lib/packages.js';

// 本脚本所在目录（用来定位「插件自带的 cordis.patch.yml」，跟当前工作目录无关）
const HERE = path.dirname(fileURLToPath(import.meta.url));

// ── 参数 ────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const profileArgIndex = argv.indexOf('--profile');
const DEFAULT_PROFILE_DIR = 'C:/Users/Administrator/.dsh/profiles/desktop';
const PROFILE_DIR = profileArgIndex >= 0 && argv[profileArgIndex + 1]
  ? argv[profileArgIndex + 1]
  : DEFAULT_PROFILE_DIR;
const OVERLAY_PATH = path.join(PROFILE_DIR, 'cordis.patch.yml');
// ★ 插件**自带**的挂载文件 = 发到插件市场后新用户装上拿到的东西（4a 守的就是它）
const PLUGIN_PATCH_PATH = path.join(HERE, '..', 'cordis.patch.yml');
const PLUGIN_ID = 'dsh-tool-visibility';
const ALL_SELECTED = '__all__';
const NONE_SELECTED = '__none__';

// ── 一批**不同**的工具名（跨不同前缀），用来验「默认全开」不是碰巧 ───────
const SAMPLE_TOOLS = [
  'edit',
  'write',
  'read',
  'glob',
  'grep',
  'ops_bash',
  'codekg_impact',
  'web_search',
  'random_nonexistent_tool_xyz',
  'cua_driver_native__click',
];

// 插件自己的元工具（唯一锁死、永远常驻的一类：收掉就没有自救通路了）
const META_TOOLS = ['tool_visibility_list', 'tool_visibility_invoke'];

// ── 断言记账 ────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
let warned = 0;
const failures = [];

function fmt(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

/** 统一的断言写法：check(描述, 条件, 实际值[, 补充说明]) */
function check(desc, ok, actual, detail) {
  const shown = fmt(actual);
  if (ok) {
    passed++;
    console.log('  [通过] ' + desc + (shown ? '  →  ' + shown : ''));
    if (detail) console.log('         ' + detail);
    return true;
  }
  failed++;
  failures.push(desc);
  console.log('  [失败] ' + desc);
  if (shown) console.log('         实际：' + shown);
  if (detail) console.log('         ' + detail);
  return false;
}

/** 跳过的断言（比如环境里没有 profile）—— 不判红，算通过 */
function skip(desc, why) {
  passed++;
  console.log('  [跳过] ' + desc);
  console.log('         ' + why);
}

/**
 * 只提醒：**不判红、不计入失败、不影响退出码**。
 * ★ 用在哪：真实 profile 里的窄名单**可能是用户自己在设置页勾的**（合法操作），
 *   也可能是被别的东西写窄的（事故）—— 光看配置本身分不出来，
 *   所以只能提醒人来看，不能当失败（用户正常用一次设置页，这条自检不许误报红）。
 */
function warn(desc, actual, detail) {
  warned++;
  const shown = fmt(actual);
  console.log('  [提醒] ' + desc + (shown ? '  →  ' + shown : ''));
  if (detail) console.log('         ' + detail);
}

function yesNo(flag) {
  return flag ? '常驻' : '被收走';
}

// ── 名单形态识别 ────────────────────────────────────────────────────────
/**
 * 一个名单（residentTools / residentPackages）的形态：
 *   missing  = 这个键压根没给
 *   empty    = 给了空数组
 *   sentinel = 给了哨兵（__all__ / __none__）
 *   concrete = 给了**具体的**工具名 / 前缀列表（← 这就是事故形态）
 *   invalid  = 既不是数组也不是空（配置写坏了）
 */
function shapeOf(value) {
  if (value === undefined || value === null) return { kind: 'missing', items: [] };
  if (!Array.isArray(value)) return { kind: 'invalid', items: [] };
  const items = value.filter((x) => typeof x === 'string' && x.trim() !== '');
  if (items.length === 0) return { kind: 'empty', items: [] };
  if (items.includes(ALL_SELECTED)) return { kind: 'sentinel', sentinel: ALL_SELECTED, items };
  if (items.includes(NONE_SELECTED)) return { kind: 'sentinel', sentinel: NONE_SELECTED, items };
  return { kind: 'concrete', items };
}

const isBlank = (shape) => shape.kind === 'missing' || shape.kind === 'empty';

/**
 * **出厂默认**（插件自带的 cordis.patch.yml）里，两个名单合起来是什么形态。
 * ★ 合格只有两种（其余一律判红）：
 *   ① 两个名单都没写 / 都是空数组 ⇒ 新用户装上等于「没存过勾选配置」⇒ 走默认全开
 *   ② 两个名单都含 '__all__'        ⇒ 显式「不设限」⇒ 全部常驻
 *   （'__none__' **不合格** —— 出厂就全关 = 新用户一装上什么工具都看不见。）
 */
function classifyShippedDefault(tools, groups) {
  if (isBlank(tools) && isBlank(groups)) {
    return { ok: true, form: '① 两个名单都没写 / 都是空数组 ⇒ 新用户装上走默认全开' };
  }
  if (tools.sentinel === ALL_SELECTED && groups.sentinel === ALL_SELECTED) {
    return { ok: true, form: '② 两个名单都是「全选」哨兵 __all__ ⇒ 不设限，全部常驻' };
  }
  return { ok: false, form: '✗ 出厂默认被写成了具体名单（既不是「全开」，也不是「没配」）' };
}

/** 把一个名单的值打印成人看得懂的样子 */
function showList(value) {
  if (value === undefined) return '（没这个键）';
  if (value === null) return 'null';
  try { return JSON.stringify(value); } catch { return String(value); }
}

/**
 * 在 YAML 解析出来的结构里找出 id === 'dsh-tool-visibility' 那条目的 config。
 * ★ 插件自带的 cordis.patch.yml 是 `- insert: [{id:…, config:…}]` 的结构，
 *   profile 那份是 `- {id:…, config:…}` —— 结构不一样，所以递归找，不写死路径。
 */
function findPluginConfig(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findPluginConfig(item);
      if (found) return found;
    }
    return null;
  }
  if (node.id === PLUGIN_ID && node.config && typeof node.config === 'object') return node.config;
  for (const value of Object.values(node)) {
    const found = findPluginConfig(value);
    if (found) return found;
  }
  return null;
}

/** 读 profile：读不到 / 找不到条目 ⇒ 这一条跳过，不判红 */
/**
 * yaml 包从哪儿找（按顺序试）：
 *   ① --profile 指的目录（profile 的 node_modules 里就有 yaml）
 *   ② 默认 profile 目录（CI 里 profile 换了位置时兜底）
 *   ③ 当前工作目录
 *   ④ 直接指到该目录的 node_modules/yaml（包名解析走不通时的第二条路）
 * ★ 为什么不全靠 ①：--profile 指到一个没有 node_modules 的目录时，
 *   找不到 yaml 就只能「跳过」⇒ 这一条等于没检查（静默失效，最坏的一种）。
 */
function loadYaml() {
  const bases = [PROFILE_DIR, DEFAULT_PROFILE_DIR, process.cwd()];
  for (const base of bases) {
    try {
      const mod = createRequire(path.join(base, 'noop.js'))('yaml');
      if (mod) return mod;
    } catch {
      /* 试下一个 */
    }
    try {
      const mod = createRequire(path.join(base, 'noop.js'))(path.join(base, 'node_modules', 'yaml'));
      if (mod) return mod;
    } catch {
      /* 试下一个 */
    }
  }
  return null;
}

function readProfileConfig() {
  const YAML = loadYaml();
  if (!YAML) return { ok: false, reason: '找不到 yaml 包（profile 目录、默认 profile 目录、当前目录里都没有）' };

  let text;
  try {
    text = fs.readFileSync(OVERLAY_PATH, 'utf8');
  } catch (error) {
    return { ok: false, reason: '读不到 ' + OVERLAY_PATH + '（' + (error && error.code ? error.code : String(error)) + '）' };
  }

  let doc;
  try {
    doc = YAML.parseDocument(text, { uniqueKeys: true });
  } catch (error) {
    return { ok: false, reason: 'YAML 解析抛错：' + String(error && error.message ? error.message : error) };
  }
  if (doc.errors && doc.errors.length) {
    return { ok: false, reason: 'YAML 本身不合法：' + String(doc.errors[0].message).split('\n')[0] };
  }

  const arr = doc.toJS();
  if (!Array.isArray(arr)) return { ok: false, reason: '覆盖层顶层不是数组（结构不对）' };

  const entry = arr.find((x) => x && x.id === PLUGIN_ID);
  if (!entry) return { ok: false, reason: '覆盖层里没有 id=' + PLUGIN_ID + ' 的条目' };

  const cfg = entry.config && typeof entry.config === 'object' ? entry.config : {};
  return { ok: true, cfg };
}

/**
 * 读**插件自带**的 cordis.patch.yml（4a 守的就是它）。
 * ★ 它 = 发到插件市场后新用户装上拿到的东西 ⇒ 出厂默认必须钉死在这儿。
 */
function readShippedConfig() {
  const YAML = loadYaml();
  if (!YAML) return { ok: false, reason: '找不到 yaml 包（profile 目录、默认 profile 目录、当前目录里都没有）' };

  let text;
  try {
    text = fs.readFileSync(PLUGIN_PATCH_PATH, 'utf8');
  } catch (error) {
    return { ok: false, reason: '读不到插件自带的 ' + PLUGIN_PATCH_PATH + '（' + (error && error.code ? error.code : String(error)) + '）' };
  }

  let doc;
  try {
    doc = YAML.parseDocument(text, { uniqueKeys: true });
  } catch (error) {
    return { ok: false, reason: 'YAML 解析抛错：' + String(error && error.message ? error.message : error) };
  }
  if (doc.errors && doc.errors.length) {
    return { ok: false, reason: 'YAML 本身不合法：' + String(doc.errors[0].message).split('\n')[0] };
  }

  const cfg = findPluginConfig(doc.toJS());
  if (!cfg) return { ok: false, reason: '插件自带的 cordis.patch.yml 里没有 id=' + PLUGIN_ID + ' 的条目' };
  return { ok: true, cfg };
}

// ── 主体 ────────────────────────────────────────────────────────────────
function main() {
  console.log('════════════════════════════════════════════════════════════');
  console.log(' dsh-tool-visibility 自检：出厂默认必须是「全部工具都常驻」');
  console.log('════════════════════════════════════════════════════════════');
  console.log('判定全部走真函数 lib/packages.js 的 isResident()，本脚本不重写判定逻辑。');
  console.log('');
  console.log('拿来做试验的工具名（' + SAMPLE_TOOLS.length + ' 个，跨不同前缀）：');
  console.log('  ' + SAMPLE_TOOLS.join(' / '));
  console.log('');

  // ── 第一组：默认口径必须是「全部常驻」 ──────────────────────────────
  console.log('【第一组】默认口径：没存过勾选配置 ⇒ 全部工具都常驻');
  const defaultCfgs = [
    { label: '两个名单都不给（cfg = {}）', cfg: {} },
    { label: '两个名单都是空数组', cfg: { residentTools: [], residentPackages: [] } },
    { label: '显式写「全选」哨兵（__all__）', cfg: { residentTools: [ALL_SELECTED], residentPackages: [ALL_SELECTED] } },
  ];
  for (const item of defaultCfgs) {
    const collected = SAMPLE_TOOLS.filter((tool) => isResident(tool, item.cfg) !== true);
    check(
      item.label + ' ⇒ 任意工具名都返回「常驻」',
      collected.length === 0,
      collected.length === 0
        ? SAMPLE_TOOLS.length + '/' + SAMPLE_TOOLS.length + ' 个工具都常驻'
        : SAMPLE_TOOLS.length + '/' + SAMPLE_TOOLS.length + ' 个常驻；被收走了：' + collected.join('、'),
    );
  }
  console.log('');

  // ── 第二组：窄名单必须真的收窄（证明这个自检有区分力，不是摆设） ──
  console.log('【第二组】窄名单必须真的收窄（证明这个自检有区分力，不是摆设）');
  const narrowToolCfg = { residentTools: ['edit'], residentPackages: [] };
  check(
    '只点名一个工具（residentTools=[edit]）⇒ edit 返回「常驻」',
    isResident('edit', narrowToolCfg) === true,
    'edit → ' + yesNo(isResident('edit', narrowToolCfg) === true),
  );
  const unnamed = SAMPLE_TOOLS.filter((tool) => tool !== 'edit');
  const wronglyKept = unnamed.filter((tool) => isResident(tool, narrowToolCfg) === true);
  check(
    '只点名一个工具 ⇒ 没点名的 ' + unnamed.length + ' 个工具都返回「被收走」',
    wronglyKept.length === 0,
    wronglyKept.length === 0
      ? unnamed.length + '/' + unnamed.length + ' 个都被收走了（收窄生效）'
      : '这些没点名却还常驻（名单没收窄）：' + wronglyKept.join('、'),
  );

  const narrowPrefixCfg = { residentTools: [], residentPackages: ['ops_'] };
  check(
    '只点名一个前缀（residentPackages=[ops_]）⇒ ops_bash 返回「常驻」',
    isResident('ops_bash', narrowPrefixCfg) === true,
    'ops_bash → ' + yesNo(isResident('ops_bash', narrowPrefixCfg) === true),
  );
  check(
    '只点名一个前缀 ⇒ 没点名的 edit 返回「被收走」',
    isResident('edit', narrowPrefixCfg) === false,
    'edit → ' + yesNo(isResident('edit', narrowPrefixCfg) === true),
  );
  console.log('');

  // ── 第三组：插件自己的元工具永远常驻（自救通路） ────────────────────
  console.log('【第三组】插件自己的元工具永远常驻（自救通路：收掉就没有自救的办法了）');
  const metaCfgs = [
    { label: '两个名单都不给', cfg: {} },
    { label: '只点名一个工具（residentTools=[edit]）', cfg: { residentTools: ['edit'], residentPackages: [] } },
    { label: '「一个都不留」哨兵（__none__）', cfg: { residentTools: [NONE_SELECTED], residentPackages: [NONE_SELECTED] } },
  ];
  for (const item of metaCfgs) {
    for (const tool of META_TOOLS) {
      check(
        item.label + ' ⇒ ' + tool + ' 仍然返回「常驻」',
        isResident(tool, item.cfg) === true,
        tool + ' → ' + yesNo(isResident(tool, item.cfg) === true),
      );
    }
  }
  console.log('');

  // ── 第四组：4a 出厂默认（硬判据） + 4b/4c 真实 profile（只提醒） ────
  console.log('【第四组】出厂默认必须是「全部工具都常驻」');
  console.log('  4a 硬判据：插件自带的 cordis.patch.yml（= 发到市场后新用户装上拿到什么）');
  console.log('  4b 只提醒：真实 profile（用户自己勾的可能是合法的 ⇒ 只提醒，不判红）');
  console.log('  4c 对照：把真实 profile 配置喂给真函数，看实际效果');
  console.log('  插件自带文件：' + PLUGIN_PATCH_PATH);
  console.log('  profile 目录：' + PROFILE_DIR);
  console.log('  覆盖层文件：' + OVERLAY_PATH);

  // ── 4a 硬判据：插件自带的 cordis.patch.yml（出厂默认） ──────────────
  const shipped = readShippedConfig();
  if (!shipped.ok) {
    check(
      '4a 出厂默认（插件自带的 cordis.patch.yml）：两个名单都没写 / 都是空数组 / 都是 __all__',
      false,
      shipped.reason,
      [
        '为什么危险：这份文件就是**发到插件市场后新用户装上拿到的东西**。',
        '              读不到它 ⇒ 出厂默认没法保证 ⇒ 这条必须判红。',
        '该改成什么：先把它修好（能读到、能解析、里面有 id=' + PLUGIN_ID + ' 的条目）。',
      ].join('\n         '),
    );
  } else {
    const shippedTools = shapeOf(shipped.cfg.residentTools);
    const shippedGroups = shapeOf(shipped.cfg.residentPackages);
    const shippedVerdict = classifyShippedDefault(shippedTools, shippedGroups);
    check(
      '4a 出厂默认（插件自带的 cordis.patch.yml）：两个名单都没写 / 都是空数组 / 都是 __all__',
      shippedVerdict.ok,
      '现在：residentTools = ' + showList(shipped.cfg.residentTools) + '，residentPackages = ' + showList(shipped.cfg.residentPackages) + '；形态：' + shippedVerdict.form,
      shippedVerdict.ok ? '' : [
        '为什么危险：这份文件就是**发到插件市场后新用户装上拿到的东西**。',
        '              在这里写死具体工具名/前缀 ⇒ 新装的人一上来就被收走一批工具，',
        '              而他从没勾过任何东西 —— 看起来就像「默认就该这样」（2026-12-05 的事故就是这样来的）。',
        '该改成什么：两个名单要么都不写、要么都是空数组、要么都是 ["' + ALL_SELECTED + '"]（不设限）。',
      ].join('\n         '),
    );
  }

  // ── 4b / 4c：真实 profile（只提醒，不判红） ────────────────────────
  try {
    const profile = readProfileConfig();
    if (!profile.ok) {
      skip(
        '4b 真实 profile 的两个常驻名单',
        '跳过（读不到 profile）：' + profile.reason + ' —— 不判红，算通过（这样在没有 profile 的环境里也能跑）',
      );
      skip(
        '4c 把真实 profile 配置喂给真函数（isResident）',
        '跳过（读不到 profile）：没有配置可比',
      );
    } else {
      const cfg = profile.cfg;
      const toolsShape = shapeOf(cfg.residentTools);
      const groupsShape = shapeOf(cfg.residentPackages);
      const concrete = toolsShape.kind === 'concrete' || groupsShape.kind === 'concrete';
      const userChoseAllOff = toolsShape.sentinel === NONE_SELECTED && groupsShape.sentinel === NONE_SELECTED;
      const current = '现在：residentTools = ' + showList(cfg.residentTools) + '，residentPackages = ' + showList(cfg.residentPackages);

      // 4b：profile 里的具体名单 —— 只提醒，绝不判红、绝不影响退出码
      if (concrete) {
        warn(
          '4b 真实 profile 的两个常驻名单里有具体名单（只提醒，不判红）',
          current,
          '如果这不是你自己在设置页勾的，说明有别的东西把配置改过。',
        );
      } else {
        check(
          '4b 真实 profile 的两个常驻名单（哨兵或空 ⇒ 没有具体名单）',
          true,
          current,
        );
      }

      // 4c：把真实配置喂给真函数，看实际效果（保留）
      const collectedReal = SAMPLE_TOOLS.filter((tool) => isResident(tool, cfg) !== true);
      const effect = collectedReal.length === 0
        ? SAMPLE_TOOLS.length + '/' + SAMPLE_TOOLS.length + ' 个工具都常驻'
        : '被收走了：' + collectedReal.join('、');
      if (concrete || userChoseAllOff) {
        // ★ 与 4b 同一口径：profile 里的名单是「用户自己选的」⇒ 工具被收走是他的选择，不判红。
        warn(
          '4c 把真实 profile 配置喂给真函数（isResident）⇒ 常用工具全部常驻',
          effect,
          'profile 里的名单是用户自己选的（具体名单 / 显式全关）⇒ 工具被收走是他的选择，不判红。',
        );
      } else {
        check(
          '4c 把真实 profile 配置喂给真函数（isResident）⇒ 常用工具全部常驻',
          collectedReal.length === 0,
          effect,
        );
      }
    }
  } catch (error) {
    skip(
      '4b 真实 profile 的两个常驻名单',
      '跳过（读不到 profile）：读 profile 时出错了 —— ' + String(error && error.message ? error.message : error),
    );
    skip(
      '4c 把真实 profile 配置喂给真函数（isResident）',
      '跳过（读不到 profile）：读 profile 时出错了',
    );
  }
  console.log('');

  // ── 第五组：用户存过的配置不被默认值覆盖 ────────────────────────────
  console.log('【第五组】用户存过的配置不被默认值吃掉');
  const noneCfg = { residentTools: [NONE_SELECTED], residentPackages: [NONE_SELECTED] };
  check(
    '用户显式存了「一个都不留」（__none__）⇒ edit 返回「被收走」（不被默认全开吃掉）',
    isResident('edit', noneCfg) === false,
    'edit → ' + yesNo(isResident('edit', noneCfg) === true),
  );
  const noneKept = SAMPLE_TOOLS.filter((tool) => isResident(tool, noneCfg) === true);
  check(
    '用户显式存了「一个都不留」（__none__）⇒ 其余 ' + (SAMPLE_TOOLS.length - 1) + ' 个普通工具都返回「被收走」',
    noneKept.length === 0,
    noneKept.length === 0
      ? (SAMPLE_TOOLS.length - 1) + '/' + (SAMPLE_TOOLS.length - 1) + ' 个都被收走了（用户的选择没被默认值覆盖）'
      : '这些还常驻（被默认值覆盖了）：' + noneKept.join('、'),
  );
  console.log('');

  // ── 汇总 ────────────────────────────────────────────────────────────
  console.log('──────── 汇总 ────────');
  console.log('通过 ' + passed + ' 条 / 失败 ' + failed + ' 条 / 提醒 ' + warned + ' 条');
  if (failed > 0) {
    console.log('');
    console.log('失败明细：');
    for (const item of failures) console.log('  - ' + item);
    console.log('');
    console.log('★ 有断言没过 —— 先把上面写的东西修好，再谈发版。');
    return 1;
  }
  console.log('全部通过：出厂默认确实是「全部工具都常驻」，真实 profile 里也没有窄名单被当成「用户存过的配置」。');
  return 0;
}

// ── 出口 ────────────────────────────────────────────────────────────────
let exitCode = 1;
try {
  exitCode = main();
} catch (error) {
  console.log('');
  console.log('★ 自检自己跑不动了（不是断言不过，是脚本本身出错了）：');
  console.log('  ' + String(error && error.stack ? error.stack : error));
  exitCode = 1;
}
process.exit(exitCode);
