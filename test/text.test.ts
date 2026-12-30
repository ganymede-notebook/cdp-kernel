import { test } from "node:test";
import assert from "node:assert/strict";
import { checkIsComplete, codePointToUtf16Index, exprAtCursor, inspectTarget, runStart, utf16ToCodePointIndex } from "../src/text.ts";

test("checkIsComplete: complete code", () => {
  for (const code of ["", "1 + 1", "foo(1, [2], { a: 3 })", "const s = 'a'; // c", "`a${1}b`"]) {
    assert.deepEqual(checkIsComplete(code), { status: "complete" }, code);
  }
});

test("checkIsComplete: open brackets are incomplete with indent", () => {
  for (const code of ["foo(", "[1,", "if (x) {", "f({ a: [1,"]) {
    assert.deepEqual(checkIsComplete(code), { status: "incomplete", indent: "  " }, code);
  }
});

test("checkIsComplete: mismatched or stray closers are invalid", () => {
  for (const code of ["(]", "{)", ")", "foo(1))", "[}"]) {
    assert.deepEqual(checkIsComplete(code), { status: "invalid" }, code);
  }
});

test("checkIsComplete: unterminated string, template, block comment", () => {
  for (const code of ["'abc", '"abc', "`abc", "/* abc"]) {
    assert.equal(checkIsComplete(code).status, "incomplete", code);
  }
});

test("checkIsComplete: brackets inside strings and comments are ignored", () => {
  for (const code of ["'('", '")]}"', "`{[(`", "// (((\n1", "/* ( [ { */ 1", "'a' + \"}\" + `)`"]) {
    assert.deepEqual(checkIsComplete(code), { status: "complete" }, code);
  }
});

test("checkIsComplete: escaped quotes do not end a string", () => {
  assert.deepEqual(checkIsComplete("'it\\'s'"), { status: "complete" });
  assert.deepEqual(checkIsComplete('"a\\"b"'), { status: "complete" });
  assert.equal(checkIsComplete("'it\\'s").status, "incomplete");
});

test("checkIsComplete: an escaped backtick does not end a template (#126)", () => {
  assert.deepEqual(checkIsComplete("`a\\`b`"), { status: "complete" });
  assert.equal(checkIsComplete("`a\\`").status, "incomplete");
});

test("checkIsComplete: quotes and brackets inside a regex literal are ignored (#126)", () => {
  for (const code of ['/"/.test(x)', "const r = /\\[/; r", "x.split(/[(]/)", "if (/'/.test(s)) f()", "return /}/"]) {
    assert.deepEqual(checkIsComplete(code), { status: "complete" }, code);
  }
  assert.deepEqual(checkIsComplete("const r = /\\[/; [1"), { status: "incomplete", indent: "  " });
});

test("checkIsComplete: division is not a regex", () => {
  for (const code of ["a / b / c", "(1) / 2 / (3)", "x[0] / y / '('"]) {
    assert.deepEqual(checkIsComplete(code), { status: "complete" }, code);
  }
  assert.deepEqual(checkIsComplete("a / (b"), { status: "incomplete", indent: "  " });
});

test("exprAtCursor picks the dotted expression before the cursor", () => {
  assert.equal(exprAtCursor("Math.fl", 7), "Math.fl");
  assert.equal(exprAtCursor("x = foo.bar.ba", 14), "foo.bar.ba");
  assert.equal(exprAtCursor("Math.floor(1)", 4), "Math");
  assert.equal(exprAtCursor("a + ", 4), "");
  assert.equal(exprAtCursor("$el._x", 6), "$el._x");
  assert.equal(exprAtCursor("", 0), "");
});

