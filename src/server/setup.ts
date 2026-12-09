/** First-run checks: are git and gh installed and logged in, and where are the user's clones. */

import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FolderSuggestion, SetupTools } from "../shared/types.ts";
import { aiStatus } from "./ai.ts";
import { scanRoot } from "./git.ts";

/** Common places for folders of clones, relative to the home folder, in the order they are offered. */
export const COMMON_FOLDERS = ["Documents/GitHub", "code", "dev", "src", "projects"];

/** Whether `command args` runs and exits with 0. */
function succeeds(command: string, args: string[]): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    execFile(command, args, { timeout: 10_000 }, (error) => resolve(!error));
  });
}

/**
 * The common folders under `home` that hold at least one git clone directly inside, with how many.
 * A folder reached twice (one is a link to the other) is listed once.
 */
export async function suggestFolders(home: string = os.homedir()): Promise<FolderSuggestion[]> {
  const found = await Promise.all(
    COMMON_FOLDERS.map(async (relative) => {
      const folder = path.join(home, relative);
      const real = await realpath(folder).catch(() => null);
      return real ? { path: folder, real, repos: (await scanRoot(folder)).length } : null;
    }),
  );
  const seen = new Set<string>();
  return found.flatMap((item) => {
    if (!item || item.repos === 0 || seen.has(item.real)) return [];
    seen.add(item.real);
    return [{ path: item.path, repos: item.repos }];
  });
}

/** Whether git, gh (and its login) and the AI CLIs are found on this machine. */
export async function setupTools(): Promise<SetupTools> {
  const [git, gh, ghLoggedIn, ai] = await Promise.all([
    succeeds("git", ["--version"]),
    succeeds("gh", ["--version"]),
    // the same command the GitHub client gets its token from; the token itself is not kept here
    succeeds("gh", ["auth", "token"]),
    aiStatus(),
  ]);
  return { git, gh, ghLoggedIn: gh && ghLoggedIn, ai };
}
