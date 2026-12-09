/**
 * The release run (ADR 0021): planning one from the release train, and the panel that follows it.
 * Each repo raises its requirements by hand with guidance, waits for green CI, has its tag pushed
 * by the server, then waits for its workflow and the registry, upstream first.
 */

import {
  CircleCheck,
  CircleMinus,
  CircleX,
  Clock,
  ExternalLink,
  Hand,
  LoaderCircle,
  type LucideIcon,
  PackageCheck,
  RefreshCw,
  Rocket,
  Search,
} from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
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
import { Progress } from "@/components/ui/progress";
import { Segmented } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import type { RepoRow } from "../../shared/board.ts";
import { isDone, isSlow, needsYou, planWarnings, runRefusal, tagVersion } from "../../shared/releaseRun.ts";
import { newReleaseUrl, tagRunsUrl } from "../../shared/releases.ts";
import type { ReleaseRepo, ReleaseRun, RunBump, RunPhase, RunRepo } from "../../shared/types.ts";
import { ago, openAtLine, useRunAction } from "../api.ts";
import { CopyButton } from "./ActivityTab.tsx";
import { type CommitPreset, MultiCommitDialog } from "./MultiCommitDialog.tsx";
import { STATES, StateBadge } from "./releaseState.tsx";

/** What each step is called on the panel. */
const PHASE_LABEL: Record<RunPhase, string> = {
  waiting: "waits for upstream",
  bump: "raise requirements",
  ready: "waits for CI",
  tag: "pushing tag",
  workflow: "release workflow",
  registry: "waits for the registry",
  done: "released",
  nothing: "nothing to release",
};

/** The icon of a repo of the run: done, stopped, waiting for the user, or waiting on its own. */
function repoIcon(repo: RunRepo): { icon: LucideIcon; tone: string; label: string } {
  if (repo.problem) return { icon: CircleX, tone: "text-bad", label: "Stopped" };
  if (repo.phase === "done") return { icon: PackageCheck, tone: "text-ok", label: "Released" };
  if (repo.phase === "nothing")
    return { icon: CircleMinus, tone: "text-muted-foreground", label: "Nothing to release" };
  if (needsYou(repo)) return { icon: Hand, tone: "text-warn", label: "Needs you" };
  if (repo.phase === "waiting") return { icon: Clock, tone: "text-muted-foreground", label: "Waiting" };
  return { icon: LoaderCircle, tone: "animate-spin text-warn", label: "Working" };
}

/** The message of a commit that raises the requirements still to do. */
export function bumpMessage(bumps: RunBump[]): string {
  return `build: require ${bumps.map((bump) => `${bump.package}>=${bump.version}`).join(", ")}`;
}

/** What to run after editing the manifest, for the lock files the clone has. */
const LOCK_COMMAND: Record<string, string> = { "uv.lock": "uv lock", "package-lock.json": "npm install" };

/** The bumps a repo still has to make: what to change where, and the buttons that help. */
function BumpSteps({
  repo,
  rows,
  onCommit,
}: {
  repo: RunRepo;
  rows: RepoRow[];
  onCommit: (preset: CommitPreset) => void;
}) {
  const action = useRunAction();
  const todo = repo.bumps.filter((bump) => bump.state === "todo");
  const worktree = rows.flatMap((row) => row.local?.worktrees ?? []).find((candidate) => candidate.path === repo.path);
  const offDefault = worktree && repo.defaultBranch && worktree.branch !== repo.defaultBranch;
  const files = [...new Set(todo.map((bump) => bump.file)), ...repo.lockFiles];
  return (
    <div className="space-y-1.5 rounded-md border bg-muted/30 px-2.5 py-2 text-xs">
      {todo.map((bump) => (
        <div key={bump.upstream} className="space-y-1">
          <div>
            Open <span className="font-mono">{bump.file}</span>
            {bump.line !== null && <span className="font-mono">:{bump.line}</span>} and ask for {bump.package}{" "}
            {bump.version} or later.
          </div>
          {bump.suggested ? (
            <div className="flex flex-wrap items-center gap-1.5 font-mono">
              <span className="text-muted-foreground line-through">{bump.current}</span>
              <span aria-hidden>{"->"}</span>
              <span>{bump.suggested}</span>
            </div>
          ) : (
            <div className="text-muted-foreground">
              {bump.package} was not found in {bump.file} on origin, so add it yourself.
            </div>
          )}
          <div className="flex flex-wrap gap-1.5">
            {bump.suggested && <CopyButton text={bump.suggested} label="Copy" />}
            <Button variant="outline" size="xs" onClick={() => void openAtLine(repo.path, bump.file, bump.line ?? 1)}>
              <ExternalLink /> Open in editor
            </Button>
            <Button
              variant="ghost"
              size="xs"
              disabled={action.isPending}
              title={`${repo.name} does not need the new ${bump.package}`}
              onClick={() => action.mutate({ path: "/skip", body: { key: repo.key, upstream: bump.upstream } })}
            >
              Skip this bump
            </Button>
          </div>
        </div>
      ))}
      {repo.lockFiles.map((file) => (
        <div key={file}>
          Then run <span className="font-mono">{LOCK_COMMAND[file] ?? file}</span> to update {file}.
        </div>
      ))}
      {repo.staticVersion && (
        <div>
          Its version is set in the manifest; set it to <span className="font-mono">{tagVersion(repo.tag)}</span> as
          well.
        </div>
      )}
      {offDefault && (
        <div className="text-warn">
          The clone is on {worktree.branch ?? "a detached HEAD"}, not {repo.defaultBranch}: the change counts once it is
          on origin/{repo.defaultBranch}.
        </div>
      )}
      <div className="flex flex-wrap gap-1.5">
        <Button
          size="xs"
          onClick={() => onCommit({ path: repo.path, files, message: bumpMessage(todo) })}
          title="Opens the commit dialog with the changed files and a message filled in"
        >
          Commit and push
        </Button>
        <Button
          variant="outline"
          size="xs"
          disabled={action.isPending}
          title="Fetch the clone and look at origin again"
          onClick={() => action.mutate({ path: "/check", body: { key: repo.key } })}
        >
          <RefreshCw className={cn(action.isPending && "animate-spin")} /> Check again
        </Button>
      </div>
    </div>
  );
}

