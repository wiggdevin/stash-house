/**
 * The seam between search by image (this module's readers: catalog ranking) and the ephemeral media service that
 * holds query images (builder B2, agent-server). Nothing here stores bytes or features: the media service owns its
 * handles (workspace + actor + purpose + expiry), analyses an authorised image with `analyzeImageBytes`
 * (./analyze.ts), keeps the features with the handle, and registers a lookup here. Search asks only for features.
 */
import type { StoreScope } from "@stash/schema";

export interface PaletteEntry { hex: string; weight: number }
export interface CaptionResult { title: string; caption: string; tags: string[] }

/** What one picture is, as far as search needs it. Plain data: safe to keep in memory or JSON. */
export interface ImageFeatures {
  width: number;
  height: number;
  /** OKLab k-means palette, at most six colours, heaviest first; weights sum to about 1. */
  palette: PaletteEntry[];
  /** 4x4 OKLab layout grid then an 8-bin lightness histogram: VISUAL_DESCRIPTOR_LENGTH numbers (vision.ts). */
  descriptor: number[];
  /** 64-bit difference hash, 16 lowercase hex digits: near-duplicate detection. */
  dhash: string;
  /** From the local caption model; null when it was unreachable (features are still usable for likeness). */
  caption: CaptionResult | null;
  /** Embedding of the caption document text; null without a caption or with the embed model down. */
  embedding: number[] | null;
  /** Analyzer version that made these features (pixel stage). */
  version: number;
}

/** Bytes of an image the caller already authorised (sniffed type, size cap) -> features. Never stores anything. */
export type AnalyzeImageBytes = (bytes: Uint8Array, opts?: { signal?: AbortSignal; caption?: boolean; modelMs?: number }) => Promise<ImageFeatures>;

/**
 * Features of a query image by its handle, for this workspace and actor only.
 * - `ImageFeatures`: analysed and still valid.
 * - `"pending"`: the handle is valid but analysis has not finished (the caller says so; it never blocks).
 * - `"expired"`: the handle existed for this actor and has expired (410 to the client).
 * - `"failed"`: the held image could not be decoded (422 to the client).
 * - `null`: unknown here, including a handle of another workspace or user (404: never confirm it exists).
 */
export type QueryFeatureResult = ImageFeatures | "pending" | "expired" | "failed" | null;
export type QueryFeatureLookup = (scope: StoreScope, actor: string, imageQueryId: string) => QueryFeatureResult;

const KEY = Symbol.for("stash.insights.query-lookup");
type Holder = { [KEY]?: QueryFeatureLookup | null };

/** The media service registers its lookup at startup (and tests their own); `null` puts back "nothing known". */
export function setQueryFeatureLookup(fn: QueryFeatureLookup | null): void { (globalThis as Holder)[KEY] = fn; }

/** Registers `fn` only when nothing was registered yet (a test's own lookup, or its explicit null, wins). */
export function defaultQueryFeatureLookup(fn: QueryFeatureLookup): void { const h = globalThis as Holder; if (!(KEY in h)) h[KEY] = fn; }

export function getQueryFeatures(scope: StoreScope, actor: string, imageQueryId: string): QueryFeatureResult {
  const fn = (globalThis as Holder)[KEY];
  return fn ? fn(scope, actor, imageQueryId) : null;
}
