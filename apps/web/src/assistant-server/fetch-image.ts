/**
 * The server-side fetch of an assistant save (Spec 3A, D6): one public image by its web address, nothing else.
 *
 * Rules, in order (each refusal names its rule):
 * - URL: http or https, no userinfo, at most 2,048 characters, port 80 or 443.
 * - Name: `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.ts.net`, a single-label name and a name with an empty
 *   label (`a..b`, `.a`, `localhost..`) are refused before any DNS lookup, and so is a blocked IP literal.
 * - DNS: every A and AAAA record must be public; one blocked record refuses the whole name. The connection then goes to
 *   one of the checked addresses through a fixed `lookup` (the name is never resolved twice), and the socket's peer
 *   address is compared with it before the response is read.
 * - No proxy: a fresh agent per request, so HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, NO_PROXY and NODE_USE_ENV_PROXY have
 *   no effect. TLS checks the certificate against the original name (`servername`); `rejectUnauthorized` stays true.
 * - Redirects: at most 3, each rechecked from the top; https to http is refused.
 * - Request: GET, `Accept: image/*`, `Accept-Encoding: identity`, a fixed user agent, no cookie, no referrer.
 * - Response: 200 only, no `Content-Encoding`, cut at 25 MiB, one 15 s deadline for everything.
 * - Bytes: PNG, JPEG, WebP, GIF or AVIF by content (sniffUpload); PNG, JPEG, GIF and WebP headers must declare no side
 *   over 16,384 px and at most 100 MP. AVIF is accepted on the byte cap alone.
 *
 * Test seams are arguments, never environment: `resolve`, `isBlocked`, `ca` and `connectPort` (fixtures listen on
 * random loopback ports; the URL port rule still applies to the URL).
 */
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { sniffUpload } from "@stash/data";

export const FETCH_LIMITS = { maxBytes: 25 * 1024 * 1024, deadlineMs: 15_000, maxRedirects: 3, maxSide: 16_384, maxPixels: 100_000_000, maxUrl: 2048 };
const IMAGE_EXTS = new Set(["png", "jpg", "webp", "gif", "avif"]);
const USER_AGENT = "StashHouse-Assistant/1 (+local)";

export class FetchRefused extends Error {
  constructor(
    readonly status: 413 | 422 | 502 | 504,
    message: string,
  ) {
    super(message);
  }
}
const refuse = (message: string, status: 413 | 422 | 502 | 504 = 422) => new FetchRefused(status, message);
const NOT_PUBLIC = "the address is not public";

// ---------------------------------------------------------------------------------------------------------------------
// Address check
// ---------------------------------------------------------------------------------------------------------------------

const V4_BLOCKED: [number, number][] = (
  [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
    ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
    ["203.0.113.0", 24], ["224.0.0.0", 3],
  ] as const
).map(([a, bits]) => [v4Int(a)!, bits]);

function v4Int(s: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!;
}
function v4Blocked(n: number): boolean {
  return V4_BLOCKED.some(([base, bits]) => (n >>> (32 - bits)) === (base >>> (32 - bits)));
}

