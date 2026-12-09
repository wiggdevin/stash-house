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
 * rebuild_site_section: spends one siteEdits unit, same authority as edit_site, then posts one keyed section's new HTML;
 * the route splices it into the current rev and leaves every other section's bytes alone.
 * read_site (S3b-2b decision 7): no unit spent; the exact owner frame's make (selectedSite), the read projection of the
 * site GET, the binding checked again after the answer, then whole records cut to SITE_READ_MAX_BYTES of tool text.
 * change_site (S3b-2b decision 6): spends one siteEdits unit before work and never gives it back; the exact owner
 * frame's make (selectedSite), the 1 MiB body cap, then one POST to the batch route with the caller's expectRev.
 */
import { agentEditRefusal, createFrame, findFreeCentre, frameChildIds, getFrame, isSitePageView, removeOwnNodes, setFrameMake, sitePageViewRefusal, type OpOrigin } from "@stash/doc";
import { framePreset, MakeIdSchema, MakeResponseSchema, SITE_READ_MAX_BYTES, SITE_SPEC_KEPT_WARNINGS, SiteReadSchema, SiteStateSchema, SiteWriteResponseSchema, type AgentToolInput, type SiteRead, type SiteReadFragment, type SiteState } from "@stash/schema";
import type { z } from "zod";
import { ToolError } from "../errors";
import { bandOf } from "../placement";
import { refundMakerBudget, takeMakerBudget, untrusted, type ToolContext, type ToolHandlers } from "../tools";

type Names = "build_site" | "edit_site" | "rebuild_site_section" | "read_site" | "change_site";
/** The web route's JSON body limit (JSON_BODY_MAX): a larger change body is refused here, before the POST. */
export const SITE_CHANGE_BODY_MAX = 1 << 20;
const PRESET = "site-desktop";

const originOf = (ctx: ToolContext): OpOrigin => `agent:${ctx.config.agentName}`;

/** The web API answered with a non-2xx status: a clear refusal. A transport or parse fault is a plain ToolError. */
class SiteRefusal extends ToolError {}
/** The frame got another make while this call built. */
class LinkTaken extends Error {
  constructor(readonly makeId: string) {
    super("link taken");
  }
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
    throw new SiteRefusal(typeof o.rev === "number" ? `${msg} (current rev ${o.rev})` : msg);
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
    const near = band ? { x: band.x + band.width / 2, y: band.y + band.height / 2 } : { x: 0, y: 0 };
    const at = findFreeCentre(doc, { near, width: preset.width, height: preset.height });
    const id = createFrame(doc, { makeType: "site", presetId: PRESET, name: input.title, x: at.x, y: at.y }, originOf(ctx));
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
  if (why) throw new ToolError(`${why}. The site's own frame is "${frame.name.slice(0, 80)}" (${frame.id}); a selected page view does not count. ${hint}`);
}

