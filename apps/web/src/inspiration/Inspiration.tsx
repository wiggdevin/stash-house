"use client";
import { appPath, InspirationCollectionSchema, InspirationSummarySchema } from "@stash/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState, useSyncExternalStore } from "react";
import { z } from "zod";
import Link from "@/lib/auth/scoped-link";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { ApiError, call } from "@/library/api-client";
import { Collage } from "@/library/Collage";
import { Button, EmptyState, focusRing } from "@/ui";

const summary = z.object({ collections: InspirationSummarySchema.array() });
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** `first` is the history as the server rendered it: it paints before any script has asked for it. */
export function Inspiration({ first }: { first?: z.infer<typeof summary>["collections"] }) {
  const router = useRouter(), client = useQueryClient();
  const [brief, setBrief] = useState("");
  // A date is written for the reader's place and zone, which the server does not know: it follows hydration.
  const inBrowser = useSyncExternalStore(() => () => {}, () => true, () => false);
  const history = useQuery({
    queryKey: ["inspiration"], retry: false, staleTime: 0, initialData: first && { collections: first },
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
    <div className="inspiration mx-auto max-w-6xl pt-7 text-white">
      <header className="mb-7 flex flex-wrap items-center gap-x-stack gap-y-5">
        <h1 className="mr-auto text-3xl font-medium sm:text-4xl lg:mr-0">Inspiration</h1>
        <div className="flex w-full flex-col gap-2 md:max-w-lg lg:ml-auto lg:items-end">
          <form className="glass-pill flex items-center gap-2 pr-1.5 pl-5 max-sm:w-full"
            onSubmit={(e) => {
              e.preventDefault();
              if (!working && brief.trim()) collect.mutate(brief.trim(), { onSuccess: ({ id }) => router.push(appPath(`/inspiration/${id}`)) });
            }}>
            <input type="text" aria-label="Brief" placeholder="A wine management app" className="min-h-11 min-w-0 flex-1 bg-transparent text-base placeholder:text-muted-foreground focus:outline-none"
              required maxLength={300} value={brief} readOnly={working} onChange={(e) => setBrief(e.target.value)} />
            <Button type="submit" disabled={working || !brief.trim()} busy={working}>{working ? "Collecting…" : "Collect"}</Button>
          </form>
          {working && <p role="status" className="pl-5 text-sm text-muted-foreground">Reading galleries. This usually takes about 10 seconds.</p>}
          {collect.error && <p role="alert" className="pl-5 text-sm text-destructive [overflow-wrap:anywhere]">{collect.error instanceof ApiError ? collect.error.message : "Could not collect inspiration. Try again."}</p>}
        </div>
      </header>
      {history.isPending ? <p role="status">Loading collections…</p>
        : history.isError ? <p role="alert">Could not load collections. <Button variant="quiet" onClick={() => void history.refetch()}>Try again</Button></p>
        : !history.data.collections.length ? <EmptyState>No collections yet</EmptyState>
        : <ul aria-label="Past collections" className="grid grid-cols-1 gap-x-4 gap-y-6 sm:grid-cols-2 lg:grid-cols-3">
          {history.data.collections.map((c) => (
            <li key={c.id} className="min-w-0">
              <Link href={`/inspiration/${c.id}`} aria-label={c.brief} aria-describedby={`meta-${c.id}`} className={cn("group block rounded-grid", focusRing)}>
                {/* A thumbnail miss downloads the original. Allow three visible pictures and only three spares. */}
                <Collage pictures={Array.from({ length: Math.min(6, c.count) }, (_, index) => index)} max={3}
                  renderPicture={(index, onError) => (
                    <ScopedImg src={appPath(`/api/inspiration/${c.id}/${index}/thumb`)} alt="" loading="lazy" decoding="async" onError={onError} className="size-full object-cover object-top" />
                  )} />
                <span className="mt-2 block truncate text-sm2 text-white" title={c.brief}>{c.brief}</span>
                <span id={`meta-${c.id}`} className="block truncate text-xs text-muted-foreground tabular-nums">
                  <time dateTime={c.createdAt}>{inBrowser ? date.format(new Date(c.createdAt)) : ""}</time>{c.saved > 0 && ` · ${c.saved} saved`}
                </span>
              </Link>
            </li>
          ))}
        </ul>}
    </div>
  );
}
