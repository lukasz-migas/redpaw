/**
 * The bar over a list of issues with some of them ticked: comment on, close, reopen, label or
 * assign them all in one go (ADR 0024). Each issue is written on its own, so one that fails leaves
 * the others done.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CircleCheck, CircleSlash, MessageSquare, RotateCcw, Tag, UserPlus, X } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { BULK_ISSUE_LIMIT, type BulkIssueResult, type CloseReason, type FoundIssue } from "../../shared/types.ts";
import { post, useConfig, useSharedIssueOptions } from "../api.ts";
import { type BulkChange, bulkPatch, updateSearches } from "../searchCache.ts";
import { shortcutHint, useShortcut } from "../shortcuts.ts";
import { showToast, tracked } from "../toast.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { ErrorText, Toggles, toggled } from "./form.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";

/** Hides the text of a button of the bar, leaving its icon and tooltip, when the row lacks the room for it. */
const BAR_TEXT = "@max-[58rem]/toolbar:sr-only";

/** As BAR_TEXT, for closing and reopening, which keep their text longer. */
const CLOSE_TEXT = "@max-[42rem]/toolbar:sr-only";

/** What each write says in its toast, while it runs and once it is done. */
const BULK_TEXT: Record<BulkChange["action"], { busy: string; done: string }> = {
  comment: { busy: "Commenting on", done: "Commented on" },
  close: { busy: "Closing", done: "Closed" },
  reopen: { busy: "Reopening", done: "Reopened" },
  labels: { busy: "Changing the labels of", done: "Changed the labels of" },
  assignees: { busy: "Changing the assignees of", done: "Changed the assignees of" },
};

const count = (n: number) => `${n} ${n === 1 ? "issue" : "issues"}`;

/** The toast once a bulk write is done: how many changed, and why the others did not. */
export function bulkOutcome(action: BulkChange["action"], results: BulkIssueResult[]): string {
  const failed = results.filter((result) => result.error !== null);
  const done = `${BULK_TEXT[action].done} ${failed.length === 0 ? count(results.length) : `${results.length - failed.length} of ${count(results.length)}`}`;
  if (failed.length === 0) return done;
  const reasons = failed.map((result) => `${result.slug}#${result.number}: ${result.error}`);
  return `${done}. Not changed: ${reasons.join("; ")}`;
}

/** The issues a confirmation names: the first `shown` of them, then how many more. */
export function issueRefs(issues: Pick<FoundIssue, "slug" | "number">[], shown = 5): string {
  const refs = issues.slice(0, shown).map((issue) => `${issue.slug}#${issue.number}`);
  const more = issues.length - refs.length;
  if (more > 0) return `${refs.join(", ")} and ${more} more`;
  return refs.length > 1 ? `${refs.slice(0, -1).join(", ")} and ${refs[refs.length - 1]}` : (refs[0] ?? "");
}

type Panel = "comment" | "labels" | "assignees";

/** A close the user asked for and has not confirmed yet, with the issues it was asked for. */
type Closing = { change: Extract<BulkChange, { action: "close" }>; issues: FoundIssue[] };

