import { boardRows, menuPosition, nextRow, ROW_LIMIT, type BoardChoice } from "./board-menu.ts";
import type { HoverDestination } from "./hover-logic.ts";

export const pickerStyle = `
  .caret { padding:0; width:32px; transform-origin:center; }
  .caret[data-compact] { width:24px; padding:0; }
  .caret::after { content:""; width:6px; height:6px; border:solid currentColor; border-width:0 1.6px 1.6px 0; transform:translateY(-2px) rotate(45deg); }
  .caret[aria-expanded=true]::after { transform:translateY(2px) rotate(225deg); }
  .picker { position:fixed; left:0; top:0; pointer-events:auto; box-sizing:border-box; width:min(240px,100vw - 12px);
    color-scheme:dark; background:#151515; color:#fdfdfd; border:1px solid #2f2f2f; border-radius:16px; padding:6px;
    box-shadow:0 12px 40px -12px #000b; overflow:auto; overscroll-behavior:contain; font:13px/1.4 system-ui,sans-serif; }
  .picker input { box-sizing:border-box; width:100%; height:36px; margin-bottom:4px; border:1px solid #2f2f2f;
    border-radius:10px; font:inherit; background:#1b1b1b; color:inherit; padding:0 10px; }
  .picker button { position:static; display:block; width:100%; height:38px; border-radius:10px; padding:0 10px;
    background:transparent; box-shadow:none; font:inherit; text-align:left; overflow:hidden; text-overflow:ellipsis; will-change:auto; }
  .picker button[aria-current=true] { border:1px solid #fdfdfd; }
  .picker button:hover, .picker button:focus-visible { background:#2f2f2f; }
  .picker :focus-visible { outline:2px solid #a3a3a3; outline-offset:-2px; }
  .picker [role=status]:not(:empty) { padding:10px; color:#a3a3a3; }
`;

export function openPicker(caret: HTMLButtonElement, anchor: HTMLButtonElement, target: Element, destination: HoverDestination,
  choose: (event: MouseEvent | KeyboardEvent, board: HoverDestination) => void, refresh: () => void, detached: () => void) {
  const media = target.getBoundingClientRect();
  const box = document.createElement("div");
  box.className = "picker";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "Stash to board");
  box.tabIndex = -1;
  const search = document.createElement("input");
  search.type = "search";
  search.placeholder = "Search boards";
  search.setAttribute("aria-label", search.placeholder);
  search.hidden = true;
  const status = document.createElement("div");
  status.setAttribute("role", "status");
  status.textContent = "Loading boards…";
  const list = document.createElement("div");
  box.append(search, status, list);
  caret.after(box);
  caret.setAttribute("aria-expanded", "true");
  let height = 0;
  function position() {
    height = Math.max(height, box.scrollHeight + 2);
    const { x, y, maxHeight } = menuPosition(anchor.getBoundingClientRect(), innerWidth, innerHeight, height, media);
    box.style.maxHeight = maxHeight + "px";
    box.style.transform = `translate(${x}px,${y}px)`;
  }
  position();
  box.focus({ preventScroll: true });

  // Only watch while the menu is open. A virtualized tile may disappear without a pointer event.
  const observer = new MutationObserver(() => { if (!target.isConnected) detached(); });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  function close(restore = false) {
    if (!box.isConnected) return;
    caret.setAttribute("aria-expanded", "false");
    observer.disconnect();
    box.removeEventListener("focusout", onBlur);
    box.remove();
    document.removeEventListener("pointerdown", outside, true);
    if (restore) caret.focus({ preventScroll: true });
  }
  const host = (caret.getRootNode() as ShadowRoot).host;
  const outside = (e: PointerEvent) => { if (e.target !== host) close(); };
  document.addEventListener("pointerdown", outside, true);
  function onBlur(e: FocusEvent) {
    if (!box.contains(e.relatedTarget as Node) && e.relatedTarget !== caret) close();
  }
  box.addEventListener("focusout", onBlur);

  let boards: BoardChoice[] = [];
  let rows: HoverDestination[] = [];
  function pick(e: MouseEvent | KeyboardEvent, board: HoverDestination) {
    if (!e.isTrusted || !box.isConnected) return;
    close();
    anchor.focus({ preventScroll: true });
    choose(e, board);
  }
  function render() {
    rows = boardRows(boards, search.value);
    if (!search.value.trim()) rows.push(null);
    status.textContent = rows.length ? "" : "No matching boards";
    list.replaceChildren(...rows.map(board => {
      const row = document.createElement("button");
      row.type = "button";
      row.textContent = row.title = board?.title ?? "Library (no board)";
      row.setAttribute("aria-label", "Stash to " + row.title);
      row.setAttribute("aria-current", String(board?.id === destination?.id));
      row.onclick = e => pick(e, board);
      return row;
    }));
    position();
  }
  search.oninput = render;
  box.onkeyup = box.onkeypress = e => e.stopPropagation();
  box.onkeydown = e => {
    e.stopPropagation();
    if (!e.isTrusted || e.isComposing) return;
    if (e.key === "Tab") {
      close();
    } else if (e.key === "Escape") {
      e.preventDefault();
      close(true);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const index = Array.from(list.children).indexOf(e.target as Element);
      const next = nextRow(e.key, index, rows.length, !search.hidden);
      if (next === -1 && !search.hidden) search.focus();
      else (list.children[next] as HTMLElement | undefined)?.focus();
    } else if (e.key === "Enter" && e.target === search && rows[0]) {
      e.preventDefault();
      pick(e, rows[0]);
    }
  };
  void chrome.runtime.sendMessage<{ ok: boolean; data: BoardChoice[]; destinationChanged?: boolean }>({ type: "hover-boards", destination })
    .catch(() => undefined).then(reply => {
      if (!box.isConnected || caret.getAttribute("aria-expanded") !== "true") return;
      if (!reply?.ok) {
        if (reply?.destinationChanged) { close(true); refresh(); return; }
        status.textContent = "Could not load boards. Try again.";
        position();
        return;
      }
      boards = reply.data;
      search.hidden = boards.length <= ROW_LIMIT;
      render();
      (search.hidden ? list.querySelector("button") : search)?.focus({ preventScroll: true });
    });
  return close;
}
