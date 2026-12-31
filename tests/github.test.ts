import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { githubActions, rerunFailedAtHead } from "../src/server/ci.ts";
import { Cache } from "../src/server/config.ts";
import {
  attachmentLocation,
  checkState,
  commitInfo,
  createIssue,
  fetchInbox,
  fetchIssueNotifications,
  graphql,
  inboxPaths,
  issueSearchQuery,
  listBranches,
  listMentions,
  mapRepository,
  pullSearchQuery,
  restDownload,
  restGet,
  restSend,
  searchIssues,
  searchPulls,
  setWriteSpacing,
} from "../src/server/github.ts";
import {
  CommentNotPosted,
  changeAssignees,
  changeLabels,
  closeIssue,
  commentOnIssue,
  EditConflict,
  editIssue,
  linkBranch,
  linkedIssueOf,
  mapIssue,
  mapTimeline,
  reopenIssue,
} from "../src/server/issues.ts";
import {
  commentOnPull,
  deleteMergedBranch,
  deletePullBranch,
  keepBranchReason,
  type MergedHead,
  MergeNotDone,
  mapPull,
  mergeCheckedPull,
  mergePull,
  pullBlob,
  pullChanges,
  pullText,
  reviewersOf,
  reviewPull,
  setPullState,
  turnOnBranchDeletion,
} from "../src/server/pulls.ts";
import { pruneRemoteBranch, remotePruneCandidates } from "../src/server/remotePrune.ts";
import { MAX_TEXT_BYTES } from "../src/shared/files.ts";
import { type IssueFilters, LOGIN_FILTER, type PullFilters, SCOPE_QUALIFIER } from "../src/shared/types.ts";
import { workflowInputProblem } from "../src/shared/workflowDispatch.ts";

// the token normally comes from `gh auth token`
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (_file: string, _args: string[], _options: unknown, done: (e: null, out: string, err: string) => void) =>
    done(null, "test-token\n", ""),
}));

interface Call {
  method: string;
  url: string;
  body: unknown;
  authorization: string | undefined;
}

describe("pruning merged branches on GitHub", () => {
  const sha = "a".repeat(40);
  const newer = "b".repeat(40);
  const merged = {
    number: 42,
    state: "MERGED",
    isCrossRepository: false,
    repository: { id: "REPO" },
    baseRefName: "main",
    headRefOid: sha,
    viewerCanDeleteHeadRef: true,
  };
  const branchNames = [
    "main",
    "feature/done",
    "moved",
    "stack-base",
    "open-head",
    "protected",
    "fork",
    "other-base",
    "missing",
  ];
  const writes: Record<string, unknown>[] = [];

  function stub({ open = false, pushed = false, refused = false, olderMerge = false, pages = [branchNames] } = {}) {
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (!init.body) {
        const page = Number(new URL(url).searchParams.get("page"));
        return Response.json((pages[page - 1] ?? []).map((name) => ({ name })));
      }
      const { query, variables } = JSON.parse(String(init.body));
      if (query.includes("updateRefs")) {
        writes.push(variables);
        return Response.json(
          refused
            ? { data: { updateRefs: null }, errors: [{ message: "Branch tip changed" }] }
            : { data: { updateRefs: { clientMutationId: null } } },
        );
      }
      if (variables.before) expect(variables.before).toBe("older-merge");
      const repository: Record<string, unknown> = {
        id: "REPO",
        isArchived: false,
        viewerPermission: "WRITE",
        defaultBranchRef: { name: "main" },
      };
      for (let index = 0; variables[`branch${index}`]; index += 1) {
        const name = variables[`branch${index}`];
        const tip = name === "moved" || name === "older/done" || pushed ? newer : sha;
        const hasOlderMerge = olderMerge && name === "feature/done" && !variables.before;
        expect(variables[`ref${index}`]).toBe(`refs/heads/${name}`);
        repository[`base${index}`] = { totalCount: name === "stack-base" || open ? 1 : 0 };
        repository[`ref${index}`] =
          name === "missing"
            ? null
            : {
                name,
                prefix: "refs/heads/",
                target: { oid: tip },
                refUpdateRule: name === "protected" ? { pattern: name, allowsDeletions: false } : null,
                openHeads: { totalCount: name === "open-head" || name.startsWith("open/") ? 1 : 0 },
                mergedHeads: {
                  pageInfo: { hasPreviousPage: hasOlderMerge, startCursor: hasOlderMerge ? "older-merge" : null },
                  nodes: [
                    {
                      ...merged,
                      headRefName: name,
                      headRefOid: name === "moved" ? sha : hasOlderMerge ? newer : tip,
                      number: name === "older/done" ? 43 : merged.number,
                      isCrossRepository: name === "fork",
                      baseRefName: name === "other-base" ? "develop" : "main",
                    },
                  ],
                },
              };
      }
      return Response.json({ data: { repository } });
    });
  }

  beforeEach(() => {
    writes.length = 0;
  });
  afterEach(() => vi.unstubAllGlobals());

  it("previews only existing same-repo branches merged at their current tip and unused by open pull requests", async () => {
    stub();
    expect(await remotePruneCandidates(new Cache(":memory:"), "o/r")).toEqual([
      { branch: "feature/done", sha, base: "main", pull: 42 },
    ]);
    expect(writes).toEqual([]);
  });

  it("previews branches beyond the picker limit with the right merge evidence across inspection batches", async () => {
    const pages = Array.from({ length: 10 }, (_, page) =>
      Array.from({ length: 100 }, (_, offset) =>
        page === 0 && offset === 0 ? "feature/done" : `open/${page}-${offset}`,
      ),
    );
    stub({ pages: [...pages, ["older/done"]] });
    const cache = new Cache(":memory:");
    expect(await listBranches(cache, "o/r")).toHaveLength(1000);
    expect(await remotePruneCandidates(cache, "o/r")).toEqual([
      { branch: "feature/done", sha, base: "main", pull: 42 },
      { branch: "older/done", sha: newer, base: "main", pull: 43 },
    ]);
    expect(writes).toEqual([]);
  });

  it("finds an older matching merge in both preview and deletion rechecks", async () => {
    stub({ olderMerge: true });
    const branch = "feature/done";
    expect(await remotePruneCandidates(new Cache(":memory:"), "o/r")).toEqual([
      { branch, sha, base: "main", pull: 42 },
    ]);
    await pruneRemoteBranch("o/r", { branch, sha });
    expect(writes).toEqual([{ repo: "REPO", ref: `refs/heads/${branch}`, before: sha, after: "0".repeat(40) }]);
  });

  it("checks the selected branch again and refuses a new pull request or a changed tip", async () => {
    const selection = { branch: "feature/done", sha };
    stub({ open: true });
    await expect(pruneRemoteBranch("o/r", selection)).rejects.toThrow("1 open pull request targets it");
    stub({ pushed: true });
    await expect(pruneRemoteBranch("o/r", selection)).rejects.toThrow("The branch moved since the preview");
    expect(writes).toEqual([]);
  });

  it("asks GitHub to delete at the selected SHA and reports a concurrent update", async () => {
    stub({ refused: true });
    await expect(pruneRemoteBranch("o/r", { branch: "feature/done", sha })).rejects.toThrow("Branch tip changed");
    expect(writes).toEqual([{ repo: "REPO", ref: "refs/heads/feature/done", before: sha, after: "0".repeat(40) }]);
  });
});

