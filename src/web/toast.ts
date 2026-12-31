/**
 * Short messages at the bottom right of the page (components/Toaster.tsx), for what runs in the
 * background and how it ended: a push, a commit, a pull started from the command palette, or the
 * progress of work done in steps, such as fetching every repo or pruning worktrees.
 *
 * A "loading" toast stays until it is replaced; closing it, or newer toasts pushing it out, only
 * hides it while its work runs, and the outcome shows when the work ends. A success or info toast
 * closes by itself after a few seconds, its time standing still while it is out of view, under the
 * pointer or focused; a warning or an error stays until the user closes it.
 */

import { useSyncExternalStore } from "react";

export type ToastKind = "loading" | "success" | "warning" | "error" | "info";

export interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
  /** Steps done of how many, for work done in steps; total is null until known. */
  progress?: { done: number; total: number | null };
  /** A warning or error of work the action history records, so the toast offers to open it. */
  history?: true;
  /** A toast that closes by itself, held by visibility, pointer or focus. */
  paused?: true;
}

/** Choices for the toast of a failure. */
export interface ToastOptions {
  /** The work is recorded in the action history (git and GitHub writes), so a failure links to it. */
  history?: boolean;
}

/** Toasts shown at once; the oldest finished one goes when another comes, else the oldest running one hides. */
export const MAX_TOASTS = 3;
/** How long a success or info toast stays. */
export const TOAST_MS = 4_000;
/** Failures listed by name in the toast that ends work done in steps; the rest are counted. */
export const LISTED_FAILURES = 3;

/** Newest first. */
let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
/** Running timers of toasts that close by themselves, with when they end. */
const timers = new Map<number, { handle: ReturnType<typeof setTimeout>; ends: number }>();
/** Time left of toasts that close by themselves while they are held. */
const left = new Map<number, number>();
/** What holds a toast: clipping by the stack, the pointer on it, or focus in it. */
export type Hold = "visibility" | "pointer" | "focus";
/** Holds per toast, including loading toasts that may be replaced by a timed result. */
const held = new Map<number, Set<Hold>>();
/** Loading toasts hidden while their work runs; their progress stays hidden, their outcome shows. */
const hidden = new Set<number>();

/** Whether a toast of this kind closes by itself after TOAST_MS. */
export function closesByItself(kind: ToastKind): boolean {
  return kind === "success" || kind === "info";
}

function publish(next: Toast[]): void {
  toasts = next;
  for (const listener of listeners) listener();
}

function clearTimer(id: number): void {
  clearTimeout(timers.get(id)?.handle);
  timers.delete(id);
  left.delete(id);
}

function startTimer(id: number, ms: number): void {
  timers.set(id, { handle: setTimeout(() => dismissToast(id), ms), ends: Date.now() + ms });
}

/** `toast` with `paused` set as given. */
function withPaused(toast: Toast, paused: boolean): Toast {
  const { paused: _, ...rest } = toast;
  return paused ? { ...rest, paused: true } : rest;
}

/** Take the oldest toast other than `keep` for which `pick` holds out of `list`; false when none. */
function dropOldest(list: Toast[], keep: number, pick: (toast: Toast) => boolean): boolean {
  const index = list.findLastIndex((toast) => toast.id !== keep && pick(toast));
  const old = list[index];
  if (!old) return false;
  clearTimer(old.id);
  held.delete(old.id);
  if (old.kind === "loading") hidden.add(old.id);
  list.splice(index, 1);
  return true;
}

/**
 * Put `toast` in place of the one with its id, or on top when there is none. Toasts over
 * MAX_TOASTS go: the oldest finished ones first, then the oldest running ones, which only hide.
 * The time of one that closes by itself starts over only when its kind changes, as the line that
 * shows it in Toaster.tsx does.
 */
