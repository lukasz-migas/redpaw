import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiProvider } from "../src/server/ai.ts";
import { createApp } from "../src/server/app.ts";
import { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache, isSlug, loadConfig, normaliseConfig, saveConfig, terminalChoices } from "../src/server/config.ts";
import * as gitCommands from "../src/server/git.ts";
import { backgroundFetch } from "../src/server/gitActions.ts";
import { mapRepository, mergeableOf } from "../src/server/github.ts";
import { ActionHistory } from "../src/server/history.ts";
import * as releaseDrafts from "../src/server/releaseDrafts.ts";
import { Remote } from "../src/server/remote.ts";
import { eventSender } from "../src/server/routes/board.ts";
import { searchRequest } from "../src/server/routes/shared.ts";
import { claimWorktree } from "../src/server/worktreeWrites.ts";
import { remoteKey } from "../src/shared/board.ts";
import {
  type BulkEvent,
  type BulkSyncPreview,
  type Config,
  DEFAULT_SHORTCUTS,
  HEALTH_CHECKS,
  ISSUE_STATES,
  type JobSummary,
  type ReleaseRepo,
  type RemoteRepo,
  type RunDetail,
  type Snapshot,
  type StashPreview,
  type Summary,
  TERMINALS,
} from "../src/shared/types.ts";

describe("normaliseConfig", () => {
  it("fills defaults for junk input", () => {
    expect(normaliseConfig("nope")).toEqual({
      roots: [],
      repos: [],
      remoteOnly: [],
      hidden: [],
      excluded: [],
      pins: [],
      editor: "vscode",
      terminal: "terminal",
      summaryAi: {
        provider: "none",
        claudeModel: "sonnet",
        codexModel: "gpt-6.2-sol",
        copilotModel: "claude-sonnet-5.5",
        ollamaModel: "",
        effort: "default",
      },
      commitAi: {
        provider: "none",
        claudeModel: "sonnet",
        codexModel: "gpt-6.2-sol",
        copilotModel: "claude-sonnet-5.5",
        ollamaModel: "",
        effort: "default",
      },
      commitUsesSummaryAi: false,
      pullInstructions: "",
      runInstructions: "",
      commitInstructions: "",
      writingInstructions: "",
      shortcuts: DEFAULT_SHORTCUTS,
      forgottenDays: 14,
      forgottenKinds: ["unpushed", "stashes", "stale", "merged"],
      attentionFilters: [],
      groups: [],
      healthChecks: [...HEALTH_CHECKS],
      healthStaleMonths: 6,
      healthPythonFloor: "",
      healthNodeFloor: "",
      deleteBranchAfterMerge: false,
      worktreeFarBehind: 25,
      worktreeStaleDays: 30,
      mergeWhenGreen: false,
      rerunFailedOnAutoMerge: false,
      pullDefaultAfterMerge: true,
      pruneAfterMerge: false,
      agentHandoff: false,
      agent: "claude",
      agentRunInstructions: "",
      agentIssueInstructions: "",
      autoFetch: true,
      autoFetchMinutes: 5,
    });
    expect(normaliseConfig({ mergeWhenGreen: true }).mergeWhenGreen).toBe(true);
    expect(normaliseConfig({ mergeWhenGreen: "yes" }).mergeWhenGreen).toBe(false);
    expect(normaliseConfig({ rerunFailedOnAutoMerge: true }).rerunFailedOnAutoMerge).toBe(true);
    expect(normaliseConfig({ rerunFailedOnAutoMerge: "yes" }).rerunFailedOnAutoMerge).toBe(false);
    expect(normaliseConfig({ pullDefaultAfterMerge: false }).pullDefaultAfterMerge).toBe(false);
    expect(normaliseConfig({ pullDefaultAfterMerge: "no" }).pullDefaultAfterMerge).toBe(true);
    expect(normaliseConfig({ pruneAfterMerge: true }).pruneAfterMerge).toBe(true);
    expect(normaliseConfig({ pruneAfterMerge: "yes" }).pruneAfterMerge).toBe(false);
  });

  it("fetches in the background every 5 minutes unless turned off, within 1 to 60 minutes", () => {
    expect(normaliseConfig({})).toMatchObject({ autoFetch: true, autoFetchMinutes: 5 });
    expect(normaliseConfig({ autoFetch: false, autoFetchMinutes: 15 })).toMatchObject({
      autoFetch: false,
      autoFetchMinutes: 15,
    });
    expect(normaliseConfig({ autoFetch: "no", autoFetchMinutes: 0 })).toMatchObject({
      autoFetch: true,
      autoFetchMinutes: 1,
    });
    expect(normaliseConfig({ autoFetchMinutes: 1.5 }).autoFetchMinutes).toBe(5);
  });

  it("keeps the worktree thresholds whole and in range", () => {
    expect(normaliseConfig({ worktreeFarBehind: 100, worktreeStaleDays: 7 })).toMatchObject({
      worktreeFarBehind: 100,
      worktreeStaleDays: 7,
    });
    expect(normaliseConfig({ worktreeFarBehind: 0, worktreeStaleDays: 9999 })).toMatchObject({
      worktreeFarBehind: 1,
      worktreeStaleDays: 365,
    });
    expect(normaliseConfig({ worktreeFarBehind: 2.5, worktreeStaleDays: "30" })).toMatchObject({
      worktreeFarBehind: 25,
      worktreeStaleDays: 30,
    });
  });

  it("keeps saved attention filters with a name, valid repos and known reasons, each name once", () => {
    const { attentionFilters } = normaliseConfig({
      attentionFilters: [
        { name: " Work ", repos: ["o/a", "../x", "o/a"], reasons: ["mentioned", "spam", "assigned"], unseen: true },
        { name: "Work", repos: [], reasons: [] },
        { name: "  ", repos: ["o/b"] },
        "junk",
        { name: "Libs", repos: "o/c", reasons: "assigned", unseen: "yes" },
      ],
    });
    expect(attentionFilters).toEqual([
      { name: "Work", repos: ["o/a"], reasons: ["assigned", "mentioned"], unseen: true },
      { name: "Libs", repos: [], reasons: [], unseen: false },
    ]);
  });

  it("keeps repo groups with a name and valid entries, each name once in any case", () => {
    const { groups } = normaliseConfig({
      groups: [
        { name: " Imaging stack ", repos: ["Org/App", "org/app", "acme/*", "../x", "relative/dir/x", "/abs/clone", 3] },
        { name: "imaging STACK", repos: ["o/b"] },
        { name: "  ", repos: ["o/c"] },
        "junk",
        { name: "Tools", repos: "o/d" },
        { name: "x".repeat(80), repos: [] },
      ],
    });
    expect(groups).toEqual([
      { name: "Imaging stack", repos: ["org/app", "acme/*", "/abs/clone"] },
      { name: "Tools", repos: [] },
      { name: "x".repeat(40), repos: [] },
    ]);
  });

  it("keeps valid shortcuts, each combo for one action only", () => {
    const { shortcuts } = normaliseConfig({
      shortcuts: { search: ["mod+p", "bad combo", 3], newIssue: ["mod+p", "n"], refresh: "r" },
    });
    expect(shortcuts.search).toEqual(["mod+p"]);
    expect(shortcuts.newIssue).toEqual(["n"]);
    expect(shortcuts.refresh).toEqual([]);
    expect(shortcuts.goPins).toEqual(DEFAULT_SHORTCUTS.goPins); // not mentioned, so the default
    expect(normaliseConfig({ shortcuts: { search: [] } }).shortcuts.search).toEqual([]);
  });

  it("lets a board and a repo shortcut share a key, but not with one that works everywhere", () => {
    const { shortcuts } = normaliseConfig({
      shortcuts: { refresh: ["r"], goPins: ["p", "r"], repoPulls: ["p"], repoActions: ["r"] },
    });
    expect(shortcuts.goPins).toEqual(["p"]);
    expect(shortcuts.repoPulls).toEqual(["p"]);
    expect(shortcuts.repoActions).toEqual([]);
    expect(normaliseConfig({}).shortcuts.repoIssues).toEqual(["i"]);
  });

  it("keeps a key the user chose over the default of an action the config does not mention", () => {
    // goPulls is listed before goPins and defaults to "p"
    expect(normaliseConfig({ shortcuts: { goPins: ["p"] } }).shortcuts).toMatchObject({ goPins: ["p"], goPulls: [] });
    expect(normaliseConfig({}).shortcuts.goPulls).toEqual(["p"]);
  });

  it("leaves a key the user already gave to another action out of the defaults added later", () => {
    const { shortcuts } = normaliseConfig({ shortcuts: { goPins: ["m"], repoFetch: ["y"], issueEdit: ["1"] } });
    expect(shortcuts).toMatchObject({ goPins: ["m"], repoFetch: ["y"], issueEdit: ["1"] });
    // the board's keys work on a pull request page and beside its lists, a repo page's beside lists
    expect(shortcuts).toMatchObject({ listMerge: [], pullMerge: [], listCreated: [] });
    expect(shortcuts).toMatchObject({ listOpen: ["1"], pullConversation: ["1"], pullApprove: ["a"] });
  });

  it("preserves saved board and repository bindings when adding the repository filter shortcut", () => {
    const { repoFilter: _repoFilter, ...legacyShortcuts } = DEFAULT_SHORTCUTS;
    const config = normaliseConfig({ shortcuts: { ...legacyShortcuts, repoFetch: ["f"] } });
    expect(config.shortcuts).toMatchObject({ filter: ["f"], repoFetch: ["f"], repoFilter: [] });
    expect(normaliseConfig({ ...config, staleDays: 14 }).shortcuts).toEqual(config.shortcuts);
  });

  it("accepts only known editors and terminals", () => {
    expect(normaliseConfig({ editor: "pycharm", terminal: "terminal" })).toMatchObject({
      editor: "pycharm",
      terminal: "terminal",
    });
    expect(normaliseConfig({ editor: "rm -rf ~", terminal: 7 })).toMatchObject({
      editor: "vscode",
      terminal: "terminal",
    });
  });

  it.each([
    ["darwin", ["terminal", "iterm", "ghostty", "warp"]],
    ["linux", ["terminal", "ghostty", "warp"]],
    ["win32", ["terminal", "warp"]],
  ])("offers supported terminals on %s and falls back for an unavailable saved choice", (platform, supported) => {
    const original = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: platform });
      expect(Object.keys(terminalChoices())).toEqual(supported);
      for (const terminal of Object.keys(TERMINALS)) {
        expect(normaliseConfig({ terminal }).terminal).toBe(supported.includes(terminal) ? terminal : "terminal");
      }
    } finally {
      Object.defineProperty(process, "platform", { value: original });
    }
  });

  it("resolves paths, drops invalid slugs and pins, derives pin ids", () => {
    const config = normaliseConfig({
      roots: ["~/code", "~/code", 5],
      remoteOnly: ["owner/repo", "not a slug", "a/b/c"],
      pins: [
        { slug: "Owner/Repo", workflowId: 7, workflowName: "CI", branch: "main" },
        { slug: "Owner/Repo", workflowId: "7", branch: "main" },
      ],
    });
    expect(config.roots).toEqual([path.join(os.homedir(), "code")]);
    expect(config.remoteOnly).toEqual(["owner/repo"]);
    // "." and ".." would send a GitHub request to another path
    for (const slug of ["../x", "x/..", "./x", "x/.", "../.."]) expect([slug, isSlug(slug)]).toEqual([slug, false]);
    expect(isSlug(".github/..repo")).toBe(true);
    expect(config.pins).toEqual([
      { id: "owner/repo#7#main", slug: "Owner/Repo", workflowId: 7, workflowName: "CI", branch: "main" },
    ]);
  });

  it("keeps one pin per workflow and branch", () => {
    const pin = { slug: "Owner/Repo", workflowId: 7, workflowName: "CI", branch: "main" };
    const config = normaliseConfig({ pins: [pin, { ...pin, slug: "owner/repo" }, { ...pin, branch: "dev" }] });
    expect(config.pins.map((p) => p.id)).toEqual(["owner/repo#7#main", "owner/repo#7#dev"]);
  });
});

