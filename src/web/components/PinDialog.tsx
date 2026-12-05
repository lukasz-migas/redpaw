/** Pick a repo, one of its workflows and a branch to pin. */

import { useEffect, useState } from "react";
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
import type { Pin } from "../../shared/types.ts";
import { useWorkflows } from "../api.ts";
import { Field, SELECT } from "./form.tsx";

export function PinDialog({
  open,
  rows,
  initialKey,
  onClose,
  onPin,
}: {
  open: boolean;
  /** Repos that exist on GitHub. */
  rows: RepoRow[];
  /** Row key to preselect, when opened from a repo. */
  initialKey: string | null;
  onClose: () => void;
  onPin: (pin: Omit<Pin, "id">) => void;
}) {
  const [key, setKey] = useState<string>("");
  const [workflowId, setWorkflowId] = useState<number | null>(null);
  const [branch, setBranch] = useState("");

  const row = rows.find((candidate) => candidate.key === key) ?? null;
  const slug = row?.remote?.slug ?? null;
  const { data, error, isLoading } = useWorkflows(open ? slug : null);

  // start from the given repo each time the dialog opens
  useEffect(() => {
    if (open) setKey(initialKey ?? "");
  }, [open, initialKey]);

  // a new repo resets the dependent choices: first active workflow, default branch
  useEffect(() => {
    setWorkflowId(data?.workflows.find((workflow) => workflow.state === "active")?.id ?? null);
    setBranch(row?.remote?.defaultBranch ?? data?.branches[0] ?? "");
  }, [data, row?.remote?.defaultBranch]);

  const workflow = data?.workflows.find((candidate) => candidate.id === workflowId);
  const branches = data?.branches ?? [];

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Pin a workflow</DialogTitle>
          <DialogDescription>Its recent runs on the chosen branch stay at the top of the board.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Field label="Repository">
            <select className={SELECT} value={key} onChange={(event) => setKey(event.target.value)}>
              <option value="">Choose a repository</option>
              {rows.map((candidate) => (
                <option key={candidate.key} value={candidate.key}>
                  {candidate.remote?.slug}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Workflow">
            <select
              className={SELECT}
              disabled={!data || data.workflows.length === 0}
              value={workflowId ?? ""}
              onChange={(event) => setWorkflowId(Number(event.target.value))}
            >
              {isLoading && <option value="">Loading</option>}
              {data?.workflows.length === 0 && <option value="">No workflows in this repository</option>}
              {data?.workflows.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.name}
                  {candidate.state === "active" ? "" : ` (${candidate.state.replace(/_/g, " ")})`}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Branch">
            <select
              className={SELECT}
              disabled={!data}
              value={branch}
              onChange={(event) => setBranch(event.target.value)}
            >
              {/* the default branch is offered even when it is not among the first 100 branches */}
              {branch && !branches.includes(branch) && <option value={branch}>{branch}</option>}
              {branches.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </Field>
          {error && <p className="text-sm text-red-500">{error.message}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={!slug || !workflow || !branch}
            onClick={() => {
              if (!slug || !workflow || !branch) return;
              onPin({ slug, workflowId: workflow.id, workflowName: workflow.name, branch });
              onClose();
            }}
          >
            Pin
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
