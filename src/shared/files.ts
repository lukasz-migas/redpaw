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

/** Largest picture served for a diff. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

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
