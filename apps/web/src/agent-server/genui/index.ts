import { GENUI_SOURCE_MAX, type ChatEvent, type ChatRequest } from "@stash/schema";
import { adLibraryId, adVersion, readAdSheet } from "@/genui/lib/ad/source";
import { appLibraryId, appVersion, readFlowMap } from "@/genui/lib/app/source";
import { campaignLibraryId, campaignVersion, readCampaignBrief } from "@/genui/lib/campaign/source";
import { chatLibraryId, chatProgram, chatVersion } from "@/genui/lib/chat/source";
import { motionLibraryId, motionVersion } from "@/genui/lib/motion/source";
import { readStoryboardPanel, storyboardLibraryId, storyboardVersion } from "@/genui/lib/storyboard/source";

export type PanelKind = "Palette" | "CampaignBrief" | "CampaignBriefForm" | "ItemGrid" | "AdContactSheet" | "FlowMap" | "MotionAudition" | "StoryboardStrip" | "BeatSheet" | "CoverageFlags" | "ShotStillPicker";
const FRAME_PANELS: ReadonlySet<PanelKind> = new Set(["FlowMap", "MotionAudition", "StoryboardStrip", "CoverageFlags", "ShotStillPicker"]);
const PANEL_KINDS: ReadonlySet<string> = new Set(["Palette", "CampaignBrief", "CampaignBriefForm", "ItemGrid", "AdContactSheet", "FlowMap", "MotionAudition", "StoryboardStrip", "BeatSheet", "CoverageFlags", "ShotStillPicker"]);
const WIDGET_TOOL_INTENT_RE = /\b(?:widgets?|components?|artifacts?|toolbar|chrome|video[\s-]+to[\s-]+component|live\s+panel)\b/i;
const ASKS = `(?:how|what|why|which|would|should|is there|are there|do you|(?:is|are|do|does|did|can|could|will|shall)\\s+(?:it|this|that|we|i|they))\\b`;
const ASKS_RE = new RegExp(`^${ASKS}|[,;:]\\s*${ASKS}`, "i"), LEAD = "(?:(?:please|can you|could you)\\s+)*";
const canvasRe = (verbs: string, tail: string) => new RegExp(`^${LEAD}(?:${verbs})\\b[^.!?]{0,40}\\b${tail}\\b`, "i");
const CANVAS_PATTERNS: readonly [PanelKind, RegExp][] = [
  ["FlowMap", canvasRe("show|open|draw", "flow\\s*map")], ["MotionAudition", canvasRe("audition|preview|compare|show|suggest", "motion\\s+presets?")],
  ["StoryboardStrip", canvasRe("show|open", "storyboard\\s+strip")], ["BeatSheet", canvasRe("propose|plan|draft|write|outline|suggest|give", "beat\\s*sheet")],
  ["CoverageFlags", canvasRe("check|show|flag|review", "(?:shot\\s+)?coverage")], ["ShotStillPicker", canvasRe("pick|choose", "still")],
];

export function explicitPanel(req: ChatRequest & { explicitPanel?: PanelKind | null }): PanelKind | null {
  const direct = req.explicitPanel;
  if (typeof direct === "string" && PANEL_KINDS.has(direct)) {
    const kind = direct as PanelKind;
    if (FRAME_PANELS.has(kind) && req.scope.type !== "canvas") return null;
    return kind;
  }
  const m = /^\/panel\s+([A-Za-z]+)\b/.exec(req.message.trim());
  if (m && PANEL_KINDS.has(m[1]!)) {
    const kind = m[1] as PanelKind;
    if (FRAME_PANELS.has(kind) && req.scope.type !== "canvas") return null;
    return kind;
  }
  return null;
}

