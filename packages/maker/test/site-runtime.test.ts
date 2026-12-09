import { join } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SCROLL_RUNTIME_DIR, SCROLL_RUNTIME_HASHES } from "../src/site/runtime/hashes";

const sha = (name: string) => createHash("sha256").update(readFileSync(join(SCROLL_RUNTIME_DIR, name))).digest("hex");

describe("vendored scroll runtime", () => {
  it("matches the pinned hashes byte for byte", () => {
    for (const [name, hash] of Object.entries(SCROLL_RUNTIME_HASHES)) expect([name, sha(name)]).toEqual([name, hash]);
  });

  it("ships the upstream licence and nothing unexpected", () => {
    expect(readFileSync(join(SCROLL_RUNTIME_DIR, "LICENSE"), "utf8")).toContain("MIT License");
    expect(readdirSync(SCROLL_RUNTIME_DIR).sort()).toEqual(["LICENSE", "README.md", "boot.js", "hashes.ts", "scrollcraft.css", "scrollcraft.js"]);
  });
});
