// The chat's own picture card (a stored "generation" event, as an older conversation holds it) over the real item routes
// and a real temporary store: it offers Save, and saving puts the picture in the library list.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage, GenJob, ItemsPage } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { fixtureScope } from "../../fixture-store";
import { hexId, jobOf } from "./helpers";

const dir = mkdtempSync(join(tmpdir(), "stash-chat-card-"));
writeFileSync(join(dir, "library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [] }));
vi.stubEnv("STASH_DATA_HOME", dir);
const { buildUserItem, getStore } = await import("@stash/data");
const items = await import("@/app/api/items/route");
const item = await import("@/app/api/items/[id]/route");
const keep = await import("@/app/api/items/[id]/keep/route");
const { TurnView } = await import("@/agent-ui/ChatPanel");
const { turnsFromMessages } = await import("@/agent-ui/thread");
const { resetDrafts } = await import("@/agent-ui/drafts");

const store = () => getStore(fixtureScope());
let calls: string[] = [];
const request = (path: string, method = "GET") => new Request(`http://127.0.0.1:5351${path}`, { method });
async function serve(input: string, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? "GET", [, id, act] = /^\/api\/items\/([^/?]+)(\/keep)?$/.exec(input) ?? [];
  calls = [...calls, `${method} ${input}`];
  if (!id) return Response.json({ error: "not found" }, { status: 404 });
  const ctx = { params: Promise.resolve({ id: decodeURIComponent(id) }) };
  return act ? keep.POST(request(input, method), ctx) : item.GET(request(input), ctx);
}
beforeEach(() => { calls = []; resetDrafts(); vi.stubGlobal("fetch", vi.fn(serve)); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
afterAll(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

let n = 0;
function made(over: Partial<GenJob> = {}): GenJob {
  const picture = buildUserItem({ kind: "image", title: "A red chair", payload: { media: { root: "store", path: `uploads/${++n}.png` }, width: 64, height: 48 } } as never);
  const job = jobOf({ id: hexId("g", n.toString(16)), itemId: picture.id, provider: "higgsfield", status: "success", ...over });
  store().putItem({ ...picture, provenance: { ...picture.provenance, generation: {
    jobId: job.id, mode: "generate", provider: "higgsfield", model: "test", prompt: job.prompt, sourceItemIds: [], canvasId: job.canvasId, frameId: null,
    ...(job.canvasId ? {} : { draft: true }),
  } } } as never);
  return job;
}
function showInChat(job: GenJob) {
  const message: ChatMessage = { id: "m_1", role: "assistant", text: "", context: null, conversationId: hexId("c", "1"), createdAt: "2026-12-01T00:00:00Z", events: [{ type: "generation", job }] };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } }), refreshed = vi.spyOn(client, "invalidateQueries");
  render(<QueryClientProvider client={client}><TurnView turn={turnsFromMessages([message])[0]!} /></QueryClientProvider>);
  return { card: within(screen.getByTestId("agent-generation-card")), refreshed };
}
const listed = async (id: string) => ((await (await items.GET(request("/api/items?limit=200"))).json()) as ItemsPage).items.some((i) => i.id === id);

it("says a picture is not saved, and Save puts it in the library list", async () => {
  const job = made(), { card, refreshed } = showInChat(job);
  const save = await card.findByRole("button", { name: "Save to library" });
  expect(card.getByText(/Ready · Not in your library yet/)).toBeTruthy();
  expect(card.getByRole("link", { name: "Open" }).getAttribute("href")).toBe(`/i/${job.itemId}`);
  expect(await listed(job.itemId)).toBe(false);
  expect(calls).toEqual([`GET /api/items/${job.itemId}`]); // showing it saves nothing

  fireEvent.click(save);
  await card.findByText(/Ready · In your library/);
  expect(card.queryByRole("button", { name: "Save to library" })).toBeNull();
  expect(await listed(job.itemId)).toBe(true);
  expect(calls.filter((c) => c.startsWith("POST"))).toEqual([`POST /api/items/${job.itemId}/keep`]);
  expect(refreshed.mock.calls.map(([f]) => f?.queryKey?.[0])).toContain("items"); // an open library list reads again
});

it("offers no Save for a picture that is saved, was deleted, is not made yet, or was made for a canvas", async () => {
  const saved = made();
  await keep.POST(request(`/api/items/${saved.itemId}/keep`, "POST"), { params: Promise.resolve({ id: saved.itemId }) });
  const a = showInChat(saved);
  await a.card.findByText(/In your library/);
  expect(a.card.queryByRole("button", { name: "Save to library" })).toBeNull();

  cleanup(); calls = [];
  const gone = { ...made(), itemId: hexId("u", "e") }, b = showInChat(gone);
  await waitFor(() => expect(calls).toEqual([`GET /api/items/${gone.itemId}`]));
  await new Promise((r) => setTimeout(r, 50));
  expect(b.card.queryByText(/library/)).toBeNull();
  expect(b.card.queryByRole("button", { name: "Save to library" })).toBeNull();

  cleanup(); calls = [];
  const c = showInChat(made({ status: "in_progress" })); // no picture yet: nothing to read or save
  expect([c.card.queryByRole("link", { name: "Open" }), c.card.queryByRole("button", { name: "Save to library" }), calls]).toEqual([null, null, []]);

  cleanup();
  const { card } = showInChat(made({ canvasId: "main" }));
  expect(card.queryByRole("button", { name: "Save to library" })).toBeNull();
  expect(card.queryByText(/library/)).toBeNull();
  expect(calls).toEqual([]);
});
