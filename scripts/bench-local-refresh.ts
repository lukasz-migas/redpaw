/**
 * Measure how many git processes, and how much time, refreshing local repo state takes on boards
 * of throwaway repos (issue #40). Every third repo has two linked worktrees, one of them without
 * an upstream, and every fourth has a modified file. Everything is built under $TMPDIR and removed.
 *
 *   node scripts/bench-local-refresh.ts [--src <src folder>] [--sizes 10,50,100] [--runs 5]
 *
 * `--src` points at the `src` folder of the code to measure, for example an unpacked copy of an
 * older commit, so the same script measures before and after a change. Processes are counted by a
 * `git` wrapper put first on PATH, so the code under test needs no counter; times are taken in
 * separate runs with the real git, so the wrapper's own cost is not in them. Times are medians.
 *
 * Measured, on one Board as the server uses it:
 * - full: the first local refresh of a new Board, which finds and reads every clone.
 * - tick: a later polling refresh with nothing changed.
 * - commit: the refresh after a commit in one linked worktree. Code with `Board.refreshLocal`
 *   refreshes that worktree; older code refreshes the whole board, as its server did.
 * - fetch: the refresh after an action on a whole clone (push, pull, fetch), refreshed the same way.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    src: { type: "string", default: fileURLToPath(new URL("../src", import.meta.url)) },
    sizes: { type: "string", default: "10,50,100" },
    runs: { type: "string", default: "5" },
  },
});
const src = path.resolve(values.src);
const sizes = values.sizes.split(",").map(Number);
const runs = Number(values.runs);

type Scope = "worktree" | "clone" | "layout";
interface BoardLike {
  run(slice: "local"): Promise<void>;
  refreshLocal?: (paths: string[], scope: Scope) => Promise<void>;
}
const { Board } = (await import(pathToFileURL(path.join(src, "server", "board.ts")).href)) as {
  Board: new (config: unknown, cache: unknown, ci: unknown) => BoardLike;
};
const { Cache, normaliseConfig } = (await import(pathToFileURL(path.join(src, "server", "config.ts")).href)) as {
  Cache: new (file: string) => unknown;
  normaliseConfig: (raw: unknown) => unknown;
};

const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
// git reports resolved paths, and the board names worktrees by them
const work = realpathSync(mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "redpaw-bench-")));
const bin = path.join(work, "bin");
const log = path.join(work, "git-calls.log");
mkdirSync(bin);
writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho x >> "${log}"\nexec "${realGit}" "$@"\n`);
chmodSync(path.join(bin, "git"), 0o755);
writeFileSync(log, "");
const realPath = process.env.PATH ?? "";

/** Setup commands use the real git directly, so they are never counted. */
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    realGit,
    ["-c", "user.name=b", "-c", "user.email=b@example.com", "-c", "commit.gpgsign=false", ...args],
    {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
    },
  );
const calls = () => readFileSync(log, "utf8").length / 2; // one "x\n" per process
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (numbers: number[]) => [...numbers].sort((a, b) => a - b)[Math.floor(numbers.length / 2)] ?? 0;

interface BoardFiles {
  repos: string;
  worktreeCount: number;
  clone: string;
  linked: string;
}

function buildBoard(size: number): BoardFiles {
  const dir = path.join(work, `board-${size}`);
  const seed = path.join(dir, "seed");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main", seed);
  writeFileSync(path.join(seed, "a.txt"), "one\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "first");
  git(dir, "clone", "-q", "--bare", seed, "upstream.git");
  const repos = path.join(dir, "repos");
  let worktreeCount = 0;
  for (let index = 0; index < size; index += 1) {
    const name = `repo-${String(index).padStart(3, "0")}`;
    const clone = path.join(repos, name);
    git(dir, "clone", "-q", "upstream.git", clone);
    worktreeCount += 1;
    if (index % 3 === 0) {
      git(
        clone,
        "worktree",
        "add",
        "-q",
        "--track",
        "-b",
        "feature",
        path.join(dir, "wt", `${name}-feature`),
        "origin/main",
      );
      git(
        clone,
        "worktree",
        "add",
        "-q",
        "--no-track",
        "-b",
        "agent",
        path.join(dir, "wt", `${name}-agent`),
        "origin/main",
      );
      worktreeCount += 2;
    }
    if (index % 4 === 0) writeFileSync(path.join(clone, "a.txt"), "changed\n");
  }
  return {
    repos,
    worktreeCount,
    clone: path.join(repos, "repo-000"),
    linked: path.join(dir, "wt", "repo-000-agent"),
  };
}

const newBoard = (files: BoardFiles): BoardLike =>
  new Board(normaliseConfig({ roots: [files.repos] }), new Cache(":memory:"), { listRuns: async () => [] });

/** Run `action` and answer the git processes it started and the milliseconds it took. */
async function measure(action: () => Promise<void>): Promise<{ processes: number; ms: number }> {
  const before = calls();
  const start = performance.now();
  await action();
  return { processes: calls() - before, ms: performance.now() - start };
}

type Row = Record<"full" | "tick" | "commit" | "fetch", { processes: number; ms: number }>;

async function measureAll(files: BoardFiles, count: boolean): Promise<Row> {
  process.env.PATH = count ? `${bin}${path.delimiter}${realPath}` : realPath;
  const repeat = count ? 1 : runs;
  const samples: Record<keyof Row, { processes: number; ms: number }[]> = { full: [], tick: [], commit: [], fetch: [] };
  let board: BoardLike = newBoard(files);
  for (let run = 0; run < repeat; run += 1) {
    board = newBoard(files);
    samples.full.push(await measure(() => board.run("local")));
  }
  for (let run = 0; run < repeat; run += 1) samples.tick.push(await measure(() => board.run("local")));
  for (let run = 0; run < repeat; run += 1) {
    git(files.linked, "commit", "-q", "--allow-empty", "-m", `work ${run}`);
    samples.commit.push(await measure(() => board.refreshLocal?.([files.linked], "worktree") ?? board.run("local")));
  }
  for (let run = 0; run < repeat; run += 1) {
    samples.fetch.push(await measure(() => board.refreshLocal?.([files.clone], "clone") ?? board.run("local")));
  }
  process.env.PATH = realPath;
  const pick = (key: keyof Row) => ({
    processes: median(samples[key].map((sample) => sample.processes)),
    ms: median(samples[key].map((sample) => sample.ms)),
  });
  return { full: pick("full"), tick: pick("tick"), commit: pick("commit"), fetch: pick("fetch") };
}

try {
  console.log(`src: ${src}`);
  console.log(`git: ${execFileSync(realGit, ["--version"], { encoding: "utf8" }).trim()}, ${os.cpus().length} cpus`);
  console.log("");
  console.log("| repos | worktrees | full: procs / ms | tick: procs / ms | commit: procs / ms | fetch: procs / ms |");
  console.log("| ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const size of sizes) {
    const files = buildBoard(size);
    // a clone changed in the last two seconds is read from scratch (see layoutStamp in git.ts);
    // a board in use has not just been created, so wait that out before measuring
    await sleep(2_500);
    const counted = await measureAll(files, true);
    const timed = await measureAll(files, false);
    const cell = (key: keyof Row) => `${counted[key].processes} / ${timed[key].ms.toFixed(0)}`;
    console.log(
      `| ${size} | ${files.worktreeCount} | ${cell("full")} | ${cell("tick")} | ${cell("commit")} | ${cell("fetch")} |`,
    );
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
