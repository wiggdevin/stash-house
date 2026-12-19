export class MediaError extends Error {
  readonly refused: boolean;
  constructor(message: string, refused: boolean) { super(message); this.refused = refused; }
}
export class BodyTooLarge extends Error {}
class ReadFailure extends Error {
  readonly directStatus?: number;
  constructor(message: string, directStatus?: number) { super(message); if (directStatus !== undefined) this.directStatus = directStatus; }
}

const ipv4Private = (a: number, b: number) =>
  a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
function ipv6Groups(h: string): number[] | null {
  const halves = h.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) => `${((+a << 8) | +b).toString(16)}:${((+c << 8) | +d).toString(16)}`).split("::");
  if (halves.length > 2) return null;
  const part = (p: string) => (p ? p.split(":").map((g) => parseInt(g, 16)) : []), head = part(halves[0]!), tail = halves.length === 2 ? part(halves[1]!) : [], fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const out = [...head, ...Array<number>(fill).fill(0), ...tail];
  return out.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? out : null;
}
const ipv6Private = (g: number[]) => {
  const zeroTo = (n: number) => g.slice(0, n).every((x) => x === 0);
  return (zeroTo(7) && g[7]! <= 1) || (zeroTo(5) && g[5] === 0xffff && ipv4Private(g[6]! >> 8, g[6]! & 0xff)) || (g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xff00) === 0xff00;
};
export function mediaUrlAllowed(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return false;
  let host = u.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) { const g = ipv6Groups(host.slice(1, -1)); return g !== null && !ipv6Private(g); }
  host = host.replace(/\.$/, "");
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  return v4 ? !ipv4Private(+v4[1]!, +v4[2]!) : host.includes(".") && !host.endsWith(".localhost") && !host.endsWith(".local");
}

export async function readCapped(res: Response, max: number, ctl?: AbortController): Promise<Blob> {
  const fail = async (r?: ReadableStreamDefaultReader<Uint8Array>) => { ctl?.abort(); await (r ?? res.body)?.cancel().catch(() => undefined); throw new BodyTooLarge(`body over ${max} bytes`); };
  const declared = res.headers.get("content-length");
  if (declared !== null && Number(declared) > max) await fail();
  const chunks: Uint8Array[] = []; let total = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((total += value.byteLength) > max) await fail(reader);
      chunks.push(value);
    }
  }
  return new Blob(chunks as BlobPart[], { type: res.headers.get("content-type") ?? "" });
}

