/**
 * The one path every SVG takes before it is drawn (review B1, B2): an inline <svg> on the page or the text of an SVG
 * file. Injected with chrome.scripting.executeScript, so it is self-contained: no imports, nothing from module scope.
 *
 * 1. Budget first, before any clone, computed style or serialisation: at most 2,000 elements, 32 levels deep and
 *    200,000 characters of markup (names, attribute values and text), referenced definitions included.
 * 2. A new SVG is written as a string from an allow-list. Only SVG-namespace elements named in ELEMENTS; any other
 *    element (style, script, foreignObject, image, a, animate*, set, filter, pattern, an HTML element...) refuses the
 *    whole SVG, it is not stripped. Attributes not in ATTRS (class, data-*, aria-*, xmlns:*...) are dropped. Refused:
 *    an event attribute, xml:base, an href that is not a same-document `#id`, a backslash in a kept value, and any
 *    url( other than url(#id). The style attribute is never copied; its declarations of STYLED properties are written
 *    as attributes after the same value check.
 * 3. On the page, each element's computed COMPUTED properties are written as attributes (so currentColor and page CSS
 *    survive), and so is what decides what is drawn (last batch B2): an element with computed display:none is dropped
 *    with its subtree (inside defs, clipPath, mask, symbol and gradients it is kept, as display="none"); computed visibility is written
 *    (hidden or collapse as hidden, visible as visible, since a child can override its parent); the TYPED properties are
 *    written after a check of their value (a keyword, or a number or length list), one that fails refuses the SVG; a
 *    computed CSS transform on an element in MOVES is written as transform="matrix(a b c d e f)" with its origin folded
 *    in (view-box: user space; fill-box and content-box: the element's getBBox) and the source transform is never
 *    copied; a 3D matrix, another transform-box, a z origin or the separate rotate, translate or scale refuses. The outer
 *    <svg> keeps its own attributes (its CSS transform is the page's box, not the drawing). No style attribute is ever
 *    written. A file is parsed with DOMParser as image/svg+xml in an inert document (no computed style there); a parse
 *    error refuses it.
 * 4. `url(#id)` and `href="#id"` targets outside the SVG are looked up in the same document, followed at most 3 levels,
 *    counted in the same budget, and must be allowed SVG elements themselves.
 * 5. Size: the drawn (page) or intrinsic (width, height, viewBox) size; over 4,096 px on a side is refused.
 */
