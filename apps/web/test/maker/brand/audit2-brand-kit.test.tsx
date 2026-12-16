/**
 * Brand-kit panel, audit 2026-12-15: a reopened kit saves what the frame does not draw, its first save carries the
 * make's rev, and a save never overwrites what it could not read. A duplicated frame saves only after a rebuild.
 */
import { LOCAL, createCanvasDoc, createFrame, frameChildren, getFrame, setFrameMake } from "@stash/doc";
import { deriveBrandKit } from "@stash/maker/brand";
import { BrandKitSpecSchema, type BrandKitSpec } from "@stash/schema";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { layoutKit } from "@/maker/brand/use-brand-kit";
import { Panel as BrandPanel } from "@/maker/panels/brand-kit";
import { clearPicks } from "@/maker/picks";
import { mockFetch, type Call } from "./helpers";

const CANVAS = "c-brand-audit2";
const now = new Date().toISOString();

afterEach(() => {
  cleanup();
  clearPicks(CANVAS);
  vi.unstubAllGlobals();
});

const makeRow = (id: string, frameId: string, rev: number, spec: BrandKitSpec | null) => ({
  id, canvasId: CANVAS, frameId, makeType: "brand-kit", title: "Kit", status: "draft", itemId: null, rev, outputs: [], madeFrom: [], spec, createdAt: now, updatedAt: now,
});

const asset = (i: number) => ({
  itemId: `fx-a${i}`, part: null, role: i < 4 ? ("logo" as const) : ("component" as const), itemKind: "image" as const, title: `Asset ${i}`,
  media: { root: "library" as const, path: "fixtures/cover.jpg" }, mediaKind: "image" as const, width: 1200, height: 800,
});

/** A kit as the server derives it: ten assets, a mono face and display weights 500 and 700. */
function storedKit(): BrandKitSpec {
  const base = deriveBrandKit({ name: "Ten assets", sources: [], palette: ["#ffffff", "#111111", "#3355ff"] }).spec;
  return BrandKitSpecSchema.parse({
    ...base,
    typefaces: [...base.typefaces.filter((t) => t.role !== "mono"), { role: "mono", family: "JetBrains Mono", fontItemId: null, weights: [400] }],
    assets: Array.from({ length: 10 }, (_, i) => asset(i)),
    sourceItemIds: ["fx-photo"],
  });
}

function reopened(rev: number) {
  const makeId = `m_${"c".repeat(32)}`;
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 0 }, LOCAL);
  const stored = storedKit();
  layoutKit(doc, frameId, stored);
  setFrameMake(doc, frameId, makeId, LOCAL);
  const calls = mockFetch((c) => {
    if (c.method === "GET" && c.url === `/api/makes/${makeId}`) return Response.json({ make: makeRow(makeId, frameId, rev, stored) });
    if (c.url === `/api/makes/${makeId}/brand-kit`) return Response.json({ makeId, rev: rev + 1, outputs: [] });
    return null;
  });
  return { doc, frameId, makeId, stored, calls };
}
const writes = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/brand-kit")).map((c) => c.body as { action: string; spec: BrandKitSpec; expectRev?: number });

