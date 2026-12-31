// What else an interrupt on Node or Deno has to get right (#647): output cut
// half way, globals a cell replaced, newer work, and the timers, debugger and
// exits around it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Interrupted } from "../src/target.ts";
import { bounded, hasDeno, interrupt, launch, sleep } from "./interrupt-harness.ts";

for (const runtime of ["node", "deno"] as const) {
  const skip = runtime === "deno" && !hasDeno && "deno not on PATH";

  test(`${runtime}: a cell showing output in a loop always replies, and the next one prints`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    for (let i = 0; i < 25; i++) {
      const { reply } = await k.start(`console.log("in"); for (;;) ganymede.display({ "text/plain": "x" }, { raw: true });`, "in");
      await sleep(i % 7);
      await interrupt(k.target, reply, `display loop ${i}`);
      await bounded(k.target.flush(), `flush ${i}`);
      k.output.stdout = "";
      await k.value(`console.log("next ${i}"); 0`);
      await bounded(k.target.flush(), `flush after next ${i}`);
      assert.match(k.output.stdout, new RegExp(`next ${i}\n`));
    }
    assert.deepEqual(k.exits, []);
  });

  test(`${runtime}: a cell that stops the clock is still stopped`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value("globalThis.realNow = Date.now; 0");
    const { reply } = await k.start(
      `const { execSync } = await import("node:child_process"); Date.now = () => 0; console.log("in"); for (;;) execSync("sleep 0.05");`,
      "in",
    );
    const at = performance.now();
    await interrupt(k.target, reply, "blocking calls");
    // The target's own clock still ends the asking after a second: the host's
    // limit is two.
    assert.ok(performance.now() - at < 1950, `took ${performance.now() - at} ms`);
    assert.equal(await k.value("Date.now = realNow; 1 + 1"), 2);
    assert.deepEqual(k.exits, []);
  });

  // The host's own limit, for a target that answers "runtime" for ever.
  test(`${runtime}: an interrupt terminates in the end, whatever the target answers`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(`__cdpk.interrupting = () => "runtime"; console.log("in"); for (;;);`, "in");
    await interrupt(k.target, reply, "the loop");
    assert.equal(await k.value("1 + 1"), 2);
  });

  test(`${runtime}: a cell that replaces what writes and waits keeps its output`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`const { default: fs } = await import("node:fs");
      const fail = () => { throw new Error("replaced"); };
      fs.writeSync = fail; Buffer.from = fail; Buffer.alloc = fail; Buffer.byteLength = fail; Buffer.prototype.write = fail; Buffer.prototype.subarray = fail; Atomics.wait = fail; process.nextTick = fail;
      if (globalThis.Deno) Deno.stdout.writeSync = fail;
      0`);
    k.output.stdout = "";
    await k.value(`console.log("still here"); 0`);
    await bounded(k.target.flush(), "flush");
    assert.match(k.output.stdout, /still here/);
    if (runtime === "node") {
      // On Deno, process.stdout is the runtime's own.
      await k.value(`await new Promise((resolve) => process.stdout.write("called back", () => resolve(0)))`);
    }
    const { reply } = await k.start(`console.log("in"); for (;;) console.log("tick");`, "in");
    await interrupt(k.target, reply, "the loop");
    await bounded(k.target.flush(), "flush after the interrupt");
  });

  if (runtime === "node") {
    test("node: process.stdout.write takes every encoding", async (t) => {
      const k = await launch(t, runtime);
      k.output.stdout = "";
      await k.value(`for (const args of [["é\\ud800|"], ["é|", "utf8"], ["w6l8", "base64"], ["w6l8 \\n", "base64"], ["c3a97czz", "hex"], ["a|", "latin1"], ["", "hex"]])
        process.stdout.write(...args);
        0`);
      await bounded(k.target.flush(), "flush");
      assert.equal(k.output.stdout, "é\ufffd|é|é|é|é|a|");
    });
  }

  // The host evaluates in the middle of the cell's code, and its marker's
  // bytes must not land in the cell's (#679).
  test(`${runtime}: a flush in the middle of a cell leaves its output and its bytes whole`, { skip }, async (t) => {
    const lines = new Set<string>();
    let rest = "";
    const k = await launch(t, runtime, {
      onOutput: (name, text) => {
        if (name !== "stdout") return;
        const whole = (rest + text).split("\n");
        rest = whole.pop()!;
        for (const line of whole) lines.add(line);
      },
    });
    const steps = [
      `console.log("12203")`,
      `if (Buffer.from("12203").toString() !== "12203") wrong++`,
      // Node 26's shares memory between calls, as Buffer.from does.
      `if (decoder.decode(encoder.encode("12203")) !== "12203") wrong++`,
    ];
    for (const step of steps) {
      let running = true;
      const wrong = k
        .value(
          `const { Buffer } = await import("node:buffer"); let wrong = 0;
          const encoder = new TextEncoder(), decoder = new TextDecoder();
          for (const end = performance.now() + 3000; performance.now() < end;) ${step};
          wrong`,
        )
        .finally(() => (running = false));
      while (running) await bounded(k.target.flush(), "a flush");
      assert.equal(await wrong, 0, step);
    }
    await bounded(k.target.flush(), "the last flush");
    assert.deepEqual([...lines, rest], ["12203", ""]);
  });

  test(`${runtime}: a debugger statement in a loop doesn't hang an interrupt`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.target.debug.send("Debugger.enable");
    const { reply } = await k.start(`console.log("in"); for (;;) { await new Promise((r) => setTimeout(r, 2)); debugger; }`, "in");
    await sleep(20);
    // The loop mostly waits, so it may live on and pause again afterwards.
    await interrupt(k.target, reply, "the debugger loop");
  });

  // The first cell ends by itself while the interrupt is still looking for
  // something to terminate; the second starts before it has returned.
  test(`${runtime}: a cell that starts during an interrupt runs`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    for (let i = 0; i < 5; i++) {
      // "runtime" holds the host off until the cell has ended.
      await k.value("globalThis.ask ??= __cdpk.interrupting; globalThis.done = false; 0");
      const { reply } = await k.start(
        `__cdpk.interrupting = (...args) => (done ? ask(...args) : "runtime");
        console.log("in"); await new Promise((r) => setTimeout(r, 50));
        // With no frame of the cell's left to terminate.
        setTimeout(() => (done = true), 10);`,
        "in",
      );
      const interrupting = k.target.interrupt();
      await bounded(reply, `the first cell ${i}`);
      const next = k.value(`globalThis.signal = ganymede.signal; globalThis.side = 0;
        await new Promise((r) => setTimeout(r, 200)); side = 1; "value"`);
      await bounded(interrupting, `the interrupt ${i}`);
      assert.equal(await next, "value");
      assert.equal(await k.value("`${side} ${signal.aborted}`"), "1 false");
    }
  });

  // With nothing to stop when it began, as for a runaway background callback.
  test(`${runtime}: an interrupt with nothing running doesn't terminate a cell that starts then`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value("0");
    for (let i = 0; i < 5; i++) {
      const interrupting = k.target.interrupt();
      const next = k.value(`globalThis.side = 0; for (const end = performance.now() + 200; performance.now() < end;); side = 1; "value"`);
      await bounded(interrupting, `the interrupt ${i}`);
      assert.equal(await next, "value");
      assert.equal(await k.value("side"), 1);
    }
  });

  test(`${runtime}: a busy interval is stopped, and stays stopped`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(
      `setInterval(() => { console.log("in"); for (;;); }, 50); await new Promise((resolve) => (globalThis.release = resolve));`,
      "in",
    );
    await interrupt(k.target, reply, "the interval");
    await sleep(150);
    assert.equal(await k.value("1 + 1"), 2);
    assert.deepEqual(k.exits, []);
  });

  test(`${runtime}: a busy setImmediate callback is stopped`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value("globalThis.kept = 42; 0");
    for (let i = 0; i < 5; i++) {
      const { reply } = await k.start(
        `setImmediate(() => { console.log("in"); for (;;); }); await new Promise((resolve) => (globalThis.release = resolve));`,
        "in",
      );
      await interrupt(k.target, reply, `the callback ${i}`);
      assert.equal(await k.value("kept"), 42);
    }
    assert.deepEqual(k.exits, []);
  });

  // Each cell and comm handler begins late, after the interrupt has found
  // nothing to terminate.
  test(`${runtime}: a cell or comm handler interrupted before it begins never does`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`globalThis.ran = 0; jupyter.comm.registerTarget("t", () => { ran++; });
      __cdpk.tick = () => new Promise((resolve) => setTimeout(resolve, 200)); 0`);
    for (const [what, run] of [
      ["the cell", () => k.evaluate("ran++")],
      ["the comm handler", () => k.target.dispatchComm("comm_open", { comm_id: "c", target_name: "t", data: {} }, {}, [])],
    ] as const) {
      const reply = run();
      await interrupt(k.target, reply, what);
      await sleep(400);
      assert.equal(await k.value("ran"), 0, what);
    }
  });

  // A loop of awaits answers "idle" now and then, between two of them.
  test(`${runtime}: one "idle" answer doesn't say that nothing runs`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(
      `const ask = __cdpk.interrupting; let asked = 0;
      __cdpk.interrupting = (...args) => (++asked <= 5 ? "idle" : ask(...args));
      console.log("in"); for (;;);`,
      "in",
    );
    await interrupt(k.target, reply, "the loop");
    assert.equal(await k.value("1 + 1"), 2);
  });

  test(`${runtime}: an exit after an interrupt that the runtime survived is reported as it is`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`const { default: process } = await import("node:process"); setTimeout(() => process.exit(3), 1500); 0`);
    const { reply } = await k.start(`console.log("in"); for (;;);`, "in");
    await interrupt(k.target, reply, "the loop");
    await k.until(() => k.exits.length > 0, "the runtime's exit");
    assert.deepEqual(k.exits, [[3]]);
  });
}