export function IssueBulkBar({
  selected,
  onClear,
  onDone,
}: {
  /** The ticked issues; the bar shows only while there is one. */
  selected: FoundIssue[];
  onClear: () => void;
  /**
   * After a write, with the URLs of the issues that stay ticked: those it could not change, and
   * those it left alone (the closed ones when closing, the open ones when reopening).
   */
  onDone: (keep: Set<string>) => void;
}) {
  const client = useQueryClient();
  const shortcuts = useConfig()?.shortcuts;
  const [editing, setEditing] = useState<Panel | null>(null);
  const [mode, setMode] = useState<"add" | "remove">("add");
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [text, setText] = useState("");
  const [reason, setReason] = useState<CloseReason>("completed");
  const [closing, setClosing] = useState<Closing | null>(null);
  const slugs = [...new Set(selected.map((issue) => issue.slug))];
  const shared = useSharedIssueOptions(editing === "labels" || editing === "assignees" ? slugs : []);

  // the panel of a selection that was cleared does not come back with the next one
  if (selected.length === 0 && (editing !== null || closing !== null)) {
    setEditing(null);
    setChosen(new Set());
    setClosing(null);
  }

  const write = useMutation({
    mutationFn: ({ change, issues }: { change: BulkChange; issues: FoundIssue[]; all: FoundIssue[] }) =>
      tracked(
        async () => {
          // the server takes so many at a time; more go in further requests, one after another
          const results: BulkIssueResult[] = [];
          for (let start = 0; start < issues.length; start += BULK_ISSUE_LIMIT) {
            const part = issues.slice(start, start + BULK_ISSUE_LIMIT);
            const answer = await post<BulkIssueResult[]>("/api/issues/bulk", {
              ...change,
              issues: part.map(({ slug, number }) => ({ slug, number })),
            });
            results.push(...answer);
          }
          const first = results.find((result) => result.error !== null);
          if (first && results.every((result) => result.error !== null)) {
            throw new Error(`No issue was changed: ${first.error}`);
          }
          return results;
        },
        `${BULK_TEXT[change.action].busy} ${count(issues.length)}`,
        (results) => bulkOutcome(change.action, results),
        { history: true },
      ),
    onSuccess: (results, { change, issues, all }) => {
      const known = shared.options?.labels ?? [];
      const written = new Set(issues.map((issue) => issue.url));
      const keep = new Set(all.filter((issue) => !written.has(issue.url)).map((issue) => issue.url));
      for (const result of results) {
        const issue = issues.find((one) => one.number === result.number && one.slug === result.slug);
        if (!issue) continue;
        if (result.error) keep.add(issue.url);
        else updateSearches(client, "issues", bulkPatch(issue, change, known));
      }
      // an issue page held in the cache shows the change on return to it
      void client.invalidateQueries({ queryKey: ["issue"] });
      setEditing(null);
      setText("");
      onDone(keep);
    },
  });

  const open = selected.filter((issue) => issue.state === "open");
  const closed = selected.filter((issue) => issue.state === "closed");
  const busy = write.isPending;
  const run = (change: BulkChange, issues = selected) => write.mutate({ change, issues, all: selected });
  /** Closing cannot be taken back in one go, so it asks first. */
  const askClose = (change: Closing["change"]) => setClosing({ change, issues: open });
  const startEditing = (panel: Panel, toggle = true) => {
    setEditing(editing === panel && toggle ? null : panel);
    setMode("add");
    setChosen(new Set());
  };
  /** Run a shortcut of the bar, or say why it does nothing yet. */
  const withTicked = (work: () => void) => () => {
    if (selected.length === 0) showToast("info", "Select issues first");
    else if (!busy) work();
  };
  useShortcut(
    "tickedClose",
    withTicked(() => {
      if (open.length > 0) askClose({ action: "close", reason: "completed" });
      else showToast("info", "None of the selected issues is open");
    }),
  );
  useShortcut(
    "tickedComment",
    withTicked(() => startEditing("comment", false)),
  );
  useShortcut(
    "tickedLabels",
    withTicked(() => startEditing("labels", false)),
  );
  useShortcut(
    "tickedAssignees",
    withTicked(() => startEditing("assignees", false)),
  );

  if (selected.length === 0) return null;
  const hint = (action: "tickedClose" | "tickedComment" | "tickedLabels" | "tickedAssignees") =>
    shortcutHint(shortcuts?.[action] ?? []);

  // what can be added is what every repo of the ticked issues has; what can be removed is what they carry
  const choices =
    editing === "labels"
      ? mode === "add"
        ? (shared.options?.labels ?? [])
        : uniqueBy(selected.flatMap((issue) => issue.labels))
      : (mode === "add" ? (shared.options?.assignees ?? []) : [...new Set(selected.flatMap((i) => i.assignees))]).map(
          (name) => ({ name, color: null }),
        );
  // only what is offered now is sent: a choice made for other issues may not be among them
  const picked = choices.filter((choice) => chosen.has(choice.name)).map((choice) => choice.name);
  const hasText = text.trim() !== "";

  return (
    <section aria-label="Ticked issues" className="space-y-2 rounded-lg border bg-muted/40 p-2">
      <div className="@container/toolbar">
        <div className="flex flex-wrap items-center gap-2">
          <span className="px-1 text-sm font-medium tabular-nums" aria-live="polite">
            {selected.length} selected
          </span>
          {open.length > 0 && (
            <>
              <Button
                variant="outline"
                size="control"
                disabled={busy}
                title={`Close as completed${hint("tickedClose")}`}
                onClick={() => askClose({ action: "close", reason: "completed" })}
              >
                <CircleCheck className="text-merged" />
                <span className={CLOSE_TEXT}>Close {open.length < selected.length && open.length} as completed</span>
              </Button>
              <Button
                variant="outline"
                size="control"
                disabled={busy}
                title="Close as not planned"
                onClick={() => askClose({ action: "close", reason: "not_planned" })}
              >
                <CircleSlash /> <span className={CLOSE_TEXT}>Close as not planned</span>
              </Button>
            </>
          )}
          {closed.length > 0 && (
            <Button
              variant="outline"
              size="control"
              disabled={busy}
              title="Reopen"
              onClick={() => run({ action: "reopen" }, closed)}
            >
              <RotateCcw className="text-ok" />{" "}
              <span className={CLOSE_TEXT}>Reopen {closed.length < selected.length && closed.length}</span>
            </Button>
          )}
          {(
            [
              ["comment", MessageSquare, "Comment", "tickedComment"],
              ["labels", Tag, "Labels", "tickedLabels"],
              ["assignees", UserPlus, "Assignees", "tickedAssignees"],
            ] as const
          ).map(([panel, Icon, label, action]) => (
            <Button
              key={panel}
              variant={editing === panel ? "secondary" : "outline"}
              size="control"
              disabled={busy}
              aria-expanded={editing === panel}
              title={`${label}${hint(action)}`}
              onClick={() => startEditing(panel)}
            >
              <Icon /> <span className={BAR_TEXT}>{label}</span>
            </Button>
          ))}
          <Button
            variant="ghost"
            size="control"
            className="ml-auto"
            title="Clear the selection"
            disabled={busy}
            onClick={onClear}
          >
            <X /> <span className={BAR_TEXT}>Clear</span>
          </Button>
        </div>
      </div>
      {editing === "comment" && (
        <div className="space-y-2 border-t pt-2">
          <MarkdownEditor
            label={`Comment on each of the ${count(selected.length)}`}
            value={text}
            onChange={setText}
            images={false}
            autoFocus
            placeholder="The same comment on each issue (markdown)"
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && hasText && !busy) {
                run({ action: "comment", body: text });
              }
              if (event.key === "Escape") setEditing(null);
            }}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="control"
              disabled={busy || !hasText}
              title="Ctrl or Cmd + Enter"
              onClick={() => run({ action: "comment", body: text })}
            >
              <MessageSquare /> Comment on {count(selected.length)}
            </Button>
            {open.length > 0 && (
              <>
                <Segmented
                  label="Close as"
                  value={reason}
                  options={[
                    { value: "completed", label: "Completed" },
                    { value: "not_planned", label: "Not planned" },
                  ]}
                  onChange={setReason}
                />
                <Button
                  variant="outline"
                  size="control"
                  disabled={busy || !hasText}
                  onClick={() => askClose({ action: "close", reason, body: text })}
                >
                  {reason === "not_planned" ? <CircleSlash /> : <CircleCheck className="text-merged" />}
                  Close {count(open.length)} with comment
                </Button>
              </>
            )}
            {closed.length > 0 && (
              <Button
                variant="outline"
                size="control"
                disabled={busy || !hasText}
                onClick={() => run({ action: "reopen", body: text }, closed)}
              >
                <RotateCcw className="text-ok" /> Reopen {count(closed.length)} with comment
              </Button>
            )}
            <Button variant="outline" size="control" disabled={busy} onClick={() => setEditing(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {(editing === "labels" || editing === "assignees") && (
        <div className="space-y-2 border-t pt-2">
          <Segmented
            label={editing === "labels" ? "Labels" : "Assignees"}
            value={mode}
            options={[
              { value: "add", label: "Add" },
              { value: "remove", label: "Remove" },
            ]}
            onChange={(next) => {
              setMode(next);
              setChosen(new Set());
            }}
          />
          {mode === "add" && !shared.options && !shared.error && (
            <p className="text-xs text-muted-foreground">Loading choices</p>
          )}
          {choices.length === 0 && (mode === "remove" || shared.options) ? (
            <p className="text-xs text-muted-foreground">
              {mode === "remove"
                ? `The ticked issues have no ${editing}.`
                : slugs.length > 1
                  ? `The repositories of the ticked issues have no ${editing} in common.`
                  : `This repository has no ${editing} to offer.`}
            </p>
          ) : (
            <Toggles
              label={mode === "add" ? "Add to each" : "Remove from each"}
              options={choices.map((choice) => ({
                name: choice.name,
                mark: choice.color && (
                  <span className="size-2 rounded-full" style={{ background: `#${choice.color}` }} />
                ),
              }))}
              chosen={chosen}
              onToggle={(name) => setChosen((old) => toggled(old, name))}
            />
          )}
          <div className="flex gap-2">
            <Button
              size="control"
              disabled={busy || picked.length === 0}
              onClick={() => {
                const names = picked;
                run({ action: editing, add: mode === "add" ? names : [], remove: mode === "remove" ? names : [] });
              }}
            >
              {busy ? "Saving" : `${mode === "add" ? "Add to" : "Remove from"} ${count(selected.length)}`}
            </Button>
            <Button variant="outline" size="control" disabled={busy} onClick={() => setEditing(null)}>
              Cancel
            </Button>
          </div>
          <ErrorText error={shared.error} />
        </div>
      )}
      {closing && (
        <ConfirmDialog
          open
          title={`Close ${count(closing.issues.length)} as ${closing.change.reason === "not_planned" ? "not planned" : "completed"}?`}
          description={`${issueRefs(closing.issues)} ${closing.issues.length === 1 ? "is" : "are"} closed${closing.change.body ? ", then your comment is posted on each" : ""}.`}
          confirmLabel={`Close ${count(closing.issues.length)}${closing.change.body ? " with comment" : ""}`}
          destructive
          disabled={busy}
          onCancel={() => setClosing(null)}
          onConfirm={() => {
            setClosing(null);
            run(closing.change, closing.issues);
          }}
        />
      )}
    </section>
  );
}

function uniqueBy(labels: FoundIssue["labels"]): FoundIssue["labels"] {
  return labels.filter((label, index) => labels.findIndex((other) => other.name === label.name) === index);
}
