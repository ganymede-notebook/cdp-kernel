// Shell cells (#645): a cell whose first line is %%bash or %%sh holds bash.
// Here: what such a cell says, the TypeScript it runs as, and what the
// language service sees of it. runtime/shell.mjs runs it, on the target.
//
// Pure: the kernel core, which the browser bundles too, imports it.

import { SHELL_UNAVAILABLE, shellOffMessage } from "../runtime/shell-error.mjs";

/** Whether a kernel's cells can run shell commands, and if not, why. */
export type ShellCells = "on" | "off" | "unavailable";

export interface ShellCell {
  body: string;
  /** The variable --out names. */
  out?: string;
  /** Fail the cell on a nonzero exit; false with --no-raise-error. */
  raise: boolean;
  /** Why the first line can't be read; the cell doesn't run. */
  error?: string;
}

const MAGIC = /^\s*%%(?:bash|sh)\b/;
const SUPPORTED = "A %%bash cell takes --out NAME and --no-raise-error.";

const NAME = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*$/u;
// Words a `let` can't declare, and the names the kernel's own code goes by.
const RESERVED = new Set(
  ("arguments await break case catch class const continue debugger default delete do else enum eval export extends false finally " +
    "for function if implements import in instanceof interface let new null package private protected public return static super " +
    "switch this throw true try typeof var void while with yield undefined NaN Infinity globalThis ganymede jupyter").split(" "),
);

/** The cell as a shell cell, or null if its first non-blank line isn't %%bash or %%sh. */
export function parseShellCell(code: string): ShellCell | null {
  const lines = code.split("\n");
  const at = lines.findIndex((line) => line.trim() !== "");
  const magic = at === -1 ? null : MAGIC.exec(lines[at]);
  if (magic === null) return null;
  const cell: ShellCell = { body: lines.slice(at + 1).join("\n").replaceAll("\r\n", "\n"), raise: true };
  const words = lines[at].slice(magic[0].length).split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    if (words[i] === "--no-raise-error") {
      cell.raise = false;
    } else if (words[i] === "--out") {
      const name = words[++i];
      if (name === undefined) return { ...cell, error: `--out needs a variable name. ${SUPPORTED}` };
      if (!NAME.test(name) || RESERVED.has(name) || name.startsWith("__cdpk")) {
        return { ...cell, error: `--out can't name a variable ${JSON.stringify(name)}. ${SUPPORTED}` };
      }
      cell.out = name;
    } else {
      return { ...cell, error: `Unknown option ${words[i]}. ${SUPPORTED}` };
    }
  }
  return cell;
}

/** Why a shell cell can't run, or null. */
export function shellRefusal(cell: ShellCell, shellCells: ShellCells, runtime: string): string | null {
  if (shellCells === "off") return shellOffMessage(runtime);
  if (shellCells === "unavailable") return SHELL_UNAVAILABLE;
  return cell.error ?? null;
}

/**
 * The TypeScript a shell cell runs as. It has no value to show; --out's
 * variable is declared as a cell's `let` is, and set before a failure throws.
 */
export function shellCellSource(cell: ShellCell): string {
  const run = `await __cdpk.shellCell(${JSON.stringify({ script: cell.body, out: cell.out !== undefined })})`;
  if (cell.out === undefined) return cell.raise ? `__cdpk.shellCheck(${run});` : `void (${run});`;
  return `let ${cell.out} = ${run};${cell.raise ? `\n__cdpk.shellCheck(${cell.out});` : ""}`;
}

/**
 * What the language service is given for a cell: for a shell cell, only the
 * variable --out declares; its bash is not TypeScript.
 */
export function languageCode(code: string): string {
  const cell = parseShellCell(code);
  if (cell === null) return code;
  return cell.out !== undefined && cell.error === undefined ? `let ${cell.out} = await ganymede.sh("");` : "";
}

/** is_complete_request for a shell cell: it ends with a blank line, as in IPython. */
export function shellCellIsComplete(code: string): { status: "complete" } | { status: "incomplete"; indent: string } {
  return /\n[ \t\r]*$/.test(code) ? { status: "complete" } : { status: "incomplete", indent: "" };
}
