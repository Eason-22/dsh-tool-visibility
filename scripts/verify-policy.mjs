/**
 * scripts/verify-policy.mjs —— 判定层自检：谁该常驻、谁该按需，判得对不对。
 *
 * 这条验证证明什么（纯判定层，不碰宿主、不碰磁盘）：
 *   1. 保护名单里的工具（ops_bash/write/edit/subagent）永远常驻，一个都收不掉；
 *   2. **没有统计数据就不收**（fail-safe 底线）：宁可这次不省 token，也不能凭空收掉一个工具；
 *   3. 有统计数据时才按调用次数 / 会话覆盖数判定：热工具常驻，冷工具收掉并注明原因；
 *   4. narrow=false 时全部常驻（最快的回退手段）；
 *   5. 显式 dynamic 名单能收普通工具，但**收不动保护名单**；
 *   6. 统计损坏（tools 不是对象）时判定层退回「全部常驻」，且不抛错；
 *   7. estimateTokens 的换算比例大致是 3.5 字符 / token。
 *
 * ★★ 这条自检守的是**判定层（decide()）自己**的语义，**不是「可见性」**（2026-12-04 task-105 起）：
 *   用户拍板的口径是「保护名单就是勾选名单，这两个是一个东西，所以只留第二道关卡就好了，
 *   **不勾的就不保护**」⇒ 可见性**只由勾选决定，统计完全不参与**。
 *   decide() 本身**保留**（它的统计语义还要给设置页显示数字用），但 lib/index.js 的
 *   computeDenyList **已经不再用 decide() 的结果决定可见性**。
 *   ⇒ 下面第 2、3 条断言（「热工具常驻 / 冷工具收掉」）**看着**像与新口径矛盾，其实不是：
 *     它们说的是 decide() 这层函数的输出，不是「模型看得见什么」。
 *     ★ **别把它们"改新"** —— 那会破坏 decide() 自己的契约。
 *   ★ 真正守「只有勾选决定常驻」的是 scripts/verify-narrow.mjs（N4a / N4b）
 *     与 scripts/verify-protect.mjs（P9）—— 它们在**真正生效的收窄路径**上验。
 *
 * 失败意味着什么：
 *   插件会误收工具（会话当场失去行动能力 —— 真机上已经发生过 write/edit/subagent 一起消失的事故），
 *   或者该收的不收（token 白花）。
 *
 * 退出码：0 = 全部通过；1 = 有断言没过。
 */

import {
  PROTECT_TOOLS,
  DEFAULTS,
  normalizeConfig,
  normalizeLearned,
  decide,
  estimateTokens,
  expandProtectPackages,
} from '../lib/policy.js';

/* ---------- 断言小工具：失败时必须点名是哪一条没过 ---------- */

const failures = [];
let total = 0;

