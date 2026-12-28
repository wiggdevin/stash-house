import type { AgentToolName } from "@stash/schema";
import { isOwnerAutonomous } from "./room";
import { TOOL_DESCRIPTIONS, type ToolContext } from "./tools";

const CARD = [["Only a card you made or the user selected", "Any unlocked card, whoever made it"]] as const;
/**
 * TOOL_DESCRIPTIONS say what a run may touch when Autonomous mode is off. With it on (isOwnerAutonomous), the ownership
 * limit is gone and only locks count, so each phrase that states the limit is replaced: [off, on]. Every `off` must
 * be in its description; tool-authority.test.ts fails when one drifts, or when a new limit is left out.
 */
export const AUTONOMOUS_WORDING: Partial<Record<AgentToolName, readonly (readonly [off: string, on: string])[]>> = {
  move_nodes: [["Only nodes you placed or the user selected, or layers of a selected frame with layersEditable in `inspiration.frames`; locked", "Any node or frame layer, whoever made it; locked"]],
  resize_node: [["Only a node you placed or the user selected, or a layer of a selected frame with layersEditable in `inspiration.frames`.", "Any unlocked node or frame layer, whoever made it."]],
  explode_node: [["Only a node you placed or the user selected.", "Any unlocked node, whoever made it."]],
  create_section: [["panels you placed or the user selected)", "panels, unlocked, whoever made them)"], [" (which must be yours or selected too)", " (which must be unlocked too)"]],
  update_section: [["Only groups and nodes you made or the user selected, the group a node leaves included.", "Any unlocked groups and nodes, whoever made them, the group a node leaves included."]],
  get_reference: [["only on nodes you placed or the user selected", "on any unlocked node, whoever made it"]],
  set_reference: [["Only a node you placed or the user selected;", "Any unlocked node, whoever made it;"]],
  remove_nodes: [["Remove nodes this agent created. Nodes made by people are refused.", "Remove any unlocked nodes, whoever made them. Locked nodes are refused: unlock them first."]],
  update_card: CARD, set_card_row: CARD, add_card_row: CARD,
  remove_card_row: [...CARD, ["To remove a whole card you made, use", "To remove a whole card, use"]],
  add_text: [["a frame you made or the user selected", "any unlocked frame, whoever made it"]],
  set_style: [["on frames or frame layers you made or the user selected, or layers of a selected frame with layersEditable in `inspiration.frames`", "on any unlocked frame or frame layer, whoever made it"]],
  set_text: [["one you made, the user selected, or a layer of a selected frame with layersEditable", "any unlocked one, whoever made it"]],
  build_site: [["Use your or selected site frameId.", "Use any unlocked site frameId."]],
  read_site: [["Read a built owner frame you made or the user selected.", "Read any built, unlocked owner frame."]],
  duplicate_site: [["(one you made or the user selected)", "(any unlocked one)"]],
  render_clip: [["Only clips you made or the user selected.", "Any clip whose frame is unlocked."]],
  make_storyboard: [["(one you made or the user selected)", "(any unlocked one)"]],
  link_screens: [["Own or selected nodes only.", "Any unlocked nodes, whoever made them."]],
  animate_nodes: [["on a motion frame you made or the user selected", "on any unlocked motion frame"], ["Own or selected nodes, or nodes of an own or selected motion frame.", "Any unlocked nodes, whoever made them."]],
};

/** What the tool list says of a tool in this run: true for what the run may really edit. */
export function toolDescription(ctx: ToolContext, name: AgentToolName): string {
  const wording = isOwnerAutonomous(ctx) ? AUTONOMOUS_WORDING[name] : undefined;
  return (wording ?? []).reduce((text, [off, on]) => text.replace(off, () => on), TOOL_DESCRIPTIONS[name]);
}
