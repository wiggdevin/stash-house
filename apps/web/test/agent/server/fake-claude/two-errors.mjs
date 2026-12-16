#!/usr/bin/env node
import { init, out, readStdin, SESSION } from "./lib.mjs";

await readStdin();
init();
for (const name of ["search_library", "get_item"]) {
  out({type:"assistant",message:{content:[{type:"tool_use",id:name,name:"mcp__stash__"+name,input:{}}]}});
  out({type:"user",message:{content:[{type:"tool_result",tool_use_id:name,is_error:true,content:[{type:"text",text:"refused"}]}]}});
}
out({type:"result",subtype:"success",result:"Neither call worked.",session_id:SESSION});
