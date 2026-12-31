// What the interrupt tests (interrupt-safe, interrupt-races) share.
import { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { Interrupted, Target, type TargetMessage } from "../src/target.ts";
import { loadTypeStripper } from "../src/transform.ts";

await loadTypeStripper("esbuild");

export const hasDeno = spawnSync("deno", ["--version"]).status === 0;

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Blocks this process, to send an interrupt a fraction of a millisecond late. */
export function spin(ms: number) {
  for (const end = performance.now() + ms; performance.now() < end;);
}

/** Fails, naming the step, rather than hanging the test. */
export async function bounded<T>(promise: Promise<T>, what: string, ms = 10_000): Promise<T> {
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

export async function launch(
  t: TestContext,
  runtime: "node" | "deno",
  // onOutput gets all of the output, which `output` below doesn't keep.
  { onOutput, ...options }: { executable?: string; onOutput?: (name: "stdout" | "stderr", text: string) => void } = {},
) {
  // The end of the output only: the printing cells write a lot.
  const output = { stdout: "", stderr: "" };
  const waiters = new Set<() => void>();
  const exits: unknown[][] = [];
  const messages: TargetMessage[] = [];
  const target = await Target.launch(runtime, {
    stream: (name, text) => {
      onOutput?.(name, text);
      output[name] = (output[name] + text).slice(-4000);
      for (const waiter of waiters) waiter();
    },
    message: (msg) => messages.push(msg),
    exit: (...args) => {
      exits.push(args);
      for (const waiter of waiters) waiter();
    },
  }, options);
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
  return { target, output, exits, messages, until, evaluate, value, start };
}

/** Interrupts and checks that `reply` says so. */
export async function interrupt(target: Target, reply: Promise<unknown>, what: string) {
  const rejected = assert.rejects(reply, Interrupted, what);
  await bounded(target.interrupt(), `interrupting ${what}`);
  await bounded(rejected, what);
}
