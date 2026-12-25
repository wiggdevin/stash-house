import { describe, expect, it } from "vitest";
import { MOTION_STUDIO_LIMITS, MotionStudioEditSchema, MotionStudioFontStackSchema, MotionStudioSpecSchema, motionStudioBytes, type MotionStudioSpec, type MotionStudioTrack } from "../src";
import { bad, ok } from "./_helpers";

const estimated = { status: "estimated" } as const;
const track = (over: Partial<MotionStudioTrack> = {}): MotionStudioTrack => ({ id: "title-in", target: { part: "title" }, prop: "y", keys: [{ t: 0, v: 40 }, { t: 400, v: 0, ease: "ease-out" }], source: estimated, ...over });
const spec = (over: Partial<MotionStudioSpec> = {}): MotionStudioSpec => ({
  version: 2, width: 640, height: 360, durationMs: 2000, background: "#101010",
  html: '<div data-part="card"><p data-part="title" data-slot="headline"></p></div>',
  styles: { card: { position: "absolute", left: 20, top: 20, width: 300, height: 120, background: { token: "accent" } }, title: { width: 260, height: 40, fontFamily: { token: "display" } } },
  fit: { title: { mode: "shrink" } }, tracks: [track()], offsets: {},
  brand: { name: "Harbor", colors: { accent: { value: "#3355ff" } }, fonts: { display: { stack: "Georgia, serif" } } },
  slots: [{ id: "headline", kind: "text", value: "Meet {brand.name}" }], markers: [{ id: "start", t: 0, label: "Start" }, { id: "end", t: 2000, label: "End" }],
  interactions: [{ id: "play", trigger: "load", from: "start", to: "end" }], report: { recreated: ["Title rise"], reused: [], notRecreated: [], confidence: "medium" }, ...over,
});
const issues = (s: unknown) => { const r = MotionStudioSpecSchema.safeParse(s); return r.success ? "" : r.error.issues.map((i) => `${i.path.join(".")}: ${i.code === "invalid_key" ? i.issues[0]?.message : i.message}`).join("\n"); };