/** Change the planned tag of a repo before it is pushed. */
function TagDialog({ repo, onClose }: { repo: RunRepo | null; onClose: () => void }) {
  const action = useRunAction();
  const [tag, setTag] = useState(repo?.tag ?? "");
  return (
    <Dialog open={repo !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Change the tag of {repo?.name}</DialogTitle>
          <DialogDescription>
            The run pushes this tag once the repo is ready. Downstream repos ask for its version.
          </DialogDescription>
        </DialogHeader>
        <Input aria-label="Tag" className="font-mono" value={tag} onChange={(event) => setTag(event.target.value)} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={!tag.trim() || action.isPending}
            onClick={() =>
              repo && action.mutate({ path: "/tag", body: { key: repo.key, tag: tag.trim() } }, { onSuccess: onClose })
            }
          >
            Change tag
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** One repo of the run: where it stands, and what to do when it waits for the user. */
function RunRepoItem({
  repo,
  running,
  rows,
  now,
  onCommit,
  onTag,
}: {
  repo: RunRepo;
  running: boolean;
  rows: RepoRow[];
  now: number;
  onCommit: (preset: CommitPreset) => void;
  onTag: (repo: RunRepo) => void;
}) {
  const action = useRunAction();
  const { icon: Icon, tone, label } = repoIcon(repo);
  const manual = repo.phase === "workflow" && repo.mode === "manual";
  const pushed = repo.sha !== null;
  return (
    <li className="space-y-1.5 px-3 py-2">
      <div className="flex flex-wrap items-center gap-1.5 text-sm">
        <Icon aria-label={label} className={cn("size-4 shrink-0", tone)} />
        <span className="font-medium">{repo.name}</span>
        <span className="font-mono text-xs text-muted-foreground">{repo.tag}</span>
        <Badge variant="outline">{PHASE_LABEL[repo.phase]}</Badge>
        {running && isSlow(repo, now) && (
          <Badge variant="secondary" title={`In this step for ${ago(repo.since, now)}`}>
            taking longer than usual
          </Badge>
        )}
        <span className="ml-auto flex flex-wrap items-center gap-2 text-xs">
          {repo.runUrl ? (
            <a className="underline" href={repo.runUrl} target="_blank" rel="noreferrer">
              Workflow run
            </a>
          ) : (
            pushed && (
              <a className="underline" href={tagRunsUrl(repo.slug, repo.tag)} target="_blank" rel="noreferrer">
                Workflow runs
              </a>
            )
          )}
          {running && !pushed && !repo.pushing && !isDone(repo.phase) && (
            <Button variant="ghost" size="xs" onClick={() => onTag(repo)}>
              Change tag
            </Button>
          )}
        </span>
      </div>
      {repo.problem && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-destructive">{repo.problem.message}</span>
          {running && (
            <Button
              variant="outline"
              size="xs"
              disabled={action.isPending}
              onClick={() => action.mutate({ path: "/retry", body: { key: repo.key } })}
            >
              Retry
            </Button>
          )}
        </div>
      )}
      {repo.note && !repo.problem && <div className="text-xs text-muted-foreground">{repo.note}</div>}
      {running && !repo.problem && repo.phase === "bump" && repo.bumps.some((bump) => bump.state === "todo") && (
        <BumpSteps repo={repo} rows={rows} onCommit={onCommit} />
      )}
      {running && !repo.problem && manual && (
        <div className="flex flex-wrap gap-1.5">
          {repo.defaultBranch && (
            <Button variant="outline" size="xs" asChild>
              <a href={newReleaseUrl(repo.slug, repo.tag, repo.defaultBranch, "")} target="_blank" rel="noreferrer">
                <ExternalLink /> Make the release on GitHub
              </a>
            </Button>
          )}
          <Button
            size="xs"
            disabled={action.isPending}
            onClick={() => action.mutate({ path: "/released", body: { key: repo.key } })}
          >
            <CircleCheck /> It is released
          </Button>
        </div>
      )}
    </li>
  );
}

/** The release run: each repo in order, with Cancel while it runs and Dismiss after. */
export function RunPanel({ run, rows, now }: { run: ReleaseRun; rows: RepoRow[]; now: number }) {
  const action = useRunAction();
  const [cancelling, setCancelling] = useState(false);
  const [preset, setPreset] = useState<CommitPreset | null>(null);
  const [tagging, setTagging] = useState<RunRepo | null>(null);
  const running = run.state === "running";
  const done = run.repos.filter((repo) => isDone(repo.phase)).length;
  const title = running ? "Release run" : run.state === "finished" ? "Release run finished" : "Release run cancelled";
  return (
    <section aria-label="Release run" className="space-y-2 rounded-lg border bg-card p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Rocket aria-hidden className="size-4 text-muted-foreground" />
        <h2 className="text-sm font-medium">{title}</h2>
        <span className="text-xs text-muted-foreground">
          started {ago(run.startedAt, now)} ago, {done} of {run.repos.length} done
        </span>
        <span className="ml-auto">
          {running ? (
            <Button variant="outline" size="xs" onClick={() => setCancelling(true)}>
              Cancel run
            </Button>
          ) : (
            <Button
              variant="outline"
              size="xs"
              disabled={action.isPending}
              onClick={() => action.mutate({ path: "/dismiss" })}
            >
              Dismiss
            </Button>
          )}
        </span>
      </div>
      <Progress value={done} max={run.repos.length} aria-label="Repos done" />
      <ul className="divide-y rounded-md border">
        {run.repos.map((repo) => (
          <RunRepoItem
            key={repo.key}
            repo={repo}
            running={running}
            rows={rows}
            now={now}
            onCommit={setPreset}
            onTag={setTagging}
          />
        ))}
      </ul>
      <MultiCommitDialog open={preset !== null} rows={rows} preset={preset} onClose={() => setPreset(null)} />
      {tagging && <TagDialog repo={tagging} onClose={() => setTagging(null)} />}
      <Dialog open={cancelling} onOpenChange={(next) => !next && setCancelling(false)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Cancel the release run?</DialogTitle>
            <DialogDescription>
              Nothing is undone: tags already pushed stay, and workflows already started keep going. Repos that have not
              started are left as they are.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelling(false)}>
              Keep running
            </Button>
            <Button
              variant="destructive"
              disabled={action.isPending}
              onClick={() => action.mutate({ path: "/cancel" }, { onSuccess: () => setCancelling(false) })}
            >
              Cancel run
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** How the plan lists the train: in release order (upstream first), by name, or by state. */
export type PlanSort = "order" | "name" | "state";

/**
 * The repos of the train the plan shows: those whose repo or package name contains `needle`,
 * without the ones with nothing since their tag when `hideQuiet`, sorted by `sort`. Release order
 * and ties keep the train's order.
 */
export function planList(
  train: ReleaseRepo[],
  { needle, sort, hideQuiet }: { needle: string; sort: PlanSort; hideQuiet: boolean },
): ReleaseRepo[] {
  const text = needle.trim().toLowerCase();
  const shown = train.filter(
    (release) =>
      (!hideQuiet || release.commitCount > 0) &&
      (!text ||
        [release.name, release.slug ?? "", ...release.packages.map((pkg) => pkg.name)].some((name) =>
          name.toLowerCase().includes(text),
        )),
  );
  if (sort === "name") return shown.toSorted((a, b) => a.name.localeCompare(b.name));
  if (sort === "state") return shown.toSorted((a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state));
  return shown;
}

/** Plan a release run: choose repos of the train and their tags, then start it with one confirmation. */
export function PlanDialog({
  open,
  train,
  choices = train,
  onClose,
}: {
  open: boolean;
  /** Every repo of the train, so a needed repo left out of the run is still warned about. */
  train: ReleaseRepo[];
  /** The repos that can be put in the run: those of the repo group shown, or the whole train. */
  choices?: ReleaseRepo[];
  onClose: () => void;
}) {
  const action = useRunAction();
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [tags, setTags] = useState<Record<string, string>>({});
  const [needle, setNeedle] = useState("");
  const [sort, setSort] = useState<PlanSort>("order");
  const [hideQuiet, setHideQuiet] = useState(true);
  const tagOf = (release: ReleaseRepo) => (tags[release.key] ?? release.nextTag).trim();
  const picked = choices.filter((release) => chosen.has(release.key));
  const shown = planList(choices, { needle, sort, hideQuiet });
  const shownKeys = new Set(shown.map((release) => release.key));
  const chosenHidden = picked.filter((release) => !shownKeys.has(release.key)).length;
  const warnings = planWarnings(train, chosen);
  const missingTag = picked.some((release) => !tagOf(release));
  const toggle = (key: string, on: boolean) =>
    setChosen((previous) => {
      const next = new Set(previous);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Plan a release run</DialogTitle>
          <DialogDescription>
            Each repo starts once the repos it needs in the run are on PyPI or npm. You raise its requirements with the
            guidance shown, then once its CI is green the run pushes its tag and follows the workflow. Starting confirms
            every tag push listed here.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-56">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label="Filter repos by name"
              placeholder="Filter by name"
              className="h-8 pl-8"
              value={needle}
              onChange={(event) => setNeedle(event.target.value)}
            />
          </div>
          <Segmented
            label="Sort repos"
            value={sort}
            options={[
              { value: "order", label: "release order" },
              { value: "name", label: "name" },
              { value: "state", label: "state" },
            ]}
            onChange={setSort}
          />
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <input type="checkbox" checked={hideQuiet} onChange={(event) => setHideQuiet(event.target.checked)} />
            Hide repos with nothing since their tag
          </label>
        </div>
        <ul className="max-h-[50dvh] divide-y overflow-y-auto rounded-lg border">
          {shown.length === 0 && (
            <li className="px-3 py-6 text-center text-sm text-muted-foreground">No repo matches the filter.</li>
          )}
          {shown.map((release) => {
            const refusal = runRefusal(release);
            const on = chosen.has(release.key);
            const upstream = release.needs.filter((link) => !link.optional && chosen.has(link.key));
            return (
              <li key={release.key} className="space-y-1 px-3 py-2">
                <label className="flex items-center gap-2 text-sm" title={refusal ?? undefined}>
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={refusal !== null}
                    onChange={(event) => toggle(release.key, event.target.checked)}
                  />
                  <span className={cn("font-medium", refusal && "text-muted-foreground")}>{release.name}</span>
                  <StateBadge release={release} />
                  <span className="text-xs text-muted-foreground">
                    {release.tag ?? "never tagged"}
                    {release.commitCount > 0 ? `, ${release.commitCount} commits since` : ", nothing since"}
                  </span>
                </label>
                {refusal && <div className="pl-6 text-xs text-muted-foreground">{refusal}</div>}
                {on && (
                  <div className="flex flex-wrap items-center gap-2 pl-6 text-xs text-muted-foreground">
                    <Input
                      aria-label={`Tag for ${release.name}`}
                      className="h-7 w-32 font-mono"
                      value={tags[release.key] ?? release.nextTag}
                      onChange={(event) => setTags({ ...tags, [release.key]: event.target.value })}
                    />
                    {upstream.length > 0 ? (
                      <span>
                        After {upstream.map((link) => link.name).join(", ")}, raising{" "}
                        {upstream.map((link) => (link.spec ? `${link.name} ${link.spec}` : link.name)).join(", ")}
                      </span>
                    ) : (
                      <span>Starts at once</span>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {chosenHidden > 0 && (
          <p className="text-xs text-muted-foreground">
            {chosenHidden} chosen repo{chosenHidden === 1 ? " is" : "s are"} hidden by the filter and still in the run.
          </p>
        )}
        {warnings.length > 0 && (
          <ul className="space-y-0.5 text-xs text-warn">
            {warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={picked.length === 0 || missingTag || action.isPending}
            onClick={() =>
              action.mutate(
                { path: "", body: { repos: picked.map((release) => ({ key: release.key, tag: tagOf(release) })) } },
                {
                  onSuccess: () => {
                    setChosen(new Set());
                    setTags({});
                    onClose();
                  },
                },
              )
            }
          >
            <Rocket /> Start release run of {picked.length} repo{picked.length === 1 ? "" : "s"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
