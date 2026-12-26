/** Runs jobs side by side. One that fails stops the others, and all have ended before this returns, so nothing goes on for an answer that will not come. */
export async function together<T extends readonly unknown[]>(signal: AbortSignal | undefined, start: (signal: AbortSignal) => readonly [...{ [K in keyof T]: Promise<T[K]> }]): Promise<T> {
  const stop = new AbortController(), jobs = start(signal ? AbortSignal.any([signal, stop.signal]) : stop.signal) as readonly Promise<unknown>[];
  const all = await Promise.allSettled(jobs.map((job) => job.catch((e: unknown) => { stop.abort(); throw e; }))), failed = all.flatMap((x) => (x.status === "rejected" ? [x.reason as { reason?: string }] : []));
  // The one that failed first is the reason; the others only say that they were stopped.
  if (failed.length) throw failed.find((e) => signal?.aborted || e?.reason !== "cancelled") ?? failed[0];
  return all.map((x) => (x as PromiseFulfilledResult<unknown>).value) as unknown as T;
}
