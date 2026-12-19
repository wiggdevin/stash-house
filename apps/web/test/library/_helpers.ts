import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openIdentityStore, Store } from "@stash/data";
import { expect } from "vitest";
import { fixtureScope } from "../fixture-store";

export const BASE = "http://127.0.0.1:5330";
export const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
export const get = (path: string, headers?: Record<string, string>) => new Request(BASE + path, headers ? { headers } : undefined);
export const send = (path: string, method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request(BASE + path, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });

export const PNG_1X1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
export const MP4_MIN = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76]);

export function initTempEnv(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  process.env.STASH_DB = join(dir, "stash.db");
  process.env.STASH_STORE_MEDIA = join(dir, "store");
  return {
    dir,
    cleanup: (getStore: (s: ReturnType<typeof fixtureScope>) => { close: () => void }) => { getStore(fixtureScope()).close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

export function assertLibraryHome(dataHome: () => string) {
  if (!existsSync(join(dataHome(), "library.json"))) throw new Error(`STASH data home missing at ${dataHome()}`);
}

export function memStores(...workspaceIds: string[]) {
  const db = openIdentityStore(":memory:").db;
  db.exec("INSERT INTO users(id,created_at) VALUES ('owner',0)");
  for (const id of workspaceIds) {
    db.prepare("INSERT INTO workspaces VALUES (?, ?, 0)").run(id, id.toUpperCase());
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES (?,'owner','owner',0,0)").run(id);
  }
  return { db, stores: workspaceIds.map((workspaceId) => new Store({ workspaceId, userId: "owner" }, db)) };
}

export async function expectStatus(res: Promise<Response> | Response, status: number, label?: string) {
  const r = await res;
  expect(r.status, label).toBe(status);
  return r;
}
