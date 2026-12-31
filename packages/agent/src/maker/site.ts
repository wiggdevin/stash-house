import { createFrame, findFreeCentre, FRAME_DUPLICATE_GAP, frameChildIds, getFrame, isSitePageView, listFrames, resizeFrame, setFrameMake, showSitePages, sitePageViewRefusal } from "@stash/doc";
import { MAKER_RUN_CAPS, SITE_REVIEW_VIEWS, expandSiteRows, framePreset, ItemKindSchema, SITE_SECTION_HTML_MAX, type SiteAgentWriteOp, type SiteWriteOp, MakeIdSchema, MakeResponseSchema, SITE_DIRECTION_PATTERN_MAX, SITE_DIRECTION_PATTERNS_MIN, SITE_DIRECTION_REFS_MAX, SITE_DIRECTION_SEQUENCE_MAX, SITE_DIRECTION_SKIP_MAX, SITE_DIRECTION_TYPE_MAX, SITE_READ_MAX_BYTES, SITE_SPEC_KEPT_WARNINGS, SiteDuplicateResponseSchema, SiteReadThemedSchema, SiteStateSchema, SiteWriteResponseSchema, type AgentToolInput, type SiteReadFragment, type SiteReadThemed, type SiteState } from "@stash/schema";
import { z } from "zod";
import { CanvasWriteRefused, ToolError, webRefusal } from "../errors";
import { forgetAddedFrame } from "../edit-record";
import { bandOf } from "../placement";
import type { Doc } from "yjs";
import { isOutsideAgent, runWithCanvasCap } from "../room";
import { canvasItemIds, nothingSelected, resolvedSelection } from "../seen";
import { untrusted } from "../untrusted";
import { appProblems, type Screen } from "./app-check";
import { EXACT_PALETTE_KINDS, paletteCopies, paletteCopyWarnings } from "./palette-copy";
import type { ToolContext, ToolHandlers } from "../tools";
import { apiFetch, checkLinks, cleanupLeft, currentCanvas, editRefusal, flushOk, makeLeft, MAX_VIEW_CALLS, needCanvas, origin, post, refundMakerBudget, retake, siteEditRefusal, takeBack, takeMakerBudget, unconfirmedRemoval } from "./http";

type Names = "build_site" | "edit_site" | "rebuild_site_section" | "read_site" | "change_site" | "duplicate_site";
export const SITE_CHANGE_BODY_MAX = 1 << 20;
const PRESET = "site-desktop";
const APP_PRESET = "site-iphone";
const SERVER_FRAME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LINK_PROBE_ID = "m_" + "0".repeat(32);
const START_AGAIN = "Nothing was built. Start again from the frame.";
const REFERENCE_KINDS: readonly string[] = ["image", "gif", "video", "link", "site-template", "design-kit", "brand-guideline", "palette"];
const ItemAnswerSchema = z.object({ item: z.object({ kind: ItemKindSchema, colors: z.array(z.string()).optional() }) });
type Reference = { id: string; kind: string; colors: string[] };

const siteReview = (ctx: ToolContext, frameId: string, makeId: string) => ((ctx.budget.reviewSites ??= new Map()).set(frameId, makeId), viewBalance(ctx));
export const viewBalance = (ctx: ToolContext) => ({ viewsLeft: MAX_VIEW_CALLS - (ctx.budget.views ?? 0), siteViewsLeft: ctx.budget.reviewSites?.size ? SITE_REVIEW_VIEWS - (ctx.budget.siteViews ?? 0) : 0 });
class SiteRefusal extends ToolError {
  constructor(message: string, readonly code: string | null = null, readonly opIndex: number | null = null, status?: number, failureCode?: string) {
    super(code ? `${message} [code ${code}${opIndex !== null ? `, operation ${opIndex}` : ""}]` : message, { failure: { status, code: failureCode } });
  }
}
/** How a picture or film a site was refused becomes one it may use, said wherever a site is written. */
const SOURCES_HINT = "A site may also use what this chat's search_library, get_board or view_items showed, and what it generated. Look the item up with one of those, or put it on the canvas with place_assets, then send this again. The selection was fixed when the message was sent, so if neither works, ask the person to select the item and send again, or go on without it and say so";
class LinkTaken extends Error { constructor(readonly makeId: string) { super("link taken"); } }
class LinkTooLarge extends Error {}
/** The frame a build is for became a page view of a site while the call waited, so it takes no site link. */
class BecamePageView extends ToolError {}
const probeLink = (ctx: ToolContext, doc: Doc, frameId: string, makeId: string) =>
  runWithCanvasCap(ctx, doc, (t) => { if (t !== doc) setFrameMake(t, frameId, makeId, origin(ctx)); });
const canvasOf = (ctx: ToolContext) => needCanvas(ctx, "site tools work only in a canvas chat");

async function apiWithStatus<T>(ctx: ToolContext, path: string, schema: z.ZodType<T>, body?: unknown): Promise<{ data: T; status: number }> {
  const res = await apiFetch(ctx, path, body === undefined ? undefined : post(body)), json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const o = json && typeof json === "object" ? (json as Record<string, unknown>) : {};
    const refusal = webRefusal(o, res.status), msg = typeof o.error === "string" && o.error ? refusal.message : res.status === 501 ? "this part of the site maker is not available yet" : `HTTP ${res.status}`;
    if (o.code === "source_not_found" && msg.includes("not allowed:")) throw new SiteRefusal(`${msg}. ${SOURCES_HINT}`, o.code, typeof o.opIndex === "number" ? o.opIndex : null, res.status);
    throw new SiteRefusal(typeof o.rev === "number" ? `${msg} (current rev ${o.rev})` : msg, typeof o.code === "string" ? o.code : null, typeof o.opIndex === "number" ? o.opIndex : null, res.status, refusal.code);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new ToolError("the Stash House web API sent an answer the site tools cannot read", { failure: { code: "malformed_response" } });
  return { data: parsed.data, status: res.status };
}
const api = async <T>(ctx: ToolContext, path: string, schema: z.ZodType<T>, body?: unknown) => (await apiWithStatus(ctx, path, schema, body)).data;

function startFrame(ctx: ToolContext, input: AgentToolInput<"build_site">): { id: string; makeId: string | null; created: false } {
  const { doc } = canvasOf(ctx), start = ctx.config.context.siteStart!;
  if (input.frameId && input.frameId !== start.frameId) throw new ToolError(`this start is for frame ${start.frameId}; build into it (leave frameId out).`);
  const frame = getFrame(doc, start.frameId);
  if (!frame || frame.makeType !== "site" || isSitePageView(frame)) throw new ToolError(`The frame this site was started from is gone. ${START_AGAIN}`);
  const why = editRefusal(ctx, doc, frame.id);
  if (why) throw new ToolError(`The frame this site was started from changed: ${why}. ${START_AGAIN}`);
  if (frame.makeId !== start.makeId) throw new ToolError(`The frame this site was started from has a site now. ${START_AGAIN}`);
  if (frameChildIds(doc, frame.id).length) throw new ToolError(`The frame this site was started from has layers now. ${START_AGAIN}`);
  return { id: frame.id, makeId: frame.makeId, created: false };
}
function siteFrame(ctx: ToolContext, input: AgentToolInput<"build_site">): { id: string; makeId: string | null; created: boolean } {
  const { doc } = canvasOf(ctx);
  if (ctx.config.context.siteStart) return startFrame(ctx, input);
  const frameId = input.frameId;
  if (frameId) {
    const frame = getFrame(doc, frameId);
    if (frame && isSitePageView(frame)) throw new ToolError(`${sitePageViewRefusal(frame)}. Nothing was built.`);
    const why = siteEditRefusal(ctx, doc, frameId);
    if (why) throw new ToolError(`${why}. Build into a frame you made or the user selected, or leave frameId out.`);
    if (!frame) throw new ToolError(`node ${frameId} is not a frame`);
    if (frame.makeType !== "site") throw new ToolError(`frame ${frameId} is a ${frame.makeType} frame, not a site frame`);
    return { id: frame.id, makeId: frame.makeId, created: false };
  }
  takeMakerBudget(ctx, "nodes");
  try {
    const presetId = input.app ? APP_PRESET : PRESET, preset = framePreset(presetId)!, band = bandOf(ctx.config.context.visible);
    const near = ctx.config.seat ? ctx.config.seat.lane : band ? { x: band.x + band.width / 2, y: band.y + band.height / 2 } : { x: 0, y: 0 };
    const at = findFreeCentre(doc, { near, width: preset.width, height: preset.height, gap: FRAME_DUPLICATE_GAP, labels: "frame" });
    const id = runWithCanvasCap(ctx, doc, (t) => { const made = createFrame(t, { makeType: "site", presetId, name: input.title, x: at.x, y: at.y }, origin(ctx)); if (t !== doc) setFrameMake(t, made, LINK_PROBE_ID, origin(ctx)); return made; });
    return { id, makeId: null, created: true };
  } catch (e) { refundMakerBudget(ctx, "nodes"); throw e; }
}
const screenProblems = (screens: readonly Screen[]) => { const found = appProblems(screens); return found.length ? { screenProblems: found } : {}; };
/** Whole screens replaced by a change are judged as screens; added parts and new classes only on their lettering. */
function changedScreens(ops: readonly SiteWriteOp[], pages: readonly { path: string; sections: readonly { key: string | null }[] | null }[]): Screen[] {
  return ops.flatMap((o): Screen[] => {
    if (o.op === "insert") return [{ path: o.page, html: o.html, part: true }];
    if (o.op === "class") return o.add?.length ? [{ path: `${o.page} ${o.stashId}`, html: `<i class="${o.add.join(" ").replaceAll('"', "")}">`, part: true }] : [];
    if (o.op !== "section") return [];
    const only = pages.find((p) => p.sections?.length === 1 && p.sections[0]!.key === o.key);
    return [only ? { path: only.path, html: o.html } : { path: o.key, html: o.html, part: true }];
  });
}
type ShownApp = { screenFrameIds?: string[]; leftScreens?: string[] };
/**
 * Gives a phone app's frame its iPhone look and shows every screen beside it. The frames, home first; nothing for a site.
 * It never deletes: the frame of a screen the app no longer has is named in `leftScreens`, and remove_nodes, with its own
 * rules, budget and undo, is the one way to take it away. A screen this run may not edit keeps its look, and is named too.
 */
