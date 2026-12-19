// @vitest-environment node
import { rmSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { buildUserItem, getStore, saveUpload } from "@stash/data";
import type { StoreScope } from "@stash/schema";
import { buildSandboxSrcDoc, transpileLightJsx } from "@/genui/canvas/widget-sandbox";
import { solidPng } from "@/agent-server/providers/mock";
import { fixtureScope } from "../fixture-store";
import { tempStore } from "../agent/server/helpers";

const dir = tempStore("video-to-component");
const scope: StoreScope = fixtureScope();

// Minimal valid GIF89a header + trailer so sniffUpload & resolveVideoMedia recognize it as local animated video media
const MINI_GIF = Buffer.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x02, 0x00, 0x02, 0x00, 0x80, 0x00, 0x00,
  0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00,
  0x02, 0x00, 0x00, 0x02, 0x02, 0x4c, 0x01, 0x00, 0x3b,
]);

const motionMock = vi.hoisted(() => ({
  sampleMotionResult: vi.fn(),
}));

vi.mock("@/agent-server/motion-samples", async (orig) => {
  const actual = await orig<typeof import("@/agent-server/motion-samples")>();
  return {
    ...actual,
    sampleMotionResult: motionMock.sampleMotionResult,
  };
});

const { videoToComponent } = await import("@/agent-server/video-to-component");

function seedVideoItem(title = "Spring Hero Video") {
  const store = getStore(scope);
  const saved = saveUpload(MINI_GIF, store);
  const item = buildUserItem({
    kind: "video",
    title,
    colors: ["#111827", "#1F2937", "#F97316"],
    payload: {
      media: { root: "store", path: saved.path },
      poster: null,
      width: 1280,
      height: 720,
      durationS: 5,
    },
  });
  store.putItem(item);
  return item;
}

