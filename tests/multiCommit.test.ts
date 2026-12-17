import * as childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache } from "../src/server/config.ts";
import { commitPushPull } from "../src/server/multiCommit.ts";
import { Remote } from "../src/server/remote.ts";
import { canCommit, commitManyLabel, type RepoRow } from "../src/shared/board.ts";
import type { FileChange, MultiCommitItem, MultiCommitOutcome, WorktreeState } from "../src/shared/types.ts";
import {
  CommitMessagePreview,
  commitCandidates,
  currentCommitChoice,
  draftTargets,
  effectiveMessage,
  multiCommitItems,
  multiCommitSteps,
  outcomeText,
  recordOutcome,
  retryItems,
  runLimited,
  sameFiles,
} from "../src/web/components/MultiCommitDialog.tsx";

// the token normally comes from `gh auth token`; git itself still runs
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (file: string, ...rest: unknown[]) => {
      if (file !== "gh") return (actual.execFile as (...args: unknown[]) => unknown)(file, ...rest);
      const done = rest.at(-1) as (error: null, out: string, err: string) => void;
      done(null, "test-token\n", "");
    },
  };
});

const worktree = (branch: string, extra: Partial<WorktreeState> = {}): WorktreeState => ({
  path: `/code/${branch}`,
  branch,
  head: "abc1234",
  upstream: null,
  ahead: 0,
  behind: 0,
  changed: 1,
  untracked: 0,
  conflicted: 0,
  isMain: false,
  ...extra,
});

const rows = [
  {
    key: "org/app",
    owner: "org",
    name: "app",
    local: {
      path: "/code/main",
      origin: "git@github.com:org/app.git",
      worktrees: [
        worktree("main"),
        worktree("feature"),
        worktree("clean", { changed: 0 }),
        worktree("stuck", { conflicted: 1 }),
      ],
    },
    remote: { slug: "org/app", defaultBranch: "main", pulls: [] },
  },
  {
    key: "/code/notes",
    owner: "local",
    name: "notes",
    local: { path: "/code/notes", origin: null, worktrees: [worktree("notes", { changed: 0, untracked: 2 })] },
    remote: null,
  },
] as unknown as RepoRow[];

