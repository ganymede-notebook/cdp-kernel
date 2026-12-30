// Cells in another language, named by their first line: %%bash or %%sh
// (#645) and %%sql (#646). Here: what such a cell says, the TypeScript it
// runs as, and what the language service sees of it. runtime/shell.mjs and
// runtime/sql.mjs run them, on the target.
//
// Pure: the kernel core, which the browser bundles too, imports it.

import { SHELL_UNAVAILABLE, shellOffMessage } from "../runtime/shell-error.mjs";
import { sqlRegions } from "../runtime/sql-text.mjs";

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

export interface SqlStatement {
  /** The statement around its values, one more than there are. */
  strings: string[];
  /** Each value's path, such as `rows[0].id`. */
  values: string[];
}

export interface SqlCell {
  statements: SqlStatement[];
  /** The variable --out names. */
  out?: string;
  /** Why the cell can't be read; it doesn't run. */
  error?: string;
}

export type MagicCell = { kind: "bash"; cell: ShellCell } | { kind: "sql"; cell: SqlCell };

const MAGIC = /^\s*%%(?:bash|sh)\b/;
const SQL_MAGIC = /^\s*%%sql\b/;
const SQL_SUPPORTED = "A %%sql cell takes --out NAME.";
const SQL_VALUES = "%%sql takes ${name} or a path such as ${a.b}; set a variable in a TypeScript cell first.";
const SUPPORTED = "A %%bash cell takes --out NAME and --no-raise-error.";

const NAME = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*$/u;
// Words a `let` can't declare, and the names the kernel's own code goes by.
const RESERVED = new Set(
  ("arguments await break case catch class const continue debugger default delete do else enum eval export extends false finally " +
    "for function if implements import in instanceof interface let new null package private protected public return static super " +
    "switch this throw true try typeof var void while with yield undefined NaN Infinity globalThis ganymede jupyter").split(" "),
);

// A name, then `.name` or `[1]` or `["k"]`: nothing that calls or computes.
const ID = String.raw`[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*`;
const STRING = String.raw`"(?:[^"\\\n\r]|\\.)*"|'(?:[^'\\\n\r]|\\.)*'`;
const PATH = new RegExp(String.raw`^(${ID})(?:\s*\.\s*${ID}|\s*\[\s*(?:\d+|${STRING})\s*\])*$`, "u");
/** Reserved words that are values all the same. */
const VALUE_WORDS = new Set(["undefined", "null", "true", "false", "NaN", "Infinity", "globalThis", "ganymede", "jupyter"]);

function magicLine(code: string, magic: RegExp): { words: string[]; body: string } | null {
  const lines = code.split("\n");
  const at = lines.findIndex((line) => line.trim() !== "");
  const found = at === -1 ? null : magic.exec(lines[at]);
  if (found === null) return null;
  return {
    words: lines[at].slice(found[0].length).split(/\s+/).filter(Boolean),
    body: lines.slice(at + 1).join("\n").replaceAll("\r\n", "\n"),
  };
}

/** --out's variable, or why that word can't name one. */
function outName(name: string | undefined, supported: string): { out: string } | { error: string } {
  if (name === undefined) return { error: `--out needs a variable name. ${supported}` };
  if (!NAME.test(name) || RESERVED.has(name) || name.startsWith("__cdpk")) {
    return { error: `--out can't name a variable ${JSON.stringify(name)}. ${supported}` };
  }
  return { out: name };
}

/** The statements of a %%sql cell's body, those with nothing to run left out. */
function sqlStatements(body: string): { statements: SqlStatement[]; error?: string } {
  const statements: SqlStatement[] = [];
  let strings = [""];
  let values: string[] = [];
  let runs = false;
  let error: string | undefined;
  const add = (text: string) => (strings[strings.length - 1] += text);
  const end = () => {
    if (runs) {
      strings[0] = strings[0].trimStart();
      strings[strings.length - 1] = strings[strings.length - 1].trimEnd();
      statements.push({ strings, values });
    }
    strings = [""];
    values = [];
    runs = false;
  };
  for (const region of sqlRegions(body, { values: true })) {
    const text = body.slice(region.start, region.end);
    if (region.kind === "code") {
      text.split(";").forEach((part, i) => {
        if (i > 0) end();
        add(part);
        if (part.trim() !== "") runs = true;
      });
    } else if (region.kind === "value") {
      const path = body.slice(region.from, region.to).trim();
      const head = region.closed ? PATH.exec(path)?.[1] : undefined;
      if (head === undefined || (RESERVED.has(head) && !VALUE_WORDS.has(head)) || head.startsWith("__cdpk")) {
        error ??= SQL_VALUES;
      } else {
        values.push(path);
        strings.push("");
      }
      runs = true;
    } else {
      // The first ${...}: a pattern would look for its "}" from each "${" (#660).
      const quoted = region.kind === "quoted" ? body.slice(region.from, region.to) : "";
      const open = quoted.indexOf("${");
      const close = open === -1 ? -1 : quoted.indexOf("}", open + 2);
      if (close !== -1) {
        const inside = quoted.slice(open, close + 1);
        error ??= `%%sql: ${inside} is inside quotes, so it would be text and not a value. Take the quotes away.`;
      }
      add(text);
      // A comment that never ends is for DuckDB to report.
      if (region.kind === "quoted" || !region.closed) runs = true;
    }
  }
  end();
  return { statements, error };
}

