"use client";
import { ListFilter, Columns3, Minus, Palette, Plus, SquareMousePointer, X } from "lucide-react";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import { useRouter } from "next/navigation";
import { useContext, useId, useRef, type ReactNode } from "react";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { Button, FilterChip, FilterRow, IconButton, Swatch, Tooltip, transitionFor } from "@/ui";
import { BoardSelectionContext, selectSaves } from "./boards/board-saves";
import { COLOR_BUCKETS, type ColorBucket } from "./color-filter";
import { ExactColour } from "./ExactColour";
import { useHotkey } from "./hotkeys";
import { clearSelection, nudgeColumns, selection, toggleSelectMode, useSelection, useTrayMode, type TrayMode } from "./stores";

const modes = [
  { label: "Filters", icon: ListFilter, id: "grid-filters" },
  { label: "Colour", icon: Palette, id: "grid-color" },
  { label: "View", icon: Columns3, id: "grid-settings" },
] as const;

function View() {
  const sel = useSelection();
  return <FilterRow label="View">
    <FilterChip data-testid="grid-select" selected={sel.active} icon={SquareMousePointer} aria-keyshortcuts="M" onClick={toggleSelectMode}>
      <span>Multi-select</span>
    </FilterChip>
    <span className="ml-2 text-xs text-muted-foreground">Columns</span>
    <IconButton data-testid="grid-fewer" label="Fewer columns" shortcut="=" icon={Minus} onClick={() => nudgeColumns(-0.1)} />
    <IconButton data-testid="grid-more" label="More columns" shortcut="-" icon={Plus} onClick={() => nudgeColumns(0.1)} />
  </FilterRow>;
}

type ColourProps = { color: ColorBucket | null; exact?: string };
function Colour({ color, exact, label }: ColourProps & { label?: string }) {
  const router = useRouter(), board = useContext(BoardSelectionContext);
  function apply(swatch?: string, hex?: string) {
    if (board && selection.get().active) selectSaves([]);
    const url = new URL(window.location.href);
    if (hex) { url.searchParams.set("nearColor", hex); url.searchParams.delete("imageQueryId"); }
    else url.searchParams.delete("nearColor");
    if (swatch) url.searchParams.set("colors", swatch.slice(1)); else url.searchParams.delete("colors");
    router.push(url.pathname + url.search + url.hash, { scroll: false });
  }
  return <FilterRow label="Colour">
    {label && <Button size="sm" variant="secondary" icon={X} aria-label={`Remove colour ${label}`} data-testid="grid-color-clear" onClick={() => apply()}>Clear colour</Button>}
    {COLOR_BUCKETS.map(b => (
      <Tooltip key={b.id} label={b.label}>
        <Button size="sm" variant="quiet" className="size-9 p-0 aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-foreground"
          data-testid={`grid-color-${b.id}`} aria-label={b.label} aria-pressed={color === b.id} onClick={() => apply(color === b.id ? undefined : b.swatch)}>
          <Swatch color={b.swatch} />
        </Button>
      </Tooltip>
    ))}
    <ExactColour key={exact} value={exact} apply={hex => apply(undefined, hex)} />
  </FilterRow>;
}

function Line({ mode, children, instant }: { mode: TrayMode; children: ReactNode; instant: boolean }) {
  const present = useIsPresent();
  return <motion.div className="absolute inset-0 flex min-w-0 items-center" inert={!present} aria-hidden={!present || undefined}
    data-testid={mode === "Colour" ? "grid-color-menu" : mode === "View" ? "grid-settings-menu" : "grid-filters-menu"}
    initial={instant ? false : { opacity: 0, x: 8 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -8 }}
    transition={transitionFor("row", instant)}>
    {children}
  </motion.div>;
}

// The parser reads the viewer preference before paint. React hydrates the same default markup.
const beforePaint = `{const el=document.currentScript;let saved;
try{saved=localStorage.getItem(el.dataset.key)}catch{}
el.hidden=saved==="closed"||(el.hasAttribute("data-board")&&saved!=="open")}`;

export function Tray({ filters, color, exact }: ColourProps & { filters?: ReactNode }) {
  const { openActorKey, authorityKey } = useAgentCapabilities();
  const { mode, setMode, key, hydrating } = useTrayMode(openActorKey ?? authorityKey ?? "open", !!filters);
  const id = useId(), buttons = useRef<HTMLDivElement>(null), interacted = useRef(false);
  const preferReduced = useReducedMotion(), reduced = !hydrating && !!preferReduced;
  const instant = reduced || !interacted.current;
  const height = !mode ? 0 : mode === "Colour" ? 60 : mode === "View" ? 52 : 56;
  const active = exact ? { label: "#" + exact, swatch: "#" + exact } : COLOR_BUCKETS.find(b => b.id === color);
  function toggle(label: TrayMode) {
    interacted.current = true;
    setMode(label === mode ? null : label);
    buttons.current?.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)?.focus({ preventScroll: true });
  }
  useHotkey("g", () => toggle("View"), "grid");
  useHotkey("escape", () => {
    if (selection.get().active) clearSelection();
    else if (mode) toggle(mode);
  }, "grid");
  const content = mode === "Filters" ? filters : mode === "View" ? <View /> : <Colour color={color} exact={exact} label={active?.label} />;
  const line = mode && <Line key={mode} mode={mode} instant={reduced}>{content}</Line>;
  return <div className="browse-tray" data-closed={mode ? undefined : ""}>
    {hydrating && <script data-key={key} data-board={filters ? undefined : ""} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: beforePaint }} />}
    <div className="tray-triggers">
      <div className="tray-modes" ref={buttons} role="group" aria-label="Grid settings">
        {modes.map(({ label, icon, id: testId }) => label === "Filters" && !filters ? null :
          <IconButton key={label} label={label} icon={icon} data-testid={testId} pressed={mode === label}
            aria-controls={id} aria-description={label === "Colour" ? active?.label : undefined}
            shortcut={label === "View" ? "G" : undefined} onClick={() => toggle(label)}
            indicator={label === "Colour" ? active?.label : undefined} indicatorColor={label === "Colour" ? active?.swatch : undefined} />)}
      </div>
    </div>
    <motion.div id={id} className="tray-panel" initial={false} hidden={instant && !mode} animate={{ height }}
      transition={transitionFor("panelSize", instant)}>
      <div className="tray-line">
        {reduced ? line : <AnimatePresence initial={false}>{line}</AnimatePresence>}
      </div>
    </motion.div>
  </div>;
}