export function rebuildSvg(index: number, hash: number, text: string | null): { svg: string; w: number; h: number } | { refused: string; why: string } | { error: string } {
  const REFUSED = "This SVG cannot be stashed";
  const SVG = "http://www.w3.org/2000/svg";
  const XLINK = "http://www.w3.org/1999/xlink";
  const XML = "http://www.w3.org/XML/1998/namespace";
  const MAX_ELEMENTS = 2000;
  const MAX_DEPTH = 32;
  const MAX_CHARS = 200_000;
  const MAX_LEVELS = 3;
  const MAX_SIDE = 4096;
  const MAX_FILE = 1_000_000;
  const ELEMENTS = new Set(["svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan", "defs", "linearGradient", "radialGradient", "stop", "clipPath", "mask", "use", "title", "desc", "symbol"]);
  const TEXTUAL = new Set(["text", "tspan", "title", "desc"]);
  const ATTRS = new Set(
    "viewBox preserveAspectRatio x y width height x1 y1 x2 y2 cx cy r rx ry fx fy fr d points pathLength transform fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset opacity color clip-path clip-rule clipPathUnits mask maskUnits maskContentUnits font-family font-size font-weight font-style text-anchor dominant-baseline alignment-baseline letter-spacing word-spacing dx dy rotate textLength lengthAdjust offset stop-color stop-opacity gradientUnits gradientTransform spreadMethod visibility display refX refY overflow vector-effect paint-order shape-rendering".split(" "),
  );
  const COMPUTED = ["fill", "stroke", "stroke-width", "opacity", "fill-opacity", "stroke-opacity", "color", "font-family", "font-size", "font-weight"];
  const STYLED = new Set([...COMPUTED, "stop-color", "stop-opacity", "fill-rule", "clip-rule", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset", "display", "visibility"]);
  const ID = /^[A-Za-z_][\w.:-]{0,199}$/;
  // Last batch B2. Where display:none does not drop (definitions are not drawn where they stand).
  const KEEP = new Set(["defs", "clipPath", "mask", "symbol", "linearGradient", "radialGradient"]);
  // Elements whose computed transform is drawn (a gradient reports its gradientTransform there: left alone).
  const MOVES = new Set(["g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "use", "clipPath"]);
  const NUM = "-?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?";
  const LEN = new RegExp(`^${NUM}(?:px|%)?$`, "i");
  const keyword = (...k: string[]) => (v: string) => k.includes(v);
  const TYPED: [string, (v: string) => boolean][] = [
    ["fill-rule", keyword("nonzero", "evenodd")],
    ["clip-rule", keyword("nonzero", "evenodd")],
    ["stroke-linecap", keyword("butt", "round", "square")],
    ["stroke-linejoin", keyword("miter", "miter-clip", "round", "bevel", "arcs")],
    ["stroke-miterlimit", (v) => new RegExp(`^${NUM}$`, "i").test(v)],
    ["stroke-dasharray", (v) => v === "none" || v.split(/\s*,\s*|\s+/).every((p) => LEN.test(p))],
    ["stroke-dashoffset", (v) => LEN.test(v)],
  ];
  const MATRIX = new RegExp(`^matrix\\(\\s*(${NUM})\\s*,\\s*(${NUM})\\s*,\\s*(${NUM})\\s*,\\s*(${NUM})\\s*,\\s*(${NUM})\\s*,\\s*(${NUM})\\s*\\)$`, "i");
  const PX = new RegExp(`^(${NUM})px$`, "i");
  type Node0 = { nodeType?: number; data?: string; localName?: string; tagName?: string; namespaceURI?: string | null; attributes?: ArrayLike<{ name: string; value: string; localName?: string; namespaceURI?: string | null }>; childNodes?: ArrayLike<Node0>; children?: ArrayLike<Node0>; getBoundingClientRect?(): { width: number; height: number }; getBBox?(): { x: number; y: number }; outerHTML?: string };
  type Doc0 = { getElementById(id: string): Node0 | null };
  const no = (why: string): never => {
    throw { refusal: why };
  };
  const nameOf = (n: Node0) => n.localName ?? String(n.tagName ?? "").toLowerCase();
  const kids = (n: Node0) => Array.from((n.childNodes ?? n.children ?? []) as ArrayLike<Node0>);
  const isElement = (n: Node0) => n.nodeType === 1 || n.nodeType === undefined;

  // 1. The budget, shared by the SVG and every definition it pulls in. A bounded walk: it stops at the first excess.
  let elements = 0;
  let chars = 0;
  const count = (root: Node0) => {
    const stack: [Node0, number][] = [[root, 1]];
    while (stack.length) {
      const [n, depth] = stack.pop()!;
      if (++elements > MAX_ELEMENTS) no("more than 2,000 elements");
      if (depth > MAX_DEPTH) no("more than 32 levels deep");
      chars += 2 * nameOf(n).length + 5;
      for (const a of Array.from(n.attributes ?? [])) {
        chars += a.name.length + a.value.length + 4;
        if (chars > MAX_CHARS) no("more than 200,000 characters");
      }
      for (const k of kids(n)) {
        if (isElement(k)) stack.push([k, depth + 1]);
        else chars += 1 + (k.data ?? "").length;
        if (chars > MAX_CHARS) no("more than 200,000 characters");
      }
    }
  };

  // 2. The rebuild, as an escaped string.
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const wanted: string[] = [];
  const value = (name: string, v: string): string => {
    if (v.includes("\\")) no(`a backslash in ${name}`);
    const canon = v.replace(/url\(\s*(["']?)#([\w.:-]+)\1\s*\)/gi, (_m, _q, id: string) => {
      wanted.push(id);
      return `url(#${id})`;
    });
    if (/url\s*\(/i.test(canon.replace(/url\(#[\w.:-]+\)/g, ""))) no(`an outside url( in ${name}`);
    return canon;
  };
  const ids = new Set<string>();
  const fmt = (x: number) => String(Number(x.toFixed(6)));
  /** The computed 2D matrix with its transform-origin folded in: T(o) · M · T(-o), o in the element's user space. */
  const folded = (n: Node0, tf: string, get: (p: string) => string): string => {
    if (/^matrix3d\(/i.test(tf)) no("a 3D transform");
    const m = MATRIX.exec(tf);
    if (!m) no(`a transform that is not a 2D matrix`);
    const [a, b, c, d, e, f] = m!.slice(1, 7).map(Number) as [number, number, number, number, number, number];
    const o = get("transform-origin").trim().split(/\s+/);
    if (o.length < 2 || o.length > 3 || (o.length === 3 && !/^0(px)?$/.test(o[2]!))) no("a 3D or unreadable transform origin");
    const at = o.slice(0, 2).map((v) => PX.exec(v));
    if (!at[0] || !at[1]) no("a transform origin that is not in px");
    let ox = Number(at[0]![1]);
    let oy = Number(at[1]![1]);
    const box = get("transform-box").trim() || "view-box";
    if (box === "fill-box" || box === "content-box") {
      const bb = typeof n.getBBox === "function" ? n.getBBox() : null;
      if (!bb) no(`a transform-box of ${box} with no box`);
      ox += bb!.x;
      oy += bb!.y;
    } else if (box !== "view-box") no(`a transform-box of ${box.slice(0, 40)}`);
    const all = [a, b, c, d, e + ox - a * ox - c * oy, f + oy - b * ox - d * oy];
    if (!all.every(Number.isFinite)) no("a transform that is not finite");
    return `matrix(${all.map(fmt).join(" ")})`;
  };
  // Returns null when the element is not drawn (computed display:none outside definitions): dropped with its subtree.
  const rebuild = (n: Node0, live: boolean, root: boolean, inDefs = false): { name: string; attrs: Map<string, string>; inner: string } | null => {
    const name = nameOf(n);
    if (n.namespaceURI !== SVG || !ELEMENTS.has(name)) no(`a <${name}> element`);
    const attrs = new Map<string, string>();
    let style = "";
    for (const a of Array.from(n.attributes ?? [])) {
      const local = a.localName ?? a.name;
      const ns = a.namespaceURI ?? null;
      if (/^on/i.test(local)) no(`the event attribute ${a.name}`);
      if (a.name === "xml:base" || (ns === XML && local === "base")) no("xml:base");
      if (local === "href" && (ns === null || ns === XLINK)) {
        const m = /^\s*#([\w.:-]+)\s*$/.exec(a.value);
        if (!m) no("a link that is not to this document");
        wanted.push(m![1]!);
        attrs.set("href", `#${m![1]}`);
        continue;
      }
      if (ns !== null) continue; // xmlns:*, xml:space, editor namespaces: dropped
      if (a.name === "style") style = a.value;
      else if (a.name === "id") {
        if (ID.test(a.value)) {
          attrs.set("id", a.value);
          ids.add(a.value);
        }
      } else if (ATTRS.has(a.name)) attrs.set(a.name, value(a.name, a.value));
    }
    for (const decl of style.split(";")) {
      const at = decl.indexOf(":");
      const k = decl.slice(0, at).trim().toLowerCase();
      if (at < 0 || !STYLED.has(k)) continue;
      const v = decl.slice(at + 1).replace(/!important\s*$/i, "").trim();
      if (v) attrs.set(k, value(k, v));
    }
    const keep = inDefs || KEEP.has(name);
    if (live && name !== "title" && name !== "desc" && typeof getComputedStyle === "function") {
      const cs = getComputedStyle(n as unknown as Element);
      const get = (p: string) => String(cs.getPropertyValue(p) ?? "").trim();
      // A gradient stop's colour from page CSS too (only on stops: every element reports a stop-color).
      for (const p of name === "stop" ? [...COMPUTED, "stop-color", "stop-opacity"] : COMPUTED) {
        const v = cs.getPropertyValue(p);
        if (v) attrs.set(p, value(p, v));
      }
      const display = get("display");
      if (display) {
        if (display === "none" && !root && !keep) return null;
        if (!keep) attrs.delete("display");
        // Inside a definition the element is kept but not drawn (a hidden clip, mask or symbol child); the definition
        // elements and gradient stops themselves never get it.
        else if (display === "none" && !KEEP.has(name) && name !== "stop") attrs.set("display", "none");
      }
      const vis = get("visibility");
      if (vis) {
        if (!["visible", "hidden", "collapse"].includes(vis)) no(`a visibility of ${vis.slice(0, 40)}`);
        attrs.set("visibility", vis === "visible" ? "visible" : "hidden");
      }
      for (const [p, ok] of TYPED) {
        const v = get(p);
        if (!v) continue;
        if (!ok(v)) no(`a ${p} of ${v.slice(0, 40)}`);
        attrs.set(p, v.replace(/px\b/gi, ""));
      }
      if (!root && MOVES.has(name)) {
        for (const p of ["rotate", "translate", "scale"]) {
          const v = get(p);
          if (v && v !== "none") no(`a CSS ${p}`);
        }
        const tf = get("transform");
        if (tf) {
          attrs.delete("transform");
          if (tf !== "none") attrs.set("transform", folded(n, tf, get));
        }
      }
    }
    let inner = "";
    for (const k of kids(n)) {
      if (isElement(k)) {
        const c = rebuild(k, live, false, keep);
        if (c) inner += out(c);
      } else if (k.nodeType === 3 && TEXTUAL.has(name)) inner += esc(k.data ?? "");
    }
    if (root) for (const drop of ["width", "height", "x", "y"]) attrs.delete(drop);
    return { name, attrs, inner };
  };
  const out = (e: { name: string; attrs: Map<string, string>; inner: string }) =>
    `<${e.name}${Array.from(e.attrs, ([k, v]) => ` ${k}="${esc(v)}"`).join("")}>${e.inner}</${e.name}>`;
  // An intrinsic size from width/height in px (or unitless), else the viewBox, else the CSS default 300 × 150.
  const intrinsic = (n: Node0): { w: number; h: number } => {
    const get = (k: string) => Array.from(n.attributes ?? []).find((a) => a.name === k)?.value ?? "";
    const px = (s: string) => (/^\s*\d+(\.\d+)?\s*(px)?\s*$/.test(s) ? parseFloat(s) : NaN);
    const vb = get("viewBox").trim().split(/[\s,]+/).map(Number);
    const vw = vb.length === 4 && vb[2]! > 0 ? vb[2]! : NaN;
    const vh = vb.length === 4 && vb[3]! > 0 ? vb[3]! : NaN;
    const w = px(get("width")) || vw || 300;
    const h = px(get("height")) || vh || 150;
    return { w, h };
  };

  try {
    let root: Node0;
    let doc: Doc0;
    let live: boolean;
    let drawn: { w: number; h: number } | null = null;
    if (text === null) {
      const el = document.querySelectorAll("svg")[index] as unknown as Node0 | undefined;
      if (!el) return { error: "The SVG is no longer on the page: scan again" };
      count(el);
      const t = String(el.outerHTML ?? "");
      let h = 5381;
      for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0;
      if (h !== hash) return { error: "The SVG changed on the page: scan again" };
      const r = el.getBoundingClientRect!();
      drawn = { w: Math.round(r.width), h: Math.round(r.height) };
      root = el;
      doc = document as unknown as Doc0;
      live = true;
    } else {
      if (text.length > MAX_FILE) no("a file over 1 MB");
      const parsed = new DOMParser().parseFromString(text, "image/svg+xml");
      if (parsed.getElementsByTagNameNS("*", "parsererror").length) no("a file that does not parse");
      root = parsed.documentElement as unknown as Node0;
      count(root);
      doc = parsed as unknown as Doc0;
      live = false;
    }
    if (nameOf(root) !== "svg") no("a root that is not <svg>");
    const size = intrinsic(root);
    if (size.w > MAX_SIDE || size.h > MAX_SIDE || (drawn && (drawn.w > MAX_SIDE || drawn.h > MAX_SIDE))) no("more than 4,096 px on a side");
    const top = rebuild(root, live, true)!;
    // Definitions the SVG points at that live elsewhere in the document (a sprite sheet), at most 3 levels.
    let defs = "";
    for (let level = 0; level < MAX_LEVELS && wanted.length; level++) {
      const now = [...new Set(wanted.splice(0))].filter((id) => !ids.has(id));
      for (const id of now) {
        const found = doc.getElementById(id);
        if (!found) continue;
        if (found.namespaceURI !== SVG || !ELEMENTS.has(nameOf(found))) no("a reference to something that is not SVG");
        count(found);
        ids.add(id);
        const def = rebuild(found, live, false, true);
        if (def) defs += out(def);
      }
    }
    const w = drawn?.w || Math.round(size.w);
    const h = drawn?.h || Math.round(size.h);
    // No viewBox: user units are CSS px at the size the page drew (or the file's own size), as on the page.
    if (!top.attrs.has("viewBox")) top.attrs.set("viewBox", `0 0 ${w} ${h}`);
    top.attrs.set("width", String(w));
    top.attrs.set("height", String(h));
    const attrs = new Map([["xmlns", SVG], ...top.attrs]);
    return { svg: out({ name: "svg", attrs, inner: (defs ? `<defs>${defs}</defs>` : "") + top.inner }), w, h };
  } catch (e) {
    if (e && typeof e === "object" && "refusal" in e) return { refused: REFUSED, why: String((e as { refusal: string }).refusal) };
    return { error: `Could not read the SVG (${e instanceof Error ? e.message : "unknown"})` };
  }
}
