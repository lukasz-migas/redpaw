import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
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
import { localKey, worktreeClonePaths, worktreeDir } from "../../shared/board.ts";
import type { LocalRepo, PullDetail } from "../../shared/types.ts";
import { post, useWorktreeRefs } from "../api.ts";
import { navigate, repoHref } from "../route.ts";
import { tracked } from "../toast.ts";
import { ErrorText, Field, SELECT } from "./form.tsx";

const REF_GROUPS = [
  ["Local branches", "refs/heads/"],
  ["Remote-tracking branches", "refs/remotes/"],
  ["Tags", "refs/tags/"],
] as const;

/** Preview the branch, source and folder of a parallel checkout. */
export function NewWorktreeDialog({
  local,
  pull,
  onClose,
}: {
  local: LocalRepo;
  pull?: Pick<PullDetail, "slug" | "number" | "headRef" | "headSha">;
  onClose: () => void;
}) {
  const clones = worktreeClonePaths(local);
  const [chosenClone, setChosenClone] = useState(clones[0] ?? "");
  const [creating, setCreating] = useState(true);
  const [name, setName] = useState(pull ? `pr-${pull.number}` : "");
  const [existing, setExisting] = useState("");
  const [startRef, setStartRef] = useState("HEAD");
  const clone = clones.includes(chosenClone) ? chosenClone : "";
  const refs = useWorktreeRefs(clone || null);
  const branch = creating ? name.trim() : existing;
  const localRefs = refs.data?.refs.filter((ref) => ref.startsWith("refs/heads/")) ?? [];
  const dest = clone && branch ? worktreeDir(clone, branch) : "";
  const checkedOut = local.worktrees.find((tree) => (tree.clone ?? local.path) === clone && tree.branch === branch);
  const branchExists = localRefs.includes(`refs/heads/${branch}`);
  const problem = checkedOut
    ? `${branch} is already checked out in ${checkedOut.path}.`
    : creating && branchExists
      ? `A local branch named ${branch} already exists.`
      : local.worktrees.some((tree) => tree.path === dest)
        ? `The destination ${dest} is already a worktree.`
        : null;
  const client = useQueryClient();
  const create = useMutation({
    mutationFn: () =>
      tracked(
        () =>
          post<{ path: string }>("/api/git/worktree", {
            path: clone,
            branch,
            ...(pull
              ? { slug: pull.slug, number: pull.number, headSha: pull.headSha }
              : { startRef: creating ? startRef : null }),
          }),
        `Creating worktree on ${branch}`,
        ({ path }) => `Created worktree in ${path}`,
        { history: true },
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["refs", clone] });
      void client.invalidateQueries({ queryKey: ["worktree-refs", clone] });
      onClose();
      navigate(repoHref(localKey(local), { tab: "worktrees" }));
    },
  });
  const sourceReady = pull || (creating ? startRef === "HEAD" || refs.data?.refs.includes(startRef) : branchExists);
  const blocked = !clone || !branch || !sourceReady || refs.isFetching || refs.isError || Boolean(problem);
  return (
    <Dialog open onOpenChange={(open) => !open && !create.isPending && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" showCloseButton={!create.isPending}>
        <DialogHeader>
          <DialogTitle>{pull ? "Check out in new worktree" : "New worktree"}</DialogTitle>
          <DialogDescription>Create a parallel checkout next to the selected clone.</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!blocked && !create.isPending) create.mutate();
          }}
        >
          <fieldset disabled={create.isPending} className="space-y-3">
            <Field label="Clone">
              <select
                className={SELECT}
                value={clone}
                onChange={(event) => {
                  create.reset();
                  setChosenClone(event.target.value);
                  setName(pull ? `pr-${pull.number}` : "");
                  setExisting("");
                  setStartRef("HEAD");
                }}
              >
                {!clone && (
                  <option value="" disabled>
                    Choose another clone
                  </option>
                )}
                {clones.map((path) => (
                  <option key={path} value={path}>
                    {path}
                  </option>
                ))}
              </select>
            </Field>
            {!pull && (
              <Field label="Branch mode">
                <select
                  className={SELECT}
                  value={creating ? "new" : "existing"}
                  onChange={(event) => {
                    create.reset();
                    setCreating(event.target.value === "new");
                  }}
                >
                  <option value="new">Create a branch</option>
                  <option value="existing">Use an existing local branch</option>
                </select>
              </Field>
            )}
            <Field label={creating ? "New branch" : "Local branch"}>
              {creating ? (
                <Input
                  value={name}
                  onChange={(event) => {
                    create.reset();
                    setName(event.target.value);
                  }}
                />
              ) : (
                <select
                  className={SELECT}
                  value={existing}
                  onChange={(event) => {
                    create.reset();
                    setExisting(event.target.value);
                  }}
                >
                  <option value="">Choose a branch</option>
                  {localRefs.map((ref) => {
                    const name = ref.slice("refs/heads/".length);
                    return (
                      <option key={ref} value={name}>
                        {name}
                      </option>
                    );
                  })}
                </select>
              )}
            </Field>
            {!pull && creating && (
              <Field label="Starting ref">
                <select
                  className={SELECT}
                  value={startRef}
                  onChange={(event) => {
                    create.reset();
                    setStartRef(event.target.value);
                  }}
                >
                  <option value="HEAD">HEAD of this clone</option>
                  {REF_GROUPS.map(([label, prefix]) => {
                    const options = refs.data?.refs.filter((ref) => ref.startsWith(prefix)) ?? [];
                    return options.length ? (
                      <optgroup key={prefix} label={label}>
                        {options.map((ref) => (
                          <option key={ref} value={ref}>
                            {ref.slice(prefix.length)}
                          </option>
                        ))}
                      </optgroup>
                    ) : null;
                  })}
                </select>
              </Field>
            )}
            <dl className="space-y-2 text-sm">
              {pull && (
                <div>
                  <dt className="text-xs text-muted-foreground">Starting ref</dt>
                  <dd className="break-all">
                    PR #{pull.number} · {pull.headRef} · <code>{pull.headSha.slice(0, 7)}</code>
                  </dd>
                </div>
              )}
              {!creating && branch && (
                <div>
                  <dt className="text-xs text-muted-foreground">Starting ref</dt>
                  <dd className="break-all">{branch}</dd>
                </div>
              )}
              {dest && (
                <div>
                  <dt className="text-xs text-muted-foreground">Destination</dt>
                  <dd className="font-mono break-all">{dest}</dd>
                </div>
              )}
            </dl>
            {refs.isFetching && <p className="text-xs text-muted-foreground">Reading branches and tags…</p>}
            {problem && <p className="text-sm text-bad">{problem}</p>}
            <ErrorText error={refs.error} />
          </fieldset>
          <ErrorText error={create.error} history />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={create.isPending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={blocked || create.isPending}>
              {create.isPending ? "Creating…" : "Create worktree"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