/** 16 bytes of an IPv6 address (zone id dropped), or null when it does not parse. */
export function v6Bytes(input: string): number[] | null {
  let s = input.split("%")[0]!.toLowerCase();
  const tail: number[] = [];
  const dotted = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
  if (dotted) {
    const n = v4Int(dotted[1]!);
    if (n === null) return null;
    tail.push(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
    s = s.slice(0, -dotted[1]!.length) + "0:0";
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const groups = (h: string) => (h === "" ? [] : h.split(":"));
  const head = groups(halves[0]!);
  const rest = halves.length === 2 ? groups(halves[1]!) : [];
  const fill = 8 - head.length - rest.length;
  if ((halves.length === 2 && fill < 1) || (halves.length === 1 && fill !== 0)) return null;
  const all = [...head, ...Array(halves.length === 2 ? fill : 0).fill("0"), ...rest];
  if (all.length !== 8 || all.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  const bytes = all.flatMap((g) => [parseInt(g, 16) >> 8, parseInt(g, 16) & 255]);
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
}

/**
 * True when `ip` is not a public address.
 * - IPv4: refused when in 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.0.2/24, 192.88.99/24,
 *   192.168/16, 198.18/15, 198.51.100/24, 203.0.113/24 or 224/3 (which holds 240/4 and 255.255.255.255). An IPv4
 *   address with a zone id (`1.2.3.4%x`) is refused: zone ids are IPv6 only.
 * - IPv6 is an allowlist: only global unicast 2000::/3 passes, and within it 2001::/23 (Teredo, 2001:2::/48,
 *   2001:10::/28, 2001:20::/28), 2001:db8::/32, 2002::/16 and 3fff::/20 are refused. Everything else (::/96, the
 *   NAT64 prefixes, ::ffff:0:0:0/96, fc00::/7, fe80::/10, fec0::/10, ff00::/8, 100::/64, …) is refused. The one
 *   exception is IPv4-mapped ::ffff:a.b.c.d, which goes through the IPv4 table.
 * Anything that does not parse is refused. The zone id is cut once, here, for both families.
 */
export function isBlockedAddress(input: string): boolean {
  const cut = input.indexOf("%");
  const ip = cut === -1 ? input : input.slice(0, cut);
  const kind = isIP(ip);
  if (kind === 4) {
    if (cut !== -1) return true;
    const n = v4Int(ip);
    if (n === null) return true;
    return v4Blocked(n);
  }
  if (kind !== 6) return true;
  const b = v6Bytes(ip);
  if (!b) return true;
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return v4Blocked(((b[12]! << 24) >>> 0) + (b[13]! << 16) + (b[14]! << 8) + b[15]!);
  if ((b[0]! & 0xe0) !== 0x20) return true; // not 2000::/3
  if (b[0] === 0x20 && b[1] === 0x01 && b[2]! < 0x02) return true; // 2001::/23
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // 2001:db8::/32
  if (b[0] === 0x20 && b[1] === 0x02) return true; // 2002::/16
  if (b[0] === 0x3f && b[1] === 0xff && (b[2]! & 0xf0) === 0) return true; // 3fff::/20
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------
// URL and name checks
// ---------------------------------------------------------------------------------------------------------------------

type Checked = { url: URL; host: string; literal: boolean };

/** The URL rules and the pre-DNS name rules. Throws FetchRefused. */
export function checkImageUrl(raw: string, isBlocked: (ip: string) => boolean = isBlockedAddress): Checked {
  if (typeof raw !== "string" || raw.length > FETCH_LIMITS.maxUrl) throw refuse("the address is longer than 2,048 characters");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw refuse("the address is not a valid http or https URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw refuse("only http and https addresses");
  if (url.username || url.password) throw refuse("the address may not carry a user name or password");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host) throw refuse(NOT_PUBLIC);
  const literal = isIP(host) !== 0;
  if (!literal && host.split(".").includes("")) throw refuse(NOT_PUBLIC); // `a..b`, `.a`, `localhost..`
  if (literal ? isBlocked(host) : host === "localhost" || /\.(?:localhost|local|internal|ts\.net)$/.test(host) || !host.includes(".")) throw refuse(NOT_PUBLIC);
  if (url.port !== "" && url.port !== "80" && url.port !== "443") throw refuse("only ports 80 and 443");
  return { url, host, literal };
}

// ---------------------------------------------------------------------------------------------------------------------
// Image header dimensions
// ---------------------------------------------------------------------------------------------------------------------

/** Width and height declared in a PNG, GIF, WebP or JPEG header; null for AVIF or when no header size is found. */
export function headerSize(b: Uint8Array, ext: string): { width: number; height: number } | null {
  const u16be = (i: number) => (b[i]! << 8) | b[i + 1]!;
  const u16le = (i: number) => b[i]! | (b[i + 1]! << 8);
  const u32be = (i: number) => ((b[i]! << 24) >>> 0) + (b[i + 1]! << 16) + (b[i + 2]! << 8) + b[i + 3]!;
  if (ext === "png" && b.length >= 24) return { width: u32be(16), height: u32be(20) };
  if (ext === "gif" && b.length >= 10) return { width: u16le(6), height: u16le(8) };
  if (ext === "webp" && b.length >= 30) {
    const chunk = String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!);
    if (chunk === "VP8X") return { width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
    if (chunk === "VP8L") {
      const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
    }
    if (chunk === "VP8 ") return { width: u16le(26) & 0x3fff, height: u16le(28) & 0x3fff };
    return null;
  }
  if (ext === "jpg") {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1]!;
      if (marker === 0xff) { i += 1; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = u16be(i + 2);
      // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: u16be(i + 7), height: u16be(i + 5) };
      if (marker === 0xda || len < 2) return null;
      i += 2 + len;
    }
    return null;
  }
  return null;
}

/** The sniffed type of an allowed image, after the size rules. Throws FetchRefused. */
export function checkImageBytes(bytes: Uint8Array): { ext: string; mime: string; width: number | null; height: number | null } {
  const type = sniffUpload(bytes);
  if (!type || type.kind !== "image" || !IMAGE_EXTS.has(type.ext)) throw refuse("not an image (PNG, JPEG, WebP, GIF or AVIF)");
  if (type.ext === "avif") return { ext: type.ext, mime: type.mime, width: null, height: null };
  const size = headerSize(bytes, type.ext);
  if (!size || size.width < 1 || size.height < 1) throw refuse("not an image: no readable size in its header");
  if (size.width > FETCH_LIMITS.maxSide || size.height > FETCH_LIMITS.maxSide || size.width * size.height > FETCH_LIMITS.maxPixels)
    throw refuse("the image is larger than 16,384 px a side or 100 megapixels");
  return { ext: type.ext, mime: type.mime, ...size };
}

// ---------------------------------------------------------------------------------------------------------------------
// The fetch
// ---------------------------------------------------------------------------------------------------------------------

export type Resolved = { address: string; family: 4 | 6 };
export interface FetchDeps {
  /** Every A and AAAA record of a name. Default: the system resolver, all records. */
  resolve?: (host: string) => Promise<Resolved[]>;
  /** Default isBlockedAddress. */
  isBlocked?: (ip: string) => boolean;
  /** Extra trusted CA, tests only. */
  ca?: string | Buffer;
  /** The TCP port to dial for a URL port, tests only (fixtures listen on random ports). Default: the URL's port. */
  connectPort?: (urlPort: number) => number;
  deadlineMs?: number;
}

const systemResolve = async (host: string): Promise<Resolved[]> =>
  (await dnsLookup(host, { all: true, verbatim: true })).map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));

const unmapped = (a: string | undefined) => (a ?? "").replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "").toLowerCase();

