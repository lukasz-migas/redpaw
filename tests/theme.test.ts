import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  isDarkTheme,
  isNamedTheme,
  PALETTE,
  PULL_ABOUT,
  readSetting,
  setSetting,
  THEMES,
  type ThemeChoice,
} from "../src/web/theme.ts";

const named = (Object.keys(THEMES) as ThemeChoice[]).filter(isNamedTheme);

describe("themes", () => {
  it("tells named themes from system, light and dark", () => {
    expect(isNamedTheme("system")).toBe(false);
    expect(isNamedTheme("light")).toBe(false);
    expect(isNamedTheme("dark")).toBe(false);
    expect(isNamedTheme("dracula")).toBe(true);
  });

  it("knows which themes are light", () => {
    expect(isDarkTheme("light")).toBe(false);
    expect(isDarkTheme("solarized-light")).toBe(false);
    expect(isDarkTheme("dark")).toBe(true);
    expect(isDarkTheme("monokai")).toBe(true);
  });

  it("is listed in the script that applies it before the first paint, as light or dark", () => {
    const script = readFileSync(new URL("../public/theme-init.js", import.meta.url), "utf8");
    const list = (name: string) => JSON.parse(script.match(new RegExp(`const ${name} = (\\[.*?\\]);`))?.[1] ?? "null");
    const choices = (Object.keys(THEMES) as ThemeChoice[]).filter(
      (theme): theme is Exclude<ThemeChoice, "system"> => theme !== "system",
    );
    expect(list("light")).toEqual(choices.filter((theme) => !isDarkTheme(theme)));
    expect(list("dark")).toEqual(choices.filter((theme) => isDarkTheme(theme)));
  });

  it("loads the theme script from its own file in <head>, before the app, with no inline script", () => {
    const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
    const head = html.slice(0, html.indexOf("</head>"));
    // no defer or async: it must run before the first paint
    expect(head).toContain('<script src="/theme-init.js"></script>');
    // the Content-Security-Policy (src/server/webApp.ts) allows no inline script
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/);
  });

  it("has colours in the stylesheet for every named theme", () => {
    const css = readFileSync(new URL("../src/web/index.css", import.meta.url), "utf8");
    for (const theme of named) expect(css).toContain(`[data-theme="${theme}"] {`);
  });

  it("applies the Redpaw palette to both the page and settings previews in light and dark", () => {
    const css = readFileSync(new URL("../src/web/index.css", import.meta.url), "utf8");
    expect(css).toContain(':root:not(.dark)[data-palette="redpaw"],');
    expect(css).toContain('[data-theme="light"][data-palette="redpaw"] {');
    expect(css).toContain(':root.dark[data-palette="redpaw"],');
    expect(css).toContain('[data-theme="dark"][data-palette="redpaw"] {');
  });

  it("uses the default palette before paint and respects saved palettes and named themes", () => {
    const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
    const script = readFileSync(new URL("../public/theme-init.js", import.meta.url), "utf8");
    const initialPalette = html.match(/<html[^>]+data-palette="([^"]+)"/)?.[1];
    expect(initialPalette).toBe(PALETTE.fallback);

    for (const [saved, theme, expected] of [
      [null, null, PALETTE.fallback],
      ["unknown", null, PALETTE.fallback],
      ["neutral", null, "neutral"],
      ["forest", "dark", "forest"],
      ["rust", "dracula", undefined],
    ]) {
      const dataset = { palette: initialPalette };
      runInNewContext(script, {
        localStorage: {
          getItem: (key: string) => (key === PALETTE.key ? saved : key === "redpaw-theme" ? theme : null),
        },
        matchMedia: () => ({ matches: false }),
        document: { documentElement: { dataset, classList: { toggle: () => {} } } },
      });
      expect(dataset.palette).toBe(expected);
    }
  });
});

describe("settings", () => {
  it("still applies a choice on this page when the browser's storage is blocked", () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked, removeItem: blocked });
    try {
      setSetting(PULL_ABOUT, "summary");
      expect(readSetting(PULL_ABOUT)).toBe("summary");
      setSetting(PULL_ABOUT, "description");
      expect(readSetting(PULL_ABOUT)).toBe("description");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("follows a choice another tab stored after this page made its own", () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    });
    try {
      setSetting(PULL_ABOUT, "summary");
      stored.set(PULL_ABOUT.key, "description"); // another tab
      expect(readSetting(PULL_ABOUT)).toBe("description");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
