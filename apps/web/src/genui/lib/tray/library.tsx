"use client";
import { Button, Badge, MediaTile, Surface } from "@/ui";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { WorkspacePathContext } from "@/lib/auth/scoped-link";
import { appPath, isLoopbackHost, ItemsPageSchema, type MediaRef, type StashItem } from "@stash/schema";
import { createLibrary, defineComponent } from "@openuidev/react-lang";
import { Check } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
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
const time = (e: TrayEntry) => (e.createdAt ? Date.parse(e.createdAt) : NaN);
const newestFirst = (entries: readonly TrayEntry[]) => [...entries].sort((a, b) => (Number.isNaN(time(b)) ? -1 : Number.isNaN(time(a)) ? 1 : time(b) - time(a)));
export function groupByDay(entries: readonly TrayEntry[], now = new Date(), locale?: string): { label: string; entries: TrayEntry[] }[] {
  const sorted = newestFirst(entries);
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

const FIRST_SHOWN = 6;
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
  const title = entry.title || "Untitled save", failed = status && status !== "placing" && status !== "placed";
  return (
    <li data-testid="tray-row" data-unreviewed={entry.unreviewed ? "1" : "0"} className="grid min-w-0 content-start gap-1" onPointerEnter={() => hover?.(card)} onPointerLeave={() => hover?.(null)}>
      <div className="group relative">
        <MediaTile src={src} label={title}
          badge={entry.unreviewed && <Badge data-testid="tray-unreviewed" title="Rights not reviewed yet" className="absolute top-float left-float z-10">Unreviewed</Badge>}
          actions={<>
            {place && status !== "placed" && <Button data-testid="tray-place" variant="secondary" size="sm" disabled={status === "placing"} onClick={() => void onPlace()} aria-label={`Place ${title}`}>Place</Button>}
            <Button size="sm" variant="secondary" href={`/i/${encodeURIComponent(entry.id)}`} aria-label={`Open ${title}`}>Open</Button>
          </>} />
      </div>
      <p className="truncate text-sm text-white" title={title}>{title}</p>
      <p className="truncate text-xs text-muted-foreground">{[entry.site, entry.how].filter(Boolean).join(" · ")}</p>
      {status === "placed" && <p data-testid="tray-placed" role="status" className="flex items-center gap-1 text-xs text-muted-foreground"><Check className="size-4" aria-hidden />Placed</p>}
      {failed && <p role="alert" className="text-xs text-destructive">{status}</p>}
    </li>
  );
}

function ArrivalTrayPanel({ limit = TRAY_LIMIT }: { limit?: number }) {
  const [refresh, setRefresh] = useState(0), [all, setAll] = useState(false), [state, setState] = useState<Load>({ status: "loading" });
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
  // The button leaves once pressed, so focus moves on to the first save it revealed.
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => { if (all) panel.current?.querySelectorAll<HTMLElement>("[data-testid=tray-row]")[FIRST_SHOWN]?.querySelector<HTMLElement>("a[href]")?.focus(); }, [all]);
  const hidden = state.status === "ready" ? state.entries.length - FIRST_SHOWN : 0;
  const unreviewed = state.status === "ready" ? state.entries.filter((e) => e.unreviewed).length : 0;
  return (
    <Surface ref={panel} variant="raised" data-testid="arrival-tray" aria-busy={state.status === "loading"} className="grid gap-stack p-stack">
      <header className="grid gap-1">
        <PanelHead kind="Made by the agent" title="Recent saves" />
        <span className="text-xs text-muted-foreground" role="status">{state.status === "ready" && state.entries.length ? `${state.entries.length} from the browser${unreviewed ? ` · ${unreviewed} unreviewed` : ""}` : ""}</span>
      </header>
      {state.status === "loading" && <p className="text-xs text-muted-foreground">Loading saves…</p>}
      {state.status === "error" && <p role="alert" className="text-xs text-destructive">Recent saves did not load. <Button type="button" size="sm" variant="quiet" onClick={() => setRefresh((n) => n + 1)}>Try again</Button></p>}
      {state.status === "ready" && !state.entries.length && (
        <p className="text-xs text-muted-foreground">
          Nothing saved from the browser yet. Pair the Saver on <ScopedAnchor className="underline" href="/connect-extension">Connect extension</ScopedAnchor>.{" "}
          {!google && workspace === null && isLoopbackHost(window.location.hostname) && <ScopedAnchor className="connect-link inline-flex items-center underline" href="/connect-assistant">Connect an assistant</ScopedAnchor>}
        </p>
      )}
      {state.status === "ready" && groupByDay(all ? state.entries : newestFirst(state.entries).slice(0, FIRST_SHOWN)).map((g) => (
        <div key={g.label} className="grid gap-2">
          <h4 className={PANEL_RUBRIC}>{g.label}</h4>
          <ul aria-label={`Saved ${g.label}`} className="grid grid-cols-2 gap-stack">{g.entries.map((e) => <TrayRow key={e.id} entry={e} />)}</ul>
        </div>
      ))}
      {!all && hidden > 0 && <Button data-testid="tray-show-all" size="sm" variant="quiet" onClick={() => setAll(true)}>Show {hidden} more</Button>}
    </Surface>
  );
}

const ArrivalTray = defineComponent({ name: "ArrivalTray", description: "The recent saves from the browser extension, newest first, with their rights mark and Place.", props: z.object({}), component: () => <ArrivalTrayPanel /> });
const library = createLibrary({ id: trayLibraryId, components: [ArrivalTray] });
export default function TrayRenderer({ program }: { program: string }) { return <PanelRenderer library={library} program={program} />; }
