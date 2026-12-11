import { join } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SCROLL_RUNTIME_DIR, SCROLL_RUNTIME_SERVED_HASHES, SCROLL_RUNTIME_STORED_HASHES, SCROLL_RUNTIME_STORED_SOURCES } from "../src/site/runtime/hashes";

const sha = (name: string) => createHash("sha256").update(readFileSync(join(SCROLL_RUNTIME_DIR, name))).digest("hex");

describe("vendored scroll runtime", () => {
  it("matches the served pin byte for byte", () => {
    for (const [name, hash] of Object.entries(SCROLL_RUNTIME_SERVED_HASHES)) expect([name, sha(name)]).toEqual([name, hash]);
  });

  it("keeps the stored copy frozen at upstream 0.3.1 (stored pin)", () => {
    expect(SCROLL_RUNTIME_STORED_HASHES["scrollcraft.js"]).toBe("4a419b3ede51f64790af7b56c0195ea01c98a84df8e0e768ebf343956b922f39");
    for (const [name, source] of Object.entries(SCROLL_RUNTIME_STORED_SOURCES)) {
      expect([name, sha(source)]).toEqual([name, SCROLL_RUNTIME_STORED_HASHES[name as keyof typeof SCROLL_RUNTIME_STORED_HASHES]]);
    }
  });

  it("ships the upstream licence and nothing unexpected", () => {
    expect(readFileSync(join(SCROLL_RUNTIME_DIR, "LICENSE"), "utf8")).toContain("MIT License");
    expect(readdirSync(SCROLL_RUNTIME_DIR).sort()).toEqual(["LICENSE", "README.md", "boot.js", "hashes.ts", "scrollcraft-0.3.1.js", "scrollcraft.css", "scrollcraft.js"]);
  });
});
