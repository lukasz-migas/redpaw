import { parsePatchFiles } from "@pierre/diffs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { canOpenPull, type RepoRow } from "../src/shared/board.ts";
import { filePatch, parsePatch, patchSides } from "../src/shared/diff.ts";
import {
  type CheckState,
  type Config,
  DEFAULT_SHORTCUTS,
  type FileChange,
  type JobReport,
  type JobSummary,
  type LocalRepo,
  type PullDetail,
  type PullPlan,
  type ReleaseRepo,
  type RemoteRepo,
  type RunDetail,
  type Summary,
  type TestReport,
  type WorktreeState,
} from "../src/shared/types.ts";
import {
  commitItems,
  commitSearchOf,
  type PaletteItem,
  pullActions,
  searchItems,
} from "../src/web/components/CommandPalette.tsx";
import { differencePixels, formatBytes } from "../src/web/components/ImageDiff.tsx";
import { Markdown, MarkdownRepo } from "../src/web/components/Markdown.tsx";
import { branchTitle, defaultPullTitle, pullWarnings } from "../src/web/components/NewPullDialog.tsx";
import { PullPage } from "../src/web/components/PullPage.tsx";
import { filterReleases } from "../src/web/components/ReleasesTab.tsx";
import { sortRows } from "../src/web/components/RepoTable.tsx";
import { LogTail, matchingLines, RunPage } from "../src/web/components/RunPage.tsx";
import { commitMessage, suggestedTitle } from "../src/web/components/WorktreeChanges.tsx";
import { parseRoute, parseTab, pullHref, repoHref, runHref, runIdOf, TABS, tabHref } from "../src/web/route.ts";
import { actionFor, comboOf } from "../src/web/shortcuts.ts";

describe("parsePatch", () => {
  it("numbers both sides across hunks and skips the no-newline marker", () => {
    const lines = parsePatch(
      [
        "@@ -3,3 +3,4 @@ function a() {",
        " keep",
        "-old",
        "+new",
        "+extra",
        " tail",
        "@@ -20 +21 @@",
        "-x",
        "\\ No newline at end of file",
        "+y",
      ].join("\n"),
    );
    expect(lines.map((line) => [line.kind, line.oldLine, line.newLine, line.text])).toEqual([
      ["hunk", null, null, "@@ -3,3 +3,4 @@ function a() {"],
      ["context", 3, 3, "keep"],
      ["del", 4, null, "old"],
      ["add", null, 4, "new"],
      ["add", null, 5, "extra"],
      ["context", 5, 6, "tail"],
      ["hunk", null, null, "@@ -20 +21 @@"],
      ["del", 20, null, "x"],
      ["add", null, 21, "y"],
    ]);
  });

  it("keeps lines whose content starts with a marker character", () => {
    expect(parsePatch("@@ -1 +1 @@\n--- a\n+++ b").map((line) => [line.kind, line.text])).toEqual([
      ["hunk", "@@ -1 +1 @@"],
      ["del", "-- a"],
      ["add", "++ b"],
    ]);
  });
});

describe("filePatch", () => {
  const hunks = "@@ -1,2 +1,3 @@\n first\n-second\n+second changed\n+third";
  /** What the diff viewer makes of the patch: name, kind of change and number of hunks. */
  const parsed = (file: Parameters<typeof filePatch>[0]) =>
    parsePatchFiles(filePatch(file) ?? "")
      .flatMap((patch) => patch.files)
      .map((found) => [found.name, found.type, found.hunks.length]);

  it("gives GitHub's bare hunks a header the diff viewer reads as one file", () => {
    // the viewer finds no file at all in hunks without a header
    expect(parsePatchFiles(hunks).flatMap((patch) => patch.files)).toEqual([]);
    expect(parsed({ path: "src/my file.ts", status: "modified", patch: hunks })).toEqual([
      ["src/my file.ts", "change", 1],
    ]);
    expect(parsed({ path: "new/a.py", from: "old b/a.py", status: "renamed", patch: hunks })).toEqual([
      ["new/a.py", "change", 1],
    ]);
    expect(parsed({ path: "a.rs", status: "added", patch: "@@ -0,0 +1 @@\n+x" })).toEqual([["a.rs", "new", 1]]);
    expect(parsed({ path: "a.go", status: "removed", patch: "@@ -1 +0,0 @@\n-x" })).toEqual([["a.go", "deleted", 1]]);
  });

  it("is null without hunks", () => {
    expect(filePatch({ path: "logo.png", status: "added", patch: null })).toBeNull();
  });
});

