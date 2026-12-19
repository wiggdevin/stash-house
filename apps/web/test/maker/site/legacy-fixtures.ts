import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitMakeVersion, type Store } from "@stash/data";
import { copyScrollRuntime } from "@stash/maker/site";

export type LegacyFixtureName = "old-build" | "old-edit" | "old-header-edit" | "old-restore-no-spec" | "old-canvas" | "old-scroll";

const BASE_HEADER = { html: '<nav class="flex gap-4"><a href="index">Home</a><a href="about">About</a></nav>' };
const BASE_FOOTER = { html: '<p class="text-sm">Made by Studio</p>' };
const BASE_ABOUT = { path: "about", title: "About", sections: [{ key: "team", name: "Team", html: "<h2>Team</h2><p>We are a team.</p>" }] };
const BASE_SPEC = {
  title: "Studio", lang: "en", mode: "static", palette: ["#101010", "#fafafa"], fontItemIds: [], header: BASE_HEADER, footer: BASE_FOOTER,
  pages: [
    {
      path: "index", title: "Home",
      sections: [
        { key: "hero", name: "Hero", html: '<section class="p-8"><h1 class="text-5xl">Hello there</h1><p>Intro text</p><img src="stash:img_1" class="w-full" alt="Hero image"></section>' },
        { key: "work", name: "Work", html: '<h2 class="text-3xl">Work</h2><p>Work text</p><a href="https://example.com/">Elsewhere</a>' },
      ],
    },
    BASE_ABOUT,
  ],
};
const SECOND_SPEC = {
  ...BASE_SPEC,
  pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: '<section class="p-8"><h1 class="text-5xl">Second build</h1></section>' }] }, BASE_ABOUT],
};
const CANVAS_SPEC = {
  title: "Studio", lang: "en", palette: [], fontItemIds: [], mode: "static",
  pages: [
    {
      path: "index", title: "Studio",
      sections: [
        { name: "Hero", html: '<div class="relative w-full overflow-hidden [container-type:inline-size] aspect-[1440/900] bg-[#f4f1ea]"><h1 class="absolute left-[0%] top-[5%] w-[50%] h-[10%] m-0 text-[length:5cqw] font-[600] leading-[1.1] text-[color:#151515] text-left whitespace-pre-wrap break-words">Big title</h1><p class="absolute left-[25%] top-[61.667%] w-[50%] h-[10%] m-0 text-[length:1.25cqw] font-[600] leading-[1.1] text-[color:#151515] text-left whitespace-pre-wrap break-words">Body copy</p></div>' },
        { name: "Anchor pricing", html: '<div class="relative w-full overflow-hidden [container-type:inline-size] aspect-[1440/900] bg-[#f4f1ea]"><h3 class="absolute left-[25%] top-[45%] w-[50%] h-[10%] m-0 text-[length:2.222cqw] font-[600] leading-[1.1] text-[color:#151515] text-left whitespace-pre-wrap break-words">Pricing</h3></div>' },
      ],
    },
    {
      path: "page-1", title: "About us",
      sections: [{ name: "About us", html: '<div class="relative w-full overflow-hidden [container-type:inline-size] aspect-[1440/900] bg-[#f4f1ea]"><h1 class="absolute left-[25%] top-[45%] w-[50%] h-[10%] m-0 text-[length:3.333cqw] font-[600] leading-[1.1] text-[color:#151515] text-left whitespace-pre-wrap break-words">About</h1></div>' }],
    },
  ],
};
const SCROLL_SPEC = {
  title: "Scroll", lang: "en", mode: "scroll", palette: [], fontItemIds: [],
  pages: [{
    path: "index", title: "Home",
    sections: [
      { key: "film", name: "Film", html: '<section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage"><img class="sc-stage__poster" src="stash:vid_1" alt=""><video data-sc-scrub muted playsinline src="stash:vid_1"></video><p data-sc-cue="0.2">Scroll words</p></div></section>' },
      { key: "after", name: "After", html: '<h2 data-sc-in>After the film</h2><p>Plain text</p>' },
    ],
  }],
};

