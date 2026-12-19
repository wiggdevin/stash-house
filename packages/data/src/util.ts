import { createHash } from "node:crypto";

export const hex32 = () => crypto.randomUUID().replaceAll("-", "");
export const uid = (prefix: string) => `${prefix}_${hex32()}`;
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const nowIso = () => new Date().toISOString();
export const strictWorkspace = () => process.env.STASH_AUTH_MODE === "google";

/** Compute insertion index between optional adjacent neighbours (`before`/`after`). */
export function neighborIndex(
  ids: readonly string[],
  id: string,
  before: string | null,
  after: string | null,
  opts: { allowBothNull: boolean; selfMsg: string; missingMsg: (other: string) => string; notAdjMsg: string; emptyMsg?: string },
  err: (msg: string) => Error,
): number {
  if (before === id || after === id) throw err(opts.selfMsg);
  const idx = (other: string) => {
    const i = ids.indexOf(other);
    if (i < 0) throw err(opts.missingMsg(other));
    return i;
  };
  if (before !== null) {
    const at = idx(before) + 1;
    if (after !== null && idx(after) !== at) throw err(opts.notAdjMsg);
    return at;
  }
  if (after !== null) return idx(after);
  if (opts.allowBothNull) return ids.length;
  if (ids.length > 0) throw err(opts.emptyMsg ?? opts.notAdjMsg);
  return 0;
}
