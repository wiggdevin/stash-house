import { createCanvasDoc, createFrame, LOCAL, ops } from "@stash/doc";
import type { StashItem } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type * as Y from "yjs";
import { vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";

export const DEFAULT_SIZE = { width: 1000, height: 800 };

export function rectOf(width: number, height: number, left = 0, top = 0): DOMRect {
  return { left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) } as DOMRect;
}

export function renderHost(doc: Y.Doc = createCanvasDoc(), extra: Partial<Parameters<typeof CanvasHost>[0]> = {}) {
  const size = extra.viewportSize ?? DEFAULT_SIZE;
  const vp = extra.initialViewport ?? { x: size.width / 2, y: size.height / 2, zoom: 1 };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (d: Y.Doc, overrides: Partial<Parameters<typeof CanvasHost>[0]> = {}) => (
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={d} viewportSize={size} initialViewport={vp} {...extra} {...overrides} />
    </QueryClientProvider>
  );
  const utils = render(tree(doc));
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => rectOf(size.width, size.height);
  return {
    ...utils, doc, client, host,
    swap: (d: Y.Doc, overrides?: Partial<Parameters<typeof CanvasHost>[0]>) => utils.rerender(tree(d, overrides)),
  };
}

export const placeCard = (doc: Y.Doc, x: number, y: number, extra: Partial<Parameters<typeof ops.placeItem>[1]> = {}) =>
  ops.placeItem(doc, { itemId: `item-${x}-${y}`, itemKind: "image", x, y, cache: { title: `At ${x},${y}`, width: 400, height: 500 }, ...extra }, LOCAL);

export const addBoardFrame = (doc: Y.Doc, x = 0, y = 0, name = "Board", makeType: Parameters<typeof createFrame>[1]["makeType"] = "board", presetId = "board-free") =>
  createFrame(doc, { makeType, presetId, x, y, name }, LOCAL);

export function pickNode(testId: string, pointerId = 1, extra: Partial<PointerEventInit> = {}) {
  fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, clientX: 10, clientY: 10, pointerId, ...extra });
  fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId, ...extra });
}

export function dragNode(testId: string, from: [number, number], to: [number, number], opts: { pointerId?: number; altKey?: boolean; shiftKey?: boolean; release?: boolean; steps?: [number, number][] } = {}) {
  const host = screen.getByTestId("canvas-host");
  const pid = opts.pointerId ?? 2;
  const mod = { altKey: opts.altKey, shiftKey: opts.shiftKey };
  fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, clientX: from[0], clientY: from[1], pointerId: pid, ...mod });
  for (const [x, y] of opts.steps ?? [to]) fireEvent.pointerMove(host, { clientX: x, clientY: y, pointerId: pid, ...mod });
  if (opts.release !== false) fireEvent.pointerUp(host, { clientX: to[0], clientY: to[1], pointerId: pid, ...mod });
}

export const pressKey = (el: Element, key: string, extra: Partial<KeyboardEventInit> = {}) => fireEvent.keyDown(el, { key, ...extra });
export const undoKey = (host = screen.getByTestId("canvas-host")) => { host.focus(); pressKey(host, "z", { metaKey: true }); };
export const redoKey = (host = screen.getByTestId("canvas-host")) => { host.focus(); pressKey(host, "z", { metaKey: true, shiftKey: true }); };
export const flush = (ms = 0) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
export const nodeJson = (doc: Y.Doc, id: string) => (doc.getMap("artboards").get(id) as Y.Map<unknown> | undefined)?.toJSON() as Record<string, unknown> | undefined;
export const boxOf = (doc: Y.Doc, id: string) => {
  const n = nodeJson(doc, id) as { left: number; top: number; width: number; height: number };
  return { left: n.left - n.width / 2, top: n.top - n.height / 2, width: n.width, height: n.height };
};
export const worldTransform = () => screen.getByTestId("canvas-world").style.transform;
export const touchPtr = (type: "pointerDown" | "pointerMove" | "pointerUp", target: Element, id: number, x: number, y: number, extra: Partial<PointerEventInit> = {}) =>
  fireEvent[type](target, { pointerId: id, pointerType: "touch", button: 0, clientX: x, clientY: y, ...extra });

export function stubFetch(items: Record<string, StashItem | null> = {}, extra?: (url: string, init?: RequestInit) => Response | Promise<Response> | null | undefined) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const custom = extra ? await extra(url, init) : null;
    if (custom) return custom;
    if (url === "/api/picks" || url.startsWith("/api/picks?")) return Response.json({ ok: true });
    const m = /^\/api\/items\/([^/?]+)$/.exec(url);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      if (id in items) return items[id] ? Response.json({ item: items[id] }) : Response.json({ error: "not found" }, { status: 404 });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}
