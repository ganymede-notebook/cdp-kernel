// jupyter.device() with no app answering (#631). test/ganymede-global.test.ts
// runs it on each runtime.
import { type TestContext, test } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { unavailableDevice } from "../runtime/device.mjs";
import { createJupyter } from "../runtime/display.mjs";

const UNAVAILABLE = { name: "DeviceError", code: "unavailable" };

test("says it is unavailable, and has nothing", async () => {
  const device = await unavailableDevice();
  assert.equal(device.available, false);
  assert.equal(device.has("clipboard.readText"), false);
  assert.equal(device.input, null);
});

test("any call, at any depth, rejects unavailable and names itself", async () => {
  const device = await unavailableDevice();
  await assert.rejects(device.openURL("https://a.test"), { ...UNAVAILABLE, message: /^device\.openURL / });
  await assert.rejects(device.clipboard.readText(), { ...UNAVAILABLE, message: /^device\.clipboard\.readText / });
  await assert.rejects(device.a.b.c(), { ...UNAVAILABLE, message: /^device\.a\.b\.c / });
});

function watchUnhandled(t: TestContext) {
  const unhandled: unknown[] = [];
  const listener = (err: unknown) => void unhandled.push(err);
  process.on("unhandledRejection", listener);
  t.after(() => process.off("unhandledRejection", listener));
  return async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return unhandled;
  };
}

test("reading a call as a stream throws, and leaves no unhandled rejection", async (t) => {
  const unhandled = watchUnhandled(t);
  const device = await unavailableDevice();
  await assert.rejects(async () => {
    for await (const value of device.motion.watch()) assert.fail(String(value));
  }, UNAVAILABLE);
  await assert.rejects(device.motion.watch().next(), UNAVAILABLE);
  assert.deepEqual(await device.motion.watch().return(), { done: true, value: undefined });
  assert.deepEqual(await unhandled(), []);
});

test("on() answers a function that removes the handler, and says it never runs", async (t) => {
  const unhandled = watchUnhandled(t);
  const error = t.mock.method(console, "error", () => {});
  const device = await unavailableDevice();
  const off = device.on("appearance", () => {});
  assert.equal(off(), undefined);
  assert.match(String(error.mock.calls[0]?.arguments[0]), /^device\.on\("appearance"\): no app answers ganymede\.device\(\)/);
  assert.deepEqual(await unhandled(), []);
});

test("a cell can't change the shared device", async () => {
  const device = await unavailableDevice();
  assert.throws(() => Object.assign(device, { available: true }), TypeError);
  assert.equal((await unavailableDevice()).available, false);
});

test("displaying a namespace, or a list with the device in it, works", async () => {
  const { namespace } = createJupyter({ inspect: () => "shown", base64: () => "", readFile: () => new Uint8Array(), send: () => {}, input: () => null });
  const device = await namespace.device();
  assert.deepEqual(await namespace.format(device.clipboard), { "text/plain": "shown" });
  assert.deepEqual(await namespace.format([device]), { "text/plain": "shown" });
});

test("awaiting a namespace, logging and JSON don't call it", async () => {
  const device = await unavailableDevice();
  assert.equal(typeof (await device.clipboard).readText, "function");
  // Node 26 marks a proxy as one, so only what it holds is compared.
  assert.match(inspect(device, { breakLength: Infinity }), /\{ available: false, has: \[Function: has\], input: null, on: \[Function: on\] \}/);
  assert.equal(JSON.stringify(device), '{"available":false,"input":null}');
});