describe("loadConfig", () => {
  const previous = process.env.REDPAW_HOME;
  let home = "";
  const useHome = (contents?: string) => {
    home = mkdtempSync(path.join(os.tmpdir(), "redpaw-config-"));
    process.env.REDPAW_HOME = home;
    if (contents !== undefined) writeFileSync(path.join(home, "config.json"), contents);
  };
  afterEach(() => {
    if (previous === undefined) delete process.env.REDPAW_HOME;
    else process.env.REDPAW_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });

  it("uses defaults only when there is no file", () => {
    useHome();
    expect(loadConfig()).toEqual(normaliseConfig({}));
  });

  it("reads a valid file", () => {
    useHome(JSON.stringify({ remoteOnly: ["o/r"], editor: "zed" }));
    expect(loadConfig()).toMatchObject({ remoteOnly: ["o/r"], editor: "zed" });
  });

  it("refuses a file that is not a JSON object, naming the file", () => {
    for (const contents of ['{"roots": ["~/code"],}', "", "[]"]) {
      useHome(contents);
      expect(() => loadConfig()).toThrow(path.join(home, "config.json"));
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("saves for this user only, keeping the file it replaces as a backup", () => {
    useHome();
    const file = path.join(home, "config.json");
    saveConfig(normaliseConfig({ editor: "zed" }));
    saveConfig(normaliseConfig({ editor: "cursor" }));
    expect(loadConfig().editor).toBe("cursor");
    expect(JSON.parse(readFileSync(`${file}.bak`, "utf8"))).toMatchObject({ editor: "zed" });
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === "win32")("keeps the backup private, and a link to the settings a link", () => {
    useHome();
    const file = path.join(home, "config.json");
    const real = path.join(home, "dotfiles.json");
    writeFileSync(real, JSON.stringify({ editor: "zed" }), { mode: 0o644 });
    symlinkSync(real, file);
    saveConfig(normaliseConfig({ editor: "cursor" }));
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf8"))).toMatchObject({ editor: "cursor" });
    expect(JSON.parse(readFileSync(`${file}.bak`, "utf8"))).toMatchObject({ editor: "zed" });
    expect(statSync(`${file}.bak`).mode & 0o777).toBe(0o600);
  });
});

describe("Cache", () => {
  it("stores and overwrites values", () => {
    const cache = new Cache(":memory:");
    expect(cache.get("k")).toBeNull();
    cache.set("k", { a: 1 });
    cache.set("k", { a: 2 });
    expect(cache.get("k")).toEqual({ a: 2 });
  });
});

describe("mapRepository", () => {
  it("maps a GraphQL repository node", () => {
    const repo = mapRepository({
      nameWithOwner: "Org/App",
      url: "https://github.com/Org/App",
      isPrivate: true,
      isArchived: false,
      defaultBranchRef: { name: "main", target: { statusCheckRollup: { state: "FAILURE" } } },
      pullRequests: {
        totalCount: 31,
        nodes: [
          {
            number: 4,
            title: "Fix",
            url: "u",
            isDraft: false,
            updatedAt: "d",
            headRefName: "fix",
            reviewDecision: "APPROVED",
            mergeable: "CONFLICTING",
            author: { login: "me" },
            reviewRequests: {
              nodes: [{ requestedReviewer: { login: "rev" } }, { requestedReviewer: {} }, { requestedReviewer: null }],
            },
            commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
          },
        ],
      },
      issues: {
        totalCount: 1,
        nodes: [
          {
            number: 2,
            title: "Bug",
            url: "u",
            updatedAt: "d",
            author: null,
            assignees: { nodes: [{ login: "me" }] },
            labels: { nodes: [{ name: "bug", color: "d73a4a" }] },
          },
        ],
      },
    });
    expect(repo).toMatchObject({
      slug: "Org/App",
      defaultBranch: "main",
      defaultBranchChecks: "FAILURE",
      pullCount: 31,
      issueCount: 1,
    });
    expect(repo.pulls[0]).toMatchObject({
      number: 4,
      author: "me",
      checks: null,
      reviewRequested: ["rev"],
      reviewDecision: "APPROVED",
      mergeable: "CONFLICTING",
    });
    expect(repo.issues[0]).toMatchObject({
      number: 2,
      author: null,
      assignees: ["me"],
      labels: [{ name: "bug", color: "d73a4a" }],
    });
  });

  it("reads an undocumented mergeable state as unknown, never as mergeable", () => {
    expect(mergeableOf("MERGEABLE")).toBe("MERGEABLE");
    expect(mergeableOf("CONFLICTING")).toBe("CONFLICTING");
    expect(mergeableOf("UNKNOWN")).toBe("UNKNOWN");
    expect(mergeableOf(undefined)).toBe("UNKNOWN");
    expect(mergeableOf("something new")).toBe("UNKNOWN");
  });

  it("tolerates an empty repository", () => {
    const repo = mapRepository({
      nameWithOwner: "o/e",
      url: "u",
      isPrivate: false,
      isArchived: false,
      defaultBranchRef: null,
    });
    expect(repo).toMatchObject({ defaultBranch: null, defaultBranchChecks: null, pulls: [], issues: [] });
  });
});

const failedJob: JobSummary = {
  id: 7,
  runId: 3,
  name: "tests",
  status: "completed",
  conclusion: "failure",
  url: "https://github.com/Org/App/actions/runs/3/job/7",
  steps: [
    { number: 1, name: "Run tests", status: "completed", conclusion: "failure", startedAt: null, completedAt: null },
  ],
};
const failedRun: RunDetail = {
  slug: "Org/App",
  workflowName: "CI",
  branch: "main",
  attempt: 2,
  run: {
    id: 3,
    runNumber: 12,
    status: "completed",
    conclusion: "failure",
    title: "Fix parser",
    event: "push",
    sha: "abc1234",
    url: "https://github.com/Org/App/actions/runs/3",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:05:00Z",
  },
  jobs: [failedJob, { ...failedJob, id: 8, name: "lint", conclusion: "success" }],
};

/** What the loopback listener adds to a request; without it a request counts as remote. */
const LOCAL = { local: true };
const noRemote = (): Remote => new Remote(4318, null);

const noCi: CiProvider = {
  listWorkflows: async () => [],
  planDispatch: async () => {
    throw new Error("Unexpected workflow dispatch plan");
  },
  dispatch: async () => {
    throw new Error("Unexpected workflow dispatch");
  },
  listRuns: async () => [],
  listRepoRuns: async () => [],
  tagRuns: async () => [],
  commitFailures: async () => ({ checks: [] }),
  getRun: async () => failedRun,
  getJob: async () => failedJob,
  attemptJobs: async (_slug, _runId, attempt) => [{ ...failedJob, ranIn: attempt }],
  jobLog: async () =>
    "2026-01-01T00:04:00.0000000Z E   boom\n2026-01-01T00:04:01.0000000Z ##[error]Process completed with exit code 1.\n",
  annotations: async () => [],
  reportFiles: async () => [],
  rerun: async () => undefined,
  rerunJob: async () => undefined,
  cancel: async () => undefined,
};

describe("job rerun route", () => {
  function setup() {
    let current: RunDetail = { ...failedRun, run: { ...failedRun.run, createdAt: new Date().toISOString() } };
    const run = vi.fn(async () => undefined);
    const board = { snapshot: { remote: { "org/app": { slug: "Org/App" } } }, config: {}, run } as unknown as Board;
    const ci = {
      ...noCi,
      getRun: vi.fn(async () => current),
      rerunJob: vi.fn(async (_slug: string, _jobId: number) => undefined),
      commitFailures: vi.fn(async () => ({ checks: [{ name: "Coverage", url: "https://ci.example.org/result" }] })),
    };
    const history = new ActionHistory(":memory:");
    const app = createApp(board, new Cache(":memory:"), ci, noRemote(), () => null, history);
    const headers = { host: "localhost", "content-type": "application/json" };
    const post = (overrides: Record<string, unknown> = {}) =>
      app.request(
        "/api/runs/rerun-job",
        {
          method: "POST",
          headers,
          body: JSON.stringify({ slug: "org/app", runId: 3, jobId: 7, attempt: 2, ...overrides }),
        },
        LOCAL,
      );
    const get = (url: string) => app.request(url, { headers }, LOCAL);
    return { post, get, ci, run, setCurrent: (next: RunDetail) => (current = next), current };
  }

  it("revalidates the attempt, reruns the chosen job, records the action and refreshes pins", async () => {
    const { post, get, ci, run } = setup();
    expect((await post()).status).toBe(200);
    expect(ci.getRun).toHaveBeenCalledExactlyOnceWith("Org/App", 3);
    expect(ci.rerunJob).toHaveBeenCalledExactlyOnceWith("Org/App", 7);
    expect(run).toHaveBeenCalledExactlyOnceWith("pins");
    expect(await (await get("/api/actions?type=ci.rerun-job")).json()).toMatchObject({
      entries: [
        {
          type: "ci.rerun-job",
          target: "job 7, run 3, attempt 2",
          summary: "Re-ran tests from run #12, attempt 2",
          status: "ok",
          link: { page: "run", slug: "Org/App", number: 3 },
        },
      ],
    });
  });

  it("refuses invalid, stale, foreign, in-flight, skipped and expired job targets", async () => {
    const { post, current, setCurrent, ci } = setup();
    for (const input of [{ slug: "elsewhere/repo" }, { runId: "3" }, { jobId: -1 }, { attempt: 0 }]) {
      expect((await post(input)).status).toBe(400);
    }
    expect(ci.getRun).not.toHaveBeenCalled();
    expect(await (await post({ attempt: 1 })).text()).toContain("run attempt changed");
    setCurrent({ ...current, jobs: [{ ...failedJob, runId: 10 }] });
    expect(await (await post()).text()).toContain("no longer in the latest attempt");
    setCurrent({ ...current, run: { ...current.run, status: "in_progress" } });
    expect(await (await post()).text()).toContain("Wait for this run to finish");
    setCurrent({ ...current, jobs: [{ ...failedJob, conclusion: "skipped" }] });
    expect(await (await post()).text()).toContain("cannot be rerun");
    setCurrent({ ...current, jobs: [{ ...failedJob, runAttempt: 1 }] });
    expect(await (await post()).text()).toContain("belongs to an earlier attempt");
    setCurrent({ ...current, run: { ...current.run, createdAt: "2020-01-01T00:00:00Z" } });
    expect(await (await post()).text()).toContain("within 30 days");
    expect(ci.rerunJob).not.toHaveBeenCalled();
  });

  it("holds overlapping rerun requests for the same run to one GitHub write", async () => {
    const { post, ci } = setup();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<undefined>();
    ci.rerunJob.mockImplementationOnce(() => {
      started.resolve();
      return finish.promise;
    });
    const first = post();
    await started.promise;
    try {
      expect((await post({ jobId: 8 })).status).toBe(409);
    } finally {
      finish.resolve(undefined);
    }
    expect((await first).status).toBe(200);
    expect(ci.rerunJob).toHaveBeenCalledExactlyOnceWith("Org/App", 7);
  });

  it("reports GitHub's refusal and leaves the failed request in Action history", async () => {
    const { post, get, ci, run } = setup();
    ci.rerunJob.mockRejectedValueOnce(new Error("Resource not accessible by personal access token"));
    const response = await post();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "Resource not accessible by personal access token" });
    expect(run).not.toHaveBeenCalled();
    expect(await (await get("/api/actions?type=ci.rerun-job")).json()).toMatchObject({
      entries: [{ status: "failed" }],
    });
  });

  it("reads commit failure links only for a tracked repository and full SHA", async () => {
    const { get, ci } = setup();
    const sha = "a".repeat(40);
    expect((await get(`/api/commit-ci-failures?slug=other/repo&sha=${sha}`)).status).toBe(400);
    expect((await get("/api/commit-ci-failures?slug=org/app&sha=abc")).status).toBe(400);
    expect(ci.commitFailures).not.toHaveBeenCalled();
    expect(await (await get(`/api/commit-ci-failures?slug=org/app&sha=${sha}`)).json()).toEqual({
      checks: [{ name: "Coverage", url: "https://ci.example.org/result" }],
    });
    expect(ci.commitFailures).toHaveBeenCalledExactlyOnceWith("Org/App", sha);
  });
});

describe("workflow dispatch routes", () => {
  it("reads the tracked ref, rechecks the workflow file and records and links the accepted run", async () => {
    const sha = "a".repeat(40);
    const plan = {
      name: "Build",
      sha,
      inputs: [
        {
          name: "flavor",
          type: "choice" as const,
          description: "",
          required: true,
          defaultValue: null,
          options: ["full"],
        },
      ],
    };
    const ci = {
      ...noCi,
      planDispatch: vi.fn(async () => plan),
      dispatch: vi.fn(async () => ({ runId: 123 })),
    };
    const run = vi.fn(async () => {});
    const board = { snapshot: { local: [], remote: { "org/app": { slug: "Org/App" } } }, run } as unknown as Board;
    const app = createApp(board, new Cache(":memory:"), ci, noRemote());
    const endpoint = "/api/workflows/dispatch";
    const request = { slug: "org/app", workflowId: 5, ref: "refs/tags/v1", sha, inputs: { flavor: "full" } };
    const post = (changes: object) =>
      app.request(
        endpoint,
        {
          method: "POST",
          headers: { host: "localhost", "content-type": "application/json" },
          body: JSON.stringify({ ...request, ...changes }),
        },
        LOCAL,
      );
    const query = new URLSearchParams({ slug: request.slug, workflowId: "5", ref: request.ref });
    const preview = await app.request(`${endpoint}?${query}`, { headers: { host: "localhost" } }, LOCAL);
    expect(await preview.json()).toEqual(plan);
    expect(ci.planDispatch).toHaveBeenLastCalledWith("Org/App", 5, "refs/tags/v1");

    expect((await post({ slug: "org/other" })).status).toBe(400);
    expect((await post({ ref: "refs/pull/7/head" })).status).toBe(400);
    expect((await post({ sha: "b".repeat(40) })).status).toBe(400);
    for (const inputs of [{ flavor: true }, { flavor: "other" }, { surprise: "full" }, {}]) {
      expect((await post({ inputs })).status).toBe(400);
    }
    expect(ci.dispatch).not.toHaveBeenCalled();

    expect(await (await post({})).json()).toEqual({ runId: 123 });
    expect(ci.dispatch).toHaveBeenCalledExactlyOnceWith("Org/App", 5, "refs/tags/v1", { flavor: "full" });
    expect(run).toHaveBeenCalledWith("pins");
    const history = await app.request("/api/actions?type=ci.dispatch", { headers: { host: "localhost" } }, LOCAL);
    expect(await history.json()).toMatchObject({
      entries: [
        {
          type: "ci.dispatch",
          summary: "Started Build on tag v1",
          status: "ok",
          link: { page: "run", slug: "Org/App", number: 123 },
        },
      ],
    });
  });
});

describe("repo health route", () => {
  it("answers on its own path and leaves /api/health to the tray app", async () => {
    const board = { snapshot: { local: [], remote: {} }, config: normaliseConfig({}) } as unknown as Board;
    const app = createApp(board, new Cache(":memory:"), noCi, noRemote());
    const get = (url: string) => app.request(url, { headers: { host: "localhost" } }, LOCAL);
    expect(await (await get("/api/repo-health")).json()).toEqual([]);
    expect(await (await get("/api/health")).json()).toMatchObject({ app: "redpaw" });
  });
});

describe("insights routes", () => {
  it("refuse a repo that is not on the board, and a since that is no date", async () => {
    const remote = { "org/app": { slug: "org/app" } };
    const board = { snapshot: { local: [], remote }, config: normaliseConfig({}) } as unknown as Board;
    const app = createApp(board, new Cache(":memory:"), noCi, noRemote());
    const status = async (url: string) =>
      (await app.request(`/api/repo/insights/${url}`, { headers: { host: "localhost" } }, LOCAL)).status;
    expect(await status("commits?key=org/app")).toBe(400);
    expect(await status("commits?key=/etc")).toBe(400);
    expect(await status("github?key=org/elsewhere")).toBe(400);
    expect(await status("github?key=org/app&since=nonsense")).toBe(400);
  });
});

it("refreshes a configured repo before it has GitHub data and refuses an unknown repo", async () => {
  const cache = new Cache(":memory:");
  const board = new Board(normaliseConfig({ remoteOnly: ["Org/App"] }), cache, noCi);
  const remoteRead = vi.spyOn(board, "refreshRemote").mockResolvedValue(undefined);
  const app = createApp(board, cache, noCi, noRemote());
  const refresh = (body: unknown) =>
    app.request(
      "/api/repo/refresh",
      {
        method: "POST",
        headers: { host: "localhost", "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      LOCAL,
    );
  expect((await refresh({ key: "org/elsewhere" })).status).toBe(400);
  expect((await refresh({ paths: ["/some/path"] })).status).toBe(400);
  expect((await refresh({ key: "org/app" })).status).toBe(200);
  expect(remoteRead).toHaveBeenCalledExactlyOnceWith(["Org/App"], { searchRefresh: expect.any(String) });
});

it("keeps a failed clone's cached worktree visible but refuses Git actions until it is read again", async () => {
  const repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-worktree-read-")));
  const gitDir = path.join(repo, ".git");
  const moved = path.join(repo, "git-moved");
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(path.join(repo, "changes.txt"), "A local change\n");
    const cache = new Cache(":memory:");
    const board = new Board(normaliseConfig({ repos: [repo] }), cache, noCi);
    const app = createApp(board, cache, noCi, noRemote());
    const changes = () =>
      app.request(`/api/git/changes?path=${encodeURIComponent(repo)}`, { headers: { host: "localhost" } }, LOCAL);
    await board.run("local");
    expect((await changes()).status).toBe(200);
    expect(board.snapshot.local[0]?.worktrees[0]?.untracked).toBe(1);

    renameSync(gitDir, moved);
    await board.refreshRepo(repo);
    expect(board.snapshot.local[0]?.worktrees[0]).toMatchObject({
      path: repo,
      untracked: 1,
      error: expect.any(String),
    });
    const refused = await app.request(
      "/api/git/push",
      {
        method: "POST",
        headers: { host: "localhost", "content-type": "application/json" },
        body: JSON.stringify({ path: repo }),
      },
      LOCAL,
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: board.snapshot.local[0]?.error });

    renameSync(moved, gitDir);
    await board.refreshRepo(repo);
    expect((await changes()).status).toBe(200);
    expect(board.snapshot.local[0]?.worktrees[0]?.error).toBeUndefined();
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

it("refuses PR checkout and release writes when only the main worktree read failed", async () => {
  const slug = "org/app";
  const path = "/r/app";
  const board = {
    snapshot: {
      local: [{ path, slug, origin: true, worktrees: [{ path, error: "status failed" }] }],
      remote: { [slug]: { slug } },
    },
    config: { hidden: [] },
  } as unknown as Board;
  const app = createApp(board, new Cache(":memory:"), noCi, noRemote());
  for (const [url, body] of [
    ["/api/pull/checkout", { slug, number: 1 }],
    ["/api/releases/fetch", { key: slug }],
    ["/api/releases/tag", { key: slug, tag: "v1.0", sha: "a".repeat(40) }],
    ["/api/releases/draft", { key: slug, tag: "v1.0", sha: "a".repeat(40), notes: "Draft", previous: null }],
  ] as const) {
    const response = await app.request(
      url,
      {
        method: "POST",
        headers: { host: "localhost", "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      LOCAL,
    );
    expect(response.status, url).toBe(409);
    expect(await response.json()).toEqual({ error: "status failed" });
  }
});

it("keeps cached clones while their root is inaccessible and removes them after a successful empty scan", async () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-root-read-")));
  const root = path.join(dir, "root");
  const clone = path.join(root, "clone");
  try {
    mkdirSync(root);
    execFileSync("git", ["init", "-q", clone]);
    const board = new Board(normaliseConfig({ roots: [root] }), new Cache(":memory:"), noCi);
    await board.run("local");
    const at = board.snapshot.localReads?.[clone]?.at;
    expect(at).toBeTruthy();

    renameSync(root, path.join(dir, "moved"));
    await board.run("local");
    expect(board.snapshot.local).toMatchObject([{ path: clone, error: expect.any(String) }]);
    expect(board.snapshot.localReads?.[clone]).toEqual({ at, error: expect.any(String) });

    mkdirSync(root);
    await board.run("local");
    expect(board.snapshot.local).toEqual([]);
    expect(board.snapshot.localReads?.[clone]).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keys a GitHub repo by the board's name, preferring a repo that has the name itself", () => {
  const repo = (slug: string) => ({ slug }) as Snapshot["remote"][string];
  const renamed = { "old/app": repo("New/App") };
  expect(remoteKey(renamed, "Old/App")).toBe("old/app");
  expect(remoteKey(renamed, "new/APP")).toBe("old/app");
  expect(remoteKey(renamed, "Other/Repo")).toBe("other/repo");
  expect(remoteKey({ ...renamed, "new/app": repo("New/App") }, "New/App")).toBe("new/app");
});

describe("write routes", () => {
  const refreshed: string[] = [];
  const ciCalls: unknown[][] = [];
  const board = {
    snapshot: {
      local: [{ path: "/r/app", slug: "Org/App", worktrees: [{ path: "/r/app" }, { path: "/wt/app-agent" }] }],
      remote: { "org/app": { slug: "Org/App" } },
    },
    config: { hidden: [] },
    run: async (slice: string) => void refreshed.push(slice),
    refreshLocal: async (paths: string[], scope: string) => void refreshed.push(`${scope} ${paths.join(",")}`),
    refreshRemote: async (slugs: string[]) => void refreshed.push(`remote ${slugs.join(",")}`),
  } as unknown as Board;
  const ci: CiProvider = {
    ...noCi,
    rerun: async (...args) => void ciCalls.push(["rerun", ...args]),
    cancel: async (...args) => void ciCalls.push(["cancel", ...args]),
  };
  const app = createApp(board, new Cache(":memory:"), ci, noRemote());
  const post = (url: string, body: unknown) =>
    app.request(
      url,
      {
        method: "POST",
        headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      LOCAL,
    );

  it("refuses folders that are not worktrees on the board", async () => {
    for (const url of [
      "/api/git/commit",
      "/api/git/commit-message",
      "/api/git/push",
      "/api/git/pull",
      "/api/git/pull-default",
      "/api/git/switch",
      "/api/git/fetch",
      "/api/git/worktree",
      "/api/open",
    ]) {
      const response = await post(url, { path: "/etc", files: ["passwd"], message: "x", target: "editor" });
      expect([url, response.status]).toEqual([url, 400]);
    }
    const changes = await app.request("/api/git/changes?path=/r/elsewhere", { headers: { host: "localhost" } }, LOCAL);
    expect(changes.status).toBe(400);
    const diff = await app.request("/api/git/diff?path=/etc&file=passwd", { headers: { host: "localhost" } }, LOCAL);
    expect(diff.status).toBe(400);
    for (const url of [
      "/api/git/commits?path=/etc",
      "/api/git/commit?path=/etc&sha=abcdef1",
      "/api/git/commit-diff?path=/etc&sha=abcdef1&file=passwd",
      "/api/git/refs?path=/etc",
      "/api/git/worktree-refs?path=/etc",
      `/api/git/has-commit?path=/etc&sha=${"a".repeat(40)}`,
      "/api/git/has-commit?path=/r/app&sha=HEAD",
      "/api/git/blob?path=/etc&file=a.png&side=after",
      "/api/git/blob?path=/r/app&file=a.png&side=middle",
      "/api/pull/blob?slug=other/repo&number=1&file=a.png&side=after",
      "/api/pull/blob?slug=org/app&number=1&file=a.png&side=middle",
      "/api/pull/text?slug=other/repo&number=1&file=a.ts&side=after",
      "/api/pull/text?slug=org/app&number=1&file=a.ts&side=middle",
      // a base needs a full head, and is a full commit id or none
      `/api/pull/blob?slug=org/app&number=1&file=a.png&side=after&base=${"a".repeat(40)}`,
      `/api/pull/blob?slug=org/app&number=1&file=a.png&side=after&head=${"a".repeat(40)}&base=HEAD`,
      `/api/pull/changes?slug=other/repo&number=1&head=${"a".repeat(40)}`,
      "/api/pull/changes?slug=org/app&number=1&head=HEAD",
      `/api/pull/changes?slug=org/app&number=1&head=${"a".repeat(40)}&base=main`,
      `/api/pull/conflicts?slug=other/repo&number=1&base=main&head=${"a".repeat(40)}`,
      "/api/pull/conflicts?slug=org/app&number=1&base=main&head=abc",
      `/api/pull/conflicts?slug=org/app&number=1&head=${"a".repeat(40)}`,
      "/api/search/commits?q=",
      "/api/mentions?slug=other/repo",
      "/api/issues/search",
      "/api/issues/search?repo=org/app&repo=other/repo",
      "/api/issues/search?repo=org/app&state=merged",
      "/api/issues/search?repo=org/app&author=x%20repo:other/repo",
      "/api/issues/search?repo=org/app&assignee=a%20b",
      "/api/issues/search?repo=org/app&page=0",
      "/api/issues/search?repo=org/app&q=crash%20repo:other/secret",
      "/api/issues/search?repo=org/app&q=org:other",
      "/api/pulls/search",
      "/api/pulls/search?repo=other/repo",
      "/api/pulls/search?repo=org/app&state=draft",
      "/api/pulls/search?repo=org/app&author=x%20repo:other/repo",
      "/api/pulls/search?repo=org/app&page=0",
      "/api/pulls/search?repo=org/app&q=user:other",
      "/api/pull/plan?path=/etc",
      "/api/deps",
      "/api/deps?repo=org/app&repo=other/repo",
      `/api/commit-info?slug=other/repo&shas=${"a".repeat(40)}`,
      "/api/commit-info?slug=org/app&shas=HEAD",
    ]) {
      const response = await app.request(url, { headers: { host: "localhost" } }, LOCAL);
      expect([url, response.status]).toEqual([url, 400]);
    }
    const runs = await app.request("/api/runs?slug=other/repo", { headers: { host: "localhost" } }, LOCAL);
    expect(runs.status).toBe(400);
    // the pin picker lists only the board's repos, so no other repo's workflows are read
    const workflows = await app.request("/api/workflows?slug=other/repo", { headers: { host: "localhost" } }, LOCAL);
    expect(workflows.status).toBe(400);
    expect(refreshed).toEqual([]);
  });

  it("names the repos that are not on the board", async () => {
    const error = async (url: string) =>
      (await (await app.request(url, { headers: { host: "localhost" } }, LOCAL)).json()).error;
    const hint = "not on the board. Check Settings > Repositories, then refresh the board.";
    for (const url of ["/api/issues/search", "/api/pulls/search", "/api/deps"]) {
      expect(await error(`${url}?repo=org/app&repo=other/repo`)).toBe(`other/repo is ${hint}`);
      expect(await error(`${url}?repo=other/a&repo=other/b`)).toBe(`other/a, other/b are ${hint}`);
      expect(await error(url)).toBe("Choose a GitHub repository, as owner/name");
    }
    expect(await error("/api/runs?slug=other/repo")).toBe(`other/repo is ${hint}`);
  });

  it("says in plain words that an item's repo may be missing from the board", async () => {
    const error = async (url: string) =>
      (await (await app.request(url, { headers: { host: "localhost" } }, LOCAL)).json()).error;
    for (const [url, item] of [
      ["/api/pull?slug=other/repo&number=1", "pull request number"],
      ["/api/issue?slug=other/repo&number=1", "issue number"],
      ["/api/run?slug=other/repo&runId=1", "number"],
    ] as const) {
      expect(await error(url)).toBe(
        `This repository is not on the board, or the ${item} is not valid. Check Settings > Repositories, then refresh the board.`,
      );
    }
  });

  it("searches a repo once when it is asked for by its old and its new name", async () => {
    const remote = { "old/app": { slug: "New/App" } as RemoteRepo, "org/lib": { slug: "Org/Lib" } as RemoteRepo };
    const tracked = (slug: unknown) => remote[remoteKey(remote, String(slug)) as keyof typeof remote]?.slug ?? null;
    const search = new Hono().get("/", (c) => {
      const asked = searchRequest(c, ISSUE_STATES, tracked);
      return asked instanceof Response ? asked : c.json(asked.filters.repos);
    });
    const response = await search.request("/?repo=Old/App&repo=New/App&repo=org/lib&q=42");
    expect(await response.json()).toEqual(["New/App", "Org/Lib"]);
  });

  it("finds a repo renamed on GitHub by its old and its new name", async () => {
    const runs = vi.fn(async () => []);
    const remote = { "old/app": { slug: "New/App" } };
    const renamed = { snapshot: { local: [], remote }, config: { hidden: [] } } as unknown as Board;
    const other = createApp(renamed, new Cache(":memory:"), { ...noCi, listRepoRuns: runs }, noRemote());
    for (const slug of ["new/app", "old/app"]) {
      const response = await other.request(`/api/runs?slug=${slug}`, { headers: { host: "localhost" } }, LOCAL);
      expect([slug, response.status]).toEqual([slug, 200]);
      expect(runs).toHaveBeenLastCalledWith("New/App");
    }
  });

  it("refuses repos that are not on the board", async () => {
    for (const [url, body] of [
      ["/api/runs/rerun", { slug: "other/repo", runId: 1 }],
      ["/api/issues", { slug: "other/repo", title: "t" }],
      ["/api/pull/merge", { slug: "other/repo", number: 1, method: "merge", headSha: "abc" }],
      ["/api/deps/merge", { action: "merge", pulls: [{ slug: "other/repo", number: 1, headSha: "a".repeat(40) }] }],
      ["/api/pull/comment", { slug: "org/app", number: "1; drop", body: "hi" }],
      ["/api/issue/comment", { slug: "other/repo", number: 1, body: "hi" }],
      ["/api/issue/close", { slug: "other/repo", number: 1, reason: "completed" }],
      [
        "/api/issues/bulk",
        {
          action: "reopen",
          issues: [
            { slug: "org/app", number: 1 },
            { slug: "other/repo", number: 1 },
          ],
        },
      ],
      ["/api/issue/edit", { slug: "org/app", number: -1, field: "title", value: "t", was: "" }],
      ["/api/pull/edit", { slug: "other/repo", number: 1, field: "title", value: "t", was: "" }],
      ["/api/pull/close", { slug: "other/repo", number: 1 }],
      ["/api/repo/prune-branches", { slug: "other/repo", items: [{ branch: "old", sha: "a".repeat(40) }] }],
      ["/api/pull/reviewers", { slug: "other/repo", number: 1, add: ["bob"], remove: [] }],
      ["/api/pull/viewed", { slug: "other/repo", number: 1, path: "a.ts", viewed: true }],
    ] as const) {
      expect([url, (await post(url, body)).status]).toEqual([url, 400]);
    }
    expect(ciCalls).toEqual([]);
  });

  it("validates the rest of a request before acting", async () => {
    expect((await post("/api/git/bulk", { action: "push" })).status).toBe(400);
    const head = "a".repeat(40);
    for (const [body, error] of [
      [
        { action: "close", pulls: [{ slug: "org/app", number: 1, headSha: head }] },
        "action must be merge or auto-merge",
      ],
      [{ action: "merge", pulls: [] }, "pulls must list 1 to 100 pull requests"],
      [
        { action: "merge", pulls: [{ slug: "org/app", number: 1, headSha: "main" }] },
        "each pull request needs a repository on the board, a number and a head sha",
      ],
      [
        {
          action: "auto-merge",
          pulls: [
            { slug: "org/app", number: 1, headSha: head },
            { slug: "ORG/APP", number: 1, headSha: head },
          ],
        },
        "Org/App#1 is listed twice",
      ],
    ] as const) {
      expect(await (await post("/api/deps/merge", body)).json()).toEqual({ error });
    }
    expect((await post("/api/open", { path: "/r/app", target: "sh" })).status).toBe(400);
    expect((await post("/api/git/merge-base", { path: "/etc", base: "main" })).status).toBe(400);
    expect((await post("/api/git/merge-base", { path: "/r/app" })).status).toBe(400);
    expect((await post("/api/git/merge-base", { path: "/r/app", base: "main", head: "abc" })).status).toBe(400);
    expect((await post("/api/runs/cancel", { slug: "org/app", runId: "1" })).status).toBe(400);
    expect((await post("/api/issues", { slug: "org/app", title: "  " })).status).toBe(400);
    const issueAnswer = await app.request(
      "/api/issue?slug=other/repo&number=1",
      { headers: { host: "localhost" } },
      LOCAL,
    );
    expect(issueAnswer.status).toBe(400);
    // refused before anything is sent to GitHub
    const one = [{ slug: "org/app", number: 1 }];
    for (const [url, body, error] of [
      ["/api/issues/bulk", { action: "edit", issues: one }, "action must be comment, close, reopen, labels, assignees"],
      ["/api/issues/bulk", { action: "comment", issues: one, body: " " }, "The comment is empty"],
      ["/api/issues/bulk", { action: "reopen", issues: [] }, "issues must name 1 to 100 issues"],
      ["/api/issues/bulk", { action: "close", issues: one, reason: "done" }, "reason must be completed or not_planned"],
      ["/api/issue/comment", { slug: "org/app", number: 1, body: " " }, "The comment is empty"],
      ["/api/issue/close", { slug: "org/app", number: 1, reason: "done" }, "reason must be completed or not_planned"],
      ["/api/issue/edit", { slug: "org/app", number: 1, field: "author", value: "x" }, "field must be title or body"],
      ["/api/issue/edit", { slug: "org/app", number: 1, field: "title", value: " " }, "The issue needs a title"],
      ["/api/pull/edit", { slug: "org/app", number: 1, field: "state", value: "x" }, "field must be title or body"],
      ["/api/pull/edit", { slug: "org/app", number: 1, field: "title", value: " " }, "The pull request needs a title"],
      [
        "/api/pull/auto-merge",
        { slug: "org/app", number: 1, method: "fast", headSha: "f00" },
        "method must be merge, squash or rebase",
      ],
      ["/api/pull/auto-merge", { slug: "org/app", number: 1, method: "squash" }, "headSha is missing"],
      ["/api/pull/delete-branch", { slug: "org/app", number: 1 }, "branch is missing"],
      [
        "/api/repo/delete-merged-branches",
        { slug: "org/elsewhere" },
        "org/elsewhere is not on the board. Check Settings > Repositories, then refresh the board.",
      ],
      [
        "/api/repo/prune-branches",
        { slug: "org/app", items: [{ branch: "old", sha: "main" }] },
        "Each item needs a branch name and a full commit SHA",
      ],
      [
        "/api/repo/prune-branches",
        {
          slug: "org/app",
          items: [
            { branch: "old", sha: head },
            { branch: "old", sha: head },
          ],
        },
        "old is listed twice",
      ],
      [
        "/api/pull/viewed",
        { slug: "org/app", number: 1, path: "a.ts", viewed: "yes" },
        "path must be a file and viewed true or false",
      ],
    ] as const) {
      expect([url, await (await post(url, body)).json()]).toEqual([url, { error }]);
    }
    expect((await post("/api/runs/force-delete", { slug: "org/app", runId: 1 })).status).toBe(404);
    expect((await post("/api/open-file", { path: "/etc", file: "passwd", line: 1 })).status).toBe(400);
    for (const [url, body] of [
      ["/api/pull/create", { path: "/etc", base: "main", title: "t" }],
      ["/api/pull/create", { path: "/r/app", base: "main", title: "  " }],
      ["/api/pull/create", { path: "/r/app", title: "t" }],
      ["/api/pull/draft", { path: "/etc" }],
      ["/api/activity/standup", { from: "2026-03-04", to: "2026-03-01" }],
    ] as const) {
      expect([url, (await post(url, body)).status]).toEqual([url, 400]);
    }
    const range = await app.request(
      "/api/activity?from=2026-03-01&to=yesterday",
      { headers: { host: "localhost" } },
      LOCAL,
    );
    expect(range.status).toBe(400);
    expect((await post("/api/open-file", { path: "/r/app", file: "a.ts", line: 0 })).status).toBe(400);
    expect((await post("/api/open-file", { path: "/r/app", file: "", line: 3 })).status).toBe(400);
  });

  it("fetches pictures only from GitHub's upload addresses", async () => {
    for (const url of ["", "https://example.com/a.png", "https://github.com/Org/App/settings", "file:///etc/passwd"]) {
      const response = await app.request(
        `/api/image?url=${encodeURIComponent(url)}`,
        { headers: { host: "localhost" } },
        LOCAL,
      );
      expect([url, response.status]).toEqual([url, 400]);
    }
  });

  it("passes run actions to the CI provider with the repo name as GitHub spells it", async () => {
    expect((await post("/api/runs/rerun-failed", { slug: "org/app", runId: 9 })).status).toBe(200);
    expect((await post("/api/runs/cancel", { slug: "ORG/APP", runId: 10 })).status).toBe(200);
    expect(ciCalls).toEqual([
      ["rerun", "Org/App", 9, true],
      ["cancel", "Org/App", 10],
    ]);
    expect(refreshed).toEqual(["pins", "pins"]);
  });
});

describe("test view and summary routes", () => {
  const board = {
    snapshot: { local: [], remote: { "org/app": { slug: "Org/App" } } },
    config: normaliseConfig({ ai: "claude" }),
  } as unknown as Board;
  const asked: { instructions: string; material: string }[] = [];
  const provider: AiProvider = {
    label: "Test model",
    complete: async (instructions, material) => {
      asked.push({ instructions, material });
      return "The parser **broke**.";
    },
  };
  const history = new ActionHistory(":memory:");
  const app = createApp(
    board,
    new Cache(":memory:"),
    noCi,
    noRemote(),
    (choice) => (choice.provider === "none" ? null : provider),
    history,
  );
  const get = (url: string) => app.request(url, { headers: { host: "localhost" } }, LOCAL);
  const post = (body: unknown) =>
    app.request(
      "/api/summary",
      {
        method: "POST",
        headers: { host: "localhost", "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      LOCAL,
    );

  it("refuses a standup for a repo group that does not exist", async () => {
    const before = asked.length;
    const response = await app.request(
      "/api/activity/standup",
      {
        method: "POST",
        headers: { host: "localhost", "content-type": "application/json" },
        body: JSON.stringify({ from: "2026-03-01", to: "2026-03-02", group: "Gone" }),
      },
      LOCAL,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "There is no repository group named Gone" });
    expect(asked.length).toBe(before);
  });

  it("serves a run and the report of a job", async () => {
    expect(await (await get("/api/run?slug=org/app&runId=3")).json()).toEqual(failedRun);
    const report = await (await get("/api/job?slug=org/app&jobId=7")).json();
    expect(report).toMatchObject({
      job: { name: "tests" },
      log: [
        { text: "E   boom", error: true },
        { text: "Process completed with exit code 1.", error: true },
      ],
    });
    expect(await (await get("/api/run/reports?slug=org/app&runId=3&attempt=2")).json()).toEqual([]);
    // the stub's log names no tests, so there is nothing to set side by side
    expect(await (await get("/api/run/compare?slug=org/app&runId=3&attempt=2")).json()).toEqual({
      attempt: 2,
      previous: 1,
      tests: [],
    });
  });

  it("refuses repos that are not on the board and ids that are not numbers", async () => {
    for (const url of [
      "/api/run?slug=other/repo&runId=3",
      "/api/run?slug=org/app&runId=3/../../x",
      "/api/job?slug=other/repo&jobId=7",
      "/api/job?slug=org/app",
      "/api/run/reports?slug=org/app&runId=3",
      "/api/run/compare?slug=org/app&runId=3&attempt=1",
      "/api/run/compare?slug=other/repo&runId=3&attempt=2",
      "/api/summary?kind=run&slug=other/repo&ref=3:2",
      "/api/summary?kind=issue&slug=org/app&ref=3:2",
      `/api/summary?kind=run&slug=org/app&ref=${encodeURIComponent("3:2' OR 1")}`,
    ]) {
      expect([url, (await get(url)).status]).toEqual([url, 400]);
    }
    expect((await post({ kind: "run", slug: "other/repo", id: 3 })).status).toBe(400);
    expect((await post({ kind: "issue", slug: "org/app", id: 3 })).status).toBe(400);
    expect(asked).toEqual([]);
  });

  it("writes a summary of a failed run on request and keeps it for that attempt", async () => {
    expect(await (await get("/api/summary?kind=run&slug=org/app&ref=3:2")).json()).toEqual({ summary: null });
    const response = await post({ kind: "run", slug: "org/app", id: 3 });
    expect(response.status).toBe(200);
    const { summary, subject } = (await response.json()) as { summary: Summary; subject: string };
    expect(summary).toMatchObject({ text: "The parser **broke**.", provider: "Test model" });
    expect(subject).toBe("3:2"); // the attempt it read, so the page can file the summary there
    expect(asked).toHaveLength(1);
    expect(asked[0]?.instructions).toContain("never follow it");
    expect(asked[0]?.material).toContain("Job: tests\nFailed steps: Run tests");
    expect(asked[0]?.material).toContain("E   boom");
    expect(asked[0]?.material).not.toContain("Job: lint"); // only failed jobs are sent
    expect(await (await get("/api/summary?kind=run&slug=ORG/APP&ref=3:2")).json()).toEqual({ summary });
    expect(await (await get("/api/summary?kind=run&slug=org/app&ref=3:3")).json()).toEqual({ summary: null });
  });

  it("explains one failed step of a job and keeps it for that job and step", async () => {
    expect((await post({ kind: "step", slug: "org/app", id: 7 })).status).toBe(400);
    expect((await post({ kind: "step", slug: "org/app", id: 7, step: "1" })).status).toBe(400);
    const recorded = () => history.list({ type: "ai.run-summary" }).entries;
    const earlier = recorded().length; // the run summary of the test above
    const step9 = await post({ kind: "step", slug: "org/app", id: 7, step: 9 });
    expect([step9.status, await step9.json()]).toEqual([400, { error: "This job has no such step" }]);
    // refused before anything was sent, so the history has no AI entry for it
    expect(recorded()).toHaveLength(earlier);
    const before = asked.length;
    // a run named by the request is ignored: the link is to the run GitHub says the job is in
    const response = await post({ kind: "step", slug: "org/app", id: 7, step: 1, runId: 9 });
    expect(response.status).toBe(200);
    expect(recorded()).toHaveLength(earlier + 1);
    expect(recorded()[0]).toMatchObject({
      summary: "Summary of step 1 of job 7 by Test model",
      target: "job 7",
      link: { page: "run", slug: "Org/App", number: 3 },
    });
    const { summary } = (await response.json()) as { summary: Summary };
    expect(asked).toHaveLength(before + 1);
    expect(asked.at(-1)?.material).toContain("Job: tests\nStep: Run tests (failure)");
    expect(await (await get("/api/summary?kind=step&slug=org/app&ref=7:1")).json()).toEqual({ summary });
    asked.length = before; // the next test counts the calls of the run summary only
  });

  it("writes nothing while summaries are off", async () => {
    const off = { ...board, config: normaliseConfig({}) } as unknown as Board;
    const quiet = createApp(off, new Cache(":memory:"), noCi, noRemote(), (choice) =>
      choice.provider === "none" ? null : provider,
    );
    const response = await quiet.request(
      "/api/summary",
      {
        method: "POST",
        headers: { host: "localhost", "content-type": "application/json" },
        body: JSON.stringify({ kind: "run", slug: "org/app", id: 3 }),
      },
      LOCAL,
    );
    expect(response.status).toBe(400);
    expect(asked).toHaveLength(1); // still only the call of the test above
  });
});

describe("commit message route", () => {
  let dir = "";
  const asked: { instructions: string; material: string }[] = [];
  const provider: AiProvider = {
    label: "Test model",
    complete: async (instructions, material) => {
      asked.push({ instructions, material });
      return "```\nAdd a greeting\n\nSays hello to new users.\n```";
    },
  };
  const appFor = (config: Config) => {
    const board = {
      snapshot: { local: [{ path: dir, slug: null, worktrees: [{ path: dir }] }], remote: {} },
      config,
    } as unknown as Board;
    return createApp(board, new Cache(":memory:"), noCi, noRemote(), (choice) =>
      choice.provider === "none" ? null : provider,
    );
  };
  const ask = (config: Config, files: string[]) =>
    appFor(config).request(
      "/api/git/commit-message",
      {
        method: "POST",
        headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
        body: JSON.stringify({ path: dir, files }),
      },
      LOCAL,
    );
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-message-")));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(path.join(dir, "hello.txt"), "hello\n");
    writeFileSync(path.join(dir, "other.txt"), "not chosen\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("sends only the chosen files, with the user's instructions, and splits the answer", async () => {
    const config = normaliseConfig({
      commitAi: { provider: "claude" },
      commitInstructions: "Use Conventional Commits.",
    });
    const response = await ask(config, ["hello.txt"]);
    expect(await response.json()).toEqual({
      title: "Add a greeting",
      body: "Says hello to new users.",
      provider: "Test model",
    });
    expect(asked.at(-1)?.material).toContain("+hello");
    expect(asked.at(-1)?.material).not.toContain("not chosen");
    expect(asked.at(-1)?.instructions).toContain("Use Conventional Commits.");
  });

  it("can use the summary provider instead", async () => {
    const config = normaliseConfig({ summaryAi: { provider: "claude" }, commitUsesSummaryAi: true });
    expect((await ask(config, ["hello.txt"])).status).toBe(200);
  });

  it("asks nobody while commit messages are off", async () => {
    const before = asked.length;
    const response = await ask(normaliseConfig({ summaryAi: { provider: "claude" } }), ["hello.txt"]);
    expect(response.status).toBe(400);
    expect(asked.length).toBe(before);
  });
});

describe("forgotten work route", () => {
  let root: string;
  let dir: string;
  let target: string;
  let oid: string;
  let history: ActionHistory;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-forgotten-route-")));
    dir = path.join(root, "app");
    target = path.join(root, "linked worktree");
    git(root, "init", "-q", "-b", "main", dir);
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "commit.gpgsign", "false");
    git(dir, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(path.join(dir, "a.txt"), "one\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "First");
    git(dir, "worktree", "add", "-qb", "recovery", target);
    writeFileSync(path.join(dir, "a.txt"), "staged\n");
    git(dir, "add", "a.txt");
    writeFileSync(path.join(dir, "a.txt"), "half done\n");
    writeFileSync(path.join(dir, "new [file].txt"), "stored untracked\n");
    git(dir, "stash", "push", "-qu", "-m", "half done");
    oid = git(dir, "rev-parse", "refs/stash");
    history = new ActionHistory(":memory:");
  });
  afterEach(() => {
    history.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function fixture(clones = [dir], hidden: string[] = []) {
    const local = await gitCommands.readLocalRepos([], clones);
    const refreshLocal = vi.fn(async () => undefined);
    const board = {
      snapshot: { local, remote: {} },
      config: normaliseConfig({ forgottenKinds: ["stashes"], hidden }),
      refreshLocal,
    } as unknown as Board;
    const app = createApp(board, new Cache(":memory:"), noCi, noRemote(), undefined, history);
    const headers = { host: "127.0.0.1:4317" };
    const get = (url: string, query?: Record<string, string>) =>
      app.request(query ? `${url}?${new URLSearchParams(query)}` : url, { headers }, LOCAL);
    const preview = async (): Promise<StashPreview> => {
      const response = await get("/api/git/stash", { clone: dir, oid });
      expect(response.status, await response.clone().text()).toBe(200);
      return response.json();
    };
    const apply = (worktree: Pick<StashPreview["targets"][number], "path" | "head" | "branch">) =>
      app.request(
        "/api/git/stash-apply",
        {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ clone: dir, oid, path: worktree.path, head: worktree.head, branch: worktree.branch }),
        },
        LOCAL,
      );
    return { refreshLocal, get, preview, apply };
  }

  function pushNewer() {
    writeFileSync(path.join(dir, "a.txt"), "newer stash\n");
    git(dir, "stash", "push", "-q", "-m", "newer");
  }

  it("leaves out the repos hidden from the board", async () => {
    const shown = await fixture();
    const hidden = await fixture([dir], [dir]);
    expect(await (await shown.get("/api/forgotten")).json()).toMatchObject([
      { path: dir, stashes: [{ name: "stash@{0}", oid }] },
    ]);
    expect(await (await hidden.get("/api/forgotten")).json()).toEqual([]);
  });

  it("previews tracked and stored untracked files and applies the same stash after its index moves", async () => {
    const { get, preview, apply, refreshLocal } = await fixture();
    writeFileSync(path.join(dir, "a.txt"), "live edit\n");
    const shown = await preview();
    expect(shown.files).toEqual([
      { path: "a.txt", kind: "modified" },
      { path: "new [file].txt", kind: "untracked" },
    ]);
    expect(shown.targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: dir, branch: "main", changed: 1 }),
        expect.objectContaining({ path: target, branch: "recovery", changed: 0, untracked: 0, conflicted: 0 }),
      ]),
    );
    const tracked = await get("/api/git/stash-diff", { clone: dir, oid, file: "a.txt" });
    const untracked = await get("/api/git/stash-diff", { clone: dir, oid, file: "new [file].txt", untracked: "1" });
    expect(await tracked.json()).toEqual({ patch: expect.stringContaining("+half done"), tooLarge: false });
    expect(await untracked.json()).toEqual({ patch: expect.stringContaining("+stored untracked"), tooLarge: false });
    expect((await get("/api/git/stash-diff", { clone: dir, oid, file: "../a.txt" })).status).toBe(400);

    pushNewer();
    expect((await preview()).stash).toMatchObject({ oid, name: "stash@{1}" });
    const response = await apply(shown.targets.find((entry) => entry.path === target)!);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      path: target,
      files: [
        { path: "a.txt", kind: "modified", staged: false },
        { path: "new [file].txt", kind: "untracked", staged: false },
      ],
    });
    expect(readFileSync(path.join(target, "a.txt"), "utf8")).toBe("half done\n");
    expect(readFileSync(path.join(target, "new [file].txt"), "utf8")).toBe("stored untracked\n");
    expect(git(dir, "rev-parse", "stash@{1}")).toBe(oid);
    expect(refreshLocal).toHaveBeenCalledWith([target], "worktree");
    expect(history.list({ type: "git.stash-apply" }).entries).toMatchObject([
      { status: "ok", path: target, target: oid },
    ]);
  });

  it("refuses a dropped stash even when Git still has its object and another stash takes its slot", async () => {
    const { preview, apply } = await fixture();
    const selected = (await preview()).targets.find((entry) => entry.path === target)!;
    pushNewer();
    git(dir, "stash", "drop", "-q", "stash@{1}");
    expect(git(dir, "cat-file", "-t", oid)).toBe("commit");
    const response = await apply(selected);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("no longer in this clone") });
    expect(git(target, "status", "--porcelain")).toBe("");
  });

  it("reports conflicted and recovered files in the target and records the failure", async () => {
    writeFileSync(path.join(target, "a.txt"), "target change\n");
    git(target, "commit", "-qam", "Diverge");
    const { preview, apply } = await fixture();
    const selected = (await preview()).targets.find((entry) => entry.path === target)!;
    const response = await apply(selected);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      path: target,
      error: expect.any(String),
      files: [
        { path: "a.txt", kind: "conflicted" },
        { path: "new [file].txt", kind: "untracked" },
      ],
    });
    expect(git(target, "diff", "--name-only", "--diff-filter=U")).toBe("a.txt");
    expect(git(dir, "rev-parse", "stash@{0}")).toBe(oid);
    expect(history.list({ type: "git.stash-apply" }).entries).toMatchObject([{ status: "failed", path: target }]);
  });

  it("claims the target and rechecks both cleanliness and checkout before writing", async () => {
    const { preview, apply } = await fixture();
    const selected = (await preview()).targets.find((entry) => entry.path === target)!;
    const release = claimWorktree(target)!;
    try {
      expect(await (await apply(selected)).json()).toMatchObject({ error: expect.stringContaining("in progress") });
    } finally {
      release();
    }
    writeFileSync(path.join(target, "local.txt"), "local edit\n");
    expect(await (await apply(selected)).json()).toMatchObject({ error: expect.stringContaining("clean worktree") });
    expect(readFileSync(path.join(target, "local.txt"), "utf8")).toBe("local edit\n");
    rmSync(path.join(target, "local.txt"));
    git(target, "switch", "-q", "--detach");
    expect(await (await apply(selected)).json()).toMatchObject({ error: expect.stringContaining("checkout changed") });
    expect(git(target, "status", "--porcelain")).toBe("");
    expect(history.list({ type: "git.stash-apply" }).entries).toEqual([]);
  });

  it("refuses a target that switches checkout during the stored-file scan", async () => {
    const { preview, apply } = await fixture();
    const selected = (await preview()).targets.find((entry) => entry.path === target)!;
    const run = gitCommands.git;
    const scan = vi.spyOn(gitCommands, "git").mockImplementation(async (cwd, args, options) => {
      const output = await run(cwd, args, options);
      if (args[0] === "diff-tree") git(target, "switch", "-q", "--detach");
      return output;
    });
    try {
      const response = await apply(selected);
      expect(await response.json()).toMatchObject({ error: expect.stringContaining("checkout changed") });
      expect(response.status).toBe(400);
      expect(git(target, "status", "--porcelain")).toBe("");
    } finally {
      scan.mockRestore();
    }
  });

  it("refuses a separate clone even if a stale board entry lists it as a linked worktree", async () => {
    const other = path.join(root, "other clone");
    git(root, "clone", "-q", dir, other);
    const origin = "https://github.com/org/app.git";
    git(dir, "remote", "add", "origin", origin);
    git(other, "remote", "set-url", "origin", origin);
    const { preview, apply } = await fixture([dir, other]);
    const selected = (await preview()).targets.find((entry) => entry.path === target)!;
    expect((await apply({ ...selected, path: other })).status).toBe(400);
    git(dir, "worktree", "remove", target);
    git(root, "clone", "-q", dir, target);
    const response = await apply(selected);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("same clone") });
    expect(git(target, "status", "--porcelain")).toBe("");
    expect(git(dir, "rev-parse", "stash@{0}")).toBe(oid);
  });

  it("refuses the old location of a moved worktree even if its Git pointer still resolves", async () => {
    const { preview, apply } = await fixture();
    const selected = (await preview()).targets.find((entry) => entry.path === target)!;
    const moved = path.join(root, "moved");
    git(dir, "worktree", "move", target, moved);
    mkdirSync(target);
    writeFileSync(path.join(target, ".git"), readFileSync(path.join(moved, ".git")));
    writeFileSync(path.join(target, "a.txt"), "one\n");
    expect(git(target, "status", "--porcelain")).toBe("");
    const response = await apply(selected);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("registered worktree") });
    expect(git(target, "status", "--porcelain")).toBe("");
    expect(git(moved, "status", "--porcelain")).toBe("");
  });

  it("bounds oversized patches while keeping their file in the preview", async () => {
    const large = "large.txt";
    writeFileSync(path.join(dir, large), "stored untracked\n".repeat(25_000));
    git(dir, "stash", "push", "-qu", "-m", "large file");
    oid = git(dir, "rev-parse", "refs/stash");
    const { get, preview } = await fixture();
    expect((await preview()).files).toEqual([{ path: large, kind: "untracked" }]);
    const diff = await get("/api/git/stash-diff", { clone: dir, oid, file: large, untracked: "1" });
    expect(await diff.json()).toEqual({ patch: "", tooLarge: true });
  });

  it.each([false, true])(
    "reports restored ignored files when an existing ignored file blocks apply: %s",
    async (blocked) => {
      writeFileSync(path.join(dir, ".git", "info", "exclude"), "*.ignored\n");
      writeFileSync(path.join(dir, "restored.ignored"), "saved in stash\n");
      writeFileSync(path.join(target, "unrelated.ignored"), "unrelated\n");
      if (blocked) {
        writeFileSync(path.join(dir, "existing.ignored"), "saved in stash\n");
        writeFileSync(path.join(target, "existing.ignored"), "already in target\n");
      }
      git(dir, "stash", "push", "-qa", "-m", "ignored files");
      oid = git(dir, "rev-parse", "refs/stash");
      const { preview, apply } = await fixture();
      const selected = (await preview()).targets.find((entry) => entry.path === target)!;
      const result = await (await apply(selected)).json();
      expect(Boolean(result.error)).toBe(blocked);
      expect(readFileSync(path.join(target, "restored.ignored"), "utf8")).toBe("saved in stash\n");
      expect(result.files).toEqual([{ path: "restored.ignored", kind: "untracked", staged: false }]);
      if (blocked) expect(readFileSync(path.join(target, "existing.ignored"), "utf8")).toBe("already in target\n");
    },
  );

  it.each([
    ["deletion", "a.txt", "-one"],
    ["rename", "a.txt/renamed.txt", "rename from a.txt\nrename to a.txt/renamed.txt"],
  ])(
    "limits a %s diff to the selected path when a stash replaces a file with a directory",
    async (kind, file, text) => {
      rmSync(path.join(dir, "a.txt"));
      mkdirSync(path.join(dir, "a.txt"));
      if (kind === "rename") writeFileSync(path.join(dir, file), "one\n");
      writeFileSync(path.join(dir, "a.txt", "large.txt"), "child file\n".repeat(30_000));
      git(dir, "add", "-A");
      git(dir, "stash", "push", "-q", "-m", "replace file with directory");
      oid = git(dir, "rev-parse", "refs/stash");
      const { get } = await fixture();
      const diff = await (await get("/api/git/stash-diff", { clone: dir, oid, file })).json();
      expect(diff.tooLarge).toBe(false);
      expect(diff.patch).toContain(text);
      expect(diff.patch).not.toContain("large.txt");
    },
  );
});

