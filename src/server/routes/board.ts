/** The board: its snapshot and live updates, the settings, the response cache, and a refresh. */

import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { mergePatches, type SnapshotPatch } from "../../shared/snapshotPatch.ts";
import type { Config, Snapshot } from "../../shared/types.ts";
import type { AppEnv } from "../app.ts";
import { isRecord, normaliseConfig } from "../config.ts";
import { rootStatus } from "../git.ts";
import { githubUsage } from "../github.ts";
import { forgetGitHubHistory } from "../insights.ts";
import { setupTools, suggestFolders } from "../setup.ts";
import { attempt, type RouteContext, readBody } from "./shared.ts";

/** One server-sent event as Hono writes it. */
type SseEvent = { event: string; data: string; id?: string };

/** What an event stream sends after its snapshot. */
export interface EventSender {
  /** The whole snapshot, with the stream's id; the first event of a stream. */
  snapshot(snapshot: Snapshot, id: string): void;
  patch(change: SnapshotPatch): void;
  config(settings: Config): void;
  /** Only the id of the entry, null when the history was cleared: an open history reads its page again. */
  action(id: number | null): void;
}

/**
 * The events of one stream, written one at a time. What comes while the last write still waits for
 * the browser (a phone on a slow link, a stalled connection) is held and sent once that write is
 * through: patches merged into one, only the latest settings, and only the newest history entry.
 * Held kinds go out in the order they first came, so a stream of patches cannot hold back the
 * settings. A slow stream gets fewer, larger writes and a stalled one holds at most one of each
 * kind, never a growing queue.
 */
export function eventSender(writeSSE: (event: SseEvent) => Promise<unknown>): EventSender {
  let writing = false;
  /** What waits for the write on its way, by event; a Map keeps the order each kind first came in. */
  const held = new Map<"patch" | "config" | "action", unknown>();

  const write = (event: string, data: unknown, id?: string): void => {
    writing = true;
    void writeSSE({ event, data: JSON.stringify(data), id }).then(next, next);
  };
  const next = (): void => {
    writing = false;
    const first = held.entries().next();
    if (first.done) return;
    const [event, data] = first.value;
    held.delete(event);
    write(event, data);
  };
  const send = (event: "patch" | "config" | "action", data: unknown): void => {
    if (writing) held.set(event, data);
    else write(event, data);
  };

  return {
    snapshot: (snapshot, id) => write("snapshot", snapshot, id),
    patch: (change) => {
      const before = held.get("patch") as SnapshotPatch | undefined;
      send("patch", before ? mergePatches(before, change) : change);
    },
    config: (settings) => send("config", settings),
    action: (id) => send("action", { id }),
  };
}

