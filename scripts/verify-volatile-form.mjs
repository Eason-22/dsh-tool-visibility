#!/usr/bin/env node
/**
 * verify-volatile-form —— 用**宿主真实的** volatileForm / isVolatilePath / plainConfig
 * 验证本插件声明的 Config（task-58）。
 *
 * 这条验证证明什么：
 *   宿主 @deepseek-ai/dsh-settings 的 lib/types/schema.js 里：
 *     volatileForm(schema)   → 只保留 volatile 的叶子；一个都没有 ⇒ 返回 undefined
 *                              （describe() 建不出表单 ⇒ configForms.get() 拿不到表单）
 *     isVolatilePath(schema,p)→ 宿主 write() 的闸：非 volatile 字段直接抛
 *                              `Config field "X" is not volatile`
 *     plainConfig(value)     → 把 volatile 盒子（{ get() }）拆回真值
 *   本插件必须：
 *     ① volatileForm(Config) 保留下来的字段里**有** residentPackages / residentTools
 *        （设置页保存要写的就是这两个）；
 *     ② Config['~standard'].validate() 对含这两个键的配置**零 issue**；
 *     ③ plainConfig() 能把 .volatile() 字段下发的盒子**拆回原值**
 *        —— 这一条是闭环验证：拆不了就说明 volatile 加错了。
 *
 * ★ 优先用**磁盘上真实那份**宿主实现（逐字 import，不复刻）；
 *   拿不到时才退回逐字复刻版 —— 复刻版在输出里会**明说**自己是复刻。
 *
 * 退出码：0 = 全部通过；1 = 有断言失败。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Config, plainConfig, schemasteryCandidates } from '../lib/index.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(SCRIPT_DIR, '..');
const WORKSPACE_ROOT = path.resolve(PLUGIN_ROOT, '..', '..');

let pass = 0;
const fails = [];
const check = (name, cond, extra) => {
  if (cond) { pass += 1; console.log(`PASS  ${name}`); return; }
  fails.push(`${name}${extra ? `  —— ${extra}` : ''}`);
  console.log(`FAIL  ${name}${extra ? `  —— ${extra}` : ''}`);
};

/**
 * 找磁盘上**真实的**宿主 @deepseek-ai/dsh-settings 的 lib/types/schema.js。
 *
 * 候选（按优先级）：
 *   ① 工作区里 dsh-agent-teams 的 pnpm store（这台机器上真实存在的那份）
 *   ② profile 的 node_modules
 *   ③ DSH_HOME 下的 profile
 *
 * @returns {string[]} 找到的绝对路径
 */
