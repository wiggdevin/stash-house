import { defineConfig } from "vitest/config";

// A shared CI machine can take ten times as long as a workstation, and a slow machine must not fail a correct test.
// Tests about speed or cost assert their own numbers and do not lean on this timeout.
export default defineConfig({ test: { testTimeout: 30_000, setupFiles: ["./test/yield.setup.ts"] } });
