import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import type MarkdownIt from "markdown-it";
import { type Cell, type Notebook, type Output, renderOutput, renderOutputs, type WidgetModel } from "../docs/.vitepress/notebook.ts";

// renderOutput (docs/.vitepress/notebook.ts) shows a saved output on the docs
// page. The page doesn't run output scripts, so a bundle whose HTML is only a
// script's placeholder shows its next type; every other HTML shows as it is.

// Only text/markdown outputs use the renderer, and none of these do.
const md = {} as MarkdownIt;
const display = (data: Record<string, unknown>): Output => ({ output_type: "display_data", data });
const render = (data: Record<string, unknown>) => renderOutput(md, display(data), {});

// What a Plotly bundle's HTML form is: a placeholder div and scripts.
const plotlyHTML = `<div id="p"></div><script>Plotly.newPlot("p", [], {});</script>`;

test("a Plotly bundle renders .nb-plotly with the escaped figure and the summary", () => {
  const figure = { data: [{ type: "surface" }], layout: { title: { text: `a "quoted" <b> & title` } } };
  const out = render({
    "application/vnd.plotly.v1+json": figure,
    "text/html": plotlyHTML,
    "text/plain": "Surface plot of f(x, y)",
  });
  assert.match(out, /^<div class="nb-plotly" data-figure="[^"<>]*"><\/div><pre class="nb-stream nb-plotly-summary">Surface plot of f\(x, y\)<\/pre>$/);
  // The attribute decodes back to the figure, so nothing was lost or left raw.
  const attr = out.match(/data-figure="([^"]*)"/)![1];
  const decoded = attr.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)));
  assert.deepEqual(JSON.parse(decoded), figure);
  assert.ok(!out.includes("<script"));
});

test("a TeX output renders as MathML, not its source (#638)", () => {
  const display = render({ "text/latex": "$$\\frac{a}{b}$$", "text/plain": "\\frac{a}{b}" });
  assert.match(display, /^<div class="nb-math"><span class="katex"><math [^>]*display="block"[^>]*>.*<mfrac>/);
  const inline = render({ "text/latex": "area $x^2$ <b>, $y$" });
  assert.equal(inline.match(/<math /g)!.length, 2);
  assert.ok(!inline.includes('display="block"'));
  assert.match(inline, />area <span/);
  assert.ok(!inline.includes("<b>"));
  assert.throws(() => render({ "text/latex": "$$\\frac{a$$" }), /KaTeX/);
});

test("TeX shows in place of HTML that is only a script's placeholder (#641)", () => {
  assert.match(render({ "text/html": plotlyHTML, "text/latex": "$x$" }), /^<div class="nb-math">/);
});

test("a bundle with only text/plain is unchanged", () => {
  assert.equal(render({ "text/plain": "hello" }), `<pre class="nb-stream">hello</pre>`);
});

test("the docs theme loads the same plotly.js, with the same hash, as jupyter.chart", async () => {
  const theme = await import("../docs/.vitepress/theme/plotly.ts");
  const runtime = await import("../runtime/chart.mjs");
  assert.equal(theme.PLOTLY_JS, runtime.PLOTLY_JS);
  assert.equal(theme.PLOTLY_JS_INTEGRITY, runtime.PLOTLY_JS_INTEGRITY);
});

test("HTML with no script and nothing visible still shows as HTML", () => {
  // Without the "had a script" condition this would fall through to text/plain.
  const out = render({ "text/html": `<progress value="100" max="100"></progress>`, "text/plain": "progress" });
  assert.equal(out, `<div class="nb-html"><progress value="100" max="100"></progress></div>`);
});

test("script-only HTML with no other type shows as the HTML wrapper", () => {
  // Without the "has another type" condition this would render "".
  const out = render({ "text/html": plotlyHTML, "application/x-unknown": {} });
  assert.equal(out, `<div class="nb-html"><div id="p"></div></div>`);
});

test("HTML with a script and visible content shows as HTML, not the next type", () => {
  // Without the "shows nothing" condition this would render the text/plain.
  const out = render({ "text/html": `<p>Result</p>${plotlyHTML}`, "text/plain": "Result" });
  assert.equal(out, `<div class="nb-html"><p>Result</p><div id="p"></div></div>`);
});

test("script-only HTML falls through to an image when the bundle has one", () => {
  const out = render({ "text/html": plotlyHTML, "image/png": "AAAA", "text/plain": "x" });
  assert.match(out, /^<img class="nb-image" alt="Image output" src="data:image\/png;base64,AAAA">$/);
});

// ganymede.controls on a docs page (#686): locked at their saved values, in a
// panel with what they gave.

const VIEW = "application/vnd.jupyter.widget-view+json";

