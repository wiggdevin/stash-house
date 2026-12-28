import { appPath, InspirationTasteSchema, type InspirationCollection, type InspirationTaste } from "@stash/schema";
import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { call } from "@/library/api-client";

const gaps = [2_000, 5_000, 10_000];
type Order = Extract<InspirationTaste, { ready: true }>["order"];

export function useTasteOrder({ id, results }: InspirationCollection, scrollAtToggle: number | null, paused: boolean) {
  const enabled = scrollAtToggle !== null;
  const gridRef = useRef<HTMLUListElement>(null);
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
  useLayoutEffect(() => {
    if (next === order) return;
    if (scrollAtToggle === null) { setOrder(undefined); return; }
    if (paused) return;

    // Hold first results, refinements and resets alike. Only the latest answer can apply.
    const grid = gridRef.current;
    const apply = () => {
      if (window.scrollY <= scrollAtToggle && !grid?.matches(":hover, :focus-within")) setOrder(next);
    };
    const onBlur = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && grid?.contains(event.relatedTarget)) return;
      apply();
    };
    apply();
    window.addEventListener("scroll", apply, { passive: true });
    grid?.addEventListener("mouseleave", apply);
    grid?.addEventListener("focusout", onBlur);
    return () => {
      window.removeEventListener("scroll", apply);
      grid?.removeEventListener("mouseleave", apply);
      grid?.removeEventListener("focusout", onBlur);
    };
  }, [next, order, paused, scrollAtToggle]);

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

  const missing = data && !data.ready ? data.needed - data.learnedFrom.items : 0;
  const message = query.isError && !query.isFetching
    ? order?.length ? "Couldn’t sort. Keeping the current order for now." : "Couldn’t sort. Showing collected order."
    : !data || data.ready ? null
    : data.reason === "too_few_read" ? "Your saves are still being read"
    : `Needs ${missing} more ${missing === 1 ? "save" : "saves"} from outside this collection`;
  const announcement = message ?? (order?.length && order === next ? "Closest to your saves applied." : "");
  return { gridRef, rows, near, message, announcement, loading: query.isFetching, retry: query.isError ? query.refetch : undefined };
}
