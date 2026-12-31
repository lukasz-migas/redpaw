/**
 * Work that is easy to forget, across every clone: branches with commits on no remote, stashes,
 * changes nobody touched for a while, and branches already merged. Shown on the attention tab.
 */

import { Archive, GitBranch, GitMerge, Hourglass } from "lucide-react";
import { lazy, Suspense, useRef, useState } from "react";
import { inGroup } from "../../shared/groups.ts";
import type { ForgottenRepo, RepoGroup, StashEntry } from "../../shared/types.ts";
import { ago, useConfig, useForgotten } from "../api.ts";
import { repoHref } from "../route.ts";
import { ErrorText } from "./form.tsx";

const StashDialog = lazy(() => import("./StashDialog.tsx").then((module) => ({ default: module.StashDialog })));

/** The row key of a clone, as the board names it: its GitHub slug, else its path. */
function keyOf(repo: ForgottenRepo): string {
  return repo.slug?.toLowerCase() ?? repo.path;
}

/** One line per kind of forgotten work in a clone. */
export function forgottenLines(
  repo: ForgottenRepo,
  now: number,
): { kind: keyof typeof ICON; text: string; stash?: StashEntry }[] {
  const lines: ReturnType<typeof forgottenLines> = [];
  for (const branch of repo.unpushed) {
    lines.push({
      kind: "unpushed",
      text: `${branch.branch}: ${branch.ahead} commit${branch.ahead === 1 ? "" : "s"} on no remote, last ${ago(branch.date, now)} ago${branch.checkedOut ? "" : " (not checked out)"}`,
    });
  }
  for (const stash of repo.stashes) {
    lines.push({ kind: "stashes", stash, text: `${stash.name}: ${stash.message}, ${ago(stash.date, now)} old` });
  }
  for (const worktree of repo.stale) {
    lines.push({
      kind: "stale",
      text: `${worktree.branch ?? "detached"}: ${worktree.files} changed file${worktree.files === 1 ? "" : "s"}, untouched for ${ago(worktree.changedAt, now)}`,
    });
  }
  if (repo.merged.length > 0) {
    lines.push({ kind: "merged", text: `Merged, can be deleted: ${repo.merged.join(", ")}` });
  }
  return lines;
}

const ICON = { unpushed: GitBranch, stashes: Archive, stale: Hourglass, merged: GitMerge } as const;

/**
 * Forgotten work on the attention tab: unpushed branches, stashes, old changes and merged branches,
 * of the repos of `group` when one is picked.
 */
export function ForgottenWork({ now, group = null }: { now: number; group?: RepoGroup | null }) {
  const kinds = useConfig()?.forgottenKinds ?? [];
  const forgotten = useForgotten(kinds.length > 0);
  const [selected, setSelected] = useState<{ clone: string; stash: StashEntry } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const repos = (forgotten.data ?? []).filter((repo) => !group || inGroup(group, keyOf(repo)));
  const list = repos.length > 0 && (
    <section className="min-w-0 space-y-2">
      <h2 className="flex min-h-9 items-center text-base font-semibold tracking-tight">Forgotten work</h2>
      <ul className="divide-y overflow-hidden rounded-lg border bg-card">
        {repos.map((repo) => (
          <li key={repo.path} className="px-3 py-2.5 sm:px-4">
            <a href={repoHref(keyOf(repo))} className="block truncate rounded-sm text-sm font-medium hover:underline">
              {repo.slug ?? repo.name}
            </a>
            {repo.stashes.length > 0 && (
              <p className="truncate text-xs text-muted-foreground" title={repo.path}>
                {repo.path}
              </p>
            )}
            {forgottenLines(repo, now).map(({ kind, text, stash }) => {
              const Icon = ICON[kind];
              const label = (
                <>
                  <Icon className="size-3 shrink-0" />
                  <span className="truncate">{text}</span>
                </>
              );
              const style =
                "flex w-full items-center gap-1.5 rounded-sm text-left text-xs text-muted-foreground hover:bg-accent/60";
              return stash ? (
                <button
                  key={`${stash.oid}:${stash.name}`}
                  type="button"
                  aria-haspopup="dialog"
                  className={`${style} min-h-8`}
                  title={text}
                  onClick={(event) => {
                    trigger.current = event.currentTarget;
                    setSelected({ clone: repo.path, stash });
                  }}
                >
                  {label}
                </button>
              ) : (
                <a key={text} href={repoHref(keyOf(repo))} className={`${style} py-0.5`}>
                  {label}
                </a>
              );
            })}
          </li>
        ))}
      </ul>
    </section>
  );
  return (
    <>
      {kinds.length > 0 && (forgotten.error ? <ErrorText error={forgotten.error} /> : list)}
      {selected && (
        <Suspense
          fallback={
            <p role="status" className="text-sm text-muted-foreground">
              Loading stash recovery
            </p>
          }
        >
          <StashDialog
            clone={selected.clone}
            stash={selected.stash}
            onClose={() => setSelected(null)}
            onFocusReturn={() => trigger.current?.focus()}
          />
        </Suspense>
      )}
    </>
  );
}
