// The saved theme and text size before the first paint, so the page does not flash (see src/web/theme.ts).
// index.html loads this file without defer or async from its <head>; it is a file of its own, not an
// inline script, so the app's Content-Security-Policy can say script-src 'self' (src/server/webApp.ts).
try {
  // the themes of THEMES in src/web/theme.ts, light ones first; tests/theme.test.ts checks they match
  const light = ["light", "solarized-light"];
  // biome-ignore format: kept on one line, which tests/theme.test.ts reads as JSON
  const dark = ["dark", "ayu", "catppuccin", "dracula", "gruvbox", "monokai", "nord", "one-dark", "redpaw-dark", "synthwave", "tokyo-night"];
  const stored = localStorage.getItem("redpaw-theme");
  // an unknown value is the system theme, as readTheme in src/web/theme.ts takes it
  const theme = light.includes(stored) || dark.includes(stored) ? stored : null;
  const isDark = theme ? dark.includes(theme) : matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.classList.toggle("dark", isDark);
  // a named theme brings its own colours, so no palette goes with it
  const named = theme && theme !== "light" && theme !== "dark";
  if (named) document.documentElement.dataset.theme = theme;
  const palette = localStorage.getItem("redpaw-palette");
  if (named) delete document.documentElement.dataset.palette;
  else if (["neutral", "slate", "rust", "forest"].includes(palette)) document.documentElement.dataset.palette = palette;
  const sizes = {
    "font-size": ["redpaw-font-size", { small: "14px", large: "18px" }],
    "--page-width": ["redpaw-page-width", { wide: "100rem", full: "100%" }],
    "--file-list-width": ["redpaw-file-list-width", { narrow: "16rem", wide: "32rem" }],
  };
  for (const [property, [key, values]] of Object.entries(sizes)) {
    const value = values[localStorage.getItem(key)];
    if (value) document.documentElement.style.setProperty(property, value);
  }
} catch {}
