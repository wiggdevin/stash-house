import { GENUI_SOURCE_MAX, type ChatEvent, type ChatRequest } from "@stash/schema";
import { adLibraryId, adVersion, readAdSheet } from "@/genui/lib/ad/source";
import { appLibraryId, appVersion, readFlowMap } from "@/genui/lib/app/source";
import { campaignLibraryId, campaignVersion, readCampaignBrief } from "@/genui/lib/campaign/source";
import { chatLibraryId, chatProgram, chatVersion } from "@/genui/lib/chat/source";
import { motionLibraryId, motionVersion } from "@/genui/lib/motion/source";
import { readStoryboardPanel, storyboardLibraryId, storyboardVersion } from "@/genui/lib/storyboard/source";

/** CampaignBrief is the campaign library (canvas scope: ads first); CampaignBriefForm is the chat form elsewhere. */
export type PanelKind =
  | "Palette"
  | "CampaignBrief"
  | "CampaignBriefForm"
  | "ItemGrid"
  | "AdContactSheet"
  | "FlowMap"
  | "MotionAudition"
  | "StoryboardStrip"
  | "BeatSheet"
  | "CoverageFlags"
  | "ShotStillPicker";

/** Panels that name frames already on the canvas (W3): read-only turns that may only look at the canvas. */
const FRAME_PANELS: ReadonlySet<PanelKind> = new Set(["FlowMap", "MotionAudition", "StoryboardStrip", "CoverageFlags", "ShotStillPicker"]);

/** The user message alone opts into a proposal. Library titles and context never select this mode. */
export function panelKind(req: ChatRequest): PanelKind | null {
  const message = req.message.trim();
  if (/^(?:campaign brief:|apply\b|explain\b|what is\b)/i.test(message)) return null;
  // Answer first (dock intent decision 3): a question, or a request for a prompt, options or advice, gets a chat answer.
  // A message ending in "?" is a question unless it is a polite command: can/could you + a verb, with no "or" or
  // "should" (Neon review WARN 6).
  const polite = /^(?:please\s+)?(?:can|could)\s+you\s+(?:please\s+)?[a-z]/i.test(message) && !/\b(?:or|should)\b/i.test(message);
  if (/\?\s*$/.test(message) && !polite) return null;
  const asks = "how|what|why|which|would|should|is there|are there|do you|(?:is|are|do|does|did|can|could|will|shall)\\s+(?:it|this|that|we|i|they)";
  if (new RegExp(`^(?:${asks})\\b|[,;:]\\s*(?:${asks})\\b`, "i").test(message)) return null;
  if (/\bprompts?\b|\boptions\b|\badvice\b/i.test(message)) return null;
  if (/\b(?:make|create|plan|start|build|rebuild)\s+(?:(?:me|us)\s+)?(?:a\s+|an\s+|the\s+)?(?:[\w-]+\s+){0,2}campaign\b/i.test(message)) return req.scope.type === "canvas" ? "CampaignBrief" : "CampaignBriefForm";
  if (/^(?:(?:please|can you|could you)\s+)*(?:(?:suggest|show|give|recommend|design|create|make|build|rebuild|generate|propose|choose|pick|find)\b[^.!?]{0,100}\b|(?:a |an )?)palette\b/i.test(message)) return "Palette";
  if (/\b(?:ad\s+contact\s+sheet|(?:compare|show|try|suggest)\b[^.!?]{0,40}\bad\s+layouts?)\b/i.test(message)) return "AdContactSheet";
  if (/^(?:(?:please|can you|could you)\s+)*(?:show|find|pull|gather)\b[^.!?]{0,100}\bas (?:a )?grid\b/i.test(message)) return "ItemGrid";
  // Canvas only, and never a request to make screens or animate: a panel turn has only get_canvas (W3 c, j).
  if (req.scope.type === "canvas" && /^(?:(?:please|can you|could you)\s+)*(?:show|open|draw)\b[^.!?]{0,40}\bflow\s*map\b/i.test(message)) return "FlowMap";
  if (req.scope.type === "canvas" && /^(?:(?:please|can you|could you)\s+)*(?:audition|preview|compare|show|suggest)\b[^.!?]{0,40}\bmotion\s+presets?\b/i.test(message)) return "MotionAudition";
  // Storyboard panels (W3 h): canvas only, never "make a storyboard" (that turn runs make_storyboard).
  if (req.scope.type === "canvas" && /^(?:(?:please|can you|could you)\s+)*(?:show|open)\b[^.!?]{0,40}\bstoryboard\s+strip\b/i.test(message)) return "StoryboardStrip";
  if (req.scope.type === "canvas" && /^(?:(?:please|can you|could you)\s+)*(?:propose|plan|draft|write|outline|suggest|give)\b[^.!?]{0,40}\bbeat\s*sheet\b/i.test(message)) return "BeatSheet";
  if (req.scope.type === "canvas" && /^(?:(?:please|can you|could you)\s+)*(?:check|show|flag|review)\b[^.!?]{0,40}\b(?:shot\s+)?coverage\b/i.test(message)) return "CoverageFlags";
  if (req.scope.type === "canvas" && /^(?:(?:please|can you|could you)\s+)*(?:pick|choose)\b[^.!?]{0,40}\bstill\b/i.test(message)) return "ShotStillPicker";
  return null;
}

