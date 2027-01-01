import { AGENT_MODEL_REGISTRY, BATCH_SAVES_MAX, GEN_MAX_SOURCES, type AppGuideTopic } from "@stash/schema";

interface GuideLine { text: string; source: string; evidence: string }

const EXT = "apps/extension";
const MODELS = AGENT_MODEL_REGISTRY.map((m) => m.label).join(", ");

export const APP_GUIDE: Record<AppGuideTopic, { title: string; lines: GuideLine[] }> = {
  "save-from-web": {
    title: "Saving from a website (Stash House Saver extension, Chrome)",
    lines: [
      { text: "Install the Stash House Saver Chrome extension (Chrome 121 or newer).", source: `${EXT}/manifest.json`, evidence: '"minimum_chrome_version": "121"' },
      { text: "Pair it once: click its toolbar button to open the side panel, enter the Stash House address under Pair with Stash House, then press Approve on the /connect-extension page of the app when it shows the same code.", source: `${EXT}/src/panel/panel.ts`, evidence: "Check that the Stash House page shows this code, then Approve there." },
      { text: "The /connect-extension page lists the pending codes with Approve and Deny, and the paired extensions with Revoke.", source: "apps/web/src/app/api/ext/pair/decide/route.ts", evidence: 'pairDecideRoute(path, "extension"' },
      { text: "Right-click an image, video, link or page and choose Stash image, Stash video or Stash page to Stash House.", source: `${EXT}/src/sw.ts`, evidence: 'title: "Stash image to Stash House"' },
      { text: "Side panel (toolbar button or Alt+Shift+S): Scan this page, pick the images and videos, choose a board, then Stash. Scan more scrolls a lazy page to load more.", source: `${EXT}/src/panel/panel.ts`, evidence: '"Scan this page"' },
      { text: "Capture a screenshot from the side panel: Visible, Full page or Region (drag on the page; Esc cancels). Alt+Shift+R starts a region capture.", source: `${EXT}/manifest.json`, evidence: '"capture-region": { "suggested_key": { "default": "Alt+Shift+R" }' },
      { text: "Optional hover button: turn on Hover button in the side panel, then hover an image or video of at least 48 px on an https page and click Stash.", source: `${EXT}/src/hover-logic.ts`, evidence: "export const HOVER_MIN = 48;" },
      { text: "The extension sends only the item you choose, its address, the page address and title; saves are marked rights not reviewed.", source: "apps/web/src/app/(library)/(browse)/connect-extension/page.tsx", evidence: "Saves are marked “rights not reviewed”." },
    ],
  },
  "agent-connect": {
    title: "Using the library from Claude Code, Codex or another agent (Agent Connect)",
    lines: [
      { text: "Open More in the chat header, then Connect your own agent, or go to /connect-agents. It shows only when this server has Agent Connect on.", source: "apps/web/src/agent-ui/ChatPanel.tsx", evidence: 'aria-label="Connect your own agent"' },
      { text: "Pick Existing agent (Claude Code, Codex, Antigravity or Grok over MCP), In-app chat (an approved chat on your computer with the companion), or Observer (read only).", source: "apps/web/src/agent-ui/AgentConnections.tsx", evidence: 'mcp: ["Existing agent", "Connect Claude Code, Codex, Antigravity or Grok over MCP."]' },
      { text: "Name the connection, choose Library only (read-only) or a Canvas ID, then Create connection. The token is shown once and expires after 24 hours.", source: "apps/web/src/app/(library)/(browse)/connect-agents/page.tsx", evidence: "expire after 24 hours" },
      { text: "Set STASH_CONNECT_TOKEN in the agent's environment and add the HTTP MCP endpoint /api/agent/connect/mcp to its config (.mcp.json for Claude Code, config.toml for Codex and Grok Build); open a client's name on the page for its config. Never paste the token into chat or a shell argument.", source: "apps/web/src/agent-ui/AgentConnections.tsx", evidence: "Set STASH_CONNECT_TOKEN in your Claude Code, Codex or Grok client environment." },
      { text: "A connected agent edits only what its own pairing made; spending and deleting are withheld.", source: "packages/agent/src/connect-guide.ts", evidence: "Connect edits only objects this pairing made." },
    ],
  },
  "chat-models": {
    title: "Chat models",
    lines: [
      { text: `The chat can run on ${MODELS}; pick one in the Model menu of the chat. Each runs on its own CLI login, so a model whose CLI is not signed in is unavailable.`, source: "packages/schema/src/agent.ts", evidence: "export const AGENT_MODEL_REGISTRY = [" },
      { text: "Switching to a model of another provider starts a fresh session that gets a recap of the last 10 turns; staying with the same provider resumes the session.", source: "apps/web/src/agent-server/runner.ts", evidence: "RECAP_TURNS = 10," },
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
      { text: "Chats are kept per user and per scope (the library, or each canvas), newest first.", source: "packages/data/src/agent-store.ts", evidence: "AND scope = ? ORDER BY updated_at DESC" },
      { text: "Press the chat title to open Chat history.", source: "apps/web/src/agent-ui/ChatPanel.tsx", evidence: 'data-testid="agent-thread-title"' },
      { text: "From that list a chat can be reopened, renamed or deleted (deleting asks once more). New chat starts an empty thread.", source: "apps/web/src/agent-ui/ConversationList.tsx", evidence: 'data-testid="agent-conversation-delete"' },
      { text: "The agent can read the user's own other chats on the same canvas with get_canvas_history (requests, clipped, and what each built).", source: "packages/agent/src/tools.ts", evidence: "async get_canvas_history(ctx, input)" },
    ],
  },
  "site-sizes": {
    title: "Site preview sizes",
    lines: [
      { text: "Site frames come in Desktop 1440 (1440 × 900), Tablet 820 (820 × 1180), Phone 390 (390 × 844) and iPhone app 390 (390 × 844).", source: "packages/schema/src/maker/makes.ts", evidence: '{ id: "site-tablet", makeType: "site", label: "Tablet 820", width: 820, height: 1180 }' },
      { text: "A site the chat builds with no frame given gets a new Desktop 1440 frame.", source: "packages/agent/src/maker/site.ts", evidence: 'const PRESET = "site-desktop";' },
      { text: "A site built into an existing site frame (one the chat made or the user selected) keeps that frame and its size. A phone app turns it into an iPhone frame.", source: "packages/agent/src/maker/site.ts", evidence: "return { id: frame.id, makeId: frame.makeId, created: false };" },
      { text: "view_frame renders a site frame at the frame's own width.", source: "apps/web/src/agent-server/view.ts", evidence: "const width = siteView?.width ?? sheet?.width ?? Math.round(snap.frame.width);" },
      { text: "Its site option can render the site at width 1440 or 390 instead, with a scroll position.", source: "packages/schema/src/maker/site.ts", evidence: "width: z.union([z.literal(1440), z.literal(390)]).optional()," },
    ],
  },
  widgets: {
    title: "Interactive widgets & components",
    lines: [
      { text: "Interactive widgets are stored as versioned component artifacts (declarative, html or react) in ComponentStore and managed via list_components, get_component, create_component and update_component.", source: "packages/schema/src/workspace-agent.ts", evidence: 'export const ComponentRuntimeSchema = z.enum(["declarative", "html", "react"]);' },
      { text: "Component code is capped at 200,000 characters and CSS at 100,000 characters, persisted via /api/components.", source: "packages/schema/src/workspace-agent.ts", evidence: "export const COMPONENT_CODE_MAX = 200_000;" },
      { text: "Pin a widget onto a canvas with pinToCanvas: true or manage_live_panel, which creates a live-panel node whose state and props can be updated live.", source: "packages/agent/src/workspace-tools.ts", evidence: "async manage_live_panel(ctx, input)" },
      { text: "Motion rebuilds a video as an editable component. Open Motion in the navigation and add a video, or choose Recreate motion in a video item's More menu. video_to_component gives the link for an item.", source: "apps/web/src/library/ItemDetail.tsx", evidence: "Recreate motion</Link>" },
    ],
  },
  "toolbar-chrome": {
    title: "Declarative toolbar chrome",
    lines: [
      { text: "Canvas toolbar tools are stored per scope (default or canvas:<id>) in ChromeStore via /api/chrome.", source: "packages/data/src/chrome-store.ts", evidence: 'get(scopeKey = "default"): CanvasChromeConfig | null' },
      { text: "Each tool places an item in rail, more, tray or sidebar and triggers a builtin, macro, widget or prompt action.", source: "packages/schema/src/workspace-agent.ts", evidence: 'export const CanvasToolPlacementSchema = z.enum(["rail", "more", "tray", "sidebar"]);' },
      { text: "Use manage_chrome to inspect, upsert_tool, remove_tool, reorder_tools or reset toolbar configs; from library scope it edits the default toolbar unless canvasId or scope is given.", source: "packages/agent/src/workspace-tools.ts", evidence: "async manage_chrome(ctx, input)" },
    ],
  },
  "web-research": {
    title: "Web research & asset saving",
    lines: [
      { text: "research_web searches web sources or inspects a URL via /api/agent/research; pass query, url or both.", source: "apps/web/src/app/api/agent/research/route.ts", evidence: 'const path = "/api/agent/research";' },
      { text: "collect_inspiration reads design galleries for a brief and gathers references at /inspiration/<id>, where the person reviews them and saves the ones they want.", source: "packages/agent/src/workspace-tools.ts", evidence: "async collect_inspiration(ctx, input)" },
      { text: "On the collection page, turn on Closest to your saves beside the source filters to see similar pictures first. Turn it off to restore collected order.", source: "apps/web/src/inspiration/Collection.tsx", evidence: "Closest to your saves" },
      { text: "Outbound fetches block localhost, link-local, metadata and private IPv4/IPv6 addresses and follow at most 3 redirects.", source: "apps/web/src/agent-server/research.ts", evidence: "const MAX_REDIRECTS = 3;" },
      { text: "save_web_asset downloads or saves a URL into the user library (optionally onto a board and placed on a canvas).", source: "packages/agent/src/workspace-tools.ts", evidence: "async save_web_asset(ctx, input)" },
    ],
  },
  "undo-receipts": {
    title: "Undo & action receipts",
    lines: [
      { text: "Agent mutations record receipts (with runId, scope, summary and changes) and soft-deleted trash entries in ReceiptStore.", source: "packages/data/src/receipts-store.ts", evidence: "export class ReceiptStore {" },
      {
        text: "Call undo_run with no arguments (the latest earlier reply that can be undone) or with a receiptId or "
          + "runId: it reverts recorded changes via /api/agent/undo, including canvas text, style, move, resize and "
          + "added layers. Changed store rows may refuse the undo; changed canvas edits may be kept as partial.",
        source: "apps/web/src/app/api/agent/undo/route.ts",
        evidence: 'const path = "/api/agent/undo";',
      },
      { text: "When given a runId, undo_run queries /agent/undo?runId=... directly to find the undoable receipt for that run.", source: "packages/agent/src/workspace-tools.ts", evidence: "async undo_run(ctx, input)" },
    ],
  },
  "ui-follow": {
    title: "Live UI commands & follow mode",
    lines: [
      { text: "ui_command dispatches live browser actions (navigate, apply_filters, select_items, open_item, close_modal, focus_nodes, set_viewport, open_inspector, activate_action, interact_preview) and waits up to 15 seconds for browser acknowledgement.", source: "apps/web/src/agent-server/client-bridge.ts", evidence: "const DEFAULT_TIMEOUT_MS = 15_000;" },
      { text: "In the chat header, open More for Follow agent. This toggle (stored under stash:agent:follow, on by default) controls whether navigate commands move the open browser tab; when off, navigate returns skipped: true.", source: "apps/web/src/agent-ui/client-bridge-ui.tsx", evidence: 'const FOLLOW_KEY = "stash:agent:follow";' },
      { text: "Only internal workspace paths starting with / are allowed for navigate commands; external URLs are rejected.", source: "apps/web/src/agent-ui/client-bridge-ui.tsx", evidence: '"Only in-app paths are allowed"' },
    ],
  },
  "chat-controls": {
    title: "Chat header controls: Autonomous mode, Follow agent, New chat, Chat history",
    lines: [
      { text: "The header shows the chat title, New chat, Pin, Collapse chat and More. Open More for Follow agent and Autonomous mode. A dot on More means Autonomous mode is on.", source: "apps/web/src/agent-ui/ChatPanel.tsx", evidence: 'data-testid="agent-thread-title"' },
      { text: "Press the title (Switch chat) to open Chat history. Press it again for Back to chat.", source: "apps/web/src/agent-ui/ChatPanel.tsx", evidence: '"Switch chat"' },
      { text: "Follow agent, on or off: on lets the agent's navigation move this browser tab; off keeps the tab where it is. It does not stop other commands the user asks for.", source: "apps/web/src/agent-ui/client-bridge-ui.tsx", evidence: 'const FOLLOW_KEY = "stash:agent:follow";' },
      { text: "Autonomous mode, on: on a canvas the agent may edit, lock, unlock and remove any node, also ones the user made and did not select. A locked node must be unlocked before it can be edited or removed.", source: "packages/doc/src/agent-ops.ts", evidence: "if (autonomous) return null;" },
      { text: "Autonomous mode, off: on a canvas the agent edits only nodes it made and nodes the user selected. In a frame the user selected, it can also move, resize, restyle and reword unlocked layers, but not in a built site frame, a hidden frame or a locked frame, and not with Google sign-in. It removes only nodes it made. Select a node to let the agent change it.", source: "packages/doc/src/agent-ops.ts", evidence: "was not made by this agent and is not selected" },
      { text: "Autonomous mode changes only those canvas edits. Work on boards, saves and library items is the same with it on or off.", source: "packages/doc/src/agent-ops.ts", evidence: "const owned = ownerAutonomy ||" },
      { text: "Autonomous mode is on until the user turns it off, and the choice is remembered in this browser. A change counts from the next message sent in the chat. Work started from the site planner does not use this setting.", source: "apps/web/src/agent-ui/store.ts", evidence: 'return stored === null ? true : stored !== "0"' },
      { text: "Autonomous mode never buys pictures: a paid picture always needs the user's Run click on its estimate card, on or off.", source: "apps/web/src/agent-server/runner.ts", evidence: "You never start an image generation yourself." },
      { text: "The Autonomous mode row is missing when the app runs with Google sign-in; the agent then works as if it is off. Parallel runs and design loop seats also work as if it is off.", source: "apps/web/src/agent-server/runner.ts", evidence: "const autonomous = !google && !seat && !fence" },
      { text: "New chat starts an empty chat and stops an ordinary reply that is still running. Parallel runs that have already started keep going in the background; stop one with its own Stop button. The old chat is kept and stays in Chat history. This is what clearing the chat means.", source: "apps/web/src/agent-ui/store.ts", evidence: 'thread: "new", op:' },
      { text: "The agent can start a new chat when the user asks (ui_command activate_action with actionId chat:new). It starts when the reply has finished; if the reply is stopped or fails, or the app does not confirm the request, the chat stays as it is. It is not available with Google sign-in or in a parallel run.", source: "apps/web/src/agent-ui/store.ts", evidence: 'export const NEW_CHAT_ACTION = "chat:new";' },
      { text: "Only the user can delete a chat: open Chat history, press the delete button on its row, then confirm with Delete. The messages are gone for good; canvas items stay.", source: "apps/web/src/agent-ui/ConversationList.tsx", evidence: "Delete this chat and its messages? Canvas items stay." },
      { text: "When enabled, More includes Connect your own agent to pair an outside agent.", source: "apps/web/src/agent-ui/ChatPanel.tsx", evidence: 'aria-label="Connect your own agent"' },
      { text: "The library remembers a desktop side or bottom pin in this browser across reloads. Unpin to forget it.", source: "apps/web/src/agent-ui/dock/DockShell.tsx", evidence: "localStorage.setItem(PIN_KEY, edge)" },
      { text: "Pin to the side keeps chat beside the page. Choose Pin to the bottom in More to dock below it. On phones, only Pin to the bottom is available. Unpin from the side or Unpin from the bottom returns to floating chat. Collapse chat keeps your messages and restores the pin when you reopen the thread. Escape steps back in floating chat.", source: "apps/web/src/agent-ui/ChatPanel.tsx", evidence: '"Pin to the side"' },
    ],
  },
  "selecting": {
    title: "Selecting items in the library and on boards",
    lines: [
      { text: "Search or ask sits at the bottom of library pages. When chat is off, the box says Search. Press / or Command-K or Ctrl-K to focus it. Typing refines results only on the search page. Enter searches by default. Use the arrows to choose a row. With chat available, choose Ask or press Command-Enter or Ctrl-Enter to ask. Opening chat keeps unsent text and leaves the current search out of the message. With the chat header open, Enter sends a message. Escape keeps the draft.", source: "apps/web/src/library/SearchBar.tsx", evidence: 'mode.agent ? "Search or ask" : "Search"' },
      { text: "For a colour search enter #rgb, #rrggbb or six hex digits including a number. Enter chooses Colour first. Words like decade and facade stay text.", source: "apps/web/src/library/SearchIcon.tsx", evidence: 'NearColorSchema.safeParse(expanded)' },
      { text: "On phones, open Grid modes in the top bar to choose Filters, Colour or View. Boards offer Colour and View. Choose the active mode again to close the line.", source: "apps/web/src/library/Tray.tsx", evidence: 'label="Grid modes"' },
      { text: "Clear removes the colour filter. The Colour indicator stays visible when the line is closed.", source: "apps/web/src/library/Tray.tsx", evidence: '>Clear</Button>' },
      { text: "Clear search removes the text and leaves the other filters in place.", source: "apps/web/src/library/SearchBar.tsx", evidence: 'label="Clear search"' },
      { text: "On eligible searches, Smart board keeps the search as a smart board.", source: "apps/web/src/library/boards/Smart.tsx", evidence: '>Smart board</Button>' },
      { text: "Similar pictures shows the results of searching with a picture.", source: "apps/web/src/app/(library)/(browse)/search/page.tsx", evidence: 'query.imageQueryId ? "Similar pictures"' },
      { text: "On an item, use Save (S) to choose a board. Info (I) toggles details on larger screens. Phones always show details below the picture.", source: "apps/web/src/library/ItemDetail.tsx", evidence: 'useHotkey("i", toggleInfo, "detail", !phone)' },
      { text: "On an item, use the star to add or remove a favourite. On phones, open More (…) for Ask when available and Place on canvas.", source: "apps/web/src/library/ItemDetail.tsx", evidence: '{phone && <PlaceOnCanvasButton itemId={item.id} menu />}' },
      { text: "Open More on the item for Remix when available.", source: "apps/web/src/library/ItemDetail.tsx", evidence: 'menuTrigger={more} sources={[{ itemId: item.id, part: null }]} placement="header"' },
      { text: "Describe the remix and choose Estimate. Review the cost before selecting Run.", source: "apps/web/src/agent-ui/RemixPopover.tsx", evidence: 'onRun={() => { setOpen(false); opener.current?.focus({ preventScroll: true }); void gen.run(); }}' },
      { text: "Choose Crop in More for a supported local image. On a crop, choose Open original in More to return to the source.", source: "apps/web/src/library/CropActions.tsx", evidence: 'data-testid="item-original"' },
      { text: "For supported local media, More offers Download and, for pictures, Copy image.", source: "apps/web/src/library/MediaActions.tsx", evidence: 'onClick={() => copyImage(file.url)}' },
      { text: "In item details, choose a colour to search for it, or choose +N after six tags to see the remaining tags.", source: "apps/web/src/library/InfoPanel.tsx", evidence: 'href={`/search?nearColor=${hex}`}' },
      { text: "In the library, open View (G) and choose Multi-select, or press M. Click items to pick them.", source: "apps/web/src/library/Tray.tsx", evidence: 'data-testid="grid-select"' },
      { text: "In select mode, press Cmd+A or Ctrl+A to select all loaded items in the library or all loaded saves on a writable board. The shortcut leaves text fields and open dialogs alone.", source: "apps/web/src/library/SelectionBar.tsx", evidence: 'useHotkey("mod+a", selectAll, "grid")' },
      { text: "After you pick items, the library selection bar offers Ask to put them in the chat, Canvas and Save to choose a board.", source: "apps/web/src/library/LibraryGrid.tsx", evidence: 'SaveButton selection="bar"' },
      { text: "Press Select in the board header (or M). Click individual items or, on writable boards, use Select all in the bottom selection bar to pick every save. It reads Select loaded when only part of the board is loaded or a filter is on. Scroll to load more. Clear all empties the selection and keeps Select active.", source: "apps/web/src/library/boards/BoardSelection.tsx", evidence: '{all ? "Clear all" : `Select ${scope}`}' },
      { text: "Share copies the board link. Open More board actions (…) for Sort on regular boards or Edit rule on smart boards. On user boards it also offers Rename and, for top-level boards, Sub-board. Regular user boards also have Duplicate and Merge boards. For owners, Delete board comes last and asks for confirmation.", source: "apps/web/src/library/boards/BoardTools.tsx", evidence: 'label="More board actions"' },
      { text: `After you pick saves, the board selection bar offers Ask and Canvas. Open More (…) for Save to…, Move, Copy, Remove, Remix, Setup and finally Delete everywhere. One batch takes at most ${BATCH_SAVES_MAX} saves.`, source: "apps/web/src/library/boards/BoardSelection.tsx", evidence: 'SelectionBar label="Board selection"' },
      { text: "Save to… saves whole items to another board. Use Copy to keep selected parts.", source: "apps/web/src/library/SaveToBoard.tsx", evidence: 'menuLabel = "Save to…"' },
      { text: "Move and Copy ask for another board. Remove takes the saves off this board only.", source: "apps/web/src/library/boards/BatchDialog.tsx", evidence: "The items stay in your library and on every other board." },
      { text: "Delete everywhere permanently deletes the user's own items and removes all their saves from every board. It skips library originals and items picked only by part; those stay in the library. A preview shows the boards affected and how many are skipped, and the user must confirm.", source: "apps/web/src/library/boards/BatchDialog.tsx", evidence: "Library originals and items selected only by part stay in your library." },
      { text: "Refresh board shows in the bar when the saves could not be loaded or the board changed; press it and select again.", source: "apps/web/src/library/boards/BoardSelection.tsx", evidence: "Refresh board" },
      { text: "An item saved more than once on a board asks which saves to pick; Apply selection confirms.", source: "apps/web/src/library/boards/BoardSelection.tsx", evidence: "Apply selection" },
      { text: "In either selection bar, open More (…) for Remix and Setup when available. In the library, More appears only if it has an action.", source: "apps/web/src/library/SelectionBar.tsx", evidence: "boardActions || remix || setup" },
      { text: `Remix shows only when image generation is on and 1 to ${GEN_MAX_SOURCES} images, or videos with a cover, are picked. Ask shows only when the chat is on.`, source: "apps/web/src/agent-ui/SelectionAgentActions.tsx", evidence: "generation && remixable" },
      { text: "Setup makes a new board and canvas from the picks for an outside agent the user invites. It shows only on the computer that runs Stash House, where outside agents are turned on.", source: "apps/web/src/agent-ui/review/connect.ts", evidence: "usePersonalReviews() && typeof window" },
      { text: `Canvas adds the picked items to a new canvas or to one the user chooses, at most ${BATCH_SAVES_MAX} at once. If some could not be added they stay selected and the button reads Retry canvas (Retry on phones).`, source: "apps/web/src/library/SelectionCanvas.tsx", evidence: '"Retry canvas" : "Canvas"' },
      { text: "Use the X (Cancel) in the selection bar or press Escape to clear the selection and leave select mode.", source: "apps/web/src/library/SelectionBar.tsx", evidence: 'data-testid="selection-cancel"' },
    ],
  },
};

/** No topic: the topic list. A topic: its statements, text only. */
export function appGuide(topic?: AppGuideTopic): object {
  if (!topic) return { topics: Object.entries(APP_GUIDE).map(([id, t]) => ({ topic: id, title: t.title })) };
  const t = APP_GUIDE[topic];
  return { topic, title: t.title, steps: t.lines.map((l) => l.text) };
}
