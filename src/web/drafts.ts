/** Text being written on a page, kept in this browser so that leaving the page does not lose it. */

import { useCallback, useState } from "react";

const PREFIX = "redpaw:draft:";

function read<T>(key: string, valid: (value: unknown) => value is T): T | null {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    const value: unknown = raw === null ? null : JSON.parse(raw);
    return valid(value) ? value : null;
  } catch {
    return null; // storage can be blocked, or hold something else under the key
  }
}

function write(key: string, value: unknown): void {
  try {
    if (value === null) localStorage.removeItem(PREFIX + key);
    else localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    // not kept, but the page still works
  }
}

/**
 * State like `useState`, also kept in localStorage under `key` and read back when the component
 * appears again. Setting null forgets it. A stored value that fails `valid` is ignored.
 */
export function useDraft<T>(key: string, valid: (value: unknown) => value is T): [T | null, (value: T | null) => void] {
  const [value, setValue] = useState<T | null>(() => read(key, valid));
  const set = useCallback(
    (next: T | null) => {
      setValue(next);
      write(key, next);
    },
    [key],
  );
  return [value, set];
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
