import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Play } from "lucide-react";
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
import type { RepoRow } from "../../shared/board.ts";
import {
  type WorkflowDispatchPlan,
  type WorkflowDispatchResult,
  workflowInputProblem,
} from "../../shared/workflowDispatch.ts";
import { post, repoRunsKey, useWorkflowDispatchPlan, useWorkflows } from "../api.ts";
import { navigate, repoHref, runHref } from "../route.ts";
import { tracked } from "../toast.ts";
import { ErrorText, Field, SELECT, TEXTAREA } from "./form.tsx";

/** The repository and optional pinned workflow to preselect. */
export interface WorkflowDispatchSelection {
  slug?: string;
  workflowId?: number;
  workflowName?: string;
  branch?: string;
}

/** Select a registered workflow and read its input definitions before sending the dispatch. */
export function WorkflowDispatchDialog({
  open,
  rows,
  initial,
  onClose,
}: {
  open: boolean;
  rows: RepoRow[];
  initial: WorkflowDispatchSelection;
  onClose: () => void;
}) {
  const [slug, setSlug] = useState(initial.slug ?? "");
  const [workflowId, setWorkflowId] = useState(initial.workflowId ?? null);
  const [kind, setKind] = useState<"branch" | "tag">("branch");
  const [branch, setBranch] = useState(initial.branch ?? "");
  const [tag, setTag] = useState("");
  const [loadedRef, setLoadedRef] = useState<string | null>(null);
  const remote = rows.find((row) => row.remote?.slug === slug)?.remote;
  const workflows = useWorkflows(remote ? slug : null);
  const branches = workflows.data?.branches ?? [];
  const branchName = branch || remote?.defaultBranch || branches[0] || "";
  const name = kind === "branch" ? branchName : tag.trim();
  const ref = name ? `refs/${kind === "branch" ? "heads" : "tags"}/${name}` : null;
  const workflow = workflows.data?.workflows.find(({ id }) => id === workflowId);
  const pinned = slug === initial.slug && workflowId === initial.workflowId && !workflow;
  const plan = useWorkflowDispatchPlan(remote ? slug : null, workflowId, loadedRef === ref ? ref : null);
  const client = useQueryClient();
  const start = useMutation({
    mutationFn: (data: {
      workflowId: number;
      ref: string;
      plan: WorkflowDispatchPlan;
      inputs: Record<string, string>;
    }) =>
      tracked(
        () =>
          post<WorkflowDispatchResult>("/api/workflows/dispatch", {
            slug,
            workflowId: data.workflowId,
            ref: data.ref,
            sha: data.plan.sha,
            inputs: data.inputs,
          }),
        `Starting ${data.plan.name}`,
        ({ runId }) => (runId === null ? `GitHub accepted ${data.plan.name}` : `Started ${data.plan.name}`),
        { history: true },
      ),
    onSuccess: ({ runId }) => {
      void client.invalidateQueries({ queryKey: repoRunsKey(slug) });
      onClose();
      navigate(runId === null ? repoHref(slug.toLowerCase(), { tab: "actions" }) : runHref(slug, runId));
    },
  });
  const reset = () => {
    setLoadedRef(null);
    start.reset();
  };
  const canLoad = Boolean(remote && workflowId !== null && ref && (workflow?.state === "active" || pinned));
  return (
    <Dialog open={open} onOpenChange={(open) => !open && !start.isPending && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" showCloseButton={!start.isPending}>
        <DialogHeader>
          <DialogTitle>Run workflow</DialogTitle>
          <DialogDescription>
            Choose a branch or tag and review its inputs before starting a GitHub Actions run.
          </DialogDescription>
        </DialogHeader>
        <fieldset className="space-y-3" disabled={start.isPending}>
          <Field label="Repository">
            <select
              className={SELECT}
              value={slug}
              onChange={(event) => {
                reset();
                setSlug(event.target.value);
                setWorkflowId(null);
                setKind("branch");
                setBranch("");
                setTag("");
              }}
            >
              <option value="">Choose a repository</option>
              {rows.map(({ remote }) =>
                remote && !remote.isArchived ? (
                  <option key={remote.slug} value={remote.slug}>
                    {remote.slug}
                  </option>
                ) : null,
              )}
            </select>
          </Field>
          <Field label="Workflow">
            <select
              className={SELECT}
              value={workflowId ?? ""}
              disabled={!remote}
              onChange={(event) => {
                reset();
                setWorkflowId(Number(event.target.value) || null);
              }}
            >
              <option value="">{workflows.isLoading ? "Loading workflows" : "Choose a workflow"}</option>
              {pinned && <option value={workflowId ?? ""}>{initial.workflowName ?? `Workflow ${workflowId}`}</option>}
              {workflows.data?.workflows.map(({ id, name, state }) => (
                <option key={id} value={id} disabled={state !== "active"}>
                  {name}
                  {state === "active" ? "" : " (disabled)"}
                </option>
              ))}
            </select>
          </Field>
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2">
            <Field label="Ref type">
              <select
                className={SELECT}
                value={kind}
                onChange={(event) => {
                  reset();
                  setKind(event.target.value === "tag" ? "tag" : "branch");
                }}
              >
                <option value="branch">Branch</option>
                <option value="tag">Tag</option>
              </select>
            </Field>
            {kind === "branch" ? (
              <Field label="Branch">
                <select
                  className={SELECT}
                  value={branchName}
                  disabled={!remote}
                  onChange={(event) => {
                    reset();
                    setBranch(event.target.value);
                  }}
                >
                  {branchName && !branches.includes(branchName) && <option>{branchName}</option>}
                  {branches.map((branch) => (
                    <option key={branch}>{branch}</option>
                  ))}
                </select>
              </Field>
            ) : (
              <Field label="Tag name">
                <Input
                  value={tag}
                  disabled={!remote}
                  onChange={(event) => {
                    reset();
                    setTag(event.target.value);
                  }}
                />
              </Field>
            )}
          </div>
          <ErrorText error={workflows.error} />
          {remote && workflows.data?.workflows.length === 0 && !pinned && (
            <p className="text-sm text-muted-foreground">No workflows in this repository.</p>
          )}
          {workflow && workflow.state !== "active" && (
            <p className="text-sm text-muted-foreground">This workflow is disabled on GitHub.</p>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!canLoad || plan.isFetching}
            onClick={() => {
              start.reset();
              if (loadedRef === ref) void plan.refetch();
              else setLoadedRef(ref);
            }}
          >
            {plan.isFetching ? "Loading inputs…" : loadedRef === ref && ref ? "Reload inputs" : "Load inputs"}
          </Button>
          <ErrorText error={plan.error} />
          {plan.error && remote && (
            <a className="text-sm underline" href={`${remote.url}/actions`} target="_blank" rel="noreferrer">
              Open Actions on GitHub
            </a>
          )}
        </fieldset>
        <ErrorText error={start.error} history />
        {canLoad && plan.data && !plan.isError && loadedRef === ref && workflowId !== null && ref ? (
          <DispatchInputs
            key={`${slug}:${workflowId}:${ref}:${plan.data.sha}`}
            plan={plan.data}
            target={`${kind} ${name}`}
            pending={start.isPending}
            reloading={plan.isFetching}
            onClose={onClose}
            onRun={(inputs) => {
              if (plan.data) start.mutate({ workflowId, ref, plan: plan.data, inputs });
            }}
          />
        ) : (
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

function DispatchInputs({
  plan,
  target,
  pending,
  reloading,
  onClose,
  onRun,
}: {
  plan: WorkflowDispatchPlan;
  target: string;
  pending: boolean;
  reloading: boolean;
  onClose: () => void;
  onRun: (inputs: Record<string, string>) => void;
}) {
  const [changes, setChanges] = useState<Record<string, string>>({});
  const fields = plan.inputs.map((input) => {
    const value = Object.hasOwn(changes, input.name)
      ? (changes[input.name] ?? "")
      : (input.defaultValue ?? (input.type === "boolean" ? "false" : ""));
    return { input, value };
  });
  const inputs = Object.fromEntries(
    fields.flatMap(({ input, value }) => {
      const edited = Object.hasOwn(changes, input.name);
      return value !== "" || (edited && (input.type === "string" || input.defaultValue !== null))
        ? [[input.name, value]]
        : [];
    }),
  );
  const problem = workflowInputProblem(plan.inputs, inputs);
  return (
    <>
      <fieldset className="space-y-3 border-t pt-3" disabled={pending || reloading}>
        <legend className="sr-only">Workflow inputs</legend>
        <p className="text-sm font-medium">
          {plan.name} on {target}
        </p>
        {fields.length === 0 && <p className="text-sm text-muted-foreground">This workflow has no inputs.</p>}
        {fields.map(({ input, value }) => {
          const setValue = (value: string) => setChanges((previous) => ({ ...previous, [input.name]: value }));
          const options = input.type === "boolean" ? ["false", "true"] : input.options;
          return (
            <Field key={input.name} label={input.required ? `${input.name} (required)` : input.name}>
              {input.description && <span className="block text-xs text-muted-foreground">{input.description}</span>}
              {input.type === "string" ? (
                <textarea className={TEXTAREA} value={value} onChange={(event) => setValue(event.target.value)} />
              ) : input.type === "number" ? (
                <Input
                  value={value}
                  type="number"
                  step="any"
                  placeholder={input.defaultValue === null ? undefined : `Default is ${input.defaultValue}`}
                  onChange={(event) => setValue(event.target.value)}
                />
              ) : (
                <select className={SELECT} value={value} onChange={(event) => setValue(event.target.value)}>
                  {input.type !== "boolean" && (
                    <option value="">{options.length ? "Select a value" : "No values available"}</option>
                  )}
                  {options.map((option) => (
                    <option key={option} value={option}>
                      {option}
                      {option === input.defaultValue ? " (default)" : ""}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          );
        })}
      </fieldset>
      <DialogFooter>
        <Button variant="outline" onClick={onClose} disabled={pending}>
          Cancel
        </Button>
        <Button
          type="button"
          disabled={Boolean(problem) || pending || reloading}
          title={problem ?? undefined}
          onClick={() => onRun(inputs)}
        >
          <Play /> {pending ? "Starting…" : "Run workflow"}
        </Button>
      </DialogFooter>
    </>
  );
}
