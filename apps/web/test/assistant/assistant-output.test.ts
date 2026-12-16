// @vitest-environment node
/**
 * Spec 3A1 (D8): what the assistant routes give back from the real library. No MediaRef, no /media/ URL, no file
 * path, poster or remote; only the allowlisted fields. Needs the data home (tools/ci/needs-library-web.txt).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ITEM_KINDS } from "@stash/schema";
import { fixtureScope } from "../fixture-store";

const { getStore, createCredential, dataHome, getLibrary } = await import("@stash/data");
const guard = await import("@/assistant-server/guard");
const search = await import("@/app/api/assistant/search/route");
const items = await import("@/app/api/assistant/items/[id]/route");
const boards = await import("@/app/api/assistant/boards/route");
const saves = await import("@/app/api/assistant/saves/route");

const base = "http://127.0.0.1:5590";
const LIST_KEYS = ["id", "title", "kind", "source", "sourceUrl", "tags", "boards", "colors", "typefaces", "width", "height", "rightsBasis", "href"].sort();
const DETAIL_EXTRA = ["summary", "note", "prompt", "palette"];

const get = (path: string, token: string) => new Request(base + path, { headers: { authorization: `Bearer ${token}` } });
let token = "";
beforeEach(() => {
  vi.stubEnv("STASH_AUTH_MODE", "open");
  guard.resetAssistantRateForTests();
  token = createCredential(getStore(fixtureScope()), { kind: "assistant", name: "Test client", scopes: ["library:read", "boards:read", "saves:create"] }).token;
});
afterEach(() => vi.unstubAllEnvs());

/** Every string anywhere in a JSON value, with its key. */
function strings(v: unknown, key = ""): Array<[string, string]> {
  if (typeof v === "string") return [[key, v]];
  if (Array.isArray(v)) return v.flatMap((x) => strings(x, key));
  if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => strings(x, k));
  return [];
}
function keys(v: unknown): string[] {
  if (Array.isArray(v)) return v.flatMap(keys);
  if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => [k, ...keys(x)]);
  return [];
}
const FORBIDDEN_KEYS = ["media", "poster", "remote", "file", "path", "packetPath", "assets", "cover", "url"];
function clean(body: unknown, where: string) {
  const store = process.env.STASH_STORE_MEDIA!;
  const home = dataHome();
  for (const [k, s] of strings(body)) {
    expect(s, `${where} ${k}`).not.toContain("/media/");
    expect(s.toLowerCase(), `${where} ${k}`).not.toContain("file:");
    expect(s, `${where} ${k}`).not.toContain(store);
    expect(s, `${where} ${k}`).not.toContain(home);
    expect(s, `${where} ${k}`).not.toMatch(/^\/(Users|home|private|var|tmp|etc|Volumes)\//);
    if (s.startsWith("/")) expect(k, `${where}: a rooted string outside href`).toBe("href");
  }
  for (const k of keys(body)) expect(FORBIDDEN_KEYS, `${where} key ${k}`).not.toContain(k);
}

describe("output allowlist over the library", () => {
  it("search rows of every kind, and the detail of up to 5 per kind, carry only allowlisted fields and no media", async () => {
    let details = 0;
    for (const kind of ITEM_KINDS) {
      const res = await search.GET(get(`/api/assistant/search?kind=${kind}&limit=50`, token));
      expect(res.status, kind).toBe(200);
      const body = await res.json();
      clean(body, `search ${kind}`);
      for (const row of body.items) expect(Object.keys(row).sort(), kind).toEqual(LIST_KEYS);
      for (const row of body.items.slice(0, 5)) {
        guard.resetAssistantRateForTests();
        const d = await items.GET(get(`/api/assistant/items/${encodeURIComponent(row.id)}`, token), { params: Promise.resolve({ id: row.id }) });
        expect(d.status, row.id).toBe(200);
        const detail = await d.json();
        clean(detail, `item ${row.id}`);
        expect(Object.keys(detail).sort(), row.id).toEqual([...LIST_KEYS, ...DETAIL_EXTRA].sort());
        expect(detail.href).toBe(`/i/${encodeURIComponent(row.id)}`);
        details++;
      }
      guard.resetAssistantRateForTests();
    }
    expect(details).toBeGreaterThan(20);
  });
  it("a library row lists the typefaces its library summary has", async () => {
    const seed = getLibrary().summaries().find((x) => x.typefaces.length > 0);
    expect(seed, "the library has a row with typefaces").toBeDefined();
    const d = await items.GET(get(`/api/assistant/items/${encodeURIComponent(seed!.id)}`, token), { params: Promise.resolve({ id: seed!.id }) });
    expect(d.status).toBe(200);
    expect((await d.json()).typefaces).toEqual(seed!.typefaces.slice(0, 8).map((t) => t.slice(0, 80)));
  });
  it("a text search, paging and caps: limit ≤ 50, titles ≤ 200, at most 12 tags and boards", async () => {
    const res = await search.GET(get("/api/assistant/search?q=motion&limit=50", token));
    const body = await res.json();
    expect(body.total).toBeGreaterThan(0);
    expect(body.items.length).toBeLessThanOrEqual(50);
    for (const r of body.items) {
      expect(r.title.length).toBeLessThanOrEqual(200);
      expect(r.tags.length).toBeLessThanOrEqual(12);
      expect(r.boards.length).toBeLessThanOrEqual(12);
    }
    expect((await search.GET(get("/api/assistant/search?q=motion&limit=51", token))).status).toBe(400);
    expect((await search.GET(get("/api/assistant/search?q=motion&page=2", token))).status).toBe(400);
    if (body.nextCursor) {
      const next = await (await search.GET(get(`/api/assistant/search?q=motion&limit=50&cursor=${body.nextCursor}`, token))).json();
      expect(next.items[0]?.id).not.toBe(body.items[0].id);
    }
  });
  it("boards: id, title, kind and count only, at most 500", async () => {
    getStore(fixtureScope()).createBoard({ title: "Mine" });
    const body = await (await boards.GET(get("/api/assistant/boards", token))).json();
    clean(body, "boards");
    expect(body.boards.length).toBeGreaterThan(1);
    expect(body.boards.length).toBeLessThanOrEqual(500);
    expect(body.boards[0]).toMatchObject({ title: "Mine", kind: "user", count: 0 });
    for (const b of body.boards) expect(Object.keys(b).sort()).toEqual(["count", "id", "kind", "title"]);
    expect(body.boards.some((b: { kind: string }) => b.kind === "library")).toBe(true);
  });
  it("a save to a library board id → 404 (saves go only to user boards)", async () => {
    vi.stubEnv("STASH_ASSISTANT_SAVE_URL", "1");
    const body = await (await boards.GET(get("/api/assistant/boards", token))).json();
    const lib = body.boards.find((b: { kind: string }) => b.kind === "library");
    const res = await saves.POST(new Request(base + "/api/assistant/saves", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ url: "http://img.test/a.png", boardId: lib.id }) }));
    expect(res.status).toBe(404);
    expect((await res.json()).error).toContain("unknown user board");
  });
  it("no route output contains the token", async () => {
    const outs = [
      await (await search.GET(get("/api/assistant/search?q=a", token))).text(),
      await (await boards.GET(get("/api/assistant/boards", token))).text(),
    ];
    for (const o of outs) expect(o).not.toContain(token);
  });
});
