import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache } from "../src/server/config.ts";
import { git } from "../src/server/git.ts";
import { ActionHistory, commandText } from "../src/server/history.ts";
import { Remote } from "../src/server/remote.ts";
import type { ActionDetail, ActionPage } from "../src/shared/actions.ts";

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

  it("clears everything, and tells subscribers about each new entry", () => {
    const history = new ActionHistory(":memory:");
    const heard: number[] = [];
    const stop = history.subscribe((item) => heard.push(item.id));
    const added = history.add(entry());
    stop();
    history.add(entry());
    expect(heard).toEqual([added.id]);
    history.clear();
    expect(history.list({}).entries).toEqual([]);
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

  const appWith = (clones: string[]) => {
    const board = {
      snapshot: {
        local: clones.map((clone) => ({
          path: clone,
          name: path.basename(clone),
          origin: "upstream",
          slug: null,
          worktrees: [{ path: clone, branch: "main", upstream: "origin/main" }],
        })),
        remote: { "o/r": { slug: "o/r" } },
      },
      config: { hidden: [] },
      run: async () => undefined,
      refreshLocal: async () => undefined,
    } as unknown as Board;
    const history = new ActionHistory(":memory:");
    const app = createApp(board, new Cache(":memory:"), noCi, new Remote(0, null), undefined, history);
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
    return { history, send, read };
  };

  it("a push records one ok entry with the git commands it ran", async () => {
    const clone = makeClone("app");
    const { send, read } = appWith([clone]);
    writeFileSync(path.join(clone, "a.txt"), "two\n");
    sh(clone, "commit", "-qam", "second");
    expect((await send("/api/git/push", { path: clone })).status).toBe(200);

    const page = await read<ActionPage>("/api/actions");
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({ type: "git.push", status: "ok", repo: "app", branch: "main", path: clone });
    const detail = await read<ActionDetail>(`/api/actions/detail?id=${page.entries[0]?.id}`);
    expect(detail.commands.map((command) => command.text)).toContain("git --no-optional-locks push");
  });

  it("a refused action is recorded as failed with GitHub's or git's reason", async () => {
    const clone = makeClone("app");
    const { send, read } = appWith([clone]);
    expect((await send("/api/git/switch", { path: clone, branch: "nope" })).status).toBe(500);
    expect((await send("/api/pull/merge", { slug: "o/r", number: 3 })).status).toBe(502);
    const page = await read<ActionPage>("/api/actions?failed=1");
    expect(page.entries.map((item) => [item.type, item.status])).toEqual([
      ["pull.merge", "failed"],
      ["git.switch", "failed"],
    ]);
    const merge = await read<ActionDetail>(`/api/actions/detail?id=${page.entries[0]?.id}`);
    expect(merge.error).toMatch(/method/);
    expect(merge.link).toEqual({ page: "pull", slug: "o/r", number: 3 });
  });

  it("pull all records one entry per worktree, sharing a batch", async () => {
    const clones = [makeClone("one"), makeClone("two")];
    const { send, read } = appWith(clones);
    const response = await send("/api/git/bulk", { action: "pull" });
    await response.text();
    const page = await read<ActionPage>("/api/actions?category=git");
    expect(page.entries).toHaveLength(2);
    expect(new Set(page.entries.map((item) => item.repo))).toEqual(new Set(["one", "two"]));
    const batch = page.entries[0]?.batchId;
    expect(batch).toBeTruthy();
    expect(page.entries.every((item) => item.batchId === batch && item.batchLabel === "Pull all")).toBe(true);
  });

  it("clears the history", async () => {
    const clone = makeClone("app");
    const { send, read, history } = appWith([clone]);
    await send("/api/git/fetch", { path: clone });
    expect(history.list({}).entries).toHaveLength(1);
    expect((await send("/api/actions/clear", {})).status).toBe(200);
    expect((await read<ActionPage>("/api/actions")).entries).toEqual([]);
  });

  it("refuses filters it does not know", async () => {
    const { read } = appWith([]);
    await expect(read("/api/actions?category=nope")).rejects.toThrow();
    await expect(read("/api/actions?before=x")).rejects.toThrow();
  });
});
