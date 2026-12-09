/**
 * One valid synthetic item per kind. For tests and renderer work on kinds that have no library data yet
 * (gif, link, recipe, editing-tactic, prompt, palette). Import from "@stash/schema/fixtures".
 * Media paths point at real files in the data home where one exists, so renderers can show them.
 */
import type { ItemKind, StashItem } from "./kinds";
import { canvasRepresentation } from "./canvas";
import type { Rights } from "./primitives";

const rights: Rights = {
  use: "owned",
  educationalUse: true,
  commercialUse: false,
  redistribution: false,
  attribution: "Synthetic fixture.",
  note: "Synthetic test fixture written for Stash House.",
  basis: "fixture",
  setAt: "2026-12-06",
};

function base(id: string, kind: ItemKind, title: string, w: number | null, h: number | null, parts: string[] = []) {
  return {
    id,
    title,
    summary: `${title} (fixture)`,
    tags: ["fixture"],
    colors: ["#0E0E0E", "#FDFDFD"],
    boards: [],
    cover: null,
    assets: [],
    links: [],
    provenance: {
      origin: "user" as const,
      source: "stash-studio",
      sourceUrl: null,
      packetPath: null,
      packetType: null,
      run: null,
      derivedFrom: null,
      sourceMeta: {},
    },
    rights,
    commercialReference: null,
    docPath: null,
    canvas: canvasRepresentation(kind, { width: w, height: h }, parts),
    createdAt: "2026-12-06T00:00:00Z",
    updatedAt: null,
  };
}

const img = { root: "library" as const, path: "packets/fonts/geist/assets/specimen.png" };

export const FIXTURES: { [K in ItemKind]: Extract<StashItem, { kind: K }> } = {
  image: {
    ...base("fx-image", "image", "Geist specimen", 1600, 1200),
    kind: "image",
    payload: { media: img, width: 1600, height: 1200 },
  },
  video: {
    ...base("fx-video", "video", "Sample video", 1920, 1080),
    kind: "video",
    payload: {
      media: { root: "store", path: "fixtures/sample.mp4" },
      poster: img,
      width: 1920,
      height: 1080,
      durationS: 12.5,
      chapters: [{ title: "Open", label: null, startS: 0, page: null }],
    },
  },
  gif: {
    ...base("fx-gif", "gif", "Sample gif", 480, 480),
    kind: "gif",
    payload: { media: { root: "store", path: "fixtures/sample.gif" }, poster: null, width: 480, height: 480 },
  },
  link: {
    ...base("fx-link", "link", "Example link", 1200, 630),
    kind: "link",
    payload: {
      url: "https://example.com/article",
      domain: "example.com",
      description: "An example link.",
      ogImage: null,
      screenshot: null,
    },
  },
  "font-family": {
    ...base("fx-font", "font-family", "Geist", 1600, 1200),
    kind: "font-family",
    payload: {
      family: "Geist",
      classification: "neo-grotesk",
      designer: "Vercel",
      licence: "ofl",
      variable: true,
      weights: [100, 400, 900],
      styles: ["normal", "italic"],
      axes: [{ tag: "wght", min: 100, max: 900, default: 400 }],
      files: [
        {
          label: "Geist Regular (normal, variable)",
          media: { root: "library", path: "packets/fonts/geist/assets/Geist[wght].ttf" },
          style: "normal",
          format: "ttf",
          variable: true,
        },
      ],
      specimens: [{ media: img, width: 1600, height: 1200 }],
      pairsWith: [{ family: "Geist Mono", role: "mono" }],
      cssFamily: "Geist",
      sampleText: "Sphinx of black quartz, judge my vow",
    },
  },
  "design-kit": {
    ...base("fx-kit", "design-kit", "Technical corporate kit", 1600, 1200, ["palette"]),
    kind: "design-kit",
    payload: {
      variant: "collection",
      palette: [{ name: "Ink", hex: "#0A1224", role: "text", usage: null }],
      typefaces: [
        { name: "Geist", role: "body", foundry: null, licence: "ofl", url: null, classification: null, substitute: null },
      ],
      tokens: [{ token: "--radius", value: "6px" }],
      members: [{ role: "font", ref: { itemId: "fonts-geist", part: null }, note: null }],
      spec: null,
      film: null,
      chapters: [],
    },
  },
  motion: {
    ...base("fx-motion", "motion", "Lower third slide-in", 1920, 1080),
    kind: "motion",
    payload: {
      variant: "motion-graphic",
      media: null,
      poster: null,
      width: 1920,
      height: 1080,
      durationS: 3.2,
      loop: false,
      chapters: [],
      spec: {
        kind: "overlay",
        lengthS: 3.2,
        fps: 30,
        frame: { w: 1920, h: 1080 },
        timeline: [{ t: 0, target: "bar", prop: "x", from: -600, to: 0, dur: 0.5, ease: "cubic-bezier(0.22,1,0.36,1)" }],
        params: [{ name: "title", type: "string" }],
        composition: { engine: "hyperframes", entry: "src/index.html" },
      },
    },
  },
  recipe: {
    ...base("fx-recipe", "recipe", "Talking-head 60 s cutdown", null, null, ["body"]),
    kind: "recipe",
    payload: {
      domain: "video-edit",
      goal: "Cut a 4 min take to 60 s with captions",
      inputs: [{ name: "take", kind: "video" }],
      steps: [
        { n: 1, title: "Remove silences", body: "Cut every pause over **0.4 s**.", tool: "ffmpeg", params: { threshold_db: -35 }, refs: [{ itemId: "fx-tactic", part: null }], media: null },
        { n: 2, title: "Add captions", body: "Burn captions in the bottom third.", tool: null, params: {}, refs: [], media: null },
      ],
      outputs: [{ name: "cut", kind: "video" }],
      tools: ["ffmpeg", "takes"],
      difficulty: "easy",
      durationMin: 20,
      result: null,
      takesRecipe: null,
    },
  },
  "editing-tactic": {
    ...base("fx-tactic", "editing-tactic", "J cut", null, null, ["body"]),
    kind: "editing-tactic",
    payload: {
      domain: "video-edit",
      when: "Hide a cut in dialogue",
      how: ["Move the next clip's audio earlier by 8-12 frames", "Keep video on the current shot"],
      params: [{ name: "audioLeadFrames", default: 10, min: 4, max: 24 }],
      pitfalls: ["Do not overlap on breaths"],
      before: null,
      after: null,
      examples: [],
      related: [{ itemId: "fx-recipe", part: null }],
    },
  },
  prompt: {
    ...base("fx-prompt", "prompt", "Hero section prompt", null, null, ["text"]),
    kind: "prompt",
    payload: {
      text: "Build a hero for {{brand}} with a looping background video.",
      placeholder: false,
      targetModel: null,
      variables: [{ name: "brand", description: "Brand name", default: null }],
      result: null,
      catalogRef: null,
    },
  },
  palette: {
    ...base("fx-palette", "palette", "Night ink", null, null, ["swatches"]),
    kind: "palette",
    payload: {
      swatches: [
        { name: "Page", hex: "#0E0E0E", role: "background", usage: null },
        { name: "Brand", hex: "#3E46FF", role: "accent", usage: null },
        { name: "Glass", hex: "#FDFDFD80", role: "surface", usage: "50% white" },
      ],
    },
  },
  "brand-guideline": {
    ...base("fx-guideline", "brand-guideline", "Sample guideline", 2000, 1126, ["palette"]),
    kind: "brand-guideline",
    payload: {
      palette: [{ name: "Red", hex: "#FF0000", role: "primary", usage: null }],
      typefaces: [],
      pages: [{ label: "Logo", media: { media: img, width: 1600, height: 1200 }, page: 1 }],
      chapters: [{ title: "Logo", label: null, startS: null, page: 1 }],
      pdf: null,
      format: "pdf",
    },
  },
  "site-template": {
    ...base("fx-site", "site-template", "Sample template", 1440, 900, ["palette"]),
    kind: "site-template",
    payload: {
      variant: "user",
      scope: "site",
      pages: [{ name: "Home", url: null, media: { media: img, width: 1600, height: 1200 }, fullHeight: null }],
      demoUrl: null,
      tech: ["next"],
      palette: [{ name: "Ink", hex: "#111111", role: "text", usage: null }],
      typefaces: [],
      prompt: null,
      motion: null,
      sourceFolder: null,
    },
  },
};

