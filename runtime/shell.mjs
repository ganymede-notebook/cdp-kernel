// @ts-self-types="./shell.d.mts"
// Shell cells and ganymede.sh on the Node, Deno and Bun targets: each step is
// one `bash` process, and what a session keeps (the working directory,
// variables, functions) is dumped by a step's EXIT trap and given to the
// next one. Loaded by bootstrap.mjs on first use; nothing the browser or
// workerd bundles imports it.

import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import process from "node:process";
import { ShellCellError } from "./shell-error.mjs";

// The descriptors a step's state goes out on and comes in on, above those
// scripts use for their own redirections.
const STATE_OUT = 17;
const STATE_IN = 18;

/** How often a finished step looks for more output, and how long it goes on. */
const TICK_MS = 20;
/** Quiet ticks after which a finished step's output has drained. */
const QUIET_TICKS = 5;
/** Ticks after which a step ends though a background process still prints. */
const MAX_TICKS = 50;

/** How long bash has to end on SIGTERM before SIGKILL, on interrupt. */
const TERM_GRACE_MS = 500;
/** After bash is gone, when what is left of its group gets SIGTERM, then SIGKILL. */
const GROUP_TERM_MS = 1_000;
const GROUP_KILL_MS = 3_000;

// Bash's stdout and stderr are pipes only through these `cat`s: Node and Bun
// give a child sockets, which `>/dev/stderr` or `tee /dev/stderr` can't
// open. The first bash starts them and becomes the step's bash, which
// doesn't count them among its jobs, so `wait` doesn't wait for them.
const LAUNCH = 'exec "$0" -c "$1" bash "$2" > >(command -p cat) 2> >(command -p cat >&2)';

// Everything the trap runs is on lines that no script sees: -x is turned off
// with its own trace thrown away. The names are compared, not exported
// (`set -a`), since a big variable would make the next exec fail. The dump is
// PWD, then name and `declare -p` pairs, an empty field, the functions, and
// "ok", all NUL-terminated, so one cut short is told apart.
const DUMP = [
  "__cdpk_dump() {",
  "local IFS=$' \\t\\n' __cdpk_n __cdpk_a __cdpk_f;",
  "{ builtin printf '%s\\0' \"$PWD\";",
  "for __cdpk_n in $(builtin compgen -v); do",
  "case $__cdpk_n in",
  "BASH*|DIRSTACK|EUID|FUNCNAME|GROUPS|LINENO|OPTARG|OPTERR|OPTIND|PIPESTATUS|PPID|RANDOM|SRANDOM|SECONDS|EPOCH*|HISTCMD|SHELLOPTS|SHLVL|UID|_|PWD|OLDPWD|COMP_*|IFS|__cdpk*) continue ;;",
  // Bash sets these itself; one the environment had is exported, and kept.
  'HOSTNAME|HOSTTYPE|MACHTYPE|OSTYPE) case $(builtin declare -p "$__cdpk_n") in "declare -"*x*" "*) ;; *) continue ;; esac ;;',
  "esac;",
  "builtin printf '%s\\0' \"$__cdpk_n\"; builtin declare -p \"$__cdpk_n\"; builtin printf '\\0';",
  "done;",
  "builtin printf '\\0';",
  "builtin declare -F | while builtin read -r __cdpk_a __cdpk_f __cdpk_n; do",
  "case $__cdpk_n in __cdpk*) continue ;; esac;",
  'builtin declare -f "$__cdpk_n";',
  "case $__cdpk_f in -*x*) builtin printf 'export -f %q\\n' \"$__cdpk_n\" ;; esac;",
  "done;",
  "builtin printf '\\0ok\\0';",
  `} >&${STATE_OUT} 2>/dev/null;`,
  "}",
].join(" ");

// On one line, so bash's "line N" in an error is the script's line. The
// restored state is read with the builtin and eval'd at the top level.
const WRAPPER = [
  DUMP,
  "trap '{ __cdpk_c=$?; builtin set +eux; builtin trap - DEBUG ERR RETURN; } 2>/dev/null; __cdpk_dump; builtin exit $__cdpk_c' EXIT",
  `IFS= builtin read -r -d '' __cdpk_r <&${STATE_IN}; builtin eval "$__cdpk_r"; exec ${STATE_IN}<&-; unset __cdpk_r`,
  '__cdpk_s=$1; set --; eval "$__cdpk_s"',
].join("; ");

