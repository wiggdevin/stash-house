// Self-contained functions injected with chrome.scripting.executeScript (no outer imports/vars).
export interface Candidate {
  url: string; kind: "image" | "video"; w: number; h: number; alt: string;
  poster?: string; duration?: number; blocked?: string; best?: string; link?: string; svg?: { index: number; hash: number };
}
export interface ScanResult { documentId?: string; pageUrl: string; pageTitle: string; items: Candidate[] }

export function scanPage(check?: string, cap = 60): ScanResult {
  const checking = typeof check === "string", MIN = 48, CAP = Math.max(1, Math.min(300, Math.floor(Number(cap) || 60)));
  const STREAMED = "Streamed video: cannot be stashed yet", PROTECTED = "Protected video: cannot be stashed";
  const seen = new Set<string>(), seenVideos = new Set<string>(), images: Candidate[] = [], videos: Candidate[] = [], blockedVideos: Candidate[] = [];
  const absolute = (raw: string | null | undefined): string | null => { if (!raw) return null; try { return new URL(raw, document.baseURI).href; } catch { return null; } };
  const linkOf = (el: Element): string | undefined => {
    const href = typeof el.closest === "function" ? (el.closest("a[href]") as HTMLAnchorElement | null)?.href : undefined;
    return href && /^https?:/i.test(href) && href.length <= 2048 ? href : undefined;
  };
  const largest = (set: string, shown: number): string | null => {
    let best: string | null = null, score = -1;
    for (let i = 0; i < set.length; ) {
      while (i < set.length && /[\s,]/.test(set[i]!)) i++;
      if (i >= set.length) break;
      let j = i; while (j < set.length && !/\s/.test(set[j]!)) j++;
      let url = set.slice(i, j), desc = "";
      if (url.endsWith(",")) url = url.replace(/,+$/, "");
      else { let k = j, d = 0; for (; k < set.length && (d > 0 || set[k] !== ","); k++) d = set[k] === "(" ? d + 1 : set[k] === ")" ? Math.max(0, d - 1) : d; desc = set.slice(j, k).trim(); j = k + 1; }
      i = j;
      const w = /^(\d+)w$/i.exec(desc), x = /^(\d+(?:\.\d+)?)x$/i.exec(desc), s = w ? +w[1]! : x ? +x[1]! * shown : shown, abs = absolute(url);
      if (abs && /^https?:/i.test(abs) && s > score) { score = s; best = abs; }
    }
    return best;
  };
  const bestOf = (img: HTMLImageElement): string | null => {
    const shown = img.getBoundingClientRect?.().width || img.width || 0, pic = img.parentElement?.tagName === "PICTURE" ? img.parentElement : null;
    if (pic) for (const s of Array.from(pic.children)) {
      if (s.tagName !== "SOURCE") continue;
      const media = s.getAttribute("media") ?? "", type = (s.getAttribute("type") ?? "").split(";")[0]!.trim().toLowerCase(), set = s.getAttribute("srcset") ?? "";
      if ((media && typeof matchMedia === "function" && !matchMedia(media).matches) || (type && !/^image\/(jpe?g|pjpeg|a?png|webp|gif|avif|svg\+xml)$/.test(type))) continue;
      if (set) return largest(set, shown);
    }
    const own = img.getAttribute?.("srcset") ?? "";
    return own ? largest(own, shown) : null;
  };
  const add = (raw: string | null | undefined, w: number, h: number, alt: string, extra: Partial<Candidate> = {}) => {
    const url = absolute(raw);
    if (checking || !url || images.length >= CAP || !/^https?:/.test(url) || seen.has(url)) return;
    seen.add(url); images.push({ url, kind: "image", w: Math.round(w), h: Math.round(h), alt: alt.slice(0, 500), ...extra });
  };
  if (!checking) {
    for (const img of Array.from(document.images)) {
      if (images.length >= CAP) break;
      const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
      if (w < MIN || h < MIN) continue;
      const url = absolute(img.currentSrc || img.src), best = bestOf(img), link = linkOf(img);
      add(url, w, h, img.alt || "", { ...(best && best !== url ? { best } : {}), ...(link ? { link } : {}) });
    }
    if (typeof getComputedStyle === "function") for (const el of Array.from(document.querySelectorAll("*"))) {
      if (images.length >= CAP) break;
      if (el.tagName === "BODY" || el.tagName === "HTML" || typeof el.getBoundingClientRect !== "function") continue;
      const r = el.getBoundingClientRect();
      if (r.width < MIN || r.height < MIN) continue;
      const css = getComputedStyle(el).backgroundImage;
      if (!css || css === "none") continue;
      for (const m of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/g)) {
        const v = m[1] ?? m[2] ?? m[3] ?? "";
        if (/^https?:\/\//i.test(v)) { const link = linkOf(el); add(v, 0, 0, "", link ? { link } : {}); break; }
      }
    }
    const overBudget = (root: Element): boolean => {
      let n = 0, chars = 0;
      for (const stack: [Element, number][] = [[root, 1]]; stack.length; ) {
        const [e, depth] = stack.pop()!;
        if (++n > 2000 || depth > 32) return true;
        chars += 2 * String(e.tagName ?? "").length + 5;
        for (const a of Array.from(e.attributes ?? [])) if ((chars += a.name.length + a.value.length + 4) > 200_000) return true;
        for (const k of Array.from((e.childNodes ?? e.children ?? []) as ArrayLike<Node & { data?: string }>)) {
          if (k.nodeType === 1 || k.nodeType === undefined) stack.push([k as Element, depth + 1]);
          else if ((chars += 1 + (k.data ?? "").length) > 200_000) return true;
        }
      }
      return false;
    };
    Array.from(document.querySelectorAll("svg")).forEach((el, index) => {
      if (images.length >= CAP) return;
      const up = el.parentElement;
      if ((up && typeof up.closest === "function" && up.closest("svg")) || typeof el.getBoundingClientRect !== "function") return;
      const r = el.getBoundingClientRect();
      if (r.width < MIN || r.height < MIN) return;
      if (overBudget(el)) { images.push({ url: `inline-svg:${index}:0`, kind: "image", w: Math.round(r.width), h: Math.round(r.height), alt: "", blocked: "This SVG cannot be stashed" }); return; }
      let hash = 5381; for (let i = 0, t = String(el.outerHTML ?? ""); i < t.length; i++) hash = ((hash * 33) ^ t.charCodeAt(i)) >>> 0;
      const key = `inline-svg:${index}:${hash}`, link = linkOf(el);
      if (seen.has(key)) return;
      seen.add(key);
      images.push({ url: key, kind: "image", w: Math.round(r.width), h: Math.round(r.height), alt: (el.getAttribute("aria-label") ?? "").slice(0, 500), svg: { index, hash }, ...(link ? { link } : {}) });
    });
    const og = document.querySelector<HTMLMetaElement>('meta[property="og:image"]');
    if (og) add(og.content, 0, 0, "");
  }

  const sourcesOf = (v: HTMLVideoElement) => Array.from(v.querySelectorAll("source"), (el) => ({ src: el.src || "", type: el.getAttribute("type") ?? "" }));
  const manifest = /\.(m3u8|mpd)(?:$|[?#])/i, manifestType = /mpegurl|dash\+xml/i, file = /\.(mp4|m4v|webm|mov)(?:$|[?#])/i;
  const source = (v: HTMLVideoElement): { url: string } | { blocked: string } | null => {
    if (v.mediaKeys) return { blocked: PROTECTED };
    if (v.srcObject) return { blocked: STREAMED };
    const sources = sourcesOf(v);
    for (const u of [v.currentSrc, v.src]) {
      if (!u) continue;
      if (/^(blob|mediasource):/i.test(u)) return { blocked: STREAMED };
      if (/^https?:\/\//i.test(u)) return manifest.test(u) || sources.some((s) => s.src === u && manifestType.test(s.type)) ? { blocked: STREAMED } : { url: u };
    }
    let streamed = false;
    for (const s of sources) {
      if (/^(blob|mediasource):/i.test(s.src)) streamed = true;
      if (!/^https?:\/\//i.test(s.src)) continue;
      const t = s.type.toLowerCase();
      if (manifest.test(s.src) || manifestType.test(t)) streamed = true;
      else if (/^video\/(mp4|webm|quicktime)\b/.test(t) || (!t && file.test(s.src))) return { url: s.src };
    }
    return streamed ? { blocked: STREAMED } : null;
  };
  const roots: (Document | ShadowRoot)[] = [document];
  discover: for (let i = 0; i < roots.length; i++)
    for (const el of Array.from(roots[i]!.querySelectorAll("*"))) if (el.shadowRoot) { if (roots.length > 500) break discover; roots.push(el.shadowRoot); }
  let blockedRows = 0;
  scan: for (const root of roots) for (const v of Array.from(root.querySelectorAll("video"))) {
    if (!checking && videos.length >= CAP && blockedVideos.length >= CAP) break scan;
    const got = source(v);
    if (checking) {
      const chosen = got && "url" in got ? got.url : v.currentSrc || v.src || sourcesOf(v).find((s) => /^https?:\/\//i.test(s.src) && (/^video\/(mp4|webm|quicktime)\b/i.test(s.type) || (!s.type && file.test(s.src))))?.src;
      if (chosen === check) videos.push({ url: got && "url" in got ? got.url : "", kind: "video", w: 0, h: 0, alt: "", ...(got && "blocked" in got ? { blocked: got.blocked } : {}) });
      continue;
    }
    const r = v.getBoundingClientRect();
    if ((v.videoWidth || r.width) < MIN || (v.videoHeight || r.height) < MIN || !got) continue;
    const key = "url" in got ? got.url : `blocked:${++blockedRows}:${v.currentSrc || v.src}`, list = "url" in got ? videos : blockedVideos;
    if (seenVideos.has(key) || list.length >= CAP) continue;
    seenVideos.add(key);
    const poster = absolute(v.poster), d = v.duration;
    list.push({
      url: key, kind: "video", w: v.videoWidth || 0, h: v.videoHeight || 0, alt: "",
      ...(poster && /^https?:/.test(poster) ? { poster } : {}), ...(Number.isFinite(d) && d > 0 ? { duration: Math.round(d * 10) / 10 } : {}), ...("blocked" in got ? { blocked: got.blocked } : {}),
    });
  }
  if (checking) return { pageUrl: location.href, pageTitle: "", items: videos };
  const allVideos = [...videos, ...blockedVideos], nVideos = Math.min(allVideos.length, Math.max(Math.floor(CAP / 2), CAP - images.length));
  return { pageUrl: location.href, pageTitle: (document.title || "").slice(0, 200), items: [...images.slice(0, CAP - nVideos), ...allVideos.slice(0, nVideos)] };
}

export async function fetchInPage(url: string, max: number, timeoutMs = 30_000, whole = false): Promise<{ b64: string; type: string; exact?: boolean } | { error: string }> {
  const ctl = new AbortController(); let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
  try {
    const res = await fetch(url, { credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: ctl.signal });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    if (res.status === 206 || res.headers.get("content-range") !== null) { ctl.abort(); return { error: "partial" }; }
    const cl = res.headers.get("content-length"), declared = Number(cl ?? NaN);
    if (Number(cl ?? 0) > max) { ctl.abort(); return { error: "too large" }; }
    const chunks: Uint8Array[] = []; let total = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if ((total += value.byteLength) > max) { ctl.abort(); await reader.cancel().catch(() => undefined); return { error: "too large" }; }
        chunks.push(value);
      }
    }
    const identity = /^(identity)?$/i.test((res.headers.get("content-encoding") ?? "").trim());
    if (whole && identity && Number.isFinite(declared) && total < declared) return { error: "partial" };
    let bin = ""; for (const c of chunks) for (let i = 0; i < c.length; i += 0x8000) bin += String.fromCharCode(...c.subarray(i, i + 0x8000));
    return { b64: btoa(bin), type: res.headers.get("content-type") ?? "", ...(identity && cl !== null && total === declared ? { exact: true } : {}) };
  } catch (e) { return { error: timedOut ? "timed out" : e instanceof Error ? e.message : "fetch failed" }; }
  finally { clearTimeout(timer); }
}

export async function svgToPng(text: string, w: number, h: number): Promise<{ b64: string; w: number; h: number } | { error: string }> {
  const url = URL.createObjectURL(new Blob([text], { type: "image/svg+xml" }));
  try {
    const W = Math.round(w), H = Math.round(h);
    if (!(W >= 1 && H >= 1 && W <= 2048 && H <= 2048)) return { error: "This SVG cannot be stashed" };
    const img = new Image(); img.src = url; await img.decode();
    const c = new OffscreenCanvas(W, H), g = c.getContext("2d");
    if (!g) return { error: "No canvas" };
    g.drawImage(img, 0, 0, W, H);
    const bytes = new Uint8Array(await (await c.convertToBlob({ type: "image/png" })).arrayBuffer());
    let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { b64: btoa(bin), w: W, h: H };
  } catch (e) { return { error: `Could not draw the SVG (${e instanceof Error ? e.message : "decode failed"})` }; }
  finally { URL.revokeObjectURL(url); }
}

export function docAddress(): string { return location.href; }
export function scrollStep(op: "begin" | "step" | "restore", y: number): number {
  const s = document.scrollingElement ?? document.documentElement;
  if (op === "step") window.scrollBy({ top: innerHeight, behavior: "instant" as ScrollBehavior });
  if (op === "restore") window.scrollTo({ top: y, behavior: "instant" as ScrollBehavior });
  return Math.round(s.scrollTop);
}
