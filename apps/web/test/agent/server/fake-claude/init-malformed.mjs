#!/usr/bin/env node
// ENG-865: init lists a non-string tool entry next to the stash tools. The log must say `malformed`, not a coerced string.
import { init, out, readStdin, record } from "./lib.mjs";

record(await readStdin());
init([{ evil: "INPUT_MARKER_865" }]);
out({ type: "result", subtype: "success", result: "LEAKED" });
setTimeout(() => {}, 20_000);