/** Register the routes of the board and its settings. */
export function boardRoutes(app: Hono<AppEnv>, { board, cache, remote, history }: RouteContext): void {
  /** Open event streams, told when the settings change. */
  const configWatchers = new Set<(config: Config) => void>();
  /** How to tell the board that the page of an open event stream (by id) was shown or hidden. */
  const streams = new Map<string, (visible: boolean) => void>();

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
      const id = randomUUID();
      const send = eventSender((event) => stream.writeSSE(event));
      const listener = (patch: SnapshotPatch) => send.patch(patch);
      // subscribed before the snapshot is sent, so no update falls between the two
      const unsubscribe = board.subscribe(listener);
      streams.set(id, (visible) => board.setVisible(listener, visible));
      const sendConfig = (config: Config) => send.config(config);
      configWatchers.add(sendConfig);
      const unwatchHistory = history.subscribe((entry) => send.action(entry?.id ?? null));
      try {
        // the event id is the stream's, by which the page reports when it is hidden or shown again
        send.snapshot(board.snapshot, id);
        // also on every reconnect, so a page that slept never keeps settings older than the server's
        sendConfig(board.config);
        await closed;
      } finally {
        unwatch?.();
        unsubscribe();
        streams.delete(id);
        unwatchHistory();
        configWatchers.delete(sendConfig);
      }
    }),
  );

  /**
   * Say that the page of the event stream `{ id }` is shown or hidden (`{ visible }`). While every
   * page is hidden, GitHub is polled less often.
   */
  app.post("/api/events/visibility", async (c) => {
    const body = await readBody(c);
    if (typeof body.id !== "string" || typeof body.visible !== "boolean") {
      return c.json({ error: "Expected { id, visible }" }, 400);
    }
    const set = streams.get(body.id);
    if (!set) return c.json({ error: "No such event stream" }, 404);
    set(body.visible);
    return c.json({ ok: true });
  });

  /** The GitHub rate limits and what this server sent against them, for the settings. */
  app.get("/api/github-usage", (c) => c.json(githubUsage()));

  app.get("/api/config", (c) => c.json(board.config));

  /**
   * For the first run, apart so the quick one is not held up by the slow one: folders of clones
   * found in common places, and whether git, gh (logged in) and the AI CLIs are installed.
   */
  app.get("/api/setup/folders", (c) => attempt(c, 500, () => suggestFolders()));
  app.get("/api/setup/tools", (c) => attempt(c, 500, setupTools));
  /** Each folder to scan from the settings, with how many of its repos reach the board or why none. */
  app.get("/api/setup/roots", (c) => {
    const { roots, excluded } = board.config;
    return attempt(c, 500, () => Promise.all(roots.map((root) => rootStatus(root, excluded))));
  });

  /**
   * Change the settings the body names and keep the rest, so a page with an old copy of the
   * settings cannot undo what was changed elsewhere since. Every open page hears the result.
   */
  app.put("/api/config", async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isRecord(body)) return c.json({ error: "The body must be a JSON object" }, 400);
    if (isRecord(body.releaseAssets)) {
      const entries = Object.entries(body.releaseAssets).map(([slug, names]) => [slug.toLowerCase(), names]);
      body.releaseAssets = { ...board.config.releaseAssets, ...Object.fromEntries(entries) };
    }
    const config = normaliseConfig({ ...board.config, ...body });
    board.setConfig(config);
    for (const watcher of configWatchers) watcher(config);
    return c.json(config);
  });

  /**
   * Mark inbox items seen, as `{ items: [{ url, updatedAt }] }` with the time of the change the
   * viewer saw. Every open page hears it.
   */
  app.post("/api/inbox/seen", async (c) => {
    const body = await readBody(c);
    const items = (Array.isArray(body.items) ? body.items : []).flatMap((item: unknown) =>
      isRecord(item) &&
      typeof item.url === "string" &&
      typeof item.updatedAt === "string" &&
      !Number.isNaN(Date.parse(item.updatedAt))
        ? [{ url: item.url, updatedAt: new Date(item.updatedAt).toISOString() }]
        : [],
    );
    if (items.length === 0) return c.json({ error: "items must list each item's url and updatedAt" }, 400);
    board.markSeen(items);
    return c.json({ ok: true });
  });

  /**
   * Mark an item of the Next up queue, as `{ id, version, until }`: done at that version of it, or
   * snoozed until a time. `{ id, version: null }` brings it back. Every open page hears it.
   */
  app.post("/api/queue/mark", async (c) => {
    const { id, version, until = null } = await readBody(c);
    if (typeof id !== "string" || !id || id.length > 1_000) return c.json({ error: "id must name an item" }, 400);
    if (version === null) {
      board.markQueue(id, null);
      return c.json({ ok: true });
    }
    const time = typeof until === "string" ? Date.parse(until) : null;
    if (
      typeof version !== "string" ||
      version.length > 10_000 ||
      Number.isNaN(time) ||
      (until !== null && time === null)
    ) {
      return c.json({ error: "version must be the item's, and until a time or null" }, 400);
    }
    board.markQueue(id, { version, until: time === null ? null : new Date(time).toISOString() });
    return c.json({ ok: true });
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

  /** Refresh one board row, keyed by its GitHub slug or local-only clone path. */
  app.post("/api/repo/refresh", async (c) => {
    const { key } = await readBody(c);
    const refresh = typeof key === "string" ? board.refreshRepo(key) : null;
    // the Insights tab reads GitHub again too, rather than what it kept
    if (typeof key === "string") forgetGitHubHistory(key);
    if (!refresh) return c.json({ error: "key must name a repository on the board" }, 400);
    return attempt(c, 502, () => refresh);
  });
}
