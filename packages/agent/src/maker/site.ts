/**
 * Maker agent handlers, area "site" (owner: Maker-D). Inputs arrive parsed with the @stash/schema maker
 * schemas. Rules: CONTRACT "Maker layer: agent tools" (own or selected nodes only, untrusted text, per-run caps).
 *
 * build_site: spends one siteBuilds unit, then uses the given site frame (own or selected) or creates one at a free
 * spot, makes sure the frame has a make (POST /makes, then links the frame), and posts the spec to the site build
 * route. The web route sanitizes the HTML and checks every stash: media ref and font against the run's allowed set.
 * edit_site: spends one siteEdits unit, checks the make belongs to this run's canvas, then posts the edits (409 on a
 * stale rev comes back as a plain error that names the current rev). A frame this call created is removed again when
 * the make cannot be created.
 * rebuild_site_section: spends one siteEdits unit, same authority as edit_site, then posts one keyed section's new HTML;
 * the route splices it into the current rev and leaves every other section's bytes alone.
 */
import { agentEditRefusal, createFrame, findFreeCentre, getFrame, removeOwnNodes, setFrameMake, type OpOrigin } from "@stash/doc";
import { framePreset, MakeResponseSchema, SiteStateSchema, SiteWriteResponseSchema, type AgentToolInput } from "@stash/schema";
import type { z } from "zod";
import { ToolError } from "../errors";
import { takeMakerBudget, untrusted, type ToolContext, type ToolHandlers } from "../tools";

type Names = "build_site" | "edit_site" | "rebuild_site_section";
const PRESET = "site-desktop";

const originOf = (ctx: ToolContext): OpOrigin => `agent:${ctx.config.agentName}`;

async function api<T>(ctx: ToolContext, path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await ctx.api(path, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new ToolError("the Stash House web API is not reachable");
  }
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const o = json && typeof json === "object" ? (json as Record<string, unknown>) : {};
    const msg = typeof o.error === "string" && o.error ? o.error.slice(0, 300) : res.status === 501 ? "this part of the site maker is not available yet" : `HTTP ${res.status}`;
    throw new ToolError(typeof o.rev === "number" ? `${msg} (current rev ${o.rev})` : msg);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new ToolError("the Stash House web API sent an answer the site tools cannot read");
  return parsed.data;
}

function canvasOf(ctx: ToolContext) {
  if (ctx.config.scope.type !== "canvas" || !ctx.canvas) throw new ToolError("site tools work only in a canvas chat");
  return { doc: ctx.canvas, canvasId: ctx.config.scope.canvasId };
}

/** The site frame to build into: the given one (own or selected, a site frame), else a new one at a free spot. */
function siteFrame(ctx: ToolContext, input: AgentToolInput<"build_site">): { id: string; makeId: string | null; created: boolean } {
  const { doc } = canvasOf(ctx);
  if (input.frameId) {
    const why = agentEditRefusal(doc, input.frameId, originOf(ctx), ctx.config.context.selectedNodeIds);
    if (why) throw new ToolError(`${why}. Build into a frame you made or the user selected, or leave frameId out.`);
    const frame = getFrame(doc, input.frameId);
    if (!frame) throw new ToolError(`node ${input.frameId} is not a frame`);
    if (frame.makeType !== "site") throw new ToolError(`frame ${input.frameId} is a ${frame.makeType} frame, not a site frame`);
    return { id: frame.id, makeId: frame.makeId, created: false };
  }
  takeMakerBudget(ctx, "nodes");
  const preset = framePreset(PRESET)!;
  const at = findFreeCentre(doc, { near: { x: 0, y: 0 }, width: preset.width, height: preset.height });
  const id = createFrame(doc, { makeType: "site", presetId: PRESET, name: input.title, x: at.x, y: at.y }, originOf(ctx));
  return { id, makeId: null, created: true };
}

/** A make on this run's canvas whose frame is unlocked and own or selected (audit 2026-12-09), else a ToolError. */
async function ownSiteMake(ctx: ToolContext, makeId: string, hint: string): Promise<void> {
  const { doc, canvasId } = canvasOf(ctx);
  const state = await api(ctx, `/makes/${makeId}/site`, SiteStateSchema);
  if (state.canvasId !== canvasId) throw new ToolError(`make ${makeId} is not on this canvas`);
  const frame = getFrame(doc, state.frameId);
  if (!frame || frame.makeId !== makeId) throw new ToolError(`make ${makeId} has no frame on this canvas`);
  const why = agentEditRefusal(doc, frame.id, originOf(ctx), ctx.config.context.selectedNodeIds);
  if (why) throw new ToolError(`${why}. ${hint}`);
}

