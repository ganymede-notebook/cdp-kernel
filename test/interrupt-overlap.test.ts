// Interrupts on Node and Deno (#647) that overlap each other, a cell's own
// error, or a message being sent; and what write callbacks cost.
import { type TestContext, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { KernelCore } from "../src/kernel-core.ts";
import { Interrupted, Target } from "../src/target.ts";
import { FakeChannels } from "./fake-channels.ts";
import { bounded, hasDeno, interrupt, launch, sleep } from "./interrupt-harness.ts";

/** A display() that the interrupt has to cut: it never gets as far as its write. */
const CUT_SEND = `const slice = String.prototype.slice;
String.prototype.slice = function (...args) {
  if (this.startsWith('{"kind"')) {
    String.prototype.slice = slice;
    console.log("in");
    for (;;);
  }
  return slice.apply(this, args);
};
ganymede.display({ "text/plain": "x" }, { raw: true });`;

/** What the target would answer to an interrupt's question right now. */
const ASK = `__cdpk.interrupting(0, 0, Date.now(), 0, false)`;

/** A kernel over a real target, to run cells as a frontend does. */
function kernel(t: TestContext, runtime: "node" | "deno") {
  const channels = new FakeChannels();
  let target: Target | undefined;
  let launching: Promise<unknown> = Promise.resolve();
  const core = new KernelCore({
    runtime,
    version: "0",
    channels,
    launchTarget: (events) => {
      const launched = Target.launch(runtime, events).then((l) => (target = l));
      launching = launched;
      return launched;
    },
    log: () => {},
    exit: () => {},
  });
  core.run().catch(assert.ifError);
  t.after(async () => {
    core.stopping();
    await launching.catch(() => {
      // A launch that failed left nothing to stop.
    });
    target?.kill();
  });
  const send = (code: string) => channels.push("shell", "execute_request", { code });
  const reply = async (id: string) => (await bounded(channels.replyOf("execute_reply", id), "a reply", 30_000)).content;
  const printed = async (id: string, line: string) => {
    for (let i = 0; i < 2000; i++) {
      const printed = (m: (typeof channels.published)[number]) =>
        m.parentHeader.msg_id === id && m.header.msg_type === "stream" && String(m.content.text).includes(line);
      if (channels.published.some(printed)) return;
      await sleep(5);
    }
    assert.fail(`no ${line}`);
  };
  const result = (id: string) =>
    String((channels.published.find((m) => m.parentHeader.msg_id === id && m.header.msg_type === "execute_result")
      ?.content.data as Record<string, unknown> | undefined)?.["text/plain"]);
  return { channels, send, reply, printed, result };
}

for (const runtime of ["node", "deno"] as const) {
  const skip = runtime === "deno" && !hasDeno && "deno not on PATH";

  test(`${runtime}: overlapping interrupts stop the cell once, and the runtime answers`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    for (const code of [`console.log("in"); for (;;);`, `console.log("in"); for (;;) console.log("tick");`]) {
      // When the second and third arrive, from the first.
      for (const delays of [[0], [1000], [0, 0]]) {
        const what = `${code} with more after ${delays}`;
        const { reply } = await k.start(code, "in");
        const rejected = assert.rejects(reply, Interrupted, what);
        const interrupts = [k.target.interrupt()];
        for (const delay of delays) {
          if (delay > 0) await sleep(delay);
          interrupts.push(k.target.interrupt());
        }
        await bounded(Promise.all(interrupts), `interrupting ${what}`);
        await bounded(rejected, what);
        assert.equal(await k.value("1 + 1"), 2, what);
      }
    }
    assert.deepEqual(k.exits, []);
  });

  test(`${runtime}: an interrupt waiting its turn leaves a newer cell and its signal alone`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(`console.log("in"); for (;;);`, "in");
    const rejected = assert.rejects(reply, Interrupted);
    const first = k.target.interrupt();
    const second = k.target.interrupt();
    // Sent before either has finished.
    const next = k.value(`globalThis.signal = ganymede.signal;
      for (const end = performance.now() + 2500; performance.now() < end;); "value"`);
    await bounded(Promise.all([first, second]), "the interrupts");
    await bounded(rejected, "the first cell");
    assert.equal(await next, "value");
    assert.equal(await k.value("signal.aborted"), false);
  });

  test(`${runtime}: a cell that throws as it is interrupted doesn't run again`, { skip }, async (t) => {
    const k = kernel(t, runtime);
    // Runs as ({ ... }) first: an error from that isn't a reason to run it as written.
    const cell = k.send(`{ out: (console.log("running"), globalThis.runs = (globalThis.runs ?? 0) + 1,
      (await import("node:child_process")).execSync("sleep 0.5; exit 1")) }`);
    await k.printed(cell, "running");
    await sleep(200);
    k.channels.push("control", "interrupt_request");
    assert.equal((await k.reply(cell)).ename, "Interrupted");
    const runs = k.send("runs");
    assert.equal((await k.reply(runs)).status, "ok");
    assert.equal(k.result(runs).replace(/\x1b\[[\d;]*m/g, ""), "1");
  });

  test(`${runtime}: a cell that finishes as it is interrupted keeps its value`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(
      `__cdpk.interrupting = () => "runtime"; console.log("in"); await new Promise((r) => setTimeout(r, 100)); "value"`,
      "in",
    );
    const interrupting = k.target.interrupt();
    assert.equal((await bounded(reply, "the cell")).result.value, "value");
    await bounded(interrupting, "the interrupt");
  });

  test(`${runtime}: a comm handler cuts its send off no longer`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`jupyter.comm.registerTarget("t", () => { globalThis.answer = ${ASK}; }); 0`);
    const { reply } = await k.start(CUT_SEND, "in");
    await interrupt(k.target, reply, "the send");
    await bounded(k.target.dispatchComm("comm_open", { comm_id: "c", target_name: "t", data: {} }, {}, []), "the comm");
    assert.notEqual(await k.value("answer"), "sending");
  });

  test(`${runtime}: the cell after a send that was cut off isn't taken to be sending`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(CUT_SEND, "in");
    await interrupt(k.target, reply, "the send");
    assert.notEqual(await k.value(ASK), "sending");
  });

  // send() writes twice, to two pipes, and flush()'s markers can come between.
  for (const cut of [false, true]) {
    const name = cut ? "a send cut between its two writes stalls no output" : "a flush() in the middle of a send() waits for its message";
    test(`${runtime}: ${name}`, { skip }, async (t) => {
      const k = await launch(t, runtime);
      const source = readFileSync(new URL("../runtime/bootstrap.mjs", import.meta.url), "utf8").split("\n");
      const writes = [`sendRecord(\`{"barrier"`, "writeErr(`\\x1b[cdpk:${n}m]"].map((text) =>
        source.findIndex((line) => line.includes(text))
      );
      assert.ok(writes.every((line) => line > 0), String(writes));
      let paused = () => {};
      const between = new Promise<void>((resolve) => (paused = resolve));
      await k.target.debug.send("Debugger.enable");
      k.target.debug.on("Debugger.paused", () => paused());
      await k.target.debug.send("Debugger.setBreakpointByUrl", {
        urlRegex: "bootstrap\\.mjs$",
        lineNumber: Math.max(...writes),
      });
      const reply = k.evaluate(`ganymede.display({ "text/plain": "x" }, { raw: true }); console.error("after")`);
      reply.catch(() => {
        // Awaited below, or cut off.
      });
      await bounded(between, "the breakpoint");
      if (cut) {
        // Answered only once resumed.
        const terminated = k.target.debug.send("Runtime.terminateExecution");
        await k.target.debug.send("Debugger.resume");
        await bounded(terminated, "the termination");
        await bounded(k.target.flush(), "flush");
        assert.equal(k.messages.length, 1);
        await k.value(`console.error("later"); 0`);
        await bounded(k.target.flush(), "the next flush");
        assert.match(k.output.stderr, /later/);
        assert.doesNotMatch(k.output.stderr, /after/, "the cell wasn't cut");
      } else {
        await bounded(k.target.flush(), "flush");
        assert.equal(k.messages.length, 1);
        await k.target.debug.send("Debugger.resume");
        await bounded(reply, "the cell");
        await bounded(k.target.flush(), "the next flush");
        assert.match(k.output.stderr, /after/);
      }
    });
  }
}

