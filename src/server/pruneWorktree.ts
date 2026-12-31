/** Read-only checks for the submodule exception to ordinary worktree removal. */

import type { Stats } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { git, NO_PROMPT_ENV } from "./git.ts";

const INSPECT_ENV = { ...NO_PROMPT_ENV, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" };
const OPERATION_FILES = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_START",
  "rebase-apply",
  "rebase-merge",
  "sequencer",
  "index.lock",
];
/** T3 Code snapshots each agent turn here, in submodules too, even when nothing changed. */
const AGENT_CHECKPOINTS = "refs/t3/*/checkpoints/*";

async function statIfPresent(directory: string): Promise<Stats | null> {
  try {
    return await lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

/** Git can retain a submodule repository after deinit or after its gitlink has gone. */
async function checkModuleStorage(directory: string, inspected: Set<string>): Promise<void> {
  const stat = await statIfPresent(directory);
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error(`unverified submodule storage at ${directory}`);
  for (const entry of await readdir(directory)) {
    const child = path.join(directory, entry);
    if (!inspected.has(child)) {
      if (![...inspected].some((gitDir) => gitDir.startsWith(child + path.sep))) {
        throw new Error(`unverified submodule repository at ${child}`);
      }
      await checkModuleStorage(child, inspected);
    }
  }
}

/** Check the checkout and all Git repositories its removal would delete. */
async function checkCheckout(root: string, directory: string, parentModules?: string): Promise<string> {
  const name = parentModules ? `Submodule ${JSON.stringify(path.relative(root, directory))}` : "The worktree";
  const problem = (reason: string): Error => new Error(`${name}: ${reason}`);
  const read = async (args: string[], okCodes?: number[], onStdout?: (chunk: Buffer) => void): Promise<string> => {
    try {
      return await git(directory, args, { env: INSPECT_ENV, okCodes, onStdout });
    } catch (error) {
      throw problem(error instanceof Error ? error.message : String(error));
    }
  };
  const [top, gitDir, commonDir, extra] = (
    await read(["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"])
  )
    .trimEnd()
    .split("\n");
  if (!top || !gitDir || !commonDir || extra !== undefined || (await realpath(top)) !== directory) {
    throw problem("could not identify its Git repository");
  }
  const storage = await realpath(gitDir);
  const modules = path.join(storage, "modules");
  const adminFiles = await readdir(storage);
  if (adminFiles.some((file) => OPERATION_FILES.includes(file))) throw problem("a Git operation is in progress");
  if (parentModules) {
    if (
      storage !== (await realpath(commonDir)) ||
      (storage !== path.join(directory, ".git") && !storage.startsWith(parentModules + path.sep)) ||
      adminFiles.includes("worktrees")
    ) {
      throw problem("its Git repository uses a separate or shared worktree layout");
    }
    if (await read(["rev-parse", "--verify", "-q", "refs/stash"], [1])) throw problem("it has a stash");
    // --exclude applies only to the --all after it, so work on HEAD or in a reflog still counts
    const local = ["HEAD", `--exclude=${AGENT_CHECKPOINTS}`, "--all", "--reflog"];
    if (await read(["rev-list", "-1", ...local, "--not", "--remotes"])) {
      throw problem("it has Git history outside its remote-tracking branches");
    }
  }

  const decoder = new StringDecoder("utf8");
  const gitlinks: string[] = [];
  let remainder = "";
  let unverified: string | undefined;
  await read(["ls-files", "-v", "--stage", "-z"], undefined, (chunk) => {
    if (unverified !== undefined) return;
    const records = (remainder + decoder.write(chunk)).split("\0");
    remainder = records.pop() ?? "";
    for (const record of records) {
      if (record[0] === "H" && !record.startsWith("H 160000 ")) continue;
      const file = record.slice(record.indexOf("\t") + 1);
      if (record[0] !== "H") {
        unverified = file;
        return;
      }
      gitlinks.push(file);
    }
  });
  if (unverified !== undefined) throw problem(`could not verify the index entry for ${JSON.stringify(unverified)}`);
  if (remainder || decoder.end()) throw problem("Git's index listing was incomplete");

  const inspected = new Set<string>();
  for (const file of gitlinks) {
    const child = path.join(directory, file);
    const stat = await statIfPresent(child);
    if (!stat) continue;
    if (!stat.isDirectory() || (await realpath(child)) !== child) {
      throw problem(`could not verify submodule ${JSON.stringify(file)}`);
    }
    const entries = await readdir(child);
    if (entries.length === 0) continue;
    if (!entries.includes(".git")) throw problem(`submodule ${JSON.stringify(file)} contains files without a checkout`);
    inspected.add(await checkCheckout(root, child, modules));
  }
  await checkModuleStorage(modules, inspected);

  // Visit children first so the refusal names the actual submodule, even when it is nested.
  const status = await read([
    "-c",
    "core.fsmonitor=false",
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  if (status) throw problem(`modified or untracked files (${JSON.stringify(status.split("\0", 1)[0]?.slice(3))})`);
  if (!parentModules && inspected.size === 0) throw problem("no initialized submodule could be verified");
  return storage;
}

/** Refuse a forced removal unless the worktree and its submodules can be safely discarded. */
export async function checkSubmoduleWorktree(worktree: string): Promise<void> {
  const root = await realpath(worktree);
  await checkCheckout(root, root);
}
