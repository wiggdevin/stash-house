"use client";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight } from "lucide-react";
import { useState } from "react";
import type { MadeFrom, StashItem } from "@stash/schema";
import Link from "@/lib/auth/scoped-link";
import { Button, SectionHeader } from "@/ui";
import { api, keys } from "./api-client";

const SOURCES_MAX = 24;
const ROLE: Record<MadeFrom["role"], string> = { background: "Background", component: "Component", font: "Font", palette: "Palette", reference: "Reference", recipe: "Recipe", media: "Media" };

function SourceRow({ source }: { source: MadeFrom }) {
  const q = useQuery({ queryKey: keys.item(source.itemId), queryFn: ({ signal }) => api.item(source.itemId, signal), retry: false, staleTime: 60_000 });
  return (
    <li>
      <Link href={`/i/${encodeURIComponent(source.itemId)}`} data-testid="info-made-from" className="flex min-h-row items-center gap-stack rounded-row text-sm2 text-foreground hover:text-white">
        <span className="min-w-0 flex-1 truncate">{q.data?.title ?? source.itemId}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{ROLE[source.role]}</span>
      </Link>
    </li>
  );
}

export function MadeFromSections({ item }: { item: StashItem }) {
  const sources = item.provenance.madeFrom ?? [];
  const [all, setAll] = useState(false);
  const files = item.links.filter((l) => /^\/(?![/\\])/.test(l.url));
  if (!sources.length && !files.length) return null;
  return (
    <>
      {sources.length > 0 && (
        <section aria-label="Made from" className="space-y-stack">
          <SectionHeader>Made from <span className="text-xs font-normal">{sources.length}</span></SectionHeader>
          <ul>
            {(all ? sources : sources.slice(0, SOURCES_MAX)).map((s) => <SourceRow key={`${s.itemId}#${s.part ?? ""}#${s.role}`} source={s} />)}
          </ul>
          {sources.length > SOURCES_MAX && (
            <Button variant="quiet" size="sm" data-testid="info-made-from-more" onClick={() => setAll((v) => !v)} className="mt-1 text-xs text-muted-foreground hover:text-white">
              {all ? "Show fewer" : `Show all ${sources.length}`}
            </Button>
          )}
        </section>
      )}
      {files.length > 0 && (
        <section aria-label="Files" className="space-y-stack">
          <SectionHeader>Files</SectionHeader>
          <ul className="flex flex-wrap gap-1.5">
            {files.map((f) => (
              <li key={f.url}>
                <Button variant="secondary" size="sm" href={f.url} target="_blank" rel="noreferrer" data-testid="info-file" className="max-w-full bg-raised text-foreground">
                  {f.label}<ArrowUpRight aria-hidden className="size-3.5" />
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
