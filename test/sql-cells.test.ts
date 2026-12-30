// %%sql cells (#646): the scanner, what a cell says and runs as, and the
// cells on real DuckDB on the Node, Deno and Bun targets. The browser
// target's are in browser.test.ts.
import { suite, type TestContext, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BunTarget } from "../src/bun-target.ts";
import { CdpSession } from "../src/cdp.ts";
import { KernelCore } from "../src/kernel-core.ts";
import { LanguageService } from "../src/language-service.ts";
import { cellSource, languageCode, parseMagicCell, type SqlCell } from "../src/magic-cell.ts";
import type { OutgoingMessage } from "../src/message.ts";
import { Target } from "../src/target.ts";
import type { KernelTarget } from "../src/target-api.ts";
import { loadTypeStripper } from "../src/transform.ts";
import { WorkerdTarget } from "../src/workerd-target.ts";
import { sqlRegions } from "../runtime/sql-text.mjs";
import { compose, createSql, inlineParams, RUN_CELL, SqlCellError, SqlResult, type SqlEngine } from "../runtime/sql.mjs";
import { hasBun } from "./bun.ts";
import { FakeChannels } from "./fake-channels.ts";

await loadTypeStripper("esbuild");

const hasDeno = spawnSync("deno", ["--version"]).status === 0;
const hasWorkerd = existsSync(fileURLToPath(new URL("../node_modules/.bin/workerd", import.meta.url))) && process.platform !== "win32";
type Runtime = "node" | "deno" | "bun" | "workerd";

/** Why the tests that install DuckDB can't run, or false. In CI they always do. */
function registryUnreachable(): string | false {
  if (process.env.CI) return false;
  // npm's own ping, for its registry and proxy settings.
  const ping = spawnSync("npm", ["ping", "--fetch-retries=0", "--fetch-timeout=15000"], { encoding: "utf8", timeout: 30_000 });
  // Only failures to connect: a registry that answers with an error fails the tests.
  const code = /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_TIMEOUT)\b/
    .exec(`${(ping.error as NodeJS.ErrnoException | undefined)?.code ?? ""} ${ping.stderr}`)?.[1];
  return ping.status !== 0 && code !== undefined ? `can't reach the npm registry, which DuckDB is installed from (${code})` : false;
}
const noRegistry = registryUnreachable();

const VALUES = "%%sql takes ${name} or a path such as ${a.b}; set a variable in a TypeScript cell first.";

const sql = (code: string): SqlCell => {
  const magic = parseMagicCell(code);
  assert.equal(magic?.kind, "sql");
  return magic!.cell as SqlCell;
};

