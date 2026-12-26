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
const { mockProvider } = await import("@/agent-server/providers/mock");
const { agentStore, settleJobs } = await import("@/agent-server/state");
const { localDay } = await import("@/agent-server/costs");

const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date()));
const remix = async (itemId: string) => {
  const res = await generate.POST(post("/api/generate", await withApproval({ mode: "remix", prompt: "make it blue", sources: [{ itemId }], maxCredits: 1 })));
  return { status: res.status, body: (await res.json()) as { job?: { id: string }; code?: string; error?: string } };
};

beforeAll(async () => {
  mkdirSync(join(home, "media"), { recursive: true });
  const avif = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#c81e1e" } }).avif({ quality: 90 }).toBuffer();
  writeFileSync(join(home, "media", "ok.avif"), avif);
  writeFileSync(join(home, "media", "cut.avif"), avif.subarray(0, 40));
  const row = (id: string, file: string) => ({ id, source: "fixture", boards: [], title: id, tags: [], kind: "image", file, remote: null, poster: null, width: 64, height: 48, sourceUrl: `https://example.test/${id}`, rights: { use: "educational", educationalUse: true, commercialUse: false, redistribution: false, attribution: "Fixture", note: "Fixture", basis: "fixture", setAt: "2026-12-01" } });
  writeFileSync(join(home, "library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [row("avif-ok", "media/ok.avif"), row("avif-cut", "media/cut.avif")] }));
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

  it("refuses an unreadable AVIF by name before anything is spent", async () => {
    const before = spent(), res = await remix("avif-cut");
    expect(res).toMatchObject({ status: 422, body: { code: "source_not_image", error: expect.stringContaining("avif-cut") } });
    expect(spent()).toBe(before);
  });
});
