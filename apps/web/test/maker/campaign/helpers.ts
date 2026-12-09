/**
 * Fetch fixture for the campaign tests: the brand panels' items, POST /api/makes that mints a make, and a compose-ad
 * route that answers like the real one (buildAdSpec + composeAd on the fixture items). Every call is recorded.
 */
import { buildAdSpec, composeAd } from "@stash/maker/ad";
import { summaryFromItem } from "@/canvas/summary";
import { toSource } from "@/maker/brand/sources";
import { mockFetch, ITEMS, type Call } from "../brand/helpers";

let seq = 0;
const makeId = () => `m_${(++seq).toString(16).padStart(32, "0")}`;

export type RouteOpts = {
  /** Answer compose-ad for this make with an error status instead. */
  failFor?: (makeId: string) => number | null;
  /** Answer POST /api/makes/ad-specs with this error status instead. */
  failCommit?: number;
  /** Runs while the ad-specs store request is out (the canvas changing during the commit). */
  onCommit?: () => void;
};

export function mockMakes(opts: RouteOpts = {}): Call[] {
  return mockFetch((c) => {
    if (c.url === "/api/makes" && c.method === "POST") {
      const b = c.body as { canvasId: string; frameId: string; makeType: string; title: string };
      const now = new Date(0).toISOString();
      return Response.json({
        make: { id: makeId(), canvasId: b.canvasId, frameId: b.frameId, makeType: b.makeType, title: b.title, status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: now, updatedAt: now },
      });
    }
    if (c.url === "/api/makes/ad-specs" && c.method === "POST") {
      if (opts.failCommit) return Response.json({ error: "store failed" }, { status: opts.failCommit });
      opts.onCommit?.();
      const b = c.body as { items: { makeId: string }[] };
      return Response.json({ stored: b.items.map((i) => ({ makeId: i.makeId, rev: 1 })) });
    }
    const m = /^\/api\/makes\/([^/]+)\/brand-kit$/.exec(c.url);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      const fail = opts.failFor?.(id) ?? null;
      if (fail) return Response.json({ error: "compose failed" }, { status: fail });
      const b = c.body as { width: number; height: number; headline: string; subline?: string; cta?: string; templateId?: never; backgroundItemId?: string };
      const src = (iid?: string) => {
        const it = iid ? ITEMS.find((i) => i.id === iid) : undefined;
        return it ? toSource(summaryFromItem(it), it) : null;
      };
      const built = buildAdSpec({ frame: b, headline: b.headline, subline: b.subline, cta: b.cta, templateId: b.templateId, background: src(b.backgroundItemId) });
      const { plan } = composeAd(built.spec, b);
      return Response.json({ makeId: id, spec: built.spec, madeFrom: built.madeFrom, plan, notes: built.notes });
    }
    return null;
  });
}

import { LOCAL, addText, createFrame, createUndoManager, frameChildren, setFrameMake, setLocked } from "@stash/doc";
import type { AdTemplateId, TextNode } from "@stash/schema";
import type * as Y from "yjs";
import { applyPlan } from "@/maker/brand/apply";
import { planAd, type AdInputs } from "@/maker/brand/use-ad";
import { campaignBriefSource } from "@/genui/lib/campaign/source";
import { pinCampaignBrief } from "@/maker/campaign/pin";

export const CANVAS = "c-campaign";
export const baseInputs = (headline: string, templateId: AdTemplateId | null = null): AdInputs => ({
  headline,
  subline: "Slow mornings",
  cta: "Shop now",
  templateId,
  backgroundItemId: "fx-photo",
  componentItemIds: [],
  colors: "auto",
  fontItemId: "auto",
});

/** An ad frame composed the way compose_ad leaves it: its own make, the plan laid out. */
export async function composedFrame(doc: Y.Doc, presetId: "ad-square" | "ad-story", x: number, input: AdInputs, name?: string) {
  const id = createFrame(doc, { makeType: "ad", presetId, x, y: 0, ...(name ? { name } : {}) }, LOCAL);
  const p = await planAd(doc, CANVAS, { id }, input, []);
  if (p.makeId) setFrameMake(doc, id, p.makeId, LOCAL);
  applyPlan(doc, id, "ad.", p.background, p.plan);
  return id;
}

export const textOf = (doc: Y.Doc, frameId: string, name: string) => (frameChildren(doc, frameId).find((n) => n.name === name) as TextNode | undefined)?.text;

/**
 * The done-check fixture: a square on overlay and a story, both composed with headline "Old light" and a library
 * background; the story's ad.cta is locked and a hand-added text node sits on it; the brief is pinned to both.
 */
export async function campaignFixture(doc: Y.Doc) {
  const square = await composedFrame(doc, "ad-square", 0, baseInputs("Old light", "overlay"), "Ad · Square");
  const story = await composedFrame(doc, "ad-story", 1400, baseInputs("Old light"), "Ad · Story");
  const cta = frameChildren(doc, story).find((n) => n.name === "ad.cta")!;
  setLocked(doc, [cta.id], true, LOCAL);
  const note = addText(doc, { frameId: story, x: 40, y: 40, width: 300, height: 60, text: "Hand note", name: "My note" }, LOCAL);
  const source = campaignBriefSource({ name: "Spring drop", frameIds: [square, story], headline: "Old light", subline: "Slow mornings", cta: "Shop now" });
  const pinned = pinCampaignBrief(doc, source, { state: { backgroundItemId: "fx-photo" } });
  if (!pinned.ok) throw new Error(pinned.message);
  const undo = createUndoManager(doc, LOCAL);
  return { square, story, ctaId: cta.id, note, panelId: pinned.id, source, undo };
}
