// 本地声明语言的词法分析器。
// 注释：// 行注释与 /* 块注释 */；字符串仅支持双引号；数字为整数或小数。

const TWO_CHAR = new Set(['->', '==', '!=']);
const ONE_CHAR = new Set('{}()<>,;:.=@+-*/[]');

export class LexError extends Error {}

export function tokenize(source) {
  const tokens = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const push = (type, value) => tokens.push({ type, value, line, col });

  while (i < source.length) {
    const c = source[i];

    if (c === '\n') { i++; line++; col = 1; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; col++; continue; }

    // 注释
    if (c === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      i += 2; col += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') { line++; col = 1; } else col++;
        i++;
      }
      if (i >= source.length) throw new LexError('块注释未闭合');
      i += 2; col += 2;
      continue;
    }

    // 数字
    if (/[0-9]/.test(c)) {
      const start = i;
      while (i < source.length && /[0-9.]/.test(source[i])) i++;
      push('num', Number(source.slice(start, i)));
      col += i - start;
      continue;
    }

    // 字符串
    if (c === '"') {
      const start = i;
      i++; col++;
      let text = '';
      while (i < source.length && source[i] !== '"') {
        if (source[i] === '\\') { text += source[i + 1]; i += 2; col += 2; }
        else { text += source[i]; i++; col++; }
      }
      if (i >= source.length) throw new LexError(`字符串未闭合 (${line}:${col})`);
      i++; col++;
      push('str', text);
      void start;
      continue;
    }

    // 标识符
    if (/[A-Za-z_]/.test(c)) {
      const start = i;
      while (i < source.length && /[A-Za-z0-9_]/.test(source[i])) i++;
      push('ident', source.slice(start, i));
      col += i - start;
      continue;
    }

    // 标点
    const two = source.slice(i, i + 2);
    if (TWO_CHAR.has(two)) { push('punct', two); i += 2; col += 2; continue; }
    if (ONE_CHAR.has(c)) { push('punct', c); i++; col++; continue; }

    throw new LexError(`无法识别的字符 ${JSON.stringify(c)} (${line}:${col})`);
  }

  tokens.push({ type: 'eof', value: '', line, col });
  return tokens;
}
