import { afterEach, expect, it, vi } from "vitest";
import { rememberCanvas, resolveRecentCanvas } from "@/canvas/recent";
afterEach(()=>{localStorage.clear();vi.unstubAllGlobals();});
it("validates a stored id against the scoped list and refuses stale ids",async()=>{
  rememberCanvas("gone","west","google");
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({canvases:[{id:"live"}]})));
  expect(await resolveRecentCanvas("west","google",new AbortController().signal)).toBeNull();
  rememberCanvas("live","west","google");
  expect(await resolveRecentCanvas("west","google",new AbortController().signal)).toBe("live");
  expect(fetch).toHaveBeenCalledWith("/api/w/west/canvases",expect.anything());
});
it("does not silently use a same-id recent canvas from another workspace",async()=>{
  const {rememberCanvas}=await import("@/canvas/recent");
  rememberCanvas("same","west","google");
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({canvases:[{id:"same"}]})));
  expect(await resolveRecentCanvas("east","google",new AbortController().signal)).toBeNull();
  expect(await resolveRecentCanvas("west","google",new AbortController().signal)).toBe("same");
});
