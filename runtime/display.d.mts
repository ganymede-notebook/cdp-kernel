import type { CommApi, Comms } from "./comm.d.mts";
import type { DeviceOptions, KernelDevice } from "./device.d.mts";
import type { Host, HostCallOptions, HostError, HostErrorCode, HostNotebooks, HostOptions, HostRuns, HostSelf, NotebookEntry, NotebookHit, NotebookSearch, RunCallerKind, RunChecks, RunFilter, RunPage, RunRecord, RunStatus } from "./host.d.mts";
import type { Widget, WidgetOptions } from "./widget.d.mts";
import type { Control, Controls, Interaction } from "./controls.d.mts";
import type { Sql, SqlColumn, SqlFragment, SqlResult } from "./sql.d.mts";

export type { Control, Controls, Interaction };
export type { Sql, SqlColumn, SqlFragment, SqlResult };
export type { CommApi, Host, HostCallOptions, HostError, HostErrorCode, HostNotebooks, HostOptions, HostRuns, HostSelf, NotebookEntry, NotebookHit, NotebookSearch, RunCallerKind, RunChecks, RunFilter, RunPage, RunRecord, RunStatus, Widget, WidgetOptions };

/**
 * The symbol a class implements to choose how its instances appear. At
 * runtime it is `Symbol.for("Jupyter.display")`, so a library can use that
 * form without the `ganymede` global.
 */
export const $display: unique symbol;

/**
 * A Jupyter MIME bundle: media type to content, such as
 * `{ "text/plain": "42", "text/html": "<b>42</b>" }`. Binary images are
 * base64 strings; JSON types (`application/json`, Vega-Lite) are objects.
 */
export type MediaBundle = { [mediaType: string]: unknown };

export interface DisplayHost {
  /** Called on each read of ganymede.signal (#656). */
  signalRead?: () => void;
  /** Runs kernel work that calls a cell's callbacks as no cell's (#656). */
  detached?: <T>(fn: () => T) => T;
  inspect: (value: unknown) => string;
  base64: (bytes: Uint8Array) => string;
  readFile: (path: string) => Uint8Array;
  send: (msgType: string, content: object, metadata: object, buffers: Uint8Array[]) => void;
  input: (prompt: string, password: boolean) => string | null;
  /** The run's parameters as JSON text, or `undefined` when there are none. */
  params?: () => string | undefined;
  /** cdp-kernel's version, as `cdp-kernel version` prints it. */
  version?: () => string | undefined;
  /** The target's name and the runtime's version, or `""` for a version it can't tell. */
  runtime?: () => { name: string; version: string };
  /** The target's shell session (cdp-kernel#645); none where processes can't start. */
  shell?: () => Promise<{ run(script: string, options: { env?: Record<string, string | undefined>; show?: boolean }): Promise<ShellResult> }>;
}

/** The MIME type of a named result: `{ name, value }`. */
export const RESULT_MIME: "application/vnd.ganymede.result+json";

/** A JSON value, as `JSON.parse` returns it. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** Options for `ganymede.table`. */
export interface TableOptions {
  /** Rows to embed: default 1,000, at most 10,000, and never past 1 MB of JSON. */
  limit?: number;
  /** The columns to show, in order. Names an array of arrays' columns. */
  columns?: string[];
  /** A caption for the table. */
  title?: string;
}

/** Options for `ganymede.chart` with a Vega-Lite or Vega spec. */
export interface ChartOptions {
  /**
   * Also keep the spec under its Vega MIME type, for a frontend that
   * draws Vega itself. Default `false`: the SVG and a text summary only.
   */
  spec?: boolean;
}

/** Options of `ganymede.sh`. */
export interface ShellOptions {
  /** Environment variables for this call only; `undefined` unsets one. */
  env?: Record<string, string | undefined>;
  /** Show the output as it comes, as a shell cell does. Default `false`. */
  show?: boolean;
  /** Reject when the script doesn't exit 0. Default `true`. */
  check?: boolean;
}

