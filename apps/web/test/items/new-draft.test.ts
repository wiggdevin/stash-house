import { afterEach, describe, expect, it, vi } from "vitest";
import { CREATABLE_KINDS, ItemSummarySchema } from "@stash/schema";
import { GRAB_FRAME_TIMEOUT_MS, readLocalMedia, saveDraft } from "@/app/(library)/(browse)/new/_lib/client";
import { draftPreviewUrls, emptyDraft, previewSummary, promptVariables, uploadsOf, validate, type Draft, type LocalMedia } from "@/app/(library)/(browse)/new/_lib/draft";

const media = (kind: "image" | "video", poster = true): LocalMedia => ({
  file: new File([new Uint8Array([1])], kind === "image" ? "a.png" : "a.mp4", { type: kind === "image" ? "image/png" : "video/mp4" }),
  previewUrl: "blob:http://localhost/x", kind, width: 400, height: 500, durationS: kind === "video" ? 2 : null,
  poster: kind === "video" && poster ? { file: new File([new Uint8Array([1])], "p.jpg"), previewUrl: "blob:http://localhost/p" } : null,
});

function filled(): Draft {
  const d = emptyDraft();
  d.title = "Draft"; d.link.url = "https://example.com"; d.prompt.text = "Make {{thing}} for {{brand}} and {{thing}}";
  d.recipe.goal = "A goal"; d.recipe.steps[0]!.title = "Step one"; d.tactic.when = "Always"; d.tactic.how = "Do it\nThen this";
  return d;
}

describe("/new draft & client", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it("names missing fields and picks the right article", () => {
    const errors = (kind: Parameters<typeof validate>[0]) => { const r = validate(kind, emptyDraft()); return r.ok ? [] : r.errors; };
    expect(errors("recipe")).toEqual(["Title is required.", "Goal is required.", "Step 1 title is required."]);
    expect([errors("image"), errors("video")]).toEqual([["Pick an image file."], ["Pick a video file."]]);
  });

  it("asks in plain words for empty lists and full web addresses", () => {
    const errors = (kind: Parameters<typeof validate>[0], change: (d: Draft) => void) => { const d = filled(); change(d); const r = validate(kind, d); return r.ok ? [] : r.errors; };
    expect(errors("editing-tactic", (d) => { d.tactic.how = " \n"; })).toEqual(["How is required."]);
    expect(errors("palette", (d) => { d.palette.swatches = []; })).toEqual(["Swatches is required."]);
    expect(errors("link", (d) => { d.link.url = "example.com"; })).toEqual(["Enter a full web address."]);
    expect(errors("site-template", (d) => { d.media = media("image"); d.link.url = "nope"; })).toEqual(["Enter a full web address."]);
    expect(errors("image", (d) => { d.media = media("image"); d.sourceUrl = "nope"; })).toEqual(["Enter a full web address."]);
  });

  it("validates all creatable kinds, previews summaries, checks errors, and rejects frameless step/result/tactic videos", () => {
    for (const kind of CREATABLE_KINDS) {
      expect(validate(kind, emptyDraft()).ok, kind).toBe(false);
      const d = filled();
      if (kind === "image" || kind === "video") d.media = media(kind);
      if (kind === "site-template") d.media = media("image");
      expect(validate(kind, d).ok, kind).toBe(true);
      const s = previewSummary(kind, d);
      expect(s.kind).toBe(kind);
      expect(ItemSummarySchema.safeParse({ ...s, cover: null, playable: null }).success).toBe(true);
    }

    const badStep = filled(); badStep.recipe.steps[0]!.atS = "soon";
    const r = validate("recipe", badStep);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(" ")).toMatch(/Step 1/);
    const wrongKind = filled(); wrongKind.media = media("image");
    expect(validate("video", wrongKind).ok).toBe(false);
    expect(promptVariables("Make {{thing}} for {{ brand }} and {{thing}}")).toEqual(["thing", "brand"]);

    const dStep = filled(); dStep.recipe.steps[0]!.media = media("video");
    expect(uploadsOf("recipe", dStep)).toEqual([dStep.recipe.steps[0]!.media.poster!.file]);
    const dVid = filled(); dVid.media = media("video");
    expect(uploadsOf("video", dVid)).toEqual([dVid.media.file, dVid.media.poster!.file]);
    expect(draftPreviewUrls(dVid)).toEqual([dVid.media.previewUrl, dVid.media.poster!.previewUrl]);

    const frameless = media("video", false);
    const cases: ["recipe" | "editing-tactic", (d: Draft) => void][] = [
      ["recipe", (d) => { d.recipe.steps[0]!.media = frameless; }],
      ["recipe", (d) => { d.recipe.result = frameless; }],
      ["editing-tactic", (d) => { d.tactic.before = frameless; }],
      ["editing-tactic", (d) => { d.tactic.after = frameless; }],
    ];
    for (const [k, set] of cases) {
      const d = filled(); set(d);
      const res = validate(k, d);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.errors.join(" ")).toMatch(/Could not read a frame/);
    }
    const cross = filled(); cross.tactic.before = frameless;
    expect(validate("link", cross).ok).toBe(true);
    expect(validate("recipe", cross).ok).toBe(true);
  });

  it("reuses uploads on create retry and times out stalled video poster grabs", async () => {
    let uploads = 0, creates = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/uploads") return Response.json({ media: { root: "store", path: `uploads/u_${String(++uploads).padStart(32, "0")}.png` }, kind: "image", bytes: 45, mime: "image/png" });
      creates++;
      return Response.json({ error: "try again" }, { status: 500 });
    }));
    const d = filled(); d.media = media("image");
    await expect(saveDraft("image", d, null)).rejects.toThrow(/try again/);
    await expect(saveDraft("image", d, null)).rejects.toThrow(/try again/);
    expect([uploads, creates]).toEqual([1, 2]);

    vi.useFakeTimers();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));
    const p = readLocalMedia(new File([new Uint8Array([0])], "a.mp4", { type: "video/mp4" }));
    await vi.advanceTimersByTimeAsync(GRAB_FRAME_TIMEOUT_MS + 10);
    await expect(p).resolves.toMatchObject({ kind: "video", poster: null });
  });
});

it("reports that no item was created when a smart board refuses a save", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ code: "smart_board" }, { status: 409 })));
  try { await expect(saveDraft("link", filled(), "smart")).rejects.toThrow(/Nothing was saved. Choose a regular board/); }
  finally { vi.unstubAllGlobals(); }
});
