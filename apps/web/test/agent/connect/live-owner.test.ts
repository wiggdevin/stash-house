// @vitest-environment node
// A refused live publish must not create the personal owner: eligibility is checked before any store lookup.
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { dirname, join } from "node:path";
import { getIdentityStore } from "@stash/data";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existingOwner, manage, resetBrokerForTests } from "../../../src/agent-server/connect/broker";
import { publishOwner } from "../../../src/agent-server/connect/live-owner";

const body = { action: "publishLiveCanvas" as const, canvasId: "live-owner-canvas", tabId: randomUUID(), seq: 1, revision: "a".repeat(64), selectedIds: [], overflow: 0 };
const req = (headers: Record<string, string> = {}) =>
  new Request("http://127.0.0.1:5912/api/agent/connect", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
const users = () => (getIdentityStore().db.prepare("SELECT count(*) AS n FROM users").get() as { n: number }).n;

beforeEach(() => {
  const dir = mkdtempSync(join(dirname(process.env.STASH_DB!), "live-owner-"));
  vi.stubEnv("STASH_DB", join(dir, "stash.db")); vi.stubEnv("STASH_CANVAS_DB", join(dir, "canvas.db")); vi.stubEnv("STASH_STORE_MEDIA", join(dir, "store"));
  vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_WEB_PORT", "5912");
  resetBrokerForTests();
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("live publish: refusals create nothing", () => {
  it("a publish with no owner cookie, or a cookie with no live pairing, is 403 and leaves no owner row", () => {
    expect(users()).toBe(0);
    expect(() => publishOwner(req(), body)).toThrow(expect.objectContaining({ status: 403 }));
    expect(users()).toBe(0);
    expect(() => publishOwner(req({ cookie: "stash_v2_agent_owner=" + "A".repeat(43) }), body)).toThrow(expect.objectContaining({ status: 403 }));
    expect(users()).toBe(0);
  });

  it("a paired publish to an unregistered canvas is 403 and leaves no owner row", () => {
    const cookie = "stash_v2_agent_owner=" + "B".repeat(43);
    const owner = existingOwner(req({ cookie }))!;
    manage(owner, { action: "create", name: "Live agent", kind: "mcp", scope: { type: "canvas", canvasId: body.canvasId }, live: true } as never);
    expect(users()).toBe(0);
    expect(() => publishOwner(req({ cookie }), body)).toThrow(expect.objectContaining({ status: 403 }));
    expect(users()).toBe(0);
  });
});
