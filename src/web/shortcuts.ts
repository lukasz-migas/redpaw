/**
 * Key combos for the shortcuts in the settings. A combo is written as optional modifiers and one
 * key, joined by "+": "mod+k", "shift+r", "/". "mod" is Cmd on a Mac and Ctrl elsewhere.
 */

import type { ShortcutAction, Shortcuts } from "../shared/types.ts";

const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "CapsLock", "Fn", "OS"]);
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/**
 * The combo a key press makes, or null for a lone modifier. Letters and digits come from the
 * physical key, so Alt and Shift do not turn "c" into "ç" or "C".
 */
export function comboOf(event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">) {
  if (MODIFIER_KEYS.has(event.key)) return null;
  let key = event.key;
  const letter = /^Key([A-Z])$/.exec(event.code)?.[1];
  const digit = /^Digit(\d)$/.exec(event.code)?.[1];
  if (letter) key = letter.toLowerCase();
  else if (digit) key = digit;
  else if (key === " " || key === "Spacebar") key = "Space";
  else if (key.length === 1) key = key.toLowerCase();
  // a symbol already says whether Shift was held ("?" is Shift+/), so Shift is named only for the rest
  const shift = event.shiftKey && (letter !== undefined || digit !== undefined || key.length > 1);
  const parts = [event.metaKey || event.ctrlKey ? "mod" : "", event.altKey ? "alt" : "", shift ? "shift" : "", key];
  return parts.filter(Boolean).join("+");
}

/** The combo as the user reads it, for example "⌘ K" on a Mac or "Ctrl K" elsewhere. */
export function formatCombo(combo: string): string {
  const names: Record<string, string> = IS_MAC
    ? { mod: "⌘", alt: "⌥", shift: "⇧" }
    : { mod: "Ctrl", alt: "Alt", shift: "Shift" };
  return combo
    .split("+")
    .map((part) => names[part] ?? (part.length === 1 ? part.toUpperCase() : part))
    .join(" ");
}

/** The action bound to a combo, if any. */
export function actionFor(shortcuts: Shortcuts, combo: string): ShortcutAction | null {
  for (const [action, combos] of Object.entries(shortcuts)) {
    if (combos.includes(combo)) return action as ShortcutAction;
  }
  return null;
}
