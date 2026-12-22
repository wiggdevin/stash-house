// @vitest-environment node
/**
 * R9: the separately approved previews and board grants for outside assistants. Connections approved before these grants
 * existed keep exactly their rights; the new abilities need their own boxes ticked at pairing. Synthetic images only.
 */
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ListItemsQuerySchema } from "@stash/schema";
import { fixtureScope } from "../fixture-store";
import { solidPng } from "../ephemeral/images";
import { tempStore } from "../agent/server/helpers";

// Lets a test move the clock while a previews call is in flight (finding 9: a refund across UTC midnight).
const during = vi.hoisted(() => ({ previews: null as null | (() => void) }));
vi.mock("@/assistant-server/previews", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/assistant-server/previews")>();
  return { ...real, buildPreviews: async (...args: Parameters<typeof real.buildPreviews>) => {
    const move = during.previews;
    if (!move) return real.buildPreviews(...args);
    move(); // the clock passes midnight while the call works; nothing could be served
    return { images: [], skipped: args[1].map((id) => ({ id, reason: "unknown item" })) };
  } };
});

tempStore("assistant-grants");
const { getStore, createCredential, buildUserItem, saveUpload } = await import("@stash/data");
const guard = await import("@/assistant-server/guard");
const ledger = await import("@/assistant-server/ledger");
const media = await import("@/ephemeral/media");
const [aMe, aBoards, aPreviews, aQueries, aSearch, aSaves, aItem, aStart, aPoll, aDecide] = await Promise.all([
  import("@/app/api/assistant/me/route"), import("@/app/api/assistant/boards/route"), import("@/app/api/assistant/previews/route"),
  import("@/app/api/assistant/image-queries/route"), import("@/app/api/assistant/search/route"), import("@/app/api/assistant/saves/route"),
  import("@/app/api/assistant/items/[id]/route"), import("@/app/api/assistant/pair/start/route"), import("@/app/api/assistant/pair/poll/route"),
  import("@/app/api/assistant/pair/decide/route"),
]);

