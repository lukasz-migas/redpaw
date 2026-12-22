import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, watch, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache, normaliseConfig } from "../src/server/config.ts";
import { GitWatcher } from "../src/server/gitWatch.ts";

/** Some sandboxes refuse to watch any folder; redpaw then polls, and there is nothing to test. */
const canWatch = await new Promise<boolean>((resolve) => {
  const probe = watch(os.tmpdir());
  probe.on("error", () => resolve(false));
  setTimeout(() => {
    probe.close();
    resolve(true);
  }, 200);
});

let root = "";
let app = "";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
const commit = (cwd: string, name: string) => {
  writeFileSync(path.join(cwd, name), `${name}\n`);
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", name);
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-watch-")));
  app = path.join(root, "app");
  mkdirSync(app);
  git(app, "init", "-q", "-b", "main");
  commit(app, "first");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe.skipIf(!canWatch)("GitWatcher", () => {
  let changed: string[] = [];
  let watcher: GitWatcher;
  const sync = async () => {
    watcher.sync(new Map([[app, path.join(app, ".git")]]));
    await delay(400); // macOS may still report what happened just before the watch
    changed = [];
  };

  beforeEach(() => {
    watcher = new GitWatcher((clone) => changed.push(clone));
  });
  afterEach(() => watcher.close());

  it("reports a commit in the clone and in a linked worktree once each", async () => {
    git(app, "worktree", "add", "-q", "-b", "agent", path.join(root, "agent"));
    await sync();
    commit(app, "second");
    await vi.waitFor(() => expect(changed).toEqual([app]), 5_000);
    await delay(3_100); // past the gap between two reports of one clone
    changed = [];
    commit(path.join(root, "agent"), "third");
    await vi.waitFor(() => expect(changed).toEqual([app]), 5_000);
  }, 15_000);

  it("says nothing of unstaged edits, objects, locks or FETCH_HEAD", async () => {
    await sync();
    writeFileSync(path.join(app, "first"), "edited\n");
    git(app, "hash-object", "-w", "first");
    writeFileSync(path.join(app, ".git", "FETCH_HEAD"), "");
    writeFileSync(path.join(app, ".git", "index.lock"), "");
    await delay(1_000);
    expect(changed).toEqual([]);
  });

  it("stops when closed, and skips a git folder that is not there", async () => {
    watcher.sync(new Map([["/nowhere", "/nowhere/.git"]]));
    await sync();
    watcher.close();
    commit(app, "second");
    await delay(1_000);
    expect(changed).toEqual([]);
  });
});

it.skipIf(!canWatch)(
  "shows a branch switch made in a terminal at once, and its own reads change nothing",
  async () => {
    const board = new Board(normaliseConfig({ roots: [root], autoFetch: false }), new Cache(":memory:"), {
      listRuns: async () => [],
    } as unknown as CiProvider);
    // GitHub is left alone: nothing but the local scan is asked for
    vi.spyOn(board as unknown as { tick(): void }, "tick").mockImplementation(() => undefined);
    const stop = board.subscribe(() => undefined);
    await board.run("local");
    await delay(400);
    const refresh = vi.spyOn(board, "refreshLocal");
    git(app, "switch", "-qc", "topic");
    await vi.waitFor(() => expect(board.snapshot.local[0]?.worktrees[0]?.branch).toBe("topic"), 4_500);
    await delay(3_500); // a read that wrote to the git folder would be reported by now
    expect(refresh).toHaveBeenCalledTimes(1);
    stop();
  },
  15_000,
);