function onAbort<T>(signal: AbortSignal, p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(refuse("timed out after 15 seconds", 504));
    const stop = () => reject(refuse("timed out after 15 seconds", 504));
    signal.addEventListener("abort", stop, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

type Hop = { status: number; location: string | null; bytes: Uint8Array | null };

async function hop(target: Checked, deps: FetchDeps, signal: AbortSignal): Promise<Hop> {
  const isBlocked = deps.isBlocked ?? isBlockedAddress;
  let pinned: Resolved;
  if (target.literal) {
    pinned = { address: target.host, family: isIP(target.host) === 6 ? 6 : 4 };
  } else {
    const records = await onAbort(signal, (deps.resolve ?? systemResolve)(target.host)).catch((e) => {
      throw e instanceof FetchRefused ? e : refuse("the name does not resolve", 502);
    });
    if (records.length === 0) throw refuse("the name does not resolve", 502);
    if (records.some((r) => isBlocked(r.address))) throw refuse(NOT_PUBLIC);
    pinned = records[0]!;
  }
  if (isBlocked(pinned.address)) throw refuse(NOT_PUBLIC);
  const lookup: LookupFunction = (_name, options, cb) => {
    if ((options as { all?: boolean }).all) (cb as unknown as (e: null, a: Resolved[]) => void)(null, [pinned]);
    else cb(null, pinned.address, pinned.family);
  };
  const secure = target.url.protocol === "https:";
  const urlPort = Number(target.url.port || (secure ? 443 : 80));
  const options: https.RequestOptions = {
    method: "GET",
    host: target.literal ? pinned.address : target.host,
    port: deps.connectPort ? deps.connectPort(urlPort) : urlPort,
    path: `${target.url.pathname}${target.url.search}`,
    headers: { host: target.url.host, accept: "image/*", "accept-encoding": "identity", "user-agent": USER_AGENT },
    // A fresh agent per request: no pooled socket, and no proxy from the environment.
    agent: secure ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false }),
    lookup,
    family: pinned.family,
    signal,
    ...(secure && { servername: target.literal ? undefined : target.host, rejectUnauthorized: true, ...(deps.ca ? { ca: deps.ca } : {}) }),
  };
  return new Promise<Hop>((resolve, reject) => {
    const req = (secure ? https : http).request(options, (res) => {
      const peer = unmapped(res.socket?.remoteAddress);
      if (peer !== unmapped(pinned.address)) {
        res.destroy();
        return reject(refuse(NOT_PUBLIC));
      }
      const status = res.statusCode ?? 0;
      // The body of a redirect or a refused status is never read: close the socket, so it cannot outlive the fetch.
      if ([301, 302, 303, 307, 308].includes(status)) {
        res.destroy();
        return resolve({ status, location: typeof res.headers.location === "string" ? res.headers.location : null, bytes: null });
      }
      if (status !== 200) {
        res.destroy();
        return reject(refuse(`the server answered ${status}, not 200`, 502));
      }
      const encoding = res.headers["content-encoding"];
      if (encoding !== undefined && encoding !== "") {
        res.destroy();
        return reject(refuse("compressed responses are refused (Content-Encoding)"));
      }
      const declared = Number(res.headers["content-length"] ?? NaN);
      if (Number.isFinite(declared) && declared > FETCH_LIMITS.maxBytes) {
        res.destroy();
        return reject(refuse("larger than 25 MB", 413));
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (c: Buffer) => {
        total += c.length;
        if (total > FETCH_LIMITS.maxBytes) {
          res.destroy();
          req.destroy();
          reject(refuse("larger than 25 MB", 413));
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => resolve({ status, location: null, bytes: new Uint8Array(Buffer.concat(chunks, total)) }));
      res.on("error", (e: NodeJS.ErrnoException) => {
        if (signal.aborted) return reject(refuse("timed out after 15 seconds", 504));
        // Parser and socket text can name addresses and ports: it stays in the server log, the caller gets fixed text.
        console.warn("assistant fetch: the download failed", { host: target.host, code: e.code ?? null, detail: e.message });
        reject(refuse("the download failed", 502));
      });
    });
    req.on("error", (e: NodeJS.ErrnoException) => {
      if (signal.aborted) return reject(refuse("timed out after 15 seconds", 504));
      if (/CERT|SSL|TLS|ERR_TLS|self.signed|altname|unable to verify/i.test(`${e.code ?? ""} ${e.message}`)) return reject(refuse("the site's certificate is not valid for its name", 502));
      reject(refuse("could not connect to the site", 502));
    });
    req.end();
  });
}

/** Fetch one public image. Returns the bytes and their checked type; throws FetchRefused naming the rule. */
export async function fetchPublicImage(raw: string, deps: FetchDeps = {}): Promise<{ bytes: Uint8Array; finalUrl: string; ext: string; mime: string; width: number | null; height: number | null }> {
  const isBlocked = deps.isBlocked ?? isBlockedAddress;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.deadlineMs ?? FETCH_LIMITS.deadlineMs);
  try {
    let target = checkImageUrl(raw, isBlocked);
    for (let redirects = 0; ; redirects += 1) {
      const out = await onAbort(controller.signal, hop(target, deps, controller.signal));
      if (out.bytes) return { bytes: out.bytes, finalUrl: target.url.toString(), ...checkImageBytes(out.bytes) };
      if (redirects >= FETCH_LIMITS.maxRedirects) throw refuse("more than 3 redirects");
      if (!out.location) throw refuse("a redirect without a Location", 502);
      let next: string;
      try {
        next = new URL(out.location, target.url).toString();
      } catch {
        throw refuse("the redirect address is not a valid URL");
      }
      const checked = checkImageUrl(next, isBlocked);
      if (target.url.protocol === "https:" && checked.url.protocol !== "https:") throw refuse("a redirect from https to http is refused");
      target = checked;
    }
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Load: 2 fetches at once per token, 4 per process
// ---------------------------------------------------------------------------------------------------------------------

export const FETCH_CONCURRENCY = { perToken: 2, perProcess: 4 };
type Slots = { total: number; byToken: Map<string, number> };
const SLOTS_KEY = Symbol.for("stash.assistant.fetch-slots");
function slots(): Slots {
  const g = globalThis as typeof globalThis & { [SLOTS_KEY]?: Slots };
  return (g[SLOTS_KEY] ??= { total: 0, byToken: new Map() });
}

/** Take a fetch slot; the returned function gives it back (once). Null when the token or the process is at its limit. */
export function takeFetchSlot(tokenId: string): (() => void) | null {
  const s = slots();
  const mine = s.byToken.get(tokenId) ?? 0;
  if (mine >= FETCH_CONCURRENCY.perToken || s.total >= FETCH_CONCURRENCY.perProcess) return null;
  s.byToken.set(tokenId, mine + 1);
  s.total += 1;
  let given = false;
  return () => {
    if (given) return;
    given = true;
    s.total -= 1;
    const left = (s.byToken.get(tokenId) ?? 1) - 1;
    if (left <= 0) s.byToken.delete(tokenId);
    else s.byToken.set(tokenId, left);
  };
}
