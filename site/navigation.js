if ("navigation" in window && /^https?:$/.test(location.protocol)) {
  const main = /** @type {HTMLElement} */ (document.querySelector("main"));
  const wordmark = /** @type {HTMLAnchorElement} */ (document.querySelector(".wordmark"));
  const links = /** @type {NodeListOf<HTMLAnchorElement>} */ (document.querySelectorAll(".site-header nav a"));
  const routes = new Set([wordmark.pathname]);

  // The header survives navigation between the project root and its subdirectories.
  wordmark.setAttribute("href", wordmark.href);
  for (const link of links) {
    routes.add(link.pathname);
    link.setAttribute("href", link.href);
  }
  for (const asset of document.querySelectorAll("link")) {
    asset.setAttribute("href", asset.href);
  }
  const logo = wordmark.querySelector("img");
  if (logo) logo.setAttribute("src", logo.src);

  window.navigation.addEventListener("navigate", (event) => {
    const destination = new URL(event.destination.url);
    if (
      !event.canIntercept ||
      event.hashChange ||
      event.downloadRequest !== null ||
      event.formData ||
      event.navigationType === "reload" ||
      destination.origin !== location.origin ||
      !routes.has(destination.pathname)
    ) {
      return;
    }

    event.intercept({
      focusReset: "manual",
      scroll: destination.hash ? "manual" : "after-transition",
      async handler() {
        try {
          const response = await fetch(destination, { signal: event.signal });
          if (!response.ok || response.redirected) throw new Error("Page unavailable");
          const page = document.createElement("template");
          page.innerHTML = await response.text();
          const nextMain = page.content.querySelector("main");
          const nextTitle = page.content.querySelector("title");
          if (!nextMain || !nextTitle) throw new Error("Page content unavailable");
          if (event.signal.aborted) return;

          document.querySelector(".media-dialog[open]")?.close();
          document.title = nextTitle.textContent;
          main.replaceChildren(...nextMain.childNodes);
          for (const link of links) {
            if (link.pathname === destination.pathname) link.setAttribute("aria-current", "page");
            else link.removeAttribute("aria-current");
          }
          main.dispatchEvent(new Event("docs:page-change"));
          const section = destination.hash && document.getElementById(decodeURIComponent(destination.hash.slice(1)));
          if (section) {
            if (!section.hasAttribute("tabindex")) section.tabIndex = -1;
            section.focus({ preventScroll: true });
            section.scrollIntoView();
          } else {
            main.focus({ preventScroll: true });
            if (destination.hash) event.scroll();
          }
        } catch {
          if (!event.signal.aborted) location.reload();
        }
      },
    });
  });
}
