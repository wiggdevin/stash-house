import { appPath, InspirationTasteSchema, type InspirationCollection, type InspirationTaste } from "@stash/schema";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { call } from "@/library/api-client";

const gaps = [2_000, 5_000, 10_000];
type Order = Extract<InspirationTaste, { ready: true }>["order"];

export function useTasteOrder({ id, results }: InspirationCollection, enabled: boolean, paused: boolean) {
  const query = useQuery({
    queryKey: ["inspiration-taste", enabled ? id : null],
    enabled, gcTime: 0, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: ({ signal }) => call(appPath(`/api/inspiration/${id}/taste`), InspirationTasteSchema, { signal }),
    refetchInterval: ({ state }) => state.status === "success" && state.data?.ready && state.data.partial
      ? gaps[state.dataUpdateCount - 1] ?? false : false,
  });
  const data = query.isError ? undefined : query.data;
  const next = data?.ready ? data.order : undefined;
  const [order, setOrder] = useState<Order>();
  useEffect(() => {
    if (next === order) return;
    if (!next || !order) { setOrder(next); return; }
    if (paused) return;
    const apply = () => { if (window.scrollY <= 0) setOrder(next); };
    apply();
    window.addEventListener("scroll", apply, { passive: true });
    return () => window.removeEventListener("scroll", apply);
  }, [next, order, paused]);

  const near = useMemo(() => new Map(order?.map((entry) => [entry.index, entry.near.title])), [order]);
  const rows = useMemo(() => {
    if (!order?.length) return results;
    // Read current rows by index so saves stay live. Unread and newly appended finds keep collection order.
    const remaining = new Map(results.map((row) => [row.index, row]));
    const ranked = [];
    for (const { index } of order) {
      const row = remaining.get(index);
      if (row) { ranked.push(row); remaining.delete(index); }
    }
    return [...ranked, ...remaining.values()];
  }, [order, results]);

  const message = query.isError ? "Couldn’t sort. Showing collected order."
    : !data || data.ready ? null
    : data.reason === "too_few_read" ? "Your saves are still being read"
    : `Save ${data.needed - data.learnedFrom.items} more pictures to use this`;
  return { rows, near, message, loading: query.isFetching, retry: query.isError ? query.refetch : undefined };
}
