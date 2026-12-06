/** Quick-create an issue in any repo on the board, without leaving it. */

import { useMutation } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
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
import { post, useIssueOptions } from "../api.ts";
import { ErrorText, Field, SELECT, TEXTAREA } from "./form.tsx";

/** A set of names shown as toggle buttons. */
function Toggles({
  label,
  options,
  chosen,
  onToggle,
}: {
  label: string;
  options: { name: string; mark?: ReactNode }[];
  chosen: Set<string>;
  onToggle: (name: string) => void;
}) {
  if (options.length === 0) return null;
  return (
    <fieldset className="space-y-1">
      <legend className="text-xs font-medium text-muted-foreground">{label}</legend>
      <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
        {options.map((option) => (
          <button
            key={option.name}
            type="button"
            aria-pressed={chosen.has(option.name)}
            onClick={() => onToggle(option.name)}
            className={cn(
              "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring",
              chosen.has(option.name)
                ? "border-primary bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-muted",
            )}
          >
            {option.mark}
            {option.name}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

function toggled(set: Set<string>, name: string): Set<string> {
  const next = new Set(set);
  if (!next.delete(name)) next.add(name);
  return next;
}

export function IssueDialog({
  open,
  rows,
  initialKey,
  onClose,
}: {
  open: boolean;
  /** Repos that exist on GitHub. */
  rows: RepoRow[];
  /** Row key to preselect, when opened from a repo. */
  initialKey: string | null;
  onClose: () => void;
}) {
  const [key, setKey] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [labels, setLabels] = useState<Set<string>>(new Set());
  const [assignees, setAssignees] = useState<Set<string>>(new Set());

  const slug = rows.find((row) => row.key === key)?.remote?.slug ?? null;
  const options = useIssueOptions(open ? slug : null);
  const create = useMutation({
    mutationFn: () =>
      post<{ number: number; url: string }>("/api/issues", {
        slug,
        title,
        body,
        labels: [...labels],
        assignees: [...assignees],
      }),
  });

  const clear = () => {
    setTitle("");
    setBody("");
    setLabels(new Set());
    setAssignees(new Set());
    create.reset();
  };
  // a fresh form each time the dialog opens
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear is recreated every render; only opening should reset
  useEffect(() => {
    if (!open) return;
    setKey(initialKey ?? "");
    clear();
  }, [open, initialKey]);
  // labels and people belong to one repo
  // biome-ignore lint/correctness/useExhaustiveDependencies: slug is the trigger, the picks reset when the repo changes
  useEffect(() => {
    setLabels(new Set());
    setAssignees(new Set());
  }, [slug]);

  const ready = slug !== null && title.trim() !== "" && !create.isPending;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready) create.mutate();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New issue</DialogTitle>
          <DialogDescription>Created on GitHub straight away.</DialogDescription>
        </DialogHeader>

        {create.data ? (
          <>
            <p className="text-sm">
              Created{" "}
              <a className="font-medium underline" href={create.data.url} target="_blank" rel="noreferrer">
                {slug}#{create.data.number}
              </a>
              .
            </p>
            <DialogFooter>
              <Button variant="outline" onClick={clear}>
                Create another
              </Button>
              <Button onClick={onClose}>Close</Button>
            </DialogFooter>
          </>
        ) : (
          <form
            onSubmit={submit}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              if (event.metaKey || event.ctrlKey) submit(event);
              // Enter in the title must not create the issue before the rest is filled in
              else if (event.target instanceof HTMLInputElement) event.preventDefault();
            }}
            className="space-y-3"
          >
            <Field label="Repository">
              <select className={SELECT} value={key} onChange={(event) => setKey(event.target.value)}>
                <option value="">Choose a repository</option>
                {rows.map((row) => (
                  <option key={row.key} value={row.key}>
                    {row.remote?.slug}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Title">
              <Input value={title} onChange={(event) => setTitle(event.target.value)} autoFocus />
            </Field>
            <Field label="Description (markdown)">
              <textarea className={TEXTAREA} value={body} onChange={(event) => setBody(event.target.value)} />
            </Field>
            <Toggles
              label="Labels"
              options={(options.data?.labels ?? []).map((label) => ({
                name: label.name,
                mark: <span className="size-2 rounded-full" style={{ background: `#${label.color}` }} />,
              }))}
              chosen={labels}
              onToggle={(name) => setLabels((old) => toggled(old, name))}
            />
            <Toggles
              label="Assignees"
              options={(options.data?.assignees ?? []).map((name) => ({ name }))}
              chosen={assignees}
              onToggle={(name) => setAssignees((old) => toggled(old, name))}
            />
            <ErrorText error={options.error} />
            <ErrorText error={create.error} />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={!ready} title="Ctrl or Cmd + Enter">
                {create.isPending ? "Creating" : "Create issue"}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