describe("GitHub writes", () => {
  let calls: Call[];
  let answer: { status: number; body: unknown };

  beforeEach(() => {
    calls = [];
    answer = { status: 201, body: {} };
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      calls.push({
        method: init.method ?? "GET",
        url,
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
        authorization: (init.headers as Record<string, string>).Authorization,
      });
      return new Response(JSON.stringify(answer.body), { status: answer.status });
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("reruns only the latest failed workflow for the exact commit", async () => {
    const sha = "a".repeat(40);
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      requests.push(`${init.method ?? "GET"} ${url}`);
      const body =
        init.method === "POST"
          ? {}
          : {
              workflow_runs: [
                { id: 1, workflow_id: 1, head_sha: sha, status: "completed", conclusion: "failure" },
                { id: 2, workflow_id: 1, head_sha: sha, status: "completed", conclusion: "failure" },
                { id: 3, workflow_id: 2, head_sha: sha, status: "completed", conclusion: "success" },
                { id: 4, workflow_id: 3, head_sha: "b".repeat(40), status: "completed", conclusion: "failure" },
              ],
            };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    expect(await rerunFailedAtHead("o/r", sha)).toBe(1);
    expect(requests.filter((request) => request.startsWith("POST"))).toEqual([
      "POST https://api.github.com/repos/o/r/actions/runs/1/rerun-failed-jobs",
    ]);
  });

  it("asks about valid shas only and leaves out commits GitHub does not know", async () => {
    const [known, bare, unknown] = ["a".repeat(40), "c".repeat(40), "b".repeat(40)];
    const pull = { number: 7, title: "Fix", state: "MERGED", isDraft: false };
    answer = {
      status: 200,
      body: {
        data: {
          repository: {
            c0: { oid: known, statusCheckRollup: { state: "FAILURE" }, associatedPullRequests: { nodes: [pull] } },
            c1: { oid: bare, statusCheckRollup: null, associatedPullRequests: { nodes: [] } },
            c2: null,
          },
        },
      },
    };
    expect(await commitInfo("org/app", [known, bare, unknown, 'x") { evil }'])).toEqual({
      [known]: { checks: "FAILURE", pulls: [pull] },
      [bare]: { checks: null, pulls: [] },
    });
    const sent = calls[0]?.body as { query: string; variables: unknown };
    expect(sent.variables).toEqual({ owner: "org", name: "app" });
    expect(sent.query).not.toContain("evil");
  });

  it("reruns and cancels workflow runs through the CI provider", async () => {
    const ci = githubActions(new Cache(":memory:"));
    await ci.rerun("o/r", 42, true);
    await ci.rerun("o/r", 42, false);
    await ci.cancel("o/r", 43);
    await ci.rerunJob("o/r", 65);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://api.github.com/repos/o/r/actions/runs/42/rerun-failed-jobs",
      "POST https://api.github.com/repos/o/r/actions/runs/42/rerun",
      "POST https://api.github.com/repos/o/r/actions/runs/43/cancel",
      "POST https://api.github.com/repos/o/r/actions/jobs/65/rerun",
    ]);
    expect(calls[0]?.authorization).toBe("Bearer test-token");
  });

  it("reads failed commit checks and status links without fetching workflow details", async () => {
    const sha = "b".repeat(40);
    const read = vi.fn(async (url: string) =>
      url.includes("/check-runs?")
        ? Response.json({
            total_count: 3,
            check_runs: [
              {
                name: "Tests",
                status: "completed",
                conclusion: "timed_out",
                details_url: "https://github.com/o/r/actions/runs/2/job/7",
              },
              { name: "Lint", status: "completed", conclusion: "success" },
              { name: "Build", status: "in_progress" },
            ],
          })
        : Response.json({
            total_count: 2,
            statuses: [
              { context: "Coverage", state: "error", target_url: "https://ci.example.org/result" },
              { context: "Deploy", state: "pending" },
            ],
          }),
    );
    vi.stubGlobal("fetch", read);
    expect(await githubActions(new Cache(":memory:")).commitFailures("o/r", sha)).toEqual({
      checks: [
        { name: "Tests", url: "https://github.com/o/r/actions/runs/2/job/7" },
        { name: "Coverage", url: "https://ci.example.org/result" },
      ],
    });
    expect(read.mock.calls.map(([url]) => url).sort()).toEqual([
      `https://api.github.com/repos/o/r/commits/${sha}/check-runs?filter=latest&per_page=100`,
      `https://api.github.com/repos/o/r/commits/${sha}/status?per_page=100`,
    ]);
  });

  it("keeps failures from a paged check list when a later page is unavailable", async () => {
    const sha = "c".repeat(40);
    const pages: number[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("/status?")) return Response.json({ total_count: 0, statuses: [] });
      const page = Number(new URL(url).searchParams.get("page") ?? 1);
      pages.push(page);
      if (page === 3) return Response.json({}, { status: 500 });
      const check_runs = Array.from({ length: 100 }, () => ({ status: "completed", conclusion: "success" }));
      if (page === 2) Object.assign(check_runs[99] ?? {}, { name: "Late matrix job", conclusion: "failure" });
      return Response.json({ total_count: 230, check_runs });
    });
    expect(await githubActions(new Cache(":memory:")).commitFailures("o/r", sha)).toEqual({
      checks: [{ name: "Late matrix job", url: null }],
      warning: "Only some checks could be read.",
    });
    expect(pages).toEqual([1, 2, 3]);
  });

  it("gives a cancellable read its fetch timeout after it acquires a GitHub request slot", async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    const release = Promise.withResolvers<void>();
    const occupied = Promise.withResolvers<void>();
    let active = 0;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.includes("/holding/")) {
        if (++active === 6) occupied.resolve();
        await release.promise;
      }
      init?.signal?.throwIfAborted();
      return Response.json({ ok: true });
    });
    // The six in-flight requests must stay active past the queued read's timeout.
    const slots = Array.from({ length: 6 }, (_, i) => restGet(null, `/holding/${i}`).catch(() => null));
    await occupied.promise;
    const queued = restGet(null, "/queued-health-read", timeout(90_000));
    try {
      await vi.advanceTimersByTimeAsync(31_000);
      release.resolve();
      await expect(queued).resolves.toEqual({ ok: true });
    } finally {
      release.resolve();
      await Promise.all(slots);
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it("lists workflows from all pages for the dispatch picker", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      const page = new URL(url).searchParams.get("page");
      const workflows = (page === "2" ? [3] : [1, 2]).map((id) => ({
        id,
        name: `Workflow ${id}`,
        path: `.github/workflows/${id}.yml`,
        state: "active",
      }));
      return Response.json({ total_count: 3, workflows });
    });
    const ci = githubActions(new Cache(":memory:"), 2);
    expect((await ci.listWorkflows("o/r")).map(({ id }) => id)).toEqual([1, 2, 3]);
  });

  it("reads the registered workflow file on the selected ref and lists its environments", async () => {
    const sha = "a".repeat(40);
    const text = `on:
  workflow_dispatch:
    inputs:
      target:
        type: environment
        required: true
`;
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const { pathname, search } = new URL(url);
      requests.push(pathname + search);
      if (pathname.endsWith("/workflows/42")) {
        return Response.json({ name: "Deploy", state: "active", path: ".github/workflows/deploy.yml" });
      }
      if (pathname.includes("/contents/")) {
        return Response.json({ sha, type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") });
      }
      const names = new URLSearchParams(search).get("page") === "2" ? ["production"] : ["staging", "test"];
      return Response.json({ total_count: 3, environments: names.map((name) => ({ name })) });
    });
    const ci = githubActions(new Cache(":memory:"), 2);
    const plan = await ci.planDispatch("o/r", 42, "refs/tags/test/v1");
    expect(plan).toEqual({
      name: "Deploy",
      sha,
      inputs: [
        {
          name: "target",
          type: "environment",
          required: true,
          description: "",
          defaultValue: null,
          options: ["staging", "test", "production"],
        },
      ],
    });
    expect(workflowInputProblem(plan.inputs, { target: "production" })).toBeNull();
    expect(requests).toEqual([
      "/repos/o/r/actions/workflows/42",
      "/repos/o/r/contents/.github/workflows/deploy.yml?ref=refs%2Ftags%2Ftest%2Fv1",
      "/repos/o/r/environments?per_page=2&page=1",
      "/repos/o/r/environments?per_page=2&page=2",
    ]);
  });

  it("dispatches on the full ref and uses only the run ID GitHub returns", async () => {
    const ci = githubActions(new Cache(":memory:"));
    answer = { status: 200, body: { workflow_run_id: 103 } };
    expect(await ci.dispatch("o/r", 42, "refs/heads/feature/test", { verbose: "false" })).toEqual({ runId: 103 });
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "https://api.github.com/repos/o/r/actions/workflows/42/dispatches",
      body: { ref: "refs/heads/feature/test", inputs: { verbose: "false" }, return_run_details: true },
    });
    vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
    expect(await ci.dispatch("o/r", 42, "refs/tags/v1", {})).toEqual({ runId: null });
  });

  it("reports GitHub's own message when a write is refused", async () => {
    answer = { status: 409, body: { message: "Cannot cancel a workflow run that is completed." } };
    await expect(githubActions(new Cache(":memory:")).cancel("o/r", 1)).rejects.toThrow(
      "Cannot cancel a workflow run that is completed.",
    );
  });

  it("creates an issue", async () => {
    answer = { status: 201, body: { number: 7, html_url: "https://github.com/o/r/issues/7" } };
    const created = await createIssue({
      slug: "o/r",
      title: "Bug",
      body: "It broke",
      labels: ["bug"],
      assignees: ["me"],
    });
    expect(created).toEqual({ number: 7, url: "https://github.com/o/r/issues/7" });
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "https://api.github.com/repos/o/r/issues",
      body: { title: "Bug", body: "It broke", labels: ["bug"], assignees: ["me"] },
    });
  });

  it("comments on, reviews and merges a pull request", async () => {
    await commentOnPull("o/r", 5, "Looks good");
    await reviewPull("o/r", 5, "APPROVE", "");
    await reviewPull("o/r", 5, "REQUEST_CHANGES", "Please rename");
    await mergePull("o/r", 5, "squash", "abc123");
    expect(
      calls.map(({ method, url, body }) => ({ method, url: url.replace("https://api.github.com", ""), body })),
    ).toEqual([
      { method: "POST", url: "/repos/o/r/issues/5/comments", body: { body: "Looks good" } },
      { method: "POST", url: "/repos/o/r/pulls/5/reviews", body: { event: "APPROVE", body: "" } },
      { method: "POST", url: "/repos/o/r/pulls/5/reviews", body: { event: "REQUEST_CHANGES", body: "Please rename" } },
      // whether it is in a stack
      { method: "GET", url: "/repos/o/r/pulls/5", body: undefined },
      { method: "PUT", url: "/repos/o/r/pulls/5/merge", body: { merge_method: "squash", sha: "abc123" } },
    ]);
  });

  describe("a pull request in a GitHub stack (ADR 0034)", () => {
    const UUID = "630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42";
    const pending = { status: "pending", details: { message: "Merge request enqueued.", uuid: UUID } };
    const noWait = async () => undefined;

    /** GitHub with a stack of #10 (merged), #11 and #12; `results` answer the merge, then each read of it. */
    function stacked(...results: { status?: number; body: unknown }[]) {
      const states = { 10: "closed", 11: "open", 12: "open" };
      vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
        const path = url.replace("https://api.github.com", "");
        const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ method: init.method ?? "GET", url: path, body, authorization: undefined });
        if (path.includes("/merge-async")) {
          const result = results.length > 1 ? results.shift() : results[0];
          return new Response(JSON.stringify(result?.body), { status: result?.status ?? 200 });
        }
        const answer = path.endsWith("/stacks/3")
          ? { pull_requests: Object.entries(states).map(([number, state]) => ({ number: Number(number), state })) }
          : {
              head: { sha: "abc" },
              mergeable: true,
              stack: { number: 3, position: 2, size: 3, base: { ref: "main" } },
            };
        return new Response(JSON.stringify(answer), { status: 200 });
      });
    }
    const sent = () => calls.filter((call) => call.method !== "GET");

    it("merges the lowest open one with the asynchronous endpoint, and waits until it is merged", async () => {
      const merged = { status: "merged", details: { message: "Merged.", sha: "def" } };
      stacked({ status: 202, body: pending }, { body: pending }, { body: merged });
      await mergePull("o/r", 11, "squash", "abc", noWait);
      expect(sent()).toMatchObject([
        {
          method: "PUT",
          url: "/repos/o/r/pulls/11/merge-async",
          body: { merge_method: "squash", merge_action: "direct_merge", sha: "abc" },
        },
      ]);
      expect(calls.filter((call) => call.url === `/repos/o/r/pulls/11/merge-async/${UUID}`)).toHaveLength(2);
    });

    it("refuses one above another open one without any write, naming the one to merge first", async () => {
      stacked();
      await expect(mergePull("o/r", 12, "squash", "abc", noWait)).rejects.toThrow("merge #11 first");
      await expect(mergeCheckedPull("o/r", 12, "squash", "abc", noWait)).rejects.toThrow("merge #11 first");
      expect(sent()).toEqual([]);
    });

    it("fails with GitHub's reason, whether it refuses at once or while merging", async () => {
      const failed = (message: string) => ({ status: "failed", details: { message } });
      stacked({ status: 400, body: failed("Pull request is closed.") });
      await expect(mergePull("o/r", 11, "squash", "abc", noWait)).rejects.toThrow("Pull request is closed.");
      stacked({ status: 202, body: pending }, { body: failed("A required check is missing.") });
      await expect(mergePull("o/r", 11, "squash", "abc", noWait)).rejects.toThrow("A required check is missing.");
    });

    it("does not call it merged while GitHub is still merging it or keeps it in a merge queue", async () => {
      stacked({ status: 202, body: pending });
      await expect(mergePull("o/r", 11, "squash", "abc", noWait)).rejects.toThrow(MergeNotDone);
      stacked({ body: { status: "enqueued", details: { message: "Already in the merge queue." } } });
      await expect(mergePull("o/r", 11, "squash", "abc", noWait)).rejects.toThrow(MergeNotDone);
    });

    it("stops waiting after a minute, however slow the reads of the result are", async () => {
      stacked({ status: 202, body: pending });
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const slow = async () => void vi.setSystemTime(Date.now() + 31_000);
        await expect(mergePull("o/r", 11, "squash", "abc", slow)).rejects.toThrow(MergeNotDone);
      } finally {
        vi.useRealTimers();
      }
      expect(calls.filter((call) => call.url.endsWith(UUID))).toHaveLength(2);
    });

    it("waits for the merge already under way when GitHub has one", async () => {
      const exists = { status: "pending", details: { message: "A merge request already exists.", uuid: UUID } };
      stacked({ status: 409, body: exists }, { body: { status: "merged", details: { message: "Merged." } } });
      await mergePull("o/r", 11, "squash", "abc", noWait);
      expect(sent()).toHaveLength(1);
    });

    it("goes on waiting when a read of the result fails", async () => {
      stacked(
        { status: 202, body: pending },
        { status: 502, body: {} },
        { body: { status: "merged", details: { message: "Merged.", sha: "def" } } },
      );
      await mergePull("o/r", 11, "squash", "abc", noWait);
      expect(sent()).toHaveLength(1);
    });
  });

  it("turns on GitHub's deleting of merged branches, and fails when GitHub did not", async () => {
    answer = { status: 200, body: { delete_branch_on_merge: true } };
    await turnOnBranchDeletion("o/r");
    expect(calls[0]).toMatchObject({
      method: "PATCH",
      url: "https://api.github.com/repos/o/r",
      body: { delete_branch_on_merge: true },
    });
    answer = { status: 200, body: { delete_branch_on_merge: false } };
    await expect(turnOnBranchDeletion("o/r")).rejects.toThrow(/did not turn it on/);
  });

  it("sends writes one at a time and spaced, but not reads (ADR 0028)", async () => {
    const SPACING = 150;
    const sent: { what: string; start: number; end: number }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const body = typeof init.body === "string" ? init.body : "";
      const what = `${init.method ?? "GET"} ${url.replace("https://api.github.com", "")}${body.includes("mutation") ? " mutation" : ""}`;
      const call = { what, start: Date.now(), end: 0 };
      sent.push(call);
      await new Promise((resolve) => setTimeout(resolve, 20));
      call.end = Date.now();
      return new Response(JSON.stringify({ data: { viewer: { login: "me" } } }), { status: 200 });
    });
    setWriteSpacing(SPACING);
    try {
      const started = Date.now();
      await Promise.all([
        restSend("PUT", "/repos/o/r/pulls/1/merge", {}),
        restSend("PUT", "/repos/o/r/pulls/2/merge", {}),
        graphql("mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }"),
        restGet(null, "/repos/o/r/pulls/3"),
        graphql("query { viewer { login } }"),
      ]);
      const writes = sent.filter((call) => call.what.startsWith("PUT") || call.what.endsWith("mutation"));
      const reads = sent.filter((call) => !writes.includes(call));
      expect(writes).toHaveLength(3);
      for (const [index, write] of writes.slice(1).entries()) {
        const before = writes[index] as (typeof writes)[number];
        expect(write.start).toBeGreaterThanOrEqual(before.end);
        expect(write.start - before.start).toBeGreaterThanOrEqual(SPACING - 5);
      }
      // reads are not held up behind the writes
      for (const read of reads) expect(read.start - started).toBeLessThan(SPACING);
    } finally {
      setWriteSpacing(0);
    }
  });

  it("asks again whether a pull request conflicts before merging it from its page", async () => {
    const reads = [{ head: { sha: "abc" }, mergeable: null }, { head: { sha: "abc" }, mergeable: true }, {}];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      calls.push({ method: init.method ?? "GET", url, body: undefined, authorization: undefined });
      return new Response(JSON.stringify(init.method === "PUT" ? {} : reads.shift()), { status: 200 });
    });
    const noWait = async () => undefined;
    await mergeCheckedPull("o/r", 6, "merge", "abc", noWait);
    expect(calls.map((call) => `${call.method} ${call.url.replace("https://api.github.com", "")}`)).toEqual([
      "GET /repos/o/r/pulls/6",
      "GET /repos/o/r/pulls/6",
      // whether it is in a stack
      "GET /repos/o/r/pulls/6",
      "PUT /repos/o/r/pulls/6/merge",
    ]);
  });

  it("does not merge a pull request that conflicts or has moved since its page was read", async () => {
    const noWait = async () => undefined;
    answer = { status: 200, body: { head: { sha: "abc" }, mergeable: false } };
    await expect(mergeCheckedPull("o/r", 7, "merge", "abc", noWait)).rejects.toThrow(/conflicts with the base/);
    answer = { status: 200, body: { head: { sha: "def" }, mergeable: true } };
    await expect(mergeCheckedPull("o/r", 8, "merge", "abc", noWait)).rejects.toThrow(/new commits/);
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
  });
});

