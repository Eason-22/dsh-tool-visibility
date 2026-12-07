#!/usr/bin/env node
/**
 * verify-host-restrict-report —— 守住「宿主拒绝收窄」那条路 + 「老字段读时迁移」那段判定。
 *
 * 这条自检证明什么：
 *   ① lib/index.js 的三个函数（宿主收窄的「报出来 + 剔掉重试 + 整体不收」）：
 *      宿主是**全有或全无**（tools.restrict 收到它不收的名字就抛错）——
 *      我们必须做到「一个名字收不掉不拖垮全部收窄」，而且：
 *        · 找得到 ⇒ **报出来**（rejected 点名 + reason 里点名）+ 从这一跳剔掉重试 ⇒ 其余照收；
 *        · 剔完仍不行 ⇒ **整体不收**（这一跳一个都不收）+ 宿主报错原样带出；
 *        · 探针**成功即撤销**，不许留副作用；探针次数是**二分**级的（不随名单长度线性涨）。
 *   ② lib/policy.js 的老字段迁移（老字段 → residentTools）分三档：
 *        ① residentTools 非空 ⇒ 老名字**追加**在后面，原口径不动；
 *        ② residentTools 空、residentPackages 非空 ⇒ 老名单就是点名名单，**不带**「全选」哨兵；
 *        ③ 两个都空 ⇒ **必须带「全选」哨兵**，把「全部常驻」的口径保住。
 *      ★ 第③档是最大的坑：老名字直接塞进空的 residentTools ⇒ 用户从「全部常驻」变成
 *        「只留这几个」⇒ 可见工具凭空少一大片（静默失效）。这一档有专门断言。
 *
 * ★ 为什么用「假宿主」驱动（不碰真宿主）：
 *   宿主认哪些名字是**宿主的事**，插件代码里不许写死任何工具名。
 *   这里造一个假宿主（它可以「不收」我们指定的名字），测的是**我们这边的判定**。
 *   ⇒ 断言里出现的名字全是假名（fake*），一个真实工具名都没有。
 *
 * ★ 为什么把 lib/ 复制到临时目录再 import：
 *   这三个函数 + 迁移那个函数在 lib/ 里**不是 export 的**（它们是模块内部的），
 *   而 lib/ 这一层**不许改**（改了守卫就跟被测对象纠缠在一起）。
 *   ⇒ 把 lib/ 原样复制到临时目录，只在**副本末尾补一行 export**，import 副本。
 *      副本是当前源码的原样拷贝（只多一行 export）⇒ 测的就是真代码。
 *      ★ 每次跑都重新复制 ⇒ 源码一改，守卫当场就看得见（不用重启、不用重装）。
 *
 * 退出码：0 = 全部通过；1 = 有断言失败。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const LIB_DIR = path.resolve(SCRIPT_DIR, '..', 'lib');

let pass = 0;
const fails = [];

/**
 * 一条断言。失败时打印 `  [FAIL] …`（scripts/run-all-checks.mjs 的失败行口径认这一种）。
 * @param {string} name 断言说明（说清「什么条件下算对」）
 * @param {boolean} cond 判定结果
 * @param {string} [extra] 失败时的现场（实际值 / 为什么不对）
 */
const check = (name, cond, extra) => {
  if (cond) { pass += 1; console.log(`PASS  ${name}`); return true; }
  const detail = extra ? ` —— ${extra}` : '';
  fails.push(`${name}${detail}`);
  console.log(`  [FAIL] ${name}${detail}`);
  return false;
};

/**
 * 一个场景（若干条断言）。场景里抛错 ⇒ 记一条 FAIL，不让整条自检跟着崩。
 * ★ 为什么要有这层：被测代码被改坏时可能直接抛异常/返回 undefined，
 *   那种情况要变成**一条红色的 FAIL**，而不是整条自检崩掉（崩掉看不出是哪条断言挂的）。
 */
const scenario = (name, fn) => {
  try {
    fn();
  } catch (error) {
    const text = error && error.message ? String(error.message) : String(error);
    fails.push(`${name} —— 执行时抛错：${text}`);
    console.log(`  [FAIL] ${name} —— 执行时抛错：${text}`);
  }
};

const sameList = (a, b) => Array.isArray(a) && Array.isArray(b)
  && a.length === b.length && a.every((v, i) => v === b[i]);

