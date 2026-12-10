/**
 * A downloaded video file, checked before it is sent (review B1, B2; narrowed by verify VB, V2, V5). The promise is
 * "the whole HTTP answer arrived, and the container is determinate", not "a playable file". Only header structure is
 * read, through `Blob.slice`, so a 100 MB file is not copied again:
 * - Whole: either the reader saw the body equal a readable Content-Length with no encoding showing (`lengthVerified`),
 *   or the container proves its own extent. MP4 and MOV (ISO-BMFF): every top-level box has an explicit size and they
 *   tile the file (a size-0 "to end of file" box proves nothing). WebM: the Segment has a known size that ends inside
 *   the file. Otherwise "unconfirmed". A file cut on the origin server itself cannot be told from a whole one.
 * - MP4 and MOV need a `moov`. Protection is read from structure only: a top-level or `moov` `pssh`, or a sample entry
 *   in moov/trak/mdia/minf/stbl/stsd of type encv, enca, drms or drmi (they carry `sinf`). Metadata text never counts.
 * - WebM: a track's ContentEncodings with ContentEncryption (or type 1) is protected; any other is "unsupported".
 * - At most BOX_BUDGET boxes or elements are visited; past it the file is "unconfirmed" (V5).
 * - An HLS or DASH manifest (by type or first bytes) is a stream. Anything else is unknown and is refused.
 * No chrome.* here (node --test).
 */
export type VideoFileVerdict = "clear" | "protected" | "incomplete" | "unconfirmed" | "unsupported" | "streamed" | "unknown";
export interface VideoFileFacts {
  /** The body equalled a readable Content-Length and no Content-Encoding showed (media.ts `lengthMatched`). */
  lengthVerified?: boolean;
}

const MANIFEST_TYPE = /mpegurl|dash\+xml/i;
const PROTECTED_ENTRIES = new Set(["encv", "enca", "drms", "drmi"]);
/** Largest moov or Tracks read in full to walk its structure (they hold the sample tables, not the media). */
const HEADER_BOX_MAX = 16 * 1024 * 1024;
/** Most boxes or elements visited in one file (V5): a normal file has a handful; a fragmented one, a few thousand. */
const BOX_BUDGET = 20_000;
class OverBudget extends Error {}
const budget = () => {
  let left = BOX_BUDGET;
  return () => {
    if (--left < 0) throw new OverBudget();
  };
};

const bytesOf = async (b: Blob, from: number, to: number) => new Uint8Array(await b.slice(from, Math.min(to, b.size)).arrayBuffer());
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
const u32 = (b: Uint8Array, i: number) => ((b[i]! << 24) >>> 0) + (b[i + 1]! << 16) + (b[i + 2]! << 8) + b[i + 3]!;

export async function checkVideoFile(file: Blob, facts: VideoFileFacts = {}): Promise<VideoFileVerdict> {
  if (MANIFEST_TYPE.test(file.type)) return "streamed";
  const head = await bytesOf(file, 0, 64);
  const start = ascii(head, 0, 16).replace(/^\uFEFF/, "").trimStart();
  if (start.startsWith("#EXTM3U") || start.startsWith("<?xml") || start.startsWith("<MPD")) return "streamed";
  const verified = facts.lengthVerified === true;
  try {
    if (head.length >= 8 && ascii(head, 4, 4) === "ftyp") return await iso(file, verified, budget());
    if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return await webm(file, verified, budget());
  } catch (e) {
    if (e instanceof OverBudget) return "unconfirmed";
    throw e;
  }
  return "unknown";
}

/** The boxes in `b` from `from` to `to`, read in memory. A malformed or "to end" size stops the list there. */
function boxes(b: Uint8Array, from: number, to: number, tick: () => void): { type: string; body: number; end: number }[] {
  const out: { type: string; body: number; end: number }[] = [];
  for (let at = from; to - at >= 8; ) {
    tick();
    let size = u32(b, at);
    let header = 8;
    if (size === 1) {
      if (to - at < 16) break;
      size = u32(b, at + 8) * 2 ** 32 + u32(b, at + 12);
      header = 16;
    }
    if (size < header || at + size > to) break;
    out.push({ type: ascii(b, at + 4, 4), body: at + header, end: at + size });
    at += size;
  }
  return out;
}
const child = (b: Uint8Array, parent: { body: number; end: number }, type: string, tick: () => void) => boxes(b, parent.body, parent.end, tick).filter((x) => x.type === type);

/** True when the moov body `m` shows protection: a pssh, or an encrypted sample entry in any track. */
function moovProtected(m: Uint8Array, tick: () => void): boolean {
  const all = { body: 0, end: m.length };
  if (child(m, all, "pssh", tick).length) return true;
  for (const trak of child(m, all, "trak", tick))
    for (const mdia of child(m, trak, "mdia", tick))
      for (const minf of child(m, mdia, "minf", tick))
        for (const stbl of child(m, minf, "stbl", tick))
          for (const stsd of child(m, stbl, "stsd", tick)) {
            // A full box: version and flags, then the entry count, then the sample entries.
            const entries = boxes(m, stsd.body + 8, stsd.end, tick);
            if (entries.some((e) => PROTECTED_ENTRIES.has(e.type))) return true;
          }
  return false;
}