describe("deleting the branch after a merge", () => {
  const head: MergedHead = {
    merged: true,
    crossRepository: false,
    branch: "fix-it",
    defaultBranch: "main",
    tip: "abc",
    canDelete: true,
    use: { onto: 0, from: 0 },
  };

  it("keeps a branch that is not the merged work alone, or that GitHub would not let go", () => {
    expect(keepBranchReason(head, "abc")).toBeNull();
    expect(keepBranchReason({ ...head, merged: false }, "abc")).toMatch(/not merged/);
    expect(keepBranchReason({ ...head, crossRepository: true }, "abc")).toMatch(/fork/);
    expect(keepBranchReason({ ...head, tip: null }, "abc")).toMatch(/already deleted/);
    expect(keepBranchReason({ ...head, branch: "main" }, "abc")).toMatch(/default branch/);
    expect(keepBranchReason(head, "def")).toMatch(/not merged/);
    expect(keepBranchReason({ ...head, use: { onto: 2, from: 0 } }, "abc")).toBe("2 open pull requests target it");
    expect(keepBranchReason({ ...head, use: { onto: 0, from: 1 } }, "abc")).toBe(
      "1 other open pull request comes from it",
    );
    expect(keepBranchReason({ ...head, canDelete: false }, "abc")).toMatch(/does not let you/);
  });

  /** Variables of the last mutation sent. */
  let deleted: Record<string, unknown> | null;
  /**
   * Answer GraphQL queries with `pull`, and keep what was sent. `onto` counts the open pull
   * requests into the branch, `from` names the head repo of each open one from a branch of that
   * name. `refused` is GitHub's error for the delete, as when the branch moved.
   */
  function stubGraphql(
    pull: Record<string, unknown>,
    { onto = 0, from = [] as string[], deletesOnMerge = false, refused = "" } = {},
  ): string[] {
    const sent: string[] = [];
    deleted = null;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit = {}) => {
      const { query, variables } = JSON.parse(String(init.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      sent.push(query.trim().split(/[\s(]/)[0] ?? "");
      if (/updateRefs|deleteRef/.test(query)) {
        deleted = variables;
        const body = refused ? { data: { updateRefs: null }, errors: [{ message: refused }] } : null;
        if (body) return new Response(JSON.stringify(body), { status: 200 });
      }
      const data = query.includes("updateRefs")
        ? { updateRefs: { clientMutationId: null } }
        : query.includes("deleteRef")
          ? { deleteRef: { clientMutationId: null } }
          : query.includes("baseRefName: $branch")
            ? {
                head: { pullRequests: { totalCount: onto } },
                base: {
                  pullRequests: { nodes: from.map((repo) => ({ headRepository: { nameWithOwner: repo } })) },
                },
              }
            : {
                repository: {
                  id: "REPO",
                  defaultBranchRef: { name: "main" },
                  deleteBranchOnMerge: deletesOnMerge,
                  pullRequest: pull,
                },
              };
      return new Response(JSON.stringify({ data }), { status: 200 });
    });
    return sent;
  }
  const merged = {
    id: "PR",
    state: "MERGED",
    merged: true,
    isCrossRepository: false,
    headRefName: "fix-it",
    viewerCanDeleteHeadRef: true,
    headRef: { id: "REF", target: { oid: "abc" } },
    headRepository: { nameWithOwner: "o/r" },
  };

  afterEach(() => vi.unstubAllGlobals());

  it("deletes the merged branch on GitHub", async () => {
    const sent = stubGraphql(merged);
    expect(await deleteMergedBranch("o/r", 5, "abc")).toBe("deleted the branch fix-it");
    expect(sent.at(-1)).toBe("mutation");
    // only while it is still at the merged head
    expect(deleted).toEqual({ repo: "REPO", ref: "refs/heads/fix-it", before: "abc", after: "0".repeat(40) });
  });

  it("keeps a branch GitHub refuses to delete, such as one pushed to since the merge", async () => {
    stubGraphql(merged, { refused: "Expected refs/heads/fix-it to be at abc" });
    expect(await deleteMergedBranch("o/r", 5, "abc")).toBe(
      "kept the branch fix-it: Expected refs/heads/fix-it to be at abc",
    );
  });

  it("keeps a branch other open pull requests use, and says why", async () => {
    let sent = stubGraphql(merged, { onto: 1 });
    expect(await deleteMergedBranch("o/r", 5, "abc")).toBe("kept the branch fix-it: 1 open pull request targets it");
    expect(sent).not.toContain("mutation");
    sent = stubGraphql(merged, { from: ["O/R"] });
    expect(await deleteMergedBranch("o/r", 5, "abc")).toBe(
      "kept the branch fix-it: 1 other open pull request comes from it",
    );
    expect(sent).not.toContain("mutation");
    // a branch of the same name in a fork is another branch
    stubGraphql(merged, { from: ["someone/r"] });
    expect(await deleteMergedBranch("o/r", 5, "abc")).toBe("deleted the branch fix-it");
  });

  it("leaves the branch to GitHub when the repo deletes merged branches itself", async () => {
    const sent = stubGraphql(merged, { deletesOnMerge: true });
    expect(await deleteMergedBranch("o/r", 5, "abc")).toBe("left the branch fix-it to GitHub's automatic delete");
    expect(sent).not.toContain("mutation");
  });

  it("never throws, since the merge is done either way", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 500 }));
    expect(await deleteMergedBranch("o/r", 5, "abc")).toMatch(/^kept the branch/);
  });

  it("does not delete a branch from a pull request's page while other open pull requests use it", async () => {
    let sent = stubGraphql(merged, { onto: 2 });
    await expect(deletePullBranch("o/r", 5, "fix-it")).rejects.toThrow(
      "fix-it is still in use: 2 open pull requests target it",
    );
    expect(sent).not.toContain("mutation");
    sent = stubGraphql(merged);
    await deletePullBranch("o/r", 5, "fix-it");
    expect(deleted).toEqual({ id: "REF" });
  });
});

