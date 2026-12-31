/** Small status indicators shared across the board. Every state has an icon and a label, never colour alone. */

import {
  ArrowDown,
  ArrowUp,
  Circle,
  CircleCheck,
  CircleDashed,
  CircleSlash,
  CircleX,
  FileDiff,
  FilePlus,
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Layers,
  LoaderCircle,
  TriangleAlert,
} from "lucide-react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { localTotals } from "../../shared/board.ts";
import type {
  CheckState,
  FoundPull,
  HealthStatus,
  LocalRepo,
  Mergeable,
  PruneCandidate,
  PullDetail,
  RunSummary,
  StackPlace,
  WorktreeState,
} from "../../shared/types.ts";
import { navigate, repoHref, runHref } from "../route.ts";

export type Tone = "ok" | "bad" | "busy" | "off";

const TONE_CLASS: Record<Tone, string> = {
  ok: "text-ok",
  bad: "text-bad",
  busy: "text-warn",
  off: "text-muted-foreground",
};

export function checkTone(state: CheckState): Tone {
  if (state === "SUCCESS") return "ok";
  if (state === "FAILURE" || state === "ERROR") return "bad";
  if (state === "PENDING" || state === "EXPECTED") return "busy";
  return "off";
}

export function runTone(run: Pick<RunSummary, "status" | "conclusion">): Tone {
  if (run.status !== "completed") return "busy";
  if (run.conclusion === "success") return "ok";
  if (run.conclusion === "failure" || run.conclusion === "timed_out" || run.conclusion === "startup_failure") {
    return "bad";
  }
  return "off"; // cancelled, skipped, neutral
}

/** Human label for a run: its conclusion once finished, otherwise its status. */
export function runLabel(run: Pick<RunSummary, "status" | "conclusion">): string {
  return (run.status === "completed" ? (run.conclusion ?? "completed") : run.status).replace(/_/g, " ");
}

export function ToneIcon({ tone, label, className }: { tone: Tone; label: string; className?: string }) {
  const Icon = { ok: CircleCheck, bad: CircleX, busy: LoaderCircle, off: CircleDashed }[tone];
  return (
    <span title={label} className="inline-flex">
      <Icon
        aria-label={label}
        className={cn("size-4 shrink-0", TONE_CLASS[tone], tone === "busy" && "animate-spin", className)}
      />
    </span>
  );
}

const HEALTH_ICON: Record<HealthStatus, { icon: typeof CircleCheck; className: string }> = {
  pass: { icon: CircleCheck, className: "text-ok" },
  warn: { icon: TriangleAlert, className: "text-warn" },
  fail: { icon: CircleX, className: "text-bad" },
  "n/a": { icon: CircleDashed, className: "text-muted-foreground" },
  unavailable: { icon: CircleDashed, className: "text-warn" },
};

/** The outcome of a repo health check (ADR 0023), as an icon with a label. */
export function HealthIcon({ status, label, className }: { status: HealthStatus; label: string; className?: string }) {
  const { icon: Icon, className: tone } = HEALTH_ICON[status];
  return <Icon aria-label={label} className={cn("size-4 shrink-0", tone, className)} />;
}

/**
 * Where a finished branch landed. When given a pull request number, the badge shows that number.
 * The title says why the branch may still be in use, when it may.
 */
export function MergedBadge({
  candidate,
}: {
  candidate: Pick<PruneCandidate, "base"> & Partial<Pick<PruneCandidate, "pull" | "doubt">>;
}) {
  return (
    <Badge
      variant="outline"
      className="shrink-0 text-merged"
      title={candidate.doubt ?? `Its work is in ${candidate.base}, so it can be pruned`}
    >
      <GitMerge />
      {candidate.pull ? `merged in #${candidate.pull}` : `merged into ${candidate.base}`}
    </Badge>
  );
}

/**
 * Whether an open pull request merges cleanly: "conflicts" when it does not, "ready" when it does.
 * A draft is never called ready, and nothing shows while GitHub is still working it out.
 */
export function MergeBadge({ mergeable, isDraft }: { mergeable: Mergeable | undefined; isDraft: boolean }) {
  if (mergeable === "CONFLICTING") {
    return (
      <Badge variant="outline" className="shrink-0 text-bad" title="Conflicts with its base branch">
        <TriangleAlert />
        conflicts
      </Badge>
    );
  }
  if (mergeable !== "MERGEABLE" || isDraft) return null;
  return (
    <Badge variant="outline" className="shrink-0 text-ok" title="Merges into its base branch without conflicts">
      <CircleCheck />
      ready
    </Badge>
  );
}

/** Open, draft, merged or closed, with GitHub's usual icon and colour. */
export function PullStateIcon({
  state,
  isDraft,
}: {
  state: FoundPull["state"] | PullDetail["state"];
  isDraft: boolean;
}) {
  const now = state.toLowerCase();
  if (now === "merged") return <GitMerge className="size-4 shrink-0 text-merged" aria-label="Merged" />;
  if (now === "closed") return <GitPullRequestClosed className="size-4 shrink-0 text-bad" aria-label="Closed" />;
  if (isDraft) return <GitPullRequestDraft className="size-4 shrink-0 text-muted-foreground" aria-label="Draft" />;
  return <GitPullRequest className="size-4 shrink-0 text-ok" aria-label="Open" />;
}

