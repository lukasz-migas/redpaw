import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.ts";
import type { Board } from "../src/server/board.ts";
import type { CiProvider } from "../src/server/ci.ts";
import { findCollisions } from "../src/server/collisions.ts";
import { Cache, normaliseConfig } from "../src/server/config.ts";
import { readLocalRepos } from "../src/server/git.ts";
import { Remote } from "../src/server/remote.ts";
import type { Collision, LocalRepo, PullSummary, RemoteRepo } from "../src/shared/types.ts";

const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
const as = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];

let root = "";
let dir = "";
const wt = (name: string) => path.join(root, `app-${name}`);
const sha = (ref: string) => run(dir, "rev-parse", ref);
const commit = (cwd: string, files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(cwd, name), text);
  run(cwd, "add", ".");
  run(cwd, ...as, "commit", "-qm", Object.keys(files).join(" "));
};
const branch = (name: string, files: Record<string, string>, from = "origin/main") => {
  run(dir, "worktree", "add", "-q", "--no-track", "-b", name, wt(name), from);
  commit(wt(name), files);
};
const pull = (number: number, headRef: string, over: Partial<PullSummary> = {}) =>
  ({
    number,
    title: `PR ${number}`,
    url: `https://github.com/o/app/pull/${number}`,
    author: "me",
    headRef,
    baseRef: "main",
    headSha: sha(headRef),
    ...over,
  }) as PullSummary;
const github = (...pulls: PullSummary[]) => ({ defaultBranch: "main", pulls }) as RemoteRepo;
const clone = async () => (await readLocalRepos([root], []))[0] as LocalRepo;
const pairs = (found: Collision[]) => found.map(({ a, b, files }) => [a.branch, b.branch, files]);

beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "redpaw-collide-")));
  run(root, "init", "--bare", "-q", "-b", "main", "upstream.git");
  run(root, "clone", "-q", "upstream.git", "app");
  dir = path.join(root, "app");
  commit(dir, { "a.txt": "one\n", "b.txt": "one\n", "old.txt": "one\n", "uv.lock": "one\n" });
  run(dir, "push", "-q", "-u", "origin", "main");
  // both change a.txt and the lock file; only `right` changes b.txt
  branch("left", { "a.txt": "left\n", "uv.lock": "left\n" });
  branch("right", { "a.txt": "right\n", "b.txt": "right\n", "uv.lock": "right\n" });
  branch("apart", { "c.txt": "apart\n" });
  // goes on from `left`, so the two merge cleanly
  branch("stacked", { "d.txt": "stacked\n" }, "left");
  // landed on main as another commit, then main changed old.txt again
  branch("behind", { "old.txt": "behind\n" });
  branch("behind-too", { "old.txt": "behind too\n" });
  branch("landed", { "e.txt": "landed\n" });
  commit(dir, { "e.txt": "landed\n", "old.txt": "main\n" });
  run(dir, "push", "-q");
}, 30_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("findCollisions", () => {
  it("lists the worktree branches that conflict, without lock files, landed work or conflicts with main itself", async () => {
    const found = pairs(await findCollisions(await clone(), github()));
    expect(found).toEqual([
      ["left", "right", ["a.txt"]],
      ["right", "stacked", ["a.txt"]],
    ]);
  });

  it("takes a worktree on a pull request's branch as part of it, with the commits not pushed yet", async () => {
    const repo = await clone();
    const first = pull(1, "left", { headSha: sha("left") });
    const behindHead = pull(2, "right", { headSha: sha("origin/main~1") });
    const found = await findCollisions(repo, github(first, behindHead));
    expect(found[0]).toMatchObject({
      clone: dir,
      a: { pull: { number: 1 }, worktrees: [wt("left")] },
      b: { pull: { number: 2 }, worktrees: [wt("right")], sha: sha("right") },
      files: ["a.txt"],
    });
  });

  it("leaves out pull requests not fetched and those going into another branch", async () => {
    const repo = await clone();
    const missing = pull(1, "left", { headSha: "0".repeat(40) });
    expect(pairs(await findCollisions(repo, github(missing)))).toEqual([["right", "stacked", ["a.txt"]]]);
    run(dir, "push", "-q", "origin", "main:release");
    const elsewhere = pull(1, "left", { baseRef: "release" });
    expect(pairs(await findCollisions(repo, github(elsewhere)))).toEqual([["right", "stacked", ["a.txt"]]]);
  });

  it("skips a partial clone, which would download files to compare them", async () => {
    const repo = await clone();
    run(dir, "config", "remote.origin.promisor", "true");
    expect(await findCollisions(repo, github())).toEqual([]);
    run(dir, "config", "--unset", "remote.origin.promisor");
  });

  it("answers over the API for the repos shown, once for a pair in two clones", async () => {
    const repo = { ...(await clone()), slug: "o/app" };
    const remote = { "o/app": github(pull(1, "left"), pull(2, "right")) };
    const ask = async (local: LocalRepo[], hidden: string[]) => {
      const board = { snapshot: { local, remote }, config: normaliseConfig({ hidden }) } as unknown as Board;
      const cache = new Cache(":memory:");
      const app = createApp(board, cache, {} as CiProvider, new Remote(4318, null));
      const response = await app.request("/api/collisions", { headers: { host: "127.0.0.1:4317" } }, { local: true });
      return pairs((await response.json()) as Collision[]);
    };
    const shown = [
      ["left", "right", ["a.txt"]],
      ["right", "stacked", ["a.txt"]],
    ];
    expect(await ask([repo], [])).toEqual(shown);
    expect(await ask([repo, repo], [])).toEqual(shown);
    expect(await ask([repo], ["o/app"])).toEqual([]);
  });
});
