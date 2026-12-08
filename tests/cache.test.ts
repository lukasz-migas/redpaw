import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache, loadConfig, normaliseConfig, saveConfig } from "../src/server/config.ts";
import { Remote } from "../src/server/remote.ts";
import type { CacheStats } from "../src/shared/types.ts";

const DAY = 86_400_000;
const MB = 1024 * 1024;

let home = "";
const tempHome = () => {
  home = mkdtempSync(path.join(os.tmpdir(), "redpaw-cache-"));
  return home;
};

afterEach(() => {
  vi.useRealTimers();
  if (home) rmSync(home, { recursive: true, force: true });
  home = "";
});

const entries = (cache: Cache) => Object.fromEntries(cache.stats().kinds.map((kind) => [kind.label, kind.entries]));

describe("Cache retention", () => {
  it("drops each kind of entry after its own age, and never the board snapshot", () => {
    const cache = new Cache(":memory:");
    cache.set("job3:o/r:1", { log: [] });
    cache.set("junit:o/r:1:1", []);
    cache.set("etag:/repos/o/r/branches", { etag: "x", body: [] });
    cache.set("summary:pull:o/r:abc", { text: "t" });
    cache.set("snapshot", { viewer: "me" });
    cache.set("something:else", 1);

    cache.prune(Date.now() + 8 * DAY);
    expect(cache.get("etag:/repos/o/r/branches")).toBeNull();
    expect(cache.get("job3:o/r:1")).not.toBeNull();

    cache.prune(Date.now() + 15 * DAY);
    expect(cache.get("job3:o/r:1")).toBeNull();
    expect(cache.get("junit:o/r:1:1")).toBeNull();
    expect(cache.get("summary:pull:o/r:abc")).not.toBeNull();

    cache.prune(Date.now() + 91 * DAY);
    expect(cache.get("summary:pull:o/r:abc")).toBeNull();
    expect(cache.get("something:else")).toBeNull();
    expect(cache.get("snapshot")).toEqual({ viewer: "me" });
  });

  it("drops the oldest entries of a kind that grows past its size limit", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const cache = new Cache(":memory:");
    const big = "x".repeat(4 * MB);
    for (const [i, key] of ["other:a", "other:b", "other:c"].entries()) {
      vi.setSystemTime(1_000_000 + i);
      cache.set(key, big);
    }
    cache.set("summary:commit:abc", { text: "kept" });
    cache.prune();
    // the "Other" kind keeps 10 MB: the newest two
    expect(cache.get("other:a")).toBeNull();
    expect(cache.get("other:b")).not.toBeNull();
    expect(cache.get("other:c")).not.toBeNull();
    expect(cache.get("summary:commit:abc")).not.toBeNull();
  });

  it("upgrades a file written before entries were dated, keeping its rows until they age", () => {
    const file = path.join(tempHome(), "cache.db");
    const old = new DatabaseSync(file);
    old.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    old.prepare("INSERT INTO kv (key, value) VALUES (?, ?)").run("job2:o/r:1", JSON.stringify({ old: true }));
    old.prepare("INSERT INTO kv (key, value) VALUES (?, ?)").run("summary:commit:abc", JSON.stringify({ text: "t" }));
    old.close();

    const cache = new Cache(file);
    expect(cache.get("job2:o/r:1")).toEqual({ old: true });
    expect(entries(cache)["CI job reports"]).toBe(1);
    cache.prune(Date.now() + 15 * DAY);
    expect(cache.get("job2:o/r:1")).toBeNull();
    expect(cache.get("summary:commit:abc")).toEqual({ text: "t" });

    const check = new DatabaseSync(file);
    expect(check.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum).toBe(2); // incremental
    check.close();
  });
});

describe("clearing the cache", () => {
  it("empties cache.db and shrinks it, leaving the settings and paired devices alone", async () => {
    const previous = process.env.REDPAW_HOME;
    process.env.REDPAW_HOME = tempHome();
    try {
      saveConfig(normaliseConfig({ remoteOnly: ["o/r"], editor: "zed" }));
      const config = readFileSync(path.join(home, "config.json"), "utf8");
      const remoteFile = path.join(home, "remote.json");
      const remote = new Remote(4318, remoteFile);
      remote.setAccess({ lan: true });
      const token = remote.pair(remote.startPairing().code, "Phone") as string;
      const devices = readFileSync(remoteFile, "utf8");

      const cache = new Cache(path.join(home, "cache.db"));
      for (let i = 0; i < 20; i++) cache.set(`job3:o/r:${i}`, { log: ["x".repeat(100_000)] });
      cache.set("summary:commit:abc", { text: "t" });
      const before = cache.stats().bytes;

      const board = { snapshot: { remote: {}, local: [] }, config: {} } as unknown as Board;
      const app = createApp(board, cache, {} as CiProvider, remote);
      const headers = { host: "localhost", "content-type": "application/json" };
      const shown = await app.request("/api/cache", { headers }, { local: true });
      expect(((await shown.json()) as CacheStats).bytes).toBe(before);

      const response = await app.request("/api/cache/clear", { method: "POST", headers, body: "{}" }, { local: true });
      expect(response.status).toBe(200);
      const after = (await response.json()) as CacheStats;
      expect(after.kinds.every((kind) => kind.entries === 0)).toBe(true);
      expect(after.bytes).toBeLessThan(before / 10);
      expect(cache.get("summary:commit:abc")).toBeNull();

      expect(readFileSync(path.join(home, "config.json"), "utf8")).toBe(config);
      expect(loadConfig()).toMatchObject({ remoteOnly: ["o/r"], editor: "zed" });
      expect(readFileSync(remoteFile, "utf8")).toBe(devices);
      const reloaded = new Remote(4318, remoteFile);
      expect(reloaded.lan).toBe(true);
      expect(reloaded.verify(token)).toMatchObject({ name: "Phone" });
    } finally {
      if (previous === undefined) delete process.env.REDPAW_HOME;
      else process.env.REDPAW_HOME = previous;
    }
  });
});