test("deno: a replaced queueMicrotask doesn't stop timers or cells", { skip: !hasDeno && "deno not on PATH" }, async (t) => {
  const k = await launch(t, "deno");
  await k.value("globalThis.queueMicrotask = () => {}; 0");
  assert.equal(await k.value(`await new Promise((resolve) => setTimeout(resolve, 1, "fired"))`), "fired");
  assert.equal(await k.value("1 + 1"), 2);
});

// The termination ends the runtime a moment later, with a next cell already sent.
test("deno: an exit that follows an interrupt is the interrupt's, though a cell has started since", { skip: !hasDeno && "deno not on PATH" }, async (t) => {
  const k = await launch(t, "deno");
  const { reply } = await k.start(
    `const { default: process } = await import("node:process");
    process.nextTick(() => { console.log("in"); for (;;); }); await new Promise((resolve) => (globalThis.release = resolve));`,
    "in",
  );
  await interrupt(k.target, reply, "the callback");
  k.evaluate("1").catch((err) => {
    // The runtime ends under it.
    assert.ok(!(err instanceof Interrupted), String(err));
  });
  await k.until(() => k.exits.length > 0, "the runtime's exit");
  const [, note, reason] = k.exits[0]!;
  assert.match(String(note), /stopping the cell ended deno/);
  assert.equal(reason, "interrupt");
});

// Terminated inside Deno.inspect, the cell's call settles with "Uncaught null"
// before the host can abandon it.
test("deno: an interrupt during a custom inspect says Interrupted", { skip: !hasDeno && "deno not on PATH" }, async (t) => {
  const k = await launch(t, "deno");
  const { reply } = await k.start(
    `console.log("in"); console.log({ [Symbol.for("Deno.customInspect")]() { for (;;); } });`,
    "in",
  );
  await sleep(20);
  await interrupt(k.target, reply, "the inspect");
  assert.equal(await k.value("1 + 1"), 2);
  assert.deepEqual(k.exits, []);
});
