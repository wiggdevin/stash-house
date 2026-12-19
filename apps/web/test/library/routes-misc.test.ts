// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ApiErrorSchema, BATCH_SAVES_MAX, BatchSavesResponseSchema, CreateItemInputSchema, DeletePreviewResponseSchema, DeleteSavedItemsResponseSchema, MADE_BOARD_ID, SAVED_ITEMS_MAX, SavedItemsResponseSchema } from "@stash/schema";
import { CREATE_INPUTS, FIXTURES } from "@stash/schema/fixtures";
import { BASE, post, tempStore } from "../agent/server/helpers";
import { fixtureScope } from "../fixture-store";
import { PNG_1X1 } from "./_helpers";

const dir = tempStore("routes-misc");
process.env.STASH_CANVAS_DB = join(dir, "canvas.db");
const { buildUserItem, ensurePersonalOwner, getIdentityStore, getStore, saveUpload, uploadExists } = await import("@stash/data");
const [batch, saves, canvases, items, telemetry, makes, remote, sweep] = await Promise.all([
  import("@/app/api/saves/batch/route"), import("@/app/api/saves/route"), import("@/app/api/canvases/route"),
  import("@/app/api/items/route"), import("@/app/api/agent/telemetry/route"), import("@/app/api/makes/route"),
  import("@/lib/auth/remote-routes"), import("@/library/server/upload-sweep"),
]);
afterAll(() => { getStore(fixtureScope()).close(); rmSync(dir, { recursive: true, force: true }); });

const store = () => getStore(fixtureScope());
const ids = (p: string, n: number) => Array.from({ length: n }, (_, i) => `${p}_${String(i).padStart(2, "0")}`);
const snapshot = () => store().listBoards().map((b) => [b.id, store().listSaves(b.id)]);

