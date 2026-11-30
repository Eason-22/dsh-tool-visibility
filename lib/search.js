/**
 * lib/search.js — 工具检索（纯逻辑，零 IO）
 *
 * 这一层只回答一个问题：模型说「我要跑个命令」「找个写文件的工具」时，
 * 给它一份按相关度排好的候选清单 —— 谁最像、为什么像。
 *
 * 为什么这样设计：
 *   1. **打分必须确定**：同样的输入必须给出逐字节相同的输出。检索结果会进 prompt，
 *      排序抖动会让模型在两次同样的提问里看到不同的候选，出了事也复现不了。
 *      所以这里不用随机数、不看时间、不依赖目录遍历顺序。
 *   2. **档次分离**：命中方式分六档（名字完全匹配 > 名字前缀 > 名字包含 > 名字词命中 >
 *      描述提到 > 描述词命中）。前档永远压过后档，所以「名字完全对上」一定排第一，
 *      哪怕它的描述里一个共同词都没有。
 *   3. **脏输入零容忍**：目录是外部给的，可能是 undefined，数组里也可能夹着 null。
 *      检索层抛错 = 整个工具箱不可用，所以任何坏输入都返回空数组，不抛错。
 *   4. **只读**：本文件不写盘、不读环境变量、不 import 任何宿主包。
 *
 * @module dsh-dynamic-tools/search
 */

/** 中文（含扩展区）单字判定：中文按单字切分并全部保留，英文/数字按整词切分。 */
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** 切词规则：中文单字一个 token，英文/数字连续串一个 token，其余字符当分隔符。 */
const TOKEN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]|[0-9a-z]+/g;

/** 各档分值。档次之间量级分明，前面的档位一定压过后面的。 */
const SCORE = Object.freeze({
  exact: 100, // ① 名字完全等于 query
  prefix: 80, // ② 名字以 query 开头
  contains: 60, // ③ 名字里包含 query
  nameToken: 20, // ④ 名字 token 交集：每个共同词 20 分
  descExact: 15, // ⑤ 描述里包含 query 原文
  descToken: 5, // ⑥ 描述 token 交集：每个共同词 5 分
});

/** ④ 的上限：四个共同词就能盖过 ③ 的 60，档次就乱了，所以封顶在 40（按 2 个词算）。 */
const NAME_TOKEN_CAP = 40;

/** ⑥ 的上限：同理封在 10，保证压不过 ⑤ 的 15。 */
const DESC_TOKEN_CAP = 10;

/** 默认返回条数与上限。 */
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

/**
 * 把一段文本切成检索用的 token 列表。
 *
 * 口径：小写化 → 按非字母数字切分 → 英文/数字词长度不足 2 的丢掉 → 中文按单字全部保留。
 * 中文保留单字是因为工具描述里中文常常没有空格（「代码图谱」是一个词），
 * 按字切才能让中文查询也能命中中文描述。
 *
 * @param {unknown} text 待切分的文本
 * @returns {string[]} token 列表；输入不是字符串时返回空数组
 */
export function tokenize(text) {
  if (typeof text !== 'string' || !text) return [];
  const tokens = [];
  for (const match of text.toLowerCase().matchAll(TOKEN_RE)) {
    const token = match[0];
    if (CJK_RE.test(token)) {
      tokens.push(token);
      continue;
    }
    if (token.length >= 2) tokens.push(token);
  }
  return tokens;
}

/**
 * 数两个 token 集合的交集个数（按去重后的词算，不按出现次数算）。
 * @param {readonly string[]} tokens 一侧的 token
 * @param {Set<string>} otherSet 另一侧去重后的 token 集合
 * @returns {number}
 */
function countOverlap(tokens, otherSet) {
  let count = 0;
  const counted = new Set();
  for (const token of tokens) {
    if (counted.has(token)) continue;
    counted.add(token);
    if (otherSet.has(token)) count += 1;
  }
  return count;
}

