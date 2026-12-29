// @ts-self-types="./shell.d.mts"
// Shell cells and ganymede.sh on the Node, Deno and Bun targets: each step is
// one `bash` process, and what a session keeps (the working directory,
// variables, functions) is dumped by a step's EXIT trap and given to the
// next one. Loaded by bootstrap.mjs on first use; nothing the browser or
// workerd bundles imports it.

import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, readdirSync, readFileSync, statSync } from "node:fs";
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
/** After bash is gone, when what is left of its processes gets SIGTERM, then SIGKILL. */
const GROUP_TERM_MS = 1_000;
const GROUP_KILL_MS = 3_000;

/** The most kept of each of a step's streams, and of its state. */
const MAX_OUTPUT = 256 * 1024 * 1024;
const TOO_MUCH_OUTPUT = "The output is over 256 MB. Send it to a file instead.";

// Bash's stdout and stderr are pipes only through these `cat`s: Node and Bun
// give a child sockets, which `>/dev/stderr` or `tee /dev/stderr` can't
// open. The first bash starts them and becomes the step's bash, which
// doesn't count them among its jobs, so `wait` doesn't wait for them.
const LAUNCH = 'exec "$0" -c "$1" bash > >(command -p cat) 2> >(command -p cat >&2)';

// Bash's own variables, 3.2 to 5.3, which aren't carried over, and ours.
const BASH_OWN = [
  "BASH|BASHOPTS|BASHPID|BASH_ALIASES|BASH_ARGC|BASH_ARGV|BASH_ARGV0|BASH_CMDS|BASH_COMMAND|BASH_EXECUTION_STRING",
  "BASH_LINENO|BASH_LOADABLES_PATH|BASH_MONOSECONDS|BASH_REMATCH|BASH_SOURCE|BASH_SUBSHELL|BASH_TRAPSIG",
  "BASH_VERSINFO|BASH_VERSION|BASH_XTRACEFD|COMP_CWORD|COMP_KEY|COMP_LINE|COMP_POINT|COMP_TYPE|COMP_WORDBREAKS",
  "COMP_WORDS|DIRSTACK|EPOCHREALTIME|EPOCHSECONDS|EUID|FUNCNAME|GROUPS|HISTCMD|LINENO|OPTARG|OPTERR|OPTIND",
  "PIPESTATUS|PPID|RANDOM|SECONDS|SHELLOPTS|SHLVL|SRANDOM|UID|_|PWD|__cdpk*",
].join("|");

