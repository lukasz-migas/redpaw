import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { extname } from "node:path";
import { normaliseConfig } from "../src/server/config.ts";
import type {
  Activity,
  ActivityKind,
  AttemptComparison,
  Collision,
  JobReport,
  LocalRepo,
  PullDetail,
  PullSummary,
  ReleaseRepo,
  RemoteRepo,
  RunDetail,
  Snapshot,
  StepSummary,
} from "../src/shared/types.ts";
import type { DriftBoard } from "../src/shared/versionDrift.ts";
import { WHATS_NEW } from "../src/web/whatsNew.ts";

const at = (hours = 0) => new Date(Date.now() - hours * 3600000).toISOString();
const now = at();
const viewer = "alex";
const owner = "example-team";
const slug = `${owner}/field-notes`;
const url = `https://github.com/${slug}`;
const names = ["field-notes", "map-kit", "trail-api", "docs-site"];
const sha = "a61e942b04d94b22f835e2dc56386168b3b86399";
const pullTitle = "Preserve draft notes when switching workspaces";
const issueTitle = "Keep the last selected workspace";
const patch =
  "@@ -15,9 +15,11 @@ export function openWorkspace(id: string) {\n   const workspace = loadWorkspace(id);\n   if (!workspace) return;\n \n-  setActiveWorkspace(workspace);\n-  clearDraft();\n+  const draft = draftStore.get(workspace.id);\n+  setActiveWorkspace(workspace);\n+  setDraft(draft ?? emptyDraft());\n \n   recentWorkspaces.add(workspace.id);\n+  rememberWorkspace(workspace.id);\n   renderWorkspace(workspace);\n }";
