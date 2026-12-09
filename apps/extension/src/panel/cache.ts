/**
 * Panel thumbnail caches (review fix 2). A fill runs a few workers over a queue; before each download and again before
 * each cache write it asks whether its scan (or recent list) is still the current one, so a superseded run neither
 * starts new downloads nor puts old results in the cache. `keepOnly` evicts entries the current list no longer shows.
 * No DOM or chrome.* here (node --test).
 */
export interface Fill<T> {
  items: readonly T[];
  key: (t: T) => string;
  cache: Map<string, string>;
  /** False once a newer scan or list replaced this one. */
  isCurrent: () => boolean;
  /** The thumbnail data: URL; a rejection caches "" (no preview). */
  get: (t: T) => Promise<string>;
  /** Called after a current result is cached (fills one cell). */
  show: (t: T) => void;
  workers?: number;
}

export async function fillCache<T>(f: Fill<T>): Promise<void> {
  const queue = f.items.filter((t) => !f.cache.has(f.key(t)));
  const worker = async () => {
    for (let t = queue.shift(); t !== undefined && f.isCurrent(); t = queue.shift()) {
      let got = "";
      try {
        got = await f.get(t);
      } catch {
        got = "";
      }
      if (!f.isCurrent()) return;
      f.cache.set(f.key(t), got);
      f.show(t);
    }
  };
  await Promise.all(Array.from({ length: f.workers ?? 3 }, worker));
}

/** Drop every cache entry whose key is not in `keys`. */
export function keepOnly(cache: Map<string, string>, keys: Iterable<string>): void {
  const keep = new Set(keys);
  for (const k of [...cache.keys()]) if (!keep.has(k)) cache.delete(k);
}
