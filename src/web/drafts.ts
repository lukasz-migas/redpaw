/** Text being written on a page, kept in this browser so that leaving the page does not lose it. */

import { useCallback, useState } from "react";

const PREFIX = "redpaw:draft:";

/** How long a draft is kept without being changed. */
export const DRAFT_MAX_AGE = 30 * 86_400_000;

/** A draft as stored: the value and when it was last changed. */
interface Stored {
  draft: unknown;
  savedAt: number;
}

function isStored(value: unknown): value is Stored {
  return (
    typeof value === "object" && value !== null && "draft" in value && typeof (value as Stored).savedAt === "number"
  );
}

/** A draft read back from storage, and when it was saved: null for one stored before times were kept. */
interface Found<T> {
  value: T;
  savedAt: number | null;
}

function read<T>(key: string, valid: (value: unknown) => value is T): Found<T> | null {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    const found = isStored(parsed)
      ? { value: parsed.draft, savedAt: parsed.savedAt }
      : { value: parsed, savedAt: null };
    return valid(found.value) ? { value: found.value, savedAt: found.savedAt } : null;
  } catch {
    return null; // storage can be blocked, or hold something else under the key
  }
}

function write(key: string, value: unknown): void {
  try {
    if (value === null) localStorage.removeItem(PREFIX + key);
    else localStorage.setItem(PREFIX + key, JSON.stringify({ draft: value, savedAt: Date.now() } satisfies Stored));
  } catch {
    // not kept, but the page still works
  }
}

/** Every draft key in storage, without the prefix. */
function draftKeys(): string[] {
  const keys: string[] = [];
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (key?.startsWith(PREFIX)) keys.push(key.slice(PREFIX.length));
  }
  return keys;
}

/** A draft that was put back from an earlier visit, until it is changed. */
export interface Restored {
  /** When it was last changed, in ms; null when not known. */
  savedAt: number | null;
}

/**
 * State like `useState`, also kept in localStorage under `key` and read back when the component
 * appears again, or when `key` changes. Setting null forgets it. A stored value that fails `valid`
 * is ignored. The third value says when the value shown was read back from storage, until it is set.
 */
export function useDraft<T>(
  key: string,
  valid: (value: unknown) => value is T,
): [T | null, (value: T | null) => void, Restored | null] {
  const load = () => {
    const found = read(key, valid);
    return { key, value: found?.value ?? null, restored: found ? { savedAt: found.savedAt } : null };
  };
  const [held, setHeld] = useState<{ key: string; value: T | null; restored: Restored | null }>(load);
  let shown = held;
  if (held.key !== key) {
    // another form shown by the same component, such as another worktree's: its own draft
    shown = load();
    setHeld(shown);
  }
  const set = useCallback(
    (next: T | null) => {
      setHeld({ key, value: next, restored: null });
      write(key, next);
    },
    [key],
  );
  return [shown.value, set, shown.restored];
}

/** `useDraft` for a text box: empty text is not kept. */
export function useTextDraft(key: string): [string, (value: string) => void, Restored | null] {
  const [stored, setStored, restored] = useDraft(key, isText);
  const set = useCallback((value: string) => setStored(value === "" ? null : value), [setStored]);
  return [stored ?? "", set, restored];
}

/**
 * Forget drafts not changed for `maxAge` ms, such as those of a pull request that was merged or a
 * worktree that was removed. A draft stored before times were kept counts as saved now.
 */
export function forgetOldDrafts(now = Date.now(), maxAge = DRAFT_MAX_AGE): void {
  try {
    for (const key of draftKeys()) {
      const raw = localStorage.getItem(PREFIX + key);
      let parsed: unknown;
      try {
        parsed = raw === null ? null : JSON.parse(raw);
      } catch {
        localStorage.removeItem(PREFIX + key);
        continue;
      }
      if (!isStored(parsed)) {
        localStorage.setItem(PREFIX + key, JSON.stringify({ draft: parsed, savedAt: now } satisfies Stored));
      } else if (now - parsed.savedAt > maxAge) localStorage.removeItem(PREFIX + key);
    }
  } catch {
    // storage blocked: nothing kept to forget
  }
}

/** Forms whose drafts belong to one worktree. */
export type WorktreeForm = "commit" | "commit-many" | "new-pull";

const WORKTREE_FORMS: readonly WorktreeForm[] = ["commit", "commit-many", "new-pull"];

/** Where `form` keeps its drafts for the worktree at `path`; the form adds its parts, like ":title". */
export function worktreeDraftKey(form: WorktreeForm, path: string): string {
  return `${form}:${path}`;
}

/** Forget the drafts of the worktree at `path`, of the forms given or else of all of them. */
export function forgetWorktreeDrafts(path: string, forms: readonly WorktreeForm[] = WORKTREE_FORMS): void {
  try {
    const bases = forms.map((form) => worktreeDraftKey(form, path));
    for (const key of draftKeys()) {
      if (bases.some((base) => key === base || key.startsWith(`${base}:`))) localStorage.removeItem(PREFIX + key);
    }
  } catch {
    // storage blocked: nothing kept to forget
  }
}

/** A text draft of an edit: what is being written, and the text it replaces as it was when editing began. */
export interface EditDraft {
  text: string;
  was: string;
}

export function isText(value: unknown): value is string {
  return typeof value === "string";
}

export function isEditDraft(value: unknown): value is EditDraft {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as EditDraft).text === "string" &&
    typeof (value as EditDraft).was === "string"
  );
}
