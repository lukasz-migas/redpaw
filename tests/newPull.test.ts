import * as childProcess from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Cache } from "../src/server/config.ts";
import { createPull, planPull, pullDraftMaterial } from "../src/server/newPull.ts";
import type { NewPull } from "../src/shared/types.ts";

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

interface Call {
  method: string;
  url: string;
  body: unknown;
}

const run = (cwd: string, ...args: string[]) =>
  childProcess.execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();

describe("creating a pull request from a worktree", () => {
  let root: string;
  let dir: string;
  let bare: string;
  let calls: Call[];
  let parent: { full_name: string; default_branch: string } | null;
  let existing: unknown;
  /** What GitHub answers to opening a pull request. */
  let opened: unknown;
  let refuseReviewers: boolean;
  let manyBranches: boolean;
  /** Branches GitHub lists as linked to issue 12. */
  let linked: string[];
  /** Open pull requests GitHub lists from the branch `dev`. */
  let fromDev: unknown[];
  let refuseStack: boolean;
  const cache = new Cache(":memory:");
  const commit = (message: string) =>
    run(dir, "-c", "user.name=T", "-c", "user.email=t@x", "-c", "commit.gpgsign=false", "commit", "-qam", message);
  const request = (extra: Partial<NewPull> = {}): NewPull => ({
    path: dir,
    target: "org/app",
    base: "main",
    title: "Add login",
    body: "Body",
    draft: false,
    reviewers: [],
    labels: [],
    assignees: [],
    ...extra,
  });

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-newpull-")));
    dir = path.join(root, "work");
    bare = path.join(root, "remote.git");
    run(root, "init", "-q", "--bare", bare);
    run(root, "init", "-q", "-b", "main", dir);
    await mkdir(path.join(dir, ".github"));
    writeFileSync(path.join(dir, ".github", "pull_request_template.md"), "## What\n\n## Why\n");
    writeFileSync(path.join(dir, "a.txt"), "one\n");
    run(dir, "add", ".");
    commit("First");
    // GitHub's address for reads, the local bare repo for pushes
    run(dir, "remote", "add", "origin", "https://github.com/org/app.git");
    run(dir, "remote", "set-url", "--push", "origin", bare);
    run(dir, "push", "-q", "origin", "main");
    run(dir, "checkout", "-q", "-b", "feature/add-login");
    writeFileSync(path.join(dir, "a.txt"), "two\n");
    commit("First on branch");
    writeFileSync(path.join(dir, "a.txt"), "three\n");
    commit("Second\n\nWith a body.");
    // main moves on after the branch left it
    run(dir, "checkout", "-q", "main");
    writeFileSync(path.join(dir, "main.txt"), "main\n");
    run(dir, "add", "main.txt");
    commit("On main");
    run(dir, "push", "-q", "origin", "main");
    run(dir, "checkout", "-q", "feature/add-login");
    writeFileSync(path.join(dir, "notes.txt"), "not committed\n");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  beforeEach(() => {
    calls = [];
    parent = null;
    existing = [];
    opened = { number: 42, html_url: "https://github.com/x/y/pull/42" };
    refuseReviewers = false;
    manyBranches = false;
    linked = [];
    fromDev = [];
    refuseStack = false;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      calls.push({ method, url, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
      const { pathname } = new URL(url);
      const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      if (pathname === "/graphql" && String(init.body).includes("StackBelow")) {
        const { ref } = (calls.at(-1)?.body as { variables: { ref: string } }).variables;
        const nodes = ref === "refs/heads/dev" ? fromDev : [];
        return reply({
          data: { repository: { defaultBranchRef: { name: "main" }, ref: { associatedPullRequests: { nodes } } } },
        });
      }
      if (pathname.endsWith("/stacks") && refuseStack) return reply({ message: "Not now" }, 422);
      if (pathname === "/graphql") {
        const nodes = linked.map((name) => ({ ref: { name } }));
        return reply({ data: { repository: { id: "R", issue: { id: "I", linkedBranches: { nodes } } } } });
      }
      if (method === "GET" && /^\/repos\/[^/]+\/[^/]+$/.test(pathname)) {
        return reply({ default_branch: "main", fork: parent !== null, parent });
      }
      if (pathname.endsWith("/branches")) {
        if (!manyBranches) return reply([{ name: "main" }, { name: "dev" }]);
        // a full first page, and the rest on the second
        const page = new URL(url).searchParams.get("page");
        const names = page === "1" ? Array.from({ length: 100 }, (_, i) => `b${i}`) : ["release/2.1"];
        return reply(names.map((name) => ({ name })));
      }
      if (method === "GET" && pathname.endsWith("/pulls")) return reply(existing);
      if (method === "POST" && pathname.endsWith("/pulls")) {
        return reply(opened, 201);
      }
      if (pathname.endsWith("/requested_reviewers") && refuseReviewers) {
        return reply({ message: "Reviews may only be requested from collaborators." }, 422);
      }
      return reply({}, 201);
    });
  });

  it("plans from the branch git has checked out, with what it will contain and its warnings", async () => {
    const plan = await planPull(cache, dir, "org/app");
    expect(plan).toMatchObject({
      slug: "org/app",
      targets: ["org/app"],
      target: "org/app",
      head: "feature/add-login",
      base: "main",
      baseBranches: ["main", "dev"],
      template: "## What\n\n## Why\n",
      needsPush: true,
      behind: 1,
      uncommitted: 1,
      existing: null,
      closes: null,
      moreCommits: false,
    });
    expect(plan.commits.map((entry) => entry.subject)).toEqual(["Second", "First on branch"]);
    expect(plan.files).toEqual([{ path: "a.txt", kind: "modified", additions: 1, deletions: 1 }]);
    expect(plan.mergeBase).toBe(run(dir, "rev-parse", "main~1"));
    expect(calls.some((call) => call.url.includes(`head=${encodeURIComponent("org:feature/add-login")}`))).toBe(true);
  });

  it("compares with origin's base when the repo was renamed on GitHub after it was cloned", async () => {
    const main = run(dir, "rev-parse", "main");
    run(dir, "branch", "-f", "main", "main~1"); // behind origin/main
    try {
      expect(await planPull(cache, dir, "new/app")).toMatchObject({ slug: "new/app", behind: 1 });
    } finally {
      run(dir, "branch", "-f", "main", main);
    }
  });

  it("refuses a base or a target GitHub does not list", async () => {
    await expect(planPull(cache, dir, "org/app", { base: "nope" })).rejects.toThrow("No such branch in org/app: nope");
    await expect(planPull(cache, dir, "org/app", { target: "evil/repo" })).rejects.toThrow("can go to org/app");
  });

  it("drafts from the commit messages and the diff of the whole branch", async () => {
    const material = await pullDraftMaterial(dir, await planPull(cache, dir, "org/app"));
    expect(material).toContain("Branch: feature/add-login into main");
    expect(material).toMatch(/First on branch[\s\S]*Second\n\nWith a body\./);
    expect(material).toContain("-one");
    expect(material).toContain("+three");
    expect(material).not.toContain("main.txt");
  });

  it("refuses to publish a different branch after the composer planned the follow-up", async () => {
    const plan = await planPull(cache, dir, "org/app");
    const input = { ...request(), expectedBranch: plan.head };
    run(dir, "switch", "-qc", "unrelated", "main");
    try {
      await expect(createPull(cache, dir, "org/app", input)).rejects.toThrow(`no longer on ${plan.head}`);
      expect(run(bare, "branch", "--list", "unrelated")).toBe("");
      expect(calls.filter((call) => call.method === "POST")).toEqual([]);
    } finally {
      run(dir, "switch", "-q", "feature/add-login");
      if (run(bare, "branch", "--list", "unrelated")) run(bare, "branch", "-D", "unrelated");
    }
  });

  it("pushes a new branch, creates the pull request, and reports the steps GitHub refused", async () => {
    refuseReviewers = true;
    const created = await createPull(
      cache,
      dir,
      "org/app",
      request({
        expectedBranch: "feature/add-login",
        draft: true,
        reviewers: ["ann"],
        labels: ["bug"],
        assignees: ["bo"],
      }),
    );
    expect(created).toEqual({
      slug: "org/app",
      number: 42,
      url: "https://github.com/x/y/pull/42",
      warnings: ["Reviewers: Reviews may only be requested from collaborators."],
    });
    // published to origin under its own name, with an upstream
    expect(run(bare, "rev-parse", "feature/add-login")).toBe(run(dir, "rev-parse", "HEAD"));
    expect(run(dir, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/feature/add-login");
    const posts = calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => new URL(call.url).pathname)).toEqual([
      "/repos/org/app/pulls",
      "/repos/org/app/pulls/42/requested_reviewers",
      "/repos/org/app/issues/42/labels",
      "/repos/org/app/issues/42/assignees",
    ]);
    expect(posts[0]?.body).toEqual({
      title: "Add login",
      body: "Body",
      head: "feature/add-login",
      base: "main",
      draft: true,
    });
  });

  it("offers to stack it on the pull request of the base branch, and does so when asked", async () => {
    const pull = { number: 7, title: "Dev", state: "OPEN", isDraft: false, baseRefName: "main", stack: null };
    expect((await planPull(cache, dir, "org/app", { base: "dev" })).stackPlan).toBeNull();
    fromDev = [pull];
    // the default base is asked nothing
    expect((await planPull(cache, dir, "org/app")).stackPlan).toBeNull();
    expect((await planPull(cache, dir, "org/app", { base: "dev" })).stackPlan).toMatchObject({
      under: [{ number: 7 }],
      base: "main",
      joins: null,
      blocked: null,
    });
    const stacks = () => calls.filter((call) => call.url.includes("/stacks"));
    expect((await createPull(cache, dir, "org/app", request({ base: "dev" }))).warnings).toEqual([]);
    expect(stacks()).toEqual([]);
    const created = await createPull(cache, dir, "org/app", request({ base: "dev", stackOn: [7] }));
    expect(created.warnings).toEqual([]);
    expect(stacks()).toMatchObject([{ method: "POST", body: { pull_requests: [7, 42] } }]);

    // the pull request stays when it cannot be stacked
    refuseStack = true;
    const kept = await createPull(cache, dir, "org/app", request({ base: "dev", stackOn: [7] }));
    expect(kept).toMatchObject({ number: 42, warnings: ["Stack: Not now"] });
    fromDev = [];
    const moved = await createPull(cache, dir, "org/app", request({ base: "dev", stackOn: [7] }));
    expect(moved).toMatchObject({ number: 42, warnings: [expect.stringContaining("changed")] });
  });

  it("does not push a branch that is up to date", async () => {
    // a push would fail now
    run(dir, "remote", "set-url", "--push", "origin", path.join(root, "missing.git"));
    expect((await planPull(cache, dir, "org/app")).needsPush).toBe(false);
    expect((await createPull(cache, dir, "org/app", request())).number).toBe(42);
    run(dir, "remote", "set-url", "--push", "origin", bare);
  });

  it("refuses a second pull request for the branch, and an empty title", async () => {
    existing = [{ number: 7, html_url: "https://github.com/org/app/pull/7" }];
    expect((await planPull(cache, dir, "org/app")).existing).toEqual({
      number: 7,
      url: "https://github.com/org/app/pull/7",
    });
    await expect(createPull(cache, dir, "org/app", request())).rejects.toThrow("already has a pull request: #7");
    await expect(createPull(cache, dir, "org/app", request({ title: " " }))).rejects.toThrow("needs a title");
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("offers the parent of a fork, with the head named by its owner", async () => {
    parent = { full_name: "up/app", default_branch: "main" };
    const plan = await planPull(cache, dir, "org/app", { target: "up/app" });
    expect(plan).toMatchObject({ targets: ["org/app", "up/app"], target: "up/app", mergeBase: null, commits: [] });
    await createPull(cache, dir, "org/app", request({ target: "up/app" }));
    const created = calls.find((call) => call.method === "POST");
    expect(new URL(created?.url ?? "").pathname).toBe("/repos/up/app/pulls");
    expect(created?.body).toMatchObject({ head: "org:feature/add-login", base: "main" });
  });

  it("refuses a detached HEAD", async () => {
    run(dir, "checkout", "-q", "--detach");
    await expect(planPull(cache, dir, "org/app")).rejects.toThrow("HEAD is detached");
    run(dir, "checkout", "-q", "feature/add-login");
  });

  it("reads every page of branches for the base", async () => {
    manyBranches = true;
    const plan = await planPull(cache, dir, "org/app", { base: "release/2.1" });
    expect(plan.base).toBe("release/2.1");
    expect(plan.baseBranches).toHaveLength(102);
  });

  it("never pushes into the base branch through an upstream of that name", async () => {
    const before = run(bare, "rev-parse", "main");
    run(dir, "checkout", "-q", "-b", "tracks-main", "--track", "origin/main");
    try {
      writeFileSync(path.join(dir, "a.txt"), "on tracks-main\n");
      commit("Work on a branch made from origin/main");
      const plan = await planPull(cache, dir, "org/app");
      expect(plan).toMatchObject({ head: "tracks-main", remoteBranch: "main", base: "main", needsPush: true });
      await expect(createPull(cache, dir, "org/app", request())).rejects.toThrow("The branch is the base branch");
      expect(run(bare, "rev-parse", "main")).toBe(before);
      expect(calls.filter((call) => call.method === "POST")).toEqual([]);
    } finally {
      run(dir, "checkout", "-q", "feature/add-login");
    }
  });

  it("pushes a branch to its upstream when that has another name, and opens the pull request from it", async () => {
    run(dir, "checkout", "-q", "-b", "local-fix", "main");
    try {
      run(dir, "push", "-q", "origin", "local-fix:fix-123");
      run(dir, "branch", "-q", "--set-upstream-to", "origin/fix-123");
      writeFileSync(path.join(dir, "a.txt"), "fixed\n");
      commit("Fix it");
      expect((await planPull(cache, dir, "org/app")).remoteBranch).toBe("fix-123");
      await createPull(cache, dir, "org/app", request());
      expect(run(bare, "rev-parse", "fix-123")).toBe(run(dir, "rev-parse", "HEAD"));
      expect(calls.find((call) => call.method === "POST")?.body).toMatchObject({ head: "fix-123", base: "main" });
    } finally {
      run(dir, "checkout", "-q", "feature/add-login");
    }
  });
  it("closes the issue a branch is linked to, only into the clone's own repo", async () => {
    run(dir, "checkout", "-q", "-b", "12-fix-login");
    try {
      expect((await planPull(cache, dir, "org/app")).closes).toBeNull();
      linked = ["12-fix-login"];
      expect((await planPull(cache, dir, "org/app")).closes).toBe(12);
      parent = { full_name: "up/app", default_branch: "main" };
      expect((await planPull(cache, dir, "org/app", { target: "up/app" })).closes).toBeNull();
    } finally {
      run(dir, "checkout", "-q", "feature/add-login");
    }
  });

  it("takes only an owner/name parent of a fork as a repo to open a pull request in", async () => {
    parent = { full_name: "up/app/../../evil", default_branch: "main" };
    expect((await planPull(cache, dir, "org/app")).targets).toEqual(["org/app"]);
    await expect(planPull(cache, dir, "org/app", { target: "up/app/../../evil" })).rejects.toThrow("can go to org/app");
  });

  it("refuses to open a pull request when GitHub's list of open ones cannot be read", async () => {
    existing = { message: "Something odd" };
    await expect(createPull(cache, dir, "org/app", request())).rejects.toThrow(
      "GitHub did not list the open pull requests of the branch",
    );
    existing = [{ html_url: "https://github.com/org/app/pull/7" }];
    await expect(createPull(cache, dir, "org/app", request())).rejects.toThrow("without its number");
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("asks for nothing more when GitHub does not say which pull request it opened", async () => {
    opened = { html_url: "https://github.com/x/y/pull/42" };
    await expect(
      createPull(cache, dir, "org/app", request({ reviewers: ["ann"], labels: ["bug"], assignees: ["bo"] })),
    ).rejects.toThrow("GitHub did not say which pull request it opened");
    const posts = calls.filter((call) => call.method === "POST").map((call) => new URL(call.url).pathname);
    expect(posts).toEqual(["/repos/org/app/pulls"]);
  });
});
