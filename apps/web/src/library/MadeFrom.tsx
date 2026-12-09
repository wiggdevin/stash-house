"use client";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
/**
 * "Made from" and "Files" sections of the info panel for a made item (integrator, phase 4): the library items the
 * make used (provenance.madeFrom, with their role) and the files the make wrote (item.links: DESIGN.md, tokens.css,
 * site preview). Titles load per source; a source that no longer resolves shows its id. Same row look as All boards.
 */
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ArrowUpRight } from "lucide-react";
import Link from "@/lib/auth/scoped-link";
import type { MadeFrom, StashItem } from "@stash/schema";
import { api, keys } from "./api-client";

const SOURCES_MAX = 24;
const ROLE: Record<MadeFrom["role"], string> = {
  background: "Background",
  component: "Component",
  font: "Font",
  palette: "Palette",
  reference: "Reference",
  recipe: "Recipe",
  media: "Media",
};

function SourceRow({ source }: { source: MadeFrom }) {
  const q = useQuery({ queryKey: keys.item(source.itemId), queryFn: ({ signal }) => api.item(source.itemId, signal), retry: false, staleTime: 60_000 });
  const title = q.data?.title ?? source.itemId;
  return (
    <li>
      <Link href={`/i/${encodeURIComponent(source.itemId)}`} data-testid="info-made-from" className="flex items-center gap-3 rounded-lg py-1.5 text-sm text-foreground hover:text-white">
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{ROLE[source.role]}</span>
      </Link>
    </li>
  );
}

export function MadeFromSections({ item }: { item: StashItem }) {
  const sources = item.provenance.madeFrom ?? [];
  // The count above is every source, so the rest must be reachable (audit 2026-12-09 #117).
  const [all, setAll] = useState(false);
  // Local files only: "/media/..." but never a protocol-relative "//host" or "/\host" link (audit 2026-12-09).
  const files = item.links.filter((l) => /^\/(?![\/\\])/.test(l.url));
  if (!sources.length && !files.length) return null;
  return (
    <>
      {sources.length ? (
        <section aria-labelledby="info-made-from">
          <h2 id="info-made-from" className="flex items-center gap-2 border-b border-gray-800 pb-3 text-sm text-white">
            Made from
            <span className="rounded-md bg-gray-800 px-1.5 text-xs text-muted-foreground">{sources.length}</span>
          </h2>
          <ul className="mt-2 space-y-1">
            {(all ? sources : sources.slice(0, SOURCES_MAX)).map((s) => (
              <SourceRow key={`${s.itemId}#${s.part ?? ""}#${s.role}`} source={s} />
            ))}
          </ul>
          {sources.length > SOURCES_MAX ? (
            <button type="button" data-testid="info-made-from-more" onClick={() => setAll((v) => !v)} className="mt-1 text-xs text-muted-foreground hover:text-white">
              {all ? "Show fewer" : `Show all ${sources.length}`}
            </button>
          ) : null}
        </section>
      ) : null}
      {files.length ? (
        <section aria-labelledby="info-files">
          <h2 id="info-files" className="border-b border-gray-800 pb-3 text-sm text-white">
            Files
          </h2>
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {files.map((f) => (
              <li key={f.url}>
                <ScopedAnchor href={f.url} target="_blank" rel="noreferrer" data-testid="info-file" className="inline-flex h-8 items-center gap-1 rounded-full bg-gray-900 px-3 text-xs text-foreground transition-colors duration-over hover:bg-gray-800">
                  {f.label}
                  <ArrowUpRight aria-hidden className="size-3.5" />
                </ScopedAnchor>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