describe("committing in several repos", () => {
  const candidates = commitCandidates(rows);

  it("reconciles an open selection after a refresh and blocks stale file lists", () => {
    const path = "/code/main";
    const read = (...paths: string[]) => ({
      data: paths.map((path): FileChange => ({ path, kind: "modified", staged: false })),
      isSuccess: true,
      fetchStatus: "idle" as const,
    });
    const pick = { included: new Map([["a.txt", false]]), message: "Shared work" };
    const steps = (choice: ReturnType<typeof currentCommitChoice>) =>
      multiCommitSteps(candidates, { [path]: choice }, "", { push: false, pull: false }).map(({ files }) => files);
    const initial = read("a.txt", "b.txt");
    expect(steps(currentCommitChoice(initial, pick))).toEqual([["b.txt"]]);
    expect(steps(currentCommitChoice({ ...initial, fetchStatus: "fetching" }, pick))).toEqual([]);
    expect(steps(currentCommitChoice({ ...initial, fetchStatus: "paused" }, pick))).toEqual([]);
    expect(steps(currentCommitChoice({ ...initial, isSuccess: false }, pick))).toEqual([]);
    expect(steps(currentCommitChoice(read("a.txt", "c.txt"), pick))).toEqual([["c.txt"]]);
    expect(steps(currentCommitChoice(read("a.txt", "d.txt"), pick, ["a.txt"]))).toEqual([]);
  });

  it("offers every worktree with changes and no conflicts, named apart, with what each can do", () => {
    expect(
      candidates.map((candidate) => [candidate.label, candidate.branch, candidate.canPush, candidate.pull]),
    ).toEqual([
      // two worktrees of one repo are told apart by their branch
      ["org/app (main)", "main", true, null],
      ["org/app (feature)", "feature", true, { target: "org/app", base: "main" }],
      ["notes", "notes", false, null],
    ]);
  });

  it("uses the GitHub repo for references independently of whether it can open a pull request", () => {
    expect(candidates.map(({ slug, mentionSlug }) => [slug, mentionSlug])).toEqual([
      ["org/app", "org/app"],
      ["org/app", "org/app"],
      [null, null],
    ]);
  });

  it("resolves bare references in each repo and keeps shared qualified references fixed", () => {
    const message = "Fix #42\n\nSee org/app#42";
    const preview = (slug: string | null) =>
      renderToStaticMarkup(createElement(CommitMessagePreview, { message, slug }));
    expect(preview("org/app").match(/href="https:\/\/github\.com\/org\/app\/issues\/42"/g)).toHaveLength(2);
    expect(preview("org/lib")).toContain('href="https://github.com/org/lib/issues/42"');
    expect(preview("org/lib")).toContain('href="https://github.com/org/app/issues/42"');
    expect(preview(null)).toContain("Fix #42");
    expect(preview(null)).toContain('href="https://github.com/org/app/issues/42"');
  });

  it("lets an own or shared message beat the hint, and flags a step with no message at all", () => {
    const choices = {
      "/code/main": { files: ["a.txt"], message: "Own", hint: "Update a.txt" },
      "/code/feature": { files: ["a.txt", "b.txt"], message: "", hint: null },
    };
    const shared = multiCommitSteps(candidates, choices, "Shared", { push: false, pull: false });
    expect(shared.map((step) => step.message)).toEqual(["Own", "Shared"]);
    const none = multiCommitSteps(candidates, choices, "", { push: false, pull: false });
    expect(none.map((step) => step.message)).toEqual(["Own", ""]);
  });

  it("names the effective message: own, then shared, then the hint", () => {
    const choice = { files: ["a.txt"], message: " Own ", hint: "Update a.txt" };
    expect(effectiveMessage(choice, "Shared")).toBe("Own");
    expect(effectiveMessage({ ...choice, message: "" }, "Shared")).toBe("Shared");
    expect(effectiveMessage({ ...choice, message: "" }, " ")).toBe("Update a.txt");
    expect(effectiveMessage({ ...choice, message: "", hint: null }, "")).toBe("");
  });

  it("falls back to the single-file hint when there is no own or shared message", () => {
    const steps = multiCommitSteps(
      candidates,
      { "/code/main": { files: ["a.txt"], message: "", hint: "Update a.txt" } },
      "",
      { push: false, pull: false },
    );
    expect(steps.map((step) => step.message)).toEqual(["Update a.txt"]);
  });

  it("uses each repo's own message or the shared one, and pushes or opens pull requests only where it can", () => {
    const steps = multiCommitSteps(
      candidates,
      {
        "/code/main": { files: ["a.txt"], message: "" },
        "/code/feature": { files: ["a.txt", "b.txt"], message: "" },
        "/code/notes": { files: ["n.md"], message: "Own note" },
      },
      "Bump version\n\nFor the release.",
      { push: true, pull: true },
    );
    expect(steps.map((step) => [step.candidate.path, step.message, step.push, step.pull?.base ?? null])).toEqual([
      ["/code/main", "Bump version\n\nFor the release.", true, null],
      ["/code/feature", "Bump version\n\nFor the release.", true, "main"],
      ["/code/notes", "Own note", false, null],
    ]);
    expect(steps[1]?.pull).toMatchObject({
      path: "/code/feature",
      target: "org/app",
      title: "Bump version",
      body: "For the release.",
      draft: false,
    });
  });

  it("skips repos with no files chosen yet, and opens no pull request without a push", () => {
    const steps = multiCommitSteps(
      candidates,
      { "/code/main": { files: null, message: "" }, "/code/feature": { files: ["a"], message: "" } },
      "Fix",
      { push: false, pull: true },
    );
    expect(steps.map((step) => [step.candidate.path, step.push, step.pull])).toEqual([["/code/feature", false, null]]);
  });
});

