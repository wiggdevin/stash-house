import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FontFaces } from "@/kinds/font-family/font-face";
import { Player } from "@/kinds/shared/player";
import { mediaUrl, type ItemKind, type StashItem } from "@stash/schema";
import {
  FIXTURES,
  ITEM_KINDS,
  KIND_RENDERERS,
  expectAccessibleControls,
  expectNoFallback,
  expectNoRawSvg,
  kindsIn,
  realItems,
  stubBrowser,
} from "./helpers";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderDetail<K extends ItemKind>(item: Extract<StashItem, { kind: K }>, onPartChange?: (p: string | null) => void) {
  const { Detail } = KIND_RENDERERS[item.kind as K];
  return render(<Detail item={item} part={null} onPartChange={onPartChange} />);
}

function detailRoot(container: HTMLElement) {
  const roots = container.querySelectorAll<HTMLElement>("[data-testid='item-detail']");
  expect(roots).toHaveLength(1);
  return roots[0]!;
}

describe("details", () => {
  it("no registry entry is still the fallback", () => {
    expectNoFallback("Detail");
  });

  it.each(ITEM_KINDS)("renders the %s fixture", (kind) => {
    stubBrowser();
    const { container } = renderDetail(FIXTURES[kind], () => undefined);
    expect(detailRoot(container).dataset.kind).toBe(kind);
    expectAccessibleControls(container, `${kind} detail`);
    expectNoRawSvg(container, `${kind} detail`);
  });

  describe("media kinds", () => {
    it("video plays from a plain src (range-served), poster first, with chapters", () => {
      const { container } = renderDetail(FIXTURES.video);
      const v = container.querySelector<HTMLVideoElement>("[data-testid='video-player-video']")!;
      expect(v.getAttribute("src")).toBe(mediaUrl(FIXTURES.video.payload.media));
      expect(v.getAttribute("poster")).toBe(mediaUrl(FIXTURES.video.payload.poster!));
      expect(v.getAttribute("preload")).toBe("metadata");
      expect(screen.getByTestId("video-player-chapter-0")).toBeTruthy();
    });

    it("motion has loop and mute controls and shows the spec when there is no file", () => {
      renderDetail(FIXTURES.motion);
      expect(screen.getByTestId("motion-spec")).toBeTruthy();
      expect(screen.getByTestId("motion-timeline").querySelectorAll("tbody tr")).toHaveLength(1);
      cleanup();
      const withFile = {
        ...FIXTURES.motion,
        payload: { ...FIXTURES.motion.payload, media: { root: "store" as const, path: "fixtures/m.mp4" }, chapters: [{ title: "Logo", label: null, startS: 1, page: null }, { title: "Credits", label: null, startS: null, page: null }] },
      };
      renderDetail(withFile);
      const loop = screen.getByTestId("motion-player-loop");
      expect(loop.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(loop);
      expect(loop.getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByTestId("motion-player-mute")).toBeTruthy();
      // a chapter with no time is kept as text, not dropped
      expect(screen.getByTestId("motion-player-chapter-list").textContent).toContain("Credits");
    });
  });

  it("player restores the trim point on load without starting playback", () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
    render(<Player src="/media/x.mp4" poster={null} title="Clip" loop={false} muted trimIn={3} testIdPrefix="t" />);
    const video = screen.getByTestId("t-video") as HTMLVideoElement;
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(3);
    expect(play).not.toHaveBeenCalled();
    play.mockRestore();
  });

  describe("font-family", () => {
    it("loads the packet font through @font-face from mediaUrl and drives axes", () => {
      const item = FIXTURES["font-family"];
      const { container } = renderDetail(item);
      const css = container.querySelector("[data-testid='font-face']")!.textContent!;
      expect(css).toContain("@font-face");
      expect(css).toContain(mediaUrl(item.payload.files[0]!.media));
      expect(css).toContain('format("truetype")');
      const slider = screen.getByTestId("font-axis-wght");
      fireEvent.change(slider, { target: { value: "700" } });
      const spec = screen.getByTestId("font-specimen");
      expect(spec.style.fontVariationSettings).toContain('"wght" 700');
      fireEvent.click(screen.getByTestId("font-style-italic"));
      expect(spec.style.fontStyle).toBe("italic");
      expect(screen.getByTestId("font-pair-0").textContent).toContain("Geist Mono");
    });

    it("server-renders @font-face css without escaping the url quotes", () => {
      const html = renderToString(<FontFaces item={FIXTURES["font-family"]} />);
      expect(html).toContain('url("');
      expect(html).not.toContain("&quot;");
    });

    it("a hostile file path cannot break out of the <style> element", () => {
      const base = FIXTURES["font-family"];
      const file = base.payload.files[0]!;
      const evil = { ...file, media: { ...file.media, path: `fonts/x"</style><script>alert(1)</script>.ttf` } };
      const item = { ...base, payload: { ...base.payload, files: [evil] } };
      const html = renderToString(<FontFaces item={item} />);
      expect(html).not.toContain("</style><script");
      expect(html).not.toContain("<script");
    });

    it("falls back to specimens when the family has no files", () => {
      const item = { ...FIXTURES["font-family"], payload: { ...FIXTURES["font-family"].payload, files: [] } };
      const { container } = renderDetail(item);
      expect(container.querySelector("[data-testid='font-face']")).toBeNull();
      expect(screen.getByTestId("font-no-files")).toBeTruthy();
      expect(screen.getByTestId("font-specimens")).toBeTruthy();
    });
  });

  describe("design-kit", () => {
    it("shows palette, typefaces, tokens and an explode-ready parts list; svg assets use the poster", () => {
      const item = {
        ...FIXTURES["design-kit"],
        assets: [
          {
            label: "Logo",
            role: "logo",
            kind: "svg" as const,
            media: { root: "library" as const, path: "packets/x/logo.svg" },
            poster: { root: "library" as const, path: "packets/x/logo.svg.png" },
            width: 100,
            height: 100,
            durationS: null,
            sourceUrl: null,
            chapterStart: null,
            tags: [],
          },
        ],
      };
      const onPart = vi.fn();
      const { container } = renderDetail(item, onPart);
      expect(screen.getByTestId("kit-palette")).toBeTruthy();
      expect(screen.getByTestId("kit-typefaces")).toBeTruthy();
      expect(screen.getByTestId("kit-tokens").textContent).toContain("--radius");
      expect(screen.getByTestId("kit-parts").querySelectorAll("[data-part]")).toHaveLength(item.canvas.parts.length);
      fireEvent.click(screen.getByTestId("kit-part-palette"));
      expect(onPart).toHaveBeenCalledWith("palette");
      const srcs = [...container.querySelectorAll("img")].map((i) => i.getAttribute("src"));
      expect(srcs).toContain(mediaUrl({ root: "library", path: "packets/x/logo.svg.png" }));
      expectNoRawSvg(container, "kit svg asset");
    });
  });

  describe("recipe and editing-tactic", () => {
    it("render markdown as data: no raw html, no script, no javascript: links", () => {
      const item = {
        ...FIXTURES.recipe,
        payload: {
          ...FIXTURES.recipe.payload,
          steps: [
            { ...FIXTURES.recipe.payload.steps[0]!, body: "Hi <script>window.__x=1</script> <b>bold</b> [bad](javascript:alert(1)) [ok](https://example.com)\n\n| a | b |\n|---|---|\n| 1 | 2 |" },
          ],
        },
      };
      const { container } = renderDetail(item);
      expect(container.querySelector("script")).toBeNull();
      expect(container.querySelector("b")).toBeNull();
      expect(container.innerHTML).not.toContain("javascript:");
      expect(container.querySelector("table")).toBeTruthy(); // gfm tables
      expect(screen.getByTestId("recipe-step-1-params").textContent).toContain("threshold_db");
    });

    it("recipe shows ingredients and the time of each step", () => {
      const item = {
        ...FIXTURES.recipe,
        payload: {
          ...FIXTURES.recipe.payload,
          ingredients: [{ name: "Interview take", amount: "1 clip", ref: null }],
          steps: [{ ...FIXTURES.recipe.payload.steps[0]!, atS: 65 }],
        },
      };
      renderDetail(item);
      expect(screen.getByTestId("recipe-ingredients").textContent).toContain("Interview take");
      expect(screen.getByTestId("recipe-ingredients").textContent).toContain("1 clip");
      expect(screen.getByTestId("recipe-step-1-at").textContent).toBe("at 1:05");
    });

    it("tactic shows its marked moments", () => {
      renderDetail({ ...FIXTURES["editing-tactic"], payload: { ...FIXTURES["editing-tactic"].payload, timestamps: [{ atS: 3, label: "cut lands" }] } });
      expect(screen.getByTestId("tactic-timestamps").textContent).toContain("0:03");
      expect(screen.getByTestId("tactic-timestamps").textContent).toContain("cut lands");
    });

    it("tactic shows when, steps, params and pitfalls", () => {
      renderDetail(FIXTURES["editing-tactic"]);
      expect(screen.getByTestId("tactic-step-1")).toBeTruthy();
      expect(screen.getByTestId("tactic-params").textContent).toContain("audioLeadFrames");
      expect(screen.getByTestId("tactic-pitfalls")).toBeTruthy();
    });
  });

  describe("prompt", () => {
    it("copies the text, highlights variables and fills them", async () => {
      const { writeText } = stubBrowser();
      renderDetail(FIXTURES.prompt);
      expect(screen.getAllByTestId("prompt-var")[0]!.textContent).toBe("{{brand}}");
      fireEvent.click(screen.getByTestId("prompt-copy"));
      expect(writeText).toHaveBeenCalledWith(FIXTURES.prompt.payload.text);
      fireEvent.change(screen.getByTestId("prompt-var-input-brand"), { target: { value: "Acme" } });
      fireEvent.click(screen.getByTestId("prompt-copy-filled"));
      expect(writeText).toHaveBeenLastCalledWith("Build a hero for Acme with a looping background video.");
    });

    it("shows a placeholder state and no copy when payload.placeholder is set", () => {
      renderDetail({ ...FIXTURES.prompt, payload: { ...FIXTURES.prompt.payload, text: "1", placeholder: true } });
      expect(screen.getByTestId("prompt-placeholder")).toBeTruthy();
      expect(screen.queryByTestId("prompt-copy")).toBeNull();
    });
  });

  it("palette swatches copy their hex", () => {
    const { writeText } = stubBrowser();
    renderDetail(FIXTURES.palette);
    fireEvent.click(screen.getByTestId("palette-swatch-copy-1"));
    expect(writeText).toHaveBeenCalledWith("#3E46FF");
  });

  it("brand guideline: pages, chapter jump and PDF link", () => {
    const item = {
      ...FIXTURES["brand-guideline"],
      payload: {
        ...FIXTURES["brand-guideline"].payload,
        pdf: { root: "library" as const, path: "packets/brand-guidelines/x/guide.pdf" },
        pages: [
          { label: "Cover", media: FIXTURES["brand-guideline"].payload.pages[0]!.media, page: 1 },
          { label: "Colour", media: FIXTURES["brand-guideline"].payload.pages[0]!.media, page: 7 },
        ],
        chapters: [
          { title: "Logo", label: null, startS: null, page: 1 },
          { title: "Colour", label: null, startS: null, page: 7 },
        ],
      },
    };
    renderDetail(item);
    expect(screen.getByTestId("guideline-pdf").getAttribute("href")).toBe(mediaUrl(item.payload.pdf));
    fireEvent.click(screen.getByTestId("guideline-chapter-1"));
    expect(screen.getByTestId("guideline-page-image").getAttribute("alt")).toContain("Colour");
    fireEvent.click(screen.getByTestId("guideline-prev"));
    expect(screen.getByTestId("guideline-page-image").getAttribute("alt")).toContain("Cover");
  });

  it("site template: pages, demo link, tech and prompt", () => {
    const item = {
      ...FIXTURES["site-template"],
      payload: { ...FIXTURES["site-template"].payload, demoUrl: "https://demo.example.com/", prompt: "Build a site.", tech: ["next", "tailwind"] },
    };
    renderDetail(item);
    expect(screen.getByTestId("site-demo").getAttribute("href")).toBe("https://demo.example.com/");
    expect(screen.getByTestId("site-tech").textContent).toContain("tailwind");
    expect(screen.getByTestId("site-prompt").textContent).toBe("Build a site.");
    expect(screen.getByTestId("site-viewer")).toBeTruthy();
  });

  it("link: domain, open link, and no unsafe href", () => {
    renderDetail(FIXTURES.link);
    expect(screen.getAllByTestId("link-domain")[0]!.textContent).toBe("example.com");
    expect(screen.getByTestId("link-open").getAttribute("rel")).toContain("noopener");
    cleanup();
    const { container } = renderDetail({ ...FIXTURES.link, payload: { ...FIXTURES.link.payload, url: "https://ok.example/", ogImage: { media: { root: "library", path: "media/x.png" }, width: 1200, height: 630 } } });
    expect(screen.getByTestId("link-og")).toBeTruthy();
    expect(container.innerHTML).not.toContain("javascript:");
  });

  describe("real library data", () => {
    let items: StashItem[] = [];
    beforeAll(() => {
      items = realItems(3);
    });

    it("covers every kind the data home has", () => {
      const kinds = kindsIn(items);
      for (const k of ["image", "video", "font-family", "design-kit", "motion", "brand-guideline", "site-template"] as const) {
        expect(kinds.has(k), `real data has ${k}`).toBe(true);
      }
    });

    it("renders a detail for each sampled item", () => {
      stubBrowser();
      for (const item of items) {
        const { container, unmount } = renderDetail(item, () => undefined);
        expect(detailRoot(container).dataset.kind).toBe(item.kind);
        expectAccessibleControls(container, `${item.id} detail`);
        expectNoRawSvg(container, `${item.id} detail`);
        unmount();
      }
    });

    it("a real font family loads its .ttf through @font-face", () => {
      const font = items.find((i): i is Extract<StashItem, { kind: "font-family" }> => i.kind === "font-family" && i.payload.files.length > 0)!;
      expect(font).toBeTruthy();
      const { container } = renderDetail(font);
      const css = container.querySelector("[data-testid='font-face']")!.textContent!;
      expect(css).toContain(mediaUrl(font.payload.files[0]!.media));
    });
  });
});
