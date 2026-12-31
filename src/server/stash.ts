/** Preview and recover a stash by its full object ID in one local clone. */

import type { Stats } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import type {
  LocalRepo,
  StashApplyResult,
  StashDiff,
  StashEntry,
  StashFile,
  StashPreview,
  StashTarget,
} from "../shared/types.ts";
import { parseCommitFiles } from "./commits.ts";
import { git, NO_PROMPT_ENV, parseStatus, parseWorktreeList } from "./git.ts";
import { parseChanges } from "./gitActions.ts";
import { Refusal } from "./history.ts";

const STASH_ENV = { ...NO_PROMPT_ENV, GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1" };
const DIFF = ["diff-tree", "--no-commit-id", "-r", "--no-color", "--no-ext-diff", "--no-textconv"];
const STATUS = ["status", "--porcelain=v2", "--untracked-files=all", "--ignore-submodules=none"];
const OPERATIONS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_START",
  "rebase-apply",
  "rebase-merge",
  "sequencer",
  "index.lock",
];
const MAX_PATCH_BYTES = 256 * 1024;

/** Whether a request supplies a full Git object ID. */
export function isStashOid(oid: unknown): oid is string {
  return typeof oid === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid);
}

/** The stash reflog of a clone, newest first. */
export async function listStashes(clone: string): Promise<StashEntry[]> {
  const out = await git(
    clone,
    ["stash", "list", "--no-color", "--no-show-signature", "--format=%gd%x00%H%x00%cI%x00%gs"],
    {
      env: STASH_ENV,
    },
  );
  return out.split("\n").flatMap((line) => {
    const [name = "", oid, date = "", message = ""] = line.split("\0");
    return isStashOid(oid) ? [{ name, oid, date, message }] : [];
  });
}

async function resolveStash(clone: string, oid: string): Promise<StashEntry> {
  const stash = (await listStashes(clone)).find((entry) => entry.oid === oid);
  if (!stash) throw new Refusal("The previewed stash is no longer in this clone's stash list. Reopen Forgotten work.");
  return stash;
}

