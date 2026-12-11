/**
 * Canvas frames -> SiteSpec (Maker-D). Pure: frames in, spec out; the build route reads the frames through the
 * canvas peer. Rules (docs/CONTRACT.md "Site rules"):
 * - The make's site frames are grouped by `frame.page` (0 = index); inside a page, frames sorted by top then left;
 *   one frame = one full-width section that keeps the frame's aspect ratio.
 * - Children keep their place as percent of the frame, in z order (orderIndex). Text sizes and radii are in `cqw`
 *   (the section is an inline-size container), so the layout scales with the window like the frame scales on the canvas.
 * - Positions come from nodeCss/frameLocalBox (Maker-A), the same drawing the canvas and the PNG export use.
 * - Styles become Tailwind arbitrary classes (the strict CSP refuses inline styles). Text is escaped data.
 * - Scroll mode (roadmap "Settled design" 8, scroll.md S4) gives each frame a scroll role from what it holds:
 *   a frame mostly covered by one video becomes a pinned scrub act (the video follows the scroll, its texts fade in
 *   as cues); a text-only frame after the first becomes a short pinned act whose lines reveal in turn; every other
 *   frame (the first one included) stays in the flow and its texts and images rise in once on entry. The frame's
 *   own layout is kept inside each act, so the page still reads like the canvas.
 */
import { escAttr, escText } from "@stash/maker/site";
import { SITE_SECTION_HTML_MAX, type FrameNode, type LayerNode, type NativeNode, type ShapeNode, type SiteMode, type SiteSpec, type TextNode } from "@stash/schema";
import { frameLocalBox } from "../node-css";

export interface SiteFrame {
  frame: FrameNode;
  children: NativeNode[];
}

const num = (n: number, digits = 3) => String(Number(n.toFixed(digits)));
const pct = (part: number, whole: number) => `${num((part / whole) * 100)}%`;
const cqw = (px: number, frameWidth: number) => `${num((px / frameWidth) * 100)}cqw`;
const hex = (h: string) => h.toLowerCase();

function placeClasses(frame: FrameNode, n: NativeNode): string[] {
  const box = frameLocalBox(frame, n);
  const out = [
    "absolute",
    `left-[${pct(box.left, frame.width)}]`,
    `top-[${pct(box.top, frame.height)}]`,
    `w-[${pct(box.width, frame.width)}]`,
    n.type === "shape" && n.shape === "line" ? "h-0" : `h-[${pct(box.height, frame.height)}]`,
  ];
  if (n.opacity !== undefined && n.opacity < 1) out.push(`opacity-[${num(n.opacity, 2)}]`);
  if (n.angle) out.push(`rotate-[${num(n.angle, 2)}deg]`);
  return out;
}

function textTag(n: TextNode, state: { h1: boolean }): string {
  if (n.fontSize >= 40) {
    if (!state.h1) return (state.h1 = true), "h1";
    return "h2";
  }
  return n.fontSize >= 28 ? "h3" : "p";
}

function textHtml(frame: FrameNode, n: TextNode, fontSlot: number | null, state: { h1: boolean }): string {
  const cls = [
    ...placeClasses(frame, n),
    "m-0",
    fontSlot ? `font-f${fontSlot}` : null,
    `text-[length:${cqw(n.fontSize, frame.width)}]`,
    `font-[${n.fontWeight}]`,
    n.fontStyle === "italic" ? "italic" : null,
    `leading-[${num(n.lineHeight, 2)}]`,
    n.letterSpacing ? `tracking-[${num(n.letterSpacing, 3)}em]` : null,
    `text-[color:${hex(n.color)}]`,
    `text-${n.align}`,
    n.textTransform && n.textTransform !== "none" ? n.textTransform : null,
    "whitespace-pre-wrap",
    "break-words",
  ].filter(Boolean);
  const tag = textTag(n, state);
  return `<${tag} class="${escAttr(cls.join(" "))}">${escText(n.text)}</${tag}>`;
}

function layerHtml(frame: FrameNode, n: LayerNode): string {
  const cls = [...placeClasses(frame, n), `object-${n.fit}`, n.radius ? `rounded-[${cqw(n.radius, frame.width)}]` : null].filter(Boolean).join(" ");
  const src = `stash:${n.itemId}${n.part ? `#${n.part}` : ""}`;
  if (n.mediaKind === "video") return `<video class="${escAttr(cls)}" src="${escAttr(src)}" autoplay muted loop playsinline></video>`;
  return `<img class="${escAttr(cls)}" src="${escAttr(src)}" alt="${escAttr(n.name)}">`;
}

