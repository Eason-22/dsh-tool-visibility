/**
 * verify-config-schema —— 守住「插件必须向宿主声明 Config」这个坑（task-56）。
 *
 * 用户报的现象：在设置页勾完点「保存」，页面提示「本部署没有接受这些值，已保留供你修改」。
 * 根因：`lib/index.js` 从来没有 `export const Config` ⇒ 宿主给本条目**建不出配置表单**
 * （宿主 dsh-settings 的 describe() 里 `volatileForm(schema)` 返回 undefined，
 * 这个条目根本不出现在表单列表里）⇒ `form.set()` 返回 false ⇒ 用户勾的一个字都没存进去。
 *
 * 判据（每条都必须过）：
 *   1. `Config` 存在，且实现了 standard-schema 的 `~standard.validate`
 *      （宿主 Cordis 4 的 resolveConfig 靠它读配置；没有它 = 抛 TypeError = 整个插件挂不上）；
 *   2. ★**`Config.properties` 的键集合 ⊇ `normalizeConfig` 认的全部键**
 *      （schema 里没有的键会被宿主校验时悄悄丢掉 ⇒ 那个键永远存不进去；
 *        这条写成断言：以后谁加了新键忘了声明，自检当场报出来）；
 *   3. ★**volatile 的字段清单与 task-58 的表逐项对上**：
 *      8 个「用户在设置页里会改、要能当场生效」的字段带 `.volatile()`；
 *      6 个「只给高级用户手改配置文件 / 改了会静默换一份数据」的**不带**
 *      （不带 ⇒ 宿主 volatileForm() 会把它们滤掉 ⇒ 不进表单、改了要重启才生效）。
 *   4. 每个叶子都有中文 description（用户会在配置页上看到它）；
 *   5. 值能原样搬出来：`residentPackages: ['dsh-codekg']` / `residentTools: ['edit']`
 *      经宿主那条校验链路（`~standard.validate` → plainConfig）后仍是原值，
 *      经 `normalizeConfig` 后也仍是原值。
 *
 * 宿主那边「哪些键会进表单」的判据抄自
 *   app.asar 里 @deepseek-ai/dsh-settings/lib/types/schema.js 的 volatileForm()。
 */
import { Config, plainConfig, schemasteryCandidates } from '../lib/index.js';
import { DEFAULTS, normalizeConfig } from '../lib/policy.js';

let pass = 0;
const fails = [];
const check = (name, cond, extra) => {
  if (cond) { pass += 1; return; }
  fails.push(name + (extra ? `  [${extra}]` : ''));
};

/**
 * 宿主 volatileForm() 的等价实现：算出「哪些键会进设置页的表单」。
 *
 * ★ 抄的是宿主自己的代码（app.asar 里 @deepseek-ai/dsh-settings/lib/types/schema.js）：
 *   `if (schema.meta.volatile) return plainSchema(schema);`
 *   `if (schema.type === 'object') { …只保留 volatileForm(child) 非空的子键… }`
 *   宿主的 plainSchema 还会去掉 meta、给默认值脱敏 —— 那只影响表单控件长相，
 *   不影响「哪些键进表单」这个判据，所以这里省掉。
 *
 * @param {any} schema
 * @returns {string[]|null} 进表单的键；null = 这个子树一个 volatile 叶子都没有
 */
function volatileFormKeys(schema) {
  // ★ schemastery 的 schema 实例是**函数**（typeof === 'function'），不是普通对象 ——
  //   真机实测 typeof Config === 'function'。所以这里不能只认 'object'。
  if (!schema || (typeof schema !== 'object' && typeof schema !== 'function')) return null;
  if (schema.meta?.volatile) return ['*'];
  if (schema.type === 'object') {
    const out = [];
    for (const [key, child] of Object.entries(schema.dict ?? {})) {
      if (volatileFormKeys(child) !== null) out.push(key);
    }
    return out.length ? out : null;
  }
  return null;
}

// ── ① Config 存在，且实现了 standard-schema ──────────────────────────────
check('lib/index.js 导出了 Config', Config !== undefined && Config !== null);
check(
  'Config 实现了 standard-schema 的 ~standard.validate（宿主 resolveConfig 靠它读配置）',
  typeof Config?.['~standard']?.validate === 'function',
);
check('Config 是对象 schema（type=object）', Config?.type === 'object', `实际 type=${Config?.type}`);
check('Config 有 dict（宿主读它渲染表单）', !!Config?.dict && typeof Config.dict === 'object');
check('Config 有 properties（自检与调试按它读）', !!Config?.properties && typeof Config.properties === 'object');
check('Config.properties 与 Config.dict 是同一张表', Config?.properties === Config?.dict);

// ── ② ★ Config 字段 ⊇ normalizeConfig 认的键 ─────────────────────────────
const declaredKeys = Object.keys(Config?.properties ?? Config?.dict ?? {});
const policyKeys = Object.keys(normalizeConfig({}));
const missing = policyKeys.filter((key) => !declaredKeys.includes(key));