/** A cell's HTML, for outputs named by their control's state (or given whole). */
function cellOf(items: (Record<string, unknown> | Output)[], sent: (string | undefined)[] = []) {
  const state: Record<string, WidgetModel> = {};
  const outputs = items.map((item, i): Output => {
    if ("output_type" in item) return item as Output;
    state[`m${i}`] = {
      model_module: "anywidget",
      model_name: "AnyModel",
      state: { _esm: "export default {}", _css: ".cdpk-control {}", ...item },
    };
    const docs = sent[i] ? { docs: { state: item, view_sent: sent[i] } } : {};
    return { output_type: "display_data", data: { [VIEW]: { model_id: `m${i}` } }, metadata: docs };
  });
  const cell: Cell = { cell_type: "code", source: "", outputs };
  const notebook: Notebook = { cells: [cell], metadata: { widgets: { "application/vnd.jupyter.widget-state+json": { state } } } };
  return renderOutputs(md, cell, {}, notebook);
}

/** The one control a state draws, without its <label>. */
const control = (state: Record<string, unknown>) => cellOf([state]).match(/<label class="nb-control">(.*?)<\/label>/s)?.[1];

const slider = { label: "Samples", min: 10, max: 1000, value: 250 };
const image: Output = { output_type: "display_data", data: { "image/png": "AAAA" } };
const stream: Output = { output_type: "stream", name: "stdout", text: "printed" };
const note = "This page shows saved output, so its controls are locked. To move them, run this code in a notebook.";

test("each kind of control is drawn disabled, showing its value (#686)", () => {
  assert.equal(
    control(slider),
    `<span class="nb-label">Samples</span> <input type="range" disabled min="10" max="1000" step="any" value="250"> <span class="nb-readout">250</span>`,
  );
  assert.equal(
    control({ label: "Method", options: [{ label: "mean", value: "a" }, { label: "median", value: "b" }], value: "b" }),
    `<span class="nb-label">Method</span> <select disabled><option>median</option></select>`,
  );
  assert.equal(control({ label: "On", value: true }), `<input type="checkbox" disabled checked> <span class="nb-label">On</span>`);
  assert.equal(control({ label: "Off", value: false }), `<input type="checkbox" disabled> <span class="nb-label">Off</span>`);
  assert.equal(
    control({ label: "Name", value: "Ada", placeholder: "who?" }),
    `<span class="nb-label">Name</span> <input type="text" disabled value="Ada" placeholder="who?">`,
  );
  assert.equal(
    control({ label: "Ink", value: "#ff8800" }),
    `<span class="nb-label">Ink</span> <input type="color" disabled value="#ff8800"> <span class="nb-readout">#ff8800</span>`,
  );
  // No label: the control alone, still named.
  assert.equal(control({ label: "", value: true }), `<input type="checkbox" disabled aria-label="Control" checked>`);
  // Nothing on the page runs it.
  assert.ok(!cellOf([slider]).includes("nb-widget"));
});

test("a log slider is placed as its view places it, and its value keeps 12 digits", () => {
  const log = (value: number) => control({ scale: "log", min: 0.0001, max: 1, value })!;
  assert.match(log(0.01), /min="0" max="1000" step="any" value="500"/);
  assert.match(log(100), /value="1000"/);
  assert.match(log(0.00001), /value="0"/);
  assert.match(log(0), /value="0"/);
  assert.match(log(-1), /value="0"/);
  assert.match(control({ min: 0, max: 1, value: 0.1 + 0.2 })!, /value="0.30000000000000004">.*>0\.3<\/span>/);
});

test("a dropdown's value compares as JSON, and one that matches nothing shows as JSON", () => {
  const chosen = (value: unknown) => control({ options: [{ label: "first", value: { a: 1, b: [2] } }, { label: "second", value: [1] }], value })!;
  assert.match(chosen({ b: [2], a: 1 }), /<option>first<\/option>/);
  for (const other of [{ a: 1 }, { a: 1, b: [2], c: 3 }, { a: 1, b: [2, 3] }, { 0: 1 }]) {
    assert.ok(chosen(other).includes("<option>{&#34;"), JSON.stringify(other));
  }
  assert.match(control({ options: ["x", "y"], value: "y" })!, /<option>y<\/option>/);
});

test("a control's text is escaped", () => {
  const evil = `"><script>&`;
  for (const state of [
    { label: evil, value: evil, placeholder: evil },
    { label: evil, options: [evil], value: evil },
  ]) {
    const out = cellOf([state]);
    assert.ok(!out.includes("<script"), out);
    assert.ok(out.includes("&#34;&#62;&#60;script&#62;&#38;"));
  }
});

test("a model that isn't one of the controls runs on the page, as before", () => {
  for (const state of [
    { count: 1 },
    { value: "plain text" },
    { value: "#ff8800", placeholder: 1 },
    { min: 5, max: 5, value: 5 },
    { scale: "log", min: 0, max: 1, value: 1 },
    { options: [1], value: 1 },
    { ...slider, _css: ".mine {}" },
  ]) {
    const out = cellOf([state]);
    assert.match(out, /class="nb-widget"/, JSON.stringify(state));
    assert.ok(out.includes("This widget runs on this page alone: what you change doesn't reach the notebook's code."));
    assert.ok(!out.includes("nb-panel"));
  }
});