/**
 * 给单个工具条目打分。**按档次从强到弱判定，命中即止** ——
 * 不把弱信号叠加到强信号上，否则档次之间的量级差会被叠没。
 *
 * @param {{name: string, description?: string}} entry 目录条目
 * @param {string} queryLower 小写化的查询
 * @param {Set<string>} queryTokens 查询 token 去重集合
 * @returns {{score: number, reason: string}} 命中的档次说明；没命中时 score 为 0
 */
function scoreEntry(entry, queryLower, queryTokens) {
  const name = entry.name.trim().toLowerCase();
  const description = typeof entry.description === 'string' ? entry.description : '';

  // ① 名字完全等于 query
  if (name === queryLower) return { score: SCORE.exact, reason: '名字完全匹配' };
  // ② 名字以 query 开头
  if (name.startsWith(queryLower)) return { score: SCORE.prefix, reason: '名字以 query 开头' };
  // ③ 名字里包含 query
  if (name.includes(queryLower)) return { score: SCORE.contains, reason: '名字包含 query' };

  // ④ query 的 token 与名字 token 的交集
  const nameHit = countOverlap(tokenize(entry.name), queryTokens);
  if (nameHit > 0) {
    return {
      score: Math.min(NAME_TOKEN_CAP, nameHit * SCORE.nameToken),
      reason: `名字里有 ${nameHit} 个共同词`,
    };
  }

  // ⑤ 描述里包含 query 原文
  const descriptionLower = description.toLowerCase();
  if (descriptionLower.includes(queryLower)) return { score: SCORE.descExact, reason: '描述里提到 query' };

  // ⑥ 描述 token 与 query token 的交集
  const descHit = countOverlap(tokenize(description), queryTokens);
  if (descHit > 0) {
    return {
      score: Math.min(DESC_TOKEN_CAP, descHit * SCORE.descToken),
      reason: `描述里有 ${descHit} 个共同词`,
    };
  }

  return { score: 0, reason: '' };
}

/**
 * 取一个有限的返回条数：非法值回落默认 10，并夹在 1~50 之间。
 * @param {unknown} value 期望的条数
 * @returns {number}
 */
function clampLimit(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_LIMIT;
  const size = Math.floor(num);
  if (size < 1) return 1;
  if (size > MAX_LIMIT) return MAX_LIMIT;
  return size;
}

/**
 * 在工具目录里检索与 query 最相关的条目。
 *
 * 坏输入一律返回空数组，绝不抛错：目录不是数组、query 不是字符串、query 为空，
 * 或者目录里混进了 null —— 都按「没有可搜的东西」处理。
 *
 * @param {unknown} catalog 工具目录，形如 `Array<{name: string, description?: string, bytes?: number}>`
 * @param {unknown} query 查询词，中英文皆可
 * @param {{limit?: number}} [options] 选项；limit 默认 10，取值范围 1~50
 * @returns {{name: string, score: number, reason: string}[]} 按相关度降序、同分按名字字典序升序的候选
 */
export function searchTools(catalog, query, options) {
  if (!Array.isArray(catalog)) return [];
  if (typeof query !== 'string') return [];

  const trimmed = query.trim();
  if (!trimmed) return [];

  // 目录里夹了一条 null：按「这份目录不可信」处理，整体返回空数组（不抛错）。
  for (const entry of catalog) {
    if (entry === null || entry === undefined) return [];
  }

  const queryLower = trimmed.toLowerCase();
  const queryTokens = new Set(tokenize(trimmed));

  const scored = [];
  for (const entry of catalog) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.name !== 'string' || !entry.name.trim()) continue;
    const hit = scoreEntry(entry, queryLower, queryTokens);
    if (hit.score <= 0) continue;
    scored.push({ name: entry.name, score: hit.score, reason: hit.reason });
  }

  // 确定性排序：分数降序，同分按名字字典序升序。
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.name === b.name) return 0;
    return a.name < b.name ? -1 : 1;
  });

  const limit = clampLimit(options && typeof options === 'object' ? options.limit : undefined);
  return scored.slice(0, limit);
}
