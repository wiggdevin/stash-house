// @vitest-environment node
/**
 * R6: ephemeral images (search queries and chat attachments). Synthetic images only; a temporary data folder.
 * A5: another workspace or user can never read, promote, bind or remove a handle. A6: nothing becomes an item, an
 * upload row or a file under the media root, and expiry removes the bytes.
 */
import { existsSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensurePersonalOwner, getIdentityStore, getStore } from "@stash/data";
import { gif, jpeg, png } from "../assistant/fixtures";
import { solidPng } from "./images";

const m = await import("@/ephemeral/media");
const queries = await import("@/app/api/image-queries/route");
const attach = await import("@/app/api/agent/attachments/route");
const attachId = await import("@/app/api/agent/attachments/[id]/route");

const A = { workspaceId: "personal", userId: "u_a" }, B = { workspaceId: "other", userId: "u_a" }, C = { workspaceId: "personal", userId: "u_c" };
const base = "http://127.0.0.1:5351"; // never contacted: a Request URL only

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
}
const mediaFiles = () => files(process.env.STASH_STORE_MEDIA!);
const form = (bytes: Uint8Array, headers: Record<string, string> = {}) => {
  const f = new FormData();
  f.set("file", new Blob([bytes as Uint8Array<ArrayBuffer>]), "a.png");
  return { method: "POST", headers, body: f };
};

beforeEach(() => m.resetEphemeralForTests());
afterEach(() => m.resetEphemeralForTests());

