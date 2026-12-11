import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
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

/** Size of the write-ahead log next to a cache file. */
const walBytes = (file: string) => (existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0);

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

  it("keeps an entry that is still in use, recording that at most once a day", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = 1_000_000_000;
    vi.setSystemTime(t0);
    const cache = new Cache(":memory:");
    cache.set("etag:/a", { etag: "x", body: 1 });
    cache.set("etag:/b", { etag: "y", body: 2 });
    vi.setSystemTime(t0 + 2 * DAY);
    cache.touch("etag:/a");
    vi.setSystemTime(t0 + 2 * DAY + 3_600_000);
    cache.touch("etag:/a"); // within a day of the last: not written
    cache.prune(t0 + 9 * DAY - 1_800_000);
    expect(cache.get("etag:/a")).not.toBeNull(); // last used under 7 days ago
    expect(cache.get("etag:/b")).toBeNull();
    cache.prune(t0 + 9 * DAY + 1_800_000);
    expect(cache.get("etag:/a")).toBeNull(); // the second touch did not move it
  });

  it("prunes on a write an hour after the last prune, even after one asked about a later time", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = 1_000_000_000;
    vi.setSystemTime(t0);
    const cache = new Cache(":memory:");
    cache.prune(t0 + 100 * DAY);
    const big = "x".repeat(4 * MB);
    vi.setSystemTime(t0 + 1);
    cache.set("other:a", big);
    vi.setSystemTime(t0 + 2);
    cache.set("other:b", big);
    expect(cache.get("other:a")).not.toBeNull(); // no prune within the hour
    vi.setSystemTime(t0 + 2 * 3_600_000);
    cache.set("other:c", big);
    expect(cache.get("other:a")).toBeNull(); // the "Other" kind keeps 10 MB
    expect(cache.get("other:c")).not.toBeNull();
  });

  it("prunes on a write when the clock went back past the last prune", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = 1_000_000_000;
    vi.setSystemTime(t0);
    const cache = new Cache(":memory:");
    const big = "x".repeat(4 * MB);
    for (const [i, key] of ["other:a", "other:b", "other:c"].entries()) {
      vi.setSystemTime(t0 + 1 + i);
      cache.set(key, big);
    }
    expect(cache.get("other:a")).not.toBeNull();
    vi.setSystemTime(t0 - DAY);
    cache.set("summary:commit:abc", { text: "t" });
    expect(cache.get("other:a")).toBeNull();
  });

  it("starts and writes even when tidying up fails", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exec = DatabaseSync.prototype.exec;
    const prepare = DatabaseSync.prototype.prepare;
    let failing = true;
    const fail = (sql: string) => {
      if (failing && (sql === "VACUUM" || sql.startsWith("SELECT key, written_at"))) {
        throw new Error("database or disk is full");
      }
    };
    const execSpy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
      fail(sql);
      return exec.call(this, sql);
    });
    const prepareSpy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      sql,
      ...rest
    ) {
      fail(sql);
      return prepare.call(this, sql, ...rest);
    });
    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000_000_000);
      const file = path.join(tempHome(), "cache.db");
      const cache = new Cache(file); // both the prune and the switch to incremental vacuum fail
      expect(error).toHaveBeenCalledWith(expect.stringContaining("Could not prune the cache"));
      expect(error).toHaveBeenCalledWith(expect.stringContaining("Could not compact the cache"));
      vi.setSystemTime(1_000_000_000 + 2 * 3_600_000);
      cache.set("etag:/a", { etag: "x", body: 1 }); // its hourly prune fails too
      expect(cache.get("etag:/a")).toEqual({ etag: "x", body: 1 });
      expect(error).toHaveBeenCalledTimes(3);

      failing = false;
      new Cache(file); // the next start switches the file
      const check = new DatabaseSync(file);
      expect(check.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum).toBe(2);
      check.close();
    } finally {
      execSpy.mockRestore();
      prepareSpy.mockRestore();
      error.mockRestore();
    }
  });

  it("upgrades a file written before entries were dated, keeping its rows until they age", () => {
    const file = path.join(tempHome(), "cache.db");
    const old = new DatabaseSync(file);
    old.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    old.prepare("INSERT INTO kv (key, value) VALUES (?, ?)").run("job2:o/r:1", JSON.stringify({ old: true }));
    old.prepare("INSERT INTO kv (key, value) VALUES (?, ?)").run("summary:commit:abc", JSON.stringify({ text: "t" }));
    old.close();

    const cache = new Cache(file);
    expect(walBytes(file)).toBe(0); // the rebuild went into the file, not into a log left behind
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

describe("the cache file", () => {
  it("keeps a write-ahead log, so a write appends instead of rewriting a journal", () => {
    const file = path.join(tempHome(), "cache.db");
    new Cache(file).set("snapshot", { viewer: "me" });
    const check = new DatabaseSync(file);
    expect(check.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    expect(JSON.parse(String(check.prepare("SELECT value FROM kv WHERE key = 'snapshot'").get()?.value))).toEqual({
      viewer: "me",
    });
    check.close();
  });

  it("empties the log after a clear and a prune, so the space and the removed rows leave the disk", () => {
    const file = path.join(tempHome(), "cache.db");
    const cache = new Cache(file);
    const fill = () => {
      for (let i = 0; i < 20; i++) cache.set(`job3:o/r:${i}`, { log: ["x".repeat(100_000)] });
    };
    fill();
    expect(walBytes(file)).toBeGreaterThan(MB);
    cache.clear();
    expect(walBytes(file)).toBe(0);

    fill();
    cache.prune(Date.now() + 15 * DAY);
    expect(cache.get("job3:o/r:0")).toBeNull();
    expect(walBytes(file)).toBe(0);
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
