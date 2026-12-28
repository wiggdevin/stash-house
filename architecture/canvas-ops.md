# SOP: canvas ops (`packages/doc`)

Owner: C.

- One Y.Doc per canvas, named `project:<canvasId>`. Item nodes live in the `artboards` map and parse with `CanvasItemNodeSchema`.
- Only functions in `@stash/doc` write to the doc, each in `doc.transact(fn, origin)`. Origins: `local-user`, `server`, `agent:<name>`.
- View settings are flat `view*` keys allowed by `CANVAS_SPEC[kind].viewKeys`. Unknown keys are rejected by the op.
- Explode creates part nodes with `part` set and `detachedFrom: null`. Detach sets `detachedFrom` to the parent node id.
- Putting a draft picture (made, not in the library yet) on a canvas saves it to the library. The sync server does this in `append()` (`apps/sync/src/server.ts`), once the update is stored, for every writer and every item or layer the update binds. A tool that places items needs no step of its own. What a canvas does not bind is saved with its make instead: the pictures of a clip's timeline and of a site (`keepMakePictures`, `packages/data/src/makes.ts`). A picture that only a chat panel pinned to the canvas shows stays a draft.
- Order uses fractional-indexing keys. Ids use uuidv7 (Morphic `ids.ts`).
- Every op has a unit test over a fresh `createCanvasDoc()`. Sync has an integration test (server + provider, two docs converge).
- One Yjs only: `pnpm why yjs` must show only 13.6.33.
