// The language-service worker and its time budget (#273), src/language-service.ts.
// The budget itself is src/language-client.ts's.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { aliasFor } from "../runtime/node-hooks.mjs";
import { KernelCore } from "../src/kernel-core.ts";
import { LanguageClient, type WorkerHandle, type WorkerRequest, type WorkerResponse } from "../src/language-client.ts";
import { LanguageServer } from "../src/language-server.ts";
import { LanguageService, workerEntry, type WorkerOptions } from "../src/language-service.ts";
import { Target } from "../src/target.ts";
import type { KernelTarget } from "../src/target-api.ts";
import type { NotebookTypesCore } from "../src/notebook-types-core.ts";
import { TYPESCRIPT_RANGE } from "../src/typescript-package.ts";
import { FakeChannels } from "./fake-channels.ts";

const repo = join(import.meta.dirname, "..");

/** Asks until the worker answers (the first request starts it). */
async function completeWhenReady(service: LanguageService, code: string) {
  for (let i = 0; i < 100; i++) {
    const result = await service.complete(code, code.length);
    if (result !== null) return result;
  }
  throw new Error("the language service never answered");
}

test("the worker completes from executed cells and the target's type package", async () => {
  const logs: string[] = [];
  // The repo has @types/node, so nothing is installed.
  const service = new LanguageService(
    { notebookDir: repo, npmCache: "npm", deno: null, denoTypes: false, typeFiles: [], typePackages: [{ name: "@types/node", range: "24" }] },
    { budgetMs: 5_000, log: (text) => logs.push(text) },
  );
  try {
    service.addCell("const settings = { verbose: true, depth: 2 };");
    assert.deepEqual((await completeWhenReady(service, "settings.")).entries.map((e) => e.name), ["depth", "verbose"]);
    const node = await completeWhenReady(service, "process.versi");
    assert.deepEqual(node.entries.map((e) => e.name), ["version", "versions"]);
    service.reset();
    assert.deepEqual((await completeWhenReady(service, "settings.")).entries, []);
    assert.deepEqual(logs, []);
  } finally {
    service.close();
  }
});

test("the worker gives a cell's type errors (#514)", async () => {
  const service = new LanguageService(
    { notebookDir: repo, npmCache: "npm", deno: null, denoTypes: false, typeFiles: [], typePackages: [{ name: "@types/node", range: "24" }] },
    { budgetMs: 5_000 },
  );
  try {
    service.addCell("let total = 0;");
    let found = null;
    for (let i = 0; i < 100 && found === null; i++) found = await service.diagnostics("const n: string = total;\nprocess.version;");
    assert.deepEqual(found?.map((d) => [d.start, d.end, d.code]), [[6, 7, 2322]]);
  } finally {
    service.close();
  }
});

test("the worker answers signature, definition and rename requests (#522)", async () => {
  const service = new LanguageService(
    { notebookDir: repo, npmCache: "npm", deno: null, denoTypes: false, typeFiles: [], typePackages: [{ name: "@types/node", range: "24" }] },
    { budgetMs: 5_000 },
  );
  try {
    const cells = ["function add(a: number, b: number) { return a + b; }", "add(1, 2);\nprocess.cwd();"];
    service.addCell("function add(a: number, b: number) { return a + b; }");
    // The worker answers null until TypeScript and the type package are in.
    let found = null;
    for (let i = 0; i < 100 && found === null; i++) found = await service.signature("add(1, ", 7);
    assert.equal(found?.label, "add(a: number, b: number): number");
    assert.equal(found?.activeParameter, 1);
    // Definition and rename take the notebook's cells from the request, not the cells that ran.
    assert.deepEqual(await service.definition(cells, 1, 1), [{ cell: 0, start: 9, end: 12 }]);
    assert.deepEqual(await service.definition(cells, 1, cells[1].indexOf("process") + 1), []);
    assert.deepEqual(await service.rename(cells, 1, 1, "plus"), {
      edits: [{ cell: 0, start: 9, end: 12, text: "plus" }, { cell: 1, start: 0, end: 3, text: "plus" }],
    });
    const refused = await service.rename(cells, 1, cells[1].indexOf("process") + 1, "p");
    assert.ok(refused !== null && "error" in refused, JSON.stringify(refused));
  } finally {
    service.close();
  }
});

