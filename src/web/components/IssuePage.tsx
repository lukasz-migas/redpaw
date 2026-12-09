/**
 * One issue on one page: description, timeline and the common writes (comment, close, reopen,
 * labels, assignees, title and description), so triage does not need github.com (ADR 0014).
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  CircleCheck,
  CircleDot,
  CircleSlash,
  ExternalLink,
  GitBranch,
  GitBranchPlus,
  GitPullRequest,
  type LucideIcon,
  MessageSquare,
  Pencil,
  RotateCcw,
  Tag,
  UserMinus,
  UserPlus,
} from "lucide-react";
import { type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { type Segment, Segmented } from "@/components/ui/segmented";
import type { RepoRow } from "../../shared/board.ts";
import type { CloseReason, IssueDetail, IssueEvent, IssueLink, IssueLookup } from "../../shared/types.ts";
import { ago, issueKey, post, useIssue, useIssueOptions } from "../api.ts";
import { BoardSlugs } from "../boardSlugs.ts";
import { isEditDraft, useDraft, useTextDraft } from "../drafts.ts";
import { issueHref, navigate, pullHref, type Route, repoHref } from "../route.ts";
import { foundIssue, searchesChanged, updateSearches } from "../searchCache.ts";
import { useShortcut } from "../shortcuts.ts";
import { tracked } from "../toast.ts";
import { Breadcrumbs } from "./Breadcrumbs.tsx";
import { ErrorText, RestoredDraft, Toggles, toggled } from "./form.tsx";
import { Markdown, MarkdownRepo } from "./Markdown.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { DetailLoading } from "./PageLoading.tsx";
import { Section } from "./Section.tsx";
import { StartWorkDialog } from "./StartWorkDialog.tsx";

type IssueAction = "comment" | "close" | "reopen" | "labels" | "assignees" | "edit";

/** What each write says in its toast, while it runs and once it is done. */
const ACTION_TEXT: Record<IssueAction, { busy: string; done: string }> = {
  comment: { busy: "Commenting on", done: "Commented on" },
  close: { busy: "Closing", done: "Closed" },
  reopen: { busy: "Reopening", done: "Reopened" },
  labels: { busy: "Saving the labels of", done: "Saved the labels of" },
  assignees: { busy: "Saving the assignees of", done: "Saved the assignees of" },
  edit: { busy: "Saving", done: "Saved" },
};

const REASON: Record<string, string> = {
  COMPLETED: "completed",
  NOT_PLANNED: "not planned",
  DUPLICATE: "duplicate",
};

/** The two ways to close an issue, as a toggle beside the close button. */
const CLOSE_REASONS: Segment<CloseReason>[] = [
  {
    value: "completed",
    label: (
      <>
        <CircleCheck className="size-3.5" /> Completed
      </>
    ),
  },
  {
    value: "not_planned",
    label: (
      <>
        <CircleSlash className="size-3.5" /> Not planned
      </>
    ),
  },
];

/** Where a draft of one part of an issue is kept in the browser. */
function draftKey(issue: IssueDetail, part: "title" | "body" | "comment"): string {
  return `issue:${issue.slug.toLowerCase()}#${issue.number}:${part}`;
}

/** A write to the issue; the page reads the issue again once it is done. */
function useIssueWrite(issue: IssueDetail) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ action, ...body }: { action: IssueAction } & Record<string, unknown>) =>
      tracked(
        () => post(`/api/issue/${action}`, { slug: issue.slug, number: issue.number, ...body }),
        `${ACTION_TEXT[action].busy} issue #${issue.number}`,
        `${ACTION_TEXT[action].done} issue #${issue.number}`,
        { history: true },
      ),
    // the issue browser shows the issue as read again, as GitHub search sees the write only later
    onSuccess: async () => {
      const key = issueKey(issue.slug, issue.number);
      await client.invalidateQueries({ queryKey: key });
      // when that read failed, the issue held is from before the write
      const lookup =
        client.getQueryState(key)?.status === "success" ? client.getQueryData<IssueLookup>(key) : undefined;
      if (lookup && "issue" in lookup) updateSearches(client, "issues", foundIssue(lookup.issue));
      else searchesChanged(client);
    },
  });
}

