import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isDarkTheme, isNamedTheme, THEMES, type ThemeChoice } from "../src/web/theme.ts";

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

  it("is listed in index.html, which applies it before the first paint, as light or dark", () => {
    const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
    const list = (name: string) => JSON.parse(html.match(new RegExp(`const ${name} = (\\[.*?\\]);`))?.[1] ?? "null");
    const choices = (Object.keys(THEMES) as ThemeChoice[]).filter(
      (theme): theme is Exclude<ThemeChoice, "system"> => theme !== "system",
    );
    expect(list("light")).toEqual(choices.filter((theme) => !isDarkTheme(theme)));
    expect(list("dark")).toEqual(choices.filter((theme) => isDarkTheme(theme)));
  });

  it("has colours in the stylesheet for every named theme", () => {
    const css = readFileSync(new URL("../src/web/index.css", import.meta.url), "utf8");
    for (const theme of named) expect(css).toContain(`[data-theme="${theme}"] {`);
  });
});
