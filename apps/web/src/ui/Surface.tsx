import { useId, type ComponentPropsWithRef, type ReactElement, type ReactNode } from "react";
import { Slot } from "radix-ui";
import { cn } from "@/lib/cn";
import { Action, type ActionProps } from "./Action";
import { focusRing } from "./controls";

const surfaces = {
  page: "bg-page",
  surface: "inner-rim rounded-card bg-surface p-panel",
  raised: "inner-rim rounded-card bg-raised p-panel",
  glass: "glass rounded-panel p-panel",
  pill: "glass-pill flex items-center gap-stack px-panel",
};
export function Surface({ variant = "surface", className, ...props }: ComponentPropsWithRef<"div"> & { variant?: keyof typeof surfaces }) {
  return <div {...props} className={cn("min-w-0 text-foreground", surfaces[variant], className)} />;
}

type RowProps = (ActionProps & { asChild?: false }) | { asChild: true; children: ReactElement; className?: string };

export function Row({ asChild, className, ...props }: RowProps) {
  const classes = cn("ui-row flex min-h-row w-full items-center gap-stack rounded-row px-3 text-left ui-body text-gray-300 actionable:hover:bg-white/10 aria-pressed:bg-white/10 disabled:cursor-not-allowed disabled:text-muted-foreground aria-disabled:text-muted-foreground", focusRing, className);
  return asChild ? <Slot.Root className={classes}>{props.children}</Slot.Root> : <Action {...props} className={classes} />;
}

type FieldProps = { label: string; error?: string } & (
  | ({ as?: "input" } & Omit<ComponentPropsWithRef<"input">, "title">)
  | ({ as: "textarea" } & Omit<ComponentPropsWithRef<"textarea">, "title">)
  | ({ as: "select" } & Omit<ComponentPropsWithRef<"select">, "title">)
);

export function Field({ label, error, id, className, "aria-describedby": describedBy, ...props }: FieldProps) {
  const uid = useId();
  const common = {
    id: id ?? uid,
    "aria-invalid": error ? true : props["aria-invalid"],
    "aria-describedby": [describedBy, error && `${uid}-error`].filter(Boolean).join(" ") || undefined,
    className: cn("min-h-control min-w-0 rounded-row border border-white/10 bg-field px-3 text-base text-white placeholder:text-muted-foreground disabled:text-muted-foreground aria-invalid:border-destructive max-sm:min-h-11 pointer-coarse:min-h-11",
      props.as === "textarea" && "py-2", focusRing, className),
  };
  function field() {
    if (props.as === "select") {
      const { as: Tag, ...rest } = props;
      return <Tag {...rest} {...common} />;
    }
    if (props.as === "textarea") {
      const { as: Tag, ...rest } = props;
      return <Tag {...rest} {...common} />;
    }
    const { as: Tag = "input", ...rest } = props;
    return <Tag {...rest} {...common} />;
  }
  return (
    <div className="grid min-w-0 gap-2 text-sm">
      <label htmlFor={common.id} className="text-muted-foreground">{label}</label>
      {field()}
      {error && <p id={`${uid}-error`} className="text-destructive" role="alert">{error}</p>}
    </div>
  );
}

export function SectionHeader({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <header className="flex items-center justify-between gap-stack">
      <h2 className="text-sm2 font-medium text-muted-foreground">{children}</h2>
      {action}
    </header>
  );
}

export function EmptyState({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return <div className="grid justify-items-center gap-stack py-block text-center text-sm2 text-muted-foreground">{children}{action}</div>;
}

export function Badge({ className, ...props }: ComponentPropsWithRef<"span">) {
  return <span {...props} className={cn("inner-rim shrink-0 rounded-control bg-surface px-2 py-1 text-xs text-foreground", className)} />;
}
