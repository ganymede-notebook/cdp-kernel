// Entry module for the target runtime. The kernel host launches
//   node --inspect=127.0.0.1:0 runtime/bootstrap.mjs
//   deno run -A --inspect=127.0.0.1:0 runtime/bootstrap.mjs
// then drives it over CDP. Everything the host needs from inside the
// runtime lives on globalThis.__cdpk; output to the host goes over plain
// stdout/stderr, with messages as records on stdout (see send below).
// Bun is launched as `bun runtime/bootstrap.mjs` and driven over a pipe
// instead; see bun-channel.mjs.
//
// Plain JavaScript on purpose: the same file must load unmodified in Node,
// Deno and Bun.

import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createContext, runInContext } from "node:vm";
import { createJupyter, shellFailure } from "./display.mjs";
import { quietRejections, ShellCellError, shellOffMessage } from "./shell-error.mjs";
import { describeValue, inspectPath, resolvePath } from "./introspect.mjs";
import { configureVariableInspector, describeVariableForCdp, sliceVariableForCdp } from "./variables.mjs";

const isDeno = typeof globalThis.Deno?.version?.deno === "string";
const isBun = typeof globalThis.Bun?.version === "string";
const ENC = new TextEncoder();
// Read once: an interrupt and the writes it cuts into must not look anything
// up on a global that a cell can replace (#647).
const { setImmediate: nativeSetImmediate, setTimeout: nativeSetTimeout, clearInterval: nativeClearInterval, queueMicrotask: microtask } = globalThis;
const { apply } = Reflect;
const { wait } = Atomics;
const { isArray } = Array;
const { now } = Date;
const NativeError = Error;
const NativePromise = Promise;
const stdinWait = new Int32Array(new SharedArrayBuffer(4));

const cwd = isDeno ? Deno.cwd() : process.cwd();
// pathToFileURL, not string concatenation: a directory name containing
// "#", "?" or "%" would otherwise cut the path short or turn into a query,
// breaking relative imports and import.meta (#22). It also handles Windows
// drive letters.
const cwdUrl = pathToFileURL(cwd.endsWith("/") ? cwd : cwd + "/");
// Stand-in referrer for cell code, like Deno's ./$deno$jupyter_repl.mts.
const replUrl = new URL("$cdpk$repl.mjs", cwdUrl);

const { inspect, inspectPlain, isProxy, isNativeError, readFile, writeOut, writeErr, readStdin } = await platform();
configureVariableInspector({ isProxy, isNativeError });

function base64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// --- Output ordering ----------------------------------------------------
// stdout/stderr reach the host over pipes, and so do messages: as records
// on stdout on Node and Deno, over Bun's channel on Bun. Every message has
// a number; stderr gets a gated marker ("m") with it, and stdout the record
// (Bun: a gated marker on both pipes). The host holds the message until
// both pipes have reached that number, and holds later pipe output until
// the message has gone out.
let barrierSeq = 0;
function barrier(gated = false) {
  const n = ++barrierSeq;
  const marker = `\x1b[cdpk:${n}${gated ? "m" : ""}]\x1b`;
  writeOut(marker);
  writeErr(marker);
  return n;
}

// Node and Deno: messages were a CDP binding's events, but an event just
// before an evaluate's reply delays the reply ~40 ms (#271). A record is
// the message's JSON, which holds no raw ESC, between "\x1b[cdpk:<" and
// "\x1b]". Cells can call this too; the host drops what isn't a message
// (#122).
let attached = false;
function sendRecord(text) {
  text = String(text);
  if (attached && !text.includes("\x1b")) writeOut(`\x1b[cdpk:<${text}\x1b]`);
}
if (!isBun) globalThis.__cdpk_send = sendRecord;

function send(payload) {
  if (isBun ? typeof globalThis.__cdpk_send !== "function" : !attached) return; // host not attached yet
  // Serialize before writing the marker: if the payload can't be
  // serialized (a BigInt, a cycle), the error reaches the cell without a
  // gated marker the host would wait on forever (#129). `payload` always
  // has a `kind`, so `body` is never "{}".
  const body = JSON.stringify(payload);
  if (isBun) {
    globalThis.__cdpk_send(`{"barrier":${barrier(true)},${body.slice(1)}`);
    return;
  }
  const n = ++barrierSeq;
  // The record first: a flush() can run between the two writes, and its
  // markers then can't get ahead of the record, nor can a send cut there
  // leave the host waiting for one. An interrupt waits for the end of both,
  // so that no record is cut short (#647).
  sending = true;
  try {
    sendRecord(`{"barrier":${n},${body.slice(1)}`);
    writeErr(`\x1b[cdpk:${n}m]\x1b`);
  } finally {
    sending = false;
    const question = heldAfterSend;
    heldAfterSend = 0;
    if (question !== 0) holdFor(question);
  }
}

/** Whether send() is between its two writes, and the question that found it there. */
let sending = false;
let heldAfterSend = 0;
const HOLD_MS = 25;
const holdCell = new Int32Array(new SharedArrayBuffer(4));
// With async hooks on, a callback that is terminated leaves its async
// context on Node's stack, and Node 22 aborts on finding it there. Emptying
// the stack first avoids that; Node 24 and later give no way to (#647).
let clearAsyncStack;
if (!isDeno && !isBun) {
  const { noDeprecation } = process;
  try {
    process.noDeprecation = true;
    clearAsyncStack = process.binding("async_wrap").clearAsyncIdStack;
  } catch {
    // Node 24 and later.
  }
  process.noDeprecation = noDeprecation;
}

/** Tells the host to terminate now, and blocks for its termination to arrive. */
function holdFor(question) {
  clearAsyncStack?.();
  writeErr(`\x1b[cdpk:${question}h]\x1b`);
  wait(holdCell, 0, 0, HOLD_MS);
}

// Read once, so a cell that changes the environment can't change it (#531).
const kernelVersion = isDeno ? Deno.env.get("CDPK_VERSION") : process.env.CDPK_VERSION;

