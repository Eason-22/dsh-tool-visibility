/**
 * scripts/verify-policy.mjs —— 判定层自检：谁该常驻、谁该按需，判得对不对。
 *
 * ★★ 2026-12-05（task-38）：**判定层的口径已经变了**，这份自检跟着改。
 *   task-37 把「统计式自动判定」那条线整条删掉了：autoPolicy / minCalls /
 *   minSessionRatio / dynamic 四个配置键删除，decide() 里那段
 *   「按调用次数 / 会话覆盖数判冷热」的分支删除。
 *   ⇒ decide() 现在**只剩三件事**：
 *     ① 保护名单（PROTECT_TOOLS 那 5 个 + 运行时按包展开出来的那一份）⇒ 常驻；
 *     ② 显式常驻名单（config.resident）⇒ 常驻；
 *     ③ narrow=false ⇒ 全部常驻。
 *   ⇒ 第四种工具（既不在保护名单、也不在显式常驻名单、且 narrow=true）：
 *     **既不算常驻、也不算收起** —— 判定层**不表态**。
 *     真正的可见性由 lib/index.js 的 computeDenyList 按「勾选」算，统计不参与。
 *
 * 这条验证证明什么（纯判定层，不碰宿主、不碰磁盘）：
 *   1. 保护名单里的工具永远常驻，一个都收不掉（两路：宿主原生那 5 个 + 按包展开的）；
 *   2. **没有统计数据就不收**（fail-safe 底线）：宁可这次不省 token，也不能凭空收掉一个工具；
 *   3. **统计不参与判定**：统计再热也不进 resident，统计再冷也不进 hidden，
 *      换一份完全相反的统计，判定结果逐字不变；
 *   4. narrow=false 时全部常驻（最快的回退手段）；
 *   5. 显式常驻名单（config.resident）里的工具常驻；保护名单压得住任何名单；
 *   6. 统计损坏（tools 不是对象）时判定层不抛错；
 *   7. estimateTokens 的换算比例大致是 3.5 字符 / token。
 *
 * ★ 真正守「只有勾选决定常驻」的是 scripts/verify-narrow.mjs（N4a / N4b）
 *   与 scripts/verify-protect.mjs（P9）—— 它们在**真正生效的收窄路径**上验。
 *   这条守的是 decide() 这层函数自己的契约。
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

console.log('== verify-policy：判定层自检 ==');

/* ---------- 1. 保护名单命中 ---------- */

