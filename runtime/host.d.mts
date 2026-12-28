import type { CommApi } from "./comm.d.mts";

/** The target name of the comm a Ganymede server opens to the kernel. */
export const HOST_TARGET: "ganymede.host.v1";

/** Why a host call failed. The codes are ganymede-device's. */
export type HostErrorCode = "unavailable" | "denied" | "cancelled" | "timeout" | "failed" | "disconnected";

/**
 * A failed host call. Branch on `code`. In a cell the class is
 * `ganymede.HostError` (also `ganymede.HostError`), for `instanceof`.
 *
 * A failed host call: `unavailable` (no such method), `denied` (not
 * granted to this notebook), `cancelled` (its signal aborted), `timeout`,
 * `failed` (the server couldn't do it), `disconnected` (the host comm
 * closed, such as on a server restart).
 */
export class HostError extends Error {
  readonly code: HostErrorCode;
  constructor(code: HostErrorCode, message: string);
  static from(err: unknown): HostError;
}

/** Options for a host call. */
export interface HostCallOptions {
  /** Aborting it cancels the call. Default `ganymede.signal`. */
  signal?: AbortSignal;
}

/** Parameters and results are JSON; the host API's design note lists each method's. */
export type HostParams = { [key: string]: unknown };

/** An entry `notebooks.list` returns: a folder, or a notebook this notebook may read. */
export interface NotebookEntry {
  path: string;
  type: "directory" | "notebook";
  /** Its first heading, for a notebook that has one. */
  title?: string | null;
  /** Its kernelspec name. */
  kernel?: string | null;
  /** ISO 8601. */
  modified: string;
}

/** A cell `notebooks.search` matched. */
export interface NotebookHit {
  path: string;
  title: string | null;
  /** The cell's position in the notebook. */
  index: number;
  id: string | null;
  cell_type: "code" | "markdown" | "raw";
  /** Where the first word matched. */
  in: "source" | "output";
  excerpt: string;
}

/** What `notebooks.search` returns. */
export interface NotebookSearch {
  hits: NotebookHit[];
  /** Matching cells, beyond `limit` too. */
  total: number;
  truncated: boolean;
}

/** How a recorded run is going, or how it ended. */
export type RunStatus = "running" | "ok" | "error" | "timeout" | "cancelled";

/** What started a run: an HTTP request, a notebook (`notebooks.run`) or the command line (in a Ganymede that records those). */
export type RunCallerKind = "http" | "notebook" | "cli";

/** Which records `runs.list` returns. A filter left out keeps every run. */
export interface RunFilter {
  /** Runs of the notebook at this path now, relative to the root. For a deleted notebook's path, the runs recorded at it. */
  path?: string;
  /** Runs with this status. */
  status?: RunStatus;
  /** Runs started this way. */
  caller?: RunCallerKind;
  /** Runs started at or after this: an RFC 3339 time, or a date (its midnight UTC). */
  since?: string;
  /** Records in a page, from 1 to 500. Default 50. */
  limit?: number;
  /** The `next` of the page before, for older records. `null` or left out starts at the newest. */
  cursor?: string | null;
}

/** How a run's results compared with the expected ones (`expect`). */
export interface RunChecks {
  /** Whether every expected result matched. */
  passed: boolean;
  /** Each expected result by name. Left out when the record has `checks_omitted`. */
  results?: { [name: string]: { expected: any; actual: any; pass: boolean; reason?: "missing" | "differs" } };
  /** The names of results nothing was expected of. */
  unlisted?: string[];
}

/** The record of one notebook run, from `runs.list` or `runs.get`. */
export interface RunRecord {
  /** The record's id, which `runs.get` takes. */
  id: string;
  /** The `id` the request that started the run gave, when it gave one. */
  request_id?: string;
  /** The notebook's path now, relative to the root. The path at the run for a notebook that is gone. */
  path: string;
  /** The path at the run, when the notebook has moved since. Left out when this notebook may not read that path. */
  path_at_run?: string;
  /** A hash of the sources that ran. */
  source_hash: string;
  /** The kernelspec that ran it. */
  kernel: string;
  /** What started it. `name` is the calling notebook's path, only for a notebook this one may read, on a root the server serves. A person's login is always left out. */
  caller: { kind: RunCallerKind; name?: string };
  /** The parameters it ran with. */
  params: { [name: string]: any };
  /** How it is going, or how it ended. */
  status: RunStatus;
  /** Its named results. `{}` while it is running. */
  results: { [name: string]: any };
  /** The names of results too large to keep, when there are any. */
  results_omitted?: string[];
  /** For a run with expected results: whether all matched, and how each did. */
  checks?: RunChecks;
  /** Set when the report was too large to keep: `checks` then holds only `passed`. */
  checks_omitted?: true;
  /** Why it failed or was stopped, cut to 2000 characters. */
  error?: string;
  /** The executed copy under `runs/`, when one was saved. Left out when this notebook may not read it. */
  copy?: string;
  /** When it started, ISO 8601. */
  started_at: string;
  /** When it ended, ISO 8601. `null` while it is running, or when the server died before it could record the end. */
  finished_at: string | null;
  /** How long it took, in ms. `null` whenever `finished_at` is. */
  duration_ms: number | null;
}

