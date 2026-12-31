import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pruneAfterMerge, pullBaseAfterMerge } from "../src/server/afterMerge.ts";
import type { AiProvider } from "../src/server/ai.ts";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache, normaliseConfig } from "../src/server/config.ts";
import { git } from "../src/server/git.ts";
import { ActionHistory, commandText, noteCommand, openHistory, Refusal } from "../src/server/history.ts";
import { DEVICE_COOKIE, Remote } from "../src/server/remote.ts";
import { ACTION_PAGE_SIZE, type ActionDetail, type ActionPage, type OperationsPage } from "../src/shared/actions.ts";
import type { BulkSyncPreview, PreCommitResult } from "../src/shared/types.ts";

const DAY = 86_400_000;

type Stored = Omit<ActionDetail, "id">;

const entry = (fields: Partial<Stored> = {}): Stored => ({
  at: Date.now(),
  type: "git.push",
  summary: "Pushed main",
  repo: "o/r",
  branch: "main",
  path: "/repos/r",
  target: null,
  link: null,
  status: "ok",
  durationMs: 10,
  device: null,
  batchId: null,
  batchLabel: null,
  retryId: null,
  error: null,
  commands: [],
  ...fields,
});

describe("ActionHistory store", () => {
  it("lists newest first, with the repos it names, and gives the full detail by id", () => {
    const history = new ActionHistory(":memory:");
    history.add(entry({ summary: "first", repo: "o/b" }));
    const second = history.add(
      entry({
        summary: "second",
        error: "boom",
        status: "failed",
        commands: [{ text: "git push", ok: false, durationMs: 3 }],
      }),
    );
    const page = history.list({});
    expect(page.entries.map((item) => item.summary)).toEqual(["second", "first"]);
    expect(page.more).toBe(false);
    expect(page.repos).toEqual(["o/b", "o/r"]);
    expect(page.entries[0]).not.toHaveProperty("commands");
    expect(history.detail(second.id)).toMatchObject({
      summary: "second",
      error: "boom",
      commands: [{ text: "git push", ok: false, durationMs: 3 }],
    });
    expect(history.detail(9999)).toBeNull();
  });

  it("filters by text, category, repo, status and time", () => {
    const history = new ActionHistory(":memory:");
    const now = Date.now();
    history.add(entry({ summary: "Pushed feat/x", branch: "feat/x", at: now - 2 * DAY }));
    history.add(entry({ type: "pull.merge", summary: "Merged #42 (squash)", target: "#42", repo: "o/other" }));
    history.add(entry({ type: "git.pull", summary: "Pulled main", status: "failed", error: "not a fast-forward" }));
    const summaries = (page: ActionPage) => page.entries.map((item) => item.summary);

    expect(summaries(history.list({ q: "feat/X" }))).toEqual(["Pushed feat/x"]);
    expect(summaries(history.list({ q: "fast-forward" }))).toEqual(["Pulled main"]);
    expect(summaries(history.list({ q: "100%" }))).toEqual([]);
    expect(summaries(history.list({ category: "pull" }))).toEqual(["Merged #42 (squash)"]);
    expect(summaries(history.list({ type: "pull.merge" }))).toEqual(["Merged #42 (squash)"]);
    expect(summaries(history.list({ type: "git.pull" }))).toEqual(["Pulled main"]);
    expect(summaries(history.list({ except: "git" }))).toEqual(["Merged #42 (squash)"]);
    expect(summaries(history.list({ repo: "o/other" }))).toEqual(["Merged #42 (squash)"]);
    expect(summaries(history.list({ failed: true }))).toEqual(["Pulled main"]);
    expect(summaries(history.list({ since: now - DAY }))).toEqual(["Pulled main", "Merged #42 (squash)"]);
  });

  it("pages with a cursor", () => {
    const history = new ActionHistory(":memory:");
    for (let n = 1; n <= 5; n += 1) history.add(entry({ summary: `n${n}` }));
    const first = history.list({ limit: 2 });
    expect(first.entries.map((item) => item.summary)).toEqual(["n5", "n4"]);
    expect(first.more).toBe(true);
    const last = history.list({ limit: 2, before: (first.entries[1] as { id: number }).id });
    expect(last.entries.map((item) => item.summary)).toEqual(["n3", "n2"]);
    expect(history.list({ limit: 2, before: (last.entries[1] as { id: number }).id }).more).toBe(false);
  });

  it("keeps only the newest entries within the age limit", () => {
    const history = new ActionHistory(":memory:", { maxEntries: 3, keepDays: 10 });
    history.add(entry({ summary: "old", at: Date.now() - 11 * DAY }));
    for (let n = 1; n <= 4; n += 1) history.add(entry({ summary: `n${n}` }));
    expect(history.list({}).entries.map((item) => item.summary)).toEqual(["n4", "n3", "n2"]);
  });

  it("drops entries that grew too old while it was closed", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "redpaw-history-file-"));
    try {
      const file = path.join(dir, "history.db");
      const before = new ActionHistory(file, { keepDays: 365 });
      before.add(entry({ summary: "old", at: Date.now() - 11 * DAY }));
      before.close();
      const after = new ActionHistory(file, { keepDays: 10 });
      expect(after.list({}).entries).toEqual([]);
      after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves out entries past the age limit even before they are dropped", () => {
    const history = new ActionHistory(":memory:", { keepDays: 10 });
    history.add(entry({ summary: "new" }));
    // the entry ages while the server runs and nothing new is added
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 11 * DAY);
      expect(history.list({})).toMatchObject({ entries: [], repos: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("is kept in memory when its file cannot be opened", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "redpaw-history-bad-"));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // a folder where the file should be
      const history = openHistory(dir);
      history.add(entry());
      expect(history.list({}).entries).toHaveLength(1);
      expect(quiet).toHaveBeenCalled();
    } finally {
      quiet.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clears everything, and tells subscribers about each new entry and the clearing", () => {
    const history = new ActionHistory(":memory:");
    const heard: (number | null)[] = [];
    const stop = history.subscribe((item) => heard.push(item?.id ?? null));
    const added = history.add(entry());
    history.clear();
    stop();
    history.add(entry());
    expect(heard).toEqual([added.id, null]);
    history.clear();
    expect(history.list({}).entries).toEqual([]);
  });
});

