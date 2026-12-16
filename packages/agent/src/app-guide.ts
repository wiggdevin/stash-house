/**
 * The app guide (Spec 1F): what get_app_guide answers about Stash House itself. Data, not rules. Every statement names
 * the file it was checked against (`source`, repo-relative) and a string that file holds (`evidence`); the test
 * app-guide.test.ts fails when the string is gone, so a changed feature shows up as a failing guide line.
 */
import { AGENT_MODEL_REGISTRY, type AppGuideTopic } from "@stash/schema";

export interface GuideLine {
  text: string;
  source: string;
  evidence: string;
}

const EXT = "apps/extension";
const MODELS = AGENT_MODEL_REGISTRY.map((m) => m.label).join(", ");

export const APP_GUIDE: Record<AppGuideTopic, { title: string; lines: GuideLine[] }> = {
  "save-from-web": {
    title: "Saving from a website (Stash House Saver extension, Chrome)",
    lines: [
      { text: "Install the Stash House Saver Chrome extension (Chrome 121 or newer).", source: `${EXT}/manifest.json`, evidence: '"minimum_chrome_version": "121"' },
      { text: "Pair it once: click its toolbar button to open the side panel, enter the Stash House address under Pair with Stash House, then press Approve on the /connect-extension page of the app when it shows the same code.", source: `${EXT}/src/panel/panel.ts`, evidence: "Check that the Stash House page shows this code, then Approve there." },
      { text: "The /connect-extension page lists the pending codes with Approve and Deny, and the paired extensions with Revoke.", source: "apps/web/src/app/api/ext/pair/decide/route.ts", evidence: "Approve or Deny on /connect-extension" },
      { text: "Right-click an image, video, link or page and choose Stash image, Stash video or Stash page to Stash House.", source: `${EXT}/src/sw.ts`, evidence: 'title: "Stash image to Stash House"' },
      { text: "Side panel (toolbar button or Alt+Shift+S): Scan this page, pick the images and videos, choose a board, then Stash. Scan more scrolls a lazy page to load more.", source: `${EXT}/src/panel/panel.ts`, evidence: '"Scan this page"' },
      { text: "Capture a screenshot from the side panel: Visible, Full page or Region (drag on the page; Esc cancels). Alt+Shift+R starts a region capture.", source: `${EXT}/manifest.json`, evidence: '"capture-region": { "suggested_key": { "default": "Alt+Shift+R" }' },
      { text: "Optional hover button: turn on Hover button in the side panel, then hover an image or video of at least 48 px on an https page and click Stash.", source: `${EXT}/src/hover-logic.ts`, evidence: "export const HOVER_MIN = 48;" },
      { text: "The extension sends only the item you choose, its address, the page address and title; saves are marked rights not reviewed.", source: "apps/web/src/app/connect-extension/page.tsx", evidence: "Saves are marked “rights not reviewed”." },
    ],
  },
  "agent-connect": {
    title: "Using the library from Claude Code, Codex or another agent (Agent Connect)",
    lines: [
      { text: "Open Connect your own agent (the cable button in the chat header) or the /connect-agents page. It shows only when this server has Agent Connect on.", source: "apps/web/src/agent-ui/ChatPanel.tsx", evidence: 'aria-label="Connect your own agent"' },
      { text: "Pick Existing agent · MCP (Claude Code, Codex, Antigravity or Grok), In-app chat · Companion (an approved chat on your computer), or Observer · read only.", source: "apps/web/src/agent-ui/AgentConnections.tsx", evidence: 'mcp:["Existing agent · MCP","Connect Claude Code, Codex, Antigravity or Grok."]' },
      { text: "Name the connection, choose Library only (read-only) or a Canvas ID, then Create connection. The token is shown once and expires after 24 hours.", source: "apps/web/src/app/connect-agents/page.tsx", evidence: "expire after 24 hours" },
      { text: "Set STASH_CONNECT_TOKEN in the agent's environment and add the HTTP MCP endpoint /api/agent/connect/mcp to its config (.mcp.json for Claude Code, config.toml for Codex and Grok Build); the page shows each config. Never paste the token into chat or a shell argument.", source: "apps/web/src/agent-ui/AgentConnections.tsx", evidence: "Set STASH_CONNECT_TOKEN in your Claude Code, Codex or Grok client environment." },
      { text: "A connected agent edits only what its own pairing made; spending and deleting are withheld.", source: "packages/agent/src/connect-guide.ts", evidence: "Connect edits only objects this pairing made." },
    ],
  },
  "chat-models": {
    title: "Chat models",
    lines: [
      { text: `The chat can run on ${MODELS}; pick one in the Model menu of the chat. Each runs on its own CLI login, so a model whose CLI is not signed in is unavailable.`, source: "packages/schema/src/agent.ts", evidence: "export const AGENT_MODEL_REGISTRY = [" },
      { text: "Switching to a model of another provider starts a fresh session that gets a recap of the last 10 turns; staying with the same provider resumes the session.", source: "apps/web/src/agent-server/runner.ts", evidence: "const RECAP_TURNS = 10;" },
    ],
  },
  "parallel-runs": {
    title: "Parallel runs",
    lines: [
      { text: "One run works in a scope (the library, or one canvas) at a time. A message sent while it works is refused with \"the agent is already working in this scope\"; it is not queued. Stop the run or let it finish, then send the message again.", source: "apps/web/src/agent-server/fence.ts", evidence: 'BUSY_MESSAGE = "the agent is already working in this scope"' },
      { text: "Exception: select exactly one unlocked ad or motion frame and turn Parallel on. Up to two such runs work on two frames of one canvas at once, each changing only text and style on its frame.", source: "apps/web/src/agent-server/fence.ts", evidence: "export const FENCED_RUNS_MAX = 2;" },
      { text: "Parallel runs are not available with Google sign-in, nor in the library.", source: "apps/web/src/agent-server/fence.ts", evidence: '"parallel runs are not available in this mode"' },
    ],
  },
  "design-loop": {
    title: "Design loop",
    lines: [
      { text: "A design loop runs two or three chat models as seats on one canvas, from one brief, for up to three rounds. Each seat builds its own site frame.", source: "packages/schema/src/loop.ts", evidence: "export const LOOP_SEATS_MAX = 3;" },
      { text: "From round two each seat reads another seat's site and revises its own. The Design loop notes card records each seat's note and which site it read.", source: "apps/web/src/agent-server/loop.ts", evidence: 'title: "Design loop notes"' },
      { text: "Start it on a canvas from the canvas dock. It is not available with Google sign-in.", source: "apps/web/src/agent-server/loop.ts", evidence: '"a design loop is not available in this mode"' },
      { text: "While it runs, a chat on that canvas is refused with \"A design loop is running on this canvas.\"", source: "packages/schema/src/loop.ts", evidence: 'LOOP_BUSY_MESSAGE = "A design loop is running on this canvas."' },
    ],
  },
  "chat-history": {
    title: "Chat history",
    lines: [
      { text: "Chats are kept per user and per scope (the library, or each canvas), newest first.", source: "packages/data/src/agent-store.ts", evidence: "WHERE workspace_id = :workspace AND user_id = :actor AND scope = ? ORDER BY updated_at DESC" },
      { text: "The Chat history button in the chat header lists them.", source: "apps/web/src/agent-ui/ChatPanel.tsx", evidence: '"Chat history"' },
      { text: "From that list a chat can be reopened, renamed or deleted (deleting asks once more). New chat starts an empty thread.", source: "apps/web/src/agent-ui/ConversationList.tsx", evidence: 'data-testid="agent-conversation-delete"' },
      { text: "The agent can read the user's own other chats on the same canvas with get_canvas_history (requests, clipped, and what each built).", source: "packages/agent/src/tools.ts", evidence: "async get_canvas_history(ctx, input)" },
    ],
  },
  "site-sizes": {
    title: "Site preview sizes",
    lines: [
      { text: "Site frames come in Desktop 1440 (1440 × 900), Tablet 820 (820 × 1180) and Phone 390 (390 × 844).", source: "packages/schema/src/maker/makes.ts", evidence: '{ id: "site-tablet", makeType: "site", label: "Tablet 820", width: 820, height: 1180 }' },
      { text: "A site the chat builds with no frame given gets a new Desktop 1440 frame.", source: "packages/agent/src/maker/site.ts", evidence: 'const PRESET = "site-desktop";' },
      { text: "A site built into an existing site frame (one the chat made or the user selected) keeps that frame and its size.", source: "packages/agent/src/maker/site.ts", evidence: "return { id: frame.id, makeId: frame.makeId, created: false };" },
      { text: "view_frame renders a site frame at the frame's own width.", source: "apps/web/src/agent-server/view.ts", evidence: "const width = siteView?.width ?? sheet?.width ?? Math.round(snap.frame.width);" },
      { text: "Its site option can render the site at width 1440 or 390 instead, with a scroll position.", source: "packages/schema/src/maker/site.ts", evidence: "width: z.union([z.literal(1440), z.literal(390)]).optional()," },
    ],
  },
};

/** No topic: the topic list. A topic: its statements, text only. */
export function appGuide(topic?: AppGuideTopic): object {
  if (!topic) return { topics: Object.entries(APP_GUIDE).map(([id, t]) => ({ topic: id, title: t.title })) };
  const t = APP_GUIDE[topic];
  return { topic, title: t.title, steps: t.lines.map((l) => l.text) };
}
