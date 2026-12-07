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
  if (isSea()) return assetHandler(getAssetKeys(), (key) => getAsset(key));
  return existsSync(dist) ? serveStatic({ root: dist }) : null;
}
