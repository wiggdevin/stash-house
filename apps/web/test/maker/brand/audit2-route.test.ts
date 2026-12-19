// @vitest-environment node
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrandKitDeriveResponseSchema, type ItemSummary } from "@stash/schema";
import { fixtureScope, sharedFixtureStore } from "../../fixture-store";

const dir = mkdtempSync(join(tmpdir(), "stash-brand-audit2-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { dataHome, getStore, MakeStore } = await import("@stash/data");
const { listItems } = await import("@/library/server/catalog");
const { agentGlobals } = await import("@/agent-server/state");
const route = await import("@/app/api/makes/[makeId]/brand-kit/route");
const post = (makeId: string, body: unknown, headers: Record<string, string> = {}) =>
  route.POST(new Request(`http://stash.test/api/makes/${makeId}/brand-kit`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), { params: Promise.resolve({ makeId }) });
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

let kitId: string, source: ItemSummary, font: ItemSummary;

beforeAll(() => {
  if (!existsSync(join(dataHome(), "library.json"))) throw new Error(`STASH data home missing at ${dataHome()}`);
  kitId = new MakeStore(getStore(fixtureScope("c-audit2"))).ensure({ canvasId: "c-audit2", frameId: "f-kit", makeType: "brand-kit", title: "Kit" }).id;
  const byKey = new Map(listItems({ kind: "font-family", limit: 200 }, sharedFixtureStore()).items.map((f) => [key(f.title), f]));
  for (const s of listItems({ limit: 5000 }, sharedFixtureStore()).items) {
    if (s.kind === "font-family") continue;
    const hit = s.typefaces.map((t) => byKey.get(key(t))).find(Boolean);
    if (hit) { source = s; font = hit; break; }
  }
  expect(source).toBeTruthy();
});
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("brand-kit route agent derive font gating", () => {
  it("omits disallowed library fonts during agent derive so write succeeds, while allowing permitted fonts and UI derives", async () => {
    const r1 = "r_" + "c".repeat(32), r2 = "r_" + "d".repeat(32);
    agentGlobals().runs.set(r1, { runId: r1, sourceItemIds: new Set([source.id]) } as never);
    agentGlobals().runs.set(r2, { runId: r2, sourceItemIds: new Set([source.id, font.id]) } as never);
    try {
      const d1 = BrandKitDeriveResponseSchema.parse(await (await post(kitId, { action: "derive", name: "Agent kit", sourceItemIds: [source.id] }, { "x-stash-agent-run": r1 })).json());
      expect((await post(kitId, { action: "write", spec: d1.spec, expectRev: d1.rev }, { "x-stash-agent-run": r1 })).status).toBe(200);
      expect(d1.spec.typefaces.map((t) => t.fontItemId)).not.toContain(font.id);
      expect(d1.spec.typefaces.map((t) => key(t.family))).toContain(key(font.title));

      const d2 = BrandKitDeriveResponseSchema.parse(await (await post(kitId, { action: "derive", name: "Agent kit", sourceItemIds: [source.id] }, { "x-stash-agent-run": r2 })).json());
      expect(d2.spec.typefaces.map((t) => t.fontItemId)).toContain(font.id);
    } finally {
      agentGlobals().runs.delete(r1);
      agentGlobals().runs.delete(r2);
    }
    const ui = BrandKitDeriveResponseSchema.parse(await (await post(kitId, { action: "derive", name: "UI kit", sourceItemIds: [source.id] })).json());
    expect(ui.spec.typefaces.map((t) => t.fontItemId)).toContain(font.id);
  });
});
