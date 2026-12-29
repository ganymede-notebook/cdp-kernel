import type { ShellOptions, ShellResult as Result } from "./display.mjs";

export class ShellResult implements Result {
  constructor(fields: Pick<Result, "code" | "signal" | "stdout" | "stderr" | "ms">);
  readonly code: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly ms: number;
  json(): any;
  lines(): string[];
  toString(): string;
}

export interface Shell {
  /**
   * Runs `script` in the session and resolves to its result, whatever its
   * exit status. `show` may name the streams to show as they come.
   */
  run(script: string, options?: { show?: boolean | { stdout: boolean; stderr: boolean }; env?: ShellOptions["env"] }): Promise<Result>;
}

export function createShell(host: { signal: () => AbortSignal }): Shell;
