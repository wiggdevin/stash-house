import { type MotionDoc, type MotionPlan, memberCounts, motionAssets, motionFonts, motionPage, planMotion, renderMotion, readMotionMarkup, validateMotionSpec } from "@stash/maker/motion-studio";
import { appPath, type MotionStudioSpec } from "@stash/schema";

export function copyText(spec: MotionStudioSpec, el: import("@stash/maker/motion-studio").MotionEl) {
  const slot = spec.slots.find(s => s.id === el.slot);
  const text = slot?.kind === "text" ? slot.value : el.children.map(c => typeof c === "string" ? c : c.tag === "br" ? "\n" : "").join("");
  return text.replaceAll("{brand.name}", () => spec.brand?.name ?? "");
}

/** What a picture or video shows, in the words kept with its slot. */
function altOf(spec: MotionStudioSpec, el: import("@stash/maker/motion-studio").MotionEl) {
  const slot = spec.slots.find(s => s.id === el.slot);
  return slot && "alt" in slot ? slot.alt.trim() : "";
}

/** All words a visitor reads in a part, on one line. Words of parts next to each other are kept apart. */
function wordsIn(spec: MotionStudioSpec, el: import("@stash/maker/motion-studio").MotionEl): string {
  const inside = (e: typeof el): string => {
    const own = e === el ? "" : e.attrs.find(([key]) => key === "aria-label")?.[1].trim();
    if (e.attrs.some(([key, value]) => key === "aria-hidden" && value === "true")) return "";
    const text = own || (e.slot ? altOf(spec, e) || copyText(spec, e) : e.children.map(c => typeof c === "string" ? c : c.tag === "br" ? " " : inside(c)).join(""));
    return e.part ? ` ${text} ` : text;
  };
  return inside(el).replaceAll("{brand.name}", () => spec.brand?.name ?? "").replace(/\s+/g, " ").trim();
}

/** The label people gave a part. One of only spaces is none. */
const labelOf = (spec: MotionStudioSpec, el: import("@stash/maker/motion-studio").MotionEl) =>
  spec.slots.find(s => s.id === el.slot)?.label?.trim() || el.attrs.find(([key]) => key === "aria-label")?.[1].trim();

/** The only rights a piece's frame has. Never add `allow-same-origin`. */
export const SANDBOX = "allow-scripts";

export function buildPreview({ spec: input, urls }: { spec: MotionStudioSpec; urls: Record<string, string> }) {
  const checked = validateMotionSpec(input);
  if (!checked.ok) throw new Error(checked.errors[0]?.message ?? "Invalid component");
  const { spec } = checked;
  const { markup } = readMotionMarkup(spec.html);
  const counts = memberCounts(spec, markup);
  const parents = new Map<string, string | null>();
  const names = new Map<string, string>();
  const groups = new Map(Object.entries(markup.groups));
  for (const [id, { parent, el }] of markup.parts) {
    parents.set(id, parent);
    const label = labelOf(spec, el);
    names.set(id, label ? `${label} (${id})` : id);
    if (Object.hasOwn(counts, id)) {
      const members = Array.from({ length: counts[id]! }, (_, i) => `${id}.${i}`);
      groups.set(id, members);
      const words = copyText(spec, el).split(/\s+/).filter(Boolean);
      const segments = new Intl.Segmenter("en");
      const units = spec.splits?.[id]?.by === "characters" ? words.flatMap(w => Array.from(segments.segment(w), s => s.segment)) : words;
      for (const [i, member] of members.entries()) {
        parents.set(member, id);
        names.set(member, `${units[i]} · ${id} ${i + 1}`);
      }
    }
  }
  // Only the client's resolved assets, never URLs taken from the model's spec.
  const assets: Record<string, string> = {};
  const origins = new Set<string>();
  for (const { key, kind, label } of motionAssets(spec)) {
    if (kind === "audio") continue;
    const raw = urls[key];
    if (!raw) throw new Error(`Missing media for ${label}.`);
    const url = new URL(appPath(raw), location.href);
    if (url.protocol === "blob:") throw new Error("Temporary blob links do not work in the preview. Upload the file again.");
    // The offline fixture embeds real files. Never allow active document types.
    if (!/^data:(?:image\/(?:png|jpeg|webp|avif)|video\/(?:webm|mp4));base64,[a-z0-9+/]+=*$/i.test(raw)) {
      if (!/^https?:$/.test(url.protocol) || url.origin !== location.origin) throw new Error(`Invalid media address for ${label}.`);
      origins.add(url.origin);
    }
    assets[key] = url.href;
  }
  for (const { key, label } of motionFonts(spec)) {
    const url = urls[key];
    if (!url) continue; // The server leaves out a font that is not installed there; the next one in the stack is shown.
    if (!/^data:font\/woff2;base64,[a-z0-9+/]+=*$/i.test(url)) throw new Error(`Invalid font address for ${label}.`);
    assets[key] = url;
  }
  const page = motionPage(spec, assets, { mediaOrigins: [...origins] });
  const { doc } = renderMotion(spec, assets, { sound: false });
  const plan = planMotion(doc, counts);
  // The piece as its visitors get it, without the editor's bridge.
  const live = () => motionPage(spec, assets, { mediaOrigins: [...origins], interactive: true });
  return { spec, doc, plan, markup, names, groups, parents, html: withBridge(page, stretchedBoxes(doc, plan)), live };
}

