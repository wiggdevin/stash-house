"use client";
import { ArrowUpRight } from "lucide-react";
import { useRef, useState } from "react";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { Badge, Button, focusRing, Row } from "@/ui";
import { inspoApi, type ComponentAnswer } from "./client";

const STRUCTURE_QUERY: Record<string, string> = {
  "editorial-index": "editorial hero section", "full-bleed-gallery": "image gallery", "bento-grid": "bento grid", "split-hero": "saas hero section",
  "product-grid": "product grid", "scroll-story": "scroll animation section", "type-led-poster": "bold typography hero", "quiet-centred": "minimal hero section",
};
export const componentQueryFor = (structure: string) => STRUCTURE_QUERY[structure] ?? "hero section";
const LINKS_NOTE = {
  no_key: "21st.dev search is off on this server. Look it up there:", refused: "21st.dev refused the search. Look it up there:",
  unavailable: "21st.dev did not answer. Look it up there:", local_only: "Component search is only available on the Mac running Stash House. Look it up there:",
} as const;
type State = { status: "idle" } | { status: "busy" } | { status: "done"; answer: ComponentAnswer } | { status: "error"; message: string };

export function ComponentSearch({ initialQuery }: { initialQuery: string }) {
  const [q, setQ] = useState(initialQuery), [state, setState] = useState<State>({ status: "idle" }), busy = useRef(false);
  const submit = async () => {
    const query = q.trim();
    if (!query || busy.current) return;
    busy.current = true; setState({ status: "busy" });
    try { setState({ status: "done", answer: await inspoApi.components(query) }); }
    catch (e) { setState({ status: "error", message: e instanceof Error ? e.message : "The search failed." }); }
    finally { busy.current = false; }
  };
  const done = state.status === "done" ? state.answer : null;
  return (
    <section aria-label="Components on 21st.dev" data-testid="inspo-components" className="grid grid-cols-1 gap-2 border-t border-border pt-3">
      <h4 className="text-xs font-medium text-muted-foreground">Components · 21st.dev</h4>
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <input aria-label="Component to look for" data-testid="inspo-components-query" className={cn("min-h-control-sm min-w-0 flex-1 rounded-control border border-white/10 bg-field px-3 text-sm text-white max-sm:min-h-11 max-sm:text-base pointer-coarse:min-h-11", focusRing)} maxLength={80} value={q} onChange={(e) => setQ(e.target.value)} />
        <Button type="submit" size="sm" variant="secondary" data-testid="inspo-components-search" disabled={!q.trim() || state.status === "busy"} busy={state.status === "busy"}>Search</Button>
      </form>
      {state.status === "error" && <p role="alert" className="text-xs text-destructive">{state.message}</p>}
      {done?.mode === "links" && <p data-testid="inspo-components-links" className="text-xs text-muted-foreground">{LINKS_NOTE[done.reason]} <ScopedAnchor className="text-gray-200 underline underline-offset-2" href={done.home} target="_blank" rel="noopener noreferrer">21st.dev</ScopedAnchor> for “{done.query}”.</p>}
      {done?.mode === "results" && (
        <>
          {done.results.length ? (
            <ol data-testid="inspo-components-results" className="-mx-3 grid">
              {done.results.map((r) => (
                <li key={r.id}>
                  <Row data-testid="inspo-component" href={r.url} target="_blank" rel="noopener noreferrer" className="group focus-visible:-outline-offset-2">
                    <span className="grid min-w-0 flex-1"><span className="truncate text-sm text-white">{r.name}</span><span className="truncate text-xs text-muted-foreground">{[r.from, r.used].filter(Boolean).join(" · ")}</span></span>
                    {r.motion && <Badge>Motion</Badge>}
                    <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground group-hover:text-white" aria-hidden />
                  </Row>
                </li>
              ))}
            </ol>
          ) : <p className="text-xs text-muted-foreground">No components for “{done.query}”.</p>}
          <p className="text-xs text-muted-foreground">Check each component’s licence before using its code.</p>
        </>
      )}
    </section>
  );
}
