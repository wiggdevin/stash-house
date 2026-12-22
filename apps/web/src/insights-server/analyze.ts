import { INSIGHT_VERSION } from "./env";
import { captionImage, documentText, embedTexts, ModelOutputError, ModelUnavailableError } from "./ollama";
import { captionJpeg, pixelStage, withTempFile, type PixelResult } from "./pixels";
import type { AnalyzeImageBytes, CaptionResult, ImageFeatures } from "./query";

/**
 * One picture through every stage. The pixel stage must succeed (bad media throws BadMediaError); the model stages
 * are optional: an unreachable or misbehaving model leaves caption/embedding null and says why, so the caller can
 * keep the pixel result and retry the rest later.
 */
export interface FileAnalysis {
  pixels: PixelResult;
  caption: CaptionResult | null;
  embedding: number[] | null;
  embedText: string | null;
  modelError: "unavailable" | "output" | null;
}

export async function analyzeFile(file: string, opts: {
  signal?: AbortSignal; caption?: boolean; modelMs?: number; title?: string | null; pixels?: PixelResult | null; known?: CaptionResult | null;
} = {}): Promise<FileAnalysis> {
  const pixels = opts.pixels ?? await pixelStage(file, opts.signal);
  if (opts.caption === false) return { pixels, caption: null, embedding: null, embedText: null, modelError: null };
  let caption = opts.known ?? null, embedding: number[] | null = null, text: string | null = null;
  // `modelMs`: someone is waiting, so the model stages end after this long and the pixel result stands alone.
  const deadline = opts.modelMs ? AbortSignal.timeout(opts.modelMs) : undefined;
  const signal = deadline && opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline ?? opts.signal;
  try {
    caption ??= await captionImage(await captionJpeg(file, signal), signal);
    text = documentText(opts.title?.trim() || caption.title, caption.caption, caption.tags);
    [embedding] = await embedTexts([text], signal) as [number[]];
    return { pixels, caption, embedding, embedText: text, modelError: null };
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    if (deadline?.aborted || e instanceof ModelUnavailableError) return { pixels, caption, embedding: null, embedText: text, modelError: "unavailable" };
    if (e instanceof ModelOutputError) return { pixels, caption, embedding: null, embedText: text, modelError: "output" };
    throw e;
  }
}

/** For query images: bytes the caller already authorised -> features. Writes only a private temp file. */
export const analyzeImageBytes: AnalyzeImageBytes = (bytes, opts = {}) => withTempFile(bytes, async (file): Promise<ImageFeatures> => {
  const a = await analyzeFile(file, { signal: opts.signal, caption: opts.caption ?? true, modelMs: opts.modelMs });
  return { ...a.pixels, caption: a.caption, embedding: a.embedding, version: INSIGHT_VERSION };
});