export const handlers: Pick<ToolHandlers, Names> = {
  async build_site(ctx, input) {
    takeMakerBudget(ctx, "siteBuilds");
    let frame: ReturnType<typeof siteFrame> | undefined;
    // Undo for a call that wrote no rev: the build back, and a frame this call made removed (and its node back).
    // Returns false when that frame could not be removed.
    const undo = async (): Promise<boolean> => {
      refundMakerBudget(ctx, "siteBuilds");
      if (!frame?.created || !ctx.canvas) return true;
      const gone = removeOwnNodes(ctx.canvas, [frame.id], originOf(ctx)).removed.includes(frame.id);
      if (gone) refundMakerBudget(ctx, "nodes");
      await ctx.flush?.();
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
      setFrameMake(doc, frame!.id, makeId, originOf(ctx));
      await ctx.flush?.();
    };
    /** Delete the make only when this call made it and it is still untouched (rev 0); never another writer's. */
    const dropOwnDraft = async () => {
      if (!makeCreated) return;
      const now = await api(ctx, `/makes/${makeId}/site`, SiteStateSchema).catch(() => null);
      if (now && now.rev === 0) await ctx.api(`/makes/${makeId}`, { method: "DELETE" }).catch(() => null);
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
      throw e;
    }
    try {
      await link();
    } catch (e) {
      if (e instanceof ToolError) throw e;
      if (e instanceof LinkTaken) throw new ToolError(`the site was built (make ${makeId}, rev ${out.version.rev}) but another site was linked to frame ${frame.id} meanwhile (make ${e.makeId}); the frame keeps that one`);
      throw new ToolError(`the site was built (make ${makeId}, rev ${out.version.rev}) but frame ${frame.id} is gone from the canvas`);
    }
    return untrusted({
      makeId,
      frameId: frame.id,
      frameCreated: frame.created,
      rev: out.version.rev,
      // Pages and section keys from the stored spec: the one canonical spec the build used (decision 3).
      pages: pagesOf(out.state).map((p, i) => ({ ...p, preview: `/makes/site/${makeId}/${out.version.rev}/${out.version.pages[i]?.file ?? `${p.path}.html`}` })),
      warnings: out.version.warnings,
      note: out.version.note,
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
    return untrusted({ makeId: input.makeId, rev: out.version.rev, note: out.version.note, warnings: out.version.warnings });
  },

  async read_site(ctx, input) {
    if (input.section !== undefined && input.page === undefined) throw new ToolError("a section filter needs its page: pass page as well");
    const site = await selectedSite(ctx, input.frameId);
    if (!site) throw new ToolError(notOwner(input.frameId, "Nothing was read"));
    const q = new URLSearchParams({ view: "read", ...(input.page ? { page: input.page } : {}), ...(input.section ? { section: input.section } : {}) });
    let read: SiteRead;
    try {
      read = await api(ctx, `/makes/${site.makeId}/site?${q}`, SiteReadSchema);
    } catch (e) {
      // Our own bound make's refusal (unknown filter, not built, needs rebuild); never another make's data.
      if (e instanceof SiteRefusal && boundSiteMake(ctx, input.frameId) === site.makeId) throw new ToolError(`read_site: ${e.message}`);
      throw new ToolError(`the site of frame ${input.frameId} could not be read. Nothing was read.`);
    }
    if (read.makeId !== site.makeId || boundSiteMake(ctx, input.frameId) !== site.makeId) throw new ToolError(`the site of frame ${input.frameId} changed while it was read. Nothing was read.`);
    return cappedRead(read);
  },

  async change_site(ctx, input) {
    takeMakerBudget(ctx, "siteEdits");
    const site = await selectedSite(ctx, input.frameId);
    if (!site) throw new ToolError(notOwner(input.frameId, "Nothing was changed"));
    const body = { expectRev: input.expectRev, ops: input.ops };
    const bytes = Buffer.byteLength(JSON.stringify(body));
    if (bytes > SITE_CHANGE_BODY_MAX) throw new ToolError(`the change is ${bytes} bytes; one change_site call takes at most ${SITE_CHANGE_BODY_MAX} bytes (1 MiB). Nothing was changed.`);
    // selectedSite checked the binding after its answer; nothing was awaited since. Check once more before the POST.
    if (boundSiteMake(ctx, input.frameId) !== site.makeId) throw new ToolError(notOwner(input.frameId, "Nothing was changed"));
    const out = await api(ctx, `/makes/${site.makeId}/site/change`, SiteWriteResponseSchema, body);
    return untrusted({ makeId: site.makeId, rev: out.version.rev, note: out.version.note, warnings: out.version.warnings, ...(out.unchanged ? { unchanged: true } : {}) });
  },
};

const notOwner = (frameId: string, nothing: string) =>
  `frame ${frameId} is not the unlocked own frame of a built site you made or the user selected (a page view does not count). ${nothing}.`;

/**
 * The read as tool text within SITE_READ_MAX_BYTES (UTF-8, prefix included): page summaries, then each fragment and
 * its elements, in order, as whole records. A cut fragment is marked incomplete; the note says to narrow the read.
 */
export function cappedRead(read: SiteRead): string {
  type Rec = { kind: "page"; i: number } | { kind: "frag"; f: number } | { kind: "el"; f: number; e: number };
  const recs: Rec[] = [...read.pages.map((_, i) => ({ kind: "page" as const, i }))];
  read.fragments.forEach((frag, f) => {
    recs.push({ kind: "frag", f });
    frag.elements.forEach((_, e) => recs.push({ kind: "el", f, e }));
  });
  const shown = (k: number): string => {
    const pages: SiteRead["pages"] = [];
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
        ? { note: `Cut at the ${SITE_READ_MAX_BYTES}-byte read limit: ${shownEls} of ${allEls} elements and ${fragments.length} of ${allFrags} fragments shown. Before acting, read again narrowed to one page (and one section, @header or @footer); never guess an address you did not read.` }
        : {}),
      pages,
      fragments,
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
    "Build a site from Tailwind-classed HTML sections (sanitized: no scripts, no inline handlers; media as stash:<itemId>#<part>). Pages: one page unless the person asks for more or names pages; at most six. The home page is \"index\"; other paths are short lower-case words (\"programs\", \"contact\"). Every section has a site-unique key (from the user's site plan when there is one); build_site returns them as pages[].sections[].key and rebuild_site_section uses them. With more than one page, give a shared header (built on every page) whose <nav> links to every page by path, e.g. href=\"programs\" (the current page is marked for you), and a shared footer; pass them as header and footer, each {html}, and never repeat them inside page sections. In-page links go only to anchor ids that exist: put id=\"anchor-<word>\" on stable section containers and link href=\"#anchor-<word>\" or href=\"programs#anchor-<word>\"; any other id is removed. Uses frameId (a site frame you made or the user selected). A start card request (context.siteStart) builds into that frame only: leave frameId out; it is refused, never moved, when the frame changed. Without frameId and without siteStart it creates a site frame. Returns makeId and rev; the user sees it in desktop, tablet and phone frames. Scroll site: mark sections with data-sc-* attributes (any data-sc-* makes a scroll site) and the builder adds a pinned scroll runtime (you never write a script). Acts: data-sc-act=scrub|pin|pan|flow + data-sc-span=0.5..10 on a section with one child <div data-sc-stage class=\"sc-stage\">; a scrubbed video is <img class=\"sc-stage__poster\" src=stash:..> + <video data-sc-scrub src=stash:..> in the stage. Inside an act: data-sc-cue=\"from [to [rampIn [rampOut]]]\" (1-4 numbers 0..1; a later from reveals later, e.g. \"0.3 0.8\") + optional data-sc-rise=0..4, data-sc-kinetic=lines|words|chars, data-sc-reveal=up|down|left|right|iris + optional data-sc-reveal-at=\"from to\" (0..1, e.g. \"0.3 0.7\" for a delayed reveal), data-sc-parallax=-2..2, data-sc-pan=0..10, data-sc-dwell=0..1, data-sc-drift=#rrggbb. Count-up number: data-sc-count=\"from to\" (two numbers, commas allowed, e.g. \"0 3,500\"); outside an act it counts once on entry over data-sc-count-ms=0..10000, inside an act across data-sc-count-at=\"from to\" (0..1). Reveal on entry, anywhere: data-sc-in (no value). Staggered list: data-sc-in data-sc-stagger=0..2000 (ms, no unit) on the same parent element, e.g. <ul data-sc-in data-sc-stagger=\"60\">; its children need nothing. Ticker or marquee movement is not supported (no looping animation); data-sc-act=pan + data-sc-pan moves a row with the scroll instead. No URL attributes. Pass mode \"scroll\" when the user's site plan asks for a scroll site. A removed attribute comes back in warnings with its allowed values: fix it and retry once (build_site with the same frameId, or rebuild_site_section) before you tell Devin an effect is missing.",
  read_site:
    "Read the built site of a site frame (frameId: its own frame, one you made or the user selected; not a page view). Returns rev, pages with their ordered section keys and names, and per page each fragment in document order (the page's copy of the shared header, its sections, the footer copy) with the elements an operation may address: page, stashId, tag, text (plain text of a text-only element, which a text op can replace; null otherwise), href (links), alt (images) and removable:false on an authored root that remove_element refuses (it is listed for its text or attribute only). A listed element can still be refused in context, for example when its removal would empty its section: the error says why. The shared header and footer carry page-specific ids on every page: address them with that page's path. Filter with page (exact path) and section (a key on that page, or @header / @footer). The result is capped at 20,000 bytes: when truncated is true, read again narrowed to a page or section before acting, and never guess an address you did not read. Read before a structural or copy change; it changes nothing and spends no edit unit.",
  change_site:
    "Change the built site of a site frame in one call: frameId (its own frame, as for read_site), expectRev (the rev you read) and ops, an ordered list of 1..50 of: {op:\"text\",page,stashId,text}, {op:\"attr\",page,stashId,name:\"href\"|\"alt\",value}, {op:\"section\",key,html,name?} (replace a section), {op:\"insert\",page,html,name?,label?,position}, {op:\"remove_section\",key}, {op:\"move\",key,position} (same page) and {op:\"remove_element\",page,stashId}. position is one of {after:key}, {before:key}, {at:\"start\"|\"end\"}, {afterLabel}, {beforeLabel} (an earlier insert's label on the same page). Addresses refer to the rev you read; same HTML rules as build_site. All ops make exactly one new version, or none: a refused op refuses the whole call and its error names the operation index (operation 2 is the third op). Refused when expectRev is not current (the error names the current rev): read again before retrying. Spends one edit unit per call.",
  edit_site: "Edit text, links or alt text of a built site by data-stash-id. One new version per call; refused when rev is not current (the error names the current rev).",
  rebuild_site_section:
    "Replace one section of a built site by its key, on any page (the keys come from build_site's pages[].sections[].key, or from get_selection's site.pages for a selected site frame). Same HTML rules as build_site. Every other section, the shared header and footer, and every other page stay exactly as they are, text edits included. One new version per call; refused when rev is not current, or when an older site uses the key for two sections (then rebuild the whole site).",
};
