"use client";
import { ScopedAnchor, ScopedImg } from "@/lib/auth/scoped-tags";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { WorkspacePathContext } from "@/lib/auth/scoped-link";
import { appPath, isLoopbackHost } from "@stash/schema";
/**
 * The `tray` library v1: one `ArrivalTray` panel, the recent saves from the browser extension, newest first in day
 * groups. Each row shows the cover, the title, the site and how it was saved, an "Unreviewed" mark until someone
 * reviews its rights, and Place (through ResultCardActionsContext, like every result card) and Open.
 *
 * The tray takes no props: it lists `/api/items?sources=extension&sort=newest` and reads each item for its rights and
 * time (the list summary has neither). Titles and site names are data and render as text only.
 */
import { createLibrary, defineComponent, Renderer } from "@openuidev/react-lang";
import { usePanelErrors } from "@/genui/PanelBoundary";
import { ItemResponseSchema, ItemsPageSchema } from "@stash/schema";
import { Check } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import { z } from "zod";
import { ResultCardActionsContext } from "@/agent-ui/thread/actions";
import { coverSrc } from "@/agent-ui/thread/ResultCard";
import { PANEL_LABEL } from "../panel-ui";
import { groupByDay, trayEntry, type TrayEntry } from "./model";
import { TRAY_LIMIT, trayLibraryId } from "./source";

const rubric = "text-[10px] leading-3 font-medium tracking-[.08em] text-gray-500 uppercase";
const action = "inline-flex min-h-9 max-sm:min-h-11 items-center rounded-full px-3 text-xs font-medium";

type Load = { status: "loading" } | { status: "ready"; entries: TrayEntry[] } | { status: "error" };

/** Recent extension saves with their rights and times. */
export function useArrivals(limit = TRAY_LIMIT, refresh = 0): Load {
  const [state, setState] = useState<Load>({ status: "loading" });
  useEffect(() => {
    const c = new AbortController();
    (async () => {
      const res = await fetch(appPath(`/api/items?sources=extension&sort=newest&limit=${limit}`), { signal: c.signal });
      const page = res.ok ? ItemsPageSchema.safeParse(await res.json()) : null;
      if (!page?.success) throw new Error("list");
      const got = await Promise.all(
        page.data.items.map(async (s) => {
          try {
            const r = await fetch(appPath(`/api/items/${encodeURIComponent(s.id)}`), { signal: c.signal });
            const parsed = r.ok ? ItemResponseSchema.safeParse(await r.json()) : null;
            return parsed?.success ? trayEntry(parsed.data.item) : null;
          } catch {
            return null;
          }
        }),
      );
      const entries = got.filter((e): e is TrayEntry => !!e);
      // Saves exist but none could be read: that is a failed load (Try again), not an empty tray.
      if (got.length && !entries.length) throw new Error("items");
      if (!c.signal.aborted) setState({ status: "ready", entries });
    })().catch(() => {
      if (!c.signal.aborted) setState({ status: "error" });
    });
    return () => c.abort();
  }, [limit, refresh]);
  return state;
}