function LabelBadge({ label }: { label: { name: string; color: string } }) {
  return (
    <Badge variant="outline">
      <span className="size-2 rounded-full" style={{ background: `#${label.color}` }} />
      {label.name}
    </Badge>
  );
}

/** A linked issue or pull request: its page in the app when its repo is on the board, else GitHub. */
function LinkTo({ link, children }: { link: IssueLink; children?: ReactNode }) {
  const slugs = useContext(BoardSlugs);
  const inApp = slugs.has(link.slug.toLowerCase());
  const text = children ?? (
    <>
      {link.title} <span className="text-muted-foreground">{`${link.slug}#${link.number}`}</span>
    </>
  );
  if (!inApp) {
    return (
      <a href={link.url} target="_blank" rel="noreferrer" className="hover:underline">
        {text}
      </a>
    );
  }
  return (
    <a href={(link.kind === "pull" ? pullHref : issueHref)(link.slug, link.number)} className="hover:underline">
      {text}
    </a>
  );
}

/** Whether a close reason counts as done: completed, or no reason given (older issues). */
function isCompleted(reason: string | null): boolean {
  return reason === null || reason === "COMPLETED";
}

/** Open, closed as completed, or closed otherwise, each with its own icon and colour. */
function StateBadge({ issue }: { issue: IssueDetail }) {
  if (issue.state === "OPEN") {
    return (
      <Badge variant="outline" className="border-ok/30 bg-ok/10 text-ok">
        <CircleDot /> open
      </Badge>
    );
  }
  const reason = issue.stateReason ? REASON[issue.stateReason] : null;
  const completed = isCompleted(issue.stateReason);
  return (
    <Badge
      variant="outline"
      className={completed ? "border-merged/30 bg-merged/10 text-merged" : "bg-muted text-muted-foreground"}
    >
      {completed ? <CircleCheck /> : <CircleSlash />}
      closed{reason ? ` as ${reason}` : ""}
    </Badge>
  );
}

/** The title, with an in-place editor when the viewer may change it. */
function Title({ issue }: { issue: IssueDetail }) {
  const write = useIssueWrite(issue);
  const client = useQueryClient();
  // the title as it was when editing began, so a change made on GitHub meanwhile is not overwritten
  const [draft, setDraft] = useDraft(draftKey(issue, "title"), isEditDraft);
  const save = () => {
    if (draft === null || !draft.text.trim()) return;
    if (draft.text.trim() === issue.title) return setDraft(null);
    write.mutate(
      { action: "edit", field: "title", value: draft.text, was: draft.was },
      { onSuccess: () => setDraft(null) },
    );
  };
  if (draft === null) {
    return (
      <h1 className="flex items-start gap-2 text-lg font-semibold leading-snug">
        <span className="min-w-0 flex-1">
          {issue.title} <span className="font-normal text-muted-foreground">#{issue.number}</span>
        </span>
        {issue.can.edit && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Edit title"
            onClick={() => setDraft({ text: issue.title, was: issue.title })}
          >
            <Pencil />
          </Button>
        )}
      </h1>
    );
  }
  return (
    <div className="space-y-1">
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <Input
          className="min-w-0 flex-1"
          value={draft.text}
          onChange={(event) => setDraft({ ...draft, text: event.target.value })}
          onKeyDown={(event) => event.key === "Escape" && setDraft(null)}
          aria-label="Title"
          autoFocus
        />
        <Button type="submit" size="sm" disabled={write.isPending || !draft.text.trim()}>
          {write.isPending ? "Saving" : "Save"}
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={write.isPending} onClick={() => setDraft(null)}>
          Cancel
        </Button>
      </form>
      <EditError
        error={write.error}
        onReload={() => client.invalidateQueries({ queryKey: issueKey(issue.slug, issue.number) })}
      />
    </div>
  );
}