test("codepoint and utf16 conversions with astral characters", () => {
  const s = "a😀b😀c";
  // codepoints: a(0) 😀(1) b(2) 😀(3) c(4); utf16: 0,1,3,4,6
  const pairs: [number, number][] = [[0, 0], [1, 1], [2, 3], [3, 4], [4, 6], [5, 7]];
  for (const [cp, u16] of pairs) {
    assert.equal(codePointToUtf16Index(s, cp), u16, `cp ${cp}`);
    assert.equal(utf16ToCodePointIndex(s, u16), cp, `u16 ${u16}`);
  }
});

test("conversions are the identity for BMP text and clamp past the end", () => {
  assert.equal(codePointToUtf16Index("abc", 2), 2);
  assert.equal(utf16ToCodePointIndex("abc", 2), 2);
  assert.equal(codePointToUtf16Index("abc", 99), 3);
  assert.equal(utf16ToCodePointIndex("abc", 99), 3);
  assert.equal(codePointToUtf16Index("", 5), 0);
});

/** What `run` returns, which it must within 100 ms (#660). */
function quickly<T>(run: () => T): T {
  const start = performance.now();
  const result = run();
  const ms = performance.now() - start;
  assert.ok(ms < 100, `took ${ms.toFixed(0)} ms`);
  return result;
}

test("a long run of word characters before the cursor is not searched from each of them (#660)", () => {
  const run = "a1".repeat(40_000);
  const code = `const h = "${run}";\nMath.max`;
  assert.equal(quickly(() => inspectTarget(code, code.length)), "Math.max");
  assert.equal(quickly(() => inspectTarget(`${code}( `, code.length + 2)), "Math.max");
  assert.equal(quickly(() => exprAtCursor(code, code.length)), "Math.max");
  // At the end of the run itself.
  assert.equal(quickly(() => inspectTarget(run, run.length)), run);
  assert.equal(quickly(() => exprAtCursor(run, run.length)), run);
  // The "/" divides: is_complete reads the word before it.
  assert.deepEqual(quickly(() => checkIsComplete(`const h = "${run}";\nf(h.length / 2)`)), { status: "complete" });
});

// The patterns runStart replaced (#660), which the results must still match.
function oldExprAtCursor(code: string, cursor: number): string {
  const m = /[\w$.]+$/.exec(code.slice(0, cursor));
  return m ? m[0] : "";
}

function oldInspectTarget(code: string, cursor: number): string | null {
  let end = cursor;
  const before = code.slice(0, cursor);
  const call = /([\w$.]+)\(\s*$/.exec(before);
  if (call) end = cursor - (before.length - before.lastIndexOf("(", cursor));
  const head = /[\w$.]*$/.exec(code.slice(0, end))?.[0] ?? "";
  const tail = call ? "" : (/^[\w$]*/.exec(code.slice(end))?.[0] ?? "");
  const path = (head + tail).replace(/\.$/, "");
  return /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(path) ? path : null;
}

test("the names at the cursor are those the patterns over all the code before it found (#660)", () => {
  // \ud835 and \udcb3 are the halves of 𝒳, here each on its own too.
  const alphabet = ["a", "Z", "9", "$", "_", ".", "(", "(", ")", " ", "\n", "/", "é", "𝒳", "\u200d", "\ud835", "\udcb3"];
  let seed = 660;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  const classes = [[/[\w$]/, /[\w$]*$/], [/[$\p{ID_Continue}]/u, /[$\p{ID_Continue}]*$/u]];
  for (let i = 0; i < 4_000; i++) {
    const code = Array.from({ length: random(14) }, () => alphabet[random(alphabet.length)]).join("");
    // Past the end too.
    for (let cursor = 0; cursor <= code.length + 2; cursor++) {
      const at = `${JSON.stringify(code)} at ${cursor}`;
      assert.equal(inspectTarget(code, cursor), oldInspectTarget(code, cursor), at);
      assert.equal(exprAtCursor(code, cursor), oldExprAtCursor(code, cursor), at);
      for (const [char, pattern] of classes) {
        assert.equal(code.slice(runStart(code, cursor, char), cursor), pattern.exec(code.slice(0, cursor))![0], at);
      }
    }
  }
});
