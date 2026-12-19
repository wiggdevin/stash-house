import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CREATABLE_KINDS, CreateItemInputSchema, StashItemSchema, type CreateItemInput } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { MP4, PNG, fixtureStore } from "./fixture-store";

const dir = mkdtempSync(join(tmpdir(), "stash-useritems-"));
process.env.STASH_STORE_MEDIA = join(dir, "store");
const { AgentStore, applyItemPatch, buildUserItem, PatchError, deleteUploads, saveUpload, sniffUpload, sweepWorkspaceUploads, uploadExists, uploadPathsOf, UploadError } = await import("../src/index");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const input = (kind: (typeof CREATABLE_KINDS)[number]): CreateItemInput => CreateItemInputSchema.parse(CREATE_INPUTS[kind]);

describe("user items, uploads & future tool event references", () => {
  it("builds valid items for every creatable kind, derives server fields, and patches with guards", () => {
    for (const kind of CREATABLE_KINDS) {
      const item = buildUserItem(input(kind), { now: "2026-12-07T10:00:00.000Z" });
      expect([StashItemSchema.safeParse(item).success, item.kind, item.provenance.origin, item.provenance.source, item.createdAt, /^u_[0-9a-f]{32}$/.test(item.id)], kind)
        .toEqual([true, kind, "user", "stash-studio", "2026-12-07T10:00:00.000Z", true]);
    }
    const site = buildUserItem(input("site-template"));
    if (site.kind !== "site-template") throw new Error("kind");
    expect([site.payload.variant, site.cover?.media, site.colors, site.links, site.provenance.sourceUrl, site.rights.basis])
      .toEqual(["user", { root: "store", path: "uploads/u_00000000000000000000000000000001.png" }, ["#0E0E0E"], [{ label: "example.com", url: "https://example.com/" }], "https://example.com/", "unreviewed"]);
    const rights = { ...site.rights, basis: "web reference", note: "Reference only." };
    const saved = buildUserItem(input("site-template"), { origin: { source: "awwwards", sourceUrl: "https://www.awwwards.com/sites/x", sourceMeta: { slug: "x" }, rights } });
    expect(saved.provenance).toMatchObject({ source: "awwwards", sourceUrl: "https://www.awwwards.com/sites/x", sourceMeta: { slug: "x" } });
    expect(saved.rights).toEqual(rights);

    const given = buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.image, sourceUrl: "https://example.com/a.png" }));
    expect([given.provenance.sourceUrl, given.provenance.source, buildUserItem(input("image")).provenance.sourceUrl, buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.image, sourceUrl: "https://example.com/a.png" }), { origin: { source: "assistant", sourceUrl: "https://example.org/b.png", sourceMeta: {}, rights: given.rights } }).provenance.sourceUrl])
      .toEqual(["https://example.com/a.png", "stash-studio", null, "https://example.org/b.png"]);
    const link = buildUserItem(input("link")), recipe = buildUserItem(input("recipe")), palette = buildUserItem(input("palette")), video = buildUserItem(input("video"));
    if (recipe.kind !== "recipe" || palette.kind !== "palette") throw new Error("kind");
    expect([link.kind === "link" && link.payload.domain, recipe.payload.steps.map((s) => s.n), recipe.payload.steps[1]!.atS, recipe.payload.steps[1]!.body, recipe.rights.use, recipe.cover, recipe.payload.ingredients, palette.payload.swatches.map((s) => s.name), palette.colors, buildUserItem(input("image")).cover?.width, video.cover?.media, uploadPathsOf(video).sort()])
      .toEqual(["example.com", [1, 2], 12.5, "", "owned", null, [{ name: "Raw take", amount: "1", ref: null }], ["Ink", "Colour 2"], ["#0E0E0E", "#3E46FF"], 4, { root: "store", path: "uploads/u_00000000000000000000000000000001.png" }, ["uploads/u_00000000000000000000000000000001.png", "uploads/u_00000000000000000000000000000002.mp4"]]);

    const item = buildUserItem(input("recipe"), { now: "2026-12-07T10:00:00.000Z" });
    const next = applyItemPatch(item, { title: "Renamed", payload: { domain: "design", goal: "g", steps: [{ title: "Only" }] } }, "2026-12-07T11:00:00.000Z");
    expect([next.id, next.kind, next.createdAt, next.updatedAt, next.title, next.kind === "recipe" && next.payload.steps.length]).toEqual([item.id, "recipe", item.createdAt, "2026-12-07T11:00:00.000Z", "Renamed", 1]);
    expect(() => applyItemPatch(item, { payload: { swatches: [{ hex: "#000000" }] } })).toThrow(PatchError);
    expect(() => applyItemPatch({ ...item, provenance: { ...item.provenance, origin: "library" } }, { title: "x" })).toThrow(/only user items/);
    const made = { ...item, provenance: { ...item.provenance, madeFrom: [{ itemId: "i1", part: null, role: "media" as const }] } };
    expect(() => applyItemPatch(made, { owned: true })).toThrow(/rights follow its sources/);
    expect([applyItemPatch(made, { owned: false }).rights.use !== "owned", applyItemPatch(item, { owned: true }).rights.use]).toEqual([true, "owned"]);

    const siteInput = (demoUrl: string, hex: string) => CreateItemInputSchema.parse({ ...CREATE_INPUTS["site-template"], payload: { ...(CREATE_INPUTS["site-template"] as { payload: object }).payload, demoUrl, palette: [{ hex }] } });
    const nextPayload = (demoUrl: string, hex: string) => (siteInput(demoUrl, hex) as { payload: unknown }).payload as never;
    const s1 = buildUserItem(siteInput("https://old.example/", "#112233")), p1 = applyItemPatch(s1, { payload: nextPayload("https://new.example/", "#AABBCC") });
    const s2 = buildUserItem(CreateItemInputSchema.parse({ ...siteInput("https://old.example/", "#112233"), colors: ["#445566"] }), { origin: { source: "awwwards", sourceUrl: "https://www.awwwards.com/sites/x", sourceMeta: {}, rights: s1.rights } });
    const p2 = applyItemPatch(s2, { payload: nextPayload("https://new.example/", "#AABBCC") });
    const madeSite = { ...s1, payload: { ...s1.payload, demoUrl: null }, links: [{ label: "Preview", url: "/makes/site/m_x/1/index.html" }], provenance: { ...s1.provenance, sourceUrl: null } } as typeof s1;
    const p3 = applyItemPatch(madeSite, { payload: nextPayload("https://new.example/", "#AABBCC") });
    expect([p1.links[0], p1.provenance.sourceUrl, p1.colors, p2.provenance.sourceUrl, p2.colors, p2.links[0]!.url, p3.links, p3.provenance.sourceUrl])
      .toEqual([{ label: "new.example", url: "https://new.example/" }, "https://new.example/", ["#AABBCC"], "https://www.awwwards.com/sites/x", ["#445566"], "https://new.example/", madeSite.links, null]);
  });

  it("sniffs bytes, rejects bad/truncated files, saves/deletes/sweeps uploads, and cascades deleteItem", () => {
    const withBrand = (brand: string) => { const b = MP4.slice(); b.set(new TextEncoder().encode(brand), 8); return b; };
    const ebml = (docType: string) => new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x80 | docType.length, ...new TextEncoder().encode(docType), 0, 0]);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
    expect([sniffUpload(PNG)?.ext, sniffUpload(MP4)?.kind, sniffUpload(withBrand("qt  "))?.ext, sniffUpload(ebml("webm"))?.ext, sniffUpload(jpeg)?.ext]).toEqual(["png", "video", "mov", "webm", "jpg"]);
    for (const bad of [new TextEncoder().encode("<svg></svg>"), new TextEncoder().encode("<html></html>"), withBrand("heic"), withBrand("M4A "), MP4.subarray(0, 30), MP4.subarray(0, 24), PNG.subarray(0, 33), ebml("matroska"), jpeg.subarray(0, 20)])
      expect(sniffUpload(bad)).toBeNull();

    const s = fixtureStore(join(dir, "a.db")), item = s.putItem(buildUserItem(input("prompt")));
    const b1 = s.createBoard({ title: "One" }), b2 = s.createBoard({ title: "Two" }), [save] = s.addSaves(b1.id, [item.id, "other"]);
    s.addSaves(b2.id, [item.id]); s.addMembership({ kitId: "kit", itemId: item.id, part: null, role: "prompt" });
    expect([s.getSave(save!.id), s.getSave("nope"), s.deleteItem(item.id), s.getItem(item.id), s.listSaves(b1.id).map((x) => x.itemId), s.getBoard(b2.id)!.itemCount, s.listMemberships("kit"), s.deleteItem(item.id)])
      .toEqual([save, null, { removedSaves: 2 }, null, ["other"], 0, [], null]);

    const up = saveUpload(PNG, s);
    expect([/^uploads\/u_[0-9a-f]{32}\.png$/.test(up.path), existsSync(join(dir, "store", "workspaces", "personal", up.path)), deleteUploads(["../a.db", up.path], s), uploadExists(up.path, s), existsSync(join(dir, "a.db"))])
      .toEqual([true, true, 1, false, true]);
    expect(() => saveUpload(new Uint8Array(), s)).toThrow(UploadError);

    const used = saveUpload(PNG, s).path, orphan = saveUpload(PNG, s).path;
    s.putItem(buildUserItem({ kind: "image", title: "Ref", payload: { media: { root: "store", path: used }, width: null, height: null } }));
    expect([sweepWorkspaceUploads({ db: s.db }), sweepWorkspaceUploads({ db: s.db }, Date.now() + 24 * 60 * 60 * 1000 + 1000), uploadExists(used, s), uploadExists(orphan, s)])
      .toEqual([[], ["personal/" + orphan], true, false]);
    s.close();
  });

  const FORMS: Record<string, (p: string) => unknown> = {
    nested: (p) => ({ type: "tool_call", callId: "t", name: "future_tool", input: { deep: [{ refs: [{ root: "store", path: p }] }] } }),
    barePath: (p) => ({ type: "tool_call", callId: "t", name: "future_tool", input: { media: [p] } }),
    embedded: (p) => ({ type: "tool_result", callId: "t", name: "future_tool", ok: true, summary: "done", error: null, items: [{ description: `Use /media/store/${p} in the figure` }] }),
    embeddedBare: (p) => ({ type: "tool_call", callId: "t", name: "future_tool", input: { files: [`Use ${p} in the figure`] } }),
    query: (p) => ({ type: "tool_result", callId: "t", name: "future_tool", ok: true, summary: "done", error: null, items: [{ src: `/w/personal/media/store/${p}?v=1` }] }),
    fileId: (p) => ({ type: "tool_call", callId: "t", name: "future_tool", input: { assetId: p.split("/")[1]!.split(".")[0] } }),
    mapKey: (p) => ({ type: "tool_result", callId: "t", name: "future_tool", ok: true, summary: "done", error: null, items: { [p]: { width: 100 } } }),
    ordinaryRoot: (p) => ({ type: "tool_call", callId: "t", name: "future_tool", input: { root: "store", data: [1, 2], also: p } }),
    malformedFuture: (p) => ({ type: "tool_result", callId: "k1", name: "check_site_future", ok: "yes", summary: 7, error: { see: p } }),
  };

  it.each([false, true])("retains every reference form in unknown tool events (%s sweep) and keeps known events strict", (sweep) => {
    const sub = join(dir, sweep ? "f-sweep" : "f-del"); mkdirSync(sub, { recursive: true });
    const store = fixtureStore(join(sub, "stash.db")), agent = new AgentStore(store);
    const m = agent.appendMessage({ conversationId: agent.createConversation("canvas:p1", "t").id, role: "assistant", text: "done" });
    const paths = Object.fromEntries(Object.keys(FORMS).map((k) => [k, saveUpload(PNG, store).path])), orphan = saveUpload(PNG, store).path;
    const setEvents = (ev: unknown[]) => store.db.prepare("UPDATE agent_messages SET events=? WHERE id=?").run(JSON.stringify(ev), m.id);
    setEvents(Object.entries(FORMS).map(([k, f]) => f(paths[k]!)));
    if (sweep) expect(sweepWorkspaceUploads({ db: store.db }, Date.now() + 24 * 60 * 60 * 1000 + 1000)).toEqual(["personal/" + orphan]);
    else expect(deleteUploads([...Object.values(paths), orphan], store)).toBe(1);
    expect([Object.values(paths).every((p) => uploadExists(p, store)), uploadExists(orphan, store)]).toEqual([true, false]);

    const o2 = saveUpload(PNG, store).path;
    setEvents([{ type: "tool_result", callId: "t", name: "build_site", ok: true, summary: "done", error: null, extra: { root: "store", data: [1, 2] } }]);
    expect(deleteUploads([o2], store)).toBe(1);
    const o3 = saveUpload(PNG, store).path;
    setEvents([{ type: "tool_result", callId: "t", name: "build_site", ok: "yes", summary: "done", error: null }]);
    expect(() => deleteUploads([o3], store)).toThrow();
    expect(uploadExists(o3, store)).toBe(true);
    store.close();
  });
});
