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
  const thumbnails = preview.querySelectorAll("img");
  if (thumbnails.length) {
    content.replaceChildren(...Array.from(thumbnails, (thumbnail) => thumbnail.cloneNode()));
  } else {
    const placeholder = document.createElement("p");
    placeholder.className = "media-slot";
    placeholder.textContent = "Screenshot placeholder";
    content.replaceChildren(placeholder);
  }
  preview.focus();
  dialog.showModal();
});
