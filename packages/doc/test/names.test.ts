import { expect, it } from "vitest";
import { canvasDocName, parseDocumentName, subdocName } from "../src";

it("round-trips a scope and rejects unscoped or malformed names", () => {
  const root = canvasDocName("west", "same");
  const sub = subdocName("west", "same", "abcdef12");
  expect(root).toBe("workspace:west:project:same");
  expect(parseDocumentName(root)).toEqual({ name: root, workspaceId: "west", canvasId: "same", subdocGuid: null });
  expect(parseDocumentName(sub)).toEqual({ name: sub, workspaceId: "west", canvasId: "same", subdocGuid: "abcdef12" });
  for (const name of ["project:same", root + ":extra", root + ":doc:short", "workspace::project:same", root + "\n"])
    expect(parseDocumentName(name)).toBeNull();
});
