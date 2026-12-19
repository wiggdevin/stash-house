interface CacheOpts<T> { key: (t: T) => string; cache: Map<string, string>; get: (t: T) => Promise<string>; show: (t: T) => void }
export interface Fill<T> extends CacheOpts<T> { items: readonly T[]; isCurrent: () => boolean; workers?: number }

export async function fillCache<T>(f: Fill<T>): Promise<void> {
  const queue = f.items.filter((t) => !f.cache.has(f.key(t)));
  const worker = async () => {
    for (let t = queue.shift(); t !== undefined && f.isCurrent(); t = queue.shift()) {
      const got = await f.get(t).catch(() => "");
      if (!f.isCurrent()) return;
      f.cache.set(f.key(t), got);
      f.show(t);
    }
  };
  await Promise.all(Array.from({ length: f.workers ?? 3 }, worker));
}

export function keepOnly(cache: Map<string, string>, keys: Iterable<string>): void {
  const keep = new Set(keys);
  for (const k of [...cache.keys()]) if (!keep.has(k)) cache.delete(k);
}

export class ThumbQueue<T> {
  private queue: T[] = [];
  private readonly pending = new Set<string>();
  private running = 0;
  private gen = 0;
  private readonly o: CacheOpts<T> & { max?: number };
  constructor(o: CacheOpts<T> & { max?: number }) { this.o = o; }

  add(items: readonly T[]) {
    for (const t of items) {
      const k = this.o.key(t);
      if (this.o.cache.has(k) || this.pending.has(k)) continue;
      this.pending.add(k);
      this.queue.push(t);
    }
    this.pump();
  }

  reset() { this.gen++; this.queue = []; this.pending.clear(); }

  private pump() {
    while (this.running < (this.o.max ?? 3) && this.queue.length) {
      const t = this.queue.shift()!, k = this.o.key(t), gen = this.gen;
      this.running++;
      void this.o.get(t).catch(() => "").then((got) => {
        this.running--;
        if (gen === this.gen) { this.pending.delete(k); this.o.cache.set(k, got); this.o.show(t); }
        this.pump();
      });
    }
  }
}
