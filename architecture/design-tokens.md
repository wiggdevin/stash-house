# Stash House UI

Use the exports from `@/ui`. Open `/design` locally to compare themes, search, change action states and tab through controls. The reference stays out of navigation, remote open and telemetry. It uses the two bundled model marks and sample text.

## Tokens

Edit `apps/web/src/app/globals.css` first. Keep the five dark triplets identical in `@theme static` and `:root`. Map theme aliases in both theme selectors, then expose utilities through `@theme inline`. Register new text sizes, radii and spacing in `apps/web/src/lib/cn.ts` so overrides preserve unrelated classes. Use classes in components. The names white and black follow the theme.

| Use | Tokens and values |
| --- | --- |
| Page, surface, raised | `bg-page` (9 9 10), `bg-surface` (15 15 17), `bg-raised` (22 22 24) in dark mode |
| Controls and hover | Gray 800 (37 37 40), gray 700 (56 56 60). Heights sm 32, md 40, lg 44 px. Touch targets start at 44 px. |
| Corners | `rounded-control` full, `rounded-row` 12, `rounded-card` 16, `rounded-panel` 24, `rounded-media` follows the grid |
| Rhythm | `p-panel` 20, `gap-block` 24, `gap-stack` 12, `gap-float` 8 px |
| Type | `text-sm2` for 15 px copy, `text-foreground` for reading, `text-muted-foreground` for context, `text-destructive` for errors |

In light mode, surface, raised and field use 243 243 244, 229 229 231 and 215 215 218 respectively. Use `bg-field` for inputs. Dark gray-500 remains 123 123 123. Section headings use muted foreground for contrast. Destructive ink uses 255 108 130 in dark mode and 152 13 44 in light mode. Check it over the 12% tint as well as the solid state.

Savee's bottom search sets the floating surfaces. Center a `glass` panel 8 px above a `glass-pill`. The pill grows from 400 × 54 to 500 × 56 on focus. Both use 60% fill and 50 px blur. The panel adds 1.5× saturation, an inset rim and a soft shadow. Reduced transparency makes both solid. Use glass over the page. Use an opaque surface over unpredictable media so text contrast stays at least 4.5 to 1.

Motion uses `--motion-ease` (0.3, 0, 0, 1) and `--motion-open`, `--motion-close`, `--motion-hover`, `--motion-row` (350, 250, 180, 150 ms). For Motion pass `transitionFor(name, reduced)` with the user's reduced-motion preference. Use `size` and `rise` for the pill, `panelSize` and `panelRise` for panels. Reduced motion jumps. Tests check CSS against the Motion timings.

## Components

- Use `Button` for labeled actions. Primary commits, secondary offers an alternative, quiet keeps minor actions unobtrusive and danger deletes. Busy keeps focus and the name while blocking activation. Use disabled for an unavailable action. Quiet disabled controls stay transparent. Use `IconButton` for a familiar Lucide action. Its required label supplies the accessible name and hint. Pass `pressed` for a toggled button with an inset ring and fixed white ink on base gray-700 in both themes, and `shortcut` in ARIA key syntax for the hint and `aria-keyshortcuts`. Use `Tooltip` on other focusable triggers. Wrap a vertical toolbar in `<HintSide value="right">`. The layout supplies the provider. In isolated tests use `renderUI` from `test/ui/render.tsx`. Keyboard focus and mouse hover show hints. Escape also reaches the enclosing dialog.
- Pass `href` to `Button`, `IconButton` or `Row` for a workspace-scoped anchor. Use a button for a toggle. The `control` helper exposes the same classes for existing link renderers.
- Group `FilterChip` choices in a labeled `FilterRow` for a single scrolling line. Use `Row` for a 48 px choice in a menu. Use `Field` for a labeled input with an optional error, or set `as="textarea"` or `as="select"` and pass native props and options.
- Choose `Surface` by depth or use the glass and pill variants for floating controls. Use `SectionHeader` for a group label and optional action. Use `EmptyState` for a short explanation and an optional next step.
- Stash House sets the conversation treatment. Use a right-aligned `Bubble` with a thin inner rim. `MediaCard` clips a full-width picture above a one-line caption. Use `fit="contain"` for a padded paper background, `badge` for a number and `actions` for top-right controls. Touch shows actions continuously. Assistant `Prose` stays directly on the page at 15 px with a 64ch measure. It reuses safe Markdown. Allow 24 px above headings, 8 px below, 6 px between list items and 16 px between other blocks. Scroll wide tables inside their wrapper. Put two large cards across in `MediaGrid`. Pass sized media and a label. The lazy preview uses its rendered width, with a fallback for the 640 px grid. Override `sizes` for narrower containers.

## Migrate one screen

1. Preserve names, test IDs, handlers, focus order and media scoping. Replace native controls and title hints, then move surfaces, typography and spacing to these classes.
2. Check both themes, keyboard, touch and reduced preferences. Measure text on the composite background. Run the screen tests with isolated storage per [verification](verification.md).
3. From the repo root run `node tools/ui-baseline.mjs`, then `pnpm --filter @stash/web exec vitest run test/ui`. Include the smaller `apps/web/test/ui/baseline.json` with the migration.

## Baseline and renames

The AST check scans JS and TS in `apps/web/src` outside `ui/`. It counts each button once, including `motion.button`, static button roles, submit and button inputs and literal `createElement("button")` calls. It checks native interactive titles plus `Link`, `ScopedAnchor`, `motion.a` and `motion.button`. It counts custom and palette colours, arbitrary text sizes and arbitrary or named radii. Theme gray classes and semantic radii are allowed. Zero, inheritance and token-only style values are allowed. The item swatch exceptions in `tools/ui-drift.ts` cover only the listed background expressions.

New files start at zero. Any increase by file and kind fails the tests and prevents the updater from writing. Record decreases with the normal updater. After moving a file, run `node tools/ui-baseline.mjs --rename old/path.tsx new/path.tsx` with paths relative to `apps/web/src`. This transfers the original allowances before checking the tree. A pure rename keeps every total unchanged.

CI uses `node tools/ui-baseline.mjs --check-base BASE_SHA HEAD_SHA` to compare each total to the Git merge base. A missing baseline at that commit allows the first baseline. An unreadable revision or a higher total fails. Use `node tools/ui-baseline.mjs --check-base origin/main` locally.

### Known limits

- The check does not expand spread titles, dynamic roles, indirect tag aliases, polymorphic `as` props or runtime class construction. Standalone class constants are identified heuristically. Generated markup in strings is outside the JSX check.
- Heights, padding, line heights and `rounded-(--x)` are outside the rules. CSS files, style tags, direct paint attributes such as `fill`, Motion animation objects and DOM style mutations are outside the style scan.
- Imported style objects are unresolved. For repeated local style names the last binding wins. Counts cannot distinguish a replacement within the same file and kind. Splits have no automatic allowance transfer.

### Canvas content

Keep document values independent of theme changes. The frame background in `maker-canvas/insert.ts`, clip background in `maker/clip/timeline-edit.ts` and export ink in `maker/app/sheet.ts` and `maker/storyboard/sheet.ts` retain their original values. The storyboard text-contrast fallback follows the dark page when computed CSS is unavailable.
