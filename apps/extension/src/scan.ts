/**
 * Functions injected into the page with scripting.executeScript (only after the person clicked the Saver icon or a
 * menu item on that tab: activeTab). Each is self-contained: Chrome serialises the function body, so no imports.
 * They read the DOM and return plain data; page text is returned as data (cut to size), never acted on.
 */

export interface Candidate {
  url: string;
  kind: "image" | "video";
  /** The file's own size when known (a video with preload="none" has none until it plays: 0). */
  w: number;
  h: number;
  alt: string;
  /** Video: its poster address (http or https), shown as the panel thumbnail. */
  poster?: string;
  /** Video: its length in seconds, when the page has loaded it. */
  duration?: number;
  /** Video that cannot be saved (streamed or protected), with the reason. `url` is then only a row key. */
  blocked?: string;
  /** Image: the largest srcset or <picture> source, when it is not `url` (capture 2). `url` stays the shown file. */
  best?: string;
  /** The nearest enclosing link (http or https), when there is one; the worker keeps it only on the tab's own site. */
  link?: string;
  /** An inline <svg>: its place among the document's <svg> elements and a hash of its markup. `url` is then a row key. */
  svg?: { index: number; hash: number };
}
export interface ScanResult {
  /** The scanned document (sw.ts adds it): a save from this scan checks and reads only in that document. */
  documentId?: string;
  pageUrl: string;
  pageTitle: string;
  items: Candidate[];
}

/**
 * Images and videos on the page, read-only. Images: `<img>` (current source) at least 48 px on a side (capture 2: was
 * 100), elements with an http(s) CSS background image, inline `<svg>` (outermost only), then og:image. Videos: every
 * `<video>` shown at least 48 px on a side, also inside open shadow roots (the document and at most 500 of them);
 * streamed and protected ones are listed with the reason, after the saveable ones. `cap` at most (60; the panel asks
 * for 300): videos keep at least half of the places (images take the ones videos do not use, and the other way round).
 * Images and videos are deduplicated each among their own kind (review W6). An image also carries its largest source
 * (`best`) and its nearest link (`link`).
 * Self-contained, so the video rule is a copy of hover-logic.ts `videoSource` and the srcset rule a copy of
 * `largestSrc` (tested together).
 *
 * With `check` (sw.ts, just before a video save; review B1): no size rule, and `items` holds every video on the page
 * whose chosen address is `check` (currentSrc, else src, else its first file <source>; verify V1), each with what the
 * rule says of it now (a file address, or blocked).
 */
