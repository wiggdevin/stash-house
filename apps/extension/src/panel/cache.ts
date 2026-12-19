export interface Fill<T> {
  items: readonly T[];
  key: (t: T) => string;
  cache: Map<string, string>;
  isCurrent: () => boolean;
  get: (t: T) => Promise<string>;
  show: (t: T) => void;
  workers?: number;
}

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

interface ThumbQueueOptions<T> {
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
  constructor(o: ThumbQueueOptions<T>) { this.o = o; }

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
      void this.o.get(t).catch(() => "").then((got) => {
        this.running--;
        if (gen === this.gen) { this.inFlight.delete(k); this.o.cache.set(k, got); this.o.show(t); }
        this.pump();
      });
    }
  }
}
