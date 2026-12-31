/**
 * One workflow run on one page: its jobs and steps, the log of any step (the failed or running one
 * open first, read again every few seconds while the job runs), and for a finished job the test
 * results read from its log and its annotations (ADR 0009). A rerun also sets its failed tests
 * against the attempt before.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Bot, ChevronDown, ChevronUp, ExternalLink, RefreshCw, RotateCw, Search } from "lucide-react";
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { cn } from "@/lib/utils";
import type { RepoRow } from "../../shared/board.ts";
import { failedRun, jobRerunProblem } from "../../shared/ci.ts";
import type {
  AttemptJobRef,
  HandoffTest,
  JobReport,
  JobSummary,
  LogLine,
  RunAction,
  RunDetail,
  RunSummary,
  StepLog,
  StepSummary,
  TestChangeKind,
  TestReport,
} from "../../shared/types.ts";
import { ago, post, useAttemptComparison, useConfig, useJob, useRun, useRunReports } from "../api.ts";
import type { Route } from "../route.ts";
import { tracked } from "../toast.ts";
import { Breadcrumbs } from "./Breadcrumbs.tsx";
import { ErrorText } from "./form.tsx";
import { GitHubLink } from "./GitHubLink.tsx";
import { HandoffDialog, type HandoffSource } from "./HandoffDialog.tsx";
import { DetailLoading } from "./PageLoading.tsx";
import { ReadStatus } from "./ReadStatus.tsx";
import { CancelRunButton, runAction } from "./RunButtons.tsx";
import { Section } from "./Section.tsx";
import { SummaryPanel } from "./Summary.tsx";
import { runLabel, runTone, ToneIcon } from "./status.tsx";

/** The failures of a report beyond this many are counted, not listed. */
const MAX_FAILURES = 50;

/** Hands one failed test to a coding agent (ADR 0027); null while that is off in the settings. */
const HandTest = createContext<((test: HandoffTest, job: number | null) => void) | null>(null);

/**
 * Counts and failed tests of one report, from a job log (`job` its id) or from a report file, each
 * failed test with "Hand to agent" when that is on.
 */
export function TestResults({ report, job = null }: { report: TestReport; job?: number | null }) {
  const hand = useContext(HandTest);
  const counts = [
    `${report.failed} failed`,
    report.passed !== null && `${report.passed} passed`,
    report.skipped !== null && report.skipped > 0 && `${report.skipped} skipped`,
  ].filter(Boolean);
  const hidden = report.failures.length - MAX_FAILURES;
  return (
    <div className="space-y-1">
      <p className="text-sm">
        <span className="font-medium">{report.source}</span>{" "}
        <span className={report.failed > 0 ? "text-bad" : "text-muted-foreground"}>{counts.join(", ")}</span>
      </p>
      {report.failures.length > 0 && (
        <ul className="divide-y rounded-lg border">
          {report.failures.slice(0, MAX_FAILURES).map((failure, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a test can fail twice in one report (retries), so the name alone is not a key
            <li key={`${failure.name} ${index}`} className="flex items-start gap-2 px-3 py-1.5">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="break-words font-mono text-xs">{failure.name}</p>
                {failure.message && <p className="break-words text-xs text-muted-foreground">{failure.message}</p>}
              </div>
              {hand && (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  title="Hand to agent"
                  aria-label={`Hand ${failure.name} to agent`}
                  onClick={() => hand({ source: report.source, ...failure }, job)}
                >
                  <Bot />
                </Button>
              )}
            </li>
          ))}
          {hidden > 0 && <li className="px-3 py-1.5 text-xs text-muted-foreground">and {hidden} more</li>}
        </ul>
      )}
    </div>
  );
}

/** Indices of the lines that contain the query, ignoring case; none for an empty query. */
export function matchingLines(lines: LogLine[], query: string): number[] {
  const needle = query.toLowerCase();
  if (!needle) return [];
  const found: number[] = [];
  lines.forEach((line, index) => {
    if (line.text.toLowerCase().includes(needle)) found.push(index);
  });
  return found;
}

