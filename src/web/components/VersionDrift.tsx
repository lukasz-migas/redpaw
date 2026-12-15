import { RefreshCw } from "lucide-react";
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
import type { RepoRow } from "../../shared/board.ts";
import type { DriftGroup, DriftRepo, DriftRun, DriftTarget } from "../../shared/versionDrift.ts";
import { useBumpAction, useFetchReleases, useVersionDrift } from "../api.ts";
import { BumpEdit, BumpLockNotes } from "./BumpGuidance.tsx";
import { ErrorText } from "./form.tsx";
import { type CommitPreset, MultiCommitDialog } from "./MultiCommitDialog.tsx";

function BumpPlan({ group, onClose }: { group: DriftGroup; onClose: () => void }) {
  const [picked, setPicked] = useState(group.repos.map(({ key }) => key));
  const action = useBumpAction();
  const { repos, ...target } = group;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            Bump {target.package} to allow {target.version}
          </DialogTitle>
          <DialogDescription>Choose the downstream repos you want to update.</DialogDescription>
        </DialogHeader>
        <ul className="divide-y rounded-md border">
          {repos.map((repo) => (
            <li key={repo.key} className="p-2">
              <label className="flex items-start gap-2 text-sm">
                <input
                  className="mt-1"
                  type="checkbox"
                  checked={picked.includes(repo.key)}
                  onChange={(event) => {
                    const { checked } = event.target;
                    setPicked((previous) =>
                      checked ? [...previous, repo.key] : previous.filter((key) => key !== repo.key),
                    );
                  }}
                />
                <span>
                  {repo.name}
                  {repo.requirements.map((requirement) => (
                    <code key={requirement.id} className="block break-all text-xs text-muted-foreground">
                      {requirement.current}
                    </code>
                  ))}
                </span>
              </label>
            </li>
          ))}
        </ul>
        <ErrorText error={action.error} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={picked.length === 0 || action.isPending}
            onClick={() => action.mutate({ start: { ...target, repos: picked } }, { onSuccess: onClose })}
          >
            Start bump run
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function BumpRepo({
  repo,
  row,
  target,
  onCommit,
  runId,
}: {
  repo: DriftRepo;
  row?: RepoRow;
  target: DriftTarget;
  onCommit: (preset: CommitPreset) => void;
  runId: string;
}) {
  const fetch = useFetchReleases();
  const action = useBumpAction();
  const worktrees = row?.local?.worktrees ?? [];
  const worktree = worktrees.find(({ path }) => path === repo.worktree);
  const pull =
    worktree &&
    row?.remote?.pulls.find(({ headRef, baseRef }) => headRef === worktree.branch && baseRef === repo.defaultBranch);
  return (
    <li className="space-y-2 p-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{repo.name}</span>
        <span className={repo.status === "done" ? "text-ok" : "text-muted-foreground"}>
          {repo.status === "done"
            ? "Verified on the default branch"
            : repo.status === "unknown"
              ? "Could not verify the requirement on origin"
              : `Waiting for origin/${repo.defaultBranch}`}
        </span>
        {pull && repo.status !== "done" && (
          <a className="underline" href={pull.url} target="_blank" rel="noreferrer">
            Branch PR #{pull.number}
          </a>
        )}
      </div>
      {repo.status === "blocked" && (
        <>
          {worktrees.length > 1 && (
            <label className="flex flex-wrap items-center gap-2">
              Worktree
              <select
                className="rounded border bg-background px-2 py-1"
                value={worktree?.path ?? ""}
                disabled={action.isPending}
                onChange={(event) =>
                  action.mutate({
                    select: { id: runId, key: repo.key, worktree: event.target.value },
                  })
                }
              >
                {worktrees.map(({ path, branch }) => (
                  <option key={path} value={path}>
                    {branch ?? path}
                  </option>
                ))}
              </select>
            </label>
          )}
          {worktree && repo.defaultBranch && worktree.branch !== repo.defaultBranch && (
            <p className="text-warn">
              This worktree is on {worktree.branch ?? "a detached HEAD"}. The change counts once it lands on origin/
              {repo.defaultBranch}.
            </p>
          )}
          {repo.requirements.map((requirement) => (
            <BumpEdit
              key={requirement.id}
              {...requirement}
              line={requirement.editorLine ?? null}
              path={worktree?.path}
              instruction={<>edit the requirement to allow {target.version}.</>}
              missing="Review the blocking range and choose a requirement that allows this release."
            />
          ))}
          <BumpLockNotes files={repo.lockFiles} />
        </>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {repo.status === "blocked" && worktree && (
          <Button
            size="xs"
            disabled={action.isPending}
            onClick={() =>
              onCommit({
                path: worktree.path,
                files: [...new Set(repo.requirements.map(({ file }) => file)), ...repo.lockFiles],
                message: `build: allow ${target.package} ${target.version}`,
              })
            }
          >
            Commit and push
          </Button>
        )}
        {repo.status !== "done" && row?.local?.origin && (
          <Button variant="outline" size="xs" disabled={fetch.isPending} onClick={() => fetch.mutate(repo.key)}>
            <RefreshCw /> Check again
          </Button>
        )}
      </div>
      <ErrorText error={action.error ?? fetch.error} />
    </li>
  );
}

function BumpPanel({ run, rows }: { run: DriftRun; rows: RepoRow[] }) {
  const action = useBumpAction();
  const [preset, setPreset] = useState<CommitPreset | null>(null);
  const done = run.repos.filter(({ status }) => status === "done").length;
  return (
    <div className="space-y-2 rounded-md border p-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">
          Bump {run.target.package} to allow {run.target.version}
        </h3>
        <span className="text-xs text-muted-foreground">
          {done} of {run.repos.length} repos verified
        </span>
        <Button
          className="ml-auto"
          size="xs"
          variant="outline"
          disabled={action.isPending}
          onClick={() => action.mutate({ end: run.id })}
        >
          {done === run.repos.length ? "Finish run" : "End run"}
        </Button>
      </div>
      <ErrorText error={action.error} />
      <ul className="divide-y rounded-md border">
        {run.repos.map((repo) => (
          <BumpRepo
            key={repo.key}
            repo={repo}
            row={rows.find(({ key }) => key === repo.key)}
            target={run.target}
            onCommit={setPreset}
            runId={run.id}
          />
        ))}
      </ul>
      <MultiCommitDialog open={preset !== null} rows={rows} preset={preset} onClose={() => setPreset(null)} />
    </div>
  );
}

/** Downstream release incompatibilities and the current guided bump run. */
export function VersionDrift({ rows }: { rows: RepoRow[] }) {
  const drift = useVersionDrift();
  const [planning, setPlanning] = useState<DriftGroup | null>(null);
  const data = drift.data;
  return (
    <section aria-label="Version drift" className="space-y-2 rounded-lg border bg-card p-3">
      <h2 className="text-sm font-medium">Version drift</h2>
      <ErrorText error={drift.error} />
      {!data && !drift.error && <p className="text-xs text-muted-foreground">Checking release requirements…</p>}
      {data?.run && <BumpPanel key={data.run.id} run={data.run} rows={rows} />}
      {data?.groups.length === 0 && (
        <p className="text-xs text-muted-foreground">No checked requirement blocks the latest stable release tag.</p>
      )}
      {data && data.groups.length > 0 && (
        <ul className="divide-y rounded-md border">
          {data.groups.map((group) => (
            <li key={`${group.upstream}:${group.ecosystem}:${group.package}`} className="space-y-1.5 p-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{group.package}</span>
                <span className="font-mono text-xs">{group.tag}</span>
                <span className="text-xs text-muted-foreground">
                  {group.repos.length} affected {group.repos.length === 1 ? "repo" : "repos"}
                </span>
                <Button
                  className="ml-auto"
                  size="xs"
                  variant="outline"
                  disabled={Boolean(data.run)}
                  onClick={() => setPlanning(group)}
                >
                  Bump everywhere
                </Button>
              </div>
              <ul className="space-y-1 text-xs">
                {group.repos.map((repo) => (
                  <li key={repo.key}>
                    <span className="font-medium">{repo.name}</span>
                    {repo.requirements.map(({ id, file, line, current }) => (
                      <div key={id} className="break-all font-mono text-muted-foreground">
                        {file}
                        {line !== null ? `:${line}` : ""} {current}
                      </div>
                    ))}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
      {planning && <BumpPlan group={planning} onClose={() => setPlanning(null)} />}
    </section>
  );
}