describe("POST /api/saves/batch & GET /api/saves?itemIds=", () => {
  const send = (body: unknown, headers: Record<string, string> = {}) => batch.POST(post("/api/saves/batch", body, headers));
  const ok = async <T,>(r: Response, s: { parse(v: unknown): T }) => { expect(r.status).toBe(200); return s.parse(await r.json()); };
  const refused = async (r: Response, status: number) => { expect(r.status).toBe(status); ApiErrorSchema.parse(await r.json()); };

  it("copies, moves up to 500 saves, removes, previews/deletes user items with upload GC, and rejects bad inputs", async () => {
    const s = store(), src = s.createBoard({ title: "Source" }), dest = s.createBoard({ title: "Destination" }), third = s.createBoard({ title: "Third" });
    const saveIds = s.addSaves(src.id, ids("ref", 32)).map((x) => x.id);
    s.addSaves(dest.id, ids("ref", 31)); s.addSaves(third.id, ids("ref", 31));
    expect(await ok(await send({ action: "copy", boardId: src.id, saveIds, destinationId: dest.id }), BatchSavesResponseSchema)).toEqual({ changed: 1, existing: 31 });
    expect(await ok(await send({ action: "copy", boardId: src.id, saveIds, destinationId: dest.id }), BatchSavesResponseSchema)).toEqual({ changed: 0, existing: 32 });
    expect(await ok(await send({ action: "move", boardId: src.id, saveIds, destinationId: third.id }), BatchSavesResponseSchema)).toEqual({ changed: 32, existing: 31 });
    expect([s.listSaves(src.id).length, s.listSaves(third.id).length]).toEqual([0, 32]);

    const bigA = s.createBoard({ title: "Big" }), bigB = s.createBoard({ title: "Bigger" });
    const bigIds = s.addSaves(bigA.id, ids("big", BATCH_SAVES_MAX)).map((x) => x.id);
    expect(await ok(await send({ action: "move", boardId: bigA.id, saveIds: bigIds, destinationId: bigB.id }), BatchSavesResponseSchema)).toEqual({ changed: BATCH_SAVES_MAX, existing: 0 });
    expect([s.listSaves(bigA.id).length, s.listSaves(bigB.id).length]).toEqual([0, BATCH_SAVES_MAX]);

    const a = s.createBoard({ title: "A" }), b = s.createBoard({ title: "B" });
    const aIds = s.addSaves(a.id, ids("x", 3)).map((x) => x.id), [other] = s.addSaves(b.id, ["y"]), before = snapshot();
    const mv = { action: "move", boardId: a.id, saveIds: aIds, destinationId: b.id };
    for (const body of [{}, { ...mv, action: "rename" }, { ...mv, saveIds: [] }, { ...mv, saveIds: [""] }, { ...mv, saveIds: [aIds[0], aIds[0]] }, { ...mv, saveIds: ids("s", BATCH_SAVES_MAX + 1) }, { ...mv, extra: 1 }, { action: "remove", boardId: a.id, saveIds: aIds, destinationId: b.id }, { action: "delete", boardId: a.id, saveIds: aIds }, { action: "delete", boardId: a.id, saveIds: aIds, confirmation: "" }, { ...mv, destinationId: a.id }]) await refused(await send(body), 400);
    for (const [body, status] of [[{ ...mv, destinationId: MADE_BOARD_ID }, 409], [{ ...mv, destinationId: "library-board" }, 404], [{ ...mv, boardId: "nope" }, 404], [{ ...mv, saveIds: [...aIds, other!.id] }, 409], [{ ...mv, saveIds: [...aIds, "s_gone"] }, 409], [{ action: "remove", boardId: MADE_BOARD_ID, saveIds: aIds }, 409], [{ ...mv, saveIds: ids("s", BATCH_SAVES_MAX) }, 409]] as const) await refused(await send(body), status);
    await refused(await send(mv, { "sec-fetch-site": "cross-site" }), 403);
    expect(snapshot()).toEqual(before);

    const rA = s.createBoard({ title: "RA" }), rB = s.createBoard({ title: "RB" });
    const link = s.putItem(buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.link))).id;
    const remIds = s.addSaves(rA.id, [link, "lib_1"]).map((x) => x.id);
    s.addSaves(rB.id, [link, "lib_1"]);
    expect(await ok(await send({ action: "remove", boardId: rA.id, saveIds: remIds }), BatchSavesResponseSchema)).toEqual({ changed: 2, existing: 0 });
    expect([s.listSaves(rA.id).length, s.listSaves(rB.id).map((x) => x.itemId), !!s.getItem(link)]).toEqual([0, [link, "lib_1"], true]);

    const dA = s.createBoard({ title: "DA" }), dB = s.createBoard({ title: "DB" }), up = saveUpload(PNG_1X1, s).path;
    const img = s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.image, payload: { media: { root: "store", path: up }, width: 1, height: 1 } }))).id;
    const partOnly = s.putItem(buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.link))).id;
    const delIds = [...s.addSaves(dA.id, [img, "lib_original"]), ...s.addSaves(dA.id, [partOnly], "palette")].map((x) => x.id);
    s.addSaves(dB.id, [img, "lib_original"]); s.addSaves(dB.id, [img], "assets[0]");
    const prev = await ok(await send({ action: "previewDelete", boardId: dA.id, saveIds: delIds }), DeletePreviewResponseSchema);
    expect(prev).toMatchObject({ eligible: 1, skipped: 2, boards: [{ id: dA.id, title: "DA", count: 1 }, { id: dB.id, title: "DB", count: 2 }] });
    await refused(await send({ action: "delete", boardId: dA.id, saveIds: delIds, confirmation: "stale" }), 409);
    expect(await ok(await send({ action: "delete", boardId: dA.id, saveIds: delIds, confirmation: prev.confirmation }), DeleteSavedItemsResponseSchema)).toEqual({ deleted: 1, removedSaves: 3 });
    expect([s.getItem(img), uploadExists(up, s), !!s.getItem(partOnly)]).toEqual([null, false, true]);
    await refused(await send({ action: "delete", boardId: dA.id, saveIds: delIds, confirmation: prev.confirmation }), 409);
    expect((await batch.OPTIONS(new Request(`${BASE}/api/saves/batch`, { method: "OPTIONS" }))).headers.get("allow")).toBe("OPTIONS, POST");
  });

  it("answers saved boards per itemId, skipping part saves, and enforces caps/caller checks", async () => {
    const s = store(), moods = s.createBoard({ title: "Moods" }), type = s.createBoard({ title: "Type" });
    s.addSaves(moods.id, ["i1", "i,2"]); s.addSaves(type.id, ["i1"]); s.addSaves(type.id, ["i3"], "cover");
    const ask = (list: string[], headers: Record<string, string> = {}) => saves.GET(new Request(`${BASE}/api/saves?${list.map((id) => `itemIds=${encodeURIComponent(id)}`).join("&")}`, { headers }));
    expect(SavedItemsResponseSchema.parse(await (await ask(["i1", "i,2", "i3", "i4"])).json()).saved).toEqual([{ itemId: "i,2", boardIds: [moods.id] }, { itemId: "i1", boardIds: [moods.id, type.id].sort() }]);
    expect((await ask([""])).status).toBe(400);
    expect((await ask(Array.from({ length: SAVED_ITEMS_MAX + 1 }, (_, i) => `i${i}`))).status).toBe(400);
    expect((await ask(["i1"], { "sec-fetch-site": "cross-site" })).status).toBe(403);
  });
});