// Shell cells (#645): on when the kernel says so, read once as above. The
// module is loaded here, not at first use, where an interrupt could stop its
// loading and leave every later shell cell waiting; an absolute URL, as the
// resolve hook re-parents this module's relative imports to the notebook
// directory.
const shellCells = (isDeno ? Deno.env.get("CDPK_SHELL_CELLS") : process.env.CDPK_SHELL_CELLS) === "1";
const createShell = shellCells ? (await import(new URL("./shell.mjs", import.meta.url).href)).createShell : undefined;
let shellSession;
function shell() {
  if (!shellCells) {
    const runtimeName = isDeno ? "deno" : isBun ? "bun" : "node";
    return Promise.reject(new ShellCellError(shellOffMessage(runtimeName)));
  }
  return Promise.resolve((shellSession ??= createShell({ signal: () => jupyter.namespace.signal })));
}

const jupyter = createJupyter({
  shell,
  inspect: (value) => inspect(value),
  // ganymede.params (#456): the kernel's environment reaches the target.
  params: () => (isDeno ? Deno.env.get("GANYMEDE_PARAMS") : process.env.GANYMEDE_PARAMS),
  // ganymede.version and ganymede.runtime (#531): the version rides in the
  // environment like params; the runtime tells its own name and version.
  version: () => kernelVersion,
  runtime: () =>
    isDeno
      ? { name: "deno", version: Deno.version.deno }
      : isBun
      ? { name: "bun", version: Bun.version }
      : { name: "node", version: process.versions.node },
  base64,
  readFile,
  send(msgType, content, metadata, buffers) {
    send({ kind: "iopub", msg_type: msgType, content, metadata, buffers: buffers.map(base64) });
  },
  // Work that reads ganymede.signal is left to stop by itself (#656).
  signalRead() {
    const n = ownerNow();
    if (n !== undefined) readers.add(n);
  },
  // For kernel loops that run a cell's callback, and must outlive its interrupt.
  detached: (fn) => runAs(undefined, fn),
  // Synchronous like Deno's op_jupyter_input: ask the host, then block on
  // stdin for its JSON-line reply.
  input(prompt, password) {
    send({ kind: "input_request", prompt, password });
    const line = readInputReply();
    if (line === null) return null;
    const reply = JSON.parse(line);
    if (reply.interrupted === true) {
      // Interrupted while waiting for the answer: unwind the cell, as
      // KeyboardInterrupt does in Python's input() (#121). The host
      // doesn't interrupt the target then, so abort ganymede.signal here.
      jupyter.abortSignal(reply.cell !== false);
      const err = new Error("Execution interrupted");
      err.name = "Interrupted";
      throw err;
    }
    return typeof reply.value === "string" ? reply.value : null;
  },
});

// --- Module loading -------------------------------------------------------
function resolveRelative(specifier) {
  return /^\.{0,2}\//.test(specifier) ? new URL(specifier, replUrl).href : specifier;
}

if (!isDeno && !isBun) {
  // Deno resolves npm:/jsr: natively; Node gets a resolve hook that adds
  // them and re-parents cell imports to the notebook's directory.
  const { installNodeResolveHooks } = await import("./node-hooks.mjs");
  installNodeResolveHooks({ shimUrl: import.meta.url, replUrl: replUrl.href });
}

// In a Deno project (#13), Deno's own resolution (import map, npm:, jsr:)
// goes first, as in `deno jupyter`. A bare package it can't place, because
// package.json dependencies resolve relative to *this* module rather than
// the notebook, is retried from the project's node_modules.
const inDenoProject = isDeno && Deno.env.get("CDPK_DENO_PROJECT") === "1";
const { resolveFromNodeModules } = inDenoProject ? await import("./node-modules-resolve.mjs") : {};

function isResolutionError(err, specifier) {
  return err instanceof TypeError && err.message.includes(`"${specifier}"`);
}

async function denoImport(specifier, options) {
  const resolved = resolveRelative(specifier);
  try {
    return await import(resolved, options);
  } catch (err) {
    const fromNodeModules = resolveFromNodeModules && isResolutionError(err, specifier)
      ? resolveFromNodeModules(specifier, cwd)
      : null;
    if (fromNodeModules === null) throw err;
    return await import(fromNodeModules, options);
  }
}

// Bun has neither npm: nor jsr:, and would resolve a bare name from this
// file's directory. npm:/jsr: install into a per-user cache as on Node
// (with `bun add`); anything else bare resolves from the notebook's
// directory, so its node_modules, or Bun's auto-install, supplies it.
const packages = isBun ? await import("./node-hooks.mjs") : null;

function bunResolve(specifier) {
  let pkg = null;
  if (specifier.startsWith("npm:")) pkg = packages.parsePackageSpecifier(specifier.slice(4));
  else if (specifier.startsWith("jsr:")) pkg = packages.jsrToNpm(specifier.slice(4));
  if (pkg) {
    const { dir, alias } = packages.ensureInstalled(pkg, "bun", { lockFile: packages.findLockFile(cwd) });
    return Bun.resolveSync(alias + pkg.subpath, dir);
  }
  // Relative, absolute, or a URL scheme such as node:, bun: or file:.
  if (/^(?:\.{0,2}\/|[a-z][a-z0-9+.-]*:)/i.test(specifier)) return resolveRelative(specifier);
  return Bun.resolveSync(specifier, cwd);
}

// The inspector holds a promise it awaits (callFunctionOn with awaitPromise)
// only weakly until its then-callback runs, so a GC after the promise
// settles but before that callback fails the call with "Promise was
// collected" (#55). hold() keeps the promise until a macrotask after it
// settles, by which time the inspector's callback has run.
const held = new Set();
function hold(value) {
  const promise = Promise.resolve(value);
  held.add(promise);
  const release = () => nativeSetTimeout(() => held.delete(promise), 0);
  promise.then(release, release);
  return promise;
}

// Before Node 24 (V8 13.6) the inspector holds a cell's result promise only
// weakly until it settles. So a garbage collection ends a cell that waits on
// a promise nothing else refers to, and one just after a throw replaces the
// cell's error (#670). hold() can't help: a cell goes
// to the inspector as source, so its promise is found with a V8 promise hook.
// Once a hook has been on, V8 runs awaits more slowly for good: about 15 ns each.
const weakResults = !isDeno && !isBun && Number(process.versions.node.split(".")[0]) < 24;
const promiseHooks = weakResults ? (await import("node:v8")).promiseHooks : undefined;
const NativeSet = Set;
const { add: setAdd, has: setHas } = Set.prototype;
const { get: mapGet, set: mapSet, delete: mapDelete } = Map.prototype;
const whenSettled = Promise.prototype.then;
/** Result promises of cells that haven't ended, by work number. */
const resultPromises = new Map();