/** The library each kind is written in (slice 2x). */
const PANEL_LIBRARY: Record<PanelKind, { libraryId: string; version: number }> = {
  Palette: { libraryId: chatLibraryId, version: chatVersion },
  CampaignBriefForm: { libraryId: chatLibraryId, version: chatVersion },
  ItemGrid: { libraryId: chatLibraryId, version: chatVersion },
  AdContactSheet: { libraryId: adLibraryId, version: adVersion },
  CampaignBrief: { libraryId: campaignLibraryId, version: campaignVersion },
  FlowMap: { libraryId: appLibraryId, version: appVersion },
  MotionAudition: { libraryId: motionLibraryId, version: motionVersion },
  StoryboardStrip: { libraryId: storyboardLibraryId, version: storyboardVersion },
  BeatSheet: { libraryId: storyboardLibraryId, version: storyboardVersion },
  CoverageFlags: { libraryId: storyboardLibraryId, version: storyboardVersion },
  ShotStillPicker: { libraryId: storyboardLibraryId, version: storyboardVersion },
};

/** The stash tools a panel turn may call: read tools, and compose_ad for a campaign (it makes the ads it names). */
export function panelTools(kind: PanelKind): ("search_library" | "get_item" | "get_canvas" | "compose_ad")[] {
  if (FRAME_PANELS.has(kind)) return ["get_canvas"];
  return kind === "CampaignBrief" ? ["search_library", "get_item", "get_canvas", "compose_ad"] : ["search_library", "get_item"];
}

const RULE: Record<PanelKind, string> = {
  Palette: 'Use exactly root = Palette("Short palette name", ["#112233", "#AABBCC"]). Choose 2–8 six-digit hex colours for this request. The person applies them.',
  CampaignBrief:
    'First call compose_ad once per format the user asked for (ad-square, ad-portrait, ad-story, ad-link, ad-wide; ad-square and ad-story when he names none), each with the same headline, subline and cta. Then reply with exactly root = CampaignBrief("Campaign name", ["frameId", ...], "Headline", "Subline", "CTA"), listing the frameId each compose_ad returned, in call order. Never invent a frame id.',
  CampaignBriefForm: 'Use exactly root = CampaignBriefForm("Short campaign title"). The person fills in the objective and audience.',
  ItemGrid: 'Use exactly root = ItemGrid(["itemId", ...]) with 1–24 item ids you found with search_library or get_item. Never invent an id.',
  AdContactSheet: 'Use exactly root = AdContactSheet("Short headline", ["overlay", "split", "poster"]). Pick three different layouts from "overlay", "split", "poster" and "inset". The person picks one for the selected ad frame.',
  FlowMap:
    'Call get_canvas, then use exactly root = FlowMap("Short flow name", ["frameId", ...]) listing the app-screen frames of one flow in page order (1–24). Never invent a frame id.',
  MotionAudition:
    'Call get_canvas, then use exactly root = MotionAudition("frameId") naming one motion frame: the selected one, else the motion frame the user names. Never invent a frame id.',
  StoryboardStrip:
    'Call get_canvas, then use exactly root = StoryboardStrip("Short board name", ["frameId", ...]) listing the storyboard shot frames of one board in page order (1–24). Never invent a frame id.',
  BeatSheet:
    'Use exactly root = BeatSheet("Short title", "sb-wide", [{"caption": "What happens", "shotType": "wide", "shotCamera": "static", "durationS": 2}, ...]) with 1–24 shots, total under 60 s. presetId is one of "sb-wide", "sb-scope", "sb-vertical", "sb-square"; shotType one of "wide", "medium", "close", "insert", "ots", "pov"; shotCamera one of "static", "pan", "tilt", "push-in", "pull-out", "handheld"; durationS 0.5–15. No itemId or text keys. The person presses Make storyboard.',
  CoverageFlags:
    'Call get_canvas, then use exactly root = CoverageFlags("Short title", ["frameId", ...]) listing the storyboard shot frames of one board in page order (1–24). Never invent a frame id.',
  ShotStillPicker:
    'Call get_canvas, then use exactly root = ShotStillPicker("Short title", "frameId") naming one storyboard shot frame: the selected one, else the shot the user names. Never invent a frame id.',
};

export function panelRules(req: ChatRequest): string[] {
  const kind = panelKind(req);
  if (!kind) return [];
  const lib = PANEL_LIBRARY[kind];
  return [
    kind === "CampaignBrief"
      ? `For this turn make the ads with compose_ad, then reply only with one bare OpenUI root call for the ${lib.libraryId} v${lib.version} library. No Markdown fences, prose, HTML, URLs, scripts or expressions. Use JSON string literals.`
      : FRAME_PANELS.has(kind)
        ? `For this turn look at the canvas with get_canvas, then reply only with one bare OpenUI root call for the ${lib.libraryId} v${lib.version} library. No Markdown fences, prose, other tool calls, HTML, URLs, scripts or expressions. Use JSON string literals.`
        : `For this turn reply only with one bare OpenUI root call for the ${lib.libraryId} v${lib.version} library. No Markdown fences, prose, tool calls, HTML, URLs, scripts or expressions. Use JSON string literals.`,
    RULE[kind],
  ];
}