describe("ephemeral service", () => {
  it("holds an image under a random handle, scoped to workspace + user + purpose", () => {
    const held = m.putEphemeral(A, "query", solidPng(40, 30));
    expect(held.handle).toMatch(/^iq_[0-9a-f]{48}$/);
    expect(held).toMatchObject({ purpose: "query", mime: "image/png", width: 40, height: 30 });
    expect(m.readEphemeral(A, held.handle, "query").data.byteLength).toBe(solidPng(40, 30).byteLength);
    // A5: another workspace, another user, the wrong purpose and a made-up handle all get the same error.
    for (const [scope, purpose] of [[B, "query"], [C, "query"], [A, "attachment"]] as const)
      expect(() => m.readEphemeral(scope, held.handle, purpose)).toThrow(m.EphemeralExpired);
    expect(() => m.readEphemeral(A, "iq_" + "0".repeat(48), "query")).toThrow(m.EphemeralExpired);
    expect(() => m.readEphemeral(A, "../etc", "query")).toThrow(m.EphemeralExpired);
    const two = m.putEphemeral(A, "query", png(2, 2));
    expect(two.handle).not.toBe(held.handle);
  });

  it("refuses video, non-images, empty and oversize files before storing anything", () => {
    expect(() => m.putEphemeral(A, "query", new Uint8Array())).toThrow(/empty/);
    expect(() => m.putEphemeral(A, "query", new TextEncoder().encode("<html>not an image</html>"))).toThrow(/only jpg/);
    const mp4 = new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0, 0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76]);
    expect(() => m.putEphemeral(A, "query", mp4)).toThrow(/only jpg/);
    expect(() => m.putEphemeral(A, "query", new Uint8Array(m.EPHEMERAL_MAX_BYTES + 1))).toThrow(/too large/);
    expect(m.ephemeralStats().entries).toBe(0);
    expect(m.putEphemeral(A, "attachment", gif(3, 3)).mime).toBe("image/gif");
    expect(m.putEphemeral(A, "attachment", jpeg(5, 4)).mime).toBe("image/jpeg");
  });

  it("A6: query bytes expire after 15 minutes, attachment bytes after an hour, and the sweep removes the files", () => {
    const t = Date.now(), q = m.putEphemeral(A, "query", png(2, 2), t), a = m.putEphemeral(A, "attachment", png(2, 2), t);
    const qFile = m.ephemeralFile(A, q.handle, "query", t);
    expect(existsSync(qFile)).toBe(true);
    expect(() => m.readEphemeral(A, q.handle, "query", t + m.EPHEMERAL_QUERY_TTL_MS)).toThrow(m.EphemeralExpired);
    expect(m.readEphemeral(A, a.handle, "attachment", t + m.EPHEMERAL_QUERY_TTL_MS).bytes).toBeGreaterThan(0);
    m.sweepEphemeral(t + m.EPHEMERAL_QUERY_TTL_MS);
    expect(existsSync(qFile)).toBe(false);
    m.sweepEphemeral(t + m.EPHEMERAL_ATTACHMENT_TTL_MS);
    expect(m.ephemeralStats()).toEqual({ entries: 0, heldBytes: 0 });
    expect(readdirSync(m.ephemeralHome())).toEqual([]);
  });

  it("keeps query features after the bytes are dropped, until the features expire", () => {
    const t = Date.now(), q = m.putEphemeral(A, "query", png(2, 2), t);
    expect(m.queryFeatures(A, q.handle, t)).toBeNull();
    m.setQueryFeatures(A, q.handle, { v: 1 }, { dropBytes: true }, t);
    expect(() => m.readEphemeral(A, q.handle, "query", t)).toThrow(m.EphemeralExpired);
    expect(m.queryFeatures(A, q.handle, t + m.EPHEMERAL_QUERY_TTL_MS)).toEqual({ v: 1 });
    expect(() => m.queryFeatures(B, q.handle, t)).toThrow(m.EphemeralExpired);
    m.sweepEphemeral(t + m.EPHEMERAL_FEATURES_TTL_MS);
    expect(() => m.queryFeatures(A, q.handle, t + m.EPHEMERAL_FEATURES_TTL_MS)).toThrow(m.EphemeralExpired);
  });

  it("restart cleanup: the first use in a new process empties the folder of what an old one left", () => {
    m.putEphemeral(A, "query", png(2, 2));
    const home = m.ephemeralHome();
    writeFileSync(join(home, "iq_left-over.png"), "x");
    expect(readdirSync(home).length).toBe(2);
    m.resetEphemeralForTests();
    m.sweepEphemeral();
    expect(readdirSync(home)).toEqual([]);
  });

  it("sweeps files no entry names", () => {
    const held = m.putEphemeral(A, "query", png(2, 2)), home = m.ephemeralHome();
    mkdirSync(join(home, "stray-dir")); writeFileSync(join(home, "stray.png"), "x");
    m.sweepEphemeral();
    expect(readdirSync(home)).toEqual([held.handle + ".png"]);
  });

  it("caps one actor: their oldest free image makes way, bound ones never do, and a full aggregate is refused", () => {
    const first = m.putEphemeral(A, "attachment", png(2, 2));
    m.bindAttachments(A, [first.handle], "r_one");
    const rest = Array.from({ length: m.EPHEMERAL_ACTOR_ENTRIES - 1 }, () => m.putEphemeral(A, "attachment", png(2, 2)));
    const extra = m.putEphemeral(A, "attachment", png(2, 2));
    expect(() => m.readEphemeral(A, rest[0]!.handle, "attachment")).toThrow(m.EphemeralExpired);
    expect(m.readEphemeral(A, first.handle, "attachment").bytes).toBeGreaterThan(0);
    expect(m.readEphemeral(A, extra.handle, "attachment").bytes).toBeGreaterThan(0);
    // Another actor is untouched by A's cap.
    expect(m.putEphemeral(C, "query", png(2, 2)).handle).toMatch(/^iq_/);
  });

  it("promotes a valid query to a new attachment, and never an expired one", () => {
    const t = Date.now(), q = m.putEphemeral(A, "query", solidPng(16, 16), t);
    const a = m.promoteQueryToAttachment(A, q.handle, t);
    expect(a.handle).toMatch(/^ia_/);
    expect(a.handle).not.toBe(q.handle);
    expect(m.readEphemeral(A, a.handle, "attachment", t).width).toBe(16);
    expect(m.readEphemeral(A, q.handle, "query", t).bytes).toBe(a.bytes);
    expect(() => m.promoteQueryToAttachment(B, q.handle, t)).toThrow(m.EphemeralExpired);
    expect(() => m.promoteQueryToAttachment(A, a.handle, t)).toThrow(m.EphemeralExpired);
    expect(() => m.promoteQueryToAttachment(A, q.handle, t + m.EPHEMERAL_QUERY_TTL_MS)).toThrow(m.EphemeralExpired);
  });

  it("binds attachments to one run, all or none, and releases them when the run ends", () => {
    const a = m.putEphemeral(A, "attachment", png(2, 2)), b = m.putEphemeral(A, "attachment", png(2, 2));
    expect(() => m.bindAttachments(A, [a.handle, "ia_" + "1".repeat(48)], "r_1")).toThrow(m.EphemeralExpired);
    expect(() => m.bindAttachments(C, [a.handle], "r_1")).toThrow(m.EphemeralExpired);
    expect(m.bindAttachments(A, [a.handle, b.handle], "r_1")).toHaveLength(2);
    expect(() => m.bindAttachments(A, [a.handle], "r_2")).toThrow(m.EphemeralExpired);
    expect(() => m.readRunAttachment(A, a.handle, "r_2")).toThrow(m.EphemeralExpired);
    expect(m.readRunAttachment(A, a.handle, "r_1").bytes).toBeGreaterThan(0);
    expect(m.removeEphemeral(A, a.handle, "attachment")).toBe(false);
    m.unbindAttachments("r_1");
    expect(m.bindAttachments(A, [a.handle], "r_2")).toHaveLength(1);
    expect(m.releaseRunAttachments("r_2")).toBe(1);
    expect(() => m.readEphemeral(A, a.handle, "attachment")).toThrow(m.EphemeralExpired);
    expect(m.removeEphemeral(A, b.handle, "attachment")).toBe(true);
    expect(m.ephemeralStats().entries).toBe(0);
  });
});