export const handlers: Pick<ToolHandlers, Names> = {
  async build_site(ctx, input) {
    takeMakerBudget(ctx, "siteBuilds");
    const { doc, canvasId } = canvasOf(ctx);
    const frame = siteFrame(ctx, input);
    let makeId = frame.makeId;
    let expectRev: number | undefined;
    if (!makeId) {
      let make;
      try {
        ({ make } = await api(ctx, "/makes", MakeResponseSchema, { canvasId, frameId: frame.id, makeType: "site", title: input.title }));
      } catch (e) {
        // No make, no site: do not leave an empty frame behind on the canvas.
        if (frame.created) removeOwnNodes(doc, [frame.id], originOf(ctx));
        throw e;
      }
      setFrameMake(doc, frame.id, make.id, originOf(ctx));
      await ctx.flush?.();
      makeId = make.id;
      expectRev = make.rev;
    } else {
      // An existing make must be this frame's own (audit 2026-12-09): a frame's makeId is canvas data, not proof.
      const state = await api(ctx, `/makes/${makeId}/site`, SiteStateSchema);
      if (state.canvasId !== canvasId || state.frameId !== frame.id) throw new ToolError(`make ${makeId} does not belong to frame ${frame.id}`);
    }
    const spec = { title: input.title, lang: "en", palette: input.palette ?? [], fontItemIds: input.fontItemIds ?? [], pages: input.pages, mode: input.mode ?? siteModeOf(input.pages) };
    const out = await api(ctx, `/makes/${makeId}/site/build`, SiteWriteResponseSchema, { source: "spec", spec, ...(expectRev === undefined ? {} : { expectRev }) });
    return untrusted({
      makeId,
      frameId: frame.id,
      frameCreated: frame.created,
      rev: out.version.rev,
      pages: out.version.pages.map((p) => ({ path: p.path, title: p.title, preview: `/makes/site/${makeId}/${out.version.rev}/${p.file}` })),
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
};

/**
 * Scroll mode when any section marks up a scroll act (data-sc-act), for a build_site call that gives no mode.
 * The site's plan can also ask for scroll mode; the build route applies that.
 */
export function siteModeOf(pages: readonly { sections: readonly { html: string }[] }[]): "static" | "scroll" {
  return pages.some((p) => p.sections.some((s) => /<[a-z][^>]*\sdata-sc-act\s*=/i.test(s.html))) ? "scroll" : "static";
}

export const descriptions: Record<Names, string> = {
  build_site:
    "Build a site from Tailwind-classed HTML sections (sanitized: no scripts, no inline handlers; media as stash:<itemId>#<part>). Give each section the key from the user's site plan when there is one (rebuild_site_section uses it). Uses frameId (a site frame you made or the user selected) or creates a site frame. Returns makeId and rev; the user sees it in desktop, tablet and phone frames. Scroll site: mark sections with data-sc-* attributes and the builder adds a pinned scroll runtime (you never write a script). Allowed: data-sc-act=scrub|pin|pan|flow + data-sc-span=0.5..10 on a section with one child <div data-sc-stage class=\"sc-stage\">; a scrubbed video is <img class=\"sc-stage__poster\" src=stash:..> + <video data-sc-scrub src=stash:..> in the stage; data-sc-cue=\"enter [leave] [hold]\" (0..1), data-sc-kinetic=lines|words|chars, data-sc-reveal=up|down|left|right|iris, data-sc-in, data-sc-stagger, data-sc-parallax, data-sc-pan, data-sc-count, data-sc-dwell, data-sc-drift=#rrggbb. No URL attributes. Pass mode \"scroll\" when the user's site plan asks for a scroll site.",
  edit_site: "Edit text, links or alt text of a built site by data-stash-id. One new version per call; refused when rev is not current (the error names the current rev).",
  rebuild_site_section:
    "Replace one section of a built site by its key (the section keys come from build_site's pages[].sections[].key). Same HTML rules as build_site. Every other section stays exactly as it is, text edits included. One new version per call; refused when rev is not current.",
};
