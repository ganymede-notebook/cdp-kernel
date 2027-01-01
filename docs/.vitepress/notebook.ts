// Shows docs examples as notebook cells with the output they really
// produced.
//
// A page opts in with a comment naming its notebook:
//
//   <!-- notebook: notebooks/getting-started.ipynb -->
//
// and marks the code blocks that are cells with `cell` after the language
// (```ts cell). `npm run docs:notebooks` (run-notebooks.ts) builds that
// notebook from the page and runs it on the kernel; the build here then
// shows each marked block as a cell with the outputs saved in the notebook.
// The Markdown stays the source, so the page still reads normally on GitHub,
// and readers can download the notebook. A marked block with no matching
// cell fails the build, so the docs never show code that wasn't run.
//
// A page can also show a whole notebook that already has outputs, such as
// the ones in examples/, with a line of its own:
//
//   @[notebook](../examples/moma-collection.node.ipynb)
//
// GitHub shows that line as a link to the notebook, which it renders.
import fs from "node:fs";
import path from "node:path";
import katex from "katex";
import type MarkdownIt from "markdown-it";

export interface Output {
  output_type: "stream" | "execute_result" | "display_data" | "error";
  name?: string;
  text?: string | string[];
  data?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  execution_count?: number | null;
  ename?: string;
  evalue?: string;
  traceback?: string[];
}

export interface Cell {
  cell_type: "code" | "markdown" | "raw";
  source: string | string[];
  outputs?: Output[];
  execution_count?: number | null;
  metadata?: Record<string, unknown>;
}

/** A widget model as JupyterLab saves it in notebook metadata. */
export interface WidgetModel {
  model_module: string;
  model_name: string;
  state: Record<string, unknown>;
  buffers?: { path: (string | number)[]; data: string; encoding: "base64" | "hex" }[];
}

export interface Notebook {
  cells: Cell[];
  metadata: {
    kernelspec?: { name: string; display_name: string };
    widgets?: { "application/vnd.jupyter.widget-state+json"?: { state: Record<string, WidgetModel> } };
  };
}

/**
 * A widget output's model as of its own cell, which the docs runner saves
 * in the output's metadata (run_notebook.py): its state and binary
 * buffers, the custom messages the kernel sent its views, and what the
 * runner sent as the view, in words.
 */
export interface WidgetSnapshot {
  state: Record<string, unknown>;
  buffers?: WidgetModel["buffers"];
  messages?: { content: unknown; buffers?: string[] }[];
  view_sent?: string;
}

/** State keys a model never changes, which the docs runner leaves out of
 * each output's snapshot (FIXED in run_notebook.py). */
const fixedKeys = new Set(["_esm", "_css", "_anywidget_id", "_model_name", "_model_module",
  "_model_module_version", "_view_name", "_view_module", "_view_module_version"]);

/** A notebook's saved widget models, by model id. */
const widgetModels = (notebook: Notebook) =>
  notebook.metadata.widgets?.["application/vnd.jupyter.widget-state+json"]?.state ?? {};

export const markerRE = /^<!--\s*notebook:\s*(\S+\.ipynb)\s*-->\s*$/m;

/** A comment scripting what a widget's view sends (run-notebooks.ts). */
export const viewSendsRE = /^<!--\s*view sends for ([^:]+):\s*(\[[\s\S]*\])\s*-->\s*$/;

export const join = (s: string | string[] | undefined) => (Array.isArray(s) ? s.join("") : (s ?? ""));

/** A cell's source compared loosely: trailing whitespace doesn't matter. */
export const normalize = (s: string) => s.replace(/\s+$/, "");

/** Whether a fence's info string (`ts cell`) marks it as a notebook cell. */
export const isCell = (info: string) => /^\S+\s+cell\b/.test(info.trim());

const escapeHTML = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

// SGR colors as Node's util.inspect and Deno.inspect emit them.
const sgrClass: Record<number, string> = {
  1: "b", 2: "dim", 3: "i", 4: "u",
  30: "black", 31: "red", 32: "green", 33: "yellow", 34: "blue", 35: "magenta", 36: "cyan", 37: "white",
  90: "gray", 91: "red", 92: "green", 93: "yellow", 94: "blue", 95: "magenta", 96: "cyan", 97: "white",
};

