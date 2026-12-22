import { createHash } from "node:crypto";
import { getLibrary } from "@stash/data";
import { UPLOAD_PATH_PATTERN } from "@stash/schema";

/**
 * The version token library preview URLs carry (`&v=`), from the library's generation stamp. The library loads once
 * per process, so the token changes when `library.json` is regenerated and the server restarts. Null when the library
 * has no usable stamp (then URLs carry no token and keep the short cache lifetime).
 */
export function libraryMediaVersion(): { token: string; since: number } | null {
  let generated: string;
  try { generated = getLibrary().generated; } catch { return null; }
  const since = Date.parse(generated);
  if (!generated || !Number.isFinite(since)) return null;
  return { token: createHash("sha256").update(generated).digest("hex").slice(0, 12), since };
}

/**
 * A library preview may be kept for a long time when the request's `v` is the current token and the file is no newer
 * than the library's stamp (a file replaced after the stamp keeps the short lifetime). `v` never reaches access
 * checks or the preview cache key.
 */
export function libraryPinned(v: string | null, mtimeMs: number): boolean {
  if (!v) return false;
  const current = libraryMediaVersion();
  return !!current && v === current.token && mtimeMs <= current.since;
}

/** Stored uploads are written once under a random name (`wx`), so a preview of one never changes. */
export const storePinned = (relPath: string): boolean => UPLOAD_PATH_PATTERN.test(relPath);
