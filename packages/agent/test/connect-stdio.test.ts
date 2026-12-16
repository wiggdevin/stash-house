import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";

it("keeps Connect suggestions out of in-app stdio errors", async () => {
  const client = new Client({name:"fixture", version:"1"});
  const transport = new StdioClientTransport({
    command: process.execPath, args:["bin/stash-mcp.mjs"],
    env:{
      STASH_API:"http://127.0.0.1:5580/api", STASH_SYNC:"ws://127.0.0.1:5581",
      STASH_AGENT_SCOPE:JSON.stringify({type:"library"}), STASH_AGENT_NAME:"fixture", STASH_AGENT_RUN:"fixture",
      STASH_AGENT_CONTEXT:JSON.stringify({surface:"library",selectedNodeIds:[],itemIds:[]}),
    },
  });
  try {
    await client.connect(transport);
    const result = await client.callTool({name:"search_library",arguments:{query:"wrong key"}});
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).not.toContain("Accepted keys");
  } finally {
    await client.close();
  }
});
