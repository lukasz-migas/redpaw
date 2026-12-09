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

// the outline is the foreground colour, as the shared ring is too faint to find on a light theme
const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-foreground";
// a touch screen gets 44px targets; a mouse keeps the compact row
const SEGMENT = `inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors pointer-coarse:h-11 pointer-coarse:px-3 ${FOCUS}`;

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
        "inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-lg border bg-background p-0.5 dark:bg-input/30",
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
              className={`mr-0.5 inline-flex size-5 cursor-pointer items-center justify-center rounded hover:bg-current/15 pointer-coarse:size-11 ${FOCUS}`}
            >
              <X aria-hidden className="size-3" />
            </button>
          </span>
        );
      })}
    </fieldset>
  );
}

export { Segmented };