const doc = (title: string, body: string, scroll = false) =>
  `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<meta name="generator" content="Stash House site maker">\n<title>${title}</title>\n${scroll ? '<link rel="stylesheet" href="runtime/scrollcraft.css">\n' : ""}<link rel="stylesheet" href="styles.css">\n</head>\n<body>\n${body}\n</body>\n</html>\n`;

const INDEX_R1 = doc("Home | Studio", [
  '<header data-stash-id="s0008">\n<nav data-stash-id="s0009" class="flex gap-4"><a data-stash-id="s000a" href="index.html" aria-current="page">Home</a><a data-stash-id="s000b" href="about.html">About</a></nav>\n</header>',
  '<main>\n<section data-stash-section="hero" data-stash-id="s0000" class="p-8"><h1 data-stash-id="s0001" class="text-5xl">Hello there</h1><p data-stash-id="s0002">Intro text</p><img data-stash-id="s0003" src="media/m-c955c679243ad3cd.jpg" class="w-full" alt="Hero image"></section>',
  '<section data-stash-id="s0004" data-stash-section="work" id="work" aria-label="Work">\n<h2 data-stash-id="s0005" class="text-3xl">Work</h2><p data-stash-id="s0006">Work text</p><a data-stash-id="s0007" href="https://example.com/" rel="noopener noreferrer">Elsewhere</a>\n</section>\n</main>',
  '<footer data-stash-id="s000c">\n<p data-stash-id="s000d" class="text-sm">Made by Studio</p>\n</footer>',
].join("\n"));

const INDEX_R2_SECOND = doc("Home | Studio", [
  '<header data-stash-id="s0002">\n<nav data-stash-id="s0003" class="flex gap-4"><a data-stash-id="s0004" href="index.html" aria-current="page">Home</a><a data-stash-id="s0005" href="about.html">About</a></nav>\n</header>',
  '<main>\n<section data-stash-section="hero" data-stash-id="s0000" class="p-8"><h1 data-stash-id="s0001" class="text-5xl">Second build</h1></section>\n</main>',
  '<footer data-stash-id="s0006">\n<p data-stash-id="s0007" class="text-sm">Made by Studio</p>\n</footer>',
].join("\n"));

const ABOUT_R1 = doc("About | Studio", [
  '<header data-stash-id="s1003">\n<nav data-stash-id="s1004" class="flex gap-4"><a data-stash-id="s1005" href="index.html">Home</a><a data-stash-id="s1006" href="about.html" aria-current="page">About</a></nav>\n</header>',
  '<main>\n<section data-stash-id="s1000" data-stash-section="team" id="team" aria-label="Team">\n<h2 data-stash-id="s1001">Team</h2><p data-stash-id="s1002">We are a team.</p>\n</section>\n</main>',
  '<footer data-stash-id="s1007">\n<p data-stash-id="s1008" class="text-sm">Made by Studio</p>\n</footer>',
].join("\n"));

const CANVAS_INDEX = doc("Studio", [
  '<main>\n<section data-stash-id="s0000" id="hero" aria-label="Hero">',
  '<div data-stash-id="s0001" class="relative w-full overflow-hidden [container-type:inline-size] aspect-[1440/900] bg-[#f4f1ea]"><h1 data-stash-id="s0002" class="absolute left-[0%] top-[5%] w-[50%] h-[10%] m-0 text-[length:5cqw] font-[600] leading-[1.1] text-[color:#151515] text-left whitespace-pre-wrap break-words">Big title</h1><p data-stash-id="s0003" class="absolute left-[25%] top-[61.667%] w-[50%] h-[10%] m-0 text-[length:1.25cqw] font-[600] leading-[1.1] text-[color:#151515] text-left whitespace-pre-wrap break-words">Body copy</p></div>',
  '</section>\n<section data-stash-id="s0004" id="anchor-pricing" aria-label="Anchor pricing">',
  '<div data-stash-id="s0005" class="relative w-full overflow-hidden [container-type:inline-size] aspect-[1440/900] bg-[#f4f1ea]"><h3 data-stash-id="s0006" class="absolute left-[25%] top-[45%] w-[50%] h-[10%] m-0 text-[length:2.222cqw] font-[600] leading-[1.1] text-[color:#151515] text-left whitespace-pre-wrap break-words">Pricing</h3></div>\n</section>\n</main>',
].join("\n"));