/** How a shell cell or a `ganymede.sh` call ended. */
export interface ShellResult {
  /** The exit status, or `null` when a signal ended bash. */
  readonly code: number | null;
  /** The signal that ended bash, such as `"SIGTERM"`, else `null`. */
  readonly signal: string | null;
  /** Everything the script wrote to standard output. */
  readonly stdout: string;
  /** Everything it wrote to standard error. */
  readonly stderr: string;
  /** How long it took, in milliseconds. */
  readonly ms: number;
  /** `stdout` parsed as JSON. */
  json(): any;
  /** The lines of `stdout`, without the empty one after the last newline. */
  lines(): string[];
  /** `stdout`. */
  toString(): string;
}

/** Options for `ganymede.display`. */
export interface DisplayOptions {
  /**
   * Send a plain object as the MIME bundle itself instead of formatting
   * it. Default `false`.
   */
  raw?: boolean;
  /**
   * Replace every earlier output that has the same `display_id`, including
   * one shown by an earlier cell, instead of adding an output. Needs
   * `display_id`. Default `false`.
   */
  update?: boolean;
  /** An id that a later display with `update: true` can replace. */
  display_id?: string;
}

/** A value that renders as rich output: it has a `[ganymede.$display]` method. */
export interface Displayable {
  /** Returns the value's MIME bundle, or a promise of one. */
  [$display]: () => MediaBundle | Promise<MediaBundle>;
}

/**
 * `ganymede.tex`: a tagged template, or a plain call with one string of TeX
 * or one value with a `toTeX()` method. `inline` takes the same forms.
 */
export interface TexTemplate {
  (strings: TemplateStringsArray, ...values: unknown[]): Displayable;
  (tex: string | { toTeX(): string }): Displayable;
  /**
   * The same as `ganymede.tex`, but wraps the TeX in `$...$`, for math in
   * a line of text, instead of `$$...$$`.
   */
  inline: {
    (strings: TemplateStringsArray, ...values: unknown[]): Displayable;
    (tex: string | { toTeX(): string }): Displayable;
  };
}

/**
 * The `ganymede` global, also named `jupyter`: how values appear in the
 * notebook. The same object as `Deno.jupyter` in `deno jupyter`.
 */
