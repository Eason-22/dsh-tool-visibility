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

// ── 临时落点统一收口：每轮一个 DSH 专用沙箱根（~/.dsh-scratch/test-runs/dsh-tool-visibility/<runId>）──
//    之后 os.tmpdir()/mkdtemp 都落在本根的 os-temp 里；正常、断言失败、信号退出由共享守卫整根回收。
//    只用本仓受版本控制的副本 test/support/dsh-test-sandbox（规范源 support/dsh-test-sandbox，勿手改副本）。
//    变异自测会把本文件拷进临时仓库再跑：实仓副本不在场时，用调用方用 pathToFileURL 传下来的本仓副本地址。
import { existsSync as __dshExistsSync } from 'node:fs';
import __dshPath from 'node:path';
import { fileURLToPath as __dshFileURLToPath, pathToFileURL as __dshPathToFileURL } from 'node:url';
const __dshSandboxCopyPath = __dshPath.resolve(__dshPath.dirname(__dshFileURLToPath(import.meta.url)), '..', 'test', 'support', 'dsh-test-sandbox', 'index.mjs');
let __dshTestSandboxUrl = __dshExistsSync(__dshSandboxCopyPath) ? __dshPathToFileURL(__dshSandboxCopyPath).href : '';
if (!__dshTestSandboxUrl) __dshTestSandboxUrl = (process.env.DSH_TEST_SANDBOX_VENDOR_URL || '').trim();
if (!__dshTestSandboxUrl) throw new Error('本仓副本缺失：test/support/dsh-test-sandbox/index.mjs（用规范源 vendor.mjs sync 同步）');
process.env.DSH_TEST_SANDBOX_VENDOR_URL = __dshTestSandboxUrl;
const { createSandbox: __createSandbox } = await import(__dshTestSandboxUrl);
__createSandbox({ owner: 'dsh-tool-visibility', label: 'scripts/verify-save-fallback.mjs' });


