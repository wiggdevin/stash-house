"use client";
/**
 * Where a make type's panel draws. The canvas inspector registers a slot element per doc; a panel wraps its body in
 * <InSlot doc={doc}> and lands inside the inspector instead of floating over the frame. Without a slot (another host,
 * tests) it renders in place. A module store, not context, so CanvasHost's MakerPanelHost line stays as the
 * integrator wrote it.
 */
import { createContext, useCallback, useSyncExternalStore, type HTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type * as Y from "yjs";

// A maker may contribute its collapse button and optional fields to the single Inspector header and disclosure.
const headers = new WeakMap<Y.Doc, HTMLElement>();
const advanced = new WeakMap<Y.Doc, HTMLElement>();
export const PanelHeader = createContext<HTMLElement | null>(null);
export const useHeaderRef = (doc: Y.Doc) => useRegister(headers, doc);
export const useAdvancedRef = (doc: Y.Doc) => useRegister(advanced, doc);

export function AdvancedFields({ doc, children, hidden }: { doc: Y.Doc; children: ReactNode; hidden?: boolean }) {
  const target = useRegistered(advanced, doc);
  return target ? createPortal(<div hidden={hidden} onPointerDown={(e) => e.stopPropagation()}>{children}</div>, target) : children;
}

const slots = new WeakMap<Y.Doc, HTMLElement>();
/** The inspector's action footer, outside its faded scroller (3z BLOCK 3). */
const feet = new WeakMap<Y.Doc, HTMLElement>();
/** Where Save to Made draws: right after the make panel's own controls (3z WARN 6). */
const actionSlots = new WeakMap<Y.Doc, HTMLElement>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

function useRegister(map: WeakMap<Y.Doc, HTMLElement>, doc: Y.Doc) {
  return useCallback(
    (el: HTMLElement | null) => {
      if (el) map.set(doc, el);
      else map.delete(doc);
      emit();
    },
    [map, doc],
  );
}

function useRegistered(map: WeakMap<Y.Doc, HTMLElement>, doc: Y.Doc): HTMLElement | null {
  return useSyncExternalStore(
    subscribe,
    () => map.get(doc) ?? null,
    () => null,
  );
}

/** A callback ref that makes this element the panel slot for `doc` while it is mounted. */
export const useSlotRef = (doc: Y.Doc) => useRegister(slots, doc);
export const useSlot = (doc: Y.Doc) => useRegistered(slots, doc);
/** A callback ref that makes this element the action footer for `doc` while it is mounted. */
export const useFootRef = (doc: Y.Doc) => useRegister(feet, doc);
/** A callback ref that makes this element the make-actions slot for `doc` while it is mounted. */
export const useActionsRef = (doc: Y.Doc) => useRegister(actionSlots, doc);

/**
 * React events bubble through the React tree, not the DOM: a portal's pointerdown would reach the canvas host's
 * background handler (deselect and pan). The wrapper stops it, as the inspector does for its own controls.
 */
export function InSlot({ doc, actions, children }: { doc: Y.Doc; /** The make actions: drawn in the slot after the panel. */ actions?: boolean; children: ReactNode }) {
  const panel = useSlot(doc);
  const after = useRegistered(actionSlots, doc);
  const slot = actions ? (after ?? panel) : panel;
  const header = useRegistered(headers, doc);
  const body = <div onPointerDown={(e) => e.stopPropagation()}><PanelHeader value={header}>{children}</PanelHeader></div>;
  return slot ? createPortal(body, slot) : body;
}

/**
 * A make panel's export or render bar. With an inspector footer it draws there, outside the scroller's bottom fade, so
 * its buttons and status are never masked (3z BLOCK 3). Without one (another host, tests) it stays in place with the
 * `inPlace` classes (sticky at the bottom of the panel).
 */
export function FootBar({ doc, inPlace, className, children, ...rest }: { doc: Y.Doc; inPlace: string; className: string; children: ReactNode } & HTMLAttributes<HTMLDivElement>) {
  const foot = useRegistered(feet, doc);
  const bar = (
    <div {...rest} data-foot={foot ? "" : undefined} className={foot ? className : `${inPlace} ${className}`}>
      {children}
    </div>
  );
  return foot ? createPortal(<div onPointerDown={(e) => e.stopPropagation()}>{bar}</div>, foot) : bar;
}