test("sqlRegions: quotes, comments, dollar quotes, E strings and values", () => {
  // Each row: the text, and the regions that aren't code. `;`, `?` and `${` in each.
  const table: [string, [string, string][]][] = [
    ["select ';?${x}' from t", [["quoted", "';?${x}'"]]],
    ["select 'it''s;?' , 2", [["quoted", "'it''s;?'"]]],
    ["select 'a\\' ; ?", [["quoted", "'a\\'"]]],
    ['select ";?${x} ""y"""', [["quoted", '";?${x} ""y"""']]],
    ["select E'a\\';?${x}' ;", [["quoted", "'a\\';?${x}'"]]],
    ["select e'\\\\';?", [["quoted", "'\\\\'"]]],
    // An E that ends a longer name opens no escape string.
    ["select nameE'\\';", [["quoted", "'\\'"]]],
    ["1 -- ;?${x} '\n;", [["comment", "-- ;?${x} '"]]],
    ["1 /* ;?${x} ' */ ;", [["comment", "/* ;?${x} ' */"]]],
    ["1 /* a /* b; */ ? ; ${x} */ ;", [["comment", "/* a /* b; */ ? ; ${x} */"]]],
    ["$$ ;?${x} ' $$ ;", [["quoted", "$$ ;?${x} ' $$"]]],
    ["$a$ $$ ; $b$ ? $a$ ;", [["quoted", "$a$ $$ ; $b$ ? $a$"]]],
    // $1 is a parameter and a$$b a name, not dollar quotes.
    ["select $1, a$$b ; ?", []],
    ["select ${a} + ${o[\"}\"]} ;", [["value", "${a}"], ["value", '${o["}"]}']]],
    ["$${x}", [["quoted", "$${x}"]]],
    // A `}` in a string, after an escaped quote, or of an inner `{`, ends no value.
    ["select ${o['}']} ;", [["value", "${o['}']}"]]],
    ['select ${o["a\\"}"]} ;', [["value", '${o["a\\"}"]}']]],
    ["select ${ {a:1} } ;", [["value", "${ {a:1} }"]]],
    ["1 -- ;\r;", [["comment", "-- ;"]]],
    // Outside ASCII, a tag takes any character, and a name goes on with one.
    ["$\u{1f600}$ ;? $\u{1f600}$ ;", [["quoted", "$\u{1f600}$ ;? $\u{1f600}$"]]],
    ["$\u00a0$ ; $\u00a0$ ;", [["quoted", "$\u00a0$ ; $\u00a0$"]]],
    ["select a\u{1f600}$$ ; ?", []],
    ["select a\u200c$$ ; a\u200d$$ ; ?", []],
    // But for a space DuckDB reads as ' '.
    ["select\u00a0$$;$$", [["quoted", "$$;$$"]]],
    ["'open ;?", [["quoted", "'open ;?"]]],
    ["/* open ;", [["comment", "/* open ;"]]],
  ];
  for (const [text, expected] of table) {
    const regions = sqlRegions(text, { values: true });
    assert.equal(regions.map((r) => text.slice(r.start, r.end)).join(""), text);
    assert.deepEqual(regions.filter((r) => r.kind !== "code").map((r) => [r.kind, text.slice(r.start, r.end)]), expected, text);
  }
});

test("inlineParams skips dollar quotes, E strings and nested comments, and keeps a literal apart", () => {
  assert.equal(inlineParams("select $$ ? $$, $t$?$t$, ?", [1]), "select $$ ? $$, $t$?$t$, 1");
  assert.equal(inlineParams("select E'\\'?', ?", [1]), "select E'\\'?', 1");
  assert.equal(inlineParams("/* a /* ? */ ? */ select ?", [1]), "/* a /* ? */ ? */ select 1");
  // E? must not make an E'' string, where a backslash would end the literal.
  assert.equal(inlineParams("select E?", ["\\'; drop table t; --"]), "select E '\\''; drop table t; --'");
  assert.equal(inlineParams("select ?'b'", ["a"]), "select 'a' 'b'");
  // $1 would be a parameter, and 1e or 1\u{1d465} one word.
  assert.equal(inlineParams("select $?", [1]), "select $ 1");
  assert.equal(inlineParams("select ?e, ?2", [1, 3]), "select 1 e, 3 2");
  // A letter of two UTF-16 units.
  assert.equal(inlineParams("select ?\u{1d465}", [1]), "select 1 \u{1d465}");
});

test("a %%sql cell's statements: values apart, empty ones and trailing comments left out", () => {
  const cell = sql("\n%%sql\r\ncreate table t as select 1;\n;\n-- only a comment;\n;select ${ a.b }, ${rows[0].id}, ${o[\"k\"]};\n-- done ${nope(}\n/* too */;");
  assert.equal(cell.error, undefined);
  assert.deepEqual(cell.statements, [
    { strings: ["create table t as select 1"], values: [] },
    { strings: ["select ", ", ", ", ", ""], values: ["a.b", "rows[0].id", 'o["k"]'] },
  ]);
  // A statement that is only a value, or only quoted, runs.
  assert.deepEqual(sql("%%sql\n${query}").statements, [{ strings: ["", ""], values: ["query"] }]);
  assert.deepEqual(sql("%%sql\n'a';\"b\"").statements, [{ strings: ["'a'"], values: [] }, { strings: ['"b"'], values: [] }]);
  // Reserved words that are values.
  const words = sql("%%sql\nselect ${null}, ${undefined}");
  assert.equal(words.error, undefined);
  assert.deepEqual(words.statements[0].values, ["null", "undefined"]);
  assert.deepEqual(sql("%%sql\r\nselect 1,\r\n2").statements, [{ strings: ["select 1,\n2"], values: [] }]);
  assert.deepEqual(sql("%%sql").statements, []);
  assert.deepEqual(sql("%%sql\n \n-- nothing\n;").statements, []);
  // Backticks, backslashes and $$ go as written.
  assert.deepEqual(sql("%%sql\nselect `a`, '\\d', $$;$$").statements, [{ strings: ["select `a`, '\\d', $$;$$"], values: [] }]);
  // A comment that never ends is for DuckDB to report.
  assert.equal(sql("%%sql\nselect 1; /* x").statements.length, 2);
  assert.equal(parseMagicCell("%%sqlite\n1"), null);
  assert.equal(parseMagicCell("select 1\n%%sql"), null);
});

