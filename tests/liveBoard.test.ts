import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache, normaliseConfig } from "../src/server/config.ts";
import type { LocalRepo } from "../src/shared/types.ts";

const git = vi.hoisted(() => ({ readLocalRepos: vi.fn() }));
const github = vi.hoisted(() => ({ fetchRepos: vi.fn() }));
vi.mock("../src/server/git.ts", () => git);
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
    git.readLocalRepos.mockReset();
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
    git.readLocalRepos.mockReturnValue(scan.promise);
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
    git.readLocalRepos.mockRejectedValue(new Error("disk gone"));
    const board = new Board(normaliseConfig({ remoteOnly: ["o/r"] }), new Cache(":memory:"), ci);
    const stop = board.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(github.fetchRepos.mock.calls).toEqual([[["o/r"]]]);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("disk gone"));
    stop();
  });

  it("logs a failed refresh after a settings change instead of stopping the server", async () => {
    git.readLocalRepos.mockRejectedValue(new Error("disk gone"));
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
});
