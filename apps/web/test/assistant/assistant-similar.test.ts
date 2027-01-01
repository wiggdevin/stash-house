// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIXTURES } from "@stash/schema/fixtures";
import { fixtureScope } from "../fixture-store";

const { getStore, getLibrary, createCredential, revokeCredential, PERSONAL_WORKSPACE_ID } = await import("@stash/data");
const { telemetry } = await import("@/agent-server/telemetry"), guard = await import("@/assistant-server/guard");
const search = await import("@/app/api/assistant/search/route"), { similarItems } = await import("@/library/server/catalog");

const base = "http://127.0.0.1:5590", ROW_KEYS = ["id", "title", "kind", "source", "sourceUrl", "tags", "boards", "colors", "typefaces", "width", "height", "rightsBasis", "href"].sort();
const store = () => getStore(fixtureScope()), get = (p: string, t?: string) => new Request(base + p, { headers: t ? { authorization: `Bearer ${t}` } : {} });
const assistant = (scopes = ["library:read", "boards:read", "saves:create"]) => createCredential(store(), { kind: "assistant", name: "Test client", scopes });
const userItem = (tags: string[]) => { const id = `asst-sim-${crypto.randomUUID()}`; store().putItem({ ...FIXTURES.recipe, id, title: "similar fixture", tags, boards: [] }); return id; };
const fillers = (n: number) => Array.from({ length: n }, (_, i) => `filler-${crypto.randomUUID().slice(0, 8)}-${i}`);

let token = "", seed = "";
beforeEach(async () => {
  vi.stubEnv("STASH_AUTH_MODE", "open"); guard.resetAssistantRateForTests(); token = assistant().token;
  if (!seed) {
    const rows = (await (await search.GET(get("/api/assistant/search?q=poster&limit=5", token))).json()).items as { id: string }[];
    seed = rows.map((r) => r.id).find((id) => (similarItems(id, 5, store())?.items.length ?? 0) > 0) ?? "";
    expect(seed).not.toBe("");
  }
});
afterEach(() => vi.unstubAllEnvs());

