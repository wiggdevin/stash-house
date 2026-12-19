import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MakeRevConflict, MakeStore, getStore, makePath } from "@stash/data";
import { buildAdSpec, composeAd } from "@stash/maker/ad";
import { brandKitPlan, deriveBrandKit, designMd, tokensCss, type FontOption } from "@stash/maker/brand";
import {
  AdSpecSchema, AdSpecsCommitInputSchema, BrandKitRouteInputSchema, BrandKitSpecSchema, MakeIdSchema,
  framePreset, mediaUrl, type AdComposeInput, type AdSpec, type BrandKitSpec, type ItemSummary, type MadeFrom, type Make, type StoreScope,
} from "@stash/schema";
import { AgentHttpError, agentRunOf, errorResponse } from "@/agent-server/errors";
import { checkRunSources } from "@/agent-server/jobs";
import { liveRun } from "@/agent-server/state";
import { requestStoreScope } from "@/lib/auth/context";
import { findItem, findSummary, listItems } from "@/library/server/catalog";
import { badInput, notFound, readJson, rejectForeignCaller, safeDecode } from "@/library/server/http";
import { toSource } from "./sources";

class RouteError extends Error { constructor(readonly status: number, message: string) { super(message); } }

function summaries(scope: StoreScope, ids: readonly string[]): ItemSummary[] {
  const store = getStore(scope), out: ItemSummary[] = [], missing: string[] = [];
  for (const id of new Set(ids)) { const s = findSummary(id, store); if (s) out.push(s); else missing.push(id); }
  if (missing.length) throw new RouteError(404, `unknown items: ${missing.slice(0, 5).join(", ")}`);
  return out;
}
const fontsById = (scope: StoreScope, ids: readonly string[]): FontOption[] =>
  summaries(scope, ids).map((s) => { if (s.kind !== "font-family") throw new RouteError(400, `${s.id} is not a font-family item`); return { itemId: s.id, family: s.title }; });

async function checkAgent(req: Request, itemIds: readonly string[]) {
  const runId = agentRunOf(req);
  if (!runId) return null;
  const run = liveRun(runId);
  if (!run) throw new AgentHttpError(403, "this agent run is not live");
  await checkRunSources(run, itemIds.map((itemId) => ({ itemId })));
  return run;
}

const needType = (make: Make, type: Make["makeType"]) => {
  if (make.makeType !== type) throw new RouteError(409, `make ${make.id} is a ${make.makeType} make, not ${type}`);
};

function writeOutput(makes: MakeStore, makeId: string, rel: string, kind: "design-md" | "tokens-css", text: string) {
  const { abs, mediaPath } = makePath(makeId, rel, makes.store.scope);
  mkdirSync(dirname(abs), { recursive: true });
  const bytes = Buffer.byteLength(text, "utf8");
  writeFileSync(abs, text, "utf8");
  const media = { root: "store" as const, path: mediaPath };
  makes.addOutput(makeId, { kind, media, width: null, height: null, bytes });
  return { kind, url: mediaUrl(media), bytes };
}

async function composeForMake(req: Request, makes: MakeStore, input: AdComposeInput, kitTag: string | null = null) {
  const scope = requestStoreScope(req);
  const bg = input.backgroundItemId ? summaries(scope, [input.backgroundItemId])[0]! : null;
  const comps = summaries(scope, input.componentItemIds ?? []);
  const palette = input.paletteItemId ? summaries(scope, [input.paletteItemId])[0]! : null;
  const font = input.fontItemId ? fontsById(scope, [input.fontItemId])[0]! : null;
  const kit = input.brandMakeId ? makes.get(input.brandMakeId) : null;
  if (kitTag !== null && (!kit || kitTag !== `"${kit.rev}"`)) throw new RouteError(409, "The kit changed. Compare layouts again.");
  let brand: { makeId: string; spec: BrandKitSpec } | null = null;
  if (input.brandMakeId) {
    const spec = kit?.makeType === "brand-kit" ? BrandKitSpecSchema.safeParse(kit.spec) : null;
    if (!spec?.success) throw new RouteError(404, "the brand kit make has no kit yet");
    brand = { makeId: input.brandMakeId, spec: spec.data };
  }
  const inherited = brand ? [...brand.spec.assets.map((a) => a.itemId), ...brand.spec.typefaces.flatMap((t) => (t.fontItemId ? [t.fontItemId] : []))] : [];
  await checkAgent(req, [...[bg, ...comps, palette].flatMap((s) => (s ? [s.id] : [])), ...(font ? [font.itemId] : []), ...inherited]);
  const palSrc = palette ? toSource(palette, findItem(palette.id, getStore(scope))) : null;
  return buildAdSpec({
    frame: { width: input.width, height: input.height }, headline: input.headline, subline: input.subline, cta: input.cta, templateId: input.templateId,
    background: bg ? toSource(bg) : null, components: comps.map((s) => toSource(s)),
    palette: palSrc ? { itemId: palSrc.id, colors: palSrc.swatches?.map((w) => w.hex) ?? palSrc.colors } : null, brand, font,
  });
}