const CANVAS_PAGE1 = doc("About us | Studio", [
  '<main>\n<section data-stash-id="s1000" id="about-us" aria-label="About us">',
  '<div data-stash-id="s1001" class="relative w-full overflow-hidden [container-type:inline-size] aspect-[1440/900] bg-[#f4f1ea]"><h1 data-stash-id="s1002" class="absolute left-[25%] top-[45%] w-[50%] h-[10%] m-0 text-[length:3.333cqw] font-[600] leading-[1.1] text-[color:#151515] text-left whitespace-pre-wrap break-words">About</h1></div>\n</section>\n</main>',
].join("\n"));

const SCROLL_INDEX = doc("Home | Scroll", [
  '<main>\n<section data-stash-id="s0000" data-stash-section="film" id="film" aria-label="Film">',
  '<section data-stash-id="s0001" data-sc-act="scrub" data-sc-span="3"><div data-stash-id="s0002" class="sc-stage" data-sc-stage><img data-stash-id="s0003" class="sc-stage__poster" src="media/m-8525fb1a1e776855.jpg" alt=""><video data-stash-id="s0004" muted playsinline src="media/m-03d986281d859c1e.mp4" data-sc-scrub></video><p data-stash-id="s0005" data-sc-cue="0.2">Scroll words</p></div></section>',
  '</section>\n<section data-stash-id="s0006" data-stash-section="after" id="after" aria-label="After">',
  '<h2 data-stash-id="s0007" data-sc-in>After the film</h2><p data-stash-id="s0008">Plain text</p>\n</section>\n</main>',
  '<script src="runtime/scrollcraft.js"></script><script src="runtime/boot.js"></script>',
].join("\n"), true);

const P2 = [{ path: "index", title: "Home", file: "index.html" }, { path: "about", title: "About", file: "about.html" }];
const MADE_IMG = [{ itemId: "img_1", part: null, role: "media" }];
const MADE_VID = [{ itemId: "vid_1", part: null, role: "media" }];
const MIN_CSS = "/* legacy */\n";

type RevDef = {
  rev: number; kind: string; note: string; pages: { path: string; title: string; file: string }[];
  bytes: number; fromRev: number | null; warnings?: string[]; source: string | null;
  files: Record<string, string>; prov?: { spec: unknown; madeFrom: unknown[] } | null; spec: unknown; scroll?: boolean;
};

