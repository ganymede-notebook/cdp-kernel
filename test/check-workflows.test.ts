// scripts/check-workflows.mjs (#620).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dirname, "..", "scripts", "check-workflows.mjs");
const SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";

function check(t: TestContext, workflow: string) {
  const dir = mkdtempSync(join(tmpdir(), "check-workflows-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "w.yml"), workflow);
  const r = spawnSync(process.execPath, [script, dir], { encoding: "utf8" });
  assert.equal(r.stderr, "");
  return { status: r.status, out: r.stdout };
}

const job = (step: string, permissions = "permissions:\n  contents: read\n") =>
  `on: push\n${permissions}jobs:\n  a:\n    permissions:\n      issues: write\n    runs-on: ubuntu-latest\n    steps:\n      ${step}\n`;

test("pinned actions, local actions and a job's write permission pass", (t) => {
  for (const step of [`- uses: actions/checkout@${SHA} # v7`, "- uses: ./.github/actions/x", "- run: echo"]) {
    assert.deepEqual(check(t, job(step)), { status: 0, out: "" }, step);
  }
  assert.equal(check(t, job("- run: echo", "permissions: {}\n")).status, 0);
});

test("a workflow-level write permission fails, however it's spelled", (t) => {
  for (const permissions of [
    "permissions:\n  contents: read\n  pages: write\n",
    "permissions:\n  # why\n\n  id-token: 'write' # why\n",
    "permissions: write-all\n",
    "permissions: {contents: write}\n",
  ]) {
    const r = check(t, job("- run: echo", permissions));
    assert.equal(r.status, 1, permissions);
    assert.match(r.out, /grants write/);
  }
});

test("permissions that go on past their line fail", (t) => {
  for (const permissions of [
    "permissions: {contents: read,\n  pages: read}\n",
    "permissions: {\n}\n",
    "permissions: *shared\n",
  ]) {
    const r = check(t, job("- run: echo", permissions));
    assert.equal(r.status, 1, permissions);
    assert.match(r.out, /can't read these permissions/);
  }
  assert.equal(check(t, job("- run: echo", "permissions: read-all\n")).status, 0);
});

test("a uses: with its value on another line fails", (t) => {
  for (const step of [`- uses:\n          actions/checkout@v7`, "- name: n\n        uses: # pinned below\n          a/b@v1"]) {
    const r = check(t, job(step));
    assert.equal(r.status, 1, step);
    assert.match(r.out, /on the line of its uses:/);
  }
});

test("a docker image pinned by digest passes, and comments are ignored", (t) => {
  for (const step of [`- uses: docker://alpine@sha256:${"a".repeat(64)}`, "- run: echo # uses: a/b@v1"]) {
    assert.deepEqual(check(t, job(step)), { status: 0, out: "" }, step);
  }
  assert.equal(check(t, job("- run: echo", "permissions:\n  contents: read # not write\n")).status, 0);
});

test("a workflow with no permissions fails, job-level ones or not", (t) => {
  const r = check(t, job("- run: echo", ""));
  assert.equal(r.status, 1);
  assert.match(r.out, /no workflow-level permissions/);
});

test("an action on a tag, a branch or a short SHA fails", (t) => {
  for (const step of [
    "- uses: actions/checkout@v7",
    "- uses: 'owner/repo@main'",
    `- uses: owner/repo@${SHA.slice(0, 7)}`,
    "- name: n\n        uses: owner/repo/.github/workflows/x.yml@v1",
    "- {uses: owner/repo@v1}",
    "- uses: docker://alpine:3",
  ]) {
    const r = check(t, job(step));
    assert.equal(r.status, 1, step);
    assert.match(r.out, /isn't pinned/);
  }
});

test("a script that mentions uses: isn't read as YAML", (t) => {
  assert.equal(check(t, job("- run: |\n          echo 'uses: a/b@v1'\n\n          uses: a/b@v1")).status, 0);
});

test("the repository's own workflows pass", () => {
  const r = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
