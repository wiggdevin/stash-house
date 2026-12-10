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

/**
 * The panel's one thumbnail queue (review W5): every scan and Scan more adds to it; at most `max` downloads run at once
 * across all of them, and a key already cached, queued or in flight is never fetched again. `reset` (a new scan) drops
 * what waits, and an answer of the old scan that arrives late is not cached; the worker aborts those downloads.
 */
export interface ThumbQueueOptions<T> {
  key: (t: T) => string;
  cache: Map<string, string>;
  get: (t: T) => Promise<string>;
  show: (t: T) => void;
  max?: number;
}
export class ThumbQueue<T> {
  private queue: T[] = [];
  private readonly waiting = new Set<string>();
  private readonly inFlight = new Set<string>();
  private running = 0;
  private gen = 0;
  private readonly o: ThumbQueueOptions<T>;
  constructor(o: ThumbQueueOptions<T>) {
    this.o = o;
  }

  add(items: readonly T[]): void {
    for (const t of items) {
      const k = this.o.key(t);
      if (this.o.cache.has(k) || this.waiting.has(k) || this.inFlight.has(k)) continue;
      this.waiting.add(k);
      this.queue.push(t);
    }
    this.pump();
  }

  reset(): void {
    this.gen++;
    this.queue = [];
    this.waiting.clear();
    this.inFlight.clear();
  }

  private pump(): void {
    while (this.running < (this.o.max ?? 3) && this.queue.length) {
      const t = this.queue.shift()!;
      const k = this.o.key(t);
      this.waiting.delete(k);
      this.inFlight.add(k);
      this.running++;
      const gen = this.gen;
      void this.o
        .get(t)
        .catch(() => "")
        .then((got) => {
          this.running--;
          if (gen === this.gen) {
            this.inFlight.delete(k);
            this.o.cache.set(k, got);
            this.o.show(t);
          }
          this.pump();
        });
    }
  }
}