function put(toast: Toast): void {
  const closes = closesByItself(toast.kind);
  // replaced by one of the same kind that closes by itself, it keeps the time it had, as its line does
  const keepTime = closes && toasts.some((other) => other.id === toast.id && other.kind === toast.kind);
  if (!keepTime) clearTimer(toast.id);
  if (toast.kind === "loading" && hidden.has(toast.id)) return;
  hidden.delete(toast.id);
  // a toast that becomes one that closes by itself while held waits for all its holds to clear
  const shown = closes && held.has(toast.id) ? withPaused(toast, true) : toast;
  const at = toasts.findIndex((other) => other.id === toast.id);
  const next = at === -1 ? [shown, ...toasts] : toasts.with(at, shown);
  while (next.length > MAX_TOASTS) {
    if (!dropOldest(next, toast.id, (old) => old.kind !== "loading")) dropOldest(next, toast.id, () => true);
  }
  publish(next);
  if (!closes || keepTime) return;
  if (held.has(toast.id)) left.set(toast.id, TOAST_MS);
  else startTimer(toast.id, TOAST_MS);
}

/**
 * Show a toast and return its id. With `id`, replace that toast in its place instead (a "loading"
 * toast becoming its result), or show a new one when it is already gone. With `options.history`,
 * a warning or error offers to open the action history.
 */
export function showToast(kind: ToastKind, message: string, id?: number, options: ToastOptions = {}): number {
  const linked = options.history === true && (kind === "warning" || kind === "error");
  const toast: Toast = { id: id ?? nextId++, kind, message, ...(linked ? { history: true as const } : {}) };
  put(toast);
  return toast.id;
}

/**
 * Show a "loading" toast with a bar for `done` of `total` steps (null while not known yet) and
 * return its id; with `id`, move that toast on. End it with `showToast` and the same id.
 */
export function showProgress(message: string, done: number, total: number | null, id?: number): number {
  const toast = { id: id ?? nextId++, kind: "loading" as const, message, progress: { done, total } };
  put(toast);
  return toast.id;
}

/** Close a toast; a loading one only hides until its work ends. */
export function dismissToast(id: number): void {
  clearTimer(id);
  held.delete(id);
  if (toasts.some((toast) => toast.id === id && toast.kind === "loading")) hidden.add(id);
  if (toasts.some((toast) => toast.id === id)) publish(toasts.filter((toast) => toast.id !== id));
}

/** Hold the toast `id` for `by`, pausing its dismissal timer. */
export function holdToast(id: number, by: Hold): void {
  const holds = held.get(id);
  if (holds) {
    holds.add(by);
    return;
  }
  held.set(id, new Set([by]));
  const timer = timers.get(id);
  if (!timer) return;
  clearTimer(id);
  left.set(id, Math.max(0, timer.ends - Date.now()));
  publish(toasts.map((toast) => (toast.id === id ? withPaused(toast, true) : toast)));
}

/**
 * Release the hold `by` on toast `id`. When its last hold clears, a timed toast uses the time left.
 */
export function releaseToast(id: number, by: Hold): void {
  const holds = held.get(id);
  if (!holds?.delete(by) || holds.size > 0) return;
  held.delete(id);
  const ms = left.get(id);
  if (ms === undefined) return;
  left.delete(id);
  startTimer(id, ms);
  publish(toasts.map((toast) => (toast.id === id ? withPaused(toast, false) : toast)));
}

/** The toasts shown now, newest first. */
export function currentToasts(): Toast[] {
  return toasts;
}

/** The time of day of an ISO time, in this browser's time zone: "17:30". */
export const timeOfDay = (iso: string): string =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** The message of anything thrown. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A toast other than a plain success for how work ended, such as a write queued to retry. */
export interface Outcome {
  kind: ToastKind;
  message: string;
}

/**
 * Show `loading` while `work` runs, then `success` (or what it makes of the work's value) or the
 * error's message. Resolves or rejects as the work does, so it fits inside a mutation.
 */
