"use client";
/**
 * Publishes this canvas tab's current selection for the owner's live canvas MCP pairing (read only). Sends only the
 * canvas id, a per-mount tab id, an increasing sequence, the doc revision, the selected ids, the focus and visibility
 * flags and the viewport rectangle in canvas coordinates with the zoom (numbers only, rounded).
 *
 * Requests are of two kinds. Explicit ones (first sync, a real reconnect, a selection change, the slow retry after a
 * refusal) are always sent. Routine ones (a settled doc change or pan or zoom, a focus change, the heartbeat) are
 * dropped while the server refuses.
 * At most one request is queued and one settle timer runs; a queued request takes the newest selection and revision
 * when it goes out. Nothing is sent unless the doc is `synced` on the same connection generation as when the request
 * was made; `syncing` (an acknowledged local edit in flight) is online, not a reconnect, and defers the send.
 */
import { appPath } from "@stash/schema";
import { useEffect, useMemo, useRef, useState } from "react";
import * as Y from "yjs";
import { usePersonalReviews } from "@/agent-ui/review/connect";
import {
  LIVE_ACTION, LIVE_DOC_SETTLE_MS, LIVE_HEARTBEAT_MS, LIVE_NODE_ID, LIVE_RETRY_MS, LIVE_SELECTION_MAX, type LivePublish,
  type LiveViewport, liveViewport,
} from "@/contracts/live-canvas";
import type { SyncStatus } from "./useCanvasDoc";

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Deduped node ids, capped. `overflow` counts every distinct id not sent: the valid ids past the cap and the ids that
 * are not node ids, so a reader never takes a partly dropped selection for the whole one.
 */
function normalize(selected: readonly string[]): { ids: string[]; overflow: number } {
  const all = [...new Set(selected)];
  const unique = all.filter((id) => LIVE_NODE_ID.test(id));
  return { ids: unique.slice(0, LIVE_SELECTION_MAX), overflow: all.length - Math.min(unique.length, LIVE_SELECTION_MAX) };
}

/** The viewport rounded (2 decimals, zoom 4), or null when it is missing or would not pass the server's checks. */
function roundView(v: LiveViewport | undefined): LiveViewport | null {
  if (!v) return null;
  const r = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;
  const out = { x: r(v.x, 2), y: r(v.y, 2), width: r(v.width, 2), height: r(v.height, 2), zoom: r(v.zoom, 4) };
  return liveViewport.safeParse(out).success ? out : null;
}
const flagsNow = () => ({ focused: document.hasFocus(), visible: document.visibilityState === "visible" });

type Kind = "explicit" | "routine";
const merge = (a: Kind | null, b: Kind): Kind => (a === "explicit" || b === "explicit" ? "explicit" : "routine");

