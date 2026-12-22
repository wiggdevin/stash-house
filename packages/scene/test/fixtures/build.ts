// Tests build snapshots through the one constructor and fail loudly when a fixture stops being valid.
import { buildSnapshot, type SnapshotSource } from "../../src/snapshot.ts";
import type { Snapshot } from "../../src/types.ts";

export const MAKE_ID = (n: number) => `m_${n.toString(16).padStart(32, "0")}`;

export function build(source: SnapshotSource): Snapshot {
  const r = buildSnapshot(source);
  if (!r.ok) throw new Error(`fixture is not a valid snapshot: ${r.errors.join("; ")}`);
  return r.snapshot;
}

/** The refusal messages for a source that should not build. Fails the test if it builds. */
export function refusal(source: SnapshotSource): string[] {
  const r = buildSnapshot(source);
  if (r.ok) throw new Error("expected the snapshot to be refused");
  return r.errors;
}
