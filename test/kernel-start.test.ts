// A target that is slow to start, or never starts, doesn't wedge the cell
// waiting for it: interrupt_request ends that cell (#336).
import { test } from "node:test";
import assert from "node:assert/strict";
import { KernelCore } from "../src/kernel-core.ts";
import { FakeChannels } from "./fake-channels.ts";
import type { KernelTarget } from "../src/target-api.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("interrupt_request ends a cell waiting on a target that hasn't started", async () => {
  const channels = new FakeChannels();
  let launches = 0;
  const core = new KernelCore({
    runtime: "node",
    version: "0",
    channels,
    // A runtime that never becomes ready.
    launchTarget: () => {
      launches++;
      return new Promise<KernelTarget>(() => {});
    },
    log: () => {},
    exit: () => {},
  });
  void core.run();
  channels.push("shell", "execute_request", { code: "1", silent: false });
  // The cell is waiting once its input has been published.
  while (!channels.published.some((m) => m.header.msg_type === "execute_input")) await new Promise((r) => setTimeout(r, 5));
  channels.push("control", "interrupt_request");

  const reply = await channels.replyOf("execute_reply");
  assert.equal(reply.content.status, "error");
  assert.equal(reply.content.ename, "Interrupted");
  assert.equal((await channels.replyOf("interrupt_reply")).content.status, "ok");
  // The start goes on for the next cell rather than starting another runtime.
  assert.equal(launches, 1);
});

// The frontend's first question doesn't wait for the runtime (#253).
test("kernel_info_request is answered while the target is still launching", { timeout: 10_000 }, async () => {
  const channels = new FakeChannels();
  let launches = 0;
  const core = new KernelCore({
    runtime: "node",
    version: "0",
    channels,
    launchTarget: () => {
      launches++;
      return new Promise<KernelTarget>(() => {});
    },
    log: () => {},
    exit: () => {},
  });
  core.run().catch(assert.ifError);
  channels.push("shell", "kernel_info_request");
  // Fails by timing out if the reply waits for the launch.
  const reply = await channels.replyOf("kernel_info_reply");
  assert.equal(reply.content.status, "ok");
  assert.equal(launches, 1, "the launch had started, and was still pending");
});

// SIGINT calls interrupt() with nothing to catch it (#620).
test("interrupt() logs a target that can't be interrupted rather than rejecting", { timeout: 10_000 }, async () => {
  const channels = new FakeChannels();
  const logs: string[] = [];
  let evaluating = false;
  const target = {
    versions: { runtime: "0", engine: "0" },
    transform: (code: string) => ({ code }),
    evaluate: () => {
      evaluating = true;
      return new Promise<never>(() => {});
    },
    interrupt: () => Promise.reject(new Error("CDP connection closed")),
  } as unknown as KernelTarget;
  const core = new KernelCore({
    runtime: "node",
    version: "0",
    channels,
    launchTarget: () => Promise.resolve(target),
    log: (text) => logs.push(text),
    exit: () => {},
  });
  core.run().catch(assert.ifError);
  channels.push("shell", "execute_request", { code: "1", silent: false });
  while (!evaluating) await sleep(5);
  await core.interrupt();
  assert.ok(logs.some((l) => l.includes("interrupt failed: Error: CDP connection closed")), logs.join("\n"));
});
