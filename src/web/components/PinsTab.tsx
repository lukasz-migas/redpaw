/** Pinned workflows as a list: the latest run of each with its live jobs, recent runs and actions. */

import { ExternalLink, Play, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import type { Pin, PinState } from "../../shared/types.ts";
import { ago } from "../api.ts";
import { repoHref, runHref, setHashQuery, useHashQuery } from "../route.ts";
import { Counted, FilterBox } from "./FilterBox.tsx";
import { RunButtons } from "./RunButtons.tsx";
import { RunMark, runLabel, runTone, type Tone, ToneIcon } from "./status.tsx";

/** The state filter of the tab, by the tone of each pin's latest run. */
const TONE_LABEL: Record<Tone, string> = { bad: "failed", busy: "running", ok: "passed", off: "other" };
const TONES: Tone[] = ["bad", "busy", "ok", "off"];

/** The tone of a pin's latest run; "off" when it has none. */
function pinTone(state: PinState): Tone {
  return state.runs[0] ? runTone(state.runs[0]) : "off";
}

/** Pins whose latest run has `tone` ("all" for any) and whose repo, workflow or branch contains `needle`. */
export function filterPins(pins: PinState[], tone: Tone | "all", needle: string): PinState[] {
  const text = needle.trim().toLowerCase();
  return pins.filter(
    (state) =>
      (tone === "all" || pinTone(state) === tone) &&
      (!text ||
        [state.pin.slug, state.pin.workflowName, state.pin.branch].some((name) => name.toLowerCase().includes(text))),
  );
}

// workflow | latest run | recent runs | actions; one grid for the whole list, so every row lines up
const COLUMNS = "grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto_auto]";
/** A row of the list, on the columns of the list. */
const ROW = "col-span-full grid grid-cols-subgrid px-3";

function PinRow({
  state,
  now,
  onRemove,
  onRun,
}: {
  state: PinState;
  now: number;
  onRemove: () => void;
  onRun?: () => void;
}) {
  const { pin, runs } = state;
  const latest = runs[0];
  const tone = pinTone(state);
  return (
    <li className={cn(ROW, "items-start gap-y-2 py-2.5")}>
      <div className="min-w-0">
        <div className="truncate text-sm font-medium" title={pin.workflowName}>
          {pin.workflowName}
        </div>
        <div className="truncate text-xs text-muted-foreground">
          <a href={repoHref(pin.slug.toLowerCase())} className="hover:underline">
            {pin.slug}
          </a>{" "}
          on <span className="font-mono">{pin.branch}</span>
        </div>
      </div>

      <div className="order-3 col-span-2 min-w-0 lg:order-none lg:col-span-1">
        {state.error ? (
          <p className="text-xs text-bad">{state.error}</p>
        ) : latest ? (
          <>
            <a
              href={runHref(pin.slug, latest.id)}
              data-row={latest.url}
              className="flex items-center gap-1.5 text-sm hover:underline"
            >
              <ToneIcon tone={tone} label={runLabel(latest)} className="size-3.5" />
              <span className="capitalize">{runLabel(latest)}</span>
              <span className="truncate text-muted-foreground">{latest.title}</span>
            </a>
            <div className="truncate pl-5 text-xs text-muted-foreground">
              #{latest.runNumber}, {latest.event}, <span className="font-mono">{latest.sha}</span>, started{" "}
              {ago(latest.createdAt, now)} ago
              {latest.status === "completed" && `, took ${ago(latest.createdAt, Date.parse(latest.updatedAt))}`}
            </div>
            {latest.jobs && latest.jobs.length > 0 && (
              <ul className="mt-1 space-y-0.5 pl-5">
                {latest.jobs.map((job) => {
                  const step = job.steps.find((s) => s.status === "in_progress");
                  return (
                    <li key={job.id} className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <ToneIcon tone={runTone(job)} label={runLabel(job)} className="size-3" />
                      <span className="truncate">
                        {job.name}
                        {step && <span className="text-muted-foreground">: {step.name}</span>}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        ) : (
          <p className="text-xs text-muted-foreground">No runs on this branch yet</p>
        )}
      </div>

      <div className="order-4 col-span-2 flex items-center gap-1 lg:order-none lg:col-span-1 lg:pt-1">
        {/* oldest on the left, newest on the right */}
        {[...runs].reverse().map((run) => (
          <RunMark key={run.id} slug={pin.slug} run={run} />
        ))}
      </div>

      <div className="flex items-start justify-end gap-1">
        {onRun && (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`Run ${pin.workflowName}`}
            title="Run workflow"
            onClick={onRun}
          >
            <Play />
          </Button>
        )}
        {latest && <RunButtons slug={pin.slug} run={latest} />}
        {latest && (
          <Button asChild variant="ghost" size="icon-xs" aria-label="Open the run on GitHub" title="Open on GitHub">
            <a href={latest.url} target="_blank" rel="noreferrer">
              <ExternalLink />
            </a>
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={`Unpin ${pin.workflowName}`}
          title="Unpin"
          onClick={onRemove}
        >
          <X />
        </Button>
      </div>
    </li>
  );
}

export function PinsTab({
  pins,
  now,
  onAdd,
  onRemove,
  onRunWorkflow,
}: {
  pins: PinState[];
  now: number;
  onAdd: () => void;
  onRemove: (id: string) => void;
  onRunWorkflow?: (pin: Pin) => void;
}) {
  // in the address, so back and reload keep them
  const query = useHashQuery();
  const tone = TONES.find((name) => name === query.get("state")) ?? "all";
  const needle = query.get("q") ?? "";
  const setNeedle = (q: string) => setHashQuery({ q });
  const setTone = (state: Tone | "all") => setHashQuery({ state: state === "all" ? undefined : state });
  const shown = filterPins(pins, tone, needle);
  const count = (name: Tone) => pins.filter((state) => pinTone(state) === name).length;
  return (
    <section aria-label="Pinned workflows" className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {pins.length > 0 && (
          <>
            <FilterBox value={needle} onChange={setNeedle} label="Filter by repository or workflow" />
            <Segmented
              label="Run state"
              value={tone}
              options={[
                { value: "all", label: <Counted count={pins.length}>all</Counted> },
                ...TONES.filter((name) => count(name) > 0).map((name) => ({
                  value: name,
                  label: (
                    <Counted count={count(name)}>
                      <ToneIcon tone={name} label={TONE_LABEL[name]} className="size-3" />
                      {TONE_LABEL[name]}
                    </Counted>
                  ),
                })),
              ]}
              onChange={setTone}
            />
          </>
        )}
        <Button variant="outline" size="control" className="ml-auto" onClick={onAdd}>
          <Plus /> Pin workflow
        </Button>
      </div>
      {pins.length === 0 ? (
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          Pin a workflow to watch its runs here. You can also pin one from the Actions list of a repository.
        </p>
      ) : shown.length === 0 ? (
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          No pinned workflow matches the filter.
        </p>
      ) : (
        <div className={cn(COLUMNS, "overflow-hidden rounded-lg border bg-card")}>
          <div className={cn(ROW, "hidden border-b py-1.5 text-xs text-muted-foreground lg:grid")}>
            <span>Workflow</span>
            <span>Latest run</span>
            <span>Recent</span>
            <span className="text-right">Actions</span>
          </div>
          <ul className={cn(ROW, "divide-y px-0")}>
            {shown.map((state) => (
              <PinRow
                key={state.pin.id}
                state={state}
                now={now}
                onRemove={() => onRemove(state.pin.id)}
                onRun={onRunWorkflow && (() => onRunWorkflow(state.pin))}
              />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