/** The text of a line with each match of the query marked. */
function Highlighted({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text || " "}</>;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // split with a capture group: the matches are the odd parts
  const parts = text.split(new RegExp(`(${escaped})`, "i"));
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts repeat, and the list is never reordered
          <mark key={index} className="rounded-sm bg-warn/30 text-inherit">
            {part}
          </mark>
        ) : (
          part
        ),
      )}
      {!text && " "}
    </>
  );
}

/**
 * The end of a job log. It opens scrolled to the bottom, where the failure is, and stays there as
 * lines arrive unless the reader has scrolled up. With a query, its matches are marked and the
 * active line is scrolled into view.
 */
export function LogTail({
  lines,
  query = "",
  activeLine = null,
}: {
  lines: LogLine[];
  query?: string;
  /** Index of the line of the current match. */
  activeLine?: number | null;
}) {
  const box = useRef<HTMLPreElement>(null);
  const atEnd = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: new lines are the reason to scroll
  useLayoutEffect(() => {
    if (box.current && atEnd.current && activeLine === null) box.current.scrollTop = box.current.scrollHeight;
  }, [lines]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new query moves the match even on the same line
  useLayoutEffect(() => {
    const node = box.current;
    const line = node?.querySelector<HTMLElement>(`[data-line="${activeLine}"]`);
    if (node && line) node.scrollTop = line.offsetTop - node.clientHeight / 2;
  }, [activeLine, query]);
  return (
    <pre
      ref={box}
      onScroll={(event) => {
        const node = event.currentTarget;
        atEnd.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
      }}
      className="relative max-h-[32rem] overflow-auto rounded-lg border bg-muted/30 py-2 font-mono text-xs leading-5"
    >
      {lines.map((line, index) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: lines repeat, and the list is never reordered
          key={index}
          data-line={index}
          className={cn(
            "px-3",
            line.error && "bg-bad/10 text-bad",
            index === activeLine && "bg-warn/15 ring-1 ring-warn/40 ring-inset",
          )}
        >
          <Highlighted text={line.text} query={query} />
        </div>
      ))}
    </pre>
  );
}

/** A search box over the log on show: the match count, and buttons to step through the matches. */
function LogSearch({
  query,
  onQuery,
  current,
  total,
  onMove,
}: {
  query: string;
  onQuery: (query: string) => void;
  /** Index of the current match; -1 without one. */
  current: number;
  total: number;
  onMove: (step: 1 | -1) => void;
}) {
  return (
    <div className="flex items-center gap-1">
      <div className="relative min-w-0 flex-1">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") onMove(event.shiftKey ? -1 : 1);
            else if (event.key === "Escape" && query) onQuery("");
            else return;
            event.preventDefault();
          }}
          placeholder="Search the log"
          aria-label="Search the log"
          className="pl-8 pointer-coarse:h-11"
        />
      </div>
      {query && (
        <span className="shrink-0 px-1 text-xs text-muted-foreground tabular-nums" aria-live="polite">
          {total === 0 ? "No matches" : `${current + 1} of ${total}`}
        </span>
      )}
      <Button
        variant="ghost"
        size="icon"
        className="pointer-coarse:size-11"
        aria-label="Previous match"
        title="Previous match (Shift+Enter)"
        disabled={total === 0}
        onClick={() => onMove(-1)}
      >
        <ChevronUp />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="pointer-coarse:size-11"
        aria-label="Next match"
        title="Next match (Enter)"
        disabled={total === 0}
        onClick={() => onMove(1)}
      >
        <ChevronDown />
      </Button>
    </div>
  );
}

