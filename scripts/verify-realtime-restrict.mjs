#!/usr/bin/env node
/**
 * verify-realtime-restrict —— 收窄判据必须跟得上「运行中启停插件」（2026-12-03）。
 *
 * 这条验证证明什么：
 *   DSH 在运行中启停插件时会实时重注册工具（下个回合就生效）。插件如果还按
 *   「同一个会话只收窄一次」去重，当前会话就会一直停在旧工具表上：
 *     关掉的插件 → 它的工具还留在可见清单里；
 *     新启用的插件 → 它的工具没有归属，被当成非常驻收起来。
 *
 *   所以判据必须是「工具表变了没有」，而不是「这个会话做过了没有」。
 *
 * 断言分三层：
 *   ① 行为层：signatureOfNames 对「同一集合不同顺序」给同一个签名（不然每步都重建）、
 *      对「数量相同但换了工具」给不同签名（不然关一个开一个就漏了）。
 *   ② 结构层：applyRestrict 里的去重判据必须是签名比较，且记录容器是 WeakMap。
 *      —— 这一层防的是「以后有人把它改回去」，那种改动行为层测不出来。
 *   ③ 配置指纹层（2026-12-08，task-33）：配置指纹必须覆盖**所有**进判定的配置
 *      （收起名单 + 新工具默认开关 + 手工包归属）。
 *      —— 真机报障：只算收起名单时，用户改了「新出现的工具默认常驻/收起」开关，
 *         指纹没变 ⇒ 已收窄过的会话走「表和配置都没变」短路 ⇒ 各会话不同步。
 *
 * 退出码：0 = 全部通过；1 = 有断言失败。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { signatureOfNames, signatureOfResidentConfig, collectRestrictableNames } from '../lib/index.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const INDEX_FILE = path.resolve(SCRIPT_DIR, '..', 'lib', 'index.js');

let pass = 0;
const fails = [];
const check = (name, cond, extra) => {
  if (cond) { pass += 1; console.log(`PASS  ${name}`); return; }
  fails.push(name + (extra ? ` —— ${extra}` : ''));
  console.log(`FAIL  ${name}${extra ? ' —— ' + extra : ''}`);
};

// ── ① 行为层 ────────────────────────────────────────────────────────────
const a = ['ops_bash', 'read', 'write'];
const b = ['write', 'ops_bash', 'read'];   // 同一集合，换了顺序
check(
  '同一工具集合、顺序不同 ⇒ 签名相同（否则每步都重建 restrict）',
  signatureOfNames(a) === signatureOfNames(b),
  `a=${signatureOfNames(a).slice(0, 40)} b=${signatureOfNames(b).slice(0, 40)}`,
);

const c = ['read', 'write', 'glob'];        // 数量与 a 相同（3），但换了一个工具
check(
  '数量相同但换了工具 ⇒ 签名不同（关一个开一个必须算变）',
  signatureOfNames(a) !== signatureOfNames(c),
  'ops_bash 换成 glob 后签名却相同 ⇒ 收窄不会重建',
);

check(
  '空数组 ⇒ 空签名（且等于「拿不到」的签名）',
  signatureOfNames([]) === '',
);
check(
  '非数组 ⇒ 空签名（不抛错）',
  signatureOfNames(null) === '' && signatureOfNames(undefined) === '' && signatureOfNames('x') === '',
);

// 数量也被编进签名：纯靠拼接的话 ['a'] 与 ['a'] 一样，但 [] 与 [''] 都可能是空串
check(
  '单个工具 vs 空 ⇒ 签名不同',
  signatureOfNames(['ops_bash']) !== signatureOfNames([]),
);

// ── ② 结构层（防改回去）────────────────────────────────────────────────
const src = fs.readFileSync(INDEX_FILE, 'utf8');

check(
  'restrictedAgents 是 WeakMap（存「上次的签名」需要键值对，WeakSet 存不了）',
  /restrictedAgents:\s*new WeakMap\(\)/.test(src),
  '仍是 WeakSet ⇒ 只能记「见过」，记不住工具表长什么样',
);

check(
  '去重判据是「签名相同才跳过」，不是「见过这个 agent 就跳过」',
  /prevRestrict\s*&&\s*prevRestrict\.sig\s*===\s*tableSig/.test(src),
  '找不到 prevRestrict.sig === tableSig 这句',
);

check(
  '旧判据已彻底移除（不许两套判据并存）',
  !/restrictedAgents\.has\(agent\)/.test(src),
  '源码里还有 restrictedAgents.has(agent)',
);

check(
  '表变了会先撤销上一次的 restrict（否则新旧限制叠加，新启用的工具永远出不来）',
  /prevRestrict\s*&&\s*typeof\s*prevRestrict\.dispose\s*===\s*'function'/.test(src),
  '找不到撤销旧 restrict 的分支',
);

check(
  '工具表从 tools.view(agent).restrictableNames 取（宿主实时视图）',
  /tools\.view\(agent\)/.test(src) && /restrictableNames/.test(src),
);

// collectRestrictableNames 拿不到东西时必须是空数组（fail-open 的前提）
check(
  'collectRestrictableNames 对坏输入返回空数组、不抛错',
  (() => {
    try {
      const r1 = collectRestrictableNames(null);
      const r2 = collectRestrictableNames({});
      const r3 = collectRestrictableNames({ ctx: { tools: { view: () => null } } });
      return Array.isArray(r1) && r1.length === 0
        && Array.isArray(r2) && r2.length === 0
        && Array.isArray(r3) && r3.length === 0;
    } catch {
      return false;
    }
  })(),
);

// ── ③ 配置指纹必须覆盖**所有**进判定的配置（task-33）────────────────────
//   真机报障：用户改了「新出现的工具默认常驻/收起」开关后，已收窄过的会话不重算
//   （指纹只算收起名单 ⇒ 名单没变 ⇒ 走「表和配置都没变」短路）⇒ 各会话不同步。
const cfgBase = {
  hiddenTools: ['ops_bash', 'read'],
  defaultNewToolResident: true,
  packageOverrides: { ops_bash: 'dsh-ops' },
};

check(
  '③-a 配置不变 ⇒ 指纹**逐字相同**（不许每次算都不一样，否则每轮白重算）',
  (() => {
    // ★ 光比「同一毫秒内连算两次」是抓不住时间/随机量泄漏的（两次会拿到同一个值）。
    //   这里把 **时钟与随机源换掉** 再算一遍：指纹必须是**纯函数**，不许受它们影响。
    const realNow = Date.now;
    const realRandom = Math.random;
    try {
      Date.now = () => 1700000000000;
      Math.random = () => 0.111;
      const a1 = signatureOfResidentConfig(cfgBase);
      Date.now = () => 1900000000000;
      Math.random = () => 0.999;
      const a2 = signatureOfResidentConfig({ ...cfgBase });
      Date.now = realNow;
      Math.random = realRandom;
      const a3 = signatureOfResidentConfig(cfgBase);
      return a1 === a2 && a2 === a3;
    } finally {
      Date.now = realNow;
      Math.random = realRandom;
    }
  })(),
  `换了时钟/随机源就得到不同的串 ⇒ 指纹里混进了时间或随机量（每轮都会白重算）`,
);

check(
  '③-b 只改 defaultNewToolResident（收起名单一个字没动）⇒ 指纹必须不同',
  signatureOfResidentConfig(cfgBase) !== signatureOfResidentConfig({ ...cfgBase, defaultNewToolResident: false }),
  '改了「新工具默认」开关，指纹却没变 ⇒ 已收窄的会话会走短路、按旧开关（真机 bug 就是这个）',
);

check(
  '③-c 反过来：只改 hiddenTools（开关没动）⇒ 指纹也必须不同',
  signatureOfResidentConfig(cfgBase) !== signatureOfResidentConfig({ ...cfgBase, hiddenTools: ['ops_bash', 'read', 'glob'] }),
  '改了收起名单，指纹却没变',
);

check(
  '③-d 只改 packageOverrides（手工包归属）⇒ 指纹也必须不同（它会改变工具归属）',
  signatureOfResidentConfig(cfgBase) !== signatureOfResidentConfig({ ...cfgBase, packageOverrides: { ops_bash: 'dsh-other' } }),
  '改了手工归属，指纹却没变',
);

check(
  '③-e 收起名单**只换顺序** ⇒ 指纹相同（排序后算，不许顺序敏感）',
  signatureOfResidentConfig({ ...cfgBase, hiddenTools: ['read', 'ops_bash'] }) === signatureOfResidentConfig(cfgBase),
  '换了个顺序指纹就变 ⇒ 每轮白重算',
);

check(
  '③-f 缺省值归一：没配过 defaultNewToolResident 与显式 true 算出同一串',
  signatureOfResidentConfig({ hiddenTools: ['a'] })
    === signatureOfResidentConfig({ hiddenTools: ['a'], defaultNewToolResident: true }),
  '「没配过」与「配成开启」指纹不同 ⇒ 老配置升级后会白重算一轮',
);

check(
  '③-g 缺省值归一：packageOverrides 为 {} / undefined / null 算出同一串',
  signatureOfResidentConfig({ hiddenTools: ['a'], packageOverrides: {} })
    === signatureOfResidentConfig({ hiddenTools: ['a'], packageOverrides: undefined })
    && signatureOfResidentConfig({ hiddenTools: ['a'], packageOverrides: undefined })
    === signatureOfResidentConfig({ hiddenTools: ['a'], packageOverrides: null }),
  '三种「空归属」指纹不一致 ⇒ 读取路径不同就会白重算',
);

check(
  '③-h 老写法（裸数组）与新写法（对象）等价 —— 调用点换了写法不会造成指纹跳变',
  signatureOfResidentConfig(['read', 'ops_bash']) === signatureOfResidentConfig({ hiddenTools: ['ops_bash', 'read'] }),
  `裸数组=${signatureOfResidentConfig(['read', 'ops_bash'])} 对象=${signatureOfResidentConfig({ hiddenTools: ['ops_bash', 'read'] })}`,
);

check(
  '③-i 指纹里确实编进了「开关」与「归属」两项（结构层：防止以后又只算名单）',
  (() => {
    const sig = signatureOfResidentConfig(cfgBase);
    const flipped = signatureOfResidentConfig({ ...cfgBase, defaultNewToolResident: false });
    const override = signatureOfResidentConfig({ ...cfgBase, packageOverrides: { ops_bash: 'p2' } });
    return sig !== flipped && sig !== override;
  })(),
);

check(
  '③-j applyRestrict 传的是**完整配置对象**（三项都传），不是只传名单',
  /signatureOfResidentConfig\(\{\s*hiddenTools:\s*cfg\.hidden,[\s\S]{0,200}?defaultNewToolResident:\s*cfg\.defaultNewToolResident,[\s\S]{0,200}?packageOverrides:\s*cfg\.packageOverrides,?\s*\}\)/.test(src),
  '找不到「传 hiddenTools + defaultNewToolResident + packageOverrides」的调用点',
);

check(
  '③-k 活配置读取会返回开关与归属（currentResidentConfig 不再只读 hiddenTools）',
  /function currentResidentConfig[\s\S]{0,2500}?defaultNewToolResident[\s\S]{0,600}?packageOverrides/.test(src),
  'currentResidentConfig 里找不到 defaultNewToolResident / packageOverrides',
);

check(
  '③-l 刷新配置时连开关与归属一起换进 runtime.config（否则判定层仍读开机旧值）',
  /hiddenTools:\s*cfg\.hidden,[\s\S]{0,400}?defaultNewToolResident\s*=\s*cfg\.defaultNewToolResident/.test(src),
  'refreshRuntimeConfig 里没有把 defaultNewToolResident 换进去',
);

check(
  '③-m 短路判据仍然要求**工具表与配置指纹都相同**（这次只扩指纹，没削弱判据）',
  /prevRestrict\.sig\s*===\s*tableSig\s*&&\s*prevRestrict\.cfgSig\s*===\s*cfgSig/.test(src),
  '短路判据被改了',
);

check(
  '③-n 整条链闭合：开关被传进判定层（pkgCfg.defaultNewToolResident → resolveResidentSelection）',
  /defaultNewToolResident:\s*runtime\.config\?\.defaultNewToolResident/.test(src)
    && /resolveResidentSelection\(pkgCfg/.test(src),
  '找不到「pkgCfg 带上 defaultNewToolResident 再交给 resolveResidentSelection」这条链',
);

// ── 结论 ───────────────────────────────────────────────────────────────
console.log('');
if (fails.length === 0) {
  console.log(`verify-realtime-restrict：全部通过（${pass} 条）`);
  process.exit(0);
}
console.log(`verify-realtime-restrict：${pass} 条通过，${fails.length} 条失败`);
for (const f of fails) console.log('  ✗ ' + f);
process.exit(1);
