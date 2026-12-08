/**
 * Short messages at the bottom right of the page (components/Toaster.tsx), for what runs in the
 * background and how it ended: a push, a commit, a pull started from the command palette, or the
 * progress of work done in steps, such as fetching every repo or pruning worktrees.
 *
 * A "loading" toast stays until it is replaced; closing it, or newer toasts pushing it out, only
 * hides it while its work runs, and the outcome shows when the work ends. A success or info toast
 * closes by itself after a few seconds, its time standing still while the pointer is on it or it
 * has focus; a warning or an error stays until the user closes it.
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
  /** A toast that closes by itself, held while the pointer is on it or it has focus. */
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
/** Toasts the pointer is on or that have focus. */
const held = new Set<number>();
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
 */
function put(toast: Toast): void {
  clearTimer(toast.id);
  if (toast.kind === "loading" && hidden.has(toast.id)) return;
  hidden.delete(toast.id);
  // a toast that becomes one that closes by itself under the pointer waits until the pointer leaves
  const closes = closesByItself(toast.kind);
  const shown = closes && held.has(toast.id) ? withPaused(toast, true) : toast;
  const at = toasts.findIndex((other) => other.id === toast.id);
  const next = at === -1 ? [shown, ...toasts] : toasts.with(at, shown);
  while (next.length > MAX_TOASTS) {
    if (!dropOldest(next, toast.id, (old) => old.kind !== "loading")) dropOldest(next, toast.id, () => true);
  }
  publish(next);
  if (!closes) return;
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

/** The pointer is on the toast `id`, or it has focus: one that closes by itself waits. */
export function holdToast(id: number): void {
  if (held.has(id)) return;
  held.add(id);
  const timer = timers.get(id);
  if (!timer) return;
  clearTimer(id);
  left.set(id, Math.max(0, timer.ends - Date.now()));
  publish(toasts.map((toast) => (toast.id === id ? withPaused(toast, true) : toast)));
}

/** The pointer left the toast `id`, or it lost focus: one that closes by itself runs out the time it had left. */
export function releaseToast(id: number): void {
  if (!held.delete(id)) return;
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

/** The message of anything thrown. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Show `loading` while `work` runs, then `success` (or what it makes of the work's value) or the
 * error's message. Resolves or rejects as the work does, so it fits inside a mutation.
 */
export async function tracked<T>(
  work: () => Promise<T>,
  loading: string,
  success: string | ((value: T) => string),
  options: ToastOptions = {},
): Promise<T> {
  const id = showToast("loading", loading);
  try {
    const value = await work();
    showToast("success", typeof success === "function" ? success(value) : success, id);
    return value;
  } catch (error) {
    showToast("error", errorMessage(error), id, options);
    throw error;
  }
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
 * with the first few failures by name and the first line of their message. Some failed is a
 * warning, all of them an error; both link to the action history, which records every step.
 */
export function finishSteps(id: number, results: { name: string; ok: boolean; message: string }[], done: string): void {
  const failed = results.filter((result) => !result.ok);
  if (failed.length === 0) {
    showToast("success", done, id);
    return;
  }
  const lines = failed
    .slice(0, LISTED_FAILURES)
    .map((result) => `${result.name}: ${result.message.split("\n")[0] ?? ""}`);
  if (failed.length > LISTED_FAILURES) lines.push(`and ${failed.length - LISTED_FAILURES} more`);
  const kind = failed.length < results.length ? "warning" : "error";
  showToast(kind, [`${failed.length} of ${results.length} failed`, ...lines].join("\n"), id, { history: true });
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}

/** The toasts shown now, re-rendering when they change. */
export function useToasts(): Toast[] {
  return useSyncExternalStore(subscribe, currentToasts, currentToasts);
}
