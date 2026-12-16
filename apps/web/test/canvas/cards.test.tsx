/**
 * Note and checklist cards in the canvas host (W3 cards slice 1): add from the toolbar, edit in place, tick, add and
 * delete rows, undo, see an agent's write at once, and a Layers row that says what the card is.
 */
import { addCard, addCardRow, agentOrigin, cardView, createCanvasDoc, createFrame, entityProblem, getCard, listCards, LOCAL, removeCardRow, setCardRow } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CanvasHost } from "@/canvas/CanvasHost";
import { moreTool } from "./more-tool";

const SIZE = { width: 1440, height: 900 };
const view = (doc: Y.Doc, id: string) => cardView(getCard(doc, id)!);

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

function renderHost(doc: Y.Doc) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 720, y: 450, zoom: 1 }} />
    </QueryClientProvider>,
  );
}

const typeAndBlur = (el: HTMLElement, value: string) => {
  fireEvent.focus(el);
  fireEvent.change(el, { target: { value } });
  fireEvent.blur(el);
};

describe("note and checklist cards on the canvas", () => {
  it("adds a note from the toolbar, edits title and body in place, and undoes the edit", () => {
    const doc = createCanvasDoc();
    renderHost(doc);
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
    fireEvent.click(screen.getByTestId("canvas-tool-add-note"));
    const [card] = listCards(doc);
    expect(card).toMatchObject({ cardKind: "note", title: "" });
    const node = screen.getByTestId(`canvas-card-${card!.id}`);
    typeAndBlur(within(node).getByTestId("canvas-card-title"), "Plan");
    typeAndBlur(within(node).getByTestId("canvas-card-body-text"), "Ship the cards");
    expect(getCard(doc, card!.id)).toMatchObject({ title: "Plan", body: "Ship the cards" });
    expect(node.getAttribute("aria-label")).toBe("Note · Plan");
    fireEvent.keyDown(screen.getByTestId("canvas-host"), { key: "z", metaKey: true });
    expect(getCard(doc, card!.id)).toMatchObject({ title: "Plan", body: "" });
  });

  it("ticks, edits, adds and deletes checklist rows", () => {
    const doc = createCanvasDoc();
    const id = addCard(doc, { cardKind: "checklist", title: "Today", rows: [{ text: "One" }, { text: "Two" }], x: 0, y: 0 }, LOCAL);
    renderHost(doc);
    const node = screen.getByTestId(`canvas-card-${id}`);
    const [one, two] = view(doc, id).rows!;
    // Tick: a checkbox button that writes `done`.
    const tick = within(node).getByTestId(`canvas-card-tick-${one!.id}`);
    expect(tick.getAttribute("role")).toBe("checkbox");
    fireEvent.click(tick);
    expect(getCard(doc, id)![`row_${one!.id}` as never]).toMatchObject({ text: "One", done: true });
    expect(within(node).getByTestId("canvas-card-progress").textContent).toBe("1/2");
    // Edit a row's text in place.
    typeAndBlur(within(node).getByTestId(`canvas-card-row-text-${two!.id}`), "Two, edited");
    expect(getCard(doc, id)![`row_${two!.id}` as never]).toMatchObject({ text: "Two, edited", done: false });
    // Add a row: it lands at the end and takes focus.
    fireEvent.click(within(node).getByTestId("canvas-card-add-row"));
    const rows = view(doc, id).rows!;
    expect(rows).toHaveLength(3);
    expect(document.activeElement).toBe(within(node).getByTestId(`canvas-card-row-text-${rows[2]!.id}`));
    // Delete a row with its X.
    fireEvent.click(within(node).getByTestId(`canvas-card-delete-${one!.id}`));
    expect(view(doc, id).rows!.map((r) => r.id)).toEqual([two!.id, rows[2]!.id]);
    // Undo puts the deleted row back.
    fireEvent.keyDown(screen.getByTestId("canvas-host"), { key: "z", metaKey: true });
    expect(view(doc, id).rows!.map((r) => r.text)).toEqual(["One", "Two, edited", ""]);
  });

  it("shows an agent's row tick and new row at once, and a locked card is read only", () => {
    const doc = createCanvasDoc();
    const id = addCard(doc, { cardKind: "checklist", title: "Agent list", rows: [{ text: "A" }], x: 0, y: 0 }, LOCAL);
    renderHost(doc);
    const [a] = view(doc, id).rows!;
    act(() => {
      setCardRow(doc, id, a!.id, { done: true }, agentOrigin("dock"));
      addCardRow(doc, id, { text: "From the agent" }, agentOrigin("dock"));
    });
    const node = screen.getByTestId(`canvas-card-${id}`);
    expect(within(node).getByTestId(`canvas-card-tick-${a!.id}`).getAttribute("aria-checked")).toBe("true");
    expect(within(node).getByDisplayValue("From the agent")).toBeTruthy();
    act(() => {
      doc.getMap("artboards").get(id) && (doc.getMap("artboards").get(id) as Y.Map<unknown>).set("locked", true);
    });
    expect((within(node).getByTestId("canvas-card-title") as HTMLInputElement).readOnly).toBe(true);
    expect(within(node).queryByTestId("canvas-card-add-row")).toBeNull();
  });

  it("counts notes and checklists in the canvas status", () => {
    const doc = createCanvasDoc();
    addCard(doc, { cardKind: "note", title: "Note", body: "Text" }, LOCAL);
    renderHost(doc);
    expect(screen.getByTestId("canvas-status").textContent).toBe("Local · 1 item");
    act(() => { addCard(doc, { cardKind: "checklist", rows: [{ text: "Task" }] }, LOCAL); });
    expect(screen.getByTestId("canvas-status").textContent).toBe("Local · 2 items");
  });

  it("fits the view to a canvas that holds only cards", () => {
    const doc = createCanvasDoc();
    const far = addCard(doc, { cardKind: "note", title: "Far", x: 5000, y: 3000 }, LOCAL);
    renderHost(doc);
    expect(screen.queryByTestId(`canvas-card-${far}`)).toBeNull();
    fireEvent.click(screen.getByTestId("canvas-tool-fit"));
    expect(screen.getByTestId(`canvas-card-${far}`)).toBeTruthy();
  });

  it("moves, resizes, deletes, undoes, locks and hides a card through the host like other nodes", () => {
    const doc = createCanvasDoc();
    const id = addCard(doc, { cardKind: "checklist", title: "Host", rows: [{ text: "Keep me" }], x: 0, y: 0 }, LOCAL);
    renderHost(doc);
    const host = screen.getByTestId("canvas-host");
    // jsdom has no layout: give the host its real size so a release lands on the canvas (as in host.test).
    host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1440, bottom: 900, width: 1440, height: 900, x: 0, y: 0, toJSON: () => ({}) });
    const node = () => screen.getByTestId(`canvas-card-${id}`);
    // Select by pressing the card's chrome (not a field), then drag it 40, 30.
    fireEvent.pointerDown(node(), { button: 0, clientX: 720, clientY: 400, pointerId: 1 });
    expect(node().dataset.selected).toBe("true");
    fireEvent.pointerMove(host, { clientX: 760, clientY: 430, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 760, clientY: 430, pointerId: 1 });
    expect(getCard(doc, id)).toMatchObject({ left: 40, top: 30 });
    // Resize from the east handle.
    const w0 = getCard(doc, id)!.width;
    const e = screen.getByTestId(`canvas-card-resize-${id}-e`);
    fireEvent.pointerDown(e, { button: 0, clientX: 900, clientY: 430, pointerId: 2 });
    fireEvent.pointerMove(host, { clientX: 960, clientY: 430, pointerId: 2 });
    fireEvent.pointerUp(host, { clientX: 960, clientY: 430, pointerId: 2 });
    expect(getCard(doc, id)!.width).toBeGreaterThan(w0);
    // Delete with the key, then undo: the card comes back with its row.
    fireEvent.keyDown(host, { key: "Delete" });
    expect(getCard(doc, id)).toBeNull();
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(view(doc, id).rows!.map((r) => r.text)).toEqual(["Keep me"]);
    // Redo deletes it again; undo brings it back once more.
    fireEvent.keyDown(host, { key: "z", metaKey: true, shiftKey: true });
    expect(getCard(doc, id)).toBeNull();
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(view(doc, id).rows!.map((r) => r.text)).toEqual(["Keep me"]);
    // Lock from the toolbar: a drag and Delete do nothing.
    fireEvent.pointerDown(node(), { button: 0, clientX: 760, clientY: 430, pointerId: 3 });
    fireEvent.pointerUp(host, { clientX: 760, clientY: 430, pointerId: 3 });
    fireEvent.click(moreTool("canvas-tool-lock"));
    expect(getCard(doc, id)!.locked).toBe(true);
    const at = { left: getCard(doc, id)!.left, top: getCard(doc, id)!.top };
    fireEvent.pointerDown(node(), { button: 0, clientX: 760, clientY: 430, pointerId: 4 });
    fireEvent.pointerMove(host, { clientX: 820, clientY: 480, pointerId: 4 });
    fireEvent.pointerUp(host, { clientX: 820, clientY: 480, pointerId: 4 });
    fireEvent.keyDown(host, { key: "Delete" });
    expect(getCard(doc, id)).toMatchObject(at);
    // Hidden: not drawn.
    act(() => (doc.getMap("artboards").get(id) as Y.Map<unknown>).set("visible", false));
    expect(screen.queryByTestId(`canvas-card-${id}`)).toBeNull();
  });

  it("a card released over a frame moves on the canvas and never becomes a frame layer", () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "board", presetId: "board-free", x: 600, y: 0, name: "Board" }, LOCAL);
    const id = addCard(doc, { cardKind: "note", title: "Loose", x: 0, y: 0 }, LOCAL);
    const parent = getCard(doc, id)!.parentId;
    renderHost(doc);
    const host = screen.getByTestId("canvas-host");
    host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1440, bottom: 900, width: 1440, height: 900, x: 0, y: 0, toJSON: () => ({}) });
    // World (0, 0) is at screen (720, 450); the frame's centre (600, 0) is at screen (1320, 450).
    fireEvent.pointerDown(screen.getByTestId(`canvas-card-${id}`), { button: 0, clientX: 720, clientY: 450, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 1320, clientY: 450, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 1320, clientY: 450, pointerId: 1 });
    const card = getCard(doc, id)!;
    expect(card.left).toBeGreaterThan(500);
    expect(card.parentId).toBe(parent);
    expect(card.parentId).not.toBe(frameId);
    expect(entityProblem("artboards", id, (doc.getMap("artboards").get(id) as Y.Map<unknown>).toJSON())).toBeNull();
  });

  it("renames and reorders a card from its Layers row", async () => {
    const doc = createCanvasDoc();
    const back = addCard(doc, { cardKind: "note", title: "Back", x: 0, y: 0 }, LOCAL);
    const front = addCard(doc, { cardKind: "note", title: "Front", x: 400, y: 0 }, LOCAL);
    const edit = { doc, run: (_: string, fn: () => void) => fn(), undo: () => {} };
    const { buildLayerRows } = await import("@/canvas/sidebar/layer-tree");
    const { moveAmong, siblingsOf, commitRename, editStart } = await import("@/canvas/sidebar/layer-edit");
    const rows = () => buildLayerRows({ frames: [], children: new Map(), items: [], sections: [], canvasCards: listCards(doc) });
    expect(rows().map((r) => r.name)).toEqual(["Note · Front", "Note · Back"]);
    // Rename writes `name`; the row shows the person's name.
    edit.run("Rename", () => commitRename(doc, editStart(doc, back)!, "Note · Back", "Research"));
    expect(getCard(doc, back)!.name).toBe("Research");
    expect(rows().find((r) => r.id === back)).toMatchObject({ name: "Research", custom: true, resetName: "Note" });
    // Reorder: move Back to the front of its siblings.
    const row = rows().find((r) => r.id === back)!;
    moveAmong(doc, row, siblingsOf(rows(), row).map((r) => r.id), 0);
    expect(rows().map((r) => r.id)).toEqual([back, front]);
  });

  it("lists each card in Layers by what it is", async () => {
    const doc = createCanvasDoc();
    const note = addCard(doc, { cardKind: "note", title: "Brief", x: 0, y: 0 }, LOCAL);
    const list = addCard(doc, { cardKind: "checklist", x: 400, y: 0 }, LOCAL);
    renderHost(doc);
    fireEvent.click(screen.getByTestId("canvas-sidebar-toggle"));
    fireEvent.click(await screen.findByTestId("canvas-sidebar-tab-layers"));
    const noteRow = await screen.findByTestId(`canvas-layer-row-${note}`);
    expect(noteRow.textContent).toContain("Note · Brief");
    expect(noteRow.getAttribute("data-kind")).toBe("canvas-card");
    expect(screen.getByTestId(`canvas-layer-row-${list}`).textContent).toContain("Checklist");
  });
});

