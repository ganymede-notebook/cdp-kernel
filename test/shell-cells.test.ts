// Shell cells and ganymede.sh (#645): %%bash cells on the Node, Deno and Bun
// targets, what a session keeps between them, interrupts and background
// processes, and what the kernel does with their text. Under bash 3.2, put
// it first on PATH.
import { suite, type TestContext, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { startBrowserKernel } from "../src/browser/mod.ts";
import { BunTarget } from "../src/bun-target.ts";
import { Debugger } from "../src/debugger.ts";
import { KernelCore } from "../src/kernel-core.ts";
import { LanguageService } from "../src/language-service.ts";
import type { OutgoingMessage } from "../src/message.ts";
import { languageCode, parseShellCell, type ShellCells, shellCellIsComplete } from "../src/magic-cell.ts";
import { Target } from "../src/target.ts";
import type { KernelTarget } from "../src/target-api.ts";
import { loadTypeStripper } from "../src/transform.ts";
import { createJupyter } from "../runtime/display.mjs";
import { createShell, REAPER_SCRIPT, stepProcesses } from "../runtime/shell.mjs";
import { hasBun } from "./bun.ts";
import { FakeChannels } from "./fake-channels.ts";

await loadTypeStripper("esbuild");

const hasDeno = spawnSync("deno", ["--version"]).status === 0;
type Runtime = "node" | "deno" | "bun";
const RUNTIMES: [Runtime, boolean][] = [["node", true], ["deno", hasDeno], ["bun", hasBun()]];

const UNAVAILABLE = "This kernel can't run shell commands: it can't start processes here. Use a kernel on a computer, such as a connected machine.";
const offMessage = (runtime: string) =>
  `Shell cells are off in this kernel. Turn them on with \`cdp-kernel install --runtime ${runtime} --shell-cells\`.`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: () => boolean, label: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!what()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
    await sleep(10);
  }
}

/** Running, and not a zombie waiting to be reaped. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return !spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim().startsWith("Z");
}

interface Ran {
  status: string;
  ename?: string;
  evalue?: string;
  traceback: string[];
  stdout: string;
  stderr: string;
  /** The execute_result's text/plain, if there was one. */
  result: string | null;
}

interface Options {
  shellCells?: ShellCells;
  /** Passed to the target; by default as shellCells says. */
  targetOn?: boolean;
  types?: LanguageService;
  debug?: boolean;
}

/** Runs a command in a process group of its own, as `timeout` does, which macOS lacks. */
const OWN_GROUP = process.platform === "darwin" ? "perl -e 'setpgrp(0, 0); exec @ARGV'" : "timeout 90";

