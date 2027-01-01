// @vitest-environment node
// The mock image provider, made-up pictures, no network. Palettes are given, so this needs no ffmpeg.
import { FAKE_KEY } from "./helpers";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RestyleListResponseSchema, RestyleResponseSchema, type RestyleSet } from "@stash/schema";
import { post, sleep, tempStore } from "../agent/server/helpers";
import { fixtureScope } from "../fixture-store";
import { emptyLibrary, savedImage } from "./helpers";

const look = vi.hoisted(() => ({ palette: [{ hex: "1a4fbc", weight: 0.7 }, { hex: "f5f0e6", weight: 0.3 }] }));
vi.mock("@/insights-server/pixels", async (original) => ({ ...(await original<object>()), pixelStage: async () => ({ width: 64, height: 64, palette: look.palette, descriptor: [], dhash: "0" }) }));

const dir = tempStore("restyle");
emptyLibrary();
const { DatabaseSync } = await import("node:sqlite");
const { getStore, isDraft } = await import("@stash/data");
const { mockProvider, solidPng } = await import("@/agent-server/providers/mock");
const { ProviderError } = await import("@/agent-server/providers/types");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const { localDay } = await import("@/agent-server/costs");
const { resolveSource } = await import("@/agent-server/sources");
const { recoverRestyles, settleRestyles, getRestyle, startRestyle, deleteRestyle, listRestyles } = await import("@/restyle/server/service");
const root = await import("@/app/api/restyle/route"), one = await import("@/app/api/restyle/[id]/route");
const startRoute = await import("@/app/api/restyle/[id]/start/route"), retryRoute = await import("@/app/api/restyle/[id]/retry/route");

const scope = fixtureScope();
let n = 0;
const picture = (title: string, width = 640, height = 480, s = scope) => savedImage(s, title, new Uint8Array(solidPng(width, height, [n++ % 256, n >> 8, 90])), { width, height }).id;
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
type Answer = { status: number; set: RestyleSet; error?: string; code?: string };
const answer = async (res: Response): Promise<Answer> => {
  const body = await res.json();
  return { status: res.status, ...body, ...(body.set ? { set: RestyleResponseSchema.parse(body).set } : {}) };
};
const create = async (layouts: string[], extra: Record<string, unknown> = {}) => answer(await root.POST(post("/api/restyle", { style: { itemId: picture("Style") }, layouts: layouts.map((itemId) => ({ itemId })), ...extra })));
const read = async (id: string) => answer(await one.GET(new Request(`http://127.0.0.1:5351/api/restyle/${id}`), ctx(id)));
const start = async (set: RestyleSet, body: Record<string, unknown> = {}) => answer(await startRoute.POST(post(`/api/restyle/${set.id}/start`, { quoteId: set.quote!.id, total: set.quote!.total, ...body }), ctx(set.id)));
const retry = async (id: string, body: unknown) => answer(await retryRoute.POST(post(`/api/restyle/${id}/retry`, body), ctx(id)));
const finished = async (id: string) => { await settleRestyles(); return (await read(id)).set; };
const states = (s: RestyleSet) => s.rows.map((r) => r.state);
const spent = () => agentStore(scope).spentOn(localDay());
const pictures = (count: number, prefix = "Page") => Array.from({ length: count }, (_, i) => picture(`${prefix} ${i}`));
const until = async (ok: () => boolean) => { for (let i = 0; i < 500 && !ok(); i++) await sleep(10); expect(ok()).toBe(true); };

