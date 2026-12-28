import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { sniffUpload } from "@stash/data";
import { UPLOAD_MAX_BYTES } from "@stash/schema";

export const FETCH_LIMITS = { maxBytes: 25 * 1024 * 1024, deadlineMs: 15_000, maxRedirects: 3, maxSide: 16_384, maxPixels: 100_000_000, maxUrl: 2048 };
const IMAGE_EXTS = new Set(["png", "jpg", "webp", "gif", "avif"]), NOT_PUBLIC = "the address is not public";

export class FetchRefused extends Error {
  /** `reason` is set where the answer itself says why there is no file: it wants a sign-in, or it is a web page. */
  constructor(readonly status: 413 | 422 | 502 | 504, message: string, readonly reason?: "sign_in" | "page") { super(message); }
}
const refuse = (message: string, status: 413 | 422 | 502 | 504 = 422, reason?: FetchRefused["reason"]) => new FetchRefused(status, message, reason);
/** What is asked for. The address checks and the way of connecting are the same for all. */
interface Wanted { accept: string; maxBytes: number; tooLarge: string; deadlineMs: number; late: string }
const IMAGE: Wanted = { accept: "image/*", maxBytes: FETCH_LIMITS.maxBytes, tooLarge: "larger than 25 MB", deadlineMs: FETCH_LIMITS.deadlineMs, late: "timed out after 15 seconds" };
const VIDEO: Wanted = { accept: "video/*", maxBytes: UPLOAD_MAX_BYTES, tooLarge: "larger than 200 MB", deadlineMs: 120_000, late: "timed out after 2 minutes" };

const v4Int = (s: string): number | null => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.some((x) => x > 255) ? null : ((p[0]! << 24) >>> 0) + (p[1]! << 16) + (p[2]! << 8) + p[3]!;
};
const V4_BLOCKED = ([
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const).map(([a, bits]) => [v4Int(a)!, bits] as const);
const v4Blocked = (n: number) => V4_BLOCKED.some(([base, bits]) => (n >>> (32 - bits)) === (base >>> (32 - bits)));

function v6Bytes(input: string): number[] | null {
  let s = input.split("%")[0]!.toLowerCase();
  const tail: number[] = [], dotted = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
  if (dotted) {
    const n = v4Int(dotted[1]!);
    if (n === null) return null;
    tail.push(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
    s = s.slice(0, -dotted[1]!.length) + "0:0";
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const grp = (h: string) => (h === "" ? [] : h.split(":"));
  const head = grp(halves[0]!), rest = halves.length === 2 ? grp(halves[1]!) : [], fill = 8 - head.length - rest.length;
  if ((halves.length === 2 && fill < 1) || (halves.length === 1 && fill !== 0)) return null;
  const all = [...head, ...Array(halves.length === 2 ? fill : 0).fill("0"), ...rest];
  if (all.length !== 8 || all.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  const bytes = all.flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 255]);
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
}

export function isBlockedAddress(input: string): boolean {
  const cut = input.indexOf("%"), ip = cut === -1 ? input : input.slice(0, cut), kind = isIP(ip);
  if (kind === 4) { const n = cut === -1 ? v4Int(ip) : null; return n === null || v4Blocked(n); }
  const b = kind === 6 ? v6Bytes(ip) : null;
  if (!b) return true;
  if (b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) return v4Blocked(((b[12]! << 24) >>> 0) + (b[13]! << 16) + (b[14]! << 8) + b[15]!);
  if ((b[0]! & 0xe0) !== 0x20 || (b[0] === 0x20 && b[1] === 0x01 && (b[2]! < 0x02 || (b[2] === 0x0d && b[3] === 0xb8)))) return true;
  return (b[0] === 0x20 && b[1] === 0x02) || (b[0] === 0x3f && b[1] === 0xff && (b[2]! & 0xf0) === 0);
}

type Checked = { url: URL; host: string; literal: boolean };
function checkImageUrl(raw: string, isBlocked = isBlockedAddress): Checked {
  if (typeof raw !== "string" || raw.length > FETCH_LIMITS.maxUrl) throw refuse("the address is longer than 2,048 characters");
  let url: URL;
  try { url = new URL(raw); } catch { throw refuse("the address is not a valid http or https URL"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw refuse("only http and https addresses");
  if (url.username || url.password) throw refuse("the address may not carry a user name or password");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase(), literal = isIP(host) !== 0;
  if (!host || (!literal && host.split(".").includes(""))) throw refuse(NOT_PUBLIC);
  if (literal ? isBlocked(host) : host === "localhost" || /\.(?:localhost|local|internal|ts\.net)$/.test(host) || !host.includes(".")) throw refuse(NOT_PUBLIC);
  if (url.port !== "" && url.port !== "80" && url.port !== "443") throw refuse("only ports 80 and 443");
  return { url, host, literal };
}

export function headerSize(b: Uint8Array, ext: string): { width: number; height: number } | null {
  const u16be = (i: number) => (b[i]! << 8) | b[i + 1]!, u16le = (i: number) => b[i]! | (b[i + 1]! << 8);
  const u32be = (i: number) => ((b[i]! << 24) >>> 0) + (b[i + 1]! << 16) + (b[i + 2]! << 8) + b[i + 3]!;
  if (ext === "png" && b.length >= 24) return { width: u32be(16), height: u32be(20) };
  if (ext === "gif" && b.length >= 10) return { width: u16le(6), height: u16le(8) };
  if (ext === "webp" && b.length >= 30) {
    const chunk = String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!);
    if (chunk === "VP8X") return { width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
    if (chunk === "VP8L") { const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24); return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) }; }
    return chunk === "VP8 " ? { width: u16le(26) & 0x3fff, height: u16le(28) & 0x3fff } : null;
  }
  if (ext === "jpg") {
    for (let i = 2; i + 9 < b.length; ) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1]!;
      if (m === 0xff) { i += 1; continue; }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      const len = u16be(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: u16be(i + 7), height: u16be(i + 5) };
      if (m === 0xda || len < 2) return null;
      i += 2 + len;
    }
  }
  return null;
}

