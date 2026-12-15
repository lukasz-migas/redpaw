/**
 * The built web app: embedded in the single executable (ADR 0015), or a `dist/` folder on disk when
 * run from the repo or the npm package.
 */

import { existsSync } from "node:fs";
import { getAsset, getAssetKeys, isSea } from "node:sea";
import { serveStatic } from "@hono/node-server/serve-static";
import type { MiddlewareHandler } from "hono";
import { getMimeType } from "hono/utils/mime";

/** Prefix of the web app's files among the single executable's assets. */
export const ASSET_PREFIX = "dist/";

/**
 * The Content-Security-Policy of the web app's files. The page shows text, diffs and pictures from
 * GitHub and from repos, so nothing in it may run a script that is not one of the app's own files
 * (the theme script before the first paint is public/theme-init.js, not inline). Styles may be
 * inline: React, Radix and the diff viewer set them. Pictures come from the app (and its
 * `/api/image` proxy for GitHub uploads), `data:` (notebook outputs), `blob:` (the picture diff) and
 * GitHub's own image hosts, the same hosts as `isAllowedImageUrl` in src/shared/markdown.ts.
 * `npm run dev` serves the page from Vite, without this policy.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://github.com https://*.githubusercontent.com",
  "connect-src 'self'",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join("; ");

/** A handler for web files that adds the Content-Security-Policy to every file it serves itself. */
export function withPolicy(handler: MiddlewareHandler): MiddlewareHandler {
  return async (c, next) => {
    let passed = false;
    const response = await handler(c, async () => {
      passed = true;
      await next();
    });
    // what a later handler answered (the API) keeps its own headers
    if (!passed && response) response.headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY);
    return response;
  };
}

/**
 * Serve files from a set of embedded assets, keyed `dist/<path>`. `/` is `index.html`; anything
 * that is not a file goes on to the next handler, as `serveStatic` does. A single byte range is
 * answered with its part (206), which Safari needs to play a video.
 */
export function assetHandler(keys: string[], read: (key: string) => ArrayBuffer): MiddlewareHandler {
  const files = new Set(keys.filter((key) => key.startsWith(ASSET_PREFIX)));
  return async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    const file = c.req.path.endsWith("/") ? `${c.req.path}index.html` : c.req.path;
    const key = `${ASSET_PREFIX}${file.slice(1)}`;
    if (!files.has(key)) return next();
    c.header("Content-Type", getMimeType(file) ?? "application/octet-stream");
    c.header("Accept-Ranges", "bytes");
    if (c.req.method === "HEAD") return c.body(null);
    const body = read(key);
    const range = byteRange(c.req.header("Range"), body.byteLength);
    if (range === undefined) return c.body(body);
    if (range === null) {
      c.header("Content-Range", `bytes */${body.byteLength}`);
      return c.body(null, 416);
    }
    const [start, end] = range;
    c.header("Content-Range", `bytes ${start}-${end}/${body.byteLength}`);
    return c.body(body.slice(start, end + 1), 206);
  };
}

/**
 * The first and last byte of a `Range: bytes=a-b`, `bytes=a-` or `bytes=-n` header in a file of
 * `size` bytes; null when it starts past the end; undefined when there is no single range to
 * answer, so the whole file is sent.
 */
function byteRange(header: string | undefined, size: number): [number, number] | null | undefined {
  const match = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return undefined;
  const [, from = "", to = ""] = match;
  if (from === "" && to === "") return undefined;
  if (from === "") {
    const suffix = Number(to);
    return suffix === 0 || size === 0 ? null : [Math.max(0, size - suffix), size - 1];
  }
  const start = Number(from);
  if (start >= size) return null;
  const end = to === "" ? size - 1 : Math.min(Number(to), size - 1);
  return end < start ? undefined : [start, end];
}

/** The handler for the web app, or null when there is no build to serve. */
export function webApp(dist: string): MiddlewareHandler | null {
  if (isSea()) return withPolicy(assetHandler(getAssetKeys(), (key) => getAsset(key)));
  return existsSync(dist) ? withPolicy(serveStatic({ root: dist })) : null;
}