/**
 * After a failed edit (its reason is in a toast): a reload shows what changed on GitHub while the
 * draft stays.
 */
function EditError({ error, onReload }: { error: unknown; onReload: () => void }) {
  if (!error) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs text-bad">Not saved.</span>
      <Button variant="outline" size="xs" onClick={onReload}>
        Reload issue
      </Button>
    </div>
  );
}

/** The description, with an in-place editor when the viewer may change it. */
function Description({ issue }: { issue: IssueDetail }) {
  const write = useIssueWrite(issue);
  const client = useQueryClient();
  const [draft, setDraft] = useDraft(draftKey(issue, "body"), isEditDraft);
  const start = () => setDraft({ text: issue.body, was: issue.body });
  useShortcut("issueEdit", () => issue.can.edit && draft === null && start());
  const edit = issue.can.edit && (
    <Button variant="ghost" size="xs" onClick={start}>
      <Pencil /> Edit
    </Button>
  );
  if (draft === null) {
    return (
      <Section title="Description" aside={edit}>
        {issue.body.trim() ? (
          <Markdown text={issue.body} className="rounded-lg border bg-card px-3 py-2" />
        ) : (
          <p className="text-sm text-muted-foreground">No description.</p>
        )}
      </Section>
    );
  }
  return (
    <Section title="Description">
      <MarkdownEditor
        label="Description"
        className="min-h-48"
        value={draft.text}
        onChange={(text) => setDraft({ ...draft, text })}
        onKeyDown={(event) => event.key === "Escape" && !write.isPending && setDraft(null)}
        autoFocus
      />
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={write.isPending}
          onClick={() =>
            draft.text === draft.was
              ? setDraft(null)
              : write.mutate(
                  { action: "edit", field: "body", value: draft.text, was: draft.was },
                  { onSuccess: () => setDraft(null) },
                )
          }
        >
          {write.isPending ? "Saving" : "Save"}
        </Button>
        <Button variant="outline" size="sm" disabled={write.isPending} onClick={() => setDraft(null)}>
          Cancel
        </Button>
      </div>
      <EditError
        error={write.error}
        onReload={() => client.invalidateQueries({ queryKey: issueKey(issue.slug, issue.number) })}
      />
    </Section>
  );
}

/** One line of the timeline for an event that is not a comment. */
function EventLine({ event, now }: { event: Exclude<IssueEvent, { kind: "comment" }>; now: number }) {
  let icon: LucideIcon;
  let tone = "";
  let what: ReactNode;
  switch (event.kind) {
    case "closed":
      icon = isCompleted(event.reason) ? CircleCheck : CircleSlash;
      tone = isCompleted(event.reason) ? "text-merged" : "";
      what = (
        <>
          closed this{event.reason && REASON[event.reason] ? ` as ${REASON[event.reason]}` : ""}
          {event.closer && (
            <>
              {" "}
              in <LinkTo link={event.closer}>{`${event.closer.slug}#${event.closer.number}`}</LinkTo>
            </>
          )}
        </>
      );
      break;
    case "reopened":
      icon = RotateCcw;
      tone = "text-ok";
      what = "reopened this";
      break;
    case "labeled":
    case "unlabeled":
      icon = Tag;
      what = (
        <>
          {event.kind === "labeled" ? "added" : "removed"} <LabelBadge label={event.label} />
        </>
      );
      break;
    case "assigned":
    case "unassigned":
      icon = event.kind === "assigned" ? UserPlus : UserMinus;
      what =
        event.actor === event.assignee
          ? `${event.kind === "assigned" ? "self-assigned" : "unassigned themselves from"} this`
          : `${event.kind} ${event.assignee}`;
      break;
    case "referenced":
      icon = event.source.kind === "pull" ? GitPullRequest : CircleDot;
      what = (
        <>
          {event.willClose ? "linked a pull request that will close this:" : "mentioned this in"}{" "}
          <LinkTo link={event.source} />
        </>
      );
      break;
  }
  const Icon = icon;
  return (
    <li className="flex flex-wrap items-center gap-x-1.5 gap-y-1 px-1 text-xs text-muted-foreground">
      <Icon className={`size-3.5 shrink-0 ${tone}`} />
      <span className="font-medium text-foreground">{event.actor ?? "unknown"}</span> {what}
      <span>, {ago(event.createdAt, now)} ago</span>
    </li>
  );
}

