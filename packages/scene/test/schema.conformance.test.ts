// The ids and limits this package mirrors from packages/schema (EXTERNAL_IDS, LIMITS) must agree with the owner.
// Test-only import: the runtime stays independent of packages/schema. Each limit is probed at its boundary in both.
import { describe, expect, it } from "vitest";
import { MAKE_ID_PATTERN } from "../../schema/src/maker/makes.ts";
import { ShotDurationSchema } from "../../schema/src/maker/nodes.ts";
import { itemId, nodeId } from "../../schema/src/maker/shared.ts";
import { STORYBOARD_LIMITS, STORYBOARD_MAKER_TOOL_INPUTS } from "../../schema/src/maker/storyboard.ts";
import { EXTERNAL_IDS, LIMITS } from "../src/schema.ts";

const sb = STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard.shape;
const ok = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) => s.safeParse(v).success;
const textLimit = (s: { safeParse: (v: unknown) => { success: boolean } }) => {
  let n = 1;
  while (ok(s, "x".repeat(n + 1)) && n < 10_000) n++;
  return n;
};

describe("mirrored ids and limits agree with packages/schema", () => {
  it("make ids", () => {
    expect(EXTERNAL_IDS.makeId.source).toBe(MAKE_ID_PATTERN.source);
    expect(EXTERNAL_IDS.makeId.flags).toBe(MAKE_ID_PATTERN.flags);
  });
  it("shot (frame) ids and item ids", () => {
    expect(textLimit(nodeId)).toBe(EXTERNAL_IDS.shotIdChars);
    expect(ok(nodeId, "")).toBe(false);
    expect(textLimit(itemId)).toBe(EXTERNAL_IDS.itemIdChars);
    expect(ok(itemId, "")).toBe(false);
  });
  it("shot titles and captions", () => {
    expect(textLimit(sb.title)).toBe(EXTERNAL_IDS.shotTitleChars);
    expect(textLimit(sb.shots.unwrap().shape.caption)).toBe(EXTERNAL_IDS.shotCaptionChars);
  });
  it("shot durations", () => {
    expect(ok(ShotDurationSchema, EXTERNAL_IDS.shotMinS)).toBe(true);
    expect(ok(ShotDurationSchema, EXTERNAL_IDS.shotMinS - 1e-6)).toBe(false);
    expect(ok(ShotDurationSchema, EXTERNAL_IDS.shotMaxS)).toBe(true);
    expect(ok(ShotDurationSchema, EXTERNAL_IDS.shotMaxS + 1e-6)).toBe(false);
  });
  it("storyboard size", () => {
    expect(LIMITS.shots).toBe(STORYBOARD_LIMITS.maxShots);
    expect(LIMITS.totalSeconds).toBe(STORYBOARD_LIMITS.maxDurationS);
  });
});
