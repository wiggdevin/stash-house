import react from "@vitejs/plugin-react";
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

// Tests never open the checkout's data/ (the live V2 data) or join a running sync service, whatever the shell exports
// (2026-12-08: a release test run wrote two canvas documents to live through an exported sync URL).
const testData = join(process.env.STASH_DB ? dirname(process.env.STASH_DB) : tmpdir(), `stash-vitest-${process.pid}`);
mkdirSync(join(testData, "store"), { recursive: true });

const list = (name: string) => readFileSync(fileURLToPath(new URL(`../../tools/ci/${name}`, import.meta.url)), "utf8").split("\n").filter(Boolean);
// CI has no stash-library-data (third-party media, never in the repo): STASH_CI_NO_LIBRARY=1 leaves out the test
// files that load it. tools/check.sh then runs those in stand-in-library-web.txt by themselves on an invented library
// (STASH_CI_STAND_IN=1). Those in needs-library-web.txt need the real one. Local `pnpm check` runs them all.
const standIn = list("stand-in-library-web.txt");
const onlyStandIn = process.env.STASH_CI_STAND_IN === "1";
const needsLibrary = process.env.STASH_CI_NO_LIBRARY === "1" ? [...list("needs-library-web.txt"), ...(onlyStandIn ? [] : standIn)] : [];
// Tests that need the Mac (Homebrew ffmpeg, the login Keychain, the local browser render) run on macOS only. The list
// is tools/ci/mac-only-web.txt.
const macOnly = process.platform === "darwin"
  ? []
  : list("mac-only-web.txt");

export default defineConfig({
  plugins: [react()],
  // OpenUI dev tools load a CDN script: tests get the same empty stub the Turbopack alias gives the app.
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)), "@openuidev/devtools": fileURLToPath(new URL("./stubs/openui-devtools.ts", import.meta.url)) } },
  test: {
    environment: "jsdom",
    setupFiles: ["./test/isolated-data.ts"],
    // A setup hook may queue for one of six fixture sync ports (TEST_PORT_WAIT_MS, 90 s, in apps/sync/test/fixture.ts).
    // The budget sits above that wait, so a busy machine means a slower run and not a failed file.
    hookTimeout: 120_000,
    include: onlyStandIn ? standIn : ["test/**/*.test.{ts,tsx}"],
    exclude: [...configDefaults.exclude, ...needsLibrary, ...macOnly],
    // Agent layer: tests never spend. Mock image provider, no daily headroom surprises, and no real `claude` binary
    // (agent tests point STASH_CLAUDE_BIN at a fake script of their own).
    env: {
      STASH_AUTH_MODE: "open",
      STASH_GEN_PROVIDER: "mock", STASH_GEN_DAILY_CAP: "20", STASH_MOCK_GEN_CREDITS: "1", STASH_CLAUDE_BIN: "/nonexistent/claude-disabled-in-tests",
      // No codex or agy run in tests either; and no sync server unless a test starts one, so canvas reads give up fast.
      STASH_CODEX_BIN: "/nonexistent/codex-disabled-in-tests",
      STASH_AGY_BIN: "/nonexistent/agy-disabled-in-tests",
      // Never the real Higgsfield CLI: provider tests point it at a fake script of their own.
      STASH_HIGGSFIELD_BIN: "/nonexistent/higgsfield-disabled-in-tests",
      STASH_AGENT_CANVAS_READ_MS: "200",
      STASH_DB: join(testData, "stash.db"), STASH_CANVAS_DB: join(testData, "canvas.db"), STASH_STORE_MEDIA: join(testData, "store"),
      // Port 9 (discard) has no listener: a test that wants a sync server starts its own and passes its URL.
      STASH_SYNC_URL: "ws://127.0.0.1:9", NEXT_PUBLIC_STASH_SYNC_URL: "ws://127.0.0.1:9",
      // No insights worker and never a real Ollama: insight tests inject a fake transport and run passes themselves.
      STASH_INSIGHTS: "0", STASH_INSIGHTS_CATCHUP: "0", STASH_OLLAMA_URL: "off",
      // Restyle scoring is a hosted service: off, and a test that needs it sets a fake key and stubs fetch.
      STASH_JEV_KEY: "",
    },
  },
});
