// With replMode or awaitPromise, the inspector holds an evaluation's result
// promise only weakly until its then-callback runs, so a GC in between fails
// the call with "Promise was collected" (#50, #55, #670). Most tests queue a
// full GC just before that callback; the last ones run one while the cell
// waits or as it throws.
import { type TestContext, test } from "node:test";
import assert from "node:assert/strict";
import { Interrupted, Target, type TargetEvents } from "../src/target.ts";
import { loadTypeStripper } from "../src/transform.ts";
import { bounded, hasDeno, interrupt, launch as harness, sleep } from "./interrupt-harness.ts";

await loadTypeStripper("esbuild");

const events: TargetEvents = { stream: () => {}, message: () => {}, exit: () => {} };

async function launch(t: TestContext) {
  const target = await Target.launch("node", events);
  t.after(() => target.kill());
  const run = async (code: string) => {
    const res = await target.evaluate(target.transform(code, {}));
    assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails));
  };
  await run(`
    process.getBuiltinModule("node:v8").setFlagsFromString("--expose-gc");
    globalThis.gc = process.getBuiltinModule("node:vm").runInNewContext("gc");
  `);
  return { target, run };
}

test("flush survives a GC between the barrier call and its microtasks", async (t) => {
  const { target, run } = await launch(t);
  const original = "globalThis.__cdpk.barrier";
  await run(`const barrier = ${original}; ${original} = (...args) => (queueMicrotask(gc), barrier(...args));`);
  for (let i = 0; i < 3; i++) await target.flush();
});

test("a cell's value survives a GC queued as it finishes", async (t) => {
  const { target } = await launch(t);
  for (let i = 0; i < 3; i++) {
    const res = await target.evaluate(target.transform(`queueMicrotask(gc); ${i}`, {}));
    assert.equal(res.result.value, i);
  }
});

test("inspect survives a GC queued by describeForInspect", async (t) => {
  const { target, run } = await launch(t);
  const original = "globalThis.__cdpk.describeForInspect";
  await run(`const describe = ${original}; ${original} = (...args) => (queueMicrotask(gc), describe(...args)); var answer = 42;`);
  assert.match(String(await target.inspect("answer", 0)), /42/);
});

test("broadcastResult survives a GC queued as it settles", async (t) => {
  const { target, run } = await launch(t);
  const original = "globalThis.__cdpk.broadcastResult";
  await run(`const broadcast = ${original}; ${original} = async (...args) => { await broadcast(...args); queueMicrotask(gc); };`);
  await target.broadcastResult(1, { type: "number", value: 5, description: "5" });
});

test("dispatchComm survives a GC queued as it settles", async (t) => {
  const { target, run } = await launch(t);
  const original = "globalThis.__cdpk.commDispatch";
  await run(`const dispatch = ${original}; ${original} = async (...args) => { const r = await dispatch(...args); queueMicrotask(gc); return r; };`);
  assert.deepEqual(await target.dispatchComm("comm_msg", { comm_id: "none", data: {} }, {}, []), { handled: false });
});

// A cell's result promise (#670): before Node 24 the target holds it.
const holdsResults = Number(process.versions.node.split(".")[0]) < 24;

async function cells(t: TestContext, runtime: "node" | "deno") {
  const k = await harness(t, runtime);
  await k.value(`const v8 = await import("node:v8");
    v8.setFlagsFromString("--expose-gc");
    globalThis.gc = (await import("node:vm")).runInNewContext("gc");
    0`);
  return k;
}

/** Runs `code`, which prints "collected" after a GC, and checks that it waits on. Its reply is wrapped, as start()'s is. */
async function waits(k: Awaited<ReturnType<typeof cells>>, code: string) {
  const { reply } = await k.start(code, "collected");
  let settled = false;
  const note = () => void (settled = true);
  reply.then(note, note);
  // A reply to the collection would come before this cell's.
  await k.value("1");
  assert.equal(settled, false, "the cell ended");
  return { reply };
}

const COLLECT = `setTimeout(() => { gc(); console.log("collected"); }, 20);`;
const FOREVER = `${COLLECT} await new Promise(() => {});`;

