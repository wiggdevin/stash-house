import { LOCAL, addText, createFrame, createUndoManager, frameChildren, setFrameMake, setLocked } from "@stash/doc";
import { buildAdSpec, composeAd } from "@stash/maker/ad";
import type { AdTemplateId, TextNode } from "@stash/schema";
import type * as Y from "yjs";
import { summaryFromItem } from "@/canvas/summary";
import { campaignBriefSource } from "@/genui/lib/campaign/source";
import { applyPlan } from "@/maker/brand/apply";
import { toSource } from "@/maker/brand/sources";
import { planAd, type AdInputs } from "@/maker/brand/use-ad";
import { pinCampaignBrief } from "@/maker/campaign/pin";
import { ITEMS, mockFetch, type Call } from "../brand/helpers";

let seq = 0;
const makeId = () => `m_${(++seq).toString(16).padStart(32, "0")}`;

export type RouteOpts = { failFor?: (makeId: string) => number | null; failCommit?: number; onCommit?: () => void };

export function mockMakes(opts: RouteOpts = {}): Call[] {
  return mockFetch((c) => {
    if (c.url === "/api/makes" && c.method === "POST") {
      const b = c.body as { canvasId: string; frameId: string; makeType: string; title: string };
      const now = new Date(0).toISOString();
      return Response.json({ make: { id: makeId(), ...b, status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: now, updatedAt: now } });
    }
    if (c.url === "/api/makes/ad-specs" && c.method === "POST") {
      if (opts.failCommit) return Response.json({ error: "store failed" }, { status: opts.failCommit });
      opts.onCommit?.();
      return Response.json({ stored: (c.body as { items: { makeId: string }[] }).items.map((i) => ({ makeId: i.makeId, rev: 1 })) });
    }
    const m = /^\/api\/makes\/([^/]+)\/brand-kit$/.exec(c.url);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      const fail = opts.failFor?.(id) ?? null;
      if (fail) return Response.json({ error: "compose failed" }, { status: fail });
      const b = c.body as { width: number; height: number; headline: string; subline?: string; cta?: string; templateId?: never; backgroundItemId?: string };
      const it = b.backgroundItemId ? ITEMS.find((i) => i.id === b.backgroundItemId) : undefined;
      const built = buildAdSpec({ frame: b, headline: b.headline, subline: b.subline, cta: b.cta, templateId: b.templateId, background: it ? toSource(summaryFromItem(it), it) : null });
      return Response.json({ makeId: id, spec: built.spec, madeFrom: built.madeFrom, plan: composeAd(built.spec, b).plan, notes: built.notes });
    }
    return null;
  });
}

export const CANVAS = "c-campaign";
export const baseInputs = (headline: string, templateId: AdTemplateId | null = null): AdInputs => ({
  headline, subline: "Slow mornings", cta: "Shop now", templateId, backgroundItemId: "fx-photo", componentItemIds: [], colors: "auto", fontItemId: "auto",
});

export async function composedFrame(doc: Y.Doc, presetId: "ad-square" | "ad-story", x: number, input: AdInputs, name?: string) {
  const id = createFrame(doc, { makeType: "ad", presetId, x, y: 0, ...(name ? { name } : {}) }, LOCAL);
  const p = await planAd(doc, CANVAS, { id }, input, []);
  if (p.makeId) setFrameMake(doc, id, p.makeId, LOCAL);
  applyPlan(doc, id, "ad.", p.background, p.plan);
  return id;
}

export const textOf = (doc: Y.Doc, frameId: string, name: string) => (frameChildren(doc, frameId).find((n) => n.name === name) as TextNode | undefined)?.text;

export async function campaignFixture(doc: Y.Doc) {
  const square = await composedFrame(doc, "ad-square", 0, baseInputs("Old light", "overlay"), "Ad · Square");
  const story = await composedFrame(doc, "ad-story", 1400, baseInputs("Old light"), "Ad · Story");
  const cta = frameChildren(doc, story).find((n) => n.name === "ad.cta")!;
  setLocked(doc, [cta.id], true, LOCAL);
  const note = addText(doc, { frameId: story, x: 40, y: 40, width: 300, height: 60, text: "Hand note", name: "My note" }, LOCAL);
  const source = campaignBriefSource({ name: "Spring drop", frameIds: [square, story], headline: "Old light", subline: "Slow mornings", cta: "Shop now" });
  const pinned = pinCampaignBrief(doc, source, { state: { backgroundItemId: "fx-photo" } });
  if (!pinned.ok) throw new Error(pinned.message);
  return { square, story, ctaId: cta.id, note, panelId: pinned.id, source, undo: createUndoManager(doc, LOCAL) };
}
