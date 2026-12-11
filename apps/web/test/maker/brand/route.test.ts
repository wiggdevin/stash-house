// @vitest-environment node
import { fixtureScope, sharedFixtureStore } from "../../fixture-store";
/** POST /api/makes/[makeId]/brand-kit against the real data home (read-only) and a temp store. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdComposeResponseSchema, BrandKitDeriveResponseSchema, BrandKitWriteResponseSchema, type ItemSummary } from "@stash/schema";

const dir = mkdtempSync(join(tmpdir(), "stash-brand-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { dataHome, getStore, MakeStore } = await import("@stash/data");
const { listItems } = await import("@/library/server/catalog");
const { agentGlobals } = await import("@/agent-server/state");
const route = await import("@/app/api/makes/[makeId]/brand-kit/route");
const specsRoute = await import("@/app/api/makes/ad-specs/route");
const postSpecs = (body: unknown) =>
  specsRoute.POST(new Request("http://stash.test/api/makes/ad-specs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

const post = (makeId: string, body: unknown, headers: Record<string, string> = {}) =>
  route.POST(new Request(`http://stash.test/api/makes/${makeId}/brand-kit`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), {
    params: Promise.resolve({ makeId }),
  });

let makes: InstanceType<typeof MakeStore>;
let kitId: string;
let adId: string;
let palette: ItemSummary;
let logo: ItemSummary;
let image: ItemSummary;
let font: ItemSummary;

beforeAll(() => {
  if (!existsSync(join(dataHome(), "library.json"))) throw new Error(`STASH data home missing at ${dataHome()}`);
  makes = new MakeStore(getStore(fixtureScope("c1")));
  kitId = makes.ensure({ canvasId: "c1", frameId: "f-kit", makeType: "brand-kit", title: "Kit" }).id;
  adId = makes.ensure({ canvasId: "c1", frameId: "f-ad", makeType: "ad", title: "Ad" }).id;
  const all = listItems({ limit: 2000 }, sharedFixtureStore()).items;
  palette = all.find((s) => s.kind === "design-kit" && s.packetType === "brand")!;
  logo = all.find((s) => s.packetType === "logo" && s.cover && s.cover.media.root !== "remote")!;
  image = all.find((s) => s.kind === "image" && s.cover?.media.root === "library" && s.colors.length >= 3)!;
  font = all.find((s) => s.kind === "font-family")!;
  for (const x of [palette, logo, image, font]) expect(x).toBeTruthy();
});
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("brand-kit route", () => {
  it("refuses a foreign host", async () => {
    const res = await route.POST(new Request(`http://evil.example/api/makes/${kitId}/brand-kit`, { method: "POST", headers: { "content-type": "application/json", host: "evil.example" }, body: "{}" }), { params: Promise.resolve({ makeId: kitId }) });
    expect(res.status).toBe(403);
  });
  it("answers 400, 404 and 409 plainly", async () => {
    expect((await post(kitId, { action: "nope" })).status).toBe(400);
    expect((await post("m_" + "0".repeat(32), { action: "derive", name: "X" })).status).toBe(404);
    expect((await post(kitId, { action: "derive", name: "X", sourceItemIds: ["no-such-item"] })).status).toBe(404);
    expect((await post(adId, { action: "derive", name: "X" })).status).toBe(409);
    expect((await post(kitId, { action: "derive", name: "X", fontItemIds: [image.id] })).status).toBe(400);
  });
  it("derives a kit, stores spec and madeFrom, answers a plan", async () => {
    const res = await post(kitId, { action: "derive", name: "Studio", sourceItemIds: [palette.id, logo.id], componentItemIds: [image.id], fontItemIds: [font.id] });
    expect(res.status).toBe(200);
    const body = BrandKitDeriveResponseSchema.parse(await res.json());
    expect(body.spec.typefaces[0]!.fontItemId).toBe(font.id);
    expect(body.spec.assets.find((a) => a.role === "component")?.itemId).toBe(image.id);
    expect(body.madeFrom).toEqual(expect.arrayContaining([{ itemId: image.id, part: null, role: "component" }, { itemId: font.id, part: null, role: "font" }]));
    expect(body.plan.length).toBeGreaterThan(20);
    const stored = makes.get(kitId)!;
    expect(stored.spec).toMatchObject({ name: "Studio" });
    expect(stored.madeFrom.length).toBe(body.madeFrom.length);
  });
  it("writes DESIGN.md and tokens.css, and refuses a stale rev", async () => {
    const make = makes.get(kitId)!;
    const res = await post(kitId, { action: "write", spec: make.spec, expectRev: make.rev });
    expect(res.status).toBe(200);
    const body = BrandKitWriteResponseSchema.parse(await res.json());
    expect(body.outputs.map((o) => o.kind)).toEqual(["design-md", "tokens-css"]);
    const css = readFileSync(join(dir, "store", "workspaces", "personal", "makes", kitId, `rev-${body.rev}`, "tokens.css"), "utf8");
    expect(css).toMatch(/@theme/);
    expect(makes.get(kitId)!.outputs.map((o) => o.kind)).toEqual(["design-md", "tokens-css"]);
    // madeFrom follows the written spec (audit #82): drop the assets and the written kit no longer claims them.
    const trimmed = { ...(make.spec as object), assets: [], sourceItemIds: [] };
    const again = await post(kitId, { action: "write", spec: trimmed, expectRev: makes.get(kitId)!.rev });
    expect(again.status).toBe(200);
    expect((makes.get(kitId)!.spec as { sourceItemIds: string[] }).sourceItemIds).toEqual((make.spec as { sourceItemIds: string[] }).sourceItemIds);
    expect(makes.get(kitId)!.madeFrom.some((m) => m.role === "component" || m.role === "media")).toBe(false);
    expect((await post(kitId, { action: "write", spec: make.spec, expectRev: make.rev })).status).toBe(409);
  });
  it("composes an ad from items and the brand kit", async () => {
    const res = await post(adId, { action: "compose-ad", width: 1080, height: 1350, headline: "New season", cta: "Shop", backgroundItemId: image.id, componentItemIds: [logo.id], brandMakeId: kitId });
    expect(res.status).toBe(200);
    const body = AdComposeResponseSchema.parse(await res.json());
    expect(body.spec.templateId).toBe("overlay");
    expect(body.spec.brandMakeId).toBe(kitId);
    expect(body.madeFrom[0]).toEqual({ itemId: image.id, part: null, role: "background" });
    expect(body.plan.some((n) => n.slot === "ad.headline")).toBe(true);
  });
  it("refuses to apply an ad layout from an older kit revision", async () => {
    const kit = makes.get(kitId)!;
    const before = makes.get(adId);
    const compose = { action: "compose-ad", width: 1080, height: 1350, headline: "New season", brandMakeId: kitId };
    makes.update(kitId, {}, { bumpRev: true });
    const stale = await post(adId, compose, { "if-match": `"${kit.rev}"` });
    expect(stale.status).toBe(409);
    expect(makes.get(adId)).toEqual(before);
    const current = makes.get(kitId)!;
    expect((await post(adId, compose, { "if-match": `"${current.rev}"` })).status).toBe(200);
  });
  it("holds an agent run to its allowed items", async () => {
    const runId = "r_" + "a".repeat(32);
    agentGlobals().runs.set(runId, { runId, sourceItemIds: new Set([image.id]) } as never);
    try {
      const ok = await post(adId, { action: "compose-ad", width: 1080, height: 1080, headline: "Hi", backgroundItemId: image.id }, { "x-stash-agent-run": runId });
      expect(ok.status).toBe(200);
      const no = await post(adId, { action: "compose-ad", width: 1080, height: 1080, headline: "Hi", backgroundItemId: logo.id }, { "x-stash-agent-run": runId });
      expect(no.status).toBe(403);
      // The kit's own font and assets count too (audit 2026-12-09 #51, #152): this run was given only the image.
      const viaKit = await post(adId, { action: "compose-ad", width: 1080, height: 1080, headline: "Hi", brandMakeId: kitId }, { "x-stash-agent-run": runId });
      expect(viaKit.status).toBe(403);
      const gone = await post(adId, { action: "compose-ad", width: 1080, height: 1080, headline: "Hi" }, { "x-stash-agent-run": "r_" + "b".repeat(32) });
      expect(gone.status).toBe(403);
    } finally {
      agentGlobals().runs.delete(runId);
    }
  });
  it("compose-ad with persist false stores nothing; ad-specs stores every planned spec or none (review 2z B3)", async () => {
    const ad2 = makes.ensure({ canvasId: "c1", frameId: "f-ad-2", makeType: "ad", title: "Ad 2" }).id;
    const snap = () => [adId, ad2].map((id) => JSON.stringify(makes.get(id)));
    const compose = { width: 1080, height: 1080, headline: "Planned only", backgroundItemId: image.id };
    const before = snap();
    const planned = AdComposeResponseSchema.parse(await (await post(adId, { action: "compose-ad", persist: false, ...compose })).json());
    const planned2 = AdComposeResponseSchema.parse(await (await post(ad2, { action: "compose-ad", persist: false, ...compose })).json());
    expect(snap()).toEqual(before);
    // One spec that does not match what the server computes now: refused, and neither make changes.
    const stale = await postSpecs({ items: [{ makeId: adId, compose, spec: planned.spec }, { makeId: ad2, compose, spec: { ...planned2.spec, headline: "Other" } }] });
    expect(stale.status).toBe(409);
    expect(snap()).toEqual(before);
    const ok = await postSpecs({ items: [{ makeId: adId, compose, spec: planned.spec }, { makeId: ad2, compose, spec: planned2.spec }] });
    expect(ok.status).toBe(200);
    expect(makes.get(adId)!.spec).toEqual(planned.spec);
    expect(makes.get(ad2)!.spec).toEqual(planned2.spec);
    expect(makes.get(ad2)!.madeFrom).toEqual(planned2.madeFrom);
    expect((await postSpecs({ items: [{ makeId: kitId, compose, spec: planned.spec }] })).status).toBe(409);
  });
});
