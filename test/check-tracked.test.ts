// scripts/check-tracked.mjs (#620), run in a throwaway repository.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const script = join(import.meta.dirname, "..", "scripts", "check-tracked.mjs");

/** The check, on a repository that tracks `paths`, ignored or not. */
function check(t: TestContext, paths: string[], gitignore = "") {
  const dir = mkdtempSync(join(tmpdir(), "check-tracked-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, ".gitignore"), gitignore);
  for (const path of paths) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), "x\n");
  }
  execFileSync("git", ["add", "-f", "-A"], { cwd: dir });
  const r = spawnSync(process.execPath, [script], { cwd: dir, encoding: "utf8" });
  assert.equal(r.stderr, "");
  return { status: r.status, out: r.stdout };
}

test("source files and the known dot-directories pass", (t) => {
  const paths = ["src/a.ts", ".github/workflows/ci.yml", ".devcontainer/devcontainer.json", "docs/.vitepress/config.mts", ".npmrc", "src/cache.ts"];
  assert.deepEqual(check(t, paths), { status: 0, out: "" });
});

test("what looks generated fails with nothing ignoring it", (t) => {
  for (const path of [
    // Both were committed once.
    ".wrangler/cache/cf.json",
    "test/__pycache__/e2e.cpython-313.pyc",
    "a/.cache/x",
    "cache/x",
    "dist/main.js",
    "node_modules/a/index.js",
    "x.pyc",
    "ganymede-notebook-cdp-kernel-1.0.0.tgz",
    "npm-debug.log",
  ]) {
    const r = check(t, [path]);
    assert.equal(r.status, 1, path);
    assert.ok(r.out.includes(path), path);
  }
});

test("a tracked file that .gitignore covers fails", (t) => {
  const r = check(t, ["notes/local.txt"], "*.txt\n");
  assert.equal(r.status, 1);
  assert.match(r.out, /tracked but ignored[^]*notes\/local\.txt/);
});

test("the repository's own tracked files pass", () => {
  const r = spawnSync(process.execPath, [script], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