export interface GanymedeNamespace {
  /**
   * Show a value now, in the middle of a cell, or replace one shown
   * earlier. The value can be anything a cell could end with: a template
   * from `md`, `html` or `svg`, an image, a widget, an object with a
   * `[ganymede.$display]` method, or a plain value, shown as text.
   *
   * @param obj The value to show.
   * @param options `display_id` and `update` to replace an earlier output;
   *   `raw` to send a plain object as the MIME bundle itself.
   * @returns Resolves once the output is sent. Without `await` the output
   *   still appears, but later output in the cell can appear before it.
   * @example
   * ```ts cell
   * const bar = (pct: number) => ganymede.html`<progress value="${pct}" max="100"></progress>`;
   * await ganymede.display(bar(0), { display_id: "download" });
   * for (let pct = 25; pct <= 100; pct += 25) {
   *   await new Promise((resolve) => setTimeout(resolve, 500));
   *   await ganymede.display(bar(pct), { display_id: "download", update: true });
   * }
   * ```
   * @example
   * ```ts cell
   * // A MIME bundle sent as is: JupyterLab renders it as a JSON tree.
   * const user = { name: "Ada", active: true };
   * await ganymede.display(
   *   { "application/json": user, "text/plain": JSON.stringify(user) },
   *   { raw: true },
   * );
   * ```
   * @see ganymede-api.md#showing-output-with-display
   */
  display(obj: unknown, options?: DisplayOptions): Promise<void>;
  /**
   * A tagged template that renders as Markdown. Interpolated values are
   * inserted as is, without escaping.
   *
   * @returns A value that shows as `text/markdown` as a cell's result or
   *   through `display`.
   * @example
   * ```ts cell
   * const scores = { Ada: 92, Grace: 88 };
   * const rows = Object.entries(scores).map(([n, s]) => `| ${n} | ${s} |`).join("\n");
   * ganymede.md`| Name | Score |
   * | --- | --- |
   * ${rows}`;
   * ```
   * @see ganymede-api.md#markdown
   */
  md(strings: TemplateStringsArray, ...values: unknown[]): Displayable;
  /**
   * A tagged template that renders as HTML. Interpolated values are
   * inserted as is, without escaping: escape text from users, files or
   * the network yourself.
   *
   * @returns A value that shows as `text/html`.
   * @example
   * ```ts cell
   * const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
   * const comment = "<script>alert(1)</script>";
   * ganymede.html`<p>${escape(comment)}</p>`;
   * ```
   * @see ganymede-api.md#html
   */
  html(strings: TemplateStringsArray, ...values: unknown[]): Displayable;
  /**
   * A tagged template that renders as SVG. Include the `xmlns` attribute.
   * Interpolated values are inserted as is, without escaping.
   *
   * @returns A value that shows as `image/svg+xml`.
   * @example
   * ```ts cell
   * const data = [4, 8, 15, 16];
   * const bars = data.map((v, i) => `<rect x="${i * 20}" y="${40 - v * 2}" width="16" height="${v * 2}"/>`).join("");
   * ganymede.svg`<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40">${bars}</svg>`;
   * ```
   * @see ganymede-api.md#svg
   */
  svg(strings: TemplateStringsArray, ...values: unknown[]): Displayable;
  /**
   * Display math written in TeX, as a tagged template or a call with one
   * string or one value with a `toTeX()` method. Interpolated values are
   * inserted as is, without escaping; a value with a `toTeX()` method, such
   * as a nerdamer expression, is inserted as its TeX. The template's raw
   * text is used, so write `\frac` with one backslash. cdp-kernel addition,
   * not in `deno jupyter`.
   *
   * @returns A value that shows as `text/latex`, wrapped in `$$...$$`, with
   *   the TeX source as `text/plain`. `ganymede.tex.inline` wraps in `$...$`.
   * @throws {TypeError} A plain call that is not given one string or one value
   *   with a `toTeX()` method.
   * @example
   * ```ts cell
   * const root = String.raw`\sqrt{b^2 - 4ac}`;
   * ganymede.tex`x = \frac{-b \pm ${root}}{2a}`;
   * ```
   * @see ganymede-api.md#math-tex
   */
  tex: TexTemplate;
  /**
   * Show a PNG or JPEG. The format is read from the bytes, not the file
   * name.
   *
   * @param obj A file path, relative to the notebook's directory, or the
   *   image's bytes.
   * @returns A value that shows as `image/png` or `image/jpeg`.
   * @throws {TypeError} The bytes are not PNG or JPEG, or the path can't
   *   be read.
   * @availability Paths need a file system: on workerd pass
   *   bytes.
   * @example
   * ```ts
   * ganymede.image("./chart.png");
   * ```
   * @example
   * ```ts cell
   * const response = await fetch("https://www.python.org/static/img/python-logo.png");
   * ganymede.image(new Uint8Array(await response.arrayBuffer()));
   * ```
   * @see ganymede-api.md#images
   */
  image(obj: string | Uint8Array): Displayable;
  /**
   * The symbol a class implements to choose how its instances appear. The
   * method returns a MIME bundle, or a promise of one. It is used for a
   * cell's result, `display` and `format`, but not for objects nested in
   * other values. At runtime it is `Symbol.for("Jupyter.display")`.
   *
   * @example
   * ```ts cell
   * class Temperature {
   *   celsius: number;
   *   constructor(celsius: number) {
   *     this.celsius = celsius;
   *   }
   *   [ganymede.$display]() {
   *     return { "text/plain": `${this.celsius}°C`, "text/html": `<b>${this.celsius}°C</b>` };
   *   }
   * }
   * new Temperature(21);
   * ```
   * @see ganymede-api.md#custom-display-for-your-own-classes
   */
  $display: typeof $display;
  /**
   * The MIME bundle that displaying a value would send, without showing
   * anything. For plain values `text/plain` holds terminal color codes,
   * as the notebook shows them.
   *
   * @param obj The value to format.
   * @returns The bundle, for example `{ "text/plain": "\x1b[33m42\x1b[39m" }`
   *   for `42`.
   * @example
   * ```ts cell
   * const bundle = await ganymede.format(ganymede.md`# Weekly report`);
   * bundle["text/markdown"]; // "# Weekly report"
   * ```
   * @see ganymede-api.md#getting-a-bundle-with-format
   */
  format(obj: unknown): Promise<MediaBundle>;
  /**
   * Send a raw Jupyter message on the kernel's output channel (IOPub), as a
   * reply to the running cell. The other helpers are built on it. It does
   * not check the message: a wrong field is ignored or mishandled by the
   * frontend.
   *
   * @param msgType An IOPub message type, such as `"clear_output"` or
   *   `"display_data"`.
   * @param content The message content, as the messaging spec defines it
   *   for `msgType`.
   * @param options `metadata` for the message, and binary `buffers`.
   * @example
   * ```ts cell
   * // Count down in place: clear_output with wait avoids a flicker.
   * for (const n of [3, 2, 1]) {
   *   ganymede.broadcast("clear_output", { wait: true });
   *   await ganymede.display(ganymede.md`Launching in **${n}**…`);
   *   await new Promise((resolve) => setTimeout(resolve, 1000));
   * }
   * ```
   * @see ganymede-api.md#raw-messages-with-broadcast
   */
  broadcast(
    msgType: string,
    content: object,
    options?: { metadata?: object; buffers?: Uint8Array[] },
  ): void;
  /**
   * Show rows and columns as a table. The output has Ganymede's table
   * type, `application/vnd.dataresource+json` (Table Schema fields, up to
   * `limit` rows as JSON, and the total row count), which the Ganymede
   * apps show with sorting and paging; a plain HTML table of the first
   * and last rows for JupyterLab and VS Code; and a text summary of each
   * column's type and range for agents and consoles.
   *
   * An Arrow table, a Polars DataFrame or a DuckDB result also shows this
   * way when it is a cell's value; pass one here to set `limit`,
   * `columns` or `title`.
   *
   * @param value An array of row objects, an array of arrays (name them
   *   with `columns`), an Arrow table (apache-arrow, duckdb-wasm), a
   *   Polars DataFrame, or a `@duckdb/node-api` result.
   * @param options `limit`: rows to embed, default 1,000, at most 10,000,
   *   and never more than 1 MB of JSON. `columns`: which columns, in order.
   *   `title`: a caption.
   * @throws {TypeError} `value` isn't one of those, or `limit` isn't a
   *   whole number.
   * @example
   * ```ts cell
   * const moons = [
   *   { moon: "Io", radius_km: 1821.6, discovered: new Date("1610-01-08") },
   *   { moon: "Europa", radius_km: 1560.8, discovered: new Date("1610-01-08") },
   *   { moon: "Ganymede", radius_km: 2634.1, discovered: new Date("1610-01-07") },
   * ];
   * ganymede.table(moons, { title: "Galilean moons" });
   * ```
   * @see ganymede-api.md#tables
   */
  table(value: unknown, options?: TableOptions): Displayable;
  /**
   * Run SQL on an in-memory [DuckDB](https://duckdb.org) database, as a
   * tagged template: each `${value}` becomes a bound parameter, never
   * query text, so values can't change the query. Resolves to a
   * `SqlResult`, which shows as a table and has `columns` and `rows`.
   *
   * The database opens on the first query and lasts until the kernel
   * restarts or `ganymede.sql.close()`. DuckDB reads CSV, Parquet and JSON
   * files by path or URL; `ganymede.sql.load` makes a table from rows the
   * notebook already has. An interrupt stops a running query.
   *
   * @throws {TypeError} Called as a function rather than a tag.
   * @availability Node, Deno and Bun use `@duckdb/node-api`; the browser
   *   target (the Ganymede apps) uses duckdb-wasm from a CDN. Not on
   *   workerd.
   * @example
   * ```ts cell
   * const min = 2000;
   * await ganymede.sql`
   *   select moon, radius_km
   *   from (values ('Io', 1821.6), ('Ganymede', 2634.1), ('Callisto', 2410.3)) as m(moon, radius_km)
   *   where radius_km > ${min}
   *   order by radius_km desc`;
   * ```
   * @see ganymede-api.md#sql-with-duckdb
   */
  readonly sql: Sql;
  /**
   * Draw a chart in the kernel as one SVG, with its title and legend
   * inside, plus a text summary for readers that can't see it. The SVG
   * shows the same in the Ganymede apps, JupyterLab, VS Code and a
   * published page. Text and axes are drawn in `currentColor`: the
   * notebook's text color in the Ganymede apps, black in JupyterLab.
   *
   * Pass a [Vega-Lite](https://vega.github.io/vega-lite/) or Vega spec
   * (or a vega-lite-api chart), or the
   * [Observable Plot](https://observablehq.com/plot/) module and the
   * options you would give `Plot.plot`. Plot's `title`, `subtitle`,
   * `caption` and the color legend (`legend: true`, `"swatches"` or
   * `"ramp"`) are drawn into the SVG; other scales' legends are left
   * out. An SVG element shows as it is.
   *
   * A [Plotly](https://plotly.com/javascript/) figure, `{ data, layout }`
   * whose `data` is an array of trace objects and that has none of a
   * Vega-Lite spec's keys (`mark`, `layer`, `$schema`...), is sent as
   * `application/vnd.plotly.v1+json`, with an HTML form that loads
   * plotly.js from its CDN and a text summary. Nothing loads in the
   * kernel for it, so it works on every runtime.
   *
   * vega and vega-lite (version 6), and linkedom for Plot where there is
   * no DOM, load through the cell's import on first use. A chart past
   * 2 MB of SVG logs a warning: aggregate or sample first.
   *
   * @param chart A Vega-Lite or Vega spec, a Plotly figure, the Plot
   *   module, or an SVG element.
   * @param options With a spec, `ChartOptions`; with Plot, Plot's options.
   * @throws {TypeError} `chart` is none of those, or Plot comes without
   *   options.
   * @example
   * ```ts cell
   * ganymede.chart({
   *   title: "Galilean moons",
   *   data: { values: [
   *     { moon: "Io", radius_km: 1821.6 },
   *     { moon: "Europa", radius_km: 1560.8 },
   *     { moon: "Ganymede", radius_km: 2634.1 },
   *     { moon: "Callisto", radius_km: 2410.3 },
   *   ] },
   *   mark: "bar",
   *   encoding: {
   *     x: { field: "moon", sort: "-y" },
   *     y: { field: "radius_km", type: "quantitative" },
   *   },
   * });
   * ```
   * @see ganymede-api.md#charts
   */
  chart(chart: object, options?: ChartOptions | Record<string, unknown>): Displayable;
  /**
   * Run a `bash` script, in the same session as the notebook's `%%bash`
   * cells: its working directory, variables and functions carry over from
   * one to the next. Calls run one at a time, in the order they were made.
   * A call resolves once all of the output is in, so a background process
   * whose output isn't redirected keeps it waiting. An interrupt ends the
   * running script.
   *
   * @param script The script, as `bash` reads it.
   * @param options `env`: variables for this call only (`undefined` unsets). `show`: show the output
   *   as it comes. `check: false`: resolve whatever the exit status.
   * @returns The exit status and output.
   * @throws {ShellCellError} The script didn't exit 0 (`check: false`
   *   resolves instead; the error's `result` has the output), printed more
   *   than 256 MB, or shell cells are off or can't run here.
   * @availability Node, Deno and Bun kernels installed with `--shell-cells`.
   * @example
   * ```ts
   * const branch = (await ganymede.sh("git branch --show-current")).stdout.trim();
   * ```
   * @example
   * ```ts
   * const found = await ganymede.sh('grep -c error "$LOG"', { env: { LOG: "app.log" }, check: false });
   * found.code;
   * ```
   * @see ganymede-api.md#shell-commands-ganymede-sh
   */
  sh(script: string, options?: ShellOptions): Promise<ShellResult>;
  /**
   * An `AbortSignal` that an interrupt aborts, so code waiting on something
   * only it can end can stop and clean up. Each cell gets its own, as does
   * a comm handler that starts while no cell runs. Read it once when the
   * work starts: a later read gets the signal of whatever started last.
   * The abort reason is a `DOMException` named `AbortError`.
   *
   * @example
   * ```ts
   * const response = await fetch("https://example.com/large.csv", { signal: ganymede.signal });
   * ```
   * @example
   * ```ts
   * const signal = ganymede.signal;
   * const ask = ganymede.comm.open("my.app", { question: "ready?" });
   * const answer = await new Promise((resolve, reject) => {
   *   ask.onMsg((m) => resolve(m.data));
   *   signal.addEventListener("abort", () => { ask.close(); reject(signal.reason); }, { once: true });
   * });
   * ```
   * @see ganymede-api.md#stopping-on-interrupt-ganymede-signal
   */
  readonly signal: AbortSignal;
  /**
   * Jupyter comms: message channels to the frontend outside cell
   * execution. Its methods are in the widgets and comms reference.
   *
   * @see widgets.md#comms
   */
  comm: CommApi;
  /**
   * Create an [anywidget](https://anywidget.dev)-compatible [widget
   * model](widgets-reference.md#widget-model). Display it (or end the
   * cell with it) to show a view.
   *
   * @param options The view module, its CSS, and the initial state.
   * @returns The model, synced with every view of it.
   * @throws {TypeError} `options.esm` is not a string.
   * @availability The frontend needs the [anywidget](https://anywidget.dev) extension.
   * @example
   * ```ts cell
   * const counter = ganymede.widget({
   *   esm: `export default {
   *     render({ model, el }) {
   *       const button = document.createElement("button");
   *       const update = () => {
   *         button.textContent = "count is " + model.get("count");
   *       };
   *       button.onclick = () => {
   *         model.set("count", model.get("count") + 1);
   *         model.save_changes();
   *       };
   *       model.on("change:count", update);
   *       update();
   *       el.append(button);
   *     },
   *   };`,
   *   state: { count: 0 },
   * });
   * counter; // the cell's result: displays the widget
   * ```
   * @see widgets.md#a-first-widget-a-counter
   */
  widget(options: WidgetOptions): Widget;
  /**
   * Ready-made [widget](widgets-reference.md#widget-model) controls (`slider`,
   * `dropdown`, `checkbox`, `color`, `text`) and `interact`, which reruns a
   * function and replaces its output as the controls change. Their methods
   * are in the `Controls` section below.
   *
   * @availability Wherever `ganymede.widget` does; the frontend needs the
   *   [anywidget](https://anywidget.dev) extension.
   * @example
   * ```ts cell
   * const slider = ganymede.controls.slider({ label: "Samples", min: 10, max: 1000, step: 10, value: 100 });
   * slider; // the cell's result: displays the slider
   * ```
   * @see widgets.md#ready-made-controls
   */
  controls: Controls;
  /**
   * The parameters of this run: a frozen object, empty unless whoever
   * started the kernel passed some, such as `ganymede execute -p
   * counter="2nd Ave"`. They arrive as a JSON object in the kernel's
   * `GANYMEDE_PARAMS` environment variable. Take defaults with
   * destructuring, so the notebook also runs on its own.
   *
   * @throws {TypeError} `GANYMEDE_PARAMS` is set but isn't a JSON object.
   * @availability Node, Deno, Bun and workerd read the kernel's
   *   environment; the browser target takes `params` from its options.
   * @example
   * ```ts cell
   * const { counter = "Fremont", days = 30 } = ganymede.params as { counter?: string; days?: number };
   * `${counter}, last ${days} days`;
   * ```
   * @see ganymede-api.md#parameters-and-named-results
   */
  readonly params: { readonly [name: string]: JsonValue };
  /**
   * The version of cdp-kernel running this cell, as `cdp-kernel version`
   * prints it. The same on every target.
   *
   * @availability Every target.
   * @example
   * ```ts cell
   * ganymede.version;
   * ```
   * @see ganymede-api.md#version-and-runtime
   */
  readonly version: string;
  /**
   * The target the cell runs on and that runtime's version: a frozen
   * `{ name, version }`. `name` is `"node"`, `"deno"`, `"bun"`,
   * `"workerd"` or `"browser"`. `version` is the runtime's own
   * version (`"22.12.0"` for Node, for example) where the target can tell,
   * and `""` where it can't: workerd and the browser target.
   *
   * @availability Every target.
   * @example
   * ```ts cell
   * ganymede.runtime;
   * ```
   * @see ganymede-api.md#version-and-runtime
   */
  readonly runtime: { readonly name: string; readonly version: string };
  /**
   * Publish a value under a name, as an output that a run's caller reads
   * by name instead of parsing outputs: `ganymede execute --results`, or
   * another notebook. The output has the MIME type
   * `application/vnd.ganymede.result+json` holding `{ name, value }`, and
   * a `text/plain` line `name = value` for frontends that don't know the
   * type. When a name is published twice, readers take the last one.
   *
   * @param name The result's name.
   * @param value Any value `JSON.stringify` accepts; it is stored as JSON,
   *   so a `Date` becomes its ISO string.
   * @throws {TypeError} `name` is empty, or `value` isn't JSON (a
   *   function, `undefined`, a `BigInt` or a cycle).
   * @example
   * ```ts cell
   * const counts = [3120, 2890, 2410];
   * ganymede.result("weekday_drop", (counts[2] - counts[0]) / counts[0]);
   * ganymede.result("counts", counts);
   * ```
   * @see ganymede-api.md#parameters-and-named-results
   */
  result(name: string, value: unknown): void;
  /**
   * The Ganymede server running this kernel, through its host API: read,
   * search and (when granted) run other notebooks under its root, and read
   * the records of past runs. The server opens a comm to the kernel when
   * it starts; this resolves to `null` when none answers, as under plain
   * Jupyter.
   *
   * Each call returns a promise and takes `{ signal }`, by default
   * `ganymede.signal`, so an interrupt cancels it. A failed call rejects
   * with a `HostError` whose `code` says why: `denied` for a notebook or
   * method this notebook isn't granted.
   *
   * @param options `timeout`: how long to wait for a server, in ms.
   * @throws {HostError} `cancelled` when an interrupt ends the wait.
   * @example
   * ```ts
   * const host = await ganymede.host();
   * if (host) {
   *   const { hits } = await host.notebooks.search({ query: "weekday drop", dir: "journal" });
   *   hits.map((h) => `${h.path}: ${h.excerpt}`);
   * }
   * ```
   * @see ganymede-api.md#other-notebooks-ganymede-host
   */
  host(options?: HostOptions): Promise<Host | null>;
  /**
   * The class of the errors that calls on `ganymede.host()`'s result reject
   * with, for `instanceof`. Its `code` says why a call failed.
   *
   * @example
   * ```ts
   * const host = await ganymede.host();
   * try {
   *   await host?.notebooks.read({ path: "journal/a.ipynb" });
   * } catch (err) {
   *   if (!(err instanceof ganymede.HostError)) throw err;
   *   console.log(err.code); // "denied" when the grant doesn't reach it
   * }
   * ```
   * @see ganymede-api.md#other-notebooks-ganymede-host
   */
  readonly HostError: typeof HostError;
  /**
   * The device that shows this notebook, where an app answers for it: its
   * clipboard, dialogs, files and more. It always resolves to a device.
   * In the Ganymede apps' own kernel it is the app's device, in releases
   * after 0.25.0. Before that, use the `device` global there.
   * With no app answering, `available` is `false`, `has()` is `false`, and
   * every call rejects with a `DeviceError` whose `code` is `unavailable`.
   *
   * @param options `timeout`: how long to wait for an app, in ms. With no app to ask, the answer is immediate.
   * @example
   * ```ts
   * const device = await ganymede.device();
   * if (device.has("clipboard.writeText")) await device.clipboard.writeText("from a cell");
   * ```
   * @see ganymede-api.md#the-device-ganymede-device
   */
  device(options?: DeviceOptions): Promise<KernelDevice>;
}

