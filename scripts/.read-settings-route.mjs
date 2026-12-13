/**
 * 用本机 launch token 换 cookie，再打插件两条路由 —— 只读，确认页面数据源是否非空。
 * 用法: node .read-settings-route.mjs <baseUrlWithToken>
 */
const base = process.argv[2];
if (!base) { console.error('need base url with token'); process.exit(2); }
const u = new URL(base);
const token = u.searchParams.get('token') || '';

const res1 = await fetch(base, { redirect: 'manual' });
const cookies = res1.headers.getSetCookie ? res1.headers.getSetCookie() : [];
const jar = cookies.map((c) => c.split(';')[0]).join('; ');
console.log('token-exchange:', res1.status, 'cookies:', cookies.length, jar ? '' : '(none)');

const headers = { cookie: jar };
if (!jar && token) headers.authorization = `Bearer ${token}`;

for (const path of ['/dsh-tool-visibility/settings', '/dsh-tool-visibility/stats']) {
  const r = await fetch(new URL(path, u).toString(), { headers });
  const text = await r.text();
  let summary = text.slice(0, 400);
  try {
    const j = JSON.parse(text);
    summary = JSON.stringify({
      keys: Object.keys(j).slice(0, 20),
      tools: Array.isArray(j.tools) ? j.tools.length : typeof j.tools,
      hostToolNames: Array.isArray(j.hostToolNames) ? j.hostToolNames.length : typeof j.hostToolNames,
      restrictableNames: Array.isArray(j.restrictableNames) ? j.restrictableNames.length : typeof j.restrictableNames,
      ownership: j.ownership ? Object.keys(j.ownership) : null,
      stats: j.stats ? Object.keys(j.stats) : (Array.isArray(j.rows) ? `rows:${j.rows.length}` : typeof j.stats),
      config: j.config ? Object.keys(j.config) : null,
      error: j.error ?? null,
      reason: j.reason ?? null,
    });
  } catch { /* 非 JSON，保留原文片段 */ }
  console.log(path, '->', r.status, summary);
}
