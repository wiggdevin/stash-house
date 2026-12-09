import { describe, expect, it } from "vitest";
import { SYNC_PORT } from "../src/config";

describe("sync config", () => {
  it("defaults to port 5331", () => {
    expect(SYNC_PORT).toBe(Number(process.env.STASH_SYNC_PORT ?? 5331));
  });
});
