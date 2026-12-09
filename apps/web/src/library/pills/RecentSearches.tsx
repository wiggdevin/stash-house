"use client";
/**
 * Recent searches under the nav search field (Maker-B), after Savee's search dropdown: a dark glass panel (60%
 * dark, blur 50, 1.5px border) that opens while the field has focus. Rows go to /search?q=; each can be removed,
 * and "Clear" empties the list. The list lives in the app database (GET/POST/DELETE /api/searches/recent).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, X } from "lucide-react";
import { makerApi, makerKeys } from "../maker-api";
import { menuRow } from "./pill-style";

export function useRecentSearches(enabled: boolean) {
  return useQuery({ queryKey: makerKeys.recent(), queryFn: ({ signal }) => makerApi.recentSearches(signal), enabled, staleTime: 10_000, retry: false });
}

export function useRecordSearch() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (q: string) => makerApi.addRecentSearch(q), onSuccess: (s) => qc.setQueryData(makerKeys.recent(), s) });
}

export function RecentSearches({ open, filter, onPick }: { open: boolean; filter: string; onPick: (q: string) => void }) {
  const qc = useQueryClient();
  const recent = useRecentSearches(open);
  const clear = useMutation({ mutationFn: (q?: string) => makerApi.clearRecentSearches(q), onSuccess: (s) => qc.setQueryData(makerKeys.recent(), s) });
  const f = filter.trim().toLowerCase();
  const rows = (recent.data ?? []).filter((s) => !f || (s.q.toLowerCase().includes(f) && s.q.toLowerCase() !== f));
  if (!open || rows.length === 0) return null;
  return (
    <div
      data-testid="recent-searches"
      // Keep focus in the field while a row is pressed, so the panel does not close before the click lands.
      onPointerDown={(e) => e.preventDefault()}
      className="absolute top-full right-0 left-0 z-40 mt-3 rounded-[20px] border-[1.5px] border-white/10 bg-[#0e0e0e]/60 p-1.5 shadow-2xl backdrop-blur-[50px]"
    >
      <div className="flex items-center justify-between px-2.5 pt-1 pb-1.5">
        <span className="text-[13px] font-medium text-[#a3a3a3]">Recent</span>
        <button type="button" data-testid="recent-searches-clear" className="rounded-md px-1 text-[13px] text-[#a3a3a3] hover:text-white" onClick={() => clear.mutate(undefined)}>
          Clear
        </button>
      </div>
      <ul aria-label="Recent searches">
        {rows.map((s) => (
          <li key={s.q} className="group flex items-center">
            <button type="button" data-testid={`recent-search-${s.q}`} className={menuRow} onClick={() => onPick(s.q)}>
              <Clock aria-hidden className="size-4 shrink-0 text-[#737373]" />
              <span className="truncate">{s.q}</span>
            </button>
            <button
              type="button"
              aria-label={`Remove ${s.q} from recent searches`}
              data-testid={`recent-search-remove-${s.q}`}
              onClick={() => clear.mutate(s.q)}
              className="ml-1 inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-[#737373] hover:bg-white/[.08] hover:text-white"
            >
              <X aria-hidden className="size-3.5" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
