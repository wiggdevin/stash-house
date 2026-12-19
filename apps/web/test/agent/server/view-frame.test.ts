// @vitest-environment node
/**
 * N6 agent sight: view_frame on the server (the run's own canvas, rendered through the export path, capped) and the
 * no-vision path (no view_items or view_frame, a plain "cannot see" rule). A fake reader and renderer keep it off
 * the sync server and Chromium.
 */
import { afterAll, describe, expect, it } from "vitest";
import type { ChatRequest, FrameNode } from "@stash/schema";
import { rmSync } from "node:fs";
import { tempStore } from "./helpers";

const dir = tempStore("view-frame");
const { ExportBusyError, ExportLimitError, ExportUnavailableError } = await import("@stash/maker/export");
const { VIEW_FRAME_LIMITS, VIEW_FRAME_MAX_CHILDREN, VIEW_FRAME_MAX_MEDIA_BYTES, VIEW_MAX_CALLS, VIEW_MAX_SIDE, frameMediaBytes, viewFrames, viewItems } = await import(
  "@/agent-server/view"
);
const { allowedTools, summarize, systemRules } = await import("@/agent-server/runner");
const { SKIP_REASON_MAX } = await import("@stash/agent/tools");
const { fixtureScope } = await import("../../fixture-store");
type LiveRun = import("@/agent-server/state").LiveRun;

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A minimal JPEG (SOF0 header only) that inspectImage reads as width x height. */
function jpeg(width: number, height: number): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 0xff, 0xd9]);
}

const frame = (id: string, extra: Partial<FrameNode> = {}, children: unknown[] = []) =>
  ({ frame: { id, name: `Frame ${id}`, width: 1080, height: 1350, makeType: "ad", ...extra } as FrameNode, children }) as unknown as import("@/library/server/export/frame-source").FrameSnapshot;

/** A real 80x100 baseline JPEG (ImageMagick, quality 30, stripped). */
const REAL_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHigjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCABkAFADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQF/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AnATtgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB//Z",
  "base64",
);
const ORIGIN = "http://127.0.0.1:5740";
const ok = async () => ({ bytes: REAL_JPEG, contentType: "image/jpeg" as const, blocked: [] as string[] });

const run = (scope = "canvas:c1", tools = ["view_items", "view_frame"]) => ({ runId: "r", scope, views: 0, tools: new Set(tools) }) as unknown as LiveRun;