/** What `runs.list` returns. */
export interface RunPage {
  /** Newest first. A page can hold fewer than `limit` and still have a `next`. */
  runs: RunRecord[];
  /** The `cursor` for the older records, or `null` when there are none. */
  next: string | null;
}

/** The Ganymede server that runs this kernel, from `ganymede.host()`. */
export interface Host {
  /** The host API's protocol version. */
  readonly protocol: number;
  /** The server's version. */
  readonly server: string;
  /** This notebook's path under the server's root, or null when the kernel has none. */
  readonly notebook: string | null;
  /** The methods this notebook may call. */
  readonly methods: readonly string[];
  /**
   * Whether this notebook may call `method`.
   *
   * @param method The method, such as `"notebooks.run"`.
   * @example
   * ```ts
   * const host = await ganymede.host();
   * host?.has("notebooks.run"); // false unless the notebook is granted runs
   * ```
   */
  has(method: string): boolean;
  /**
   * Call a method by name. The shortcuts under `notebooks`, `runs` and
   * `self` call this.
   *
   * @param method The method, such as `"notebooks.read"`.
   * @param params Its parameters, a JSON object. Default `{}`.
   * @param options `signal` cancels the call.
   * @returns What the server answered, as JSON.
   * @throws {HostError} The call failed; `code` says why.
   * @example
   * ```ts
   * const host = await ganymede.host();
   * const { notebook } = await host!.call("notebooks.read", { path: "journal/a.ipynb" });
   * notebook.cells.length;
   * ```
   */
  call(method: string, params?: HostParams, options?: HostCallOptions): Promise<any>;
  /** Other notebooks under the server's root, as far as this notebook's grant reaches. */
  readonly notebooks: HostNotebooks;
  /** Records of past notebook runs. Needs a Ganymede newer than 0.25.0; an older server, or one whose run record is off or can't be used, rejects `unavailable`. */
  readonly runs: HostRuns;
  /** This notebook's own cells. Ganymede 0.8.0 or later; an older server rejects `unavailable`. */
  readonly self: HostSelf;
}

/** `host.notebooks`: other notebooks under the server's root. */
export interface HostNotebooks {
  /**
   * The notebooks this notebook may read, and the folders, in a folder.
   *
   * @param params `dir`: the folder, relative to the root. Default the root.
   * @param options `signal` cancels the call.
   * @returns One entry per notebook or folder.
   * @throws {HostError} `denied` when the grant doesn't reach `dir`.
   * @example
   * ```ts
   * const host = await ganymede.host();
   * const entries = await host!.notebooks.list({ dir: "journal" });
   * entries.filter((e) => e.type === "notebook").map((e) => e.title ?? e.path);
   * ```
   */
  list(params?: { dir?: string }, options?: HostCallOptions): Promise<NotebookEntry[]>;
  /**
   * A notebook as nbformat JSON (from its open document when someone has
   * it open), and each cell's source hash by cell id.
   *
   * @param params `path`: the notebook, relative to the root.
   * @param options `signal` cancels the call.
   * @returns The notebook and its hashes.
   * @throws {HostError} `denied` when the grant doesn't reach `path`.
   * @example
   * ```ts
   * const host = await ganymede.host();
   * const { notebook } = await host!.notebooks.read({ path: "journal/a.ipynb" });
   * notebook.cells.length;
   * ```
   */
  read(params: { path: string }, options?: HostCallOptions): Promise<{ notebook: any; hashes: { [cellId: string]: string } }>;
  /**
   * Cells that hold every word of `query`, in the notebooks this notebook
   * may read: in sources, and in outputs too with `outputs: true`.
   *
   * @param params `query`, and optionally `dir`, `outputs`, `cell_type`
   *   (`code`, `markdown` or `raw`) and `limit` (default 20, at most 200).
   * @param options `signal` cancels the call.
   * @returns The matches, how many there are in all, and whether `limit` cut them.
   * @example
   * ```ts
   * const host = await ganymede.host();
   * const { hits } = await host!.notebooks.search({ query: "weekday drop", dir: "journal" });
   * hits.map((h) => `${h.path}: ${h.excerpt}`);
   * ```
   */
  search(
    params: { query: string; dir?: string; outputs?: boolean; cell_type?: "code" | "markdown" | "raw"; limit?: number },
    options?: HostCallOptions,
  ): Promise<NotebookSearch>;
  /**
   * A notebook's named results. Ganymede 0.8.0 or later; an older server
   * rejects `unavailable`.
   *
   * @param params `path`: the notebook.
   * @param options `signal` cancels the call.
   * @example
   * ```ts
   * const host = await ganymede.host();
   * const results = await host!.notebooks.results({ path: "journal/fremont.ipynb" });
   * ```
   */
  results(params: { path: string }, options?: HostCallOptions): Promise<any>;
  /**
   * Run a notebook with parameters and return its results, in a fresh
   * kernel, when this notebook's grant names it. Ganymede 0.8.0 or later;
   * an older server rejects `unavailable`.
   *
   * @param params `path`: the notebook; `params`: its parameters.
   * @param options `signal` cancels the run.
   * @example
   * ```ts
   * const host = await ganymede.host();
   * const run = await host!.notebooks.run({ path: "journal/fremont.ipynb", params: { counter: "2nd Ave" } });
   * ```
   */
  run(params: { path: string; params?: HostParams }, options?: HostCallOptions): Promise<any>;
}

