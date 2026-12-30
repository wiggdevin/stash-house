// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ITEM_KINDS } from "@stash/schema";
import { fixtureScope } from "../fixture-store";

const { getStore, createCredential, dataHome, getLibrary } = await import("@stash/data");
const guard = await import("@/assistant-server/guard");
const [search, items, boards, saves] = await Promise.all([
  import("@/app/api/assistant/search/route"), import("@/app/api/assistant/items/[id]/route"),
  import("@/app/api/assistant/boards/route"), import("@/app/api/assistant/saves/route"),
]);

const base = "http://127.0.0.1:5590";
const LIST_KEYS = ["id", "title", "kind", "source", "sourceUrl", "tags", "boards", "colors", "typefaces", "width", "height", "rightsBasis", "href"].sort();
const DETAIL_KEYS = [...LIST_KEYS, "summary", "note", "prompt", "palette"].sort();
/** A font with notes also says what it is for. */
const FONT_KEYS = ["avoid", "bestFor", "pairsWith", "roles", "score", "voice"], PAIR_KEYS = ["family", "id", "role"];
const keysFor = (keys: readonly string[], row: { kind: string; font?: { pairsWith: object[] } }) => {
  if (!row.font) return keys;
  expect([row.kind, Object.keys(row.font).sort()]).toEqual(["font-family", FONT_KEYS]);
  for (const p of row.font.pairsWith) expect(Object.keys(p).sort()).toEqual(PAIR_KEYS);
  return [...keys, "font"].sort();
};
const FORBIDDEN_KEYS = ["media", "poster", "remote", "file", "path", "packetPath", "assets", "cover", "url"];
const get = (path: string, token: string) => new Request(base + path, { headers: { authorization: `Bearer ${token}` } });

let token = "";
beforeEach(() => {
  vi.stubEnv("STASH_AUTH_MODE", "open");
  guard.resetAssistantRateForTests();
  token = createCredential(getStore(fixtureScope()), { kind: "assistant", name: "Test client", scopes: ["library:read", "boards:read", "saves:create"] }).token;
});
afterEach(() => vi.unstubAllEnvs());

const strings = (v: unknown, key = ""): [string, string][] =>
  typeof v === "string" ? [[key, v]] : Array.isArray(v) ? v.flatMap((x) => strings(x, key)) : v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => strings(x, k)) : [];
const keys = (v: unknown): string[] =>
  Array.isArray(v) ? v.flatMap(keys) : v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => [k, ...keys(x)]) : [];
function clean(body: unknown, where: string) {
  const storeDir = process.env.STASH_STORE_MEDIA!, home = dataHome();
  for (const [k, s] of strings(body)) {
    expect(s, `${where} ${k}`).not.toContain("/media/");
    expect(s.toLowerCase(), `${where} ${k}`).not.toContain("file:");
    expect(s, `${where} ${k}`).not.toContain(storeDir);
    expect(s, `${where} ${k}`).not.toContain(home);
    expect(s, `${where} ${k}`).not.toMatch(/^\/(Users|home|private|var|tmp|etc|Volumes)\//);
    if (s.startsWith("/")) expect(k, `${where}: rooted string`).toBe("href");
  }
  for (const k of keys(body)) expect(FORBIDDEN_KEYS, `${where} key ${k}`).not.toContain(k);
}

describe("output allowlist over the library", () => {
  it("search & detail across all kinds stay within allowlist and include typefaces, paging, and caps", async () => {
    let details = 0;
    for (const kind of ITEM_KINDS) {
      const body = await (await search.GET(get(`/api/assistant/search?kind=${kind}&limit=50`, token))).json();
      clean(body, `search ${kind}`);
      for (const row of body.items) expect(Object.keys(row).sort(), kind).toEqual(keysFor(LIST_KEYS, row));
      for (const row of body.items.slice(0, 5)) {
        guard.resetAssistantRateForTests();
        const detail = await (await items.GET(get(`/api/assistant/items/${encodeURIComponent(row.id)}`, token), { params: Promise.resolve({ id: row.id }) })).json();
        clean(detail, `item ${row.id}`);
        expect(Object.keys(detail).sort(), row.id).toEqual(keysFor(DETAIL_KEYS, detail));
        expect(detail.href).toBe(`/i/${encodeURIComponent(row.id)}`);
        details++;
      }
      guard.resetAssistantRateForTests();
    }
    expect(details).toBeGreaterThan(20);
    const seed = getLibrary().summaries().find((x) => x.typefaces.length > 0)!;
    expect((await (await items.GET(get(`/api/assistant/items/${encodeURIComponent(seed.id)}`, token), { params: Promise.resolve({ id: seed.id }) })).json()).typefaces).toEqual(seed.typefaces.slice(0, 8).map((t) => t.slice(0, 80)));

    const paged = await (await search.GET(get("/api/assistant/search?q=motion&limit=50", token))).json();
    expect(paged.total).toBeGreaterThan(0);
    expect(paged.items.length).toBeLessThanOrEqual(50);
    for (const r of paged.items) expect(r.title.length <= 200 && r.tags.length <= 12 && r.boards.length <= 12).toBe(true);
    expect([(await search.GET(get("/api/assistant/search?q=motion&limit=51", token))).status, (await search.GET(get("/api/assistant/search?q=motion&page=2", token))).status]).toEqual([400, 400]);
    if (paged.nextCursor) expect((await (await search.GET(get(`/api/assistant/search?q=motion&limit=50&cursor=${paged.nextCursor}`, token))).json()).items[0]?.id).not.toBe(paged.items[0].id);
  });

  it("boards allowlist, library-board save refusal, and token redaction", async () => {
    getStore(fixtureScope()).createBoard({ title: "Mine" });
    const body = await (await boards.GET(get("/api/assistant/boards", token))).json();
    clean(body, "boards");
    expect(body.boards.length).toBeGreaterThan(1);
    expect(body.boards.length).toBeLessThanOrEqual(500);
    expect(body.boards[0]).toMatchObject({ title: "Mine", kind: "user", count: 0 });
    for (const b of body.boards) expect(Object.keys(b).sort()).toEqual(["count", "id", "kind", "title"]);
    const lib = body.boards.find((b: { kind: string }) => b.kind === "library");
    expect(lib).toBeDefined();
    vi.stubEnv("STASH_ASSISTANT_SAVE_URL", "1");
    const saveRes = await saves.POST(new Request(base + "/api/assistant/saves", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ url: "http://img.test/a.png", boardId: lib.id }) }));
    expect([saveRes.status, (await saveRes.json()).error.includes("unknown user board")]).toEqual([404, true]);
    for (const text of [await (await search.GET(get("/api/assistant/search?q=a", token))).text(), await (await boards.GET(get("/api/assistant/boards", token))).text()]) expect(text).not.toContain(token);
  });
});