describe("linked branches", () => {
  let bodies: { query: string; variables: Record<string, unknown> }[];
  let linked: string[];
  let mutation: unknown;

  beforeEach(() => {
    bodies = [];
    linked = [];
    mutation = { data: { createLinkedBranch: { linkedBranch: { id: "LB1" } } } };
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit = {}) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      const answer = body.query.includes("createLinkedBranch")
        ? mutation
        : {
            data: {
              repository: {
                id: "R1",
                issue: { id: "I12", linkedBranches: { nodes: linked.map((name) => ({ ref: { name } })) } },
              },
            },
          };
      return new Response(JSON.stringify(answer), { status: 200 });
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("links a branch to the issue at the commit it starts from", async () => {
    await linkBranch("o/r", 12, "12-crash", "a".repeat(40));
    expect(bodies[0]?.variables).toEqual({ owner: "o", name: "r", number: 12 });
    expect(bodies[1]?.variables).toEqual({ issueId: "I12", repositoryId: "R1", oid: "a".repeat(40), name: "12-crash" });
  });

  it("reports a link GitHub refused, even when it answers with data", async () => {
    mutation = { data: { createLinkedBranch: null }, errors: [{ message: "Name already exists" }] };
    await expect(linkBranch("o/r", 12, "12-crash", "a".repeat(40))).rejects.toThrow("Name already exists");
  });

  it("finds the issue of a branch only when its number starts the name and the issue lists it", async () => {
    linked = ["12-crash"];
    expect(await linkedIssueOf("o/r", "12-crash")).toBe(12);
    expect(await linkedIssueOf("o/r", "12-other")).toBeNull();
    const asked = bodies.length;
    expect(await linkedIssueOf("o/r", "feature/12-crash")).toBeNull();
    expect(await linkedIssueOf("o/r", "0-zero")).toBeNull();
    // no number, no question to GitHub
    expect(bodies.length).toBe(asked);
  });
});

describe("issue writes", () => {
  let calls: { method: string; url: string; body: unknown }[];
  let answer: unknown;

  beforeEach(() => {
    calls = [];
    answer = {};
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      calls.push({
        method: init.method ?? "GET",
        url: url.replace("https://api.github.com", ""),
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return new Response(JSON.stringify(answer), { status: 200 });
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("comments, closes with a reason and reopens, changing the state before posting a comment", async () => {
    await commentOnIssue("o/r", 3, "Seen");
    await closeIssue("o/r", 3, "not_planned", "Won't fix");
    await closeIssue("o/r", 3, "completed", "  ");
    await reopenIssue("o/r", 3);
    await reopenIssue("o/r", 3, "Back");
    expect(calls).toEqual([
      { method: "POST", url: "/repos/o/r/issues/3/comments", body: { body: "Seen" } },
      { method: "PATCH", url: "/repos/o/r/issues/3", body: { state: "closed", state_reason: "not_planned" } },
      { method: "POST", url: "/repos/o/r/issues/3/comments", body: { body: "Won't fix" } },
      { method: "PATCH", url: "/repos/o/r/issues/3", body: { state: "closed", state_reason: "completed" } },
      { method: "PATCH", url: "/repos/o/r/issues/3", body: { state: "open" } },
      { method: "PATCH", url: "/repos/o/r/issues/3", body: { state: "open" } },
      { method: "POST", url: "/repos/o/r/issues/3/comments", body: { body: "Back" } },
    ]);
  });

  it("posts no comment when the state change fails, and says the issue is closed when only the comment fails", async () => {
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      calls.push({ method: init.method ?? "GET", url: url.replace("https://api.github.com", ""), body: undefined });
      const failing = url.includes("/issues/4") ? init.method === "PATCH" : url.endsWith("/comments");
      return failing
        ? new Response(JSON.stringify({ message: "Server Error" }), { status: 500 })
        : new Response("{}", { status: 200 });
    });
    await expect(closeIssue("o/r", 4, "completed", "Done")).rejects.toThrow("Server Error");
    expect(calls.map((call) => call.method)).toEqual(["PATCH"]);

    calls = [];
    const failed = closeIssue("o/r", 5, "completed", "Done");
    await expect(failed).rejects.toBeInstanceOf(CommentNotPosted);
    await expect(failed).rejects.toThrow(/^Closed #5, but the comment was not posted: .*Server Error/);
    // a retry closes again, which GitHub takes for an issue already closed, and posts the comment once
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "PATCH /repos/o/r/issues/5",
      "POST /repos/o/r/issues/5/comments",
    ]);
  });

  it("closes a pull request before posting its comment, and posts none without text", async () => {
    await setPullState("o/r", 7, "closed", "Superseded by #8");
    await setPullState("o/r", 7, "open");
    expect(calls).toEqual([
      { method: "PATCH", url: "/repos/o/r/pulls/7", body: { state: "closed" } },
      { method: "POST", url: "/repos/o/r/issues/7/comments", body: { body: "Superseded by #8" } },
      { method: "PATCH", url: "/repos/o/r/pulls/7", body: { state: "open" } },
    ]);
  });

  it("sends only the labels and assignees that changed", async () => {
    await changeLabels("o/r", 3, ["bug"], ["needs triage", "wontfix"]);
    await changeAssignees("o/r", 3, ["ann"], ["bob"]);
    await changeLabels("o/r", 3, [], []);
    await changeAssignees("o/r", 3, [], []);
    expect(calls).toEqual([
      { method: "POST", url: "/repos/o/r/issues/3/labels", body: { labels: ["bug"] } },
      { method: "DELETE", url: "/repos/o/r/issues/3/labels/needs%20triage", body: undefined },
      { method: "DELETE", url: "/repos/o/r/issues/3/labels/wontfix", body: undefined },
      { method: "POST", url: "/repos/o/r/issues/3/assignees", body: { assignees: ["ann"] } },
      { method: "DELETE", url: "/repos/o/r/issues/3/assignees", body: { assignees: ["bob"] } },
    ]);
  });

  it("edits the title or description only when GitHub still has the text the page showed", async () => {
    answer = { title: "Old", body: null };
    await editIssue("o/r", 3, "title", "New", "Old");
    await editIssue("o/r", 3, "body", "Written", "");
    expect(calls.filter((call) => call.method === "PATCH")).toEqual([
      { method: "PATCH", url: "/repos/o/r/issues/3", body: { title: "New" } },
      { method: "PATCH", url: "/repos/o/r/issues/3", body: { body: "Written" } },
    ]);

    calls = [];
    answer = { title: "Renamed elsewhere", body: "line\r\nnext" };
    await expect(editIssue("o/r", 3, "title", "Mine", "Old")).rejects.toBeInstanceOf(EditConflict);
    await editIssue("o/r", 3, "body", "Mine", "line\nnext");
    expect(calls.map((call) => call.method)).toEqual(["GET", "GET", "PATCH"]);
  });
});

describe("mapIssue", () => {
  const link = (type: string, number: number, slug = "o/r") => ({
    __typename: type,
    number,
    title: `Item ${number}`,
    url: `https://github.com/${slug}/${type === "Issue" ? "issues" : "pull"}/${number}`,
    state: "OPEN",
    repository: { nameWithOwner: slug },
  });
  const repository = (permission: string, locked = false) => ({
    viewerPermission: permission,
    issueOrPullRequest: {
      __typename: "Issue",
      number: 3,
      title: "Crash",
      url: "https://github.com/o/r/issues/3",
      body: null,
      state: "CLOSED",
      stateReason: "COMPLETED",
      locked,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-02T00:00:00Z",
      viewerCanUpdate: false,
      viewerCanClose: false,
      viewerCanReopen: true,
      author: null,
      labels: { nodes: [{ name: "bug", color: "d73a4a" }] },
      assignees: { nodes: [{ login: "ann" }] },
      closedByPullRequestsReferences: { nodes: [link("PullRequest", 9)] },
      // the second branch was deleted after it was linked
      linkedBranches: { nodes: [{ ref: { name: "3-crash" } }, { ref: null }] },
      comments: { totalCount: 41 },
      tail: { nodes: [] },
      head: {
        totalCount: 7,
        nodes: [
          { __typename: "IssueComment", author: { login: "bob" }, body: "Seen", createdAt: "t1", url: "c1" },
          {
            __typename: "LabeledEvent",
            actor: { login: "ann" },
            createdAt: "t2",
            label: { name: "bug", color: "d73a4a" },
          },
          { __typename: "AssignedEvent", actor: { login: "ann" }, createdAt: "t3", assignee: { login: "ann" } },
          {
            __typename: "CrossReferencedEvent",
            actor: null,
            createdAt: "t4",
            willCloseTarget: true,
            source: link("PullRequest", 9),
          },
          {
            __typename: "CrossReferencedEvent",
            actor: { login: "x" },
            createdAt: "t5",
            willCloseTarget: false,
            source: {},
          },
          {
            __typename: "ClosedEvent",
            actor: { login: "ann" },
            createdAt: "t6",
            stateReason: "COMPLETED",
            closer: link("PullRequest", 9),
          },
          { __typename: "ReopenedEvent", actor: { login: "bob" }, createdAt: "t7" },
        ],
      },
    },
  });

  it("maps the issue, its timeline and linked pull requests, dropping references it cannot see", () => {
    const issue = mapIssue("o/r", repository("READ"));
    expect(issue).toMatchObject({ number: 3, body: "", state: "CLOSED", author: null, labels: [{ name: "bug" }] });
    expect(issue.assignees).toEqual(["ann"]);
    expect(issue.timelineGap).toBeNull();
    // the total from GitHub, not the comments that happen to be in the timeline read
    expect(issue.commentCount).toBe(41);
    expect(issue.timeline.map((event) => event.kind)).toEqual([
      "comment",
      "labeled",
      "assigned",
      "referenced",
      "closed",
      "reopened",
    ]);
    expect(issue.timeline[0]).toEqual({ kind: "comment", actor: "bob", createdAt: "t1", body: "Seen", url: "c1" });
    expect(issue.timeline[3]).toMatchObject({ willClose: true, source: { kind: "pull", slug: "o/r", number: 9 } });
    expect(issue.linkedPulls).toEqual([
      { kind: "pull", slug: "o/r", number: 9, title: "Item 9", url: "https://github.com/o/r/pull/9", state: "OPEN" },
    ]);
    expect(issue.linkedBranches).toEqual(["3-crash"]);
  });

  it("joins the first and newest timeline items, dropping their overlap or counting the gap", () => {
    const comments = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, index) => ({
        __typename: "IssueComment",
        author: { login: "a" },
        body: String(from + index),
        createdAt: "t",
        url: `c${from + index}`,
      }));
    const bodies = (result: ReturnType<typeof mapTimeline>) =>
      result.timeline.map((event) => (event.kind === "comment" ? event.body : event.kind));

    // 12 items: the first 10 and the last 9 overlap in 7
    const short = mapTimeline({ totalCount: 12, nodes: comments(0, 10) }, { nodes: comments(3, 12) });
    expect(bodies(short)).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11"]);
    expect(short.timelineGap).toBeNull();

    // 200 items: the first 10, then 100 not read, then the last 90
    const long = mapTimeline({ totalCount: 200, nodes: comments(0, 10) }, { nodes: comments(110, 200) });
    expect(long.timeline).toHaveLength(100);
    expect(bodies(long).slice(9, 11)).toEqual(["9", "110"]);
    expect(long.timelineGap).toEqual({ after: 10, count: 100 });

    expect(mapTimeline(undefined, undefined)).toEqual({ timeline: [], timelineGap: null });
  });

  it("says what the viewer may do from GitHub's permissions", () => {
    expect(mapIssue("o/r", repository("READ")).can).toEqual({
      comment: true,
      edit: false,
      close: false,
      reopen: true,
      label: false,
      assign: false,
    });
    expect(mapIssue("o/r", repository("READ", true)).can.comment).toBe(false);
    expect(mapIssue("o/r", repository("TRIAGE", true)).can).toMatchObject({
      comment: false,
      label: true,
      assign: true,
    });
    expect(mapIssue("o/r", repository("WRITE", true)).can.comment).toBe(true);
  });

  it("gives no permission GitHub did not plainly grant", () => {
    const odd = repository("READ");
    const issue: Record<string, unknown> = {
      ...odd.issueOrPullRequest,
      viewerCanUpdate: "true",
      viewerCanClose: 1,
      viewerCanReopen: undefined,
    };
    delete issue.locked;
    const can = mapIssue("o/r", { viewerPermission: undefined, issueOrPullRequest: issue }).can;
    expect(can).toEqual({ comment: false, edit: false, close: false, reopen: false, label: false, assign: false });
    // a write permission still comments whatever the lock says
    expect(mapIssue("o/r", { viewerPermission: "WRITE", issueOrPullRequest: issue }).can.comment).toBe(true);
  });
});

describe("checkState", () => {
  it("passes the states GitHub documents, and never reads an unknown one as passing", () => {
    expect(checkState("SUCCESS")).toBe("SUCCESS");
    expect(checkState("FAILURE")).toBe("FAILURE");
    expect(checkState(null)).toBeNull();
    expect(checkState(undefined)).toBeNull();
    expect(checkState("NEUTRAL")).toBe("PENDING");
    expect(checkState("success")).toBe("PENDING");
    expect(checkState(true)).toBe("PENDING");
  });

  it("is applied to the default branch of a repo", () => {
    const node = {
      nameWithOwner: "o/r",
      url: "https://github.com/o/r",
      defaultBranchRef: { name: "main", target: { statusCheckRollup: { state: "SOMETHING_NEW" } } },
    };
    expect(mapRepository(node).defaultBranchChecks).toBe("PENDING");
  });
});

