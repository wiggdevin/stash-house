"use client";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { PreviewImg } from "@/lib/preview-img";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { WorkspacePathContext } from "@/lib/auth/scoped-link";
import { appPath, isLoopbackHost, ItemsPageSchema, type MediaRef, type StashItem } from "@stash/schema";
import { createLibrary, defineComponent } from "@openuidev/react-lang";
import { Check } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import { z } from "zod";
import { ResultCardActionsContext } from "@/agent-ui/thread/actions";
import { coverSrc } from "@/agent-ui/thread/ResultCard";
import { fetchLibraryItem, PANEL_RUBRIC, PanelHead, PanelRenderer } from "../panel-ui";
import { TRAY_LIMIT, trayLibraryId } from "./source";

export interface TrayEntry { id: string; title: string; cover: MediaRef | null; createdAt: string | null; unreviewed: boolean; site: string; how: string; }
const HOW: Record<string, string> = { menu: "Right-click", panel: "Saver panel", hover: "Hover", "capture-visible": "Visible area", "capture-full": "Full page", "capture-region": "Region" };

export function trayEntry(item: StashItem): TrayEntry {
  const meta: { method?: unknown; pageUrl?: unknown } = item.provenance.sourceMeta ?? {};
  const page = typeof meta.pageUrl === "string" ? meta.pageUrl : item.provenance.sourceUrl;
  let site = "";
  try { if (page) site = new URL(page).hostname.replace(/^www\./, ""); } catch {}
  return { id: item.id, title: item.title, cover: item.cover?.media ?? null, createdAt: item.createdAt, unreviewed: item.rights.basis === "unreviewed", site, how: typeof meta.method === "string" ? (HOW[meta.method] ?? "") : "" };
}

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
export function groupByDay(entries: readonly TrayEntry[], now = new Date(), locale?: string): { label: string; entries: TrayEntry[] }[] {
  const time = (e: TrayEntry) => (e.createdAt ? Date.parse(e.createdAt) : NaN);
  const sorted = [...entries].sort((a, b) => (Number.isNaN(time(b)) ? -1 : Number.isNaN(time(a)) ? 1 : time(b) - time(a)));
  const today = dayKey(now), yesterday = dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  const fmt = new Intl.DateTimeFormat(locale, { weekday: "short", month: "short", day: "numeric" });
  const groups: { label: string; entries: TrayEntry[] }[] = [];
  for (const e of sorted) {
    const t = time(e);
    const label = Number.isNaN(t) ? "Earlier" : dayKey(new Date(t)) === today ? "Today" : dayKey(new Date(t)) === yesterday ? "Yesterday" : fmt.format(new Date(t));
    if (groups.at(-1)?.label === label) groups.at(-1)!.entries.push(e); else groups.push({ label, entries: [e] });
  }
  return groups;
}

const ACTION = "inline-flex min-h-9 max-sm:min-h-11 items-center rounded-full px-3 text-xs font-medium";
type Load = { status: "loading" } | { status: "ready"; entries: TrayEntry[] } | { status: "error" };

function TrayRow({ entry }: { entry: TrayEntry }) {
  const { place, hover } = useContext(ResultCardActionsContext), [status, setStatus] = useState("");
  const src = coverSrc(entry.cover), card = { itemId: entry.id, title: entry.title, cover: entry.cover };
  const onPlace = async () => {
    if (!place) return;
    setStatus("placing");
    try { await place(card); setStatus("placed"); }
    catch (e) { setStatus(`Could not place: ${e instanceof Error ? e.message : String(e)}`); }
  };
  return (
    <li data-testid="tray-row" data-unreviewed={entry.unreviewed ? "1" : "0"} className="grid grid-cols-[48px_minmax(0,1fr)_auto] items-center gap-3 rounded-lg px-1.5 py-1.5 hover:bg-white/[.04] focus-within:bg-white/[.04]" onPointerEnter={() => hover?.(card)} onPointerLeave={() => hover?.(null)}>
      <span className="relative size-12 overflow-hidden rounded-md bg-gray-800 shadow-[inset_0_0_0_1px_rgb(255_255_255/.08)]">{src && <PreviewImg src={src} sizes="48px" fallbackWidth={160} alt="" loading="lazy" decoding="async" draggable={false} className="size-full object-cover" />}</span>
      <span className="flex min-w-0 flex-col gap-1">
        <span className="truncate text-sm leading-5 text-gray-100" title={entry.title}>{entry.title || "Untitled save"}</span>
        <span className="flex min-w-0 items-center gap-1.5 text-xs leading-4 text-gray-500">
          {entry.unreviewed && <span data-testid="tray-unreviewed" title="Rights not reviewed yet" className="shrink-0 rounded-full border border-amber-400/30 bg-amber-400/10 px-1.5 text-[10px] leading-4 font-medium text-amber-200">Unreviewed</span>}
          <span className="truncate">{[entry.site, entry.how].filter(Boolean).join(" · ")}</span>
        </span>
        {status && status !== "placing" && status !== "placed" && <span role="alert" className="text-xs text-red-300">{status}</span>}
      </span>
      <span className="flex items-center gap-1">
        {place && (status === "placed" ? <span data-testid="tray-placed" role="status" className={`${ACTION} gap-1 text-gray-400`}><Check className="size-3.5" aria-hidden />Placed</span>
          : <button type="button" data-testid="tray-place" className={`${ACTION} text-gray-100 shadow-[inset_0_0_0_1px_rgb(255_255_255/.14)] hover:bg-white/[.06] disabled:opacity-50`} disabled={status === "placing"} onClick={() => void onPlace()} aria-label={`Place ${entry.title || "save"}`}>Place</button>)}
        <ScopedAnchor className={`${ACTION} text-gray-300 hover:bg-white/[.06]`} href={`/i/${encodeURIComponent(entry.id)}`} aria-label={`Open ${entry.title || "save"}`}>Open</ScopedAnchor>
      </span>
    </li>
  );
}