/** Plain text with ANSI color codes, as HTML spans. */
export function ansiToHTML(text: string): string {
  let fg = "";
  const styles = new Set<string>();
  let out = "";
  for (const [i, part] of text.split(/\x1b\[([0-9;]*)m/).entries()) {
    if (i % 2 === 1) {
      for (const code of (part || "0").split(";").map(Number)) {
        if (code === 0) (fg = ""), styles.clear();
        else if (code === 22) styles.delete("b"), styles.delete("dim");
        else if (code === 23) styles.delete("i");
        else if (code === 24) styles.delete("u");
        else if (code === 39) fg = "";
        else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) fg = sgrClass[code];
        else if (sgrClass[code]) styles.add(sgrClass[code]);
      }
      continue;
    }
    if (!part) continue;
    const classes = [fg, ...styles].filter(Boolean).map((c) => `ansi-${c}`);
    out += classes.length ? `<span class="${classes.join(" ")}">${escapeHTML(part)}</span>` : escapeHTML(part);
  }
  return out;
}

const dataURI = (mime: string, data: string) => `data:${mime};base64,${data.replace(/\s+/g, "")}`;

/**
 * A `text/latex` output as MathML, which browsers draw with no script or
 * stylesheet: each $$...$$ is display math, each $...$ inline math, and the
 * text around them stays text. TeX that KaTeX can't read fails the build.
 */
function mathHTML(latex: string): string {
  // split() with two groups gives text, display, inline, text, and so on.
  const parts = latex.trim().split(/\$\$([\s\S]+?)\$\$|\$([^$]+?)\$/);
  let out = "";
  for (let i = 0; i < parts.length; i += 3) {
    out += escapeHTML(parts[i]);
    const tex = parts[i + 1] ?? parts[i + 2];
    if (tex !== undefined) out += katex.renderToString(tex, { displayMode: parts[i + 1] !== undefined, output: "mathml" });
  }
  return `<div class="nb-math">${out}</div>`;
}

/** The types below text/html that renderOutput can show. */
const otherMimes = ["image/svg+xml", "image/png", "image/jpeg", "image/gif", "application/vnd.vegalite.v5+json",
  "application/vnd.vegalite.v4+json", "application/vnd.plotly.v1+json", "application/vnd.jupyter.widget-view+json", "text/markdown", "application/json",
  "text/plain", "text/latex"];

/**
 * The model behind widget output `output`, and the snapshot of it saved with
 * that output. The docs runner saves each widget output with the state the
 * model had once its own cell (and any scripted view messages) ran, so a
 * later cell's change doesn't show in an earlier output.
 */
function widgetModel(output: Output, id: string | undefined, widgets: Record<string, WidgetModel>) {
  const saved = id ? widgets[id] : undefined;
  const snapshot = (output.metadata as { docs?: WidgetSnapshot } | undefined)?.docs;
  // The snapshot leaves out keys a model never changes (its module, CSS
  // and id), so only those come from the saved state: a key a later cell
  // adds stays out of an earlier output. Its buffers replace the saved
  // ones, even when it has none; it leaves them out only when they equal
  // the saved ones.
  const model = saved && snapshot
    ? {
      ...saved,
      ...snapshot,
      state: {
        ...Object.fromEntries(Object.entries(saved.state).filter(([k]) => fixedKeys.has(k))),
        ...snapshot.state,
      },
      buffers: "buffers" in snapshot ? snapshot.buffers : saved.buffers,
    }
    : saved;
  return { model, snapshot };
}

// The note's start, for a model whose view the docs build clicked.
const sentNote = (what: string) => `As the kernel left it after the docs build sent ${escapeHTML(what)} from the view. `;

// A ready-made control (ganymede.controls, runtime/controls.mjs) doesn't run
// on the page: with no kernel, moving it would change nothing below it. It is
// drawn locked, showing its value, in a panel with the output after it (#686).

/** Deep equality of JSON values, as a dropdown's view compares them. */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && jsonEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

type Option = string | { label: string; value: unknown };

const isOption = (o: unknown): o is Option =>
  typeof o === "string" || (o !== null && typeof o === "object" && typeof (o as { label?: unknown }).label === "string" && "value" in o);

