// @ts-self-types="./shell.d.mts"
// Shell cells and ganymede.sh on the Node, Deno and Bun targets: each step is
// one `bash` process, and what a session keeps (the working directory,
// variables, functions) is dumped by a step's EXIT trap and given to the
// next one. Loaded by bootstrap.mjs where shell cells are on; nothing the
// browser or workerd bundles imports it.

// Deno loads this, which spawn needs, at the first spawn; stopped by an
// interrupt halfway through that, it stays broken and takes the process down.
// So it is loaded with this module, before any cell runs. No test proves it.
import "node:net";
import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, appendFileSync, constants, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve as absolute } from "node:path";
import process from "node:process";
import { inspect } from "node:util";
import { quietRejections, ShellCellError } from "./shell-error.mjs";

// The descriptors a step's state goes out on and comes in on, above those
// scripts use for their own redirections.
const STATE_OUT = 17;
const STATE_IN = 18;

/** How often a step, and one waiting for it, look. */
const TICK_MS = 10;
/** The same, while waiting for an interrupted step's processes to end. */
const WAIT_MS = 50;
/** Quiet ticks after which a finished step's output has drained. */
const QUIET_TICKS = 10;
/** Ticks after which a plain cell ends though a background process still prints. */
const MAX_TICKS = 100;
/** Ticks without a sign of life after which a step's own code is taken to be gone. */
const DEAD_TICKS = 50;

/** When a command an interrupt didn't end is reported. */
const REPORT_MS = 1_000;
const STILL_RUNNING =
  "The interrupted command is still running. Another shell cell will wait for it; interrupt that cell to end it.\n";
/** How long it then has on SIGTERM before SIGKILL, when that cell is interrupted. */
const KILL_MS = 2_000;

/** The most kept of each of a step's streams, and of its state. */
const MAX_OUTPUT = 256 * 1024 * 1024;
const TOO_MUCH_OUTPUT = "The output is over 256 MB. Send it to a file instead.";

/** What the wrapper says on STATE_OUT when it didn't get all of its input. */
const UNREAD = "unread\0";
const NOT_RUN = "The shell didn't get the whole script, so it didn't run.";

// Bash's stdout and stderr are pipes only through these `cat`s: Node and Bun
// give a child sockets, which `>/dev/stderr` or `tee /dev/stderr` can't
// open. The first bash starts them and becomes the step's bash, which
// doesn't count them among its jobs, so `wait` doesn't wait for them. They
// ignore SIGINT, so what a command prints as an interrupt has it clean up
// arrives. The arguments are bash, the wrapper and cat, found from here:
// later steps have no PATH, and bash's default one may have no cat.
// Each is started by a bash of its own: in the substitution itself, bash 5.3
// puts SIGINT back as it was on `exec`. With -p these don't read BASH_ENV,
// which the step's bash does.
const CAT = `'trap "" INT; exec "$0"'`;
const LAUNCH = `exec "$0" -c "$1" bash > >(exec "$0" -p -c ${CAT} "$2") 2> >(exec "$0" -p -c ${CAT} "$2" >&2)`;

// Bash's own variables, 3.2 to 5.3, which aren't carried over, and ours.
const BASH_OWN = [
  "BASH|BASHOPTS|BASHPID|BASH_ALIASES|BASH_ARGC|BASH_ARGV|BASH_ARGV0|BASH_CMDS|BASH_COMMAND|BASH_EXECUTION_STRING",
  "BASH_LINENO|BASH_LOADABLES_PATH|BASH_MONOSECONDS|BASH_REMATCH|BASH_SOURCE|BASH_SUBSHELL|BASH_TRAPSIG",
  "BASH_VERSINFO|BASH_VERSION|BASH_XTRACEFD|COMP_CWORD|COMP_KEY|COMP_LINE|COMP_POINT|COMP_TYPE|COMP_WORDBREAKS",
  "COMP_WORDS|DIRSTACK|EPOCHREALTIME|EPOCHSECONDS|EUID|FUNCNAME|GROUPS|HISTCMD|LINENO|OPTARG|OPTERR|OPTIND",
  "PIPESTATUS|PPID|RANDOM|SECONDS|SHELLOPTS|SHLVL|SRANDOM|UID|_|PWD|__cdpk*",
].join("|");