// Everything the trap runs is on lines that no script sees: -x is turned off
// with its own trace thrown away. The names are compared, not exported
// (`set -a`), since a big variable would make the next exec fail. The dump is
// PWD; the process table, if anything was started in the background; how
// much it holds ("partial" for no variables); name and `declare -p` pairs
// (an empty one: keep the earlier value); an empty field; each function; an
// empty field; and "ok". All NUL-terminated, so one cut short is told apart.
//
// `exit` inside a function runs the trap among that function's locals. Unset
// from a deeper function, a local gives way to the variable it shadows.
// __cdpk_count, in a subshell, counts them: it marks the global (bash 4.2),
// with the trace attribute, which means nothing for a variable, and unsets
// until the mark shows.
const DUMP = [
  "__cdpk_count() (",
  'builtin declare -gt "$1" || { builtin echo 0; builtin exit; };',
  "__cdpk_i=0;",
  'while [ "$__cdpk_i" -lt 100 ]; do',
  '__cdpk_d=$(builtin declare -p "$1"); __cdpk_d=${__cdpk_d#declare -};',
  'case ${__cdpk_d%% *} in *t*) builtin echo "$__cdpk_i"; builtin exit ;; esac;',
  'builtin unset -v "$1" || break;',
  "__cdpk_i=$((__cdpk_i+1));",
  "done;",
  "builtin echo keep;",
  ") 2>/dev/null;",
  "__cdpk_dump() {",
  "{ builtin printf '%s\\0' \"$PWD\";",
  'if [ -n "$!" ] || [ -n "$(builtin jobs -p)" ]; then builtin printf \'bg\\n\'; builtin command -p ps -A -o pid=,ppid=,pgid=,sess=; fi;',
  "builtin printf '\\0';",
  "__cdpk_m=;",
  'if [ "${#FUNCNAME[@]}" -gt 1 ]; then __cdpk_m=function;',
  'if [ "${BASH_VERSINFO[0]}${BASH_VERSINFO[1]}" -lt 42 ]; then __cdpk_m=partial; fi; fi;',
  "builtin printf '%s\\0' \"$__cdpk_m\";",
  'if [ "$__cdpk_m" != partial ]; then',
  // The names there were before the script, too: a local with no value hides
  // the variable it shadows from compgen.
  "{ builtin compgen -v; builtin printf '%s\\n' \"$__cdpk_names\"; } | while IFS= builtin read -r __cdpk_n; do",
  `case $__cdpk_n in ''|${BASH_OWN}) continue ;; esac;`,
  'if [ -n "$__cdpk_m" ]; then __cdpk_k=$(__cdpk_count "$__cdpk_n");',
  "if [ \"$__cdpk_k\" = keep ]; then builtin printf '%s\\0\\0' \"$__cdpk_n\"; continue; fi;",
  'while [ "$__cdpk_k" -gt 0 ]; do builtin unset -v "$__cdpk_n"; __cdpk_k=$((__cdpk_k-1)); done; fi;',
  '__cdpk_d=$(builtin declare -p "$__cdpk_n") || continue;',
  // Bash sets these itself; one the environment had is exported, and kept.
  'case $__cdpk_n in HOSTNAME|HOSTTYPE|MACHTYPE|OSTYPE) case $__cdpk_d in "declare -"*x*" "*) ;; *) continue ;; esac ;; esac;',
  "builtin printf '%s\\0%s\\0' \"$__cdpk_n\" \"$__cdpk_d\";",
  "done; fi;",
  "builtin printf '\\0';",
  "builtin declare -F | while IFS=' ' builtin read -r __cdpk_a __cdpk_f __cdpk_n; do",
  "case $__cdpk_n in __cdpk*) continue ;; esac;",
  'builtin declare -f "$__cdpk_n";',
  "case $__cdpk_f in -*x*) builtin printf 'builtin export -f %q\\n' \"$__cdpk_n\" ;; esac;",
  "builtin printf '\\0';",
  "done;",
  "builtin printf '\\0ok\\0';",
  `} >&${STATE_OUT} 2>/dev/null;`,
  "}",
].join(" ");

// On one line, so bash's "line N" in an error is the script's line. What
// comes in is NUL-terminated fields, read with the builtin and eval'd at the
// top level: the variables, each function, an empty field, the changes to the
// environment, and the script, which so is in no argument list (`ps` shows
// those, and Linux limits each to 128 KB). Each is eval'd apart, so one that
// fails leaves the rest; functions with extglob on, as they may need it.
const readField = (name) => `IFS= builtin read -r -d '' ${name} <&${STATE_IN}`;
const WRAPPER = [
  DUMP,
  "trap '{ __cdpk_c=$?; builtin set +eux; builtin trap - DEBUG ERR RETURN; builtin shopt -u nocasematch; builtin shopt -u localvar_unset; } >/dev/null 2>&1; __cdpk_dump; builtin exit \"$__cdpk_c\"' EXIT",
  `${readField("__cdpk_r")}; builtin eval "$__cdpk_r"`,
  "builtin shopt -q extglob; __cdpk_g=$?; builtin shopt -s extglob",
  `while ${readField("__cdpk_r")} && [ -n "$__cdpk_r" ]; do builtin eval "$__cdpk_r"; done`,
  '[ "$__cdpk_g" = 0 ] || builtin shopt -u extglob',
  `${readField("__cdpk_r")}; builtin eval "$__cdpk_r"`,
  `${readField("__cdpk_s")}; exec ${STATE_IN}<&-; builtin unset __cdpk_r __cdpk_g`,
  'builtin eval "$__cdpk_s"',
].join("; ");