/**
 * Keeps cell `n`'s result promise. Called inside the inspector's evaluate,
 * which chains onto that promise once the cell first awaits: the first chain
 * onto a promise made before this call. begin() lets it go again.
 */
function keepResult(n) {
  const made = new NativeSet();
  const stop = promiseHooks.onInit((promise, parent) => {
    if (parent === undefined || apply(setHas, made, [parent])) {
      apply(setAdd, made, [promise]);
      return;
    }
    stop();
    apply(mapSet, resultPromises, [n, parent]);
  });
  // In case a termination keeps the inspector from getting that far.
  nativeSetImmediate(stop);
}

/** Lets cell `n`'s result promise go once it has settled. The inspector chained onto it first, so it has seen that by then. */
function releaseResult(n) {
  const result = apply(mapGet, resultPromises, [n]);
  if (result === undefined) return;
  const drop = () => void apply(mapDelete, resultPromises, [n]);
  // eslint-disable-next-line @typescript-eslint/no-floating-promises -- drop handles both ways; then as captured, since a cell can replace it.
  apply(whenSettled, result, [drop, drop]);
}

// Yields one macrotask. Code the inspector dispatches calls this, and Node
// and Deno dispatch a message that arrives while JavaScript runs from a V8
// interrupt, which can land inside their timer code. A setTimeout there can
// create a timer list while the timer heap is mid-update, and the heap then
// loses it: every later setTimeout of that duration never fires (#237).
// setImmediate only appends to a linked list.
const yieldTask = () => new NativePromise((resolve) => nativeSetImmediate(resolve));

// Which cell or comm handler a timer belongs to, so that an interrupt can stop
// a loop that waits on one (#656). Only where the runtime keeps this in
// AsyncContextFrame: otherwise AsyncLocalStorage turns on async hooks, which
// are slow.
const ownsWork = isDeno ||
  (!isBun &&
    (Number(process.versions.node.split(".")[0]) >= 24 ||
      process.execArgv.includes("--experimental-async-context-frame")));
const owners = ownsWork ? new AsyncLocalStorage() : null;
/** True in a load of the kernel's own, and in what it starts; see load(). */
const loadMark = ownsWork ? new AsyncLocalStorage() : null;
/** The number of the running work, or undefined. */
const ownerNow = () => owners?.getStore();
const runAs = (owner, fn) => (owners ? owners.run(owner, fn) : fn());
// Taken once, as above: holds a callback's async context until it is called.
const { bind } = AsyncLocalStorage;

// An interrupted cell's timers don't call back (#656): mostly the inspector
// finds a loop that yields between two tasks, with nothing to terminate.
/** Numbers of the work the interrupt under way is to stop. */
let stopping = new Set();
/** Numbers of the work that has read ganymede.signal: it stops by itself. */
const readers = new Set();
/**
 * Work interrupts have stopped, each with the epoch its interrupt ended in.
 * Only the timers it had set by then stay quiet: what it made, a server say,
 * may call back for a later cell, which then runs in the stopped work's context.
 */
const stopped = new Map();
let epoch = 0;
/**
 * Timeouts that fired while their work was only being stopped, by timer id:
 * it may yet end by itself.
 */
const kept = new Map();
/** Numbers of all the work interrupts have stopped, readers of ganymede.signal too. */
const abandonedWork = new Set();

/**
 * The timer callback of some work that is running, and since when (#667).
 * A termination skips the `finally` that clears it: by then it is older than
 * an interrupt's patience, or of work being stopped, so it spares nothing.
 *
 * @type {{ n: number, at: number, seen: number } | undefined}
 */
let timerCallback;
/** Whether work `n` is none that an interrupt is stopping, or has stopped. */
const isLeft = (n) => !stopping.has(n) && !abandonedWork.has(n);
/** When a callback of such work last returned. */
let leftEnded = 0;
/** The last interrupt, by `since`, that found such a callback running. */
let sparedFor = 0;

/** Calls a timer's callback, noting that work `n` set it. */
function callTimer(n, callback, self, given) {
  if (n === undefined) return apply(callback, self, given);
  timerCallback = { n, at: now(), seen: 0 };
  try {
    return apply(callback, self, given);
  } finally {
    if (isLeft(n)) leftEnded = now();
    // Last: after a blocking call, the first call here may be where the host's
    // question is answered.
    timerCallback = undefined;
  }
}

/**
 * What to answer while a timer callback runs that some work left, and this
 * interrupt doesn't stop: terminating it would end its chain or interval for
 * good (#667). "left" the first time this run of it is found, as the
 * interrupted work isn't what runs, and "other" after that. Undefined for any
 * other code, and once the callback has run for `patience` ms: it is ended.
 */
function spared(since, patience) {
  const found = timerCallback;
  if (!found || !isLeft(found.n) || now() - found.at >= patience) return undefined;
  const again = found.seen === since;
  found.seen = sparedFor = since;
  return again ? "other" : "left";
}

// A realm no cell can reach: V8 captures and formats a stack there with that
// realm's Error, whatever a cell did to its own, such as freezing it or
// setting stackTraceLimit to 0.
const capture = ownsWork
  ? runInContext(
    "Error.prepareStackTrace = (_, frames) => frames; (below) => { const site = {}; Error.captureStackTrace(site, below); return site; }",
    createContext(),
  )
  : undefined;

/**
 * Whether a cell's own code called `below`: its frames name no file. Nor do
 * those of eval and new Function, which a library may use too, so the frame
 * further out answers for them, if there is one.
 */
function calledByCell(below) {
  const frames = capture(below).stack;
  // V8's own functions, such as the Promise constructor, have no line.
  const lines = isArray(frames) ? frames.filter((frame) => frame.getLineNumber() !== null) : [];
  const caller = lines.find((frame) => !frame.isEval()) ?? lines[0];
  return caller !== undefined && !caller.getFileName();
}

