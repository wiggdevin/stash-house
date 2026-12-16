import { AGENT_TOOL_INPUTS, AGENT_TOOL_NAMES, type AgentToolName } from "@stash/schema";
import type { ToolContext } from "./tools";

export type ConnectionAccess = {
  api: ToolContext["api"];
  describe?: () => object;
  warnings: () => string[];
  limitError: (name: AgentToolName) => string | undefined;
  authorize: () => void;
};

const ownership = "Connect edits only objects this pairing made. Live selection is read-only and never grants edits. Call get_canvas and look for mine: true.";
const withheld = {
  spend: ["estimate_generation", "generate_image", "remix_image", "run"],
  deletion: ["remove_nodes", "remove_card_row"],
  images: ["view_frame", "view_items"],
};
function reason(name: string, canvas: boolean) {
  if (withheld.spend.includes(name)) return "spend requires owner approval in the app";
  if (withheld.deletion.includes(name)) return "deletion is disabled";
  if (!canvas) return "requires a canvas MCP pairing";
  if (withheld.images.includes(name)) return "images were not switched on at creation";
  if (name === "get_live_canvas") return "live selection was not switched on at creation";
  return "outside agents have a limited tool set";
}

export function guide(names: string[]) {
  const groups: Record<string, string[]> = {};
  for (const name of names) {
    const group = name.endsWith("_site") || name === "rebuild_site_section" ? "site"
      : name.startsWith("view_") ? "images" : name.includes("card") ? "cards"
      : ["search_library", "get_item", "get_board", "list_boards"].includes(name) ? "library"
      : ["report_friction", "get_connection"].includes(name) ? "connection" : "canvas";
    (groups[group] ??= []).push(name);
  }
  return {
    groups, ownership,
    withheld: Object.fromEntries([...AGENT_TOOL_NAMES, "run", "get_live_canvas"]
      .filter(n => !names.includes(n)).map(n => [n, reason(n, true)])),
    selection: "get_selection has no chat selection. If offered, get_live_canvas reads the owner's live selection.",
    compose: "search_library with q, then create_frame, add_layer with itemId, add_text, layout_frame. Check get_canvas.",
    site: 'create_frame with makeType "site", build_site with frameId and pages (use stash:<itemId> for media), read_site, change_site with expectRev and ops. For a scroll op use page, stashId, name and value (null removes). Check view_frame with frameIds:[frameId] if enabled.',
    peers: "read_site (and view_frame if enabled) also reads other agents' built sites on this canvas. Read only.",
    report: "Call report_friction with kind (blocked, difficult, workaround, bug or idea), feature, what and idea. Omit secrets and personal data.",
  };
}

function distance(a: string, b: string) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (const ch of a.slice(0, 80)) {
    let prev = row[0]!;
    row[0] = prev + 1;
    for (let j = 1; j <= b.length; j++) {
      const old = row[j]!;
      row[j] = Math.min(old + 1, row[j - 1]! + 1, prev + Number(ch !== b[j - 1]));
      prev = old;
    }
  }
  return row[b.length]!;
}

/** Decorate SDK errors after validation. Never dispatch a corrected call for the caller. */
export function teach(text: string, names: string[], canvas: boolean, outside: boolean) {
  const unknown = /Tool (\S+) not found$/.exec(text)?.[1];
  if (unknown) {
    const nearest = names.map(n => ({ n, d: distance(unknown, n) })).sort((a,b) => a.d - b.d).slice(0, 3);
    const known = [...AGENT_TOOL_NAMES, "run", "get_live_canvas", "get_connection"].some(n => n === unknown);
    const why = outside && known ? " Withheld on this connection. Reason: " + reason(unknown, canvas) + "." : "";
    return text + "." + why + " Nearest available tools: " + nearest.map(x => x.n).join(", ");
  }
  const invalid = /Invalid arguments for tool (\w+):/.exec(text)?.[1];
  if (invalid === "get_connection") return text + "\nAccepted keys: none. Pass {}.";
  if (invalid === "get_live_canvas") return text + "\nAccepted keys: tabId, since, waitMs.";
  if (invalid && Object.hasOwn(AGENT_TOOL_INPUTS, invalid)) {
    const schema = AGENT_TOOL_INPUTS[invalid as AgentToolName];
    if ("shape" in schema) return text + "\nAccepted keys: " + Object.keys(schema.shape).join(", ");
  }
  if (outside && /not selected|user selected|you made or|made by this agent/i.test(text))
    return /is locked/i.test(text) ? text.split(". ")[0] + ". " + ownership : ownership;
  return text;
}
