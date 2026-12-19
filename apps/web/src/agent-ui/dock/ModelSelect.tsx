import { ChevronDown } from "lucide-react";
import type { ComponentProps } from "react";
import { cn } from "@/lib/cn";
import claude from "../../../public/brand/models/anthropic-claude.svg";
import gemini from "../../../public/brand/models/google-gemini.png";
import higgsfield from "../../../public/brand/models/higgsfield.png";
import openai from "../../../public/brand/models/openai.svg";

type Model = { id: string; label: string };
type Choice = Model & { disabled?: boolean; title?: string; suffix?: string };

// Next emits these as static assets, including behind the workspace proxy. Other
// renderers can use the original public files directly.
const marks = {
  "anthropic-claude.svg": claude,
  "google-gemini.png": gemini,
  "higgsfield.png": higgsfield,
  "openai.svg": openai,
};

export function ModelLogo({ id, label }: Model) {
  const name = `${id} ${label}`.toLowerCase().replaceAll("_", " ");
  const file = /\bclaude\b/.test(name) ? "anthropic-claude.svg"
    : /\bgpt\b.*\b(image|astra)\b/.test(name) ? "openai.svg"
    : /\b(gemini|nano[ -]banana)\b/.test(name) ? "google-gemini.png"
    : /\b(higgsfield|text2image soul)\b/.test(name) ? "higgsfield.png"
    : null;
  if (!file) return null;
  return (
    <img
      src={marks[file].src ?? `/brand/models/${file}`}
      alt=""
      width={18}
      height={18}
      className={cn("size-[18px] shrink-0 object-contain", (file === "openai.svg" || file === "higgsfield.png") && "dark:invert")}
    />
  );
}

/** Keep native keyboard, typeahead and mobile pickers. Customizable selects also show the marks in the menu. */
export function ModelSelect({ models, value, className, ...props }: Omit<ComponentProps<"select">, "value"> & {
  models: Choice[];
  value: string;
}) {
  const selected = models.find((m) => m.id === value);
  return (
    <div className={cn(
      "relative flex h-8 min-w-0 items-center gap-2 rounded-lg px-2 text-xs text-white hover:bg-white/[.06] max-sm:h-11 pointer-coarse:h-11",
      "has-focus-visible:ring-2 has-focus-visible:ring-gray-300",
      props.disabled && "opacity-60",
      className,
    )}>
      {selected && <ModelLogo {...selected} />}
      <span aria-hidden className="min-w-0 flex-1 truncate">{selected?.label ?? "Choose a model"}</span>
      <ChevronDown className="size-3.5 shrink-0 text-gray-400" aria-hidden />
      <select
        {...props}
        value={value}
        className={cn(
          "absolute inset-0 size-full cursor-pointer appearance-none border-0 bg-transparent text-transparent outline-none disabled:cursor-not-allowed",
          "supports-[appearance:base-select]:[appearance:base-select] [&::picker-icon]:hidden [&::picker(select)]:[appearance:base-select]",
          "[&::picker(select)]:min-w-56 [&::picker(select)]:rounded-2xl [&::picker(select)]:border-gray-800 [&::picker(select)]:bg-gray-950 [&::picker(select)]:p-1.5 [&::picker(select)]:shadow-xl",
        )}
      >
        {!selected && <option disabled value="" className="bg-gray-950 text-gray-400">Choose a model</option>}
        {models.map((m) => (
          <option
            key={m.id}
            value={m.id}
            title={m.title}
            disabled={m.disabled}
            className="min-h-9 gap-2 rounded-lg bg-gray-950 px-2 text-xs text-gray-200 checked:bg-gray-800 hover:bg-gray-800 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-gray-300 disabled:text-gray-400 max-sm:min-h-11 pointer-coarse:min-h-11"
          >
            <ModelLogo {...m} />{m.label}{m.suffix}
          </option>
        ))}
      </select>
    </div>
  );
}
