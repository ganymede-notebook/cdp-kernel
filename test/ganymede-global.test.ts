// `ganymede`, the other name for the `jupyter` object (#619), on each
// installed runtime. The browser target is covered by test/browser.test.ts,
// and test/e2e.py runs every variant.
import { type TestContext, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOST_TARGET } from "../runtime/host.mjs";
import { BunTarget } from "../src/bun-target.ts";
import { Target, type TargetEvents, type TargetMessage } from "../src/target.ts";
import { loadTypeStripper } from "../src/transform.ts";
import { WorkerdTarget } from "../src/workerd-target.ts";
import { hasBun } from "./bun.ts";

await loadTypeStripper("esbuild");

const hasDeno = spawnSync("deno", ["--version"], { stdio: "ignore" }).status === 0;
const WORKERD = join(fileURLToPath(new URL("../node_modules/.bin/", import.meta.url)), "workerd");

type Launched = Target | BunTarget | WorkerdTarget;

const targets: { name: string; skip: boolean; start: (events: TargetEvents) => Promise<Launched> }[] = [
  { name: "Node", skip: false, start: (events) => Target.launch("node", events) },
  { name: "Deno", skip: !hasDeno, start: (events) => Target.launch("deno", events) },
  { name: "Bun", skip: !hasBun(), start: (events) => BunTarget.launch(events) },
  { name: "workerd", skip: !existsSync(WORKERD) || process.platform === "win32", start: (events) => WorkerdTarget.launch(events, { executable: WORKERD }) },
];

async function launch(t: TestContext, start: (events: TargetEvents) => Promise<Launched>) {
  const messages: TargetMessage[] = [];
  const target = await start({ stream: () => {}, message: (m) => void messages.push(m), exit: () => {} });
  t.after(() => target.kill());
  const run = async (code: string) => {
    const res = await target.evaluate(target.transform(code, {}));
    assert.equal(res.exceptionDetails, undefined, `${code}\n${JSON.stringify(res.exceptionDetails)}`);
    await target.flush();
  };
  // Bun and workerd hand back handles, not values, so a cell publishes what
  // it saw as a named result and the test reads that message.
  let reads = 0;
  const value = async (expression: string): Promise<unknown> => {
    const name = `probe${++reads}`;
    await run(`jupyter.result("${name}", ${expression})`);
    for (const m of messages) {
      if (m.kind !== "iopub" || m.msg_type !== "display_data") continue;
      const found = (m.content as { data: Record<string, unknown> }).data["application/vnd.ganymede.result+json"] as { name: string; value: unknown } | undefined;
      if (found?.name === name) return found.value;
    }
    assert.fail(`no result message for ${expression}`);
  };
  return { target, run, value };
}

for (const { name, skip, start } of targets) {
  test(`${name}: ganymede is the jupyter object`, { skip }, async (t) => {
    const { value } = await launch(t, start);
    assert.deepEqual(await value("[ganymede === jupyter, ganymede === globalThis.ganymede]"), [true, true]);
  });

  test(`${name}: a rejected host call is instanceof ganymede.HostError`, { skip }, async (t) => {
    const { target, run, value } = await launch(t, start);
    const hello = { protocol: 1, server: "0.8.0", notebook: "a.ipynb", methods: [] };
    assert.deepEqual(await target.dispatchComm("comm_open", { comm_id: "srv", target_name: HOST_TARGET, data: hello }, {}, []), { handled: true });
    await run(`const host = await ganymede.host();
      const failed = host!.notebooks.read({ path: "private.ipynb" }).catch((e) => e);`);
    assert.deepEqual(await target.dispatchComm("comm_msg", { comm_id: "srv", data: { id: 0, error: { code: "denied", message: "no" } } }, {}, []), { handled: true });
    await run("const err = await failed");
    assert.deepEqual(await value("[err instanceof ganymede.HostError, err instanceof jupyter.HostError, err.code]"), [true, true, "denied"]);
  });

  test(`${name}: ganymede.device() is unavailable with no app (#631)`, { skip }, async (t) => {
    const { run, value } = await launch(t, start);
    await run(`const device = await ganymede.device();
      const code = await device.clipboard.readText().catch((e) => [e instanceof Error, e.name, e.code]);`);
    assert.deepEqual(await value("[device.available, device.has('clipboard.readText'), code]"), [false, false, [true, "DeviceError", "unavailable"]]);
    // It answers to any name, so displaying it must not take it for a chart.
    assert.deepEqual(await value("await jupyter.format(device)"), { "text/plain": "Device { available: false }" });
  });
}

// A cell may use the name for its own value. Each form gets a fresh target,
// since a `const` or `let` stays for the session.
const DECLARATIONS = [
  { form: "const", cell: "const ganymede = 5", read: "ganymede", want: 5 },
  { form: "let", cell: "let ganymede = 5", read: "ganymede", want: 5 },
  { form: "var", cell: "var ganymede = 5", read: "ganymede", want: 5 },
  { form: "function", cell: "function ganymede() { return 5 }", read: "ganymede()", want: 5 },
  { form: "import", cell: 'import * as ganymede from "node:path"', read: 'ganymede.posix.join("a", "b")', want: "a/b" },
  { form: "assignment", cell: "ganymede = 5", read: "ganymede", want: 5 },
];

for (const { name, skip, start } of targets) {
  for (const { form, cell, read, want } of DECLARATIONS) {
    test(`${name}: a cell's own ganymede (${form}) keeps its value, and jupyter keeps working`, { skip }, async (t) => {
      const { run, value } = await launch(t, start);
      await run(cell);
      assert.deepEqual(await value(read), want);
      assert.deepEqual(await value("[typeof jupyter.md, jupyter === globalThis.jupyter]"), ["function", true]);
      await run("await jupyter.display(jupyter.md`still here`)");
    });
  }
}
