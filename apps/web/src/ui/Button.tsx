"use client";
import { Loader2, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import { Action, type ActionProps, type ButtonProps } from "./Action";
import { control, type ButtonVariant, type ControlSize } from "./controls";
import { Tooltip } from "./Tooltip";

type Options = {
  variant?: ButtonVariant;
  size?: ControlSize;
  icon?: LucideIcon;
  busy?: boolean;
  pressed?: boolean;
};

export type ActionButtonProps = ButtonProps & Options;
type Props = ActionProps & Options;

function Control({ iconOnly, variant = "primary", size = "md", icon: Icon, busy, pressed, className, children, ...props }: Props & { iconOnly?: boolean }) {
  return (
    <Action {...props} busy={busy} aria-pressed={pressed ?? props["aria-pressed"]}
      className={cn(control(variant, size, iconOnly), pressed && "bg-pressed text-paper actionable:hover:bg-pressed actionable:hover:text-paper ring-1 ring-inset ring-paper", className)}>
      {busy ? <Loader2 aria-hidden className="size-4 motion-safe:animate-spin" /> : Icon && <Icon aria-hidden className="size-4" />}
      {children}
    </Action>
  );
}

export function Button(props: Props) {
  return <Control {...props} />;
}

type IconProps = Props & {
  children?: never;
  "aria-label"?: never;
  "aria-pressed"?: never;
  label: string;
  icon: LucideIcon;
  shortcut?: string;
  indicator?: string;
  indicatorColor?: string;
};

export function IconButton({ label, shortcut, indicator, indicatorColor, variant = "quiet", size = "sm", className, ...props }: IconProps) {
  // The name would cover the menu this button has just opened. A show or hide button keeps its hint.
  const menuOpen = !!props["aria-haspopup"] && (props["aria-expanded"] === true || props["aria-expanded"] === "true");
  return (
    <Tooltip label={indicator ? `${label} · ${indicator}` : label} shortcut={shortcut} muted={menuOpen}>
      <Control iconOnly {...props} size={size} variant={variant}
        className={cn(indicator && "relative", className)} aria-label={label}>
        {indicator && <span aria-hidden style={{ backgroundColor: indicatorColor }} className="absolute top-1/2 left-1/2 -mt-3.5 ml-1 size-1.5 rounded-control bg-foreground ring-2 ring-surface" />}
      </Control>
    </Tooltip>
  );
}
