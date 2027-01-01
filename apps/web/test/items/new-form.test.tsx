import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Board } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KindForm } from "@/app/(library)/(browse)/new/_components/kind-forms";
import { NewItemForm } from "@/app/(library)/(browse)/new/_components/NewItemForm";
import { emptyDraft, placeholderResolve, toCreateInput, type Draft, type LocalMedia } from "@/app/(library)/(browse)/new/_lib/draft";
import { ConnectExtension } from "@/app/(library)/(browse)/connect-extension/ConnectExtension";

const router = vi.hoisted(() => ({ replace: () => undefined, push: () => undefined, refresh: () => undefined }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/kinds/registry", () => ({ KIND_RENDERERS: new Proxy({}, { get: (_, kind) => ({ Card: () => null, label: String(kind) }) }) }));
const read = vi.hoisted(() => ({ fn: null as null | ((f: File) => Promise<unknown>) }));
vi.mock("@/app/(library)/(browse)/new/_lib/client", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/app/(library)/(browse)/new/_lib/client")>();
  return { ...real, readLocalMedia: (f: File) => (read.fn ? read.fn(f) : real.readLocalMedia(f)) };
});

const stored = (n: number) => ({ media: { root: "store", path: `uploads/u_${String(n).padStart(32, "0")}.png` }, kind: "image", bytes: 4, mime: "image/png" });
const mkMedia = (name: string, kind: "image" | "video"): LocalMedia => ({ file: new File([new Uint8Array([1])], name, { type: kind === "video" ? "video/mp4" : "image/png" }), previewUrl: `blob:test/${name}`, kind, width: 640, height: 360, durationS: kind === "video" ? 2 : null, poster: kind === "video" ? { file: new File([new Uint8Array([1])], "p.jpg"), previewUrl: `blob:test/p-${name}` } : null });
const board = (id: string, title: string): Board => ({ id, slug: id, title, description: null, cover: null, origin: "user", parentId: null, isPrivate: false, itemCount: 0, createdAt: null, updatedAt: null });

let pending: { url: string; resolve: (r: Response) => void }[] = [], sent: { url: string; body: unknown }[] = [];

beforeEach(() => {
  pending = []; sent = []; read.fn = null; let blobs = 0;
  URL.createObjectURL = () => `blob:test/${++blobs}`; URL.revokeObjectURL = () => undefined;
  (HTMLImageElement.prototype as { decode?: () => Promise<void> }).decode = () => Promise.resolve();
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (url.includes("/media/")) return Promise.resolve(new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "content-type": "image/png" } }));
    if (url === "/api/boards") return Promise.resolve(Response.json({ boards: [] }));
    if (url === "/api/uploads") { sent.push({ url, body: null }); return Promise.resolve(Response.json(stored(90 + sent.length), { status: 201 })); }
    if (url === "/api/items") { sent.push({ url, body: JSON.parse(String(init?.body)) }); return Promise.resolve(Response.json({ item: FIXTURES.image }, { status: 201 })); }
    return new Promise<Response>((resolve) => pending.push({ url: (JSON.parse(String(init?.body)) as { url: string }).url, resolve }));
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

function renderKind(kind: "image" | "video" | "site-template" | "recipe", saveByAddress = false, initial: Draft = emptyDraft()) {
  const ref = { last: initial };
  function H() { const [d, set] = useState<Draft>(initial); ref.last = d; return <KindForm kind={kind} draft={d} set={set} saveByAddress={saveByAddress} />; }
  render(<H />); return ref;
}
const field = () => screen.queryByTestId("new-image-address") as HTMLInputElement | null;
const btn = () => screen.getByTestId("new-image-address-fetch") as HTMLButtonElement;
const source = () => screen.getByTestId("new-source-url") as HTMLInputElement;
const save = () => screen.getByTestId("new-save") as HTMLButtonElement;
const Page = (props: { initialKind?: "image" | "link" } = {}) => <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><NewItemForm initialKind={props.initialKind ?? "image"} saveByAddress /></QueryClientProvider>;

