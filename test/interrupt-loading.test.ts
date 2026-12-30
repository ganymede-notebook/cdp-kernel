// An interrupt leaves alone the libraries the kernel loads on first use (#661):
// a module whose evaluation is terminated never finishes, and every later
// import of it waits forever. A cell's own code is still terminated.
import { type TestContext, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { KernelCore } from "../src/kernel-core.ts";
import { Interrupted, Target } from "../src/target.ts";
import { FakeChannels } from "./fake-channels.ts";
import { bounded, hasDeno, interrupt, launch, sleep } from "./interrupt-harness.ts";

type Kernel = Awaited<ReturnType<typeof launch>>;

const dir = mkdtempSync(join(tmpdir(), "cdpk-load-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
let modules = 0;
/** A new module each time, standing for a library, as the source of a `start` for load(). */
function library(code: string): string {
  const path = join(dir, `library-${++modules}.mjs`);
  writeFileSync(path, `${code}\nexport const x = 1;\n`);
  return `() => import(${JSON.stringify(pathToFileURL(path).href)})`;
}
const BUSY = "const busy = (ms) => { for (const end = Date.now() + ms; Date.now() < end;); };";
const TIMER = "await new Promise((r) => setTimeout(r, 5));";
/** Busy in its own top level when it says it is in: a termination there breaks it. */
const busyLibrary = () => library(`${BUSY} console.log("in"); busy(200); ${TIMER} busy(20);`);
/** Waits on timers until a later cell lets it go. */
const waitingLibrary = () =>
  library(`console.log("in"); while (!globalThis.release) ${TIMER} globalThis.loaded = true;`);
/** Blocks the thread in native code for `ms`, as an install does. */
const block = (ms: number) => `spawnSync(${JSON.stringify(process.execPath)}, ["-e", "setTimeout(() => {}, ${ms})"]);`;
const blockingCode = (code: string) => library(`import { spawnSync } from "node:child_process";\n${BUSY} console.log("in"); ${code}`);
/** Blocks past an interrupt's deadline, then only waits: nothing runs when most questions are answered. */
const blockingLibrary = () => blockingCode(`${block(2_500)} for (let i = 0; i < 50; i++) ${TIMER}`);
const microtasks = (ms: number) => `for (const end = Date.now() + ${ms}; Date.now() < end;) await null;`;
/** Blocks past a second, then stays in microtasks. */
const microtaskLibrary = () => blockingCode(`${block(1_200)} ${microtasks(300)}`);
/** Blocks in the middle of its microtasks: a second passes there with few answers. */
const splitLibrary = (ms: number) => blockingCode(`${microtasks(60)} ${block(ms)} ${microtasks(60)}`);
/** Two installs, one after the other: the event loop doesn't turn between them. */
const installingLibrary = () => blockingCode(`busy(200); ${block(1_200)} ${block(1_200)} busy(20); ${TIMER}`);
/** Code made at run time, as Vega's expressions are, running as the library loads. */
const generatingLibrary = () =>
  library(`new Function("log", "log('in'); for (const end = Date.now() + 200; Date.now() < end;);")(console.log); ${TIMER}`);

/**
 * Holds what ganymede.chart and ganymede.sql import until a cell runs LET_GO,
 * and says when it is asked for: the real load can end before an interrupt
 * does. In a module, as a cell's own code would be terminated. A cell's own
 * imports are held too.
 */
const HOLD = `await (${
  library(`globalThis.held = true;
    const load = __cdpk.import;
    __cdpk.import = async (...args) => {
      if (held) console.log("in");
      while (held) await new Promise((r) => setTimeout(r, 5));
      return load(...args);
    };`)
})();`;
const LET_GO = "globalThis.held = false;";

/**
 * A result that shows once a new library has loaded, which `release` lets
 * happen. The library is a module: a cell's own code would be terminated.
 */
const slowResult = (start = waitingLibrary()) => `({ [Symbol.for("Jupyter.display")]: () => {
  globalThis.pending = __cdpk.load(${start});
  return __cdpk.unlessStopped(pending).then(() => (globalThis.shown = true, { "text/plain": "loaded" }));
} })`;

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
    for (const end = Date.now() + 30_000; Date.now() < end; await sleep(5)) {
      const found = channels.published.some((m) =>
        m.parentHeader.msg_id === id && m.header.msg_type === "stream" && String(m.content.text).includes(line)
      );
      if (found) return;
    }
    assert.fail(`no ${line}`);
  };
  const interrupt = () =>
    bounded(channels.replyOf("interrupt_reply", channels.push("control", "interrupt_request")), "the interrupt");
  /** The text of every execute_result so far, whichever cell's. */
  const results = () =>
    channels.published.filter((m) => m.header.msg_type === "execute_result")
      .map((m) => (m.content.data as Record<string, unknown>)["text/plain"]);
  return { send, reply, printed, interrupt, results };
}

/** Starts `code`, which prints "in", and interrupts it. */
async function stop(k: Kernel, code: string, what: string) {
  const { reply } = await k.start(code, "in");
  await interrupt(k.target, reply, what);
}

const SPEC = `ganymede.chart({
  data: { values: [{ a: "x", b: 2 }] }, mark: "bar",
  encoding: { x: { field: "a", type: "nominal" }, y: { field: "b", type: "quantitative" } },
})`;
const drawn = (chart: string) => `(await ganymede.format(${chart}))["image/svg+xml"].startsWith("<svg")`;
const CHART = drawn(SPEC);
/** The chart an earlier cell declared. */
const CHART_DRAWN = drawn("chart");
/** A server for a chart's data: it counts the requests, says "in" and answers once \`release\` is set. */
const DATA_SERVER = `const http = await import("node:http");
  globalThis.requests = 0;
  const server = http.createServer((q, r) => {
    requests++;
    console.log("in");
    (function answer() { if (release) r.end('[{"a":"x","b":2}]'); else setTimeout(answer, 5); })();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));`;
const URL_CHART = `ganymede.chart({
  data: { url: "http://127.0.0.1:" + server.address().port + "/data.json" }, mark: "bar",
  encoding: { x: { field: "a", type: "nominal" }, y: { field: "b", type: "quantitative" } },
})`;
const SQL = "(await ganymede.sql`select 1 as x`).rows[0].x === 1";
/**
 * The first uses of the kernel's libraries, each with a later use, true when it
 * worked. DuckDB is loaded without a query: an interrupt in its own code can
 * still end Deno.
 */
const FIRST_USES = {
  "ganymede.chart": { first: CHART, later: CHART },
  "ganymede.sql": { first: "!!(await ganymede.sql.connection())", later: SQL },
};
/** When in the load to interrupt, as parts of the time it takes on this machine. */
const MOMENTS = [0.05, 0.2, 0.35, 0.5, 0.65, 0.8];

for (const runtime of ["node", "deno"] as const) {
  const skip = runtime === "deno" && !hasDeno;

  for (const [name, { first: code, later }] of Object.entries(FIRST_USES)) {
    test(`${runtime}: an interrupt at any moment of the first ${name} load leaves it usable`, { skip }, async (t) => {
      // The first kernel may also install the packages.
      const first = async () => {
        const k = await launch(t, runtime);
        const start = Date.now();
        assert.equal((await bounded(k.evaluate(code), name, 120_000)).result.value, true);
        k.target.kill();
        return Date.now() - start;
      };
      await first();
      const takes = await first();
      for (const moment of MOMENTS) {
        const what = `${name} interrupted after ${Math.round(moment * takes)} of ${takes} ms`;
        const k = await launch(t, runtime);
        await k.value("globalThis.earlier = 7; 0");
        const reply = k.evaluate(code).catch((err: Error) => err);
        await sleep(moment * takes);
        await bounded(k.target.interrupt(), what);
        await bounded(reply, what);
        const next = await bounded(k.evaluate(later), `after ${what}`, 30_000);
        assert.equal(next.result.value, true, `after ${what}: ${JSON.stringify(next.exceptionDetails)}`);
        assert.equal(await k.value("earlier"), 7, what);
        assert.equal(k.exits.length, 0, what);
        k.target.kill();
      }
    });
  }

  test(`${runtime}: an interrupt while a library evaluates leaves it to later cells`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const starts = {
      busy: busyLibrary(),
      generating: generatingLibrary(),
      blocking: blockingLibrary(),
      microtask: microtaskLibrary(),
      split: splitLibrary(1_200),
      // The first answer after the block is past the interrupt's deadline.
      "split past the deadline": splitLibrary(2_500),
      // Past the 100 answers over 1 s that end a cell's loop of microtasks.
      "long microtask": blockingCode(microtasks(2_500)),
    };
    for (const [what, start] of Object.entries(starts)) {
      await stop(k, `await __cdpk.unlessStopped(__cdpk.load(${start}));`, `the ${what} load`);
      assert.equal(await k.value(`(await __cdpk.load(${start})).x`), 1, what);
    }
    assert.equal(k.exits.length, 0);
  });

  test(`${runtime}: the cell that waits for a load stops at once, and the load goes on`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const start = waitingLibrary();
    const { reply } = await k.start(`await __cdpk.load(${start});`, "in");
    const at = Date.now();
    await interrupt(k.target, reply, "the cell");
    const took = Date.now() - at;
    assert.ok(took < 1_000, `the interrupt took ${took} ms`);
    assert.equal(await k.value("globalThis.loaded"), undefined, "the interrupt waited for the load");
    assert.equal(await k.value(`globalThis.release = true; (await __cdpk.load(${start})).x`), 1);
  });

  // What the code after the wait would do mustn't happen: the cell is reported
  // Interrupted. A later cell's same wait settles after it would have.
  const WAITS = {
    "a chart": { wait: "await ganymede.format(chart)", later: CHART_DRAWN },
    "ganymede.sql.connection()": { wait: "await ganymede.sql.connection()", later: "!!(await ganymede.sql.connection())" },
    // The later query opens a new database, after the first one has opened.
    "ganymede.sql.close()": { wait: "ganymede.sql.connection(); await ganymede.sql.close()", later: SQL },
  };
  for (const [name, { wait, later }] of Object.entries(WAITS)) {
    test(`${runtime}: the code after an interrupted wait for ${name} doesn't run`, { skip }, async (t) => {
      const k = await launch(t, runtime);
      await k.value(`${HOLD} globalThis.chart = ${SPEC}; 0`);
      await stop(k, `${wait}; globalThis.after = true;`, name);
      assert.equal(await k.value(`${LET_GO} ${later}`), true);
      assert.equal(await k.value("globalThis.after"), undefined);
    });
  }

  test(`${runtime}: a stopped cell's wait for Plot's document ends before plot() runs`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`${HOLD} globalThis.plots = 0;
      globalThis.Plot = { barY() {}, plot: () => (plots++, { outerHTML: '<svg width="1" height="1"></svg>' }) }; 0`);
    await stop(k, "await ganymede.format(ganymede.chart(Plot, {}));", "the cell");
    assert.equal(await k.value(`${LET_GO} ${drawn("ganymede.chart(Plot, {})")}`), true);
    assert.equal(await k.value("plots"), 1);
  });

  test(`${runtime}: a stopped cell's wait for Vega ends before the chart is rendered`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // Rendering it fetches its data.
    await k.value(`${DATA_SERVER} ${HOLD} globalThis.release = true; globalThis.chart = ${URL_CHART}; 0`);
    await stop(k, "await ganymede.format(chart);", "the cell");
    assert.equal(await k.value(`${LET_GO} ${CHART}`), true);
    // A request would take some turns of the loop to arrive.
    await sleep(200);
    assert.equal(await k.value("requests"), 0);
  });

  test(`${runtime}: the code after an interrupted wait for a render's data doesn't run`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    assert.equal(await k.value(CHART), true);
    await k.value(`${DATA_SERVER} globalThis.release = false; globalThis.chart = ${URL_CHART}; 0`);
    // It says "in" when the data is asked for, so the render is under way.
    await stop(k, "await ganymede.format(chart); globalThis.after = true;", "the render");
    assert.equal(await k.value(`release = true; ${CHART_DRAWN}`), true);
    assert.equal(await k.value("globalThis.after"), undefined);
  });

  // The stopped cell's context lives on in what it made.
  test(`${runtime}: a callback a stopped cell left gets its waits`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await stop(
      k,
      `const { AsyncLocalStorage } = await import("node:async_hooks");
       globalThis.later = AsyncLocalStorage.bind(() => ganymede.sql.connection());
       console.log("in"); await new Promise((r) => (globalThis.keep = r));`,
      "the cell",
    );
    assert.equal(await k.value("!!(await later())"), true);
  });

  test(`${runtime}: a cell that read ganymede.signal goes on after its wait`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`${HOLD} 0`);
    await stop(k, "ganymede.signal; await ganymede.sql.connection(); globalThis.after = true;", "the cell");
    assert.equal(await k.value(`${LET_GO} !!(await ganymede.sql.connection())`), true);
    assert.equal(await k.value("globalThis.after"), true);
  });

  test(`${runtime}: a wait that comes due during an interrupt waits for its end`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value("await ganymede.sql.connection(); 0");
    let work = 700;
    // As an interrupt of `work` goes, which ends with it stopped or ended by itself.
    const run = async (stopped: boolean, setup = "") =>
      String(
        await k.value(`const work = ${++work}; let came = false;
          __cdpk.begin(work);
          ${setup};
          ganymede.sql.connection().then(() => (came = true));
          __cdpk.interrupting(1e9, 0, Date.now(), 1e6, [work]);
          __cdpk.begin(699);
          await ganymede.sql.connection();
          const meanwhile = came;
          __cdpk.abortSignal(false, ${stopped} ? [work] : []);
          await new Promise((r) => setTimeout(r, 20));
          JSON.stringify([meanwhile, came])`),
      );
    assert.equal(await run(false), "[false,true]", "ended by itself");
    assert.equal(await run(true), "[false,false]", "stopped");
    // It goes on by itself, so it isn't held.
    assert.equal(await run(true, "ganymede.signal"), "[true,true]", "read the signal");
  });

  test(`${runtime}: a chart whose render an interrupt terminated can be drawn again`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // Plot is the cell's own: its first plot() never returns.
    await k.value(`let plotted = false;
      const Plot = { barY() {}, plot() {
        if (!plotted) { plotted = true; console.log("in"); for (;;); }
        return { outerHTML: '<svg width="1" height="1"></svg>' };
      } };
      globalThis.chart = ganymede.chart(Plot, {}); 0`);
    await stop(k, "await ganymede.format(chart);", "the render");
    assert.equal(await k.value(CHART_DRAWN), true);
  });

  const LOOPS = {
    "a busy loop": `console.log("in"); for (;;);`,
    "a busy loop after a timer": `${TIMER} console.log("in"); for (;;);`,
    "a loop of awaits": `console.log("in"); for (;;) await null;`,
  };
  for (const [name, loop] of Object.entries(LOOPS)) {
    test(`${runtime}: ${name} of a cell is terminated while a library loads`, { skip }, async (t) => {
      const k = await launch(t, runtime);
      // It waits for good: no loop of the cell's gets to let it go.
      await stop(k, `__cdpk.load(${waitingLibrary()}); ${loop}`, name);
      assert.equal(await k.value("1 + 1"), 2);
      assert.equal(k.exits.length, 0);
    });
  }

  // Loops of microtasks with no cell's frame, as the load's own have none: only
  // the load's are left alone.
  const AWAITS = {
    "a module's loop of awaits": "await spin();",
    "a module's loop that interact runs": "await ganymede.controls.interact(() => spin(), {});",
  };
  for (const [name, run] of Object.entries(AWAITS)) {
    test(`${runtime}: ${name} is terminated while a library loads`, { skip }, async (t) => {
      const k = await launch(t, runtime);
      const spinner = library('export const spin = async () => { console.log("in"); for (;;) await null; };');
      await stop(k, `const { spin } = await (${spinner})(); __cdpk.load(${waitingLibrary()}); ${run}`, name);
      assert.equal(await bounded(k.value("1 + 1"), "the next cell"), 2);
      assert.equal(k.exits.length, 0);
    });
  }

  // The load is past LOAD_ANSWERS and `patience` when the other microtasks run.
  // Theirs take more than LOAD_ANSWERS answers, and less than `patience`.
  test(`${runtime}: a module's brief loop beside a long load of microtasks leaves the load`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // The awaits are in a function that nothing awaits: V8's async stack would put
    // the cell's frame below one the cell awaits, which is terminated at once.
    const spinner = library(`export const spin = () => new Promise((done) => {
      (async () => {
        await new Promise((r) => (globalThis.go = r));
        ${microtasks(400)}
        done(globalThis.spun());
      })();
    });`);
    // It waits while the loop runs, so that every microtask then is the loop's.
    const start = blockingCode(`${microtasks(1_300)}
      await new Promise((r) => { globalThis.spun = r; go(); });
      ${microtasks(200)}`);
    // It waits for good after that, so that the interrupt is what ends it.
    const cell = `await Promise.all([spin(), __cdpk.load(${start})]); await new Promise((r) => (globalThis.keep = r));`;
    await stop(k, `const { spin } = await (${spinner})(); ${cell}`, "the cell");
    assert.equal(await bounded(k.value(`(await __cdpk.load(${start})).x`), "the load"), 1);
    assert.equal(k.exits.length, 0);
  });

  for (const apart of [0, 1_100]) {
    test(`${runtime}: two interrupts ${apart} ms apart leave a library that installs`, { skip }, async (t) => {
      const k = await launch(t, runtime);
      const start = installingLibrary();
      const { reply } = await k.start(`await __cdpk.load(${start});`, "in");
      const first = interrupt(k.target, reply, "the cell");
      await sleep(apart);
      await Promise.all([first, bounded(k.target.interrupt(), "the second interrupt")]);
      assert.equal(await k.value(`(await __cdpk.load(${start})).x`), 1);
      assert.equal(k.exits.length, 0);
    });
  }

  test(`${runtime}: a cell's loop far above its own frame is terminated while a library loads`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const deep = library('export const deep = (n) => { if (n > 0) return deep(n - 1); console.log("in"); for (;;); };');
    await stop(k, `const { deep } = await (${deep})(); __cdpk.load(${waitingLibrary()}); deep(100);`, "the loop");
    assert.equal(await bounded(k.value("1 + 1"), "the next cell"), 2);
  });

  // Its loop turns often enough that no answer ends the asking.
  test(`${runtime}: an interrupt ends soon after its deadline, while a library goes on loading`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const start = library(`import { stat } from "node:fs/promises";
      console.log("in");
      for (const end = Date.now() + 6_000; Date.now() < end;) {
        await stat("/");
        for (const pause = Date.now() + 15; Date.now() < pause;) await null;
      }`);
    const { reply } = await k.start(`await __cdpk.unlessStopped(__cdpk.load(${start}));`, "in");
    const at = Date.now();
    await interrupt(k.target, reply, "the cell");
    const took = Date.now() - at;
    assert.ok(took < 4_000, `the interrupt took ${took} ms`);
    assert.equal(await k.value(`(await __cdpk.load(${start})).x`), 1);
  });

  test(`${runtime}: a module's loop that begins as a load ends is stopped by the same interrupt`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const start = blockingCode(`${block(600)} setTimeout(() => { for (;;); }, 0);`);
    await stop(k, `await __cdpk.unlessStopped(__cdpk.load(${start}));`, "the cell");
    assert.equal(await bounded(k.value("1 + 1"), "the next cell"), 2);
    assert.equal(k.exits.length, 0);
  });

  test(`${runtime}: a load runs apart from the cell whose function starts it`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // Only the function's own frame: the cell's aren't below it.
    assert.equal(
      await k.value(`await __cdpk.load(async () => new Error().stack.split("\\n").filter((line) => /^ +at /.test(line)).length)`),
      1,
    );
    await stop(
      k,
      // Said once the function has returned: until then its frame is a cell's.
      `globalThis.loaded = __cdpk.load(() => {
         setTimeout(() => console.log("in"), 20);
         return new Promise((r) => setTimeout(r, 300, 1));
       });
       await __cdpk.unlessStopped(loaded);`,
      "the cell",
    );
    assert.equal(await k.value("await loaded"), 1);
  });

  test(`${runtime}: a load the cell's own loop kept from starting starts once that is terminated`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await stop(k, `globalThis.loaded = __cdpk.load(${library("")}); console.log("in"); for (;;);`, "the loop");
    assert.equal(await k.value("(await loaded).x"), 1);
  });

  // A formatting call is the host's, not the cell's.
  test(`${runtime}: an interrupted formatting call's wait never ends`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    const calls = [
      { format: "broadcastResult", start: waitingLibrary() },
      { format: "format", start: waitingLibrary() },
      // Loads while the interrupt is still asking, before the call is dropped.
      { format: "broadcastResult", start: blockingCode(block(600)) },
    ];
    for (const { format, start } of calls) {
      await k.value(`globalThis.release = false; 0`);
      const res = await k.evaluate(slowResult(start));
      k.output.stdout = "";
      const formatted = format === "format" ? k.target.format(res.result) : k.target.broadcastResult(1, res.result);
      const rejected = assert.rejects(formatted, Interrupted, format);
      await k.until(() => k.output.stdout.includes("in"), "the formatting");
      await bounded(k.target.interrupt(), "the interrupt");
      await bounded(rejected, format);
      await k.value(`globalThis.release = true; await pending; await new Promise((r) => setTimeout(r, 20)); 0`);
      assert.equal(await k.value("globalThis.shown"), undefined, `${format} went on`);
    }
    await k.target.flush();
    assert.deepEqual(k.messages.filter((m) => m.kind === "iopub" && m.msg_type === "execute_result"), []);
    const again = await k.evaluate(slowResult());
    await bounded(k.target.broadcastResult(2, again.result), "showing it again");
    await k.target.flush();
    assert.equal(k.messages.filter((m) => m.kind === "iopub" && m.msg_type === "execute_result").length, 1);
  });

  test(`${runtime}: a cell's result that was still loading when interrupted doesn't appear later`, { skip }, async (t) => {
    const k = kernel(t, runtime);
    const first = k.send(slowResult());
    await k.printed(first, "in");
    await k.interrupt();
    assert.equal((await k.reply(first)).status, "error");
    const second = k.send("globalThis.release = true; await pending; await new Promise((r) => setTimeout(r, 20));");
    assert.equal((await k.reply(second)).status, "ok");
    assert.deepEqual(k.results(), []);
    const third = k.send(slowResult());
    assert.equal((await k.reply(third)).status, "ok");
    assert.deepEqual(k.results(), ["loaded"]);
  });

  // A load can block the thread for longer than an interrupt's patience, and
  // end before the next question.
  test(`${runtime}: a load that ended during an interrupt doesn't count against code outside the cell`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    // As the host asks: the frame that calls interrupting() is taken to be its own.
    // microtasks() asks twice, more than 10 ms apart, with nothing on the stack
    // and the loop not turning between.
    const asking = library(
      `const question = (since) => __cdpk.interrupting(1e9, 0, since, 1_000, [777]);
       const code = (since) => question(since);
       export const ask = (since) => new Promise((r) => setTimeout(() => r(code(since)), 0));
       export const microtasks = (since) => new Promise((done) => {
         const answers = [];
         const asked = () => answers.push(__cdpk.interrupting(1e9, 0, since, 1_000, [777]));
         // Reactions, not queueMicrotask, which Node calls through a frame of its own.
         Promise.resolve().then(asked)
           .then(() => { for (const end = Date.now() + 15; Date.now() < end;); })
           .then(asked)
           .then(() => done(answers));
       });`,
    );
    // As work 777, which the questions say is interrupted: other work's timer
    // callback would be left alone (#667). The signal keeps its own timers.
    const answers = await k.value(`const { ask, microtasks } = await (${asking})();
      __cdpk.begin(777);
      ganymede.signal;
      const before = Date.now();
      await __cdpk.load(() => Promise.resolve());
      const during = await ask(before);
      // Microtasks after the load has ended are no longer its own.
      const after = await microtasks(before);
      await new Promise((r) => setTimeout(r, 5));
      JSON.stringify([during, after, await ask(Date.now())])`);
    assert.equal(answers, '["wait",["idle","held"],"held"]');
  });

  test(`${runtime}: a load that has ended, or failed, no longer shields library code`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`await __cdpk.load(${library("")});
      await __cdpk.load(() => Promise.reject(new Error("offline"))).catch(() => {});
      0`);
    // A loop with no frame of a cell's, which during a load would be left to run.
    const spinner = library('setTimeout(() => { console.log("in"); for (;;); }, 50);');
    await stop(k, `await (${spinner})(); await new Promise((r) => (globalThis.keep = r));`, "the cell");
    assert.equal(await bounded(k.value("1 + 1"), "the next cell"), 2);
  });
}

