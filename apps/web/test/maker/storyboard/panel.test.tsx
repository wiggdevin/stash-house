/**
 * The four storyboard generated panels (S1) on a real canvas doc through StoryboardPanelHost: each one's primary action
 * runs its intent, a locked panel refuses, gone shots say so, 44px targets on a phone and the reduced-motion variants.
 */
import { createCanvasDoc, createFrame, frameChildren, getFrame, joinMake, LOCAL, setFrameMake, setShot, type LayerSourceItem } from "@stash/doc";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PanelAnswer } from "@/genui/host";
import { ringMotion, statusMotion } from "@/genui/lib/storyboard/library";
import { storyboardProgram } from "@/genui/lib/storyboard/source";
import { beatSheetMessage } from "@/maker/storyboard/intents";
import { readShots, STILL_SLOT } from "@/maker/storyboard/model";
import { StoryboardPanelHost } from "@/maker/storyboard/PanelHost";
import { addPick, clearPicks } from "@/maker/picks";
import { Panel } from "@/maker/panels/storyboard";

const CANVAS = "c_sbp";
const MAKE = "m_" + "6".repeat(32);
const PHOTO: LayerSourceItem = { id: "it_photo", kind: "image", title: "Dusk street", payload: { media: { root: "store", path: "p/photo.png" }, width: 1600, height: 900 } };

// jsdom has no scrollTo; the strip keeps the chosen shot in view with it.
beforeAll(() => {
  Element.prototype.scrollTo ??= function scrollTo() {};
});
afterEach(() => {
  cleanup();
  clearPicks(CANVAS);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function board(n = 3) {
  const doc = createCanvasDoc();
  const ids = Array.from({ length: n }, (_, i) => {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 2000, y: 0, name: `Shot ${i + 1}` }, LOCAL);
    if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
    else joinMake(doc, id, MAKE, i, LOCAL);
    setShot(doc, id, { shotCaption: `Beat ${i + 1}`, shotType: i === 0 ? "wide" : "medium", shotCamera: i === 0 ? "pan" : "static" }, LOCAL);
    return id;
  });
  return { doc, ids };
}
async function mount(source: string, opts: { doc?: ReturnType<typeof createCanvasDoc> | null; answer?: (t: string) => void; locked?: boolean; focusNodes?: (ids: readonly string[]) => void } = {}) {
  const program = storyboardProgram(source);
  expect(program).not.toBeNull();
  const el = <StoryboardPanelHost doc={opts.doc === undefined ? null : opts.doc} canvasId={CANVAS} source={source} program={program!} focusNodes={opts.focusNodes} locked={opts.locked} />;
  render(opts.answer ? <PanelAnswer.Provider value={opts.answer}>{el}</PanelAnswer.Provider> : el);
  await waitFor(() => expect(screen.getByTestId("genui-made-by")).toBeTruthy());
}
const btn = (id: string) => screen.getByTestId(id) as HTMLButtonElement;
const status = () => screen.getByTestId("sbp-status").textContent;

it("opens the latest finished animatic when returning to a board", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const { doc, ids } = board();
  const frame = getFrame(doc, ids[0]!)!;
  const path = `makes/${MAKE}/animatic/animatic-latest.mp4`;
  const make = { id: MAKE, canvasId: CANVAS, frameId: frame.id, makeType: "storyboard", title: frame.name, rev: 1, spec: null, madeFrom: [], status: "draft", itemId: null, createdAt: "t", updatedAt: "t" };
  const output = { kind: "mp4", media: { root: "store", path }, width: 640, height: 360, bytes: 10, rev: 1, createdAt: "t" };
  let outputs: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ make: { ...make, outputs } })));
  const panel = <Panel canvasId={CANVAS} doc={doc} frame={frame} selectedNodeIds={[frame.id]} />;
  render(panel).unmount();
  outputs = [output];
  render(panel);
  expect((await screen.findByRole("link", { name: "Open animatic" })).getAttribute("href")).toBe(`/media/store/${path}`);
});

describe("StoryboardStrip", () => {
  it("adds a blank shot and duplicates one, each as one intent on this board", async () => {
    const { doc, ids } = board();
    await mount(`root = StoryboardStrip("Night ride", ${JSON.stringify(ids)})`, { doc });
    expect(screen.getByTestId("sbp-strip")).toBeTruthy();
    expect(screen.getByTestId("sbp-chip").textContent).toMatch(/^3 shots · /);
    fireEvent.click(btn("sbp-add"));
    await waitFor(() => expect(readShots(doc, MAKE)).toHaveLength(4));
    expect(status()).toMatch(/shot/i);
    fireEvent.click(btn("sbp-duplicate"));
    await waitFor(() => expect(readShots(doc, MAKE)).toHaveLength(5));
    expect(btn("sbp-add").className).toContain("min-h-11");
    expect(btn("sbp-duplicate").className).toContain("max-sm:min-h-11");
  });

  it("refuses when locked and says when the shots are not on this canvas", async () => {
    const { doc, ids } = board();
    await mount(`root = StoryboardStrip("Night ride", ${JSON.stringify(ids)})`, { doc, locked: true });
    fireEvent.click(btn("sbp-add"));
    await waitFor(() => expect(status()).toBe("This panel is locked. Unlock it first."));
    expect(readShots(doc, MAKE)).toHaveLength(3);
    cleanup();
    await mount('root = StoryboardStrip("Night ride", ["f_gone"])', { doc });
    expect(screen.getByTestId("sbp-away").textContent).toContain("The shots this panel names are not on this canvas.");
    cleanup();
    await mount(`root = StoryboardStrip("Night ride", ${JSON.stringify(ids)})`, { doc: null });
    expect(screen.getByTestId("sbp-away").textContent).toContain("Open the canvas this storyboard is on");
  });
});

