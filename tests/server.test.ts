import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache, normaliseConfig } from "../src/server/config.ts";
import { mapRepository } from "../src/server/github.ts";

describe("normaliseConfig", () => {
  it("fills defaults for junk input", () => {
    expect(normaliseConfig("nope")).toEqual({
      roots: [], repos: [], remoteOnly: [], hidden: [], pins: [], editor: "vscode", terminal: "terminal",
    });
  });

  it("accepts only known editors and terminals", () => {
    expect(normaliseConfig({ editor: "pycharm", terminal: "ghostty" })).toMatchObject({ editor: "pycharm", terminal: "ghostty" });
    expect(normaliseConfig({ editor: "rm -rf ~", terminal: 7 })).toMatchObject({ editor: "vscode", terminal: "terminal" });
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
    expect(config.pins).toEqual([
      { id: "owner/repo#7#main", slug: "Owner/Repo", workflowId: 7, workflowName: "CI", branch: "main" },
    ]);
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
      nameWithOwner: "Org/App", url: "https://github.com/Org/App", isPrivate: true, isArchived: false,
      defaultBranchRef: { name: "main", target: { statusCheckRollup: { state: "FAILURE" } } },
      pullRequests: {
        totalCount: 31,
        nodes: [{
          number: 4, title: "Fix", url: "u", isDraft: false, updatedAt: "d", headRefName: "fix", reviewDecision: "APPROVED",
          author: { login: "me" },
          reviewRequests: { nodes: [{ requestedReviewer: { login: "rev" } }, { requestedReviewer: {} }, { requestedReviewer: null }] },
          commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
        }],
      },
      issues: {
        totalCount: 1,
        nodes: [{ number: 2, title: "Bug", url: "u", updatedAt: "d", author: null, assignees: { nodes: [{ login: "me" }] }, labels: { nodes: [{ name: "bug", color: "d73a4a" }] } }],
      },
    });
    expect(repo).toMatchObject({ slug: "Org/App", defaultBranch: "main", defaultBranchChecks: "FAILURE", pullCount: 31, issueCount: 1 });
    expect(repo.pulls[0]).toMatchObject({ number: 4, author: "me", checks: null, reviewRequested: ["rev"], reviewDecision: "APPROVED" });
    expect(repo.issues[0]).toMatchObject({ number: 2, author: null, assignees: ["me"], labels: [{ name: "bug", color: "d73a4a" }] });
  });

  it("tolerates an empty repository", () => {
    const repo = mapRepository({ nameWithOwner: "o/e", url: "u", isPrivate: false, isArchived: false, defaultBranchRef: null });
    expect(repo).toMatchObject({ defaultBranch: null, defaultBranchChecks: null, pulls: [], issues: [] });
  });
});

const noCi: CiProvider = {
  listWorkflows: async () => [],
  listRuns: async () => [],
  rerun: async () => undefined,
  cancel: async () => undefined,
};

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
  } as unknown as Board;
  const ci: CiProvider = {
    ...noCi,
    rerun: async (...args) => void ciCalls.push(["rerun", ...args]),
    cancel: async (...args) => void ciCalls.push(["cancel", ...args]),
  };
  const app = createApp(board, new Cache(":memory:"), ci);
  const post = (url: string, body: unknown) =>
    app.request(url, {
      method: "POST",
      headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("refuses folders that are not worktrees on the board", async () => {
    for (const url of ["/api/git/commit", "/api/git/push", "/api/git/pull", "/api/git/fetch", "/api/open"]) {
      const response = await post(url, { path: "/etc", files: ["passwd"], message: "x", target: "editor" });
      expect([url, response.status]).toEqual([url, 400]);
    }
    const changes = await app.request("/api/git/changes?path=/r/elsewhere", { headers: { host: "localhost" } });
    expect(changes.status).toBe(400);
    expect(refreshed).toEqual([]);
  });

  it("refuses repos that are not on the board", async () => {
    for (const [url, body] of [
      ["/api/runs/rerun", { slug: "other/repo", runId: 1 }],
      ["/api/issues", { slug: "other/repo", title: "t" }],
      ["/api/pull/merge", { slug: "other/repo", number: 1, method: "merge", headSha: "abc" }],
      ["/api/pull/comment", { slug: "org/app", number: "1; drop", body: "hi" }],
    ] as const) {
      expect([url, (await post(url, body)).status]).toEqual([url, 400]);
    }
    expect(ciCalls).toEqual([]);
  });

  it("validates the rest of a request before acting", async () => {
    expect((await post("/api/git/bulk", { action: "push" })).status).toBe(400);
    expect((await post("/api/open", { path: "/r/app", target: "sh" })).status).toBe(400);
    expect((await post("/api/runs/cancel", { slug: "org/app", runId: "1" })).status).toBe(400);
    expect((await post("/api/issues", { slug: "org/app", title: "  " })).status).toBe(400);
    expect((await post("/api/runs/force-delete", { slug: "org/app", runId: 1 })).status).toBe(404);
  });

  it("fetches pictures only from GitHub's upload addresses", async () => {
    for (const url of ["", "https://example.com/a.png", "https://github.com/Org/App/settings", "file:///etc/passwd"]) {
      const response = await app.request(`/api/image?url=${encodeURIComponent(url)}`, { headers: { host: "localhost" } });
      expect([url, response.status]).toEqual([url, 400]);
    }
  });

  it("passes run actions to the CI provider with the repo name as GitHub spells it", async () => {
    expect((await post("/api/runs/rerun-failed", { slug: "org/app", runId: 9 })).status).toBe(200);
    expect((await post("/api/runs/cancel", { slug: "ORG/APP", runId: 10 })).status).toBe(200);
    expect(ciCalls).toEqual([["rerun", "Org/App", 9, true], ["cancel", "Org/App", 10]]);
    expect(refreshed).toEqual(["pins", "pins"]);
  });
});

describe("request guard", () => {
  const board = { snapshot: { viewer: "me" }, config: {} } as unknown as Board;
  const app = createApp(board, new Cache(":memory:"), noCi);
  const get = (headers: Record<string, string>) => app.request("/api/snapshot", { headers });

  it("serves loopback requests", async () => {
    expect((await get({ host: "127.0.0.1:4317" })).status).toBe(200);
    expect((await get({ host: "localhost:5173", origin: "http://localhost:5173" })).status).toBe(200);
  });

  it("refuses other hosts and cross-site origins", async () => {
    expect((await get({ host: "evil.example:4317" })).status).toBe(403);
    expect((await get({ host: "127.0.0.1:4317", origin: "https://evil.example" })).status).toBe(403);
    expect((await get({})).status).toBe(403);
  });
});