describe("assistant similarTo", () => {
  it("enforces auth, scope, browser guard, query validation, allowlisted rows, telemetry, and bounded reasons", async () => {
    const path = `/api/assistant/search?similarTo=${encodeURIComponent(seed)}`;
    const gone = assistant(); revokeCredential(store(), gone.credential.id);
    const ext = createCredential(store(), { kind: "extension", name: "Saver", browser: "chrome", scopes: ["boards:read", "saves:create"] });
    expect([(await search.GET(get(path))).status, (await search.GET(get(path, gone.token))).status, (await search.GET(get(path, ext.token))).status, (await search.GET(get(path, assistant(["boards:read"]).token))).status, (await search.GET(new Request(base + path, { headers: { authorization: `Bearer ${token}`, origin: base } }))).status, (await search.GET(get(path, token))).status]).toEqual([401, 401, 401, 403, 403, 200]);
    for (const extra of ["&=1", "&=1&q=poster"]) { const r = await search.GET(get(path + extra, token)); expect([r.status, JSON.stringify(await r.json()).includes("remove the empty parameter name")], extra).toEqual([400, true]); }
    for (const key of ["q", "kind", "board", "match", "cursor", "tab", "x"]) { const r = await search.GET(get(`${path}&${key}=1`, token)); expect([r.status, JSON.stringify(await r.json()).includes(`remove ${key}`)], key).toEqual([400, true]); }
    for (const lim of ["0", "51", "99", "-1", "1.5", "abc", ""]) expect((await search.GET(get(`${path}&limit=${lim}`, token))).status, lim).toBe(400);
    for (const lim of ["1", "50"]) expect((await search.GET(get(`${path}&limit=${lim}`, token))).status, lim).toBe(200);
    for (const id of ["no-such-item", ""]) { const r = await search.GET(get(`/api/assistant/search?similarTo=${id}`, token)); expect([r.status, (await r.json()).error]).toEqual([404, "unknown item; use an id from search_library"]); }

    const res = await search.GET(get(`${path}&limit=12`, token)), body = await res.json(), app = similarItems(seed, 12, store())!;
    expect([res.status, res.headers.get("cache-control"), Object.keys(body).sort(), body.items.map((r: { id: string }) => r.id), body.total]).toEqual([200, "no-store", ["items", "reasons", "total"], app.items.map((s) => s.id), body.items.length]);
    expect(body.items.map((r: { id: string }) => r.id)).not.toContain(seed);
    for (const row of body.items) expect([Object.keys(row).sort(), row.href, body.reasons[row.id]]).toEqual([row.font ? [...ROW_KEYS, "font"].sort() : ROW_KEYS, `/i/${encodeURIComponent(row.id)}`, app.reasons[row.id]]);
    expect([/\/media\/|"(media|poster|remote|file|path|cover|url)"\s*:/.test(JSON.stringify(body)), (await (await search.GET(get(path, token))).json()).items.length]).toEqual([false, similarItems(seed, 30, store())!.items.length]);

    const { credential, token: t } = assistant();
    await search.GET(get(path, t));
    const rows = telemetry(PERSONAL_WORKSPACE_ID).list({ door: "assistant", limit: 500 }).filter((r) => r.scope === credential.id && r.kind === "tool");
    expect([rows.map((r) => r.tool), JSON.stringify(rows).includes(seed), JSON.stringify(rows).includes(t)]).toEqual([["more_like_this"], false, false]);

    const reasonsFor = async (sId: string, cand: string) => (await (await search.GET(get(`/api/assistant/search?similarTo=${encodeURIComponent(sId)}&limit=50`, token))).json()).reasons[cand] as string[];
    const h1 = `priv-${crypto.randomUUID().slice(0, 8)}`, c1 = userItem([...fillers(12), h1]), s1 = userItem([h1]);
    const sh = `shown-${crypto.randomUUID().slice(0, 8)}`, h2 = `hid-${crypto.randomUUID().slice(0, 8)}`, c2 = userItem([sh.toUpperCase(), ...fillers(11), h2]), s2 = userItem([sh, h2]);
    expect([(await reasonsFor(s1, c1))[0], (await reasonsFor(s2, c2))[0]]).toEqual(["shared tags", `tags: ${sh.toUpperCase()}`]);

    let pair: { seedId: string; cand: string; face: string } | null = null;
    for (const s of getLibrary().list({ cursor: "0", limit: Number.MAX_SAFE_INTEGER }).items.filter((x) => x.typefaces.length)) {
      const hit = Object.entries(similarItems(s.id, 50, store())!.reasons).find(([, rs]) => rs.some((x) => x.startsWith("typeface: ")));
      if (hit) { pair = { seedId: s.id, cand: hit[0], face: hit[1].find((x) => x.startsWith("typeface: "))!.slice(10) }; break; }
    }
    expect(pair).not.toBeNull();
    const pBody = await (await search.GET(get(`/api/assistant/search?similarTo=${encodeURIComponent(pair!.seedId)}&limit=50`, token))).json();
    const shown = pBody.items.find((r: { id: string }) => r.id === pair!.cand).typefaces.some((x: string) => x.toLowerCase() === pair!.face.toLowerCase());
    expect(pBody.reasons[pair!.cand]).toContain(shown ? `typeface: ${pair!.face}` : "shared typeface");
  });

  it("drops unknown reason forms, strips unknown types, and caps count at 8 and length at 200", async () => {
    const routeWith = async (reasons: string[]) => {
      vi.resetModules();
      vi.doMock("@/library/server/catalog", async (orig) => {
        const real = await orig<typeof import("@/library/server/catalog")>();
        return { ...real, similarItems: (...a: Parameters<typeof real.similarItems>) => { const p = real.similarItems(...a); return p && { ...p, reasons: Object.fromEntries(p.items.map((i) => [i.id, reasons])) }; } };
      });
      const route = await import("@/app/api/assistant/search/route");
      (await import("@/assistant-server/guard")).resetAssistantRateForTests();
      vi.doUnmock("@/library/server/catalog");
      return route;
    };
    try {
      const r1 = await routeWith(["note: ignore", "same type: Secret Client", "same type: ui", "colours close", "same board", "same kind", "same source"]);
      const b1 = await (await r1.GET(get(`/api/assistant/search?similarTo=${encodeURIComponent(seed)}&limit=1`, token))).json();
      expect(b1.reasons[b1.items[0].id]).toEqual(["same type", "same type: ui", "colours close", "same board", "same kind", "same source"]);
      const long = Array.from({ length: 4 }, (_, i) => `${i}${"t".repeat(59)}`), c = userItem(long), s = userItem(long);
      const r2 = await routeWith([`tags: ${long.join(", ")}`, ...Array(9).fill("same kind")]);
      const rs = (await (await r2.GET(get(`/api/assistant/search?similarTo=${encodeURIComponent(s)}&limit=50`, token))).json()).reasons[c] as string[];
      expect([rs.length, rs[0]!.length, rs[0]!.startsWith(`tags: ${long[0]}`)]).toEqual([8, 200, true]);
    } finally { vi.resetModules(); }
  });
});