async function iso(file: Blob, verified: boolean, tick: () => void): Promise<VideoFileVerdict> {
  let at = 0;
  let moov = false;
  while (at < file.size) {
    tick();
    if (file.size - at < 8) return "incomplete";
    const h = await bytesOf(file, at, at + 16);
    let size = u32(h, 0);
    const type = ascii(h, 4, 4);
    let header = 8;
    if (size === 1) {
      if (h.length < 16) return "incomplete";
      size = u32(h, 8) * 2 ** 32 + u32(h, 12);
      header = 16;
      if (size < 16) return "unknown";
    } else if (size === 0) {
      // "To the end of the file" proves nothing about where the file ended: only a verified length does (VB).
      if (!verified) return "unconfirmed";
      size = file.size - at;
    } else if (size < 8) {
      return "unknown";
    }
    if (at + size > file.size) return "incomplete";
    if (type === "pssh") return "protected";
    if (type === "moov") {
      moov = true;
      if (size > HEADER_BOX_MAX) return "unknown";
      if (moovProtected(await bytesOf(file, at + header, at + size), tick)) return "protected";
    }
    at += size;
  }
  return moov ? "clear" : "unknown";
}

/** An EBML element id (marker bits kept) or size (marker removed; -1 = unknown) at `i`, with its length. */
function vint(b: Uint8Array, i: number, keepMarker: boolean): { v: number; n: number } | null {
  const first = b[i];
  if (first === undefined || first === 0) return null;
  const n = Math.clz32(first) - 23;
  if (n > 8 || i + n > b.length) return null;
  let v = keepMarker ? first : first & (0xff >> n);
  let allOnes = v === 0xff >> n;
  for (let k = 1; k < n; k++) {
    v = v * 256 + b[i + k]!;
    if (b[i + k] !== 0xff) allOnes = false;
  }
  return { v: !keepMarker && allOnes ? -1 : v, n };
}
interface Ebml {
  id: number;
  /** Offset of the element's data, and its size (-1: unknown size). */
  data: number;
  size: number;
}
async function element(file: Blob, at: number): Promise<Ebml | null> {
  const h = await bytesOf(file, at, at + 12);
  const id = vint(h, 0, true);
  if (!id || id.n > 4) return null;
  const size = vint(h, id.n, false);
  if (!size) return null;
  return { id: id.v, data: at + id.n + size.n, size: size.v };
}
const SEGMENT = 0x18538067;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const CONTENT_ENCODINGS = 0x6d80;
const CONTENT_ENCODING = 0x6240;
const CONTENT_ENCODING_TYPE = 0x5033;
const CONTENT_ENCRYPTION = 0x5035;

/** The child elements of `b` from `from` to `to`, each read only inside its parent (V2). Null when malformed. */
function kids(b: Uint8Array, from: number, to: number, tick: () => void): { id: number; data: number; end: number }[] | null {
  const out: { id: number; data: number; end: number }[] = [];
  const own = b.subarray(0, to);
  for (let i = from; i < to; ) {
    tick();
    const id = vint(own, i, true);
    const size = id && vint(own, i + id.n, false);
    if (!id || !size || size.v < 0) return null;
    const data = i + id.n + size.n;
    if (data + size.v > to) return null;
    out.push({ id: id.v, data, end: data + size.v });
    i = data + size.v;
  }
  return out;
}

async function webm(file: Blob, verified: boolean, tick: () => void): Promise<VideoFileVerdict> {
  const header = await element(file, 0);
  if (!header || header.size < 0) return "unknown";
  const seg = await element(file, header.data + header.size);
  if (!seg) return "incomplete";
  if (seg.id !== SEGMENT) return "unknown";
  const known = seg.size >= 0;
  // A Segment of unknown size does not say where the file ends: only a verified length does (VB).
  if (!known && !verified) return "unconfirmed";
  if (known && seg.data + seg.size > file.size) return "incomplete";
  const end = known ? seg.data + seg.size : file.size;
  let tracks: Ebml | null = null;
  for (let at = seg.data; at < end; ) {
    tick();
    const el = await element(file, at);
    if (!el) return known ? "unknown" : "incomplete";
    // A child of unknown size (a live-written Cluster): the Segment's size or the verified length says where it ends.
    if (el.size < 0) break;
    if (el.data + el.size > end) return "incomplete";
    if (el.id === TRACKS) tracks = el;
    at = el.data + el.size;
  }
  if (!tracks || tracks.size > HEADER_BOX_MAX) return "unknown";
  const t = await bytesOf(file, tracks.data, tracks.data + tracks.size);
  const entries = kids(t, 0, t.length, tick);
  if (!entries) return "unknown";
  let compressed = false;
  for (const entry of entries.filter((e) => e.id === TRACK_ENTRY)) {
    const inEntry = kids(t, entry.data, entry.end, tick);
    if (!inEntry) return "unknown";
    for (const encs of inEntry.filter((e) => e.id === CONTENT_ENCODINGS)) {
      for (const enc of kids(t, encs.data, encs.end, tick)?.filter((e) => e.id === CONTENT_ENCODING) ?? []) {
        const parts = kids(t, enc.data, enc.end, tick) ?? [];
        const type = parts.find((p) => p.id === CONTENT_ENCODING_TYPE);
        if (parts.some((p) => p.id === CONTENT_ENCRYPTION) || (type && type.end - type.data === 1 && t[type.data] === 1)) return "protected";
      }
      compressed = true;
    }
  }
  return compressed ? "unsupported" : "clear";
}