test("without the target's type package, signature, definition and rename answer null (#522)", async (t) => {
  // No npm on PATH: the package's install fails at once, as it does offline.
  bareNotebook(t, { PATH: "" });
  const service = new LanguageService(
    { notebookDir: repo, npmCache: "npm", deno: null, denoTypes: false, typeFiles: [], typePackages: [{ name: "@types/cdpk-no-such-package", range: "1" }] },
    { budgetMs: 5_000 },
  );
  try {
    const cells = ["const a = 1;", "a;"];
    // TypeScript is the repo's, so completion works while the package is missing.
    assert.deepEqual((await completeWhenReady(service, "Math.PI.toFix")).entries.map((e) => e.name), ["toFixed"]);
    for (let i = 0; i < 3; i++) {
      assert.equal(await service.signature("Math.max(", 9), null);
      assert.equal(await service.definition(cells, 1, 0), null);
      assert.equal(await service.rename(cells, 1, 0, "b"), null);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    service.close();
  }
});

test("a request the worker can't answer within the budget gets null", async () => {
  const service = new LanguageService({ notebookDir: repo, npmCache: "npm", deno: null, denoTypes: false, typeFiles: [], typePackages: [] }, { budgetMs: 1 });
  try {
    // Loading TypeScript alone takes longer than that.
    assert.equal(await service.complete("Math.", 5), null);
  } finally {
    service.close();
  }
});

test("cells run before the worker started are replayed to it", async () => {
  const service = new LanguageService({ notebookDir: repo, npmCache: "npm", deno: null, denoTypes: false, typeFiles: [], typePackages: [] }, { budgetMs: 5_000 });
  try {
    service.addCell("let early = 'x';");
    service.close();
    service.addCell("let later = 1;");
    assert.deepEqual((await completeWhenReady(service, "ear")).entries.map((e) => e.name), ["early"]);
    assert.deepEqual((await completeWhenReady(service, "lat")).entries.map((e) => e.name), ["later"]);
  } finally {
    service.close();
  }
});

test("a worker module that isn't a local file starts through a data: URL", () => {
  const local = new URL("file:///pkg/dist/language-service-worker.js");
  assert.equal(workerEntry(local), local);
  const remote = workerEntry(new URL("https://jsr.io/@ganymede-notebook/cdp-kernel/0.6.0/src/language-service-worker.ts"));
  assert.equal(remote.protocol, "data:");
  assert.equal(
    decodeURIComponent(remote.href.slice("data:text/javascript,".length)),
    `import "https://jsr.io/@ganymede-notebook/cdp-kernel/0.6.0/src/language-service-worker.ts";`,
  );
});

test("the worker answers quick info", async () => {
  const service = new LanguageService({ notebookDir: repo, npmCache: "npm", deno: null, denoTypes: false, typeFiles: [], typePackages: [] }, { budgetMs: 5_000 });
  try {
    service.addCell("/** The answer. */\nconst answer = 42;");
    let info: string | null = null;
    for (let i = 0; i < 100 && info === null; i++) info = await service.quickInfo("answer", 6);
    assert.equal(info, "const answer: 42\nThe answer.");
  } finally {
    service.close();
  }
});

/**
 * A notebook directory without typescript and an empty npm cache, set in
 * the environment the next worker starts with.
 */
function bareNotebook(t: TestContext, env: Record<string, string> = {}): { notebook: string; cache: string } {
  const notebook = mkdtempSync(join(tmpdir(), "cdpk-nb-"));
  const cache = mkdtempSync(join(tmpdir(), "cdpk-ts-cache-"));
  const before = { ...process.env };
  Object.assign(process.env, { CDPK_CACHE_DIR: cache, ...env });
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
    rmSync(notebook, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  });
  return { notebook, cache };
}

test("without the project's typescript, the worker uses the npm cache's (#513)", async (t) => {
  const { notebook, cache } = bareNotebook(t);
  const alias = aliasFor("typescript", TYPESCRIPT_RANGE);
  mkdirSync(join(cache, alias, "node_modules"), { recursive: true });
  symlinkSync(join(repo, "node_modules", "typescript"), join(cache, alias, "node_modules", alias), "dir");
  const logs: string[] = [];
  const service = new LanguageService(
    { notebookDir: notebook, npmCache: "npm", deno: null, denoTypes: false, typeFiles: [], typePackages: [] },
    { budgetMs: 5_000, log: (text) => logs.push(text) },
  );
  try {
    service.addCell("const settings = { verbose: true, depth: 2 };");
    assert.deepEqual((await completeWhenReady(service, "settings.")).entries.map((e) => e.name), ["depth", "verbose"]);
    assert.deepEqual(logs, []);
  } finally {
    service.close();
  }
});

