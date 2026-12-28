import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeBoard, wrap } from "./_ui";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/b/b_target", useSearchParams: () => new URLSearchParams() }));

const { BoardTools } = await import("@/library/boards/BoardTools");
const { BoardActionForm, NewBoardForm } = await import("@/library/BoardActions");
const { BoardManager } = await import("@/library/boards/Deletions");
const { SaveButton } = await import("@/library/SaveToBoard");
const { hideToast, showToast, Toaster } = await import("@/library/Toast");
const { Panel } = await import("@/library/Panel");

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("BoardTools sort, duplicate and merge", () => {
  const TARGET = makeBoard("b_target", "Type", { itemCount: 4 });
  function stubTools() {
    const calls: { method: string; url: string; body: unknown }[] = [];
    let sort = "custom";
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET", body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      if (url.endsWith("/prefs")) { if (method === "PUT") sort = (body as { sort: string }).sort; return Response.json({ prefs: { boardId: "b_target", sort, seed: sort === "random" ? 7 : 0 } }); }
      if (url === "/api/boards") return Response.json({ boards: [TARGET, makeBoard("b_a", "Posters", { itemCount: 3 }), makeBoard("b_b", "Grids", { itemCount: 2 }), makeBoard("lib", "Library one", { origin: "library", itemCount: 4 })] });
      if (url.includes("/duplicate")) return Response.json({ preview: url.includes("preview=1"), impact: { sourceId: "b_target", title: "Type copy", items: 4 }, board: url.includes("preview=1") ? null : makeBoard("b_copy", "Type copy", { itemCount: 4 }) }, { status: url.includes("preview=1") ? 200 : 201 });
      if (url.includes("/merge")) return Response.json({ preview: url.includes("preview=1"), impact: { targetId: "b_target", moved: 4, duplicates: 1, deletedBoards: ["b_a", "b_b"], totalAfter: 8 } });
      return Response.json({ error: "not mocked" }, { status: 404 });
    }));
    return calls;
  }

  it("changes sort, reshuffles, and hides duplicate/merge on library boards", async () => {
    const calls = stubTools();
    render(wrap(<BoardTools canDelete board={TARGET} />));
    fireEvent.click(screen.getByTestId("board-more"));
    await waitFor(() => expect(screen.getByTestId("board-sort").getAttribute("aria-label")).toBe("Sort: Custom"));
    fireEvent.click(screen.getByTestId("board-sort"));
    expect(screen.getByRole("radio", { name: "Custom" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByTestId("board-sort-random"));
    fireEvent.click(screen.getByTestId("board-more"));
    await waitFor(() => expect(screen.getByTestId("board-sort").getAttribute("aria-label")).toBe("Sort: Random"));
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ sort: "random" });
    expect(router.refresh).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("board-sort"));
    fireEvent.click(screen.getByTestId("board-sort-reshuffle"));
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT")).toHaveLength(2));
    cleanup();
    render(wrap(<BoardTools canDelete board={makeBoard("lib", "Library one", { origin: "library" })} />));
    fireEvent.click(screen.getByTestId("board-more"));
    expect(within(screen.getByTestId("board-more-menu")).getAllByRole("button")).toEqual([screen.getByTestId("board-sort")]);
  });

  it("groups edits under More, separates Delete last and returns focus after editing", () => {
    stubTools();
    render(wrap(<BoardTools board={TARGET} canDelete />));
    const more = screen.getByTestId("board-more");
    expect(screen.getAllByRole("button")).toEqual([more]);
    fireEvent.click(more);
    const menu = screen.getByTestId("board-more-menu"), remove = screen.getByTestId("board-delete");
    expect(within(menu).queryByRole("button", { name: /^(Select all|Select loaded|Clear all)/ })).toBeNull();
    expect(menu.lastElementChild).toBe(remove);
    expect(remove.previousElementSibling).toBe(within(menu).getByRole("separator"));
    expect(remove.classList.contains("text-destructive")).toBe(true);
    fireEvent.click(within(menu).getByTestId("board-rename"));
    expect(document.activeElement).toBe(screen.getByTestId("board-action-input"));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(more);
    expect(screen.queryByTestId("board-more-menu")).toBeNull();
  });

  it("keeps smart rule editing and respects parent and owner restrictions", () => {
    stubTools();
    render(wrap(<BoardTools board={{ ...TARGET, parentId: "parent", kind: "smart" }} canDelete={false} />));
    fireEvent.click(screen.getByTestId("board-more"));
    expect(screen.getByTestId("board-rename")).toBeTruthy();
    for (const id of ["sort", "new-sub", "delete", "merge", "duplicate"]) expect(screen.queryByTestId("board-" + id)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit rule" }));
    expect(screen.getByRole("dialog", { name: "Edit rule" })).toBeTruthy();
  });

  it("previews/confirms duplicate, cancels with Escape, and previews/executes merge", async () => {
    const calls = stubTools();
    render(wrap(<BoardTools canDelete board={TARGET} />));
    fireEvent.click(screen.getByTestId("board-more"));
    fireEvent.click(screen.getByTestId("board-duplicate"));
    await screen.findByTestId("board-duplicate-dialog");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("board-duplicate-dialog")).toBeNull();
    expect(calls.some((c) => c.url.includes("/duplicate") && !c.url.includes("preview=1"))).toBe(false);

    fireEvent.click(screen.getByTestId("board-more"));
    fireEvent.click(screen.getByTestId("board-duplicate"));
    const dupDlg = await screen.findByRole("dialog", { name: 'Duplicate "Type"?' });
    expect(dupDlg.textContent).toContain("Type copy");
    expect(dupDlg.textContent).toContain("4 saves");
    expect(within(dupDlg).getByTestId("board-duplicate-dialog-confirm").classList.contains("ui-danger")).toBe(false);
    fireEvent.click(within(dupDlg).getByTestId("board-duplicate-dialog-confirm"));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/b/b_copy"));

    fireEvent.click(screen.getByTestId("board-more"));
    fireEvent.click(screen.getByRole("button", { name: "Merge boards" }));
    const picker = screen.getByRole("dialog", { name: "Merge boards" });
    await within(picker).findByTestId("board-merge-pick-b_a");
    expect([within(picker).queryByTestId("board-merge-pick-b_target"), within(picker).queryByTestId("board-merge-pick-lib"), (within(picker).getByTestId("board-merge-next") as HTMLButtonElement).disabled]).toEqual([null, null, true]);
    fireEvent.click(within(picker).getByRole("checkbox", { name: /Posters/ }));
    fireEvent.click(within(picker).getByRole("checkbox", { name: /Grids/ }));
    fireEvent.click(within(picker).getByTestId("board-merge-next"));
    const mergeDlg = await screen.findByRole("dialog", { name: 'Merge 2 boards into "Type"?' });
    expect(within(mergeDlg).getByTestId("board-merge-impact").textContent).toBe("4 saves move here, 1 already here is skipped. This board then has 8.");
    expect(calls.find((c) => c.url.includes("/merge?preview=1"))?.body).toEqual({ sourceIds: ["b_a", "b_b"], deleteSources: true });
    expect(within(mergeDlg).getByTestId("board-merge-dialog-confirm").classList.contains("ui-danger")).toBe(true);
    fireEvent.click(within(mergeDlg).getByTestId("board-merge-dialog-confirm"));
    await waitFor(() => expect(calls.some((c) => c.url === "/api/boards/b_target/merge")).toBe(true));
    await waitFor(() => expect(screen.queryByTestId("board-merge-dialog")).toBeNull());
    expect(router.refresh).toHaveBeenCalled();
  });
});