describe("attachmentLocation", () => {
  const upload = "https://github.com/user-attachments/assets/0a1b2c3d-0000-4000-8000-00000000abcd";
  afterEach(() => vi.unstubAllGlobals());

  it("returns the signed address GitHub forwards the token to, without following it", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      seen.push({ url, init });
      return new Response(null, { status: 302, headers: { location: "https://storage.example/signed?x=1" } });
    });
    expect(await attachmentLocation(upload)).toBe("https://storage.example/signed?x=1");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(upload);
    expect(seen[0]?.init.redirect).toBe("manual");
    expect((seen[0]?.init.headers as Record<string, string>).Authorization).toBe("Bearer test-token");
  });

  it("says why a request that got no answer failed, not only 'fetch failed'", async () => {
    const lookup = Object.assign(new Error("getaddrinfo ENOTFOUND github.com"), { code: "ENOTFOUND" });
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed", { cause: lookup });
    });
    await expect(attachmentLocation(upload)).rejects.toThrow("fetch failed: getaddrinfo ENOTFOUND github.com");
    // refused on every address: an AggregateError without a message, only a code
    const refused = Object.assign(new AggregateError([], ""), { code: "ECONNREFUSED" });
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed", { cause: refused });
    });
    await expect(attachmentLocation(upload)).rejects.toThrow("fetch failed: ECONNREFUSED");
    // a timeout already says what happened and keeps its name
    vi.stubGlobal("fetch", async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    await expect(attachmentLocation(upload)).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("is null when GitHub does not forward", async () => {
    vi.stubGlobal("fetch", async () => new Response("Not Found", { status: 404 }));
    expect(await attachmentLocation(upload)).toBeNull();
  });

  it("never sends the token to any other address", async () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    for (const url of [
      "https://evil.example/user-attachments/assets/0a1b2c3d",
      "https://github.com.evil.example/user-attachments/assets/0a1b2c3d",
      "https://github.com/user-attachments/assets/0a1b2c3d/../../../settings",
      "https://github.com/user-attachments/assets/0a1b2c3d?next=x",
      "http://github.com/user-attachments/assets/0a1b2c3d",
      "https://api.github.com/user",
    ]) {
      await expect(attachmentLocation(url)).rejects.toThrow("Not the address of a GitHub upload");
    }
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe("pullBlob", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads the pull request again when the caller has seen a newer head", async () => {
    let head = "1".repeat(40);
    const refs: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith("/pulls/5")) return Response.json({ base: { sha: "b".repeat(40) }, head: { sha: head } });
      if (pathname.includes("/compare/")) return Response.json({ merge_base_commit: { sha: "m".repeat(40) } });
      refs.push(searchParams.get("ref") ?? "");
      return new Response(`bytes at ${searchParams.get("ref")}`);
    });
    const first = await pullBlob("org/blob-head", 5, "a.png", null, "after", head);
    expect(first.toString()).toBe(`bytes at ${"1".repeat(40)}`);
    // the author pushes; within a minute the page asks for the new head
    head = "2".repeat(40);
    const second = await pullBlob("org/blob-head", 5, "a.png", null, "after", head);
    expect(second.toString()).toBe(`bytes at ${"2".repeat(40)}`);
    expect(refs).toEqual(["1".repeat(40), "2".repeat(40)]);
  });

  it("refuses a path that would lead a GitHub request elsewhere, before asking GitHub", async () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    await expect(pullBlob("org/repo", 5, "../../../user/a.png", null, "after")).rejects.toThrow("Not a file path");
    await expect(pullBlob("org/repo", 5, "a.png", "docs/./../b.png", "before")).rejects.toThrow("Not a file path");
    expect(fetched).not.toHaveBeenCalled();
  });

  it("reads both sides at the commits of a range, without asking for the merge base", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      asked.push(pathname);
      return new Response(`bytes at ${searchParams.get("ref")}`);
    });
    const range = { before: "a".repeat(40), after: "c".repeat(40) };
    const before = await pullBlob("org/blob-range", 5, "a.png", null, "before", range.after, range);
    expect(before.toString()).toBe(`bytes at ${range.before}`);
    expect(asked.every((path) => path.includes("/contents/"))).toBe(true);
    // a commit with no parent: its after side is still read at that commit, and nothing is before
    const root = { before: null, after: "d".repeat(40) };
    const after = await pullBlob("org/blob-root", 5, "a.png", null, "after", root.after, root);
    expect(after.toString()).toBe(`bytes at ${root.after}`);
    await expect(pullBlob("org/blob-root", 5, "a.png", null, "before", root.after, root)).rejects.toThrow(
      "does not exist before",
    );
  });
});

describe("pullText", () => {
  afterEach(() => vi.unstubAllGlobals());
  const range = { before: "a".repeat(40), after: "c".repeat(40) };
  const answer = (body: string | Uint8Array<ArrayBuffer>) => vi.stubGlobal("fetch", async () => new Response(body));

  it("reads a source file at the head the page shows, also after a push", async () => {
    const shown = "1".repeat(40);
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      asked.push(`${pathname.split("/").slice(4).join("/")} ${searchParams.get("ref") ?? ""}`.trim());
      if (pathname.endsWith("/pulls/5"))
        return Response.json({ base: { sha: "b".repeat(40) }, head: { sha: "2".repeat(40) } });
      if (pathname.includes("/compare/")) return Response.json({ merge_base_commit: { sha: "m".repeat(40) } });
      return new Response("text");
    });
    expect((await pullText("org/text-head", 5, "src/b.ts", "src/a.ts", "after", shown)).toString()).toBe("text");
    await pullText("org/text-head", 5, "src/b.ts", "src/a.ts", "before", shown);
    expect(asked).toContain(`compare/${"b".repeat(40)}...${shown}`);
    expect(asked.filter((each) => each.startsWith("contents/"))).toEqual([
      `contents/src/b.ts ${shown}`,
      `contents/src/a.ts ${"m".repeat(40)}`,
    ]);
  });

  it("refuses a file that is not text or too large, and a path that leads elsewhere", async () => {
    answer(new Uint8Array([80, 75, 0, 4]));
    await expect(pullText("org/text", 5, "a.bin", null, "after", range.after, range)).rejects.toThrow(
      "not a text file",
    );
    answer("x".repeat(MAX_TEXT_BYTES + 1));
    await expect(pullText("org/text", 5, "a.ts", null, "after", range.after, range)).rejects.toThrow(
      "larger than 512 KB",
    );
    answer("x".repeat(MAX_TEXT_BYTES));
    expect(await pullText("org/text", 5, "a.ts", null, "after", range.after, range)).toHaveLength(MAX_TEXT_BYTES);
    await expect(pullText("org/text", 5, "../a.ts", null, "after", range.after, range)).rejects.toThrow(
      "Not a file path",
    );
  });
});

describe("pullChanges", () => {
  afterEach(() => vi.unstubAllGlobals());
  const file = { filename: "src/a.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n a\n+b" };

  it("lists the files of one commit, from its first parent", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      expect(new URL(url).pathname).toBe(`/repos/o/r-commit/commits/${"c".repeat(40)}`);
      return Response.json({
        html_url: "https://github.com/o/r/commit/ccc",
        parents: [{ sha: "p".repeat(40) }, { sha: "q".repeat(40) }],
        files: [file],
      });
    });
    const changes = await pullChanges("o/r-commit", "c".repeat(40), null);
    expect(changes.base).toBe("p".repeat(40));
    expect(changes.truncated).toBe(false);
    expect(changes.files[0]).toMatchObject({ path: "src/a.ts", additions: 1, viewed: "UNVIEWED" });
    expect(changes.files[0]?.url).toMatch(/^https:\/\/github\.com\/o\/r\/commit\/ccc#diff-[0-9a-f]{64}$/);
  });

  it("lists what changed since a commit, and refuses one the branch no longer builds on", async () => {
    let status = "ahead";
    vi.stubGlobal("fetch", async () =>
      Response.json({ status, html_url: "https://github.com/o/r/compare/a...b", files: [file] }),
    );
    const base = "a".repeat(40);
    const head = "b".repeat(40);
    expect((await pullChanges("o/r-since", head, base)).files).toHaveLength(1);
    status = "diverged";
    await expect(pullChanges("o/r-rewritten", head, base)).rejects.toThrow("rewritten");
  });

  it("says when GitHub sent as many files as it sends at most", async () => {
    const files = Array.from({ length: 300 }, (_, i) => ({ ...file, filename: `f${i}.ts` }));
    vi.stubGlobal("fetch", async () => Response.json({ status: "ahead", html_url: "h", files }));
    expect((await pullChanges("o/r-many", "b".repeat(40), "a".repeat(40))).truncated).toBe(true);
  });
});

describe("mapPull", () => {
  const comment = (login: string | null, body: string) => ({
    author: login ? { login } : null,
    body,
    createdAt: "2026-01-02T00:00:00Z",
    url: "c",
  });
  const repository = {
    mergeCommitAllowed: true,
    squashMergeAllowed: true,
    rebaseMergeAllowed: false,
    viewerDefaultMergeMethod: "SQUASH",
    pullRequest: {
      number: 5,
      title: "Add thing",
      url: "https://github.com/o/r/pull/5",
      body: "Why",
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      reviewDecision: "REVIEW_REQUIRED",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-03T00:00:00Z",
      additions: 3,
      deletions: 1,
      changedFiles: 2,
      headRefName: "thing",
      baseRefName: "main",
      headRefOid: "f00",
      viewerDidAuthor: false,
      viewerCanUpdate: true,
      author: { login: "ann" },
      comments: { nodes: [comment("bob", "Nice")] },
      reviews: {
        nodes: [
          {
            author: { login: "bob" },
            state: "CHANGES_REQUESTED",
            body: "Hmm",
            submittedAt: "2026-01-02T12:00:00Z",
            url: "r",
          },
        ],
      },
      reviewThreads: {
        nodes: [
          {
            isResolved: false,
            isOutdated: false,
            path: "src/a.ts",
            line: 12,
            diffSide: "RIGHT",
            comments: { nodes: [comment("bob", "Typo")] },
          },
          {
            isResolved: true,
            isOutdated: true,
            path: "src/a.ts",
            line: 3,
            diffSide: "LEFT",
            comments: { nodes: [comment(null, "Old")] },
          },
        ],
      },
      submittedReviews: {
        nodes: [
          { author: { login: "me" }, commit: { oid: "ab0" } },
          { author: { login: "me" }, commit: { oid: "ab1" } },
          { author: { login: "bob" }, commit: { oid: "ab2" } },
        ],
      },
      forcePushes: {
        nodes: [
          {
            createdAt: "2026-01-02T06:00:00Z",
            actor: { login: "ann" },
            beforeCommit: null,
            afterCommit: { oid: "bbb222" },
          },
        ],
      },
      commitList: {
        totalCount: 2,
        nodes: [
          {
            commit: {
              oid: "aaa111",
              messageHeadline: "First",
              committedDate: "2026-01-01T00:00:00Z",
              authors: { nodes: [{ name: "Ann A", user: { login: "ann" } }] },
              statusCheckRollup: null,
            },
          },
          {
            commit: {
              oid: "bbb222",
              messageHeadline: "Second",
              committedDate: "2026-01-02T00:00:00Z",
              authors: { nodes: [{ name: "Bot", user: null }] },
              statusCheckRollup: { state: "SUCCESS" },
            },
          },
        ],
      },
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                state: "FAILURE",
                contexts: {
                  totalCount: 101,
                  nodes: [
                    {
                      __typename: "CheckRun",
                      name: "test",
                      status: "COMPLETED",
                      conclusion: "FAILURE",
                      detailsUrl: "d1",
                    },
                    { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: null, detailsUrl: "d2" },
                    { __typename: "StatusContext", context: "deploy/preview", state: "SUCCESS", targetUrl: "d3" },
                    { __typename: "StatusContext", context: "license", state: "PENDING", targetUrl: null },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };
  const files = [
    { filename: "src/a.ts", status: "modified", additions: 2, deletions: 1, patch: "@@ -1 +1,2 @@\n-a\n+b\n+c" },
    { filename: "logo.png", previous_filename: "old.png", status: "renamed", additions: 0, deletions: 0 },
  ];

  it("maps a pull request with its checks, conversation and files", () => {
    const pull = mapPull("o/r", repository, files);
    expect(pull).toMatchObject({
      slug: "o/r",
      number: 5,
      author: "ann",
      viewerIsAuthor: false,
      can: { edit: true, close: false, reopen: false, deleteBranch: false, push: false, triage: false },
      headRef: "thing",
      baseRef: "main",
      crossRepository: false,
      deleteBranchOnMerge: false,
      headSha: "f00",
      mergeable: "MERGEABLE",
      checks: "FAILURE",
      checkCount: 101,
      mergeMethods: ["squash", "merge"],
    });
    expect(pull.checkRuns).toEqual([
      { name: "test", status: "completed", conclusion: "failure", url: "d1" },
      { name: "lint", status: "in_progress", conclusion: null, url: "d2" },
      { name: "deploy/preview", status: "completed", conclusion: "success", url: "d3" },
      { name: "license", status: "in_progress", conclusion: null, url: null },
    ]);
    expect(pull.reviews[0]).toMatchObject({
      author: "bob",
      state: "CHANGES_REQUESTED",
      createdAt: "2026-01-02T12:00:00Z",
    });
    // an outdated thread no longer has a line in the current diff
    expect(pull.threads.map((thread) => [thread.line, thread.side, thread.isResolved])).toEqual([
      [12, "RIGHT", false],
      [null, "LEFT", true],
    ]);
    // only the viewer's own reviews count, the newest of them
    expect(mapPull("o/r", repository, files, new Map(), "me").reviewedSha).toBe("ab1");
    expect(mapPull("o/r", repository, files, new Map(), "cy").reviewedSha).toBeNull();
    expect(pull.reviewedSha).toBeNull();
    // a commit pushed over may be gone from GitHub
    expect(pull.forcePushes).toEqual([{ at: "2026-01-02T06:00:00Z", by: "ann", before: null, after: "bbb222" }]);
    // a commit's author is the GitHub login, else the git name
    expect(pull.commitCount).toBe(2);
    expect(pull.commits).toEqual([
      {
        sha: "aaa111",
        subject: "First",
        author: "ann",
        date: "2026-01-01T00:00:00Z",
        url: "https://github.com/o/r/pull/5/commits/aaa111",
        checks: null,
      },
      {
        sha: "bbb222",
        subject: "Second",
        author: "Bot",
        date: "2026-01-02T00:00:00Z",
        url: "https://github.com/o/r/pull/5/commits/bbb222",
        checks: "SUCCESS",
      },
    ]);
    expect(pull.files[0]).toMatchObject({ path: "src/a.ts", patch: "@@ -1 +1,2 @@\n-a\n+b\n+c" });
    expect(pull.files[1]).toMatchObject({ path: "logo.png", from: "old.png", patch: null });
    expect(pull.files[0]?.url).toMatch(/^https:\/\/github\.com\/o\/r\/pull\/5\/files#diff-[0-9a-f]{64}$/);
    expect(pull.files[0]?.url).not.toBe(pull.files[1]?.url);
  });

  it("tolerates a pull request without checks", () => {
    const bare = {
      ...repository,
      pullRequest: { ...repository.pullRequest, commits: { nodes: [{ commit: { statusCheckRollup: null } }] } },
    };
    expect(mapPull("o/r", bare, [])).toMatchObject({ checks: null, checkRuns: [], files: [] });
    const noCommits = { ...repository, pullRequest: { ...repository.pullRequest, commitList: undefined } };
    expect(mapPull("o/r", noCommits, [])).toMatchObject({ commits: [], commitCount: 0 });
  });

  it("offers no merge method and no mergeable state GitHub did not plainly give", () => {
    const odd = {
      ...repository,
      mergeCommitAllowed: "true",
      squashMergeAllowed: 1,
      rebaseMergeAllowed: true,
      pullRequest: {
        ...repository.pullRequest,
        mergeable: "YES",
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "SOMETHING_NEW", contexts: { nodes: [] } } } }] },
      },
    };
    expect(mapPull("o/r", odd, [])).toMatchObject({
      mergeMethods: ["rebase"],
      mergeable: "UNKNOWN",
      checks: "PENDING",
    });
    const missing = { ...repository, pullRequest: { ...repository.pullRequest, mergeable: undefined } };
    expect(mapPull("o/r", missing, []).mergeable).toBe("UNKNOWN");
    // only a plain yes lets the viewer edit the title and description
    const vague = { ...repository, pullRequest: { ...repository.pullRequest, viewerCanUpdate: "true" } };
    expect(mapPull("o/r", vague, []).can.edit).toBe(false);
  });

  it("maps what the viewer may do, auto-merge, the side panel and each file's viewed state", () => {
    const full = {
      ...repository,
      viewerPermission: "WRITE",
      autoMergeAllowed: true,
      pullRequest: {
        ...repository.pullRequest,
        state: "MERGED",
        viewerCanClose: true,
        viewerCanReopen: "yes",
        viewerCanDeleteHeadRef: true,
        headRef: { id: "REF_1" },
        autoMergeRequest: { mergeMethod: "SQUASH", enabledBy: { login: "cy" } },
        labels: { nodes: [{ name: "bug", color: "d73a4a" }] },
        assignees: { nodes: [{ login: "ann" }] },
        closingIssuesReferences: {
          nodes: [{ number: 3, title: "Broken", url: "u3", state: "OPEN", repository: { nameWithOwner: "o/r" } }],
        },
      },
    };
    const pull = mapPull(
      "o/r",
      full,
      files,
      new Map([
        ["src/a.ts", "VIEWED"],
        ["logo.png", "MAYBE"],
      ]),
    );
    expect(pull.can).toEqual({ edit: true, close: true, reopen: false, deleteBranch: true, push: true, triage: true });
    expect(pull.autoMergeAllowed).toBe(true);
    expect(pull.autoMerge).toEqual({ method: "squash", by: "cy" });
    expect(pull.labels).toEqual([{ name: "bug", color: "d73a4a" }]);
    expect(pull.assignees).toEqual(["ann"]);
    expect(pull.closingIssues).toEqual([
      { kind: "issue", slug: "o/r", number: 3, title: "Broken", url: "u3", state: "OPEN" },
    ]);
    expect(pull.files.map((file) => file.viewed)).toEqual(["VIEWED", "UNVIEWED"]);
    // an open pull request's branch is not offered for deletion, and a read-only viewer cannot triage or push
    const open = { ...full, viewerPermission: "READ", pullRequest: { ...full.pullRequest, state: "OPEN" } };
    expect(mapPull("o/r", open, []).can).toMatchObject({ deleteBranch: false, push: false, triage: false });
  });
});

