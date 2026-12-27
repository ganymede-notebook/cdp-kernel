// No build leftover or cache is tracked (#141, #406, #620). Looks at the
// repository it runs in.
import { execFileSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).split("\0").filter(Boolean);

// Dot-directories that are meant to be tracked.
const DOT_DIRECTORIES = [".devcontainer", ".github", ".vitepress"];
const GENERATED_DIRECTORIES = ["__pycache__", "cache", "dist", "node_modules"];
const GENERATED_FILE = /\.(pyc|tgz|log)$/;

/** Named like something a tool writes, whatever .gitignore says. */
function looksGenerated(path) {
  const directories = path.split("/").slice(0, -1);
  return GENERATED_FILE.test(path) ||
    directories.some((name) => GENERATED_DIRECTORIES.includes(name) || (name.startsWith(".") && !DOT_DIRECTORIES.includes(name)));
}

const ignored = git("ls-files", "-z", "-ci", "--exclude-standard");
const generated = git("ls-files", "-z").filter((path) => looksGenerated(path) && !ignored.includes(path));

if (ignored.length > 0) {
  console.log("::error::These files are tracked but ignored. git rm --cached them, or change .gitignore.");
  console.log(ignored.map((path) => `  ${path}`).join("\n"));
}
if (generated.length > 0) {
  console.log("::error::These tracked files look generated. git rm --cached them and ignore them, or change scripts/check-tracked.mjs.");
  console.log(generated.map((path) => `  ${path}`).join("\n"));
}
if (ignored.length + generated.length > 0) process.exitCode = 1;
