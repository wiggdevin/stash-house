import type { GenErrorCode, GenMode, GenProvider } from "@stash/schema";
import type { GenChoice, ProviderTable } from "./options";

export interface ProviderEstimateInput { mode: GenMode; prompt: string; choice: GenChoice; }
export interface ProviderRunInput extends ProviderEstimateInput { width?: number; height?: number; sourceFiles: string[]; signal: AbortSignal; }
export type ProviderFollowInput = Omit<ProviderRunInput, "sourceFiles">;

export interface ProviderResult {
  bytes: Uint8Array;
  mime: "image/png" | "image/jpeg" | "image/webp";
  width: number;
  height: number;
  model: string;
  credits: number;
}

export class ProviderError extends Error {
  constructor(readonly code: GenErrorCode, message: string, readonly beforeSubmit = false, readonly charged: number | null = null) {
    super(message);
  }
}

export const abortError = (signal: AbortSignal | undefined): ProviderError =>
  signal?.reason instanceof ProviderError ? signal.reason : new ProviderError("canceled", "canceled");

export interface ImageProvider {
  readonly name: GenProvider;
  readonly table: ProviderTable;
  acceptsReferences(mode: GenMode): boolean;
  estimate(input: ProviderEstimateInput): Promise<{ credits: number }>;
  submit?(input: ProviderRunInput): Promise<string>;
  follow?(id: string, input: ProviderFollowInput): Promise<ProviderResult>;
  run(input: ProviderRunInput): Promise<ProviderResult>;
}

export interface DurableImageProvider extends ImageProvider {
  submit(input: ProviderRunInput): Promise<string>;
  follow(id: string, input: ProviderFollowInput): Promise<ProviderResult>;
}

export const IMAGE_MIN_SIDE = 16;
export const IMAGE_MAX_SIDE = 16384;
export const RESULT_MAX_BYTES = 40 << 20;

const eq = (a: Uint8Array, b: number[]) => a.length === b.length && a.every((v, i) => v === b[i]);

export function inspectImage(bytes: Uint8Array): { mime: ProviderResult["mime"]; width: number; height: number } | null {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ok = (mime: ProviderResult["mime"], width: number, height: number) =>
    [width, height].every((n) => Number.isInteger(n) && n >= IMAGE_MIN_SIDE && n <= IMAGE_MAX_SIDE) ? { mime, width, height } : null;
  if (b.length >= 57 && eq(b.subarray(0, 8), [137, 80, 78, 71, 13, 10, 26, 10])) {
    if (b.readUInt32BE(8) !== 13 || b.toString("ascii", 12, 16) !== "IHDR") return null;
    if (!eq(b.subarray(b.length - 12), [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])) return null;
    return ok("image/png", b.readUInt32BE(16), b.readUInt32BE(20));
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    if (b[b.length - 2] !== 0xff || b[b.length - 1] !== 0xd9) return null;
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1]!;
      if (m === 0xff) { i++; continue; }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      const len = b.readUInt16BE(i + 2);
      if (len < 2) return null;
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return ok("image/jpeg", b.readUInt16BE(i + 7), b.readUInt16BE(i + 5));
      if (m === 0xda || m === 0xd9) return null;
      i += 2 + len;
    }
    return null;
  }
  if (b.length >= 30 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
    const riff = b.readUInt32LE(4);
    if (riff !== b.length - 8 && !(riff % 2 === 1 && riff === b.length - 9)) return null;
    const chunk = b.toString("ascii", 12, 16);
    if (chunk === "VP8 " && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return ok("image/webp", b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
    if (chunk === "VP8L" && b[20] === 0x2f) { const v = b.readUInt32LE(21); return ok("image/webp", (v & 0x3fff) + 1, ((v >>> 14) & 0x3fff) + 1); }
    if (chunk === "VP8X") return ok("image/webp", b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
  }
  return null;
}

export function nearestAspect(width: number | undefined, height: number | undefined, allowed: readonly string[]): string {
  const r = Math.log(width && height && width > 0 && height > 0 ? width / height : 1);
  const dist = (a: string) => { const [w, h] = a.split(":").map(Number); return Math.abs(Math.log(w! / h!) - r); };
  return allowed.reduce((best, a) => (dist(a) < dist(best) ? a : best));
}

export function httpsUrl(raw: unknown, allowHost: (host: string) => boolean): URL | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && !u.username && !u.password && !u.port && allowHost(u.hostname) ? u : null;
  } catch { return null; }
}

export async function readBodyCapped(res: Response, max: number): Promise<Uint8Array> {
  const len = Number(res.headers.get("content-length"));
  if (Number.isFinite(len) && len > max) { void res.body?.cancel().catch(() => undefined); throw new ProviderError("bad_result", "result too large"); }
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((n += value.byteLength) > max) throw new ProviderError("bad_result", "result too large");
      parts.push(value);
    }
  } catch (e) { void reader.cancel().catch(() => undefined); throw e; }
  return Buffer.concat(parts);
}

export async function downloadProviderImage(url: URL, signal: AbortSignal, downloadErr: string, badImgErr: string) {
  const res = await fetch(url, { redirect: "error", signal });
  if (!res.ok) { void res.body?.cancel().catch(() => undefined); throw new ProviderError("provider_error", downloadErr); }
  const bytes = await readBodyCapped(res, RESULT_MAX_BYTES);
  const img = inspectImage(bytes);
  if (!img) throw new ProviderError("bad_result", badImgErr);
  return { bytes, ...img };
}

export function asProviderError(e: unknown, signal: AbortSignal, charged: number | null = null): ProviderError {
  if (e instanceof ProviderError) return charged === null || e.charged !== null ? e : new ProviderError(e.code, e.message, e.beforeSubmit, charged);
  if (charged !== null) return new ProviderError(signal.aborted ? abortError(signal).code : "provider_error", "provider call failed", false, charged);
  return signal.aborted ? abortError(signal) : new ProviderError("provider_error", "provider call failed");
}
