/**
 * Maker agent handlers, area "site" (owner: Maker-D). Inputs arrive parsed with the @stash/schema maker
 * schemas. Rules: CONTRACT "Maker layer: agent tools" (own or selected nodes only, untrusted text, per-run caps).
 *
 * build_site: spends one siteBuilds unit, then uses the given site frame (own or selected), the start frame of a start
 * card request (`context.siteStart`, checked against the document: refused when it changed, never built elsewhere), or
 * creates one at a free spot; makes sure the frame has a make (POST /makes: 201 made here, 200 another writer's), and
 * posts the spec to the site build route (a first build sends expectRev 0). The frame is checked again before it is
 * linked. The web route sanitizes the HTML and checks every stash: media ref and font against the run's allowed set.
 * edit_site: spends one siteEdits unit, checks the make belongs to this run's canvas, then posts the edits (409 on a
 * stale rev comes back as a plain error that names the current rev). build_site rollback: any error before the build
 * gives the build back and removes a frame this call made (its node back too); a non-2xx build answer also deletes the
 * draft make this call made when it is still untouched (rev 0), never another writer's; a transport or parse fault after the build POST keeps make and frame (a rev may exist).
 * Under a Connect pairing's canvas cap the frame and its make link are probed together before any POST; a link that no
 * longer fits later removes the frame this call made and keeps the make, named in the error.
 * rebuild_site_section: spends one siteEdits unit, same authority as edit_site, then posts one keyed section's new HTML;
 * the route splices it into the current rev and leaves every other section's bytes alone.
 * read_site (S3b-2b decision 7): no unit spent; the exact owner frame's make (selectedSite), the read projection of the
 * site GET, the binding checked again after the answer, then whole records cut to SITE_READ_MAX_BYTES of tool text.
 * change_site (S3b-2b decision 6): spends one siteEdits unit before work and never gives it back; the exact owner
 * frame's make (selectedSite), the 1 MiB body cap, then one POST to the batch route with the caller's expectRev.
 * duplicate_site (W2-5b): the exact owner frame's built make (selectedSite); spends one siteBuilds and one nodes unit;
 * the route copies the current rev into a new make for a new frame id; then one createFrame with that id and make
 * beside the source (one agent transaction, so one undo step). A copy that cannot be placed deletes the new make.
 */
import { agentEditRefusal, createFrame, findFreeCentre, FRAME_DUPLICATE_GAP, frameChildIds, getFrame, isSitePageView, removeOwnNodes, setFrameMake, sitePageViewRefusal, type OpOrigin } from "@stash/doc";
import { SITE_REVIEW_VIEWS, expandSiteRows, framePreset, ItemKindSchema, SITE_SECTION_HTML_MAX, type SiteAgentWriteOp, type SiteWriteOp, MakeIdSchema, MakeResponseSchema, SITE_DIRECTION_PATTERN_MAX, SITE_DIRECTION_PATTERNS_MIN, SITE_DIRECTION_REFS_MAX, SITE_DIRECTION_SEQUENCE_MAX, SITE_DIRECTION_SKIP_MAX, SITE_DIRECTION_TYPE_MAX, SITE_READ_MAX_BYTES, SITE_SPEC_KEPT_WARNINGS, SiteDuplicateResponseSchema, SiteReadThemedSchema, SiteStateSchema, SiteWriteResponseSchema, type AgentToolInput, type SiteReadFragment, type SiteReadThemed, type SiteState } from "@stash/schema";
import { z } from "zod";
import { ToolError } from "../errors";
import { bandOf } from "../placement";
import type { Doc } from "yjs";
import { isOutsideAgent, runWithCanvasCap } from "../room";
import { resolvedSelection } from "../seen";
import { EXACT_PALETTE_KINDS, paletteCopies, paletteCopyWarnings } from "./palette-copy";
import { MAX_VIEW_CALLS, refundMakerBudget, takeMakerBudget, untrusted, type ToolContext, type ToolHandlers } from "../tools";

type Names = "build_site" | "edit_site" | "rebuild_site_section" | "read_site" | "change_site" | "duplicate_site";
/** The web route's JSON body limit (JSON_BODY_MAX): a larger change body is refused here, before the POST. */
export const SITE_CHANGE_BODY_MAX = 1 << 20;
function siteReview(ctx: ToolContext, frameId: string, makeId: string) {
  (ctx.budget.reviewSites ??= new Map()).set(frameId, makeId);
  return viewBalance(ctx);
}

export function viewBalance(ctx: ToolContext) {
  return {
    viewsLeft: MAX_VIEW_CALLS - (ctx.budget.views ?? 0),
    siteViewsLeft: ctx.budget.reviewSites?.size ? SITE_REVIEW_VIEWS - (ctx.budget.siteViews ?? 0) : 0,
  };
}

const PRESET = "site-desktop";
/** W2-5b: the frame id duplicate_site gets from the server, a uuidv7 that names no node yet. */
const SERVER_FRAME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const originOf = (ctx: ToolContext): OpOrigin => `agent:${ctx.config.agentName}`;

/**
 * The web API answered with a non-2xx status: a clear refusal. A transport or parse fault is a plain ToolError. The
 * route's refusal code and op index ride on the error and, since the agent sees only the message, at its end too
 * (review W6): "… [code class_conflict, operation 0]".
 */
class SiteRefusal extends ToolError {
  constructor(
    message: string,
    readonly code: string | null = null,
    readonly opIndex: number | null = null,
  ) {
    super(code ? `${message} [code ${code}${opIndex !== null ? `, operation ${opIndex}` : ""}]` : message);
  }
}
/** The frame got another make while this call built. */
class LinkTaken extends Error {
  constructor(readonly makeId: string) {
    super("link taken");
  }
}

/** The frame's make link would take a Connect pairing's canvas past its cap (the cap's own message). */
class LinkTooLarge extends Error {}

/** A make id of the real length (MAKE_ID_PATTERN): the cap probe of a new frame counts its link before the id exists. */
const LINK_PROBE_ID = "m_" + "0".repeat(32);

/** Probes the make link under the canvas cap without writing it (the real doc is left as it is). */
function probeLink(ctx: ToolContext, doc: Doc, frameId: string, makeId: string): void {
  runWithCanvasCap(ctx, doc, (target) => {
    if (target !== doc) setFrameMake(target, frameId, makeId, originOf(ctx));
  });
}

async function api<T>(ctx: ToolContext, path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
  return (await apiWithStatus(ctx, path, schema, body)).data;
}

