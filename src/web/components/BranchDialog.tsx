/**
 * Switch a worktree to another branch, or create a branch at HEAD and switch to it. Uncommitted
 * changes come along, so work started on the wrong branch can be committed to the right one.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { GitBranch, GitBranchPlus } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { WorktreeState } from "../../shared/types.ts";
import { post, useRefs } from "../api.ts";
import { tracked } from "../toast.ts";
import { ErrorText } from "./form.tsx";

function BranchList({
  title,
  names,
  disabled,
  pending,
  onPick,
}: {
  title: string;
  names: string[];
  disabled: boolean;
  /** The branch being switched to, if any. */
  pending: string | null;
  onPick: (name: string) => void;
}) {
  if (names.length === 0) return null;
  return (
    <section className="space-y-1">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      <ul className="divide-y rounded-lg border">
        {names.map((name) => (
          <li key={name}>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onPick(name)}
              className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left font-mono text-xs outline-none hover:bg-muted/50 focus-visible:bg-muted/50 disabled:opacity-50"
            >
              <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{name}</span>
              {pending === name && <span className="ml-auto font-sans text-muted-foreground">Switching</span>}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function BranchDialog({ worktree, onClose }: { worktree: WorktreeState; onClose: () => void }) {
  const [text, setText] = useState("");
  const client = useQueryClient();
  const refs = useRefs(worktree.path, worktree.head ?? "");
  // the board refreshes itself when the server is done
  const change = useMutation({
    mutationFn: ({ branch, create }: { branch: string; create: boolean }) =>
      tracked(
        () => post("/api/git/switch", { path: worktree.path, branch, create }),
        create ? `Creating branch ${branch}` : `Switching to ${branch}`,
        create ? `Created branch ${branch} and switched to it` : `Switched to ${branch}`,
        { history: true },
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["refs", worktree.path] });
      onClose();
    },
  });

  const name = text.trim();
  const local = refs.data?.local ?? [];
  const remote = refs.data?.remote ?? [];
  const matches = (branch: string) => branch.toLowerCase().includes(name.toLowerCase());
  const shownLocal = local.filter((branch) => branch !== worktree.branch && matches(branch));
  // a remote branch with a local branch of the same name is reached through the local one
  const shownRemote = remote.filter(
    (branch) => !local.includes(branch.slice(branch.indexOf("/") + 1)) && matches(branch),
  );
  const canCreate = name !== "" && refs.isSuccess && !local.includes(name) && !remote.includes(name);
  const pending = change.isPending ? change.variables.branch : null;
  const carried = worktree.changed + worktree.untracked;
  const create = () => change.mutate({ branch: name, create: true });
  const pick = (branch: string) => change.mutate({ branch, create: false });

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Switch branch</DialogTitle>
          <DialogDescription>
            On <span className="font-mono">{worktree.branch ?? `detached ${worktree.head ?? "HEAD"}`}</span>.
            {carried > 0 &&
              ` ${carried === 1 ? "The uncommitted file comes" : `The ${carried} uncommitted files come`} along. Git refuses the switch if they would clash with the branch you pick.`}
          </DialogDescription>
        </DialogHeader>
        <Input
          autoFocus
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || change.isPending) return;
            // Enter is never a guess: one match switches to it, no match creates the branch
            const found = [...shownLocal, ...shownRemote];
            if (found.length === 1 && found[0]) pick(found[0]);
            else if (found.length === 0 && canCreate) create();
          }}
          placeholder="Filter branches, or name a new one"
          aria-label="Branch name"
        />
        {canCreate && (
          <Button variant="outline" className="justify-start" disabled={change.isPending} onClick={create}>
            <GitBranchPlus />
            <span className="truncate">
              {pending === name ? "Creating" : "Create"} <span className="font-mono">{name}</span> from{" "}
              {worktree.branch ? <span className="font-mono">{worktree.branch}</span> : "HEAD"}
            </span>
          </Button>
        )}
        <div className="max-h-72 space-y-3 overflow-y-auto">
          {refs.isLoading && <p className="text-xs text-muted-foreground">Loading branches</p>}
          <BranchList title="Local" names={shownLocal} disabled={change.isPending} pending={pending} onPick={pick} />
          <BranchList title="Remote" names={shownRemote} disabled={change.isPending} pending={pending} onPick={pick} />
          {refs.isSuccess && name && shownLocal.length + shownRemote.length === 0 && (
            <p className="text-xs text-muted-foreground">No branch matches.</p>
          )}
        </div>
        <ErrorText error={refs.error} />
      </DialogContent>
    </Dialog>
  );
}
