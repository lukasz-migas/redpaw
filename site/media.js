const dialog = /** @type {HTMLDialogElement} */ (document.querySelector(".media-dialog"));
const title = /** @type {HTMLElement} */ (dialog.querySelector("h2"));
const content = /** @type {HTMLElement} */ (dialog.querySelector(".media-dialog-content"));
const main = /** @type {HTMLElement} */ (document.querySelector("main"));

function enablePreviews() {
  for (const preview of main.querySelectorAll("button")) {
    if (preview.classList.contains("media-preview")) preview.disabled = false;
  }
}

enablePreviews();
main.addEventListener("docs:page-change", enablePreviews);
main.addEventListener("click", (event) => {
  if (!(event.target instanceof Element)) return;
  const preview = event.target.closest(".media-preview");
  if (!(preview instanceof HTMLButtonElement)) return;
  title.textContent = preview.dataset.caption ?? "";
  const originals = Array.from(preview.querySelectorAll("img"), (thumbnail) => {
    const link = document.createElement("a");
    link.className = "media-original";
    link.href = thumbnail.src;
    link.target = "_blank";
    link.rel = "noreferrer";
    link.dataset.screenshotTheme = thumbnail.dataset.screenshotTheme ?? "";
    link.append(thumbnail.cloneNode(), "Open full-size image");
    return link;
  });
  content.replaceChildren(...originals);
  preview.focus();
  dialog.showModal();
});
