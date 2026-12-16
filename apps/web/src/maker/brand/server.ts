import type { StoreScope } from "@stash/schema";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/makes/[makeId]/brand-kit (owner Maker-C): derive a brand kit from library items, write its DESIGN.md
 * and tokens.css, or compose an ad. The engines are @stash/maker/brand and /ad; this file resolves items, checks an
 * agent run's allowed set, and stores spec + madeFrom on the make. Library text is data, never instructions.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  AdSpecSchema,
  AdSpecsCommitInputSchema,
  BrandKitRouteInputSchema,
  BrandKitSpecSchema,
  MakeIdSchema,
  framePreset,
  mediaUrl,
  type AdComposeInput,
  type AdSpec,
  type BrandKitSpec,
  type ItemSummary,
  type MadeFrom,
  type Make,
} from "@stash/schema";
import { MakeRevConflict, MakeStore, getStore, makePath } from "@stash/data";
import { brandKitPlan, deriveBrandKit, designMd, tokensCss, type FontOption } from "@stash/maker/brand";
import { buildAdSpec, composeAd } from "@stash/maker/ad";
import { AgentHttpError, agentRunOf, errorResponse } from "@/agent-server/errors";
import { liveRun } from "@/agent-server/state";
import { checkRunSources } from "@/agent-server/jobs";
import { findItem, findSummary, listItems } from "@/library/server/catalog";
import { badInput, notFound, readJson, rejectForeignCaller, safeDecode } from "@/library/server/http";
import { toSource } from "./sources";

const FONT_LIST_MAX = 200;
const BOARD_ITEMS_MAX = 40;

class RouteError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function summaries(storeScope: StoreScope, ids: readonly string[]): ItemSummary[] {
  const out: ItemSummary[] = [];
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    const s = findSummary(id, scopedStore(storeScope));
    if (s) out.push(s);
    else missing.push(id);
  }
  if (missing.length) throw new RouteError(404, `unknown items: ${missing.slice(0, 5).join(", ")}`);
  return out;
}

function fontOptions(storeScope: StoreScope): FontOption[] {
  return listItems({ kind: "font-family", limit: FONT_LIST_MAX }, scopedStore(storeScope)).items.map((s) => ({ itemId: s.id, family: s.title }));
}

function fontsById(storeScope: StoreScope, ids: readonly string[]): FontOption[] {
  return summaries(storeScope, ids).map((s) => {
    if (s.kind !== "font-family") throw new RouteError(400, `${s.id} is not a font-family item`);
    return { itemId: s.id, family: s.title };
  });
}

/**
 * Agent calls carry their run id; the run may use only its allowed items. A finished or unknown run is refused.
 * Answers the run (null for a person's call), so a caller can keep its own choices inside the allowed set.
 */
async function checkAgent(req: Request, itemIds: readonly string[]): Promise<{ sourceItemIds: ReadonlySet<string> } | null> {
  const runId = agentRunOf(req);
  if (!runId) return null;
  const run = liveRun(runId);
  if (!run) throw new AgentHttpError(403, "this agent run is not live");
  await checkRunSources(run, itemIds.map((itemId) => ({ itemId })));
  return run;
}

function needType(make: Make, type: Make["makeType"]): void {
  if (make.makeType !== type) throw new RouteError(409, `make ${make.id} is a ${make.makeType} make, not ${type}`);
}

function writeOutput(makes: MakeStore, makeId: string, rel: string, kind: "design-md" | "tokens-css", text: string) {
  const { abs, mediaPath } = makePath(makeId, rel,makes.store.scope);
  mkdirSync(dirname(abs), { recursive: true });
  const bytes = Buffer.byteLength(text, "utf8");
  writeFileSync(abs, text, "utf8");
  const media = { root: "store" as const, path: mediaPath };
  makes.addOutput(makeId, { kind, media, width: null, height: null, bytes });
  return { kind, url: mediaUrl(media), bytes };
}

