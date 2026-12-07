#!/usr/bin/env node
/**
 * scripts/verify-package-names.mjs —— 「每个插件包都有中文名」的自检（task-55）。
 *
 * 这条验证证明什么：
 *   1. 页面上会出现的每一个包，**都有中文名**（0 个显示英文包名原文）；
 *   2. 中文名有两档来源：
 *        ① lib/packages.js 的 PACKAGE_INFO（人工拍的，最准）；
 *        ② 降级：从这个包自己 package.json 的 description 里**算**一个中文名
 *           （表里没有的新插件靠这一档顶着，页面别显示英文包名）；
 *   3. 两档都拿不到的 ⇒ **报出来并 exit 非 0**，提示该把中文名补进 PACKAGE_INFO。
 *
 * ★ 为什么要有第 3 条（这才是这条自检的意义）：
 *   人工维护的表**必然会漏** —— 以后装一个新插件，它必然不在表里。
 *   没有这条自检，就得等用户打开页面、看到一排英文包名，才知道少了名字。
 *   有这条自检 ⇒ 装完插件跑一次，就知道该补哪个名字。
 *
 * ★ 检查哪些包（口径写死在这里，别造第二份真相）：
 *   ① tool-ownership.json 里 verdict === 'owner' 的包（扫描器在宿主树里扫到了它）；
 *   ② usage-raw.json 里**有工具指向**的包（packageOf 算出来的归属）；
 *   两者取并集 —— 就是设置页上会出现包行的那些包。
 *
 * 用法：
 *   node scripts/verify-package-names.mjs
 *       检查本机真实情况。全部有名字 ⇒ exit 0；有名字缺的 ⇒ 打印并 exit 1。
 *
 *   node scripts/verify-package-names.mjs --fake <包名或目录>
 *       额外注入一个**假包**再检查。
 *       给目录 ⇒ 读它的 package.json 的 name / description；
 *       给包名 ⇒ 没有描述（模拟「装了个包，description 里也没中文」）。
 *
 *   node scripts/verify-package-names.mjs --fake-with-desc <包名> <描述>
 *       注入一个带描述的假包（描述里是中文 ⇒ 降级必须能自动取到名字）。
 *
 *   node scripts/verify-package-names.mjs --selftest
 *       自证「降级和自检真的能发现问题」：
 *         用例 A：表里没有、description 也没中文的假包 ⇒ 必须被报出来；
 *         用例 B：同一个假包，给它中文 description ⇒ 必须能自动算出名字。
 *       两个用例都符合预期才 exit 0。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主、不改 profile。
 *
 * 退出码：0 = 全部有名字（或自检两个用例都符合预期）；1 = 有包两边都拿不到名字。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  packageOf,
  resolvePackageName,
  setPackageDescriptions,
  canonicalPackage,
  PACKAGE_INFO,
} from '../lib/packages.js';
import { locateProfileDir, resolveInstalledPackages } from '../lib/tool-ownership.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const USAGE_PATH = path.join(HERE, 'usage-raw.json');
const OWNERSHIP_PATH = path.join(
  process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh'),
  'storages', 'dsh-tool-visibility', 'tool-ownership.json',
);

/* ---------- 命令行参数 ---------- */

/** 假包：{ name, description, from }（description 为空串 = 没有描述）。 */
const fakePackages = [];
let selftest = false;

for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg === '--selftest') {
    selftest = true;
    continue;
  }
  if (arg === '--fake' || arg === '--fake-with-desc') {
    const value = process.argv[i + 1];
    if (!value) {
      console.error(`[verify-package-names] ${arg} 后面要给值`);
      process.exit(2);
    }
    i += 1;
    if (arg === '--fake-with-desc') {
      const description = process.argv[i + 1];
      if (description === undefined) {
        console.error('[verify-package-names] --fake-with-desc 后面要「包名」和「描述」两个值');
        process.exit(2);
      }
      i += 1;
      fakePackages.push({ name: value.trim(), description, from: '命令行' });
      continue;
    }
    // --fake：给目录就读它的 package.json，否则当成「只有包名、没有描述」
    if (fs.existsSync(value) && fs.statSync(value).isDirectory()) {
      const file = path.join(value, 'package.json');
      let json = null;
      try {
        json = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        console.error(`[verify-package-names] 读不了 ${file}：${error.message}`);
        process.exit(2);
      }
      fakePackages.push({
        name: String(json?.name || path.basename(value)),
        description: typeof json?.description === 'string' ? json.description : '',
        from: value,
      });
      continue;
    }
    fakePackages.push({ name: value.trim(), description: '', from: '命令行' });
    continue;
  }
  console.error(`[verify-package-names] 不认识的参数：${arg}`);
  console.error('用法：node scripts/verify-package-names.mjs [--fake <包名或目录>] [--fake-with-desc <包名> <描述>] [--selftest]');
  process.exit(2);
}

/* ---------- 读数据（全是只读） ---------- */

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 页面上会出现的包（判据见文件头）。
 * @returns {{packages: Map<string,string>, notes: string[]}} 包名 → 来源标记
 */
function collectPagePackages() {
  /** @type {Map<string,string>} */
  const packages = new Map();
  const notes = [];

  // ① 运行时扫描：verdict === 'owner' ⇒ 这个包在宿主树里（页面会有它一行）
  const ownership = readJson(OWNERSHIP_PATH);
  if (!ownership) {
    notes.push(`读不到 ${OWNERSHIP_PATH}（宿主还没算过运行时归属）`);
  } else {
    const verdicts = ownership.verdicts || {};
    for (const [name, verdict] of Object.entries(verdicts)) {
      if (verdict === 'owner') packages.set(name, '宿主树');
    }
  }

  // ② 有工具指向的包（packageOf 算出来的归属）
  const usage = readJson(USAGE_PATH);
  if (!usage) {
    notes.push(`读不到 ${USAGE_PATH}`);
  } else {
    const merged = usage.merged || usage;
    for (const tool of Object.keys(merged || {})) {
      const pkg = packageOf(tool, undefined, ownership || undefined);
      if (pkg && !packages.has(pkg)) packages.set(pkg, '有工具指向');
    }
  }

  return { packages, notes };
}

