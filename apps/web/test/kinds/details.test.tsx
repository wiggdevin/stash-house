import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FontFaces } from "@/kinds/font-family/font-face";
import { Player } from "@/kinds/shared/player";
import { mediaUrl, type ItemKind, type StashItem } from "@stash/schema";
import { FIXTURES, ITEM_KINDS, KIND_RENDERERS, expectAccessibleControls, expectNoFallback, expectNoRawSvg, kindsIn, realItems, stubBrowser } from "./helpers";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const renderDetail = <K extends ItemKind>(item: Extract<StashItem, { kind: K }>, onPartChange?: (p: string | null) => void) => {
  const { Detail } = KIND_RENDERERS[item.kind as K];
  return render(<Detail item={item} part={null} onPartChange={onPartChange} />);
};
const detailRoot = (c: HTMLElement) => { const r = c.querySelectorAll<HTMLElement>("[data-testid='item-detail']"); expect(r).toHaveLength(1); return r[0]!; };

describe("details", () => {
  it("no registry entry is still the fallback", () => expectNoFallback("Detail"));

  it.each(ITEM_KINDS)("renders the %s fixture", (kind) => {
    stubBrowser();
    const { container } = renderDetail(FIXTURES[kind], () => undefined);
    expect(detailRoot(container).dataset.kind).toBe(kind);
    expectAccessibleControls(container, `${kind} detail`);
    expectNoRawSvg(container, `${kind} detail`);
  });

  it("video plays from plain src with chapters, and motion toggles loop/mute & shows spec", () => {
    const { container } = renderDetail(FIXTURES.video), v = container.querySelector<HTMLVideoElement>("[data-testid='video-player-video']")!;
    expect([v.getAttribute("src"), v.getAttribute("poster"), v.getAttribute("preload")]).toEqual([mediaUrl(FIXTURES.video.payload.media), mediaUrl(FIXTURES.video.payload.poster!), "metadata"]);
    expect(screen.getByTestId("video-player-chapter-0")).toBeTruthy();
    cleanup();
    renderDetail(FIXTURES.motion);
    expect(screen.getByTestId("motion-timeline").querySelectorAll("tbody tr")).toHaveLength(1);
    cleanup();
    renderDetail({ ...FIXTURES.motion, payload: { ...FIXTURES.motion.payload, media: { root: "store" as const, path: "fixtures/m.mp4" }, chapters: [{ title: "Logo", label: null, startS: 1, page: null }, { title: "Credits", label: null, startS: null, page: null }] } });
    const loop = screen.getByTestId("motion-player-loop");
    expect(loop.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(loop);
    expect(loop.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("motion-player-mute")).toBeTruthy();
    expect(screen.getByTestId("motion-player-chapter-list").textContent).toContain("Credits");
  });

  it("player restores trim point on load without starting playback", () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    render(<Player src="/media/x.mp4" poster={null} title="Clip" loop={false} muted trimIn={3} testIdPrefix="t" />);
    const video = screen.getByTestId("t-video") as HTMLVideoElement;
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(3); expect(play).not.toHaveBeenCalled();
    play.mockRestore();
  });

  it("font-family loads @font-face safely, drives axes, and falls back when no files", () => {
    const item = FIXTURES["font-family"], { container } = renderDetail(item), css = container.querySelector("[data-testid='font-face']")!.textContent!;
    expect(css).toContain("@font-face"); expect(css).toContain(mediaUrl(item.payload.files[0]!.media)); expect(css).toContain('format("truetype")');
    fireEvent.change(screen.getByTestId("font-axis-wght"), { target: { value: "700" } });
    expect(screen.getByTestId("font-specimen").style.fontVariationSettings).toContain('"wght" 700');
    fireEvent.click(screen.getByTestId("font-style-italic"));
    expect(screen.getByTestId("font-specimen").style.fontStyle).toBe("italic");
    expect(screen.getByTestId("font-pair-0").textContent).toContain("Geist Mono");
    const html = renderToString(<FontFaces item={item} />);
    expect(html).toContain('url("'); expect(html).not.toContain("&quot;");
    const file = item.payload.files[0]!;
    expect(renderToString(<FontFaces item={{ ...item, payload: { ...item.payload, files: [{ ...file, media: { root: "library", path: `fonts/x"</style><script>alert(1)</script>.ttf` } }] } }} />)).not.toContain("<script");
    cleanup();
    const bare = renderDetail({ ...item, payload: { ...item.payload, files: [] } });
    expect(bare.container.querySelector("[data-testid='font-face']")).toBeNull();
    expect(screen.getByTestId("font-no-files")).toBeTruthy(); expect(screen.getByTestId("font-specimens")).toBeTruthy();
  });

  it("design-kit shows palette/typefaces/tokens/parts and uses poster for svg assets", () => {
    const item = { ...FIXTURES["design-kit"], assets: [{ label: "Logo", role: "logo", kind: "svg" as const, media: { root: "library" as const, path: "packets/x/logo.svg" }, poster: { root: "library" as const, path: "packets/x/logo.svg.png" }, width: 100, height: 100, durationS: null, sourceUrl: null, chapterStart: null, tags: [] }] };
    const onPart = vi.fn(), { container } = renderDetail(item, onPart);
    expect(screen.getByTestId("kit-tokens").textContent).toContain("--radius");
    expect(screen.getByTestId("kit-parts").querySelectorAll("[data-part]")).toHaveLength(item.canvas.parts.length);
    fireEvent.click(screen.getByTestId("kit-part-palette")); expect(onPart).toHaveBeenCalledWith("palette");
    expect([...container.querySelectorAll("img")].map((i) => i.getAttribute("src"))).toContain(mediaUrl({ root: "library", path: "packets/x/logo.svg.png" }));
    expectNoRawSvg(container, "kit svg asset");
  });

  it("recipe and editing-tactic sanitize markdown and show ingredients, step times, params & moments", () => {
    const { container } = renderDetail({ ...FIXTURES.recipe, payload: { ...FIXTURES.recipe.payload, ingredients: [{ name: "Interview take", amount: "1 clip", ref: null }], steps: [{ ...FIXTURES.recipe.payload.steps[0]!, atS: 65, body: "Hi <script>window.__x=1</script> <b>bold</b> [bad](javascript:alert(1)) [ok](https://example.com)\n\n| a | b |\n|---|---|\n| 1 | 2 |" }] } });
    expect(container.querySelector("script, b")).toBeNull(); expect(container.innerHTML).not.toContain("javascript:"); expect(container.querySelector("table")).toBeTruthy();
    expect(screen.getByTestId("recipe-step-1-params").textContent).toContain("threshold_db");
    expect(screen.getByTestId("recipe-ingredients").textContent).toContain("Interview take");
    expect(screen.getByTestId("recipe-step-1-at").textContent).toBe("at 1:05");
    cleanup();
    renderDetail({ ...FIXTURES["editing-tactic"], payload: { ...FIXTURES["editing-tactic"].payload, timestamps: [{ atS: 3, label: "cut lands" }] } });
    expect(screen.getByTestId("tactic-timestamps").textContent).toContain("0:03");
    expect(screen.getByTestId("tactic-params").textContent).toContain("audioLeadFrames"); expect(screen.getByTestId("tactic-pitfalls")).toBeTruthy();
  });

  it("prompt copies raw/filled text and hides copy on placeholder; palette copies hex", () => {
    const { writeText } = stubBrowser();
    renderDetail(FIXTURES.prompt);
    expect(screen.getAllByTestId("prompt-var")[0]!.textContent).toBe("{{brand}}");
    fireEvent.click(screen.getByTestId("prompt-copy")); expect(writeText).toHaveBeenCalledWith(FIXTURES.prompt.payload.text);
    fireEvent.change(screen.getByTestId("prompt-var-input-brand"), { target: { value: "Acme" } });
    fireEvent.click(screen.getByTestId("prompt-copy-filled")); expect(writeText).toHaveBeenLastCalledWith("Build a hero for Acme with a looping background video.");
    cleanup();
    renderDetail({ ...FIXTURES.prompt, payload: { ...FIXTURES.prompt.payload, text: "1", placeholder: true } });
    expect(screen.getByTestId("prompt-placeholder")).toBeTruthy(); expect(screen.queryByTestId("prompt-copy")).toBeNull();
    cleanup();
    renderDetail(FIXTURES.palette);
    fireEvent.click(screen.getByTestId("palette-swatch-copy-1")); expect(writeText).toHaveBeenCalledWith("#3E46FF");
  });

  it("brand-guideline, site-template and link render pages, chapters, demo and safe links", () => {
    const bg = { ...FIXTURES["brand-guideline"], payload: { ...FIXTURES["brand-guideline"].payload, pdf: { root: "library" as const, path: "packets/brand-guidelines/x/guide.pdf" }, pages: [{ label: "Cover", media: FIXTURES["brand-guideline"].payload.pages[0]!.media, page: 1 }, { label: "Colour", media: FIXTURES["brand-guideline"].payload.pages[0]!.media, page: 7 }], chapters: [{ title: "Logo", label: null, startS: null, page: 1 }, { title: "Colour", label: null, startS: null, page: 7 }] } };
    renderDetail(bg);
    expect(screen.getByTestId("guideline-pdf").getAttribute("href")).toBe(mediaUrl(bg.payload.pdf));
    fireEvent.click(screen.getByTestId("guideline-chapter-1")); expect(screen.getByTestId("guideline-page-image").getAttribute("alt")).toContain("Colour");
    fireEvent.click(screen.getByTestId("guideline-prev")); expect(screen.getByTestId("guideline-page-image").getAttribute("alt")).toContain("Cover");
    cleanup();
    renderDetail({ ...FIXTURES["site-template"], payload: { ...FIXTURES["site-template"].payload, demoUrl: "https://demo.example.com/", prompt: "Build a site.", tech: ["next", "tailwind"] } });
    expect(screen.getByTestId("site-demo").getAttribute("href")).toBe("https://demo.example.com/");
    expect(screen.getByTestId("site-tech").textContent).toContain("tailwind"); expect(screen.getByTestId("site-prompt").textContent).toBe("Build a site.");
    cleanup();
    renderDetail(FIXTURES.link);
    expect(screen.getAllByTestId("link-domain")[0]!.textContent).toBe("example.com"); expect(screen.getByTestId("link-open").getAttribute("rel")).toContain("noopener");
    cleanup();
    const { container } = renderDetail({ ...FIXTURES.link, payload: { ...FIXTURES.link.payload, url: "https://ok.example/", ogImage: { media: { root: "library", path: "media/x.png" }, width: 1200, height: 630 } } });
    expect(screen.getByTestId("link-og")).toBeTruthy(); expect(container.innerHTML).not.toContain("javascript:");
  });

  describe("real library data", () => {
    let items: StashItem[] = [];
    beforeAll(() => { items = realItems(3); });
    it("covers every kind, renders each detail, and loads a real font .ttf", () => {
      const kinds = kindsIn(items);
      for (const k of ["image", "video", "font-family", "design-kit", "motion", "brand-guideline", "site-template"] as const) expect(kinds.has(k), `real data has ${k}`).toBe(true);
      stubBrowser();
      for (const item of items) {
        const { container, unmount } = renderDetail(item, () => undefined);
        expect(detailRoot(container).dataset.kind).toBe(item.kind);
        expectAccessibleControls(container, `${item.id} detail`); expectNoRawSvg(container, `${item.id} detail`);
        unmount();
      }
      const font = items.find((i): i is Extract<StashItem, { kind: "font-family" }> => i.kind === "font-family" && i.payload.files.length > 0)!;
      expect(font).toBeTruthy();
      expect(renderDetail(font).container.querySelector("[data-testid='font-face']")!.textContent).toContain(mediaUrl(font.payload.files[0]!.media));
    });
  });
});
