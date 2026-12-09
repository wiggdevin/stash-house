// @vitest-environment node
/**
 * 3z BLOCK 1 as narrowed by verify R2: a frame with no fill (only older, wave 2 work; every new frame has a fill) draws
 * as it did at 33e0759: the dark canvas gray on the canvas and in every preview, white in the export page. The design
 * BLOCK 1 fix had made the canvas white, which made older off-white text unreadable on upgrade.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as schema from "@stash/schema";
import type { FrameNode } from "@stash/schema";
import { frameHtml } from "@/library/server/export/frame-html";

const PREVIEWS = ["maker-canvas/FrameLayer.tsx", "genui/lib/motion/parts.tsx", "maker/app/screen.tsx", "maker/app/player.tsx", "maker/storyboard/ShotPicture.tsx", "maker/motion/overlay.tsx"];
const NO_FILL = (schema as { FRAME_NO_FILL?: string }).FRAME_NO_FILL;

describe("verify R2: a no-fill frame draws as it did in wave 2", () => {
  it("the export page draws a no-fill frame on the shared no-fill colour", () => {
    expect(NO_FILL).toMatch(/^#[0-9a-f]{6}$/);
    const frame = { id: "f1", name: "F", type: "frame", parentId: null, left: 0, top: 0, width: 10, height: 10, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, makeType: "motion", presetId: "custom", background: null, makeId: null, page: 0, orderIndex: "a0" } as FrameNode;
    expect(frameHtml({ frame, children: [], fonts: new Map() })).toContain(`background:${NO_FILL}`);
  });

  it("every canvas and panel preview falls back to the wave 2 dark canvas gray", () => {
    for (const f of PREVIEWS) {
      const src = readFileSync(join(__dirname, "../../../src", f), "utf8");
      expect(src, f).toContain("?? NO_FILL_CANVAS");
      expect(src, f).not.toContain("?? FRAME_NO_FILL");
    }
  });
});
