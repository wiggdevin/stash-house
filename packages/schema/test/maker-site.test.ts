import { describe, expect, it } from "vitest";
import { SiteBuildRequestSchema, SiteHostMessageSchema, SitePreviewKeyMessageSchema, SitePreviewMessageSchema, SiteRestoreInputSchema, SiteVersionSchema } from "../src";

const spec = { title: "S", palette: [], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ name: "A", html: "<p>x</p>" }] }] };

describe("site maker schemas", () => {
  it("parses both build sources and refuses unknown keys", () => {
    expect(SiteBuildRequestSchema.safeParse({ source: "spec", spec }).success).toBe(true);
    expect(SiteBuildRequestSchema.safeParse({ source: "canvas", expectRev: 2 }).success).toBe(true);
    expect(SiteBuildRequestSchema.safeParse({ source: "canvas", script: "x" }).success).toBe(false);
    expect(SiteBuildRequestSchema.safeParse({ source: "spec", spec: { ...spec, pages: [{ ...spec.pages[0], path: "../x" }] } }).success).toBe(false);
  });

  it("checks preview messages from the opaque frame", () => {
    const msg = { type: "stash-site-select", stashId: "s0001", rect: { x: 0, y: 0, width: 10, height: 10 }, text: "Hi", tag: "h1", editable: true, href: null, alt: null };
    expect(SitePreviewMessageSchema.safeParse(msg).success).toBe(true);
    expect(SitePreviewMessageSchema.safeParse({ ...msg, stashId: "x\"]" }).success).toBe(false);
    expect(SitePreviewMessageSchema.safeParse({ ...msg, tag: "<img>" }).success).toBe(false);
    expect(SitePreviewKeyMessageSchema.safeParse({ type: "stash-site-key", key: "undo" }).success).toBe(true);
    expect(SitePreviewKeyMessageSchema.safeParse({ type: "stash-site-key", key: "zoom-exit" }).success).toBe(true);
    expect(SitePreviewKeyMessageSchema.safeParse({ type: "stash-site-key", key: "zoom-exit", deltaY: 4 }).success).toBe(false);
    expect(SitePreviewKeyMessageSchema.safeParse({ type: "stash-site-key", key: "Enter" }).success).toBe(false);
    expect(SiteHostMessageSchema.safeParse({ type: "stash-site-highlight", stashId: null }).success).toBe(true);
  });

  it("versions and restore inputs", () => {
    expect(SiteRestoreInputSchema.safeParse({ rev: 3, restoreRev: 1 }).success).toBe(true);
    expect(SiteRestoreInputSchema.safeParse({ rev: 3, restoreRev: 0 }).success).toBe(false);
    expect(SiteVersionSchema.safeParse({ rev: 1, kind: "build", createdAt: "t", note: "Built", pages: [], bytes: 1, fromRev: null, warnings: [] }).success).toBe(true);
  });
});

describe("site plan scroll role (slice 2X, request 2D)", () => {
  it("is optional on a plan section and closed to the three acts", async () => {
    const { SitePlanSchema } = await import("../src");
    const section = { key: "hero", type: "hero", name: "Hero" };
    expect(SitePlanSchema.parse({ sections: [section] }).sections[0]!.scrollRole).toBeUndefined();
    expect(SitePlanSchema.parse({ sections: [{ ...section, scrollRole: "scrub" }] }).sections[0]!.scrollRole).toBe("scrub");
    expect(SitePlanSchema.safeParse({ sections: [{ ...section, scrollRole: "pan" }] }).success).toBe(false);
  });
});