export function checkImageBytes(bytes: Uint8Array): { ext: string; mime: string; width: number | null; height: number | null } {
  const type = sniffUpload(bytes);
  if (!type || type.kind !== "image" || !IMAGE_EXTS.has(type.ext)) throw refuse("not an image (PNG, JPEG, WebP, GIF or AVIF)");
  if (type.ext === "avif") return { ext: type.ext, mime: type.mime, width: null, height: null };
  const size = headerSize(bytes, type.ext);
  if (!size || size.width < 1 || size.height < 1) throw refuse("not an image: no readable size in its header");
  if (size.width > FETCH_LIMITS.maxSide || size.height > FETCH_LIMITS.maxSide || size.width * size.height > FETCH_LIMITS.maxPixels) {
    throw refuse("the image is larger than 16,384 px a side or 100 megapixels");
  }
  return { ext: type.ext, mime: type.mime, ...size };
}

type Resolved = { address: string; family: 4 | 6 };
export interface FetchDeps {
  resolve?: (host: string) => Promise<Resolved[]>;
  isBlocked?: (ip: string) => boolean;
  ca?: string | Buffer;
  connectPort?: (urlPort: number) => number;
  deadlineMs?: number;
  /** Whoever asked can stop it. */
  signal?: AbortSignal;
  /** How much has arrived, from 0 to 1. Null: the site did not say how large the file is. */
  onProgress?: (ratio: number | null) => void;
}
const systemResolve = async (host: string): Promise<Resolved[]> =>
  (await dnsLookup(host, { all: true, verbatim: true })).map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