// Interrupts on Node and Deno (#647); see Target.#stopRunning in src/target.ts.
/** Cells and comm handlers up to this number that haven't begun must not. */
let stoppedWork = 0;
/**
 * Whether cell or comm handler `n` may still begin. Asked without an await
 * between the answer and its code: a question answered just as it resumes
 * from one finds no frames, so nothing would be terminated.
 */
function begin(n) {
  if (n <= stoppedWork) return false;
  releaseResult(n);
  owners?.enterWith(n);
  return true;
}
// Never settles. The host has stopped waiting for an interrupted cell.
const never = () => new NativePromise(() => {});

const kernelDir = new URL("./", import.meta.url).href;
const kernelPath = fileURLToPath(kernelDir);

/** Whether a stack frame is the runtime's or the kernel's code, not a cell's or a library's. */
function isRuntimeFrame(file) {
  return /^(?:node|ext):/.test(file) || file.startsWith(kernelDir) || file.startsWith(kernelPath);
}

/** Whether a stack frame is a cell's own code: it names no file. eval's name none either, so they don't count. */
const isCellFrame = (frame) => !frame.isEval() && !frame.getFileName();

/** How many loads of the kernel's own libraries, such as Vega, are under way (#661). */
let loading = 0;
/** When the last of them ended. */
let loadEnded = 0;
/**
 * Runs `start`, which loads a library, apart from the cell that needs it
 * first: later cells share the library, so an interrupt leaves the load alone.
 * A module whose evaluation is terminated never finishes, and every later
 * import of it waits forever.
 *
 * @template T
 * @param {() => Promise<T>} start
 * @returns {Promise<T>}
 */
function load(start) {
  loading++;
  const done = () => {
    loading--;
    loadEnded = now();
  };
  // In a task of its own, so that no cell is below it on the stack. A microtask
  // would be dropped if the cell's code is terminated before it runs.
  const run = () => yieldTask().then(start);
  // Marked, so that interrupting() can tell its microtasks from others.
  const loaded = runAs(undefined, () => (loadMark ? loadMark.run(true, run) : run()));
  loaded.then(done, done);
  return loaded;
}

/** Waits that came due while their work was being stopped; see unlessStopped(). */
let due = [];

/**
 * `promise`, as the running cell or comm handler waits for it: once that is
 * stopped, the wait never settles, so the code after it doesn't run. What the
 * kernel shares between cells, such as a load, goes on. Work that has read
 * ganymede.signal goes on too, as with its timers.
 *
 * @template T
 * @param {Promise<T>} promise
 * @returns {Promise<T>}
 */
function unlessStopped(promise) {
  const n = ownerNow();
  if (n === undefined) return promise;
  const at = epoch;
  return new NativePromise((resolve) => {
    const decide = () => {
      if (at <= stopped.get(n)) return;
      // Not known until the interrupt ends whether it stops this work.
      if (stopping.has(n) && !readers.has(n)) due.push(decide);
      else resolve(promise);
    };
    promise.then(decide, decide);
  });
}

/** Whether running() last found code of the runtime's with no other below it. */
let bare = false;

/**
 * What runs right now. The inspector evaluates this in the middle of it, so
 * the stack below this call is that code's. "idle", "runtime" when the
 * innermost code is the runtime's own, "cell", or "loading" when `loads` and
 * no cell's code is on the stack. Sets `bare` when all the code is the
 * runtime's own.
 */
function running(loads) {
  bare = false;
  const { prepareStackTrace, stackTraceLimit } = NativeError;
  try {
    // All of it: a cell's frame may be far down.
    NativeError.stackTraceLimit = Infinity;
    NativeError.prepareStackTrace = (_, frames) => frames;
    const frames = new NativeError().stack;
    if (!isArray(frames)) return "runtime";
    // This function, interrupting() and the host's expression. V8's own
    // functions, such as Array.prototype.map, have no line.
    const below = frames.slice(3).filter((frame) => frame.getLineNumber() !== null);
    if (below.length === 0) return "idle";
    if (loads && !below.some(isCellFrame)) return "loading";
    const isRuntime = (frame) => isRuntimeFrame(frame.getFileName() ?? "");
    if (!isRuntime(below[0])) return "cell";
    bare = below.every(isRuntime);
    return "runtime";
  } finally {
    NativeError.prepareStackTrace = prepareStackTrace;
    NativeError.stackTraceLimit = stackTraceLimit;
  }
}

/**
 * Whether the event loop has turned since an "idle" answer of an interrupt armed
 * this. While a library loads, `answers` counts the later answers that found
 * microtasks not marked as the load's, and `other` is when the first came.
 */
let turn = { since: 0, at: 0, turned: true, answers: 0, other: /** @type {number | undefined} */ (undefined) };
/**
 * While a library loads: how many answers have to find microtasks not marked as
 * the load's, with the loop not turning, before they are terminated. Time alone
 * won't do, as a load can block the thread for seconds, which is one answer.
 * The answers have to span `patience` too: 100 of them take well under a second.
 */
const LOAD_ANSWERS = 100;

/**
 * Whether the event loop hasn't turned for some time after an "idle" answer.
 * Time spent in callbacks that spared() leaves alone doesn't count.
 */
function inMicrotasks(since) {
  // A new one once the last has fired: the cell may turn the loop, then stay
  // in microtasks. And one for each interrupt, should a termination lose it.
  if (turn.since !== since || turn.turned) {
    const probe = (turn = { since, at: now(), turned: false, answers: 0, other: undefined });
    nativeSetImmediate(() => (probe.turned = true));
    return false;
  }
  return now() - Math.max(turn.at, leftEnded) >= 10;
}

