/**
 * The changes the server pushes to open pages. The local clones and the GitHub repos go per repo,
 * so one pull request changing sends that repo, not the whole board.
 */

import type { LocalRepo, RemoteRepo, Snapshot } from "./types.ts";

/** Changes to `Snapshot.local`: the clones that are new or changed, by path. */
export interface LocalChanges {
  changed: LocalRepo[];
  /** Every clone's path in order, sent only when a clone came, went or moved. */
  paths?: string[];
}

/** Changes to `Snapshot.remote`, by lower-cased slug: the repos that are new or changed, and those gone. */
export interface RemoteChanges {
  changed: Record<string, RemoteRepo>;
  removed: string[];
}

/** A change to the snapshot: the other parts whole, the clones and GitHub repos as changes. */
export type SnapshotPatch = Omit<Partial<Snapshot>, "local" | "remote"> & {
  localChanges?: LocalChanges;
  remoteChanges?: RemoteChanges;
};

/** The snapshot with `patch` applied. Repos the patch leaves alone keep their objects. */
export function applyPatch(snapshot: Snapshot, patch: SnapshotPatch): Snapshot {
  const { localChanges, remoteChanges, ...rest } = patch;
  const next: Snapshot = { ...snapshot, ...rest };
  if (localChanges) {
    const byPath = new Map(snapshot.local.map((repo) => [repo.path, repo]));
    for (const repo of localChanges.changed) byPath.set(repo.path, repo);
    next.local = localChanges.paths
      ? localChanges.paths.flatMap((path) => byPath.get(path) ?? [])
      : snapshot.local.map((repo) => byPath.get(repo.path) ?? repo);
  }
  if (remoteChanges) {
    const remote = { ...snapshot.remote, ...remoteChanges.changed };
    for (const key of remoteChanges.removed) delete remote[key];
    next.remote = remote;
  }
  return next;
}

/**
 * One patch with the effect of `first` followed by `second`, for a page that could not take
 * `second` while `first` was still on its way.
 */
export function mergePatches(first: SnapshotPatch, second: SnapshotPatch): SnapshotPatch {
  const merged: SnapshotPatch = { ...first, ...second };
  const [a, b] = [first.localChanges, second.localChanges];
  if (a && b) {
    const byPath = new Map(a.changed.map((repo) => [repo.path, repo]));
    for (const repo of b.changed) byPath.set(repo.path, repo);
    const paths = b.paths ?? a.paths;
    const kept = paths ? new Set(paths) : null;
    const changed = [...byPath.values()].filter((repo) => !kept || kept.has(repo.path));
    merged.localChanges = paths ? { changed, paths } : { changed };
  }
  const [x, y] = [first.remoteChanges, second.remoteChanges];
  if (x && y) {
    const changed = { ...x.changed, ...y.changed };
    for (const key of y.removed) delete changed[key];
    const removed = new Set([...x.removed.filter((key) => !(key in y.changed)), ...y.removed]);
    merged.remoteChanges = { changed, removed: [...removed] };
  }
  return merged;
}
