"use client";
import { appPath, InspirationCollectionSchema, InspirationSummarySchema } from "@stash/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { z } from "zod";
import Link from "@/lib/auth/scoped-link";
import { ApiError, call } from "@/library/api-client";
import { Button, Row } from "@/ui";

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
    <div className="inspiration mx-auto max-w-[920px] space-y-12 pt-10 text-white">
      <section aria-labelledby="inspiration">
        <h1 id="inspiration" className="text-4xl font-medium">Inspiration</h1>
        <p className="mt-3 text-sm text-muted-foreground">Search design galleries together. Only the finds you save enter your library.</p>
        <form className="mt-5 flex items-center gap-float rounded-control bg-raised p-float pl-panel has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-ring has-[input:focus-visible]:ring-offset-2 has-[input:focus-visible]:ring-offset-page"
          onSubmit={(e) => {
            e.preventDefault();
            if (!working && brief.trim()) collect.mutate(brief.trim(), { onSuccess: ({ id }) => router.push(appPath(`/inspiration/${id}`)) });
          }}>
          <input type="text" aria-label="Brief" placeholder="A wine management app" className="h-11 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground"
            required maxLength={300} value={brief} readOnly={working} onChange={(e) => setBrief(e.target.value)} />
          <Button type="submit" disabled={working || !brief.trim()} busy={working} className="min-h-control-lg min-w-36">
            {working ? "Collecting…" : "Collect"}
          </Button>
        </form>
        <p role="status" className="mt-2 text-sm text-muted-foreground">{working && "Reading galleries. This usually takes about 10 seconds."}</p>
        {collect.error && <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">{collect.error instanceof ApiError ? collect.error.message : "Could not collect inspiration. Try again."}</p>}
      </section>
      <section aria-labelledby="past">
        <h2 id="past" className="mb-4 text-xl font-medium">Past collections</h2>
        {history.isPending ? <p role="status">Loading collections…</p>
          : history.isError ? <p role="alert">Could not load collections. <Button variant="quiet" onClick={() => void history.refetch()}>Try again</Button></p>
          : !history.data.collections.length ? <p className="text-sm text-muted-foreground">No collections yet. Enter a brief above to start one.</p>
          : <ul className="divide-y divide-border border-y border-border">
            {history.data.collections.map((c) => (
              <li key={c.id}>
                <Row asChild className="group py-panel text-white">
                  <Link href={`/inspiration/${c.id}`}>
                    <div className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                      <span className="text-base font-medium [overflow-wrap:anywhere] group-hover:underline">{c.brief}</span>
                      <span className="shrink-0 text-sm text-muted-foreground tabular-nums"><time dateTime={c.createdAt}>{date.format(new Date(c.createdAt))}</time> · {c.count} {c.count === 1 ? "find" : "finds"} · {c.saved} saved</span>
                    </div>
                    <ArrowUpRight aria-hidden className="size-4 shrink-0 text-muted-foreground group-hover:text-white" />
                  </Link>
                </Row>
              </li>
            ))}
          </ul>}
      </section>
    </div>
  );
}