const sameSet = (a, b) => a instanceof Set && b instanceof Set
  && a.size === b.size && [...a].every((v) => b.has(v));

// ─────────────────────────────────────────────────────────────────────────────
// 假宿主
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 造一个假的宿主（会话作用域上的 tools）。
 *
 * ★ 它复刻真宿主的三个关键性质：
 *   ① **全有或全无**：名单里只要有一个它不收的名字，整个调用抛错，且**什么都没收**；
 *   ② 收成功给一个 dispose（撤销这次限制）；
 *   ③ 每次调用都记下来（用来断言「只调 1 次」「探针次数是二分级的」）。
 *
 * @param {{rejectedNames?: string[], maxSize?: number, alwaysFail?: string}} [options]
 */
function makeFakeHost(options = {}) {
  const rejectedNames = new Set(options.rejectedNames ?? []);
  const maxSize = options.maxSize ?? Infinity;
  const alwaysFail = options.alwaysFail ?? null;
  /** 每次调用宿主记一行（deny 名单的副本） */
  const calls = [];
  /** 当前「还生效着」的限制（探针成功后会立刻撤销 ⇒ 这里不该有探针的残留） */
  const active = [];

  const tools = {
    restrict({ deny } = {}) {
      const list = Array.isArray(deny) ? [...deny] : [];
      calls.push(list);
      if (alwaysFail) throw new Error(alwaysFail);
      for (const name of list) {
        if (rejectedNames.has(name)) throw new Error(`宿主不收这个工具：${name}`);
      }
      if (list.length > maxSize) throw new Error(`宿主一次最多收 ${maxSize} 个`);
      const entry = { deny: list };
      active.push(entry);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        const at = active.indexOf(entry);
        if (at >= 0) active.splice(at, 1);
      };
    },
  };

  return {
    calls,
    tools,
    /** 现在真正被收着的名字（所有还没撤销的限制合起来） */
    restrictedNames: () => active.flatMap((entry) => entry.deny),
    /** 还没撤销的限制有几条（正常情况：成功收窄后恰好 1 条，失败后 0 条） */
    activeCount: () => active.length,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 加载被测代码（lib/ 的一份临时副本，末尾补 export）
// ─────────────────────────────────────────────────────────────────────────────

async function loadSubject() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tv-host-report-'));
  const dir = path.join(tmpRoot, 'lib');
  fs.cpSync(LIB_DIR, dir, { recursive: true });
  const addExports = (file, names) => {
    const target = path.join(dir, file);
    const source = fs.readFileSync(target, 'utf8');
    fs.writeFileSync(target, `${source}\nexport { ${names.join(', ')} };\n`, 'utf8');
  };
  addExports('index.js', ['restrictWithHostReport', 'findHostRejectedNames', 'probeHostRestrict']);
  addExports('policy.js', ['mergeLegacyResidentNames']);
  const index = await import(pathToFileURL(path.join(dir, 'index.js')).href);
  const policy = await import(pathToFileURL(path.join(dir, 'policy.js')).href);
  const packages = await import(pathToFileURL(path.join(dir, 'packages.js')).href);
  return { tmpRoot, index, policy, packages };
}

let subject;
try {
  subject = await loadSubject();
} catch (error) {
  // 装不上（函数被改名/删掉 ⇒ export 名单里的名字对不上）⇒ 这本身就是一条失败。
  console.log(`  [FAIL] 加载被测代码（lib/ 的临时副本）—— ${error && error.message ? error.message : error}`);
  console.log('');
  console.log('verify-host-restrict-report：0 条通过，1 条失败');
  process.exit(1);
}

const { restrictWithHostReport, findHostRejectedNames, probeHostRestrict } = subject.index;
const { mergeLegacyResidentNames, normalizeConfig } = subject.policy;
const { isResident, ALL_SELECTED } = subject.packages;