function JobDetails({
  slug,
  job,
  step,
  report,
  query,
  activeLine,
  now,
}: {
  slug: string;
  job: JobSummary;
  /** Number of the step whose log to show; null for the end of the whole log. */
  step: number | null;
  report: JobReport;
  query: string;
  activeLine: number | null;
  now: number;
}) {
  const live = job.status !== "completed";
  const failedStep =
    !live && step !== null && job.steps.some((entry) => entry.number === step && runTone(entry) === "bad");
  return (
    <>
      {report.tests.map((tests) => (
        <TestResults key={tests.source} report={tests} job={job.id} />
      ))}
      {report.annotations.length > 0 && (
        <ul className="space-y-1">
          {report.annotations.map((annotation, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: annotations have no id and can repeat
            <li key={index} className="text-xs">
              <Badge variant={annotation.level === "failure" ? "destructive" : "outline"}>{annotation.level}</Badge>{" "}
              {annotation.path && annotation.path !== ".github" && (
                <span className="font-mono text-muted-foreground">
                  {annotation.path}
                  {annotation.line !== null && `:${annotation.line}`}{" "}
                </span>
              )}
              <span className="whitespace-pre-wrap break-words">
                {annotation.title && `${annotation.title}: `}
                {annotation.message}
              </span>
            </li>
          ))}
        </ul>
      )}
      {failedStep && step !== null && (
        <SummaryPanel
          key={`summary-${step}`}
          kind="step"
          slug={slug}
          id={job.id}
          step={step}
          subject={`${job.id}:${step}`}
          now={now}
        />
      )}
      {step !== null && report.steps.length > 0 ? (
        <StepLogView
          // a fresh log box per step, opening at its end or its first match
          key={step}
          step={job.steps.find((entry) => entry.number === step)}
          log={report.steps.find((entry) => entry.number === step)}
          query={query}
          activeLine={activeLine}
        />
      ) : report.log.length > 0 ? (
        <>
          <p className="text-xs text-muted-foreground">End of the log</p>
          <LogTail lines={report.log} query={query} activeLine={activeLine} />
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          {report.logError && live ? (
            <>
              GitHub has no log for this job yet ({report.logError}); it may offer it only once the job finishes.{" "}
              <a href={job.url} target="_blank" rel="noreferrer" className="underline underline-offset-2">
                Watch it live on GitHub
              </a>
            </>
          ) : report.logError ? (
            `The log could not be read: ${report.logError}`
          ) : (
            "No log yet."
          )}
        </p>
      )}
    </>
  );
}

/** The log of one step, or a note when the step wrote nothing. */
function StepLogView({
  step,
  log,
  query,
  activeLine,
}: {
  step: StepSummary | undefined;
  log: StepLog | undefined;
  query: string;
  activeLine: number | null;
}) {
  if (!log || log.lines.length === 0) {
    const started = step?.status === "in_progress" || step?.status === "completed";
    return (
      <p className="text-xs text-muted-foreground">
        {step?.name ?? "This step"} {started ? "wrote nothing to the log yet." : "has not started yet."}
      </p>
    );
  }
  return (
    <>
      <p className="text-xs text-muted-foreground">
        Log of <span className="font-medium text-foreground">{step?.name ?? `step ${log.number}`}</span>
        {log.omitted > 0 && `, last ${log.lines.length} lines (${log.omitted} earlier lines left out)`}
      </p>
      <LogTail lines={log.lines} query={query} activeLine={activeLine} />
    </>
  );
}

const NO_LINES: LogLine[] = [];

