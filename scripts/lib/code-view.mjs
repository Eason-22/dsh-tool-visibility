/**
 * scripts/lib/code-view.mjs —— 静态守卫用的「只看代码」视图。
 *
 * 为什么要有它：注释 / 字符串 / 模板 / 正则字面量里的字样不是可执行代码。
 * 例：t5 插入的样板注释写着「之后 os.tmpdir()/mkdtemp 都落在本根的 os-temp 里」，
 * 若直接在整份源码文本上跑正则，这段注释会白送一个「用了临时目录」的证据。
 *
 * toCodeOnly(source) 把注释与各类字面量的内容替换成空格（保留 \r / \n 与每个字符的偏移），
 * 因此可以按偏移/行号在原源码里定位命中。仅用于静态判定，不改变任何运行行为。
 *
 * @param {string} source
 * @returns {string}
 */
export function toCodeOnly(source) {
  const text = String(source ?? '');
  const out = Array.from({ length: text.length }, () => '');
  const blank = (ch) => (ch === '\n' || ch === '\r' ? ch : ' ');
  let i = 0;
  const n = text.length;
  let lastSig = '';
  let lastWord = '';

  const regexAllowedAfterKeyword = new Set([
    'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'else', 'do', 'yield', 'await',
  ]);

  const consumeQuoted = (quote) => {
    out[i] = blank(text[i]);
    i += 1;
    while (i < n) {
      const ch = text[i];
      if (ch === '\\') {
        out[i] = blank(ch);
        i += 1;
        if (i < n) {
          out[i] = blank(text[i]);
          i += 1;
        }
        continue;
      }
      if (ch === quote) {
        out[i] = blank(ch);
        i += 1;
        return;
      }
      if (ch === '\n' || ch === '\r') {
        // 未闭合的引号不越行：留下换行给后续状态机，避免吞掉整份文件。
        return;
      }
      out[i] = blank(ch);
      i += 1;
    }
  };

  const consumeTemplate = () => {
    out[i] = blank(text[i]);
    i += 1;
    while (i < n) {
      const ch = text[i];
      if (ch === '\\') {
        out[i] = blank(ch);
        i += 1;
        if (i < n) {
          out[i] = blank(text[i]);
          i += 1;
        }
        continue;
      }
      if (ch === '`') {
        out[i] = blank(ch);
        i += 1;
        return;
      }
      out[i] = blank(ch);
      i += 1;
    }
  };

  const consumeRegex = () => {
    out[i] = blank(text[i]);
    i += 1;
    let inClass = false;
    while (i < n) {
      const ch = text[i];
      if (ch === '\\') {
        out[i] = blank(ch);
        i += 1;
        if (i < n) {
          out[i] = blank(text[i]);
          i += 1;
        }
        continue;
      }
      if (ch === '\n' || ch === '\r') return;
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) {
        out[i] = blank(ch);
        i += 1;
        // 正则 flags
        while (i < n && /[a-z]/i.test(text[i])) {
          out[i] = blank(text[i]);
          i += 1;
        }
        return;
      }
      out[i] = blank(ch);
      i += 1;
    }
  };

  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];

    if (ch === '/' && next === '/') {
      while (i < n && text[i] !== '\n' && text[i] !== '\r') {
        out[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
        out[i] = blank(text[i]);
        i += 1;
      }
      if (i < n) {
        out[i] = ' ';
        if (i + 1 < n) out[i + 1] = ' ';
        i += 2;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      consumeQuoted(ch);
      lastSig = ch;
      lastWord = '';
      continue;
    }
    if (ch === '`') {
      consumeTemplate();
      lastSig = '`';
      lastWord = '';
      continue;
    }
    if (ch === '/') {
      const regexAllowed = lastSig === '' || '([{:;,=!&|?+-*%^~<>'.includes(lastSig) || regexAllowedAfterKeyword.has(lastWord);
      if (regexAllowed) {
        consumeRegex();
        lastSig = '/';
        lastWord = '';
        continue;
      }
    }

    out[i] = ch;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      lastWord += ch;
    } else if (!/\s/.test(ch)) {
      lastWord = '';
    }
    if (!/\s/.test(ch)) lastSig = ch;
    i += 1;
  }

  return out.join('');
}