async function apiWithStatus<T>(ctx: ToolContext, path: string, schema: z.ZodType<T>, body?: unknown): Promise<{ data: T; status: number }> {
  let res: Response;
  try {
    res = await ctx.api(path, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new ToolError("the Stash House web API is not reachable");
  }
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const o = json && typeof json === "object" ? (json as Record<string, unknown>) : {};
    // Up to 2000 characters: a refused build names every removed attribute and its fix (dock intent decision 5).
    const msg = typeof o.error === "string" && o.error ? o.error.slice(0, 2000) : res.status === 501 ? "this part of the site maker is not available yet" : `HTTP ${res.status}`;
    const code = typeof o.code === "string" ? o.code : null;
    const opIndex = typeof o.opIndex === "number" ? o.opIndex : null;
    throw new SiteRefusal(typeof o.rev === "number" ? `${msg} (current rev ${o.rev})` : msg, code, opIndex);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new ToolError("the Stash House web API sent an answer the site tools cannot read");
  return { data: parsed.data, status: res.status };
}

function canvasOf(ctx: ToolContext) {
  if (ctx.config.scope.type !== "canvas" || !ctx.canvas) throw new ToolError("site tools work only in a canvas chat");
  return { doc: ctx.canvas, canvasId: ctx.config.scope.canvasId };
}

const START_AGAIN = "Nothing was built. Start again from the frame.";

/**
 * The start frame of a start card request (`context.siteStart`), checked against the document now: still a site frame,
 * unlocked and selected, with no layers, and with no make or the same make it had at send (its rev-0 state is checked
 * before the build). Any change is a plain refusal; a start never falls back to another or a new frame.
 */
function startFrame(ctx: ToolContext, input: AgentToolInput<"build_site">): { id: string; makeId: string | null; created: false } {
  const { doc } = canvasOf(ctx);
  const start = ctx.config.context.siteStart!;
  if (input.frameId && input.frameId !== start.frameId) throw new ToolError(`this start is for frame ${start.frameId}; build into it (leave frameId out).`);
  const frame = getFrame(doc, start.frameId);
  if (!frame || frame.makeType !== "site" || isSitePageView(frame)) throw new ToolError(`The frame this site was started from is gone. ${START_AGAIN}`);
  const why = agentEditRefusal(doc, frame.id, originOf(ctx), ctx.config.context.selectedNodeIds);
  if (why) throw new ToolError(`The frame this site was started from changed: ${why}. ${START_AGAIN}`);
  if (frame.makeId !== start.makeId) throw new ToolError(`The frame this site was started from has a site now. ${START_AGAIN}`);
  if (frameChildIds(doc, frame.id).length) throw new ToolError(`The frame this site was started from has layers now. ${START_AGAIN}`);
  return { id: frame.id, makeId: frame.makeId, created: false };
}

/**
 * The site frame to build into: a start's frame (above), else the given one (own or selected, a site frame), else a
 * new one at the free spot nearest the middle of what the person can see (`context.visible`; (0, 0) without it).
 */
function siteFrame(ctx: ToolContext, input: AgentToolInput<"build_site">): { id: string; makeId: string | null; created: boolean } {
  const { doc } = canvasOf(ctx);
  if (ctx.config.context.siteStart) return startFrame(ctx, input);
  const frameId = input.frameId;
  if (frameId) {
    const view = getFrame(doc, frameId);
    if (view && isSitePageView(view)) throw new ToolError(`${sitePageViewRefusal(view)}. Nothing was built.`);
    const why = agentEditRefusal(doc, frameId, originOf(ctx), ctx.config.context.selectedNodeIds);
    if (why) throw new ToolError(`${why}. Build into a frame you made or the user selected, or leave frameId out.`);
    const frame = getFrame(doc, frameId);
    if (!frame) throw new ToolError(`node ${frameId} is not a frame`);
    if (frame.makeType !== "site") throw new ToolError(`frame ${frameId} is a ${frame.makeType} frame, not a site frame`);
    return { id: frame.id, makeId: frame.makeId, created: false };
  }
  takeMakerBudget(ctx, "nodes");
  try {
    const preset = framePreset(PRESET)!;
    const band = bandOf(ctx.config.context.visible);
    // A design loop seat's new frames land in the lane the loop runner gave it (Spec 2B), never near the person's view.
    const near = ctx.config.seat ? ctx.config.seat.lane : band ? { x: band.x + band.width / 2, y: band.y + band.height / 2 } : { x: 0, y: 0 };
    const at = findFreeCentre(doc, { near, width: preset.width, height: preset.height });
    // A Connect pairing's new frame is held to its canvas cap like create_frame (audit 2026-12-15). The probe counts
    // the make link the frame gets after the build too, so a frame that fits only unlinked is refused here, before any
    // POST (review round 1).
    const id = runWithCanvasCap(ctx, doc, (target) => {
      const made = createFrame(target, { makeType: "site", presetId: PRESET, name: input.title, x: at.x, y: at.y }, originOf(ctx));
      if (target !== doc) setFrameMake(target, made, LINK_PROBE_ID, originOf(ctx));
      return made;
    });
    return { id, makeId: null, created: true };
  } catch (e) {
    refundMakerBudget(ctx, "nodes");
    throw e;
  }
}

/** A make on this run's canvas whose frame is unlocked and own or selected (audit 2026-12-09), else a ToolError. */
async function ownSiteMake(ctx: ToolContext, makeId: string, hint: string): Promise<void> {
  const { doc, canvasId } = canvasOf(ctx);
  const state = await api(ctx, `/makes/${makeId}/site`, SiteStateSchema);
  if (state.canvasId !== canvasId) throw new ToolError(`make ${makeId} is not on this canvas`);
  // The make's own frame (S3a-2a decision 15): a page view never stands in for it, so one recorded as the owner is refused.
  const frame = getFrame(doc, state.frameId);
  if (!frame || frame.makeId !== makeId || frame.makeType !== "site" || isSitePageView(frame)) throw new ToolError(`make ${makeId} has no frame on this canvas`);
  const why = agentEditRefusal(doc, frame.id, originOf(ctx), ctx.config.context.selectedNodeIds);
  // A seat (Spec 2B) is told the frame id only: the name of a peer's frame is another model's text.
  const named = ctx.config.seat ? "" : `"${frame.name.slice(0, 80)}" `;
  if (why) throw new ToolError(`${why}. The site's own frame is ${named}(${frame.id}); a selected page view does not count. ${hint}`);
}

/** S4a decision 8: the item kinds that count as visual references (font-family items go to fontItemIds). */
const REFERENCE_KINDS: readonly string[] = ["image", "gif", "video", "link", "site-template", "design-kit", "brand-guideline", "palette"];
const ItemAnswerSchema = z.object({ item: z.object({ kind: ItemKindSchema, colors: z.array(z.string()).optional() }) });
type Reference = { id: string; kind: string; colors: string[] };

const ITEM_LOOKUP_CONCURRENCY = 20;

/**
 * The selected references, from the same resolver get_selection and view_items use (seen.ts resolvedSelection): every
 * selected item id, in order, with no 20-item cut. Each is looked up for its kind. A missing item (404) is not a
 * reference; any other failure to learn an item's kind throws (fix W1). No request when the selection holds no item.
 */
async function selectedReferences(ctx: ToolContext): Promise<{ ids: string[]; refs: Reference[] }> {
  const { ids } = resolvedSelection(ctx);
  const found: (Reference | null)[] = [];
  for (let i = 0; i < ids.length; i += ITEM_LOOKUP_CONCURRENCY) {
    found.push(...(await Promise.all(ids.slice(i, i + ITEM_LOOKUP_CONCURRENCY).map((id) => selectedItem(ctx, id)))));
  }
  return { ids, refs: found.filter((r): r is Reference => r !== null && REFERENCE_KINDS.includes(r.kind)) };
}

/** One selected item, or null when it is gone (404). A 5xx, a network failure or an unreadable answer is a named, retryable error. */
async function selectedItem(ctx: ToolContext, id: string): Promise<Reference | null> {
  const fail = (why: string) => new ToolError(`could not read selected item ${id} (${why}), so its kind is unknown; try again. Nothing was built.`);
  let res: Response;
  try {
    res = await ctx.api(`/items/${encodeURIComponent(id)}`);
  } catch {
    throw fail("the Stash House web API is not reachable");
  }
  if (res.status === 404) return null;
  if (!res.ok) throw fail(`HTTP ${res.status}`);
  const parsed = ItemAnswerSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw fail("its answer could not be read");
  return { id, kind: parsed.data.item.kind, colors: parsed.data.item.colors ?? [] };
}

/**
 * The ids one direction entry accounts for: its sequence (itemId first) or its itemId alone. An itemId its sequence
 * leaves out still counts, so the duplicate and selection checks see it.
 */
const membersOf = (r: { itemId: string; sequence?: string[] }): string[] =>
  !r.sequence ? [r.itemId] : r.sequence.includes(r.itemId) ? r.sequence : [r.itemId, ...r.sequence];

/**
 * S4a decision 8: build_site's direction against the selection and the pages, before any side effect. Collects every
 * problem (unknown refs, missing refs, limits, palette, section keys, pattern lengths and diversity) into one error.
 * Returns the warning for an all-skipped direction.
 */
function checkDirection(input: AgentToolInput<"build_site">, sel: { ids: string[]; refs: Reference[] }): string[] {
  const d = input.direction;
  const nothing = "Nothing was built.";
  if (!d) {
    if (sel.refs.length) throw new ToolError(`direction is required: the selection holds the references ${sel.refs.map((r) => r.id).join(", ")}; pass direction with one refs entry for each (takes, or skip with a reason). ${nothing}`);
    return [];
  }
  const problems: string[] = [];
  if (d.refs.length > SITE_DIRECTION_REFS_MAX) {
    problems.push(`direction.refs has ${d.refs.length} entries; at most ${SITE_DIRECTION_REFS_MAX}`);
  }
  // M15 ask 5: an entry stands for its itemId, or for every member of its sequence (itemId first); it counts once.
  const members = d.refs.flatMap(membersOf);
  const seen = new Set<string>();
  const dupRefs = new Set<string>();
  for (const id of members) (seen.has(id) ? dupRefs : seen).add(id);
  if (dupRefs.size) {
    problems.push(`direction.refs names ${[...dupRefs].join(", ")} more than once; every refs[].itemId and sequence member must be unique`);
  }
  const selected = new Set(sel.ids);
  const outside = [...new Set(members.filter((id) => !selected.has(id)))];
  if (outside.length) {
    problems.push(`direction.refs names ${outside.join(", ")}, not in the selection; only items from get_selection count for direction. The selection was fixed when the message was sent. Ask the person to select the item and send again, or build without it and say so`);
  }
  const stills = new Set(sel.refs.filter((r) => r.kind === "image").map((r) => r.id));
  for (const r of d.refs) {
    if (!r.sequence) continue;
    if (r.sequence[0] !== r.itemId) {
      problems.push(`direction.refs (${r.itemId}).sequence must start with its itemId (the first still); it starts with ${r.sequence[0]}`);
    }
    const notStill = [...new Set(r.sequence.filter((id) => selected.has(id) && !stills.has(id)))];
    if (notStill.length) {
      problems.push(`direction.refs (${r.itemId}).sequence holds ${notStill.join(", ")}, not a still image; a sequence holds only selected images`);
    }
  }
  const missing = sel.refs.filter((r) => !seen.has(r.id)).map((r) => r.id);
  if (missing.length) {
    problems.push(`direction.refs leaves out the selected references ${missing.join(", ")}; account for each (takes, or skip with a reason)`);
  }
  for (const r of d.refs) {
    if (r.skip !== undefined) {
      const why = r.skip.trim();
      if (why.length < 1 || why.length > SITE_DIRECTION_SKIP_MAX) {
        problems.push(`direction.refs (${r.itemId}).skip is ${why.length} characters; needs 1 to ${SITE_DIRECTION_SKIP_MAX}`);
      }
    }
  }
  if (d.typePair.display.trim().length > SITE_DIRECTION_TYPE_MAX) {
    problems.push(`direction.typePair.display is ${d.typePair.display.trim().length} characters; at most ${SITE_DIRECTION_TYPE_MAX}`);
  }
  if (d.typePair.body.trim().length > SITE_DIRECTION_TYPE_MAX) {
    problems.push(`direction.typePair.body is ${d.typePair.body.trim().length} characters; at most ${SITE_DIRECTION_TYPE_MAX}`);
  }
  const palette = d.refs.filter((r) => r.takes?.includes("palette"));
  if (palette.length > 1) {
    problems.push(`direction.refs: at most one ref takes palette (${palette.map((r) => r.itemId).join(", ")}); ${palette.length} took palette`);
  }
  if ((d.palette.source === "derived" || d.palette.source === "exact") && !d.palette.from) {
    problems.push(`direction.palette.from is required for source "${d.palette.source}": the ref whose takes holds palette`);
  }
  if (d.palette.from !== undefined && d.refs.some((r) => r.sequence?.slice(1).includes(d.palette.from!))) {
    problems.push(`direction.palette.from (${d.palette.from}) is inside a sequence; only its first still (its itemId) may be palette.from`);
  } else if (d.palette.from !== undefined && palette[0]?.itemId !== d.palette.from) {
    problems.push(`direction.palette.from (${d.palette.from}) must name the ref whose takes holds palette`);
  }
  const keys = input.pages.flatMap((p) => p.sections.map((s) => s.key));
  if (keys.some((k) => k === undefined)) {
    problems.push("direction.sections: give every section a key");
  } else {
    const named = d.sections.map((s) => s.key);
    const dup = named.filter((k, i) => named.indexOf(k) !== i);
    const absent = keys.filter((k) => !named.includes(k!));
    const extra = named.filter((k) => !keys.includes(k));
    if (dup.length || absent.length || extra.length) {
      problems.push(
        `direction.sections must name every section key once${absent.length ? `; missing ${absent.join(", ")}` : ""}${extra.length ? `; not a section: ${extra.join(", ")}` : ""}${dup.length ? `; twice: ${[...new Set(dup)].join(", ")}` : ""}`,
      );
    }
  }
  for (const s of d.sections) {
    const len = s.pattern.trim().length;
    if (len < 1 || len > SITE_DIRECTION_PATTERN_MAX) {
      problems.push(`direction.sections (${s.key}).pattern is ${len} characters; at most ${SITE_DIRECTION_PATTERN_MAX}`);
    }
  }
  const need = Math.min(SITE_DIRECTION_PATTERNS_MIN, keys.length);
  const patterns = new Set(d.sections.map((s) => s.pattern.trim().toLowerCase())).size;
  if (patterns < need) {
    problems.push(`direction.sections: use at least ${need} different patterns (${patterns} now)`);
  }
  if (problems.length) {
    throw new ToolError(`${problems.join(". ")}. ${nothing}`);
  }
  // Fix W2: judged on the visual references only; an entry for a selected font or motion item does not hide it.
  const visual = d.refs.filter((r) => membersOf(r).some((id) => sel.refs.some((s) => s.id === id)));
  if (visual.length && visual.every((r) => r.skip !== undefined)) return [`every selected reference was skipped: ${visual.map((r) => r.skip!.trim()).join("; ")}`.slice(0, 300)];
  return [];
}

/**
 * S4a decision 8 (W5): copy warnings for the site's final emitted theme (the stored palette and every literal colour its
 * classes emit with at least one opaque use, from the read view) against the selected references. No request when no
 * reference could match. Never throws: the rev it checks is already written.
 */
async function copyWarnings(ctx: ToolContext, makeId: string, rev: number, refs: readonly Reference[]): Promise<string[]> {
  // Only a reference with two or more chromatic colours can be copied (it matches itself).
  const candidates = refs.filter((r) => !EXACT_PALETTE_KINDS.includes(r.kind) && paletteCopies(r.colors, r.colors).length);
  if (!candidates.length) return [];
  let read: SiteReadThemed;
  try {
    read = await api(ctx, `/makes/${makeId}/site?view=read`, SiteReadThemedSchema);
  } catch {
    return ["palette copy check skipped: the site's theme could not be read"];
  }
  // Fix W3: the read view is the current rev; another rev (or make) is not the one this call wrote.
  if (read.makeId !== makeId || read.rev !== rev) return ["palette copy check skipped: the site changed"];
  const { theme } = read;
  // An entry or colour counts when it has an opaque use; a declared palette entry with no use counts too.
  const palette = theme.palette.filter((_, i) => !theme.translucentPalette?.includes(i));
  const copied = paletteCopyWarnings([...palette, ...theme.colors.filter((c) => !c.translucent).map((c) => c.rgb)], candidates);
  return theme.truncated ? [...copied, "palette copy check incomplete: the site's theme was cut to fit"] : copied;
}

export const handlers: Pick<ToolHandlers, Names> = {
  async build_site(ctx, input) {
    // S4a decision 8: the direction is checked before any side effect (no unit spent, no frame or draft made).
    canvasOf(ctx);
    const sel = await selectedReferences(ctx);
    const directionWarnings = checkDirection(input, sel);
    takeMakerBudget(ctx, "siteBuilds");
    let frame: ReturnType<typeof siteFrame> | undefined;
    // Undo for a call that wrote no rev: the build back, and a frame this call made removed (its node back once the
    // rollback flush answers; a rejected flush keeps the unit and does not replace the caller's error, review round 2).
    // Returns false when that frame could not be removed.
    const undo = async (): Promise<boolean> => {
      refundMakerBudget(ctx, "siteBuilds");
      if (!frame?.created || !ctx.canvas) return true;
      const gone = removeOwnNodes(ctx.canvas, [frame.id], originOf(ctx)).removed.includes(frame.id);
      const synced = await Promise.resolve(ctx.flush?.()).then(() => true, () => false);
      if (gone && synced) refundMakerBudget(ctx, "nodes");
      return gone;
    };
    let makeId: string;
    let makeCreated = false;
    let expectRev: number | undefined;
    try {
      const { canvasId } = canvasOf(ctx);
      frame = siteFrame(ctx, input);
      const start = ctx.config.context.siteStart;
      if (!frame.makeId) {
        // The frame is linked only once a build answers (below), so a refused build never leaves it pointing at a
        // deleted make. 201: made by this call; 200: another writer's make for this frame (review B2).
        const { data, status } = await apiWithStatus(ctx, "/makes", MakeResponseSchema, { canvasId, frameId: frame.id, makeType: "site", title: input.title });
        makeId = data.make.id;
        makeCreated = status === 201;
        if (!makeCreated && data.make.rev > 0) throw new ToolError(`The frame has a site now (rev ${data.make.rev}). ${START_AGAIN}`);
        // A first build: the make must still be at its first rev when the build lands.
        expectRev = 0;
      } else {
        makeId = frame.makeId;
        // An existing make must be this frame's own (audit 2026-12-09): a frame's makeId is canvas data, not proof.
        const state = await api(ctx, `/makes/${makeId}/site`, SiteStateSchema);
        if (state.canvasId !== canvasId || state.frameId !== frame.id) throw new ToolError(`make ${makeId} does not belong to frame ${frame.id}`);
        // A start into the frame's rev-0 draft (the inspector's Start site, review B3) is a first build too.
        if (start) {
          if (state.rev > 0) throw new ToolError(`The frame this site was started from has a site now. ${START_AGAIN}`);
          expectRev = 0;
        } else {
          // S3b-1 decision 13: every build names the rev this call read, 0 included; a write in between is a 409.
          expectRev = state.rev;
        }
      }
    } catch (e) {
      await undo();
      throw e;
    }
    const { doc } = canvasOf(ctx);
    /** Link a frame that has no make yet; never replace a make another writer linked meanwhile (review B2). */
    const link = async () => {
      const now = getFrame(doc, frame!.id);
      if (!now) throw new Error("gone");
      // Fix batch B2: a peer may have turned the frame into a page view during the build; a view is never linked.
      if (isSitePageView(now)) throw new ToolError(`the site was built (make ${makeId}) but frame ${frame!.id} became a page view meanwhile; ${sitePageViewRefusal(now)}`);
      if (now.makeId === makeId) return;
      if (now.makeId) throw new LinkTaken(now.makeId);
      try {
        runWithCanvasCap(ctx, doc, (target) => setFrameMake(target, frame!.id, makeId, originOf(ctx)));
      } catch (e) {
        throw e instanceof ToolError ? new LinkTooLarge(e.message) : e;
      }
      await ctx.flush?.();
    };
    /** Delete the make only when this call made it and it is still untouched (rev 0); never another writer's. */
    const dropOwnDraft = async () => {
      if (!makeCreated) return;
      const now = await api(ctx, `/makes/${makeId}/site`, SiteStateSchema).catch(() => null);
      if (now && now.rev === 0) await ctx.api(`/makes/${makeId}`, { method: "DELETE" }).catch(() => null);
    };
    /**
     * The build answered but its link no longer fits the canvas cap (the canvas grew during the build; the probe
     * before it passed). The frame this call created goes (its node back once the rollback flush answers); the built
     * make is kept, unlinked, and named so a person or agent can remove it, and the build stays spent. No automatic
     * make delete (review round 2).
     */
    const unlinkable = async (why: string, rev: number): Promise<ToolError> => {
      const gone = frame!.created ? removeOwnNodes(doc, [frame!.id], originOf(ctx)).removed.includes(frame!.id) : true;
      const synced = await Promise.resolve(ctx.flush?.()).then(() => true, () => false);
      if (frame!.created && gone && synced) refundMakerBudget(ctx, "nodes");
      const frameNote = frame!.created ? (gone ? `frame ${frame!.id} was removed` : `frame ${frame!.id} could not be removed`) : `frame ${frame!.id} was left as it was`;
      return new ToolError(`${why}. The site was built but linking it to frame ${frame!.id} would pass the canvas size limit: ${frameNote}, and make ${makeId} (rev ${rev}) was kept with no frame linking it${synced ? "" : " (the sync did not answer)"}.`);
    };
    const spec = {
      title: input.title,
      lang: "en",
      palette: input.palette ?? [],
      fontItemIds: input.fontItemIds ?? [],
      pages: input.pages,
      mode: input.mode ?? siteModeOf(input.pages),
      ...(input.header ? { header: input.header } : {}),
      ...(input.footer ? { footer: input.footer } : {}),
    };
    // Fix batch B2: the frame again after the make request; gone or now a page view builds nothing.
    const now = getFrame(doc, frame.id);
    if (!now || isSitePageView(now)) {
      await undo();
      await dropOwnDraft();
      throw new ToolError(now ? `${sitePageViewRefusal(now)}. Nothing was built.` : `frame ${frame.id} is gone from the canvas. Nothing was built.`);
    }
    // The link after the build must fit a Connect pairing's canvas cap too: probe it now, with the real make id.
    if (now.makeId !== makeId) {
      try {
        probeLink(ctx, doc, frame.id, makeId);
      } catch (e) {
        // The make is kept and named (no automatic delete, review round 2); the frame this call made goes.
        await undo();
        throw e instanceof ToolError ? new ToolError(`${e.message}. Nothing was built; make ${makeId} was kept with no frame linking it.`) : e;
      }
    }
    let out;
    try {
      out = await api(ctx, `/makes/${makeId}/site/build`, SiteWriteResponseSchema, { source: "spec", spec, ...(expectRev === undefined ? {} : { expectRev }) });
    } catch (e) {
      if (!(e instanceof SiteRefusal)) {
        // Transport or parse fault: the server may have written a rev. Keep the make, link the frame, keep the spend.
        await link().catch(() => undefined);
        throw e;
      }
      // A clear refusal wrote no rev: give the build back, remove a frame this call made, and delete a draft make this
      // call made (no frame points at it: the link waits for a build that answers) (decision 5).
      await undo();
      await dropOwnDraft();
      if (e.code === "source_not_found" && e.message.includes("not allowed:"))
        throw new ToolError(e.message + ". The selection was fixed when the message was sent. Media can also come from this run's library search or generated results. Ask the person to select the item and send again, or build without it and say so.");
      throw e;
    }
    try {
      await link();
    } catch (e) {
      if (e instanceof ToolError) throw e;
      if (e instanceof LinkTooLarge) throw await unlinkable(e.message, out.version.rev);
      if (e instanceof LinkTaken) throw new ToolError(`the site was built (make ${makeId}, rev ${out.version.rev}) but another site was linked to frame ${frame.id} meanwhile (make ${e.makeId}); the frame keeps that one`);
      throw new ToolError(`the site was built (make ${makeId}, rev ${out.version.rev}) but frame ${frame.id} is gone from the canvas`);
    }
    const source = input.direction?.palette.source;
    const copied = source === "exact" || source === "given" ? [] : await copyWarnings(ctx, makeId, out.version.rev, sel.refs);
    return untrusted({
      makeId,
      frameId: frame.id,
      frameCreated: frame.created,
      ...siteReview(ctx, frame.id, makeId),
      rev: out.version.rev,
      // Pages and section keys from the stored spec: the one canonical spec the build used (decision 3).
      pages: pagesOf(out.state).map((p, i) => ({ ...p, preview: `/makes/site/${makeId}/${out.version.rev}/${out.version.pages[i]?.file ?? `${p.path}.html`}` })),
      warnings: [...out.version.warnings, ...directionWarnings, ...copied],
      note: out.version.note,
      ...(input.direction ? { direction: input.direction } : {}),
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
    const out = await api(ctx, `/makes/${input.makeId}/site/section`, SiteWriteResponseSchema, {
      rev: input.rev,
      key: input.key,
      html: input.html,
      ...(input.name ? { name: input.name } : {}),
    });
    return untrusted({ ...siteReview(ctx, out.state.frameId, input.makeId), makeId: input.makeId, rev: out.version.rev, note: out.version.note, warnings: out.version.warnings });
  },

  async duplicate_site(ctx, input) {
    const { doc, canvasId } = canvasOf(ctx);
    const nothing = "Nothing was copied.";
    const src = getFrame(doc, input.frameId);
    if (!src) throw new ToolError(`frame ${input.frameId} is not on this canvas. ${nothing}`);
    if (src.makeType !== "site") throw new ToolError(`frame ${src.id} is a ${src.makeType} frame, not a site frame. ${nothing}`);
    if (isSitePageView(src)) throw new ToolError(`${sitePageViewRefusal(src)}. ${nothing}`);
    const why = agentEditRefusal(doc, src.id, originOf(ctx), ctx.config.context.selectedNodeIds);
    if (why) throw new ToolError(`${why}. Copy a site whose frame you made or the user selected. ${nothing}`);
    if (!boundSiteMake(ctx, src.id)) throw new ToolError(`frame ${src.id} has no site yet; build it first. ${nothing}`);
    const site = await selectedSite(ctx, src.id);
    if (!site) throw new ToolError(`the site of frame ${src.id} could not be read. ${nothing}`);
    if (site.rev < 1) throw new ToolError(`the site of frame ${src.id} has no built version yet; build it first. ${nothing}`);
    takeMakerBudget(ctx, "siteBuilds");
    try {
      takeMakerBudget(ctx, "nodes");
    } catch (e) {
      refundMakerBudget(ctx, "siteBuilds");
      throw e;
    }
    const refund = () => (refundMakerBudget(ctx, "siteBuilds"), refundMakerBudget(ctx, "nodes"));
    let out;
    try {
      out = await api(ctx, `/makes/${site.makeId}/site/duplicate`, SiteDuplicateResponseSchema, {});
    } catch (e) {
      // A refusal wrote nothing; a transport fault may have made a make no frame points at (an orphan, as for build_site).
      if (e instanceof SiteRefusal) refund();
      throw e;
    }
    const copyId = out.state.makeId;
    const frameId = out.state.frameId;
    // Fix batch 1 (WARN 2): the answer's identity first. An answer that is not a new make on this canvas with a
    // server-made frame id is never cleaned up (a DELETE could hit the source) and keeps the budget spent.
    if (copyId === site.makeId || out.state.canvasId !== canvasId || !SERVER_FRAME_ID.test(frameId)) {
      throw new ToolError(`the copy answer did not match the request (make ${copyId}, frame ${frameId}); whether a copy was made is uncertain, and nothing was placed or deleted.`);
    }
    // Removes the verified copy. Only a delete the server confirms gives the budget back and says nothing was copied.
    const drop = async (msg: string): Promise<never> => {
      const r = await ctx.api(`/makes/${copyId}`, { method: "DELETE" }).catch(() => null);
      if (!r?.ok) throw new ToolError(`${msg} Site make ${copyId} was copied but could not be deleted (${r ? `status ${r.status}` : "no answer"}); it may still exist with no frame.`);
      refund();
      throw new ToolError(`${msg} ${nothing}`);
    };
    if (input.title) {
      const saved = await ctx.api(`/makes/${copyId}`, {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: input.title }),
      }).catch(() => null);
      if (!saved?.ok) return drop("The copy could not be named.");
    }
    // The source again after the request: still this site, still the agent's to use.
    const now = getFrame(doc, src.id);
    if (!now || boundSiteMake(ctx, src.id) !== site.makeId) return drop(`frame ${src.id} changed while its site was copied.`);
    const at = findFreeCentre(doc, { near: { x: now.left + now.width + FRAME_DUPLICATE_GAP, y: now.top }, width: now.width, height: now.height, gap: FRAME_DUPLICATE_GAP });
    try {
      createFrame(doc, { id: frameId, makeType: "site", presetId: now.presetId, width: now.width, height: now.height, name: input.title ?? `${now.name} copy`.slice(0, 200), background: now.background, x: at.x, y: at.y, makeId: copyId }, originOf(ctx));
    } catch {
      return drop("the copy could not be placed on the canvas.");
    }
    // The frame is placed locally; a failed flush leaves its sync unconfirmed, so the make stays (no delete, no refund).
    try {
      await ctx.flush?.();
    } catch {
      throw new ToolError(`frame ${frameId} with site make ${copyId} was placed, but the canvas did not confirm it was saved; check the canvas before copying again.`);
    }
    return untrusted({ frameId, makeId: copyId, rev: out.version.rev, sourceFrameId: src.id, sourceMakeId: site.makeId, sourceRev: out.sourceRev });
  },

  async read_site(ctx, input) {
    if (input.section !== undefined && input.page === undefined) throw new ToolError("a section filter needs its page: pass page as well");
    if (input.stashId !== undefined && input.page === undefined) throw new ToolError("a stashId filter needs its page: pass page as well");
    if (input.section !== undefined && input.stashId !== undefined) throw new ToolError("narrow a read with section or stashId, not both");
    const own = await selectedSite(ctx, input.frameId);
    // Spec 2A/2B: a seat or a Connect pairing may also read a peer's built site of this canvas (read only, no grant).
    const site = own ?? (ctx.config.seat || isOutsideAgent(ctx) ? await readableSite(ctx, input.frameId) : null);
    if (!site) throw new ToolError(notOwner(input.frameId, "Nothing was read"));
    const bound = () => (own ? boundSiteMake(ctx, input.frameId) : readableSiteMake(ctx, input.frameId));
    const q = new URLSearchParams({
      view: "read",
      ...(input.page ? { page: input.page } : {}),
      ...(input.section ? { section: input.section } : {}),
      ...(input.stashId ? { stashId: input.stashId } : {}),
    });
    let read: SiteReadThemed;
    try {
      read = await api(ctx, `/makes/${site.makeId}/site?${q}`, SiteReadThemedSchema);
    } catch (e) {
      // Our own bound make's refusal (unknown filter, not built, needs rebuild); never another make's data.
      if (e instanceof SiteRefusal && own && boundSiteMake(ctx, input.frameId) === site.makeId) throw new ToolError(`read_site: ${e.message}`);
      throw new ToolError(`the site of frame ${input.frameId} could not be read. Nothing was read.`);
    }
    if (read.makeId !== site.makeId || bound() !== site.makeId) throw new ToolError(`the site of frame ${input.frameId} changed while it was read. Nothing was read.`);
    return cappedRead(read, input.stashId !== undefined);
  },

  async change_site(ctx, input) {
    takeMakerBudget(ctx, "siteEdits");
    const site = await selectedSite(ctx, input.frameId);
    if (!site) throw new ToolError(notOwner(input.frameId, "Nothing was changed"));
    const { ops, problems } = expandRowOps(input.ops, new Set(site.pages.map((p) => p.path)));
    const body = { expectRev: input.expectRev, ops };
    const bytes = Buffer.byteLength(JSON.stringify(body));
    if (problems.length) {
      // W5-E5: every reason at once, each with its numbers; nothing is sent, no version is made, the unit stays spent.
      if (bytes > SITE_CHANGE_BODY_MAX) problems.push(`the expanded change is ${bytes} bytes; at most ${SITE_CHANGE_BODY_MAX} (1 MiB)`);
      throw new ToolError(`change_site refused, nothing was changed: ${problems.join("; ")}.`);
    }
    if (bytes > SITE_CHANGE_BODY_MAX) throw new ToolError(`the change is ${bytes} bytes; one change_site call takes at most ${SITE_CHANGE_BODY_MAX} bytes (1 MiB). Nothing was changed.`);
    // selectedSite checked the binding after its answer; nothing was awaited since. Check once more before the POST.
    if (boundSiteMake(ctx, input.frameId) !== site.makeId) throw new ToolError(notOwner(input.frameId, "Nothing was changed"));
    const out = await api(ctx, `/makes/${site.makeId}/site/change`, SiteWriteResponseSchema, body);
    // S4a decision 8: a palette op is checked against the selected references' colours (the final theme, after the write).
    const copied =
      !out.unchanged && input.ops.some((o) => o.op === "palette")
        ? await selectedReferences(ctx).then(
            (sel) => copyWarnings(ctx, site.makeId, out.version.rev, sel.refs),
            () => ["palette copy check skipped: a selected item could not be read"],
          )
        : [];
    return untrusted({ ...(out.unchanged ? viewBalance(ctx) : siteReview(ctx, input.frameId, site.makeId)), makeId: site.makeId, rev: out.version.rev, note: out.version.note, warnings: [...out.version.warnings, ...copied], ...(out.unchanged ? { unchanged: true } : {}) });
  },
};

/**
 * W5-E5: change_site ops with every row form expanded to ordinary html (the route and the stored spec only ever see
 * html), and every reason a row form is refused: its own limits, then the section limit on the expanded html.
 */
export function expandRowOps(ops: readonly SiteAgentWriteOp[], pages: ReadonlySet<string>): { ops: SiteWriteOp[]; problems: string[] } {
  const problems: string[] = [];
  const out = ops.map((op, i): SiteWriteOp => {
    if ((op.op !== "section" && op.op !== "insert") || op.rows === undefined) return op as SiteWriteOp;
    const { rows, ...rest } = op;
    const where = `operation ${i} rows`;
    const x = expandSiteRows(rows, { idBase: op.op === "section" ? op.key : (op.label ?? op.name ?? "rows"), pages, where });
    problems.push(...x.problems);
    if (x.html.length > SITE_SECTION_HTML_MAX) problems.push(`${where}: expands to ${x.html.length} characters; at most ${SITE_SECTION_HTML_MAX} per section (split the entries over two sections, or use shorter classes)`);
    return { ...rest, html: x.html } as SiteWriteOp;
  });
  return { ops: out, problems };
}

const notOwner = (frameId: string, nothing: string) =>
  `frame ${frameId} is not the unlocked own frame of a built site you made or the user selected (a page view does not count). ${nothing}.`;

/**
 * The read as tool text within SITE_READ_MAX_BYTES (UTF-8, prefix included): the theme record always (it is at most
 * SITE_READ_THEME_MAX_BYTES), then page summaries, then each fragment and its elements, in order, as whole records. A
 * stashId read (`exact`) puts its one fragment and element ahead of the page summaries, so the record survives the cap.
 * A cut fragment is marked incomplete; the note says to narrow the read.
 */
export function cappedRead(read: SiteReadThemed, exact = false): string {
  type Rec = { kind: "page"; i: number } | { kind: "frag"; f: number } | { kind: "el"; f: number; e: number };
  const pageRecs: Rec[] = read.pages.map((_, i) => ({ kind: "page" as const, i }));
  const fragRecs: Rec[] = [];
  read.fragments.forEach((frag, f) => {
    fragRecs.push({ kind: "frag", f });
    frag.elements.forEach((_, e) => fragRecs.push({ kind: "el", f, e }));
  });
  const recs = exact ? [...fragRecs, ...pageRecs] : [...pageRecs, ...fragRecs];
  const shown = (k: number): string => {
    const pages: SiteReadThemed["pages"] = [];
    const fragments: SiteReadFragment[] = [];
    let lastF = -1;
    for (const r of recs.slice(0, k)) {
      if (r.kind === "page") pages.push(read.pages[r.i]!);
      else if (r.kind === "frag") {
        fragments.push({ ...read.fragments[r.f]!, elements: [] });
        lastF = r.f;
      } else fragments[fragments.length - 1]!.elements.push(read.fragments[r.f]!.elements[r.e]!);
    }
    // The projection may arrive already cut at its own budget (read.ts): it stays truncated, and its totals count.
    const truncated = k < recs.length || !!read.truncated;
    const last = fragments[fragments.length - 1];
    if (k < recs.length && last && last.elements.length < read.fragments[lastF]!.elements.length) last.incomplete = true;
    const shownEls = fragments.reduce((n, x) => n + x.elements.length, 0);
    const allEls = read.total?.elements ?? read.fragments.reduce((n, x) => n + x.elements.length, 0);
    const allFrags = read.total?.fragments ?? read.fragments.length;
    return untrusted({
      makeId: read.makeId,
      rev: read.rev,
      title: read.title,
      truncated,
      ...(truncated
        ? { note: `Cut at the ${SITE_READ_MAX_BYTES}-byte read limit: ${shownEls} of ${allEls} elements and ${fragments.length} of ${allFrags} fragments shown. Before acting, read again narrowed to one page (and one section, @header or @footer, or one stashId); never guess an address you did not read.` }
        : {}),
      pages,
      fragments,
      theme: read.theme,
    });
  };
  const fits = (k: number) => Buffer.byteLength(shown(k)) <= SITE_READ_MAX_BYTES;
  if (fits(recs.length)) return shown(recs.length);
  let lo = 0;
  let hi = recs.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return shown(lo);
}

/**
 * Each built page with its sections (key: null for a section that has none), in page order. Sections come from the
 * stored spec page with the same path; null when they cannot be verified: the spec has no such page, or the current
 * files come from a restore that kept a spec which does not describe them (fix batch, WARN).
 */
function pagesOf(state: SiteState): { path: string; title: string; sections: { key: string | null; name: string }[] | null }[] {
  const trusted = specDescribesPages(state);
  return state.pages.map((p) => {
    const spec = trusted ? state.spec?.pages.find((s) => s.path === p.path) : undefined;
    return { path: p.path, title: p.title, sections: spec ? spec.sections.map((s) => ({ key: s.key ?? null, name: s.name })) : null };
  });
}

/**
 * True when the stored spec describes the current rev's files. A build sets both; an edit or a section rebuild keeps
 * what the rev before had; a restore brings back the copied rev's spec, unless it kept the current one.
 */
function specDescribesPages(state: SiteState): boolean {
  let rev: number | null = state.rev;
  for (let steps = 0; rev !== null && steps <= state.versions.length; steps++) {
    const v = state.versions.find((x) => x.rev === rev);
    if (!v) return false;
    if (v.kind === "build") return true;
    // A copy's first rev has no rev before it: its spec is the source's, verified only when the copy carries specSync.
    if (v.copiedFrom) return v.specSync === true;
    if (v.kind === "restore") {
      if (v.warnings.some((w) => (SITE_SPEC_KEPT_WARNINGS as readonly string[]).includes(w))) return false;
      rev = v.fromRev;
    } else rev = rev - 1;
  }
  return false;
}

/**
 * The make a selected site frame is bound to, or null: the selected id names a site frame whose own id matches, its
 * make id is well formed, the agent may edit it, and the run is not in Google mode (no maker requests there). Checked
 * before any request and again after every await (fix batch, BLOCK 1, 2).
 */
export function boundSiteMake(ctx: ToolContext, frameId: string): string | null {
  if (ctx.config.mode === "google" || ctx.config.scope.type !== "canvas" || !ctx.canvas) return null;
  const f = getFrame(ctx.canvas, frameId);
  if (!f || f.id !== frameId || f.makeType !== "site" || isSitePageView(f) || !MakeIdSchema.safeParse(f.makeId).success) return null;
  return agentEditRefusal(ctx.canvas, frameId, originOf(ctx), ctx.config.context.selectedNodeIds) ? null : f.makeId!;
}

/**
 * The read projection (Spec 2A/2B): the make of a built site frame of this run's canvas, whoever made it, or null. Not
 * the write path: it checks no edit eligibility, so it never stands in for boundSiteMake and grants no edit.
 */
export function readableSiteMake(ctx: ToolContext, frameId: string): string | null {
  if (ctx.config.mode === "google" || ctx.config.scope.type !== "canvas" || !ctx.canvas) return null;
  const f = getFrame(ctx.canvas, frameId);
  if (!f || f.id !== frameId || f.makeType !== "site" || isSitePageView(f) || !MakeIdSchema.safeParse(f.makeId).success) return null;
  return f.makeId!;
}

/** A readable site checked against the make's own answer (same make, this canvas, this frame), then the binding again. */
async function readableSite(ctx: ToolContext, frameId: string): Promise<{ makeId: string } | null> {
  const makeId = readableSiteMake(ctx, frameId);
  if (!makeId || ctx.config.scope.type !== "canvas") return null;
  let state: SiteState;
  try {
    state = await api(ctx, `/makes/${makeId}/site`, SiteStateSchema);
  } catch {
    return null;
  }
  if (state.makeId !== makeId || state.canvasId !== ctx.config.scope.canvasId || state.frameId !== frameId || readableSiteMake(ctx, frameId) !== makeId) return null;
  return { makeId };
}

/**
 * The pages and sections of a selected site frame for get_selection (decision 8), or null. Shown only when the make,
 * this run's canvas and the selected frame all match exactly and the frame is one the agent may edit; the binding is
 * checked again after the answer. Any refusal or mismatch gives null and no text about the make.
 */
export async function selectedSite(ctx: ToolContext, frameId: string): Promise<{ makeId: string; rev: number; pages: ReturnType<typeof pagesOf> } | null> {
  const makeId = boundSiteMake(ctx, frameId);
  if (!makeId || ctx.config.scope.type !== "canvas") return null;
  const canvasId = ctx.config.scope.canvasId;
  let state: SiteState;
  try {
    state = await api(ctx, `/makes/${makeId}/site`, SiteStateSchema);
  } catch {
    return null;
  }
  if (state.makeId !== makeId || state.canvasId !== canvasId || state.frameId !== frameId || boundSiteMake(ctx, frameId) !== makeId) return null;
  return { makeId, rev: state.rev, pages: pagesOf(state) };
}

/**
 * A selected page view for get_selection (S3a-2a decision 16): its page path and the verified owner frame id, or null.
 * Verified: not Google mode, the view is a site page view with a well formed make id, the make's answer is for that
 * make on this canvas, its owner frame is on this canvas with the same make id and is not a view, and the page is in the
 * current built revision with its canonical file (the presentation rule). Checked again after the answer. Grants nothing: site writes check the owner on their own.
 */
export async function selectedPageView(ctx: ToolContext, frameId: string): Promise<{ makeId: string; pageView: { path: string; ownerFrameId: string } } | null> {
  if (ctx.config.mode === "google" || ctx.config.scope.type !== "canvas" || !ctx.canvas) return null;
  const canvasId = ctx.config.scope.canvasId;
  const view = getFrame(ctx.canvas, frameId);
  if (!view || !isSitePageView(view) || !MakeIdSchema.safeParse(view.makeId).success) return null;
  const makeId = view.makeId!;
  let state: SiteState;
  try {
    state = await api(ctx, `/makes/${makeId}/site`, SiteStateSchema);
  } catch {
    return null;
  }
  const out = { makeId, pageView: { path: view.sitePage!, ownerFrameId: state.frameId } };
  // The presentation rule (binding.ts resolveFramePage, fix batch W6): a built rev and the page's canonical file.
  const page = state.pages.find((p) => p.path === view.sitePage);
  if (state.makeId !== makeId || state.canvasId !== canvasId || state.rev < 1 || !page || page.file !== `${page.path}.html`) return null;
  return pageViewHolds(ctx, frameId, out) ? out : null;
}

/** The view and its owner still match a verified selectedPageView answer (checked again after every await). */
export function pageViewHolds(ctx: ToolContext, frameId: string, v: { makeId: string; pageView: { path: string; ownerFrameId: string } }): boolean {
  if (ctx.config.mode === "google" || !ctx.canvas) return false;
  const view = getFrame(ctx.canvas, frameId);
  const owner = getFrame(ctx.canvas, v.pageView.ownerFrameId);
  return (
    !!view && isSitePageView(view) && view.makeId === v.makeId && view.sitePage === v.pageView.path &&
    !!owner && owner.makeType === "site" && !isSitePageView(owner) && owner.makeId === v.makeId
  );
}

/**
 * Scroll mode when any section carries a data-sc-* attribute, for a build_site call that gives no mode: a static
 * site keeps none of them (audit F3).
 * The site's plan can also ask for scroll mode; the build route applies that.
 */
export function siteModeOf(pages: readonly { sections: readonly { html: string }[] }[]): "static" | "scroll" {
  return pages.some((p) => p.sections.some((s) => /<[a-z][^>]*\sdata-sc-[a-z-]+[\s=>/]/i.test(s.html))) ? "scroll" : "static";
}

export const descriptions: Record<Names, string> = {
  build_site:
    `Tailwind HTML sections, no scripts or handlers. Media stash:<itemId>#<part>. Video src: stash:<itemId> with no part. #cover and image slots give the poster. One page unless asked, at most six. Home page is "index", paths short lower-case words. Use a site-unique key per section (from plan), returned as pages[].sections[].key. Shared header (<nav> links to every page by path) and footer as {html} once. Only id="anchor-<word>" on stable section containers, href="#anchor-<word>" or "programs#anchor-<word>". No form tags, never replace a form with a mailto: link, never invent an email address. Draw <div role="group" aria-label="<purpose> (form preview, not connected)"> with <p>Form preview: not connected yet.</p>, each field a <span> label and <div> box with <span> hint (no brackets), and one <button>. Header brand + nav: "flex flex-wrap items-center justify-between gap-x-6 gap-y-2", nav class "flex flex-wrap gap-x-4 gap-y-1" (over five links: "overflow-x-auto whitespace-nowrap"). Nav never hidden at base width. Use your or selected site frameId. With context.siteStart omit frameId to build only into that frame. With neither it creates a site frame. Selected items need direction (not font-family, motion, recipe, prompt, editing-tactic): refs (at most ${SITE_DIRECTION_REFS_MAX}), one per selected reference {itemId, takes:[palette|type|layout|imagery|mood]|skip:"why" (<= ${SITE_DIRECTION_SKIP_MAX} chars)}, naming only items the person selected (fonts go in typePair, never in refs); ordered frames from one video (selected stills) are one entry: sequence:[itemId, next frame, ...] (itemId first, at most ${SITE_DIRECTION_SEQUENCE_MAX}) shares its takes or skip, and only the first frame may be palette.from; palette {source:derived|exact|given|default, from: palette ref (derived/exact)}; typePair {display, body} (<= ${SITE_DIRECTION_TYPE_MAX} chars); spacing tight|regular|airy; sections [{key, pattern (<= ${SITE_DIRECTION_PATTERN_MAX} chars)}] each, ${SITE_DIRECTION_PATTERNS_MIN} distinct patterns, or one per section when fewer. Scroll via data-sc-*. Acts: data-sc-act=scrub|pin|pan|flow + data-sc-span=0.5..10 with one child <div data-sc-stage class="sc-stage">; scrubbed video: <img class="sc-stage__poster" src=stash:..> + <video data-sc-scrub src=stash:..>. Inside an act: data-sc-cue="from [to [rampIn [rampOut]]]" (1-4 numbers 0..1; one enters and stays, two enter and leave; rampIn, rampOut: fractions of that window; defaults 0.18 for one, 0.3 each for two) + optional data-sc-rise=0..4, data-sc-kinetic=lines|words|chars, data-sc-reveal=up|down|left|right|iris + optional data-sc-reveal-at="from to" (0..1 of act). Default wipe: cue ramp-in (instant on held hero), else 0..0.5. Rise has no effect with kinetic. Separate layer data-sc-parallax=-2..2 (100px × rate, centered at mid-act), wide rail data-sc-pan=0..10 (0 safe, extra overflow multiples). On act: data-sc-dwell=0..1 slows middle, data-sc-drift=#rrggbb shifts page background. The hero heading and its main action read at load: in the first act their cue starts at 0 (one value, data-sc-cue="0", stays to the end of the pin). Count-up: data-sc-count="from to" (commas ok, e.g. "0 3,500"); outside an act data-sc-count-ms=0..10000, inside an act data-sc-count-at="from to" (0..1, default 0.1 0.55), eased. Linear scrub sync: data-sc-count-linear data-sc-count-at="0 1", act data-sc-clip-map="travel" ties clip to pin without dwell. Reveal anywhere: data-sc-in (no value). Staggered list: <ul data-sc-in data-sc-stagger="60"> (0..2000 ms, no unit); children need nothing. No ticker or marquee (no looping animation); data-sc-act=pan + data-sc-pan moves a row with scroll. No URL attributes. Pass mode "scroll" when the site plan asks for scroll. Removed attribute warnings: fix and retry once.`,
  read_site:
    "Read a built owner frame you made or the user selected. After rebuild ids change, read again. Returns rev, ordered pages, sections and addressable elements: page, stashId, tag, text (plain text of a text-only element, which a text op can replace; null otherwise), textRuns (mixed text, pass zero-based run to text op), href (page or page.html, optional / or ./ prefix and #fragment, #fragment alone, http(s), mailto:, tel:), alt. Detail only: scroll (all kept data-sc-* names and values, empty string for flags), resolved ({kind,src} using the public relative address or null for missing src on img/video/source), media (stash ref for video/source) and removable:false on an authored root that remove_element refuses (it is listed for its text, classes or attribute only). A listed element can still be refused in context, for example when its removal would empty its section: the error says why. The shared header and footer carry page-specific ids on every page: address them with that page's path. Filters: page (exact path); with page, either section (a key on that page, or @header / @footer) or stashId (one element of that page); never section and stashId together, and never section or stashId without page (refused: pass page as well). Get classes only with section or stashId filters (kept class tokens; classesClipped:true and clipped:true when the list was cut at 1,024 characters, the same in every detail read: a re-read shows no more, so report that limit and never claim a style change you could not see in full) and every image has media (its stash:<itemId>#<part> reference, null when it has none, e.g. a placeholder). A stashId read returns just that element's record with its fragment, even in a long section (pages[].sectionsOmitted counts section summaries left out to keep it, clipped:true marks long text, href or alt cut); an unknown, wrapper or ambiguous id is refused as change_site would refuse it. Page and whole-site reads have no classes. Every read carries theme: palette (the site's palette colours; class names bg-p1, text-p2 … use them), fonts ({itemId, role: display|body|extra} in the order of the fonts op), colors (up to 24 {rgb,count} literal colours used in classes, most used first, shared header and footer counted once; unverified:true marks known-unsafe colours (best effort): never map them) and named (up to 12 named Tailwind colour tokens such as text-white with count and up to 6 places {page, section key, @header, @footer or null}); theme.truncated:true when some were left out. The result is capped at 20,000 bytes: when truncated is true, read again narrowed to a page, section or stashId before acting, and never guess an address you did not read. Read before a structural, copy or style change; it changes nothing and spends no edit unit.",
  change_site:
    "Pass owner frameId, expectRev from read_site and 1..50 ordered ops: {op:\"scroll\",page,stashId,name:\"data-sc-reveal\",value:null} (allowed data-sc-* only, null removes, string sets, empty for flags), {op:\"text\",page,stashId,text}, {op:\"attr\",page,stashId,name:\"href\"|\"alt\",value}, {op:\"section\",key,html,name?} (replace a section), {op:\"insert\",page,html,name?,label?,position}, {op:\"remove_section\",key}, {op:\"move\",key,position} (same page), {op:\"remove_element\",page,stashId}, and the style ops: {op:\"class\",page,stashId,add?,remove?} (up to 16 Tailwind tokens each, at least one: a size, colour, weight or spacing), {op:\"palette\",colors?,recolor?} (colors: 1..12 #rrggbb, the new palette p1..p12; recolor: 1..24 {from,to} #rrggbb pairs replacing a literal colour in every class, header and footer too; one or both), {op:\"fonts\",itemIds} (1..3 font-family library item ids, in role order display, body, extra; the site's whole font list) and {op:\"media\",page,stashId,src} (swaps the source of one existing <img>, src a stash:<itemId>#<part> reference, never a URL; to add an image or change the layout around it, replace its section with a section op; a media op on anything but an image, or on a scroll stage poster, is refused with bad_value). position is one of {after:key}, {before:key}, {at:\"start\"|\"end\"}, {afterLabel}, {beforeLabel} (an earlier insert's label on the same page). Addresses refer to the rev you read; same HTML rules as build_site. Repeated entries: section and insert take rows, not html (see its schema; at most 300; expanded, a section must fit 40,000 characters and 6,000 nodes, else the call is refused with the numbers). Toggle panel, no script: <button popovertarget=\"anchor-x\"> and <div popover=\"auto\" id=\"anchor-x\"> on one page (Esc or a click outside closes it); a missing or duplicate target is refused. Use a style op instead of a rebuild or section rewrite when only classes, colours, fonts or one image change: it keeps every other byte. Atomic batch: one version or none. Check scroll settings via read_site. Errors with a code end with [code <code>, operation <n>] (operation 2 is the third op); a whole-call refusal has no operation. Stale expectRev (the error names the current rev): read again before retrying. needs_rebuild: the site's files no longer match its stored description: tell the user a rebuild from that description is needed (it drops hand edits); never rebuild for a targeted change. no_effect: the op changes nothing (a token already present or absent, a class that makes no CSS on this site, an unchanged palette list with no effective recolor, a recolor colour not used by any class, or a palette or font list that drops a pN or font slot a class still uses: remove or replace that class in the same batch); fix the op from a fresh read, do not resend it. class_conflict: a token sets the same property at the same variant as one already there (text-6xl beside text-5xl; p-4 with px-6, or text-5xl with md:text-7xl, is fine): remove the competing class in the same op; a recolor that would leave two equal classes on one element (e.g. text-[#111111] and text-[#222222] both mapped to one colour) is refused too: fix that element with a class op in the same call. bad_value: class: a token the sanitizer would not keep; media or fonts: use a valid image or font-family item this run may use, not a section rewrite; recolor: the colour sits where it cannot be rewritten (unverified or not): leave it out; tell the user it stays and a full change is incomplete; too many class changes: tell the user. Never rebuild or silently change part. collision: a second palette or fonts op in one call, or a second class or media op on one element (repeated text/attr ops: last wins): merge them into one. Take media and font ids only from search_library or get_selection. An op on an element a later remove_element deletes is still checked and can refuse. Spends one edit unit per call, refused or not; read_site is free.",
  duplicate_site:
    "Optional title names the make and frame. Copy a built site into a new site frame beside it, with its own make and its own copy of the current version, for a variant or remix. frameId: the site's own frame (one you made or the user selected). Changes to the copy never touch the original. Refused when the site has no built version.",
  edit_site: "Edit text, links or alt text of a built site by data-stash-id. One new version per call; refused when rev is not current (the error names the current rev).",
  rebuild_site_section:
    "Replace one section of a built site by its key, on any page (the keys come from build_site's pages[].sections[].key, or from get_selection's site.pages for a selected site frame). Same HTML rules as build_site. Every other section, the shared header and footer, and every other page stay exactly as they are, text edits included. One new version per call; refused when rev is not current, or when an older site uses the key for two sections (then rebuild the whole site).",
};
