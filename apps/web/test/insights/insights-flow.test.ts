// @vitest-environment node
// A2-A5 and search by image, end to end through the routes with the fake model (never a real Ollama).
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ItemSummary, StashItem } from "@stash/schema";
import { fixtureScope } from "../fixture-store";
import { fakeOllama, syntheticImage } from "./fake-ollama";
import { saver, URL_BASE, useInsightHome } from "./flow-kit";

useInsightHome("flow");
const data = await import("@stash/data");
const { runInsightsPass } = await import("@/insights-server/worker");
const { setOllamaTransport } = await import("@/insights-server/ollama");
const { setQueryFeatureLookup } = await import("@/insights-server/query");
const { analyseQueryImage, ephemeralQueryLookup } = await import("@/insights-server/query-ephemeral");
const { putEphemeral } = await import("@/ephemeral/media");
const { listItems, semanticSearch } = await import("@/library/server/catalog");
const { insightView } = await import("@/library/server/insights");
const items = await import("@/app/api/items/route");
const one = await import("@/app/api/items/[id]/route");
const status = await import("@/app/api/insights/status/route");

let down = false;
const fake = fakeOllama({ down: () => down });
const db = () => data.getIdentityStore().db;
const pass = () => runInsightsPass({ db: db(), transport: fake.transport });
const due = () => db().exec("UPDATE item_insights SET next_at=0");
type Row = ItemSummary & { insight?: { status: string; automatic: string[]; suggestedTitle: string | null } };
type Page = { items: Row[]; pageInfo: { total: number } };
const list = async (q: string): Promise<Page> => {
  const res = await items.GET(new Request(`${URL_BASE}items?${q}`));
  expect(res.status, q).toBe(200);
  return res.json() as Promise<Page>;
};
const ids = (p: { items: { id: string }[] }) => p.items.map((s) => s.id);
const rowOf = async (id: string) => (await list("limit=200")).items.find((s) => s.id === id);
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const patch = (id: string, body: unknown, headers: Record<string, string> = {}) =>
  one.PATCH(new Request(`${URL_BASE}items/${id}`, { method: "PATCH", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), ctx(id));
const RED = () => syntheticImage("E8552A", "F2A03C"), ORANGE = () => syntheticImage("E0602F", "F0A040"), BLUE = () => syntheticImage("2A5BE8", "3C7AF2");

let scope: ReturnType<typeof fixtureScope>, save: (title: string, bytes: Uint8Array) => StashItem;
beforeAll(async () => { scope = fixtureScope(); save = await saver(scope); setOllamaTransport(fake.transport); });
afterAll(() => { setOllamaTransport(null); setQueryFeatureLookup(null); vi.unstubAllEnvs(); });

describe("A2: model down", () => {
  it("saves, filters by colour and finds similar from pixels alone, says partial, and completes later", async () => {
    down = true;
    const a = save("(1) Pinterest", RED()), b = save("(2) Pinterest", ORANGE());
    const first = await pass();
    expect(first.outcomes.partial).toBeGreaterThanOrEqual(2);
    const byColour = await list("colors=E8552A&limit=200");
    expect(ids(byColour)).toContain(a.id);
    const row = byColour.items.find((s) => s.id === a.id)!;
    expect([row.title, row.insight?.status, row.insight?.automatic.includes("colors"), row.insight?.automatic.includes("title")]).toEqual(["(1) Pinterest", "partial", true, false]);
    expect(ids(await list(`similarTo=${b.id}&limit=200`))).toContain(a.id);
    const st = (await (await status.GET(new Request(`${URL_BASE}insights/status`))).json()) as { model: { state: string }; items: { partial: number } };
    expect(st.model.state).toBe("down");
    expect(st.items.partial).toBeGreaterThanOrEqual(2);
    // Nothing has a meaning vector yet: the semantic group answers empty with its coverage, without asking the model.
    const sem = await import("@/app/api/search/semantic/route"), before = fake.calls.length;
    const res = await sem.GET(new Request(`${URL_BASE}search/semantic?q=evening`));
    expect([res.status, ((await res.json()) as { coverage: { analysed: number } }).coverage.analysed, fake.calls.length]).toEqual([200, 0, before]);
    down = false; due();
    expect((await pass()).outcomes.ready).toBeGreaterThanOrEqual(2);
    expect(await rowOf(a.id)).toMatchObject({ title: "Sunset over a calm ocean", insight: { status: "ready" } });
  });
});

describe("A3: the owner's fields win and history is untouched", () => {
  it("never overrides owner fields, honours explicit clears, and leaves item rows and change history byte-identical", async () => {
    const owned = save("(3) Pinterest", RED()), cleared = save("(4) Pinterest", RED());
    expect((await patch(owned.id, { title: "Owner title", tags: ["mine"], colors: ["#112233"] })).status).toBe(200);
    expect((await patch(cleared.id, { tags: [] })).status).toBe(200);
    const tables = db().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'item_insights%' AND name <> 'item_field_marks' AND name NOT LIKE 'sqlite_%'").all().map((r) => String(r.name));
    const snapshot = () => Object.fromEntries(tables.map((t) => [t, JSON.stringify(db().prepare(`SELECT * FROM "${t}"`).all())]));
    const before = snapshot();
    due(); await pass();
    expect(snapshot()).toEqual(before);
    const o = (await rowOf(owned.id))!, c = (await rowOf(cleared.id))!;
    expect([o.title, o.tags, o.colors, o.insight?.automatic, o.insight?.suggestedTitle], JSON.stringify(o)).toEqual(["Owner title", ["mine"], ["#112233"], ["summary"], "Sunset over a calm ocean"]);
    expect([c.tags, c.insight?.automatic.includes("tags"), c.insight?.automatic.includes("title")]).toEqual([[], false, true]);
    const detail = (await (await one.GET(new Request(`${URL_BASE}items/${owned.id}`), ctx(owned.id))).json()) as { item: StashItem; insight: { title: string; suggestedTitle: string } };
    expect([detail.item.title, detail.item.tags, detail.insight.title, detail.insight.suggestedTitle]).toEqual(["Owner title", ["mine"], "Owner title", "Sunset over a calm ocean"]);
  });

  it("an agent edit, analysed, then undone: the undo applies and the listing is as it was before the edit", async () => {
    const store = data.getStore(scope), it0 = save("(5) Pinterest", RED());
    due(); await pass();
    const shown = await rowOf(it0.id);
    const { change } = data.updateItemWithChange(store, { ...store.getItem(it0.id)!, title: "Agent title", tags: [] });
    due(); await pass();
    expect((await rowOf(it0.id))?.title).toBe("Agent title");
    data.revertAgentChange(store, change);
    expect(JSON.stringify(store.getItem(it0.id))).toBe(JSON.stringify(it0));
    expect(await rowOf(it0.id)).toEqual(shown);
  });
});

describe("A4: delete, replaced media, two workers", () => {
  it("delete removes the insight", async () => {
    const x = save("(6) Pinterest", RED());
    due(); await pass();
    const ws = scope.workspaceId;
    expect(data.readInsightRow(db(), ws, x.id)?.status).toBe("ready");
    expect((await one.DELETE(new Request(`${URL_BASE}items/${x.id}`, { method: "DELETE" }), ctx(x.id))).status).toBe(200);
    expect(data.readInsightRow(db(), ws, x.id)).toBeNull();
  });

  it("replaced media stops showing the old picture's fields at once and is analysed again", async () => {
    const store = data.getStore(scope), x = save("(7) Pinterest", RED()), y = save("(8) Pinterest", BLUE());
    due(); await pass();
    expect((await rowOf(x.id))?.title).toBe("Sunset over a calm ocean");
    const yp = store.getItem(y.id)!.payload as Record<string, unknown>;
    expect((await patch(x.id, { payload: { ...(store.getItem(x.id)!.payload as object), media: yp.media, width: yp.width, height: yp.height } })).status).toBe(200);
    const stale = (await rowOf(x.id))!;
    expect([stale.title, stale.insight?.status, stale.tags]).toEqual(["(7) Pinterest", "pending", []]);
    await pass();
    expect((await rowOf(x.id))?.title).toBe("Blue bicycle on a city street");
  });

  it("two passes at once: each item is captioned and published exactly once", async () => {
    const made = [save("(9) Pinterest", RED()), save("(10) Pinterest", BLUE()), save("(11) Pinterest", ORANGE())];
    const chats = () => fake.calls.filter((c) => c.path === "/api/chat").length, before = chats();
    // Two workers as two processes would run them: each pass on its own connection, starting while a third process
    // holds the write lock, so both wait on it (busy timeout) and then race for the same rows.
    const file = db().location()!, second = new DatabaseSync(file);
    second.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
    const holder = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite"); const d = new DatabaseSync(${JSON.stringify(file)});
      d.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE"); process.stdout.write("locked\\n"); setTimeout(() => { d.exec("COMMIT"); d.close(); }, 300);`], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => { holder.stdout!.once("data", () => resolve()); holder.once("exit", (c) => reject(new Error(`lock holder exited ${c}`))); });
    const waited = performance.now();
    const [p1, p2] = await Promise.all([pass(), runInsightsPass({ db: second, transport: fake.transport })]);
    second.close();
    expect(performance.now() - waited).toBeGreaterThan(200); // they did wait on the other process's lock
    expect(chats() - before).toBe(3);
    expect((p1.outcomes.ready ?? 0) + (p2.outcomes.ready ?? 0)).toBe(3);
    for (const m of made) expect(data.readInsightRow(db(), scope.workspaceId, m.id)?.status).toBe("ready");
  });
});

describe("A5: workspace isolation", () => {
  it("another workspace's items, insights and marks never reach this one", async () => {
    // A second workspace of the same user (open mode has no operator to provision one; the rows are the same).
    const now = Date.now();
    db().prepare("INSERT INTO workspaces(id,name,created_at) VALUES ('insights-other','Other',?)").run(now);
    db().prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('insights-other',?,'owner',?,?)").run(scope.userId, now, now);
    const other = { workspaceId: "insights-other", userId: scope.userId }, saveOther = await saver(other);
    const o = saveOther("(12) Pinterest", RED());
    due(); await pass();
    const mine = data.getStore(scope), theirs = data.getStore(other);
    expect(ids(listItems({ nearColor: "e8552a", limit: 200 }, mine))).not.toContain(o.id);
    expect(ids(listItems({ nearColor: "e8552a", limit: 200 }, theirs))).toContain(o.id);
    const myIds = new Set(mine.listItems().map((i) => i.id));
    expect(ids(listItems({ nearColor: "e8552a", limit: 200 }, theirs)).filter((id) => myIds.has(id))).toEqual([]);
    expect(ids(await semanticSearch({ q: "evening sky by the sea", limit: 200 }, mine))).not.toContain(o.id);
    expect(ids(await semanticSearch({ q: "evening sky by the sea", limit: 200 }, theirs))).toContain(o.id);
    expect(insightView(mine).of({ id: o.id } as ItemSummary)).toBeNull();
    expect(data.countInsights(db(), other.workspaceId).ready).toBe(1);
  });
});

describe("search by image", () => {
  it("pending, then ranked by likeness; another user's handle and nonsense are refused alike", async () => {
    setQueryFeatureLookup(ephemeralQueryLookup);
    const red = save("(13) Pinterest", RED()), blue = save("(14) Pinterest", BLUE());
    due(); await pass();
    const held = putEphemeral({ workspaceId: scope.workspaceId, userId: scope.userId }, "query", syntheticImage("E8552A", "F2A03C"));
    const first = await items.GET(new Request(`${URL_BASE}items?imageQueryId=${held.handle}`));
    expect([first.status, first.headers.get("retry-after")]).toEqual([202, "1"]);
    await analyseQueryImage({ workspaceId: scope.workspaceId, userId: scope.userId }, held.handle);
    const ranked = await list(`imageQueryId=${held.handle}&limit=200`);
    expect(ids(ranked)).toContain(red.id);
    expect(ids(ranked)).not.toContain(blue.id);
    expect(ids(ranked).indexOf(red.id)).toBeLessThan(3);
    const foreign = putEphemeral({ workspaceId: scope.workspaceId, userId: "someone-else" }, "query", syntheticImage("E8552A"));
    const a = await items.GET(new Request(`${URL_BASE}items?imageQueryId=${foreign.handle}`)), b = await items.GET(new Request(`${URL_BASE}items?imageQueryId=iq_${"0".repeat(48)}`));
    expect([a.status, b.status]).toEqual([410, 410]);
    expect(await a.json()).toEqual(await b.json());
    expect((await items.GET(new Request(`${URL_BASE}items?imageQueryId=${held.handle}&nearColor=E8552A`))).status).toBe(400);
  });
});
