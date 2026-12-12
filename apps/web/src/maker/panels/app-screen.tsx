"use client";
import { ItemDrop } from "@/maker-canvas/ItemDrop";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { appPath } from "@stash/schema";
/**
 * Side panel for an app screen frame (owner: A1; make-types spec section 3). The flow reads as one thing: a map of
 * every screen (current ringed), then for the selected screen its link, its states and its references. One primary
 * action: Play flow. Export flow sheet is secondary. Every edit runs an app intent with origin local-user, so one undo
 * step each. Keyed by make, so moving between screens of one flow keeps the panel.
 */
import { LOCAL, setFrameMake } from "@stash/doc";
import { mediaUrl, type MediaRef } from "@stash/schema";
import { Play } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { BrokenLinks, FlowMap, LinkPicker, ReferenceShortlist, ScreenStates, SECONDARY, type RefItem } from "@/genui/lib/app/parts";
import { PANEL_BUTTON } from "@/genui/lib/panel-ui";
import { cn } from "@/lib/cn";
import { Group, Notes, PanelShell } from "../brand/ui";
import { splitStateName, type AppState } from "../app/flow";
import { appIntents, type AppIntentCtx } from "../app/intents";
import { useFlow } from "../app/use-flow";
import { makeActionsApi } from "../make-actions-api";
import { addPick, usePicks } from "../picks";
import type { MakerPanel, MakerPanelProps } from "../types";
import { FootBar } from "@/maker-canvas/panel-slot";

type Props = MakerPanelProps;
type Status = { text: string; url?: string; error?: boolean } | null;

async function postFlowSheet(makeId: string, format: "png" | "pdf", scale: 1 | 2): Promise<{ status: string; url: string }> {
  const res = await fetch(appPath(`/api/makes/${encodeURIComponent(makeId)}/app/flow-sheet`), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ format, scale }),
  });
  const json: unknown = await res.json().catch(() => null);
  const o = (json && typeof json === "object" ? json : {}) as {
    error?: unknown;
    url?: unknown;
  };
  if (!res.ok) throw new Error(typeof o.error === "string" ? o.error.slice(0, 300) : `The flow sheet did not export (HTTP ${res.status}).`);
  if (typeof o.url !== "string") throw new Error("The flow sheet did not export.");
  return { status: `Flow sheet ready (${format.toUpperCase()})`, url: o.url };
}

/** The make every screen carries. A screen without one gets it once (the route is idempotent). */
function useFlowMake(canvasId: string, doc: MakerPanelProps["doc"], frame: MakerPanelProps["frame"]) {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (frame.makeId) return;
    let live = true;
    makeActionsApi
      .ensure(canvasId, frame)
      .then((make) => {
        if (live) setFrameMake(doc, frame.id, make.id, LOCAL);
      })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : "This flow could not start."));
    return () => {
      live = false;
    };
  }, [canvasId, doc, frame]);
  return { makeId: frame.makeId ?? null, error };
}

/** Library data for the tray picks (kind, title, cover) so a pick can be placed as a card. */
function usePickItems(ids: readonly string[]): ReadonlyMap<string, RefItem> {
  const [items, setItems] = useState<ReadonlyMap<string, RefItem>>(new Map());
  const key = ids.join(",");
  useEffect(() => {
    const c = new AbortController();
    const want = key ? key.split(",") : [];
    Promise.all(
      want.map(async (id): Promise<RefItem | null> => {
        const r = await fetch(appPath(`/api/items/${encodeURIComponent(id)}`), {
          signal: c.signal,
        }).catch(() => null);
        const j = (await r?.json().catch(() => null)) as {
          item?: {
            id: string;
            kind: string;
            title?: string;
            cover?: {
              media?: MediaRef;
              width?: number;
              height?: number;
            } | null;
          };
        } | null;
        const it = j?.item;
        if (!it) return null;
        const media = it.cover?.media;
        return {
          id: it.id,
          kind: it.kind,
          title: it.title ?? "",
          cover: media && media.root !== "remote" ? mediaUrl(media) : null,
          width: it.cover?.width ?? null,
          height: it.cover?.height ?? null,
        };
      }),
    ).then((all) => {
      if (!c.signal.aborted) setItems(new Map(all.filter((x): x is RefItem => !!x).map((x) => [x.id, x])));
    });
    return () => c.abort();
  }, [key]);
  return items;
}

