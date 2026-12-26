/** Runs jobs side by side. One that fails stops the others, and all have ended before this returns, so nothing goes on for an answer that will not come. */
export async function together<T extends readonly unknown[]>(signal: AbortSignal | undefined, start: (signal: AbortSignal) => readonly [...{ [K in keyof T]: Promise<T[K]> }]): Promise<T> {
  const stop = new AbortController(), jobs = start(signal ? AbortSignal.any([signal, stop.signal]) : stop.signal) as readonly Promise<unknown>[];
  // The one that failed first is the reason; the others only say that they were stopped.
  let failed: { why: unknown } | undefined; const all = await Promise.all(jobs.map((job) => job.catch((why: unknown) => { failed ??= { why }; stop.abort(); })));
  if (failed) throw failed.why;
  return all as unknown as T;
}
