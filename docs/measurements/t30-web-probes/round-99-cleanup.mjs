// t30 收尾：关掉**我自己开的**浏览器空间（只按本轮空间名筛，别人的不碰）
const spaces = await listTaskSpaces();
console.log('收尾前空间：' + spaces.map((s) => s.id + ':' + s.name).join(' | '));
for (const s of spaces.filter((x) => /t30-toolvis-web/.test(String(x.name)))) {
  const t = await taskSpace(s.id);
  console.log('关掉 ' + s.id + ' → ' + JSON.stringify(await t.finish({ keep: [] })));
}
const left = await listTaskSpaces();
console.log('收尾后空间：' + (left.map((s) => s.id + ':' + s.name).join(' | ') || '(空)'));