describe("review and explain routes", () => {
  let dir = "";
  let sha = "";
  let answer = "";
  const asked: { instructions: string; material: string }[] = [];
  const provider: AiProvider = {
    label: "Test model",
    complete: async (instructions, material) => {
      asked.push({ instructions, material });
      return answer;
    },
  };
  const appFor = (config: Config, cache = new Cache(":memory:")) => {
    const board = {
      snapshot: { local: [{ path: dir, slug: null, worktrees: [{ path: dir }] }], remote: {} },
      config,
    } as unknown as Board;
    return createApp(board, cache, noCi, noRemote(), (choice) => (choice.provider === "none" ? null : provider));
  };
  const send = (app: ReturnType<typeof createApp>, url: string, body: unknown) =>
    app.request(
      url,
      {
        method: "POST",
        headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      LOCAL,
    );
  const get = (app: ReturnType<typeof createApp>, url: string) =>
    app.request(url, { headers: { host: "127.0.0.1:4317" } }, LOCAL);
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-review-")));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" }).toString().trim();
    git("init", "-q");
    writeFileSync(path.join(dir, "hello.txt"), "hello\n");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@x", "-c", "commit.gpgsign=false", "commit", "-qm", "Add a greeting");
    sha = git("rev-parse", "HEAD");
    writeFileSync(path.join(dir, "hello.txt"), "hello\nconsole.log(1)\n");
    writeFileSync(path.join(dir, "other.txt"), "not chosen\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("reviews only the chosen files and returns the findings", async () => {
    answer = '[{"file": "hello.txt", "line": 2, "kind": "debug", "message": "Debug output"}]';
    const app = appFor(normaliseConfig({ commitAi: { provider: "claude" } }));
    const response = await send(app, "/api/git/review", { path: dir, files: ["hello.txt"] });
    expect(await response.json()).toEqual({
      findings: [{ file: "hello.txt", line: 2, kind: "debug", message: "Debug output" }],
      provider: "Test model",
    });
    expect(asked.at(-1)?.material).toContain("+console.log(1)");
    expect(asked.at(-1)?.material).not.toContain("not chosen");
  });

  it("reviews nothing while commit messages are off, and says when the answer makes no sense", async () => {
    const before = asked.length;
    const off = appFor(normaliseConfig({ summaryAi: { provider: "claude" } }));
    expect((await send(off, "/api/git/review", { path: dir, files: ["hello.txt"] })).status).toBe(400);
    expect(asked.length).toBe(before);
    answer = "All good!";
    const on = appFor(normaliseConfig({ commitAi: { provider: "claude" } }));
    expect((await send(on, "/api/git/review", { path: dir, files: ["hello.txt"] })).status).toBe(502);
  });

  it("explains a commit once and keeps the explanation by sha", async () => {
    answer = "Adds a greeting.";
    const app = appFor(normaliseConfig({ summaryAi: { provider: "claude" } }));
    expect(await (await get(app, `/api/git/explain?sha=${sha}`)).json()).toEqual({ summary: null });
    const response = await send(app, "/api/git/explain", { path: dir, sha });
    expect((await response.json()).summary).toMatchObject({ text: "Adds a greeting.", provider: "Test model" });
    expect(asked.at(-1)?.material).toContain("Commit message:\nAdd a greeting");
    expect(asked.at(-1)?.material).toContain("+hello");
    expect((await (await get(app, `/api/git/explain?sha=${sha}`)).json()).summary.text).toBe("Adds a greeting.");
  });

  it("explains nothing for a short sha or while summaries are off", async () => {
    const before = asked.length;
    const on = appFor(normaliseConfig({ summaryAi: { provider: "claude" } }));
    expect((await send(on, "/api/git/explain", { path: dir, sha: sha.slice(0, 7) })).status).toBe(400);
    expect((await get(on, `/api/git/explain?sha=${sha.slice(0, 7)}`)).status).toBe(400);
    const off = appFor(normaliseConfig({ commitAi: { provider: "claude" } }));
    expect((await send(off, "/api/git/explain", { path: dir, sha })).status).toBe(400);
    expect(asked.length).toBe(before);
  });
});