function findHostSchemaFiles() {
  const out = [];
  const push = (p) => { if (p && fs.existsSync(p)) out.push(p); };

  // ① 工作区 pnpm store
  const pnpmDir = path.join(WORKSPACE_ROOT, 'plugins', 'dsh-agent-teams', 'node_modules', '.pnpm');
  try {
    for (const name of fs.readdirSync(pnpmDir)) {
      if (!name.startsWith('@deepseek-ai+dsh-settings@')) continue;
      push(path.join(pnpmDir, name, 'node_modules', '@deepseek-ai', 'dsh-settings',
        'lib', 'types', 'schema.js'));
    }
  } catch {
    // 目录不存在 → 换下一条路。
  }

  // ② / ③ profile
  const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
  const profiles = [process.env.DSH_PROFILE_DIR?.trim()].filter(Boolean);
  const profileName = process.env.DSH_PROFILE?.trim() || 'desktop';
  profiles.push(path.join(home, 'profiles', profileName));
  for (const dir of profiles) {
    push(path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-settings', 'lib', 'types', 'schema.js'));
  }
  return out;
}

/**
 * 宿主 volatileForm / isVolatilePath 的**逐字复刻**（拿不到真包时用）。
 *
 * 来源：@deepseek-ai/dsh-settings@0.2.1-rc.3 的 lib/types/schema.js
 *       （第 43~54 行 volatileForm、第 78~84 行 isVolatilePath）。
 * 唯一的差别：宿主 plainSchema() 里那步 redactSecrets（给默认值脱敏）
 * 与「哪些键进表单」无关，这里省掉。
 */
function makeVerbatimHostApi(z) {
  const plainSchema = (schema) => {
    const result = new z(schema.toJSON());
    const walk = (node) => {
      delete node.meta.volatile;
      if (node.meta.role === 'secret') {
        delete node.meta.default;
        delete node.meta.required;
      }
      for (const child of Object.values(node.dict ?? {})) walk(child);
      if (node.inner) walk(node.inner);
      for (const child of node.list ?? []) walk(child);
    };
    walk(result);
    return result;
  };
  const volatileForm = (schema) => {
    if (schema.meta.volatile) return plainSchema(schema);
    if (schema.type === 'object') {
      const dict = Object.fromEntries(Object.entries(schema.dict ?? {}).flatMap(([key, child]) => {
        const field = volatileForm(child);
        return field === undefined ? [] : [[key, field]];
      }));
      return Object.keys(dict).length === 0 ? undefined : z.object(dict);
    }
    return undefined;
  };
  const isVolatilePath = (schema, pathArg) => {
    if (schema.meta.volatile) return true;
    const [key, ...rest] = pathArg;
    const child = key === undefined ? undefined : schema.dict?.[key];
    return child !== undefined && isVolatilePath(child, rest);
  };
  return { volatileForm, isVolatilePath, source: '逐字复刻（拿不到真实 @deepseek-ai/dsh-settings）' };
}

// ── 0. 拿到宿主那套 volatileForm / isVolatilePath ───────────────────────────
let hostApi = null;
for (const file of findHostSchemaFiles()) {
  try {
    const mod = await import(pathToFileURL(file).href);
    if (typeof mod.volatileForm !== 'function' || typeof mod.isVolatilePath !== 'function') continue;
    hostApi = { volatileForm: mod.volatileForm, isVolatilePath: mod.isVolatilePath, source: file };
    break;
  } catch (error) {
    console.log(`（跳过 ${file} —— ${String(error?.message ?? error).split('\n')[0]}）`);
  }
}
if (!hostApi) {
  let z = null;
  for (const candidate of schemasteryCandidates()) {
    try {
      const loaded = await import(candidate);
      const api = loaded?.default ?? loaded;
      if (api && typeof api.object === 'function') { z = api; break; }
    } catch {
      // 换下一个候选。
    }
  }
  if (z) hostApi = makeVerbatimHostApi(z);
}
if (!hostApi) {
  console.error('verify-volatile-form：既拿不到真实宿主实现，也拿不到 schemastery，无法验证。');
  process.exit(1);
}
console.log(`── 宿主的 volatileForm/isVolatilePath 来源：${hostApi.source}`);
console.log('');

const { volatileForm, isVolatilePath } = hostApi;
const declaredKeys = Object.keys(Config?.dict ?? {});

// ── ① 宿主 volatileForm(Config) 保留下来的字段名 ──────────────────────────
const form = volatileForm(Config);
const formKeys = form && form.dict ? Object.keys(form.dict) : null;

console.log('── ① 宿主 volatileForm(Config) 保留下来的字段名 ──');
console.log(formKeys ? formKeys.join(', ') : '（undefined —— 宿主建不出表单！）');
console.log(`（共 ${formKeys ? formKeys.length : 0} 个；Config 一共声明了 ${declaredKeys.length} 个）`);
console.log('');

check('宿主 volatileForm(Config) 能产出表单（不是 undefined）', formKeys !== null);
check('volatileForm 保留的字段里包含 residentPackages',
  formKeys?.includes('residentPackages') ?? false, JSON.stringify(formKeys));
check('volatileForm 保留的字段里包含 residentTools',
  formKeys?.includes('residentTools') ?? false, JSON.stringify(formKeys));

// ── ② Config['~standard'].validate() 仍能过 ───────────────────────────────
const sample = { residentPackages: ['dsh-codekg'], residentTools: ['edit'] };
const validated = Config['~standard'].validate(sample);
console.log('── ② Config["~standard"].validate({residentPackages, residentTools}) ──');
console.log(`issues：${JSON.stringify(validated?.issues ?? null)}`);
console.log('');
check('~standard.validate 不报 issue', !validated?.issues,
  JSON.stringify(validated?.issues ?? []));
check('~standard.validate 返回了 value', validated?.value !== undefined);

// ── ③ plainConfig() 能把 volatile 盒子拆回原值（闭环验证） ─────────────────
const value = validated?.value ?? validated;
console.log('── ③ plainConfig() 拆盒子（.volatile() 字段下发的是 { get() } 盒子） ──');
console.log(`拆之前 residentPackages 的类型：${typeof value?.residentPackages}`
  + `（有 get 方法：${typeof value?.residentPackages?.get === 'function'}）`);
const plain = plainConfig(value);
console.log(`拆之后 residentPackages：${JSON.stringify(plain?.residentPackages)}`);
console.log(`拆之后 residentTools：${JSON.stringify(plain?.residentTools)}`);
console.log('');

check('校验后的 residentPackages 是盒子（证明 .volatile() 真的生效了）',
  typeof value?.residentPackages?.get === 'function',
  `实际类型：${typeof value?.residentPackages}`);
check('plainConfig() 把 residentPackages 拆回原值',
  Array.isArray(plain?.residentPackages) && plain.residentPackages.length === 1
    && plain.residentPackages[0] === 'dsh-codekg',
  JSON.stringify(plain?.residentPackages));
check('plainConfig() 把 residentTools 拆回原值',
  Array.isArray(plain?.residentTools) && plain.residentTools.length === 1
    && plain.residentTools[0] === 'edit',
  JSON.stringify(plain?.residentTools));

// ── ④ 宿主 write() 的闸：isVolatilePath 对两个代表字段的判定 ───────────────
const pathOk = (key) => isVolatilePath(Config, [key]);
console.log('── ④ isVolatilePath（宿主 write() 的闸）──');
console.log(`residentPackages → ${pathOk('residentPackages')}`);
console.log(`residentTools   → ${pathOk('residentTools')}`);
console.log(`dataDir         → ${pathOk('dataDir')}（刻意不带 volatile ⇒ 宿主表单写它会被拒）`);
console.log('');

check('isVolatilePath(residentPackages) 为 true（宿主表单能写它）', pathOk('residentPackages') === true);
check('isVolatilePath(residentTools) 为 true（宿主表单能写它）', pathOk('residentTools') === true);
check('isVolatilePath(dataDir) 为 false（dataDir 不进表单，刻意藏起来）',
  pathOk('dataDir') === false);

console.log('');
if (fails.length) {
  console.error(`verify-volatile-form：${fails.length} 条断言失败`);
  for (const f of fails) console.error('  ✗ ' + f);
  process.exit(1);
}
console.log(`verify-volatile-form：${pass} 条断言全部通过。`);
process.exit(0);
