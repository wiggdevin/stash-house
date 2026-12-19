"use client";
import { ArrowUpRight, Loader2 } from "lucide-react";
import { useRef, useState } from "react";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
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
    <section aria-label="Components on 21st.dev" data-testid="inspo-components" className="grid gap-2 border-t border-gray-800 pt-3">
      <h4 className="text-[10px] leading-3 font-medium tracking-[.08em] text-gray-500 uppercase">Components · 21st.dev</h4>
      <form className="flex gap-1.5" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <input aria-label="Component to look for" data-testid="inspo-components-query" className="h-7 min-w-0 flex-1 rounded-full border border-gray-800 bg-gray-950 px-3 text-xs text-white placeholder:text-gray-500 max-sm:h-11" maxLength={80} value={q} onChange={(e) => setQ(e.target.value)} />
        <button type="submit" data-testid="inspo-components-search" className="inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-full bg-gray-800 px-3 text-xs text-white transition-colors duration-over hover:bg-gray-700 disabled:opacity-60 max-sm:h-11 max-sm:min-w-11" disabled={!q.trim() || state.status === "busy"}>{state.status === "busy" && <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />}Search</button>
      </form>
      {state.status === "error" && <p className="text-xs text-destructive">{state.message}</p>}
      {done?.mode === "links" && <p data-testid="inspo-components-links" className="text-xs text-muted-foreground">{LINKS_NOTE[done.reason]} <ScopedAnchor className="text-gray-200 underline underline-offset-2" href={done.home} target="_blank" rel="noopener noreferrer">21st.dev</ScopedAnchor> for “{done.query}”.</p>}
      {done?.mode === "results" && (
        <>
          {done.results.length ? (
            <ol data-testid="inspo-components-results" className="grid">
              {done.results.map((r) => (
                <li key={r.id} className="border-b border-gray-800 last:border-b-0">
                  <ScopedAnchor data-testid="inspo-component" href={r.url} target="_blank" rel="noopener noreferrer" className="group flex min-h-10 items-center gap-2 py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-[rgb(255_255_255/.32)] max-sm:min-h-11">
                    <span className="grid min-w-0 flex-1"><span className="truncate text-[13px] leading-4 text-white">{r.name}</span><span className="truncate text-[11px] leading-4 text-gray-400">{[r.from, r.used].filter(Boolean).join(" · ")}</span></span>
                    {r.motion && <span className="shrink-0 rounded-full border border-gray-700 px-1.5 text-[10px] leading-4 text-gray-300">Motion</span>}
                    <ArrowUpRight className="size-3.5 shrink-0 text-gray-500 transition-colors duration-over group-hover:text-white" aria-hidden />
                  </ScopedAnchor>
                </li>
              ))}
            </ol>
          ) : <p className="text-xs text-muted-foreground">No components for “{done.query}”.</p>}
          <p className="text-[11px] leading-4 text-gray-500">Links open 21st.dev. Check each component’s licence before using its code.</p>
        </>
      )}
    </section>
  );
}
