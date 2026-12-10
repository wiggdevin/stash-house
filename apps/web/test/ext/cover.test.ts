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

const remote = "https://stash.example.test:5710";
const loop = "http://127.0.0.1:5700";
const scopes = ["saves:create", "saves:read-own"];
const png = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=", "base64"));
const cap = 4 * 1024 * 1024;
let library: string;

beforeEach(() => {
  vi.stubEnv("STASH_AUTH_MODE", "open");
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", remote);
  library = mkdtempSync(join(tmpdir(), "stash-cover-library-"));
  writeFileSync(join(library, "cover.png"), png);
  vi.stubEnv("STASH_DATA_HOME", library);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(library, { recursive: true, force: true });
});

function req(base: string, path: string, token?: string, headers: Record<string, string> = {}, body?: FormData) {
  return new NextRequest(loop + path, {
    method: body ? "POST" : "GET",
    headers: {
      host: new URL(base).host, "sec-fetch-site": "none",
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...(body ? { origin: "chrome-extension://" + DEFAULT_EXT_ID } : {}),
      ...headers,
    },
    body,
  });
}
const get = (base: string, id: string, token?: string, headers?: Record<string, string>) =>
  cover(req(base, `/api/ext/saves/${id}/cover`, token, headers), { params: Promise.resolve({ id }) });
const newToken = (ownScopes = scopes, now?: Date) =>
  createCredential(getStore(fixtureScope()), { kind: "extension", name: "Cover fixture", scopes: ownScopes }, now);
async function stash(base: string, token: string, kind: "image" | "link" = "image") {
  const form = new FormData();
  form.set("meta", JSON.stringify({
    kind, pageUrl: "https://stash.example.test/fixture", pageTitle: "Fixture", method: "panel",
    clientSaveId: crypto.randomUUID(), extVersion: "0.1.0",
  }));
  if (kind === "image") form.set("file", new Blob([png]), "cover.png");
  const r = await save(req(base, "/api/ext/saves", token, {}, form));
  expect(r.status, await r.clone().text()).toBe(201);
  return (await r.json()).item as import("@stash/schema").StashItem;
}

describe.each([remote, loop])("Saver cover on %s", (base) => {
  it("returns only the credential's own stored cover, with safe headers and bytes", async () => {
    const owner = newToken();
    const item = await stash(base, owner.token);
    const r = req(base, `/api/ext/saves/${item.id}/cover`, owner.token);
    expect(proxy(r).status).toBe(200);
    const response = await get(base, item.id, owner.token);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("location")).toBeNull();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(png);
    const stranger = newToken();
    const foreign = await get(base, item.id, stranger.token);
    const unknown = await get(base, "unknown", stranger.token);
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await foreign.text()).toBe(await unknown.text());
    const link = await stash(base, owner.token, "link");
    expect((await get(base, link.id, owner.token)).status).toBe(404);
  });

  it("requires a live credential, the read-own scope, and the worker caller", async () => {
    const owner = newToken();
    const item = await stash(base, owner.token);
    expect((await get(base, item.id, owner.token)).status).toBe(200);
    expect((await get(base, item.id)).status).toBe(401);
    expect((await get(base, item.id, newToken(scopes, new Date(Date.now() - 31 * 86_400_000)).token)).status).toBe(401);
    expect((await get(base, item.id, newToken(["saves:create"]).token)).status).toBe(403);
    for (const headers of [
      { cookie: "fixture=1" }, { "sec-fetch-site": "same-origin" }, { "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "cross-site" }, { origin: "https://foreign.example.test" }, { host: "foreign.example.test" },
      { host: new URL(loop).host, "x-forwarded-proto": "https" },
    ] as Record<string, string>[]) {
      expect((await get(base, item.id, owner.token, headers)).status, JSON.stringify(headers)).toBe(403);
    }
    revokeCredential(getStore(fixtureScope()), owner.credential.id);
    expect((await get(base, item.id, owner.token)).status).toBe(401);
  });

  it("caps bytes and will not serve an unregistered, missing, or symlinked stored cover", async () => {
    const owner = newToken();
    const item = await stash(base, owner.token);
    const store = getStore(fixtureScope());
    const media = item.cover!.media;
    if (media.root !== "store") throw new Error("expected a store cover");
    const path = workspaceMediaPath(store.scope, media.path);
    truncateSync(path, cap + 1);
    expect((await get(base, item.id, owner.token)).status).toBe(404);
    rmSync(path);
    expect((await get(base, item.id, owner.token)).status).toBe(404);
    symlinkSync(join(library, "cover.png"), path);
    expect((await get(base, item.id, owner.token)).status).toBe(404);
    rmSync(path);
    const unregistered = "uploads/unregistered.png";
    writeFileSync(workspaceMediaPath(store.scope, unregistered), png);
    store.putItem({ ...item, cover: { ...item.cover!, media: { root: "store", path: unregistered } } });
    expect((await get(base, item.id, owner.token)).status).toBe(404);
  });

  it("serves only the stored cover (not another asset, a remote URL, or non-image media)", async () => {
    const owner = newToken();
    const item = await stash(base, owner.token);
    const store = getStore(fixtureScope());
    store.putItem({ ...item, cover: { ...item.cover!, media: { root: "library", path: "cover.png" } } });
    const response = await get(base, item.id, owner.token);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(png);
    writeFileSync(join(library, "cover.txt"), "not an image");
    for (const media of [
      { root: "library", path: "cover.txt" },
      { root: "remote", url: "https://stash.example.test/cover.png" },
    ] as const) {
      store.putItem({ ...item, cover: { ...item.cover!, media } });
      expect((await get(base, item.id, owner.token)).status).toBe(404);
    }
    store.putItem({ ...item, cover: null });
    expect((await get(base, item.id, owner.token)).status).toBe(404);
  });
});

it("keeps both ordinary media paths closed to header-less remote worker reads", async () => {
  const owner = newToken();
  const item = await stash(remote, owner.token);
  const media = item.cover!.media;
  if (media.root !== "store") throw new Error("expected a store cover");
  for (const [root, path, handler] of [
    ["store", media.path, storeMedia],
    ["library", "cover.png", libraryMedia],
  ] as const) {
    const url = `/media/${root}/${path}`;
    const ctx = { params: Promise.resolve({ path: path.split("/") }) };
    const browser = req(remote, url, undefined, { "sec-fetch-site": "same-origin" });
    expect(proxy(browser).status).toBe(200);
    expect((await handler(browser, ctx)).status).toBe(200);
    const worker = req(remote, url);
    expect(proxy(worker).status).toBe(403);
    expect((await handler(worker, ctx)).status).toBe(403);
    worker.headers.delete("sec-fetch-site");
    expect(proxy(worker).status).toBe(403);
    expect((await handler(worker, ctx)).status).toBe(403);
  }
});