beforeEach(() => { process.env.STASH_GEN_DAILY_CAP = "10000"; process.env.STASH_MOCK_GEN_CREDITS = "1"; delete process.env.STASH_MOCK_GEN_DELAY_MS; });
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); process.env.STASH_GEN_PROVIDER = "mock"; await settleRestyles(); await settleJobs(); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("price and approval", () => {
  it("prices every layout, makes nothing until the total is approved, then keeps each result as a named library item", async () => {
    const submit = vi.spyOn(mockProvider, "submit"), before = spent(), { status, set } = await create([picture("Wide page", 1600, 900), picture("Long page", 400, 3000)], { notes: "Heavier borders." });
    expect([status, states(set), set.quote!.total, set.quote!.fits, set.quote!.paidRuns, set.quote!.blocked, set.quote!.sharing.judge, submit.mock.calls.length, spent() - before]).toEqual([201, ["quoted", "quoted"], 2, true, true, null, null, 0, 0]);
    expect(set.quote!.items.map((i) => [i.credits, i.aspect])).toEqual([[1, "16:9"], [1, "9:16"]]);
    expect(set.quote!.items[0]!.shapeNote).toBeNull();
    expect(set.quote!.items[1]!.shapeNote).toMatch(/7\.5 times as tall as it is wide.*9:16.*Nothing is cut off/);
    expect(JSON.stringify(set)).not.toMatch(/a_[0-9a-f]{32}/);

    expect((await start(set)).status).toBe(202);
    const done = await finished(set.id);
    expect([states(done), done.active, done.approval, spent() - before]).toEqual([["done", "done"], false, expect.objectContaining({ total: 2, committed: 2 }), 2]);
    const sent = submit.mock.calls[0]![0] as unknown as { mode: string; prompt: string; sourceFiles: string[] };
    expect([sent.mode, sent.sourceFiles.length]).toEqual(["remix", 2]);
    expect(sent.prompt).toMatch(/^The first image is a LAYOUT.*screen design\.\n\nNotes about the style from the person who asked: Heavier borders\.$/s);
    const item = getStore(scope).getItem(done.rows[0]!.resultItemId!)!;
    expect([item.title, item.provenance.generation?.sourceItemIds]).toEqual(["Placeholder: Wide page in the style of Style", [done.rows[0]!.layout.itemId, done.style.itemId]]);
    expect(RestyleListResponseSchema.parse(await (await root.GET(new Request("http://127.0.0.1:5351/api/restyle"))).json()).sets.find((s) => s.id === set.id)).toMatchObject({ rows: 2, done: 2, matched: 0, needsApproval: false, active: false });
  });

  it("starts one approved price once, and only for the total that was shown", async () => {
    const { set } = await create(pictures(2)), before = spent();
    expect(await start(set, { total: 1 })).toMatchObject({ status: 409, code: "estimate_changed" });
    expect(await start(set, { quoteId: "rq_0000000000000000" })).toMatchObject({ status: 409 });
    const both = await Promise.all([start(set), start(set)]);
    expect(both.map((r) => r.status)).toEqual([202, 202]);
    await finished(set.id);
    expect((await start(set)).status).toBe(202);
    await settleRestyles();
    expect(spent() - before).toBe(2);
  });

  it("refuses bad requests, and lists a layout it cannot use without stopping the others", async () => {
    const a = picture("A");
    for (const body of [{ layouts: [] }, { layouts: [{ itemId: a }, { itemId: a, part: null }] }, { style: { itemId: a }, layouts: [{ itemId: a }] }, { layouts: Array.from({ length: 21 }, (_, i) => ({ itemId: `x${i}` })) }, { layouts: [{ itemId: a }], notes: "x".repeat(601) }])
      expect((await root.POST(post("/api/restyle", { style: { itemId: "s" }, ...body }))).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    expect(await create([a], { model: "mock-image-lite" })).toMatchObject({ status: 422 });
    expect(await create(["missing"])).toMatchObject({ status: 404, code: "source_not_found" });
    const { set } = await create(["missing", a]);
    expect(set.quote).toMatchObject({ total: 1, items: [{ credits: null, refused: expect.stringContaining("not found") }, { credits: 1, refused: null }] });
    await start(set);
    expect(states(await finished(set.id))).toEqual(["failed", "done"]);
  });

  it("uses the tested model and settings where the provider has them, and says when paid runs are off", async () => {
    process.env.STASH_GEN_PROVIDER = "higgsfield";
    const { getProvider } = await import("@/agent-server/providers");
    const paid = getProvider("higgsfield"), run = vi.spyOn(paid, "run");
    vi.spyOn(paid, "estimate").mockResolvedValue({ credits: 1.25 });
    const { set } = await create(pictures(15, "Paid"));
    expect(set).toMatchObject({ provider: "higgsfield", model: "gpt_image_2", resolution: "1k", quality: "medium", quote: { total: 18.75, paidRuns: false, blocked: expect.stringContaining("Paid runs are off"), sharing: { provider: expect.stringContaining("higgsfield") } } });
    expect(await start(set)).toMatchObject({ status: 403, code: "paid_run_off" });
    expect((await create([picture("Other model")], { model: "nano_banana_2" })).set).toMatchObject({ model: "nano_banana_2", resolution: "2k", quality: null });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("pictures that cannot be used", () => {
  it("refuses an unreadable style before any layout is priced", async () => {
    const style = picture("Broken style"), estimate = vi.spyOn(mockProvider, "estimate");
    writeFileSync(resolveSource(scope, { itemId: style }).file, "not a picture");
    expect(await create(pictures(2), { style: { itemId: style } })).toMatchObject({ status: 422, code: "source_not_image" });
    expect(estimate).not.toHaveBeenCalled();
  });

  it("takes one picture once, however it is named", async () => {
    const a = picture("Same"), b = picture("Other"), body = (layouts: object[], style: object) => root.POST(post("/api/restyle", { style, layouts }));
    expect(resolveSource(scope, { itemId: a, part: "cover" }).file).toBe(resolveSource(scope, { itemId: a }).file);
    expect((await body([{ itemId: a }, { itemId: a, part: "cover" }], { itemId: b })).status).toBe(400);
    expect((await body([{ itemId: a, part: "cover" }], { itemId: a })).status).toBe(400);
  });
});

describe("spending", () => {
  it("refuses a total over the daily cap, and pauses the rest when the day fills up while it runs", async () => {
    const base = spent();
    process.env.STASH_GEN_DAILY_CAP = String(base + 2);
    const over = (await create(pictures(3))).set;
    expect([over.quote!.fits, over.quote!.spentToday, over.quote!.dailyCap]).toEqual([false, base, base + 2]);
    expect(await start(over)).toMatchObject({ status: 402, code: "cap_exceeded" });
    process.env.STASH_GEN_DAILY_CAP = String(base + 3);
    expect((await start(over)).status).toBe(202);
    process.env.STASH_GEN_DAILY_CAP = String(base + 1);
    const done = await finished(over.id);
    expect([states(done), spent() - base]).toEqual([["done", "paused", "paused"], 1]);
    expect(done.rows[1]!.reason).toMatch(/daily|day's credit limit/);
  });

  it("never sends a row that would go over the approved total after the provider overcharged", async () => {
    const { set } = await create(pictures(6)), real = mockProvider.follow.bind(mockProvider);
    let first = true;
    vi.spyOn(mockProvider, "follow").mockImplementation(async (id, input) => { const over = first; first = false; await sleep(over ? 0 : 150); return { ...(await real(id, input)), credits: over ? 3 : 1 }; });
    const submit = vi.spyOn(mockProvider, "submit");
    await start(set);
    const done = await finished(set.id), a = done.approval!;
    expect([submit.mock.calls.length, a.total, a.committed]).toEqual([4, 6, 6]);
    expect([states(done).filter((s) => s === "done").length, done.rows.filter((r) => r.state === "paused").map((r) => r.reason)]).toEqual([4, Array(2).fill(expect.stringContaining("would go over the 6 credits you approved"))]);
  });

  it("stops only the row whose price rose, and does not retry it", async () => {
    const { set } = await create(pictures(3)), real = mockProvider.estimate.bind(mockProvider), before = spent();
    let calls = 0;
    const estimate = vi.spyOn(mockProvider, "estimate").mockImplementation(async (i) => (++calls === 2 ? { credits: 5 } : real(i)));
    await start(set);
    const done = await finished(set.id);
    expect([states(done), estimate.mock.calls.length, spent() - before]).toEqual([["done", "failed", "done"], 3, 2]);
    expect(done.rows[1]).toMatchObject({ credits: null, reason: "The price changed from 1 to 5 credits after you approved it, so it was not made. Nothing was spent." });
  });

  it("stops only the row whose layout changed after the price", async () => {
    const ids = pictures(3), { set } = await create(ids), before = spent();
    writeFileSync(resolveSource(scope, { itemId: ids[1]! }).file, solidPng(640, 480, [1, 2, 3]));
    await start(set);
    const done = await finished(set.id);
    expect([states(done), done.rows[1]!.reason, spent() - before]).toEqual([["done", "failed", "done"], expect.stringContaining("source images or their rights changed"), 2]);
  });

  it("waits for a place when other generations hold all four", async () => {
    let free!: () => void;
    const held = new Promise<void>((r) => { free = r; }), g = agentGlobals();
    for (const k of ["a", "b", "c", "d"]) { const p: Promise<void> = held.then(() => { g.jobs.delete(k); }); g.jobs.set(k, p); }
    const { set } = await create(pictures(6)), submit = vi.spyOn(mockProvider, "submit");
    await start(set); await sleep(60);
    expect([states((await read(set.id)).set), submit.mock.calls.length]).toEqual([Array(6).fill("queued"), 0]);
    free();
    expect(states(await finished(set.id))).toEqual(Array(6).fill("done"));
  });

  it("waits when a place is taken between the check and the start", async () => {
    const { set } = await create(pictures(1)), g = agentGlobals();
    // A start in progress elsewhere counts as a place, and has no job to wait on.
    g.starting = 4;
    await start(set); await sleep(30);
    expect(states((await read(set.id)).set)).toEqual(["queued"]);
    g.starting = 0;
    expect(states(await finished(set.id))).toEqual(["done"]);
  });

  it("one refused picture does not sink the set", async () => {
    const { set } = await create(pictures(6));
    vi.spyOn(mockProvider, "follow").mockRejectedValueOnce(new ProviderError("provider_rejected", "moderation"));
    await start(set);
    const done = await finished(set.id);
    expect([...states(done)].sort()).toEqual(["done", "done", "done", "done", "done", "failed"]);
    expect(done.approval!.committed).toBe(5);
    expect(done.rows.find((r) => r.state === "failed")).toMatchObject({ credits: 0, resultItemId: null, reason: expect.stringMatching(/refused this picture.*Nothing was spent/) });
  });
});

describe("what can change while a row is being prepared", () => {
  /** Holds the first new pricing of a start open, so a test can act while the row waits for it. */
  const heldStart = async (count: number) => {
    const { set } = await create(pictures(count)), real = mockProvider.estimate.bind(mockProvider), before = spent();
    let go!: () => void, entered!: () => void;
    const gate = new Promise<void>((r) => { go = r; }), waiting = new Promise<void>((r) => { entered = r; });
    vi.spyOn(mockProvider, "estimate").mockImplementationOnce(async (i) => { entered(); await gate; return real(i); });
    const submit = vi.spyOn(mockProvider, "submit");
    await start(set); await waiting;
    return { set, go, before, submit };
  };

  it("sends and spends nothing when the set is deleted meanwhile", async () => {
    const { set, go, before, submit } = await heldStart(2);
    expect(deleteRestyle(scope, set.id)).toEqual({ deleted: true, running: 0 });
    go(); await settleRestyles(); await settleJobs();
    expect([submit.mock.calls.length, spent() - before]).toEqual([0, 0]);
  });

  it("does not send a row that was paused meanwhile, so a new approval cannot pay for it twice", async () => {
    const { set, go, before, submit } = await heldStart(1), store = getStore(scope), body = JSON.parse(store.readRestyleSet(set.id)!);
    Object.assign(body.rows[0], { state: "paused", reason: "The image provider account is out of credits." });
    store.writeRestyleSet({ id: body.id, createdAt: body.createdAt, updatedAt: body.updatedAt, body: JSON.stringify(body) });
    const again = await retry(set.id, { rows: [0] });
    go(); await start(again.set);
    expect([states(await finished(set.id)), submit.mock.calls.length, spent() - before]).toEqual([["done"], 1, 1]);
  });

  it("does not send a row when an earlier one has used up the total meanwhile", async () => {
    const { set, go, submit } = await heldStart(1), store = getStore(scope), body = JSON.parse(store.readRestyleSet(set.id)!);
    body.approval.items[0].used = 1;
    store.writeRestyleSet({ id: body.id, createdAt: body.createdAt, updatedAt: body.updatedAt, body: JSON.stringify(body) });
    go();
    expect([states(await finished(set.id)), submit.mock.calls.length]).toEqual([["paused"], 0]);
  });

  it("keeps the newer price when two are asked for at once", async () => {
    const { set } = await create(pictures(1)), real = mockProvider.estimate.bind(mockProvider);
    await start(set); await finished(set.id);
    let go!: () => void, entered!: () => void;
    const gate = new Promise<void>((r) => { go = r; }), waiting = new Promise<void>((r) => { entered = r; });
    vi.spyOn(mockProvider, "estimate").mockImplementationOnce(async (i) => { entered(); await gate; return real(i); });
    const slow = retry(set.id, { rows: [0], notes: "Older." });
    await waiting;
    const quick = await retry(set.id, { rows: [0], notes: "Newer." });
    go();
    expect([quick.status, (await slow).status, (await read(set.id)).set.quote!.notes]).toEqual([200, 409, "Newer."]);
  });

  it("keeps the newer price even when the older request finishes first", async () => {
    const { set } = await create(pictures(1)), real = mockProvider.estimate.bind(mockProvider);
    await start(set); await finished(set.id);
    let releaseFirst!: () => void, releaseSecond!: () => void;
    let firstIn!: () => void, secondIn!: () => void;
    const gate1 = new Promise<void>((r) => { releaseFirst = r; });
    const gate2 = new Promise<void>((r) => { releaseSecond = r; });
    const entered1 = new Promise<void>((r) => { firstIn = r; });
    const entered2 = new Promise<void>((r) => { secondIn = r; });
    vi.spyOn(mockProvider, "estimate")
      .mockImplementationOnce(async (i) => { firstIn(); await gate1; return real(i); })
      .mockImplementationOnce(async (i) => { secondIn(); await gate2; return real(i); });
    const older = retry(set.id, { rows: [0], notes: "Older." });
    await entered1;
    const newer = retry(set.id, { rows: [0], notes: "Newer." });
    await entered2;
    releaseFirst();
    const olderRes = await older;
    releaseSecond();
    const newerRes = await newer;
    expect([olderRes.status, newerRes.status, (await read(set.id)).set.quote!.notes]).toEqual([409, 200, "Newer."]);
  });
});

describe("retry", () => {
  it("prices only the chosen rows again, keeps the old result until that price is approved, then keeps it as an earlier one", async () => {
    const { set } = await create(pictures(3)), before = spent();
    await start(set);
    const done = await finished(set.id), old = done.rows[1]!.resultItemId!;
    expect(await retry(set.id, { rows: [7] })).toMatchObject({ status: 422 });
    const priced = await retry(set.id, { rows: [1], notes: "Darker." });
    expect([priced.status, priced.set.quote!.total, priced.set.quote!.items.map((i) => i.index), states(priced.set), priced.set.rows[1]!.resultItemId, spent() - before]).toEqual([200, 1, [1], ["done", "done", "done"], old, 3]);
    await start(priced.set);
    const again = await finished(set.id);
    expect([again.rows[1]!.earlier, again.rows[1]!.notes, again.rows[1]!.resultItemId === old, again.rows[0]!.earlier, again.approval!.total, spent() - before]).toEqual([[old], "Darker.", false, [], 1, 4]);
    expect(getStore(scope).getItem(old)).toBeTruthy();
  });

  it("waits until the set has finished", async () => {
    process.env.STASH_MOCK_GEN_DELAY_MS = "150";
    const { set } = await create(pictures(1));
    await start(set);
    expect(await retry(set.id, { rows: [0] })).toMatchObject({ status: 409, error: expect.stringContaining("still being made") });
  });
});

describe("restart and delete", () => {
  it("follows rows it had sent and pauses the ones it had not, which then need a new price", async () => {
    process.env.STASH_MOCK_GEN_DELAY_MS = "300";
    const { set } = await create(pictures(6)), before = spent(), submit = vi.spyOn(mockProvider, "submit");
    await start(set);
    await until(() => getRestyle(scope, set.id).rows.filter((r) => r.state === "running").length === 4);
    await until(() => submit.mock.calls.length === 4);
    await sleep(20);
    // A new process: nothing in memory. The old pump is still waiting here, and finds no queued row when it wakes.
    const g = agentGlobals(), oldJobs = [...g.jobs.values()];
    g.jobs.clear(); g.recovered = false;
    Reflect.deleteProperty(globalThis, Symbol.for("stash.gen-approvals")); Reflect.deleteProperty(globalThis, Symbol.for("stash.restyle"));
    recoverRestyles(scope);
    const paused = getRestyle(scope, set.id);
    expect(states(paused)).toEqual(["running", "running", "running", "running", "paused", "paused"]);
    expect(paused.rows[4]!.reason).toMatch(/restarted before this one was sent. Nothing was spent/);
    const done = await finished(set.id);
    await Promise.all(oldJobs); await sleep(50);
    expect([states(done), submit.mock.calls.length, spent() - before, done.approval!.total]).toEqual([["done", "done", "done", "done", "paused", "paused"], 4, 4, 6]);
    expect((await start(set)).set.rows[4]!.state).toBe("paused");
    const again = await retry(set.id, { rows: [4, 5] });
    await start(again.set);
    expect([states(await finished(set.id)), spent() - before]).toEqual([Array(6).fill("done"), 6]);
  });

  it("says a picture may have been charged when the provider cannot be followed after a restart", async () => {
    const { set } = await create(pictures(1));
    vi.spyOn(mockProvider, "submit").mockImplementation(() => new Promise(() => {}));
    await start(set);
    await until(() => { const id = getRestyle(scope, set.id).rows[0]!.jobId; return !!id && agentStore(scope).getJob(id)?.status === "in_progress"; });
    const g = agentGlobals(); g.jobs.clear(); g.recovered = false;
    Reflect.deleteProperty(globalThis, Symbol.for("stash.restyle"));
    recoverRestyles(scope);
    expect((await finished(set.id)).rows[0]).toMatchObject({ state: "failed", credits: 1, reason: "Stash House restarted while this was being made, so its result is unknown. It may have been charged." });
  });

  it("adopts a job that was sent just before the stop, instead of paying for it twice", async () => {
    const { set } = await create(pictures(1)), before = spent();
    await start(set);
    await finished(set.id);
    const store = getStore(scope), body = JSON.parse(store.readRestyleSet(set.id)!);
    Object.assign(body.rows[0], { state: "queued", jobId: null, resultItemId: null, scores: null });
    store.writeRestyleSet({ id: body.id, createdAt: body.createdAt, updatedAt: body.updatedAt, body: JSON.stringify(body) });
    expect(states(await finished(set.id))).toEqual(["running"]);
    expect([states(await finished(set.id)), spent() - before]).toEqual([["done"], 1]);
  });

  it("sends nothing more once a set is deleted, and keeps what was already sent", async () => {
    process.env.STASH_MOCK_GEN_DELAY_MS = "150";
    const { set } = await create(pictures(6)), submit = vi.spyOn(mockProvider, "submit");
    await start(set);
    await until(() => submit.mock.calls.length === 4 && getRestyle(scope, set.id).rows.filter((r) => r.state === "running").length === 4);
    const jobs = getRestyle(scope, set.id).rows.flatMap((r) => (r.jobId ? [r.jobId] : []));
    const res = await one.DELETE(new Request(`http://127.0.0.1:5351/api/restyle/${set.id}`, { method: "DELETE" }), ctx(set.id));
    expect(await res.json()).toEqual({ deleted: true, running: 4 });
    await settleRestyles(); await settleJobs();
    expect([(await read(set.id)).status, submit.mock.calls.length]).toEqual([404, 4]);
    for (const id of jobs) {
      const { itemId } = agentStore(scope).getJob(id)!;
      expect([!!getStore(scope).getItem(itemId), isDraft(getStore(scope), itemId)]).toEqual([true, false]);
    }
  });
});

describe("who may use it", () => {
  it("shows a set to nobody else, and refuses agent runs", async () => {
    const { set } = await create(pictures(1));
    const db = new DatabaseSync(process.env.STASH_DB!), at = new Date().toISOString();
    try {
      db.prepare("INSERT INTO users(id,created_at) VALUES ('someone',?)").run(at);
      db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES (?,'someone','member',?,?)").run(scope.workspaceId, at, at);
      db.prepare("INSERT INTO workspaces(id,name,created_at) VALUES ('elsewhere','Elsewhere',?)").run(at);
      db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('elsewhere',?,'owner',?,?)").run(scope.userId, at, at);
    } finally { db.close(); }
    for (const who of [{ ...scope, userId: "someone" }, { ...scope, workspaceId: "elsewhere" }]) {
      expect(() => getRestyle(who, set.id)).toThrow(/unknown restyle set/);
      expect(() => startRestyle(who, set.id, { quoteId: set.quote!.id, total: 1 })).toThrow(/unknown restyle set/);
      expect(() => deleteRestyle(who, set.id)).toThrow(/unknown restyle set/);
      expect(listRestyles(who)).toEqual([]);
    }
    const run = { "x-stash-agent-run": `r_${"0".repeat(32)}` };
    expect((await startRoute.POST(post(`/api/restyle/${set.id}/start`, { quoteId: set.quote!.id, total: 1 }, run), ctx(set.id))).status).toBe(403);
    expect((await retryRoute.POST(post(`/api/restyle/${set.id}/retry`, { rows: [0] }, run), ctx(set.id))).status).toBe(403);
    expect((await one.DELETE(new Request(`http://127.0.0.1:5351/api/restyle/${set.id}`, { method: "DELETE", headers: run }), ctx(set.id))).status).toBe(403);
    expect((await root.POST(post("/api/restyle", { style: { itemId: "s" }, layouts: [{ itemId: "a" }] }, run))).status).toBe(403);
    expect(states((await read(set.id)).set)).toEqual(["quoted"]);
  });

  it("says which migration to run when the table is missing", async () => {
    vi.spyOn(getStore(scope), "hasRestyle").mockReturnValue(false);
    for (const res of [await root.GET(new Request("http://127.0.0.1:5351/api/restyle")), await root.POST(post("/api/restyle", { style: { itemId: "s" }, layouts: [{ itemId: "a" }] })), await one.GET(new Request("http://127.0.0.1:5351/api/restyle/rs_0000000000000000"), ctx("rs_0000000000000000"))])
      expect([res.status, (await res.json()).error]).toEqual([503, expect.stringContaining("--phase restyle")]);
    expect(() => recoverRestyles(scope)).not.toThrow();
  });
});

describe("scoring", () => {
  const jev = (layout: unknown, lookScore: unknown, status = 200) => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ model: "jev-test-1", answers: { layout: { type: "score", score: layout }, look: { type: "score", score: lookScore } } }, { status }));
    vi.stubGlobal("fetch", fetch); vi.stubEnv("STASH_JEV_KEY", FAKE_KEY);
    return fetch;
  };
  const made = async () => { const { set } = await create([picture("Long", 200, 3000)]); await start(set); return { set, row: (await finished(set.id)).rows[0]! }; };

  it("matches only when colour, layout and look all pass", async () => {
    for (const [l, k, matches] of [[2.5, 1.9, true], [2.49, 3, false], [4, 1.89, false]] as const) {
      const fetch = jev(l, k), { set, row } = await made();
      expect(set.quote!.sharing.judge).toMatch(/TypeSafe/);
      expect([row.state, row.scores]).toEqual(["done", { colour: { score: 1, pass: true }, layout: { score: l, pass: l >= 2.5 }, look: { score: k, pass: k >= 1.9 }, matches, judge: "jev-test-1", note: null }]);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("is never a match when the scorer is off, fails or answers nonsense, and the picture is still done", async () => {
    const warn = vi.spyOn(console, "warn"), off = (await made()).row;
    expect([off.state, off.scores]).toMatchObject(["done", { colour: { pass: true }, layout: null, look: null, matches: false, judge: null, note: "Layout and look were not checked." }]);
    for (const [l, k, status, why] of [[4, 4, 500, "HTTP 500"], [9, 4, 200, "no usable score"], ["4", 4, 200, "no usable score"]] as const) {
      jev(l, k, status);
      expect((await made()).row).toMatchObject({ state: "done", scores: { colour: { pass: true }, layout: null, look: null, matches: false, note: expect.stringContaining(why) } });
    }
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("fixture-key-0123 leaked"); }));
    const failed = (await made()).row;
    expect(failed.scores).toMatchObject({ layout: null, matches: false });
    expect(JSON.stringify([failed, warn.mock.calls])).not.toContain("fixture-key");
  });

  it("sends the scorer nothing when the layout or the style was replaced while the picture was being made", async () => {
    const fetch = jev(4, 4), layout = picture("Replaced"), { set } = await create([layout]), real = mockProvider.follow.bind(mockProvider);
    vi.spyOn(mockProvider, "follow").mockImplementation(async (id, input) => { writeFileSync(resolveSource(scope, { itemId: layout }).file, solidPng(640, 480, [7, 7, 7])); return real(id, input); });
    await start(set);
    expect((await finished(set.id)).rows[0]).toMatchObject({ state: "done", scores: { colour: null, layout: null, look: null, matches: false, note: expect.stringContaining("has changed since it was priced") } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["layout", "style"] as const)("does not score against a %s that was swapped while its price was being made and put back after", async (which) => {
    const fetch = jev(4, 4), layout = picture("Swapped"), style = picture("Swapped style");
    const file = resolveSource(scope, { itemId: which === "layout" ? layout : style }).file, shown = readFileSync(file), other = solidPng(640, 480, [7, 7, 7]);
    const price = mockProvider.estimate.bind(mockProvider), follow = mockProvider.follow.bind(mockProvider);
    // The key is made after the provider answers, so it covers the other picture.
    vi.spyOn(mockProvider, "estimate").mockImplementationOnce(async (i) => { writeFileSync(file, other); return price(i); });
    vi.spyOn(mockProvider, "follow").mockImplementation(async (id, input) => { writeFileSync(file, shown); return follow(id, input); });
    const { set } = await answer(await root.POST(post("/api/restyle", { style: { itemId: style }, layouts: [{ itemId: layout }] })));
    await start(set);
    expect((await finished(set.id)).rows[0]).toMatchObject({ state: "done", scores: { matches: false, note: expect.stringContaining("has changed since it was priced") } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends no picture to the scorer when the approved price did not say so", async () => {
    const { set } = await create(pictures(1)), fetch = jev(4, 4);
    await start(set);
    expect([(await finished(set.id)).rows[0]!.scores, fetch.mock.calls.length]).toMatchObject([{ layout: null, matches: false }, 0]);
  });
});
