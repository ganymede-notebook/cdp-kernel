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
  run(
    script: string,
    options?: {
      show?: boolean | { stdout: boolean; stderr: boolean };
      env?: ShellOptions["env"];
      /** Keep the output for the result; default true. */
      collect?: boolean;
    },
  ): Promise<Result>;
}

/** A step's processes; for tests. */
export function stepProcesses(
  root: number,
  table?: () => { pid: number; ppid: number; pgid: number; sess: number; zombie: boolean }[],
  kill?: (pgid: number, signal: NodeJS.Signals | 0) => boolean,
): {
  groups: Set<number>;
  add(rows: { pid: number; ppid: number; pgid: number; sess: number; zombie: boolean }[]): void;
  signal(name: NodeJS.Signals): boolean;
  alive(): boolean;
};

/** Ends the steps' processes when its stdin closes. */
export const REAPER_SCRIPT: string;

export function createShell(host: {
  signal: () => AbortSignal;
  /** The most bytes kept of each output stream. */
  maxOutput?: number;
  /** Takes the lines for REAPER_SCRIPT. */
  reaper?: (line: string) => void;
}): Shell;
