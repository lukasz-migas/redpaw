/**
 * One worktree on the repo page, with its local actions (switch branch, push, pull, create a pull
 * request, open in) and its uncommitted changes.
 */

import { useMutation } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ChevronsUpDown, Code, GitPullRequestArrow, Terminal } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { hasLocalWork } from "../../shared/board.ts";
import type { LocalRepo, WorktreeState } from "../../shared/types.ts";
import { post } from "../api.ts";
import { tracked } from "../toast.ts";
import { BranchDialog } from "./BranchDialog.tsx";
import { WorkChips } from "./status.tsx";
import { WorktreeChanges } from "./WorktreeChanges.tsx";

export function WorktreeRow({
  repo,
  worktree,
  onCreatePull,
}: {
  repo: LocalRepo;
  worktree: WorktreeState;
  /** Open the new pull request dialog; missing when the branch cannot have one. */
  onCreatePull?: () => void;
}) {
  const [branching, setBranching] = useState(false);
  const branchLabel = worktree.branch ?? `detached ${worktree.head ?? ""}`;
  const name = `${branchLabel} in ${repo.name}`;
  // one action at a time per worktree, its outcome in a toast; the board refreshes itself when
  // the server is done
  const action = useMutation({
    mutationFn: ({ url, target }: { url: string; target?: "editor" | "terminal" }) => {
      const [busy, done] =
        url === "/api/git/push"
          ? [`Pushing ${name}`, `Pushed ${name}`]
          : url === "/api/git/pull"
            ? [`Pulling ${name}`, `Pulled ${name}`]
            : [`Opening ${name} in the ${target}`, `Opened ${name} in the ${target}`];
      // opening an editor or terminal is not in the action history
      return tracked(() => post(url, { path: worktree.path, target }), busy, done, { history: url !== "/api/open" });
    },
  });
  const running = (url: string) => action.isPending && action.variables?.url === url;
  const dirty = worktree.changed + worktree.untracked + worktree.conflicted > 0;

  return (
    <li className="space-y-2 px-3 py-3">
      <div className="flex flex-wrap items-center gap-1.5">
        {worktree.error ? (
          <span className="font-mono text-sm">{branchLabel}</span>
        ) : (
          <button
            type="button"
            title="Switch or create a branch"
            onClick={() => setBranching(true)}
            className="inline-flex min-w-0 items-center gap-1 rounded font-mono text-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="truncate">{branchLabel}</span>
            <ChevronsUpDown className="size-3 shrink-0 text-muted-foreground" />
          </button>
        )}
        {worktree.clone ? (
          <Badge variant="outline" title={`Part of the clone in ${worktree.clone}`}>
            other clone
          </Badge>
        ) : (
          worktree.isMain && <Badge variant="outline">main clone</Badge>
        )}
        <span className="ml-auto flex items-center gap-1">
          <WorkChips {...worktree} changed={worktree.changed + worktree.conflicted} />
          {!hasLocalWork(worktree) && worktree.behind === 0 && (
            <span className="text-xs text-muted-foreground/60">clean</span>
          )}
        </span>
      </div>
      <div className="truncate font-mono text-xs text-muted-foreground" title={worktree.path}>
        {worktree.path}
      </div>
      <div className="text-xs text-muted-foreground/70">
        {worktree.error ??
          (worktree.upstream ? `tracks ${worktree.upstream}` : repo.origin ? "no upstream branch" : "no remote")}
        {worktree.conflicted > 0 && `, ${worktree.conflicted} conflicted`}
      </div>
      {!worktree.error && (
        <div className="flex flex-wrap items-center gap-1.5">
          {worktree.ahead > 0 && worktree.branch && repo.origin && (
            <Button
              variant="outline"
              size="xs"
              disabled={action.isPending}
              onClick={() => action.mutate({ url: "/api/git/push" })}
            >
              <ArrowUp /> {running("/api/git/push") ? "Pushing" : worktree.upstream ? "Push" : "Publish branch"}
            </Button>
          )}
          {onCreatePull && (
            <Button variant="outline" size="xs" disabled={action.isPending} onClick={onCreatePull}>
              <GitPullRequestArrow /> Create pull request
            </Button>
          )}
          {worktree.behind > 0 && (
            <Button
              variant="outline"
              size="xs"
              disabled={action.isPending}
              onClick={() => action.mutate({ url: "/api/git/pull" })}
            >
              <ArrowDown /> {running("/api/git/pull") ? "Pulling" : "Pull"}
            </Button>
          )}
          <span className="ml-auto flex gap-1">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Open in editor"
              title="Open in editor"
              disabled={action.isPending}
              onClick={() => action.mutate({ url: "/api/open", target: "editor" })}
            >
              <Code />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Open in terminal"
              title="Open in terminal"
              disabled={action.isPending}
              onClick={() => action.mutate({ url: "/api/open", target: "terminal" })}
            >
              <Terminal />
            </Button>
          </span>
        </div>
      )}
      {dirty && !worktree.error && (
        <WorktreeChanges worktree={worktree} canPush={Boolean(repo.origin)} slug={repo.slug} />
      )}
      {branching && <BranchDialog worktree={worktree} onClose={() => setBranching(false)} />}
    </li>
  );
}