/**
 * The host's question `n`, as it interrupts everything up to `work`: what
 * runs? In a cell's own code this tells the host with a held marker and
 * blocks, so the termination the host then sends is the next thing the
 * runtime sees. In the runtime's own code too, once `patience` ms have
 * passed `since`: a cell may do nothing but wait in blocking calls. Between
 * two microtasks of a loop of them there are no frames either, but then the
 * event loop doesn't turn.
 *
 * While a library of the kernel's own loads, what isn't a cell's code is
 * taken to be the load, and "nothing runs" is answered "loading", which the
 * host never terminates. Microtasks then may be the load's too: the answer is
 * "wait", to be asked again. Where the runtime says whose a microtask is, it
 * stays "wait" for one of the load's own: the loop may not turn in a load for
 * seconds, as when Deno runs file operations that are already done one after
 * another (#671). Others are terminated once LOAD_ANSWERS answers over
 * `patience` ms have found them, a module's loop that
 * ganymede.controls.interact runs as no cell's work included.
 * For `patience` ms after a load that ended during this interrupt, "wait" is
 * answered in place of "loading": the load is over, but what runs then mustn't
 * be terminated yet, nor counted as nothing running.
 *
 * A timer callback that other work left is answered as spared() says, not
 * held. Once one has been, and after `patience` ms, the runtime's code with no
 * other below it is "other" too: Deno exits when terminated between callbacks.
 * Not in the interrupted work's own context, such as its stream's: a loop there
 * must still be terminated.
 *
 * In the middle of send() the answer is "sending", and send() writes the held
 * marker at its end.
 */
function interrupting(n, work, since, patience, unsettled) {
  // Never lower than before: interrupts run one after another.
  stoppedWork = work;
  stopping = new Set(unsettled || []);
  if (sending) {
    // Before the send is marked to be held, which would end the callback too.
    const answer = spared(since, patience);
    if (answer) return answer;
    heldAfterSend = n;
    return "sending";
  }
  // Also just after a load that ended during this interrupt: the time it took,
  // with the thread blocked say, mustn't count against what runs now.
  const loads = loading > 0 || (loadEnded >= since && now() - loadEnded < patience);
  const what = running(loads);
  if (what === "loading") return loading > 0 ? what : "wait";
  if (what === "idle") {
    if (!inMicrotasks(since)) return loading > 0 ? "loading" : what;
    if (loading > 0) {
      // The load's own are marked (see load()), and not counted: they would
      // leave the first other one to be terminated at once.
      if (loadMark?.getStore()) return "wait";
      turn.other ??= now();
      if (++turn.answers < LOAD_ANSWERS || now() - turn.other < patience) return "wait";
    }
  } else {
    const answer = spared(since, patience);
    if (answer) return answer;
    if (what === "runtime") {
      if (now() - since < patience) return what;
      if (bare && sparedFor === since && isLeft(ownerNow())) return "other";
    }
  }
  holdFor(n);
  return "held";
}

// A runtime that answers this has outlived a termination: its event loop
// has turned since.
const turned = () => hold(yieldTask().then(yieldTask).then(() => true));

/** A cell or comm handler begins: a termination may have cut a send() short. */
function sendingIsOver() {
  sending = false;
}

// Adds the cause to an error from a Deno member the --deno-compat shim
// lacks (#172); the identity everywhere else.
let explainError = (text) => text;

