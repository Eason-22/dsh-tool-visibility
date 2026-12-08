/**
 * ★ 自检夹具（**只在 scripts/ 里用**）：把「白名单式」的写法翻译成新口径（收起名单）。
 *
 *   新口径（2026-12-07 task-29，用户拍板）：`hiddenTools` = **被收起的工具名**；
 *   不在里面 = 常驻；**新装的工具默认常驻**。
 *   老的两个白名单（residentPackages / residentTools）在 lib/ 里已经**整段删除** ——
 *   这里只把**夹具**翻译一下，断言本身仍然是断言新语义。
 *
 * @param {readonly string[]} universe 这次判定的工具全表
 * @param {{residentTools?: string[], residentPackages?: string[]}} [lists] 老式白名单
 * @param {Record<string,string>} [owners] 工具名 → 包名（用来展开包名；没有就只展开前缀）
 * @returns {string[]} 收起名单（= 全集 − 白名单展开出来的常驻集合）
 */
export function hiddenFromResidentLists(universe, lists = {}, owners = {}) {
  const all = Array.isArray(universe) ? universe : [];
  const resident = new Set();
  for (const name of Array.isArray(lists.residentTools) ? lists.residentTools : []) {
    const id = typeof name === 'string' ? name.trim() : '';
    if (id) resident.add(id);
  }
  for (const entry of Array.isArray(lists.residentPackages) ? lists.residentPackages : []) {
    const name = typeof entry === 'string' ? entry.trim() : '';
    if (!name) continue;
    // 前缀（以 `_` 结尾）靠 startsWith 展开，不靠归属数据。
    if (name.endsWith('_')) {
      for (const tool of all) if (tool.startsWith(name)) resident.add(tool);
      continue;
    }
    // 包名靠归属数据展开；没有归属数据就展开不出东西（与老口径一致）。
    for (const tool of all) {
      if (owners[tool] === name) resident.add(tool);
    }
  }
  return all.filter((tool) => !resident.has(tool));
}

/**
 * 老口径的「一个都不留」哨兵（`__none__`）在新口径里的等价物：**全部收起**。
 * @param {readonly string[]} universe
 * @param {readonly string[]} lists 老式名单
 * @param {Record<string,string>} [owners]
 * @returns {string[]}
 */
export function hiddenAll(universe) {
  return Array.isArray(universe) ? [...universe] : [];
}
