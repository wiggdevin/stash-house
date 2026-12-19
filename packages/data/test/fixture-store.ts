import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { GenJob, StoreScope } from "@stash/schema";
import { expect } from "vitest";
import { ensurePersonalOwner, getIdentityStore, getStore, openIdentityStore, Store } from "../src/index";

export type FixtureStore = Store & { db: DatabaseSync };
export function fixtureStore(path = ":memory:"): FixtureStore {
  if (path !== ":memory:") process.env.STASH_STORE_MEDIA = join(dirname(path), "store");
  const identity = openIdentityStore(path);
  return Object.assign(new Store(ensurePersonalOwner(identity), identity.db), { db: identity.db });
}
export const fixtureScope = (): StoreScope => ensurePersonalOwner(getIdentityStore());
export const sharedFixtureStore = (): Store => getStore(fixtureScope());
export function fixtureMember(store: FixtureStore, userId: string): Store {
  store.db.prepare("INSERT INTO users(id,created_at) VALUES (?,0)").run(userId);
  store.db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES (?,?,'member',0,0)").run(store.scope.workspaceId, userId);
  return new Store({ workspaceId: store.scope.workspaceId, userId }, store.db);
}

export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
export const MP4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76]);
export const hex32 = (c: string) => c.repeat(32);
export const makeJob = (over: Partial<GenJob> = {}): GenJob => ({
  id: `g_${hex32("a")}`, status: "initiated", mode: "generate", provider: "mock", model: "mock-image-1",
  prompt: "a red square", sources: [], credits: 1, itemId: `u_${hex32("b")}`, canvasId: null, nodeId: null,
  requestedBy: "user", errorCode: null, createdAt: "2026-12-07T10:00:00.000Z", updatedAt: "2026-12-07T10:00:00.000Z", ...over,
});

export function tempDirs() {
  const dirs: string[] = [];
  return {
    make: (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; },
    clean: () => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); },
  };
}

export function expectStatus<E extends Error & { status: number }>(fn: () => unknown, status: number, check?: (e: unknown) => boolean): E {
  try { fn(); } catch (e) {
    if (check) expect(check(e), String(e)).toBe(true);
    expect((e as E).status).toBe(status);
    return e as E;
  }
  throw new Error("expected a refusal");
}

export const sha256File = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
export type DirManifest = { [name: string]: string | DirManifest };
export const dirManifest = (d: string): DirManifest => Object.fromEntries(readdirSync(d).sort().map((n) => {
  const p = join(d, n);
  return [n, statSync(p).isDirectory() ? dirManifest(p) : sha256File(p)];
}));
export const copyDbFiles = (src: string, dest: string) => { for (const s of ["", "-wal", "-shm"]) if (existsSync(src + s)) copyFileSync(src + s, join(dest, "stash.db" + s)); };
export const writeFsPreload = (dir: string, name: string, body: string) => {
  const p = join(dir, name);
  writeFileSync(p, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";\n${body}\nsyncBuiltinESMExports();\n`);
  return p;
};