export async function tracked<T>(
  work: () => Promise<T>,
  loading: string,
  success: string | ((value: T) => string | Outcome),
  options: ToastOptions = {},
): Promise<T> {
  const id = showToast("loading", loading);
  try {
    const value = await work();
    const outcome = typeof success === "function" ? success(value) : success;
    if (typeof outcome === "string") showToast("success", outcome, id);
    else showToast(outcome.kind, outcome.message, id, options);
    return value;
  } catch (error) {
    showToast("error", errorMessage(error), id, refused(error) ? {} : options);
    throw error;
  }
}

/**
 * Whether the server refused a request for what it asked (400, 401, 403, 404), so it never ran
 * and the action history has nothing on it. Errors of api.ts carry the HTTP `status`.
 */
function refused(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 400 || status === 401 || status === 403 || status === 404;
}

const FAILED_HISTORY_EVENT = "redpaw:failed-history";

/** Open the action history on its failed actions, from an error shown outside a toast. */
export function openFailedHistory(): void {
  window.dispatchEvent(new Event(FAILED_HISTORY_EVENT));
}

/** Call `listener` each time `openFailedHistory` is called. Returns how to stop. */
export function onOpenFailedHistory(listener: () => void): () => void {
  window.addEventListener(FAILED_HISTORY_EVENT, listener);
  return () => window.removeEventListener(FAILED_HISTORY_EVENT, listener);
}

/**
 * Like `tracked`, but resolves to undefined when the work failed, so callers need no error
 * handling of their own.
 */
export async function toastWhile<T>(
  work: () => Promise<T>,
  loading: string,
  success: string,
  options: ToastOptions = {},
): Promise<T | undefined> {
  return tracked(work, loading, success, options).catch(() => undefined);
}

/**
 * End the toast `id` of work done in steps: `done` when every step worked, else how many failed,
 * with the first few failures by name and the first line of their message. Steps of `total` that
 * never answered, as when the stream broke off, count as failed. Steps queued to retry after a
 * GitHub rate limit (`queuedAt`, ADR 0028) or skipped before a write are counted separately.
 */
export function finishSteps(
  id: number,
  results: { name: string; ok: boolean; message: string; queuedAt?: string; skipped?: boolean }[],
  done: string,
  total: number | null = null,
): void {
  const failed = results.filter((result) => !result.ok && !result.queuedAt && !result.skipped);
  const skipped = results.filter((result) => result.skipped);
  const queued = results.flatMap((result) => (!result.ok && result.queuedAt ? [result.queuedAt] : [])).sort();
  const missing = total === null ? 0 : Math.max(0, total - results.length);
  if (failed.length === 0 && missing === 0 && queued.length === 0 && skipped.length === 0) {
    showToast("success", done, id);
    return;
  }
  const all = results.length + missing;
  const retried = queued[0] ? `queued for a GitHub rate limit, retried from ${timeOfDay(queued[0])}` : "";
  const count = failed.length + missing;
  if (count === 0 && skipped.length === 0) {
    showToast("warning", `${queued.length} of ${all} ${retried}`, id, { history: true });
    return;
  }
  const issues = [...failed, ...skipped];
  const lines = issues
    .slice(0, LISTED_FAILURES)
    .map((result) => `${result.name}: ${result.message.split("\n")[0] ?? ""}`);
  if (issues.length > LISTED_FAILURES) lines.push(`and ${issues.length - LISTED_FAILURES} more`);
  if (missing > 0) lines.push(`${missing} never answered`);
  if (queued.length > 0) lines.push(`${queued.length} ${retried}`);
  const kind = count < all ? "warning" : "error";
  const summary = [count > 0 ? `${count} of ${all} failed` : "", skipped.length ? `${skipped.length} skipped` : ""]
    .filter(Boolean)
    .join(", ");
  showToast(kind, [summary, ...lines].join("\n"), id, { history: count > 0 || queued.length > 0 });
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}

/** The toasts shown now, re-rendering when they change. */
export function useToasts(): Toast[] {
  return useSyncExternalStore(subscribe, currentToasts, currentToasts);
}