describe("stacked dialogs", () => {
  const level = (el: Element) => Number(/(?:^|\s)z-\[?(\d+)/.exec(el.className)?.[1]);

  it("closes only the inner dialog on Escape", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ boards: [] })));
    const close = vi.fn();
    render(wrap(<Panel title="Actions" close={close}><SaveButton itemIds={["one"]} /></Panel>));
    screen.getByTestId("save-button").focus();
    fireEvent.click(screen.getByTestId("save-button"));
    fireEvent.keyDown(within(screen.getByTestId("save-dialog")).getByTestId("new-board-title"), { key: "Escape" });
    expect(screen.queryByTestId("save-dialog")).toBeNull();
    expect(close).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByTestId("save-button"));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps toast buttons usable above an open dialog", () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ boards: [] })));
    const close = vi.fn(), run = vi.fn();
    render(wrap(<><Panel title="Actions" close={close}><SaveButton itemIds={["one"]} /></Panel><Toaster /></>));
    fireEvent.click(screen.getByTestId("save-button"));
    act(() => showToast({ message: "Removed", action: { label: "Undo", run } }));
    const undo = screen.getByRole("button", { name: "Undo" }), held = document.activeElement;
    expect(level(screen.getByTestId("toast-layer"))).toBeGreaterThan(level(screen.getByTestId("save-dialog-backdrop")));
    fireEvent.pointerDown(undo);
    expect(fireEvent.mouseDown(undo)).toBe(false);
    fireEvent.click(undo);
    expect(run).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("toast")).toBeNull();
    expect(screen.getByTestId("save-dialog")).toBeTruthy();
    expect(close).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(held);
    act(() => hideToast());
  });
});

