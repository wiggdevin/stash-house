// @vitest-environment node
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { DESIGN_SKILL_NAMES, type ChatRequest } from "@stash/schema";
import { IOS_ICON_NAMES } from "@stash/maker/site";
import { skillText } from "@stash/agent/skills";
import { FAKE, ndjson, post, readRuns, systemArg, tempStore } from "./helpers";

const dir = tempStore("design-skills");
const { allowedTools, messageSkills } = await import("@/agent-server/runner");
const { settleJobs } = await import("@/agent-server/state");
const { frameDecor } = await import("@/maker-canvas/frame-decor");
const chat = await import("@/app/api/agent/chat/route");
type CanvasSnap = import("@/agent-server/awareness").CanvasSnap;

afterAll(async () => { await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

const send = async (message: string) => {
  process.env.STASH_CLAUDE_BIN = FAKE("ok");
  const events = await ndjson(await chat.POST(post("/api/agent/chat", { scope: { type: "library" }, message, context: { surface: "library", selectedNodeIds: [], itemIds: [] } }))).rest();
  return { start: events.find((e) => e.type === "start") as { skills?: string[] }, system: systemArg(readRuns(dir).at(-1)!.argv) };
};

describe("design skills in a run", () => {
  it("loads the right skill into the instructions and says so in the reply's start", async () => {
    const { start, system } = await send("design a mobile app for tracking houseplants");
    expect(start.skills?.[0]).toBe("app");
    expect(system).toContain('<design_skill name="app">');
    expect(system).not.toContain('<design_skill name="website">');
  }, 20_000);

  it("adds none for a plain question, and still says how to load one", async () => {
    const { start, system } = await send("how many images do I have?");
    expect(start.skills).toBeUndefined();
    expect(system).not.toContain("<design_skill");
    expect(system).toContain("call get_design_skill first");
  }, 20_000);

  it("can be loaded in every chat, on a canvas or in the library, signed in or not", () => {
    const mode = process.env.STASH_AUTH_MODE;
    try {
      for (const auth of ["open", "google"]) for (const scope of [{ type: "library" }, { type: "canvas", canvasId: "c1" }]) for (const vision of [true, false]) {
        process.env.STASH_AUTH_MODE = auth;
        const req = { scope, message: "hi", context: { surface: scope.type, selectedNodeIds: [], itemIds: [] } } as ChatRequest;
        expect(allowedTools(req, vision).has("get_design_skill"), `${auth} ${scope.type} ${vision}`).toBe(true);
      }
    } finally { if (mode === undefined) delete process.env.STASH_AUTH_MODE; else process.env.STASH_AUTH_MODE = mode; }
  });

  it("reads the phone look from the selected frame", () => {
    const snap = { frames: [{ id: "s", name: "S", makeType: "site", makeId: null, createdBy: null }, { id: "p", name: "P", makeType: "site", makeId: null, createdBy: null, device: "iphone" }], items: [] } as unknown as CanvasSnap;
    const pick = (id: string) => messageSkills({ scope: { type: "canvas", canvasId: "c1" }, message: "make the title bigger", context: { surface: "canvas", selectedNodeIds: [id], itemIds: [] } } as ChatRequest, { panel: null, snap, lastBuilt: null, history: [] })[0];
    expect([pick("s"), pick("p")]).toEqual(["website", "app"]);
  });

  it("names only icons that exist", () => {
    const known = new Set<string>(IOS_ICON_NAMES), used = new Set<string>();
    for (const name of DESIGN_SKILL_NAMES) {
      const text = skillText(name, null);
      for (const m of text.matchAll(/<i class="ios-icon[^"]*">([a-z0-9_]+)<\/i>/g)) if (m[1] !== "name") used.add(m[1]!);
      for (const m of text.matchAll(/(?:Good names: |, such as )([a-z0-9_, ]+)\. A wrong name/g)) for (const n of m[1]!.split(", ")) used.add(n);
    }
    expect(used.size).toBeGreaterThan(40);
    expect([...used].filter((n) => !known.has(n))).toEqual([]);
  });

  it("draws the iPhone around app screens and nothing around an ordinary site", () => {
    expect(frameDecor({ makeType: "site", device: "iphone" })).toMatchObject({ radius: 55 });
    expect([frameDecor({ makeType: "site" }), frameDecor({ makeType: "ad" })]).toEqual([null, null]);
  });
});
