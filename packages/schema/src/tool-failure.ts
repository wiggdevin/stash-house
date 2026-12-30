import { z } from "zod";
import { AGENT_TOOL_INPUTS } from "./telemetry";
import { ClientCommandSchema } from "./workspace-agent";

/**
 * Why a tool call failed, as the agent log keeps it: a code from this closed list, the HTTP status when there was one and
 * a reason built here. Nothing of an error's message is ever copied into the reason (only stash ids, known command types
 * and the tool's own input names), so a log holds no user text, titles, paths, URLs or upstream bodies.
 */
export const TOOL_FAILURE_REASONS = {
  unknown: "Tool failed or refused", refused: "Refused", not_found: "Not found", conflict: "Conflict", unauthorized: "Not authorized",
  forbidden: "Refused", timeout: "Timed out", too_large: "Too large", rate_limited: "Too many requests", internal: "Internal error",
  unavailable: "Unavailable", upstream_failed: "The upstream request failed", not_implemented: "This part of Stash is not available yet",
  invalid_input: "Invalid tool input", run_limit: "Tool limit reached", job_not_owned: "This run did not start that job",
  palette_refused: "Palette selection refused", approval_required: "Generation requires approval",
  bare_tool_name: "Bare tool name; the CLI refused it", corrective_attempt: "Short tool names only; resumed once with the corrective turn",
  item_not_found: "Item not found", frame_not_found: "Frame not found", node_not_found: "Node not found",
  source_not_allowed: "The item is not one this run may use", placeholder_item: "A mock placeholder cannot be used as a source",
  unknown_part: "The item has no such part", no_media: "The item has no image or video to draw", remote_media: "The item is remote media",
  locked: "The node or its frame is locked", not_editable: "The node was not made by this agent and is not selected",
  wrong_node_type: "This tool cannot change that kind of node", still_generating: "The node is still being generated",
  canvas_full: "The canvas is too large for more writes", canvas_write_refused: "The canvas server refused or did not confirm the write",
  stale_read: "It changed since it was read", web_api_unreachable: "The Stash House web API is not reachable",
  malformed_response: "The web API answer was malformed",
  // generation
  cap_exceeded: "Generation cap exceeded", estimate_changed: "The estimate changed", provider_auth: "The provider refused the sign-in",
  provider_credits: "The provider has no credits", provider_rejected: "The provider rejected the request", provider_timeout: "The provider timed out",
  provider_error: "The provider failed", bad_result: "The provider result was unusable", source_not_found: "Source item not found",
  source_not_image: "The source item is not an image", references_unsupported: "References are not supported", canceled: "Canceled", paid_run_off: "Paid runs are off",
  // browser commands
  invalid_command: "The command was invalid", run_not_live: "The run is not live", push_failed: "The command could not be sent to the browser",
  run_ended: "The run ended", invalid_href: "The link is not one the app may open", navigation_mismatch: "The browser is on another page",
  filters_mismatch: "The filters were not applied", item_not_open: "The item is not open", modal_still_open: "The modal is still open",
  superseded: "A newer command replaced it", no_handler: "The page cannot handle this command", handler_timeout: "The page did not answer in time",
  preview_not_found: "No preview was found", preview_timeout: "The preview did not answer in time", preview_failed: "The preview failed",
  client_error: "The browser failed to apply it", expired: "The command expired", displaced: "Another tab took over",
  workspace_mismatch: "The browser is in another workspace", redirected: "The page redirected elsewhere",
  rejected: "The command was rejected", cancelled: "Cancelled", stale: "The browser state was stale", failed: "Tool failed or refused",
  interrupted: "The run ended while the tool was running",
  // live views
  no_selection: "Nothing is selected", not_one_frame: "Select one frame", not_one_clip: "Select one clip", not_animated: "The selection is not animated",
  tab_not_live: "No open tab is live", not_cleared: "The selection is not cleared for viewing", no_local_source: "There is no local source to read", busy: "Busy",
  sampler_unavailable: "The video sampler is unavailable", window_empty: "The time window is empty", render_failed: "Rendering failed",
  stale_revision: "The revision changed", stale_selection: "The selection changed",
  // site writes
  not_text: "The target is not text", bad_value: "The value is not allowed", bad_page: "No such page", ambiguous: "The target is ambiguous",
  wrapper: "The target is a wrapper", collision: "It collides with something there", structure: "The structure does not allow it",
  no_section: "No such section", duplicate_key: "Duplicate key", needs_rebuild: "The site needs a rebuild", invalid_spec: "The site spec is invalid",
  no_effect: "The change had no effect", class_conflict: "The classes conflict", needs_authorization: "It needs authorization",
  media_missing: "A media file is missing", frame_taken: "The frame is already in use", has_targeted_changes: "The site has targeted changes",
  history_incomplete: "The history is incomplete", copy_incomplete: "The copy is incomplete", expect_rev: "An expected revision is needed",
  not_built: "The site is not built", agent_canvas_build: "Agents cannot build on this canvas",
} as const;
export type ToolFailureCode = keyof typeof TOOL_FAILURE_REASONS;
/** What a failing call knows about itself. `message` is only read to classify it and pick out ids; it is never stored. */
export type ToolFailure = { code?: unknown; status?: unknown; message?: unknown; errorClass?: unknown };
export type ToolFailureRecord = { code: ToolFailureCode; status: number | null; reason: string };

