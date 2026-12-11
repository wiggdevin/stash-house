import { it,expect,vi } from "vitest";
import { AGENT_ACTIVE_TOOL_NAMES,MAKER_TOOL_INPUTS } from "@stash/schema";
import { registeredTools,buildServer } from "../src/mcp-main";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AgentMcpConfig } from "../src/config";
import { createCanvasDoc,listItemNodes } from "@stash/doc";
import type { ToolContext } from "../src/tools";
const config:AgentMcpConfig={api:"http://127.0.0.1:5540/api",sync:"ws://127.0.0.1:5541",agentName:"fixture",scope:{type:"canvas",canvasId:"fixture"},context:{surface:"canvas",itemIds:[],selectedNodeIds:[]},runId:"fixture",mode:"google",tools:new Set(AGENT_ACTIVE_TOOL_NAMES),allowGeneration:false,maxGenerations:0,maxRemovals:1};
it("Google MCP intersects its advertised tools and fails closed without a run list",()=>{
  const denied=[...Object.keys(MAKER_TOOL_INPUTS).filter(n=>n!=="search_web_references"),"estimate_generation","generate_image","remix_image","get_generation","set_text","replace_image"];
  const names=registeredTools(config);
  expect(names.some(n=>denied.includes(n))).toBe(false);
  expect(names.includes("place_item")).toBe(true);
  expect(registeredTools({...config,tools:null})).toEqual([]);
});
it("a refused maker call cannot contact the API or edit the canvas",async()=>{
  const api=vi.fn(),doc=createCanvasDoc(),ctx:ToolContext={config,api,canvas:doc,budget:{generations:0,removals:0}};
  const server=buildServer(ctx),client=new Client({name:"fixture",version:"1"});
  const [a,b]=InMemoryTransport.createLinkedPair();
  try{
    await server.connect(a);await client.connect(b);
    let refused=false;
    try{const r=await client.callTool({name:"get_facets",arguments:{}});refused=r.isError===true;}catch{refused=true;}
    expect(refused).toBe(true);expect(api).not.toHaveBeenCalled();expect(listItemNodes(doc)).toHaveLength(0);
  }finally{await client.close();await server.close();doc.destroy();}
});
