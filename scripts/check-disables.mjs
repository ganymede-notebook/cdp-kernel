// Every eslint-disable directive gives a reason (#620). `eslint .` runs the
// same rule, but there a bare directive silences its own report, so this runs
// the rule alone with inline comments ignored. Looks at the current directory.
import { join } from "node:path";
import { ESLint } from "eslint";

const eslint = new ESLint({
  overrideConfigFile: join(import.meta.dirname, "..", "eslint.config.js"),
  allowInlineConfig: false,
  ruleFilter: ({ ruleId }) => ruleId === "local/disable-needs-reason",
});
const results = await eslint.lintFiles(["."]);
const failed = results.filter((result) => result.messages.length > 0);
if (failed.length > 0) {
  console.log(await (await eslint.loadFormatter("stylish")).format(failed));
  process.exitCode = 1;
}