/** The place of a pull request in its GitHub stack, "2/3"; nothing for one in no stack. */
export function StackBadge({ stack }: { stack: StackPlace | undefined }) {
  if (!stack) return null;
  const { position, size } = stack;
  return (
    <Badge
      variant="outline"
      className="shrink-0 text-muted-foreground tabular-nums"
      title={`Number ${position} of ${size} in a GitHub stack, counted from the bottom, which merges first`}
    >
      <Layers aria-hidden />
      <span className="sr-only">stack</span> {position}/{size}
    </Badge>
  );
}

/** The review decision of a pull request in words. */
export const REVIEW_LABEL = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes requested",
  REVIEW_REQUIRED: "review required",
} as const;

/** Marks GitHub data that the last refresh could not update, with the reason in its label. */
export function StaleMark({ reason }: { reason: string }) {
  const label = `GitHub data is out of date: ${reason}`;
  return (
    <span title={label} className="inline-flex">
      <TriangleAlert aria-label={label} className="size-4 shrink-0 text-warn" />
    </span>
  );
}

export function CheckIcon({ state, className }: { state: CheckState; className?: string }) {
  const label = state ? `Checks: ${state.toLowerCase()}` : "No checks";
  return <ToneIcon tone={checkTone(state)} label={label} className={className} />;
}

/**
 * The CI of a repo's default branch, which opens the Actions tab of the repo's page. A span rather
 * than a link, so it also works inside a row that is a link itself.
 */
export function ChecksLink({ repoKey, state }: { repoKey: string; state: CheckState }) {
  const open = (event: MouseEvent | KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    navigate(repoHref(repoKey, { tab: "actions" }));
  };
  return (
    // biome-ignore lint/a11y/useSemanticElements: an <a> cannot sit inside the row links this is used in
    <span
      role="link"
      tabIndex={0}
      title="Show recent Actions runs"
      className="inline-flex cursor-pointer rounded-sm outline-none hover:opacity-70 focus-visible:ring-2 focus-visible:ring-ring"
      onClick={open}
      onKeyDown={(event) => {
        if (event.key === "Enter") open(event);
      }}
    >
      <CheckIcon state={state} />
    </span>
  );
}

/** One finished or running workflow run as a small coloured mark that opens the run's page. */
export function RunMark({ slug, run }: { slug: string; run: RunSummary }) {
  const tone = runTone(run);
  const Icon = { ok: Circle, bad: CircleX, busy: LoaderCircle, off: CircleSlash }[tone];
  return (
    <a
      href={runHref(slug, run.id)}
      title={`#${run.runNumber} ${runLabel(run)}: ${run.title}`}
      className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Icon
        aria-label={`Run ${run.runNumber} ${runLabel(run)}`}
        className={cn("size-3.5", TONE_CLASS[tone], tone === "ok" && "fill-current", tone === "busy" && "animate-spin")}
      />
    </a>
  );
}

function Chip({ title, tone, children }: { title: string; tone?: "ok" | "warn" | "info"; children: ReactNode }) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center gap-0.5 rounded-md border px-1.5 py-0.5 font-mono text-[0.7rem] leading-none tabular-nums",
        tone === "ok" && "border-ok/30 bg-ok/10 text-ok",
        tone === "warn" && "border-warn/30 bg-warn/10 text-warn",
        tone === "info" && "border-info/30 bg-info/10 text-info",
        !tone && "text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

/** Chips for uncommitted, untracked, unpushed and behind counts. Renders nothing when all are zero. */
export function WorkChips({
  changed,
  untracked,
  ahead,
  behind,
}: Pick<WorktreeState, "changed" | "untracked" | "ahead" | "behind">) {
  return (
    <>
      {changed > 0 && (
        <Chip tone="warn" title={`${changed} changed file${changed === 1 ? "" : "s"} not committed`}>
          <FileDiff className="size-3" />
          {changed}
        </Chip>
      )}
      {untracked > 0 && (
        <Chip tone="ok" title={`${untracked} untracked file${untracked === 1 ? "" : "s"}`}>
          <FilePlus className="size-3" />
          {untracked}
        </Chip>
      )}
      {ahead > 0 && (
        <Chip tone="info" title={`${ahead} commit${ahead === 1 ? "" : "s"} not pushed`}>
          <ArrowUp className="size-3" />
          {ahead}
        </Chip>
      )}
      {behind > 0 && (
        <Chip title={`${behind} commit${behind === 1 ? "" : "s"} behind upstream`}>
          <ArrowDown className="size-3" />
          {behind}
        </Chip>
      )}
    </>
  );
}

/** Local state of a whole repo, summed over its worktrees. */
export function LocalSummary({ local }: { local: LocalRepo }) {
  const totals = localTotals(local);
  const extraWorktrees = local.worktrees.length - 1;
  if (local.error) return <span className="text-xs text-bad">{local.error}</span>;
  const clean = totals.busyWorktrees === 0 && totals.behind === 0;
  return (
    <span className="flex flex-wrap items-center gap-1">
      <WorkChips {...totals} />
      {extraWorktrees > 0 && (
        <Chip title={`${local.worktrees.length} worktrees, ${totals.busyWorktrees} with uncommitted or unpushed work`}>
          <GitBranch className="size-3" />
          {local.worktrees.length}
        </Chip>
      )}
      {clean && extraWorktrees <= 0 && <span className="text-xs text-muted-foreground">clean</span>}
    </span>
  );
}
