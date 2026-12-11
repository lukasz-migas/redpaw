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
 * that is not a file goes on to the next handler, as `serveStatic` does.
 */
export function assetHandler(keys: string[], read: (key: string) => ArrayBuffer): MiddlewareHandler {
  const files = new Set(keys.filter((key) => key.startsWith(ASSET_PREFIX)));
  return async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    const file = c.req.path.endsWith("/") ? `${c.req.path}index.html` : c.req.path;
    const key = `${ASSET_PREFIX}${file.slice(1)}`;
    if (!files.has(key)) return next();
    c.header("Content-Type", getMimeType(file) ?? "application/octet-stream");
    if (c.req.method === "HEAD") return c.body(null);
    return c.body(read(key));
  };
}

/** The handler for the web app, or null when there is no build to serve. */
export function webApp(dist: string): MiddlewareHandler | null {
  if (isSea()) return withPolicy(assetHandler(getAssetKeys(), (key) => getAsset(key)));
  return existsSync(dist) ? withPolicy(serveStatic({ root: dist })) : null;
}
