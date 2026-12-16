/**
 * Spec 3E on /new: "or paste an image address". The server route is stubbed at the fetch boundary; the form reads the
 * stored copy like a picked file and fills the source address.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FIXTURES } from "@stash/schema/fixtures";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KindForm } from "@/app/(library)/(browse)/new/_components/kind-forms";
import { NewItemForm } from "@/app/(library)/(browse)/new/_components/NewItemForm";
import { emptyDraft, toCreateInput, placeholderResolve, type Draft } from "@/app/(library)/(browse)/new/_lib/draft";

const router = vi.hoisted(() => ({ replace: () => undefined, push: () => undefined, refresh: () => undefined }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/kinds/registry", () => ({
  KIND_RENDERERS: new Proxy({}, { get: (_, kind) => ({ Card: () => null, label: String(kind) }) }),
}));

let last: Draft = emptyDraft();
function Harness({ on }: { on: boolean }) {
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  last = draft;
  return <KindForm kind="image" draft={draft} set={setDraft} saveByAddress={on} />;
}

type Pending = { url: string; resolve: (r: Response) => void };
let pending: Pending[] = [];
/** Requests other than the fetch by address: file uploads and item creates, with their bodies. */
let sent: { url: string; body: unknown }[] = [];
const stored = (n: number) => ({ media: { root: "store", path: `uploads/u_${String(n).padStart(32, "0")}.png` }, kind: "image", bytes: 4, mime: "image/png" });

beforeEach(() => {
  pending = [];
  sent = [];
  let blobs = 0;
  URL.createObjectURL = () => `blob:test/${++blobs}`;
  URL.revokeObjectURL = () => undefined;
  // jsdom has no image decoder: the size stays unknown, as for an undecodable pick.
  (HTMLImageElement.prototype as { decode?: () => Promise<void> }).decode = () => Promise.resolve();
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (url.includes("/media/")) return Promise.resolve(new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "content-type": "image/png" } }));
    if (url === "/api/boards") return Promise.resolve(Response.json({ boards: [] }));
    if (url === "/api/uploads") {
      sent.push({ url, body: null });
      return Promise.resolve(Response.json(stored(90 + sent.length), { status: 201 }));
    }
    if (url === "/api/items") {
      sent.push({ url, body: JSON.parse(String(init?.body)) });
      return Promise.resolve(Response.json({ item: FIXTURES.image }, { status: 201 }));
    }
    const body = JSON.parse(String(init?.body)) as { url: string };
    return new Promise<Response>((resolve) => pending.push({ url: body.url, resolve }));
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const field = () => screen.queryByTestId("new-image-address") as HTMLInputElement | null;
const button = () => screen.getByTestId("new-image-address-fetch") as HTMLButtonElement;
const source = () => screen.getByTestId("new-source-url") as HTMLInputElement;

it("does not render the address field when the switch is off", () => {
  render(<Harness on={false} />);
  expect(field()).toBeNull();
  expect(screen.queryByTestId("new-image-address-fetch")).toBeNull();
  expect(source()).toBeTruthy();
});

it("a fetched image shows as the picked file and sets the source address; the press is busy meanwhile", async () => {
  render(<Harness on />);
  fireEvent.change(field()!, { target: { value: "https://img.example.com/photos/cat.png" } });
  fireEvent.click(button());
  expect(button().disabled).toBe(true);
  expect(button().textContent).toBe("Fetching…");
  fireEvent.click(button());
  expect(pending).toHaveLength(1);
  await act(async () => pending[0]!.resolve(Response.json(stored(1), { status: 201 })));
  await waitFor(() => expect(last.media).not.toBeNull());
  expect(last.media!.file.name).toBe("cat.png");
  expect(last.media!.kind).toBe("image");
  expect(screen.getByText("cat.png")).toBeTruthy();
  expect(source().value).toBe("https://img.example.com/photos/cat.png");
  expect(button().disabled).toBe(false);
  // The item body carries the address as sourceUrl.
  expect(toCreateInput("image", last, placeholderResolve, null)).toMatchObject({ sourceUrl: "https://img.example.com/photos/cat.png" });
  // The source address stays editable.
  fireEvent.change(source(), { target: { value: "https://img.example.com/page" } });
  expect(last.sourceUrl).toBe("https://img.example.com/page");
});