describe("ActionHistory batches", () => {
  const batch = { id: "b1", label: "Pull all" };

  it("lists a running batch with its steps, and the time it ended once it ends", () => {
    const history = new ActionHistory(":memory:");
    const heard: (number | null)[] = [];
    history.subscribe((item) => heard.push(item?.id ?? null));
    history.startBatch(batch, 3);
    history.add(entry({ summary: "one", batchId: "b1", batchLabel: "Pull all" }));
    history.add(entry({ summary: "single" }));
    history.add(entry({ type: "ai.commit-message", summary: "AI" }));
    let page = history.operations(0);
    expect(page.batches).toMatchObject([{ id: "b1", label: "Pull all", total: 3, endedAt: null, interrupted: false }]);
    // AI calls change nothing, so the panel leaves them out
    expect(page.entries.map((item) => item.summary)).toEqual(["single", "one"]);
    history.endBatch(batch);
    page = history.operations(0);
    expect(page.batches[0]?.endedAt).toEqual(expect.any(Number));
    expect(page.batches[0]?.interrupted).toBe(false);
    // starting and ending tell the subscribers, so open pages read again
    expect(heard.filter((id) => id === null)).toHaveLength(2);
  });

  it("lists the steps of a listed batch recorded before the time asked for", () => {
    const history = new ActionHistory(":memory:");
    history.startBatch(batch, 2);
    history.add(entry({ summary: "early", batchId: "b1", at: Date.now() - 2 * DAY }));
    history.add(entry({ summary: "old single", at: Date.now() - 2 * DAY }));
    const page = history.operations(Date.now() - DAY);
    expect(page.entries.map((item) => item.summary)).toEqual(["early"]);
  });

  it("marks a batch left running by a redpaw that stopped as interrupted", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "redpaw-history-batch-"));
    try {
      const file = path.join(dir, "history.db");
      const before = new ActionHistory(file);
      before.startBatch(batch, 4);
      before.add(entry({ batchId: "b1" }));
      before.close();
      const after = new ActionHistory(file);
      expect(after.operations(0).batches).toMatchObject([{ id: "b1", total: 4, interrupted: true }]);
      expect(after.operations(0).batches[0]?.endedAt).toEqual(expect.any(Number));
      after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("corrects a run marked interrupted by another redpaw starting on the same file once it ends", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "redpaw-history-twice-"));
    try {
      const file = path.join(dir, "history.db");
      const running = new ActionHistory(file);
      running.startBatch(batch, 2);
      // a second start that then fails to take the port still opened the history
      new ActionHistory(file).close();
      expect(running.operations(0).batches[0]?.interrupted).toBe(true);
      running.endBatch(batch);
      expect(running.operations(0).batches[0]?.interrupted).toBe(false);
      running.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says when entries of the day were left out", () => {
    const history = new ActionHistory(":memory:");
    for (let n = 0; n < ACTION_PAGE_SIZE; n += 1) history.add(entry());
    expect(history.operations(0)).toMatchObject({ more: false });
    history.add(entry());
    const page = history.operations(0);
    expect(page.more).toBe(true);
    expect(page.entries).toHaveLength(ACTION_PAGE_SIZE);
  });

  it("forgets ended batches when cleared, and keeps a running one", () => {
    const history = new ActionHistory(":memory:");
    history.startBatch(batch, 1);
    history.endBatch(batch);
    history.startBatch({ id: "b2", label: "Fetch all" }, 2);
    history.clear();
    expect(history.operations(0).batches.map((item) => item.id)).toEqual(["b2"]);
  });

  it("drops ended batches past the age limit with their entries", () => {
    const history = new ActionHistory(":memory:", { keepDays: 10 });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      history.startBatch(batch, 1);
      history.endBatch(batch);
      vi.setSystemTime(Date.now() + 11 * DAY);
      history.add(entry());
      expect(history.operations(0).batches).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("commandText", () => {
  it("keeps only the first line of a commit message and shortens long arguments", () => {
    expect(commandText("git", ["commit", "--only", "-m", "title\n\nlong body", "--", "a b.txt"])).toBe(
      'git commit --only -m title -- "a b.txt"',
    );
    expect(commandText("git", ["commit", "--message=one\ntwo"])).toBe("git commit --message=one");
    const long = commandText("git", ["add", "x".repeat(500)]);
    expect(long.length).toBeLessThan(220);
    expect(long.endsWith("...")).toBe(true);
  });
});

describe("ActionHistory.record", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-history-")));
    execFileSync("git", ["init", "-q", "-b", "main", root]);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("captures the git commands run inside an action, and none outside one", async () => {
    const history = new ActionHistory(":memory:");
    await git(root, ["status", "--porcelain"]);
    await history.record({ type: "git.fetch", summary: "Fetched r" }, async () => {
      await git(root, ["rev-parse", "--git-dir"]);
    });
    await git(root, ["status", "--porcelain"]);
    const [only] = history.list({}).entries;
    const detail = history.detail(only?.id ?? 0);
    expect(detail?.commands.map((command) => command.text)).toEqual(["git --no-optional-locks rev-parse --git-dir"]);
    expect(detail?.status).toBe("ok");
  });

  it("records a failure with its error and throws it on", async () => {
    const history = new ActionHistory(":memory:");
    await expect(
      history.record({ type: "git.switch", summary: "Switched to nope" }, () => git(root, ["switch", "nope"])),
    ).rejects.toThrow();
    const detail = history.detail(history.list({}).entries[0]?.id ?? 0);
    expect(detail?.status).toBe("failed");
    expect(detail?.error).toMatch(/nope/);
    expect(detail?.commands).toHaveLength(1);
    expect(detail?.commands[0]?.ok).toBe(false);
  });

  it("records nothing for a refusal, and throws it on", async () => {
    const history = new ActionHistory(":memory:");
    await expect(
      history.record({ type: "ai.standup", summary: "Standup" }, async () => {
        throw new Refusal("There is no activity to write about");
      }),
    ).rejects.toThrow("There is no activity to write about");
    expect(history.list({}).entries).toEqual([]);
  });

  it("keeps the commands of actions running at the same time apart", async () => {
    const history = new ActionHistory(":memory:");
    await Promise.all(
      ["a", "b"].map((name) =>
        history.record({ type: "git.fetch", summary: name }, async () => {
          await git(root, ["rev-parse", "--git-dir"]);
          await git(root, ["log", "-1", `--format=${name}`]).catch(() => "");
        }),
      ),
    );
    for (const item of history.list({}).entries) {
      const texts = history.detail(item.id)?.commands.map((command) => command.text) ?? [];
      expect(texts).toHaveLength(2);
      expect(texts[1]).toContain(`--format=${item.summary}`);
    }
  });

  it("lets the action fill in what it learns, and fail without throwing", async () => {
    const history = new ActionHistory(":memory:");
    const result = await history.record({ type: "pull.create", summary: "Opened a pull request" }, async (fields) => {
      fields.summary = "Opened #7";
      fields.error = "pushed, but GitHub refused the pull request";
      return 7;
    });
    expect(result).toBe(7);
    expect(history.list({}).entries[0]).toMatchObject({ summary: "Opened #7", status: "failed" });
  });

  it("marks a command still running when its action ended, and ignores how it ends later", async () => {
    const history = new ActionHistory(":memory:");
    let late: (ok: boolean) => void = () => undefined;
    await history.record({ type: "git.fetch", summary: "Fetched r" }, async () => {
      late = noteCommand(() => "git fetch");
    });
    late(true);
    const detail = history.detail(history.list({}).entries[0]?.id ?? 0);
    expect(detail?.commands).toMatchObject([{ text: "git fetch", ok: false, running: true }]);
  });

  it("still lets the action through when the history cannot be written", async () => {
    const history = new ActionHistory(":memory:");
    history.close();
    await expect(history.record({ type: "git.fetch", summary: "x" }, async () => 1)).resolves.toBe(1);
  });
});

describe("routes record actions", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-history-routes-")));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const LOCAL = { local: true };
  const noCi = {} as CiProvider;
  const sh = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

  /** A bare upstream and a clone of it with one pushed commit. */
  const makeClone = (name: string): string => {
    sh(root, "init", "-q", "--bare", "-b", "main", `${name}.git`);
    sh(root, "clone", "-q", `${name}.git`, name);
    const clone = path.join(root, name);
    for (const [key, value] of [
      ["user.name", "t"],
      ["user.email", "t@example.com"],
      ["commit.gpgsign", "false"],
    ]) {
      sh(clone, "config", key as string, value as string);
    }
    writeFileSync(path.join(clone, "a.txt"), "one\n");
    sh(clone, "add", ".");
    sh(clone, "commit", "-qm", "first");
    sh(clone, "push", "-q", "-u", "origin", "HEAD:main");
    return clone;
  };

  const appWith = (
    clones: string[],
    { config = { hidden: [] }, ai, githubClone }: { config?: object; ai?: AiProvider; githubClone?: string } = {},
  ) => {
    const board = {
      snapshot: {
        local: clones.map((clone) => ({
          path: clone,
          name: path.basename(clone),
          origin: "upstream",
          slug: clone === githubClone ? "o/r" : null,
          worktrees: [{ path: clone, branch: "main", upstream: "origin/main" }],
        })),
        remote: { "o/r": { slug: "o/r", defaultBranch: "main" } },
      },
      config,
      run: async () => undefined,
      refreshLocal: async () => undefined,
    } as unknown as Board;
    const history = new ActionHistory(":memory:");
    const remote = new Remote(0, null);
    const app = createApp(board, new Cache(":memory:"), noCi, remote, ai && (() => ai), history);
    const send = (url: string, body: unknown) =>
      app.request(
        url,
        {
          method: "POST",
          headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        LOCAL,
      );
    const read = async <T>(url: string): Promise<T> => {
      const response = await app.request(url, { headers: { host: "127.0.0.1:4317" } }, LOCAL);
      expect(response.status).toBe(200);
      return (await response.json()) as T;
    };
    /** A request from a paired phone: through the remote port, so without the local flag. */
    const phone = (url: string, body: unknown, cookie?: string) =>
      app.request(url, {
        method: "POST",
        headers: {
          host: "192.168.1.20:4318",
          "content-type": "application/json",
          "user-agent": "Mozilla/5.0 (iPhone) Safari/604.1",
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      });
    const bulkPull = async () => {
      const response = await send("/api/git/bulk/preview", { action: "pull" });
      expect(response.status).toBe(200);
      const rows = (await response.json()) as BulkSyncPreview[];
      return send("/api/git/bulk", {
        action: "pull",
        targets: rows.filter((row) => !row.skip).map((row) => row.target),
      });
    };
    return { board, history, remote, send, read, phone, bulkPull };
  };

  it("a push records one ok entry with the git commands it ran", async () => {
    const clone = makeClone("app");
    const { send, read } = appWith([clone]);
    writeFileSync(path.join(clone, "a.txt"), "two\n");
    sh(clone, "commit", "-qam", "second");
    sh(clone, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(path.join(clone, ".git", "hooks", "pre-push"), "#!/bin/sh\necho 'Push checks passed'\n", {
      mode: 0o755,
    });
    expect((await send("/api/git/push", { path: clone })).status).toBe(200);

    const page = await read<ActionPage>("/api/actions");
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({ type: "git.push", status: "ok", repo: "app", branch: "main", path: clone });
    const detail = await read<ActionDetail>(`/api/actions/detail?id=${page.entries[0]?.id}`);
    expect(detail.commands).toContainEqual(
      expect.objectContaining({
        text: "git --no-optional-locks push",
        output: expect.stringContaining("Push checks passed"),
      }),
    );
  });

  it("keeps hook diagnostics when a pre-commit failure stops commit and push", async () => {
    const clone = makeClone("app");
    const { send, read } = appWith([clone]);
    sh(clone, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(
      path.join(clone, ".git", "hooks", "pre-commit"),
      "#!/bin/sh\nprintf '\\033[31mBiome reported an error\\033[0m\\n'\necho 'TypeScript failed' >&2\nexit 1\n",
      { mode: 0o755 },
    );
    writeFileSync(path.join(clone, "a.txt"), "two\n");

    const response = await send("/api/git/commit", { path: clone, files: ["a.txt"], message: "second", push: true });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      step: "commit",
      error: expect.stringContaining("TypeScript failed"),
    });
    const page = await read<ActionPage>("/api/actions?failed=1");
    const detail = await read<ActionDetail>(`/api/actions/detail?id=${page.entries[0]?.id}`);
    const failed = detail.commands.find((command) => command.text.startsWith("git --no-optional-locks commit "));
    expect(failed?.ok).toBe(false);
    expect(failed?.output).toContain("Biome reported an error");
    expect(failed?.output).toContain("TypeScript failed");
    expect(failed?.output).not.toContain("\x1b");
    expect(detail.commands.some((command) => command.text.endsWith(" push"))).toBe(false);
  });

  it("reports a refused push after committing the last change", async () => {
    const clone = makeClone("app");
    const { board, send, read } = appWith([clone]);
    board.refreshLocal = async () => {
      throw new Error("refresh failed");
    };
    sh(clone, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(path.join(clone, ".git", "hooks", "pre-push"), "#!/bin/sh\necho 'Push blocked' >&2\nexit 1\n", {
      mode: 0o755,
    });
    writeFileSync(path.join(clone, "a.txt"), "two\n");
    const response = await send("/api/git/commit", { path: clone, files: ["a.txt"], message: "second", push: true });

    expect(response.status).toBe(500);
    const head = sh(clone, "rev-parse", "HEAD");
    expect(await response.json()).toMatchObject({
      step: "push",
      error: expect.stringContaining("Push blocked"),
      localCommit: { branch: "main", head },
    });
    expect(sh(clone, "status", "--porcelain")).toBe("");
    expect(sh(clone, "log", "-1", "--format=%s")).toBe("second");
    const page = await read<ActionPage>("/api/actions?failed=1");
    const detail = await read<ActionDetail>(`/api/actions/detail?id=${page.entries[0]?.id}`);
    expect(detail.commands.at(-1)).toMatchObject({ ok: false, output: expect.stringContaining("Push blocked") });
    rmSync(path.join(clone, ".git", "hooks", "pre-push"));
    sh(clone, "switch", "-c", "other");
    const retry = { path: clone, retry: { branch: "main", head } };
    expect(await (await send("/api/git/push", retry)).json()).toMatchObject({ recovered: false });
    sh(clone, "switch", "main");
    sh(clone, "commit", "--allow-empty", "-qm", "third");
    expect(await (await send("/api/git/push", retry)).json()).toMatchObject({ recovered: true });
    expect(sh(clone, "log", "-1", "--format=%s", "origin/main")).toBe("third");
  });

  it("runs pre-commit on the selected whole files without changing HEAD or staging", async () => {
    const clone = makeClone("app");
    const { send, read } = appWith([clone]);
    const head = sh(clone, "rev-parse", "HEAD");
    const hook = path.join(clone, ".git", "hooks", "pre-commit");
    sh(clone, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(path.join(clone, "a.txt"), "staged portion\n");
    writeFileSync(path.join(clone, "other.txt"), "staged separately\n");
    sh(clone, "add", "a.txt", "other.txt");
    writeFileSync(path.join(clone, "a.txt"), "whole working copy\n");
    writeFileSync(path.join(clone, "new.txt"), "untracked\n");
    writeFileSync(
      hook,
      "#!/bin/sh\nset -e\ngit diff --cached --name-only\ngit show :a.txt\necho 'applied a fix' > a.txt\ngit add a.txt\n",
      { mode: 0o755 },
    );

    const body = { path: clone, files: ["a.txt", "new.txt"] };
    const response = await send("/api/git/pre-commit", body);
    expect(response.status).toBe(200);
    const result = (await response.json()) as PreCommitResult;
    expect(result).toEqual({ error: null, output: expect.stringContaining("a.txt\nnew.txt\nwhole working copy") });
    expect(result.output).not.toContain("other.txt");
    expect(sh(clone, "rev-parse", "HEAD")).toBe(head);
    expect(sh(clone, "diff", "--cached", "--name-only")).toBe("a.txt\nother.txt");
    expect(sh(clone, "show", ":a.txt")).toBe("staged portion");
    expect(readFileSync(path.join(clone, "a.txt"), "utf8")).toBe("applied a fix\n");

    writeFileSync(hook, "#!/bin/sh\necho 'check failed' >&2\nexit 1\n");
    const failed = await send("/api/git/pre-commit", body);
    expect(failed.status).toBe(200);
    expect(await failed.json()).toMatchObject({
      error: "check failed",
      output: expect.stringContaining("check failed"),
    });
    expect(sh(clone, "rev-parse", "HEAD")).toBe(head);
    const page = await read<ActionPage>("/api/actions?type=git.pre-commit");
    expect(page.entries.map(({ status }) => status)).toEqual(["failed", "ok"]);
    const detail = await read<ActionDetail>(`/api/actions/detail?id=${page.entries[0]?.id}`);
    expect(detail.commands.at(-1)).toMatchObject({ ok: false, output: expect.stringContaining("check failed") });
  });

  it("returns output when a pre-commit hook removes the last change", async () => {
    const clone = makeClone("app");
    const { send } = appWith([clone]);
    sh(clone, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(
      path.join(clone, ".git", "hooks", "pre-commit"),
      "#!/bin/sh\nset -e\ngit show HEAD:a.txt > a.txt\necho 'Restored a.txt'\n",
      { mode: 0o755 },
    );
    writeFileSync(path.join(clone, "a.txt"), "two\n");
    const response = await send("/api/git/pre-commit", { path: clone, files: ["a.txt"] });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ error: null, output: expect.stringContaining("Restored a.txt") });
    expect(sh(clone, "status", "--porcelain")).toBe("");
  });

  it("keeps unselected files out of the index when a directory replaces a selected deletion", async () => {
    const clone = makeClone("app");
    const { send } = appWith([clone]);
    sh(clone, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(path.join(clone, ".git", "hooks", "pre-commit"), "#!/bin/sh\ngit diff --cached --name-status\n", {
      mode: 0o755,
    });
    rmSync(path.join(clone, "a.txt"));
    mkdirSync(path.join(clone, "a.txt"));
    writeFileSync(path.join(clone, "a.txt", "unselected.txt"), "unselected\n");
    const response = await send("/api/git/pre-commit", { path: clone, files: ["a.txt"] });
    expect(await response.json()).toMatchObject({ error: null, output: expect.stringMatching(/D\ta\.txt$/) });
  });

  it.each(["source", "destination"])("excludes an ignored replacement at the rename %s from hooks", async (side) => {
    const clone = makeClone("app");
    const { send } = appWith([clone]);
    sh(clone, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(path.join(clone, ".git", "hooks", "pre-commit"), "#!/bin/sh\ngit diff --cached --name-status\n", {
      mode: 0o755,
    });
    writeFileSync(path.join(clone, ".git", "info", "exclude"), "a.txt\nprivate.txt\n");
    sh(clone, "mv", "a.txt", "b.txt");
    if (side === "source") {
      writeFileSync(path.join(clone, "a.txt"), "ignored replacement\n");
    } else {
      rmSync(path.join(clone, "b.txt"));
      mkdirSync(path.join(clone, "b.txt"));
      writeFileSync(path.join(clone, "b.txt", "private.txt"), "ignored replacement\n");
    }

    const response = await send("/api/git/pre-commit", { path: clone, files: ["b.txt"] });
    const expected = side === "source" ? /\nR100\ta\.txt\tb\.txt$/ : /\nD\ta\.txt$/;
    expect(await response.json()).toEqual({ error: null, output: expect.stringMatching(expected) });
  });

  it("refuses a selection shared by a deletion and an untracked replacement", async () => {
    const clone = makeClone("app");
    const { send } = appWith([clone]);
    sh(clone, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(path.join(clone, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    sh(clone, "rm", "--cached", "a.txt");
    writeFileSync(path.join(clone, "a.txt"), "untracked replacement\n");
    const response = await send("/api/git/pre-commit", { path: clone, files: ["a.txt"] });
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("both deleted and untracked") });
  });

  it("lists individual untracked files and checks only selected files, including force-staged files", async () => {
    const clone = makeClone("app");
    const { read, send } = appWith([clone]);
    sh(clone, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(path.join(clone, ".git", "hooks", "pre-commit"), "#!/bin/sh\ngit diff --cached --name-only\n", {
      mode: 0o755,
    });
    writeFileSync(path.join(clone, ".git", "info", "exclude"), "*.ignore\n");
    writeFileSync(path.join(clone, "force.ignore"), "force-staged\n");
    sh(clone, "add", "-f", "--", "force.ignore");
    mkdirSync(path.join(clone, "web", "frontend"), { recursive: true });
    writeFileSync(path.join(clone, "web", "frontend", "index.html"), "selected\n");
    writeFileSync(path.join(clone, "web", "frontend", "app.ts"), "unchecked\n");
    writeFileSync(path.join(clone, "web", "frontend", "private.ignore"), "ignored\n");
    expect(await read(`/api/git/changes?path=${encodeURIComponent(clone)}`)).toEqual([
      { path: "force.ignore", kind: "added", staged: true },
      { path: "web/frontend/app.ts", kind: "untracked", staged: false },
      { path: "web/frontend/index.html", kind: "untracked", staged: false },
    ]);
    const response = await send("/api/git/pre-commit", {
      path: clone,
      files: ["force.ignore", "web/frontend/index.html"],
    });
    expect(await response.json()).toMatchObject({
      error: null,
      output: expect.stringMatching(/\nforce\.ignore\nweb\/frontend\/index\.html$/),
    });
  });

  it("commits a selected file beside an ignored replacement without re-adding the replacement", async () => {
    const clone = makeClone("app");
    const { send } = appWith([clone]);
    mkdirSync(path.join(clone, "dir"));
    sh(clone, "mv", "a.txt", "dir/a.txt");
    sh(clone, "commit", "-qm", "move into dir");
    sh(clone, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(path.join(clone, ".git", "hooks", "pre-commit"), "#!/bin/sh\ngit diff --cached --name-status\n", {
      mode: 0o755,
    });
    sh(clone, "rm", "--cached", "dir/a.txt");
    writeFileSync(path.join(clone, "dir", "a.txt"), "ignored replacement\n");
    writeFileSync(path.join(clone, "dir", "b.txt"), "selected\n");
    const body = { path: clone, files: ["dir/b.txt"], message: "add b" };
    writeFileSync(path.join(clone, ".git", "info", "exclude"), "dir/a.txt\n");

    const hooks = await send("/api/git/pre-commit", body);
    const result = (await hooks.json()) as PreCommitResult;
    expect(result.error).toBeNull();
    expect(result.output.split("\n").filter((line) => line.includes("\t"))).toEqual(["A\tdir/b.txt"]);
    expect((await send("/api/git/commit", body)).status).toBe(200);
    expect(sh(clone, "show", "HEAD:dir/a.txt")).toBe("one");
    expect(sh(clone, "show", "HEAD:dir/b.txt")).toBe("selected");
    expect(sh(clone, "diff", "--cached", "--name-status")).toBe("D\tdir/a.txt");
    expect(readFileSync(path.join(clone, "dir", "a.txt"), "utf8")).toBe("ignored replacement\n");
  });

  it.each(["deletion", "rename"])(
    "commits exact paths when a staged %s replaces a file with a directory",
    async (kind) => {
      const clone = makeClone("app");
      const { send } = appWith([clone]);
      writeFileSync(path.join(clone, "other.txt"), "original\n");
      sh(clone, "add", "other.txt");
      sh(clone, "commit", "-qm", "add other");
      sh(clone, "rm", "a.txt");
      mkdirSync(path.join(clone, "a.txt"));
      writeFileSync(path.join(clone, "a.txt", "chosen.txt"), kind === "rename" ? "one\n" : "chosen\n");
      writeFileSync(path.join(clone, "a.txt", "unchecked.txt"), "unchecked\n");
      writeFileSync(path.join(clone, "a.txt", "private.txt"), "ignored\n");
      writeFileSync(path.join(clone, ".git", "info", "exclude"), "private.txt\n");
      writeFileSync(path.join(clone, "other.txt"), "staged\n");
      sh(clone, "add", "a.txt/chosen.txt", "a.txt/unchecked.txt", "other.txt");
      const files = kind === "rename" ? ["a.txt/chosen.txt"] : ["a.txt", "a.txt/chosen.txt"];
      const commit = (files: string[]) => send("/api/git/commit", { path: clone, files, message: "replace file" });

      if (kind === "deletion") {
        const childOnly = await commit(["a.txt/chosen.txt"]);
        expect(await childOnly.json()).toMatchObject({ error: expect.stringContaining("Select the removal of a.txt") });
      }
      const response = await commit(files);
      expect(await response.json()).toMatchObject({ ok: true });
      expect(response.status).toBe(200);
      expect(sh(clone, "ls-tree", "-r", "--name-only", "HEAD")).toBe("a.txt/chosen.txt\nother.txt");
      expect(sh(clone, "diff", "--cached", "--name-status")).toBe("A\ta.txt/unchecked.txt\nM\tother.txt");
      expect(readFileSync(path.join(clone, "a.txt", "private.txt"), "utf8")).toBe("ignored\n");
    },
  );

  it.each(["commit", "pre-commit"])("bounds colored hook errors for %s", async (action) => {
    const clone = makeClone("app");
    const { send, read } = appWith([clone]);
    sh(clone, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(
      path.join(clone, ".git", "hooks", "pre-commit"),
      `#!/bin/sh\nprintf '\\033[31m${"x".repeat(17_000)} end\\033[0m\\n' >&2\nexit 1\n`,
      { mode: 0o755 },
    );
    writeFileSync(path.join(clone, "a.txt"), "two\n");
    const response = await send(`/api/git/${action}`, { path: clone, files: ["a.txt"], message: "second" });
    const large = (await response.json()) as { error: string };
    expect(large.error.length).toBeLessThan(16_100);
    expect(large.error).not.toContain("\x1b");
    expect(large.error).toContain(" end");
    const page = await read<ActionPage>(`/api/actions?type=git.${action}`);
    const detail = await read<ActionDetail>(`/api/actions/detail?id=${page.entries[0]?.id}`);
    expect(detail.error).toBe(large.error);
    expect(detail.commands.at(-1)?.output?.length).toBeLessThan(16_100);
  });

  it.each(["commit", "pre-commit"])("records output from a silent hook failure for %s", async (action) => {
    const clone = makeClone("app");
    const { send, read } = appWith([clone]);
    sh(clone, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(path.join(clone, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    writeFileSync(path.join(clone, "a.txt"), "two\n");
    const response = await send(`/api/git/${action}`, { path: clone, files: ["a.txt"], message: "second" });
    expect(response.status).toBe(action === "commit" ? 500 : 200);
    const page = await read<ActionPage>(`/api/actions?type=git.${action}`);
    const detail = await read<ActionDetail>(`/api/actions/detail?id=${page.entries[0]?.id}`);
    expect(detail.commands.at(-1)?.output).toMatch(/failed with exit code 1/);
    if (action === "pre-commit")
      expect(await response.json()).toMatchObject({ output: detail.commands.at(-1)?.output });
  });

  it("keeps other Git writes out of the worktree until a failing hook exits", async () => {
    const clone = makeClone("app");
    const other = makeClone("other");
    const githubUrl = "https://github.com/o/r.git";
    sh(clone, "remote", "set-url", "origin", githubUrl);
    sh(clone, "config", `url.${path.join(root, "app.git")}.insteadOf`, githubUrl);
    const { board, send, bulkPull } = appWith([clone, other], {
      githubClone: clone,
      config: { pullDefaultAfterMerge: true },
    });
    const marker = path.join(clone, ".git", "hook-started");
    const release = path.join(clone, ".git", "hook-release");
    sh(clone, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(
      path.join(clone, ".git", "hooks", "pre-commit"),
      "#!/bin/sh\ntouch .git/hook-started\nwhile [ ! -f .git/hook-release ]; do sleep 0.05; done\nexit 1\n",
      { mode: 0o755 },
    );
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "gh"),
      '#!/bin/sh\nif [ "$1" = pr ] && [ "$2" = checkout ]; then exec git switch -c checkout-topic; fi\nexit 1\n',
      { mode: 0o755 },
    );
    writeFileSync(path.join(clone, "new.txt"), "new\n");
    sh(clone, "push", "-q", "origin", "HEAD:base");
    const body = { path: clone, files: ["new.txt"], message: "second", push: false };
    const switchRequest = { path: clone, branch: "topic", create: true };
    const pending = send("/api/git/pre-commit", body);
    try {
      await vi.waitFor(() => readFileSync(marker), { timeout: 2_000 });
      expect(await pullBaseAfterMerge(board, "o/r", "main")).toEqual({
        note: expect.stringContaining("in progress"),
        touched: [],
      });
      expect((await send("/api/git/commit", body)).status).toBe(400);
      expect((await send("/api/git/pre-commit", body)).status).toBe(400);
      const batch = await send("/api/git/commit-many", { items: [body] });
      expect(
        (await batch.text())
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toContainEqual(
        expect.objectContaining({ failed: { step: "commit", error: expect.stringContaining("in progress") } }),
      );
      expect((await send("/api/git/switch", switchRequest)).status).toBe(400);
      vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
      const requests = [
        ["/api/git/merge-base", { path: clone, base: "base", head: sh(clone, "rev-parse", "HEAD") }],
        ["/api/git/push", { path: clone }],
        ["/api/git/pull", { path: clone }],
        ["/api/pull/checkout", { slug: "o/r", number: 7 }],
        ["/api/pull/create", { path: clone, base: "main", title: "Test" }],
        ["/api/issue/start", { slug: "o/r", number: 7, worktree: clone, branch: "issue-topic" }],
      ] as const;
      const blocked = [];
      for (const [url, input] of requests) {
        const answer = await send(url, input);
        blocked.push([url, answer.status, (await answer.json()).error]);
      }
      expect(blocked).toEqual(requests.map(([url]) => [url, 400, expect.stringContaining("in progress")]));
      const response = await bulkPull();
      expect(
        (await response.text())
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual(
        expect.arrayContaining([
          {
            result: expect.objectContaining({
              path: clone,
              ok: false,
              skipped: true,
              message: expect.stringContaining("in progress"),
            }),
          },
          { result: expect.objectContaining({ path: other, ok: true }) },
        ]),
      );
      expect((await send("/api/git/switch", { ...switchRequest, path: other })).status).toBe(200);
    } finally {
      vi.unstubAllEnvs();
      writeFileSync(release, "");
      await pending;
    }
    expect(await (await pending).json()).toMatchObject({ error: expect.stringContaining("exit code 1") });
    expect((await send("/api/git/switch", switchRequest)).status).toBe(200);
    expect(sh(clone, "branch", "--show-current")).toBe("topic");
  });

  it("keeps a switch out while a push is waiting on its hook", async () => {
    const clone = makeClone("app");
    const { send } = appWith([clone]);
    writeFileSync(path.join(clone, "a.txt"), "two\n");
    sh(clone, "commit", "-qam", "second");
    sh(clone, "config", "core.hooksPath", ".git/hooks");
    const marker = path.join(clone, ".git", "push-started");
    const release = path.join(clone, ".git", "push-release");
    writeFileSync(
      path.join(clone, ".git", "hooks", "pre-push"),
      "#!/bin/sh\ntouch .git/push-started\nwhile [ ! -f .git/push-release ]; do sleep 0.05; done\n",
      { mode: 0o755 },
    );
    const switching = { path: clone, branch: "topic", create: true };
    const pending = send("/api/git/push", { path: clone });
    try {
      await vi.waitFor(() => readFileSync(marker), { timeout: 2_000 });
      expect((await send("/api/git/switch", switching)).status).toBe(400);
      expect(sh(clone, "branch", "--show-current")).toBe("main");
    } finally {
      writeFileSync(release, "");
      await pending;
    }
    expect((await pending).status).toBe(200);
    expect((await send("/api/git/switch", switching)).status).toBe(200);
  });

  it.each(["manual", "automatic"])("keeps %s pruning out while a linked worktree is pushing", async (mode) => {
    const clone = makeClone("app");
    const linked = path.join(root, "feature");
    sh(clone, "worktree", "add", "-qb", "feature", linked);
    sh(linked, "commit", "-qm", "feature", "--allow-empty");
    const sha = sh(linked, "rev-parse", "HEAD");
    sh(clone, "merge", "--ff-only", "feature");
    sh(clone, "push");
    const { board, send } = appWith([clone], { githubClone: clone, config: { pruneAfterMerge: true } });
    board.snapshot.local[0]?.worktrees.push({
      path: linked,
      branch: "feature",
      head: sha,
      upstream: null,
      ahead: 1,
      behind: 0,
      changed: 0,
      untracked: 0,
      conflicted: 0,
      isMain: false,
    });
    const hooks = path.join(clone, ".git", "hooks");
    sh(clone, "config", "core.hooksPath", hooks);
    writeFileSync(
      path.join(hooks, "pre-push"),
      '#!/bin/sh\ngitdir=$(git rev-parse --path-format=absolute --git-common-dir)\ntouch "$gitdir/push-started"\nwhile [ ! -f "$gitdir/push-release" ]; do sleep 0.05; done\n',
      { mode: 0o755 },
    );
    const pending = send("/api/git/push", { path: linked });
    try {
      await vi.waitFor(() => readFileSync(path.join(clone, ".git", "push-started")), { timeout: 2_000 });
      if (mode === "manual") {
        const response = await send("/api/git/prune", { items: [{ clone, branch: "feature", sha }] });
        expect(await response.text()).toContain("in progress");
      } else {
        expect(
          await pruneAfterMerge(board, "o/r", sha, { headRef: "feature", baseRef: "main", crossRepository: false }),
        ).toEqual({ note: expect.stringContaining("in progress"), touched: [] });
      }
      expect(sh(linked, "rev-parse", "HEAD")).toBe(sha);
    } finally {
      writeFileSync(path.join(clone, ".git", "push-release"), "");
      await pending;
    }
    expect((await pending).status).toBe(200);
  });

  it("a refused action is recorded as failed with git's reason", async () => {
    const clone = makeClone("app");
    const { send, read } = appWith([clone]);
    expect((await send("/api/git/switch", { path: clone, branch: "nope" })).status).toBe(500);
    const page = await read<ActionPage>("/api/actions?failed=1");
    expect(page.entries.map((item) => [item.type, item.status])).toEqual([["git.switch", "failed"]]);
    const detail = await read<ActionDetail>(`/api/actions/detail?id=${page.entries[0]?.id}`);
    expect(detail.error).toMatch(/nope/);
  });

  it("does not record a request refused for its input, which never ran", async () => {
    const { send, history } = appWith([]);
    for (const [url, body, error] of [
      ["/api/pull/merge", { slug: "o/r", number: 3, method: "fast", headSha: "abc" }, "method must be merge"],
      ["/api/pull/comment", { slug: "o/r", number: 3, body: " " }, "The comment is empty"],
      ["/api/issue/close", { slug: "o/r", number: 3, reason: "foo" }, "reason must be completed"],
    ] as const) {
      const response = await send(url, body);
      expect([url, response.status, ((await response.json()) as { error: string }).error]).toEqual([
        url,
        400,
        expect.stringContaining(error),
      ]);
    }
    expect(history.list({}).entries).toEqual([]);
  });

  it("records one entry per selected worktree, sharing a batch", async () => {
    const clones = [makeClone("one"), makeClone("two")];
    const { bulkPull, read } = appWith(clones);
    const response = await bulkPull();
    await response.text();
    const page = await read<ActionPage>("/api/actions?category=git");
    expect(page.entries).toHaveLength(2);
    expect(new Set(page.entries.map((item) => item.repo))).toEqual(new Set(["one", "two"]));
    const batch = page.entries[0]?.batchId;
    expect(batch).toBeTruthy();
    expect(page.entries.every((item) => item.batchId === batch && item.batchLabel === "Pull selected")).toBe(true);
    // the operations panel gets the run with its number of steps, ended
    const operations = await read<OperationsPage>("/api/operations");
    expect(operations.batches).toMatchObject([{ id: batch, label: "Pull selected", total: 2, interrupted: false }]);
    expect(operations.batches[0]?.endedAt).toEqual(expect.any(Number));
    expect(operations.entries).toHaveLength(2);
  });

  it("clears the history", async () => {
    const clone = makeClone("app");
    const { send, read, history } = appWith([clone]);
    await send("/api/git/fetch", { path: clone });
    expect(history.list({}).entries).toHaveLength(1);
    expect((await send("/api/actions/clear", {})).status).toBe(200);
    expect((await read<ActionPage>("/api/actions")).entries).toEqual([]);
  });

  it("records a commit whose pull request was refused up front as failed, without claiming a push", async () => {
    const clone = makeClone("app");
    const { send, read } = appWith([clone]);
    writeFileSync(path.join(clone, "a.txt"), "two\n");
    const items = [{ path: clone, files: ["a.txt"], message: "second", push: false, pull: { title: "x" } }];
    await (await send("/api/git/commit-many", { items })).text();
    const [only] = (await read<ActionPage>("/api/actions")).entries;
    expect(only).toMatchObject({ type: "git.commit", status: "failed", summary: 'Committed "second"' });
    const detail = await read<ActionDetail>(`/api/actions/detail?id=${only?.id}`);
    expect(detail.error).toMatch(/^pull failed: /);
  });

  it("records a pairing only when the code was right", async () => {
    const { phone, remote, history } = appWith([]);
    expect((await phone("/api/pair", { code: "guess" })).status).toBe(400);
    expect(history.list({}).entries).toEqual([]);
    expect((await phone("/api/pair", { code: remote.startPairing().code })).status).toBe(200);
    expect(history.list({}).entries).toMatchObject([{ type: "remote.pair", device: "iPhone, Safari" }]);
  });

  it("lets only this computer clear the history", async () => {
    const { phone, remote, history } = appWith([]);
    history.add(entry());
    const token = remote.pair(remote.startPairing().code, "Phone") as string;
    const response = await phone("/api/actions/clear", {}, `${DEVICE_COOKIE}=${token}`);
    expect(response.status).toBe(403);
    expect(history.list({}).entries).toHaveLength(1);
  });

  it("records an AI commit message with the git commands that read the diffs, filterable by its type", async () => {
    const clone = makeClone("app");
    const complete = vi.fn<AiProvider["complete"]>(async () => "Add a greeting\n\nSays hello.");
    const ai: AiProvider = { label: "Test model", complete };
    const { send, read } = appWith([clone], { config: normaliseConfig({ commitAi: { provider: "claude" } }), ai });
    writeFileSync(path.join(clone, "a.txt"), "two\n");
    mkdirSync(path.join(clone, "web"));
    writeFileSync(path.join(clone, "web", "index.html"), "hello\n");
    writeFileSync(path.join(clone, "web", "app.ts"), "export {};\n");
    const files = ["a.txt", "web/index.html", "web/app.ts"];
    expect((await send("/api/git/commit-message", { path: clone, files })).status).toBe(200);
    const material = complete.mock.calls[0]?.[1];
    expect(material).toContain("\n+two\n");
    expect(material).toContain("\n+hello\n");
    expect(material).toContain("\n+export {};\n");
    await send("/api/git/fetch", { path: clone });

    const page = await read<ActionPage>("/api/actions?type=ai.commit-message");
    expect(page.entries).toMatchObject([
      {
        type: "ai.commit-message",
        status: "ok",
        summary: "Commit message by Test model: Add a greeting",
        repo: "app",
        branch: "main",
      },
    ]);
    expect((await read<ActionPage>("/api/actions?category=ai")).entries).toHaveLength(1);
    expect((await read<ActionPage>("/api/actions?except=ai")).entries.map((item) => item.type)).toEqual(["git.fetch"]);
    const detail = await read<ActionDetail>(`/api/actions/detail?id=${page.entries[0]?.id}`);
    expect(
      detail.commands.filter((command) => command.text.startsWith("git --no-optional-locks status ")),
    ).toHaveLength(1);
    expect(detail.commands.filter((command) => command.text.startsWith("git --no-optional-locks diff "))).toHaveLength(
      3,
    );
  });

  it("does not record an AI request refused before anything was sent", async () => {
    const clone = makeClone("app");
    const ai: AiProvider = { label: "Test model", complete: async () => "never asked" };
    const { send, history } = appWith([clone], { config: normaliseConfig({ commitAi: { provider: "claude" } }), ai });
    const response = await send("/api/git/commit-message", { path: clone, files: ["nothing.txt"] });
    // a refusal answers 400, which the page takes as "never ran": no link to the history
    expect([response.status, await response.json()]).toEqual([400, { error: "No files selected" }]);
    expect(history.list({}).entries).toEqual([]);
  });

  it("refuses filters it does not know", async () => {
    const { read } = appWith([]);
    await expect(read("/api/actions?category=nope")).rejects.toThrow();
    await expect(read("/api/actions?type=git.nope")).rejects.toThrow();
    await expect(read("/api/actions?except=nope")).rejects.toThrow();
    await expect(read("/api/actions?before=x")).rejects.toThrow();
  });
});
