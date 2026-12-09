# Store migration (offline candidate only)

Slice 3b is not a release. Do not run the migration on the live checkout, the read-only catalogue, or the capture tree. Team ingress stays closed through slice 6.

1. Stop every writer to the candidate database and media tree for the **whole** run: web, sync, importer, extension and render processes. Do not restart them between commands. The CLI uses `lsof` to reject an open SQLite handle before apply and before commit; it is not a lock on the media tree.
2. Apply and verify the tables phase first. Take a separate pre-store copy of the candidate `stash.db`, its WAL/SHM if present, and the entire legacy store at `<before>/store`. A pending rollback journal is refused; finish the transaction offline before copying.
3. Set `--data` to the candidate directory (not its database file). The media root is `<data>/store`; `--store <absolute-root>` overrides it. The store must exist, even if empty. Use the same explicit root for every invocation. The pre-store copy always has the media under `<before>/store`.

With synthetic or separately prepared offline candidate paths:

```sh
node tools/workspaces/migrate.mjs --phase store --data "$candidate" --dry-run
node tools/workspaces/migrate.mjs --phase store --data "$candidate" --apply
node tools/workspaces/migrate.mjs --phase store --data "$candidate" --before "$before" --verify
node tools/workspaces/migrate.mjs --phase store --data "$candidate" --apply
```

Add `--store "$candidate_media"` to each command if using a separate media volume. An optional `--receipt` must be outside all input roots. Review counts and missing historical references in the receipt. The last apply must report `already-applied` against the still-frozen candidate. Dry run and verify do not recover or remove staging files. Dry run uses a private temporary directory outside both input roots, on the data volume. If needed, set `TMPDIR` to a location on that volume outside `--data` and `--store`. A hard kill may leave its private temporary directory, but not an input-root stage.

The CLI checks space, hashes the original database/sidecars and media, builds a private registry on a database copy, and stages the workspace tree on the media volume. It records the intended publication in `.stash-store-migration.json`. The legacy tree is not renamed or deleted. The new `workspaces/personal` tree and its layout token publish first. Only then does the verified database replace the original, including its store-phase marker. The database marker and layout token must agree before runtime opens a persistent database for writing.

If interrupted, keep writers stopped. Do not remove the record or staging directories. Re-run the exact apply command. The tool restores its own incomplete swap or verifies a completed swap and records completion. Unknown or mismatched states refuse and retain recovery evidence. If apply names unmatched stage entries, keep writers stopped, confirm no migration is running, inspect and move the named entries to a recovery directory outside both input roots, then rerun the same apply command. Never delete them automatically. A caught publication error restores the original main database and sidecars and removes only verified tool-owned publication. A hard kill is recoverable; this is not a cross-volume atomic transaction.

Keep the legacy store for recovery. Its removal is a separate operator decision. A migrated runtime never serves it. The verified no-op check is for the offline candidate **before** accepting runtime writes, not a way to validate a live, changed database.