function kernel(t: TestContext, runtime: Runtime, options: Options = {}) {
  const shellCells = options.shellCells ?? "on";
  const on = options.targetOn ?? shellCells === "on";
  // Real path, as `pwd` in the cells gives it.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cdpk-shell-")));
  const channels = new FakeChannels();
  let target: (KernelTarget & { kill(): void }) | undefined;
  let launches = 0;
  let launching: Promise<unknown> = Promise.resolve();
  const core = new KernelCore({
    runtime,
    version: "0",
    channels,
    shellCells,
    types: options.types,
    createDebugger: options.debug ? (publish, transform) => new Debugger(publish, transform) : undefined,
    launchTarget: (events) => {
      launches++;
      const launched = (runtime === "bun"
        ? BunTarget.launch(events, { cwd: dir, shellCells: on })
        : Target.launch(runtime, events, { cwd: dir, shellCells: on })).then((t) => (target = t));
      launching = launched;
      return launched;
    },
    log: () => {},
    exit: () => {},
  });
  core.run().catch(assert.ifError);
  t.after(async () => {
    core.stopping();
    // A test that ends before the eager launch has still to stop it.
    await launching.catch(() => {
      // A launch that failed left nothing to stop.
    });
    target?.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  const published = (id: string) => channels.published.filter((m) => m.parentHeader.msg_id === id);
  const text = (messages: OutgoingMessage[], name: string) =>
    messages.filter((m) => m.header.msg_type === "stream" && m.content.name === name).map((m) => m.content.text).join("");
  const send = (code: string) => channels.push("shell", "execute_request", { code });
  const wait = async (id: string): Promise<Ran> => {
    const reply = (await channels.replyOf("execute_reply", id)).content;
    const messages = published(id);
    const result = messages.find((m) => m.header.msg_type === "execute_result");
    return {
      status: String(reply.status),
      ename: reply.ename as string | undefined,
      evalue: reply.evalue as string | undefined,
      traceback: (reply.traceback ?? []) as string[],
      stdout: text(messages, "stdout"),
      stderr: text(messages, "stderr"),
      result: result ? String((result.content.data as Record<string, unknown>)["text/plain"]) : null,
    };
  };
  const run = (code: string) => wait(send(code));
  const ok = async (code: string): Promise<Ran> => {
    const ran = await run(code);
    assert.equal(ran.status, "ok", `${code}\n${ran.ename}: ${ran.evalue}\n${ran.stderr}`);
    return ran;
  };
  /** A request other than a cell, answered. */
  const ask = async (type: string, content: Record<string, unknown>, reply: string) =>
    (await channels.replyOf(reply, channels.push("shell", type, content))).content;
  const interrupt = async () => {
    await channels.replyOf("interrupt_reply", channels.push("control", "interrupt_request"));
  };
  return { dir, channels, send, wait, run, ok, ask, interrupt, text, published, launches: () => launches, target: () => target! };
}

type Kernel = ReturnType<typeof kernel>;

/** A sleep's duration no other process has, to find it by. */
let sleeps = 0;
const sleepTag = () => `60.${process.pid}${++sleeps}`;
/** Whether `sleep <tag>`, or a `timeout` over it, is running. */
const sleeping = (tag: string) => spawnSync("pgrep", ["-f", `sleep ${tag.replace(".", "\\.")}`]).status === 0;

async function targetPid(k: Kernel): Promise<number> {
  return Number(/\d+/.exec((await k.ok("process.pid")).result!.replace(/\x1b\[[\d;]*m/g, ""))![0]);
}

/** Ends the target one of the three ways it can end. */
async function endTarget(k: Kernel, how: "kill" | "SIGKILL" | "shutdown", pid: number): Promise<void> {
  if (how === "kill") k.target().kill();
  else if (how === "SIGKILL") process.kill(pid, "SIGKILL");
  // On the control channel: the shell one waits behind a running cell.
  else await k.channels.replyOf("shutdown_reply", k.channels.push("control", "shutdown_request", { restart: true }));
}

/** Whether the bash on PATH can see past a function's locals (4.2). */
const seesPastLocals = Number(
  spawnSync("bash", ["-c", 'echo "${BASH_VERSINFO[0]}${BASH_VERSINFO[1]}"'], { encoding: "utf8" }).stdout,
) >= 42;

/** Sends a cell and waits until it has printed `marker`, so it is under way. */
async function start(k: Kernel, code: string, marker: string): Promise<string> {
  const id = k.send(code);
  await until(() => k.text(k.published(id), "stdout").includes(marker), `${marker} from ${code}`);
  // The host can have the output before the target's write of it returns, and
  // an interrupt that stops Node inside a write to stdout can leave the
  // stream stuck (a TypeScript cell that prints does the same).
  await sleep(100);
  return id;
}

// --- what a cell says --------------------------------------------------------

test("parseShellCell reads the magic line and its options", () => {
  assert.equal(parseShellCell("const a = 1;"), null);
  assert.equal(parseShellCell("%%writefile a.txt\nx"), null);
  assert.equal(parseShellCell("%%bashful\nx"), null);
  assert.equal(parseShellCell("x\n%%bash\ny"), null);
  assert.deepEqual(parseShellCell("%%bash\necho 1\necho 2"), { body: "echo 1\necho 2", raise: true });
  assert.deepEqual(parseShellCell("\n\n%%sh\r\necho 1\r\necho 2\r\n"), { body: "echo 1\necho 2\n", raise: true });
  assert.deepEqual(parseShellCell("%%bash --out r --no-raise-error\nx"), { body: "x", raise: false, out: "r" });
  for (const [line, message] of [
    ["%%bash --bg", /^Unknown option --bg\. A %%bash cell takes --out NAME and --no-raise-error\.$/],
    ["%%bash --out", /--out needs a variable name/],
    ["%%bash --out 1x", /can't name a variable "1x"/],
    ["%%bash --out a.b", /can't name/],
    ["%%bash --out let", /can't name/],
    ["%%bash --out await", /can't name/],
    ["%%bash --out ganymede", /can't name/],
    ["%%bash --out jupyter", /can't name/],
    ["%%bash --out __cdpk", /can't name/],
  ] as const) {
    assert.match(parseShellCell(`${line}\nx`)!.error!, message, line);
  }
});

test("the language service gets only what --out declares", () => {
  assert.equal(languageCode("const a = 1;"), "const a = 1;");
  assert.equal(languageCode("%%writefile x\ny"), "%%writefile x\ny");
  assert.equal(languageCode("%%bash\necho hi"), "");
  assert.equal(languageCode("%%bash --out r\necho hi"), 'let r = await ganymede.sh("");');
  assert.equal(languageCode("%%bash --out r --bogus\necho hi"), "");
});

test("a shell cell is complete when it ends with a blank line", () => {
  assert.deepEqual(shellCellIsComplete("%%bash"), { status: "incomplete", indent: "" });
  assert.deepEqual(shellCellIsComplete("%%bash\nif true; then"), { status: "incomplete", indent: "" });
  assert.deepEqual(shellCellIsComplete("%%bash\necho 1\n"), { status: "complete" });
  assert.deepEqual(shellCellIsComplete("%%bash\r\necho 1\r\n  "), { status: "complete" });
});

test("ganymede.sh without a shell, as on the browser and workerd targets, rejects", async () => {
  const j = createJupyter({ inspect: String, base64: () => "", readFile: () => new Uint8Array(), send: () => {}, input: () => null });
  await assert.rejects(j.namespace.sh("echo"), { name: "ShellCellError", message: UNAVAILABLE });
});

test("a page's kernel fails a shell cell at once", async (t) => {
  let workers = 0;
  const k = startBrowserKernel({
    createWorker: () => {
      workers++;
      // Never answers: the cell must not wait for a target.
      return { addEventListener: () => {}, postMessage: () => {}, terminate: () => {} };
    },
    base: "https://app.test/",
  });
  t.after(() => k.send("control", { header: header("shutdown_request"), parent_header: {}, metadata: {}, content: { restart: false } }));
  const replies: Record<string, unknown>[] = [];
  k.onMessage((_channel, msg) => {
    if (msg.header.msg_type === "execute_reply") replies.push(msg.content);
  });
  k.send("shell", { header: header("execute_request"), parent_header: {}, metadata: {}, content: { code: "%%bash\nls" } });
  await until(() => replies.length === 1, "the reply");
  assert.equal(replies[0].ename, "ShellCellError");
  assert.equal(replies[0].evalue, UNAVAILABLE);
  assert.ok(workers <= 1);
});

function header(type: string) {
  return { msg_id: crypto.randomUUID(), session: "s", date: "", username: "u", msg_type: type, version: "5.5" };
}

// --- off and unavailable -------------------------------------------------------

test("off, unavailable and a bad option fail before anything runs or starts", async (t) => {
  for (const [shellCells, message] of [["off", offMessage("node")], ["unavailable", UNAVAILABLE]] as const) {
    const k = kernel(t, "node", { shellCells });
    // The kernel's eager start is the only launch.
    await until(() => k.launches() === 1, "the eager launch");
    const first = k.send("%%bash\ntouch ran");
    const queued = k.send("globalThis.after = 1");
    const ran = await k.wait(first);
    assert.deepEqual([ran.status, ran.ename, ran.evalue], ["error", "ShellCellError", message]);
    assert.deepEqual(ran.traceback, [`ShellCellError: ${message}`]);
    assert.equal((await k.wait(queued)).status, "aborted");
    assert.equal(existsSync(join(k.dir, "ran")), false);
  }
  const k = kernel(t, "node");
  const bad = await k.run("%%bash --bogus\ntouch ran");
  assert.equal(bad.ename, "ShellCellError");
  assert.match(bad.evalue!, /^Unknown option --bogus/);
  assert.equal(existsSync(join(k.dir, "ran")), false);
});

test("a variable inherited by the kernel doesn't turn shell cells on", async (t) => {
  process.env.CDPK_SHELL_CELLS = "1";
  t.after(() => delete process.env.CDPK_SHELL_CELLS);
  for (const [runtime, installed] of RUNTIMES) {
    if (!installed) continue;
    const k = kernel(t, runtime, { shellCells: "off" });
    const ran = await k.run('await ganymede.sh("echo")');
    assert.deepEqual([ran.ename, ran.evalue], ["ShellCellError", offMessage(runtime)], runtime);
  }
});

// --- on the targets --------------------------------------------------------------

// The runtimes side by side, each one's tests in turn.
suite("on the targets", { concurrency: true }, () => {
  for (const [runtime, installed] of RUNTIMES) suite(runtime, { concurrency: false }, () => onTarget(runtime, installed)).catch(assert.ifError);
}).catch(assert.ifError);

function onTarget(runtime: Runtime, installed: boolean) {
  const skip = !installed;
  const name = (what: string) => `${runtime}: ${what}`;

  test(name("output shows as it is printed, and TypeScript cells run as before"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    const id = await start(k, "%%bash\necho first\nwhile [ ! -e go ]; do sleep 0.05; done\necho last >&2", "first");
    assert.equal(k.channels.replies.some((m) => m.parentHeader.msg_id === id), false, "still running");
    writeFileSync(join(k.dir, "go"), "");
    const ran = await k.wait(id);
    assert.deepEqual([ran.status, ran.stdout, ran.stderr, ran.result], ["ok", "first\n", "last\n", null]);
    assert.equal((await k.ok("const n: number = 20; n + 1")).result?.includes("21"), true);
    assert.equal((await k.ok('{ "a": 1 }')).result?.includes("a"), true);
    assert.match((await k.ok("%%sh\necho via sh >/dev/stderr; echo tee | tee /dev/stderr")).stderr, /^via sh\ntee\n$/);
  });

  test(name("a nonzero exit fails the cell and aborts the queued ones, unless --no-raise-error"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    const first = k.send("%%bash\nexit 3");
    const queued = k.send("%%bash\ntouch ran");
    const ran = await k.wait(first);
    assert.deepEqual([ran.status, ran.ename, ran.evalue, ran.traceback], ["error", "ShellCellError", "exit code 3", ["ShellCellError: exit code 3"]]);
    assert.equal((await k.wait(queued)).status, "aborted");
    assert.equal(existsSync(join(k.dir, "ran")), false);
    const signalled = await k.run("%%bash\nkill -TERM $$");
    assert.deepEqual([signalled.ename, signalled.evalue], ["ShellCellError", "killed by SIGTERM"]);
    const kept = await k.ok("%%bash --no-raise-error\necho out\nexit 3");
    assert.deepEqual([kept.stdout, kept.result], ["out\n", null]);
    assert.equal((await k.ok("%%bash --no-raise-error --out r\nexit 4")).result, null);
    assert.match((await k.ok("r.code")).result!, /4/);
  });

  test(name("--out sets the variable, on success and failure, over any earlier one"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("const r = 'declared by TypeScript'; let other = 1");
    const ran = await k.ok(`%%bash --out r\necho '{"a": [1, 2]}'\necho shown >&2`);
    assert.deepEqual([ran.stdout, ran.stderr, ran.result], ["", "shown\n", null]);
    const read = await k.ok("console.log(JSON.stringify([r.json().a, r.code, r.signal, r.stderr, String(r).trim()]))");
    assert.equal(read.stdout, `[[1,2],0,null,"shown\\n","{\\"a\\": [1, 2]}"]\n`);
    const failed = await k.run("%%bash --out r\nprintf 'x\\ny\\n'\nexit 7");
    assert.deepEqual([failed.ename, failed.evalue, failed.stdout], ["ShellCellError", "exit code 7", ""]);
    assert.match((await k.ok("JSON.stringify([r.code, r.lines(), r.ms >= 0])")).result!, /\[7,\["x","y"\],true\]/);
    await k.ok("%%bash --out r\n:");
    assert.match((await k.ok("JSON.stringify([r.stdout, r.lines()])")).result!, /\["",\[\]\]/);
    await k.ok("const r = 5");
    await k.ok("%%bash --out other\necho now");
    assert.match((await k.ok("other.stdout")).result!, /now/);
  });

  test(name("the directory, variables, arrays and functions carry over"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok(
      "%%bash\n" +
        "mkdir 'sub dir' && cd 'sub dir'\n" +
        "plain=hello\n" +
        "export exported=world\n" +
        "list=(one 'two words' \"it's\")\n" +
        "multi=$'line1\\nline2'\n" +
        `quoted='a "b" \\$c \`d\` \\\\ '\\''e'\\'''\n` +
        "greet() {\n  echo \"hi $1\"\n}\n" +
        "shout() { echo loud; }; export -f shout",
    );
    const ran = await k.ok(
      "%%bash\n" +
        'echo "${PWD##*/}"; echo "$plain/$exported"; printenv exported; printenv plain || echo unexported\n' +
        'echo "${#list[@]}:${list[1]}:${list[2]}"; echo "$multi"; echo "$quoted"; greet you; bash -c shout',
    );
    assert.equal(ran.stdout, "sub dir\nhello/world\nworld\nunexported\n3:two words:it's\nline1\nline2\na \"b\" \\$c `d` \\\\ 'e'\nhi you\nloud\n");
    assert.equal(ran.stderr, "");
    // exit keeps what the script had set by then.
    assert.equal((await k.run("%%bash\nkept=1; cd ..; exit 3")).evalue, "exit code 3");
    assert.equal((await k.ok('%%bash\necho "$kept ${PWD##*/}"')).stdout, `1 ${k.dir.split("/").pop()}\n`);
    // An EXIT trap of the script's own, or exec, keeps the state from before.
    await k.ok("%%bash\nkept=2; trap 'echo bye' EXIT");
    await k.ok("%%bash\nkept=3; exec true");
    assert.equal((await k.ok('%%bash\necho "$kept"')).stdout, "1\n");
  });

  test(name("a big variable doesn't stop a later command"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("%%bash\nbig=$(head -c 300000 /dev/zero | tr '\\0' a)");
    const ran = await k.ok('%%bash\necho ${#big}; ls -d /');
    assert.equal(ran.stdout, "300000\n/\n");
  });

  test(name("what TypeScript sets on or deletes from process.env reaches the shell"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("process.env.CDPK_T_EARLY = 'no'; process.env.T_GONE = 'here'");
    await k.ok("%%bash\nT_MINE=shell; export T_SHARED=shell");
    await k.ok(`process.env.T_NEW = "it's \\"new\\" $HOME\\nline"; delete process.env.T_GONE; process.env["not-a.name"] = "x"`);
    const ran = await k.ok('%%bash\necho "$T_NEW"; echo "${T_GONE-unset} $T_MINE $T_SHARED ${CDPK_T_EARLY-unset} ${FORCE_COLOR-nocolor}"; printenv T_NEW >/dev/null && echo exported');
    assert.equal(ran.stdout, `it's "new" $HOME\nline\nunset shell shell unset nocolor\nexported\n`);
    assert.equal(ran.stderr, "");
    // A later change of the shell's own stands until TypeScript changes it again.
    await k.ok("%%bash\nexport T_NEW=again");
    assert.equal((await k.ok('%%bash\necho $T_NEW')).stdout, "again\n");
  });

  test(name("set -e, -u and -x, and a syntax error"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("%%bash\nbefore=1");
    const e = await k.run("%%bash\nset -e\nstep=e\nfalse\necho no");
    assert.deepEqual([e.evalue, e.stdout, e.stderr], ["exit code 1", "", ""]);
    const u = await k.run("%%bash\nset -u\nstep=u\necho $nothing\necho no");
    assert.deepEqual([u.ename, u.stdout], ["ShellCellError", ""]);
    assert.match(u.stderr, /nothing: unbound variable/);
    const x = await k.ok("%%bash\nset -x\nstep=x");
    assert.match(x.stderr, /^\++ step=x\n$/);
    // The options don't carry over.
    assert.equal((await k.ok('%%bash\necho "$step ${before}"; false; echo on${nothing}')).stdout, "x 1\non\n");
    const syntax = await k.run("%%bash\necho (");
    assert.equal(syntax.ename, "ShellCellError");
    assert.match(syntax.stderr, /syntax error near unexpected token/);
    assert.equal((await k.ok('%%bash\necho "$step"')).stdout, "x\n");
  });

  test(name("ganymede.sh: its result, options and errors, one at a time"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("%%bash\nshared=session");
    const ran = await k.ok(
      `const got = await ganymede.sh('echo "$shared $ONCE"; echo e >&2', { env: { ONCE: "1", shared: "call" } });\n` +
        "console.log(JSON.stringify([got.code, got.stdout, got.stderr]))",
    );
    // Nothing but what the cell itself prints.
    assert.deepEqual([ran.stdout, ran.stderr], [`[0,"call 1\\n","e\\n"]\n`, ""]);
    assert.equal((await k.ok('%%bash\necho "$shared ${ONCE-unset}"')).stdout, "session unset\n");
    assert.equal((await k.ok("void await ganymede.sh('echo seen', { show: true })")).stdout, "seen\n");
    assert.match((await k.ok("(await ganymede.sh('exit 2', { check: false })).code")).result!, /2/);
    const caught = await k.ok(
      "try { await ganymede.sh('echo why >&2; exit 2') } catch (err) { console.log(err.name, err.message, err.result.stderr.trim()) }",
    );
    assert.equal(caught.stdout, "ShellCellError exit code 2 why\n");
    await k.ok(
      "await Promise.all([ganymede.sh('sleep 0.3; echo 1 >> order; n=1'), ganymede.sh('echo 2 $n >> order')]); void 0",
    );
    assert.equal(readFileSync(join(k.dir, "order"), "utf8"), "1\n2 1\n");
  });

  test(name("a character split between two writes arrives whole"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    const ran = await k.ok("%%bash\nprintf 'a\\342\\202'; sleep 0.3; printf '\\254b\\n'; printf '\\303' >&2; sleep 0.3; printf '\\251' >&2");
    assert.deepEqual([ran.stdout, ran.stderr], ["a€b\n", "é"]);
  });

  test(name("a saved directory that is gone, and a PATH without bash"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("%%bash\nmkdir gone && cd gone && rmdir ../gone");
    const ran = await k.ok("%%bash\npwd");
    assert.equal(ran.stdout, `${k.dir}\n`);
    assert.match(ran.stderr, /working directory, .*gone, is gone; running in /);
    await k.ok("process.env.PATH = '/nonexistent'");
    const none = await k.run("%%bash\necho");
    assert.deepEqual([none.ename, none.evalue], ["ShellCellError", "bash isn't installed, or isn't on PATH"]);
  });

  test(name("an interrupt ends the command, and nothing after it runs"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("%%bash\nkept=1");
    for (const [what, command] of [
      ["a long sleep", "echo go; sleep 30"],
      ["a command that handles SIGINT and exits 0", "bash -c 'trap \"exit 0\" INT; echo go; sleep 30'"],
      ["a script that traps SIGTERM", "trap 'true' TERM; echo go; bash -c 'trap \"exit 0\" INT; sleep 30'"],
    ]) {
      const id = await start(k, `%%bash\necho $$ > pid; kept=lost; ${command}; touch marker`, "go");
      const pid = Number(readFileSync(join(k.dir, "pid"), "utf8"));
      const at = Date.now();
      await k.interrupt();
      const ran = await k.wait(id);
      assert.equal(ran.ename, "Interrupted", what);
      // The next step waits for the interrupted one to be gone.
      assert.equal((await k.ok('%%bash\necho "$kept"')).stdout, "1\n", what);
      assert.ok(Date.now() - at < 10_000, what);
      await until(() => spawnSync("pgrep", ["-g", String(pid)]).status !== 0, `${what}: its group to end`, 10_000);
      assert.equal(existsSync(join(k.dir, "marker")), false, what);
    }
  });

  test(name("a queued ganymede.sh doesn't run after an interrupt"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    const id = await start(
      k,
      "await Promise.all([ganymede.sh('echo go; sleep 30', { show: true }), ganymede.sh('touch second')])",
      "go",
    );
    await k.interrupt();
    assert.equal((await k.wait(id)).ename, "Interrupted");
    assert.equal((await k.ok("%%bash\necho next")).stdout, "next\n");
    assert.equal(existsSync(join(k.dir, "second")), false);
  });

  test(name("a background process doesn't keep the cell running, and ends with the target"), { skip }, async (t) => {
    for (const end of ["kill", "SIGKILL", "shutdown"] as const) {
      const k = kernel(t, runtime);
      const targetPid = Number(/\d+/.exec((await k.ok("process.pid")).result!.replace(/\x1b\[[\d;]*m/g, ""))![0]);
      const at = Date.now();
      const ran = await k.ok(
        "%%bash\n(while [ ! -e speak ]; do sleep 0.05; done; echo later; exec sleep 60) & echo $!",
      );
      assert.ok(Date.now() - at < 10_000);
      const pid = Number(ran.stdout);
      // A later interrupt leaves a finished step's process alone.
      const id = await start(k, "%%bash\necho go; sleep 30", "go");
      writeFileSync(join(k.dir, "speak"), "");
      await until(() => k.channels.published.some((m) => m.header.msg_type === "stream" && m.content.text === "later\n"), "its later output");
      await k.interrupt();
      await k.wait(id);
      await k.ok("%%bash\n:");
      assert.equal(alive(pid), true, end);
      if (end === "kill") k.target().kill();
      else if (end === "SIGKILL") process.kill(targetPid, "SIGKILL");
      else await k.ask("shutdown_request", { restart: true }, "shutdown_reply");
      await until(() => !alive(pid), `${end}: the background process to end`, 10_000);
    }
  });

  test(name("a shell cell runs with the debugger started"), { skip: skip || runtime === "bun" }, async (t) => {
    const k = kernel(t, runtime, { debug: true });
    let seq = 0;
    for (const command of ["initialize", "attach"]) {
      const id = k.channels.push("control", "debug_request", { type: "request", seq: ++seq, command, arguments: {} });
      assert.equal((await k.channels.replyOf("debug_reply", id)).content.success, true, command);
    }
    const ran = await k.ok("%%bash --out r\necho debugged");
    assert.equal(ran.result, null);
    assert.match((await k.ok("r.stdout")).result!, /debugged/);
    assert.equal((await k.run("%%bash\nexit 5")).evalue, "exit code 5");
  });

  test(name("an interrupt ends commands that took their own process group"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    for (const command of [`${OWN_GROUP} sleep $T`, "set -m; sleep $T & wait", `${OWN_GROUP} sleep $T & wait`, `(${OWN_GROUP} sleep $T; true)`]) {
      const tag = sleepTag();
      const id = await start(k, `%%bash\nT=${tag}; echo go; ${command}; touch marker`, "go");
      await until(() => sleeping(tag), `${command}: under way`);
      await k.interrupt();
      assert.equal((await k.wait(id)).ename, "Interrupted", command);
      if (command === `${OWN_GROUP} sleep $T & wait`) {
        // Bash has it ignore SIGINT. GNU timeout takes that back; uutils'
        // (Ubuntu 26.04) and perl don't: it is for the next cell's interrupt.
        await sleep(500);
        if (sleeping(tag)) {
          const next = k.send("%%bash\ntrue");
          await sleep(500);
          await k.interrupt();
          assert.equal((await k.wait(next)).ename, "Interrupted", command);
        }
      }
      await until(() => !sleeping(tag), `${command}: to end`, 10_000);
      assert.equal((await k.ok("%%bash\necho next")).stdout, "next\n");
      assert.equal(existsSync(join(k.dir, "marker")), false, command);
    }
  });

  test(name("the target ending ends commands that took their own process group"), { skip }, async (t) => {
    for (const end of ["kill", "SIGKILL", "shutdown"] as const) {
      const k = kernel(t, runtime);
      const pid = await targetPid(k);
      const tags = [sleepTag(), sleepTag(), sleepTag()];
      await k.ok(`%%bash\nset -m; sleep ${tags[0]} >/dev/null 2>&1 &`);
      await k.ok(`%%bash\n${OWN_GROUP} sleep ${tags[1]} >/dev/null 2>&1 &`);
      // While a step runs.
      await start(k, `%%bash\necho go; ${OWN_GROUP} sleep ${tags[2]}`, "go");
      await until(() => tags.every(sleeping), "all three");
      await endTarget(k, end, pid);
      await until(() => !tags.some(sleeping), `${end}: all three to end`, 10_000);
    }
  });

  // Linux still has them in bash's session; macOS gives no session.
  test(name("with no dump of the processes, Linux finds them by session"), { skip: skip || process.platform !== "linux" }, async (t) => {
    const k = kernel(t, runtime);
    const tag = sleepTag();
    await k.ok(`%%bash\ntrap true EXIT; ${OWN_GROUP} sleep ${tag} >/dev/null 2>&1 &`);
    await until(() => sleeping(tag), "it");
    k.target().kill();
    await until(() => !sleeping(tag), "it to end", 10_000);
  });

  test(name("an extglob function, or one that can't be read back, loses nothing else"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok(
      "%%bash\nshopt -s extglob\nisnum() { case $1 in +([0-9])) echo num ;; *) echo not ;; esac; }\n" +
        "function a=b { :; }\nfunction if { :; }\nzed() { echo zed; }\nkept=1; export exp=2",
    );
    await k.ok("process.env.T_CHANGED = 'ts'");
    const ran = await k.ok(
      "const r = await ganymede.sh('shopt -s extglob; isnum 12; zed; echo $kept $exp $T_CHANGED $ONCE', { env: { ONCE: 'call' } });\nconsole.log(r.stdout)",
    );
    assert.equal(ran.stdout, "num\nzed\n1 2 ts call\n\n");
    assert.equal((await k.ok("%%bash\nshopt -q extglob || echo off")).stdout, "off\n");
  });

  test(name("exit inside a function keeps the locals out and what they shadow in"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    const setup = "%%bash\na=outer; export e=exported; declare -i n=5; arr=(x y); novalue=seen; ro=before; IFS=,";
    const show = '%%bash\necho "$a $e $n ${arr[*]} $novalue $ro ${only-unset} ${deep-unset} [$IFS]"';
    const want = "outer exported 5 x,y seen before unset unset [,]\n";
    const body =
      "g() { local a=deeper n=7 deep=1; exit $1; }\n" +
      "f() { local a=inner e=local n=abc arr=1 only=1 IFS=:; local novalue; local -r ro=locked; fresh=made; g $1; }\n";
    for (const [how, run, status] of [
      ["exit", "f 0", "ok"],
      ["exit 3", "f 3", "error"],
      ["set -e", "set -e; h() { local a=h n=1; false; }; h", "error"],
    ]) {
      await k.ok(setup);
      assert.equal((await k.run(`%%bash\n${body}${run}`)).status, status, how);
      assert.equal((await k.ok(show)).stdout, want, how);
    }
    // What a function set on a global is kept, where bash can be asked for it.
    assert.equal((await k.ok('%%bash\necho "${fresh-unset}"')).stdout, seesPastLocals ? "made\n" : "unset\n");
  });

  test(name("names that only look like bash's own carry over, and IFS"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("%%bash\nEPOCHS=1 COMP_NAME=2 BASH_DIR=3 uid=4; export HOSTNAME=mine; shopt -s nocasematch; IFS=_a");
    const ran = await k.ok('%%bash\nlist=x_yaz; printf "%s." $list; echo "$EPOCHS$COMP_NAME$BASH_DIR$uid $HOSTNAME"');
    assert.equal(ran.stdout, "x.y.z.1234 mine\n");
    assert.equal(ran.stderr, "");
  });

  test(name("the directory stays as it was spelled, and cd - goes back"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("%%bash\nmkdir -p real/sub other && ln -s real link && cd other && cd ../link");
    assert.equal((await k.ok("%%bash\npwd; /bin/pwd -L")).stdout, `${k.dir}/link\n${k.dir}/link\n`);
    assert.equal((await k.ok("%%bash\ncd - >/dev/null; pwd")).stdout, `${k.dir}/other\n`);
    assert.equal((await k.ok("%%bash\ncd -")).stdout, `${k.dir}/link\n`);
    assert.equal((await k.ok("%%bash\ncd sub && cd .. && pwd")).stdout, `${k.dir}/link\n`);
  });

  test(name("an interrupt of a waiting run ends the unawaited step in its way"), { skip }, async (t) => {
    for (const waiting of ["%%bash\ntouch ran", "console.log('go'); await ganymede.sh('touch ran')"]) {
      const k = kernel(t, runtime);
      const tag = sleepTag();
      await k.ok(`ganymede.sh("sleep ${tag}").catch(() => {}); void 0`);
      await until(() => sleeping(tag), "the unawaited step");
      // A cell that isn't using the shell leaves it alone.
      const other = await start(k, "console.log('go'); await new Promise((r) => setTimeout(r, 60_000))", "go");
      await k.interrupt();
      assert.equal((await k.wait(other)).ename, "Interrupted");
      await k.ok("1");
      assert.equal(sleeping(tag), true);
      const id = k.send(waiting);
      // The TypeScript cell says when it is there; a shell cell can't, while it waits.
      if (waiting.startsWith("%%")) await sleep(500);
      else await until(() => k.text(k.published(id), "stdout").includes("go"), "the waiting cell");
      await k.interrupt();
      assert.equal((await k.wait(id)).ename, "Interrupted", waiting);
      await until(() => !sleeping(tag), "the step in the way to end", 10_000);
      assert.equal((await k.ok("%%bash\necho next")).stdout, "next\n");
      assert.equal(existsSync(join(k.dir, "ran")), false, waiting);
    }
  });

  test(name("a long script runs, and is in no argument list"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    const ran = await k.ok(`%%bash\n# ${"x".repeat(300_000)}\nps -o args= -p $$ | grep -c 'secret[-]in-script'; : secret-in-script`);
    assert.equal(ran.stdout, "0\n");
    for (const code of ['await ganymede.sh("echo \\0")', 'await ganymede.sh("echo", { env: { A: "\\0" } })']) {
      const nul = await k.run(code);
      assert.equal(nul.ename, "ShellCellError", code);
      assert.match(nul.evalue!, /NUL character/);
    }
  });

  test(name("env and process.env reach arrays and integers, and say when a name is readonly"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("process.env.arr = 'e'; process.env.num = '1'; process.env.ro = 'e'");
    await k.ok("%%bash\narr=(a b); declare -i num=1; readonly ro=fixed");
    const show = 'echo "${arr[*]} $num $ro"; printenv arr; printenv num; true';
    const once = await k.ok(`console.log((await ganymede.sh('${show}', { env: { arr: "z", num: "abc" } })).stdout)`);
    assert.equal(once.stdout, "z abc fixed\nz\nabc\n\n");
    // They stay exported, as process.env had them; an array can't be passed on.
    assert.equal((await k.ok(`%%bash\n${show}`)).stdout, "a b 1 fixed\n1\n");
    const refused = await k.run("await ganymede.sh('touch ran', { env: { ro: '2' } })");
    assert.match(refused.evalue!, /"ro" is readonly in this shell session/);
    assert.equal(existsSync(join(k.dir, "ran")), false);
    await k.ok("process.env.arr = 'y'; process.env.num = 'q'; process.env.ro = '2'");
    const changed = await k.ok(`%%bash\n${show}`);
    assert.equal(changed.stdout, "y q fixed\ny\nq\n");
    assert.match(changed.stderr, /^ro is readonly in this shell session, so it keeps its value\.\n$/);
    for (const code of ["ganymede.sh('', { env: { 'a-b': '1' } })", "ganymede.sh(5)", "ganymede.sh(['ls'])"]) {
      assert.equal((await k.run(`await ${code}`)).ename, "TypeError", code);
    }
  });

  test(name("a background process that keeps printing, and an unset inherited variable"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("process.env.T_INHERITED = 'here'");
    await k.ok("%%bash\nunset T_INHERITED");
    assert.equal((await k.ok('%%bash\necho "${T_INHERITED-unset}"')).stdout, "unset\n");
    const tag = sleepTag();
    const at = Date.now();
    await k.ok(`%%bash\n(while :; do echo tick; sleep 0.01; done; sleep ${tag}) &`);
    assert.ok(Date.now() - at < 10_000);
    const ticks = () => k.channels.published.filter((m) => m.header.msg_type === "stream" && String(m.content.text).includes("tick")).length;
    const seen = ticks();
    await until(() => ticks() > seen, "its later output");
    k.target().kill();
  });

  test(name("an interrupt leaves alone what a finished ganymede.sh of the same cell left running"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    const tag = sleepTag();
    const id = await start(
      k,
      `await ganymede.sh("sleep ${tag} >/dev/null 2>&1 &"); console.log('go'); await new Promise((r) => setTimeout(r, 60_000))`,
      "go",
    );
    await k.interrupt();
    assert.equal((await k.wait(id)).ename, "Interrupted");
    await k.ok("%%bash\n:");
    // Past when an interrupt's SIGTERM would have reached it.
    await sleep(1500);
    assert.equal(sleeping(tag), true);
    k.target().kill();
    await until(() => !sleeping(tag), "it to end with the target", 10_000);
  });

  test(name("the script's own DEBUG, ERR and RETURN traps don't show our code"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    for (const flags of ["", "set -ET; "]) {
      const ran = await k.ok(`%%bash\n${flags}trap 'echo "D:$BASH_COMMAND"' DEBUG; trap 'echo E' ERR; trap 'echo R' RETURN; true`);
      assert.doesNotMatch(ran.stdout + ran.stderr, /__cdpk|^E$|^R$/m, flags);
    }
  });

  test(name("a directory called bash on PATH is passed over, and json() says what isn't JSON"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("%%bash\nmkdir -p shadow/bash");
    await k.ok(`process.env.PATH = ${JSON.stringify(join(k.dir, "shadow"))} + ":" + process.env.PATH`);
    assert.equal((await k.ok("%%bash\necho found")).stdout, "found\n");
    const bad = await k.run("(await ganymede.sh('echo nope')).json()");
    assert.equal(bad.ename, "SyntaxError");
    assert.match(bad.evalue!, /^The output isn't JSON\. For plain text, use lines\(\) or stdout\. \([^]+\)$/);
  });

  test(name("a result a cell shows names json() and lines(), and one printed or inside a value doesn't"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("%%bash --out r\necho hi");
    const shown = stripVTControlCharacters((await k.ok("r")).result!);
    assert.match(shown, /^ShellResult \{[^]*stdout: ['"]hi\\n['"][^]*\}\n[^]*json\(\)[^]*lines\(\)/);
    assert.doesNotMatch((await k.ok("console.log(r)")).stdout, /json\(\)/);
    assert.doesNotMatch((await k.ok("[r]")).result!, /json\(\)/);
    await k.ok("ganymede.display(r)");
    const displayed = k.channels.published.filter((m) => m.header.msg_type === "display_data").map((m) => m.content.data as Record<string, unknown>);
    assert.match(String(displayed.at(-1)?.["text/plain"]), /json\(\)[^]*lines\(\)/);
  });

  test(name("a plain cell keeps none of its output"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    const ran = await k.ok("const got = await __cdpk.shellCell({ script: 'echo shown', out: false });\nconsole.log(JSON.stringify(got.stdout))");
    assert.equal(ran.stdout, 'shown\n""\n');
  });

  test(name("names declared without a value keep what was declared"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("%%bash\ndeclare -A m 2>/dev/null; declare -i n; export EX; true");
    const ran = await k.ok('%%bash\nn=1+1; EX=seen; echo "$n"; printenv EX');
    assert.equal(ran.stdout, "2\nseen\n");
    // Associative arrays are bash 4's.
    if (seesPastLocals) assert.match((await k.ok("%%bash\ndeclare -p m")).stdout, /^declare -A m/);
  });

  test(name("collected output is waited for to the end"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("%%bash --out r\necho a > >(sleep 1; cat)");
    assert.equal((await k.ok("console.log(JSON.stringify(r.stdout))")).stdout, '"a\\n"\n');
    const ran = await k.ok("console.log(JSON.stringify((await ganymede.sh('echo b > >(sleep 1; cat); echo c >&2 2> >(sleep 1; cat >&2)')).stdout))");
    assert.equal(ran.stdout, '"b\\n"\n');
    // A background process with its output elsewhere isn't waited for.
    const tag = sleepTag();
    await k.ok(`%%bash --out r\nsleep ${tag} >/dev/null 2>&1 &`);
    assert.equal(sleeping(tag), true);
  });

  test(name("a call waiting for a background process can be interrupted"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    const tag = sleepTag();
    const id = k.send(`await ganymede.sh("sleep ${tag} &")`);
    await until(() => sleeping(tag), "it");
    await sleep(500);
    assert.equal(k.channels.replies.some((m) => m.parentHeader.msg_id === id), false, "still waiting");
    await k.interrupt();
    assert.equal((await k.wait(id)).ename, "Interrupted");
    // It ignores SIGINT, as background jobs do, so the next cell waits for it.
    const next = k.send("%%bash\necho next");
    await sleep(1000);
    assert.equal(k.channels.replies.some((m) => m.parentHeader.msg_id === next), false, "waiting for it");
    await k.interrupt();
    await k.wait(next);
    await until(() => !sleeping(tag), "it to end", 10_000);
    assert.equal((await k.ok("%%bash\necho after")).stdout, "after\n");
  });

  const STILL = "The interrupted command is still running. Another shell cell will wait for it; interrupt that cell to end it.\n";
  const stderr = (k: Kernel) => k.channels.published.filter((m) => m.header.msg_type === "stream" && m.content.name === "stderr").map((m) => m.content.text).join("");

  test(name("an interrupted command may clean up, and the next cell waits for it"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    const id = await start(k, "%%bash\nbash -c 'trap \"sleep 2; echo cleaned; echo cleaned > done; exit\" INT; echo go; sleep 30'; touch marker", "go");
    await k.interrupt();
    assert.equal((await k.wait(id)).ename, "Interrupted");
    // The next cell may show what the interrupted one printed late.
    assert.match((await k.ok("%%bash\ncat done")).stdout, /^(cleaned\n){1,2}$/);
    // Its own line too, after `go`: the two can come in one message (#652).
    const said = () => k.text(k.channels.published, "stdout");
    await until(() => said().endsWith("cleaned\ncleaned\n"), "its output");
    assert.equal(said(), "go\ncleaned\ncleaned\n");
    assert.equal(stderr(k), STILL);
    assert.equal(existsSync(join(k.dir, "marker")), false);
  });

  test(name("interrupting a cell that waits ends a command that ignores SIGINT and SIGTERM"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    const tag = sleepTag();
    const id = await start(k, `%%bash\nbash -c 'trap "" INT TERM; echo go; sleep ${tag}'; touch marker`, "go");
    await k.interrupt();
    assert.equal((await k.wait(id)).ename, "Interrupted");
    const next = k.send("%%bash\ntouch ran");
    await sleep(3500);
    assert.equal(sleeping(tag), true, "nothing is escalated by itself");
    assert.equal(existsSync(join(k.dir, "ran")), false, "waiting");
    assert.equal(stderr(k), STILL);
    await k.interrupt();
    assert.equal((await k.wait(next)).ename, "Interrupted");
    await until(() => !sleeping(tag), "SIGKILL", 10_000);
    assert.equal((await k.ok("%%bash\necho after")).stdout, "after\n");
    assert.equal(existsSync(join(k.dir, "ran")), false);
    assert.equal(existsSync(join(k.dir, "marker")), false);
  });

  // Node and Deno stop our JavaScript anywhere on interrupt, without `finally`.
  test(name("an interrupt at any moment of starting leaves no script running and no cell stuck"), { skip: skip || runtime === "bun" }, async (t) => {
    const markers: string[] = [];
    // Now and then the interrupt ends the runtime itself, stopped inside its
    // own code (a TypeScript cell that spawns does the same). It restarts.
    let died = 0;
    const sweep = async (k: Kernel, delay: number, label: string) => {
      const marker = join(k.dir, `marker-${label}`);
      // Interrupted only once the cell is running in the target, which a
      // file says: an interrupt before that can miss any cell, TypeScript's
      // too, and one during a write to stdout can leave the stream stuck.
      const here = join(k.dir, `here-${label}`);
      const id = k.send(
        `(await import("node:fs")).writeFileSync(${JSON.stringify(here)}, "");\n` +
          `await ganymede.sh(${JSON.stringify(`sleep 2; touch '${marker}'`)})`,
      );
      const deadline = Date.now() + 10_000;
      while (!existsSync(here) && Date.now() < deadline) await sleep(1);
      await sleep(delay);
      await k.interrupt();
      const ran = await k.wait(id);
      if (ran.status === "error") {
        assert.ok(ran.ename === "Interrupted" || ran.ename === "KernelError", `${label}: ${ran.ename}`);
        markers.push(marker);
      }
      for (let attempt = 0;; attempt++) {
        const next = k.send("%%bash\necho next");
        await until(() => k.channels.replies.some((m) => m.parentHeader.msg_id === next), `${label}: the next shell cell`, 10_000);
        const after = await k.wait(next);
        if (after.ename === "KernelError" && attempt === 0) continue;
        if (ran.ename === "KernelError" || attempt > 0) died++;
        assert.equal(after.stdout, "next\n", `${label}: ${after.ename} ${after.evalue}`);
        break;
      }
    };
    for (let delay = 0; delay <= 25; delay += 5) {
      const k = kernel(t, runtime);
      await k.ok("1");
      await sweep(k, delay, `first-${delay}`);
    }
    const k = kernel(t, runtime);
    await k.ok("%%bash\n:");
    for (let delay = 0; delay <= 25; delay++) await sweep(k, delay, `later-${delay}`);
    // Past when a script left running would have got there.
    await sleep(2500);
    assert.deepEqual(markers.filter((m) => existsSync(m)), []);
    assert.ok(died <= 4, `the runtime died ${died} times`);
  });

  test(name("a process.env change outlives an exit among a readonly local of its name, or in any function"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    // The first step: there is no earlier process.env to have been made with.
    await k.ok("%%bash\nf() { exit 0; }; f");
    await k.ok("process.env.T_V = 'a'; process.env.T_W = 'a'");
    await k.ok("%%bash\n:");
    await k.ok("process.env.T_V = 'b'");
    await k.ok("%%bash\nf() { local -r T_V=local; exit 0; }; f");
    assert.equal((await k.ok('%%bash\necho "$T_V"')).stdout, "b\n");
    await k.ok("process.env.T_W = 'b'");
    await k.ok("%%bash\nf() { local x=1; exit 0; }; f");
    assert.equal((await k.ok('%%bash\necho "$T_W"')).stdout, "b\n");
    // A call's env over a name process.env changed: the change stays.
    await k.ok("process.env.T_W = 'c'");
    await k.ok("void await ganymede.sh(':', { env: { T_W: 'call' } })");
    assert.equal((await k.ok('%%bash\necho "$T_W"')).stdout, "c\n");
  });

  test(name("env undefined unsets for the call, and odd names and bytes get through"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("process.env.T_U = 'here'; process.env['T-ODD'] = 'odd'");
    const ran = await k.ok("console.log((await ganymede.sh('echo ${T_U-unset}', { env: { T_U: undefined, T_NEVER: undefined } })).stdout)");
    assert.equal(ran.stdout, "unset\n\n");
    await k.ok("%%bash\nv=$'\\377'; export w=$'a\\376'");
    const after = await k.ok('%%bash\necho "$T_U"; printenv T-ODD; printf %s "$v$w" | od -An -tx1');
    // Bash 3.2 lists an inherited T-ODD, but can't declare it.
    assert.equal(after.stderr, "");
    // macOS's od pads.
    assert.equal(after.stdout.replace(/\s+/g, " "), "here odd ff 61 fe ");
    const spread = await k.ok("console.log((await ganymede.sh('printenv T-ODD', { env: { ...process.env } })).stdout)");
    assert.equal(spread.stdout, "odd\n\n");
  });

  test(name("BASH_ENV is read once a step, and a FORCE_COLOR a cell sets arrives"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    writeFileSync(join(k.dir, "env.sh"), "echo sourced\n");
    assert.equal((await k.ok('%%bash\necho "[$FORCE_COLOR]"')).stdout, "[]\n");
    await k.ok(`process.env.BASH_ENV = ${JSON.stringify(join(k.dir, "env.sh"))}; process.env.FORCE_COLOR = "3"`);
    const first = kernel(t, runtime);
    await first.ok(`process.env.BASH_ENV = ${JSON.stringify(join(k.dir, "env.sh"))}`);
    assert.equal((await first.ok("%%bash\necho one")).stdout, "sourced\none\n");
    assert.equal((await k.ok('%%bash\necho "[$FORCE_COLOR]"')).stdout, "[3]\n");
  });

  test(name("exported SHELLOPTS don't reach a step"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    writeFileSync(join(k.dir, "env.sh"), "echo sourced\n");
    await k.ok(
      `process.env.SHELLOPTS = "braceexpand:hashall:interactive-comments:pipefail"; process.env.BASH_ENV = ${JSON.stringify(join(k.dir, "env.sh"))}`,
    );
    for (let step = 0; step < 2; step++) {
      const ran = await k.ok("%%bash\nshopt -o privileged pipefail; true");
      assert.match(ran.stdout, step === 0 ? /^sourced\nprivileged\s+off\npipefail\s+off\n$/ : /privileged\s+off\npipefail\s+off\n$/);
    }
  });

  // Bun is interrupted in another way.
  test(name("an interrupt ends a shell cell while other code holds the thread"), { skip: skip || runtime === "bun" }, async (t) => {
    const k = kernel(t, runtime);
    // For a moment: that code runs on, and the cell stops after it.
    await k.ok("setTimeout(() => { const t = Date.now(); while (Date.now() - t < 500); globalThis.finished = true; }, 700); void 0");
    let id = await start(k, "%%bash\necho go; sleep 30", "go");
    await sleep(850);
    await k.interrupt();
    assert.equal((await k.wait(id)).ename, "Interrupted");
    await sleep(600);
    assert.match((await k.ok("console.log(globalThis.finished)")).stdout, /true/);
    // For good: it is terminated.
    await k.ok("setTimeout(() => { for (;;); }, 700); void 0");
    id = await start(k, "%%bash\necho go; sleep 30", "go");
    await sleep(1200);
    await k.interrupt();
    assert.equal((await k.wait(id)).ename, "Interrupted");
  });

  test(name("interrupting a waiting cell keeps the runtime"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    const pid = await targetPid(k);
    await k.ok(`globalThis.p = ganymede.sh(\`bash -c 'trap "" INT TERM; touch up; sleep 3'\`); p.catch(() => {}); void 0`);
    await until(() => existsSync(join(k.dir, "up")), "the step");
    for (let i = 0; i < 25; i++) {
      const id = k.send("%%bash\ntrue");
      await sleep(20 + 3 * i);
      await k.interrupt();
      assert.notEqual((await k.wait(id)).status, undefined);
    }
    assert.equal(await targetPid(k), pid);
  });

  test(name("cat is found on PATH, for later steps too"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok(`%%bash\nmkdir bin && printf '#!/bin/sh\\necho used >>${k.dir}/used\\nexec /bin/cat\\n' >bin/cat && chmod +x bin/cat`);
    await k.ok(`process.env.PATH = ${JSON.stringify(join(k.dir, "bin"))} + ":" + process.env.PATH`);
    assert.equal((await k.ok("%%bash\necho one")).stdout, "one\n");
    assert.equal((await k.ok("%%bash\necho two")).stdout, "two\n");
    // Two in each step.
    assert.equal(readFileSync(join(k.dir, "used"), "utf8"), "used\n".repeat(4));
  });

  test(name("env replaces a nameref, and localvar_unset doesn't keep a local"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    if (seesPastLocals) {
      await k.ok("%%bash\ntarget=kept; declare -n ref=target 2>/dev/null || ref=plain");
      const ran = await k.ok("console.log((await ganymede.sh('echo $ref $target', { env: { ref: 'x' } })).stdout)");
      assert.equal(ran.stdout, "x kept\n\n");
    }
    await k.ok("%%bash\na=outer");
    await k.ok("%%bash\nshopt -s localvar_unset 2>/dev/null; f() { local a=inner; exit 0; }; a=changed; f");
    // On 3.2, which can't see past the local, it stays as it was.
    assert.equal((await k.ok('%%bash\necho "$a"')).stdout, seesPastLocals ? "changed\n" : "outer\n");
  });

  test(name("a plain cell ends soon after its output is quiet"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("%%bash\n:");
    const tag = sleepTag();
    const times: number[] = [];
    for (let i = 0; i < 3; i++) {
      const ran = await k.ok(`process.stdout.write(String((await __cdpk.shellCell({ script: 'sleep ${tag} &', out: false })).ms))`);
      times.push(Number(ran.stdout.trim()));
    }
    // Well before the second a background process that prints is given.
    assert.ok(Math.min(...times) < 900, String(times));
  });

  test(name("env and process.env leave the shell its own PWD, OLDPWD and bash's variables"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    await k.ok("%%bash\nmkdir sub && cd sub");
    const show = 'echo "$PWD $OLDPWD $UID ${FOO-unset}"';
    const uid = (await k.ok('%%bash\necho "$UID"')).stdout.trim();
    const want = (foo: string) => `${k.dir}/sub ${k.dir} ${uid} ${foo}\n`;
    const call = await k.ok(
      `process.stdout.write((await ganymede.sh('${show}', { env: { ...process.env, FOO: "1", PWD: "/", OLDPWD: "/", UID: "1", __cdpk_s: "x" } })).stdout)`,
    );
    assert.deepEqual([call.stdout, call.stderr], [want("1"), ""]);
    assert.equal((await k.ok(`%%bash\n${show}`)).stdout, want("unset"));
    await k.ok("process.env.PWD = '/'; process.env.OLDPWD = '/'; process.env.UID = '1'");
    const changed = await k.ok(`%%bash\n${show}`);
    assert.deepEqual([changed.stdout, changed.stderr], [want("unset"), ""]);
    assert.equal((await k.ok("%%bash\npwd")).stdout, `${k.dir}/sub\n`);
  });

  test(name("a process.env name bash can't take doesn't keep the script from running"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    // U+0100: its low byte, taken alone, is the NUL that ends a field.
    await k.ok("process.env['\u0100'] = 'x'");
    assert.equal((await k.ok("%%bash\necho ran")).stdout, "ran\n");
    assert.equal((await k.ok("%%bash\necho again")).stdout, "again\n");
  });

  test(name("an unawaited step ended by a waiting cell is waited for, quietly"), { skip }, async (t) => {
    const k = kernel(t, runtime);
    const pid = await targetPid(k);
    const interruptWaiting = async () => {
      const id = k.send("%%bash\ntouch ran");
      await sleep(500);
      await k.interrupt();
      assert.equal((await k.wait(id)).ename, "Interrupted");
    };
    await k.ok(`ganymede.sh(\`bash -c 'trap "sleep 2; echo cleaned >cleaned; exit" INT; touch up; sleep 30'\`); void 0`);
    await until(() => existsSync(join(k.dir, "up")), "the unawaited step");
    await interruptWaiting();
    assert.equal((await k.ok("%%bash\ncat cleaned")).stdout, "cleaned\n");

    const tag = sleepTag();
    await k.ok(`ganymede.sh(\`bash -c 'trap "" INT TERM; sleep ${tag}'\`); void 0`);
    await until(() => sleeping(tag), "the stubborn one");
    await interruptWaiting();
    assert.equal(sleeping(tag), true, "only SIGINT so far");
    await interruptWaiting();
    await until(() => !sleeping(tag), "SIGKILL", 10_000);
    assert.equal((await k.ok("%%bash\necho after")).stdout, "after\n");
    assert.equal(existsSync(join(k.dir, "ran")), false);
    assert.equal(await targetPid(k), pid);
    assert.doesNotMatch(stderr(k), /Uncaught|Interrupted/);
  });
}

// --- the session on its own ----------------------------------------------------

test("output past the cap fails the call, after the script has run", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cdpk-shell-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const never = new AbortController().signal;
  const shell = createShell({ signal: () => never, maxOutput: 1000, reaper: () => {} });
  const big = "head -c 100000 /dev/zero | tr '\\0' a";
  for (const script of [`${big}; cd ${dir}; touch ran`, `${big} >&2`]) {
    await assert.rejects(shell.run(script), { name: "ShellCellError", message: "The output is over 256 MB. Send it to a file instead." });
  }
  assert.equal(existsSync(join(dir, "ran")), true);
  // The state is kept, and output nothing reads isn't counted.
  assert.equal((await shell.run("pwd")).stdout, `${dir}\n`);
  const uncollected = await shell.run(big, { collect: false });
  assert.deepEqual([uncollected.code, uncollected.stdout], [0, ""]);
  assert.equal((await shell.run("printf %1000s x")).stdout.length, 1000);
});

test("the reaper is told of each group, and to forget it once empty", async (t) => {
  const told: string[] = [];
  const never = new AbortController().signal;
  const shell = createShell({ signal: () => never, reaper: (line) => told.push(line) });
  await shell.run("sleep 1.5 >/dev/null 2>&1 &");
  const [added, root] = told;
  const pid = added.slice(1);
  assert.deepEqual([added, root], [`+${pid}`, `r${pid}`]);
  assert.ok(told.includes(`x${pid}`));
  assert.equal(told.includes(`-${pid}`), false);
  await until(() => told.includes(`-${pid}`), "the empty group to be forgotten");
  t.diagnostic(told.join(" "));
});

/** A session in this process, in a directory of its own. */
function session(t: TestContext, signal: () => AbortSignal = () => new AbortController().signal) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cdpk-shell-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, shell: createShell({ signal, reaper: () => {} }) };
}

test("input that is cut short or malformed is an error, not a success", async (t) => {
  const { dir, shell } = session(t);
  const from = Buffer.from.bind(Buffer) as (data: unknown, encoding?: unknown) => Buffer;
  for (const [what, spoil] of [
    ["cut short", (input: string) => input.slice(0, -"ok\0".length)],
    ["a field too many", (input: string) => input.replace("\0touch ", "\0\0touch ")],
  ] as const) {
    for (const collect of [true, false]) {
      t.mock.method(Buffer, "from", ((data: unknown, encoding: unknown) =>
        from(typeof data === "string" && data.endsWith("\0ok\0") ? spoil(data) : data, encoding)) as typeof Buffer.from);
      await assert.rejects(
        shell.run(`touch ${dir}/ran`, { collect }),
        { name: "ShellCellError", message: "The shell didn't get the whole script, so it didn't run." },
        what,
      );
      t.mock.restoreAll();
      assert.equal(existsSync(join(dir, "ran")), false, what);
    }
  }
});

test("a missing cat is said", async (t) => {
  const { shell } = session(t);
  const access = fs.accessSync;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(fs, "accessSync", (path: string, mode?: number) => {
    if (path.endsWith("/cat")) throw new Error("not here");
    access(path, mode);
  });
  syncBuiltinESMExports();
  await assert.rejects(shell.run("echo"), { name: "ShellCellError", message: "cat isn't installed, or isn't on PATH, in /bin or in /usr/bin" });
});

test("a call interrupted while it waits its turn rejects at once", async (t) => {
  let current = new AbortController();
  const { shell } = session(t, () => current.signal);
  let firstDone = false;
  const first = shell.run("sleep 2").then(() => (firstDone = true));
  current = new AbortController();
  const second = shell.run(":");
  current.abort(new Error("stop"));
  await assert.rejects(second, /stop/);
  assert.equal(firstDone, false);
  await first;
});

test("an interrupt while a step is starting ends bash, and the script doesn't run", { timeout: 20_000 }, async (t) => {
  const interrupt = new AbortController();
  const { dir, shell } = session(t, () => interrupt.signal);
  // Read once to check it, and again just before bash is spawned.
  let reads = 0;
  const value = {
    toString() {
      if (++reads === 2) interrupt.abort(new Error("stop"));
      return "x";
    },
  };
  await assert.rejects(shell.run(`touch ${dir}/ran`, { env: { T: value as unknown as string } }), /stop/);
  await sleep(300);
  assert.equal(existsSync(join(dir, "ran")), false);
});

test("two calls of one cell: an interrupt leaves the first its time to clean up", async (t) => {
  const interrupt = new AbortController();
  const { dir, shell } = session(t, () => interrupt.signal);
  const first = shell.run(`bash -c 'trap "sleep 1; echo cleaned >${dir}/cleaned; exit" INT; touch ${dir}/up; sleep 30'`);
  const second = shell.run(`touch ${dir}/ran`);
  await until(() => existsSync(join(dir, "up")), "the first");
  interrupt.abort(new Error("stop"));
  await Promise.all([assert.rejects(first, /stop/), assert.rejects(second, /stop/)]);
  await until(() => existsSync(join(dir, "cleaned")), "it to clean up", 5_000);
  assert.equal(existsSync(join(dir, "ran")), false);
});

test("a finished step's state pipe is closed, though a background process holds it", async (t) => {
  const { dir, shell } = session(t);
  await shell.run(
    `cd ${dir}; (trap '' PIPE; while [ ! -e go ]; do sleep 0.05; done; if echo x >&17; then echo open; else echo closed; fi >said) >/dev/null 2>&1 &`,
  );
  writeFileSync(join(dir, "go"), "");
  const said = () => (existsSync(join(dir, "said")) ? readFileSync(join(dir, "said"), "utf8") : "");
  await until(() => said().endsWith("\n"), "it to write");
  // Bash 3.2 also writes the failed echo's x, with the next one.
  assert.match(said(), /closed\n$/);
});

test("a step's processes: those of its groups, and no number that has ended", () => {
  const row = (pid: number, ppid: number, pgid: number, zombie = false) => ({ pid, ppid, pgid, sess: 0, zombie });
  let rows: ReturnType<typeof row>[] = [];
  const signalled: number[] = [];
  const processes = stepProcesses(100, () => rows, (pgid: number, name: string | number) => {
    if (name !== 0) signalled.push(pgid);
    return rows.some((r) => r.pgid === pgid);
  });
  const signal = (table: typeof rows) => {
    rows = table;
    signalled.length = 0;
    processes.signal("SIGINT");
    return signalled.toSorted((a, b) => a - b);
  };
  processes.add([row(100, 1, 100), row(101, 100, 100), row(102, 101, 102)]);
  // 103 is no descendant: it is in a group of the step's.
  assert.deepEqual(signal([row(100, 1, 100), row(101, 100, 100), row(102, 101, 102), row(103, 1, 102), row(104, 103, 104)]), [100, 102, 104]);
  // Zombies aren't running.
  rows = [row(101, 1, 100, true)];
  assert.equal(processes.alive(), false);
  // Bash has ended; its group has a member, so the number is still its own.
  assert.deepEqual(signal([row(101, 1, 100)]), [100]);
  // 102 to 104 have ended, and their numbers are others' now.
  assert.deepEqual(signal([row(101, 1, 100), row(102, 1, 500), row(200, 102, 200), row(300, 1, 102), row(104, 1, 104)]), [100]);
  // Then the group empties, and bash's number too may be another's.
  assert.deepEqual(signal([row(400, 1, 400)]), []);
  assert.deepEqual(signal([row(100, 1, 100), row(105, 100, 100)]), []);
});

/** REAPER_SCRIPT over a file of `lines`, told at once that its parent is gone. */
function startReaper(lines: string) {
  const file = join(mkdtempSync(join(tmpdir(), "cdpk-reaper-test-")), "groups");
  writeFileSync(file, lines);
  const reaper = spawn("/bin/sh", ["-c", REAPER_SCRIPT, "sh", file], { detached: true, stdio: ["pipe", "ignore", "inherit"] });
  reaper.stdin.end();
  reaper.once("exit", () => assert.equal(existsSync(file), false, "removes the file"));
  return reaper;
}

test("the reaper kills what is still registered, and nothing it was told to forget", async () => {
  for (const [lines, survives] of [["+G\n", false], ["+G\n-G\n", true], ["rG\n", false], ["rG\nxG\n", true]] as const) {
    const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const reaper = startReaper(lines.replaceAll("G", String(child.pid)));
    const exit = new Promise((resolve) => reaper.once("exit", resolve));
    await exit;
    await sleep(100);
    assert.equal(child.exitCode === null && child.signalCode === null, survives, JSON.stringify(lines));
    child.kill("SIGKILL");
  }
});

test("the reaper never signals the group of the process that started it", async () => {
  // A process that leads a group, registers it, and ends the helper's input.
  const file = join(mkdtempSync(join(tmpdir(), "cdpk-reaper-test-")), "groups");
  const parent = `
    const { spawn } = require("node:child_process");
    require("node:fs").writeFileSync(process.env.FILE, "+" + process.pid + "\\n");
    const reaper = spawn("/bin/sh", ["-c", process.env.SCRIPT, "sh", process.env.FILE], { detached: true, stdio: ["pipe", "ignore", "inherit"] });
    reaper.stdin.end();
    reaper.once("exit", () => setTimeout(() => process.exit(0), 100));`;
  const child = spawn(process.execPath, ["-e", parent], { detached: true, stdio: "inherit", env: { ...process.env, SCRIPT: REAPER_SCRIPT, FILE: file } });
  const [code, signal] = await new Promise<unknown[]>((resolve) => child.once("exit", (...how) => resolve(how)));
  assert.deepEqual([code, signal], [0, null]);
});

test("a saved directory that can't be entered is left", { skip: process.getuid?.() === 0 }, async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cdpk-shell-")));
  t.after(() => {
    chmodSync(join(dir, "shut"), 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  const never = new AbortController().signal;
  const shell = createShell({ signal: () => never, reaper: () => {} });
  await shell.run(`mkdir ${dir}/shut && cd ${dir}/shut && chmod 000 .`);
  const written: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string) => written.push(chunk) > 0);
  const ran = await shell.run("pwd");
  t.mock.restoreAll();
  assert.equal(ran.stdout, `${process.cwd()}\n`);
  assert.match(written.join(""), /working directory, .*shut, is gone; running in /);
});

// --- language features -------------------------------------------------------

test("completion, inspection, is_complete and the language comms leave bash alone", { timeout: 60_000 }, async (t) => {
  const types = new LanguageService(
    { notebookDir: process.cwd(), npmCache: null, deno: null, denoTypes: false, typeFiles: [], typePackages: [] },
    { budgetMs: 30_000 },
  );
  t.after(() => types.close());
  const k = kernel(t, "node", { types });
  await k.ok("%%bash --out listing\necho a");
  assert.equal((await k.ask("is_complete_request", { code: "%%bash\necho (" }, "is_complete_reply")).status, "incomplete");
  assert.equal((await k.ask("is_complete_request", { code: "%%bash\necho (\n" }, "is_complete_reply")).status, "complete");
  const code = "%%bash\nlisting.";
  assert.deepEqual((await k.ask("complete_request", { code, cursor_pos: code.length }, "complete_reply")).matches, []);
  const bash = "%%bash\nlisting";
  assert.equal((await k.ask("inspect_request", { code: bash, cursor_pos: bash.length }, "inspect_reply")).found, false);
  // --out's variable is a ShellResult to TypeScript.
  const typed = await k.ask("complete_request", { code: "listing.", cursor_pos: 8 }, "complete_reply");
  assert.ok((typed.matches as string[]).includes("lines"), JSON.stringify(typed.matches));

  const comm = async (target: string, data: Record<string, unknown>) => {
    const commId = crypto.randomUUID();
    k.channels.push("shell", "comm_open", { comm_id: commId, target_name: target, data: {} });
    const id = k.channels.push("shell", "comm_msg", { comm_id: commId, data: { request: 1, ...data } });
    const answer = () => k.published(id).find((m) => m.header.msg_type === "comm_msg");
    await until(() => answer() !== undefined, "the comm's answer");
    return answer()!.content.data as Record<string, unknown>;
  };
  const diagnostics = "cdp-kernel.diagnostics.v1";
  const language = "cdp-kernel.language.v1";
  assert.deepEqual((await comm(diagnostics, { code: "%%bash\necho (" })).diagnostics, []);
  assert.deepEqual((await comm(diagnostics, { code: "listing.lines();" })).diagnostics, []);
  // Bash that TypeScript could read a call in.
  const call = "%%bash\necho; listing.lines(";
  assert.equal((await comm(language, { op: "signature", code: call, cursor: call.length })).signature, null);
  const cells = ["%%bash --out listing\necho listing", "const count = listing.lines().length;", "count;"];
  assert.equal((await comm(language, { op: "definition", cells, cell: 0, cursor: 14 })).locations, null);
  assert.equal((await comm(language, { op: "rename", cells, cell: 0, cursor: 14, newName: "x" })).edits, null);
  // No span lands in a shell cell, and its --out name can't be renamed from TypeScript.
  const defined = await comm(language, { op: "definition", cells, cell: 1, cursor: 16 });
  assert.equal(defined.locations, null, JSON.stringify(defined));
  const renamed = await comm(language, { op: "rename", cells, cell: 1, cursor: 16, newName: "files" });
  assert.equal(renamed.edits, undefined, JSON.stringify(renamed));
  assert.match(String(renamed.error), /set by --out on a %%bash cell/, JSON.stringify(renamed));
  const local = await comm(language, { op: "rename", cells, cell: 2, cursor: 2, newName: "total" });
  assert.deepEqual((local.edits as { cell: number }[]).map((e) => e.cell), [1, 2]);
});