describe("viewFrames (server)", () => {
  it("renders three distinct poses at the requested motion times", async () => {
    const { createCanvasDoc, createFrame, addText, setAnim, LOCAL } = await import("@stash/doc");
    const { snapshotFromDoc } = await import("@/library/server/export/frame-source");
    const { GET } = await import("@/app/export/frame-motion/[canvasId]/[nodeId]/route");
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0 }, LOCAL);
    const textId = addText(doc, { frameId, text: "Headline", width: 600, height: 80 }, LOCAL);
    setAnim(doc, textId, [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }], LOCAL);
    let html = "";
    const timesMs = [0, 500, 1000];
    const out = await viewFrames(run(), [frameId], "http://127.0.0.1:6200", {
      read: async () => snapshotFromDoc(doc, frameId),
      mediaBytes: () => 0,
      render: async ({ url, width, height }) => {
        if (url.includes("/export/frame-motion/")) {
          const page = await GET(new Request(url), { params: Promise.resolve({ canvasId: "c1", nodeId: frameId }) });
          html = await page.text();
        }
        return { bytes: jpeg(width, height), contentType: "image/jpeg", blocked: [] };
      },
    }, undefined, timesMs);
    expect([...html.matchAll(/data-pose="[^"]+" style="[^"]*opacity:([0-9.]+)/g)].map((m) => Number(m[1]))).toEqual([0, 0.5, 1]);
    expect(out.images).toHaveLength(1);
    expect(out.images[0]).toMatchObject({ frameId, frameTimesMs: timesMs });
    expect(Math.max(out.images[0]!.width, out.images[0]!.height)).toBeLessThanOrEqual(VIEW_MAX_SIDE);
  });

  it("skips motion samples at the end and tiles too narrow to see", async () => {
    const read = async (_c: string, id: string) => frame(id, { makeType: "motion", durationS: 2, width: id === "narrow" ? 2 : 500 });
    for (const [id, time, reason] of [["end", 2000, /ends at 2/], ["narrow", 0, /too small/]] as const) {
      const out = await viewFrames(run(), [id], ORIGIN, { read, render: ok }, undefined, [time]);
      expect(out).toMatchObject({ images: [], skipped: [{ frameId: id, reason: expect.stringMatching(reason) }] });
    }
  });

  it("renders frames of the run's canvas at most VIEW_MAX_SIDE px and skips missing and site frames", async () => {
    const renders: { url: string; width: number; height: number; scale?: number; format: string; javaScript?: boolean }[] = [];
    const reads: string[] = [];
    const out = await viewFrames(run(), ["f1", "gone", "site", "f1"], "http://127.0.0.1:5740", {
      read: async (canvasId, id) => {
        reads.push(`${canvasId}/${id}`);
        return id === "gone" ? null : id === "site" ? frame(id, { makeType: "site" }) : frame(id);
      },
      render: async (r) => {
        renders.push(r);
        return { bytes: jpeg(Math.round(r.width * r.scale!), Math.round(r.height * r.scale!)), contentType: "image/jpeg", blocked: [] };
      },
    });
    expect(reads).toEqual(["c1/f1", "c1/gone", "c1/site"]);
    expect(out.images).toEqual([{ frameId: "f1", name: "Frame f1", width: 819, height: 1024, mimeType: "image/jpeg", data: expect.any(String) }]);
    expect(out.skipped).toEqual([
      { frameId: "gone", reason: expect.stringContaining("not found") },
      { frameId: "site", reason: "an empty site frame: nothing is built or placed in it yet" },
    ]);
    expect(renders).toHaveLength(1);
    expect(renders[0]).toMatchObject({ width: 1080, height: 1350, format: "jpg", javaScript: false });
    expect(out.images[0]!.data).toBe(Buffer.from(jpeg(819, 1024)).toString("base64"));
    expect(renders[0]!.scale! * 1350).toBeCloseTo(VIEW_MAX_SIDE);
    expect(renders[0]!.url).toMatch(/^http:\/\/127\.0\.0\.1:5740\/export\/frame\/c1\/f1\?snap=/);
  });

  it("refuses a run without view_frame (no vision) and a library run, and shares the run's view cap with view_items", async () => {
    const deps = { read: async (_c: string, id: string) => frame(id), render: async () => ({ bytes: jpeg(800, 1000), contentType: "image/jpeg", blocked: [] }) };
    await expect(viewFrames(run("canvas:c1", ["search_library", "get_canvas"]), ["f1"], "http://127.0.0.1:5740", deps)).rejects.toMatchObject({ status: 403 });
    await expect(viewFrames(run("library"), ["f1"], "http://127.0.0.1:5740", deps)).rejects.toMatchObject({ status: 403 });
    const r = run();
    r.views = VIEW_MAX_CALLS - 1;
    await viewFrames(r, ["f1"], "http://127.0.0.1:5740", deps);
    await expect(viewFrames(r, ["f1"], "http://127.0.0.1:5740", deps)).rejects.toMatchObject({ status: 429 });
    await expect(viewItems(fixtureScope(), r, [{ itemId: "x" }], async () => new Uint8Array())).rejects.toMatchObject({ status: 429 });
  });

  it("maps a busy renderer to a skip and a missing browser to 503", async () => {
    const read = async (_c: string, id: string) => frame(id);
    const busy = await viewFrames(run(), ["f1"], "http://127.0.0.1:5740", { read, render: async () => { throw new ExportBusyError("busy"); } });
    expect(busy).toEqual({ images: [], skipped: [{ frameId: "f1", reason: expect.stringContaining("busy") }] });
    await expect(viewFrames(run(), ["f1"], "http://127.0.0.1:5740", { read, render: async () => { throw new ExportUnavailableError("none"); } })).rejects.toMatchObject({ status: 503 });
  });

  it("renders an unbuilt site frame's layers, and skips a page view, any built site (even with source layers) and an empty one with a reason the model gets whole", async () => {
    const snaps: Record<string, ReturnType<typeof frame>> = {
      source: frame("source", { makeType: "site" }, [{ id: "t1", type: "text" }]),
      page: frame("page", { makeType: "site", sitePage: "about" } as Partial<FrameNode>),
      built: frame("built", { makeType: "site", makeId: "m1" } as Partial<FrameNode>),
      builtLayers: frame("builtLayers", { makeType: "site", makeId: "m2" } as Partial<FrameNode>, [{ id: "t2", type: "text" }]),
      empty: frame("empty", { makeType: "site" }),
    };
    const rendered: string[] = [];
    const out = await viewFrames(run(), ["source", "page", "built"], ORIGIN, {
      read: async (_c, id) => snaps[id]!,
      render: async (r) => (rendered.push(r.url), ok()),
      mediaBytes: () => 0,
    });
    expect(rendered).toHaveLength(1);
    expect(out.images.map((i) => i.frameId)).toEqual(["source"]);
    expect(out.images[0]).toMatchObject({ width: 80, height: 100 });
    const tail = /you did not see it\. read_site gives text, not a picture, only if user selected the site frame or you built it; else ask him to select it$/;
    expect(out.skipped).toEqual([
      { frameId: "page", reason: expect.stringMatching(/^a site page view: /) },
      { frameId: "built", reason: expect.stringMatching(/^a built site: /) },
    ]);
    const layered = await viewFrames(run(), ["builtLayers"], ORIGIN, { read: async () => snaps.builtLayers!, render: async (q) => (rendered.push(q.url), ok()), mediaBytes: () => 0 });
    expect(layered.images).toEqual([]);
    expect(rendered).toHaveLength(1);
    expect(layered.skipped[0]!.reason).toMatch(/^a built site: /);
    for (const { reason } of [...out.skipped, ...layered.skipped]) {
      expect(reason).toMatch(tail);
      // view_frame cuts a reason past SKIP_REASON_MAX before the model reads it (Sol verify W1).
      expect(reason.length).toBeLessThanOrEqual(SKIP_REASON_MAX);
    }
    const empty = await viewFrames(run(), ["empty"], ORIGIN, { read: async () => snaps.empty!, render: ok });
    expect(empty.skipped[0]!.reason).not.toMatch(/read_site/);
  });

  it("turns a failed read, a failed render and an invalid image into skips that say the frame was not seen, keeping earlier frames", async () => {
    const out = await viewFrames(run(), ["good", "readfail", "renderfail", "limit", "junk"], ORIGIN, {
      read: async (_c, id) => {
        if (id === "readfail") throw new Error("peer down");
        return frame(id);
      },
      render: async (r) => {
        if (r.url.includes("/renderfail")) throw new Error("page crashed");
        if (r.url.includes("/limit")) throw new ExportLimitError("the export page answered HTTP 500");
        if (r.url.includes("/junk")) return { bytes: Buffer.from([1, 2, 3]), contentType: "image/jpeg" as const, blocked: [] };
        return ok();
      },
      mediaBytes: () => 0,
    });
    expect(out.images.map((i) => i.frameId)).toEqual(["good"]);
    expect(out.skipped.map((k) => k.frameId)).toEqual(["readfail", "renderfail"]);
    for (const k of out.skipped) expect(k.reason).toMatch(/you did not see it/);
    const tail = await viewFrames(run(), ["limit", "junk"], ORIGIN, {
      read: async (_c, id) => frame(id),
      render: async (r) => {
        if (r.url.includes("/limit")) throw new ExportLimitError("the export page answered HTTP 500");
        return { bytes: Buffer.from([1, 2, 3]), contentType: "image/jpeg" as const, blocked: [] };
      },
      mediaBytes: () => 0,
    });
    expect(tail.skipped).toEqual([
      { frameId: "limit", reason: expect.stringMatching(/could not be rendered \(the export page answered HTTP 500\), so you did not see it/) },
      { frameId: "junk", reason: expect.stringMatching(/empty or invalid, so you did not see it/) },
    ]);
  });

  it("stops when the chat is cancelled during a render, passes the signal and chat limits to the renderer, and refuses a closed run", async () => {
    const ac = new AbortController();
    let seen: { signal?: AbortSignal; limits?: unknown } | undefined;
    const pending = viewFrames(
      run(),
      ["f1", "f2"],
      ORIGIN,
      {
        read: async (_c, id) => frame(id),
        render: (_r, deps) =>
          new Promise((_, reject) => {
            seen = deps;
            deps?.signal?.addEventListener("abort", () => reject(new ExportLimitError("export cancelled")));
            queueMicrotask(() => ac.abort());
          }),
        mediaBytes: () => 0,
      },
      ac.signal,
    );
    await expect(pending).rejects.toMatchObject({ status: 409 });
    expect(seen?.limits).toEqual(VIEW_FRAME_LIMITS);
    expect(VIEW_FRAME_LIMITS.timeoutMs).toBeLessThan(30_000);
    const r = run();
    const closing = viewFrames(r, ["f1"], ORIGIN, { read: async (_c, id) => frame(id), render: async () => ((r as { closed?: boolean }).closed = true, ok()), mediaBytes: () => 0 });
    await expect(closing).rejects.toMatchObject({ status: 409 });
  });

  it("closing the run aborts a pending render even while the chat request is still open (Sol verify W2)", { timeout: 3000 }, async () => {
    const { closeRun } = await import("@/agent-server/state");
    const r = { ...run(), ended: new AbortController() } as LiveRun;
    const request = new AbortController();
    let renderSignal: AbortSignal | undefined;
    const pending = viewFrames(
      r,
      ["f1"],
      ORIGIN,
      {
        read: async (_c, id) => frame(id),
        render: (_q, deps) =>
          new Promise((_, reject) => {
            renderSignal = deps?.signal;
            deps?.signal?.addEventListener("abort", () => reject(new ExportLimitError("export cancelled")));
            queueMicrotask(() => closeRun(r));
          }),
        mediaBytes: () => 0,
      },
      request.signal,
    );
    await expect(pending).rejects.toMatchObject({ status: 409 });
    expect(request.signal.aborted).toBe(false);
    expect(renderSignal?.aborted).toBe(true);
  });

  it("skips a frame over the layer or media budget before rendering it", async () => {
    let renders = 0;
    const render = async () => (renders++, ok());
    const many = Array.from({ length: VIEW_FRAME_MAX_CHILDREN + 1 }, (_, i) => ({ id: `n${i}`, type: "shape" }));
    const out = await viewFrames(run(), ["many", "heavy", "fine"], ORIGIN, {
      read: async (_c, id) => (id === "many" ? frame(id, {}, many) : frame(id)),
      render,
      mediaBytes: (_r, snap) => (snap.frame.id === "heavy" ? VIEW_FRAME_MAX_MEDIA_BYTES + 1 : VIEW_FRAME_MAX_MEDIA_BYTES),
    });
    expect(renders).toBe(1);
    expect(out.images.map((i) => i.frameId)).toEqual(["fine"]);
    expect(out.skipped).toEqual([
      { frameId: "many", reason: expect.stringMatching(/201 layers.*you did not see it/) },
      { frameId: "heavy", reason: expect.stringMatching(/media files are larger.*you did not see it/) },
    ]);
  });

  it("frameMediaBytes sums distinct local layer files and counts a missing one as 0", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { workspaceMediaPath } = await import("@stash/data");
    const scope = fixtureScope();
    const root = workspaceMediaPath(scope);
    mkdirSync(join(root, "m"), { recursive: true });
    writeFileSync(join(root, "m", "a.jpg"), Buffer.alloc(1000));
    writeFileSync(join(root, "m", "b.mp4"), Buffer.alloc(5000));
    const layer = (id: string, path: string, mediaKind = "image") => ({ id, type: "layer", media: { root: "store", path }, mediaKind });
    const snap = frame("f", {}, [layer("1", "m/a.jpg"), layer("2", "m/a.jpg"), layer("3", "m/b.mp4", "video"), layer("4", "m/gone.jpg"), { id: "t", type: "text" }]);
    expect(frameMediaBytes({ ...run(), storeScope: scope } as LiveRun, snap)).toBe(6000);
  });

  it("frameMediaBytes counts a video's poster, not the video, when the page shows the poster (Sol verify W3)", async () => {
    const { mkdirSync, writeFileSync, truncateSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { workspaceMediaPath } = await import("@stash/data");
    const scope = fixtureScope();
    const root = workspaceMediaPath(scope);
    mkdirSync(join(root, "v"), { recursive: true });
    writeFileSync(join(root, "v", "big.mp4"), "");
    truncateSync(join(root, "v", "big.mp4"), VIEW_FRAME_MAX_MEDIA_BYTES + 1024); // sparse: no real 150 MB written
    writeFileSync(join(root, "v", "poster.jpg"), Buffer.alloc(339));
    const video = { id: "1", type: "layer", itemId: "vid", media: { root: "store", path: "v/big.mp4" }, mediaKind: "video" };
    const snap = frame("f", {}, [video]);
    const r = { ...run(), storeScope: scope } as LiveRun;
    expect(frameMediaBytes(r, snap, () => ({ root: "store", path: "v/poster.jpg" }))).toBe(339);
    expect(frameMediaBytes(r, snap, () => null)).toBe(VIEW_FRAME_MAX_MEDIA_BYTES + 1024);
    const rendered: string[] = [];
    const out = await viewFrames(r, ["f"], ORIGIN, {
      read: async () => snap,
      render: async (q) => (rendered.push(q.url), ok()),
      mediaBytes: (run2, s) => frameMediaBytes(run2, s, () => ({ root: "store", path: "v/poster.jpg" })),
    });
    expect(out.images.map((i) => i.frameId)).toEqual(["f"]);
    expect(rendered).toHaveLength(1);
  });
});