export const MEDIA_MAX_BYTES = 25 * 1024 * 1024, VIDEO_MAX_BYTES = 100 * 1024 * 1024, IN_PAGE_MAX_BYTES = 25 * 1024 * 1024;
export const MEDIA_TIMEOUT_MS = 30_000, MEDIA_THUMB_MAX_BYTES = 4 * 1024 * 1024;
export type MediaKind = "image" | "video";
export const mediaMaxFor = (kind: MediaKind) => (kind === "video" ? VIDEO_MAX_BYTES : MEDIA_MAX_BYTES);
export function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64), buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf;
}
export async function mediaDataUrl(blob: Blob): Promise<string> {
  const type = blob.type.toLowerCase();
  if (!/^image\/[\w.+-]+$/.test(type)) throw new MediaError("Not an image", true);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${type};base64,${btoa(bin)}`;
}

const whole = new WeakSet<Blob>();
export const lengthMatched = (b: Blob) => whole.has(b);
const identity = (res: Response) => /^(identity)?$/i.test((res.headers.get("content-encoding") ?? "").trim());
const title = (k: MediaKind) => (k === "video" ? "Video" : "Image");
const tooLarge = (k: MediaKind, max: number) => new MediaError(`${title(k)} is larger than ${Math.round(max / (1024 * 1024))} MB`, true);
const incomplete = (k: MediaKind) => new MediaError(`${title(k)} download was incomplete`, true);
const timedOutErr = (k: MediaKind) => new MediaError(`${title(k)} download timed out`, true);
const cancelled = () => new MediaError("Cancelled", true);

interface MediaFetchOptions { fetch?: typeof fetch; max?: number; timeoutMs?: number; signal?: AbortSignal; kind?: MediaKind }
export async function fetchMedia(url: string, opts: MediaFetchOptions = {}): Promise<Blob> {
  const what = opts.kind ?? "image";
  if (!mediaUrlAllowed(url)) throw new MediaError(`Refused: the ${what} address is local or private`, true);
  const max = opts.max ?? MEDIA_MAX_BYTES, ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, opts.timeoutMs ?? MEDIA_TIMEOUT_MS);
  if (opts.signal?.aborted) { clearTimeout(timer); throw cancelled(); }
  const onCancel = () => ctl.abort();
  opts.signal?.addEventListener("abort", onCancel, { once: true });
  try {
    const res = await (opts.fetch ?? fetch)(url, { credentials: "omit", redirect: "manual", referrerPolicy: "no-referrer", cache: "no-store", signal: ctl.signal });
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400) || res.redirected || (res.url && res.url !== url && !mediaUrlAllowed(res.url)))
      throw new MediaError(`Refused: the ${what} address redirects`, true);
    if (!res.ok) throw new MediaError(`HTTP ${res.status}`, false);
    if (res.status === 206 || res.headers.get("content-range") !== null) { ctl.abort(); await res.body?.cancel().catch(() => undefined); throw incomplete(what); }
    const declared = Number(res.headers.get("content-length") ?? NaN);
    let blob: Blob;
    try { blob = await readCapped(res, max, ctl); } catch (e) { throw e instanceof BodyTooLarge ? tooLarge(what, max) : e; }
    if (what === "video" && identity(res) && Number.isFinite(declared) && blob.size < declared) throw incomplete(what);
    if (identity(res) && res.headers.get("content-length") !== null && blob.size === declared) whole.add(blob);
    return blob;
  } catch (e) {
    if (opts.signal?.aborted) throw cancelled();
    if (timedOut) throw timedOutErr(what);
    throw e;
  } finally { clearTimeout(timer); opts.signal?.removeEventListener("abort", onCancel); }
}

export function fallbackAllowed(e: unknown): boolean {
  if (!(e instanceof Error) || e instanceof MediaError) return false;
  const m = /^Could not read the \w+ \((.*)\)$/s.exec(e.message), direct = (e as { directStatus?: unknown }).directStatus;
  if (!m || (typeof direct === "number" && direct !== 404 && direct !== 410)) return false;
  const http = /^HTTP (\d+)$/.exec(m[1]!);
  return http ? http[1] === "404" || http[1] === "410" : !/^(too large|partial|timed out)$/.test(m[1]!);
}

export type InPageRead = (url: string, max: number, timeoutMs: number) => Promise<{ b64: string; type: string; exact?: boolean } | { error: string }>;
export async function readMedia(url: string, opts: Omit<MediaFetchOptions, "kind"> & { kind: MediaKind; inPage: InPageRead }): Promise<Blob> {
  const { kind, inPage, ...rest } = opts, max = rest.max ?? mediaMaxFor(kind), deadline = Date.now() + (rest.timeoutMs ?? MEDIA_TIMEOUT_MS);
  let directStatus: number | undefined;
  try { return await fetchMedia(url, { ...rest, max, kind }); }
  catch (e) { if (e instanceof MediaError && e.refused) throw e; const http = e instanceof MediaError ? /^HTTP (\d+)$/.exec(e.message) : null; if (http) directStatus = +http[1]!; }
  if (rest.signal?.aborted) throw cancelled();
  const left = deadline - Date.now();
  if (left <= 0) throw timedOutErr(kind);
  const pageMax = Math.min(max, IN_PAGE_MAX_BYTES), got = await inPage(url, pageMax, left);
  if (rest.signal?.aborted) throw cancelled();
  if (Date.now() > deadline) throw timedOutErr(kind);
  if ("error" in got) {
    if (got.error === "too large") throw tooLarge(kind, pageMax);
    if (got.error === "partial") throw incomplete(kind);
    if (got.error === "timed out") throw timedOutErr(kind);
    throw new ReadFailure(`Could not read the ${kind} (${got.error})`, directStatus);
  }
  if (got.b64.length > Math.ceil(pageMax / 3) * 4) throw tooLarge(kind, pageMax);
  const blob = new Blob([fromBase64(got.b64)], { type: got.type });
  if (got.exact === true) whole.add(blob);
  return blob;
}
