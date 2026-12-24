/** The filter box and state chips that board tabs put above their lists. */

import { Search } from "lucide-react";
import { type ReactNode, useRef } from "react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useConfig } from "../api.ts";
import { focusShortcutInput, useShortcut } from "../shortcuts.ts";
import { ShortcutKey } from "./ShortcutKey.tsx";

/**
 * A search box that the configured filter shortcut focuses. Escape empties it, or leaves it when it is
 * already empty, so the single-key shortcuts work again; Enter calls `onEnter` when given.
 */
export function FilterBox({
  value,
  onChange,
  onEnter,
  label,
  className,
  shortcut = "filter",
}: {
  value: string;
  onChange: (value: string) => void;
  onEnter?: () => void;
  /** Placeholder and accessible name, such as "Filter repositories". */
  label: string;
  className?: string;
  shortcut?: "filter" | "repoFilter";
}) {
  const input = useRef<HTMLInputElement>(null);
  const combo = useConfig()?.shortcuts[shortcut][0];
  useShortcut(shortcut, () => focusShortcutInput(input.current));
  return (
    <div className={cn("relative w-full sm:w-64", className)}>
      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
      <Input
        ref={input}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          // the Enter that ends an input method's composition only confirms the text
          if (event.key === "Enter" && onEnter && !event.nativeEvent.isComposing) {
            event.preventDefault();
            onEnter();
            return;
          }
          if (event.key !== "Escape") return;
          event.preventDefault();
          if (value) onChange("");
          else event.currentTarget.blur();
        }}
        placeholder={label}
        aria-label={label}
        className="pr-8 pl-8 pointer-coarse:h-11"
      />
      <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2">
        <ShortcutKey combo={combo} does={label.toLowerCase()} />
      </span>
    </div>
  );
}

/** The label of a state filter, with the number of entries in that state. */
export function Counted({ count, children }: { count: number; children: ReactNode }) {
  return (
    <>
      {children} <span className="font-normal tabular-nums">{count}</span>
    </>
  );
}
