import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { addSavesWithChange, buildUserItem, createItemWithChange, getStore, isItemExistsError, isStoreChangeEmpty, saveUpload, sniffUpload, type Store } from "@stash/data";
import { discardUploads } from "@/lib/cleanup";
import {
  CreateItemInputSchema,
  HttpUrlSchema,
  normalizeResearchSource,
  RESEARCH_RESULT_ID_PATTERN,
  RESEARCH_SOURCES,
  ResearchResultItemSchema,
  UPLOAD_MAX_BYTES,
  WEB_REF_MAX,
  type ResearchProvenance,
  type ResearchResultItem,
  type ResearchSaveProvenance,
  type ResearchSourceId,
  type Rights,
  type StashItem,
  type StoreAgentChange,
  type StoreScope,
} from "@stash/schema";
import { searchComponents } from "@/inspo/twentyfirst";
import { inspoWords, searchInspo } from "@/maker/web-refs/inspo";
import { searchWebReferences } from "@/maker/web-refs/service";
import { AgentHttpError } from "./errors";
import { inspectImage } from "./providers/types";

export type ResearchWebMode = "search" | "fetch" | "images";

/**
 * Canonical id for a source name or accepted alias, or null. Guards the shared normaliser's result so a name that
 * only matches an inherited object key (such as "constructor") is refused like any other unknown name.
 */
export function researchSourceOf(raw: string): ResearchSourceId | null {
  const id: unknown = normalizeResearchSource(raw);
  return typeof id === "string" && (RESEARCH_SOURCES as readonly string[]).includes(id) ? (id as ResearchSourceId) : null;
}

const unknownSourceMessage = (raw: string) =>
  `unknown research source ${JSON.stringify(raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 60))}; use one of ${RESEARCH_SOURCES.join(", ")}`;

/** What a save records under `provenance.sourceMeta.research`. */
export interface SavedResearchProvenance {
  source: ResearchSourceId | null;
  query: string | null;
  pageUrl: string | null;
  retrievedAt: string | null;
  resultId: string | null;
  alsoFoundIn: ResearchSourceId[];
  /** true only when evidence is "matched": the server returned this URL with this provenance to this user. */
  verified: boolean;
  /** How the provenance was established; see matchSighting. */
  evidence: ResearchEvidence;
}

export interface ResearchWebInput {
  query?: string;
  url?: string;
  mode?: ResearchWebMode;
  /** Canonical ids or accepted aliases. Unknown names are refused with a 400. */
  sources?: string[];
  limit?: number;
}

/** A result as the shared contract types it; `id` is `rr_` + 16 hex of the normalised URL's sha256, stable across calls. */
export type ResearchWebResultItem = ResearchResultItem;

export interface ResearchSourceReport {
  requested: ResearchSourceId[] | null;
  searched: ResearchSourceId[];
  skipped: Array<{ source: ResearchSourceId; reason: string }>;
  /** retryable: the same request may work later (the source was busy, slow or unreachable). */
  failed: Array<{ source: ResearchSourceId; reason: string; retryable: boolean }>;
}

export interface ResearchWebOutput {
  results: ResearchWebResultItem[];
  warnings: string[];
  // researchWeb always sets these two; they are optional in the type so outputs built elsewhere before they existed still type-check.
  retrievedAt?: string;
  sources?: ResearchSourceReport;
}

export interface SaveWebAssetInput {
  url: string;
  title?: string;
  boardId?: string;
  kind?: string;
  tags?: string[];
  notes?: string;
  resultId?: string;
  provenance?: ResearchSaveProvenance;
}

export interface SaveWebAssetOutput {
  item: unknown;
  boardId?: string;
  deduplicated?: boolean;
  boardWarning?: string;
  /** On a duplicate: whether it matched an existing item by URL or (image and video bytes only) by content. */
  matchedBy?: "url" | "content";
  /** Board saves this call added; empty or absent when the item was already on the board. */
  saveIds?: string[];
  /** The research provenance stored on the returned item, or null when it has none. */
  provenance: SavedResearchProvenance | null;
}

/**
 * The one URL identity behind result ids, de-duplication, ranking, alsoFoundIn, save matching and the save lock:
 * the WHATWG href (scheme and host lower-cased, default port dropped, a bare host given its "/") without the
 * fragment. Path and query keep their case, so /Work and /work stay two results.
 */
export function researchUrlIdentity(url: string): string {
  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return trimmed;
  }
}

/** The normalised form a result's url is sent in (same as its identity, fragment kept). */
const normalisedHref = (url: string) => { try { return new URL(url.trim()).href; } catch { return url.trim(); } };

export function researchResultId(url: string): string {
  return `rr_${createHash("sha256").update(researchUrlIdentity(url)).digest("hex").slice(0, 16)}`;
}

// Every provenance the server handed out, per person (workspace and user) and result id, so a later save can be
// matched to the search it came from. A result id names a URL, not a search, so a save is verified only when its
// claim names one search the memory still holds (see matchSighting). In memory only, and bounded:
// - per result: up to 8 origins (source, query, page and alsoFoundIn), each with the times of its last 16 searches,
//   so repeating a search costs a time, not a slot that an earlier result on screen needs;
// - every search time is kept 6 hours;
// - up to 2000 results per person and 5000 in all; past the total, the person holding the most results gives one up,
//   so one person's research never pushes out another's.
// Whatever is dropped is remembered only as a time (lostUpTo), per result and per person, never across people.
const PROVENANCE_TTL_MS = 6 * 60 * 60 * 1000;
const PROVENANCE_ORIGINS_PER_RESULT = 8;
const PROVENANCE_TIMES_PER_ORIGIN = 16;
const PROVENANCE_RESULTS_PER_PERSON = 2000;
const PROVENANCE_RESULTS_MAX = 5000;
const PROVENANCE_MEMORY = Symbol.for("stash.research.provenance.v4");
/** A provenance without its time, normalised the way a claim is compared: cleaned query, page URL identity, sorted alsoFoundIn. */
type Origin = { source: ResearchSourceId; query: string | null; pageUrl: string | null; alsoFoundIn: ResearchSourceId[] };
type Seen = { origin: Origin; key: string; times: number[]; last: number };
/** lostUpTo: the latest search time among this result's sightings the memory has dropped. */
type Remembered = { origins: Seen[]; at: number; lostUpTo: number };
/** lostUpTo: the latest search time among results of this person the memory dropped whole. */
type PersonMemory = { results: Map<string, Remembered>; lostUpTo: number };
/** createdAt: the memory knows nothing from before it existed (a restart). */
type ProvenanceMemory = { people: Map<string, PersonMemory>; size: number; createdAt: number };
const provenanceMemory = (): ProvenanceMemory =>
  ((globalThis as { [PROVENANCE_MEMORY]?: ProvenanceMemory })[PROVENANCE_MEMORY] ??= { people: new Map(), size: 0, createdAt: Date.now() });
// Created with the module, so the first search of a process is already after the memory's start.
provenanceMemory();
const personKey = (scope: StoreScope) => `${scope.workspaceId}\n${scope.userId}`;

const normText = (text: string | null) => (text ? cleanText(text, 500) || null : null);
const normPage = (url: string | null) => (url ? researchUrlIdentity(url) : null);
/** Other sources as a set of canonical ids, without the primary source, sorted. */
function otherSources(ids: readonly string[], primary: ResearchSourceId | null): ResearchSourceId[] {
  const set = new Set<ResearchSourceId>();
  for (const id of ids) {
    const canonical = researchSourceOf(id);
    if (canonical && canonical !== primary) set.add(canonical);
  }
  return [...set].sort();
}
const originOf = (p: ResearchProvenance): Origin => ({
  source: p.source, query: normText(p.query), pageUrl: normPage(p.pageUrl), alsoFoundIn: otherSources(p.alsoFoundIn ?? [], p.source),
});
const originKey = (o: Origin) => JSON.stringify([o.source, o.query, o.pageUrl, o.alsoFoundIn]);

/** Drops one result's search times past the age bound, and its origins left without any, recording how recent they were. */
function dropExpired(entry: Remembered, now: number): void {
  for (const seen of entry.origins) {
    const expired = seen.times.filter((t) => now - t >= PROVENANCE_TTL_MS);
    if (!expired.length) continue;
    entry.lostUpTo = Math.max(entry.lostUpTo, ...expired);
    seen.times = seen.times.filter((t) => now - t < PROVENANCE_TTL_MS);
  }
  entry.origins = entry.origins.filter((seen) => seen.times.length > 0);
}
function dropResult(memory: ProvenanceMemory, person: PersonMemory, id: string, entry: Remembered): void {
  person.lostUpTo = Math.max(person.lostUpTo, entry.lostUpTo, ...entry.origins.flatMap((seen) => seen.times));
  person.results.delete(id);
  memory.size -= 1;
}

