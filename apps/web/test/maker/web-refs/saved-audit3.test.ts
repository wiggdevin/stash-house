// @vitest-environment node
/**
 * Audit 3 (2026-12-15), saved web references: a pick whose item was deleted reads as unsaved again
 * (opus-critic-gap-web-refs-zero-findings-r1-0), and a failed result-set write leaves no item behind, so a retry
 * makes exactly one (astra-data-integrity-r1-5). A failed item write after the set write leaves an id that reads as
 * unsaved, and its upload is removed. Recorded pages only; nothing goes online.
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebRefSetSchema } from "@stash/schema";
import { BASE, post, tempStore } from "../../agent/server/helpers";
import { fixtureScope } from "../../fixture-store";
import { DETAIL, image, jpeg, LISTING } from "./helpers";

const failSetWrite = vi.hoisted(() => ({ next: false, ids: [] as string[] }));
vi.mock("@/maker/web-refs/sets", async (orig) => {
  const real = await orig<typeof import("@/maker/web-refs/sets")>();
  return {
    ...real,
    writeSet: (set: Parameters<typeof real.writeSet>[0], scope: Parameters<typeof real.writeSet>[1]) => {
      if (failSetWrite.next) {
        failSetWrite.next = false;
        failSetWrite.ids.push(...set.results.flatMap((r) => (r.savedItemId ? [r.savedItemId] : [])));
        throw new Error("ENOSPC: no space left on device");
      }
      return real.writeSet(set, scope);
    },
  };
});

const dir = tempStore("webrefs-audit3");
const { getStore, workspaceMediaPath } = await import("@stash/data");
const { agentGlobals } = await import("@/agent-server/state");
const search = await import("@/app/api/web-references/search/route");
const setRoute = await import("@/app/api/web-references/[setId]/route");
const saveRoute = await import("@/app/api/web-references/[setId]/[index]/save/route");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CLIENT = Symbol.for("stash.web-refs.client");
beforeEach(() => {
  (globalThis as Record<symbol, unknown>)[CLIENT] = { page: async (path: string) => (path.startsWith("/sites/") ? DETAIL() : LISTING()) };
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => image(jpeg(880, 660))));
});
afterEach(() => vi.unstubAllGlobals());

let runN = 0;
async function newSet() {
  const id = `r_${(++runN + 0x3000).toString(16).padStart(32, "0")}`;
  agentGlobals().runs.set(id, { runId: id, closed: false } as never);
  const res = await search.POST(post("/api/web-references/search", { q: "portfolio", limit: 3 }, { "x-stash-agent-run": id }));
  expect(res.status).toBe(200);
  return WebRefSetSchema.parse(await res.json());
}
const params = (setId: string, index = "0") => ({ params: Promise.resolve({ setId, index }) });
const save = (setId: string, index = "0") => saveRoute.POST(new Request(`${BASE}/api/web-references/${setId}/${index}/save`, { method: "POST" }), params(setId, index));
const readSet = async (setId: string) => WebRefSetSchema.parse(await (await setRoute.GET(new Request(`${BASE}/x`), { params: Promise.resolve({ setId }) })).json());
const uploads = () => {
  const d = join(workspaceMediaPath(fixtureScope()), "uploads");
  return existsSync(d) ? readdirSync(d).length : 0;
};

describe("saved web references (audit 3)", () => {
  it("a pick whose item was deleted reads as unsaved and can be saved again", async () => {
    const set = await newSet();
    const first = await save(set.id, "1");
    expect(first.status).toBe(201);
    const { item } = (await first.json()) as { item: { id: string } };
    expect((await readSet(set.id)).results[1]!.savedItemId).toBe(item.id);

    expect(getStore(fixtureScope()).deleteItem(item.id)).not.toBeNull();
    expect((await readSet(set.id)).results[1]!.savedItemId).toBeNull();

    const again = await save(set.id, "1");
    expect(again.status).toBe(201);
    const second = (await again.json()) as { item: { id: string }; already: boolean };
    expect(second.already).toBe(false);
    expect((await readSet(set.id)).results[1]!.savedItemId).toBe(second.item.id);
  });

  it("a failed result-set write leaves no item or upload behind, and the retry makes one item", async () => {
    const set = await newSet();
    const before = uploads();
    failSetWrite.next = true;
    expect((await save(set.id, "2")).status).toBe(500);
    expect(failSetWrite.ids).toHaveLength(1);
    expect(getStore(fixtureScope()).getItem(failSetWrite.ids[0]!)).toBeNull();
    expect(uploads()).toBe(before);

    const retry = await save(set.id, "2");
    expect(retry.status).toBe(201);
    expect(uploads()).toBe(before + 1);
  });

  it("a failed item write after the set write removes its upload, reads as unsaved, and the retry saves", async () => {
    const set = await newSet();
    const before = uploads();
    const store = getStore(fixtureScope());
    const put = vi.spyOn(store, "putItem").mockImplementationOnce(() => {
      throw new Error("SQLITE_FULL: database or disk is full");
    });
    try {
      expect((await save(set.id, "0")).status).toBe(500);
      expect(put).toHaveBeenCalledTimes(1);
    } finally {
      put.mockRestore();
    }
    expect(uploads()).toBe(before);
    // The set already names the id; the item behind it does not exist, so the pick reads as unsaved.
    expect((await readSet(set.id)).results[0]!.savedItemId).toBeNull();

    const retry = await save(set.id, "0");
    expect(retry.status).toBe(201);
    const { item, already } = (await retry.json()) as { item: { id: string }; already: boolean };
    expect(already).toBe(false);
    expect(store.getItem(item.id)?.id).toBe(item.id);
    expect((await readSet(set.id)).results[0]!.savedItemId).toBe(item.id);
    expect(uploads()).toBe(before + 1);
  });
});