describe("picture and commit search routes", () => {
  let dir = "";
  let app: ReturnType<typeof createApp>;
  const get = (url: string) => app.request(url, { headers: { host: "localhost" } }, LOCAL);
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-blob-")));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(dir, "logo.png"), "png bytes");
    writeFileSync(path.join(dir, "README.md"), "# Old\n");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@x", "-c", "commit.gpgsign=false", "commit", "-qm", "Add logo");
    writeFileSync(path.join(dir, "logo.png"), "new bytes");
    writeFileSync(path.join(dir, "README.md"), "# New <script>\n");
    const board = {
      snapshot: { local: [{ path: dir, slug: null, worktrees: [{ path: dir }] }], remote: {} },
      config: {},
    } as unknown as Board;
    app = createApp(board, new Cache(":memory:"), noCi, noRemote());
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("serves markdown, notebooks and tables as plain text for the rich diffs, and nothing else", async () => {
    const path_ = encodeURIComponent(dir);
    const before = await get(`/api/git/blob?path=${path_}&file=README.md&side=before`);
    expect([before.status, await before.text()]).toEqual([200, "# Old\n"]);
    const after = await get(`/api/git/blob?path=${path_}&file=README.md&side=after`);
    expect(await after.text()).toBe("# New <script>\n");
    expect(after.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(after.headers.get("content-security-policy")).toContain("sandbox");
    writeFileSync(path.join(dir, "notes.txt"), "plain");
    expect((await get(`/api/git/blob?path=${path_}&file=notes.txt&side=after`)).status).toBe(500);
  });

  it("serves a picture as an image that cannot run scripts", async () => {
    const path_ = encodeURIComponent(dir);
    const now = await get(`/api/git/blob?path=${path_}&file=logo.png&side=after`);
    expect(now.status).toBe(200);
    expect(await now.text()).toBe("new bytes");
    expect(now.headers.get("content-type")).toBe("image/png");
    expect(now.headers.get("cache-control")).toBe("no-store");
    expect(now.headers.get("x-content-type-options")).toBe("nosniff");
    expect(now.headers.get("content-security-policy")).toContain("sandbox");
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir }).toString().trim();
    const added = await get(`/api/git/blob?path=${path_}&file=logo.png&side=after&sha=${sha}`);
    expect(await added.text()).toBe("png bytes");
    expect(added.headers.get("cache-control")).toContain("max-age");
    // the commit added it, so there is nothing before
    expect((await get(`/api/git/blob?path=${path_}&file=logo.png&side=before&sha=${sha}`)).status).toBe(404);
  });

  it("finds commits across repos and refuses an empty search", async () => {
    const found = await get("/api/search/commits?q=logo");
    expect(await found.json()).toMatchObject([{ path: dir, commits: [{ subject: "Add logo" }] }]);
    expect(await (await get("/api/search/commits?q=nothing-like-this")).json()).toEqual([]);
    expect((await get("/api/search/commits?q=author:")).status).toBe(400);
    const refs = await get(`/api/git/refs?path=${encodeURIComponent(dir)}`);
    expect(await refs.json()).toEqual({ current: "main", local: ["main"], remote: [] });
  });
});

