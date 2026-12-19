import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { NextRequest } from "next/server";
import { expect, vi } from "vitest";
import { acceptInvitation, createInvitation, getIdentityStore, provisionWorkspace, readAuthSession, signInGoogle } from "@stash/data";

export const AUTH_ORIGIN = "https://scope.fixture.test", OWNER_EMAIL = "owner@example.test", WORKSPACE_HEADER = "x-stash-workspace";
export const googleReq = (path: string, token?: string, method = "GET", body?: unknown, scope = "personal", origin = AUTH_ORIGIN) =>
  new NextRequest(origin + path, {
    method,
    headers: {
      host: new URL(origin).host, ...(token ? { cookie: `__Host-stash_session=${token}` } : {}),
      ...(scope ? { [WORKSPACE_HEADER]: scope } : {}), ...(method === "GET" ? {} : { origin, "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

export function setupGoogleWorkspace(prefix: string, { origin = AUTH_ORIGIN, withMember = true, withOther = true } = {}) {
  const parent = resolve(`../../.tmp/${prefix}`);
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "t-"));
  mkdirSync(join(dir, "library"));
  writeFileSync(join(dir, "library", "library.json"), JSON.stringify({ version: 1, generated: "2026-12-08", boards: [], items: [] }));
  for (const [k, v] of Object.entries({
    STASH_DATA_HOME: join(dir, "library"), STASH_DB: join(dir, "stash.db"), STASH_CANVAS_DB: join(dir, "canvas.db"),
    STASH_STORE_MEDIA: join(dir, "store"), STASH_WEB_PORT: "5540", STASH_SYNC_URL: "ws://127.0.0.1:5541",
    NEXT_PUBLIC_STASH_SYNC_URL: "ws://127.0.0.1:5541", STASH_AUTH_MODE: "google", STASH_PUBLIC_ORIGIN: origin,
    STASH_OWNER_EMAIL: OWNER_EMAIL, STASH_GOOGLE_CLIENT_ID: "fixture", STASH_GOOGLE_CLIENT_SECRET: "fixture-only",
  })) vi.stubEnv(k, v);
  const store = getIdentityStore(), owner = signInGoogle(store, "fixture-owner", OWNER_EMAIL, OWNER_EMAIL, null)!, session = readAuthSession(store, owner)!;
  let member = "", memberId = "";
  if (withMember) {
    const inv = createInvitation(store, session, "personal", "member@example.test")!;
    member = signInGoogle(store, "fixture-member", "member@example.test", OWNER_EMAIL, null)!;
    const actor = readAuthSession(store, member)!;
    memberId = actor.userId;
    expect(acceptInvitation(store, actor, inv.token)).toBe(true);
  }
  if (withOther) expect(provisionWorkspace(store, session.userId, "other", "Other")).toBe(true);
  return { dir, owner, ownerId: session.userId, sessionId: session.id, member, memberId };
}
