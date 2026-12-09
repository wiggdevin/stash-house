import { describe, expect, it, vi } from "vitest";
import {fixtureScope} from "../fixture-store";
vi.mock("@/lib/auth/page-context",()=>({pageStoreScope:async()=>({...fixtureScope(),role:"owner"})}));
import CanvasPage from "@/app/canvas/[canvasId]/page";

describe("canvas page", () => {
  it("answers 404 for a canvas id the sync server would refuse", async () => {
    await expect(CanvasPage({ params: Promise.resolve({ canvasId: "a:b" }) })).rejects.toMatchObject({
      digest: expect.stringContaining("404"),
    });
  });

  it("answers 404 for an unregistered valid id",async()=>{await expect(CanvasPage({params:Promise.resolve({canvasId:"missing"})})).rejects.toMatchObject({digest:expect.stringContaining("404")});});
  it("renders the host for a valid id", async () => {
    fixtureScope("main");
    const el = await CanvasPage({ params: Promise.resolve({ canvasId: "main" }) });
    expect(el.props.canvasId).toBe("main");
  });
});
