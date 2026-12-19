/** Test config for the small live switch under one disposable root. */
import { lstatSync, mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const LABELS = { web: "com.zs.stash-house-v2.switchtest.web", sync: "com.zs.stash-house-v2.switchtest.sync" };
const RELEASES = join(homedir(), ".local/share/stash-house-v2/releases");

export function testConfig(root, { oldRelease = join(RELEASES, "d9bf0bd"), newRelease = join(RELEASES, "3720e1cc") } = {}) {
  mkdirSync(join(root, "releases"), { recursive: true });
  const link = (name, target) => {
    const p = join(root, "releases", name);
    try { lstatSync(p); } catch { symlinkSync(target, p); }
    return p;
  };
  return {
    db: join(root, "data/stash.db"), backupRoot: join(root, "backups"),
    webLabel: LABELS.web, syncLabel: LABELS.sync,
    webPlist: join(root, "agents", LABELS.web + ".plist"), syncPlist: join(root, "agents", LABELS.sync + ".plist"),
    webPort: 6020, syncPort: 6021, oldRelease: link("old", oldRelease), newRelease: link("new", newRelease),
  };
}
