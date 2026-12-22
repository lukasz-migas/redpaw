/**
 * Watches the git folders of the clones on the board (ADR 0006), so a commit, a branch switch, a
 * fetch or a new worktree made in a terminal or by an agent shows within a second. Only what git
 * keeps about refs, HEAD and the index is watched, never `objects` or the working files: an
 * unstaged edit still waits for the local poll, which also covers any folder that cannot be watched.
 */

import { existsSync, type FSWatcher, watch } from "node:fs";
import path from "node:path";

/** Git writes several files for one action; they are read once, this long after the first. */
const SETTLE_MS = 300;
/** A clone that keeps changing (a rebase, a fetch of many branches) is reported at most this often. */
const GAP_MS = 3_000;

/** Whether a changed file says nothing about the state of the clone: a lock, or what a fetch did last. */
function isNoise(file: string): boolean {
  const name = path.basename(file);
  return name.endsWith(".lock") || name === "FETCH_HEAD" || name === "gc.log" || name === "gc.pid";
}

interface Watched {
  /** By folder; null for one that cannot be watched, which is not tried again while it exists. */
  folders: Map<string, FSWatcher | null>;
  timer: NodeJS.Timeout | null;
  reportedAt: number;
}

export class GitWatcher {
  private readonly clones = new Map<string, Watched>();
  private readonly onChange: (clone: string) => void;

  /** `onChange` gets the main path of a clone whose git folder changed. */
  constructor(onChange: (clone: string) => void) {
    this.onChange = onChange;
  }

  /** Watch exactly these clones: the shared git folder of each by its main path. */
  sync(gitDirs: ReadonlyMap<string, string>): void {
    for (const [clone, watched] of this.clones) if (!gitDirs.has(clone)) this.drop(clone, watched);
    for (const [clone, common] of gitDirs) {
      let watched = this.clones.get(clone);
      if (!watched) {
        watched = { folders: new Map(), timer: null, reportedAt: 0 };
        this.clones.set(clone, watched);
      }
      const wanted = new Map([
        [common, false],
        [path.join(common, "refs"), true],
        [path.join(common, "worktrees"), true],
      ]);
      for (const [folder, watcher] of watched.folders) {
        if (wanted.has(folder) && existsSync(folder)) continue;
        watcher?.close();
        watched.folders.delete(folder);
      }
      for (const [folder, recursive] of wanted) {
        if (watched.folders.has(folder) || !existsSync(folder)) continue;
        watched.folders.set(folder, this.open(clone, watched, folder, recursive));
      }
    }
  }

  /** Stop watching everything. */
  close(): void {
    this.sync(new Map());
  }

  private open(clone: string, watched: Watched, folder: string, recursive: boolean): FSWatcher | null {
    try {
      const watcher = watch(folder, { recursive, persistent: false }, (_event, file) => {
        if (file === null || !isNoise(file)) this.changed(clone, watched);
      });
      watcher.on("error", () => {
        watcher.close();
        if (watched.folders.get(folder) === watcher) watched.folders.set(folder, null);
      });
      return watcher;
    } catch {
      // out of watches, or a file system without them: the poll still reads this clone
      return null;
    }
  }

  private changed(clone: string, watched: Watched): void {
    if (watched.timer || this.clones.get(clone) !== watched) return;
    const wait = Math.max(SETTLE_MS, watched.reportedAt + GAP_MS - Date.now());
    watched.timer = setTimeout(() => {
      watched.timer = null;
      watched.reportedAt = Date.now();
      this.onChange(clone);
    }, wait);
    watched.timer.unref();
  }

  private drop(clone: string, watched: Watched): void {
    if (watched.timer) clearTimeout(watched.timer);
    for (const watcher of watched.folders.values()) watcher?.close();
    this.clones.delete(clone);
  }
}
