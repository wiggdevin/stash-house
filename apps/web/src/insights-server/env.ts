/**
 * Insights switches. Everything is off unless the operator turns it on:
 *   STASH_INSIGHTS=1           run the background worker in this process
 *   STASH_INSIGHTS_CATCHUP=1   also analyse items saved before insights existed, and the shared library
 *   STASH_OLLAMA_URL           loopback Ollama base URL (default http://127.0.0.1:11434); "off" disables the model
 *   STASH_INSIGHTS_CAPTION_MODEL / STASH_INSIGHTS_EMBED_MODEL   model names (defaults below)
 */
export const CAPTION_MODEL_DEFAULT = "qwen3.5:4b";
export const EMBED_MODEL_DEFAULT = "embeddinggemma";
/** Bump when an analysis stage changes so stored rows are redone. */
export const INSIGHT_VERSION = 1;

const on = (v: string | undefined) => v === "1" || v === "true";

export const insightsEnabled = () => on(process.env.STASH_INSIGHTS);
export const insightsCatchUp = () => on(process.env.STASH_INSIGHTS_CATCHUP);
export const captionModel = () => process.env.STASH_INSIGHTS_CAPTION_MODEL?.trim() || CAPTION_MODEL_DEFAULT;
export const embedModel = () => process.env.STASH_INSIGHTS_EMBED_MODEL?.trim() || EMBED_MODEL_DEFAULT;

/** The Ollama base URL, only when it is plain http on a loopback address. null means the model is off. */
export function ollamaBase(): URL | null {
  const raw = process.env.STASH_OLLAMA_URL?.trim() || "http://127.0.0.1:11434";
  if (raw === "off") return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "http:" || u.username || u.password) return null;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!(host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host))) return null;
  return new URL(`${u.protocol}//${u.host}`);
}
