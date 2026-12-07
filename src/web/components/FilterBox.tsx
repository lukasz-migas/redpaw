/** The filter box and state chips that board tabs put above their lists. */

import { Search } from "lucide-react";
import { type ReactNode, useRef } from "react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useConfig } from "../api.ts";
import { useShortcut } from "../shortcuts.ts";
import { ShortcutKey } from "./ShortcutKey.tsx";

/**
 * A search box that the "filter" shortcut focuses. Escape empties it, or leaves it when it is
 * already empty, so the single-key shortcuts work again.
 */
export function FilterBox({
  value,
  onChange,
  label,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  /** Placeholder and accessible name, such as "Filter repositories". */
  label: string;
  className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const combo = useConfig()?.shortcuts.filter[0];
  useShortcut("filter", () => {
    input.current?.focus();
    input.current?.select();
  });
  return (
    <div className={cn("relative w-full sm:w-64", className)}>
      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input
        ref={input}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          if (value) onChange("");
          else event.currentTarget.blur();
        }}
        placeholder={label}
        aria-label={label}
        className="pr-8 pl-8"
      />
      <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2">
        <ShortcutKey combo={combo} does={label.toLowerCase()} />
      </span>
    </div>
  );
}

/** A toggle chip of a state filter, with the number of entries in that state. */
export function FilterChip({
  pressed,
  onClick,
  count,
  children,
}: {
  pressed: boolean;
  onClick: () => void;
  count: number;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring",
        pressed ? "border-foreground bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
      )}
    >
      {children} <span className="tabular-nums text-muted-foreground">{count}</span>
    </button>
  );
}
