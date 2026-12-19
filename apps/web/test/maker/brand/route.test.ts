// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdComposeResponseSchema, BrandKitDeriveResponseSchema, BrandKitWriteResponseSchema, type ItemSummary } from "@stash/schema";
import { fixtureScope, sharedFixtureStore } from "../../fixture-store";

const dir = mkdtempSync(join(tmpdir(), "stash-brand-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { dataHome, getStore, MakeStore } = await import("@stash/data");
const { listItems } = await import("@/library/server/catalog");
const { agentGlobals } = await import("@/agent-server/state");
const route = await import("@/app/api/makes/[makeId]/brand-kit/route");
const specsRoute = await import("@/app/api/makes/ad-specs/route");
const postSpecs = (body: unknown) => specsRoute.POST(new Request("http://stash.test/api/makes/ad-specs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
const post = (makeId: string, body: unknown, headers: Record<string, string> = {}) =>
  route.POST(new Request(`http://stash.test/api/makes/${makeId}/brand-kit`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), { params: Promise.resolve({ makeId }) });

let makes: InstanceType<typeof MakeStore>, kitId: string, adId: string, palette: ItemSummary, logo: ItemSummary, image: ItemSummary, font: ItemSummary;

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

describe("brand-kit & ad-specs routes", () => {
  it("guards foreign host and answers 400, 404, 409 plainly", async () => {
    expect((await route.POST(new Request(`http://evil.example/api/makes/${kitId}/brand-kit`, { method: "POST", headers: { "content-type": "application/json", host: "evil.example" }, body: "{}" }), { params: Promise.resolve({ makeId: kitId }) })).status).toBe(403);
    expect((await post(kitId, { action: "nope" })).status).toBe(400);
    expect((await post("m_" + "0".repeat(32), { action: "derive", name: "X" })).status).toBe(404);
    expect((await post(kitId, { action: "derive", name: "X", sourceItemIds: ["no-such-item"] })).status).toBe(404);
    expect((await post(adId, { action: "derive", name: "X" })).status).toBe(409);
    expect((await post(kitId, { action: "derive", name: "X", fontItemIds: [image.id] })).status).toBe(400);
  });

  it("derives kit, writes outputs with rev guard & madeFrom recompute, and composes ads", async () => {
    const drv = await post(kitId, { action: "derive", name: "Studio", sourceItemIds: [palette.id, logo.id], componentItemIds: [image.id], fontItemIds: [font.id] });
    expect(drv.status).toBe(200);
    const body = BrandKitDeriveResponseSchema.parse(await drv.json());
    expect(body.spec.typefaces[0]!.fontItemId).toBe(font.id);
    expect(body.madeFrom).toEqual(expect.arrayContaining([{ itemId: image.id, part: null, role: "component" }, { itemId: font.id, part: null, role: "font" }]));
    expect(body.plan.length).toBeGreaterThan(20);

    const make = makes.get(kitId)!;
    const wr = BrandKitWriteResponseSchema.parse(await (await post(kitId, { action: "write", spec: make.spec, expectRev: make.rev })).json());
    expect(wr.outputs.map((o) => o.kind)).toEqual(["design-md", "tokens-css"]);
    expect(readFileSync(join(dir, "store", "workspaces", "personal", "makes", kitId, `rev-${wr.rev}`, "tokens.css"), "utf8")).toMatch(/@theme/);

    const trimmed = { ...(make.spec as object), assets: [], sourceItemIds: [] };
    expect((await post(kitId, { action: "write", spec: trimmed, expectRev: makes.get(kitId)!.rev })).status).toBe(200);
    expect((makes.get(kitId)!.spec as { sourceItemIds: string[] }).sourceItemIds).toEqual((make.spec as { sourceItemIds: string[] }).sourceItemIds);
    expect(makes.get(kitId)!.madeFrom.some((m) => m.role === "component" || m.role === "media")).toBe(false);
    expect((await post(kitId, { action: "write", spec: make.spec, expectRev: make.rev })).status).toBe(409);

    const adBody = AdComposeResponseSchema.parse(await (await post(adId, { action: "compose-ad", width: 1080, height: 1350, headline: "New season", cta: "Shop", backgroundItemId: image.id, componentItemIds: [logo.id], brandMakeId: kitId })).json());
    expect(adBody.spec).toMatchObject({ templateId: "overlay", brandMakeId: kitId });
    expect(adBody.madeFrom[0]).toEqual({ itemId: image.id, part: null, role: "background" });

    const kit = makes.get(kitId)!, beforeAd = makes.get(adId);
    const compose = { action: "compose-ad", width: 1080, height: 1350, headline: "New season", brandMakeId: kitId };
    makes.update(kitId, {}, { bumpRev: true });
    expect((await post(adId, compose, { "if-match": `"${kit.rev}"` })).status).toBe(409);
    expect(makes.get(adId)).toEqual(beforeAd);
    expect((await post(adId, compose, { "if-match": `"${makes.get(kitId)!.rev}"` })).status).toBe(200);
  });

  it("enforces agent run allowed items and atomic ad-specs commits", async () => {
    const runId = "r_" + "a".repeat(32);
    agentGlobals().runs.set(runId, { runId, sourceItemIds: new Set([image.id]) } as never);
    try {
      expect((await post(adId, { action: "compose-ad", width: 1080, height: 1080, headline: "Hi", backgroundItemId: image.id }, { "x-stash-agent-run": runId })).status).toBe(200);
      expect((await post(adId, { action: "compose-ad", width: 1080, height: 1080, headline: "Hi", backgroundItemId: logo.id }, { "x-stash-agent-run": runId })).status).toBe(403);
      expect((await post(adId, { action: "compose-ad", width: 1080, height: 1080, headline: "Hi", brandMakeId: kitId }, { "x-stash-agent-run": runId })).status).toBe(403);
      expect((await post(adId, { action: "compose-ad", width: 1080, height: 1080, headline: "Hi" }, { "x-stash-agent-run": "r_" + "b".repeat(32) })).status).toBe(403);
    } finally {
      agentGlobals().runs.delete(runId);
    }

    const ad2 = makes.ensure({ canvasId: "c1", frameId: "f-ad-2", makeType: "ad", title: "Ad 2" }).id;
    const snap = () => [adId, ad2].map((id) => JSON.stringify(makes.get(id)));
    const compose = { width: 1080, height: 1080, headline: "Planned only", backgroundItemId: image.id };
    const before = snap();
    const p1 = AdComposeResponseSchema.parse(await (await post(adId, { action: "compose-ad", persist: false, ...compose })).json());
    const p2 = AdComposeResponseSchema.parse(await (await post(ad2, { action: "compose-ad", persist: false, ...compose })).json());
    expect(snap()).toEqual(before);
    expect((await postSpecs({ items: [{ makeId: adId, compose, spec: p1.spec }, { makeId: ad2, compose, spec: { ...p2.spec, headline: "Other" } }] })).status).toBe(409);
    expect(snap()).toEqual(before);
    expect((await postSpecs({ items: [{ makeId: adId, compose, spec: p1.spec }, { makeId: ad2, compose, spec: p2.spec }] })).status).toBe(200);
    expect(makes.get(adId)!.spec).toEqual(p1.spec);
    expect(makes.get(ad2)!.madeFrom).toEqual(p2.madeFrom);
    expect((await postSpecs({ items: [{ makeId: kitId, compose, spec: p1.spec }] })).status).toBe(409);
  });
});
