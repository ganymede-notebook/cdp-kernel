/** Options for `ganymede.device()`. */
export interface DeviceOptions {
  /** How long to wait for an app to answer, in ms. With no app to ask, the answer is immediate. */
  timeout?: number;
}

/**
 * The device that shows this notebook, from `ganymede.device()`. Where an
 * app answers, it has the app's namespaces, such as `clipboard`: see the
 * [reference](https://ganymede-notebook.com/docs/cell-api/device).
 */
export interface KernelDevice {
  /** Whether a Ganymede app answers. When `false`, every call fails `unavailable`. */
  readonly available: boolean;
  /**
   * Whether the app answers a method.
   *
   * @param method The method, such as `"clipboard.readText"`.
   */
  has(method: string): boolean;
  /** The app's namespaces and methods. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly [name: string]: any;
}

/** `ganymede.device()` in a kernel no app answers: `available` is `false`, and calls fail `unavailable`. */
export function unavailableDevice(options?: DeviceOptions): Promise<KernelDevice>;
