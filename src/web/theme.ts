/**
 * Look of the page, kept per browser: light, dark or the system's theme (the `dark` class on
 * <html>), the text size (the root font size, which every rem-based size follows), and the widths
 * of the page and of the file list next to a diff (CSS variables, defaults in index.css).
 */

import { useEffect, useSyncExternalStore } from "react";

/** Also read by the inline script in index.html, which applies all of them before the first paint. */
const THEME_KEY = "redpaw-theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

export const THEMES = { system: "System", light: "Light", dark: "Dark" } as const;
export type ThemeChoice = keyof typeof THEMES;

/**
 * A setting with a few named sizes, applied as a style property of <html>. The fallback removes
 * the property, so the stylesheet's value applies. Keep the values in step with index.html.
 */
interface SizeSetting<K extends string> {
  key: string;
  property: string;
  labels: Record<K, string>;
  values: Record<K, string>;
  fallback: K;
}

export const FONT_SIZE: SizeSetting<"default" | "small" | "large"> = {
  key: "redpaw-font-size",
  property: "font-size",
  labels: { small: "Small", default: "Default", large: "Large" },
  values: { small: "14px", default: "16px", large: "18px" },
  fallback: "default",
};

export const PAGE_WIDTH: SizeSetting<"standard" | "wide" | "full"> = {
  key: "redpaw-page-width",
  property: "--page-width",
  labels: { standard: "Standard", wide: "Wide", full: "Full" },
  values: { standard: "80rem", wide: "100rem", full: "100%" },
  fallback: "standard",
};

export const FILE_LIST_WIDTH: SizeSetting<"narrow" | "default" | "wide"> = {
  key: "redpaw-file-list-width",
  property: "--file-list-width",
  labels: { narrow: "Narrow", default: "Default", wide: "Wide" },
  values: { narrow: "16rem", default: "22rem", wide: "32rem" },
  fallback: "default",
};

const listeners = new Set<() => void>();

function subscribe(onChange: () => void): () => void {
  const media = window.matchMedia(DARK_QUERY);
  listeners.add(onChange);
  media.addEventListener("change", onChange);
  return () => {
    listeners.delete(onChange);
    media.removeEventListener("change", onChange);
  };
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // storage can be blocked
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // not remembered, but still applied for this page
  }
  for (const listener of listeners) listener();
}

function readTheme(): ThemeChoice {
  const stored = read(THEME_KEY);
  return stored === "light" || stored === "dark" ? stored : "system";
}

function readDark(): boolean {
  const theme = readTheme();
  return theme === "system" ? window.matchMedia(DARK_QUERY).matches : theme === "dark";
}

function readSize<K extends string>(setting: SizeSetting<K>): K {
  const stored = read(setting.key);
  return stored !== null && Object.hasOwn(setting.values, stored) ? (stored as K) : setting.fallback;
}

/** The theme picked in this browser; "system" until one is picked. */
export function useTheme(): ThemeChoice {
  return useSyncExternalStore(subscribe, readTheme, () => "system");
}

/** True while the page is dark; re-renders when the theme or the system setting changes. */
export function useDark(): boolean {
  // rendered without a browser (tests), the page is dark as index.html starts it
  return useSyncExternalStore(subscribe, readDark, () => true);
}

/** The size picked in this browser for one setting. */
export function useSize<K extends string>(setting: SizeSetting<K>): K {
  return useSyncExternalStore(
    subscribe,
    () => readSize(setting),
    () => setting.fallback,
  );
}

/** Pick light, dark or the system theme, and remember it in this browser. */
export function setTheme(theme: ThemeChoice): void {
  write(THEME_KEY, theme === "system" ? null : theme);
}

/** Switch between light and dark, and remember the choice in this browser. */
export function setDark(dark: boolean): void {
  setTheme(dark ? "dark" : "light");
}

/** Pick a size for one setting, and remember it in this browser. */
export function setSize<K extends string>(setting: SizeSetting<K>, size: K): void {
  write(setting.key, size === setting.fallback ? null : size);
}

function applySize<K extends string>(setting: SizeSetting<K>, size: K): void {
  const style = document.documentElement.style;
  if (size === setting.fallback) style.removeProperty(setting.property);
  else style.setProperty(setting.property, setting.values[size]);
}

/** Keep <html> in step with the theme and the sizes. Call once, at the root. */
export function useApplyTheme(): void {
  const dark = useDark();
  const fontSize = useSize(FONT_SIZE);
  const pageWidth = useSize(PAGE_WIDTH);
  const fileListWidth = useSize(FILE_LIST_WIDTH);
  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);
  useEffect(() => applySize(FONT_SIZE, fontSize), [fontSize]);
  useEffect(() => applySize(PAGE_WIDTH, pageWidth), [pageWidth]);
  useEffect(() => applySize(FILE_LIST_WIDTH, fileListWidth), [fileListWidth]);
}
