#!/usr/bin/env node
// A turn whose final result line ends without a newline (audit #7): the runner must still read it.
import { init, out, readStdin, record, SESSION } from "./lib.mjs";

record(await readStdin());
init();
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Last line.", session_id: SESSION }));
