// How cdp-kernel was installed, and what follows from it.
//
// It ships three ways: an npm package run by Node (compiled dist/), a JSR
// package run by Deno (TypeScript fetched from https://jsr.io), and a local
// checkout run by either. Two things depend on which:
//   - the kernelspec argv that relaunches the kernel, and
//   - where the target runtime loads runtime/*.mjs from. A Node target can't
//     import its bootstrap from an https URL, so a JSR install copies those
//     files into a local cache first.

import { createHash, randomUUID, type Hash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** Kept equal to package.json and deno.jsonc by test/package.test.ts. */
export const VERSION = "0.23.1";

/**
 * The UTC day this version was released, set with VERSION. The publish
 * workflow refuses a tag unless it's today or yesterday, so it can't go
 * stale: see dependencyCutoff.
 */
export const RELEASE_DATE = "2026-12-31";

/**
 * Deno blocks packages less than 24 hours old (minimum dependency age), so
 * a kernelspec relaunching a release from JSR would fail on release day. It
 * relaunches with this cutoff instead (#12): anything published up to two
 * days after the release is allowed (the release itself included, however
 * late in the day its tag was pushed), and nothing newer ever is.
 */
export function dependencyCutoff(releaseDate: string = RELEASE_DATE): string {
  const day = new Date(`${releaseDate}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) throw new Error(`not a date: ${releaseDate}`);
  day.setUTCDate(day.getUTCDate() + 2);
  return day.toISOString().slice(0, 10);
}

export const RUNTIME_FILES = [
  "bootstrap.mjs",
  "bun-channel.mjs",
  "evaluator.mjs",
  "introspect.mjs",
  "workerd-worker.mjs",
  "display.mjs",
  "comm.mjs",
  "device.mjs",
  "host.mjs",
  "widget.mjs",
  "controls.mjs",
  "table.mjs",
  "table-paging.mjs",
  "variables.mjs",
  "sql.mjs",
  "sql-text.mjs",
  "chart.mjs",
  "node-hooks.mjs",
  "deno-compat.mjs",
  "node-modules-resolve.mjs",
  "shell-error.mjs",
  "shell.mjs",
] as const;

export type HostRuntime = "node" | "deno";

export function hostRuntime(): HostRuntime {
  return process.versions.deno === undefined ? "node" : "deno";
}

/** Where the CLI module was loaded from. */
export type Origin =
  | { kind: "file"; path: string }
  | { kind: "jsr"; specifier: string }
  | { kind: "remote"; url: string };

const JSR_URL = /^https:\/\/jsr\.io\/(@[^/]+\/[^/]+)\/([^/]+)\//;

/** `moduleUrl` is the CLI's import.meta.url. */
export function moduleOrigin(moduleUrl: string): Origin {
  if (moduleUrl.startsWith("file:")) return { kind: "file", path: fileURLToPath(moduleUrl) };
  const jsr = JSR_URL.exec(moduleUrl);
  // Pin the exact version so an installed kernelspec keeps running the
  // release it was installed from.
  if (jsr) return { kind: "jsr", specifier: `jsr:${jsr[1]}@${jsr[2]}/cli` };
  return { kind: "remote", url: moduleUrl };
}

/** The command a kernelspec runs to start this kernel. */
export function kernelArgv(host: HostRuntime, execPath: string, origin: Origin, args: string[]): string[] {
  if (origin.kind === "remote") {
    throw new Error(`cdp-kernel was loaded from ${origin.url}; install it from npm or JSR, or run a local checkout`);
  }
  if (host === "node") {
    if (origin.kind !== "file") throw new Error("a JSR install must be run with Deno");
    return [execPath, origin.path, ...args];
  }
  // Deno: a checkout needs its deno.jsonc import map; a JSR package brings
  // its own, so skip whatever config the notebook's directory has.
  const flags = origin.kind === "jsr"
    ? ["--no-config", "--no-lock", `--min-dep-age=${dependencyCutoff()}`]
    : ["--no-lock"];
  const entry = origin.kind === "jsr" ? origin.specifier : origin.path;
  return [execPath, "run", "--allow-all", ...flags, entry, ...args];
}

export function cacheRoot(): string {
  const base = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(base, "cdp-kernel");
}

export type FetchText = (url: string) => Promise<string>;

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fetching ${url}: ${res.status} ${res.statusText}`);
  return await res.text();
}

/** True when a file: URL points inside a node_modules directory (an npm install). */
export function isInsideNodeModules(url: string): boolean {
  return url.startsWith("file:") && fileURLToPath(url).split(sep).includes("node_modules");
}

/**
 * The local runtime files, read once, and a hash of them and their URL. The
 * copy is written from these strings, so a file that changes meanwhile can't
 * put other content under this key.
 */
function readLocal(baseUrl: string): { hash: Hash; get: FetchText } {
  const hash = createHash("sha256").update(baseUrl);
  const texts = new Map<string, string>();
  for (const name of RUNTIME_FILES) {
    const url = new URL(name, baseUrl).href;
    const text = readFileSync(fileURLToPath(url), "utf8");
    // Digests have one length, so text can't move between files unnoticed.
    hash.update(createHash("sha256").update(text).digest());
    texts.set(url, text);
  }
  return { hash, get: (url) => Promise.resolve(texts.get(url)!) };
}

/** The copies of local runtime directories this process has used. */
const copiedDirs = new Map<string, string>();

function isComplete(dir: string): boolean {
  return RUNTIME_FILES.every((name) => existsSync(join(dir, name)));
}

/**
 * A local directory holding runtime/*.mjs. `baseUrl` is the runtime/
 * directory's URL relative to the calling module. A file: URL is used in
 * place unless `copy` is set. Anything else is copied once into a cache
 * keyed by version and URL; a copied file: directory is keyed by its files'
 * content too, since a rebuild can change them at the same version and path
 * (#684). Earlier copies stay: a running kernel may still import from one.
 *
 * A process keeps using its copy of a file: directory, without reading the
 * source again, while the copy is complete: a relaunched target must get the
 * files that match the host code in memory, even if the package has since
 * been rebuilt or removed (#684). `copied` is that memory.
 *
 * `copy` exists for Deno targets of an npm install: Deno resolves imports
 * made by a module under node_modules as npm-package imports, without the
 * notebook project's import map, so the bootstrap must load from outside it.
 */
export async function runtimeDir(
  baseUrl: string,
  cache: string = cacheRoot(),
  get: FetchText = fetchText,
  { copy = false, copied = copiedDirs }: { copy?: boolean; copied?: Map<string, string> } = {},
): Promise<string> {
  const local = baseUrl.startsWith("file:");
  if (local && !copy) return fileURLToPath(baseUrl);
  const memo = `${cache}\0${baseUrl}`;
  let hash: Hash;
  if (local) {
    const used = copied.get(memo);
    if (used && isComplete(used)) return used;
    ({ hash, get } = readLocal(baseUrl));
  } else hash = createHash("sha256").update(baseUrl);
  const key = hash.digest("hex").slice(0, 12);
  const dir = join(cache, "runtime", `${VERSION}-${key}`);
  const done = () => {
    if (local) copied.set(memo, dir);
    return dir;
  };
  if (isComplete(dir)) return done();
  // Fill a sibling directory, then rename, so a half-copied cache is never
  // picked up by the check above. The name is unique: two launches in one
  // process may be copying at once.
  const staging = `${dir}.${randomUUID()}.tmp`;
  mkdirSync(staging, { recursive: true });
  try {
    for (const name of RUNTIME_FILES) {
      writeFileSync(join(staging, name), await get(new URL(name, baseUrl).href));
    }
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  try {
    renameSync(staging, dir);
  } catch (err) {
    try {
      // Either another launch finished first, and its copy is complete, or
      // a file has gone from the copy that is there: replace that one.
      if (!isComplete(dir)) {
        if (!existsSync(dir)) throw err;
        rmSync(dir, { recursive: true, force: true });
        try {
          renameSync(staging, dir);
        } catch (again) {
          // Another launch replaced it in between.
          if (!isComplete(dir)) throw again;
        }
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  return done();
}