test("a quoted ${ that never closes is read at once (#660)", () => {
  const open = "${".repeat(40_000);
  const start = performance.now();
  assert.equal(sql(`%%sql\nselect '${open}'`).error, undefined);
  const ms = performance.now() - start;
  assert.ok(ms < 500, `took ${ms.toFixed(0)} ms`);
  // The first ${...} of the quoted text, up to its first "}".
  assert.match(sql("%%sql\nselect '} ${a ${b} c}'").error ?? "", /^%%sql: \$\{a \$\{b\} is inside quotes/);
});

test("a %%sql cell that can't run says why", () => {
  for (const body of ["${f()}", "${a + 1}", "${a?.b}", "${a[i]}", "${}", "${a", "${1}", "${this.x}", "${await x}", "${__cdpk.x}", "${ {a:1} }"]) {
    assert.equal(sql(`%%sql\nselect ${body}`).error, VALUES, body);
  }
  for (const text of ["'${x}'", '"${x}"', "$$ ${x} $$", "$t$${x}$t$", "E'${x}'", "'a ${f()} b'"]) {
    assert.match(sql(`%%sql\nselect ${text}`).error ?? "", /inside quotes.*Take the quotes away/, text);
  }
  assert.equal(sql("%%sql\nselect '${', '$x' -- ${f()}\n/* '${x}' */").error, undefined);
  const takes = "A %%sql cell takes --out NAME.";
  assert.equal(sql("%%sql --no-raise-error\nselect 1").error, `Unknown option --no-raise-error. ${takes}`);
  assert.equal(sql("%%sql big\nselect 1").error, `Unknown option big. ${takes}`);
  assert.equal(sql("%%sql --out\nselect 1").error, `--out needs a variable name. ${takes}`);
  assert.equal(sql("%%sql --out 1x\nselect 1").error, `--out can't name a variable "1x". ${takes}`);
  assert.match(sql("%%sql --out t\nselect ${t.rows[0].n}").error ?? "", /--out names t, which the query also takes a value from/);
});

/** The cell's TypeScript run as the target would, `names` in scope. */
async function evaluate(code: string, names: Record<string, unknown> = {}) {
  const calls: { strings: string[]; values: unknown[] }[][] = [];
  const shim = { sqlCell: async (s: { strings: string[]; values: unknown[] }[]) => (calls.push(s), "result") };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const source = cellSource(parseMagicCell(code)!);
  await new AsyncFunction("__cdpk", ...Object.keys(names), source)(shim, ...Object.values(names));
  return calls;
}

test("the TypeScript of a %%sql cell reads each value once, before anything runs", async () => {
  let reads = 0;
  const [statements] = await evaluate("%%sql\nselect ${a.b};\nselect ${a.b}, '`\u2028*/' -- \u2028 */ `", {
    a: {
      get b() {
        return ++reads;
      },
    },
  });
  assert.equal(reads, 2, "once for each place");
  assert.deepEqual(statements.map((s) => s.values), [[1], [2]]);
  assert.equal(statements[1].strings[1], ", '`\u2028*/' -- \u2028 */ `");
  await assert.rejects(evaluate("%%sql\nselect 1;\nselect ${missing}"), ReferenceError);
  assert.deepEqual(await evaluate("%%sql\n-- nothing"), []);
});

function fakeSql(options: { signal?: () => AbortSignal; fail?: string; opening?: Promise<void>; deaf?: boolean } = {}) {
  const calls: { text: string; params: unknown[] }[] = [];
  let interrupted = 0;
  let release: (() => void) | undefined;
  const engine: SqlEngine = {
    connection: null,
    interrupt: () => {
      interrupted++;
      if (!options.deaf) release?.();
    },
    async query(text, params) {
      calls.push({ text, params });
      if (text === options.fail) throw new Error("Catalog Error: no");
      // Resolves when interrupted, as a database that missed it would.
      if (text === "slow") await new Promise<void>((resolve) => (release = resolve));
      return new SqlResult([{ name: "n", type: "VARCHAR" }], [{ n: text }]);
    },
    async close() {},
  };
  const made = createSql({
    importModule: () => Promise.reject(new Error("unused")),
    signal: options.signal,
    openEngine: async () => (await options.opening, engine),
  });
  const run = (...texts: string[]) => made[RUN_CELL](texts.map((text) => ({ strings: [text], values: [] })));
  return { calls, run, made, interrupted: () => interrupted, release: () => release!() };
}

test("statements run in order, the last one's result, and a failure stops and says which", async () => {
  const one = fakeSql();
  assert.deepEqual((await one.run("a", "b"))?.rows, [{ n: "b" }]);
  assert.deepEqual(one.calls.map((c) => c.text), ["a", "b"]);
  assert.equal(await one.run(), undefined);
  const three = fakeSql({ fail: "b" });
  await assert.rejects(three.run("a", "b", "c"), (err) => err instanceof SqlCellError && err.message === "statement 2 of 3: Catalog Error: no");
  assert.deepEqual(three.calls.map((c) => c.text), ["a", "b"]);
  await assert.rejects(fakeSql({ fail: "b" }).run("b"), { name: "SqlCellError", message: "Catalog Error: no" });
  // A database that can't open says only why.
  const none = createSql({ importModule: () => Promise.reject(new Error("unused")), openEngine: () => Promise.reject(new Error("no DuckDB")) });
  await assert.rejects(none[RUN_CELL]([{ strings: ["a"], values: [] }, { strings: ["b"], values: [] }]), { name: "SqlCellError", message: "no DuckDB" });
});

test("an interrupt stops the running statement, and no later one runs", async () => {
  const controller = new AbortController();
  const f = fakeSql({ signal: () => controller.signal });
  const done = f.run("slow", "after");
  setImmediate(() => controller.abort(new DOMException("stop", "AbortError")));
  await assert.rejects(done, { name: "AbortError" });
  assert.equal(f.interrupted(), 1);
  assert.deepEqual(f.calls.map((c) => c.text), ["slow"]);
});

test("an interrupted cell stays stopped once another has begun", async () => {
  let controller = new AbortController();
  const f = fakeSql({ signal: () => controller.signal, deaf: true });
  const done = f.run("slow", "insert");
  await new Promise((r) => setImmediate(r));
  controller.abort(new DOMException("stop", "AbortError"));
  // The next cell's signal, while the database, which missed the interrupt, is still busy.
  controller = new AbortController();
  f.release();
  await assert.rejects(done, { name: "AbortError" });
  assert.deepEqual(f.calls.map((c) => c.text), ["slow"]);
});

test("an interrupt the database misses in the last statement still ends the cell", { timeout: 5_000 }, async () => {
  const controller = new AbortController();
  const f = fakeSql({ signal: () => controller.signal, deaf: true });
  const done = f.run("slow");
  await new Promise((r) => setImmediate(r));
  controller.abort(new DOMException("stop", "AbortError"));
  assert.equal(f.interrupted(), 1);
  f.release();
  await assert.rejects(done, { name: "AbortError" });
});

test("a signal that had already aborted ends the cell before the database opens", { timeout: 5_000 }, async () => {
  const signal = AbortSignal.abort(new DOMException("stop", "AbortError"));
  const f = fakeSql({ signal: () => signal, opening: new Promise(() => {}) });
  await assert.rejects(f.run("a"), { name: "AbortError" });
  assert.deepEqual(f.calls, []);
});

test("a cell leaves no listener on its signal", async () => {
  const { signal } = new AbortController();
  await fakeSql({ signal: () => signal }).run("a", "b");
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("an interrupt while the database is still opening ends the cell at once", { timeout: 5_000 }, async () => {
  const controller = new AbortController();
  const f = fakeSql({ signal: () => controller.signal, opening: new Promise(() => {}) });
  const done = f.run("a");
  controller.abort(new DOMException("stop", "AbortError"));
  await assert.rejects(done, { name: "AbortError" });
  assert.deepEqual(f.calls, []);
});

test("the values of a cell are parameters, as the tag's are", () => {
  const made = fakeSql();
  const statements = sql("%%sql\nselect ${a}").statements.map((s) => ({ strings: s.strings, values: [made.made.raw("1; drop")] }));
  assert.deepEqual(compose(statements[0].strings, statements[0].values), { text: "select 1; drop", params: [] });
});

test("the language service gets --out's variable and the values a %%sql cell reads", () => {
  assert.equal(
    languageCode("%%sql --out big\nselect ${min}, ${a.b}"),
    'void [min, a.b];\nlet big = await ganymede.sql.query("");',
  );
  assert.equal(languageCode("%%sql\nselect 1"), "");
  assert.equal(languageCode("%%sql --out big\n-- nothing"), "");
  assert.equal(languageCode("%%sql --bad\nselect ${x}"), "void [x];");
});

function kernel(t: TestContext, runtime: Runtime, types?: LanguageService) {
  const channels = new FakeChannels();
  let target: (KernelTarget & { kill(): void }) | undefined;
  let launching: Promise<unknown> = Promise.resolve();
  const core = new KernelCore({
    runtime,
    version: "0",
    channels,
    types,
    launchTarget: (events) => {
      const launched = (runtime === "bun"
        ? BunTarget.launch(events, {})
        : runtime === "workerd"
        ? WorkerdTarget.launch(events, {})
        : Target.launch(runtime, events, {})).then((t) => (target = t));
      launching = launched;
      return launched;
    },
    log: () => {},
    exit: () => {},
  });
  core.run().catch(assert.ifError);
  t.after(async () => {
    core.stopping();
    await launching.catch(() => {
      // A launch that failed left nothing to stop.
    });
    target?.kill();
  });
  const published = (id: string) => channels.published.filter((m: OutgoingMessage) => m.parentHeader.msg_id === id);
  const send = (code: string) => channels.push("shell", "execute_request", { code });
  const wait = async (id: string) => {
    const reply = (await channels.replyOf("execute_reply", id)).content;
    const found = published(id).find((m) => m.header.msg_type === "execute_result");
    return {
      status: String(reply.status),
      ename: reply.ename as string | undefined,
      evalue: reply.evalue as string | undefined,
      traceback: (reply.traceback ?? []) as string[],
      result: found ? String((found.content.data as Record<string, unknown>)["text/plain"]).replace(/\x1b\[[\d;]*m/g, "") : null,
    };
  };
  const run = (code: string) => wait(send(code));
  const ok = async (code: string) => {
    const ran = await run(code);
    assert.equal(ran.status, "ok", `${code}\n${ran.ename}: ${ran.evalue}`);
    return ran;
  };
  const ask = async (type: string, content: Record<string, unknown>, reply: string) =>
    (await channels.replyOf(reply, channels.push("shell", type, content))).content;
  const interrupt = async () => {
    await channels.replyOf("interrupt_reply", channels.push("control", "interrupt_request"));
  };
  return { channels, published, send, wait, run, ok, ask, interrupt };
}

for (const [runtime, installed] of [["node", true], ["deno", hasDeno], ["bun", hasBun()]] as [Runtime, boolean][]) {
  suite(`%%sql cells on ${runtime}`, { skip: installed ? noRegistry : `needs ${runtime}`, timeout: 240_000 }, () => {
    test("shows the result, binds values, keeps --out and runs statements on one connection", async (t) => {
      const k = kernel(t, runtime);
      await k.ok(`const min = 2; const q = "x' or '1'='1"; const o = { "a b": [3] };`);
      const shown = await k.ok("%%sql\nselect n from range(5) t(n) where n > ${min} order by 1");
      assert.match(shown.result ?? "", /Table \(2 rows, 1 column\)/);
      // The value is a value: it matches nothing and changes nothing.
      const tricky = await k.ok("%%sql --out found\nselect 1 as n where ${q} = 'x'");
      assert.equal(tricky.result, null);
      assert.equal((await k.ok("found.rows.length")).result, "0");
      await k.ok('%%sql --out path\nselect ${q} as q, ${o["a b"][0]} as three, $$;$$ is null as d');
      assert.equal((await k.ok(`path.rows[0].q === q && path.rows[0].three === 3 && path.rows[0].d === false`)).result, "true");
      await k.ok("%%sql\ncreate temp table seen as select 1 as i;\ninsert into seen values (${min}); -- same connection\n");
      assert.match((await k.ok("await ganymede.sql`select sum(i) from seen`")).result ?? "", /0 \| 3/);
      const empty = await k.ok("%%sql\n-- nothing\n;");
      assert.equal(empty.result, null);
      assert.equal((await k.ok("%%sql")).result, null);
    });

    test("a failed query says DuckDB's message and which statement, and --out is left as it was", async (t) => {
      const k = kernel(t, runtime);
      const failed = await k.run("%%sql\ncreate table z(i int);\nselect * from nope;\ninsert into z values (1)");
      assert.equal(failed.ename, "SqlCellError");
      assert.match(failed.evalue ?? "", /^statement 2 of 3: Catalog Error: .*nope/);
      assert.deepEqual(failed.traceback, [`SqlCellError: ${failed.evalue}`]);
      // Earlier statements ran; no later one did.
      assert.match((await k.ok("%%sql\nselect count(*) as c from z")).result ?? "", /0 \| 0/);
      const single = await k.run("%%sql --out fresh\nselect * from nope");
      assert.match(single.evalue ?? "", /^Catalog Error/);
      // Not set: Bun's evaluator declares it all the same, as undefined.
      if (runtime === "bun") assert.equal((await k.ok("typeof fresh")).result, "'undefined'");
      else assert.equal((await k.run("fresh")).ename, "ReferenceError");
      await k.ok("%%sql --out kept\nselect 7 as n");
      await k.run("%%sql --out kept\nselect * from nope");
      assert.equal((await k.ok("kept.rows[0].n")).result, "7");
      assert.equal((await k.ok("%%sql --out kept\n-- nothing")).result, null);
      assert.equal((await k.ok("kept.rows[0].n")).result, "7");
    });

    test("refusals and a missing variable run nothing", async (t) => {
      const k = kernel(t, runtime);
      await k.ok("%%sql\ncreate table z(i int)");
      const missing = await k.run("%%sql\ninsert into z values (1);\nselect ${nobody}");
      assert.equal(missing.ename, "ReferenceError");
      assert.deepEqual(missing.traceback, ["ReferenceError: nobody is not defined"]);
      const call = await k.run("%%sql\ninsert into z values (1);\nselect ${Math.random()}");
      assert.deepEqual([call.ename, call.evalue], ["SqlCellError", VALUES]);
      const option = await k.run("%%sql --bad\ninsert into z values (1)");
      assert.equal(option.ename, "SqlCellError");
      assert.match((await k.ok("%%sql\nselect count(*) as c from z")).result ?? "", /0 \| 0/);
    });

    test("an interrupt stops the query, runs no later statement and keeps the runtime", async (t) => {
      const k = kernel(t, runtime);
      const pid = (await k.ok("process.pid")).result;
      await k.ok("%%sql\ncreate table ran(i int)");
      // It stops by itself: terminating can end the runtime (#647).
      const sent = t.mock.method(CdpSession.prototype, "send");
      const id = k.send(
        "%%sql\ninsert into ran values (1);\nselect count(*) from range(1000000) a, range(1000000) b where a.range + b.range = 7;\ninsert into ran values (2)",
      );
      // Long enough for the database to open and the slow statement to start.
      await new Promise((r) => setTimeout(r, 3000));
      await k.interrupt();
      const stopped = await k.wait(id);
      assert.equal(stopped.ename, "Interrupted");
      assert.deepEqual(sent.mock.calls.filter((c) => c.arguments[0] === "Runtime.terminateExecution"), []);
      assert.match((await k.ok("%%sql\nselect sum(i) as s from ran")).result ?? "", /0 \| 1/);
      assert.equal((await k.ok("process.pid")).result, pid);
    });
  }).catch(assert.ifError);
}

test("on workerd a %%sql cell fails with the reason ganymede.sql gives", { skip: !hasWorkerd, timeout: 60_000 }, async (t) => {
  const k = kernel(t, "workerd");
  const failed = await k.run("%%sql\nselect 1; select 2");
  assert.equal(failed.ename, "SqlCellError", failed.evalue);
  const tag = await k.run("await ganymede.sql`select 1`");
  assert.equal(failed.evalue, tag.evalue);
  assert.match(failed.evalue ?? "", /workerd has no DuckDB/);
});

test("editor features treat a %%sql cell as they do a %%bash one", { skip: noRegistry, timeout: 60_000 }, async (t) => {
  const types = new LanguageService(
    { notebookDir: process.cwd(), npmCache: null, deno: null, denoTypes: false, typeFiles: [], typePackages: [] },
    { budgetMs: 30_000 },
  );
  t.after(() => types.close());
  const k = kernel(t, "node", types);
  await k.ok("const min = 2;");
  await k.ok("%%sql --out big\nselect ${min} as n");
  const complete = async (code: string) => (await k.ask("is_complete_request", { code }, "is_complete_reply")).status;
  assert.equal(await complete("%%sql\nselect ("), "incomplete");
  assert.equal(await complete("%%sql\nselect 1;  "), "complete");
  assert.equal(await complete("%%sql\nselect (\n"), "complete");
  const code = "%%sql\nbig.";
  assert.deepEqual((await k.ask("complete_request", { code, cursor_pos: code.length }, "complete_reply")).matches, []);
  assert.equal((await k.ask("inspect_request", { code: "%%sql\nbig", cursor_pos: 9 }, "inspect_reply")).found, false);
  // The runtime has no `ghost`, so only the language service, from --out, knows its type.
  assert.equal((await k.run("%%sql --out ghost\nselect * from nope")).status, "error");
  const typed = await k.ask("complete_request", { code: "ghost.", cursor_pos: 6 }, "complete_reply");
  assert.ok((typed.matches as string[]).includes("columns"), JSON.stringify(typed.matches));

  const comm = async (target: string, data: Record<string, unknown>) => {
    const commId = crypto.randomUUID();
    k.channels.push("shell", "comm_open", { comm_id: commId, target_name: target, data: {} });
    const id = k.channels.push("shell", "comm_msg", { comm_id: commId, data: { request: 1, ...data } });
    for (;;) {
      const answer = k.published(id).find((m) => m.header.msg_type === "comm_msg");
      if (answer) return answer.content.data as Record<string, unknown>;
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const diagnostics = "cdp-kernel.diagnostics.v1";
  const language = "cdp-kernel.language.v1";
  assert.deepEqual((await comm(diagnostics, { code: "%%sql\nselect (" })).diagnostics, []);
  const call = "%%sql\nMath.max(";
  assert.equal((await comm(language, { op: "signature", code: call, cursor: call.length })).signature, null);
  const cells = [
    "const lim = 1; const other = { lim: 2 };",
    "%%sql --out rows\nselect ${lim}, ${other.lim}",
    "rows.rows; lim; other.lim;",
  ];
  assert.equal((await comm(language, { op: "definition", cells, cell: 1, cursor: 20 })).locations, null);
  assert.equal((await comm(language, { op: "definition", cells, cell: 2, cursor: 1 })).locations, null);
  // A name a ${...} takes a value from, and one --out sets, stay as they are.
  for (const [cursor, newName] of [[cells[2].indexOf("lim;"), "max"], [cells[2].indexOf("other"), "o2"], [cells[2].indexOf("other.lim") + 6, "p"], [0, "r2"]] as const) {
    const renamed = await comm(language, { op: "rename", cells, cell: 2, cursor, newName });
    assert.equal(renamed.edits, undefined, JSON.stringify(renamed));
    assert.match(String(renamed.error), /A %%sql cell uses this name/, JSON.stringify(renamed));
  }
  const free = await comm(language, { op: "rename", cells: [...cells, "const z = 1; z;"], cell: 3, cursor: 13, newName: "y" });
  assert.deepEqual((free.edits as { cell: number }[]).map((e) => e.cell), [3, 3]);
});