console.log('── Config.properties 的键（' + declaredKeys.length + ' 个）──');
console.log(declaredKeys.join(', '));
console.log('── normalizeConfig 认的键（' + policyKeys.length + ' 个）──');
console.log(policyKeys.join(', '));
console.log('── 差集（Config.properties 缺少 normalizeConfig 的键）──');
console.log(missing.length ? missing.join(', ') : '（空 —— 前者包含后者）');

check('Config.properties 覆盖 normalizeConfig 的全部键', missing.length === 0, `缺少：${missing.join(', ')}`);
check('声明的字段数 ≥ normalizeConfig 的键数', declaredKeys.length >= policyKeys.length,
  `声明 ${declaredKeys.length} / 判定 ${policyKeys.length}`);

// ── ③ volatile 的字段清单必须与 task-58 的表逐项对上 ─────────────────────
//   表：8 个「用户在设置页里会改、要能当场生效」的字段带 .volatile()；
//   6 个「只给高级用户手改配置文件 / 改了会静默换一份数据」的**不带**。
export const VOLATILE_FIELDS = Object.freeze([
  'residentPackages', 'residentTools', 'enabled', 'narrow', 'autoPolicy',
  'minCalls', 'minSessionRatio', 'mainAgentReadOnly',
]);
export const PLAIN_FIELDS = Object.freeze([
  'dataDir', 'resident', 'dynamic', 'packageOverrides',
  'mainAgentHidden', 'packageResident',
]);

const leaves = Object.entries(Config?.dict ?? {});
const actualVolatile = leaves.filter(([, leaf]) => leaf?.meta?.volatile === true).map(([key]) => key);
const notVolatile = leaves.filter(([, leaf]) => leaf?.meta?.volatile !== true).map(([key]) => key);

check('表里的 8 个字段都带 .volatile()',
  VOLATILE_FIELDS.every((key) => actualVolatile.includes(key)),
  `实际带 volatile：${actualVolatile.join(', ')}`);
check('表里的 6 个字段都不带 .volatile()（它们不进宿主表单）',
  PLAIN_FIELDS.every((key) => notVolatile.includes(key)),
  `实际不带 volatile：${notVolatile.join(', ')}`);
check('带 volatile 的字段集合恰好等于表里的 8 个（不多不少）',
  actualVolatile.length === VOLATILE_FIELDS.length
  && actualVolatile.every((key) => VOLATILE_FIELDS.includes(key)),
  `实际：${actualVolatile.join(', ')}`);

// ── ③b 字段的**类型 / 默认值**不许因为加/减 volatile 而改动（task-58 硬约束） ──
//   volatile 只决定「进不进表单、能不能被宿主表单写」，不决定值的形状。
//   这张表把「不许改」写成断言：以后谁动了一个字段的类型/默认值，自检当场报出来。
const EXPECTED_TYPES = {
  enabled: 'boolean', narrow: 'boolean', autoPolicy: 'boolean',
  minCalls: 'number', minSessionRatio: 'number', dataDir: 'string',
  resident: 'array', dynamic: 'array', packageResident: 'boolean',
  residentPackages: 'array', residentTools: 'array', packageOverrides: 'dict',
  mainAgentReadOnly: 'boolean', mainAgentHidden: 'array',
};
const typeMismatch = Object.entries(EXPECTED_TYPES)
  .filter(([key, type]) => Config?.dict?.[key]?.type !== type)
  .map(([key, type]) => `${key} 期望 ${type}，实际 ${Config?.dict?.[key]?.type}`);
check('每个字段的类型与声明时一致（加/减 volatile 不许改类型）',
  typeMismatch.length === 0, typeMismatch.join(' | '));

// 默认值：能跟 lib/policy.js 的 DEFAULTS 对齐的就跟它对齐（那是唯一真相），
// 剩下的那个（mainAgentHidden）在 lib/index.js 里自己定义，钉死字面值。
const EXPECTED_DEFAULTS = {
  ...Object.fromEntries(Object.entries(DEFAULTS).filter(([key]) => key in EXPECTED_TYPES && key !== 'mainAgentHidden')),
  mainAgentHidden: ['edit', 'write'],
};
const defaultMismatch = Object.entries(EXPECTED_DEFAULTS)
  .filter(([key, expected]) => {
    const actual = Config?.dict?.[key]?.meta?.default;
    return JSON.stringify(actual) !== JSON.stringify(expected);
  })
  .map(([key, expected]) => `${key} 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(Config?.dict?.[key]?.meta?.default)}`);
check('每个字段的默认值与声明时一致（加/减 volatile 不许改默认值）',
  defaultMismatch.length === 0, defaultMismatch.join(' | '));

// ── ④ 每个叶子都有中文 description ────────────────────────────────────────
const noDesc = leaves.filter(([, leaf]) => {
  const text = leaf?.meta?.description;
  return typeof text !== 'string' || text.trim() === '';
}).map(([key]) => key);
check('每个字段都有非空 description', noDesc.length === 0, `缺 description：${noDesc.join(', ')}`);

const noChinese = leaves.filter(([, leaf]) => {
  const text = String(leaf?.meta?.description ?? '');
  return !/[一-鿿]/.test(text);
}).map(([key]) => key);
check('每个 description 都是中文', noChinese.length === 0, `不是中文：${noChinese.join(', ')}`);