const unmapped = (a: string | undefined) => (a ?? "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "").toLowerCase();
const onAbort = <T>(signal: AbortSignal, late: string, p: Promise<T>) => new Promise<T>((resolve, reject) => {
  const stop = () => reject(refuse(late, 504));
  if (signal.aborted) return stop();
  signal.addEventListener("abort", stop, { once: true });
  p.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
});

type Hop = { status: number; location: string | null; bytes: Uint8Array | null };
async function hop(target: Checked, want: Wanted, deps: FetchDeps, signal: AbortSignal): Promise<Hop> {
  const isBlocked = deps.isBlocked ?? isBlockedAddress;
  let pinned: Resolved;
  if (target.literal) pinned = { address: target.host, family: isIP(target.host) === 6 ? 6 : 4 };
  else {
    const records = await onAbort(signal, want.late, (deps.resolve ?? systemResolve)(target.host)).catch((e) => { throw e instanceof FetchRefused ? e : refuse("the name does not resolve", 502); });
    if (!records.length) throw refuse("the name does not resolve", 502);
    if (records.some((r) => isBlocked(r.address))) throw refuse(NOT_PUBLIC);
    pinned = records[0]!;
  }
  if (isBlocked(pinned.address)) throw refuse(NOT_PUBLIC);
  const lookup: LookupFunction = (_n, opts, cb) =>
    (opts as { all?: boolean }).all ? (cb as unknown as (e: null, a: Resolved[]) => void)(null, [pinned]) : cb(null, pinned.address, pinned.family);
  const secure = target.url.protocol === "https:", urlPort = Number(target.url.port || (secure ? 443 : 80));
  const options: https.RequestOptions = {
    method: "GET", host: target.literal ? pinned.address : target.host, port: deps.connectPort ? deps.connectPort(urlPort) : urlPort,
    path: `${target.url.pathname}${target.url.search}`,
    headers: { host: target.url.host, accept: want.accept, "accept-encoding": "identity", "user-agent": "StashHouse-Assistant/1 (+local)" },
    agent: secure ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false }), lookup, family: pinned.family, signal,
    ...(secure && { servername: target.literal ? undefined : target.host, rejectUnauthorized: true, ...(deps.ca ? { ca: deps.ca } : {}) }),
  };
  return new Promise<Hop>((resolve, reject) => {
    const req = (secure ? https : http).request(options, (res) => {
      const failRes = (err: FetchRefused) => { res.destroy(); reject(err); };
      if (unmapped(res.socket?.remoteAddress) !== unmapped(pinned.address)) return failRes(refuse(NOT_PUBLIC));
      const status = res.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status)) { res.destroy(); return resolve({ status, location: typeof res.headers.location === "string" ? res.headers.location : null, bytes: null }); }
      if (status !== 200) return failRes(refuse(`the server answered ${status}, not 200`, 502, status === 401 || status === 403 ? "sign_in" : undefined));
      if (want === VIDEO && /^\s*(?:text\/html|application\/xhtml)/i.test(res.headers["content-type"] ?? "")) return failRes(refuse("a web page, not a video", 422, SIGN_IN.test(target.url.hostname + target.url.pathname) ? "sign_in" : "page"));
      if (res.headers["content-encoding"]) return failRes(refuse("compressed responses are refused (Content-Encoding)"));
      const declared = Number(res.headers["content-length"] ?? NaN);
      if (Number.isFinite(declared) && declared > want.maxBytes) return failRes(refuse(want.tooLarge, 413));
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (c: Buffer) => { if ((total += c.length) > want.maxBytes) { res.destroy(); req.destroy(); reject(refuse(want.tooLarge, 413)); return; } chunks.push(c); deps.onProgress?.(declared > 0 ? Math.min(1, total / declared) : null); });
      res.on("end", () => resolve({ status, location: null, bytes: new Uint8Array(Buffer.concat(chunks, total)) }));
      res.on("error", (e: NodeJS.ErrnoException) => {
        if (signal.aborted) return reject(refuse(want.late, 504));
        console.warn("assistant fetch: the download failed", { host: target.host, code: e.code ?? null, detail: e.message });
        reject(refuse("the download failed", 502));
      });
    });
    req.on("error", (e: NodeJS.ErrnoException) => reject(
      signal.aborted ? refuse(want.late, 504)
        : /CERT|SSL|TLS|ERR_TLS|self.signed|altname|unable to verify/i.test(`${e.code ?? ""} ${e.message}`) ? refuse("the site's certificate is not valid for its name", 502)
        : refuse("could not connect to the site", 502),
    ));
    req.end();
  });
}

