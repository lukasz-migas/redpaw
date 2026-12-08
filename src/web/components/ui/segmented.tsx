import { cn } from "cn";
import type { ReactNode } from "react";

/** One choice of a segmented control. */
export interface Segment<T> {
  value: T;
  label: ReactNode;
}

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
        return (
          <button
            key={String(option.value)}
            type="button"
            aria-pressed={chosen}
            onClick={() => onChange(option.value)}
            className={cn(
              "inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
              chosen
                ? "bg-primary text-primary-foreground shadow-xs"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </fieldset>
  );
}

export { Segmented };
