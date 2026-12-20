/**
 * Work that is easy to forget, across every clone: branches with commits on no remote, stashes,
 * changes nobody touched for a while, and branches already merged. Shown on the attention tab.
 */

import { Archive, GitBranch, GitMerge, Hourglass } from "lucide-react";
import { inGroup } from "../../shared/groups.ts";
import type { ForgottenRepo, RepoGroup } from "../../shared/types.ts";
import { ago, useConfig, useForgotten } from "../api.ts";
import { repoHref } from "../route.ts";
import { ErrorText } from "./form.tsx";

/** The row key of a clone, as the board names it: its GitHub slug, else its path. */
function keyOf(repo: ForgottenRepo): string {
  return repo.slug?.toLowerCase() ?? repo.path;
}

/** One line per kind of forgotten work in a clone. */
export function forgottenLines(repo: ForgottenRepo, now: number): { kind: string; text: string }[] {
  const lines: { kind: string; text: string }[] = [];
  for (const branch of repo.unpushed) {
    lines.push({
      kind: "unpushed",
      text: `${branch.branch}: ${branch.ahead} commit${branch.ahead === 1 ? "" : "s"} on no remote, last ${ago(branch.date, now)} ago${branch.checkedOut ? "" : " (not checked out)"}`,
    });
  }
  for (const stash of repo.stashes) {
    lines.push({ kind: "stashes", text: `${stash.name}: ${stash.message}, ${ago(stash.date, now)} old` });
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
  if (kinds.length === 0) return null;
  if (forgotten.error) return <ErrorText error={forgotten.error} />;
  const repos = (forgotten.data ?? []).filter((repo) => !group || inGroup(group, keyOf(repo)));
  if (repos.length === 0) return null;
  return (
    <section className="min-w-0 space-y-2">
      <h2 className="flex min-h-9 items-center text-base font-semibold tracking-tight">Forgotten work</h2>
      <ul className="divide-y overflow-hidden rounded-lg border bg-card">
        {repos.map((repo) => (
          <li key={repo.path}>
            <a
              href={repoHref(keyOf(repo))}
              className="block min-h-11 space-y-0.5 px-3 py-2.5 text-sm hover:bg-accent/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-4"
            >
              <span className="block truncate font-medium">{repo.slug ?? repo.name}</span>
              {forgottenLines(repo, now).map((line) => {
                const Icon = ICON[line.kind as keyof typeof ICON];
                return (
                  <span key={line.text} className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Icon className="size-3 shrink-0" />
                    <span className="truncate">{line.text}</span>
                  </span>
                );
              })}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