function def(name: LegacyFixtureName): { madeFrom: unknown[]; media: Record<string, string>; revs: RevDef[] } {
  const b1: RevDef = { rev: 1, kind: "build", note: "Built 2 pages", pages: P2, bytes: 7575, fromRev: null, source: "spec", files: { "index.html": INDEX_R1, "about.html": ABOUT_R1 }, prov: { spec: BASE_SPEC, madeFrom: MADE_IMG }, spec: BASE_SPEC };
  const imgMedia = { "m-c955c679243ad3cd.jpg": "fake-jpeg-img-1-00" };
  switch (name) {
    case "old-build":
      return { madeFrom: MADE_IMG, media: imgMedia, revs: [b1] };
    case "old-edit":
      return {
        madeFrom: MADE_IMG, media: imgMedia,
        revs: [b1, { ...b1, rev: 2, kind: "edit", note: "Edited 2 texts", source: null, files: { "index.html": INDEX_R1.replace(">Hello there<", ">Hello edited<"), "about.html": ABOUT_R1.replace(">We are a team.<", ">We are a small team.<") } }],
      };
    case "old-header-edit":
      return {
        madeFrom: MADE_IMG, media: imgMedia,
        revs: [b1, { ...b1, rev: 2, kind: "edit", note: "Edited 1 text", source: null, files: { "index.html": INDEX_R1.replace(">About<", ">About us<"), "about.html": ABOUT_R1 } }],
      };
    case "old-restore-no-spec":
      return {
        madeFrom: [], media: imgMedia,
        revs: [
          { ...b1, prov: null },
          { rev: 2, kind: "build", note: "Built 2 pages", pages: P2, bytes: 6921, fromRev: null, source: "spec", files: { "index.html": INDEX_R2_SECOND, "about.html": ABOUT_R1 }, prov: { spec: SECOND_SPEC, madeFrom: [] }, spec: SECOND_SPEC },
          { rev: 3, kind: "restore", note: "Restored version 1", pages: P2, bytes: 7575, fromRev: 1, warnings: ["This version predates stored provenance; the current spec and sources were kept."], source: null, files: { "index.html": INDEX_R1, "about.html": ABOUT_R1 }, prov: { spec: SECOND_SPEC, madeFrom: [] }, spec: SECOND_SPEC },
        ],
      };
    case "old-canvas":
      return {
        madeFrom: [], media: {},
        revs: [{ rev: 1, kind: "build", note: "Built 2 pages", pages: [{ path: "index", title: "Studio", file: "index.html" }, { path: "page-1", title: "About us", file: "page-1.html" }], bytes: 8554, fromRev: null, source: "canvas", files: { "index.html": CANVAS_INDEX, "page-1.html": CANVAS_PAGE1 }, prov: { spec: CANVAS_SPEC, madeFrom: [] }, spec: CANVAS_SPEC }],
      };
    case "old-scroll": {
      const s1: RevDef = { rev: 1, kind: "build", note: "Built 1 page", pages: [{ path: "index", title: "Home", file: "index.html" }], bytes: 90263, fromRev: null, source: "spec", files: { "index.html": SCROLL_INDEX }, prov: { spec: SCROLL_SPEC, madeFrom: MADE_VID }, spec: SCROLL_SPEC, scroll: true };
      return {
        madeFrom: MADE_VID, media: { "m-03d986281d859c1e.mp4": "fake-mp4-vid-100", "m-8525fb1a1e776855.jpg": "fake-jpg-poster-0" },
        revs: [s1, { ...s1, rev: 2, kind: "edit", note: "Edited 1 text", source: null, files: { "index.html": SCROLL_INDEX.replace(">Plain text<", ">Plain text, edited<") } }],
      };
    }
  }
}

/** Materialize one branch-point legacy site fixture (versions, spec, rev files, media, pinned scroll runtime) into `makeId`. */
export function loadLegacyFixture(store: Store, makeId: string, siteDir: string, name: LegacyFixtureName): number {
  const f = def(name);
  if (Object.keys(f.media).length) {
    const mediaDir = join(siteDir, "media");
    mkdirSync(mediaDir, { recursive: true });
    for (const [k, v] of Object.entries(f.media)) writeFileSync(join(mediaDir, k), v);
  }
  for (const r of f.revs) {
    const revDir = join(siteDir, `r${r.rev}`);
    mkdirSync(revDir, { recursive: true });
    writeFileSync(join(revDir, "styles.css"), MIN_CSS);
    for (const [file, html] of Object.entries(r.files)) writeFileSync(join(revDir, file), html);
    if (r.prov) writeFileSync(join(revDir, "provenance.json"), JSON.stringify(r.prov));
    if (r.scroll) copyScrollRuntime(revDir);
    const json = { rev: r.rev, kind: r.kind, createdAt: "2026-12-09T16:34:00.500Z", note: r.note, pages: r.pages, bytes: r.bytes, fromRev: r.fromRev, warnings: r.warnings ?? [], source: r.source };
    commitMakeVersion(store, { makeId, expectRev: r.rev - 1, kind: r.kind, json: () => json, patch: { spec: r.spec as never, madeFrom: f.madeFrom as never } });
  }
  return f.revs[f.revs.length - 1]!.rev;
}