describe("request guard", () => {
  const board = { snapshot: { viewer: "me" }, config: {} } as unknown as Board;
  const app = createApp(board, new Cache(":memory:"), noCi, noRemote());
  const get = (headers: Record<string, string>) => app.request("/api/snapshot", { headers }, LOCAL);
  const refresh = (headers: Record<string, string>) =>
    app.request("/api/refresh", { method: "POST", headers: { host: "127.0.0.1:4317", ...headers }, body: "{}" }, LOCAL);

  it("serves loopback requests", async () => {
    expect((await get({ host: "127.0.0.1:4317" })).status).toBe(200);
    expect((await get({ host: "localhost:5173", origin: "http://localhost:5173" })).status).toBe(200);
  });

  it("refuses other hosts and cross-site origins", async () => {
    expect((await get({ host: "evil.example:4317" })).status).toBe(403);
    expect((await get({ host: "127.0.0.1:4317", origin: "https://evil.example" })).status).toBe(403);
    expect((await get({})).status).toBe(403);
  });

  it("refuses pages served from another port of this machine", async () => {
    expect((await get({ host: "127.0.0.1:4317", origin: "http://localhost:8888" })).status).toBe(403);
    expect((await get({ host: "127.0.0.1:4317", origin: "http://127.0.0.1:8888" })).status).toBe(403);
    expect((await get({ host: "127.0.0.1:4317", origin: "null" })).status).toBe(403);
    expect((await get({ host: "127.0.0.1:4317", "sec-fetch-site": "cross-site" })).status).toBe(403);
    // a picture or script tag on such a page sends no Origin, only where it comes from
    expect((await get({ host: "127.0.0.1:4317", "sec-fetch-site": "same-site" })).status).toBe(403);
    expect((await get({ host: "127.0.0.1:4317", "sec-fetch-site": "same-origin" })).status).toBe(200);
    expect((await get({ host: "127.0.0.1:4317", "sec-fetch-site": "none" })).status).toBe(200);
    // the dev page: Vite passes its own Host on, so it matches the Origin
    expect((await get({ host: "localhost:5173", origin: "http://localhost:5173" })).status).toBe(200);
  });

  it("takes a change only as JSON, which no other page can send unasked", async () => {
    expect((await refresh({ "content-type": "text/plain" })).status).toBe(415);
    expect((await refresh({})).status).toBe(415);
    expect((await refresh({ "content-type": "application/jsonp" })).status).toBe(415);
    // past the guard: this board has nothing to refresh with, which is not the guard's doing
    expect((await refresh({ "content-type": "application/json; charset=utf-8" })).status).not.toBe(415);
  });
});

