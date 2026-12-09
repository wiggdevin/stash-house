"""Install the Savee sync launchd job for an app root (default: the stash-canvas-pilot copy).

Adds only com.zs.stash-canvas-pilot.savee-sync; the pilot's other four jobs are left alone. Refuses to overwrite.
Usage: python3 tools/savee-sync/install-launchd.py [app-root]
"""
from pathlib import Path
import os
import plistlib
import subprocess
import sys

root = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parents[2]).resolve()
home = Path.home()
label = "com.zs.stash-canvas-pilot.savee-sync"
node_path = home / ".local/share/mise/installs/node/24/bin"
# The five public boards chosen on 2026-12-07. Private boards stay out until the owner decides otherwise.
boards = ",".join([
    "6b0bd1c93c9caf4a55e407d8",
    "6b08f94e3c9caf4a1a3fe5ff",
    "6b07c1b73c9caf49e1ec6666",
    "6af5eaf53c9caf479f84303e",
    "6af3f9af3c9caf472d2fbc7c",
])
job = {
    "Label": label,
    "ProgramArguments": ["/bin/sh", str(root / "tools/savee-sync/run.sh")],
    "WorkingDirectory": str(root),
    "EnvironmentVariables": {
        "PATH": f"{node_path}:{home}/.local/share/mise/shims:/opt/homebrew/bin:/usr/bin:/bin",
        "STASH_DATA_HOME": str(root / "library"),
        "STASH_AUTH_MODE": "open",
        "STASH_DB": str(root / "data/stash.db"),
        "STASH_STORE_MEDIA": str(root / "data/store"),
        "SAVEE_SYNC_BOARDS": boards,
    },
    "StandardOutPath": str(root / "data/savee-sync.log"),
    "StandardErrorPath": str(root / "data/savee-sync.log"),
    "Umask": 0o077,
    "StartInterval": 6 * 60 * 60,
    "RunAtLoad": False,
}
plist = home / "Library/LaunchAgents" / f"{label}.plist"
with plist.open("xb") as file:
    plistlib.dump(job, file)
try:
    subprocess.run(["launchctl", "bootstrap", f"gui/{os.getuid()}", str(plist)], check=True)
except subprocess.CalledProcessError:
    plist.unlink()  # so a fixed retry is not refused by the "xb" open above
    raise
print(f"installed {plist}")
