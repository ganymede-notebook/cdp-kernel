// A cell that loops on a timer stops on interrupt (#656): between two of its
// tasks there is nothing to terminate, so its timers don't call back. What
// isn't the interrupted cell's goes on.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CdpSession } from "../src/cdp.ts";
import { Interrupted, launchCommand, type Target } from "../src/target.ts";
import { bounded, hasDeno, interrupt, launch, sleep } from "./interrupt-harness.ts";

type Kernel = Awaited<ReturnType<typeof launch>>;

const dir = mkdtempSync(join(tmpdir(), "cdpk-yield-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const FILE = JSON.stringify(join(dir, "file.txt"));
writeFileSync(join(dir, "file.txt"), "x\n");
function module(name: string, code: string): string {
  writeFileSync(join(dir, name), code);
  return JSON.stringify(pathToFileURL(join(dir, name)).href);
}
const LIBRARY = module(
  "library.mjs",
  // throughBuiltin() has a built-in call setTimeout: its frame names no file either.
  "export const later = (fn, ms) => void setTimeout(fn, ms);\nexport const throughBuiltin = (fn, ms) => void [ms].reduce(setTimeout, fn);\n" +
    // Nor does a frame of new Function.
    'export const generated = (fn, ms) => void new Function("f", "ms", "setTimeout(f, ms)")(fn, ms);\n',
);
/**
 * A new module each time, whose top level sleeps, over and over, until
 * `globalThis.finish` is its number. It says "in" after its first sleep: a
 * termination before the first await ends Deno itself.
 */
let modules = 0;
const slow = () => {
  const number = ++modules;
  const url = module(
    `slow-${number}.mjs`,
    `const nap = () => new Promise((r) => setTimeout(r, 20));\nawait nap();\nconsole.log("in");\n` +
      `while (globalThis.finish !== ${number}) await nap();\nexport const x = 1;\n`,
  );
  return { url, finish: `globalThis.finish = ${number};` };
};
// Asks as the host does, adding the answer to `answers`: the frame that calls
// interrupting() is taken to be the host's.
const ASK = module(
  "ask.mjs",
  "export default (since, answers, stopping) => void answers.push(__cdpk.interrupting(1e9, 0, since, 1_000, stopping));\n",
);
// As a connection that the first caller opens and later cells share. It takes
// longer than an interrupt does on a busy machine.
const SHARED = module(
  "shared.mjs",
  "let p; export const get = () => (p ??= new Promise((r) => setTimeout(r, 3_000, 1)));\n",
);

const TURN = "await new Promise((r) => setTimeout(r, 0));";

/** A loop that raises `n`, and says so once it is under way. */
const loop = (step: string, setup = "") => `${setup}
  globalThis.n = 0;
  for (;;) { ${step} if (++n === 3) console.log("in"); }`;

/** The loops of the issue that wait on a timer. */
const LOOPS = {
  "printing and a timer": loop(`for (let i = 0; i < 20; i++) console.log("x"); ${TURN}`),
  setImmediate: loop(`console.log("x"); await new Promise((r) => setImmediate(r));`),
};

/** Starts `code`, which prints "in", and interrupts it. */
async function stop(k: Kernel, code: string, what: string) {
  const { reply } = await k.start(code, "in");
  await sleep(Math.random() * 10);
  await interrupt(k.target, reply, what);
}

/** As stop(), and checks that `n` then stands still. */
async function stops(k: Kernel, code: string, what: string) {
  await stop(k, code, what);
  const n = await k.value("n");
  await sleep(200);
  assert.equal(await k.value("n"), n, `${what} ran on`);
}

/** Waits for `expression` to be true in the runtime. */
async function eventually(k: Kernel, expression: string, what: string) {
  const end = Date.now() + 30_000;
  while (await k.value(expression) !== true) {
    assert.ok(Date.now() < end, what);
    await sleep(10);
  }
}

/** Keeps the thread for 30 ms, running `step` over and over. */
const busy = (step = "") => `for (const end = performance.now() + 30; performance.now() < end;) { ${step} }`;

/**
 * Has an earlier cell leave each of `bodies` as an interval and as a chain of
 * timeouts, interrupts a setImmediate loop a few times, and checks that they
 * all go on (#667).
 */
async function goOn(k: Kernel, bodies: string[]) {
  await k.value(`globalThis.ticks = [];
    for (const body of [${bodies.join(", ")}]) {
      const i = ticks.push(0) - 1;
      (function next() { ticks[i]++; body(); setTimeout(next, 5); })();
      const j = ticks.push(0) - 1;
      setInterval(() => { ticks[j]++; body(); }, 5);
    }
    0`);
  for (let i = 1; i <= 2; i++) {
    await stops(k, loop("await new Promise((r) => setImmediate(r));"), `interrupt ${i}`);
    await k.value("globalThis.seen = [...ticks]; 0");
    await eventually(k, "ticks.every((n, i) => n > seen[i] + 1)", `interrupt ${i} ended an earlier cell's callback`);
  }
  assert.equal(k.exits.length, 0);
}

const comm = (target: Target, type: "comm_open" | "comm_msg", content: Record<string, unknown>) =>
  target.dispatchComm(type, content, {}, []);

/**
 * Interrupts until `n` has stood still for a second, as a user would who finds
 * a loop still running.
 */
async function stopsInTime(k: Kernel, what: string) {
  for (let i = 1;; i++) {
    const n = await k.value("n");
    const end = Date.now() + 600;
    while (await k.value("n") === n && Date.now() < end) await sleep(20);
    if (await k.value("n") === n) return;
    assert.ok(i < 100, `${what} ran on after ${i} interrupts`);
    // Not in step with the loop: this would start just after its work.
    await sleep(Math.random() * 130);
    await bounded(k.target.interrupt(), what);
  }
}

/** An interrupt of work 777, as far as timers are concerned. */
const STOPPING = "__cdpk.interrupting(1e9, 0, Date.now(), 1e6, [777])";
/** nap(), for work 778, which nothing stops. */
const NAP = "__cdpk.begin(778); const nap = (ms) => new Promise((r) => setTimeout(r, ms));";

// Where the host's own Node needs the flag, one launched without it can't say
// whose code runs.
test("node without the flag: a cell looping in blocking calls stops", {
  skip: Number(process.versions.node.split(".")[0]) >= 24,
}, async (t) => {
  const k = await launch(t, "node", { executable: process.execPath });
  const { reply } = await k.start(
    `const { execSync } = await import("node:child_process");
     console.log("in");
     for (;;) execSync("sleep 0.1");`,
    "in",
  );
  await interrupt(k.target, reply, "the loop");
  assert.equal(await k.value("1 + 1"), 2);
});

for (const runtime of ["node", "deno"] as const) {
  const skip = runtime === "deno" && !hasDeno;

  test(`${runtime}: the issue's timer loops stop, ten times over, and what earlier cells left goes on`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`globalThis.ticks = [0, 0, 0, 0]; globalThis.again = [0, 0, 0, 0];
      ticks.forEach((_, i) => {
        setInterval(() => ticks[i]++, 5);
        (function next() { again[i]++; setTimeout(next, 5); })();
      });
      0`);
    for (const [name, code] of Object.entries(LOOPS)) {
      for (let i = 0; i < 10; i++) await stops(k, code, `${name}, try ${i + 1}`);
    }
    await k.value("globalThis.seen = [...ticks, ...again]; 0");
    const since = "JSON.stringify([...ticks, ...again].map((n, i) => n - seen[i]))";
    const end = Date.now() + 30_000;
    let made: number[];
    do {
      await sleep(20);
      made = JSON.parse(String(await k.value(since))) as number[];
    } while (made.some((n) => n <= 3) && Date.now() < end);
    assert.ok(made.every((n) => n > 3), `earlier cells' timers stopped; ticks since: ${made.join(", ")}`);
    assert.equal(k.exits.length, 0);
  });

  test(`${runtime}: an earlier cell's slow callbacks, which may print, go on after interrupts`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // console.log is the runtime's code, and a display is a message being sent.
    await goOn(k, [
      `() => { ${busy()} }`,
      `() => { ${busy('console.log("tick");')} }`,
      `() => { ${busy('jupyter.broadcast("display_data", { data: { "text/plain": "x".repeat(100_000) }, metadata: {} });')} }`,
    ]);
  });

  /** What an earlier cell can leave running for good, in a callback that waits for the time `go`. */
  const endless = {
    "an endless loop": `for (;;);`,
    "a loop of microtasks": `for (;;) await null;`,
  };
  for (const [name, code] of Object.entries(endless)) {
    const leave = `globalThis.go = Infinity;
      setTimeout(async function wait() {
        if (Date.now() < go) return setTimeout(wait, 5);
        console.log("spinning");
        ${code}
      }, 5);
      0`;

    test(`${runtime}: an interrupt ends ${name} that an earlier cell left, with no cell waiting`, { skip }, async (t) => {
      const k = await launch(t, runtime);
      await k.value(leave);
      // Late enough that the cell that says so has replied.
      await k.value("go = Date.now() + 500; 0");
      await k.until(() => k.output.stdout.includes("spinning"), "the callback");
      await bounded(k.target.interrupt(), "the interrupt");
      assert.equal(await k.value("1 + 1"), 2);
    });

    test(`${runtime}: an interrupt ends ${name} that an earlier cell left, with a cell waiting`, { skip }, async (t) => {
      const k = await launch(t, runtime);
      await k.value(leave);
      const { reply } = await k.start("go = 0; await new Promise((r) => (globalThis.keep = r));", "spinning");
      await interrupt(k.target, reply, "the cell");
      assert.equal(await k.value("1 + 1"), 2);
    });
  }

  test(`${runtime}: a finished cell's timer that blocks in runtime calls for good is ended`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`const { execSync } = await import("node:child_process");
      globalThis.go = Infinity;
      setTimeout(function wait() {
        if (Date.now() < go) return setTimeout(wait, 5);
        console.log("spinning");
        for (;;) execSync("sleep 2");
      }, 5);
      0`);
    await k.value("go = Date.now() + 500; 0");
    await k.until(() => k.output.stdout.includes("spinning"), "the callback");
    await bounded(k.target.interrupt(), "the interrupt");
    assert.equal(await k.value("1 + 1"), 2);
  });

  test(`${runtime}: a running timer callback is answered "left" once, then "other" until it is stuck`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // Of work 777, which the questions don't say is interrupted.
    const answers = await k.value(`__cdpk.begin(777);
      const since = Date.now();
      // The frame that calls interrupting() is taken to be the host's.
      const ask = (s) => __cdpk.interrupting(1e9, 0, s, 1_000, []);
      await new Promise((done) => setTimeout(() => {
        const answers = [ask(since), ask(since), ask(since + 1)];
        for (const end = Date.now() + 1_100; Date.now() < end;);
        answers.push(ask(since));
        done(JSON.stringify(answers));
      }, 1))`);
    assert.equal(answers, '["left","other","left","held"]');
  });

  test(`${runtime}: between callbacks, the runtime's code is "other" once one has been found`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // Called by the runtime's own timer, so nothing but its code is below.
    // Deno exits when terminated there.
    const answers = await k.value(`const { setTimeout: later } = await import("node:timers");
      const { default: ask } = await import(${ASK});
      const since = Date.now() - 2_000;
      const answers = [];
      const asked = (at, stopping) => new Promise((done) => {
        later(ask, 1, at, answers, stopping);
        later(done, 2);
      });
      __cdpk.begin(777);
      await asked(Date.now());
      await asked(since);
      await new Promise((done) => setTimeout(() => (ask(since + 1, answers), done()), 1));
      await asked(since + 1);
      // In the context of work the interrupt stops, as its stream's is.
      await asked(since + 1, [777]);
      JSON.stringify(answers)`);
    assert.equal(answers, '["runtime","held","left","other","held"]');
  });

  test(`${runtime}: time in a finished cell's callback doesn't count as microtasks of the interrupted work`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // The timer's callback is called from a reaction, so the event loop doesn't
    // turn between the two questions.
    const answers = await k.value(`__cdpk.begin(777);
      const { default: ask } = await import(${ASK});
      const timer = setTimeout(() => { for (const end = Date.now() + 20; Date.now() < end;); }, 60_000);
      const answers = [];
      // With no frames below: a gap between two microtasks.
      const gap = ask.bind(null, Date.now(), answers);
      // V8 adds the awaiting cell's frame to a chain it can follow to it.
      await new Promise((done) => {
        Promise.resolve().then(gap).then(() => timer._onTimeout()).then(() => {}).then(gap).then(() => done());
      });
      clearTimeout(timer);
      JSON.stringify(answers)`);
    assert.equal(answers, '["idle","idle"]');
  });

  test(`${runtime}: a callback of stopped work counts as microtasks, and one of no work is held`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const answers = await k.value(`const { default: ask } = await import(${ASK});
      const answers = [];
      __cdpk.abortSignal(false, [777]);
      __cdpk.begin(777);
      // Set after the interrupt that stopped its work, so it calls back.
      const timer = setTimeout(() => { for (const end = Date.now() + 20; Date.now() < end;); }, 60_000);
      const gap = ask.bind(null, Date.now(), answers, []);
      await new Promise((done) => {
        Promise.resolve().then(gap).then(() => timer._onTimeout()).then(() => {}).then(gap).then(() => done());
      });
      clearTimeout(timer);
      // Of no work, as a timer a library sets while it loads.
      __cdpk.begin();
      await new Promise((done) => setTimeout(() => (ask(Date.now(), answers, []), done()), 1));
      JSON.stringify(answers)`);
    assert.equal(answers, '["idle","held","held"]');
  });

  test(`${runtime}: a cell's frame far below the runtime's is found`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // Each emit() is a frame of the runtime's, and the cell's is below them.
    const answers = await k.value(`const { EventEmitter } = await import("node:events");
      const { default: ask } = await import(${ASK});
      const answers = [];
      const since = Date.now() - 2_000;
      let call = () => {};
      // A callback of other work has been found by this interrupt.
      __cdpk.begin(777);
      await new Promise((done) => setTimeout(() => (ask(since, answers, []), done()), 1));
      call = ask.bind(null, since, answers, []);
      for (let i = 0; i < 40; i++) {
        const emitter = new EventEmitter().on("x", call);
        // Bound, so no frame of the cell's is added.
        call = emitter.emit.bind(emitter, "x");
      }
      call();
      JSON.stringify(answers)`);
    assert.equal(answers, '["left","held"]');
  });

  /**
   * Interrupts a waiting cell, with `answers` in place of what the runtime
   * would say; the last comes after the host's deadline. Returns how often it
   * was asked.
   */
  const answered = async (t: TestContext, answers: string[]) => {
    const k = await launch(t, runtime);
    await k.value(`globalThis.asked = 0;
      __cdpk.interrupting = () => {
        const answers = ${JSON.stringify(answers)};
        const answer = answers[asked++];
        if (asked === answers.length) for (const end = Date.now() + 2_100; Date.now() < end;);
        return answer ?? "other";
      };
      0`);
    const { reply } = await k.start(`console.log("in"); await new Promise((r) => (globalThis.keep = r));`, "in");
    await interrupt(k.target, reply, "the cell");
    return await k.value("asked");
  };
  const terminations = (send: { mock: { calls: { arguments: unknown[] }[] } }) =>
    send.mock.calls.filter((call) => call.arguments[0] === "Runtime.terminateExecution").length;

  test(`${runtime}: nothing is terminated at the deadline while a finished cell's code runs`, { skip }, async (t) => {
    const send = t.mock.method(CdpSession.prototype, "send");
    // Also not on "nothing runs", which is then a gap between its callbacks.
    await Promise.all([["left"], ["left", "idle"], ["other"], ["other", "idle"]].map((answers) => answered(t, answers)));
    assert.equal(terminations(send), 0);
  });

  test(`${runtime}: a finished cell's code neither counts towards "nothing runs" nor resets the count`, { skip }, async (t) => {
    // The 20th "idle" or "left" is the last answer asked for.
    const answers = [...Array<string>(10).fill("idle"), ...Array<string>(9).fill("left"), "other", "left"];
    assert.equal(await answered(t, [...answers, "other"]), answers.length);
  });

  test(`${runtime}: a loop that read ganymede.signal and ignores it stops, by repeated interrupts`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await stop(k, `ganymede.signal; ${loop(`${busy()} await new Promise((r) => setTimeout(r, 100));`)}`, "the loop");
    await stopsInTime(k, "the loop");
    // In a timer callback, once an interrupt has stopped the cell.
    await stop(
      k,
      `ganymede.signal; globalThis.n = 0;
       setInterval(() => { n++; ${busy()} }, 100);
       console.log("in");
       await new Promise((r) => (globalThis.keep = r));`,
      "the cell",
    );
    await stopsInTime(k, "the interval");
  });

  test(`${runtime}: a loop on node:timers/promises stops, by repeated interrupts`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await stop(
      k,
      loop(`${busy()} await nap(100);`, `const { setTimeout: nap } = await import("node:timers/promises");`),
      "the loop",
    );
    await stopsInTime(k, "the loop");
  });

  test(`${runtime}: a loop in a listener on an earlier cell's object stops`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // On Node a server's listeners run as the work that made it.
    await k.value(`const http = await import("node:http");
      globalThis.server = http.createServer();
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      0`);
    await stops(
      k,
      `globalThis.n = 0;
       server.on("request", async () => {
         for (;;) { ${busy()} ${TURN} if (++n === 3) console.log("in"); }
       });
       await fetch("http://127.0.0.1:" + server.address().port + "/");`,
      "the listener",
    );
  });

  test(`${runtime}: an interact function that blocks in runtime calls and yields stops`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await stops(
      k,
      `const { execSync } = await import("node:child_process");
       globalThis.n = 0;
       await ganymede.controls.interact(async () => {
         for (;;) {
           execSync("sleep 0.05");
           await new Promise((r) => setImmediate(r));
           if (++n === 3) console.log("in");
         }
       }, { x: ganymede.controls.slider() });`,
      "interact",
    );
  });

  test(`${runtime}: a cell looping in a function bound to an earlier cell's async context stops`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`const { AsyncResource } = await import("node:async_hooks");
      globalThis.bound = AsyncResource.bind(() => { console.log("in"); for (;;); });
      0`);
    const { reply } = await k.start("bound()", "in");
    await interrupt(k.target, reply, "the loop");
    assert.equal(await k.value("1 + 1"), 2);
  });

  test(`${runtime}: loops that sleep, call an earlier cell's function or run side by side stop`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await stops(k, loop("await new Promise((r) => setTimeout(r, 150));"), "a long sleep");
    await k.value(`globalThis.nap = () => new Promise((r) => setTimeout(r, 1)); 0`);
    await stops(k, loop("await nap();"), "an earlier cell's function");
    // As an argument to a built-in, the cell's own code is one frame further out.
    await stops(k, loop("await new Promise(setImmediate);"), "a timer function passed on");
    // The cell's own eval is the cell's, also with nothing but eval'd frames.
    await stops(k, loop(`await new Promise((r) => eval("setTimeout(r, 1)"));`), "a timer set by eval");
    await stops(
      k,
      `globalThis.n = 0;
       await eval("(async () => { for (;;) { await new Promise((r) => setTimeout(r, 1)); if (++n === 3) console.log('in'); } })()");`,
      "an eval'd loop",
    );
    // Left to itself, its stack has nothing but eval'd frames.
    await stops(
      k,
      `globalThis.n = 0;
       eval("(async () => { for (;;) { await new Promise((r) => setTimeout(r, 1)); ++n; } })()");
       console.log("in");
       // Held: a promise nothing holds is collected, which ends the cell, and
       // the loop then goes on, rightly.
       await new Promise((r) => (globalThis.keep = r));`,
      "a detached eval'd loop",
    );
    await stops(
      k,
      `globalThis.n = 0;
       await Promise.all([1, 2, 3, 4].map(async () => {
         for (;;) { await nap(); if (++n === 8) console.log("in"); }
       }));`,
      "four loops",
    );
    await stops(k, `globalThis.n = 0; const t = setTimeout(() => { if (++n === 3) console.log("in"); t.refresh?.(); }, 5);
      if (!t.refresh) setInterval(() => { if (++n === 3) console.log("in"); }, 5);
      await new Promise((r) => (globalThis.keep = r));`, "a timeout that refreshes itself");
  });

  test(`${runtime}: a loop that waits on a file is reported interrupted, and the next cell runs`, { skip }, async (t) => {
    for (let attempt = 1;; attempt++) {
      const k = await launch(t, runtime);
      try {
        await stop(k, loop(`await fsp.readFile(${FILE});`, `const fsp = await import("node:fs/promises");`), "readFile");
        assert.equal(await k.value("1 + 1"), 2);
        return;
      } catch (err) {
        // Deno itself sometimes exits here, with or without the timers
        // wrapped: try again in a new kernel, if the kernel reports that.
        if (runtime !== "deno" || attempt === 3) throw err;
        await k.until(() => k.exits.length > 0, "the exit").catch(() => {
          throw err;
        });
      }
    }
  });

  test(`${runtime}: a cell stops whatever it did to Error`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value("Error.stackTraceLimit = 0; 0");
    await stops(k, LOOPS.setImmediate, "with no stack traces");
    assert.equal(await k.value("Error.stackTraceLimit"), 0);
    await k.value("Object.freeze(Error); 0");
    assert.equal(await k.value("await new Promise((r) => setTimeout(r, 1, 1))"), 1);
    await stops(k, LOOPS.setImmediate, "with Error frozen");
  });

  test(`${runtime}: a cell that reads ganymede.signal stops by itself, and cleans up`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const { reply } = await k.start(
      `globalThis.cleaned = false;
       const nap = (ms) => new Promise((r) => setTimeout(r, ms));
       console.log("in");
       // The sleep under way when the interrupt comes ends too.
       while (!ganymede.signal.aborted) await nap(100);
       await nap(20);
       cleaned = true;`,
      "in",
    );
    // In its sleep: interrupted while its own code runs, it is terminated.
    await sleep(30);
    await interrupt(k.target, reply, "the loop");
    // Not polled at once: a new cell brings a new signal, which the loop would read.
    await sleep(400);
    await eventually(k, "cleaned", "the cleanup didn't finish");
  });

  test(`${runtime}: reading ganymede.signal, also through a helper, keeps a cell's timers`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const calls = (code: string) =>
      k.value(`__cdpk.begin(777); ${code};
        let fired = false; setTimeout(() => (fired = true), 1);
        ${STOPPING}; __cdpk.abortSignal(false, [777]);
        ${NAP} await nap(30); fired`);
    assert.equal(await calls("0"), false);
    assert.equal(await calls("ganymede.signal"), true, "the getter");
    assert.equal(await calls("ganymede.sql`select 1`.catch(() => {})"), true, "ganymede.sql");
    assert.equal(await calls("ganymede.host({ timeout: 1 }).catch(() => {})"), true, "ganymede.host()");
  });

  test(`${runtime}: a library's timer set by the interrupted cell still calls back`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await stop(
      k,
      `const library = await import(${LIBRARY});
       library.later(() => (globalThis.library = true), 300);
       library.throughBuiltin(() => (globalThis.builtin = true), 300);
       library.generated(() => (globalThis.generated = true), 300);
       setTimeout(() => (globalThis.own = true), 200);
       console.log("in");
       for (;;) ${TURN}`,
      "the loop",
    );
    await eventually(k, "globalThis.library === true", "the library's timer didn't call back");
    await eventually(k, "globalThis.builtin === true", "the timer the library had a built-in set didn't call back");
    await eventually(k, "globalThis.generated === true", "the timer of the library's new Function didn't call back");
    assert.equal(await k.value("globalThis.own"), undefined, "the cell's own timer called back");
  });

  test(`${runtime}: an interrupted import, and a shared promise, serve a later cell`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // A termination can land in the module's own top level, on its way from
    // one sleep to the next, and then no import of it ever settles. It is rare
    // (about 1 in 30), so another module does.
    for (let attempt = 1;; attempt++) {
      const { url, finish } = slow();
      await stop(k, `await import(${url});`, "the import");
      const x = await k.value(`${finish} await Promise.race([
        import(${url}).then((m) => m.x),
        new Promise((r) => setTimeout(r, 3_000, "stuck")),
      ])`);
      if (x === 1) break;
      assert.ok(x === "stuck" && attempt < 5, `import ${attempt}: ${x}`);
    }
    await stop(k, `const s = await import(${SHARED}); console.log("in"); await s.get();`, "the first caller");
    assert.equal(await k.value(`await (await import(${SHARED})).get()`), 1);
  });

  test(`${runtime}: a server an interrupted cell made serves a later cell's listener`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await stop(
      k,
      `const http = await import("node:http");
       globalThis.server = http.createServer();
       await new Promise((r) => server.listen(0, "127.0.0.1", r));
       console.log("in");
       for (;;) ${TURN}`,
      "the loop",
    );
    const body = await k.value(`server.on("request", async (q, r) => {
        await new Promise((d) => setTimeout(d, 10));
        r.end("ok");
      });
      await (await fetch("http://127.0.0.1:" + server.address().port + "/")).text()`);
    assert.equal(body, "ok");
  });

  test(`${runtime}: reading ganymede.signal later doesn't start a stopped loop again`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // On Node a server's listeners run as the work that made it.
    await stop(
      k,
      `const http = await import("node:http");
       globalThis.server = http.createServer();
       await new Promise((r) => server.listen(0, "127.0.0.1", r));
       globalThis.n = 0;
       console.log("in");
       // Long enough for the next cell to come before it fires.
       for (;;) { await new Promise((r) => setTimeout(r, 1_000)); n++; }`,
      "the loop",
    );
    const body = await k.value(`server.on("request", (q, r) => {
        ganymede.signal;
        r.end("ok");
      });
      await (await fetch("http://127.0.0.1:" + server.address().port + "/")).text()`);
    assert.equal(body, "ok");
    await sleep(1_200);
    assert.equal(await k.value("n"), 0, "the loop ran on");
  });

  test(`${runtime}: a cell that ends by itself during an interrupt keeps its timers`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // The interrupt can stop the cell before it ends (about 1 in 60): again then.
    for (let attempt = 1;; attempt++) {
      const { reply } = await k.start(
        `const library = await import(${LIBRARY});
         globalThis.ticks = 0; globalThis.once = false;
         setInterval(() => ticks++, 5);
         setTimeout(() => (globalThis.once = true), 1);
         console.log("in");
         // Ends before the interrupt has seen enough of it to give up.
         await new Promise((r) => library.later(r, 10));`,
        "in",
      );
      const [settled] = await Promise.allSettled([reply, bounded(k.target.interrupt(), "the interrupt")]);
      if (settled.status === "fulfilled") break;
      assert.ok(settled.reason instanceof Interrupted && attempt < 10, String(settled.reason));
    }
    await eventually(k, "globalThis.once === true", "the timeout was dropped");
    const ticks = await k.value("ticks") as number;
    await eventually(k, `ticks > ${ticks + 3}`, "the interval was stopped");
  });

  test(`${runtime}: a timeout that fires while its work is being stopped waits, unless cleared`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    let n = 800;
    // A number of its own for each: a stopped one is never used again.
    // `held` runs while the timeout is held back, `after` right after the
    // interrupt ends.
    const run = async (set: string, { held = "0", after = "0", abandoned = false } = {}) =>
      JSON.parse(String(
        await k.value(`const fired = [];
          const work = ${++n};
          __cdpk.begin(work);
          const id = ${set}(() => fired.push(1), 1);
          ${NAP}
          const wait = () => new Promise((r) => __cdpk.begin(778) && setTimeout(r, 30));
          __cdpk.interrupting(1e9, 0, Date.now(), 1e6, [work]);
          await wait();
          const meanwhile = fired.length;
          ${held};
          let atOnce;
          // From an immediate: a timer that is due then fires before the
          // immediates the interrupt's end queues.
          await new Promise((r) => __cdpk.begin(778) && setImmediate(() => {
            __cdpk.abortSignal(false, ${abandoned ? "[work]" : "[]"});
            atOnce = fired.length;
            ${after};
            r();
          }));
          await nap(30);
          JSON.stringify([meanwhile, atOnce, fired.length])`),
      ));
    assert.deepEqual(await run("setTimeout"), [0, 0, 1], "ended by itself");
    assert.deepEqual(await run("setTimeout", { abandoned: true }), [0, 0, 0], "stopped");
    assert.deepEqual(await run("setTimeout", { held: "clearTimeout(id)" }), [0, 0, 0], "clearTimeout");
    // As an abort listener would.
    assert.deepEqual(await run("setTimeout", { after: "clearTimeout(id)" }), [0, 0, 0], "cleared after");
    // Node also takes the number.
    assert.deepEqual(await run("setTimeout", { held: "clearTimeout(+id)" }), [0, 0, 0], "by number");
    assert.deepEqual(await run("setTimeout", { held: "clearTimeout(String(+id))" }), [0, 0, 0], "by string");
    assert.deepEqual(await run("setTimeout", { held: "clearInterval(id)" }), [0, 0, 0], "clearInterval");
    assert.deepEqual(await run("setImmediate", { held: "clearImmediate(id)" }), [0, 0, 0], "clearImmediate");
    assert.deepEqual(await run("setImmediate", {}), [0, 0, 1], "an immediate");
    // Fires again while held: once all the same.
    assert.deepEqual(await run("setTimeout", { held: "id.refresh(); await wait()" }), [0, 0, 1], "refreshed");
    const due = "id.refresh(); for (const end = Date.now() + 5; Date.now() < end;);";
    assert.deepEqual(await run("setTimeout", { after: due }), [0, 0, 1], "refreshed, then due first");
    // It reads the signal after the timeout was held, so it isn't stopped.
    const read = "__cdpk.begin(work); ganymede.signal";
    assert.deepEqual(await run("setTimeout", { held: read, abandoned: true }), [0, 0, 1], "read the signal");
    // It read the signal before: not held at all.
    assert.deepEqual(await run("(ganymede.signal, setTimeout)"), [1, 1, 1], "read the signal before");
    // Deno's close() leaves no sign on the timeout.
    if (runtime === "node") {
      assert.deepEqual(await run("setTimeout", { held: "id.close()" }), [0, 0, 0], "close");
    }
  });

  test(`${runtime}: a timeout held back calls back in its own async context`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const seen = await k.value(`const { AsyncLocalStorage } = await import("node:async_hooks");
      const als = new AsyncLocalStorage();
      let seen;
      __cdpk.begin(777);
      als.run("mine", () => setTimeout(() => (seen = als.getStore()), 1));
      ${NAP}
      ${STOPPING};
      await new Promise((r) => __cdpk.begin(778) && setTimeout(r, 30));
      __cdpk.abortSignal(false, []);
      await nap(30);
      seen`);
    assert.equal(seen, "mine");
  });

  test(`${runtime}: an interrupted cell's interval is cleared, and its timeouts aren't held`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await stop(
      k,
      `(() => {
         const tick = () => {}; const late = () => {};
         globalThis.interval = new WeakRef(tick); globalThis.timeout = new WeakRef(late);
         setInterval(tick, 5); setTimeout(late, 100);
       })();
       console.log("in"); await new Promise((r) => (globalThis.keep = r));`,
      "the cell",
    );
    // Not after a fixed time: on a busy machine the timers fire late.
    for (const end = Date.now() + 10_000;;) {
      await sleep(150);
      await k.target.debug.send("HeapProfiler.collectGarbage", {});
      const held = await k.value("['interval', 'timeout'].filter((name) => globalThis[name].deref() !== undefined).join()");
      if (held === "") break;
      assert.ok(Date.now() < end, `still held: ${held}`);
    }
  });

  test(`${runtime}: a comm handler that loops stops, and the next handler and cell run`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`globalThis.n = 0;
      jupyter.comm.registerTarget("loops", async () => {
        for (;;) { ${TURN} if (++n === 3) console.log("in"); }
      });
      jupyter.comm.registerTarget("next", async () => { ${TURN} globalThis.next = true; });
      0`);
    const handler = comm(k.target, "comm_open", { comm_id: "a", target_name: "loops", data: {} });
    handler.catch(() => {
      // Checked by interrupt().
    });
    await k.until(() => k.output.stdout.includes("in"), "the handler");
    await interrupt(k.target, handler, "the handler");
    const n = await k.value("n");
    await sleep(110);
    assert.equal(await k.value("n"), n, "the handler ran on");
    await bounded(comm(k.target, "comm_open", { comm_id: "b", target_name: "next", data: {} }), "the next handler");
    assert.equal(await k.value("globalThis.next"), true);
  });

  test(`${runtime}: an interact whose first run was interrupted still reruns`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await stop(
      k,
      `globalThis.slider = ganymede.controls.slider(); globalThis.seen = [];
       await ganymede.controls.interact(async ({ x }) => {
         console.log("in");
         await new Promise((r) => setTimeout(r, 150));
         seen.push(x);
       }, { x: slider });`,
      "interact",
    );
    await comm(k.target, "comm_msg", {
      comm_id: await k.value("slider.id"),
      data: { method: "update", state: { value: 5 }, buffer_paths: [] },
    });
    await eventually(k, "seen.includes(5)", "the control is dead");
  });

  test(`${runtime}: a cell's timers work as the runtime's`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const out = await k.value(`const { promisify } = await import("node:util");
      const out = [];
      out.push(await promisify(setTimeout)(1, "promisified"));
      await new Promise((r) => setTimeout((a, b) => (out.push(a + b), r()), 1, "extra ", "args"));
      clearTimeout(setTimeout(() => out.push("cleared"), 1));
      const timer = setTimeout(() => out.push("late"), 5);
      out.push(timer.unref?.().ref().refresh().hasRef() ?? true);
      await new Promise((r) => setTimeout(r, 30));
      out.push(setTimeout.name, clearTimeout.name);
      JSON.stringify(out)`);
    assert.deepEqual(JSON.parse(String(out)), ["promisified", "extra args", true, "late", "setTimeout", "clearTimeout"]);
  });
}

