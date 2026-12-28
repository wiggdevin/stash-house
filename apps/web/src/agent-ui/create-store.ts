/** A value with subscribers. Not a client file: server code reaches it through library/api-client, and `next build` runs it there. */
export interface Store<T> { get: () => T; set: (next: T | ((prev: T) => T)) => void; subscribe: (fn: () => void) => () => void; }
export function createStore<T>(initial: T): Store<T> {
  let value = initial;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      const v = typeof next === "function" ? (next as (p: T) => T)(value) : next;
      if (!Object.is(v, value)) { value = v; for (const s of subs) s(); }
    },
    subscribe: (fn) => (subs.add(fn), () => void subs.delete(fn)),
  };
}