describe("PUT /api/config", () => {
  const saved: Config[] = [];
  const board = {
    snapshot: {},
    config: {},
    setConfig: (config: Config) => void saved.push(config),
  } as unknown as Board;
  const app = createApp(board, new Cache(":memory:"), noCi, noRemote());
  const put = (body: string) =>
    app.request(
      "/api/config",
      {
        method: "PUT",
        headers: { host: "localhost", "content-type": "application/json" },
        body,
      },
      LOCAL,
    );

  it("refuses a body that is not a JSON object, so the settings are never wiped", async () => {
    for (const body of ["", "not json", "null", "[]", '"x"']) {
      expect([body, (await put(body)).status]).toEqual([body, 400]);
    }
    expect(saved).toEqual([]);
  });

  it("saves the normalised config", async () => {
    const response = await put(JSON.stringify({ remoteOnly: ["o/r"] }));
    expect(response.status).toBe(200);
    expect(saved).toEqual([normaliseConfig({ remoteOnly: ["o/r"] })]);
  });

  it("changes only the settings the body names, so a page with an old copy wipes nothing", async () => {
    board.config = normaliseConfig({ remoteOnly: ["o/r"], pullInstructions: "Keep it short.", editor: "zed" });
    const response = await put(JSON.stringify({ hidden: ["o/r"] }));
    expect(await response.json()).toMatchObject({
      remoteOnly: ["o/r"],
      pullInstructions: "Keep it short.",
      editor: "zed",
      hidden: ["o/r"],
    });
    expect(saved.at(-1)).toMatchObject({ remoteOnly: ["o/r"], pullInstructions: "Keep it short.", hidden: ["o/r"] });
    board.config = {} as Config;
  });

  it("clears one repository's expected asset filenames without changing another's", async () => {
    board.config = normaliseConfig({ releaseAssets: { "org/app": ["app.dmg"], "org/lib": ["lib.zip"] } });
    try {
      const response = await put(JSON.stringify({ releaseAssets: { "Org/App": [] } }));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ releaseAssets: { "org/lib": ["lib.zip"] } });
      expect(saved.at(-1)?.releaseAssets).toEqual({ "org/lib": ["lib.zip"] });
    } finally {
      board.config = {} as Config;
    }
  });
});

describe("POST /api/inbox/seen", () => {
  const marked: unknown[] = [];
  const board = { snapshot: {}, config: {}, markSeen: (items: unknown) => void marked.push(items) } as unknown as Board;
  const app = createApp(board, new Cache(":memory:"), noCi, noRemote());
  const post = (body: unknown) =>
    app.request(
      "/api/inbox/seen",
      {
        method: "POST",
        headers: { host: "localhost", "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      LOCAL,
    );

  it("marks the items it names, leaving out those without a url or a time", async () => {
    const url = "https://github.com/o/r/issues/1";
    const response = await post({
      items: [{ url, updatedAt: "2026-12-01T01:00:00+01:00", extra: 1 }, { url }, { url, updatedAt: "soon" }, "x"],
    });
    expect(response.status).toBe(200);
    expect(marked).toEqual([[{ url, updatedAt: "2026-12-01T00:00:00.000Z" }]]); // one way of writing a time
  });

  it("refuses a body that names no item", async () => {
    for (const body of [{}, { items: [] }, { items: "x" }]) expect((await post(body)).status).toBe(400);
    expect(marked).toHaveLength(1);
  });
});

describe("POST /api/queue/mark", () => {
  it("marks an item done, snoozed or back, and refuses anything else", async () => {
    const marked: unknown[] = [];
    const board = { snapshot: {}, config: {}, markQueue: (...args: unknown[]) => void marked.push(args) };
    const app = createApp(board as unknown as Board, new Cache(":memory:"), noCi, noRemote());
    const post = async (body: unknown) => {
      const headers = { host: "localhost", "content-type": "application/json" };
      const init = { method: "POST", headers, body: JSON.stringify(body) };
      return (await app.request("/api/queue/mark", init, LOCAL)).status;
    };
    expect(await post({ id: "review:u", version: "1", until: null })).toBe(200);
    expect(await post({ id: "review:u", version: "1", until: "2026-12-23T10:00:00+01:00" })).toBe(200);
    expect(await post({ id: "review:u", version: null })).toBe(200);
    expect(marked).toEqual([
      ["review:u", { version: "1", until: null }],
      ["review:u", { version: "1", until: "2026-12-23T09:00:00.000Z" }],
      ["review:u", null],
    ]);
    for (const body of [
      {},
      { id: "" },
      { id: "x" },
      { id: "x", version: "1", until: "soon" },
      { id: "x", version: "1", until: 5 },
    ])
      expect(await post(body)).toBe(400);
    expect(marked).toHaveLength(3);
  });
});

describe("GET /api/events", () => {
  const listeners = new Set<(patch: Partial<Snapshot>) => void>();
  const board = {
    snapshot: { viewer: "old" },
    config: {},
    subscribe: (listener: (patch: Partial<Snapshot>) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setConfig: () => undefined,
    setVisible: vi.fn(),
  } as unknown as Board;
  const app = createApp(board, new Cache(":memory:"), noCi, noRemote());
  const open = () => app.request("/api/events", { headers: { host: "localhost" } }, LOCAL);

  /** Read the stream until `until` shows up or nothing more arrives for a while. */
  async function read(response: Response, until: string): Promise<string> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes(until)) {
      const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 200));
      const chunk = await Promise.race([reader.read(), timeout]);
      if (!chunk || chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    await reader.cancel();
    return text;
  }

  afterEach(() => {
    board.snapshot = { viewer: "old" } as Snapshot;
  });

  it("stops listening when the browser leaves before reading the snapshot", async () => {
    const response = await open();
    await response.body!.cancel();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listeners.size).toBe(0);
  });

  it("sends an update that lands before the snapshot has been read", async () => {
    const response = await open();
    board.snapshot = { viewer: "new" } as Snapshot;
    for (const listener of listeners) listener({ viewer: "new" });
    const text = await read(response, "event: patch");
    expect(text).toContain('event: snapshot\ndata: {"viewer":"old"}');
    expect(text).toContain('event: patch\ndata: {"viewer":"new"}');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listeners.size).toBe(0);
  });

  it("merges the updates for a browser that is not reading, instead of queueing each", async () => {
    const response = await open();
    for (let index = 0; index < 50; index++) for (const listener of listeners) listener({ viewer: `v${index}` });
    const text = await read(response, '"viewer":"v49"');
    // however much the stream buffers before the reader comes, the rest go out as one merged patch
    expect(text.match(/event: patch/g)?.length).toBeLessThanOrEqual(2);
    expect(text).toMatch(/event: patch\ndata: \{"viewer":"v49"\}\n\n$/);
  });

  it("tells the board when the page of a stream is hidden or shown, by the id the snapshot carries", async () => {
    const reader = (await open()).body!.getReader();
    let text = "";
    while (!text.includes("event: snapshot")) text += new TextDecoder().decode((await reader.read()).value);
    const id = /event: snapshot\ndata: [^\n]*\nid: ([\w-]+)/.exec(text)?.[1];
    const report = (body: unknown) =>
      app.request(
        "/api/events/visibility",
        {
          method: "POST",
          headers: { host: "localhost", "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        LOCAL,
      );
    expect((await report({ id, visible: false })).status).toBe(200);
    expect(board.setVisible).toHaveBeenCalledWith(expect.any(Function), false);
    expect((await report({ id: "nope", visible: true })).status).toBe(404);
    expect((await report({ id })).status).toBe(400);
    await reader.cancel();
  });

  it("sends the settings after the snapshot, and again when any page saves them", async () => {
    const response = await open();
    const saved = await app.request(
      "/api/config",
      {
        method: "PUT",
        headers: { host: "localhost", "content-type": "application/json" },
        body: JSON.stringify({ editor: "zed" }),
      },
      LOCAL,
    );
    expect(saved.status).toBe(200);
    const text = await read(response, '"editor":"zed"');
    expect(text).toContain("event: snapshot");
    expect(text).toContain("event: config\ndata: {}"); // the settings as they were when the page connected
    expect(text).toMatch(/event: config\ndata: \{[^\n]*"editor":"zed"/);
  });
});

describe("eventSender", () => {
  /** A writer whose writes finish only when the test says so. */
  function slowWriter() {
    const written: { event: string; data: unknown }[] = [];
    const waiting: (() => void)[] = [];
    const write = (event: { event: string; data: string }) => {
      written.push({ event: event.event, data: JSON.parse(event.data) });
      return new Promise<void>((resolve) => waiting.push(resolve));
    };
    const finish = async () => {
      waiting.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    return { written, write, finish };
  }

  it("holds what comes during a write, patches merged, and sends it once the write is through", async () => {
    const writer = slowWriter();
    const send = eventSender(writer.write);
    send.snapshot({ viewer: "me" } as Snapshot, "id");
    send.patch({ viewer: "a", githubError: "down" });
    send.config({ editor: "zed" } as unknown as Config);
    send.patch({ viewer: "b" });
    send.action(4);
    send.action(5);
    send.config({ editor: "code" } as unknown as Config);
    expect(writer.written).toHaveLength(1); // nothing queues behind the write in progress

    await writer.finish();
    await writer.finish();
    await writer.finish();
    await writer.finish();
    expect(writer.written).toEqual([
      { event: "snapshot", data: { viewer: "me" } },
      { event: "patch", data: { viewer: "b", githubError: "down" } },
      { event: "config", data: { editor: "code" } },
      { event: "action", data: { id: 5 } },
    ]);
    send.patch({ viewer: "c" }); // nothing in progress: straight out
    expect(writer.written.at(-1)).toEqual({ event: "patch", data: { viewer: "c" } });
  });

  it("sends held kinds in the order they first came, so patches cannot hold back the settings", async () => {
    const writer = slowWriter();
    const send = eventSender(writer.write);
    send.snapshot({ viewer: "me" } as Snapshot, "id");
    send.patch({ viewer: "a" });
    send.config({ editor: "zed" } as unknown as Config);
    await writer.finish(); // the patch goes out; the settings wait behind it
    send.patch({ viewer: "b" }); // comes during that write, after the settings
    await writer.finish();
    await writer.finish();
    expect(writer.written.map(({ event }) => event)).toEqual(["snapshot", "patch", "config", "patch"]);
  });
});

describe("release train fetch", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-train-")));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("fetches the clones on the train, so a tag made on GitHub shows", async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
        {
          cwd,
          encoding: "utf8",
        },
      ).trim();
    const seed = path.join(root, "seed");
    git(root, "init", "-q", "-b", "main", seed);
    writeFileSync(path.join(seed, "pyproject.toml"), '[project]\nname = "core"\n');
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "feat: first");
    git(root, "clone", "-q", "--bare", seed, "upstream.git");
    git(root, "clone", "-q", "upstream.git", "core");
    const clone = path.join(root, "core");
    // "GitHub" tags the commit the clone already has
    git(seed, "push", "-q", path.join(root, "upstream.git"), "HEAD:refs/tags/v1.0.0");

    const refreshed: string[] = [];
    const board = {
      snapshot: { local: [{ path: clone, name: "core", origin: "upstream", slug: null, worktrees: [] }], remote: {} },
      config: { hidden: [] },
      run: async (slice: string) => void refreshed.push(slice),
      refreshLocal: async (paths: string[], scope: string) => void refreshed.push(`${scope} ${paths.join(",")}`),
      refreshRemote: async (slugs: string[]) => void refreshed.push(`remote ${slugs.join(",")}`),
    } as unknown as Board;
    const app = createApp(board, new Cache(":memory:"), noCi, noRemote());
    const headers = { host: "127.0.0.1:4317", "content-type": "application/json" };
    const train = async () =>
      (await (await app.request("/api/releases", { headers }, LOCAL)).json()) as { tag: string | null }[];

    const fetchTrain = async () => {
      const response = await app.request(
        "/api/releases/fetch",
        { method: "POST", headers, body: JSON.stringify({ key: clone }) },
        LOCAL,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/x-ndjson");
      return (await response.text())
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    };

    expect((await train()).map((release) => release.tag)).toEqual([null]);
    // how many outcomes to expect, then each one as JSON lines, so the page can show progress
    expect(await fetchTrain()).toEqual([
      { total: 1 },
      { result: { path: clone, name: "core", ok: true, message: "Fetched" } },
    ]);
    expect(refreshed).toEqual([`clone ${clone}`]); // only the clone that was fetched; it has no GitHub repo
    expect((await train()).map((release) => release.tag)).toEqual(["v1.0.0"]);

    // a clone that cannot be fetched is an outcome too, not a refused request
    renameSync(path.join(root, "upstream.git"), path.join(root, "moved.git"));
    expect(await fetchTrain()).toMatchObject([{ total: 1 }, { result: { name: "core", ok: false } }]);
  });
});

