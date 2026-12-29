// @ts-self-types="./shell-error.d.mts"
// What shell cells and ganymede.sh fail with. On its own, and with no
// imports, since the kernel (src/shell-cell.ts) and every target load it,
// while runtime/shell.mjs, which starts processes, loads only where it can.

export class ShellCellError extends Error {
  /** `result`: the ShellResult of a command that failed. */
  constructor(message, result) {
    super(message);
    if (result !== undefined) this.result = result;
  }
}
// On the prototype, so the stack's first line, taken as the error is made,
// names it too.
ShellCellError.prototype.name = "ShellCellError";

export const shellOffMessage = (runtime) =>
  `Shell cells are off in this kernel. Turn them on with \`cdp-kernel install --runtime ${runtime} --shell-cells\`.`;

export const SHELL_UNAVAILABLE =
  "This kernel can't run shell commands: it can't start processes here. Use a kernel on a computer, such as a connected machine.";

/** Rejections that are no error when nothing handles them (bootstrap.mjs). */
export const quietRejections = new WeakSet();
