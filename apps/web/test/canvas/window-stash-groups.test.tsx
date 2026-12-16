/** window.stash.canvas: reference notes and groups (2026-12-12). Synthetic ids and titles. */
import { createCanvasDoc, LOCAL, ops } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";

const SIZE = { width: 1000, height: 800 };

function renderHost(doc = createCanvasDoc()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom: 1 }} />
    </QueryClientProvider>,
  );
  return { ...utils, doc };
}
const place = (doc: ReturnType<typeof createCanvasDoc>, x: number) =>
  ops.placeItem(doc, { itemId: `syn-${x}`, itemKind: "image", x, y: 0, cache: { title: `Syn ${x}`, width: 400, height: 500 } }, LOCAL);

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

describe("window.stash.canvas notes and groups", () => {
  it("sets notes, groups, renames, regroups and ungroups with agent origin; nodes() shows parent, note and role", async () => {
    const doc = createCanvasDoc();
    const origins: unknown[] = [];
    doc.on("afterTransaction", (t) => origins.push(t.origin));
    const { unmount } = renderHost(doc);
    const api = window.stash!.canvas!;
    const a = place(doc, 0);
    const b = place(doc, 900);
    act(() => api.setReference(a, { referenceNote: "use this layout", referenceRole: "layout" }));
    expect(origins.at(-1)).toBe("agent:window");
    let g = "";
    act(() => {
      g = api.group([a, b], "Heroes");
    });
    expect(api.groups()).toEqual([expect.objectContaining({ id: g, name: "Heroes", memberIds: expect.arrayContaining([a, b]), autoFitEnabled: true, locked: false })]);
    expect(api.nodes().find((n) => n.id === a)).toMatchObject({ parentId: g, referenceNote: "use this layout", referenceRole: "layout" });
    expect(api.nodes().find((n) => n.id === b)).not.toHaveProperty("referenceNote");
    act(() => api.renameGroup(g, "Hero sections"));
    expect(api.groups()[0]!.name).toBe("Hero sections");
    act(() => {
      expect(api.setGroup([b], null)).toEqual([b]);
    });
    await expect(api.replaceMember(a, "never-seen")).rejects.toThrow(/not in the library/);
    act(() => {
      expect(api.ungroup(g)).toEqual([a]);
    });
    expect(api.groups()).toEqual([]);
    expect(api.setReference("missing", { referenceRole: "type" })).toEqual({ changed: [], missing: ["missing"], unchanged: [] });
    const stale = api;
    unmount();
    expect(() => stale.groups()).toThrow(/reloaded/);
  });
});