describe("/new image address", () => {
  it("hides field when off, fetches by address/paste, keeps newest, and clears/keeps sourceUrl properly", async () => {
    renderKind("image", false);
    expect([field(), screen.queryByTestId("new-image-address-fetch")]).toEqual([null, null]);
    fireEvent.change(source(), { target: { value: "https://example.com/page" } });
    await act(async () => fireEvent.change(screen.getByTestId("new-media-file"), { target: { files: [new File([new Uint8Array([1])], "mine.png", { type: "image/png" })] } }));
    await waitFor(() => expect(source().value).toBe("https://example.com/page"));
    cleanup();

    const ref = renderKind("image", true);
    fireEvent.change(field()!, { target: { value: "ftp://example.com/a.png" } }); fireEvent.click(btn());
    expect([pending.length, screen.getByTestId("new-image-address-error").textContent]).toEqual([0, expect.stringMatching(/http:\/\/ or https:\/\//)]);
    fireEvent.paste(screen.getByRole("button", { name: "Choose an image" }), { clipboardData: { getData: () => "hello" } });
    expect(pending).toHaveLength(0);

    fireEvent.change(field()!, { target: { value: "http://127.0.0.1:5620/favicon.ico" } }); fireEvent.click(btn());
    await act(async () => pending.at(-1)!.resolve(Response.json({ error: "the address is not public" }, { status: 400 })));
    expect((await screen.findByTestId("new-image-address-error")).textContent).toBe("Could not fetch that image: the address is not public.");

    fireEvent.change(field()!, { target: { value: "https://img.example.com/old.png" } }); fireEvent.click(btn());
    expect(btn().disabled).toBe(true); fireEvent.click(btn());
    fireEvent.paste(screen.getByRole("button", { name: "Choose an image" }), { clipboardData: { getData: () => " https://img.example.com/new.png " } });
    await act(async () => pending.at(-1)!.resolve(Response.json(stored(2), { status: 201 })));
    await waitFor(() => expect(ref.last.media?.file.name).toBe("new.png"));
    await act(async () => pending.at(-2)!.resolve(Response.json(stored(1), { status: 201 })));
    await new Promise((r) => setTimeout(r, 20));
    expect([ref.last.media?.file.name, ref.last.sourceUrl]).toEqual(["new.png", "https://img.example.com/new.png"]);
    expect(toCreateInput("image", ref.last, placeholderResolve, null)).toMatchObject({ sourceUrl: "https://img.example.com/new.png" });

    fireEvent.click(screen.getByRole("button", { name: "Remove Choose an image" }));
    expect([ref.last.media, ref.last.sourceUrl]).toEqual([null, ""]);

    fireEvent.change(field()!, { target: { value: "https://img.example.com/late.png" } }); fireEvent.click(btn());
    await act(async () => fireEvent.change(screen.getByTestId("new-media-file"), { target: { files: [new File([new Uint8Array([1])], "picked.png", { type: "image/png" })] } }));
    await waitFor(() => expect(ref.last.media?.file.name).toBe("picked.png"));
    await act(async () => pending.at(-1)!.resolve(Response.json(stored(3), { status: 201 })));
    await new Promise((r) => setTimeout(r, 20));
    expect([ref.last.media?.file.name, ref.last.sourceUrl]).toEqual(["picked.png", ""]);
  });

  it("blocks Save while fetching, clears fetched address after kind switch, and avoids re-uploading", async () => {
    const fetchUrl = async (url: string, n: number) => { fireEvent.change(field()!, { target: { value: url } }); fireEvent.click(btn()); await act(async () => pending.at(-1)!.resolve(Response.json(stored(n), { status: 201 }))); await waitFor(() => expect(source().value).toBe(url)); };
    render(<Page />);
    fireEvent.change(screen.getByTestId("new-title"), { target: { value: "Picture" } });
    await fetchUrl("https://img.example.com/a.png", 1);
    fireEvent.click(screen.getByTestId("new-kind-prompt")); fireEvent.click(screen.getByTestId("new-kind-image"));
    expect(source().value).toBe("https://img.example.com/a.png");
    fireEvent.click(screen.getByRole("button", { name: "Remove Choose an image" }));
    expect(source().value).toBe("");

    await fetchUrl("https://img.example.com/a.png", 1);
    fireEvent.change(field()!, { target: { value: "https://img.example.com/b.png" } }); fireEvent.click(btn());
    expect([save().disabled, save().textContent]).toEqual([true, "Waiting for the image…"]);
    fireEvent.submit(screen.getByTestId("new-item-form"));
    expect(sent.filter((r) => r.url === "/api/items")).toHaveLength(0);
    await act(async () => pending.at(-1)!.resolve(Response.json(stored(2), { status: 201 })));
    await waitFor(() => expect(save().disabled).toBe(false));
    fireEvent.click(screen.getByTestId("new-owned")); fireEvent.click(save());
    await waitFor(() => expect(sent.filter((r) => r.url === "/api/items")).toHaveLength(1));
    expect(sent.find((r) => r.url === "/api/items")!.body).toMatchObject({ kind: "image", owned: true, sourceUrl: "https://img.example.com/b.png", payload: { media: stored(2).media } });
    expect(sent.filter((r) => r.url.startsWith("/api/uploads"))).toHaveLength(0);
  });
});

describe("/new problems", () => {
  it("clears validation errors as soon as the field is fixed", async () => {
    render(<Page initialKind="link" />);
    fireEvent.change(screen.getByTestId("new-title"), { target: { value: "A link" } });
    expect(screen.getByTestId("new-errors").textContent).toBe("");
    fireEvent.submit(screen.getByTestId("new-item-form"));
    expect(screen.getByTestId("new-errors").textContent).toBe("Enter a full web address.");
    fireEvent.change(screen.getByTestId("new-link-url"), { target: { value: "https://example.com" } });
    expect(screen.getByTestId("new-errors").textContent).toBe("");
    fireEvent.change(screen.getByTestId("new-link-url"), { target: { value: "nope" } });
    expect(screen.getByTestId("new-errors").textContent).toBe("Enter a full web address.");
  });

  it("says when boards fail to load and tries again", async () => {
    let fail = true;
    vi.stubGlobal("fetch", async () => fail ? Response.json({ error: "Unavailable" }, { status: 503 }) : Response.json({ boards: [board("b_1", "Posters")] }));
    render(<Page />);
    expect((await screen.findByRole("alert")).textContent).toContain("Could not load your boards.");
    expect(screen.queryByTestId("new-board-name")).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect((await screen.findByRole("option", { name: "Posters" })).closest("select")).toBe(screen.getByTestId("new-board"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("creates the first board by name and saves the item to it", async () => {
    let boards: Board[] = [];
    const titles: string[] = [], saved: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (url === "/api/items") { saved.push(body.boardId); return Response.json({ item: FIXTURES.link }, { status: 201 }); }
      if (init?.method !== "POST") return Response.json({ boards });
      titles.push(body.title); boards = [board("b_first", body.title)];
      return Response.json({ board: boards[0] }, { status: 201 });
    });
    render(<Page initialKind="link" />);
    fireEvent.change(screen.getByTestId("new-title"), { target: { value: "A link" } });
    fireEvent.change(screen.getByTestId("new-link-url"), { target: { value: "https://example.com" } });
    fireEvent.change(await screen.findByTestId("new-board-name"), { target: { value: " First board " } });
    expect(screen.queryByTestId("new-board")).toBeNull();
    fireEvent.click(save());
    await waitFor(() => expect(saved).toEqual(["b_first"]));
    expect(titles).toEqual(["First board"]);
  });

  it("marks the chosen kind and passes focus between picking and removing a file", async () => {
    render(<Page />);
    const kinds = screen.getByRole("group", { name: "Kind" });
    expect([...kinds.querySelectorAll("[aria-pressed=true]")].map((chip) => chip.textContent)).toEqual(["image"]);
    read.fn = async (f) => mkMedia(f.name, "video");
    const choose = (name: string) => act(async () => fireEvent.change(screen.getByTestId("new-media-file"), { target: { files: [new File([new Uint8Array([1])], name)] } }));
    await choose("clip.mp4");
    expect((await screen.findByRole("alert")).textContent).toBe("Pick an image file.");
    read.fn = async (f) => mkMedia(f.name, "image");
    screen.getByRole("button", { name: "Choose an image" }).focus();
    await choose("a.png");
    const remove = await screen.findByRole("button", { name: "Remove Choose an image" });
    await waitFor(() => expect(document.activeElement).toBe(remove));
    fireEvent.click(remove);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Choose an image" }));
  });
});

describe("/new races, retries & ConnectExtension", () => {
  it("reuses a newly created board on retry and handles step/media races & sourceUrl clearing", async () => {
    let posts = 0, failItems = true, boards: Board[] = [board("b_old", "Old")];
    const bodies: { boardId: unknown }[] = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url === "/api/boards" && (init?.method ?? "GET") === "GET") return Promise.resolve(Response.json({ boards }));
      if (url === "/api/boards") { const b = board(`b_new${++posts}`, (JSON.parse(String(init?.body)) as { title: string }).title); boards = [...boards, b]; return Promise.resolve(Response.json({ board: b }, { status: 201 })); }
      if (url === "/api/items") { bodies.push(JSON.parse(String(init?.body)) as { boardId: unknown }); return Promise.resolve(failItems ? Response.json({ error: "Too large" }, { status: 413 }) : Response.json({ item: FIXTURES.link }, { status: 201 })); }
      return Promise.resolve(Response.json({}, { status: 404 }));
    });
    render(<Page initialKind="link" />);
    fireEvent.change(screen.getByTestId("new-title"), { target: { value: "A link" } });
    fireEvent.change(screen.getByTestId("new-link-url"), { target: { value: "https://example.com" } });
    await waitFor(() => expect(screen.getByTestId("new-board")).toBeTruthy());
    fireEvent.change(screen.getByTestId("new-board"), { target: { value: "__new" } });
    fireEvent.change(screen.getByTestId("new-board-name"), { target: { value: "Fresh" } });
    fireEvent.submit(screen.getByTestId("new-item-form"));
    await waitFor(() => expect(screen.getByTestId("new-errors").textContent).not.toBe(""));
    failItems = false; fireEvent.submit(screen.getByTestId("new-item-form"));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect([posts, bodies.map((b) => b.boardId)]).toEqual([1, ["b_new1", "b_new1"]]);
    cleanup();

    const resolves = new Map<string, (m: LocalMedia) => void>();
    read.fn = (f) => new Promise<LocalMedia>((r) => resolves.set(f.name, r));
    const rRef = renderKind("recipe");
    await act(async () => fireEvent.change(screen.getByTestId("new-recipe-step-1-media"), { target: { files: [new File([new Uint8Array([1])], "clip.mp4", { type: "video/mp4" })] } }));
    fireEvent.click(screen.getByTestId("new-recipe-add-step"));
    fireEvent.change(screen.getByTestId("new-recipe-step-2-title"), { target: { value: "Second" } });
    fireEvent.change(screen.getByTestId("new-recipe-step-1-title"), { target: { value: "First" } });
    await act(async () => resolves.get("clip.mp4")!(mkMedia("clip.mp4", "video")));
    await waitFor(() => expect(rRef.last.recipe.steps[0]!.media?.file.name).toBe("clip.mp4"));
    expect(rRef.last.recipe.steps.map((s) => s.title)).toEqual(["First", "Second"]);
    cleanup();

    const vRef = renderKind("video");
    for (const name of ["a.mp4", "b.mp4"]) await act(async () => fireEvent.change(screen.getByTestId("new-media-file"), { target: { files: [new File([new Uint8Array([1])], name, { type: "video/mp4" })] } }));
    await act(async () => resolves.get("b.mp4")!(mkMedia("b.mp4", "video")));
    await waitFor(() => expect(vRef.last.media?.file.name).toBe("b.mp4"));
    await act(async () => resolves.get("a.mp4")!(mkMedia("a.mp4", "video")));
    expect(vRef.last.media?.file.name).toBe("b.mp4");
    cleanup();

    const fetched = (): Draft => ({ ...emptyDraft(), media: mkMedia("fetched.png", "image"), sourceUrl: "https://a.example/fetched.png", fetchedSourceUrl: "https://a.example/fetched.png" });
    read.fn = async (f) => mkMedia(f.name, f.type.startsWith("video") ? "video" : "image");
    const sRef = renderKind("site-template", false, fetched());
    await act(async () => fireEvent.change(screen.getByTestId("new-site-shot"), { target: { files: [new File([new Uint8Array([1])], "local.png", { type: "image/png" })] } }));
    await waitFor(() => expect(sRef.last.media?.file.name).toBe("local.png"));
    expect([sRef.last.sourceUrl, sRef.last.fetchedSourceUrl]).toEqual(["", null]);
    cleanup();
    const eRef = renderKind("site-template", false, { ...fetched(), sourceUrl: "https://a.example/edited" });
    fireEvent.click(screen.getByRole("button", { name: "Remove Choose a screenshot" }));
    expect([eRef.last.media, eRef.last.sourceUrl]).toEqual([null, "https://a.example/edited"]);
  });

  it("handles ConnectExtension poll failures, recovery, and persistent action errors", async () => {
    let fail = true;
    vi.stubGlobal("fetch", async () => (fail ? Response.json({ error: "internal error" }, { status: 500 }) : Response.json({ pending: [], tokens: [] })));
    render(<ConnectExtension />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Extension connections are not available."));
    fail = false; await waitFor(() => expect(screen.queryByRole("alert")).toBeNull(), { timeout: 4000 });
    cleanup();

    const pendingPair = [{ pairId: "p1", userCode: "ABCD-EFGH", clientName: "Saver", browser: "chrome", expiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString() }];
    vi.stubGlobal("fetch", async (_u: string, init?: RequestInit) => init?.method === "POST" ? Response.json({ error: "That code expired." }, { status: 409 }) : Response.json({ pending: pendingPair, tokens: [] }));
    render(<ConnectExtension />);
    await waitFor(() => expect(screen.getByTestId("pair-request")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("That code expired."));
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(screen.getByRole("alert").textContent).toBe("That code expired.");
  });
});