describe("patchSides", () => {
  it("lists the lines of each side that the patch shows", () => {
    expect([...patchSides("@@ -3,2 +3,2 @@\n keep\n-old\n+new")].sort()).toEqual([
      "LEFT:3",
      "LEFT:4",
      "RIGHT:3",
      "RIGHT:4",
    ]);
    expect(patchSides("").size).toBe(0);
  });
});

describe("Markdown", () => {
  const html = renderToString(
    createElement(Markdown, {
      text: [
        "Fixes **two** things, see [the docs](https://example.com/docs).",
        "- [x] done\n- [ ] open",
        "| a | b |\n| - | - |\n| 1 | 2 |",
        "<!-- template note -->",
        '<script>alert("x")</script>',
        "![shot](https://example.com/shot.png)",
        '<img width="320" alt="upload" src="https://github.com/user-attachments/assets/0a1b2c3d-0000-4000-8000-00000000abcd" />',
        "Thanks @ann-b, like #7 and Other/Repo#8. Not mail@example.com, @types/node, `@code #9` or [#10](https://example.com/x).",
      ].join("\n\n"),
    }),
  );
  const inRepo = (text: string) =>
    renderToString(createElement(MarkdownRepo, { value: "Org/App" }, createElement(Markdown, { text })));

  it("renders GitHub-flavoured markdown with links that open in a new tab", () => {
    expect(html).toContain("<strong>two</strong>");
    expect(html).toContain('<a href="https://example.com/docs" target="_blank" rel="noreferrer">the docs</a>');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("<table>");
  });

  it("drops raw HTML except pictures", () => {
    expect(html).not.toContain("template note");
    expect(html).not.toContain("alert");
    expect(html).toMatch(
      /<img [^>]*src="https:\/\/example\.com\/shot\.png"[^>]*alt="shot"[^>]*referrerPolicy="no-referrer"/,
    );
  });

  it("asks its own server for pictures uploaded to GitHub", () => {
    expect(html).toMatch(
      /<img [^>]*width="320"[^>]*src="\/api\/image\?url=https%3A%2F%2Fgithub\.com%2Fuser-attachments%2Fassets%2F0a1b2c3d-0000-4000-8000-00000000abcd"[^>]*alt="upload"/,
    );
  });

  it("links mentions and references, but not inside mail addresses, npm scopes, code or existing links", () => {
    const links = (rendered: string) =>
      [...rendered.matchAll(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map((match) => `${match[2]} ${match[1]}`);
    const text =
      "Thanks @ann-b, like #7 and Other/Repo#8. Not mail@example.com, @types/node, `@code #9` or [#10](https://example.com/x).";
    expect(links(inRepo(text))).toEqual([
      "@ann-b https://github.com/ann-b",
      "#7 https://github.com/Org/App/issues/7",
      "Other/Repo#8 https://github.com/Other/Repo/issues/8",
      "mail@example.com mailto:mail@example.com", // a mail link from the markdown itself, not a mention
      "#10 https://example.com/x",
    ]);
    // without a repo a bare number points nowhere, so it stays text
    expect(links(html)).not.toContain("#7 https://github.com/Org/App/issues/7");
    expect(html).toContain("like #7 and");
  });
});

describe("routes", () => {
  it("round-trips a pull request link and ignores everything else", () => {
    expect(parseRoute(pullHref("Org/my.app", 12))).toEqual({ page: "pull", slug: "Org/my.app", number: 12 });
    expect(parseRoute("")).toBeNull();
    expect(parseRoute("#/pull/Org/app/x")).toBeNull();
    expect(parseRoute("#/pull/Org/app/12/extra")).toBeNull();
  });

  it("round-trips repo links for GitHub slugs and local paths", () => {
    expect(parseRoute(repoHref("org/my.app"))).toEqual({ page: "repo", key: "org/my.app" });
    expect(parseRoute(repoHref("/Users/me/code/odd name%"))).toEqual({ page: "repo", key: "/Users/me/code/odd name%" });
    expect(parseRoute("#/repo/%E0")).toBeNull();
  });

  it("keeps the tab, search, commit and branch of a repo page in its link", () => {
    const params = {
      tab: "commits",
      q: 'author:"Ann Lee" fix & #2',
      commit: "abcdef1",
      ref: "feature/x?y",
      newPull: "/code/wt one",
    };
    expect(parseRoute(repoHref("/code/what?#odd", params))).toEqual({
      page: "repo",
      key: "/code/what?#odd",
      ...params,
    });
    expect(repoHref("org/app", { tab: "commits", q: "" })).toBe("#/repo/org/app?tab=commits");
    // unknown params are dropped
    expect(parseRoute("#/repo/org/app?tab=commits&evil=1")).toEqual({ page: "repo", key: "org/app", tab: "commits" });
  });

  it("round-trips tab links and falls back to the first tab", () => {
    for (const tab of TABS) {
      expect(parseTab(tabHref(tab))).toBe(tab);
    }
    expect(parseTab("")).toBe("attention");
    expect(parseTab("#/pull/Org/app/1")).toBe("attention");
  });

  it("round-trips a run link, and finds the run in a GitHub address", () => {
    expect(parseRoute(runHref("Org/my.app", 47524004352))).toEqual({
      page: "run",
      slug: "Org/my.app",
      runId: 47524004352,
    });
    expect(parseRoute("#/job/Org/app/1")).toBeNull();
    expect(runIdOf("https://github.com/Org/app/actions/runs/42/job/7")).toBe(42);
    expect(runIdOf("https://github.com/Org/app/actions/runs/42")).toBe(42);
    expect(runIdOf("https://ci.example/Org/app/actions/runs/42")).toBeNull();
    expect(runIdOf(null)).toBeNull();
  });
});

describe("log search", () => {
  const lines = [
    { text: "Collected 3 items", error: false },
    { text: "E   AssertionError: boom", error: true },
    { text: "collected again (1+1)", error: false },
  ];

  it("finds the lines that contain the query, ignoring case", () => {
    expect(matchingLines(lines, "COLLECTED")).toEqual([0, 2]);
    expect(matchingLines(lines, "(1+1)")).toEqual([2]);
    expect(matchingLines(lines, "")).toEqual([]);
  });

  it("marks every match and the line of the current one", () => {
    const html = renderToString(createElement(LogTail, { lines, query: "collected", activeLine: 2 }));
    expect(html.match(/<mark[^>]*>/g)).toHaveLength(2);
    expect(html).toMatch(/<mark[^>]*>Collected<\/mark> 3 items/);
    expect(html).toMatch(/<div data-line="2" class="[^"]*bg-amber[^"]*">/);
    expect(html).not.toMatch(/<div data-line="0" class="[^"]*bg-amber/);
  });
});

describe("RunPage", () => {
  const job: JobSummary = {
    id: 7,
    name: "unit tests",
    status: "completed",
    conclusion: "failure",
    url: "https://github.com/Org/App/actions/runs/3/job/7",
    steps: [
      { number: 1, name: "Set up job", status: "completed", conclusion: "success", startedAt: null, completedAt: null },
      { number: 2, name: "Run pytest", status: "completed", conclusion: "failure", startedAt: null, completedAt: null },
    ],
  };
  const run: RunDetail = {
    slug: "Org/App",
    workflowName: "CI",
    branch: "main",
    attempt: 2,
    run: {
      id: 3,
      runNumber: 12,
      status: "completed",
      conclusion: "failure",
      title: "Fix the parser",
      event: "push",
      sha: "abc1234",
      url: "https://github.com/Org/App/actions/runs/3",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-03T00:00:00Z",
    },
    jobs: [
      job,
      {
        ...job,
        id: 8,
        name: "lint",
        conclusion: "success",
        steps: [
          {
            number: 1,
            name: "Run ruff",
            status: "completed",
            conclusion: "success",
            startedAt: null,
            completedAt: null,
          },
        ],
      },
    ],
  };
  const report: JobReport = {
    job,
    log: [
      { text: "collected 3 items", error: false },
      { text: "E   AssertionError: boom", error: true },
    ],
    steps: [
      { number: 1, lines: [{ text: "Current runner version: 2.330.0", error: false }], omitted: 0 },
      {
        number: 2,
        lines: [
          { text: "collected 3 items", error: false },
          { text: "E   AssertionError: boom", error: true },
        ],
        omitted: 0,
      },
    ],
    logError: null,
    annotations: [
      { level: "failure", title: null, message: "Process completed with exit code 1.", path: ".github", line: 9 },
    ],
    tests: [
      {
        source: "pytest",
        passed: 2,
        failed: 1,
        skipped: 0,
        failures: [{ name: "tests/test_a.py::test_b", message: "AssertionError: boom" }],
      },
    ],
  };
  const junit: TestReport = { source: "results/junit.xml", passed: 40, failed: 0, skipped: 2, failures: [] };

  const CLAUDE_SUMMARY = {
    provider: "claude",
    claudeModel: "sonnet",
    codexModel: "gpt-6.2-sol",
    copilotModel: "claude-sonnet-5.5",
    ollamaModel: "",
    effort: "default",
  } as const;
  const render = (config: Partial<Config>, summary: Summary | null = null): string => {
    const client = new QueryClient();
    client.setQueryData(["run", "org/app", 3], run);
    client.setQueryData(["job", "org/app", 7], report);
    client.setQueryData(["run-reports", "org/app", 3, 2], [junit]);
    client.setQueryData(["config"], { summaryAi: { provider: "none" }, shortcuts: DEFAULT_SHORTCUTS, ...config });
    client.setQueryData(["summary", "run", "org/app", "3:2"], { summary });
    return renderToString(
      createElement(
        QueryClientProvider,
        { client },
        createElement(RunPage, { slug: "Org/App", runId: 3, now: Date.parse("2026-01-04T00:00:00Z") }),
      ),
    ).replaceAll("<!-- -->", "");
  };

  it("shows the failed job open, with its failed step, test results, annotation and log", () => {
    const html = render({});
    for (const text of [
      "Fix the parser",
      "#12",
      "CI",
      "attempt 2",
      "Rerun failed jobs",
      "Rerun all jobs",
      "unit tests",
      "Run pytest",
      "pytest",
      "1 failed, 2 passed",
      "tests/test_a.py::test_b",
      "AssertionError: boom",
      "Process completed with exit code 1.",
      "collected 3 items",
      "results/junit.xml",
      "0 failed, 40 passed, 2 skipped",
      "lint",
    ]) {
      expect([text, html.includes(text)]).toEqual([text, true]);
    }
    // the passing job stays closed, so its steps are not drawn
    expect(html.includes("Run ruff")).toBe(false);
    // the failed step's log is open, the others wait for a click
    expect(html.includes("Current runner version")).toBe(false);
    expect(html).toMatch(/<div data-line="1" class="[^"]*text-red[^"]*">E {3}AssertionError: boom<\/div>/);
  });

  it("opens a running job on its running step, with clickable steps and the log so far", () => {
    const running: JobSummary = {
      ...job,
      id: 9,
      status: "in_progress",
      conclusion: null,
      steps: [
        { ...(job.steps[0] as JobSummary["steps"][number]), status: "completed", conclusion: "success" },
        { ...(job.steps[1] as JobSummary["steps"][number]), status: "in_progress", conclusion: null },
      ],
    };
    const client = new QueryClient();
    client.setQueryData(["run", "org/app", 3], {
      ...run,
      run: { ...run.run, status: "in_progress", conclusion: null },
      jobs: [running],
    });
    client.setQueryData(["job", "org/app", 9, "live"], {
      ...report,
      job: running,
      tests: [],
      annotations: [],
      steps: [{ number: 2, lines: [{ text: "collecting tests", error: false }], omitted: 0 }],
    });
    client.setQueryData(["config"], { summaryAi: { provider: "none" } });
    const html = renderToString(
      createElement(
        QueryClientProvider,
        { client },
        createElement(RunPage, { slug: "Org/App", runId: 3, now: Date.parse("2026-01-04T00:00:00Z") }),
      ),
    ).replaceAll("<!-- -->", "");
    expect(html).toContain("collecting tests");
    expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*>.*Run pytest/);
    expect(html).toMatch(/<button[^>]*aria-pressed="false"[^>]*>.*Set up job/);
  });

  it("offers a summary only when a provider is chosen, and never loads a picture from one", () => {
    expect(render({}).includes("AI summary")).toBe(false);
    const asking = render({ summaryAi: CLAUDE_SUMMARY });
    expect(asking.includes("AI summary") && asking.includes("Summarise") && asking.includes("No summary yet.")).toBe(
      true,
    );
    const written = render(
      { summaryAi: CLAUDE_SUMMARY },
      {
        text: "The parser **broke**. ![x](https://evil.example/?q=secret)",
        provider: "Claude",
        createdAt: "2026-01-03T23:00:00Z",
      },
    );
    expect(written).toContain("<strong>broke</strong>");
    expect(written).toContain("Written by Claude, 1h ago");
    expect(written.includes("<img")).toBe(false);
    expect(written).toContain('<a href="https://evil.example/?q=secret"');
  });
});