// ── ⑤ 宿主那条建表单的路径，逐字复刻一遍 ──────────────────────────────────
// 宿主（app.asar 里 @deepseek-ai/dsh-settings/lib/index.js 的 describe() +
//       lib/types/schema.js 的 plainSchema()/volatileForm()）：
//   const schema = this.schema(entry);          // ← 插件的 Config
//   const form   = volatileForm(schema);        // ← 只保留 volatile 叶子
//   volatileForm 内部对每个 volatile 叶子调 plainSchema(child)，
//   而 plainSchema 第一步是 `new z(schema.toJSON())`（用宿主自己的 schemastery 重新水合）。
// 这里照抄这三步（脱敏那步与「哪些键进表单」无关，省掉）。
let hostZ = null;
for (const candidate of schemasteryCandidates()) {
  try {
    const loaded = await import(candidate);
    const api = loaded?.default ?? loaded;
    if (api && typeof api.object === 'function') { hostZ = api; break; }
  } catch {
    // 换下一个候选。
  }
}
check('照插件自己的候选路径能拿到宿主的 schemastery', hostZ !== null);

let formKeys = null;
if (hostZ) {
  // ① 宿主的 plainSchema 第一步：new z(schema.toJSON()) —— 抛了宿主就会崩。
  let rehyrated = null;
  try {
    rehyrated = new hostZ(Config.toJSON());
    check('宿主能把 Config.toJSON() 重新水合（plainSchema 第一步）', rehyrated !== null);
  } catch (error) {
    check('宿主能把 Config.toJSON() 重新水合（plainSchema 第一步）', false, String(error?.message ?? error));
  }
  // ② 宿主的 volatileForm()：只保留 volatile 叶子。
  if (rehyrated) formKeys = volatileFormKeys(rehyrated);
  // ③ 宿主对**每个** volatile 叶子都会单独 plainSchema() 一次 —— 逐个试。
  const leafFail = [];
  for (const [key, leaf] of leaves) {
    try {
      new hostZ(leaf.toJSON());
    } catch (error) {
      leafFail.push(`${key}: ${String(error?.message ?? error)}`);
    }
  }
  check('每个叶子都能被宿主单独 plainSchema() 重新水合', leafFail.length === 0, leafFail.join(' | '));
}
check('宿主 volatileForm() 判据：表单存在（有 volatile 叶子）', formKeys !== null);
const notInForm = declaredKeys.filter((key) => !formKeys?.includes(key));
// 表里那 6 个不带 volatile 的字段**本来就不该进表单** —— 它们是刻意藏起来的。
const expectedOut = PLAIN_FIELDS.filter((key) => declaredKeys.includes(key));
const unexpectedOut = notInForm.filter((key) => !expectedOut.includes(key));
check('进表单的字段 = 表里的 8 个 volatile 字段（不多不少）',
  formKeys !== null
  && formKeys.length === VOLATILE_FIELDS.length
  && VOLATILE_FIELDS.every((key) => formKeys.includes(key)),
  `volatileForm 保留：${JSON.stringify(formKeys)}`);
check('不带 volatile 的 6 个字段确实被 volatileForm 滤掉（刻意藏起来）',
  expectedOut.every((key) => notInForm.includes(key)) && unexpectedOut.length === 0,
  `被滤掉：${notInForm.join(', ')}｜不该被滤掉却没了：${unexpectedOut.join(', ')}`);

// ── ⑥ 值能原样搬出来（两条链路各走一遍） ─────────────────────────────────
const sample = { residentPackages: ['dsh-codekg'], residentTools: ['edit'] };

const validated = Config['~standard'].validate(sample);
check('宿主那条校验链路（~standard.validate）不报 issue', !validated?.issues,
  JSON.stringify(validated?.issues ?? []));
const plain = plainConfig(validated?.value ?? validated);
check('校验后的 residentPackages 原样（拆掉 volatile 盒子后）',
  Array.isArray(plain?.residentPackages) && plain.residentPackages.length === 1
    && plain.residentPackages[0] === 'dsh-codekg',
  JSON.stringify(plain?.residentPackages));
check('校验后的 residentTools 原样（拆掉 volatile 盒子后）',
  Array.isArray(plain?.residentTools) && plain.residentTools.length === 1
    && plain.residentTools[0] === 'edit',
  JSON.stringify(plain?.residentTools));

const normalized = normalizeConfig(sample);
check('normalizeConfig 原样搬出 residentPackages',
  Array.isArray(normalized.residentPackages) && normalized.residentPackages[0] === 'dsh-codekg',
  JSON.stringify(normalized.residentPackages));
check('normalizeConfig 原样搬出 residentTools',
  Array.isArray(normalized.residentTools) && normalized.residentTools[0] === 'edit',
  JSON.stringify(normalized.residentTools));

if (fails.length) {
  console.error('verify-config-schema（宿主配置声明闸）：失败');
  for (const f of fails) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`verify-config-schema（宿主配置声明闸）：${pass} 条断言全部通过。`);
process.exit(0);
