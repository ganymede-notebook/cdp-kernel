// @ts-self-types="./device.d.mts"
// jupyter.device() (#631) in a kernel no app answers. The kernel has no
// device code: a preload that reaches an app replaces `device` on the
// namespace (Ganymede's apps are to do so, ganymede#1369). This one stands
// in elsewhere, so a cell can ask `available` or `has()` on any kernel, and
// a call rejects with a DeviceError `unavailable`, whatever it is named.
// `on` is the exception: it answers a function, as Ganymede's client does.

const DISPLAY = Symbol.for("Jupyter.display");

/** What a call answers: a rejected promise that can also be read as a stream. */
function unavailable(method) {
  const error = Object.assign(new Error(`device.${method} isn't available: no app answers jupyter.device() in this kernel`), {
    name: "DeviceError",
    code: "unavailable",
  });
  const answer = Promise.reject(error);
  const read = () => {
    answer.catch(() => {
      // Whoever reads the stream gets the same error from next().
    });
  };
  return Object.assign(answer, {
    next() {
      read();
      return Promise.reject(error);
    },
    return(value) {
      read();
      return Promise.resolve({ done: true, value });
    },
    [Symbol.asyncIterator]() {
      read();
      return answer;
    },
  });
}

/** `target`, with every name it lacks a namespace that can also be called. */
function standIn(target, path) {
  return new Proxy(target, {
    get(object, key) {
      // `then` is what an await looks for: with one, the device would never
      // resolve. `toJSON` is what JSON.stringify looks for.
      if (typeof key === "symbol" || key in object || key === "then" || key === "toJSON") return Reflect.get(object, key);
      const name = path ? `${path}.${key}` : key;
      const call = () => unavailable(name);
      return standIn(call, name);
    },
  });
}

/** `device.on(event, handler)` answers at once with a function that removes the handler. */
function on(event) {
  console.error(`device.on(${JSON.stringify(event)}): no app answers jupyter.device() in this kernel, so the handler never runs`);
  return () => {};
}

const members = { available: false, has: () => false, input: null, on };
// Displaying a value looks for the names a chart or a table has, and this
// object answers to any name. Not enumerable, so console.log leaves it out.
Object.defineProperty(members, DISPLAY, { value: () => ({ "text/plain": "Device { available: false }" }) });
const device = standIn(Object.freeze(members), "");

export async function unavailableDevice() {
  return device;
}