function rememberProvenance(scope: StoreScope, results: readonly ResearchWebResultItem[], now: number): void {
  const memory = provenanceMemory(), key = personKey(scope);
  const person = memory.people.get(key) ?? { results: new Map<string, Remembered>(), lostUpTo: -Infinity };
  memory.people.set(key, person);
  for (const r of results) {
    if (!r.savable) continue;
    const time = Date.parse(r.provenance.retrievedAt);
    let entry = person.results.get(r.id);
    if (entry) person.results.delete(r.id);
    else memory.size += 1;
    entry ??= { origins: [], at: now, lostUpTo: -Infinity };
    dropExpired(entry, now);
    const origin = originOf(r.provenance), okey = originKey(origin);
    let seen = entry.origins.find((o) => o.key === okey);
    if (!seen) entry.origins.push((seen = { origin, key: okey, times: [], last: now }));
    if (!seen.times.includes(time)) seen.times.push(time);
    seen.last = now;
    for (const dropped of seen.times.splice(0, Math.max(0, seen.times.length - PROVENANCE_TIMES_PER_ORIGIN))) {
      entry.lostUpTo = Math.max(entry.lostUpTo, dropped);
    }
    while (entry.origins.length > PROVENANCE_ORIGINS_PER_RESULT) {
      const oldest = entry.origins.reduce((a, b) => (b.last < a.last ? b : a));
      entry.lostUpTo = Math.max(entry.lostUpTo, ...oldest.times);
      entry.origins = entry.origins.filter((o) => o !== oldest);
    }
    entry.at = now;
    person.results.set(r.id, entry);
  }
  // Results past the age bound go first, then this person's oldest past their share, then, past the total, the
  // oldest of whoever holds the most. Maps keep insertion order and a result moves to the end when seen again.
  for (const [who, held] of memory.people) {
    for (const [id, entry] of held.results) {
      if (now - entry.at < PROVENANCE_TTL_MS) break;
      dropResult(memory, held, id, entry);
    }
    if (!held.results.size && now - held.lostUpTo >= PROVENANCE_TTL_MS) memory.people.delete(who);
  }
  for (const [id, entry] of person.results) {
    if (person.results.size <= PROVENANCE_RESULTS_PER_PERSON) break;
    dropResult(memory, person, id, entry);
  }
  while (memory.size > PROVENANCE_RESULTS_MAX) {
    const largest = [...memory.people.values()].reduce((a, b) => (b.results.size > a.results.size ? b : a));
    const [id, entry] = largest.results.entries().next().value!;
    dropResult(memory, largest, id, entry);
  }
}

type Sighting = { origin: Origin; time: number };
/**
 * The search sightings still held for a person's result, and the time at or before which some may have been lost:
 * dropped from this result, from this person's results, before the memory existed, or past the age bound.
 */
function sightingsOf(scope: StoreScope, resultId: string, now: number): { sightings: Sighting[]; horizon: number } {
  const memory = provenanceMemory(), person = memory.people.get(personKey(scope)), entry = person?.results.get(resultId);
  if (person && entry) {
    dropExpired(entry, now);
    if (!entry.origins.length) dropResult(memory, person, resultId, entry);
  }
  const horizon = Math.max(memory.createdAt - 1, now - PROVENANCE_TTL_MS, person?.lostUpTo ?? -Infinity, entry?.lostUpTo ?? -Infinity);
  const sightings = (entry?.origins ?? []).flatMap((seen) => seen.times.map((time) => ({ origin: seen.origin, time })));
  return { sightings, horizon };
}

/**
 * How a save's provenance was established. Only "matched" is verified, and only a full echo can match: the claim
 * carries forward every field of the result's provenance (source, query, pageUrl, retrievedAt and alsoFoundIn; a
 * null query or page counts as given). The verified record then holds exactly what the client claimed, normalised;
 * the server never fills in a field the client left out.
 * - matched: a full echo that equals exactly one search the server still holds for this URL.
 * - unmatched: the claim contradicts every search held for the URL, or its resultId belongs to another URL.
 * - ambiguous: the claim fits more than one held search, or it leaves a field out and a search the memory dropped
 *   could be the one it means.
 * - expired: the claim names a search older than what the memory still holds (age, count or restart).
 * - missing: the claim names a search time, and the server holds nothing for this URL and has dropped nothing then.
 * - insufficient: no claim, a claim without retrievedAt, or a partial claim (query, pageUrl or alsoFoundIn left
 *   out) that fits one held search. A result id names a URL and a partial claim names only part of a search, so
 *   neither can stand for the whole record. Such saves keep the client's cleaned claim, unverified.
 */
export type ResearchEvidence = "matched" | "unmatched" | "ambiguous" | "expired" | "missing" | "insufficient";

/**
 * Picks the search a save refers to. A held search fits when it agrees with every field the claim gives (query and
 * pageUrl normalised, retrievedAt as an instant, alsoFoundIn as a set). The save is verified only when the claim is
 * a full echo and exactly one held search fits; a partial claim is labelled (unmatched, expired, ambiguous or
 * insufficient) but never verified.
 */
function matchSighting(held: { sightings: readonly Sighting[]; horizon: number }, claim: ResearchSaveProvenance | undefined): { evidence: ResearchEvidence; provenance?: ResearchProvenance } {
  if (!claim || claim.retrievedAt === undefined) return { evidence: "insufficient" };
  const { sightings, horizon } = held;
  const at = Date.parse(claim.retrievedAt), lost = at <= horizon;
  if (!sightings.length) return { evidence: lost ? "expired" : "missing" };
  const source = researchSourceOf(claim.source);
  const query = claim.query === undefined ? undefined : normText(claim.query);
  const pageUrl = claim.pageUrl === undefined ? undefined : normPage(claim.pageUrl);
  const others = claim.alsoFoundIn === undefined ? undefined : JSON.stringify(otherSources(claim.alsoFoundIn, source));
  const fits = sightings.filter(({ origin: o, time }) =>
    o.source === source && time === at
    && (query === undefined || o.query === query)
    && (pageUrl === undefined || o.pageUrl === pageUrl)
    && (others === undefined || JSON.stringify(o.alsoFoundIn) === others));
  if (!fits.length) return { evidence: lost ? "expired" : "unmatched" };
  if (fits.length > 1) return { evidence: "ambiguous" };
  const complete = query !== undefined && pageUrl !== undefined && others !== undefined;
  if (!complete) return { evidence: lost ? "ambiguous" : "insufficient" };
  const { origin, time } = fits[0]!;
  return { evidence: "matched", provenance: { ...origin, alsoFoundIn: [...origin.alsoFoundIn], retrievedAt: new Date(time).toISOString() } };
}

// One save per workspace and URL at a time, so a retry racing the first attempt finds its item instead of copying it.
const SAVE_LOCKS = Symbol.for("stash.research.save-locks");
const saveLocks = (): Map<string, Promise<void>> =>
  ((globalThis as { [SAVE_LOCKS]?: Map<string, Promise<void>> })[SAVE_LOCKS] ??= new Map());

async function withSaveLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const locks = saveLocks(), previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => mine);
  locks.set(key, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
}

const USER_AGENT = "StashHouse/1.0 (+https://stash.house; web-research)";
const HTML_TIMEOUT_MS = 10_000;
const ASSET_TIMEOUT_MS = 20_000;
const HTML_MAX_BYTES = 1024 * 1024;
const ASSET_MAX_BYTES = Math.min(25 * 1024 * 1024, UPLOAD_MAX_BYTES);
const MAX_REDIRECTS = 3;
const CTRL = /[\u0000-\u001f\u007f]+/g;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
]);

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 & TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  let s = raw.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0]!;
  if (!s) return null;

  let ipv4Groups: [number, number] | null = null;
  const dotted = /^(.+:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const parts = dotted[2]!.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const [a, b, c, d] = parts as [number, number, number, number];
    ipv4Groups = [(a << 8) | b, (c << 8) | d];
    s = `${dotted[1]!}0:0`;
  }

  const halves = s.split("::");
  if (halves.length > 2) return null;

  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;

  const parts = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (parts.length !== 8 || parts.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;

  const groups = parts.map((g) => Number.parseInt(g, 16));
  if (ipv4Groups) {
    groups[6] = ipv4Groups[0];
    groups[7] = ipv4Groups[1];
  }
  return groups;
}

