import { cn } from "cn";
import { X } from "lucide-react";
import type { ReactNode } from "react";

/** One choice of a segmented control. */
export interface Segment<T> {
  value: T;
  label: ReactNode;
  /** A tooltip, such as one naming its shortcut. */
  title?: string;
  /** A small × after the label, such as to delete a saved filter; `label` names it for screen readers. */
  remove?: { label: string; onClick: () => void };
}

// the outline is the foreground colour, as the shared ring is too faint to find on a light theme
const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-foreground";
// with the border and padding of the group this makes 32px, as the other controls of a toolbar, and 44px on touch
const SEGMENT = `inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors pointer-coarse:h-10.5 pointer-coarse:px-3 ${FOCUS}`;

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
        "inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-lg border border-input bg-background p-0.5 pointer-coarse:p-0",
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
            title={option.title}
            onClick={() => onChange(option.value)}
            className={cn(SEGMENT, option.remove ? "min-w-0 pr-1" : look)}
          >
            {option.label}
          </button>
        );
        if (!option.remove) return choice;
        // the × sits beside the choice, not in it, as a button cannot hold another
        const { label: removeLabel, onClick } = option.remove;
        return (
          <span key={String(option.value)} className={cn("inline-flex max-w-full items-center rounded-md", look)}>
            {choice}
            <button
              type="button"
              aria-label={removeLabel}
              title={removeLabel}
              onClick={onClick}
              className={`mr-0.5 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded hover:bg-current/15 pointer-coarse:size-10.5 ${FOCUS}`}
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
