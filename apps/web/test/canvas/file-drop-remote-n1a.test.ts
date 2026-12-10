// @vitest-environment node
/**
 * N1a in open mode over a remote origin: the file drop's two requests (POST /api/uploads, then POST /api/items, as
 * saveDraft sends them) pass the proxy, the route policy and the foreign-caller guard for a caller on the configured
 * remote origin, and are refused from any other origin. Fixture host only.
 */
import { NextRequest } from "next/server";
import { ItemMutationResponseSchema, UploadResponseSchema } from "@stash/schema";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { proxy } from "@/proxy";
import { remoteRouteAllowed } from "@/lib/auth/remote-routes";
import { POST as uploadPOST } from "@/app/api/uploads/route";
import { POST as itemsPOST } from "@/app/api/items/route";

const host = "stash.example.test:5692", origin = "https://" + host;
const upstream = "http://127.0.0.1:5694";
beforeEach(() => {
  vi.stubEnv("STASH_AUTH_MODE", "open");
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", origin);
  vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", "stash.example.test:5693");
  vi.stubEnv("STASH_WEB_PORT", "5694");
  vi.stubEnv("STASH_SYNC_URL", "ws://127.0.0.1:9");
});
afterEach(() => vi.unstubAllEnvs());

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4,
  0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

/** A browser fetch from the remote page: Host and Origin are the boundary; the multipart type is the body's own. */
function remote(path: string, body: BodyInit, json: boolean, from = origin) {
  const headers: Record<string, string> = { host, origin: from, "sec-fetch-site": from === origin ? "same-origin" : "cross-site" };
  if (json) headers["content-type"] = "application/json";
  return new NextRequest(upstream + path, { method: "POST", headers, body });
}
const form = () => {
  const f = new FormData();
  f.set("file", new Blob([PNG], { type: "image/png" }), "dropped.png");
  return f;
};

it("a remote-origin caller can upload a dropped file and create its item", async () => {
  expect(remoteRouteAllowed("/api/uploads", "POST")).toBe(true);
  expect(remoteRouteAllowed("/api/items", "POST")).toBe(true);
  expect(proxy(remote("/api/uploads", form(), false)).status).toBe(200);

  const up = await uploadPOST(remote("/api/uploads", form(), false));
  expect(up.status).toBe(201);
  const media = UploadResponseSchema.parse(await up.json()).media;

  const body = JSON.stringify({ kind: "image", title: "dropped", summary: null, tags: [], owned: false, boardId: null, payload: { media, width: 1, height: 1 } });
  expect(proxy(remote("/api/items", body, true)).status).toBe(200);
  const made = await itemsPOST(remote("/api/items", body, true));
  expect(made.status).toBe(201);
  expect(ItemMutationResponseSchema.parse(await made.json()).item.kind).toBe("image");
});

it("the same drop from another origin is refused", async () => {
  const other = "https://other.example.test";
  expect(proxy(remote("/api/uploads", form(), false, other)).status).toBe(403);
  expect((await uploadPOST(remote("/api/uploads", form(), false, other))).status).toBe(403);
});