describe("BoardTools failures", () => {
  it("reports a failed sort and lets a failed merge list be loaded again", async () => {
    let fail = true;
    const others = Array.from({ length: 21 }, (_, i) => makeBoard(`b_${i}`, `Board ${i}`));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/prefs") && !init?.method) return Response.json({ prefs: { boardId: "b_target", sort: "custom", seed: 0 } });
      if (url === "/api/boards" && !fail) return Response.json({ boards: others });
      return Response.json({ error: "boom" }, { status: 500 });
    }));
    render(wrap(<><BoardTools board={makeBoard("b_target", "Type")} canDelete /><Toaster /></>));
    fireEvent.click(screen.getByTestId("board-more"));
    fireEvent.click(screen.getByTestId("board-sort"));
    fireEvent.click(screen.getByTestId("board-sort-newest"));
    expect((await screen.findByTestId("toast")).textContent).toContain("Couldn’t change the sort");
    fireEvent.click(screen.getByTestId("board-more"));
    fireEvent.click(screen.getByTestId("board-merge"));
    await screen.findByText(/Couldn’t load your boards/);
    expect(screen.queryByText("No other boards of yours")).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByTestId("board-merge-pick-b_0");
    for (let i = 0; i < 20; i++) fireEvent.click(screen.getByTestId(`board-merge-pick-b_${i}`));
    expect(screen.getByText("Up to 20 boards at a time")).toBeTruthy();
    expect((screen.getByTestId("board-merge-pick-b_20") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("board-merge-pick-b_0") as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("SaveButton & BoardActions in-flight guards", () => {
  it("blocks overlapping saves while creating/saving a new board and retries failed board loads", async () => {
    const existing = makeBoard("b_existing", "Existing"), created = makeBoard("b_created", "New board"), saves: string[] = [];
    let finishCreate!: (r: Response) => void, finishSave!: (r: Response) => void;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/boards" && init?.method === "POST") return new Promise<Response>((r) => { finishCreate = r; });
      if (url === "/api/boards") return Response.json({ boards: [existing] });
      if (url === "/api/saves") { saves.push(JSON.parse(String(init?.body)).boardId); return new Promise<Response>((r) => { finishSave = r; }); }
      return new Response(null, { status: 404 });
    }));
    render(wrap(<SaveButton itemIds={["u_item"]} />));
    fireEvent.click(screen.getByTestId("save-button"));
    const existingBtn = await screen.findByRole("button", { name: "Save to Existing" }) as HTMLButtonElement;
    const createBtn = screen.getByTestId("new-board-submit") as HTMLButtonElement;
    fireEvent.change(screen.getByTestId("new-board-title"), { target: { value: created.title } });
    fireEvent.click(createBtn);
    await waitFor(() => expect(createBtn.disabled).toBe(true));
    expect(existingBtn.disabled).toBe(true);
    await act(async () => finishCreate(Response.json({ board: created }, { status: 201 })));
    await waitFor(() => expect(saves).toEqual([created.id]));
    fireEvent.change(screen.getByTestId("new-board-title"), { target: { value: "Another" } });
    expect([existingBtn.disabled, createBtn.disabled]).toEqual([true, true]);
    await act(async () => finishSave(Response.json({ saves: [] })));
    await waitFor(() => expect(existingBtn.disabled).toBe(false));
    expect(saves).toEqual([created.id]);

    cleanup();
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/boards" ? (fail ? Response.json({ error: "boom" }, { status: 500 }) : Response.json({ boards: [makeBoard("b_one", "One")] })) : new Response(null, { status: 404 })));
    render(wrap(<SaveButton itemIds={["u_item"]} />));
    fireEvent.click(screen.getByTestId("save-button"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/Could not load your boards/));
    expect(screen.queryByText(/No boards yet/)).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("button", { name: "Save to One" });
  });

  it("ignores duplicate submits while creating a new board or sub-board", async () => {
    const posts: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => url === "/api/boards" && init?.method === "POST" ? (posts.push(String(init.body)), new Promise<Response>(() => {})) : new Response(null, { status: 404 })));
    render(wrap(<NewBoardForm />));
    fireEvent.change(screen.getByTestId("boards-new-title"), { target: { value: "Moodboard" } });
    const form = screen.getByTestId("boards-new-submit").closest("form")!;
    fireEvent.submit(form);
    await waitFor(() => expect(posts).toHaveLength(1));
    fireEvent.submit(form);
    expect([posts.length, (screen.getByTestId("boards-new-submit") as HTMLButtonElement).disabled]).toEqual([1, true]);

    cleanup(); posts.length = 0;
    render(wrap(<BoardTools board={makeBoard("b_parent", "Parent")} canDelete />));
    fireEvent.click(screen.getByTestId("board-more"));
    fireEvent.click(screen.getByTestId("board-new-sub"));
    fireEvent.change(screen.getByTestId("board-action-input"), { target: { value: "Child" } });
    fireEvent.submit(screen.getByTestId("board-action-form"));
    await waitFor(() => expect(posts).toHaveLength(1));
    fireEvent.submit(screen.getByTestId("board-action-form"));
    expect([posts.length, (screen.getByTestId("board-action-submit") as HTMLButtonElement).disabled]).toEqual([1, true]);
  });

  it("keeps a typed board name through selecting boards", () => {
    render(wrap(<BoardManager boards={[{ ...makeBoard("a", "One"), coverUrl: null }]} label="Your boards" />));
    const name = screen.getByTestId("boards-new-title") as HTMLInputElement, hidden = () => name.closest("form")!.classList.contains("hidden");
    fireEvent.change(name, { target: { value: "Half typed" } });
    fireEvent.click(screen.getByRole("button", { name: "More" })); fireEvent.click(screen.getByRole("button", { name: "Select boards" }));
    expect([screen.getByTestId("boards-new-title"), hidden()]).toEqual([name, true]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect([screen.getByTestId("boards-new-title"), name.value, hidden()]).toEqual([name, "Half typed", false]);
  });

  it("clears an old error when a new board name is sent again", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => ++calls % 2 ? Response.json({ error: "boom" }, { status: 500 }) : new Promise<Response>(() => {})));
    for (const [node, input] of [[<NewBoardForm key="new" />, "boards-new-title"],
      [<BoardActionForm key="sub" mode="sub" board={makeBoard("p", "Parent")} close={vi.fn()} />, "board-action-input"]] as const) {
      render(wrap(node));
      const name = screen.getByTestId(input);
      fireEvent.change(name, { target: { value: "Mood" } });
      fireEvent.submit(name.closest("form")!);
      await screen.findByRole("alert");
      fireEvent.submit(name.closest("form")!);
      expect(screen.queryByRole("alert")).toBeNull();
      cleanup();
    }
  });
});
