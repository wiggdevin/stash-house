// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * 3z W5: one deadline and one abort for the whole animatic (stills and encode). Fake still renderer and fake encoder,
 * so no Chromium or ffmpeg runs; the job row, the running map and the scratch stills are real (temp store).
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createCanvasDoc, createFrame, frameChildren, joinMake, LOCAL, makeFrames, setFrameMake, setShot } from "@stash/doc";
import { afterAll, describe, expect, it } from "vitest";
import { tempStore } from "../../agent/server/helpers";

const dir = tempStore("sb-animatic-deadline");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { getStore, latestRenderJob, MakeStore, makesHome } = await import("@stash/data");
const { ClipUnavailableError, ToolRunError } = await import("@stash/maker/clip");
const { clipGlobals } = await import("@/maker/clip/server/jobs");
const { exportAnimatic } = await import("@/maker/storyboard/server/animatic-export");

const PNG = new Uint8Array(Buffer.from("89504e470d0a1a0a", "hex"));
const ORIGIN = "http://127.0.0.1:5510";

function setup(name: string, shots = 5) {
  const makes = new MakeStore(getStore(fixtureScope("c_w5")));
  const make = makes.ensure({ canvasId: "c_w5", frameId: `f_${name}`, makeType: "storyboard", title: name });
  const doc = createCanvasDoc();
  for (let i = 0; i < shots; i++) {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 800, y: 0, name: `Shot ${i + 1}` }, LOCAL);
    if (i === 0) setFrameMake(doc, id, make.id, LOCAL);
    else joinMake(doc, id, make.id, i, LOCAL);
    setShot(doc, id, { shotDurationS: 1 }, LOCAL);
  }
  const snaps = makeFrames(doc, make.id).map((frame) => ({ frame: { ...frame, width: 64, height: 36 }, children: frameChildren(doc, frame.id) }));
  return { make, makes, snaps };
}
const scratch = (makeId: string) => {
  const d = join(makesHome(), makeId, "animatic");
  return existsSync(d) ? readdirSync(d).filter((n) => n.startsWith(".")) : [];
};
const encodeNever = async () => {
  throw new Error("the encode must not start");
};

describe("3z W5: one deadline and one abort for the whole animatic", () => {
  it("a cancel between stills stops the capture, never encodes, fails the job and frees the slot (3z W5)", async () => {
    const { make, makes, snaps } = setup("cancel");
    const ac = new AbortController();
    let stills = 0;
    let registered = false;
    const run = exportAnimatic(fixtureScope(), make, ORIGIN, {
      makes,
      read: async () => snaps,
      signal: ac.signal,
      render: async () => {
        registered ||= [...clipGlobals().running.values()].some((r) => r.makeId === make.id);
        if (++stills === 2) ac.abort();
        return { bytes: PNG, contentType: "image/png", blocked: [] } as never;
      },
      clip: encodeNever,
    });
    await expect(run).rejects.toMatchObject({ reason: "aborted" });
    expect(stills).toBe(2);
    expect(registered).toBe(true);
    expect(clipGlobals().running.size).toBe(0);
    expect(latestRenderJob(getStore(fixtureScope()), make.id)).toMatchObject({ status: "failed" });
    expect(scratch(make.id)).toEqual([]);
  });

  it("a cancel during a still's capture reaches the renderer and stops it at once (3z W5)", async () => {
    const { make, makes, snaps } = setup("inflight");
    const ac = new AbortController();
    let sawSignal = false;
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 50);
    const run = exportAnimatic(fixtureScope(), make, ORIGIN, {
      makes,
      read: async () => snaps,
      signal: ac.signal,
      render: (_req, deps) =>
        new Promise((resolve, reject) => {
          const signal = (deps as { signal?: AbortSignal } | undefined)?.signal;
          sawSignal = !!signal;
          const t = setTimeout(() => resolve({ bytes: PNG, contentType: "image/png", blocked: [] } as never), 3_000);
          signal?.addEventListener("abort", () => (clearTimeout(t), reject(new Error("closed"))), { once: true });
        }),
      clip: encodeNever,
    });
    await expect(run).rejects.toMatchObject({ reason: "aborted" });
    expect(sawSignal).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(clipGlobals().running.size).toBe(0);
  });

  it("the deadline covers the stills and the encode gets only what is left (3z W5)", async () => {
    const { make, makes, snaps } = setup("deadline");
    let stills = 0;
    const run = exportAnimatic(fixtureScope(), make, ORIGIN, {
      makes,
      read: async () => snaps,
      deadlineMs: 150,
      render: async () => {
        stills++;
        await new Promise((r) => setTimeout(r, 60));
        return { bytes: PNG, contentType: "image/png", blocked: [] } as never;
      },
      clip: encodeNever,
    });
    const e = await run.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ToolRunError);
    expect(e).toMatchObject({ reason: "timeout" });
    expect(stills).toBeLessThan(5);
    expect(latestRenderJob(getStore(fixtureScope()), make.id)).toMatchObject({ status: "failed" });
    expect(clipGlobals().running.size).toBe(0);
  });

  it("the encode shares the abort and gets the time left on the deadline, not a fresh 180 s (3z W5)", async () => {
    const { make, makes, snaps } = setup("encode");
    let got: { signal?: AbortSignal; timeoutMs?: number } = {};
    await exportAnimatic(fixtureScope(), make, ORIGIN, {
      makes,
      read: async () => snaps.slice(0, 2),
      deadlineMs: 10_000,
      render: async () => ({ bytes: PNG, contentType: "image/png", blocked: [] }) as never,
      clip: async (input, clipDeps) => {
        got = { signal: input.signal, timeoutMs: clipDeps?.timeoutMs };
        return { path: input.finalPath, bytes: 1, durationS: 2, expectedS: 2, width: 64, height: 36 } as never;
      },
    });
    expect(got.signal).toBeInstanceOf(AbortSignal);
    expect(got.timeoutMs).toBeGreaterThan(0);
    expect(got.timeoutMs).toBeLessThanOrEqual(10_000);
  });

  it("missing Chromium is refused before any job row is written (3z W5)", async () => {
    const { make, makes, snaps } = setup("nochromium");
    const before = latestRenderJob(getStore(fixtureScope()), make.id);
    const e = await exportAnimatic(fixtureScope(), make, ORIGIN, { makes, read: async () => snaps, executablePath: null, clip: encodeNever }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ClipUnavailableError);
    expect(latestRenderJob(getStore(fixtureScope()), make.id)).toEqual(before);
  });
});
