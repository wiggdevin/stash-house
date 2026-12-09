# SOP: data adapter (`packages/data`)

Owner: integrator. stash-library-data is READ-ONLY.

1. Run `pnpm --filter @stash/data test`. It loads the real `library.json` and builds every row.
2. A failure lists `id: message`. Inspect the row and its `packet.json` with a read-only script (`python3 -I`), never an editor.
3. Shape changes:
   - **A new optional key:** nothing to do. Raw schemas are loose, and unknown keys land in `provenance.sourceMeta`.
   - **A changed key type** (e.g. a number becomes a string): widen it in `src/raw.ts` and normalise it in `src/build.ts` with `num()`, `str()` or `arr()`.
   - **A new packet type:**
     - add it to `PACKET_TYPES` and `kindForLibraryRow` in `packages/schema/src/mapping.ts`
     - add a test row in `schema.test.ts`
     - add a builder case in `build.ts`
4. Keep counts in `library.test.ts` (boards, items, packets) equal to the data home. Update them in the same commit as the cause.
5. A missing data home must throw (`DataHomeMissingError`). Never return empty results.
