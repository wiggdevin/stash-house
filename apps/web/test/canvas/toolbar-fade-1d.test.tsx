/** WARN 13 (design/1d): the phone toolbar shows an edge fade on the side that has more to scroll to. */
import { describe, expect, it } from "vitest";
import { edgeFadeOf, fadeMask } from "@/canvas/useEdgeFade";

describe("edge fade", () => {
  it("fades only the sides with more to scroll to, and nothing when the row fits", () => {
    expect(edgeFadeOf({ scrollLeft: 0, scrollWidth: 300, clientWidth: 300 })).toEqual({ start: false, end: false });
    expect(edgeFadeOf({ scrollLeft: 0, scrollWidth: 500, clientWidth: 300 })).toEqual({ start: false, end: true });
    expect(edgeFadeOf({ scrollLeft: 100, scrollWidth: 500, clientWidth: 300 })).toEqual({ start: true, end: true });
    expect(edgeFadeOf({ scrollLeft: 200, scrollWidth: 500, clientWidth: 300 })).toEqual({ start: true, end: false });
  });

  it("masks with a 24px ramp on the faded side only", () => {
    expect(fadeMask({ start: false, end: false })).toBeUndefined();
    expect(fadeMask({ start: false, end: true })?.maskImage).toBe("linear-gradient(to right, #000, #000 calc(100% - 24px), transparent)");
    expect(fadeMask({ start: true, end: false })?.maskImage).toBe("linear-gradient(to right, transparent, #000 24px, #000)");
  });
});
