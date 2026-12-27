// Rules for .github/workflows that actionlint doesn't have (#620). A small
// line-based reader of the YAML, not a parser.
//
//   node scripts/check-workflows.mjs [directory]
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The lines that are YAML: no comments, and nothing inside a `|` or `>` block. */
function* yamlLines(text) {
  let block = null; // indentation of the line that opened a block scalar
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trimEnd();
    const indent = line.length - line.trimStart().length;
    if (block !== null) {
      if (line === "" || indent > block) continue;
      block = null;
    }
    const bare = line.replace(/(^|\s)#.*$/, "").trimEnd();
    if (bare === "") continue;
    const opener = /^(\s*(?:-\s+)*)[^\s].*?:\s+[|>][-+0-9]*$/.exec(bare);
    if (opener) block = opener[1].length;
    yield { number: index + 1, indent, line: bare };
  }
}

/** What's wrong in one workflow, as "line: message" strings. */
function problems(text) {
  const found = [];
  let permissions = false; // a workflow-level key was seen
  let inPermissions = false;
  for (const { number, indent, line } of yamlLines(text)) {
    const top = /^["']?permissions["']?\s*:\s*(.*)$/.exec(line);
    if (top) {
      permissions = true;
      inPermissions = top[1] === "";
      // A value that goes on to the next lines, or an alias, isn't followed.
      if (!/^(|\{.*\}|(["']?)(read|write)-all\2)$/.test(top[1])) {
        found.push(`${number}: can't read these permissions; write them as a block, one scope per line`);
      }
    } else if (indent === 0) {
      inPermissions = false;
    }
    const granted = top ? top[1] : inPermissions ? line : "";
    if (/\bwrite(-all)?\b/.test(granted)) {
      found.push(`${number}: a workflow-level permission grants write; grant it on the one job that needs it, so no other job's step can use it`);
    }
    if (/(?:^\s*(?:-\s+)?|[{,]\s*)["']?uses["']?\s*:$/.test(line)) {
      found.push(`${number}: put the action on the line of its uses:, so its pin can be checked`);
    }
    const uses = /(?:^\s*(?:-\s+)?|[{,]\s*)["']?uses["']?\s*:\s*["']?([^\s"',}]+)/.exec(line);
    if (uses && !uses[1].startsWith("./") && !/(@[0-9a-f]{40}|^docker:\/\/.+@sha256:[0-9a-f]{64})$/.test(uses[1])) {
      found.push(`${number}: ${uses[1]} isn't pinned to a commit; use @<40-character SHA> # <version>, since a tag can be moved`);
    }
  }
  if (!permissions) found.push("1: no workflow-level permissions, so jobs get the repository's default; add e.g. `permissions: {}` or `contents: read`");
  return found;
}

if (process.argv[1] === import.meta.filename) {
  const dir = process.argv[2] ?? join(import.meta.dirname, "..", ".github", "workflows");
  const files = readdirSync(dir).filter((name) => /\.ya?ml$/.test(name));
  if (files.length === 0) throw new Error(`no workflows in ${dir}`);
  for (const name of files) {
    for (const problem of problems(readFileSync(join(dir, name), "utf8"))) {
      console.log(`${join(dir, name)}:${problem}`);
      process.exitCode = 1;
    }
  }
}