function Job({
  slug,
  job,
  now,
  focused,
  onRerun,
}: {
  slug: string;
  job: JobSummary;
  now: number;
  focused?: boolean;
  onRerun?: () => void;
}) {
  const tone = runTone(job);
  // failed jobs and jobs in progress are the ones worth watching
  const [open, setOpen] = useState(focused ?? (tone === "bad" || job.status === "in_progress"));
  const details = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    if (focused) {
      setOpen(true);
      details.current?.scrollIntoView({ block: "nearest" });
    }
  }, [focused]);
  // a queued or skipped job has written no log
  const readable = job.status === "in_progress" || (job.status === "completed" && job.conclusion !== "skipped");
  const live = job.status !== "completed";
  const { data: report, error, isLoading } = useJob(slug, job.id, open && readable, live);
  // until the reader picks a step: the failed one, or the one running now (following it as it moves)
  const [picked, setPicked] = useState<number | null | undefined>(undefined);
  const step =
    picked !== undefined
      ? picked
      : (job.steps.find((entry) => runTone(entry) === "bad")?.number ??
        job.steps.find((entry) => entry.status === "in_progress")?.number ??
        null);
  // the query stays while the reader moves between steps; the current match starts over
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const needle = query.trim();
  const byStep = step !== null && (report?.steps.length ?? 0) > 0;
  const shown = !report
    ? NO_LINES
    : byStep
      ? (report.steps.find((entry) => entry.number === step)?.lines ?? NO_LINES)
      : report.log;
  const matches = useMemo(() => matchingLines(shown, needle), [shown, needle]);
  // live logs grow and shrink to their last lines, so keep the current match in range
  const current = matches.length === 0 ? -1 : Math.min(active, matches.length - 1);
  const perStep = useMemo(
    () => new Map((report?.steps ?? []).map((entry) => [entry.number, matchingLines(entry.lines, needle).length])),
    [report, needle],
  );
  const searchable = report !== undefined && (report.log.length > 0 || report.steps.length > 0);
  return (
    <details
      ref={details}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="overflow-hidden rounded-lg border bg-card"
    >
      <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm">
        <ToneIcon tone={tone} label={runLabel(job)} />
        <span className="min-w-0 flex-1 truncate">{job.name}</span>
        <span className="text-xs text-muted-foreground">{runLabel(job)}</span>
        <a href={job.url} target="_blank" rel="noreferrer" aria-label={`Open ${job.name} on GitHub`}>
          <ExternalLink className="size-3.5 text-muted-foreground hover:text-foreground" />
        </a>
      </summary>
      {open && (
        <div className="space-y-3 border-t px-3 py-2">
          {onRerun && (
            <Button variant="outline" size="xs" onClick={onRerun}>
              <RotateCw /> Rerun job
            </Button>
          )}
          <ol className="space-y-px">
            {job.steps.map((entry) => {
              const selected = readable && entry.number === step;
              const hits = needle ? (perStep.get(entry.number) ?? 0) : 0;
              const content = (
                <>
                  <ToneIcon tone={runTone(entry)} label={runLabel(entry)} className="size-3" />
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  {hits > 0 && (
                    <span
                      className="shrink-0 rounded-full bg-warn/20 px-1.5 text-[11px] text-foreground tabular-nums"
                      title={`${hits} matching line${hits === 1 ? "" : "s"}`}
                    >
                      {hits}
                    </span>
                  )}
                  {entry.startedAt && entry.completedAt && (
                    <span className="shrink-0 text-muted-foreground">
                      {ago(entry.startedAt, Date.parse(entry.completedAt))}
                    </span>
                  )}
                </>
              );
              const className = cn(
                "flex w-full items-center gap-1.5 rounded px-1.5 py-0.5 text-left text-xs",
                runTone(entry) === "bad" ? "font-medium text-foreground" : "text-muted-foreground",
                selected && "bg-muted text-foreground",
              );
              return (
                <li key={entry.number}>
                  {readable ? (
                    <button
                      type="button"
                      aria-pressed={selected}
                      title={selected ? "Show the end of the whole log" : "Show the log of this step"}
                      className={cn(className, "hover:bg-muted/60")}
                      onClick={() => {
                        setPicked(selected ? null : entry.number);
                        setActive(0);
                      }}
                    >
                      {content}
                    </button>
                  ) : (
                    <div className={className}>{content}</div>
                  )}
                </li>
              );
            })}
          </ol>
          {readable && searchable && (
            <LogSearch
              query={query}
              onQuery={(next) => {
                setQuery(next);
                setActive(0);
              }}
              current={current}
              total={matches.length}
              onMove={(move) => setActive((current + move + matches.length) % matches.length)}
            />
          )}
          {readable && report && (
            <JobDetails
              slug={slug}
              now={now}
              job={job}
              step={step}
              report={report}
              query={needle}
              activeLine={current >= 0 ? (matches[current] ?? null) : null}
            />
          )}
          {readable && !report && (
            <>
              {isLoading && <p className="text-xs text-muted-foreground">Reading the log</p>}
              <ErrorText error={error} />
            </>
          )}
        </div>
      )}
    </details>
  );
}