interface LockedControl {
  /** The disabled element, given its other attributes. */
  input: (attributes: string) => string;
  /** What is shown after it. */
  after?: string;
  /** Whether the label text follows it. */
  before?: boolean;
}

/** The locked form of a control with this state, or undefined if it isn't one of ganymede.controls'. */
function lockedControl(s: Record<string, unknown>): LockedControl | undefined {
  const readout = (value: unknown) => `<span class="nb-readout">${escapeHTML(String(value))}</span>`;
  const { options, value, placeholder } = s;
  if (Array.isArray(options) && options.every(isOption)) {
    const items = options.map((o) => (typeof o === "string" ? { label: o, value: o } : o));
    const chosen = items.find((o) => jsonEqual(o.value, value))?.label ?? JSON.stringify(value) ?? "";
    return { input: (a) => `<select disabled${a}><option>${escapeHTML(chosen)}</option></select>` };
  }
  const { min, max } = s;
  if (typeof min === "number" && typeof max === "number" && typeof value === "number" &&
    [min, max, value].every(Number.isFinite) && min < max && !(s.scale === "log" && min <= 0)) {
    let [low, high, at] = [min, max, value];
    if (s.scale === "log") {
      // The position controls.mjs gives it, on a range of 0 to 1000.
      const position = ((Math.log10(value) - Math.log10(min)) / (Math.log10(max) - Math.log10(min))) * 1000;
      [low, high, at] = [0, 1000, value > 0 ? Math.round(Math.min(1000, Math.max(0, position))) : 0];
    }
    // step="any", or the browser would move the value to a step.
    return {
      input: (a) => `<input type="range" disabled${a} min="${low}" max="${high}" step="any" value="${at}">`,
      after: readout(Number(value.toPrecision(12))),
    };
  }
  if (typeof value === "boolean") {
    return { input: (a) => `<input type="checkbox" disabled${a}${value ? " checked" : ""}>`, before: true };
  }
  if (typeof value === "string" && typeof placeholder === "string") {
    return { input: (a) => `<input type="text" disabled${a} value="${escapeHTML(value)}" placeholder="${escapeHTML(placeholder)}">` };
  }
  if (typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) && placeholder === undefined) {
    return { input: (a) => `<input type="color" disabled${a} value="${value}">`, after: readout(value) };
  }
}

const viewMime = "application/vnd.jupyter.widget-view+json";

/** `output` as a locked control, when it is one of ganymede.controls (a `.cdpk-control` stylesheet and a known state). */
function controlOf(output: Output, widgets: Record<string, WidgetModel>): { html: string; sent?: string } | undefined {
  const view = output.data?.[viewMime] as { model_id?: string } | undefined;
  if (!view) return undefined;
  const { model, snapshot } = widgetModel(output, view.model_id, widgets);
  if (!model || !String(model.state._css ?? "").includes(".cdpk-control")) return undefined;
  const control = lockedControl(model.state);
  if (!control) return undefined;
  const label = typeof model.state.label === "string" ? model.state.label : "";
  const name = label ? `<span class="nb-label">${escapeHTML(label)}</span>` : "";
  const input = control.input(label ? "" : ' aria-label="Control"');
  const parts = control.before ? [input, name] : [name, input, control.after];
  return { html: `<label class="nb-control">${parts.filter(Boolean).join(" ")}</label>`, sent: snapshot?.view_sent };
}

/** A row of locked controls, why they are locked, and `result`, what they gave. */
function panel(controls: { html: string; sent?: string }[], result: string): string {
  const sent = [...new Set(controls.flatMap((c) => c.sent ?? []))].map(sentNote).join("");
  return `<div class="nb-panel"><div class="nb-controls">${controls.map((c) => c.html).join("")}</div>
<p class="nb-note">${sent}This page shows saved output, so its controls are locked. To move them, run this code in a notebook.</p>${result}</div>`;
}