function shapeClasses(frame: FrameNode, n: ShapeNode): string[] {
  const out = placeClasses(frame, n);
  const stroke = n.stroke && n.strokeWidth > 0 ? cqw(n.strokeWidth, frame.width) : null;
  if (n.shape === "line") return [...out, `border-t-[length:${stroke ?? "1px"}]`, `border-[color:${hex(n.stroke ?? "#000000")}]`];
  if (n.fill) out.push(`bg-[${hex(n.fill)}]`);
  if (stroke) out.push(`border-[length:${stroke}]`, `border-[color:${hex(n.stroke!)}]`, "box-border");
  out.push(n.shape === "ellipse" ? "rounded-full" : n.radius ? `rounded-[${cqw(n.radius, frame.width)}]` : "rounded-none");
  return out;
}

function childHtml(frame: FrameNode, n: NativeNode, fontSlot: (id: string | null) => number | null, state: { h1: boolean }): string {
  if (n.type === "text") return textHtml(frame, n, fontSlot(n.fontItemId), state);
  if (n.type === "layer") return layerHtml(frame, n);
  if (n.type === "shape") return `<div class="${escAttr(shapeClasses(frame, n).join(" "))}"></div>`;
  const label = n.label ? ` aria-label="${escAttr(n.label)}" role="img"` : "";
  return `<div class="${escAttr([...placeClasses(frame, n), `bg-[${hex(n.hex)}]`, `rounded-[${cqw(16, frame.width)}]`].join(" "))}"${label}></div>`;
}

/** `<tag ...` with `attrs` added right after the tag name. */
const withAttrs = (html: string, attrs: string) => (attrs ? html.replace(/^<([a-z0-9]+)/, `<$1 ${attrs}`) : html);

export type ScrollRole = "scrub" | "pin" | "flow";

/** The video layer that covers at least half of the frame (the largest), if any. */
export function scrubLayer(frame: FrameNode, children: readonly NativeNode[]): LayerNode | null {
  let best: { n: LayerNode; area: number } | null = null;
  for (const c of children) {
    if (c.type !== "layer" || c.mediaKind !== "video" || c.visible === false) continue;
    const b = frameLocalBox(frame, c);
    const w = Math.max(0, Math.min(b.left + b.width, frame.width) - Math.max(b.left, 0));
    const h = Math.max(0, Math.min(b.top + b.height, frame.height) - Math.max(b.top, 0));
    const area = w * h;
    if (area >= 0.5 * frame.width * frame.height && (!best || area > best.area)) best = { n: c, area };
  }
  return best?.n ?? null;
}

/** Scroll role of one frame (see the header). `first` = the first frame of its page. */
export function scrollRole(frame: FrameNode, children: readonly NativeNode[], first: boolean): ScrollRole {
  if (scrubLayer(frame, children)) return "scrub";
  const shown = children.filter((c) => c.visible !== false);
  if (!first && shown.length > 0 && shown.every((c) => c.type === "text")) return "pin";
  return "flow";
}

/**
 * Cue enter points: the first text at 0.12, each next one a little later, never past 0.6. In the page's first section
 * every text enters at 0, so the runtime holds it from load (Stash patch 1): the hero reads before any scroll.
 */
const cueAt = (i: number, first: boolean) => (first ? "0" : num(Math.min(0.12 + i * 0.1, 0.6), 2));

const byOrder = (a: { orderIndex: string }, b: { orderIndex: string }) => (a.orderIndex < b.orderIndex ? -1 : a.orderIndex > b.orderIndex ? 1 : 0);

export class SiteFromCanvasError extends Error {}