// Everything the trap runs is on lines that no script sees: -x is turned off
// with its own trace thrown away. The variables are dumped, not exported
// (`set -a`), since a big one would make the next exec fail. The dump is
// PWD; the process table, if anything was started in the background; how
// much it holds ("partial" for no variables); name and `declare -p` pairs
// (an empty one: keep the earlier value); an empty field; each function; an
// empty field; and "ok". All NUL-terminated, so one cut short is told apart.
//
// A name declared without a value is in `declare -p`, not `compgen -v`. Bash
// 3.2 lists no `declare` lines there and can't `declare -p` such a name, but
// `export -p` has the exported ones.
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
  // the variable it shadows.
  "{ builtin compgen -v; builtin printf '%s\\n' \"$__cdpk_names\";",
  "{ builtin declare -p; builtin export -p; builtin readonly -p; } | while IFS=' ' builtin read -r __cdpk_a __cdpk_f __cdpk_n; do",
  "case $__cdpk_a in declare) builtin printf '%s\\n' \"${__cdpk_n%%=*}\" ;; esac; done;",
  "} | { __cdpk_seen=' '; __cdpk_nl=$'\\n'; while IFS= builtin read -r __cdpk_n; do",
  `case $__cdpk_n in ''|${BASH_OWN}) continue ;; esac;`,
  'case $__cdpk_seen in *" $__cdpk_n "*) continue ;; esac; __cdpk_seen="$__cdpk_seen$__cdpk_n ";',
  'if [ -n "$__cdpk_m" ]; then __cdpk_k=$(__cdpk_count "$__cdpk_n");',
  "if [ \"$__cdpk_k\" = keep ]; then builtin printf '%s\\0\\0' \"$__cdpk_n\"; continue; fi;",
  'while [ "$__cdpk_k" -gt 0 ]; do builtin unset -v "$__cdpk_n"; __cdpk_k=$((__cdpk_k-1)); done; fi;',
  '__cdpk_d=$(builtin declare -p "$__cdpk_n") || case "$__cdpk_nl$(builtin export -p)$__cdpk_nl" in',
  '*"${__cdpk_nl}declare -x $__cdpk_n$__cdpk_nl"*) __cdpk_d="declare -x $__cdpk_n" ;; *) continue ;; esac;',
  "builtin printf '%s\\0%s\\0' \"$__cdpk_n\" \"$__cdpk_d\";",
  "done; }; fi;",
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
// comes in is NUL-terminated fields, read with the builtin: the variables,
// each function, an empty field, the changes to the environment, the script
// (so in no argument list: `ps` shows those, and Linux limits each to
// 128 KB), and "ok". Nothing runs until all of it is in; cut short, as when
// an interrupt stops the sender, bash says so on STATE_OUT and exits. The
// parts are eval'd at the top level, each apart, so one that fails leaves the
// rest; functions with extglob on, as they may need it.
const readField = (name) => `IFS= builtin read -r -d '' ${name} <&${STATE_IN} || __cdpk_unread`;
const WRAPPER = [
  DUMP,
  `__cdpk_unread() { builtin printf 'unread\\0' >&${STATE_OUT}; builtin exit 1; }`,
  readField("__cdpk_v"),
  "__cdpk_f=()",
  `while ${readField("__cdpk_r")}; [ -n "$__cdpk_r" ]; do __cdpk_f+=("$__cdpk_r"); done`,
  readField("__cdpk_e"),
  readField("__cdpk_s"),
  readField("__cdpk_r"),
  `[ "$__cdpk_r" = ok ] || __cdpk_unread`,
  // And the two the process substitutions leave open for the cats' pipes,
  // which would keep those from ending for anything left in the background.
  `exec ${STATE_IN}<&- 62>&- 63>&-`,
  "trap '{ __cdpk_c=$?; builtin set +eux; builtin trap - DEBUG ERR RETURN; builtin shopt -u nocasematch; builtin shopt -u localvar_unset; } >/dev/null 2>&1; __cdpk_dump; builtin exit \"$__cdpk_c\"' EXIT",
  'builtin eval "$__cdpk_v"',
  "builtin shopt -q extglob; __cdpk_g=$?; builtin shopt -s extglob",
  'for __cdpk_r in "${__cdpk_f[@]}"; do builtin eval "$__cdpk_r"; done',
  '[ "$__cdpk_g" = 0 ] || builtin shopt -u extglob',
  'builtin eval "$__cdpk_e"',
  "builtin unset __cdpk_v __cdpk_f __cdpk_e __cdpk_r __cdpk_g",
  'builtin eval "$__cdpk_s"',
].join("; ");