describe("PullPage", () => {
  const pull: PullDetail = {
    slug: "Org/App",
    number: 5,
    title: "Add the thing",
    url: "https://github.com/Org/App/pull/5",
    body: "Because.",
    state: "OPEN",
    isDraft: false,
    author: "ann",
    viewerIsAuthor: false,
    headRef: "thing",
    baseRef: "main",
    headSha: "f00",
    mergeable: "MERGEABLE",
    reviewDecision: "REVIEW_REQUIRED",
    checks: "FAILURE",
    checkRuns: [{ name: "unit tests", status: "completed", conclusion: "failure", url: "https://ci/1" }],
    additions: 2,
    deletions: 1,
    changedFiles: 3,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-03T00:00:00Z",
    comments: [{ author: "bob", body: "General remark", createdAt: "2026-01-02T00:00:00Z", url: "c1" }],
    reviews: [
      { author: "bob", body: "", state: "COMMENTED", createdAt: "2026-01-02T01:00:00Z", url: "r1" },
      { author: "cy", body: "", state: "APPROVED", createdAt: "2026-01-02T02:00:00Z", url: "r2" },
    ],
    threads: [
      {
        path: "src/a.ts",
        line: 2,
        side: "RIGHT",
        isResolved: false,
        comments: [{ author: "bob", body: "Rename this", createdAt: "2026-01-02T00:00:00Z", url: "t1" }],
      },
      {
        path: "src/a.ts",
        line: null,
        side: "RIGHT",
        isResolved: true,
        comments: [{ author: "bob", body: "Stale remark", createdAt: "2026-01-01T00:00:00Z", url: "t2" }],
      },
    ],
    files: [
      {
        path: "src/a.ts",
        status: "modified",
        additions: 2,
        deletions: 1,
        patch: "@@ -1,2 +1,3 @@\n first\n-second\n+second changed\n+third",
        url: "https://github.com/Org/App/pull/5/files#diff-a",
      },
      {
        path: "logo.png",
        status: "added",
        additions: 0,
        deletions: 0,
        patch: null,
        url: "https://github.com/Org/App/pull/5/files#diff-b",
      },
    ],
    mergeMethods: ["squash", "merge"],
  };

  /** The page as text-bearing HTML, without the comment markers React puts between text pieces. */
  const render = (data: PullDetail): string => {
    const client = new QueryClient();
    client.setQueryData(["pull", "org/app", 5], data);
    return renderToString(
      createElement(
        QueryClientProvider,
        { client },
        createElement(PullPage, {
          slug: "Org/App",
          number: 5,
          clonePath: "/r/app",
          now: Date.parse("2026-01-04T00:00:00Z"),
        }),
      ),
    ).replaceAll("<!-- -->", "");
  };
  const missing = (html: string, texts: string[]) => texts.filter((text) => !html.includes(text));

  it("renders checks, conversation, actions and the diff with its threads", () => {
    const html = render(pull);
    expect(
      missing(html, [
        "Add the thing",
        "unit tests",
        "Because.",
        "General remark",
        "approved",
        "Side by side",
        "Rename this",
        "Stale remark",
        "Comments on earlier versions",
        "Comment on GitHub",
        // logo.png has no text diff; it is drawn as a picture, loaded in the browser
        "Reading picture",
        "Approve",
        "Request changes",
        "Check out locally",
        "Squash and merge",
        "Showing the first 2 of 3 files",
      ]),
    ).toEqual([]);
    // the diff viewer draws its lines in the browser; here only its element and the thread
    // handed to it for line 2 of the new file can be seen
    expect(html).toMatch(/<diffs-container[^>]*>.*slot="annotation-additions-2".*Rename this.*<\/diffs-container>/s);
    // the empty "COMMENTED" review is only a container for line comments
    expect(html.includes("reviewed")).toBe(false);
  });

  it("offers no actions on a merged pull request and no review buttons to its author", () => {
    expect(render({ ...pull, state: "MERGED" }).includes("Leave a comment")).toBe(false);
    const own = render({ ...pull, viewerIsAuthor: true });
    expect(own.includes("Leave a comment")).toBe(true);
    expect(own.includes("Approve")).toBe(false);
  });
});

