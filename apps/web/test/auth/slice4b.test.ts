// @vitest-environment node
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { readAuthConfig } from "@/lib/auth/config";
import { routePolicies } from "@/lib/auth/route-policy";
import { allowedTools, systemRules } from "@/agent-server/runner";
import { AGENT_ACTIVE_TOOL_NAMES, MAKER_TOOL_INPUTS, type ChatRequest } from "@stash/schema";
import { getIdentityStore } from "@stash/data";

const req = { scope:{type:"canvas",canvasId:"fixture"}, context:{surface:"canvas",itemIds:[],selectedNodeIds:[]}, message:"Place a reference" } as ChatRequest;
beforeEach(()=>{
  for (const [k,v] of Object.entries({
    STASH_AUTH_MODE:"google", STASH_PUBLIC_ORIGIN:"https://fixture.test",
    STASH_GOOGLE_CLIENT_ID:"fixture", STASH_GOOGLE_CLIENT_SECRET:"fixture", STASH_OWNER_EMAIL:"fixture@example.test",
    STASH_WEB_PORT:"5540", STASH_SYNC_URL:"ws://127.0.0.1:5541", NEXT_PUBLIC_STASH_SYNC_URL:"ws://127.0.0.1:5541",
  })) vi.stubEnv(k,v);
});
afterEach(()=>vi.unstubAllEnvs());
it.each([undefined,"0","05540","65536","5540.0"])("requires canonical private web port (%s)",value=>{
  vi.stubEnv("STASH_WEB_PORT",value);
  expect(()=>readAuthConfig()).toThrow(/STASH_WEB_PORT/);
});
it.each([undefined,"ws://localhost:5541","ws://127.0.0.1:5541/path","wss://127.0.0.1:5541","ws://127.0.0.1:0"])("requires explicit canonical private sync URL (%s)",value=>{
  vi.stubEnv("STASH_SYNC_URL",value);
  expect(()=>readAuthConfig()).toThrow(/STASH_SYNC_URL/);
});
it("opens only chat, view and search while retaining four generation fences",()=>{
  expect(routePolicies["/api/agent/chat"]!.POST).toBe("operator");
  expect(routePolicies["/api/agent/view"]!.POST).toBe("operator");
  expect(routePolicies["/api/web-references/search"]!.POST).toBe("operator");
  expect(Object.entries(routePolicies).filter(([,p])=>Object.values(p).includes("fenced-4")).map(([p])=>p).sort()).toEqual([
    "/api/generate","/api/generate/[jobId]","/api/generate/estimate","/api/generate/options"
  ]);
});
it("Google runner filters maker and generation tools and removes their prompt instructions",()=>{
  const denied=[...Object.keys(MAKER_TOOL_INPUTS).filter(n=>n!=="search_web_references"),"estimate_generation","generate_image","remix_image","get_generation"];
  const list=allowedTools(req);
  expect([...list].some(n=>denied.includes(n))).toBe(false);
  expect(list.has("get_canvas")).toBe(true);
  expect(list.has("place_item")).toBe(true);
  expect(list.has("search_web_references")).toBe(true);
  for(const tool of denied) expect(systemRules(req,false)).not.toContain(tool);
  vi.stubEnv("STASH_AUTH_MODE","open");
  expect([...allowedTools(req)]).toEqual([...AGENT_ACTIVE_TOOL_NAMES]);
});
it("fresh identity store has run authority and revocation schema",()=>{
  const db=getIdentityStore().db;
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_runs'").get()!==undefined).toBe(true);
  expect(db.prepare("PRAGMA table_info(sync_grants)").all().some(r=>r.name==="run_id")).toBe(true);
});