globalThis.__cdpk = {
  // The host calls this once it reads message records (Node and Deno).
  attach: () => void (attached = true),
  // Kernelspec preload modules (#569), as the browser target's (#384): the
  // host calls this after attach, so their output and comms reach it.
  // Each is imported in order, and a default export that is a function is
  // called with `{ ganymede, jupyter }`, one object under two names. One
  // that fails is reported on stderr and skipped. All of them share one
  // `timeoutMs`: past it (a module may wait on the frontend, which can't
  // answer before the kernel serves), the one running is reported, the
  // start goes on, and the rest still run, in order, afterwards.
  async preload(specifiers, timeoutMs) {
    // Dispatched by the inspector, like a cell: yield first (#237).
    await yieldTask();
    let current = null;
    const all = (async () => {
      for (const specifier of specifiers) {
        current = specifier;
        try {
          const mod = await globalThis.__cdpk.import(specifier);
          if (typeof mod.default === "function") await mod.default({ ganymede: jupyter.namespace, jupyter: jupyter.namespace });
        } catch (err) {
          reportUncaught(`Preloading ${specifier} failed`, err);
        }
      }
      return false;
    })();
    let timer;
    const late = new Promise((resolve) => (timer = setTimeout(() => resolve(true), timeoutMs)));
    try {
      if (await Promise.race([all, late])) {
        writeErr(`Preloading ${current} hasn't finished after ${timeoutMs} ms; the kernel starts without waiting for the preloads left\n`);
      }
    } finally {
      clearTimeout(timer);
    }
  },


  // A %%bash cell (#645), as src/magic-cell.ts writes it. shellCheck is
  // apart from it, so --out's variable is set before a failure is thrown.
  async shellCell({ script, out }) {
    // Only --out's variable is ever read, so only then is the output kept.
    return (await shell()).run(script, { show: { stdout: !out, stderr: true }, collect: out });
  },
  shellCheck(result) {
    if (result.code !== 0) throw shellFailure(result);
  },

  // A %%sql cell (#646), on ganymede.sql's database.
  sqlCell: (statements) => jupyter.sqlCell(statements),

  // Cell code awaits this first; see PRELUDE in src/transform.ts.
  tick: yieldTask,
  // Node and Deno: interrupts (#647).
  begin,
  never,
  interrupting,
  turned,
  // Node: the resolve hook re-parents these imports. Deno would resolve
  // relative paths against this file, so denoImport does it here.
  import: (specifier, options) =>
    isDeno
      ? denoImport(specifier, options)
      : isBun
      ? import(bunResolve(specifier), options)
      : import(specifier, options),
  meta: {
    url: replUrl.href,
    dirname: cwd,
    filename: fileURLToPath(replUrl),
    resolve: (specifier) => new URL(specifier, replUrl).href,
  },
  barrier,
  hold,
  // What ganymede.chart and ganymede.sql load on first use, and a cell's wait
  // for it (#661).
  load,
  unlessStopped,
  // inspect_request (#10). CDP targets find the value with
  // throwOnSideEffect and describe it here; Bun resolves the path here
  // too, by descriptor, so nothing runs.
  describeForInspect: (value, detail) => describeValue(value, { inspect: inspectPlain, detail }),
  inspectPath: (path, detail) => inspectPath(path, { inspect: inspectPlain, detail }),
  resolvePath,
  // Both under the host's work number, so that an interrupt ends their waits
  // too (#661).
  broadcastResult: (n, result, work) => runAs(work, () => jupyter.broadcastResult(n, result)),
  // execute_request's user_expressions (#340).
  formatJson: async (value, work) => JSON.stringify(await runAs(work, () => jupyter.namespace.format(value))),
  // ganymede.signal (#418, #421): a new one as each cell starts; the host
  // aborts the running ones on interrupt.
  startCell(n) {
    sendingIsOver();
    jupyter.startCell();
    if (promiseHooks && n !== undefined) keepResult(n);
  },
  // `abandoned` numbers the work the interrupt stopped (#656): the timers it
  // has set stay quiet, and its waits never end. Work that ended by itself gets
  // the timeouts and waits kept back.
  abortSignal(cellRunning, abandoned = []) {
    for (const n of abandoned) {
      abandonedWork.add(n);
      if (!readers.has(n)) stopped.set(n, epoch);
      // It may never settle, so it would be kept for good (#670).
      apply(mapDelete, resultPromises, [n]);
    }
    epoch++;
    stopping = new Set();
    for (const decide of due) nativeSetImmediate(decide);
    due = [];
    // Each in a later task: a later interrupt couldn't reach it from inside
    // this call, and a clear in between, say by an abort listener, counts.
    for (const [id, run] of kept) {
      nativeSetImmediate(() => {
        if (kept.get(id) !== run) return;
        kept.delete(id);
        run();
      });
    }
    jupyter.abortSignal(cellRunning);
  },
  // The debugger's rich variable viewer (#18), synchronously: it runs while
  // the target is paused. A value whose $display is async shows as text.
  richBundle(value) {
    const bundle = jupyter.formatNow(value);
    return JSON.stringify(typeof bundle?.then === "function" ? { "text/plain": inspectPlain(value) } : bundle);
  },
  // Variable inspector summaries, previews and paged/filtered/sorted slicing.
  describeVariable: describeVariableForCdp,
  sliceVariable: sliceVariableForCdp,
  // Frontend comm messages (#9), from the host's shell channel. Handlers
  // run after one macrotask, like cells, so interrupt can reach them.
  async commDispatch(msgType, content, metadata, buffers64, ownSignal, work = Infinity) {
    await globalThis.__cdpk.tick();
    if (work <= stoppedWork) await never();
    sendingIsOver();
    const buffers = buffers64.map((b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0)));
    return await runAs(work, () => jupyter.commDispatch(msgType, content, metadata, buffers, ownSignal));
  },
  // The same, for a message the host wrote to stdin (Node and Deno). A
  // value passed as a CDP call argument is compiled as source, and V8's
  // compilation cache keeps that source until the heap nears its limit, so
  // each message's data would stay in memory (#287). Read before the first
  // await, so messages are taken in the order the host wrote them.
  commDispatchFromStdin() {
    const dispatch = () => {
      const { msgType, content, metadata, buffers, ownSignal, work } = readCommRecord();
      return globalThis.__cdpk.commDispatch(msgType, content, metadata, buffers, ownSignal === true, work);
    };
    // Node's inspector can run this call in the middle of a blocking stdin
    // read, e.g. a prompt's, when the message came on a kernel subshell
    // (#417): reading then would take bytes from the middle of that read.
    if (stdinReading) {
      const resumed = new Promise((resolve) => afterStdinRead.push(resolve));
      // A read is synchronous, so by the next task it has ended. If the flag
      // is still set, an interrupt terminated the read before its finally.
      yieldTask().then(() => {
        if (stdinReading) endStdinRead();
      });
      return resumed.then(dispatch);
    }
    return dispatch();
  },
  describeError(value) {
    if (value instanceof Error) {
      const message = explainError(value.message);
      const stack = stackOf(value).replace(value.message, () => message);
      return JSON.stringify({ name: value.name, message, stack });
    }
    return JSON.stringify({ name: "Error", message: inspect(value), stack: "" });
  },
};
Object.defineProperty(globalThis, "__cdpk", { enumerable: false });

// A cell's timers are wrapped. Those an interrupted cell had set don't call
// back (#656), unless a library set them: later cells may share its state. And
// Deno exits when an interrupt ends a timer's callback, and the notebook's
// state goes with it; a microtask it can end safely (#647). So on Deno a cell's
// timers run their callbacks in one, right after the timer fires.
if (ownsWork) {
  for (const name of ["setTimeout", "setInterval", "setImmediate"]) {
    const native = globalThis[name];
    const { [name]: timer } = {
      [name](callback, ...args) {
        if (typeof callback !== "function") return apply(native, this, [callback, ...args]);
        const n = ownerNow();
        const at = epoch;
        // Now, not as it fires: refresh() fires a timeout again, and a call
        // site kept for later would keep each link of a chain of timeouts.
        const fromCell = n !== undefined && calledByCell(timer);
        // An interrupt ends a callback before its `finally`. An interval
        // found still busy was ended so, and would be busy again.
        let busy = false;
        let id;
        const run = (self, given) => {
          if (!isDeno) return callTimer(n, callback, self, given);
          microtask(() => {
            busy = true;
            try {
              callTimer(n, callback, self, given);
            } finally {
              busy = false;
            }
          });
        };
        const later = function (...given) {
          // Fired again, by refresh(): this call stands for the one held back.
          kept.delete(id);
          if (busy && name === "setInterval") return nativeClearInterval(id);
          if (fromCell) {
            if (at <= stopped.get(n)) {
              if (name === "setInterval") nativeClearInterval(id);
              return;
            }
            if (stopping.has(n) && !readers.has(n)) {
              // An interval fires again by itself.
              if (name === "setInterval") return;
              // Node's close() clears a timeout without the global.
              const armed = id._onTimeout;
              kept.set(id, bind(() => {
                if (!(at <= stopped.get(n)) && !(armed && !id._onTimeout)) run(this, given);
              }));
              return;
            }
          }
          return run(this, given);
        };
        return (id = apply(native, this, [later, ...args]));
      },
    };
    // Its name and length, and what util.promisify uses.
    const { prototype: _, ...own } = Object.getOwnPropertyDescriptors(native);
    Object.defineProperties(timer, own);
    Object.defineProperty(globalThis, name, { value: timer, writable: true, enumerable: true, configurable: true });
  }
}
// Clearing a timeout that has fired also takes it from those kept back.
if (ownsWork) {
  for (const name of ["clearTimeout", "clearInterval", "clearImmediate"]) {
    const native = globalThis[name];
    globalThis[name] = {
      [name](id) {
        kept.delete(id);
        // Node also takes a timeout's number, or that as a string.
        if (kept.size > 0 && (typeof id === "number" || typeof id === "string")) {
          for (const timeout of kept.keys()) if (+timeout === +id) kept.delete(timeout);
        }
        return apply(native, this, [id]);
      },
    }[name];
  }
}

