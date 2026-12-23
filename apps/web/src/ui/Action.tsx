"use client";
import type { ComponentPropsWithRef, MouseEvent } from "react";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";

export type ButtonProps = Omit<ComponentPropsWithRef<"button">, "title"> & { href?: never };
type LinkProps = Omit<ComponentPropsWithRef<"a">, "title"> & { href: string; disabled?: boolean };
export type ActionProps = ButtonProps | LinkProps;

function block(event: MouseEvent) {
  event.preventDefault();
  event.stopPropagation();
}

export function Action(props: ActionProps & { busy?: boolean }) {
  if (props.href !== undefined) {
    const { busy, disabled, href, ...link } = props;
    const inactive = busy || disabled;
    return <ScopedAnchor {...link} href={inactive ? undefined : href} role={inactive ? "link" : link.role}
      tabIndex={inactive ? (busy ? 0 : -1) : link.tabIndex} aria-busy={busy ?? link["aria-busy"]} aria-disabled={inactive || link["aria-disabled"]}
      onClick={inactive ? block : link.onClick} />;
  }
  const { busy, ...button } = props;
  return <button type="button" {...button} aria-busy={busy ?? button["aria-busy"]} aria-disabled={busy || button["aria-disabled"]}
    onClick={busy ? block : button.onClick} />;
}