function ArrivalTrayPanel({ limit = TRAY_LIMIT }: { limit?: number }) {
  const [refresh, setRefresh] = useState(0), [state, setState] = useState<Load>({ status: "loading" });
  const workspace = useContext(WorkspacePathContext), google = useAgentCapabilities().authorityKey !== null;
  useEffect(() => {
    const c = new AbortController();
    (async () => {
      const res = await fetch(appPath(`/api/items?sources=extension&sort=newest&limit=${limit}`), { signal: c.signal });
      const page = res.ok ? ItemsPageSchema.safeParse(await res.json()) : null;
      if (!page?.success) throw new Error("list");
      const got = await Promise.all(page.data.items.map(async (s) => { const item = await fetchLibraryItem(s.id, c.signal); return item ? trayEntry(item) : null; }));
      const entries = got.filter((e): e is TrayEntry => !!e);
      if (got.length && !entries.length) throw new Error("items");
      if (!c.signal.aborted) setState({ status: "ready", entries });
    })().catch(() => { if (!c.signal.aborted) setState({ status: "error" }); });
    return () => c.abort();
  }, [limit, refresh]);
  const unreviewed = state.status === "ready" ? state.entries.filter((e) => e.unreviewed).length : 0;
  return (
    <section data-testid="arrival-tray" aria-busy={state.status === "loading"} className="rounded-xl border border-gray-800 bg-gray-900 px-3 py-3 text-gray-200">
      <header className="mb-2 flex items-baseline justify-between gap-3">
        <PanelHead kind="Made by the agent" title="Recent saves" />
        <span className="text-xs text-gray-500" role="status">{state.status === "ready" && state.entries.length ? `${state.entries.length} from the browser${unreviewed ? ` · ${unreviewed} unreviewed` : ""}` : ""}</span>
      </header>
      {state.status === "loading" && <p className="text-xs text-muted-foreground">Loading saves…</p>}
      {state.status === "error" && <p className="text-xs text-muted-foreground">Recent saves did not load. <button type="button" className="underline max-sm:min-h-11" onClick={() => setRefresh((n) => n + 1)}>Try again</button></p>}
      {state.status === "ready" && !state.entries.length && (
        <p className="text-xs text-muted-foreground">
          Nothing saved from the browser yet. Pair the Saver on <ScopedAnchor className="underline" href="/connect-extension">Connect extension</ScopedAnchor>.{" "}
          {!google && workspace === null && isLoopbackHost(window.location.hostname) && <ScopedAnchor className="connect-link inline-flex items-center underline" href="/connect-assistant">Connect an assistant</ScopedAnchor>}
        </p>
      )}
      {state.status === "ready" && groupByDay(state.entries).map((g) => (
        <div key={g.label} className="mt-2 first:mt-0">
          <h4 className={`${PANEL_RUBRIC} mb-1 px-1.5`}>{g.label}</h4>
          <ul aria-label={`Saved ${g.label}`} className="flex flex-col">{g.entries.map((e) => <TrayRow key={e.id} entry={e} />)}</ul>
        </div>
      ))}
    </section>
  );
}

const ArrivalTray = defineComponent({ name: "ArrivalTray", description: "The recent saves from the browser extension, newest first, with their rights mark and Place.", props: z.object({}), component: () => <ArrivalTrayPanel /> });
const library = createLibrary({ id: trayLibraryId, components: [ArrivalTray] });
export default function TrayRenderer({ program }: { program: string }) { return <PanelRenderer library={library} program={program} />; }
