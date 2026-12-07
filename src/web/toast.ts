/**
 * Short messages at the bottom right of the page (components/Toaster.tsx), for the outcome of
 * something that runs in the background, such as a pull started from the command palette.
 *
 * A "loading" toast stays until it is replaced; a success or info toast closes by itself after a
 * few seconds; an error stays until the user closes it.
 */

import { useSyncExternalStore } from "react";

export type ToastKind = "loading" | "success" | "error" | "info";

export interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
}

/** Toasts shown at once; the oldest goes when another comes. */
export const MAX_TOASTS = 3;
/** How long a success or info toast stays. */
export const TOAST_MS = 4_000;

/** Newest first. */
let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();

function publish(next: Toast[]): void {
  toasts = next;
  for (const listener of listeners) listener();
}

function clearTimer(id: number): void {
  clearTimeout(timers.get(id));
  timers.delete(id);
}

/**
 * Show a toast and return its id. With `id`, replace that toast instead (a "loading" toast
 * becoming its result), or show a new one when it is already gone.
 */
export function showToast(kind: ToastKind, message: string, id?: number): number {
  const toast = { id: id ?? nextId++, kind, message };
  clearTimer(toast.id);
  const kept = toasts.filter((other) => other.id !== toast.id);
  const next = [toast, ...kept];
  for (const dropped of next.slice(MAX_TOASTS)) clearTimer(dropped.id);
  publish(next.slice(0, MAX_TOASTS));
  if (kind === "success" || kind === "info") {
    timers.set(
      toast.id,
      setTimeout(() => dismissToast(toast.id), TOAST_MS),
    );
  }
  return toast.id;
}

/** Close a toast. */
export function dismissToast(id: number): void {
  clearTimer(id);
  if (toasts.some((toast) => toast.id === id)) publish(toasts.filter((toast) => toast.id !== id));
}

/** The toasts shown now, newest first. */
export function currentToasts(): Toast[] {
  return toasts;
}

/**
 * Show `loading` while `work` runs, then `success` or the error's message. Resolves to the work's
 * value, or undefined when it failed, so callers need no error handling of their own.
 */
export async function toastWhile<T>(work: () => Promise<T>, loading: string, success: string): Promise<T | undefined> {
  const id = showToast("loading", loading);
  try {
    const value = await work();
    showToast("success", success, id);
    return value;
  } catch (error) {
    showToast("error", error instanceof Error ? error.message : String(error), id);
    return undefined;
  }
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}

/** The toasts shown now, re-rendering when they change. */
export function useToasts(): Toast[] {
  return useSyncExternalStore(subscribe, currentToasts, currentToasts);
}
