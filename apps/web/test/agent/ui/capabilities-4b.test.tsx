import { render,screen,cleanup,fireEvent } from "@testing-library/react";
import { QueryClient,QueryClientProvider } from "@tanstack/react-query";
import { FIXTURES } from "@stash/schema/fixtures";
import { afterEach,expect,it,vi } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { ItemAgentActions } from "@/agent-ui/ItemAgentActions";
import { SelectionAgentActions } from "@/agent-ui/SelectionAgentActions";
import { LibraryAgentDock } from "@/agent-ui/LibraryAgentDock";
import { mockFetch } from "./helpers";
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it.each([
  {agent:false,generation:false,authorityKey:"member"},
  {agent:false,generation:false,authorityKey:"team-operator"},
  {agent:true,generation:false,authorityKey:"operator"},
  {agent:true,generation:true,authorityKey:null},
])("mounts only permitted Ask, Remix and library launcher controls ($authorityKey)",capabilities=>{
  mockFetch({});
  const qc=new QueryClient({defaultOptions:{queries:{retry:false}}});
  qc.setQueryData(["item",FIXTURES.image.id],FIXTURES.image);
  render(<QueryClientProvider client={qc}><AgentCapabilityProvider capabilities={capabilities}>
    <ItemAgentActions item={FIXTURES.image}/>
    <SelectionAgentActions itemIds={[FIXTURES.image.id]}/>
    <LibraryAgentDock/>
  </AgentCapabilityProvider></QueryClientProvider>);
  expect(!!screen.queryByTestId("item-ask")).toBe(capabilities.agent);
  expect(!!screen.queryByTestId("selection-ask")).toBe(capabilities.agent);
  expect(screen.queryAllByTestId("remix-button").length).toBe(capabilities.generation?2:0);
  fireEvent.keyDown(document,{key:"a"});
  if(!capabilities.agent)expect(screen.queryByTestId("agent-dock")).toBeNull();
});
it("member canvas has no dock while direction remains, operator canvas has chat only",async()=>{
  const {CanvasAgentLayer}=await import("@/agent-ui/CanvasAgentLayer");
  const {createCanvasDoc}=await import("@stash/doc");
  const {node}=await import("./layer");
  const f=mockFetch({});
  const qc=new QueryClient({defaultOptions:{queries:{retry:false}}}),doc=createCanvasDoc();
  const props={canvasId:"fixture",doc,nodes:[node("one"),node("two")],selectedNodeIds:["one","two"],viewport:{x:640,y:400,zoom:1}};
  const member={agent:false,generation:false,authorityKey:"member"};
  const operator={agent:true,generation:false,authorityKey:"operator"};
  const surface=(capabilities:typeof member)=><QueryClientProvider client={qc}><AgentCapabilityProvider capabilities={capabilities} key={capabilities.authorityKey}><CanvasAgentLayer {...props}/></AgentCapabilityProvider></QueryClientProvider>;
  const view=render(surface(member));
  expect(screen.queryByTestId("agent-dock-toggle")).toBeNull();
  expect(screen.queryByTestId("inspo-get-direction")).not.toBeNull();
  view.rerender(surface(operator));
  fireEvent.click(screen.getByTestId("agent-dock-toggle"));
  expect(screen.queryByTestId("agent-composer")).not.toBeNull();
  expect(screen.queryByTestId("agent-image-toggle")).toBeNull();
  expect(screen.queryByTestId("agent-loop-toggle")).toBeNull();
  expect(f.calls.some(c=>c.url.includes("/api/generate"))).toBe(false);
  view.unmount();doc.destroy();
});
it("Google historical estimate is inert and makes no polling or pricing request",async()=>{
  const {Part}=await import("@/agent-ui/ChatPanel");
  const {estimateOf}=await import("./helpers");
  const {resetGenOptionsCache}=await import("@/agent-ui/genOptions");
  resetGenOptionsCache();
  const f=mockFetch({});
  render(<AgentCapabilityProvider capabilities={{agent:true,generation:false,authorityKey:"operator"}}>
    <Part part={{kind:"estimate",callId:"fixture",estimate:estimateOf(),request:{mode:"generate",prompt:"fixture",sources:[]}}} live={false}/>
  </AgentCapabilityProvider>);
  expect(screen.queryByTestId("agent-estimate-card")).not.toBeNull();
  expect(screen.queryByTestId("agent-estimate-run")).toBeNull();
  expect(screen.queryByTestId("gen-level")).toBeNull();
  expect(f.calls.length).toBe(0);
});