describe("reviewersOf", () => {
  it("lists each reviewer's latest verdict, with pending requests taking its place, and leaves out the author", () => {
    const pull = {
      author: { login: "ann" },
      latestReviews: {
        nodes: [
          { author: { login: "bob" }, state: "APPROVED" },
          { author: { login: "cy" }, state: "CHANGES_REQUESTED" },
          { author: { login: "ann" }, state: "COMMENTED" },
          { author: { login: "dee" }, state: "PENDING" },
          { author: null, state: "APPROVED" },
        ],
      },
      reviewRequests: {
        nodes: [
          { requestedReviewer: { __typename: "User", login: "cy" } },
          { requestedReviewer: { __typename: "Team", name: "core" } },
          { requestedReviewer: null },
        ],
      },
    };
    expect(reviewersOf(pull)).toEqual([
      { name: "bob", team: false, state: "APPROVED" },
      { name: "cy", team: false, state: "REQUESTED" },
      { name: "core", team: true, state: "REQUESTED" },
    ]);
    expect(reviewersOf({})).toEqual([]);
    // a team named as a user is another reviewer
    const namesake = {
      latestReviews: { nodes: [{ author: { login: "infra" }, state: "APPROVED" }] },
      reviewRequests: { nodes: [{ requestedReviewer: { __typename: "Team", name: "infra" } }] },
    };
    expect(reviewersOf(namesake)).toEqual([
      { name: "infra", team: false, state: "APPROVED" },
      { name: "infra", team: true, state: "REQUESTED" },
    ]);
  });
});

describe("GitHub Actions reads", () => {
  /** Answers by address: the first key that the address ends with. */
  const serve = (answers: Record<string, unknown>): string[] => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      const key = Object.keys(answers).find((candidate) => url.endsWith(candidate));
      if (!key) return new Response("{}", { status: 404, statusText: "Not Found" });
      const body = answers[key];
      if (Buffer.isBuffer(body)) return new Response(new Uint8Array(body));
      return new Response(typeof body === "string" ? body : JSON.stringify(body));
    });
    return urls;
  };
  const ci = githubActions(new Cache(":memory:"));

  afterEach(() => vi.unstubAllGlobals());

  it("maps a run with the jobs of its latest attempt", async () => {
    const steps = [{ number: 1, name: "Run tests", status: "completed", conclusion: "failure" }];
    serve({
      "/actions/runs/42": {
        id: 42,
        run_number: 9,
        status: "completed",
        conclusion: "failure",
        display_title: "Fix parser",
        event: "push",
        head_sha: "abcdef1234567890",
        html_url: "https://github.com/o/r/actions/runs/42",
        created_at: "c",
        updated_at: "u",
        name: "CI",
        head_branch: "main",
        run_attempt: 2,
      },
      "/actions/runs/42/jobs?per_page=100&page=1": {
        jobs: [{ id: 7, name: "tests", status: "completed", conclusion: "failure", html_url: "j", steps }],
      },
    });
    expect(await ci.getRun("o/r", 42)).toEqual({
      slug: "o/r",
      workflowName: "CI",
      branch: "main",
      attempt: 2,
      run: {
        id: 42,
        runNumber: 9,
        status: "completed",
        conclusion: "failure",
        title: "Fix parser",
        event: "push",
        sha: "abcdef1",
        url: "https://github.com/o/r/actions/runs/42",
        createdAt: "c",
        updatedAt: "u",
      },
      jobs: [
        {
          id: 7,
          name: "tests",
          status: "completed",
          conclusion: "failure",
          url: "j",
          steps: steps.map((step) => ({ ...step, startedAt: null, completedAt: null })),
        },
      ],
    });
  });

  it("lists the jobs of one attempt with the attempt each ran in", async () => {
    serve({
      "/actions/runs/42/attempts/2/jobs?per_page=100&page=1": {
        jobs: [
          { id: 7, name: "lint", status: "completed", conclusion: "success", html_url: "j7", run_attempt: 1 },
          { id: 9, name: "tests", status: "completed", conclusion: "failure", html_url: "j9" },
        ],
      },
    });
    expect((await ci.attemptJobs("o/r", 42, 2)).map((job) => [job.id, job.ranIn])).toEqual([
      [7, 1],
      [9, 2],
    ]);
  });

  it("reads every page of the jobs of an attempt", async () => {
    const page = (from: number, count: number) => ({
      jobs: Array.from({ length: count }, (_, index) => ({ id: from + index, name: `job ${from + index}`, steps: [] })),
    });
    const urls = serve({
      "/attempts/1/jobs?per_page=100&page=1": page(1, 100),
      "/attempts/1/jobs?per_page=100&page=2": page(101, 3),
    });
    const jobs = await ci.attemptJobs("o/r", 42, 1);
    expect(jobs).toHaveLength(103);
    expect(jobs.at(-1)).toMatchObject({ id: 103, ranIn: 1 });
    expect(urls).toHaveLength(2);
  });

  it("reads every page of the jobs of a run, so failures past the first hundred show", async () => {
    const page = (from: number, count: number) => ({
      jobs: Array.from({ length: count }, (_, index) => ({ id: from + index, name: `job ${from + index}`, steps: [] })),
    });
    const urls = serve({
      "/actions/runs/42": { id: 42, name: "CI" },
      "/runs/42/jobs?per_page=100&page=1": page(1, 100),
      "/runs/42/jobs?per_page=100&page=2": page(101, 100),
      "/runs/42/jobs?per_page=100&page=3": page(201, 1),
    });
    const run = await ci.getRun("o/r", 42);
    expect(run.jobs).toHaveLength(201);
    expect(run.jobs.at(-1)).toMatchObject({ id: 201 });
    expect(urls.filter((url) => url.includes("/jobs?"))).toHaveLength(3);
  });

  it("reads a job's log and its annotations", async () => {
    const urls = serve({
      "/actions/jobs/7/logs": "2026-01-01T00:00:00.0000000Z hello\n",
      "/check-runs/7/annotations?per_page=50": [
        { path: "src/a.py", start_line: 12, annotation_level: "failure", title: "", message: "boom" },
        { path: ".github", start_line: 1, annotation_level: "warning", title: "Deprecated", message: "old action" },
      ],
    });
    expect(await ci.jobLog("o/r", 7)).toBe("2026-01-01T00:00:00.0000000Z hello\n");
    expect(await ci.annotations("o/r", 7)).toEqual([
      { level: "failure", title: null, message: "boom", path: "src/a.py", line: 12 },
      { level: "warning", title: "Deprecated", message: "old action", path: ".github", line: 1 },
    ]);
    expect(urls[0]).toBe("https://api.github.com/repos/o/r/actions/jobs/7/logs");
  });

  it("keeps the end of a file that is too long, or refuses it", async () => {
    vi.stubGlobal("fetch", async () => {
      const chunks = ["aaaa", "bbbb", "cccc", "dd"].map((text) => Buffer.from(text));
      return new Response(
        new ReadableStream({
          pull: (controller) => (chunks.length > 0 ? controller.enqueue(chunks.shift()) : controller.close()),
        }),
      );
    });
    expect((await restDownload("/x", 100, true)).toString()).toBe("aaaabbbbccccdd");
    expect((await restDownload("/x", 6, true)).toString()).toBe("ccccdd");
    // whole chunks are dropped from the start, so a little more than the limit can stay
    expect((await restDownload("/x", 5, true)).toString()).toBe("ccccdd");
    await expect(restDownload("/x", 6)).rejects.toThrow("larger than");
  });

  it("collects XML reports from artifacts whose name suggests test results", async () => {
    const zip = readFileSync(new URL("./fixtures/junit/artifact.zip", import.meta.url));
    const urls = serve({
      "/actions/runs/42/artifacts?per_page=100": {
        artifacts: [
          { id: 1, name: "test-results", size_in_bytes: zip.length, expired: false },
          { id: 2, name: "wheels", size_in_bytes: 10, expired: false },
          { id: 3, name: "junit-old", size_in_bytes: 10, expired: true },
          { id: 4, name: "test-videos", size_in_bytes: 900_000_000, expired: false },
        ],
      },
      "/actions/artifacts/1/zip": zip,
    });
    const files = await ci.reportFiles("o/r", 42);
    expect(files.map((file) => file.name)).toEqual(["test-results/reports/pytest.xml", "test-results/coverage.xml"]);
    expect(files[0]?.text).toContain('<testcase classname="tests.test_sample" name="test_passes"');
    expect(urls.filter((url) => url.includes("/artifacts/"))).toEqual([
      "https://api.github.com/repos/o/r/actions/artifacts/1/zip",
    ]);
  });
});