function TrayRow({ entry }: { entry: TrayEntry }) {
  const { place, hover } = useContext(ResultCardActionsContext);
  const [status, setStatus] = useState<"" | "placing" | "placed" | string>("");
  const src = coverSrc(entry.cover);
  const card = { itemId: entry.id, title: entry.title, cover: entry.cover };
  const onPlace = async () => {
    if (!place) return;
    setStatus("placing");
    try {
      await place(card);
      setStatus("placed");
    } catch (e) {
      setStatus(`Could not place: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  return (
    <li
      data-testid="tray-row"
      data-unreviewed={entry.unreviewed ? "1" : "0"}
      className="grid grid-cols-[48px_minmax(0,1fr)_auto] items-center gap-3 rounded-lg px-1.5 py-1.5 hover:bg-white/[.04] focus-within:bg-white/[.04]"
      onPointerEnter={() => hover?.(card)}
      onPointerLeave={() => hover?.(null)}
    >
      <span className="relative size-12 overflow-hidden rounded-md bg-gray-800 shadow-[inset_0_0_0_1px_rgb(255_255_255/.08)]">
        {src ? <ScopedImg src={src} alt="" draggable={false} className="size-full object-cover" /> : null}
      </span>
      <span className="flex min-w-0 flex-col gap-1">
        <span className="truncate text-sm leading-5 text-gray-100" title={entry.title}>
          {entry.title || "Untitled save"}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-xs leading-4 text-gray-500">
          {entry.unreviewed ? (
            <span data-testid="tray-unreviewed" title="Rights not reviewed yet" className="shrink-0 rounded-full border border-amber-400/30 bg-amber-400/10 px-1.5 text-[10px] leading-4 font-medium text-amber-200">
              Unreviewed
            </span>
          ) : null}
          <span className="truncate">{[entry.site, entry.how].filter(Boolean).join(" · ")}</span>
        </span>
        {status && status !== "placing" && status !== "placed" ? (
          <span role="alert" className="text-xs text-red-300">
            {status}
          </span>
        ) : null}
      </span>
      <span className="flex items-center gap-1">
        {place ? (
          // A quiet outlined action per row, not the panel primary; placed is a done state, not the same button
          // (review design/2y WARN 10).
          status === "placed" ? (
            <span data-testid="tray-placed" role="status" className={`${action} gap-1 text-gray-400`}>
              <Check className="size-3.5" aria-hidden />
              Placed
            </span>
          ) : (
            <button type="button" data-testid="tray-place" className={`${action} text-gray-100 shadow-[inset_0_0_0_1px_rgb(255_255_255/.14)] hover:bg-white/[.06] disabled:opacity-50`} disabled={status === "placing"} onClick={() => void onPlace()} aria-label={`Place ${entry.title || "save"}`}>
              Place
            </button>
          )
        ) : null}
        <ScopedAnchor className={`${action} text-gray-300 hover:bg-white/[.06]`} href={`/i/${encodeURIComponent(entry.id)}`} aria-label={`Open ${entry.title || "save"}`}>
          Open
        </ScopedAnchor>
      </span>
    </li>
  );
}

export function ArrivalTrayPanel({ limit = TRAY_LIMIT }: { limit?: number }) {
  const [refresh, setRefresh] = useState(0);
  const state = useArrivals(limit, refresh);
  const workspace = useContext(WorkspacePathContext);
  const google = useAgentCapabilities().authorityKey !== null;
  const unreviewed = state.status === "ready" ? state.entries.filter((e) => e.unreviewed).length : 0;
  return (
    <section data-testid="arrival-tray" aria-busy={state.status === "loading"} className="rounded-xl border border-gray-800 bg-gray-900 px-3 py-3 text-gray-200">
      <header className="mb-2 flex items-baseline justify-between gap-3">
        <h3 data-testid="genui-made-by" className={PANEL_LABEL}>
          Made by the agent · <span className="text-gray-200">Recent saves</span>
        </h3>
        <span className="text-xs text-gray-500" role="status">
          {state.status === "ready" ? (state.entries.length ? `${state.entries.length} from the browser${unreviewed ? ` · ${unreviewed} unreviewed` : ""}` : "") : ""}
        </span>
      </header>
      {state.status === "loading" ? <p className="text-xs text-muted-foreground">Loading saves…</p> : null}
      {state.status === "error" ? (
        <p className="text-xs text-muted-foreground">
          Recent saves did not load.{" "}
          <button type="button" className="underline max-sm:min-h-11" onClick={() => setRefresh((n) => n + 1)}>
            Try again
          </button>
        </p>
      ) : null}
      {state.status === "ready" && !state.entries.length ? (
        <p className="text-xs text-muted-foreground">
          Nothing saved from the browser yet. Pair the Saver on <ScopedAnchor className="underline" href="/connect-extension">Connect extension</ScopedAnchor>.{" "}
          {!google && workspace === null && isLoopbackHost(window.location.hostname) && (
            <ScopedAnchor className="connect-link inline-flex items-center underline" href="/connect-assistant">Connect an assistant</ScopedAnchor>
          )}
        </p>
      ) : null}
      {state.status === "ready"
        ? groupByDay(state.entries).map((g) => (
            <div key={g.label} className="mt-2 first:mt-0">
              <h4 className={`${rubric} mb-1 px-1.5`}>{g.label}</h4>
              <ul aria-label={`Saved ${g.label}`} className="flex flex-col">
                {g.entries.map((e) => (
                  <TrayRow key={e.id} entry={e} />
                ))}
              </ul>
            </div>
          ))
        : null}
    </section>
  );
}

const ArrivalTray = defineComponent({
  name: "ArrivalTray",
  description: "The recent saves from the browser extension, newest first, with their rights mark and Place.",
  props: z.object({}),
  component: function ArrivalTrayCard() {
    return <ArrivalTrayPanel />;
  },
});

const library = createLibrary({ id: trayLibraryId, components: [ArrivalTray] });

export default function TrayRenderer({ program }: { program: string }) {
  const onError = usePanelErrors();
  return <Renderer library={library} response={program} isStreaming={false} publishObservability={false} onError={onError} />;
}
