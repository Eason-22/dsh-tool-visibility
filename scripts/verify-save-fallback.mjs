#!/usr/bin/env node
/**
 * 自检：本地退路（<dataDir>/config.json）**能存也能读**。
 *
 * 这条验证证明什么：
 *   设置页保存失败时，我们要有一条**不依赖宿主表单**的通道：把勾选写进
 *   <dataDir>/config.json，宿主下次装载插件时（normalizeConfig）把它读回来。
 *   「写进去了但读不出来」等于没做 —— 所以这里**写完必须真的读回来**才算数。
 *
 * 失败意味着什么：
 *   写不进 / 读不出 ⇒ 本地退路是假的（设置页还是白勾）；
 *   原子写没生效 ⇒ 半截 JSON 会让下一次装载把配置当损坏处理。
 *
 * 全部写临时目录，**不碰真实 DSH_HOME**（跑完自删）。
 *
 * 退出码：0 = 通过；1 = 断言失败。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  LOCAL_CONFIG_FILE,
  localConfigPath,
  normalizeConfig,
  readLocalConfig,
  writeLocalConfig,
} from '../lib/policy.js';
import { saveResidentConfig } from '../lib/settings-page.js';

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` —— ${detail}`}`);
  if (!ok) failures += 1;
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-local-config-'));
try {
  // ── ① 写：writeLocalConfig 落一份 {residentPackages:['dsh-codekg']} ──────────
  const written = writeLocalConfig(tmpDir, { residentPackages: ['dsh-codekg'] });
  check('writeLocalConfig 返回 ok', written.ok === true, JSON.stringify(written));

  const file = path.join(tmpDir, LOCAL_CONFIG_FILE);
  check('文件真的落在 <dataDir>/config.json', fs.existsSync(file), file);

  // ── ② 读文件确认内容真的在里面 ────────────────────────────────────────────
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('config.json 里真的有 residentPackages=["dsh-codekg"]',
    Array.isArray(onDisk.residentPackages)
    && onDisk.residentPackages.length === 1
    && onDisk.residentPackages[0] === 'dsh-codekg',
    JSON.stringify(onDisk));

  check('localConfigPath 指向同一个文件', localConfigPath(tmpDir) === file, localConfigPath(tmpDir));

  // ── ③ 走合并逻辑：normalizeConfig 读回来 ─────────────────────────────────
  const normalized = normalizeConfig({ dataDir: tmpDir });
  check('normalizeConfig 读回的 residentPackages 就是 ["dsh-codekg"]',
    Array.isArray(normalized.residentPackages)
    && normalized.residentPackages.length === 1
    && normalized.residentPackages[0] === 'dsh-codekg',
    JSON.stringify(normalized.residentPackages));

  // ── ④ 原子写：不能留下 .tmp 中间文件 ─────────────────────────────────────
  const leftovers = fs.readdirSync(tmpDir).filter((name) => name.includes('.tmp-'));
  check('原子写没留下 .tmp 中间文件', leftovers.length === 0, leftovers.join(', '));

  // ── ⑤ 两个来源不打架：宿主有非空值时以宿主为准 ───────────────────────────
  const withHost = normalizeConfig({ dataDir: tmpDir, residentPackages: ['dsh-ops'] });
  check('宿主配置已有非空值时以宿主为准（本地文件不覆盖它）',
    Array.isArray(withHost.residentPackages)
    && withHost.residentPackages.length === 1
    && withHost.residentPackages[0] === 'dsh-ops',
    JSON.stringify(withHost.residentPackages));

  // ── ⑥ 端到端：设置页那条路 → 退路写入 → 宿主读回 ─────────────────────────
  const e2eDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-local-config-e2e-'));
  try {
    const ctxBroken = {
      configForms: { get: () => undefined },
      fiber: { entry: 'dsh-tool-visibility' },
      get: () => undefined,
    };
    const result = await saveResidentConfig(ctxBroken, { packages: ['dsh-codekg'], tools: [] }, {
      write: async (values) => writeLocalConfig(e2eDir, values),
    });
    check('宿主两条都失败时，退路写入成功（channel=local-config）',
      result.ok === true && result.channel === 'local-config', JSON.stringify(result));
    const e2eFile = path.join(e2eDir, LOCAL_CONFIG_FILE);
    check('退路真的产出了 config.json', fs.existsSync(e2eFile), e2eFile);
    const e2eNormalized = normalizeConfig({ dataDir: e2eDir });
    check('退路写进去的值被 normalizeConfig 读回',
      Array.isArray(e2eNormalized.residentPackages)
      && e2eNormalized.residentPackages.includes('dsh-codekg'),
      JSON.stringify(e2eNormalized.residentPackages));
  } finally {
    fs.rmSync(e2eDir, { recursive: true, force: true });
  }

  // ── ⑦ 坏文件不许让插件起不来：备份 + 当作没有本地配置 ──────────────────────
  const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-local-config-broken-'));
  try {
    const brokenFile = path.join(brokenDir, LOCAL_CONFIG_FILE);
    fs.writeFileSync(brokenFile, '{ 这不是 JSON', 'utf8');
    const read = readLocalConfig(brokenDir, { warn: () => {} });
    check('坏文件读不出来但**不抛错**（fail-open）', read.ok === false && read.values !== undefined,
      JSON.stringify(read));
    check('坏文件被备份成 .broken-*', fs.readdirSync(brokenDir).some((n) => n.includes('.broken-')),
      fs.readdirSync(brokenDir).join(', '));
    const brokenNormalized = normalizeConfig({ dataDir: brokenDir }, { warn: () => {} });
    check('坏文件时 normalizeConfig 仍返回正常形状（不崩）',
      Array.isArray(brokenNormalized.residentPackages), JSON.stringify(brokenNormalized));
  } finally {
    fs.rmSync(brokenDir, { recursive: true, force: true });
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log('');
console.log(failures === 0 ? '结论：PASS（本地退路能存能读）' : `结论：FAIL（${failures} 条断言没过）`);
process.exit(failures === 0 ? 0 : 1);
