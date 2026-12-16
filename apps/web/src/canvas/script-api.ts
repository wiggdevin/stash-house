import { appPath, ReferenceNoteSchema, ReferenceRoleSchema } from "@stash/schema";
import type { CanvasScriptNode, StashCanvasAgent, StashWindowApi } from "@/contracts";
import { z } from "zod";

const id = z.string().trim().min(1);
const ids = z.array(id).min(1);
const text = (max: number) => z.string().trim().min(1).max(max);
const reportBody = z.strictObject({
  kind: z.enum(["blocked", "difficult", "workaround", "bug", "idea"]),
  feature: text(80), what: text(600), idea: text(600),
  severity: z.enum(["low", "medium", "high"]).optional(),
  agent: z.string().max(60).optional(), model: z.string().max(60).optional(),
});
type Method = [string, string, ...z.ZodType[]];
type Api = Omit<StashCanvasAgent, "nodes"> & {
  nodes(options?: { frames?: boolean }): Omit<CanvasScriptNode, "kind">[];
};
// Match the sheet controls in kinds/shared/view. The doc checks which keys belong to this kind.
const seconds = z.number().nonnegative();
const view = z.strictObject({
  viewLoop: z.boolean(), viewMuted: z.boolean(),
  viewTrimIn: seconds, viewTrimOut: seconds, viewPosterTime: seconds,
  viewCrop: z.enum(["free", "1:1", "4:5", "16:9"]),
  viewTitle: z.string(), viewNote: z.string(), viewSampleText: z.string(),
  viewFontSize: z.number().positive(), viewFontWeight: z.number().min(1).max(1000),
  viewFontStyle: z.enum(["normal", "italic"]), viewAxes: z.record(z.string(), z.number()),
  viewStep: z.int().positive(), viewPage: z.int().nonnegative(), viewScroll: z.number().min(0).max(1),
}).partial();
const methods = {
  openChat: ["(text)", "Open the composer with an unsent draft.", z.string()],
  canvasId: ["()", "Read the active canvas id."],
  place: ["(itemId, {x,y}?, {part?,display?}?)", "Always await the Promise for the node id, even for cached items. Omit the point for free placement.", id,
    z.strictObject({ x: z.number(), y: z.number() }).optional(),
    z.strictObject({ part: id.nullable().optional(), display: z.enum(["card","sheet"]).optional() }).optional()],
  move: ["(ids[], dx, dy)", "Move nodes by a world-space offset.", ids, z.number(), z.number()],
  setView: ["(nodeId, view)", "Patch the item's view keys.", id, view],
  explode: ["(nodeId)", "Await part ids after loading the item. Use await c.explode(await c.place(itemId)).", id],
  remove: ["(ids[])", "Remove nodes from the canvas.", ids],
  nodes: ["({frames?: boolean}?)", "Read items with part and view. Pass {frames:true} to include frames and layers.", z.strictObject({frames:z.boolean().optional()}).optional()],
  viewport: ["()", "Read pan and zoom."],
  setReference: ["(nodeId, {referenceNote?, referenceRole?})", "Set a note or role. Null clears it.", id,
    z.strictObject({ referenceNote: ReferenceNoteSchema.nullable().optional(), referenceRole: ReferenceRoleSchema.nullable().optional() })],
  groups: ["()", "Read groups and their members."],
  group: ["(ids[], name?)", "Wrap nodes in a group.", ids, id.optional()],
  renameGroup: ["(groupId, name)", "Rename a group.", id, id],
  setGroup: ["(ids[], groupId|null)", "Move nodes into or out of a group.", ids, id.nullable()],
  replaceMember: ["(nodeId, itemId)", "Await an item replacement in place.", id, id],
  ungroup: ["(groupId)", "Dissolve a group, keeping members.", id],
} satisfies Record<keyof Api, Method>;

export function scriptApi(raw: Api, canvasId: string) {
  const docs: Record<string, { signature: string; use: string }> = {};
  function checked(name: string, fn: (...values: never[]) => unknown, [args, use, ...fields]: Method) {
    const signature = name + args;
    const receipt = ["canvas.move", "canvas.remove", "canvas.setView", "canvas.setReference", "canvas.renameGroup"].includes(name);
    docs[name] = { signature, use: receipt ? use + " Returns {changed, missing, unchanged} for requested ids." : use };
    return (...values: unknown[]) => {
      const fail = (reason: unknown): never => { throw new Error(signature + " — " + (reason instanceof Error ? reason.message : String(reason))); };
      if (values.length > fields.length) fail("too many arguments");
      const parsed = fields.map((field, i) => {
        const result = field.safeParse(values[i]);
        if (!result.success) {
          const issue = result.error.issues[0]!;
          return fail(["argument " + (i + 1), ...issue.path].join(".") + ": " + issue.message);
        }
        return result.data;
      });
      try {
        const value = Reflect.apply(fn, undefined, parsed);
        return value instanceof Promise ? value.catch(fail) : value;
      } catch (error) { return fail(error); }
    };
  }
  const canvas = Object.fromEntries(Object.entries(methods).map(([name, spec]) =>
    [name, checked("canvas." + name, raw[name as keyof StashCanvasAgent], spec)])) as unknown as StashCanvasAgent;
  const report = checked("report", async (body: z.infer<typeof reportBody>) => {
    if (window.stash?.canvas !== canvas) throw new Error("Canvas changed. Use the current window.stash.");
    const response = await fetch(appPath("/api/agent/telemetry"), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, canvasId }),
    });
    const data = await response.json().catch(() => null);
    if (response.status !== 201 || typeof data?.id !== "string" || !data.id)
      throw new Error(typeof data?.error === "string" ? data.error : "Could not record report (HTTP " + response.status + ")");
    return data.id;
  }, ["({kind, feature, what, idea, severity?, agent?, model?})", "Report a blocked, difficult, workaround, bug or idea observation. Returns the id.", reportBody]);
  const help = checked("help", () => structuredClone(docs), ["()", "List methods on this canvas."]);
  return { canvas, help, report } satisfies Partial<StashWindowApi>;
}
