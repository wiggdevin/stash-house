import { getStore, MakeStore } from "@stash/data";
import { createCanvasDoc, createFrame, getFrame, LOCAL } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { POST as save } from "@/app/api/makes/[makeId]/save/route";
import { MakeActions } from "@/maker/MakeActions";
import { makeActionsApi } from "@/maker/make-actions-api";
import { ClipHttpError } from "@/maker/clip/client";
import { ClipController } from "@/maker/clip/controller";
import { updateSegment } from "@/maker/clip/timeline-edit";
import * as editors from "@/maker/clip/useClip";
import { fixtureScope } from "../../fixture-store";
import { MAKE_ID, fakeApi, state, timeline, manualTimers } from "./fixtures";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("the save route asks for a page reload when the editor sends a stale clip revision", async () => {
  const canvasId = "clip-revision";
  const makes = new MakeStore(getStore(fixtureScope(canvasId)));
  const { id } = makes.ensure({ canvasId, frameId: "clip-frame", makeType: "clip", title: "Test clip" });
  const editor = makes.update(id, {}, { bumpRev: true });
  makes.update(id, {}, { bumpRev: true });
  const request = new Request(`http://127.0.0.1:5984/api/makes/${id}/save`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectRev: editor.rev }),
  });
  const response = await save(request, { params: Promise.resolve({ makeId: id }) });
  expect(response.status).toBe(409);
  expect((await response.json()).error).toBe("This clip changed elsewhere. Reload the page before saving to Made.");
});

it.each(["pending", "conflict"])("Save to Made explains how to reload a conflicted clip starting in %s", async (start) => {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "clip", presetId: "clip-wide", x: 0, y: 0, makeId: MAKE_ID }, LOCAL);
  const initial = state(3, timeline(2));
  const api = fakeApi(initial);
  const editor = new ClipController(MAKE_ID, api, manualTimers());
  await editor.load();
  editor.edit(t => t ? updateSegment(t, "s1", { durationS: 3 }) : null);
  api.save.mockRejectedValueOnce(new ClipHttpError(409, "The clip changed.", 9));
  if (start === "conflict") await editor.flush();
  expect(editor.get().save).toBe(start);
  vi.spyOn(editors, "clipEditor").mockReturnValue(editor);
  vi.spyOn(makeActionsApi, "ensure").mockResolvedValue({ ...initial.make, frameId } as Awaited<ReturnType<typeof makeActionsApi.ensure>>);
  const save = vi.spyOn(makeActionsApi, "save");
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MakeActions canvasId="c1" doc={doc} frame={getFrame(doc, frameId)!} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByTestId("make-save"));
  const error = await screen.findByTestId("make-actions-error");
  expect(editor.get().save).toBe("conflict");
  expect(await editor.flush()).toBeNull();
  expect(save).not.toHaveBeenCalled();
  expect(error.textContent).toMatch(/changed.*reload/i);
});
