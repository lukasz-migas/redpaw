import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { githubActions } from "../src/server/ci.ts";
import { Cache } from "../src/server/config.ts";
import { attachmentLocation, commitInfo, createIssue, restDownload } from "../src/server/github.ts";
import { commentOnPull, mapPull, mergePull, pullBlob, reviewPull } from "../src/server/pulls.ts";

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
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://api.github.com/repos/o/r/actions/runs/42/rerun-failed-jobs",
      "POST https://api.github.com/repos/o/r/actions/runs/42/rerun",
      "POST https://api.github.com/repos/o/r/actions/runs/43/cancel",
    ]);
    expect(calls[0]?.authorization).toBe("Bearer test-token");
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
      { method: "PUT", url: "/repos/o/r/pulls/5/merge", body: { merge_method: "squash", sha: "abc123" } },
    ]);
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
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                state: "FAILURE",
                contexts: {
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
      headRef: "thing",
      baseRef: "main",
      headSha: "f00",
      mergeable: "MERGEABLE",
      checks: "FAILURE",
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
      "/actions/runs/42/jobs?per_page=100": {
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