test("consecutive controls share a panel with the output after them and one note", () => {
  const out = cellOf([slider, { value: true }, image]);
  assert.equal(out.match(/nb-panel/g)!.length, 1);
  assert.equal(out.match(/class="nb-note"/g)!.length, 1);
  assert.ok(out.includes(note));
  assert.match(out, /^<div class="nb-outputs" v-pre><div class="nb-panel"><div class="nb-controls"><label.*<\/label><label.*<\/label><\/div>\n<p class="nb-note">[^<]*<\/p><div class="nb-output"><img [^>]*><\/div><\/div><\/div>$/s);
});

test("a stream, an error or a widget stays out of the panel", () => {
  const error: Output = { output_type: "error", ename: "E", evalue: "bad" };
  for (const after of [stream, error, { count: 1 }]) {
    const out = cellOf([slider, after]);
    // The panel closes straight after its note, and the output follows, once.
    assert.match(out, /locked\.[^<]*<\/p><\/div><div class="nb-output">/);
    assert.equal(out.match(/class="nb-output"/g)!.length, 1);
  }
});

test("controls alone make a panel, and two runs of them make two", () => {
  assert.match(cellOf([slider]), /<div class="nb-panel">.*<\/p><\/div><\/div>$/s);
  const out = cellOf([slider, image, stream, slider, image]);
  assert.equal(out.match(/class="nb-panel"/g)!.length, 2);
  assert.equal(out.match(/class="nb-note"/g)!.length, 2);
});

test("the note says what the docs build sent from the view, once", () => {
  const sent = "a slider move to <250>";
  const out = cellOf([slider, slider], [sent, sent]);
  assert.equal(out.match(/As the kernel left it/g)!.length, 1);
  assert.ok(out.includes(`<p class="nb-note">As the kernel left it after the docs build sent a slider move to &#60;250&#62; from the view. ${note}</p>`));
});

test("a control shows the value saved with its output, not the notebook's last", () => {
  const out = renderOutputs(md, {
    cell_type: "code",
    source: "",
    outputs: [{ output_type: "display_data", data: { [VIEW]: { model_id: "m" } }, metadata: { docs: { state: { min: 0, max: 10, value: 3 } } } }],
  }, {}, {
    cells: [],
    metadata: { widgets: { "application/vnd.jupyter.widget-state+json": { state: {
      m: { model_module: "anywidget", model_name: "AnyModel", state: { _css: ".cdpk-control {}", min: 0, max: 10, value: 9 } },
    } } } },
  });
  assert.match(out, /value="3"/);
});

test("the light panel's text is at least 4.5:1 on its backgrounds", () => {
  const css = readFileSync(new URL("../docs/.vitepress/theme/custom.css", import.meta.url), "utf8");
  const block = css.match(/\n\.vp-doc \.nb-panel \{([^}]*)\}/)![1];
  const values = Object.fromEntries([...block.matchAll(/(--vp-[\w-]+|color|background): (#[0-9a-f]+);/g)].map((m) => [m[1], m[2]]));
  const luminance = (hex: string) => {
    const full = hex.length === 4 ? [...hex.slice(1)].map((c) => c + c).join("") : hex.slice(1);
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const text = Object.keys(values).filter((k) => k === "color" || !/divider|border/.test(k) && /-(text(-\d)?|color|(red|green|yellow|indigo|purple|brand|danger|warning|important)-\d)$/.test(k));
  assert.ok(text.length > 20, String(text.length));
  const backgrounds = [values.background, values["--vp-c-bg"], values["--vp-c-bg-soft"], values["--vp-code-bg"], values["--vp-code-block-bg"]];
  for (const name of text) {
    for (const bg of backgrounds) {
      const ratio = (luminance(bg) + 0.05) / (luminance(values[name]) + 0.05);
      assert.ok(ratio >= 4.5, `${name} ${values[name]} on ${bg} is ${ratio.toFixed(2)}:1`);
    }
  }
});

test("a widget that isn't a control keeps its note and its own cell's state (#686)", () => {
  const saved: WidgetModel = {
    model_module: "anywidget",
    model_name: "AnyModel",
    state: { _esm: "export default {}", count: 9, later: true },
    buffers: [{ path: ["image"], data: "AAAA", encoding: "base64" }],
  };
  const shown = (docs: Record<string, unknown>) => {
    const out = renderOutput(md, { output_type: "display_data", data: { [VIEW]: { model_id: "m" } }, metadata: { docs } }, {}, { m: saved });
    const model = out.match(/data-model="([^"]*)"/)![1].replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)));
    return { out, model: JSON.parse(model) as WidgetModel };
  };
  const own = shown({ state: { count: 3 }, buffers: [], view_sent: "three clicks" });
  // A key a later cell added stays out, and the output's own buffers win.
  assert.deepEqual(own.model.state, { _esm: "export default {}", count: 3 });
  assert.deepEqual(own.model.buffers, []);
  assert.ok(own.out.includes("As the kernel left it after the docs build sent three clicks from the view. This widget runs on this page alone"));
  // A snapshot leaves its buffers out when they equal the saved ones.
  assert.deepEqual(shown({ state: { count: 3 } }).model.buffers, saved.buffers);
});
