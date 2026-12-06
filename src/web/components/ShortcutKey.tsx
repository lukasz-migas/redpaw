/** The key of a shortcut, shown as a small badge next to what it opens. */

import { formatCombo } from "../shortcuts.ts";

/** A badge naming `combo`, with a tooltip saying what pressing it does; nothing without a combo. */
export function ShortcutKey({ combo, does }: { combo: string | undefined; does: string }) {
  if (!combo) return null;
  return (
    <kbd
      title={`Press ${formatCombo(combo)} to ${does}`}
      className="rounded border bg-muted/50 px-1 font-sans text-[0.625rem] leading-4 font-normal text-muted-foreground"
    >
      {formatCombo(combo)}
    </kbd>
  );
}
