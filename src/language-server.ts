// What a language-service worker does with the client's requests
// (src/language-client.ts), the same in a Node worker thread
// (src/language-service-worker.ts) and a page's Web Worker
// (src/browser/language-worker.ts, #524): holds the cells that arrive
// before TypeScript has loaded, answers null until it has, and answers the
// requests that need the target's type packages with null until they are in.
// Inspections are held rather than answered null while either is loading, and
// so are ones whose signature says `any` or `unknown` before the type packages
// are in, which the client gets as provisional (#654). No Node imports.

import type { NotebookTypesCore } from "./notebook-types-core.ts";
import type { Result, WorkerRequest, WorkerResponse } from "./language-client.ts";

export class LanguageServer {
  readonly #post: (response: WorkerResponse) => void;
  /** Null until TypeScript is loaded. */
  #types: NotebookTypesCore | null = null;
  /** Cells that ran before TypeScript loaded, replayed to it. */
  #cells: string[] = [];
  /** Inspections waiting for TypeScript or the type packages, to be asked again. */
  #held: WorkerRequest[] = [];
  readonly #again: (request: WorkerRequest) => void;
  /**
   * Type packages still loading, or failed: diagnostics wait for them, as
   * without them a target's globals are errors (#514).
   */
  #typePackagesPending: number;
  #typePackagesFailed = false;

  /** `again` takes a held inspection back the way its caller takes a new request. */
  constructor(
    post: (response: WorkerResponse) => void,
    typePackages = 0,
    again: (request: WorkerRequest) => void = (request) => this.handle(request),
  ) {
    this.#post = post;
    this.#typePackagesPending = typePackages;
    this.#again = again;
  }

  /** TypeScript has loaded: the service takes over, after the cells that ran so far. */
  start(types: NotebookTypesCore): void {
    for (const code of this.#cells) types.addCell(code);
    this.#cells = [];
    this.#types = types;
    this.#release();
  }

  /** One of the type packages given to the constructor is in, or failed. */
  typePackageDone(failed: boolean): void {
    if (failed) this.#typePackagesFailed = true;
    this.#typePackagesPending--;
    if (this.#typePackagesPending === 0) this.#release();
  }

  #release(): void {
    const held = this.#held;
    this.#held = [];
    for (const request of held) this.#again(request);
  }

  handle(request: WorkerRequest): void {
    const types = this.#types;
    switch (request.type) {
      case "cell":
        if (types === null) this.#cells.push(request.code);
        else types.addCell(request.code);
        return;
      case "reset":
        if (types === null) this.#cells = [];
        else types.reset();
        return;
      case "complete":
      case "quickInfo":
      case "diagnostics":
      case "signature":
      case "definition":
      case "rename":
        if (types === null) {
          // The client waits longer for an inspection than for the rest, so it
          // is held, not answered null, until TypeScript has loaded (#654).
          if (request.type === "quickInfo") this.#held.push(request);
          else this.#post({ id: request.id, result: null });
          return;
        }
        try {
          let result: Result;
          // Nothing to say, or an `any` or `unknown` in the signature (not the
          // JSDoc), may only mean a type package isn't in yet (#654).
          let unsure = false;
          if (request.type === "quickInfo") {
            const info = types.quickInfoParts(request.code, request.cursor);
            result = info?.text ?? null;
            unsure = info === null || /\b(any|unknown)\b/.test(info.display);
          } else result = this.#answer(types, request);
          if (unsure && this.#typePackagesPending > 0) {
            this.#held.push(request);
            // It may also be the whole answer, such as `(x: any) => void`.
            if (result !== null) this.#post({ id: request.id, provisional: String(result) });
          } else if (this.#typePackagesPending > 0) this.#post({ id: request.id, result, loading: true });
          else this.#post({ id: request.id, result });
        } catch (err) {
          this.#post({ id: request.id, error: err instanceof Error ? err.stack ?? err.message : String(err) });
        }
    }
  }

  /** The answer to a request for a loaded service, other than an inspection. */
  #answer(types: NotebookTypesCore, request: Exclude<WorkerRequest, { type: "cell" | "reset" | "quickInfo" }>): Result {
    // Without the target's type packages, its globals would be errors and
    // unknown names, so these answer null until they are in (#514, #522).
    const typesReady = this.#typePackagesPending === 0 && !this.#typePackagesFailed;
    switch (request.type) {
      case "complete":
        return types.complete(request.code, request.cursor);
      case "diagnostics":
        return typesReady ? types.diagnostics(request.code, request.budgetMs) : null;
      case "signature":
        return typesReady ? types.signature(request.code, request.cursor, request.budgetMs) : null;
      case "definition":
        return typesReady ? types.definition(request.cells, request.cell, request.cursor, request.budgetMs) : null;
      case "rename":
        return typesReady ? types.rename(request.cells, request.cell, request.cursor, request.newName, request.budgetMs) : null;
    }
  }
}