/**
 * One valid POST /api/items body per creatable kind (synthetic, for tests). Image and video point at
 * placeholder upload paths: tests that hit the route replace them with real uploads first.
 */
export const CREATE_INPUTS = {
  link: { kind: "link", title: "Fixture link", payload: { url: "https://example.com/article" } },
  prompt: {
    kind: "prompt",
    title: "Fixture prompt",
    owned: true,
    payload: { text: "Build a hero for {{brand}}.", variables: [{ name: "brand" }] },
  },
  recipe: {
    kind: "recipe",
    title: "Fixture recipe",
    tags: ["fixture"],
    owned: true,
    payload: {
      domain: "video-edit",
      goal: "Cut a take to 60 s",
      steps: [
        { title: "Remove silences", body: "Cut pauses over 0.4 s.", tool: "ffmpeg", params: { threshold_db: -35 }, atS: 0 },
        { title: "Add captions", atS: 12.5 },
      ],
      tools: ["ffmpeg"],
      ingredients: [{ name: "Raw take", amount: "1" }],
      difficulty: "easy",
      durationMin: 20,
    },
  },
  "editing-tactic": {
    kind: "editing-tactic",
    title: "Fixture tactic",
    payload: {
      domain: "video-edit",
      when: "Hide a cut in dialogue",
      how: ["Lead the next clip's audio by 10 frames"],
      params: [{ name: "audioLeadFrames", default: 10, min: 4, max: 24 }],
      pitfalls: ["Do not overlap on breaths"],
      timestamps: [{ atS: 3.2, label: "cut" }],
    },
  },
  palette: {
    kind: "palette",
    title: "Fixture palette",
    payload: { swatches: [{ name: "Ink", hex: "#0e0e0e" }, { hex: "#3E46FF", role: "accent" }] },
  },
  image: {
    kind: "image",
    title: "Fixture image",
    payload: { media: { root: "store", path: "uploads/u_00000000000000000000000000000001.png" }, width: 4, height: 5 },
  },
  video: {
    kind: "video",
    title: "Fixture video",
    payload: {
      media: { root: "store", path: "uploads/u_00000000000000000000000000000002.mp4" },
      poster: { root: "store", path: "uploads/u_00000000000000000000000000000001.png" },
      width: 16,
      height: 9,
      durationS: 2,
    },
  },
  "site-template": {
    kind: "site-template",
    title: "Fixture site",
    tags: ["portfolio"],
    payload: {
      demoUrl: "https://example.com/",
      pages: [{ name: "Home", url: "https://example.com/", media: { media: { root: "store", path: "uploads/u_00000000000000000000000000000001.png" }, width: 880, height: 660 } }],
      tech: ["Webflow"],
      palette: [{ hex: "#0E0E0E" }],
    },
  },
} as const;
