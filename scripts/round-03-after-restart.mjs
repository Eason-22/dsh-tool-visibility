// 重启后验证：设置页「工具可见性」是否真的出现在真界面里
// 判据（skill 3.4 可判定写法）——逐条打印 true/false
const OUT = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/plugins/dsh-tool-visibility/docs';
const FS = await import('node:fs');
const acc = JSON.parse(FS.readFileSync('C:/Users/Administrator/.dsh/storages/dsh-autorestart/access.json', 'utf8'));

const task = await taskSpace('verify-dyntools-settings');
const page = task.page('p1');

console.log('pid =', acc.pid, '（重启后应与之前不同）');
await page.goto(acc.url);
await page.waitForTimeout(10000);

const snap0 = String(await page.snapshot());

// 1) 模块是否被加载
const mods = await page.evaluate(() => {
  const ml = window.__ModuleLoader__;
  if (!ml) return { has: false };
  const bags = ['__modules', 'modules', '_modules', 'registry'];
  for (const b of bags) {
    if (ml[b] && typeof ml[b] === 'object') {
      return { has: true, bag: b, ids: Object.keys(ml[b]) };
    }
  }
  // 有些实现把记录挂在 load 上
  return { has: true, bag: null, loadKeys: Object.keys(ml) };
}).catch((e) => ({ err: String(e) }));
console.log('\n[1] ModuleLoader:', JSON.stringify(mods));

// 2) 找设置入口并点开
const openSettings = async () => {
  const s = String(await page.snapshot());
  // 常见入口：侧边栏「设置」按钮 / 齿轮
  const m = s.match(/button "设置[^"]*" \[ref=(\d+)/)
    || s.match(/button "[^"]*设置[^"]*" \[ref=(\d+)/)
    || s.match(/\[ref=(\d+)[^\]]*\]\s*\n?\s*text "设置"/);
  if (m) { await page.click(Number(m[1])); return 'clicked ref=' + m[1]; }
  return 'no-settings-button:' + (s.includes('设置') ? '有文字但没匹配到按钮' : '页面无「设置」文字');
};
console.log('\n[2] 打开设置:', await openSettings());
await page.waitForTimeout(3000);

const snap1 = String(await page.snapshot());
await page.screenshot({ path: OUT + '/real-03-after-restart.png' });

const has = (t) => snap1.includes(t);
console.log('\n=== 判据 ===');
console.log('[3] 出现「工具可见性」导航 :', has('工具可见性'));
console.log('[4] 出现「常驻工具选择」 :', has('常驻工具选择'));
console.log('[5] 出现「工具调用次数统计」:', has('工具调用次数统计'));
console.log('[6] 出现「系统运维」      :', has('系统运维'));
console.log('[7] 出现「dsh-ops」包名   :', has('dsh-ops'));
console.log('[8] 无 required service 错 :', !has('cannot get required service'));

// 命中的行原文贴出来（取证）
console.log('\n=== 命中的行（原文） ===');
snap1.split('\n').forEach((l, i) => {
  if (/工具可见性|常驻工具选择|工具调用次数统计|系统运维|不可取消/.test(l)) {
    console.log(i, l.trim().slice(0, 160));
  }
});

// 关掉自己开的空间
const spaces = await listTaskSpaces();
for (const s of spaces.filter((x) => /verify-dyntools-settings/.test(String(x.name)))) {
  const t = await taskSpace(s.id);
  console.log(await t.finish({ keep: [] }));
}