/** Resolve the Git storage shared by the clone's worktrees, including when the main repo is bare. */
async function cloneStorage(clone: string): Promise<string> {
  const [dir, prefix, end, extra] = (
    await git(clone, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-prefix"], { env: STASH_ENV })
  ).split("\n");
  if (!dir || prefix !== "" || end !== "" || extra !== undefined) {
    throw new Refusal("Could not identify the selected clone");
  }
  return realpath(dir);
}

async function cloneLayout(clone: string): Promise<{ storage: string; paths: Set<string> }> {
  const [storage, worktrees] = await Promise.all([
    cloneStorage(clone),
    git(clone, ["worktree", "list", "--porcelain"], { env: STASH_ENV }),
  ]);
  const paths = new Set(
    parseWorktreeList(worktrees)
      .filter((entry) => !entry.bare && !entry.prunable)
      .map((entry) => entry.path),
  );
  return { storage, paths };
}

/** One comparison for tracked changes and, when present, another for the stored untracked tree. */
async function stashTrees(clone: string, oid: string): Promise<{ refs: string[]; untracked: boolean }[]> {
  const [commit, base, index, untracked, extra] = (
    await git(clone, ["rev-list", "--parents", "-n", "1", oid, "--"], { env: STASH_ENV })
  )
    .trim()
    .split(" ");
  if (commit !== oid || !base || !index || extra) {
    throw new Refusal("The selected object does not have the parents of a stash");
  }
  return [
    { refs: ["-M", base, oid], untracked: false },
    ...(untracked ? [{ refs: ["--root", untracked], untracked: true }] : []),
  ];
}

async function stashFiles(clone: string, refs: string[], untracked: boolean): Promise<StashFile[]> {
  const out = await git(clone, [...DIFF, "--name-status", "-z", ...refs, "--"], { env: STASH_ENV });
  return parseCommitFiles(out, "").map(({ path, kind, from }) => ({
    path,
    kind: untracked ? "untracked" : kind,
    ...(from ? { from } : {}),
  }));
}

/** Check a stored untracked path without following a symlink at the file itself. */
async function storedPathStatus(directory: string, file: string): Promise<Stats | null> {
  try {
    return await lstat(path.join(directory, file));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

async function targetStatus(layout: Awaited<ReturnType<typeof cloneLayout>>, directory: string): Promise<StashTarget> {
  if (!layout.paths.has(directory)) throw new Refusal("Choose a registered worktree in the same clone as the stash");
  const [top, admin, common, end, extra] = (
    await git(
      directory,
      ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
      { env: STASH_ENV },
    )
  ).split("\n");
  if (
    !top ||
    !admin ||
    !common ||
    end !== "" ||
    extra !== undefined ||
    (await realpath(top)) !== (await realpath(directory)) ||
    (await realpath(common)) !== layout.storage
  ) {
    throw new Refusal("Choose a worktree in the same clone as the stash");
  }
  const operations = await readdir(admin);
  const output = await git(directory, [...STATUS, "--branch"], { env: STASH_ENV });
  const { branch, changed, untracked, conflicted } = parseStatus(output);
  const head = /^# branch\.oid ([0-9a-f]+)$/m.exec(output)?.[1] ?? null;
  const unavailable = !head
    ? "This worktree has no commits"
    : OPERATIONS.some((operation) => operations.includes(operation))
      ? "A Git operation is already in progress in this worktree"
      : undefined;
  return { path: directory, branch, head, changed, untracked, conflicted, unavailable };
}

/** Read the exact stash's files and the current status of worktrees in its clone. */
export async function previewStash(repo: LocalRepo, oid: string): Promise<StashPreview> {
  const layout = await cloneLayout(repo.path);
  const stash = await resolveStash(repo.path, oid);
  const trees = await stashTrees(repo.path, stash.oid);
  const [files, targets] = await Promise.all([
    Promise.all(trees.map(({ refs, untracked }) => stashFiles(repo.path, refs, untracked))),
    Promise.all(
      repo.worktrees.map(async ({ path }) => {
        try {
          return await targetStatus(layout, path);
        } catch (error) {
          const unavailable = error instanceof Error ? error.message : String(error);
          return { path, branch: null, head: null, changed: 0, untracked: 0, conflicted: 0, unavailable };
        }
      }),
    ),
  ]);
  return { stash, files: files.flat(), targets };
}

/** Read a bounded patch from the selected stash, never from the live worktree. */
export async function stashFileDiff(clone: string, oid: string, file: string, untracked: boolean): Promise<StashDiff> {
  await cloneStorage(clone);
  const stash = await resolveStash(clone, oid);
  const tree = (await stashTrees(clone, stash.oid)).find((tree) => tree.untracked === untracked);
  const change = tree && (await stashFiles(clone, tree.refs, untracked)).find((change) => change.path === file);
  if (!tree || !change) throw new Refusal("This file is not in the selected stash");
  // Escaping the first character also forces glob matching, so a directory of this name cannot match its children.
  const paths = (change.from ? [change.from, file] : [file]).map(
    (name) => `:(glob)${name.replace(/^.|[[\]\\*?]/gsu, "\\$&")}`,
  );
  let bytes = 0;
  const chunks: Buffer[] = [];
  await git(clone, [...DIFF, "-p", "--src-prefix=a/", "--dst-prefix=b/", ...tree.refs, "--", ...paths], {
    env: { ...STASH_ENV, GIT_LITERAL_PATHSPECS: "0" },
    onStdout: (chunk) => {
      bytes += chunk.length;
      if (bytes <= MAX_PATCH_BYTES) chunks.push(chunk);
    },
  });
  const tooLarge = bytes > MAX_PATCH_BYTES;
  return { patch: tooLarge ? "" : Buffer.concat(chunks).toString(), tooLarge };
}

/** A failed apply can still leave changes or conflicted files. */
export class StashApplyError extends Error {
  readonly result: StashApplyResult;

  constructor(result: StashApplyResult & { error: string }) {
    super(result.error);
    this.result = result;
  }
}

type StashCheckout = Pick<StashTarget, "path" | "head" | "branch">;

async function checkTarget(clone: string, target: StashCheckout): Promise<void> {
  const status = await targetStatus(await cloneLayout(clone), target.path);
  if (status.unavailable) throw new Refusal(status.unavailable);
  if (status.head !== target.head || status.branch !== target.branch) {
    throw new Refusal("The target checkout changed. Reopen the stash and review the worktree.");
  }
  if (status.changed + status.untracked + status.conflicted > 0) {
    throw new Refusal("The target worktree has changes. Choose a clean worktree.");
  }
}

/** Apply a stash in a claimed worktree, after checking the preview, without dropping the entry. */
export async function recoverStash(clone: string, oid: string, target: StashCheckout): Promise<StashApplyResult> {
  const directory = target.path;
  await checkTarget(clone, target);
  const stash = await resolveStash(clone, oid);
  const untracked = (await stashTrees(clone, stash.oid)).find((tree) => tree.untracked);
  const stored = untracked ? await stashFiles(clone, untracked.refs, true) : [];
  const missing = (
    await Promise.all(stored.map(async ({ path: file }) => ((await storedPathStatus(directory, file)) ? [] : [file])))
  ).flat();
  // The scan can take time, and Git commands outside Redpaw do not take its worktree lock.
  await resolveStash(clone, stash.oid);
  await checkTarget(clone, target);
  const result: StashApplyResult = { path: directory, files: [] };
  try {
    await git(directory, ["stash", "apply", stash.oid], { env: STASH_ENV, group: true, timeout: 120_000 });
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  }
  try {
    result.files = parseChanges(await git(directory, [...STATUS, "-z"], { env: STASH_ENV }));
    // Git status skips ignored files, which are also stored in the untracked tree by stash --all.
    const listed = new Set(result.files.map((file) => file.path));
    const restored = await Promise.all(
      missing
        .filter((file) => !listed.has(file))
        .map(async (file) => {
          const stat = await storedPathStatus(directory, file);
          return stat?.isFile() || stat?.isSymbolicLink()
            ? [{ path: file, kind: "untracked" as const, staged: false }]
            : [];
        }),
    );
    result.files.push(...restored.flat());
  } catch (error) {
    result.statusError = error instanceof Error ? error.message : String(error);
  }
  if (result.error !== undefined) throw new StashApplyError({ ...result, error: result.error });
  return result;
}