describe("listMentions", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads issues and pull requests with their state, and stops at a page that is not full", async () => {
    const urls: string[] = [];
    const first = Array.from({ length: 100 }, (_, index) => ({
      number: 200 - index,
      title: `Issue ${index}`,
      state: "open",
    }));
    first[0] = {
      number: 200,
      title: "Merged fix",
      state: "closed",
      pull_request: { merged_at: "2026-12-01T00:00:00Z" },
    } as never;
    first[1] = { number: 199, title: "Open pull", state: "open", pull_request: { merged_at: null } } as never;
    first[2] = { number: 198, title: "Closed pull", state: "closed", pull_request: { merged_at: null } } as never;
    const second = [{ number: 3, title: "Old bug", state: "closed" }];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(url.endsWith("page=1") ? first : second));
    });

    const mentions = await listMentions(new Cache(":memory:"), "o/r");

    expect(urls.map((url) => new URL(url).searchParams.get("page"))).toEqual(["1", "2"]);
    expect(new URL(urls[0] as string).searchParams.get("state")).toBe("all");
    expect(mentions).toHaveLength(101);
    expect(mentions.slice(0, 4)).toEqual([
      { number: 200, title: "Merged fix", kind: "pull", state: "merged" },
      { number: 199, title: "Open pull", kind: "pull", state: "open" },
      { number: 198, title: "Closed pull", kind: "pull", state: "closed" },
      { number: 197, title: "Issue 3", kind: "issue", state: "open" },
    ]);
    expect(mentions.at(-1)).toEqual({ number: 3, title: "Old bug", kind: "issue", state: "closed" });
  });
});

describe("issueSearchQuery", () => {
  const filters: IssueFilters = {
    repos: ["o/a", "o/b"],
    state: "open",
    text: "",
    label: "",
    assignee: "",
    author: "",
  };

  it("asks for issues only, of the given repos, in the given state", () => {
    expect(issueSearchQuery(filters)).toBe("is:issue repo:o/a repo:o/b state:open");
    expect(issueSearchQuery({ ...filters, state: "all" })).toBe("is:issue repo:o/a repo:o/b");
    expect(issueSearchQuery({ ...filters, noLabel: true, noAssignee: true })).toBe(
      "is:issue repo:o/a repo:o/b state:open no:label no:assignee",
    );
  });

  it("adds the label quoted, the people and the free text", () => {
    expect(
      issueSearchQuery({
        ...filters,
        repos: ["o/a"],
        state: "closed",
        text: " crash no:milestone ",
        label: 'good "first" issue',
        assignee: "@me",
        author: "dependabot[bot]",
      }),
    ).toBe(
      'is:issue repo:o/a state:closed label:"good first issue" assignee:@me author:dependabot[bot] crash no:milestone',
    );
  });

  it("takes logins and @me as people, nothing else", () => {
    for (const login of ["@me", "octo-cat", "renovate[bot]"]) expect(LOGIN_FILTER.test(login)).toBe(true);
    for (const login of ["", "a b", "x repo:other/repo", "-dash", "@you"]) expect(LOGIN_FILTER.test(login)).toBe(false);
  });

  it("spots qualifiers in the text that would search other repos", () => {
    for (const text of ["repo:o/x", "crash repo:o/x", "-repo:o/x", "(org:acme)", "a USER:me", "owner:me"]) {
      expect(SCOPE_QUALIFIER.test(text)).toBe(true);
    }
    for (const text of ["crash", "no:milestone label:bug", "reporepo", "my-repo:thing"]) {
      expect(SCOPE_QUALIFIER.test(text)).toBe(false);
    }
  });
});

describe("searchIssues", () => {
  afterEach(() => vi.unstubAllGlobals());

  const item = (number: number, pull = false) => ({
    number,
    title: `Item ${number}`,
    html_url: `https://github.com/o/r/issues/${number}`,
    repository_url: "https://api.github.com/repos/o/r",
    updated_at: "2026-12-01T00:00:00Z",
    state: number % 2 ? "closed" : "open",
    user: { login: "me" },
    assignees: [{ login: "you" }],
    labels: [{ name: "bug", color: "d73a4a" }],
    ...(pull ? { pull_request: { merged_at: null } } : {}),
  });
  const filters: IssueFilters = { repos: ["o/r"], state: "all", text: "", label: "", assignee: "", author: "" };

  it("reads one page of the search, newest first, and maps each issue", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ total_count: 2, incomplete_results: false, items: [item(4), item(3)] }));
    });

    const page = await searchIssues(filters, 1);

    const url = new URL(urls[0] as string);
    expect(url.pathname).toBe("/search/issues");
    expect(url.searchParams.get("q")).toBe("is:issue repo:o/r");
    expect(url.searchParams.get("sort")).toBe("updated");
    expect(url.searchParams.get("order")).toBe("desc");
    expect(url.searchParams.get("page")).toBe("1");
    expect(page).toEqual({
      total: 2,
      hasMore: false,
      incomplete: false,
      items: [
        {
          slug: "o/r",
          number: 4,
          title: "Item 4",
          url: "https://github.com/o/r/issues/4",
          updatedAt: "2026-12-01T00:00:00Z",
          state: "open",
          author: "me",
          assignees: ["you"],
          labels: [{ name: "bug", color: "d73a4a" }],
        },
        expect.objectContaining({ number: 3, state: "closed" }),
      ],
    });
  });

  it("asks GitHub for the chosen order", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ total_count: 0, incomplete_results: false, items: [] }));
    });
    await searchIssues({ ...filters, sort: "created-asc" }, 1);
    await searchIssues({ ...filters, sort: "comments" }, 1);
    const orders = urls.map((url) => {
      const query = new URL(url).searchParams;
      return `${query.get("sort")} ${query.get("order")}`;
    });
    expect(orders).toEqual(["created asc", "comments desc"]);
  });

  it("works out further pages from GitHub's count, not from the issues kept", async () => {
    const answer = (total: number) => async () =>
      new Response(JSON.stringify({ total_count: total, incomplete_results: true, items: [item(2, true), item(1)] }));
    vi.stubGlobal("fetch", answer(120));
    const first = await searchIssues(filters, 1);
    expect(first.items.map((issue) => issue.number)).toEqual([1]);
    expect(first.hasMore).toBe(true);
    expect(first.incomplete).toBe(true);
    expect((await searchIssues(filters, 3)).hasMore).toBe(false);

    // GitHub search hands out the first 1000 results only
    vi.stubGlobal("fetch", answer(5000));
    expect((await searchIssues(filters, 19)).hasMore).toBe(true);
    expect((await searchIssues(filters, 20)).hasMore).toBe(false);
  });

  it("hands out only issues of the repos asked for, and keeps nothing in the cache", async () => {
    const other = { ...item(8), repository_url: "https://api.github.com/repos/someone/secret" };
    const cached: unknown[] = [];
    const set = vi.spyOn(Cache.prototype, "set").mockImplementation((...args) => void cached.push(args));
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ total_count: 2, items: [other, item(6)] }), { headers: { etag: '"x"' } }),
    );
    const page = await searchIssues({ ...filters, repos: ["O/R"] }, 1);
    expect(page.items.map((issue) => issue.number)).toEqual([6]);
    expect(cached).toEqual([]);
    set.mockRestore();
  });

  it("refuses a search whose address GitHub would find too long", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const repos = Array.from({ length: 400 }, (_, index) => `owner-${index}/repository-${index}`);
    await expect(searchIssues({ ...filters, repos }, 1)).rejects.toThrow(/pick a repository/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads issue #N of each repo when the text is a number, leaving out pull requests and missing ones", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      if (url.includes("/repos/o/gone/")) return new Response("{}", { status: 404 });
      if (url.includes("/repos/o/pulls/")) return new Response(JSON.stringify(item(12, true)));
      return new Response(JSON.stringify(item(12)));
    });
    const page = await searchIssues({ ...filters, repos: ["o/r", "o/gone", "o/pulls"], text: " #12 " }, 1);
    expect(urls.map((url) => new URL(url).pathname).sort()).toEqual([
      "/repos/o/gone/issues/12",
      "/repos/o/pulls/issues/12",
      "/repos/o/r/issues/12",
    ]);
    expect(page).toEqual({
      total: 1,
      hasMore: false,
      incomplete: false,
      items: [expect.objectContaining({ number: 12 })],
    });
    expect((await searchIssues({ ...filters, text: "12" }, 2)).items).toEqual([]);
  });
});

describe("inboxPaths", () => {
  it("asks for assignments, review requests and mentions of the viewer anywhere, without naming repos", () => {
    const queries = inboxPaths().map(({ reason, path }) => {
      const url = new URL(path, "https://api.github.com");
      expect(url.searchParams.get("sort")).toBe("updated");
      expect(url.searchParams.get("per_page")).toBe("100");
      return [reason, url.searchParams.get("q")];
    });
    // every query names is:issue or is:pr, which GitHub search requires, so mentions take two
    expect(queries).toEqual([
      ["assigned", "is:issue is:open archived:false assignee:@me"],
      ["review-requested", "is:pr is:open archived:false user-review-requested:@me"],
      ["mentioned", "is:issue is:open archived:false mentions:@me"],
      ["mentioned", "is:pr is:open archived:false mentions:@me"],
    ]);
  });
});