export function scanPage(check?: string, cap = 60): ScanResult {
  // executeScript sends a missing argument as null.
  const checking = typeof check === "string";
  const MIN = 48;
  const CAP = Math.max(1, Math.min(300, Math.floor(Number(cap) || 60)));
  const VIDEO_SHARE = Math.floor(CAP / 2);
  const MAX_ROOTS = 500;
  const STREAMED = "Streamed video: cannot be stashed yet";
  const PROTECTED = "Protected video: cannot be stashed";
  const seen = new Set<string>();
  const seenVideos = new Set<string>();
  const images: Candidate[] = [];
  const videos: Candidate[] = [];
  const blockedVideos: Candidate[] = [];
  const absolute = (raw: string | null | undefined): string | null => {
    if (!raw) return null;
    try {
      return new URL(raw, document.baseURI).href;
    } catch {
      return null;
    }
  };
  /** The nearest enclosing link, http(s) only. */
  const linkOf = (el: Element): string | undefined => {
    const a = typeof el.closest === "function" ? (el.closest("a[href]") as HTMLAnchorElement | null) : null;
    const href = a?.href;
    return href && /^https?:/i.test(href) && href.length <= 2048 ? href : undefined;
  };
  // A copy of hover-logic.ts `largestSrc`.
  const largest = (sets: string[], shown: number): string | null => {
    let best: string | null = null;
    let score = -1;
    for (const set of sets) {
      let i = 0;
      while (i < set.length) {
        while (i < set.length && /[\s,]/.test(set[i]!)) i++;
        if (i >= set.length) break;
        let j = i;
        while (j < set.length && !/\s/.test(set[j]!)) j++;
        let url = set.slice(i, j);
        let desc = "";
        if (url.endsWith(",")) url = url.replace(/,+$/, "");
        else {
          let k = j;
          let depth = 0;
          while (k < set.length && (depth > 0 || set[k] !== ",")) {
            if (set[k] === "(") depth++;
            if (set[k] === ")") depth = Math.max(0, depth - 1);
            k++;
          }
          desc = set.slice(j, k).trim();
          j = k + 1;
        }
        i = j;
        let s = shown;
        const w = /^(\d+)w$/i.exec(desc);
        const x = /^(\d+(?:\.\d+)?)x$/i.exec(desc);
        if (w) s = Number(w[1]);
        else if (x) s = Number(x[1]) * shown;
        const abs = absolute(url);
        if (!abs || !/^https?:/i.test(abs)) continue;
        if (s > score) {
          score = s;
          best = abs;
        }
      }
    }
    return best;
  };
  /** The largest file the browser could show here: the first matching <picture> <source>, else the img's srcset. */
  const bestOf = (img: HTMLImageElement): string | null => {
    const shown = img.getBoundingClientRect?.().width || img.width || 0;
    const pic = img.parentElement && img.parentElement.tagName === "PICTURE" ? img.parentElement : null;
    if (pic) {
      for (const s of Array.from(pic.children)) {
        if (s.tagName !== "SOURCE") continue;
        const media = s.getAttribute("media") ?? "";
        if (media && typeof matchMedia === "function" && !matchMedia(media).matches) continue;
        // A typed source the server cannot take (JXL, HEIC...) is skipped; an SVG is drawn to a PNG on save.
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
    if (!checking && images.length >= CAP) break; // review W5: no more work once the cap is reached
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (w < MIN || h < MIN) continue;
    const url = absolute(img.currentSrc || img.src);
    const best = bestOf(img);
    const link = linkOf(img);
    add(url, w, h, img.alt || "", { ...(best && best !== url ? { best } : {}), ...(link ? { link } : {}) });
  }
  if (!checking) {
    // CSS background images on elements of eligible size (not <body> or <html>: page backdrops).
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
          if (/^https?:\/\//i.test(v)) {
            u = v;
            break;
          }
        }
        const link = linkOf(el);
        // The box is not the file: its size is unknown here (0), so the worker and the server take the file's own.
        if (u) add(u, 0, 0, "", link ? { link } : {});
      }
    }
    // Inline <svg>, outermost only, keyed by its place and a hash of its markup (sw.ts reads and checks it again). The
    // budget of svg-rebuild.ts is counted before the markup is serialised; one over it is listed as refused (B1, B2).
    const overBudget = (root: Element): boolean => {
      let n = 0;
      let chars = 0;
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
    const svgs = Array.from(document.querySelectorAll("svg"));
    svgs.forEach((el, index) => {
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
      const link = linkOf(el);
      const key = `inline-svg:${index}:${hash}`;
      if (seen.has(key)) return;
      seen.add(key);
      images.push({ url: key, kind: "image", w: Math.round(r.width), h: Math.round(r.height), alt: (el.getAttribute("aria-label") ?? "").slice(0, 500), svg: { index, hash }, ...(link ? { link } : {}) });
    });
  }
  const og = document.querySelector<HTMLMetaElement>('meta[property="og:image"]');
  if (og) add(og.content, 0, 0, "");

  // The <source> children as the browser resolved them (`src` follows <base>, review W4).
  const sourcesOf = (v: HTMLVideoElement) => Array.from(v.querySelectorAll("source"), (el) => ({ src: el.src || "", type: el.getAttribute("type") ?? "" }));
  const source = (v: HTMLVideoElement): { url: string } | { blocked: string } | null => {
    if (v.mediaKeys) return { blocked: PROTECTED };
    if (v.srcObject) return { blocked: STREAMED };
    const manifest = /\.(m3u8|mpd)(?:$|[?#])/i;
    const manifestType = /mpegurl|dash\+xml/i;
    const file = /\.(mp4|m4v|webm|mov)(?:$|[?#])/i;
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
      if (manifest.test(s.src) || /mpegurl|dash\+xml/.test(t)) streamed = true;
      else if (/^video\/(mp4|webm|quicktime)\b/.test(t) || (!t && file.test(s.src))) return { url: s.src };
    }
    return streamed ? { blocked: STREAMED } : null;
  };
  // Every open shadow root (a player's own markup), breadth first: the document and at most MAX_ROOTS of them.
  const roots: (Document | ShadowRoot)[] = [document];
  discover: for (let i = 0; i < roots.length; i++) {
    for (const el of Array.from(roots[i]!.querySelectorAll("*"))) {
      if (!el.shadowRoot) continue;
      if (roots.length > MAX_ROOTS) break discover;
      roots.push(el.shadowRoot);
    }
  }
  let blockedRows = 0;
  scan: for (const root of roots) {
    for (const v of Array.from(root.querySelectorAll("video"))) {
      if (!checking && videos.length >= CAP && blockedVideos.length >= CAP) break scan;
      const got = source(v);
      if (checking) {
        // The address this element would actually play (verify V1), not any listed alternate: the one the scan rule
        // gives, or for a blocked element its currentSrc, else src, else its first file <source>.
        const fileType = /^video\/(mp4|webm|quicktime)\b/i;
        const fileName = /\.(mp4|m4v|webm|mov)(?:$|[?#])/i;
        const chosen = got && "url" in got ? got.url : v.currentSrc || v.src || sourcesOf(v).find((s) => /^https?:\/\//i.test(s.src) && (fileType.test(s.type) || (!s.type && fileName.test(s.src))))?.src;
        if (chosen === check) videos.push({ url: "url" in (got ?? {}) ? (got as { url: string }).url : "", kind: "video", w: 0, h: 0, alt: "", ...(got && "blocked" in got ? { blocked: got.blocked } : {}) });
        continue;
      }
      const r = v.getBoundingClientRect();
      if ((v.videoWidth || r.width) < MIN || (v.videoHeight || r.height) < MIN) continue;
      if (!got) continue;
      // A blocked row has its own key, so it never hides a saveable video with the same address (review W6).
      const key = "url" in got ? got.url : `blocked:${++blockedRows}:${v.currentSrc || v.src}`;
      if (seenVideos.has(key)) continue;
      seenVideos.add(key);
      const list = "url" in got ? videos : blockedVideos;
      if (list.length >= CAP) continue;
      const poster = absolute(v.poster);
      const d = v.duration;
      list.push({
        url: key,
        kind: "video",
        w: v.videoWidth || 0,
        h: v.videoHeight || 0,
        alt: "",
        ...(poster && /^https?:/.test(poster) ? { poster } : {}),
        ...(Number.isFinite(d) && d > 0 ? { duration: Math.round(d * 10) / 10 } : {}),
        ...("blocked" in got ? { blocked: got.blocked } : {}),
      });
    }
  }
  if (checking) return { pageUrl: location.href, pageTitle: "", items: videos };
  // Saveable videos first: blocked rows only fill places no saveable video needs (review W6).
  const allVideos = [...videos, ...blockedVideos];
  const nVideos = Math.min(allVideos.length, Math.max(VIDEO_SHARE, CAP - images.length));
  const items = [...images.slice(0, CAP - nVideos), ...allVideos.slice(0, nVideos)];
  return { pageUrl: location.href, pageTitle: (document.title || "").slice(0, 200), items };
}

/**
 * Read an asset's bytes from inside the page (used when the service worker's own fetch is refused by CORS: a
 * same-origin image is readable here). No cookies, no referrer, no redirects. The same limits as media.ts: the
 * deadline covers the body and the stream is cut at `max` (self-contained: Chrome serialises this function).
 * Returns base64, since script results must be JSON.
 */
export async function fetchInPage(url: string, max: number, timeoutMs = 30_000, whole = false): Promise<{ b64: string; type: string; exact?: boolean } | { error: string }> {
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  try {
    // No redirects: the address was checked against the Saver's policy, and a redirect could leave it.
    const res = await fetch(url, { credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: ctl.signal });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    // Part of a file is never a file (review B2): a 206 or Content-Range answer, or (`whole`, a video) a body shorter
    // than declared when no encoding shows (Content-Length is then the compressed size).
    if (res.status === 206 || res.headers.get("content-range") !== null) {
      ctl.abort();
      return { error: "partial" };
    }
    const declared = Number(res.headers.get("content-length") ?? NaN);
    if (Number(res.headers.get("content-length") ?? 0) > max) {
      ctl.abort();
      return { error: "too large" };
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > max) {
          ctl.abort();
          await reader.cancel().catch(() => undefined);
          return { error: "too large" };
        }
        chunks.push(value);
      }
    }
    const identity = /^(identity)?$/i.test((res.headers.get("content-encoding") ?? "").trim());
    if (whole && identity && Number.isFinite(declared) && total < declared) return { error: "partial" };
    let bin = "";
    for (const c of chunks) for (let i = 0; i < c.length; i += 0x8000) bin += String.fromCharCode(...c.subarray(i, i + 0x8000));
    // `exact`: the body equalled a readable Content-Length with no encoding showing (media.ts lengthMatched; verify VB).
    const exact = identity && res.headers.get("content-length") !== null && total === declared;
    return { b64: btoa(bin), type: res.headers.get("content-type") ?? "", ...(exact ? { exact: true } : {}) };
  } catch (e) {
    if (timedOut) return { error: "timed out" };
    return { error: e instanceof Error ? e.message : "fetch failed" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Draw an SVG to a PNG inside the page's isolated world (capture 2; the service worker cannot decode SVG). The server
 * accepts no SVG (sniffUpload), so the Saver sends this PNG: transparent, `w` × `h`, each 1 to 2048 px (sw.ts asks 4×
 * the drawn size, capped). `text` is only ever svg-rebuild.ts output, whose width and height are its own (review B2).
 * Self-contained.
 */
export async function svgToPng(text: string, w: number, h: number): Promise<{ b64: string; w: number; h: number } | { error: string }> {
  const url = URL.createObjectURL(new Blob([text], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    img.src = url;
    const W = Math.round(w);
    const H = Math.round(h);
    if (!(W >= 1 && H >= 1 && W <= 2048 && H <= 2048)) return { error: "This SVG cannot be stashed" };
    await img.decode();
    const c = new OffscreenCanvas(W, H);
    const g = c.getContext("2d");
    if (!g) return { error: "No canvas" };
    g.drawImage(img, 0, 0, W, H);
    const blob = await c.convertToBlob({ type: "image/png" });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { b64: btoa(bin), w: W, h: H };
  } catch (e) {
    return { error: `Could not draw the SVG (${e instanceof Error ? e.message : "decode failed"})` };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * One step of "Scan more" (scan-more.ts) in the page: `begin` gives the scroll position, `step` scrolls one screen
 * down, `restore` scrolls back to `y`. Self-contained.
 */
/** The address of the document it runs in (sw.ts asks a scanned document for it when no scan record is kept). */
export function docAddress(): string {
  return location.href;
}

export function scrollStep(op: "begin" | "step" | "restore", y: number): number {
  const s = document.scrollingElement ?? document.documentElement;
  if (op === "step") window.scrollBy({ top: innerHeight, behavior: "instant" as ScrollBehavior });
  if (op === "restore") window.scrollTo({ top: y, behavior: "instant" as ScrollBehavior });
  return Math.round(s.scrollTop);
}
