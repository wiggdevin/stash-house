// @vitest-environment node
// Regression tests for Saver clientSaveId idempotency and non-URL-deduped fresh saves (D1 / U7).
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fixtureScope } from "../fixture-store";

const dir = mkdtempSync(join(tmpdir(), "stash-ext-dedupe-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");
delete process.env.STASH_EXT_IDS;

const { createCredential, credentialBytesToday, getStore } = await import("@stash/data");
const { REPLAY_HEADER, saveFromExtension } = await import("@/ext-server/saves");
const savesRoute = await import("@/app/api/ext/saves/route");

const PNG_1X1 = Uint8Array.from(
  Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  ),
);
const GIF_1X1 = Uint8Array.from(
  Buffer.from("47494638396101000100800000000000ffffff21f90400000000002c00000000010001000002024401003b", "hex"),
);
const BASE = "http://127.0.0.1:5986";
const EXT_ORIGIN = "chrome-extension://omfligbknbaighjgoaldjeoojnmficbm";
const ALL_SCOPES = ["boards:read", "boards:create", "saves:create", "saves:read-own"];

function uploadsCount() {
  const folder = join(dir, "store", "workspaces", "personal", "uploads");
  return existsSync(folder) ? readdirSync(folder).length : 0;
}

afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("Saver extension clientSaveId idempotency [D1 / U7]", () => {
  it("[D1] same clientSaveId twice returns the existing item (200) without extra upload or quota", async () => {
    const scope = fixtureScope();
    const store = getStore(scope);
    const board = store.createBoard({ title: "D1 Replay Board" });
    const { token, credential } = createCredential(store, {
      kind: "extension",
      name: "Saver Replay",
      scopes: ALL_SCOPES,
    });
    const clientSaveId = crypto.randomUUID();
    const post = () => {
      const form = new FormData();
      form.set(
        "meta",
        JSON.stringify({
          kind: "image",
          pageUrl: "https://site.example.test/p/1",
          pageTitle: "Photo 1",
          assetUrl: "https://cdn.example.test/idempotent.png",
          width: 1,
          height: 1,
          boardId: board.id,
          method: "hover",
          clientSaveId,
          extVersion: "0.1.0",
        }),
      );
      form.set("file", new Blob([PNG_1X1]), "photo.png");
      return savesRoute.POST(
        new Request(`${BASE}/api/ext/saves`, {
          method: "POST",
          headers: {
            origin: EXT_ORIGIN,
            "sec-fetch-site": "none",
            authorization: `Bearer ${token}`,
            [REPLAY_HEADER]: clientSaveId,
          },
          body: form,
        }),
      );
    };

    const firstRes = await post();
    expect(firstRes.status).toBe(201);
    const firstBody = (await firstRes.json()) as { item: { id: string } };
    const uploadsAfterFirst = uploadsCount();
    const bytesAfterFirst = credentialBytesToday(store, credential.id);

    const secondRes = await post();
    expect(secondRes.status).toBe(200);
    const secondBody = (await secondRes.json()) as { item: { id: string } };
    expect(secondBody.item.id).toBe(firstBody.item.id);
    expect(store.listSaves(board.id)).toHaveLength(1);
    expect(uploadsCount()).toBe(uploadsAfterFirst);
    expect(credentialBytesToday(store, credential.id)).toBe(bytesAfterFirst);
  });

  it("[D1] distinct clientSaveId at the same URL with different bytes (PNG then GIF) creates a new item", () => {
    const scope = fixtureScope();
    const store = getStore(scope);
    const board = store.createBoard({ title: "D1 Distinct Bytes Board" });
    const { credential } = createCredential(store, {
      kind: "extension",
      name: "Saver Distinct",
      scopes: ALL_SCOPES,
    });
    const baseMeta = {
      kind: "image" as const,
      pageUrl: "https://site.example.test/p/2",
      pageTitle: "Photo 2",
      assetUrl: "https://cdn.example.test/changing-asset",
      width: 1,
      height: 1,
      boardId: board.id,
      method: "hover" as const,
      extVersion: "0.1.0",
    };

    const t0 = Date.now();
    const first = saveFromExtension(scope, credential, { ...baseMeta, clientSaveId: crypto.randomUUID() }, PNG_1X1, t0);
    const second = saveFromExtension(scope, credential, { ...baseMeta, clientSaveId: crypto.randomUUID() }, GIF_1X1, t0 + 1_000);
    expect(first.already).toBe(false);
    expect(second.already).toBe(false);
    expect(second.item.id).not.toBe(first.item.id);
    expect(store.listSaves(board.id)).toHaveLength(2);
  });
});
