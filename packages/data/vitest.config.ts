import { configDefaults, defineConfig } from "vitest/config";

// CI has no stash-library-data (third-party media, never in the repo): STASH_CI_NO_LIBRARY=1 leaves out the one
// test file that loads it. Local `pnpm check` runs it.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, ...(process.env.STASH_CI_NO_LIBRARY === "1" ? ["test/library.test.ts"] : [])] },
});