// Ends every step's process group when this process ends, however it ends:
// a detached sh reading a pipe from here, which closes then. Lines on stdin:
// `+pgid` registers a group, `-pgid` forgets it (it is empty, and the number
// may be used again).
const REAPER_SCRIPT = `trap '' HUP INT TERM
groups=" "
while IFS= read -r line; do
  case $line in
    +*) groups="$groups\${line#?} " ;;
    -*) groups=$(printf '%s' "$groups" | sed "s/ \${line#?} / /") ;;
  esac
done
for group in $groups; do kill -9 "-$group" 2>/dev/null; done
`;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Bash refuses to set these. */
const READONLY = new Set(["UID", "EUID", "PPID", "SHELLOPTS", "BASHOPTS"]);

const ignore = () => {};

let reaper;

function tellReaper(line) {
  if (reaper === undefined) {
    reaper = null;
    try {
      const child = spawn("/bin/sh", ["-c", REAPER_SCRIPT], { cwd: "/", detached: true, stdio: ["pipe", "ignore", "ignore"] });
      child.once("error", () => (reaper = undefined));
      child.stdin.on("error", () => (reaper = undefined));
      // Neither the helper nor its pipe keeps this process running.
      child.unref();
      child.stdin.unref?.();
      reaper = child;
    } catch {
      return;
    }
  }
  reaper?.stdin.write(`${line}\n`);
}

/** Sends `signal` to a process group; false when the group has no one left. */
function killGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** Forgets the group once it is empty, so its number isn't killed when reused. */
function forgetWhenEmpty(pgid) {
  if (!killGroup(pgid, 0)) return tellReaper(`-${pgid}`);
  setTimeout(() => forgetWhenEmpty(pgid), 1_000).unref?.();
}

function findBash() {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const path = join(dir || ".", "bash");
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {
      // Not in this one.
    }
  }
  return null;
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** process.env as bash should have it: none of the kernel's own, nor the FORCE_COLOR it sets. */
function currentEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && name !== "FORCE_COLOR" && !name.startsWith("CDPK_")) env[name] = value;
  }
  return env;
}

const quote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;
const exportLine = (name, value) => `export ${name}=${quote(value)}`;
const settable = (name) => IDENTIFIER.test(name) && !READONLY.has(name);

/** The dump's cwd, variables (name to `declare` line) and functions; null unless it is whole. */
function parseState(dump) {
  const fields = dump.split("\0");
  if (fields.pop() !== "" || fields.pop() !== "ok") return null;
  const cwd = fields.shift();
  const functions = fields.pop();
  if (cwd === undefined || functions === undefined || fields.pop() !== "") return null;
  const vars = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) vars.set(fields[i], fields[i + 1].replace(/\n$/, ""));
  return { cwd, vars, functions };
}

function lines(text) {
  const all = text.split(/\r?\n/);
  if (all.at(-1) === "") all.pop();
  return all;
}

export class ShellResult {
  constructor({ code, signal, stdout, stderr, ms }) {
    this.code = code;
    this.signal = signal;
    this.stdout = stdout;
    this.stderr = stderr;
    this.ms = ms;
  }

  json() {
    try {
      // eslint-disable-next-line no-restricted-properties -- json() gives the cell what its script printed, of any shape.
      return JSON.parse(this.stdout);
    } catch (err) {
      throw new SyntaxError(`The output isn't JSON: ${err.message}`);
    }
  }

  lines() {
    return lines(this.stdout);
  }

  toString() {
    return this.stdout;
  }
}

/**
 * A shell session. `signal` gives the AbortSignal of what starts a step,
 * which ends it: ganymede.signal.
 */
