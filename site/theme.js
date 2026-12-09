const picker = /** @type {HTMLFieldSetElement} */ (document.querySelector(".theme"));
const choices = picker.querySelectorAll("input");
const root = document.documentElement;
const preference = matchMedia("(prefers-color-scheme: dark)");
const key = "redpaw-site-theme";

function showTheme() {
  const mode = root.dataset.themeMode ?? "system";
  root.dataset.theme = mode === "system" ? (preference.matches ? "dark" : "light") : mode;
}

for (const choice of choices) choice.checked = choice.value === root.dataset.themeMode;
showTheme();

picker.addEventListener("change", () => {
  const selected = picker.querySelector("input:checked");
  if (!(selected instanceof HTMLInputElement)) return;
  const mode = selected.value;
  root.dataset.themeMode = mode;
  showTheme();
  try {
    if (mode === "system") localStorage.removeItem(key);
    else localStorage.setItem(key, mode);
  } catch {
    // Keep the new theme for this visit.
  }
});

preference.addEventListener("change", showTheme);
picker.hidden = false;
