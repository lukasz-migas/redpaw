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
