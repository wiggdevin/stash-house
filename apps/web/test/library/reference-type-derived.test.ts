// @vitest-environment node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { buildUserItem, getStore } from "@stash/data";
import { FacetsResponseSchema, ItemsPageSchema } from "@stash/schema";
import * as facetRoute from "@/app/api/facets/route";
import * as itemRoute from "@/app/api/items/[id]/route";
import * as itemsRoute from "@/app/api/items/route";
import { fixtureScope } from "../fixture-store";
import { ctx, send } from "./_helpers";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
const lib = join(dirname(process.env.STASH_DB!), "library-derived");
const store = () => getStore(fixtureScope());
const row = (id: string, title: string, tags: string[]) => ({ id, source: "fixture", boards: [], title, tags, kind: "image", file: `${id}.png`, remote: null, poster: null, width: 1, height: 1, sourceUrl: "https://example.test/" + id });
const libraryText = JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [row("lib-logo", "Derived fixture logo", ["Logo", "dark"]), row("lib-several", "Derived fixture several", ["poster", "typography", "wordmark"]), row("lib-none", "Derived fixture none", ["dark", "minimal", "type:logo"])] });
const dumpStore = () => {
  const db = new DatabaseSync(process.env.STASH_DB!, { readOnly: true });
  try { return Object.fromEntries((db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all().map((r) => JSON.stringify(r)).sort()])); }
  finally { db.close(); }
};
const list = async (q: string) => ItemsPageSchema.parse(await (await itemsRoute.GET(send("/api/items?" + q, "GET"))).json());
const facets = async (q: string) => FacetsResponseSchema.parse(await (await facetRoute.GET(send("/api/facets?" + q, "GET"))).json());
const ids = (p: Awaited<ReturnType<typeof list>>) => p.items.map((i) => i.id).sort();

let typedUser = "", untypedUser = "", storeBefore: ReturnType<typeof dumpStore>;
beforeAll(() => {
  mkdirSync(lib); writeFileSync(join(lib, "library.json"), libraryText); vi.stubEnv("STASH_DATA_HOME", lib);
  const typed = buildUserItem({ kind: "link", title: "Derived fixture user typed", referenceType: "logo", payload: { url: "https://example.test/typed" } });
  const untyped = buildUserItem({ kind: "link", title: "Derived fixture user untyped", tags: ["logo", "typography", "print"], payload: { url: "https://example.test/untyped" } });
  store().putItem(typed); store().putItem(untyped);
  typedUser = typed.id; untypedUser = untyped.id; storeBefore = dumpStore();
});
afterAll(() => { store().close(); vi.unstubAllEnvs(); });

it("derives library reference types read-only, leaves user items strictly explicit, and refuses library PATCH", async () => {
  const q = "q=Derived%20fixture";
  expect(ids(await list(`${q}&type=logo`))).toEqual(["lib-logo", "lib-several", typedUser].sort());
  expect([ids(await list(`${q}&type=typography`)), ids(await list(`${q}&type=print`)), ids(await list(`${q}&type=photo`))]).toEqual([["lib-several"], ["lib-several"], []]);
  const counts = await facets(q);
  expect([counts.total, counts.types]).toEqual([5, [{ type: "logo", count: 3 }, { type: "typography", count: 1 }, { type: "print", count: 1 }]]);
  expect((await facets(`${q}&type=logo`)).total).toBe(3);
  for (const t of ["logo", "typography", "print"]) expect(ids(await list(`${q}&type=${t}`))).not.toContain(untypedUser);
  expect((await facets("q=Derived%20fixture%20user%20untyped")).types).toEqual([]);
  expect((await itemRoute.PATCH(send("/api/items/lib-none", "PATCH", { referenceType: "logo" }), ctx("lib-none"))).status).toBe(403);
  expect(readFileSync(join(lib, "library.json"), "utf8")).toBe(libraryText);
  expect(dumpStore()).toEqual(storeBefore);
  expect((await list(`${q}&type=logo`)).items.find((i) => i.id === "lib-logo")).not.toHaveProperty("referenceType");
});
