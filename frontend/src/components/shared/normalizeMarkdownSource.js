/**
 * Converts only paired TeX math delimiters and clearly escaped Markdown syntax.
 * Code spans/fences are protected so examples remain literal. LaTeX commands,
 * HTML references and unrelated backslashes are intentionally left untouched.
 */
export default function normalizeMarkdownSource(source) {
  if (typeof source !== "string") return "";

  const protectedParts = [];
  let tokenPrefix = "SMARTPAL_PROTECTED_CODE_";
  while (source.includes(tokenPrefix)) tokenPrefix = `_${tokenPrefix}`;
  const protectCode = (text) =>
    text.replace(/((?:^|\n)[ \t]*)(`{3,}|~{3,})[\s\S]*?(?:\2|$)|(`+)[^\n]*?\3/g, (code) => {
      const token = `${tokenPrefix}${protectedParts.length}_TOKEN`;
      protectedParts.push([token, code]);
      return token;
    });

  let text = protectCode(source);

  // Repair common escaped delimiters only when they form a complete construct.
  text = text.replace(/(^|\n)([ \t]*)\\(#{1,6}[ \t]+[^\n]+)/g, "$1$2$3");
  text = text.replace(/\\\*\\\*([^\n]+?)\\\*\\\*/g, "**$1**");

  // An escaped-pipe table is unescaped only when it has a valid GFM separator
  // row and at least one data row, avoiding changes to ordinary prose.
  const lines = text.split("\n");
  for (let i = 0; i + 1 < lines.length; i += 1) {
    const separator = lines[i + 1].replace(/\\\|/g, "|");
    if (
      /\\\|/.test(lines[i]) &&
      /\|\s*:?-{1,}:?\s*\|/.test(separator) &&
      /\\\|/.test(lines[i + 2] || "")
    ) {
      let end = i + 2;
      while (end < lines.length && /\\\|/.test(lines[end])) end += 1;
      for (let row = i; row < end; row += 1) {
        lines[row] = lines[row].replace(/\\\|/g, "|");
      }
      i = end - 1;
    }
  }
  text = lines.join("\n");

  // remark-math accepts dollar delimiters. Convert only matched TeX wrappers,
  // leaving commands inside the expression (for example \\Theta) intact.
  text = text.replace(/((?:\\){1,2})\(([\s\S]+?)((?:\\){1,2})\)/g, (match, open, math, close) =>
    open.length === close.length ? `$${math}$` : match
  );
  text = text.replace(
    /((?:\\){1,2})\[([\s\S]+?)((?:\\){1,2})\]/g,
    (match, open, math, close, offset, whole) => {
      if (open.length !== close.length) return match;
      const before = whole.slice(0, offset).split("\n").pop().trim();
      const after = whole.slice(offset + match.length).split("\n")[0].trim();
      return before || after ? `$${math}$` : `$$\n${math}\n$$`;
    }
  );

  return protectedParts.reduce(
    (result, [token, code]) => result.replace(token, code),
    text
  );
}