const files = [
  {
    path: "src/notes/workspace.ts",
    status: "modified",
    additions: 4,
    deletions: 2,
    patch,
    url: `${url}/pull/42/files`,
  },
  {
    path: "tests/workspace.test.ts",
    status: "modified",
    additions: 14,
    deletions: 2,
    patch,
    url: `${url}/pull/42/files`,
  },
  { path: "docs/workspaces.md", status: "modified", additions: 7, deletions: 1, patch, url: `${url}/pull/42/files` },
];
const pullSummary: PullSummary = {
  number: 42,
  title: pullTitle,
  url: `${url}/pull/42`,
  isDraft: false,
  updatedAt: at(1),
  createdAt: at(3),
  author: "maya",
  headRef: "fix/workspace-drafts",
  baseRef: "main",
  reviewDecision: "REVIEW_REQUIRED",
  checks: "FAILURE",
  reviewRequested: [viewer],
  mergeable: "MERGEABLE",
  headSha: "a".repeat(40),
  autoMerge: false,
};
const issue = {
  number: 39,
  title: issueTitle,
  url: `${url}/issues/39`,
  updatedAt: at(2),
  author: "sam",
  assignees: [viewer],
  labels: [{ name: "bug", color: "d73a4a" }],
};
const local: LocalRepo[] = names.map((name, i) => {
  const path = `/workspaces/${name}`;
  const tree = {
    path,
    branch: "main",
    head: sha.slice(0, 7),
    upstream: "origin/main",
    ahead: i === 1 ? 2 : 0,
    behind: i === 2 ? 3 : 0,
    changed: i === 1 ? 2 : 0,
    untracked: 0,
    conflicted: 0,
    isMain: true,
  };
  const worktrees = [tree];
  if (i === 0)
    worktrees.push(
      {
        ...tree,
        path: "/workspaces/field-notes-drafts",
        branch: "fix/workspace-drafts",
        upstream: "origin/fix/workspace-drafts",
        ahead: 2,
        changed: 3,
        untracked: 1,
        isMain: false,
      },
      {
        ...tree,
        path: "/workspaces/field-notes-search",
        branch: "feat/note-search",
        upstream: "origin/feat/note-search",
        ahead: 1,
        changed: 2,
        isMain: false,
      },
    );
  return {
    path,
    name,
    slug: `${owner}/${name}`,
    origin: true,
    worktrees,
    lastCommit: {
      subject:
        [
          "Fix draft recovery after switching workspaces",
          "Add marker clustering",
          "Validate export paths",
          "Update the handbook",
        ][i] ?? name,
      date: at(i + 2),
    },
  };
});
const remote = Object.fromEntries(
  names.map((name, i): [string, RemoteRepo] => {
    const key = `${owner}/${name}`;
    return [
      key,
      {
        slug: key,
        url: `https://github.com/${key}`,
        isPrivate: false,
        isArchived: false,
        defaultBranch: "main",
        defaultBranchSha: sha,
        defaultBranchChecks: i === 0 ? "FAILURE" : i === 2 ? "PENDING" : "SUCCESS",
        pulls: i === 0 ? [pullSummary] : [],
        pullCount: i === 0 ? 1 : 0,
        issues: i === 0 ? [issue] : [],
        issueCount: i === 0 ? 1 : 0,
      },
    ];
  }),
);
const steps: StepSummary[] = [
  "Set up job",
  "Check out source",
  "Set up Node.js",
  "Install dependencies",
  "Run tests",
  "Upload test reports",
].map((name, i) => ({
  name,
  number: i + 1,
  status: "completed",
  conclusion: i === 4 ? "failure" : "success",
  startedAt: at(0.23 - i * 0.004),
  completedAt: at(0.226 - i * 0.004),
}));
const jobs: [RunDetail["jobs"][number], RunDetail["jobs"][number]] = [
  {
    id: 501,
    name: "tests (Node.js 24)",
    status: "completed",
    conclusion: "failure",
    url: `${url}/actions/runs/50/job/501`,
    steps,
  },
  {
    id: 502,
    name: "lint and type-check",
    status: "completed",
    conclusion: "success",
    url: `${url}/actions/runs/50/job/502`,
    steps: steps.slice(0, 4),
  },
];
const run: RunDetail["run"] = {
  id: 50,
  runNumber: 88,
  title: pullTitle,
  status: "completed",
  conclusion: "failure",
  event: "pull_request",
  sha,
  url: `${url}/actions/runs/50`,
  createdAt: at(0.35),
  updatedAt: at(0.17),
};
const pin = { id: `${slug}#14#main`, slug, workflowId: 14, workflowName: "CI", branch: "main" };
const snapshot: Snapshot = {
  viewer,
  local,
  remote,
  pins: [
    { pin, runs: [run, { ...run, id: 49, runNumber: 87, conclusion: "success", createdAt: at(5), updatedAt: at(4) }] },
  ],
  inbox: [
    { ...pullSummary, slug, kind: "pull", reasons: ["review-requested"] },
    { ...issue, slug, kind: "issue", reasons: ["assigned", "mentioned"] },
    {
      ...issue,
      number: 18,
      title: "Explain map exports in the handbook",
      slug: `${owner}/docs-site`,
      kind: "issue",
      reasons: ["mentioned"],
    },
  ],
  inboxLeftOut: 0,
  inboxError: null,
  inboxSeen: {},
  githubError: null,
  localAt: now,
  remoteAt: now,
  pinsAt: now,
  localReads: Object.fromEntries(local.map(({ path }) => [path, { at: now }])),
  remoteReads: Object.fromEntries(Object.keys(remote).map((key) => [key, { at: now }])),
};
const config = normaliseConfig({
  roots: ["/workspaces"],
  pins: [pin],
  summaryAi: { provider: "ollama", ollamaModel: "llama3.2" },
  editor: "vscode",
});
const pull: PullDetail = {
  ...pullSummary,
  slug,
  body: "Keep each workspace draft when the user switches to another workspace.\n\n- Restore drafts by workspace ID.\n- Add coverage for switching between saved and empty drafts.\n\nCloses #39.",
  state: "OPEN",
  viewerIsAuthor: false,
  can: { edit: true, close: true, reopen: false, deleteBranch: false, push: true, triage: true },
  crossRepository: false,
  stack: null,
  stackableOn: [],
  deleteBranchOnMerge: false,
  headSha: sha,
  mergeable: "MERGEABLE",
  checkRuns: [
    { name: "tests (Node.js 24)", status: "completed", conclusion: "failure", url: run.url },
    { name: "lint and type-check", status: "completed", conclusion: "success", url: run.url },
  ],
  additions: 25,
  deletions: 5,
  changedFiles: 3,
  createdAt: at(8),
  comments: [
    {
      author: "maya",
      body: "The draft is restored the next time you open the workspace.",
      createdAt: at(2),
      url: `${pullSummary.url}#comment-1`,
    },
  ],
  reviews: [],
  threads: [],
  pendingReview: null,
  commits: [
    {
      sha,
      subject: "Restore workspace drafts by ID",
      author: pullSummary.author,
      date: at(3),
      url: `${pullSummary.url}/commits/${sha}`,
      checks: "FAILURE",
    },
  ],
  commitCount: 1,
  reviewedSha: null,
  forcePushes: [],
  files: files.map((file, i) => ({
    ...file,
    viewed: i === 2 ? "VIEWED" : "UNVIEWED",
    reviewPatchId: `sample-patch-${i}`,
  })),
  mergeMethods: ["squash", "merge"],
  autoMergeAllowed: true,
  autoMerge: null,
  labels: [{ name: "enhancement", color: "a2eeef" }],
  assignees: ["maya"],
  reviewers: [
    { name: "jon", team: false, state: "APPROVED" },
    { name: "sam", team: false, state: "REQUESTED" },
  ],
  closingIssues: [],
};
const activityKinds: ActivityKind[] = [
  "commit",
  "pull-opened",
  "review",
  "commit",
  "pull-merged",
  "issue-closed",
  "commit",
  "issue-opened",
  "review",
  "commit",
  "commit",
  "pull-opened",
];
const activityTitles = [
  "Restore drafts when returning to a workspace",
  "Preserve draft notes when switching workspaces",
  "Review offline export behavior",
  "Add draft recovery tests",
  "Merge map marker clustering",
  "Close the export path validation issue",
  "Tighten workspace validation",
  "Track the active workspace",
  "Review the handbook update",
  "Add map legend labels",
  "Handle an empty export",
  "Document offline maps",
];
const today = new Date();
today.setHours(0, 0, 0, 0);
const activity: Activity["items"] = activityKinds.map((kind, i) => ({
  kind,
  repo: `${owner}/${names[i % 4]}`,
  title: activityTitles[i] ?? kind,
  date: new Date(Math.max(today.getTime(), Date.parse(at(i * 0.7)))).toISOString(),
  url: kind === "commit" ? null : url + (kind.startsWith("issue") ? "/issues/39" : "/pull/42"),
  number: kind === "commit" ? null : 42,
  sha: kind === "commit" ? sha : null,
  key: kind === "commit" ? slug : null,
  additions: 10 + i * 7,
  deletions: 3 + i,
  pushed: i % 3 === 0,
}));
const releases: ReleaseRepo[] = names.map((name, i) => ({
  key: `${owner}/${name}`,
  slug: `${owner}/${name}`,
  name,
  packages: [{ ecosystem: "npm", name, version: `0.${i + 3}.0` }],
  needs: i === 2 ? [{ key: `${owner}/map-kit`, name: "map-kit", spec: "^0.4.0", optional: false }] : [],
  neededBy: i === 1 ? [{ key: `${owner}/trail-api`, name: "trail-api", spec: "^0.4.0", optional: false }] : [],
  defaultBranch: "main",
  sha,
  fetchedAt: at(0.08),
  tag: `v0.${i + 2}.2`,
  tagDate: at(120),
  commits: [
    {
      sha,
      subject:
        [
          "fix: preserve workspace drafts",
          "feat: cluster map markers",
          "fix: validate export paths",
          "docs: add the offline guide",
        ][i] ?? name,
    },
  ],
  commitCount: [3, 5, 2, 1][i] ?? 1,
  checks: i === 0 ? "FAILURE" : "SUCCESS",
  openPulls: i === 0 ? 1 : 0,
  state: i === 0 ? "failing" : i === 2 ? "blocked" : "ready",
  cycle: [],
  nextTag: `v0.${i + 3}.0`,
  mode: i < 3 ? "ci-release" : "manual",
  tagFilters: i < 3 ? [["v*"]] : [],
}));
const responses: Record<string, unknown> = {
  "/api/config": config,
  "/api/session": { local: true, paired: false, readOnly: false },
  "/api/snapshot": snapshot,
  "/api/pull": pull,
  "/api/forgotten": [],
  "/api/collisions": [
    {
      clone: "/workspaces/field-notes",
      slug,
      a: {
        sha: pullSummary.headSha,
        branch: pullSummary.headRef,
        pull: pullSummary,
        worktrees: ["/workspaces/field-notes-drafts"],
      },
      b: { sha, branch: "feat/note-search", pull: null, worktrees: ["/workspaces/field-notes-search"] },
      files: ["src/notes/workspace.ts"],
    },
  ] satisfies Collision[],
  "/api/activity": { items: activity, problems: [] },
  "/api/releases": releases,
  "/api/releases/drift": { groups: [], run: null } satisfies DriftBoard,
  "/api/run": { slug, workflowName: "CI", branch: "fix/workspace-drafts", attempt: 2, run, jobs },
  "/api/run/reports": [],
  "/api/run/compare": {
    attempt: 2,
    previous: 1,
    tests: [
      {
        kind: "still",
        name: "workspace > restores a saved draft",
        source: "vitest",
        message: "expected draft title to be Field survey",
        job: { ...jobs[0], step: { number: 5, name: "Run tests" } },
        previousJob: { ...jobs[0], step: { number: 5, name: "Run tests" } },
        reason: null,
      },
      {
        kind: "recovered",
        name: "workspace > preserves the previous selection",
        source: "vitest",
        message: "",
        job: { ...jobs[0], step: { number: 5, name: "Run tests" } },
        previousJob: { ...jobs[0], step: { number: 5, name: "Run tests" } },
        reason: null,
      },
    ],
  } satisfies AttemptComparison,
  "/api/job": {
    job: jobs[0],
    log: [
      { text: "FAIL tests/workspace.test.ts > restores a saved draft", error: true },
      { text: "AssertionError: expected draft title to be 'Field survey'", error: true },
      { text: "Tests: 1 failed, 37 passed", error: false },
    ],
    steps: [],
    logError: null,
    annotations: [
      {
        level: "failure",
        title: "Draft recovery test failed",
        message: "expected draft title to be Field survey",
        path: "tests/workspace.test.ts",
        line: 32,
      },
    ],
    tests: [
      {
        source: "vitest",
        passed: 37,
        failed: 1,
        skipped: 0,
        failures: [{ name: "workspace > restores a saved draft", message: "expected draft title to be Field survey" }],
      },
    ],
  } satisfies JobReport,
  "/api/git/changes": files.map((f, i) => ({
    path: f.path,
    index: i === 1 ? "M" : " ",
    worktree: "M",
    kind: "modified",
    staged: i === 1,
  })),
  "/api/git/diff": {
    patch:
      "diff --git a/src/notes/workspace.ts b/src/notes/workspace.ts\n--- a/src/notes/workspace.ts\n+++ b/src/notes/workspace.ts\n" +
      patch,
  },
  "/api/ai": { claude: true, codex: true, copilot: true, ollama: true, ollamaModels: ["llama3.2"] },
  "/api/summary": {
    summary: {
      provider: "Ollama",
      createdAt: at(0.05),
      text: "### What changed\n\nThe active workspace now restores its draft from the draft store. The previous behavior cleared the editor every time the workspace changed.\n\n### What to check\n\n- Switch between two workspaces with saved drafts.\n- Open a workspace with no draft and check that the editor is empty.\n- Confirm the failed workspace test uses the same workspace ID as the draft store.",
    },
  },
  "/api/remote": {
    lan: false,
    lanUrls: [],
    tailscale: {
      installed: true,
      running: true,
      serving: true,
      busy: false,
      url: "https://dev-machine.example.ts.net",
    },
    doorError: null,
    devices: [
      { id: "sample-phone", name: "iPhone, Safari", createdAt: at(42), lastSeenAt: at(1) },
      { id: "sample-tablet", name: "iPad, Safari", createdAt: at(24), lastSeenAt: at(3) },
    ],
  },
};

