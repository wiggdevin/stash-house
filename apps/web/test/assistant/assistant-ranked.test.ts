// @vitest-environment node
/**
 * Colour and image search for outside assistants, end to end over a synthetic library: closest first, only real
 * matches, this workspace and user only, and pages that hold still. Synthetic pictures and a fake model only.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { fixtureScope } from "../fixture-store";
import { fakeOllama, syntheticImage } from "../insights/fake-ollama";
import { saver, useInsightHome } from "../insights/flow-kit";

useInsightHome("assistant-ranked");
vi.stubEnv("STASH_AUTH_MODE", "open");
const data = await import("@stash/data");
const { runInsightsPass } = await import("@/insights-server/worker");
const { setOllamaTransport } = await import("@/insights-server/ollama");
const { setQueryFeatureLookup } = await import("@/insights-server/query");
const { analyseQueryImage, ephemeralQueryLookup } = await import("@/insights-server/query-ephemeral");
const { putEphemeral } = await import("@/ephemeral/media");
const search = await import("@/app/api/assistant/search/route");
const queries = await import("@/app/api/assistant/image-queries/route");

const base = "http://127.0.0.1:5590", fake = fakeOllama({ down: () => false });
type Reply = { status: number; body: { total: number; nextCursor: string | null; items: { id: string }[]; code?: string } };
let token = "", red = "", orange = "", blue = "", scope: ReturnType<typeof fixtureScope>;
const get = async (qs: string): Promise<Reply> => {
  const res = await search.GET(new Request(`${base}/api/assistant/search?${qs}`, { headers: { authorization: `Bearer ${token}` } }));
  return { status: res.status, body: await res.json() as Reply["body"] };
};
const ids = (r: Reply) => r.body.items.map((i) => i.id);

beforeAll(async () => {
  scope = fixtureScope(); setOllamaTransport(fake.transport); setQueryFeatureLookup(ephemeralQueryLookup);
  const store = data.getStore(scope), save = await saver(scope);
  red = save("(1) Pinterest", syntheticImage("E8552A", "F2A03C")).id;
  orange = save("(2) Pinterest", syntheticImage("E0602F", "F0A040")).id;
  blue = save("(3) Pinterest", syntheticImage("2A5BE8", "3C7AF2")).id;
  data.getIdentityStore().db.exec("UPDATE item_insights SET next_at=0");
  await runInsightsPass({ db: data.getIdentityStore().db, transport: fake.transport });
  token = data.createCredential(store, { kind: "assistant", name: "Test client", scopes: ["library:read", "boards:read"] }).token;
});
afterAll(() => { setOllamaTransport(null); setQueryFeatureLookup(null); vi.unstubAllEnvs(); });

it("search_by_color: the closest colour ranks first and an item without a close colour is absent", async () => {
  const r = await get("nearColor=%23E8552A&limit=50");
  expect(r.status).toBe(200);
  expect(ids(r).indexOf(red)).toBeLessThan(ids(r).indexOf(orange));
  expect([ids(r).includes(red), ids(r).includes(orange), ids(r).includes(blue)]).toEqual([true, true, false]);
  expect(ids(await get("nearColor=2a5be8"))[0]).toBe(blue);
});

it("search_by_color pages with the cursor it returned; an unknown one answers 410", async () => {
  const all = ids(await get("nearColor=e8552a&limit=50")), one = await get("nearColor=e8552a&limit=1");
  expect(one.body.nextCursor).toMatch(/^r1\./);
  const two = await get(`nearColor=e8552a&limit=1&cursor=${one.body.nextCursor}`);
  expect([ids(one), ids(two), two.body.total]).toEqual([[all[0]], [all[1]], all.length]);
  expect(await get("nearColor=e8552a&cursor=r1.0123456789abcdef.1")).toMatchObject({ status: 410, body: { code: "cursor_expired" } });
});

it("search_by_image: pending, then its own near-duplicate first; a foreign or unknown handle gets the same 410", async () => {
  const up = await queries.POST(new Request(`${base}/api/assistant/image-queries`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "image/png" }, body: new Uint8Array(syntheticImage("2A5BE8", "3C7AF2")) }));
  expect(up.status).toBe(201);
  const { imageQueryId } = await up.json() as { imageQueryId: string };
  expect((await get(`imageQueryId=${imageQueryId}`)).status).toBe(202);
  await analyseQueryImage({ workspaceId: scope.workspaceId, userId: scope.userId }, imageQueryId);
  const r = await get(`imageQueryId=${imageQueryId}&limit=50`);
  expect([r.status, ids(r)[0], ids(r).includes(red)]).toEqual([200, blue, false]);
  const foreign = putEphemeral({ workspaceId: scope.workspaceId, userId: "someone-else" }, "query", syntheticImage("2A5BE8"));
  const a = await get(`imageQueryId=${foreign.handle}`), b = await get(`imageQueryId=iq_${"0".repeat(48)}`);
  expect([a.status, b.status]).toEqual([410, 410]);
  expect(a.body).toEqual(b.body);
});