describe("card fields keep or drop a draft as the person meant (review WARN 3)", () => {
  function focusTitle(doc: Y.Doc, id: string) {
    renderHost(doc);
    const host = screen.getByTestId("canvas-host");
    host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1440, bottom: 900, width: 1440, height: 900, x: 0, y: 0, toJSON: () => ({}) });
    const node = screen.getByTestId(`canvas-card-${id}`);
    const input = within(node).getByTestId<HTMLInputElement>("canvas-card-title");
    act(() => input.focus());
    fireEvent.change(input, { target: { value: "Draft" } });
    expect(input.value).toBe("Draft");
    return { host, node, input };
  }

  it("Escape cancels the draft and saves nothing", () => {
    const doc = createCanvasDoc();
    const id = addCard(doc, { cardKind: "note", title: "Saved", x: 0, y: 0 }, LOCAL);
    const { input } = focusTitle(doc, id);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(document.activeElement).not.toBe(input);
    expect(getCard(doc, id)?.title).toBe("Saved");
    expect(input.value).toBe("Saved");
  });

  it("audit2: Escape and Enter during IME composition belong to the IME: the draft stays and the field keeps focus", () => {
    const doc = createCanvasDoc();
    const id = addCard(doc, { cardKind: "note", title: "Saved", x: 0, y: 0 }, LOCAL);
    const { input } = focusTitle(doc, id);
    // Escape closes the open candidate (isComposing), then Enter confirms one (the keyCode 229 form some browsers send).
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("Draft");
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(document.activeElement).toBe(input);
    expect(getCard(doc, id)?.title).toBe("Saved");
    // Enter after composition ends commits as before.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(getCard(doc, id)?.title).toBe("Draft");
    expect(document.activeElement).not.toBe(input);
  });

  it("a press on the card chrome saves the draft before the move starts, and the move still runs", () => {
    const doc = createCanvasDoc();
    const id = addCard(doc, { cardKind: "note", title: "Saved", x: 0, y: 0 }, LOCAL);
    const { host, node, input } = focusTitle(doc, id);
    fireEvent.pointerDown(node, { button: 0, clientX: 720, clientY: 400, pointerId: 1 });
    expect(getCard(doc, id)?.title).toBe("Draft");
    // The browser's own blur after the press finds nothing left to save.
    act(() => input.blur());
    fireEvent.pointerMove(host, { clientX: 760, clientY: 430, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 760, clientY: 430, pointerId: 1 });
    expect(getCard(doc, id)).toMatchObject({ title: "Draft", left: 40, top: 30 });
    expect(input.value).toBe("Draft");
    // The title edit and the move are two undo steps.
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(getCard(doc, id)).toMatchObject({ title: "Draft", left: 0, top: 0 });
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    expect(getCard(doc, id)?.title).toBe("Saved");
  });

  it("a press on a resize handle saves the draft first too", () => {
    const doc = createCanvasDoc();
    const id = addCard(doc, { cardKind: "note", title: "Saved", x: 0, y: 0 }, LOCAL);
    const { host, node, input } = focusTitle(doc, id);
    fireEvent.pointerDown(node, { button: 0, clientX: 720, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 720, clientY: 400, pointerId: 1 });
    act(() => input.focus());
    fireEvent.change(input, { target: { value: "Second draft" } });
    fireEvent.pointerDown(screen.getByTestId(`canvas-card-resize-${id}-e`), { button: 0, clientX: 860, clientY: 400, pointerId: 2 });
    expect(getCard(doc, id)?.title).toBe("Second draft");
    fireEvent.pointerUp(host, { clientX: 860, clientY: 400, pointerId: 2 });
  });
});

