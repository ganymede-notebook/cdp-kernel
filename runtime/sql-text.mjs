// @ts-self-types="./sql-text.d.mts"
// Where SQL's code ends and its text and comments begin, as DuckDB reads it:
// for the %%sql cell (src/magic-cell.ts), which finds its ${...} values and
// splits statements, and for the browser target's parameters (sql.mjs).
// No imports: the kernel and every target load it.

// A character an unquoted name can go on with, so `a$b` opens no dollar quote.
// As DuckDB has it: any outside ASCII, but for the spaces it reads as ' '.
const WORD = /[\w$]|[^\0-\x7f\xa0\u2000-\u200b\u202f\u205f\u3000\ufeff]/u;
// A dollar quote's tag takes any character outside ASCII, those spaces too.
const DOLLAR_QUOTE = /\$(?:[a-z_\x80-\u{10ffff}][\w\x80-\u{10ffff}]*)?\$/iuy;

/** From the quote at `at` to past its closing one; a doubled quote is part of the text. */
function quoted(text, at, escapes) {
  const quote = text[at];
  for (let i = at + 1; i < text.length; i++) {
    if (escapes && text[i] === "\\") i++;
    else if (text[i] === quote) {
      if (text[i + 1] === quote) i++;
      else return { kind: "quoted", start: at, end: i + 1, from: at + 1, to: i, closed: true };
    }
  }
  return { kind: "quoted", start: at, end: text.length, from: at + 1, to: text.length, closed: false };
}

/** A block comment, which may hold others. */
function blockComment(text, at) {
  let depth = 1;
  let i = at + 2;
  while (i < text.length && depth > 0) {
    if (text.startsWith("/*", i)) {
      depth++;
      i += 2;
    } else if (text.startsWith("*/", i)) {
      depth--;
      i += 2;
    } else i++;
  }
  return { kind: "comment", start: at, end: i, from: at + 2, to: depth === 0 ? i - 2 : i, closed: depth === 0 };
}

/** `${` to its `}`, past any strings between, as in `${o["}"]}`. */
function value(text, at) {
  let depth = 1;
  for (let i = at + 2; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'") {
      for (i++; i < text.length && text[i] !== c; i++) {
        if (text[i] === "\\") i++;
      }
    } else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return { kind: "value", start: at, end: i + 1, from: at + 2, to: i, closed: true };
  }
  return { kind: "value", start: at, end: text.length, from: at + 2, to: text.length, closed: false };
}

/**
 * The text as a run of regions, in order and with nothing between them:
 * "code", "comment", "quoted" (a string, a quoted name or a dollar-quoted
 * string) and, with `values`, "value" (a `${...}` in code). `from` and `to`
 * bound what is inside the delimiters.
 */
export function sqlRegions(text, { values = false } = {}) {
  const regions = [];
  /** Where the current run of code began. */
  let code = 0;
  const flush = (to) => {
    if (to > code) regions.push({ kind: "code", start: code, end: to, from: code, to, closed: true });
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    let region = null;
    if (c === "'" || c === '"') {
      const escapes = c === "'" && /[eE]/.test(text[i - 1] ?? "") && !WORD.test(text[i - 2] ?? "");
      region = quoted(text, i, escapes);
    } else if (c === "-" && text[i + 1] === "-") {
      let end = i + 2;
      while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end++;
      region = { kind: "comment", start: i, end, from: i + 2, to: end, closed: true };
    } else if (c === "/" && text[i + 1] === "*") {
      region = blockComment(text, i);
    } else if (values && c === "$" && text[i + 1] === "{") {
      region = value(text, i);
    } else if (c === "$" && !(i > code && WORD.test(text[i - 1]))) {
      DOLLAR_QUOTE.lastIndex = i;
      const tag = DOLLAR_QUOTE.exec(text)?.[0];
      if (tag !== undefined) {
        const at = text.indexOf(tag, i + tag.length);
        const to = at === -1 ? text.length : at;
        region = { kind: "quoted", start: i, end: at === -1 ? text.length : at + tag.length, from: i + tag.length, to, closed: at !== -1 };
      }
    }
    if (region === null) continue;
    flush(i);
    regions.push(region);
    code = region.end;
    i = region.end - 1;
  }
  flush(text.length);
  return regions;
}