function Timeline({ issue, now }: { issue: IssueDetail; now: number }) {
  if (issue.timeline.length === 0) return <p className="text-sm text-muted-foreground">No comments yet.</p>;
  const gap = issue.timelineGap && (
    <li key="gap" className="rounded-lg border border-dashed px-3 py-2 text-center text-xs text-muted-foreground">
      {issue.timelineGap.count} older {issue.timelineGap.count === 1 ? "item" : "items"} not shown.{" "}
      <a href={issue.url} target="_blank" rel="noreferrer" className="underline">
        See them on GitHub
      </a>
    </li>
  );
  return (
    <ul className="space-y-2">
      {issue.timelineGap?.after === 0 && gap}
      {issue.timeline.flatMap((event, index) => [
        event.kind === "comment" ? (
          <li key={event.url} className="space-y-1 rounded-lg border bg-card px-3 py-2">
            <p className="text-xs text-muted-foreground">
              <span className="font-medium text-foreground">{event.actor ?? "unknown"}</span>{" "}
              {event.actor && event.actor === issue.author && (
                <Badge variant="outline" className="mr-1 h-4 px-1.5 text-[10px] font-normal">
                  author
                </Badge>
              )}
              commented,{" "}
              <a href={event.url} target="_blank" rel="noreferrer" className="hover:underline">
                {ago(event.createdAt, now)} ago
              </a>
            </p>
            {event.body.trim() && <Markdown text={event.body} />}
          </li>
        ) : (
          // events have no id of their own; the list only changes by being read again
          // biome-ignore lint/suspicious/noArrayIndexKey: see the comment above
          <EventLine key={`${event.kind}:${index}`} event={event} now={now} />
        ),
        index + 1 === issue.timelineGap?.after ? gap : null,
      ])}
    </ul>
  );
}

/** "Conversation" with the issue's number of comments, when there are any. */
function ConversationTitle({ issue }: { issue: IssueDetail }) {
  return (
    <span className="flex items-center gap-1.5">
      Conversation
      {issue.commentCount > 0 && (
        <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
          {issue.commentCount}
        </Badge>
      )}
    </span>
  );
}

