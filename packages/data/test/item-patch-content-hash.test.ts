import { describe, expect, it } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { applyItemPatch, buildUserItem } from "../src/index";

// #7's request: research saves match an item by the content hash in sourceMeta.sha256, so a patch that replaces an
// image or video item's media must drop it; a patch that keeps the media keeps it.
const { rights } = buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.image));
const origin = { source: "research", sourceUrl: "https://example.test/a.png", sourceMeta: { sha256: "a".repeat(64), pageUrl: "https://example.test/" }, rights };
describe("applyItemPatch and the recorded content hash", () => {
  it.each(["image", "video"] as const)("drops sha256 when the %s's media is replaced, and keeps the rest of sourceMeta", (kind) => {
    const item = buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS[kind]), { origin });
    const payload = { ...(CREATE_INPUTS[kind].payload as Record<string, unknown>), media: { root: "store", path: "uploads/u_00000000000000000000000000000009." + (kind === "image" ? "png" : "mp4") } };
    const next = applyItemPatch(item, { payload } as never);
    expect(next.provenance.sourceMeta).toEqual({ pageUrl: "https://example.test/" });
  });
  it("keeps sha256 when the media stays the same (a title or a size edit)", () => {
    const item = buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.image), { origin });
    expect(applyItemPatch(item, { title: "Renamed" }).provenance.sourceMeta).toEqual(origin.sourceMeta);
    const payload = { ...(CREATE_INPUTS.image.payload as Record<string, unknown>), width: 8 };
    expect(applyItemPatch(item, { payload } as never).provenance.sourceMeta).toEqual(origin.sourceMeta);
  });
});
