// An interrupt on Node or Deno terminates what runs (#647). It must not
// report a cell stopped that then runs, leave a printing cell without a reply
// or its stream stuck, or end the runtime.
import { type TestContext, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { Interrupted, Target } from "../src/target.ts";
import { loadTypeStripper } from "../src/transform.ts";

await loadTypeStripper("esbuild");

const hasDeno = spawnSync("deno", ["--version"]).status === 0;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Blocks this process, to send an interrupt a fraction of a millisecond late. */
function spin(ms: number) {
  for (const end = performance.now() + ms; performance.now() < end;);
}

/** Fails, naming the step, rather than hanging the test. */
async function bounded<T>(promise: Promise<T>, what: string, ms = 10_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: nothing after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function launch(t: TestContext, runtime: "node" | "deno") {
  // The end of the output only: the printing cells write a lot.
  const output = { stdout: "", stderr: "" };
  const waiters = new Set<() => void>();
  const exits: unknown[][] = [];
  const target = await Target.launch(runtime, {
    stream: (name, text) => {
      output[name] = (output[name] + text).slice(-4000);
      for (const waiter of waiters) waiter();
    },
    message: () => {},
    exit: (...args) => {
      exits.push(args);
      for (const waiter of waiters) waiter();
    },
  });
  t.after(() => target.kill());

  const until = async (done: () => boolean, what: string) => {
    let check = () => {};
    const seen = new Promise<void>((resolve) => {
      check = () => {
        if (done()) resolve();
      };
      waiters.add(check);
      check();
    });
    try {
      await bounded(seen, what);
    } finally {
      waiters.delete(check);
    }
  };
  const evaluate = (code: string) => target.evaluate(target.transform(code, {}));
  const value = async (code: string): Promise<unknown> => {
    const res = await bounded(evaluate(code), code);
    assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails));
    return res.result.value;
  };
  /**
   * Runs a cell and waits for it to print `line` on stdout. Its reply is
   * wrapped: a bare promise would be awaited here.
   */
  const start = async (code: string, line: string) => {
    output.stdout = "";
    const reply = evaluate(code);
    reply.catch(() => {
      // Whoever awaits the wrapped reply later sees it: this only keeps an
      // early rejection from counting as unhandled.
    });
    await until(() => output.stdout.includes(line), `a cell printing ${line}`);
    return { reply };
  };
  return { target, output, exits, until, evaluate, value, start };
}

/** Interrupts and checks that `reply` says so. */
async function interrupt(target: Target, reply: Promise<unknown>, what: string) {
  const rejected = assert.rejects(reply, Interrupted, what);
  await bounded(target.interrupt(), `interrupting ${what}`);
  await bounded(rejected, what);
}

// How long after its start each iteration interrupts: in the same tick, before
// the cell can have begun, and over its first milliseconds.
const DELAYS: (() => void | Promise<unknown>)[] = [
  () => {},
  () => {},
  () => Promise.resolve(),
  () => spin(0.1),
  () => spin(0.3),
  () => spin(1),
  () => new Promise((resolve) => setImmediate(resolve)),
  () => sleep(1),
  () => sleep(3),
];

// A waiting cell below keeps its promise's resolver in a global: with no
// reference left, V8 may collect the promise, which fails the cell by itself.

// A first statement with a visible effect, then far longer than any interrupt
// here takes: one that ran on after its interrupt reaches the second.
const SIDE_EFFECT = `globalThis.started++;
for (const end = performance.now() + 2000; performance.now() < end;);
globalThis.finished++;`;

/** Interrupts `run` at each of DELAYS, and checks that nothing runs on. */
async function sweep(k: Awaited<ReturnType<typeof launch>>, run: (i: number) => Promise<unknown>) {
  const counts = async () => String(await k.value("`${started} ${finished}`"));
  for (let i = 0; i < 3 * DELAYS.length; i++) {
    await k.value("globalThis.started = 0; globalThis.finished = 0");
    const reply = run(i);
    const rejected = assert.rejects(reply, Interrupted, `iteration ${i}`);
    await DELAYS[i % DELAYS.length]!();
    await bounded(k.target.interrupt(), `interrupt ${i}`);
    await bounded(rejected, `iteration ${i}`);
    const reported = await counts();
    await sleep(20);
    const later = await counts();
    assert.equal(later, reported, `iteration ${i}: ran after it was reported interrupted`);
    assert.match(later, / 0$/, `iteration ${i}: ran to its end after it was reported interrupted`);
  }
}