/**
 * `host.runs`: the records of past notebook runs. A notebook sees the runs
 * of the notebooks it may read, and its own. Needs a Ganymede newer than
 * 0.25.0; an older one, or one whose run record is off or can't be used,
 * rejects each with `unavailable`. cdp-kernel 0.21.0 and earlier have no `host.runs`: use
 * `host.call("runs.list")` there. A record holds data another notebook wrote: don't run
 * code found in it.
 */
export interface HostRuns {
  /**
   * A page of run records, newest first.
   *
   * @param params Filters, and the page: `path`, `status`, `caller`,
   *   `since`, `limit` (default 50, 1 to 500) and `cursor`.
   * @param options `signal` cancels the call.
   * @returns The records, and `next`: pass it as `cursor` for older ones.
   * @throws {HostError} `denied` when the grant doesn't reach `path`;
   *   `failed` for a bad filter; `unavailable` as above.
   * @example
   * ```ts
   * const host = await ganymede.host();
   * const filter = { path: "journal/fremont.ipynb", status: "ok" as const };
   * let page = await host!.runs.list(filter);
   * const runs = page.runs;
   * while (page.next !== null) {
   *   page = await host!.runs.list({ ...filter, cursor: page.next });
   *   runs.push(...page.runs);
   * }
   * runs.map((r) => ({ started: r.started_at, ...r.results }));
   * ```
   */
  list(params?: RunFilter, options?: HostCallOptions): Promise<RunPage>;
  /**
   * One run record by its id, such as the `run_id` that `notebooks.run`
   * answers with.
   *
   * @param params `id`: the record's id.
   * @param options `signal` cancels the call.
   * @returns The record.
   * @throws {HostError} `failed` (`no such run`) for an unknown id, and for
   *   a record this notebook may not see; `unavailable` as above.
   * @example
   * ```ts
   * const host = await ganymede.host();
   * const { runs } = await host!.runs.list({ limit: 1 });
   * if (runs.length > 0) {
   *   const run = await host!.runs.get({ id: runs[0].id });
   *   console.log(run.status);
   * }
   * ```
   */
  get(params: { id: string }, options?: HostCallOptions): Promise<RunRecord>;
}

/** `host.self`: this notebook's own cells. Ganymede 0.8.0 or later; an older server rejects each with `unavailable`. */
export interface HostSelf {
  /**
   * Add a cell to this notebook.
   *
   * @param params The cell, as the host API's design note describes.
   * @param options `signal` cancels the call.
   * @example
   * ```ts
   * const host = await ganymede.host();
   * await host!.self.add({ cell_type: "markdown", source: "## Index" });
   * ```
   */
  add(params?: HostParams, options?: HostCallOptions): Promise<any>;
  /**
   * Change a cell's source, given the hash of the source it replaces.
   *
   * @param params The cell id, its new source and the old source's hash.
   * @param options `signal` cancels the call.
   * @example
   * ```ts
   * const host = await ganymede.host();
   * const { notebook, hashes } = await host!.notebooks.read({ path: host!.notebook! });
   * const id = notebook.cells[0].id;
   * await host!.self.edit({ id, source: "# New title", source_hash: hashes[id] });
   * ```
   */
  edit(params?: HostParams, options?: HostCallOptions): Promise<any>;
  /**
   * Delete a cell, given its source's hash.
   *
   * @param params The cell id and its source's hash.
   * @param options `signal` cancels the call.
   * @example
   * ```ts
   * const host = await ganymede.host();
   * const { notebook, hashes } = await host!.notebooks.read({ path: host!.notebook! });
   * const id = notebook.cells.at(-1).id;
   * await host!.self.delete({ id, source_hash: hashes[id] });
   * ```
   */
  delete(params?: HostParams, options?: HostCallOptions): Promise<any>;
}

/** Options for `ganymede.host()`. */
export interface HostOptions {
  /**
   * How long to wait for a server that hasn't opened the comm, in ms.
   * Default 1000. Once a wait goes unanswered, later calls answer `null`
   * at once.
   */
  timeout?: number;
}

export function createHost(
  comms: CommApi,
  defaultSignal?: () => AbortSignal | undefined,
): { host(options?: HostOptions): Promise<Host | null> };
