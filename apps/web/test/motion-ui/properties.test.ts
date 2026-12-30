import { expect, it } from "vitest";
import { applyMotionEdit, motionAt } from "@stash/maker/motion-studio";
import { buildPreview } from "@/motion-ui/preview";
import { EASE_PRESETS, properties, visibility } from "@/motion-ui/properties";
import { card, toggles } from "../../../../packages/maker/test/fixtures/motion-studio";

it("edits the words of an owned part as they show, at rest, while the playhead is in one of its states", () => {
  const spec = toggles();
  spec.brand = { name: "Acme", colors: {}, fonts: {} };
  spec.html = spec.html.replace('aria-label="One"></button>', 'aria-label="One"></button><p data-part="word">Off</p>');
  spec.styles.word = { width: 60, height: 20 };
  spec.fit = { word: { mode: "shrink" } };
  spec.tracks.push({ id: "say", target: { part: "word" }, prop: "text", keys: [{ t: 0, v: "Acme off" }, { t: 800, v: "{brand.name} on" }], source: { status: "estimated" } });
  spec.interactions[1]!.owns = ["one", "word"];
  const row = properties(buildPreview({ spec, urls: {} }), ["word"], 1000).find(r => r.id === "copy-word")!;
  expect(row.fields[0]!.value).toBe("Acme off");
  // The words at rest have the name typed out, and those of the state are linked to the brand.
  expect(row.edit(["Acme no"])).toMatchObject({ op: "copy", target: { part: "word" }, value: "Acme no" });
});

it("exposes opacity, fit mode, numeric clipInset, and video slot trim controls via patch edits", () => {
  const spec = card();
  spec.html = spec.html.replace("</div>", '<video data-part="clip" data-slot="clip"></video></div>');
  spec.styles.clip = { position: "absolute", left: 0, top: 0, width: 120, height: 80 };
  spec.slots.push({ id: "clip", kind: "video", media: null, alt: "Demo", provenance: { from: "user" }, inMs: 100, outMs: 900, rate: 1.5, loop: true });
  const preview = buildPreview({ spec, urls: {} });

  const titleRows = properties(preview, ["title"], 0);
  expect(titleRows.find(r => r.id === "opacity")?.edit(["0.4"])).toMatchObject({ op: "patch", parts: ["title"], patch: { styles: { title: expect.objectContaining({ opacity: 0.4 }) } } });
  expect(titleRows.find(r => r.id === "fit")?.edit(["stretch"])).toMatchObject({ op: "patch", parts: ["title"], patch: { fit: { title: { mode: "stretch" } } } });
  expect(titleRows.find(r => r.id === "clip")?.edit(["10", "0", "20", "0"])).toMatchObject({ op: "patch", parts: ["title"], patch: { styles: { title: expect.objectContaining({ clipTop: 10, clipBottom: 20 }) } } });

  const videoTrim = properties(preview, ["clip"], 0).find(r => r.id === "video-trim-clip")!;
  expect(videoTrim.fields.map(f => f.value)).toEqual(["100", "900", "1.5", "true"]);
  expect(videoTrim.edit(["200", "", "2", "false"])).toMatchObject({ op: "patch", parts: ["clip"], patch: { slots: [expect.objectContaining({ id: "clip", inMs: 200, rate: 2 })] } });
  expect(videoTrim.edit(["200", "", "2", "false"])).not.toMatchObject({ patch: { slots: [expect.objectContaining({ outMs: expect.anything() })] } });

  const clipped = card();
  clipped.styles.card = { ...clipped.styles.card, clipLeft: 100 };
  expect(visibility(buildPreview({ spec: clipped, urls: {} }), "card", 0)).toBeNull();

  const negClip = card();
  negClip.styles.card = { ...negClip.styles.card, clipBottom: 100 };
  negClip.tracks.push({
    id: "card-spring-clip",
    target: { part: "card" },
    prop: "clipTop",
    keys: [{ t: 0, v: 20 }, { t: 1000, v: 0, ease: { spring: { bounce: 0.7 } } }],
    source: { status: "estimated" },
  });
  const negPreview = buildPreview({ spec: negClip, urls: {} });
  // Find an overshoot timestamp where raw clipTop < 0 while clipBottom === 100.
  const overshootMs = Array.from({ length: 100 }, (_, i) => i * 10).find(ms => Number(motionAt(negPreview.doc, negPreview.plan, ms).card?.clipTop ?? 0) < 0);
  expect(overshootMs).toBeDefined();
  expect(visibility(negPreview, "card", overshootMs!)).toBeNull();
});

