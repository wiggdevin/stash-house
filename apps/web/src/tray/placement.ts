import type { ItemSummary, StashItem } from "@stash/schema";
import { summaryFromItem } from "@/canvas/summary";
import { TRAY_DRAG_MAX } from "./selection";

export const GROUP_PAUSE_MS = 3000;
export type Progress = { added: number; skipped: number; left: number };
export type AddSelection = (list: ItemSummary[], job: AbortController, progress: (state: Progress) => void) => Promise<string[]>;
export type GroupResult = { added: string[]; stopped?: boolean };

export function resolveGroup(list: readonly ItemSummary[], reads: PromiseSettledResult<StashItem | null>[], cache: (id: string, item: StashItem | null) => void) {
  const gone: string[] = [], unreadable: string[] = [], fresh: ItemSummary[] = [];
  reads.forEach((read, i) => {
    const s = list[i]!;
    if (read.status === "rejected" || (read.value && read.value.id !== s.id)) { unreadable.push(s.title || "Untitled"); return; }
    cache(s.id, read.value);
    if (read.value) fresh.push(summaryFromItem(read.value)); else gone.push(s.title || "Untitled");
  });
  const names = (t: string[]) => t.slice(0, 2).join(", ") + (t.length > 2 ? ` and ${t.length - 2} more` : "");
  const notice = [gone.length && `${names(gone)} ${gone.length === 1 ? "is" : "are"} no longer in the library.`, unreadable.length && `Could not read ${names(unreadable)}.`].filter(Boolean).join(" ");
  return { fresh, notice };
}

const pause = (signal: AbortSignal) => new Promise<void>((resolve) => {
  const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
  const timer = setTimeout(finish, GROUP_PAUSE_MS);
  signal.addEventListener("abort", finish, { once: true });
});

export async function placeInGroups(list: ItemSummary[], signal: AbortSignal, progress: (state: Progress) => void, place: (group: ItemSummary[]) => Promise<GroupResult>) {
  let added = 0;
  const remaining = new Set(list.map((s) => s.id));
  for (let i = 0; i < list.length && !signal.aborted; i += TRAY_DRAG_MAX) {
    const group = list.slice(i, i + TRAY_DRAG_MAX), result = await place(group);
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
