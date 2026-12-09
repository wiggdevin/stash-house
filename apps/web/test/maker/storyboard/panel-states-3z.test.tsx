/**
 * 3z WARN 10: blank and disabled storyboard panel states say what to do next. A pinned beat sheet's disabled Make
 * storyboard says "Open chat to make these shots"; the still picker tells "Loading your picks…" from "No images
 * selected", shows why a pick cannot be a still in visible text, marks the shot's current still and asks to choose
 * another, and says "Choose an image first" beside a disabled Set as still.
 */
import { createCanvasDoc, createFrame, joinMake, LOCAL, setFrameMake, type LayerSourceItem } from "@stash/doc";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { storyboardProgram } from "@/genui/lib/storyboard/source";
import { setShotStill } from "@/maker/storyboard/model";
import { StoryboardLivePanel, StoryboardPanelHost } from "@/maker/storyboard/PanelHost";
import { addPick, clearPicks } from "@/maker/picks";

const CANVAS = "c_sbs3z";
const MAKE = "m_" + "7".repeat(32);
const PHOTO: LayerSourceItem = { id: "it_photo", kind: "image", title: "Dusk street", payload: { media: { root: "store", path: "p/photo.png" }, width: 1600, height: 900 } };
const PHOTO2: LayerSourceItem = { id: "it_photo2", kind: "image", title: "Neon sign", payload: { media: { root: "store", path: "p/photo2.png" }, width: 1600, height: 900 } };
const NOTE: LayerSourceItem = { id: "it_note", kind: "note", title: "Script note", payload: { text: "Ride at dusk" } } as unknown as LayerSourceItem;

beforeAll(() => {
  Element.prototype.scrollTo ??= function scrollTo() {};
});
afterEach(() => {
  cleanup();
  clearPicks(CANVAS);
  vi.unstubAllGlobals();
});

function board() {
  const doc = createCanvasDoc();
  const ids = [0, 1].map((i) => {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 2000, y: 0, name: `Shot ${i + 1}` }, LOCAL);
    if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
    else joinMake(doc, id, MAKE, i, LOCAL);
    return id;
  });
  return { doc, ids };
}
const items = new Map([PHOTO, PHOTO2, NOTE].map((i) => [`/api/items/${i.id}`, i]));
function serve(gate?: Promise<void>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      await gate;
      const item = items.get(url);
      return item ? Response.json({ item }) : new Response(null, { status: 404 });
    }),
  );
}
async function picker(doc: ReturnType<typeof createCanvasDoc>, frameId: string) {
  const source = `root = ShotStillPicker("Shot 1", ${JSON.stringify(frameId)})`;
  render(<StoryboardPanelHost doc={doc} canvasId={CANVAS} source={source} program={storyboardProgram(source)!} />);
  await waitFor(() => expect(screen.getByTestId("genui-made-by")).toBeTruthy());
}

describe("3z WARN 10: blank and disabled storyboard states say what to do next", () => {
  it("a pinned beat sheet's disabled Make storyboard says to open the chat (3z WARN 10)", async () => {
    const source = 'root = BeatSheet("Night ride", "sb-wide", [{"caption":"Street at dusk","shotType":"wide"}])';
    const panel = { id: "lp_1", type: "live-panel", source, locked: false } as never;
    render(<StoryboardLivePanel doc={createCanvasDoc()} canvasId={CANVAS} panel={panel} />);
    await waitFor(() => expect(screen.getByTestId("sbp-create")).toBeTruthy());
    const make = screen.getByTestId("sbp-create") as HTMLButtonElement;
    expect(make.disabled).toBe(true);
    expect(screen.getByTestId("sbp-create-why").textContent).toBe("Open chat to make these shots.");
    expect(make.getAttribute("aria-describedby")).toBe("sbp-create-why");
  });

  it("the still picker says Loading your picks… while they load, not No images selected (3z WARN 10)", async () => {
    const { doc, ids } = board();
    let open!: () => void;
    serve(new Promise<void>((r) => (open = r)));
    addPick(CANVAS, { itemId: PHOTO.id, role: "background" });
    await picker(doc, ids[0]!);
    expect(screen.getByTestId("sbp-picks-loading").textContent).toContain("Loading your picks…");
    expect(screen.queryByTestId("sbp-no-picks")).toBeNull();
    open();
    await screen.findByTestId("sbp-pick");
    expect(screen.queryByTestId("sbp-picks-loading")).toBeNull();
  });

  it("no picks reads No images selected (3z WARN 10)", async () => {
    const { doc, ids } = board();
    await picker(doc, ids[0]!);
    expect(screen.getByTestId("sbp-no-picks").textContent).toMatch(/^No images selected\./);
  });

  it("an unusable pick shows its reason as text; a disabled Set as still says Choose an image first (3z WARN 10)", async () => {
    const { doc, ids } = board();
    serve();
    addPick(CANVAS, { itemId: NOTE.id, role: "background" });
    addPick(CANVAS, { itemId: PHOTO.id, role: "background" });
    await picker(doc, ids[0]!);
    await waitFor(() => expect(screen.getAllByTestId("sbp-pick")).toHaveLength(2));
    expect(screen.getAllByTestId("sbp-pick-why")).toHaveLength(1);
    expect(screen.getByTestId("sbp-pick-why").textContent!.length).toBeGreaterThan(0);
    const set = screen.getByTestId("sbp-set-still") as HTMLButtonElement;
    expect(set.disabled).toBe(true);
    expect(screen.getByTestId("sbp-set-still-why").textContent).toBe("Choose an image first.");
    expect(set.getAttribute("aria-describedby")).toBe("sbp-set-still-why");
  });

  it("the shot's applied still is marked Current still and the picker asks to choose another (3z WARN 10)", async () => {
    const { doc, ids } = board();
    expect(setShotStill(doc, MAKE, ids[0]!, PHOTO, null, LOCAL).ok).toBe(true);
    serve();
    addPick(CANVAS, { itemId: PHOTO.id, role: "background" });
    addPick(CANVAS, { itemId: PHOTO2.id, role: "background" });
    await picker(doc, ids[0]!);
    await waitFor(() => expect(screen.getByTestId("sbp-pick-current")).toBeTruthy());
    expect(screen.getByTestId("sbp-current-still").textContent).toBe("Current still: Dusk street. Choose another to replace it.");
    const [current, other] = screen.getAllByTestId("sbp-pick") as HTMLButtonElement[];
    expect(current!.disabled).toBe(true);
    expect(other!.disabled).toBe(false);
    fireEvent.click(other!);
    expect((screen.getByTestId("sbp-set-still") as HTMLButtonElement).disabled).toBe(false);
  });
});
