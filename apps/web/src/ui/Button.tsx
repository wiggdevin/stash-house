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
};

export type ActionButtonProps = ButtonProps & Options;
type Props = ActionProps & Options;

function Control({ iconOnly, variant = "primary", size = "md", icon: Icon, busy, className, children, ...props }: Props & { iconOnly?: boolean }) {
  return (
    <Action {...props} busy={busy} className={cn(control(variant, size, iconOnly), className)}>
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
  pressed?: boolean;
};

export function IconButton({ label, shortcut, pressed, variant = "quiet", size = "sm", className, ...props }: IconProps) {
  return (
    <Tooltip label={label} shortcut={shortcut}>
      <Control iconOnly {...props} size={size} variant={variant}
        className={cn(pressed && "bg-pressed text-paper actionable:hover:bg-pressed actionable:hover:text-paper ring-1 ring-inset ring-paper", className)}
        aria-label={label} aria-pressed={pressed} />
    </Tooltip>
  );
}