it("shows a refusal in plain words under the field", async () => {
  render(<Harness on />);
  fireEvent.change(field()!, { target: { value: "http://127.0.0.1:5620/favicon.ico" } });
  fireEvent.click(button());
  await act(async () => pending[0]!.resolve(Response.json({ error: "the address is not public" }, { status: 400 })));
  const error = await screen.findByTestId("new-image-address-error");
  expect(error.textContent).toBe("Could not fetch that image: the address is not public.");
  expect(last.media).toBeNull();
  expect(last.sourceUrl).toBe("");
});

it("refuses text that is not an http(s) address without a request", () => {
  render(<Harness on />);
  fireEvent.change(field()!, { target: { value: "ftp://example.com/a.png" } });
  fireEvent.click(button());
  expect(pending).toHaveLength(0);
  expect(screen.getByTestId("new-image-address-error").textContent).toMatch(/http:\/\/ or https:\/\//);
});

it("a pasted address on the file area fetches it, and the newest request wins", async () => {
  render(<Harness on />);
  const area = screen.getByRole("button", { name: "Choose an image" });
  fireEvent.change(field()!, { target: { value: "https://img.example.com/old.png" } });
  fireEvent.click(button());
  fireEvent.paste(area, { clipboardData: { getData: () => " https://img.example.com/new.png " } });
  expect(pending.map((p) => p.url)).toEqual(["https://img.example.com/old.png", "https://img.example.com/new.png"]);
  await act(async () => pending[1]!.resolve(Response.json(stored(2), { status: 201 })));
  await waitFor(() => expect(last.media?.file.name).toBe("new.png"));
  // The older answer arrives late and is dropped.
  await act(async () => pending[0]!.resolve(Response.json(stored(1), { status: 201 })));
  await new Promise((r) => setTimeout(r, 20));
  expect(last.media?.file.name).toBe("new.png");
  expect(last.sourceUrl).toBe("https://img.example.com/new.png");
});

it("plain text pasted on the file area is ignored", () => {
  render(<Harness on />);
  fireEvent.paste(screen.getByRole("button", { name: "Choose an image" }), { clipboardData: { getData: () => "hello" } });
  expect(pending).toHaveLength(0);
});

const pickFile = async (name: string) => {
  const input = screen.getByTestId("new-media-file") as HTMLInputElement;
  const file = new File([new Uint8Array([1])], name, { type: "image/png" });
  await act(async () => {
    fireEvent.change(input, { target: { files: [file] } });
  });
  await waitFor(() => expect(last.media?.file.name).toBe(name));
};

it("removing a fetched image and picking a file clears the fetched source address", async () => {
  render(<Harness on />);
  fireEvent.change(field()!, { target: { value: "https://img.example.com/cat.png" } });
  fireEvent.click(button());
  await act(async () => pending[0]!.resolve(Response.json(stored(1), { status: 201 })));
  await waitFor(() => expect(last.sourceUrl).toBe("https://img.example.com/cat.png"));
  fireEvent.click(screen.getByRole("button", { name: "Remove Choose an image" }));
  expect(last.media).toBeNull();
  expect(last.sourceUrl).toBe("");
  await pickFile("mine.png");
  expect(last.sourceUrl).toBe("");
  expect(toCreateInput("image", last, placeholderResolve, null)).not.toHaveProperty("sourceUrl");
});

it("an address the person typed stays when they pick a file", async () => {
  render(<Harness on={false} />);
  fireEvent.change(source(), { target: { value: "https://example.com/page" } });
  await pickFile("mine.png");
  expect(last.sourceUrl).toBe("https://example.com/page");
});

it("a file picked while a fetch runs wins over the late fetch answer", async () => {
  render(<Harness on />);
  fireEvent.change(field()!, { target: { value: "https://img.example.com/late.png" } });
  fireEvent.click(button());
  await pickFile("picked.png");
  expect(button().disabled).toBe(false);
  await act(async () => pending[0]!.resolve(Response.json(stored(1), { status: 201 })));
  await new Promise((r) => setTimeout(r, 20));
  expect(last.media?.file.name).toBe("picked.png");
  expect(last.sourceUrl).toBe("");
});

// The whole New page form: the draft lives across kind switches, and Save sits in the parent.
function Page() {
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <NewItemForm initialKind="image" saveByAddress />
    </QueryClientProvider>
  );
}
const save = () => screen.getByTestId("new-save") as HTMLButtonElement;
const items = () => sent.filter((r) => r.url === "/api/items").map((r) => r.body as Record<string, unknown>);
const fetchAddress = async (url: string, n: number) => {
  fireEvent.change(field()!, { target: { value: url } });
  fireEvent.click(button());
  await act(async () => pending.at(-1)!.resolve(Response.json(stored(n), { status: 201 })));
  await waitFor(() => expect(source().value).toBe(url));
};
const pickOnPage = async (name: string) => {
  const file = new File([new Uint8Array([1])], name, { type: "image/png" });
  await act(async () => {
    fireEvent.change(screen.getByTestId("new-media-file"), { target: { files: [file] } });
  });
  await waitFor(() => expect(screen.getByText(name)).toBeTruthy());
};

