// A cell or comm handler sent while an interrupt on Node or Deno is in flight
// or queued waits for it, so that no termination lands in the newer code
// (#647).
import { test } from "node:test";
import assert from "node:assert/strict";
import { CdpSession } from "../src/cdp.ts";
import { Interrupted } from "../src/target.ts";
import { bounded, hasDeno, interrupt, launch, sleep } from "./interrupt-harness.ts";

const BUSY = (ms: number) => `for (const end = performance.now() + ${ms}; performance.now() < end;);`;
// A cell that waits, with its promise's resolver kept so that V8 doesn't
// collect the promise.
const WAITS = `console.log("in"); await new Promise((resolve) => (globalThis.release = resolve));`;

for (const runtime of ["node", "deno"] as const) {
  const skip = runtime === "deno" && !hasDeno && "deno not on PATH";

  async function withTarget(t: Parameters<typeof launch>[0]) {
    const k = await launch(t, runtime);
    let sent = 0;
    const comm = () =>
      k.target.dispatchComm("comm_open", { comm_id: `c${sent++}`, target_name: "t", data: {} }, {}, []);
    return { ...k, comm };
  }

  // The interrupt is still asking about a cell that only waits.
  test(`${runtime}: a comm handler sent while a waiting cell is interrupted completes`, { skip }, async (t) => {
    const k = await withTarget(t);
    await k.value(`jupyter.comm.registerTarget("t", () => {
      globalThis.signal = ganymede.signal; ${BUSY(700)} globalThis.done = true;
    }); 0`);
    for (const delay of [0, 2, 5]) {
      await k.value("globalThis.done = false; 0");
      const { reply } = await k.start(WAITS, "in");
      const rejected = assert.rejects(reply, Interrupted);
      const interrupting = k.target.interrupt();
      if (delay > 0) await sleep(delay);
      const handled = k.comm();
      await bounded(interrupting, "the interrupt");
      await rejected;
      assert.deepEqual(await bounded(handled, `the handler sent ${delay} ms later`), { handled: true });
      assert.equal(await k.value("`${done} ${signal.aborted}`"), "true false");
    }
  });

  test(`${runtime}: a cell sent while a waiting comm handler is interrupted keeps its signal`, { skip }, async (t) => {
    const k = await withTarget(t);
    await k.value(`jupyter.comm.registerTarget("t", async () => {
      globalThis.handlers = ganymede.signal; console.log("in");
      await new Promise((resolve) => (globalThis.release = resolve));
    }); 0`);
    k.output.stdout = "";
    const rejected = assert.rejects(k.comm(), Interrupted);
    await k.until(() => k.output.stdout.includes("in"), "the handler");
    const interrupting = k.target.interrupt();
    const next = k.value(`globalThis.cells = ganymede.signal; ${BUSY(700)} "value"`);
    await bounded(interrupting, "the interrupt");
    await bounded(rejected, "the handler");
    assert.equal(await next, "value");
    assert.equal(await k.value("`${handlers.aborted} ${cells.aborted}`"), "true false");
  });

  test(`${runtime}: a second interrupt rejects what waits, which never runs`, { skip }, async (t) => {
    const k = await withTarget(t);
    await k.value(`globalThis.ran = 0; jupyter.comm.registerTarget("t", () => { ran++; }); 0`);
    const { reply } = await k.start(`console.log("in"); for (;;);`, "in");
    const rejected = assert.rejects(reply, Interrupted);
    const first = k.target.interrupt();
    const cell = assert.rejects(k.evaluate("ran++"), Interrupted);
    const handler = assert.rejects(k.comm(), Interrupted);
    const second = k.target.interrupt();
    await bounded(Promise.all([first, second, rejected, cell, handler]), "the interrupts");
    assert.equal(await k.value("ran"), 0);
  });

  test(`${runtime}: what waits for an interrupt runs in the order it was sent`, { skip }, async (t) => {
    const k = await withTarget(t);
    await k.value(`globalThis.order = []; jupyter.comm.registerTarget("t", () => { order.push(2); }); 0`);
    const interrupting = k.target.interrupt();
    const first = k.evaluate("order.push(1)");
    const second = k.comm();
    // Not through bounded(), which would let the two resume first.
    await interrupting;
    // Sent once the interrupt is over, but behind what waited for it.
    const third = k.evaluate("order.push(3)");
    await bounded(Promise.all([first, second, third]), "the three");
    assert.equal(await k.value("order.join()"), "1,2,3");
  });

  test(`${runtime}: what waits for an interrupt goes ahead if the interrupt fails`, { skip }, async (t) => {
    const k = await withTarget(t);
    const abandon = t.mock.method(CdpSession.prototype, "abandonPending", () => {
      throw new Error("broken");
    });
    const failed = assert.rejects(k.target.interrupt(), /broken/);
    const next = k.value("1 + 1");
    await bounded(failed, "the interrupt");
    assert.equal(await next, 2);
    abandon.mock.restore();
  });

  test(`${runtime}: what waits for an interrupt fails if the runtime ends`, { skip }, async (t) => {
    const k = await withTarget(t);
    const { reply } = await k.start(
      `const { default: process } = await import("node:process");
      __cdpk.interrupting = () => process.kill(process.pid, "SIGKILL"); console.log("in"); for (;;);`,
      "in",
    );
    const rejected = assert.rejects(reply);
    const interrupting = k.target.interrupt();
    const cell = assert.rejects(k.evaluate("1"), new RegExp(`${runtime} exited`));
    const handler = assert.rejects(k.comm());
    await bounded(Promise.all([interrupting, rejected, cell, handler]), "all of them");
  });

  // The wait is only for an interrupt in flight or queued.
  test(`${runtime}: with no interrupt in flight a cell is sent at once`, { skip }, async (t) => {
    const k = await withTarget(t);
    const { reply } = await k.start(WAITS, "in");
    await interrupt(k.target, reply, "the waiting cell");
    const calls = t.mock.method(CdpSession.prototype, "send");
    const next = k.evaluate("1");
    assert.equal(calls.mock.callCount(), 1);
    await bounded(next, "the next cell");
  });
}