function Flow({ canvasId, doc, frame, selectedNodeIds, focusNodes, makeId }: Props & { makeId: string }) {
  const flow = useFlow(doc, makeId);
  const picks = usePicks(canvasId);
  const items = usePickItems(useMemo(() => picks.map((p) => p.itemId), [picks]));
  const [status, setStatus] = useState<Status>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const screen = flow.screens.find((s) => s.id === frame.id) ?? frame;
  const kids = flow.kids.get(screen.id) ?? [];
  const node = selectedNodeIds.length === 1 ? (kids.find((n) => n.id === selectedNodeIds[0]) ?? null) : null;
  const outLinks = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of flow.links) m.set(l.fromFrameId, (m.get(l.fromFrameId) ?? 0) + 1);
    return m;
  }, [flow.links]);
  const base = splitStateName(screen.name).base;
  const have = new Set<AppState>(
    flow.screens
      .map((s) => splitStateName(s.name))
      .filter((s) => s.base === base && s.state)
      .map((s) => s.state!),
  );

  const ctx: AppIntentCtx = {
    doc,
    canvasId,
    makeId,
    focus: focusNodes ? (ids) => focusNodes(ids) : undefined,
    exportFlow: async (format, scale) => {
      const r = await postFlowSheet(makeId, format, scale);
      setStatus({ text: r.status, url: r.url });
      return r.status;
    },
  };
  const report = (r: { ok: true; status: string } | { ok: false; reason: string }) => setStatus(r.ok ? { text: r.status } : { text: r.reason, error: true });

  const clearBroken = () => {
    let cleared = 0;
    const blocked: string[] = [];
    doc.transact(() => {
      for (const link of flow.broken) {
        if (appIntents["app.link"]({ nodeId: link.nodeId, toFrameId: null }, ctx).ok) cleared++;
        else {
          const source = flow.screens.find((frame) => frame.id === link.frameId);
          const layer = flow.kids.get(link.frameId)?.find((node) => node.id === link.nodeId);
          blocked.push(source?.locked ? `“${source.name}”` : `“${layer?.name || "Layer"}” on “${source?.name || "Screen"}”`);
        }
      }
    }, LOCAL);
    const unlock = blocked.length ? ` Unlock ${[...new Set(blocked)].join(", ")} to clear the remaining ${blocked.length === 1 ? "link" : "links"}.` : "";
    setStatus({
      text: `Cleared ${cleared} broken ${cleared === 1 ? "link" : "links"}.${unlock}`,
      error: blocked.length > 0,
    });
  };

  const exportFlow = async (format: "png" | "pdf") => {
    setBusy(format);
    setStatus({ text: "Rendering the flow sheet…" });
    const r = await appIntents["app.exportFlow"]({ format, scale: 1 }, ctx);
    if (!r.ok) setStatus({ text: r.reason, error: true });
    setBusy(null);
  };

  const n = flow.screens.length;
  return (
    <div data-testid="app-flow" data-screens={n}>
      <Group label={`Flow · ${n} ${n === 1 ? "screen" : "screens"} · ${flow.links.length} ${flow.links.length === 1 ? "link" : "links"}`}>
        <FlowMap screens={flow.screens} kids={flow.kids} current={screen.id} links={outLinks} onFocus={focusNodes ? (id) => report(appIntents["app.focusScreen"]({ frameId: id }, ctx)) : undefined} />
        <BrokenLinks count={flow.broken.length} onClear={clearBroken} />
      </Group>
      <Group label="Link">
        <LinkPicker node={node} screens={flow.screens} from={screen} onLink={(to) => node && report(appIntents["app.link"]({ nodeId: node.id, toFrameId: to }, ctx))} />
      </Group>
      <Group label={`States of ${base}`}>
        <ScreenStates have={have} disabled={!!screen.locked} onAdd={(state) => report(appIntents["app.addState"]({ frameId: screen.id, state }, ctx))} />
      </Group>
      <ItemDrop label="Screen references" onItems={(refs) => {
        for (const item of refs) addPick(canvasId, { itemId: item.id, part: null, role: "component" });
      }}>
        <Group label="References">
          <ReferenceShortlist
            picks={picks.slice(-6)}
            items={items}
            busy={busy}
            onPlace={(item) => {
              setBusy(item.id);
              report(appIntents["app.placeReference"]({ frameId: screen.id, item }, ctx));
              setBusy(null);
            }}
          />
        </Group>
      </ItemDrop>
      <FootBar doc={doc} inPlace="sticky -bottom-4 -mx-4 -mb-4" className="flex flex-wrap items-center gap-2 border-t border-white/[.06] bg-[#151515] px-4 pt-3 pb-4">
        <button type="button" data-testid="app-play" className={cn(PANEL_BUTTON, "inline-flex items-center gap-1.5")} disabled={!n} onClick={() => report(appIntents["app.play"]({}, ctx))}>
          <Play aria-hidden className="size-3.5" fill="currentColor" /> Play flow
        </button>
        <button type="button" data-testid="app-export" aria-busy={busy === "png" || undefined} disabled={busy === "png" || busy === "pdf"} className={SECONDARY} onClick={() => void exportFlow("png")}>
          {busy === "png" ? "Exporting…" : "Export flow sheet"}
        </button>
        <button
          type="button"
          data-testid="app-export-pdf"
          aria-label="Export flow sheet as PDF"
          disabled={busy === "png" || busy === "pdf"}
          className={SECONDARY}
          onClick={() => void exportFlow("pdf")}
        >
          {busy === "pdf" ? "…" : "PDF"}
        </button>
        <div aria-live="polite" data-testid="app-status" className={cn("w-full min-h-[18px] text-[13px] leading-[18px]", status?.error ? "text-[#fca5a5]" : "text-[#a3a3a3]")}>
          {status?.text}
          {status?.url ? (
            <>
              {" · "}
              <ScopedAnchor href={status.url} target="_blank" rel="noreferrer" data-testid="app-sheet-link" className="text-[#fdfdfd] inline-flex items-center underline underline-offset-2 max-sm:min-h-11 pointer-coarse:min-h-11 max-sm:px-2 pointer-coarse:px-2">
                Open
              </ScopedAnchor>
            </>
          ) : null}
        </div>
      </FootBar>
    </div>
  );
}

function AppScreenPanel(props: Props) {
  const [collapsed, setCollapsed] = useState(false);
  const { makeId, error } = useFlowMake(props.canvasId, props.doc, props.frame);
  return (
    <PanelShell testId="maker-panel-app-screen" title="App screens" subtitle={props.frame.name || undefined} collapsed={collapsed} onCollapsedChange={setCollapsed}>
      {makeId ? <Flow {...props} makeId={makeId} /> : <Notes testId={error ? "app-error" : "app-starting"} notes={[error ?? "Starting the flow…"]} tone={error ? "error" : "muted"} />}
    </PanelShell>
  );
}

/** Keyed by make, so moving between screens of one flow keeps the panel. */
export const Panel: MakerPanel = (props) => <AppScreenPanel key={props.frame.makeId ?? props.frame.id} {...props} />;