/** One page per frame `page` number; one section per frame. Font items of text nodes become f1..f3 in first-use order. */
export function siteSpecFromFrames(input: { title: string; frames: readonly SiteFrame[]; palette?: readonly string[]; mode?: SiteMode }): SiteSpec {
  const scroll = input.mode === "scroll";
  // A page view (S3a-2a decision 7: a `sitePage`) draws a built page; it is never a section source.
  const frames = input.frames.filter((f) => f.frame.makeType === "site" && f.frame.visible !== false && typeof f.frame.sitePage !== "string");
  if (!frames.length) throw new SiteFromCanvasError("the make has no site frames on the canvas");
  const fontIds: string[] = [];
  const fontSlot = (id: string | null) => {
    if (!id) return null;
    if (!fontIds.includes(id) && fontIds.length < 3) fontIds.push(id);
    const i = fontIds.indexOf(id);
    return i < 0 ? null : i + 1;
  };
  const pages = new Map<number, SiteFrame[]>();
  for (const f of frames) pages.set(f.frame.page, [...(pages.get(f.frame.page) ?? []), f]);
  const ordered = [...pages.entries()].sort((a, b) => a[0] - b[0]).slice(0, 6);
  const palette = new Set<string>(input.palette ?? []);
  const specPages = ordered.map(([page, list], pi) => {
    const state = { h1: false };
    const sorted = [...list].sort((a, b) => a.frame.top - a.frame.height / 2 - (b.frame.top - b.frame.height / 2) || a.frame.left - b.frame.left).slice(0, 24);
    const sections = sorted.map(({ frame, children }, si) => {
      const bg = frame.background ? hex(frame.background) : "#ffffff";
      const shown = children.filter((c) => c.visible !== false).sort(byOrder);
      const aspect = `aspect-[${Math.round(frame.width)}/${Math.round(frame.height)}]`;
      const name = frame.name.trim().slice(0, 80) || `Section ${si + 1}`;
      const role: ScrollRole | null = scroll ? scrollRole(frame, shown, si === 0) : null;
      const scrub = role === "scrub" ? scrubLayer(frame, shown) : null;
      let texts = 0;
      const kids = shown
        .filter((c) => c !== scrub)
        .map((c) => {
          if (c.type === "swatch") palette.add(hex(c.hex));
          const html = childHtml(frame, c, fontSlot, state);
          if (!role) return html;
          if (c.type === "text") {
            const at = cueAt(texts++, si === 0);
            if (role === "scrub") return withAttrs(html, `data-sc-cue="${at}"`);
            if (role === "pin") return withAttrs(html, `data-sc-kinetic="lines" data-sc-cue="${at}"`);
            return withAttrs(html, "data-sc-in");
          }
          return role === "flow" && c.type === "layer" ? withAttrs(html, "data-sc-in") : html;
        });
      let html: string;
      if (!role || role === "flow") {
        const cls = ["relative", "w-full", "overflow-hidden", "[container-type:inline-size]", aspect, `bg-[${bg}]`];
        html = `<div class="${cls.join(" ")}">${kids.join("")}</div>`;
      } else {
        // The frame's layout, as large as fits the pinned viewport, centred on the stage.
        const fit = `w-[min(100%,calc(100svh*${num(frame.width / frame.height, 4)}))]`;
        const box = `<div class="relative ${fit} ${aspect} [container-type:inline-size]">${kids.join("")}</div>`;
        const layer = `<div class="absolute inset-0 z-[1] grid place-items-center">${box}</div>`;
        if (scrub) {
          const src = escAttr(`stash:${scrub.itemId}${scrub.part ? `#${scrub.part}` : ""}`);
          const media = `<img class="sc-stage__poster" src="${src}" alt=""><video data-sc-scrub muted playsinline src="${src}"></video>`;
          html = `<div data-sc-act="scrub" data-sc-span="3" data-sc-dwell="0.5" class="relative w-full bg-[${bg}]"><div data-sc-stage class="sc-stage bg-[${bg}]">${media}${layer}</div></div>`;
        } else {
          html = `<div data-sc-act="pin" data-sc-span="1.5" class="relative w-full bg-[${bg}]"><div data-sc-stage class="sc-stage bg-[${bg}]">${layer}</div></div>`;
        }
      }
      // Refuse here, with a message, rather than build and then fail on the spec's size cap (audit #138).
      if (html.length > SITE_SECTION_HTML_MAX) throw new SiteFromCanvasError(`frame "${name}" has too many layers to build as one section; split it into two frames`);
      return { name, html };
    });
    const first = sorted[0]!.frame.name.trim();
    const path = pi === 0 ? "index" : `page-${page}`;
    return { path, title: (pi === 0 ? input.title : first || `Page ${page}`).slice(0, 120), sections };
  });
  return {
    title: input.title.slice(0, 120),
    lang: "en",
    palette: [...palette].filter((h) => /^#[0-9a-f]{6}([0-9a-f]{2})?$/.test(h)).slice(0, 12),
    fontItemIds: fontIds,
    pages: specPages,
    mode: scroll ? "scroll" : "static",
  };
}
