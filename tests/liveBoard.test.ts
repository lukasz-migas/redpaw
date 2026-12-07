import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache, normaliseConfig } from "../src/server/config.ts";
import type { LocalRepo, Snapshot } from "../src/shared/types.ts";

const git = vi.hoisted(() => ({ scan: vi.fn(), refresh: vi.fn() }));
const github = vi.hoisted(() => ({ fetchRepos: vi.fn() }));
vi.mock("../src/server/git.ts", () => ({
  LocalScanner: class {
    scan = git.scan;
    refresh = git.refresh;
  },
}));
vi.mock("../src/server/github.ts", () => github);

const ci = { listRuns: async () => [] } as unknown as CiProvider;
const clone = { path: "/r/app", name: "app", slug: "Org/App", worktrees: [] } as unknown as LocalRepo;

/** A promise the test resolves or rejects by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("Board polling", () => {
  const previousHome = process.env.REDPAW_HOME;
  let home = "";
  let errors: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    home = mkdtempSync(path.join(os.tmpdir(), "redpaw-board-"));
    process.env.REDPAW_HOME = home; // setConfig saves the config
    errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    git.scan.mockReset();
    git.refresh.mockReset();
    github.fetchRepos.mockReset().mockResolvedValue({ viewer: "me", repos: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
    errors.mockRestore();
    if (previousHome === undefined) delete process.env.REDPAW_HOME;
    else process.env.REDPAW_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  it("fetches GitHub once, after a slow local scan, with the repos it found", async () => {
    const scan = deferred<LocalRepo[]>();
    git.scan.mockReturnValue(scan.promise);
    const board = new Board(normaliseConfig({}), new Cache(":memory:"), ci);
    const stop = board.subscribe(() => undefined);

    await vi.advanceTimersByTimeAsync(20_000); // several ticks while the scan runs
    expect(github.fetchRepos).not.toHaveBeenCalled();

    scan.resolve([clone]);
    await vi.advanceTimersByTimeAsync(0);
    expect(github.fetchRepos.mock.calls).toEqual([[["Org/App"]]]);
    stop();
  });

  it("logs a failed scan and still fetches GitHub after it", async () => {
    git.scan.mockRejectedValue(new Error("disk gone"));
    const board = new Board(normaliseConfig({ remoteOnly: ["o/r"] }), new Cache(":memory:"), ci);
    const stop = board.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(github.fetchRepos.mock.calls).toEqual([[["o/r"]]]);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("disk gone"));
    stop();
  });

  it("logs a failed refresh after a settings change instead of stopping the server", async () => {
    git.scan.mockRejectedValue(new Error("disk gone"));
    const cache = new Cache(":memory:");
    const board = new Board(normaliseConfig({}), cache, ci);
    vi.spyOn(cache, "set").mockImplementation(() => {
      throw new Error("database is locked");
    });
    board.setConfig(normaliseConfig({ remoteOnly: ["o/r"] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(github.fetchRepos).toHaveBeenCalledOnce(); // remote ran although local failed
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("disk gone"));
  });

  it("reads every clone from scratch at first and every five minutes, and only status in between", async () => {
    git.scan.mockResolvedValue([clone]);
    const board = new Board(normaliseConfig({}), new Cache(":memory:"), ci);
    const stop = board.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(300_000);
    const full = git.scan.mock.calls.map((call) => call[3]);
    expect(full).toEqual([true, ...Array(9).fill(false), true]); // a pass every 30 seconds
    stop();
  });

  it("reads from scratch when asked to refresh by hand", async () => {
    git.scan.mockResolvedValue([clone]);
    const board = new Board(normaliseConfig({}), new Cache(":memory:"), ci);
    const stop = board.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(git.scan.mock.calls.at(-1)?.[3]).toBe(false);
    await board.refresh();
    expect(git.scan.mock.calls.at(-1)?.[3]).toBe(true);
    stop();
  });

  it("refreshes only what an action touched, without moving the polling schedule", async () => {
    git.scan.mockResolvedValue([clone]);
    const board = new Board(normaliseConfig({}), new Cache(":memory:"), ci);
    const patches: Partial<Snapshot>[] = [];
    const stop = board.subscribe((patch) => patches.push(patch));
    await vi.advanceTimersByTimeAsync(20_000);
    patches.length = 0;

    const changed = { ...clone, lastCommit: { subject: "new", date: "2026-12-07T00:00:00Z" } } as LocalRepo;
    git.refresh.mockResolvedValue([changed]);
    await board.refreshLocal(["/r/app"], "worktree");
    expect(git.refresh.mock.calls).toEqual([[["/r/app"], "worktree"]]);
    // only the changed list: the rest of the board was not looked at, so "updated ... ago" stays
    expect(patches).toEqual([{ local: [changed] }]);
    await board.refreshLocal(["/r/app"], "worktree");
    expect(patches).toHaveLength(1); // nothing changed, nothing sent

    expect(git.scan).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000); // 30 seconds after the last poll, not after the action
    expect(git.scan).toHaveBeenCalledTimes(2);
    stop();
  });
});
