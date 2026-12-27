/** Quick-create an issue in any repo on the board, without leaving it. */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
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
import { post, useIssueOptions } from "../api.ts";
import { reloadDraftForm, useTextDraft } from "../drafts.ts";
import { issueHref, navigate } from "../route.ts";
import { updateSearches, viewerLogin } from "../searchCache.ts";
import { tracked } from "../toast.ts";
import { ErrorText, Field, RestoredDraft, SELECT, Toggles, toggled } from "./form.tsx";
import { MarkdownRepo } from "./Markdown.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";

/** An issue as sent to `POST /api/issues`. */
interface NewIssue {
  slug: string;
  title: string;
  body: string;
  labels: string[];
  assignees: string[];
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
  // kept when the dialog closes before the issue is created
  const [title, setTitle, titleRestored] = useTextDraft("new-issue:title");
  const [body, setBody, bodyRestored] = useTextDraft("new-issue:body");
  const [labels, setLabels] = useState<Set<string>>(new Set());
  const [assignees, setAssignees] = useState<Set<string>>(new Set());

  const slug = rows.find((row) => row.key === key)?.remote?.slug ?? null;
  const options = useIssueOptions(open ? slug : null);
  const client = useQueryClient();
  // what was sent, as the form may be cleared before the answer comes
  const create = useMutation({
    mutationFn: (sent: NewIssue) =>
      tracked(
        () => post<{ number: number; url: string }>("/api/issues", sent),
        `Creating an issue in ${sent.slug}`,
        (created) => `Created issue #${created.number} in ${sent.slug}`,
        { history: true },
      ),
    // listed at once, as GitHub search finds a new issue only a while later
    onSuccess: (created, sent) => {
      setTitle("");
      setBody("");
      const known = options.data?.labels ?? [];
      updateSearches(
        client,
        "issues",
        {
          slug: sent.slug,
          number: created.number,
          url: created.url,
          title: sent.title,
          state: "open",
          updatedAt: new Date().toISOString(),
          author: viewerLogin(client),
          assignees: sent.assignees,
          labels: known.filter((label) => sent.labels.includes(label.name)),
        },
        true,
      );
    },
  });

  const clear = () => {
    setLabels(new Set());
    setAssignees(new Set());
    create.reset();
  };
  // a fresh form each time the dialog opens, but with the title and description not yet sent
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear is recreated every render; only opening should reset
  useEffect(() => {
    if (!open) return;
    reloadDraftForm("new-issue");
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
    if (ready && slug)
      create.mutate({ slug, title: title.trim(), body, labels: [...labels], assignees: [...assignees] });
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
              <a className="font-medium underline" href={issueHref(slug ?? "", create.data.number)} onClick={onClose}>
                {slug}#{create.data.number}
              </a>
              .
            </p>
            <DialogFooter>
              <Button variant="outline" onClick={clear}>
                Create another
              </Button>
              <Button variant="outline" onClick={onClose}>
                Close
              </Button>
              <Button
                autoFocus
                onClick={() => {
                  if (create.data && slug) navigate(issueHref(slug, create.data.number));
                  onClose();
                }}
              >
                Open issue
              </Button>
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
            <RestoredDraft
              restored={titleRestored ?? bodyRestored}
              onDiscard={() => {
                setTitle("");
                setBody("");
              }}
            />
            <Field label="Title">
              <Input
                data-draft-key="new-issue:title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                autoFocus
              />
            </Field>
            <MarkdownRepo value={slug ?? null}>
              <MarkdownEditor
                data-draft-key="new-issue:body"
                label="Description (markdown)"
                value={body}
                onChange={setBody}
              />
            </MarkdownRepo>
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
