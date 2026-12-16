/**
 * Audit 2026-12-15 wave 3: the ad panel reopened on a composed frame names its media (neon-maker-rest-r1-5) and keeps
 * the colours and font the ad was made with (opus-maker-rest-r1-2).
 */
import { LOCAL, createCanvasDoc, createFrame, getFrame, setFrameMake } from "@stash/doc";
import { buildAdSpec, composeAd } from "@stash/maker/ad";
import { NodePlanListSchema } from "@stash/schema";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyPlan } from "@/maker/brand/apply";
import { readAd } from "@/maker/brand/read";
import { Panel as AdPanel } from "@/maker/panels/ad";
import { addPick, clearPicks } from "@/maker/picks";
import { mockFetch } from "../brand/helpers";

const CANVAS = "c-ad-reopen";
const MAKE = "m_" + "f".repeat(32);

afterEach(() => {
  cleanup();
  clearPicks(CANVAS);
  vi.unstubAllGlobals();
});

describe("ad panel reopened on a composed frame", () => {
  it("names the frame's background chip when it is not a pick (neon-maker-rest-r1-5)", async () => {
    mockFetch();
    addPick(CANVAS, { itemId: "fx-photo", part: null, role: "background" });
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    const first = render(<AdPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, frameId)!} selectedNodeIds={[frameId]} />);
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Quiet light" } });
    await act(async () => fireEvent.click(screen.getByTestId("ad-compose")));
    await waitFor(() => expect(readAd(doc, frameId).backgroundItemId).toBe("fx-photo"));
    first.unmount();
    clearPicks(CANVAS); // a reload: the picks live in memory only
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, frameId)!} selectedNodeIds={[frameId]} />);
    await waitFor(() => expect(screen.getByTestId("ad-bg-fx-photo").getAttribute("title")).toBe("Dune photo (Background)"));
  });

  it("keeps the stored palette and font, so Update sends them again (opus-maker-rest-r1-2)", async () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    const f = getFrame(doc, frameId)!;
    const built = buildAdSpec({ frame: f, headline: "Old", templateId: "poster", palette: { itemId: "fx-pal", colors: ["#101010", "#f0f0f0", "#ff3300"] }, font: { itemId: "fx-font", family: "Brand Serif" } });
    const ad = composeAd(built.spec, f);
    applyPlan(doc, frameId, "ad.", ad.background, NodePlanListSchema.parse(ad.plan));
    setFrameMake(doc, frameId, MAKE, LOCAL);
    const now = new Date(0).toISOString();
    const stored = { id: MAKE, canvasId: CANVAS, frameId, makeType: "ad", title: "Ad", status: "draft", itemId: null, rev: 1, outputs: [], madeFrom: built.madeFrom, spec: built.spec, createdAt: now, updatedAt: now };
    const calls = mockFetch((c) => {
      if (c.url === `/api/makes/${MAKE}` && c.method === "GET") return Response.json({ make: stored });
      if (c.url === `/api/makes/${MAKE}/brand-kit`) return Response.json({ makeId: MAKE, spec: built.spec, madeFrom: built.madeFrom, plan: ad.plan, notes: [] });
      if (c.url === "/api/makes/ad-specs") return Response.json({ stored: [{ makeId: MAKE, rev: 2 }] });
      return null;
    });
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, frameId)!} selectedNodeIds={[frameId]} />);
    await waitFor(() => expect((screen.getByTestId("ad-colors") as HTMLSelectElement).value).toBe("item:fx-pal"));
    expect((screen.getByTestId("ad-font") as HTMLSelectElement).value).toBe("fx-font");
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "New" } });
    await act(async () => fireEvent.click(screen.getByTestId("ad-compose")));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/brand-kit"))).toBe(true));
    expect(calls.find((c) => c.url.endsWith("/brand-kit"))!.body).toMatchObject({ action: "compose-ad", headline: "New", paletteItemId: "fx-pal", fontItemId: "fx-font" });
  });
});

/** An ad composed with a palette and a font, on a frame with a make; `getMake` answers the panel's read of that make. */
function storedAd(getMake: () => Promise<Response>) {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
  const f = getFrame(doc, frameId)!;
  const built = buildAdSpec({ frame: f, headline: "Old", templateId: "poster", palette: { itemId: "fx-pal", colors: ["#101010", "#f0f0f0", "#ff3300"] }, font: { itemId: "fx-font", family: "Brand Serif" } });
  const ad = composeAd(built.spec, f);
  applyPlan(doc, frameId, "ad.", ad.background, NodePlanListSchema.parse(ad.plan));
  setFrameMake(doc, frameId, MAKE, LOCAL);
  const now = new Date(0).toISOString();
  const make = { id: MAKE, canvasId: CANVAS, frameId, makeType: "ad", title: "Ad", status: "draft", itemId: null, rev: 1, outputs: [], madeFrom: built.madeFrom, spec: built.spec, createdAt: now, updatedAt: now };
  const calls: { url: string; body: unknown }[] = [];
  mockFetch((c) => {
    if (c.url === `/api/makes/${MAKE}` && c.method === "GET") return getMake() as unknown as Response;
    if (c.url === `/api/makes/${MAKE}/brand-kit`) {
      calls.push(c);
      return Response.json({ makeId: MAKE, spec: built.spec, madeFrom: built.madeFrom, plan: ad.plan, notes: [] });
    }
    if (c.url === "/api/makes/ad-specs") return Response.json({ stored: [{ makeId: MAKE, rev: 2 }] });
    return null;
  });
  render(<AdPanel canvasId={CANVAS} doc={doc} frame={getFrame(doc, frameId)!} selectedNodeIds={[frameId]} />);
  return { make, calls };
}

describe("ad panel stored style read (review round 1)", () => {
  it("does not compose with the defaults while the stored style is loading", async () => {
    let answer!: (r: Response) => void;
    const gate = new Promise<Response>((r) => (answer = r));
    const { make, calls } = storedAd(() => gate);
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Early" } });
    await act(async () => fireEvent.click(screen.getByTestId("ad-compose")));
    await act(async () => fireEvent.keyDown(screen.getByTestId("ad-headline"), { key: "Enter" }));
    await act(async () => fireEvent.click(screen.getByTestId("ad-template-split")));
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toHaveLength(0);
    expect(screen.queryByTestId("ad-sheet-compare")).toBeNull();
    await act(async () => answer(Response.json({ make })));
    await waitFor(() => expect((screen.getByTestId("ad-colors") as HTMLSelectElement).value).toBe("item:fx-pal"));
    expect(screen.getByTestId("ad-sheet-compare")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByTestId("ad-compose")));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.body).toMatchObject({ headline: "Early", paletteItemId: "fx-pal", fontItemId: "fx-font" });
  });

  it("says so when the stored style cannot be read", async () => {
    storedAd(async () => Response.json({ error: "down" }, { status: 500 }));
    await waitFor(() => expect(screen.getByTestId("ad-style-error").textContent).toMatch(/colours and font could not be read/));
  });

  it("a colour picked before the read keeps the stored font", async () => {
    let answer!: (r: Response) => void;
    const gate = new Promise<Response>((r) => (answer = r));
    const { make } = storedAd(() => gate);
    fireEvent.change(screen.getByTestId("ad-colors"), { target: { value: "auto" } });
    await act(async () => answer(Response.json({ make })));
    await waitFor(() => expect((screen.getByTestId("ad-font") as HTMLSelectElement).value).toBe("fx-font"));
    expect((screen.getByTestId("ad-colors") as HTMLSelectElement).value).toBe("auto");
  });
});
