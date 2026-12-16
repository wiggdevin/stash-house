import { appPath } from "@stash/schema";
import { useEffect, useState } from "react";
import { z } from "zod";
import type { CanvasPick, StartCanvasReceipt } from "@/canvas";
import { entryKeys, readEntry, writeEntry } from "../generation-history";

export const PICK_STORAGE = "stash.chat.picks.v1";
const STORAGE = "stash.chat.canvas.v2";
interface CanvasHistory {
  receipt: StartCanvasReceipt;
  url: string | null;
  action: "start" | "add";
  readyAtStart: number[];
}

// Validate the data rendered from disk. The canvas helper validates the entire receipt before any write.
const history = z.object({
  receipt: z.looseObject({
    operationId: z.string(),
    workspaceId: z.string(),
    mode: z.enum(["open", "google"]),
    grid: z.object({ left: z.number(), top: z.number(), columns: z.number() }).nullable(),
    version: z.literal(2),
    registered: z.boolean(),
    title: z.string().max(200),
    canvasId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    picks: z.array(
      z.looseObject({
        nodeId: z.string(),
        slot: z.number(),
        itemId: z.string(),
        part: z.string().nullable(),
        state: z.enum(["placed", "failed", "unconfirmed"]),
      }),
    ),
  }),
  url: z.string().nullable(),
  action: z.enum(["start", "add"]),
  readyAtStart: z.array(z.number().int().positive()),
});

function readCanvas(value: unknown): CanvasHistory | null {
  const parsed = history.safeParse(value);
  if (!parsed.success) return null;
  const { url, receipt } = parsed.data;
  return url && url !== appPath(`/canvas/${receipt.canvasId}`) ? null : parsed.data;
}

const marker = z.object({ pending: z.literal(true), title: z.string().max(200), at: z.number() });
type Outcome = { canvas: CanvasHistory | null; error: string };
const inFlight = new Map<string, Promise<Outcome>>();

// A deleted chat may no longer be the one mounted in the dock. Don't let a late receipt restore it.
export function forgetCollection(scope: string, id: string) {
  const keys = new Set([...entryKeys(PICK_STORAGE), ...entryKeys(STORAGE), ...inFlight.keys()]);
  for (const key of keys) {
    let parts: unknown;
    try {
      parts = JSON.parse(key);
    } catch {
      continue;
    }
    if (!Array.isArray(parts) || parts[0] !== appPath("/") || parts[2] !== scope || parts[3] !== id) continue;
    inFlight.delete(key);
    writeEntry(PICK_STORAGE, key, null);
    writeEntry(STORAGE, key, null);
  }
}

function load(key: string | null) {
  const value = key ? readEntry(STORAGE, key) : null;
  const call = key ? inFlight.get(key) : undefined;
  return { key, canvas: readCanvas(value), call, pending: !call && marker.safeParse(value).success, error: "" };
}

// Each mount follows the same operation, even after a round trip through another thread.
export function useCanvasHistory(key: string | null, ready: number[]) {
  const [state, setState] = useState(() => load(key));
  if (key !== state.key) setState(load(key));
  const { call } = state;
  useEffect(() => {
    if (!call) return;
    let active = true;
    void call.then((outcome) => {
      if (active) setState((prev) => (prev.call === call ? { ...prev, ...outcome, call: undefined } : prev));
    });
    return () => {
      active = false;
    };
  }, [call]);

  function startAnyway() {
    if (!key || !state.pending || inFlight.has(key)) return;
    writeEntry(STORAGE, key, null);
    setState({ ...state, pending: false });
  }

  function place(picks: CanvasPick[], destination: { title: string } | { action: "start" | "add"; receipt: StartCanvasReceipt }) {
    if (!key || state.pending || call || inFlight.has(key)) return;
    const previous = "receipt" in destination ? destination.receipt : undefined;
    const action = "action" in destination ? destination.action : "start";
    const title = "title" in destination ? destination.title : destination.receipt.title;
    const readyAtStart = previous && state.canvas ? state.canvas.readyAtStart : ready;
    // A retry or add already has a durable receipt. Only a brand new start has an unrecorded registration window.
    if (!previous) writeEntry(STORAGE, key, { pending: true, title, at: Date.now() });

    async function run(): Promise<Outcome> {
      let canvas = state.canvas;
      try {
        const { startCanvasWithPicks, addPicksToCanvas, StartCanvasError } = await import("@/canvas");
        try {
          const result =
            action === "add" && previous
              ? await addPicksToCanvas(previous.canvasId, picks, previous)
              : await startCanvasWithPicks({ title, picks, ...(previous && { receipt: previous }) });
          canvas = { action, receipt: result.receipt, url: result.url, readyAtStart };
        } catch (e) {
          if (e instanceof StartCanvasError) {
            const receipt = e.receipt;
            canvas = { action, receipt, url: receipt.registered ? appPath(`/canvas/${receipt.canvasId}`) : null, readyAtStart };
          }
          throw e;
        }
        return { canvas, error: "" };
      } catch (e) {
        return { canvas, error: e instanceof Error ? e.message : "Could not reach the canvas." };
      }
    }

    const operation = run();
    inFlight.set(key, operation);
    setState({ ...state, call: operation, error: "" });
    void operation.then(({ canvas }) => {
      if (inFlight.get(key) !== operation) return;
      writeEntry(STORAGE, key, canvas);
      inFlight.delete(key);
    });
  }
  return { ...state, busy: !!call, place, startAnyway };
}