export function panelKind(req: ChatRequest & { explicitPanel?: PanelKind | null }): PanelKind | null {
  const forced = explicitPanel(req);
  if (forced) return forced;
  const message = req.message.trim();
  if (WIDGET_TOOL_INTENT_RE.test(message)) return null;
  if (/^(?:campaign brief:|apply\b|explain\b|what is\b)/i.test(message)) return null;
  const polite = /^(?:please\s+)?(?:can|could)\s+you\s+(?:please\s+)?[a-z]/i.test(message) && !/\b(?:or|should)\b/i.test(message);
  if ((/\?\s*$/.test(message) && !polite) || ASKS_RE.test(message) || /\bprompts?\b|\boptions\b|\badvice\b/i.test(message)) return null;
  if (/\b(?:make|create|plan|start|build|rebuild)\s+(?:(?:me|us)\s+)?(?:a\s+|an\s+|the\s+)?(?:[\w-]+\s+){0,2}campaign\b/i.test(message)) return req.scope.type === "canvas" ? "CampaignBrief" : "CampaignBriefForm";
  if (/^(?:(?:please|can you|could you)\s+)*(?:(?:suggest|show|give|recommend|design|create|make|build|rebuild|generate|propose|choose|pick|find)\b[^.!?]{0,100}\b|(?:a |an )?)palette\b/i.test(message)) return "Palette";
  if (/\b(?:ad\s+contact\s+sheet|(?:compare|show|try|suggest)\b[^.!?]{0,40}\bad\s+layouts?)\b/i.test(message)) return "AdContactSheet";
  if (/^(?:(?:please|can you|could you)\s+)*(?:show|find|pull|gather)\b[^.!?]{0,100}\bas (?:a )?grid\b/i.test(message)) return "ItemGrid";
  if (req.scope.type === "canvas") for (const [kind, re] of CANVAS_PATTERNS) if (re.test(message)) return kind;
  return null;
}

const CHAT_LIB = { libraryId: chatLibraryId, version: chatVersion }, SB_LIB = { libraryId: storyboardLibraryId, version: storyboardVersion };
const PANEL_LIBRARY: Record<PanelKind, { libraryId: string; version: number }> = {
  Palette: CHAT_LIB, CampaignBriefForm: CHAT_LIB, ItemGrid: CHAT_LIB, AdContactSheet: { libraryId: adLibraryId, version: adVersion },
  CampaignBrief: { libraryId: campaignLibraryId, version: campaignVersion }, FlowMap: { libraryId: appLibraryId, version: appVersion },
  MotionAudition: { libraryId: motionLibraryId, version: motionVersion }, StoryboardStrip: SB_LIB, BeatSheet: SB_LIB, CoverageFlags: SB_LIB, ShotStillPicker: SB_LIB,
};
export const panelTools = (kind: PanelKind): ("search_library" | "get_item" | "get_canvas" | "compose_ad")[] =>
  FRAME_PANELS.has(kind) ? ["get_canvas"] : kind === "CampaignBrief" ? ["search_library", "get_item", "get_canvas", "compose_ad"] : ["search_library", "get_item"];

const RULE: Record<PanelKind, string> = {
  Palette: 'Use exactly root = Palette("Short palette name", ["#112233", "#AABBCC"]). Choose 2–8 six-digit hex colours for this request. The person applies them.',
  CampaignBrief: 'First call compose_ad once per format the user asked for (ad-square, ad-portrait, ad-story, ad-link, ad-wide; ad-square and ad-story when he names none), each with the same headline, subline and cta. Then reply with exactly root = CampaignBrief("Campaign name", ["frameId", ...], "Headline", "Subline", "CTA"), listing the frameId each compose_ad returned, in call order. Never invent a frame id.',
  CampaignBriefForm: 'Use exactly root = CampaignBriefForm("Short campaign title"). The person fills in the objective and audience.',
  ItemGrid: 'Use exactly root = ItemGrid(["itemId", ...]) with 1–24 item ids you found with search_library or get_item. Never invent an id.',
  AdContactSheet: 'Use exactly root = AdContactSheet("Short headline", ["overlay", "split", "poster"]). Pick three different layouts from "overlay", "split", "poster" and "inset". The person picks one for the selected ad frame.',
  FlowMap: 'Call get_canvas, then use exactly root = FlowMap("Short flow name", ["frameId", ...]) listing the app-screen frames of one flow in page order (1–24). Never invent a frame id.',
  MotionAudition: 'Call get_canvas, then use exactly root = MotionAudition("frameId") naming one motion frame: the selected one, else the motion frame the user names. Never invent a frame id.',
  StoryboardStrip: 'Call get_canvas, then use exactly root = StoryboardStrip("Short board name", ["frameId", ...]) listing the storyboard shot frames of one board in page order (1–24). Never invent a frame id.',
  BeatSheet: 'Use exactly root = BeatSheet("Short title", "sb-wide", [{"caption": "What happens", "shotType": "wide", "shotCamera": "static", "durationS": 2}, ...]) with 1–24 shots, total under 60 s. presetId is one of "sb-wide", "sb-scope", "sb-vertical", "sb-square"; shotType one of "wide", "medium", "close", "insert", "ots", "pov"; shotCamera one of "static", "pan", "tilt", "push-in", "pull-out", "handheld"; durationS 0.5–15. No itemId or text keys. The person presses Make storyboard.',
  CoverageFlags: 'Call get_canvas, then use exactly root = CoverageFlags("Short title", ["frameId", ...]) listing the storyboard shot frames of one board in page order (1–24). Never invent a frame id.',
  ShotStillPicker: 'Call get_canvas, then use exactly root = ShotStillPicker("Short title", "frameId") naming one storyboard shot frame: the selected one, else the shot the user names. Never invent a frame id.',
};

