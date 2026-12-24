/**
 * Key combos for the shortcuts in the settings. A combo is written as optional modifiers and one
 * key, joined by "+": "mod+k", "shift+r", "/". "mod" is Cmd on a Mac and Ctrl elsewhere.
 */

import { useEffect, useRef } from "react";
import { type ShortcutAction, type ShortcutScope, type Shortcuts, shortcutScope } from "../shared/types.ts";

const SHORTCUT_EVENT = "redpaw:shortcut";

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

/** Short names of keys that have one. */
const KEY_NAMES: Record<string, string> = {
  Backspace: "⌫",
  Enter: "↵",
  Escape: "Esc",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
};

/** The combo as the user reads it, for example "⌘ K" on a Mac or "Ctrl K" elsewhere. */
export function formatCombo(combo: string): string {
  const names: Record<string, string> = IS_MAC
    ? { ...KEY_NAMES, mod: "⌘", alt: "⌥", shift: "⇧" }
    : { ...KEY_NAMES, mod: "Ctrl", alt: "Alt", shift: "Shift" };
  return combo
    .split("+")
    .map((part) => names[part] ?? (part.length === 1 ? part.toUpperCase() : part))
    .join(" ");
}

/** " (⌥ E)" naming the first combo of an action for a tooltip, or nothing when it has none. */
export function shortcutHint(combos: string[]): string {
  return combos[0] ? ` (${formatCombo(combos[0])})` : "";
}

/**
 * The action bound to a combo, if any. With `page`, only an action that works there ("board",
 * "repo", or "issue" and "pull", where board shortcuts work too); without it, the first action
 * bound to the combo anywhere.
 */
export function actionFor(shortcuts: Shortcuts, combo: string, page?: Exclude<ShortcutScope, "any">) {
  for (const [action, combos] of Object.entries(shortcuts) as [ShortcutAction, string[]][]) {
    const scope = shortcutScope(action);
    const works =
      !page || scope === "any" || scope === page || ((page === "issue" || page === "pull") && scope === "board");
    if (combos.includes(combo) && works) return action;
  }
  return null;
}

/** Dispatch a shortcut and report whether a handler explicitly handled it. */
export function emitShortcut(action: ShortcutAction): boolean {
  return !window.dispatchEvent(new CustomEvent(SHORTCUT_EVENT, { detail: action, cancelable: true }));
}

/** Focus the search field and select its text, reporting whether it took focus. */
export function focusShortcutInput(input: HTMLInputElement | null): boolean {
  if (!input) return false;
  input.focus();
  if (input.ownerDocument.activeElement !== input) return false;
  input.select();
  return true;
}

/**
 * Run `handler` when the shortcut of `action` is pressed, while the calling component is shown.
 * Return true from `handler` to report that it handled the shortcut. With no action, nothing is listened for.
 */
export function useShortcut(action: ShortcutAction | null, handler: () => unknown): void {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => {
    if (action === null) return;
    const listener = (event: Event) => {
      if ((event as CustomEvent<ShortcutAction>).detail === action && latest.current() === true) event.preventDefault();
    };
    window.addEventListener(SHORTCUT_EVENT, listener);
    return () => window.removeEventListener(SHORTCUT_EVENT, listener);
  }, [action]);
}
