// Self-contained functions injected with chrome.scripting.executeScript (no outer imports/vars).
export interface Candidate {
  url: string;
  kind: "image" | "video";
  w: number;
  h: number;
  alt: string;
  poster?: string;
  duration?: number;
  blocked?: string;
  best?: string;
  link?: string;
  svg?: { index: number; hash: number };
}
export interface ScanResult { documentId?: string; pageUrl: string; pageTitle: string; items: Candidate[]; }

export function scanPage(check?: string, cap = 60): ScanResult {
  const checking = typeof check === "string";
  const MIN = 48, CAP = Math.max(1, Math.min(300, Math.floor(Number(cap) || 60))), VIDEO_SHARE = Math.floor(CAP / 2);
  const STREAMED = "Streamed video: cannot be stashed yet", PROTECTED = "Protected video: cannot be stashed";
  const seen = new Set<string>(), seenVideos = new Set<string>();
  const images: Candidate[] = [], videos: Candidate[] = [], blockedVideos: Candidate[] = [];
  const absolute = (raw: string | null | undefined): string | null => {
    if (!raw) return null;
    try { return new URL(raw, document.baseURI).href; } catch { return null; }
  };
  const linkOf = (el: Element): string | undefined => {
    const href = typeof el.closest === "function" ? (el.closest("a[href]") as HTMLAnchorElement | null)?.href : undefined;
    return href && /^https?:/i.test(href) && href.length <= 2048 ? href : undefined;
  };
  const largest = (sets: string[], shown: number): string | null => {
    let best: string | null = null, score = -1;
    for (const set of sets) {
      for (let i = 0; i < set.length; ) {
        while (i < set.length && /[\s,]/.test(set[i]!)) i++;
        if (i >= set.length) break;
        let j = i;
        while (j < set.length && !/\s/.test(set[j]!)) j++;
        let url = set.slice(i, j), desc = "";
        if (url.endsWith(",")) url = url.replace(/,+$/, "");
        else {
          let k = j, depth = 0;
          while (k < set.length && (depth > 0 || set[k] !== ",")) {
            if (set[k] === "(") depth++;
            if (set[k] === ")") depth = Math.max(0, depth - 1);
            k++;
          }
          desc = set.slice(j, k).trim();
          j = k + 1;
        }
        i = j;
        const w = /^(\d+)w$/i.exec(desc), x = /^(\d+(?:\.\d+)?)x$/i.exec(desc);
        const s = w ? Number(w[1]) : x ? Number(x[1]) * shown : shown;
        const abs = absolute(url);
        if (abs && /^https?:/i.test(abs) && s > score) { score = s; best = abs; }
      }
    }
    return best;
  };
  const bestOf = (img: HTMLImageElement): string | null => {
    const shown = img.getBoundingClientRect?.().width || img.width || 0;
    const pic = img.parentElement?.tagName === "PICTURE" ? img.parentElement : null;
    if (pic) {
      for (const s of Array.from(pic.children)) {
        if (s.tagName !== "SOURCE") continue;
        const media = s.getAttribute("media") ?? "";
        if (media && typeof matchMedia === "function" && !matchMedia(media).matches) continue;
        const type = (s.getAttribute("type") ?? "").split(";")[0]!.trim().toLowerCase();
        if (type && !/^image\/(jpe?g|pjpeg|a?png|webp|gif|avif|svg\+xml)$/.test(type)) continue;
        const set = s.getAttribute("srcset") ?? "";
        if (set) return largest([set], shown);
      }
    }
    const own = img.getAttribute?.("srcset") ?? "";
    return own ? largest([own], shown) : null;
  };
  const add = (raw: string | null | undefined, w: number, h: number, alt: string, extra: Partial<Candidate> = {}) => {
    const url = absolute(raw);
    if (checking || !url || images.length >= CAP || !/^https?:/.test(url) || seen.has(url)) return;
    seen.add(url);
    images.push({ url, kind: "image", w: Math.round(w), h: Math.round(h), alt: alt.slice(0, 500), ...extra });
  };
  for (const img of Array.from(document.images)) {
    if (!checking && images.length >= CAP) break;
    const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    if (w < MIN || h < MIN) continue;
    const url = absolute(img.currentSrc || img.src), best = bestOf(img), link = linkOf(img);
    add(url, w, h, img.alt || "", { ...(best && best !== url ? { best } : {}), ...(link ? { link } : {}) });
  }
  if (!checking) {
    if (typeof getComputedStyle === "function") {
      for (const el of Array.from(document.querySelectorAll("*"))) {
        if (images.length >= CAP) break;
        if (el.tagName === "BODY" || el.tagName === "HTML" || typeof el.getBoundingClientRect !== "function") continue;
        const r = el.getBoundingClientRect();
        if (r.width < MIN || r.height < MIN) continue;
        const css = getComputedStyle(el).backgroundImage;
        if (!css || css === "none") continue;
        let u: string | null = null;
        for (const m of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/g)) {
          const v = m[1] ?? m[2] ?? m[3] ?? "";
          if (/^https?:\/\//i.test(v)) { u = v; break; }
        }
        const link = linkOf(el);
        if (u) add(u, 0, 0, "", link ? { link } : {});
      }
    }
    const overBudget = (root: Element): boolean => {
      let n = 0, chars = 0;
      const stack: [Element, number][] = [[root, 1]];
      while (stack.length) {
        const [e, depth] = stack.pop()!;
        if (++n > 2000 || depth > 32) return true;
        chars += 2 * String(e.tagName ?? "").length + 5;
        for (const a of Array.from(e.attributes ?? [])) if ((chars += a.name.length + a.value.length + 4) > 200_000) return true;
        for (const k of Array.from((e.childNodes ?? e.children ?? []) as ArrayLike<Node & { data?: string }>)) {
          if (k.nodeType === 1 || k.nodeType === undefined) stack.push([k as Element, depth + 1]);
          else chars += 1 + (k.data ?? "").length;
          if (chars > 200_000) return true;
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
      if (overBudget(el)) {
        images.push({ url: `inline-svg:${index}:0`, kind: "image", w: Math.round(r.width), h: Math.round(r.height), alt: "", blocked: "This SVG cannot be stashed" });
        return;
      }
      const text = String(el.outerHTML ?? "");
      let hash = 5381;
      for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
      const key = `inline-svg:${index}:${hash}`, link = linkOf(el);
      if (seen.has(key)) return;
      seen.add(key);
      images.push({ url: key, kind: "image", w: Math.round(r.width), h: Math.round(r.height), alt: (el.getAttribute("aria-label") ?? "").slice(0, 500), svg: { index, hash }, ...(link ? { link } : {}) });
    });
  }
  const og = document.querySelector<HTMLMetaElement>('meta[property="og:image"]');
  if (og) add(og.content, 0, 0, "");

  const sourcesOf = (v: HTMLVideoElement) => Array.from(v.querySelectorAll("source"), (el) => ({ src: el.src || "", type: el.getAttribute("type") ?? "" }));
  const source = (v: HTMLVideoElement): { url: string } | { blocked: string } | null => {
    if (v.mediaKeys) return { blocked: PROTECTED };
    if (v.srcObject) return { blocked: STREAMED };
    const manifest = /\.(m3u8|mpd)(?:$|[?#])/i, manifestType = /mpegurl|dash\+xml/i, file = /\.(mp4|m4v|webm|mov)(?:$|[?#])/i;
    const sources = sourcesOf(v);
    for (const u of [v.currentSrc, v.src]) {
      if (!u) continue;
      if (/^(blob|mediasource):/i.test(u)) return { blocked: STREAMED };
      const typed = sources.some((s) => s.src === u && manifestType.test(s.type));
      if (/^https?:\/\//i.test(u)) return manifest.test(u) || typed ? { blocked: STREAMED } : { url: u };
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
  discover: for (let i = 0; i < roots.length; i++) {
    for (const el of Array.from(roots[i]!.querySelectorAll("*"))) {
      if (!el.shadowRoot) continue;
      if (roots.length > 500) break discover;
      roots.push(el.shadowRoot);
    }
  }
  let blockedRows = 0;
  scan: for (const root of roots) {
    for (const v of Array.from(root.querySelectorAll("video"))) {
      if (!checking && videos.length >= CAP && blockedVideos.length >= CAP) break scan;
      const got = source(v);
      if (checking) {
        const chosen = got && "url" in got ? got.url : v.currentSrc || v.src || sourcesOf(v).find((s) => /^https?:\/\//i.test(s.src) && (/^video\/(mp4|webm|quicktime)\b/i.test(s.type) || (!s.type && /\.(mp4|m4v|webm|mov)(?:$|[?#])/i.test(s.src))))?.src;
        if (chosen === check) videos.push({ url: "url" in (got ?? {}) ? (got as { url: string }).url : "", kind: "video", w: 0, h: 0, alt: "", ...(got && "blocked" in got ? { blocked: got.blocked } : {}) });
        continue;
      }
      const r = v.getBoundingClientRect();
      if ((v.videoWidth || r.width) < MIN || (v.videoHeight || r.height) < MIN || !got) continue;
      const key = "url" in got ? got.url : `blocked:${++blockedRows}:${v.currentSrc || v.src}`;
      if (seenVideos.has(key)) continue;
      seenVideos.add(key);
      const list = "url" in got ? videos : blockedVideos;
      if (list.length >= CAP) continue;
      const poster = absolute(v.poster), d = v.duration;
      list.push({
        url: key, kind: "video", w: v.videoWidth || 0, h: v.videoHeight || 0, alt: "",
        ...(poster && /^https?:/.test(poster) ? { poster } : {}),
        ...(Number.isFinite(d) && d > 0 ? { duration: Math.round(d * 10) / 10 } : {}),
        ...("blocked" in got ? { blocked: got.blocked } : {}),
      });
    }
  }
  if (checking) return { pageUrl: location.href, pageTitle: "", items: videos };
  const allVideos = [...videos, ...blockedVideos];
  const nVideos = Math.min(allVideos.length, Math.max(VIDEO_SHARE, CAP - images.length));
  return { pageUrl: location.href, pageTitle: (document.title || "").slice(0, 200), items: [...images.slice(0, CAP - nVideos), ...allVideos.slice(0, nVideos)] };
}

export async function fetchInPage(url: string, max: number, timeoutMs = 30_000, whole = false): Promise<{ b64: string; type: string; exact?: boolean } | { error: string }> {
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
  try {
    const res = await fetch(url, { credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: ctl.signal });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    if (res.status === 206 || res.headers.get("content-range") !== null) { ctl.abort(); return { error: "partial" }; }
    const declared = Number(res.headers.get("content-length") ?? NaN);
    if (Number(res.headers.get("content-length") ?? 0) > max) { ctl.abort(); return { error: "too large" }; }
    const chunks: Uint8Array[] = [];
    let total = 0;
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
    let bin = "";
    for (const c of chunks) for (let i = 0; i < c.length; i += 0x8000) bin += String.fromCharCode(...c.subarray(i, i + 0x8000));
    const exact = identity && res.headers.get("content-length") !== null && total === declared;
    return { b64: btoa(bin), type: res.headers.get("content-type") ?? "", ...(exact ? { exact: true } : {}) };
  } catch (e) {
    return { error: timedOut ? "timed out" : e instanceof Error ? e.message : "fetch failed" };
  } finally { clearTimeout(timer); }
}

export async function svgToPng(text: string, w: number, h: number): Promise<{ b64: string; w: number; h: number } | { error: string }> {
  const url = URL.createObjectURL(new Blob([text], { type: "image/svg+xml" }));
  try {
    const W = Math.round(w), H = Math.round(h);
    if (!(W >= 1 && H >= 1 && W <= 2048 && H <= 2048)) return { error: "This SVG cannot be stashed" };
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = new OffscreenCanvas(W, H), g = c.getContext("2d");
    if (!g) return { error: "No canvas" };
    g.drawImage(img, 0, 0, W, H);
    const bytes = new Uint8Array(await (await c.convertToBlob({ type: "image/png" })).arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { b64: btoa(bin), w: W, h: H };
  } catch (e) {
    return { error: `Could not draw the SVG (${e instanceof Error ? e.message : "decode failed"})` };
  } finally { URL.revokeObjectURL(url); }
}

export function docAddress(): string { return location.href; }

export function scrollStep(op: "begin" | "step" | "restore", y: number): number {
  const s = document.scrollingElement ?? document.documentElement;
  if (op === "step") window.scrollBy({ top: innerHeight, behavior: "instant" as ScrollBehavior });
  if (op === "restore") window.scrollTo({ top: y, behavior: "instant" as ScrollBehavior });
  return Math.round(s.scrollTop);
}
