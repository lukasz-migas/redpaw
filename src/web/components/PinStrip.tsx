/** Pinned workflows: recent runs as a strip, with live jobs and steps while a run is in flight. */

import { useMutation } from "@tanstack/react-query";
import { Ban, Pin as PinIcon, Plus, RotateCw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { PinState, RunAction } from "../../shared/types.ts";
import { ago, post } from "../api.ts";
import { ErrorText } from "./form.tsx";
import { RunMark, runLabel, runTone, ToneIcon } from "./status.tsx";

const BORDER: Record<ReturnType<typeof runTone>, string> = {
  ok: "border-l-emerald-500",
  bad: "border-l-red-500",
  busy: "border-l-amber-500",
  off: "border-l-border",
};

function PinCard({ state, now, onRemove }: { state: PinState; now: number; onRemove: () => void }) {
  const { pin, runs } = state;
  const latest = runs[0];
  const tone = latest ? runTone(latest) : "off";
  // acts on the newest run; the card updates when the next poll sees the new state
  const act = useMutation({
    mutationFn: (action: RunAction) => post(`/api/runs/${action}`, { slug: pin.slug, runId: latest?.id }),
  });
  return (
    <article
      className={cn(
        "flex w-64 shrink-0 flex-col gap-2 rounded-lg border border-l-2 bg-card p-3 sm:w-auto",
        BORDER[tone],
      )}
    >
      <header className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium" title={pin.workflowName}>
            {pin.workflowName}
          </div>
          <div className="truncate text-xs text-muted-foreground" title={`${pin.slug} on ${pin.branch}`}>
            {pin.slug.split("/")[1]} <span className="text-muted-foreground/60">on</span> {pin.branch}
          </div>
        </div>
        <Button variant="ghost" size="icon-xs" aria-label={`Unpin ${pin.workflowName}`} onClick={onRemove}>
          <X />
        </Button>
      </header>

      {state.error ? (
        <p className="text-xs text-red-500">{state.error}</p>
      ) : latest ? (
        <>
          <a
            href={latest.url}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1.5 text-xs hover:underline"
          >
            <ToneIcon tone={tone} label={runLabel(latest)} className="size-3.5" />
            <span className="capitalize">{runLabel(latest)}</span>
            <span className="text-muted-foreground">{ago(latest.updatedAt, now)} ago</span>
            <span className="truncate text-muted-foreground/70">{latest.title}</span>
          </a>
          {latest.jobs && latest.jobs.length > 0 && (
            <ul className="space-y-0.5">
              {latest.jobs.map((job) => {
                const step = job.steps.find((s) => s.status === "in_progress");
                return (
                  <li key={job.id} className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <ToneIcon tone={runTone(job)} label={runLabel(job)} className="size-3" />
                    <span className="truncate">
                      {job.name}
                      {step && <span className="text-muted-foreground/60"> : {step.name}</span>}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          <ErrorText error={act.error} />
          <div className="mt-auto flex items-center gap-1">
            {/* oldest on the left, newest on the right */}
            {[...runs].reverse().map((run) => (
              <RunMark key={run.id} run={run} />
            ))}
            <span className="ml-auto flex gap-1">
              {latest.status !== "completed" ? (
                <Button variant="ghost" size="xs" disabled={act.isPending} onClick={() => act.mutate("cancel")}>
                  <Ban /> Cancel
                </Button>
              ) : (
                <>
                  {tone === "bad" && (
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={act.isPending}
                      onClick={() => act.mutate("rerun-failed")}
                    >
                      <RotateCw /> Failed jobs
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={act.isPending}
                    title="Run every job of the latest run again"
                    onClick={() => act.mutate("rerun")}
                  >
                    <RotateCw /> {tone === "bad" ? "All" : "Rerun"}
                  </Button>
                </>
              )}
            </span>
          </div>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">No runs on this branch yet.</p>
      )}
    </article>
  );
}

export function PinStrip({
  pins,
  now,
  onAdd,
  onRemove,
}: {
  pins: PinState[];
  now: number;
  onAdd: () => void;
  onRemove: (id: string) => void;
}) {
  return (
    <section aria-labelledby="pins-heading">
      <div className="mb-2 flex items-center gap-2">
        <h2 id="pins-heading" className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
          <PinIcon className="size-3.5" /> Pinned workflows
        </h2>
        <Button variant="ghost" size="xs" onClick={onAdd}>
          <Plus /> Pin
        </Button>
      </div>
      {pins.length === 0 ? (
        <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
          Pin a workflow to watch its runs here.
        </p>
      ) : (
        // one scrolling row on phones, a grid from the sm breakpoint up
        <div className="-mx-4 flex gap-3 overflow-x-auto px-4 pb-1 sm:mx-0 sm:grid sm:grid-cols-2 sm:overflow-visible sm:px-0 lg:grid-cols-3 xl:grid-cols-4">
          {pins.map((state) => (
            <PinCard key={state.pin.id} state={state} now={now} onRemove={() => onRemove(state.pin.id)} />
          ))}
        </div>
      )}
    </section>
  );
}
