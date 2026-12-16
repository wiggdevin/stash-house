"use client";
/**
 * Shared internals of the library-side canvas writers (placeOnCanvas, startCanvasWithPicks, addPicksToCanvas): the
 * workspace and mode of this page, one deadline with page-change abort, one granted sync room, and the wait until the
 * server has every local write. Each error message starts with the caller's `label`, so callers keep their own words.
 */
import { appPath } from "@stash/schema";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { canvasDocName, createCanvasDoc } from "@stash/doc";
import type * as Y from "yjs";
import { fetchCanvasGrant } from "./sync-grant";

/** One call's workspace, deadline and abort. `current()` throws once the page left this workspace or the call ended. */
export interface CanvasCallGuard {
  base: string;
  workspaceId: string;
  mode: "open" | "google";
  abort: AbortController;
  /** Milliseconds left before the one deadline of the call. */
  left(): number;
  current(): void;
  /** Abort and remove the page listeners. Call once, in a finally. */
  dispose(): void;
}

/** The workspace and mode of this page, from its app path ("/" = open mode, "/w/<id>/" = google). */
export function pageWorkspace(): { base: string; workspaceId: string; mode: "open" | "google" } {
  const base = appPath("/");
  return base === "/" ? { base, workspaceId: "personal", mode: "open" } : { base, workspaceId: base.slice(3), mode: "google" };
}

export function startCanvasCall(timeoutMs: number): CanvasCallGuard {
  const { base, workspaceId, mode } = pageWorkspace();
  const deadline = Date.now() + timeoutMs;
  const abort = new AbortController();
  const cancel = () => abort.abort();
  const onHistory = () => {
    if (appPath("/") !== base) cancel();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", cancel);
    window.addEventListener("popstate", onHistory);
  }
  return {
    base,
    workspaceId,
    mode,
    abort,
    left: () => Math.max(0, deadline - Date.now()),
    current: () => {
      if (abort.signal.aborted || appPath("/") !== base) throw new Error("Canvas workspace changed");
    },
    dispose: () => {
      abort.abort();
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", cancel);
        window.removeEventListener("popstate", onHistory);
      }
    },
  };
}

export class CanvasRoomRefused extends Error {}

/** An open, synced room. `close()` destroys the provider and the doc. */
export interface CanvasRoom {
  doc: Y.Doc;
  provider: HocuspocusProvider;
  close(): void;
}

/**
 * Join the granted room of `canvasId` and wait for the server state. Rejects with CanvasRoomRefused when the server
 * refuses the canvas, and with "<label>: the sync server did not answer" past the deadline.
 */
export async function openCanvasRoom(url: string, canvasId: string, guard: CanvasCallGuard, label: string): Promise<CanvasRoom> {
  const doc = createCanvasDoc();
  let provider: HocuspocusProvider | null = null;
  const close = () => {
    (provider as HocuspocusProvider | null)?.destroy();
    doc.destroy();
  };
  try {
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        provider = new HocuspocusProvider({
          url,
          name: canvasDocName(guard.workspaceId, canvasId),
          document: doc,
          token: async () => {
            guard.current();
            const token = await fetchCanvasGrant(canvasId, guard.workspaceId, guard.mode, guard.abort.signal);
            guard.current();
            return token;
          },
          onSynced: ({ state }) => {
            if (state) resolve();
          },
          onAuthenticationFailed: () => reject(new CanvasRoomRefused(`${label}: the sync server refused the canvas`)),
        });
      }),
      guard.left(),
      `${label}: the sync server did not answer`,
      guard.abort,
    );
  } catch (e) {
    close();
    throw e;
  }
  return { doc, provider: provider as unknown as HocuspocusProvider, close };
}

/** Resolve once the server has every local write of the room; reject when the connection closes or the deadline passes. */
export async function waitForAck(room: CanvasRoom, guard: CanvasCallGuard, label: string): Promise<void> {
  const p = room.provider;
  let check = () => {},
    closed = () => {};
  try {
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        check = () => {
          if (!p.hasUnsyncedChanges) resolve();
        };
        closed = () => reject(new Error(`${label}: canvas connection closed before acknowledgement`));
        p.on("unsyncedChanges", check);
        p.on("close", closed);
        p.on("authenticationFailed", closed);
        check();
      }),
      guard.left(),
      `${label}: the sync server did not confirm the write`,
      guard.abort,
    );
  } finally {
    p.off("unsyncedChanges", check);
    p.off("close", closed);
    p.off("authenticationFailed", closed);
  }
}

export function withTimeout<T>(p: Promise<T>, ms: number, message: string, abort?: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel = () => {};
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      cancel = () => reject(new Error("Canvas placement canceled"));
      abort?.signal.addEventListener("abort", cancel, { once: true });
      if (abort?.signal.aborted) cancel();
      timer = setTimeout(() => {
        reject(new Error(message));
        abort?.abort();
      }, ms);
    }),
  ]).finally(() => {
    clearTimeout(timer);
    abort?.signal.removeEventListener("abort", cancel);
  });
}