function Reports({ run }: { run: RunDetail }) {
  const { data: reports, error } = useRunReports(run);
  if (error) return <ErrorText error={error} />;
  if (!reports || reports.length === 0) return null; // most repos store no report files
  return (
    <Section title="Test reports">
      {reports.map((report) => (
        <TestResults key={report.source} report={report} />
      ))}
    </Section>
  );
}

const CHANGE_GROUPS: { kind: TestChangeKind; title: string; tone: string }[] = [
  { kind: "new", title: "Newly failing", tone: "text-bad" },
  { kind: "still", title: "Still failing", tone: "text-bad" },
  { kind: "recovered", title: "Passed on rerun", tone: "text-ok" },
  { kind: "unknown", title: "Not run or unknown", tone: "text-muted-foreground" },
];

/** A job on GitHub, opened at the step a comparison points at when there is one. */
function AttemptJobLink({ job }: { job: AttemptJobRef }) {
  return (
    <a
      href={job.step ? `${job.url}#step:${job.step.number}:1` : job.url}
      target="_blank"
      rel="noreferrer"
      className="underline underline-offset-2 hover:text-foreground"
    >
      {job.name}
      {job.step && ` / ${job.step.name}`}
    </a>
  );
}

/** Failed tests of a rerun set against the attempt before it, grouped by how they changed. */
function AttemptChanges({ run }: { run: RunDetail }) {
  const { data: comparison, error } = useAttemptComparison(run);
  const title = `Tests against attempt ${run.attempt - 1}`;
  if (error) {
    return (
      <Section title={title}>
        <ErrorText error={error} />
      </Section>
    );
  }
  if (!comparison || comparison.tests.length === 0) return null;
  return (
    <Section title={title}>
      {CHANGE_GROUPS.map(({ kind, title, tone }) => {
        const tests = comparison.tests.filter((test) => test.kind === kind);
        if (tests.length === 0) return null;
        const hidden = tests.length - MAX_FAILURES;
        return (
          <div key={kind} className="space-y-1">
            <p className="text-sm">
              <span className={cn("font-medium", tone)}>{title}</span>{" "}
              <span className="text-muted-foreground">{tests.length}</span>
            </p>
            <ul className="divide-y rounded-lg border">
              {tests.slice(0, MAX_FAILURES).map((test) => {
                const job = test.job ?? test.previousJob;
                return (
                  <li key={`${job?.id} ${test.source} ${test.name}`} className="space-y-0.5 px-3 py-1.5">
                    <p className="break-words font-mono text-xs">{test.name}</p>
                    <p className="break-words text-xs text-muted-foreground">
                      {test.source}
                      {job && (
                        <>
                          , <AttemptJobLink job={job} />
                        </>
                      )}
                      {test.reason && `: ${test.reason}`}
                    </p>
                    {test.message && kind !== "recovered" && (
                      <p className="break-words text-xs text-muted-foreground">{test.message}</p>
                    )}
                  </li>
                );
              })}
              {hidden > 0 && <li className="px-3 py-1.5 text-xs text-muted-foreground">and {hidden} more</li>}
            </ul>
          </div>
        );
      })}
    </Section>
  );
}

function RunActions({ run, onHand, busy }: { run: RunDetail; onHand: (() => void) | null; busy: boolean }) {
  const client = useQueryClient();
  const act = useMutation({
    mutationFn: ({ action, target }: { action: RunAction; target: RunSummary }) => runAction(run.slug, target, action),
    onSuccess: () => client.invalidateQueries({ queryKey: ["run", run.slug.toLowerCase(), run.run.id] }),
  });
  const failed = runTone(run.run) === "bad";
  return (
    <div className="flex flex-wrap items-center gap-2">
      {/* mounted for runs of any state, so its dialog stays open when the run finishes */}
      <CancelRunButton
        slug={run.slug}
        run={run.run}
        size="sm"
        disabled={busy || act.isPending}
        onConfirm={(target) => act.mutate({ action: "cancel", target })}
      />
      {run.run.status === "completed" && (
        <>
          {failed && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy || act.isPending}
              onClick={() => act.mutate({ action: "rerun-failed", target: run.run })}
            >
              <RotateCw /> Rerun failed jobs
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={busy || act.isPending}
            onClick={() => act.mutate({ action: "rerun", target: run.run })}
          >
            <RotateCw /> Rerun all jobs
          </Button>
          {onHand && (
            <Button variant="outline" size="sm" onClick={onHand}>
              <Bot /> Hand to agent
            </Button>
          )}
        </>
      )}
    </div>
  );
}

