export type VideoFileVerdict = "clear" | "protected" | "incomplete" | "unconfirmed" | "unsupported" | "streamed" | "unknown";

const MANIFEST_TYPE = /mpegurl|dash\+xml/i;
const PROTECTED_ENTRIES = new Set(["encv", "enca", "drms", "drmi"]);
const HEADER_BOX_MAX = 16 * 1024 * 1024;
const BOX_BUDGET = 20_000;
class OverBudget extends Error {}
const budget = () => {
  let left = BOX_BUDGET;
  return () => { if (--left < 0) throw new OverBudget(); };
};

const bytesOf = async (b: Blob, from: number, to: number) => new Uint8Array(await b.slice(from, Math.min(to, b.size)).arrayBuffer());
const ascii = (b: Uint8Array, i: number, n: number) => String.fromCharCode(...b.subarray(i, i + n));
const u32 = (b: Uint8Array, i: number) => ((b[i]! << 24) >>> 0) + (b[i + 1]! << 16) + (b[i + 2]! << 8) + b[i + 3]!;

export async function checkVideoFile(file: Blob, facts: { lengthVerified?: boolean } = {}): Promise<VideoFileVerdict> {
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

function boxes(b: Uint8Array, from: number, to: number, tick: () => void) {
  const out: { type: string; body: number; end: number }[] = [];
  for (let at = from; to - at >= 8; ) {
    tick();
    let size = u32(b, at), header = 8;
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
const child = (b: Uint8Array, p: { body: number; end: number }, type: string, tick: () => void) => boxes(b, p.body, p.end, tick).filter((x) => x.type === type);

function moovProtected(m: Uint8Array, tick: () => void): boolean {
  const all = { body: 0, end: m.length };
  if (child(m, all, "pssh", tick).length) return true;
  for (const trak of child(m, all, "trak", tick))
    for (const mdia of child(m, trak, "mdia", tick))
      for (const minf of child(m, mdia, "minf", tick))
        for (const stbl of child(m, minf, "stbl", tick))
          for (const stsd of child(m, stbl, "stsd", tick))
            if (boxes(m, stsd.body + 8, stsd.end, tick).some((e) => PROTECTED_ENTRIES.has(e.type))) return true;
  return false;
}

async function iso(file: Blob, verified: boolean, tick: () => void): Promise<VideoFileVerdict> {
  let at = 0, moov = false;
  while (at < file.size) {
    tick();
    if (file.size - at < 8) return "incomplete";
    const h = await bytesOf(file, at, at + 16);
    let size = u32(h, 0), header = 8;
    const type = ascii(h, 4, 4);
    if (size === 1) {
      if (h.length < 16) return "incomplete";
      size = u32(h, 8) * 2 ** 32 + u32(h, 12);
      header = 16;
      if (size < 16) return "unknown";
    } else if (size === 0) {
      if (!verified) return "unconfirmed";
      size = file.size - at;
    } else if (size < 8) return "unknown";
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

function vint(b: Uint8Array, i: number, keepMarker: boolean): { v: number; n: number } | null {
  const first = b[i];
  if (!first) return null;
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

type Ebml = { id: number; data: number; size: number };
async function element(file: Blob, at: number): Promise<Ebml | null> {
  const h = await bytesOf(file, at, at + 12);
  const id = vint(h, 0, true);
  if (!id || id.n > 4) return null;
  const size = vint(h, id.n, false);
  return size ? { id: id.v, data: at + id.n + size.n, size: size.v } : null;
}

function kids(b: Uint8Array, from: number, to: number, tick: () => void) {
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
  if (seg.id !== 0x18538067) return "unknown";
  const known = seg.size >= 0;
  if (!known && !verified) return "unconfirmed";
  if (known && seg.data + seg.size > file.size) return "incomplete";
  const end = known ? seg.data + seg.size : file.size;
  let tracks: Ebml | null = null;
  for (let at = seg.data; at < end; ) {
    tick();
    const el = await element(file, at);
    if (!el) return known ? "unknown" : "incomplete";
    if (el.size < 0) break;
    if (el.data + el.size > end) return "incomplete";
    if (el.id === 0x1654ae6b) tracks = el;
    at = el.data + el.size;
  }
  if (!tracks || tracks.size > HEADER_BOX_MAX) return "unknown";
  const t = await bytesOf(file, tracks.data, tracks.data + tracks.size);
  const entries = kids(t, 0, t.length, tick);
  if (!entries) return "unknown";
  let compressed = false;
  for (const entry of entries.filter((e) => e.id === 0xae)) {
    const inEntry = kids(t, entry.data, entry.end, tick);
    if (!inEntry) return "unknown";
    for (const encs of inEntry.filter((e) => e.id === 0x6d80)) {
      for (const enc of kids(t, encs.data, encs.end, tick)?.filter((e) => e.id === 0x6240) ?? []) {
        const parts = kids(t, enc.data, enc.end, tick) ?? [];
        const type = parts.find((p) => p.id === 0x5033);
        if (parts.some((p) => p.id === 0x5035) || (type && type.end - type.data === 1 && t[type.data] === 1)) return "protected";
      }
      compressed = true;
    }
  }
  return compressed ? "unsupported" : "clear";
}
