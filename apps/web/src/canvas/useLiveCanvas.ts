"use client";
import { appPath } from "@stash/schema";
import { useEffect, useMemo, useRef, useState } from "react";
import * as Y from "yjs";
import { usePersonalReviews } from "@/agent-ui/review/connect";
import {
  LIVE_ACTION, LIVE_DOC_SETTLE_MS, LIVE_HEARTBEAT_MS, LIVE_NODE_ID, LIVE_RETRY_MS, LIVE_SELECTION_MAX,
  type LivePublish, type LiveViewport, liveViewport,
} from "@/contracts/live-canvas";
import type { SyncStatus } from "./useCanvasDoc";

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function normalize(selected: readonly string[]): { ids: string[]; overflow: number } {
  const all = [...new Set(selected)];
  const unique = all.filter((id) => LIVE_NODE_ID.test(id));
  return { ids: unique.slice(0, LIVE_SELECTION_MAX), overflow: all.length - Math.min(unique.length, LIVE_SELECTION_MAX) };
}

function roundView(v: LiveViewport | undefined): LiveViewport | null {
  if (!v) return null;
  const r = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;
  const out = { x: r(v.x, 2), y: r(v.y, 2), width: r(v.width, 2), height: r(v.height, 2), zoom: r(v.zoom, 4) };
  return liveViewport.safeParse(out).success ? out : null;
}

const flagsNow = () => ({ focused: document.hasFocus(), visible: document.visibilityState === "visible" });
type Kind = "explicit" | "routine";
const merge = (a: Kind | null, b: Kind): Kind => (a === "explicit" || b === "explicit" ? "explicit" : "routine");

export function useLiveCanvas(canvasId: string, doc: Y.Doc | null, status: SyncStatus, selected: readonly string[], view?: LiveViewport): void {
  const enabled = usePersonalReviews();
  const [tabId] = useState(() => crypto.randomUUID());
  const selKey = JSON.stringify(normalize(selected));
  const selection = useMemo(() => JSON.parse(selKey) as { ids: string[]; overflow: number }, [selKey]);
  const viewKey = JSON.stringify(roundView(view));
  const viewport = useMemo(() => JSON.parse(viewKey) as LiveViewport | null, [viewKey]);
  const [docTick, setDocTick] = useState(0);
  const state = useRef({
    sentFlags: null as string | null, seq: 0, revision: null as { doc: Y.Doc; value: Promise<string> } | null,
    halted: false, queued: null as Kind | null, settleTimer: null as ReturnType<typeof setTimeout> | null,
    busy: false, mounted: true, generation: 0, firstSel: true, firstView: true,
  });
  const online = enabled && doc !== null && (status === "synced" || status === "syncing");
  const now = useRef({ doc, status, online, canvasId, selection, viewport });
  now.current = { doc, status, online, canvasId, selection, viewport };

  useEffect(() => {
    if (!doc) return;
    const onUpdate = () => { state.current.revision = null; setDocTick((n) => n + 1); };
    doc.on("update", onUpdate);
    return () => doc.off("update", onUpdate);
  }, [doc]);

  const clearTimer = () => {
    if (state.current.settleTimer) { clearTimeout(state.current.settleTimer); state.current.settleTimer = null; }
  };
  const sendable = () => state.current.mounted && now.current.online && now.current.status === "synced";

  const ops = useRef({ flush: () => {}, request: (_kind: Kind, _settle: boolean) => {} });
  const send = async () => {
    const s = state.current, kind = s.queued!, d = now.current.doc!, gen = s.generation;
    s.queued = null;
    s.busy = true;
    try {
      if (s.revision?.doc !== d) s.revision = { doc: d, value: sha256Hex(Y.encodeSnapshot(Y.snapshot(d))) };
      const pending = s.revision, rev = await pending.value;
      if (gen !== s.generation || !sendable() || s.revision !== pending) { s.queued = merge(s.queued, kind); return; }
      const { canvasId: id, selection: sel, viewport: vp } = now.current;
      const flags = flagsNow();
      s.sentFlags = JSON.stringify(flags);
      const body: LivePublish = {
        action: LIVE_ACTION, canvasId: id, tabId, seq: ++s.seq, revision: rev,
        selectedIds: sel.ids, overflow: sel.overflow, ...flags, ...(vp ? { viewport: vp } : {}),
      };
      s.queued = null;
      clearTimer();
      const res = await fetch(appPath("/api/agent/connect"), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store",
      });
      s.halted = !res.ok;
    } catch {
      // Next heartbeat retries transient network failures.
    } finally {
      s.busy = false;
      if (s.queued && !s.settleTimer) ops.current.flush();
    }
  };
  ops.current = {
    flush: () => {
      const s = state.current;
      clearTimer();
      if (s.queued === "routine" && s.halted) s.queued = null;
      if (!s.queued || s.busy || !sendable()) return;
      void send();
    },
    request: (kind, settle) => {
      const s = state.current;
      if (kind === "routine" && s.halted) return;
      s.queued = merge(s.queued, kind);
      if (!settle) return ops.current.flush();
      clearTimer();
      s.settleTimer = setTimeout(() => ops.current.flush(), LIVE_DOC_SETTLE_MS);
    },
  };

  useEffect(() => {
    state.current.generation++;
    if (online) ops.current.request("explicit", false);
  }, [online, canvasId, doc]);
  useEffect(() => {
    if (state.current.firstSel) { state.current.firstSel = false; return; }
    if (online) ops.current.request("explicit", false);
  }, [selection]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (online && docTick > 0) ops.current.request("routine", true); }, [docTick]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (state.current.firstView) { state.current.firstView = false; return; }
    if (online) ops.current.request("routine", true);
  }, [viewport]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!online) return;
    const onChange = () => { if (JSON.stringify(flagsNow()) !== state.current.sentFlags) ops.current.request("routine", true); };
    const beat = setInterval(() => ops.current.request("routine", false), LIVE_HEARTBEAT_MS);
    const retry = setInterval(() => { if (state.current.halted) ops.current.request("explicit", false); }, LIVE_RETRY_MS);
    window.addEventListener("focus", onChange);
    window.addEventListener("blur", onChange);
    document.addEventListener("visibilitychange", onChange);
    return () => {
      clearInterval(beat);
      clearInterval(retry);
      window.removeEventListener("focus", onChange);
      window.removeEventListener("blur", onChange);
      document.removeEventListener("visibilitychange", onChange);
    };
  }, [online]);
  useEffect(() => {
    if (online && status === "synced" && state.current.queued) {
      clearTimer();
      state.current.settleTimer = setTimeout(() => ops.current.flush(), LIVE_DOC_SETTLE_MS);
    }
  }, [online, status]);
  useEffect(() => {
    state.current.mounted = true;
    return () => { state.current.mounted = false; state.current.generation++; clearTimer(); };
  }, []);
}