export function useLiveCanvas(
  canvasId: string, doc: Y.Doc | null, status: SyncStatus, selected: readonly string[], view?: LiveViewport,
): void {
  const enabled = usePersonalReviews();
  const [tabId] = useState(() => crypto.randomUUID());
  const selKey = JSON.stringify(normalize(selected));
  const selection = useMemo(() => JSON.parse(selKey) as { ids: string[]; overflow: number }, [selKey]);
  const viewKey = JSON.stringify(roundView(view));
  const viewport = useMemo(() => JSON.parse(viewKey) as LiveViewport | null, [viewKey]);
  /** The flags of the last publish, so a focus event that changes nothing sends nothing. */
  const sentFlags = useRef<string | null>(null);
  const [docTick, setDocTick] = useState(0);
  const seq = useRef(0);
  const revision = useRef<{ doc: Y.Doc; value: Promise<string> } | null>(null);
  const halted = useRef(false);
  const queued = useRef<Kind | null>(null);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const busy = useRef(false);
  const mounted = useRef(true);
  /** Moves on every change of online state, canvas or doc: a request from an older generation is never sent. */
  const generation = useRef(0);
  const online = enabled && doc !== null && (status === "synced" || status === "syncing");
  const now = useRef({ doc, status, online, canvasId, selection, viewport });
  now.current = { doc, status, online, canvasId, selection, viewport };

  // The revision is hashed once per doc state, not once per publish.
  useEffect(() => {
    if (!doc) return;
    const onUpdate = () => { revision.current = null; setDocTick((n) => n + 1); };
    doc.on("update", onUpdate);
    return () => doc.off("update", onUpdate);
  }, [doc]);

  const sendable = () => mounted.current && now.current.online && now.current.status === "synced";

  const send = useRef<() => Promise<void>>(async () => {});
  const flush = useRef<() => void>(() => {});
  const request = useRef<(kind: Kind, settle: boolean) => void>(() => {});

  flush.current = () => {
    if (settleTimer.current) { clearTimeout(settleTimer.current); settleTimer.current = null; }
    if (queued.current === "routine" && halted.current) queued.current = null;
    if (!queued.current || busy.current || !sendable()) return; // stays queued: sync return or the reply flushes it
    void send.current();
  };
  request.current = (kind, settle) => {
    if (kind === "routine" && halted.current) return;
    queued.current = merge(queued.current, kind);
    if (!settle) return flush.current();
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => flush.current(), LIVE_DOC_SETTLE_MS);
  };
  send.current = async () => {
    const kind = queued.current!, d = now.current.doc!, gen = generation.current;
    queued.current = null;
    busy.current = true;
    try {
      if (revision.current?.doc !== d) revision.current = { doc: d, value: sha256Hex(Y.encodeSnapshot(Y.snapshot(d))) };
      const pending = revision.current;
      const rev = await pending.value;
      // The digest may have outlived the mount, the connection or the doc state it hashed: ask again instead.
      if (gen !== generation.current || !sendable() || revision.current !== pending) { queued.current = merge(queued.current, kind); return; }
      const { canvasId: id, selection: sel, viewport: vp } = now.current;
      const flags = flagsNow();
      sentFlags.current = JSON.stringify(flags);
      const body: LivePublish = {
        action: LIVE_ACTION, canvasId: id, tabId, seq: ++seq.current, revision: rev,
        selectedIds: sel.ids, overflow: sel.overflow, ...flags, ...(vp ? { viewport: vp } : {}),
      };
      // This snapshot answers every request made so far: selection, viewport and flags are read just above, and a doc
      // change would have failed the revision check. Drop that work; only requests made after this point send again.
      queued.current = null;
      if (settleTimer.current) { clearTimeout(settleTimer.current); settleTimer.current = null; }
      const res = await fetch(appPath("/api/agent/connect"), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store",
      });
      halted.current = !res.ok;
    } catch {
      // A network failure is not a refusal: the next heartbeat tries again.
    } finally {
      busy.current = false;
      if (queued.current && !settleTimer.current) flush.current();
    }
  };

  // A new connection generation: first sync, a real reconnect, another canvas or doc. Explicit.
  useEffect(() => {
    generation.current++;
    if (online) request.current("explicit", false);
  }, [online, canvasId, doc]);
  const firstSelection = useRef(true);
  useEffect(() => {
    if (firstSelection.current) { firstSelection.current = false; return; }
    if (online) request.current("explicit", false);
  }, [selection]); // eslint-disable-line react-hooks/exhaustive-deps

  // A settled doc change is routine and never lifts a refusal.
  useEffect(() => {
    if (online && docTick > 0) request.current("routine", true);
  }, [docTick]); // eslint-disable-line react-hooks/exhaustive-deps
  // A pan or zoom settles like a doc change: one publish after the movement stops, not one per frame.
  const firstView = useRef(true);
  useEffect(() => {
    if (firstView.current) { firstView.current = false; return; }
    if (online) request.current("routine", true);
  }, [viewport]); // eslint-disable-line react-hooks/exhaustive-deps
  // Focus and visibility: publish only when the flags differ from the last publish.
  useEffect(() => {
    if (!online) return;
    const onChange = () => { if (JSON.stringify(flagsNow()) !== sentFlags.current) request.current("routine", true); };
    window.addEventListener("focus", onChange);
    window.addEventListener("blur", onChange);
    document.addEventListener("visibilitychange", onChange);
    return () => {
      window.removeEventListener("focus", onChange);
      window.removeEventListener("blur", onChange);
      document.removeEventListener("visibilitychange", onChange);
    };
  }, [online]);
  // Back to synced after an acknowledged edit: a request that waited goes out once things settle.
  useEffect(() => {
    if (online && status === "synced" && queued.current) {
      if (settleTimer.current) clearTimeout(settleTimer.current);
      settleTimer.current = setTimeout(() => flush.current(), LIVE_DOC_SETTLE_MS);
    }
  }, [online, status]);

  useEffect(() => {
    if (!online) return;
    const beat = setInterval(() => request.current("routine", false), LIVE_HEARTBEAT_MS);
    // A refused tab retries rarely, so a pairing made later is picked up without a reselect.
    const retry = setInterval(() => { if (halted.current) request.current("explicit", false); }, LIVE_RETRY_MS);
    return () => { clearInterval(beat); clearInterval(retry); };
  }, [online]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current++;
      if (settleTimer.current) clearTimeout(settleTimer.current);
    };
  }, []);
}
