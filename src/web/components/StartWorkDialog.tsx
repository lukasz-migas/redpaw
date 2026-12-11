/**
 * Start work on an issue (ADR 0017): a branch named after it, from the default branch of origin
 * after a fetch, checked out in a new worktree next to the clone or in a worktree without changes,
 * then linked to the issue on GitHub and opened in the editor when asked, and handed to a coding
 * agent when asked (ADR 0027).
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Bot, GitBranchPlus } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { type RepoRow, worktreeDir } from "../../shared/board.ts";
import { EDITORS, type IssueDetail, type StartedWork, type WorktreeState } from "../../shared/types.ts";
import { issueKey, post, useConfig } from "../api.ts";
import { navigate, repoHref } from "../route.ts";
import { searchesChanged } from "../searchCache.ts";
import { tracked } from "../toast.ts";
import { Field, SELECT } from "./form.tsx";
import { HandoffDialog } from "./HandoffDialog.tsx";

/** Longest branch name suggested; the user may type a longer one. */
const MAX_BRANCH = 50;

/** The branch suggested for an issue, as GitHub names it: `12-crash-on-start`. */
export function issueBranchName(number: number, title: string): string {
  const words = title
    .normalize("NFKD")
    // the accents NFKD split off
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  let name = words ? `${number}-${words}` : String(number);
  if (name.length > MAX_BRANCH) {
    // cut at the last whole word that fits
    const cut = name.slice(0, MAX_BRANCH + 1);
    name = cut.slice(0, cut.lastIndexOf("-"));
  }
  return name;
}

/** Why a worktree cannot take the new branch, or null when it can. */
export function worktreeBlocker(worktree: WorktreeState): string | null {
  if (worktree.error) return "cannot be read";
  if (worktree.changed + worktree.conflicted > 0) return "has uncommitted changes";
  return null;
}

/** "A new worktree" is the empty value; any other value is the path of an existing worktree. */
const NEW_WORKTREE = "";

/**
 * The "Start work" dialog of an issue: branch name, where to check it out (a new worktree next to
 * the row's clone, or a worktree of the row without uncommitted changes), linking and editor.
 * Shows the outcome, with any warnings, once the branch exists; with "hand to agent" ticked and no
 * warnings, goes straight on to the hand-off dialog.
 */
export function StartWorkDialog({
  issue,
  row,
  handoff = false,
  onClose,
}: {
  issue: IssueDetail;
  row: RepoRow;
  /** Whether "Then hand it to a coding agent" starts ticked. */
  handoff?: boolean;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const config = useConfig();
  const canHand = config?.agentHandoff === true;
  const [hand, setHand] = useState(handoff);
  const [handing, setHanding] = useState(false);
  const editor = config ? EDITORS[config.editor] : "the editor";
  const [branch, setBranch] = useState(() => issueBranchName(issue.number, issue.title));
  const [where, setWhere] = useState(NEW_WORKTREE);
  const [link, setLink] = useState(true);
  const [open, setOpen] = useState(true);
  const worktrees = row.local?.worktrees ?? [];
  const base = row.remote?.defaultBranch ?? "the default branch";

  const start = useMutation({
    mutationFn: () =>
      tracked(
        () =>
          post<StartedWork>("/api/issue/start", {
            slug: issue.slug,
            number: issue.number,
            branch: branch.trim(),
            worktree: where === NEW_WORKTREE ? null : where,
            link,
            open,
          }),
        `Starting work on issue #${issue.number}`,
        `Started work on issue #${issue.number} in ${branch.trim()}`,
        { history: true },
      ),
    onSuccess: (started) => {
      if (canHand && hand && started.warnings.length === 0) setHanding(true);
      // linking the branch is a write to the issue on GitHub
      if (link) searchesChanged(client);
      return client.invalidateQueries({ queryKey: issueKey(issue.slug, issue.number) });
    },
  });
  const done = start.data;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (branch.trim() && !start.isPending) start.mutate();
  };

  if (done && handing) {
    // the board may not list the new worktree yet
    const places = worktrees.map(({ path, branch }) => ({ path, branch }));
    if (!places.some((place) => place.path === done.path)) places.unshift({ path: done.path, branch: done.branch });
    return (
      <HandoffDialog
        source={{ kind: "issue", slug: issue.slug, id: issue.number }}
        title={`Hand #${issue.number} to an agent`}
        places={places}
        branches={[done.branch]}
        onClose={onClose}
      />
    );
  }

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Start work on #{issue.number}</DialogTitle>
          <DialogDescription>
            A new branch from <span className="font-mono">origin/{base}</span>, fetched first.
          </DialogDescription>
        </DialogHeader>
        {done ? (
          <div className="space-y-3 text-sm">
            <p>
              <span className="font-mono">{done.branch}</span> is checked out in{" "}
              <span className="break-all font-mono">{done.path}</span>.
            </p>
            {done.warnings.map((warning) => (
              <p key={warning} role="alert" className="text-xs text-bad">
                {warning}
              </p>
            ))}
            <DialogFooter>
              <Button variant="outline" onClick={onClose}>
                Close
              </Button>
              {canHand && (
                <Button variant="outline" onClick={() => setHanding(true)}>
                  <Bot /> Hand to agent
                </Button>
              )}
              <Button onClick={() => navigate(repoHref(row.key, { tab: "worktrees" }))}>Go to the repository</Button>
            </DialogFooter>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-3">
            <Field label="Branch">
              <Input
                autoFocus
                value={branch}
                onChange={(event) => setBranch(event.target.value)}
                className="font-mono"
              />
            </Field>
            <Field label="Check out in">
              <select className={SELECT} value={where} onChange={(event) => setWhere(event.target.value)}>
                {row.local && (
                  <option value={NEW_WORKTREE}>
                    {`A new worktree in ${worktreeDir(row.local.path, branch.trim() || "<branch>")}`}
                  </option>
                )}
                {worktrees.map((worktree) => {
                  const blocker = worktreeBlocker(worktree);
                  const name = worktree.branch ?? `detached ${worktree.head ?? "HEAD"}`;
                  return (
                    <option key={worktree.path} value={worktree.path} disabled={blocker !== null}>
                      {`${name} in ${worktree.path}${blocker ? ` (${blocker})` : ""}`}
                    </option>
                  );
                })}
              </select>
            </Field>
            <label className="flex items-center gap-1.5 text-sm">
              <input type="checkbox" checked={link} onChange={(event) => setLink(event.target.checked)} />
              Link it to the issue on GitHub (creates the branch there too)
            </label>
            <label className="flex items-center gap-1.5 text-sm">
              <input type="checkbox" checked={open} onChange={(event) => setOpen(event.target.checked)} />
              Open it in {editor}
            </label>
            {canHand && (
              <label className="flex items-center gap-1.5 text-sm">
                <input type="checkbox" checked={hand} onChange={(event) => setHand(event.target.checked)} />
                Then hand it to a coding agent
              </label>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={!branch.trim() || start.isPending}>
                <GitBranchPlus />
                {start.isPending ? "Starting" : "Start work"}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