globalThis.jupyter = jupyter.namespace;
globalThis.ganymede = jupyter.namespace;
globalThis.prompt = jupyter.prompt;
globalThis.confirm = jupyter.confirm;
if (isDeno) {
  // Existing Deno notebooks use Deno.jupyter, but outside `deno jupyter`
  // that is a non-configurable getter that throws. The global binding
  // itself is configurable, so swap in an object with its own `jupyter`
  // that inherits everything else from the real namespace. Not a Proxy:
  // completion can't list a Proxy's properties, and Shift-Tab's
  // side-effect-free evaluation can't read through one (#132). So
  // Object.keys(Deno) and console.log(Deno) show only `jupyter`, and
  // Deno's functions are called with `this` set to this object (they
  // don't use it).
  const real = globalThis.Deno;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Deno");
  const shim = Object.create(real, {
    jupyter: { value: jupyter.namespace, enumerable: true, configurable: true, writable: true },
  });
  Object.defineProperty(globalThis, "Deno", { ...descriptor, value: shim });
} else if (process.env.CDPK_DENO_COMPAT === "1" && globalThis.Deno === undefined) {
  // Opt-in (install --deno-compat): a Deno namespace for notebooks written
  // against `deno jupyter`. See runtime/deno-compat.mjs for the trade-off.
  // Absolute URL: the resolve hook re-parents this module's relative
  // imports to the notebook directory.
  const { createDenoShim, explainMissing } = await import(new URL("./deno-compat.mjs", import.meta.url).href);
  const shim = createDenoShim({ jupyter: jupyter.namespace });
  globalThis.Deno = shim;
  explainError = (text) => explainMissing(text, shim);
}

/**
 * An error's stack, with its first line naming the error. Bun now and then
 * (about one throw in twenty, #216) records a stack whose first line is a
 * bare "Error", though name and message are set; the frames are right, so
 * only the header is rebuilt.
 */
function stackOf(err) {
  const stack = err.stack;
  if (typeof stack !== "string") return "";
  const nl = stack.indexOf("\n");
  const first = nl === -1 ? stack : stack.slice(0, nl);
  if (first !== "Error" || !err.message) return stack;
  return `${err.name}: ${err.message}${nl === -1 ? "" : stack.slice(nl)}`;
}

// An error thrown later by a cell's timer or promise must not kill the kernel.
function reportUncaught(kind, err) {
  if (quietRejections.has(err)) return;
  writeErr(`${kind}: ${explainError(err instanceof Error ? (stackOf(err) || err.message) : inspect(err))}\n`);
}
if (isDeno) {
  globalThis.addEventListener("unhandledrejection", (e) => {
    e.preventDefault();
    reportUncaught("Uncaught (in promise)", e.reason);
  });
  globalThis.addEventListener("error", (e) => {
    e.preventDefault();
    reportUncaught("Uncaught", e.error);
  });
} else {
  process.on("unhandledRejection", (err) => reportUncaught("Uncaught (in promise)", err));
  process.on("uncaughtException", (err) => reportUncaught("Uncaught", err));
}

// Keep the event loop alive between cells.
setInterval(() => {}, 1 << 30);

// A host killed by SIGKILL can't stop its runtime, and nothing visible to
// JS here changes when its inspector sessions drop, so watch for the host
// itself going: reparented, or no longer there (#219). Bun exits on its
// channel's EOF instead.
if (!isBun) {
  // Held here, so a cell that reassigns them can't break the watch.
  const proc = process;
  const exit = process.exit.bind(process);
  const host = proc.ppid;
  const hostGone = () => {
    if (proc.ppid !== host) return true;
    try {
      proc.kill(host, 0);
      return false;
    } catch (err) {
      return err?.code === "ESRCH";
    }
  };
  setInterval(() => {
    if (hostGone()) exit(1);
  }, 2000);
}

if (isBun) {
  const { startChannel } = await import("./bun-channel.mjs");
  const { createHandler } = await import("./evaluator.mjs");
  startChannel(createHandler(globalThis.__cdpk), {
    versions: { runtime: Bun.version, engine: `JavaScriptCore (WebKit ${process.versions.webkit.slice(0, 12)})` },
  });
}

function writeAllSync(writeSync, bytes) {
  while (bytes.length > 0) bytes = bytes.subarray(writeSync(bytes));
}

async function platform() {
  if (isDeno) {
    const util = await import("node:util").catch(() => null);
    const out = Deno.stdout.writeSync.bind(Deno.stdout);
    const err = Deno.stderr.writeSync.bind(Deno.stderr);
    return {
      inspect: (v) => Deno.inspect(v, { colors: true, depth: 4 }),
      inspectPlain: (v) => Deno.inspect(v, { colors: false, depth: 2 }),
      isProxy: util?.types?.isProxy,
      isNativeError: util?.types?.isNativeError,
      readFile: (p) => Deno.readFileSync(p),
      // writeSync can write part of the buffer; a record must go out whole.
      writeOut: (s) => writeAllSync(out, ENC.encode(s)),
      writeErr: (s) => writeAllSync(err, ENC.encode(s)),
      readStdin: (bytes) => Deno.stdin.readSync(bytes) ?? 0,
    };
  }
  const util = await import("node:util");
  const fs = await import("node:fs");
  // Node writes to a pipe without blocking and queues what doesn't fit for
  // the event loop to flush. input() blocks the main thread in readSync, so
  // queued output, and the input_request's barrier marker after it, would
  // never reach the host (#131). Blocking writes finish before readSync
  // starts, as Node already does on Windows. Bun has no _handle and needs
  // its own fix (#180).
  if (isBun) {
    await syncBunOutput();
  } else {
    for (const stream of [process.stdout, process.stderr]) stream._handle?.setBlocking?.(true);
    // An interrupt can end a write half way, after which the stream takes
    // every later one for queued behind it and writes nothing (#647).
    await writeThrough();
  }
  return {
    inspect: (v) => util.inspect(v, { colors: true, depth: 4 }),
    inspectPlain: (v) => util.inspect(v, { colors: false, depth: 2 }),
    isProxy: util.types.isProxy,
    isNativeError: util.types.isNativeError,
    readFile: (p) => fs.readFileSync(p),
    // Bound now: a cell or library that patches process.stdout.write to
    // capture output must not swallow message records (#271).
    writeOut: process.stdout.write.bind(process.stdout),
    writeErr: process.stderr.write.bind(process.stderr),
    readStdin: (bytes) => {
      for (;;) {
        try {
          return fs.readSync(0, bytes, 0, bytes.length, null);
        } catch (err) {
          if (err.code !== "EAGAIN") throw err;
          wait(stdinWait, 0, 0, 10);
        }
      }
    },
  };
}

