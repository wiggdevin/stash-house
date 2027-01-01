# Stash House

A library and canvas for visual references, holding far more than images: fonts, design kits, motion, recipes,
editing tactics, prompts, palettes, brand guidelines and site templates. Items live in a library and on boards,
and can be placed and worked with on an infinite canvas.

## Development

Use [wiggdevin/stash-house](https://github.com/wiggdevin/stash-house) and branch from `main`.
See [verification](architecture/verification.md) for testing with and without the private reference library.

```sh
# Node 24 and pnpm 12.21.0
pnpm install --frozen-lockfile
bash tools/check-public.sh
```

On an isolated development machine with the reference library installed, use
`STASH_AUTH_MODE=open pnpm dev` for a loopback preview. This writes to the local
`data/` directory and needs ports 5340 and 5341. Never use it on the live host.

| Variable | Default |
|---|---|
| `STASH_AUTH_MODE` | Required: `open` (loopback only) or `google`; no default |
| `STASH_DATA_HOME` | `~/projects/clones/stash-library-data` (read-only) |
| `STASH_DB` | `data/stash.db` |
| `STASH_CANVAS_DB` | `data/canvas.db` |
| `STASH_SYNC_PORT` / `NEXT_PUBLIC_STASH_SYNC_URL` | `5341` / `ws://127.0.0.1:5341` |
| `STASH_POSTHOG_HOST` / `STASH_POSTHOG_KEY` | Unset: usage telemetry off. Both set (read per request): PostHog events and session replay through the app's own `/ingest` route. Replay also needs session replay turned on in the PostHog project settings. Replay masks all text and inputs; events carry route templates only; nothing is sent on `/connect-extension` or `/connect-agents`. Turning it off takes effect on the next full page load: an open tab keeps its loaded SDK, and `/ingest` answers 404 to it |
| `STASH_JEV_KEY` | Unset: restyle results are scored for colour only, on this machine. Set (environment only): the layout, the style and each result of an approved restyle set are also sent to TypeSafe Jev (`api.typesafe.ai`), which scores layout and look. The price shown before approval says so |

In `google` mode, set the canonical HTTPS `STASH_PUBLIC_ORIGIN`, `STASH_GOOGLE_CLIENT_ID`,
`STASH_GOOGLE_CLIENT_SECRET` (environment only), and `STASH_OWNER_EMAIL`. The Google endpoints default to
Google; the optional `STASH_GOOGLE_ISSUER`, `STASH_GOOGLE_AUTHORIZE_URL`, `STASH_GOOGLE_TOKEN_URL` and
`STASH_GOOGLE_JWKS_URL` overrides support an isolated fixture issuer. Register the exact
`<STASH_PUBLIC_ORIGIN>/api/auth/google/callback` redirect URI. An origin must not be set in open mode.
The identity slice alone does not authorize resource-level workspace isolation; do not open team ingress
until all workspace slices have passed the release gate.

## Makers (plain steps)

Open a canvas (`/canvas/<name>`). **New frame** in the toolbar picks the maker. Selecting a frame opens its panel
left of the inspector. The inspector's **Make** section has **Export PNG** and **Save to Made**. Saved work goes on
the Made board (`/b/made`), and each item page lists what it was made from.

- **Pick references:** open the library tray, then press the pin on a tile to pick it for the agent. Press the role
  chip to switch it between Background and Component. Picks stay until you reload the page.
- **Brand kit:** New frame, then Brand page. Choose a board or picks as sources, compose, then press Save to Made.
  The saved design kit links DESIGN.md and tokens.css.
- **Ad:** New frame, then an ad size (for example Portrait 1080 × 1350). Pick an image as Background. Type the
  headline and call to action, then choose a layout and a library font. Press Compose ad, then Export PNG or
  Save to Made.
- **Site:** New frame, then Site (desktop, tablet or phone), then Start site. Press Build to build from the frames.
  Double-click the site frame on the canvas to pick elements directly, or use the compact right-hand panel for quick actions (**Open workspace**, **Step back**, **Export**, **More**) and collapsible **Plan & style** / **Versions** disclosures. **Open workspace** opens the full site viewer (`/makes/site/<id>`) with a single-row device switcher (`All devices`, `Desktop`, `Tablet`, `Phone`), click-and-drag region selection, and embedded `Chat | Details` side panel. Each edit adds a version, and Step back undoes one. Export writes a folder that opens from `file://`. Save to Made saves a page shot.
- **Clip:** New frame, then Clip, then Create clip. Choose From this frame or From tray picks. Set the segment
  lengths, then press Render MP4 (needs ffmpeg) and Save to Made.
- **Motion Studio (`/motion`):** Author, preview, measure and export motion pieces directly from the library (loopback only; blocked on remote tailnet origin by design).
- **Inspiration (`/inspiration`):** Browse and collect visual references in a tight gallery and send picks straight to a canvas.
- **Canvas controls:** Drag the 4-edge canvas rail to any edge (or collapse it), scrub the zoom percentage, drag cards/groups/expanded site frames by their titles, undo/redo with `Cmd+Z` / `Cmd+Shift+Z`, and press `C` (or the Comment button) to click-and-drag multi-note region annotations into the chat batch queue.
- **Chat:** open the agent chat on a canvas. It runs through the Claude CLI on your subscription and can create
  frames, add text, build and edit sites, make clips and compose ads. Image generation runs only when you allow it.
- **Filters:** the pill row on the library. Use the menu to add a filter, rename, move, hide or delete one. The
  order is saved.

## Canvas images with a ChatGPT subscription

On a trusted local installation, sign in to the Codex CLI with ChatGPT and set
`STASH_GEN_PROVIDER=codex` on the web process. Check `codex login status` under the
account that runs the server. Leave `STASH_GEN_PAID_RUN` off. This setting changes the
image provider for the installation, independently of the chat model. People who can
run generation on that installation use the server account’s subscription limits.

With Codex enabled, select a picture on the canvas and type **“Show me this from
another angle.”** Sending that message sends the reference to OpenAI and starts
one remix immediately. The new picture appears beside the original. With nothing
selected, chat looks for the latest successful shot in this conversation on
the canvas, then a single picture on the canvas. Select one if the source is unclear.

For manual review, choose Remix or **New angle or edit** on a chat result.
Details can shift between views.

Codex chooses the native image model. This setting does not pin GPT Image 2.6.
A failed run does not retry through a paid provider.

## Map

| Path | What |
|---|---|
| `packages/schema` | Item union (13 kinds), mapping, canvas spec, API contract |
| `packages/data` | Read-only library adapter, media resolver, SQLite user store |
| `packages/doc` | Canvas Y.Doc schema and ops |
| `packages/agent` | Agent tool definitions, MCP server, and runner helpers |
| `packages/maker` | Site, ad, brand kit, clip, recipe, and motion builders |
| `packages/scene` | Stage scene, clock, checks, edits, and AR export (`@stash/scene`) |
| `apps/sync` | Hocuspocus sync server |
| `apps/web` | Next 16 app |
| `apps/extension` | Browser Saver extension |
| `CLAUDE.md` | Development workflow and ownership (`AGENTS.md` symlinks here) |
| `architecture/design-tokens.md` | Design guidance |
| `architecture/` | Engineering notes and verification |

## Bring your own agent (V2)

Open [Connect your agent](http://127.0.0.1:5340/connect-agents), or use **Connect agent** in the canvas/library chat.
Create a connection scoped to the library (read-only) or one canvas. Claude Code, Codex, Antigravity and Grok Build can read item metadata and
create/edit their own canvas elements. Deletion, provider spending, image export, and maker rendering are not exposed.
The connection secret is shown once, expires after 24 hours, and can be revoked. Connections and their chat history
are in memory in this preview; a web restart resets them.

- **External MCP:** use the HTTP endpoint and client configuration shown in the connection panel. Claude Code, Codex, Antigravity and Grok Build run in their own signed-in environments. Keep the connection token in the client's credential environment,
  not in source control, a URL, or an argument.
- **Companion:** download and unzip the companion from the panel. On macOS with Node 24+ and your own Claude Code, Codex, Antigravity or Grok Build CLI
  signed in, run `node stash-house-companion.mjs`. Enter the preview origin, connection token, and agent choice (claude, codex, agy, grok).
  Send a message in Stash House and approve it in the local terminal. Cancelling or revoking cuts off new tool calls and the running companion stops when it next checks the server; completed edits are not rolled back. The companion uses the restricted existing
  drivers, a temporary per-job MCP credential, and returns the answer in the connection's chat. No provider
  credentials are transferred. Ctrl-C stops the companion. Linux/Windows have not been verified. The Antigravity companion remains experimental: its vendor CLI retains built-ins, so the existing denial grants, PreToolUse check and stream monitoring restrict the run. The default executable is `~/.local/bin/agy` (`STASH_AGY_BIN` can override it locally).
- Developers can run `pnpm companion` from this checkout; `pnpm companion:package` builds the downloadable zip (also built at dev startup). The download response includes an `X-Checksum-SHA256` header.

This is a **V2 preview**, enabled by `STASH_ENABLE_BYOA=1` and `NEXT_PUBLIC_STASH_ENABLE_BYOA=1`. The development endpoint is loopback-only (including the existing MacBook tunnel). Production team access is not enabled:
the app currently uses a local browser session for connection management rather than a multi-user account system.
Before enabling these routes for the team, add authenticated user/workspace membership and authorization checks;
do not expose the loopback APIs or sync port directly. Use HTTPS for a deployed MCP endpoint.
