/** What kind of file a path names, by its extension. Shared by the server routes and the diff views. */

/** Pictures a browser can show, with the content type each is served as. */
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};

/** Largest file served for a picture or rich diff. */
export const MAX_BLOB_BYTES = 10 * 1024 * 1024;
/**
 * Largest text file read to show the unchanged lines around a diff. All of it is highlighted in the
 * page, which stands still meanwhile: measured at 1.6 s for this size, and twice that for 1 MB.
 */
export const MAX_TEXT_BYTES = 512 * 1024;

function extension(path: string): string {
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** The content type of a picture a browser can show, or null for any other file. */
export function imageType(path: string): string | null {
  return IMAGE_TYPES[extension(path)] ?? null;
}

/** True for an SVG, which is a picture and text at once. */
export function isSvg(path: string): boolean {
  return extension(path) === "svg";
}

/** Text files the diff views can draw in a richer way than lines: notebook cells, rendered markdown, a table. */
export type RichKind = "notebook" | "markdown" | "table";

const RICH_KINDS: Record<string, RichKind> = {
  ipynb: "notebook",
  md: "markdown",
  markdown: "markdown",
  csv: "table",
  tsv: "table",
};

/** The rich view a file has, or null for none. */
export function richKind(path: string): RichKind | null {
  return RICH_KINDS[extension(path)] ?? null;
}

/**
 * The content type a file is served as for a diff, or null when the blob routes do not serve it.
 * Rich text files go out as plain text, so a browser never runs or renders them by itself.
 */
export function blobType(path: string): string | null {
  return imageType(path) ?? (richKind(path) ? "text/plain; charset=utf-8" : null);
}

/** Lock files of package managers, by file name. */
const LOCKFILES: ReadonlySet<string> = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "deno.lock",
  "Cargo.lock",
  "uv.lock",
  "poetry.lock",
  "Pipfile.lock",
  "pdm.lock",
  "pixi.lock",
  "Gemfile.lock",
  "composer.lock",
  "go.sum",
  "flake.lock",
  "mix.lock",
  "pubspec.lock",
  "Podfile.lock",
  "Package.resolved",
  "packages.lock.json",
  "gradle.lockfile",
]);

/** Names of files written by a tool rather than by hand: minified code, source maps, protobuf output. */
const GENERATED =
  /\.min\.(js|css)$|\.(js|mjs|cjs|css)\.map$|\.pb\.go$|_pb2\.pyi?$|\.g\.dart$|\.generated\.[^/]+$|(^|\/)__generated__\//;

/**
 * Whether a file is a lock file or generated, which a review rarely reads line by line, so its
 * diff starts closed; null for any other file.
 */
export function generatedKind(path: string): "lockfile" | "generated" | null {
  if (LOCKFILES.has(path.split("/").pop() ?? "")) return "lockfile";
  return GENERATED.test(path) ? "generated" : null;
}
