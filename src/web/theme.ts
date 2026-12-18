/**
 * Look of the page, kept per browser: light, dark, the system's theme or a named theme such as
 * Dracula (the `dark` class and, for a named theme, `data-theme` on <html>), a colour palette for
 * light and dark (`data-palette` on <html>, colours in index.css), the text size (the
 * root font size, which every rem-based size follows), the widths of the page and of the file list
 * next to a diff (CSS variables, defaults in index.css), and the colours of the diff viewer.
 */

import { useEffect, useSyncExternalStore } from "react";

/** Also read by the inline script in index.html, which applies all of them before the first paint. */
const THEME_KEY = "redpaw-theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

/**
 * The themes to pick from. Light and dark follow the palette; the named ones bring their own colours
 * (`[data-theme]` in index.css). Keep the names in step with index.css and index.html.
 */
export const THEMES = {
  system: "System",
  light: "Light",
  dark: "Dark",
  ayu: "Ayu",
  catppuccin: "Catppuccin",
  dracula: "Dracula",
  gruvbox: "Gruvbox",
  monokai: "Monokai",
  nord: "Nord",
  "one-dark": "One Dark",
  "redpaw-dark": "Redpaw Dark",
  "solarized-light": "Solarized Light",
  synthwave: "Synthwave '84",
  "tokyo-night": "Tokyo Night",
} as const;
export type ThemeChoice = keyof typeof THEMES;

/** The named themes with a light background; every other named theme is dark. Keep in step with index.html. */
const LIGHT_THEMES: ReadonlySet<ThemeChoice> = new Set(["light", "solarized-light"]);

/** True for a theme with colours of its own, which the palette does not change. */
export function isNamedTheme(theme: ThemeChoice): boolean {
  return theme !== "system" && theme !== "light" && theme !== "dark";
}

/** True when the theme has a dark background; the system theme follows the device. */
export function isDarkTheme(theme: Exclude<ThemeChoice, "system">): boolean {
  return !LIGHT_THEMES.has(theme);
}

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
export const PALETTE: Setting<"redpaw" | "neutral" | "slate" | "rust" | "forest"> = {
  key: "redpaw-palette",
  labels: { redpaw: "Redpaw", neutral: "Neutral", slate: "Slate", rust: "Rust", forest: "Forest" },
  fallback: "redpaw",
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

/** Unified or side-by-side diffs, as last picked on any page with a diff. */
export const DIFF_LAYOUT: Setting<"unified" | "split"> = {
  key: "redpaw-diff-layout",
  labels: { unified: "Unified", split: "Side by side" },
  fallback: "unified",
};

/** Long lines of a diff: scrolled sideways, or wrapped (`overflow` of @pierre/diffs). */
export const DIFF_WRAP: Setting<"scroll" | "wrap"> = {
  key: "redpaw-diff-wrap",
  labels: { scroll: "Scroll", wrap: "Wrap" },
  fallback: "scroll",
};

/** Lines whose only change is whitespace: shown as changed, or as unchanged (see hideWhitespace). */
export const DIFF_WHITESPACE: Setting<"show" | "hide"> = {
  key: "redpaw-diff-whitespace",
  labels: { show: "Show", hide: "Hide" },
  fallback: "show",
};

/** The list of files beside the diff of a pull request. */
export const PULL_FILE_TREE: Setting<"shown" | "hidden"> = {
  key: "redpaw-pull-file-tree",
  labels: { shown: "Shown", hidden: "Hidden" },
  fallback: "shown",
};

/** Whether the repository Commits tab displays its Git graph. */
export const COMMIT_GRAPH: Setting<"shown" | "hidden"> = {
  key: "redpaw-commit-graph",
  labels: { shown: "Shown", hidden: "Hidden" },
  fallback: "shown",
};

/** The tab a pull request page opens on, as last picked on any pull request. */
export const PULL_TAB: Setting<"conversation" | "files" | "checks"> = {
  key: "redpaw-pull-tab",
  labels: { conversation: "Conversation", files: "Files changed", checks: "Checks" },
  fallback: "conversation",
};

/** What a pull request page shows at its top while AI summaries are on, as last picked. */
export const PULL_ABOUT: Setting<"description" | "summary"> = {
  key: "redpaw-pull-about",
  labels: { description: "Description", summary: "AI summary" },
  fallback: "description",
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

/** What this page could not store because the browser's storage is blocked or full. */
const written = new Map<string, string | null>();

function read(key: string): string | null {
  if (written.has(key)) return written.get(key) ?? null;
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
    written.delete(key);
  } catch {
    written.set(key, value); // not remembered, but still applied for this page
  }
  for (const listener of listeners) listener();
}

function readTheme(): ThemeChoice {
  const stored = read(THEME_KEY);
  return stored !== null && Object.hasOwn(THEMES, stored) ? (stored as ThemeChoice) : "system";
}

function readDark(): boolean {
  const theme = readTheme();
  return theme === "system" ? window.matchMedia(DARK_QUERY).matches : isDarkTheme(theme);
}

/** The choice made in this browser for one setting, outside React. */
export function readSetting<K extends string>(setting: Setting<K>): K {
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

/** Pick a theme, and remember it in this browser. */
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
  const theme = useTheme();
  const dark = useDark();
  const palette = useSetting(PALETTE);
  const fontSize = useSetting(FONT_SIZE);
  const pageWidth = useSetting(PAGE_WIDTH);
  const fileListWidth = useSetting(FILE_LIST_WIDTH);
  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);
  useEffect(() => {
    const data = document.documentElement.dataset;
    if (isNamedTheme(theme)) data.theme = theme;
    else delete data.theme;
    // a named theme has its own colours, which a palette would override
    if (isNamedTheme(theme)) delete data.palette;
    else data.palette = palette;
  }, [theme, palette]);
  useEffect(() => applySize(FONT_SIZE, fontSize), [fontSize]);
  useEffect(() => applySize(PAGE_WIDTH, pageWidth), [pageWidth]);
  useEffect(() => applySize(FILE_LIST_WIDTH, fileListWidth), [fileListWidth]);
}