describe("BeatSheet", () => {
  it("sends the beats to the chat as one message; with no chat the button is off", async () => {
    const answer = vi.fn();
    const src = 'root = BeatSheet("Night ride", "sb-wide", [{"caption":"Street at dusk","shotType":"wide","durationS":3},{"caption":"Hands on the bars","shotType":"insert"}])';
    await mount(src, { answer });
    expect(screen.getByTestId("sbp-beat-1").textContent).toContain("Street at dusk");
    expect(screen.getByTestId("sbp-beat-2").textContent).toContain("Hands on the bars");
    fireEvent.click(btn("sbp-create"));
    // 3z W8: the plan as given, in the data block (not rewritten as prose).
    expect(answer).toHaveBeenCalledWith(
      beatSheetMessage({ title: "Night ride", presetId: "sb-wide", shots: [{ caption: "Street at dusk", shotType: "wide", durationS: 3 }, { caption: "Hands on the bars", shotType: "insert" }] }),
    );
    await waitFor(() => expect(status()).toBe("Beat sheet sent"));
    cleanup();
    await mount(src);
    expect(btn("sbp-create").disabled).toBe(true);
  });
});

describe("CoverageFlags", () => {
  it("lists the flags of this board and focuses the flagged shot", async () => {
    const { doc, ids } = board();
    const focusNodes = vi.fn();
    await mount(`root = CoverageFlags("Night ride", ${JSON.stringify(ids)})`, { doc, focusNodes });
    expect(screen.getByTestId("sbp-chip").textContent).toBe("2 flags");
    expect(screen.getByTestId("sbp-flag-missing-close")).toBeTruthy();
    const jump = screen.getAllByTestId(/^sbp-flag-jump-/)[0]!;
    fireEvent.click(jump.querySelector("[data-testid=sbp-flag-show]")!);
    expect(focusNodes).toHaveBeenCalledWith([ids[2]]);
    await waitFor(() => expect(status()).toBe("Shot 3"));
  });

  it("shows Covered when nothing is flagged, live as the board changes", async () => {
    const { doc, ids } = board();
    await mount(`root = CoverageFlags("Night ride", ${JSON.stringify(ids)})`, { doc });
    setShot(doc, ids[1]!, { shotType: "close" }, LOCAL);
    await waitFor(() => expect(screen.getByTestId("sbp-covered")).toBeTruthy());
    expect(screen.getByTestId("sbp-chip").textContent).toBe("Covered");
  });
});

describe("ShotStillPicker", () => {
  it("loads the canvas picks and sets the chosen one as the shot's still", async () => {
    const { doc, ids } = board();
    addPick(CANVAS, { itemId: PHOTO.id, role: "background" });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url === `/api/items/${PHOTO.id}` ? Response.json({ item: PHOTO }) : new Response(null, { status: 404 }))));
    await mount(`root = ShotStillPicker("Shot 2", ${JSON.stringify(ids[1])})`, { doc });
    const pick = await screen.findByTestId("sbp-pick");
    expect(pick.getAttribute("data-item")).toBe(PHOTO.id);
    expect(btn("sbp-set-still").disabled).toBe(true);
    fireEvent.click(pick);
    await waitFor(() => expect(screen.getByTestId("sbp-pick-ring")).toBeTruthy());
    fireEvent.click(btn("sbp-set-still"));
    await waitFor(() => expect(status()).toBe("Still set on shot 2"));
    const still = frameChildren(doc, ids[1]!).filter((n) => n.name === STILL_SLOT);
    expect(still).toHaveLength(1);
    expect(still[0]).toMatchObject({ itemId: PHOTO.id, fit: "cover", role: "background" });
    expect(pick.className).toContain("min-h-11");
  });

  it("says so when nothing is picked", async () => {
    const { doc, ids } = board();
    await mount(`root = ShotStillPicker("Shot 1", ${JSON.stringify(ids[0])})`, { doc });
    expect(screen.getByTestId("sbp-no-picks")).toBeTruthy();
    expect(btn("sbp-set-still").disabled).toBe(true);
  });
});

describe("motion", () => {
  it("rises on the spring normally and only fades under reduced motion", () => {
    expect(statusMotion(false).initial).toEqual({ opacity: 0, y: 4 });
    expect(statusMotion(true).initial).toEqual({ opacity: 0 });
    expect(ringMotion(false).initial).toEqual({ opacity: 0, scale: 0.9 });
    expect(ringMotion(true).initial).toEqual({ opacity: 0 });
    expect(JSON.stringify(ringMotion(true))).not.toMatch(/scale|"y"/);
  });
});
