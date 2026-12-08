import { cn } from "cn";
import { X } from "lucide-react";
import type { ReactNode } from "react";

/** One choice of a segmented control. */
export interface Segment<T> {
  value: T;
  label: ReactNode;
  /** A small × after the label, such as to delete a saved filter; `label` names it for screen readers. */
  remove?: { label: string; onClick: () => void };
}

const SEGMENT =
  "inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50";

/**
 * A row of exclusive choices drawn as one bordered control, with the chosen one filled.
 *
 * Each choice is a button with `aria-pressed`, in a group named by `label`; with no `value`, none is pressed.
 */
function Segmented<T extends string | boolean>({
  label,
  value,
  options,
  onChange,
  className,
}: {
  label: string;
  value: T | undefined;
  options: readonly Segment<T>[];
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <fieldset
      aria-label={label}
      data-slot="segmented"
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-lg border bg-background p-0.5 dark:bg-input/30",
        className,
      )}
    >
      {options.map((option) => {
        const chosen = option.value === value;
        const look = chosen
          ? "bg-primary text-primary-foreground shadow-xs"
          : "text-muted-foreground hover:bg-muted hover:text-foreground";
        const choice = (
          <button
            key={String(option.value)}
            type="button"
            aria-pressed={chosen}
            onClick={() => onChange(option.value)}
            className={cn(SEGMENT, option.remove ? "pr-1" : look)}
          >
            {option.label}
          </button>
        );
        if (!option.remove) return choice;
        // the × sits beside the choice, not in it, as a button cannot hold another
        const { label: removeLabel, onClick } = option.remove;
        return (
          <span key={String(option.value)} className={cn("inline-flex items-center rounded-md", look)}>
            {choice}
            <button
              type="button"
              aria-label={removeLabel}
              title={removeLabel}
              onClick={onClick}
              className="mr-0.5 inline-flex size-5 items-center justify-center rounded opacity-60 outline-none hover:opacity-100 focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <X className="size-3" />
            </button>
          </span>
        );
      })}
    </fieldset>
  );
}

export { Segmented };