const knownCode = (v: unknown): ToolFailureCode | undefined => (typeof v === "string" && Object.hasOwn(TOOL_FAILURE_REASONS, v) ? (v as ToolFailureCode) : undefined);
const knownStatus = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 400 && v <= 599 ? v : null);
// a closed list too: a class name read back from text could otherwise be anything the text says
const CLASSES = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "URIError", "EvalError", "AggregateError", "ZodError", "AbortError", "TimeoutError", "ConnectError", "AgentHttpError"]);
const knownClass = (v: unknown): string | undefined => (typeof v === "string" && CLASSES.has(v) ? v : undefined);
const BY_STATUS: Record<number, ToolFailureCode> = {
  410: "expired", 400: "invalid_input", 401: "unauthorized", 403: "refused", 404: "not_found", 408: "timeout", 409: "conflict", 413: "too_large",
  422: "invalid_input", 429: "rate_limited", 500: "internal", 501: "not_implemented", 502: "upstream_failed", 503: "unavailable", 504: "timeout",
};
/** Our own messages, for errors that carry no code (and the text a CLI hands back). The first match wins. */
const BY_TEXT: readonly [RegExp, ToolFailureCode][] = [
  [/this run did not start that job/i, "job_not_owned"], [/cannot start a generation|paid run needs the user's approval/i, "approval_required"],
  [/Input validation error|^(?:nothing was (?:added|removed): \d+ of \d+ elements are invalid)/i, "invalid_input"],
  [/short tool names only/i, "corrective_attempt"], [/bare tool name/i, "bare_tool_name"], [/^interrupted$/, "interrupted"],
  [/not in the items this run may use|may use only items/i, "source_not_allowed"], [/mock placeholder/i, "placeholder_item"],
  [/this run (?:has used its \w+ limit|has \d+ of its \d+ nodes left|may [\w ]+ at most \d+)|^Tool limit reached|\bcap reached\b/i, "run_limit"],
  [/is not available (?:in this run|to seat)/i, "refused"],
  [/canvas is too large/i, "canvas_full"], [/web API is not reachable/i, "web_api_unreachable"], [/came back malformed|answer the site tools cannot read/i, "malformed_response"],
  [/still being generated/i, "still_generating"], [/is locked\b|in locked frame/i, "locked"], [/was not made by this agent/i, "not_editable"],
  [/\bis a [\w-]+ node, not |is not a (?:frame|text) layer|is not a frame$|not a site frame|draws a video|change a site with change_site|storyboard shot/i, "wrong_node_type"],
  [/has no image or video to draw/i, "no_media"], [/is remote media/i, "remote_media"], [/is not assets\[n\] or cover|has no (?:assets\[\d+\]|cover)(?!\w)/i, "unknown_part"],
  [/changed (?:on the canvas |since |while )|not on the canvas: it was removed/i, "stale_read"],
  [/\bframe \S+ (?:not found|is not on (?:it|this canvas)|is gone from the canvas)/i, "frame_not_found"], [/\bnode \S+ not found|layer item \S+ was not found/i, "node_not_found"],
  [/\bitem \S+ not found/i, "item_not_found"],
];
/** Looser guesses, used only when there is no HTTP status to go by. */
const BY_WORD: readonly [RegExp, ToolFailureCode][] = [
  [/palette/i, "palette_refused"], [/not found/i, "not_found"], [/limit|at most|too many/i, "run_limit"], [/invalid|argument/i, "invalid_input"],
];
const MARKER = /\n\[stash-error((?: (?:code=[a-z0-9_]{1,40}|status=\d{3}|class=[A-Za-z]{1,45}))+)\](?=(?:\s*<\/[A-Za-z_]{1,40}>)*\s*$)/;
/**
 * The line the chat MCP server adds to a failed result, so the code and status reach the run log through the CLI, which
 * hands back text only. Empty when the failure carries none. Only closed-list values are written or read.
 */
export function failureMarker(failure: ToolFailure): string {
  const code = knownCode(failure.code), status = knownStatus(failure.status), cls = knownClass(failure.errorClass);
  const parts = [code && `code=${code}`, status && `status=${status}`, cls && `class=${cls}`].filter(Boolean);
  return parts.length ? `\n[stash-error ${parts.join(" ")}]` : "";
}
export const stripFailureMarker = (text: string): string => text.replace(MARKER, "");
/** A failed result's text as the chat MCP server sends it: any code line the message itself holds is defused first. */
export const markFailure = (message: string, failure: ToolFailure): string => message.replaceAll("[stash-error", "[stash error") + failureMarker(failure);
function parseText(text: string): ToolFailure {
  const marker = MARKER.exec(text);
  // the SDK's refusal of a call's arguments quotes the caller's own keys, so a code line inside it is not ours
  if (/Input validation error/.test(text)) return { message: marker ? text.slice(0, marker.index) : text };
  const fields = Object.fromEntries((marker?.[1] ?? "").trim().split(" ").filter(Boolean).map((p) => p.split("=")));
  return { message: marker ? text.slice(0, marker.index) : text, code: fields.code, status: fields.status ? Number(fields.status) : undefined, errorClass: fields.class };
}

// prefixed stash ids only (a bare UUID may be someone's token), standing alone as our messages write them (not inside a
// query or a path), and only for the failures that are about one of them
const ID = /(?<=^|[\s:,(])(?:rc|rr|mh|[rcmgus])_[a-f0-9]{32}(?=$|[\s,;.):])/g;
const NAMES_IDS: ReadonlySet<ToolFailureCode> = new Set(["item_not_found", "frame_not_found", "node_not_found", "source_not_allowed", "source_not_found", "source_not_image", "placeholder_item", "unknown_part", "no_media", "remote_media", "locked", "not_editable", "wrong_node_type", "still_generating"]);
const COMMANDS = new Set<string>(ClientCommandSchema.options.map((o) => o.shape.type.value));
type JsonNode = { properties?: Record<string, unknown>; items?: unknown; prefixItems?: unknown[]; anyOf?: unknown[]; oneOf?: unknown[]; allOf?: unknown[] };
const inputSchemas = new Map<string, unknown>();
function inputSchemaOf(tool: string): unknown {
  if (inputSchemas.has(tool)) return inputSchemas.get(tool);
  let schema: unknown;
  if (Object.hasOwn(AGENT_TOOL_INPUTS, tool)) {
    try { schema = z.toJSONSchema(AGENT_TOOL_INPUTS[tool as keyof typeof AGENT_TOOL_INPUTS], { io: "input", unrepresentable: "any" }); } catch { /* no schema: the reason goes without names */ }
  }
  inputSchemas.set(tool, schema);
  return schema;
}
/** Where one part of a path leads: a declared property, or a position in a list. A record's keys are the caller's, so they lead nowhere. */
function step(node: unknown, part: string): unknown[] {
  if (!node || typeof node !== "object") return [];
  const n = node as JsonNode, found: unknown[] = [];
  if (n.properties && Object.hasOwn(n.properties, part)) found.push(n.properties[part]);
  if (/^\d{1,3}$/.test(part)) {
    const item = n.prefixItems?.[Number(part)] ?? n.items;
    if (item) found.push(item);
  }
  for (const branch of [...(n.anyOf ?? []), ...(n.oneOf ?? []), ...(n.allOf ?? [])]) found.push(...step(branch, part));
  return found;
}
/** The inputs a validation error names (" at frameId"), kept only when the tool's schema has that very path. */
function badInputs(tool: string, message: string): string[] {
  const schema = inputSchemaOf(tool), paths = [...message.matchAll(/ at ([A-Za-z0-9_.[\]]{1,80})(?=$|[\s;,])/gm)].map((m) => m[1]!);
  const known = (path: string) => { const parts = path.split(/[.[\]]+/).filter(Boolean); return parts.length > 0 && parts.reduce<unknown[]>((at, part) => at.flatMap((n) => step(n, part)), [schema]).length > 0; };
  return [...new Set(paths.filter(known))].slice(0, 5);
}
function reasonFor(tool: string, code: ToolFailureCode, message: string, cls: string | undefined): string {
  // the run's own caps name the number, which is the useful part
  const cap = /^this run may (?:view images|call view_items|make|start|remove) at most \d{1,4} (?:times|tool calls|generations|nodes)\b/i.exec(message);
  if (cap && code === "run_limit") return cap[0];
  let reason: string = TOOL_FAILURE_REASONS[code];
  const command = tool === "ui_command" ? /^ui_command (\w+) was not applied/.exec(message)?.[1] : undefined;
  if (command && COMMANDS.has(command)) reason = `ui_command ${command} was not applied: ${reason}`;
  if (code === "invalid_input") {
    const bad = badInputs(tool, message);
    if (bad.length) reason += ` (${bad.join(", ")})`;
  } else if (NAMES_IDS.has(code)) {
    const ids = [...new Set(message.slice(0, 2000).replace(/\S*[\/?=&]\S*/g, " ").match(ID) ?? [])].slice(0, 3);
    if (ids.length) reason += ` (${ids.join(", ")})`;
  }
  if (cls && code === "unknown") reason += ` (${cls})`;
  return reason;
}
/** The log record of a failed call, from what its error carries or from the text a CLI handed back. Never throws. */
export function describeFailure(tool: string, failure: string | ToolFailure): ToolFailureRecord {
  try {
    const f = typeof failure === "string" ? parseText(failure) : failure;
    const message = typeof f.message === "string" ? f.message.slice(0, 4000) : "", status = knownStatus(f.status);
    const carried = knownCode(f.code);
    const match = (table: typeof BY_TEXT) => table.find(([re]) => re.test(message))?.[1];
    // on a server error the status is the fact; a sentence that happens to match may be quoting the caller
    let code = carried ?? (status && status >= 500 ? BY_STATUS[status] : undefined) ?? match(BY_TEXT) ?? (status ? BY_STATUS[status] : match(BY_WORD)) ?? "unknown";
    // the web API answers an item outside the run's allowlist as 403 source_not_found
    if (code === "source_not_found" && status === 403) code = /mock placeholder/i.test(message) ? "placeholder_item" : "source_not_allowed";
    return { code, status, reason: reasonFor(tool, code, message, knownClass(f.errorClass)) };
  } catch { return { code: "unknown", status: null, reason: TOOL_FAILURE_REASONS.unknown }; }
}