describe("repo table sorting", () => {
  const row = (
    owner: string,
    name: string,
    over: { pulls?: number; commit?: string; checks?: CheckState } = {},
  ): RepoRow => ({
    key: `${owner}/${name}`.toLowerCase(),
    owner,
    name,
    local: over.commit
      ? {
          path: `/r/${name}`,
          name,
          origin: null,
          slug: null,
          worktrees: [],
          lastCommit: { subject: "s", date: over.commit },
        }
      : null,
    remote:
      over.pulls === undefined
        ? null
        : ({
            slug: `${owner}/${name}`,
            pullCount: over.pulls,
            issueCount: 0,
            defaultBranchChecks: over.checks ?? null,
          } as RemoteRepo),
  });
  const names = (rows: RepoRow[]) => rows.map((entry) => entry.name);

  it("sorts by name, then by counts with ties by name and missing values last in both directions", () => {
    const rows = [
      row("b", "zed", { pulls: 2 }),
      row("a", "beta", { pulls: 2 }),
      row("a", "alpha"),
      row("a", "gamma", { pulls: 5 }),
    ];
    expect(names(sortRows(rows, { key: "name", descending: false }))).toEqual(["alpha", "beta", "gamma", "zed"]);
    expect(names(sortRows(rows, { key: "pulls", descending: true }))).toEqual(["gamma", "beta", "zed", "alpha"]);
    expect(names(sortRows(rows, { key: "pulls", descending: false }))).toEqual(["beta", "zed", "gamma", "alpha"]);
  });

  it("puts failing checks first and the newest commit first when descending", () => {
    const rows = [row("a", "ok", { pulls: 0, checks: "SUCCESS" }), row("a", "bad", { pulls: 0, checks: "FAILURE" })];
    expect(names(sortRows(rows, { key: "ci", descending: true }))).toEqual(["bad", "ok"]);
    const dated = [
      row("a", "old", { commit: "2026-01-01T00:00:00Z" }),
      row("a", "new", { commit: "2026-06-01T00:00:00Z" }),
    ];
    expect(names(sortRows(dated, { key: "commit", descending: true }))).toEqual(["new", "old"]);
  });
});

