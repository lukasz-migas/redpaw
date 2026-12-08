/** The board: its snapshot and live updates, the settings, the response cache, and a refresh. */

import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { Config } from "../../shared/types.ts";
import type { AppEnv } from "../app.ts";
import { isRecord, normaliseConfig } from "../config.ts";
import type { RouteContext } from "./shared.ts";

/** Register the routes of the board and its settings. */
export function boardRoutes(app: Hono<AppEnv>, { board, cache, remote }: RouteContext): void {
  /** Open event streams, told when the settings change. */
  const configWatchers = new Set<(config: Config) => void>();

  app.get("/api/snapshot", (c) => c.json(board.snapshot));

  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      const device = c.get("device");
      let unwatch: (() => void) | undefined;
      // watched before the first write: a browser that leaves during it would otherwise never be noticed
      const closed = new Promise<void>((resolve) => {
        stream.onAbort(resolve);
        // a revoked device stops getting updates at once, not when it next reconnects
        if (device) unwatch = remote.onChange(() => !remote.has(device.id) && resolve());
      });
      // subscribed before the snapshot is sent, so no update falls between the two
      const unsubscribe = board.subscribe((patch) => {
        void stream.writeSSE({ event: "patch", data: JSON.stringify(patch) });
      });
      const sendConfig = (config: Config) => void stream.writeSSE({ event: "config", data: JSON.stringify(config) });
      configWatchers.add(sendConfig);
      try {
        await stream.writeSSE({ event: "snapshot", data: JSON.stringify(board.snapshot) });
        // also on every reconnect, so a page that slept never keeps settings older than the server's
        sendConfig(board.config);
        await closed;
      } finally {
        unwatch?.();
        unsubscribe();
        configWatchers.delete(sendConfig);
      }
    }),
  );

  app.get("/api/config", (c) => c.json(board.config));

  /**
   * Change the settings the body names and keep the rest, so a page with an old copy of the
   * settings cannot undo what was changed elsewhere since. Every open page hears the result.
   */
  app.put("/api/config", async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body)) return c.json({ error: "The body must be a JSON object" }, 400);
    const config = normaliseConfig({ ...board.config, ...body });
    board.setConfig(config);
    for (const watcher of configWatchers) watcher(config);
    return c.json(config);
  });

  /** Size of the response cache, by kind of entry. */
  app.get("/api/cache", (c) => c.json(cache.stats()));

  /** Empty the response cache. Settings and paired devices are kept in files of their own. */
  app.post("/api/cache/clear", (c) => {
    cache.clear();
    return c.json(cache.stats());
  });

  app.post("/api/refresh", async (c) => {
    await board.refresh();
    return c.json({ ok: true });
  });
}
