/** A text box with suggestions under it, for the filters of the Issues and Pull requests tabs and the pickers of the commits tab. */

import { Check } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/** The suggestions that hold what was typed; all of them while the box is empty or holds one already. */
export function matchOptions(options: string[], typed: string): string[] {
  const query = typed.trim().toLowerCase();
  if (!query || options.includes(typed.trim())) return options;
  return options.filter((option) => option.toLowerCase().includes(query));
}

/**
 * A text box with a list of suggestions under it.
 *
 * A native datalist opens only on a second click in WebKit and Chromium, so the list is drawn here.
 * A `strict` box highlights the first match while typing, so Enter picks it.
 */
export function SuggestBox({
  label,
  placeholder = label,
  text,
  selected = text,
  options,
  strict = false,
  onType,
  onPick,
  onDismiss,
  className,
}: {
  label: string;
  placeholder?: string;
  text: string;
  selected?: string;
  options: string[];
  strict?: boolean;
  onType: (text: string) => void;
  onPick: (option: string) => void;
  onDismiss?: () => void;
  className?: string;
}) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const matches = open ? matchOptions(options, text) : [];
  const shown = matches.length > 0;
  // the list may have shrunk since a row was highlighted
  const current = Math.min(active, matches.length - 1);
  const optionId = (index: number) => `${listId}-${index}`;

  useEffect(() => {
    if (current >= 0) document.getElementById(optionId(current))?.scrollIntoView({ block: "nearest" });
  });

  const show = (highlight = -1) => {
    setOpen(true);
    setActive(highlight);
  };
  const close = () => {
    setOpen(false);
    onDismiss?.();
  };
  const choose = (option: string) => {
    onPick(option);
    setOpen(false);
  };

  return (
    <div className={cn("relative", className)}>
      <Input
        value={text}
        placeholder={placeholder}
        aria-label={label}
        role="combobox"
        autoComplete="off"
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls={shown ? listId : undefined}
        aria-activedescendant={shown && current >= 0 ? optionId(current) : undefined}
        className="pointer-coarse:h-11"
        onMouseDown={() => !open && show()}
        onBlur={close}
        onChange={(event) => {
          onType(event.target.value);
          show(strict ? 0 : -1);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
          if (step) {
            event.preventDefault();
            if (!shown) return show();
            const from = current < 0 ? (step > 0 ? -1 : 0) : current;
            setActive((from + step + matches.length) % matches.length);
          } else if (event.key === "Enter" && matches[current] !== undefined) {
            event.preventDefault();
            choose(matches[current]);
          } else if (event.key === "Escape") {
            if (shown) {
              event.preventDefault();
              event.stopPropagation();
            }
            close();
          }
        }}
      />
      {shown && (
        <div
          id={listId}
          role="listbox"
          aria-label={`${label} suggestions`}
          className="absolute top-full left-0 z-50 mt-1 max-h-64 w-max min-w-full max-w-72 overflow-y-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-md"
        >
          {matches.map((option, index) => (
            <div
              key={option}
              id={optionId(index)}
              role="option"
              aria-selected={index === current}
              tabIndex={-1}
              // keeps the focus in the box, which would otherwise close the list before the click
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(option)}
              onKeyDown={(event) => event.key === "Enter" && choose(option)}
              onMouseEnter={() => setActive(index)}
              className={cn(
                "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-xs pointer-coarse:min-h-11",
                index === current && "bg-muted ring-1 ring-foreground/50 ring-inset",
              )}
            >
              <span className="min-w-0 flex-1 truncate">{option}</span>
              {option === selected && <Check aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