describe("audit2: a focused field's draft survives its field unmounting", () => {
  function typeBody(doc: Y.Doc, id: string) {
    renderHost(doc);
    const host = screen.getByTestId("canvas-host");
    host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1440, bottom: 900, width: 1440, height: 900, x: 0, y: 0, toJSON: () => ({}) });
    const field = within(screen.getByTestId(`canvas-card-${id}`)).getByTestId<HTMLTextAreaElement>("canvas-card-body-text");
    act(() => field.focus());
    fireEvent.change(field, { target: { value: "Typed, not blurred" } });
    return host;
  }

  it("zooming out until the note is a chip commits the draft", () => {
    const doc = createCanvasDoc();
    const id = addCard(doc, { cardKind: "note", body: "Stored", x: 0, y: 0 }, LOCAL);
    const host = typeBody(doc, id);
    // Zoom 1 to 0.25: the 280-wide note is 70px on screen, a chip.
    fireEvent.wheel(host, { clientX: 720, clientY: 450, deltaY: 100 * Math.log(4), ctrlKey: true });
    expect(screen.getByTestId(`canvas-card-${id}`).getAttribute("data-lod")).toBe("chip");
    expect(getCard(doc, id)?.body).toBe("Typed, not blurred");
    expect(screen.queryByTestId("canvas-error")).toBeNull();
  });

  it("panning the note out of view commits the draft", () => {
    const doc = createCanvasDoc();
    const id = addCard(doc, { cardKind: "note", body: "Stored", x: 0, y: 0 }, LOCAL);
    const host = typeBody(doc, id);
    fireEvent.wheel(host, { clientX: 720, clientY: 450, deltaX: 5000, deltaY: 0 });
    expect(screen.queryByTestId(`canvas-card-${id}`)).toBeNull();
    expect(getCard(doc, id)?.body).toBe("Typed, not blurred");
  });

  it("an agent deleting the card, or a peer removing the row, under a draft writes nothing and shows no error", () => {
    const doc = createCanvasDoc();
    const note = addCard(doc, { cardKind: "note", body: "Stored", x: -200, y: 0 }, LOCAL);
    const list = addCard(doc, { cardKind: "checklist", rows: [{ text: "One" }, { text: "Two" }], x: 200, y: 0 }, LOCAL);
    renderHost(doc);
    const body = within(screen.getByTestId(`canvas-card-${note}`)).getByTestId<HTMLTextAreaElement>("canvas-card-body-text");
    act(() => body.focus());
    fireEvent.change(body, { target: { value: "Draft" } });
    act(() => void window.stash!.canvas!.remove([note]));
    expect(getCard(doc, note)).toBeFalsy();
    expect(screen.queryByTestId("canvas-error")).toBeNull();
    const [one, two] = view(doc, list).rows!;
    const row = within(screen.getByTestId(`canvas-card-${list}`)).getByTestId<HTMLInputElement>(`canvas-card-row-text-${one!.id}`);
    act(() => row.focus());
    fireEvent.change(row, { target: { value: "Draft row" } });
    act(() => void removeCardRow(doc, list, one!.id, agentOrigin("peer")));
    expect(view(doc, list).rows!.map((r) => r.id)).toEqual([two!.id]);
    expect(screen.queryByTestId("canvas-error")).toBeNull();
  });

  it("Backspace on a row cleared in the draft deletes the row and writes nothing else", () => {
    const doc = createCanvasDoc();
    const id = addCard(doc, { cardKind: "checklist", rows: [{ text: "One" }, { text: "Two" }], x: 0, y: 0 }, LOCAL);
    renderHost(doc);
    const [one, two] = view(doc, id).rows!;
    const field = within(screen.getByTestId(`canvas-card-${id}`)).getByTestId<HTMLInputElement>(`canvas-card-row-text-${one!.id}`);
    act(() => field.focus());
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.keyDown(field, { key: "Backspace" });
    expect(view(doc, id).rows!.map((r) => r.id)).toEqual([two!.id]);
    expect(screen.queryByTestId("canvas-error")).toBeNull();
  });
});

