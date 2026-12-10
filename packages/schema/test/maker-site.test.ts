import { describe, expect, it } from "vitest";
import { SiteBuildRequestSchema, SiteHostMessageSchema, SitePreviewKeyMessageSchema, SitePreviewMessageSchema, SiteRestoreInputSchema, SiteVersionSchema, SiteWriteOpSchema, SiteChangeRequestSchema } from "../src";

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

describe("targeted style operation schemas", () => {
  const target = {page:"index",stashId:"s0001"};
  const pair = {from:"#123456",to:"#ABCDEF"};
  const classes16 = Array.from({length:16}, (_,i) => "p-"+i);
  const valid = [
    {op:"class",...target,add:["p-4"]},
    {op:"class",...target,remove:["p-4"]},
    {op:"class",...target,add:classes16,remove:classes16},
    {op:"palette",colors:["#123456"]},
    {op:"palette",recolor:[pair]},
    {op:"palette",colors:Array(12).fill("#123456"),recolor:Array(24).fill(pair)},
    {op:"fonts",itemIds:["font-a"]},
    {op:"fonts",itemIds:["font-a","font-b","font-c"]},
    {op:"media",...target,src:"stash:img-a"},
    {op:"media",...target,src:"stash:img-a#assets[0]"},
    {op:"media",...target,src:"x".repeat(2048)}, // semantics are checked by the writer
  ];
  it.each(valid)("accepts shape $op (writer owns semantic validation)", op => {
    expect(SiteWriteOpSchema.safeParse(op).success).toBe(true);
    expect(SiteChangeRequestSchema.safeParse({expectRev:1,ops:[op]}).success).toBe(true);
  });
  const invalid = [
    {op:"class",...target}, {op:"class",...target,add:[],remove:[]},
    {op:"class",...target,add:Array(17).fill("p-4")},
    {op:"class",...target,remove:Array(17).fill("p-4")},
    {op:"class",...target,add:[4]}, {op:"class",page:"index",stashId:"bad",add:["p-4"]},
    {op:"class",...target,add:["p-4"],extra:true},
    {op:"palette"}, {op:"palette",colors:[]}, {op:"palette",colors:Array(13).fill("#123456")},
    {op:"palette",colors:["#123"]}, {op:"palette",colors:["#12345678"]},
    {op:"palette",recolor:[]}, {op:"palette",recolor:Array(25).fill(pair)},
    {op:"palette",recolor:[{from:"#123456",to:"#123"}]},
    {op:"palette",recolor:[{...pair,extra:true}]},
    {op:"palette",colors:["#123456"],extra:true},
    {op:"fonts",itemIds:[]}, {op:"fonts",itemIds:["a","b","c","d"]},
    {op:"fonts",itemIds:[""]}, {op:"fonts",itemIds:["a"],extra:true},
    {op:"media",...target}, {op:"media",...target,src:42},
    {op:"media",...target,src:"x".repeat(2049)},
    {op:"media",page:"index",stashId:"bad",src:"stash:img-a"},
    {op:"media",...target,src:"stash:img-a",extra:true},
  ];
  it.each(invalid)("refuses malformed shape $op", op => {
    expect(SiteWriteOpSchema.safeParse(op).success).toBe(false);
    expect(SiteChangeRequestSchema.safeParse({expectRev:1,ops:[op]}).success).toBe(false);
  });
});