describe("routes (open mode, loopback)", () => {
  it("A6: a query upload answers a handle and creates no item, upload row or media file", async () => {
    const owner = ensurePersonalOwner(getIdentityStore()), store = getStore({ workspaceId: owner.workspaceId, userId: owner.userId });
    const items = store.prepare("SELECT count(*) AS n FROM items WHERE workspace_id=:workspace").get() as { n: number };
    const uploads = store.prepare("SELECT count(*) AS n FROM uploads WHERE workspace_id=:workspace").get() as { n: number };
    const media = mediaFiles().length;
    const res = await queries.POST(new Request(base + "/api/image-queries", form(solidPng(20, 18))));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toMatchObject({ imageQueryId: expect.stringMatching(/^iq_[0-9a-f]{48}$/), mime: "image/png", width: 20, height: 18 });
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now());
    expect((store.prepare("SELECT count(*) AS n FROM items WHERE workspace_id=:workspace").get() as { n: number }).n).toBe(items.n);
    expect((store.prepare("SELECT count(*) AS n FROM uploads WHERE workspace_id=:workspace").get() as { n: number }).n).toBe(uploads.n);
    expect(mediaFiles().length).toBe(media);
    expect(m.ephemeralHome().startsWith(process.env.STASH_STORE_MEDIA!)).toBe(false);
  });

  it("refuses a foreign origin, a non-image and an oversize declared body", async () => {
    expect((await queries.POST(new Request(base + "/api/image-queries", form(png(2, 2), { origin: "https://evil.example", "sec-fetch-site": "cross-site" })))).status).toBe(403);
    expect((await queries.POST(new Request(base + "/api/image-queries", form(new TextEncoder().encode("plain text, not an image"))))).status).toBe(415);
    const big = await queries.POST(new Request(base + "/api/image-queries", { method: "POST", headers: { "content-length": String(100 * 1024 * 1024), "content-type": "multipart/form-data; boundary=x" }, body: "x" }));
    expect(big.status).toBe(413);
    expect(m.ephemeralStats().entries).toBe(0);
  });

  it("an attachment upload, a promotion and a delete; a wrong handle gets the one expired answer", async () => {
    const up = await attach.POST(new Request(base + "/api/agent/attachments", form(png(4, 4))));
    expect(up.status).toBe(201);
    const { attachmentId } = await up.json();
    expect(attachmentId).toMatch(/^ia_[0-9a-f]{48}$/);
    const q = await (await queries.POST(new Request(base + "/api/image-queries", form(png(4, 4))))).json();
    const promoted = await attach.POST(new Request(base + "/api/agent/attachments", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ imageQueryId: q.imageQueryId }) }));
    expect(promoted.status).toBe(201);
    expect((await promoted.json()).attachmentId).toMatch(/^ia_/);
    const bad = await attach.POST(new Request(base + "/api/agent/attachments", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ imageQueryId: attachmentId }) }));
    const unknown = await attach.POST(new Request(base + "/api/agent/attachments", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ imageQueryId: "iq_" + "f".repeat(48) }) }));
    expect(bad.status).toBe(410);
    expect(unknown.status).toBe(410);
    expect(await bad.json()).toEqual(await unknown.json());
    const del = await attachId.DELETE(new Request(base + "/api/agent/attachments/" + attachmentId, { method: "DELETE" }), { params: Promise.resolve({ id: attachmentId }) });
    expect(del.status).toBe(204);
    const again = await attachId.DELETE(new Request(base + "/api/agent/attachments/" + attachmentId, { method: "DELETE" }), { params: Promise.resolve({ id: attachmentId }) });
    expect(again.status).toBe(204);
  });
});
