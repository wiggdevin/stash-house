import { createCanvasDoc, ops } from "@stash/doc";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_RUN_EVENT, type AgentRunNotice } from "@/canvas/agent-undo";
import { flush, pickNode, placeCard, redoKey, renderHost, stubFetch, undoKey } from "./helpers";

// Cmd-Z on the canvas takes the agent's run when that is the newest change, and the person's own change otherwise.

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Cmd-Z and the agent's run", () => {
  it("undoes the run's receipt once, and leaves it behind the person's own move", async () => {
    const posted: unknown[] = [];
    stubFetch({}, (url, init) => {
      if (!url.includes("/api/agent/undo")) return undefined;
      posted.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, undone: true, summary: "Undid 1 change" });
    });
    const doc = createCanvasDoc(), a = placeCard(doc, 0, 0, { width: 200, height: 200 });
    const { host } = renderHost(doc);
    const left = () => ops.listItemNodes(doc)[0]!.left;
    const notice = (n: object) => act(() => { window.dispatchEvent(new CustomEvent<AgentRunNotice>(AGENT_RUN_EVENT, { detail: { canvasId: "test", run: 1, ...n } as AgentRunNotice })); });
    notice({ phase: "start" }); notice({ phase: "receipt", receiptId: "rec_1", canvas: "test" }); notice({ phase: "end" });
    pickNode(`canvas-node-${a}`); fireEvent.keyDown(host, { key: "ArrowRight" });

    undoKey(host); await flush();
    expect([posted, left()]).toEqual([[], 0]);
    undoKey(host); await flush();
    expect(posted).toEqual([{ receiptId: "rec_1" }]);
    redoKey(host); undoKey(host); await flush();
    expect(posted).toHaveLength(1);
  });
});
