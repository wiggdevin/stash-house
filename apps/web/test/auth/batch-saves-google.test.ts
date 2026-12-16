// @vitest-environment node
/**
 * POST /api/saves/batch in a shared workspace: a member may copy, but may not move or remove saves they did not
 * make, nor preview or delete items (owner only, as DELETE /api/items/:id). A refusal changes nothing.
 * Same signed-in setup as slice3a.test.ts, in a fresh temp folder under .tmp.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { NextRequest } from "next/server";
import { acceptInvitation, buildUserItem, createInvitation, getIdentityStore, getStore, readAuthSession, signInGoogle } from "@stash/data";
import { CreateItemInputSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import * as batch from "@/app/api/saves/batch/route";

const origin = "https://scope.fixture.test";
const ownerEmail = "owner@example.test";
let owner: string, member: string, ownerId: string, memberId: string;
function req(token: string, body: unknown) {
  return new NextRequest(origin + "/api/saves/batch", { method: "POST", body: JSON.stringify(body), headers: {
    host: new URL(origin).host, cookie: "__Host-stash_session=" + token, "x-stash-workspace": "personal", origin, "content-type": "application/json",
  } });
}
beforeEach(() => {
  const parent = resolve("../../.tmp/data-batch-saves");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "route-test-"));
  mkdirSync(join(dir, "library"));
  writeFileSync(join(dir, "library", "library.json"), JSON.stringify({ version: 1, generated: "2026-12-11", boards: [], items: [] }));
  for (const [key, value] of Object.entries({
    STASH_DATA_HOME: join(dir, "library"), STASH_DB: join(dir, "stash.db"), STASH_CANVAS_DB: join(dir, "canvas.db"), STASH_STORE_MEDIA: join(dir, "store"),
    STASH_WEB_PORT: "5540", STASH_SYNC_URL: "ws://127.0.0.1:5541", STASH_AUTH_MODE: "google", STASH_PUBLIC_ORIGIN: origin, STASH_OWNER_EMAIL: ownerEmail,
    STASH_GOOGLE_CLIENT_ID: "fixture", STASH_GOOGLE_CLIENT_SECRET: "fixture-only",
  })) vi.stubEnv(key, value);
  const store = getIdentityStore();
  owner = signInGoogle(store, "fixture-owner", ownerEmail, ownerEmail, null)!;
  const session = readAuthSession(store, owner)!;
  ownerId = session.userId;
  const invitation = createInvitation(store, session, "personal", "member@example.test")!;
  member = signInGoogle(store, "fixture-member", "member@example.test", ownerEmail, null)!;
  const actor = readAuthSession(store, member)!;
  memberId = actor.userId;
  expect(acceptInvitation(store, actor, invitation.token)).toBe(true);
});
afterEach(() => vi.unstubAllEnvs());

it("denies a member's move, remove, preview and delete without a change; allows copy and the owner's delete", async () => {
  const store = getStore({ workspaceId: "personal", userId: ownerId });
  const a = store.createBoard({ title: "A" }), b = store.createBoard({ title: "B" });
  const item = store.putItem(buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.link))).id;
  const saveIds = store.addSaves(a.id, [item]).map((s) => s.id);
  const before = [store.listSaves(a.id), store.listSaves(b.id)];
  const asMember = (body: Record<string, unknown>) => batch.POST(req(member, { boardId: a.id, saveIds, ...body }));
  for (const body of [{ action: "move", destinationId: b.id }, { action: "remove" }, { action: "previewDelete" }, { action: "delete", confirmation: "x" }]) {
    const res = await asMember(body);
    expect(res.status, body.action).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
  }
  expect([store.listSaves(a.id), store.listSaves(b.id)]).toEqual(before);
  expect(store.getItem(item)).not.toBeNull();
  expect(await (await asMember({ action: "copy", destinationId: b.id })).json()).toEqual({ changed: 1, existing: 0 });
  expect(getStore({ workspaceId: "personal", userId: memberId }).listSaves(b.id)).toHaveLength(1);
  const preview = await (await batch.POST(req(owner, { action: "previewDelete", boardId: a.id, saveIds }))).json();
  expect(preview).toMatchObject({ eligible: 1, skipped: 0 });
  const done = await batch.POST(req(owner, { action: "delete", boardId: a.id, saveIds, confirmation: preview.confirmation }));
  expect(await done.json()).toEqual({ deleted: 1, removedSaves: 2 });
  expect(store.getItem(item)).toBeNull();
});