// Ends every step's processes when this process ends, however it ends: a
// detached sh reading a pipe from here, which closes then. Lines on stdin:
// `+pgid` registers a process group, `-pgid` forgets it (it is empty, and
// the number may be used again); `r<pid>` and `x<pid>` the same for the bash
// of a step that is running, whose descendants (and, on Linux, session) are
// found then. It never signals this process's group or its own.
export const REAPER_SCRIPT = `trap '' HUP INT TERM
table() {
  command -p ps -A -o pid=,ppid=,pgid=,sess= 2>/dev/null && return
  for stat in /proc/[0-9]*/stat; do
    IFS= read -r line 2>/dev/null <"$stat" || continue
    pid=\${line%% *}
    set -- \${line##*) }
    echo "$pid $2 $3 $4"
  done
}
without() { printf '%s' "$1" | sed "s/ $2 / /"; }
own=" $$ $(table | command -p awk -v pid="$PPID" '$1 == pid { print $3 }') "
groups=" "
roots=" "
while IFS= read -r line; do
  case $line in
    +*) groups="$groups\${line#?} " ;;
    -*) groups=$(without "$groups" "\${line#?}") ;;
    r*) roots="$roots\${line#?} " ;;
    x*) roots=$(without "$roots" "\${line#?}") ;;
  esac
done
found=$(table | command -p awk -v roots="$roots" -v groups="$groups" '
  BEGIN { split(roots, r); for (i in r) root[r[i]] = 1; split(groups, g); for (i in g) group[g[i]] = 1 }
  { parent[$1] = $2; pgid[$1] = $3; if (($1 in root) || ($4 in root) || ($3 in group)) hit[$1] = 1 }
  END {
    do { more = 0; for (p in parent) if (!(p in hit) && (parent[p] in hit)) { hit[p] = 1; more = 1 } } while (more)
    for (p in hit) print pgid[p]
  }')
for group in $groups $found; do
  case $own in *" $group "*) continue ;; esac
  [ "$group" -gt 1 ] && kill -9 "-$group" 2>/dev/null
done
`;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Bash refuses to set these. */
const READONLY = new Set(["UID", "EUID", "PPID", "SHELLOPTS", "BASHOPTS", "BASH_VERSINFO"]);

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

/** `ps -o pid=,ppid=,pgid=,sess=` output as rows. */
function parseTable(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    const [pid, ppid, pgid, sess] = line.trim().split(/\s+/).map(Number);
    if (pid > 0 && pgid >= 0) rows.push({ pid, ppid, pgid, sess });
  }
  return rows;
}

/** Every process there is: from /proc on Linux, which may have no `ps`, else from `ps`. */
function processTable() {
  if (process.platform === "linux") {
    const rows = [];
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, "latin1");
        // The name, in parentheses, may itself hold spaces and parentheses.
        const [, ppid, pgid, sess] = stat.slice(stat.lastIndexOf(")") + 2).split(" ").map(Number);
        rows.push({ pid: Number(entry), ppid, pgid, sess });
      } catch {
        // It has ended.
      }
    }
    return rows;
  }
  // eslint-disable-next-line local/no-sync-child-process -- In the target, not the kernel; and the snapshot must be taken before anything here lets bash go on.
  const ps = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,pgid=,sess="], { encoding: "utf8" });
  return parseTable(ps.stdout ?? "");
}

/**
 * The processes of the step whose bash is `root`, a session leader: its
 * descendants, and on Linux its session (macOS gives no session here). They
 * are in bash's group or in one of their own (`timeout`, `set -m`). `add`
 * takes in what a process table shows; `groups` are theirs.
 */
