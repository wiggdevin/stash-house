// @vitest-environment node
import { fixtureScope, sharedFixtureStore } from "../../fixture-store";
/**
 * Audit 2026-12-15 (server.ts:178): an agent run's make_brand_kit derives a kit, then writes it. Derive must not
 * auto-pick a library font outside the run's allowed set, or the write is refused with 403.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrandKitDeriveResponseSchema, type ItemSummary } from "@stash/schema";

const dir = mkdtempSync(join(tmpdir(), "stash-brand-audit2-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { dataHome, getStore, MakeStore } = await import("@stash/data");
const { listItems } = await import("@/library/server/catalog");
const { agentGlobals } = await import("@/agent-server/state");
const route = await import("@/app/api/makes/[makeId]/brand-kit/route");

const post = (makeId: string, body: unknown, headers: Record<string, string> = {}) =>
  route.POST(new Request(`http://stash.test/api/makes/${makeId}/brand-kit`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), {
    params: Promise.resolve({ makeId }),
  });

const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
let kitId: string;
let source: ItemSummary;
let font: ItemSummary;

beforeAll(() => {
  if (!existsSync(join(dataHome(), "library.json"))) throw new Error(`STASH data home missing at ${dataHome()}`);
  const makes = new MakeStore(getStore(fixtureScope("c-audit2")));
  kitId = makes.ensure({ canvasId: "c-audit2", frameId: "f-kit", makeType: "brand-kit", title: "Kit" }).id;
  // The fonts derive matches by name (the route lists the first 200), and a non-font item naming one of them.
  const fonts = listItems({ kind: "font-family", limit: 200 }, sharedFixtureStore()).items;
  const byKey = new Map(fonts.map((f) => [key(f.title), f]));
  const all = listItems({ limit: 5000 }, sharedFixtureStore()).items;
  for (const s of all) {
    if (s.kind === "font-family") continue;
    const hit = s.typefaces.map((t) => byKey.get(key(t))).find(Boolean);
    if (hit) {
      source = s;
      font = hit;
      break;
    }
  }
  expect(source, "a library item that names a library font").toBeTruthy();
});
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("brand-kit route, agent derive then write (audit 2026-12-15)", () => {
  it("server.ts:178 derive leaves out a library font the run may not use, so the write is allowed", async () => {
    const runId = "r_" + "c".repeat(32);
    agentGlobals().runs.set(runId, { runId, sourceItemIds: new Set([source.id]) } as never);
    const run = { "x-stash-agent-run": runId };
    try {
      const derived = await post(kitId, { action: "derive", name: "Agent kit", sourceItemIds: [source.id] }, run);
      expect(derived.status).toBe(200);
      const body = BrandKitDeriveResponseSchema.parse(await derived.json());
      const written = await post(kitId, { action: "write", spec: body.spec, expectRev: body.rev }, run);
      expect(written.status, JSON.stringify(await written.clone().json())).toBe(200);
      expect(body.spec.typefaces.map((t) => t.fontItemId)).not.toContain(font.id);
      // The family name stays; only the file the run may not use is dropped.
      expect(body.spec.typefaces.map((t) => key(t.family))).toContain(key(font.title));
    } finally {
      agentGlobals().runs.delete(runId);
    }
  });

  it("server.ts:178 a run allowed that font still gets it, and the UI path keeps every library font", async () => {
    const runId = "r_" + "d".repeat(32);
    agentGlobals().runs.set(runId, { runId, sourceItemIds: new Set([source.id, font.id]) } as never);
    try {
      const allowed = BrandKitDeriveResponseSchema.parse(await (await post(kitId, { action: "derive", name: "Agent kit", sourceItemIds: [source.id] }, { "x-stash-agent-run": runId })).json());
      expect(allowed.spec.typefaces.map((t) => t.fontItemId)).toContain(font.id);
    } finally {
      agentGlobals().runs.delete(runId);
    }
    const ui = BrandKitDeriveResponseSchema.parse(await (await post(kitId, { action: "derive", name: "UI kit", sourceItemIds: [source.id] })).json());
    expect(ui.spec.typefaces.map((t) => t.fontItemId)).toContain(font.id);
  });
});