describe("fetchInbox", () => {
  afterEach(() => vi.unstubAllGlobals());

  const item = (number: number, updated: string, repo = "o/r", pull = false) => ({
    number,
    title: `Item ${number}`,
    html_url: `https://github.com/${repo}/issues/${number}`,
    repository_url: `https://api.github.com/repos/${repo}`,
    updated_at: updated,
    state: "open",
    user: { login: "them" },
    ...(pull ? { pull_request: { merged_at: null } } : {}),
  });

  it("lists each item once with all its reasons, newest first, only from the repos asked", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      const q = new URL(url).searchParams.get("q") ?? "";
      const items = q.includes("assignee:@me")
        ? [item(1, "2026-12-01T00:00:00Z"), item(9, "2026-12-09T00:00:00Z", "someone/secret")]
        : q.includes("review-requested")
          ? [item(2, "2026-12-03T00:00:00Z", "o/r", true)]
          : q.includes("is:issue")
            ? [item(1, "2026-12-01T00:00:00Z"), item(3, "2026-11-01T00:00:00Z", "O/R")]
            : [item(4, "2026-12-02T10:00:00.500Z", "o/r", true)];
      return new Response(JSON.stringify({ total_count: items.length, items }));
    });
    const { items: inbox, leftOut } = await fetchInbox(new Cache(":memory:"), ["o/r"]);
    expect(leftOut).toBe(0);
    expect(inbox).toEqual([
      {
        slug: "o/r",
        number: 2,
        kind: "pull",
        title: "Item 2",
        url: "https://github.com/o/r/issues/2",
        updatedAt: "2026-12-03T00:00:00Z",
        author: "them",
        reasons: ["review-requested"],
      },
      expect.objectContaining({ number: 4, kind: "pull", reasons: ["mentioned"] }),
      expect.objectContaining({ number: 1, kind: "issue", reasons: ["assigned", "mentioned"] }),
      expect.objectContaining({ number: 3, slug: "O/R", reasons: ["mentioned"] }),
    ]);
  });

  it("revalidates each search by ETag, so an unchanged inbox is read from the cache", async () => {
    const sent: (string | null)[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const etag = (init.headers as Record<string, string>)["If-None-Match"] ?? null;
      if (new URL(url).searchParams.get("q")?.includes("assignee")) sent.push(etag);
      if (etag) return new Response(null, { status: 304 });
      return new Response(JSON.stringify({ items: [item(1, "2026-12-01T00:00:00Z")] }), { headers: { etag: '"v1"' } });
    });
    const cache = new Cache(":memory:");
    const first = await fetchInbox(cache, ["o/r"]);
    const second = await fetchInbox(cache, ["o/r"]);
    expect(sent).toEqual([null, '"v1"']);
    expect(second).toEqual(first);
  });

  it("sends no request without repos", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(await fetchInbox(new Cache(":memory:"), ["not a slug"])).toEqual({ items: [], leftOut: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("counts the matches past the page each search reads", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      const assigned = new URL(url).searchParams.get("q")?.includes("assignee");
      const items = assigned ? [item(1, "2026-12-01T00:00:00Z")] : [];
      return new Response(JSON.stringify({ total_count: assigned ? 130 : 0, items }));
    });
    const { items, leftOut } = await fetchInbox(new Cache(":memory:"), ["o/r"]);
    expect(items).toHaveLength(1);
    expect(leftOut).toBe(129);
  });

  it("fails as a whole when GitHub did not finish a search, so no item seems to have left", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      const incomplete = new URL(url).searchParams.get("q")?.includes("mentions") ?? false;
      return new Response(JSON.stringify({ total_count: 1, incomplete_results: incomplete, items: [] }));
    });
    await expect(fetchInbox(new Cache(":memory:"), ["o/r"])).rejects.toThrow(/ran out of time/);
  });
});

describe("fetchIssueNotifications", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("reads every page of unread issue assignments and mentions for board repos", async () => {
    const thread = (id: string, reason: string, slug = "Org/App", type = "Issue") => ({
      id,
      reason,
      repository: { full_name: slug },
      subject: {
        type,
        title: `Issue ${id}`,
        url: `https://api.github.com/repos/${slug}/issues/${id}`,
        latest_comment_url: `https://api.github.com/repos/${slug}/issues/comments/88`,
      },
      unread: true,
      last_read_at: null,
    });
    const pages = [
      [
        thread("1", "assign"),
        thread("3", "mention", "org/elsewhere"),
        thread("4", "review_requested"),
        thread("5", "mention", "Org/App", "PullRequest"),
        { ...thread("6", "mention"), unread: false },
        { ...thread("7", "mention"), repository: { full_name: "other/repo" } },
      ],
      [{ ...thread("2", "mention"), last_read_at: "2026-12-01T10:00:00Z" }],
    ];
    const modified = "Tue, 01 Dec 2026 10:00:00 GMT";
    const headers: (string | undefined)[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const { pathname, searchParams } = new URL(url);
      expect(pathname).toBe("/notifications");
      expect(init?.method).toBeUndefined();
      const page = Number(searchParams.get("page"));
      if (page === 1) {
        const since = (init?.headers as Record<string, string>)["If-Modified-Since"];
        headers.push(since);
        if (since) return new Response(null, { status: 304, headers: { "X-Poll-Interval": "60" } });
        return Response.json(pages[0], {
          headers: {
            "Last-Modified": modified,
            "X-Poll-Interval": "60",
            Link: '<https://api.github.com/notifications?per_page=50&page=2>; rel="next"',
          },
        });
      }
      expect(page).toBe(2);
      return Response.json(pages[1]);
    });
    vi.stubGlobal("fetch", fetch);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(modified));

    expect(await fetchIssueNotifications([])).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    const board = ["org/app"];
    const issues = await fetchIssueNotifications(board);
    expect(issues).toEqual([
      { threadId: "1", reason: "assign", lastReadAt: null, slug: "Org/App", number: 1, title: "Issue 1" },
      {
        threadId: "2",
        reason: "mention",
        lastReadAt: "2026-12-01T10:00:00Z",
        slug: "Org/App",
        number: 2,
        title: "Issue 2",
      },
    ]);
    expect(await fetchIssueNotifications(["org/elsewhere"])).toMatchObject([{ number: 3 }]);
    expect(fetch).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000);
    expect(await fetchIssueNotifications(board)).toEqual(issues);
    expect(headers).toEqual([undefined, modified]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe("pullSearchQuery", () => {
  const filters: PullFilters = { repos: ["o/a"], state: "open", text: "", label: "", assignee: "", author: "" };

  it("asks for pull requests only, telling merged ones from those closed without merging", () => {
    expect(pullSearchQuery(filters)).toBe("is:pr repo:o/a state:open");
    expect(pullSearchQuery({ ...filters, state: "merged" })).toBe("is:pr repo:o/a is:merged");
    expect(pullSearchQuery({ ...filters, state: "closed" })).toBe("is:pr repo:o/a state:closed is:unmerged");
    expect(pullSearchQuery({ ...filters, state: "all" })).toBe("is:pr repo:o/a");
  });

  it("adds the label, the people and the free text as the issue query does", () => {
    expect(pullSearchQuery({ ...filters, text: "fix", label: "deps", assignee: "@me", author: "renovate[bot]" })).toBe(
      'is:pr repo:o/a state:open label:"deps" assignee:@me author:renovate[bot] fix',
    );
  });
});

describe("searchPulls", () => {
  afterEach(() => vi.unstubAllGlobals());

  const item = (number: number, pull: { merged_at: string | null } | null, extra: object = {}) => ({
    number,
    title: `Item ${number}`,
    html_url: `https://github.com/o/r/pull/${number}`,
    repository_url: "https://api.github.com/repos/o/r",
    updated_at: "2026-12-01T00:00:00Z",
    state: "open",
    user: { login: "me" },
    assignees: [],
    labels: [],
    ...(pull ? { pull_request: pull } : {}),
    ...extra,
  });
  const filters: PullFilters = { repos: ["o/r"], state: "all", text: "", label: "", assignee: "", author: "" };

  it("maps open, draft, merged and closed pull requests and leaves out issues", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      const items = [
        item(5, { merged_at: null }),
        item(4, { merged_at: null }, { draft: true }),
        item(3, { merged_at: "2026-11-30T00:00:00Z" }, { state: "closed" }),
        item(2, { merged_at: null }, { state: "closed" }),
        item(1, null),
      ];
      return new Response(JSON.stringify({ total_count: 5, items }));
    });

    const page = await searchPulls(filters, 1);

    expect(new URL(urls[0] as string).searchParams.get("q")).toBe("is:pr repo:o/r");
    expect(page.items.map((pull) => [pull.number, pull.state, pull.isDraft])).toEqual([
      [5, "open", false],
      [4, "open", true],
      [3, "merged", false],
      [2, "closed", false],
    ]);
    expect(page.items[0]).toEqual({
      slug: "o/r",
      number: 5,
      title: "Item 5",
      url: "https://github.com/o/r/pull/5",
      updatedAt: "2026-12-01T00:00:00Z",
      state: "open",
      isDraft: false,
      author: "me",
      assignees: [],
      labels: [],
    });
  });

  it("reads pull request #N of each repo when the text is a number, leaving out issues", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url.includes("/repos/o/issues/")
        ? new Response(JSON.stringify(item(7, null)))
        : new Response(JSON.stringify(item(7, { merged_at: null }))),
    );
    const page = await searchPulls({ ...filters, repos: ["o/r", "o/issues"], text: "#7" }, 1);
    expect(page.items.map((pull) => pull.number)).toEqual([7]);
    expect(page.total).toBe(1);
  });

  it("asks GitHub in one query whether each open pull request merges cleanly, and for its checks", async () => {
    const asked: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.endsWith("/graphql")) {
        asked.push(JSON.parse(String(init?.body)).variables.ids);
        const nodes = [
          { id: "PR_5", mergeable: "CONFLICTING", commits: { nodes: [{ commit: { statusCheckRollup: null } }] } },
          {
            id: "PR_4",
            mergeable: "MERGEABLE",
            commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
          },
        ];
        return new Response(JSON.stringify({ data: { nodes } }));
      }
      const items = [
        item(5, { merged_at: null }, { node_id: "PR_5" }),
        item(4, { merged_at: null }, { node_id: "PR_4" }),
        item(3, { merged_at: "2026-11-30T00:00:00Z" }, { state: "closed", node_id: "PR_3" }),
      ];
      return new Response(JSON.stringify({ total_count: 3, items }));
    });
    const page = await searchPulls(filters, 1);
    expect(asked).toEqual([["PR_5", "PR_4"]]);
    expect(page.items.map((pull) => [pull.number, pull.mergeable, pull.checks])).toEqual([
      [5, "CONFLICTING", null],
      [4, "MERGEABLE", "SUCCESS"],
      [3, undefined, undefined],
    ]);
  });

  it("still hands out the page when GitHub cannot say whether they merge", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("/graphql")
        ? new Response("", { status: 502 })
        : new Response(JSON.stringify({ total_count: 1, items: [item(5, { merged_at: null }, { node_id: "PR_5" })] })),
    );
    const page = await searchPulls(filters, 1);
    expect(page.items.map((pull) => [pull.number, pull.mergeable])).toEqual([[5, undefined]]);
  });

  it("reads the queue's current PR state, checks and merge policy only for results in scope", async () => {
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.endsWith("/graphql")) {
        const request = JSON.parse(String(init?.body));
        expect(request.variables.ids).toEqual(["PR_6", "PR_5", "PR_3"]);
        expect(request.query).toContain("mergeStateStatus reviewDecision");
        return Response.json({
          data: {
            nodes: [
              {
                id: "PR_6",
                state: "OPEN",
                isDraft: false,
                mergeable: "MERGEABLE",
                mergeStateStatus: "BLOCKED",
                headRefOid: "head",
                baseRefName: "main",
                reviewDecision: "REVIEW_REQUIRED",
                reviewRequests: { totalCount: 2 },
                repository: {
                  viewerPermission: "WRITE",
                  squashMergeAllowed: true,
                  defaultBranchRef: { target: { statusCheckRollup: { state: "SUCCESS" } } },
                },
              },
              { id: "PR_5", state: "MERGED" },
              { id: "PR_3", state: "OPEN", mergeStateStatus: "CLEAN", repository: {} },
            ],
          },
        });
      }
      const q = new URL(url).searchParams.get("q");
      expect(q).toBe("is:pr repo:o/r state:open user-review-requested:@me");
      return Response.json({
        total_count: 4,
        items: [
          item(6, { merged_at: null }, { node_id: "PR_6", draft: true }),
          item(5, { merged_at: null }, { node_id: "PR_5" }),
          item(4, { merged_at: null }, { node_id: "PR_4", repository_url: "https://api.github.com/repos/o/outside" }),
          item(3, { merged_at: null }, { node_id: "PR_3" }),
        ],
      });
    });
    const page = await searchPulls({ ...filters, state: "open", text: "user-review-requested:@me" }, 1, true);
    expect(page.readAt).toEqual(expect.any(Number));
    expect(page.items).toHaveLength(3);
    expect(page.items[0]).toMatchObject({
      state: "open",
      isDraft: false,
      checks: "EXPECTED",
      queue: { canMerge: true, mergeState: "BLOCKED", reviewDecision: "REVIEW_REQUIRED", reviewRequests: 2 },
    });
    expect(page.items[1]).toMatchObject({ state: "merged" });
    expect(page.items[2]).toMatchObject({ state: "open", queue: { reviewRequests: null } });
  });
});