// Makes process.stdout.write and process.stderr.write finish before they
// return, past the stream's own state.
async function writeThrough() {
  const { writeAll } = await import(new URL("./bun-channel.mjs", import.meta.url).href);
  const nextTick = process.nextTick.bind(process);
  for (const [stream, fd] of [[process.stdout, 1], [process.stderr, 2]]) {
    // Callbacks run on one tick, and one repeated, as console.log's is, is
    // counted rather than kept, as Node's streams do: a loop that never yields
    // would otherwise queue one for every line.
    let waiting = [];
    const callBack = () => {
      const due = waiting;
      // First, as an interrupt can end a callback.
      waiting = [];
      for (const { callback, count } of due) {
        for (let i = 0; i < count; i++) {
          try {
            callback(null);
          } catch (err) {
            // Uncaught all the same, without losing the calls after it.
            nextTick(() => {
              throw err;
            });
          }
        }
      }
    };
    stream.write = (chunk, encoding, callback) => {
      if (typeof encoding === "function") [callback, encoding] = [encoding, undefined];
      writeAll(fd, chunk, typeof encoding === "string" ? encoding : undefined);
      if (callback) {
        // Before the push: an interrupt between them leaves a tick too many, not too few.
        if (waiting.length === 0) nextTick(callBack);
        const last = waiting[waiting.length - 1];
        if (last?.callback === callback) last.count++;
        else waiting.push({ callback, count: 1 });
      }
      return true;
    };
  }
}

// Bun makes stdout and stderr non-blocking once process.stdout or
// process.stderr exists, and then queues what doesn't fit in the pipe for
// its event loop, console.log's output included. input() blocks the main
// thread in readSync, so queued output, and the input_request's barrier
// marker after it, would never reach the host (#180). Here every write
// finishes before it returns: process.stdout.write and process.stderr.write
// write through, and console is Node's Console over them, so console output
// is formatted as on Node.
async function syncBunOutput() {
  const { Console } = await import("node:console");
  await writeThrough();
  const sync = new Console({ stdout: process.stdout, stderr: process.stderr, colorMode: true });
  for (const key of Object.keys(console)) {
    if (typeof sync[key] === "function") console[key] = sync[key].bind(sync);
  }
}

// The host writes two kinds of record to stdin, both read synchronously: a
// prompt's reply, as one JSON line, and a frontend comm message (#287), as
// a `comm <length>` line followed by that many bytes of JSON.
const COMM_HEADER = /^comm (\d+)$/;

/** `n` bytes from stdin, or null if it ends first. */
function readExactly(n) {
  const bytes = new Uint8Array(n);
  for (let at = 0; at < n;) {
    const got = readStdin(bytes.subarray(at));
    if (!got) return null;
    at += got;
  }
  return bytes;
}

function readLine() {
  const bytes = [];
  for (;;) {
    const byte = readExactly(1)?.[0] ?? null;
    if (byte === null) return bytes.length ? new TextDecoder().decode(new Uint8Array(bytes)) : null;
    if (byte === 0x0a) return new TextDecoder().decode(new Uint8Array(bytes));
    bytes.push(byte);
  }
}

/**
 * Comm records read while waiting for a prompt's reply. A comm message on
 * a kernel subshell (#417) can be written while a cell waits in input();
 * its dispatch runs after, and takes it from here.
 */
const commRecords = [];

/** Whether a read from stdin is in progress, and what waits for it to end. */
let stdinReading = false;
const afterStdinRead = [];

function readingStdin(read) {
  stdinReading = true;
  try {
    return read();
  } finally {
    endStdinRead();
  }
}

function endStdinRead() {
  stdinReading = false;
  // In order, so comm records are taken as the host wrote them.
  for (const resume of afterStdinRead.splice(0)) resume();
}

/** The next prompt reply's line; comm records before it are kept. */
function readInputReply() {
  return readingStdin(readInputReplyNow);
}

function readInputReplyNow() {
  for (;;) {
    const line = readLine();
    const comm = line === null ? null : COMM_HEADER.exec(line);
    if (comm === null) return line;
    const body = readExactly(Number(comm[1]));
    if (body !== null) commRecords.push(body);
  }
}

/** The next comm message, past any prompt reply left unread. */
function readCommRecord() {
  return readingStdin(readCommRecordNow);
}

function readCommRecordNow() {
  const kept = commRecords.shift();
  if (kept !== undefined) return JSON.parse(new TextDecoder().decode(kept));
  for (;;) {
    const line = readLine();
    if (line === null) throw new Error("stdin closed before a comm message arrived");
    const comm = COMM_HEADER.exec(line);
    if (comm === null) continue;
    const body = readExactly(Number(comm[1]));
    if (body === null) throw new Error("stdin closed in the middle of a comm message");
    return JSON.parse(new TextDecoder().decode(body));
  }
}

// Keep this the last statement. The host waits for it before it calls in, and
// the inspector can run such a call in the middle of this module, before the
// declarations above it are initialized (#682).
globalThis.__cdpk.ready = true;
