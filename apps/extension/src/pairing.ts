export interface PairToken { token: string; tokenId: string; expiresAt: string; }
type PollState = "paired" | "pending" | "closed";

export interface PairDeps<P> {
  pending(): Promise<{ pair: P | null; paired: boolean }>;
  poll(pair: P): Promise<PairToken | null | "closed">;
  keep(token: PairToken, pair: P): Promise<void>;
  forget(token: PairToken): Promise<void>;
  drop(pair: P | null): Promise<unknown>;
  revoke(token: PairToken, pair: P): Promise<void>;
  cancelOnServer(pair: P): Promise<boolean>;
}

/** Runs async tasks strictly one after another. */
export function serialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => undefined);
    return next;
  };
}

export class Pairing<P> {
  readonly run = serialQueue();
  private cancels = 0;
  private readonly deps: PairDeps<P>;
  constructor(deps: PairDeps<P>) { this.deps = deps; }

  poll(): Promise<{ state: PollState; revoked?: boolean; released?: unknown }> {
    const asked = this.cancels;
    return this.run(async () => {
      if (asked !== this.cancels) return { state: "closed" as const };
      const { pair, paired } = await this.deps.pending();
      if (!pair) return { state: paired ? ("paired" as const) : ("closed" as const) };
      const got = await this.deps.poll(pair);
      if (got === null) return { state: "pending" as const };
      if (got === "closed") return { state: "closed" as const, ...released(await this.deps.drop(pair)) };
      if (asked !== this.cancels) return { state: "closed" as const, revoked: await this.revoke(got, pair) };
      await this.deps.keep(got, pair);
      if (asked !== this.cancels) {
        await this.deps.forget(got).catch(() => undefined);
        const revoked = await this.revoke(got, pair);
        return { state: "closed" as const, revoked, ...released(await this.deps.drop(pair).catch(() => undefined)) };
      }
      return { state: "paired" as const };
    });
  }

  private revoke(got: PairToken, pair: P): Promise<boolean> {
    return this.deps.revoke(got, pair).then(() => true, () => false);
  }

  cancel(): Promise<{ ok: true; serverClosed: boolean; released?: unknown }> {
    this.cancels++;
    return this.run(async () => {
      const { pair } = await this.deps.pending();
      const serverClosed = pair ? await this.deps.cancelOnServer(pair).catch(() => false) : false;
      return { ok: true as const, serverClosed, ...released(await this.deps.drop(pair)) };
    });
  }
}

const released = (r: unknown) => (r === undefined ? {} : { released: r });
