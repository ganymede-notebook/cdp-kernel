import type { ShellResult } from "./display.mjs";

export class ShellCellError extends Error {
  constructor(message: string, result?: ShellResult);
  /** The result of a command that failed. */
  result?: ShellResult;
}
export function shellOffMessage(runtime: string): string;
export const SHELL_UNAVAILABLE: string;
export const quietRejections: WeakSet<object>;