test("offline with an empty cache, requests get null and the kernel logs one line (#513)", async (t) => {
  // No npm on PATH: the install fails at once, as it does offline.
  const { notebook } = bareNotebook(t, { PATH: "" });
  const logs: string[] = [];
  const service = new LanguageService(
    { notebookDir: notebook, npmCache: "npm", deno: null, denoTypes: false, typeFiles: [], typePackages: [] },
    { budgetMs: 5_000, log: (text) => logs.push(text) },
  );
  try {
    const deadline = Date.now() + 30_000;
    while (logs.length === 0 && Date.now() < deadline) {
      assert.equal(await service.complete("Math.", 5), null);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    for (let i = 0; i < 3; i++) assert.equal(await service.complete("Math.", 5), null);
    assert.equal(await service.diagnostics("const n: string = 1"), null);
    assert.equal(await service.signature("Math.max(", 9), null);
    assert.equal(await service.definition(["const a = 1;", "a;"], 1, 0), null);
    assert.equal(await service.rename(["const a = 1;", "a;"], 1, 0, "b"), null);
    assert.equal(logs.length, 1, logs.join("\n"));
    assert.match(logs[0], /^typed completion unavailable: no typescript: npm install typescript@\^6\.0\.3 failed: .+$/);
  } finally {
    service.close();
  }
});

/** A client on fake workers and fake time, so a test says when each answer comes. */
function fakeClient(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const workers: { asked: (WorkerRequest & { id: number })[]; answer(response: WorkerResponse): void }[] = [];
  const client = new LanguageClient({
    start(): WorkerHandle {
      let listener: (response: WorkerResponse) => void = () => {};
      const asked: (WorkerRequest & { id: number })[] = [];
      workers.push({ asked, answer: (response) => listener(response) });
      return {
        postMessage: (message) => asked.push(message as WorkerRequest & { id: number }),
        onMessage: (l) => (listener = l),
        onError: () => {},
        onExit: () => {},
        terminate: () => {},
      };
    },
  });
  /** What `request` resolved to, or "waiting". */
  const state = async (request: Promise<unknown>) => {
    let value: unknown = "waiting";
    request.then((v) => (value = v), assert.fail);
    await new Promise((resolve) => setImmediate(resolve));
    return value;
  };
  /** Answers the last request worker `n` got. */
  const answer = (result: string | null, n = workers.length - 1) =>
    workers[n].answer({ id: workers[n].asked.at(-1)!.id, result });
  return { client, workers, state, answer, tick: (ms: number) => t.mock.timers.tick(ms) };
}

test("an inspection waits for a worker that is still loading (#654)", async (t) => {
  const { client, state, answer, tick } = fakeClient(t);
  const info = client.quickInfo("a", 1);
  tick(2_000);
  assert.equal(await state(info), "waiting");
  answer("const a: 1");
  assert.equal(await state(info), "const a: 1");
});

test("an inspection settles with a provisional answer only when no better one comes in time (#654)", async (t) => {
  const { client, workers, state, answer, tick } = fakeClient(t);
  const provisional = () => workers[0].answer({ id: workers[0].asked.at(-1)!.id, provisional: "const p: any" });
  const better = client.quickInfo("p", 1);
  provisional();
  assert.equal(await state(better), "waiting");
  const alone = client.quickInfo("p", 1);
  provisional();
  tick(4_999);
  assert.equal(await state(alone), "waiting");
  workers[0].answer({ id: workers[0].asked[0].id, result: "const p: URL" });
  assert.equal(await state(better), "const p: URL");
  tick(1);
  assert.equal(await state(alone), "const p: any");
  // A late one doesn't throw.
  answer("const p: URL");
});

test("once the worker is warm, an inspection waits the budget (#654)", async (t) => {
  const { client, state, answer, tick } = fakeClient(t);
  const first = client.quickInfo("a", 1);
  answer("const a: 1");
  await first;
  const late = client.quickInfo("a", 1);
  tick(499);
  assert.equal(await state(late), "waiting");
  tick(1);
  assert.equal(await state(late), null);
});

test("a late answer warms the worker; a null one, as while loading, doesn't (#654)", async (t) => {
  const { client, state, answer, tick } = fakeClient(t);
  // What a loading worker answers: nothing, at once.
  const nothing = client.diagnostics("a");
  answer(null);
  await nothing;
  const info = client.quickInfo("a", 1);
  tick(600);
  assert.equal(await state(info), "waiting");
  tick(4_400);
  await info;
  // Another worker: a completion is cut, then its answer comes.
  client.close();
  const completion = client.complete("a", 1);
  tick(500);
  await completion;
  answer("late");
  const next = client.quickInfo("a", 1);
  tick(500);
  assert.equal(await state(next), null);
});

test("an answer from before the type packages were in, an error and a closed worker's answer don't warm (#654)", async (t) => {
  const { client, workers, state, answer, tick } = fakeClient(t);
  const last = () => workers.at(-1)!.asked.at(-1)!.id;
  const early = client.quickInfo("a", 1);
  workers[0].answer({ id: last(), result: "const a: 1", loading: true });
  assert.equal(await state(early), "const a: 1");
  const failed = client.quickInfo("a", 1);
  workers[0].answer({ id: last(), error: "boom" });
  assert.equal(await state(failed), null);
  const afterBoth = client.quickInfo("a", 1);
  tick(600);
  assert.equal(await state(afterBoth), "waiting");
  client.close();
  const cold = client.quickInfo("a", 1);
  assert.equal(workers.length, 2);
  answer("late, from the closed worker", 0);
  const next = client.quickInfo("a", 1);
  tick(600);
  assert.equal(await state(cold), "waiting");
  assert.equal(await state(next), "waiting");
});

test("requests other than inspections are cut at the budget on a loading worker (#654)", async (t) => {
  const { client, state, tick } = fakeClient(t);
  const requests = [
    client.complete("a", 1),
    client.diagnostics("a"),
    client.signature("f(", 2),
    client.definition(["a"], 0, 0),
    client.rename(["a"], 0, 0, "b"),
  ];
  tick(500);
  for (const request of requests) assert.equal(await state(request), null);
});

test("the longer wait counts from the worker's start (#654)", async (t) => {
  const { client, state, tick } = fakeClient(t);
  const first = client.quickInfo("a", 1);
  tick(3_000);
  const second = client.quickInfo("a", 1);
  tick(2_000);
  assert.equal(await state(first), null);
  assert.equal(await state(second), null);
  // Past it, an inspection has the budget like any request.
  const third = client.quickInfo("a", 1);
  tick(499);
  assert.equal(await state(third), "waiting");
  tick(1);
  assert.equal(await state(third), null);
});

test("an inspection that started waiting keeps its deadline when the worker warms (#654)", async (t) => {
  const { client, workers, state, tick } = fakeClient(t);
  const info = client.quickInfo("a", 1);
  const completion = client.complete("a", 1);
  workers[0].answer({ id: workers[0].asked.at(-1)!.id, result: { start: 0, entries: [] } });
  await completion;
  tick(2_000);
  assert.equal(await state(info), "waiting");
});

test("unavailable settles a waiting inspection at once, and a new worker is cold again (#654)", async (t) => {
  const { client, workers, state, answer, tick } = fakeClient(t);
  const first = client.quickInfo("a", 1);
  answer("const a: 1");
  await first;
  client.close();
  const cold = client.quickInfo("a", 1);
  assert.equal(workers.length, 2);
  tick(2_000);
  assert.equal(await state(cold), "waiting");
  workers[1].answer({ unavailable: "offline" });
  assert.equal(await state(cold), null);
  assert.equal(await state(client.quickInfo("a", 1)), null);
});

/** A stand-in's quickInfoParts for an answer without JSDoc. */
const parts = (text: string | null) => (text === null ? null : { display: text, text });

test("the server holds inspections until TypeScript has loaded, and answers the rest null (#654)", async () => {
  const posted: WorkerResponse[] = [];
  const server = new LanguageServer((response) => posted.push(response));
  server.handle({ type: "quickInfo", id: 1, code: "a", cursor: 1 });
  server.handle({ type: "complete", id: 2, code: "a", cursor: 1 });
  assert.deepEqual(posted, [{ id: 2, result: null }]);
  server.start({ addCell() {}, quickInfoParts: () => parts("const a: 1") } as unknown as NotebookTypesCore);
  assert.deepEqual(posted.slice(1), [{ id: 1, result: "const a: 1" }]);
});

test("the server holds an inspection with nothing to say until the type packages are in (#654)", () => {
  for (const failed of [false, true]) {
    const posted: WorkerResponse[] = [];
    const server = new LanguageServer((response) => posted.push(response), 1);
    /** Set once the package is in; `process.cwd` needs it, `ganymede` doesn't. */
    let cwd: string | null = null;
    const quickInfoParts = (code: string) => parts(code === "ganymede" ? "const ganymede" : cwd);
    // One before TypeScript loaded, two after it, all before the package.
    server.handle({ type: "quickInfo", id: 1, code: "process.cwd", cursor: 11 });
    server.start({ addCell() {}, quickInfoParts } as unknown as NotebookTypesCore);
    server.handle({ type: "quickInfo", id: 2, code: "process.cwd", cursor: 11 });
    server.handle({ type: "quickInfo", id: 3, code: "ganymede", cursor: 8 });
    // The other requests aren't held.
    server.handle({ type: "signature", id: 4, code: "f(", cursor: 2, budgetMs: 500 });
    server.handle({ type: "diagnostics", id: 5, code: "a", budgetMs: 500 });
    const atOnce = [
      { id: 3, result: "const ganymede", loading: true },
      { id: 4, result: null, loading: true },
      { id: 5, result: null, loading: true },
    ];
    assert.deepEqual(posted, atOnce);
    if (!failed) cwd = "cwd(): string";
    server.typePackageDone(failed);
    assert.deepEqual(posted.slice(atOnce.length), [{ id: 1, result: cwd }, { id: 2, result: cwd }]);
  }
});

test("the server holds an inspection that says any until every type package is in (#654)", () => {
  const posted: WorkerResponse[] = [];
  const server = new LanguageServer((response) => posted.push(response), 2);
  // `URL` is declared by the second package.
  let type = "const p: any";
  server.start({ addCell() {}, quickInfoParts: () => parts(type) } as unknown as NotebookTypesCore);
  server.handle({ type: "quickInfo", id: 1, code: "p", cursor: 1 });
  server.typePackageDone(false);
  server.handle({ type: "quickInfo", id: 2, code: "p", cursor: 1 });
  const provisional = [{ id: 1, provisional: "const p: any" }, { id: 2, provisional: "const p: any" }];
  assert.deepEqual(posted.splice(0), provisional);
  type = "const p: URL";
  server.typePackageDone(false);
  const released = [{ id: 1, result: "const p: URL" }, { id: 2, result: "const p: URL" }];
  assert.deepEqual(posted, released);
  // Once they are in, `any` is an answer like another.
  type = "const q: any";
  server.handle({ type: "quickInfo", id: 3, code: "q", cursor: 1 });
  assert.deepEqual(posted.slice(released.length), [{ id: 3, result: "const q: any" }]);
});

test("the server holds an inspection whose signature says unknown, not one whose JSDoc says any (#654)", () => {
  const posted: WorkerResponse[] = [];
  const server = new LanguageServer((response) => posted.push(response), 1);
  const concat = "(method) concat(): number[]";
  const entries = "const e: [string, unknown][]";
  const quickInfoParts = (code: string) =>
    code === "e" ? parts(entries) : { display: concat, text: `${concat}\nWithout modifying any existing arrays.` };
  server.start({ addCell() {}, quickInfoParts } as unknown as NotebookTypesCore);
  server.handle({ type: "quickInfo", id: 1, code: "e", cursor: 1 });
  server.handle({ type: "quickInfo", id: 2, code: "[1].concat", cursor: 10 });
  assert.deepEqual(posted, [
    { id: 1, provisional: entries },
    { id: 2, result: `${concat}\nWithout modifying any existing arrays.`, loading: true },
  ]);
});

test("a worker started after the idle close gets the full wait (#654)", async (t) => {
  const { client, workers, state, answer, tick } = fakeClient(t);
  const first = client.quickInfo("a", 1);
  answer("const a: 1");
  await first;
  tick(10 * 60 * 1000);
  const next = client.quickInfo("a", 1);
  assert.equal(workers.length, 2);
  tick(4_999);
  assert.equal(await state(next), "waiting");
  tick(1);
  assert.equal(await state(next), null);
});

test("an inspection where there is no name waits the budget (#654)", async (t) => {
  const { client, workers, state, tick } = fakeClient(t);
  const none = [["", 0], ["  ", 1], ["42", 2], ["f(42", 3], ["a + ", 4]] as const;
  const named = [["foo(", 4], ["é", 1], ["a", 0], ["x2", 2]] as const;
  const short = none.map(([code, cursor]) => client.quickInfo(code, cursor));
  const long = named.map(([code, cursor]) => client.quickInfo(code, cursor));
  // The worker is asked all the same.
  assert.equal(workers[0].asked.length, none.length + named.length);
  tick(500);
  for (const [i, request] of short.entries()) assert.equal(await state(request), null, JSON.stringify(none[i]));
  for (const [i, request] of long.entries()) assert.equal(await state(request), "waiting", JSON.stringify(named[i]));
});

test("an interrupt ends the wait of inspections, not of other requests (#654)", async (t) => {
  const { client, workers, state } = fakeClient(t);
  const bare = client.quickInfo("a", 1);
  const provisional = client.quickInfo("p", 1);
  workers[0].answer({ id: workers[0].asked.at(-1)!.id, provisional: "const p: any" });
  const completion = client.complete("a", 1);
  client.interrupt();
  assert.equal(await state(bare), null);
  assert.equal(await state(provisional), "const p: any");
  assert.equal(await state(completion), "waiting");
});

test("an interrupt right after an answered inspection does nothing to it (#660)", async (t) => {
  const { client, state, answer } = fakeClient(t);
  const first = client.quickInfo("a", 1);
  answer("const a: 1");
  assert.equal(await state(first), "const a: 1");
  assert.doesNotThrow(() => client.interrupt());
  // In the same tick as the answer, before anything waiting on it runs.
  const second = client.quickInfo("a", 1);
  answer("const a: 2");
  assert.doesNotThrow(() => client.interrupt());
  assert.equal(await state(second), "const a: 2");
});

test("an inspection below a long run of word characters is sent at once (#660)", async (t) => {
  const { client, state, tick } = fakeClient(t);
  const above = `const h = "${"a1".repeat(40_000)}";\n`;
  const requests = [`${above}Math.max`, `${above}Math.max( `].map((code) => {
    const start = performance.now();
    const request = client.quickInfo(code, code.length);
    const ms = performance.now() - start;
    assert.ok(ms < 100, `took ${ms.toFixed(0)} ms`);
    return request;
  });
  // It found the name, so it waits for a worker that is still loading.
  tick(500);
  for (const request of requests) assert.equal(await state(request), "waiting");
});

test("what counts as a name at the cursor (#660)", async (t) => {
  const { client, state, tick } = fakeClient(t);
  const named = [["ab", 1], ["f(", 2], ["f( \n ", 5], ["𝒳", 2], ["𝒳( ", 4], ["x.é", 3], ["( a", 2]] as const;
  // The last two are inside 𝒳's pair, and before any "(".
  const none = [["", 0], ["12", 1], ["12( ", 4], ["( ", 2], ["a.", 2], ["𝒳", 1], ["𝒳(", 1]] as const;
  const long = named.map(([code, cursor]) => client.quickInfo(code, cursor));
  const short = none.map(([code, cursor]) => client.quickInfo(code, cursor));
  tick(500);
  for (const [i, request] of long.entries()) assert.equal(await state(request), "waiting", JSON.stringify(named[i]));
  for (const [i, request] of short.entries()) assert.equal(await state(request), null, JSON.stringify(none[i]));
});

test("an interrupt request ends a waiting inspection (#654)", async () => {
  let asked: () => void;
  const waiting = new Promise<void>((resolve) => (asked = resolve));
  // A worker that never answers, and a runtime that has nothing to add.
  const types = new LanguageClient({
    start: () => ({ postMessage: () => asked(), onMessage() {}, onError() {}, onExit() {}, terminate() {} }),
    loadingMs: 120_000,
  });
  const channels = new FakeChannels();
  const core = new KernelCore({
    runtime: "test",
    version: "0",
    channels,
    launchTarget: async () => ({ inspect: async () => null }) as unknown as KernelTarget,
    types,
    log: () => {},
    exit: () => {},
  });
  core.run().catch(assert.fail);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const inspect = channels.push("shell", "inspect_request", { code: "a", cursor_pos: 1, detail_level: 0 });
    await waiting;
    channels.push("control", "interrupt_request");
    const reply = await Promise.race([
      channels.replyOf("inspect_reply", inspect),
      new Promise<null>((resolve) => (deadline = setTimeout(resolve, 30_000, null))),
    ]);
    assert.equal(reply?.content.found, false, "no reply long before the wait's end");
  } finally {
    clearTimeout(deadline);
    core.stopping();
    types.close();
  }
});

