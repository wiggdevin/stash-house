import { addText, createCanvasDoc, createFrame, getFrame, LOCAL } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { __resetAgentStores } from "@/agent-ui/store";
import { CanvasHost } from "@/canvas/CanvasHost";
import { SIDEBAR_KEY, type SidebarState } from "@/canvas/sidebar/state";
import { summaryFromItem } from "@/canvas/summary";
import { json, mockFetch } from "../../agent/ui/helpers";

export const PIN = 400;
export const H = 800;
export const INSPECTOR = 292;
export const SCOPE = { type: "canvas" as const, canvasId: "test" };
export const LIST_URL = "/api/agent/conversations?scope=canvas%3Atest";
export const A = `c_${"a".repeat(32)}`;
export const B = `c_${"b".repeat(32)}`;
export const IMAGE = summaryFromItem(FIXTURES.image);
export const conv = (id: string, title: string, updatedAt = "2026-12-09T10:00:00.000Z") => ({ id, scope: "canvas:test", title, createdAt: "2026-12-09T09:00:00.000Z", updatedAt });
export const CONV_A = conv(A, "Hero pass", "2026-12-10T10:00:00.000Z");
export const CONV_B = conv(B, "Palette notes");
export const chatDetail = (c: { id: string; title: string }) => () =>
  json({ conversation: c, messages: [0, 1].map((i) => ({ id: `m_${c.id.slice(2, 10)}${i}`, conversationId: c.id, role: i ? ("assistant" as const) : ("user" as const), text: `${c.title} ${i ? "answer" : "question"} ${i}`, events: [], context: null, createdAt: `2026-12-09T10:0${i}:00.000Z` })) });
export const listGets = (calls: { method: string; url: string }[]) => calls.filter((c) => c.method === "GET" && c.url === LIST_URL).length;
export const storeSidebar = (s: SidebarState) => localStorage.setItem(SIDEBAR_KEY, JSON.stringify(s));
export const mac = () => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const shortcut = (el: Element | Window, extra: Record<string, unknown> = {}) =>
  fireEvent.keyDown(el, { key: "\\", code: "Backslash", ...(mac() ? { metaKey: true } : { ctrlKey: true }), ...extra });
export const click = (id: string) => fireEvent.click(screen.getByTestId(id));
export const resetCase = () => { cleanup(); localStorage.clear(); __resetAgentStores(); };
export const defaultRoutes = (extra: Record<string, Parameters<typeof mockFetch>[0][string]> = {}) =>
  mockFetch({
    "GET /api/items": () => json({ items: [IMAGE], pageInfo: { nextCursor: null, total: 1 } }),
    [`GET /api/items/${IMAGE.id}`]: () => json({ item: FIXTURES.image }),
    "GET /api/agent/conversations": () => json({ conversations: [CONV_A, CONV_B] }),
    [`GET /api/agent/conversations/${A}`]: chatDetail(CONV_A),
    [`GET /api/agent/conversations/${B}`]: chatDetail(CONV_B),
    ...extra,
  });

const realRect = HTMLElement.prototype.getBoundingClientRect;
const rect = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
export const phone = { pillH: 52 };

export function installGeometry() {
  window.matchMedia = ((q: string) => ({ matches: q.includes("reduce"), media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const [w, h] = [window.innerWidth, window.innerHeight];
    const id = this.dataset.testid;
    if (id === "canvas-host" || id === "agent-layer") return rect(0, 0, w, h);
    if (!id && this.parentElement?.dataset.testid === "agent-layer" && this.style.left) return rect(parseFloat(this.style.left), 0, w, h);
    if (id === "agent-dock" && this.hasAttribute("data-pinned")) return this.style.visibility === "hidden" ? rect(0, 0, 0, 0) : rect(w - PIN, 0, w, h);
    if (id === "agent-dock" && this.style.visibility !== "hidden") {
      const left = parseFloat(this.style.left) || 0;
      return rect(left, 0, left + (parseFloat(this.style.width) || w - left), h);
    }
    if (id === "agent-pill" && w < 640 && !this.closest("aside[data-pinned]")) return rect(8, h - 16 - phone.pillH, w - 8, h - 16);
    return realRect.call(this);
  };
}
export const removeGeometry = () => { HTMLElement.prototype.getBoundingClientRect = realRect; };

export function setWindow(width: number, height = H) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
}

export function renderHost(width = 1440, doc = createCanvasDoc(), opts: { height?: number; chat?: boolean; generation?: boolean; initialViewport?: { x: number; y: number; zoom: number } } = {}) {
  const height = opts.height ?? H;
  setWindow(width, height);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (n: ReactNode) => (opts.chat === false ? n : <AgentCapabilityProvider capabilities={{ agent: true, generation: !!opts.generation, authorityKey: null }}>{n}</AgentCapabilityProvider>);
  const tree = (w: number): ReactNode => (
    <QueryClientProvider client={client}>
      {wrap(<CanvasHost canvasId="test" doc={doc} viewportSize={{ width: w, height }} initialViewport={opts.initialViewport ?? { x: w / 2, y: height / 2, zoom: 1 }} />)}
    </QueryClientProvider>
  );
  const utils = render(tree(width));
  return { ...utils, doc, resize: async (w: number) => { setWindow(w, height); utils.rerender(tree(w)); await settle(); } };
}

export const settle = () => act(async () => { window.dispatchEvent(new Event("resize")); await new Promise((r) => setTimeout(r, 40)); });
export const flush = (ms = 20) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
export const dock = () => document.querySelector<HTMLElement>("aside[data-dock-view]")!;
export const sidebar = () => screen.queryByTestId("canvas-sidebar");
export const rail = () => screen.getByTestId("canvas-rail");

export function selectByTestId(testId: string, clientX = 10, clientY = 10) {
  fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, clientX, clientY, pointerId: 1 });
  fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
}

export function boardScene(textHeight = 120) {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
  const text = addText(doc, { frameId: frame, x: 1000, y: 40, width: 600, height: textHeight, text: "Edge" }, LOCAL);
  return { doc, frame, text };
}

export async function pinDock() {
  click("agent-dock-toggle");
  await waitFor(() => expect(dock().dataset.testid).toBe("agent-dock"));
  await waitFor(() => expect(within(dock()).queryByTestId("agent-pin") ?? within(dock()).queryByTestId("agent-expand")).toBeTruthy());
  if (!within(dock()).queryByTestId("agent-pin")) fireEvent.click(within(dock()).getByTestId("agent-expand"));
  fireEvent.click(await within(dock()).findByTestId("agent-pin"));
  await waitFor(() => expect(dock().hasAttribute("data-pinned")).toBe(true));
  await settle();
}

export interface Box { left: number; top: number; right: number; bottom: number }
export const intersects = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
export function layerBox(doc: ReturnType<typeof createCanvasDoc>, frameId: string, id: string): Box {
  const f = getFrame(doc, frameId)!;
  const [, x, y, z] = /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)/.exec(screen.getByTestId("canvas-world").style.transform)!.map(Number) as [number, number, number, number];
  const n = screen.getByTestId(`maker-node-${id}`);
  const l = (f.left - f.width / 2 + parseFloat(n.style.left)) * z + x;
  const t = (f.top - f.height / 2 + parseFloat(n.style.top)) * z + y;
  return { left: l, top: t, right: l + parseFloat(n.style.width) * z, bottom: t + parseFloat(n.style.height) * z };
}