let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` —— ${detail}`}`);
  if (!ok) failures += 1;
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-local-config-'));
try {
  // ── ① 写：writeLocalConfig 落一份 {hiddenTools:['dsh-codekg']} ──────────
  const written = writeLocalConfig(tmpDir, { hiddenTools: ['dsh-codekg'] });
  check('writeLocalConfig 返回 ok', written.ok === true, JSON.stringify(written));

  const file = path.join(tmpDir, LOCAL_CONFIG_FILE);
  check('文件真的落在 <dataDir>/config.json', fs.existsSync(file), file);

  // ── ② 读文件确认内容真的在里面 ────────────────────────────────────────────
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  check('config.json 里真的有 hiddenTools=["dsh-codekg"]',
    Array.isArray(onDisk.hiddenTools)
    && onDisk.hiddenTools.length === 1
    && onDisk.hiddenTools[0] === 'dsh-codekg',
    JSON.stringify(onDisk));

  check('localConfigPath 指向同一个文件', localConfigPath(tmpDir) === file, localConfigPath(tmpDir));

  // ── ③ 走合并逻辑：normalizeConfig 读回来 ─────────────────────────────────
  const normalized = normalizeConfig({ dataDir: tmpDir });
  check('normalizeConfig 读回的 hiddenTools 就是 ["dsh-codekg"]',
    Array.isArray(normalized.hiddenTools)
    && normalized.hiddenTools.length === 1
    && normalized.hiddenTools[0] === 'dsh-codekg',
    JSON.stringify(normalized.hiddenTools));

  // ── ④ 原子写：不能留下 .tmp 中间文件 ─────────────────────────────────────
  const leftovers = fs.readdirSync(tmpDir).filter((name) => name.includes('.tmp-'));
  check('原子写没留下 .tmp 中间文件', leftovers.length === 0, leftovers.join(', '));

  // ── ⑤ 两个来源不打架：宿主有非空值时以宿主为准 ───────────────────────────
  const withHost = normalizeConfig({ dataDir: tmpDir, hiddenTools: ['dsh-ops'] });
  check('宿主配置已有非空值时以宿主为准（本地文件不覆盖它）',
    Array.isArray(withHost.hiddenTools)
    && withHost.hiddenTools.length === 1
    && withHost.hiddenTools[0] === 'dsh-ops',
    JSON.stringify(withHost.hiddenTools));

  // ── ⑥ 端到端：设置页那条路 → 退路写入 → 宿主读回 ─────────────────────────
  // ★ 收起名单口径（2026-12-07 task-24/25/29）：设置页写回的是**收起名单 hiddenTools**
  //   （不在里面 = 常驻）；老那两份名单（residentPackages / residentTools）不再写。
  //   ⇒ 退路写进去的也必须是**收起名单**，读回来时宿主读到的也必须是它。
  const e2eDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-local-config-e2e-'));
  try {
    const ctxBroken = {
      configForms: { get: () => undefined },
      fiber: { entry: 'dsh-tool-visibility' },
      get: () => undefined,
    };
    /** 退路写入桥**收到**的那一份值（写进去的是收起名单）。 */
    let writtenValues = null;
    const result = await saveResidentConfig(ctxBroken, { hiddenTools: ['dsh-codekg'] }, {
      write: async (values) => {
        writtenValues = values;
        return writeLocalConfig(e2eDir, values);
      },
    });
    check('宿主两条都失败时，退路写入成功（channel=local-config）',
      result.ok === true && result.channel === 'local-config', JSON.stringify(result));
    const e2eFile = path.join(e2eDir, LOCAL_CONFIG_FILE);
    check('退路真的产出了 config.json', fs.existsSync(e2eFile), e2eFile);
    check('退路写进去的是**收起名单**（hiddenTools），老那两份名单不再写',
      Array.isArray(writtenValues?.hiddenTools)
      && writtenValues.hiddenTools.includes('dsh-codekg')
      && !('residentPackages' in (writtenValues || {}))
      && !('residentTools' in (writtenValues || {})),
      JSON.stringify(writtenValues));
    // 「写进去了但读不出来」等于没做 —— 读回：宿主下次装载时读到的那份收起名单。
    const e2eNormalized = normalizeConfig({ dataDir: e2eDir, ...(writtenValues || {}) });
    check('退路写进去的值被 normalizeConfig 读回',
      Array.isArray(e2eNormalized.hiddenTools)
      && e2eNormalized.hiddenTools.includes('dsh-codekg'),
      JSON.stringify(e2eNormalized.hiddenTools));
    // ★ 「没配 hiddenTools」这条语义也要钉住：收起名单是**唯一真相**，
    //   键不存在 ⇒ **空集** ⇒ 一个都不收起（不是「回落成默认全开」，也不是「走换算那条路」——
    //   老配置换算那条路已随 task-29 整段删除，代码里不再有「老格式」这个概念）。
    // ★ 必须用一个**干净的**空目录：前面刚往 e2eDir 里写过退路配置（含 hiddenTools），
    //   若这里继续传 e2eDir，本地退路会把那个键又捞回来 ⇒ 测的就不是「没给键」这件事了。
    const cleanDir = path.join(e2eDir, 'clean-for-no-key');
    fs.mkdirSync(cleanDir, { recursive: true });
    const noKeyNormalized = normalizeConfig({ dataDir: cleanDir });
    check('配置里没有 hiddenTools 这个键 ⇒ 收起名单为空（一个都不收起，新装插件的默认状态）',
      Array.isArray(noKeyNormalized.hiddenTools) && noKeyNormalized.hiddenTools.length === 0,
      `hiddenTools=${JSON.stringify(noKeyNormalized.hiddenTools)}`,
      JSON.stringify(Object.keys(noKeyNormalized)));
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
      Array.isArray(brokenNormalized.hiddenTools), JSON.stringify(brokenNormalized));
  } finally {
    fs.rmSync(brokenDir, { recursive: true, force: true });
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log('');
console.log(failures === 0 ? '结论：PASS（本地退路能存能读）' : `结论：FAIL（${failures} 条断言没过）`);
process.exit(failures === 0 ? 0 : 1);