it("after a kind switch, replacing a fetched image still clears its fetched source address", async () => {
  render(<Page />);
  await fetchAddress("https://img.example.com/a.png", 1);
  fireEvent.click(screen.getByTestId("new-kind-prompt"));
  fireEvent.click(screen.getByTestId("new-kind-image"));
  expect(source().value).toBe("https://img.example.com/a.png");
  fireEvent.click(screen.getByRole("button", { name: "Remove Choose an image" }));
  await pickOnPage("b.png");
  expect(source().value).toBe("");
});

it("Save waits while a fetch runs, then sends the fetched image", async () => {
  render(<Page />);
  fireEvent.change(screen.getByTestId("new-title"), { target: { value: "Picture" } });
  await fetchAddress("https://img.example.com/a.png", 1);
  fireEvent.change(field()!, { target: { value: "https://img.example.com/b.png" } });
  fireEvent.click(button());
  expect(save().disabled).toBe(true);
  expect(save().getAttribute("aria-busy")).toBe("true");
  expect(save().textContent).toBe("Waiting for the image…");
  fireEvent.click(save());
  fireEvent.submit(screen.getByTestId("new-item-form"));
  await new Promise((r) => setTimeout(r, 20));
  expect(items()).toHaveLength(0);
  await act(async () => pending.at(-1)!.resolve(Response.json(stored(2), { status: 201 })));
  await waitFor(() => expect(save().disabled).toBe(false));
  fireEvent.click(save());
  await waitFor(() => expect(items()).toHaveLength(1));
  expect(items()[0]).toMatchObject({ sourceUrl: "https://img.example.com/b.png", payload: { media: stored(2).media } });
});

it.each([
  [false, "unreviewed by default"],
  [true, "owned when I made this is ticked"],
])("a fetched image saves with its address and stored upload, no second upload (owned %s: %s)", async (owned) => {
  render(<Page />);
  fireEvent.change(screen.getByTestId("new-title"), { target: { value: "Picture" } });
  await fetchAddress("https://img.example.com/a.png", 1);
  if (owned) fireEvent.click(screen.getByTestId("new-owned"));
  fireEvent.click(save());
  await waitFor(() => expect(items()).toHaveLength(1));
  expect(items()[0]).toMatchObject({ kind: "image", owned, sourceUrl: "https://img.example.com/a.png", payload: { media: stored(1).media } });
  // The fetch stored the file: saving uploads nothing (one from-url request, no POST /api/uploads).
  expect(pending).toHaveLength(1);
  expect(sent.filter((r) => r.url.startsWith("/api/uploads"))).toHaveLength(0);
});
