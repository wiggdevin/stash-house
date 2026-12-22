// @vitest-environment node
// A1: a save that carries nothing but a generic page title is found by the colour filter, exact colour, similar and a
// semantic text query that shares no word with it, once the insights worker has run. Distractors stay out.
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ItemSummary } from "@stash/schema";
import { fixtureScope } from "../fixture-store";
import { fakeOllama, syntheticImage } from "./fake-ollama";

const home = mkdtempSync(join(dirname(process.env.STASH_DB!), "a1-library-"));
writeFileSync(join(home, "library.json"), JSON.stringify({
  version: 1, generated: "fixture", boards: [{ id: "lib", title: "Library board" }],
  items: [
    { id: "lib-red", source: "fixture", boards: ["lib"], title: "Red poster", tags: ["poster"], kind: "image", file: null, remote: "https://example.test/r.jpg", poster: null, width: 10, height: 10, sourceUrl: "https://example.test/r", colors: ["#C0392B"] },
    { id: "lib-teal", source: "fixture", boards: ["lib"], title: "Teal tile", tags: ["tile"], kind: "image", file: null, remote: "https://example.test/t.jpg", poster: null, width: 10, height: 10, sourceUrl: "https://example.test/t", colors: ["#1ABC9C"] },
  ],
}));
vi.stubEnv("STASH_DATA_HOME", home);

const { getStore, createCredential, getIdentityStore } = await import("@stash/data");
const { saveFromExtension } = await import("@/ext-server/saves");
const items = await import("@/app/api/items/route");
// Absent on the base commit: the test then fails on its first assertion, not on an import.
const worker = await import("@/insights-server/worker").catch(() => null);
const semantic = await import("@/app/api/search/semantic/route").catch(() => null);
const ollama = await import("@/insights-server/ollama").catch(() => null);

const url = "http://127.0.0.1:5591/api/";
const fake = fakeOllama();
type Page = { items: (ItemSummary & { insight?: { status: string; automatic: string[]; suggestedTitle: string | null } })[]; pageInfo: { total: number } };
const list = async (q: string): Promise<Page> => {
  const res = await items.GET(new Request(`${url}items?${q}`));
  expect(res.status, q).toBe(200);
  return res.json() as Promise<Page>;
};
const ids = (p: Page) => p.items.map((s) => s.id);

let target = "", twin = "", blue = "", green = "";
beforeAll(async () => {
  const scope = fixtureScope(), store = getStore(scope);
  const { credential } = createCredential(store, { kind: "extension", name: "a1", browser: "chrome", scopes: ["saves:create"] });
  const save = (pageTitle: string, bytes: Uint8Array) => saveFromExtension(scope, credential, {
    kind: "image", pageUrl: "https://www.pinterest.com/pin/1/", pageTitle, method: "menu", clientSaveId: randomUUID(), extVersion: "1.0.0",
  }, bytes).item.id;
  blue = save("(7) Pinterest", syntheticImage("2A5BE8", "3C7AF2"));
  green = save("(7) Pinterest", syntheticImage("2AB85B", "3CE07A"));
  twin = save("(3) Pinterest", syntheticImage("E0602F", "F0A040"));
  target = save("(7) Pinterest", syntheticImage("E8552A", "F2A03C"));
  ollama?.setOllamaTransport(fake.transport);
  if (worker) await worker.runInsightsPass({ db: getIdentityStore().db, transport: fake.transport });
});
afterAll(() => { ollama?.setOllamaTransport(null); vi.unstubAllEnvs(); });

describe("A1: a save with only a generic page title", () => {
  it("is found by the colour filter, with distractors out", async () => {
    const page = await list("colors=E8552A&limit=200");
    expect(ids(page)).toContain(target);
    expect(ids(page)).not.toContain(blue);
    expect(ids(page)).not.toContain(green);
  });

  it("is ranked first by exact colour, with distractors out", async () => {
    const page = await list("nearColor=E8552A&limit=200");
    expect(ids(page)[0]).toBe(target);
    expect(ids(page)).not.toContain(blue);
    expect(ids(page)).not.toContain(green);
  });

  it("is found as similar to a look-alike that shares no tag with it", async () => {
    const page = await list(`similarTo=${twin}&limit=200`);
    expect(ids(page)).toContain(target);
    expect(ids(page)).not.toContain(blue);
    expect(ids(page)).not.toContain(green);
  });

  it("is found by a semantic query with zero shared words, as a separate group", async () => {
    const q = "evening sky by the sea";
    expect(ids(await list(`q=${encodeURIComponent(q)}&limit=200`))).not.toContain(target);
    expect(semantic).not.toBeNull();
    const res = await semantic!.GET(new Request(`${url}search/semantic?q=${encodeURIComponent(q)}`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Page;
    expect(ids(body)).toContain(target);
    expect(ids(body)).not.toContain(blue);
    expect(ids(body)).not.toContain(green);
  });

  it("shows the generated title in place of the machine-made one and marks automatic fields", async () => {
    const row = (await list("limit=200")).items.find((s) => s.id === target);
    expect(row?.title).toBe("Sunset over a calm ocean");
    expect(row?.insight).toMatchObject({ status: "ready", suggestedTitle: "Sunset over a calm ocean" });
    expect(row?.insight?.automatic).toEqual(expect.arrayContaining(["title", "tags", "colors"]));
    expect(row?.tags).toEqual(["sunset", "ocean", "dusk"]);
  });
});