function stepProcesses(root) {
  const found = new Set([root]);
  const groups = new Set([root]);
  const grow = (rows) => {
    for (let more = true; more;) {
      more = false;
      for (const row of rows) {
        if (found.has(row.pid) || !(row.sess === root || found.has(row.ppid) || (row.pgid !== root && groups.has(row.pgid)))) continue;
        found.add(row.pid);
        more = true;
      }
    }
  };
  function add(rows) {
    if (rows.length === 0) return;
    // A group none of them is in any more may be another's by now. Bash's
    // own is not: nothing else takes its number while it has members.
    for (const group of groups) {
      if (group !== root && !rows.some((r) => r.pgid === group && found.has(r.pid))) groups.delete(group);
    }
    grow(rows);
    const own = rows.find((r) => r.pid === process.pid)?.pgid;
    for (const row of rows) {
      if (found.has(row.pid) && row.pgid > 1 && own !== undefined && row.pgid !== own) groups.add(row.pgid);
    }
  }
  /** Signals the groups; false when none has anyone left. */
  function signal(name) {
    add(processTable());
    let any = false;
    for (const group of groups) any = killGroup(group, name) || any;
    return any;
  }
  return { groups, add, signal };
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
const declaration = (name, value) => `declare -x ${name}=${quote(value)}`;
const settable = (name) => IDENTIFIER.test(name) && !READONLY.has(name);
/** Whether a `declare -p` line says it has the attribute. */
const has = (line, attribute) => new RegExp(`^declare -[A-Za-z]*${attribute}`).test(line ?? "");

/** What a dump holds (see DUMP); null unless it is whole. */
function parseState(dump) {
  const fields = dump.split("\0");
  if (fields.pop() !== "" || fields.pop() !== "ok" || fields.pop() !== "") return null;
  const [cwd, procs, mode] = fields;
  if (mode === undefined) return null;
  const vars = new Map();
  let at = 3;
  for (; at < fields.length && fields[at] !== ""; at += 2) vars.set(fields[at], fields[at + 1]);
  if (fields[at] !== "") return null;
  // An empty one is a function bash couldn't print; kept, it would end the list early.
  return { cwd, procs, partial: mode === "partial", vars, functions: fields.slice(at + 1).filter(Boolean) };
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
 * which ends it: ganymede.signal. `maxOutput` and `reaper` are for tests.
 */
export function createShell({ signal, maxOutput = MAX_OUTPUT, reaper: tell = tellReaper }) {
  /** The last saved state, and the process.env it was made with. */
  let state = null;
  let baseline = null;
  /** Ends when the step last asked for has. */
  let queue = Promise.resolve();
  /** Ends the running step, if bash is running. */
  let holder = null;

  async function run(script, { show = false, env = {}, collect = true } = {}) {
    if (typeof script !== "string") throw new TypeError("ganymede.sh: the script must be a string");
    if (script.includes("\0")) throw new ShellCellError("The script has a NUL character, which bash can't take.");
    for (const [name, value] of Object.entries(env)) {
      if (!settable(name)) throw new TypeError(`ganymede.sh: ${JSON.stringify(name)} can't be set as an environment variable`);
      if (String(value).includes("\0")) throw new ShellCellError(`env: the value of ${name} has a NUL character, which bash can't take.`);
    }
    const shown = typeof show === "boolean" ? { stdout: show, stderr: show } : show;
    const interrupt = signal();
    const previous = queue;
    let done;
    queue = new Promise((resolve) => (done = resolve));
    try {
      await turn(previous, interrupt);
      return await step(script, shown, env, collect, interrupt);
    } finally {
      // Not before the steps ahead: one interrupted while waiting leaves early.
      void previous.then(done, ignore);
    }
  }

  /**
   * Waits for the steps ahead. An interrupt ends the wait at once, and the
   * step in the way, which may be one nothing awaits, so that no interrupt of
   * its own cell is coming; what waited doesn't run.
   */
  async function turn(previous, interrupt) {
    if (interrupt.aborted) throw interrupt.reason;
    let abort;
    await new Promise((resolve) => {
      abort = () => {
        holder?.(interrupt.reason);
        resolve();
      };
      interrupt.addEventListener("abort", abort, { once: true });
      void previous.then(resolve, ignore);
    });
    interrupt.removeEventListener("abort", abort);
    if (interrupt.aborted) throw interrupt.reason;
  }

  /** The fields that put the session back (see WRAPPER), and the environment a step is spawned with. */
  function restore(env, callEnv, cwd) {
    const changes = [`__cdpk_names=${quote([...(state?.vars.keys() ?? Object.keys(env))].join("\n"))}`];
    const change = (name, value) => {
      const before = state?.vars.get(name);
      // Unset first: an array or integer variable would take only part of it.
      changes.push(`builtin unset ${has(before, "n") ? "-n" : "-v"} ${name}`);
      if (value !== undefined) changes.push(`builtin export ${name}=${quote(value)}`);
    };
    if (state !== null) {
      // What a TypeScript cell changed on process.env since the state was saved.
      for (const name of new Set([...Object.keys(baseline), ...Object.keys(env)])) {
        if (baseline[name] === env[name] || !settable(name)) continue;
        if (has(state.vars.get(name), "r")) {
          process.stderr.write(`${name} is readonly in this shell session, so it keeps its value.\n`);
        } else {
          change(name, env[name]);
        }
      }
    }
    for (const [name, value] of Object.entries(callEnv)) {
      if (has(state?.vars.get(name), "r")) {
        throw new TypeError(`ganymede.sh: ${JSON.stringify(name)} is readonly in this shell session, so env can't set it`);
      }
      change(name, String(value));
    }
    const fields = [state === null ? "" : [...state.vars.values()].join("\n"), ...(state?.functions ?? []), "", changes.join("\n")];
    // The dump holds the exports, so bash starts with none but PWD, which
    // makes it keep the path as it was spelled, through a link or not.
    return { fields, spawnEnv: state === null ? env : { PWD: cwd } };
  }

  /** Saves a step's state, without the variables given to that call only. */
  function save(next, env, callEnv) {
    const earlier = (name) =>
      state !== null ? state.vars.get(name) : env[name] === undefined ? undefined : declaration(name, env[name]);
    let made = env;
    if (next.partial) {
      // `exit` in a function, on a bash that can't see past its locals: the
      // variables stay as they were, and so does what they were made with.
      next.vars = new Map(state?.vars ?? Object.keys(env).filter(settable).map((name) => [name, earlier(name)]));
      made = baseline ?? env;
    }
    for (const [name, line] of next.vars) {
      if (line !== "") continue;
      if (earlier(name) === undefined) next.vars.delete(name);
      else next.vars.set(name, earlier(name));
    }
    for (const name of Object.keys(callEnv)) {
      let before = state?.vars.get(name);
      if (state === null || baseline[name] !== env[name]) {
        before = env[name] === undefined ? undefined : declaration(name, env[name]);
      }
      if (before === undefined) next.vars.delete(name);
      else next.vars.set(name, before);
    }
    state = next;
    baseline = made;
  }

  /** Has `group` ended with this process, while it has members. */
  function watch(group) {
    tell(`+${group}`);
    forgetWhenEmpty(group);
  }

  /** Forgets the group once it is empty, so its number isn't killed when reused. */
  function forgetWhenEmpty(group) {
    if (!killGroup(group, 0)) return tell(`-${group}`);
    setTimeout(() => forgetWhenEmpty(group), 1_000).unref?.();
  }

  async function step(script, show, callEnv, collect, interrupt) {
    const bash = findBash();
    if (bash === null) throw new ShellCellError("bash isn't installed, or isn't on PATH");
    const env = currentEnv();
    let cwd = state?.cwd ?? process.cwd();
    if (!isDirectory(cwd)) {
      const gone = cwd;
      cwd = process.cwd();
      process.stderr.write(`The shell's working directory, ${gone}, is gone; running in ${cwd}.\n`);
    }
    const restored = restore(env, callEnv, cwd);
    const stdio = Array(STATE_IN + 1).fill("ignore");
    for (const fd of [1, 2, STATE_OUT, STATE_IN]) stdio[fd] = "pipe";
    const started = Date.now();
    const child = spawn(bash, ["-c", LAUNCH, bash, WRAPPER], { cwd, env: restored.spawnEnv, detached: true, stdio });
    const pipes = { stdout: child.stdio[1], stderr: child.stdio[2], state: child.stdio[STATE_OUT] };
    const input = child.stdio[STATE_IN];
    const out = { stdout: "", stderr: "", state: "" };
    const size = { stdout: 0, stderr: 0, state: 0 };
    const limit = { stdout: maxOutput, stderr: maxOutput, state: MAX_OUTPUT };
    let collecting = true;
    let over = false;
    let received = 0;
    let open = 3;
    for (const [name, pipe] of Object.entries(pipes)) {
      if (!pipe) continue;
      const kept = name === "state" || collect;
      pipe.on("error", ignore);
      pipe.setEncoding("utf8");
      // Read to the end, even after the step: a background process must not
      // find its pipe full or closed.
      pipe.on("data", (chunk) => {
        received++;
        if (name !== "state" && show[name]) process[name].write(chunk);
        if (!collecting || !kept || size[name] > limit[name]) return;
        size[name] += Buffer.byteLength(chunk);
        if (size[name] <= limit[name]) {
          out[name] += chunk;
        } else {
          out[name] = "";
          over ||= name !== "state";
        }
      });
      pipe.once("close", () => open--);
    }
    input?.on("error", ignore);
    input?.end([...restored.fields, script, ""].join("\0"));

    const pgid = child.pid;
    if (pgid !== undefined) {
      tell(`+${pgid}`);
      tell(`r${pgid}`);
    }
    const processes = stepProcesses(pgid);
    const watched = new Set([pgid]);
    const watchNew = () => {
      for (const group of processes.groups) {
        if (watched.has(group)) continue;
        watched.add(group);
        watch(group);
      }
    };
    let exited = false;
    const exit = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        exited = true;
        resolve({ code, signal });
      });
    });

    // Bash goes first, so nothing after the running command runs, whatever
    // that command does with SIGINT; then the rest of its processes, found
    // while bash is there to be their parent.
    let ended;
    const end = (reason) => {
      if (ended !== undefined || pgid === undefined) return;
      ended = { reason };
      processes.add(processTable());
      watchNew();
      child.kill("SIGTERM");
      const force = setTimeout(() => {
        processes.add(processTable());
        watchNew();
        child.kill("SIGKILL");
      }, TERM_GRACE_MS);
      const rest = () => {
        clearTimeout(force);
        const any = processes.signal("SIGINT");
        watchNew();
        if (!any) return;
        setTimeout(() => processes.signal("SIGTERM"), GROUP_TERM_MS).unref?.();
        setTimeout(() => processes.signal("SIGKILL"), GROUP_KILL_MS).unref?.();
      };
      if (exited) rest();
      else child.once("exit", rest);
    };
    const interrupted = () => end(interrupt.reason);
    interrupt.addEventListener("abort", interrupted, { once: true });
    holder = end;

    try {
      const status = await exit;
      holder = null;
      interrupt.removeEventListener("abort", interrupted);
      if (ended !== undefined) throw ended.reason;
      await drained(() => received, () => open === 0);
      collecting = false;
      const next = parseState(out.state);
      // What still runs in the background. The dump lists the processes if
      // there may be any; after `exec`, or with the script's own EXIT trap,
      // only what Linux still has in bash's session is found.
      if (pgid !== undefined && (next === null || next.procs !== "")) {
        const listed = parseTable(next?.procs ?? "");
        processes.add(listed.length > 0 ? listed : processTable());
        watchNew();
      }
      // With no dump, the state stays as it was.
      if (next !== null) save(next, env, callEnv);
      if (over) throw new ShellCellError(TOO_MUCH_OUTPUT);
      return new ShellResult({ ...status, stdout: out.stdout, stderr: out.stderr, ms: Date.now() - started });
    } finally {
      holder = null;
      interrupt.removeEventListener("abort", interrupted);
      collecting = false;
      pipes.state?.destroy();
      // What still runs in the background keeps neither this process alive
      // nor the next step waiting.
      child.unref();
      pipes.stdout?.unref?.();
      pipes.stderr?.unref?.();
      if (pgid !== undefined) {
        forgetWhenEmpty(pgid);
        tell(`x${pgid}`);
      }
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