console.log('');
console.log('① 本文件在 run-all-checks 的枚举口径里（否则这条自检等于没接线）');
{
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const enumerated = fs.readdirSync(scriptDir)
    .filter((name) => /^verify-.*\.mjs$/.test(name) || name === 'verify-client-load.cjs')
    .sort();
  check(
    'scripts/verify-host-restrict-report.mjs 会被 run-all-checks.mjs 枚举到',
    enumerated.includes('verify-host-restrict-report.mjs'),
    `枚举名单里有 ${enumerated.length} 个文件，本文件不在其中`,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// ① 宿主收窄：三个函数
// ─────────────────────────────────────────────────────────────────────────────

console.log('');
console.log('② 宿主全收：applied=true、只调 1 次（无多余探针）、名单完整');
scenario('② 宿主全收', () => {
  const host = makeFakeHost();
  const result = restrictWithHostReport(host.tools, ['fakealpha', 'fakebravo', 'fakecharlie']);
  check('② 全收 ⇒ applied=true', result?.applied === true, `applied=${String(result?.applied)}`);
  check('② 全收 ⇒ rejected 为空', Array.isArray(result?.rejected) && result.rejected.length === 0,
    `rejected=${JSON.stringify(result?.rejected)}`);
  check('② 全收 ⇒ 只调宿主 1 次（没有多余探针）', host.calls.length === 1,
    `调了 ${host.calls.length} 次：${JSON.stringify(host.calls)}`);
  check('② 全收 ⇒ 最终被收的名单完整',
    sameList(host.restrictedNames(), ['fakealpha', 'fakebravo', 'fakecharlie']),
    `被收=${JSON.stringify(host.restrictedNames())}`);
  check('② 全收 ⇒ 没有探针残留（只剩 1 条没撤销的限制）', host.activeCount() === 1,
    `还生效的限制有 ${host.activeCount()} 条`);
  check('② 全收 ⇒ 原因字段是空串（没什么要报的）', result?.reason === '', `reason=${String(result?.reason)}`);
});

console.log('');
console.log('③ 一个收不掉（位置在头 / 中 / 尾各测一次）：剔掉它、其余照收');
for (const [label, deny, bad] of [
  ['头', ['fakebad', 'fakebravo', 'fakecharlie'], 'fakebad'],
  ['中', ['fakealpha', 'fakebad', 'fakecharlie'], 'fakebad'],
  ['尾', ['fakealpha', 'fakebravo', 'fakebad'], 'fakebad'],
]) {
  scenario(`③ 收不掉的名字在${label}部`, () => {
    const good = deny.filter((name) => name !== bad);
    const host = makeFakeHost({ rejectedNames: [bad] });
    const result = restrictWithHostReport(host.tools, deny);
    check(`③(${label}) applied=true（其余照收）`, result?.applied === true, `applied=${String(result?.applied)}`);
    check(`③(${label}) rejected 精确等于那个名字`,
      Array.isArray(result?.rejected) && result.rejected.length === 1 && result.rejected[0] === bad,
      `rejected=${JSON.stringify(result?.rejected)}`);
    check(`③(${label}) 原因里点名了被拒的那个名字`,
      typeof result?.reason === 'string' && result.reason.includes(bad),
      `reason=${String(result?.reason)}`);
    check(`③(${label}) 最终只剩好名字被收`,
      sameList(host.restrictedNames(), good),
      `被收=${JSON.stringify(host.restrictedNames())}，期望=${JSON.stringify(good)}`);
    check(`③(${label}) 被拒的那个名字一个都没被收`, !host.restrictedNames().includes(bad),
      `被收=${JSON.stringify(host.restrictedNames())}`);
    check(`③(${label}) 没有探针残留（只剩 1 条没撤销的限制）`, host.activeCount() === 1,
      `还生效的限制有 ${host.activeCount()} 条`);
  });
}

console.log('');
console.log('④ 全收不掉：整体不收（一个都不收）+ 宿主报错原文带出');
scenario('④ 全收不掉', () => {
  const deny = ['fakebadone', 'fakebadtwo', 'fakethree'];
  const host = makeFakeHost({ rejectedNames: deny });
  const result = restrictWithHostReport(host.tools, deny);
  check('④ applied=false', result?.applied === false, `applied=${String(result?.applied)}`);
  check('④ rejected 三个都在',
    Array.isArray(result?.rejected) && result.rejected.length === 3
    && deny.every((name) => result.rejected.includes(name)),
    `rejected=${JSON.stringify(result?.rejected)}`);
  check('④ 宿主报错原文带出',
    typeof result?.reason === 'string' && result.reason.includes(`宿主不收这个工具：${deny[0]}`),
    `reason=${String(result?.reason)}`);
  check('④ 一个都没收', host.restrictedNames().length === 0,
    `被收=${JSON.stringify(host.restrictedNames())}`);
  check('④ 没有残留的限制', host.activeCount() === 0, `还生效的限制有 ${host.activeCount()} 条`);
});

console.log('');
console.log('⑤ 宿主整体故障（抛的是无关错）：整体不收 + 报错原样带出');
scenario('⑤ 宿主整体故障', () => {
  const host = makeFakeHost({ alwaysFail: '宿主连接断了（transport closed）' });
  const result = restrictWithHostReport(host.tools, ['fakealpha', 'fakebravo']);
  check('⑤ applied=false', result?.applied === false, `applied=${String(result?.applied)}`);
  check('⑤ 宿主报错原样带出',
    typeof result?.reason === 'string' && result.reason.includes('宿主连接断了（transport closed）'),
    `reason=${String(result?.reason)}`);
  check('⑤ 什么都没收', host.restrictedNames().length === 0,
    `被收=${JSON.stringify(host.restrictedNames())}`);
  check('⑤ 没有残留的限制', host.activeCount() === 0, `还生效的限制有 ${host.activeCount()} 条`);
});

console.log('');
console.log('⑥ 空名单：applied=true');
scenario('⑥ 空名单', () => {
  const host = makeFakeHost();
  const result = restrictWithHostReport(host.tools, []);
  check('⑥ applied=true', result?.applied === true, `applied=${String(result?.applied)}`);
  check('⑥ rejected 为空', Array.isArray(result?.rejected) && result.rejected.length === 0,
    `rejected=${JSON.stringify(result?.rejected)}`);
  check('⑥ 只调宿主 1 次', host.calls.length === 1, `调了 ${host.calls.length} 次`);
  check('⑥ 一个都没被收', host.restrictedNames().length === 0,
    `被收=${JSON.stringify(host.restrictedNames())}`);
});

console.log('');
console.log('⑦ 剔完仍不行：整体不收（两段报错都带出）');
scenario('⑦ 剔完仍不行', () => {
  const deny = ['fakebadone', 'fakebadtwo', 'fakegoodone', 'fakegoodtwo'];
  // 假宿主：这两个名字不收，而且一次最多收 1 个 ⇒ 剔掉坏的之后重试仍然失败。
  const host = makeFakeHost({ rejectedNames: ['fakebadone', 'fakebadtwo'], maxSize: 1 });
  const result = restrictWithHostReport(host.tools, deny);
  check('⑦ applied=false（这一跳一个都不收）', result?.applied === false, `applied=${String(result?.applied)}`);
  check('⑦ rejected 是那两个被拒的名字',
    Array.isArray(result?.rejected) && result.rejected.length === 2
    && result.rejected.includes('fakebadone') && result.rejected.includes('fakebadtwo'),
    `rejected=${JSON.stringify(result?.rejected)}`);
  check('⑦ 初次失败的宿主报错原文带出',
    typeof result?.reason === 'string' && result.reason.includes('宿主不收这个工具：fakebadone'),
    `reason=${String(result?.reason)}`);
  check('⑦ 「剔除后仍失败」那段也带出',
    typeof result?.reason === 'string' && result.reason.includes('剔除后仍失败'),
    `reason=${String(result?.reason)}`);
  check('⑦ 一个都没收', host.restrictedNames().length === 0,
    `被收=${JSON.stringify(host.restrictedNames())}`);
  check('⑦ 没有残留的限制', host.activeCount() === 0, `还生效的限制有 ${host.activeCount()} 条`);
});

console.log('');
console.log('⑧ 探针：成功即撤销（不留副作用）、失败即 false');
scenario('⑧ 探针', () => {
  const ok = makeFakeHost();
  check('⑧ 宿主全收 ⇒ 探针返回 true', probeHostRestrict(ok.tools, ['fakealpha']) === true);
  check('⑧ 探针成功 ⇒ 立刻撤销，不留副作用',
    ok.activeCount() === 0 && ok.restrictedNames().length === 0,
    `还生效的限制有 ${ok.activeCount()} 条，被收=${JSON.stringify(ok.restrictedNames())}`);
  const bad = makeFakeHost({ rejectedNames: ['fakebad'] });
  check('⑧ 宿主不收 ⇒ 探针返回 false',
    probeHostRestrict(bad.tools, ['fakealpha', 'fakebad']) === false);
  check('⑧ 探针失败 ⇒ 什么都没被收', bad.restrictedNames().length === 0,
    `被收=${JSON.stringify(bad.restrictedNames())}`);
});

console.log('');
console.log('⑨ 二分找被拒的名字：找得准、探针无残留、次数是二分级的');
scenario('⑨ 二分找被拒的名字', () => {
  const one = makeFakeHost({ rejectedNames: ['fakebad'] });
  const found = findHostRejectedNames(one.tools, ['fakealpha', 'fakebad', 'fakecharlie']);
  check('⑨ 找出的就是那个名字', sameSet(found, new Set(['fakebad'])),
    `found=${JSON.stringify(found && [...found])}`);
  check('⑨ 二分探针没有留下副作用',
    one.activeCount() === 0 && one.restrictedNames().length === 0,
    `还生效的限制有 ${one.activeCount()} 条`);
  const two = makeFakeHost({ rejectedNames: ['fakebadone', 'fakethree'] });
  const foundTwo = findHostRejectedNames(two.tools, [
    'fakealpha', 'fakebadone', 'fakebravo', 'fakecharlie', 'fakethree', 'fakedelta',
  ]);
  check('⑨ 两个被拒的名字都被找出来',
    sameSet(foundTwo, new Set(['fakebadone', 'fakethree'])),
    `found=${JSON.stringify(foundTwo && [...foundTwo])}`);
  // 「二分」这件事有两层可观察的行为：
  //   ① 探针**必须切一半**（第一刀覆盖名单的一半）—— 逐个试就不是二分；
  //   ② 探针**总次数是对数级**的（线性遍历会涨到 ~n 次）。
  // ★ 名单取 17 个：层数 ceil(log2 17) = 5，正确实现最多 9 次探针；
  //   逐个试要 17 次 ⇒ 两条断言都咬得住。
  const many = Array.from({ length: 17 }, (_, i) => `fakename${i}`);
  const bad = many[8];                       // 坏的在中间
  const host = makeFakeHost({ rejectedNames: [bad] });
  restrictWithHostReport(host.tools, many);
  // 探针 = 中间那几次调用（第 1 次是整份名单的首次尝试，最后 1 次是剔掉后重试）
  const probes = host.calls.slice(1, -1);
  const maxProbeSize = Math.max(0, ...probes.map((list) => list.length));
  const callBound = 2 * Math.ceil(Math.log2(many.length)) + 4;
  check(`⑨ 探针真的切了一半（最大一份探针名单 ≥ ${Math.ceil(many.length / 2)} 个）`,
    maxProbeSize >= Math.ceil(many.length / 2),
    `最大一份探针名单只有 ${maxProbeSize} 个（逐个试的话就是 1）`);
  check(`⑨ 探针次数是对数级的（名单 ${many.length} 个时不超过 ${callBound} 次）`,
    host.calls.length <= callBound,
    `调了宿主 ${host.calls.length} 次（逐个试会到 ~${many.length + 2} 次）`);
  check('⑨ 名单这么长时其余照收（只有那一个被剔掉）',
    host.restrictedNames().length === many.length - 1,
    `被收=${host.restrictedNames().length} 个，期望 ${many.length - 1} 个`);
});

// ─────────────────────────────────────────────────────────────────────────────
// ③ 老字段读时迁移：mergeLegacyResidentNames 的三档
// ─────────────────────────────────────────────────────────────────────────────

/** 用来算「可见集」的一组假工具名（都不是真实工具名） */
const PROBE_TOOLS = ['fakealpha', 'fakebravo', 'fakecharlie', 'fakedelta', 'fakeecho'];

/**
 * 按给定的常驻名单，算出「哪些工具还看得见」（= 判定层 isResident 的口径）。
 * @param {string[]} residentTools
 * @param {string[]} residentPackages
 */
function visibleTools(residentTools, residentPackages) {
  return PROBE_TOOLS.filter((name) => isResident(name, { residentTools, residentPackages }));
}

console.log('');
console.log('⑩ 迁移档①：residentTools 非空 ⇒ 老名字追加在后面，原口径不动');
scenario('⑩ 迁移档①', () => {
  const merged = mergeLegacyResidentNames(['fakealpha'], ['fakebravo'], []);
  check('⑩ 档① 返回的是数组', Array.isArray(merged), `merged=${JSON.stringify(merged)}`);
  check('⑩ 档① 老名字追加在后面，原名单一个字不动',
    sameList(merged, ['fakealpha', 'fakebravo']), `merged=${JSON.stringify(merged)}`);
  check('⑩ 档① 不带「全选」哨兵',
    Array.isArray(merged) && !merged.includes(ALL_SELECTED),
    `merged=${JSON.stringify(merged)}`);
  const visible = visibleTools(merged, []);
  check('⑩ 档① 原来常驻的仍常驻（老名字也进名单了）',
    visible.includes('fakealpha') && visible.includes('fakebravo'),
    `可见=${JSON.stringify(visible)}`);
  check('⑩ 档① 没被点名的仍不常驻（没偷扩成「全部常驻」）',
    !visible.includes('fakeecho'), `可见=${JSON.stringify(visible)}`);
});

console.log('');
console.log('⑪ 迁移档②：residentTools 空、residentPackages 非空 ⇒ 老名单就是点名名单（不带哨兵）');
scenario('⑪ 迁移档②', () => {
  const merged = mergeLegacyResidentNames([], ['fakebravo'], ['fakepkg_']);
  check('⑪ 档② 返回的是数组', Array.isArray(merged), `merged=${JSON.stringify(merged)}`);
  check('⑪ 档② 老名单就是点名名单',
    sameList(merged, ['fakebravo']), `merged=${JSON.stringify(merged)}`);
  check('⑪ 档② 不带「全选」哨兵（带了会把「按名单」悄悄改成「全部常驻」）',
    Array.isArray(merged) && !merged.includes(ALL_SELECTED),
    `merged=${JSON.stringify(merged)}`);
  const visible = visibleTools(merged, ['fakepkg_']);
  check('⑪ 档② 老名字常驻', visible.includes('fakebravo'), `可见=${JSON.stringify(visible)}`);
  check('⑪ 档② 无关的工具不常驻（没被悄悄改成「全部常驻」）',
    !visible.includes('fakeecho'), `可见=${JSON.stringify(visible)}`);
});

console.log('');
console.log('⑫ 迁移档③：两个都空 ⇒ 必须带「全选」哨兵（保住「全部常驻」口径）');
scenario('⑫ 迁移档③', () => {
  const merged = mergeLegacyResidentNames([], ['fakebravo'], []);
  check('⑫ 档③ 返回的是数组', Array.isArray(merged), `merged=${JSON.stringify(merged)}`);
  check('⑫ 档③ 带「全选」哨兵（老名字直接塞进空名单 ⇒ 用户会从「全部常驻」变成「只留这几个」）',
    Array.isArray(merged) && merged[0] === ALL_SELECTED,
    `merged=${JSON.stringify(merged)}（期望第一项是 ${ALL_SELECTED}）`);
  check('⑫ 档③ 老名字也在名单里',
    Array.isArray(merged) && merged.includes('fakebravo'), `merged=${JSON.stringify(merged)}`);
  const visible = visibleTools(merged, []);
  const baseline = visibleTools([], []);   // 对照组：「没存过勾选」= 默认全部常驻
  check('⑫ 档③ 可见集与「没存过勾选」的默认口径逐名一致',
    sameList(visible, baseline), `迁移后=${JSON.stringify(visible)}，默认口径=${JSON.stringify(baseline)}`);
  check('⑫ 档③ 对照组非空（默认口径确实是「全部常驻」，否则上面那条会空转）',
    baseline.length === PROBE_TOOLS.length,
    `默认口径可见=${JSON.stringify(baseline)}`);
});

console.log('');
console.log('⑬ 迁移的边界：老名单为空 / 老名字已经在名单里');
scenario('⑬ 迁移边界', () => {
  check('⑬ 老名单为空 ⇒ 原样返回 residentTools',
    sameList(mergeLegacyResidentNames(['fakealpha'], [], []), ['fakealpha']),
    `merged=${JSON.stringify(mergeLegacyResidentNames(['fakealpha'], [], []))}`);
  check('⑬ 两个都空且老名单为空 ⇒ 空数组',
    sameList(mergeLegacyResidentNames([], [], []), []),
    `merged=${JSON.stringify(mergeLegacyResidentNames([], [], []))}`);
  check('⑬ 老名字已经在名单里 ⇒ 不重复追加',
    sameList(mergeLegacyResidentNames(['fakealpha'], ['fakealpha'], []), ['fakealpha']),
    `merged=${JSON.stringify(mergeLegacyResidentNames(['fakealpha'], ['fakealpha'], []))}`);
  check('⑬ 部分重叠 ⇒ 只补新的那个',
    sameList(
      mergeLegacyResidentNames(['fakealpha', 'fakebravo'], ['fakebravo', 'fakecharlie'], []),
      ['fakealpha', 'fakebravo', 'fakecharlie'],
    ),
    `merged=${JSON.stringify(mergeLegacyResidentNames(['fakealpha', 'fakebravo'], ['fakebravo', 'fakecharlie'], []))}`);
});

console.log('');
console.log('⑭ 端到端：老字段真的被并进 residentTools（走公开入口 normalizeConfig）');
scenario('⑭ 端到端迁移', () => {
  const log = { warn: () => {} };
  const cfg = normalizeConfig({ resident: ['fakebravo'] }, log);
  check('⑭ 老字段被并进 residentTools',
    Array.isArray(cfg?.residentTools) && cfg.residentTools.includes('fakebravo'),
    `residentTools=${JSON.stringify(cfg?.residentTools)}`);
  check('⑭ 老字段没有变成第二份名单（判定层只留 residentTools 一份）',
    cfg && !Object.prototype.hasOwnProperty.call(cfg, 'resident'),
    `cfg 的键=${JSON.stringify(Object.keys(cfg ?? {}))}`);
  check('⑭ 端到端也带「全选」哨兵（两个名单都空 ⇒ 保住「全部常驻」）',
    Array.isArray(cfg?.residentTools) && cfg.residentTools[0] === ALL_SELECTED,
    `residentTools=${JSON.stringify(cfg?.residentTools)}`);
  const cfgTwo = normalizeConfig({ residentTools: ['fakealpha'], resident: ['fakebravo'] }, log);
  check('⑭ 已有 residentTools 时，老名字追加在后面（端到端）',
    sameList(cfgTwo?.residentTools, ['fakealpha', 'fakebravo']),
    `residentTools=${JSON.stringify(cfgTwo?.residentTools)}`);
  const cfgThree = normalizeConfig({ residentPackages: ['fakepkg_'], resident: ['fakebravo'] }, log);
  check('⑭ residentPackages 非空时，老名单就是点名名单（端到端，不带哨兵）',
    sameList(cfgThree?.residentTools, ['fakebravo']),
    `residentTools=${JSON.stringify(cfgThree?.residentTools)}`);
});

console.log('');
console.log('⑮ 调用方那层：宿主拒绝收窄 ⇒ 这一跳整体不收（不早退 + 计数清零 + 报错报出来）');
scenario('⑮ 宿主拒绝收窄（调用方）', () => {
  // ★ 这一段走**真路径**：apply() → agent/created → applyRestrict()。
  //   前面几节只验了 restrictWithHostReport（那三个函数）——
  //   **调用方**（applyRestrict 里 `!restricted.applied` 那个分支）一直没人验：
  //   把那里的两行改坏（不早退 / 不把计数清零），仓库里**一条自检都不会红**。
  //   ⇒ 这里补上：宿主一拒绝，就必须「这一跳一个都不收」+「把报错报出来」。
  //
  // ★ 全部用**合成名字**（fake*）—— 断言里不许出现任何真实工具名。
  // ★ 数据目录指向系统临时目录 ⇒ 绝不碰真机的 runtime.json。
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tv-caller-'));
  const hostNames = ['fakealpha', 'fakebravo', 'fakecgamma'];

  const handlers = new Map();
  const fakeCtx = {
    on(event, handler) { handlers.set(event, handler); return () => {}; },
    effect(fn) { const r = fn(); return typeof r === 'function' ? r : () => {}; },
    tools: {
      register() { return () => {}; },
      schemas() { return hostNames.map((n) => ({ name: n })); },
    },
    logger: { warn() {}, info() {}, log() {} },
    get(name) {
      if (name === 'systemPrompt') return { tools: () => () => {} };
      return undefined;
    },
  };

  /** 一个假会话：它的 tools.restrict 由参数决定（成功 or 抛错）。 */
  const makeAgent = (id, restrictImpl) => ({
    id,
    session: { header: { origin: 'subagent' } },
    ctx: {
      tools: {
        view() { return { restrictableNames: [...hostNames] }; },
        restrict({ deny }) { return restrictImpl(deny); },
        schemas() { return []; },
        register() { return () => {}; },
      },
    },
  });

  const readDiagnose = () => {
    try {
      const raw = fs.readFileSync(path.join(dataDir, 'runtime.json'), 'utf8');
      return JSON.parse(raw).diagnose || null;
    } catch { return null; }
  };

  subject.index.apply(fakeCtx, {
    narrow: true,
    packageResident: false,
    residentTools: [],
    mainAgentReadOnly: false,
    dataDir,
  });

  const onCreated = handlers.get('agent/created');
  check('⑮ 插件注册了 agent/created 钩子（收窄路径的入口）', typeof onCreated === 'function');
  if (typeof onCreated !== 'function') return;

  // ① 对照组：第一个会话宿主**肯收** ⇒ 收窄成功，计数是 N（>0）。
  onCreated({ agent: makeAgent('fake-ok', () => () => {}) });
  const okDiag = readDiagnose();
  const okDenyCount = okDiag?.denyCount;
  check('⑮ 对照组：宿主肯收时收窄成功，计数 > 0（证明后面那条「必须是 0」不是空转）',
    typeof okDenyCount === 'number' && okDenyCount > 0,
    '计数 > 0',
    `denyCount=${JSON.stringify(okDenyCount)}｜成功计数=${JSON.stringify(okDiag?.restrictApplied)}`);

  // ② 主角：第二个会话宿主**拒绝**（tools.restrict 直接抛错）⇒ 这一跳整体不收。
  const hostErrorText = '宿主不收这一跳';
  onCreated({ agent: makeAgent('fake-refused', () => { throw new Error(hostErrorText); }) });
  const badDiag = readDiagnose();

  check('⑮ 宿主拒绝收窄 ⇒ 这一跳**一个都不收**（计数被清零，不是上一跳的旧值）',
    badDiag?.denyCount === 0,
    'denyCount = 0',
    `denyCount=${JSON.stringify(badDiag?.denyCount)}（上一跳是 ${JSON.stringify(okDenyCount)}）`);
  check('⑮ 宿主拒绝收窄 ⇒ 这一跳**不算**收窄成功（成功计数没往上加）',
    badDiag?.restrictApplied === okDiag?.restrictApplied,
    `成功计数仍是 ${JSON.stringify(okDiag?.restrictApplied)}`,
    `成功计数=${JSON.stringify(badDiag?.restrictApplied)}（上一跳 ${JSON.stringify(okDiag?.restrictApplied)}）`);
  check('⑮ 宿主拒绝收窄 ⇒ 宿主的报错**原样报出来**（不许静默吞掉）',
    typeof badDiag?.restrictFailed === 'string' && badDiag.restrictFailed.includes(hostErrorText),
    `报错里有「${hostErrorText}」`,
    `restrictFailed=${JSON.stringify(badDiag?.restrictFailed)}`);
  check('⑮ 宿主拒绝收窄 ⇒ 跳过原因写清楚（标明是宿主拒绝，不是别的）',
    typeof badDiag?.restrictSkipReason === 'string' && badDiag.restrictSkipReason.includes('宿主拒绝收窄'),
    '跳过原因里写明「宿主拒绝收窄」',
    `restrictSkipReason=${JSON.stringify(badDiag?.restrictSkipReason)}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// 结论
// ─────────────────────────────────────────────────────────────────────────────

try {
  fs.rmSync(subject.tmpRoot, { recursive: true, force: true });
} catch { /* 临时目录清不掉不影响结论 */ }

console.log('');
if (fails.length === 0) {
  console.log(`verify-host-restrict-report：全部通过（${pass} 条）`);
  process.exit(0);
}
console.log(`verify-host-restrict-report：${pass} 条通过，${fails.length} 条失败`);
for (const f of fails) console.log('  ✗ ' + f);
process.exit(1);
