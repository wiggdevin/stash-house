"use client";
import { appPath, InspirationCollectionSchema, InspirationSummarySchema } from "@stash/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { z } from "zod";
import Link from "@/lib/auth/scoped-link";
import { ApiError, call } from "@/library/api-client";

const summary = z.object({ collections: InspirationSummarySchema.array() });
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

export function Inspiration() {
  const router = useRouter(), client = useQueryClient();
  const [brief, setBrief] = useState("");
  const history = useQuery({
    queryKey: ["inspiration"], retry: false, staleTime: 0,
    queryFn: ({ signal }) => call(appPath("/api/inspiration"), summary, { signal }),
  });
  const collect = useMutation({
    mutationFn: (text: string) => call(appPath("/api/inspiration"), InspirationCollectionSchema, {
      method: "POST", body: JSON.stringify({ brief: text }),
    }),
    onSuccess: () => void client.invalidateQueries({ queryKey: ["inspiration"] }),
  });
  const working = collect.isPending || collect.isSuccess;
  return (
    <div className="mx-auto max-w-[920px] space-y-12 pt-10 text-white">
      <section aria-labelledby="inspiration">
        <h1 id="inspiration" className="text-4xl">Inspiration</h1>
        <p className="mt-3 text-sm text-gray-400">Search design galleries together. Only the finds you save enter your library.</p>
        <form className="mt-5 flex items-center gap-2 rounded-full bg-gray-900 p-2 pl-5 focus-within:ring-1 focus-within:ring-ring"
          onSubmit={(e) => {
            e.preventDefault();
            if (!working && brief.trim()) collect.mutate(brief.trim(), { onSuccess: ({ id }) => router.push(appPath(`/inspiration/${id}`)) });
          }}>
          <input type="text" aria-label="Brief" placeholder="A wine management app" className="h-11 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-gray-500"
            required maxLength={300} value={brief} readOnly={working} onChange={(e) => setBrief(e.target.value)} />
          <button type="submit" disabled={working || !brief.trim()} className="inline-flex h-11 items-center gap-2 rounded-full bg-white px-5 text-sm font-medium text-black transition-colors duration-over hover:bg-gray-200 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60">
            {working && <Loader2 aria-hidden className="size-4 motion-safe:animate-spin" />}{working ? "Collecting…" : "Collect"}
          </button>
        </form>
        <p role="status" className="mt-2 text-sm text-gray-400">{working && "Reading galleries. This usually takes about 10 seconds."}</p>
        {collect.error && <p role="alert" className="text-sm text-rose-300 [overflow-wrap:anywhere]">{collect.error instanceof ApiError ? collect.error.message : "Could not collect inspiration. Try again."}</p>}
      </section>
      <section aria-labelledby="past">
        <h2 id="past" className="mb-4 text-xl">Past collections</h2>
        {history.isPending ? <p role="status">Loading collections…</p>
          : history.isError ? <p role="alert">Could not load collections. <button className="min-h-11 underline" onClick={() => void history.refetch()}>Try again</button></p>
          : !history.data.collections.length ? <p className="text-sm text-muted-foreground">No collections yet. Enter a brief above to start one.</p>
          : <ul className="divide-y divide-gray-800 border-y border-gray-800">
            {history.data.collections.map((c) => (
              <li key={c.id}>
                <Link href={`/inspiration/${c.id}`} className="group flex items-center gap-3 py-5 focus-visible:ring-2 focus-visible:ring-ring">
                  <div className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                    <span className="text-lg [overflow-wrap:anywhere] group-hover:underline">{c.brief}</span>
                    <span className="shrink-0 text-sm text-gray-400 tabular-nums"><time dateTime={c.createdAt}>{date.format(new Date(c.createdAt))}</time> · {c.count} {c.count === 1 ? "find" : "finds"} · {c.saved} saved</span>
                  </div>
                  <ArrowUpRight aria-hidden className="size-4 shrink-0 text-gray-400 group-hover:text-white" />
                </Link>
              </li>
            ))}
          </ul>}
      </section>
    </div>
  );
}
