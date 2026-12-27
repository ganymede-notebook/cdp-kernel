// The local lint rules in eslint-rules.mjs, and scripts/check-disables.mjs (#620).
import { describe, it, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import rules from "../eslint-rules.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const tester = new RuleTester();
const tsTester = new RuleTester({ languageOptions: { parser: tseslint.parser } });
const uses = (n: number) => Array.from({ length: n }, () => ({ messageId: "use" }));

tester.run("no-file-write", rules.rules["no-file-write"], {
  valid: [
    `import { writeFileSync } from "node:fs";`,
    `import { readFileSync } from "node:fs"; readFileSync("a");`,
    `import fs from "node:fs"; fs.readFileSync("a");`,
    `import { writeFileSync } from "./mine.mjs"; writeFileSync();`,
    `const fs = await import("node:fs"); fs.readFileSync("a");`,
    `import("node:fs").then(handler);`,
    `import("node:fs").catch((e) => { e.writeFileSync; });`,
    `const writer = { writeFile() {} }; writer.writeFile();`,
  ],
  invalid: [
    { code: `import { writeFileSync } from "node:fs"; writeFileSync("a", ""); writeFileSync("b", "");`, errors: uses(2) },
    { code: `import { writeFile as save } from "fs/promises"; await save("a", "");`, errors: uses(1) },
    { code: `import fs from "node:fs"; fs.writeFileSync("a", ""); fs["writeFile"]("b", "", () => {});`, errors: uses(2) },
    { code: `import * as fs from "node:fs"; fs.writeFileSync("a", ""); await fs.promises.writeFile("a", "");`, errors: uses(2) },
    { code: `import { promises as fsp } from "node:fs"; await fsp.writeFile("a", "");`, errors: uses(1) },
    { code: `import fs from "node:fs"; const { writeFileSync } = fs; writeFileSync("a", "");`, errors: uses(1) },
    { code: `const { writeFileSync: w } = await import("node:fs"); w("a", "");`, errors: uses(1) },
    { code: `const fs = await import("node:fs"); fs.writeFileSync("a", "");`, errors: uses(1) },
    { code: `(await import("node:fs/promises")).writeFile("a", "");`, errors: uses(1) },
    { code: `import fs from "node:fs"; const { writeFileSync: w = x } = fs; w("a", "");`, errors: uses(1) },
    { code: `import("node:fs").then((m) => m.writeFileSync("a", ""));`, errors: uses(1) },
    { code: `import("node:fs").then(function ({ writeFileSync: w }) { w("a", ""); });`, errors: uses(1) },
    { code: `export { writeFileSync } from "node:fs";`, errors: uses(1) },
    { code: `export { writeFile as save } from "fs/promises";`, errors: uses(1) },
  ],
});

tsTester.run("no-file-write, TypeScript", rules.rules["no-file-write"], {
  valid: [
    `import type { writeFileSync } from "node:fs"; export type { writeFileSync };`,
    `import { type writeFileSync } from "node:fs"; export type { writeFileSync };`,
    `export type { writeFileSync } from "node:fs";`,
    `export { type writeFileSync } from "node:fs";`,
    `import { writeFileSync } from "node:fs"; let f: typeof writeFileSync;`,
  ],
  invalid: [
    { code: `import { writeFileSync } from "node:fs"; (writeFileSync as typeof writeFileSync)("a", "");`, errors: uses(1) },
    { code: `import { writeFileSync } from "node:fs"; writeFileSync!("a", "");`, errors: uses(1) },
    { code: `import fs from "node:fs"; (fs as any).writeFileSync("a", "");`, errors: uses(1) },
    { code: `import fs from "node:fs"; fs!.writeFileSync("a", "");`, errors: uses(1) },
    { code: `import fs from "node:fs"; (fs satisfies object).writeFileSync("a", "");`, errors: uses(1) },
    { code: `import fs from "node:fs"; (<any>fs).writeFileSync("a", "");`, errors: uses(1) },
  ],
});

const bare = (n: number) => Array.from({ length: n }, () => ({ messageId: "bare" }));

// A bare directive that covers its own report is tested on the script below.
tester.run("disable-needs-reason", rules.rules["disable-needs-reason"], {
  valid: [
    `// eslint-disable-next-line no-empty -- the file is gone\nx();`,
    `x(); // eslint-disable-line no-empty -- the file is gone`,
    `/* eslint-disable no-empty -- generated */`,
    `/* eslint-disable no-empty --\n   generated */`,
    `// see eslint-disable in the docs`,
    `/* eslint no-empty: off -- generated */`,
    `// eslint no-empty: off`,
    `/* eslint-enable */`,
  ],
  invalid: [
    { code: `// eslint-disable-next-line no-empty\nx();`, errors: bare(1) },
    { code: `/* eslint-disable-next-line no-empty */\nx();`, errors: bare(1) },
    { code: `// eslint-disable-next-line\nx();`, errors: bare(1) },
    { code: `x(); // eslint-disable-line no-empty`, errors: bare(1) },
    { code: `x(); /* eslint-disable-line no-empty */`, errors: bare(1) },
    { code: `/* eslint-disable no-empty */`, errors: bare(1) },
    { code: `/* eslint no-empty: off */`, errors: bare(1) },
    { code: `/* eslint\n   no-empty: "off" */`, errors: bare(1) },
    { code: `// eslint-disable-next-line no-empty -- ---\nx();`, errors: bare(1) },
  ],
});

const script = join(import.meta.dirname, "..", "scripts", "check-disables.mjs");

/** The script, on a directory holding `code`. */
function check(t: TestContext, code: string) {
  const dir = mkdtempSync(join(tmpdir(), "check-disables-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "probe.mjs"), `${code}\n`);
  return spawnSync(process.execPath, [script], { cwd: dir, encoding: "utf8" });
}

test("check-disables: a bare directive can't silence its own report", (t) => {
  for (const code of [
    `/* eslint-disable */`,
    `// eslint-disable-line`,
    `/* eslint-disable-line */`,
    `/* eslint-disable local/disable-needs-reason */`,
    `/* eslint local/disable-needs-reason: off */`,
    `/* eslint local/disable-needs-reason: off */\n/* eslint-disable */`,
  ]) {
    const r = check(t, code);
    assert.equal(r.status, 1, code + r.stderr);
    assert.match(r.stdout, /local\/disable-needs-reason/, code);
  }
});

test("check-disables: a directive with a reason passes", (t) => {
  const r = check(t, `/* eslint-disable -- generated */`);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

tester.run("no-sync-child-process", rules.rules["no-sync-child-process"], {
  valid: [`import { spawn } from "node:child_process"; spawn("a");`],
  invalid: [
    { code: `import { spawnSync, execSync } from "node:child_process"; spawnSync("a"); execSync("b");`, errors: uses(2) },
    { code: `import { spawnSync } from "node:child_process"; function f(run = spawnSync) { run("a"); }`, errors: uses(1) },
    { code: `import cp from "child_process"; cp.execFileSync("a");`, errors: uses(1) },
    { code: `const { execSync } = await import("node:child_process"); execSync("a");`, errors: uses(1) },
  ],
});

tsTester.run("no-sync-child-process, TypeScript", rules.rules["no-sync-child-process"], {
  valid: [
    `import { spawnSync } from "node:child_process"; let run: typeof spawnSync;`,
    `import cp from "node:child_process"; let run: typeof cp.spawnSync;`,
  ],
  invalid: [
    { code: `import { spawnSync } from "node:child_process"; (spawnSync as typeof spawnSync)("x");`, errors: uses(1) },
    { code: `import { spawnSync } from "node:child_process"; spawnSync!("x");`, errors: uses(1) },
  ],
});

tester.run("no-silent-catch", rules.rules["no-silent-catch"], {
  valid: [
    `p.catch(() => { /* gone already */ });`,
    `p.catch(report);`,
    `p.then(() => {});`,
    `p.then(() => {}, report);`,
    `p.then(f, () => { /* gone already */ });`,
  ],
  invalid: [
    { code: `p.catch(() => {});`, errors: [{ messageId: "silent" }] },
    { code: `p.catch(function () {});`, errors: [{ messageId: "silent" }] },
    { code: `p.then(f, () => {});`, errors: [{ messageId: "silent" }] },
  ],
});
