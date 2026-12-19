// @vitest-environment node
import { mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { createCredential, getStore, revokeCredential, workspaceMediaPath } from "@stash/data";
import { GET as cover } from "@/app/api/ext/saves/[id]/cover/route";
import { POST as save } from "@/app/api/ext/saves/route";
import { GET as storeMedia } from "@/app/media/store/[...path]/route";
import { GET as libraryMedia } from "@/app/media/library/[...path]/route";
import { DEFAULT_EXT_ID } from "@/ext-server/guard";
import { proxy } from "@/proxy";
import { fixtureScope } from "../fixture-store";

const remote = "https://stash.example.test:5710", loop = "http://127.0.0.1:5700", scopes = ["saves:create", "saves:read-own"];
const png = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=", "base64"));
let library: string;
beforeEach(() => {
  vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", remote);
  library = mkdtempSync(join(tmpdir(), "stash-cover-library-")); writeFileSync(join(library, "cover.png"), png);
  vi.stubEnv("STASH_DATA_HOME", library);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(library, { recursive: true, force: true }); });

const req = (base: string, path: string, token?: string, headers: Record<string, string> = {}, body?: FormData) =>
  new NextRequest(loop + path, { method: body ? "POST" : "GET", headers: { host: new URL(base).host, "sec-fetch-site": "none", ...(token ? { authorization: "Bearer " + token } : {}), ...(body ? { origin: "chrome-extension://" + DEFAULT_EXT_ID } : {}), ...headers }, body });
const get = (base: string, id: string, token?: string, headers?: Record<string, string>) => cover(req(base, `/api/ext/saves/${id}/cover`, token, headers), { params: Promise.resolve({ id }) });
const newToken = (ownScopes = scopes, now?: Date) => createCredential(getStore(fixtureScope()), { kind: "extension", name: "Cover fixture", scopes: ownScopes }, now);
async function stash(base: string, token: string, kind: "image" | "link" = "image") {
  const form = new FormData();
  form.set("meta", JSON.stringify({ kind, pageUrl: "https://stash.example.test/fixture", pageTitle: "Fixture", method: "panel", clientSaveId: crypto.randomUUID(), extVersion: "0.1.0" }));
  if (kind === "image") form.set("file", new Blob([png]), "cover.png");
  const r = await save(req(base, "/api/ext/saves", token, {}, form));
  expect(r.status).toBe(201);
  return (await r.json()).item as import("@stash/schema").StashItem;
}

describe.each([remote, loop])("Saver cover on %s", (base) => {
  it("serves only the token's own valid cover and enforces auth, scope, caller, and file safety", async () => {
    const owner = newToken(), item = await stash(base, owner.token), store = getStore(fixtureScope());
    expect(proxy(req(base, `/api/ext/saves/${item.id}/cover`, owner.token)).status).toBe(200);
    const ok = await get(base, item.id, owner.token);
    expect([ok.status, ok.headers.get("content-type"), ok.headers.get("cache-control"), ok.headers.get("x-content-type-options"), ok.headers.get("location"), new Uint8Array(await ok.arrayBuffer())]).toEqual([200, "image/png", "private, no-store", "nosniff", null, png]);
    const foreign = await get(base, item.id, newToken().token), unknown = await get(base, "unknown", newToken().token);
    expect([foreign.status, unknown.status, await foreign.text(), (await get(base, (await stash(base, owner.token, "link")).id, owner.token)).status]).toEqual([404, 404, await unknown.text(), 404]);
    expect([(await get(base, item.id)).status, (await get(base, item.id, newToken(scopes, new Date(Date.now() - 31 * 86_400_000)).token)).status, (await get(base, item.id, newToken(["saves:create"]).token)).status]).toEqual([401, 401, 403]);
    for (const h of [{ cookie: "fixture=1" }, { "sec-fetch-site": "same-origin" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "cross-site" }, { origin: "https://foreign.example.test" }, { host: "foreign.example.test" }, { host: new URL(loop).host, "x-forwarded-proto": "https" }] as Record<string, string>[]) expect((await get(base, item.id, owner.token, h)).status).toBe(403);

    const media = item.cover!.media;
    if (media.root !== "store") throw new Error("expected store cover");
    const path = workspaceMediaPath(store.scope, media.path);
    truncateSync(path, 4 * 1024 * 1024 + 1); expect((await get(base, item.id, owner.token)).status).toBe(404);
    rmSync(path); expect((await get(base, item.id, owner.token)).status).toBe(404);
    symlinkSync(join(library, "cover.png"), path); expect((await get(base, item.id, owner.token)).status).toBe(404);
    rmSync(path); writeFileSync(workspaceMediaPath(store.scope, "uploads/unregistered.png"), png);
    writeFileSync(join(library, "cover.txt"), "not an image");
    for (const [m, st] of [[{ root: "store", path: "uploads/unregistered.png" }, 404], [{ root: "library", path: "cover.png" }, 200], [{ root: "library", path: "cover.txt" }, 404], [{ root: "remote", url: "https://stash.example.test/cover.png" }, 404]] as const) {
      store.putItem({ ...item, cover: { ...item.cover!, media: m } });
      expect((await get(base, item.id, owner.token)).status).toBe(st);
    }
    store.putItem({ ...item, cover: null });
    expect((await get(base, item.id, owner.token)).status).toBe(404);
    revokeCredential(store, owner.credential.id);
    expect((await get(base, item.id, owner.token)).status).toBe(401);
  });
});

it("keeps both ordinary media paths closed to header-less remote worker reads", async () => {
  const item = await stash(remote, newToken().token);
  if (item.cover!.media.root !== "store") throw new Error("expected store cover");
  for (const [root, path, handler] of [["store", item.cover!.media.path, storeMedia], ["library", "cover.png", libraryMedia]] as const) {
    const url = `/media/${root}/${path}`, ctx = { params: Promise.resolve({ path: path.split("/") }) };
    const browser = req(remote, url, undefined, { "sec-fetch-site": "same-origin" }), worker = req(remote, url);
    expect([proxy(browser).status, (await handler(browser, ctx)).status, proxy(worker).status, (await handler(worker, ctx)).status]).toEqual([200, 200, 403, 403]);
    worker.headers.delete("sec-fetch-site");
    expect([proxy(worker).status, (await handler(worker, ctx)).status]).toEqual([403, 403]);
  }
});
