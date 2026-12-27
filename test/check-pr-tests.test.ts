// scripts/check-pr-tests.mjs (#620), run on the last commit of a throwaway
// repository.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const script = join(import.meta.dirname, "..", "scripts", "check-pr-tests.mjs");

type Files = Record<string, string | null>;

/** A repository with `before` committed, then `after` (null deletes a file). */
function repo(t: TestContext, before: Files, after: Files): string {
  const dir = mkdtempSync(join(tmpdir(), "check-pr-tests-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
  git("init", "-q");
  for (const files of [before, after]) {
    for (const [path, content] of Object.entries(files)) {
      const file = join(dir, path);
      if (content === null) {
        rmSync(file);
        continue;
      }
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "c");
  }
  return dir;
}

function check(dir: string, env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [script], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
  assert.equal(r.stderr, "");
  return { status: r.status, out: r.stdout };
}

const BASE: Files = { "src/a.ts": "export const a = 1;\n", "test/a.test.ts": "// a\n" };
const CHANGE: Files = { "src/a.ts": "export const a = 2;\n" };

test("code with no test fails, naming the file and the way out", (t) => {
  const r = check(repo(t, BASE, CHANGE));
  assert.equal(r.status, 1);
  assert.match(r.out, /src\/a\.ts/);
  assert.match(r.out, /No test: <reason>/);
});

test("runtime/ and scripts/ count as code too", (t) => {
  const r = check(repo(t, BASE, { "runtime/b.mjs": "export const b = 1;\n", "scripts/c.sh": "echo c\n" }));
  assert.equal(r.status, 1);
  assert.match(r.out, /runtime\/b\.mjs/);
  assert.match(r.out, /scripts\/c\.sh/);
});

test("a changed or added test passes", (t) => {
  assert.equal(check(repo(t, BASE, { ...CHANGE, "test/a.test.ts": "// b\n" })).status, 0);
  assert.equal(check(repo(t, BASE, { ...CHANGE, "test/new.test.ts": "// n\n" })).status, 0);
});

test("deleting a test doesn't count", (t) => {
  assert.equal(check(repo(t, BASE, { ...CHANGE, "test/a.test.ts": null })).status, 1);
});

test("comments and blank lines aren't code", (t) => {
  const after = { "src/a.ts": "// Why.\n\n/** Doc.\n * More.\n */\n/* one */\nexport const a = 1;\n", "scripts/c.sh": "# c\n" };
  assert.equal(check(repo(t, BASE, after)).status, 0);
});

test("code after a block comment on its line is code", (t) => {
  assert.equal(check(repo(t, BASE, { "src/a.ts": "export const a = 1;\n/* c */ a.toFixed();\n" })).status, 1);
});

test("a removed code line counts", (t) => {
  assert.equal(check(repo(t, BASE, { "src/a.ts": null })).status, 1);
});

test("a rename counts under both paths", (t) => {
  const out = check(repo(t, BASE, { "src/a.ts": null, "lib/a.ts": "export const a = 1;\n" }));
  assert.equal(out.status, 1);
  assert.match(out.out, /src\/a\.ts -> lib\/a\.ts/);
});

test("a renamed file asks, comments only or not", (t) => {
  const before = { "src/c.ts": "// Only a comment.\n" };
  const r = check(repo(t, before, { "src/c.ts": null, "src/d.ts": "// Only a comment.\n" }));
  assert.equal(r.status, 1);
  assert.match(r.out, /src\/c\.ts -> src\/d\.ts/);
});

// As a glob, "src/[a].ts" would take src/a.ts's diff too.
test("a path with brackets is read literally", (t) => {
  const before = { "src/[a].ts": "// x\n", "src/a.ts": "export const a = 1;\n" };
  const r = check(repo(t, before, { "src/[a].ts": "// y\n", "src/a.ts": "export const a = 2;\n" }));
  assert.equal(r.status, 1);
  assert.match(r.out, /src\/a\.ts/);
  assert.doesNotMatch(r.out, /\[a\]/);
});

test("changes elsewhere need no test", (t) => {
  assert.equal(check(repo(t, BASE, { "README.md": "x\n", "docs/a.md": "y\n" })).status, 0);
});

test("a No test line with a reason passes", (t) => {
  const dir = repo(t, BASE, CHANGE);
  assert.equal(check(dir, { BODY: "Closes #1\r\n\r\nNo test: only a log message.\r\n" }).status, 0);
});

test("a short reason, an inline mention or a commented-out line doesn't", (t) => {
  const dir = repo(t, BASE, CHANGE);
  for (const BODY of [
    "No test: trivial",
    "Say No test: because of reasons",
    "<!--\nNo test: from the template's comment\n-->",
    "<!-- unclosed\nNo test: from the template's comment",
  ]) {
    assert.equal(check(dir, { BODY }).status, 1, BODY);
  }
});

test("Dependabot and release pull requests are exempt", (t) => {
  const dir = repo(t, BASE, CHANGE);
  assert.equal(check(dir, { AUTHOR: "dependabot[bot]" }).status, 0);
  assert.equal(check(dir, { TITLE: "Release 1.2.3" }).status, 0);
  assert.equal(check(dir, { TITLE: "Release v0.21" }).status, 0);
  assert.equal(check(dir, { TITLE: "Fix the Release notes" }).status, 1);
  assert.equal(check(dir, { TITLE: "Release cell results the inspector holds" }).status, 1);
});