it("isolates single clip edge edits mid-wipe and leaves sibling clip tracks untouched", () => {
  const spec = card();
  spec.tracks.push({
    id: "title-wipe",
    target: { part: "title" },
    prop: "clipRight",
    keys: [{ t: 0, v: 100 }, { t: 1000, v: 0, ease: "linear" }],
    source: { status: "estimated" },
  });
  const preview = buildPreview({ spec, urls: {} });
  const clipRow = properties(preview, ["title"], 500).find(r => r.id === "clip")!;
  const edit = clipRow.edit(["15", clipRow.fields[1]!.value, clipRow.fields[2]!.value, clipRow.fields[3]!.value], undefined, 0);
  expect(edit).toMatchObject({ op: "patch", parts: ["title"], patch: { styles: { title: { clipTop: 15 } } } });
  expect((edit as Extract<typeof edit, { op: "patch" }>).patch.styles?.title).not.toHaveProperty("clipRight");
  expect((edit as Extract<typeof edit, { op: "patch" }>).patch.setTracks).toBeUndefined();
  const applied = applyMotionEdit(spec, edit);
  expect(applied.ok).toBe(true);
  if (applied.ok) {
    expect(applied.spec.tracks.find(t => t.id === "title-wipe")?.keys).toEqual([{ t: 0, v: 100 }, { t: 1000, v: 0, ease: "linear" }]);
  }
});

it("resolves staggered group tracks when editing opacity so the playhead matches the typed value", () => {
  const spec = card();
  const preview = buildPreview({ spec, urls: {} });
  const edit = properties(preview, ["row-b"], 200).find(r => r.id === "opacity")!.edit(["0.8"]);
  const applied = applyMotionEdit(spec, edit);
  expect(applied.ok).toBe(true);
  if (!applied.ok) return;
  const nextPreview = buildPreview({ spec: applied.spec, urls: {} });
  expect(motionAt(nextPreview.doc, nextPreview.plan, 200)["row-b"]?.opacity).toBeCloseTo(0.8, 3);
  expect(applied.spec.tracks.find(t => t.id === "rows-fade")?.target).toEqual({ group: "rows", except: ["row-b"] });
});

it("combines left+x and top+y for stretch, refuses incompatible animated tracks, validates video trim scope/order, and omits hold preset", () => {
  expect(EASE_PRESETS.some(p => p.value === "hold")).toBe(false);

  const spec = card();
  spec.styles.title = { ...spec.styles.title, position: "absolute", left: 40, top: 20, x: 10, y: -5 };
  const stretchEdit = properties(buildPreview({ spec, urls: {} }), ["title"], 0).find(r => r.id === "fit")!.edit(["stretch"]);
  expect(stretchEdit).toMatchObject({ op: "patch", parts: ["title"], patch: { styles: { title: expect.objectContaining({ x: 50, y: 15 }) } } });

  const animated = card();
  animated.tracks.push({ id: "title-rot", target: { part: "title" }, prop: "rotate", keys: [{ t: 0, v: 0 }, { t: 400, v: 15 }], source: { status: "estimated" } });
  const fitRow = properties(buildPreview({ spec: animated, urls: {} }), ["title"], 0).find(r => r.id === "fit")!;
  expect(fitRow.fields[0]!.options?.find(o => o.value === "stretch")?.disabled).toBe(true);
  expect(() => fitRow.edit(["stretch"])).toThrow(/rotate/);

  const shared = card();
  shared.html = shared.html.replace("</div>", '<video data-part="clip-a" data-slot="clip"></video><video data-part="clip-b" data-slot="clip"></video></div>');
  shared.styles["clip-a"] = { position: "absolute", left: 0, top: 0, width: 80, height: 60 };
  shared.styles["clip-b"] = { position: "absolute", left: 90, top: 0, width: 80, height: 60 };
  shared.slots.push({ id: "clip", kind: "video", media: null, alt: "Shared", provenance: { from: "user" }, inMs: 100, outMs: 900 });
  const videoTrim = properties(buildPreview({ spec: shared, urls: {} }), ["clip-a", "clip-b"], 0).find(r => r.id === "video-trim-clip-a")!;
  expect(videoTrim.fields[1]!.nullable).toBe(true);
  expect(videoTrim.edit(["200", "", "1", "false"])).toMatchObject({ op: "patch", parts: ["clip-a", "clip-b"] });
  expect(() => videoTrim.edit(["500", "400", "1", "false"])).toThrow(/after In/);
});
