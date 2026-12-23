import { useQuery } from "@tanstack/react-query";
import type { Board, ItemSummary, Save } from "@stash/schema";
import { createContext } from "react";
import { api, keys } from "../api-client";
import { selection } from "../stores";

export type SourceBoard = Pick<Board, "id" | "title">;
export type RemoveFrom = { title: string; id: string; remove: (save: Save) => void };
export const BoardSelectionContext = createContext<{
  source: RemoveFrom;
  selectAll: { label: string; disabled: boolean; onClick: () => void } | null;
  byItem: Map<string, Save[]>;
  selectedIds: Set<string>;
  choose: (item: ItemSummary) => void;
} | null>(null);

export const selectSaves = (saves: readonly Save[]) => selection.set({ active: true, saves, ids: [...new Set(saves.map((s) => s.itemId))] });

export function useBoardSaves(boardId: string, enabled = true) {
  return useQuery({
    queryKey: keys.saves(boardId),
    queryFn: async ({ signal }) => {
      const saves = await api.saves(boardId, signal);
      if (saves.some((s) => s.boardId !== boardId) || new Set(saves.map((s) => s.id)).size !== saves.length) throw new Error("Could not verify the saves on this board.");
      return saves;
    },
    enabled, retry: false, staleTime: 0,
  });
}