describe("a checklist above 100 rows (two people added at the limit at once)", () => {
  it("shows and edits every row, and Add row is off", () => {
    const server = createCanvasDoc();
    const id = addCard(server, { cardKind: "checklist", rows: Array.from({ length: 99 }, (_, i) => ({ text: `row ${i}` })), x: 0, y: 0 }, LOCAL);
    const fork = () => {
      const d = createCanvasDoc();
      Y.applyUpdate(d, Y.encodeStateAsUpdate(server));
      return d;
    };
    const doc = fork(),
      peer = fork();
    addCardRow(doc, id, { text: "mine" }, LOCAL);
    addCardRow(peer, id, { text: "theirs" }, LOCAL);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)));
    renderHost(doc);
    const node = screen.getByTestId(`canvas-card-${id}`);
    const rows = view(doc, id).rows;
    expect(rows).toHaveLength(101);
    for (const r of rows) expect(within(node).getByTestId(`canvas-card-row-text-${r.id}`)).toBeTruthy();
    expect(within(node).getByTestId("canvas-card-progress").textContent).toBe("0/101");
    expect(within(node).queryByTestId("canvas-card-add-row")).toBeNull();
    const last = rows[100]!;
    typeAndBlur(within(node).getByTestId(`canvas-card-row-text-${last.id}`), "edited past the limit");
    fireEvent.click(within(node).getByTestId(`canvas-card-tick-${last.id}`));
    expect(view(doc, id).rows[100]).toMatchObject({ id: last.id, text: "edited past the limit", done: true });
    // Removing two rows brings Add row back.
    fireEvent.click(within(node).getByTestId(`canvas-card-delete-${rows[0]!.id}`));
    expect(within(node).queryByTestId("canvas-card-add-row")).toBeNull();
    fireEvent.click(within(node).getByTestId(`canvas-card-delete-${rows[1]!.id}`));
    expect(within(node).getByTestId("canvas-card-add-row")).toBeTruthy();
  });
});
