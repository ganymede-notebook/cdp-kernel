// One case for each thing an interrupt on Node or Deno checks before it
// terminates, and for what it puts right afterwards (#647). Most replace a
// part of the runtime's shim, so that the case doesn't depend on timing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bounded, hasDeno, interrupt, launch, sleep } from "./interrupt-harness.ts";

const BUSY = (ms: number) => `for (const end = performance.now() + ${ms}; performance.now() < end;);`;

for (const runtime of ["node", "deno"] as const) {
  const skip = runtime === "deno" && !hasDeno && "deno not on PATH";
  /** Cell code that writes the held marker for question `n`, as holdFor() does. */
  const marker = (n: string) =>
    runtime === "node"
      ? `process.stderr.write("\\x1b[cdpk:" + ${n} + "h]\\x1b")`
      : `Deno.stderr.writeSync(new TextEncoder().encode("\\x1b[cdpk:" + ${n} + "h]\\x1b"))`;

  test(`${runtime}: a debugger statement pauses again after an interrupt`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    let pauses = 0;
    await k.target.debug.send("Debugger.enable");
    k.target.debug.on("Debugger.paused", () => {
      pauses++;
      k.target.debug.send("Debugger.resume").catch(() => {
        // The runtime is gone, which the test sees.
      });
    });
    const { reply } = await k.start(`console.log("in"); for (;;);`, "in");
    await interrupt(k.target, reply, "the loop");
    await k.value("debugger; 0");
    assert.equal(pauses, 1);
  });

  test(`${runtime}: an interrupt whose runtime ends under it doesn't fail`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(
      `const { default: process } = await import("node:process");
      __cdpk.interrupting = () => process.kill(process.pid, "SIGKILL"); console.log("in"); for (;;);`,
      "in",
    );
    const rejected = assert.rejects(reply);
    await bounded(k.target.interrupt(), "the interrupt");
    await bounded(rejected, "the cell");
  });

  test(`${runtime}: an interrupt stops asking once what it was to stop has ended`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(
      `__cdpk.interrupting = () => "runtime"; console.log("in"); await new Promise((r) => setTimeout(r, 100));
      ({ async [Symbol.for("Jupyter.display")]() {
        // After a timer: the inspector reads nothing inside its own call.
        await new Promise((r) => setTimeout(r, 1));
        ${BUSY(3000)} return { "text/plain": "value" }; } })`,
      "in",
    );
    const interrupting = k.target.interrupt();
    const res = await bounded(reply, "the cell");
    // The kernel's own call, still running when the host would terminate
    // whatever the answer: it is neither terminated nor abandoned.
    const formatted = k.target.format(res.result);
    await bounded(interrupting, "the interrupt");
    assert.equal((await bounded(formatted, "its value"))["text/plain"], "value");
  });

  test(`${runtime}: a held marker read after the cell has ended terminates nothing`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(
      `__cdpk.interrupting = (n) => { globalThis.question ??= n; return "sending"; };
      console.log("in");
      while (globalThis.question === undefined) await new Promise((r) => setTimeout(r, 2));
      setTimeout(() => { ${marker("question")}; ${BUSY(300)} globalThis.survived = true; }, 40);`,
      "in",
    );
    const interrupting = k.target.interrupt();
    await bounded(reply, "the cell");
    await bounded(interrupting, "the interrupt");
    await sleep(500);
    assert.equal(await k.value("globalThis.survived"), true);
  });

  test(`${runtime}: a cell sent after an interrupt with nothing to stop runs to its end`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value("0");
    const interrupting = k.target.interrupt();
    const next = k.value(`${BUSY(3000)} "value"`);
    await bounded(interrupting, "the interrupt");
    assert.equal(await next, "value");
  });

  test(`${runtime}: an interrupt waits for a send() to finish`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // As send() does: says "sending", and holds for that question a moment later.
    const { reply } = await k.start(
      `globalThis.asked = 0; let question;
      __cdpk.interrupting = (n) => { asked++; question ??= n; return "sending"; };
      console.log("in");
      while (question === undefined);
      ${BUSY(30)}
      ${marker("question")};
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      for (;;);`,
      "in",
    );
    await interrupt(k.target, reply, "the loop");
    assert.ok(Number(await k.value("asked")) <= 3, "asked again and again");
  });

  // Through send() itself: the cell is busy between its two writes.
  test(`${runtime}: an interrupt during a send() lands right after it`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(
      `const includes = String.prototype.includes;
      String.prototype.includes = function (...args) {
        if (this.startsWith('{"barrier"')) {
          String.prototype.includes = includes;
          console.log("in");
          ${BUSY(100)}
        }
        return includes.apply(this, args);
      };
      ganymede.display({ "text/plain": "x" }, { raw: true });
      globalThis.after = true;
      for (;;);`,
      "in",
    );
    await interrupt(k.target, reply, "the send");
    await bounded(k.target.flush(), "flush");
    assert.equal(k.messages.length, 1, "the message was cut off");
    assert.equal(await k.value("globalThis.after"), undefined, "the cell ran on after the send");
  });

  // Right after the first "idle" answer the event loop may simply not have
  // turned yet: that doesn't make it a loop of microtasks.
  test(`${runtime}: two "idle" answers close together stay "idle"`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // As if only just asked, however slow the machine.
    const since = Date.now() + 1e7;
    const answers = await Promise.all(Array.from({ length: 20 }, () =>
      k.target.debug.send("Runtime.evaluate", {
        expression: `__cdpk.interrupting(0, 0, ${since}, 0)`,
        returnByValue: true,
      })));
    assert.deepEqual(answers.map((a) => (a.result as { value: unknown }).value), Array(20).fill("idle"));
  });

  // As when a cell has filled the stack: the question itself fails.
  test(`${runtime}: an interrupt whose question fails still terminates`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(
      `__cdpk.interrupting = () => { const loop = {}; loop.loop = loop; return loop; }; console.log("in"); for (;;);`,
      "in",
    );
    await interrupt(k.target, reply, "the loop");
    assert.equal(await k.value("1 + 1"), 2);
  });

  // The first interrupt's check for having survived ends after the second has
  // terminated: the runtime's exit is still the second's doing.
  test(`${runtime}: an earlier termination's check doesn't clear a later one`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`let checks = 0;
      __cdpk.turned = () => checks++ === 0 ? new Promise((r) => setTimeout(r, 1000, true)) : false; 0`);
    for (const which of ["first", "second"]) {
      const { reply } = await k.start(`console.log("in"); for (;;);`, "in");
      await interrupt(k.target, reply, which);
    }
    k.evaluate(`const { default: process } = await import("node:process");
      await new Promise((r) => setTimeout(r, 1500)); process.exit(3)`).catch(() => {
      // The runtime ends under it.
    });
    await k.until(() => k.exits.length > 0, "the runtime's exit");
    assert.equal(k.exits[0]![2], "interrupt");
  });

  // The held marker ends no line: the notice after it is still one.
  test(`${runtime}: an exit after an interrupt shows no inspector notice`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(`console.log("in"); for (;;);`, "in");
    await interrupt(k.target, reply, "the loop");
    k.evaluate(`const { default: process } = await import("node:process"); process.exit(3)`).catch(() => {
      // The runtime ends under it.
    });
    await k.until(() => k.exits.length > 0, "the runtime's exit");
    await sleep(100);
    assert.doesNotMatch(k.output.stderr, /debugger/);
  });

  test(`${runtime}: a termination that ends the check for having survived it is checked again`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`const turned = __cdpk.turned; globalThis.checks = 0;
      __cdpk.turned = () => (checks++ === 0 ? false : turned()); 0`);
    const { reply } = await k.start(`console.log("in"); for (;;);`, "in");
    await interrupt(k.target, reply, "the loop");
    // Time for the second check, and its answer.
    for (let i = 0; i < 100 && Number(await k.value("checks")) < 2; i++) await sleep(10);
    await sleep(200);
    k.evaluate(`const { default: process } = await import("node:process"); process.exit(3)`).catch(() => {
      // The runtime ends under it.
    });
    await k.until(() => k.exits.length > 0, "the runtime's exit");
    assert.deepEqual(k.exits, [[3]]);
  });
}

// A termination inside a stream's write leaves it busy for good, and every
// later write queued behind that one.
test("node: an interrupt inside the stream's write doesn't stop later output", async (t) => {
  const k = await launch(t, "node");
  // Only Node's own write gets as far as _write.
  const { reply } = await k.start(
    `const write = process.stdout._write;
    console.log("in");
    process.stdout._write = function () { process.stdout._write = write; for (;;); };
    for (;;) console.log("tick");`,
    "in",
  );
  await sleep(50);
  await interrupt(k.target, reply, "the loop");
  k.output.stdout = "";
  await k.value(`console.log("next"); 0`);
  await bounded(k.target.flush(), "flush");
  assert.match(k.output.stdout, /next/);
});