describe("Motion Studio spec", () => {
  it("accepts a small spec and returns the same JSON", () => {
    const s = spec();
    expect(JSON.stringify(MotionStudioSpecSchema.parse(s))).toBe(JSON.stringify(s));
  });

  it("holds a dense 60 second ad of several scenes, well past 120 KB", () => {
    const parts = Array.from({ length: 200 }, (_, i) => `line-${i}`), scenes = Array.from({ length: 20 }, (_, i) => ({ id: `scene-${i}`, name: `Scene ${i}`, startMs: i * 3000, endMs: (i + 1) * 3000, parts: parts.slice(i * 10, i * 10 + 10) }));
    const s = spec({
      durationMs: 60_000, scenes, html: parts.map((p) => `<p data-part="${p}">Words</p>`).join(""), styles: Object.fromEntries(parts.map((p) => [p, { width: 200, height: 40 }])), fit: Object.fromEntries(parts.map((p) => [p, { mode: "wrap" as const }])),
      tracks: parts.flatMap((part) => (["x", "opacity"] as const).map((prop) => track({ id: `${part}-${prop}`, target: { part }, prop, keys: Array.from({ length: 12 }, (_, i) => ({ t: i * 100, v: i / 12, ease: [0.2, 0, 0, 1] as [number, number, number, number] })) }))),
    });
    expect(motionStudioBytes(s)).toBeGreaterThan(200_000);
    ok(MotionStudioSpecSchema, s);
    expect(motionStudioBytes({ a: "é€😀" })).toBe(new TextEncoder().encode(JSON.stringify({ a: "é€😀" })).length);
    const big = { ...s, tracks: s.tracks.flatMap((k) => [k, { ...k, id: `${k.id}-b` }, { ...k, id: `${k.id}-c` }]) };
    expect(motionStudioBytes(big)).toBeGreaterThan(MOTION_STUDIO_LIMITS.maxBytes);
    expect(issues(big)).toContain("use fewer keys per track");
  });

  it.each<[string, Partial<MotionStudioSpec> | Record<string, unknown>, string]>([
    ["unknown style property", { styles: { card: { clipPath: "circle()" } } }, "clipPath"],
    ["free CSS block", { baseCss: "a{}" }, "baseCss"],
    ["url in a colour", { styles: { card: { background: "url(x)" } } }, "use a hex colour"],
    ["named colour", { background: "tomato" }, "use a hex colour"],
    ["CSS in a font stack", { styles: { card: { fontFamily: "a;}b{" } } }, "a font stack is family names"],
    ["custom property track", { tracks: [{ ...track(), prop: "--x" }] }, "tracks.0.prop"],
    ["missing colour token", { background: { token: "nope" } }, 'no brand colour "nope"'],
    ["missing font token", { styles: { card: { fontFamily: { token: "nope" } } } }, 'no brand font "nope"'],
    ["too many shadows", { styles: { card: { shadows: Array.from({ length: 4 }, () => ({ x: 0, y: 0, blur: 0, color: "#000" })) } } }, "at most 3 shadows"],
    ["reserved part name", { styles: { constructor: { opacity: 1 } } }, "reserved"],
    ["keys out of order", { tracks: [track({ keys: [{ t: 5, v: 0 }, { t: 5, v: 1 }] })] }, "key times must go up"],
    ["key after the end", { tracks: [track({ keys: [{ t: 2001, v: 0 }] })] }, "the piece ends at 2000"],
    ["colour in a number track", { tracks: [track({ keys: [{ t: 0, v: "#fff" }] })] }, "y takes a number"],
    ["number in a colour track", { tracks: [track({ prop: "color", keys: [{ t: 0, v: 1 }] })] }, "color takes a hex colour"],
    ["stagger on one part", { tracks: [track({ stagger: { eachMs: 40 } })] }, "stagger needs a group"],
    ["measured without its error", { tracks: [track({ source: { status: "measured" } as never })] }, "needs method and error"],
    ["track id used twice", { tracks: [track(), track()] }, "used twice"],
    ["unknown marker", { interactions: [{ id: "a", trigger: "click", from: "start", to: "gone" }] }, 'no marker "gone"'],
    ["two loops", { interactions: ["a", "b"].map((id) => ({ id, trigger: "loop" as const, from: "start", to: "end" })) }, "only one loop"],
    ["part in two scenes", { scenes: ["a", "b"].map((id) => ({ id, name: id, startMs: 0, endMs: 1000, parts: ["card"] })) }, "belongs to one scene"],
    ["scene past the end", { scenes: [{ id: "a", name: "A", startMs: 0, endMs: 2500, parts: ["card"] }] }, "ends after the piece"],
    ["split text that stretches", { splits: { title: { by: "characters" } }, fit: { title: { mode: "stretch" } } }, "must be shrink or wrap"],
    ["logo that is not a slot", { brand: { name: "A", colors: { accent: { value: "#000" } }, fonts: { display: { stack: "serif" } }, logo: "mark" } }, "brand.logo must name"],
    ["sound from the reference", { slots: [{ id: "music", kind: "audio", media: null, provenance: { from: "reference", frameMs: 0, region: { x: 0, y: 0, width: 1, height: 1 } } }] }, "slots.0.provenance"],
    ["region outside the picture", { slots: [{ id: "shot", kind: "image", media: null, alt: "", provenance: { from: "reference", frameMs: 0, region: { x: 0.5, y: 0, width: 0.6, height: 1 } } }] }, "must stay inside"],
  ])("refuses %s and says why", (_name, over, message) => expect(issues({ ...spec(), ...over })).toContain(message));

  it("checks edits", () => {
    ok(MotionStudioEditSchema, { op: "retime", parts: ["title"], startMs: 100 });
    ok(MotionStudioEditSchema, { op: "rebrand", name: "North", colors: { accent: "#fff" }, text: { headline: "Hi" } });
    ok(MotionStudioEditSchema, { op: "color", parts: ["title.3"], prop: "color", value: { token: "accent" } });
    bad(MotionStudioEditSchema, { op: "retime", parts: ["title"] });
    bad(MotionStudioEditSchema, { op: "rebrand", startMs: 4 });
    bad(MotionStudioEditSchema, { op: "ease", parts: ["title"], ease: [2, 0, 0, 1] });
  });

  it("reads a font stack in linear time", () => {
    const start = performance.now();
    for (const text of ["a ,".repeat(66) + "!", `${" ".repeat(190)}!`, `${"a ".repeat(100_000)}!`]) expect(MotionStudioFontStackSchema.safeParse(text).success).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
    for (const text of ["Georgia, serif", "\"Playfair Display\" , 'Open Sans',sans-serif", "-apple-system"]) expect(MotionStudioFontStackSchema.safeParse(text).success, text).toBe(true);
    for (const text of ["", " ", "Georgia,", ",serif", "a,,b", "\"a", "a\"b\"", "'a\"", "x;}", "url(x)", "a\nb"]) expect(MotionStudioFontStackSchema.safeParse(text).success, text).toBe(false);
  });
  it("knows a member by one name only", () => { expect(issues(spec({ offsets: { "title.01": { x: 1, y: 0 } } }))).toContain("name.index"); expect(issues(spec({ offsets: { "title.0": { x: 1, y: 0 }, "title.10": { x: 1, y: 0 } } }))).toBe(""); });
  it("refuses an interaction between two markers at one time", () => {
    const markers = [{ id: "start", t: 0, label: "Start" }, { id: "end", t: 0, label: "End" }];
    expect(issues(spec({ markers }))).toContain('interactions.0.to: "start" and "end" are both at 0 ms');
  });
});