// Ends every step's processes when this process ends, however it ends: a
// detached sh reading a pipe from here, which closes then. Then it reads the
// file it was given, one line each: `+pgid` registers a process group,
// `-pgid` forgets it (it is empty, and the number may be used again);
// `r<pid>` and `x<pid>` the same for the bash of a step that is running,
// whose descendants (and, on Linux, session) are found then. It never
// signals the group of this process or its own, and removes the file.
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
while IFS= read -r line; do :; done
while IFS= read -r line; do
  case $line in
    +*) groups="$groups\${line#?} " ;;
    -*) groups=$(without "$groups" "\${line#?}") ;;
    r*) roots="$roots\${line#?} " ;;
    x*) roots=$(without "$roots" "\${line#?}") ;;
  esac
done <"$1"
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
command -p rm -rf "\${1%/*}"
`;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** BASH_OWN's names, and OLDPWD, which is carried over but is the shell's to set. */
const MANAGED = new Set([...BASH_OWN.split("|"), "OLDPWD"]);
/** Neither `env` nor a change to process.env sets these. */
const managed = (name) => MANAGED.has(name) || name.startsWith("__cdpk");

const ignore = () => {};

let reaper;

/**
 * Appends a line for REAPER_SCRIPT, starting it for the first. A file, not
 * the pipe: an interrupt that stops Node or Deno inside a stream's write
 * leaves the stream holding everything written after.
 */
function tellReaper(line) {
  try {
    // Set only once started: an interrupt can stop this anywhere (see run).
    if (reaper === undefined || reaper.child.exitCode !== null) {
      const file = join(mkdtempSync(join(tmpdir(), "cdpk-reaper-")), "groups");
      appendFileSync(file, "");
      const child = spawn("/bin/sh", ["-c", REAPER_SCRIPT, "sh", file], { cwd: "/", detached: true, stdio: ["pipe", "ignore", "ignore"] });
      child.once("error", () => (reaper = undefined));
      child.stdin.on("error", ignore);
      // Neither the helper nor its pipe keeps this process running.
      child.unref();
      child.stdin.unref?.();
      reaper = { child, file };
    }
    appendFileSync(reaper.file, `${line}\n`);
  } catch {
    // Without it the steps still run.
  }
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

/** `ps -o pid=,ppid=,pgid=,sess=[,stat=]` output as rows. */
function parseTable(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    const [pid, ppid, pgid, sess] = fields.map(Number);
    if (pid > 0 && pgid >= 0) rows.push({ pid, ppid, pgid, sess, zombie: fields[4]?.startsWith("Z") === true });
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
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const [, ppid, pgid, sess] = fields.map(Number);
        rows.push({ pid: Number(entry), ppid, pgid, sess, zombie: fields[0] === "Z" });
      } catch {
        // It has ended.
      }
    }
    return rows;
  }
  // eslint-disable-next-line local/no-sync-child-process -- In the target, not the kernel; and the snapshot must be taken before anything here lets bash go on.
  const ps = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid=,pgid=,sess=,stat="], { encoding: "utf8" });
  return parseTable(ps.stdout ?? "");
}

/**
 * The processes of the step whose bash is `root`, a session leader: its
 * descendants, and on Linux its session (macOS gives no session here). They
 * are in bash's group or in one of their own (`timeout`, `set -m`). `add`
 * takes in what a process table shows; `groups` are theirs. Exported, with
 * the table and the signalling as arguments, for tests.
 */
export function stepProcesses(root, table = processTable, kill = killGroup) {
  const found = new Set([root]);
  const groups = new Set([root]);
  // Set once nothing has bash's number, which may then be another's.
  let gone = false;
  const grow = (rows) => {
    for (let more = true; more;) {
      more = false;
      for (const row of rows) {
        if (found.has(row.pid) || !((!gone && row.sess === root) || found.has(row.ppid) || (row.pgid !== root && groups.has(row.pgid)))) continue;
        found.add(row.pid);
        more = true;
      }
    }
  };
  function add(rows) {
    if (rows.length === 0) return;
    // The number of one that has ended may be another process's by now.
    const pids = new Set(rows.map((r) => r.pid));
    for (const pid of found) {
      if (!pids.has(pid)) found.delete(pid);
    }
    // So may a group none of them is in any more. Bash's own is not while
    // it has members, though bash has ended.
    gone ||= !rows.some((r) => r.pid === root || r.pgid === root || r.sess === root);
    for (const group of groups) {
      if (group === root ? gone : !rows.some((r) => r.pgid === group && found.has(r.pid))) groups.delete(group);
    }
    grow(rows);
    // Never this process's group: the step's are in a session of their own.
    for (const row of rows) {
      if (found.has(row.pid) && row.pgid > 1) groups.add(row.pgid);
    }
  }
  /** Signals the groups; false when none has anyone left. */
  function signal(name) {
    add(table());
    let any = false;
    for (const group of groups) any = kill(group, name) || any;
    return any;
  }
  /** Whether any of them is still running. */
  function alive() {
    // Asks the kernel first; a group of zombies answers too.
    if (![...groups].some((group) => kill(group, 0))) return false;
    const rows = table();
    add(rows);
    return rows.some((r) => groups.has(r.pgid) && !r.zombie);
  }
  return { groups, add, signal, alive };
}

/** The first `name` that can be run, on PATH and then in `more`. */
function findProgram(name, more = []) {
  for (const dir of [...(process.env.PATH ?? "").split(delimiter), ...more]) {
    // Absolute: a step is spawned in the session's directory.
    const path = absolute(dir || ".", name);
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {
      // Not in this one.
    }
  }
  return null;
}

function canEnter(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** What the kernel started this process with: its own, for TypeScript cells. */
const { FORCE_COLOR } = process.env;

/**
 * process.env as bash should have it: none of the kernel's own, and no
 * shell options, which don't carry over (and which -p, on the bash that
 * starts the step's, would add `privileged` to).
 */
function currentEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || name === "SHELLOPTS" || name === "BASHOPTS" || name.startsWith("CDPK_")) continue;
    if (name !== "FORCE_COLOR" || value !== FORCE_COLOR) env[name] = value;
  }
  return env;
}

const quote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;
// What bash is given and gives back is kept byte for byte, one character for
// each (latin1), so a value that isn't UTF-8 survives.
const bytes = (text) => Buffer.from(text, "utf8").toString("latin1");
const text = (binary) => Buffer.from(binary, "latin1").toString("utf8");
const declaration = (name, value) => `declare -x ${name}=${quote(bytes(value))}`;
const settable = (name) => IDENTIFIER.test(name) && !managed(name);
/** Whether a `declare -p` line says it has the attribute. */
const has = (line, attribute) => new RegExp(`^declare -[A-Za-z]*${attribute}`).test(line ?? "");

/** What a dump holds (see DUMP); null unless it is whole. */
function parseState(dump) {
  const fields = dump.split("\0");
  if (fields.pop() !== "" || fields.pop() !== "ok" || fields.pop() !== "") return null;
  const [path, procs, mode] = fields;
  if (mode === undefined) return null;
  const vars = new Map();
  let at = 3;
  for (; at < fields.length && fields[at] !== ""; at += 2) {
    // macOS's bash also lists what it inherited under a name it can't declare.
    if (IDENTIFIER.test(fields[at])) vars.set(fields[at], fields[at + 1]);
  }
  if (fields[at] !== "") return null;
  // An empty one is a function bash couldn't print; kept, it would end the list early.
  return { cwd: text(path), procs, partial: mode === "partial", vars, functions: fields.slice(at + 1).filter(Boolean) };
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
      throw new SyntaxError(`The output isn't JSON. For plain text, use lines() or stdout. (${err.message})`);
    }
  }

  lines() {
    return lines(this.stdout);
  }

  toString() {
    return this.stdout;
  }

  // Shown by a cell, the methods too, which inspect leaves out (#665).
  [Symbol.for("Jupyter.display")]() {
    return { "text/plain": `${inspect(this, { colors: true, depth: 4 })}\n\x1b[2mAlso json(), which parses stdout, and lines(), which splits it.\x1b[22m` };
  }
}

