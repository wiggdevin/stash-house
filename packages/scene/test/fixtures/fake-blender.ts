// A fake Blender (a shell script) for export tests on any machine with /bin/sh. For the export script it records
// cwd, folder mode, argv and the script, starts a grandchild that would outlive it, then plays the outcome. For the
// readback script it records argv and the script, then writes the readback it was given (by default exactly what a
// correct package reads back as) or fails.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectedReadback, planExport, readbackQuery, type Readback } from "../../src/export/index.ts";
import type { Snapshot } from "../../src/types.ts";

export type Outcome = "ok" | "fail" | "hang" | "no-output" | "missing-member" | "empty-usdz" | "bad-stats" | "null-stats" | "no-text-width";
/** "fail": the reader exits with an error. "garbage": it writes something that is not a readback. */
export type ReadbackPlay = "fail" | "garbage" | ((perfect: Readback) => unknown);

export function fakeTools() {
  const root = mkdtempSync(join(tmpdir(), "stash-scene-fake-"));
  let n = 0;
  const cleanup = () => rmSync(root, { recursive: true, force: true });

  function fakeBlender(outcome: Outcome, input: Snapshot, bytes: Readonly<Record<string, Uint8Array>>, readback?: ReadbackPlay) {
    const rec = join(root, `rec-${++n}`);
    const bin = join(root, `blender-${n}.sh`);
    const planned = planExport(input, bytes);
    const memberIds = planned.ok ? planned.plan.data.members.map((m) => m.id) : Object.keys(input.scene.members);
    const written = outcome === "missing-member" ? memberIds.slice(1) : memberIds;
    // Lettering reports how wide Blender set it; the default readback has it 0 wide, so the report says 0.
    const textIds = new Set(planned.ok ? planned.plan.data.members.filter((m) => m.kind === "text").map((m) => m.id) : []);
    const width = (id: string) => (textIds.has(id) && outcome !== "no-text-width" ? { textWidthM: 0 } : {});
    const stats = outcome === "bad-stats" ? "{}"
      : outcome === "null-stats" ? JSON.stringify({ blender: "fake 1.0", notes: [], members: Object.fromEntries(written.map((id) => [id, null])) })
      : JSON.stringify({ blender: "fake 1.0", notes: [], members: Object.fromEntries(written.map((id, i) => [id, { key: `member_${i}`, triangles: 12, joints: 0, textures: [], ...width(id) }])) });
    const stage = `printf '%s' '${stats}' > stats.json; printf 'PK-fake-usdz' > stage.usdz; exit 0`;
    const play = { ok: stage, "missing-member": stage, "no-text-width": stage, "bad-stats": stage, "null-stats": stage, "empty-usdz": `printf '%s' '${stats}' > stats.json; : > stage.usdz; exit 0`, "no-output": "exit 0", fail: "echo 'STAGE-EXPORT-ERROR: the fake failed on purpose' >&2; exit 1", hang: "sleep 60" }[outcome];
    const rbFile = join(root, `readback-${n}.json`);
    let rbPlay = `echo 'STAGE-READBACK-ERROR: the fake reader failed on purpose' >&2; exit 3`;
    if (readback !== "fail") {
      const perfect = planned.ok ? expectedReadback(input, planned.plan, readbackQuery(planned.plan)) : null;
      writeFileSync(rbFile, readback === "garbage" ? '{"meta":{}}' : JSON.stringify(typeof readback === "function" && perfect ? readback(perfect) : perfect));
      rbPlay = `cp '${rbFile}' "$last"; exit 0`;
    }
    writeFileSync(bin, `#!/bin/sh
REC='${rec}'
mkdir -p "$REC"
script=""; prev=""; last=""
for a in "$@"; do if [ "$prev" = "--python" ]; then script="$a"; fi; prev="$a"; last="$a"; done
case "$script" in
  *readback_usd.py)
    for a in "$@"; do printf '%s\\n' "$a"; done > "$REC/readback-argv"
    cat "$script" > "$REC/readback-script"
    ${rbPlay}
    ;;
esac
pwd > "$REC/cwd"
ls -ld . | cut -c1-10 > "$REC/mode"
for a in "$@"; do printf '%s\\n' "$a"; done > "$REC/argv"
cat "$script" > "$REC/script"
sleep 60 > /dev/null 2>&1 &
echo $! > "$REC/grandchild"
${play}
`);
    chmodSync(bin, 0o755);
    const read = (f: string) => readFileSync(join(rec, f), "utf8");
    return { bin, rec, read };
  }

  function fakeChecker(code: number) {
    const bin = join(root, `usdchecker-${++n}.sh`);
    writeFileSync(bin, `#!/bin/sh\necho 'fake checker'\nexit ${code}\n`);
    chmodSync(bin, 0o755);
    return bin;
  }

  return { root, cleanup, fakeBlender, fakeChecker };
}
