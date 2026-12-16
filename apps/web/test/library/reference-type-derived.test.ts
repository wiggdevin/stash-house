// @vitest-environment node
// Owner decision 2026-12-14: read-only library rows file under the type chips their tags name (derived at load,
// never stored). User items keep their own `referenceType` only.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildUserItem, getStore } from "@stash/data";
import { FacetsResponseSchema, ItemsPageSchema } from "@stash/schema";
import { fixtureScope } from "../fixture-store";
import * as itemsRoute from "@/app/api/items/route";
import * as itemRoute from "@/app/api/items/[id]/route";
import * as facetRoute from "@/app/api/facets/route";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const lib = join(dirname(process.env.STASH_DB!), "library-derived");
const base = "http://127.0.0.1:5680";
const req = (path: string, method = "GET", body?: unknown) => new Request(base + path, {
  method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
});
const store = () => getStore(fixtureScope());
const row = (id: string, title: string, tags: string[]) => ({
  id, source: "fixture", boards: [], title, tags, kind: "image", file: `${id}.png`, remote: null, poster: null,
  width: 1, height: 1, sourceUrl: "https://example.test/" + id,
});
const libraryText = JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [
  row("lib-logo", "Derived fixture logo", ["Logo", "dark"]),
  row("lib-several", "Derived fixture several", ["poster", "typography", "wordmark"]),
  row("lib-none", "Derived fixture none", ["dark", "minimal", "type:logo"]),
] });

async function list(query: string) {
  const res = await itemsRoute.GET(req("/api/items?" + query));
  expect(res.status).toBe(200);
  return ItemsPageSchema.parse(await res.json());
}
async function facets(query: string) {
  const res = await facetRoute.GET(req("/api/facets?" + query));
  expect(res.status).toBe(200);
  return FacetsResponseSchema.parse(await res.json());
}
const ids = (page: Awaited<ReturnType<typeof list>>) => page.items.map((i) => i.id).sort();
/** Every row of every table in the stored fixture (STASH_DB), read on its own read-only connection. */
function dumpStore(): Record<string, string[]> {
  const db = new DatabaseSync(process.env.STASH_DB!, { readOnly: true });
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map(({ name }) => name);
    return Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}"`).all().map((r) => JSON.stringify(r)).sort()]));
  } finally { db.close(); }
}

let typedUser: string;
let untypedUser: string;
let storeBefore: ReturnType<typeof dumpStore>;
beforeAll(() => {
  mkdirSync(lib);
  writeFileSync(join(lib, "library.json"), libraryText);
  vi.stubEnv("STASH_DATA_HOME", lib);
  const s = store();
  const typed = buildUserItem({ kind: "link", title: "Derived fixture user typed", referenceType: "logo", payload: { url: "https://example.test/typed" } });
  // A user item whose tags would file it if it were a library row: it must stay unfiled.
  const untyped = buildUserItem({ kind: "link", title: "Derived fixture user untyped", tags: ["logo", "typography", "print"], payload: { url: "https://example.test/untyped" } });
  s.putItem(typed);
  s.putItem(untyped);
  typedUser = typed.id;
  untypedUser = untyped.id;
  storeBefore = dumpStore();
});
afterAll(() => { store().close(); vi.unstubAllEnvs(); });

describe("type filter and facets with derived library types", () => {
  const q = "q=Derived%20fixture";

  it("matches a library row under each derived type and a user item only by its own referenceType", async () => {
    expect(ids(await list(`${q}&type=logo`))).toEqual(["lib-logo", "lib-several", typedUser].sort());
    expect(ids(await list(`${q}&type=typography`))).toEqual(["lib-several"]);
    expect(ids(await list(`${q}&type=print`))).toEqual(["lib-several"]);
    expect(ids(await list(`${q}&type=photo`))).toEqual([]);
  });

  it("counts both library rows and user items, a row with several types under each", async () => {
    const counts = await facets(q);
    expect(counts.types).toEqual([
      { type: "logo", count: 3 },
      { type: "typography", count: 1 },
      { type: "print", count: 1 },
    ]);
    expect(counts.total).toBe(5);
    const logo = await facets(`${q}&type=logo`);
    expect(logo.total).toBe(3);
    expect(logo.types).toEqual(counts.types);
  });

  it("keeps a user item without a referenceType unfiled, whatever its tags", async () => {
    for (const type of ["logo", "typography", "print"]) {
      expect(ids(await list(`${q}&type=${type}`))).not.toContain(untypedUser);
    }
    expect(ids(await list(q))).toContain(untypedUser);
    expect((await facets("q=Derived%20fixture%20user%20untyped")).types).toEqual([]);
  });

  it("still refuses a referenceType write on a library row", async () => {
    const res = await itemRoute.PATCH(req("/api/items/lib-none", "PATCH", { referenceType: "logo" }), { params: Promise.resolve({ id: "lib-none" }) });
    expect(res.status).toBe(403);
  });

  it("writes nothing: library.json is unchanged, every stored row keeps its values, summaries carry no type field", async () => {
    expect(storeBefore.items?.length).toBeGreaterThanOrEqual(2);
    for (const type of ["logo", "typography", "print", "photo"]) await list(`${q}&type=${type}`);
    await facets(q);
    await facets(`${q}&type=logo`);
    expect(readFileSync(join(lib, "library.json"), "utf8")).toBe(libraryText);
    expect(dumpStore()).toEqual(storeBefore);
    const page = await list(`${q}&type=logo`);
    expect(page.items.find((i) => i.id === "lib-logo")).not.toHaveProperty("referenceType");
  });
});
