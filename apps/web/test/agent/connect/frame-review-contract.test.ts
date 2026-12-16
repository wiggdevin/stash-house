import { describe, expect, it } from "vitest";
import { reviewAction } from "@/contracts/frame-review";

const share = {
  action: "reviewShare",
  previewId: "a".repeat(32),
  label: "  Spring poster  ",
  recipients: [{ name: " Maya ", client: "claude-code" }, { name: "Kai", client: "codex" }],
};

describe("owner actions for a frozen frame", () => {
  it("accepts two or three named reviewers and trims the text shown to the owner", () => {
    expect(reviewAction.parse(share)).toMatchObject({ label: "Spring poster", recipients: [{ name: "Maya" }, { name: "Kai" }] });
    const third = { name: "Riley", client: "codex" };
    expect(reviewAction.safeParse({ ...share, recipients: [...share.recipients, third] }).success).toBe(true);
  });

  it("rejects ambiguous recipients, unsupported clients and incorrect counts", () => {
    for (const recipients of [
      [], share.recipients.slice(1), [...share.recipients, { name: "Riley", client: "codex" }, { name: "Sam", client: "codex" }],
      [...share.recipients, { name: "maya", client: "codex" }],
      [...share.recipients, { name: "  ", client: "codex" }],
      [...share.recipients, { name: "Riley", client: "text-only" }],
    ]) expect(reviewAction.safeParse({ ...share, recipients }).success).toBe(false);
  });

  it("keeps the preview authoritative for the frame, pixels and lifetime", () => {
    for (const extra of [
      { canvasId: "other" }, { frameId: "other" }, { data: "pixels" }, { expires: 1 }, { label: " " },
      { recipients: [...share.recipients, { name: "Riley", client: "codex", connectionId: "existing" }] },
    ]) expect(reviewAction.safeParse({ ...share, ...extra }).success).toBe(false);
  });

  it("separates preview, management and response fields", () => {
    const id = "b".repeat(32);
    const preview = { action: "reviewPreview", canvasId: "my-board", frameId: "frame-one" };
    expect(reviewAction.safeParse(preview).success).toBe(true);
    expect(reviewAction.safeParse({ ...preview, canvasId: "" }).success).toBe(false);
    expect(reviewAction.safeParse({ ...preview, data: "pixels" }).success).toBe(false);
    expect(reviewAction.safeParse({ action: "reviewDiscard", previewId: id }).success).toBe(true);
    expect(reviewAction.safeParse({ action: "reviewList" }).success).toBe(true);
    expect(reviewAction.safeParse({ action: "reviewRevoke", reviewId: id }).success).toBe(false);
    expect(reviewAction.safeParse({ action: "reviewRevoke", reviewId: id, recipientId: id }).success).toBe(true);
    expect(reviewAction.safeParse({ action: "reviewEnd", reviewId: id, text: "ok" }).success).toBe(false);
    expect(reviewAction.safeParse({ action: "reviewEnd", reviewId: id }).success).toBe(true);
  });
});