/** Only successful completion commits a snapshot. A cancelled run leaves no panel to replay. */
export class PanelStream {
  private source = "";
  /** Frames this run's successful compose_ad calls made: the only frames a CampaignBrief may name (review 2z W7). */
  private readonly made = new Set<string>();

  constructor(
    private readonly kind: PanelKind,
    private readonly publish: (event: Extract<ChatEvent, { type: "panel" }>, final: boolean) => void,
    private readonly fail: (code: "too_large" | "agent_error", message: string) => void,
  ) {}

  /** A tool call ends an assistant message: text before it is not the panel (a campaign turn composes ads first). */
  toolCall() {
    this.source = "";
  }

  /** A compose_ad call of this run succeeded and made `frameId`. */
  composed(frameId: string) {
    this.made.add(frameId);
  }

  delta(chunk: string) {
    this.replace(this.source + chunk);
  }

  replace(source: string, final = false) {
    if (source.length > GENUI_SOURCE_MAX) return this.fail("too_large", "The generated panel exceeded its size limit.");
    this.source = source;
    if (final && !new RegExp(`^\\s*root\\s*=\\s*${this.kind}\\s*\\(`).test(source)) {
      return this.fail("agent_error", "The agent returned a different panel than requested.");
    }
    if (!source.trim()) return;
    if (final && this.kind === "CampaignBrief") {
      // An agent-written brief binds only the ads its own run made, never other ad frames on the canvas.
      const brief = readCampaignBrief(source);
      if (brief && brief.frameIds.some((id) => !this.made.has(id))) return this.fail("agent_error", "The campaign named an ad this run did not make.");
    }
    // A campaign brief follows tool calls and is written whole: only the final source is a panel.
    if (this.kind === "CampaignBrief" && !final) return;
    this.publish({ type: "panel", ...PANEL_LIBRARY[this.kind], source }, final);
  }

  finish(answer: string) {
    this.replace(answer || this.source, true);
  }
}

/** Longest panel summary the recap carries. */
export const PANEL_SUMMARY_MAX = 300;

/**
 * One line that says what a stored panel showed, for the next turn's recap (review 1z W9). A panel turn stores no
 * text, so without this the next turn could not see the palette it had just proposed. Only checked parts are used:
 * the root component name, and for the chat library its validated title and swatch hexes; never raw source text.
 * The recap goes inside the untrusted block like every other earlier turn.
 */
export function panelSummary(e: { libraryId: string; version: number; source: string }): string {
  const name = /^\s*root\s*=\s*([A-Z][A-Za-z0-9]{0,39})\s*\(/.exec(e.source)?.[1];
  if (!name) return "Panel";
  let line = `Panel ${name}`;
  const program = e.libraryId === chatLibraryId && e.version === chatVersion ? chatProgram(e.source, false) : null;
  if (program) {
    const args = JSON.parse(`[${program.slice(program.indexOf("(") + 1, -1)}]`) as [string | string[], string[]?];
    line += Array.isArray(args[0]) ? ` items: ${args[0].join(", ")}` : ` ${JSON.stringify(args[0])}`;
    if (args[1]?.length) line += `: ${args[1].join(", ")}`;
  }
  const sheet = e.libraryId === adLibraryId && e.version === adVersion ? readAdSheet(e.source) : null;
  if (sheet) line += ` ${JSON.stringify(sheet.headline)}: ${sheet.templates.join(", ")}`;
  const brief = e.libraryId === campaignLibraryId && e.version === campaignVersion ? readCampaignBrief(e.source) : null;
  if (brief) line += ` ${JSON.stringify(brief.name)}: ${brief.frameIds.length} ${brief.frameIds.length === 1 ? "ad" : "ads"}`;
  const flow = e.libraryId === appLibraryId && e.version === appVersion ? readFlowMap(e.source) : null;
  if (flow) line += ` ${JSON.stringify(flow.title)}: ${flow.frameIds.length} ${flow.frameIds.length === 1 ? "screen" : "screens"}`;
  const sb = e.libraryId === storyboardLibraryId && e.version === storyboardVersion ? readStoryboardPanel(e.source) : null;
  if (sb) {
    const n = sb.root === "BeatSheet" ? sb.props.shots.length : sb.root === "ShotStillPicker" ? 1 : sb.props.frameIds.length;
    line += ` ${JSON.stringify(sb.props.title)}: ${n} ${n === 1 ? "shot" : "shots"}`;
  }
  return line.length > PANEL_SUMMARY_MAX ? `${line.slice(0, PANEL_SUMMARY_MAX - 1)}…` : line;
}