/** The comment box with close or reopen, as on GitHub. */
function Actions({ issue }: { issue: IssueDetail }) {
  const write = useIssueWrite(issue);
  const [text, setText, restored] = useTextDraft(draftKey(issue, "comment"));
  const [reason, setReason] = useState<CloseReason>("completed");
  const box = useRef<HTMLTextAreaElement>(null);
  useShortcut("issueComment", () => box.current?.focus());
  const busy = write.isPending;
  const hasText = text.trim() !== "";
  const open = issue.state === "OPEN";
  const run = (action: IssueAction, extra: Record<string, unknown> = {}) =>
    write.mutate({ action, body: text, ...extra }, { onSuccess: () => setText("") });
  if (!issue.can.comment && !(open ? issue.can.close : issue.can.reopen)) return null;
  return (
    <div className="space-y-3 rounded-lg border bg-card p-3">
      {issue.can.comment && <RestoredDraft restored={restored} onDiscard={() => setText("")} />}
      {issue.can.comment && (
        <MarkdownEditor
          ref={box}
          label="Comment"
          value={text}
          onChange={setText}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && hasText && !busy) run("comment");
          }}
          placeholder="Leave a comment (markdown)"
        />
      )}
      <div className="flex flex-wrap items-center gap-2">
        {issue.can.comment && (
          <Button size="sm" disabled={busy || !hasText} title="Ctrl or Cmd + Enter" onClick={() => run("comment")}>
            <MessageSquare /> Comment
          </Button>
        )}
        {open && issue.can.close && (
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Segmented label="Close as" value={reason} options={CLOSE_REASONS} onChange={setReason} />
            <Button variant="outline" size="sm" disabled={busy} onClick={() => run("close", { reason })}>
              {reason === "not_planned" ? <CircleSlash /> : <CircleCheck className="text-merged" />}
              {hasText ? "Close with comment" : "Close issue"}
            </Button>
          </div>
        )}
        {!open && issue.can.reopen && (
          <Button variant="outline" size="sm" className="ml-auto" disabled={busy} onClick={() => run("reopen")}>
            <RotateCcw className="text-ok" /> {hasText ? "Reopen with comment" : "Reopen issue"}
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * Labels or assignees in the side panel. Edit shows the repo's choices as toggles; the changes
 * are sent once, on Done.
 */
function Picker({ issue, kind }: { issue: IssueDetail; kind: "labels" | "assignees" }) {
  const write = useIssueWrite(issue);
  const [draft, setDraft] = useState<Set<string> | null>(null);
  const options = useIssueOptions(draft ? issue.slug : null);
  const current = kind === "labels" ? issue.labels.map((label) => label.name) : issue.assignees;
  const allowed = kind === "labels" ? issue.can.label : issue.can.assign;
  const title = kind === "labels" ? "Labels" : "Assignees";
  useShortcut(kind === "labels" ? "issueLabels" : "issueAssignees", () => {
    if (allowed && !draft) setDraft(new Set(current));
  });

  const choices: { name: string; mark?: ReactNode }[] =
    kind === "labels"
      ? [...(options.data?.labels ?? []), ...issue.labels].map((label) => ({
          name: label.name,
          mark: <span className="size-2 rounded-full" style={{ background: `#${label.color}` }} />,
        }))
      : [...(options.data?.assignees ?? []), ...issue.assignees].map((name) => ({ name }));
  // the repo's list is capped, so what the issue already has is added to it to stay removable
  const unique = choices.filter((choice, index) => choices.findIndex((other) => other.name === choice.name) === index);

  const done = () => {
    if (!draft) return;
    const add = [...draft].filter((name) => !current.includes(name));
    const remove = current.filter((name) => !draft.has(name));
    if (add.length + remove.length === 0) return setDraft(null);
    write.mutate({ action: kind, add, remove }, { onSuccess: () => setDraft(null) });
  };

  return (
    <Section
      title={title}
      aside={
        allowed &&
        !draft && (
          <Button variant="ghost" size="xs" onClick={() => setDraft(new Set(current))}>
            <Pencil /> Edit
          </Button>
        )
      }
    >
      {draft ? (
        <div className="space-y-2">
          {options.isLoading && <p className="text-xs text-muted-foreground">Loading choices</p>}
          <Toggles
            label={title}
            options={unique}
            chosen={draft}
            onToggle={(name) => setDraft((old) => (old ? toggled(old, name) : old))}
          />
          <div className="flex gap-2">
            <Button size="xs" disabled={write.isPending} onClick={done}>
              {write.isPending ? "Saving" : "Done"}
            </Button>
            <Button variant="outline" size="xs" disabled={write.isPending} onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </div>
          <ErrorText error={options.error} />
        </div>
      ) : current.length === 0 ? (
        <p className="text-sm text-muted-foreground">None.</p>
      ) : kind === "labels" ? (
        <div className="flex flex-wrap gap-1">
          {issue.labels.map((label) => (
            <LabelBadge key={label.name} label={label} />
          ))}
        </div>
      ) : (
        <p className="text-sm">{issue.assignees.join(", ")}</p>
      )}
    </Section>
  );
}

/**
 * Branches linked to the issue on GitHub, each with a way to open a pull request when a worktree
 * here has it checked out, and "Start work" while the issue is open and the repo has a clone.
 */
function Development({ issue, row }: { issue: IssueDetail; row: RepoRow | null }) {
  const [starting, setStarting] = useState(false);
  const worktrees = row?.local?.worktrees ?? [];
  const canStart = issue.state === "OPEN" && row?.local && row.remote?.defaultBranch;
  return (
    <Section title="Development">
      {issue.linkedBranches.length === 0 ? (
        <p className="text-sm text-muted-foreground">No linked branches.</p>
      ) : (
        <ul className="space-y-1 text-sm">
          {issue.linkedBranches.map((branch) => {
            const worktree = worktrees.find((candidate) => candidate.branch === branch);
            return (
              <li key={branch} className="flex items-start gap-1.5">
                <GitBranch className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 space-x-1.5">
                  <span className="break-all font-mono text-xs">{branch}</span>
                  {row && worktree && (
                    <a
                      className="text-xs text-muted-foreground hover:text-foreground hover:underline"
                      href={repoHref(row.key, { tab: "worktrees", newPull: worktree.path })}
                    >
                      Create pull request
                    </a>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {canStart && (
        <Button size="sm" variant="outline" className="mt-2" onClick={() => setStarting(true)}>
          <GitBranchPlus /> Start work
        </Button>
      )}
      {starting && row && <StartWorkDialog issue={issue} row={row} onClose={() => setStarting(false)} />}
    </Section>
  );
}

export function IssuePage({
  slug,
  number,
  now,
  row = null,
}: {
  slug: string;
  number: number;
  now: number;
  /** The repo's row on the board, for its clones and default branch. */
  row?: RepoRow | null;
}) {
  const { data, error, isLoading } = useIssue(slug, number);
  const isPull = data !== undefined && "pullRequest" in data;
  // a number that is a pull request: show its own page, and let back skip this one
  useEffect(() => {
    if (isPull) navigate(pullHref(slug, number), true);
  }, [isPull, slug, number]);

  const route: Route = { page: isPull ? "pull" : "issue", slug, number };
  if (isLoading || isPull) return <DetailLoading route={route} />;
  const back = <Breadcrumbs route={route} />;
  if (!data || !("issue" in data)) {
    return (
      <div className="space-y-3">
        {back}
        <ErrorText error={error} className="text-sm" />
      </div>
    );
  }

  const { issue } = data;
  return (
    <MarkdownRepo value={issue.slug}>
      <article className="space-y-6">
        <header className="space-y-2">
          {back}
          <Title issue={issue} />
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <StateBadge issue={issue} />
            <span>
              {issue.slug}: opened by {issue.author ?? "unknown"} {ago(issue.createdAt, now)} ago, updated{" "}
              {ago(issue.updatedAt, now)} ago
            </span>
            <a
              href={issue.url}
              target="_blank"
              rel="noreferrer"
              className="ml-auto flex items-center gap-1 hover:text-foreground"
            >
              <ExternalLink className="size-3.5" /> GitHub
            </a>
          </div>
        </header>

        <div className="grid gap-6 md:grid-cols-[minmax(0,1fr)_16rem]">
          <div className="space-y-6">
            <Description issue={issue} />
            <Section title={<ConversationTitle issue={issue} />}>
              <Timeline issue={issue} now={now} />
              <Actions issue={issue} />
            </Section>
          </div>
          <aside className="space-y-6">
            <Picker issue={issue} kind="assignees" />
            <Picker issue={issue} kind="labels" />
            <Section title="Linked pull requests">
              {issue.linkedPulls.length === 0 ? (
                <p className="text-sm text-muted-foreground">None.</p>
              ) : (
                <ul className="space-y-1 text-sm">
                  {issue.linkedPulls.map((pull) => (
                    <li key={pull.url} className="flex items-start gap-1.5">
                      <GitPullRequest className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0">
                        <LinkTo link={pull} />{" "}
                        <span className="text-xs text-muted-foreground">{pull.state.toLowerCase()}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Section>
            <Development issue={issue} row={row} />
          </aside>
        </div>
      </article>
    </MarkdownRepo>
  );
}