const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

/** Serve the built app and fictional read-only data, without opening a GitHub connection. */
export function createScreenshotServer(dist: URL): Server {
  return createServer(async (request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
    if (pathname === "/api/events" && request.method === "GET") {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      response.write(": connected\n\n");
      return;
    }
    if (pathname.startsWith("/api/")) {
      if (request.method !== "GET" || !Object.hasOwn(responses, pathname)) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(responses[pathname]));
      return;
    }
    const asset = new URL(pathname === "/" ? "index.html" : `.${pathname}`, dist);
    if (!asset.href.startsWith(dist.href)) {
      response.writeHead(404).end();
      return;
    }
    try {
      let body: Buffer | string = await readFile(asset);
      if (pathname === "/") {
        const setup = `<script>
          localStorage.setItem("redpaw-onboarded", "1");
          localStorage.setItem("redpaw-whats-new", ${JSON.stringify(WHATS_NEW[0]?.id ?? "")});
          window.addEventListener("error", (event) => {
            if (event.error) document.documentElement.dataset.captureError = event.message;
          });
        </script>`;
        body = body.toString().replace("<head>", `<head>${setup}`);
      }
      response
        .writeHead(200, {
          "content-type": mimeTypes[extname(pathname === "/" ? "index.html" : pathname)] ?? "application/octet-stream",
        })
        .end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
}
