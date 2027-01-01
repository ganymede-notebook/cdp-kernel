import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  dependencyCutoff,
  isInsideNodeModules,
  kernelArgv,
  moduleOrigin,
  RELEASE_DATE,
  RUNTIME_FILES,
  runtimeDir,
  VERSION,
} from "../src/package.ts";

const root = new URL("../", import.meta.url);

test("VERSION matches package.json and deno.jsonc", () => {
  const pkg: unknown = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  assert.equal((pkg as { version: string }).version, VERSION);
  // deno.jsonc allows comments; the version line is plain JSON.
  const m = /"version":\s*"([^"]+)"/.exec(readFileSync(new URL("deno.jsonc", root), "utf8"));
  assert.equal(m?.[1], VERSION);
});

test("deno.jsonc's npm: imports use package.json's ranges", () => {
  // Dependabot bumps package.json only; a deno.jsonc range left behind
  // fails `deno publish` (#457).
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as Record<string, Record<string, string>>;
  // typescript is a devDependency imported for its types only (#513).
  const ranges: Record<string, string> = { ...pkg.dependencies, ...pkg.optionalDependencies, typescript: pkg.devDependencies.typescript };
  const deno = readFileSync(new URL("deno.jsonc", root), "utf8");
  const imports = [...deno.matchAll(/"([^"]+)":\s*"npm:((?:@[^/"]+\/)?[^@"]+)@([^"]+)"/g)];
  assert.ok(imports.length > 0, "no npm: imports found in deno.jsonc");
  for (const [, key, name, range] of imports) {
    assert.equal(key, name);
    assert.equal(range, ranges[name], `deno.jsonc has ${name}@${range}; package.json has ${ranges[name]}`);
  }
});

test("the landing page shows VERSION and package.json's Node floor", () => {
  // site/index.html is plain HTML, so nothing fills these in (#350).
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as { engines: { node: string } };
  const site = readFileSync(new URL("site/index.html", root), "utf8");
  assert.ok(site.includes(`>v${VERSION}<`), `site/index.html should show v${VERSION}`);
  const floor = /^>=(\d+\.\d+)$/.exec(pkg.engines.node)?.[1];
  assert.ok(floor, pkg.engines.node);
  assert.deepEqual([...site.matchAll(/Node (\d+(?:\.\d+)?)\+/g)].map((m) => m[1]), [floor]);
});

test("CHANGELOG.md has an entry for VERSION, dated RELEASE_DATE", () => {
  // The publish workflow uses this entry as the GitHub release notes.
  const changelog = readFileSync(new URL("CHANGELOG.md", root), "utf8");
  const heading = `## ${VERSION} (${RELEASE_DATE})`;
  assert.ok(changelog.split("\n").includes(heading), `add "${heading}" to CHANGELOG.md`);
});

test("no other source file hardcodes a version", () => {
  // kernel_info once reported a hardcoded "0.1.0" (#22). Everything should
  // use VERSION from src/package.ts; these literals are other protocols' or
  // placeholders, not cdp-kernel's own version.
  const allowed = new Map([
    ["runtime/widget.mjs", ["2.1.0"]], // ipywidgets message protocol
    ["runtime/deno-compat.mjs", ["0.0.0-cdp-kernel"]], // Deno.version.deno placeholder
  ]);
  const files = [
    ...readdirSync(new URL("src/", root)).filter((f) => f.endsWith(".ts")).map((f) => `src/${f}`),
    ...readdirSync(new URL("runtime/", root)).filter((f) => f.endsWith(".mjs")).map((f) => `runtime/${f}`),
  ].filter((f) => f !== "src/package.ts");
  const found: string[] = [];
  for (const file of files) {
    const text = readFileSync(new URL(file, root), "utf8");
    for (const [, literal] of text.matchAll(/["'`](\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)["'`]/g)) {
      if (!allowed.get(file)?.includes(literal)) found.push(`${file}: "${literal}"`);
    }
  }
  assert.deepEqual(found, []);
});

test("every runtime file exists, is published, and covers all bootstrap imports", () => {
  const deno = readFileSync(new URL("deno.jsonc", root), "utf8");
  assert.match(deno, /"runtime\/\*\.mjs"/);
  const listed = new Set<string>(RUNTIME_FILES);
  for (const name of RUNTIME_FILES) assert.ok(existsSync(new URL(`runtime/${name}`, root)), name);
  const visited = new Set<string>();
  const queue = ["bootstrap.mjs"];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (visited.has(file)) continue;
    visited.add(file);
    assert.ok(listed.has(file), `${file} is imported by runtime/bootstrap.mjs (transitively) but missing from RUNTIME_FILES`);
    const text = readFileSync(new URL(`runtime/${file}`, root), "utf8");
    for (const match of text.matchAll(/(?:from\s+|import\s*\()\s*["']\.\/([^"']+\.mjs)["']/g)) {
      queue.push(match[1]);
    }
  }
});

test("moduleOrigin: file, jsr (version pinned), other remote", () => {
  assert.deepEqual(moduleOrigin(pathToFileURL("/opt/cdpk/dist/main.js").href), {
    kind: "file",
    path: resolve("/opt/cdpk/dist/main.js"), // D:\opt\... on Windows (#32)
  });
  assert.deepEqual(moduleOrigin("https://jsr.io/@ganymede-notebook/cdp-kernel/0.1.0/src/main.ts"), {
    kind: "jsr",
    specifier: "jsr:@ganymede-notebook/cdp-kernel@0.1.0/cli",
  });
  assert.deepEqual(moduleOrigin("http://127.0.0.1:8000/src/main.ts"), {
    kind: "remote",
    url: "http://127.0.0.1:8000/src/main.ts",
  });
});

const ARGS = ["kernel", "--conn", "{connection_file}"];

test("kernelArgv: node host runs the file directly", () => {
  assert.deepEqual(kernelArgv("node", "/bin/node", { kind: "file", path: "/p/dist/main.js" }, ARGS), [
    "/bin/node",
    "/p/dist/main.js",
    ...ARGS,
  ]);
});

test("kernelArgv: deno host, checkout vs JSR", () => {
  assert.deepEqual(kernelArgv("deno", "/bin/deno", { kind: "file", path: "/p/src/main.ts" }, ARGS), [
    "/bin/deno",
    "run",
    "--allow-all",
    "--no-lock",
    "/p/src/main.ts",
    ...ARGS,
  ]);
  assert.deepEqual(
    kernelArgv("deno", "/bin/deno", { kind: "jsr", specifier: "jsr:@ganymede-notebook/cdp-kernel@0.1.0/cli" }, ARGS),
    [
      "/bin/deno",
      "run",
      "--allow-all",
      "--no-config",
      "--no-lock",
      `--min-dep-age=${dependencyCutoff()}`,
      "jsr:@ganymede-notebook/cdp-kernel@0.1.0/cli",
      ...ARGS,
    ],
  );
});

test("dependencyCutoff is two days after the release, across month and year ends (#12)", () => {
  assert.equal(dependencyCutoff("2026-10-15"), "2026-10-17");
  assert.equal(dependencyCutoff("2026-10-31"), "2026-11-02");
  assert.equal(dependencyCutoff("2026-12-31"), "2027-01-02");
  assert.equal(dependencyCutoff("2028-02-28"), "2028-03-01", "leap year");
  assert.throws(() => dependencyCutoff("not-a-date"), /not a date/);
});

test("RELEASE_DATE is a YYYY-MM-DD day, and the JSR kernelspec carries its cutoff", () => {
  assert.match(RELEASE_DATE, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(dependencyCutoff(), dependencyCutoff(RELEASE_DATE));
  const argv = kernelArgv("deno", "/bin/deno", { kind: "jsr", specifier: "jsr:@ganymede-notebook/cdp-kernel@9.9.9/cli" }, ARGS);
  assert.ok(argv.includes(`--min-dep-age=${dependencyCutoff(RELEASE_DATE)}`), argv.join(" "));
  const checkout = kernelArgv("deno", "/bin/deno", { kind: "file", path: "/p/src/main.ts" }, ARGS);
  assert.ok(!checkout.some((a) => a.startsWith("--min-dep-age")), "a checkout resolves nothing from JSR");
});

test("kernelArgv rejects origins it can't relaunch", () => {
  assert.throws(() => kernelArgv("node", "/bin/node", { kind: "jsr", specifier: "jsr:@x/y@1/cli" }, ARGS), /Deno/);
  assert.throws(() => kernelArgv("deno", "/bin/deno", { kind: "remote", url: "http://h/m.ts" }, ARGS), /npm or JSR/);
});

test("runtimeDir uses a file: directory in place", async () => {
  const dir = await runtimeDir(pathToFileURL("/opt/cdpk/runtime/").href, "/unused", () => {
    throw new Error("must not fetch");
  });
  assert.equal(dir, resolve("/opt/cdpk/runtime") + sep);
});

test("isInsideNodeModules spots an npm-installed runtime directory", () => {
  assert.equal(isInsideNodeModules(pathToFileURL("/p/node_modules/@ganymede-notebook/cdp-kernel/runtime/").href), true);
  assert.equal(isInsideNodeModules(pathToFileURL("/src/cdp-kernel/runtime/").href), false);
  assert.equal(isInsideNodeModules("https://jsr.io/@ganymede-notebook/cdp-kernel/0.1.1/runtime/"), false);
});

test("runtimeDir copies a file: directory when asked (npm install, Deno target)", async (t) => {
  // Deno resolves imports from modules under node_modules as npm-package
  // imports, without the project's import map, so a Deno target must not
  // load its bootstrap from there.
  const work = mkdtempSync(join(tmpdir(), "cdpk-copy-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const installed = join(work, "node_modules", "@ganymede-notebook", "cdp-kernel", "runtime");
  mkdirSync(installed, { recursive: true });
  for (const name of RUNTIME_FILES) writeFileSync(join(installed, name), `// ${name}\n`);
  const cache = join(work, "cache");

  const dir = await runtimeDir(pathToFileURL(installed + "/").href, cache, undefined, { copy: true });
  assert.ok(dir.startsWith(join(cache, "runtime", `${VERSION}-`)), dir);
  for (const name of RUNTIME_FILES) assert.equal(readFileSync(join(dir, name), "utf8"), `// ${name}\n`);
});

/** A stand-in for an npm install's runtime/ directory, and a cache beside it. */
function installedRuntime(t: TestContext) {
  const work = mkdtempSync(join(tmpdir(), "cdpk-copy-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const installed = join(work, "node_modules", "@ganymede-notebook", "cdp-kernel", "runtime");
  mkdirSync(installed, { recursive: true });
  for (const name of RUNTIME_FILES) writeFileSync(join(installed, name), `// ${name}\n`);
  const cache = join(work, "cache");
  // A new Map stands for a new process.
  const copy = (copied = new Map<string, string>()) =>
    runtimeDir(pathToFileURL(installed + "/").href, cache, undefined, { copy: true, copied });
  return { installed, cache, copy };
}

for (const name of ["bootstrap.mjs", "table.mjs"]) {
  test(`runtimeDir makes a new copy when ${name} changes at the same version and path (#684)`, async (t) => {
    const { installed, copy } = installedRuntime(t);
    const first = await copy();
    writeFileSync(join(installed, name), "// rebuilt\n");
    const second = await copy();
    assert.notEqual(second, first);
    assert.equal(readFileSync(join(second, name), "utf8"), "// rebuilt\n");
    // A running kernel may still import from the first copy.
    assert.equal(readFileSync(join(first, name), "utf8"), `// ${name}\n`);
  });
}

test("runtimeDir reuses the copy of unchanged local files without rewriting it", async (t) => {
  const { copy } = installedRuntime(t);
  const first = await copy();
  writeFileSync(join(first, "bootstrap.mjs"), "// marked\n");
  assert.equal(await copy(), first);
  assert.equal(readFileSync(join(first, "bootstrap.mjs"), "utf8"), "// marked\n");
});

test("runtimeDir keeps a process on its first copy when the source changes or goes (#684)", async (t) => {
  const { installed, copy } = installedRuntime(t);
  const copied = new Map<string, string>();
  const first = await copy(copied);
  writeFileSync(join(installed, "table.mjs"), "// rebuilt\n");
  assert.equal(await copy(copied), first);
  rmSync(installed, { recursive: true });
  assert.equal(await copy(copied), first);
  assert.equal(readFileSync(join(first, "table.mjs"), "utf8"), "// table.mjs\n");
});

test("runtimeDir remembers its copy from one call to the next by default (#684)", async (t) => {
  const { installed, cache } = installedRuntime(t);
  const copy = () => runtimeDir(pathToFileURL(installed + "/").href, cache, undefined, { copy: true });
  const first = await copy();
  rmSync(installed, { recursive: true });
  assert.equal(await copy(), first);
});

test("runtimeDir copies again when the process's copy has been deleted", async (t) => {
  const { cache, copy } = installedRuntime(t);
  const copied = new Map<string, string>();
  const first = await copy(copied);
  rmSync(cache, { recursive: true });
  assert.equal(await copy(copied), first);
  for (const name of RUNTIME_FILES) assert.equal(readFileSync(join(first, name), "utf8"), `// ${name}\n`);
});

test("runtimeDir gives two launches at once a complete copy", async (t) => {
  const { cache, copy } = installedRuntime(t);
  const copied = new Map<string, string>();
  const [first, second] = await Promise.all([copy(copied), copy(copied)]);
  assert.equal(second, first);
  for (const name of RUNTIME_FILES) assert.equal(readFileSync(join(first, name), "utf8"), `// ${name}\n`);
  assert.deepEqual(readdirSync(join(cache, "runtime")), [basename(first)]);
});

test("runtimeDir writes the text it hashed, not what the file holds by then", async (t) => {
  const { installed, copy } = installedRuntime(t);
  const last = RUNTIME_FILES.at(-1)!;
  const pending = copy();
  writeFileSync(join(installed, last), "// changed meanwhile\n");
  assert.equal(readFileSync(join(await pending, last), "utf8"), `// ${last}\n`);
});

test("runtimeDir leaves nothing behind when a local file can't be read", async (t) => {
  const { installed, cache, copy } = installedRuntime(t);
  rmSync(join(installed, RUNTIME_FILES.at(-1)!));
  await assert.rejects(copy(), /ENOENT/);
  const runtimeRoot = join(cache, "runtime");
  assert.deepEqual(existsSync(runtimeRoot) ? readdirSync(runtimeRoot) : [], []);
});

test("runtimeDir keeps a process on a copy an earlier process made (#684)", async (t) => {
  const { installed, copy } = installedRuntime(t);
  const first = await copy();
  const copied = new Map<string, string>();
  assert.equal(await copy(copied), first);
  writeFileSync(join(installed, "table.mjs"), "// rebuilt\n");
  assert.equal(await copy(copied), first);
});

test("runtimeDir makes a new copy when text moves from one file to the next (#684)", async (t) => {
  const { installed, copy } = installedRuntime(t);
  const [a, b] = RUNTIME_FILES;
  writeFileSync(join(installed, a), "one;two;");
  writeFileSync(join(installed, b), "three;");
  const first = await copy();
  writeFileSync(join(installed, a), "one;");
  writeFileSync(join(installed, b), "two;three;");
  assert.notEqual(await copy(), first);
});

test("runtimeDir replaces a copy that has lost a file", async (t) => {
  const { cache, copy } = installedRuntime(t);
  const first = await copy();
  rmSync(join(first, "table.mjs"));
  assert.equal(await copy(), first);
  for (const name of RUNTIME_FILES) assert.equal(readFileSync(join(first, name), "utf8"), `// ${name}\n`);
  assert.equal(readdirSync(join(cache, "runtime")).length, 1, "no staging directory is left");
});

test("runtimeDir keeps the copy of a launch that finished first", async (t) => {
  const cache = mkdtempSync(join(tmpdir(), "cdpk-cache-"));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const base = "https://jsr.io/@ganymede-notebook/cdp-kernel/0.1.0/runtime/";
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const late = runtimeDir(base, cache, async () => {
    await held;
    return "// late\n";
  });
  const first = await runtimeDir(base, cache, () => Promise.resolve("// first\n"));
  release();
  assert.equal(await late, first);
  for (const name of RUNTIME_FILES) assert.equal(readFileSync(join(first, name), "utf8"), "// first\n");
  assert.equal(readdirSync(join(cache, "runtime")).length, 1, "no staging directory is left");
});

test("runtimeDir copies remote files once into a versioned cache", async (t) => {
  const cache = mkdtempSync(join(tmpdir(), "cdpk-cache-"));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const base = "https://jsr.io/@ganymede-notebook/cdp-kernel/0.1.0/runtime/";
  const fetched: string[] = [];
  const fake = (url: string) => {
    fetched.push(url);
    return Promise.resolve(`// ${url}\n`);
  };

  const dir = await runtimeDir(base, cache, fake);
  assert.ok(dir.startsWith(join(cache, "runtime", `${VERSION}-`)));
  assert.deepEqual(fetched, RUNTIME_FILES.map((name) => base + name));
  for (const name of RUNTIME_FILES) {
    assert.equal(readFileSync(join(dir, name), "utf8"), `// ${base}${name}\n`);
  }

  // Second call: cache hit, no fetches.
  fetched.length = 0;
  assert.equal(await runtimeDir(base, cache, fake), dir);
  assert.deepEqual(fetched, []);

  // A different release URL gets its own directory.
  const other = await runtimeDir("https://jsr.io/@ganymede-notebook/cdp-kernel/0.2.0/runtime/", cache, fake);
  assert.notEqual(other, dir);
});

test("runtimeDir leaves nothing behind when a fetch fails", async (t) => {
  const cache = mkdtempSync(join(tmpdir(), "cdpk-cache-"));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const failing = () => Promise.reject(new Error("offline"));
  await assert.rejects(runtimeDir("https://jsr.io/@x/y/1.0.0/runtime/", cache, failing), /offline/);
  const runtimeRoot = join(cache, "runtime");
  const entries = existsSync(runtimeRoot) ? readdirSync(runtimeRoot) : [];
  // The staging directory is removed too; nothing is left to be mistaken
  // for a complete copy.
  assert.deepEqual(entries, []);
});

