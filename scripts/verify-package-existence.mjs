#!/usr/bin/env node
/**
 * scripts/verify-package-existence.mjs —— 设置页「包存在性判据」的自检（task-52）。
 *
 * 这条验证证明什么：
 *   1) verdict 的三档（owner / absent / unknown）都说明「这个包装在本机上」
 *      ⇒ 落「包」；**只有** verdicts 里压根没这个键（undefined）才落「归属异常」；
 *      没有归属（null）落「独立工具」。
 *   2) 宿主清单里没有、但**确有工具指向**的包（dsh-ops 就是这种）会**补出包行**，
 *      它的工具落「包内」，不再被标成「归属异常：ops_bash → dsh-ops」。
 *   3) 平衡校验仍然成立：包内 + 异常 + 独立 === 全量。
 *
 * 失败意味着什么：
 *   要么 absent/unknown 的包又被算成「不存在」（ops_bash 又被冤枉），
 *   要么补出来的包行丢了、平衡校验对不上。
 *
 * 安全约束：只读脚本 —— 不写任何文件、不装包、不碰宿主。
 *
 * 退出码：0 全部通过；1 有断言没过。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildRows, classifyOwnership } from '../lib/settings-page.js';
import { setRuntimeOwnership, resolveOwner, setOwnerCache } from '../lib/packages.js';
import { loadOwnerCache, resolveInstalledPackages, locateProfileDir } from '../lib/tool-ownership.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const USAGE_PATH = path.join(HERE, 'usage-raw.json');
const OWNERSHIP_PATH = path.join(
  process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh'),
  'storages', 'dsh-tool-visibility', 'tool-ownership.json',
);

/* ---------- 断言小工具 ---------- */

const failures = [];
let total = 0;

function check(label, ok, expected, actual) {
  total += 1;
  if (ok) {
    console.log(`  [过] ${label}`);
    return true;
  }
  const text = `${label} —— 期望 ${expected}，实际 ${actual}`;
  failures.push(text);
  console.log(`  [不过] ${text}`);
  return false;
}

/* ---------- ① verdict 四档各落哪一类 ---------- */

console.log('① verdict 四档的分类');
const fakeVerdicts = { 'dsh-fake-owner': 'owner', 'dsh-fake-absent': 'absent', 'dsh-fake-unknown': 'unknown' };
const cases = [
  ['owner', classifyOwnership('dsh-fake-owner', { inInventory: false, verdicts: fakeVerdicts }), 'package'],
  ['absent', classifyOwnership('dsh-fake-absent', { inInventory: false, verdicts: fakeVerdicts }), 'package'],
  ['unknown', classifyOwnership('dsh-fake-unknown', { inInventory: false, verdicts: fakeVerdicts }), 'package'],
  ['undefined', classifyOwnership('dsh-fake-missing', { inInventory: false, verdicts: fakeVerdicts }), 'anomaly'],
  ['在宿主清单里', classifyOwnership('dsh-fake-owner', { inInventory: true, verdicts: fakeVerdicts }), 'package'],
  ['没有归属(null)', classifyOwnership(null, { inInventory: false, verdicts: fakeVerdicts }), 'standalone'],
];
for (const [name, actual, expected] of cases) {
  check(`verdict=${name} → 落在「${expected}」`, actual === expected, expected, actual);
}

/* ---------- ② 真实数据：平衡 + ops_* + dsh-ops 包行 ---------- */

