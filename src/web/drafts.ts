/** Text being written on a page, kept in this browser so that leaving the page does not lose it. */

import { useCallback, useEffect, useState } from "react";

const PREFIX = "redpaw:draft:";
const formReloads = new EventTarget();

/** How long a draft is kept without being changed. */
export const DRAFT_MAX_AGE = 30 * 86_400_000;

/** A draft as stored: the value and when it was last changed. */
interface Stored {
  draft: unknown;
  savedAt: number;
  /** The start of the expiry period for a draft whose edit time was never recorded. */
  undated?: true;
}

function isStored(value: unknown): value is Stored {
  return typeof value === "object" && value !== null && "draft" in value && Number.isFinite((value as Stored).savedAt);
}

/** A draft read back from storage, and when it was saved: null for one stored before times were kept. */
interface Found<T> {
  value: T;
  savedAt: number | null;
  expiresFrom: number | null;
}

function read<T>(key: string, valid: (value: unknown) => value is T): Found<T> | null | undefined {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    const found = isStored(parsed)
      ? { value: parsed.draft, savedAt: parsed.undated ? null : parsed.savedAt, expiresFrom: parsed.savedAt }
      : { value: parsed, savedAt: null, expiresFrom: null };
    return valid(found.value) ? { ...found, value: found.value } : null;
  } catch {
    return undefined; // a failed read must not replace the current editor buffer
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

interface HeldDraft<T> {
  key: string;
  value: T | null;
  restored: Restored | null;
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
  const load = useCallback(
    (held?: HeldDraft<T>): HeldDraft<T> => {
      const found = read(key, valid);
      if (found === undefined && held?.key === key) return held;
      return { key, value: found?.value ?? null, restored: found ? { savedAt: found.savedAt } : null };
    },
    [key, valid],
  );
  const [held, setHeld] = useState(load);
  let shown = held;
  if (held.key !== key) {
    // another form shown by the same component, such as another worktree's: its own draft
    shown = load();
    setHeld(shown);
  }
  useEffect(() => {
    const id = identify(key).id;
    const reload = () => setHeld(load);
    formReloads.addEventListener(id, reload);
    return () => formReloads.removeEventListener(id, reload);
  }, [key, load]);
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
        localStorage.setItem(
          PREFIX + key,
          JSON.stringify({ draft: parsed, savedAt: now, undated: true } satisfies Stored),
        );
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

/** The repo and base an AI draft of a new pull request was written for; kept with its texts, but not one of them. */
export interface DraftedFor {
  destination: string;
}

export function isDraftedFor(value: unknown): value is DraftedFor {
  return typeof value === "object" && value !== null && typeof (value as DraftedFor).destination === "string";
}

/** The form and target recoverable from a draft's existing storage key. */
export type DraftTarget =
  | { kind: "new-issue" | "legacy" }
  | { kind: "issue-edit" | "issue-comment" | "pull-edit" | "pull-comment"; slug: string; number: number }
  | { kind: "new-pull"; path: string; branch: string }
  | { kind: "commit"; path: string }
  | { kind: "commit-many"; path: string | null }
  | { kind: "release"; repoKey: string; sha: string };

/** A saved form. Field keys contain only identifiers, never draft text. */
export interface SavedDraft {
  id: string;
  target: DraftTarget;
  fields: string[];
  savedAt: number | null;
}

function identify(key: string): Pick<SavedDraft, "id" | "target"> {
  const detail = /^(issue|pull):([\w.-]+\/[\w.-]+)#(\d+):(title|body|comment)$/.exec(key);
  if (detail) {
    const [, form, slug = "", number, field] = detail;
    const kind =
      form === "issue"
        ? field === "comment"
          ? "issue-comment"
          : "issue-edit"
        : field === "comment"
          ? "pull-comment"
          : "pull-edit";
    return {
      id: field === "comment" ? key : key.slice(0, key.lastIndexOf(":")),
      target: { kind, slug, number: Number(number) },
    };
  }
  const pair = /^(new-issue|commit-many|commit-many:.+|commit:.+|new-pull:.+:[^:]*):(title|body|drafted-for)$/.exec(
    key,
  )?.[1];
  if (pair === "new-issue") return { id: pair, target: { kind: "new-issue" } };
  if (pair === "commit-many") return { id: pair, target: { kind: "commit-many", path: null } };
  if (pair?.startsWith("commit-many:")) return { id: pair, target: { kind: "commit-many", path: pair.slice(12) } };
  if (pair?.startsWith("commit:")) return { id: pair, target: { kind: "commit", path: pair.slice(7) } };
  if (pair?.startsWith("new-pull:")) {
    const at = pair.lastIndexOf(":");
    return { id: pair, target: { kind: "new-pull", path: pair.slice(9, at), branch: pair.slice(at + 1) } };
  }
  const release = /^release:(.+):([^:]*):notes$/.exec(key);
  if (release?.[1] !== undefined) {
    return { id: key, target: { kind: "release", repoKey: release[1], sha: release[2] ?? "" } };
  }
  return { id: `legacy:${key}`, target: { kind: "legacy" } };
}

function savedField(key: string, target: DraftTarget, now: number): Found<string | EditDraft> | null {
  const edit = target.kind === "issue-edit" || target.kind === "pull-edit";
  const found = read(key, (value): value is string | EditDraft =>
    edit ? isEditDraft(value) : isText(value) || (target.kind === "legacy" && isEditDraft(value)),
  );
  if (!found || (found.expiresFrom !== null && now - found.expiresFrom > DRAFT_MAX_AGE)) return null;
  if (isEditDraft(found.value) && found.value.text === found.value.was) return null;
  return found;
}

/** List the drafts this browser still holds, one row per form, newest first. */
export function listDrafts(now = Date.now()): SavedDraft[] {
  const drafts = new Map<string, SavedDraft>();
  try {
    for (const key of draftKeys()) {
      const { id, target } = identify(key);
      const found = savedField(key, target, now);
      if (!found) continue;
      const draft = drafts.get(id) ?? { id, target, fields: [], savedAt: null };
      // Title precedes description in a form and in the text recovered from it.
      if (key.endsWith(":title")) draft.fields.unshift(key);
      else draft.fields.push(key);
      if (found.savedAt !== null && (draft.savedAt === null || found.savedAt > draft.savedAt)) {
        draft.savedAt = found.savedAt;
      }
      drafts.set(id, draft);
    }
  } catch {
    // The rest of the app still works when this browser blocks access to storage.
  }
  return [...drafts.values()].sort(
    (a, b) => (b.savedAt ?? -Infinity) - (a.savedAt ?? -Infinity) || a.id.localeCompare(b.id),
  );
}

/**
 * Move a draft of an issue or pull request to the keys its form uses now that its repo is called
 * `slug`. Null, with nothing moved, when that form has a draft of its own.
 */
export function renameDraft(draft: SavedDraft, slug: string): SavedDraft | null {
  const { target } = draft;
  if (!("slug" in target) || target.slug.toLowerCase() === slug.toLowerCase()) return draft;
  const rename = (key: string) => key.replace(`${target.slug}#`, `${slug.toLowerCase()}#`);
  const id = rename(draft.id);
  if (listDrafts().some((other) => other.id === id)) return null;
  for (const key of draft.fields) {
    localStorage.setItem(PREFIX + rename(key), localStorage.getItem(PREFIX + key) ?? "null");
    localStorage.removeItem(PREFIX + key);
  }
  return { ...draft, id, target: { ...target, slug }, fields: draft.fields.map(rename) };
}

/** Read the current text for recovery, including titles and descriptions in form order. */
export function draftText(draft: SavedDraft, now = Date.now()): string | null {
  const fields = draft.fields.flatMap((key) => {
    const found = savedField(key, draft.target, now);
    return found ? [typeof found.value === "string" ? found.value : found.value.text] : [];
  });
  return fields.length ? fields.join("\n\n") : null;
}

/** Read a form's current saved text into its mounted editors in this tab. */
export function reloadDraftForm(id: string): void {
  formReloads.dispatchEvent(new Event(id));
}

/** Discard only this form's fields, updating its mounted editors in this tab. */
export function discardDraft(draft: SavedDraft): boolean {
  try {
    for (const key of draft.fields) {
      localStorage.removeItem(PREFIX + key);
    }
    localStorage.removeItem(`${PREFIX}${draft.id}:drafted-for`);
    return true;
  } catch {
    return false;
  } finally {
    reloadDraftForm(draft.id);
  }
}
