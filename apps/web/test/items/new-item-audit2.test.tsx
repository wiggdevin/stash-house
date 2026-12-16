/**
 * Audit 2026-12-15 (wave 2) on /new: a failed save after "New board…" reuses the board on retry, a late step-media
 * read keeps edits made meanwhile, and a video with no readable frame is refused instead of saved as no media.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FIXTURES } from "@stash/schema/fixtures";
import type { Board } from "@stash/schema";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KindForm } from "@/app/(library)/(browse)/new/_components/kind-forms";
import { NewItemForm } from "@/app/(library)/(browse)/new/_components/NewItemForm";
import { emptyDraft, validate, type Draft, type LocalMedia } from "@/app/(library)/(browse)/new/_lib/draft";

const router = vi.hoisted(() => ({ replace: () => undefined, push: () => undefined, refresh: () => undefined }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/kinds/registry", () => ({
  KIND_RENDERERS: new Proxy({}, { get: (_, kind) => ({ Card: () => null, label: String(kind) }) }),
}));
const read = vi.hoisted(() => ({ fn: null as null | ((f: File) => Promise<unknown>) }));
vi.mock("@/app/(library)/(browse)/new/_lib/client", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/app/(library)/(browse)/new/_lib/client")>();
  return { ...real, readLocalMedia: (f: File) => (read.fn ? read.fn(f) : real.readLocalMedia(f)) };
});

const board = (id: string, title: string): Board => ({
  id,
  slug: id,
  title,
  description: null,
  cover: null,
  origin: "user",
  parentId: null,
  isPrivate: false,
  itemCount: 0,
  createdAt: null,
  updatedAt: null,
});

beforeEach(() => {
  let blobs = 0;
  URL.createObjectURL = () => `blob:test/${++blobs}`;
  URL.revokeObjectURL = () => undefined;
  read.fn = null;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const video = (name: string, poster: boolean): LocalMedia => ({
  file: new File([new Uint8Array([1])], name, { type: "video/mp4" }),
  previewUrl: `blob:test/${name}`,
  kind: "video",
  width: 640,
  height: 360,
  durationS: 2,
  poster: poster ? { file: new File([new Uint8Array([1])], "p.jpg"), previewUrl: "blob:test/p" } : null,
});

describe("New board then a failed save", () => {
  it("a retry reuses the board the first try made", async () => {
    const posts: string[] = [];
    let boards: Board[] = [board("b_old", "Old")];
    let failItems = true;
    const items: { boardId: unknown }[] = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url === "/api/boards" && method === "GET") return Promise.resolve(Response.json({ boards }));
      if (url === "/api/boards" && method === "POST") {
        posts.push(url);
        const b = board(`b_new${posts.length}`, (JSON.parse(String(init?.body)) as { title: string }).title);
        boards = [...boards, b];
        return Promise.resolve(Response.json({ board: b }, { status: 201 }));
      }
      if (url === "/api/items") {
        items.push(JSON.parse(String(init?.body)) as { boardId: unknown });
        if (failItems) return Promise.resolve(Response.json({ error: "Too large" }, { status: 413 }));
        return Promise.resolve(Response.json({ item: FIXTURES.link }, { status: 201 }));
      }
      return Promise.resolve(Response.json({}, { status: 404 }));
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <NewItemForm initialKind="link" />
      </QueryClientProvider>,
    );
    fireEvent.change(screen.getByTestId("new-title"), { target: { value: "A link" } });
    fireEvent.change(screen.getByTestId("new-link-url"), { target: { value: "https://example.com" } });
    await waitFor(() => expect(screen.getByTestId("new-board")).toBeTruthy());
    fireEvent.change(screen.getByTestId("new-board"), { target: { value: "__new" } });
    fireEvent.change(screen.getByTestId("new-board-name"), { target: { value: "Fresh" } });

    fireEvent.submit(screen.getByTestId("new-item-form"));
    await waitFor(() => expect((screen.getByTestId("new-save") as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByTestId("new-errors").textContent).not.toBe("");
    expect(posts).toHaveLength(1);

    failItems = false;
    fireEvent.submit(screen.getByTestId("new-item-form"));
    await waitFor(() => expect(screen.getByTestId("new-save").textContent).toBe("Saving…"));
    await waitFor(() => expect(items).toHaveLength(2));
    expect(posts).toHaveLength(1);
    expect(items.map((b) => b.boardId)).toEqual(["b_new1", "b_new1"]);
  });
});

describe("recipe step media", () => {
  let last: Draft = emptyDraft();
  function Harness() {
    const [draft, setDraft] = useState<Draft>(emptyDraft);
    last = draft;
    return <KindForm kind="recipe" draft={draft} set={setDraft} saveByAddress={false} />;
  }

  it("a step media read that resolves late keeps the steps added and edited meanwhile", async () => {
    let resolve!: (m: LocalMedia) => void;
    read.fn = () => new Promise<LocalMedia>((r) => (resolve = r));
    render(<Harness />);
    const file = new File([new Uint8Array([1])], "clip.mp4", { type: "video/mp4" });
    await act(async () => {
      fireEvent.change(screen.getByTestId("new-recipe-step-1-media"), { target: { files: [file] } });
    });
    fireEvent.click(screen.getByTestId("new-recipe-add-step"));
    fireEvent.change(screen.getByTestId("new-recipe-step-2-title"), { target: { value: "Second" } });
    fireEvent.change(screen.getByTestId("new-recipe-step-1-title"), { target: { value: "First" } });
    await act(async () => resolve(video("clip.mp4", true)));
    await waitFor(() => expect(last.recipe.steps[0]!.media?.file.name).toBe("clip.mp4"));
    expect(last.recipe.steps.map((s) => s.title)).toEqual(["First", "Second"]);
  });
});

describe("a video with no readable frame", () => {
  const base = () => {
    const d = emptyDraft();
    d.title = "T";
    d.recipe.goal = "Goal";
    d.recipe.steps[0]!.title = "Step";
    d.tactic.when = "Always";
    d.tactic.how = "Do it";
    d.link.url = "https://example.com";
    return d;
  };

  it("is refused as a recipe step, the recipe result, or a tactic before or after", () => {
    const step = base();
    step.recipe.steps[0]!.media = video("a.mov", false);
    const result = base();
    result.recipe.result = video("b.mov", false);
    const before = base();
    before.tactic.before = video("c.mov", false);
    const after = base();
    after.tactic.after = video("d.mov", false);
    for (const [kind, d] of [["recipe", step], ["recipe", result], ["editing-tactic", before], ["editing-tactic", after]] as const) {
      const r = validate(kind, d);
      expect(r.ok, kind).toBe(false);
      if (!r.ok) expect(r.errors.join(" ")).toMatch(/Could not read a frame/);
    }
  });

  it("a frameless video in another kind's section does not block this kind, and a video with a frame passes", () => {
    const d = base();
    d.tactic.before = video("c.mov", false);
    expect(validate("link", d).ok).toBe(true);
    expect(validate("recipe", d).ok).toBe(true);
    d.recipe.result = video("ok.mp4", true);
    expect(validate("recipe", d).ok).toBe(true);
  });
});