interface JobRerunTarget {
  job: JobSummary;
  run: RunSummary;
  attempt: number;
}

/** One workflow run: its jobs, logs, test results, summary, and hand-off to a coding agent. */
export function RunPage({
  slug,
  runId,
  failure,
  readOnly = false,
  now,
  row = null,
}: {
  slug: string;
  runId: number;
  /** A failure link opens this job, or the first failed job of the attempt. */
  failure?: true | number;
  readOnly?: boolean;
  now: number;
  /** The repo's row on the board, for the worktrees a run can be handed to an agent in. */
  row?: RepoRow | null;
}) {
  const client = useQueryClient();
  const [target, setTarget] = useState<JobRerunTarget | null>(null);
  const [rerun, setRerun] = useState<{ attempt: number; until: number } | null>(null);
  const restart = useMutation({
    mutationFn: ({ job, run, attempt }: JobRerunTarget) =>
      tracked(
        () => post("/api/runs/rerun-job", { slug, runId: run.id, jobId: job.id, attempt }),
        `Restarting ${job.name}`,
        `Restart requested for ${job.name}`,
        { history: true },
      ),
    onSuccess: (_, { attempt }) => {
      setTarget(null);
      setRerun({ attempt, until: Date.now() + 30_000 });
      return client.invalidateQueries({ queryKey: ["run", slug.toLowerCase(), runId] });
    },
  });
  const query = useRun(slug, runId, rerun);
  const { data: run, error, isLoading } = query;
  const config = useConfig();
  const [handing, setHanding] = useState<HandoffSource | null>(null);
  const route: Route = { page: "run", slug, runId, failure };
  if (isLoading) return <DetailLoading route={route} />;
  const back = <Breadcrumbs route={route} />;
  const refresh = (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Button
        variant="outline"
        size="sm"
        disabled={query.isFetching}
        onClick={() => void query.refetch({ cancelRefetch: false })}
      >
        <RefreshCw className={cn(query.isFetching && "animate-spin")} /> Refresh run
      </Button>
      <ReadStatus
        label="CI run and jobs"
        at={query.dataUpdatedAt ? new Date(query.dataUpdatedAt).toISOString() : null}
        now={now}
        refreshing={query.isFetching}
        cached={query.dataUpdatedAt > 0 && query.isStale}
        error={error}
      />
    </div>
  );
  if (!run) {
    return (
      <div className="space-y-3">
        {back}
        {refresh}
        <ErrorText error={error} className="text-sm" />
        {failure && <GitHubLink href={`https://github.com/${slug}/actions/runs/${runId}`} />}
      </div>
    );
  }

  const tone = runTone(run.run);
  const focusedJob = failure
    ? (run.jobs.find((job) => job.id === failure && failedRun(job)) ?? run.jobs.find(failedRun))?.id
    : undefined;
  const waitingForRerun = rerun !== null && run.attempt <= rerun.attempt;
  const targetChanged = target !== null && (target.attempt !== run.attempt || run.run.status !== "completed");
  const hasFailedJob = run.jobs.some((job) => job.conclusion === "failure");
  const canHand = !readOnly && config?.agentHandoff === true && run.run.status === "completed";
  const handTest = canHand
    ? (test: HandoffTest, job: number | null) => setHanding({ kind: "test", slug: run.slug, id: run.run.id, job, test })
    : null;
  return (
    <article className="space-y-6">
      <header className="space-y-2">
        {back}
        <div className="flex min-w-0 items-start gap-1">
          <h1 className="min-w-0 text-2xl leading-tight font-semibold tracking-tight break-words sm:text-3xl">
            {run.run.title} <span className="font-normal text-muted-foreground">#{run.run.runNumber}</span>
          </h1>
          <GitHubLink href={run.run.url} />
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            <ToneIcon tone={tone} label={runLabel(run.run)} className="size-3.5" />
            <span className="capitalize text-foreground">{runLabel(run.run)}</span>
          </span>
          <span>
            {run.slug}: {run.workflowName}
            {run.branch && (
              <>
                {" "}
                on <span className="font-mono text-foreground">{run.branch}</span>
              </>
            )}{" "}
            at <span className="font-mono">{run.run.sha}</span>, {run.run.event}
            {run.attempt > 1 && `, attempt ${run.attempt}`}, updated {ago(run.run.updatedAt, now)} ago
          </span>
        </div>
        {!readOnly && (
          <RunActions
            run={run}
            busy={restart.isPending || waitingForRerun}
            onHand={canHand && hasFailedJob ? () => setHanding({ kind: "run", slug: run.slug, id: run.run.id }) : null}
          />
        )}
        {refresh}
        {waitingForRerun && (
          <p className="text-xs text-muted-foreground" role="status">
            {now < rerun.until
              ? `Waiting for GitHub to show attempt ${rerun.attempt + 1}.`
              : "GitHub accepted the rerun. Refresh to check for the new attempt."}
          </p>
        )}
        <ErrorText error={error} />
      </header>

      {run.run.status === "completed" && hasFailedJob && (
        <SummaryPanel
          key={run.attempt}
          kind="run"
          slug={run.slug}
          id={run.run.id}
          subject={`${run.run.id}:${run.attempt}`}
          now={now}
        />
      )}

      <AttemptChanges run={run} />

      <HandTest.Provider value={handTest}>
        <Reports run={run} />

        <Section title={`Jobs ${run.jobs.length}`}>
          {run.jobs.length === 0 && <p className="text-sm text-muted-foreground">No jobs yet.</p>}
          {run.jobs.map((job) => (
            <Job
              key={job.id}
              slug={run.slug}
              job={job}
              now={now}
              focused={failure ? focusedJob === job.id : undefined}
              onRerun={
                !readOnly && !waitingForRerun && !restart.isPending && !jobRerunProblem(run, job, now)
                  ? () => {
                      restart.reset();
                      setTarget({ job, run: run.run, attempt: run.attempt });
                    }
                  : undefined
              }
            />
          ))}
        </Section>
      </HandTest.Provider>

      <Dialog open={target !== null} onOpenChange={(open) => !open && !restart.isPending && setTarget(null)}>
        {target && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Rerun job?</DialogTitle>
              <DialogDescription className="break-words">
                {target.job.name} in run #{target.run.runNumber} ({target.run.title}), attempt {target.attempt}. GitHub
                will also rerun jobs that depend on this job.
              </DialogDescription>
            </DialogHeader>
            {targetChanged && <ErrorText error="The run changed. Close this dialog and choose a job again." />}
            <ErrorText error={restart.error} />
            <DialogFooter>
              <Button variant="outline" disabled={restart.isPending} onClick={() => setTarget(null)}>
                Cancel
              </Button>
              <Button disabled={targetChanged || restart.isPending} onClick={() => restart.mutate(target)}>
                {restart.isPending ? "Requesting rerun…" : "Rerun job"}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>

      {handing && (
        <HandoffDialog
          source={handing}
          title={
            handing.kind === "test"
              ? `Hand ${handing.test.name} to an agent`
              : `Hand run #${run.run.runNumber} to an agent`
          }
          places={(row?.local?.worktrees ?? []).map(({ path, branch }) => ({ path, branch }))}
          branches={run.branch ? [run.branch] : []}
          mainPath={row?.local?.path ?? null}
          onClose={() => setHanding(null)}
        />
      )}
    </article>
  );
}