afterEach(() => {
  motionMock.sampleMotionResult.mockReset();
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("Move 5: video-to-component runtimes & Move 11 Phase A", () => {
  it("generates plain JS+JSX for React runtime that transpiles & executes with zero SyntaxError", async () => {
    motionMock.sampleMotionResult.mockResolvedValue({
      ok: true,
      jpeg: Buffer.from([]),
      motion: {
        kind: "sampled",
        columns: 2,
        frameTimesMs: [0, 600, 1400, 2500],
        analyzedFrames: 75,
        largestChangesMs: [600, 1400],
        lastFrameMs: 2500,
        coverage: "clip",
      },
    });
    const item = seedVideoItem("React Motion Card");
    const out = await videoToComponent(scope, { itemId: item.id, runtime: "react" });

    // Must contain ZERO TypeScript syntax
    expect(out.artifact.code).not.toMatch(/\binterface\s+\w+/);
    expect(out.artifact.code).not.toContain("as string");
    expect(out.artifact.code).not.toMatch(/\(\s*ms\s*:\s*number\s*\)/);

    const transpiled = transpileLightJsx(out.artifact.code);
    // Executing transpiled code inside Function constructor proves zero SyntaxError
    const ReactStub = {
      createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
      Fragment: Symbol("Fragment"),
    };
    const fn = new Function(
      "React",
      "useState",
      "useMemo",
      "useEffect",
      `${transpiled}\nreturn __STASH_COMPONENT__;`,
    );
    const Comp = fn(
      ReactStub,
      (v: unknown) => [typeof v === "function" ? (v as () => unknown)() : v, () => undefined],
      (f: () => unknown) => f(),
      () => undefined,
    ) as (p: Record<string, unknown>) => { type: string; props: Record<string, unknown> };

    expect(typeof Comp).toBe("function");
    const rendered = Comp({ headline: "Custom Headline", accentColor: "#22C55E", speed: 1.5, autoplay: true, interactive: true });
    expect(rendered.type).toBe("div");
    expect(rendered.props.style).toEqual({ "--v2c-accent": "#22C55E", "--v2c-speed": "1.5" });

    const doc = buildSandboxSrcDoc(out.artifact, out.artifact.defaultProps ?? {});
    expect(doc).toContain("__stashMountReact");
  });

  it("generates HTML runtime wired to window.stashWidget.getProps and onProps", async () => {
    motionMock.sampleMotionResult.mockResolvedValue({ ok: false, reason: "unavailable" });
    const item = seedVideoItem("HTML Motion Card");
    const out = await videoToComponent(scope, { itemId: item.id, runtime: "html" });

    expect(out.artifact.code).toContain("window.stashWidget.getProps");
    expect(out.artifact.code).toContain("window.stashWidget.onProps");
    expect(out.artifact.code).not.toContain("window.__STASH_PROPS__");
    expect(out.artifact.code).not.toContain('"stash:props"');

    const doc = buildSandboxSrcDoc(out.artifact, { headline: "Updated Headline", accentColor: "#EC4899", speed: 2 });
    expect(doc).toContain("window.stashWidget");
    expect(doc).toContain("Updated Headline");
  });

  it("generates a valid DECLARATIVE_RUNTIME node tree with real interactive controls", async () => {
    motionMock.sampleMotionResult.mockResolvedValue({ ok: false, reason: "unavailable" });
    const item = seedVideoItem("Declarative Motion Card");
    const out = await videoToComponent(scope, { itemId: item.id, runtime: "declarative" });

    const spec = JSON.parse(out.artifact.code) as {
      type: string;
      title: string;
      children: Array<Record<string, unknown>>;
    };
    expect(spec.type).toBe("card");
    expect(spec.title).toBe("{{headline}}");
    expect(Array.isArray(spec.children)).toBe(true);

    const collectTypes = (nodes: Array<Record<string, unknown>>): string[] =>
      nodes.flatMap((n) => [
        String(n.type),
        ...(Array.isArray(n.children) ? collectTypes(n.children as Array<Record<string, unknown>>) : []),
      ]);
    const types = new Set(collectTypes(spec.children));
    expect(types.has("button")).toBe(true);
    expect(types.has("progress")).toBe(true);
    expect(types.has("slider")).toBe(true);
    expect(types.has("toggle")).toBe(true);
    expect(types.has("swatch")).toBe(true);

    expect(out.artifact.defaultProps).toMatchObject({
      activeState: "idle",
      progressPct: expect.any(Number),
    });

    const doc = buildSandboxSrcDoc(out.artifact, out.artifact.defaultProps ?? {});
    expect(doc).toContain("__stashMountDeclarative");
  });

  it("plumbs startMs, endMs, sampleFrames, part, and distinguishes observed vs synthetic timing", async () => {
    motionMock.sampleMotionResult.mockResolvedValue({
      ok: true,
      jpeg: Buffer.from([]),
      motion: {
        kind: "sampled",
        columns: 3,
        frameTimesMs: [1000, 1200, 1500, 1800, 2100, 2400, 2700, 3000],
        analyzedFrames: 60,
        largestChangesMs: [1500, 2400],
        lastFrameMs: 3000,
        coverage: "window",
      },
    });
    const item = seedVideoItem("Windowed Video");
    const out = await videoToComponent(scope, {
      itemId: item.id,
      startMs: 1000,
      endMs: 3000,
      sampleFrames: 4,
      runtime: "react",
    });

    expect(motionMock.sampleMotionResult).toHaveBeenCalledWith(expect.any(String), { startMs: 1000, endMs: 3000 });
    expect(out.observed).toBe(true);
    expect(out.coverage).toBe("window");
    expect(out.keyframes).toBe(4);
    expect(out.interactionModel).toMatchObject({
      observed: true,
      coverage: "window",
      syntheticFallback: false,
      analyzedFrames: 60,
      window: { startMs: 1000, endMs: 3000 },
    });

    // Synthetic fallback marks observed: false, coverage: "synthetic", analyzedFrames: 0
    motionMock.sampleMotionResult.mockResolvedValue({ ok: false, reason: "failed" });
    const fallback = await videoToComponent(scope, {
      itemId: item.id,
      startMs: 500,
      endMs: 2500,
      sampleFrames: 5,
    });
    expect(fallback.observed).toBe(false);
    expect(fallback.coverage).toBe("synthetic");
    expect(fallback.keyframes).toBe(5);
    expect(fallback.interactionModel).toMatchObject({
      observed: false,
      coverage: "synthetic",
      syntheticFallback: true,
      analyzedFrames: 0,
      observedFrames: [],
    });
  });

  it("rejects non-video items and invalid time windows cleanly", async () => {
    const store = getStore(scope);
    const linkItem = buildUserItem({
      kind: "link",
      title: "Article Link",
      payload: { url: "https://example.com/article", description: "Text" },
    });
    store.putItem(linkItem);

    const pngSaved = saveUpload(solidPng(32, 32, [10, 20, 30]), store);
    const staticImg = buildUserItem({
      kind: "image",
      title: "Static PNG",
      payload: { media: { root: "store", path: pngSaved.path }, width: 32, height: 32 },
    });
    store.putItem(staticImg);

    await expect(videoToComponent(scope, { itemId: linkItem.id })).rejects.toMatchObject({
      status: 422,
      message: expect.stringMatching(/not a video or animated/i),
    });
    await expect(videoToComponent(scope, { itemId: staticImg.id })).rejects.toMatchObject({
      status: 422,
      message: expect.stringMatching(/not a video or animated/i),
    });

    const vid = seedVideoItem("Bad Window Video");
    await expect(videoToComponent(scope, { itemId: vid.id, startMs: 3000, endMs: 1000 })).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/endMs must be greater than startMs/i),
    });
    await expect(videoToComponent(scope, { itemId: vid.id, part: "assets[99]" })).rejects.toMatchObject({
      status: 422,
      message: expect.stringMatching(/part "assets\[99\]"/i),
    });
  });
});
