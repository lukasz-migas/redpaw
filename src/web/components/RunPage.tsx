/**
 * One workflow run on one page: its jobs and steps, and for a finished job the test results read
 * from its log, its annotations and the end of the log with error lines marked (ADR 0009).
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Ban, ExternalLink, RotateCw } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { JobSummary, LogLine, RunAction, RunDetail, TestReport } from "../../shared/types.ts";
import { ago, post, useJob, useRun, useRunReports } from "../api.ts";
import { ErrorText } from "./form.tsx";
import { Section } from "./Section.tsx";
import { runLabel, runTone, ToneIcon } from "./status.tsx";
import { SummaryPanel } from "./Summary.tsx";

/** The failures of a report beyond this many are counted, not listed. */
const MAX_FAILURES = 50;

/** Counts and failed tests of one report, from a job log or from a report file. */
export function TestResults({ report }: { report: TestReport }) {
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
        <span className={report.failed > 0 ? "text-red-500" : "text-muted-foreground"}>{counts.join(", ")}</span>
      </p>
      {report.failures.length > 0 && (
        <ul className="divide-y rounded-lg border">
          {report.failures.slice(0, MAX_FAILURES).map((failure, index) => (
            // a test can fail twice in one report (retries), so the name alone is not a key
            <li key={`${failure.name} ${index}`} className="space-y-0.5 px-3 py-1.5">
              <p className="break-words font-mono text-xs">{failure.name}</p>
              {failure.message && <p className="break-words text-xs text-muted-foreground">{failure.message}</p>}
            </li>
          ))}
          {hidden > 0 && <li className="px-3 py-1.5 text-xs text-muted-foreground">and {hidden} more</li>}
        </ul>
      )}
    </div>
  );
}

/** The end of a job log. It opens scrolled to the bottom, where the failure is. */
export function LogTail({ lines }: { lines: LogLine[] }) {
  return (
    <pre
      ref={(node) => {
        if (node) node.scrollTop = node.scrollHeight;
      }}
      className="max-h-[32rem] overflow-auto rounded-lg border bg-muted/30 py-2 font-mono text-xs leading-5"
    >
      {lines.map((line, index) => (
        // keyed by position: lines repeat, and the list is never reordered
        <div key={index} className={cn("px-3", line.error && "bg-red-500/10 text-red-600 dark:text-red-400")}>
          {line.text || " "}
        </div>
      ))}
    </pre>
  );
}

function JobDetails({ slug, job }: { slug: string; job: JobSummary }) {
  const { data: report, error, isLoading } = useJob(slug, job.id, true);
  if (!report) {
    return (
      <>
        {isLoading && <p className="text-xs text-muted-foreground">Reading the log</p>}
        <ErrorText error={error} />
      </>
    );
  }
  return (
    <>
      {report.tests.map((tests) => (
        <TestResults key={tests.source} report={tests} />
      ))}
      {report.annotations.length > 0 && (
        <ul className="space-y-1">
          {report.annotations.map((annotation, index) => (
            // keyed by position: annotations have no id and can repeat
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
      {report.log.length > 0 ? (
        <LogTail lines={report.log} />
      ) : (
        <p className="text-xs text-muted-foreground">
          {report.logError ? `The log could not be read: ${report.logError}` : "No log yet."}
        </p>
      )}
    </>
  );
}

function Job({ slug, job }: { slug: string; job: JobSummary }) {
  const tone = runTone(job);
  const [open, setOpen] = useState(tone === "bad");
  const finished = job.status === "completed";
  return (
    <details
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
          <ol className="space-y-0.5">
            {job.steps.map((step) => (
              <li
                key={step.number}
                className={cn(
                  "flex items-center gap-1.5 text-xs",
                  runTone(step) === "bad" ? "font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                <ToneIcon tone={runTone(step)} label={runLabel(step)} className="size-3" />
                {step.name}
              </li>
            ))}
          </ol>
          {finished && job.conclusion !== "skipped" && <JobDetails slug={slug} job={job} />}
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

function RunActions({ run }: { run: RunDetail }) {
  const client = useQueryClient();
  const act = useMutation({
    mutationFn: (action: RunAction) => post(`/api/runs/${action}`, { slug: run.slug, runId: run.run.id }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["run", run.slug.toLowerCase(), run.run.id] }),
  });
  const failed = runTone(run.run) === "bad";
  return (
    <div className="flex flex-wrap items-center gap-2">
      {run.run.status !== "completed" ? (
        <Button variant="outline" size="sm" disabled={act.isPending} onClick={() => act.mutate("cancel")}>
          <Ban /> Cancel
        </Button>
      ) : (
        <>
          {failed && (
            <Button variant="outline" size="sm" disabled={act.isPending} onClick={() => act.mutate("rerun-failed")}>
              <RotateCw /> Rerun failed jobs
            </Button>
          )}
          <Button variant="outline" size="sm" disabled={act.isPending} onClick={() => act.mutate("rerun")}>
            <RotateCw /> Rerun all jobs
          </Button>
        </>
      )}
      <ErrorText error={act.error} />
    </div>
  );
}

export function RunPage({ slug, runId, now }: { slug: string; runId: number; now: number }) {
  const { data: run, error, isLoading } = useRun(slug, runId);
  const back = (
    <a href="#/" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
      <ArrowLeft className="size-3.5" /> Board
    </a>
  );
  if (!run) {
    return (
      <div className="space-y-3">
        {back}
        {isLoading && <p className="text-sm text-muted-foreground">Loading run</p>}
        <ErrorText error={error} className="text-sm" />
      </div>
    );
  }

  const tone = runTone(run.run);
  const hasFailedJob = run.jobs.some((job) => job.conclusion === "failure");
  return (
    <article className="space-y-6">
      <header className="space-y-2">
        {back}
        <h1 className="text-lg font-semibold leading-snug">
          {run.run.title} <span className="font-normal text-muted-foreground">#{run.run.runNumber}</span>
        </h1>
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
          <a href={run.run.url} target="_blank" rel="noreferrer" className="ml-auto flex items-center gap-1 hover:text-foreground">
            <ExternalLink className="size-3.5" /> GitHub
          </a>
        </div>
        <RunActions run={run} />
      </header>

      {run.run.status === "completed" && hasFailedJob && (
        <SummaryPanel kind="run" slug={run.slug} id={run.run.id} subject={`${run.run.id}:${run.attempt}`} now={now} />
      )}

      <Reports run={run} />

      <Section title={`Jobs ${run.jobs.length}`}>
        {run.jobs.length === 0 && <p className="text-sm text-muted-foreground">No jobs yet.</p>}
        {run.jobs.map((job) => (
          <Job key={job.id} slug={run.slug} job={job} />
        ))}
      </Section>
    </article>
  );
}
