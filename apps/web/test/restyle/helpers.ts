import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { buildUserItem, getStore, saveUpload } from "@stash/data";
import { CreateItemInputSchema, type StashItem, type StoreScope } from "@stash/schema";

/** A reference library with nothing in it, so these tests run without the private one. */
export function emptyLibrary(): void {
  const home = mkdtempSync(join(tmpdir(), "stash-empty-library-"));
  writeFileSync(join(home, "library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [] }));
  process.env.STASH_DATA_HOME = home;
  afterAll(() => rmSync(home, { recursive: true, force: true }));
}

/** One saved image item from bytes made in the test. */
export function savedImage(scope: StoreScope, title: string, bytes: Uint8Array, size: { width: number; height: number }): StashItem {
  const store = getStore(scope), up = saveUpload(bytes, store);
  return store.putItem(buildUserItem(CreateItemInputSchema.parse({ kind: "image", title, payload: { media: { root: "store", path: up.path }, ...size } }),
    { id: `u_${createHash("md5").update(title).update(bytes).digest("hex")}`, now: new Date().toISOString() }));
}

/** Not a key: the right shape for the scorer to switch on, against a stubbed fetch. */
export const FAKE_KEY = "x".repeat(16);