const req = (type: "canvas" | "library"): ChatRequest => ({
  scope: type === "canvas" ? { type: "canvas", canvasId: "c1" } : { type: "library" },
  message: "what do you see on my canvas?",
  context: { surface: type, selectedNodeIds: [], itemIds: [] },
});

describe("agent sight rules", () => {
  it("a vision model gets view_frame on a canvas only; a model without vision gets neither image tool", () => {
    expect(allowedTools(req("canvas"), true)).toContain("view_frame");
    expect(allowedTools(req("library"), true)).not.toContain("view_frame");
    const blind = allowedTools(req("canvas"), false);
    expect(blind).not.toContain("view_frame");
    expect(blind).not.toContain("view_items");
    expect(blind).toContain("get_canvas");
  });

  it("a vision model is told to look first and to say plainly when a frame was not seen; a model without vision says it reads the layout", () => {
    const sees = systemRules(req("canvas"), false, true);
    expect(sees).toMatch(/call view_frame first/);
    expect(sees).toMatch(/still renders/);
    expect(sees).toMatch(/say plainly that you could not see that frame and why, then answer from the layout and say so/);
    expect(sees).not.toMatch(/Never say you cannot see/);
    const blind = systemRules(req("canvas"), false, false);
    expect(blind).not.toMatch(/view_frame shows you/);
    expect(blind).toMatch(/cannot see the canvas/);
    expect(blind).toMatch(/reading the layout/);
    expect(systemRules(req("library"), false, true)).not.toMatch(/view_frame shows you/);
  });

  it("vague requests get exactly one question, and opinions are given when asked", () => {
    const rules = systemRules(req("canvas"), false, true);
    expect(rules).toMatch(/ask exactly ONE short question/);
    expect(rules).toMatch(/When the user asks for your opinion/);
    expect(rules).toMatch(/your own suggestions or offers do not count until he picks one/);
    expect(rules).toMatch(/A specific request \("fix the headline spacing"\) is not vague: do it/);
  });

  it("google mode: the one-question and opinion rules apply, and a canvas chat says it cannot see rendered frames (review W4)", () => {
    const prev = process.env.STASH_AUTH_MODE;
    process.env.STASH_AUTH_MODE = "google";
    try {
      const canvasRules = systemRules(req("canvas"), false, true);
      expect(canvasRules).toMatch(/ask exactly ONE short question/);
      expect(canvasRules).toMatch(/When the user asks for your opinion/);
      expect(canvasRules).toMatch(/You cannot see rendered frames in this mode/);
      expect(allowedTools(req("canvas"), true)).not.toContain("view_frame");
      const library = systemRules(req("library"), false, true);
      expect(library).toMatch(/ask exactly ONE short question/);
      expect(library).not.toMatch(/rendered frames/);
    } finally {
      if (prev === undefined) delete process.env.STASH_AUTH_MODE;
      else process.env.STASH_AUTH_MODE = prev;
    }
  });

  it("the canvas chip counts frames, not only item nodes", () => {
    const text = JSON.stringify({ nodes: [], sections: [], frames: [{ id: "f1" }, { id: "f2" }] });
    expect(summarize("get_canvas", text)).toBe("2 frames, 0 items, 0 sections");
    expect(summarize("view_frame", JSON.stringify({ shown: [{ frameId: "f1" }], skipped: [{ frameId: "s" }] }))).toBe("1 frame rendered, 1 skipped");
  });
});