describe("writing commit messages with AI in several repos", () => {
  const candidates = commitCandidates(rows);
  const choices = {
    "/code/main": { files: ["a.txt"], message: "" },
    "/code/feature": { files: ["b.txt"], message: "Own message" },
    "/code/notes": { files: null, message: "" },
  };

  it("drafts for chosen repos with files and no own message, keeping messages written before", () => {
    expect(draftTargets(candidates, choices)).toEqual([{ path: "/code/main", files: ["a.txt"] }]);
  });

  it("writes over an own message when asked, but never for a repo whose files are not loaded", () => {
    // /code/notes is chosen with its files not loaded yet
    expect(draftTargets(candidates, choices, { overwrite: true }).map((target) => target.path)).toEqual([
      "/code/main",
      "/code/feature",
    ]);
    expect(draftTargets(candidates, { "/code/main": { files: null, message: "" } }, { overwrite: true })).toEqual([]);
  });

  it("never drafts for a repo with no files chosen", () => {
    expect(draftTargets(candidates, { "/code/main": { files: [], message: "" } }, { overwrite: true })).toEqual([]);
  });

  it("keeps a draft only for the files it was written from", () => {
    expect(sameFiles(["a", "b"], ["b", "a"])).toBe(true);
    expect(sameFiles(["a"], ["a", "b"])).toBe(false);
    expect(sameFiles(["a", "c"], ["a", "b"])).toBe(false);
    expect(sameFiles(null, [])).toBe(false);
  });

  it("names the action by how many repos and worktrees it covers", () => {
    expect(commitManyLabel(1, 1)).toBe("Commit changes");
    expect(commitManyLabel(1, 2)).toBe("Commit in several worktrees");
    expect(commitManyLabel(2, 3)).toBe("Commit in several repositories");
  });

  it("offers only worktrees with changes and without conflicts or errors", () => {
    const base = { conflicted: 0, changed: 1, untracked: 0 } as unknown as WorktreeState;
    expect(canCommit(base)).toBe(true);
    expect(canCommit({ ...base, conflicted: 1 })).toBe(false);
    expect(canCommit({ ...base, error: "unreadable" } as WorktreeState)).toBe(false);
    expect(canCommit({ ...base, changed: 0 })).toBe(false);
  });

  it("runs every item, never more than the limit at once", async () => {
    let running = 0;
    let most = 0;
    const done: number[] = [];
    await runLimited([1, 2, 3, 4, 5], 2, async (item) => {
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5 - item));
      done.push(item);
      running--;
    });
    expect(most).toBe(2);
    expect(done.sort()).toEqual([1, 2, 3, 4, 5]);
    await expect(runLimited([], 3, async () => {})).resolves.toBeUndefined();
  });
});

describe("retrying commit in several repos", () => {
  const outcome = (extra: Partial<MultiCommitOutcome>): MultiCommitOutcome => ({
    path: "/code/main",
    commit: null,
    pushed: false,
    pull: null,
    failed: null,
    ...extra,
  });
  const steps = multiCommitSteps(
    commitCandidates(rows),
    { "/code/main": { files: ["a"], message: "" }, "/code/feature": { files: ["b"], message: "" } },
    "Fix",
    { push: true, pull: true },
  );

  it("sends every step first, then only those that failed, with the commit made before", () => {
    expect(multiCommitItems(steps).map((item) => [item.path, item.commit])).toEqual([
      ["/code/main", null],
      ["/code/feature", null],
    ]);
    const sha = "a".repeat(40);
    const retry = retryItems(steps, {
      "/code/main": outcome({ commit: "b".repeat(40), pushed: true }),
      "/code/feature": outcome({ path: "/code/feature", commit: sha, failed: { step: "push", error: "denied" } }),
    });
    expect(retry).toEqual([
      { path: "/code/feature", files: ["b"], message: "Fix", push: true, pull: steps[1]?.pull, commit: sha },
    ]);
  });

  it("leaves out a step the server never answered for, since it may still be running", () => {
    expect(retryItems(steps, { "/code/main": outcome({ failed: { step: "commit", error: "no" } }) })).toHaveLength(1);
    expect(retryItems(steps, {})).toEqual([]);
  });

  it("keeps the commit recorded before when a later answer has none", () => {
    const sha = "c".repeat(40);
    const first = recordOutcome({}, outcome({ commit: sha, failed: { step: "push", error: "denied" } }));
    const again = recordOutcome(first, outcome({ failed: { step: "commit", error: "HEAD moved" } }));
    expect(again["/code/main"]?.commit).toBe(sha);
    expect(retryItems(steps, again)[0]?.commit).toBe(sha);
  });

  it("says how far each worktree got and which step failed", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(outcomeText(outcome({ commit: sha, pushed: true }))).toBe("Committed 0123456, pushed");
    expect(outcomeText(outcome({ commit: sha, failed: { step: "push", error: "denied" } }))).toBe(
      "Committed 0123456. Push failed: denied",
    );
    expect(outcomeText(outcome({ failed: { step: "commit", error: "hook said no" } }))).toBe(
      "Commit failed: hook said no",
    );
  });
});

