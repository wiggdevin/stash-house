/** Test config for the small live switch: test labels, ports 6020/6021, everything under one disposable root. */
import { lstatSync, mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const TEST_LABELS = { web: "com.zs.stash-house-v2.switchtest.web", sync: "com.zs.stash-house-v2.switchtest.sync" };
export const RELEASES = join(homedir(), ".local/share/stash-house-v2/releases");

/** Release folders are reached through symlinks under root, so no test value equals a live string. */
export function testConfig(root, { oldRelease = join(RELEASES, "d9bf0bd"), newRelease = join(RELEASES, "3720e1cc") } = {}) {
  mkdirSync(join(root, "releases"), { recursive: true });
  // lstat, not existsSync: a link whose release folder is missing (dangling) is still there; linking again is EEXIST.
  const present = path => { try { lstatSync(path); return true; } catch { return false; } };
  const link = (name, target) => { const path = join(root, "releases", name); if (!present(path)) symlinkSync(target, path); return path; };
  return {
    db: join(root, "data/stash.db"),
    backupRoot: join(root, "backups"),
    webLabel: TEST_LABELS.web,
    syncLabel: TEST_LABELS.sync,
    webPlist: join(root, "agents", TEST_LABELS.web + ".plist"),
    syncPlist: join(root, "agents", TEST_LABELS.sync + ".plist"),
    webPort: 6020,
    syncPort: 6021,
    oldRelease: link("old", oldRelease),
    newRelease: link("new", newRelease),
  };
}