// Node below 24 says whose a microtask is only with the flag, which the kernel
// leaves out when the executable is given. Nothing is then taken for the load's.
const says = Number(process.versions.node.split(".")[0]) >= 24 && "Node 24 and later say whose a microtask is";
test("node without async context frames: a loop of microtasks is terminated while a library loads", { skip: says }, async (t) => {
  const k = await launch(t, "node", { executable: process.execPath });
  const spinner = library('export const spin = async () => { console.log("in"); for (;;) await null; };');
  // Not awaited: the cell waits for something else.
  await stop(k, `const { spin } = await (${spinner})(); __cdpk.load(${waitingLibrary()}); spin(); await new Promise((r) => (globalThis.keep = r));`, "the cell");
  assert.equal(await bounded(k.value("1 + 1"), "the next cell"), 2);
  assert.equal(k.exits.length, 0);
});

// The loads' microtasks aren't marked here: only the count over `patience`
// leaves them alone.
test("node without async context frames: an interrupt leaves a load that runs microtasks", { skip: says }, async (t) => {
  const k = await launch(t, "node", { executable: process.execPath });
  // A second passes in few answers in one, and many answers come within one in the other.
  for (const [what, start] of Object.entries({ split: splitLibrary(1_200), microtask: microtaskLibrary() })) {
    // The wait for good keeps the cell going until the interrupt ends: nothing
    // here says whose it is, so unlessStopped wouldn't.
    await stop(k, `await __cdpk.load(${start}); await new Promise((r) => (globalThis.keep = r));`, `the ${what} load`);
    assert.equal(await bounded(k.value(`(await __cdpk.load(${start})).x`), `the ${what} load`), 1);
  }
  assert.equal(k.exits.length, 0);
});