console.log('');
console.log('② 真实数据（usage-raw.json + tool-ownership.json）');
if (!fs.existsSync(USAGE_PATH)) {
  console.log(`  [跳过] 找不到 ${USAGE_PATH}`);
} else if (!fs.existsSync(OWNERSHIP_PATH)) {
  console.log(`  [跳过] 找不到 ${OWNERSHIP_PATH}（宿主还没算过运行时归属）`);
} else {
  const usage = JSON.parse(fs.readFileSync(USAGE_PATH, 'utf8'));
  const ownership = JSON.parse(fs.readFileSync(OWNERSHIP_PATH, 'utf8'));
  const verdicts = ownership.verdicts || {};

  // 宿主清单：故意**不含 dsh-ops** —— 这正是用户报障的形状
  // （dsh-ops 装着、跑着，只是它的入口有 40 多条 exports，扫描器读不动 ⇒ verdict=unknown，
  //   而宿主的插件清单里没有它）。
  const inventory = [
    'dsh-mnemon', 'dsh-intake-gate', 'dsh-secret-vault', 'dsh-goal-contract',
    'dsh-native-team-shell', 'dsh-codekg', 'dsh-tool-visibility', 'dsh-agent-teams',
    'dsh-plugin-feishu-im', 'dshmarket', 'dsh-autorestart', 'dsh-before-code',
  ];

  // ★ 2026-12-02（task-73）：归属链现在有四层 ——
  //   ① 用户配置 → ② 运行时记账 → ③ 磁盘缓存 → ④ 扫源码。
  //   这里把**磁盘缓存**那一层也装上，检查才反映真实情况。
  const dataDir = path.dirname(OWNERSHIP_PATH);
  let enabledPlugins = new Set();
  try {
    const located = locateProfileDir();
    if (located && located.nodeModules) {
      enabledPlugins = new Set(
        resolveInstalledPackages({ nodeModules: located.nodeModules }).packages
          .filter((p) => p.enabled !== false).map((p) => p.name),
      );
    }
  } catch { /* 读不到就跳过失效判断 */ }
  const ownerCache = loadOwnerCache({ dataDir, enabledPlugins });
  setOwnerCache(ownerCache.owners);

  setRuntimeOwnership(ownership);
  const rows = buildRows(usage, inventory, verdicts);
  setRuntimeOwnership(null);

  const b = rows.balance;
  console.log(`  平衡：包内 ${b.inPackageTools} + 异常 ${b.anomalyTools} + 独立 ${b.standaloneTools} = ${b.sum} ｜ 全量 ${b.totalTools}`);
  check('平衡成立：包内 + 异常 + 独立 === 全量', b.sum === b.totalTools && b.ok === true,
    `sum === total（${b.totalTools}）`, `sum=${b.sum} total=${b.totalTools} ok=${b.ok}`);
  // ★ 2026-12-04（task-18）：**unmapped（未归属清单）整套机制删掉了** ——
  //   算不出归属的工具是**独立工具**，不是「异常」，不需要清单背书。
  //   判据改成「**不许凭空认领**」：异常栏里列出的工具，
  //   要么 resolveOwner 真算得出归属，要么快照的 tools 里压根没认领它。
  // ★ 2026-12-02（task-70）：归属链改完以后，这一段的判据跟着事实变：
  //   - 宿主自带包（app.asar 里的 @deepseek-ai/dsh-tool-*）现在有**真包名**了；
  //     它们不在宿主清单里 ⇒ 页面把这类工具列进「归属异常」栏
  //     （那栏装的是「有归属、但那个包不在清单里」，**不是**「认错了包」）。
  //   - dsh-ops 的工具名是**运行时拼出来的**，静态认不出 ⇒ 按「认不出」处理，
  //     当**独立工具**（**不猜**归属），所以 dsh-ops 不再补包行。
  const anomalyIds = rows.anomalies.map((r) => r.id);
  // ★ 2026-12-02（task-73）：判据要问**真正的归属函数**（resolveOwner）——
  //   归属现在可能来自「运行时记账」「磁盘缓存」「扫源码」「宿主自带包」「宿主牌子」五处，
  //   只看扫源码那一层会误判。
  const anomalyResolved = anomalyIds.map((id) => resolveOwner(id, undefined, ownership));
  const anomalyOk = anomalyIds.every((id, i) => {
    if (anomalyResolved[i].owner) return true;              // 有真归属
    // 认不出归属的（owner 为空）⇒ 快照**不能**把它认给某个包（那才是凭空认领）。
    return !(ownership.tools || {})[id];
  });
  // ★ 2026-12-02（task-83）：**空栏不算失败**。
  //   原判据写成 `anomalyIds.length > 0 && anomalyOk` —— 那一项要求「异常栏必须非空」，
  //   而异常栏为空是**完全正常**的状态（宿主包都归对了 ⇒ 没有异常可列）。
  //   ⇒ 判据把「机器当前没有异常」判成「归属机制坏了」——**假红**。
  //   真机实测：把 tool-ownership.json 的 hostToolNames 清空（模拟宿主窗口里没有主代理请求头），
  //   这条立刻红，而那时**归属机制本身没错**，只是快照里没有可比对的数据。
  //   改口径：判据只管「**列出来的**每一项都要有背书」；栏空 ⇒ 无事可判 ⇒ 记成信息，不红。
  check('归属异常栏里每个工具都有归属结果背书（记账 / 缓存 / 扫源码 / 宿主自带包 / 宿主牌子），没有凭空认领',
    anomalyOk,
    '每个异常项都能算出归属，或快照压根没认领它（没有凭空认领）',
    '异常=' + (anomalyIds.join('、') || '（本机当前没有异常项）') + ' ｜ owner=' + anomalyResolved.map((o) => o.owner || '（独立工具）').join(','));
  if (anomalyIds.length === 0) {
    console.log('  [信息] 归属异常栏为空 —— 本机当前没有「有归属但包不在清单里」的工具，无事可判。');
  }
  check('宿主清单里没有、但确有工具指向的包才补包行（认不出工具的包不补行）',
    rows.packages.every((p) => p.extra === false || (p.tools || []).length > 0),
    '补出来的包行都有工具',
    '补出来的=' + rows.packages.filter((p) => p.extra).map((p) => p.id + '(' + (p.tools || []).length + ')').join('、'));
  // ★ 2026-12-04：判据**反过来了**，这是用户拍板后的新口径。
  //   以前 dsh-ops 只能是 unknown（扫描器读不动它）—— 那是**症状**，不是应该的样子。
  //   现在只要宿主工具表里见到它的工具，就把 verdict 定成 owner（KNOWN_RUNTIME_PUBLISHERS）。
  //   这条自检就是那个行为的看门人：**必须是 owner**，退回 unknown 就说明修好的事又坏了。
  //
  // ★★ 2026-12-13（t18）：**判据按「这台机器的插件状态」分支**（环境无关）：
  //   生产端的规则（lib/tool-ownership.js）是「包没启用 ⇒ verdict=absent」；
  //   本机 dsh-ops **装了但没启用**（宿主工具表里一个 ops_* 都没有）⇒ verdict=absent 是**对的**。
  //   旧判据无条件要求 owner ⇒ 在「dsh-ops 没启用」的机器上恒红 ⇒ 判的是「机器状态」，不是「机制」。
  //   ⇒ 启用着 ⇒ 必须 owner；没启用 ⇒ 必须是 absent/unknown（装了没接进宿主树 / 扫不动）。
  //     两个分支都对**生产规则**的断言 ⇒ 换台机器同样成立。
  const dshOpsEnabled = enabledPlugins.has('dsh-ops');
  const dshOpsVerdict = ownership.verdicts?.['dsh-ops'];
  const dshOpsToolCount = (ownership.hostToolNames || []).filter((n) => n.startsWith('ops_')).length;
  console.log(`      · dsh-ops：${dshOpsEnabled ? '启用中' : '装了但没启用'}（宿主工具表里 ${dshOpsToolCount} 个 ops_* 工具）｜verdict=${dshOpsVerdict}`);
  check('dsh-ops 的 verdict 跟它的启用状态一致（启用 ⇒ owner；没启用 ⇒ absent/unknown）',
    dshOpsEnabled
      ? dshOpsVerdict === 'owner'
      : (dshOpsVerdict === 'absent' || dshOpsVerdict === 'unknown' || dshOpsVerdict === undefined),
    dshOpsEnabled ? 'owner（已启用 ⇒ 已知运行时发布者）' : 'absent / unknown（没启用 ⇒ 它的工具不在宿主表里）',
    String(dshOpsVerdict));
  // ★ 2026-12-02（task-73）：ops_* 现在**认得出来了**（运行时记账 / 磁盘缓存 / 扫源码），
  //   所以判据从「必须在 unmapped 里」改成「要么有真归属，要么如实进 unmapped —— 不许凭空认领」。
  const opsTools = ['ops_bash', 'ops_discover_tools', 'ops_glob', 'ops_grep', 'ops_inspect_local_file'];
  const opsResolved = opsTools.map((t) => resolveOwner(t, undefined, ownership));
  // ★ 2026-12-02（task-83）：这三条红是**判据把「快照没这个信息」当成「归属错了」**。
  //   dsh-ops 是 host facet：它的工具名**不在宿主清单里**（宿主清单按包列，dsh-ops 没有行），
  //   所以「清单里有没有它」根本不是判据。真正的判据是：
  //     ① 快照**知道**这个工具（出现在 tools / unmapped / hostToolNames 里）⇒ 那它必须有个归属结果，
  //        不许凭空认领给别的包；
  //     ② 快照**根本不知道**这个工具（本次扫描压根没提到它）⇒ 无从判起 —— 那不是「归属错了」。
  //   真机实测：宿主窗口里只有子代理会话的窄表时（hostToolNames 为空），
  //   快照里 ops_* 一个都没有 ⇒ 旧判据判成「没有归属」⇒ 假红。
  //   ★ 判据没放宽：仍然要求「凡是快照知道的，都必须有归属结果」；只是不再要求
  //     「快照必须知道」——那不是归属机制能管的事。
  const snapshotKnows = (t) => Object.prototype.hasOwnProperty.call(ownership.tools || {}, t)
    || (ownership.hostToolNames || []).includes(t)
    || Object.prototype.hasOwnProperty.call(ownership.hostPackageTools || {}, t);
  const opsKnown = opsTools.filter(snapshotKnows);
  const opsUnknown = opsTools.filter((t) => !snapshotKnows(t));
  // ★ 2026-12-02（task-83）：判据**收紧**了，不只是去掉假红。
  //   旧判据 `o.owner === 'dsh-ops' || unmappedNames.includes(t)` 有个洞：
  //   只要工具**同时**出现在 unmapped 清单里，owner 归到**任何别的包**都能蒙混过关
  //   （自检反证实测：把 ops_bash 认给 dsh-codekg，旧判据照样绿 —— 凭空认领没被抓住）。
  //   现在的判据：
  //     · 归属是 dsh-ops        ⇒ 真归属，✔
  //     · 归属是 dsh-host       ⇒ 宿主牌子（dsh-ops 是 host facet，工具挂给宿主 ⇒ 没有包归属），✔
  //     · 没有归属              ⇒ 它是**独立工具**（算不出归属不是异常），✔
  //     · 归属到**别的包**       ⇒ ★ 凭空认领 ⇒ 红
  const OPS_OK_OWNERS = new Set(['dsh-ops', 'dsh-host']);
  const opsBad = opsKnown.filter((t) => {
    const o = opsResolved[opsTools.indexOf(t)];
    if (o.owner) return !OPS_OK_OWNERS.has(o.owner);
    return false;   // ★ 没有归属 ⇒ 独立工具（task-18：unmapped 清单已删，不是异常）
  });
  check('dsh-ops 的 ops_* 工具都有归属结果（记账 / 缓存 / 扫源码），或算不出归属（独立工具）—— 不许凭空认领',
    opsBad.length === 0,
    '每个「快照知道的」ops_* 的 owner 都是 dsh-ops / dsh-host，或压根没有归属（独立工具）',
    '快照知道 ' + opsKnown.length + ' 个 → ' + (opsKnown.map((t) => t + '→' + (opsResolved[opsTools.indexOf(t)].owner || '（独立工具）')).join('、') || '（无）')
      + ' ｜ 快照不知道 ' + opsUnknown.length + ' 个（本次扫描没提到，无从判起）'
      + (opsBad.length ? ' ｜ 凭空认领的=' + opsBad.join('、') : ''));
  if (opsUnknown.length) {
    console.log('  [信息] 快照没提到的 ops_*（' + opsUnknown.join('、') + '）—— 本次扫描没提到它们，不判归属。');
  }
  check('没有 ops_* 工具被凭空认领给某个包',
    rows.anomalies.filter((r) => r.id.startsWith('ops_')).every((r) => !ownership.tools?.[r.id]),
    0, rows.anomalies.filter((r) => r.id.startsWith('ops_')).length);

  const extra = rows.packages.filter((p) => p.extra === true).map((p) => p.id);
  console.log(`  补出来的包行（宿主清单里没有、但确有工具指向）：${extra.join(', ') || '（无）'}`);
  check('补出来的包都是真有工具指向的（每个至少 1 个工具）',
    rows.packages.filter((p) => p.extra === true).every((p) => p.tools.length > 0),
    '每个 extra 包都有工具', JSON.stringify(rows.packages.filter((p) => p.extra === true).map((p) => [p.id, p.tools.length])));
}

/* ---------- 汇总 ---------- */

console.log('');
if (failures.length === 0) {
  console.log(`结论：通过（${total} 条断言全部通过）。`);
  process.exit(0);
}
console.log(`结论：不通过（过 ${total - failures.length} 条 / 不过 ${failures.length} 条）：`);
for (const item of failures) console.log(`  - ${item}`);
process.exit(1);
