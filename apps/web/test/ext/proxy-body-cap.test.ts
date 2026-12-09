// Real-Chrome D2: every upload route must see its whole body through the proxy, and a longer body must still be
// longer than the route's cap (so the route answers 413, not a parse error on a cut body).
import { describe, expect, it } from "vitest";
import { UPLOAD_MAX_BYTES } from "@stash/schema";
import config, { PROXY_BODY_MAX } from "../../next.config";
import { EXT_LIMITS, FORM_OVERHEAD } from "@/ext-server/saves";

describe("proxy body cap (real-Chrome D2)", () => {
  it("is set, and is above the ext saves and uploads body caps", () => {
    expect(config.experimental?.proxyClientMaxBodySize).toBe(PROXY_BODY_MAX);
    expect(PROXY_BODY_MAX).toBeGreaterThan(EXT_LIMITS.bodyMax);
    expect(PROXY_BODY_MAX).toBeGreaterThan(UPLOAD_MAX_BYTES + FORM_OVERHEAD);
    expect(EXT_LIMITS.imageMax + FORM_OVERHEAD).toBeLessThan(PROXY_BODY_MAX);
  });
});