{
  // ★ 保护名单**分两路**（这条自检原来把两路混成一路，所以从一开始就不成立）：
  //   ① PROTECT_TOOLS —— 宿主原生那 5 个（edit / write / todo_write / ask_user_question / skill），
  //      它们没有插件归属，只能写名字；
  //   ② 按包展开出来的那一份（expandProtectPackages）—— ops_bash / subagent 这些走这条路。
  //   原来那条断言点名 ops_bash / write / edit / subagent「全在 resident」，
  //   可 ops_bash 与 subagent 根本不在 PROTECT_TOOLS 里 ⇒ 它只可能红。
  const nativeNames = [...PROTECT_TOOLS];
  const nativeResult = decide({ toolNames: nativeNames, config: normalizeConfig({}), learned: null });
  const missingNative = nativeNames.filter((name) => !nativeResult.resident.includes(name));
  check(
    '1.1 宿主原生保护名单（PROTECT_TOOLS）里的每个工具都在 resident',
    missingNative.length === 0,
    `缺：${missingNative.join(', ')}`,
  );
  check(
    '1.2 保护名单命中时 hidden 为空',
    nativeResult.hidden.size === 0,
    `hidden=${JSON.stringify([...nativeResult.hidden.entries()])}`,
  );

  // ② 按包展开的那一路：ops_bash 归属 dsh-ops 包 ⇒ 由调用方把包展开成工具集合喂进来。
  const opsProtected = expandProtectPackages({
    packages: ['dsh-ops'],
    owners: new Map([['ops_bash', 'dsh-ops']]),
    knownPackages: ['dsh-ops'],
  }).tools;
  const byPackage = decide({
    toolNames: ['ops_bash', 'exotic'],
    config: normalizeConfig({}),
    learned: null,
    protectedSet: opsProtected,
  });
  check(
    '1.3 按包展开的保护工具 ops_bash 在 resident 且计入 protectedNames',
    byPackage.resident.includes('ops_bash') && byPackage.protectedNames.includes('ops_bash'),
    `resident=${JSON.stringify(byPackage.resident)} protectedNames=${JSON.stringify(byPackage.protectedNames)}`,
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

/* ---------- 3. 统计不参与判定（2026-12-05 task-37 之后的新口径） ---------- */

const learnedFixture = { totalSessions: 100, tools: { hot: { calls: 500, sessions: 80 } } };
const coldLearnedFixture = { totalSessions: 100, tools: { cold: { calls: 0, sessions: 0 } } };

{
  // ★ 原来这三条断言的是**已经被删掉的统计判定**
  //   （「热工具常驻 / 冷工具收掉 / 收掉的原因是 no-usage」）。
  //   那条分支随 task-37 整条删除 ⇒ 三条断言全部作废。
  //   ★ 这里**不是**把断言改弱了，而是换成了**新口径**的真断言：
  //     统计再热也不进 resident、统计再冷也不进 hidden、
  //     换一份完全相反的统计，判定结果逐字不变。
  const hotResult = decide({
    toolNames: ['hot', 'cold'],
    config: normalizeConfig({}),
    learned: learnedFixture,
  });
  check(
    '3.1 统计上很热的 hot 也在 resident（收起名单是唯一真相：不在里面 = 常驻，统计不参与）',
    hotResult.resident.includes('hot'),
    `resident=${JSON.stringify(hotResult.resident)}`,
  );
  check(
    '3.2 统计上很冷的 cold 也不进 hidden（判定层不表态：既不算常驻、也不算收起）',
    !hotResult.hidden.has('cold'),
    `hidden=${JSON.stringify([...hotResult.hidden.entries()])}`,
  );

  // 最直接的一种形式：同一份配置换一份**完全相反**的统计 ⇒ 判定结果逐字不变。
  const coldResult = decide({
    toolNames: ['hot', 'cold'],
    config: normalizeConfig({}),
    learned: coldLearnedFixture,
  });
  check(
    '3.3 同一份配置换一份完全相反的统计 ⇒ resident 与 hidden 逐字不变',
    JSON.stringify(hotResult.resident) === JSON.stringify(coldResult.resident)
      && JSON.stringify([...hotResult.hidden.entries()]) === JSON.stringify([...coldResult.hidden.entries()]),
    `热统计 resident=${JSON.stringify(hotResult.resident)} hidden=${JSON.stringify([...hotResult.hidden.entries()])}`
      + ` ｜ 冷统计 resident=${JSON.stringify(coldResult.resident)} hidden=${JSON.stringify([...coldResult.hidden.entries()])}`,
  );

  // ★ 反面那条同样要钉住：**在收起名单里**的工具，哪怕统计上再热，
  //   也不许因此变常驻（统计救不了被收起的工具）。
  // ★ 这是「统计不参与判定」在新口径下的**另一半**：3.1 守「不在名单里 = 常驻」，
  //   3.4 守「在名单里 = 被收起」，两边合起来才是「判定只看收起名单」。
  const hiddenHot = decide({
    toolNames: ['hot', 'cold'],
    config: normalizeConfig({ hiddenTools: ['hot'] }),
    learned: learnedFixture,
  });
  check(
    '3.4 在收起名单里的 hot 不会被统计救回常驻（统计再热也不进 resident）',
    !hiddenHot.resident.includes('hot'),
    `resident=${JSON.stringify(hiddenHot.resident)}`,
  );
  check(
    '3.5 收起名单之外的 cold 照常常驻（不在里面 = 常驻，新工具默认常驻）',
    hiddenHot.resident.includes('cold'),
    `resident=${JSON.stringify(hiddenHot.resident)}`,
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

/* ---------- 5. 收起名单（config.hiddenTools）与保护名单的关系 ---------- */

{
  // ★ 原来这组断言的是**已经被删掉的 dynamic 键**
  //   （「显式 dynamic 名单能收普通工具，但收不动保护名单」）。
  //   dynamic 配置键随 task-37 整条删除 ⇒ 那条机制不存在了，断言自然作废。
  //   ★ 这里换成**活着的那条机制**：显式常驻名单（config.resident）。
  //     —— 注意 decide() 从来**不收**任何工具，它只说「谁常驻」；
  //        「谁被收走」是 lib/index.js 的 computeDenyList 按勾选算的（见 N4a / N4b）。
  const opsProtected = expandProtectPackages({
    packages: ['dsh-ops'],
    owners: new Map([['ops_bash', 'dsh-ops']]),
    knownPackages: ['dsh-ops'],
  }).tools;
  const result = decide({
    toolNames: ['ops_bash', 'exotic', 'plain_tool'],
    config: normalizeConfig({ hiddenTools: ['ops_bash', 'exotic'] }),
    learned: null,
    protectedSet: opsProtected,
  });
  check(
    '5.1 收起名单（config.hiddenTools）里的 exotic 不在 resident（被收起了）',
    !result.resident.includes('exotic'),
    `resident=${JSON.stringify(result.resident)}`,
  );
  check(
    '5.2 保护名单 ops_bash 即使在收起名单里也仍在 resident（保护优先，压得住收起名单）',
    result.resident.includes('ops_bash'),
    `resident=${JSON.stringify(result.resident)}`,
  );
  check(
    '5.3 不在收起名单里的 plain_tool 在 resident（不在里面 = 常驻，新工具默认常驻）',
    result.resident.includes('plain_tool'),
    `resident=${JSON.stringify(result.resident)}`,
  );
}

/* ---------- 6. 统计损坏 → 判定层不抛错 ---------- */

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

/* ---------- 8.（2026-12-08 task-36 已撤销）----------
 *   原来这一段钉的是 2026-12-08 task-34 那套「判不出归属的工具不许被收掉」的旁路补丁
 *   （lib/packages.js 的 isAttributableTool + 这里的 8.1~8.10 共 10 条断言）。
 *   ★ 那套修法**背离设计**（判定只看「是不是新工具」）⇒ 已整段撤销。
 *   ★ 根因在**别处**：工具名历史以前存的是「上一次看到的工具表」⇒ 工具表一变窄，
 *     那些名字就从历史里消失 ⇒ 再回来时被判成「第一次出现」⇒ 被「新工具默认收起」收掉
 *     ⇒ 永远回不来（真机事故：skill / subagent / agent_teams_update_task）。
 *   ★ 真修法 = 历史改**累积并集**（只增不减）：lib/tool-ownership.js 的
 *     updateToolNameHistory；对应的断言在 scripts/verify-rename-inference.mjs 的 ⑨ 段。
 */
/* ---------- 附：保护名单本身的基本性质（不算施工单条目，只作上下文打印） ---------- */

console.log(`  [信息] PROTECT_TOOLS 共 ${PROTECT_TOOLS.length} 条；DEFAULTS 键：${Object.keys(DEFAULTS).join(', ')}`);

finish('verify-policy');