// Too few such callbacks fit in the host's 2 s for 20 "nothing runs" (#667).
// Where its last answer lands is chance, so four kernels at once. After
// spawnSync() a question is answered at a call of the wrapper's own, past the
// callback.
test("intervals of callbacks that block for a while go on", async (t) => {
  const calls = ['execSync("sleep 0.3")', 'spawnSync("sleep", ["0.3"])'];
  const runtimes = hasDeno ? ["node", "deno"] as const : ["node"] as const;
  await Promise.all(runtimes.flatMap((runtime) => calls.map(async (call) => {
    const k = await launch(t, runtime);
    const name = call.slice(0, call.indexOf("("));
    await k.value(`const { ${name} } = await import("node:child_process");
      globalThis.t = 0;
      setInterval(() => { ${call}; t++; }, 1);
      0`);
    const { reply } = await k.start(`console.log("in"); await new Promise((r) => (globalThis.keep = r));`, "in");
    // Into a sleep: "in" arrives as one run ends, and a question asked then is
    // answered before the next blocks, and again after: "other", at once.
    await sleep(150);
    await interrupt(k.target, reply, "the cell");
    await eventually(k, `t > ${await k.value("t") as number}`, `${runtime}: the ${name}() interval was ended`);
  })));
});

test("launchCommand gives only the host's own node below 24 the AsyncContextFrame flag", () => {
  const flag = "--experimental-async-context-frame";
  const host = !process.versions.deno && Number(process.versions.node.split(".")[0]) < 24;
  assert.equal(launchCommand("node", "/x/bootstrap.mjs").args.includes(flag), host);
  assert.ok(!launchCommand("node", "/x/bootstrap.mjs", { executable: "/opt/node" }).args.includes(flag));
  assert.ok(!launchCommand("deno", "/x/bootstrap.mjs").args.includes(flag));
});
