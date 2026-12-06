/**
 * Look of the page, kept per browser: light, dark or the system's theme (the `dark` class on
 * <html>), a colour palette (`data-palette` on <html>, colours in index.css), the text size (the
 * root font size, which every rem-based size follows), the widths of the page and of the file list
 * next to a diff (CSS variables, defaults in index.css), and the colours of the diff viewer.
 */

import { useEffect, useSyncExternalStore } from "react";

/** Also read by the inline script in index.html, which applies all of them before the first paint. */
const THEME_KEY = "redpaw-theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

export const THEMES = { system: "System", light: "Light", dark: "Dark" } as const;
export type ThemeChoice = keyof typeof THEMES;

/** A setting with a few named choices, stored under `key`. */
export interface Setting<K extends string> {
  key: string;
  labels: Record<K, string>;
  fallback: K;
}

/**
 * A setting with a few named sizes, applied as a style property of <html>. The fallback removes
 * the property, so the stylesheet's value applies. Keep the values in step with index.html.
 */
interface SizeSetting<K extends string> extends Setting<K> {
  property: string;
  values: Record<K, string>;
}

/** Colours of the whole page, each with a light and a dark variant; keep in step with index.css. */
export const PALETTE: Setting<"neutral" | "slate" | "rust" | "forest"> = {
  key: "redpaw-palette",
  labels: { neutral: "Neutral", slate: "Slate", rust: "Rust", forest: "Forest" },
  fallback: "neutral",
};

/** Syntax colours of the diff viewer, each a pair of light and dark themes (components/Diff.tsx). */
export const DIFF_SYNTAX: Setting<"pierre" | "github" | "one" | "solarized" | "catppuccin" | "vitesse"> = {
  key: "redpaw-diff-syntax",
  labels: {
    pierre: "Pierre",
    github: "GitHub",
    one: "One",
    solarized: "Solarized",
    catppuccin: "Catppuccin",
    vitesse: "Vitesse",
  },
  fallback: "pierre",
};

/** How changes inside a changed line are marked in the diff viewer (`lineDiffType` of @pierre/diffs). */
export const DIFF_WORDS: Setting<"word-alt" | "char" | "none"> = {
  key: "redpaw-diff-words",
  labels: { "word-alt": "Words", char: "Characters", none: "Off" },
  fallback: "word-alt",
};

/** Colours of added and removed lines in the diff viewer. */
export const DIFF_CHANGES: Setting<"classic" | "colorblind"> = {
  key: "redpaw-diff-changes",
  labels: { classic: "Green and red", colorblind: "Blue and orange" },
  fallback: "classic",
};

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

function readSetting<K extends string>(setting: Setting<K>): K {
  const stored = read(setting.key);
  return stored !== null && Object.hasOwn(setting.labels, stored) ? (stored as K) : setting.fallback;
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

/** The choice made in this browser for one setting. */
export function useSetting<K extends string>(setting: Setting<K>): K {
  return useSyncExternalStore(
    subscribe,
    () => readSetting(setting),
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

/** Make a choice for one setting, and remember it in this browser. */
export function setSetting<K extends string>(setting: Setting<K>, value: K): void {
  write(setting.key, value === setting.fallback ? null : value);
}

function applySize<K extends string>(setting: SizeSetting<K>, size: K): void {
  const style = document.documentElement.style;
  if (size === setting.fallback) style.removeProperty(setting.property);
  else style.setProperty(setting.property, setting.values[size]);
}

/** Keep <html> in step with the theme, palette and sizes. Call once, at the root. */
export function useApplyTheme(): void {
  const dark = useDark();
  const palette = useSetting(PALETTE);
  const fontSize = useSetting(FONT_SIZE);
  const pageWidth = useSetting(PAGE_WIDTH);
  const fileListWidth = useSetting(FILE_LIST_WIDTH);
  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);
  useEffect(() => {
    if (palette === PALETTE.fallback) delete document.documentElement.dataset.palette;
    else document.documentElement.dataset.palette = palette;
  }, [palette]);
  useEffect(() => applySize(FONT_SIZE, fontSize), [fontSize]);
  useEffect(() => applySize(PAGE_WIDTH, pageWidth), [pageWidth]);
  useEffect(() => applySize(FILE_LIST_WIDTH, fileListWidth), [fileListWidth]);
}
