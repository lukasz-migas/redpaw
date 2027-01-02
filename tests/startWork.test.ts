import * as childProcess from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { Cache, normaliseConfig } from "../src/server/config.ts";
import { Remote } from "../src/server/remote.ts";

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

const run = (cwd: string, ...args: string[]) =>
  childProcess.execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();

describe("starting work on an issue", () => {
  let root: string;
  let dir: string;
  let refreshed: string[];
  let mutations: Record<string, unknown>[];
  let refuseLink: boolean;
  let defaultBranch: string | null;
  let cloneSlug: string;

  const board = {
    get snapshot() {
      return {
        local: [{ path: dir, name: "app", slug: cloneSlug, origin: "x", worktrees: [{ path: dir }], lastCommit: null }],
        remote: { [cloneSlug.toLowerCase()]: { slug: "Org/App", defaultBranch } },
      };
    },
    config: normaliseConfig({}),
    run: async (slice: string) => void refreshed.push(slice),
    refreshLocal: async (paths: string[], scope: string) => void refreshed.push(`${scope} ${paths.join(",")}`),
    refreshRemote: async (slugs: string[]) => void refreshed.push(`remote ${slugs.join(",")}`),
  } as unknown as Board;
  const app = createApp(board, new Cache(":memory:"), {} as CiProvider, new Remote(4318, null));
  const start = (body: Record<string, unknown>) =>
    app.request(
      "/api/issue/start",
      {
        method: "POST",
        headers: { host: "127.0.0.1:4317", "content-type": "application/json" },
        body: JSON.stringify({ slug: "org/app", number: 12, link: true, ...body }),
      },
      { local: true },
    );

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-startwork-")));
    run(root, "init", "--bare", "-q", "-b", "main", "upstream.git");
    run(root, "clone", "-q", "upstream.git", "app");
    dir = path.join(root, "app");
    writeFileSync(path.join(dir, "a.txt"), "one\n");
    run(dir, "add", ".");
    run(dir, "-c", "user.name=t", "-c", "user.email=t@x", "-c", "commit.gpgsign=false", "commit", "-qm", "first");
    run(dir, "push", "-q", "-u", "origin", "HEAD:main");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  beforeEach(() => {
    refreshed = [];
    mutations = [];
    refuseLink = false;
    defaultBranch = "main";
    cloneSlug = "Org/App";
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit = {}) => {
      const body = JSON.parse(String(init.body));
      const reply = (answer: unknown) => new Response(JSON.stringify(answer), { status: 200 });
      if (!body.query.includes("createLinkedBranch")) {
        return reply({ data: { repository: { id: "R1", issue: { id: "I12", linkedBranches: { nodes: [] } } } } });
      }
      mutations.push(body.variables);
      return reply(
        refuseLink
          ? { data: { createLinkedBranch: null }, errors: [{ message: "Must have push access" }] }
          : { data: { createLinkedBranch: { linkedBranch: { id: "LB" } } } },
      );
    });
  });

  it("refuses repos and worktrees not on the board, and a missing name, before touching git", async () => {
    for (const body of [
      { slug: "other/repo", branch: "12-x" },
      { number: 0, branch: "12-x" },
      { branch: "" },
      { branch: "12-x", worktree: "/etc" },
    ]) {
      expect([body, (await start(body)).status]).toEqual([body, 400]);
    }
    defaultBranch = null;
    expect(await (await start({ branch: "12-x" })).json()).toEqual({
      error: "The default branch of this repository is not known yet",
    });
    expect(refreshed).toEqual([]);
    expect(mutations).toEqual([]);
  });

  it("makes the branch in a new worktree and links it at the commit it starts from", async () => {
    const response = await start({ branch: "12-crash" });
    expect(await response.json()).toEqual({ path: path.join(root, "app-12-crash"), branch: "12-crash", warnings: [] });
    expect(mutations).toEqual([
      { issueId: "I12", repositoryId: "R1", oid: run(dir, "rev-parse", "origin/main"), name: "12-crash" },
    ]);
    expect(refreshed).toContain(`layout ${dir}`); // a new worktree: the clone's worktree list is read again
    expect(refreshed).toContain("remote Org/App"); // only the linked repo is read from GitHub again
  });

  it("finds the clone of a repo renamed on GitHub", async () => {
    cloneSlug = "Old/App";
    const response = await start({ branch: "renamed" });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(run(`${dir}-renamed`, "symbolic-ref", "HEAD")).toBe("refs/heads/renamed");
  });

  it("keeps the branch and says so when GitHub refuses the link", async () => {
    refuseLink = true;
    const response = await start({ branch: "13-in-place", worktree: dir });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      path: dir,
      branch: "13-in-place",
      warnings: ["The branch was made, but GitHub did not link it to the issue: Must have push access"],
    });
    expect(run(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("13-in-place");
  });

  it("does not link when not asked, and reports a git refusal as an error", async () => {
    const response = await start({ branch: "14-quiet", link: false });
    expect((await response.json()).warnings).toEqual([]);
    expect(mutations).toEqual([]);
    const taken = await start({ branch: "14-quiet", worktree: dir });
    expect(taken.status).toBe(500);
    expect(await taken.json()).toEqual({ error: "A branch named 14-quiet already exists" });
    expect(mutations).toEqual([]);
  });
});
