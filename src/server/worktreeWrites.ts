/** Coordinate foreground and background Git writes to the same worktree. */
import { Refusal } from "./history.ts";

export const WORKTREE_BUSY = "Another Git operation is already in progress in this worktree";

const claimed = new Set<string>();

/** Reserve a worktree, returning its release function or null if already claimed. */
export function claimWorktree(path: string): (() => void) | null {
  if (claimed.has(path)) return null;
  claimed.add(path);
  return () => {
    claimed.delete(path);
  };
}

/** Run one write under the worktree claim, refusing overlaps. */
export async function withWorktree<T>(path: string, work: () => Promise<T>): Promise<T> {
  const release = claimWorktree(path);
  if (!release) throw new Refusal(WORKTREE_BUSY);
  try {
    return await work();
  } finally {
    release();
  }
}