describe("quick search", () => {
  const items: PaletteItem[] = [
    { id: "1", kind: "repo", title: "org/redpaw", detail: "/code/redpaw", href: "#/repo/org/redpaw" },
    { id: "2", kind: "pull", title: "Fix the alerts dialog", detail: "org/redpaw #3", href: "#/pull/org/redpaw/3" },
    {
      id: "3",
      kind: "issue",
      title: "Dialog too narrow",
      detail: "org/other #9",
      href: "https://github.com/org/other/issues/9",
    },
  ];

  it("matches every word in any order, title matches first", () => {
    expect(searchItems(items, "dialog").map((item) => item.id)).toEqual(["2", "3"]);
    expect(searchItems(items, "redpaw").map((item) => item.id)).toEqual(["1", "2"]);
    expect(searchItems(items, "alerts redpaw").map((item) => item.id)).toEqual(["2"]);
    expect(searchItems(items, "  ").map((item) => item.id)).toEqual(["1", "2", "3"]);
  });

  it("searches commits after the commits: prefix", () => {
    expect(commitSearchOf("commits: fix parser")).toBe("fix parser");
    expect(commitSearchOf("Commit:author:ann")).toBe("author:ann");
    expect(commitSearchOf("fix parser")).toBeNull();
  });

  it("lists found commits newest first, linked to their repo's commits tab", () => {
    const commit = (sha: string, subject: string, date: string) =>
      ({ sha, shortSha: sha.slice(0, 7), subject, author: "Ann", date }) as never;
    const rows = [
      { key: "org/a", owner: "org", name: "a", local: { path: "/code/a" } },
      { key: "org/b", owner: "org", name: "b", local: { path: "/code/b" } },
    ] as unknown as RepoRow[];
    const now = Date.parse("2026-12-06T12:00:00Z");
    const items = commitItems(
      [
        { path: "/code/a", commits: [commit("a".repeat(40), "Old fix", "2026-12-01T12:00:00Z")] },
        { path: "/code/b", commits: [commit("b".repeat(40), "New fix", "2026-12-06T10:00:00Z")] },
        { path: "/code/gone", commits: [commit("c".repeat(40), "Unknown repo", "2026-12-06T11:00:00Z")] },
      ],
      rows,
      now,
    );
    expect(items.map((item) => item.title)).toEqual(["New fix", "Old fix"]);
    expect(items[0]?.href).toBe(repoHref("org/b", { tab: "commits", commit: "b".repeat(40) }));
    expect(items[0]?.detail).toContain("org/b bbbbbbb, Ann");
  });
});

