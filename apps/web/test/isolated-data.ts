// Each test file gets a fresh paired DB/media layout. Tests that need their own fixture may override it.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const root=dirname(process.env.STASH_DB!);
const dir=mkdtempSync(join(root,"file-"));
mkdirSync(join(dir,"tmp"));
// Fake provider executables retain the CommonJS semantics of an OS temp folder.
writeFileSync(join(dir,"tmp","package.json"),'{"type":"commonjs"}');
process.env.STASH_DB=join(dir,"stash.db");
process.env.STASH_CANVAS_DB=join(dir,"canvas.db");
process.env.STASH_STORE_MEDIA=join(dir,"store");
process.env.TMPDIR=join(dir,"tmp");