describe("commit, push and pull request in one worktree, resumed after a failure", () => {
  let root: string;
  let dir: string;
  let bare: string;
  let posts: string[];
  /** The bodies of the pull requests asked for, in the order of `posts`. */
  let sent: unknown[];
  let existing: unknown[];
  let opened: unknown;
  const cache = new Cache(":memory:");
  const git = (cwd: string, ...args: string[]) =>
    childProcess.execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  const item = (extra: Partial<MultiCommitItem> = {}): MultiCommitItem => ({
    path: dir,
    files: ["b.txt"],
    message: "Add b",
    push: true,
    pull: {
      path: dir,
      target: "org/app",
      base: "main",
      title: "Add b",
      body: "",
      draft: false,
      reviewers: [],
      labels: [],
      assignees: [],
    },
    commit: null,
    ...extra,
  });
  const breakPush = () => git(dir, "remote", "set-url", "--push", "origin", path.join(root, "missing.git"));
  const fixPush = () => git(dir, "remote", "set-url", "--push", "origin", bare);

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-multicommit-")));
    dir = path.join(root, "work");
    bare = path.join(root, "remote.git");
    git(root, "init", "-q", "--bare", bare);
    git(root, "init", "-q", "-b", "main", dir);
    for (const [key, value] of [
      ["user.name", "t"],
      ["user.email", "t@example.com"],
      ["commit.gpgsign", "false"],
    ] as const) {
      git(dir, "config", key, value);
    }
    writeFileSync(path.join(dir, "a.txt"), "one\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "First");
    // GitHub's address for reads, the local bare repo for pushes
    git(dir, "remote", "add", "origin", "https://github.com/org/app.git");
    fixPush();
    git(dir, "push", "-q", "origin", "main");
    git(dir, "checkout", "-q", "-b", "feature");
    writeFileSync(path.join(dir, "b.txt"), "b\n");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  beforeEach(() => {
    posts = [];
    sent = [];
    existing = [];
    opened = { number: 42, html_url: "https://github.com/org/app/pull/42" };
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      const { pathname } = new URL(url);
      const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      if (pathname === "/graphql") return reply({ data: { repository: null } });
      if (method === "GET" && pathname === "/repos/org/app") return reply({ default_branch: "main", parent: null });
      if (pathname.endsWith("/branches")) return reply([{ name: "main" }]);
      if (method === "GET" && pathname.endsWith("/pulls")) return reply(existing);
      if (method === "POST" && pathname.endsWith("/pulls")) {
        posts.push(pathname);
        sent.push(JSON.parse(String(init.body)));
        return reply(opened, 201);
      }
      return reply({}, 201);
    });
  });

  it("reports the commit when the push fails, and a retry pushes it without committing again", async () => {
    breakPush();
    const first = await commitPushPull(cache, "org/app", item());
    fixPush();
    const head = git(dir, "rev-parse", "HEAD");
    expect(first).toMatchObject({ commit: head, pushed: false, pull: null, failed: { step: "push" } });
    expect(git(dir, "log", "-1", "--format=%s")).toBe("Add b");

    const retry = await commitPushPull(cache, "org/app", item({ commit: first.commit }));
    expect(retry).toEqual({
      path: dir,
      commit: head,
      pushed: true,
      pull: { slug: "org/app", number: 42, url: "https://github.com/org/app/pull/42", warnings: [] },
      failed: null,
    });
    expect(git(dir, "rev-list", "--count", "HEAD")).toBe("2");
    expect(git(bare, "rev-parse", "feature")).toBe(head);
    expect(posts).toEqual(["/repos/org/app/pulls"]);
  });

  it("takes the pull request a failed attempt opened after all, instead of opening a second", async () => {
    writeFileSync(path.join(dir, "c.txt"), "c\n");
    // GitHub opens it, but its answer does not say which
    opened = { html_url: "https://github.com/org/app/pull/43" };
    const first = await commitPushPull(cache, "org/app", item({ files: ["c.txt"], message: "Add c" }));
    expect(first).toMatchObject({ pushed: true, pull: null, failed: { step: "pull" } });
    expect(posts).toHaveLength(1);

    // origin has the commit, so a push that would fail now is not tried
    breakPush();
    existing = [{ number: 43, html_url: "https://github.com/org/app/pull/43", base: { ref: "main" } }];
    const retry = await commitPushPull(cache, "org/app", item({ files: ["c.txt"], commit: first.commit }));
    fixPush();
    expect(retry).toMatchObject({
      commit: first.commit,
      pushed: true,
      pull: { number: 43, url: "https://github.com/org/app/pull/43", existing: true },
      failed: null,
    });
    expect(posts).toHaveLength(1);
  });

  it("does not take an open pull request into another base as its own", async () => {
    existing = [{ number: 44, html_url: "https://github.com/org/app/pull/44", base: { ref: "dev" } }];
    const head = git(dir, "rev-parse", "HEAD");
    const retry = await commitPushPull(cache, "org/app", item({ commit: head }));
    expect(retry).toMatchObject({ commit: head, pushed: true, pull: null, failed: { step: "pull" } });
    expect(retry.failed?.error).toContain("already has a pull request: #44");
    expect(posts).toEqual([]);
  });

  it("refuses to go on when HEAD is no longer the commit made before", async () => {
    const before = git(dir, "rev-parse", "HEAD");
    writeFileSync(path.join(dir, "d.txt"), "d\n");
    git(dir, "add", "d.txt");
    git(dir, "commit", "-qm", "Made by hand");
    const retry = await commitPushPull(cache, "org/app", item({ commit: before }));
    // the commit made before stays recorded, so the next retry does not commit the files again
    expect(retry).toMatchObject({ commit: before, pushed: false, failed: { step: "commit" } });
    expect(retry.failed?.error).toContain(`HEAD moved away from ${before.slice(0, 7)}`);
    expect(git(bare, "rev-parse", "feature")).toBe(before);
    expect(posts).toEqual([]);
  });

  describe("POST /api/git/commit with a pull request", () => {
    const refreshed: string[] = [];
    const board = {
      get snapshot() {
        return {
          local: [{ path: dir, name: "app", origin: "origin", slug: "org/app", worktrees: [{ path: dir }] }],
          remote: { "org/app": { slug: "org/app", defaultBranch: "main", pulls: [] } },
        };
      },
      config: { hidden: [] },
      refreshLocal: async (paths: string[], scope: string) => void refreshed.push(`${scope} ${paths.join(",")}`),
      refreshRemote: async (slugs: string[]) => void refreshed.push(`remote ${slugs.join(",")}`),
    } as unknown as Board;
    const send = async (body: unknown) => {
      const app = createApp(board, cache, {} as CiProvider, new Remote(4318, null));
      const response = await app.request(
        "/api/git/commit",
        {
          method: "POST",
          headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        { local: true },
      );
      return { status: response.status, json: await response.json() };
    };
    const request = (file: string, extra: Record<string, unknown> = {}) => ({
      path: dir,
      files: [file],
      message: "Add e\n\nWhy e is needed",
      push: true,
      pull: { base: "main", title: "Add e", body: "Why e is needed" },
      ...extra,
    });

    it("refuses a pull request without a push or a base, before committing", async () => {
      writeFileSync(path.join(dir, "e.txt"), "e\n");
      const head = git(dir, "rev-parse", "HEAD");
      for (const body of [request("e.txt", { push: false }), request("e.txt", { pull: { title: "Add e" } })]) {
        expect((await send(body)).status).toBe(400);
      }
      expect(git(dir, "rev-parse", "HEAD")).toBe(head);
      expect(posts).toEqual([]);
    });

    it("commits, pushes and opens the pull request with the commit's title and description", async () => {
      writeFileSync(path.join(dir, "e.txt"), "e\n");
      const { status, json } = await send(request("e.txt"));
      expect(status).toBe(200);
      expect(json).toEqual({
        ok: true,
        pull: { slug: "org/app", number: 42, url: "https://github.com/org/app/pull/42", warnings: [] },
      });
      const head = git(dir, "rev-parse", "HEAD");
      expect(git(dir, "log", "-1", "--format=%B")).toBe("Add e\n\nWhy e is needed");
      expect(git(bare, "rev-parse", "feature")).toBe(head);
      expect(posts).toEqual(["/repos/org/app/pulls"]);
      expect(sent[0]).toMatchObject({ title: "Add e", body: "Why e is needed", base: "main", draft: false });
    });

    it("keeps the pushed commit and reports the pull request step when it fails", async () => {
      writeFileSync(path.join(dir, "f.txt"), "f\n");
      existing = [{ number: 45, html_url: "https://github.com/org/app/pull/45", base: { ref: "dev" } }];
      const { status, json } = await send(request("f.txt"));
      expect(status).toBe(500);
      expect(json).toMatchObject({ step: "pull" });
      expect(json.error).toContain("already has a pull request: #45");
      expect(git(bare, "rev-parse", "feature")).toBe(git(dir, "rev-parse", "HEAD"));
      expect(posts).toEqual([]);
    });

    it("opens the pull request with the message the commit hooks left", async () => {
      const hooks = path.join(root, "hooks");
      mkdirSync(hooks, { recursive: true });
      writeFileSync(path.join(hooks, "commit-msg"), '#!/bin/sh\nsed -i.bak "/^Co-authored-by:/d" "$1"\n', {
        mode: 0o755,
      });
      git(dir, "config", "core.hooksPath", hooks);
      try {
        writeFileSync(path.join(dir, "g.txt"), "g\n");
        const typed = "Why g is needed\n\nCo-authored-by: Someone <someone@example.com>";
        const { status } = await send(
          request("g.txt", {
            message: `Add g\n\n${typed}`,
            pull: { base: "main", title: "Add g", body: typed },
          }),
        );
        expect(status).toBe(200);
        expect(sent[0]).toMatchObject({ title: "Add g", body: "Why g is needed" });
      } finally {
        git(dir, "config", "--unset", "core.hooksPath");
      }
    });

    it("refuses before committing when the branch's upstream has another name, which could be the base", async () => {
      const merge = git(dir, "config", "branch.feature.merge");
      git(dir, "config", "branch.feature.merge", "refs/heads/main");
      try {
        writeFileSync(path.join(dir, "h.txt"), "h\n");
        const head = git(dir, "rev-parse", "HEAD");
        const main = git(bare, "rev-parse", "main");
        const { status, json } = await send(request("h.txt"));
        expect(status).toBe(400);
        expect(json.error).toContain("tracks origin/main");
        expect(git(dir, "rev-parse", "HEAD")).toBe(head);
        expect(git(bare, "rev-parse", "main")).toBe(main);
        expect(posts).toEqual([]);
      } finally {
        git(dir, "config", "branch.feature.merge", merge);
      }
    });
  });
});