/** One output as HTML, choosing the richest type a browser can show. */
export function renderOutput(md: MarkdownIt, output: Output, env: unknown, widgets: Record<string, WidgetModel> = {}): string {
  if (output.output_type === "stream") {
    const cls = output.name === "stderr" ? "nb-stream nb-stderr" : "nb-stream";
    return `<pre class="${cls}">${ansiToHTML(join(output.text).replace(/\n$/, ""))}</pre>`;
  }
  if (output.output_type === "error") {
    const tb = output.traceback?.length ? output.traceback.join("\n") : `${output.ename}: ${output.evalue}`;
    return `<pre class="nb-stream nb-stderr">${ansiToHTML(tb)}</pre>`;
  }
  const data = output.data ?? {};
  const get = (mime: string) => (mime in data ? (typeof data[mime] === "string" || Array.isArray(data[mime]) ? join(data[mime] as string | string[]) : data[mime]) : undefined);
  const html = get("text/html");
  if (typeof html === "string") {
    // The page doesn't run output scripts. HTML that is only a script's
    // placeholder (an empty <div> a library draws into) would show nothing,
    // so a bundle like that falls through to its other types. Only then:
    // HTML that never had a script shows as it is, even when it is blank
    // (a <progress> element), and so does script-only HTML when the bundle
    // has no other type the page renders.
    const shown = html.replace(/<script\b[\s\S]*?<\/script>/gi, "");
    const hadScript = shown !== html;
    const showsNothing = !/<(img|svg|canvas|iframe|video|audio|object|embed|picture|table|hr)\b/i.test(shown) &&
      !shown.replace(/<[^>]*>/g, "").trim();
    const hasOther = otherMimes.some((mime) => get(mime) !== undefined);
    if (!(hadScript && showsNothing && hasOther)) return `<div class="nb-html">${shown}</div>`;
  }
  const svg = get("image/svg+xml");
  if (typeof svg === "string") {
    // As an <img>, so its styles stay its own. That needs the SVG namespace,
    // which SVG built with a server-side DOM (linkedom) often leaves out.
    // An <img> doesn't inherit the page's text color (currentColor is black),
    // so dark mode puts it on a light panel (nb-svg in custom.css).
    const doc = /<svg\b[^>]*\bxmlns=/.test(svg) ? svg : svg.replace(/<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"');
    return `<img class="nb-image nb-svg" alt="SVG output" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(doc)}">`;
  }
  for (const mime of ["image/png", "image/jpeg", "image/gif"]) {
    const img = get(mime);
    if (typeof img === "string") return `<img class="nb-image" alt="Image output" src="${dataURI(mime, img)}">`;
  }
  const vega = get("application/vnd.vegalite.v5+json") ?? get("application/vnd.vegalite.v4+json");
  if (vega !== undefined) {
    // Drawn in the browser by the theme (theme/vega.ts), from this spec.
    return `<div class="nb-vega" data-spec="${escapeHTML(JSON.stringify(vega))}"></div>`;
  }
  const plotly = get("application/vnd.plotly.v1+json");
  if (plotly !== undefined) {
    // Drawn in the browser by the theme (theme/plotly.ts), from this figure.
    // The text summary stays under it, for a failed load; the theme hides
    // it once the chart draws.
    const summary = get("text/plain");
    const text = typeof summary === "string" ? `<pre class="nb-stream nb-plotly-summary">${ansiToHTML(summary)}</pre>` : "";
    return `<div class="nb-plotly" data-figure="${escapeHTML(JSON.stringify(plotly))}"></div>${text}`;
  }
  const view = get(viewMime) as { model_id?: string } | undefined;
  if (view !== undefined) {
    const { model, snapshot } = widgetModel(output, view.model_id, widgets);
    // An anywidget saved with its state runs on the page (theme/widgets.ts),
    // with no kernel behind it.
    if (model?.model_module === "anywidget" && typeof model.state._esm === "string") {
      const sent = snapshot?.view_sent ? sentNote(snapshot.view_sent) : "";
      return `<div class="nb-widget" data-model="${escapeHTML(JSON.stringify(model))}"></div>
<p class="nb-note">${sent}This widget runs on this page alone: what you change doesn't reach the notebook's code.</p>`;
    }
    return `<p class="nb-note">An interactive widget. It runs in JupyterLab, Notebook 7 or VS Code, not on this page.</p>`;
  }
  const latex = get("text/latex");
  if (typeof latex === "string") return mathHTML(latex);
  const markdown = get("text/markdown");
  if (typeof markdown === "string") {
    // Headings in output belong to the output, not the page: without ids they
    // stay out of the outline and get no anchor link.
    const html = md.render(markdown, { ...(env as object), headers: [] })
      .replace(/<(h[1-6])\b[^>]*>/g, "<$1>")
      .replace(/<a class="header-anchor"[^>]*>[\s\S]*?<\/a>/g, "");
    return `<div class="nb-markdown">${html}</div>`;
  }
  const json = get("application/json");
  if (json !== undefined) return `<pre class="nb-stream">${escapeHTML(JSON.stringify(json, null, 2))}</pre>`;
  const plain = get("text/plain");
  if (typeof plain === "string") return `<pre class="nb-stream">${ansiToHTML(plain)}</pre>`;
  return "";
}

/** Marks table cells that hold just a number, so they can be right-aligned. */
const numberCells = (html: string) =>
  html.replace(/<td(\s[^>]*)?>(\s*[-+−]?[\d,.]+(?:e[-+]?\d+)?%?\s*)<\/td>/gi, (td, attrs = "", n) =>
    /\bclass=/.test(attrs) ? td : `<td${attrs} class="nb-num">${n}</td>`);

/**
 * A cell's outputs. Consecutive controls share a panel with the output after
 * them, unless that is a stream, an error or a widget.
 */
export function renderOutputs(md: MarkdownIt, cell: Cell, env: unknown, notebook?: Notebook): string {
  const widgets = notebook ? widgetModels(notebook) : {};
  const outputs = cell.outputs ?? [];
  const render = (o: Output) => {
    const html = numberCells(renderOutput(md, o, env, widgets));
    return html && `<div class="nb-output">${html}</div>`;
  };
  let html = "";
  for (let i = 0; i < outputs.length; i++) {
    const controls = [];
    for (let c; i < outputs.length && (c = controlOf(outputs[i], widgets)); i++) controls.push(c);
    if (!controls.length) {
      html += render(outputs[i]);
      continue;
    }
    const next = outputs[i];
    const joins = next && next.output_type !== "stream" && next.output_type !== "error" && !next.data?.[viewMime];
    html += panel(controls, joins ? render(next) : "");
    // One that doesn't join gets its own turn.
    if (!joins) i--;
  }
  return html && `<div class="nb-outputs" v-pre>${html}</div>`;
}

const cache = new Map<string, { mtime: number; notebook: Notebook }>();

export function readNotebook(file: string): Notebook {
  const mtime = fs.statSync(file).mtimeMs;
  const hit = cache.get(file);
  if (hit?.mtime === mtime) return hit.notebook;
  const notebook = JSON.parse(fs.readFileSync(file, "utf8")) as Notebook;
  cache.set(file, { mtime, notebook });
  return notebook;
}

/** The notebook a page names in its marker comment, if any. */
export function pageNotebook(page: string): string | undefined {
  const match = fs.readFileSync(page, "utf8").match(markerRE);
  return match ? path.resolve(path.dirname(page), match[1]) : undefined;
}

/** Notebooks outside docs/public/ that pages offer for download, by published name. */
export const published = new Map<string, string>();

export interface Options {
  /** docs/ on disk. */
  docsDir: string;
  /** Where a notebook is downloaded from, by its path under docs/. */
  downloadHref: (rel: string) => string;
  /** Where a notebook is viewed on GitHub, by its path in the repository. */
  viewHref: (rel: string) => string;
}

function bar(file: string, opts: Options, text: string): string {
  const rel = path.relative(opts.docsDir, file).split(path.sep).join("/");
  const name = path.basename(file);
  let href: string;
  if (rel.startsWith("public/")) href = opts.downloadHref(rel);
  else {
    published.set(name, file);
    href = opts.downloadHref(`public/notebooks/${name}`);
  }
  const view = opts.viewHref(path.relative(path.dirname(opts.docsDir), file).split(path.sep).join("/"));
  return `<div class="nb-bar"><span>${text}</span>
<span class="nb-bar-links"><a href="${href}" download="${escapeHTML(name)}" target="_self">Download ${escapeHTML(name)}</a> · <a href="${view}">View on GitHub</a></span></div>\n`;
}

const fenceLang: Record<string, string> = { typescript: "ts", javascript: "js", python: "py" };

/** Code cells longer than this many lines start folded. */
const foldAt = 20;

/** A code cell: its highlighted code, folded when long, and its outputs. */
function cellHTML(md: MarkdownIt, code: string, cell: Cell, env: unknown, notebook: Notebook): string {
  const lines = join(cell.source).replace(/\n+$/, "").split("\n").length;
  const fold = lines > foldAt
    ? `<button class="nb-unfold" type="button" aria-expanded="false">Show all ${lines} lines</button>`
    : "";
  return `<div class="nb-cell${fold ? " nb-folded" : ""}">${code}${fold}${renderOutputs(md, cell, env, notebook)}</div>`;
}

/** A whole notebook: Markdown cells as prose, code cells with their outputs. */
function renderNotebook(md: MarkdownIt, file: string, env: unknown, opts: Options): string {
  const notebook = readNotebook(file);
  const kernel = notebook.metadata.kernelspec?.name;
  const lang = fenceLang[(notebook.metadata as { language_info?: { name?: string } }).language_info?.name ?? ""] ?? "ts";
  let html = bar(file, opts, `A notebook run on the ${kernel ? `<code>${escapeHTML(kernel)}</code> ` : ""}kernel, shown with its saved output.`);
  for (const [i, cell] of notebook.cells.entries()) {
    let source = join(cell.source);
    // The page gives the title; drop the notebook's own.
    if (i === 0 && cell.cell_type === "markdown") source = source.replace(/^# .*\n?/, "");
    if (cell.cell_type === "markdown") html += md.render(source, env);
    else if (cell.cell_type === "code") {
      const fence = "`".repeat(Math.max(3, ...(source.match(/`+/g) ?? []).map((t) => t.length + 1)));
      const code = md.render(`${fence}${lang}\n${source}\n${fence}\n`, env);
      html += cellHTML(md, code, cell, env, notebook);
    }
  }
  return html;
}

export function notebookPlugin(md: MarkdownIt, opts: Options) {
  md.block.ruler.before("paragraph", "notebook", (state, start, _end, silent) => {
    const line = state.src.slice(state.bMarks[start] + state.tShift[start], state.eMarks[start]);
    const match = line.match(/^@\[notebook\]\(([^)\s]+\.ipynb)\)\s*$/);
    if (!match) return false;
    if (silent) return true;
    const token = state.push("notebook", "", 0);
    token.info = match[1];
    token.map = [start, start + 1];
    state.line = start + 1;
    return true;
  });
  md.renderer.rules.notebook = (tokens, idx, _options, env) => {
    const file = path.resolve(path.dirname(env.path), tokens[idx].info);
    if (!fs.existsSync(file)) throw new Error(`${env.path}: ${file} doesn't exist`);
    return renderNotebook(md, file, env, opts);
  };

  const fence = md.renderer.rules.fence!;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const code = fence(tokens, idx, options, env, self);
    if (!isCell(token.info)) return code;
    const page: string = env.path;
    const file = pageNotebook(page);
    if (!file) throw new Error(`${page}: a \`cell\` code block needs a <!-- notebook: … --> comment on the page`);
    if (!fs.existsSync(file)) throw new Error(`${page}: ${file} is missing; run npm run docs:notebooks`);
    const want = normalize(token.content);
    const notebook = readNotebook(file);
    const cell = notebook.cells.find((c) => c.cell_type === "code" && normalize(join(c.source)) === want);
    if (!cell) {
      throw new Error(
        `${page}: a \`cell\` code block isn't in ${path.relative(opts.docsDir, file)} as written; run npm run docs:notebooks\n${want}`,
      );
    }
    return cellHTML(md, code, cell, env, notebook);
  };

  // The marker comment becomes a bar offering the notebook for download.
  const htmlBlock = md.renderer.rules.html_block!;
  md.renderer.rules.html_block = (tokens, idx, options, env, self) => {
    const match = tokens[idx].content.match(markerRE);
    if (!match) return htmlBlock(tokens, idx, options, env, self);
    const file = path.resolve(path.dirname(env.path), match[1]);
    const kernel = fs.existsSync(file) ? readNotebook(file).metadata.kernelspec?.name : undefined;
    return bar(file, opts, `This page is also a notebook. Its examples ran on the ${kernel ? `<code>${escapeHTML(kernel)}</code> ` : ""}kernel, and the output shown is what they produced.`);
  };
}