describe("image diff helpers", () => {
  const pixels = (width: number, height: number, rgba: number[]) =>
    ({
      width,
      height,
      data: new Uint8ClampedArray(Array.from({ length: width * height }, () => rgba).flat()),
    }) as ImageData;

  it("formats sizes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });

  it("marks pixels that changed beyond a small threshold, and the area only one picture covers", () => {
    const before = pixels(2, 1, [100, 100, 100, 255]);
    const after = pixels(2, 1, [100, 100, 100, 255]);
    after.data.set([110, 100, 100, 255], 0); // within the threshold
    expect(differencePixels(before, after, pixels(2, 1, [0, 0, 0, 0]))).toBe(0);
    after.data.set([200, 100, 100, 255], 4);
    const out = pixels(2, 1, [0, 0, 0, 0]);
    expect(differencePixels(before, after, out)).toBe(0.5);
    expect(Array.from(out.data.slice(4))).toEqual([255, 0, 255, 255]);
    // a wider picture: the extra column counts as changed
    expect(
      differencePixels(pixels(1, 1, [0, 0, 0, 255]), pixels(2, 1, [0, 0, 0, 255]), pixels(2, 1, [0, 0, 0, 0])),
    ).toBe(0.5);
  });
});

describe("commitMessage", () => {
  it("joins title and body with a blank line, and drops an empty body", () => {
    expect(commitMessage(" Fix it ", "")).toBe("Fix it");
    expect(commitMessage("Fix it", "  why\n")).toBe("Fix it\n\nwhy");
  });
});

describe("suggestedTitle", () => {
  const one = (kind: FileChange["kind"], path: string, from?: string) =>
    suggestedTitle([{ path, kind, from, staged: false }]);

  it("names the change of a single file", () => {
    expect(one("modified", "src/app.ts")).toBe("Update app.ts");
    expect(one("added", "docs/new.md")).toBe("Add new.md");
    expect(one("untracked", "assets/")).toBe("Add assets");
    expect(one("deleted", "old.txt")).toBe("Remove old.txt");
    expect(one("renamed", "src/b.ts", "src/a.ts")).toBe("Rename a.ts to b.ts");
  });

  it("suggests nothing for several files, none, or a conflict", () => {
    expect(suggestedTitle([])).toBeNull();
    expect(one("conflicted", "a.ts")).toBeNull();
    const file: FileChange = { path: "a.ts", kind: "modified", staged: false };
    expect(suggestedTitle([file, { ...file, path: "b.ts" }])).toBeNull();
  });
});

describe("shortcut combos", () => {
  const press = (
    key: string,
    code: string,
    mods: Partial<Record<"metaKey" | "ctrlKey" | "altKey" | "shiftKey", boolean>> = {},
  ) => comboOf({ key, code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });

  it("names the physical key and the modifiers held", () => {
    expect(press("k", "KeyK", { metaKey: true })).toBe("mod+k");
    expect(press("k", "KeyK", { ctrlKey: true })).toBe("mod+k");
    expect(press("ç", "KeyC", { altKey: true })).toBe("alt+c");
    expect(press("R", "KeyR", { shiftKey: true })).toBe("shift+r");
    expect(press("?", "Slash", { shiftKey: true })).toBe("?");
    expect(press("ArrowUp", "ArrowUp", { shiftKey: true })).toBe("shift+ArrowUp");
    expect(press(" ", "Space")).toBe("Space");
    expect(press("Backspace", "Backspace")).toBe("Backspace");
    expect(press("Dead", "KeyE", { altKey: true })).toBe("alt+e"); // Alt+E starts an accent on a Mac
    expect(press("Meta", "MetaLeft", { metaKey: true })).toBeNull();
  });

  it("finds the action a combo is bound to", () => {
    expect(actionFor(DEFAULT_SHORTCUTS, "mod+k")).toBe("search");
    expect(actionFor(DEFAULT_SHORTCUTS, "c")).toBe("newIssue");
    expect(actionFor(DEFAULT_SHORTCUTS, "x")).toBeNull();
    expect(actionFor(DEFAULT_SHORTCUTS, "Backspace")).toBe("back");
    expect(actionFor(DEFAULT_SHORTCUTS, "alt+e")).toBe("explainFailure");
    expect(actionFor(DEFAULT_SHORTCUTS, "alt+c")).toBe("writeCommitMessage");
  });

  it("picks the shortcut that works on the current page", () => {
    const shortcuts = { ...DEFAULT_SHORTCUTS, goPins: ["p"] };
    expect(actionFor(shortcuts, "p", "board")).toBe("goPins");
    expect(actionFor(shortcuts, "p", "repo")).toBe("repoPulls");
    expect(actionFor(shortcuts, "w", "board")).toBeNull();
    expect(actionFor(shortcuts, "c", "repo")).toBe("newIssue");
  });
});

describe("new pull requests", () => {
  const worktree = (branch: string | null, extra: Partial<WorktreeState> = {}): WorktreeState => ({
    path: `/code/${branch}`,
    branch,
    head: "abc1234",
    upstream: null,
    ahead: 0,
    behind: 0,
    changed: 0,
    untracked: 0,
    conflicted: 0,
    isMain: false,
    ...extra,
  });
  const remote = {
    slug: "org/app",
    defaultBranch: "main",
    pulls: [{ headRef: "has-pull" }],
  } as unknown as RemoteRepo;
  const local = { path: "/code/main", origin: "git@github.com:org/app.git", worktrees: [] } as unknown as LocalRepo;

  it("offers one for a branch with commits that is not the default and has no open pull request", () => {
    expect(canOpenPull(local, worktree("feature"), remote)).toBe(true);
    expect(canOpenPull(local, worktree("main"), remote)).toBe(false);
    expect(canOpenPull(local, worktree("has-pull"), remote)).toBe(false);
    expect(canOpenPull(local, worktree(null), remote)).toBe(false);
    expect(canOpenPull(local, worktree("feature", { head: null }), remote)).toBe(false);
    expect(canOpenPull(local, worktree("feature"), null)).toBe(false);
    expect(canOpenPull({ ...local, origin: null }, worktree("feature"), remote)).toBe(false);
  });

  it("lists the offer in the command palette, linked to the dialog of that worktree", () => {
    const row = {
      key: "org/app",
      owner: "org",
      name: "app",
      local: { ...local, worktrees: [worktree("main"), worktree("feature")] },
      remote,
    } as unknown as RepoRow;
    expect(pullActions(row)).toEqual([
      {
        id: "action:pull:/code/feature",
        kind: "action",
        title: "Create pull request from feature",
        detail: "org/app",
        href: repoHref("org/app", { tab: "worktrees", newPull: "/code/feature" }),
      },
    ]);
    expect(pullActions(null)).toEqual([]);
  });

  it("starts the title from the one commit, or from the branch name", () => {
    expect(branchTitle("lukasz/fix-the_parser")).toBe("Fix the parser");
    expect(branchTitle("plain")).toBe("Plain");
    expect(branchTitle("trailing/")).toBe("trailing/");
    const plan = { head: "feat/new-thing", commits: [{ subject: "Add the thing" }] } as PullPlan;
    expect(defaultPullTitle(plan)).toBe("Add the thing");
    expect(defaultPullTitle({ ...plan, commits: [...plan.commits, ...plan.commits] })).toBe("New thing");
  });

  it("warns without blocking", () => {
    const plan = {
      slug: "org/app",
      target: "org/app",
      head: "feature",
      remoteBranch: "feature",
      base: "main",
      mergeBase: "a".repeat(40),
      commits: [{}],
      behind: 2,
      uncommitted: 1,
    } as PullPlan;
    expect(pullWarnings(plan)).toEqual([
      "feature is 2 commits behind main.",
      "1 file has changes that are not committed and will not be part of it.",
    ]);
    expect(pullWarnings({ ...plan, mergeBase: null, behind: 0, uncommitted: 0 })).toEqual([
      "This clone has no copy of main from org/app; fetch to see what will be in it.",
    ]);
    const quiet = { ...plan, behind: 0, uncommitted: 0 };
    expect(pullWarnings({ ...quiet, head: "main", remoteBranch: "main", commits: [] })).toEqual([
      "The branch is the base branch.",
      "main has no commits that main lacks.",
    ]);
    // a branch made from origin/main tracks the base branch itself
    expect(pullWarnings({ ...quiet, remoteBranch: "main" })).toEqual([
      "feature tracks origin/main, the base branch; push it to a branch of its own first.",
    ]);
    expect(pullWarnings({ ...quiet, remoteBranch: "fix-123" })).toEqual([
      "feature tracks origin/fix-123, so the pull request is from fix-123.",
    ]);
  });
});

describe("filterReleases", () => {
  const release = (name: string, state: ReleaseRepo["state"], pkg = name): ReleaseRepo => ({
    key: `org/${name}`,
    slug: `org/${name}`,
    name,
    packages: [{ ecosystem: "python", name: pkg, version: null }],
    needs: [],
    neededBy: [],
    defaultBranch: "main",
    tag: null,
    tagDate: null,
    commits: [],
    commitCount: 0,
    checks: null,
    openPulls: 0,
    state,
    cycle: false,
    nextTag: "v0.1.0",
  });
  const train = [release("core", "ready"), release("io", "failing", "core-io"), release("app", "blocked")];

  it("keeps the train order and filters by state", () => {
    expect(filterReleases(train, "all", "").map((r) => r.name)).toEqual(["core", "io", "app"]);
    expect(filterReleases(train, "failing", "").map((r) => r.name)).toEqual(["io"]);
    expect(filterReleases(train, "released", "")).toEqual([]);
  });

  it("matches repo and package names, ignoring case, together with the state", () => {
    expect(filterReleases(train, "all", " CORE ").map((r) => r.name)).toEqual(["core", "io"]);
    expect(filterReleases(train, "ready", "core").map((r) => r.name)).toEqual(["core"]);
  });
});