describe("brand kit reopened from a frame with a make (audit 2026-12-15)", () => {
  it("read.ts:61 saving a reopened kit keeps assets past six, the mono face and the display weights", async () => {
    const { doc, frameId, calls } = reopened(5);
    // The frame draws only six assets and no mono face.
    expect(frameChildren(doc, frameId).filter((n) => /^brand\.asset\.\d+$/.test(n.name))).toHaveLength(6);
    render(<BrandPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, frameId)!} selectedNodeIds={[frameId]} />);
    fireEvent.change(screen.getByTestId("brand-radius"), { target: { value: "20" } });
    fireEvent.click(screen.getByTestId("brand-save"));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    const spec = writes(calls)[0]!.spec;
    expect(spec.radius).toBe(20);
    expect(spec.assets.map((a) => a.itemId)).toEqual(Array.from({ length: 10 }, (_, i) => `fx-a${i}`));
    expect(spec.assets[0]!.title).toBe("Asset 0");
    expect(spec.typefaces.find((t) => t.role === "mono")?.family).toBe("JetBrains Mono");
    expect(spec.typefaces.find((t) => t.role === "display")?.weights).toEqual([500, 700]);
    expect(spec.typefaces.find((t) => t.role === "text")?.weights).toEqual([400, 500]);
  });

  it("use-brand-kit.ts:129 the first save after reopening sends the make's rev as expectRev", async () => {
    const { doc, frameId, calls } = reopened(7);
    render(<BrandPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, frameId)!} selectedNodeIds={[frameId]} />);
    fireEvent.click(screen.getByTestId("brand-save"));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.expectRev).toBe(7);
  });

  it("use-brand-kit.ts:160 a make read that failed on open refuses the save, even when a newer kit could be read now", async () => {
    // Review round 1, BLOCK 2 path (i): B opened rev 3 but the read failed; A then saved a new palette (rev 4).
    const makeId = `m_${"f".repeat(32)}`;
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 0 }, LOCAL);
    const stored = storedKit();
    layoutKit(doc, frameId, stored);
    setFrameMake(doc, frameId, makeId, LOCAL);
    const theirs = { ...stored, palette: stored.palette.map((c) => ({ ...c, hex: "#ff0000" })) };
    let reads = 0;
    const calls = mockFetch((c) => {
      if (c.method === "GET" && c.url === `/api/makes/${makeId}`) {
        reads += 1;
        return reads === 1 ? Response.json({ error: "down" }, { status: 503 }) : Response.json({ make: makeRow(makeId, frameId, 4, theirs) });
      }
      if (c.url === `/api/makes/${makeId}/brand-kit`) return Response.json({ makeId, rev: 5, outputs: [] });
      return null;
    });
    render(<BrandPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, frameId)!} selectedNodeIds={[frameId]} />);
    await waitFor(() => expect(reads).toBe(1));
    fireEvent.change(screen.getByTestId("brand-radius"), { target: { value: "20" } });
    fireEvent.click(screen.getByTestId("brand-save"));
    await waitFor(() => expect(screen.getByTestId("brand-error").textContent).toMatch(/reopen/i));
    expect(writes(calls)).toHaveLength(0);
    expect(reads).toBe(1);
  });

  it("use-brand-kit.ts:53 a stored kit spec this panel cannot read is not overwritten", async () => {
    // Review round 1, WARN 9: the GET works, but the stored spec is an older shape that does not parse.
    const makeId = `m_${"9".repeat(32)}`;
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 0 }, LOCAL);
    layoutKit(doc, frameId, storedKit());
    setFrameMake(doc, frameId, makeId, LOCAL);
    let reads = 0;
    const calls = mockFetch((c) => {
      if (c.method === "GET" && c.url === `/api/makes/${makeId}`) {
        reads += 1;
        return Response.json({ make: { ...makeRow(makeId, frameId, 6, null), spec: { name: "Old kit", colors: ["#fff"] } } });
      }
      if (c.url === `/api/makes/${makeId}/brand-kit`) return Response.json({ makeId, rev: 7, outputs: [] });
      return null;
    });
    render(<BrandPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, frameId)!} selectedNodeIds={[frameId]} />);
    await waitFor(() => expect(reads).toBe(1));
    fireEvent.click(screen.getByTestId("brand-save"));
    await waitFor(() => expect(screen.getByTestId("brand-error").textContent).toMatch(/cannot read/));
    expect(writes(calls)).toHaveLength(0);
  });

  it("use-brand-kit.ts:129 does not write without a rev when the make cannot be read", async () => {
    const makeId = `m_${"d".repeat(32)}`;
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 0 }, LOCAL);
    layoutKit(doc, frameId, storedKit());
    setFrameMake(doc, frameId, makeId, LOCAL);
    const calls = mockFetch((c) => (c.url === `/api/makes/${makeId}/brand-kit` ? Response.json({ makeId, rev: 1, outputs: [] }) : null));
    render(<BrandPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, frameId)!} selectedNodeIds={[frameId]} />);
    fireEvent.click(screen.getByTestId("brand-save"));
    await waitFor(() => expect(screen.getByTestId("brand-error").textContent).toMatch(/could not be read/));
    expect(writes(calls)).toHaveLength(0);
  });
});