const ACTS: Record<string, string> = { hover: "hover", press: "press and hold", click: "click" };
/** What a person can try on the piece, in one plain line. */
export function interactionsLine({ spec, doc, markup }: Pick<Preview, "spec" | "doc" | "markup">, still: boolean) {
  const name = (id: string) => {
    const el = markup.parts.get(id)!.el;
    const label = labelOf(spec, el);
    // A part with no label goes by its words, and those can be a paragraph.
    const words = Array.from(label || wordsIn(spec, el) || id);
    return `“${words.length > 40 ? `${words.slice(0, 39).join("").trimEnd()}…` : words.join("")}”`;
  };
  const acts = [...new Set(doc.interactions.filter(i => Object.hasOwn(ACTS, i.trigger))
    .map(i => `${ACTS[i.trigger]} ${i.part === undefined ? "the piece" : name(i.part)}`))];
  const has = (trigger: string) => doc.interactions.some(i => i.trigger === trigger);
  const text = acts.length ? `Try it: ${acts.join(", ")}. Tab reaches them too.` :
    `No hover, press or click. It ${has("loop") ? "only loops" : has("load") || has("inview") ? "only plays on load" : "only moves as the page scrolls"}.`;
  return `${text}${(doc.clocks?.length ?? 0) > 1 ? " Each keeps its own state." : ""}${has("scroll") ? " Scrolling can’t be tried here." : ""}${still ? " Reduced motion is on: nothing autoplays and changes are instant." : ""}`;
}

/** What `motionAt` needs to tell the box of each stretched text at a time, and nothing more. */
function stretchedBoxes({ fit, rest, clocks }: Pick<MotionDoc, "fit" | "rest" | "clocks">, plan: MotionPlan) {
  const ids = Object.keys(fit).filter(id => fit[id]?.mode === "stretch");
  const pick = <T>(from: Record<string, T> | undefined) =>
    Object.fromEntries(["x", "y", "width", "height"].flatMap(prop => from?.[prop] === undefined ? [] : [[prop, from[prop]]]));
  return {
    clocks,
    rest: Object.fromEntries(ids.map(id => [id, pick(rest[id])])),
    plan: Object.fromEntries(ids.map(id => [id, pick(plan[id])])),
  };
}