function showApp(ctx: ToolContext, doc: Doc, ownerId: string, makeId: string, app: boolean, pages: readonly { path: string; title: string }[]): ShownApp {
  const owner = getFrame(doc, ownerId);
  if (!owner || owner.makeId !== makeId || (!app && owner.device !== "iphone")) return {};
  if (owner.locked) throw new ToolError(`frame ${ownerId} was locked meanwhile`);
  const views = () => listFrames(doc).filter((f) => isSitePageView(f) && f.makeId === makeId), before = views();
  const gone = before.filter((f) => !pages.some((p) => p.path === f.sitePage)), other = before.filter((f) => f.device !== "iphone" && !gone.includes(f));
  const fit = other.filter((f) => !editRefusal(ctx, doc, f.id));
  const missing = pages.filter((p) => p.path !== "index" && !before.some((f) => f.sitePage === p.path)).length;
  takeMakerBudget(ctx, "nodes", missing);
  try {
    runWithCanvasCap(ctx, doc, (t) => t.transact(() => {
      if (owner.device !== "iphone") resizeFrame(t, ownerId, { presetId: APP_PRESET }, origin(ctx));
      for (const f of fit) resizeFrame(t, f.id, { presetId: APP_PRESET }, origin(ctx));
      showSitePages(t, ownerId, pages, origin(ctx));
    }, origin(ctx)));
  } catch (e) { refundMakerBudget(ctx, "nodes", missing); throw e; }
  const phones = new Map(views().filter((f) => f.device === "iphone").map((f) => [f.sitePage!, f.id]));
  const left = [
    ...gone.map((f) => `frame ${f.id} shows screen "${f.sitePage}", which this build does not have; it was left on the canvas. Remove it if you made it and can, or tell the user`),
    ...other.filter((f) => !fit.includes(f)).map((f) => `frame ${f.id} shows screen "${f.sitePage}" without the iPhone look; it is not yours to resize unless the user selects it`),
  ];
  return { screenFrameIds: [ownerId, ...pages.flatMap((p) => { const id = p.path === "index" ? undefined : phones.get(p.path); return id ? [id] : []; })], ...(left.length ? { leftScreens: left } : {}) };
}
async function ownSiteMake(ctx: ToolContext, makeId: string, hint: string): Promise<void> {
  const { doc, canvasId } = canvasOf(ctx), state = await api(ctx, `/makes/${makeId}/site`, SiteStateSchema);
  if (state.canvasId !== canvasId) throw new ToolError(`make ${makeId} is not on this canvas`);
  const frame = getFrame(doc, state.frameId);
  if (!frame || frame.makeId !== makeId || frame.makeType !== "site" || isSitePageView(frame)) throw new ToolError(`make ${makeId} has no frame on this canvas`);
  const why = siteEditRefusal(ctx, doc, frame.id);
  if (why) throw new ToolError(`${why}. The site's own frame is ${ctx.config.seat ? "" : `"${frame.name.slice(0, 80)}" `}(${frame.id}); a selected page view does not count. ${hint}`);
}
/** Null when there is no such item or, for one that was only named (`forMake`), when this run may not build from it. */
async function referenceItem(ctx: ToolContext, id: string, forMake = false): Promise<Reference | null> {
  const fail = (why: string) => new ToolError(`could not read ${forMake ? "" : "selected "}item ${id} (${why}), so its kind is unknown; try again. Nothing was built.`);
  let res: Response;
  try { res = await ctx.api(`/items/${encodeURIComponent(id)}${forMake ? "?use=make" : ""}`); } catch { throw fail("the Stash House web API is not reachable"); }
  if (res.status === 404 || (forMake && res.status === 403)) return null;
  if (!res.ok) throw fail(`HTTP ${res.status}`);
  const parsed = ItemAnswerSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw fail("its answer could not be read");
  return { id, kind: parsed.data.item.kind, colors: parsed.data.item.colors ?? [] };
}
async function readReferences(ctx: ToolContext, ids: readonly string[], forMake = false): Promise<Reference[]> {
  const found: (Reference | null)[] = [];
  for (let i = 0; i < ids.length; i += 20) found.push(...(await Promise.all(ids.slice(i, i + 20).map((id) => referenceItem(ctx, id, forMake)))));
  return found.filter((r): r is Reference => r !== null);
}
const isReference = (r: Reference): boolean => REFERENCE_KINDS.includes(r.kind);
async function selectedReferences(ctx: ToolContext): Promise<{ ids: string[]; refs: Reference[] }> {
  const { ids } = resolvedSelection(ctx);
  return { ids, refs: (await readReferences(ctx, ids)).filter(isReference) };
}
type DirectionItems = { ids: string[]; refs: Reference[]; fromCanvas: boolean };
/** The items direction may name. With nothing selected the chat calls every item on the canvas a reference, so the ones named count when they are there and this run may build from them. */
async function directionItems(ctx: ToolContext, input: AgentToolInput<"build_site">): Promise<DirectionItems> {
  if (!nothingSelected(ctx)) return { ...(await selectedReferences(ctx)), fromCanvas: false };
  const refs = input.direction?.refs ?? [];
  // A list that is too long is refused for its length alone, so its items are not read.
  if (!refs.length || refs.length > SITE_DIRECTION_REFS_MAX) return { ids: [], refs: [], fromCanvas: true };
  const here = canvasItemIds(canvasOf(ctx).doc), named = [...new Set(refs.flatMap(membersOf))].filter((id) => here.has(id));
  const usable = await readReferences(ctx, named, true);
  return { ids: usable.map((r) => r.id), refs: usable.filter(isReference), fromCanvas: true };
}
const membersOf = (r: { itemId: string; sequence?: string[] }): string[] => !r.sequence ? [r.itemId] : r.sequence.includes(r.itemId) ? r.sequence : [r.itemId, ...r.sequence];
function checkDirection(input: AgentToolInput<"build_site">, sel: DirectionItems): string[] {
  const d = input.direction, nothing = "Nothing was built.";
  if (!d) {
    if (sel.refs.length) throw new ToolError(`direction is required: the selection holds the references ${sel.refs.map((r) => r.id).join(", ")}; pass direction with one refs entry for each (takes, or skip with a reason). ${nothing}`);
    return [];
  }
  const problems: string[] = [];
  if (d.refs.length > SITE_DIRECTION_REFS_MAX) problems.push(`direction.refs has ${d.refs.length} entries; at most ${SITE_DIRECTION_REFS_MAX}`);
  const members = d.refs.flatMap(membersOf), seen = new Set<string>(), dupRefs = new Set<string>();
  for (const id of members) (seen.has(id) ? dupRefs : seen).add(id);
  if (dupRefs.size) problems.push(`direction.refs names ${[...dupRefs].join(", ")} more than once; every refs[].itemId and sequence member must be unique`);
  const selected = new Set(sel.ids), outside = [...new Set(members.filter((id) => !selected.has(id)))];
  if (sel.fromCanvas) { if (outside.length && d.refs.length <= SITE_DIRECTION_REFS_MAX) problems.push(`direction.refs names ${outside.join(", ")}, not usable here: nothing is selected, so direction may name only finished items on this canvas that this run may use. Leave out the others`); }
  else if (outside.length) problems.push(`direction.refs names ${outside.join(", ")}, not in the selection; only items from get_selection count for direction. The selection was fixed when the message was sent. Ask the person to select the item and send again, or build without it and say so`);
  const stills = new Set(sel.refs.filter((r) => r.kind === "image").map((r) => r.id));
  for (const r of d.refs) {
    if (r.sequence) {
      if (r.sequence[0] !== r.itemId) problems.push(`direction.refs (${r.itemId}).sequence must start with its itemId (the first still); it starts with ${r.sequence[0]}`);
      const notStill = [...new Set(r.sequence.filter((id) => selected.has(id) && !stills.has(id)))];
      if (notStill.length) problems.push(`direction.refs (${r.itemId}).sequence holds ${notStill.join(", ")}, not a still image; a sequence holds only ${sel.fromCanvas ? "" : "selected "}images`);
    }
    if (r.skip !== undefined) { const len = r.skip.trim().length; if (len < 1 || len > SITE_DIRECTION_SKIP_MAX) problems.push(`direction.refs (${r.itemId}).skip is ${len} characters; needs 1 to ${SITE_DIRECTION_SKIP_MAX}`); }
  }
  const missing = sel.refs.filter((r) => !seen.has(r.id)).map((r) => r.id);
  if (missing.length) problems.push(`direction.refs leaves out the selected references ${missing.join(", ")}; account for each (takes, or skip with a reason)`);
  for (const k of ["display", "body"] as const) { const len = d.typePair[k].trim().length; if (len > SITE_DIRECTION_TYPE_MAX) problems.push(`direction.typePair.${k} is ${len} characters; at most ${SITE_DIRECTION_TYPE_MAX}`); }
  const palette = d.refs.filter((r) => r.takes?.includes("palette"));
  if (palette.length > 1) problems.push(`direction.refs: at most one ref takes palette (${palette.map((r) => r.itemId).join(", ")}); ${palette.length} took palette`);
  if ((d.palette.source === "derived" || d.palette.source === "exact") && !d.palette.from) problems.push(`direction.palette.from is required for source "${d.palette.source}": the ref whose takes holds palette`);
  if (d.palette.from !== undefined && d.refs.some((r) => r.sequence?.slice(1).includes(d.palette.from!))) problems.push(`direction.palette.from (${d.palette.from}) is inside a sequence; only its first still (its itemId) may be palette.from`);
  else if (d.palette.from !== undefined && palette[0]?.itemId !== d.palette.from) problems.push(`direction.palette.from (${d.palette.from}) must name the ref whose takes holds palette`);
  const keys = input.pages.flatMap((p) => p.sections.map((s) => s.key));
  if (keys.some((k) => k === undefined)) problems.push("direction.sections: give every section a key");
  else {
    const named = d.sections.map((s) => s.key), dup = named.filter((k, i) => named.indexOf(k) !== i), absent = keys.filter((k) => !named.includes(k!)), extra = named.filter((k) => !keys.includes(k));
    if (dup.length || absent.length || extra.length)
      problems.push(`direction.sections must name every section key once${absent.length ? `; missing ${absent.join(", ")}` : ""}${extra.length ? `; not a section: ${extra.join(", ")}` : ""}${dup.length ? `; twice: ${[...new Set(dup)].join(", ")}` : ""}`);
  }
  for (const s of d.sections) { const len = s.pattern.trim().length; if (len < 1 || len > SITE_DIRECTION_PATTERN_MAX) problems.push(`direction.sections (${s.key}).pattern is ${len} characters; at most ${SITE_DIRECTION_PATTERN_MAX}`); }
  const need = Math.min(SITE_DIRECTION_PATTERNS_MIN, keys.length), patterns = new Set(d.sections.map((s) => s.pattern.trim().toLowerCase())).size;
  if (patterns < need) problems.push(`direction.sections: use at least ${need} different patterns (${patterns} now)`);
  if (problems.length) throw new ToolError(`${problems.join(". ")}. ${nothing}`);
  const visual = d.refs.filter((r) => membersOf(r).some((id) => sel.refs.some((s) => s.id === id)));
  return visual.length && visual.every((r) => r.skip !== undefined) ? [`every ${sel.fromCanvas ? "" : "selected "}reference was skipped: ${visual.map((r) => r.skip!.trim()).join("; ")}`.slice(0, 300)] : [];
}
const CANVAS_REFS_MIN = 4, CANVAS_REFS_VIEWED = 6, CANVAS_REFS_CALLS_LEFT = 6;
/**
 * A new page made without looking at the canvas references this run was given (config.references, set by the chat only for
 * such a page), or mostly from other pictures, is refused once, with what is missing. The next call goes through: the user
 * may have asked for other pictures. Too few calls left to act on it, and it is not refused at all.
 */