describe("duplicated brand-kit frame (audit 2026-12-15, review round 1 BLOCK 1)", () => {
  it("use-brand-kit.ts:151 a kit frame with no make cannot be saved until it is rebuilt from picks", async () => {
    // A copy's sources are not on the frame (swatches carry no item ids), so saving it would store a kit with no
    // provenance, and Save to Made would then mark it owned and commercial.
    const newMake = `m_${"e".repeat(32)}`;
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 0 }, LOCAL);
    layoutKit(doc, frameId, deriveBrandKit({ name: "Copied kit", sources: [], palette: ["#ffffff", "#111111", "#3355ff"] }).spec);
    const calls = mockFetch((c) => {
      if (c.method === "POST" && c.url === "/api/makes") return Response.json({ make: makeRow(newMake, frameId, 0, null) });
      if (c.url === `/api/makes/${newMake}/brand-kit`) return Response.json({ makeId: newMake, rev: 1, outputs: [] });
      return null;
    });
    render(<BrandPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, frameId)!} selectedNodeIds={[frameId]} />);
    const save = screen.getByTestId("brand-save") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(screen.getByTestId("brand-make-note").textContent).toMatch(/Rebuild from picks/);
    fireEvent.click(save);
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.filter((c) => c.method === "POST" && c.url === "/api/makes")).toHaveLength(0);
    expect(writes(calls)).toHaveLength(0);
    expect(getFrame(doc, frameId)!.makeId).toBeFalsy();
  });

  it("use-brand-kit.ts:165 a copy linked to a make that was never built (spec null) cannot be saved either", async () => {
    // A Rebuild on the copy created its make, then the derive failed: the make is linked but holds no spec, so it has
    // no sources to recover either.
    const makeId = `m_${"b".repeat(32)}`;
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 0 }, LOCAL);
    layoutKit(doc, frameId, deriveBrandKit({ name: "Copied kit", sources: [], palette: ["#ffffff", "#111111", "#3355ff"] }).spec);
    setFrameMake(doc, frameId, makeId, LOCAL);
    let reads = 0;
    const calls = mockFetch((c) => {
      if (c.method === "GET" && c.url === `/api/makes/${makeId}`) {
        reads += 1;
        return Response.json({ make: makeRow(makeId, frameId, 0, null) });
      }
      if (c.url === `/api/makes/${makeId}/brand-kit`) return Response.json({ makeId, rev: 1, outputs: [] });
      return null;
    });
    render(<BrandPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, frameId)!} selectedNodeIds={[frameId]} />);
    await waitFor(() => expect(reads).toBe(1));
    fireEvent.click(screen.getByTestId("brand-save"));
    await waitFor(() => expect(screen.getByTestId("brand-error").textContent).toMatch(/Rebuild from picks/));
    expect(writes(calls)).toHaveLength(0);
  });

  it("use-brand-kit.ts:151 a copy whose frame gets someone else's make while the panel is open does not write over it", async () => {
    // Review round 1, BLOCK 2 path (ii): A created the copy's make first; B's panel opened on the frame with no make.
    const theirMake = `m_${"a".repeat(32)}`;
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 0, y: 0 }, LOCAL);
    layoutKit(doc, frameId, deriveBrandKit({ name: "Copied kit", sources: [], palette: ["#ffffff", "#111111", "#3355ff"] }).spec);
    const calls = mockFetch((c) => {
      if (c.method === "POST" && c.url === "/api/makes") return Response.json({ make: makeRow(theirMake, frameId, 3, storedKit()) });
      if (c.url === `/api/makes/${theirMake}/brand-kit`) return Response.json({ makeId: theirMake, rev: 4, outputs: [] });
      return null;
    });
    render(<BrandPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, frameId)!} selectedNodeIds={[frameId]} />);
    setFrameMake(doc, frameId, theirMake, "server");
    fireEvent.click(screen.getByTestId("brand-save"));
    await new Promise((r) => setTimeout(r, 50));
    expect(writes(calls)).toHaveLength(0);
  });
});