test("a clock set back doesn't lengthen an inspection's wait (#654)", async (t) => {
  const { client, state, tick } = fakeClient(t);
  client.quickInfo("a", 1).catch(assert.fail);
  t.mock.timers.setTime(0);
  const info = client.quickInfo("a", 1);
  tick(5_000);
  assert.equal(await state(info), null);
});

test("LanguageService passes loadingMs on (#654)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  // The worker is unreferenced, and a mocked timer keeps nothing alive.
  const alive = setInterval(() => {}, 1_000);
  const service = new LanguageService(
    { notebookDir: repo, npmCache: "npm", deno: null, denoTypes: false, typeFiles: [], typePackages: [] },
    { loadingMs: 120_000 },
  );
  try {
    const info = service.quickInfo("Math.max", 8);
    // Past the default wait, before the worker can have answered.
    t.mock.timers.tick(60_000);
    assert.match(String(await info), /max\(\.\.\.values/);
  } finally {
    service.close();
    clearInterval(alive);
  }
});

test("a type package the project has is in for the inspections held until TypeScript loaded (#654)", { skip: process.platform === "win32" }, async (t) => {
  // TypeScript is installed by a stand-in for npm, which takes long enough
  // that the request is in first, and held. The worker itself: only its
  // response says whether the package was in.
  const bin = mkdtempSync(join(tmpdir(), "cdpk-npm-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const alias = aliasFor("typescript", TYPESCRIPT_RANGE);
  writeFileSync(
    join(bin, "npm"),
    `#!/bin/sh\n/bin/sleep 1\n/bin/mkdir -p node_modules\n/bin/ln -s '${join(repo, "node_modules", "typescript")}' 'node_modules/${alias}'\n`,
    { mode: 0o755 },
  );
  const { notebook } = bareNotebook(t, { PATH: bin });
  mkdirSync(join(notebook, "node_modules", "@types"), { recursive: true });
  symlinkSync(join(repo, "node_modules", "@types", "node"), join(notebook, "node_modules", "@types", "node"), "dir");
  const options: WorkerOptions = {
    notebookDir: notebook, npmCache: "npm", deno: null, denoTypes: false, typeFiles: [], display: null,
    typePackages: [{ name: "@types/node", range: "24" }],
  };
  const worker = new Worker(workerEntry(new URL("../src/language-service-worker.ts", import.meta.url)), { workerData: options });
  try {
    const answered = new Promise<WorkerResponse>((resolve, reject) => {
      worker.on("error", reject);
      worker.on("message", (response: WorkerResponse) => {
        if ("id" in response) resolve(response);
      });
    });
    worker.postMessage({ type: "quickInfo", id: 1, code: "Math.max", cursor: 8 } satisfies WorkerRequest);
    const response = await answered;
    assert.ok("result" in response && response.result !== null, JSON.stringify(response));
    assert.ok(!("loading" in response), "answered before the type package was in");
  } finally {
    await worker.terminate();
  }
});

test("the first inspection in a new kernel has the declared type and documentation (#654)", async () => {
  // A 1 ms budget, so that loading takes longer on any machine; the longer
  // wait is raised for a loaded one.
  const types = new LanguageService(
    { notebookDir: repo, npmCache: "npm", deno: null, denoTypes: false, typeFiles: [], typePackages: [{ name: "@types/node", range: "24" }] },
    { budgetMs: 1, loadingMs: 30_000 },
  );
  const channels = new FakeChannels();
  let target: Target | null = null;
  const core = new KernelCore({
    runtime: "node",
    version: "0",
    channels,
    launchTarget: async (events) => (target = await Target.launch("node", events)),
    types,
    log: () => {},
    exit: () => {},
  });
  core.run().catch(assert.fail);
  try {
    const code = "ganymede.table";
    const inspect = channels.push("shell", "inspect_request", { code, cursor_pos: code.length, detail_level: 0 });
    const reply = await channels.replyOf("inspect_reply", inspect);
    const text = (reply.content.data as Record<string, string>)["text/plain"];
    assert.match(text, /table\(value: unknown, options\?: TableOptions\): Displayable\nShow rows and columns as a table\./);
  } finally {
    core.stopping();
    (target as Target | null)?.kill();
    types.close();
  }
});
