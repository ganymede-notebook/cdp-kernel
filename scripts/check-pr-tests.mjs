// A pull request that changes code changes a test too, or says why not (#620).
// Reads the diff HEAD^1..HEAD of the repository it runs in (a pull request's
// merge commit), and the description, title and author from BODY, TITLE and
// AUTHOR. Run by .github/workflows/pr-issue.yml.
import { execFileSync } from "node:child_process";

const CODE = /^(src|runtime|scripts)\//;
const TEST = /^test\//;
// A release's title, not any title that starts with the word.
const RELEASE = /^Release v?\d+\.\d+/;

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

/** Each changed file: its status letter and paths (two for a rename or copy). */
function changedFiles() {
  const fields = git("diff", "--name-status", "-M", "-z", "HEAD^1", "HEAD").split("\0").filter(Boolean);
  const files = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++][0];
    const paths = fields.slice(i, (i += status === "R" || status === "C" ? 2 : 1));
    files.push({ status, paths });
  }
  return files;
}

/** Not blank, and not only a comment. */
function isCode(line, path) {
  const text = line.trim();
  if (text === "") return false;
  if (/\.(sh|py|ya?ml)$/.test(path)) return !text.startsWith("#");
  if (text.startsWith("//")) return false;
  // A block comment's opening, middle and closing lines; code after the
  // closing "*/" still counts.
  if (/^(\/\*|\*(\s|\/|$))/.test(text)) return !/^(\/?\*)(?:(?!\*\/).)*(\*\/)?$/.test(text);
  return true;
}

function changesCode({ status, paths }) {
  // Moving a module is a change to it, edited or not.
  if (status === "R") return true;
  const path = paths.at(-1);
  const lines = git("diff", "-U0", "--no-color", "--no-ext-diff", "HEAD^1", "HEAD", "--", `:(literal)${path}`).split("\n");
  const first = lines.findIndex((line) => line.startsWith("@@"));
  if (first === -1) return false;
  return lines.slice(first).some((line) => /^[+-]/.test(line) && isCode(line.slice(1), path));
}

/** The reason on a "No test:" line outside HTML comments, or "". */
function reasonGiven(body) {
  const visible = body.replace(/<!--[\s\S]*?(-->|$)/g, "");
  for (const line of visible.split("\n")) {
    const match = /^\s*No test:(.*)$/i.exec(line.trimEnd());
    if (match && match[1].trim().length >= 10) return match[1].trim();
  }
  return "";
}

function main({ BODY = "", TITLE = "", AUTHOR = "" }) {
  if (AUTHOR === "dependabot[bot]" || RELEASE.test(TITLE)) {
    console.log("Exempt: a Dependabot or release pull request.");
    return 0;
  }
  const files = changedFiles();
  if (files.some(({ status, paths }) => status !== "D" && TEST.test(paths.at(-1)))) {
    console.log("A test changed.");
    return 0;
  }
  const asking = files
    .filter((file) => file.paths.some((path) => CODE.test(path)) && changesCode(file))
    .map(({ paths }) => paths.join(" -> "));
  if (asking.length === 0) {
    console.log("No code line changed under src/, runtime/ or scripts/.");
    return 0;
  }
  const reason = reasonGiven(BODY);
  if (reason !== "") {
    console.log(`No test: ${reason}`);
    return 0;
  }
  console.log(`::error::Code changed with no test. Add or change a test under test/, or put a line "No test: <reason>" (10 characters of reason or more) in the pull request's description.`);
  console.log(`Changed code:\n${asking.map((path) => `  ${path}`).join("\n")}`);
  return 1;
}

process.exitCode = main(process.env);