describe("resolveItemImage AVIF (view only)", () => {
  it("refuses an AVIF cover for generation and accepts it for viewing", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { resolveItemImage, VIEW_IMAGE_MIMES } = await import("@/agent-server/sources");
    const home = join(dir, "home");
    mkdirSync(join(home, "media"), { recursive: true });
    writeFileSync(join(home, "media", "cover.avif"), Buffer.from([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]));
    const item = { id: "i1", title: "Avif", kind: "link", payload: {}, assets: [], rights: "unknown", cover: { media: { root: "library", path: "media/cover.avif" } } } as unknown as import("@stash/schema").StashItem;
    const store = {} as import("@stash/data").Store;
    const prev = process.env.STASH_DATA_HOME;
    process.env.STASH_DATA_HOME = home;
    try {
      expect(() => resolveItemImage(item, null, store)).toThrow(/not a png, jpeg or webp/);
      expect(resolveItemImage(item, null, store, VIEW_IMAGE_MIMES)).toMatchObject({ itemId: "i1", mime: "image/avif" });
    } finally {
      if (prev === undefined) delete process.env.STASH_DATA_HOME;
      else process.env.STASH_DATA_HOME = prev;
    }
  });
});

describe("framesInView with a real visibleBand (pan and zoom)", () => {
  it("picks the frame the screen shows after each pan", async () => {
    const { createCanvasDoc, createFrame } = await import("@stash/doc");
    const { framesInView } = await import("@stash/agent/tools");
    const { visibleBand } = await import("@/agent-ui/dock/visibleBand");
    const doc = createCanvasDoc();
    // Three 1080x1350 frames centred at x 0, 2000, 4000 (spans -540..540, 1460..2540, 3460..4540).
    const ids = [0, 2000, 4000].map((x, i) => createFrame(doc, { makeType: "ad", width: 1080, height: 1350, x, y: 0, name: `F${i}` }, "local-user"));
    // A 1440x900 screen with the dock open on the right (x 1040..1440); the band is the area left of it.
    const panel = { left: 1040, right: 1440, top: 0, bottom: 900 };
    const at = (centreX: number, zoom: number) => {
      // Put world x=centreX at the middle of the band's 1040 px, world y=0 at the middle of the screen.
      const viewport = { x: 520 - centreX * zoom, y: 450, zoom };
      const visible = visibleBand(viewport, 1440, 900, panel)!;
      return framesInView(doc, { surface: "canvas", selectedNodeIds: [], itemIds: [], visible }).ids;
    };
    expect(at(0, 0.5)).toEqual([ids[0]]);
    expect(at(2000, 0.5)).toEqual([ids[1]]);
    expect(at(4000, 0.5)).toEqual([ids[2]]);
    // Zoomed out to 0.15 at the middle frame: all three whole (canvas order on a tie).
    expect(at(2000, 0.15)).toEqual(ids);
    // Between F0 and F1 at 0.5 (band about 1984 world px wide, centred at 1000): F1's larger part first.
    expect(at(1100, 0.5)).toEqual([ids[1], ids[0]]);
  });
});