describe("caller checks, query rules, remote routes & upload sweep", () => {
  it("guards /api/canvases, rejects empty key beside similarTo, uses first telemetry format, 404s unknown canvas make, and blocks sheet routes remotely", async () => {
    const host = "127.0.0.1:5351", json = { "content-type": "application/json" };
    for (const h of [{ origin: "http://127.0.0.1:3000" }, { "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
      expect((await canvases.GET(new Request(BASE + "/api/canvases", { headers: { host, ...h } }))).status).toBe(403);
      expect((await canvases.POST(new Request(BASE + "/api/canvases", { method: "POST", headers: { host, ...json, ...h }, body: JSON.stringify({ title: "x" }) }))).status).toBe(403);
    }
    expect((await canvases.POST(new Request(BASE + "/api/canvases", { method: "POST", headers: { host, ...json, origin: BASE }, body: JSON.stringify({ title: "Mine" }) }))).status).toBe(201);
    const badSim = await items.GET(new Request(BASE + "/api/items?similarTo=x&=extra", { headers: { host } }));
    expect(badSim.status).toBe(400);
    expect(JSON.stringify(await badSim.json())).toContain("(empty key)");
    const tel = await telemetry.GET(new Request(BASE + "/api/agent/telemetry?format=json&format=jsonl", { headers: { host } }));
    expect([tel.status, tel.headers.get("content-type")?.includes("application/json")]).toEqual([200, true]);
    expect((await makes.POST(new Request(BASE + "/api/makes", { method: "POST", headers: { host, ...json }, body: JSON.stringify({ canvasId: "nocanvas", frameId: "f1", makeType: "ad", title: "x" }) }))).status).toBe(404);
    expect([remote.remoteRouteAllowed("/export/storyboard/c1/m1", "GET"), remote.remoteRouteAllowed("/export/app-flow/c1/m1", "GET")]).toEqual([false, false]);
  });

  it("keeps aged uploads referenced by any workspace and removes orphans", () => {
    const root = resolve(process.cwd(), "../../.tmp/data-slice2");
    mkdirSync(root, { recursive: true });
    const sDir = mkdtempSync(join(root, "upload-sweep-"));
    vi.stubEnv("STASH_DB", join(sDir, "stash.db")); vi.stubEnv("STASH_CANVAS_DB", join(sDir, "canvas.db")); vi.stubEnv("STASH_STORE_MEDIA", join(sDir, "store"));
    const identity = getIdentityStore(), a = ensurePersonalOwner(identity);
    identity.db.prepare("INSERT INTO workspaces VALUES ('other','Other',0)").run();
    identity.db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other',?,'owner',0,0)").run(a.userId);
    const b = { workspaceId: "other", userId: a.userId }, paths = [a, b, a].map((sc) => join(sDir, "store", "workspaces", sc.workspaceId, "uploads"));
    paths.forEach((p) => mkdirSync(p, { recursive: true }));
    const names = ["a", "b", "c"].map((c) => `u_${c.repeat(32)}.png`), old = new Date(Date.now() - 48 * 3600_000), key = Symbol.for("stash.uploads.lastSweep");
    delete (globalThis as Record<symbol, unknown>)[key];
    try {
      names.forEach((n, i) => { const p = join(paths[i]!, n); writeFileSync(p, "synthetic upload"); utimesSync(p, old, old); identity.db.prepare("INSERT INTO uploads VALUES (?,?,?,?,?,?,?,?)").run(i === 1 ? b.workspaceId : a.workspaceId, n, "uploads/" + n, a.userId, "image", 16, old.toISOString(), "ready"); });
      [a, b].forEach((sc, i) => { const media = { root: "store" as const, path: `uploads/${names[i]!}` }; getStore(sc).putItem({ ...FIXTURES.image, id: `u_${String(i + 1).repeat(32)}`, cover: { media, width: 1, height: 1 }, payload: { media, width: 1, height: 1 } } as never); });
      sweep.sweepUploadsSometimes(a);
      expect(names.map((n, i) => existsSync(join(paths[i]!, n)))).toEqual([true, true, false]);
    } finally { delete (globalThis as Record<symbol, unknown>)[key]; getStore(a).close(); vi.unstubAllEnvs(); rmSync(sDir, { recursive: true, force: true }); }
  });
});
