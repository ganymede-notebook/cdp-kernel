// The local lint rules in eslint-rules.mjs (#620).
import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import rules from "../eslint-rules.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const tester = new RuleTester();
const uses = (n: number) => Array.from({ length: n }, () => ({ messageId: "use" }));

tester.run("no-file-write", rules.rules["no-file-write"], {
  valid: [
    `import { writeFileSync } from "node:fs";`,
    `import { readFileSync } from "node:fs"; readFileSync("a");`,
    `import fs from "node:fs"; fs.readFileSync("a");`,
    `import { writeFileSync } from "./mine.mjs"; writeFileSync();`,
    `const fs = await import("node:fs"); fs.readFileSync("a");`,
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
  ],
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