for (const runtime of ["node", "deno"] as const) {
  const skip = runtime === "deno" && !hasDeno && "no deno";

  test(`${runtime}: a cell that waits forever is still pending after a GC`, { skip }, async (t) => {
    const k = await cells(t, runtime);
    await interrupt(k.target, (await waits(k, FOREVER)).reply, "the cell");
  });

  // Both begin after both were sent: each is still held.
  test(`${runtime}: two cells sent at once both wait through a GC`, { skip }, async (t) => {
    const k = await cells(t, runtime);
    await k.value("setTimeout(() => { for (const end = Date.now() + 300; Date.now() < end;); }, 10); 0");
    await sleep(50);
    const replies = [k.evaluate("await new Promise(() => {})"), k.evaluate("await new Promise(() => {})")];
    let settled = 0;
    const note = () => void settled++;
    for (const reply of replies) reply.then(note, note);
    await k.value("gc(); 0");
    await k.value("1");
    assert.equal(settled, 0, "a cell ended");
    const rejected = Promise.all(replies.map((reply) => assert.rejects(reply, Interrupted)));
    await bounded(k.target.interrupt(), "interrupting");
    await bounded(rejected, "both cells");
  });

  test(`${runtime}: an interrupt stops the timers of a cell that waited through a GC`, { skip }, async (t) => {
    const k = await cells(t, runtime);
    const { reply } = await waits(k, `globalThis.ticks = 0; globalThis.loops = 0;
      setInterval(() => ticks++, 2);
      (async () => { for (;;) { await new Promise((r) => setTimeout(r, 2)); loops++; } })();
      ${FOREVER}`);
    await interrupt(k.target, reply, "the cell");
    const before = await k.value("`${ticks} ${loops}`");
    await sleep(50);
    assert.equal(await k.value("`${ticks} ${loops}`"), before);
  });

  test(`${runtime}: a cell that throws keeps its error through a GC`, { skip }, async (t) => {
    const k = await cells(t, runtime);
    const thrown = {
      "at once": `queueMicrotask(gc); throw new Error("mine");`,
      "after a timer": `await new Promise((r) => setTimeout(r, 1)); queueMicrotask(gc); throw new Error("mine");`,
      "from an async function": `await (async () => { await null; queueMicrotask(gc); throw new Error("mine"); })();`,
    };
    for (const [how, code] of Object.entries(thrown)) {
      const res = await bounded(k.evaluate(code), how);
      assert.match(res.exceptionDetails?.exception?.description ?? "", /^Error: mine/, how);
    }
  });

  test(`${runtime}: what a cell held is collected once it has ended`, { skip }, async (t) => {
    const k = await cells(t, runtime);
    // Also the result promises the target keeps, where it does.
    await k.value(`const { promiseHooks } = await import("node:v8");
      globalThis.hooks = { installed: 0, on: 0 };
      globalThis.kept = [];
      if (promiseHooks) {
        const onInit = promiseHooks.onInit;
        promiseHooks.onInit = (hook) => {
          let on = true, stopped = false;
          const stop = onInit((promise, parent) => {
            stopped = false;
            hook(promise, parent);
            // The hook stops itself on the one it keeps.
            if (stopped) kept.push(new WeakRef(parent));
          });
          hooks.installed++;
          hooks.on++;
          return () => {
            stopped = true;
            if (on) hooks.on--;
            on = false;
            stop();
          };
        };
      }
      0`);
    const { reply } = await k.start(`await (async () => {
        const scope = {};
        globalThis.waiting = new WeakRef(scope);
        console.log("in");
        await new Promise(() => {});
        return scope;
      })()`, "in");
    await interrupt(k.target, reply, "the cell");
    await bounded(k.evaluate("(() => { const o = {}; globalThis.returned = new WeakRef(o); return o; })()"), "a value");
    await bounded(k.evaluate("const e = new Error(); globalThis.thrown = new WeakRef(e); throw e;"), "an error");
    for (let i = 0; i < 10; i++) await k.value(String(i));
    await k.target.releaseResults();
    await k.target.debug.send("HeapProfiler.collectGarbage", {});
    assert.equal(await k.value("[waiting, returned].every((ref) => ref.deref() === undefined)"), true);
    // Deno has no need of the hook, nor has Node 24.
    const expected = runtime === "node" && holdsResults;
    assert.equal(await k.value("hooks.installed > 10"), expected, "promise hooks installed");
    assert.equal(await k.value("hooks.on"), 0, "a promise hook is left on");
    if (expected) {
      // All but this cell's own, and the one before it.
      await k.target.debug.send("HeapProfiler.collectGarbage", {});
      assert.equal(await k.value("kept.length > 10 && kept.slice(0, -2).every((ref) => ref.deref() === undefined)"), true, "a result promise is kept");
    }
  });
}

test("node: a promise hook that finds no result promise is taken off", async (t) => {
  const k = await cells(t, "node");
  // startCell() with nothing chained onto a promise made before it, as when a termination cuts in.
  const left = await k.value(`const { promiseHooks } = await import("node:v8");
    const onInit = promiseHooks.onInit;
    let on = 0;
    promiseHooks.onInit = (hook) => {
      const stop = onInit(hook);
      on++;
      return () => (on--, stop());
    };
    __cdpk.startCell(1e9);
    promiseHooks.onInit = onInit;
    const during = on;
    await new Promise((r) => setImmediate(() => setImmediate(r)));
    JSON.stringify([during, on])`);
  assert.equal(left, holdsResults ? "[1,0]" : "[0,0]");
});
