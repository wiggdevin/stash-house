import { describe, expect, it } from "vitest";
import { CREATABLE_KINDS, ItemSummarySchema } from "@stash/schema";
import { afterEach, vi } from "vitest";
import { draftPreviewUrls, emptyDraft, previewSummary, promptVariables, uploadsOf, validate, type Draft, type LocalMedia } from "@/app/(library)/(browse)/new/_lib/draft";
import { GRAB_FRAME_TIMEOUT_MS, readLocalMedia, saveDraft } from "@/app/(library)/(browse)/new/_lib/client";

const media = (kind: "image" | "video"): LocalMedia => ({
  file: new File([new Uint8Array([1])], kind === "image" ? "a.png" : "a.mp4"),
  previewUrl: "blob:http://localhost/x",
  kind,
  width: 400,
  height: 500,
  durationS: kind === "video" ? 2 : null,
  poster: kind === "video" ? { file: new File([new Uint8Array([1])], "p.jpg"), previewUrl: "blob:http://localhost/p" } : null,
});

function filled(): Draft {
  const d = emptyDraft();
  d.title = "Draft";
  d.link.url = "https://example.com";
  d.prompt.text = "Make {{thing}} for {{brand}} and {{thing}}";
  d.recipe.goal = "A goal";
  d.recipe.steps[0]!.title = "Step one";
  d.tactic.when = "Always";
  d.tactic.how = "Do it\nThen this";
  return d;
}

describe("/new draft", () => {
  it("an empty draft is invalid for every kind", () => {
    for (const kind of CREATABLE_KINDS) expect(validate(kind, emptyDraft()).ok, kind).toBe(false);
  });

  it("a filled draft is valid for every kind and previews as a summary", () => {
    for (const kind of CREATABLE_KINDS) {
      const d = filled();
      if (kind === "image" || kind === "video") d.media = media(kind);
      if (kind === "site-template") d.media = media("image");
      const r = validate(kind, d);
      expect(r.ok, `${kind}: ${r.ok ? "" : r.errors.join("; ")}`).toBe(true);
      const s = previewSummary(kind, d);
      expect(s.kind).toBe(kind);
      // blob: URLs are not schema URLs on remote refs, so check the rest of the shape.
      expect(ItemSummarySchema.safeParse({ ...s, cover: null, playable: null }).success).toBe(true);
    }
  });

  it("reports bad step times and wrong file kinds", () => {
    const d = filled();
    d.recipe.steps[0]!.atS = "soon";
    const r = validate("recipe", d);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(" ")).toMatch(/Step 1/);
    const v = filled();
    v.media = media("image");
    expect(validate("video", v).ok).toBe(false);
  });

  it("finds {{variables}} once each", () => {
    expect(promptVariables("Make {{thing}} for {{ brand }} and {{thing}}")).toEqual(["thing", "brand"]);
  });

  it("uploads only the files the item references", () => {
    const d = filled();
    const vid = media("video");
    d.recipe.steps[0]!.media = vid;
    // A video in a recipe step is stored as its poster: the video file itself is not uploaded.
    expect(uploadsOf("recipe", d)).toEqual([vid.poster!.file]);
    const v = filled();
    v.media = media("video");
    expect(uploadsOf("video", v)).toEqual([v.media.file, v.media.poster!.file]);
    expect(draftPreviewUrls(v)).toEqual([v.media.previewUrl, v.media.poster!.previewUrl]);
  });
});

describe("/new client", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("does not upload a file again when the create is retried", async () => {
    let uploads = 0;
    let creates = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/uploads") {
          uploads++;
          return Response.json({ media: { root: "store", path: `uploads/u_${String(uploads).padStart(32, "0")}.png` }, kind: "image", bytes: 45, mime: "image/png" });
        }
        creates++;
        return Response.json({ error: "try again" }, { status: 500 });
      }),
    );
    const d = filled();
    d.media = media("image");
    await expect(saveDraft("image", d, null)).rejects.toThrow(/try again/);
    await expect(saveDraft("image", d, null)).rejects.toThrow(/try again/);
    expect([uploads, creates]).toEqual([1, 2]);
  });

  it("gives up on a video frame that never arrives", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));
    const p = readLocalMedia(new File([new Uint8Array([0])], "a.mp4", { type: "video/mp4" }));
    await vi.advanceTimersByTimeAsync(GRAB_FRAME_TIMEOUT_MS + 10);
    await expect(p).resolves.toMatchObject({ kind: "video", poster: null });
  });
});
