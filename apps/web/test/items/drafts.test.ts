// @vitest-environment node
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { addSavesWithChange, getStore, listUnfiledItemIds, revertAgentChange, updateItemWithChange, workspaceMediaPath } from "@stash/data";
import type { StashItem } from "@stash/schema";
import { fixtureScope } from "../fixture-store";
import { post, tempStore, withApproval } from "../agent/server/helpers";

const dir = tempStore("drafts");
// An empty library of its own, so the listing is checked in CI too, where there is no real one.
mkdirSync(join(dir, "library"));
writeFileSync(join(dir, "library/library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [] }));
vi.stubEnv("STASH_DATA_HOME", join(dir, "library"));
const generate = await import("@/app/api/generate/route");
const keep = await import("@/app/api/items/[id]/keep/route");
const itemRoute = await import("@/app/api/items/[id]/route");
const saves = await import("@/app/api/saves/route");
const favorites = await import("@/app/api/favorites/[itemId]/route");
const { listItems } = await import("@/library/server/catalog");
const { inboxPage } = await import("@/library/server/inbox");
const { agentStore, settleJobs } = await import("@/agent-server/state");

const store = () => getStore(fixtureScope());
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const listPage = () => listItems({ limit: 200 }, store()).items.map((i) => i.id);
const listed = (id: string) => store().listItems().some((i) => i.id === id);
const isDraft = (id: string) => store().getItem(id)?.provenance.generation?.draft === true;
async function make(over: object = {}): Promise<string> {
  const res = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "a red chair", sources: [], maxCredits: 1, ...over })));
  const body = (await res.json()) as { job?: { id: string } };
  expect(res.status, JSON.stringify(body)).toBe(202);
  await settleJobs();
  return agentStore(fixtureScope()).getJob(body.job!.id)!.itemId;
}

beforeAll(() => { vi.stubEnv("STASH_GEN_DAILY_CAP", "50"); });
afterAll(async () => { await settleJobs(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

describe("a finished picture", () => {
  it("stays out of the library, but in the inbox and on its own page, until it is saved", async () => {
    const id = await make(), before = store().getItem(id)!;
    expect([isDraft(id), listed(id), listPage().includes(id), listUnfiledItemIds(store()).includes(id)]).toEqual([true, false, false, true]);
    expect((await itemRoute.GET(new Request(`http://127.0.0.1/api/items/${id}`), ctx(id))).status).toBe(200);
    const res = await keep.POST(post(`/api/items/${id}/keep`, {}), ctx(id)), { item } = (await res.json()) as { item: StashItem };
    expect([res.status, item.provenance.generation?.draft, item.provenance.generation?.prompt, item.updatedAt]).toEqual([200, undefined, "a red chair", before.updatedAt]);
    expect([listed(id), listPage().includes(id)]).toEqual([true, true]);
    expect((await keep.POST(post(`/api/items/${id}/keep`, {}), ctx(id))).status).toBe(200);
    expect((await keep.POST(post("/api/items/u_none/keep", {}), ctx("u_none"))).status).toBe(404);
  });

  it("is saved when the assistant puts it on a board, and stays saved when that is undone", async () => {
    const id = await make(), board = store().createBoard({ title: "Assistant" });
    const { saves: made } = addSavesWithChange(store(), board.id, [id]);
    store().removeSaves(made.filter((s) => s.itemId === id).map((s) => s.id));
    expect([isDraft(id), listed(id)]).toEqual([false, true]);
  });

  it("is saved by putting it on a board or making it a favorite, and stays saved after", async () => {
    const [a, b] = [await make(), await make()], board = store().createBoard({ title: "Drafts" });
    const res = await saves.POST(post("/api/saves", { boardId: board.id, itemIds: [a] }));
    expect(res.status).toBe(201);
    store().removeSaves(((await res.json()) as { createdIds: string[] }).createdIds);
    for (const f of [favorites.PUT, favorites.DELETE]) await f(post(`/api/favorites/${b}`, {}), { params: Promise.resolve({ itemId: b }) });
    expect([isDraft(a), listed(a), isDraft(b), listed(b)]).toEqual([false, true, false, true]);
  });

  it("is marked in the inbox until it is saved", async () => {
    const id = await make(), entry = () => inboxPage(store(), { limit: 100 })!.entries.find((e) => e.item.id === id);
    expect(entry()?.unsaved).toBe(true);
    await keep.POST(post(`/api/items/${id}/keep`, {}), ctx(id));
    expect([!!entry(), entry()?.unsaved]).toEqual([true, undefined]);
  });

  it("can have an assistant's edit undone after it was saved, and stays saved", async () => {
    const id = await make(), before = store().getItem(id)!, board = store().createBoard({ title: "Edited" });
    const { change } = updateItemWithChange(store(), { ...before, title: "Renamed" });
    const saved = addSavesWithChange(store(), board.id, [id]).saves;
    store().removeSaves(saved.map((s) => s.id));
    revertAgentChange(store(), change);
    expect([store().getItem(id)!.title, isDraft(id), listed(id)]).toEqual([before.title, false, true]);
  });

  it("stays saved when an edit made from an earlier read is written after it was saved", async () => {
    const id = await make(), before = store().getItem(id)!; // as PATCH reads it, before the canvas server saves the picture
    await keep.POST(post(`/api/items/${id}/keep`, {}), ctx(id));
    updateItemWithChange(store(), { ...before, title: "By the assistant" });
    store().putItem({ ...before, title: "By a person" });
    expect([store().getItem(id)!.title, isDraft(id), listed(id)]).toEqual(["By a person", false, true]);
  });

  it("made onto a board is saved at once", async () => {
    const id = await make({ boardId: store().createBoard({ title: "Made here" }).id });
    expect([isDraft(id), listed(id)]).toEqual([false, true]);
  });

  it("goes with its file when it is discarded", async () => {
    const id = await make(), file = workspaceMediaPath(fixtureScope(), (store().getItem(id)!.payload as { media: { path: string } }).media.path);
    expect(existsSync(file)).toBe(true);
    const res = await itemRoute.DELETE(new Request(`http://127.0.0.1/api/items/${id}`, { method: "DELETE" }), ctx(id));
    expect([res.status, store().getItem(id), existsSync(file)]).toEqual([200, null, false]);
  });
});
