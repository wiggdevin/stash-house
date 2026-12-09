// @vitest-environment node
import { fixtureScope } from "../fixture-store";
/**
 * Slice 2F server fixes on POST /api/ext/saves: a failed write gives its quota back and leaves no upload file; a valid
 * replay is answered before the quota check (and before the body is read); capture and hover methods are accepted.
 * Temp store and upload folder, like ext-api.test.ts.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "stash-ext-2f-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");
delete process.env.STASH_EXT_IDS;

const { getStore, createCredential, reserveCredentialBytes, credentialBytesToday } = await import("@stash/data");
const { EXT_LIMITS, REPLAY_HEADER, SAVE_METHODS } = await import("@/ext-server/saves");
const saves = await import("@/app/api/ext/saves/route");

const base = "http://127.0.0.1:5458";
const EXT_ORIGIN = "chrome-extension://omfligbknbaighjgoaldjeoojnmficbm";
const ALL_SCOPES = ["boards:read", "boards:create", "saves:create", "saves:read-own"];
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4,
  0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);
const meta = (over: Record<string, unknown> = {}) => ({
  kind: "image",
  pageUrl: "https://example.com/gallery",
  pageTitle: "A gallery page",
  assetUrl: "https://cdn.example.com/a.png",
  width: 1,
  height: 1,
  method: "panel",
  clientSaveId: crypto.randomUUID(),
  extVersion: "0.1.0",
  ...over,
});
function form(m: unknown, file: Uint8Array | null = PNG): FormData {
  const f = new FormData();
  f.set("meta", JSON.stringify(m));
  if (file) f.set("file", new Blob([file as Uint8Array<ArrayBuffer>]), "a.png");
  return f;
}
const post = (token: string, m: Record<string, unknown>, headers: Record<string, string> = {}, file: Uint8Array | null = PNG) =>
  saves.POST(
    new Request(base + "/api/ext/saves", {
      method: "POST",
      headers: { "sec-fetch-site": "none", origin: EXT_ORIGIN, authorization: `Bearer ${token}`, ...headers },
      body: form(m, file),
    }),
  );
/** A body that counts what was pulled from it: a replay must not read any of it. */
function tracked(m: Record<string, unknown>) {
  const state = { pulled: 0 };
  const framed = new Response(form(m));
  const ct = framed.headers.get("content-type")!;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(ctl) {
        state.pulled++;
        ctl.enqueue(new Uint8Array(await framed.clone().arrayBuffer()));
        ctl.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { state, stream, ct };
}
const fresh = () => createCredential(getStore(fixtureScope()), { kind: "extension", name: "2f", browser: "chrome", scopes: ALL_SCOPES });
const uploads = () => (existsSync(join(dir, "store", "workspaces", "personal", "uploads")) ? readdirSync(join(dir, "store", "workspaces", "personal", "uploads")).length : 0);
const items = () => getStore(fixtureScope()).listItems().length;

afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("a failed write releases its quota and leaves no file (fix 4)", () => {
  it("the item write throws → 500, the day's bytes are back where they were, the upload file is removed", async () => {
    const { token, credential } = fresh();
    const bytesBefore = credentialBytesToday(getStore(fixtureScope()), credential.id);
    const files = uploads();
    const n = items();
    vi.spyOn(getStore(fixtureScope()), "putItem").mockImplementation(() => {
      throw new Error("disk full");
    });
    const res = await post(token, meta());
    expect(res.status).toBe(500);
    expect(credentialBytesToday(getStore(fixtureScope()), credential.id)).toBe(bytesBefore);
    expect(uploads()).toBe(files);
    expect(items()).toBe(n);
  });
  it("the board save throws after the item → no item, no file, no bytes (one transaction)", async () => {
    const { token, credential } = fresh();
    const board = getStore(fixtureScope()).createBoard({ title: "2f board" }).id;
    const files = uploads();
    const n = items();
    vi.spyOn(getStore(fixtureScope()), "addSaves").mockImplementation(() => {
      throw new Error("constraint");
    });
    expect((await post(token, meta({ boardId: board }))).status).toBe(500);
    expect(items()).toBe(n);
    expect(uploads()).toBe(files);
    expect(credentialBytesToday(getStore(fixtureScope()), credential.id)).toBe(0);
  });
  it("twin: the same save without a failure counts its bytes and keeps its file", async () => {
    const { token, credential } = fresh();
    const files = uploads();
    expect((await post(token, meta())).status).toBe(201);
    expect(credentialBytesToday(getStore(fixtureScope()), credential.id)).toBe(PNG.byteLength);
    expect(uploads()).toBe(files + 1);
  });
});

describe("a valid replay is answered before the quota check (fix 6)", () => {
  const saved = { ...EXT_LIMITS };
  afterEach(() => Object.assign(EXT_LIMITS, saved));

  it("quota spent: a replay with the header → 200 with the original item, and no body byte is read", async () => {
    const { token, credential } = fresh();
    const m = meta();
    const first = await post(token, m, { [REPLAY_HEADER]: m.clientSaveId as string });
    expect(first.status).toBe(201);
    const id = ((await first.json()) as { item: { id: string } }).item.id;
    expect(reserveCredentialBytes(getStore(fixtureScope()), credential.id, EXT_LIMITS.dailyBytes - credentialBytesToday(getStore(fixtureScope()), credential.id), EXT_LIMITS.dailyBytes)).toBe(true);
    const body = tracked(m);
    const res = await saves.POST(
      new Request(base + "/api/ext/saves", {
        method: "POST",
        headers: { "sec-fetch-site": "none", origin: EXT_ORIGIN, authorization: `Bearer ${token}`, "content-type": body.ct, [REPLAY_HEADER]: m.clientSaveId as string },
        body: body.stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { item: { id: string } }).item.id).toBe(id);
    expect(body.state.pulled).toBe(0);
  });
  it("twin: quota spent and a new clientSaveId → 429 (the quota still holds)", async () => {
    const { token, credential } = fresh();
    expect(reserveCredentialBytes(getStore(fixtureScope()), credential.id, EXT_LIMITS.dailyBytes, EXT_LIMITS.dailyBytes)).toBe(true);
    const m = meta();
    expect((await post(token, m, { [REPLAY_HEADER]: m.clientSaveId as string })).status).toBe(429);
  });
  it("another token's clientSaveId is not a replay for this token (429 when its quota is spent)", async () => {
    const a = fresh();
    const b = fresh();
    const m = meta();
    expect((await post(a.token, m)).status).toBe(201);
    expect(reserveCredentialBytes(getStore(fixtureScope()), b.credential.id, EXT_LIMITS.dailyBytes, EXT_LIMITS.dailyBytes)).toBe(true);
    expect((await post(b.token, m, { [REPLAY_HEADER]: m.clientSaveId as string })).status).toBe(429);
  });
  it("a header that is not a uuid → 400; one that differs from meta.clientSaveId → 400", async () => {
    const { token } = fresh();
    expect((await post(token, meta(), { [REPLAY_HEADER]: "nope" })).status).toBe(400);
    expect((await post(token, meta(), { [REPLAY_HEADER]: crypto.randomUUID() })).status).toBe(400);
  });
});

describe("capture and hover methods (slice 2F)", () => {
  it("each new method saves an image with unreviewed rights and keeps the method in sourceMeta", async () => {
    const { token } = fresh();
    expect(SAVE_METHODS).toEqual(["menu", "panel", "hover", "capture-visible", "capture-full", "capture-region"]);
    for (const method of ["hover", "capture-visible", "capture-full", "capture-region"]) {
      const m = meta({ method, assetUrl: method === "hover" ? "https://cdn.example.com/h.png" : undefined });
      const res = await post(token, m);
      expect(res.status).toBe(201);
      const item = ((await res.json()) as { item: { rights: { basis: string }; provenance: { source: string; sourceMeta: { method: string } } } }).item;
      expect(item.rights.basis).toBe("unreviewed");
      expect(item.provenance.source).toBe("extension");
      expect(item.provenance.sourceMeta.method).toBe(method);
    }
  });
  it("twin: an unknown method → 400", async () => {
    expect((await post(fresh().token, meta({ method: "auto" }))).status).toBe(400);
  });
});
