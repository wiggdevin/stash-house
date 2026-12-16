import type { ItemSummary, StashItem } from "@stash/schema";
import { summaryFromItem } from "@/canvas/summary";
import { TRAY_DRAG_MAX } from "./selection";

export const GROUP_PAUSE_MS = 3000;

export type Progress = { added: number; skipped: number; left: number };
export type AddSelection = (
  list: ItemSummary[],
  job: AbortController,
  progress: (state: Progress) => void,
) => Promise<string[]>;

export type GroupResult = { added: string[]; stopped?: boolean };

/** Pair responses with the requested IDs before caching or writing. One bad read
 * must not fail all 24, and a response for the wrong ID must never add a duplicate. */
export function resolveGroup(
  list: readonly ItemSummary[],
  reads: PromiseSettledResult<StashItem | null>[],
  cache: (id: string, item: StashItem | null) => void,
) {
  const gone: string[] = [], unreadable: string[] = [], fresh: ItemSummary[] = [];
  reads.forEach((read, i) => {
    const s = list[i]!;
    if (read.status === "rejected" || (read.value && read.value.id !== s.id)) {
      unreadable.push(s.title || "Untitled");
      return;
    }
    cache(s.id, read.value);
    if (read.value) fresh.push(summaryFromItem(read.value));
    else gone.push(s.title || "Untitled");
  });
  const names = (titles: string[]) => titles.slice(0, 2).join(", ") + (titles.length > 2 ? ` and ${titles.length - 2} more` : "");
  const issues = [];
  if (gone.length) issues.push(`${names(gone)} ${gone.length === 1 ? "is" : "are"} no longer in the library.`);
  if (unreadable.length) issues.push(`Could not read ${names(unreadable)}.`);
  return { fresh, notice: issues.join(" ") };
}

function pause(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, GROUP_PAUSE_MS);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** A fresh read and a separate undo step for each group. Keep only failed and unattempted
 * items selected on Stop or failure, so Add all can safely resume. */
export async function placeInGroups(
  list: ItemSummary[],
  signal: AbortSignal,
  progress: (state: Progress) => void,
  place: (group: ItemSummary[]) => Promise<GroupResult>,
) {
  let added = 0;
  const remaining = new Set(list.map((s) => s.id));
  for (let i = 0; i < list.length && !signal.aborted; i += TRAY_DRAG_MAX) {
    const group = list.slice(i, i + TRAY_DRAG_MAX);
    const result = await place(group);
    if (signal.aborted) break;
    for (const id of result.added) remaining.delete(id);
    added += result.added.length;
    const left = list.length - i - (result.stopped ? result.added.length : group.length);
    progress({ added, skipped: remaining.size - left, left });
    if (result.stopped || !left) break;
    await pause(signal);
  }
  return [...remaining];
}