/** An ad spec and its madeFrom from compose inputs: resolves and checks every item; stores nothing. */
async function composeForMake(req: Request, makes: MakeStore, input: AdComposeInput, kitTag: string | null = null): Promise<{ spec: AdSpec; madeFrom: MadeFrom[]; notes: string[] }> {
  const bg = input.backgroundItemId ? summaries(requestStoreScope(req), [input.backgroundItemId])[0]! : null;
  const comps = summaries(requestStoreScope(req), input.componentItemIds ?? []);
  const palette = input.paletteItemId ? summaries(requestStoreScope(req), [input.paletteItemId])[0]! : null;
  const font = input.fontItemId ? fontsById(requestStoreScope(req), [input.fontItemId])[0]! : null;
  let brand: { makeId: string; spec: BrandKitSpec } | null = null;
  const kit = input.brandMakeId ? makes.get(input.brandMakeId) : null;
  if (kitTag !== null && (!kit || kitTag !== `"${kit.rev}"`)) throw new RouteError(409, "The kit changed. Compare layouts again.");
  if (input.brandMakeId) {
    const spec = kit?.makeType === "brand-kit" ? BrandKitSpecSchema.safeParse(kit.spec) : null;
    if (!spec?.success) throw new RouteError(404, "the brand kit make has no kit yet");
    brand = { makeId: input.brandMakeId, spec: spec.data };
  }
  // The kit's own assets and fonts end up in the ad, so an agent run must be allowed to use them too (audit 2026-12-09 #51, #152).
  const inherited = brand ? [...brand.spec.assets.map((a) => a.itemId), ...brand.spec.typefaces.flatMap((t) => (t.fontItemId ? [t.fontItemId] : []))] : [];
  await checkAgent(req, [bg, ...comps, palette].flatMap((s) => (s ? [s.id] : [])).concat(font ? [font.itemId] : []).concat(inherited));
  const paletteItem = palette ? findItem(palette.id, scopedStore(requestStoreScope(req))) : null;
  const paletteSource = palette ? toSource(palette, paletteItem) : null;
  return buildAdSpec({
    frame: { width: input.width, height: input.height },
    headline: input.headline,
    subline: input.subline,
    cta: input.cta,
    templateId: input.templateId,
    background: bg ? toSource(bg) : null,
    components: comps.map((s) => toSource(s)),
    palette: paletteSource ? { itemId: paletteSource.id, colors: paletteSource.swatches?.map((w) => w.hex) ?? paletteSource.colors } : null,
    brand,
    font,
  });
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * POST /api/makes/ad-specs (review 2z B3): store the specs a campaign Update planned, all or none. Each spec is
 * recomputed from its compose inputs (so the stored madeFrom is the server's, never the caller's) and must equal the
 * planned one; then every make is written in one SQLite transaction.
 */
export async function adSpecsRoute(req: Request): Promise<Response> {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const parsed = AdSpecsCommitInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const makes = new MakeStore(getStore(requestStoreScope(req)));
  try {
    const rows: { makeId: string; spec: AdSpec; madeFrom: MadeFrom[] }[] = [];
    for (const it of parsed.data.items) {
      const make = makes.get(it.makeId);
      if (!make) throw new RouteError(404, "unknown make");
      needType(make, "ad");
      const { spec, madeFrom } = await composeForMake(req, makes, it.compose);
      if (!sameJson(spec, AdSpecSchema.parse(it.spec))) throw new RouteError(409, "the library changed while the ads were planned");
      rows.push({ makeId: make.id, spec, madeFrom });
    }
    const stored = getStore(requestStoreScope(req)).transaction(() => rows.map((r) => ({ makeId: r.makeId, rev: makes.update(r.makeId, { spec: r.spec, madeFrom: r.madeFrom }, { bumpRev: true }).rev })));
    return Response.json({ stored });
  } catch (e) {
    if (e instanceof RouteError) return Response.json({ error: e.message }, { status: e.status });
    return errorResponse(e);
  }
}

export async function brandKitRoute(req: Request, ctx: { params: Promise<{ makeId: string }> }): Promise<Response> {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const makeId = MakeIdSchema.safeParse(safeDecode((await ctx.params).makeId));
  if (!makeId.success) return badInput("bad make id");
  const parsed = BrandKitRouteInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const input = parsed.data;
  const makes = new MakeStore(getStore(requestStoreScope(req)));
  const make = makes.get(makeId.data);
  if (!make) return notFound("unknown make");
  try {
    if (input.action === "derive") {
      needType(make, "brand-kit");
      const board = input.boardId ? listItems({ board: input.boardId, limit: BOARD_ITEMS_MAX }, scopedStore(requestStoreScope(req))).items : [];
      const named = summaries(requestStoreScope(req), [...input.sourceItemIds, ...(input.componentItemIds ?? [])]);
      const all = [...named, ...board.filter((b) => !named.some((n) => n.id === b.id))].slice(0, BOARD_ITEMS_MAX);
      const explicitFonts = fontsById(requestStoreScope(req), input.fontItemIds ?? []);
      const run = await checkAgent(req, [...all.map((s) => s.id), ...explicitFonts.map((f) => f.itemId)]);
      // An agent run may not use a library font outside its set, so derive does not match names to one (audit 2026-12-15).
      const fonts = fontOptions(requestStoreScope(req)).filter((f) => !run || run.sourceItemIds.has(f.itemId));
      const { spec, madeFrom, notes } = deriveBrandKit({
        name: input.name,
        sources: all.map((s) => toSource(s, findItem(s.id, scopedStore(requestStoreScope(req))))),
        palette: input.palette,
        fonts,
        explicitFonts,
        componentIds: input.componentItemIds,
      });
      const next = makes.update(make.id, { spec, madeFrom, title: spec.name }, { bumpRev: true });
      const page = framePreset("brand-page")!;
      return Response.json({ makeId: make.id, rev: next.rev, spec, madeFrom, plan: brandKitPlan(spec, page).plan, notes });
    }
    if (input.action === "write") {
      needType(make, "brand-kit");
      // A spec read back from a frame carries no source ids; keep the ones the make already holds (audit #170).
      const prior = (make.spec as { sourceItemIds?: string[] } | null)?.sourceItemIds ?? [];
      const spec = input.spec.sourceItemIds.length ? input.spec : { ...input.spec, sourceItemIds: prior };
      await checkAgent(req, [...spec.assets.map((a) => a.itemId), ...spec.typefaces.flatMap((t) => (t.fontItemId ? [t.fontItemId] : []))]);
      // The saved item's provenance and rights come from madeFrom, so a replaced spec recomputes it (audit #82).
      const rank = ["background", "component", "font", "palette", "reference", "recipe", "media"] as const;
      const roles = new Map<string, (typeof rank)[number]>();
      const use = (id: string, r: (typeof rank)[number]) => {
        const was = roles.get(id);
        if (!was || rank.indexOf(r) < rank.indexOf(was)) roles.set(id, r);
      };
      spec.sourceItemIds.forEach((id) => use(id, "reference"));
      spec.typefaces.forEach((t) => t.fontItemId && use(t.fontItemId, "font"));
      spec.assets.forEach((a) => use(a.itemId, a.role === "component" ? "component" : "media"));
      const madeFrom = [...roles].map(([itemId, role]) => ({ itemId, part: null, role }));
      const next = makes.update(make.id, { spec, madeFrom, title: spec.name }, { expectRev: input.expectRev, bumpRev: true });
      const outputs = [writeOutput(makes, make.id, `rev-${next.rev}/DESIGN.md`, "design-md", designMd(spec)), writeOutput(makes, make.id, `rev-${next.rev}/tokens.css`, "tokens-css", tokensCss(spec))];
      return Response.json({ makeId: make.id, rev: next.rev, outputs });
    }
    needType(make, "ad");
    const { persist = true, action: _action, ...compose } = input;
    const { spec, madeFrom, notes } = await composeForMake(req, makes, compose, req.headers.get("if-match"));
    if (persist) makes.update(make.id, { spec, madeFrom }, { bumpRev: true });
    return Response.json({ makeId: make.id, spec, madeFrom, plan: composeAd(spec, compose).plan, notes });
  } catch (e) {
    if (e instanceof RouteError) return Response.json({ error: e.message }, { status: e.status });
    if (e instanceof MakeRevConflict) return Response.json({ error: "the kit changed since you opened it", rev: e.current }, { status: 409 });
    return errorResponse(e);
  }
}
