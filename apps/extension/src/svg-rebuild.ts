// Self-contained function injected with chrome.scripting.executeScript (no outer imports/vars).
export function rebuildSvg(index: number, hash: number, text: string | null): { svg: string; w: number; h: number } | { refused: string; why: string } | { error: string } {
  const REFUSED = "This SVG cannot be stashed";
  const SVG = "http://www.w3.org/2000/svg", XLINK = "http://www.w3.org/1999/xlink", XML = "http://www.w3.org/XML/1998/namespace";
  const ELEMENTS = new Set("svg g path rect circle ellipse line polyline polygon text tspan defs linearGradient radialGradient stop clipPath mask use title desc symbol".split(" "));
  const TEXTUAL = new Set(["text", "tspan", "title", "desc"]);
  const ATTRS = new Set("viewBox preserveAspectRatio x y width height x1 y1 x2 y2 cx cy r rx ry fx fy fr d points pathLength transform fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset opacity color clip-path clip-rule clipPathUnits mask maskUnits maskContentUnits font-family font-size font-weight font-style text-anchor dominant-baseline alignment-baseline letter-spacing word-spacing dx dy rotate textLength lengthAdjust offset stop-color stop-opacity gradientUnits gradientTransform spreadMethod visibility display refX refY overflow vector-effect paint-order shape-rendering".split(" "));
  const COMPUTED = ["fill", "stroke", "stroke-width", "opacity", "fill-opacity", "stroke-opacity", "color", "font-family", "font-size", "font-weight"];
  const STYLED = new Set([...COMPUTED, "stop-color", "stop-opacity", "fill-rule", "clip-rule", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset", "display", "visibility"]);
  const KEEP = new Set(["defs", "clipPath", "mask", "symbol", "linearGradient", "radialGradient"]);
  const MOVES = new Set("g path rect circle ellipse line polyline polygon text use clipPath".split(" "));
  const ID = /^[A-Za-z_][\w.:-]{0,199}$/;
  const NUM = "-?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?";
  const LEN = new RegExp(`^${NUM}(?:px|%)?$`, "i");
  const NUM_RE = new RegExp(`^${NUM}$`, "i");
  const MATRIX = new RegExp(`^matrix\\(\\s*(${NUM})\\s*,\\s*(${NUM})\\s*,\\s*(${NUM})\\s*,\\s*(${NUM})\\s*,\\s*(${NUM})\\s*,\\s*(${NUM})\\s*\\)$`, "i");
  const PX = new RegExp(`^(${NUM})px$`, "i");
  const kw = (...k: string[]) => (v: string) => k.includes(v);
  const TYPED: [string, (v: string) => boolean][] = [
    ["fill-rule", kw("nonzero", "evenodd")],
    ["clip-rule", kw("nonzero", "evenodd")],
    ["stroke-linecap", kw("butt", "round", "square")],
    ["stroke-linejoin", kw("miter", "miter-clip", "round", "bevel", "arcs")],
    ["stroke-miterlimit", (v) => NUM_RE.test(v)],
    ["stroke-dasharray", (v) => v === "none" || v.split(/\s*,\s*|\s+/).every((p) => LEN.test(p))],
    ["stroke-dashoffset", (v) => LEN.test(v)],
  ];
  type Node0 = { nodeType?: number; data?: string; localName?: string; tagName?: string; namespaceURI?: string | null; attributes?: ArrayLike<{ name: string; value: string; localName?: string; namespaceURI?: string | null }>; childNodes?: ArrayLike<Node0>; children?: ArrayLike<Node0>; getBoundingClientRect?(): { width: number; height: number }; getBBox?(): { x: number; y: number }; outerHTML?: string };
  type Doc0 = { getElementById(id: string): Node0 | null };
  const no = (why: string): never => { throw { refusal: why }; };
  const nameOf = (n: Node0) => n.localName ?? String(n.tagName ?? "").toLowerCase();
  const kids = (n: Node0) => Array.from((n.childNodes ?? n.children ?? []) as ArrayLike<Node0>);
  const isEl = (n: Node0) => n.nodeType === 1 || n.nodeType === undefined;

  let elements = 0, chars = 0;
  const count = (root: Node0) => {
    const stack: [Node0, number][] = [[root, 1]];
    while (stack.length) {
      const [n, depth] = stack.pop()!;
      if (++elements > 2000) no("more than 2,000 elements");
      if (depth > 32) no("more than 32 levels deep");
      chars += 2 * nameOf(n).length + 5;
      for (const a of Array.from(n.attributes ?? [])) if ((chars += a.name.length + a.value.length + 4) > 200_000) no("more than 200,000 characters");
      for (const k of kids(n)) {
        if (isEl(k)) stack.push([k, depth + 1]);
        else chars += 1 + (k.data ?? "").length;
        if (chars > 200_000) no("more than 200,000 characters");
      }
    }
  };

  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const wanted: string[] = [];
  const value = (name: string, v: string): string => {
    if (v.includes("\\")) no(`a backslash in ${name}`);
    const canon = v.replace(/url\(\s*(["']?)#([\w.:-]+)\1\s*\)/gi, (_m, _q, id: string) => (wanted.push(id), `url(#${id})`));
    if (/url\s*\(/i.test(canon.replace(/url\(#[\w.:-]+\)/g, ""))) no(`an outside url( in ${name}`);
    return canon;
  };
  const ids = new Set<string>();
  const fmt = (x: number) => String(Number(x.toFixed(6)));
  const folded = (n: Node0, tf: string, get: (p: string) => string): string => {
    if (/^matrix3d\(/i.test(tf)) no("a 3D transform");
    const m = MATRIX.exec(tf);
    if (!m) no("a transform that is not a 2D matrix");
    const [a, b, c, d, e, f] = m!.slice(1, 7).map(Number) as [number, number, number, number, number, number];
    const o = get("transform-origin").trim().split(/\s+/);
    if (o.length < 2 || o.length > 3 || (o.length === 3 && !/^0(px)?$/.test(o[2]!))) no("a 3D or unreadable transform origin");
    const at = o.slice(0, 2).map((v) => PX.exec(v));
    if (!at[0] || !at[1]) no("a transform origin that is not in px");
    let ox = Number(at[0]![1]), oy = Number(at[1]![1]);
    const box = get("transform-box").trim() || "view-box";
    if (box === "fill-box" || box === "content-box") {
      const bb = typeof n.getBBox === "function" ? n.getBBox() : null;
      if (!bb) no(`a transform-box of ${box} with no box`);
      ox += bb!.x; oy += bb!.y;
    } else if (box !== "view-box") no(`a transform-box of ${box.slice(0, 40)}`);
    const all = [a, b, c, d, e + ox - a * ox - c * oy, f + oy - b * ox - d * oy];
    if (!all.every(Number.isFinite)) no("a transform that is not finite");
    return `matrix(${all.map(fmt).join(" ")})`;
  };
  const out = (e: { name: string; attrs: Map<string, string>; inner: string }) =>
    `<${e.name}${Array.from(e.attrs, ([k, v]) => ` ${k}="${esc(v)}"`).join("")}>${e.inner}</${e.name}>`;

  const rebuild = (n: Node0, live: boolean, root: boolean, inDefs = false): { name: string; attrs: Map<string, string>; inner: string } | null => {
    const name = nameOf(n);
    if (n.namespaceURI !== SVG || !ELEMENTS.has(name)) no(`a <${name}> element`);
    const attrs = new Map<string, string>();
    let style = "";
    for (const a of Array.from(n.attributes ?? [])) {
      const local = a.localName ?? a.name, ns = a.namespaceURI ?? null;
      if (/^on/i.test(local)) no(`the event attribute ${a.name}`);
      if (a.name === "xml:base" || (ns === XML && local === "base")) no("xml:base");
      if (local === "href" && (ns === null || ns === XLINK)) {
        const m = /^\s*#([\w.:-]+)\s*$/.exec(a.value);
        if (!m) no("a link that is not to this document");
        wanted.push(m![1]!);
        attrs.set("href", `#${m![1]}`);
        continue;
      }
      if (ns !== null) continue;
      if (a.name === "style") style = a.value;
      else if (a.name === "id") { if (ID.test(a.value)) { attrs.set("id", a.value); ids.add(a.value); } }
      else if (ATTRS.has(a.name)) attrs.set(a.name, value(a.name, a.value));
    }
    for (const decl of style.split(";")) {
      const at = decl.indexOf(":"), k = decl.slice(0, at).trim().toLowerCase();
      if (at < 0 || !STYLED.has(k)) continue;
      const v = decl.slice(at + 1).replace(/!important\s*$/i, "").trim();
      if (v) attrs.set(k, value(k, v));
    }
    const keep = inDefs || KEEP.has(name);
    if (live && name !== "title" && name !== "desc" && typeof getComputedStyle === "function") {
      const cs = getComputedStyle(n as unknown as Element);
      const get = (p: string) => String(cs.getPropertyValue(p) ?? "").trim();
      for (const p of name === "stop" ? [...COMPUTED, "stop-color", "stop-opacity"] : COMPUTED) {
        const v = cs.getPropertyValue(p);
        if (v) attrs.set(p, value(p, v));
      }
      const display = get("display");
      if (display) {
        if (display === "none" && !root && !keep) return null;
        if (!keep) attrs.delete("display");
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
        for (const p of ["rotate", "translate", "scale"]) { const v = get(p); if (v && v !== "none") no(`a CSS ${p}`); }
        const tf = get("transform");
        if (tf) { attrs.delete("transform"); if (tf !== "none") attrs.set("transform", folded(n, tf, get)); }
      }
    }
    let inner = "";
    for (const k of kids(n)) {
      if (isEl(k)) { const c = rebuild(k, live, false, keep); if (c) inner += out(c); }
      else if (k.nodeType === 3 && TEXTUAL.has(name)) inner += esc(k.data ?? "");
    }
    if (root) for (const drop of ["width", "height", "x", "y"]) attrs.delete(drop);
    return { name, attrs, inner };
  };
  const intrinsic = (n: Node0) => {
    const get = (k: string) => Array.from(n.attributes ?? []).find((a) => a.name === k)?.value ?? "";
    const px = (s: string) => (/^\s*\d+(\.\d+)?\s*(px)?\s*$/.test(s) ? parseFloat(s) : NaN);
    const vb = get("viewBox").trim().split(/[\s,]+/).map(Number);
    return { w: px(get("width")) || (vb.length === 4 && vb[2]! > 0 ? vb[2]! : NaN) || 300, h: px(get("height")) || (vb.length === 4 && vb[3]! > 0 ? vb[3]! : NaN) || 150 };
  };

  try {
    let root: Node0, doc: Doc0, live: boolean, drawn: { w: number; h: number } | null = null;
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
      root = el; doc = document as unknown as Doc0; live = true;
    } else {
      if (text.length > 1_000_000) no("a file over 1 MB");
      const parsed = new DOMParser().parseFromString(text, "image/svg+xml");
      if (parsed.getElementsByTagNameNS("*", "parsererror").length) no("a file that does not parse");
      root = parsed.documentElement as unknown as Node0;
      count(root);
      doc = parsed as unknown as Doc0; live = false;
    }
    if (nameOf(root) !== "svg") no("a root that is not <svg>");
    const size = intrinsic(root);
    if (size.w > 4096 || size.h > 4096 || (drawn && (drawn.w > 4096 || drawn.h > 4096))) no("more than 4,096 px on a side");
    const top = rebuild(root, live, true)!;
    let defs = "";
    for (let level = 0; level < 3 && wanted.length; level++) {
      for (const id of [...new Set(wanted.splice(0))].filter((i) => !ids.has(i))) {
        const found = doc.getElementById(id);
        if (!found) continue;
        if (found.namespaceURI !== SVG || !ELEMENTS.has(nameOf(found))) no("a reference to something that is not SVG");
        count(found);
        ids.add(id);
        const def = rebuild(found, live, false, true);
        if (def) defs += out(def);
      }
    }
    const w = drawn?.w || Math.round(size.w), h = drawn?.h || Math.round(size.h);
    if (!top.attrs.has("viewBox")) top.attrs.set("viewBox", `0 0 ${w} ${h}`);
    top.attrs.set("width", String(w));
    top.attrs.set("height", String(h));
    return { svg: out({ name: "svg", attrs: new Map([["xmlns", SVG], ...top.attrs]), inner: (defs ? `<defs>${defs}</defs>` : "") + top.inner }), w, h };
  } catch (e) {
    if (e && typeof e === "object" && "refusal" in e) return { refused: REFUSED, why: String((e as { refusal: string }).refusal) };
    return { error: `Could not read the SVG (${e instanceof Error ? e.message : "unknown"})` };
  }
}
