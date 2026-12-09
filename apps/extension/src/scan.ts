/**
 * Functions injected into the page with scripting.executeScript (only after the person clicked the Saver icon or a
 * menu item on that tab: activeTab). Each is self-contained: Chrome serialises the function body, so no imports.
 * They read the DOM and return plain data; page text is returned as data (cut to size), never acted on.
 */

export interface Candidate {
  url: string;
  kind: "image";
  w: number;
  h: number;
  alt: string;
}
export interface ScanResult {
  pageUrl: string;
  pageTitle: string;
  items: Candidate[];
}

/** Images on the page: `<img>` (current source) at least 100px on a side, then og:image. Read-only. */
export function scanPage(): ScanResult {
  const MIN = 100;
  const seen = new Set<string>();
  const items: Candidate[] = [];
  const add = (raw: string | null | undefined, w: number, h: number, alt: string) => {
    if (!raw || items.length >= 60) return;
    let url: string;
    try {
      url = new URL(raw, location.href).href;
    } catch {
      return;
    }
    if (!/^https?:/.test(url) || seen.has(url)) return;
    seen.add(url);
    items.push({ url, kind: "image", w: Math.round(w), h: Math.round(h), alt: alt.slice(0, 500) });
  };
  for (const img of Array.from(document.images)) {
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (w >= MIN && h >= MIN) add(img.currentSrc || img.src, w, h, img.alt || "");
  }
  const og = document.querySelector<HTMLMetaElement>('meta[property="og:image"]');
  if (og) add(og.content, 0, 0, "");
  return { pageUrl: location.href, pageTitle: (document.title || "").slice(0, 200), items };
}

/**
 * Read an asset's bytes from inside the page (used when the service worker's own fetch is refused by CORS: a
 * same-origin image is readable here). No cookies, no referrer, no redirects. The same limits as media.ts: the
 * deadline covers the body and the stream is cut at `max` (self-contained: Chrome serialises this function).
 * Returns base64, since script results must be JSON.
 */
export async function fetchInPage(url: string, max: number, timeoutMs = 30_000): Promise<{ b64: string; type: string } | { error: string }> {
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
    let bin = "";
    for (const c of chunks) for (let i = 0; i < c.length; i += 0x8000) bin += String.fromCharCode(...c.subarray(i, i + 0x8000));
    return { b64: btoa(bin), type: res.headers.get("content-type") ?? "" };
  } catch (e) {
    if (timedOut) return { error: "timed out" };
    return { error: e instanceof Error ? e.message : "fetch failed" };
  } finally {
    clearTimeout(timer);
  }
}
