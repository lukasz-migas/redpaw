import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { releaseDay, WHATS_NEW } from "../src/web/whatsNew.ts";

const source = new URL("./", import.meta.url);
const output = new URL("../build/site/", import.meta.url);
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "long", timeZone: "UTC" });
const repo = "https://github.com/lukasz-migas/redpaw";
const pages = {
  home: "Home",
  install: "Install",
  guides: "Guides",
  features: "Features",
  changelog: "Changelog",
  privacy: "Privacy",
  support: "Support",
  faq: "FAQ",
} as const;

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

const screenshots = new Set<string>();

function findScreenshot(name: string): string | undefined {
  return [`${name}.webp`, `${name}.png`, `${name}.jpg`].find((candidate) =>
    existsSync(new URL(`media/${candidate}`, source)),
  );
}

function renderScreenshot(base: string, name: string, caption: string): string {
  const light = findScreenshot(`${name}-light`);
  const dark = findScreenshot(`${name}-dark`);
  const shared = light || dark ? undefined : findScreenshot(name);
  const title = escapeHtml(caption);
  function image(file: string, theme?: "light" | "dark"): string {
    screenshots.add(file);
    const variant = theme ? ` data-screenshot-theme="${theme}"` : "";
    return `<img src="${base}media/${file}" alt="${title}" loading="lazy"${variant} />`;
  }
  const images = light && dark ? image(light, "light") + image(dark, "dark") : shared ? image(shared) : "";
  if (!images) throw new Error(`Screenshot "${name}" needs both light and dark variants or a shared image.`);
  return `<figure class="screenshot">
    <button type="button" class="media-slot media-preview" data-caption="${title}" aria-label="Enlarge screenshot for ${title}" disabled>${images}<span>Enlarge screenshot</span></button>
    <figcaption>${title}</figcaption>
  </figure>`;
}

const changelog =
  WHATS_NEW.map(({ id, items }) => {
    const day = releaseDay(id);
    const date = escapeHtml(dateFormat.format(new Date(day)));
    const notes = items
      .map(({ title, text, pullRequests }) => {
        const links = pullRequests
          ?.map(
            (number) => `<a href="${repo}/pull/${number}" aria-label="Pull request ${number} on GitHub">#${number}</a>`,
          )
          .join("");
        return `<li>
          <div class="release-heading"><h3>${escapeHtml(title)}</h3>${links ? `<div class="pr-links">${links}</div>` : ""}</div>
          <p>${escapeHtml(text)}</p>
        </li>`;
      })
      .join("\n");
    return `<section class="frame release" id="${escapeHtml(id)}">
      <h2><time datetime="${escapeHtml(day)}">${date}</time></h2>
      <ul class="release-notes">${notes}</ul>
    </section>`;
  }).join("\n") || "<p>There are no update notes yet.</p>";

const template = await readFile(new URL("layout.html", source), "utf8");
const rendered = await Promise.all(
  Object.entries(pages).map(async ([page, label]) => {
    const base = page === "home" ? "./" : "../";
    const dir = page === "home" ? output : new URL(`${page}/`, output);
    const nav = Object.entries(pages)
      .filter(([slug]) => slug !== "home")
      .map(([slug, name]) => `<a href="${base}${slug}/"${slug === page ? ' aria-current="page"' : ""}>${name}</a>`)
      .join("\n");
    const body =
      page === "changelog"
        ? `<div class="frame page-heading"><h1>Changelog</h1></div>${changelog}`
        : await readFile(new URL(`pages/${page}.html`, source), "utf8");
    const content = body.replace(/\{\{media:([a-z-]+)\|([^}]+)\}\}/g, (_, name: string, caption: string) =>
      renderScreenshot(base, name, caption),
    );
    const fields = {
      base,
      nav,
      content,
      title: page === "home" ? "redpaw | A local dashboard for your Git repositories" : `${label} | redpaw`,
    };
    const html = template.replace(
      /\{\{(base|nav|content|title)\}\}/g,
      (_, field: keyof typeof fields) => fields[field],
    );
    return { dir, html };
  }),
);
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await Promise.all([
  ...rendered.map(async ({ dir, html }) => {
    await mkdir(dir, { recursive: true });
    await writeFile(new URL("index.html", dir), html);
  }),
  copyFile(new URL("site.css", source), new URL("site.css", output)),
  copyFile(new URL("theme.js", source), new URL("theme.js", output)),
  copyFile(new URL("media.js", source), new URL("media.js", output)),
  copyFile(new URL("navigation.js", source), new URL("navigation.js", output)),
  copyFile(new URL("../public/favicon-tab.svg", source), new URL("redpaw.svg", output)),
  copyFile(new URL("../docs/logos/05b-icon-forest.svg", source), new URL("mascot.svg", output)),
]);
if (screenshots.size > 0) {
  const media = new URL("media/", output);
  await mkdir(media, { recursive: true });
  await Promise.all([...screenshots].map((file) => copyFile(new URL(`media/${file}`, source), new URL(file, media))));
}
