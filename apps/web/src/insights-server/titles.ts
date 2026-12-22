import type { StashItem } from "@stash/schema";

/**
 * The title the machine would have made for this item, from its (immutable) provenance: the extension's
 * page-title derivation, or Savee's "Untitled save". null when the source never makes one.
 */
export function machineTitleOf(provenance: Pick<StashItem["provenance"], "source" | "sourceMeta">): string | null {
  const { source, sourceMeta } = provenance, meta = (sourceMeta ?? {}) as Record<string, unknown>;
  if (source === "savee") return "Untitled save";
  if (source !== "extension" || typeof meta.pageTitle !== "string" || typeof meta.pageUrl !== "string") return null;
  let host = "";
  try { host = new URL(meta.pageUrl).hostname; } catch { /* no host */ }
  return meta.pageTitle.replace(/\s+/g, " ").trim().slice(0, 48).trim() || host || null;
}

/**
 * A title the machine made, not the owner: still exactly the machine-made one. Only these are ever shown as the
 * generated title; anything else is the owner's.
 */
export function isMachineTitle(item: Pick<StashItem, "title" | "provenance">): boolean {
  const made = machineTitleOf(item.provenance);
  return made !== null && item.title === made;
}
