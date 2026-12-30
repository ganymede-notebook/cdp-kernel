// Text helpers for is_complete and complete requests.
//
// Ported from Deno's cli/js/jupyter_kernel.js (v2.9.6), which is
// Copyright 2018-2026 the Deno authors, MIT license.

export type IsCompleteReply =
  | { status: "complete" }
  | { status: "incomplete"; indent: string }
  | { status: "invalid" };

// Keywords after which a `/` starts a regex literal rather than dividing.
const REGEX_AFTER_WORD = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw",
  "case", "do", "else", "yield", "await",
]);

/**
 * Where the run of characters matching `char`, a one-character class without
 * the g or y flag, that ends at `end` starts; `end` (at most the code's
 * length) when there is none. It goes by code point, for classes such as
 * \p{ID_Continue}; half of a pair that `end` splits counts alone.
 *
 * It costs the length of the run. A pattern such as /[\w$]*$/ run on the code
 * before the cursor tries again from each character of every run, which takes
 * seconds on a long pasted string (#660).
 */
export function runStart(code: string, end: number, char: RegExp): number {
  let start = Math.min(end, code.length);
  while (start > 0) {
    let from = start - 1;
    if (from > 0 && /^[\ud800-\udbff][\udc00-\udfff]$/.test(code.slice(from - 1, start))) from--;
    if (!char.test(code.slice(from, start))) break;
    start = from;
  }
  return start;
}

/** Where the "(" is when "(" and any whitespace come right before `cursor`, as in "add(|"; else -1. */
export function openParenBefore(code: string, cursor: number): number {
  const paren = runStart(code, cursor, /\s/) - 1;
  return code[paren] === "(" ? paren : -1;
}

/**
 * Whether a `/` at `i` (not starting a comment) begins a regex literal: the
 * usual heuristic, true unless the previous token can end an operand (a
 * name, number, closing bracket or string). It can't tell `a++ / b` or a
 * block's `} /re/` apart; those are rare enough in a console.
 */
function startsRegex(code: string, i: number): boolean {
  let j = i - 1;
  while (j >= 0 && /\s/.test(code[j])) j--;
  if (j < 0) return true;
  const prev = code[j];
  if (/[\w$]/.test(prev)) {
    const word = code.slice(runStart(code, j + 1, /[\w$]/), j + 1);
    return REGEX_AFTER_WORD.has(word);
  }
  return !/[)\]}'"`]/.test(prev);
}

/** The index just past a regex literal starting at `i`, or -1 if it doesn't end on its line. */
function regexEnd(code: string, i: number): number {
  let inClass = false;
  for (let j = i + 1; j < code.length; j++) {
    const c = code[j];
    if (c === "\n") return -1;
    if (c === "\\") j++;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) return j + 1;
  }
  return -1;
}

/**
 * Bracket/quote/comment scanner deciding whether a cell is finished. Regex
 * literals are recognised heuristically (see startsRegex), and a template's
 * `${...}` is skipped like the rest of the template.
 */
export function checkIsComplete(code: string): IsCompleteReply {
  const stack: string[] = [];
  const closers: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "/" && code[i + 1] === "/") {
      while (i < code.length && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end === -1) return { status: "incomplete", indent: "" };
      i = end + 2;
      continue;
    }
    if (ch === "/" && startsRegex(code, i)) {
      const end = regexEnd(code, i);
      if (end !== -1) {
        i = end;
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      i++;
      let closed = false;
      while (i < code.length) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i++] === ch) {
          closed = true;
          break;
        }
      }
      if (!closed) return { status: "incomplete", indent: "" };
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") stack.push(ch);
    else if (ch in closers && stack.pop() !== closers[ch]) return { status: "invalid" };
    i++;
  }
  return stack.length === 0 ? { status: "complete" } : { status: "incomplete", indent: "  " };
}

/** The dotted expression ending at the cursor, e.g. "Math.fl". */
export function exprAtCursor(code: string, cursor: number): string {
  return code.slice(runStart(code, cursor, /[\w$.]/), cursor);
}

/**
 * The dotted name an inspect_request means (#10): the one the cursor is in
 * or just after, or, right after "name(" while typing a call, that callee.
 * Null when it isn't a plain path; nothing else is evaluated.
 */
export function inspectTarget(code: string, cursor: number): string | null {
  let end = cursor;
  // Inside a call's parentheses with nothing typed yet: "add(|".
  const paren = openParenBefore(code, cursor);
  const call = paren !== -1 && runStart(code, paren, /[\w$.]/) < paren;
  // A cursor past the end of the code stays as far past the "(".
  if (call) end = cursor - (Math.min(cursor, code.length) - paren);
  const head = code.slice(runStart(code, end, /[\w$.]/), end);
  const tail = call ? "" : (/^[\w$]*/.exec(code.slice(end))?.[0] ?? "");
  const path = (head + tail).replace(/\.$/, "");
  return /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(path) ? path : null;
}

// Jupyter measures cursor_pos in Unicode codepoints; JS strings index UTF-16
// code units (denoland/deno#22771).
export function codePointToUtf16Index(str: string, cpOffset: number): number {
  let utf16 = 0;
  for (let cp = 0; cp < cpOffset && utf16 < str.length; cp++) {
    utf16 += (str.codePointAt(utf16) ?? 0) > 0xffff ? 2 : 1;
  }
  return utf16;
}

export function utf16ToCodePointIndex(str: string, utf16Offset: number): number {
  let cp = 0;
  for (let utf16 = 0; utf16 < utf16Offset && utf16 < str.length; cp++) {
    utf16 += (str.codePointAt(utf16) ?? 0) > 0xffff ? 2 : 1;
  }
  return cp;
}
