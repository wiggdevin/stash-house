"use client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { Button, IconButton, Row } from "@/ui";
import { makerApi, makerKeys } from "../maker-api";
import { searchColour, SearchIcon } from "../SearchIcon";

export function useSearchHistory(open: boolean) {
  const qc = useQueryClient();
  const recent = useQuery({ queryKey: makerKeys.recent(), queryFn: ({ signal }) => makerApi.recentSearches(signal), enabled: open, staleTime: 10_000, retry: false });
  const record = useMutation({ mutationFn: (q: string) => makerApi.addRecentSearch(q), onSuccess: (s) => qc.setQueryData(makerKeys.recent(), s) });
  const clear = useMutation({ mutationFn: (q?: string) => makerApi.clearRecentSearches(q), onSuccess: (s) => qc.setQueryData(makerKeys.recent(), s) });
  return { rows: [...new Set(recent.data?.map(s => s.q))], record: record.mutate, clear: clear.mutate };
}

export function RecentSearches({ rows, clear, active, onPick }: {
  rows: string[]; clear: (q?: string) => void; active: number; onPick: (q: string) => void;
}) {
  return (
    <div data-testid="recent-searches">
      <div className="flex items-center justify-between pl-3 text-sm text-muted-foreground">
        Recent
        <Button size="sm" variant="quiet" className="w-control-lg px-0 text-muted-foreground" data-testid="recent-searches-clear" onClick={() => clear()}>Clear</Button>
      </div>
      <ul aria-label="Recent searches">
        {rows.map((q, i) => (
          <li key={q} className="flex items-center">
            <Row data-testid={`recent-search-${q}`} aria-current={active === i || undefined} className="min-w-0 flex-1 aria-current:bg-white/10" onClick={() => onPick(q)}>
              <SearchIcon muted colour={searchColour(q)} /><span className="truncate">{q}</span>
            </Row>
            <IconButton size="lg" icon={X} label={`Remove ${q} from recent searches`} data-testid={`recent-search-remove-${q}`} onClick={() => clear(q)} />
          </li>
        ))}
      </ul>
    </div>
  );
}