function isPrivateIpv6(raw: string): boolean {
  const groups = parseIpv6Groups(raw);
  if (!groups) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];

  // Unspecified (::), loopback (::1), and IPv4-compatible (::/96, e.g. ::127.0.0.1 / ::7f00:1)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;

  // IPv4-mapped IPv6 (::ffff:0:0/96) in both dotted (::ffff:127.0.0.1) and hex (::ffff:7f00:1) form
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    const ipv4 = `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
    return isPrivateIpv4(ipv4);
  }

  // IPv4-translated (::ffff:0:0:0/96)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true;

  // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
  if (g0 === 0x0064 && g1 === 0xff9b) return true;

  // Discard-only (100::/64)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;

  // 6to4 (2002::/16)
  if (g0 === 0x2002) return true;

  // Teredo (2001:0::/32, including 2001::...) and documentation (2001:db8::/32)
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8)) return true;

  // ULA (fc00::/7)
  if ((g0 & 0xfe00) === 0xfc00) return true;

  // Link-local (fe80::/10) and deprecated site-local (fec0::/10)
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;

  // Multicast (ff00::/8)
  if ((g0 & 0xff00) === 0xff00) return true;

  return false;
}

function isPrivateIp(ip: string): boolean {
  const cleaned = ip.replace(/^\[|\]$/g, "");
  const v = isIP(cleaned);
  if (v === 4) return isPrivateIpv4(cleaned);
  if (v === 6) return isPrivateIpv6(cleaned);
  return true;
}

interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

interface ResolvedPublicUrl {
  url: URL;
  host: string;
  literal: boolean;
  addresses: ResolvedAddress[];
}

/**
 * The checks a URL must pass before any DNS lookup. Fetching and saving apply them, and a result is marked savable
 * only when its URL passes them, so `savable` never promises a save the server would refuse on sight.
 */
function checkPublicUrlShape(raw: string): { url: URL; host: string; literal: ResolvedAddress | null } {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048) {
    throw new AgentHttpError(400, "invalid URL");
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new AgentHttpError(400, "invalid URL");
  }
  if (url.protocol !== "https:") {
    throw new AgentHttpError(400, "only https:// public URLs are allowed");
  }
  if (url.username || url.password) {
    throw new AgentHttpError(400, "URLs with credentials are not allowed");
  }
  if (url.port && url.port !== "443") {
    throw new AgentHttpError(400, "non-standard ports are not allowed");
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || BLOCKED_HOSTNAMES.has(host) || /\.(local|localhost|internal|home\.arpa|lan)$/i.test(host)) {
    throw new AgentHttpError(403, "private or local hostnames are blocked");
  }
  const bareHost = host.replace(/^\[|\]$/g, "");
  const ipKind = isIP(bareHost);
  if (ipKind !== 0) {
    if (isPrivateIp(bareHost)) throw new AgentHttpError(403, "private IP addresses are blocked");
    return { url, host: bareHost, literal: { address: bareHost, family: ipKind === 6 ? 6 : 4 } };
  }
  if (!host.includes(".")) {
    throw new AgentHttpError(403, "single-label hostnames are blocked");
  }
  return { url, host, literal: null };
}

/** Whether save_web_asset would try this URL: an http(s) URL the shared schema accepts that passes checkPublicUrlShape. */
export function isSavableUrl(url: string): boolean {
  if (!HttpUrlSchema.safeParse(url).success) return false;
  try {
    checkPublicUrlShape(url);
    return true;
  } catch {
    return false;
  }
}

async function resolveSafePublicUrl(raw: string): Promise<ResolvedPublicUrl> {
  const { url, host, literal } = checkPublicUrlShape(raw);
  if (literal) return { url, host, literal: true, addresses: [literal] };
  try {
    const records = await lookup(host, { all: true, verbatim: true });
    if (!records.length) throw new AgentHttpError(502, `host ${host} did not resolve`, null, { retryable: true });
    const addresses: ResolvedAddress[] = [];
    for (const rec of records) {
      if (isPrivateIp(rec.address)) {
        throw new AgentHttpError(403, `host ${host} resolved to a private address`);
      }
      addresses.push({ address: rec.address, family: rec.family === 6 ? 6 : 4 });
    }
    return { url, host, literal: false, addresses };
  } catch (e) {
    if (e instanceof AgentHttpError) throw e;
    throw new AgentHttpError(502, `could not resolve host ${host}`, null, { retryable: true });
  }
}

export async function assertSafePublicUrl(raw: string): Promise<URL> {
  return (await resolveSafePublicUrl(raw)).url;
}

async function readStreamCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const len = Number(res.headers.get("content-length"));
  if (Number.isFinite(len) && len > maxBytes) {
    void res.body?.cancel().catch(() => undefined);
    throw new AgentHttpError(413, `remote response exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
  }
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new AgentHttpError(413, `remote response exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
      }
      chunks.push(value);
    }
  } catch (e) {
    void reader.cancel().catch(() => undefined);
    throw e;
  }
  return Buffer.concat(chunks);
}

const NATIVE_FETCH = globalThis.fetch;

// A failed fetch says whether trying the same request again later can work: the remote end was busy, slow or
// unreachable (retryable), or the request itself cannot succeed (not retryable).
const TRANSIENT_HTTP = new Set([408, 425, 429, 500, 502, 503, 504]);
const remoteStatusError = (status: number) =>
  new AgentHttpError(502, `remote host returned HTTP ${status}`, null, { retryable: TRANSIENT_HTTP.has(status), remoteStatus: status });
const unreachableError = (e: unknown) =>
  new AgentHttpError(502, `could not fetch remote URL (${e instanceof Error ? e.name : "error"})`, null, { retryable: true });
/** Whether a failure from a fetch or a search adapter (including the Awwwards adapter's WebRefError) may pass on retry. */
function retryableOf(e: unknown): boolean {
  if (e instanceof AgentHttpError) return e.extra.retryable === true;
  const status = e && typeof e === "object" ? (e as { status?: unknown }).status : undefined;
  return typeof status === "number" && TRANSIENT_HTTP.has(status);
}

/** 21st.dev answered with links only: a rate limit (429), a busy server or no answer may pass later; no key or a refused key (401, 403) will not. */
function linksOnlyRetryable(found: { reason: "no_key" | "refused" | "unavailable"; status?: number }): boolean {
  if (found.reason === "no_key") return false;
  if (found.status === undefined) return found.reason === "unavailable";
  return TRANSIENT_HTTP.has(found.status);
}

function createPinnedLookup(addresses: ResolvedAddress[]): LookupFunction {
  return (_hostname, options, cb) => {
    const safe = addresses.filter((a) => !isPrivateIp(a.address));
    const wantAll = typeof options === "object" && options !== null && "all" in options && Boolean(options.all);
    if (!safe.length) {
      const err = new AgentHttpError(403, "resolved address is private") as NodeJS.ErrnoException;
      if (wantAll) {
        (cb as (err: NodeJS.ErrnoException | null, addresses: ResolvedAddress[]) => void)(err, []);
      } else {
        cb(err, "", 4);
      }
      return;
    }
    const wantFamily = typeof options === "number"
      ? options
      : typeof options === "object" && options !== null && "family" in options && (options.family === 4 || options.family === 6)
        ? options.family
        : undefined;
    const filtered = wantFamily ? safe.filter((a) => a.family === wantFamily) : safe;
    const chosen = filtered.length ? filtered : safe;

    if (wantAll) {
      (cb as (err: NodeJS.ErrnoException | null, addresses: ResolvedAddress[]) => void)(null, chosen);
      return;
    }
    const first = chosen[0]!;
    cb(null, first.address, first.family);
  };
}

interface SafeHttpResult {
  status: number;
  location: string | null;
  contentType: string;
  bytes: Uint8Array;
}

async function pinnedHttpsRequest(
  target: ResolvedPublicUrl,
  opts: { accept: string; timeoutMs: number; maxBytes: number },
): Promise<SafeHttpResult> {
  const agent = new https.Agent({ keepAlive: false });
  const signal = AbortSignal.timeout(opts.timeoutMs);
  const pinnedLookup = createPinnedLookup(target.addresses);

  try {
    return await new Promise<SafeHttpResult>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };

      const req = https.request(
        {
          method: "GET",
          hostname: target.literal ? target.addresses[0]!.address : target.host,
          port: Number(target.url.port || 443),
          path: `${target.url.pathname}${target.url.search}`,
          headers: {
            host: target.url.host,
            "user-agent": USER_AGENT,
            accept: opts.accept,
            "accept-encoding": "identity",
          },
          agent,
          lookup: pinnedLookup,
          ...(target.literal ? { family: target.addresses[0]!.family } : {}),
          servername: target.literal ? undefined : target.host,
          rejectUnauthorized: true,
          signal,
        },
        (res) => {
          const remoteAddr = res.socket?.remoteAddress;
          if (remoteAddr && isPrivateIp(remoteAddr)) {
            res.destroy();
            req.destroy();
            done(() => reject(new AgentHttpError(403, `host ${target.host} resolved to a private address`)));
            return;
          }

          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            const loc = typeof res.headers.location === "string" ? res.headers.location : null;
            res.destroy();
            done(() => resolve({ status, location: loc, contentType: "", bytes: new Uint8Array() }));
            return;
          }

          if (status < 200 || status >= 300) {
            res.destroy();
            done(() => reject(remoteStatusError(status)));
            return;
          }

          const contentLength = Number(res.headers["content-length"]);
          if (Number.isFinite(contentLength) && contentLength > opts.maxBytes) {
            res.destroy();
            req.destroy();
            done(() =>
              reject(new AgentHttpError(413, `remote response exceeds ${Math.round(opts.maxBytes / (1024 * 1024))} MB limit`)),
            );
            return;
          }

          const contentType = (typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : "")
            .split(";")[0]!
            .trim()
            .toLowerCase();

          const encoding = (typeof res.headers["content-encoding"] === "string" ? res.headers["content-encoding"] : "")
            .trim()
            .toLowerCase();

          let stream: NodeJS.ReadableStream = res;
          if (encoding === "gzip" || encoding === "x-gzip") {
            stream = res.pipe(createGunzip());
          } else if (encoding === "deflate") {
            stream = res.pipe(createInflate());
          } else if (encoding === "br") {
            stream = res.pipe(createBrotliDecompress());
          } else if (encoding && encoding !== "identity") {
            res.destroy();
            req.destroy();
            done(() => reject(new AgentHttpError(502, `unsupported content-encoding: ${encoding}`)));
            return;
          }

          const chunks: Buffer[] = [];
          let total = 0;

          stream.on("data", (chunk: Buffer | Uint8Array) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.byteLength;
            if (total > opts.maxBytes) {
              if (stream !== res && "destroy" in stream && typeof stream.destroy === "function") {
                stream.destroy();
              }
              res.destroy();
              req.destroy();
              done(() =>
                reject(new AgentHttpError(413, `remote response exceeds ${Math.round(opts.maxBytes / (1024 * 1024))} MB limit`)),
              );
              return;
            }
            chunks.push(buf);
          });

          stream.on("end", () => {
            done(() => resolve({ status, location: null, contentType, bytes: Buffer.concat(chunks, total) }));
          });

          const onStreamError = (e: unknown) => {
            if (stream !== res && "destroy" in stream && typeof stream.destroy === "function") {
              stream.destroy();
            }
            res.destroy();
            req.destroy();
            done(() => {
              if (e instanceof AgentHttpError) reject(e);
              else reject(unreachableError(e));
            });
          };

          stream.on("error", onStreamError);
          if (stream !== res) res.on("error", onStreamError);
        },
      );

      req.on("error", (e) => {
        done(() => {
          if (e instanceof AgentHttpError) reject(e);
          else reject(unreachableError(e));
        });
      });

      req.end();
    });
  } finally {
    agent.destroy();
  }
}

export async function safeFetch(
  rawUrl: string,
  opts: { accept: string; timeoutMs: number; maxBytes: number; fetchFn?: typeof fetch },
): Promise<{ finalUrl: string; contentType: string; bytes: Uint8Array }> {
  const customFetch = opts.fetchFn ?? (
    (globalThis.fetch !== NATIVE_FETCH && !("__nextPatched" in globalThis.fetch)) || "mock" in globalThis.fetch
      ? globalThis.fetch
      : null
  );
  let current = await resolveSafePublicUrl(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!customFetch) {
      const res = await pinnedHttpsRequest(current, opts);
      if (res.status >= 300 && res.status < 400) {
        if (!res.location || hop === MAX_REDIRECTS) {
          throw new AgentHttpError(502, "too many or invalid redirects");
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(res.location, current.url).toString();
        } catch {
          throw new AgentHttpError(502, "too many or invalid redirects");
        }
        current = await resolveSafePublicUrl(nextUrl);
        continue;
      }
      return { finalUrl: current.url.toString(), contentType: res.contentType, bytes: res.bytes };
    }

    let res: Response;
    try {
      res = await customFetch(current.url.toString(), {
        headers: { "user-agent": USER_AGENT, accept: opts.accept },
        redirect: "manual",
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
    } catch (e) {
      throw unreachableError(e);
    }
    if (res.status >= 300 && res.status < 400) {
      void res.body?.cancel().catch(() => undefined);
      const loc = res.headers.get("location");
      if (!loc || hop === MAX_REDIRECTS) {
        throw new AgentHttpError(502, "too many or invalid redirects");
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(loc, current.url).toString();
      } catch {
        throw new AgentHttpError(502, "too many or invalid redirects");
      }
      current = await resolveSafePublicUrl(nextUrl);
      continue;
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw remoteStatusError(res.status);
    }
    const contentType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    const bytes = await readStreamCapped(res, opts.maxBytes);
    return { finalUrl: current.url.toString(), contentType, bytes };
  }
  throw new AgentHttpError(502, "too many redirects");
}

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function safeUrlFilename(rawUrl: string): string {
  const url = new URL(rawUrl);
  const seg = url.pathname.split("/").pop();
  if (!seg) return url.hostname;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

export function cleanText(raw: string | null | undefined, max = 300): string {
  if (!raw) return "";
  return raw
    .replace(/&(amp|lt|gt|quot|apos|#39);|&#(\d+);/gi, (match, name: string | undefined, num: string | undefined) => {
      if (num !== undefined) {
        const cp = Number(num);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      }
      const key = (name ?? "").toLowerCase();
      return key === "#39" ? "'" : (HTML_ENTITIES[key] ?? match);
    })
    .replace(CTRL, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function resolveHttps(raw: string | null | undefined, base: string): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw.trim(), base);
    if (u.protocol !== "https:" || u.username || u.password || u.href.length > 2048) return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}

interface ParsedPageMeta {
  title: string;
  description?: string;
  ogImage?: string;
  tags: string[];
  mediaUrls: Array<{ url: string; kind: "image" | "video"; alt?: string }>;
}

function extractMetaContent(html: string, attrName: string, attrValue: string): string | null {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re1 = new RegExp(`<meta\\b[^>]*\\b${attrName}\\s*=\\s*["']${escaped}["'][^>]*\\bcontent\\s*=\\s*["']([^"']+)["'][^>]*>`, "i");
  const re2 = new RegExp(`<meta\\b[^>]*\\bcontent\\s*=\\s*["']([^"']+)["'][^>]*\\b${attrName}\\s*=\\s*["']${escaped}["'][^>]*>`, "i");
  const m = re1.exec(html) ?? re2.exec(html);
  return m?.[1] ?? null;
}

function parseHtmlPage(html: string, baseUrl: string): ParsedPageMeta {
  const titleMatch = /<title\b[^>]*>([\s\S]{1,400}?)<\/title>/i.exec(html);
  const ogTitle = extractMetaContent(html, "property", "og:title") ?? extractMetaContent(html, "name", "twitter:title");
  const title = cleanText(ogTitle ?? titleMatch?.[1], 200) || new URL(baseUrl).hostname;

  const description = cleanText(
    extractMetaContent(html, "property", "og:description")
      ?? extractMetaContent(html, "name", "description")
      ?? extractMetaContent(html, "name", "twitter:description"),
    400,
  ) || undefined;

  const ogImage = resolveHttps(
    extractMetaContent(html, "property", "og:image")
      ?? extractMetaContent(html, "property", "og:image:secure_url")
      ?? extractMetaContent(html, "name", "twitter:image"),
    baseUrl,
  );

  const keywordsRaw = extractMetaContent(html, "name", "keywords") ?? "";
  const tags = [...new Set(keywordsRaw.split(",").map((t) => cleanText(t, 40).toLowerCase()).filter(Boolean))].slice(0, 12);

  const mediaUrls: Array<{ url: string; kind: "image" | "video"; alt?: string }> = [];
  const seen = new Set<string>();
  const addMedia = (rawUrl: string | null | undefined, kind: "image" | "video", alt?: string) => {
    const resolved = resolveHttps(rawUrl, baseUrl);
    if (!resolved || seen.has(resolved) || mediaUrls.length >= 16) return;
    seen.add(resolved);
    mediaUrls.push({ url: resolved, kind, ...(alt ? { alt: cleanText(alt, 120) } : {}) });
  };

  if (ogImage) addMedia(ogImage, "image", title);

  const ogVideo = extractMetaContent(html, "property", "og:video") ?? extractMetaContent(html, "property", "og:video:secure_url");
  if (ogVideo) addMedia(ogVideo, "video", title);

  for (const m of html.matchAll(/<video\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    addMedia(m[1], "video");
  }
  for (const m of html.matchAll(/<source\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    const tag = m[0]!;
    const isVid = /type\s*=\s*["']video\//i.test(tag) || /\.(mp4|webm|mov)(\?|$)/i.test(m[1]!);
    if (isVid) addMedia(m[1], "video");
  }
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0]!;
    const src = /\b(?:src|data-src)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (!src || src.startsWith("data:")) continue;
    const alt = /\balt\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1];
    addMedia(src, "image", alt);
  }

  return { title, description, ogImage, tags, mediaUrls };
}

type ResultDraft = Omit<ResearchWebResultItem, "id" | "source" | "savable" | "provenance">;
type Candidate = ResultDraft & { source: ResearchSourceId; pageUrl: string | null };

async function searchDuckDuckGoInstant(query: string, limit: number): Promise<ResultDraft[]> {
  const endpoint = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
  const { bytes } = await safeFetch(endpoint, {
    accept: "application/json",
    timeoutMs: 5_000,
    maxBytes: 512 * 1024,
  });
  type DdgTopic = { Text?: string; FirstURL?: string; Icon?: { URL?: string }; Topics?: DdgTopic[] };
  const data = JSON.parse(new TextDecoder().decode(bytes)) as {
    Heading?: string;
    AbstractText?: string;
    AbstractURL?: string;
    Image?: string;
    RelatedTopics?: DdgTopic[];
  };
  const out: ResultDraft[] = [];
  if (data.AbstractURL && /^https:\/\//i.test(data.AbstractURL)) {
    out.push({
      title: cleanText(data.Heading || query, 160),
      url: data.AbstractURL,
      ...(data.AbstractText ? { snippet: cleanText(data.AbstractText, 300) } : {}),
      ...(data.Image ? { imageUrl: resolveHttps(data.Image, "https://duckduckgo.com") } : {}),
    });
  }
  const topics = (data.RelatedTopics ?? []).flatMap((t) => (Array.isArray(t.Topics) ? t.Topics : [t]));
  for (const t of topics) {
    if (out.length >= limit) break;
    if (!t.FirstURL || !/^https:\/\//i.test(t.FirstURL) || !t.Text) continue;
    const text = cleanText(t.Text, 300);
    const dash = text.indexOf(" - ");
    out.push({
      title: dash > 0 ? text.slice(0, dash) : text.slice(0, 100),
      url: t.FirstURL,
      snippet: text,
      ...(t.Icon?.URL ? { imageUrl: resolveHttps(t.Icon.URL, "https://duckduckgo.com") } : {}),
    });
  }
  return out;
}

const urlKey = researchUrlIdentity;

function rankAndMergeResults<T extends { url: string; imageUrl?: string }>(
  buckets: {
    url: T[];
    web: T[];
    awwwards: T[];
    twentyfirst: T[];
    inspo: T[];
  },
  mode: ResearchWebMode,
  limit: number,
  hasTextQuery: boolean,
): T[] {
  const ordered: T[] = [];
  const seenUrls = new Set<string>();
  const pushUnique = (item: T): boolean => {
    const key = urlKey(item.url);
    if (!key || seenUrls.has(key)) return false;
    seenUrls.add(key);
    ordered.push(item);
    return true;
  };

  // In fetch mode or URL-only mode, preserve URL inspection order directly
  if (mode === "fetch" || !hasTextQuery) {
    const urlPool = mode === "images"
      ? [...buckets.url.filter((r) => Boolean(r.imageUrl)), ...buckets.url.filter((r) => !r.imageUrl)]
      : buckets.url;
    for (const r of urlPool) {
      if (ordered.length >= limit) break;
      pushUnique(r);
    }
    return ordered;
  }

  // If both url and query were given, reserve up to half the slots for direct URL hits
  if (buckets.url.length) {
    const urlBudget = Math.max(1, Math.min(buckets.url.length, Math.ceil(limit / 2)));
    const urlPool = mode === "images"
      ? [...buckets.url.filter((r) => Boolean(r.imageUrl)), ...buckets.url.filter((r) => !r.imageUrl)]
      : buckets.url;
    let added = 0;
    for (const r of urlPool) {
      if (added >= urlBudget || ordered.length >= limit) break;
      if (pushUnique(r)) added++;
    }
  }

  // Round-robin interleave external sources ahead of local inspo so local inspo never crowds out general web results
  const externalBuckets = [buckets.web, buckets.awwwards, buckets.twentyfirst].filter((b) => b.length > 0);
  const hasExternal = externalBuckets.length > 0;
  const inspoPrimaryCap = hasExternal ? Math.max(1, Math.floor((limit - ordered.length) / 2)) : limit;
  const inspoPrimary = buckets.inspo.slice(0, inspoPrimaryCap);
  const inspoOverflow = buckets.inspo.slice(inspoPrimaryCap);

  const primaryQueues = [...externalBuckets, ...(inspoPrimary.length ? [inspoPrimary] : [])];
  const cursors = primaryQueues.map(() => 0);

  let progressed = true;
  while (ordered.length < limit && progressed) {
    progressed = false;
    for (let i = 0; i < primaryQueues.length && ordered.length < limit; i++) {
      const q = primaryQueues[i]!;
      while (cursors[i]! < q.length) {
        const candidate = q[cursors[i]!]!;
        cursors[i] = cursors[i]! + 1;
        if (pushUnique(candidate)) {
          progressed = true;
          break;
        }
      }
    }
  }

  // Fill any remaining slots with overflow local inspo hits
  for (const r of inspoOverflow) {
    if (ordered.length >= limit) break;
    pushUnique(r);
  }

  // In images mode, stably prioritize results with visual/image URLs
  if (mode === "images") {
    const withImage = ordered.filter((r) => Boolean(r.imageUrl));
    const withoutImage = ordered.filter((r) => !r.imageUrl);
    return [...withImage, ...withoutImage].slice(0, limit);
  }

  return ordered.slice(0, limit);
}

const RESEARCH_LIMIT_MAX = 25;
// Without a source choice each query adapter gets a share, so no single source crowds the others out.
const SHARED_CAP = { inspo: 8, awwwards: 6, web: 8 } as const;
// With an explicit choice a chosen source may fill the whole limit, up to what it can return.
const CHOSEN_CAP = { inspo: RESEARCH_LIMIT_MAX, awwwards: WEB_REF_MAX, web: RESEARCH_LIMIT_MAX } as const;

function requestedSources(raw: readonly unknown[] | undefined): ResearchSourceId[] | null {
  if (!raw?.length) return null;
  const ids: ResearchSourceId[] = [];
  for (const name of raw) {
    const id = typeof name === "string" ? researchSourceOf(name) : null;
    if (!id) throw new AgentHttpError(400, unknownSourceMessage(typeof name === "string" ? name : String(name)), null, { reason: "unknown_source" });
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

function skipReason(id: ResearchSourceId, mode: ResearchWebMode, textQuery: string): string {
  if (id === "url") return "no url given";
  if (mode === "fetch") return "fetch mode inspects the url only";
  if (!textQuery) return "needs a text query";
  if (id === "21st") return "21st.dev has no image results";
  return "not available";
}

export async function researchWeb(scope: StoreScope, input: ResearchWebInput): Promise<ResearchWebOutput> {
  const warnings: string[] = [];
  const askedLimit = typeof input.limit === "number" && Number.isFinite(input.limit) ? Math.floor(input.limit) : 10;
  const limit = Math.min(Math.max(1, askedLimit), RESEARCH_LIMIT_MAX);
  if (askedLimit > RESEARCH_LIMIT_MAX) warnings.push(`limit capped at ${RESEARCH_LIMIT_MAX}`);
  const query = input.query?.trim() ?? "";
  const directUrl = input.url?.trim() || (/^https:\/\//i.test(query) ? query : undefined);
  const textQuery = query && query !== directUrl ? query : "";
  const mode: ResearchWebMode = input.mode ?? (directUrl && !textQuery ? "fetch" : "search");
  const requested = requestedSources(input.sources);
  const nowMs = Date.now();
  const retrievedAt = new Date(nowMs).toISOString();
  const report: ResearchSourceReport = { requested, searched: [], skipped: [], failed: [] };
  const finish = (results: ResearchWebResultItem[]): ResearchWebOutput => ({ results, warnings, retrievedAt, sources: report });

  if (mode === "fetch" && !directUrl) {
    warnings.push("fetch mode requires a public https:// url");
    return finish([]);
  }

  // Plan every source before any network call: a choice that cannot run fails fast, and nothing unchosen runs.
  const chosen = (id: ResearchSourceId) => !requested || requested.includes(id);
  // Before canonical ids existed, "web" also inspected a url given on its own. It still does for a URL-only request
  // (no text query, in any mode); with a text query too, "web" means web search only and the url runs only when
  // "url" is chosen, so mode "fetch" with a text query and without "url" is refused below, before any fetch.
  const urlOnly = !textQuery;
  const urlChosen = !requested || requested.includes("url") || (requested.includes("web") && urlOnly);
  if (mode === "fetch" && !urlChosen) {
    throw new AgentHttpError(
      400,
      `mode "fetch" only inspects the url, but the chosen sources (${requested!.join(", ")}) leave it out; add "url" or use mode "search"`,
      null,
      { reason: "source_conflict" },
    );
  }
  const canQuery = mode !== "fetch" && Boolean(textQuery);
  const plan: Record<ResearchSourceId, boolean> = {
    url: Boolean(directUrl) && urlChosen,
    web: canQuery && chosen("web"),
    awwwards: canQuery && chosen("awwwards"),
    // 21st.dev answers only components, so it sits out images mode. Unchosen, it runs only when a key is set.
    "21st": canQuery && mode !== "images" && (requested ? requested.includes("21st") : Boolean(process.env.TWENTYFIRST_API_KEY?.trim())),
    inspo: canQuery && chosen("inspo"),
  };
  for (const id of requested ?? []) {
    if (!plan[id]) report.skipped.push({ source: id, reason: skipReason(id, mode, textQuery) });
  }
  if (requested && !RESEARCH_SOURCES.some((id) => plan[id])) {
    throw new AgentHttpError(
      400,
      `none of the chosen sources can run: ${report.skipped.map((s) => `${s.source} (${s.reason})`).join("; ")}`,
      null,
      { reason: "source_unusable", skipped: report.skipped },
    );
  }
  if (directUrl && !plan.url) warnings.push('url not inspected: source "url" was not chosen');
  report.searched = RESEARCH_SOURCES.filter((id) => plan[id]);

  const buckets = {
    url: [] as Candidate[],
    web: [] as Candidate[],
    awwwards: [] as Candidate[],
    twentyfirst: [] as Candidate[],
    inspo: [] as Candidate[],
  };
  const candidate = (source: ResearchSourceId, draft: ResultDraft, pageUrl: string | null = null): Candidate => ({ ...draft, source, pageUrl });
  const fail = (source: ResearchSourceId, warning: string, reason: string, retryable: boolean) => {
    warnings.push(warning);
    report.failed.push({ source, reason, retryable });
  };
  const cap = (id: keyof typeof SHARED_CAP) => Math.min(limit, requested ? CHOSEN_CAP[id] : SHARED_CAP[id]);

  // 1. Direct URL inspection
  if (plan.url && directUrl) {
    try {
      const fetched = await safeFetch(directUrl, {
        accept: "text/html,application/xhtml+xml,image/*,video/*;q=0.9,*/*;q=0.5",
        timeoutMs: HTML_TIMEOUT_MS,
        maxBytes: HTML_MAX_BYTES,
      });
      if (fetched.contentType.includes("html") || fetched.contentType === "application/xhtml+xml") {
        const html = new TextDecoder("utf-8", { fatal: false }).decode(fetched.bytes);
        const meta = parseHtmlPage(html, fetched.finalUrl);
        const mediaItems = (mode === "images"
          ? [...meta.mediaUrls.filter((m) => m.kind === "image"), ...meta.mediaUrls.filter((m) => m.kind !== "image")]
          : meta.mediaUrls
        ).map((m) => candidate("url", {
          title: m.alt || `${meta.title} (${m.kind})`,
          url: m.url,
          snippet: `${m.kind} extracted from ${new URL(fetched.finalUrl).hostname}`,
          ...(m.kind === "image" ? { imageUrl: m.url } : {}),
          tags: [m.kind, ...meta.tags.slice(0, 4)],
        }, fetched.finalUrl));

        const pageEntry = candidate("url", {
          title: meta.title,
          url: fetched.finalUrl,
          ...(meta.description ? { snippet: meta.description } : {}),
          ...(meta.ogImage ? { imageUrl: meta.ogImage } : {}),
          ...(meta.tags.length ? { tags: meta.tags } : {}),
        });

        if (mode === "images") {
          buckets.url.push(...mediaItems, pageEntry);
        } else {
          buckets.url.push(pageEntry, ...mediaItems);
        }
      } else {
        const sniffed = sniffUpload(fetched.bytes);
        const host = new URL(fetched.finalUrl).hostname;
        buckets.url.push(candidate("url", {
          title: safeUrlFilename(fetched.finalUrl).slice(0, 160),
          url: fetched.finalUrl,
          snippet: `${sniffed?.mime ?? (fetched.contentType || "remote asset")} (${fetched.bytes.byteLength} bytes)`,
          ...(sniffed?.kind === "image" ? { imageUrl: fetched.finalUrl } : {}),
          ...(sniffed ? { tags: [sniffed.kind, sniffed.ext] } : {}),
        }));
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : "unknown error";
      fail("url", `URL inspection failed: ${message}`, message, retryableOf(e));
    }
  }

  // 2. Query-based adapters, each only when planned
  if (plan.inspo) {
    // 2a. Local inspo catalog (offline, fast, deterministic)
    try {
      // Sites only: catalogue component notes have no web page, and asking for sites keeps them from taking slots.
      const inspo = searchInspo({ words: inspoWords(textQuery), kind: "site", tags: [] }, cap("inspo"));
      for (const hit of inspo.hits) {
        // Catalogue component notes have no web page (their pageUrl is an inspo: id); they cannot be opened or saved.
        if (!hit.liveUrl && !/^https?:\/\//i.test(hit.pageUrl)) continue;
        buckets.inspo.push(candidate("inspo", {
          title: hit.title,
          url: hit.liveUrl ?? hit.pageUrl,
          snippet: `${hit.kind} reference from local inspo catalog`,
          tags: hit.tags,
        }));
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : "unknown error";
      fail("inspo", `inspo catalog search failed: ${message}`, message, false);
    }
  }

  const tasks: Promise<void>[] = [];

  // 2b. Awwwards web references
  if (plan.awwwards) {
    tasks.push(
      (async () => {
        try {
          const set = await searchWebReferences(
            { q: textQuery, source: "awwwards", limit: cap("awwwards") },
            scope,
          );
          for (const r of set.results) {
            const url = r.liveUrl ?? r.pageUrl;
            buckets.awwwards.push(candidate("awwwards", {
              title: r.title,
              url,
              snippet: [r.studio, ...r.awards].filter(Boolean).join(" · ") || "Awwwards web reference",
              tags: r.tags,
            }, url !== r.pageUrl ? r.pageUrl : null));
          }
        } catch (e) {
          const message = e instanceof Error ? e.message : "network error";
          fail("awwwards", `Awwwards unavailable: ${message}`, message, retryableOf(e));
        }
      })(),
    );
  }

  // 2c. 21st.dev components
  if (plan["21st"]) {
    tasks.push(
      (async () => {
        try {
          const found = await searchComponents(textQuery);
          if (found.mode === "results") {
            for (const c of found.results) {
              buckets.twentyfirst.push(candidate("21st", {
                title: c.name,
                url: c.url,
                snippet: [c.from, c.used, c.motion ? "animated" : null].filter(Boolean).join(" · ") || "21st.dev component",
                tags: c.motion ? ["component", "motion"] : ["component"],
              }));
            }
          } else {
            // Every attempted search reports a links-only answer, chosen or not: a default search runs 21st.dev only
            // with a key (see the plan), so this is a rate limit, a refused key or an outage, never the no-key skip.
            const reason = found.status === undefined ? found.reason : `${found.reason} (HTTP ${found.status})`;
            fail("21st", `21st.dev search returned links only (${reason})`, reason, linksOnlyRetryable(found));
          }
        } catch (e) {
          const message = e instanceof Error ? e.message : "unknown error";
          fail("21st", `21st.dev search failed: ${message}`, message, retryableOf(e));
        }
      })(),
    );
  }

  // 2d. General web search adapter
  if (plan.web) {
    tasks.push(
      (async () => {
        try {
          const webHits = await searchDuckDuckGoInstant(textQuery, cap("web"));
          buckets.web.push(...webHits.map((hit) => candidate("web", hit)));
        } catch (e) {
          const message = e instanceof Error ? e.message : "network error";
          fail("web", `web search unavailable: ${message}`, message, retryableOf(e));
        }
      })(),
    );
  }

  await Promise.all(tasks);

  if (!textQuery && !directUrl) {
    warnings.push("provide a search query or a public https:// url");
  }

  // Every result must meet the shared contract before ranking, so an entry that cannot (no http(s) link) never takes a slot.
  let leftOut = 0;
  const toResult = ({ source, pageUrl, ...draft }: Candidate): ResearchWebResultItem[] => {
    const url = normalisedHref(draft.url);
    const parsed = ResearchResultItemSchema.safeParse({
      id: researchResultId(url),
      ...draft,
      url,
      source,
      savable: isSavableUrl(url),
      provenance: { source, query: source === "url" ? null : textQuery.slice(0, 500) || null, pageUrl, retrievedAt },
    });
    if (parsed.success) return [parsed.data];
    leftOut++;
    return [];
  };
  const valid = {
    url: buckets.url.flatMap(toResult),
    web: buckets.web.flatMap(toResult),
    awwwards: buckets.awwwards.flatMap(toResult),
    twentyfirst: buckets.twentyfirst.flatMap(toResult),
    inspo: buckets.inspo.flatMap(toResult),
  };
  if (leftOut) warnings.push(`${leftOut} result${leftOut === 1 ? "" : "s"} without a usable http(s) link left out`);

  // Ranking keeps the first hit per URL; record every other source that found the same URL. Every result states it,
  // [] when no other source did, so a client that echoes a result's provenance names its sighting completely.
  const foundIn = new Map<string, Set<ResearchSourceId>>();
  for (const bucket of Object.values(valid)) {
    for (const r of bucket) {
      const key = urlKey(r.url), sources = foundIn.get(key) ?? new Set<ResearchSourceId>();
      sources.add(r.source);
      foundIn.set(key, sources);
    }
  }
  const results = rankAndMergeResults(valid, mode, limit, Boolean(textQuery)).map((r): ResearchWebResultItem => {
    const others = RESEARCH_SOURCES.filter((id) => id !== r.source && foundIn.get(urlKey(r.url))?.has(id));
    return { ...r, provenance: { ...r.provenance, alsoFoundIn: others } };
  });
  rememberProvenance(scope, results, nowMs);
  return finish(results);
}

function defaultRights(sourceUrl: string, title: string, nowIso: string, research: SavedResearchProvenance | null = null): Rights {
  // Credit the page an extracted image or video was found on, not only the file's own address. Only a sighting
  // the server recorded is credited as fact; an unverified claim stays in sourceMeta.research, marked as such.
  const verified = research?.verified === true;
  const foundOn = verified && research.pageUrl && research.pageUrl !== sourceUrl ? `, found on ${research.pageUrl}` : "";
  const sourceNote = research?.source ? ` (${verified ? "research source" : "unverified research source"}: ${research.source})` : "";
  return {
    use: "educational",
    educationalUse: true,
    commercialUse: false,
    redistribution: false,
    attribution: `${title} (${sourceUrl})${foundOn}`,
    note: "Saved from the web as a design reference; verify ownership before commercial use.",
    basis: `web research asset saved to workspace library${sourceNote}`,
    setAt: nowIso.slice(0, 10),
  };
}

/** provenance.source of every item a research save creates. */
const RESEARCH_ITEM_SOURCE = "web-research";

type Duplicate = { item: StashItem; matchedBy: "url" | "content" };

/**
 * The URL a research save of this link or page was requested with (sourceMeta.originalUrl), while the item still
 * stands for the final URL that save stored (sourceMeta.finalUrl equal to its sourceUrl). An item someone repointed
 * since, one saved before finalUrl was recorded, and an image or video (identified by its bytes) give none. Only
 * research saves record these keys, so no other item's metadata is read as a link it was saved from.
 */
function requestedUrlOf(item: StashItem): string | null {
  const meta = item.provenance.sourceMeta as Record<string, unknown> | undefined;
  const { originalUrl, finalUrl } = meta ?? {};
  if (item.provenance.source !== RESEARCH_ITEM_SOURCE || !item.provenance.sourceUrl) return null;
  if (item.kind === "image" || item.kind === "video") return null;
  if (typeof originalUrl !== "string" || !originalUrl.trim() || typeof finalUrl !== "string") return null;
  return researchUrlIdentity(finalUrl) === researchUrlIdentity(item.provenance.sourceUrl) ? originalUrl : null;
}

/**
 * The item a save would duplicate, by URL identity first: an item stored under the save's requested or final URL.
 * Then, for a save without media bytes whose requested URL still redirects, a link or page a research save made from
 * the same requested URL, so the same result saved again after its redirect moved finds the first item. A requested
 * URL that now answers itself is that page, not the earlier landing. Media is identified by its bytes instead: image
 * and video bytes match by content, and a link or a page preview never does, because unrelated pages can share
 * identical HTML or a site-wide preview image, and matching them would hand back another link's item and provenance.
 */
function findDuplicate(items: readonly StashItem[], at: { requestedUrl: string; finalUrl: string }, mediaSha256: string | null): Duplicate | null {
  const requested = researchUrlIdentity(at.requestedUrl), final = researchUrlIdentity(at.finalUrl);
  for (const item of items) {
    const stored = item.provenance.sourceUrl ? researchUrlIdentity(item.provenance.sourceUrl) : null;
    if (stored === requested || stored === final) return { item, matchedBy: "url" };
  }
  if (!mediaSha256 && requested !== final) {
    for (const item of items) {
      const earlier = requestedUrlOf(item);
      if (earlier && researchUrlIdentity(earlier) === requested) return { item, matchedBy: "url" };
    }
  }
  if (!mediaSha256) return null;
  for (const item of items) {
    const meta = item.provenance.sourceMeta as Record<string, unknown> | undefined;
    if ((item.kind === "image" || item.kind === "video") && meta?.sha256 === mediaSha256) return { item, matchedBy: "content" };
  }
  return null;
}

function researchMetaOf(item: StashItem): SavedResearchProvenance | null {
  const research = (item.provenance.sourceMeta as Record<string, unknown> | undefined)?.research;
  return research && typeof research === "object" && !Array.isArray(research) ? (research as SavedResearchProvenance) : null;
}

/**
 * The research provenance a save records. With a resultId for this URL (or a claim, which implies the URL's own id),
 * the server's sightings are consulted: one sighting the request singles out wins and is verified. Otherwise the
 * caller's claim is kept, cleaned, as unverified, with the evidence that was missing. Neither given: none.
 */
function savedProvenance(scope: StoreScope, input: SaveWebAssetInput, now: number): SavedResearchProvenance | null {
  const claim = input.provenance;
  if (!claim && input.resultId === undefined) return null;
  const urlId = researchResultId(input.url), resultId = input.resultId ?? urlId;
  // A resultId that belongs to another URL is no evidence for this one.
  const found: ReturnType<typeof matchSighting> = resultId === urlId ? matchSighting(sightingsOf(scope, resultId, now), claim) : { evidence: "unmatched" };
  if (found.provenance) {
    const p = found.provenance;
    return { source: p.source, query: p.query, pageUrl: p.pageUrl, retrievedAt: p.retrievedAt, resultId, alsoFoundIn: [...(p.alsoFoundIn ?? [])], verified: true, evidence: "matched" };
  }
  const source = claim ? researchSourceOf(claim.source) : null;
  return {
    source,
    query: claim?.query ? cleanText(claim.query, 500) || null : null,
    pageUrl: claim?.pageUrl && HttpUrlSchema.safeParse(claim.pageUrl).success ? claim.pageUrl : null,
    retrievedAt: claim?.retrievedAt && !Number.isNaN(Date.parse(claim.retrievedAt)) ? claim.retrievedAt : null,
    resultId: input.resultId ?? null,
    alsoFoundIn: otherSources(claim?.alsoFoundIn ?? [], source),
    verified: false,
    evidence: found.evidence,
  };
}

/** The change a save records for undo, and its receipt label; null when the save changed nothing. */
export type SaveChange = { change: Record<string, unknown>; label: string } | null;
/**
 * How a save commits its writes: `write` runs the store writes in one transaction, and an agent run records
 * `describe(result)` inside that transaction (or throws, so nothing commits). The default commits without recording.
 */
export type SaveCommit = <T>(store: Store, write: () => T, describe: (result: T) => SaveChange) => T;
type FetchedAsset = Awaited<ReturnType<typeof safeFetch>>;
export interface SaveWebAssetOptions {
  /** Where the server itself already recorded this URL (an inspiration collection); used instead of the claim in the input. */
  foundOn?: { pageUrl: string; query: string; retrievedAt: string; verified: boolean };
  /** What the server already read from this URL and checked: it is stored as it is, and the URL is not fetched again. */
  fetched?: FetchedAsset;
  /** Runs in the save's own transaction with the item it made or reused; when it throws, nothing is saved. */
  within?: (itemId: string) => void;
  /** Given (an agent run), the save also builds the exact typed change of what it wrote and passes it to `describe`. */
  commit?: SaveCommit;
}
const commitWithoutRecord: SaveCommit = (store, write) => store.transaction(write);

export async function saveWebAsset(scope: StoreScope, input: SaveWebAssetInput, options: SaveWebAssetOptions = {}): Promise<SaveWebAssetOutput> {
  const store = getStore(scope);
  if (input.boardId && !store.getBoard(input.boardId)) {
    throw new AgentHttpError(404, "board not found");
  }
  if (!HttpUrlSchema.safeParse(input.url).success) {
    throw new AgentHttpError(400, "invalid url");
  }
  if (input.resultId !== undefined && !RESEARCH_RESULT_ID_PATTERN.test(input.resultId)) {
    throw new AgentHttpError(400, "invalid resultId");
  }
  for (const name of input.provenance ? [input.provenance.source, ...(input.provenance.alsoFoundIn ?? [])] : []) {
    if (!researchSourceOf(name)) throw new AgentHttpError(400, unknownSourceMessage(name), null, { reason: "unknown_source" });
  }
  const found = options.foundOn;
  const research: SavedResearchProvenance | null = found
    ? { source: null, query: cleanText(found.query, 500) || null, pageUrl: found.pageUrl, retrievedAt: found.retrievedAt, resultId: null, alsoFoundIn: [], verified: found.verified, evidence: found.verified ? "matched" : "insufficient" }
    : savedProvenance(scope, input, Date.now());
  const commit = options.commit ?? commitWithoutRecord;
  return withSaveLock(`${scope.workspaceId}\n${researchUrlIdentity(input.url)}`, () => saveFetchedAsset(store, input, research, commit, options));
}

async function saveFetchedAsset(store: Store, input: SaveWebAssetInput, research: SavedResearchProvenance | null, commit: SaveCommit, { fetched: given, within }: SaveWebAssetOptions): Promise<SaveWebAssetOutput> {
  // A caller that commits through its own function records the save's change (an agent run): build it exactly.
  const recording = commit !== commitWithoutRecord;
  const fetched = given ?? await safeFetch(input.url, {
    accept: "image/*,video/*,text/html;q=0.8,*/*;q=0.5",
    timeoutMs: ASSET_TIMEOUT_MS,
    maxBytes: ASSET_MAX_BYTES,
  });

  const tags = [...new Set((input.tags ?? []).map((t) => cleanText(t, 60)).filter(Boolean))].slice(0, 30);
  const notes = input.notes ? cleanText(input.notes, 2000) : null;
  const now = new Date().toISOString();
  // Read the library at each duplicate check, after every await, so a save that finished meanwhile is seen.
  const duplicateOf = (mediaSha256: string | null) => findDuplicate(store.listItems(), { requestedUrl: input.url, finalUrl: fetched.finalUrl }, mediaSha256);
  const researchMeta = research ? { research } : {};

  type BoardFields = Pick<SaveWebAssetOutput, "boardId" | "saveIds" | "boardWarning">;
  const boardWarning = (e: unknown): BoardFields => ({
    boardWarning: `item saved to library, but adding to board ${input.boardId} failed: ${e instanceof Error ? e.message : "unknown error"}`,
  });
  const savedTo = (change: StoreAgentChange): BoardFields =>
    ({ boardId: input.boardId, saveIds: change.rows.saves.flatMap((d) => (d.after ? [d.after.id] : [])) });

  /** Adds an existing item to the requested board inside the save's commit; a board that refuses it leaves a warning, not a failure. */
  const addToBoard = (item: StashItem): { fields: BoardFields; change: StoreAgentChange | null } => {
    if (!input.boardId) return { fields: {}, change: null };
    try {
      const { change } = addSavesWithChange(store, input.boardId, [item.id]);
      return { fields: savedTo(change), change: isStoreChangeEmpty(change) ? null : change };
    } catch (e) {
      return { fields: boardWarning(e), change: null };
    }
  };

  /**
   * Writes a new item and its board save inside the save's commit. An agent run (one that records) writes them through
   * lane 1's createItemWithChange, whose typed create_item names exactly the item row and the board save rows. A board
   * that refuses the save rolls back to the item alone, which is kept with a warning, as a save without a run always
   * has been. A save without a run puts the item as before: nothing is recorded and no media hold is taken.
   */
  const createNew = (item: StashItem): { fields: BoardFields; change: StoreAgentChange | null } => {
    if (!recording) {
      store.putItem(item);
      return addToBoard(item);
    }
    if (input.boardId === undefined) return { fields: {}, change: createItemWithChange(store, item).change };
    try {
      const { change } = createItemWithChange(store, item, input.boardId);
      return { fields: savedTo(change), change };
    } catch (e) {
      if (isItemExistsError(e)) throw e;
      return { fields: boardWarning(e), change: createItemWithChange(store, item).change };
    }
  };

  /**
   * Writes the save in one commit: the new item, unless an equal one is in the library by then (it is reused), and
   * the board save. An agent run records the change in that commit, as the exact rows it wrote: the new item with
   * its board save, or the board save alone for an existing item. Its undo removes only those rows, and refuses
   * whole while anything was added to them or edited since. Uploaded bytes are removed when the save does not commit
   * or reuses an existing item.
   */
  const persist = (fresh: StashItem | null, mediaSha256: string | null, uploads: readonly string[]): SaveWebAssetOutput => {
    let written: { out: SaveWebAssetOutput; created: StashItem | null; change: StoreAgentChange | null };
    try {
      written = commit(store, () => {
        const duplicate = duplicateOf(mediaSha256);
        const item = duplicate?.item ?? fresh;
        if (!item) {
          throw new AgentHttpError(409, "the matching library item changed while saving; try again", null, { retryable: true });
        }
        const board = duplicate ? addToBoard(item) : createNew(item);
        within?.(item.id);
        // A duplicate keeps its own provenance; the response says so and how it matched, never passing it off as this save's.
        const out: SaveWebAssetOutput = duplicate
          ? { item, deduplicated: true, matchedBy: duplicate.matchedBy, ...board.fields, provenance: researchMetaOf(item) }
          : { item, deduplicated: false, ...board.fields, provenance: research };
        return { out, created: duplicate ? null : item, change: board.change };
      }, ({ out, created, change }) => {
        if (!change) return null;
        const label = created
          ? `Saved web asset "${created.title}"${out.saveIds?.length ? " to a board" : ""}`
          : `Saved "${(out.item as StashItem).title}" to a board`;
        return { change, label };
      });
    } catch (e) {
      if (uploads.length) discardUploads([...uploads], store);
      throw e;
    }
    if (!written.created && uploads.length) discardUploads([...uploads], store);
    return written.out;
  };

  // Case 1: Direct binary image or video supported by saveUpload
  const directSniff = sniffUpload(fetched.bytes);
  if (directSniff && input.kind !== "link") {
    const sha256 = createHash("sha256").update(fetched.bytes).digest("hex");
    if (duplicateOf(sha256)) return persist(null, sha256, []);

    const saved = saveUpload(fetched.bytes, store);
    let item: StashItem;
    try {
      const title = cleanText(input.title || safeUrlFilename(fetched.finalUrl), 200) || "Web asset";
      const rights = defaultRights(fetched.finalUrl, title, now, research);
      const origin = {
        source: RESEARCH_ITEM_SOURCE,
        sourceUrl: fetched.finalUrl,
        rights,
        sourceMeta: {
          sha256,
          originalUrl: input.url,
          finalUrl: fetched.finalUrl,
          mime: saved.mime,
          bytes: saved.bytes,
          ...(notes ? { notes } : {}),
          ...researchMeta,
        },
      };

      if (saved.kind === "image") {
        const info = inspectImage(fetched.bytes);
        item = buildUserItem(
          CreateItemInputSchema.parse({
            kind: "image",
            title,
            summary: notes,
            tags,
            sourceUrl: fetched.finalUrl,
            payload: {
              media: { root: "store", path: saved.path },
              width: info?.width ?? null,
              height: info?.height ?? null,
            },
          }),
          { now, origin },
        );
      } else {
        item = buildUserItem(
          CreateItemInputSchema.parse({
            kind: "video",
            title,
            summary: notes,
            tags,
            payload: {
              media: { root: "store", path: saved.path },
              poster: null,
              width: null,
              height: null,
              durationS: null,
            },
          }),
          { now, origin },
        );
      }
    } catch (e) {
      discardUploads([saved.path], store);
      throw e;
    }
    return persist(item, sha256, [saved.path]);
  }

  // Case 2: HTML page (optionally ingesting its og:image cover) or SVG / generic link
  const isHtml = fetched.contentType.includes("html") || fetched.contentType === "application/xhtml+xml";
  const meta = isHtml
    ? parseHtmlPage(new TextDecoder("utf-8", { fatal: false }).decode(fetched.bytes), fetched.finalUrl)
    : null;

  const title = cleanText(input.title || meta?.title || new URL(fetched.finalUrl).hostname, 200) || "Web reference";
  const mergedTags = [...new Set([...tags, ...(meta?.tags ?? [])])].slice(0, 30);

  // If the page exposes an og:image and caller wants an image or site-template, try downloading the preview image safely
  if (meta?.ogImage && input.kind !== "link") {
    // The preview is fetched and prepared here; it is written by persist, outside this catch, so a refused commit
    // is never mistaken for a failed preview and saved as a link instead.
    let preview: { item: StashItem | null; uploads: string[] } | null = null;
    try {
      const imgRes = await safeFetch(meta.ogImage, {
        accept: "image/*",
        timeoutMs: HTML_TIMEOUT_MS,
        maxBytes: 8 * 1024 * 1024,
      });
      const imgSniff = sniffUpload(imgRes.bytes);
      if (imgSniff && imgSniff.kind === "image") {
        const sha256 = createHash("sha256").update(imgRes.bytes).digest("hex");
        if (duplicateOf(null)) {
          preview = { item: null, uploads: [] };
        } else {
          const saved = saveUpload(imgRes.bytes, store);
          try {
            const info = inspectImage(imgRes.bytes);
            const rights = defaultRights(fetched.finalUrl, title, now, research);
            const item = buildUserItem(
              CreateItemInputSchema.parse({
                kind: "site-template",
                title,
                summary: notes ?? meta.description ?? null,
                tags: mergedTags,
                payload: {
                  demoUrl: fetched.finalUrl,
                  pages: [
                    {
                      name: "Home",
                      url: fetched.finalUrl,
                      media: {
                        media: { root: "store", path: saved.path },
                        width: info?.width ?? null,
                        height: info?.height ?? null,
                      },
                    },
                  ],
                  tech: [],
                  palette: [],
                },
              }),
              {
                now,
                origin: {
                  source: RESEARCH_ITEM_SOURCE,
                  sourceUrl: fetched.finalUrl,
                  rights,
                  sourceMeta: {
                    sha256,
                    originalUrl: input.url,
                    finalUrl: fetched.finalUrl,
                    ogImage: meta.ogImage,
                    ...(notes ? { notes } : {}),
                    ...researchMeta,
                  },
                },
              },
            );
            preview = { item, uploads: [saved.path] };
          } catch (e) {
            discardUploads([saved.path], store);
            throw e;
          }
        }
      }
    } catch {
      // Fall through cleanly to saving as a link reference
    }
    if (preview) return persist(preview.item, null, preview.uploads);
  }

  // Fallback: save as a link item, de-duplicated by URL only (the body hash is kept as a record, never matched)
  const sha256 = createHash("sha256")
    .update(fetched.bytes.byteLength > 0 ? fetched.bytes : Buffer.from(fetched.finalUrl, "utf8"))
    .digest("hex");
  if (duplicateOf(null)) return persist(null, null, []);

  const description = notes ?? meta?.description ?? null;
  const item = buildUserItem(
    CreateItemInputSchema.parse({
      kind: "link",
      title,
      summary: description,
      tags: mergedTags,
      payload: {
        url: fetched.finalUrl,
        description,
      },
    }),
    {
      now,
      origin: {
        source: RESEARCH_ITEM_SOURCE,
        sourceUrl: fetched.finalUrl,
        rights: defaultRights(fetched.finalUrl, title, now, research),
        sourceMeta: {
          sha256,
          originalUrl: input.url,
          finalUrl: fetched.finalUrl,
          contentType: fetched.contentType || "unknown",
          ...(notes ? { notes } : {}),
          ...researchMeta,
        },
      },
    },
  );
  return persist(item, null, []);
}