function check(label, ok, detail = '') {
  total += 1;
  if (ok) {
    console.log(`  [过] ${label}`);
    return true;
  }
  const text = detail ? `${label} —— ${detail}` : label;
  failures.push(text);
  console.log(`  [不过] ${text}`);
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

/** 从 Map 里取出原因；取不到就返回一个可读的占位串。 */
function reasonOf(hidden, name) {
  return hidden instanceof Map ? (hidden.get(name) ?? '(没有原因)') : '(hidden 不是 Map)';
}

console.log('== verify-policy：判定层自检 ==');

/* ---------- 1. 保护名单命中 ---------- */

{
  const names = ['ops_bash', 'write', 'edit', 'subagent'];
  const result = decide({ toolNames: names, config: normalizeConfig({}), learned: null });
  const missing = names.filter((name) => !result.resident.includes(name));
  check(
    '1.1 保护名单的四个工具（ops_bash/write/edit/subagent）全在 resident',
    missing.length === 0,
    `缺：${missing.join(', ')}`,
  );
  check(
    '1.2 保护名单命中时 hidden 为空',
    result.hidden.size === 0,
    `hidden=${JSON.stringify([...result.hidden.entries()])}`,
  );
}

/* ---------- 2. 无数据不收（fail-safe 底线） ---------- */

{
  const result = decide({ toolNames: ['mystery_tool'], config: normalizeConfig({}), learned: null });
  check(
    '2.1 没有统计数据时 mystery_tool 不被收起',
    !result.hidden.has('mystery_tool'),
    `hidden=${JSON.stringify([...result.hidden.entries()])}`,
  );
  check(
    '2.2 没有统计数据时 hidden 为空',
    result.hidden.size === 0,
    `hidden=${JSON.stringify([...result.hidden.entries()])}`,
  );
}

/* ---------- 3. 有数据才收：热工具常驻、冷工具收掉 ---------- */

const learnedFixture = { totalSessions: 100, tools: { hot: { calls: 500, sessions: 80 } } };

{
  const result = decide({
    toolNames: ['hot', 'cold'],
    config: normalizeConfig({}),
    learned: learnedFixture,
  });
  check(
    '3.1 热工具 hot 在 resident',
    result.resident.includes('hot'),
    `resident=${JSON.stringify(result.resident)}`,
  );
  check(
    '3.2 冷工具 cold 在 hidden',
    result.hidden.has('cold'),
    `hidden=${JSON.stringify([...result.hidden.entries()])}`,
  );
  check(
    '3.3 cold 被收掉的原因是 no-usage',
    reasonOf(result.hidden, 'cold') === 'no-usage',
    `实际原因：${reasonOf(result.hidden, 'cold')}`,
  );
}

/* ---------- 4. narrow=false → 全部常驻 ---------- */

{
  const result = decide({
    toolNames: ['hot', 'cold'],
    config: normalizeConfig({ narrow: false }),
    learned: learnedFixture,
  });
  check(
    '4.1 narrow=false 时 hot 与 cold 都在 resident',
    result.resident.includes('hot') && result.resident.includes('cold'),
    `resident=${JSON.stringify(result.resident)}`,
  );
  check(
    '4.2 narrow=false 时 hidden 为空',
    result.hidden.size === 0,
    `hidden=${JSON.stringify([...result.hidden.entries()])}`,
  );
}

/* ---------- 5. 显式 dynamic 收得动普通工具，收不动保护名单 ---------- */

{
  // ★ ops_bash 现在是**按包**受保护的（dsh-ops）—— 这里走同一条路展开，
  //   断言的意图不变：受保护的工具，即使被显式写成 dynamic，也收不动。
  const opsProtected = expandProtectPackages({
    packages: ['dsh-ops'],
    owners: new Map([['ops_bash', 'dsh-ops']]),
    knownPackages: ['dsh-ops'],
  }).tools;
  const result = decide({
    toolNames: ['ops_bash', 'exotic'],
    config: normalizeConfig({ dynamic: ['ops_bash', 'exotic'] }),
    learned: null,
    protectedSet: opsProtected,
  });
  check(
    '5.1 普通工具 exotic 被显式 dynamic 收掉',
    result.hidden.has('exotic'),
    `hidden=${JSON.stringify([...result.hidden.entries()])}`,
  );
  check(
    '5.2 保护名单 ops_bash 收不动（仍在 resident）',
    result.resident.includes('ops_bash'),
    `resident=${JSON.stringify(result.resident)}`,
  );
}

/* ---------- 6. 统计损坏 → 退回「全部常驻」，不抛错 ---------- */

{
  const broken = normalizeLearned({ tools: 'not-an-object' });
  check('6.1 normalizeLearned({tools:"not-an-object"}) 返回 null', broken === null, `实际是 ${JSON.stringify(broken)}`);

  let threw = false;
  let result = null;
  try {
    result = decide({ toolNames: ['mystery_tool'], config: normalizeConfig({}), learned: null });
  } catch (error) {
    threw = true;
    console.log(`       抛错内容：${String(error)}`);
  }
  check('6.2 decide 传 null 不抛错', !threw);
  check(
    '6.3 decide 传 null 时 hidden 为空',
    !threw && result !== null && result.hidden.size === 0,
    threw ? '上一步抛错了' : `hidden=${JSON.stringify([...result.hidden.entries()])}`,
  );
}

/* ---------- 7. estimateTokens 的换算比例 ---------- */

{
  const tokens = estimateTokens(350);
  check(
    '7.1 estimateTokens(350) ≈ 100（允许 ±5）',
    Number.isFinite(tokens) && Math.abs(tokens - 100) <= 5,
    `实际是 ${tokens}`,
  );
}

/* ---------- 附：保护名单本身的基本性质（不算施工单条目，只作上下文打印） ---------- */

console.log(`  [信息] PROTECT_TOOLS 共 ${PROTECT_TOOLS.length} 条；DEFAULTS 键：${Object.keys(DEFAULTS).join(', ')}`);

finish('verify-policy');