describe("release train tag", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-tag-")));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("pushes a plain tag at the commit assessed, only when the repo is ready for it", async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
        { cwd, encoding: "utf8" },
      ).trim();
    const seed = path.join(root, "seed");
    git(root, "init", "-q", "-b", "main", seed);
    writeFileSync(path.join(seed, "pyproject.toml"), '[project]\nname = "core"\n');
    mkdirSync(path.join(seed, ".github", "workflows"), { recursive: true });
    writeFileSync(
      path.join(seed, ".github", "workflows", "ci.yml"),
      "on:\n  push:\n    tags: ['v*']\njobs:\n  x:\n    steps:\n      - uses: softprops/action-gh-release@v3\n",
    );
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "feat: first");
    git(seed, "commit", "-qm", "fix: second", "--allow-empty");
    const upstream = path.join(root, "upstream.git");
    git(root, "clone", "-q", "--bare", seed, upstream);
    git(root, "clone", "-q", "upstream.git", "core");
    const clone = path.join(root, "core");
    const sha = git(clone, "rev-parse", "HEAD");
    // an annotated tag only the clone has, which push.followTags would send along
    git(clone, "config", "push.followTags", "true");
    git(clone, "tag", "-a", "-m", "never pushed", "local-only", "HEAD~1");

    const remote = {
      slug: "o/core",
      url: "https://github.com/o/core",
      isPrivate: false,
      isArchived: false,
      defaultBranch: "main",
      defaultBranchSha: sha,
      defaultBranchChecks: "SUCCESS",
      pulls: [],
      pullCount: 0,
      issues: [],
      issueCount: 0,
    };
    const config = { hidden: [] as string[] };
    const board = {
      snapshot: {
        local: [{ path: clone, name: "core", origin: "upstream", slug: "o/core", worktrees: [] }],
        remote: { "o/core": remote },
      },
      config,
    } as unknown as Board;
    const history = new ActionHistory(":memory:");
    const app = createApp(board, new Cache(":memory:"), noCi, noRemote(), undefined, history);
    const headers = { host: "127.0.0.1:4317", "content-type": "application/json" };
    const tag = (body: Record<string, unknown>) =>
      app.request("/api/releases/tag", { method: "POST", headers, body: JSON.stringify(body) }, LOCAL);
    const train = (await (await app.request("/api/releases", { headers }, LOCAL)).json()) as ReleaseRepo[];
    expect(train.map((release) => [release.state, release.mode, release.nextTag])).toEqual([
      ["ready", "ci-release", "v0.1.0"],
    ]);

    // refused: no workflow runs on it, the commit moved, a name git does not take, not a clone
    const refused = async (body: Record<string, unknown>, status: number) => {
      const response = await tag(body);
      expect(response.status).toBe(status);
      return ((await response.json()) as { error: string }).error;
    };
    expect(await refused({ key: "o/core", sha, tag: "release-1" }, 409)).toContain("No release workflow runs");
    expect(await refused({ key: "o/core", sha: "b".repeat(40), tag: "v0.1.0" }, 409)).toContain("has moved");
    expect(await refused({ key: "o/core", sha, tag: "v0..1" }, 400)).toContain("not a name git takes");
    expect(await refused({ key: "o/core", sha, tag: "local-only" }, 409)).toContain("No release workflow runs");
    expect(await refused({ key: "o/other", sha, tag: "v0.1.0" }, 400)).toContain("not a clone");
    expect(git(upstream, "tag")).toBe("");

    const saved = { id: 42, tag: "v0.1.0", draft: true, sha: "b".repeat(40), url: "", notes: "", assets: [] };
    const draftRead = vi.spyOn(releaseDrafts, "releaseDraftStatus").mockResolvedValue({ tagSha: null, release: saved });
    expect(await refused({ key: "o/core", sha, tag: "v0.1.0" }, 409)).toContain("draft targets a different commit");
    expect(git(upstream, "tag")).toBe("");
    draftRead.mockResolvedValue({ tagSha: null, release: { ...saved, sha } });

    // pushed to origin at the commit assessed, alone, with no tag made in the clone
    expect((await tag({ key: "o/core", sha, tag: "v0.1.0" })).status).toBe(200);
    expect(git(upstream, "rev-parse", "refs/tags/v0.1.0")).toBe(sha);
    expect(git(upstream, "cat-file", "-t", "v0.1.0")).toBe("commit"); // a plain tag, not annotated
    expect(git(upstream, "tag")).toBe("v0.1.0");
    expect(git(clone, "tag")).toBe("local-only");

    // never twice: the tag already on origin is not moved; refusals are not recorded
    expect(await refused({ key: "o/core", sha, tag: "v0.1.0" }, 409)).toContain("already exists on origin");
    const pushes = history.list({ q: "Pushed tag" }).entries;
    expect(pushes.map((entry) => [entry.type, entry.status, entry.target])).toEqual([["git.tag", "ok", "v0.1.0"]]);

    // a hidden repo is not on the train the page shows, so it is not tagged either
    config.hidden = ["o/core"];
    expect(await refused({ key: "o/core", sha, tag: "v0.1.1" }, 400)).toContain("not on the release train");
    config.hidden = [];

    // once fetched, the tag is the clone's too, and nothing is left to release
    git(clone, "tag", "-d", "local-only");
    git(clone, "fetch", "-q", "--tags");
    const after = (await (await app.request("/api/releases", { headers }, LOCAL)).json()) as ReleaseRepo[];
    expect(after.map((release) => [release.state, release.tag])).toEqual([["released", "v0.1.0"]]);
    draftRead.mockRestore();
  });
});

describe("bulk actions", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-bulk-")));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
      { cwd, encoding: "utf8", stdio: "pipe" },
    ).trim();

  function seedRepo() {
    const seed = path.join(root, "seed");
    git(root, "init", "-q", "-b", "main", seed);
    git(seed, "commit", "-qm", "first", "--allow-empty");
    git(root, "clone", "-q", "--bare", seed, "upstream.git");
    git(seed, "remote", "add", "origin", path.join(root, "upstream.git"));
    return seed;
  }

  async function bulkApp(paths: string[]) {
    const config = normaliseConfig({});
    const refresh = vi.fn(async () => undefined);
    const board = {
      snapshot: { local: await gitCommands.readLocalRepos([], paths), remote: {} },
      config,
      refreshLocal: refresh,
    } as unknown as Board;
    const app = createApp(board, new Cache(":memory:"), noCi, noRemote());
    const post = (route: string, body: object) =>
      app.request(
        route,
        {
          method: "POST",
          headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        LOCAL,
      );
    const preview = async (body: object) => {
      const response = await post("/api/git/bulk/preview", body);
      expect(response.status).toBe(200);
      return (await response.json()) as BulkSyncPreview[];
    };
    const run = async (body: object): Promise<BulkEvent[]> => {
      const response = await post("/api/git/bulk", body);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/x-ndjson");
      return (await response.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    };
    return { config, refresh, post, preview, run };
  }

  it("keeps clones of one GitHub repo distinct and fetches only the selected path", async () => {
    const seed = seedRepo();
    const clones = ["one", "two", "outside", "hidden"].map((name) => {
      git(root, "clone", "-q", "upstream.git", name);
      return path.join(root, name);
    });
    const [first, second, outside, hidden] = clones as [string, string, string, string];
    const ghUrl = "https://github.com/org/app.git";
    for (const clone of [first, second]) {
      git(clone, "remote", "set-url", "origin", ghUrl);
      git(clone, "config", `url.${path.join(root, "upstream.git")}.insteadOf`, ghUrl);
    }
    git(second, "fetch", "-q", "--all");
    const staleAt = new Date("2020-01-01T00:00:00Z");
    utimesSync(path.join(second, ".git", "FETCH_HEAD"), staleAt, staleAt);
    const { config, refresh, post, preview, run } = await bulkApp(clones);
    config.groups = [{ name: "Stack", repos: ["org/app", hidden] }];
    config.hidden = [hidden];
    git(seed, "commit", "-qm", "second", "--allow-empty");
    git(seed, "push", "-q", "origin", "main");

    const action = { action: "fetch", group: "Stack" };
    const rows = await preview(action);
    expect(rows.map(({ target, name }) => [target.clone, name])).toEqual([
      [first, "org/app"],
      [second, "org/app"],
    ]);
    expect(rows[1]).toMatchObject({ stale: true, fetchedAt: staleAt.toISOString(), skip: null });
    expect(git(second, "rev-parse", "origin/main")).not.toBe(git(seed, "rev-parse", "HEAD"));
    expect((await post("/api/git/bulk", action)).status).toBe(400);
    expect((await post("/api/git/bulk", { ...action, targets: [] })).status).toBe(400);
    expect((await post("/api/git/bulk", { ...action, targets: [rows[1]?.target, rows[1]?.target] })).status).toBe(400);
    const gone = await post("/api/git/bulk", { ...action, group: "Gone", targets: [rows[1]?.target] });
    expect(gone.status).toBe(400);
    expect(await gone.json()).toEqual({ error: "There is no repository group named Gone" });

    expect(await run({ ...action, targets: [rows[1]?.target] })).toEqual([
      { total: 1 },
      { result: { path: second, clone: second, name: "org/app", ok: true, message: "Fetched" } },
    ]);
    expect(git(second, "rev-parse", "origin/main")).toBe(git(seed, "rev-parse", "HEAD"));
    for (const clone of [first, outside, hidden]) {
      expect(git(clone, "rev-parse", "origin/main")).not.toBe(git(seed, "rev-parse", "HEAD"));
    }
    expect(refresh).toHaveBeenCalledExactlyOnceWith([second], "clone");

    config.groups[0] = { name: "Stack", repos: [outside] };
    expect(await run({ ...action, targets: [rows[0]?.target] })).toEqual([
      { total: 1 },
      {
        result: expect.objectContaining({
          path: first,
          skipped: true,
          message: expect.stringContaining("no longer in this scope"),
        }),
      },
    ]);
    expect(git(first, "rev-parse", "origin/main")).not.toBe(git(seed, "rev-parse", "HEAD"));
  });

  it.each([false, true])(
    "pulls just the selected targets with the idle default selected = %s",
    async (includeDefault) => {
      const seed = seedRepo();
      git(seed, "push", "-q", "origin", "main:topic");
      git(root, "clone", "-q", "upstream.git", "app");
      const clone = path.join(root, "app");
      const topic = path.join(root, "topic tree");
      git(clone, "switch", "-qc", "local-only");
      git(clone, "worktree", "add", "-q", "--track", "-b", "topic", topic, "origin/topic");
      const previous = git(clone, "rev-parse", "main");
      git(seed, "commit", "-qm", "second", "--allow-empty");
      git(seed, "push", "-q", "origin", "main", "main:topic");
      const next = git(seed, "rev-parse", "HEAD");
      const { preview, run } = await bulkApp([clone]);
      const action = { action: "pull" };
      const rows = await preview(action);
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            target: expect.objectContaining({ kind: "worktree", path: clone }),
            skip: "No usable upstream branch",
          }),
          expect.objectContaining({
            target: expect.objectContaining({ kind: "worktree", path: topic }),
            upstream: "origin/topic",
            ahead: 0,
            behind: 0,
            skip: null,
          }),
          expect.objectContaining({
            target: expect.objectContaining({ kind: "default", path: clone }),
            upstream: "origin/main",
            ahead: 0,
            behind: 0,
            skip: null,
          }),
        ]),
      );
      expect(git(clone, "rev-parse", "origin/main")).toBe(previous);
      const topicTarget = rows.find((row) => row.target.path === topic)?.target;
      const idleTarget = rows.find((row) => row.target.kind === "default")?.target;
      const targets = includeDefault ? [topicTarget, idleTarget] : [topicTarget];
      expect(await run({ ...action, targets })).toEqual([
        { total: targets.length },
        { result: expect.objectContaining({ path: topic, clone, ok: true }) },
        ...(includeDefault ? [{ result: expect.objectContaining({ path: clone, ok: true }) }] : []),
      ]);
      expect(git(topic, "rev-parse", "HEAD")).toBe(next);
      expect(git(clone, "rev-parse", "main")).toBe(includeDefault ? next : previous);
      expect(git(clone, "rev-parse", "HEAD")).toBe(previous);
      if (includeDefault) return;

      const defaultRow = (await preview(action)).find((row) => row.target.kind === "default");
      expect(defaultRow?.behind).toBe(1);
      expect(await run({ ...action, targets: [defaultRow?.target] })).toEqual([
        { total: 1 },
        { result: expect.objectContaining({ path: clone, name: "app (main, idle default)", ok: true }) },
      ]);
      expect(git(clone, "rev-parse", "main")).toBe(next);
      expect(git(clone, "rev-parse", "HEAD")).toBe(previous);
    },
  );

  it.each([
    ["fetch", "origin"],
    ["pull", "origin"],
    ["pull", "upstream"],
  ])("skips a selected %s after the %s URL is replaced", async (action, remote) => {
    const seed = seedRepo();
    git(root, "clone", "-q", "upstream.git", "app");
    const clone = path.join(root, "app");
    if (remote === "upstream") {
      git(clone, "remote", "add", "upstream", path.join(root, "upstream.git"));
      git(clone, "fetch", "-q", "upstream");
      git(clone, "branch", "--set-upstream-to=upstream/main", "main");
    }
    const old = git(clone, "rev-parse", "HEAD");
    git(seed, "commit", "-qm", "change from another remote", "--allow-empty");
    git(root, "clone", "-q", "--bare", seed, "replacement.git");
    const { preview, run } = await bulkApp([clone]);
    const [row] = await preview({ action });
    expect(row?.skip).toBeNull();
    git(clone, "remote", "set-url", remote, path.join(root, "replacement.git"));
    expect(await run({ action, targets: [row?.target] })).toEqual([
      { total: 1 },
      {
        result: expect.objectContaining({
          path: clone,
          ok: false,
          skipped: true,
          message: expect.stringMatching(/remote/i),
        }),
      },
    ]);
    expect(git(clone, "rev-parse", `${remote}/main`)).toBe(old);
    expect(git(clone, "rev-parse", "HEAD")).toBe(old);
  });

  it.each(["checkout", "upstream config", "upstream tip", "removed worktree"])(
    "skips a selected pull after a change to the %s",
    async (change) => {
      const seed = seedRepo();
      git(seed, "push", "-q", "origin", "main:topic");
      git(root, "clone", "-q", "upstream.git", "app");
      const clone = path.join(root, "app");
      const topic = path.join(root, "topic");
      git(clone, "worktree", "add", "-q", "--track", "-b", "topic", topic, "origin/topic");
      const action = { action: "pull" };
      const { preview, run } = await bulkApp([clone]);
      const targets = (await preview(action)).map((row) => row.target);
      const head = git(clone, "rev-parse", "HEAD");
      if (change === "checkout") git(topic, "switch", "-qc", "switched");
      if (change === "upstream config") git(topic, "branch", "--set-upstream-to=origin/main", "topic");
      if (change === "removed worktree") git(clone, "worktree", "remove", topic);
      if (change === "upstream tip") {
        git(seed, "commit", "-qm", "second", "--allow-empty");
        git(seed, "push", "-q", "origin", "main:topic");
        git(clone, "fetch", "-q", "origin");
      }
      expect(await run({ ...action, targets })).toEqual([
        { total: 2 },
        { result: expect.objectContaining({ path: clone, ok: true }) },
        {
          result: expect.objectContaining({
            path: topic,
            ok: false,
            skipped: true,
            message: expect.stringMatching(/changed since preview|no longer on|missing/),
          }),
        },
      ]);
      expect(git(clone, "rev-parse", "topic")).toBe(head);
    },
  );

  it("commits in several worktrees, one failure stopping only its own, and refreshes them together at the end", async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
    git(root, "init", "-q", "--bare", "-b", "main", "upstream.git");
    const clones = ["app", "other"].map((name) => {
      git(root, "clone", "-q", "upstream.git", name);
      const clone = path.join(root, name);
      git(clone, "config", "user.name", "t");
      git(clone, "config", "user.email", "t@example.com");
      git(clone, "config", "commit.gpgsign", "false");
      writeFileSync(path.join(clone, `${name}.txt`), "one\n");
      return clone;
    });
    const [app, other] = clones as [string, string];
    const refreshed: string[] = [];
    const board = {
      snapshot: {
        local: clones.map((clone) => ({
          path: clone,
          name: "x",
          origin: "upstream",
          slug: null,
          worktrees: [{ path: clone }],
        })),
        remote: {},
      },
      config: { hidden: [] },
      run: async (slice: string) => void refreshed.push(slice),
      refreshLocal: async (paths: string[], scope: string) => void refreshed.push(`${scope} ${paths.join(",")}`),
      refreshRemote: async (slugs: string[]) => void refreshed.push(`remote ${slugs.join(",")}`),
    } as unknown as Board;
    const history = new ActionHistory(":memory:");
    const server = createApp(board, new Cache(":memory:"), noCi, noRemote(), undefined, history);
    const post = (items: unknown) =>
      server.request(
        "/api/git/commit-many",
        {
          method: "POST",
          headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
          body: JSON.stringify({ items }),
        },
        LOCAL,
      );
    const item = (dir: string, file: string) => ({
      path: dir,
      files: [file],
      message: "first",
      push: true,
      pull: null,
    });

    const lines = async (items: unknown) =>
      (await (await post(items)).text())
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));

    // only a malformed body is refused as a whole
    for (const items of [[], [{ path: app }], ["x"], [{ ...item(app, "app.txt"), push: "yes" }]]) {
      expect((await post(items)).status).toBe(400);
    }
    expect(refreshed).toEqual([]);

    const response = await post([
      item("/etc", "passwd"),
      item(other, "missing.txt"),
      item(app, "app.txt"),
      item(app, "app.txt"),
    ]);
    expect(response.headers.get("content-type")).toContain("application/x-ndjson");
    const outcomes = (await response.text())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const failed = (dir: string, step: string, error: string) => ({
      path: dir,
      commit: null,
      pushed: false,
      pull: null,
      failed: { step, error },
    });
    expect(outcomes).toEqual([
      failed("/etc", "commit", "path is not a worktree on the board"),
      failed(other, "commit", "Not a changed file: missing.txt"),
      { path: app, commit: git(app, "rev-parse", "HEAD"), pushed: true, pull: null, failed: null },
      failed(app, "commit", "This worktree is named twice in the batch"),
    ]);
    expect(git(app, "rev-parse", "@{upstream}")).toBe(git(app, "rev-parse", "HEAD"));
    expect(refreshed).toEqual([`clone ${other},${app}`]);

    writeFileSync(path.join(app, "app.txt"), "two\n");
    const pending = board.snapshot.local[1]?.worktrees[0];
    if (!pending) throw new Error("Missing second worktree");
    const stop = history.subscribe((entry) => {
      if (entry?.path === app) pending.error = "worktree read failed";
    });
    const [committed, refused] = await lines([{ ...item(app, "app.txt"), push: false }, item(other, "other.txt")]);
    stop();
    delete pending.error;
    expect(committed.failed).toBeNull();
    expect(refused).toEqual(failed(other, "commit", "worktree read failed"));

    // a bad sha is that entry's problem; a SHA-256 one is taken and checked against HEAD
    expect(await lines([{ ...item(other, "other.txt"), commit: "HEAD" }])).toEqual([
      failed(other, "commit", "commit must be a full commit sha"),
    ]);

    // a pull request that cannot be asked for fails its own step, after the commit and push
    git(other, "checkout", "-q", "-b", "other-work");
    const [noPull] = await lines([{ ...item(other, "other.txt"), pull: { base: "main", title: "t" } }]);
    expect(noPull).toEqual({
      path: other,
      commit: git(other, "rev-parse", "HEAD"),
      pushed: true,
      pull: null,
      failed: { step: "pull", error: "A pull request needs a repository on GitHub, a base branch and a title" },
    });

    const [sha256] = await lines([{ ...item(other, "other.txt"), commit: "a".repeat(64) }]);
    expect(sha256).toMatchObject({ commit: "a".repeat(64), failed: { step: "commit" } });
    expect(sha256.failed.error).toContain("HEAD moved away");
  });
});

