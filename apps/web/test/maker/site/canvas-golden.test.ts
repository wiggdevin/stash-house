// @vitest-environment node
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSite } from "@stash/maker/site";
import { siteSpecFromFrames } from "@/maker/site/from-canvas";
import { anchorFrames, frame, text } from "./canvas-golden-frames";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const head = (title: string) => `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<meta name="generator" content="Stash House site maker">\n<title>${title}</title>\n<link rel="stylesheet" href="styles.css">\n</head>\n<body>\n<main>\n`;
const TAIL = "\n</main>\n</body>\n</html>\n";
const div = (id: string, inner: string) => `<div data-stash-id="${id}" class="relative w-full overflow-hidden [container-type:inline-size] aspect-[1440/900] bg-[#f4f1ea]">${inner}</div>`;
const box = (tag: string, id: string, l: string, t: string, sz: string, txt: string) =>
  `<${tag} data-stash-id="${id}" class="absolute left-[${l}] top-[${t}] w-[50%] h-[10%] m-0 text-[length:${sz}] font-[600] leading-[1.1] text-[color:#151515] text-left whitespace-pre-wrap break-words">${txt}</${tag}>`;

const LEGACY_INDEX = head("Studio")
  + `<section data-stash-id="s0000" id="hero" aria-label="Hero">\n${div("s0001", box("h1", "s0002", "0%", "5%", "5cqw", "Big title") + box("p", "s0003", "25%", "61.667%", "1.25cqw", "Body copy"))}\n</section>\n`
  + `<section data-stash-id="s0004" id="story" aria-label="Story">\n${div("s0005", box("h3", "s0006", "25%", "45%", "2.222cqw", "Our story"))}\n</section>` + TAIL;
const LEGACY_PAGE1 = head("About us | Studio")
  + `<section data-stash-id="s1000" id="about-us" aria-label="About us">\n${div("s1001", box("h1", "s1002", "25%", "45%", "3.333cqw", "About"))}\n</section>` + TAIL;
const ANCHOR_INDEX = head("Studio")
  + `<section data-stash-id="s0000" id="anchor-pricing" aria-label="Anchor pricing">\n${div("s0001", box("h1", "s0002", "25%", "45%", "3.333cqw", "Pricing"))}\n</section>\n`
  + `<section data-stash-id="s0003" id="anchor-faq" aria-label="anchor-faq">\n${div("s0004", box("h3", "s0005", "25%", "45%", "2.222cqw", "Questions"))}\n</section>` + TAIL;

describe("canvas builds are unchanged (S3a-1 decision 7)", () => {
  it("builds the same bytes as at the branch point", async () => {
    const frames = [
      { frame: frame("hero", 0, 450, { name: "Hero" }), children: [text("t1", "hero", 360, 90, 72, "Big title"), text("t2", "hero", 720, 600, 18, "Body copy")] },
      { frame: frame("story", 0, 1500, { name: "Story" }), children: [text("t3", "story", 720, 1500, 32, "Our story")] },
      { frame: frame("about", 1, 450, { name: "About us" }), children: [text("t4", "about", 720, 450, 48, "About")] },
    ];
    const out = mkdtempSync(join(tmpdir(), "site-canvas-golden-"));
    await buildSite({ spec: siteSpecFromFrames({ title: "Studio", frames }), outDir: join(out, "r1"), mediaDir: join(out, "media"), resolveMedia: () => null, fonts: [], defaultFont: null });
    const files = Object.fromEntries(readdirSync(join(out, "r1")).sort().map((f) => [f, readFileSync(join(out, "r1", f), "utf8")]));
    expect(Object.keys(files)).toEqual(["index.html", "page-1.html", "styles.css"]);
    expect(files["index.html"]).toBe(LEGACY_INDEX);
    expect(files["page-1.html"]).toBe(LEGACY_PAGE1);
    expect(sha(files["styles.css"]!)).toBe("a4e49a8c83131d172b9f0c80cecd64abc6b03be8a2bbb4259b3451a0b45ab915");
  });

  it('keeps the branch-point wrapper ids for frames named "Anchor pricing" and "anchor-faq" (fix batch, BLOCK 5)', async () => {
    const out = mkdtempSync(join(tmpdir(), "site-canvas-golden-"));
    await buildSite({ spec: siteSpecFromFrames({ title: "Studio", frames: anchorFrames() }), outDir: join(out, "r1"), mediaDir: join(out, "media"), resolveMedia: () => null, fonts: [], defaultFont: null, source: "canvas" });
    expect(readdirSync(join(out, "r1")).sort()).toEqual(["index.html", "styles.css"]);
    expect(readFileSync(join(out, "r1", "index.html"), "utf8")).toBe(ANCHOR_INDEX);
    expect(sha(readFileSync(join(out, "r1", "styles.css"), "utf8"))).toBe("51f9df1bb2a5b4871601e014e36e189e1e635fe0ee285c012bc3195e425fc828");
  });
});