const base = "http://127.0.0.1:5590";
// Reading library rows needs the reference library: those checks run on the Studio, not in public CI.
const LIB = process.env.STASH_CI_NO_LIBRARY !== "1";
/** True once the library search knows the colour and image filters (the integration branch adds them). */
const SEARCH_INTEGRATED = ["nearColor", "imageQueryId"].every((k) => Object.hasOwn((ListItemsQuerySchema as unknown as { shape?: object }).shape ?? {}, k));
const OLD_READ = ["library:read", "boards:read"], OLD_SAVE = [...OLD_READ, "saves:create"];
const store = () => getStore(fixtureScope());
const token = (scopes: string[]) => createCredential(store(), { kind: "assistant", name: "Test client", scopes });
const cli = (path: string, t: string, init: { method?: string; body?: unknown; raw?: Uint8Array; type?: string } = {}) => new Request(base + path, {
  method: init.method ?? (init.body === undefined && !init.raw ? "GET" : "POST"),
  headers: { authorization: `Bearer ${t}`, ...(init.raw ? { "content-type": init.type ?? "image/png" } : init.body === undefined ? {} : { "content-type": "application/json" }) },
  body: init.raw ? (init.raw as Uint8Array<ArrayBuffer>) : init.body === undefined ? undefined : JSON.stringify(init.body),
});
const page = (path: string, body: unknown) => new Request(base + path, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
function imageItem(title: string, w = 900, h = 600) {
  const s = store(), up = saveUpload(solidPng(w, h, [20, 90, 160]), s);
  const item = buildUserItem({ kind: "image", title, owned: true, payload: { media: { root: "store", path: up.path }, width: w, height: h } });
  s.putItem(item);
  return item.id;
}
const mediaCount = () => { try { return readdirSync(process.env.STASH_STORE_MEDIA!, { recursive: true }).length; } catch { return 0; } };

beforeEach(() => { vi.stubEnv("STASH_AUTH_MODE", "open"); guard.resetAssistantRateForTests(); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("old credentials keep exactly today's rights", () => {
  it("a read-only and a read+save connection are refused every new ability, with the way to allow it, and keep their old answers", async () => {
    const id = imageItem("Blue field");
    for (const scopes of [OLD_READ, OLD_SAVE]) {
      const t = token(scopes).token;
      const pv = await aPreviews.POST(cli("/api/assistant/previews", t, { body: { ids: [id] } }));
      expect([pv.status, (await pv.json()).error]).toEqual([403, expect.stringMatching(/^forbidden: this connection lacks previews:read: .*run `stash-library-mcp setup` again and tick "see image previews"/)]);
      const bd = await aBoards.POST(cli("/api/assistant/boards", t, { body: { title: "Nope" } }));
      expect([bd.status, (await bd.json()).error]).toEqual([403, expect.stringContaining('tick "create boards"')]);
      // Unchanged: reads, board list, item detail, and the old saves refusal text.
      if (LIB) {
        expect((await aBoards.GET(cli("/api/assistant/boards", t))).status).toBe(200);
        expect((await aItem.GET(cli(`/api/assistant/items/${id}`, t), { params: Promise.resolve({ id }) })).status).toBe(200);
      }
      const me = await (await aMe.GET(cli("/api/assistant/me", t))).json();
      expect([me.scopes, "previewsLeft" in me, "boardsLeft" in me]).toEqual([scopes, false, false]);
    }
    const ro = token(OLD_READ).token, sv = await aSaves.POST(cli("/api/assistant/saves", ro, { body: { url: "https://img.test/a.png" } }));
    expect([sv.status, (await sv.json()).error]).toEqual([403, "forbidden: this connection lacks saves:create"]);
    expect(store().listBoards().some((b) => b.title === "Nope")).toBe(false);
  });

  it("pairing grants previews and boards only when their own boxes are ticked; today's page payload grants what it did before", async () => {
    const verifier = "v".repeat(20) + crypto.randomUUID(), challenge = createHash("sha256").update(verifier).digest("base64url");
    const pair = async (decision: Record<string, unknown>) => {
      const p = await (await aStart.POST(new Request(base + "/api/assistant/pair/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientName: "Test client", challenge }) }))).json();
      expect((await aDecide.POST(page("/api/assistant/pair/decide", { pairId: p.pairId, approve: true, ...decision }))).status).toBe(200);
      return (await (await aPoll.POST(new Request(base + "/api/assistant/pair/poll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pairId: p.pairId, verifier }) }))).json()).scopes;
    };
    expect(await pair({ allowSaves: false })).toEqual(OLD_READ);
    expect(await pair({ allowSaves: true })).toEqual(OLD_SAVE);
    expect(await pair({ allowSaves: false, allowPreviews: true })).toEqual([...OLD_READ, "previews:read"]);
    expect(await pair({ allowSaves: false, allowBoards: true })).toEqual([...OLD_READ, "boards:create"]);
    expect(await pair({ allowSaves: true, allowPreviews: true, allowBoards: true })).toEqual([...OLD_SAVE, "previews:read", "boards:create"]);
    const p = await (await aStart.POST(new Request(base + "/api/assistant/pair/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientName: "Test client", challenge }) }))).json();
    expect((await aDecide.POST(page("/api/assistant/pair/decide", { pairId: p.pairId, approve: true, allowSaves: false, allowEverything: true }))).status).toBe(400);
  });
});

describe("previews", () => {
  it.skipIf(!LIB)("serves bounded downscaled JPEG previews, skips unknown items, counts only what it served, and writes nothing", async () => {
    const t = token([...OLD_READ, "previews:read"]), a = imageItem("Wide", 1600, 900), b = imageItem("Small", 64, 48), files = mediaCount(), items = store().listItems().length;
    const r = await aPreviews.POST(cli("/api/assistant/previews", t.token, { body: { ids: [a, "nope", b] } }));
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.skipped).toEqual([{ id: "nope", reason: "unknown item" }]);
    expect(body.images.map((x: { id: string }) => x.id)).toEqual([a, b]);
    for (const img of body.images) {
      expect(img.mimeType).toMatch(/^image\/(jpeg|png)$/);
      expect(Math.max(img.width, img.height)).toBeLessThanOrEqual(384);
      expect(Buffer.from(img.data, "base64").length).toBeLessThanOrEqual(120_000);
    }
    expect(JSON.stringify(body)).not.toMatch(/\/Users\/|\/private\/|\/tmp\/|store\//);
    const large = await (await aPreviews.POST(cli("/api/assistant/previews", t.token, { body: { ids: [a], size: "large" } }))).json();
    expect(Math.max(large.images[0].width, large.images[0].height)).toBeLessThanOrEqual(1024);
    const me = await (await aMe.GET(cli("/api/assistant/me", t.token))).json();
    expect(me.previewsLeft).toBe(guard.ASSISTANT_LIMITS.previewsPerDay - 3);
    for (const bad of [{ ids: [] }, { ids: [a, a] }, { ids: [a, b, "c", "d"], size: "large" }, { ids: Array.from({ length: 13 }, (_, i) => `i${i}`) }, { ids: [a], extra: 1 }])
      expect((await aPreviews.POST(cli("/api/assistant/previews", t.token, { body: bad }))).status).toBe(400);
    expect([mediaCount(), store().listItems().length]).toEqual([files, items]);
  });

  it("stops at the daily preview quota with when it resets", async () => {
    const t = token([...OLD_READ, "previews:read"]), a = imageItem("Q");
    expect(ledger.takeQuota(store(), t.credential.id, "previews", guard.ASSISTANT_LIMITS.previewsPerDay, guard.ASSISTANT_LIMITS.previewsPerDay)).toBe(true);
    const r = await aPreviews.POST(cli("/api/assistant/previews", t.token, { body: { ids: [a] } }));
    const body = await r.json();
    expect([r.status, body.error, body.window, Date.parse(body.resetAt) > Date.now()]).toEqual([429, `limit reached: ${guard.ASSISTANT_LIMITS.previewsPerDay} previews a day`, "day", true]);
  });

  it("F8: the one-minute throttle says so (window minute) with its own resetAt, apart from a daily cap", async () => {
    const t = token([...OLD_READ, "previews:read"]);
    let last: Response | null = null;
    for (let i = 0; i <= guard.ASSISTANT_LIMITS.perMinute; i++) last = await aPreviews.POST(cli("/api/assistant/previews", t.token, { body: { ids: ["no-such-item"] } }));
    const body = await last!.json(), wait = Date.parse(body.resetAt) - Date.now();
    expect([last!.status, body.error, body.window]).toEqual([429, `limit reached: ${guard.ASSISTANT_LIMITS.perMinute} calls a minute`, "minute"]);
    expect(wait > 0 && wait <= 60_000).toBe(true);
  });
});

describe("refunds across midnight", () => {
  it("a previews call that ends after midnight UTC gives unused previews back to the day it took them", async () => {
    const t = token([...OLD_READ, "previews:read"]), missing = `u_${"9".repeat(32)}`; // never looked up: the call is stubbed
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-21T23:59:59.500Z"));
      during.previews = () => vi.setSystemTime(new Date("2026-12-22T00:00:00.500Z"));
      const r = await aPreviews.POST(cli("/api/assistant/previews", t.token, { body: { ids: [missing] } }));
      expect(r.status).toBe(200);
      expect([ledger.quotaUsed(store(), t.credential.id, "previews", "2026-12-21"), ledger.quotaUsed(store(), t.credential.id, "previews", "2026-12-22")]).toEqual([0, 0]);
    } finally { during.previews = null; vi.useRealTimers(); }
  });
});

describe("boards", () => {
  it("creates an empty top-level user board, records which connection made it, and stops at the daily quota", async () => {
    const t = token([...OLD_READ, "boards:create"]);
    const r = await aBoards.POST(cli("/api/assistant/boards", t.token, { body: { title: "  Blue   moods ", description: "for the deck" } }));
    expect(r.status).toBe(201);
    const { board, href } = await r.json();
    expect([board.title, board.kind, board.count, href]).toEqual(["Blue moods", "user", 0, `/b/${board.id}`]);
    const saved = store().getBoard(board.id)!;
    expect([saved.parentId ?? null, saved.origin]).toEqual([null, "user"]);
    expect(ledger.assistantBoardCreator(store(), board.id, saved.createdAt!)).toBe(t.credential.id);
    expect(ledger.assistantBoardCreator(store(), board.id, "2000-01-01T00:00:00.000Z")).toBeNull();
    for (const bad of [{}, { title: "" }, { title: "   " }, { title: "x".repeat(201) }, { title: "ok", parentId: "b_x" }])
      expect((await aBoards.POST(cli("/api/assistant/boards", t.token, { body: bad }))).status).toBe(400);
    expect(ledger.takeQuota(store(), t.credential.id, "boards", guard.ASSISTANT_LIMITS.boardsPerDay, guard.ASSISTANT_LIMITS.boardsPerDay - 1)).toBe(true);
    const over = await aBoards.POST(cli("/api/assistant/boards", t.token, { body: { title: "One too many" } }));
    expect([over.status, (await over.json()).error]).toEqual([429, `limit reached: ${guard.ASSISTANT_LIMITS.boardsPerDay} new boards a day`]);
  });
});

describe("search by colour and by image", () => {
  it("holds a query image for a read-only connection without saving it, keeps at most four per connection, and refuses non-images", async () => {
    const t = token(OLD_READ), files = mediaCount(), items = store().listItems().length, handles: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await aQueries.POST(cli("/api/assistant/image-queries", t.token, { raw: solidPng(40 + i, 30) }));
      expect(r.status).toBe(201);
      handles.push((await r.json()).imageQueryId);
    }
    expect(handles.every((h) => /^iq_[0-9a-f]{48}$/.test(h))).toBe(true);
    expect(() => media.ephemeralInfo(store().scope, handles[0], "query")).toThrow(media.EphemeralExpired);
    for (const h of handles.slice(1)) expect(media.ephemeralInfo(store().scope, h, "query").width).toBeGreaterThan(0);
    expect((await aQueries.POST(cli("/api/assistant/image-queries", t.token, { raw: new TextEncoder().encode("hello"), type: "image/png" }))).status).toBe(415);
    expect((await aQueries.POST(cli("/api/assistant/image-queries", t.token, { body: { url: "https://img.test/a.png" } }))).status).toBe(400);
    expect([mediaCount(), store().listItems().length]).toEqual([files, items]);
  });

  it("F13: an undeclared-length image body is refused while it is read once it passes 20 MB; the rest is never pulled", async () => {
    const t = token(OLD_READ), pulled = { chunks: 0, cancelled: false }, chunk = new Uint8Array(256 * 1024);
    const body = new ReadableStream<Uint8Array>({ pull(c) { pulled.chunks++; c.enqueue(chunk); }, cancel() { pulled.cancelled = true; } }, { highWaterMark: 0 });
    const res = await aQueries.POST(new Request(base + "/api/assistant/image-queries", { method: "POST", headers: { authorization: `Bearer ${t.token}`, "content-type": "image/png" }, body, duplex: "half" } as RequestInit));
    expect([res.status, pulled.cancelled]).toEqual([413, true]);
    expect(pulled.chunks).toBeLessThanOrEqual(media.EPHEMERAL_MAX_BYTES / chunk.length + 2);
  });

  it("validates nearColor and imageQueryId, and fails closed while the library search does not know them", async () => {
    const t = token(OLD_READ).token, q = (qs: string) => aSearch.GET(cli(`/api/assistant/search?${qs}`, t));
    for (const qs of ["nearColor=blue", "nearColor=%23abc", "imageQueryId=ia_" + "a".repeat(48), `nearColor=%23aabbcc&imageQueryId=iq_${"a".repeat(48)}`])
      expect((await q(qs)).status, qs).toBe(400);
    // Before integration the filters refuse, exactly; they never answer unfiltered rows. After integration the ranked
    // checks live in "ranked colour and image results" below.
    if (!SEARCH_INTEGRATED) for (const qs of ["nearColor=%233A6EA5", `imageQueryId=iq_${"a".repeat(48)}`]) {
      const r = await q(qs);
      expect([r.status, (await r.json()).error], qs).toEqual([503, expect.stringMatching(/search is not available on this server yet/)]);
    }
    if (LIB) expect((await q("q=poster")).status).toBe(200);
  });

  /**
   * RANKED RESULTS: complete after search integration. Colour and image search arrive with the integration branch;
   * until then the route answers 503 (checked above) and these stay unrun. Once ListItemsQuerySchema knows nearColor and
   * imageQueryId, the two todos below show as open (never a red suite) until the real assertions replace them: closest
   * first, filtered rows only, the caller's workspace only, a foreign or expired imageQueryId answering 410 with the
   * one expired body.
   */
  describe.runIf(SEARCH_INTEGRATED)("ranked colour and image results (complete after search integration)", () => {
    it.todo("search_by_color: the item whose colours are closest to nearColor ranks first; no row without a close colour");
    it.todo("search_by_image: a query image ranks its own near-duplicate first; a foreign or expired imageQueryId gets 410");
  });

  it("refuses a malformed ids lookup before reading anything", async () => {
    const t = token(OLD_READ).token, a = imageItem("First"), q = (qs: string) => aSearch.GET(cli(`/api/assistant/search?${qs}`, t));
    for (const qs of ["ids=", `ids=${a}&q=x`, `ids=${Array.from({ length: 51 }, (_, i) => `x${i}`).join(",")}`, `ids=${"x".repeat(201)}`]) expect((await q(qs)).status, qs.slice(0, 40)).toBe(400);
  });

  it.skipIf(!LIB)("looks up a known set of ids in order for show_gallery, naming the unknown ones, with read access only", async () => {
    const t = token(OLD_READ).token, a = imageItem("First"), b = imageItem("Second"), q = (qs: string) => aSearch.GET(cli(`/api/assistant/search?${qs}`, t));
    const r = await q(`ids=${encodeURIComponent(`${b},missing-one,${a},${b}`)}`);
    const body = await r.json();
    expect([r.status, body.items.map((x: { id: string }) => x.id), body.unknown, body.total]).toEqual([200, [b, a], ["missing-one"], 2]);
    expect(body.items[0]).toMatchObject({ title: "Second", href: `/i/${b}` });
    for (const qs of ["ids=", `ids=${a}&q=x`, `ids=${Array.from({ length: 51 }, (_, i) => `x${i}`).join(",")}`, `ids=${"x".repeat(201)}`]) expect((await q(qs)).status, qs.slice(0, 40)).toBe(400);
  });
});
