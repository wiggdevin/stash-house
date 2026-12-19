"use client";
import { createContext, useCallback, useSyncExternalStore, type HTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type * as Y from "yjs";

const headers = new WeakMap<Y.Doc, HTMLElement>();
const advanced = new WeakMap<Y.Doc, HTMLElement>();
const slots = new WeakMap<Y.Doc, HTMLElement>();
const feet = new WeakMap<Y.Doc, HTMLElement>();
const actionSlots = new WeakMap<Y.Doc, HTMLElement>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

const useRegister = (map: WeakMap<Y.Doc, HTMLElement>, doc: Y.Doc) =>
  useCallback((el: HTMLElement | null) => { if (el) map.set(doc, el); else map.delete(doc); emit(); }, [map, doc]);
const useRegistered = (map: WeakMap<Y.Doc, HTMLElement>, doc: Y.Doc) =>
  useSyncExternalStore(subscribe, () => map.get(doc) ?? null, () => null);

export const PanelHeader = createContext<HTMLElement | null>(null);
export const useHeaderRef = (doc: Y.Doc) => useRegister(headers, doc);
export const useAdvancedRef = (doc: Y.Doc) => useRegister(advanced, doc);
export const useSlotRef = (doc: Y.Doc) => useRegister(slots, doc);
export const useFootRef = (doc: Y.Doc) => useRegister(feet, doc);
export const useActionsRef = (doc: Y.Doc) => useRegister(actionSlots, doc);

export function AdvancedFields({ doc, children, hidden }: { doc: Y.Doc; children: ReactNode; hidden?: boolean }) {
  const target = useRegistered(advanced, doc);
  return target ? createPortal(<div hidden={hidden} onPointerDown={stop}>{children}</div>, target) : children;
}

export function InSlot({ doc, actions, children }: { doc: Y.Doc; actions?: boolean; children: ReactNode }) {
  const panel = useRegistered(slots, doc);
  const after = useRegistered(actionSlots, doc);
  const slot = actions ? (after ?? panel) : panel;
  const header = useRegistered(headers, doc);
  const body = <div onPointerDown={stop}><PanelHeader value={header}>{children}</PanelHeader></div>;
  return slot ? createPortal(body, slot) : body;
}

export function FootBar({ doc, inPlace, className, children, ...rest }: { doc: Y.Doc; inPlace: string; className: string; children: ReactNode } & HTMLAttributes<HTMLDivElement>) {
  const foot = useRegistered(feet, doc);
  const bar = <div {...rest} data-foot={foot ? "" : undefined} className={foot ? className : `${inPlace} ${className}`}>{children}</div>;
  return foot ? createPortal(<div onPointerDown={stop}>{bar}</div>, foot) : bar;
}
