// @vitest-environment node
/**
 * W2-1b fix batch 1 (W1 + W2): the make bar's live price asks the estimate route with `preview: true`. A preview
 * returns the price and no approval key, and writes nothing to the key book: 600 previews (more than the book holds)
 * do not evict a key a confirm already holds, and that key still runs. The real confirm still mints a key as before.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { BASE, post, tempStore } from "./helpers";

tempStore("estimate-preview");
const estimateRoute = await import("@/app/api/generate/estimate/route");
const jobRoute = await import("@/app/api/generate/[jobId]/route");
const generateRoute = await import("@/app/api/generate/route");
const { settleJobs } = await import("@/agent-server/state");
const { runBody } = await import("@/agent-ui/run-body");

const REQ = { mode: "generate", prompt: "a red chair on grass", sources: [] } as const;

beforeEach(() => {
  process.env.STASH_GEN_PROVIDER = "mock";
  process.env.STASH_GEN_PAID_RUN = "1";
  process.env.STASH_GEN_DAILY_CAP = "1000";
});
afterEach(async () => {
  await settleJobs();
  delete process.env.STASH_GEN_PAID_RUN;
});

const estimate = async (body: Record<string, unknown>) => {
  const res = await estimateRoute.POST(post("/api/generate/estimate", body));
  return { status: res.status, body: (await res.json()) as { estimate?: Record<string, unknown> & { approvalKey?: string; credits: number } } };
};
const keyStatus = async (key: string) =>
  ((await (await jobRoute.GET(new Request(`${BASE}/api/generate/${key}`), { params: Promise.resolve({ jobId: key }) })).json()) as { key: { status: string } }).key.status;

it("a preview carries the price and no approval key", async () => {
  const p = await estimate({ ...REQ, preview: true });
  expect(p.status).toBe(200);
  expect(p.body.estimate!.credits).toBeGreaterThan(0);
  expect(p.body.estimate).not.toHaveProperty("approvalKey");
  const real = await estimate(REQ);
  expect(real.body.estimate!.approvalKey).toMatch(/^a_[0-9a-f]{32}$/);
  expect(real.body.estimate!.credits).toBe(p.body.estimate!.credits);
});

it("600 previews do not evict a key issued before them; that key still runs once", async () => {
  const held = (await estimate(REQ)).body.estimate!;
  for (let i = 0; i < 600; i++) expect((await estimate({ ...REQ, prompt: `typing ${i}`, preview: true })).status).toBe(200);
  expect(await keyStatus(held.approvalKey!)).toBe("unused");
  const body = runBody(REQ as never, held as never)!;
  const res = await generateRoute.POST(post("/api/generate", body));
  expect(res.status).toBe(202);
  expect(await keyStatus(held.approvalKey!)).toBe("job");
});

it("a preview is refused with `replaces` or a flag that is not true", async () => {
  const held = (await estimate(REQ)).body.estimate!;
  expect((await estimate({ ...REQ, preview: true, replaces: held.approvalKey })).status).toBe(400);
  expect((await estimate({ ...REQ, preview: "yes" })).status).toBe(400);
  expect(await keyStatus(held.approvalKey!)).toBe("unused");
});
