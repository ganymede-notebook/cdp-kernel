// An interrupt leaves alone the libraries the kernel loads on first use (#661):
// a module whose evaluation is terminated never finishes, and every later
// import of it waits forever. A cell's own code is still terminated.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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
/** Blocks the thread in native code, as an install does, for longer than an interrupt asks. */
const blockingLibrary = () =>
  library(
    `import { spawnSync } from "node:child_process";
     ${BUSY} console.log("in"); spawnSync(${JSON.stringify(process.execPath)}, ["-e", "setTimeout(() => {}, 2500)"]);
     for (let i = 0; i < 5; i++) { busy(20); ${TIMER} }`,
  );

/** Starts `code`, which prints "in", and interrupts it. */
async function stop(k: Kernel, code: string, what: string) {
  const { reply } = await k.start(code, "in");
  await interrupt(k.target, reply, what);
}

const CHART = `(await ganymede.format(ganymede.chart({
  data: { values: [{ a: "x", b: 2 }] }, mark: "bar",
  encoding: { x: { field: "a", type: "nominal" }, y: { field: "b", type: "quantitative" } },
})))["image/svg+xml"].startsWith("<svg")`;
const SQL = "(await ganymede.sql`select 1 as x`).rows[0].x === 1";
/** The first uses of the kernel's libraries, each true when it worked. */
const FIRST_USES = { "ganymede.chart": CHART, "ganymede.sql": SQL };
/** When in the load to interrupt, as parts of the time it takes on this machine. */
const MOMENTS = [0.05, 0.2, 0.35, 0.5, 0.65, 0.8];

for (const runtime of ["node", "deno"] as const) {
  const skip = runtime === "deno" && !hasDeno;

  for (const [name, code] of Object.entries(FIRST_USES)) {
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
        const next = await bounded(k.evaluate(code), `after ${what}`, 30_000);
        assert.equal(next.result.value, true, `after ${what}: ${JSON.stringify(next.exceptionDetails)}`);
        assert.equal(await k.value("earlier"), 7, what);
        assert.equal(k.exits.length, 0, what);
        k.target.kill();
      }
    });
  }

  test(`${runtime}: an interrupt while a library evaluates leaves it to later cells`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    for (const [what, start] of [["busy", busyLibrary()], ["blocking", blockingLibrary()]]) {
      await stop(k, `await __cdpk.load(${start});`, `the ${what} load`);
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

  test(`${runtime}: a second interrupt ends a library's endless loop during a load`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await stop(k, `await __cdpk.load(${library('console.log("in"); for (;;);')});`, "the cell");
    // Longer than an interrupt's patience with a cell in the runtime's code.
    await sleep(1_100);
    await bounded(k.target.interrupt(), "the second interrupt");
    // Deno exits when a module's evaluation is terminated: the kernel then
    // starts a new runtime, which ends the loop too.
    if (runtime === "deno") return await k.until(() => k.exits.length > 0, "the runtime ending");
    assert.equal(await k.value("1 + 1"), 2);
    assert.equal(k.exits.length, 0);
  });

  test(`${runtime}: a load that has ended, or failed, no longer shields library code`, { skip }, async (t) => {
    const k = await launch(t, runtime);
    await k.value(`await __cdpk.load(${library("")});
      await __cdpk.load(() => Promise.reject(new Error("offline"))).catch(() => {});
      0`);
    // A loop with no frame of a cell's, which during a load would be left to run.
    const spinner = library('setTimeout(() => { console.log("in"); for (;;); }, 50);');
    await stop(k, `await (${spinner})(); await new Promise(() => {});`, "the cell");
    assert.equal(await bounded(k.value("1 + 1"), "the next cell"), 2);
  });
}
