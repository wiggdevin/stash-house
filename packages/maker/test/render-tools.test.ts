import { expect, it, vi } from "vitest";
import { orSkip } from "./render-tools";

it("lets a render test skip on a workstation, with a message, and never in CI", () => {
  const say = vi.fn();
  expect(orSkip("ffmpeg", "STASH_FFMPEG_PATH", "/usr/bin/ffmpeg", true, say)).toBe("/usr/bin/ffmpeg");
  expect(say).not.toHaveBeenCalled();
  expect(orSkip("ffmpeg", "STASH_FFMPEG_PATH", null, false, say)).toBeNull();
  expect(say.mock.calls).toEqual([[expect.stringMatching(/^ffmpeg was not found.*skipped.*STASH_FFMPEG_PATH/)]]);
  expect(() => orSkip("ffmpeg", "STASH_FFMPEG_PATH", null, true, say)).toThrow(/ffmpeg was not found, and in CI a render test may not be skipped/);
});
