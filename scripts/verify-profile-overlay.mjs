#!/usr/bin/env node
// 校验 profile 覆盖层 cordis.patch.yml 是否「能被宿主安全加载」。
//
// 为什么要有这个脚本：宿主在 profile 加载阶段解析这个文件，解析失败 = 整个 DSH 起不来；
// 而起不来时任何自检都跑不了，所以只能在写端堵住。
//
// 判据（任一不满足 → exit 1，**不许重启 DSH**）：
//   1. YAML 严格解析（uniqueKeys）零错误 —— 抓「同一个条目里出现两个同名键」
//   2. --expect-entries N：顶层条目数必须等于 N —— 抓「整段条目被吞掉 / 被合并」
//   3. --require a,b：这些 id 必须存在
//   4. --require-enabled a,b：这些 id 不许带 disabled: true
//   5. --expect-resident-tools a,b / --expect-resident-packages a,b：
//      钉住 dsh-tool-visibility 的常驻名单（集合相等，顺序无关；传空串表示必须为空）。
//      起因为 2026-12-05：名单曾被误写成 67 条工具，用户勾选的 1 条被顶掉；
//      恢复后必须有自检钉着，否则下次还会悄悄漂走。
//
// 用法：
//   node scripts/verify-profile-overlay.mjs \
//     --profile C:/Users/Administrator/.dsh/profiles/desktop \
//     --expect-entries 36 --require agent-default-model,dsh-tool-visibility \
//     --require-enabled dsh-tool-visibility
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const profileDir = opt('--profile') || 'C:/Users/Administrator/.dsh/profiles/desktop';
const fileOverride = opt('--file');
const expectEntries = opt('--expect-entries');
const requireIds = (opt('--require') || '').split(',').filter(Boolean);
const requireEnabled = (opt('--require-enabled') || '').split(',').filter(Boolean);
const expectResidentTools = opt('--expect-resident-tools');
const expectResidentPackages = opt('--expect-resident-packages');

const problems = [];
let arr = null;

function report() {
  if (problems.length) {
    console.log('OVERLAY_INVALID');
    for (const p of problems) console.log(' - ' + p);
    console.log('→ 不要重启 DSH，先把这个文件修好。');
    process.exit(1);
  }
  const ids = arr.map((x) => x && x.id).filter(Boolean);
  console.log('OVERLAY_OK entries=' + arr.length + ' idsWithId=' + ids.length);
  process.exit(0);
}

// yaml 包：优先 profile 的 node_modules，其次当前工作目录
let YAML = null;
for (const base of [profileDir, process.cwd()]) {
  try {
    YAML = createRequire(path.join(base, 'noop.js'))('yaml');
    if (YAML) break;
  } catch (e) {
    /* 试下一个 */
  }
}
if (!YAML) {
  console.error('FAIL: 找不到 yaml 包（profile 与 cwd 的 node_modules 里都没有）');
  process.exit(2);
}

const file = fileOverride || path.join(profileDir, 'cordis.patch.yml');
let text;
try {
  text = fs.readFileSync(file, 'utf8');
} catch (e) {
  console.error('FAIL: 读不到 ' + file + '（' + e.code + '）');
  process.exit(2);
}

// 判据 1：严格解析
const docs = YAML.parseAllDocuments(text, { uniqueKeys: true });
docs.forEach((d, i) => {
  for (const e of d.errors) problems.push(`YAML 解析错误（doc${i}）：${e.message.split('\n')[0]}`);
});
if (problems.length) report();

try {
  arr = docs[0].toJS();
} catch (e) {
  problems.push('toJS 失败：' + e.message);
  report();
}
if (!Array.isArray(arr)) {
  problems.push('顶层不是数组，宿主会解析失败');
  report();
}

// 判据 2：条目数
if (expectEntries !== undefined) {
  const n = Number(expectEntries);
  if (!Number.isFinite(n)) {
    problems.push('--expect-entries 不是数字：' + expectEntries);
  } else if (arr.length !== n) {
    problems.push(`顶层条目数 ${arr.length} ≠ 期望 ${n}（有条目被吞掉或被合并）`);
  }
}

// 判据 3：必需 id 存在
const ids = arr.map((x) => x && x.id).filter(Boolean);
for (const id of requireIds) {
  if (!ids.includes(id)) problems.push(`缺少条目 id=${id}`);
}

// 判据 4：必须是启用态
for (const id of requireEnabled) {
  const e = arr.find((x) => x && x.id === id);
  if (!e) {
    problems.push(`--require-enabled：找不到 id=${id}`);
    continue;
  }
  if (e.disabled === true) problems.push(`id=${id} 仍带 disabled: true（处于停用态）`);
}

// 判据 5：钉住 dsh-tool-visibility 的常驻名单（集合相等，顺序无关）
function sameSet(actual, expected) {
  const a = [...new Set((Array.isArray(actual) ? actual : []).map(String))].sort();
  const b = [...new Set(expected.map(String))].sort();
  const extra = a.filter((x) => !b.includes(x));
  const missing = b.filter((x) => !a.includes(x));
  return { ok: extra.length === 0 && missing.length === 0, extra, missing, actual: a, expected: b };
}

const dtEntry = arr.find((x) => x && x.id === 'dsh-tool-visibility');
const dtCfg = dtEntry && dtEntry.config ? dtEntry.config : null;

if (expectResidentTools !== undefined) {
  if (!dtCfg) {
    problems.push('--expect-resident-tools：找不到 dsh-tool-visibility 条目或它没有 config');
  } else {
    const want = expectResidentTools === '' ? [] : expectResidentTools.split(',').filter(Boolean);
    const r = sameSet(dtCfg.residentTools, want);
    if (!r.ok) {
      problems.push(
        `常驻工具名单与期望不符：多了 [${r.extra.join(', ')}]，少了 [${r.missing.join(', ')}]` +
          `（当前 ${r.actual.length} 条，期望 ${r.expected.length} 条）`,
      );
    }
  }
}

if (expectResidentPackages !== undefined) {
  if (!dtCfg) {
    problems.push('--expect-resident-packages：找不到 dsh-tool-visibility 条目或它没有 config');
  } else {
    const want = expectResidentPackages === '' ? [] : expectResidentPackages.split(',').filter(Boolean);
    const r = sameSet(dtCfg.residentPackages, want);
    if (!r.ok) {
      problems.push(
        `常驻插件名单与期望不符：多了 [${r.extra.join(', ')}]，少了 [${r.missing.join(', ')}]` +
          `（当前 ${r.actual.length} 条，期望 ${r.expected.length} 条）`,
      );
    }
  }
}

report();
