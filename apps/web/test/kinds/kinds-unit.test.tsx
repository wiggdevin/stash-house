import { brandKitPayload, deriveBrandKit } from "@stash/maker/brand";
import type { CanvasItemNode, StashItem } from "@stash/schema";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KindRenderer } from "@/contracts";
import { fillPrompt } from "@/kinds/prompt";
import { KIND_RENDERERS } from "@/kinds/registry";
import { Player } from "@/kinds/shared/player";
import { VideoLikeSheet } from "@/kinds/shared/video-sheet";
import { FIXTURES, nodeFor } from "./helpers";

let play: ReturnType<typeof vi.spyOn>;
beforeEach(() => { play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve()); vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const video = () => screen.getByTestId("t-video") as HTMLVideoElement;
const setProp = (el: HTMLVideoElement, k: "paused" | "ended", v: boolean) => Object.defineProperty(el, k, { value: v, configurable: true });

describe("Player trim & video sheet trim fields", () => {
  it.each([
    { name: "stopped at trim-out restarts at trim-in", props: { loop: false, trimIn: 1, trimOut: 3 }, time: 3.1, ev: "play-click", ended: false, expectTime: 1 },
    { name: "ended with no trim-out restarts at trim-in", props: { loop: false, trimIn: 2 }, time: 10, ev: "play-click", ended: true, expectTime: 2 },
    { name: "looping with only trim-in disables native loop and restarts at trim-in", props: { loop: true, trimIn: 5 }, time: 10, ev: "ended", ended: false, expectTime: 5 },
    { name: "looping with trim-out past end restarts at 0", props: { loop: true, trimOut: 99 }, time: 10, ev: "ended", ended: false, expectTime: 0 },
  ])("$name", ({ props, time, ev, ended, expectTime }) => {
    render(<Player src="/media/x.mp4" poster={null} title="Clip" muted testIdPrefix="t" {...props} />);
    const el = video();
    if (props.loop) expect(el.loop).toBe(false);
    el.currentTime = time;
    if (ev === "play-click") { if (!ended) fireEvent.timeUpdate(el); setProp(el, "paused", true); if (ended) setProp(el, "ended", true); fireEvent.click(screen.getByTestId("t-play")); }
    else fireEvent.ended(el);
    expect(el.currentTime).toBe(expectTime); expect(play).toHaveBeenCalled();
  });

  it("an untrimmed loop keeps native loop", () => {
    render(<Player src="/media/x.mp4" poster={null} title="Clip" loop muted testIdPrefix="t" />);
    expect(video().loop).toBe(true);
  });

  function Harness({ initial, writes }: { initial: Record<string, unknown>; writes: Record<string, unknown>[] }) {
    const [node, setNode] = useState<CanvasItemNode>(() => nodeFor(FIXTURES.video, initial));
    return <VideoLikeSheet kind="video" title="Clip" node={node} screenWidth={600} src="/media/x.mp4" poster={null} chapters={[]} durationS={20} defaultLoop onViewChange={(view) => { writes.push(view); setNode((n) => { const next = { ...n, ...view } as Record<string, unknown>; for (const [k, v] of Object.entries(view)) if (v === undefined) delete next[k]; return next as CanvasItemNode; }); }} />;
  }

  it("trim fields keep multi-digit typing, clear on blur, and reject invalid bounds", () => {
    const writes: Record<string, unknown>[] = [];
    render(<Harness initial={{ viewTrimIn: 5 }} writes={writes} />);
    const out = screen.getByTestId("video-trim-out") as HTMLInputElement;
    fireEvent.focus(out); fireEvent.change(out, { target: { value: "1" } }); expect(out.value).toBe("1");
    fireEvent.change(out, { target: { value: "12" } }); expect(out.value).toBe("12"); expect(writes.at(-1)).toEqual({ viewTrimOut: 12 });
    cleanup();
    const w2: Record<string, unknown>[] = [];
    render(<Harness initial={{ viewTrimOut: 8 }} writes={w2} />);
    const out2 = screen.getByTestId("video-trim-out") as HTMLInputElement;
    fireEvent.focus(out2); fireEvent.change(out2, { target: { value: "" } }); expect(w2).toEqual([]);
    fireEvent.blur(out2); expect(w2.at(-1)).toEqual({ viewTrimOut: undefined }); expect(out2.value).toBe("");
    cleanup();
    const w3: Record<string, unknown>[] = [];
    render(<Harness initial={{ viewTrimIn: 1, viewTrimOut: 4 }} writes={w3} />);
    const tin = screen.getByTestId("video-trim-in") as HTMLInputElement;
    fireEvent.focus(tin); fireEvent.change(tin, { target: { value: "8" } }); expect(w3.some((w) => w.viewTrimIn === 8)).toBe(false);
    fireEvent.blur(tin); expect(tin.value).toBe("1");
  });
});

describe("fillPrompt, parts naming & design-kit specimen", () => {
  it("fillPrompt ignores undeclared Object.prototype keys but fills declared ones", () => {
    expect(fillPrompt("{{brand}} {{constructor}} {{__proto__}} {{toString}}", { brand: "Acme" })).toBe("Acme {{constructor}} {{__proto__}} {{toString}}");
    expect(fillPrompt("{{constructor}}", { constructor: "Builder" })).toBe("Builder");
  });

  it("site-template parts name typefaces; design-kit asset/part controls say Select", () => {
    const face = (name: string) => ({ name, role: null, foundry: null, licence: null, url: null, classification: null, substitute: null });
    const site = { ...FIXTURES["site-template"], canvas: { ...FIXTURES["site-template"].canvas, parts: ["palette", "typefaces[0]", "typefaces[1]"] }, payload: { ...FIXTURES["site-template"].payload, typefaces: [face("Inter Display"), face("Fraunces")] } } as Extract<StashItem, { kind: "site-template" }>;
    const SiteDetail = KIND_RENDERERS["site-template"].Detail;
    render(<SiteDetail item={site} part={null} onPartChange={() => undefined} />);
    const txt = screen.getByTestId("site-parts").textContent!;
    expect(txt).toContain("Inter Display"); expect(txt).toContain("Fraunces"); expect(txt).not.toContain("Typeface 1");
    cleanup();

    const kit = { ...FIXTURES["design-kit"], canvas: { ...FIXTURES["design-kit"].canvas, parts: ["palette", "assets[0]"] }, assets: [{ label: "Hero shot", role: "photo", kind: "image" as const, media: { root: "library" as const, path: "packets/x/hero.png" }, poster: null, width: 100, height: 100, durationS: null, sourceUrl: null, chapterStart: null, tags: [] }] } as Extract<StashItem, { kind: "design-kit" }>;
    const KitDetail = KIND_RENDERERS["design-kit"].Detail;
    function View() { const [part, setPart] = useState<string | null>(null); return <KitDetail item={kit} part={part} onPartChange={setPart} />; }
    render(<View />);
    expect(screen.queryByRole("button", { name: /^Open\b/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Select Hero shot" }));
    expect(screen.getByRole("button", { name: "Select part Hero shot" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Select part Palette" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("design-kit specimen draws made brand kit, library kit, and skips <2 colours", () => {
    const Detail = KIND_RENDERERS["design-kit"].Detail;
    const spec = { ...deriveBrandKit({ name: "Dune", sources: [], palette: ["#f4efe6", "#1b1712", "#c2703d"] }).spec, radius: 4, voice: ["Calm", "Warm"] };
    render(<Detail item={{ ...FIXTURES["design-kit"], title: "Dune", payload: brandKitPayload(spec) }} part={null} />);
    expect(screen.getByTestId("kit-specimen-ground").getAttribute("data-canvas")).toBe("#f4efe6");
    expect(screen.getByTestId("kit-specimen-ramp").querySelectorAll("li").length).toBeGreaterThanOrEqual(5);
    expect(screen.getByTestId("kit-specimen-voice").textContent).toBe("Calm · Warm");
    expect((screen.getByTestId("kit-specimen-button") as HTMLElement).style.borderRadius).toBe("4px");
    expect(screen.getByTestId("kit-palette")).toBeTruthy();
    cleanup();
    const sw = (name: string, hex: string, role: string | null) => ({ name, hex, role, usage: null });
    render(<Detail item={{ ...FIXTURES["design-kit"], payload: { ...FIXTURES["design-kit"].payload, spec: null, palette: [sw("Paper", "#fafafa", "background"), sw("Ink", "#111111", "text"), sw("Signal", "#2255ff", "accent")] } }} part={null} />);
    expect(screen.getByTestId("kit-specimen-ground").getAttribute("data-canvas")).toBe("#fafafa");
    expect(screen.queryByTestId("kit-specimen-ramp")).toBeNull();
    cleanup();
    render(<Detail item={{ ...FIXTURES["design-kit"], payload: { ...FIXTURES["design-kit"].payload, palette: FIXTURES["design-kit"].payload.palette.slice(0, 1) } }} part={null} />);
    expect(screen.queryByTestId("kit-specimen")).toBeNull();
  });
});

describe("detail actions without the library", () => {
  const detail = (item: StashItem) => {
    const Detail = (KIND_RENDERERS[item.kind] as KindRenderer).Detail;
    return render(<Detail item={item} part={null} onPartChange={() => undefined} />);
  };

  it("copies a kit token from its icon and says when copying failed", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const kit = FIXTURES["design-kit"];
    detail({ ...kit, payload: { ...kit.payload, tokens: [{ token: "--radius", value: "4px" }] } });
    fireEvent.click(screen.getByRole("button", { name: "Copy token --radius" }));
    expect(writeText).toHaveBeenCalledWith("--radius: 4px");
    await waitFor(() => expect(screen.getByTestId("kit-token-copy-0").dataset.state).toBe("copied"));
    cleanup();
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    detail(FIXTURES.palette);
    fireEvent.click(screen.getByRole("button", { name: "Copy all hex values" }));
    await waitFor(() => expect(screen.getByTestId("palette-copy-all").textContent).toBe("Copy failed"));
  });

  it("expands the build prompt and opens the demo and the PDF in a new tab", () => {
    const site = FIXTURES["site-template"], guide = FIXTURES["brand-guideline"];
    detail({ ...site, payload: { ...site.payload, prompt: "Build a site.", demoUrl: "https://example.com/demo" } });
    const toggle = screen.getByRole("button", { name: "Expand prompt" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Collapse prompt" }).getAttribute("aria-expanded")).toBe("true");
    const demo = screen.getByTestId("site-demo");
    expect([demo.getAttribute("href"), demo.getAttribute("target"), demo.getAttribute("rel")]).toEqual(["https://example.com/demo", "_blank", "noopener noreferrer"]);
    cleanup();
    detail({ ...site, payload: { ...site.payload, demoUrl: "javascript:alert(1)" } });
    expect(screen.queryByTestId("site-demo")).toBeNull();
    cleanup();
    detail({ ...guide, payload: { ...guide.payload, pdf: { root: "remote", url: "https://example.com/guide.pdf" } } });
    expect(screen.getByTestId("guideline-pdf").getAttribute("href")).toBe("https://example.com/guide.pdf");
  });

  it("lets a tall canvas sheet scroll, but not a tiny one", () => {
    const Sheet = KIND_RENDERERS.video.Sheet, item = FIXTURES.video;
    for (const [width, scrolls] of [[600, true], [100, false]] as const) {
      render(<Sheet item={item} node={nodeFor(item)} screenWidth={width} onViewChange={() => undefined} />);
      expect(screen.getByTestId("item-sheet").classList.contains("overflow-auto")).toBe(scrolls);
      cleanup();
    }
  });
});
