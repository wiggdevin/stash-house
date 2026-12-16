import { configDefaults, defineConfig } from "vitest/config";

// CI has no stash-library-data (third-party media, never in the repo): STASH_CI_NO_LIBRARY=1 leaves out the one
// test file that loads it. Local `pnpm check` runs it.
// The small live switch tool is macOS only: its tests call the real launchctl and lsof, so they run on macOS only.
const libraryOnly = process.env.STASH_CI_NO_LIBRARY === "1" ? ["test/library.test.ts"] : [];
const macOnly = process.platform === "darwin" ? [] : ["test/switch-small.test.ts"];
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, ...libraryOnly, ...macOnly] },
});
