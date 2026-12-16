import { describe, expect, it } from "vitest";
import { CREATABLE_KINDS, CreateItemInputSchema, UpdateItemInputSchema, StashItemSchema } from "../src/index";
import { CREATE_INPUTS, FIXTURES } from "../src/fixtures";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe("CreateItemInputSchema", () => {
  it("covers every creatable kind with a valid example", () => {
    expect(Object.keys(CREATE_INPUTS).sort()).toEqual([...CREATABLE_KINDS].sort());
    for (const kind of CREATABLE_KINDS) {
      const r = CreateItemInputSchema.safeParse(CREATE_INPUTS[kind]);
      expect(r.success, `${kind}: ${JSON.stringify(r.error?.issues)}`).toBe(true);
    }
  });

  it("rejects kinds a user cannot create", () => {
    for (const kind of ["font-family", "design-kit", "motion", "gif", "brand-guideline", "spaceship"]) {
      expect(CreateItemInputSchema.safeParse({ kind, title: "x", payload: {} }).success, kind).toBe(false);
    }
  });

  it("rejects server-owned fields", () => {
    for (const field of ["id", "provenance", "rights", "canvas", "createdAt", "cover", "boards"]) {
      expect(CreateItemInputSchema.safeParse({ ...CREATE_INPUTS.link, [field]: "x" }).success, field).toBe(false);
    }
  });

  it("rejects an empty title and unknown payload keys, per kind", () => {
    for (const kind of CREATABLE_KINDS) {
      const noTitle = { ...clone(CREATE_INPUTS[kind]), title: "  " };
      expect(CreateItemInputSchema.safeParse(noTitle).success, `${kind} title`).toBe(false);
      const extra = clone(CREATE_INPUTS[kind]) as { payload: Record<string, unknown> };
      extra.payload.sneaky = 1;
      expect(CreateItemInputSchema.safeParse(extra).success, `${kind} extra key`).toBe(false);
    }
  });

  it("rejects the bad shape of each kind", () => {
    const bad: Record<(typeof CREATABLE_KINDS)[number], unknown> = {
      link: { url: "javascript:alert(1)" },
      prompt: { text: "" },
      recipe: { domain: "video-edit", goal: "x", steps: [] },
      "editing-tactic": { domain: "video-edit", when: "x", how: [] },
      palette: { swatches: [{ hex: "red" }] },
      image: { media: { root: "library", path: "media/savee/x.jpg" } },
      video: { media: { root: "store", path: "../stash.db" } },
      "site-template": { demoUrl: "https://example.com/", pages: [] },
    };
    for (const kind of CREATABLE_KINDS) {
      const r = CreateItemInputSchema.safeParse({ kind, title: "Bad", payload: bad[kind] });
      expect(r.success, kind).toBe(false);
    }
  });

  it("only takes http(s) media and links", () => {
    const img = clone(CREATE_INPUTS.image) as { payload: { media: unknown } };
    img.payload.media = { root: "remote", url: "https://example.com/a.png" };
    expect(CreateItemInputSchema.safeParse(img).success).toBe(true);
    img.payload.media = { root: "remote", url: "data:image/png;base64,AAAA" };
    expect(CreateItemInputSchema.safeParse(img).success).toBe(false);
  });
});

describe("image sourceUrl (Spec 3E)", () => {
  it("is accepted on an image only, http(s) only, and never on PATCH", () => {
    const ok = CreateItemInputSchema.safeParse({ ...clone(CREATE_INPUTS.image), sourceUrl: "https://example.com/a.png" });
    expect(ok.success).toBe(true);
    expect(ok.success && ok.data.kind === "image" && ok.data.sourceUrl).toBe("https://example.com/a.png");
    expect(CreateItemInputSchema.safeParse(clone(CREATE_INPUTS.image)).success).toBe(true);
    for (const bad of ["javascript:alert(1)", "data:image/png;base64,AA", "ftp://example.com/a.png", "file:///etc/hosts", "not a url"]) {
      expect(CreateItemInputSchema.safeParse({ ...clone(CREATE_INPUTS.image), sourceUrl: bad }).success, bad).toBe(false);
    }
    for (const kind of CREATABLE_KINDS.filter((k) => k !== "image")) {
      expect(CreateItemInputSchema.safeParse({ ...clone(CREATE_INPUTS[kind]), sourceUrl: "https://example.com/" }).success, kind).toBe(false);
    }
    expect(UpdateItemInputSchema.safeParse({ sourceUrl: "https://example.com/a.png" }).success).toBe(false);
    for (const field of ["id", "provenance", "rights", "canvas", "createdAt", "cover", "boards", "unknownKey"]) {
      expect(CreateItemInputSchema.safeParse({ ...clone(CREATE_INPUTS.image), sourceUrl: "https://example.com/a.png", [field]: "x" }).success, field).toBe(false);
    }
  });
});

describe("UpdateItemInputSchema", () => {
  it("takes partial envelope changes and rejects empty or server-owned patches", () => {
    expect(UpdateItemInputSchema.safeParse({ title: "New" }).success).toBe(true);
    expect(UpdateItemInputSchema.safeParse({}).success).toBe(false);
    expect(UpdateItemInputSchema.safeParse({ kind: "image" }).success).toBe(false);
    expect(UpdateItemInputSchema.safeParse({ id: "x" }).success).toBe(false);
  });
});

describe("additive recipe and tactic fields", () => {
  it("old rows without ingredients, atS or timestamps still parse", () => {
    expect(StashItemSchema.safeParse(FIXTURES.recipe).success).toBe(true);
    expect(StashItemSchema.safeParse(FIXTURES["editing-tactic"]).success).toBe(true);
  });
});

describe("input bounds (audit 2026-12-08)", () => {
  it("caps step params and list query strings", async () => {
    const { StepInputSchema, ListItemsQuerySchema, PlacedBoundsSchema, WORLD_LIMIT } = await import("../src");
    const params = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, i]));
    expect(StepInputSchema.safeParse({ title: "t", params }).success).toBe(false);
    expect(StepInputSchema.safeParse({ title: "t", params: { a: 1 } }).success).toBe(true);
    expect(ListItemsQuerySchema.safeParse({ q: "x".repeat(501) }).success).toBe(false);
    const placed = { left: 0, top: 0, width: 1, height: 1, scaleX: 1, scaleY: 1, angle: 0 };
    expect(PlacedBoundsSchema.safeParse(placed).success).toBe(true);
    expect(PlacedBoundsSchema.safeParse({ ...placed, left: WORLD_LIMIT * 2 }).success).toBe(false);
    expect(PlacedBoundsSchema.safeParse({ ...placed, width: Number.POSITIVE_INFINITY }).success).toBe(false);
  });
});
