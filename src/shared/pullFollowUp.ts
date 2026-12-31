import type { CommitFile } from "./types.ts";

export interface FollowUpCommit {
  sha: string;
  subject: string;
}

/** A local change requested from a merged pull request. */
export interface FollowUpRequest {
  kind: "revert" | "backport";
  headSha: string;
  target: string;
  branch: string;
  commits: string[];
}

/** The exact original changes shown before Git starts applying them. */
export interface FollowUpPlan {
  targetSha: string;
  ref: string;
  path: string;
  changes: (FollowUpCommit & { before: string; files: CommitFile[] })[];
  confirmation: string;
}

/** The new worktree, including recovery information when Git stops in it. */
export interface FollowUpResult {
  path: string;
  status: "ready" | "conflict" | "stopped";
  files: string[];
  conflicts: string[];
  error: string | null;
}
