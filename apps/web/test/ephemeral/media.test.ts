// @vitest-environment node
/**
 * R6: ephemeral images (search queries and chat attachments). Synthetic images only; a temporary data folder.
 * A5: another workspace or user can never read, promote, bind or remove a handle. A6: nothing becomes an item, an
 * upload row or a file under the media root, and expiry removes the bytes.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
    expect(m.ephemeralStats()).toMatchObject({ entries: 0, heldBytes: 0 });
    expect(readdirSync(m.ephemeralDir())).toEqual([m.EPHEMERAL_OWNER_FILE]);
  });

  it("F15: analysis keeps the bytes for the query's 15 minutes, so Ask still works; features outlive them to the hour", () => {
    const t = Date.now(), q = m.putEphemeral(A, "query", solidPng(16, 16), t);
    expect(m.queryFeatures(A, q.handle, t)).toBeNull();
    m.setQueryFeatures(A, q.handle, { v: 1 }, t);
    expect(m.readEphemeral(A, q.handle, "query", t).bytes).toBe(q.bytes);
    expect(m.ephemeralStats().heldBytes).toBe(q.bytes);
    const asked = m.promoteQueryToAttachment(A, q.handle, t + 60_000);
    expect(m.readEphemeral(A, asked.handle, "attachment", t + 60_000).width).toBe(16);
    expect(() => m.readEphemeral(A, q.handle, "query", t + m.EPHEMERAL_QUERY_TTL_MS)).toThrow(m.EphemeralExpired);
    expect(m.queryFeatures(A, q.handle, t + m.EPHEMERAL_QUERY_TTL_MS)).toEqual({ v: 1 });
    expect(() => m.queryFeatures(B, q.handle, t)).toThrow(m.EphemeralExpired);
    m.sweepEphemeral(t + m.EPHEMERAL_FEATURES_TTL_MS);
    expect(() => m.queryFeatures(A, q.handle, t + m.EPHEMERAL_FEATURES_TTL_MS)).toThrow(m.EphemeralExpired);
  });

  it("restart: an earlier incarnation's folder in this process goes; this one's own stray files go; unknown files stay", () => {
    m.putEphemeral(A, "query", png(2, 2));
    const before = m.ephemeralDir();
    writeFileSync(join(before, "iq_" + "a".repeat(48) + ".png"), "x");
    m.resetEphemeralForTests();
    m.sweepEphemeral();
    expect(existsSync(before)).toBe(false);
    const dir = m.ephemeralDir(), stray = "ia_" + "b".repeat(48) + ".png";
    mkdirSync(join(dir, "stray-dir")); writeFileSync(join(dir, stray), "x"); writeFileSync(join(dir, "notes.txt"), "keep");
    const held = m.putEphemeral(A, "query", png(2, 2));
    m.sweepEphemeral();
    expect(readdirSync(dir).sort()).toEqual([m.EPHEMERAL_OWNER_FILE, held.handle + ".png", "notes.txt", "stray-dir"].sort());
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
    expect(m.releaseRunAttachments("r_1")).toBe(2);
    expect(() => m.readEphemeral(A, a.handle, "attachment")).toThrow(m.EphemeralExpired);
    expect(m.removeEphemeral(A, b.handle, "attachment")).toBe(false);
    expect(m.ephemeralStats().entries).toBe(0);
    expect("unbindAttachments" in m).toBe(false);
  });
});

/** Runs `fn` with these storage settings, then puts the test settings back. */
function withEnv(env: Record<string, string>, fn: () => void) {
  const keys = Object.keys(env), saved = keys.map((k) => process.env[k]);
  Object.assign(process.env, env);
  try { fn(); } finally { keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }); }
}
const handleFile = (p: "iq" | "ia", c: string) => `${p}_${c.repeat(48)}.png`;
/** A child node process: alive until killed, or already gone. Its pid stands for another web process. */
async function otherProcess(alive: boolean): Promise<{ pid: number; stop: () => void }> {
  const child = spawn(process.execPath, ["-e", alive ? "setTimeout(() => {}, 60000)" : ""], { stdio: "ignore" });
  await new Promise<void>((r) => (alive ? child.once("spawn", () => r()) : child.once("exit", () => r())));
  return { pid: child.pid!, stop: () => { child.kill(); } };
}
function otherFolder(pid: number, files: string[]): string {
  const dir = join(m.ephemeralHome(), `p_${pid}_${"c".repeat(16)}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, m.EPHEMERAL_OWNER_FILE), JSON.stringify({ pid, token: "c".repeat(16), startedAt: Date.now() }));
  for (const f of files) writeFileSync(join(dir, f), "bytes");
  return dir;
}

describe("F14: the private folder never touches what it did not create", () => {
  const scratch = () => mkdtempSync(join(dirname(process.env.STASH_DB!), "eph-"));
  const upload = (media: string) => { mkdirSync(media, { recursive: true }); const f = join(media, "kept-upload.png"); writeFileSync(f, "upload"); return f; };
  const refused = (env: Record<string, string>, keep: string) => withEnv(env, () => {
    m.resetEphemeralForTests();
    expect(() => m.putEphemeral(A, "query", png(2, 2))).toThrow(m.EphemeralRefused);
    expect(() => m.sweepEphemeral()).toThrow(m.EphemeralRefused);
    expect(readFileSync(keep, "utf8")).toBe("upload");
  });

  it("accepts the ordinary layout: databases and media side by side in one folder, the library elsewhere", () => {
    const root = scratch(), lib = scratch();
    withEnv({ STASH_DB: join(root, "stash.db"), STASH_CANVAS_DB: join(root, "canvas.db"), STASH_STORE_MEDIA: join(root, "store"), STASH_DATA_HOME: lib }, () => {
      m.resetEphemeralForTests();
      const q = m.putEphemeral(A, "query", png(2, 2));
      expect(m.ephemeralHome()).toBe(join(root, "ephemeral"));
      expect(dirname(m.ephemeralDir())).toBe(join(root, "ephemeral"));
      expect(m.readEphemeral(A, q.handle, "query").data.byteLength).toBeGreaterThan(0);
    });
  });

  it("refuses when the folder equals, contains or sits inside the media root, and leaves the upload", () => {
    const root = scratch(), db = join(root, "stash.db"), eph = join(root, "ephemeral");
    refused({ STASH_DB: db, STASH_STORE_MEDIA: eph }, upload(eph));
    refused({ STASH_DB: db, STASH_STORE_MEDIA: join(eph, "store") }, upload(join(eph, "store")));
    refused({ STASH_DB: db, STASH_STORE_MEDIA: root }, upload(root));
    expect(readdirSync(eph).sort()).toEqual(["kept-upload.png", "store"]);
  });

  it("refuses when it overlaps the library (data home) or holds a database", () => {
    const root = scratch(), eph = join(root, "ephemeral");
    refused({ STASH_DB: join(root, "stash.db"), STASH_STORE_MEDIA: join(root, "store"), STASH_DATA_HOME: eph }, upload(eph));
    const lib = scratch();
    refused({ STASH_DB: join(lib, "stash.db"), STASH_STORE_MEDIA: join(lib, "store"), STASH_DATA_HOME: join(lib, "ephemeral", "library") }, upload(join(lib, "store")));
    const under = scratch();
    refused({ STASH_DB: join(under, "stash.db"), STASH_STORE_MEDIA: join(scratch(), "store"), STASH_DATA_HOME: under }, upload(join(under, "elsewhere")));
    const dbIn = scratch();
    refused({ STASH_DB: join(dbIn, "stash.db"), STASH_CANVAS_DB: join(dbIn, "ephemeral", "canvas.db"), STASH_STORE_MEDIA: join(dbIn, "store") }, upload(join(dbIn, "store")));
  });

  it("resolves links: a linked folder, or a media root reached through a linked parent, is refused", () => {
    const real = scratch(), media = join(real, "store");
    const keep = upload(media);
    const viaLink = scratch(); symlinkSync(media, join(viaLink, "ephemeral"));
    refused({ STASH_DB: join(viaLink, "stash.db"), STASH_STORE_MEDIA: join(viaLink, "store") }, keep);
    const parent = scratch(), linkDir = join(parent, "linked"); symlinkSync(real, linkDir);
    refused({ STASH_DB: join(linkDir, "stash.db"), STASH_STORE_MEDIA: join(real, "ephemeral") }, upload(join(real, "ephemeral")));
    expect(readFileSync(keep, "utf8")).toBe("upload");
  });

  it("refuses a folder of the same name that it did not create, and adopts an empty one", () => {
    const root = scratch(), eph = join(root, "ephemeral");
    mkdirSync(eph); writeFileSync(join(eph, "someone-else.txt"), "keep");
    withEnv({ STASH_DB: join(root, "stash.db"), STASH_STORE_MEDIA: join(root, "store") }, () => {
      m.resetEphemeralForTests();
      expect(() => m.sweepEphemeral()).toThrow(m.EphemeralRefused);
      expect(readdirSync(eph)).toEqual(["someone-else.txt"]);
    });
    const fresh = scratch(); mkdirSync(join(fresh, "ephemeral"));
    withEnv({ STASH_DB: join(fresh, "stash.db"), STASH_STORE_MEDIA: join(fresh, "store") }, () => {
      m.resetEphemeralForTests();
      const held = m.putEphemeral(A, "query", png(2, 2));
      expect(m.ephemeralFile(A, held.handle, "query").startsWith(join(fresh, "ephemeral", "p_"))).toBe(true);
      m.resetEphemeralForTests();
    });
  });

  it("each process has its own subfolder; a live process's files stay, a crashed one's go, unknown files stay", async () => {
    const live = await otherProcess(true), gone = await otherProcess(false);
    try {
      m.sweepEphemeral();
      const liveDir = otherFolder(live.pid, [handleFile("iq", "1"), handleFile("ia", "2")]);
      const goneDir = otherFolder(gone.pid, [handleFile("iq", "3")]);
      writeFileSync(join(m.ephemeralHome(), "readme.txt"), "keep");
      mkdirSync(join(m.ephemeralHome(), "p_not-ours"));
      const mine = m.putEphemeral(A, "query", png(2, 2));
      m.sweepEphemeral();
      expect(readdirSync(liveDir).sort()).toEqual([m.EPHEMERAL_OWNER_FILE, handleFile("iq", "1"), handleFile("ia", "2")].sort());
      expect(existsSync(goneDir)).toBe(false);
      expect(readFileSync(join(m.ephemeralHome(), "readme.txt"), "utf8")).toBe("keep");
      expect(existsSync(join(m.ephemeralHome(), "p_not-ours"))).toBe(true);
      expect(m.readEphemeral(A, mine.handle, "query").bytes).toBeGreaterThan(0);
      // A dead process's folder with a file this module does not know keeps that file (and so the folder).
      const odd = otherFolder(gone.pid, ["their-notes.txt", handleFile("ia", "4")]);
      m.sweepEphemeral();
      expect(readdirSync(odd).sort()).toEqual([m.EPHEMERAL_OWNER_FILE, "their-notes.txt"]);
      // A live process's files past the longest lifetime go; its other files stay.
      const old = join(liveDir, handleFile("iq", "1")), past = (Date.now() - m.EPHEMERAL_FILE_MAX_AGE_MS - 60_000) / 1000;
      utimesSync(old, past, past);
      m.sweepEphemeral();
      expect(existsSync(old)).toBe(false);
      expect(existsSync(join(liveDir, handleFile("ia", "2")))).toBe(true);
    } finally { live.stop(); }
  });

  it("sweepEphemeral is safe as the very first call in a process (startup)", () => {
    const root = scratch();
    withEnv({ STASH_DB: join(root, "stash.db"), STASH_STORE_MEDIA: join(root, "store") }, () => {
      m.resetEphemeralForTests();
      expect(m.sweepEphemeral()).toEqual({ removed: 0 });
      const names = readdirSync(join(root, "ephemeral")).sort();
      expect(names).toHaveLength(2);
      expect(names[0]).toBe(m.EPHEMERAL_ROOT_MARKER);
      expect(names[1]).toMatch(/^p_\d+_[0-9a-f]{16}$/);
      m.resetEphemeralForTests();
    });
    rmSync(root, { recursive: true, force: true });
  });
});

describe("F10/F16/F11: entries, features, analyses and bytes are each bounded", () => {
  it("features-only entries count toward the entry limit (24 kept, never 30)", () => {
    const t = Date.now();
    for (let i = 0; i < 30; i++) {
      const q = m.putEphemeral(A, "query", png(2, 2), t + i);
      m.setQueryFeatures(A, q.handle, { i }, t + i);
      m.sweepEphemeral(t + i + m.EPHEMERAL_QUERY_TTL_MS); // bytes go, features stay
    }
    expect(m.ephemeralStats().entries).toBeLessThanOrEqual(m.EPHEMERAL_ACTOR_ENTRIES);
  });

  it("F15: a full set of finished searches (features only) never blocks Ask or a chat image", () => {
    const t = Date.now();
    for (let i = 0; i < m.EPHEMERAL_ACTOR_ENTRIES; i++) {
      const q = m.putEphemeral(A, "query", png(2, 2), t + i);
      m.setQueryFeatures(A, q.handle, { i }, t + i);
    }
    const later = t + m.EPHEMERAL_QUERY_TTL_MS + 100;
    m.sweepEphemeral(later); // every query's bytes are gone; their features stay
    expect(m.ephemeralStats().entries).toBe(m.EPHEMERAL_ACTOR_ENTRIES);
    expect(() => m.putEphemeral(A, "attachment", png(2, 2), later)).not.toThrow();
    const q = m.putEphemeral(A, "query", png(2, 2), later + 1);
    expect(() => m.promoteQueryToAttachment(A, q.handle, later + 2)).not.toThrow();
    expect(m.ephemeralStats().entries).toBeLessThanOrEqual(m.EPHEMERAL_ACTOR_ENTRIES);
  });

  it("F15: when held bytes are the limit, finished searches stay; only an older image of the same kind makes way", () => {
    const t = Date.now(), small = png(4, 4), big = new Uint8Array(m.EPHEMERAL_MAX_BYTES);
    big.set(small.subarray(0, 33)); big.set(small.subarray(33), big.length - 12);
    const searches = Array.from({ length: 3 }, (_, i) => { const q = m.putEphemeral(A, "query", png(2, 2), t + i); m.setQueryFeatures(A, q.handle, { i }, t + i); return q.handle; });
    const later = t + m.EPHEMERAL_QUERY_TTL_MS + 100;
    m.sweepEphemeral(later);
    const first = Array.from({ length: Math.floor(m.EPHEMERAL_ACTOR_BYTES / big.length) }, (_, i) => m.putEphemeral(A, "attachment", big, later + i).handle);
    m.putEphemeral(A, "attachment", big, later + 100); // over the actor's bytes: the oldest attachment goes
    expect(() => m.ephemeralInfo(A, first[0], "attachment", later + 101)).toThrow(m.EphemeralExpired);
    expect(searches.map((h) => m.queryFeatures(A, h, later + 101))).toEqual([{ i: 0 }, { i: 1 }, { i: 2 }]);
  });

  it("an older caller's options object in the fourth place is accepted; the bytes stay either way", () => {
    const t = Date.now(), q = m.putEphemeral(A, "query", png(2, 2), t);
    m.setQueryFeatures(A, q.handle, { ok: 1 }, { dropBytes: true });
    expect(m.queryFeatures(A, q.handle)).toEqual({ ok: 1 });
    expect(m.readEphemeral(A, q.handle, "query").data.byteLength).toBeGreaterThan(0);
  });

  it("feature size is capped per entry and per actor, apart from held bytes", () => {
    const t = Date.now(), q = m.putEphemeral(A, "query", png(2, 2), t);
    expect(() => m.setQueryFeatures(A, q.handle, { v: "x".repeat(m.EPHEMERAL_FEATURES_ENTRY_BYTES) }, t)).toThrow(m.EphemeralRefused);
    const each = Math.floor(m.EPHEMERAL_FEATURES_ENTRY_BYTES * 0.9), n = Math.ceil(m.EPHEMERAL_FEATURES_ACTOR_BYTES / each) + 2;
    for (let i = 0; i < n; i++) { const h = m.putEphemeral(A, "query", png(2, 2), t + i).handle; m.setQueryFeatures(A, h, { v: "y".repeat(each - 16) }, t + i); }
    expect(m.ephemeralStats().featureBytes).toBeLessThanOrEqual(m.EPHEMERAL_FEATURES_ACTOR_BYTES);
  });

  it("analyses in flight are capped per actor and in total, and a release frees the slot", () => {
    const q = () => m.putEphemeral(A, "query", png(2, 2)).handle;
    const held = Array.from({ length: m.EPHEMERAL_ACTOR_ANALYSES }, () => m.beginQueryAnalysis(A, q()));
    expect(() => m.beginQueryAnalysis(A, q())).toThrow(expect.objectContaining({ status: 429 }));
    held[0]!.release(); held[0]!.release();
    const again = m.beginQueryAnalysis(A, q());
    expect(() => m.beginQueryAnalysis(B, "iq_" + "0".repeat(48))).toThrow(m.EphemeralExpired);
    const others = [B, C, { workspaceId: "personal", userId: "u_d" }, { workspaceId: "personal", userId: "u_e" }];
    const rest: { release(): void }[] = [];
    expect(() => { for (const s of others) for (let i = 0; i < m.EPHEMERAL_ACTOR_ANALYSES; i++) rest.push(m.beginQueryAnalysis(s, m.putEphemeral(s, "query", png(2, 2)).handle)); })
      .toThrow(expect.objectContaining({ status: 503 }));
    expect(rest.length + held.length).toBe(m.EPHEMERAL_TOTAL_ANALYSES);
    for (const r of [...held, again, ...rest]) r.release();
  });

  it("F11: the aggregate byte cap refuses across actors once every actor is under their own cap", () => {
    // A 20 MB PNG: the header up front and the end marker last (the sniffer and size reader need only those).
    const small = png(4, 4), big = new Uint8Array(m.EPHEMERAL_MAX_BYTES); big.set(small.subarray(0, 33)); big.set(small.subarray(33), big.length - 12);
    const actors = Array.from({ length: 6 }, (_, i) => ({ workspaceId: "personal", userId: `u_big${i}` }));
    const perActor = Math.floor(m.EPHEMERAL_ACTOR_BYTES / big.length), held: { scope: typeof A; handle: string }[] = [];
    let refusal: unknown = null;
    outer: for (const scope of actors) for (let i = 0; i < perActor; i++) {
      try { held.push({ scope, handle: m.putEphemeral(scope, "attachment", big).handle }); }
      catch (e) { refusal = e; break outer; }
    }
    expect(refusal).toBeInstanceOf(m.EphemeralRefused);
    expect((refusal as { status: number }).status).toBe(503);
    expect(held.length).toBe(Math.floor(m.EPHEMERAL_TOTAL_BYTES / big.length));
    expect(new Set(held.map((h) => h.scope.userId)).size).toBeGreaterThan(1);
    expect(m.ephemeralStats().heldBytes).toBeLessThanOrEqual(m.EPHEMERAL_TOTAL_BYTES);
    for (const h of held) expect(m.ephemeralInfo(h.scope, h.handle, "attachment").bytes).toBe(big.length);
    expect(readdirSync(m.ephemeralDir()).length).toBe(held.length + 1);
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

  it("F13: a body with no declared length is refused while it is read, once it passes the cap; the rest is never pulled", async () => {
    const endless = () => {
      const pulled = { chunks: 0, cancelled: false }, chunk = new Uint8Array(256 * 1024);
      const body = new ReadableStream<Uint8Array>({ pull(c) { pulled.chunks++; c.enqueue(chunk); }, cancel() { pulled.cancelled = true; } }, { highWaterMark: 0 });
      return { pulled, body };
    };
    const cap = Math.ceil((m.EPHEMERAL_MAX_BYTES + 64 * 1024) / (256 * 1024)) + 2;
    for (const path of ["/api/image-queries", "/api/agent/attachments"]) {
      const { pulled, body } = endless(), route = path === "/api/image-queries" ? queries : attach;
      const res = await route.POST(new Request(base + path, { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x" }, body, duplex: "half" } as RequestInit));
      expect([res.status, pulled.cancelled], path).toEqual([413, true]);
      expect(pulled.chunks, path).toBeLessThanOrEqual(cap);
    }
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
