// @vitest-environment node
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fixtureScope } from "../../fixture-store";
import { post, tempStore, withApproval } from "./helpers";

const dir = tempStore("avif-sources"), home = join(dir, "home");
const generate = await import("@/app/api/generate/route");
const estimate = await import("@/app/api/generate/estimate/route");
const { providerCopies, sourceShape } = await import("@/agent-server/sources");
const { mockProvider } = await import("@/agent-server/providers/mock");
const { agentStore, settleJobs } = await import("@/agent-server/state");
const { localDay } = await import("@/agent-server/costs");

/** An AVIF of 357 bytes with two pages of 16 x 16, a red picture and a green one after it (written by pillow-heif). */
const TWO_PICTURES = "AAAAHGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZgAAAQNtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAAA5waXRtAAAAAAABAAAANGlsb2MAAAAAREAAAgABAAAAAAEnAAEAAAAAAAAAHwACAAAAAAFGAAEAAAAAAAAAHwAAADhpaW5mAAAAAAACAAAAFWluZmUCAAAAAAEAAGF2MDEAAAAAFWluZmUCAAAAAAIAAGF2MDEAAAAAXGlwcnAAAAA4aXBjbwAAAAxhdjFDgQAMAAAAABRpc3BlAAAAAAAAABAAAAAQAAAAEHBpeGkAAAAAAwgICAAAABxpcG1hAAAAAAAAAAIAAQOBAgMAAgOBAgMAAABGbWRhdBIACgkYDP/YICGg0IAyEBsAGmmmhAAAqY52KES2E3cSAAoJGAz/2CAhoNCAMhAbABpppoQAAKlyJ3T7GQLY";
const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date()));
const remix = async (itemId: string) => {
  const res = await generate.POST(post("/api/generate", await withApproval({ mode: "remix", prompt: "make it blue", sources: [{ itemId }], maxCredits: 1 })));
  return { status: res.status, body: (await res.json()) as { job?: { id: string }; code?: string; error?: string } };
};