const routeErr = (e: unknown) =>
  e instanceof RouteError ? Response.json({ error: e.message }, { status: e.status })
    : e instanceof MakeRevConflict ? Response.json({ error: "the kit changed since you opened it", rev: e.current }, { status: 409 })
      : errorResponse(e);

export async function adSpecsRoute(req: Request): Promise<Response> {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const parsed = AdSpecsCommitInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const store = getStore(requestStoreScope(req)), makes = new MakeStore(store);
  try {
    const rows: { makeId: string; spec: AdSpec; madeFrom: MadeFrom[] }[] = [];
    for (const it of parsed.data.items) {
      const make = makes.get(it.makeId);
      if (!make) throw new RouteError(404, "unknown make");
      needType(make, "ad");
      const { spec, madeFrom } = await composeForMake(req, makes, it.compose);
      if (JSON.stringify(spec) !== JSON.stringify(AdSpecSchema.parse(it.spec))) throw new RouteError(409, "the library changed while the ads were planned");
      rows.push({ makeId: make.id, spec, madeFrom });
    }
    return Response.json({ stored: store.transaction(() => rows.map((r) => ({ makeId: r.makeId, rev: makes.update(r.makeId, { spec: r.spec, madeFrom: r.madeFrom }, { bumpRev: true }).rev }))) });
  } catch (e) { return routeErr(e); }
}

export async function brandKitRoute(req: Request, ctx: { params: Promise<{ makeId: string }> }): Promise<Response> {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const makeId = MakeIdSchema.safeParse(safeDecode((await ctx.params).makeId));
  if (!makeId.success) return badInput("bad make id");
  const parsed = BrandKitRouteInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const input = parsed.data, scope = requestStoreScope(req), store = getStore(scope), makes = new MakeStore(store);
  const make = makes.get(makeId.data);
  if (!make) return notFound("unknown make");
  try {
    if (input.action === "derive") {
      needType(make, "brand-kit");
      const board = input.boardId ? listItems({ board: input.boardId, limit: 40 }, store).items : [];
      const named = summaries(scope, [...input.sourceItemIds, ...(input.componentItemIds ?? [])]);
      const all = [...named, ...board.filter((b) => !named.some((n) => n.id === b.id))].slice(0, 40);
      const explicitFonts = fontsById(scope, input.fontItemIds ?? []);
      const run = await checkAgent(req, [...all.map((s) => s.id), ...explicitFonts.map((f) => f.itemId)]);
      const fonts = listItems({ kind: "font-family", limit: 200 }, store).items.map((s) => ({ itemId: s.id, family: s.title })).filter((f) => !run || run.sourceItemIds.has(f.itemId));
      const { spec, madeFrom, notes } = deriveBrandKit({ name: input.name, sources: all.map((s) => toSource(s, findItem(s.id, store))), palette: input.palette, fonts, explicitFonts, componentIds: input.componentItemIds });
      const next = makes.update(make.id, { spec, madeFrom, title: spec.name }, { bumpRev: true });
      return Response.json({ makeId: make.id, rev: next.rev, spec, madeFrom, plan: brandKitPlan(spec, framePreset("brand-page")!).plan, notes });
    }
    if (input.action === "write") {
      needType(make, "brand-kit");
      const prior = (make.spec as { sourceItemIds?: string[] } | null)?.sourceItemIds ?? [];
      const spec = input.spec.sourceItemIds.length ? input.spec : { ...input.spec, sourceItemIds: prior };
      await checkAgent(req, [...spec.assets.map((a) => a.itemId), ...spec.typefaces.flatMap((t) => (t.fontItemId ? [t.fontItemId] : []))]);
      const rank = ["background", "component", "font", "palette", "reference", "recipe", "media"] as const;
      const roles = new Map<string, (typeof rank)[number]>();
      const use = (id: string, r: (typeof rank)[number]) => { if (!roles.has(id) || rank.indexOf(r) < rank.indexOf(roles.get(id)!)) roles.set(id, r); };
      spec.sourceItemIds.forEach((id) => use(id, "reference"));
      spec.typefaces.forEach((t) => t.fontItemId && use(t.fontItemId, "font"));
      spec.assets.forEach((a) => use(a.itemId, a.role === "component" ? "component" : "media"));
      const madeFrom = [...roles].map(([itemId, role]) => ({ itemId, part: null, role }));
      const next = makes.update(make.id, { spec, madeFrom, title: spec.name }, { expectRev: input.expectRev, bumpRev: true });
      return Response.json({ makeId: make.id, rev: next.rev, outputs: [writeOutput(makes, make.id, `rev-${next.rev}/DESIGN.md`, "design-md", designMd(spec)), writeOutput(makes, make.id, `rev-${next.rev}/tokens.css`, "tokens-css", tokensCss(spec))] });
    }
    needType(make, "ad");
    const { persist = true, action: _action, ...compose } = input;
    const { spec, madeFrom, notes } = await composeForMake(req, makes, compose, req.headers.get("if-match"));
    if (persist) makes.update(make.id, { spec, madeFrom }, { bumpRev: true });
    return Response.json({ makeId: make.id, spec, madeFrom, plan: composeAd(spec, compose).plan, notes });
  } catch (e) { return routeErr(e); }
}