/** The older name of {@link GanymedeNamespace}. */
export type JupyterNamespace = GanymedeNamespace;

export interface Jupyter {
  namespace: GanymedeNamespace;
  broadcastResult(executionCount: number, result: unknown): Promise<void>;
  /** format without awaiting; a $display method's promise is returned as is. */
  formatNow(obj: unknown): unknown;
  confirm(message?: string): boolean;
  prompt(message?: string, defaultValue?: string, options?: { password?: boolean }): string | null;
  /**
   * Routes a frontend comm message into the kernel's comms. `ownSignal`
   * (no cell is running) gives its handlers their own ganymede.signal.
   */
  commDispatch(
    msgType: string,
    content: { [key: string]: unknown },
    metadata: { [key: string]: unknown },
    buffers: Uint8Array[],
    ownSignal?: boolean,
  ): Promise<boolean>;
  /** A %%sql cell's statements, on ganymede.sql's database (#646). */
  sqlCell(statements: { strings: string[]; values: unknown[] }[]): Promise<unknown>;
  /** A new ganymede.signal: a cell is starting (#421). */
  startCell(): void;
  /**
   * Aborts the running comm handlers' ganymede.signal, and the last cell's
   * unless `cellRunning` is false: the kernel was interrupted.
   */
  abortSignal(cellRunning?: boolean): void;
}

export function shellFailure(result: ShellResult): Error;
export function escapeHTML(str: string): string;
export function isJpg(obj: unknown): boolean;
export function isPng(obj: unknown): boolean;
export function createJupyter(host: DisplayHost): Jupyter;
