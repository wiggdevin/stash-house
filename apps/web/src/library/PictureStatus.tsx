"use client";
import { appPath, InsightsStatusResponseSchema, ItemResponseSchema, type StashItem } from "@stash/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { call, keys } from "./api-client";
import { pill } from "./Panel";
import { useInvalidateLibrary } from "./queries";

export function CatchUp() {
  const { data } = useQuery({
    queryKey: ["picture-progress"], retry: false,
    queryFn: ({ signal }) => call(appPath("/api/insights/status"), InsightsStatusResponseSchema, { signal }),
    refetchInterval: q => q.state.data?.worker.catchUp && q.state.data.library.pending ? 15000 : false,
  });
  if (!data?.available || !data.worker.enabled || !data.worker.catchUp || !data.library.pending) return null;
  const { total, pending } = data.library;
  return <span className="text-xs text-muted-foreground" role="status">{data.worker.running ? "Checking pictures" : "Pictures waiting"} · {total-pending} of {total} checked</span>;
}

export function usePictureDetails(item: StashItem) {
  const url = appPath("/api/items/" + encodeURIComponent(item.id));
  const client = useQueryClient(), invalidate = useInvalidateLibrary();
  const q = useQuery({
    queryKey: ["picture-details", item.id],
    queryFn: ({ signal }) => call(url, ItemResponseSchema, { signal }), retry: false,
    refetchInterval: q => q.state.data?.insight?.status === "pending" ? 6000 : false,
  });
  const accept = useMutation({
    networkMode: "always",
    mutationFn: (title: string) => call(url, ItemResponseSchema, { method: "PATCH", body: JSON.stringify({ title }) }),
    onSuccess: ({ item: saved }) => {
      client.setQueryData(keys.item(saved.id), saved);
      void client.invalidateQueries({ queryKey: ["picture-details", saved.id] });
      invalidate();
    },
  });
  const detail = q.data?.insight, suggestion = detail?.suggestedTitle;
  const title = accept.data?.item.title ?? item.title;
  const status = <>
    {detail?.status === "pending" && <p role="status" className="text-xs text-muted-foreground">Still looking at this picture</p>}
    {suggestion && suggestion !== title && <div className="text-sm text-muted-foreground">Suggested title · {suggestion}
      {item.provenance.origin !== "library" && <button className={pill} disabled={accept.isPending} onClick={() => accept.mutate(suggestion)}>{accept.isPending ? "Saving…" : "Use title"}</button>}
      {accept.isError && <p role="alert">Couldn’t change the title. Try again.</p>}
    </div>}
  </>;
  return { title, status, tags: detail?.automatic.includes("tags") ? detail.tags : item.tags, automatic: detail?.automatic.includes("tags") };
}