export function createShell({ signal }) {
  /** The last saved state, and the process.env it was made with. */
  let state = null;
  let baseline = null;
  /** Ends when the step last asked for has. */
  let queue = Promise.resolve();

  async function run(script, { show = false, env = {} } = {}) {
    if (typeof script !== "string") throw new TypeError("ganymede.sh: the script must be a string");
    for (const name of Object.keys(env)) {
      if (!settable(name)) throw new TypeError(`ganymede.sh: ${JSON.stringify(name)} can't be set as an environment variable`);
    }
    const shown = typeof show === "boolean" ? { stdout: show, stderr: show } : show;
    const interrupt = signal();
    const previous = queue;
    let done;
    queue = new Promise((resolve) => (done = resolve));
    try {
      await previous;
      // One that was waiting when the interrupt came doesn't run.
      if (interrupt.aborted) throw interrupt.reason;
      return await step(script, shown, env, interrupt);
    } finally {
      done();
    }
  }

  /** The script that puts the session back, and what a step is spawned with. */
  function restore(env, callEnv) {
    const script = [];
    if (state !== null) {
      script.push(...state.vars.values(), state.functions);
      // What a TypeScript cell changed on process.env since the state was saved.
      for (const name of new Set([...Object.keys(baseline), ...Object.keys(env)])) {
        if (baseline[name] === env[name] || !settable(name)) continue;
        script.push(env[name] === undefined ? `unset -v ${name}` : exportLine(name, env[name]));
      }
    }
    for (const [name, value] of Object.entries(callEnv)) script.push(exportLine(name, value));
    // The dump holds the exports, so bash starts with none of its own.
    return { script: script.join("\n"), spawnEnv: state === null ? env : {} };
  }

  /** Saves a step's state, without the variables given to that call only. */
  function save(next, env, callEnv) {
    for (const name of Object.keys(callEnv)) {
      let before = state?.vars.get(name);
      if (state === null || baseline[name] !== env[name]) {
        before = env[name] === undefined ? undefined : `declare -x ${name}=${quote(env[name])}`;
      }
      if (before === undefined) next.vars.delete(name);
      else next.vars.set(name, before);
    }
    state = next;
    baseline = env;
  }

  async function step(script, show, callEnv, interrupt) {
    const bash = findBash();
    if (bash === null) throw new ShellCellError("bash isn't installed, or isn't on PATH");
    const env = currentEnv();
    let cwd = state?.cwd ?? process.cwd();
    if (!isDirectory(cwd)) {
      const gone = cwd;
      cwd = process.cwd();
      process.stderr.write(`The shell's working directory, ${gone}, is gone; running in ${cwd}.\n`);
    }
    const restored = restore(env, callEnv);
    const stdio = Array(STATE_IN + 1).fill("ignore");
    for (const fd of [1, 2, STATE_OUT, STATE_IN]) stdio[fd] = "pipe";
    const started = Date.now();
    const child = spawn(bash, ["-c", LAUNCH, bash, WRAPPER, script], { cwd, env: restored.spawnEnv, detached: true, stdio });
    const pipes = { stdout: child.stdio[1], stderr: child.stdio[2], state: child.stdio[STATE_OUT] };
    const input = child.stdio[STATE_IN];
    const out = { stdout: "", stderr: "", state: "" };
    let collecting = true;
    let received = 0;
    let open = 3;
    for (const [name, pipe] of Object.entries(pipes)) {
      if (!pipe) continue;
      pipe.on("error", ignore);
      pipe.setEncoding("utf8");
      // Read to the end, even after the step: a background process must not
      // find its pipe full or closed.
      pipe.on("data", (chunk) => {
        received++;
        if (collecting) out[name] += chunk;
        if (name !== "state" && show[name]) process[name].write(chunk);
      });
      pipe.once("close", () => open--);
    }
    input?.on("error", ignore);
    input?.end(`${restored.script}\0`);

    const pgid = child.pid;
    if (pgid !== undefined) tellReaper(`+${pgid}`);
    let exited = false;
    const exit = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        exited = true;
        resolve({ code, signal });
      });
    });

    // Bash goes first, so nothing after the running command runs, whatever
    // that command does with SIGINT; then the rest of its group.
    const interrupted = () => {
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), TERM_GRACE_MS);
      const rest = () => {
        clearTimeout(force);
        if (!killGroup(pgid, "SIGINT")) return;
        setTimeout(() => killGroup(pgid, "SIGTERM"), GROUP_TERM_MS).unref?.();
        setTimeout(() => killGroup(pgid, "SIGKILL"), GROUP_KILL_MS).unref?.();
      };
      if (exited) rest();
      else child.once("exit", rest);
    };
    interrupt.addEventListener("abort", interrupted, { once: true });

    try {
      const status = await exit;
      if (interrupt.aborted) throw interrupt.reason;
      await drained(() => received, () => open === 0);
      collecting = false;
      const next = parseState(out.state);
      // Not after `exec`, or with the script's own EXIT trap: the state stays.
      if (next !== null) save(next, env, callEnv);
      return new ShellResult({ ...status, stdout: out.stdout, stderr: out.stderr, ms: Date.now() - started });
    } finally {
      interrupt.removeEventListener("abort", interrupted);
      collecting = false;
      pipes.state?.destroy();
      // What still runs in the background keeps neither this process alive
      // nor the next step waiting.
      child.unref();
      pipes.stdout?.unref?.();
      pipes.stderr?.unref?.();
      if (pgid !== undefined) forgetWhenEmpty(pgid);
    }
  }

  return { run };
}

/** When a finished step's output is in: its pipes ended, or nothing came for a moment. */
function drained(received, ended) {
  return new Promise((resolve) => {
    let seen = received();
    let quiet = 0;
    let ticks = 0;
    // Counted in ticks, not by the clock, so a busy process still reads
    // what is waiting before it calls the pipes quiet.
    const tick = () => {
      quiet = received() === seen ? quiet + 1 : 0;
      seen = received();
      if (ended() || quiet >= QUIET_TICKS || ++ticks >= MAX_TICKS) resolve();
      else setTimeout(tick, TICK_MS);
    };
    setImmediate(tick);
  });
}