beforeAll(async () => {
  mkdirSync(join(home, "media"), { recursive: true });
  const avif = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#c81e1e" } }).avif({ quality: 90 }).toBuffer();
  writeFileSync(join(home, "media", "ok.avif"), avif);
  // Two frames, red then green.
  const frames = await Promise.all(["#ff0000", "#00ff00"].map((background) => sharp({ create: { width: 64, height: 48, channels: 3, background } }).png().toBuffer()));
  writeFileSync(join(home, "media", "two.gif"), await sharp(frames, { join: { animated: true } }).gif().toBuffer());
  writeFileSync(join(home, "media", "cut.avif"), avif.subarray(0, 40));
  // An animated AVIF names the avis brand: as its main one (byte 8), or anywhere among the others, which start at byte 16.
  const last = avif.readUInt32BE(0) - 4;
  for (const [name, at] of [["moving-main", 8], ["moving-first", 16], ["moving-last", last]] as const) {
    const moving = Buffer.from(avif); moving.write("avis", at, "latin1");
    writeFileSync(join(home, "media", `${name}.avif`), moving);
  }
  expect(last).toBeGreaterThan(16);
  writeFileSync(join(home, "media", "pair.avif"), Buffer.from(TWO_PICTURES, "base64"));
  const row = (id: string, file: string, kind = "image") => ({ id, source: "fixture", boards: [], title: id, tags: [], kind, file, remote: null, poster: null, width: 64, height: 48, sourceUrl: `https://example.test/${id}`, rights: { use: "educational", educationalUse: true, commercialUse: false, redistribution: false, attribution: "Fixture", note: "Fixture", basis: "fixture", setAt: "2026-12-01" } });
  writeFileSync(join(home, "library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [row("avif-ok", "media/ok.avif"), row("avif-cut", "media/cut.avif"), ...["moving-main", "moving-first", "moving-last"].map((id) => row(id, `media/${id}.avif`)), row("gif-two", "media/two.gif", "gif")] }));
  vi.stubEnv("STASH_DATA_HOME", home); vi.stubEnv("STASH_GEN_DAILY_CAP", "20");
});
afterAll(async () => { await settleJobs(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

describe("AVIF sources", () => {
  it("prices and starts a remix of an AVIF, sending the provider a PNG of the same pixels", async () => {
    let sent: Buffer[] = [];
    const real = mockProvider.submit.bind(mockProvider);
    const spy = vi.spyOn(mockProvider, "submit").mockImplementation(async (input) => { sent = input.sourceFiles.map((f) => readFileSync(f)); return real(input); });
    const res = await remix("avif-ok");
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    await settleJobs(); spy.mockRestore();
    expect(agentStore(fixtureScope()).getJob(res.body.job!.id)?.status).toBe("success");
    expect(sent).toHaveLength(1);
    expect(await sharp(sent[0]!).metadata()).toMatchObject({ format: "png", width: 64, height: 48 });
    const [r, g, b] = await sharp(sent[0]!).removeAlpha().raw().toBuffer();
    for (const [got, want] of [[r, 0xc8], [g, 0x1e], [b, 0x1e]]) expect(Math.abs(got! - want!)).toBeLessThan(12);
  });

  it.each(["moving-main", "moving-first", "moving-last"])("refuses an animated AVIF (%s), says why, and spends nothing", async (id) => {
    const before = spent();
    const priced = await estimate.POST(post("/api/generate/estimate", { mode: "remix", prompt: "make it blue", sources: [{ itemId: id }] }));
    expect([priced.status, await priced.json()]).toEqual([422, expect.objectContaining({ code: "source_not_image", error: expect.stringContaining("is an animated avif image; use a still one") })]);
    expect(spent()).toBe(before);
  });

  it("takes a still AVIF of several pages, as older encoders write one large picture, and sends its main picture", async () => {
    const file = join(home, "media", "pair.avif"), src = { itemId: "x", part: null, title: "x", rights: {} as never, file, mime: "image/avif" };
    expect((await sharp(file).metadata()).pages).toBe(2);
    expect(await sourceShape(src)).toEqual({ width: 16, height: 16 });
    const [copy] = await providerCopies([src]), [r, g] = await sharp(copy!.file).removeAlpha().raw().toBuffer();
    expect([r! > 200, g! < 60]).toEqual([true, true]);
  });

  it("sends a GIF's first frame as a PNG", async () => {
    let sent: Buffer[] = [];
    const real = mockProvider.submit.bind(mockProvider);
    const spy = vi.spyOn(mockProvider, "submit").mockImplementation(async (input) => { sent = input.sourceFiles.map((f) => readFileSync(f)); return real(input); });
    const res = await remix("gif-two");
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    await settleJobs(); spy.mockRestore();
    expect(await sharp(sent[0]!).metadata()).toMatchObject({ format: "png", width: 64, height: 48 });
    const [r, g] = await sharp(sent[0]!).removeAlpha().raw().toBuffer();
    expect([r! > 200, g! < 60]).toEqual([true, true]);
  });

  it("keeps the reference's shape unless a shape is asked for", async () => {
    const aspect = async (over: object) => {
      const res = await estimate.POST(post("/api/generate/estimate", { mode: "remix", prompt: "make it blue", sources: [{ itemId: "avif-ok" }], ...over }));
      return ((await res.json()) as { estimate: { aspect: string } }).estimate.aspect;
    };
    expect(await aspect({})).toBe("4:3");
    expect(await aspect({ aspect: "9:16" })).toBe("9:16");
    expect(await aspect({ width: 1000, height: 1000 })).toBe("1:1");
    expect(await aspect({ mode: "generate", sources: [] })).toBe("1:1");
    expect(await aspect({ mode: "generate", sources: [], aspect: "16:9" })).toBe("16:9");
  });

  it("starts the shape that was asked for and approved", async () => {
    const res = await generate.POST(post("/api/generate", await withApproval({ mode: "remix", prompt: "make it tall", sources: [{ itemId: "avif-ok" }], aspect: "9:16", maxCredits: 1 })));
    const body = (await res.json()) as { job?: { id: string } };
    expect(res.status, JSON.stringify(body)).toBe(202);
    await settleJobs();
    expect(agentStore(fixtureScope()).getJob(body.job!.id)).toMatchObject({ status: "success", aspect: "9:16" });
  });

  it("lets a shape win over a pixel size, so the approved size and shape agree", async () => {
    const res = await estimate.POST(post("/api/generate/estimate", { mode: "generate", prompt: "a tower", sources: [], aspect: "9:16", width: 1024, height: 1024 }));
    const e = ((await res.json()) as { estimate: { aspect: string; width: number; height: number } }).estimate;
    expect(e.aspect).toBe("9:16"); expect(e.height).toBeGreaterThan(e.width);
  });

  it("sends a large AVIF scaled down, and a rotated one upright", async () => {
    const dirFor = join(home, "media"), src = (file: string) => ({ itemId: "x", part: null, title: "x", rights: {} as never, file, mime: "image/avif" });
    await sharp({ create: { width: 4000, height: 1000, channels: 3, background: "#123456" } }).avif({ quality: 30, effort: 0 }).toFile(join(dirFor, "big.avif"));
    await sharp({ create: { width: 64, height: 48, channels: 3, background: "#123456" } }).withMetadata({ orientation: 6 }).avif().toFile(join(dirFor, "turned.avif"));
    const [big, turned] = await providerCopies([src(join(dirFor, "big.avif")), src(join(dirFor, "turned.avif"))]);
    expect(await sharp(big!.file).metadata()).toMatchObject({ format: "png", width: 3072, height: 768 });
    const shape = await sourceShape(src(join(dirFor, "turned.avif"))), sent = await sharp(turned!.file).metadata();
    expect({ width: sent.width, height: sent.height }).toEqual(shape);
  });

  it("asks for a new price when the AVIF is replaced after the estimate", async () => {
    const file = join(home, "media", "ok.avif"), was = readFileSync(file), before = spent();
    const body = await withApproval({ mode: "remix", prompt: "make it red", sources: [{ itemId: "avif-ok" }], maxCredits: 1 });
    try {
      for (const now of [was.subarray(0, 40), await sharp({ create: { width: 64, height: 48, channels: 3, background: "#00ff00" } }).avif().toBuffer()]) {
        writeFileSync(file, now);
        const res = await generate.POST(post("/api/generate", body));
        expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([409, "estimate_changed"]);
      }
    } finally { writeFileSync(file, was); }
    expect(spent()).toBe(before);
  });

  it("refuses an unreadable AVIF by name before it is priced", async () => {
    const priced = await estimate.POST(post("/api/generate/estimate", { mode: "remix", prompt: "make it blue", sources: [{ itemId: "avif-cut" }] }));
    expect(priced.status).toBe(422);
    const before = spent(), res = await remix("avif-cut");
    expect(res).toMatchObject({ status: 422, body: { code: "source_not_image", error: expect.stringContaining("avif-cut") } });
    expect(spent()).toBe(before);
  });
});