/**
 * 读每个包的 description（包名 → package.json 的 description）。
 * @param {Set<string>} names 要读哪些包
 * @returns {Record<string,string>}
 */
function collectDescriptions(names) {
  /** @type {Record<string,string>} */
  const descriptions = {};
  const located = locateProfileDir();
  if (!located || !located.nodeModules) return descriptions;
  const installed = resolveInstalledPackages({ nodeModules: located.nodeModules });
  if (installed.degraded) return descriptions;
  for (const pkg of installed.packages) {
    if (!names.has(pkg.name)) continue;
    const json = readJson(path.join(pkg.dir, 'package.json'));
    const description = json && typeof json.description === 'string' ? json.description.trim() : '';
    if (description) descriptions[pkg.name] = description;
  }
  return descriptions;
}

/**
 * 跑一遍检查。
 * @param {{name:string, description:string, from:string}[]} fakes 注入的假包
 * @returns {{rows: {name:string, source:string, zh:string|null, inTable:boolean}[], missing: string[], notes: string[]}}
 */
function runCheck(fakes) {
  const { packages, notes } = collectPagePackages();

  // 假包并进来（它们不在宿主树里、也没有工具指向，是显式注入的）
  for (const fake of fakes) packages.set(fake.name, `假包（${fake.from}）`);

  // 装入真实包的描述（降级要用），再把假包的描述加进去
  const descriptions = collectDescriptions(new Set(packages.keys()));
  for (const fake of fakes) {
    if (fake.description) descriptions[fake.name] = fake.description;
  }
  setPackageDescriptions(descriptions);

  const rows = [...packages.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, source]) => {
      const canonical = canonicalPackage(name);
      const inTable = Object.prototype.hasOwnProperty.call(PACKAGE_INFO, canonical || name);
      return { name, source, zh: resolvePackageName(name), inTable };
    });

  return { rows, missing: rows.filter((r) => !r.zh).map((r) => r.name), notes };
}

/* ---------- 自检（--selftest）：证明降级和自检真的能发现问题 ---------- */

if (selftest) {
  const failures = [];
  let total = 0;

  function check(label, ok, expected, actual) {
    total += 1;
    if (ok) {
      console.log(`  [过] ${label}`);
      return;
    }
    const text = `${label} —— 期望 ${expected}，实际 ${actual}`;
    failures.push(text);
    console.log(`  [不过] ${text}`);
  }

  console.log('① 用例 A：表里没有、description 也没中文的假包 ⇒ 必须被报出来');
  const a = runCheck([{ name: 'dsh-fake-nameless', description: '', from: '自检用例 A' }]);
  const aRow = a.rows.find((r) => r.name === 'dsh-fake-nameless');
  check('假包在检查清单里', !!aRow, '在', aRow ? '在' : '不在');
  check('假包被判成「没有中文名」', aRow?.zh === null, 'null', JSON.stringify(aRow?.zh));
  check('假包被列进「缺名字」清单', a.missing.includes('dsh-fake-nameless'), '含 dsh-fake-nameless',
    JSON.stringify(a.missing));

  console.log('');
  console.log('② 用例 B：同一个假包，给它中文 description ⇒ 必须能自动算出名字');
  const b = runCheck([{ name: 'dsh-fake-named', description: '这是一个假包：它的描述是中文的', from: '自检用例 B' }]);
  const bRow = b.rows.find((r) => r.name === 'dsh-fake-named');
  check('假包自动取到了中文名', bRow?.zh === '这是一个假包', '这是一个假包', JSON.stringify(bRow?.zh));
  check('假包不在「缺名字」清单里', !b.missing.includes('dsh-fake-named'), '不含 dsh-fake-named',
    JSON.stringify(b.missing));

  console.log('');
  if (failures.length === 0) {
    console.log(`结论：通过（${total} 条断言全部通过 —— 降级和自检都真的能发现问题）。`);
    process.exit(0);
  }
  console.log(`结论：不通过（${failures.length}/${total} 条断言没过）：`);
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}

/* ---------- 正常检查 ---------- */

const { rows, missing, notes } = runCheck(fakePackages);
for (const note of notes) console.log(`  [提醒] ${note}`);

console.log('');
console.log(`检查 ${rows.length} 个包（页面上会出现的那些）：`);
for (const row of rows) {
  if (row.zh) {
    const from = row.inTable ? '表' : '降级（description 算出）';
    console.log(`  ✓ ${row.name} → ${row.zh}　［${from}｜${row.source}］`);
  } else {
    console.log(`  ✗ ${row.name} → **没有中文名**　［${row.source}］`);
  }
}

console.log('');
if (missing.length === 0) {
  console.log(`结论：通过（${rows.length} 个包全部有中文名，0 个显示英文包名原文）。`);
  process.exit(0);
}

console.log(`结论：不通过（${missing.length}/${rows.length} 个包两边都没有名字）：`);
for (const name of missing) {
  console.log(`  - ${name}`);
  console.log('    请把这个包的中文名补进 lib/packages.js 的 PACKAGE_INFO'
    + '（形如 \'包名\': { zh: \'中文名\' }），'
    + '或者让它的 package.json 的 description 开头是中文（降级会自动取名）。');
}
process.exit(1);
