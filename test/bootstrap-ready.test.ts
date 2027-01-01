// A target isn't ready until its bootstrap has run to the end (#682).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { HOST_TARGET } from "../runtime/host.mjs";
import { Target } from "../src/target.ts";
import { loadTypeStripper } from "../src/transform.ts";

await loadTypeStripper("esbuild");

// Preloaded into the runtime: holds the bootstrap in JavaScript, where the
// inspector can still run the host's calls, at its first setInterval, which
// comes after the shim is installed and before the file's end.
const SLOW_BOOTSTRAP = `
  const real = globalThis.setInterval;
  globalThis.setInterval = (...args) => {
    globalThis.setInterval = real;
    globalThis.slowed = true;
    for (const end = Date.now() + 1000; Date.now() < end; );
    return real(...args);
  };
`;

test("a message sent as soon as a slow-starting runtime launches isn't lost", async (t) => {
  const before = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `${before ?? ""} --import=data:text/javascript,${encodeURIComponent(SLOW_BOOTSTRAP)}`;
  let target: Target;
  try {
    target = await Target.launch("node", { stream: () => {}, message: () => {}, exit: () => {} });
  } finally {
    if (before === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = before;
  }
  t.after(() => target.kill());

  const hello = { protocol: 1, server: "0.8.0", notebook: "a.ipynb", methods: [] };
  assert.deepEqual(
    await target.dispatchComm("comm_open", { comm_id: "srv", target_name: HOST_TARGET, data: hello }, {}, []),
    { handled: true },
  );

  const run = async (code: string) => (await target.evaluate(target.transform(code, {}))).result;
  await run(`globalThis.got = []; jupyter.comm.registerTarget("t", (comm, m) => got.push(m.data));`);
  assert.deepEqual(await target.dispatchComm("comm_open", { comm_id: "c", target_name: "t", data: { n: 2 } }, {}, []), { handled: true });
  assert.equal((await run("JSON.stringify([globalThis.slowed, got])"))?.value, '[true,[{"n":2}]]');
});

test("the ready flag is the bootstrap's last statement", () => {
  const source = readFileSync(new URL("../runtime/bootstrap.mjs", import.meta.url), "utf8");
  assert.equal(source.trimEnd().split("\n").at(-1), "globalThis.__cdpk.ready = true;");
});