function parseSqlCell(code: string): SqlCell | null {
  const line = magicLine(code, SQL_MAGIC);
  if (line === null) return null;
  const { statements, error } = sqlStatements(line.body);
  const cell: SqlCell = { statements };
  for (let i = 0; i < line.words.length; i++) {
    if (line.words[i] !== "--out") return { ...cell, error: `Unknown option ${line.words[i]}. ${SQL_SUPPORTED}` };
    const named = outName(line.words[++i], SQL_SUPPORTED);
    if ("error" in named) return { ...cell, error: named.error };
    cell.out = named.out;
  }
  if (error !== undefined) return { ...cell, error };
  // `let t = ...${t}...` would read the new t before it is set.
  const read = statements.some((s) => s.values.some((path) => PATH.exec(path)![1] === cell.out));
  if (read) {
    return { ...cell, error: `--out names ${cell.out}, which the query also takes a value from. Give --out another name.` };
  }
  return cell;
}

/** What the cell is by its first non-blank line, or null for TypeScript. */
export function parseMagicCell(code: string): MagicCell | null {
  const shell = parseShellCell(code);
  if (shell !== null) return { kind: "bash", cell: shell };
  const sql = parseSqlCell(code);
  return sql === null ? null : { kind: "sql", cell: sql };
}

/** The cell as a shell cell, or null if its first non-blank line isn't %%bash or %%sh. */
export function parseShellCell(code: string): ShellCell | null {
  const line = magicLine(code, MAGIC);
  if (line === null) return null;
  const { words } = line;
  const cell: ShellCell = { body: line.body, raise: true };
  for (let i = 0; i < words.length; i++) {
    if (words[i] === "--no-raise-error") {
      cell.raise = false;
    } else if (words[i] === "--out") {
      const named = outName(words[++i], SUPPORTED);
      if ("error" in named) return { ...cell, error: named.error };
      cell.out = named.out;
    } else {
      return { ...cell, error: `Unknown option ${words[i]}. ${SUPPORTED}` };
    }
  }
  return cell;
}

/** Why the cell can't run at all, as its error, or null. */
export function cellRefusal(magic: MagicCell, shellCells: ShellCells, runtime: string): { ename: string; evalue: string } | null {
  if (magic.kind === "sql") return magic.cell.error === undefined ? null : { ename: "SqlCellError", evalue: magic.cell.error };
  const evalue = shellCells === "off" ? shellOffMessage(runtime) : shellCells === "unavailable" ? SHELL_UNAVAILABLE : magic.cell.error;
  return evalue === undefined ? null : { ename: "ShellCellError", evalue };
}

/**
 * The TypeScript a shell cell runs as. It has no value to show; --out's
 * variable is declared as a cell's `let` is, and set before a failure throws.
 */
function shellCellSource(cell: ShellCell): string {
  const run = `await __cdpk.shellCell(${JSON.stringify({ script: cell.body, out: cell.out !== undefined })})`;
  if (cell.out === undefined) return cell.raise ? `__cdpk.shellCheck(${run});` : `void (${run});`;
  return `let ${cell.out} = ${run};${cell.raise ? `\n__cdpk.shellCheck(${cell.out});` : ""}`;
}

/**
 * The TypeScript a %%sql cell runs as: the values are read in the cell's
 * scope, all before the first statement runs, and go to the target beside
 * the SQL, never into it. Its value is the last statement's result.
 */
function sqlCellSource(cell: SqlCell): string {
  if (cell.statements.length === 0) return "";
  const statements = cell.statements.map((s) => `{ strings: ${JSON.stringify(s.strings)}, values: [${s.values.join(", ")}] }`);
  const run = `await __cdpk.sqlCell([${statements.join(", ")}]);`;
  return cell.out === undefined ? run : `let ${cell.out} = ${run}`;
}

/** The TypeScript the cell runs as. */
export function cellSource(magic: MagicCell): string {
  return magic.kind === "bash" ? shellCellSource(magic.cell) : sqlCellSource(magic.cell);
}

/**
 * What the language service is given for a cell. Bash and SQL are not
 * TypeScript: it gets the variable --out declares and, for SQL, the values
 * the query reads, so that a rename sees it reaches into the cell.
 */
export function languageCode(code: string): string {
  const magic = parseMagicCell(code);
  if (magic === null) return code;
  const { cell } = magic;
  const lines: string[] = [];
  if (magic.kind === "sql") {
    const values = magic.cell.statements.flatMap((s) => s.values);
    if (values.length > 0) lines.push(`void [${values.join(", ")}];`);
  }
  if (cell.out !== undefined && cell.error === undefined && (magic.kind === "bash" || magic.cell.statements.length > 0)) {
    lines.push(`let ${cell.out} = await ${magic.kind === "bash" ? 'ganymede.sh("")' : 'ganymede.sql.query("")'};`);
  }
  return lines.join("\n");
}

/** is_complete_request for a shell cell: it ends with a blank line, as in IPython. */
export function shellCellIsComplete(code: string): { status: "complete" } | { status: "incomplete"; indent: string } {
  return /\n[ \t\r]*$/.test(code) ? { status: "complete" } : { status: "incomplete", indent: "" };
}

/** is_complete_request: as a shell cell, and SQL also ends with `;`. */
export function cellIsComplete(magic: MagicCell, code: string): { status: "complete" } | { status: "incomplete"; indent: string } {
  return magic.kind === "sql" && /;[ \t\r]*$/.test(code) ? { status: "complete" } : shellCellIsComplete(code);
}
