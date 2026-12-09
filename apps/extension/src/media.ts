/**
 * Fetching untrusted media (review 1z B1). Image URLs come from web pages, and the Saver holds host permissions for
 * the local Stash House server, so a page could point the Saver at a loopback or LAN address and read the answer.
 * This module is the only way the Saver fetches a page-supplied URL. It is separate from the API client
 * (`api.ts`): it never takes the token, never sends credentials, and refuses:
 * - any scheme other than http and https, and any URL with user info;
 * - loopback, private, CGNAT, link-local and unspecified IP literals (IPv4, IPv6, IPv4-mapped IPv6);
 * - `localhost`, `*.localhost`, `*.local` and single-label names (they resolve inside the local network);
 * - any redirect (`redirect: "manual"`): the target is never requested, so a redirect to loopback cannot land.
 * The check is on the literal host; a public name that resolves to a private address (DNS rebinding) is not caught.
 * No chrome.* here, so it runs under `node --test`.
 */

export class MediaError extends Error {
  /** True when the address was refused by policy (not a network or size failure): no fallback may retry it. */
  readonly refused: boolean;
  constructor(message: string, refused: boolean) {
    super(message);
    this.refused = refused;
  }
}

function ipv4Private(a: number, b: number): boolean {
  return (
    a === 0 || // 0.0.0.0/8 "this network"
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224 // multicast and reserved
  );
}

/** Groups of an IPv6 literal as eight 16-bit numbers, or null. Accepts the WHATWG-normalised form (no brackets). */
function ipv6Groups(h: string): number[] | null {
  let s = h;
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    s = s.slice(0, v4.index) + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const part = (p: string) => (p ? p.split(":").map((g) => parseInt(g, 16)) : []);
  const head = part(halves[0]!);
  const tail = halves.length === 2 ? part(halves[1]!) : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const out = [...head, ...Array<number>(fill).fill(0), ...tail];
  return out.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? out : null;
}

function ipv6Private(g: number[]): boolean {
  const zeroTo = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeroTo(7) && (g[7] === 0 || g[7] === 1)) return true; // :: and ::1
  if (zeroTo(5) && g[5] === 0xffff) return ipv4Private(g[6]! >> 8, g[6]! & 0xff); // IPv4-mapped
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0]! & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/** True when `raw` is a public http(s) address the Saver may fetch or show. */
export function mediaUrlAllowed(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  let host = u.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    const g = ipv6Groups(host.slice(1, -1));
    return g !== null && !ipv6Private(g);
  }
  host = host.replace(/\.$/, "");
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (v4) return !ipv4Private(Number(v4[1]), Number(v4[2]));
  if (!host.includes(".")) return false; // localhost and other single-label names
  if (host.endsWith(".localhost") || host.endsWith(".local")) return false;
  return true;
}

export interface MediaFetchOptions {
  fetch?: typeof fetch;
  /** Largest body accepted, in bytes. */
  max?: number;
  /** Deadline for the whole fetch, body included, in ms. */
  timeoutMs?: number;
  /** Cancels the download (a newer scan replaced the one that asked). A cancel is final: no fallback retries it. */
  signal?: AbortSignal;
}

/** Thrown by readCapped when a body is (or declares itself) larger than its cap. */
export class BodyTooLarge extends Error {}

/**
 * Read a response body into a Blob, stopping at `max` bytes: a declared Content-Length over the cap is refused before
 * any byte is read, and a body that streams past it is cancelled at the first chunk over (no `res.blob()`, which reads
 * everything first). `ctl` is aborted on refusal so the connection closes. Shared by fetchMedia and the API client.
 */
export async function readCapped(res: Response, max: number, ctl?: AbortController): Promise<Blob> {
  const declared = res.headers.get("content-length");
  if (declared !== null && Number(declared) > max) {
    ctl?.abort();
    await res.body?.cancel().catch(() => undefined);
    throw new BodyTooLarge(`body over ${max} bytes`);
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
        ctl?.abort();
        await reader.cancel().catch(() => undefined);
        throw new BodyTooLarge(`body over ${max} bytes`);
      }
      chunks.push(value);
    }
  }
  return new Blob(chunks as BlobPart[], { type: res.headers.get("content-type") ?? "" });
}
export const MEDIA_MAX_BYTES = 25 * 1024 * 1024;
export const MEDIA_TIMEOUT_MS = 30_000;
/** Largest image the panel shows as a thumbnail (it travels to the panel as a data: URL). */
export const MEDIA_THUMB_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Image bytes as a data: URL for a panel thumbnail. The panel never loads a page-supplied URL itself: an <img> follows
 * redirects, so a public address could send it to loopback (live check, 2026-12-08). Only image types pass.
 */
export async function mediaDataUrl(blob: Blob): Promise<string> {
  const type = blob.type.toLowerCase();
  if (!/^image\/[\w.+-]+$/.test(type)) throw new MediaError("Not an image", true);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${type};base64,${btoa(bin)}`;
}

/**
 * Fetch one page-supplied media URL under the policy. No token, no cookies, no referrer, no redirects.
 * Throws MediaError: `refused` for policy and redirect refusals (callers must not retry those another way).
 */
export async function fetchMedia(url: string, opts: MediaFetchOptions = {}): Promise<Blob> {
  if (!mediaUrlAllowed(url)) throw new MediaError("Refused: the image address is local or private", true);
  const doFetch = opts.fetch ?? fetch;
  const max = opts.max ?? MEDIA_MAX_BYTES;
  // One deadline for the whole download: it stays armed until the last body byte is read (review 1z B3).
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, opts.timeoutMs ?? MEDIA_TIMEOUT_MS);
  const cancelled = () => new MediaError("Cancelled", true);
  if (opts.signal?.aborted) {
    clearTimeout(timer);
    throw cancelled();
  }
  const onCancel = () => ctl.abort();
  opts.signal?.addEventListener("abort", onCancel, { once: true });
  try {
    const res = await doFetch(url, { credentials: "omit", redirect: "manual", referrerPolicy: "no-referrer", cache: "no-store", signal: ctl.signal });
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) throw new MediaError("Refused: the image address redirects", true);
    if (res.redirected || (res.url && res.url !== url && !mediaUrlAllowed(res.url))) throw new MediaError("Refused: the image address redirects", true);
    if (!res.ok) throw new MediaError(`HTTP ${res.status}`, false);
    try {
      return await readCapped(res, max, ctl);
    } catch (e) {
      if (e instanceof BodyTooLarge) throw new MediaError(`Image is larger than ${Math.round(max / (1024 * 1024))} MB`, true);
      throw e;
    }
  } catch (e) {
    if (opts.signal?.aborted) throw cancelled();
    if (timedOut) throw new MediaError("Image download timed out", false);
    throw e;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onCancel);
  }
}
