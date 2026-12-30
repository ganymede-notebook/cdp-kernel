// How an interrupt on Node or Deno asks what runs, and what it abandons
// (#647). Most cases call the runtime's shim, or replace a part of it, so
// that they don't depend on timing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Interrupted } from "../src/target.ts";
import { bounded, hasDeno, interrupt, launch, sleep } from "./interrupt-harness.ts";

const BUSY = (ms: number) => `for (const end = performance.now() + ${ms}; performance.now() < end;);`;

/** Far enough ahead that the target takes the interrupt as only just asked. */
const LATER = () => Date.now() + 1e7;

for (const runtime of ["node", "deno"] as const) {
  const skip = runtime === "deno" && !hasDeno && "deno not on PATH";
  /** Cell code that writes the held marker for question `n`, as holdFor() does. */
  const marker = (n: string) =>
    runtime === "node"
      ? `process.stderr.write("\\x1b[cdpk:" + ${n} + "h]\\x1b")`
      : `Deno.stderr.writeSync(new TextEncoder().encode("\\x1b[cdpk:" + ${n} + "h]\\x1b"))`;

  test(`${runtime}: "idle" answers count only in a row`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(
      `let asked = 0; __cdpk.interrupting = () => (asked++ % 2 ? "runtime" : "idle"); console.log("in"); for (;;);`,
      "in",
    );
    await interrupt(k.target, reply, "the loop");
    assert.equal(await k.value("1 + 1"), 2);
  });

  // The cell ends by itself during the interrupt, and the termination is of
  // the kernel's call that formats its result, sent after the interrupt began.
  test(`${runtime}: an interrupt abandons a later call that it terminates`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`jupyter.comm.registerTarget("t", async () => {
      console.log("handling"); await new Promise((resolve) => (globalThis.release = resolve));
    }); 0`);
    k.output.stdout = "";
    const handled = assert.rejects(
      k.target.dispatchComm("comm_open", { comm_id: "c", target_name: "t", data: {} }, {}, []),
      Interrupted,
    );
    await k.until(() => k.output.stdout.includes("handling"), "the handler");
    // Held off until the result is being formatted.
    const { reply } = await k.start(
      `const ask = __cdpk.interrupting;
      __cdpk.interrupting = (...args) => (globalThis.formatting ? ask(...args) : "runtime");
      console.log("in"); await new Promise((r) => setTimeout(r, 100));
      ({ async [Symbol.for("Jupyter.display")]() {
        await new Promise((r) => setTimeout(r, 1));
        globalThis.formatting = true; ${BUSY(1500)} return { "text/plain": "value" }; } })`,
      "in",
    );
    const interrupting = k.target.interrupt();
    const res = await bounded(reply, "the cell");
    const formatted = assert.rejects(k.target.format(res.result), Interrupted);
    await bounded(interrupting, "the interrupt");
    await bounded(formatted, "its value");
    await bounded(handled, "the handler");
    assert.equal(await k.value("1 + 1"), 2);
  });

  // With nothing unsettled when interrupt() was called, as for a runaway
  // $display of a cell that has ended.
  test(`${runtime}: an interrupt terminates the formatting of an ended cell's result`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const res = await k.evaluate(`({ async [Symbol.for("Jupyter.display")]() {
      await new Promise((r) => setTimeout(r, 1));
      console.log("in"); for (;;); } })`);
    k.output.stdout = "";
    const formatted = assert.rejects(k.target.format(res.result), Interrupted);
    await k.until(() => k.output.stdout.includes("in"), "the formatting");
    await bounded(k.target.interrupt(), "the interrupt");
    await bounded(formatted, "its value");
    assert.equal(await k.value("1 + 1"), 2);
  });

  // No frames of the question's own: "idle" or "held", by whether the event
  // loop has turned lately.
  test(`${runtime}: "idle" becomes "held" only while the event loop doesn't turn`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const ask = (since: number) => `__cdpk.interrupting(0, 0, ${since}, 0)`;
    const twice = (first: number, second: number) =>
      `var a = ${ask(first)}; for (const end = Date.now() + 20; Date.now() < end;); a + " " + ${ask(second)}`;
    // Asked again when it lands in the runtime's own code, such as the end of
    // its start: the answer is then "runtime", as it should be.
    const answer = async (expression: string) => {
      for (;;) {
        const res = await k.target.debug.send("Runtime.evaluate", { expression, returnByValue: true, replMode: false });
        const { value } = res.result as { value: unknown };
        if (value !== "runtime runtime") return value;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    const since = LATER();
    // Twice close together: the loop may simply not have turned yet.
    assert.equal(await answer(`${ask(since)} + " " + ${ask(since)}`), "idle idle");
    await k.value("await new Promise((r) => setTimeout(r, 20)); 0");
    // The loop has turned since: armed again, and then found not to turn.
    assert.equal(await answer(twice(since, since)), "idle held");
    // Another interrupt arms its own.
    assert.equal(await answer(twice(since + 1, since + 2)), "idle idle");
  });

  // From a toJSON that send() calls: the innermost code with a line, below the
  // question, is the kernel's.
  test(`${runtime}: the question finds the kernel's code, whatever Error is set to`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const answer = async () => {
      const sent = k.messages.length;
      await k.value(`ganymede.display({ "text/plain": {
        toJSON: __cdpk.interrupting.bind(null, 0, 0, ${LATER()}, 0) } }, { raw: true }); 0`);
      await bounded(k.target.flush(), "flush");
      assert.equal(k.messages.length, sent + 1);
      const { content } = k.messages.at(-1) as unknown as { content: { data: Record<string, unknown> } };
      return content.data["text/plain"];
    };
    assert.equal(await answer(), "runtime");
    // No frames at all would read as "idle".
    await k.value("Error.stackTraceLimit = 0");
    assert.equal(await answer(), "runtime");
    // No array of frames.
    await k.value(`Object.defineProperty(Error, "prepareStackTrace", { get: () => undefined, set() {} }); 0`);
    assert.equal(await answer(), "runtime");
  });

  test(`${runtime}: a cell that replaces setImmediate and setTimeout runs, and is interrupted`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value("globalThis.setImmediate = globalThis.setTimeout = () => {}; 0");
    assert.equal(await k.value("1 + 1"), 2);
    // The event loop is still seen to turn: "idle", then "idle" again.
    const ask = `__cdpk.interrupting(0, 0, ${LATER()}, 0)`;
    const answer = async () =>
      ((await k.target.debug.send("Runtime.evaluate", { expression: ask, returnByValue: true })).result as { value: unknown }).value;
    // The last cell's reply can arrive before the runtime is done with it (#670).
    let first = await answer();
    for (let tries = 0; first === "runtime" && tries < 1_000; tries++) first = await answer();
    assert.equal(first, "idle");
    await sleep(30);
    assert.equal(await answer(), "idle");
    for (const code of [`for (;;);`, `await new Promise((resolve) => (globalThis.release = resolve));`]) {
      const { reply } = await k.start(`console.log("in"); ${code}`, "in");
      await interrupt(k.target, reply, code);
      assert.equal(await k.value("1 + 1"), 2);
    }
    assert.deepEqual(k.exits, []);
  });

  test(`${runtime}: a held marker for another question terminates nothing`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(
      `__cdpk.interrupting = (n) => { ${marker("(n - 1)")}; return "runtime"; };
      console.log("in"); ${BUSY(300)} "value"`,
      "in",
    );
    const interrupting = k.target.interrupt();
    assert.equal((await bounded(reply, "the cell")).result.value, "value");
    await bounded(interrupting, "the interrupt");
  });

  // A send() that was asked holds once, at its end; later ones don't.
  test(`${runtime}: a send() holds only for the question that found it`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const ms = await k.value(`const includes = String.prototype.includes;
      String.prototype.includes = function (...args) {
        if (this.startsWith('{"barrier"')) {
          String.prototype.includes = includes;
          __cdpk.interrupting(1e9, 0, 0, 0);
        }
        return includes.apply(this, args);
      };
      const show = () => ganymede.display({ "text/plain": "x" }, { raw: true });
      show();
      const at = performance.now();
      for (let i = 0; i < 40; i++) show();
      performance.now() - at`);
    // 25 ms each, if they did.
    assert.ok(Number(ms) < 500, `40 displays took ${ms} ms`);
  });
}

// Set only while the runtime looks up a deprecated binding.
test("node: deprecation warnings stay on", async (t) => {
  const k = await launch(t, "node");
  assert.equal(await k.value(`const { default: process } = await import("node:process"); !!process.noDeprecation`), false);
});
