# Node and Deno

Node and Deno targets are driven the way `deno jupyter` drives its own REPL
isolate: over the Chrome DevTools Protocol (CDP), the protocol behind
`--inspect` and Chrome's DevTools. The host launches the runtime with its
inspector on, connects to the inspector's WebSocket, and runs every cell
with `Runtime.evaluate`. The code is in `src/target.ts` (the `Target`
class), `src/cdp.ts` (a small CDP client) and `runtime/bootstrap.mjs` (what
the target loads). For what the pieces have in common with the other
runtimes, start with [Runtime integrations](integrations.md).

![The host holds two CDP sessions on the target's inspector WebSocket, a shell session for evaluation and a control session for interrupts, and reads the target's stdout and stderr pipes. It writes prompt() replies to the target's stdin. Inside the target, runtime/bootstrap.mjs installs globalThis.__cdpk.](images/integrations/cdp-target.svg)

## Launch

The host spawns one of:

```sh
node --inspect=127.0.0.1:0 --inspect-publish-uid=stderr \
  --no-force-async-hooks-checks runtime/bootstrap.mjs
deno run --allow-all --node-modules-dir=none --no-lock \
  --inspect=127.0.0.1:0 --inspect-publish-uid=stderr runtime/bootstrap.mjs
```

(`launchCommand` in `src/target.ts`.) Each flag has a reason:

- **`--inspect=127.0.0.1:0`** binds the inspector to loopback on a free
  port, so several kernels never collide.
- **`--inspect-publish-uid=stderr`** keeps the inspector's URL private.
  CDP has no authentication: whoever holds the WebSocket URL can run code
  in the target. By default the inspector also lists the URL at
  `http://127.0.0.1:<port>/json/list`, where any local process could read
  it. With this flag the URL, which ends in a random UUID, appears only on
  the target's stderr, and only the host reads that pipe.
- **Deno: `--node-modules-dir=none --no-lock`.** Deno looks for a config
  file next to the main module, which is this package. `none` gives the
  global-cache behaviour `deno jupyter` has in a plain directory, and
  `--no-lock` stops Deno from writing a `deno.lock` into the package.
- **Node: `--no-force-async-hooks-checks`.** An interrupt that ends a
  timer's callback leaves Node's record of async contexts one entry too
  long. Node would exit when it next checks that record. The check is there
  to catch add-ons that misuse Node's async hooks, so without it such an
  add-on goes unreported.
- **Node: the binary.** Under a Node host, the target is the same `node`
  as the host (`process.execPath`). Under a Deno host it is `node` on
  `PATH`.
- **Node below 24: `--experimental-async-context-frame`.** With it
  `AsyncLocalStorage` says which cell a timer belongs to without turning
  async hooks on, so that an [interrupt](#interrupts) can stop a loop that
  waits on one. Node 24 and later do this without the flag, and refuse it.
  So the host adds it only when it launches its own `node` and that is
  below 24.

The child gets `FORCE_COLOR=1` (and no `NO_COLOR`), so `console.log` of an
object is colored as in a terminal; Jupyter renders ANSI colors.

The host then reads stderr until the `ws://` URL appears, connects, and
waits for `bootstrap.mjs` to run to its end by polling
`globalThis.__cdpk?.ready === true`, which its last statement sets. The
shim being there isn't enough: the inspector can run a call in the middle
of the module. It records the runtime and V8 versions (shown in
`kernel_info_reply`) and the names of the runtime's own globals, which the
debugger's variable view leaves out, and keeps `ganymede` as it is then, to
tell it from one a cell declares. If any of this takes over 60 seconds, the
host kills the child, closes its sockets, and reports the failure.

The inspector's own notices ("Debugger listening on ...", "Debugger
attached.") and Deno's `Download https://...` progress lines are filtered
out of stderr, so they don't show up in the notebook.

## Two sessions

The host opens two CDP sessions on the same WebSocket URL:

- **shell** carries everything ordinary: `Runtime.evaluate`,
  `Runtime.callFunctionOn`, `Runtime.getProperties`, and the `Debugger`
  domain while debugging. It enables the `Runtime` domain only long enough
  to learn the context id, so no events arrive on it while a cell runs
  (`Debugger.paused` aside, while debugging).
- **control** carries [interrupts](#interrupts). While a cell runs, the
  shell session is waiting on its `Runtime.evaluate`, so an interrupt
  needs a session that isn't. It also keeps the `Runtime` domain enabled,
  to see `Runtime.executionContextDestroyed` when the runtime exits.

Events stay off the shell session because the runtimes' inspector servers
leave Nagle's algorithm on their sockets. An event written just before an
evaluate's reply (a `Runtime.consoleAPICalled` for each `console.log`,
say) holds that reply until the host's TCP stack acknowledges the event,
about 40 ms on Linux
([#271](https://github.com/ganymede-notebook/cdp-kernel/issues/271)).

## Running a cell

The host transforms the cell with `transformCell` (esbuild strips types,
acorn rewrites `import`/`export`; see
[Cells and module loading](architecture.md#cells-and-module-loading)) and
adds two lines:

```js
'use strict'; __cdpk.startCell(7); await __cdpk.tick(); if (!__cdpk.begin(7)) await __cdpk.never();
// ...the cell...
;let __cdpk_settled = await __cdpk.tick();
```

`startCell(n)` gives the cell its own
[`ganymede.signal`](ganymede-api.md#stopping-on-interrupt-ganymede-signal),
and on Node below 24 keeps the cell's result promise under its number, as
below.
It then sends:

```json
{ "method": "Runtime.evaluate",
  "params": { "expression": "...", "contextId": 1, "replMode": true, "awaitPromise": true } }
```

`replMode` is the inspector feature Chrome's console and Deno's REPL use.
It allows top-level `await`, and lets `let`, `const` and `class`
declarations live on between evaluations and be declared again, as when
you re-run a cell. It is why Node and Deno need no hoisting tricks.

The two added lines solve problems with that call:

- **The leading tick** yields one macrotask, so the cell runs as an
  ordinary task rather than inside the inspector's dispatch of
  `Runtime.evaluate`. Inside that dispatch the inspector reads no other
  message, so an interrupt would wait until a busy loop ended.
  `begin(n)` then keeps a cell that was [interrupted](#interrupts) before
  its code began from running, and notes that what follows belongs to the
  cell. `n` numbers the cells and comm handlers.
- **The trailing tick** lets the script settle with nothing queued ahead
  of the inspector's own callback. The inspector holds the result promise
  only weakly until that callback runs; a garbage collection in between
  fails the call with "Promise was collected"
  ([#55](https://github.com/ganymede-notebook/cdp-kernel/issues/55)). A declaration has no
  completion value, so the cell's value is unchanged.

Neither tick helps a cell that waits on something that never comes, such as
`await new Promise(() => {})`. So on Node below 24, where the inspector holds
the result promise only weakly until it settles, the target also holds it,
until it settles or an interrupt stops the cell
([#670](https://github.com/ganymede-notebook/cdp-kernel/issues/670)).

The reply is a `RemoteObject` or `exceptionDetails`. The host then:

- On an exception, calls `__cdpk.describeError(e)` with
  `Runtime.callFunctionOn` to get the name, message and stack, and
  publishes an `error` message.
- Otherwise, unless the value is `undefined`, calls
  `__cdpk.broadcastResult(count, value)` the same way. This runs in the
  target, where `display.mjs` can call the value's display hooks, and
  sends `execute_result` as a message.
- Calls `flush()`: one `__cdpk.barrier()` evaluation, then waits until
  both pipes and every pending message have caught up to that barrier.
  Only then does it send `execute_reply`.

Calls that return a promise go through `__cdpk.hold()`, which keeps the
promise referenced until a macrotask after it settles, for the same
garbage-collection reason as the trailing tick. Calls that return a plain
value use plain `Runtime.evaluate` or `callFunctionOn` without
`awaitPromise`, for the same reason
([#50](https://github.com/ganymede-notebook/cdp-kernel/issues/50)).

## Messages back to the host

Messages travel on the target's stdout, as records: the message's JSON
between `ESC[cdpk:<` and `ESC]`. JSON never holds a raw ESC, so the first
`ESC]` ends the record. `bootstrap.mjs` writes them through
`globalThis.__cdpk_send`, once the host has called `__cdpk.attach()`, and
sends two kinds of message:

- `{ kind: "iopub", msg_type, content, metadata, buffers, barrier }`:
  `display_data`, `update_display_data`, `execute_result` and comm
  messages, published by the host on iopub as they are.
- `{ kind: "input_request", prompt, password, barrier }`: `prompt()`,
  `confirm()` and password input.

Every message carries a barrier number, and the target writes the matching
gated marker to stderr right after the record. A cell can call
`__cdpk_send` or print a record itself; the host drops anything that
isn't a well-formed message. The host's
`PipeDemux` uses the markers to keep pipe output and messages in order.
[Output ordering](integrations.md#output-ordering) shows how.

## Synchronous input

`prompt()` must return a string synchronously, as in a browser and in
Deno. The target sends an `input_request` record, then blocks
on a byte-at-a-time `readSync` of its own stdin until a newline arrives.
The host forwards the request to the frontend on the stdin socket and
writes the reply to the child's stdin as one JSON line,
`{"value":"..."}`, or `{"value":null}` if the frontend has no stdin or the
user cancelled. The host always answers exactly once, so the read
returns.

The round trip:

![prompt() sends an input_request record on stdout and blocks in readSync on the target's stdin. The host forwards input_request to the frontend on the stdin socket, gets an input_reply, and writes it to the target's stdin as one JSON line, so prompt() returns the value. With no stdin channel the host answers null at once; an interrupt makes prompt() throw.](images/integrations/prompt.svg)

## Completion and inspection

Neither completion nor Shift+Tab inspection should run user code: typing
`obj.` must not call a getter that changes state.

- **Properties** (`obj.<Tab>`): `Runtime.evaluate` of `(obj)` with
  `throwOnSideEffect: true`, so V8 refuses to run anything that writes,
  then `Runtime.getProperties` on the result.
- **Names** (`<Tab>` at the top level): `Runtime.globalLexicalScopeNames`
  for the cells' `let`, `const` and `class` names, plus the global object's
  properties.
- **Inspection**: the same side-effect-free evaluate finds the value, and
  `__cdpk.describeForInspect` formats it.

## Interrupts

`interrupt()` first has an enabled debugger skip every pause, and resumes a
paused target (a paused isolate runs nothing to terminate). It then stops
what is running
with `Runtime.terminateExecution` on the control session, and rejects the
pending `Runtime.evaluate` on the shell session. A terminated script never
settles the promise the inspector is waiting for, so the host abandons the
call and ignores any late reply. The session stays usable, and every
earlier cell's state survives, whether the cell was busy or waiting, apart
from the limits at the end of this section.

Terminated code runs no `finally`, the runtime's own included. Ended in the
middle of its timers or its streams, the runtime can exit or stop writing.
So the host first asks the target what is running, with
`__cdpk.interrupting()`. The inspector answers in the middle of whatever
JavaScript is running, so the stack shows what that is:

- **A cell's own code.** The target writes a marker on stderr and blocks
  for 25 ms. The host sends the termination when it reads the marker, so
  the termination is the next thing the runtime sees.
- **The runtime's code, or the kernel's.** The host asks again. After 1 s
  it terminates there, since a cell may do nothing but wait in blocking
  calls. Interrupting a cell that prints in a loop can therefore take up
  to about a second.
- **A message half sent**, between its record on stdout and its marker on
  stderr. The target sends the held marker once both are written. If the
  2 s limit cuts it there, the message is delivered at the next flush.
- **A finished cell's timer callback.** Terminating it would end its
  `setTimeout` chain or its interval for good, so one that has run for less
  than 1 s is left alone, and counts as "nothing runs", below, the first
  time it is found. Only timers set with the global `setTimeout`,
  `setInterval` and `setImmediate` are recognised
  ([#667](https://github.com/ganymede-notebook/cdp-kernel/issues/667)).
  After one, the runtime's own code between callbacks is left alone too:
  ended there, Deno exits. This needs to know whose code runs, which the
  target does on Deno, on Node 24 and later, and on an older Node launched
  with the flag [above](#launch).
- **Nothing.** There is nothing to terminate, and terminating would end
  whatever runs next. Between two `await`s there are no frames either, so
  the host asks until 20 answers in a row say that nothing runs, and the
  target says so only while the event loop keeps turning. A cell or comm
  handler that hasn't begun is told not to.
- **A library of the kernel's own, loading.** On first use,
  `ganymede.chart` loads linkedom or Vega, and `ganymede.sql` loads
  DuckDB. Later cells share them, and a module whose evaluation is
  terminated never finishes, so they load in a task of their own, apart
  from the cell that needs them first (`__cdpk.load`). While one loads,
  code with no frame of a cell's on the stack is taken to be the load,
  and isn't terminated, however many interrupts come. The host abandons
  the cell's call and the load goes on. A cell's own code is still
  terminated. Microtasks with no frames may be the load's as well. Deno
  and Node from 24 (or with `--experimental-async-context-frame`) say
  whether a microtask is the load's own, and those are left alone. Other
  microtasks, which is all of them where the runtime doesn't say, are
  terminated once 100 answers over at least 1 s have found them, with
  the event loop not turning; answers that find the load's own aren't
  counted. For 1 s after a load that ended during the interrupt, code
  with no frame of a cell's isn't terminated either, so that the time
  the load blocked the runtime isn't held against it.

The host stops asking after 2 s, or once the runtime answers again if it
was blocked then. Unless it has stopped before, after those 20 answers or
because all that was to be stopped has ended, it then terminates, unless
the last answer was that a library is loading, that its microtasks may be
running, that it has just ended, or that a finished cell's callback is
running (or nothing, after such an answer).

The cell that was waiting for a library isn't terminated. Its wait, for a
chart to render or for `ganymede.sql.connection()` or `close()`, never
ends once the cell is stopped, so the code after it doesn't run, and a
chart it was waiting for isn't rendered for it. As with its timers, a cell
that has read `ganymede.signal` goes on, and so does any cell on a target
that can't tell whose work is whose. A `ganymede.sql` query reads the
signal, so it fails with its reason. A chart that is a cell's last
expression is formatted by the host in a call of its own, whose wait an
interrupt ends the same way, so the chart doesn't appear.

A loop that yields, such as one that sleeps between steps, is mostly
between two of them when asked, with nothing to terminate. So an
interrupted cell's or comm handler's timers don't call back: those its
code set with the global `setTimeout`, `setInterval` and `setImmediate`
before the interrupt ended. Its loop then stays where it waits, and its
intervals stop. This needs to know whose a timer is, which the target does
on Deno, on Node 24 and later, and on an older Node launched with the flag
[above](#launch).

- A timer that a library or the kernel set still calls back, since later
  cells may share what waits on it. So does one set after the interrupt,
  say by a listener on a server the cell made. The function that
  `ganymede.controls.interact` reruns isn't counted as the cell's.
- Work that has read `ganymede.signal` by the time the interrupt ends keeps
  its timers, so that a `while (!signal.aborted)` loop reaches the code
  after it.
  `ganymede.sql`, `ganymede.sh`, shell cells and
  [`ganymede.host()`](ganymede-api.md#other-notebooks-ganymede-host) calls
  without a signal of their own read it too.
- A cell or handler that ends by itself during an interrupt isn't stopped:
  what it left running goes on, and a timeout of its that fired meanwhile
  calls back just after the interrupt ends, unless cleared by then.

Interrupts run one after another. While any is in flight or waiting its
turn, a new cell or comm handler waits to be sent, so that no termination
can land in it; they then go in the order they came. Another `interrupt()`
rejects the ones waiting with `Interrupted`, and they never run. If all
that an interrupt was called for ends by itself, the host stops asking,
and it leaves alone the kernel's calls that follow, such as formatting the
result. A cell that throws while it is interrupted is reported
`Interrupted`, whatever it threw; one that finishes keeps its result.

A cell can replace `Date.now`, `setImmediate` and the like. So the target
reads the functions an interrupt and its output need once, as it starts.

On Node, `process.stdout.write` and `process.stderr.write` write through
before they return, so that an ended write can't leave the stream queuing
every later one. On Deno, a cell's `setTimeout`, `setInterval` and
`setImmediate` run their callbacks in a microtask, since Deno exits when a
timer's callback is terminated. A terminated callback would leave its
`setInterval` armed, so the interval is cleared when it next fires. On Node
the same timers are wrapped, for the above, and run their callbacks as
usual.

Some limits remain:

- Only the callbacks of timers set with the global `setTimeout`,
  `setInterval` and `setImmediate` are left alone. A finished cell's other
  code, such as a promise loop, an event listener or a timer from
  `node:timers`, is terminated like the interrupted cell's. A `setTimeout`
  chain that the interrupted cell starts from a listener on an earlier
  cell's object counts as the earlier cell's.
- **Node with async hooks on** (`createHook`, or `AsyncLocalStorage` on a
  Node below 24 launched without the flag [above](#launch)) aborts when a
  terminated callback leaves its async context on Node's stack. On Node 22
  the target empties that stack just before the termination, with
  `process.binding("async_wrap")`. Node 24 removed that way in, so there an
  interrupt after `createHook` ends the runtime. The kernel says that the
  state is gone, and starts a new one on the next cell.
- An `abort` listener on `ganymede.signal` that never returns runs inside
  the inspector's own call, which no later interrupt reaches. Restart the
  kernel.
- A loop that waits on something the runtime settles itself, such as a
  file, `fetch` or `node:timers/promises` (which is also what
  `util.promisify(setTimeout)` calls), can be missed and run on. Nothing
  runs between two of its steps, and holding what resumes it would also end
  library work that later cells share. The cell is reported `Interrupted`
  all the same, and `ganymede.signal` aborts, as below, so a loop that
  checks it stops.
- So can a loop that sleeps through a module's function, such as
  `await delay(5)` with `delay` imported from your own `./util.ts` or from
  npm: the module set the timer, not the cell.
- An interrupt during a cell's own `import()` can end the module's
  top-level code where it stands. Every later import of that module then
  waits forever. Restart the kernel. The libraries the kernel loads itself
  aren't affected.
- A promise that waits on a timer of the interrupted cell never settles,
  nor does one that waits for its chart or its
  `ganymede.sql.connection()`. A later cell that shares it, say one that a
  function from an earlier cell or a module cached, waits too.
- Work that had read `ganymede.signal` when the interrupt ended runs on
  unless it heeds it.
- When an earlier cell left timers with many short callbacks, those can make
  up the 20 "nothing runs" answers. The interrupt then ends while a loop
  that has read `ganymede.signal`, and doesn't heed it, goes on. Another
  `interrupt()` can stop it, though it may take several. The kernel ignores
  an interrupt while no cell or comm handler runs, so in a notebook, run a
  cell that only waits, such as `await new Promise(() => {})`, and interrupt
  that, again if the loop still runs, or restart the kernel.
- A Node target below 24 launched without the flag, as under a Deno host,
  can't tell whose a timer is, so a loop that waits on one can run on. So
  can the code after a wait for a chart or for DuckDB to load.
- While `ganymede.chart` or `ganymede.sql` loads its library, no
  interrupt terminates code with no frame of a cell's on the stack. An
  endless loop there, in the library or in a module's callback, needs a
  restart of the kernel, and so does an endless loop of microtasks in
  the load itself. One outside the load that does nothing but await, as
  `for (;;) await null`, doesn't. On a Node target below 24 launched
  without the flag, a load that stays in microtasks for more than a
  second can be taken for a cell's and terminated; restart the kernel
  then too. Ending any other endless loop of microtasks that runs in the
  same batch as a step of the load, not only a cell's, can also end the
  load for good. So can ending code there that the cell is awaiting,
  such as a module's `async` function.
- Deno can still exit for a timer imported from `node:timers`, or an
  `AbortSignal.timeout` listener. The runtime calls these itself, so they
  don't run in a microtask as the global timers' callbacks do, and Deno
  exits when such a callback is terminated. The kernel then says that the
  state is gone, and starts a new runtime on the next cell.
- Interrupting a loop that waits on a file can also, now and then, end Deno
  itself. The kernel reports that in the same way.
- So can, rarely, an interrupt that lands in DuckDB's own JavaScript while
  a `ganymede.sql` query runs on Deno.
- Deno also exits when an interrupt ends a module's top-level code before
  its first `await`, as when a module you import loops there. The kernel
  reports that in the same way.

Then it calls `__cdpk.abortSignal()`, which aborts
[`ganymede.signal`](ganymede-api.md#stopping-on-interrupt-ganymede-signal), so
code waiting on a promise only it can settle can stop. If the termination
is still pending and ends that call, the host calls it once more. Each
cell's prelude calls `__cdpk.startCell(n)`, which gives it a new signal.

## Errors outside a cell

An exception thrown later by a timer or an unhandled promise rejection
would end a Node process. `bootstrap.mjs` registers `uncaughtException`
and `unhandledRejection` handlers (in Deno, `error` and
`unhandledrejection` listeners that call `preventDefault()`) and prints
the error to stderr, so it shows up in whichever cell is running, and the
kernel survives.

A `setInterval` keeps the event loop alive between cells. Another checks
every 2 seconds that the kernel is still there (the runtime's parent pid
hasn't changed and still exists) and exits if not, so a runtime doesn't
outlive a kernel that was killed with SIGKILL. A cell stuck in a busy loop
never lets that check run, so the kernel also starts a small helper
process (a `sh` script in its own session, `src/children.ts`) that knows
the pid of each runtime it starts. When the kernel dies, however it dies,
the helper's input pipe closes and it kills the runtimes still running.

## Node specifics

**Module resolution.** Code evaluated over the inspector has no module of
its own, so Node rejects a bare `import()` in it. The cell transform turns
every import into `__cdpk.import(...)`, which calls `import()` from
`bootstrap.mjs`. `runtime/node-hooks.mjs` then registers a synchronous
resolve hook (`module.registerHooks`) that:

- Re-parents imports made from the bootstrap module to the notebook's
  directory, so `./util.ts` and bare package names resolve from where the
  notebook is.
- Handles `npm:name@range` by installing the package on first use into
  `~/.cache/cdp-kernel/npm`, each request in its own directory under an alias
  so different ranges and peer dependencies of one package can coexist. A
  `cdp-kernel.lock.json` pins versions ([Writing notebooks](notebooks.md)).
- Maps `jsr:@scope/name` to JSR's npm registry as `@jsr/scope__name`.

Files a cell imports are loaded by Node itself, which strips TypeScript
types; the same hook compiles a file with `enum` or similar syntax with
esbuild ([Imported TypeScript files](architecture.md#imported-typescript-files)).

**The Deno namespace.** A kernel installed with `--deno-compat` sets
`CDPK_DENO_COMPAT=1`, and `bootstrap.mjs` installs a partial `Deno` global
from `runtime/deno-compat.mjs`, for notebooks written for `deno jupyter`.

## Deno specifics

**Projects.** If a `deno.json` or `deno.jsonc` is at or above the
notebook's directory, the host launches Deno with `--config <path>`
instead of `--node-modules-dir=none`, so the project's import map,
`nodeModulesDir` and other settings apply as in `deno jupyter`. Its
`compilerOptions` for JSX and decorators are passed to esbuild for the
cell transform (`src/deno-config.ts`). Standard decorators are always
lowered by esbuild, since neither acorn nor V8 parses them yet. A config
that can't be read is reported in the first cell, and the kernel runs
without it.

**Resolution.** Deno resolves `npm:`, `jsr:`, URLs and import maps itself.
`bootstrap.mjs` only resolves relative specifiers against the notebook's
directory first, since Deno would otherwise resolve them against
`bootstrap.mjs`. In a project, a bare name that Deno can't place is
retried from the project's `node_modules` (`runtime/node-modules-resolve.mjs`):
Deno resolves `package.json` dependencies relative to the importing
module, which here is outside the project.

**Copied runtime files.** Deno ignores a project's import map for modules
loaded from under a `node_modules` directory. When the host runs from one (an
npm install, unless `install` [copied the package](install.md) elsewhere),
the host copies its `runtime/` files out to `~/.cache/cdp-kernel/runtime/`
before launching a Deno target. A running kernel keeps using its copy when it
relaunches the target, unless the copy has been deleted. A kernel started after
a file changed, as after a rebuild at the same version and path, gets a new
copy.

**`Deno.jupyter`.** Outside `deno jupyter`, `Deno.jupyter` is a getter
that throws. `bootstrap.mjs` replaces the `Deno` global with an object
whose own `jupyter` is cdp-kernel's namespace and whose prototype is the
real `Deno`, so existing notebooks that use `Deno.jupyter.display` keep
working, and completion and Shift-Tab on `Deno.` find the real namespace's
members. `Object.keys(Deno)` and `console.log(Deno)` show only `jupyter`.

## The debugger

Because the host already holds a CDP session, JupyterLab's visual debugger
works on Node and Deno: `src/debugger.ts` translates the Jupyter debug
protocol to the V8 `Debugger` domain on the shell session. See
[Debugger](debugger.md).