const tick = (ms = TICK_MS) => new Promise((resolve) => setTimeout(resolve, ms));
const exited = (child) => child.exitCode !== null || child.signalCode !== null;
/** Its cell was interrupted, or a waiting one's interrupt ended it. */
const isInterrupted = (step) => step.interrupt.aborted || step.ended === true;

/** What an interrupted step rejects with. */
function interruption(step) {
  if (step.interrupt.aborted) return step.interrupt.reason;
  // Ended by another cell's interrupt. Nothing may be awaiting it, which is
  // no error to report.
  const reason = new DOMException("Execution interrupted", "AbortError");
  quietRejections.add(reason);
  return reason;
}

/**
 * A shell session. `signal` gives the AbortSignal of what starts a step,
 * which ends it: ganymede.signal. `maxOutput` and `reaper` are for tests.
 */
export function createShell({ signal, maxOutput = MAX_OUTPUT, reaper: tell = tellReaper }) {
  /** The last saved state, with the process.env it was made with (`baseline`). */
  let state = null;
  // The steps asked for, in order. An interrupt can stop this code anywhere,
  // with no `finally` (Runtime.terminateExecution on Node and Deno), so
  // nothing waits on a promise or a callback of an earlier step: a later one
  // looks, on a timer, at what is recorded here.
  const steps = [];

  async function run(script, { show = false, env = {}, collect = true } = {}) {
    if (typeof script !== "string") throw new TypeError("ganymede.sh: the script must be a string");
    if (script.includes("\0")) throw new ShellCellError("The script has a NUL character, which bash can't take.");
    const callEnv = {};
    for (const [name, value] of Object.entries(env)) {
      // Passed on as it is (see restore), so `{ ...process.env }` works.
      if (!IDENTIFIER.test(name) && value !== undefined && process.env[name] === value) continue;
      if (!IDENTIFIER.test(name)) throw new TypeError(`ganymede.sh: ${JSON.stringify(name)} can't be set as an environment variable`);
      if (managed(name)) continue;
      callEnv[name] = value;
      if (value !== undefined && String(value).includes("\0")) {
        throw new ShellCellError(`env: the value of ${name} has a NUL character, which bash can't take.`);
      }
    }
    const shown = typeof show === "boolean" ? { stdout: show, stderr: show } : show;
    const interrupt = signal();
    if (interrupt.aborted) throw interrupt.reason;
    // Recorded, and listening, before anything is started. `beat` counts
    // the looks this step takes at its output, a sign that it is still there.
    const step = { interrupt, beat: 0, sent: false, done: false };
    const abort = () => onInterrupt(step);
    steps.push(step);
    interrupt.addEventListener("abort", abort, { once: true });
    try {
      await turn(step);
      return await execute(step, script, shown, callEnv, collect);
    } finally {
      // An interrupted one stays, for the next to wait for its processes.
      if (!isInterrupted(step)) step.done = true;
      interrupt.removeEventListener("abort", abort);
    }
  }

  /** Waits until every step ahead is over. An interrupt ends the wait at once. */
  async function turn(step) {
    let head;
    let beat;
    let quiet;
    for (;;) {
      if (step.interrupt.aborted) throw step.interrupt.reason;
      if (steps[0] === step) return;
      const first = steps[0];
      // While a script runs there is no sign to look for.
      const running = first.sent && !exited(first.child);
      quiet = !running && first === head && first.beat === beat ? quiet + 1 : 0;
      head = first;
      beat = first.beat;
      if (isOver(first, quiet >= DEAD_TICKS)) {
        steps.shift();
        continue;
      }
      await tick(isInterrupted(first) ? WAIT_MS : TICK_MS);
    }
  }

  /** Whether nothing need wait for this step. `dead`: its code shows no sign of life. */
  function isOver(step, dead) {
    if (step.done) return true;
    const { child } = step;
    if (isInterrupted(step)) {
      if (child === undefined) return true;
      end(step);
      return !step.processes.alive();
    }
    // Stopped by an interrupt meant for something else. A script that was
    // sent runs on, and is waited for.
    if (!dead || (step.sent && !exited(child))) return false;
    child?.kill("SIGKILL");
    return true;
  }

  /**
   * An interrupt of `step`'s cell. One that is waiting may be waiting for a
   * step nothing awaits, so that no interrupt of its own is coming: that one
   * is interrupted, or, if it already was, its processes are ended.
   */
  function onInterrupt(step) {
    if (step.done) return;
    if (step.child !== undefined) return end(step);
    for (const ahead of steps.slice(0, Math.max(0, steps.indexOf(step)))) {
      if (ahead.done || ahead.child === undefined || ahead.interrupt === step.interrupt) continue;
      if (ahead.ended) terminate(ahead);
      else end(ahead);
    }
  }

  /**
   * Interrupts a step: bash ends at once, so nothing after the running
   * command runs, whatever that command does with SIGINT; the rest of its
   * processes, found while bash is there to be their parent, get SIGINT and
   * the time they take.
   */
  function end(step) {
    const { child, processes } = step;
    if (step.ended || child === undefined || child.pid === undefined) return;
    processes.add(parseTable(parseState(step.out.state)?.procs ?? ""));
    processes.add(processTable());
    child.kill("SIGKILL");
    processes.signal("SIGINT");
    watch(step);
    step.ended = true;
    setTimeout(() => {
      if (processes.alive()) process.stderr.write(STILL_RUNNING);
    }, REPORT_MS).unref?.();
  }

  function terminate({ processes }) {
    processes.signal("SIGTERM");
    setTimeout(() => processes.signal("SIGKILL"), KILL_MS).unref?.();
  }

  /** The fields that put the session back (see WRAPPER), and the environment a step is spawned with. */
  function restore(env, callEnv, cwd) {
    const names = [...(state?.vars.keys() ?? Object.keys(env))].filter((name) => IDENTIFIER.test(name));
    const changes = [`__cdpk_names=${quote(bytes(names.join("\n")))}`];
    const change = (name, value) => {
      const before = state?.vars.get(name);
      // Unset first: an array or integer variable would take only part of it.
      changes.push(`builtin unset ${has(before, "n") ? "-n" : "-v"} ${name}`);
      if (value !== undefined) changes.push(`builtin export ${name}=${quote(bytes(value))}`);
    };
    if (state !== null) {
      // What a TypeScript cell changed on process.env since the state was saved.
      for (const name of new Set([...Object.keys(state.baseline), ...Object.keys(env)])) {
        if (state.baseline[name] === env[name] || !settable(name)) continue;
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
      // `undefined` is unset, as in the env spawn takes.
      change(name, value === undefined ? undefined : String(value));
    }
    const fields = [state === null ? "" : [...state.vars.values()].join("\n"), ...(state?.functions ?? []), "", changes.join("\n")];
    // The dump holds the exports, so bash starts with none but PWD, which
    // makes it keep the path as it was spelled, through a link or not. A
    // name bash can't declare is in no dump, and is passed every time.
    const others = Object.fromEntries(Object.entries(env).filter(([name]) => !IDENTIFIER.test(name)));
    return { fields, spawnEnv: state === null ? env : { ...others, PWD: cwd } };
  }

  /** Saves a step's state, without the variables given to that call only. */
  function save(next, env, callEnv) {
    /** What `name` was as the step started, before the call's env. */
    const earlier = (name) => {
      const line = state?.vars.get(name);
      if (state !== null && (managed(name) || has(line, "r") || state.baseline[name] === env[name])) return line;
      return env[name] === undefined ? undefined : declaration(name, env[name]);
    };
    let baseline = env;
    if (next.partial) {
      // `exit` in a function, on a bash that can't see past its locals: the
      // variables stay as they were, and so does what they were made with.
      next.vars = new Map(state?.vars ?? Object.keys(env).filter(settable).map((name) => [name, earlier(name)]));
      baseline = state?.baseline ?? env;
    }
    for (const [name, line] of next.vars) {
      if (line !== "") continue;
      if (earlier(name) === undefined) next.vars.delete(name);
      else next.vars.set(name, earlier(name));
    }
    for (const name of Object.keys(callEnv)) {
      const before = earlier(name);
      if (before === undefined) next.vars.delete(name);
      else next.vars.set(name, before);
    }
    next.baseline = baseline;
    state = next;
  }

  /** Has each of the step's groups ended with this process, while it has members. */
  function watch(step) {
    for (const group of step.processes.groups) {
      if (step.watched.has(group)) continue;
      step.watched.add(group);
      tell(`+${group}`);
      forgetWhenEmpty(group, group === step.child.pid);
    }
  }

  /**
   * Forgets the group once it is empty, so its number isn't killed when
   * reused; with `root`, bash's too.
   */
  function forgetWhenEmpty(group, root) {
    if (!killGroup(group, 0)) {
      tell(`-${group}`);
      if (root) tell(`x${group}`);
      return;
    }
    setTimeout(() => forgetWhenEmpty(group, root), 1_000).unref?.();
  }

  async function execute(step, script, show, callEnv, collect) {
    const bash = findProgram("bash");
    if (bash === null) throw new ShellCellError("bash isn't installed, or isn't on PATH");
    const cat = findProgram("cat", ["/bin", "/usr/bin"]);
    if (cat === null) throw new ShellCellError("cat isn't installed, or isn't on PATH, in /bin or in /usr/bin");
    const env = currentEnv();
    let cwd = state?.cwd ?? process.cwd();
    if (!canEnter(cwd)) {
      const gone = cwd;
      cwd = process.cwd();
      process.stderr.write(`The shell's working directory, ${gone}, is gone; running in ${cwd}.\n`);
    }
    const restored = restore(env, callEnv, cwd);
    const stdio = Array(STATE_IN + 1).fill("ignore");
    for (const fd of [1, 2, STATE_OUT, STATE_IN]) stdio[fd] = "pipe";
    const started = Date.now();
    // Bash waits for its input, so an interrupt that stops this code before
    // it is sent, even inside spawn, leaves nothing running the script.
    const child = spawn(bash, ["-p", "-c", LAUNCH, bash, WRAPPER, cat], { cwd, env: restored.spawnEnv, detached: true, stdio });
    const pipes = { stdout: child.stdio[1], stderr: child.stdio[2], state: child.stdio[STATE_OUT] };
    const input = child.stdio[STATE_IN];
    const out = { stdout: "", stderr: "", state: "" };
    Object.assign(step, { out, processes: stepProcesses(child.pid), watched: new Set(), child });
    /** @type {Error | undefined} */
    let failed;
    child.once("error", (err) => (failed = err));
    if (child.pid !== undefined) {
      watch(step);
      tell(`r${child.pid}`);
    }
    const size = { stdout: 0, stderr: 0, state: 0 };
    const limit = { stdout: maxOutput, stderr: maxOutput, state: MAX_OUTPUT };
    let collecting = true;
    let over = false;
    let received = 0;
    const open = new Set();
    for (const [name, pipe] of Object.entries(pipes)) {
      if (!pipe) continue;
      const kept = name === "state" || collect;
      open.add(name);
      pipe.on("error", ignore);
      pipe.setEncoding(name === "state" ? "latin1" : "utf8");
      // Read to the end, even after the step: a background process must not
      // find its pipe full or closed.
      pipe.on("data", (chunk) => {
        received++;
        if (name !== "state" && show[name]) process[name].write(chunk);
        if (!collecting || !kept || size[name] > limit[name]) return;
        size[name] += name === "state" ? chunk.length : Buffer.byteLength(chunk);
        if (size[name] <= limit[name]) {
          out[name] += chunk;
        } else {
          out[name] = "";
          over ||= name !== "state";
        }
      });
      pipe.once("close", () => open.delete(name));
    }
    input?.on("error", ignore);
    if (step.interrupt.aborted) {
      // Interrupted before there was a bash for the listener to end.
      end(step);
    } else if (input) {
      input.end(Buffer.from([...restored.fields, bytes(script), "ok", ""].join("\0"), "latin1"));
      step.sent = true;
    }

    try {
      // Bash's exit (or an interrupt), with no timer running meanwhile: the
      // next code to run is where Node and Deno stop us on interrupt, and
      // stopping inside a timer's can end the process.
      await new Promise((resolve) => {
        if (exited(child)) return resolve();
        child.once("exit", resolve);
        child.once("error", resolve);
        step.interrupt.addEventListener("abort", resolve, { once: true });
      });
      // Then its output. What is collected is all of it, to the
      // end of the pipes, as `$(...)` has it; a plain cell, which collects
      // nothing, ends once they are quiet.
      let seen = 0;
      let quiet = 0;
      for (let ticks = 0; ; step.beat++) {
        if (isInterrupted(step)) throw interruption(step);
        if (failed) throw failed;
        if (exited(child)) {
          quiet = received === seen ? quiet + 1 : 0;
          seen = received;
          const settled = quiet >= QUIET_TICKS;
          if (collect) {
            if (!open.has("stdout") && !open.has("stderr") && (!open.has("state") || settled)) break;
          } else if (open.size === 0 || settled || ++ticks >= MAX_TICKS) {
            break;
          }
        }
        await tick(quiet >= QUIET_TICKS ? WAIT_MS : TICK_MS);
      }
      collecting = false;
      if (out.state === UNREAD) throw new ShellCellError(NOT_RUN);
      const next = parseState(out.state);
      // What still runs in the background. The dump lists the processes if
      // there may be any; after `exec`, or with the script's own EXIT trap,
      // only what Linux still has in bash's session is found.
      if (next === null || next.procs !== "") {
        step.processes.add(parseTable(next?.procs ?? ""));
        // Again now: what was listed may only since have left bash's group,
        // as `timeout` does once it has started.
        step.processes.add(processTable());
        watch(step);
      }
      // With no dump, the state stays as it was.
      if (next !== null) save(next, env, callEnv);
      if (over) throw new ShellCellError(TOO_MUCH_OUTPUT);
      const status = { code: child.exitCode, signal: child.signalCode };
      return new ShellResult({ ...status, stdout: out.stdout, stderr: out.stderr, ms: Date.now() - started });
    } finally {
      collecting = false;
      pipes.state?.destroy();
      // What still runs in the background keeps this process alive no longer.
      if (child.pid !== undefined) child.unref(); // Deno throws without one.
      for (const pipe of Object.values(pipes)) pipe?.unref?.();
      // What is left of a finished step is registered by group; bash's
      // number may be another process's before long.
      if (!isInterrupted(step) && child.pid !== undefined) tell(`x${child.pid}`);
    }
  }

  return { run };
}
