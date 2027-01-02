import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Board, patchFor, pinInterval, sameValue } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache, normaliseConfig } from "../src/server/config.ts";
import { applyPatch, type SnapshotPatch } from "../src/shared/snapshotPatch.ts";
import type {
  InboxItem,
  IssueNotification,
  LocalRepo,
  Pin,
  RemoteRepo,
  RunSummary,
  Snapshot,
} from "../src/shared/types.ts";

const git = vi.hoisted(() => ({ scan: vi.fn(), refresh: vi.fn(), gitDirs: vi.fn(() => new Map()) }));
const github = vi.hoisted(() => ({
  fetchRepos: vi.fn(),
  fetchInbox: vi.fn(),
  fetchIssueNotifications: vi.fn().mockResolvedValue([]),
}));
vi.mock("../src/server/git.ts", () => ({
  LocalScanner: class {
    rootErrors = new Map();
    scan = git.scan;
    refresh = git.refresh;
    gitDirs = git.gitDirs;
  },
}));
vi.mock("../src/server/github.ts", () => github);
const gitActions = vi.hoisted(() => ({ backgroundFetch: vi.fn() }));
vi.mock("../src/server/gitActions.ts", () => gitActions);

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
    github.fetchInbox.mockReset().mockResolvedValue({ items: [], leftOut: 0 });
    github.fetchIssueNotifications.mockReset().mockResolvedValue([]);
    gitActions.backgroundFetch.mockReset().mockResolvedValue(undefined);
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
    expect(github.fetchIssueNotifications).not.toHaveBeenCalled();

    scan.resolve([clone]);
    await vi.advanceTimersByTimeAsync(0);
    expect(github.fetchRepos.mock.calls).toEqual([[["Org/App"], {}]]);
    expect(github.fetchIssueNotifications.mock.calls).toEqual([[["org/app"]]]);
    stop();
  });

  it("reads GitHub every 10 minutes while every page is hidden, and at once when one is shown again", async () => {
    git.scan.mockResolvedValue([clone]);
    const board = new Board(normaliseConfig({}), new Cache(":memory:"), ci);
    const shown = () => undefined;
    const hidden = () => undefined;
    const stopShown = board.subscribe(shown);
    const stopHidden = board.subscribe(hidden);
    board.setVisible(hidden, false);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(github.fetchRepos).toHaveBeenCalledTimes(2); // a page is shown: every 3 minutes

    board.setVisible(shown, false);
    await vi.advanceTimersByTimeAsync(400_000); // 600 seconds: still the last read at 180
    expect(github.fetchRepos).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(200_000);
    expect(github.fetchRepos).toHaveBeenCalledTimes(3); // at 780 seconds, 10 minutes on

    stopShown(); // a page that left does not count as shown
    await vi.advanceTimersByTimeAsync(300_000);
    expect(github.fetchRepos).toHaveBeenCalledTimes(3);
    board.setVisible(hidden, true); // more than 3 minutes since the last read: read at the next tick
    await vi.advanceTimersByTimeAsync(5_000);
    expect(github.fetchRepos).toHaveBeenCalledTimes(4);
    expect(github.fetchIssueNotifications).toHaveBeenCalledTimes(4);
    stopHidden();
  });

  it("publishes the overview and finishes manual and targeted refreshes while issue notifications are pending", async () => {
    const cache = new Cache(":memory:");
    git.scan.mockResolvedValue([clone]);
    const board = new Board(
      normaliseConfig({ remoteOnly: ["org/remote", "org/hidden"], hidden: ["org/hidden"] }),
      cache,
      ci,
    );
    const mention: IssueNotification = {
      threadId: "1",
      reason: "mention",
      slug: "Org/App",
      number: 2,
      title: "Issue 2",
      lastReadAt: null,
    };
    const patches: SnapshotPatch[] = [];
    const pending = deferred<IssueNotification[]>();
    github.fetchIssueNotifications.mockReturnValueOnce(pending.promise);
    const stop = board.subscribe((patch) => patches.push(patch));
    await vi.advanceTimersByTimeAsync(0);
    expect(github.fetchIssueNotifications.mock.calls).toEqual([[["org/app", "org/remote"]]]);
    expect(patches).toContainEqual(expect.objectContaining({ remoteAt: expect.any(String) }));
    expect(board.snapshot.issueNotifications).toBeUndefined();
    await board.refreshRemote(["org/app"]);
    expect(github.fetchRepos).toHaveBeenLastCalledWith(["org/app"], {}, false);
    github.fetchIssueNotifications.mockResolvedValueOnce([mention]);
    await board.refresh();
    expect(board.snapshot.issueNotifications).toBeUndefined();

    pending.resolve([mention]);
    await vi.advanceTimersByTimeAsync(0);
    const feed = { repos: ["org/app", "org/remote"], items: [mention] };
    expect(patches.at(-1)).toEqual({ issueNotifications: feed, issueNotificationsError: null });
    expect(cache.get<Partial<Snapshot>>("snapshot")?.issueNotifications).toBeUndefined();

    github.fetchIssueNotifications.mockRejectedValueOnce(new Error("notifications unavailable"));
    await board.run("issueNotifications");
    expect(patches.at(-1)).toEqual({ issueNotificationsError: "notifications unavailable" });
    expect(board.snapshot.issueNotifications).toEqual(feed);

    await board.run("issueNotifications");
    expect(patches.at(-1)).toEqual({
      issueNotifications: { ...feed, items: [] },
      issueNotificationsError: null,
    });
    stop();
  });

  it("leaves a repo out of an in-flight notification read when the user hides it", async () => {
    git.scan.mockResolvedValue([]);
    const board = new Board(normaliseConfig({ remoteOnly: ["org/app"] }), new Cache(":memory:"), ci);
    const pending = deferred<IssueNotification[]>();
    github.fetchIssueNotifications.mockReturnValueOnce(pending.promise);
    const patches: SnapshotPatch[] = [];
    const stop = board.subscribe((patch) => patches.push(patch));
    await vi.advanceTimersByTimeAsync(0);

    board.setConfig({ ...board.config, hidden: ["org/app"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(github.fetchRepos).toHaveBeenCalledTimes(2);
    pending.resolve([
      { threadId: "1", reason: "mention", slug: "Org/App", number: 2, title: "Issue 2", lastReadAt: null },
    ]);
    await vi.advanceTimersByTimeAsync(0);

    expect(patches.filter((patch) => "issueNotifications" in patch)).toEqual([
      { issueNotifications: { repos: [], items: [] }, issueNotificationsError: null },
    ]);
    stop();
  });

  it("saves the GitHub overview only when more than its timestamp moved, and tells the page either way", async () => {
    git.scan.mockResolvedValue([]);
    const app = { slug: "Org/App" } as RemoteRepo;
    github.fetchRepos.mockResolvedValue({ viewer: "me", repos: { "org/app": app } });
    const cache = new Cache(":memory:");
    const board = new Board(normaliseConfig({ remoteOnly: ["Org/App"] }), cache, ci);
    const patches: SnapshotPatch[] = [];
    const stop = board.subscribe((patch) => patches.push(patch));
    await vi.advanceTimersByTimeAsync(0);
    expect(cache.get<Partial<Snapshot>>("snapshot")?.remote).toEqual({ "org/app": app });

    const set = vi.spyOn(cache, "set");
    patches.length = 0;
    await vi.advanceTimersByTimeAsync(180_000); // the next poll finds the same repo
    expect(github.fetchRepos).toHaveBeenCalledTimes(2);
    expect(patches.filter((patch) => "remoteAt" in patch)).toEqual([
      expect.objectContaining({ remoteAt: board.snapshot.remoteAt, remoteReads: board.snapshot.remoteReads }),
    ]);
    expect(set).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(540_000); // polls at 6, 9 and 12 minutes save nothing either
    expect(set).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(180_000); // 15 minutes on, the saved times are brought up to date
    expect(set.mock.calls).toEqual([["snapshot", expect.objectContaining({ remoteAt: board.snapshot.remoteAt })]]);
    set.mockClear();

    const changed = { ...app, pullCount: 1 } as RemoteRepo;
    github.fetchRepos.mockResolvedValue({ viewer: "me", repos: { "org/app": changed } });
    await vi.advanceTimersByTimeAsync(180_000);
    expect(set).toHaveBeenCalledWith("snapshot", expect.objectContaining({ remote: { "org/app": changed } }));
    stop();
  });

  it("logs a failed scan and still fetches GitHub after it", async () => {
    git.scan.mockRejectedValue(new Error("disk gone"));
    const board = new Board(normaliseConfig({ remoteOnly: ["o/r"] }), new Cache(":memory:"), ci);
    const stop = board.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(github.fetchRepos.mock.calls).toEqual([[["o/r"], {}]]);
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

  describe("background fetch", () => {
    const repo = (name: string, over: Partial<LocalRepo> = {}) =>
      ({
        path: `/r/${name}`,
        name,
        origin: true,
        slug: `Org/${name}`,
        worktrees: [],
        lastCommit: null,
        ...over,
      }) as LocalRepo;
    const fetched = () => gitActions.backgroundFetch.mock.calls.map(([path]) => path);
    const onGitHub = (sha: string) => ({ "org/a": { slug: "Org/a", defaultBranchSha: sha } as RemoteRepo });

    it("fetches two clones at a time, then each again after the interval, leaving out hidden ones and those without origin", async () => {
      git.scan.mockResolvedValue([repo("a"), repo("b"), repo("c"), repo("d", { origin: false }), repo("e")]);
      const board = new Board(normaliseConfig({ hidden: ["org/e"] }), new Cache(":memory:"), ci);
      const stop = board.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetched()).toEqual(["/r/a", "/r/b"]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetched()).toEqual(["/r/a", "/r/b", "/r/c"]);
      await vi.advanceTimersByTimeAsync(290_000); // five minutes after the first fetch, less a tick
      expect(fetched()).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetched().slice(3)).toEqual(["/r/a", "/r/b"]);

      const scans = git.scan.mock.calls.length;
      board.setConfig(normaliseConfig({ hidden: ["org/e"], autoFetch: false }));
      await vi.advanceTimersByTimeAsync(0);
      expect(git.scan).toHaveBeenCalledTimes(scans); // the setting needs no refresh of the board
      await vi.advanceTimersByTimeAsync(1_200_000);
      expect(fetched()).toHaveLength(5);
      stop();
    });

    it("fetches every 10 minutes while every page is hidden", async () => {
      git.scan.mockResolvedValue([repo("a")]);
      const board = new Board(normaliseConfig({ autoFetchMinutes: 2 }), new Cache(":memory:"), ci);
      const listener = () => undefined;
      const stop = board.subscribe(listener);
      await vi.advanceTimersByTimeAsync(125_000);
      expect(fetched()).toHaveLength(2); // at 5 seconds and 2 minutes later
      board.setVisible(listener, false);
      await vi.advanceTimersByTimeAsync(590_000);
      expect(fetched()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetched()).toHaveLength(3);
      stop();
    });

    it("fetches a clone at the next tick once GitHub shows its default branch moved", async () => {
      git.scan.mockResolvedValue([repo("a")]);
      github.fetchRepos.mockResolvedValue({ viewer: "me", repos: onGitHub("1".repeat(40)) });
      const board = new Board(normaliseConfig({}), new Cache(":memory:"), ci);
      const stop = board.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(175_000);
      expect(fetched()).toHaveLength(1);
      github.fetchRepos.mockResolvedValue({ viewer: "me", repos: onGitHub("2".repeat(40)) });
      await vi.advanceTimersByTimeAsync(5_000); // the GitHub poll at 3 minutes
      expect(fetched()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetched()).toHaveLength(2); // not two more minutes later
      stop();
    });

    it("leaves a default branch moved by a read of the one repo, such as after a merge, to the interval", async () => {
      git.scan.mockResolvedValue([repo("a")]);
      github.fetchRepos.mockResolvedValue({ viewer: "me", repos: onGitHub("1".repeat(40)) });
      const board = new Board(normaliseConfig({}), new Cache(":memory:"), ci);
      const stop = board.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetched()).toHaveLength(1);
      github.fetchRepos.mockResolvedValue({ viewer: "me", repos: onGitHub("2".repeat(40)) });
      await board.refreshRemote(["Org/a"]);
      await vi.advanceTimersByTimeAsync(180_000); // past the next poll, which sees no move
      expect(fetched()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fetched()).toHaveLength(2); // five minutes after the first
      stop();
    });

    it("keeps the wait after a failed fetch when the default branch moves", async () => {
      git.scan.mockResolvedValue([repo("a")]);
      github.fetchRepos.mockResolvedValue({ viewer: "me", repos: onGitHub("1".repeat(40)) });
      gitActions.backgroundFetch.mockRejectedValueOnce(new Error("Could not resolve host"));
      const board = new Board(normaliseConfig({}), new Cache(":memory:"), ci);
      const stop = board.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(5_000);
      github.fetchRepos.mockResolvedValue({ viewer: "me", repos: onGitHub("2".repeat(40)) });
      await vi.advanceTimersByTimeAsync(185_000); // the poll at 3 minutes sees the move
      expect(github.fetchRepos).toHaveBeenCalledTimes(2);
      expect(fetched()).toHaveLength(1);
      stop();
    });

    it("logs a failed fetch and waits half an hour before trying that clone again", async () => {
      git.scan.mockResolvedValue([repo("a")]);
      gitActions.backgroundFetch.mockRejectedValueOnce(new Error("Could not resolve host"));
      const board = new Board(normaliseConfig({}), new Cache(":memory:"), ci);
      const stop = board.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining("Could not resolve host"));
      await vi.advanceTimersByTimeAsync(1_795_000);
      expect(fetched()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetched()).toHaveLength(2);
      stop();
    });
  });

  it("saves a change of only the attention filters without refreshing the board", async () => {
    git.scan.mockResolvedValue([]);
    const board = new Board(normaliseConfig({ remoteOnly: ["o/r"] }), new Cache(":memory:"), ci);
    const filter = { name: "Mine", repos: ["o/r"], reasons: [], unseen: true };
    board.setConfig(normaliseConfig({ remoteOnly: ["o/r"], attentionFilters: [filter] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(board.config.attentionFilters).toEqual([filter]);
    expect(git.scan).not.toHaveBeenCalled();
    expect(github.fetchRepos).not.toHaveBeenCalled();

    board.setConfig(normaliseConfig({ remoteOnly: ["o/r", "o/s"], attentionFilters: [filter] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(github.fetchRepos).toHaveBeenCalledOnce();
  });

  it("reads every clone from scratch at first and every five minutes, and only status in between", async () => {
    git.scan.mockResolvedValue([clone]);
    const board = new Board(normaliseConfig({}), new Cache(":memory:"), ci);
    const stop = board.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(300_000);
    const full = git.scan.mock.calls.map((call) => call[3]);
    expect(full).toEqual([true, ...Array(29).fill(false), true]); // a pass every 10 seconds
    stop();
  });

  it("checks local state every 30 seconds while hidden, then catches up on the next visible tick", async () => {
    git.scan.mockResolvedValue([clone]);
    const board = new Board(normaliseConfig({}), new Cache(":memory:"), ci);
    const listener = () => undefined;
    const stop = board.subscribe(listener);
    board.setVisible(listener, false);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(git.scan).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(git.scan).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(git.scan).toHaveBeenCalledTimes(2);
    board.setVisible(listener, true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(git.scan).toHaveBeenCalledTimes(3);
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(git.scan).toHaveBeenCalledTimes(3);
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
    const patches: SnapshotPatch[] = [];
    const stop = board.subscribe((patch) => patches.push(patch));
    await vi.advanceTimersByTimeAsync(5_000);
    patches.length = 0;

    const changed = { ...clone, lastCommit: { subject: "new", date: "2026-12-07T00:00:00Z" } } as LocalRepo;
    git.refresh.mockResolvedValue([changed]);
    await board.refreshLocal(["/r/app"], "worktree");
    expect(git.refresh.mock.calls).toEqual([[["/r/app"], "worktree"]]);
    // only the changed list: the rest of the board was not looked at, so "updated ... ago" stays
    expect(patches.filter((patch) => patch.localChanges)).toEqual([
      { localChanges: { changed: [changed] }, localReading: null },
    ]);
    await board.refreshLocal(["/r/app"], "worktree");
    expect(patches.filter((patch) => patch.localChanges)).toHaveLength(1);
    expect(patches.every((patch) => !patch.localAt && !patch.localReads)).toBe(true);

    expect(git.scan).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5_000); // 10 seconds after the last poll, not after the action
    expect(git.scan).toHaveBeenCalledTimes(2);
    stop();
  });

  it("reads the repos of queued GitHub refreshes in one query, after the one in progress", async () => {
    const config = normaliseConfig({ remoteOnly: ["Org/App", "Org/Lib", "Org/Tool"] });
    const board = new Board(config, new Cache(":memory:"), ci);
    const first = deferred<{ viewer: string; repos: Record<string, unknown> }>();
    github.fetchRepos.mockReturnValueOnce(first.promise);
    const running = board.refreshRemote(["Org/App"]);
    await vi.advanceTimersByTimeAsync(0);

    // three writes while that read runs, one of them to the same repo with other casing
    const queued = [
      board.refreshRemote(["Org/Lib"]),
      board.refreshRemote(["org/app", "Org/Tool"]),
      board.refreshRemote(["Org/Lib"]),
    ];
    first.resolve({ viewer: "me", repos: {} });
    await Promise.all([running, ...queued]);

    expect(github.fetchRepos.mock.calls.map(([slugs, , fingerprint]) => [slugs, fingerprint])).toEqual([
      [["Org/App"], false],
      [["Org/Lib", "org/app", "Org/Tool"], false],
    ]);
    expect(github.fetchInbox).not.toHaveBeenCalled();
    await board.refreshRemote([]);
    expect(github.fetchRepos).toHaveBeenCalledTimes(2);
  });

  it("refreshes a repo renamed on GitHub when asked by its new name", async () => {
    const board = new Board(normaliseConfig({ remoteOnly: ["Old/App"] }), new Cache(":memory:"), ci);
    const repos = { "old/app": { slug: "New/App" } };
    github.fetchRepos.mockResolvedValue({ viewer: "me", repos });
    await board.refreshRemote(["Old/App"]);
    await board.refreshRemote(["New/App"]);
    expect(github.fetchRepos.mock.calls.map(([slugs]) => slugs)).toEqual([["Old/App"], ["Old/App"]]);
    expect(board.snapshot.remote).toEqual(repos);
  });

  it("asks for the inbox and alerts of a repo renamed on GitHub by its new name too", async () => {
    const config = normaliseConfig({ remoteOnly: ["Old/App", "Old/Hidden"], hidden: ["old/hidden"] });
    const board = new Board(config, new Cache(":memory:"), ci);
    const remote = { "old/app": { slug: "New/App" }, "old/hidden": { slug: "New/Hidden" } };
    github.fetchRepos.mockResolvedValue({ viewer: "me", repos: remote });
    await board.run("remote");
    await board.run("remote");
    expect(github.fetchInbox.mock.lastCall?.[1]).toEqual(["Old/App", "Old/Hidden", "New/App", "New/Hidden"]);
    const alert = { threadId: "1", slug: "New/App", number: 2 } as IssueNotification;
    github.fetchIssueNotifications.mockResolvedValueOnce([alert]);
    await board.run("issueNotifications");
    expect(github.fetchIssueNotifications).toHaveBeenLastCalledWith(["old/app", "new/app"]);
    expect(board.snapshot.issueNotifications?.items).toEqual([alert]);
  });

  it("merges only repos still on the board, clears the GitHub error, and reads the inbox after a write", async () => {
    const board = new Board(normaliseConfig({ remoteOnly: ["Org/App", "Org/Lib"] }), new Cache(":memory:"), ci);
    board.snapshot.githubError = "GitHub responded 502";
    const read = deferred<{ viewer: string; repos: Record<string, unknown> }>();
    github.fetchRepos.mockReturnValueOnce(read.promise);
    const done = board.refreshRemote(["Org/App", "Org/Lib", "Org/Gone"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(github.fetchRepos.mock.calls[0]?.[0]).toEqual(["Org/App", "Org/Lib"]); // never on the board

    // Org/Lib is taken off the board while it is read
    board.config = normaliseConfig({ remoteOnly: ["Org/App"] });
    read.resolve({ viewer: "me", repos: { "org/app": { slug: "Org/App" }, "org/lib": { slug: "Org/Lib" } } });
    await done;
    expect(Object.keys(board.snapshot.remote)).toEqual(["org/app"]);
    expect(board.snapshot.githubError).toBeNull();
    expect(github.fetchInbox).not.toHaveBeenCalled(); // a release run's read leaves the inbox alone

    const item = { slug: "Org/App", number: 1, url: "u1", updatedAt: "2026-12-05T00:00:00Z" } as InboxItem;
    github.fetchRepos.mockResolvedValueOnce({ viewer: "me", repos: { "org/app": { slug: "Org/App" } } });
    github.fetchInbox.mockResolvedValueOnce({ items: [item], leftOut: 0 });
    await board.refreshRemote(["Org/App"], { inbox: true });
    expect(github.fetchInbox.mock.calls[0]?.[1]).toEqual(["Org/App"]);
    expect(board.snapshot.inbox).toEqual([item]);
  });

  it("knows when repos were last read, by the poll or one by one", async () => {
    vi.setSystemTime(Date.UTC(2026, 11, 9, 11));
    const board = new Board(normaliseConfig({ remoteOnly: ["Org/App", "Org/Lib"] }), new Cache(":memory:"), ci);
    github.fetchRepos.mockResolvedValueOnce({
      viewer: "me",
      repos: { "org/app": { slug: "Org/App" }, "org/lib": { slug: "Org/Lib" } },
    });
    await board.run("remote");
    vi.setSystemTime(Date.UTC(2026, 11, 9, 12));
    github.fetchRepos.mockResolvedValueOnce({
      viewer: "me",
      repos: { "org/app": { slug: "Org/App" }, "org/lib": { slug: "Org/Lib", stale: "GitHub responded 502" } },
    });
    await board.refreshRemote(["Org/App", "Org/Lib"]);
    expect(board.remoteReadOf(["org/app"])).toBe(Date.UTC(2026, 11, 9, 12));
    expect(board.remoteReadOf(["Org/App", "Org/Lib"])).toBe(Date.UTC(2026, 11, 9, 11));
    expect(board.snapshot.remoteReads?.["org/lib"]).toEqual({
      at: new Date(Date.UTC(2026, 11, 9, 11)).toISOString(),
      error: "GitHub responded 502",
    });
  });

  it("restores the viewer after a focused read recovers from an overview failure", async () => {
    const board = new Board(normaliseConfig({ remoteOnly: ["org/app"] }), new Cache(":memory:"), ci);
    github.fetchRepos.mockRejectedValueOnce(new Error("offline"));
    await board.run("remote");
    expect(board.snapshot.viewer).toBeNull();

    await board.refreshRepo("org/app");
    expect(board.snapshot.viewer).toBe("me");
    expect(board.snapshot.githubError).toBeNull();
    expect(board.snapshot.remoteAt).toBeNull();
  });

  it("keeps the previous local read time when the first scan after restart fails", async () => {
    const cache = new Cache(":memory:");
    const board = new Board(normaliseConfig({}), cache, ci);
    git.scan.mockResolvedValueOnce([clone]);
    await board.run("local");
    const at = board.snapshot.localReads?.[clone.path]?.at;
    expect(at).toBeTruthy();

    const restored = new Board(board.config, cache, ci);
    git.scan.mockResolvedValueOnce([{ ...clone, error: "Git failed" }]);
    await restored.run("local");
    expect(restored.snapshot.localReads?.[clone.path]).toMatchObject({ at, error: "Git failed" });
  });

  it("shows the clones of the last scan on start, without those the settings no longer list", async () => {
    const cache = new Cache(":memory:");
    const gone = { ...clone, path: "/old/lib", name: "lib" };
    const linked = {
      ...clone,
      path: "/elsewhere/tool",
      worktrees: [{ path: "/r/tool-agent" }],
    } as unknown as LocalRepo;
    const board = new Board(normaliseConfig({ roots: ["/r", "/old"] }), cache, ci);
    git.scan.mockResolvedValueOnce([clone, linked, gone]);
    await board.run("local");

    const restored = new Board(normaliseConfig({ roots: ["/r"] }), cache, ci);
    expect(restored.snapshot.local).toEqual([clone, linked]);
    expect(restored.snapshot.localAt).toBeNull();
    expect(restored.snapshot.localReads?.[clone.path]?.cached).toBe(true);
    const excluded = new Board(normaliseConfig({ roots: ["/r"], excluded: ["/r/app"] }), cache, ci);
    expect(excluded.snapshot.local).toEqual([linked]);

    // an action before the first scan reads every clone, as the scanner knows none yet
    git.scan.mockResolvedValueOnce([clone, linked]);
    await restored.refreshLocal([clone.path], "worktree");
    expect(git.refresh).not.toHaveBeenCalled();
    expect(restored.snapshot.local).toEqual([clone, linked]);
    expect(restored.snapshot.localReads?.[clone.path]?.cached).toBeUndefined();
  });

  it("keeps queue marks through a restart, tells every page, and drops the oldest past the limit", () => {
    const cache = new Cache(":memory:");
    const board = new Board(normaliseConfig({}), cache, ci);
    const heard: unknown[] = [];
    const stop = board.subscribe((patch) => patch.queueMarks && heard.push(patch.queueMarks));
    board.markQueue("review:a", { version: "1", until: null });
    board.markQueue("review:b", { version: "1", until: "2026-12-23T09:00:00.000Z" });
    board.markQueue("review:a", null);
    stop();
    const left = { "review:b": { version: "1", until: "2026-12-23T09:00:00.000Z" } };
    expect(heard).toHaveLength(3);
    expect(heard.at(-1)).toEqual(left);
    expect(new Board(normaliseConfig({}), cache, ci).snapshot.queueMarks).toEqual(left);
    for (let i = 0; i < 1_000; i++) board.markQueue(`merge:${i}`, { version: "1", until: null });
    expect(Object.keys(board.snapshot.queueMarks ?? {})).toHaveLength(1_000);
    expect(board.snapshot.queueMarks).not.toHaveProperty("review:b");
  });

  it("fetches no clone in the background before the first scan has found it", async () => {
    const cache = new Cache(":memory:");
    const config = normaliseConfig({ roots: ["/r"], autoFetch: true });
    const origin = { ...clone, origin: true };
    git.scan.mockResolvedValueOnce([origin]);
    await new Board(config, cache, ci).run("local");
    const scan = deferred<LocalRepo[]>();
    git.scan.mockReturnValue(scan.promise);
    const board = new Board(config, cache, ci);
    const stop = board.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(gitActions.backgroundFetch).not.toHaveBeenCalled();
    scan.resolve([origin]);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(gitActions.backgroundFetch).toHaveBeenCalledTimes(1);
    stop();
  });

  it("refreshes only the chosen repo, shares repeat requests and keeps data through a failure", async () => {
    const app = { slug: "Org/App", pullCount: 2 } as RemoteRepo;
    const second = { ...clone, path: "/r/app-other" };
    const lib = { ...clone, path: "/r/lib", slug: "Org/Lib" };
    git.scan.mockResolvedValue([clone, second, lib]);
    github.fetchRepos.mockResolvedValue({ viewer: "me", repos: { "org/app": app } });
    const cache = new Cache(":memory:");
    const board = new Board(normaliseConfig({}), cache, ci);
    await board.refresh();
    const before = board.snapshot.remoteReads?.["org/app"]?.at;
    const restored = new Board(board.config, cache, ci);
    expect(restored.snapshot.remoteReads?.["org/app"]).toMatchObject({ at: before, cached: true });

    vi.setSystemTime(Date.now() + 1_000);
    const pending = deferred<LocalRepo[]>();
    git.refresh.mockReturnValueOnce(pending.promise);
    github.fetchRepos.mockRejectedValueOnce(new Error("GitHub rate limit reached"));
    const refresh = board.refreshRepo("org/app");
    expect(board.refreshRepo("org/app")).toBe(refresh);
    expect(board.refreshRepo("/unknown")).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(board.snapshot.localReading).toEqual([clone.path, second.path]);
    pending.resolve([{ ...clone, slug: null, error: "Git failed" }, second, lib]);
    await refresh;
    expect(git.refresh).toHaveBeenCalledExactlyOnceWith([clone.path, second.path], "layout");
    expect(github.fetchRepos).toHaveBeenLastCalledWith(["Org/App"], { "org/app": app }, false);
    expect(board.snapshot.local[0]).toMatchObject({ slug: "Org/App", error: "Git failed" });
    expect(board.snapshot.localReads?.[clone.path]).toEqual({ at: before, error: "Git failed" });
    expect(board.snapshot.localReads?.[lib.path]?.at).toBe(before);
    expect(board.snapshot.localReads?.[second.path]?.at).toBe(new Date().toISOString());
    expect(board.snapshot.remote["org/app"]).toMatchObject({ pullCount: 2, stale: "GitHub rate limit reached" });
    const failed = board.snapshot.remoteReads?.["org/app"];
    expect(failed).toEqual({ at: before, error: "GitHub rate limit reached", searchRefresh: expect.any(String) });
    expect(board.snapshot.localReading).toBeNull();
    expect(board.snapshot.remoteReading).toBeNull();

    git.refresh.mockResolvedValueOnce([clone, second, lib]);
    await board.refreshRepo("org/app");
    expect(board.snapshot.localReads?.[clone.path]).toEqual({ at: new Date().toISOString() });
    const reread = board.snapshot.remoteReads?.["org/app"];
    expect(reread).toEqual({ at: new Date().toISOString(), searchRefresh: expect.any(String) });
    expect(reread?.searchRefresh).not.toBe(failed?.searchRefresh);
    expect(board.snapshot.remote["org/app"]).toEqual(app);
    await board.run("remote");
    expect(board.snapshot.remoteReads?.["org/app"]?.searchRefresh).toBe(reread?.searchRefresh);
  });
});

describe("sameValue", () => {
  it("compares as JSON would, item by item, without serialising items it already holds", () => {
    const repo = { slug: "o/a", pulls: [] };
    const held = { "o/a": repo, "o/b": { slug: "o/b" } };
    expect(sameValue({ "o/a": repo, "o/b": { slug: "o/b" } }, held)).toBe(true);
    expect(sameValue({ "o/a": repo, "o/b": { slug: "o/B" } }, held)).toBe(false);
    expect(sameValue({ "o/b": { slug: "o/b" }, "o/a": repo }, held)).toBe(false); // order counts, as in JSON
    expect(sameValue({ "o/a": repo }, held)).toBe(false);
    expect(sameValue([repo, { x: 1 }], [repo, { x: 1 }])).toBe(true);
    expect(sameValue([repo], [repo, repo])).toBe(false);
    expect(sameValue("me", "me")).toBe(true);
    expect(sameValue(null, {})).toBe(false);
    expect(sameValue([], {})).toBe(false);
    // as in JSON: a key holding undefined is left out, and undefined in a list is null
    expect(sameValue({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(sameValue([undefined], [null])).toBe(true);

    const toJSON = vi.spyOn(JSON, "stringify");
    sameValue({ ...held }, held);
    expect(toJSON).not.toHaveBeenCalled();
    toJSON.mockRestore();
  });
});

describe("patchFor", () => {
  const repo = (path: string, over: Partial<LocalRepo> = {}) => ({ ...clone, path, ...over }) as LocalRepo;
  const gh = (slug: string, pullCount = 0) => ({ slug, pullCount }) as RemoteRepo;
  const [a, ghA] = [repo("/r/a"), gh("o/a")];
  const held = {
    viewer: "me",
    local: [a, repo("/r/b")],
    remote: { "o/a": ghA, "o/b": gh("o/b") },
    inbox: [],
    githubError: null,
  } as unknown as Snapshot;

  it("sends only the repos that changed, and the timestamp even when nothing did", () => {
    const remote = { "o/a": ghA, "o/b": gh("o/b", 3) };
    const patch = { viewer: "me", remote, inbox: [], githubError: null, remoteAt: "now" };
    expect(patchFor(held, patch)).toEqual({
      remoteChanges: { changed: { "o/b": gh("o/b", 3) }, removed: [] },
      remoteAt: "now",
    });
    expect(patchFor(held, { ...patch, remote: { ...held.remote } })).toEqual({ remoteAt: "now" });
    expect(patchFor(held, { local: [...held.local] })).toBeNull();
  });

  it("sends the paths when a clone comes, goes or moves", () => {
    expect(patchFor(held, { local: [a] })).toEqual({ localChanges: { changed: [], paths: ["/r/a"] } });
    const added = repo("/r/c");
    expect(patchFor(held, { local: [...held.local, added] })).toEqual({
      localChanges: { changed: [added], paths: ["/r/a", "/r/b", "/r/c"] },
    });
    expect(patchFor(held, { remote: { "o/a": ghA } })).toEqual({
      remoteChanges: { changed: {}, removed: ["o/b"] },
    });
  });

  it("gives the page the server's snapshot once applied", () => {
    const next = {
      local: [repo("/r/c"), repo("/r/a", { name: "renamed" })],
      remote: { "o/b": gh("o/b", 1), "o/c": gh("o/c") },
      githubError: "down",
    };
    const patch = patchFor(held, next);
    expect(patch).not.toBeNull();
    expect(applyPatch(held, patch as SnapshotPatch)).toEqual({ ...held, ...next });
  });
});

describe("the inbox on the board", () => {
  const item = (number: number, updatedAt = "2026-12-05T00:00:00Z"): InboxItem => ({
    slug: "o/r",
    number,
    kind: "issue",
    title: "t",
    url: `https://github.com/o/r/issues/${number}`,
    updatedAt,
    author: null,
    reasons: ["assigned"],
  });

  beforeEach(() => {
    git.scan.mockReset().mockResolvedValue([]);
    github.fetchRepos.mockReset().mockResolvedValue({ viewer: "me", repos: {} });
    github.fetchInbox.mockReset().mockResolvedValue({ items: [item(1), item(2)], leftOut: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the inbox of the board's repos with the overview, and keeps the last one when it fails", async () => {
    const cache = new Cache(":memory:");
    const board = new Board(normaliseConfig({ remoteOnly: ["o/r"] }), cache, ci);
    github.fetchInbox.mockResolvedValue({ items: [item(1), item(2)], leftOut: 7 });
    await board.run("remote");
    expect(github.fetchInbox.mock.calls).toEqual([[cache, ["o/r"]]]);
    expect(board.snapshot.inbox.map((entry) => entry.number)).toEqual([1, 2]);
    expect(board.snapshot.inboxLeftOut).toBe(7);

    github.fetchInbox.mockRejectedValue(new Error("rate limit"));
    await board.run("remote");
    expect(board.snapshot.inbox).toHaveLength(2);
    expect(board.snapshot.inboxError).toBe("rate limit");
    expect(board.snapshot.remoteAt).not.toBeNull(); // the repos were still read
    expect(board.snapshot.inboxLeftOut).toBe(7);
    // the next start shows the last inbox before GitHub answers
    const restarted = new Board(normaliseConfig({}), cache, ci).snapshot;
    expect(restarted.inbox).toHaveLength(2);
    expect(restarted.inboxLeftOut).toBe(7);
  });

  it("keeps seen marks, tells every page, and drops marks of items that left once their change is old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-08T00:00:00Z"));
    const [one, two, old] = [item(1), item(2), item(3, "2026-08-01T00:00:00Z")];
    github.fetchInbox.mockResolvedValue({ items: [one, two, old], leftOut: 0 });
    const cache = new Cache(":memory:");
    const board = new Board(normaliseConfig({ remoteOnly: ["o/r"] }), cache, ci);
    await board.run("remote");
    const patches: SnapshotPatch[] = [];
    const stop = board.subscribe((patch) => patches.push(patch));

    board.markSeen([
      { url: one.url, updatedAt: one.updatedAt },
      { url: "https://github.com/o/r/issues/99", updatedAt: one.updatedAt },
    ]);
    board.markSeen([{ url: one.url, updatedAt: "2026-01-01T00:00:00Z" }]); // an older look changes nothing
    board.markSeen([{ url: one.url, updatedAt: "2026-12-05T00:00:00.000Z" }]); // the same time, written otherwise
    board.markSeen([
      { url: two.url, updatedAt: two.updatedAt },
      { url: old.url, updatedAt: old.updatedAt },
    ]);
    const marks = { [one.url]: one.updatedAt, [two.url]: two.updatedAt, [old.url]: old.updatedAt };
    expect(board.snapshot.inboxSeen).toEqual(marks);
    expect(patches).toContainEqual({ inboxSeen: { [one.url]: one.updatedAt } });
    expect(new Board(normaliseConfig({}), cache, ci).snapshot.inboxSeen).toEqual(marks);
    stop();

    // item 2 may only have been missing from one read, so its recent mark stays; item 3's is 129 days old
    github.fetchInbox.mockResolvedValue({ items: [one], leftOut: 0 });
    await board.run("remote");
    const kept = { [one.url]: one.updatedAt, [two.url]: two.updatedAt };
    expect(board.snapshot.inboxSeen).toEqual(kept);
    expect(new Board(normaliseConfig({}), cache, ci).snapshot.inboxSeen).toEqual(kept);
  });
});

describe("pin polling", () => {
  const run = (status: string, minutesAgo: number, now = Date.now()): RunSummary =>
    ({ id: 1, status, updatedAt: new Date(now - minutesAgo * 60_000).toISOString() }) as RunSummary;

  it("reads active and recently changed pins every 20 seconds and backs off for idle ones", () => {
    const now = Date.parse("2026-12-07T12:00:00Z");
    expect(pinInterval([run("in_progress", 600, now)], now)).toBe(20_000);
    expect(pinInterval([run("queued", 600, now), run("completed", 600, now)], now)).toBe(20_000);
    expect(pinInterval([run("completed", 5, now)], now)).toBe(20_000);
    expect(pinInterval([run("completed", 30, now)], now)).toBe(60_000);
    expect(pinInterval([run("completed", 120, now)], now)).toBe(180_000);
    expect(pinInterval([], now)).toBe(180_000);
  });

  describe("on the board", () => {
    const previousHome = process.env.REDPAW_HOME;
    let home = "";

    beforeEach(() => {
      vi.useFakeTimers();
      home = mkdtempSync(path.join(os.tmpdir(), "redpaw-pins-"));
      process.env.REDPAW_HOME = home;
      git.scan.mockReset().mockResolvedValue([]);
      git.refresh.mockReset();
      github.fetchRepos.mockReset().mockResolvedValue({ viewer: "me", repos: {} });
      github.fetchInbox.mockReset().mockResolvedValue({ items: [], leftOut: 0 });
    });

    afterEach(() => {
      vi.useRealTimers();
      if (previousHome === undefined) delete process.env.REDPAW_HOME;
      else process.env.REDPAW_HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    });

    it("polls an active pin every 20 seconds, an idle one every 3 minutes, and all when asked", async () => {
      const pin = (id: string): Pin => ({ id, slug: "o/r", workflowId: 1, workflowName: id, branch: "main" });
      const reads: string[] = [];
      const listRuns = vi.fn(async (_slug: string, _workflow: number, branch: string) => {
        reads.push(branch);
        return branch === "busy" ? [run("in_progress", 1)] : [run("completed", 120)];
      });
      const pins = [
        { ...pin("busy"), branch: "busy" },
        { ...pin("idle"), branch: "idle" },
      ];
      const board = new Board(normaliseConfig({ pins }), new Cache(":memory:"), { listRuns } as unknown as CiProvider);
      const stop = board.subscribe(() => undefined);
      const count = (branch: string) => reads.filter((read) => read === branch).length;

      await vi.advanceTimersByTimeAsync(170_000);
      expect([count("busy"), count("idle")]).toEqual([9, 1]); // at 0, 20, ... 160 seconds
      await vi.advanceTimersByTimeAsync(10_000);
      expect([count("busy"), count("idle")]).toEqual([10, 2]); // 180 seconds: the idle pin is due

      await board.run("pins"); // asked for, as after a rerun: every pin at once
      expect([count("busy"), count("idle")]).toEqual([11, 3]);
      expect(board.snapshot.pins.map((state) => state.runs[0]?.status)).toEqual(["in_progress", "completed"]);
      stop();
    });

    it("polls an active pin once a minute while every page is hidden", async () => {
      const pins: Pin[] = [{ id: "busy", slug: "o/r", workflowId: 1, workflowName: "busy", branch: "main" }];
      const listRuns = vi.fn(async () => [run("in_progress", 1)]);
      const board = new Board(normaliseConfig({ pins }), new Cache(":memory:"), { listRuns } as unknown as CiProvider);
      const listener = () => undefined;
      const stop = board.subscribe(listener);
      board.setVisible(listener, false);
      await vi.advanceTimersByTimeAsync(170_000);
      expect(listRuns).toHaveBeenCalledTimes(3); // at 0, 60 and 120 seconds
      stop();
    });

    it("runs pins once while nothing is pinned, and polls again once a pin is added", async () => {
      const listRuns = vi.fn(async () => [run("in_progress", 1)]);
      const cache = new Cache(":memory:");
      const board = new Board(normaliseConfig({}), cache, { listRuns } as unknown as CiProvider);
      const runs = vi.spyOn(board, "run");
      const pinRuns = () => runs.mock.calls.filter(([slice]) => slice === "pins").length;
      const stop = board.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      const first = board.snapshot.pinsAt;
      expect(first).not.toBeNull(); // the page stops waiting for pins
      const set = vi.spyOn(cache, "set");
      await vi.advanceTimersByTimeAsync(100_000);
      expect(pinRuns()).toBe(1);
      expect(board.snapshot.pinsAt).toBe(first);
      expect(set.mock.calls.filter(([key]) => key === "snapshot")).toEqual([]);

      const pin: Pin = { id: "busy", slug: "o/r", workflowId: 1, workflowName: "busy", branch: "main" };
      board.setConfig(normaliseConfig({ pins: [pin] }));
      await vi.advanceTimersByTimeAsync(0);
      expect(listRuns).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(listRuns).toHaveBeenCalledTimes(2);
      stop();
    });

    it("drops pin states saved for pins no longer in the settings", async () => {
      const pin: Pin = { id: "gone", slug: "o/r", workflowId: 1, workflowName: "gone", branch: "main" };
      const cache = new Cache(":memory:");
      cache.set("snapshot", { pins: [{ pin, runs: [] }], pinsAt: "2026-12-01T00:00:00Z" });
      const board = new Board(normaliseConfig({}), cache, ci); // config.json lost the pin by hand
      expect(board.snapshot.pins).toHaveLength(1);
      const stop = board.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(board.snapshot.pins).toEqual([]);
      expect(cache.get<Partial<Snapshot>>("snapshot")?.pins).toEqual([]);
      stop();
    });

    it("moves pinsAt only when a pin was read, not when every idle pin was skipped", async () => {
      const pins: Pin[] = [{ id: "idle", slug: "o/r", workflowId: 1, workflowName: "idle", branch: "main" }];
      const listRuns = vi.fn(async () => [run("completed", 120)]);
      const board = new Board(normaliseConfig({ pins }), new Cache(":memory:"), { listRuns } as unknown as CiProvider);
      const stop = board.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(1_000);
      const first = board.snapshot.pinsAt;
      expect(first).not.toBeNull();
      await vi.advanceTimersByTimeAsync(100_000); // pins runs at 20, 40, ... 100 seconds skip the idle pin
      expect(listRuns).toHaveBeenCalledTimes(1);
      expect(board.snapshot.pinsAt).toBe(first);
      await vi.advanceTimersByTimeAsync(80_000); // 180 seconds: read again
      expect(listRuns).toHaveBeenCalledTimes(2);
      expect(board.snapshot.pinsAt).not.toBe(first);
      stop();
    });
  });
});
