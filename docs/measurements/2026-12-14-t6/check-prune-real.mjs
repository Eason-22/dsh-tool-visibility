// check-prune-real.mjs —— 只读验收（t12）：用**真机真实数据**证明「卸载 ⇒ 剪掉」
//
// ★ 为什么需要这个脚本（真机现状）：
//   插件重启时归属缓存会被重算 ⇒ 累积表里那些「陈旧名字」（含被卸载插件的工具）
//   已经不在了 ⇒ 直接看页面**看不出**剪枝有没有生效。
//   ⇒ 这里把真机的**真实数据**（归属缓存 + 现场扫到的已安装清单）喂给**真正的**剪枝实现，
//     还原「插件还在跑、用户在这期间卸载了某个包」那一刻的状态（= 累积表里仍有那两个名字），
//     断言：那两个**被剪掉**、其余**一个都不少**。
//
// ★ 只读：不写任何生产文件（只读缓存 + 现场扫 node_modules）。
import fs from 'node:fs';

const MAIN = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility';
const STORAGE = 'C:/Users/Administrator/.dsh/storages/dsh-tool-visibility';
const GHOSTS = ['feishu_doc_read', 'feishu_doc_write'];
// ★ 真机那批**真实存在**的工具（宿主自带 / 会话层）—— 一个都不能被剪掉。
const MUST_KEEP = [
  'job_output', 'job_list', 'job_kill', 'present', 'glob', 'grep',
  'get_goal', 'create_goal', 'update_goal', 'todo_write', 'subagent', 'subagent_fork',
  'web_search', 'web_fetch', 'apply_patch', 'read', 'pwsh', 'write', 'edit',
  'send_message', 'list_agents', 'wait_agent', 'schedule_create', 'schedule_list', 'skill',
];

const route = await import(`file:///C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/lib/settings-route.js`);
const own = await import(`file:///C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/lib/tool-ownership.js`);

const cache = JSON.parse(fs.readFileSync(`${STORAGE}/tool-ownership.json`, 'utf8'));
const live = own.liveInstalledPackageNames({ force: true });
console.log('真机数据：已安装清单 ' + live.length + ' 个；含 dsh-harness-one ? ' + live.includes('dsh-harness-one'));

// 「插件还在跑、用户在这期间卸载了它」那一刻的状态：
//   累积表里**仍有**那两个名字（卸载前它们在表里）。
const accumulatedWithGhosts = [...(cache.hostToolNames || []), ...GHOSTS];
const fakeOwnership = {
  degraded: false,
  namesSource: 'live',
  tools: cache.tools || {},
  toolOwnersEverSeen: cache.toolOwnersEverSeen || {},
  hostPackageTools: cache.hostPackageTools || {},
  hostToolNames: accumulatedWithGhosts,
  currentHostToolNames: cache.currentHostToolNames || [],
  verdicts: cache.verdicts || {},
};

// ★ 假宿主：给一份「这一轮真的读到了宿主工具表」的视图
//   （没有它 ⇒ hostCompleteRegistry 按 t29 的规矩返回空 ⇒ 录到的名字也不会并进来）。
const CATALOG = (cache.currentHostToolNames || []).slice(0, 3);
const fakeCtx = {
  tools: {
    getAll: (scope) => (scope === undefined ? CATALOG.map((name) => ({ name })) : CATALOG.map((name) => ({ name }))),
    get: (name) => ({ name }),
  },
  get: () => undefined,
};

const payload = route.buildSettingsPayload(fakeCtx, {
  getOwnership: () => fakeOwnership,
  getInstalledPackageNames: () => live,
  dataDir: STORAGE,
  agent: undefined,
});
const names = payload.ownership.hostToolNames || [];

const ghostsLeft = GHOSTS.filter((g) => names.includes(g));
const lost = MUST_KEEP.filter((n) => !names.includes(n));
console.log('还原后的载荷：' + names.length + ' 条');
console.log('  幽灵还在吗：' + (ghostsLeft.length ? ghostsLeft.join(',') : '（不在了 ✔）'));
console.log('  真实工具丢了哪些：' + (lost.length ? lost.join(',') : '（一个都没丢 ✔）'));
console.log('  宿主自带那批（job_*/present/goal_*/web_search…）都在：' + (lost.length === 0 ? '是 ✔' : '否 ✘'));

const out = {
  liveInstalled: live.length,
  names: names.length,
  ghostsLeft,
  lostRealTools: lost,
  mustKeepCount: MUST_KEEP.length,
};
fs.mkdirSync(`${MAIN}/docs/measurements/2026-12-14-t6`, { recursive: true });
fs.writeFileSync(`${MAIN}/docs/measurements/2026-12-14-t6/t12-prune-real.json`, JSON.stringify(out, null, 2));
if (ghostsLeft.length || lost.length) process.exit(1);