for (const runtime of ["node", "deno"] as const) {
  const skip = runtime === "deno" && !hasDeno && "deno not on PATH";

  test(`${runtime}: a cell reported interrupted as it starts doesn't run on`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await sweep(k, () => k.evaluate(SIDE_EFFECT));
  });

  test(`${runtime}: a comm handler reported interrupted as it starts doesn't run on`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`jupyter.comm.registerTarget("t", () => { ${SIDE_EFFECT} }); 0`);
    await sweep(k, (i) => k.target.dispatchComm("comm_open", { comm_id: `c${i}`, target_name: "t", data: {} }, {}, []));
  });

  const printers = {
    "console.log": `for (;;) console.log("tick", "abc".repeat(20));`,
    // Only Node's stream has state an ended write can leave wrong.
    ...(runtime === "node" ? { "process.stdout.write": `for (;;) process.stdout.write("tick\\n");` } : {}),
  };
  for (const [how, code] of Object.entries(printers)) {
    test(`${runtime}: a cell printing with ${how} always replies, and the next one prints`, { skip }, async (t) => {
      const k = await launch(t, runtime);
      for (let i = 0; i < 15; i++) {
        const { reply } = await k.start(code, "tick");
        // At another point of the loop each time.
        await sleep(i % 7);
        await interrupt(k.target, reply, `print loop ${i}`);
        await bounded(k.target.flush(), `flush ${i}`);
        k.output.stdout = "";
        await k.value(`console.log("next ${i}"); 0`);
        await bounded(k.target.flush(), `flush after next ${i}`);
        assert.match(k.output.stdout, new RegExp(`next ${i}\n`), `the next cell's output, ${i}`);
      }
      assert.deepEqual(k.exits, []);
    });
  }

  test(`${runtime}: the runtime and its state survive repeated interrupts`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value("globalThis.kept = 42; 0");
    const loops = {
      // The cell waits forever; its timer's callback is what is busy.
      "a timer callback": `setTimeout(() => { console.log("in"); for (;;); }, 0); await new Promise((resolve) => (globalThis.release = resolve));`,
      "setImmediate": `console.log("in"); for (;;) await new Promise((resolve) => setImmediate(resolve));`,
      "a busy loop": `console.log("in"); for (;;);`,
    };
    for (let i = 0; i < 8; i++) {
      for (const [what, code] of Object.entries(loops)) {
        const { reply } = await k.start(code, "in");
        await sleep(i % 4);
        await interrupt(k.target, reply, `${what} ${i}`);
        assert.equal(await k.value("kept"), 42, `after ${what} ${i}`);
      }
    }
    assert.deepEqual(k.exits, []);
  });

  // Between two awaits there are no frames, as when nothing runs at all.
  test(`${runtime}: a loop of awaits is stopped`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    for (let i = 0; i < 8; i++) {
      const { reply } = await k.start(`console.log("in"); for (;;) await null;`, "in");
      await sleep(i);
      await interrupt(k.target, reply, `await loop ${i}`);
      assert.equal(await k.value("1 + 1"), 2, `after await loop ${i}`);
    }
    assert.deepEqual(k.exits, []);
  });

  test(`${runtime}: a cell of back-to-back blocking calls is stopped`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(
      `const { execSync } = await import("node:child_process"); console.log("in"); for (;;) execSync("sleep 0.3");`,
      "in",
    );
    const at = Date.now();
    await interrupt(k.target, reply, "blocking calls");
    assert.equal(await k.value("1 + 1"), 2);
    // Up to a second of asking, and a call or two more.
    assert.ok(Date.now() - at < 5000, `took ${Date.now() - at} ms`);
    assert.deepEqual(k.exits, []);
  });

  test(`${runtime}: a cell that changes how stacks are made is stopped, and keeps the change`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(
      `globalThis.mine = () => "mine"; Error.prepareStackTrace = mine; Error.stackTraceLimit = 0;
console.log("in"); for (;;);`,
      "in",
    );
    await interrupt(k.target, reply, "the loop");
    assert.equal(await k.value("Error.prepareStackTrace === mine && Error.stackTraceLimit === 0"), true);
  });
}

// Deno exits when a timer imported from node:timers has its callback
// terminated: the kernel only wraps the global ones (#647).
test("deno: a runtime that an interrupt ends says that the state is gone", { skip: !hasDeno && "deno not on PATH" }, async (t) => {
  const k = await launch(t, "deno");
  const { reply } = await k.start(
    `import { setTimeout as later } from "node:timers";
later(() => { console.log("in"); for (;;); }, 0); await new Promise((resolve) => (globalThis.release = resolve));`,
    "in",
  );
  await interrupt(k.target, reply, "the callback");
  await k.until(() => k.exits.length > 0, "the runtime's exit");
  const [, note, reason] = k.exits[0]!;
  assert.match(String(note), /stopping the cell ended deno, so variables and loaded modules are gone/);
  assert.equal(reason, "interrupt");
});

test("deno: the wrapped timers behave as timers", { skip: !hasDeno && "deno not on PATH" }, async (t) => {
  const k = await launch(t, "deno");
  assert.equal(
    await k.value(`await new Promise((resolve) => {
      setTimeout(function (a, b) { resolve(JSON.stringify([a, b, typeof this])); }, 0, 1, "two");
    })`),
    '[1,"two","object"]',
  );
  assert.equal(
    await k.value(`const fired = [];
      clearTimeout(setTimeout(() => fired.push("cleared"), 0));
      // Both due at once: the first clears the second.
      let second;
      setTimeout(() => { fired.push("first"); clearTimeout(second); }, 1);
      second = setTimeout(() => fired.push("second"), 1);
      let ticks = 0;
      const interval = setInterval(() => { if (++ticks === 3) clearInterval(interval); }, 1);
      await new Promise((resolve) => setImmediate((x) => { fired.push(x); resolve(); }, "immediate"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      JSON.stringify([fired.sort(), ticks])`),
    '[["first","immediate"],3]',
  );
  assert.equal(
    await k.value(`const { promisify } = await import("node:util"); await promisify(setTimeout)(1, "value")`),
    "value",
  );
  await k.value(`globalThis.kept = 42; setTimeout(() => { throw new Error("boom"); }, 0); 0`);
  await k.until(() => k.output.stderr.includes("boom"), "the error from the timer");
  assert.match(k.output.stderr, /Uncaught/);
  assert.equal(await k.value("kept"), 42);
  assert.deepEqual(k.exits, []);
});
