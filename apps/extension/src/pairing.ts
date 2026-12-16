/**
 * Pairing poll and Cancel, one at a time (review 2z W2). Before, a poll already out on the network when the person
 * pressed Cancel could come back with a token and store it after Cancel had forgotten the attempt: the browser was
 * paired against the person's choice. Now every pairing step runs in one queue, and Cancel bumps a counter at once
 * (before it waits its turn); a poll that started before a Cancel and comes back with a token revokes that token
 * instead of keeping it. No chrome.* here (node --test); storage and the server calls are injected.
 */
export interface PairToken {
  token: string;
  tokenId: string;
  expiresAt: string;
}
export type PollState = "paired" | "pending" | "closed";

export interface PairDeps<P> {
  /** The attempt in progress (null when none) and whether this browser holds a token. */
  pending(): Promise<{ pair: P | null; paired: boolean }>;
  /** Asks the server: a token, null while pending, "closed" when denied, expired or used. */
  poll(pair: P): Promise<PairToken | null | "closed">;
  /** Stores the token, bound to the attempt it came from, and forgets the attempt. */
  keep(token: PairToken, pair: P): Promise<void>;
  /** Removes a token `keep` stored (only when it is still the stored one). */
  forget(token: PairToken): Promise<void>;
  /** Forgets the attempt; what it returns (the release of its host grant) is passed on as `released`. */
  drop(pair: P | null): Promise<unknown>;
  /** Revokes a token on the server of the attempt that collected it. */
  revoke(token: PairToken, pair: P): Promise<void>;
  /** Ends the attempt on the server; true when the server closed it. */
  cancelOnServer(pair: P): Promise<boolean>;
}

export class Pairing<P> {
  private tail: Promise<unknown> = Promise.resolve();
  private cancels = 0;
  private readonly deps: PairDeps<P>;

  constructor(deps: PairDeps<P>) {
    this.deps = deps;
  }

  /** Runs `fn` after every pairing step queued before it. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }

  poll(): Promise<{ state: PollState; revoked?: boolean; released?: unknown }> {
    const asked = this.cancels;
    return this.run(async () => {
      if (asked !== this.cancels) return { state: "closed" as const };
      const { pair, paired } = await this.deps.pending();
      if (!pair) return { state: paired ? ("paired" as const) : ("closed" as const) };
      const got = await this.deps.poll(pair);
      if (got === null) return { state: "pending" as const };
      if (got === "closed") return { state: "closed" as const, ...released(await this.deps.drop(pair)) };
      // Cancelled while this poll was out: the credential it collected must not stay valid.
      if (asked !== this.cancels) return { state: "closed" as const, revoked: await this.revoke(got, pair) };
      await this.deps.keep(got, pair);
      // Cancelled while the token was being stored (verify round): take it back out and revoke it.
      if (asked !== this.cancels) {
        await this.deps.forget(got).catch(() => undefined);
        const revoked = await this.revoke(got, pair);
        // keep() already forgot the attempt, so the queued Cancel finds none: its host grant is given back here.
        return { state: "closed" as const, revoked, ...released(await this.deps.drop(pair).catch(() => undefined)) };
      }
      return { state: "paired" as const };
    });
  }

  private revoke(got: PairToken, pair: P): Promise<boolean> {
    return this.deps.revoke(got, pair).then(
      () => true,
      () => false,
    );
  }

  cancel(): Promise<{ ok: true; serverClosed: boolean; released?: unknown }> {
    this.cancels++;
    return this.run(async () => {
      const { pair } = await this.deps.pending();
      let serverClosed = false;
      if (pair) serverClosed = await this.deps.cancelOnServer(pair).catch(() => false);
      return { ok: true as const, serverClosed, ...released(await this.deps.drop(pair)) };
    });
  }
}

/** `released` only when drop gave one (the fakes in the tests give none). */
const released = (r: unknown) => (r === undefined ? {} : { released: r });