const SIGN_IN = /(?:^|[./_-])(?:log-?in|sign-?in|sso|oauth2?|auth|accounts?)(?:[./_-]|$)/i;

async function fetchPublic(raw: string, want: Wanted, deps: FetchDeps): Promise<{ bytes: Uint8Array; url: URL }> {
  deps.signal?.throwIfAborted();
  const isBlocked = deps.isBlocked ?? isBlockedAddress, controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.deadlineMs ?? want.deadlineMs), stop = () => controller.abort();
  deps.signal?.addEventListener("abort", stop, { once: true });
  try {
    let target = checkImageUrl(raw, isBlocked);
    for (let redirects = 0; ; redirects += 1) {
      const out = await onAbort(controller.signal, want.late, hop(target, want, deps, controller.signal));
      if (out.bytes) return { bytes: out.bytes, url: target.url };
      if (redirects >= FETCH_LIMITS.maxRedirects) throw refuse("more than 3 redirects");
      if (!out.location) throw refuse("a redirect without a Location", 502);
      let next: string;
      try { next = new URL(out.location, target.url).toString(); } catch { throw refuse("the redirect address is not a valid URL"); }
      const checked = checkImageUrl(next, isBlocked);
      if (target.url.protocol === "https:" && checked.url.protocol !== "https:") throw refuse("a redirect from https to http is refused");
      target = checked;
    }
  } catch (e) { deps.signal?.throwIfAborted(); throw e; } finally { clearTimeout(timer); deps.signal?.removeEventListener("abort", stop); }
}
export async function fetchPublicImage(raw: string, deps: FetchDeps = {}): Promise<{ bytes: Uint8Array; finalUrl: string; ext: string; mime: string; width: number | null; height: number | null }> {
  const { bytes, url } = await fetchPublic(raw, IMAGE, deps);
  return { bytes, finalUrl: url.toString(), ...checkImageBytes(bytes) };
}
/** The same guarded fetch for a video file. Whether the bytes are a video that can be used is for the caller to say. */
export async function fetchPublicVideo(raw: string, deps: FetchDeps = {}): Promise<{ bytes: Uint8Array; name: string }> {
  const { bytes, url } = await fetchPublic(raw, VIDEO, deps), last = url.pathname.split("/").at(-1) ?? "";
  try { return { bytes, name: decodeURIComponent(last) }; } catch { return { bytes, name: last }; }
}

export const FETCH_CONCURRENCY = { perToken: 2, perProcess: 4 };
type Slots = { total: number; byToken: Map<string, number> };
const SLOTS_KEY = Symbol.for("stash.assistant.fetch-slots");
const slots = (): Slots => ((globalThis as typeof globalThis & { [SLOTS_KEY]?: Slots })[SLOTS_KEY] ??= { total: 0, byToken: new Map() });
export function takeFetchSlot(tokenId: string): (() => void) | null {
  const s = slots(), mine = s.byToken.get(tokenId) ?? 0;
  if (mine >= FETCH_CONCURRENCY.perToken || s.total >= FETCH_CONCURRENCY.perProcess) return null;
  s.byToken.set(tokenId, mine + 1); s.total += 1;
  let given = false;
  return () => {
    if (given) return;
    given = true; s.total -= 1;
    const left = (s.byToken.get(tokenId) ?? 1) - 1;
    if (left <= 0) s.byToken.delete(tokenId); else s.byToken.set(tokenId, left);
  };
}
