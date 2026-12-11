/**
 * Image provider seam (owner: Agent-A). Port of morphic-studio-clone server/src/providers/types.ts, narrowed to
 * images. A provider never sees item ids or library paths: the job runner resolves sources to absolute files
 * inside the data home or uploads (resolveMediaPath) and passes those.
 */
import type { GenErrorCode, GenMode, GenProvider } from "@stash/schema";
import type { GenChoice, ProviderTable } from "./options";

/** A provider prices and runs exactly the normalized choice (normalizeChoice); it resolves no defaults of its own. */
export interface ProviderEstimateInput {
  mode: GenMode;
  prompt: string;
  choice: GenChoice;
}

export interface ProviderRunInput extends ProviderEstimateInput {
  /** The size asked for (the mock draws it; the real providers send only choice.aspect). */
  width?: number;
  height?: number;
  /** Absolute paths of local source images (remix sources or generate references), already checked to sit inside the data home or uploads. */
  sourceFiles: string[];
  signal: AbortSignal;
}

/** Follow needs only the normalized request and an accepted task id, never a source file. */
export type ProviderFollowInput = Omit<ProviderRunInput, "sourceFiles">;

export interface ProviderResult {
  /** Image bytes of the result; the job runner saves them with saveUpload. */
  bytes: Uint8Array;
  mime: "image/png" | "image/jpeg" | "image/webp";
  width: number;
  height: number;
  /** Model the provider really used. */
  model: string;
  /** Credits the provider reports it charged; NaN when it reported none (the job then keeps its reservation). */
  credits: number;
}

export class ProviderError extends Error {
  constructor(
    readonly code: GenErrorCode,
    message: string,
    /** True only when the failure surely came before the paid call was sent (the job's credits may go back). */
    readonly beforeSubmit = false,
    /** Credits the provider reported it charged before this failure (a charged result that could not be used). */
    readonly charged: number | null = null,
  ) {
    super(message);
  }
}

/** The error an aborted job signal stands for: its reason when that is a ProviderError (the job timeout), else canceled. */
export function abortError(signal: AbortSignal | undefined): ProviderError {
  return signal?.reason instanceof ProviderError ? signal.reason : new ProviderError("canceled", "canceled");
}

export interface ImageProvider {
  readonly name: GenProvider;
  /** The one allow list of models, levels, aspects and source counts (providers/options.ts). */
  readonly table: ProviderTable;
  /** Whether a call in this mode can take reference images (remix always; generate only for some providers). */
  acceptsReferences(mode: GenMode): boolean;
  /** Credits for one call. Spends nothing and sends no file. */
  estimate(input: ProviderEstimateInput): Promise<{ credits: number }>;
  /** A durable provider submits once, then follows by id. Blocking providers implement only run. */
  submit?(input: ProviderRunInput): Promise<string>;
  follow?(id: string, input: ProviderFollowInput): Promise<ProviderResult>;
  /** Runs the generation; throws ProviderError. */
  run(input: ProviderRunInput): Promise<ProviderResult>;
}

export interface DurableImageProvider extends ImageProvider {
  submit(input: ProviderRunInput): Promise<string>;
  follow(id: string, input: ProviderFollowInput): Promise<ProviderResult>;
}

/** Smallest and largest side we accept from a provider. */
export const IMAGE_MIN_SIDE = 16;
export const IMAGE_MAX_SIDE = 16384;
/** Largest result we download or accept. */
export const RESULT_MAX_BYTES = 40 << 20;

const eq = (a: Uint8Array, b: number[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Type and pixel size of a complete PNG, JPEG or WebP; null for anything else (port of Morphic providers/types.ts):
 * wrong magic, a header without dimensions, a truncated file (PNG must end in IEND, JPEG in EOI, WebP's RIFF size
 * must match), or a side outside IMAGE_MIN_SIDE..IMAGE_MAX_SIDE.
 */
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
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1]!;
      if (m === 0xff) {
        i++;
        continue;
      }
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
        i += 2;
        continue;
      }
      const len = b.readUInt16BE(i + 2);
      if (len < 2) return null;
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return ok("image/jpeg", b.readUInt16BE(i + 7), b.readUInt16BE(i + 5));
      if (m === 0xda || m === 0xd9) return null;
      i += 2 + len;
    }
    return null;
  }
  if (b.length >= 30 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
    // RIFF pads an odd payload with one byte that the size field does not count.
    const riff = b.readUInt32LE(4);
    if (riff !== b.length - 8 && !(riff % 2 === 1 && riff === b.length - 9)) return null;
    const chunk = b.toString("ascii", 12, 16);
    if (chunk === "VP8 " && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return ok("image/webp", b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
    if (chunk === "VP8L" && b[20] === 0x2f) {
      const v = b.readUInt32LE(21);
      return ok("image/webp", (v & 0x3fff) + 1, ((v >>> 14) & 0x3fff) + 1);
    }
    if (chunk === "VP8X") return ok("image/webp", b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
    return null;
  }
  return null;
}

/** The allowed aspect ratio closest to width:height (log distance). Port of Morphic kie.ts nearestAspect. */
export function nearestAspect(width: number | undefined, height: number | undefined, allowed: readonly string[]): string {
  const r = Math.log(width && height && width > 0 && height > 0 ? width / height : 1);
  const dist = (a: string) => {
    const [w, h] = a.split(":").map(Number);
    return Math.abs(Math.log(w! / h!) - r);
  };
  return allowed.reduce((best, a) => (dist(a) < dist(best) ? a : best));
}

/**
 * Read a response body up to `max` bytes; ProviderError(bad_result) past it. The caller's signal cuts a stalled stream.
 */
export async function readBodyCapped(res: Response, max: number): Promise<Uint8Array> {
  const len = Number(res.headers.get("content-length"));
  if (Number.isFinite(len) && len > max) {
    void res.body?.cancel().catch(() => undefined);
    throw new ProviderError("bad_result", "result too large");
  }
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > max) throw new ProviderError("bad_result", "result too large");
      parts.push(value);
    }
  } catch (e) {
    void reader.cancel().catch(() => undefined);
    throw e;
  }
  return Buffer.concat(parts);
}

/** Map an abort to `canceled`/`provider_timeout`; keep our own ProviderErrors; anything else becomes `provider_error`. */
export function asProviderError(e: unknown, signal: AbortSignal, charged: number | null = null): ProviderError {
  if (e instanceof ProviderError) return charged === null || e.charged !== null ? e : new ProviderError(e.code, e.message, e.beforeSubmit, charged);
  if (charged !== null) return new ProviderError(signal.aborted ? abortError(signal).code : "provider_error", "provider call failed", false, charged);
  if (signal.aborted) return abortError(signal);
  return new ProviderError("provider_error", "provider call failed");
}