// The player keeps its functions to itself, so the preview's own copy hands out the one that knows where things are.
// The line breaks set the anchor apart from copy: the page writes that on one line.
const PLAYER_END = "return { mountMotion };\n})();\nconst player = ";
function withBridge(page: string, stretched: object): string {
  const at = page.lastIndexOf(PLAYER_END), end = page.lastIndexOf("</body>");
  if (at < 0 || end < at) throw new Error("The preview cannot read the player.");
  const json = JSON.stringify(stretched).replace(/[<>&\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `${page.slice(0, at)}window.__motionAt = motionAt; ${page.slice(at, end)}${hitAreas}<script>window.__stretched = ${json};</script>${bridge}${page.slice(end)}`;
}
export type Preview = ReturnType<typeof buildPreview>;

export function pathTo(preview: Preview, leaf: string) {
  const path: string[] = [];
  for (let id: string | null | undefined = leaf; id; id = preview.parents.get(id)) path.unshift(id);
  return path;
}

export function pick(selected: string[], id: string, add: boolean) {
  if (!add) return [id];
  return selected.includes(id) ? selected.filter(p => p !== id) : [...selected, id];
}

// Static code only. motionPage handles escaping, CSP and reducedMotion: "ignore".
// This document has an opaque origin. It can answer geometry queries but never
// issues edit commands. The host owns pointer capture and the selection.
//
// A click, the hover and the frames go by what a person sees. The browser alone cannot tell: it finds parts at opacity 0,
// and the element of a stretched text is a line box several times taller than its lettering.
// Every part can be pointed at here, whatever the piece says, and a stretched text is found all round its element too:
// its letters may reach past it.
const hitAreas = `<style>.sm-stage *{pointer-events:auto!important}.sm-stage [data-stretched]::after{content:"";position:absolute;inset:-1em}</style>`;
const bridge = `<script>
(() => {
  const nodes = new Map(Array.from(document.querySelectorAll("[data-part]"), el => [el.dataset.part, el]));
  const api = window.__motion;
  let channel, latest = 0, watched = [], cursor = null;
  const post = data => parent.postMessage({ ...data, channel }, "*");
  const moving = new Map();
  const partOf = el => el.closest("[data-part]");

  // Where a stretched text is: its box from the piece's own numbers, and "from", which takes its parent's pixels to the page's.
  let places = new Map();
  for (const id of Object.keys(__stretched.rest)) nodes.get(id)?.setAttribute("data-stretched", "");
  function place(el) {
    const id = el.dataset.part;
    if (!Object.hasOwn(__stretched.rest, id)) return null;
    let known = places.get(el);
    if (!known) {
      const own = el.style.transform;
      const at = (x, y) => {
        el.style.transform = "translate(" + x + "px, " + y + "px) scale(0)";
        const r = el.getBoundingClientRect();
        return [r.x, r.y];
      };
      const o = at(0, 0), x = at(1000, 0), y = at(0, 1000);
      el.style.transform = own;
      const from = new DOMMatrix([(x[0] - o[0]) / 1000, (x[1] - o[1]) / 1000, (y[0] - o[0]) / 1000, (y[1] - o[1]) / 1000, o[0], o[1]]);
      const v = __motionAt(__stretched, __stretched.plan, player.currentMs())[id];
      const left = v.x ?? 0, top = v.y ?? 0, w = v.width ?? 0, h = v.height ?? 0;
      const corners = [[left, top], [left + w, top], [left, top + h], [left + w, top + h]].map(([x, y]) => from.transformPoint({ x, y }));
      const xs = corners.map(c => c.x), ys = corners.map(c => c.y);
      places.set(el, known = { from, box: { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) } });
    }
    return known;
  }
  function seen(el) {
    if (getComputedStyle(el).visibility === "hidden") return 0;
    let share = 1;
    for (let up = el; up; up = up.parentElement) share *= parseFloat(getComputedStyle(up).opacity || 1);
    return share > 0.01 ? share : 0;
  }
  /** The part of its box that no parent overflow or inset clip cuts off, or null when nothing of it shows. */
  function boxOf(el) {
    if (!seen(el)) return null;
    let { left, top, right, bottom } = place(el)?.box ?? el.getBoundingClientRect();
    const wide = right > left, tall = bottom > top;
    for (let up = el; up && up !== document.body; up = up.parentElement) {
      const s = getComputedStyle(up);
      const cp = s.clipPath;
      const m = cp && cp !== "none" ? /^inset\\(([^)]+)\\)/.exec(cp) : null;
      const clipsOverflow = up !== el && ((s.overflowX || "visible") !== "visible" || (s.overflowY || "visible") !== "visible");
      if (!m && !clipsOverflow) continue;
      const r = up.getBoundingClientRect();
      if (clipsOverflow) {
        left = Math.max(left, r.left); top = Math.max(top, r.top); right = Math.min(right, r.right); bottom = Math.min(bottom, r.bottom);
      }
      if (m) {
        const toks = m[1].split(/\\s+round\\b/i)[0].trim().split(/\\s+/).filter(Boolean);
        if (toks.length >= 1 && toks.length <= 4) {
          const raw = [toks[0], toks[1] ?? toks[0], toks[2] ?? toks[0], toks[3] ?? toks[1] ?? toks[0]];
          const dims = [r.height, r.width, r.height, r.width];
          const vals = [];
          for (let j = 0; j < 4; j++) {
            const tok = raw[j], n = parseFloat(tok);
            if (!Number.isFinite(n) || !(tok.endsWith("%") || tok === "0" || tok.endsWith("px"))) break;
            vals.push(Math.min(dims[j], Math.max(0, tok.endsWith("%") ? (n / 100) * dims[j] : n)));
          }
          if (vals.length === 4) {
            left = Math.max(left, r.left + vals[3]);
            top = Math.max(top, r.top + vals[0]);
            right = Math.min(right, r.right - vals[1]);
            bottom = Math.min(bottom, r.bottom - vals[2]);
          }
        }
      }
    }
    if (right < left || bottom < top || (wide && right === left) || (tall && bottom === top)) return null;
    return { x: left, y: top, width: right - left, height: bottom - top };
  }

  const pen = document.createElement("canvas");
  pen.width = pen.height = 5;
  /** Whether a letter of this part, and not just its box, is under the point. */
  function lettered(el, p) {
    const at = place(el);
    if (at) {
      const x = pen.getContext("2d", { willReadFrequently: true }), s = getComputedStyle(el);
      const m = at.from.multiply(new DOMMatrix(s.transform));
      x.setTransform(1, 0, 0, 1, 0, 0);
      x.clearRect(0, 0, 5, 5);
      x.font = s.fontStyle + " " + s.fontWeight + " " + s.fontSize + " " + s.fontFamily;
      if ("letterSpacing" in x) x.letterSpacing = s.letterSpacing === "normal" ? "0px" : s.letterSpacing;
      x.setTransform(m.a, m.b, m.c, m.d, m.e - p.x + 2.5, m.f - p.y + 2.5);
      // Its baseline is two font sizes below its top.
      x.fillText(el.innerText, 0, 2 * parseFloat(s.fontSize));
      return x.getImageData(0, 0, 5, 5).data.some((v, i) => i % 4 === 3 && v > 60);
    }
    return textsOf(el).some(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return Array.from(range.getClientRects()).some(r => p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom);
    });
  }
  function textsOf(el) {
    const out = [], walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const node = walk.currentNode;
      if (node.data.trim() && partOf(node.parentElement) === el && !node.parentElement.closest(".sm-say")) out.push(node);
    }
    return out;
  }
  const alpha = color => color === "transparent" ? 0 : Number(/^(?:rgba|hsla)\\(.*,\\s*([\\d.]+)\\)$|\\/\\s*([\\d.]+)\\)$/.exec(color)?.slice(1).find(Boolean) ?? 1);
  /** How much of what lies under it an element hides: 1 for a picture or a full colour. */
  function cover(el) {
    if (/^(IMG|VIDEO)$/.test(el.tagName)) return 1;
    const s = getComputedStyle(el);
    return s.backgroundImage !== "none" ? 1 : alpha(s.backgroundColor);
  }

  /**
   * The part a person points at. Down through the pile until something hides the rest: the first with a letter under the
   * point, else the smallest. A part that shows nothing of its own, such as a group, only counts when nothing else is there.
   */
  function hit(p) {
    if (!p) return null;
    const pile = new Map();
    for (const el of document.elementsFromPoint(p.x, p.y)) {
      const part = partOf(el);
      if (part) pile.set(part, [...(pile.get(part) ?? []), el]);
    }
    const found = [], empty = [];
    for (const [el, under] of pile) {
      const box = boxOf(el);
      if (!box || p.x < box.x || p.y < box.y || p.x > box.x + box.width || p.y > box.y + box.height) continue;
      const s = getComputedStyle(el), hides = Math.max(...under.map(cover));
      const texts = alpha(s.color) > 0 && textsOf(el).length > 0, size = box.width * box.height;
      if (texts && lettered(el, p)) return el.dataset.part;
      const drawn = texts || hides > 0 || s.boxShadow !== "none" || ["Top", "Right", "Bottom", "Left"].some(side => parseFloat(s["border" + side + "Width"]) > 0);
      (drawn ? found : empty).push({ id: el.dataset.part, size });
      if (hides * seen(el) > 0.5) break;
    }
    return (found.length ? found : empty).sort((a, b) => a.size - b.size)[0]?.id ?? null;
  }
  function offset(m) {
    places = new Map();
    if (!Array.isArray(m.ids) || m.ids.length > nodes.size || !m.ids.every(id => nodes.has(id)) ||
        ![m.x, m.y].every(v => Number.isFinite(v) && Math.abs(v) <= 16384)) return;
    for (const [node, value] of moving) node.style.translate = value;
    moving.clear();
    for (const id of new Set(m.ids)) {
      const node = nodes.get(id);
      const [x, y] = getComputedStyle(node).translate.split(" ").map(parseFloat);
      moving.set(node, node.style.translate);
      node.style.translate = ((x || 0) + m.x) + "px " + ((y || 0) + m.y) + "px";
    }
    places = new Map();
    measure();
  }
  function measure() {
    const hover = hit(cursor), ids = new Set(watched);
    for (let node = nodes.get(hover); node; node = node.parentElement) {
      if (node.dataset.part) ids.add(node.dataset.part);
    }
    const boxes = [];
    for (const id of ids) {
      const node = nodes.get(id), box = node && boxOf(node);
      if (box) boxes.push({ id, ...box });
    }
    post({ type: "bounds", boxes, hover, seq: latest });
  }
  addEventListener("message", async event => {
    const m = event.data;
    if (event.source !== parent || !m || typeof m.channel !== "string") return;
    if (m.type === "init" && !channel) channel = m.channel;
    if (m.channel !== channel) return;
    try {
      if (m.type === "init") {
        await api.ready();
        post({ type: "ready" });
      } else if (m.type === "seek") {
        latest = m.seq;
        places = new Map();
        await api.seek(m.t);
        places = new Map();
        if (m.seq !== latest) return;
        post({ type: "settled", seq: latest });
        if (watched.length || cursor) measure();
      } else if (m.type === "offset") {
        offset(m);
      } else if (m.type === "watch") {
        watched = m.ids;
        measure();
      } else if (m.type === "hover") {
        cursor = m.point;
        measure();
      } else if (m.type === "hit") {
        post({ type: "hit", id: hit(m.point), ticket: m.ticket });
      }
    } catch (e) {
      if (e.message !== "a later move replaced this one") post({ type: "error", message: String(e.message) });
    }
  });
})();
</script>`;