test("deno: a comm handler that throws as it is interrupted says Interrupted", { skip: !hasDeno && "deno not on PATH" }, async (t) => {
  const k = await launch(t, "deno");
  await k.value(`jupyter.comm.registerTarget("t", () => {
    console.log("in"); console.log({ [Symbol.for("Deno.customInspect")]() { for (;;); } });
  }); 0`);
  k.output.stdout = "";
  const rejected = assert.rejects(
    k.target.dispatchComm("comm_open", { comm_id: "c", target_name: "t", data: {} }, {}, []),
    Interrupted,
  );
  await k.until(() => k.output.stdout.includes("in"), "the handler");
  await sleep(20);
  await bounded(k.target.interrupt(), "the interrupt");
  await bounded(rejected, "the handler");
});

// Node calls a write's callback later; a loop that never yields queues them all.
test("node: printing a lot inside one cell keeps the heap flat", async (t) => {
  const k = await launch(t, "node");
  const res = await bounded(
    k.evaluate(`const before = process.memoryUsage().heapUsed;
      for (let i = 0; i < 1e6; i++) console.log(i);
      process.memoryUsage().heapUsed - before`),
    "the loop",
    60_000,
  );
  const grown = Number(res.result.value);
  assert.ok(grown < 60e6, `the heap grew by ${grown} bytes`);
});

test("node: a write's callback is called once per write, later and in order", async (t) => {
  const k = await launch(t, "node");
  const calls = `const got = [];
    const a = (err) => got.push("a" + err), b = () => got.push("b");
    await new Promise((resolve) => {
      for (const callback of [a, a, b, a]) process.stdout.write("", callback);
      got.push("sync");
      process.stdout.write("", resolve);
    });
    got.join()`;
  assert.equal(await k.value(calls), "sync,anull,anull,b,anull");
  // One that throws doesn't take the others with it.
  assert.equal(
    await k.value(`await new Promise((resolve) => {
      process.stdout.write("", () => { throw new Error("from a callback"); });
      process.stdout.write("", () => resolve("called"));
    })`),
    "called",
  );
  await k.until(() => k.output.stderr.includes("from a callback"), "the error");
  // Nor does one that an interrupt ends take the writes after it.
  const { reply } = await k.start(
    `await new Promise(() => process.stdout.write("", () => { console.log("in"); for (;;); }))`,
    "in",
  );
  await interrupt(k.target, reply, "the callback");
  assert.equal(await k.value(calls), "sync,anull,anull,b,anull");
});