export function panelRules(req: ChatRequest): string[] {
  const kind = panelKind(req);
  if (!kind) return [];
  const lib = PANEL_LIBRARY[kind];
  const prefix = kind === "CampaignBrief" ? "make the ads with compose_ad, then reply only" : FRAME_PANELS.has(kind) ? "look at the canvas with get_canvas, then reply only" : "reply only";
  const forbid = kind === "CampaignBrief" ? "prose" : FRAME_PANELS.has(kind) ? "prose, other tool calls" : "prose, tool calls";
  return [`For this turn ${prefix} with one bare OpenUI root call for the ${lib.libraryId} v${lib.version} library. No Markdown fences, ${forbid}, HTML, URLs, scripts or expressions. Use JSON string literals.`, RULE[kind]];
}

export class PanelStream {
  private source = "";
  private readonly made = new Set<string>();
  constructor(private readonly kind: PanelKind, private readonly publish: (event: Extract<ChatEvent, { type: "panel" }>, final: boolean) => void, private readonly fail: (code: "too_large" | "agent_error", message: string) => void) {}
  toolCall() { this.source = ""; }
  composed(frameId: string) { this.made.add(frameId); }
  delta(chunk: string) { this.replace(this.source + chunk); }
  replace(source: string, final = false) {
    if (source.length > GENUI_SOURCE_MAX) return this.fail("too_large", "The generated panel exceeded its size limit.");
    this.source = source;
    if (final && !new RegExp(`^\\s*root\\s*=\\s*${this.kind}\\s*\\(`).test(source)) return this.fail("agent_error", "The agent returned a different panel than requested.");
    if (!source.trim()) return;
    if (final && this.kind === "CampaignBrief" && readCampaignBrief(source)?.frameIds.some((id) => !this.made.has(id))) return this.fail("agent_error", "The campaign named an ad this run did not make.");
    if (this.kind === "CampaignBrief" && !final) return;
    this.publish({ type: "panel", ...PANEL_LIBRARY[this.kind], source }, final);
  }
  finish(answer: string) { this.replace(answer || this.source, true); }
}

const countUnit = (title: string, n: number, one: string) => ` ${JSON.stringify(title)}: ${n} ${n === 1 ? one : `${one}s`}`;
export function panelSummary(e: { libraryId: string; version: number; source: string }): string {
  const name = /^\s*root\s*=\s*([A-Z][A-Za-z0-9]{0,39})\s*\(/.exec(e.source)?.[1];
  if (!name) return "Panel";
  const is = (id: string, v: number) => e.libraryId === id && e.version === v;
  let line = `Panel ${name}`;
  const program = is(chatLibraryId, chatVersion) ? chatProgram(e.source, false) : null;
  if (program) {
    const args = JSON.parse(`[${program.slice(program.indexOf("(") + 1, -1)}]`) as [string | string[], string[]?];
    line += (Array.isArray(args[0]) ? ` items: ${args[0].join(", ")}` : ` ${JSON.stringify(args[0])}`) + (args[1]?.length ? `: ${args[1].join(", ")}` : "");
  }
  const sheet = is(adLibraryId, adVersion) ? readAdSheet(e.source) : null;
  if (sheet) line += ` ${JSON.stringify(sheet.headline)}: ${sheet.templates.join(", ")}`;
  const brief = is(campaignLibraryId, campaignVersion) ? readCampaignBrief(e.source) : null;
  if (brief) line += countUnit(brief.name, brief.frameIds.length, "ad");
  const flow = is(appLibraryId, appVersion) ? readFlowMap(e.source) : null;
  if (flow) line += countUnit(flow.title, flow.frameIds.length, "screen");
  const sb = is(storyboardLibraryId, storyboardVersion) ? readStoryboardPanel(e.source) : null;
  if (sb) line += countUnit(sb.props.title, sb.root === "BeatSheet" ? sb.props.shots.length : sb.root === "ShotStillPicker" ? 1 : sb.props.frameIds.length, "shot");
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}