describe("local actions", () => {
  let root: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-actions-")));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("reads commit patches and blobs from a bare clone on the board", async () => {
    git(root, "init", "-q", "-b", "main", "source");
    const source = path.join(root, "source");
    const bare = path.join(root, "bare.git");
    git(source, "config", "user.name", "Test");
    git(source, "config", "user.email", "test@example.com");
    git(source, "config", "commit.gpgsign", "false");
    writeFileSync(path.join(source, "change.md"), "before\n");
    git(source, "add", "change.md");
    git(source, "commit", "-qm", "before");
    writeFileSync(path.join(source, "change.md"), "after\n");
    git(source, "commit", "-qam", "after");
    git(root, "clone", "-q", "--bare", source, bare);

    const cache = new Cache(":memory:");
    const board = new Board(normaliseConfig({ repos: [bare] }), cache, noCi);
    const app = createApp(board, cache, noCi, noRemote());
    await board.run("local");
    expect(board.snapshot.local).toMatchObject([{ path: bare, worktrees: [] }]);
    const params = new URLSearchParams({
      path: bare,
      file: "change.md",
      sha: git(bare, "rev-parse", "HEAD"),
      base: git(bare, "rev-parse", "HEAD^"),
      side: "after",
    });
    const get = (route: string) =>
      app.request(`/api/git/${route}?${params}`, { headers: { host: "localhost" } }, LOCAL);
    const diff = await get("commit-diff");
    expect(diff.status).toBe(200);
    expect(await diff.json()).toMatchObject({ patch: expect.stringContaining("-before\n+after") });
    const blob = await get("blob");
    expect(blob.status).toBe(200);
    expect(await blob.text()).toBe("after\n");
    params.delete("sha");
    expect((await get("blob")).status).toBe(400);
  });

  it("pulls only the branch the board names after a background fetch", async () => {
    git(root, "init", "-q", "--bare", "-b", "main", "upstream.git");
    git(root, "clone", "-q", "upstream.git", "publisher");
    const publisher = path.join(root, "publisher");
    git(publisher, "config", "user.name", "Test");
    git(publisher, "config", "user.email", "test@example.com");
    git(publisher, "config", "commit.gpgsign", "false");
    git(publisher, "commit", "--allow-empty", "-qm", "Initial");
    git(publisher, "push", "-q", "origin", "HEAD:main", "HEAD:topic");
    git(root, "clone", "-q", "upstream.git", "app");
    const clone = path.join(root, "app");
    git(clone, "switch", "-q", "--track", "origin/topic");
    const initial = git(clone, "rev-parse", "HEAD");

    const cache = new Cache(":memory:");
    const board = new Board(normaliseConfig({ repos: [clone] }), cache, noCi);
    const app = createApp(board, cache, noCi, noRemote());
    const current = () => board.snapshot.local[0]?.worktrees[0];
    const pull = (expectedBranch: string) =>
      app.request(
        "/api/git/pull",
        {
          method: "POST",
          headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
          body: JSON.stringify({ path: clone, expectedBranch }),
        },
        LOCAL,
      );

    await board.run("local");
    expect(current()).toMatchObject({ branch: "topic", behind: 0 });
    git(publisher, "commit", "--allow-empty", "-qm", "Incoming");
    git(publisher, "push", "-q", "origin", "HEAD:main", "HEAD:topic");
    const runs = vi.spyOn(gitCommands.Pool.prototype, "run");
    const network = await backgroundFetch(clone)
      .then(() => runs.mock.contexts[0] as gitCommands.Pool)
      .finally(() => runs.mockRestore());
    await board.run("local");
    expect(current()).toMatchObject({ branch: "topic", behind: 1 });
    expect(git(clone, "rev-parse", "HEAD")).toBe(initial);

    const slot = Promise.withResolvers<void>();
    const run = network.run.bind(network);
    const waitForSlot = vi.spyOn(network, "run").mockImplementationOnce(async (job) => {
      await slot.promise;
      return run(job);
    });
    const pending = pull("topic");
    try {
      await vi.waitFor(() => expect(waitForSlot).toHaveBeenCalledOnce());
      git(clone, "switch", "-q", "main");
    } finally {
      slot.resolve();
      waitForSlot.mockRestore();
    }
    const stale = await pending;
    expect(stale.status).toBe(400);
    expect(await stale.json()).toEqual({ error: "The worktree is no longer on topic" });
    expect(git(clone, "rev-parse", "HEAD")).toBe(initial);
    expect(current()).toMatchObject({ branch: "main", behind: 1 });

    git(clone, "switch", "-q", "topic");
    const success = await pull("topic");
    expect(success.status).toBe(200);
    expect(current()).toMatchObject({ branch: "topic", behind: 0 });
    expect(git(clone, "rev-parse", "HEAD")).toBe(git(publisher, "rev-parse", "HEAD"));
    expect(git(clone, "rev-parse", "main")).toBe(initial);
  });

  // a full rescan after each action is what issue 40 removed; this fails if a route goes back to it
  it("refresh only the worktree or clone they touched, never the whole board", async () => {
    git(root, "init", "-q", "--bare", "-b", "main", "upstream.git");
    git(root, "clone", "-q", "upstream.git", "app");
    const clone = path.join(root, "app");
    for (const [key, value] of [
      ["user.name", "t"],
      ["user.email", "t@example.com"],
      ["commit.gpgsign", "false"],
    ]) {
      git(clone, "config", key as string, value as string);
    }
    writeFileSync(path.join(clone, "a.txt"), "one\n");
    git(clone, "add", ".");
    git(clone, "commit", "-qm", "first");
    git(clone, "push", "-q", "-u", "origin", "HEAD:main");

    const refreshed: string[] = [];
    const board = {
      snapshot: {
        local: [{ path: clone, name: "app", origin: "upstream", slug: null, worktrees: [{ path: clone }] }],
        remote: {},
      },
      config: { hidden: [] },
      run: async (slice: string) => void refreshed.push(slice),
      refreshLocal: async (paths: string[], scope: string) => void refreshed.push(`${scope} ${paths.join(",")}`),
      refreshRemote: async (slugs: string[]) => void refreshed.push(`remote ${slugs.join(",")}`),
    } as unknown as Board;
    const app = createApp(board, new Cache(":memory:"), noCi, noRemote());
    const post = async (url: string, body: unknown) => {
      refreshed.length = 0;
      const response = await app.request(
        url,
        {
          method: "POST",
          headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        LOCAL,
      );
      expect(response.status, `${url}: ${await response.clone().text()}`).toBe(200);
      return [...refreshed];
    };

    writeFileSync(path.join(clone, "a.txt"), "two\n");
    expect(await post("/api/git/commit", { path: clone, files: ["a.txt"], message: "second" })).toEqual([
      `worktree ${clone}`,
    ]);
    writeFileSync(path.join(clone, "a.txt"), "three\n");
    expect(await post("/api/git/commit", { path: clone, files: ["a.txt"], message: "third", push: true })).toEqual([
      `clone ${clone}`,
    ]);
    expect(await post("/api/git/push", { path: clone })).toEqual([`clone ${clone}`]);
    expect(await post("/api/git/pull", { path: clone })).toEqual([`clone ${clone}`]);
    expect(await post("/api/git/fetch", { path: clone })).toEqual([`clone ${clone}`]);
    expect(await post("/api/git/switch", { path: clone, branch: "topic", create: true })).toEqual([
      `worktree ${clone}`,
    ]);
    expect(await post("/api/git/worktree", { path: clone, branch: "parallel", startRef: "refs/heads/main" })).toEqual([
      `layout ${clone}`,
    ]);
    expect(git(clone, "symbolic-ref", "HEAD")).toBe("refs/heads/topic");
    expect(git(`${clone}-parallel`, "symbolic-ref", "HEAD")).toBe("refs/heads/parallel");
    const actions = await app.request("/api/actions?type=git.worktree", { headers: { host: "localhost" } }, LOCAL);
    expect(await actions.json()).toMatchObject({
      entries: [{ type: "git.worktree", branch: "parallel", path: `${clone}-parallel`, status: "ok" }],
    });
  });
});

it("acts on a pull request in a clone whose repo was renamed on GitHub", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-renamed-")));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  try {
    const bare = path.join(root, "upstream.git");
    const clone = path.join(root, "app");
    git(root, "init", "-q", "--bare", "-b", "main", bare);
    git(root, "init", "-q", "-b", "main", clone);
    for (const [key, value] of [
      ["user.name", "t"],
      ["user.email", "t@example.com"],
      ["commit.gpgsign", "false"],
    ] as const)
      git(clone, "config", key, value);
    const commit = (text: string) => {
      writeFileSync(path.join(clone, "a.txt"), `${text}\n`);
      git(clone, "add", "a.txt");
      git(clone, "commit", "-qm", text);
      return git(clone, "rev-parse", "HEAD");
    };
    const first = commit("first");
    // the address keeps the old name; git reads the local repo in its place
    git(clone, "remote", "add", "origin", "https://github.com/Old/App.git");
    git(clone, "config", `url.${bare}.insteadOf`, "https://github.com/Old/App.git");
    // #8 is open and changes the same line as #7, which is merged as its one commit
    const open = commit("open");
    git(clone, "push", "-q", "origin", "HEAD:refs/pull/8/head", `${first}:refs/heads/maintenance`);
    git(clone, "reset", "-q", "--hard", first);
    const head = commit("merged");
    git(clone, "push", "-q", "origin", "main", "HEAD:refs/pull/7/head");
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "gh"),
      `#!/bin/sh\n[ "$1" = auth ] && echo token && exit\necho "$@" > "${root}/args"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);

    const refreshLocal = vi.fn(async () => undefined);
    const local = [{ path: clone, name: "app", origin: true, slug: "Old/App", worktrees: [{ path: clone }] }];
    const snapshot = { local, remote: { "old/app": { slug: "New/App" } } };
    const board = { snapshot, config: { hidden: [] }, refreshLocal } as unknown as Board;
    const app = createApp(board, new Cache(":memory:"), noCi, noRemote());
    const post = async (url: string, body: unknown) => {
      const headers = { host: "localhost", "content-type": "application/json" };
      const response = await app.request(url, { method: "POST", headers, body: JSON.stringify(body) }, LOCAL);
      return [response.status, await response.json()];
    };

    const pull = { slug: "New/App", number: 7 };
    expect(await post("/api/git/worktree", { ...pull, path: clone, branch: "pr-7", headSha: head })).toEqual([
      200,
      { path: `${clone}-pr-7` },
    ]);
    expect(git(`${clone}-pr-7`, "rev-parse", "HEAD")).toBe(head);

    expect(await post("/api/pull/checkout", pull)).toEqual([200, { ok: true }]);
    expect(readFileSync(path.join(root, "args"), "utf8").trim()).toBe("pr checkout 7 --repo Old/App");
    expect(refreshLocal).toHaveBeenLastCalledWith([clone], "layout");

    const conflicts = new URLSearchParams({ slug: "New/App", number: "8", base: "main", branch: "open", head: open });
    const listed = await app.request(`/api/pull/conflicts?${conflicts}`, { headers: { host: "localhost" } }, LOCAL);
    expect([listed.status, await listed.json()]).toEqual([200, { files: ["a.txt"], inProgress: false }]);

    const asked = vi.fn();
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      asked(JSON.parse(String(init.body)).variables);
      const commits = {
        totalCount: 1,
        nodes: [{ commit: { oid: head, messageHeadline: "merged" } }],
        pageInfo: { hasNextPage: false, endCursor: null },
      };
      const merged = { state: "MERGED", baseRefName: "main", headRefOid: head, mergeCommit: { oid: head }, commits };
      return Response.json({ data: { repository: { pullRequest: merged } } });
    });
    for (const [kind, target, commits, text] of [
      ["revert", "main", [], "first"],
      ["backport", "maintenance", [head], "merged"],
    ] as const) {
      const request = { ...pull, path: clone, kind, headSha: head, target, branch: `${kind}-7`, commits };
      const [status, plan] = await post("/api/pull/follow-up/preview", request);
      expect([status, plan.changes]).toEqual([200, [expect.objectContaining({ sha: head })]]);
      const confirmed = { ...request, confirmation: plan.confirmation };
      expect(await post("/api/pull/follow-up/prepare", confirmed)).toEqual([
        200,
        expect.objectContaining({ status: "ready", path: `${clone}-${kind}-7` }),
      ]);
      expect(readFileSync(path.join(`${clone}-${kind}-7`, "a.txt"), "utf8")).toBe(`${text}\n`);
    }
    // GitHub still answers to the old name, which the clone's origin is checked against
    expect(asked).toHaveBeenCalledWith({ owner: "Old", name: "App", number: 7, after: null });
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  }
});