function checkCanvasReferences(ctx: ToolContext, input: AgentToolInput<"build_site">): void {
  const refs = new Set(ctx.config.references ?? []);
  if (ctx.budget.referencesChecked || refs.size < CANVAS_REFS_MIN || (ctx.budget.callsLeft ?? Infinity) < CANVAS_REFS_CALLS_LEFT) return;
  ctx.budget.referencesChecked = true;
  const html = [...input.pages.flatMap((p) => p.sections.map((s) => s.html)), input.header?.html ?? "", input.footer?.html ?? ""].join("\n");
  const used = new Set(Array.from(html.matchAll(/=\s*["']?\s*stash:([A-Za-z0-9_:.-]{1,200})/g), (m) => m[1]!)), others = [...used].filter((id) => !refs.has(id)).length;
  const canView = (!ctx.config.tools || ctx.config.tools.has("view_items")) && (ctx.budget.views ?? 0) < MAX_VIEW_CALLS, viewed = [...refs].filter((id) => ctx.budget.seen?.has(id)).length;
  const problems = [
    ...(canView && viewed < Math.min(CANVAS_REFS_VIEWED, refs.size) ? [`you looked at ${viewed} of them`] : []),
    ...(others * 2 > used.size ? [`${others} of the ${used.size} library items on this page are not among them`] : []),
  ];
  if (!problems.length) return;
  throw new ToolError(`the user's canvas gives ${refs.size} references for this page, and ${problems.join(", and ")}. ${canView ? "Look at a spread of them with view_items (inspiration `items` and `more` list them), take" : "Take"} the look and pictures from them, then build. If the user asked for something else, call again and say in your reply what you used instead of their references. Nothing was built.`);
}
async function copyWarnings(ctx: ToolContext, makeId: string, rev: number, refs: readonly Reference[]): Promise<string[]> {
  const candidates = refs.filter((r) => !EXACT_PALETTE_KINDS.includes(r.kind) && paletteCopies(r.colors, r.colors).length);
  if (!candidates.length) return [];
  let read: SiteReadThemed;
  try { read = await api(ctx, `/makes/${makeId}/site?view=read`, SiteReadThemedSchema); } catch { return ["palette copy check skipped: the site's theme could not be read"]; }
  if (read.makeId !== makeId || read.rev !== rev) return ["palette copy check skipped: the site changed"];
  const { theme } = read, palette = theme.palette.filter((_, i) => !theme.translucentPalette?.includes(i));
  const copied = paletteCopyWarnings([...palette, ...theme.colors.filter((c) => !c.translucent).map((c) => c.rgb)], candidates);
  return theme.truncated ? [...copied, "palette copy check incomplete: the site's theme was cut to fit"] : copied;
}

export const handlers: Pick<ToolHandlers, Names> = {
  async build_site(ctx, input) {
    canvasOf(ctx);
    const sel = await directionItems(ctx, input), directionWarnings = checkDirection(input, sel);
    checkCanvasReferences(ctx, input);
    takeMakerBudget(ctx, "siteBuilds");
    let frame: ReturnType<typeof siteFrame> | undefined, makeId: string, makeCreated = false, expectRev: number | undefined;
    // Each write goes to the copy current at that moment, taken after every wait (retake): another call's refused write
    // can make the peer reload its copy while this one waits on the web API, and a write to the dropped copy never
    // reaches the canvas. `doc` is the copy this call last wrote to or checked.
    let doc = canvasOf(ctx).doc;
    const take = async () => (doc = await retake(ctx, doc, []));
    // What a failed build leaves, said on the canvas as the sync server holds it now: the frame it made goes unless it
    // links another make, someone else changed it or it cannot be taken back (takeBack); a make it made is left behind,
    // since a run's cleanup never deletes a make (makeLeft).
    const undo = async (): Promise<string[]> => {
      refundMakerBudget(ctx, "siteBuilds");
      if (!frame?.created && !makeCreated) return [];
      const written = await currentCanvas(ctx).catch(() => null);
      if (!written) {
        return [...(frame?.created ? [`frame ${frame.id} may still be on the canvas: the canvas could not be read again`] : []),
          ...(makeCreated ? [`make ${makeId} was left behind: the canvas could not be read again, so a frame may link it`] : [])];
      }
      const { removed, left } = frame?.created ? takeBack(ctx, written, [frame.id], makeId ?? null) : { removed: [], left: [] };
      const synced = frame?.created ? await flushOk(ctx, written) : true;
      if (frame?.created && !left.length && synced) refundMakerBudget(ctx, "nodes");
      if (removed.length && !synced) left.push(unconfirmedRemoval(removed, "frame"));
      if (makeCreated) left.push(makeLeft(written, makeId, synced));
      return left;
    };
    const fail = async (e: unknown): Promise<never> => { const left = await undo(); throw left.length ? cleanupLeft(e, "The site could not be built.", ...left) : e; };
    try {
      const { canvasId } = canvasOf(ctx), start = ctx.config.context.siteStart;
      doc = await currentCanvas(ctx);
      frame = siteFrame(ctx, input);
      if (!frame.makeId) {
        const { data, status } = await apiWithStatus(ctx, "/makes", MakeResponseSchema, { canvasId, frameId: frame.id, makeType: "site", title: input.title });
        makeId = data.make.id; makeCreated = status === 201;
        if (!makeCreated && data.make.rev > 0) throw new ToolError(`The frame has a site now (rev ${data.make.rev}). ${START_AGAIN}`);
        expectRev = 0;
      } else {
        makeId = frame.makeId;
        const state = await api(ctx, `/makes/${makeId}/site`, SiteStateSchema);
        if (state.canvasId !== canvasId || state.frameId !== frame.id) throw new ToolError(`make ${makeId} does not belong to frame ${frame.id}`);
        if (start && state.rev > 0) throw new ToolError(`The frame this site was started from has a site now. ${START_AGAIN}`);
        expectRev = start ? 0 : state.rev;
      }
    } catch (e) { return fail(e); }
    const link = async () => {
      await take();
      const now = getFrame(doc, frame!.id);
      if (!now) throw new Error("gone");
      if (isSitePageView(now)) throw new BecamePageView(`the site was built (make ${makeId}) but frame ${frame!.id} became a page view meanwhile; ${sitePageViewRefusal(now)}`);
      if (now.makeId === makeId) return;
      if (now.makeId) throw new LinkTaken(now.makeId);
      try { runWithCanvasCap(ctx, doc, (t) => setFrameMake(t, frame!.id, makeId, origin(ctx))); } catch (e) { throw e instanceof ToolError ? new LinkTooLarge(e.message) : e; }
      await ctx.flush?.(doc);
    };
    const unlinkable = async (why: string, rev: number): Promise<ToolError> => {
      // taken back on the canvas as the sync server holds it now: a frame a person linked to another make or changed
      // meanwhile stays (takeBack)
      const now = await currentCanvas(ctx).catch(() => doc), { removed, left } = frame!.created ? takeBack(ctx, now, [frame!.id], makeId) : { removed: [], left: [] }, synced = await flushOk(ctx, now);
      if (frame!.created && !left.length && synced) refundMakerBudget(ctx, "nodes");
      const frameNote = left.length ? left.join("; ") : !frame!.created ? `frame ${frame!.id} was left as it was` : removed.length ? `frame ${frame!.id} was removed` : `frame ${frame!.id} is gone from the canvas`;
      return new ToolError(`${why}. The site was built but linking it to frame ${frame!.id} would pass the canvas size limit: ${frameNote}, and make ${makeId} (rev ${rev}) was kept with no frame linking it${synced ? "" : " (the sync did not answer)"}.`);
    };
    const spec = { title: input.title, lang: "en", palette: input.palette ?? [], fontItemIds: input.fontItemIds ?? [], pages: input.pages, mode: input.mode ?? siteModeOf(input.pages), ...(input.header ? { header: input.header } : {}), ...(input.footer ? { footer: input.footer } : {}) };
    // the frame must link, right before the build, the make this call builds: the one it had when this call read it, or
    // none or the one this call made; another link is someone else's change made while this call waited (LinkChanged)
    try { await take(); checkLinks(doc, { [frame.id]: frame.makeId ?? [null, makeId] }); } catch (e) { return fail(e); }
    const now = getFrame(doc, frame.id);
    if (!now || isSitePageView(now)) return fail(new ToolError(now ? `${sitePageViewRefusal(now)}. Nothing was built.` : `frame ${frame.id} is gone from the canvas. Nothing was built.`));
    if (now.makeId !== makeId) {
      try { probeLink(ctx, doc, frame.id, makeId); } catch (e) { return fail(e instanceof ToolError ? new ToolError(`${e.message}. Nothing was built`) : e); }
    }
    // A build whose answer is lost (the web API went away, or sent something unreadable) may have run: the frame is
    // linked as for a build that ran, and the error names the make, the frame, what the frame links now, and that the
    // build's outcome is unknown, so the next step reads the site before it builds again.
    const unknownBuild = async (e: unknown): Promise<ToolError> => {
      const f = frame!.id, at = expectRev ?? 0, why = (x: unknown) => (x instanceof Error ? x.message : String(x));
      let state: string, linked = false;
      try { await link(); state = `frame ${f} links make ${makeId}`; linked = true; } catch (l) {
        state = l instanceof LinkTaken ? `frame ${f} links make ${l.makeId} now, which it keeps, so it does not link make ${makeId}`
          : l instanceof LinkTooLarge ? `frame ${f} does not link make ${makeId}: the link would pass the canvas size limit`
          : l instanceof CanvasWriteRefused ? `frame ${f} does not link make ${makeId}: the sync server refused the link (${l.message})`
          : l instanceof BecamePageView ? `frame ${f} became a page view of a site meanwhile, so it does not link make ${makeId}`
          : l instanceof Error && l.message === "gone" ? `frame ${f} is gone from the canvas, so it does not link make ${makeId}`
          : `whether frame ${f} links make ${makeId} is unknown (${why(l)})`;
      }
      return new ToolError(`the build of make ${makeId} at rev ${at} got no answer (${why(e)}), so whether the site was built is unknown; ${state}. Read the site${linked ? ` (read_site on frame ${f})` : ""} before building again: a rev above ${at} means a build ran`, { cause: e });
    };
    let out;
    try { out = await api(ctx, `/makes/${makeId}/site/build`, SiteWriteResponseSchema, { source: "spec", spec, ...(expectRev === undefined ? {} : { expectRev }) }); }
    catch (e) {
      if (!(e instanceof SiteRefusal)) throw await unknownBuild(e);
      return fail(e);
    }
    try { await link(); } catch (e) {
      if (e instanceof CanvasWriteRefused) throw new ToolError(`the site was built (make ${makeId}, rev ${out.version.rev}) but its link to frame ${frame.id} is not on the canvas: ${e.message}`);
      if (e instanceof ToolError) throw e;
      if (e instanceof LinkTooLarge) throw await unlinkable(e.message, out.version.rev);
      if (e instanceof LinkTaken) throw new ToolError(`the site was built (make ${makeId}, rev ${out.version.rev}) but another site was linked to frame ${frame.id} meanwhile (make ${e.makeId}); the frame keeps that one`);
      throw new ToolError(`the site was built (make ${makeId}, rev ${out.version.rev}) but frame ${frame.id} is gone from the canvas`);
    }
    await forgetAddedFrame(ctx, frame.id);
    // The site is built and linked by now, so trouble with the look or the other screens is a warning, not a failure.
    let screens: ShownApp = {}, screenWarnings: string[] = [];
    try { await take(); const placed = showApp(ctx, doc, frame.id, makeId, !!input.app, pagesOf(out.state)); if (placed.screenFrameIds) await ctx.flush?.(doc); screens = placed; }
    catch (e) { screenWarnings = [`the app is built, but not every screen shows on the canvas (${e instanceof Error ? e.message : String(e)}); tell the user`]; }
    const source = input.direction?.palette.source, copied = source === "exact" || source === "given" ? [] : await copyWarnings(ctx, makeId, out.version.rev, sel.refs);
    return untrusted({
      makeId, sitePageHref: `/makes/site/${makeId}`, frameId: frame.id, frameCreated: frame.created, ...siteReview(ctx, frame.id, makeId), rev: out.version.rev,
      ...screens,
      pages: pagesOf(out.state).map((p, i) => ({ ...p, preview: `/makes/site/${makeId}/${out.version.rev}/${out.version.pages[i]?.file ?? `${p.path}.html`}` })),
      warnings: [...out.version.warnings, ...screenWarnings, ...directionWarnings, ...copied], ...(input.app || getFrame(doc, frame.id)?.device === "iphone" ? screenProblems(input.pages.map((p, i) => ({ path: (out.state.pages.length === input.pages.length ? out.state.pages[i]?.path : undefined) ?? p.path, html: p.sections.map((s) => s.html).join("\n") }))) : {}), note: out.version.note, ...(input.direction ? { direction: input.direction } : {}),
    });
  },
  async edit_site(ctx, input) {
    takeMakerBudget(ctx, "siteEdits");
    await ownSiteMake(ctx, input.makeId, "Edit a site whose frame you made or the user selected.");
    const out = await api(ctx, `/makes/${input.makeId}/site/edit`, SiteWriteResponseSchema, { rev: input.rev, edits: input.edits });
    return untrusted({ makeId: input.makeId, rev: out.version.rev, note: out.version.note, warnings: out.version.warnings });
  },
  async rebuild_site_section(ctx, input) {
    takeMakerBudget(ctx, "siteEdits");
    await ownSiteMake(ctx, input.makeId, "Rebuild a section of a site whose frame you made or the user selected.");
    const out = await api(ctx, `/makes/${input.makeId}/site/section`, SiteWriteResponseSchema, { rev: input.rev, key: input.key, html: input.html, ...(input.name ? { name: input.name } : {}) });
    return untrusted({ ...siteReview(ctx, out.state.frameId, input.makeId), makeId: input.makeId, rev: out.version.rev, note: out.version.note, warnings: out.version.warnings });
  },
  async duplicate_site(ctx, input) {
    const { doc, canvasId } = canvasOf(ctx), nothing = "Nothing was copied.", src = getFrame(doc, input.frameId);
    if (!src) throw new ToolError(`frame ${input.frameId} is not on this canvas. ${nothing}`);
    if (src.makeType !== "site") throw new ToolError(`frame ${src.id} is a ${src.makeType} frame, not a site frame. ${nothing}`);
    if (isSitePageView(src)) throw new ToolError(`${sitePageViewRefusal(src)}. ${nothing}`);
    const why = siteEditRefusal(ctx, doc, src.id);
    if (why) throw new ToolError(`${why}. Copy a site whose frame you made or the user selected. ${nothing}`);
    if (!boundSiteMake(ctx, src.id)) throw new ToolError(`frame ${src.id} has no site yet; build it first. ${nothing}`);
    const site = await selectedSite(ctx, src.id);
    if (!site) throw new ToolError(`the site of frame ${src.id} could not be read. ${nothing}`);
    if (site.rev < 1) throw new ToolError(`the site of frame ${src.id} has no built version yet; build it first. ${nothing}`);
    takeMakerBudget(ctx, "siteBuilds");
    try { takeMakerBudget(ctx, "nodes"); } catch (e) { refundMakerBudget(ctx, "siteBuilds"); throw e; }
    const refund = () => (refundMakerBudget(ctx, "siteBuilds"), refundMakerBudget(ctx, "nodes"));
    let out;
    try { out = await api(ctx, `/makes/${site.makeId}/site/duplicate`, SiteDuplicateResponseSchema, {}); } catch (e) { if (e instanceof SiteRefusal) refund(); throw e; }
    const copyId = out.state.makeId, frameId = out.state.frameId;
    if (copyId === site.makeId || out.state.canvasId !== canvasId || !SERVER_FRAME_ID.test(frameId))
      throw new ToolError(`the copy answer did not match the request (make ${copyId}, frame ${frameId}); whether a copy was made is uncertain, and nothing was placed or deleted.`);
    // a run's cleanup never deletes a make (makeLeft): the copy stays, named, and only the frame it did not place is refunded
    const drop = async (msg: string): Promise<never> => {
      refundMakerBudget(ctx, "nodes");
      throw new ToolError(`${msg} Cleanup was not complete: site make ${copyId} was copied and left behind with no frame linking it.`);
    };
    if (input.title) {
      const saved = await ctx.api(`/makes/${copyId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: input.title }) }).catch(() => null);
      if (!saved?.ok) return drop("The copy could not be named.");
    }
    // placed on the copy current now: another call's refused write can make the peer reload its copy while this waits
    let cur: typeof doc;
    try { cur = await currentCanvas(ctx); } catch { return drop("the canvas could not be read again after the copy was made."); }
    const now = getFrame(cur, src.id);
    if (!now || boundSiteMake(ctx, src.id) !== site.makeId) return drop(`frame ${src.id} changed while its site was copied.`);
    const at = findFreeCentre(cur, { near: { x: now.left + now.width + FRAME_DUPLICATE_GAP, y: now.top }, width: now.width, height: now.height, gap: FRAME_DUPLICATE_GAP, labels: "frame" });
    try { createFrame(cur, { id: frameId, makeType: "site", presetId: now.presetId, width: now.width, height: now.height, name: input.title ?? `${now.name} copy`.slice(0, 200), background: now.background, x: at.x, y: at.y, makeId: copyId, device: now.device }, origin(ctx)); } catch { return drop("the copy could not be placed on the canvas."); }
    try { await ctx.flush?.(cur); } catch { throw new ToolError(`frame ${frameId} with site make ${copyId} was placed, but the canvas did not confirm it was saved; check the canvas before copying again.`); }
    let screens: ShownApp = {}, warnings: string[] = [];
    try { const placed = showApp(ctx, cur, frameId, copyId, false, pagesOf(out.state)); if (placed.screenFrameIds) await ctx.flush?.(cur); screens = placed; }
    catch (e) { warnings = [`the app is copied, but not every screen shows on the canvas (${e instanceof Error ? e.message : String(e)}); tell the user`]; }
    return untrusted({ ...screens, ...(warnings.length ? { warnings } : {}), frameId, makeId: copyId, sitePageHref: `/makes/site/${copyId}`, rev: out.version.rev, ...siteReview(ctx, frameId, copyId), sourceFrameId: src.id, sourceMakeId: site.makeId, sourceRev: out.sourceRev });
  },
  async read_site(ctx, input) {
    if (input.section !== undefined && input.page === undefined) throw new ToolError("a section filter needs its page: pass page as well");
    if (input.stashId !== undefined && input.page === undefined) throw new ToolError("a stashId filter needs its page: pass page as well");
    if (input.section !== undefined && input.stashId !== undefined) throw new ToolError("narrow a read with section or stashId, not both");
    let cause: unknown; // the read that failed, for its code and status
    const failed = (e: unknown) => { cause = e; }, readsPeers = !!ctx.config.seat || isOutsideAgent(ctx);
    const own = await selectedSite(ctx, input.frameId, failed), site = own ?? (readsPeers ? await readableSite(ctx, input.frameId, failed) : null);
    if (!site) throw siteRefusal(ctx, input.frameId, "Nothing was read", !readsPeers, cause);
    const bound = () => (own ? boundSiteMake(ctx, input.frameId) : readableSiteMake(ctx, input.frameId));
    const q = new URLSearchParams({ view: "read", ...(input.page ? { page: input.page } : {}), ...(input.section ? { section: input.section } : {}), ...(input.stashId ? { stashId: input.stashId } : {}) });
    let read: SiteReadThemed;
    try { read = await api(ctx, `/makes/${site.makeId}/site?${q}`, SiteReadThemedSchema); } catch (e) {
      if (e instanceof SiteRefusal && own && boundSiteMake(ctx, input.frameId) === site.makeId) throw new ToolError(`read_site: ${e.message}`, { cause: e });
      throw new ToolError(`the site of frame ${input.frameId} could not be read. Nothing was read.`, { cause: e });
    }
    if (read.makeId !== site.makeId || bound() !== site.makeId) throw new ToolError(`the site of frame ${input.frameId} changed while it was read. Nothing was read.`);
    return cappedRead(read, input.stashId !== undefined);
  },
  async change_site(ctx, input) {
    takeMakerBudget(ctx, "siteEdits");
    let cause: unknown;
    const site = await selectedSite(ctx, input.frameId, (e) => { cause = e; });
    if (!site) throw siteRefusal(ctx, input.frameId, "Nothing was changed", true, cause);
    const { ops, problems } = expandRowOps(input.ops, new Set(site.pages.map((p) => p.path)));
    const body = { expectRev: input.expectRev, ops }, bytes = Buffer.byteLength(JSON.stringify(body));
    if (problems.length) {
      if (bytes > SITE_CHANGE_BODY_MAX) problems.push(`the expanded change is ${bytes} bytes; at most ${SITE_CHANGE_BODY_MAX} (1 MiB)`);
      throw new ToolError(`change_site refused, nothing was changed: ${problems.join("; ")}.`);
    }
    if (bytes > SITE_CHANGE_BODY_MAX) throw new ToolError(`the change is ${bytes} bytes; one change_site call takes at most ${SITE_CHANGE_BODY_MAX} bytes (1 MiB). Nothing was changed.`);
    if (boundSiteMake(ctx, input.frameId) !== site.makeId) throw siteRefusal(ctx, input.frameId, "Nothing was changed", true);
    const out = await api(ctx, `/makes/${site.makeId}/site/change`, SiteWriteResponseSchema, body);
    const copied = !out.unchanged && input.ops.some((o) => o.op === "palette")
      ? await selectedReferences(ctx).then((sel) => copyWarnings(ctx, site.makeId, out.version.rev, sel.refs), () => ["palette copy check skipped: a selected item could not be read"]) : [];
    return untrusted({ ...(out.unchanged ? viewBalance(ctx) : siteReview(ctx, input.frameId, site.makeId)), makeId: site.makeId, rev: out.version.rev, note: out.version.note, warnings: [...out.version.warnings, ...copied], ...(out.unchanged ? { unchanged: true } : {}),
      ...(ctx.canvas && getFrame(ctx.canvas, input.frameId)?.device === "iphone" ? screenProblems(changedScreens(ops, site.pages)) : {}) });
  },
};

function expandRowOps(ops: readonly SiteAgentWriteOp[], pages: ReadonlySet<string>): { ops: SiteWriteOp[]; problems: string[] } {
  const problems: string[] = [];
  const out = ops.map((op, i): SiteWriteOp => {
    if ((op.op !== "section" && op.op !== "insert") || op.rows === undefined) return op as SiteWriteOp;
    const { rows, ...rest } = op, where = `operation ${i} rows`;
    const x = expandSiteRows(rows, { idBase: op.op === "section" ? op.key : (op.label ?? op.name ?? "rows"), pages, where });
    problems.push(...x.problems);
    if (x.html.length > SITE_SECTION_HTML_MAX) problems.push(`${where}: expands to ${x.html.length} characters; at most ${SITE_SECTION_HTML_MAX} per section (split the entries over two sections, or use shorter classes)`);
    return { ...rest, html: x.html } as SiteWriteOp;
  });
  return { ops: out, problems };
}
/**
 * Why a site tool may not use this frame: the one cause that holds, in the order siteMakeOf checks. A failed read keeps
 * its own code and status. Only an ownership refusal speaks of ownership, and only where the call needs it.
 */
function siteRefusal(ctx: ToolContext, frameId: string, nothing: string, checkEdit: boolean, cause?: unknown): ToolError {
  const has = (tool: string) => !ctx.config.tools || ctx.config.tools.has(tool);
  const refuse = (why: string, code?: string) => new ToolError(`${why}. ${nothing}.`, { failure: { code } });
  if (cause !== undefined) return new ToolError(`the site of ${ctx.canvas && getFrame(ctx.canvas, frameId) ? `frame ${frameId}` : "that frame"} could not be read. ${nothing}.`, { cause });
  if (ctx.config.mode === "google" || ctx.config.scope.type !== "canvas" || !ctx.canvas) return refuse("this run has no canvas whose sites it can use", "refused");
  const f = getFrame(ctx.canvas, frameId);
  if (!f || f.id !== frameId) return refuse(`that frame is not on this canvas${has("get_canvas") ? "; get_canvas lists the frames" : ""}`, "frame_not_found"); // the id is the caller's text, so it is not repeated
  const frame = `frame ${frameId}`;
  if (isSitePageView(f)) return refuse(`${frame} is a page view; use the site's own frame`, "wrong_node_type");
  if (f.makeType !== "site") return refuse(`${frame} is not a site frame`, "wrong_node_type");
  const noEdit = siteEditRefusal(ctx, ctx.canvas, frameId), why = checkEdit ? noEdit : null;
  if (!f.makeId) return refuse(`${frame} has no site yet${noEdit ? `, and you cannot build one there: ${noEdit}` : has("build_site") && (ctx.budget.maker?.siteBuilds ?? 0) < MAKER_RUN_CAPS.siteBuilds ? "; build_site makes one" : ""}`, "not_built");
  if (!MakeIdSchema.safeParse(f.makeId).success) return refuse(`the site link of ${frame} is broken; use another frame, or tell the person`, "refused");
  if (why) return refuse(`${frame} is not the unlocked own frame of a built site you made or the user selected: ${why}`);
  return refuse(`${frame} and its site do not match, or the link between them changed during this call`, "stale_read");
}
export function cappedRead(read: SiteReadThemed, exact = false): string {
  type Rec = { kind: "page"; i: number } | { kind: "frag"; f: number } | { kind: "el"; f: number; e: number };
  const pageRecs: Rec[] = read.pages.map((_, i) => ({ kind: "page", i }));
  const fragRecs: Rec[] = read.fragments.flatMap((frag, f): Rec[] => [{ kind: "frag", f }, ...frag.elements.map((_, e): Rec => ({ kind: "el", f, e }))]);
  const recs = exact ? [...fragRecs, ...pageRecs] : [...pageRecs, ...fragRecs];
  const shown = (k: number): string => {
    const pages: SiteReadThemed["pages"] = [], fragments: SiteReadFragment[] = [];
    let lastF = -1;
    for (const r of recs.slice(0, k)) {
      if (r.kind === "page") pages.push(read.pages[r.i]!);
      else if (r.kind === "frag") { fragments.push({ ...read.fragments[r.f]!, elements: [] }); lastF = r.f; }
      else fragments[fragments.length - 1]!.elements.push(read.fragments[r.f]!.elements[r.e]!);
    }
    const truncated = k < recs.length || !!read.truncated, last = fragments[fragments.length - 1];
    if (k < recs.length && last && last.elements.length < read.fragments[lastF]!.elements.length) last.incomplete = true;
    const shownEls = fragments.reduce((n, x) => n + x.elements.length, 0), allEls = read.total?.elements ?? read.fragments.reduce((n, x) => n + x.elements.length, 0), allFrags = read.total?.fragments ?? read.fragments.length;
    return untrusted({
      makeId: read.makeId, rev: read.rev, title: read.title, truncated,
      ...(truncated ? { note: `Cut at the ${SITE_READ_MAX_BYTES}-byte read limit: ${shownEls} of ${allEls} elements and ${fragments.length} of ${allFrags} fragments shown. Before acting, read again narrowed to one page (and one section, @header or @footer, or one stashId); never guess an address you did not read.` } : {}),
      pages, fragments, theme: read.theme,
    });
  };
  const fits = (k: number) => Buffer.byteLength(shown(k)) <= SITE_READ_MAX_BYTES;
  if (fits(recs.length)) return shown(recs.length);
  let lo = 0, hi = recs.length - 1;
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (fits(mid)) lo = mid; else hi = mid - 1; }
  return shown(lo);
}
function pagesOf(state: SiteState) {
  const trusted = specDescribesPages(state);
  return state.pages.map((p) => { const spec = trusted ? state.spec?.pages.find((s) => s.path === p.path) : undefined; return { path: p.path, title: p.title, sections: spec ? spec.sections.map((s) => ({ key: s.key ?? null, name: s.name })) : null }; });
}
function specDescribesPages(state: SiteState): boolean {
  let rev: number | null = state.rev;
  for (let steps = 0; rev !== null && steps <= state.versions.length; steps++) {
    const v = state.versions.find((x) => x.rev === rev);
    if (!v) return false;
    if (v.kind === "build") return true;
    if (v.copiedFrom) return v.specSync === true;
    if (v.kind === "restore") { if (v.warnings.some((w) => (SITE_SPEC_KEPT_WARNINGS as readonly string[]).includes(w))) return false; rev = v.fromRev; }
    else rev = rev - 1;
  }
  return false;
}
function siteMakeOf(ctx: ToolContext, frameId: string, checkEdit: boolean): string | null {
  if (ctx.config.mode === "google" || ctx.config.scope.type !== "canvas" || !ctx.canvas) return null;
  const f = getFrame(ctx.canvas, frameId);
  if (!f || f.id !== frameId || f.makeType !== "site" || isSitePageView(f) || !MakeIdSchema.safeParse(f.makeId).success) return null;
  return checkEdit && siteEditRefusal(ctx, ctx.canvas, frameId) ? null : f.makeId!;
}
/** Whether this run built what the frame shows: a site's or app's own frame, or one of the app's screens. */
export function builtHere(ctx: ToolContext, frameId: string): boolean {
  const built = ctx.budget.reviewSites, own = built?.get(frameId);
  if (own) return boundSiteMake(ctx, frameId) === own;
  const f = ctx.canvas ? getFrame(ctx.canvas, frameId) : null;
  if (!built || !f || !isSitePageView(f) || f.device !== "iphone") return false;
  return [...built].some(([owner, makeId]) => makeId === f.makeId && boundSiteMake(ctx, owner) === makeId);
}
export const boundSiteMake = (ctx: ToolContext, frameId: string) => siteMakeOf(ctx, frameId, true);
const readableSiteMake = (ctx: ToolContext, frameId: string) => siteMakeOf(ctx, frameId, false);
async function verifiedSite(ctx: ToolContext, frameId: string, checkEdit: boolean, failed?: (e: unknown) => void): Promise<SiteState | null> {
  const makeId = siteMakeOf(ctx, frameId, checkEdit);
  if (!makeId || ctx.config.scope.type !== "canvas") return null;
  let state: SiteState;
  try { state = await api(ctx, `/makes/${makeId}/site`, SiteStateSchema); } catch (e) { failed?.(e); return null; }
  return state.makeId === makeId && state.canvasId === ctx.config.scope.canvasId && state.frameId === frameId && siteMakeOf(ctx, frameId, checkEdit) === makeId ? state : null;
}
const readableSite = async (ctx: ToolContext, frameId: string, failed?: (e: unknown) => void) => { const s = await verifiedSite(ctx, frameId, false, failed); return s ? { makeId: s.makeId } : null; };
export const selectedSite = async (ctx: ToolContext, frameId: string, failed?: (e: unknown) => void) => { const s = await verifiedSite(ctx, frameId, true, failed); return s ? { makeId: s.makeId, rev: s.rev, pages: pagesOf(s) } : null; };
export async function selectedPageView(ctx: ToolContext, frameId: string): Promise<{ makeId: string; pageView: { path: string; ownerFrameId: string } } | null> {
  if (ctx.config.mode === "google" || ctx.config.scope.type !== "canvas" || !ctx.canvas) return null;
  const canvasId = ctx.config.scope.canvasId, view = getFrame(ctx.canvas, frameId);
  if (!view || !isSitePageView(view) || !MakeIdSchema.safeParse(view.makeId).success) return null;
  const makeId = view.makeId!;
  let state: SiteState;
  try { state = await api(ctx, `/makes/${makeId}/site`, SiteStateSchema); } catch { return null; }
  const out = { makeId, pageView: { path: view.sitePage!, ownerFrameId: state.frameId } }, page = state.pages.find((p) => p.path === view.sitePage);
  return state.makeId === makeId && state.canvasId === canvasId && state.rev >= 1 && page && page.file === `${page.path}.html` && pageViewHolds(ctx, frameId, out) ? out : null;
}
export function pageViewHolds(ctx: ToolContext, frameId: string, v: { makeId: string; pageView: { path: string; ownerFrameId: string } }): boolean {
  if (ctx.config.mode === "google" || !ctx.canvas) return false;
  const view = getFrame(ctx.canvas, frameId), owner = getFrame(ctx.canvas, v.pageView.ownerFrameId);
  return !!view && isSitePageView(view) && view.makeId === v.makeId && view.sitePage === v.pageView.path && !!owner && owner.makeType === "site" && !isSitePageView(owner) && owner.makeId === v.makeId;
}
export const siteModeOf = (pages: readonly { sections: readonly { html: string }[] }[]): "static" | "scroll" =>
  pages.some((p) => p.sections.some((s) => /<[a-z][^>]*\sdata-sc-[a-z-]+[\s=>/]/i.test(s.html))) ? "scroll" : "static";

export const descriptions: Record<Names, string> = {
  build_site: `Tailwind HTML sections, no scripts or handlers. Media stash:<itemId>#<part>. Video src: stash:<itemId> with no part. #cover and image slots give the poster. One page unless asked, at most six. Home page is "index", paths short lower-case words. Use a site-unique key per section (from plan), returned as pages[].sections[].key. Shared header (<nav> links to every page by path) and footer as {html} once. Only id="anchor-<word>" on stable section containers, href="#anchor-<word>" or "programs#anchor-<word>". No form tags, never replace a form with a mailto: link, never invent an email address. Draw <div role="group" aria-label="<purpose> (form preview, not connected)"> with <p>Form preview: not connected yet.</p>, each field a <span> label and <div> box with <span> hint (no brackets), and one <button>. Header brand + nav: "flex flex-wrap items-center justify-between gap-x-6 gap-y-2", nav class "flex flex-wrap gap-x-4 gap-y-1" (over five links: "overflow-x-auto whitespace-nowrap"). Nav never hidden at base width. Use your or selected site frameId. With context.siteStart omit frameId to build only into that frame. With neither it creates a site frame. A phone app: app:true, one page per screen, no header or footer. Every screen then shows on the canvas as an iPhone; screenFrameIds lists them, home first, for view_frame (three per call). Selected items need direction (not font-family, motion, recipe, prompt, editing-tactic): refs (at most ${SITE_DIRECTION_REFS_MAX}), one per selected reference {itemId, takes:[palette|type|layout|imagery|mood]|skip:"why" (<= ${SITE_DIRECTION_SKIP_MAX} chars)}, naming only selected items, or with none selected items on this canvas (fonts go in typePair, never in refs); at most one entry takes palette, and palette.from, when set, names it; ordered frames from one video (selected stills) are one entry: sequence:[itemId, next frame, ...] (itemId first, at most ${SITE_DIRECTION_SEQUENCE_MAX}) shares its takes or skip, and only the first frame may be palette.from; palette {source:derived|exact|given|default, from: palette ref (derived/exact)}; typePair {display, body} (<= ${SITE_DIRECTION_TYPE_MAX} chars); spacing tight|regular|airy; sections [{key, pattern (<= ${SITE_DIRECTION_PATTERN_MAX} chars)}] each, ${SITE_DIRECTION_PATTERNS_MIN} distinct patterns, or one per section when fewer. Scroll via data-sc-*. Acts: data-sc-act=scrub|pin|pan|flow + data-sc-span=0.5..10 with one child <div data-sc-stage class="sc-stage">; scrubbed video: <img class="sc-stage__poster" src=stash:..> + <video data-sc-scrub src=stash:..>. Inside an act: data-sc-cue="from [to [rampIn [rampOut]]]" (1-4 numbers 0..1; one enters and stays, two enter and leave; rampIn, rampOut: fractions of that window; defaults 0.18 for one, 0.3 each for two) + optional data-sc-rise=0..4, data-sc-kinetic=lines|words|chars, data-sc-reveal=up|down|left|right|iris + optional data-sc-reveal-at="from to" (0..1 of act). Default wipe: cue ramp-in (instant on held hero), else 0..0.5. Rise has no effect with kinetic. Separate layer data-sc-parallax=-2..2 (100px × rate, centered at mid-act), wide rail data-sc-pan=0..10 (0 safe, extra overflow multiples). On act: data-sc-dwell=0..1 slows middle, data-sc-drift=#rrggbb shifts page background. The hero heading and its main action read at load: in the first act their cue starts at 0 (one value, data-sc-cue="0", stays to the end of the pin). Count-up: data-sc-count="from to" (commas ok, e.g. "0 3,500"); outside an act data-sc-count-ms=0..10000, inside an act data-sc-count-at="from to" (0..1, default 0.1 0.55), eased. Linear scrub sync: data-sc-count-linear data-sc-count-at="0 1", act data-sc-clip-map="travel" ties clip to pin without dwell. Reveal anywhere: data-sc-in (no value). Staggered list: <ul data-sc-in data-sc-stagger="60"> (0..2000 ms, no unit); children need nothing. No ticker or marquee (no looping animation); data-sc-act=pan + data-sc-pan moves a row with scroll. No URL attributes. Pass mode "scroll" when the site plan asks for scroll. Removed attribute warnings: fix and retry once.`,
  read_site: "Read a built owner frame you made or the user selected. After rebuild ids change, read again. Returns rev, ordered pages, sections and addressable elements: page, stashId, tag, text (plain text of a text-only element, which a text op can replace; null otherwise), textRuns (mixed text, pass zero-based run to text op), href (page or page.html, optional / or ./ prefix and #fragment, #fragment alone, http(s), mailto:, tel:), alt. Detail only: scroll (all kept data-sc-* names and values, empty string for flags), resolved ({kind,src} using the public relative address or null for missing src on img/video/source), media (stash ref for video/source) and removable:false on an authored root that remove_element refuses (it is listed for its text, classes or attribute only). A listed element can still be refused in context, for example when its removal would empty its section: the error says why. The shared header and footer carry page-specific ids on every page: address them with that page's path. Filters: page (exact path); with page, either section (a key on that page, or @header / @footer) or stashId (one element of that page); never section and stashId together, and never section or stashId without page (refused: pass page as well). Get classes only with section or stashId filters (kept class tokens; classesClipped:true and clipped:true when the list was cut at 1,024 characters, the same in every detail read: a re-read shows no more, so report that limit and never claim a style change you could not see in full) and every image has media (its stash:<itemId>#<part> reference, null when it has none, e.g. a placeholder). A stashId read returns just that element's record with its fragment, even in a long section (pages[].sectionsOmitted counts section summaries left out to keep it, clipped:true marks long text, href or alt cut); an unknown, wrapper or ambiguous id is refused as change_site would refuse it. Page and whole-site reads have no classes. Every read carries theme: palette (the site's palette colours; class names bg-p1, text-p2 … use them), fonts ({itemId, role: display|body|extra} in the order of the fonts op), colors (up to 24 {rgb,count} literal colours used in classes, most used first, shared header and footer counted once; unverified:true marks known-unsafe colours (best effort): never map them) and named (up to 12 named Tailwind colour tokens such as text-white with count and up to 6 places {page, section key, @header, @footer or null}); theme.truncated:true when some were left out. The result is capped at 20,000 bytes: when truncated is true, read again narrowed to a page, section or stashId before acting, and never guess an address you did not read. Read before a structural, copy or style change; it changes nothing and spends no edit unit.",
  change_site: "Pass owner frameId, expectRev from read_site and 1..50 ordered ops: {op:\"scroll\",page,stashId,name:\"data-sc-reveal\",value:null} (allowed data-sc-* only, null removes, string sets, empty for flags), {op:\"text\",page,stashId,text}, {op:\"attr\",page,stashId,name:\"href\"|\"alt\",value}, {op:\"section\",key,html,name?} (replace a section), {op:\"insert\",page,html,name?,label?,position}, {op:\"remove_section\",key}, {op:\"move\",key,position} (same page), {op:\"remove_element\",page,stashId}, and the style ops: {op:\"class\",page,stashId,add?,remove?} (up to 16 Tailwind tokens each, at least one: a size, colour, weight or spacing), {op:\"palette\",colors?,recolor?} (colors: 1..12 #rrggbb, the new palette p1..p12; recolor: 1..24 {from,to} #rrggbb pairs replacing a literal colour in every class, header and footer too; one or both), {op:\"fonts\",itemIds} (1..3 font-family library item ids, in role order display, body, extra; the site's whole font list) and {op:\"media\",page,stashId,src} (swaps the source of one existing <img>, src a stash:<itemId>#<part> reference, never a URL; to add an image or change the layout around it, replace its section with a section op; a media op on anything but an image, or on a scroll stage poster, is refused with bad_value). position is one of {after:key}, {before:key}, {at:\"start\"|\"end\"}, {afterLabel}, {beforeLabel} (an earlier insert's label on the same page). Addresses refer to the rev you read; same HTML rules as build_site. Repeated entries: section and insert take rows, not html (see its schema; at most 300; expanded, a section must fit 40,000 characters and 6,000 nodes, else the call is refused with the numbers). Panel, no script: <button popovertarget=\"anchor-x\"> and <div popover=\"auto\" id=\"anchor-x\"> on one page (Esc closes); a missing or duplicate target is refused. It opens by its button; m-auto needs [position-area:none]. Use a style op instead of a rebuild or section rewrite when only classes, colours, fonts or one image change: it keeps every other byte. Atomic batch: one version or none. Check scroll settings via read_site. Errors with a code end with [code <code>, operation <n>] (operation 2 is the third op); a whole-call refusal has no operation. Stale expectRev (the error names the current rev): read again before retrying. needs_rebuild: the site's files no longer match its stored description: tell the user a rebuild from that description is needed (it drops hand edits); never rebuild for a targeted change. no_effect: the op changes nothing (a token already present or absent, a class that makes no CSS on this site, an unchanged palette list with no effective recolor, a recolor colour not used by any class, or a palette or font list that drops a pN or font slot a class still uses: remove or replace that class in the same batch); fix the op from a fresh read, do not resend it. class_conflict: a token sets the same property at the same variant as one already there (text-6xl beside text-5xl; p-4 with px-6, or text-5xl with md:text-7xl, is fine): remove the competing class in the same op; a recolor that would leave two equal classes on one element (e.g. text-[#111111] and text-[#222222] both mapped to one colour) is refused too: fix that element with a class op in the same call. bad_value: class: a token the sanitizer would not keep; media or fonts: use a valid image or font-family item this run may use, not a section rewrite; recolor: the colour sits where it cannot be rewritten (unverified or not): leave it out; tell the user it stays and a full change is incomplete; too many class changes: tell the user. Never rebuild or silently change part. collision: a second palette or fonts op in one call, or a second class or media op on one element (repeated text/attr ops: last wins): merge them into one. Take media and font ids only from search_library or get_selection. An op on an element a later remove_element deletes is still checked and can refuse. Spends one edit unit per call, refused or not; read_site is free.",
  duplicate_site: "Optional title names the make and frame. Copy a built site into a new site frame beside it, with its own make and its own copy of the current version, for a variant or remix. frameId: the site's own frame (one you made or the user selected). Changes to the copy never touch the original. Refused when the site has no built version.",
  edit_site: "Edit text, links or alt text of a built site by data-stash-id. One new version per call; refused when rev is not current (the error names the current rev).",
  rebuild_site_section: "Replace one section of a built site by its key, on any page (the keys come from build_site's pages[].sections[].key, or from get_selection's site.pages for a selected site frame). Same HTML rules as build_site. Every other section, the shared header and footer, and every other page stay exactly as they are, text edits included. One new version per call; refused when rev is not current, or when an older site uses the key for two sections (then rebuild the whole site).",
};
