// @vitest-environment node
/**
 * Audit 2026-12-15 (wave 3), POST /api/agent/loop/lock: a lease granted to a seat run that ended during the request,
 * or to a request whose caller went away, is given back at once instead of holding the canvas write turn until the
 * TTL (or until the seat run ends). A fake live seat run and the real writeLock; no CLI, no sync server.
 */
import { afterEach, expect, it } from "vitest";
import { tempStore } from "./helpers";

tempStore("loop-lock-audit3");
const { agentGlobals, liveRun } = await import("@/agent-server/state");
const { writeLock } = await import("@/agent-server/loop");
const lockRoute = await import("@/app/api/agent/loop/lock/route");
type LiveRun = NonNullable<ReturnType<typeof liveRun>>;

const SCOPE = "canvas:lock-audit3";
const RUN = "r_" + "a".repeat(32);
const OTHER = "r_" + "b".repeat(32);
const LOOP = "l_audit3";

function setup() {
  const lock = writeLock((id) => !!liveRun(id));
  const run = { runId: RUN, scope: SCOPE, seat: { loopId: LOOP, seat: 1, round: 1 }, closed: false } as unknown as LiveRun & { closed: boolean };
  agentGlobals().runs.set(RUN, run);
  agentGlobals().loops.set(SCOPE, { loopId: LOOP, storeScope: undefined as never, stop() {}, lock });
  return { lock, run };
}
afterEach(() => {
  agentGlobals().runs.delete(RUN);
  agentGlobals().loops.delete(SCOPE);
});

const acquireReq = (signal?: AbortSignal) =>
  new Request("http://127.0.0.1:5351/api/agent/loop/lock", {
    method: "POST",
    headers: { "content-type": "application/json", "x-stash-agent-run": RUN, host: "127.0.0.1:5351" },
    body: JSON.stringify({ action: "acquire" }),
    signal,
  });
/** True when another holder gets the turn within 200 ms (the lock is free), false when it is still held. */
const freeSoon = async (lock: ReturnType<typeof writeLock>) => {
  const got = await Promise.race([lock.acquire(OTHER), new Promise<null>((r) => setTimeout(() => r(null), 200))]);
  if (got) lock.release(OTHER, got);
  return got !== null;
};

it("a seat run that ends while its acquire is granted gets 409 and the turn goes back at once", async () => {
  const { lock, run } = setup();
  const acquire = lock.acquire.bind(lock);
  // The run's cleanup (liveHolders.delete, lock.drop) finishes in the gap before the grant: drop found nothing.
  lock.acquire = async (id: string) => {
    run.closed = true;
    lock.drop(id);
    return acquire(id);
  };
  const res = await lockRoute.POST(acquireReq());
  expect(res.status).toBe(409);
  expect(await freeSoon(lock)).toBe(true);
});

it("a queued acquire whose caller went away gives the granted turn back", async () => {
  const { lock } = setup();
  const first = (await lock.acquire(OTHER))!;
  const gone = new AbortController();
  const pending = lockRoute.POST(acquireReq(gone.signal));
  await new Promise((r) => setTimeout(r, 20));
  gone.abort();
  lock.release(OTHER, first);
  const res = await pending;
  expect(res.status).toBe(409);
  expect(await freeSoon(lock)).toBe(true);
});

it("a live seat still gets and keeps its lease", async () => {
  const { lock } = setup();
  const res = await lockRoute.POST(acquireReq());
  expect(res.status).toBe(200);
  const { lease } = (await res.json()) as { lease: string };
  expect(lease).toMatch(/^[0-9a-f]{32}$/);
  expect(await freeSoon(lock)).toBe(false);
  expect(lock.release(RUN, lease)).toBe(true);
});
